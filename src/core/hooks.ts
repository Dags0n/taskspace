import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { t } from './i18n';
import { BIN_DIR } from './paths';
import { IS_WIN, findOnPath } from './platform';

export const CLAUDE_SETTINGS = process.env.TASKSPACE_CLAUDE_SETTINGS ?? path.join(os.homedir(), '.claude', 'settings.json');
export const DEPLOYED_HOOK = path.join(BIN_DIR, 'hook.js');
/** Lançador para macOS/Linux sem node instalado: roda o hook com o runtime do próprio VS Code. */
const LAUNCHER = path.join(BIN_DIR, 'run-hook.sh');

/** Marca no comando: identifica os hooks do Taskspace em qualquer caminho e formato. */
const MARKER = '--taskspace-hook';

/** Com TASKSPACE_HOME de teste, instalar hooks no settings real apontaria o Claude para a pasta de teste. */
function assertNotTestHome(): void {
  if (process.env.TASKSPACE_HOME && !process.env.TASKSPACE_CLAUDE_SETTINGS) {
    throw new Error(t('TASKSPACE_HOME was changed (test mode): set TASKSPACE_CLAUDE_SETTINGS so the real ~/.claude/settings.json is not touched.'));
  }
}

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

/** Um node de verdade: caminhos estáveis primeiro (o execPath do Homebrew muda a cada upgrade), depois o PATH. */
export function findNode(): string | undefined {
  const fixed = IS_WIN
    ? [
        path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe'),
        process.env.NVM_SYMLINK ? path.join(process.env.NVM_SYMLINK, 'node.exe') : '',
      ]
    : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  for (const c of fixed) if (c && fs.existsSync(c)) return c;
  const onPath = findOnPath('node');
  // dentro do VS Code o PATH pode levar ao próprio Electron, que sem ELECTRON_RUN_AS_NODE abre uma janela
  if (onPath && !/code helper|electron/i.test(onPath)) return onPath;
  return undefined;
}

function writeLauncher(): string {
  const body = [
    '#!/bin/sh',
    '# Gerado pelo Taskspace: roda o hook com o runtime do VS Code (não há node instalado).',
    `ELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "${DEPLOYED_HOOK}" "$@"`,
    '',
  ].join('\n');
  fs.mkdirSync(BIN_DIR, { recursive: true });
  if (!fs.existsSync(LAUNCHER) || fs.readFileSync(LAUNCHER, 'utf8') !== body) fs.writeFileSync(LAUNCHER, body);
  fs.chmodSync(LAUNCHER, 0o755);
  return LAUNCHER;
}

interface HookSpec {
  ev: string;
  matcher?: string;
  async: boolean;
  timeout: number;
}

function specs(): HookSpec[] {
  return [
    ...STATUS_EVENTS.map((ev) => ({ ev, matcher: MATCHER_EVENTS.has(ev) ? '*' : undefined, async: true, timeout: 10 })),
    { ev: 'PreToolUse', matcher: WAITING_MATCHER, async: true, timeout: 10 },
    { ev: 'PreToolUse', matcher: GUARD_MATCHER, async: false, timeout: 5 },
  ];
}

/**
 * Como o Claude Code chama o hook:
 * - Windows: forma "exec" (command + args, sem shell), porque o shell pode ser PowerShell ou Git Bash;
 * - macOS/Linux: comando de shell, que funciona também em versões antigas do Claude Code (sem "args").
 */
function handler(spec: HookSpec): any {
  const extra = spec.async ? { async: true, timeout: spec.timeout } : { timeout: spec.timeout };
  const node = findNode();
  if (IS_WIN) {
    if (!node) throw new Error(t('Node.js was not found. Install it (nodejs.org) to enable session status and the edit guard.'));
    return { type: 'command', command: node, args: [DEPLOYED_HOOK, MARKER], ...extra };
  }
  const command = node ? `"${node}" "${DEPLOYED_HOOK}" ${MARKER}` : `"${writeLauncher()}" ${MARKER}`;
  return { type: 'command', command, ...extra };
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

function commandText(h: any): string {
  return [h?.command, ...(Array.isArray(h?.args) ? h.args : [])].filter((x) => typeof x === 'string').join(' ');
}

function isOurs(h: any): boolean {
  const text = commandText(h);
  return text.includes(MARKER) || /taskspace[\\/](dist|bin)[\\/]hook\.js/.test(text);
}

/** O executável do hook instalado ainda existe? (ex.: node desinstalado) */
function launcherExists(h: any): boolean {
  if (Array.isArray(h.args)) return fs.existsSync(h.command);
  const m = String(h.command).match(/^(?:ELECTRON_RUN_AS_NODE=1 )?"([^"]+)"/);
  return !m || fs.existsSync(m[1]);
}

/** Aponta para o hook implantado (e não para um caminho antigo, como a pasta da extensão)? */
function targetsDeployed(h: any): boolean {
  const text = commandText(h);
  return text.includes(DEPLOYED_HOOK) || text.includes(LAUNCHER);
}

function readSettings(): any {
  if (!fs.existsSync(CLAUDE_SETTINGS)) return {};
  const text = fs.readFileSync(CLAUDE_SETTINGS, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(t('{0} is not valid JSON; leaving it untouched.', CLAUDE_SETTINGS));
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
  // monta tudo antes de tocar no arquivo: se faltar o node (Windows), nada é alterado
  const groups = specs().map((s) => ({ s, group: { ...(s.matcher ? { matcher: s.matcher } : {}), hooks: [handler(s)] } }));
  const settings = readSettings();
  const bk = backup();
  stripOurs(settings);
  settings.hooks ??= {};
  for (const { s, group } of groups) (settings.hooks[s.ev] ??= []).push(group);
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

/**
 * 'stale' = instalados, mas diferentes do que esta versão instalaria (caminho antigo, eventos novos,
 * executável que sumiu). O interpretador em si não entra na comparação: CLI e extensão podem achar
 * nodes diferentes e ambos servem.
 */
export function hooksStatus(): HooksStatus {
  const hooks = readSettings().hooks ?? {};
  const installed: string[] = [];
  for (const [ev, groups] of Object.entries<any>(hooks)) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of g.hooks ?? []) {
        if (!isOurs(h)) continue;
        if (!launcherExists(h) || !targetsDeployed(h)) return 'stale';
        installed.push(JSON.stringify([ev, g.matcher ?? null, !!h.async, h.timeout ?? null]));
      }
    }
  }
  if (!installed.length) return 'missing';
  const expected = specs().map((s) => JSON.stringify([s.ev, s.matcher ?? null, s.async, s.timeout]));
  const same = installed.length === expected.length && expected.every((e) => installed.includes(e));
  return same ? 'ok' : 'stale';
}
