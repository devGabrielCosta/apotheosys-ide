'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { quickAI, pickFastModel } = require('../ai-quick');

// agy falso: lista modelos e, no -p, devolve em JSON os argumentos e as regras de permissão recebidas
const FAKE = `
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === 'models') { process.stdout.write('gemini-4-neon-xhigh Neon' + String.fromCharCode(10) + 'gemini-3.8-flash-low Flash'); process.exit(0); }
const i = a.indexOf('--settings');
const deny = i >= 0 ? JSON.parse(fs.readFileSync(a[i + 1], 'utf8')).permissions.deny : null;
const m = a.indexOf('--model');
process.stdout.write(JSON.stringify({ model: m >= 0 ? a[m + 1] : null, deny }));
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

test('pickFastModel escolhe o flash mais barato da lista', () => {
  assert.equal(pickFastModel('gemini-4-neon-high x\ngemini-3.8-flash-medium y\ngemini-3.8-flash-low z'), 'gemini-3.8-flash-low');
  assert.equal(pickFastModel('gemini-4-neon-high x'), null);
});

test('IA rápida no Gemini usa o flash e nega escrita e terminal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-quick-'));
  try {
    const j = await quickAI('resuma', { agyExe: fakeAgy(dir), order: ['gemini'] });
    assert.equal(j.model, 'gemini-3.8-flash-low');
    assert.deepEqual(j.deny.filter((r) => ['write_file(*)', 'command(*)'].includes(r)).sort(), ['command(*)', 'write_file(*)']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
