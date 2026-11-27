import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { git, gitOk, isRepoRoot, statusEntries, branchExists, worktreeList } from './git';
import { STATE_ICON, SessionState, isRelevant, listSessions, sessionLabel } from './sessions';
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
}

export interface Task {
  version: 1;
  id: string;
  name: string;
  dir: string;
  workspaceFile: string;
  sourceWorkspace?: string;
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

/** Por padrão as tasks ficam ao lado da pasta comum dos repos: ~/code/produto → ~/code/produto.tasks */
export function defaultTasksRoot(sources: SourceFolder[]): string {
  const common = commonAncestor(sources.map((s) => s.path));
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
    const t = idx && loadTask(idx.dir);
    if (t) tasks.push(t);
  }
  return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getTask(id: string): Task {
  const idx = readJson<{ dir: string }>(path.join(TASKS_INDEX_DIR, `${id}.json`));
  const t = idx && loadTask(idx.dir);
  if (!t) throw new Error(`Task "${id}" não encontrada.`);
  return t;
}

function renderClaudeMd(task: Task): string {
  const edits = task.repos.filter((r) => r.role === 'edit');
  const contexts = task.repos.filter((r) => r.role === 'context');
  const lines = [
    '<!-- Gerado pelo Taskspace. É reescrito quando a task muda; não edite à mão. -->',
    `# Task: ${task.name}`,
    '',
    'Você está numa **task do Taskspace**: uma cópia isolada do workspace do usuário, criada para esta task rodar em paralelo com outras.',
    '',
    `## Repos editáveis (worktrees, branch \`task/${task.id}\`)`,
    ...edits.map((r) => `- **${r.id}** → \`${r.worktree}\` (checkout principal: \`${r.source}\`)`),
    '',
    '## Repos de contexto (somente leitura)',
    'São os checkouts principais do usuário. Leia à vontade para entender o sistema, mas não altere.',
    ...(contexts.length ? contexts.map((r) => `- **${r.id}** → \`${r.source}\``) : ['- (nenhum)']),
    '',
    '## Regras',
    '- Edite somente dentro dos caminhos dos repos editáveis. Se memórias, docs ou mensagens citarem caminhos do checkout principal de um repo editável, use o caminho equivalente no worktree.',
    `- Não altere repos de contexto. Se a task precisar mudar um deles, peça ao usuário para promovê-lo: \`taskspace promote ${task.id} <repo>\`.`,
    '- Não crie novos worktrees: esta task já é isolada.',
    `- Faça os commits na branch \`task/${task.id}\` de cada repo editável.`,
    '- Outras tasks podem estar rodando ao mesmo tempo com o mesmo banco/portas locais; cuidado com migrations destrutivas e portas fixas.',
    '',
  ];
  return lines.join('\n');
}

function renderWorkspace(task: Task): string {
  const folders = task.repos.map((r) =>
    r.role === 'edit'
      ? { name: `✏️ ${r.id}`, path: path.relative(task.dir, r.worktree!) }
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
  log?: (msg: string) => void;
}

function addWorktree(task: Task, repo: TaskRepo, baseRef: string, log: (m: string) => void): void {
  const withDeps = task.options?.withDeps !== false;
  const branch = `task/${task.id}`;
  const wt = path.join(task.dir, repo.id);
  const base = git(repo.source, ['rev-parse', '--verify', `${baseRef}^{commit}`]).trim();
  log(`  ${repo.id}: criando worktree (branch ${branch} a partir de ${base.slice(0, 8)})`);
  git(repo.source, ['worktree', 'add', '-b', branch, wt, base]);
  repo.role = 'edit';
  repo.worktree = wt;
  repo.branch = branch;
  repo.base = base;
  saveTask(task); // salva já: se algo falhar daqui pra frente, `remove` consegue limpar
  log(`  ${repo.id}: copiando arquivos pessoais${withDeps ? ' e dependências' : ''}`);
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
  if (!id) throw new Error('Nome de task inválido.');

  const ids = new Set<string>();
  for (const s of opts.sources) {
    if (ids.has(s.id)) throw new Error(`Duas pastas do workspace com o mesmo nome: ${s.id}`);
    ids.add(s.id);
  }
  const editSet = new Set(opts.edit);
  if (!editSet.size) throw new Error('Escolha pelo menos um repo editável.');
  for (const e of editSet) {
    const src = opts.sources.find((s) => s.id === e);
    if (!src) throw new Error(`Repo "${e}" não está no workspace.`);
    if (!isRepoRoot(src.path)) throw new Error(`"${e}" não é a raiz de um repositório git.`);
    if (branchExists(src.path, `task/${id}`)) throw new Error(`A branch task/${id} já existe em ${e}.`);
    if (!gitOk(src.path, ['rev-parse', '--verify', `${opts.base ?? 'HEAD'}^{commit}`]))
      throw new Error(`Ref base "${opts.base ?? 'HEAD'}" não existe em ${e}.`);
  }
  if (fs.existsSync(path.join(TASKS_INDEX_DIR, `${id}.json`))) throw new Error(`Já existe uma task "${id}".`);

  const root = opts.root ? expandPath(opts.root) : defaultTasksRoot(opts.sources);
  const dir = path.join(root, id);
  if (fs.existsSync(dir)) throw new Error(`A pasta ${dir} já existe.`);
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
    options: { personal: opts.personal, deps: opts.deps, withDeps: opts.withDeps !== false },
    createdAt: new Date().toISOString(),
    repos: ordered.map((s) => ({ id: s.id, source: s.path, role: 'context' as RepoRole })),
  };
  saveTask(task);
  log(`Task ${id} em ${dir}`);

  for (const repo of task.repos) {
    if (!editSet.has(repo.id)) continue;
    addWorktree(task, repo, opts.base ?? 'HEAD', log);
    const items = opts.bring?.[repo.id];
    if (items?.length) {
      log(`  ${repo.id}: trazendo ${items.length} item(ns) do working tree da main`);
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
  if (!repo) throw new Error(`Repo "${repoId}" não faz parte da task ${task.id}.`);
  if (repo.role === 'edit') throw new Error(`"${repoId}" já é editável.`);
  if (!isRepoRoot(repo.source)) throw new Error(`"${repoId}" não é a raiz de um repositório git.`);
  if (branchExists(repo.source, `task/${task.id}`)) throw new Error(`A branch task/${task.id} já existe em ${repoId}.`);
  addWorktree(task, repo, opts.base ?? 'HEAD', opts.log ?? (() => {}));
  return repo;
}

/** Traz arquivos do working tree da main para o worktree de um repo editável da task. */
export function bringToTask(task: Task, repoId: string, items: LocalItem[]): BringReport {
  const repo = task.repos.find((r) => r.id === repoId);
  if (!repo) throw new Error(`Repo "${repoId}" não faz parte da task ${task.id}.`);
  if (repo.role !== 'edit' || !repo.worktree) throw new Error(`"${repoId}" é contexto nesta task; promova-o antes.`);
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
        out.push(`P  ${f} (arquivo pessoal diferente da main; fica fora dos commits)`);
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
      'Há mudanças não commitadas (use --force para descartar):\n' +
        dirty.map((c) => `  ${c.id}:\n` + c.dirty.map((d) => `    ${d}`).join('\n')).join('\n'),
    );
  }
  const withCommits = checks.filter((c) => c.ahead > 0);
  // --force descarta mudanças, mas nunca libera apagar commits: isso só com forceBranches.
  if (opts.deleteBranches && withCommits.length && !opts.forceBranches) {
    throw new Error(
      'Branches com commits que seriam apagados (use --force-branches, ou remova sem --delete-branches para manter as branches):\n' +
        withCommits.map((c) => `  ${c.id}: ${c.ahead} commit(s)`).join('\n'),
    );
  }

  // Uma janela aberta na task (Claude, language servers, git do VS Code) recria arquivos enquanto o
  // worktree é apagado e a remoção fica pela metade. Exige que as sessões da task estejam encerradas.
  const win = windowForWorkspace(task.workspaceFile);
  if (win && !opts.force) {
    throw new Error('A janela da task está aberta no VS Code. Feche-a e rode de novo (ou use --force).');
  }
  const active = activeSessions(task);
  if (active.length && !opts.force) {
    throw new Error(
      `Há ${active.length} sessão(ões) do Claude abertas nesta task. Feche a janela da task no VS Code e rode de novo (ou use --force):\n` +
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
        log(`  ${r.id}: removendo worktree`);
        git(r.source, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), wt!]);
      }
      gitOk(r.source, ['worktree', 'prune']);
      if (wt && fs.existsSync(wt)) {
        // Já desregistrado mas a pasta ficou: só apaga se não restar nenhum arquivo.
        if (onlyEmptyDirs(wt)) {
          fs.rmSync(wt, { recursive: true });
          log(`  ${r.id}: pastas vazias restantes removidas`);
        } else {
          errors.push(`${r.id}: ${wt} ainda tem arquivos e não é mais um worktree; não apaguei, confira à mão.`);
          continue;
        }
      }
      removeExcludeBlock(r.source, task.id);
      if (r.branch && branchExists(r.source, r.branch)) {
        if (opts.deleteBranches) {
          log(`  ${r.id}: apagando branch ${r.branch}`);
          git(r.source, ['branch', '-D', r.branch]);
        } else {
          log(`  ${r.id}: branch ${r.branch} mantida`);
        }
      }
    } catch (e: any) {
      errors.push(`${r.id}: ${e.message ?? e}`);
    }
  }
  if (errors.length) {
    throw new Error('Remoção incompleta; os metadados da task foram mantidos para você rodar de novo:\n  ' + errors.join('\n  '));
  }

  // Só apaga o que o Taskspace criou; a pasta da task só é removida se ficar vazia.
  fs.rmSync(path.join(task.dir, TASK_META_DIR), { recursive: true, force: true });
  fs.rmSync(path.join(task.dir, 'CLAUDE.md'), { force: true });
  fs.rmSync(task.workspaceFile, { force: true });
  fs.rmSync(path.join(TASKS_INDEX_DIR, `${task.id}.json`), { force: true });
  try {
    fs.rmdirSync(task.dir);
  } catch {
    log(`  aviso: ${task.dir} não está vazia; mantida para você conferir.`);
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
