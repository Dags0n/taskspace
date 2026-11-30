// Monta dist/notifier/Taskspace.app, o app de notificações do macOS (ver notifier/main.swift).
// Binário universal (Apple Silicon e Intel) com assinatura ad hoc, sem conta de desenvolvedor.
// Fora do macOS não faz nada: a extensão continua funcionando e usa o aviso antigo no Mac.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'dist', 'notifier', 'Taskspace.app');
const required = process.argv.includes('--required');

if (process.platform !== 'darwin') {
  const msg = 'notifier: macOS only; skipped (the extension falls back to osascript notifications on macOS)';
  if (required) throw new Error(msg);
  console.warn(msg);
  process.exit(0);
}

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] });
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
const tmp = fs.mkdtempSync(path.join(ROOT, 'dist', '.notifier-'));
try {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(OUT, 'Contents', 'Resources'), { recursive: true });

  const src = path.join(ROOT, 'notifier', 'main.swift');
  const slices = ['arm64', 'x86_64'].map((arch) => {
    const out = path.join(tmp, arch);
    run('xcrun', ['swiftc', '-O', '-target', `${arch}-apple-macos13`, '-o', out, src]);
    return out;
  });
  const exe = path.join(OUT, 'Contents', 'MacOS', 'taskspace-notifier');
  run('lipo', ['-create', '-output', exe, ...slices]);
  fs.chmodSync(exe, 0o755);

  const plist = fs.readFileSync(path.join(ROOT, 'notifier', 'Info.plist'), 'utf8').replaceAll('__VERSION__', version);
  fs.writeFileSync(path.join(OUT, 'Contents', 'Info.plist'), plist);
  run('sips', ['-s', 'format', 'icns', path.join(ROOT, 'resources', 'icon.png'), '--out', path.join(OUT, 'Contents', 'Resources', 'icon.icns')]);
  run('codesign', ['--force', '--sign', '-', OUT]);
  run('codesign', ['--verify', '--strict', OUT]);
  console.log(`notifier: ${path.relative(ROOT, OUT)} (${version})`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
