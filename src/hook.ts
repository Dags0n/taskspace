/**
 * Comando dos hooks do Claude Code. Recebe o evento em JSON pelo stdin.
 * - PreToolUse (síncrono): bloqueia edição em repos de contexto / no checkout principal de repos editáveis.
 * - Demais eventos (async): atualiza ~/.taskspace/sessions/<session>.json com o estado da sessão.
 * Nunca falha com código != 0: um erro aqui não pode atrapalhar o Claude.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEBUG_FLAG, HOOK_LOG, isInside, readJson, realpathSafe, writeJsonAtomic } from './core/paths';
import { SessionState, WAITING_TOOLS, applyEvent, sessionFile } from './core/sessions';
import { Task, findTaskForPath, taskParents } from './core/task';

const LOG_MAX = 5 * 1024 * 1024;

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}

function debugLog(entry: Record<string, unknown>): void {
  try {
    if (!fs.existsSync(DEBUG_FLAG)) return;
    fs.mkdirSync(path.dirname(HOOK_LOG), { recursive: true });
    if (fs.existsSync(HOOK_LOG) && fs.statSync(HOOK_LOG).size > LOG_MAX) fs.renameSync(HOOK_LOG, `${HOOK_LOG}.1`);
    fs.appendFileSync(HOOK_LOG, JSON.stringify(entry) + '\n');
  } catch {
    /* ignora */
  }
}

function deny(reason: string): string {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    }),
  );
  return reason;
}

/** Retorna o motivo do bloqueio, ou undefined se a ferramenta pode seguir. */
function guard(input: any, task: Task | undefined): string | undefined {
  if (!task) return undefined;
  if (input.tool_name === 'EnterWorktree') {
    return deny(
      `This session already runs inside Taskspace task "${task.id}", which is isolated (worktrees are ready). Do not create another worktree: work in the editable repos listed in the task's CLAUDE.md.`,
    );
  }
  const fp: unknown = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (typeof fp !== 'string' || !fp) return undefined;
  const abs = realpathSafe(path.resolve(input.cwd ?? task.dir, fp));
  for (const r of task.repos) {
    const src = realpathSafe(r.source);
    if (!isInside(abs, src)) continue;
    if (r.role === 'context') {
      return deny(
        `"${r.id}" is a CONTEXT repo in task "${task.id}" (the user's main checkout, read-only). Do not edit it. If the task needs to change this repo, ask the user to promote it (Taskspace sidebar, or: taskspace promote ${task.id} ${r.id}).`,
      );
    }
    const equivalent = path.join(r.worktree ?? task.dir, path.relative(src, abs));
    return deny(
      `This path is in the MAIN checkout of "${r.id}", outside the task. In this task, edit the worktree instead: ${equivalent}`,
    );
  }
  // Arquivos soltos da pasta pai dos repos: compartilhados por todas as tasks e sem git, não há como isolar.
  // A pasta do próprio Claude (planos, memória) fica sempre liberada.
  const dir = realpathSafe(task.dir);
  const claudeHome = realpathSafe(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
  for (const parent of taskParents(task)) {
    if (!isInside(abs, realpathSafe(parent)) || isInside(abs, dir) || isInside(abs, claudeHome)) continue;
    return deny(
      `"${parent}" is the shared folder the repos of task "${task.id}" live in. Its files are shared by every task and are not versioned, so do not modify them from this task: tell the user what to change there instead.`,
    );
  }
  return undefined;
}

/**
 * Trava entre processos (hooks async do mesmo evento rodam em paralelo): sem ela, o PostToolUse da
 * última ferramenta pode ler o estado antes do Stop gravar e depois sobrescrever "pronto" com "trabalhando".
 */
function withLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 2000;
  let locked = false;
  while (!locked) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      locked = true;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') break;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 2000) fs.rmSync(lock, { force: true }); // trava abandonada
      } catch {
        /* sumiu entre as chamadas */
      }
      if (Date.now() > deadline) break; // segue sem trava em vez de perder o evento
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    if (locked) fs.rmSync(lock, { force: true });
  }
}

function updateSession(input: any, now: number, task: Task | undefined): SessionState | undefined {
  if (!input.session_id) return undefined;
  const file = sessionFile(input.session_id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file, () => writeState(file, input, now, task));
}

function writeState(file: string, input: any, now: number, task: Task | undefined): SessionState | undefined {
  const cur = readJson<SessionState>(file);
  // hooks async podem terminar fora de ordem: não sobrescreve um estado mais novo
  if (cur && cur.updatedAt > now) return cur;
  const next = applyEvent(cur, input, now);
  if (!next) return undefined;
  next.taskId = task?.id;
  next.taskDir = task?.dir;
  // CLAUDE_PID é o processo do Claude (o pai direto do hook é um shell que morre logo).
  const pid = Number(process.env.CLAUDE_PID);
  if (pid > 0) next.pid = pid;
  writeJsonAtomic(file, next);
  return next;
}

async function main(): Promise<void> {
  const now = Date.now();
  const raw = await readStdin();
  let input: any;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }
  const event = input.hook_event_name;
  let task: Task | undefined;
  try {
    task = input.cwd ? findTaskForPath(realpathSafe(input.cwd)) : undefined;
  } catch {
    task = undefined;
  }

  let decision: string | undefined;
  let state: string | undefined;
  if (event === 'PreToolUse' && !WAITING_TOOLS.has(input.tool_name)) decision = guard(input, task);
  else state = updateSession(input, now, task)?.state;

  debugLog({
    t: now,
    ev: event,
    sid: input.session_id,
    cwd: input.cwd,
    task: task?.id,
    nt: input.notification_type,
    tool: input.tool_name,
    src: input.source,
    reason: input.reason,
    state,
    deny: decision,
    keys: Object.keys(input),
    entry: process.env.CLAUDE_CODE_ENTRYPOINT,
    env: Object.keys(process.env).filter((k) => /^(CLAUDE|VSCODE|TERM_PROGRAM)/.test(k)),
  });
}

main()
  .catch(() => {})
  .finally(() => {
    process.exitCode = 0;
  });
