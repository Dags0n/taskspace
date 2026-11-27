import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Pasta global do Taskspace (status das sessões, índice de tasks, log dos hooks). */
export const TASKSPACE_HOME = process.env.TASKSPACE_HOME ?? path.join(os.homedir(), '.taskspace');
export const SESSIONS_DIR = path.join(TASKSPACE_HOME, 'sessions');
export const TASKS_INDEX_DIR = path.join(TASKSPACE_HOME, 'tasks');
export const HOOK_LOG = path.join(TASKSPACE_HOME, 'hook-events.jsonl');
/** Se este arquivo existir, o hook grava o log de depuração em HOOK_LOG. */
export const DEBUG_FLAG = path.join(TASKSPACE_HOME, 'debug');
/** Caminho estável do hook (os hooks do Claude apontam para cá, não para a pasta da extensão, que muda a cada versão). */
export const BIN_DIR = path.join(TASKSPACE_HOME, 'bin');
export const WINDOWS_DIR = path.join(TASKSPACE_HOME, 'windows');
export const REQUESTS_DIR = path.join(TASKSPACE_HOME, 'requests');
/** Avisos de processos sem janela (ex.: remoção iniciada pela própria janela da task, que fechou). */
export const NOTICES_DIR = path.join(TASKSPACE_HOME, 'notices');

export function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/** Pasta dentro de cada task com os metadados dela. */
export const TASK_META_DIR = '.taskspace';
export const TASK_FILE = 'task.json';

export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * realpath que funciona para caminhos que ainda não existem (ex.: um Write criando arquivo novo):
 * resolve o maior ancestral existente e anexa o resto.
 */
export function realpathSafe(p: string): string {
  const abs = path.resolve(p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** JSON com comentários e vírgulas finais (formato dos arquivos .code-workspace). */
export function parseJsonc(text: string): any {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') {
        out += n ?? '';
        i++;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}
