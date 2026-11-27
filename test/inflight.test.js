'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { InflightStore, resumePrompt, MAX_AGE_MS } = require('../inflight');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apo-inflight-'));
}

// pid que com certeza não está rodando (no Linux os pids podem passar de 999999)
function deadPid() {
  for (let pid = 999999; ; pid += 7919) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e.code === 'ESRCH') return pid;
    }
  }
}

// simula um turno gravado por outro processo (a IDE que fechou): pid que não existe mais
function crashed(store, id, extra) {
  const all = store.read();
  all[id] = { sessionId: id, text: 'refatore o login', cwd: 'C:\\proj', files: [], startedAt: Date.now(), pid: deadPid(), ...extra };
  store.write(all);
}

test('turno que terminou normalmente não aparece como interrompido', () => {
  const dir = tmp();
  try {
    const s = new InflightStore(dir);
    s.start('s1', { text: 'oi', cwd: 'C:\\proj' });
    // ainda rodando neste processo: não é interrompido
    assert.equal(s.interrupted('C:\\proj').length, 0);
    s.clear('s1');
    assert.deepEqual(s.read(), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('turno de uma IDE que fechou aparece, filtrado pelo projeto, e os velhos somem', () => {
  const dir = tmp();
  try {
    const s = new InflightStore(dir);
    crashed(s, 'a', { files: ['src/login.js'] });
    crashed(s, 'b', { cwd: 'C:\\outro' });
    crashed(s, 'velho', { startedAt: Date.now() - MAX_AGE_MS - 1000 });
    const list = s.interrupted('C:\\proj');
    assert.deepEqual(list.map((e) => e.sessionId), ['a']);
    assert.equal(s.read().velho, undefined);
    const p = resumePrompt(list[0]);
    assert.match(p, /refatore o login/);
    assert.match(p, /src\/login\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('arquivos alterados são gravados com intervalo, e force grava na hora', () => {
  const dir = tmp();
  try {
    const s = new InflightStore(dir);
    s.start('s1', { text: 'x', cwd: 'C:\\proj' });
    s.files('s1', ['a.js'], true);
    s.files('s1', ['a.js', 'b.js']);
    assert.deepEqual(s.read().s1.files, ['a.js']);
    s.files('s1', ['a.js', 'b.js'], true);
    assert.deepEqual(s.read().s1.files, ['a.js', 'b.js']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('turno de outra janela ainda viva não é oferecido para retomar', () => {
  const dir = tmp();
  try {
    const s = new InflightStore(dir);
    crashed(s, 'viva', { pid: process.ppid || 1 });
    assert.equal(s.interrupted('C:\\proj').length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
