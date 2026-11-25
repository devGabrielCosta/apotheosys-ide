'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');

const shownPrompts = [];
let nextInput;
const vscodeMock = {
  window: {
    showInputBox: async (opts) => {
      shownPrompts.push(opts);
      return nextInput;
    },
  },
  workspace: { workspaceFolders: [], registerTextDocumentContentProvider: () => ({ dispose() {} }) },
  DiagnosticSeverity: {},
  EventEmitter: class {
    constructor() {
      this.event = () => {};
    }
    dispose() {}
  },
};
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, ...rest);
};

const { Vault, validateName } = require('../vault');
const { redactText, variantsOf } = require('../lib/redact');
const { runSecure, pickShell } = require('../lib/secure-exec');
const { IdeBridge } = require('../ide-bridge');

function makeContext() {
  const store = new Map();
  const state = new Map();
  return {
    store,
    state,
    secrets: {
      get: async (k) => store.get(k),
      store: async (k, v) => void store.set(k, v),
      delete: async (k) => void store.delete(k),
    },
    globalState: {
      get: (k) => state.get(k),
      update: async (k, v) => void state.set(k, v),
    },
  };
}

const NODE = process.execPath;
const SECRET = 'S3cr3t-Value/with+chars==';

test('validateName aceita A-Z0-9_ e rejeita o resto', () => {
  assert.equal(validateName('AWS_KEY_1'), 'AWS_KEY_1');
  for (const bad of ['', 'aws_key', 'A B', 'A-B', 'A.B', 'A'.repeat(65), '../X', 'A\nB', null]) {
    assert.throws(() => validateName(bad), /inválido/);
  }
});

test('Vault guarda valores no SecretStorage e metadados no globalState sem vazar', async () => {
  const ctx = makeContext();
  const vault = new Vault(ctx);
  assert.deepEqual(await vault.list(), []);
  await vault.set('TOKEN', SECRET, 'token de teste');
  assert.equal(await vault.has('TOKEN'), true);
  assert.equal(await vault.has('OUTRO'), false);
  const listed = await vault.list();
  assert.equal(listed.length, 1);
  assert.deepEqual(Object.keys(listed[0]).sort(), ['description', 'name', 'updatedAt']);
  assert.equal(JSON.stringify([...ctx.state.entries()]).includes(SECRET), false);
  assert.equal(JSON.stringify(listed).includes(SECRET), false);
  await assert.rejects(() => vault.set('curto', 'x'), /inválido/);
  await assert.rejects(() => vault.set('CURTO', 'abc'), /ao menos/);
  const env = await vault.resolveEnv({ MY_VAR: 'secret:TOKEN' });
  assert.deepEqual(env, { MY_VAR: SECRET });
  await assert.rejects(() => vault.resolveEnv({ X: 'secret:NAOEXISTE' }), (e) => !e.message.includes(SECRET) && /NAOEXISTE/.test(e.message));
  await assert.rejects(() => vault.resolveEnv({ 'bad var': 'TOKEN' }), /variável/);
  assert.deepEqual(await vault.delete('TOKEN'), { deleted: true });
  assert.equal(await vault.has('TOKEN'), false);
  assert.deepEqual(await vault.list(), []);
});

test('requestFromUser usa showInputBox com password e nunca devolve o valor', async () => {
  const vault = new Vault(makeContext());
  nextInput = 'valor-digitado-123';
  const res = await vault.requestFromUser('DB_PASS', 'senha do banco');
  assert.deepEqual(res, { saved: true });
  assert.equal(shownPrompts[shownPrompts.length - 1].password, true);
  assert.equal(await vault.has('DB_PASS'), true);
  nextInput = undefined;
  assert.deepEqual(await vault.requestFromUser('DB_PASS2', 'x'), { saved: false, cancelled: true });
  assert.equal(await vault.has('DB_PASS2'), false);
  await assert.rejects(() => vault.requestFromUser('minusculo', 'x'), /inválido/);
});

test('redactText troca valor, base64, base64url, url-encoded e hex por ***NOME***', () => {
  const secrets = [{ name: 'TOKEN', value: SECRET }];
  const b64 = Buffer.from(SECRET).toString('base64');
  const b64url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  const samples = [SECRET, b64, b64url, encodeURIComponent(SECRET), Buffer.from(SECRET).toString('hex')];
  for (const s of samples) {
    const out = redactText(`antes ${s} depois`, secrets);
    assert.equal(out, 'antes ***TOKEN*** depois');
  }
  const embedded = Buffer.from(`user:${SECRET}:x`).toString('base64');
  assert.equal(redactText(embedded, secrets).includes('***TOKEN***'), true);
  assert.equal(redactText('nada a esconder', secrets), 'nada a esconder');
  assert.ok(variantsOf('abc').length === 0 || variantsOf('abc').every((v) => v.length >= 4));
});

test('redactText cobre segredos multilinha linha a linha', () => {
  const pem = '-----BEGIN KEY-----\nAAAABBBBCCCCDDDD\n-----END KEY-----';
  const out = redactText('linha: AAAABBBBCCCCDDDD fim', [{ name: 'PEM', value: pem }]);
  assert.equal(out, 'linha: ***PEM*** fim');
});

function fakeVault(values) {
  return {
    async resolveEnv(mapping) {
      const out = {};
      for (const k of Object.keys(mapping)) {
        const name = String(mapping[k]).replace(/^secret:/, '');
        if (!(name in values)) throw new Error(`Segredo "${name}" não existe no cofre.`);
        out[k] = values[name];
      }
      return out;
    },
    async allSecrets() {
      return Object.keys(values).map((name) => ({ name, value: values[name] }));
    },
  };
}

test('runSecure injeta segredo no env e redige a saída e o stderr', async () => {
  const vault = fakeVault({ TOKEN: SECRET });
  const res = await runSecure(
    {
      command: NODE,
      args: ['-e', 'console.log("v=" + process.env.MY_TOKEN); console.log(Buffer.from(process.env.MY_TOKEN).toString("base64")); console.error(process.env.MY_TOKEN); process.exit(3)'],
      env: { MY_TOKEN: 'secret:TOKEN', PLAIN: 'ok' },
    },
    vault
  );
  assert.equal(res.exitCode, 3);
  assert.equal(res.stdout.includes(SECRET), false);
  assert.equal(res.stderr.includes(SECRET), false);
  assert.match(res.stdout, /v=\*\*\*TOKEN\*\*\*/);
  assert.equal(res.stdout.includes(Buffer.from(SECRET).toString('base64')), false);
  assert.match(res.stderr, /\*\*\*TOKEN\*\*\*/);
  assert.deepEqual(res.redactedNames, ['TOKEN']);
});

test('runSecure redige segredo que nao foi injetado mas aparece na saida (env, printenv)', async () => {
  const vault = fakeVault({ A_KEY: 'valor-A-1234', B_KEY: 'valor-B-5678' });
  const res = await runSecure({ command: NODE, args: ['-e', 'console.log("valor-B-5678")'], env: { X: 'secret:A_KEY' } }, vault);
  assert.equal(res.stdout.trim(), '***B_KEY***');
});

test('runSecure resolve {{secret:NOME}} em args e input sem devolver o valor', async () => {
  const vault = fakeVault({ TOKEN: SECRET });
  const res = await runSecure(
    {
      command: NODE,
      args: ['-e', 'process.stdin.on("data",d=>console.log("in="+d)); console.log("arg="+process.argv[1])', '{{secret:TOKEN}}'],
      input: 'senha {{secret:TOKEN}}',
    },
    vault
  );
  assert.match(res.stdout, /arg=\*\*\*TOKEN\*\*\*/);
  assert.match(res.stdout, /in=senha \*\*\*TOKEN\*\*\*/);
  assert.equal(JSON.stringify(res).includes(SECRET), false);
});

test('runSecure em modo shell referencia o segredo via variavel de ambiente', async () => {
  const vault = fakeVault({ TOKEN: SECRET });
  const win = process.platform === 'win32';
  const res = await runSecure({ command: win ? 'echo {{secret:TOKEN}}' : 'echo "{{secret:TOKEN}}"', shell: win ? 'powershell' : 'sh' }, vault);
  assert.equal(res.stdout.includes(SECRET), false);
  assert.match(res.stdout, /\*\*\*TOKEN\*\*\*/);
  assert.ok(pickShell('default'));
  assert.ok(pickShell('true'));
  assert.equal(pickShell('false'), null);
});

test('runSecure falha com segredo inexistente sem vazar nada e respeita timeout e truncamento', async () => {
  const vault = fakeVault({ TOKEN: SECRET });
  await assert.rejects(() => runSecure({ command: NODE, args: [], env: { X: 'secret:FALTA' } }, vault), /FALTA/);
  await assert.rejects(() => runSecure({ command: NODE, args: ['{{secret:FALTA}}'] }, vault), /FALTA/);
  await assert.rejects(() => runSecure({ command: '' }, vault), /command/);
  await assert.rejects(() => runSecure({ command: NODE, shell: 'zsh9' }, vault), /Shell/);
  const slow = await runSecure({ command: NODE, args: ['-e', 'setTimeout(()=>{},20000)'], timeoutMs: 1000 }, vault);
  assert.equal(slow.timedOut, true);
  const big = await runSecure({ command: NODE, args: ['-e', 'process.stdout.write("x".repeat(500000))'], maxChars: 5000 }, vault);
  assert.equal(big.truncated, true);
  assert.ok(big.stdout.length < 6000);
});

test('runSecure com binario inexistente devolve spawnError redigido', async () => {
  const vault = fakeVault({ TOKEN: SECRET });
  const res = await runSecure({ command: 'comando-que-nao-existe-apo', args: [SECRET] }, vault);
  assert.equal(res.exitCode === 0, false);
  assert.equal(JSON.stringify(res).includes(SECRET), false);
});

test('IdeBridge expoe secret.* e exec.secure com token e sem vazar valores; ui.* exige registro', async () => {
  const ctx = makeContext();
  const vault = new Vault(ctx);
  await vault.set('TOKEN', SECRET, 'teste');
  const bridge = new IdeBridge({ getAccessLevel: () => 'auto', getCwd: () => path.resolve(__dirname, '..'), vault });
  const { url, token } = await bridge.start().catch(() => ({}));
  assert.ok(url, 'ponte deve iniciar com o mock do vscode');
  const rpc = (action, params, auth) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify({ action, params });
      const req = http.request(
        `${url}/rpc`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth === undefined ? `Bearer ${token}` : auth, 'Content-Length': Buffer.byteLength(body) } },
        (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(raw), raw }));
        }
      );
      req.on('error', reject);
      req.end(body);
    });
  try {
    assert.equal((await rpc('secret.list', {}, 'Bearer errado')).status, 401);
    const list = await rpc('secret.list', {});
    assert.equal(list.json.result.secrets[0].name, 'TOKEN');
    assert.equal(list.raw.includes(SECRET), false);

    const exec = await rpc('exec.secure', {
      command: NODE,
      args: ['-e', 'console.log(process.env.T)'],
      env: { T: 'secret:TOKEN' },
    });
    assert.equal(exec.status, 200);
    assert.equal(exec.raw.includes(SECRET), false);
    assert.match(exec.json.result.stdout, /\*\*\*TOKEN\*\*\*/);

    assert.equal((await rpc('secret.request', { name: 'minusculo' })).status, 400);
    nextInput = 'novo-valor-9999';
    const req = await rpc('secret.request', { name: 'NOVO', description: 'x' });
    assert.equal(req.json.result.saved, true);
    assert.equal(req.raw.includes('novo-valor-9999'), false);
    assert.equal((await rpc('secret.delete', { name: 'NOVO' })).json.result.deleted, true);

    const noUi = await rpc('ui.list', {});
    assert.equal(noUi.status, 400);
    assert.match(noUi.json.error, /UI/);

    const calls = [];
    bridge.setUiRegistry({
      list: () => [{ id: 'a' }],
      upsertPanel: (p) => (calls.push(['upsert', p]), { id: p.id }),
      removePanel: (id) => (calls.push(['remove', id]), { removed: true }),
      openPanel: (id) => (calls.push(['open', id]), { opened: true }),
    });
    assert.deepEqual((await rpc('ui.list', {})).json.result, [{ id: 'a' }]);
    assert.equal((await rpc('ui.upsertPanel', { id: 'p1', title: 'T' })).json.result.id, 'p1');
    await rpc('ui.removePanel', { id: 'p1' });
    await rpc('ui.openPanel', { id: 'p1' });
    assert.deepEqual(calls.map((c) => c[0]), ['upsert', 'remove', 'open']);

    bridge.getAccessLevel = () => 'plan';
    assert.equal((await rpc('exec.secure', { command: NODE })).status, 403);
    assert.equal((await rpc('secret.request', { name: 'X1' })).status, 403);
  } finally {
    bridge.dispose();
  }
});

test.after(() => {
  Module._load = originalLoad;
});
