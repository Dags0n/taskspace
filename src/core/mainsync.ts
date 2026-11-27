/**
 * "git checkout <branch padrão> && git pull --ff-only" em vários repos, com checagens para
 * só trocar de branch / atualizar quando isso não atrapalhar alteração sem commit.
 */
import { execFile } from 'node:child_process';
import * as path from 'node:path';

export interface SyncMainOptions {
  /** força uma branch para todos; padrão: a branch padrão de cada repo (origin/HEAD), ou main */
  branch?: string;
  /** só faz fetch e diz o que aconteceria */
  dryRun?: boolean;
  concurrency?: number;
  /** repos a pular, com o motivo (ex.: Claude trabalhando nele agora) */
  skip?: Map<string, string>;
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
}

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  // Sem isso, um remote https sem credencial fica parado esperando usuário/senha.
  GIT_TERMINAL_PROMPT: '0',
  // Idem para ssh com chave sem agente: falha em vez de travar esperando a senha.
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
};

function run(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) =>
    execFile('git', ['-C', cwd, ...args], { env: GIT_ENV, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout ?? ''}${stderr ?? ''}`.trim() }),
    ),
  );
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
  const id = path.basename(repo);
  const branch = opts.branch ?? (await defaultBranchOf(repo));
  const base = { id, path: repo, branch };
  const fail = (message: string, detail?: string): RepoSyncResult => ({
    ...base,
    status: 'problem',
    message,
    detail: detail ? cleanDetail(detail) : undefined,
  });

  const skipReason = opts.skip?.get(repo);
  if (skipReason) return { ...base, status: 'skipped', message: `pulado: ${skipReason}` };

  const current = await out(repo, ['branch', '--show-current']);
  if (!current) return fail('pulado: HEAD destacado (detached), sem branch atual');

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
  const fetched = await run(repo, ['fetch', '--quiet', remote]);
  if (!fetched.ok) return fail(`fetch falhou: ${firstError(fetched.out)}`, fetched.out);
  const up = await run(repo, ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`]);
  if (!up.ok) return fail(`não dá para dar pull: ${firstError(up.out)}`);
  const upstream = up.out;
  const behind = Number(await out(repo, ['rev-list', '--count', `${branch}..${upstream}`])) || 0;
  const ahead = Number(await out(repo, ['rev-list', '--count', `${upstream}..${branch}`])) || 0;
  if (ahead > 0 && behind > 0) {
    return fail(`${branch} divergiu de ${upstream} (${ahead} commit(s) só local, ${behind} só remoto): o pull --ff-only recusa`);
  }
  if (switching) {
    const c = await clashes('HEAD', branch);
    if (c) return fail(`não trocou de branch: alteração sem commit em arquivo que muda entre ${current} e ${branch} (${c})`);
  }
  const c2 = behind > 0 ? await clashes(branch, upstream) : '';
  if (c2) return fail(`não atualizou: alteração sem commit em arquivo que muda no remoto (${c2})${switching ? `; continua em ${current}` : ''}`);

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
      message: behind > 0 ? `receberia ${behind} commit(s) novo(s)` : 'já está atualizada',
    };
  }

  if (switching) {
    const co = await run(repo, ['checkout', '-q', branch]);
    if (!co.ok) return fail(`checkout ${branch} falhou: ${firstError(co.out)}`, co.out);
  }
  const before = await out(repo, ['rev-parse', 'HEAD']);
  const merged = await run(repo, ['merge', '--ff-only', '-q', upstream]);
  if (!merged.ok) {
    return fail(`pull falhou: ${firstError(merged.out)}${switching ? ` (já trocou para ${branch}; estava em ${current})` : ''}`, merged.out);
  }
  const after = await out(repo, ['rev-parse', 'HEAD']);
  const n = before === after ? 0 : Number(await out(repo, ['rev-list', '--count', `${before}..${after}`])) || 0;
  return {
    ...base,
    ...extra,
    status: 'ok',
    newCommits: n,
    message: n ? `atualizada: ${n} commit(s) novo(s) (${before.slice(0, 8)} → ${after.slice(0, 8)})` : 'já estava atualizada',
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
        results[i] = { id: path.basename(repos[i]), path: repos[i], branch: opts.branch ?? '?', status: 'problem', message: String(e?.message ?? e) };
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
  const sim = dryRun ? '[simulação] ' : '';
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${BOLD}▸ ${r.id}${RESET}`);
    if (r.status === 'ok') {
      const from = r.from
        ? r.carried
          ? ` ${YELLOW}(estava em ${r.from}; ${r.carried} arquivo(s) sem commit ${dryRun ? 'viriam' : 'vieram'} junto)${RESET}`
          : ` ${DIM}(estava em ${r.from})${RESET}`
        : '';
      const local = r.localAhead ? ` ${YELLOW}(${r.localAhead} commit(s) local(is) não enviados)${RESET}` : '';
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
  const label = dryRun ? ' [simulação]' : '';
  lines.push('');
  if (carried.length) {
    lines.push(`${YELLOW}${BOLD}Alterações sem commit que ${dryRun ? 'iriam' : 'agora estão'} na branch padrão${label}:${RESET}`);
    for (const r of carried) lines.push(`  ${r.id} — vindos de ${r.from}`);
  }
  if (skipped.length) {
    lines.push(`${YELLOW}${BOLD}Pulados${label}:${RESET}`);
    for (const r of skipped) lines.push(`  ${r.id} — ${r.message.replace(/^pulado: /, '')}`);
  }
  if (!problems.length) {
    lines.push(`${GREEN}${BOLD}Tudo certo${label}:${RESET} ${ok.length} repositório(s) na branch padrão e atualizados.`);
  } else {
    lines.push(`${RED}${BOLD}${problems.length} de ${results.length} repositório(s) com problema${label}:${RESET}`);
    for (const r of problems) lines.push(`  ${r.id} — ${r.message}`);
  }
  return { text: lines.join('\n'), problems: problems.length };
}
