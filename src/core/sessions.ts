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
  /**
   * Só em memória (listSessions): o turno acabou sem o Claude avisar, e o estado foi deduzido.
   * interrupted: o transcript termina com a interrupção do usuário; stale: "trabalhando" sem eventos há muito tempo.
   */
  inferred?: 'interrupted' | 'stale';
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

/** Rótulo de uma sessão: como stateLabel, mas diz quando o estado foi deduzido. */
export function sessionStateLabel(s: SessionState): string {
  if (s.inferred === 'interrupted') return t('interrupted');
  if (s.inferred === 'stale') return t('no activity');
  return stateLabel(s.state);
}

/** Tooltip de uma sessão: como stateHint, mas explica um estado deduzido. */
export function sessionHint(s: SessionState, now = Date.now()): string {
  if (s.inferred === 'interrupted') return t('You interrupted the last turn. Claude is waiting for your next prompt.');
  if (s.inferred === 'stale') {
    return t('No activity for {0}: the turn probably ended without notice. If Claude is still working, this updates on its next step.', timeAgo(s.updatedAt, now));
  }
  return stateHint(s.state);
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
      } else if (cur) {
        // aviso que não muda nada (ex.: idle_prompt depois de uma interrupção) não é atividade: sem isso,
        // a sessão interrompida voltaria a parecer "trabalhando" por alguns segundos, com aviso e tudo
        next.updatedAt = cur.updatedAt;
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

/** Até aqui sem eventos, "trabalhando" é confiável; depois disso vale conferir o transcript. */
const CHECK_TRANSCRIPT_AFTER = 20 * 1000;
/** "Trabalhando" sem nenhum evento por mais que isso: o turno quase certamente acabou sem aviso. */
const STALE_WORKING_AFTER = 30 * 60 * 1000;
const TAIL_BYTES = 256 * 1024;
const INTERRUPT_MARK = '[Request interrupted by user';

const tailCache = new Map<string, { size: number; mtimeMs: number; interrupted: boolean }>();

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('\n');
}

/**
 * true se a última mensagem do transcript é a interrupção do usuário (Esc). O Claude Code não dispara
 * Stop quando o usuário interrompe: sem isso, a sessão ficaria "trabalhando" até o próximo prompt.
 * Lê só o fim do arquivo e guarda o resultado enquanto o arquivo não muda.
 */
export function endsWithInterrupt(transcript: string | undefined): boolean {
  if (!transcript) return false;
  let st: fs.Stats;
  try {
    st = fs.statSync(transcript);
  } catch {
    return false;
  }
  const hit = tailCache.get(transcript);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.interrupted;
  let interrupted = false;
  try {
    const len = Math.min(st.size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(transcript, 'r');
    try {
      fs.readSync(fd, buf, 0, len, st.size - len);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString('utf8').split('\n');
    if (len < st.size) lines.shift(); // começa no meio de uma linha
    for (let i = lines.length - 1; i >= 0; i--) {
      let e: any;
      try {
        e = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      // só mensagens da conversa principal contam (anexos, snapshots, subagentes e metadados não)
      if ((e?.type !== 'user' && e?.type !== 'assistant') || e.isSidechain || e.isMeta) continue;
      interrupted = e.type === 'user' && messageText(e.message?.content).includes(INTERRUPT_MARK);
      break;
    }
  } catch {
    return false; // ilegível agora (ex.: arquivo em uso no Windows): fica como está e tenta de novo depois
  }
  tailCache.set(transcript, { size: st.size, mtimeMs: st.mtimeMs, interrupted });
  return interrupted;
}

/** Corrige em memória um "trabalhando"/"precisa de você" de um turno que acabou sem o Claude avisar. */
function inferState(s: SessionState, now: number): void {
  if (s.state !== 'working' && s.state !== 'needs_input') return;
  const quiet = now - s.updatedAt;
  if (quiet > CHECK_TRANSCRIPT_AFTER && endsWithInterrupt(s.transcriptPath)) {
    s.state = 'idle';
    s.inferred = 'interrupted';
    s.needs = undefined;
  } else if (s.state === 'working' && quiet > STALE_WORKING_AFTER) {
    // Esperar você (permissão, pergunta) por horas é normal; trabalhar sem nenhum evento por 30 min, não.
    // Só muda o que o painel mostra: um único comando longo também passa 30 min sem eventos, então o
    // sync continua pulando o repo (busyRepos) e quem decide é você ("Atualizar pulados…").
    s.state = 'idle';
    s.inferred = 'stale';
  }
}

/** Ordem de atenção: o que precisa de você primeiro. */
export const STATE_PRIORITY: SessionStateName[] = ['needs_input', 'error', 'done', 'working', 'idle', 'ended'];

/**
 * Lê todas as sessões. Uma sessão cujo processo do Claude morreu aparece como encerrada
 * (só em memória), cobrindo janelas fechadas à força ou crashes sem SessionEnd. Um turno
 * interrompido ou parado há muito tempo deixa de aparecer como "trabalhando" (inferState).
 */
export function listSessions(): SessionState[] {
  if (!fs.existsSync(SESSIONS_DIR)) return [];
  const now = Date.now();
  const res: SessionState[] = [];
  for (const f of fs.readdirSync(SESSIONS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const file = path.join(SESSIONS_DIR, f);
    const s = readJson<SessionState>(file);
    if (!s?.sessionId) continue;
    // sem isso a pasta cresce para sempre e cada atualização lê milhares de arquivos
    if (now - s.updatedAt > PRUNE_AFTER) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (s.state !== 'ended' && s.pid && !pidAlive(s.pid)) {
      s.state = 'ended';
      s.endReason ??= 'process-exited';
    }
    inferState(s, now);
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
