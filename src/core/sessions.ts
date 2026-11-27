import * as fs from 'node:fs';
import * as path from 'node:path';
import { t } from './i18n';
import { SESSIONS_DIR, pidAlive, readJson } from './paths';

export type SessionStateName = 'idle' | 'working' | 'needs_input' | 'done' | 'error' | 'ended';

export interface SessionState {
  sessionId: string;
  state: SessionStateName;
  cwd?: string;
  taskId?: string;
  taskDir?: string;
  title?: string;
  /** primeiro prompt: vira o nome da sessão (o VS Code não envia o título da aba) */
  firstPrompt?: string;
  lastPrompt?: string;
  lastMessage?: string;
  /** o que está esperando do usuário (permissão, pergunta...) */
  needs?: string;
  error?: string;
  endReason?: string;
  transcriptPath?: string;
  startedAt?: number;
  updatedAt: number;
  lastEvent?: string;
  /** pid do processo do Claude: se morreu, a sessão acabou mesmo sem SessionEnd */
  pid?: number;
}

export const STATE_ICON: Record<SessionStateName, string> = {
  idle: '⚪',
  working: '🔵',
  needs_input: '🟡',
  done: '✅',
  error: '🔴',
  ended: '⚫',
};

/** Rótulo traduzido na hora (o idioma só é conhecido depois que a extensão ativa). */
export function stateLabel(state: SessionStateName): string {
  switch (state) {
    case 'idle':
      return t('waiting for a prompt');
    case 'working':
      return t('working');
    case 'needs_input':
      return t('needs you');
    case 'done':
      return t('done');
    case 'error':
      return t('error');
    default:
      return t('ended');
  }
}

/** O que cada estado quer dizer (tooltips). */
export function stateHint(state: SessionStateName): string {
  switch (state) {
    case 'idle':
      return t('The session is open and waiting for your first prompt.');
    case 'working':
      return t('Claude is working. You can switch to something else; you will be notified when it stops.');
    case 'needs_input':
      return t('Claude stopped and is waiting for you: a permission, a question or a plan to approve.');
    case 'done':
      return t('Claude finished its turn. Review the result or send the next prompt.');
    case 'error':
      return t('The turn ended with an error. Open the session to see what happened.');
    default:
      return t('The session was closed.');
  }
}

/** Ferramentas que bloqueiam esperando o usuário (pergunta, aprovação de plano). */
export const WAITING_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

/**
 * "needs" é gravado pelo hook como código (o hook não sabe o idioma da interface):
 * tool:<ferramenta>, perm:<ferramenta>, ou o texto da notificação do próprio Claude.
 */
export function needsLabel(needs: string | undefined): string | undefined {
  if (!needs) return undefined;
  if (needs === 'tool:AskUserQuestion') return t('a question for you');
  if (needs === 'tool:ExitPlanMode') return t('a plan waiting for approval');
  if (needs.startsWith('perm:')) return t('permission: {0}', needs.slice(5));
  return needs;
}

/** Notificações que significam "o Claude parou esperando o usuário". */
const NEEDS_INPUT_NOTIFICATIONS = new Set([
  'permission_prompt',
  'elicitation_dialog',
  'elicitation_url_dialog',
  'agent_needs_input',
]);

function trunc(s: unknown, n: number): string | undefined {
  if (typeof s !== 'string' || !s) return undefined;
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/** Máquina de estados: evento de hook → novo estado da sessão. */
export function applyEvent(cur: SessionState | undefined, input: any, now: number): SessionState | undefined {
  const sessionId: string | undefined = input?.session_id;
  if (!sessionId) return undefined;
  const event: string = input.hook_event_name;
  const next: SessionState = {
    ...(cur ?? { sessionId, state: 'idle', startedAt: now }),
    sessionId,
    cwd: input.cwd ?? cur?.cwd,
    transcriptPath: input.transcript_path ?? cur?.transcriptPath,
    updatedAt: now,
    lastEvent: event,
  };
  if (input.session_title) next.title = trunc(input.session_title, 120);

  switch (event) {
    case 'SessionStart':
      if (!cur || cur.state === 'ended') next.state = 'idle';
      break;
    case 'UserPromptSubmit':
      next.state = 'working';
      next.lastPrompt = trunc(input.prompt, 200) ?? next.lastPrompt;
      next.firstPrompt ??= trunc(input.prompt, 90);
      next.needs = undefined;
      next.error = undefined;
      break;
    case 'PostToolUse':
    case 'PostToolUseFailure':
      if (next.state !== 'ended') next.state = 'working';
      next.needs = undefined;
      break;
    case 'PreToolUse':
      if (WAITING_TOOLS.has(input.tool_name)) {
        next.state = 'needs_input';
        next.needs = `tool:${input.tool_name}`;
      }
      break;
    case 'PermissionRequest':
      next.state = 'needs_input';
      next.needs = `perm:${input.tool_name ?? 'tool'}`;
      break;
    case 'Notification':
      if (NEEDS_INPUT_NOTIFICATIONS.has(input.notification_type)) {
        next.state = 'needs_input';
        next.needs = trunc(input.message, 160) ?? input.notification_type;
      }
      break;
    case 'Stop':
      next.state = 'done';
      next.needs = undefined;
      next.lastMessage = trunc(input.last_assistant_message, 400) ?? next.lastMessage;
      break;
    case 'StopFailure':
      next.state = 'error';
      next.error = trunc(input.error ?? input.message ?? input.reason, 300) ?? 'failure';
      break;
    case 'SessionEnd':
      next.state = 'ended';
      next.endReason = input.reason;
      break;
    default:
      break;
  }
  return next;
}

export function sessionFile(id: string): string {
  return path.join(SESSIONS_DIR, `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
}

/** Sessões sem nenhum evento há mais que isso são apagadas. */
const PRUNE_AFTER = 7 * 24 * 60 * 60 * 1000;

/** Ordem de atenção: o que precisa de você primeiro. */
export const STATE_PRIORITY: SessionStateName[] = ['needs_input', 'error', 'done', 'working', 'idle', 'ended'];

/**
 * Lê todas as sessões. Uma sessão cujo processo do Claude morreu aparece como encerrada
 * (só em memória), cobrindo janelas fechadas à força ou crashes sem SessionEnd.
 */
export function listSessions(): SessionState[] {
  if (!fs.existsSync(SESSIONS_DIR)) return [];
  const res: SessionState[] = [];
  for (const f of fs.readdirSync(SESSIONS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const file = path.join(SESSIONS_DIR, f);
    const s = readJson<SessionState>(file);
    if (!s?.sessionId) continue;
    // sem isso a pasta cresce para sempre e cada atualização lê milhares de arquivos
    if (Date.now() - s.updatedAt > PRUNE_AFTER) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (s.state !== 'ended' && s.pid && !pidAlive(s.pid)) {
      s.state = 'ended';
      s.endReason ??= 'process-exited';
    }
    res.push(s);
  }
  return res.sort(
    (a, b) => STATE_PRIORITY.indexOf(a.state) - STATE_PRIORITY.indexOf(b.state) || b.updatedAt - a.updatedAt,
  );
}

/** Esconde sessões encerradas há mais de 1h e paradas há mais de 24h. */
export function isRelevant(s: SessionState, now = Date.now()): boolean {
  const age = now - s.updatedAt;
  if (s.state === 'ended') return age < 60 * 60 * 1000;
  return age < 24 * 60 * 60 * 1000;
}

export function sessionLabel(s: SessionState): string {
  return s.title ?? s.firstPrompt ?? s.lastPrompt ?? t('(no prompt yet)');
}

export function timeAgo(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}
