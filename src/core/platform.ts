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

/** Aviso do sistema operacional (melhor esforço: se a ferramenta não existir, não faz nada). */
export function systemNotify(title: string, message: string): void {
  const done = () => {};
  if (IS_MAC) {
    const script = `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)} sound name "Glass"`;
    execFile('osascript', ['-e', script], HIDE, done);
  } else if (IS_WIN) {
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
