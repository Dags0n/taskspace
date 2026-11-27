// gh falso para os testes: guarda PRs num JSON e responde como o gh real nos comandos usados pelo Taskspace.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const STATE = process.env.FAKE_GH_STATE;
const args = process.argv.slice(2);
const load = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : []);
const save = (prs) => fs.writeFileSync(STATE, JSON.stringify(prs, null, 1));
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const repo = () => path.basename(git('remote', 'get-url', 'origin')).replace(/\.git$/, '');
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const FIELDS = ['number', 'url', 'state', 'isDraft', 'title', 'headRefOid'];
const pick = (p) => Object.fromEntries(FIELDS.map((k) => [k, p[k]]));

if (args[0] === 'auth' && args[1] === 'status') process.exit(0);
const prs = load();
if (args[0] === 'pr' && args[1] === 'list') {
  const head = opt('--head');
  console.log(JSON.stringify(prs.filter((p) => p.repo === repo() && p.head === head).reverse().map(pick)));
} else if (args[0] === 'pr' && args[1] === 'create') {
  const r = repo();
  const n = 1 + prs.filter((p) => p.repo === r).length;
  const p = {
    repo: r,
    number: n,
    url: `https://github.com/Org/${r}/pull/${n}`,
    state: 'OPEN',
    isDraft: args.includes('--draft'),
    title: opt('--title'),
    head: opt('--head'),
    base: opt('--base'),
    body: opt('--body'),
    headRefOid: git('rev-parse', 'HEAD'),
  };
  prs.push(p);
  save(prs);
  console.log(p.url);
} else if (args[0] === 'pr' && args[1] === 'view') {
  const p = prs.find((x) => x.repo === repo() && x.number === Number(args[2]));
  console.log(JSON.stringify({ body: p.body }));
} else if (args[0] === 'pr' && args[1] === 'edit') {
  for (const p of prs) if (p.repo === repo() && p.number === Number(args[2])) p.body = opt('--body');
  save(prs);
} else {
  console.error(`fake gh: unsupported command: ${args.join(' ')}`);
  process.exit(1);
}
