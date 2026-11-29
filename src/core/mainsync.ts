/**
 * "git checkout <branch padrão> && git pull --ff-only" em vários repos, com checagens para
 * só trocar de branch / atualizar quando isso não atrapalhar alteração sem commit.
 */
import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { t } from './i18n';
import { HIDE } from './platform';

export interface SyncMainOptions {
  /** força uma branch para todos; padrão: a branch padrão de cada repo (origin/HEAD), ou main */
  branch?: string;
  /** só faz fetch e diz o que aconteceria */
  dryRun?: boolean;
  concurrency?: number;
  /** repos a pular, com o motivo (ex.: Claude trabalhando nele agora) e a sessão responsável */
  skip?: Map<string, { reason: string; session?: string }>;
  /** nome de cada repo no relatório (por caminho); padrão: o nome da pasta */
  ids?: Map<string, string>;
  onResult?: (r: RepoSyncResult) => void;
}

export interface RepoSyncResult {
  id: string;
  path: string;
  branch: string;
  status: 'ok' | 'problem' | 'skipped';
  message: string;
  /** branch em que estava, se trocou (ou trocaria) */
  from?: string;
  /** arquivos sem commit que vieram (ou viriam) junto na troca de branch */
  carried?: number;
  newCommits?: number;
  /** commits locais na branch que não estão no remoto */
  localAhead?: number;
  /** saída do git quando algo falha */
  detail?: string;
  /** sessão do Claude que fez o repo ser pulado (para liberar só ela, se você confirmar) */
  busySession?: string;
}

// Sem isso, um remote https sem credencial fica parado esperando usuário/senha.
const BASE_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

function run(cwd: string, args: string[], env: NodeJS.ProcessEnv = BASE_ENV): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) =>
    execFile('git', ['-C', cwd, ...args], { env, maxBuffer: 64 * 1024 * 1024, ...HIDE }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout ?? ''}${stderr ?? ''}`.trim() }),
    ),
  );
}

/**
 * Para o fetch: ssh com chave sem agente falha em vez de travar esperando a senha (BatchMode).
 * Só quando o usuário não configurou o próprio ssh (core.sshCommand, ex.: agente do 1Password).
 */
async function fetchEnv(repo: string): Promise<NodeJS.ProcessEnv> {
  if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH) return BASE_ENV;
  const custom = (await run(repo, ['config', '--get', 'core.sshCommand'])).out;
  return custom ? BASE_ENV : { ...BASE_ENV, GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
}

async function out(cwd: string, args: string[]): Promise<string> {
  const r = await run(cwd, args);
  return r.ok ? r.out : '';
}

function firstError(text: string): string {
  const lines = text.split('\n');
  const line =
    lines.find((l) => /^(fatal|error):|\[rejected\]/.test(l)) ?? lines.find((l) => l.trim() && !l.startsWith('hint:')) ?? '';
  return line.trim().replace(/\s{2,}/g, ' ');
}

function cleanDetail(text: string): string {
  return text
    .split('\n')
    .filter((l) => !l.startsWith('hint:'))
    .join('\n');
}

async function defaultBranchOf(repo: string): Promise<string> {
  const ref = await out(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  return ref.replace(/^origin\//, '') || 'main';
}

async function syncOne(repo: string, opts: SyncMainOptions): Promise<RepoSyncResult> {
  const id = opts.ids?.get(repo) ?? path.basename(repo);
  const branch = opts.branch ?? (await defaultBranchOf(repo));
  const base = { id, path: repo, branch };
  const fail = (message: string, detail?: string): RepoSyncResult => ({
    ...base,
    status: 'problem',
    message,
    detail: detail ? cleanDetail(detail) : undefined,
  });

  const busy = opts.skip?.get(repo);
  if (busy) return { ...base, status: 'skipped', message: t('skipped: {0}', busy.reason), busySession: busy.session };

  const current = await out(repo, ['branch', '--show-current']);
  if (!current) return fail(t('skipped: detached HEAD, no current branch'));

  const changed = (await out(repo, ['diff', '--name-only', 'HEAD'])).split('\n').filter(Boolean);
  const switching = current !== branch;
  // Arquivos com alteração sem commit que também mudam entre os dois commits: é o que faz o git recusar.
  const clashes = async (a: string, b: string): Promise<string> => {
    if (!changed.length) return '';
    const between = new Set((await out(repo, ['diff', '--name-only', a, b])).split('\n').filter(Boolean));
    return changed.filter((f) => between.has(f)).join(', ');
  };

  // Fetch e checagens antes do checkout, para não deixar o repo trocado de branch e sem atualizar.
  const remote = (await out(repo, ['config', `branch.${branch}.remote`])) || 'origin';
  const fetched = await run(repo, ['fetch', '--quiet', remote], await fetchEnv(repo));
  if (!fetched.ok) return fail(t('fetch failed: {0}', firstError(fetched.out)), fetched.out);
  const up = await run(repo, ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`]);
  if (!up.ok) return fail(t('cannot pull: {0}', firstError(up.out)));
  const upstream = up.out;
  const behind = Number(await out(repo, ['rev-list', '--count', `${branch}..${upstream}`])) || 0;
  const ahead = Number(await out(repo, ['rev-list', '--count', `${upstream}..${branch}`])) || 0;
  if (ahead > 0 && behind > 0) {
    return fail(t('{0} diverged from {1} ({2} local-only commit(s), {3} remote-only): pull --ff-only refuses', branch, upstream, ahead, behind));
  }
  if (switching) {
    const c = await clashes('HEAD', branch);
    if (c) return fail(t('did not switch branch: uncommitted change in a file that differs between {0} and {1} ({2})', current, branch, c));
  }
  const c2 = behind > 0 ? await clashes(branch, upstream) : '';
  if (c2) {
    return fail(
      switching
        ? t('not updated: uncommitted change in a file that changes on the remote ({0}); still on {1}', c2, current)
        : t('not updated: uncommitted change in a file that changes on the remote ({0})', c2),
    );
  }

  const extra = {
    from: switching ? current : undefined,
    carried: switching && changed.length ? changed.length : undefined,
    localAhead: ahead || undefined,
  };

  if (opts.dryRun) {
    return {
      ...base,
      ...extra,
      status: 'ok',
      newCommits: behind,
      message: behind > 0 ? t('would receive {0} new commit(s)', behind) : t('already up to date'),
    };
  }

  if (switching) {
    const co = await run(repo, ['checkout', '-q', branch]);
    if (!co.ok) return fail(t('checkout {0} failed: {1}', branch, firstError(co.out)), co.out);
  }
  const before = await out(repo, ['rev-parse', 'HEAD']);
  const merged = await run(repo, ['merge', '--ff-only', '-q', upstream]);
  if (!merged.ok) {
    return fail(
      switching
        ? t('pull failed: {0} (already switched to {1}; was on {2})', firstError(merged.out), branch, current)
        : t('pull failed: {0}', firstError(merged.out)),
      merged.out,
    );
  }
  const after = await out(repo, ['rev-parse', 'HEAD']);
  const n = before === after ? 0 : Number(await out(repo, ['rev-list', '--count', `${before}..${after}`])) || 0;
  return {
    ...base,
    ...extra,
    status: 'ok',
    newCommits: n,
    message: n ? t('updated: {0} new commit(s) ({1} → {2})', n, before.slice(0, 8), after.slice(0, 8)) : t('was already up to date'),
  };
}

/** Roda em paralelo (fetch é o que demora), um worker por repo; resultados na ordem dos repos. */
export async function syncMain(repos: string[], opts: SyncMainOptions = {}): Promise<RepoSyncResult[]> {
  const results: RepoSyncResult[] = new Array(repos.length);
  let next = 0;
  const worker = async () => {
    while (next < repos.length) {
      const i = next++;
      try {
        results[i] = await syncOne(repos[i], opts);
      } catch (e: any) {
        results[i] = { id: opts.ids?.get(repos[i]) ?? path.basename(repos[i]), path: repos[i], branch: opts.branch ?? '?', status: 'problem', message: String(e?.message ?? e) };
      }
      opts.onResult?.(results[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 4, repos.length) }, worker));
  return results;
}

/** Relatório por repo e resumo final (com cores opcionais para terminal). */
export function formatSyncReport(results: RepoSyncResult[], dryRun: boolean, colors = false): { text: string; problems: number } {
  const c = (code: string) => (colors ? code : '');
  const [RED, GREEN, YELLOW, DIM, BOLD, RESET] = ['\x1b[31m', '\x1b[32m', '\x1b[33m', '\x1b[2m', '\x1b[1m', '\x1b[0m'].map(c);
  const sim = dryRun ? `${t('[dry run]')} ` : '';
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${BOLD}▸ ${r.id}${RESET}`);
    if (r.status === 'ok') {
      const from = r.from
        ? r.carried
          ? ` ${YELLOW}(${dryRun ? t('was on {0}; {1} uncommitted file(s) would come along', r.from, r.carried) : t('was on {0}; {1} uncommitted file(s) came along', r.from, r.carried)})${RESET}`
          : ` ${DIM}(${t('was on {0}', r.from)})${RESET}`
        : '';
      const local = r.localAhead ? ` ${YELLOW}(${t('{0} local commit(s) not pushed', r.localAhead)})${RESET}` : '';
      lines.push(`  ${GREEN}✔ ${sim}${r.branch} ${r.message}${RESET}${local}${from}`);
    } else if (r.status === 'skipped') {
      lines.push(`  ${YELLOW}⏸ ${r.message}${RESET}`);
    } else {
      lines.push(`  ${RED}✖ ${r.message}${RESET}`);
      if (r.detail) for (const d of r.detail.split('\n')) lines.push(`    ${DIM}${d}${RESET}`);
    }
  }
  const ok = results.filter((r) => r.status === 'ok');
  const problems = results.filter((r) => r.status === 'problem');
  const skipped = results.filter((r) => r.status === 'skipped');
  const carried = ok.filter((r) => r.carried);
  const label = dryRun ? ` ${t('[dry run]')}` : '';
  lines.push('');
  if (carried.length) {
    lines.push(`${YELLOW}${BOLD}${dryRun ? t('Uncommitted changes that would move to the default branch') : t('Uncommitted changes now on the default branch')}${label}:${RESET}`);
    for (const r of carried) lines.push(`  ${r.id} — ${t('from {0}', r.from)}`);
  }
  if (skipped.length) {
    lines.push(`${YELLOW}${BOLD}${t('Skipped')}${label}:${RESET}`);
    for (const r of skipped) lines.push(`  ${r.id} — ${r.message}`);
  }
  if (!problems.length) {
    lines.push(`${GREEN}${BOLD}${t('All good')}${label}:${RESET} ${t('{0} repo(s) on the default branch and up to date.', ok.length)}`);
  } else {
    lines.push(`${RED}${BOLD}${t('{0} of {1} repo(s) with problems', problems.length, results.length)}${label}:${RESET}`);
    for (const r of problems) lines.push(`  ${r.id} — ${r.message}`);
  }
  return { text: lines.join('\n'), problems: problems.length };
}
