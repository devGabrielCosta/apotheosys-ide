'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { redactSecrets, cleanText } = require('../usage-insights');
const { extractJson } = require('../ai-quick');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function loadWatcherWithFakeHome(fakeHome) {
  const modPath = require.resolve('../engines/agy-subagents');
  const origHomedir = os.homedir;
  delete require.cache[modPath];
  os.homedir = () => fakeHome;
  try {
    return require(modPath);
  } finally {
    os.homedir = origHomedir;
    delete require.cache[modPath];
  }
}

test('usage-insights: redige segredos sinteticos e preserva JSX/HTML real em cleanText', () => {
  const fakeBearer = 'Bearer ' + 'AbCdEf0123456789' + 'ZyXwVu987654';
  const fakeApiKey = ['sk', 'test', '1234567890abcdef12345678'].join('-');
  const fakeJwt = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0', 'sig' + 'nature1234567890'].join('.');
  const fakeJson = JSON.stringify({ ['pass' + 'word']: 'valor' + 'Secreto' + '2026', usuario: 'maria' });

  const sample = `Header ${fakeBearer} chave ${fakeApiKey} jwt ${fakeJwt} json ${fakeJson}`;
  const redacted = redactSecrets(sample);

  assert.equal(redacted.includes('AbCdEf0123456789'), false);
  assert.equal(redacted.includes('1234567890abcdef12345678'), false);
  assert.equal(redacted.includes('hbGciOiJIUzI1NiJ9'), false);
  assert.equal(redacted.includes('valorSecreto2026'), false);
  assert.ok(redacted.includes('Bearer [segredo]'));
  assert.ok(redacted.includes('"usuario":"maria"'));

  const rawPrompt = [
    '<system-reminder>ignorar isso</system-reminder>',
    '<ide_opened_file>arquivo.js</ide_opened_file>',
    'Ajustar <Button variant="primary">Salvar</Button> dentro de <div className="box">ok</div>',
    '<pasted_content>bloco colado</pasted_content>',
    `com ${fakeApiKey}`,
  ].join(' ');
  const cleaned = cleanText(rawPrompt);
  assert.equal(cleaned.includes('ignorar isso'), false);
  assert.equal(cleaned.includes('arquivo.js'), false);
  assert.ok(cleaned.includes('<Button variant="primary">Salvar</Button>'));
  assert.ok(cleaned.includes('<div className="box">ok</div>'));
  assert.ok(cleaned.includes('[colou um texto]'));
  assert.ok(cleaned.includes('[segredo]'));
});

test('ai-quick: extractJson trata bloco fenced json e chaves aninhadas em strings', () => {
  const fenced = [
    'Aqui esta a resposta solicitada:',
    '```json',
    '{"valida": true, "meta": {"modelo": "x {y} } {", "niveis": {"profundo": 2}}, "lista": [1, 2]}',
    '```',
    'Fim.',
  ].join('\n');
  const parsedFenced = extractJson(fenced);
  assert.deepEqual(parsedFenced, {
    valida: true,
    meta: { modelo: 'x {y} } {', niveis: { profundo: 2 } },
    lista: [1, 2],
  });

  const inlineWithBraces = 'Prefixo {invalido} resultado: {"ok": true, "texto": "chaves } { \\"escapadas\\""} sufixo';
  const parsedInline = extractJson(inlineWithBraces);
  assert.deepEqual(parsedInline, { ok: true, texto: 'chaves } { "escapadas"' });

  assert.equal(extractJson('texto sem objeto algum'), null);
});

test('agy-subagents: leitura incremental por byteOffset e reset ao truncar arquivo', () => {
  const fakeHome = makeTempDir('apo-agy-home-');
  const origReadSync = fs.readSync;
  try {
    const { AgySubagentWatcher, BRAIN } = loadWatcherWithFakeHome(fakeHome);
    const subId = 'sub-inc-1';
    const logFile = path.join(BRAIN, subId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });

    const line1 = JSON.stringify({
      type: 'USER_INPUT',
      created_at: '2026-11-20T10:00:00Z',
    });
    const line2 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-20T10:00:05Z',
      model: 'gemini-4-hydrogen-tiered-high',
      input_tokens: 100,
      output_tokens: 50,
      tool_calls: [{ name: 'read_file', args: { Path: 'src/app.js' } }],
    });
    fs.writeFileSync(logFile, `${line1}\n${line2}\n`);

    const watcher = new AgySubagentWatcher({ parentId: 'parent-1', onChange: () => {} });
    const r1 = watcher.transcript(subId);
    assert.equal(r1.steps, 2);
    assert.equal(r1.context, 150);
    assert.equal(r1.activity, 'read_file: src/app.js');
    assert.equal(r1.finished, false);
    // o modelo que rodou de fato, legível no painel de agentes
    assert.equal(r1.model, 'Gemini 4 Hydrogen (High)');
    // os nomes iguais aos de "agy models"
    const { modelLabel } = require('../engines/agy-subagents');
    assert.equal(modelLabel('gemini-pro-orchestrator-neon'), 'Orchestrator (Neon)');
    assert.equal(modelLabel('gemini-pro-orchestrator'), 'Orchestrator (Carbon)');
    assert.equal(modelLabel('gemini-4-carbon-medium'), 'Gemini 4 Carbon (Medium)');
    assert.equal(modelLabel('gemini-4-neon-xhigh'), 'Gemini 4 Neon (XHigh)');
    assert.equal(modelLabel('gemini-3.8-flash-low'), 'Gemini 3.8 Flash (Low)');
    assert.equal(modelLabel('claude-opus-5-5-high'), 'Claude Opus 5.5 (High)');

    const offsetAfterFirst = watcher.cache.get(subId).offset;
    assert.equal(offsetAfterFirst, fs.statSync(logFile).size);

    const r1Cached = watcher.transcript(subId);
    assert.strictEqual(r1Cached, r1);

    const line3 = JSON.stringify({
      type: 'TOOL_RESULT',
      created_at: '2026-11-20T10:00:07Z',
    });
    const line4 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-20T10:00:10Z',
      input_tokens: 200,
      cache_read_tokens: 40,
      output_tokens: 60,
      content: 'trabalho concluido',
    });
    fs.appendFileSync(logFile, `${line3}\n${line4}\n`);

    const readPositions = [];
    fs.readSync = function patchedReadSync(fd, buffer, offset, length, position) {
      readPositions.push(position);
      return origReadSync.call(fs, fd, buffer, offset, length, position);
    };

    const r2 = watcher.transcript(subId);
    fs.readSync = origReadSync;

    assert.ok(readPositions.length > 0);
    assert.equal(readPositions[0], offsetAfterFirst);
    assert.equal(r2.steps, 4);
    assert.equal(r2.context, 300);
    assert.equal(r2.finished, true);
    assert.equal(r2.finalText, 'trabalho concluido');
    assert.equal(watcher.cache.get(subId).offset, fs.statSync(logFile).size);

    const truncatedLine = JSON.stringify({
      type: 'USER_INPUT',
      created_at: '2026-11-20T11:00:00Z',
    });
    fs.writeFileSync(logFile, `${truncatedLine}\n`);

    const r3 = watcher.transcript(subId);
    assert.equal(r3.steps, 1);
    assert.equal(r3.finished, false);
    assert.equal(watcher.cache.get(subId).offset, fs.statSync(logFile).size);
  } finally {
    fs.readSync = origReadSync;
    fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('agy-subagents: diferencia subagente concluido (mesmo apos kill de limpeza) de encerrado e de erro', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-agysub-st-'));
  try {
    delete require.cache[require.resolve('../engines/agy-subagents')];
    const origHome = os.homedir;
    os.homedir = () => fakeHome;
    let AgySubagentWatcher;
    let BRAIN;
    try {
      ({ AgySubagentWatcher, BRAIN } = require('../engines/agy-subagents'));
    } finally {
      os.homedir = origHome;
    }

    const parentId = 'parent-st-1';
    const subDir = path.join(BRAIN, parentId, '.system_generated', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });

    const writeSub = (id, role, state, events) => {
      fs.writeFileSync(
        path.join(subDir, `${id}.json`),
        JSON.stringify({ conversationId: id, subagentDescriptor: { typeName: 'research', role }, state, spawnStepIndex: 1 })
      );
      const logDir = path.join(BRAIN, id, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    };

    writeSub('sub-done-cleaned', 'Mapeador Front', 'SUBAGENT_STATE_KILLED', [
      { type: 'PLANNER_RESPONSE', created_at: '2026-11-24T10:00:00Z', tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: 'ok' } }] },
      { type: 'PLANNER_RESPONSE', created_at: '2026-11-24T10:01:00Z', content: 'Pronto.' },
    ]);

    writeSub('sub-stopped-mid', 'Construtor Interrompido', 'SUBAGENT_STATE_KILLED', [
      { type: 'PLANNER_RESPONSE', created_at: '2026-11-24T10:00:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
    ]);

    writeSub('sub-real-error', 'Agente Com Falha', 'SUBAGENT_STATE_ALIVE', [
      { type: 'ERROR_MESSAGE', created_at: '2026-11-24T10:00:00Z' },
    ]);

    const watcher = new AgySubagentWatcher({ parentId, onChange: () => {} });
    const snap = watcher.snapshot();
    const byId = Object.fromEntries(snap.map((x) => [x.id, x.status]));
    assert.equal(byId['sub-done-cleaned'], 'done');
    assert.equal(byId['sub-stopped-mid'], 'killed');
    assert.equal(byId['sub-real-error'], 'failed');
  } finally {
    delete require.cache[require.resolve('../engines/agy-subagents')];
    fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
