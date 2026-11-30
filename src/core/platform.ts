/** Diferenças entre macOS, Linux e Windows num lugar só. */
import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';

/** Sem isso, no Windows cada processo filho (git, gh...) abre uma janela de console. */
export const HIDE = { windowsHide: true } as const;

/** Caminho com "/" (o git sempre usa "/"; padrões do info/exclude também). */
export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** Procura um executável no PATH (no Windows, também com as extensões do PATHEXT). */
export function findOnPath(name: string): string | undefined {
  const exts = IS_WIN ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').map((e) => e.toLowerCase())] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* não existe */
      }
    }
  }
  return undefined;
}

function cpOptions(): fs.CopySyncOptions {
  return {
    recursive: true,
    force: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
    // tenta clone copy-on-write; se o sistema de arquivos não suportar, copia normalmente
    mode: fs.constants.COPYFILE_FICLONE,
  };
}

function cpNative(args: string[]): void {
  execFileSync('cp', args, { stdio: ['ignore', 'ignore', 'pipe'], ...HIDE });
}

/**
 * Copia arquivo ou pasta, preferindo clone copy-on-write (instantâneo e sem ocupar espaço):
 * APFS no macOS (`cp -c`), Btrfs/XFS no Linux (`cp --reflink`). No resto, cópia normal.
 * Pastas são copiadas pelo conteúdo, funcionando igual se o destino já existir.
 */
export function copyTree(src: string, dst: string, isDir: boolean): 'clone' | 'copy' {
  fs.mkdirSync(isDir ? dst : path.dirname(dst), { recursive: true });
  const from = isDir ? `${src.replace(/[\\/]+$/, '')}/.` : src;
  if (IS_MAC) {
    try {
      cpNative(['-c', '-R', '-p', from, dst]);
      return 'clone';
    } catch {
      /* sem APFS: cai na cópia normal */
    }
  } else if (!IS_WIN) {
    try {
      cpNative(['-a', '--reflink=always', from, dst]);
      return 'clone';
    } catch {
      /* sem reflink (ext4...): cai na cópia normal */
    }
  }
  fs.cpSync(src, dst, cpOptions());
  return 'copy';
}

export interface OsNotification {
  title: string;
  subtitle?: string;
  body: string;
  /** link aberto ao clicar (macOS, com o app de notificações) */
  link?: string;
}

const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const NOTIFIER_EXE = path.join('Contents', 'MacOS', 'taskspace-notifier');

function sameFile(a: string, b: string): boolean {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/**
 * Copia o app de notificações do macOS (dist/notifier/Taskspace.app, ver notifier/main.swift) para uma
 * pasta fixa: a pasta da extensão muda a cada versão, e o macOS guarda a permissão de notificar por app.
 * Só copia se mudou. Retorna o caminho do app, ou undefined se não houver (fora do macOS, ou pacote sem ele).
 */
export function installMacNotifier(extensionPath: string, binDir: string): string | undefined {
  if (!IS_MAC) return undefined;
  const src = path.join(extensionPath, 'dist', 'notifier', 'Taskspace.app');
  if (!fs.existsSync(path.join(src, NOTIFIER_EXE))) return undefined;
  const dst = path.join(binDir, 'Taskspace.app');
  try {
    const plist = path.join('Contents', 'Info.plist');
    if (!sameFile(path.join(src, NOTIFIER_EXE), path.join(dst, NOTIFIER_EXE)) || !sameFile(path.join(src, plist), path.join(dst, plist))) {
      fs.rmSync(dst, { recursive: true, force: true });
      fs.cpSync(src, dst, { recursive: true });
      fs.chmodSync(path.join(dst, NOTIFIER_EXE), 0o755); // o .vsix (zip) não guarda a permissão de execução
      execFile(LSREGISTER, ['-f', dst], HIDE, () => {});
    }
    return dst;
  } catch {
    return undefined;
  }
}

function macScriptNotify(n: OsNotification): void {
  // sai em nome do Script Editor: clicar abre o Script Editor (por isso o app de notificações, quando há)
  const script = [
    'on run argv',
    'display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv) sound name "Glass"',
    'end run',
  ];
  execFile('osascript', [...script.flatMap((l) => ['-e', l]), n.title, n.subtitle ?? '', n.body], HIDE, () => {});
}

/**
 * Aviso do sistema operacional (melhor esforço: se a ferramenta não existir, não faz nada).
 * No macOS, com `macApp` (installMacNotifier), o clique abre `link`; sem ele, ou se o app não abrir
 * (macOS anterior ao 13), avisa pelo AppleScript.
 */
export function systemNotify(n: OsNotification, macApp?: string): void {
  const done = () => {};
  if (IS_MAC) {
    if (!macApp) return macScriptNotify(n);
    // -n: uma instância nova por aviso (numa já aberta os argumentos não chegam); -g: sem roubar o foco
    execFile('open', ['-n', '-g', '-a', macApp, '--args', n.title, n.subtitle ?? '', n.body, n.link ?? ''], HIDE, (err) => {
      if (err) macScriptNotify(n);
    });
    return;
  }
  const title = n.title;
  const message = n.subtitle ? `${n.subtitle}\n${n.body}` : n.body;
  if (IS_WIN) {
    const esc = (s: string) => s.replace(/'/g, "''");
    const ps = [
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
      '$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
      `$x.GetElementsByTagName('text')[0].AppendChild($x.CreateTextNode('${esc(title)}')) > $null`,
      `$x.GetElementsByTagName('text')[1].AppendChild($x.CreateTextNode('${esc(message)}')) > $null`,
      "$id = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
      '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show([Windows.UI.Notifications.ToastNotification]::new($x))',
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], HIDE, done);
  } else if (findOnPath('notify-send')) {
    execFile('notify-send', ['--app-name=Taskspace', title, message], HIDE, done);
  }
}
