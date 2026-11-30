/**
 * Coordenação entre janelas do VS Code (cada uma tem seu próprio extension host):
 * - registro de janelas abertas: qual workspace cada uma tem aberto, se está em foco;
 * - pedidos para outra janela: focar uma sessão do Claude, fechar a janela.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NOTICES_DIR, REQUESTS_DIR, WINDOWS_DIR, isInside, pidAlive, readJson, realpathSafe, writeJsonAtomic } from './paths';

export interface WindowInfo {
  id: string;
  /** pid do extension host: morre quando a janela fecha */
  pid: number;
  workspaceFile?: string;
  /** nome para mostrar: o do workspace, o da pasta, ou o da pasta comum às pastas abertas */
  name?: string;
  /** pastas abertas na janela */
  folders?: string[];
  focused: boolean;
  ts: number;
}

export function registerWindow(info: WindowInfo): void {
  writeJsonAtomic(path.join(WINDOWS_DIR, `${info.id}.json`), info);
}

export function unregisterWindow(id: string): void {
  fs.rmSync(path.join(WINDOWS_DIR, `${id}.json`), { force: true });
}

/** Janelas vivas; limpa registros de janelas que já fecharam. */
export function listWindows(): WindowInfo[] {
  if (!fs.existsSync(WINDOWS_DIR)) return [];
  const res: WindowInfo[] = [];
  for (const f of fs.readdirSync(WINDOWS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const file = path.join(WINDOWS_DIR, f);
    const w = readJson<WindowInfo>(file);
    if (w && pidAlive(w.pid)) res.push(w);
    else fs.rmSync(file, { force: true });
  }
  return res;
}

export function windowForWorkspace(workspaceFile: string): WindowInfo | undefined {
  const target = realpathSafe(workspaceFile);
  return listWindows().find((w) => w.workspaceFile && realpathSafe(w.workspaceFile) === target);
}

/** A janela com a pasta mais específica que contém `cwd` (onde uma sessão do Claude está rodando). */
export function ownerWindow(cwd: string, windows: WindowInfo[]): { window: WindowInfo; folder: string } | undefined {
  const target = realpathSafe(cwd);
  let best: { window: WindowInfo; folder: string; depth: number } | undefined;
  for (const w of windows) {
    for (const f of w.folders ?? []) {
      const folder = realpathSafe(f);
      if (!isInside(target, folder)) continue;
      if (!best || folder.length > best.depth) best = { window: w, folder, depth: folder.length };
    }
  }
  return best && { window: best.window, folder: best.folder };
}

export type RequestType = 'focus-session' | 'close-window';

/** Pedido para uma janela: pelo workspace dela (janelas de task) ou pelo id (qualquer janela). */
export interface WindowRequest {
  id: string;
  type: RequestType;
  workspaceFile?: string;
  windowId?: string;
  sessionId?: string;
  ts: number;
}

const REQUEST_TTL = 20_000;

export function sendRequest(req: Omit<WindowRequest, 'id' | 'ts'>): void {
  const id = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeJsonAtomic(path.join(REQUESTS_DIR, `${id}.json`), { ...req, id, ts: Date.now() });
}

/** Retira (e apaga) os pedidos endereçados a esta janela (pelo id ou pelo workspace); descarta pedidos velhos. */
export function takeRequests(workspaceFile: string | undefined, windowId?: string): WindowRequest[] {
  if (!fs.existsSync(REQUESTS_DIR)) return [];
  const mine: WindowRequest[] = [];
  const target = workspaceFile && realpathSafe(workspaceFile);
  for (const f of fs.readdirSync(REQUESTS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const file = path.join(REQUESTS_DIR, f);
    const r = readJson<WindowRequest>(file);
    if (!r || Date.now() - r.ts > REQUEST_TTL) {
      fs.rmSync(file, { force: true });
      continue;
    }
    const forMe = (windowId && r.windowId === windowId) || (target && r.workspaceFile && realpathSafe(r.workspaceFile) === target);
    if (forMe) {
      fs.rmSync(file, { force: true });
      mine.push(r);
    }
  }
  return mine;
}

export interface Notice {
  id: string;
  level: 'info' | 'warning' | 'error';
  message: string;
  ts: number;
}

export function sendNotice(level: Notice['level'], message: string): void {
  const id = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeJsonAtomic(path.join(NOTICES_DIR, `${id}.json`), { id, level, message, ts: Date.now() });
}

/** Pega os avisos pendentes. O rename garante que só uma janela mostra cada aviso. */
export function claimNotices(): Notice[] {
  if (!fs.existsSync(NOTICES_DIR)) return [];
  const out: Notice[] = [];
  for (const f of fs.readdirSync(NOTICES_DIR)) {
    if (!f.endsWith('.json')) continue;
    const file = path.join(NOTICES_DIR, f);
    const claimed = `${file}.${process.pid}.claimed`;
    try {
      fs.renameSync(file, claimed);
    } catch {
      continue; // outra janela pegou
    }
    const n = readJson<Notice>(claimed);
    fs.rmSync(claimed, { force: true });
    if (n && Date.now() - n.ts < 24 * 60 * 60 * 1000) out.push(n);
  }
  return out;
}
