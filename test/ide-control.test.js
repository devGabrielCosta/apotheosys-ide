'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const cp = require('node:child_process');
const { orchestratorPrompt } = require('../orchestrator/prompt');

const SERVER_SCRIPT = path.join(__dirname, '..', 'mcp', 'ide-control-server.mjs');
const DASH_RE = /[\u2013\u2014]/;

async function startMockBridge(handler) {
  const token = crypto.randomBytes(16).toString('hex');
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const auth = String(req.headers.authorization || '');
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'JSON inválido' }));
        return;
      }
      requests.push({ url: req.url, method: req.method, auth, body });
      if (auth !== `Bearer ${token}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Não autorizado' }));
        return;
      }
      if (req.url !== '/rpc' || req.method !== 'POST') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Rota não encontrada' }));
        return;
      }
      try {
        const out = await handler(body.action, body.params || {}, req);
        if (out && out.__status) {
          res.writeHead(out.__status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(out.payload));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: out }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function createMcpClient(extraEnv) {
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-ide-test-'));
  const env = { ...process.env };
  delete env.APO_IDE_URL;
  delete env.APO_IDE_TOKEN;
  delete env.APO_IDE_NATIVE_URL;
  delete env.APO_IDE_NATIVE_TOKEN;
  delete env.APO_ACCESS;
  env.HOME = emptyHome;
  env.USERPROFILE = emptyHome;
  Object.assign(env, extraEnv);

  const child = cp.spawn(process.execPath, [SERVER_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });

  let seq = 0;
  let buf = '';
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  function send(method, params) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout aguardando resposta MCP para ${method}`));
      }, 8000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async function close() {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Cliente MCP encerrado'));
    }
    pending.clear();
    try {
      child.stdin.end();
    } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    fs.rmSync(emptyHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  return { send, close };
}

test('initialize e tools/list respeitam modo auto (36 tools) e modo plan (10 tools)', async () => {
  const autoClient = createMcpClient({ APO_ACCESS: 'auto' });
  try {
    const init = await autoClient.send('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.serverInfo.name, 'apotheosys-ide');
    const listed = await autoClient.send('tools/list', {});
    const names = listed.result.tools.map((t) => t.name);
    assert.equal(names.length, 36);
    assert.ok(names.includes('ide_state'));
    assert.ok(names.includes('ide_layout'));
    assert.ok(names.includes('ide_editor_edit'));
    assert.ok(names.includes('ide_terminal_run'));
    assert.ok(names.includes('ide_window'));
  } finally {
    await autoClient.close();
  }

  const planClient = createMcpClient({ APO_ACCESS: 'plan' });
  try {
    const listed = await planClient.send('tools/list', {});
    const names = listed.result.tools.map((t) => t.name);
    assert.equal(names.length, 10);
    assert.deepEqual(new Set(names), new Set([
      'ide_state',
      'ide_editor_read',
      'ide_diagnostics',
      'ide_symbols',
      'ide_terminal_list',
      'ide_config_get',
      'ide_debug_breakpoints',
      'ide_command',
      'ide_theme',
      'ide_window',
    ]));
    assert.equal(names.includes('ide_editor_edit'), false);
    assert.equal(names.includes('ide_terminal_run'), false);
    assert.equal(names.includes('ide_layout'), false);
  } finally {
    await planClient.close();
  }
});

test('modo plan bloqueia ferramentas e ações de escrita em tools/call sem chamar a ponte', async () => {
  const bridge = await startMockBridge((action) => ({ okAction: action }));
  const client = createMcpClient({
    APO_ACCESS: 'plan',
    APO_IDE_URL: bridge.url,
    APO_IDE_TOKEN: bridge.token,
  });
  try {
    const editRes = await client.send('tools/call', {
      name: 'ide_editor_edit',
      arguments: { edits: [{ path: 'a.js', newText: 'x', replaceAll: true }] },
    });
    assert.ok(editRes.error || (editRes.result && editRes.result.isError));

    const runRes = await client.send('tools/call', {
      name: 'ide_terminal_run',
      arguments: { command: 'echo oi' },
    });
    assert.ok(runRes.error || (runRes.result && runRes.result.isError));

    const layoutRes = await client.send('tools/call', {
      name: 'ide_layout',
      arguments: { target: 'sidebar', action: 'hide' },
    });
    assert.ok(layoutRes.error || (layoutRes.result && layoutRes.result.isError));

    const winWrite = await client.send('tools/call', {
      name: 'ide_window',
      arguments: { action: 'reload' },
    });
    assert.equal(winWrite.result.isError, true);
    assert.match(winWrite.result.content[0].text, /bloqueada/i);

    const cmdWrite = await client.send('tools/call', {
      name: 'ide_command',
      arguments: { command: 'workbench.action.closeAllEditors' },
    });
    assert.equal(cmdWrite.result.isError, true);
    assert.match(cmdWrite.result.content[0].text, /bloqueada/i);

    assert.equal(bridge.requests.length, 0);

    const readRes = await client.send('tools/call', {
      name: 'ide_state',
      arguments: {},
    });
    assert.equal(readRes.result.isError, false);
    assert.equal(JSON.parse(readRes.result.content[0].text).okAction, 'ide_state');
    assert.equal(bridge.requests.length, 1);
  } finally {
    await client.close();
    await bridge.close();
  }
});

test('chamadas reais ide_state, ide_diagnostics, ide_layout e ide_window enviam Bearer token e formatam resposta', async () => {
  const bridge = await startMockBridge((action, params) => {
    if (action === 'ide_state') return { workspaceFolders: [{ name: 'app', path: 'C:/app' }], diagnostics: { errors: 1, total: 1 } };
    if (action === 'ide_diagnostics') return { total: 1, shown: 1, items: [{ path: 'C:/app/index.js', line: 4, severity: params.severity || 'error', message: 'Erro sintático' }] };
    if (action === 'ide_layout') return { target: params.target, action: params.action, applied: true };
    if (action === 'ide_window') return { appName: 'Apotheosys IDE', focused: true, action: params.action || 'info' };
    throw new Error(`Ação inesperada: ${action}`);
  });
  const client = createMcpClient({
    APO_ACCESS: 'auto',
    APO_IDE_URL: bridge.url,
    APO_IDE_TOKEN: bridge.token,
  });
  try {
    const stateRes = await client.send('tools/call', { name: 'ide_state', arguments: {} });
    assert.equal(stateRes.result.isError, false);
    assert.equal(JSON.parse(stateRes.result.content[0].text).workspaceFolders[0].name, 'app');

    const diagRes = await client.send('tools/call', { name: 'ide_diagnostics', arguments: { severity: 'error' } });
    assert.equal(diagRes.result.isError, false);
    assert.equal(JSON.parse(diagRes.result.content[0].text).items[0].message, 'Erro sintático');

    const layoutRes = await client.send('tools/call', { name: 'ide_layout', arguments: { target: 'sidebar', action: 'hide' } });
    assert.equal(layoutRes.result.isError, false);
    assert.deepEqual(JSON.parse(layoutRes.result.content[0].text), { target: 'sidebar', action: 'hide', applied: true });

    const winRes = await client.send('tools/call', { name: 'ide_window', arguments: { action: 'info' } });
    assert.equal(winRes.result.isError, false);
    assert.equal(JSON.parse(winRes.result.content[0].text).appName, 'Apotheosys IDE');

    assert.equal(bridge.requests.length, 4);
    for (const req of bridge.requests) {
      assert.equal(req.auth, `Bearer ${bridge.token}`);
      assert.equal(req.url, '/rpc');
      assert.equal(req.method, 'POST');
    }
  } finally {
    await client.close();
    await bridge.close();
  }
});

test('prioridade de descoberta: APO_IDE_NATIVE_URL vence APO_IDE_URL e faz fallback em 404', async () => {
  const nativeBridge = await startMockBridge((action) => {
    if (action === 'ide_window') return { source: 'native', appName: 'Apotheosys IDE' };
    return { __status: 404, payload: { ok: false, error: `Ação desconhecida: ${action}` } };
  });
  const extBridge = await startMockBridge((action) => ({ source: 'extension', action }));

  const client = createMcpClient({
    APO_ACCESS: 'auto',
    APO_IDE_NATIVE_URL: nativeBridge.url,
    APO_IDE_NATIVE_TOKEN: nativeBridge.token,
    APO_IDE_URL: extBridge.url,
    APO_IDE_TOKEN: extBridge.token,
  });
  try {
    const winRes = await client.send('tools/call', { name: 'ide_window', arguments: { action: 'info' } });
    assert.equal(winRes.result.isError, false);
    assert.equal(JSON.parse(winRes.result.content[0].text).source, 'native');
    assert.equal(nativeBridge.requests.length, 1);
    assert.equal(nativeBridge.requests[0].auth, `Bearer ${nativeBridge.token}`);
    assert.equal(extBridge.requests.length, 0);

    const stateRes = await client.send('tools/call', { name: 'ide_state', arguments: {} });
    assert.equal(stateRes.result.isError, false);
    assert.equal(JSON.parse(stateRes.result.content[0].text).source, 'extension');
    assert.equal(nativeBridge.requests.length, 2);
    assert.equal(extBridge.requests.length, 1);
    assert.equal(extBridge.requests[0].auth, `Bearer ${extBridge.token}`);
  } finally {
    await client.close();
    await nativeBridge.close();
    await extBridge.close();
  }
});

test('orchestratorPrompt com ideControl inclui seção apotheosys-ide sem travessão', () => {
  const withIde = orchestratorPrompt({
    cwd: 'C:/proj',
    lead: 'claude',
    helpers: { gemini: true },
    access: { level: 'auto' },
    ideControl: true,
  });
  assert.match(withIde, /## Controle total da IDE \(servidor "apotheosys-ide"\)/);
  assert.match(withIde, /ide_state/);
  assert.match(withIde, /ide_layout/);
  assert.match(withIde, /ide_editor_edit/);
  assert.match(withIde, /ide_diagnostics/);
  assert.match(withIde, /ide_editor_diff/);
  assert.match(withIde, /ide_terminal_run/);
  assert.match(withIde, /ide_debug_start/);
  assert.match(withIde, /ide_command/);
  assert.match(withIde, /ide_config_set/);
  assert.equal(DASH_RE.test(withIde), false);

  const withoutIde = orchestratorPrompt({
    cwd: 'C:/proj',
    lead: 'claude',
    access: { level: 'auto' },
  });
  assert.doesNotMatch(withoutIde, /apotheosys-ide/);
  assert.equal(DASH_RE.test(withoutIde), false);
});

test('todos os servidores MCP expoem inputSchema valido para Gemini (arrays com items tipados e sem campos invalidos)', async () => {
  const VALID_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
  const FORBIDDEN = ['additionalProperties', '$schema', 'anyOf', 'oneOf', 'allOf', 'prefixItems'];
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-schema-test-'));

  function assertGeminiSchema(node, loc) {
    assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${loc}: schema deve ser objeto`);
    assert.equal(typeof node.type, 'string', `${loc}: faltou type`);
    assert.ok(VALID_TYPES.has(node.type), `${loc}: type invalido (${node.type})`);
    for (const key of FORBIDDEN) {
      assert.equal(key in node, false, `${loc}: contem campo incompativel ${key}`);
    }
    if (node.type === 'array') {
      assert.ok(node.items && typeof node.items === 'object' && !Array.isArray(node.items), `${loc}: array sem items`);
      assertGeminiSchema(node.items, `${loc}.items`);
    }
    if (node.type === 'object' && node.properties) {
      assert.equal(typeof node.properties, 'object');
      for (const [k, v] of Object.entries(node.properties)) {
        assertGeminiSchema(v, `${loc}.properties.${k}`);
      }
    }
  }

  function listToolsOf(scriptName, extraEnv) {
    return new Promise((resolve, reject) => {
      const child = cp.spawn(process.execPath, [path.join(__dirname, '..', 'mcp', scriptName)], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...extraEnv },
      });
      let buf = '';
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        reject(new Error(`Timeout listando tools de ${scriptName}`));
      }, 8000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            clearTimeout(timer);
            try {
              child.kill();
            } catch {}
            resolve(msg.result.tools);
            return;
          }
        }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n');
    });
  }

  try {
    const servers = [
      ['ide-control-server.mjs', { APO_ACCESS: 'auto' }],
      ['apotheosys-server.mjs', { APO_CWD: path.join(__dirname, '..'), APO_STORAGE: storage, APO_ACCESS: 'auto', APO_MEMORY: '1', APO_MEMORY_AUTOSAVE: '1', APO_SKILLS: '1', APO_SELF: '1' }],
      ['claude-bridge.mjs', {}],
      ['codex-bridge.mjs', {}],
      ['gemini-agy.mjs', {}],
    ];
    for (const [script, env] of servers) {
      const tools = await listToolsOf(script, env);
      assert.ok(tools.length > 0, `${script} deve expor ferramentas`);
      for (const tool of tools) {
        assertGeminiSchema(tool.inputSchema, `${script}:${tool.name}`);
      }
    }
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('ide_config_set converte literais JSON em string e preserva strings comuns e valores tipados', async () => {
  const bridge = await startMockBridge((action, params) => ({ action, params }));
  const client = createMcpClient({
    APO_ACCESS: 'auto',
    APO_IDE_URL: bridge.url,
    APO_IDE_TOKEN: bridge.token,
  });
  try {
    await client.send('tools/call', { name: 'ide_config_set', arguments: { section: 'editor', key: 'fontSize', value: '14' } });
    await client.send('tools/call', { name: 'ide_config_set', arguments: { section: 'editor', key: 'minimap.enabled', value: 'false' } });
    await client.send('tools/call', { name: 'ide_config_set', arguments: { section: 'workbench', key: 'colorTheme', value: 'Apotheosys Dark' } });
    await client.send('tools/call', { name: 'ide_config_set', arguments: { section: 'editor', key: 'tabSize', value: 2 } });
    await client.send('tools/call', { name: 'ide_config_set', arguments: { section: 'files', key: 'exclude', value: '{"dist":true}' } });
    assert.deepEqual(
      bridge.requests.map((r) => r.body.params.value),
      [14, false, 'Apotheosys Dark', 2, { dist: true }]
    );
  } finally {
    await client.close();
    await bridge.close();
  }
});

test('sanitizeSchema corrige arrays sem items, items vazio, campo sem type e additionalProperties', async () => {
  const { sanitizeSchema } = await import('../mcp/lib/server.mjs');
  const fixed = sanitizeSchema({
    type: 'object',
    additionalProperties: false,
    properties: {
      a: { type: 'array' },
      b: { type: 'array', items: {} },
      c: { description: 'qualquer valor' },
      d: { type: 'object', additionalProperties: { type: 'string' } },
      e: { type: ['string', 'null'] },
    },
  });
  assert.deepEqual(fixed, {
    type: 'object',
    properties: {
      a: { type: 'array', items: { type: 'string' } },
      b: { type: 'array', items: { type: 'string' } },
      c: { description: 'qualquer valor', type: 'string' },
      d: { type: 'object' },
      e: { type: 'string' },
    },
  });
});

test('ide-control-server lê bridge.json sem precisar de tokens em env e respeita APO_IDE_NATIVE=0', async () => {
  const nativeBridge = await startMockBridge((action) => ({ source: 'native-file', action }));
  const extBridge = await startMockBridge((action) => ({ source: 'extension', action }));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-bridge-home-'));
  const bridgeDir = path.join(home, '.apotheosys-ide');
  fs.mkdirSync(bridgeDir, { recursive: true });
  fs.writeFileSync(
    path.join(bridgeDir, 'bridge.json'),
    JSON.stringify({ url: nativeBridge.url, token: nativeBridge.token, pid: process.pid, startedAt: Date.now() })
  );

  const clientNative = createMcpClient({
    APO_ACCESS: 'auto',
    HOME: home,
    USERPROFILE: home,
    APO_IDE_URL: extBridge.url,
    APO_IDE_TOKEN: extBridge.token,
  });
  const clientDisabled = createMcpClient({
    APO_ACCESS: 'auto',
    APO_IDE_NATIVE: '0',
    HOME: home,
    USERPROFILE: home,
    APO_IDE_URL: extBridge.url,
    APO_IDE_TOKEN: extBridge.token,
  });
  try {
    const res1 = await clientNative.send('tools/call', { name: 'ide_window', arguments: { action: 'info' } });
    assert.equal(res1.result.isError, false);
    assert.equal(JSON.parse(res1.result.content[0].text).source, 'native-file');
    assert.equal(nativeBridge.requests.length, 1);
    assert.equal(extBridge.requests.length, 0);

    const res2 = await clientDisabled.send('tools/call', { name: 'ide_window', arguments: { action: 'info' } });
    assert.equal(res2.result.isError, false);
    assert.equal(JSON.parse(res2.result.content[0].text).source, 'extension');
    assert.equal(extBridge.requests.length, 1);
  } finally {
    await clientNative.close();
    await clientDisabled.close();
    await nativeBridge.close();
    await extBridge.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
