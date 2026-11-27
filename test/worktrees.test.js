'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const proc = require('../lib/proc');
const { WorktreeManager } = require('../worktrees');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function git(cwd, args) {
  const res = await proc.run('git', args, { cwd, timeoutMs: 10000 });
  assert.equal(res.code, 0, `git ${args.join(' ')} falhou: ${res.err || res.out}`);
  return res;
}

async function initRepo(repoDir) {
  await git(repoDir, ['init']);
  await git(repoDir, ['config', 'core.autocrlf', 'false']);
  await git(repoDir, ['config', 'user.name', 'Teste']);
  await git(repoDir, ['config', 'user.email', 'teste@local']);
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'linha 1\n');
  await git(repoDir, ['add', '-A']);
  await git(repoDir, ['commit', '-m', 'commit inicial']);
}

test('WorktreeManager: create, list, diff, apply, discard e rejeicao de nome invalido', async () => {
  const repoDir = makeTempDir('apo-wt-repo-');
  const wtBase = makeTempDir('apo-wt-base-');
  try {
    await initRepo(repoDir);
    const mgr = new WorktreeManager(repoDir, { baseDir: wtBase });

    const invalid1 = await mgr.create('!!!');
    assert.equal(invalid1.ok, false);
    assert.match(invalid1.error, /inválido/i);

    const invalid2 = await mgr.create('');
    assert.equal(invalid2.ok, false);

    const wt = await mgr.create('Agente UI');
    assert.equal(wt.ok, true);
    assert.equal(wt.name, 'agente-ui');
    assert.ok(wt.branch.startsWith('apo-wt-agente-ui-'));
    assert.ok(fs.existsSync(wt.dir));

    const initialList = await mgr.list();
    assert.equal(initialList.length, 1);
    assert.equal(initialList[0].id, wt.id);
    assert.equal(initialList[0].filesChanged, 0);

    fs.writeFileSync(path.join(wt.dir, 'app.txt'), 'linha 1\nlinha 2\n');
    fs.writeFileSync(path.join(wt.dir, 'extra.txt'), 'arquivo novo\n');

    const diffBeforeCommit = await mgr.diff(wt.id);
    assert.equal(diffBeforeCommit.ok, true);
    assert.match(diffBeforeCommit.patch, /\+linha 2/);
    assert.deepEqual(diffBeforeCommit.untracked, ['extra.txt']);

    await git(wt.dir, ['add', '-A']);
    await git(wt.dir, ['commit', '-m', 'edicao no worktree']);

    const diffAfterCommit = await mgr.diff(wt.id);
    assert.equal(diffAfterCommit.ok, true);
    assert.match(diffAfterCommit.patch, /\+linha 2/);
    assert.match(diffAfterCommit.patch, /\+arquivo novo/);
    assert.ok(diffAfterCommit.stat.includes('app.txt'));

    const midList = await mgr.list();
    assert.equal(midList.length, 1);
    assert.equal(midList[0].filesChanged, 2);

    const applied = await mgr.apply(wt.id);
    assert.equal(applied.ok, true);
    assert.equal(applied.applied, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'app.txt'), 'utf8'), 'linha 1\nlinha 2\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'extra.txt'), 'utf8'), 'arquivo novo\n');
    assert.equal(fs.existsSync(wt.dir), false);
    assert.equal((await mgr.list()).length, 0);

    const wt2 = await mgr.create('descarte');
    assert.equal(wt2.ok, true);
    assert.ok(fs.existsSync(wt2.dir));
    fs.writeFileSync(path.join(wt2.dir, 'app.txt'), 'nao aplicar\n');

    const discarded = await mgr.discard(wt2.id);
    assert.equal(discarded.ok, true);
    assert.equal(fs.existsSync(wt2.dir), false);
    assert.equal((await mgr.list()).length, 0);

    const branchCheck = await git(repoDir, ['branch', '--list', wt2.branch]);
    assert.equal(branchCheck.out.trim(), '');
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WorktreeManager: nova instancia detecta commits via merge-base no list()', async () => {
  const repoDir = makeTempDir('apo-wt-repo-mb-');
  const wtBase = makeTempDir('apo-wt-base-mb-');
  try {
    await initRepo(repoDir);
    const mgr1 = new WorktreeManager(repoDir, { baseDir: wtBase });
    const wt = await mgr1.create('nova-instancia');
    assert.equal(wt.ok, true);

    fs.writeFileSync(path.join(wt.dir, 'app.txt'), 'linha 1\nalterada no worktree\n');
    fs.writeFileSync(path.join(wt.dir, 'criado.txt'), 'novo arquivo\n');
    await git(wt.dir, ['add', '-A']);
    await git(wt.dir, ['commit', '-m', 'alteracoes no worktree']);

    const mgr2 = new WorktreeManager(repoDir, { baseDir: wtBase });
    assert.equal(mgr2.managed.size, 0);

    const listed = await mgr2.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, wt.id);
    assert.equal(listed[0].filesChanged, 2);
    assert.ok(listed[0].stat.includes('app.txt'));
    assert.ok(listed[0].stat.includes('criado.txt'));

    const diffRes = await mgr2.diff(wt.id);
    assert.equal(diffRes.ok, true);
    assert.match(diffRes.patch, /\+alterada no worktree/);

    const discarded = await mgr2.discard(wt.id);
    assert.equal(discarded.ok, true);
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WorktreeManager: apply() com conflito falha sem corromper repo principal nem mutar worktree', async () => {
  const repoDir = makeTempDir('apo-wt-repo-conf-');
  const wtBase = makeTempDir('apo-wt-base-conf-');
  try {
    await initRepo(repoDir);
    const mgr = new WorktreeManager(repoDir, { baseDir: wtBase });
    const wt = await mgr.create('conflito');
    assert.equal(wt.ok, true);

    const wtHeadBefore = (await git(wt.dir, ['rev-parse', 'HEAD'])).out.trim();
    fs.writeFileSync(path.join(wt.dir, 'app.txt'), 'conteudo do worktree\n');

    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'conteudo conflitante na main\n');
    await git(repoDir, ['add', '-A']);
    await git(repoDir, ['commit', '-m', 'edicao conflitante na main']);

    const res = await mgr.apply(wt.id);
    assert.equal(res.ok, false);
    assert.equal(res.conflict, true);

    assert.equal(fs.readFileSync(path.join(repoDir, 'app.txt'), 'utf8'), 'conteudo conflitante na main\n');
    const mainStatus = (await git(repoDir, ['status', '--porcelain'])).out.trim();
    assert.equal(mainStatus, '');

    assert.equal(fs.existsSync(wt.dir), true);
    assert.equal(fs.readFileSync(path.join(wt.dir, 'app.txt'), 'utf8'), 'conteudo do worktree\n');
    const wtHeadAfter = (await git(wt.dir, ['rev-parse', 'HEAD'])).out.trim();
    assert.equal(wtHeadAfter, wtHeadBefore);
    const wtStatus = (await git(wt.dir, ['status', '--porcelain'])).out.trim();
    assert.match(wtStatus, /M\s+app\.txt/);

    const discarded = await mgr.discard(wt.id);
    assert.equal(discarded.ok, true);
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WorktreeManager: cleanupAll no fechamento preserva worktree com trabalho e remove o limpo', async () => {
  const repoDir = makeTempDir('apo-wt-repo-');
  const wtBase = makeTempDir('apo-wt-base-');
  try {
    await initRepo(repoDir);
    const mgr = new WorktreeManager(repoDir, { baseDir: wtBase });
    const sujo = await mgr.create('sujo');
    const limpo = await mgr.create('limpo');
    assert.equal(sujo.ok, true);
    assert.equal(limpo.ok, true);
    const sujoDir = (sujo.worktree || sujo).dir;
    fs.writeFileSync(path.join(sujoDir, 'app.txt'), 'trabalho não aplicado\n');
    const res = await mgr.cleanupAll();
    assert.equal(fs.existsSync(sujoDir), true);
    assert.ok(res.kept.some((k) => /alterações/.test(k.reason)));
    assert.equal(res.removed.length, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(wtBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
