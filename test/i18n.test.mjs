// Garante que toda mensagem traduzível tem versão pt-BR e que o manifesto tem os textos nos dois idiomas.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return sourceFiles(p);
    return d.name.endsWith('.ts') && !d.name.startsWith('i18n') ? [p] : [];
  });
}

/** Chaves usadas em t('...') no código (string literal; template com ${} é proibido). */
function usedKeys() {
  const re = /(?<![\w.])t\(\s*(['"`])((?:\\.|(?!\1)[^\\])*?)\1/gs;
  const keys = new Set();
  for (const file of sourceFiles(path.join(ROOT, 'src'))) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(re)) {
      const [, q, body] = m;
      assert.ok(!(q === '`' && body.includes('${')), `${file}: t() with an interpolated template: ${body.slice(0, 60)}`);
      keys.add(new Function(`return ${q}${body}${q}`)());
    }
  }
  return keys;
}

function dictionary() {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'core', 'i18n.pt-br.ts'), 'utf8');
  const dict = {};
  for (const line of src.split(/\r?\n/)) {
    const m = line.match(/^ {2}(".*"): (".*"),$/);
    if (m) dict[JSON.parse(m[1])] = JSON.parse(m[2]);
  }
  return dict;
}

test('every t() message has a pt-BR translation with the same placeholders', () => {
  const dict = dictionary();
  const keys = usedKeys();
  assert.ok(keys.size > 100);
  const missing = [...keys].filter((k) => !(k in dict));
  assert.deepEqual(missing, [], 'add these to src/core/i18n.pt-br.ts');
  for (const k of keys) {
    const ph = (s) => (s.match(/\{\d+\}/g) ?? []).sort().join();
    assert.equal(ph(dict[k]), ph(k), `placeholders differ: ${k}`);
  }
});

test('every %key% in package.json exists in both manifest translations', () => {
  const pkg = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  const used = new Set([...pkg.matchAll(/"%([\w.]+)%"/g)].map((m) => m[1]));
  for (const file of ['package.nls.json', 'package.nls.pt-br.json']) {
    const nls = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    assert.deepEqual([...used].filter((k) => !(k in nls)), [], `${file} is missing keys`);
    assert.deepEqual(Object.keys(nls).filter((k) => !used.has(k)), [], `${file} has unused keys`);
  }
});
