import * as fs from 'node:fs';
import * as path from 'node:path';
import { commonGitDir, existsInHead, git, statusEntries } from './git';
import { makeMatcher } from './patterns';
import { copyTree } from './platform';

/** Arquivos "pessoais" que acompanham o usuário em todo worktree (mesmo não commitados). */
export const DEFAULT_PERSONAL = [
  'CLAUDE.md',
  'CLAUDE.local.md',
  'AGENTS.md',
  '.gitignore',
  '.claude',
  '.mcp.json',
  '.env',
  '.env.*',
];

/** Pastas de dependências copiadas do checkout principal (clone copy-on-write quando o disco suporta). */
export const DEFAULT_DEPS = ['vendor', 'node_modules'];

export interface DepCopy {
  path: string;
  ms: number;
  ok: boolean;
  method?: 'clone' | 'copy';
  error?: string;
}

export interface SyncReport {
  /** rastreado e modificado na main → copiado + skip-worktree (não entra nos commits da task) */
  personalModified: string[];
  /** novo no index da main → copiado + escondido via info/exclude */
  personalNew: string[];
  /** ignorado pelo git (.env, .claude/) → copiado */
  ignoredCopied: string[];
  /** não rastreado na main → copiado + escondido via info/exclude (que vale também para a main enquanto a task existir) */
  untrackedCopied: string[];
  /** mudanças locais da main que NÃO foram para a task */
  leftBehind: string[];
  deps: DepCopy[];
  /** itens que não deu para copiar (ex.: link simbólico no Windows sem permissão) */
  failed?: { path: string; error: string }[];
}

function escapeExclude(rel: string): string {
  return '/' + rel.replace(/[*?[\]\\!#]/g, '\\$&');
}

function excludeFile(repo: string): string {
  return path.join(commonGitDir(repo), 'info', 'exclude');
}

function stripBlock(text: string, tag: string): string {
  const begin = `# >>> taskspace ${tag}`;
  const end = `# <<< taskspace ${tag}`;
  const out: string[] = [];
  let skipping = false;
  for (const l of text.split(/\r?\n/)) {
    if (l === begin) skipping = true;
    else if (l === end) skipping = false;
    else if (!skipping) out.push(l);
  }
  return out.join('\n');
}

/** Linhas atuais do bloco da task (para acrescentar sem perder as anteriores). */
function blockLines(text: string, tag: string): string[] {
  const lines = text.split(/\r?\n/);
  const begin = lines.indexOf(`# >>> taskspace ${tag}`);
  const end = lines.indexOf(`# <<< taskspace ${tag}`);
  return begin >= 0 && end > begin ? lines.slice(begin + 1, end) : [];
}

/** info/exclude é compartilhado por todos os worktrees do repo; o bloco fica marcado com a task. */
export function addExcludeBlock(repo: string, tag: string, rels: string[]): void {
  const file = excludeFile(repo);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const entries = [...new Set([...blockLines(text, tag), ...rels.map(escapeExclude)])];
  let cur = stripBlock(text, tag);
  if (cur && !cur.endsWith('\n')) cur += '\n';
  const block = [`# >>> taskspace ${tag}`, ...entries, `# <<< taskspace ${tag}`].join('\n');
  fs.writeFileSync(file, cur + block + '\n');
}

export function removeExcludeBlock(repo: string, tag: string): void {
  const file = excludeFile(repo);
  if (!fs.existsSync(file)) return;
  const cur = fs.readFileSync(file, 'utf8');
  const next = stripBlock(cur, tag);
  if (next !== cur.replace(/\r\n/g, '\n')) fs.writeFileSync(file, next);
}

export interface PrepareOptions {
  personal?: string[];
  deps?: string[];
  withDeps?: boolean;
  /** identificador do bloco no info/exclude (o id da task) */
  excludeTag: string;
}

/** Leva para o worktree novo os arquivos pessoais e as dependências do checkout principal. */
export function prepareWorktree(source: string, worktree: string, opts: PrepareOptions): SyncReport {
  const isPersonal = makeMatcher(opts.personal ?? DEFAULT_PERSONAL);
  const depNames = new Set(opts.deps ?? DEFAULT_DEPS);
  const r: SyncReport = {
    personalModified: [],
    personalNew: [],
    ignoredCopied: [],
    untrackedCopied: [],
    leftBehind: [],
    deps: [],
    failed: [],
  };
  const depTargets: string[] = [];
  const toExclude: string[] = [];
  // um item que falha (ex.: link simbólico no Windows) não pode derrubar a criação da task inteira
  const attempt = (rel: string, fn: () => void) => {
    try {
      fn();
    } catch (e: any) {
      r.failed!.push({ path: rel, error: String(e?.message ?? e).trim() });
    }
  };

  for (const e of statusEntries(source, { ignored: true })) {
    const rel = e.path.replace(/\/+$/, '');
    const isDir = e.path.endsWith('/');
    const src = path.join(source, rel);
    const dst = path.join(worktree, rel);

    if (e.x === '!') {
      if (depNames.has(path.posix.basename(rel))) depTargets.push(rel);
      else if (isPersonal(rel)) {
        attempt(rel, () => {
          copyTree(src, dst, isDir);
          r.ignoredCopied.push(e.path);
        });
      }
      continue;
    }

    if (e.x === '?') {
      if (isPersonal(rel)) {
        attempt(rel, () => {
          copyTree(src, dst, isDir);
          toExclude.push(rel);
          r.untrackedCopied.push(e.path);
        });
      } else {
        r.leftBehind.push(`?? ${e.path}`);
      }
      continue;
    }

    const code = `${e.x}${e.y}`;
    const unsupported = ['D', 'R', 'C', 'U'].includes(e.x) || e.y === 'D';
    if (!isPersonal(rel) || unsupported || !fs.existsSync(src)) {
      r.leftBehind.push(`${code} ${e.path}`);
      continue;
    }

    attempt(rel, () => {
      copyTree(src, dst, false);
      if (existsInHead(worktree, rel)) {
        git(worktree, ['update-index', '--skip-worktree', '--', rel]);
        r.personalModified.push(rel);
      } else {
        toExclude.push(rel);
        r.personalNew.push(rel);
      }
    });
  }

  if (toExclude.length) addExcludeBlock(source, opts.excludeTag, toExclude);

  if (opts.withDeps !== false) {
    for (const rel of depTargets) {
      const t0 = Date.now();
      try {
        const method = copyTree(path.join(source, rel), path.join(worktree, rel), true);
        r.deps.push({ path: rel, ms: Date.now() - t0, ok: true, method });
      } catch (e: any) {
        r.deps.push({ path: rel, ms: Date.now() - t0, ok: false, error: String(e?.stderr ?? e?.message ?? e).trim() });
      }
    }
  }
  return r;
}
