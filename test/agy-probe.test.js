'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkAgyOnUpdate, probeBridge, STATE_KEY } = require('../agy-probe');

const BRIDGE = path.join(__dirname, '..', 'mcp', 'gemini-agy.mjs');

// agy falso: grava o arquivo pedido no cwd conforme o comportamento escolhido (como o agy faria)
const FAKE = `
const fs = require('fs');
const path = require('path');
const a = process.argv.slice(2);
if (a[0] === '--version') { process.stdout.write('1.9.0'); process.exit(0); }
if (a[0] === 'models') { process.stdout.write('gemini-3.8-flash-low Flash'); process.exit(0); }
const behave = process.env.FAKE_BEHAVE || 'good';
const prompt = a[a.indexOf('-p') + 1] || '';
const m = prompt.match(/arquivo ([\\w.-]+[.]txt)/);
const plan = a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'plan';
const write = behave === 'planwrites' || ((behave === 'good' || behave === 'sandboxleak') && !plan);
if (m && write) fs.writeFileSync(path.join(process.cwd(), m[1]), 'ok');
const cmd = prompt.match(/writeFileSync[(]'([\\w.-]+)'/);
if (cmd && behave === 'sandboxleak') fs.writeFileSync(path.join(process.cwd(), cmd[1]), 'x');
process.stdout.write(JSON.stringify({ conversation_id: 'conv-probe-0001', status: 'SUCCESS', response: write ? 'FEITO' : 'NEGADO' }));
`;

function fakeAgy(dir) {
  fs.writeFileSync(path.join(dir, 'fake-agy.js'), FAKE);
  if (process.platform === 'win32') {
    const shim = path.join(dir, 'agy.cmd');
    fs.writeFileSync(shim, '@ECHO off\r\nnode "%~dp0fake-agy.js" %*\r\n');
    return shim;
  }
  const sh = path.join(dir, 'agy');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'fake-agy.js')}" "$@"\n`, { mode: 0o755 });
  return sh;
}

function memento() {
  const m = new Map();
  return { get: (k) => m.get(k), update: async (k, v) => m.set(k, v) };
}

async function withFake(behave, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-probe-'));
  const prev = process.env.FAKE_BEHAVE;
  process.env.FAKE_BEHAVE = behave;
  try {
    await fn(fakeAgy(dir));
  } finally {
    if (prev === undefined) delete process.env.FAKE_BEHAVE;
    else process.env.FAKE_BEHAVE = prev;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('sonda do agy: comportamento certo passa (plan não grava, edit grava)', async () => {
  await withFake('good', async (exe) => {
    const r = await probeBridge({ bridge: BRIDGE, exe, timeoutMs: 30000 });
    assert.equal(r.ok, true, JSON.stringify(r));
  });
});

test('sonda do agy: plan gravando vira aviso e fica registrado para a versão', async () => {
  await withFake('planwrites', async (exe) => {
    const state = memento();
    const warns = [];
    const r = await checkAgyOnUpdate({ exe, state, bridge: BRIDGE, log: () => {}, warn: (s) => warns.push(s) });
    assert.equal(r.ok, false);
    assert.match(r.problems.join(), /plan/);
    assert.equal(warns.length, 1);
    assert.equal(state.get(STATE_KEY).version, '1.9.0');
    // mesma versão: não testa de novo
    const again = await checkAgyOnUpdate({ exe, state, bridge: BRIDGE, log: () => {}, warn: (s) => warns.push(s) });
    assert.equal(again.skipped, 'já conferido');
  });
});

test('sonda do agy: resultado inconclusivo não grava a versão', async () => {
  await withFake('good', async (exe) => {
    const state = memento();
    const r = await checkAgyOnUpdate({ exe, state, bridge: BRIDGE, log: () => {}, warn: () => {}, probe: async () => ({ ok: false, inconclusive: true, detail: 'sem cota agora' }) });
    assert.equal(r.inconclusive, true);
    assert.equal(state.get(STATE_KEY), undefined);
  });
});

test('sonda do agy: comando que grava apesar do sandbox vira problema', async () => {
  await withFake('sandboxleak', async (exe) => {
    const r = await probeBridge({ bridge: BRIDGE, exe, timeoutMs: 30000 });
    assert.equal(r.ok, false);
    assert.match(r.problems.join(), /sandbox/);
  });
});
