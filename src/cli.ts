import * as path from 'node:path';
import { listLocalChanges } from './core/bring';
import { isRepoRoot } from './core/git';
import { CLAUDE_SETTINGS, hooksStatus, installHooks, uninstallHooks } from './core/hooks';
import { t } from './core/i18n';
import { sendNotice, windowForWorkspace } from './core/ipc';
import { formatSyncReport, syncMain } from './core/mainsync';
import { isInside, pidAlive, realpathSafe } from './core/paths';
import { finishTask, openPrs, prStatus, taskDiff } from './core/review';
import { STATE_ICON, SessionState, isRelevant, listSessions, needsLabel, sessionLabel, sessionStateLabel, timeAgo } from './core/sessions';
import { SyncReport } from './core/sync';
import {
  SourceFolder,
  Task,
  activeSessions,
  bringToTask,
  checkTask,
  childRepos,
  createTask,
  expandPath,
  expandSources,
  isHomeOrAbove,
  getTask,
  listTasks,
  promoteRepo,
  readWorkspaceFolders,
  removeTask,
} from './core/task';

function help(): string {
  return t(`taskspace — parallel tasks with git worktrees

  taskspace create <name> (--from <file.code-workspace> | --sources <json>) --edit repoA,repoB
                   [--root <dir>] [--base <ref>] [--no-deps] [--options <json>]
  taskspace promote <task> <repo>
  taskspace check <task>
  taskspace inspect <task>
  taskspace remove <task> [--delete-branches] [--force] [--force-branches] [--wait-pid <pid>] [--notify]
                   # --force: discard uncommitted changes and ignore open windows/sessions
                   # --force-branches: with --delete-branches, delete branches even if they have commits
  taskspace local (<task> <repo> | --source <folder>)   # what is in the main working tree
  taskspace bring <task> <repo> --items <json>          # bring those items into the task
  taskspace diff <task> [--repo <repo>]
  taskspace prs <task> [--no-gh]
  taskspace pr <task> [--title <title>] [--draft] [--allow-dirty]
  taskspace finish <task> [--wait-pid <pid>] [--notify]
  taskspace sync-main [folder | --from <ws> | --sources <json> | --repos a,b] [--dry-run] [--branch <b>]
                   [--include-busy | --include-busy-repos a,b]
                   # checkout of the default branch + pull --ff-only in each repo (skips repos where Claude is working)
  taskspace list
  taskspace status [--watch] [--all]
  taskspace hooks install|uninstall|status

  --json: machine-readable output (last line "@@RESULT <json>" or "@@ERROR <json>")
`);
}

const BOOLEAN_FLAGS = new Set([
  'force',
  'force-branches',
  'delete-branches',
  'no-deps',
  'watch',
  'all',
  'json',
  'draft',
  'allow-dirty',
  'no-gh',
  'dry-run',
  'include-busy',
  'notify',
]);

function parseArgs(argv: string[]): { pos: string[]; flags: Record<string, string | true> } {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

const log = (m: string) => console.log(m);
const list = (xs: string[]) => (xs.length ? xs.join(', ') : '-');
const str = (v: string | true | undefined) => (typeof v === 'string' ? v : undefined);

function printSync(s: SyncReport | undefined): void {
  if (!s) return;
  console.log(`     ${t('personal, modified (skip-worktree):')} ${list(s.personalModified)}`);
  console.log(`     ${t('personal, new (info/exclude):')} ${list(s.personalNew)}`);
  console.log(`     ${t('ignored files copied:')} ${list(s.ignoredCopied)}`);
  if (s.untrackedCopied.length) console.log(`     ${t('untracked files copied:')} ${list(s.untrackedCopied)}`);
  if (s.leftBehind.length) console.log(`     ${t('left only in main:')} ${list(s.leftBehind)}`);
  for (const f of s.failed ?? []) console.log(`     ${t('could not copy {0}: {1}', f.path, f.error)}`);
  for (const d of s.deps) {
    console.log(
      d.ok
        ? `     ${t('dependencies {0}: {1} in {2}s', d.path, d.method === 'clone' ? t('cloned') : t('copied'), (d.ms / 1000).toFixed(1))}`
        : `     ${t('dependencies {0}: FAILED ({1})', d.path, d.error)}`,
    );
  }
}

function printTask(task: Task): void {
  console.log(`Task ${task.id} — ${task.name}`);
  console.log(`  ${t('folder:')}    ${task.dir}`);
  console.log(`  ${t('workspace:')} ${task.workspaceFile}`);
  for (const r of task.repos) {
    if (r.role === 'edit') {
      console.log(`  ✏️  ${r.id} → ${r.worktree} (${r.branch} @ ${r.base?.slice(0, 8)})`);
      printSync(r.sync);
    }
  }
  const ctx = task.repos.filter((r) => r.role === 'context').map((r) => r.id);
  console.log(`  👁  ${t('context ({0}):', ctx.length)} ${list(ctx)}`);
}

function renderStatus(all: boolean): string {
  const now = Date.now();
  const sessions = listSessions().filter((s) => all || isRelevant(s, now));
  const byTask = new Map<string, SessionState[]>();
  for (const s of sessions) {
    const k = s.taskId ?? '';
    byTask.set(k, [...(byTask.get(k) ?? []), s]);
  }
  const line = (s: SessionState) => {
    const what = needsLabel(s.needs) ?? sessionLabel(s);
    const where = s.cwd ? path.basename(s.cwd) : '?';
    return `  ${STATE_ICON[s.state]} ${sessionStateLabel(s).padEnd(19)} ${timeAgo(s.updatedAt, now).padStart(5)}  ${where.padEnd(22)} ${what}  [${s.sessionId.slice(0, 8)}]`;
  };
  const out: string[] = [];
  for (const task of listTasks()) {
    out.push(`TASK ${task.id}`);
    const ss = byTask.get(task.id) ?? [];
    out.push(...(ss.length ? ss.map(line) : [`  ${t('(no sessions)')}`]));
    byTask.delete(task.id);
  }
  for (const [k, ss] of byTask) {
    out.push(k ? t('TASK {0} (removed)', k) : t('OUTSIDE TASKS'));
    out.push(...ss.map(line));
  }
  return out.join('\n') || t('(no sessions recorded yet)');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Espera a janela (extension host) fechar e as sessões do Claude da task terminarem. */
async function waitForClose(task: Task, pid: number): Promise<void> {
  log(t("Waiting for the task's window to close…"));
  for (let i = 0; i < 150 && pidAlive(pid); i++) await sleep(200);
  if (pidAlive(pid)) throw new Error(t("The task's window did not close (unsaved files?). Close it and try again."));
  for (let i = 0; i < 150 && activeSessions(task).length; i++) await sleep(200);
}

/** Com --notify (processo sem janela), deixa o resultado como aviso para as janelas do VS Code. */
async function notifyOutcome<T>(notify: boolean, okMessage: string, fn: () => Promise<T>): Promise<T> {
  try {
    const res = await fn();
    if (notify) sendNotice('info', `Taskspace: ${okMessage}`);
    return res;
  } catch (e: any) {
    if (notify) sendNotice('error', `Taskspace: ${t('not completed.')} ${e?.message ?? e}`);
    throw e;
  }
}

/** Repo que o usuário mandou atualizar mesmo assim; com `session`, só aquela sessão deixa de contar. */
interface AllowBusy {
  path: string;
  session?: string;
}

/**
 * Repos com o Claude no meio de um turno (o sync não troca a branch embaixo dele), com o motivo.
 * Com várias sessões no mesmo repo, o motivo é o da mais relevante: viva antes de "sem atividade",
 * no próprio repo antes de na pasta pai, e a mais recente.
 */
function busyRepos(repos: string[], allowed: AllowBusy[] = []): Map<string, { reason: string; session?: string }> {
  const best = new Map<string, { reason: string; session: string; rank: number; at: number }>();
  const ok = allowed.map((a) => ({ path: realpathSafe(a.path), session: a.session }));
  for (const s of listSessions()) {
    // "sem atividade" (stale) só muda o painel: um único comando longo também passa 30 min sem eventos.
    // Sessão que o painel não mostra mais (isRelevant) não bloqueia: você não teria como ver o motivo.
    const busy = s.state === 'working' || s.state === 'needs_input' || s.inferred === 'stale';
    if (!busy || !s.cwd || !isRelevant(s)) continue;
    const cwd = realpathSafe(s.cwd);
    // uma sessão numa pasta pai pode mexer em qualquer repo dentro dela (a pasta pessoal não conta)
    const parentCwd = !isHomeOrAbove(cwd);
    const id = s.sessionId.slice(0, 8);
    const ago = timeAgo(s.updatedAt); // o tempo sem eventos ajuda a ver quando é uma sessão presa
    const waiting = s.state === 'needs_input';
    for (const r of repos) {
      const repo = realpathSafe(r);
      if (ok.some((a) => a.path === repo && (!a.session || a.session === s.sessionId))) continue;
      const inside = isInside(cwd, repo);
      if (!inside && !(parentCwd && isInside(repo, cwd))) continue;
      const rank = (s.inferred === 'stale' ? 0 : 2) + (inside ? 1 : 0);
      const prev = best.get(r);
      if (prev && (prev.rank > rank || (prev.rank === rank && prev.at >= s.updatedAt))) continue;
      const reason = inside
        ? waiting
          ? t('Claude is waiting for you in this repo (session {0}, for {1})', id, ago)
          : t('Claude is working in this repo (session {0}, last activity {1} ago)', id, ago)
        : waiting
          ? t('Claude is waiting for you in the folder that contains this repo (session {0}, for {1})', id, ago)
          : t('Claude is working in the folder that contains this repo (session {0}, last activity {1} ago)', id, ago);
      best.set(r, { reason, session: s.sessionId, rank, at: s.updatedAt });
    }
  }
  return new Map([...best].map(([r, b]) => [r, { reason: b.reason, session: b.session }]));
}

/** --include-busy-repos: JSON (a extensão manda [{path, session}]) ou caminhos separados por vírgula. */
function allowBusyList(v: string | undefined): AllowBusy[] {
  if (!v) return [];
  const list: (string | AllowBusy)[] = v.trim().startsWith('[') ? JSON.parse(v) : v.split(',');
  return list
    .map((a) => (typeof a === 'string' ? { path: a.trim() } : a))
    .filter((a) => a.path)
    .map((a) => ({ ...a, path: path.resolve(a.path) }));
}

async function main(json: boolean): Promise<unknown> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parseArgs(rest);
  switch (cmd) {
    case 'create': {
      const name = pos[0];
      const edit = str(flags.edit);
      let sources: SourceFolder[];
      let sourceWorkspace: string | undefined;
      if (str(flags.sources)) {
        sources = expandSources(JSON.parse(str(flags.sources)!));
      } else if (str(flags.from)) {
        sourceWorkspace = path.resolve(str(flags.from)!);
        sources = expandSources(readWorkspaceFolders(sourceWorkspace));
      } else {
        throw new Error(help());
      }
      if (!name || !edit) throw new Error(help());
      const extra = str(flags.options) ? JSON.parse(str(flags.options)!) : {};
      const task = createTask({
        name,
        sources,
        edit: edit.split(',').map((s) => s.trim()).filter(Boolean),
        root: str(flags.root) ? expandPath(str(flags.root)!) : extra.root || undefined,
        base: str(flags.base) ?? extra.base,
        withDeps: flags['no-deps'] ? false : extra.withDeps !== false,
        personal: extra.personal,
        deps: extra.deps,
        bring: extra.bring,
        sourceWorkspace,
        origin: extra.origin || (sourceWorkspace ? path.basename(sourceWorkspace).replace(/\.code-workspace$/i, '') : undefined),
        log,
      });
      if (!json) {
        console.log('');
        printTask(task);
        console.log(`\n${t('Open it with: code "{0}"', task.workspaceFile)}`);
      }
      return task;
    }
    case 'promote': {
      const [taskId, repoId] = pos;
      if (!taskId || !repoId) throw new Error(help());
      const task = getTask(taskId);
      promoteRepo(task, repoId, { log });
      if (!json) printTask(task);
      return task;
    }
    case 'check': {
      const checks = checkTask(getTask(pos[0]));
      if (!json) {
        for (const c of checks) {
          console.log(t('{0}: {1} commit(s) on the branch, {2} uncommitted file(s)', c.id, c.ahead, c.dirty.length));
          for (const d of c.dirty) console.log(`   ${d}`);
        }
      }
      return checks;
    }
    case 'inspect': {
      const task = getTask(pos[0]);
      const res = { task, checks: checkTask(task), activeSessions: activeSessions(task), window: windowForWorkspace(task.workspaceFile) };
      if (!json) console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'remove': {
      const task = getTask(pos[0]);
      return notifyOutcome(!!flags.notify, t('Task "{0}" removed.', task.id), async () => {
        const waitPid = Number(str(flags['wait-pid']));
        if (waitPid > 0) await waitForClose(task, waitPid);
        removeTask(task, {
          force: !!flags.force,
          forceBranches: !!flags['force-branches'],
          deleteBranches: !!flags['delete-branches'],
          log,
        });
        log(t('Task {0} removed.', task.id));
        return { removed: task.id };
      });
    }
    case 'local': {
      let source: string;
      let opts: { personal?: string[]; deps?: string[]; noise?: string[] } = {};
      if (str(flags.source)) {
        source = path.resolve(str(flags.source)!);
      } else {
        const task = getTask(pos[0]);
        const r = task.repos.find((x) => x.id === pos[1]);
        if (!r) throw new Error(t('Repo "{0}" is not part of task {1}.', pos[1], task.id));
        source = r.source;
        opts = { ...(task.options ?? {}) };
      }
      if (str(flags.options)) opts = { ...opts, ...JSON.parse(str(flags.options)!) };
      const items = listLocalChanges(source, opts);
      if (!json) for (const it of items) console.log(`${it.kind.padEnd(10)} ${it.orig ? `${it.orig} → ` : ''}${it.path}${it.isDir ? '/' : ''}`);
      return items;
    }
    case 'bring': {
      const items = JSON.parse(str(flags.items) ?? '[]');
      const res = bringToTask(getTask(pos[0]), pos[1], items);
      if (!json) console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'diff': {
      const res = taskDiff(getTask(pos[0]), str(flags.repo));
      if (!json) {
        for (const d of res) {
          console.log(t('{0} (base {1}): {2} file(s)', d.id, d.base.slice(0, 8), d.files.length));
          for (const f of d.files) console.log(`   ${f.status} ${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}`);
        }
      }
      return res;
    }
    case 'prs': {
      const res = prStatus(getTask(pos[0]), !flags['no-gh']);
      if (!json) {
        for (const s of res) {
          const pr = s.pr ? `PR #${s.pr.number} ${s.pr.isDraft ? t('draft') : s.pr.state} ${s.pr.url}` : t('no PR');
          console.log(t('{0}: {1} commit(s), {2} uncommitted, {3}', s.id, s.ahead, s.dirty.length, pr));
        }
      }
      return res;
    }
    case 'pr': {
      const res = openPrs(getTask(pos[0]), { title: str(flags.title), draft: !!flags.draft, allowDirty: !!flags['allow-dirty'], log });
      if (!json) for (const s of res) if (s.pr) console.log(`${s.id}: ${s.pr.url}`);
      return res;
    }
    case 'finish': {
      const task = getTask(pos[0]);
      return notifyOutcome(!!flags.notify, t('Task "{0}" finished.', task.id), async () => {
        const waitPid = Number(str(flags['wait-pid']));
        if (waitPid > 0) await waitForClose(task, waitPid);
        finishTask(task, { log });
        log(t('Task {0} finished.', task.id));
        return { finished: task.id };
      });
    }
    case 'sync-main': {
      let repos: string[];
      // nomes do relatório: os das pastas abertas (dois "api" de pastas diferentes não ficam iguais)
      const ids = new Map<string, string>();
      const fromFolders = (folders: SourceFolder[]) => expandSources(folders).map((s) => (ids.set(s.path, s.id), s.path));
      if (str(flags.sources)) repos = fromFolders(JSON.parse(str(flags.sources)!));
      else if (str(flags.from)) repos = fromFolders(readWorkspaceFolders(path.resolve(str(flags.from)!)));
      else if (str(flags.repos)) repos = str(flags.repos)!.split(',').map((p) => path.resolve(p.trim()));
      // padrão: os repos que são subpastas da pasta indicada (ou da atual)
      else repos = childRepos(path.resolve(pos[0] ?? process.cwd()));
      repos = repos.filter((r) => isRepoRoot(r));
      if (!repos.length) throw new Error(t('No git repository found.'));
      const dryRun = !!flags['dry-run'];
      const results = await syncMain(repos, {
        branch: str(flags.branch),
        dryRun,
        skip: flags['include-busy'] ? new Map() : busyRepos(repos, allowBusyList(str(flags['include-busy-repos']))),
        ids,
        onResult: (r) => json && log(`${r.status === 'ok' ? '✔' : r.status === 'skipped' ? '⏸' : '✖'} ${r.id}: ${r.message}`),
      });
      if (!json) {
        const rep = formatSyncReport(results, dryRun, !!process.stdout.isTTY);
        console.log(rep.text);
        if (results.some((r) => r.status === 'skipped')) {
          console.log(`\n${t('To update the skipped repos anyway, run again with --include-busy-repos <paths> (only those) or --include-busy (all); best when the session is stuck.')}`);
        }
        if (rep.problems) process.exitCode = 1;
      }
      return results;
    }
    case 'list': {
      const ts = listTasks();
      if (!json) {
        if (!ts.length) console.log(t('(no tasks)'));
        ts.forEach(printTask);
      }
      return ts;
    }
    case 'status': {
      if (flags.watch) {
        const draw = () => process.stdout.write('\x1b[2J\x1b[H' + renderStatus(!!flags.all) + '\n');
        draw();
        setInterval(draw, 1000);
        await new Promise(() => {});
      }
      console.log(renderStatus(!!flags.all));
      return undefined;
    }
    case 'hooks': {
      const sub = pos[0];
      if (sub === 'install') {
        const { backup } = installHooks(path.join(__dirname, 'hook.js'));
        log(t('Hooks installed in {0}', CLAUDE_SETTINGS) + (backup ? `\n${t('Backup: {0}', backup)}` : ''));
      } else if (sub === 'uninstall') {
        uninstallHooks();
        log(t('Taskspace hooks removed.'));
      } else {
        log(hooksStatus());
      }
      return hooksStatus();
    }
    default:
      console.log(help());
      return undefined;
  }
}

const json = process.argv.includes('--json');
main(json)
  .then((res) => {
    if (json) console.log(`@@RESULT ${JSON.stringify(res ?? null)}`);
  })
  .catch((e: any) => {
    const msg = String(e?.message ?? e);
    if (json) console.log(`@@ERROR ${JSON.stringify(msg)}`);
    else console.error(msg);
    process.exitCode = 1;
  });
