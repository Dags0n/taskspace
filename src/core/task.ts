import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { git, gitOk, isRepoRoot, statusEntries, branchExists, worktreeList } from './git';
import { STATE_ICON, SessionState, isRelevant, listSessions, sessionLabel } from './sessions';
import { t } from './i18n';
import { windowForWorkspace } from './ipc';
import {
  TASK_FILE,
  TASK_META_DIR,
  TASKS_INDEX_DIR,
  isInside,
  parseJsonc,
  readJson,
  realpathSafe,
  writeJsonAtomic,
} from './paths';
import { BringReport, LocalItem, bringFromMain } from './bring';
import { toPosix } from './platform';
import { SyncReport, prepareWorktree, removeExcludeBlock } from './sync';

export type RepoRole = 'edit' | 'context';

export interface TaskRepo {
  id: string;
  /** checkout principal do usuário */
  source: string;
  role: RepoRole;
  worktree?: string;
  branch?: string;
  /** commit de onde a branch da task saiu */
  base?: string;
  sync?: SyncReport;
  /** arquivos trazidos do working tree da main (na criação ou depois) */
  brought?: BringReport;
  /** pasta pai aberta no VS Code de onde o repo veio (os arquivos soltos dela são compartilhados, só leitura) */
  parent?: string;
}

export interface Task {
  version: 1;
  id: string;
  name: string;
  dir: string;
  workspaceFile: string;
  sourceWorkspace?: string;
  /** nome da janela (workspace ou pasta) de onde a task foi criada, para identificá-la nos avisos */
  origin?: string;
  createdAt: string;
  /** opções usadas para preparar os worktrees (o promote reaproveita) */
  options?: TaskOptions;
  /** ordem = ordem das pastas no workspace; a 1ª é onde o Claude roda */
  repos: TaskRepo[];
}

export interface TaskOptions {
  personal?: string[];
  deps?: string[];
  withDeps?: boolean;
}

export interface SourceFolder {
  id: string;
  path: string;
  /** pasta aberta no VS Code de onde o repo veio, quando ela é uma pasta pai com vários repos dentro */
  parent?: string;
}

/** Raiz de um repo (pasta .git) ou de um worktree/submódulo (arquivo .git). Só olha o disco, sem rodar git. */
function hasDotGit(dir: string): boolean {
  return fs.existsSync(path.join(dir, '.git'));
}

/**
 * Repos nas subpastas diretas de `dir` (segue links simbólicos, ignora pastas ocultas), em ordem alfabética.
 * Um repo alcançável por dois nomes (pasta e link para ela) aparece uma vez só.
 */
export function childRepos(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => !n.startsWith('.'));
  } catch {
    return [];
  }
  // por repo de verdade: a pasta ganha do link, qualquer que seja a ordem dos nomes
  const chosen = new Map<string, { p: string; link: boolean }>();
  for (const n of names.sort()) {
    const p = path.join(dir, n);
    let link: boolean;
    try {
      if (!fs.statSync(p).isDirectory() || !hasDotGit(p)) continue;
      link = fs.lstatSync(p).isSymbolicLink();
    } catch {
      continue;
    }
    const real = realpathSafe(p);
    const prev = chosen.get(real);
    if (!prev || (prev.link && !link)) chosen.set(real, { p, link });
  }
  return [...chosen.values()].map((c) => c.p).sort();
}

/**
 * A pasta pessoal (e as acima dela) nunca conta como pasta pai: o que está solto nela (~/.claude,
 * Documents...) não é do projeto, e a trava de edição bloquearia até o próprio Claude.
 */
export function isHomeOrAbove(dir: string): boolean {
  return isInside(realpathSafe(os.homedir()), realpathSafe(dir));
}

/**
 * Cada pasta aberta pode ser um repo ou uma pasta pai com vários repos (~/code/produto com api/, web/...).
 * A pasta pai que não é repo vira os repos das subpastas diretas; as demais ficam como estão. Um repo aberto
 * direto e também dentro de uma pasta pai aparece uma vez só.
 */
export function expandSources(folders: SourceFolder[]): SourceFolder[] {
  const out: SourceFolder[] = [];
  const byPath = new Map<string, SourceFolder>();
  const add = (s: SourceFolder) => {
    const key = realpathSafe(s.path);
    const prev = byPath.get(key);
    if (prev) {
      // aberto direto e também dentro de uma pasta pai: fica uma vez só, mas lembra da pasta pai
      prev.parent ??= s.parent;
      return;
    }
    const copy = { ...s };
    byPath.set(key, copy);
    out.push(copy);
  };
  for (const f of folders) {
    const children = hasDotGit(f.path) ? [] : childRepos(f.path);
    if (!children.length) add(f);
    const parent = isHomeOrAbove(f.path) ? undefined : f.path;
    for (const p of children) add({ id: path.basename(p), path: p, ...(parent ? { parent } : {}) });
  }
  // Nomes repetidos (o api de duas pastas pai): o primeiro fica, os outros levam o nome da pasta de cima.
  const ids = new Set<string>();
  for (const s of out) {
    if (ids.has(s.id)) {
      const base = `${path.basename(s.parent ?? path.dirname(s.path))}-${path.basename(s.path)}`;
      let id = base;
      for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
      s.id = id;
    }
    ids.add(s.id);
  }
  return out;
}

export function slugify(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

export function readWorkspaceFolders(file: string): SourceFolder[] {
  const data = parseJsonc(fs.readFileSync(file, 'utf8'));
  const base = path.dirname(file);
  const folders: SourceFolder[] = [];
  for (const f of data.folders ?? []) {
    if (typeof f.path !== 'string') continue;
    const abs = path.resolve(base, f.path);
    folders.push({ id: path.basename(abs), path: abs });
  }
  return folders;
}

function commonAncestor(paths: string[]): string {
  if (!paths.length) return os.homedir();
  let parts = path.resolve(paths[0]).split(path.sep);
  for (const p of paths.slice(1)) {
    const other = path.resolve(p).split(path.sep);
    let i = 0;
    while (i < parts.length && i < other.length && parts[i] === other[i]) i++;
    parts = parts.slice(0, i);
  }
  return parts.join(path.sep) || path.sep;
}

/**
 * Por padrão as tasks ficam ao lado da pasta comum das pastas abertas: ~/code/produto → ~/code/produto.tasks.
 * Para repos que vieram de uma pasta pai conta a pasta pai, para as tasks não irem parar dentro dela.
 */
export function defaultTasksRoot(sources: SourceFolder[]): string {
  const common = commonAncestor(sources.map((s) => s.parent ?? s.path));
  const home = os.homedir();
  if (common === path.sep || common === home || !isInside(common, home)) return path.join(home, 'taskspace-tasks');
  return `${common}.tasks`;
}

function taskFilePath(dir: string): string {
  return path.join(dir, TASK_META_DIR, TASK_FILE);
}

export function loadTask(dir: string): Task | undefined {
  return readJson<Task>(taskFilePath(dir));
}

/** Sobe a partir de `p` procurando `.taskspace/task.json`. */
export function findTaskForPath(p: string | undefined): Task | undefined {
  if (!p) return undefined;
  let cur = path.resolve(p);
  for (;;) {
    if (fs.existsSync(taskFilePath(cur))) return loadTask(cur);
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

export function listTasks(): Task[] {
  if (!fs.existsSync(TASKS_INDEX_DIR)) return [];
  const tasks: Task[] = [];
  for (const f of fs.readdirSync(TASKS_INDEX_DIR)) {
    if (!f.endsWith('.json')) continue;
    const idx = readJson<{ id: string; dir: string }>(path.join(TASKS_INDEX_DIR, f));
    const found = idx && loadTask(idx.dir);
    if (found) tasks.push(found);
  }
  return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getTask(id: string): Task {
  const idx = readJson<{ dir: string }>(path.join(TASKS_INDEX_DIR, `${id}.json`));
  const found = idx && loadTask(idx.dir);
  if (!found) throw new Error(t('Task "{0}" not found.', id));
  return found;
}

/** De onde a task veio, para os avisos: a janela em que foi criada, a pasta pai dos repos ou o workspace. */
export function taskOrigin(task: Task): string | undefined {
  if (task.origin) return task.origin;
  const parent = taskParents(task)[0];
  if (parent) return path.basename(parent);
  return task.sourceWorkspace ? path.basename(task.sourceWorkspace).replace(/\.code-workspace$/i, '') : undefined;
}

/** Pastas pai de onde vieram os repos da task (ver SourceFolder.parent); a pasta pessoal nunca conta. */
export function taskParents(task: Task): string[] {
  // tasks da 0.5.0/0.5.1 podem ter gravado a pasta pessoal como pasta pai
  return [...new Set(task.repos.map((r) => r.parent).filter((p): p is string => !!p && !isHomeOrAbove(p)))];
}

/** Instruções que o Claude leria na pasta pai, se rodasse nela. */
const PARENT_MEMORY = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md'];

/**
 * Os imports `@caminho` são relativos ao arquivo que os contém; na cópia dentro da task viram absolutos.
 * Só os que apontam para algo que existe (menções como @fulano ficam como estão) e fora de blocos e
 * trechos de código, como o próprio Claude Code faz. O caminho sai com / e espaços escapados (`\ `),
 * que é o que o Claude Code entende como um caminho só.
 */
function absoluteImports(text: string, base: string): string {
  let fence: string | undefined; // marcador que abriu o bloco de código atual (``` ou ~~~, com o tamanho)
  return text
    .split('\n')
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
        return line;
      }
      if (marker) {
        fence = marker;
        return line;
      }
      return line.replace(
        /(`+)[\s\S]*?\1|(^|\s)@((?:\\ |\\(?! )|[^\s\\])+?)([.,;:!?)]*)(?=\s|$)/g,
        (m, ticks: string | undefined, pre: string, ref: string, punct: string) => {
          if (ticks) return m; // trecho de código
          // pontuação colada ("veja @docs/x.md.") fica fora do caminho, mas continua no texto
          const rel = ref.replace(/\\ /g, ' ');
          if (rel.startsWith('~') || path.isAbsolute(rel)) return m;
          const abs = path.join(base, rel);
          if (!fs.existsSync(abs)) return m;
          return `${pre}@${toPosix(abs).replace(/ /g, '\\ ')}${punct}`;
        },
      );
    })
    .join('\n');
}

const MAX_LOOSE = 40;

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A pasta pai não vai para a janela da task: o CLAUDE.md conta onde ela está, o que tem nela e copia as instruções dela. */
function renderParent(task: Task, parent: string): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return [];
  }
  const loose = names
    .filter((n) => !n.startsWith('.') && !hasDotGit(path.join(parent, n)) && !PARENT_MEMORY.includes(n) && !isInside(task.dir, path.join(parent, n)))
    .sort()
    .map((n) => `\`${n}${isDir(path.join(parent, n)) ? '/' : ''}\``);
  const lines = [
    `## Shared folder \`${parent}\``,
    "The repos above live in this folder, which the user opened in VS Code. Its other files are shared by every task and are not versioned: read them freely (they often explain how the repos fit together and how to run the system), but do not modify them. Relative paths in the instructions below are relative to this folder.",
    '',
  ];
  if (loose.length) {
    const more = loose.length > MAX_LOOSE ? `, … (${loose.length - MAX_LOOSE} more)` : '';
    lines.push(`Other files there: ${loose.slice(0, MAX_LOOSE).join(', ')}${more}`, '');
  }
  for (const name of PARENT_MEMORY) {
    const file = path.join(parent, name);
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8').trim();
    } catch {
      continue;
    }
    if (text) lines.push(`### Instructions from \`${file}\` (copy kept up to date by Taskspace)`, '', absoluteImports(text, path.dirname(file)), '');
  }
  return lines;
}

function renderClaudeMd(task: Task): string {
  const edits = task.repos.filter((r) => r.role === 'edit');
  const contexts = task.repos.filter((r) => r.role === 'context');
  const lines = [
    '<!-- Generated by Taskspace. Rewritten whenever the task changes; do not edit by hand. -->',
    `# Task: ${task.name}`,
    '',
    "You are inside a **Taskspace task**: an isolated copy of the user's workspace, created so this task can run in parallel with others.",
    '',
    `## Editable repos (worktrees, branch \`task/${task.id}\`)`,
    ...edits.map((r) => `- **${r.id}** → \`${r.worktree}\` (main checkout: \`${r.source}\`)`),
    '',
    '## Context repos (read-only)',
    "These are the user's main checkouts. Read them freely to understand the system, but do not modify them.",
    ...(contexts.length ? contexts.map((r) => `- **${r.id}** → \`${r.source}\``) : ['- (none)']),
    '',
    '## Rules',
    '- Only edit files inside the editable repos above. If memories, docs or messages mention paths in the main checkout of an editable repo, use the equivalent path in the worktree.',
    `- Do not modify context repos. If the task needs to change one, ask the user to promote it (Taskspace sidebar, or \`taskspace promote ${task.id} <repo>\`).`,
    '- Do not create new worktrees: this task is already isolated.',
    `- Commit on the \`task/${task.id}\` branch of each editable repo.`,
    '- Other tasks may be running at the same time against the same local database/ports; be careful with destructive migrations and fixed ports.',
    '',
    ...taskParents(task).flatMap((p) => renderParent(task, p)),
  ];
  return lines.join('\n');
}

function renderWorkspace(task: Task): string {
  const folders = task.repos.map((r) =>
    r.role === 'edit'
      ? { name: `✏️ ${r.id}`, path: toPosix(path.relative(task.dir, r.worktree!)) }
      : { name: `👁 ${r.id}`, path: r.source },
  );
  const ws = {
    folders,
    settings: {
      'window.title': `[${task.id}] \${activeEditorShort}\${separator}\${rootName}`,
    },
  };
  return JSON.stringify(ws, null, 2) + '\n';
}

/** Regera o CLAUDE.md da task a partir do task.json (ex.: o CLAUDE.md da pasta pai mudou). Só grava se mudou. */
export function refreshClaudeMd(dir: string): void {
  const task = loadTask(dir);
  if (!task) return;
  const file = path.join(dir, 'CLAUDE.md');
  const next = renderClaudeMd(task);
  try {
    if (fs.readFileSync(file, 'utf8') === next) return;
  } catch {
    /* ainda não existe */
  }
  fs.writeFileSync(file, next);
}

function saveTask(task: Task): void {
  writeJsonAtomic(taskFilePath(task.dir), task);
  fs.writeFileSync(path.join(task.dir, 'CLAUDE.md'), renderClaudeMd(task));
  fs.writeFileSync(task.workspaceFile, renderWorkspace(task));
  writeJsonAtomic(path.join(TASKS_INDEX_DIR, `${task.id}.json`), { id: task.id, dir: task.dir });
}

export interface CreateOptions {
  name: string;
  sources: SourceFolder[];
  edit: string[];
  root?: string;
  base?: string;
  withDeps?: boolean;
  personal?: string[];
  deps?: string[];
  /** por repo: mudanças do working tree da main a levar para a task */
  bring?: Record<string, LocalItem[]>;
  sourceWorkspace?: string;
  origin?: string;
  log?: (msg: string) => void;
}

function addWorktree(task: Task, repo: TaskRepo, baseRef: string, log: (m: string) => void): void {
  const withDeps = task.options?.withDeps !== false;
  const branch = `task/${task.id}`;
  const wt = path.join(task.dir, repo.id);
  const base = git(repo.source, ['rev-parse', '--verify', `${baseRef}^{commit}`]).trim();
  log(t('  {0}: creating worktree (branch {1} from {2})', repo.id, branch, base.slice(0, 8)));
  git(repo.source, ['worktree', 'add', '-b', branch, wt, base]);
  repo.role = 'edit';
  repo.worktree = wt;
  repo.branch = branch;
  repo.base = base;
  saveTask(task); // salva já: se algo falhar daqui pra frente, `remove` consegue limpar
  log(withDeps ? t('  {0}: copying personal files and dependencies', repo.id) : t('  {0}: copying personal files', repo.id));
  repo.sync = prepareWorktree(repo.source, wt, {
    excludeTag: task.id,
    withDeps,
    personal: task.options?.personal,
    deps: task.options?.deps,
  });
  saveTask(task);
}

export function createTask(opts: CreateOptions): Task {
  const log = opts.log ?? (() => {});
  const id = slugify(opts.name);
  if (!id) throw new Error(t('Invalid task name.'));

  const ids = new Set<string>();
  for (const s of opts.sources) {
    if (ids.has(s.id)) throw new Error(t('Two workspace folders have the same name: {0}', s.id));
    ids.add(s.id);
  }
  const editSet = new Set(opts.edit);
  if (!editSet.size) throw new Error(t('Pick at least one editable repo.'));
  for (const e of editSet) {
    const src = opts.sources.find((s) => s.id === e);
    if (!src) throw new Error(t('Repo "{0}" is not in the workspace.', e));
    if (!isRepoRoot(src.path)) throw new Error(t('"{0}" is not the root of a git repository.', e));
    if (branchExists(src.path, `task/${id}`)) throw new Error(t('Branch task/{0} already exists in {1}.', id, e));
    if (!gitOk(src.path, ['rev-parse', '--verify', `${opts.base ?? 'HEAD'}^{commit}`]))
      throw new Error(t('Base ref "{0}" does not exist in {1}.', opts.base ?? 'HEAD', e));
  }
  if (fs.existsSync(path.join(TASKS_INDEX_DIR, `${id}.json`))) throw new Error(t('A task named "{0}" already exists.', id));

  const root = opts.root ? expandPath(opts.root) : defaultTasksRoot(opts.sources);
  const dir = path.join(root, id);
  if (fs.existsSync(dir)) throw new Error(t('Folder {0} already exists.', dir));
  fs.mkdirSync(path.join(dir, TASK_META_DIR), { recursive: true });

  const ordered = [
    ...opts.sources.filter((s) => editSet.has(s.id)),
    ...opts.sources.filter((s) => !editSet.has(s.id)),
  ];
  const task: Task = {
    version: 1,
    id,
    name: opts.name,
    dir,
    workspaceFile: path.join(dir, `${id}.code-workspace`),
    sourceWorkspace: opts.sourceWorkspace,
    origin: opts.origin,
    options: { personal: opts.personal, deps: opts.deps, withDeps: opts.withDeps !== false },
    createdAt: new Date().toISOString(),
    repos: ordered.map((s) => ({ id: s.id, source: s.path, role: 'context' as RepoRole, parent: s.parent })),
  };
  saveTask(task);
  log(t('Task {0} in {1}', id, dir));

  for (const repo of task.repos) {
    if (!editSet.has(repo.id)) continue;
    addWorktree(task, repo, opts.base ?? 'HEAD', log);
    const items = opts.bring?.[repo.id];
    if (items?.length) {
      log(t('  {0}: bringing {1} item(s) from the main working tree', repo.id, items.length));
      repo.brought = bringFromMain(repo.source, repo.worktree!, items, task.id);
      saveTask(task);
    }
  }
  saveTask(task);
  return task;
}

/** Transforma um repo de contexto em editável (cria o worktree) sem mudar a ordem das pastas. */
export function promoteRepo(task: Task, repoId: string, opts: { base?: string; log?: (m: string) => void } = {}): TaskRepo {
  const repo = task.repos.find((r) => r.id === repoId);
  if (!repo) throw new Error(t('Repo "{0}" is not part of task {1}.', repoId, task.id));
  if (repo.role === 'edit') throw new Error(t('"{0}" is already editable.', repoId));
  if (!isRepoRoot(repo.source)) throw new Error(t('"{0}" is not the root of a git repository.', repoId));
  if (branchExists(repo.source, `task/${task.id}`)) throw new Error(t('Branch task/{0} already exists in {1}.', task.id, repoId));
  addWorktree(task, repo, opts.base ?? 'HEAD', opts.log ?? (() => {}));
  return repo;
}

/** Traz arquivos do working tree da main para o worktree de um repo editável da task. */
export function bringToTask(task: Task, repoId: string, items: LocalItem[]): BringReport {
  const repo = task.repos.find((r) => r.id === repoId);
  if (!repo) throw new Error(t('Repo "{0}" is not part of task {1}.', repoId, task.id));
  if (repo.role !== 'edit' || !repo.worktree) throw new Error(t('"{0}" is a context repo in this task; promote it first.', repoId));
  const rep = bringFromMain(repo.source, repo.worktree, items, task.id);
  const prev = repo.brought;
  repo.brought = prev
    ? {
        applied: [...prev.applied, ...rep.applied],
        copied: [...prev.copied, ...rep.copied],
        personal: [...prev.personal, ...rep.personal],
        conflicts: [...prev.conflicts, ...rep.conflicts],
        failed: rep.failed,
      }
    : rep;
  saveTask(task);
  return rep;
}

export interface RepoCheck {
  id: string;
  dirty: string[];
  /** commits na branch da task que não estão na base */
  ahead: number;
}

/** "~/x" e caminhos relativos viram absolutos (a pasta da task fica gravada no índice). */
export function expandPath(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

/**
 * Arquivos pessoais da task (fora dos commits) que estão diferentes da main:
 * provavelmente a task mexeu neles, e essa mudança não iria para commit nem PR.
 */
export function personalChanges(r: TaskRepo): string[] {
  if (!r.worktree) return [];
  const files = new Set([...(r.sync?.personalModified ?? []), ...(r.sync?.personalNew ?? []), ...(r.brought?.personal ?? [])]);
  const out: string[] = [];
  for (const f of files) {
    const a = path.join(r.worktree, f);
    const b = path.join(r.source, f);
    try {
      if (!fs.existsSync(a) || fs.statSync(a).isDirectory()) continue;
      if (!fs.existsSync(b) || !fs.readFileSync(a).equals(fs.readFileSync(b))) {
        out.push(t('P  {0} (personal file differs from main; it is kept out of commits)', f));
      }
    } catch {
      /* ignora */
    }
  }
  return out;
}

/** Commits da branch da task desde a base, olhando a branch no repo principal (funciona mesmo sem o worktree). */
export function branchAhead(r: TaskRepo): number {
  if (!r.branch || !r.base || !branchExists(r.source, r.branch)) return 0;
  return Number(git(r.source, ['rev-list', '--count', `${r.base}..${r.branch}`]).trim()) || 0;
}

export function checkTask(task: Task): RepoCheck[] {
  return task.repos
    .filter((r) => r.role === 'edit')
    .map((r) => {
      const wtOk = !!r.worktree && fs.existsSync(r.worktree) && isRepoRoot(r.worktree);
      return {
        id: r.id,
        dirty: wtOk ? [...statusEntries(r.worktree!).map((e) => `${e.x}${e.y} ${e.path}`), ...personalChanges(r)] : [],
        ahead: branchAhead(r),
      };
    });
}

/** Sessões do Claude ainda vivas nesta task. */
export function activeSessions(task: Task): SessionState[] {
  return listSessions().filter((s) => s.taskId === task.id && s.state !== 'ended' && isRelevant(s));
}

export interface RemoveOptions {
  /** descarta mudanças não commitadas e ignora janela/sessões abertas */
  force?: boolean;
  /** permite apagar branches com commits (ex.: PR já mergeado com squash) */
  forceBranches?: boolean;
  deleteBranches?: boolean;
  log?: (m: string) => void;
}

export function removeTask(task: Task, opts: RemoveOptions = {}): void {
  const log = opts.log ?? (() => {});
  const checks = checkTask(task);
  const dirty = checks.filter((c) => c.dirty.length);
  if (dirty.length && !opts.force) {
    throw new Error(
      t('There are uncommitted changes (use --force to discard them):') + '\n' +
        dirty.map((c) => `  ${c.id}:\n` + c.dirty.map((d) => `    ${d}`).join('\n')).join('\n'),
    );
  }
  const withCommits = checks.filter((c) => c.ahead > 0);
  // --force descarta mudanças, mas nunca libera apagar commits: isso só com forceBranches.
  if (opts.deleteBranches && withCommits.length && !opts.forceBranches) {
    throw new Error(
      t('Branches with commits would be deleted (use --force-branches, or remove without --delete-branches to keep them):') + '\n' +
        withCommits.map((c) => `  ${c.id}: ${c.ahead} commit(s)`).join('\n'),
    );
  }

  // Uma janela aberta na task (Claude, language servers, git do VS Code) recria arquivos enquanto o
  // worktree é apagado e a remoção fica pela metade. Exige que as sessões da task estejam encerradas.
  const win = windowForWorkspace(task.workspaceFile);
  if (win && !opts.force) {
    throw new Error(t("The task's window is open in VS Code. Close it and try again (or use --force)."));
  }
  const active = activeSessions(task);
  if (active.length && !opts.force) {
    throw new Error(
      t("{0} Claude session(s) are still open in this task. Close the task's window in VS Code and try again (or use --force):", active.length) + '\n' +
        active.map((s) => `  ${STATE_ICON[s.state]} ${sessionLabel(s)} [${s.sessionId.slice(0, 8)}]`).join('\n'),
    );
  }

  const errors: string[] = [];
  for (const r of task.repos) {
    if (r.role !== 'edit') continue;
    try {
      const wt = r.worktree;
      const registered = !!wt && worktreeList(r.source).some((w) => realpathSafe(w.path) === realpathSafe(wt));
      if (registered) {
        log(t('  {0}: removing worktree', r.id));
        git(r.source, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), wt!]);
      }
      gitOk(r.source, ['worktree', 'prune']);
      if (wt && fs.existsSync(wt)) {
        // Já desregistrado mas a pasta ficou: só apaga se não restar nenhum arquivo.
        if (onlyEmptyDirs(wt)) {
          fs.rmSync(wt, { recursive: true });
          log(t('  {0}: removed leftover empty folders', r.id));
        } else {
          errors.push(t('{0}: {1} still has files and is no longer a worktree; left it in place, please check it manually.', r.id, wt));
          continue;
        }
      }
      removeExcludeBlock(r.source, task.id);
      if (r.branch && branchExists(r.source, r.branch)) {
        if (opts.deleteBranches) {
          log(t('  {0}: deleting branch {1}', r.id, r.branch));
          git(r.source, ['branch', '-D', r.branch]);
        } else {
          log(t('  {0}: kept branch {1}', r.id, r.branch));
        }
      }
    } catch (e: any) {
      errors.push(`${r.id}: ${e.message ?? e}`);
    }
  }
  if (errors.length) {
    throw new Error(t('Removal incomplete; the task metadata was kept so you can run it again:') + '\n  ' + errors.join('\n  '));
  }

  // Só apaga o que o Taskspace criou; a pasta da task só é removida se ficar vazia.
  fs.rmSync(path.join(task.dir, TASK_META_DIR), { recursive: true, force: true });
  fs.rmSync(path.join(task.dir, 'CLAUDE.md'), { force: true });
  fs.rmSync(task.workspaceFile, { force: true });
  fs.rmSync(path.join(TASKS_INDEX_DIR, `${task.id}.json`), { force: true });
  try {
    fs.rmdirSync(task.dir);
  } catch {
    log(t('  note: {0} is not empty; left it for you to check.', task.dir));
  }
}

/** true se a árvore só tem diretórios (nenhum arquivo nem link). */
function onlyEmptyDirs(dir: string): boolean {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.isSymbolicLink()) return false;
    if (!onlyEmptyDirs(path.join(dir, e.name))) return false;
  }
  return true;
}

export function taskForSession(cwd: string | undefined): Task | undefined {
  return cwd ? findTaskForPath(realpathSafe(cwd)) : undefined;
}
