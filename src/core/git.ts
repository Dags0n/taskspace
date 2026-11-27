import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { t } from './i18n';
import { realpathSafe } from './paths';
import { HIDE } from './platform';

export class GitError extends Error {}

export function git(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
      ...HIDE,
    });
  } catch (e: any) {
    const detail = (e.stderr?.toString() || e.message || '').trim();
    throw new GitError(t('git {0} failed (in {1}): {2}', args.join(' '), cwd, detail));
  }
}

export function gitOk(cwd: string, args: string[]): boolean {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

/** true se `dir` é a raiz de um repositório (ou worktree) git. */
export function isRepoRoot(dir: string): boolean {
  try {
    return realpathSafe(git(dir, ['rev-parse', '--show-toplevel']).trim()) === realpathSafe(dir);
  } catch {
    return false;
  }
}

export function headSha(dir: string): string {
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

export function currentBranch(dir: string): string {
  return git(dir, ['branch', '--show-current']).trim();
}

export function branchExists(dir: string, branch: string): boolean {
  return gitOk(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
}

export function existsInHead(dir: string, rel: string): boolean {
  return gitOk(dir, ['cat-file', '-e', `HEAD:${rel}`]);
}

export function commonGitDir(dir: string): string {
  return path.resolve(dir, git(dir, ['rev-parse', '--git-common-dir']).trim());
}

export interface StatusEntry {
  /** status no index ('?' = não rastreado, '!' = ignorado) */
  x: string;
  /** status no working tree */
  y: string;
  /** caminho relativo à raiz; diretórios terminam com '/' */
  path: string;
  orig?: string;
}

export function statusEntries(dir: string, opts: { ignored?: boolean } = {}): StatusEntry[] {
  const args = ['status', '--porcelain=v1', '-z', '--untracked-files=normal'];
  if (opts.ignored) args.push('--ignored=traditional');
  const parts = git(dir, args).split('\0');
  const res: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    const e: StatusEntry = { x: p[0], y: p[1], path: p.slice(3) };
    if ('RC'.includes(e.x) || 'RC'.includes(e.y)) e.orig = parts[++i];
    res.push(e);
  }
  return res;
}

export interface WorktreeInfo {
  path: string;
  head?: string;
  branch?: string;
  detached: boolean;
}

export function worktreeList(dir: string): WorktreeInfo[] {
  const out = git(dir, ['worktree', 'list', '--porcelain']);
  const res: WorktreeInfo[] = [];
  for (const block of out.split('\n\n')) {
    const lines = block.split('\n').filter(Boolean);
    if (!lines.length) continue;
    const info: WorktreeInfo = { path: '', detached: false };
    for (const l of lines) {
      if (l.startsWith('worktree ')) info.path = l.slice(9);
      else if (l.startsWith('HEAD ')) info.head = l.slice(5);
      else if (l.startsWith('branch ')) info.branch = l.slice(7).replace(/^refs\/heads\//, '');
      else if (l === 'detached') info.detached = true;
    }
    if (info.path) res.push(info);
  }
  return res;
}
