'use strict';
// Várias contas de Claude e GPT: cada conta extra é uma pasta (CLAUDE_CONFIG_DIR / CODEX_HOME),
// a conta da máquina nunca é tocada e a fila de uso é de cada janela.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AccountStore, MACHINE, orderQueue, activeAccount, moveInQueue } = require('../accounts');

function tmpStore() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-acct-'));
  return { home, store: new AccountStore(home) };
}

test('contas: a da máquina sempre existe; as extras ganham pasta e variável própria', () => {
  const { home, store } = tmpStore();
  try {
    assert.deepEqual(store.list('claude').map((a) => a.id), [MACHINE]);
    assert.deepEqual(store.env('claude', MACHINE), {});
    const a = store.add('claude', 'trabalho');
    assert.equal(a.label, 'trabalho');
    assert.ok(fs.statSync(a.dir).isDirectory());
    assert.deepEqual(store.env('claude', a.id), { CLAUDE_CONFIG_DIR: a.dir });
    const g = store.add('gpt', 'pessoal 2');
    assert.deepEqual(store.env('gpt', g.id), { CODEX_HOME: g.dir });
    // Gemini ainda não tem várias contas
    assert.throws(() => store.add('gemini', 'x'));
    store.update('claude', a.id, { email: 'a@exemplo.com', plan: 'max' });
    assert.equal(store.get('claude', a.id).email, 'a@exemplo.com');
    // sem cota até um horário; depois volta
    store.markExhausted('claude', a.id, Date.now() / 1000 + 600);
    assert.equal(store.isExhausted('claude', a.id), true);
    store.clearExhausted('claude', a.id);
    assert.equal(store.isExhausted('claude', a.id), false);
    // remover apaga só a pasta daquela conta; a da máquina não sai
    assert.equal(store.remove('claude', MACHINE), false);
    assert.equal(store.remove('claude', a.id), true);
    assert.equal(fs.existsSync(a.dir), false);
    assert.deepEqual(store.list('claude').map((x) => x.id), [MACHINE]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('fila: ordem salva da janela, contas novas no fim, conta da vez é a primeira com cota', () => {
  const accts = [{ id: MACHINE }, { id: 'y' }, { id: 'x' }, { id: 'z' }];
  assert.deepEqual(orderQueue(accts, ['y', 'x', 'sumiu']), ['y', 'x', MACHINE, 'z']);
  assert.deepEqual(orderQueue(accts, undefined), [MACHINE, 'y', 'x', 'z']);
  const q = ['y', 'x', 'z'];
  assert.equal(activeAccount(q, () => false), 'y');
  assert.equal(activeAccount(q, (id) => id === 'y'), 'x');
  assert.equal(activeAccount(q, () => true), null);
  assert.deepEqual(moveInQueue(q, 'z', -1), ['y', 'z', 'x']);
  assert.deepEqual(moveInQueue(q, 'y', -1), q);
});

test('o ambiente da conta chega ao processo do Claude, do Codex e dos membros do modo unificado', () => {
  const { instanceOptions } = require('../engines/index');
  const env = { CLAUDE_CONFIG_DIR: 'C:\\contas\\y' };
  assert.deepEqual(instanceOptions('claude', { cwd: '.' }, { exe: 'claude', env }, {}).env, env);
  assert.deepEqual(instanceOptions('codex', { cwd: '.' }, { exe: 'codex', env: () => ({ CODEX_HOME: 'C:\\contas\\g' }) }, {}).env, { CODEX_HOME: 'C:\\contas\\g' });
  assert.equal(instanceOptions('claude', { cwd: '.' }, { exe: 'claude' }, {}).env, undefined);
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.match(src('engines/claude.js'), /spawnSafe\(this\.exe, args, \{ cwd: o\.cwd, group: true, env: o\.env \|\| undefined \}\)/);
  assert.match(src('engines/acp.js'), /env: opts\.env \|\| undefined/);
  assert.match(src('engines/unified.js'), /env: o\.env && o\.env\[id\]/);
  const ext = src('extension.js');
  assert.match(ext, /env: \{ \.\.\.this\.accountEnv\('claude'\), CLAUDE_PATH/);
  assert.match(ext, /env: \{ \.\.\.this\.accountEnv\('gpt'\), CODEX_PATH/);
});
