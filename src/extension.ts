import { execFile, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ghPath } from './core/github';
import { deployHook, hooksStatus, installHooks, uninstallHooks } from './core/hooks';
import { BringReport, KIND_LABEL, LocalItem } from './core/bring';
import { RepoSyncResult, formatSyncReport } from './core/mainsync';
import { RepoDiff, RepoPrStatus, finishBlockers } from './core/review';
import { WindowInfo, claimNotices, listWindows, registerWindow, sendRequest, takeRequests, unregisterWindow } from './core/ipc';
import { NOTICES_DIR, REQUESTS_DIR, SESSIONS_DIR, TASKSPACE_HOME, TASKS_INDEX_DIR, WINDOWS_DIR, isInside, realpathSafe } from './core/paths';
import {
  STATE_ICON,
  STATE_LABEL,
  STATE_PRIORITY,
  SessionState,
  SessionStateName,
  isRelevant,
  listSessions,
  sessionLabel,
  timeAgo,
} from './core/sessions';
import { SourceFolder, Task, TaskRepo, findTaskForPath, listTasks, slugify } from './core/task';

const windowId = crypto.randomUUID();
let cliPath = '';
let hookSrc = '';
let output: vscode.OutputChannel;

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
    execFile('git', ['-C', cwd, ...args], { maxBuffer: 32 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    ),
  );
}

/**
 * Roda a CLI num processo separado (o próprio Electron em modo node): criar worktrees e clonar
 * dependências leva segundos e não pode travar o extension host (onde também roda a extensão do Claude).
 */
function runCli(args: string[], onLine?: (line: string) => void): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args, '--json'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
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
        const line = buf.slice(0, i);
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
      else if (code !== 0) reject(new Error(stderr.trim() || `taskspace saiu com código ${code}`));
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

// ---------- árvore ----------

type Node =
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
  private summaries = new Map<string, { text: string; at: number }>();
  private pending = new Set<string>();
  private prs = new Map<string, { pr?: { number: number; state: string; isDraft: boolean; url: string }; at: number }>();
  private prPending = new Set<string>();
  private fireTimer: NodeJS.Timeout | undefined;

  clearPrCache(): void {
    this.prs.clear();
  }

  /** PR da branch do worktree (via gh, assíncrono, cache de 60s). Sem gh/login: fica sem PR. */
  prInfo(r: TaskRepo): { number: number; state: string; isDraft: boolean; url: string } | undefined {
    const wt = r.worktree;
    if (!wt || !r.branch) return undefined;
    const cached = this.prs.get(wt);
    if ((!cached || Date.now() - cached.at > 60_000) && !this.prPending.has(wt)) {
      this.prPending.add(wt);
      execFile(
        ghPath(),
        ['pr', 'list', '--head', r.branch, '--state', 'all', '--json', 'number,state,isDraft,url', '--limit', '10'],
        { cwd: wt, env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' } },
        (err, stdout) => {
          let pr: { number: number; state: string; isDraft: boolean; url: string } | undefined;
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

  reload(): void {
    this.tasks = listTasks();
    this.sessions = listSessions().filter((s) => isRelevant(s));
    this.windows = listWindows();
    this.emitter.fire(undefined);
  }

  private fireSoon(): void {
    clearTimeout(this.fireTimer);
    this.fireTimer = setTimeout(() => this.emitter.fire(undefined), 100);
  }

  /** Resumo do git do worktree (assíncrono, com cache de 15s). */
  private repoSummary(r: TaskRepo): string | undefined {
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
          this.summaries.set(wt, { text: `${commits} commit(s) · ${changed} alterado(s)`, at: Date.now() });
        })
        .catch(() => this.summaries.set(wt, { text: 'worktree indisponível', at: Date.now() }))
        .finally(() => {
          this.pending.delete(wt);
          this.fireSoon();
        });
    }
    return cached?.text;
  }

  getChildren(node?: Node): Node[] {
    if (!node) {
      const nodes: Node[] = this.tasks.map((t) => ({
        kind: 'task' as const,
        task: t,
        sessions: this.sessions.filter((s) => s.taskId === t.id),
      }));
      const loose = this.sessions.filter((s) => !s.taskId || !this.tasks.some((t) => t.id === s.taskId));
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
    if (node.kind === 'task') {
      const t = node.task;
      const top = STATE_PRIORITY.find((p) => p !== 'ended' && node.sessions.some((s) => s.state === p));
      const edits = t.repos.filter((r) => r.role === 'edit').length;
      const open = this.windows.some((w) => w.workspaceFile && realpathSafe(w.workspaceFile) === realpathSafe(t.workspaceFile));
      const item = new vscode.TreeItem(`${top ? STATE_ICON[top] + ' ' : ''}${t.name}`, vscode.TreeItemCollapsibleState.Expanded);
      item.description = `${edits} ✏️ · ${t.repos.length - edits} 👁${isThisWindow(t) ? ' · esta janela' : open ? ' · aberta' : ''}`;
      item.tooltip = new vscode.MarkdownString(
        `**${t.name}** (\`${t.id}\`)\n\n` +
          t.repos.map((r) => (r.role === 'edit' ? `- ✏️ ${r.id} — \`${r.branch}\`` : `- 👁 ${r.id}`)).join('\n') +
          `\n\n\`${t.dir}\``,
      );
      item.contextValue = 'task';
      return item;
    }
    if (node.kind === 'loose') {
      const item = new vscode.TreeItem('Sessões fora de tasks', vscode.TreeItemCollapsibleState.Collapsed);
      item.description = String(node.sessions.filter((s) => s.state !== 'ended').length);
      return item;
    }
    if (node.kind === 'repo') {
      const r = node.repo;
      const item = new vscode.TreeItem(`✏️ ${r.id}`, vscode.TreeItemCollapsibleState.None);
      const pr = this.prInfo(r);
      const prText = pr
        ? `PR #${pr.number} ${pr.state === 'MERGED' ? 'mergeado ✓' : pr.state === 'CLOSED' ? 'fechado' : pr.isDraft ? 'rascunho' : 'aberto'}`
        : undefined;
      item.description = [r.branch, this.repoSummary(r), prText].filter(Boolean).join(' · ');
      item.tooltip = `${r.worktree}\n\nClique para ver as alterações`;
      item.contextValue = pr ? 'repo.pr' : 'repo';
      item.command = { command: 'taskspace.showChanges', title: 'Ver alterações', arguments: [node] };
      return item;
    }
    const s = node.session;
    const item = new vscode.TreeItem(`${STATE_ICON[s.state]} ${sessionLabel(s)}`, vscode.TreeItemCollapsibleState.None);
    item.description = `${s.needs ?? STATE_LABEL[s.state]} · ${timeAgo(s.updatedAt)}`;
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${STATE_LABEL[s.state]}**${s.needs ? ` — ${s.needs}` : ''}\n\n`);
    if (s.lastPrompt) md.appendMarkdown(`**Último prompt:** ${s.lastPrompt}\n\n`);
    if (s.lastMessage) md.appendMarkdown(`**Claude:** ${s.lastMessage}\n\n`);
    if (s.cwd) md.appendMarkdown(`\`${s.cwd}\``);
    item.tooltip = md;
    item.command = { command: 'taskspace.openSession', title: 'Ir para a sessão', arguments: [s] };
    return item;
  }
}

// ---------- ações ----------

async function openSession(s: SessionState, tasks: Task[]): Promise<void> {
  const task = s.taskId ? tasks.find((t) => t.id === s.taskId) : undefined;
  if (task && !isThisWindow(task)) {
    // Sessão de outra janela: pede para a janela da task abrir a aba e traz essa janela para frente.
    sendRequest({ type: 'focus-session', workspaceFile: task.workspaceFile, sessionId: s.sessionId });
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(task.workspaceFile), { forceNewWindow: true });
    return;
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  const here = task || (s.cwd && folders.some((f) => isInside(realpathSafe(s.cwd!), realpathSafe(f.uri.fsPath))));
  if (!here) {
    // Abrir aqui uma sessão que já está aberta em outra janela misturaria as mensagens.
    void vscode.window.showInformationMessage(`Essa sessão é de outra janela (${s.cwd ?? 'pasta desconhecida'}). Abra-a por lá.`);
    return;
  }
  await vscode.env.openExternal(sessionUri(s.sessionId));
}

/** Pastas que viram a base da task: as do workspace atual (ou as originais, se esta janela já for uma task). */
function currentSources(): SourceFolder[] {
  const t = currentTask();
  if (t) return t.repos.map((r) => ({ id: r.id, path: r.source }));
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((f) => f.uri.scheme === 'file')
    .map((f) => ({ id: path.basename(f.uri.fsPath), path: f.uri.fsPath }));
}

async function newTask(): Promise<void> {
  const sources = currentSources();
  if (!sources.length) {
    void vscode.window.showErrorMessage('Taskspace: abra o workspace com os seus repositórios primeiro.');
    return;
  }
  const existing = new Set(listTasks().map((t) => t.id));
  const name = await vscode.window.showInputBox({
    title: 'Nova task (1/2): nome',
    prompt: 'Vira o nome da pasta e da branch (task/<nome>) em cada repo editável',
    placeHolder: 'ex.: login social',
    validateInput: (v) => {
      const id = slugify(v);
      if (!id) return 'Digite um nome';
      if (existing.has(id)) return `Já existe a task "${id}"`;
      return undefined;
    },
  });
  if (!name) return;
  const id = slugify(name);

  const infos = await Promise.all(
    sources.map(async (s) => {
      try {
        const [branch, st] = await Promise.all([
          gitAsync(s.path, ['branch', '--show-current']),
          gitAsync(s.path, ['status', '--porcelain']),
        ]);
        return { s, branch: branch.trim() || '(detached)', local: st.split('\n').filter(Boolean).length };
      } catch {
        return { s, branch: undefined, local: 0 };
      }
    }),
  );
  const picks = await vscode.window.showQuickPick(
    infos
      .filter((i) => i.branch !== undefined)
      .map((i) => ({
        label: i.s.id,
        description: i.branch,
        detail: i.local ? `${i.local} mudança(s) local(is) na main: no próximo passo você escolhe o que levar` : undefined,
      })),
    {
      title: `Nova task (2/2): repos editáveis de "${id}"`,
      placeHolder: 'Marque os repos que a task vai alterar; os outros entram como contexto (só leitura)',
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
    bring = await pickLocalChanges(groups, `Nova task (3/3): levar mudanças da main para "${id}"?`, false);
    if (bring === undefined) return;
  }

  try {
    const task: Task = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Taskspace: criando "${id}"` },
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
            JSON.stringify({ withDeps: opts.withDeps, personal: opts.personal, deps: opts.deps, root: opts.root, bring }),
          ],
          (line) => progress.report({ message: line }),
        ),
    );
    const failedDeps = task.repos.flatMap((r) => (r.sync?.deps ?? []).filter((d) => !d.ok).map((d) => `${r.id}/${d.path}`));
    const bringIssues = task.repos.flatMap((r) => [
      ...(r.brought?.conflicts ?? []).map((f) => `${r.id}/${f} (conflito)`),
      ...(r.brought?.failed ?? []).map((f) => `${r.id}/${f.path} (${f.error})`),
    ]);
    const notes = [
      bringIssues.length ? `Atenção ao trazer da main: ${bringIssues.join(', ')}.` : '',
      failedDeps.length ? `Falha ao clonar dependências: ${failedDeps.join(', ')} (instale na task).` : '',
    ].filter(Boolean);
    if (notes.length) void vscode.window.showWarningMessage(`Task "${id}" criada. ${notes.join(' ')}`);
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(task.workspaceFile), { forceNewWindow: true });
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: não consegui criar a task. ${e.message}`);
  }
}

// ---------- atualizar a branch padrão dos repos ----------

async function syncMainCmd(): Promise<void> {
  const sources = currentSources();
  if (!sources.length) {
    void vscode.window.showErrorMessage('Taskspace: abra o workspace com os seus repositórios primeiro.');
    return;
  }
  let dry: RepoSyncResult[];
  try {
    dry = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Taskspace: conferindo a branch padrão dos repos (simulação)' },
      (progress) => runCli(['sync-main', '--dry-run', '--sources', JSON.stringify(sources)], (line) => progress.report({ message: line })),
    );
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
    return;
  }
  output.appendLine(`\n=== Simulação (${new Date().toLocaleTimeString()}) ===\n${formatSyncReport(dry, true).text}`);

  const ok = dry.filter((r) => r.status === 'ok');
  const changes = ok.filter((r) => (r.newCommits ?? 0) > 0 || r.from);
  const problems = dry.filter((r) => r.status === 'problem');
  const skipped = dry.filter((r) => r.status === 'skipped');
  if (!changes.length && !problems.length && !skipped.length) {
    void vscode.window.showInformationMessage(`Taskspace: os ${dry.length} repos já estão na branch padrão e atualizados.`);
    return;
  }
  const detail = [
    ...changes.map(
      (r) =>
        `${r.id}: ${r.message}` +
        (r.from ? ` · troca ${r.from} → ${r.branch}${r.carried ? ` levando ${r.carried} arquivo(s) sem commit` : ''}` : ''),
    ),
    ok.length > changes.length ? `${ok.length - changes.length} já atualizado(s)` : '',
    ...skipped.map((r) => `⏸ ${r.id}: ${r.message.replace(/^pulado: /, '')}`),
    ...problems.map((r) => `✖ ${r.id}: ${r.message}`),
  ]
    .filter(Boolean)
    .join('\n');
  const UPDATE = `Atualizar ${changes.length} repo(s)`;
  const DETAILS = 'Ver detalhes';
  const pick = await vscode.window.showWarningMessage(
    changes.length ? `Atualizar a branch padrão de ${changes.length} repo(s)?` : 'Nada a atualizar',
    { modal: true, detail },
    ...(changes.length ? [UPDATE, DETAILS] : [DETAILS]),
  );
  if (pick === DETAILS) output.show(true);
  if (pick !== UPDATE) return;

  // Só nos repos que a simulação aprovou e você confirmou (as checagens rodam de novo).
  const targets = sources.filter((s) => changes.some((r) => realpathSafe(r.path) === realpathSafe(s.path)));
  try {
    const res: RepoSyncResult[] = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Taskspace: atualizando a branch padrão' },
      (progress) => runCli(['sync-main', '--sources', JSON.stringify(targets)], (line) => progress.report({ message: line })),
    );
    const rep = formatSyncReport(res, false);
    output.appendLine(`\n=== Atualização (${new Date().toLocaleTimeString()}) ===\n${rep.text}`);
    const done = res.filter((r) => r.status === 'ok');
    const text = `Taskspace: ${done.length} repo(s) atualizado(s)${rep.problems ? `, ${rep.problems} com problema` : ''}.`;
    const p = await (rep.problems ? vscode.window.showWarningMessage : vscode.window.showInformationMessage)(text, DETAILS);
    if (p) output.show(true);
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
  }
}

// ---------- trazer arquivos do working tree da main ----------

type LocalPick = vscode.QuickPickItem & { repoId?: string; source?: string; item?: LocalItem; other?: boolean };

const PIN_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('pin'),
  tooltip: 'Sempre levar (arquivo pessoal: vai para toda task nova e fica fora dos commits)',
};

function toPick(g: { repoId: string; source: string }, it: LocalItem): LocalPick {
  return {
    label: it.path + (it.isDir ? '/' : ''),
    description: KIND_LABEL[it.kind] + (it.orig ? ` (era ${it.orig})` : ''),
    repoId: g.repoId,
    source: g.source,
    item: { ...it },
    buttons: [PIN_BUTTON],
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
  qp.placeholder = 'Marque o que levar (Enter sem marcar = nada; Esc cancela). 📌 = sempre levar como arquivo pessoal';
  const entries: LocalPick[] = [];
  for (const g of groups) {
    const changes = g.items.filter((it) => it.kind !== 'ignored');
    const ignored = g.items.filter((it) => it.kind === 'ignored');
    const sections: [string, LocalItem[]][] = [
      [groups.length > 1 || allowOther ? `${g.repoId} · mudanças locais` : 'mudanças locais', changes],
      [`${groups.length > 1 ? `${g.repoId} · ` : ''}ignorados pelo git (arquivos só da sua máquina)`, ignored],
    ];
    for (const [sep, list] of sections) {
      if (!list.length) continue;
      entries.push({ label: sep, kind: vscode.QuickPickItemKind.Separator });
      for (const it of list) entries.push(toPick(g, it));
    }
    if (allowOther) {
      entries.push({ label: '$(folder-opened) Escolher outro arquivo ou pasta da main…', repoId: g.repoId, source: g.source, other: true, alwaysShow: true });
    }
  }
  qp.items = entries;
  qp.onDidTriggerItemButton(async (e) => {
    const p = e.item;
    if (!p.item) return;
    p.item.personal = true;
    p.label = `📌 ${p.item.path}`;
    p.description = `${KIND_LABEL[p.item.kind]} · pessoal`;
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
        openLabel: 'Levar para a task',
        title: `Arquivos de ${c.repoId} (checkout principal)`,
      });
      for (const u of uris ?? []) {
        const rel = path.relative(c.source, u.fsPath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          void vscode.window.showWarningMessage(`${u.fsPath} não está dentro de ${c.repoId}; ignorado.`);
          continue;
        }
        (out[c.repoId] ??= []).push({ path: rel, kind: 'file', isDir: fs.statSync(u.fsPath).isDirectory() });
      }
    }
  }
  return out;
}

function bringSummary(repoId: string, r: BringReport): { text: string; problems: boolean } {
  const parts = [
    r.applied.length ? `${r.applied.length} alteração(ões) aplicada(s)` : '',
    r.copied.length ? `${r.copied.length} copiado(s)` : '',
    r.personal.length ? `${r.personal.length} pessoal(is)` : '',
    r.conflicts.length ? `CONFLITO em ${r.conflicts.join(', ')} (resolva os marcadores <<<<<<<)` : '',
    r.failed.length ? `falhou: ${r.failed.map((f) => `${f.path} (${f.error})`).join(', ')}` : '',
  ].filter(Boolean);
  return { text: `${repoId}: ${parts.join(' · ') || 'nada a fazer'}`, problems: !!(r.conflicts.length || r.failed.length) };
}

async function bringCmd(task: Task, repoId: string | undefined, refresh: () => void): Promise<void> {
  const edits = task.repos.filter((r) => r.role === 'edit');
  let repo = repoId ? edits.find((r) => r.id === repoId) : edits.length === 1 ? edits[0] : undefined;
  if (!repo) {
    const pick = await vscode.window.showQuickPick(
      edits.map((r) => ({ label: r.id, description: r.branch })),
      { title: `Trazer arquivos da main para "${task.id}"`, placeHolder: 'Para qual repo editável?' },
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
  const chosen = await pickLocalChanges([{ repoId: repo.id, source: repo.source, items }], `Trazer da main → "${task.id}" · ${repo.id}`, true);
  const list = chosen?.[repo.id];
  if (!list?.length) return;
  try {
    const rep: BringReport = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Taskspace: trazendo para ${repo.id}` },
      () => runCli(['bring', task.id, repo!.id, '--items', JSON.stringify(list)]),
    );
    refresh();
    const { text, problems } = bringSummary(repo.id, rep);
    const show = problems ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    const pick = await show(text, 'Ver alterações');
    if (pick) await showChanges(task, repo.id);
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${e.message}`);
  }
}

async function promoteRepo(task: Task, refresh: () => void): Promise<void> {
  const ctxRepos = task.repos.filter((r) => r.role === 'context');
  if (!ctxRepos.length) {
    void vscode.window.showInformationMessage('Todos os repos desta task já são editáveis.');
    return;
  }
  const pick = await vscode.window.showQuickPick(
    ctxRepos.map((r) => ({ label: r.id, description: r.source })),
    { title: `Promover repo na task "${task.id}"`, placeHolder: 'Qual repo de contexto passa a ser editável (ganha um worktree)?' },
  );
  if (!pick) return;
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Taskspace: promovendo ${pick.label}` },
      (progress) => runCli(['promote', task.id, pick.label], (line) => progress.report({ message: line })),
    );
    refresh();
    void vscode.window.showInformationMessage(
      `${pick.label} agora é editável na task "${task.id}". Sessões já abertas podem pedir permissão para editar o novo worktree; sessões novas já começam com ele.`,
    );
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: não consegui promover ${pick.label}. ${e.message}`);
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
    ...info.checks.map((c) => `${c.id}: ${c.ahead} commit(s) na branch, ${c.dirty.length} arquivo(s) não commitado(s)`),
    info.window ? '\nA janela da task será fechada antes.' : '',
    !info.window && info.activeSessions.length ? `\n${info.activeSessions.length} sessão(ões) do Claude ainda abertas fora do VS Code.` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const lost = commits.reduce((n, c) => n + c.ahead, 0);
  const discard = dirty.length ? ' descartando as mudanças' : '';
  const KEEP = `Remover${discard} (manter branches)`;
  const DELETE = `Remover${discard} e apagar branches${lost ? ` (perde ${lost} commit(s))` : ''}`;
  const pick = await vscode.window.showWarningMessage(`Remover a task "${task.name}"?`, { modal: true, detail }, KEEP, DELETE);
  if (!pick) return;

  const args = ['remove', task.id];
  if (dirty.length) args.push('--force');
  if (pick === DELETE) {
    args.push('--delete-branches');
    if (lost) args.push('--force-branches');
  }
  await runRemoval(task, args, info.window, 'removida', refresh);
}

/**
 * Executa `remove`/`finish`. Se a janela da task estiver aberta, fecha antes (processos dela recriam
 * arquivos enquanto o worktree é apagado). Se ESTA for a janela da task, entrega a um processo à parte.
 */
async function runRemoval(task: Task, args: string[], win: WindowInfo | undefined, done: string, refresh: () => void): Promise<void> {
  if (win && win.pid === process.pid) {
    const out = fs.openSync(path.join(TASKSPACE_HOME, 'last-remove.log'), 'w');
    spawn(process.execPath, [cliPath, ...args, '--wait-pid', String(process.pid), '--notify'], {
      detached: true,
      stdio: ['ignore', out, out],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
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
      { location: vscode.ProgressLocation.Notification, title: `Taskspace: ${args[0] === 'finish' ? 'finalizando' : 'removendo'} "${task.id}"` },
      (progress) => runCli(args, (line) => progress.report({ message: line })),
    );
    refresh();
    void vscode.window.showInformationMessage(`Task "${task.id}" ${done}.`);
  } catch (e: any) {
    refresh();
    void vscode.window.showErrorMessage(`Taskspace: não concluído. ${e.message}`);
  }
}

// ---------- revisão e entrega ----------

const GH_LOGIN_HINT = 'O GitHub CLI não está autenticado. Rode no terminal: gh auth login';

function friendlyGhError(e: any): string {
  const msg = String(e?.message ?? e);
  return /gh auth login|not logged|authenticat/i.test(msg) ? GH_LOGIN_HINT : msg;
}

/** Versão do arquivo na base, salva num temporário para o editor de diff (sem mexer no git do VS Code). */
async function baseSnapshot(task: Task, d: RepoDiff, rel: string): Promise<vscode.Uri | undefined> {
  const out = path.join(os.tmpdir(), 'taskspace-diff', task.id, `${d.id}@${d.base.slice(0, 8)}`, rel);
  if (!fs.existsSync(out)) {
    const content = await new Promise<Buffer | undefined>((resolve) =>
      execFile('git', ['-C', d.worktree, 'show', `${d.base}:${rel}`], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }, (err, stdout) =>
        resolve(err ? undefined : stdout),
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
    void vscode.window.showInformationMessage(`Nenhuma alteração ${repoId ? `em ${repoId}` : 'na task'} ainda.`);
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
  const title = repoId ? `${task.id} · ${repoId}` : `${task.id} · ${diffs.filter((d) => d.files.length).map((d) => d.id).join(', ')}`;
  await vscode.commands.executeCommand('vscode.changes', `Alterações: ${title}`, resources);
}

async function createPrs(task: Task, refresh: () => void, clearPrCache: () => void): Promise<void> {
  let st: RepoPrStatus[];
  try {
    st = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Taskspace: consultando o GitHub' },
      () => runCli(['prs', task.id]),
    );
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${friendlyGhError(e)}`);
    return;
  }
  const targets = st.filter((s) => s.ahead > 0 || s.pr?.state === 'OPEN');
  if (!targets.length) {
    void vscode.window.showInformationMessage('Nenhum repo editável da task tem commits ainda.');
    return;
  }
  const existing = targets.filter((s) => s.pr?.state === 'OPEN');
  const title = await vscode.window.showInputBox({
    title: 'Título dos PRs',
    value: task.name,
    prompt: existing.length ? `${existing.length} PR(s) já existem e serão mantidos (só os novos usam este título)` : 'O mesmo título vai para o PR de cada repo',
  });
  if (title === undefined) return;
  const kind = await vscode.window.showQuickPick(
    [
      { label: 'Rascunho (draft)', draft: true },
      { label: 'Pronto para revisão', draft: false },
    ],
    { title: 'Tipo de PR' },
  );
  if (!kind) return;

  const dirty = st.filter((s) => s.dirty.length);
  const detail = [
    ...targets.map((s) =>
      s.pr?.state === 'OPEN'
        ? `${s.id}: PR #${s.pr.number} já existe (envia os commits novos)`
        : `${s.id}: ${s.ahead} commit(s) → novo PR para ${s.defaultBranch}`,
    ),
    dirty.length ? `\nMudanças não commitadas ficam FORA do PR: ${dirty.map((s) => `${s.id} (${s.dirty.length})`).join(', ')}` : '',
    targets.length > 1 ? '\nOs PRs vão citar uns aos outros.' : '',
  ]
    .filter(Boolean)
    .join('\n');
  const go = await vscode.window.showWarningMessage('Enviar as branches e abrir os PRs no GitHub?', { modal: true, detail }, 'Enviar e abrir PRs');
  if (!go) return;

  try {
    const res: RepoPrStatus[] = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Taskspace: PRs de "${task.id}"` },
      (progress) =>
        runCli(
          ['pr', task.id, '--title', title || task.name, ...(kind.draft ? ['--draft'] : []), ...(dirty.length ? ['--allow-dirty'] : [])],
          (line) => progress.report({ message: line }),
        ),
    );
    clearPrCache();
    refresh();
    const prs = res.filter((s) => s.pr);
    const pick = await vscode.window.showInformationMessage(
      `PRs prontos: ${prs.map((s) => `${s.id} #${s.pr!.number}`).join(', ')}`,
      'Abrir no navegador',
    );
    if (pick) for (const s of prs) void vscode.env.openExternal(vscode.Uri.parse(s.pr!.url));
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
      { location: vscode.ProgressLocation.Notification, title: 'Taskspace: conferindo os PRs' },
      () => Promise.all([runCli(['prs', task.id]), runCli(['inspect', task.id])]),
    );
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Taskspace: ${friendlyGhError(e)}`);
    return;
  }
  const blockers = finishBlockers(st);
  if (blockers.length) {
    const pick = await vscode.window.showWarningMessage(
      `A task "${task.name}" ainda não pode ser finalizada`,
      { modal: true, detail: blockers.join('\n') + '\n\nFinalizar exige todos os PRs mergeados e nada pendente.' },
      'Remover mesmo assim…',
    );
    if (pick) await removeTask(task, refresh);
    return;
  }
  const merged = st.filter((s) => s.pr?.state === 'MERGED');
  const go = await vscode.window.showWarningMessage(
    `Finalizar a task "${task.name}"?`,
    {
      modal: true,
      detail:
        (merged.length ? `PRs mergeados: ${merged.map((s) => `${s.id} #${s.pr!.number}`).join(', ')}\n\n` : '') +
        'Os worktrees e as branches locais da task serão removidos.' +
        (info.window ? '\nA janela da task será fechada antes.' : ''),
    },
    'Finalizar',
  );
  if (!go) return;
  await runRemoval(task, ['finish', task.id], info.window, 'finalizada', refresh);
}

async function ensureHooks(ctx: vscode.ExtensionContext): Promise<void> {
  try {
    deployHook(hookSrc);
    const st = hooksStatus();
    if (st === 'stale') {
      installHooks(hookSrc);
      output.appendLine('Hooks do Claude atualizados para esta versão.');
    } else if (st === 'missing' && !ctx.globalState.get('hooksDeclined')) {
      const pick = await vscode.window.showInformationMessage(
        'Taskspace: instalar os hooks do Claude Code? Eles mostram o status das sessões e protegem os repos de contexto das tasks.',
        'Instalar',
        'Agora não',
      );
      if (pick === 'Instalar') installHooks(hookSrc);
      else if (pick === 'Agora não') await ctx.globalState.update('hooksDeclined', true);
    }
  } catch (e: any) {
    output.appendLine(`Hooks: ${e.message}`);
  }
}

function osNotify(title: string, message: string): void {
  if (process.platform !== 'darwin') return;
  const script = `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)} sound name "Glass"`;
  execFile('osascript', ['-e', script], () => {});
}

// ---------- ativação ----------

export function activate(ctx: vscode.ExtensionContext): void {
  cliPath = path.join(ctx.extensionPath, 'dist', 'cli.js');
  hookSrc = path.join(ctx.extensionPath, 'dist', 'hook.js');
  output = vscode.window.createOutputChannel('Taskspace');
  for (const d of [SESSIONS_DIR, TASKS_INDEX_DIR, WINDOWS_DIR, REQUESTS_DIR, NOTICES_DIR]) fs.mkdirSync(d, { recursive: true });

  const register = () =>
    registerWindow({ id: windowId, pid: process.pid, workspaceFile: currentWorkspaceFile(), focused: vscode.window.state.focused, ts: Date.now() });
  register();

  const provider = new TasksProvider();
  const view = vscode.window.createTreeView('taskspace.tasks', { treeDataProvider: provider });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'taskspace.tasks.focus';

  const handleRequests = () => {
    for (const r of takeRequests(currentWorkspaceFile())) {
      if (r.type === 'focus-session' && r.sessionId) void vscode.env.openExternal(sessionUri(r.sessionId));
      if (r.type === 'close-window') void vscode.commands.executeCommand('workbench.action.closeWindow');
    }
  };

  /** Avisos de processos sem janela: mostra na janela em foco (ou na "líder", se nenhuma estiver em foco). */
  const handleNotices = () => {
    const wins = listWindows();
    const leader = wins.length ? Math.min(...wins.map((w) => w.pid)) === process.pid : true;
    if (!vscode.window.state.focused && (wins.some((w) => w.focused) || !leader)) return;
    for (const n of claimNotices()) {
      const show = n.level === 'error' ? vscode.window.showErrorMessage : n.level === 'warning' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      void show(n.message);
      schedule();
    }
  };

  const previous = new Map<string, SessionStateName>();
  let firstLoad = true;

  const refresh = () => {
    provider.reload();
    const live = provider.sessions;
    const needs = live.filter((s) => s.state === 'needs_input');
    const working = live.filter((s) => s.state === 'working');
    view.badge = needs.length ? { value: needs.length, tooltip: `${needs.length} sessão(ões) precisam de você` } : undefined;

    const here = currentTask();
    const parts = [
      here ? `$(layers) ${here.id}` : '',
      needs.length ? `$(bell-dot) ${needs.length}` : '',
      working.length ? `$(sync~spin) ${working.length}` : '',
    ].filter(Boolean);
    if (parts.length) {
      status.text = parts.join('  ');
      status.tooltip = `${here ? `Janela da task "${here.name}". ` : ''}Taskspace: ${needs.length} precisando de você, ${working.length} trabalhando`;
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
      const where = s.taskId ? `[${s.taskId}] ` : '';
      const text = `${STATE_ICON[s.state]} ${where}${sessionLabel(s)}: ${s.needs ?? STATE_LABEL[s.state]}`;
      if (vscode.window.state.focused) {
        // só a janela em foco avisa dentro do VS Code, para não repetir em todas
        void vscode.window.showInformationMessage(text, 'Ir').then((p) => p && openSession(s, provider.tasks));
      } else if (!anyFocused && leader && settings().osNotifications) {
        // nenhuma janela em foco: uma única janela (a "líder") avisa pelo macOS
        osNotify('Taskspace', `${where}${sessionLabel(s)}: ${s.needs ?? STATE_LABEL[s.state]}`);
      }
    }
    // sessões novas entram no mapa sem notificar
    firstLoad = false;
  };

  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 150);
  };
  const watchers = [
    fs.watch(SESSIONS_DIR, schedule),
    fs.watch(TASKS_INDEX_DIR, schedule),
    fs.watch(WINDOWS_DIR, schedule),
    fs.watch(REQUESTS_DIR, () => handleRequests()),
    fs.watch(NOTICES_DIR, () => handleNotices()),
  ];
  const tick = setInterval(refresh, 30_000);

  const taskOf = (node?: Node): Task | undefined => (node?.kind === 'task' ? node.task : currentTask());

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
    vscode.commands.registerCommand('taskspace.refresh', refresh),
    vscode.commands.registerCommand('taskspace.newTask', newTask),
    vscode.commands.registerCommand('taskspace.openSession', (s: SessionState) => openSession(s, provider.tasks)),
    vscode.commands.registerCommand('taskspace.openTask', (node?: Node) => {
      const t = taskOf(node);
      if (t) return vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(t.workspaceFile), { forceNewWindow: true });
    }),
    vscode.commands.registerCommand('taskspace.promoteRepo', (node?: Node) => {
      const t = taskOf(node);
      if (t) return promoteRepo(t, refresh);
    }),
    vscode.commands.registerCommand('taskspace.removeTask', (node?: Node) => {
      const t = taskOf(node);
      if (t) return removeTask(t, refresh);
    }),
    vscode.commands.registerCommand('taskspace.showChanges', (node?: Node) => {
      if (node?.kind === 'repo') return showChanges(node.task, node.repo.id);
      const t = taskOf(node);
      if (t) return showChanges(t);
    }),
    vscode.commands.registerCommand('taskspace.syncMain', () => syncMainCmd()),
    vscode.commands.registerCommand('taskspace.bringFromMain', (node?: Node) => {
      if (node?.kind === 'repo') return bringCmd(node.task, node.repo.id, refresh);
      const t = taskOf(node);
      if (t) return bringCmd(t, undefined, refresh);
    }),
    vscode.commands.registerCommand('taskspace.createPrs', (node?: Node) => {
      const t = taskOf(node);
      if (t) return createPrs(t, refresh, () => provider.clearPrCache());
    }),
    vscode.commands.registerCommand('taskspace.finishTask', (node?: Node) => {
      const t = taskOf(node);
      if (t) return finishTaskCmd(t, refresh);
    }),
    vscode.commands.registerCommand('taskspace.openPr', (node?: Node) => {
      if (node?.kind !== 'repo') return;
      const pr = provider.prInfo(node.repo);
      if (pr) return vscode.env.openExternal(vscode.Uri.parse(pr.url));
    }),
    vscode.commands.registerCommand('taskspace.installHooks', () => {
      installHooks(hookSrc);
      void vscode.window.showInformationMessage('Taskspace: hooks do Claude instalados.');
    }),
    vscode.commands.registerCommand('taskspace.uninstallHooks', async () => {
      uninstallHooks();
      await ctx.globalState.update('hooksDeclined', true);
      void vscode.window.showInformationMessage('Taskspace: hooks do Claude removidos.');
    }),
  );

  void ensureHooks(ctx);
  refresh();
  handleRequests();
  handleNotices();
}

export function deactivate(): void {
  unregisterWindow(windowId);
}
