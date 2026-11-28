'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const cp = require('node:child_process');
const { orchestratorPrompt } = require('../orchestrator/prompt');

const SERVER_SCRIPT = path.join(__dirname, '..', 'mcp', 'browser-server.mjs');

function encodeServerFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeClientFrames(state, chunk, onMessage) {
  state.buf = Buffer.concat([state.buf, chunk]);
  for (;;) {
    const buf = state.buf;
    if (buf.length < 2) return;
    let len = buf[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (buf.length < 4) return;
      len = buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (buf.length < 10) return;
      len = Number(buf.readBigUInt64BE(2));
      off = 10;
    }
    if (buf.length < off + 4 + len) return;
    const mask = buf.subarray(off, off + 4);
    const data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
    state.buf = buf.subarray(off + 4 + len);
    if ((buf[0] & 0x0f) === 0x1) onMessage(data.toString('utf8'));
  }
}

async function startFakeChrome(opts = {}) {
  const calls = [];
  const msgs = [];
  const events = [];
  let intercept = false;
  let handoffPolls = 0;
  let page = { title: 'Exemplo', url: 'about:blank' };
  const big = 'x'.repeat(70000);
  const handle = (msg) => {
    calls.push(msg.method);
    msgs.push(msg);
    if (msg.method === 'Page.setInterceptFileChooserDialog') intercept = !!msg.params.enabled;
    if (msg.method === 'Input.dispatchMouseEvent' && msg.params.type === 'mousePressed' && intercept)
      events.push({ method: 'Page.fileChooserOpened', params: { frameId: 'F', mode: 'selectSingle', backendNodeId: 77 }, sessionId: msg.sessionId });
    if (msg.method === 'Runtime.evaluate') {
      const e = msg.params.expression;
      if (e.includes("input[type=file]')];")) return opts.fileInput ? { result: { type: 'object', objectId: 'OBJ1' } } : { result: { type: 'object', subtype: 'null', value: null } };
      if (e.includes('__apoHandoffDone === token')) return { result: { value: ++handoffPolls >= (opts.handoffAfter || 2) ? { done: true } : { done: false, met: false, url: page.url } } };
      if (e.includes('__apo_hl')) return { result: { value: { ok: true } } };
    }
    switch (msg.method) {
      case 'Target.getTargets':
        return { targetInfos: [{ targetId: 'ABCDEF1234567890', type: 'page', title: page.title, url: page.url }] };
      case 'Target.attachToTarget':
        return { sessionId: 'S1' };
      case 'Target.createTarget':
        return { targetId: 'ABCDEF1234567890' };
      case 'Page.navigate':
        page = { title: 'Exemplo', url: msg.params.url };
        return { frameId: 'F' };
      case 'Page.captureScreenshot':
        return { data: Buffer.from(big).toString('base64') };
      case 'Runtime.evaluate': {
        const e = msg.params.expression;
        if (e === 'document.readyState') return { result: { value: 'complete' } };
        if (e.includes("data-apo-ref]').forEach")) return { result: { value: { title: page.title, url: page.url, scroll: '0/0', elements: ['[1] button "Entrar"'], text: 'Olá mundo', textTruncated: false } } };
        if (e.includes('const ref =')) return { result: { value: { ok: true, x: 10, y: 20, label: 'Entrar', tag: 'button' } } };
        return { result: { value: { title: page.title, url: page.url } } };
      }
      default:
        return {};
    }
  };
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'FakeChrome/1.0', webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/x` }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  // sockets que viraram WebSocket não entram no closeAllConnections; no Linux ficam abertos e o close nunca termina
  const upgraded = new Set();
  server.on('upgrade', (req, socket) => {
    upgraded.add(socket);
    socket.on('close', () => upgraded.delete(socket));
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const st = { buf: Buffer.alloc(0) };
    socket.on('data', (d) =>
      decodeClientFrames(st, d, (raw) => {
        const msg = JSON.parse(raw);
        socket.write(encodeServerFrame(JSON.stringify({ id: msg.id, result: handle(msg), sessionId: msg.sessionId })));
        while (events.length) socket.write(encodeServerFrame(JSON.stringify(events.shift())));
      })
    );
    socket.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, msgs, close: () => new Promise((r) => { upgraded.forEach((sk) => sk.destroy()); server.closeAllConnections?.(); server.close(r); }) };
}

function startMcp(env) {
  const child = cp.spawn(process.execPath, [SERVER_SCRIPT], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiters = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) {
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });
  let seq = 0;
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = ++seq;
      waiters.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  return { request, call: (name, args) => request('tools/call', { name, arguments: args || {} }).then((m) => m.result), stop: () => child.kill() };
}

test('servidor do navegador lista as ferramentas browser_*', async () => {
  const mcp = startMcp({ APO_ACCESS: 'auto', APO_BROWSER_URL: 'http://127.0.0.1:1' });
  try {
    const r = await mcp.request('tools/list', {});
    const names = r.result.tools.map((t) => t.name);
    for (const n of ['browser_status', 'browser_new_tab', 'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_screenshot']) assert.ok(names.includes(n), n);
  } finally {
    mcp.stop();
  }
});

test('modo plan bloqueia ações e libera leitura', async () => {
  const mcp = startMcp({ APO_ACCESS: 'plan', APO_BROWSER_URL: 'http://127.0.0.1:1' });
  try {
    const blocked = await mcp.call('browser_click', { ref: '1' });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /plan/);
    const read = await mcp.call('browser_tabs');
    assert.equal(read.isError, true);
    assert.match(read.content[0].text, /Não consegui falar com o navegador/);
  } finally {
    mcp.stop();
  }
});

test('conversa com o Chrome por CDP: abas, navegação, snapshot, clique e print grande', async () => {
  const fake = await startFakeChrome();
  const mcp = startMcp({ APO_ACCESS: 'auto', APO_BROWSER_URL: fake.url });
  try {
    const status = await mcp.call('browser_status');
    assert.equal(status.isError, false, status.content[0].text);
    assert.match(status.content[0].text, /FakeChrome/);
    const nav = await mcp.call('browser_navigate', { url: 'example.com' });
    assert.match(nav.content[0].text, /https:\/\/example\.com/);
    const snap = await mcp.call('browser_snapshot');
    assert.match(snap.content[0].text, /\[1\] button "Entrar"/);
    assert.match(snap.content[0].text, /Olá mundo/);
    const click = await mcp.call('browser_click', { ref: '1' });
    assert.equal(click.isError, false, click.content[0].text);
    assert.ok(fake.calls.includes('Input.dispatchMouseEvent'));
    const shot = await mcp.call('browser_screenshot');
    assert.equal(shot.content[0].type, 'image');
    assert.ok(shot.content[0].data.length > 70000);
  } finally {
    mcp.stop();
    await fake.close();
  }
});

test('upload: campo de arquivo direto, botão que abre o seletor e arquivo que não existe', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-upload-'));
  const apk = path.join(dir, 'app-release.aab');
  fs.writeFileSync(apk, Buffer.alloc(4096));
  const direct = await startFakeChrome({ fileInput: true });
  const viaChooser = await startFakeChrome({ fileInput: false });
  const m1 = startMcp({ APO_ACCESS: 'auto', APO_BROWSER_URL: direct.url });
  const m2 = startMcp({ APO_ACCESS: 'auto', APO_BROWSER_URL: viaChooser.url });
  try {
    const r1 = await m1.call('browser_upload', { files: [apk] });
    assert.equal(r1.isError, false, r1.content[0].text);
    const set1 = direct.msgs.find((m) => m.method === 'DOM.setFileInputFiles');
    assert.deepEqual(set1.params, { files: [apk], objectId: 'OBJ1' });
    const r2 = await m2.call('browser_upload', { files: [apk], text: 'Enviar' });
    assert.equal(r2.isError, false, r2.content[0].text);
    assert.match(r2.content[0].text, /seletor de arquivos/);
    const set2 = viaChooser.msgs.find((m) => m.method === 'DOM.setFileInputFiles');
    assert.deepEqual(set2.params, { files: [apk], backendNodeId: 77 });
    // a interceptação do diálogo é desligada no fim
    assert.equal(viaChooser.msgs.filter((m) => m.method === 'Page.setInterceptFileChooserDialog').pop().params.enabled, false);
    const r3 = await m1.call('browser_upload', { files: [path.join(dir, 'nao-existe.apk')] });
    assert.equal(r3.isError, true);
    assert.match(r3.content[0].text, /não encontrado/);
    const m3 = startMcp({ APO_ACCESS: 'plan', APO_BROWSER_URL: direct.url });
    const blocked = await m3.call('browser_upload', { files: [apk] }).finally(() => m3.stop());
    assert.equal(blocked.isError, true);
  } finally {
    m1.stop();
    m2.stop();
    await direct.close();
    await viaChooser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('destacar elemento e passar a vez ao usuário até ele clicar em Pronto', async () => {
  const fake = await startFakeChrome({ handoffAfter: 3 });
  const mcp = startMcp({ APO_ACCESS: 'auto', APO_BROWSER_URL: fake.url });
  try {
    const hl = await mcp.call('browser_highlight', { ref: '1', message: 'Cole aqui a Access Key' });
    assert.equal(hl.isError, false, hl.content[0].text);
    assert.ok(fake.msgs.some((m) => m.method === 'Runtime.evaluate' && m.params.expression.includes('Cole aqui a Access Key')));
    const ho = await mcp.call('browser_handoff', { message: 'Digite sua senha e o código 2FA' });
    assert.equal(ho.isError, false, ho.content[0].text);
    assert.match(ho.content[0].text, /"continuou": true/);
    assert.match(ho.content[0].text, /clicou em Pronto/);
    assert.ok(fake.calls.includes('Target.activateTarget'), 'traz a aba para frente');
  } finally {
    mcp.stop();
    await fake.close();
  }
});

test('modo user conecta no Chrome do usuário pelo DevToolsActivePort', async () => {
  const fake = await startFakeChrome();
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-userdata-'));
  fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), `${new URL(fake.url).port}\n/devtools/browser/abc\n`);
  const mcp = startMcp({ APO_ACCESS: 'auto', APO_BROWSER_MODE: 'user', APO_CHROME_USER_DATA: dir, APO_CHROME_PATH: process.execPath, APO_BROWSER_URL: '' });
  try {
    const status = await mcp.call('browser_status');
    assert.equal(status.isError, false, status.content[0].text);
    assert.match(status.content[0].text, /Seu Chrome/);
    assert.doesNotMatch(status.content[0].text, /cdp\//);
  } finally {
    mcp.stop();
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('prompt do orquestrador explica o navegador quando ligado', () => {
  const on = orchestratorPrompt({ cwd: '/tmp/x', lead: 'claude', helpers: {}, access: { level: 'auto' }, browser: true });
  const off = orchestratorPrompt({ cwd: '/tmp/x', lead: 'claude', helpers: {}, access: { level: 'auto' }, browser: false });
  assert.match(on, /apotheosys-browser/);
  assert.match(on, /browser_snapshot/);
  assert.doesNotMatch(off, /apotheosys-browser/);
  assert.doesNotMatch(on, /[–—]/);
});

test('modo ide lê bridge.json sem expor token no env nem em mensagens de erro', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const token = 'deadbeefcafebabe0123456789abcdef';
  const server = http.createServer((req, res) => {
    if (req.url === `/cdp/${token}/json/version`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Apotheosys IDE (teste)', webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/cdp/${token}/ws` }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const upgraded = new Set();
  server.on('upgrade', (req, socket) => {
    upgraded.add(socket);
    socket.on('close', () => upgraded.delete(socket));
    if (req.url !== `/cdp/${token}/ws`) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const st = { buf: Buffer.alloc(0) };
    socket.on('data', (d) =>
      decodeClientFrames(st, d, (raw) => {
        const msg = JSON.parse(raw);
        let result = {};
        if (msg.method === 'Target.getTargets') {
          result = { targetInfos: [{ targetId: 'TAB12345678', type: 'page', title: 'IDE', url: 'https://example.com' }] };
        }
        socket.write(encodeServerFrame(JSON.stringify({ id: msg.id, result, sessionId: msg.sessionId })));
      })
    );
    socket.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-browser-bridge-'));
  const bridgeDir = path.join(home, '.apotheosys-ide');
  fs.mkdirSync(bridgeDir, { recursive: true });
  const bridgeFile = path.join(bridgeDir, 'bridge.json');
  fs.writeFileSync(
    bridgeFile,
    JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token, pid: process.pid })
  );

  const mcpOk = startMcp({ APO_ACCESS: 'auto', APO_BROWSER_MODE: 'ide', HOME: home, USERPROFILE: home, APO_BROWSER_URL: '' });
  try {
    const status = await mcpOk.call('browser_status');
    assert.equal(status.isError, false, status.content[0].text);
    assert.match(status.content[0].text, /Apotheosys IDE \(teste\)/);
    assert.doesNotMatch(status.content[0].text, new RegExp(token));
  } finally {
    mcpOk.stop();
    await new Promise((r) => { upgraded.forEach((sk) => sk.destroy()); server.closeAllConnections?.(); server.close(r); });
  }

  const mcpDown = startMcp({ APO_ACCESS: 'auto', APO_BROWSER_MODE: 'ide', HOME: home, USERPROFILE: home, APO_BROWSER_URL: '' });
  try {
    const fail = await mcpDown.call('browser_status');
    assert.equal(fail.isError, true);
    assert.doesNotMatch(fail.content[0].text, new RegExp(token));
    assert.doesNotMatch(fail.content[0].text, /\/cdp\//);
  } finally {
    mcpDown.stop();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
