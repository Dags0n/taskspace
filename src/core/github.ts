import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { t } from './i18n';
import { HIDE, findOnPath } from './platform';

export class GhError extends Error {}

/** O VS Code aberto pelo Dock pode não ter o Homebrew no PATH. */
export function ghPath(): string {
  if (process.env.TASKSPACE_GH) return process.env.TASKSPACE_GH;
  for (const c of ['/opt/homebrew/bin/gh', '/usr/local/bin/gh']) if (fs.existsSync(c)) return c;
  return findOnPath('gh') ?? 'gh';
}

/** TASKSPACE_GH pode ser um script .js/.mjs (testes): roda com o próprio node. */
function ghInvocation(args: string[]): [string, string[]] {
  const p = ghPath();
  return /\.m?js$/.test(p) ? [process.execPath, [p, ...args]] : [p, args];
}

const GH_ENV = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };

export function gh(cwd: string, args: string[]): string {
  try {
    const [cmd, argv] = ghInvocation(args);
    return execFileSync(cmd, argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: GH_ENV, ...HIDE });
  } catch (e: any) {
    if (e.code === 'ENOENT') throw new GhError(t('GitHub CLI (gh) not found. Install it from https://cli.github.com and run: gh auth login'));
    throw new GhError(t('gh {0} failed: {1}', args.slice(0, 2).join(' '), (e.stderr?.toString() || e.message || '').trim()));
  }
}

export function ghAuthOk(): boolean {
  try {
    const [cmd, argv] = ghInvocation(['auth', 'status']);
    execFileSync(cmd, argv, { stdio: 'ignore', env: GH_ENV, ...HIDE });
    return true;
  } catch {
    return false;
  }
}

export type PrState = 'OPEN' | 'MERGED' | 'CLOSED';

export interface PrInfo {
  number: number;
  url: string;
  state: PrState;
  isDraft: boolean;
  title: string;
  /** commit da ponta do PR: se o worktree tiver commits depois disso, eles não estão no PR */
  headRefOid: string;
}

const PR_FIELDS = 'number,url,state,isDraft,title,headRefOid';

/** PR da branch (o aberto, se houver; senão o mais recente). */
export function prForBranch(cwd: string, branch: string): PrInfo | undefined {
  const out = gh(cwd, ['pr', 'list', '--head', branch, '--state', 'all', '--json', PR_FIELDS, '--limit', '10']);
  const list: PrInfo[] = JSON.parse(out || '[]');
  return list.find((p) => p.state === 'OPEN') ?? list[0];
}

export function createPr(cwd: string, o: { base: string; head: string; title: string; body: string; draft?: boolean }): void {
  const args = ['pr', 'create', '--base', o.base, '--head', o.head, '--title', o.title, '--body', o.body];
  if (o.draft) args.push('--draft');
  gh(cwd, args);
}

export function prBody(cwd: string, num: number): string {
  return JSON.parse(gh(cwd, ['pr', 'view', String(num), '--json', 'body'])).body ?? '';
}

export function setPrBody(cwd: string, num: number, body: string): void {
  gh(cwd, ['pr', 'edit', String(num), '--body', body]);
}

/** https://github.com/Org/repo/pull/12 → Org/repo#12 (o GitHub transforma em link). */
export function prRef(url: string): string {
  const m = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  return m ? `${m[1]}#${m[2]}` : url;
}
