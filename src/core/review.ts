/** Revisão e entrega de uma task: diff por repo, PRs ligados entre si e finalização. */
import { git, gitOk, isRepoRoot, statusEntries } from './git';
import { GhError, PrInfo, createPr, ghAuthOk, prBody, prForBranch, prRef, setPrBody } from './github';
import { t } from './i18n';
import { Task, TaskRepo, personalChanges, removeTask } from './task';

export function defaultBranch(dir: string): string {
  try {
    return git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim().replace(/^origin\//, '');
  } catch {
    return 'main';
  }
}

/**
 * Base para comparar o que a task mudou: o ponto em que ela saiu da branch padrão.
 * Se a task trouxe a main para dentro depois (merge), usa o merge-base mais novo.
 */
export function diffBase(r: TaskRepo): string {
  const wt = r.worktree!;
  let mb: string | undefined;
  try {
    mb = git(wt, ['merge-base', 'HEAD', `origin/${defaultBranch(wt)}`]).trim();
  } catch {
    mb = undefined;
  }
  if (mb && r.base) return gitOk(wt, ['merge-base', '--is-ancestor', r.base, mb]) ? mb : r.base;
  return mb ?? r.base ?? 'HEAD';
}

export interface ChangedFile {
  /** M, A, D, R (renomeado) ou ? (novo, ainda não rastreado) */
  status: string;
  path: string;
  oldPath?: string;
}

/** Arquivos alterados desde a base: commits da task + mudanças ainda não commitadas. */
export function changedFiles(wt: string, base: string): ChangedFile[] {
  const parts = git(wt, ['diff', '--name-status', '--no-relative', '-z', '-M', base]).split('\0');
  const files: ChangedFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (!code) continue;
    const status = code[0];
    if (status === 'R' || status === 'C') {
      files.push({ status: 'R', oldPath: parts[i + 1], path: parts[i + 2] });
      i += 2;
    } else {
      files.push({ status, path: parts[i + 1] });
      i += 1;
    }
  }
  for (const p of git(wt, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (p) files.push({ status: '?', path: p });
  }
  return files;
}

export interface RepoDiff {
  id: string;
  worktree: string;
  base: string;
  files: ChangedFile[];
}

function editRepos(task: Task): TaskRepo[] {
  return task.repos.filter((r) => r.role === 'edit' && r.worktree && isRepoRoot(r.worktree));
}

export function taskDiff(task: Task, repoId?: string): RepoDiff[] {
  return editRepos(task)
    .filter((r) => !repoId || r.id === repoId)
    .map((r) => {
      const base = diffBase(r);
      return { id: r.id, worktree: r.worktree!, base, files: changedFiles(r.worktree!, base) };
    });
}

export interface RepoPrStatus {
  id: string;
  worktree: string;
  branch: string;
  base: string;
  defaultBranch: string;
  /** commits da task (desde a base) */
  ahead: number;
  dirty: string[];
  /** HEAD local do worktree */
  head: string;
  pr?: PrInfo;
}

export function prStatus(task: Task, withGh = true): RepoPrStatus[] {
  return editRepos(task).map((r) => {
    const wt = r.worktree!;
    const base = diffBase(r);
    return {
      id: r.id,
      worktree: wt,
      branch: r.branch!,
      base,
      defaultBranch: defaultBranch(wt),
      ahead: Number(git(wt, ['rev-list', '--count', `${base}..HEAD`]).trim()) || 0,
      dirty: [...statusEntries(wt).map((e) => `${e.x}${e.y} ${e.path}`), ...personalChanges(r)],
      head: git(wt, ['rev-parse', 'HEAD']).trim(),
      pr: withGh ? prForBranch(wt, r.branch!) : undefined,
    };
  });
}

const BLOCK_RE = /<!-- taskspace -->[\s\S]*?<!-- \/taskspace -->/;

function renderBlock(task: Task, others: RepoPrStatus[]): string {
  const lines = ['<!-- taskspace -->', `**Task:** ${task.name} · branch \`task/${task.id}\``];
  if (others.length) lines.push('', '**PRs relacionados:**', ...others.map((o) => `- ${prRef(o.pr!.url)}`));
  lines.push('<!-- /taskspace -->');
  return lines.join('\n');
}

function upsertBlock(body: string, block: string): string {
  return BLOCK_RE.test(body) ? body.replace(BLOCK_RE, () => block) : `${block}\n\n${body}`.trimEnd();
}

export interface PrOptions {
  title?: string;
  draft?: boolean;
  /** abrir mesmo com mudanças não commitadas (elas ficam fora do PR) */
  allowDirty?: boolean;
  log?: (m: string) => void;
}

/** Envia as branches e abre (ou reaproveita) um PR por repo editável com commits; liga os PRs entre si. */
export function openPrs(task: Task, opts: PrOptions = {}): RepoPrStatus[] {
  const log = opts.log ?? (() => {});
  if (!ghAuthOk()) throw new GhError(t('GitHub CLI is not signed in. Run in a terminal: gh auth login'));
  const st = prStatus(task);
  const dirty = st.filter((s) => s.dirty.length);
  if (dirty.length && !opts.allowDirty) {
    throw new Error(
      t('There are uncommitted changes, which would be left out of the PR:') + '\n' + dirty.map((s) => t('  {0}: {1} file(s)', s.id, s.dirty.length)).join('\n'),
    );
  }
  // PR já mergeado (squash/rebase deixa "ahead" > 0) ou fechado: não abre outro por cima.
  for (const s of st) {
    if (s.ahead > 0 && s.pr && s.pr.state !== 'OPEN') {
      log(
        s.pr.state === 'MERGED'
          ? t('{0}: PR #{1} is already merged; not opening another one', s.id, s.pr.number)
          : t('{0}: PR #{1} was closed; not opening another one (reopen it on GitHub if needed)', s.id, s.pr.number),
      );
    }
  }
  const targets = st.filter((s) => s.pr?.state === 'OPEN' || (s.ahead > 0 && !s.pr));
  if (!targets.length) throw new Error(t('No editable repo in this task has commits without a PR (or an open PR) to push.'));

  for (const s of targets) {
    log(t('{0}: pushing {1}', s.id, s.branch));
    git(s.worktree, ['push', '-u', 'origin', s.branch]);
    if (s.pr?.state === 'OPEN') {
      log(t('{0}: PR #{1} already exists', s.id, s.pr.number));
      continue;
    }
    log(t('{0}: opening PR', s.id));
    const commits = git(s.worktree, ['log', '--reverse', '--format=- %s', `${s.base}..HEAD`]).trim();
    createPr(s.worktree, {
      base: s.defaultBranch,
      head: s.branch,
      title: opts.title || task.name,
      body: `${renderBlock(task, [])}\n\n### Commits\n${commits}\n`,
      draft: opts.draft,
    });
    s.pr = prForBranch(s.worktree, s.branch);
  }

  const open = targets.filter((s) => s.pr?.state === 'OPEN');
  for (const s of open) {
    const others = open.filter((o) => o !== s);
    const cur = prBody(s.worktree, s.pr!.number);
    const next = upsertBlock(cur, renderBlock(task, others));
    if (next !== cur) setPrBody(s.worktree, s.pr!.number, next);
  }
  if (open.length > 1) log(t('PRs linked to each other: {0}', open.map((s) => prRef(s.pr!.url)).join(', ')));
  return st;
}

/** O que ainda impede de finalizar a task (vazio = pode finalizar). */
export function finishBlockers(st: RepoPrStatus[]): string[] {
  const out: string[] = [];
  for (const s of st) {
    if (s.dirty.length) out.push(t('{0}: {1} uncommitted file(s)', s.id, s.dirty.length));
    if (s.ahead === 0) continue;
    if (!s.pr) out.push(t('{0}: {1} commit(s) without a PR', s.id, s.ahead));
    else if (s.pr.state === 'OPEN') out.push(t('{0}: PR #{1} is still open', s.id, s.pr.number));
    else if (s.pr.state === 'CLOSED') out.push(t('{0}: PR #{1} was closed without merging', s.id, s.pr.number));
    else if (s.pr.headRefOid !== s.head) out.push(t('{0}: there are commits after PR #{1} was merged', s.id, s.pr.number));
  }
  return out;
}

/** Finaliza uma task entregue: todos os PRs mergeados → remove worktrees e apaga as branches locais. */
export function finishTask(task: Task, opts: { log?: (m: string) => void } = {}): void {
  const blockers = finishBlockers(prStatus(task));
  if (blockers.length) throw new Error(t('Cannot finish yet:') + '\n  ' + blockers.join('\n  '));
  // Branches de PR com squash/rebase não aparecem como "contidas" na main: pode apagar, o PR está mergeado.
  removeTask(task, { deleteBranches: true, forceBranches: true, log: opts.log });
}
