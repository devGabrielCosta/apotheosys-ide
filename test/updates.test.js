'use strict';
const test = require('node:test');
const assert = require('node:assert');
const u = require('../updates');

test('compara versões e escolhe a tag mais nova', () => {
  assert.equal(u.compareVersions('2.4.0', '2.10.0'), -1);
  assert.equal(u.compareVersions('v2.4.0', '2.4.0'), 0);
  assert.equal(u.compareVersions('3.0.0', '2.9.9'), 1);
  const tags = 'aaa\trefs/tags/v2.3.0\nbbb\trefs/tags/v2.10.0\nccc\trefs/tags/v2.10.0^{}\nddd\trefs/tags/teste\n';
  assert.equal(u.latestFromTags(tags), '2.10.0');
  assert.equal(u.latestFromTags(''), null);
});

test('latestVersion usa as tags pelo git e cai para a API quando o git falha', async () => {
  const calls = [];
  const okGit = await u.latestVersion({ repo: 'dono/repo', run: async (exe, args, o) => (calls.push([exe, args, o.env]), { code: 0, out: 'x\trefs/tags/v9.1.0\n' }) });
  assert.deepEqual(okGit, { version: '9.1.0', url: 'https://github.com/dono/repo/releases' });
  assert.equal(calls[0][1][2], 'git@github.com:dono/repo.git');
  assert.match(calls[0][2].GIT_SSH_COMMAND, /BatchMode=yes/);
  const viaApi = await u.latestVersion({ repo: 'dono/repo', run: async () => ({ code: 128, out: '' }), fetchJson: async () => ({ tag_name: 'v9.2.0', html_url: 'https://h' }) });
  assert.deepEqual(viaApi, { version: '9.2.0', url: 'https://h' });
  assert.equal(await u.latestVersion({ repo: 'dono/repo', run: async () => { throw new Error('x'); }, fetchJson: async () => { throw new Error('404'); } }), null);
  assert.equal(await u.latestVersion({ repo: 'nada; rm -rf', run: async () => ({ code: 0, out: 'refs/tags/v1.0.0' }) }), null);
});

test('confere no máximo uma vez por dia', () => {
  assert.equal(u.shouldCheck(null, 1000), true);
  assert.equal(u.shouldCheck({ lastCheck: 1000 }, 1000 + 3600e3), false);
  assert.equal(u.shouldCheck({ lastCheck: 1000 }, 1000 + 25 * 3600e3), true);
});

test('noteVersion só avisa quando a versão sobe', () => {
  const first = u.noteVersion(undefined, '2.4.0', 10);
  assert.equal(first.updatedFrom, null);
  assert.deepEqual(first.state, { version: '2.4.0', since: 10, previous: null });
  assert.equal(u.noteVersion(first.state, '2.4.0', 20).state.since, 10);
  const up = u.noteVersion(first.state, '2.5.0', 30);
  assert.equal(up.updatedFrom, '2.4.0');
  assert.deepEqual(up.state, { version: '2.5.0', since: 30, previous: '2.4.0' });
  assert.equal(u.noteVersion(up.state, '2.4.0', 40).updatedFrom, null);
  // quem vem de uma versão que ainda não gravava a versão também vê as novidades
  const legacy = u.noteVersion(undefined, '2.5.1', 50, true);
  assert.equal(legacy.updatedFrom, 'anterior');
  assert.equal(legacy.state.previous, 'anterior');
});

test('changelogSection pega só o trecho da versão', () => {
  const md = '# Changelog\n\n## 2.4.0\n\n**A**\n- um\n\n## 2.1.0\n\n- velho\n';
  assert.equal(u.changelogSection(md, '2.4.0'), '**A**\n- um');
  assert.equal(u.changelogSection(md, '2.1.0'), '- velho');
  assert.equal(u.changelogSection(md, '9.9.9'), null);
  const real = require('fs').readFileSync(require('path').join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  assert.match(u.changelogSection(real, require('../package.json').version) || '', /\S/);
});
