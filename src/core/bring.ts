/**
 * Levar arquivos do working tree do checkout principal para o worktree de uma task:
 * mudanças locais (modificados, novos, apagados), não rastreados e ignorados.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { existsInHead, git, statusEntries } from './git';
import { t } from './i18n';
import { isInside } from './paths';
import { makeMatcher } from './patterns';
import { HIDE, copyTree, toPosix } from './platform';
import { DEFAULT_DEPS, DEFAULT_PERSONAL, addExcludeBlock } from './sync';

export type LocalKind = 'modified' | 'new' | 'deleted' | 'renamed' | 'untracked' | 'ignored' | 'file';

export interface LocalItem {
  path: string;
  kind: LocalKind;
  isDir?: boolean;
  /** caminho antigo, para renomeados */
  orig?: string;
  /** tratar como arquivo pessoal: vai para a task, mas fica fora dos commits */
  personal?: boolean;
}

export function kindLabel(kind: LocalKind): string {
  const labels: Record<LocalKind, string> = {
    modified: t('modified'),
    new: t('new (staged)'),
    deleted: t('deleted'),
    renamed: t('renamed'),
    untracked: t('untracked'),
    ignored: t('ignored by git'),
    file: t('file'),
  };
  return labels[kind];
}

const MAX_ITEMS = 300;

/** Ignorados que são só ruído (cache, build, sessões, logs): não aparecem na lista. */
export const DEFAULT_NOISE = [
  '.DS_Store',
  '*.cache',
  '*.log',
  '.pytest_cache',
  '__pycache__',
  '.dart_tool',
  '.gradle',
  'build',
  'dist',
  'coverage',
  '.next',
  'ephemeral',
  'public/build',
  'public/hot',
  'bootstrap/cache',
  'storage/framework',
  'storage/logs',
];

/**
 * O que existe no working tree do checkout principal e não vai sozinho para a task.
 * Ficam de fora os arquivos pessoais (já copiados) e as pastas de dependências.
 */
export function listLocalChanges(
  source: string,
  opts: { personal?: string[]; deps?: string[]; noise?: string[] } = {},
): LocalItem[] {
  const isPersonal = makeMatcher(opts.personal ?? DEFAULT_PERSONAL);
  const isNoise = makeMatcher(opts.noise ?? DEFAULT_NOISE);
  const deps = new Set(opts.deps ?? DEFAULT_DEPS);
  const items: LocalItem[] = [];
  for (const e of statusEntries(source, { ignored: true })) {
    const isDir = e.path.endsWith('/');
    const rel = e.path.replace(/\/+$/, '');
    if (isPersonal(rel)) continue;
    if (e.x === '!') {
      if (!deps.has(path.posix.basename(rel)) && !isNoise(rel)) items.push({ path: rel, kind: 'ignored', isDir });
    } else if (e.x === '?') {
      items.push({ path: rel, kind: 'untracked', isDir });
    } else if (e.x === 'R' || e.x === 'C') {
      items.push({ path: rel, kind: 'renamed', orig: e.orig });
    } else if (e.x === 'D' || e.y === 'D') {
      items.push({ path: rel, kind: 'deleted' });
    } else if (e.x === 'A' && !existsInHead(source, rel)) {
      items.push({ path: rel, kind: 'new' });
    } else {
      items.push({ path: rel, kind: 'modified' });
    }
  }
  // mudanças rastreadas primeiro (o que mais provavelmente se quer levar), ignorados por último
  const order: LocalKind[] = ['modified', 'new', 'renamed', 'deleted', 'untracked', 'ignored', 'file'];
  return items.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.path.localeCompare(b.path)).slice(0, MAX_ITEMS);
}

export interface BringReport {
  /** alteração aplicada como mudança normal da task */
  applied: string[];
  /** copiado (não rastreado, ignorado ou escolhido à mão) */
  copied: string[];
  /** levado como pessoal (fora dos commits) */
  personal: string[];
  /** aplicado com conflito: o arquivo ficou com marcadores <<<<<<< para resolver */
  conflicts: string[];
  failed: { path: string; error: string }[];
}

function safeRel(source: string, rel: string): string {
  const abs = path.resolve(source, rel);
  if (!isInside(abs, source) || abs === path.resolve(source)) throw new Error(t('Path outside the repo: {0}', rel));
  return toPosix(path.relative(source, abs));
}

/** Aplica só a alteração local (diff contra o HEAD da main), não o arquivo inteiro. */
function applyLocalDiff(source: string, worktree: string, paths: string[]): 'applied' | 'conflict' | 'empty' {
  // Flags explícitas: config do usuário (diff.noprefix, diff.external, color.diff...) não pode mudar o formato do patch.
  const flags = ['--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', '-M'];
  const patch = execFileSync('git', ['-C', source, 'diff', ...flags, 'HEAD', '--', ...paths], {
    maxBuffer: 256 * 1024 * 1024,
    ...HIDE,
  });
  if (!patch.length) return 'empty';
  const run = (extra: string[]) =>
    execFileSync('git', ['-C', worktree, 'apply', '--whitespace=nowarn', ...extra, '-'], {
      input: patch,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...HIDE,
    });
  try {
    run([]);
    return 'applied';
  } catch {
    // a task pode ter saído de outro commit ou já mexido no arquivo: tenta merge de 3 vias
    try {
      run(['--3way']);
      return 'applied';
    } catch (e: any) {
      const msg = String(e.stderr ?? e.message);
      if (/conflict/i.test(msg)) return 'conflict';
      throw new Error(msg.trim());
    }
  }
}

export function bringFromMain(source: string, worktree: string, items: LocalItem[], excludeTag: string): BringReport {
  const r: BringReport = { applied: [], copied: [], personal: [], conflicts: [], failed: [] };
  const toExclude: string[] = [];
  for (const it of items) {
    try {
      const rel = safeRel(source, it.path);
      const src = path.join(source, rel);
      const dst = path.join(worktree, rel);
      if (it.personal && (it.kind === 'modified' || it.kind === 'new')) {
        copyTree(src, dst, false);
        if (existsInHead(worktree, rel)) git(worktree, ['update-index', '--skip-worktree', '--', rel]);
        else toExclude.push(rel);
        r.personal.push(rel);
      } else if (it.kind === 'untracked' || it.kind === 'ignored' || it.kind === 'file') {
        if (!fs.existsSync(src)) throw new Error(t('no longer exists in main'));
        copyTree(src, dst, it.isDir ?? fs.statSync(src).isDirectory());
        if (it.personal && it.kind !== 'ignored') {
          // pessoal = fora dos commits: rastreado → skip-worktree; senão → info/exclude
          if (it.kind === 'file' && existsInHead(worktree, rel)) git(worktree, ['update-index', '--skip-worktree', '--', rel]);
          else toExclude.push(rel);
        }
        (it.personal ? r.personal : r.copied).push(rel);
      } else {
        const paths = it.orig ? [safeRel(source, it.orig), rel] : [rel];
        const res = applyLocalDiff(source, worktree, paths);
        if (res === 'conflict') r.conflicts.push(rel);
        else if (res === 'applied') r.applied.push(rel);
        else throw new Error(t('no local change'));
      }
    } catch (e: any) {
      r.failed.push({ path: it.path, error: String(e.message ?? e) });
    }
  }
  if (toExclude.length) addExcludeBlock(source, excludeTag, toExclude);
  return r;
}
