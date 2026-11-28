'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const MD = '# Changelog\n\n## 2.6.1\n\n- aviso novo\n\n## 2.6.0\n\n- navegador\n\n## 2.5.1\n\n- correção\n';

test('notas da release: só a versão, ou tudo desde a última publicada', async () => {
  const { releaseNotes } = await import('../ide/scripts/release-notes.mjs');
  const one = releaseNotes('2.6.1', MD);
  assert.match(one, /^## Apotheosys v2\.6\.1/);
  assert.match(one, /- aviso novo/);
  assert.doesNotMatch(one, /navegador/);
  assert.match(one, /apotheosys-2\.6\.1\.vsix/);
  const since = releaseNotes('2.6.1', MD, '2.5.1');
  assert.match(since, /#### 2\.6\.1\n\n- aviso novo/);
  assert.match(since, /#### 2\.6\.0\n\n- navegador/);
  assert.doesNotMatch(since, /correção/);
  // a última publicada é a própria versão (relançamento): só a seção dela
  assert.doesNotMatch(releaseNotes('2.6.1', MD, '2.6.1') || '', /navegador/);
  assert.equal(releaseNotes('9.9.9', MD), null);
});

test('o CHANGELOG tem a seção da versão do package.json (a release não sai sem notas)', async () => {
  const { releaseNotes } = await import('../ide/scripts/release-notes.mjs');
  const root = path.join(__dirname, '..');
  const { version } = require('../package.json');
  assert.ok(releaseNotes(version, fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')), `falta "## ${version}" no CHANGELOG.md`);
});
