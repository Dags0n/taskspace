// Testes de ponta a ponta da CLI e do hook (rodam em Linux, macOS e Windows).
// Cada teste cria repos git de verdade numa pasta temporária; nada fora dela é tocado.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const HOOK = path.join(ROOT, 'dist', 'hook.js');
const FAKE_GH = path.join(ROOT, 'test', 'fake-gh.mjs');

function sandbox() {
  const R = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tsk-')));
  const gitcfg = path.join(R, 'gitconfig');
  fs.writeFileSync(gitcfg, '[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n');
  const env = {
    ...process.env,
    TASKSPACE_HOME: path.join(R, 'home'),
    TASKSPACE_CLAUDE_SETTINGS: path.join(R, 'claude-settings.json'),
    TASKSPACE_GH: FAKE_GH,
    FAKE_GH_STATE: path.join(R, 'prs.json'),
    TASKSPACE_LANG: 'en',
    GIT_CONFIG_GLOBAL: gitcfg,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const run = (cmd, args, o = {}) =>
    execFileSync(cmd, args, {
      env: o.fullEnv ?? { ...env, ...(o.env ?? {}) },
      encoding: 'utf8',
      cwd: o.cwd,
      input: o.input,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  const git = (dir, ...a) => run('git', ['-C', dir, ...a]).trim();
  const cli = (...a) => run(process.execPath, [CLI, ...a]);
  const parse = (out) => JSON.parse(out.split(/\r?\n/).find((l) => l.startsWith('@@RESULT ')).slice(9));
  const cliJson = (...a) => parse(run(process.execPath, [CLI, ...a, '--json']));
  const cliJsonEnv = (extra, ...a) => parse(run(process.execPath, [CLI, ...a, '--json'], { env: extra }));
  const cliErr = (...a) => {
    try {
      run(process.execPath, [CLI, ...a]);
    } catch (e) {
      return `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    assert.fail(`expected failure: taskspace ${a.join(' ')}`);
  };
  const hook = (input, extra = {}) => run(process.execPath, [HOOK], { input: JSON.stringify(input), env: extra });
  const write = (file, content, append = false) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (append) fs.appendFileSync(file, content);
    else fs.writeFileSync(file, content);
  };
  const commit = (dir, msg) => {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', msg);
  };
  const repo = (name, files = { 'f.txt': 'a\nb\nc\n', '.gitignore': 'vendor/\n.env\n', 'CLAUDE.md': '# claude\n' }) => {
    const remote = path.join(R, 'remotes', `${name}.git`);
    fs.mkdirSync(remote, { recursive: true });
    run('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    const dir = path.join(R, 'proj', name);
    fs.mkdirSync(dir, { recursive: true });
    run('git', ['init', '-q', '-b', 'main', dir]);
    for (const [f, c] of Object.entries(files)) write(path.join(dir, f), c);
    commit(dir, 'init');
    git(dir, 'remote', 'add', 'origin', remote);
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    git(dir, 'remote', 'set-head', 'origin', 'main');
    return dir;
  };
  /** commit direto no remoto, como se fosse de outra pessoa */
  const remoteCommit = (name, line) => {
    const p = path.join(R, 'pushers', name);
    if (!fs.existsSync(p)) run('git', ['clone', '-q', path.join(R, 'remotes', `${name}.git`), p]);
    write(path.join(p, 'f.txt'), `${line}\n`, true);
    commit(p, `remote ${line}`);
    git(p, 'push', '-q', 'origin', 'main');
  };
  const sources = (...dirs) => JSON.stringify(dirs.map((d) => ({ id: path.basename(d), path: d })));
  const create = (name, dirs, edit, extra = {}) =>
    cliJson('create', name, '--sources', sources(...dirs), '--edit', edit, '--options', JSON.stringify({ root: path.join(R, 'tasks'), withDeps: false, ...extra }));
  const branchExists = (dir, b) => {
    try {
      git(dir, 'show-ref', '--verify', '--quiet', `refs/heads/${b}`);
      return true;
    } catch {
      return false;
    }
  };
  const prs = () => JSON.parse(fs.readFileSync(env.FAKE_GH_STATE, 'utf8'));
  const setPrs = (list) => fs.writeFileSync(env.FAKE_GH_STATE, JSON.stringify(list));
  const cleanup = () => {
    try {
      fs.rmSync(R, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Windows às vezes segura arquivos do git; a pasta é temporária */
    }
  };
  return { R, env, run, git, cli, cliJson, cliJsonEnv, cliErr, hook, write, commit, repo, remoteCommit, create, branchExists, prs, setPrs, cleanup };
}

test('create: personal files and dependencies come along and never dirty the worktree', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const api = s.repo('api');
  const web = s.repo('web');
  const ctx = s.repo('ctx');
  s.write(path.join(api, '.mcp.json'), '{}'); // pessoal, não rastreado (nem ignorado)
  s.write(path.join(api, 'CLAUDE.md'), 'personal\n', true); // pessoal, rastreado e modificado
  s.write(path.join(api, '.env'), 'S=1\n'); // pessoal, ignorado
  s.write(path.join(api, 'vendor', 'pkg', 'a.php'), '<?php'); // dependência
  s.write(path.join(api, 'notes.txt'), 'wip'); // não pessoal: fica só na main

  const task = s.create('T1', [api, web, ctx], 'api,web', { withDeps: true });
  const wt = path.join(task.dir, 'api');
  assert.equal(s.git(wt, 'status', '--porcelain'), '');
  assert.ok(fs.existsSync(path.join(wt, '.mcp.json')));
  assert.ok(fs.existsSync(path.join(wt, '.env')));
  assert.match(fs.readFileSync(path.join(wt, 'CLAUDE.md'), 'utf8'), /personal/);
  assert.ok(fs.existsSync(path.join(wt, 'vendor', 'pkg', 'a.php')));
  assert.ok(!fs.existsSync(path.join(wt, 'notes.txt')));
  const api0 = task.repos.find((r) => r.id === 'api');
  assert.equal(api0.sync.deps[0].ok, true);
  assert.deepEqual(api0.sync.leftBehind, ['?? notes.txt']);
  assert.deepEqual(s.cliJson('check', 't1').map((c) => c.dirty.length), [0, 0]);
  // a ordem das pastas do workspace: editáveis primeiro (a 1ª é onde o Claude roda)
  const ws = JSON.parse(fs.readFileSync(task.workspaceFile, 'utf8'));
  assert.deepEqual(ws.folders.map((f) => f.name), ['✏️ api', '✏️ web', '👁 ctx']);
  // as instruções da task para o agente
  assert.match(fs.readFileSync(path.join(task.dir, 'CLAUDE.md'), 'utf8'), /Context repos \(read-only\)/);
});

test('create: ~ in tasksRoot expands to the home folder', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const api = s.repo('api');
  const fakeHome = path.join(s.R, 'fakehome');
  fs.mkdirSync(fakeHome);
  const out = s.run(process.execPath, [CLI, 'create', 'Tilde', '--sources', JSON.stringify([{ id: 'api', path: api }]), '--edit', 'api', '--options', '{"root":"~/tasks","withDeps":false}', '--json'], {
    env: { HOME: fakeHome, USERPROFILE: fakeHome },
  });
  assert.match(out, /@@RESULT/);
  assert.ok(fs.existsSync(path.join(fakeHome, 'tasks', 'tilde', 'api')));
});

test('remove: personal files changed by the task block removal; --force never deletes branches with commits', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const api = s.repo('api');
  const task = s.create('T1', [api], 'api', {});
  const wt = path.join(task.dir, 'api');
  s.write(path.join(api, 'CLAUDE.md'), 'personal\n', true);
  // o arquivo pessoal só é pessoal se estava modificado na main ao criar; recria a task para pegar isso
  s.cli('remove', 't1', '--delete-branches');
  const task2 = s.create('T1', [api], 'api', {});
  const wt2 = path.join(task2.dir, 'api');
  s.write(path.join(wt2, 'CLAUDE.md'), 'changed by the task\n', true);
  assert.match(s.cli('check', 't1'), /P {2}CLAUDE\.md/);
  assert.match(s.cliErr('remove', 't1'), /uncommitted changes/);

  s.write(path.join(wt2, 'f.txt'), 'x\n', true);
  s.git(wt2, 'commit', '-qam', 'task commit');
  assert.match(s.cliErr('remove', 't1', '--force', '--delete-branches'), /Branches with commits/);
  s.cli('remove', 't1', '--force');
  assert.ok(s.branchExists(api, 'task/t1'), 'branch with commits must survive --force');
  assert.ok(!fs.existsSync(wt));
});

test('remove: a branch with commits stays protected even after its worktree is gone', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const api = s.repo('api');
  const task = s.create('T2', [api], 'api');
  const wt = path.join(task.dir, 'api');
  s.write(path.join(wt, 'f.txt'), 'y\n', true);
  s.git(wt, 'commit', '-qam', 'c2');
  s.git(api, 'worktree', 'remove', '--force', wt); // simula uma remoção que parou no meio
  assert.match(s.cliErr('remove', 't2', '--delete-branches'), /Branches with commits/);
  assert.ok(s.branchExists(api, 'task/t2'));
  s.cli('remove', 't2', '--delete-branches', '--force-branches');
  assert.ok(!s.branchExists(api, 'task/t2'));
});

test('bring: applies only the local diff, whatever the user git config; pinned files stay out of commits', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const web = s.repo('web');
  s.write(path.join(web, 'f.txt'), 'wip\n', true);
  const task = s.create('T3', [web], 'web');
  const wt = path.join(task.dir, 'web');
  const weird = path.join(s.R, 'weird-gitconfig');
  fs.writeFileSync(weird, fs.readFileSync(s.env.GIT_CONFIG_GLOBAL, 'utf8') + '[diff]\n\tnoprefix = true\n\tmnemonicPrefix = true\n[color]\n\tdiff = always\n');
  const res = s.cliJsonEnv({ GIT_CONFIG_GLOBAL: weird }, 'bring', 't3', 'web', '--items', '[{"path":"f.txt","kind":"modified"}]');
  assert.deepEqual(res.applied, ['f.txt']);
  assert.match(fs.readFileSync(path.join(wt, 'f.txt'), 'utf8'), /wip\n$/);

  s.write(path.join(web, 'notes', 'mine.txt'), 'note');
  const res2 = s.cliJson('bring', 't3', 'web', '--items', '[{"path":"notes/mine.txt","kind":"untracked","personal":true}]');
  assert.deepEqual(res2.personal, ['notes/mine.txt']);
  assert.ok(fs.existsSync(path.join(wt, 'notes', 'mine.txt')));
  assert.doesNotMatch(s.git(wt, 'status', '--porcelain'), /mine\.txt/);
});

test('bring: merges when main moved on, and reports real conflicts', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const lines = Array.from({ length: 10 }, (_, i) => `${i + 1}`).join('\n') + '\n';
  const api = s.repo('api', { 'm.txt': lines, 'c.txt': lines });
  const task = s.create('T4', [api], 'api');
  const wt = path.join(task.dir, 'api');
  const edit = (file, from, to) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(`${from}\n`, `${to}\n`));
  // a main anda depois da task: muda a linha 7 de m e a 9 de c; depois a alteração local na linha 10
  edit(path.join(api, 'm.txt'), '7', '7-main');
  edit(path.join(api, 'c.txt'), '9', '9-main');
  s.commit(api, 'main moves on');
  edit(path.join(api, 'm.txt'), '10', '10-local');
  edit(path.join(api, 'c.txt'), '10', '10-local');
  const res = s.cliJson('bring', 't4', 'api', '--items', '[{"path":"m.txt","kind":"modified"},{"path":"c.txt","kind":"modified"}]');
  assert.deepEqual(res.applied, ['m.txt']);
  assert.deepEqual(res.conflicts, ['c.txt']);
  const m = fs.readFileSync(path.join(wt, 'm.txt'), 'utf8');
  assert.match(m, /^7$/m, 'the task keeps its own line 7');
  assert.match(m, /^10-local$/m);
  assert.match(fs.readFileSync(path.join(wt, 'c.txt'), 'utf8'), /^<<<<<<< /m);
});

test('PRs: linked to each other, no duplicate after a squash merge, $ in names kept, finish rules', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const api = s.repo('api');
  const web = s.repo('web');
  const task = s.create('T5', [api, web], 'api,web');
  for (const r of ['api', 'web']) {
    s.write(path.join(task.dir, r, 'f.txt'), `${r}\n`, true);
    s.git(path.join(task.dir, r), 'commit', '-qam', `t5 ${r}`);
  }
  s.cli('pr', 't5', '--title', 'T5');
  let list = s.prs();
  assert.equal(list.length, 2);
  assert.match(list.find((p) => p.repo === 'api').body, /Org\/web#1/);
  assert.match(list.find((p) => p.repo === 'web').body, /Org\/api#1/);
  assert.equal(s.branchExists(path.join(s.R, 'remotes', 'api.git'), 'task/t5'), true);

  // api foi mergeado com squash; web ganha mais um commit e roda "Criar PRs" de novo
  list.find((p) => p.repo === 'api').state = 'MERGED';
  s.setPrs(list);
  s.write(path.join(task.dir, 'web', 'f.txt'), 'more\n', true);
  s.git(path.join(task.dir, 'web'), 'commit', '-qam', 'more web');
  s.cli('pr', 't5');
  assert.equal(s.prs().length, 2, 'no duplicate PR for the merged repo');

  assert.match(s.cliErr('finish', 't5'), /still open/);
  list = s.prs();
  for (const p of list) {
    p.state = 'MERGED';
    p.headRefOid = s.git(path.join(task.dir, p.repo), 'rev-parse', 'HEAD');
  }
  s.setPrs(list);
  s.cli('finish', 't5');
  assert.ok(!s.branchExists(api, 'task/t5'));
  assert.ok(!s.branchExists(web, 'task/t5'));

  // nome com "$$" não pode virar padrão de substituição no corpo do PR
  const ctx = s.repo('ctx');
  const t2 = s.create('Cost $$ fix', [ctx], 'ctx');
  s.write(path.join(t2.dir, 'ctx', 'f.txt'), 'q\n', true);
  s.git(path.join(t2.dir, 'ctx'), 'commit', '-qam', 'cost');
  s.cli('pr', 'cost-fix');
  s.cli('pr', 'cost-fix');
  assert.match(s.prs().find((p) => p.repo === 'ctx').body, /Cost \$\$ fix/);
});

test('sync-main: dry run, then updates only what is safe', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const up = s.repo('a-uptodate');
  const behind = s.repo('b-behind');
  const feature = s.repo('c-feature');
  const diverged = s.repo('d-diverged');
  const noop = s.repo('e-noop');
  s.remoteCommit('b-behind', 'r1');
  s.remoteCommit('b-behind', 'r2');
  s.git(feature, 'checkout', '-q', '-b', 'feature');
  s.write(path.join(feature, 'other.txt'), 'wip'); // não rastreado: vai junto na troca
  s.write(path.join(diverged, 'f.txt'), 'local\n', true);
  s.commit(diverged, 'local');
  s.remoteCommit('d-diverged', 'remote');
  // commit local não enviado + alteração sem commit no mesmo arquivo, nada novo no remoto: pull é no-op
  s.write(path.join(noop, 'f.txt'), 'local\n', true);
  s.commit(noop, 'local only');
  s.write(path.join(noop, 'f.txt'), 'uncommitted\n', true);

  const repos = [up, behind, feature, diverged, noop].join(',');
  const dry = s.cliJson('sync-main', '--repos', repos, '--dry-run');
  const by = Object.fromEntries(dry.map((r) => [r.id, r]));
  assert.equal(by['a-uptodate'].status, 'ok');
  assert.equal(by['b-behind'].newCommits, 2);
  assert.equal(by['c-feature'].from, 'feature');
  assert.equal(by['d-diverged'].status, 'problem');
  assert.equal(by['e-noop'].status, 'ok');
  assert.equal(s.git(feature, 'branch', '--show-current'), 'feature', 'dry run changes nothing');

  s.cliJson('sync-main', '--repos', repos);
  assert.match(fs.readFileSync(path.join(behind, 'f.txt'), 'utf8'), /r2/);
  assert.equal(s.git(feature, 'branch', '--show-current'), 'main');
  assert.ok(fs.existsSync(path.join(feature, 'other.txt')));
});

test('parent folder: a folder that is not a repo stands for the repos inside it', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const api = s.repo('api');
  const web = s.repo('web');
  const parent = path.dirname(api);
  s.write(path.join(parent, 'notes.md'), 'loose file\n');
  s.write(path.join(parent, 'compose.yml'), 'services: {}\n');
  s.write(
    path.join(parent, 'CLAUDE.md'),
    '# Produto\n\nRun docker compose up from here.\nSee @docs/arch.md, `@docs/arch.md` and @someone.\nAlso @my\\ docs/a.md here.\n' +
      '~~~\n```js\n@docs/arch.md\n~~~\nAfter the block: @docs/arch.md\n',
  );
  s.write(path.join(parent, 'docs', 'arch.md'), 'architecture\n');
  s.write(path.join(parent, 'my docs', 'a.md'), 'spaced\n');
  s.write(path.join(parent, '.claude', 'CLAUDE.md'), 'Team rule from .claude.\n');
  fs.mkdirSync(path.join(parent, 'plain')); // pasta comum, não é repo
  fs.mkdirSync(path.join(parent, '.hidden', '.git'), { recursive: true });
  fs.symlinkSync(api, path.join(parent, '_api-link'), 'junction'); // o mesmo repo por outro nome, que vem antes na ordem
  // o repo aberto direto (antes da pasta pai) e também dentro dela aparece uma vez só, e lembra da pasta pai
  const folders = JSON.stringify([{ id: 'web', path: web }, { id: 'proj', path: parent }]);

  // HOME dentro do sandbox: a pasta padrão das tasks (ao lado da pasta pai) fica nele
  const task = s.cliJsonEnv(
    { HOME: s.R, USERPROFILE: s.R },
    'create', 'from-parent', '--sources', folders, '--edit', 'api', '--options', JSON.stringify({ withDeps: false }),
  );
  assert.deepEqual(task.repos.map((r) => [r.id, r.role, r.source]), [['api', 'edit', api], ['web', 'context', web]]);
  assert.equal(task.dir, path.join(`${parent}.tasks`, 'from-parent'), 'tasks go next to the parent folder, not inside it');
  assert.equal(s.git(path.join(task.dir, 'api'), 'branch', '--show-current'), 'task/from-parent');

  // as instruções e os arquivos soltos da pasta pai chegam ao Claude da task
  const md = () => fs.readFileSync(path.join(task.dir, 'CLAUDE.md'), 'utf8');
  assert.match(md(), /Run docker compose up from here\./);
  assert.match(md(), /Team rule from \.claude\./);
  // imports relativos apontam de volta para a pasta pai (com /, espaços escapados), fora de código
  const posix = parent.split(path.sep).join('/').replace(/ /g, '\\ ');
  assert.ok(md().includes(`See @${posix}/docs/arch.md, \`@docs/arch.md\` and @someone.`), md());
  assert.ok(md().includes(`Also @${posix}/my\\ docs/a.md here.`));
  assert.ok(md().includes('~~~\n```js\n@docs/arch.md\n~~~\n'), 'a ``` line inside a ~~~ block does not close it');
  assert.ok(md().includes(`After the block: @${posix}/docs/arch.md`));
  assert.ok(md().includes(`Shared folder \`${parent}\``));
  assert.match(md(), /Other files there: `compose\.yml`, `docs\/`, `my docs\/`, `notes\.md`, `plain\/`\n/, 'repos, links to repos and hidden files are not listed');
  // e são só leitura para ele
  const wt = path.join(task.dir, 'api');
  const pre = (file) => s.hook({ hook_event_name: 'PreToolUse', session_id: 'p', cwd: wt, tool_name: 'Edit', tool_input: { file_path: file } });
  assert.match(pre(path.join(parent, 'compose.yml')), /shared folder/);
  assert.match(pre(path.join(api, 'f.txt')), /MAIN checkout/);
  assert.equal(pre(path.join(wt, 'f.txt')), '');
  const claudeHome = path.join(parent, '.claude-home'); // planos e memória do próprio Claude ficam liberados
  const own = s.hook(
    { hook_event_name: 'PreToolUse', session_id: 'p', cwd: wt, tool_name: 'Write', tool_input: { file_path: path.join(claudeHome, 'plans', 'x.md') } },
    { CLAUDE_CONFIG_DIR: claudeHome },
  );
  assert.equal(own, '');
  // a cópia acompanha mudanças no CLAUDE.md da pasta pai quando a task é regravada
  s.write(path.join(parent, 'CLAUDE.md'), 'Use make dev now.\n');
  s.cliJson('promote', 'from-parent', 'web');
  assert.match(md(), /Use make dev now\./);
  assert.doesNotMatch(md(), /docker compose/);

  const res = s.cliJson('sync-main', '--sources', folders, '--dry-run');
  assert.deepEqual(res.map((r) => r.id), ['web', 'api']);
  const def = s.cliJson('sync-main', parent, '--dry-run');
  assert.deepEqual(def.map((r) => r.id), ['api', 'web'], 'the link to api is not synced twice');

  // o Claude rodando na própria pasta pai pode mexer em qualquer repo dentro dela
  s.hook({ hook_event_name: 'UserPromptSubmit', session_id: 'atparent', cwd: parent, prompt: 'x' });
  const busy = s.cliJson('sync-main', '--sources', folders, '--dry-run');
  assert.deepEqual(busy.map((r) => r.status), ['skipped', 'skipped']);
  assert.match(busy[0].message, /working in the folder that contains this repo/);
  // com duas sessões, o motivo é o da mais relevante (no próprio repo, antes da pasta pai)
  s.hook({ hook_event_name: 'UserPromptSubmit', session_id: 'inapi', cwd: api, prompt: 'x' });
  const both = Object.fromEntries(s.cliJson('sync-main', '--sources', folders, '--dry-run').map((r) => [r.id, r]));
  assert.match(both.api.message, /working in this repo \(session inapi,/);
  assert.equal(both.api.busySession, 'inapi');
  assert.match(both.web.message, /session atparent/);
  // "atualizar mesmo assim" libera só a sessão confirmada: a outra ainda bloqueia
  const one = s.cliJson('sync-main', '--sources', folders, '--dry-run', '--include-busy-repos', JSON.stringify([{ path: api, session: 'inapi' }]));
  assert.match(one.find((r) => r.id === 'api').message, /session atparent/);
  // sem sessão (caminhos separados por vírgula, na CLI): libera o repo inteiro
  const some = s.cliJson('sync-main', '--sources', folders, '--dry-run', '--include-busy-repos', api);
  assert.deepEqual(some.map((r) => [r.id, r.status]), [['web', 'skipped'], ['api', 'ok']]);
});

test('parent folder: the home folder never counts as one', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const api = s.repo('api');
  const home = path.dirname(api);
  s.write(path.join(home, 'CLAUDE.md'), 'personal notes\n');
  const task = s.cliJsonEnv(
    { HOME: home, USERPROFILE: home },
    'create', 'from-home', '--sources', JSON.stringify([{ id: 'me', path: home }]), '--edit', 'api',
    '--options', JSON.stringify({ root: path.join(s.R, 'tasks'), withDeps: false }),
  );
  assert.deepEqual(task.repos.map((r) => [r.id, r.parent]), [['api', undefined]]);
  assert.doesNotMatch(fs.readFileSync(path.join(task.dir, 'CLAUDE.md'), 'utf8'), /Shared folder|personal notes/);
  const wt = path.join(task.dir, 'api');
  const write = s.hook({ hook_event_name: 'PreToolUse', session_id: 'h', cwd: wt, tool_name: 'Write', tool_input: { file_path: path.join(home, '.claude', 'plans', 'x.md') } });
  assert.equal(write, '');
  // uma sessão rodando na pasta pessoal não trava o sync de todos os repos
  s.hook({ hook_event_name: 'UserPromptSubmit', session_id: 'athome', cwd: home, prompt: 'x' });
  const [r] = s.cliJsonEnv({ HOME: home, USERPROFILE: home }, 'sync-main', '--repos', api, '--dry-run');
  assert.equal(r.status, 'ok');
});

test('parent folder: repos with the same name in two folders get distinct names', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const api = s.repo('api');
  const other = path.join(s.R, 'other', 'api');
  fs.mkdirSync(other, { recursive: true });
  s.run('git', ['init', '-q', '-b', 'main', other]);
  s.write(path.join(other, 'f.txt'), 'x\n');
  s.commit(other, 'init');
  const task = s.create('twins', [path.dirname(api), other], 'api,other-api', { origin: 'my window' });
  assert.equal(task.origin, 'my window', 'the window the task came from names it in notifications');
  assert.deepEqual(task.repos.map((r) => [r.id, r.source]), [['api', api], ['other-api', other]]);
  assert.equal(s.git(path.join(task.dir, 'other-api'), 'branch', '--show-current'), 'task/twins');
  const res = s.cliJson('sync-main', '--sources', JSON.stringify([{ id: 'proj', path: path.dirname(api) }, { id: 'api', path: other }]), '--dry-run');
  assert.deepEqual(res.map((r) => r.id), ['api', 'other-api'], 'the report uses the same distinct names');
  // criada de um .code-workspace: a origem é o nome dele
  const ws = path.join(s.R, 'produto.code-workspace');
  fs.writeFileSync(ws, JSON.stringify({ folders: [{ path: other }] }));
  const fromWs = s.cliJson('create', 'from-ws', '--from', ws, '--edit', 'api', '--options', JSON.stringify({ root: path.join(s.R, 'tasks'), withDeps: false }));
  assert.equal(fromWs.origin, 'produto');
});

test('sync-main: skips repos where Claude is working', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const busy = s.repo('busy');
  s.hook({ hook_event_name: 'UserPromptSubmit', session_id: 'busy1', cwd: busy, prompt: 'x' });
  const [res] = s.cliJson('sync-main', '--repos', busy, '--dry-run');
  assert.equal(res.status, 'skipped');
  const [res2] = s.cliJson('sync-main', '--repos', busy, '--dry-run', '--include-busy');
  assert.equal(res2.status, 'ok');
});

test('session status: an interrupted or long-silent turn stops counting as working', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const msg = (type, content, extra = {}) => JSON.stringify({ type, message: { role: type, content }, ...extra });
  const toolUse = msg('assistant', [{ type: 'tool_use', name: 'Bash', input: {} }]);
  // o Claude Code não dispara Stop quando o usuário interrompe: só o transcript mostra
  const cases = {
    interrupted: ['working', 2, [toolUse, msg('user', '[Request interrupted by user]')]],
    'interrupted-tool': ['needs_input', 2, [toolUse, msg('user', [{ type: 'text', text: '[Request interrupted by user for tool use]' }]), JSON.stringify({ type: 'file-history-snapshot' })]],
    'interrupted-now': ['working', 0, [toolUse, msg('user', '[Request interrupted by user]')]],
    working: ['working', 2, [msg('user', '[Request interrupted by user]'), msg('user', 'next prompt'), toolUse, msg('assistant', 'sub', { isSidechain: true })]],
    stale: ['working', 45, [toolUse]],
    waiting: ['needs_input', 120, [toolUse]],
    notified: ['working', 2, [toolUse, msg('user', '[Request interrupted by user]')]],
    ancient: ['working', 25 * 60, [toolUse]],
  };
  const repos = {};
  for (const [name, [state, minutesAgo, lines]] of Object.entries(cases)) {
    repos[name] = s.repo(name);
    const transcriptPath = path.join(s.R, `${name}.jsonl`);
    fs.writeFileSync(transcriptPath, lines.join('\n') + '\n');
    s.write(
      path.join(s.env.TASKSPACE_HOME, 'sessions', `${name}.json`),
      JSON.stringify({ sessionId: name, state, cwd: repos[name], transcriptPath, updatedAt: Date.now() - minutesAgo * 60_000 }),
    );
  }
  // um aviso que não muda nada (idle_prompt) depois da interrupção não faz a sessão voltar a "trabalhando"
  s.hook({ hook_event_name: 'Notification', session_id: 'notified', cwd: repos.notified, notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
  const by = Object.fromEntries(s.cliJson('sync-main', '--repos', Object.values(repos).join(','), '--dry-run').map((r) => [r.id, r]));
  assert.equal(by.notified.status, 'ok');
  assert.equal(by.interrupted.status, 'ok');
  assert.equal(by['interrupted-tool'].status, 'ok');
  assert.equal(by['interrupted-now'].status, 'skipped', 'right after an event the state is trusted');
  assert.equal(by.working.status, 'skipped');
  assert.match(by.working.message, /working in this repo \(session working, last activity 2min ago\)/);
  // 30+ min de "trabalhando" sem eventos aparece como "sem atividade", mas o sync continua pulando:
  // um único comando longo também fica esse tempo sem eventos
  assert.equal(by.stale.status, 'skipped');
  assert.match(by.stale.message, /last activity 45min ago/);
  assert.equal(by.ancient.status, 'ok', 'a session the panel no longer shows (24h+) does not block');
  assert.equal(by.waiting.status, 'skipped', 'waiting for a permission for hours is normal');
  assert.match(by.waiting.message, /waiting for you in this repo \(session waiting, for 2h\)/);

  const status = s.cli('status');
  assert.match(status, /⚪ interrupted .*\[interrup/);
  assert.match(status, /⚪ no activity .*\[stale\]/);
  assert.match(status, /🟡 needs you .*\[waiting\]/);
  assert.match(s.cli('sync-main', '--repos', repos.working, '--dry-run'), /run again with --include-busy/);
});

test('hooks: install, status and uninstall keep the user settings', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const settings = s.env.TASKSPACE_CLAUDE_SETTINGS;
  fs.writeFileSync(settings, JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
  s.cli('hooks', 'install');
  assert.equal(s.cli('hooks', 'status').trim().split(/\r?\n/).pop(), 'ok');
  const d = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.equal(d.model, 'x');
  const all = Object.values(d.hooks).flatMap((gs) => gs.flatMap((g) => g.hooks));
  assert.ok(all.some((h) => h.command === 'echo mine'), "the user's own hook is kept");
  const ours = all.filter((h) => [h.command, ...(h.args ?? [])].join(' ').includes('--taskspace-hook'));
  assert.equal(ours.length, 12);
  if (process.platform === 'win32') assert.ok(ours.every((h) => Array.isArray(h.args)), 'Windows uses the exec form');
  s.cli('hooks', 'uninstall');
  const after = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual(after.hooks, { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] });

  const env = { ...s.env };
  delete env.TASKSPACE_CLAUDE_SETTINGS;
  assert.throws(() => s.run(process.execPath, [CLI, 'hooks', 'install'], { fullEnv: env }), /test mode/);
});

test('session status: questions and permissions mark "needs you"; races keep the newest state', async (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const file = path.join(s.env.TASKSPACE_HOME, 'sessions', 'q1.json');
  const state = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const ev = (e) => s.hook({ session_id: 'q1', cwd: s.R, ...e });
  ev({ hook_event_name: 'UserPromptSubmit', prompt: 'do it' });
  assert.equal(state().state, 'working');
  ev({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' });
  assert.equal(state().state, 'needs_input');
  assert.equal(state().needs, 'tool:AskUserQuestion');
  ev({ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion' });
  ev({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission' });
  assert.equal(state().state, 'needs_input');
  ev({ hook_event_name: 'Stop', last_assistant_message: 'All done' });
  assert.equal(state().state, 'done');

  const run = (input) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [HOOK], { env: s.env });
      p.on('close', resolve);
      p.stdin.end(JSON.stringify(input));
    });
  for (let i = 0; i < 15; i++) {
    await Promise.all([
      run({ hook_event_name: 'PostToolUse', session_id: 'race', cwd: s.R, tool_name: 'Bash' }),
      run({ hook_event_name: 'Stop', session_id: 'race', cwd: s.R }),
    ]);
    const st = JSON.parse(fs.readFileSync(path.join(s.env.TASKSPACE_HOME, 'sessions', 'race.json'), 'utf8'));
    assert.ok((st.lastEvent === 'Stop' && st.state === 'done') || (st.lastEvent === 'PostToolUse' && st.state === 'working'), JSON.stringify(st));
  }
  assert.deepEqual(fs.readdirSync(path.join(s.env.TASKSPACE_HOME, 'sessions')).filter((f) => f.endsWith('.lock')), []);
});

test('edit guard: blocks context repos and main checkouts, allows the task worktree', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const api = s.repo('api');
  const ctx = s.repo('ctx');
  fs.mkdirSync(path.join(ctx, '..hidden'));
  const task = s.create('T6', [api, ctx], 'api');
  const wt = path.join(task.dir, 'api');
  const pre = (file, tool = 'Write', cwd = wt) =>
    s.hook({ hook_event_name: 'PreToolUse', session_id: 'g', cwd, tool_name: tool, tool_input: file ? { file_path: file } : {} });
  assert.match(pre(path.join(ctx, '..hidden', 'x.txt')), /CONTEXT repo/);
  assert.match(pre(path.join(api, 'f.txt'), 'Edit'), /MAIN checkout/);
  assert.equal(pre(path.join(wt, 'f.txt'), 'Edit'), '');
  assert.equal(pre('f.txt', 'Edit'), '');
  assert.match(pre(undefined, 'EnterWorktree'), /already runs inside/);
  assert.equal(pre(path.join(api, 'f.txt'), 'Edit', api), '', 'sessions outside tasks are never blocked');
});

test('notices: --notify turns the outcome of a windowless removal into a notice', (t) => {
  const s = sandbox();
  t.after(s.cleanup);
  const api = s.repo('api');
  const task = s.create('T7', [api], 'api');
  const notices = path.join(s.env.TASKSPACE_HOME, 'notices');
  const read = () => (fs.existsSync(notices) ? fs.readdirSync(notices).map((f) => fs.readFileSync(path.join(notices, f), 'utf8')).join('\n') : '');
  s.write(path.join(task.dir, 'api', 'dirty.txt'), 'x');
  s.cliErr('remove', 't7', '--notify');
  assert.match(read(), /not completed/);
  fs.rmSync(notices, { recursive: true, force: true });
  fs.rmSync(path.join(task.dir, 'api', 'dirty.txt'));
  s.cli('remove', 't7', '--notify', '--delete-branches');
  assert.match(read(), /removed/);
});
