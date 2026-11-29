'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { CATALOG, getProvider, AiConnectStore, guide, checkProvider } = require('../ai-catalog');
const { orchestratorPrompt } = require('../orchestrator/prompt');

const DASH_RE = /[\u2013\u2014]/;

test('catalogo cobre os provedores esperados e nao guarda segredos', () => {
  const ids = CATALOG.map((p) => p.id);
  ['claude', 'gemini', 'gpt', 'openai', 'openrouter', 'openai-compatible', 'ollama'].forEach((i) => assert.ok(ids.includes(i), i));
  CATALOG.forEach((p) => {
    assert.ok(p.name && p.auth && p.install.length && p.engine, p.id);
    assert.equal(DASH_RE.test(JSON.stringify(p)), false, p.id);
    assert.ok(!/sk-[A-Za-z0-9]{10,}/.test(JSON.stringify(p)));
  });
  assert.equal(getProvider('openai').secretName, 'OPENAI_API_KEY');
  assert.equal(getProvider('nada'), null);
  assert.match(guide(getProvider('openai')).askUser[0], /vault_request/);
});

test('AiConnectStore valida e persiste configuracao nao secreta', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-ai-'));
  const store = new AiConnectStore(dir);
  const r = store.save('openrouter', { settings: { model: 'x/y' } });
  assert.equal(r.secretName, 'OPENROUTER_API_KEY');
  assert.equal(store.get('openrouter').settings.baseUrl, 'https://openrouter.ai/api/v1');
  assert.throws(() => store.save('openai', { secretName: 'minha chave' }), /nome do segredo/);
  assert.throws(() => store.save('openai-compatible', {}), /baseUrl/);
  assert.throws(() => store.save('xyz', {}), /não existe/);
  assert.equal(store.save('ollama', {}).secretName, null);
  assert.ok(store.remove('ollama'));
});

test('checkProvider por chave exige configuracao gravada', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-ai-'));
  const store = new AiConnectStore(dir);
  const p = getProvider('openai');
  assert.equal((await checkProvider(p, store)).ok, false);
  store.save('openai', {});
  assert.equal((await checkProvider(p, store)).ok, true);
});

test('checkProvider de CLI ausente informa instalacao', async () => {
  const r = await checkProvider(getProvider('ollama'), null, { exe: 'apo-nao-existe-xyz', timeoutMs: 5000 });
  assert.equal(r.installed, false);
  assert.match(r.detail, /não encontrado/);
});

test('prompt traz auto aperfeicoamento, segredos e onboarding', () => {
  const p = orchestratorPrompt({ cwd: 'C:/p', lead: 'claude', helpers: {}, access: { level: 'auto' }, kb: { selfOn: true }, ideControl: true });
  assert.match(p, /## Auto aperfeiçoamento da IDE/);
  assert.match(p, /ui_panel_upsert/);
  assert.match(p, /ide_native/);
  assert.match(p, /ide_config_set/);
  // a conexão é pela interface; o chat só conduz se o usuário pedir ajuda
  assert.match(p, /botão "Conectar outra IA" na Central/);
  assert.match(p, /só conduza pelo chat se o usuário pedir ajuda/);
  assert.match(p, /ai_connect_guide/);
  assert.match(p, /## Segredos/);
  assert.match(p, /vault_request/);
  assert.match(p, /secure_exec/);
  assert.equal(DASH_RE.test(p), false);
});

// manda as mensagens e só fecha o stdin depois de todas as respostas: fechar antes faz o servidor
// cancelar as chamadas ainda em andamento (comportamento certo dele, mas corrida no teste)
function askServer(msgs, env) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(process.execPath, [path.join(__dirname, '..', 'mcp', 'apotheosys-server.mjs')], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
    const by = {};
    const want = msgs.filter((m) => m.id !== undefined).length;
    let buf = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('servidor não respondeu tudo em 30s: ' + JSON.stringify(Object.keys(by))));
    }, 30000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.id !== undefined) by[m.id] = m;
      }
      if (Object.keys(by).length >= want) {
        clearTimeout(timer);
        child.stdin.end();
        resolve(by);
      }
    });
    child.stdin.write(msgs.map((m) => JSON.stringify(m)).join('\n') + '\n');
  });
}

test('servidor expoe ai_* e grava configuracao', async () => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-st-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-cwd-'));
  const msgs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ai_providers', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ai_connect_guide', arguments: { provider: 'openai' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ai_connect_save', arguments: { provider: 'openai', settings: { model: 'm' } } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'ai_connect_check', arguments: { provider: 'openai' } } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'ai_connect_save', arguments: { provider: 'openai', secretName: 'ruim nome' } } },
  ];
  const by = await askServer(msgs, { APO_STORAGE: storage, APO_CWD: cwd, APO_ACCESS: 'auto' });
  const names = by[2].result.tools.map((t) => t.name);
  ['ai_providers', 'ai_connect_guide', 'ai_connect_check', 'ai_connect_save'].forEach((n) => assert.ok(names.includes(n), n));
  assert.match(by[3].result.content[0].text, /openrouter/);
  assert.match(by[4].result.content[0].text, /OPENAI_API_KEY/);
  assert.match(by[5].result.content[0].text, /gravada/);
  assert.match(by[6].result.content[0].text, /"ok": true/);
  assert.equal(by[7].result.isError, true);
  assert.ok(fs.existsSync(path.join(storage, 'ai-providers.json')));
});
