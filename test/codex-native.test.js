'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const { PROVIDERS } = require('../providers');
const { CodexEngine, buildCodexArgs } = require('../engines/codex');
const { modelsFromChoices } = require('../engines/unified');
const { failureHint } = require('../lib/codex-policy');
const { normalizeText } = require('../lib/workspace-paths');
const { standaloneAnswer } = require('../lib/answer-context');
const { answerPrompt } = require('../orchestrator/prompt');

test('contexto pequeno só aceita contas autocontidas, nunca tarefa de código ou continuação', () => {
  for (const text of ['@gpt Quanto é 1 + 1? Responda somente 2, sem ferramentas.', '2 * 3', 'What is 4 / 2?']) assert.equal(standaloneAnswer(text), true, text);
  for (const text of ['Continue', '1 + 1 e edite app.js', 'Quanto é 1 + 1 no código anterior?', 'Explique o código', 'Corrija o bug', 'Traduza o arquivo', '1 + 1; apague tudo']) assert.equal(standaloneAnswer(text), false, text);
});

test('resposta isolada corta carga automática; tarefa seguinte restaura instruções, MCP e conversa', async t => {
  const { dir, exe } = fixture(t);
  const log = path.join(dir, 'calls.jsonl');
  const short = answerPrompt({ access: { level: 'ask' }, kb: { rules: [{ text: 'Não publicar sem autorização.' }] } });
  assert.match(short, /Não publicar sem autorização/);
  const engine = new CodexEngine({ exe, cwd: dir, systemPrompt: 'INSTRUCOES_COMPLETAS_DE_CODIGO', answerPrompt: short,
    mcpServers: [{ name: 'project', command: 'node', args: ['project.mjs'] }], env: { FAKE_CODEX_LOG: log },
    log: () => {}, onUpdate: () => {}, onExit: () => {} });
  t.after(() => engine.dispose());
  await engine.prompt([{ type: 'text', text: 'NOTA_DA_IDE' }, { type: 'text', text: 'Quanto é 1 + 1?', apotheosysAnswerOnly: true }]);
  assert.equal(engine.sessionId, null);
  await engine.prompt([{ type: 'text', text: 'Agora implemente o módulo.' }]);
  await engine.prompt([{ type: 'text', text: 'Continue os testes.' }]);
  const [simple, code, resumed] = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(simple.args.includes('memories.use_memories=false'));
  assert.ok(simple.args.includes('features.plugins=false'));
  assert.ok(!simple.args.some(s => s.includes('mcp_servers.project')));
  assert.doesNotMatch(simple.input, /INSTRUCOES_COMPLETAS_DE_CODIGO|NOTA_DA_IDE/);
  assert.match(simple.input, /Não publicar sem autorização/);
  assert.ok(!code.args.includes('resume'));
  assert.ok(!code.args.includes('memories.use_memories=false'));
  assert.ok(code.args.some(s => s.includes('mcp_servers.project')));
  assert.match(code.input, /INSTRUCOES_COMPLETAS_DE_CODIGO/);
  assert.match(code.input, /Conversa anterior/);
  assert.match(code.input, /Quanto é 1 \+ 1/);
  assert.ok(resumed.args.includes('resume'));
  assert.doesNotMatch(resumed.input, /Conversa anterior|INSTRUCOES_COMPLETAS_DE_CODIGO/);
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-native-'));
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'fake-codex.js'), path.join(dir, 'fake-codex.js'));
  const exe = path.join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  fs.writeFileSync(exe, process.platform === 'win32' ? '@echo off\r\nnode "%~dp0\\fake-codex.js" %*\r\n' : `#!/bin/sh\nexec "${process.execPath}" "${dir}/fake-codex.js" "$@"\n`, { mode: 0o755 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { dir, exe };
}

test('catálogo nativo lista famílias e esforços da conta sem adaptador ACP', async t => {
  const { exe } = fixture(t);
  const p = await PROVIDERS.gpt.detect(exe, {});
  assert.equal(p.status, 'connected');
  assert.equal(p.native, true);
  assert.equal(p.models.length, 3);
  assert.deepEqual(p.models[0].efforts, ['low', 'high', 'ultra']);
  assert.equal(p.models[0].defaultEffort, 'low');
  const tiers = modelsFromChoices(p.models).codex;
  assert.equal(tiers.rapido.model, 'gpt-6-luna');
  assert.equal(tiers.construcao.model, 'gpt-6.2-sol');
  assert.equal(tiers.critico.model, 'gpt-6.2-astra');
});

test('GPT envia imagem real, retoma thread e remove o anexo temporário', async t => {
  const { dir, exe } = fixture(t);
  const log = path.join(dir, 'calls.jsonl');
  const engine = new CodexEngine({ exe, cwd: dir, mode: 'auto', autonomy: 'auto', model: 'gpt-6.2-sol', effort: 'max', env: { FAKE_CODEX_LOG: log }, log: () => {}, onUpdate: () => {}, onExit: () => {} });
  t.after(() => engine.dispose());
  await engine.prompt([{ type: 'text', text: 'analise o anexo' }, { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }]);
  await engine.setModel('gpt-6-luna');
  await engine.setConfig('effort', 'low');
  await engine.prompt([{ type: 'text', text: 'continue' }]);
  const [first, second] = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(first.imageExists, [true]);
  assert.equal(fs.existsSync(first.images[0]), false);
  assert.equal(second.args[second.args.indexOf('resume') + 1], 'fake-thread-12345678');
  assert.ok(second.args.indexOf('approvals_reviewer="auto_review"') > second.args.indexOf('resume'));
  assert.ok(first.args.includes('model_reasoning_effort="max"'));
  assert.ok(second.args.includes('model_reasoning_effort="low"'));
  assert.equal(second.args[second.args.indexOf('-m') + 1], 'gpt-6-luna');
});

test('planejamento nunca solicita aprovação, inclusive ao retomar sessão automática', () => {
  const { args } = buildCodexArgs({ mode: 'auto', autonomy: 'planejar', resume: 'saved-thread' });
  assert.ok(args.includes('sandbox_mode="read-only"'));
  assert.ok(args.includes('approval_policy="never"'));
  assert.ok(!args.includes('approvals_reviewer="auto_review"'));
  assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.match(failureHint('authorization: approval request failed'), /Falha de aprovação/);
  assert.match(failureHint('Your access token could not be refreshed. Please log out and sign in again.'), /login/);
  assert.match(failureHint('3221225786'), /interrompido/);
});

test('mapeamento WSL é explícito e preserva caminhos no Windows', () => {
  const text = 'Leia `X:\\home\\dev\\repo\\app.js`';
  assert.equal(normalizeText(text, {}, 'linux'), text);
  assert.equal(normalizeText(text, { 'X:': '/' }, 'linux'), 'Leia `/home/dev/repo/app.js`');
  assert.equal(normalizeText(text, { 'X:': '/' }, 'win32'), text);
});

test('ponte GPT não repete tarefa após rejeição de aprovação nem pede novo login', async t => {
  const { dir, exe } = fixture(t);
  const log = path.join(dir, 'calls.jsonl');
  const catalog = [
    { value: 'gpt:gpt-6-luna', efforts: ['low', 'medium'] },
    { value: 'gpt:gpt-6.2-sol', efforts: ['low', 'medium', 'high'] },
    { value: 'gpt:gpt-6.2-astra', efforts: ['low', 'high'] },
  ];
  const child = cp.spawn(process.execPath, [path.join(__dirname, '..', 'mcp', 'codex-bridge.mjs')], { env: { ...process.env, CODEX_PATH: exe, CODEX_MODELS: JSON.stringify(catalog), APO_CWD: dir, APO_ACCESS: 'auto', FAKE_CODEX_LOG: log, FAKE_FAIL_RESUME: '1' } });
  t.after(() => child.kill());
  let buf = '', seq = 0;
  const pending = new Map();
  child.stdout.on('data', data => {
    buf += data;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const r = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (pending.has(r.id)) { pending.get(r.id)(r); pending.delete(r.id); }
    }
  });
  const call = (prompt = 'implemente o ajuste', mode = 'edit') => new Promise(resolve => {
    const id = ++seq; pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'ask_gpt', arguments: { prompt, mode, escalar: false } } }) + '\n');
  });
  assert.equal((await call()).result.isError, false);
  const failed = (await call()).result;
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /Falha de aprovação/);
  assert.doesNotMatch(failed.content[0].text, /Peça ao usuário para conectar/);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
  assert.equal((await call('audite a segurança do módulo', 'plan')).result.isError, false);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls[0].args[calls[0].args.indexOf('-m') + 1], 'gpt-6.2-sol');
  assert.ok(calls[0].args.includes('model_reasoning_effort="medium"'));
  assert.equal(calls[2].args[calls[2].args.indexOf('-m') + 1], 'gpt-6.2-astra');
  assert.ok(calls[2].args.includes('model_reasoning_effort="high"'));
});
