'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const cp = require('node:child_process');

const SERVER_SCRIPT = path.join(__dirname, '..', 'mcp', 'ide-control-server.mjs');
const DASH_RE = new RegExp("[" + String.fromCharCode(8211, 8212) + "]");

async function startBridge() {
  const token = crypto.randomBytes(16).toString('hex');
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      requests.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { echo: body.action } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, token, requests, close: () => new Promise((r) => server.close(r)) };
}

function client(extraEnv) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-vault-test-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const k of ['APO_IDE_URL', 'APO_IDE_TOKEN', 'APO_IDE_NATIVE_URL', 'APO_IDE_NATIVE_TOKEN', 'APO_ACCESS']) delete env[k];
  Object.assign(env, extraEnv);
  const child = cp.spawn(process.execPath, [SERVER_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], env });
  let seq = 0;
  let buf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) pending.get(msg.id)(msg);
    }
  });
  return {
    send(method, params) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout')), 8000);
        pending.set(id, (m) => (clearTimeout(t), resolve(m)));
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    async close() {
      try {
        child.stdin.end();
      } catch {}
      await new Promise((r) => {
        const t = setTimeout(() => (child.kill(), r()), 1500);
        child.once('exit', () => (clearTimeout(t), r()));
      });
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test('ferramentas de cofre, exec e ui existem em pt-BR sem travessao e deixam claro que a IA nao ve valores', async () => {
  const c = client({ APO_ACCESS: 'auto' });
  try {
    const listed = await c.send('tools/list', {});
    const tools = listed.result.tools;
    const names = tools.map((t) => t.name);
    for (const n of ['vault_list', 'vault_request', 'vault_delete', 'secure_exec', 'docker', 'aws', 'kubectl', 'git', 'gh', 'ui_panels_list', 'ui_panel_upsert', 'ui_panel_remove', 'ui_panel_open', 'ide_native']) {
      assert.ok(names.includes(n), n);
    }
    for (const t of tools) assert.equal(DASH_RE.test(t.description), false, t.name);
    assert.match(tools.find((t) => t.name === 'secure_exec').description, /NUNCA vê valores/);
    assert.match(tools.find((t) => t.name === 'vault_request').description, /NUNCA vê valores/);
  } finally {
    await c.close();
  }
});

test('plan bloqueia cofre, exec e ide_native sem chamar a ponte', async () => {
  const bridge = await startBridge();
  const c = client({ APO_ACCESS: 'plan', APO_IDE_URL: bridge.url, APO_IDE_TOKEN: bridge.token });
  try {
    for (const [name, args] of [['secure_exec', { command: 'ls' }], ['vault_request', { name: 'A_B' }], ['git', { args: ['status'] }], ['ide_native', { action: 'x' }], ['ui_panel_open', { id: 'a' }]]) {
      const r = await c.send('tools/call', { name, arguments: args });
      assert.ok(r.error || (r.result && r.result.isError), name);
    }
    assert.equal(bridge.requests.length, 0);
  } finally {
    await c.close();
    await bridge.close();
  }
});

test('atalhos e secure_exec viram exec.secure com secretEnv como secret:NOME e vault_list vira secret.list', async () => {
  const bridge = await startBridge();
  const c = client({ APO_ACCESS: 'auto', APO_IDE_URL: bridge.url, APO_IDE_TOKEN: bridge.token });
  try {
    await c.send('tools/call', { name: 'aws', arguments: { args: ['s3', 'ls'], secretEnv: { AWS_SECRET_ACCESS_KEY: 'AWS_SECRET' }, env: { AWS_REGION: 'sa-east-1' } } });
    await c.send('tools/call', { name: 'secure_exec', arguments: { command: 'echo {{secret:TOKEN}}', shell: true, timeoutMs: 5000 } });
    await c.send('tools/call', { name: 'vault_list', arguments: {} });
    await c.send('tools/call', { name: 'ui_panel_upsert', arguments: { id: 'p', title: 'T', panel: { kind: 'x' } } });
    const [aws, sec, list, ui] = bridge.requests;
    assert.equal(aws.action, 'exec.secure');
    assert.equal(aws.params.command, 'aws');
    assert.deepEqual(aws.params.args, ['s3', 'ls']);
    assert.deepEqual(aws.params.env, { AWS_REGION: 'sa-east-1', AWS_SECRET_ACCESS_KEY: 'secret:AWS_SECRET' });
    assert.equal(sec.params.shell, true);
    assert.equal(list.action, 'secret.list');
    assert.equal(ui.action, 'ui.upsertPanel');
    assert.deepEqual(ui.params, { kind: 'x', id: 'p', title: 'T' });
  } finally {
    await c.close();
    await bridge.close();
  }
});

test('ide_native so usa a ponte nativa e recusa acoes da extensao', async () => {
  const ext = await startBridge();
  const nat = await startBridge();
  const c = client({ APO_ACCESS: 'auto', APO_IDE_URL: ext.url, APO_IDE_TOKEN: ext.token, APO_IDE_NATIVE_URL: nat.url, APO_IDE_NATIVE_TOKEN: nat.token });
  try {
    const ok = await c.send('tools/call', { name: 'ide_native', arguments: { action: 'ide_foo', params: { a: 1 } } });
    assert.equal(ok.result.isError, false);
    assert.equal(nat.requests.length, 1);
    assert.equal(ext.requests.length, 0);
    const bad = await c.send('tools/call', { name: 'ide_native', arguments: { action: 'exec.secure', params: {} } });
    assert.equal(bad.result.isError, true);
    const sec = await c.send('tools/call', { name: 'vault_list', arguments: {} });
    assert.equal(sec.result.isError, false);
    assert.equal(nat.requests.length, 1);
    assert.equal(ext.requests.length, 1);
  } finally {
    await c.close();
    await ext.close();
    await nat.close();
  }
});
