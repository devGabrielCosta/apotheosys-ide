'use strict';
// Confere a sintaxe de todos os scripts do projeto, inclusive os das webviews (media/), que nenhum
// teste carrega: um erro de sintaxe ali derruba o chat inteiro sem quebrar nenhum outro teste.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '.git', 'ide', '.vscode-test', 'out', 'dist']);

function scripts(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) scripts(full, acc);
    else if (/\.(c|m)?js$/.test(e.name)) acc.push(full);
  }
  return acc;
}

test('todos os scripts do projeto têm sintaxe válida', () => {
  const files = [...scripts(root), ...scripts(path.join(root, 'ide', 'scripts'))];
  assert.ok(files.some((f) => f.endsWith(path.join('media', 'main.js'))));
  const bad = [];
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) bad.push(`${path.relative(root, f)}: ${(r.stderr || '').split('\n').find((l) => /Error/.test(l)) || r.stderr}`);
  }
  assert.deepEqual(bad, []);
});
