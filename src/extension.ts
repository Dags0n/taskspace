import { execFile, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { BringReport, LocalItem, kindLabel } from './core/bring';
import { ghPath } from './core/github';
import { HooksStatus, deployHook, hooksStatus, installHooks, uninstallHooks } from './core/hooks';
import { language, setLanguage, t } from './core/i18n';
import { WindowInfo, claimNotices, listWindows, ownerWindow, registerWindow, sendRequest, takeRequests, unregisterWindow } from './core/ipc';
import { RepoSyncResult, formatSyncReport } from './core/mainsync';
import { BIN_DIR, NOTICES_DIR, REQUESTS_DIR, SESSIONS_DIR, TASKSPACE_HOME, TASKS_INDEX_DIR, WINDOWS_DIR, isInside, realpathSafe } from './core/paths';
import { HIDE, installMacNotifier, systemNotify, toPosix } from './core/platform';
import { RepoDiff, RepoPrStatus, finishBlockers } from './core/review';
import {
  STATE_ICON,
  STATE_PRIORITY,
  SessionState,
  SessionStateName,
  isRelevant,
  listSessions,
  needsLabel,
  sessionHint,
  sessionLabel,
  sessionStateLabel,
  stateLabel,
  timeAgo,
} from './core/sessions';
import { SourceFolder, Task, TaskRepo, expandSources, findTaskForPath, listTasks, refreshClaudeMd, slugify, taskOrigin, taskParents } from './core/task';

const windowId = crypto.randomUUID();
/** app de notificações do macOS (o clique abre a janela da sessão); undefined: aviso pelo AppleScript */
let macNotifier: string | undefined;
let cliPath = '';
let hookSrc = '';
let walkthroughId = '';
let output: vscode.OutputChannel;
let extCtx: vscode.ExtensionContext;

// ---------- utilitários ----------

function currentWorkspaceFile(): string | undefined {
  const wf = vscode.workspace.workspaceFile;
  return wf?.scheme === 'file' ? realpathSafe(wf.fsPath) : undefined;
}

/** A task aberta nesta janela, se esta for uma janela de task. */
function currentTask(): Task | undefined {
  const wf = currentWorkspaceFile();
  return wf ? findTaskForPath(path.dirname(wf)) : undefined;
}

function isThisWindow(task: Task): boolean {
  return currentWorkspaceFile() === realpathSafe(task.workspaceFile);
}

function sessionUri(id: string): vscode.Uri {
  return vscode.Uri.parse(`${vscode.env.uriScheme}://anthropic.claude-code/open?session=${encodeURIComponent(id)}`);
}

function gitAsync(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile('git', ['-C', cwd, ...args], { maxBuffer: 32 * 1024 * 1024, ...HIDE }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    ),
  );
}

function cliEnv(): NodeJS.ProcessEnv {
  return { ...process.env, ELECTRON_RUN_AS_NODE: '1', TASKSPACE_LANG: language() };
}

/** Idioma da interface: o escolhido em taskspace.language, ou o do VS Code ("auto"). */
function applyLanguage(): void {
  const pref = vscode.workspace.getConfiguration('taskspace').get<string>('language', 'auto');
  setLanguage(pref === 'auto' ? vscode.env.language : pref);
}

/**
 * Roda a CLI num processo separado (o próprio Electron em modo node): criar worktrees e copiar
 * dependências leva segundos e não pode travar o extension host (onde também roda a extensão do Claude).
 */
function runCli(args: string[], onLine?: (line: string) => void): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args, '--json'], { env: cliEnv(), ...HIDE });
    let buf = '';
    let stderr = '';
    let result: any;
    let error: string | undefined;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (line.startsWith('@@RESULT ')) result = JSON.parse(line.slice(9));
        else if (line.startsWith('@@ERROR ')) error = JSON.parse(line.slice(8));
        else if (line.trim()) {
          output.appendLine(line);
          onLine?.(line.trim());
        }
      }
    });
    child.stderr.on('data', (d: string) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (error) reject(new Error(error));
      else if (code !== 0) reject(new Error(stderr.trim() || t('taskspace exited with code {0}', code ?? '?')));
      else resolve(result);
    });
  });
}

function settings() {
  const cfg = vscode.workspace.getConfiguration('taskspace');
  return {
    withDeps: cfg.get<boolean>('cloneDependencies', true),
    personal: cfg.get<string[]>('personalFiles'),
    deps: cfg.get<string[]>('dependencyDirs'),
    root: cfg.get<string>('tasksRoot') || undefined,
    osNotifications: cfg.get<boolean>('osNotifications', true),
    noise: cfg.get<string[]>('ignoredNoise'),
  };
}

/** Dica mostrada uma vez, com "Não mostrar de novo". */
async function tip(key: string, message: string, ...actions: string[]): Promise<string | undefined> {
  if (extCtx.globalState.get(`tip.${key}`)) return undefined;
  const DONT = t("Don't show again");
  const pick = await vscode.window.showInformationMessage(message, ...actions, DONT);
  if (pick === DONT) await extCtx.globalState.update(`tip.${key}`, true);
  return pick === DONT ? undefined : pick;
}

function openWalkthrough(): Thenable<unknown> {
  return vscode.commands.executeCommand('workbench.action.openWalkthrough', walkthroughId, false);
}

// ---------- árvore ----------

type PrSummary = { number: number; state: string; isDraft: boolean; url: string };

type Node =
  | { kind: 'hint'; hint: 'hooks' | 'create' | 'help' }
  | { kind: 'task'; task: Task; sessions: SessionState[] }
  | { kind: 'loose'; sessions: SessionState[] }
  | { kind: 'session'; session: SessionState; task?: Task }
  | { kind: 'repo'; task: Task; repo: TaskRepo };

class TasksProvider implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  tasks: Task[] = [];
  sessions: SessionState[] = [];
  windows: WindowInfo[] = [];
  hooks: HooksStatus = 'ok';
  private summaries = new Map<string, { text: string; at: number }>();
  private pending = new Set<string>();
  private prs = new Map<string, { pr?: PrSummary; at: number }>();
  private prPending = new Set<string>();
  private fireTimer: NodeJS.Timeout | undefined;

  reload(): void {
    this.tasks = listTasks();
    this.sessions = listSessions().filter((s) => isRelevant(s));
    this.windows = listWindows();
    try {
      this.hooks = hooksStatus();
    } catch {
      this.hooks = 'missing';
    }
    this.emitter.fire(undefined);
  }

  clearPrCache(): void {
    this.prs.clear();
  }

  private fireSoon(): void {
    clearTimeout(this.fireTimer);
    this.fireTimer = setTimeout(() => this.emitter.fire(undefined), 100);
  }

  /** PR da branch do worktree (via gh, assíncrono, cache de 60s). Sem gh/login: fica sem PR. */
  prInfo(r: TaskRepo): PrSummary | undefined {
    const wt = r.worktree;
    if (!wt || !r.branch) return undefined;
    const cached = this.prs.get(wt);
    if ((!cached || Date.now() - cached.at > 60_000) && !this.prPending.has(wt)) {
      this.prPending.add(wt);
      execFile(
        ghPath(),
        ['pr', 'list', '--head', r.branch, '--state', 'all', '--json', 'number,state,isDraft,url', '--limit', '10'],
        { cwd: wt, env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }, ...HIDE },
        (err, stdout) => {
          let pr: PrSummary | undefined;
          if (!err) {
            try {
              const list = JSON.parse(stdout || '[]');
              pr = list.find((p: any) => p.state === 'OPEN') ?? list[0];
            } catch {
              pr = undefined;
            }
          }
          const changed = JSON.stringify(pr) !== JSON.stringify(cached?.pr);
          this.prs.set(wt, { pr, at: Date.now() });
          this.prPending.delete(wt);
          if (changed) this.fireSoon();
        },
      );
    }
    return cached?.pr;
  }

  /** Resumo do git do worktree (assíncrono, com cache de 15s). */
  private repoSummary(r: TaskRepo): { commits: number; changed: number } | undefined {
    const wt = r.worktree;
    if (!wt) return undefined;
    const cached = this.summaries.get(wt);
    if ((!cached || Date.now() - cached.at > 15_000) && !this.pending.has(wt)) {
      this.pending.add(wt);
      Promise.all([
        r.base ? gitAsync(wt, ['rev-list', '--count', `${r.base}..HEAD`]) : Promise.resolve('0'),
        gitAsync(wt, ['status', '--porcelain']),
      ])
        .then(([ahead, st]) => {
          const commits = Number(ahead.trim()) || 0;
          const changed = st.split('\n').filter(Boolean).length;
          this.summaries.set(wt, { text: JSON.stringify({ commits, changed }), at: Date.now() });
        })
        .catch(() => this.summaries.set(wt, { text: '', at: Date.now() }))
        .finally(() => {
          this.pending.delete(wt);
          this.fireSoon();
        });
    }
    return cached?.text ? JSON.parse(cached.text) : undefined;
  }

  getChildren(node?: Node): Node[] {
    if (!node) {
      const nodes: Node[] = [];
      if (this.hooks !== 'ok') nodes.push({ kind: 'hint', hint: 'hooks' });
      if (!this.tasks.length) nodes.push({ kind: 'hint', hint: 'create' }, { kind: 'hint', hint: 'help' });
      nodes.push(
        ...this.tasks.map((task) => ({
          kind: 'task' as const,
          task,
          sessions: this.sessions.filter((s) => s.taskId === task.id),
        })),
      );
      const loose = this.sessions.filter((s) => !s.taskId || !this.tasks.some((task) => task.id === s.taskId));
      if (loose.length) nodes.push({ kind: 'loose', sessions: loose });
      return nodes;
    }
    if (node.kind === 'task') {
      return [
        ...node.sessions.map((s) => ({ kind: 'session' as const, session: s, task: node.task })),
        ...node.task.repos.filter((r) => r.role === 'edit').map((r) => ({ kind: 'repo' as const, task: node.task, repo: r })),
      ];
    }
    if (node.kind === 'loose') return node.sessions.map((s) => ({ kind: 'session' as const, session: s }));
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    switch (node.kind) {
      case 'hint':
        return this.hintItem(node.hint);
      case 'task':
        return this.taskItem(node.task, node.sessions);
      case 'loose': {
        const item = new vscode.TreeItem(t('Sessions outside tasks'), vscode.TreeItemCollapsibleState.Collapsed);
        item.description = String(node.sessions.filter((s) => s.state !== 'ended').length);
        item.tooltip = t('Claude sessions that are not inside a task (for example, in your main workspace). Status is tracked here too.');
        item.iconPath = new vscode.ThemeIcon('comment-discussion');
        return item;
      }
      case 'repo':
        return this.repoItem(node);
      default:
        return this.sessionItem(node.session);
    }
  }

  private hintItem(hint: 'hooks' | 'create' | 'help'): vscode.TreeItem {
    if (hint === 'hooks') {
      const stale = this.hooks === 'stale';
      const item = new vscode.TreeItem(stale ? t('Update Claude Code hooks') : t('Turn on session status'), vscode.TreeItemCollapsibleState.None);
      item.description = stale ? t('outdated') : t('off');
      item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
      item.tooltip = new vscode.MarkdownString(
        t(
          'Taskspace adds small hooks to **~/.claude/settings.json** (a daily backup is kept) so it can:\n\n- show whether each Claude session is working, done or waiting for you;\n- block edits outside the task (context repos and main checkouts).\n\nClick to install. You can remove them any time with **Taskspace: Remove Claude Code hooks**.',
        ),
      );
      item.command = { command: 'taskspace.installHooks', title: t('Install hooks') };
      return item;
    }
    if (hint === 'create') {
      const item = new vscode.TreeItem(t('Create your first task…'), vscode.TreeItemCollapsibleState.None);
      item.description = t('an isolated copy of this workspace');
      item.iconPath = new vscode.ThemeIcon('add');
      item.tooltip = new vscode.MarkdownString(
        t(
          'A task is an isolated copy of the folders open in this window:\n\n- ✏️ **editable repos** get their own git worktree and a `task/<name>` branch;\n- 👁 **context repos** stay as they are, read-only, so Claude still sees the whole system.\n\nEach task opens in its own window, so several Claude sessions can work in parallel without stepping on each other.',
        ),
      );
      item.command = { command: 'taskspace.newTask', title: t('New Task') };
      return item;
    }
    const item = new vscode.TreeItem(t('How Taskspace works'), vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon('question');
    item.tooltip = t('Open the step-by-step guide.');
    item.command = { command: 'taskspace.gettingStarted', title: t('Getting started') };
    return item;
  }

  private taskItem(task: Task, sessions: SessionState[]): vscode.TreeItem {
    const top = STATE_PRIORITY.find((p) => p !== 'ended' && sessions.some((s) => s.state === p));
    const edits = task.repos.filter((r) => r.role === 'edit');
    const contexts = task.repos.filter((r) => r.role === 'context');
    const here = isThisWindow(task);
    const open = this.windows.some((w) => w.workspaceFile && realpathSafe(w.workspaceFile) === realpathSafe(task.workspaceFile));
    const item = new vscode.TreeItem(`${top ? STATE_ICON[top] + ' ' : ''}${task.name}`, vscode.TreeItemCollapsibleState.Expanded);
    item.description = [`${edits.length} ✏️ · ${contexts.length} 👁`, here ? t('this window') : open ? t('open') : ''].filter(Boolean).join(' · ');
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${task.name}** · \`task/${task.id}\`\n\n`);
    const topSession = top && sessions.find((s) => s.state === top);
    if (top && topSession) md.appendMarkdown(`${STATE_ICON[top]} ${sessionHint(topSession)}\n\n`);
    md.appendMarkdown(`${t('**Editable** (worktrees):')} ${edits.map((r) => r.id).join(', ') || '-'}\n\n`);
    md.appendMarkdown(`${t('**Context** (read-only):')} ${contexts.map((r) => r.id).join(', ') || '-'}\n\n`);
    md.appendMarkdown(`\`${task.dir}\`\n\n---\n\n`);
    md.appendMarkdown(
      here
        ? t('This is the window of this task. Right-click for: bring files from main, review changes, create PRs, finish or remove.')
        : t('Click the window icon to open the task. Right-click for: promote a repo, bring files from main, review changes, create PRs, finish or remove.'),
    );
    item.tooltip = md;
    item.contextValue = 'task';
    return item;
  }

  private repoItem(node: { task: Task; repo: TaskRepo }): vscode.TreeItem {
    const r = node.repo;
    const item = new vscode.TreeItem(`✏️ ${r.id}`, vscode.TreeItemCollapsibleState.None);
    const pr = this.prInfo(r);
    const sum = this.repoSummary(r);
    const prText = pr
      ? pr.state === 'MERGED'
        ? t('PR #{0} merged ✓', pr.number)
        : pr.state === 'CLOSED'
          ? t('PR #{0} closed', pr.number)
          : pr.isDraft
            ? t('PR #{0} draft', pr.number)
            : t('PR #{0} open', pr.number)
      : undefined;
    const sumText = sum ? t('{0} commit(s) · {1} changed', sum.commits, sum.changed) : undefined;
    item.description = [r.branch, sumText, prText].filter(Boolean).join(' · ');
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${r.id}** · \`${r.branch}\`\n\n`);
    if (sum) md.appendMarkdown(`${t('{0} commit(s) on the task branch, {1} file(s) not committed yet.', sum.commits, sum.changed)}\n\n`);
    if (prText) md.appendMarkdown(`${prText}\n\n`);
    md.appendMarkdown(`\`${r.worktree}\`\n\n---\n\n`);
    md.appendMarkdown(t('Click to review the changes. Icons: ⬇ bring files from main · diff · open the PR on GitHub.'));
    item.tooltip = md;
    item.contextValue = pr ? 'repo.pr' : 'repo';
    item.iconPath = new vscode.ThemeIcon('repo');
    item.command = { command: 'taskspace.showChanges', title: t('Review changes'), arguments: [node] };
    return item;
  }

  private sessionItem(s: SessionState): vscode.TreeItem {
    const item = new vscode.TreeItem(`${STATE_ICON[s.state]} ${sessionLabel(s)}`, vscode.TreeItemCollapsibleState.None);
    item.description = `${needsLabel(s.needs) ?? sessionStateLabel(s)} · ${timeAgo(s.updatedAt)}`;
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${sessionStateLabel(s)}**${s.needs ? ` — ${needsLabel(s.needs)}` : ''}\n\n${sessionHint(s)}\n\n`);
    if (s.lastPrompt) md.appendMarkdown(`${t('**Last prompt:**')} ${s.lastPrompt}\n\n`);
    if (s.lastMessage) md.appendMarkdown(`${t('**Claude:**')} ${s.lastMessage}\n\n`);
    if (s.cwd) md.appendMarkdown(`\`${s.cwd}\`\n\n`);
    if (s.state !== 'ended') md.appendMarkdown(`---\n\n${t('Click to jump to this session.')}`);
    item.tooltip = md;
    item.command = { command: 'taskspace.openSession', title: t('Go to session'), arguments: [s] };
    return item;
  }
}

// ---------- ações ----------

async function openSession(s: SessionState, tasks: Task[]): Promise<void> {
  const task = s.taskId ? tasks.find((x) => x.id === s.taskId) : undefined;
  if (task && !isThisWindow(task)) {
    // Sessão de outra janela: pede para a janela da task abrir a aba e traz essa janela para frente.
    sendRequest({ type: 'focus-session', workspaceFile: task.workspaceFile, sessionId: s.sessionId });
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(task.workspaceFile), { forceNewWindow: true });
    return;
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  const here = task || (s.cwd && folders.some((f) => isInside(realpathSafe(s.cwd!), realpathSafe(f.uri.fsPath))));
  if (!here) {
    // Abrir aqui uma sessão que já está aberta em outra janela misturaria as mensagens: traz a janela dela.
    const owner = s.cwd ? ownerWindow(s.cwd, listWindows()) : undefined;
    const target = owner && (owner.window.workspaceFile ?? (owner.window.folders?.length === 1 ? owner.window.folders[0] : undefined));
    if (owner && target) {
      sendRequest({ type: 'focus-session', windowId: owner.window.id, sessionId: s.sessionId });
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target), { forceNewWindow: true });
      return;
    }
    void vscode.window.showInformationMessage(t('This session belongs to another window ({0}). Open it from there.', owner?.window.name ?? s.cwd ?? '?'));
    return;
  }
  await vscode.env.openExternal(sessionUri(s.sessionId));
}

/** Nome desta janela: o do workspace salvo, o da pasta, ou o da pasta comum a todas as pastas abertas. */
function windowName(): string | undefined {
  const wf = vscode.workspace.workspaceFile;
  if (wf?.scheme === 'file') return path.basename(wf.fsPath).replace(/\.code-workspace$/i, '');
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  if (folders.length === 1) return path.basename(folders[0]);
  if (!folders.length) return undefined;
  const parents = new Set(folders.map((f) => path.dirname(f)));
  return parents.size === 1 ? path.basename([...parents][0]) : `${path.basename(folders[0])} +${folders.length - 1}`;
}

/**
 * Onde a sessão está, para reconhecer o aviso: "alwaysfit › api-mobile-laravel" (janela › repo) ou
 * "alwaysfit › login" (de onde a task veio › task).
 */
function sessionPlace(s: SessionState, tasks: Task[], windows: WindowInfo[]): string {
  const task = s.taskId ? tasks.find((x) => x.id === s.taskId) : undefined;
  if (task) {
    const origin = taskOrigin(task);
    return origin ? `${origin} › ${task.name}` : task.name;
  }
  if (!s.cwd) return 'Taskspace';
  const owner = ownerWindow(s.cwd, windows);
  if (!owner) return path.basename(s.cwd);
  const rel = path.relative(owner.folder, realpathSafe(s.cwd));
  const item = rel ? rel.split(path.sep)[0] : path.basename(owner.folder);
  const name = owner.window.name;
  return name && name !== item ? `${name} › ${item}` : item;
}

/**
 * Pastas que viram a base da task: as do workspace atual (ou as originais, se esta janela já for uma task).
 * Uma pasta pai que não é repo vira os repos que estão dentro dela.
 */
function currentSources(): SourceFolder[] {
  const task = currentTask();
  if (task) return task.repos.map((r) => ({ id: r.id, path: r.source, parent: r.parent }));
  return expandSources(
    (vscode.workspace.workspaceFolders ?? [])
      .filter((f) => f.uri.scheme === 'file')
      .map((f) => ({ id: path.basename(f.uri.fsPath), path: f.uri.fsPath })),
  );
}

async function newTask(): Promise<void> {
  const sources = currentSources();
  if (!sources.length) {
    const OPEN = t('Open Folder…');
    const pick = await vscode.window.showWarningMessage(
      t('Taskspace creates a task from the folders open in this window. Open your repositories first: one repo, a folder that contains your repos, or several folders in a multi-root workspace.'),
      OPEN,
    );
    if (pick === OPEN) await vscode.commands.executeCommand('workbench.action.files.openFolder');
    return;
  }
  const existing = new Set(listTasks().map((x) => x.id));
  const name = await vscode.window.showInputBox({
    title: t('New task (1/3): name'),
    prompt: t('Used for the task folder and for the task/<name> branch in each editable repo'),
    placeHolder: t('e.g. social login'),
    ignoreFocusOut: true,
    validateInput: (v) => {
      const id = slugify(v);
      if (!id) return t('Type a name');
      if (existing.has(id)) return t('A task named "{0}" already exists', id);
      return undefined;
    },
  });
  if (!name) return;
  const id = slugify(name);

  const infos = await Promise.all(
    sources.map(async (s) => {
      try {
        const [branch, st] = await Promise.all([gitAsync(s.path, ['branch', '--show-current']), gitAsync(s.path, ['status', '--porcelain'])]);
        return { s, branch: branch.trim() || t('(detached)'), local: st.split('\n').filter(Boolean).length };
      } catch {
        return { s, branch: undefined, local: 0 };
      }
    }),
  );
  const repos = infos.filter((i) => i.branch !== undefined);
  if (!repos.length) {
    void vscode.window.showWarningMessage(t('No git repository found in the folders of this window or in their subfolders.'));
    return;
  }
  const picks = await vscode.window.showQuickPick(
    repos.map((i) => ({
      label: i.s.id,
      description: i.branch,
      detail: i.local ? t('{0} local change(s) in main: you choose what to bring in the next step', i.local) : undefined,
      picked: repos.length === 1,
    })),
    {
      title: t('New task (2/3): editable repos for "{0}"', id),
      placeHolder: t('Check the repos this task will change. The others stay as read-only context.'),
      canPickMany: true,
      ignoreFocusOut: true,
    },
  );
  if (!picks?.length) return;

  const opts = settings();
  // Passo 3: o que está no working tree da main desses repos e não vai sozinho para a task
  const groups = (
    await Promise.all(
      picks.map(async (p) => {
        const src = sources.find((s) => s.id === p.label)!;
        const items: LocalItem[] = await runCli([
          'local',
          '--source',
          src.path,
          '--options',
          JSON.stringify({ personal: opts.personal, deps: opts.deps, noise: opts.noise }),
        ]).catch(() => []);
        return { repoId: p.label, source: src.path, items };
      }),
    )
  ).filter((g) => g.items.length);
  let bring: Record<string, LocalItem[]> | undefined;
  if (groups.length) {
    bring = await pickLocalChanges(groups, t('New task (3/3): bring changes from main into "{0}"?', id), false);
    if (bring === undefined) return;
  }

  try {
    const task: Task = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Taskspace: creating "{0}"', id) },
      (progress) =>
        runCli(
          [
            'create',
            name,
            '--sources',
            JSON.stringify(sources),
            '--edit',
            picks.map((p) => p.label).join(','),
            '--options',
            JSON.stringify({
              withDeps: opts.withDeps,
              personal: opts.personal,
              deps: opts.deps,
              root: opts.root,
              bring,
              // numa janela de task, a nova task vem do mesmo lugar que esta
              origin: (currentTask() && taskOrigin(currentTask()!)) ?? windowName(),
            }),
          ],
          (line) => progress.report({ message: line }),
        ),
    );
    const failed = task.repos.flatMap((r) => [
      ...(r.sync?.deps ?? []).filter((d) => !d.ok).map((d) => `${r.id}/${d.path}`),
      ...(r.sync?.failed ?? []).map((f) => `${r.id}/${f.path}`),
      ...(r.brought?.failed ?? []).map((f) => `${r.id}/${f.path}`),
    ]);
    const conflicts = task.repos.flatMap((r) => (r.brought?.conflicts ?? []).map((f) => `${r.id}/${f}`));
    if (failed.length || conflicts.length) {
      const parts = [
        conflicts.length ? t('Conflicts to resolve (<<<<<<< markers): {0}.', conflicts.join(', ')) : '',
        failed.length ? t('Could not copy: {0} (see the Taskspace output).', failed.join(', ')) : '',
      ].filter(Boolean);
      void vscode.window.showWarningMessage(t('Task "{0}" created. {1}', id, parts.join(' ')));
    }
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(task.workspaceFile), { forceNewWindow: true });
    void tip(
      'afterCreate',
      t('Task "{0}" opened in a new window. Start Claude there; its status shows up in this panel, and you get notified when it needs you.', id),
    );
  } catch (e: any) {
    void vscode.window.showErrorMessage(t('Taskspace: could not create the task. {0}', e.message));
  }
}

// ---------- atualizar a branch padrão dos repos ----------

async function syncMainCmd(): Promise<void> {
  const sources = currentSources();
  if (!sources.length) {
    void vscode.window.showWarningMessage(t('Open the folders with your repositories first.'));
    return;
  }
  if (!vscode.workspace.getConfiguration('taskspace').get<boolean>('syncMain.confirm', false)) return syncMainNow(sources);
  let dry: RepoSyncResult[];
  try {
    dry = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Taskspace: checking the default branch of each repo (dry run)') },
      (progress) => runCli(['sync-main', '--dry-run', '--sources', JSON.stringify(sources)], (line) => progress.report({ message: line })),
    );
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
    return;
  }
  output.appendLine(`\n=== ${t('Dry run')} (${new Date().toLocaleTimeString()}) ===\n${formatSyncReport(dry, true).text}`);

  const ok = dry.filter((r) => r.status === 'ok');
  const changes = ok.filter((r) => (r.newCommits ?? 0) > 0 || r.from);
  const problems = dry.filter((r) => r.status === 'problem');
  const skipped = dry.filter((r) => r.status === 'skipped');
  if (!changes.length && !problems.length && !skipped.length) {
    void vscode.window.showInformationMessage(t('Taskspace: all {0} repos are already on their default branch and up to date.', dry.length));
    return;
  }
  const detail = [
    ...changes.map(
      (r) =>
        `${r.id}: ${r.message}` +
        (r.from
          ? ` · ${r.carried ? t('switches {0} → {1}, carrying {2} uncommitted file(s)', r.from, r.branch, r.carried) : t('switches {0} → {1}', r.from, r.branch)}`
          : ''),
    ),
    ok.length > changes.length ? t('{0} already up to date', ok.length - changes.length) : '',
    ...skipped.map((r) => `⏸ ${r.id}: ${r.message}`),
    ...problems.map((r) => `✖ ${r.id}: ${r.message}`),
  ]
    .filter(Boolean)
    .join('\n');
  const UPDATE = t('Update {0} repo(s)', changes.length);
  const DETAILS = t('Show details');
  const WITH_SKIPPED = changes.length ? t('Update {0} + skipped…', changes.length) : t('Update skipped…');
  const pick = await vscode.window.showWarningMessage(
    changes.length
      ? t('Update the default branch of {0} repo(s)?', changes.length)
      : skipped.length
        ? t('{0} repo(s) skipped because Claude seems to be in the middle of a turn', skipped.length)
        : t('Nothing to update'),
    { modal: true, detail },
    ...(changes.length ? [UPDATE] : []),
    ...(skipped.length ? [WITH_SKIPPED] : []),
    DETAILS,
  );
  if (pick === WITH_SKIPPED) return offerSkipped(skipped, changes);
  if (pick === DETAILS) output.show(true);
  if (pick !== UPDATE) return;

  // Só nos repos que a simulação aprovou e você confirmou (as checagens rodam de novo).
  const targets = asSources(changes);
  try {
    const res: RepoSyncResult[] = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Taskspace: updating the default branch') },
      (progress) => runCli(['sync-main', '--sources', JSON.stringify(targets)], (line) => progress.report({ message: line })),
    );
    const rep = formatSyncReport(res, false);
    output.appendLine(`\n=== ${t('Update')} (${new Date().toLocaleTimeString()}) ===\n${rep.text}`);
    const done = res.filter((r) => r.status === 'ok');
    const text = rep.problems
      ? t('Taskspace: {0} repo(s) updated, {1} with problems.', done.length, rep.problems)
      : t('Taskspace: {0} repo(s) updated.', done.length);
    const p = await (rep.problems ? vscode.window.showWarningMessage : vscode.window.showInformationMessage)(text, DETAILS);
    if (p) output.show(true);
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
  }
}

/** Resultados → repos para rodar de novo (pelos caminhos dos resultados: uma pasta pai já vem expandida). */
function asSources(results: RepoSyncResult[]): SourceFolder[] {
  return results.map((r) => ({ id: r.id, path: r.path }));
}

/**
 * Repos pulados porque o Claude parece estar no meio de um turno neles: confirma o risco e atualiza
 * mesmo assim (as outras travas continuam valendo). `also`: repos sem risco a atualizar na mesma leva;
 * eles continuam sendo pulados se o Claude começar a trabalhar neles nesse meio tempo.
 */
async function offerSkipped(skipped: RepoSyncResult[], also: RepoSyncResult[] = []): Promise<void> {
  const ANYWAY = t('Update anyway');
  const pick = await vscode.window.showWarningMessage(
    t('Update {0} repo(s) where Claude seems to be in the middle of a turn?', skipped.length),
    {
      modal: true,
      detail: [
        ...skipped.map((r) => `⏸ ${r.id}: ${r.message}`),
        '',
        t('If Claude is really working there, switching the branch or changing files under it can make it continue on the wrong branch. Use this when the session is stuck (no activity for a long time) or you know it is idle.'),
      ].join('\n'),
    },
    ANYWAY,
  );
  if (pick !== ANYWAY) return;
  // libera só a sessão que você viu no aviso: outra que comece a trabalhar nesse meio tempo ainda bloqueia
  return syncMainNow(asSources([...skipped, ...also]), skipped.map((r) => ({ path: r.path, session: r.busySession })));
}

/**
 * Atualiza direto, sem simulação nem confirmação. As travas são as mesmas da atualização confirmada:
 * só fast-forward, não troca de branch por cima de alteração sem commit que daria conflito, e pula
 * repos com o Claude no meio de um turno (menos os de `allowBusy`, que você confirmou no resumo).
 */
async function syncMainNow(sources: SourceFolder[], allowBusy: { path: string; session?: string }[] = []): Promise<void> {
  let res: RepoSyncResult[];
  try {
    res = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Taskspace: updating the default branch') },
      (progress) =>
        runCli(['sync-main', '--sources', JSON.stringify(sources), ...(allowBusy.length ? ['--include-busy-repos', JSON.stringify(allowBusy)] : [])], (line) =>
          progress.report({ message: line }),
        ),
    );
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
    return;
  }
  const rep = formatSyncReport(res, false);
  output.appendLine(`\n=== ${t('Update')} (${new Date().toLocaleTimeString()}) ===\n${rep.text}`);
  const ok = res.filter((r) => r.status === 'ok');
  const changed = ok.filter((r) => (r.newCommits ?? 0) > 0 || r.from);
  const skipped = res.filter((r) => r.status === 'skipped');
  const parts = [
    changed.length ? t('{0} updated', changed.length) : '',
    ok.length > changed.length ? t('{0} already up to date', ok.length - changed.length) : '',
    skipped.length ? t('{0} skipped (Claude working)', skipped.length) : '',
    rep.problems ? t('{0} with problems', rep.problems) : '',
  ].filter(Boolean);
  const carried = ok.filter((r) => r.carried);
  const note = carried.length
    ? ` ${t('Uncommitted changes moved to the default branch: {0}.', carried.map((r) => `${r.id} (${r.from})`).join(', '))}`
    : '';
  const DETAILS = t('Show details');
  const SKIPPED = t('Update skipped…');
  const show = rep.problems || carried.length || skipped.length ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
  const p = await show(`Taskspace: ${parts.join(' · ')}.${note}`, ...(skipped.length ? [SKIPPED] : []), DETAILS);
  if (p === SKIPPED) return offerSkipped(skipped);
  if (p) output.show(true);
}

// ---------- trazer arquivos do working tree da main ----------

type LocalPick = vscode.QuickPickItem & { repoId?: string; source?: string; item?: LocalItem; other?: boolean };

function pinButton(): vscode.QuickInputButton {
  return {
    iconPath: new vscode.ThemeIcon('pin'),
    tooltip: t('Always bring this file (personal: goes to every new task and stays out of commits)'),
  };
}

function toPick(g: { repoId: string; source: string }, it: LocalItem): LocalPick {
  return {
    label: it.path + (it.isDir ? '/' : ''),
    description: kindLabel(it.kind) + (it.orig ? ` (${t('was {0}', it.orig)})` : ''),
    repoId: g.repoId,
    source: g.source,
    item: { ...it },
    buttons: [pinButton()],
  };
}

/** Acrescenta o arquivo à lista de pessoais (configuração do usuário). */
async function addPersonalPattern(rel: string): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('taskspace');
  const cur = cfg.get<string[]>('personalFiles') ?? [];
  if (!cur.includes(rel)) await cfg.update('personalFiles', [...cur, rel], vscode.ConfigurationTarget.Global);
}

/**
 * Lista o que está no working tree da main (agrupado por repo) para marcar o que levar.
 * Retorna undefined se a pessoa cancelou (Esc).
 */
async function pickLocalChanges(
  groups: { repoId: string; source: string; items: LocalItem[] }[],
  title: string,
  allowOther: boolean,
): Promise<Record<string, LocalItem[]> | undefined> {
  const qp = vscode.window.createQuickPick<LocalPick>();
  qp.title = title;
  qp.canSelectMany = true;
  qp.ignoreFocusOut = true;
  qp.matchOnDescription = true;
  qp.placeholder = t('Check what to bring (Enter with nothing checked = nothing; Esc cancels). 📌 = always bring as a personal file');
  const entries: LocalPick[] = [];
  for (const g of groups) {
    const changes = g.items.filter((it) => it.kind !== 'ignored');
    const ignored = g.items.filter((it) => it.kind === 'ignored');
    const prefix = groups.length > 1 || allowOther ? `${g.repoId} · ` : '';
    const sections: [string, LocalItem[]][] = [
      [`${prefix}${t('local changes (go into the task as normal changes)')}`, changes],
      [`${prefix}${t('ignored by git (files that only exist on your machine)')}`, ignored],
    ];
    for (const [sep, list] of sections) {
      if (!list.length) continue;
      entries.push({ label: sep, kind: vscode.QuickPickItemKind.Separator });
      for (const it of list) entries.push(toPick(g, it));
    }
    if (allowOther) {
      entries.push({
        label: `$(folder-opened) ${t('Pick another file or folder from main…')}`,
        detail: t('Anything in the main checkout, even if it is not in the list above'),
        repoId: g.repoId,
        source: g.source,
        other: true,
        alwaysShow: true,
      });
    }
  }
  qp.items = entries;
  qp.onDidTriggerItemButton(async (e) => {
    const p = e.item;
    if (!p.item) return;
    p.item.personal = true;
    p.label = `📌 ${p.item.path}`;
    p.description = `${kindLabel(p.item.kind)} · ${t('personal')}`;
    p.buttons = [];
    const selected = new Set(qp.selectedItems);
    qp.items = [...entries];
    qp.selectedItems = entries.filter((x) => selected.has(x) || x === p);
    await addPersonalPattern(p.item.path);
  });
  const chosen = await new Promise<LocalPick[] | undefined>((resolve) => {
    qp.onDidAccept(() => {
      resolve([...qp.selectedItems]);
      qp.hide();
    });
    qp.onDidHide(() => resolve(undefined));
    qp.show();
  });
  qp.dispose();
  if (!chosen) return undefined;

  const out: Record<string, LocalItem[]> = {};
  for (const c of chosen) {
    if (!c.repoId) continue;
    if (c.item) {
      (out[c.repoId] ??= []).push(c.item);
    } else if (c.other && c.source) {
      const uris = await vscode.window.showOpenDialog({
        defaultUri: vscode.Uri.file(c.source),
        canSelectFiles: true,
        canSelectFolders: true,
        canSelectMany: true,
        openLabel: t('Bring into the task'),
        title: t('Files from {0} (main checkout)', c.repoId),
      });
      for (const u of uris ?? []) {
        const rel = path.relative(c.source, u.fsPath);
        if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          void vscode.window.showWarningMessage(t('{0} is not inside {1}; skipped.', u.fsPath, c.repoId));
          continue;
        }
        (out[c.repoId] ??= []).push({ path: toPosix(rel), kind: 'file', isDir: fs.statSync(u.fsPath).isDirectory() });
      }
    }
  }
  return out;
}

function bringSummary(repoId: string, r: BringReport): { text: string; problems: boolean } {
  const parts = [
    r.applied.length ? t('{0} change(s) applied', r.applied.length) : '',
    r.copied.length ? t('{0} copied', r.copied.length) : '',
    r.personal.length ? t('{0} personal', r.personal.length) : '',
    r.conflicts.length ? t('CONFLICT in {0} (resolve the <<<<<<< markers)', r.conflicts.join(', ')) : '',
    r.failed.length ? t('failed: {0}', r.failed.map((f) => `${f.path} (${f.error})`).join(', ')) : '',
  ].filter(Boolean);
  return { text: `${repoId}: ${parts.join(' · ') || t('nothing to do')}`, problems: !!(r.conflicts.length || r.failed.length) };
}

async function bringCmd(task: Task, repoId: string | undefined, refresh: () => void): Promise<void> {
  const edits = task.repos.filter((r) => r.role === 'edit');
  let repo = repoId ? edits.find((r) => r.id === repoId) : edits.length === 1 ? edits[0] : undefined;
  if (!repo) {
    const pick = await vscode.window.showQuickPick(
      edits.map((r) => ({ label: r.id, description: r.branch })),
      { title: t('Bring files from main into "{0}"', task.id), placeHolder: t('Into which editable repo?') },
    );
    repo = pick && edits.find((r) => r.id === pick.label);
  }
  if (!repo) return;
  let items: LocalItem[];
  try {
    items = await runCli(['local', task.id, repo.id, '--options', JSON.stringify({ noise: settings().noise })]);
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
    return;
  }
  const chosen = await pickLocalChanges(
    [{ repoId: repo.id, source: repo.source, items }],
    t('Bring from main → "{0}" · {1}', task.id, repo.id),
    true,
  );
  const list = chosen?.[repo.id];
  if (!list?.length) return;
  try {
    const rep: BringReport = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Taskspace: bringing files into {0}', repo.id) },
      () => runCli(['bring', task.id, repo!.id, '--items', JSON.stringify(list)]),
    );
    refresh();
    const { text, problems } = bringSummary(repo.id, rep);
    const show = problems ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    const pick = await show(text, t('Review changes'));
    if (pick) await showChanges(task, repo.id);
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
  }
}

async function promoteRepo(task: Task, refresh: () => void): Promise<void> {
  const ctxRepos = task.repos.filter((r) => r.role === 'context');
  if (!ctxRepos.length) {
    void vscode.window.showInformationMessage(t('Every repo in this task is already editable.'));
    return;
  }
  const pick = await vscode.window.showQuickPick(
    ctxRepos.map((r) => ({ label: r.id, description: r.source })),
    { title: t('Promote a repo in "{0}"', task.id), placeHolder: t('Which context repo becomes editable (gets its own worktree)?') },
  );
  if (!pick) return;
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Taskspace: promoting {0}', pick.label) },
      (progress) => runCli(['promote', task.id, pick.label], (line) => progress.report({ message: line })),
    );
    refresh();
    void vscode.window.showInformationMessage(
      t('{0} is now editable in "{1}". Sessions that are already open may ask for permission to edit the new worktree; new sessions start with it.', pick.label, task.id),
    );
  } catch (e: any) {
    void vscode.window.showErrorMessage(t('Taskspace: could not promote {0}. {1}', pick.label, e.message));
  }
}

async function removeTask(task: Task, refresh: () => void): Promise<void> {
  let info: { checks: { id: string; dirty: string[]; ahead: number }[]; activeSessions: SessionState[]; window?: WindowInfo };
  try {
    info = await runCli(['inspect', task.id]);
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
    return;
  }
  const dirty = info.checks.filter((c) => c.dirty.length);
  const commits = info.checks.filter((c) => c.ahead > 0);
  const detail = [
    ...info.checks.map((c) => t('{0}: {1} commit(s) on the branch, {2} uncommitted file(s)', c.id, c.ahead, c.dirty.length)),
    info.window ? `\n${t("The task's window will be closed first.")}` : '',
    !info.window && info.activeSessions.length ? `\n${t('{0} Claude session(s) still open outside VS Code.', info.activeSessions.length)}` : '',
    `\n${t('Keeping the branches is the safe choice: commits stay in the repo even after the worktree is gone.')}`,
  ]
    .filter(Boolean)
    .join('\n');

  const lost = commits.reduce((n, c) => n + c.ahead, 0);
  const KEEP = dirty.length ? t('Remove, discarding changes (keep branches)') : t('Remove (keep branches)');
  const DELETE = dirty.length
    ? lost
      ? t('Remove, discarding changes, and delete branches (loses {0} commit(s))', lost)
      : t('Remove, discarding changes, and delete branches')
    : lost
      ? t('Remove and delete branches (loses {0} commit(s))', lost)
      : t('Remove and delete branches');
  const pick = await vscode.window.showWarningMessage(t('Remove task "{0}"?', task.name), { modal: true, detail }, KEEP, DELETE);
  if (!pick) return;

  const args = ['remove', task.id];
  if (dirty.length) args.push('--force');
  if (pick === DELETE) {
    args.push('--delete-branches');
    if (lost) args.push('--force-branches');
  }
  await runRemoval(task, args, info.window, refresh);
}

/**
 * Executa `remove`/`finish`. Se a janela da task estiver aberta, fecha antes (processos dela recriam
 * arquivos enquanto o worktree é apagado). Se ESTA for a janela da task, entrega a um processo à parte.
 */
async function runRemoval(task: Task, args: string[], win: WindowInfo | undefined, refresh: () => void): Promise<void> {
  const finishing = args[0] === 'finish';
  if (win && win.pid === process.pid) {
    const out = fs.openSync(path.join(TASKSPACE_HOME, 'last-remove.log'), 'w');
    spawn(process.execPath, [cliPath, ...args, '--wait-pid', String(process.pid), '--notify'], {
      detached: true,
      stdio: ['ignore', out, out],
      env: cliEnv(),
      ...HIDE,
    }).unref();
    await vscode.commands.executeCommand('workbench.action.closeWindow');
    return;
  }
  if (win) {
    sendRequest({ type: 'close-window', workspaceFile: task.workspaceFile });
    args = [...args, '--wait-pid', String(win.pid)];
  }
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: finishing ? t('Taskspace: finishing "{0}"', task.id) : t('Taskspace: removing "{0}"', task.id),
      },
      (progress) => runCli(args, (line) => progress.report({ message: line })),
    );
    refresh();
    void vscode.window.showInformationMessage(finishing ? t('Task "{0}" finished.', task.id) : t('Task "{0}" removed.', task.id));
  } catch (e: any) {
    refresh();
    void vscode.window.showErrorMessage(t('Taskspace: not completed. {0}', e.message));
  }
}

// ---------- revisão e entrega ----------

function friendlyGhError(e: any): string {
  const msg = String(e?.message ?? e);
  return /gh auth login|not logged|authenticat/i.test(msg) ? t('GitHub CLI is not signed in. Run in a terminal: gh auth login') : msg;
}

/** Versão do arquivo na base, salva num temporário para o editor de diff (sem mexer no git do VS Code). */
async function baseSnapshot(task: Task, d: RepoDiff, rel: string): Promise<vscode.Uri | undefined> {
  const out = path.join(os.tmpdir(), 'taskspace-diff', task.id, `${d.id}@${d.base.slice(0, 8)}`, rel);
  if (!fs.existsSync(out)) {
    const content = await new Promise<Buffer | undefined>((resolve) =>
      execFile(
        'git',
        ['-C', d.worktree, 'show', `${d.base}:${rel}`],
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, ...HIDE },
        (err, stdout) => resolve(err ? undefined : stdout),
      ),
    );
    if (!content) return undefined;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, content);
  }
  return vscode.Uri.file(out);
}

async function showChanges(task: Task, repoId?: string): Promise<void> {
  let diffs: RepoDiff[];
  try {
    diffs = await runCli(['diff', task.id, ...(repoId ? ['--repo', repoId] : [])]);
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
    return;
  }
  const items = diffs.flatMap((d) => d.files.map((f) => ({ d, f }))).slice(0, 500);
  if (!items.length) {
    void vscode.window.showInformationMessage(repoId ? t('No changes in {0} yet.', repoId) : t('No changes in this task yet.'));
    return;
  }
  const resources: (vscode.Uri | undefined)[][] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      const { d, f } = items[i];
      const current = vscode.Uri.file(path.join(d.worktree, f.path));
      const original = f.status === 'A' || f.status === '?' ? undefined : await baseSnapshot(task, d, f.oldPath ?? f.path);
      resources[i] = [current, original, f.status === 'D' ? undefined : current];
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, items.length) }, worker));
  const scope = repoId ?? diffs.filter((d) => d.files.length).map((d) => d.id).join(', ');
  await vscode.commands.executeCommand('vscode.changes', t('Changes: {0} · {1}', task.id, scope), resources);
}

async function createPrs(task: Task, refresh: () => void, clearPrCache: () => void): Promise<void> {
  let st: RepoPrStatus[];
  try {
    st = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Taskspace: checking GitHub') },
      () => runCli(['prs', task.id]),
    );
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${friendlyGhError(e)}`);
    return;
  }
  const targets = st.filter((s) => s.pr?.state === 'OPEN' || (s.ahead > 0 && !s.pr));
  if (!targets.length) {
    void vscode.window.showInformationMessage(t('No editable repo in this task has commits without a PR yet. Commit in the task first.'));
    return;
  }
  const existing = targets.filter((s) => s.pr?.state === 'OPEN');
  const title = await vscode.window.showInputBox({
    title: t('PR title'),
    value: task.name,
    prompt: existing.length
      ? t('{0} PR(s) already exist and will be kept (only new PRs use this title)', existing.length)
      : t('The same title goes to the PR of each repo'),
  });
  if (title === undefined) return;
  const kind = await vscode.window.showQuickPick(
    [
      { label: t('Draft'), detail: t('Nobody is asked to review yet'), draft: true },
      { label: t('Ready for review'), detail: t('Reviewers can be notified right away'), draft: false },
    ],
    { title: t('PR type') },
  );
  if (!kind) return;

  const dirty = st.filter((s) => s.dirty.length);
  const detail = [
    ...targets.map((s) =>
      s.pr?.state === 'OPEN'
        ? t('{0}: PR #{1} already exists (pushes the new commits)', s.id, s.pr.number)
        : t('{0}: {1} commit(s) → new PR into {2}', s.id, s.ahead, s.defaultBranch),
    ),
    dirty.length ? `\n${t('Uncommitted changes are left OUT of the PR: {0}', dirty.map((s) => `${s.id} (${s.dirty.length})`).join(', '))}` : '',
    targets.length > 1 ? `\n${t('The PRs will link to each other.')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const GO = t('Push and open PRs');
  const go = await vscode.window.showWarningMessage(t('Push the branches and open the PRs on GitHub?'), { modal: true, detail }, GO);
  if (!go) return;

  try {
    const res: RepoPrStatus[] = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Taskspace: PRs for "{0}"', task.id) },
      (progress) =>
        runCli(
          ['pr', task.id, '--title', title || task.name, ...(kind.draft ? ['--draft'] : []), ...(dirty.length ? ['--allow-dirty'] : [])],
          (line) => progress.report({ message: line }),
        ),
    );
    clearPrCache();
    refresh();
    const prs = res.filter((s) => s.pr);
    const OPEN = t('Open in browser');
    const pick = await vscode.window.showInformationMessage(t('PRs ready: {0}', prs.map((s) => `${s.id} #${s.pr!.number}`).join(', ')), OPEN);
    if (pick) for (const s of prs) void vscode.env.openExternal(vscode.Uri.parse(s.pr!.url));
    void tip('afterPr', t('When the PRs are merged, right-click the task → Finish: it cleans up the worktrees and the local branches.'));
  } catch (e: any) {
    clearPrCache();
    refresh();
    void vscode.window.showErrorMessage(`Taskspace: ${friendlyGhError(e)}`);
  }
}

async function finishTaskCmd(task: Task, refresh: () => void): Promise<void> {
  let st: RepoPrStatus[];
  let info: { window?: WindowInfo };
  try {
    [st, info] = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Taskspace: checking the PRs') },
      () => Promise.all([runCli(['prs', task.id]), runCli(['inspect', task.id])]),
    );
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${friendlyGhError(e)}`);
    return;
  }
  const blockers = finishBlockers(st);
  if (blockers.length) {
    const REMOVE = t('Remove anyway…');
    const pick = await vscode.window.showWarningMessage(
      t('Task "{0}" cannot be finished yet', task.name),
      { modal: true, detail: blockers.join('\n') + `\n\n${t('Finishing requires every PR to be merged and nothing left pending.')}` },
      REMOVE,
    );
    if (pick) await removeTask(task, refresh);
    return;
  }
  const merged = st.filter((s) => s.pr?.state === 'MERGED');
  const FINISH = t('Finish');
  const go = await vscode.window.showWarningMessage(
    t('Finish task "{0}"?', task.name),
    {
      modal: true,
      detail:
        (merged.length ? `${t('Merged PRs: {0}', merged.map((s) => `${s.id} #${s.pr!.number}`).join(', '))}\n\n` : '') +
        t("The task's worktrees and local branches will be removed.") +
        (info.window ? `\n${t("The task's window will be closed first.")}` : ''),
    },
    FINISH,
  );
  if (!go) return;
  await runRemoval(task, ['finish', task.id], info.window, refresh);
}

// ---------- configurações rápidas ----------

function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('taskspace');
}

async function setCfg(key: string, value: unknown): Promise<void> {
  await cfg().update(key, value, vscode.ConfigurationTarget.Global);
}

function openAllSettings(query = `@ext:${extCtx.extension.id}`): Thenable<unknown> {
  return vscode.commands.executeCommand('workbench.action.openSettings', query);
}

function languageName(pref: string): string {
  if (pref === 'en') return 'English';
  if (pref === 'pt-br') return 'Português (Brasil)';
  return t('Automatic (follows VS Code: {0})', vscode.env.language);
}

async function chooseLanguage(): Promise<void> {
  const cur = cfg().get<string>('language', 'auto');
  const items = [
    { value: 'auto', label: t('Automatic'), description: t('follows VS Code ({0})', vscode.env.language) },
    { value: 'en', label: 'English', description: '' },
    { value: 'pt-br', label: 'Português (Brasil)', description: '' },
  ].map((i) => ({ ...i, label: `${i.value === cur ? '$(check)' : '$(blank)'} ${i.label}` }));
  const pick = await vscode.window.showQuickPick(items, {
    title: t('Taskspace language'),
    placeHolder: t('Language of the panel, messages and notifications'),
  });
  if (pick && pick.value !== cur) await setCfg('language', pick.value);
}

type SettingItem = vscode.QuickPickItem & { run?: () => Promise<'stay' | 'close'> };

/**
 * Menu de configurações rápidas (botão de engrenagem): cada item mostra o valor atual e muda com
 * um clique; depois de um interruptor o menu continua aberto, para ajustar vários de uma vez.
 */
async function quickSettings(refresh: () => void): Promise<void> {
  const onOff = (v: boolean) => (v ? t('on') : t('off'));
  const toggle = (key: string, def: boolean) => async () => {
    await setCfg(key, !cfg().get<boolean>(key, def));
    return 'stay' as const;
  };
  const build = (): SettingItem[] => {
    let hooks: HooksStatus;
    try {
      hooks = hooksStatus();
    } catch {
      hooks = 'missing';
    }
    const root = cfg().get<string>('tasksRoot', '');
    return [
      { label: t('General'), kind: vscode.QuickPickItemKind.Separator },
      {
        label: `$(globe) ${t('Language')}`,
        description: languageName(cfg().get<string>('language', 'auto')),
        run: async () => {
          await chooseLanguage();
          return 'close';
        },
      },
      {
        label: `$(bell) ${t('System notifications')}`,
        description: onOff(cfg().get<boolean>('osNotifications', true)),
        detail: t('Notify when a session needs you and VS Code is not focused'),
        run: toggle('osNotifications', true),
      },
      {
        label: `$(plug) ${t('Claude Code hooks')}`,
        description: hooks === 'ok' ? t('installed') : hooks === 'stale' ? t('outdated') : t('off'),
        detail: t('Session status and the edit guard depend on them'),
        run: async () => {
          if (hooks === 'ok') {
            const REMOVE = t('Remove hooks');
            const pick = await vscode.window.showWarningMessage(
              t('Remove the Claude Code hooks? Session status and the edit guard stop working until you install them again.'),
              { modal: true },
              REMOVE,
            );
            if (pick === REMOVE) await vscode.commands.executeCommand('taskspace.uninstallHooks');
          } else {
            await installHooksCmd(refresh);
          }
          return 'stay';
        },
      },
      { label: t('Tasks'), kind: vscode.QuickPickItemKind.Separator },
      {
        label: `$(package) ${t('Copy dependencies into new tasks')}`,
        description: onOff(cfg().get<boolean>('cloneDependencies', true)),
        detail: t('vendor, node_modules... (instant copy-on-write clone when the disk supports it)'),
        run: toggle('cloneDependencies', true),
      },
      {
        label: `$(folder) ${t('Tasks folder')}`,
        description: root || t('next to your repos'),
        run: async () => {
          const value = await vscode.window.showInputBox({
            title: t('Tasks folder'),
            prompt: t('Where new tasks are created. Leave empty to create them next to your repos. ~ is allowed.'),
            value: root,
            placeHolder: t('e.g. ~/tasks'),
          });
          if (value !== undefined) await setCfg('tasksRoot', value.trim());
          return 'close';
        },
      },
      {
        label: `$(pin) ${t('Personal files')}`,
        description: t('{0} pattern(s)', (cfg().get<string[]>('personalFiles') ?? []).length),
        detail: t('Files that follow you into every task and stay out of commits'),
        run: async () => {
          await openAllSettings('taskspace.personalFiles');
          return 'close';
        },
      },
      {
        label: `$(repo-sync) ${t('Ask before updating the default branch')}`,
        description: onOff(cfg().get<boolean>('syncMain.confirm', false)),
        detail: t('Show a dry run and ask for confirmation before updating all repos'),
        run: toggle('syncMain.confirm', false),
      },
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      {
        label: `$(question) ${t('Getting started')}`,
        run: async () => {
          await openWalkthrough();
          return 'close';
        },
      },
      {
        label: `$(settings-gear) ${t('All Taskspace settings…')}`,
        run: async () => {
          await openAllSettings();
          return 'close';
        },
      },
    ];
  };

  const qp = vscode.window.createQuickPick<SettingItem>();
  qp.title = t('Taskspace settings');
  qp.placeholder = t('Pick a setting to change it');
  qp.items = build();
  qp.onDidAccept(async () => {
    const item = qp.selectedItems[0];
    if (!item?.run) return;
    const index = qp.items.indexOf(item);
    qp.busy = true;
    const next = await item.run();
    qp.busy = false;
    if (next === 'close') {
      qp.hide();
      return;
    }
    qp.items = build();
    qp.activeItems = [qp.items[index]].filter(Boolean);
  });
  qp.onDidHide(() => qp.dispose());
  qp.show();
}

// ---------- hooks ----------

async function ensureHooks(ctx: vscode.ExtensionContext, refresh: () => void): Promise<void> {
  try {
    deployHook(hookSrc);
    const st = hooksStatus();
    if (st === 'stale') {
      installHooks(hookSrc);
      output.appendLine(t('Claude Code hooks updated for this version.'));
      refresh();
    } else if (st === 'missing' && !ctx.globalState.get('hooksDeclined')) {
      const INSTALL = t('Install');
      const LATER = t('Not now');
      const HOW = t('How it works');
      const pick = await vscode.window.showInformationMessage(
        t('Taskspace: install the Claude Code hooks? They show the status of each session and keep edits inside the task. They are added to ~/.claude/settings.json (with a backup).'),
        INSTALL,
        LATER,
        HOW,
      );
      if (pick === INSTALL) await installHooksCmd(refresh);
      else if (pick === LATER) await ctx.globalState.update('hooksDeclined', true);
      else if (pick === HOW) await openWalkthrough();
    }
  } catch (e: any) {
    output.appendLine(`Hooks: ${e.message}`);
  }
}

async function installHooksCmd(refresh: () => void): Promise<void> {
  try {
    installHooks(hookSrc);
    refresh();
    void vscode.window.showInformationMessage(t('Taskspace: Claude Code hooks installed. Sessions started from now on report their status here.'));
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
  }
}

// ---------- ativação ----------

export function activate(ctx: vscode.ExtensionContext): void {
  extCtx = ctx;
  applyLanguage();
  cliPath = path.join(ctx.extensionPath, 'dist', 'cli.js');
  hookSrc = path.join(ctx.extensionPath, 'dist', 'hook.js');
  walkthroughId = `${ctx.extension.id}#taskspace.gettingStarted`;
  output = vscode.window.createOutputChannel('Taskspace');
  for (const d of [SESSIONS_DIR, TASKS_INDEX_DIR, WINDOWS_DIR, REQUESTS_DIR, NOTICES_DIR]) fs.mkdirSync(d, { recursive: true });

  const register = () =>
    registerWindow({
      id: windowId,
      pid: process.pid,
      workspaceFile: currentWorkspaceFile(),
      name: windowName(),
      folders: (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath),
      focused: vscode.window.state.focused,
      ts: Date.now(),
    });
  register();
  try {
    macNotifier = installMacNotifier(ctx.extensionPath, BIN_DIR);
  } catch {
    macNotifier = undefined;
  }

  const provider = new TasksProvider();
  const view = vscode.window.createTreeView('taskspace.tasks', { treeDataProvider: provider, showCollapseAll: true });
  const status = vscode.window.createStatusBarItem('taskspace.status', vscode.StatusBarAlignment.Left, 50);
  status.name = 'Taskspace';
  status.command = 'taskspace.tasks.focus';

  const handleRequests = () => {
    for (const r of takeRequests(currentWorkspaceFile(), windowId)) {
      if (r.type === 'focus-session' && r.sessionId) void vscode.env.openExternal(sessionUri(r.sessionId));
      if (r.type === 'close-window') void vscode.commands.executeCommand('workbench.action.closeWindow');
    }
  };

  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 150);
  };

  /** Avisos de processos sem janela: mostra na janela em foco (ou na "líder", se nenhuma estiver em foco). */
  const handleNotices = () => {
    const wins = listWindows();
    const leader = wins.length ? Math.min(...wins.map((w) => w.pid)) === process.pid : true;
    if (!vscode.window.state.focused && (wins.some((w) => w.focused) || !leader)) return;
    for (const n of claimNotices()) {
      const show =
        n.level === 'error' ? vscode.window.showErrorMessage : n.level === 'warning' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      void show(n.message);
      schedule();
    }
  };

  const previous = new Map<string, SessionStateName>();
  let firstLoad = true;

  function refresh(): void {
    provider.reload();
    const live = provider.sessions;
    const needs = live.filter((s) => s.state === 'needs_input');
    const working = live.filter((s) => s.state === 'working');
    view.badge = needs.length ? { value: needs.length, tooltip: t('{0} session(s) need you', needs.length) } : undefined;

    const here = currentTask();
    const parts = [
      here ? `$(layers) ${here.id}` : '',
      needs.length ? `$(bell-dot) ${needs.length}` : '',
      working.length ? `$(sync~spin) ${working.length}` : '',
    ].filter(Boolean);
    if (parts.length) {
      status.text = parts.join('  ');
      const md = new vscode.MarkdownString();
      if (here) md.appendMarkdown(`${t('This window is task **{0}**.', here.name)}\n\n`);
      if (needs.length) {
        md.appendMarkdown(`${t('**Need you:**')}\n\n`);
        for (const s of needs) md.appendMarkdown(`- ${s.taskId ? `[${s.taskId}] ` : ''}${sessionLabel(s)} — ${needsLabel(s.needs) ?? stateLabel(s.state)}\n`);
        md.appendMarkdown('\n');
      }
      if (working.length) md.appendMarkdown(`${t('{0} session(s) working.', working.length)}\n\n`);
      md.appendMarkdown(t('Click to open the Taskspace panel.'));
      status.tooltip = md;
      status.show();
    } else {
      status.hide();
    }

    const anyFocused = provider.windows.some((w) => w.focused);
    const leader = provider.windows.length ? Math.min(...provider.windows.map((w) => w.pid)) === process.pid : true;
    for (const s of live) {
      const before = previous.get(s.sessionId);
      previous.set(s.sessionId, s.state);
      if (firstLoad || before === s.state || before === undefined) continue;
      if (s.state !== 'needs_input' && s.state !== 'done' && s.state !== 'error') continue;
      const place = sessionPlace(s, provider.tasks, provider.windows);
      const what = needsLabel(s.needs) ?? stateLabel(s.state);
      if (vscode.window.state.focused) {
        // só a janela em foco avisa dentro do VS Code, para não repetir em todas
        const GO = t('Go');
        void vscode.window.showInformationMessage(`${STATE_ICON[s.state]} ${place} — ${sessionLabel(s)}: ${what}`, GO).then((p) => {
          if (p) void openSession(s, provider.tasks);
        });
      } else if (!anyFocused && leader && settings().osNotifications) {
        // nenhuma janela em foco: uma única janela (a "líder") avisa pelo sistema; o clique traz a janela da sessão
        systemNotify(
          {
            title: place,
            subtitle: `${STATE_ICON[s.state]} ${what}`,
            body: sessionLabel(s),
            link: `${vscode.env.uriScheme}://${extCtx.extension.id}/session?id=${encodeURIComponent(s.sessionId)}`,
          },
          macNotifier,
        );
      }
    }
    firstLoad = false;
  }

  const watchers = [
    fs.watch(SESSIONS_DIR, schedule),
    fs.watch(TASKS_INDEX_DIR, schedule),
    fs.watch(WINDOWS_DIR, schedule),
    fs.watch(REQUESTS_DIR, () => handleRequests()),
    fs.watch(NOTICES_DIR, () => handleNotices()),
  ];
  // Janela de task: o CLAUDE.md dela leva uma cópia das instruções da pasta pai dos repos; mantém em dia.
  const thisTask = currentTask();
  if (thisTask) {
    let pending: NodeJS.Timeout | undefined;
    const refreshMemory = () => {
      clearTimeout(pending);
      pending = setTimeout(() => {
        try {
          refreshClaudeMd(thisTask.dir);
        } catch {
          /* ignora: tenta de novo na próxima mudança */
        }
      }, 300);
    };
    refreshMemory();
    ctx.subscriptions.push({ dispose: () => clearTimeout(pending) });
    const parents = taskParents(thisTask);
    const watched = new Set<string>();
    // a pasta pai e a .claude dela; a .claude pode aparecer depois, e aí passa a ser observada também
    const onChange = () => {
      refreshMemory();
      for (const p of parents) watchDir(path.join(p, '.claude'));
    };
    const watchDir = (dir: string) => {
      if (watched.has(dir)) return;
      try {
        const w = fs.watch(dir, onChange);
        w.on('error', () => {
          w.close(); // pasta renomeada/apagada: para de observar em vez de estourar
          watched.delete(dir);
        });
        watched.add(dir);
        watchers.push(w);
      } catch {
        /* a pasta não existe (ainda) */
      }
    };
    for (const p of parents) {
      watchDir(p);
      watchDir(path.join(p, '.claude'));
    }
  }
  const tick = setInterval(refresh, 30_000);

  const taskOf = (node?: Node): Task | undefined => (node?.kind === 'task' ? node.task : node?.kind === 'repo' ? node.task : currentTask());
  const needTask = (task: Task | undefined): task is Task => {
    if (!task) void vscode.window.showInformationMessage(t('Pick a task in the Taskspace panel (or run this from a task window).'));
    return !!task;
  };

  ctx.subscriptions.push(
    output,
    view,
    status,
    { dispose: () => watchers.forEach((w) => w.close()) },
    { dispose: () => clearInterval(tick) },
    vscode.window.onDidChangeWindowState((st) => {
      register();
      if (st.focused) {
        handleRequests();
        handleNotices();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => register()),
    // clique numa notificação do sistema: vscode://dags0n.taskspace/session?id=<sessão>
    vscode.window.registerUriHandler({
      handleUri(uri) {
        const id = new URLSearchParams(uri.query).get('id');
        if (uri.path !== '/session' || !id) return;
        const s = listSessions().find((x) => x.sessionId === id);
        if (s) void openSession(s, listTasks());
      },
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('taskspace')) return;
      if (e.affectsConfiguration('taskspace.language')) applyLanguage();
      refresh();
    }),
    vscode.commands.registerCommand('taskspace.refresh', refresh),
    vscode.commands.registerCommand('taskspace.newTask', newTask),
    vscode.commands.registerCommand('taskspace.gettingStarted', openWalkthrough),
    vscode.commands.registerCommand('taskspace.settings', () => quickSettings(refresh)),
    vscode.commands.registerCommand('taskspace.changeLanguage', () => chooseLanguage()),
    vscode.commands.registerCommand('taskspace.openSession', (s: SessionState) => openSession(s, provider.tasks)),
    vscode.commands.registerCommand('taskspace.openTask', (node?: Node) => {
      const task = taskOf(node);
      if (needTask(task)) return vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(task.workspaceFile), { forceNewWindow: true });
    }),
    vscode.commands.registerCommand('taskspace.promoteRepo', (node?: Node) => {
      const task = taskOf(node);
      if (needTask(task)) return promoteRepo(task, refresh);
    }),
    vscode.commands.registerCommand('taskspace.removeTask', (node?: Node) => {
      const task = taskOf(node);
      if (needTask(task)) return removeTask(task, refresh);
    }),
    vscode.commands.registerCommand('taskspace.showChanges', (node?: Node) => {
      if (node?.kind === 'repo') return showChanges(node.task, node.repo.id);
      const task = taskOf(node);
      if (needTask(task)) return showChanges(task);
    }),
    vscode.commands.registerCommand('taskspace.syncMain', () => syncMainCmd()),
    vscode.commands.registerCommand('taskspace.bringFromMain', (node?: Node) => {
      if (node?.kind === 'repo') return bringCmd(node.task, node.repo.id, refresh);
      const task = taskOf(node);
      if (needTask(task)) return bringCmd(task, undefined, refresh);
    }),
    vscode.commands.registerCommand('taskspace.createPrs', (node?: Node) => {
      const task = taskOf(node);
      if (needTask(task)) return createPrs(task, refresh, () => provider.clearPrCache());
    }),
    vscode.commands.registerCommand('taskspace.finishTask', (node?: Node) => {
      const task = taskOf(node);
      if (needTask(task)) return finishTaskCmd(task, refresh);
    }),
    vscode.commands.registerCommand('taskspace.openPr', (node?: Node) => {
      if (node?.kind !== 'repo') return;
      const pr = provider.prInfo(node.repo);
      if (pr) return vscode.env.openExternal(vscode.Uri.parse(pr.url));
    }),
    vscode.commands.registerCommand('taskspace.installHooks', () => installHooksCmd(refresh)),
    vscode.commands.registerCommand('taskspace.uninstallHooks', async () => {
      try {
        uninstallHooks();
        await ctx.globalState.update('hooksDeclined', true);
        refresh();
        void vscode.window.showInformationMessage(t('Taskspace: Claude Code hooks removed.'));
      } catch (e: any) {
        void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
      }
    }),
  );

  void ensureHooks(ctx, refresh);
  refresh();
  handleRequests();
  handleNotices();
}

export function deactivate(): void {
  unregisterWindow(windowId);
}
