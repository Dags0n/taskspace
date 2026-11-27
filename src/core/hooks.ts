import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BIN_DIR } from './paths';

export const CLAUDE_SETTINGS = process.env.TASKSPACE_CLAUDE_SETTINGS ?? path.join(os.homedir(), '.claude', 'settings.json');

/** Marca no comando: identifica os hooks do Taskspace em qualquer caminho. */
const MARKER = '--taskspace-hook';

/** Com TASKSPACE_HOME de teste, instalar hooks no settings real apontaria o Claude para a pasta de teste. */
function assertNotTestHome(): void {
  if (process.env.TASKSPACE_HOME && !process.env.TASKSPACE_CLAUDE_SETTINGS) {
    throw new Error('TASKSPACE_HOME foi alterado (modo de teste): defina TASKSPACE_CLAUDE_SETTINGS para não mexer no ~/.claude/settings.json real.');
  }
}
export const DEPLOYED_HOOK = path.join(BIN_DIR, 'hook.js');

/** Eventos só observados: rodam em background (async) para não atrasar o Claude. */
const STATUS_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Stop',
  'StopFailure',
  'SessionEnd',
  'CwdChanged',
];
const MATCHER_EVENTS = new Set(['PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PreToolUse']);

/** PreToolUse síncrono só para ferramentas que escrevem: bloqueia edição em repos de contexto. */
const GUARD_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit|EnterWorktree';

/** Ferramentas que esperam o usuário: só marcam o estado "precisa de você" (async). */
const WAITING_MATCHER = 'AskUserQuestion|ExitPlanMode';

/**
 * Comando que roda o hook. Prefere um node em caminho estável (o execPath do Homebrew aponta para a
 * pasta da versão, que muda a cada upgrade); depois o node do PATH (nvm, asdf, volta...); por último o
 * próprio binário do VS Code/Electron em modo node.
 */
function interpreter(): string {
  for (const c of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) if (fs.existsSync(c)) return `"${c}"`;
  try {
    const p = execFileSync('/usr/bin/which', ['node'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (p) return `"${p}"`;
  } catch {
    /* sem node no PATH */
  }
  return process.versions.electron ? `ELECTRON_RUN_AS_NODE=1 "${process.execPath}"` : `"${process.execPath}"`;
}

/** O interpretador de um comando já instalado ainda existe? (ex.: node desinstalado) */
function interpreterExists(command: string): boolean {
  const m = command.match(/^(?:ELECTRON_RUN_AS_NODE=1 )?"([^"]+)"/);
  return !m || fs.existsSync(m[1]);
}

/** Identidade do hook sem o interpretador: CLI e extensão podem achar nodes diferentes e ambos servem. */
function hookKey(h: any): any {
  const m = typeof h?.command === 'string' ? h.command.match(/"([^"]*hook\.js)"/) : null;
  return { ...h, command: m ? `${m[1]} ${MARKER}` : h?.command };
}

export function hookCommand(): string {
  return `${interpreter()} "${DEPLOYED_HOOK}" ${MARKER}`;
}

/** Copia o hook para o caminho estável (~/.taskspace/bin/hook.js) se mudou. */
export function deployHook(srcHookJs: string): void {
  const src = fs.readFileSync(srcHookJs);
  if (fs.existsSync(DEPLOYED_HOOK) && Buffer.compare(fs.readFileSync(DEPLOYED_HOOK), src) === 0) return;
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmp = `${DEPLOYED_HOOK}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, src);
  fs.renameSync(tmp, DEPLOYED_HOOK);
}

function isOurs(h: any): boolean {
  if (typeof h?.command !== 'string') return false;
  return h.command.includes(MARKER) || /taskspace[\\/](dist|bin)[\\/]hook\.js/.test(h.command);
}

function readSettings(): any {
  if (!fs.existsSync(CLAUDE_SETTINGS)) return {};
  const text = fs.readFileSync(CLAUDE_SETTINGS, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${CLAUDE_SETTINGS} não é um JSON válido; não vou mexer nele.`);
  }
}

function stripOurs(settings: any): void {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return;
  for (const ev of Object.keys(hooks)) {
    const groups = Array.isArray(hooks[ev]) ? hooks[ev] : [];
    const kept = groups
      .map((g: any) => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => !isOurs(h)) }))
      .filter((g: any) => g.hooks.length);
    if (kept.length) hooks[ev] = kept;
    else delete hooks[ev];
  }
  if (!Object.keys(hooks).length) delete settings.hooks;
}

/** Os grupos de hook que o Taskspace instala, por evento. */
function ourGroups(): Record<string, any[]> {
  const command = hookCommand();
  const groups: Record<string, any[]> = {};
  for (const ev of STATUS_EVENTS) {
    const g: any = { hooks: [{ type: 'command', command, async: true, timeout: 10 }] };
    if (MATCHER_EVENTS.has(ev)) g.matcher = '*';
    groups[ev] = [g];
  }
  groups.PreToolUse = [
    { matcher: WAITING_MATCHER, hooks: [{ type: 'command', command, async: true, timeout: 10 }] },
    { matcher: GUARD_MATCHER, hooks: [{ type: 'command', command, timeout: 5 }] },
  ];
  return groups;
}

function write(settings: any): void {
  fs.mkdirSync(path.dirname(CLAUDE_SETTINGS), { recursive: true });
  const tmp = `${CLAUDE_SETTINGS}.taskspace.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmp, CLAUDE_SETTINGS);
}

/** No máximo um backup por dia, para não acumular arquivos. */
function backup(): string | undefined {
  if (!fs.existsSync(CLAUDE_SETTINGS)) return undefined;
  const file = `${CLAUDE_SETTINGS}.taskspace-backup-${new Date().toISOString().slice(0, 10)}`;
  if (!fs.existsSync(file)) fs.copyFileSync(CLAUDE_SETTINGS, file);
  return file;
}

export function installHooks(srcHookJs: string): { backup?: string } {
  assertNotTestHome();
  deployHook(srcHookJs);
  const settings = readSettings();
  const bk = backup();
  stripOurs(settings);
  settings.hooks ??= {};
  for (const [ev, groups] of Object.entries(ourGroups())) (settings.hooks[ev] ??= []).push(...groups);
  write(settings);
  return { backup: bk };
}

export function uninstallHooks(): void {
  assertNotTestHome();
  const settings = readSettings();
  stripOurs(settings);
  write(settings);
}

export type HooksStatus = 'missing' | 'stale' | 'ok';

/** 'stale' = instalados, mas diferentes do que esta versão instalaria (caminho antigo, eventos novos...). */
export function hooksStatus(): HooksStatus {
  const hooks = readSettings().hooks ?? {};
  const installed: string[] = [];
  for (const [ev, groups] of Object.entries<any>(hooks)) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of g.hooks ?? []) {
        if (!isOurs(h)) continue;
        if (!interpreterExists(h.command)) return 'stale';
        installed.push(JSON.stringify([ev, g.matcher ?? null, hookKey(h)]));
      }
    }
  }
  if (!installed.length) return 'missing';
  const expected: string[] = [];
  for (const [ev, groups] of Object.entries(ourGroups())) {
    for (const g of groups) for (const h of g.hooks) expected.push(JSON.stringify([ev, g.matcher ?? null, hookKey(h)]));
  }
  const same = installed.length === expected.length && expected.every((e) => installed.includes(e));
  return same ? 'ok' : 'stale';
}
