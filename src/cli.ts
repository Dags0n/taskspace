import * as fs from 'node:fs';
import * as path from 'node:path';
import { CLAUDE_SETTINGS, hooksStatus, installHooks, uninstallHooks } from './core/hooks';
import { sendNotice, windowForWorkspace } from './core/ipc';
import { isInside, pidAlive, realpathSafe } from './core/paths';
import { STATE_ICON, STATE_LABEL, SessionState, isRelevant, listSessions, sessionLabel, timeAgo } from './core/sessions';
import { listLocalChanges } from './core/bring';
import { isRepoRoot } from './core/git';
import { formatSyncReport, syncMain } from './core/mainsync';
import { finishTask, openPrs, prStatus, taskDiff } from './core/review';
import { SyncReport } from './core/sync';
import {
  SourceFolder,
  Task,
  activeSessions,
  bringToTask,
  checkTask,
  createTask,
  expandPath,
  getTask,
  listTasks,
  promoteRepo,
  readWorkspaceFolders,
  removeTask,
} from './core/task';

const HELP = `taskspace — tasks paralelas com worktrees

  taskspace create <nome> (--from <arquivo.code-workspace> | --sources <json>) --edit repoA,repoB
                   [--root <dir>] [--base <ref>] [--no-deps] [--options <json>]
  taskspace promote <task> <repo>
  taskspace check <task>
  taskspace inspect <task>
  taskspace remove <task> [--delete-branches] [--force] [--force-branches] [--wait-pid <pid>] [--notify]
                   # --force: descarta mudanças não commitadas e ignora janela/sessões abertas
                   # --force-branches: com --delete-branches, apaga mesmo branches com commits
  taskspace local (<task> <repo> | --source <pasta>)   # o que está no working tree da main
  taskspace bring <task> <repo> --items <json>          # leva esses itens para a task
  taskspace diff <task> [--repo <repo>]
  taskspace prs <task> [--no-gh]
  taskspace pr <task> [--title <título>] [--draft] [--allow-dirty]
  taskspace finish <task> [--wait-pid <pid>] [--notify]
  taskspace sync-main [pasta | --from <ws> | --sources <json> | --repos a,b] [--dry-run] [--branch <b>] [--include-busy]
                   # checkout da branch padrão + pull --ff-only em cada repo (pula repos com Claude trabalhando)
  taskspace list
  taskspace status [--watch] [--all]
  taskspace hooks install|uninstall|status

  --json: saída para máquinas (última linha "@@RESULT <json>" ou "@@ERROR <json>")
`;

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
  console.log(`     pessoais modificados (skip-worktree): ${list(s.personalModified)}`);
  console.log(`     pessoais novos (info/exclude):        ${list(s.personalNew)}`);
  console.log(`     ignorados copiados:                   ${list(s.ignoredCopied)}`);
  if (s.untrackedCopied.length) console.log(`     não rastreados copiados:              ${list(s.untrackedCopied)}`);
  if (s.leftBehind.length) console.log(`     ficaram só na main:                   ${list(s.leftBehind)}`);
  for (const d of s.deps) {
    console.log(
      d.ok
        ? `     deps ${d.path}: ${d.method} em ${(d.ms / 1000).toFixed(1)}s`
        : `     deps ${d.path}: FALHOU (${d.error})`,
    );
  }
}

function printTask(t: Task): void {
  console.log(`Task ${t.id} — ${t.name}`);
  console.log(`  pasta:     ${t.dir}`);
  console.log(`  workspace: ${t.workspaceFile}`);
  for (const r of t.repos) {
    if (r.role === 'edit') {
      console.log(`  ✏️  ${r.id} → ${r.worktree} (${r.branch} @ ${r.base?.slice(0, 8)})`);
      printSync(r.sync);
    }
  }
  const ctx = t.repos.filter((r) => r.role === 'context').map((r) => r.id);
  console.log(`  👁  contexto (${ctx.length}): ${list(ctx)}`);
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
    const what = s.needs ?? sessionLabel(s);
    const where = s.cwd ? path.basename(s.cwd) : '?';
    return `  ${STATE_ICON[s.state]} ${STATE_LABEL[s.state].padEnd(17)} ${timeAgo(s.updatedAt, now).padStart(5)}  ${where.padEnd(22)} ${what}  [${s.sessionId.slice(0, 8)}]`;
  };
  const out: string[] = [];
  for (const t of listTasks()) {
    out.push(`TASK ${t.id}`);
    const ss = byTask.get(t.id) ?? [];
    out.push(...(ss.length ? ss.map(line) : ['  (nenhuma sessão)']));
    byTask.delete(t.id);
  }
  for (const [k, ss] of byTask) {
    out.push(k ? `TASK ${k} (removida)` : 'FORA DE TASKS');
    out.push(...ss.map(line));
  }
  return out.join('\n') || '(nenhuma sessão registrada ainda)';
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Espera a janela (extension host) fechar e as sessões do Claude da task terminarem. */
async function waitForClose(task: Task, pid: number): Promise<void> {
  log(`Esperando a janela da task fechar…`);
  for (let i = 0; i < 150 && pidAlive(pid); i++) await sleep(200);
  if (pidAlive(pid)) throw new Error('A janela da task não fechou (arquivos não salvos?). Feche-a e tente de novo.');
  for (let i = 0; i < 150 && activeSessions(task).length; i++) await sleep(200);
}

/** Com --notify (processo sem janela), deixa o resultado como aviso para as janelas do VS Code. */
async function notifyOutcome<T>(notify: boolean, okMessage: string, fn: () => Promise<T>): Promise<T> {
  try {
    const res = await fn();
    if (notify) sendNotice('info', `Taskspace: ${okMessage}`);
    return res;
  } catch (e: any) {
    if (notify) sendNotice('error', `Taskspace: não concluído. ${e?.message ?? e}`);
    throw e;
  }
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
        sources = JSON.parse(str(flags.sources)!);
      } else if (str(flags.from)) {
        sourceWorkspace = path.resolve(str(flags.from)!);
        sources = readWorkspaceFolders(sourceWorkspace);
      } else {
        throw new Error(HELP);
      }
      if (!name || !edit) throw new Error(HELP);
      const extra = str(flags.options) ? JSON.parse(str(flags.options)!) : {};
      const t = createTask({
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
        log,
      });
      if (!json) {
        console.log('');
        printTask(t);
        console.log(`\nAbra com: code "${t.workspaceFile}"`);
      }
      return t;
    }
    case 'promote': {
      const [taskId, repoId] = pos;
      if (!taskId || !repoId) throw new Error(HELP);
      const t = getTask(taskId);
      promoteRepo(t, repoId, { log });
      if (!json) printTask(t);
      return t;
    }
    case 'check': {
      const checks = checkTask(getTask(pos[0]));
      if (!json) {
        for (const c of checks) {
          console.log(`${c.id}: ${c.ahead} commit(s) na branch, ${c.dirty.length} arquivo(s) não commitado(s)`);
          for (const d of c.dirty) console.log(`   ${d}`);
        }
      }
      return checks;
    }
    case 'inspect': {
      const t = getTask(pos[0]);
      const res = { task: t, checks: checkTask(t), activeSessions: activeSessions(t), window: windowForWorkspace(t.workspaceFile) };
      if (!json) console.log(JSON.stringify(res, null, 2));
      return res;
    }
    case 'remove': {
      const t = getTask(pos[0]);
      return notifyOutcome(!!flags.notify, `Task "${t.id}" removida.`, async () => {
        const waitPid = Number(str(flags['wait-pid']));
        if (waitPid > 0) await waitForClose(t, waitPid);
        removeTask(t, {
          force: !!flags.force,
          forceBranches: !!flags['force-branches'],
          deleteBranches: !!flags['delete-branches'],
          log,
        });
        log(`Task ${t.id} removida.`);
        return { removed: t.id };
      });
    }
    case 'local': {
      let source: string;
      let opts: { personal?: string[]; deps?: string[]; noise?: string[] } = {};
      if (str(flags.source)) {
        source = path.resolve(str(flags.source)!);
      } else {
        const t = getTask(pos[0]);
        const r = t.repos.find((x) => x.id === pos[1]);
        if (!r) throw new Error(`Repo "${pos[1]}" não faz parte da task ${t.id}.`);
        source = r.source;
        opts = { ...(t.options ?? {}) };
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
      if (!json) for (const d of res) {
        console.log(`${d.id} (base ${d.base.slice(0, 8)}): ${d.files.length} arquivo(s)`);
        for (const f of d.files) console.log(`   ${f.status} ${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}`);
      }
      return res;
    }
    case 'prs': {
      const res = prStatus(getTask(pos[0]), !flags['no-gh']);
      if (!json) for (const s of res) {
        const pr = s.pr ? `PR #${s.pr.number} ${s.pr.isDraft ? 'rascunho' : s.pr.state} ${s.pr.url}` : 'sem PR';
        console.log(`${s.id}: ${s.ahead} commit(s), ${s.dirty.length} não commitado(s), ${pr}`);
      }
      return res;
    }
    case 'pr': {
      const res = openPrs(getTask(pos[0]), { title: str(flags.title), draft: !!flags.draft, allowDirty: !!flags['allow-dirty'], log });
      if (!json) for (const s of res) if (s.pr) console.log(`${s.id}: ${s.pr.url}`);
      return res;
    }
    case 'finish': {
      const t = getTask(pos[0]);
      return notifyOutcome(!!flags.notify, `Task "${t.id}" finalizada.`, async () => {
        const waitPid = Number(str(flags['wait-pid']));
        if (waitPid > 0) await waitForClose(t, waitPid);
        finishTask(t, { log });
        log(`Task ${t.id} finalizada.`);
        return { finished: t.id };
      });
    }
    case 'sync-main': {
      let repos: string[];
      if (str(flags.sources)) repos = (JSON.parse(str(flags.sources)!) as SourceFolder[]).map((s) => s.path);
      else if (str(flags.from)) repos = readWorkspaceFolders(path.resolve(str(flags.from)!)).map((s) => s.path);
      else if (str(flags.repos)) repos = str(flags.repos)!.split(',').map((p) => path.resolve(p.trim()));
      else {
        // padrão: os repos que são subpastas da pasta indicada (ou da atual)
        const root = path.resolve(pos[0] ?? process.cwd());
        repos = fs
          .readdirSync(root, { withFileTypes: true })
          .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, '.git')))
          .map((d) => path.join(root, d.name))
          .sort();
      }
      repos = repos.filter((r) => isRepoRoot(r));
      if (!repos.length) throw new Error('Nenhum repositório git encontrado.');

      // Não troca a branch embaixo de um Claude que está trabalhando (ou esperando você) naquele repo.
      const skip = new Map<string, string>();
      if (!flags['include-busy']) {
        for (const s of listSessions()) {
          if ((s.state !== 'working' && s.state !== 'needs_input') || !s.cwd) continue;
          const cwd = realpathSafe(s.cwd);
          for (const r of repos) {
            if (isInside(cwd, realpathSafe(r))) {
              skip.set(r, `Claude ${s.state === 'working' ? 'trabalhando' : 'esperando você'} nesse repo agora (sessão ${s.sessionId.slice(0, 8)}; use --include-busy para incluir)`);
            }
          }
        }
      }
      const dryRun = !!flags['dry-run'];
      const results = await syncMain(repos, {
        branch: str(flags.branch),
        dryRun,
        skip,
        onResult: (r) => json && log(`${r.status === 'ok' ? '✔' : r.status === 'skipped' ? '⏸' : '✖'} ${r.id}: ${r.message}`),
      });
      if (!json) {
        const rep = formatSyncReport(results, dryRun, !!process.stdout.isTTY);
        console.log(rep.text);
        if (rep.problems) process.exitCode = 1;
      }
      return results;
    }
    case 'list': {
      const ts = listTasks();
      if (!json) {
        if (!ts.length) console.log('(nenhuma task)');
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
        log(`Hooks instalados em ${CLAUDE_SETTINGS}${backup ? `\nBackup: ${backup}` : ''}`);
      } else if (sub === 'uninstall') {
        uninstallHooks();
        log('Hooks do Taskspace removidos.');
      } else {
        log(hooksStatus());
      }
      return hooksStatus();
    }
    default:
      console.log(HELP);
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
