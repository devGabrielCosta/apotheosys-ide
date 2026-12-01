'use strict';
// Continuação automática: quando um agente em segundo plano termina, o Claude Code recebe o aviso e
// continua sozinho (sem pedido do usuário). Antes isso era descartado no modo unificado e virava
// texto solto no Claude direto; agora é uma resposta de verdade, com começo e fim.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ClaudeEngine } = require('../engines/claude');
const { UnifiedEngine } = require('../engines/unified');

function fakeClaude() {
  const eng = Object.create(ClaudeEngine.prototype);
  const ups = [];
  const writes = [];
  Object.assign(eng, {
    opts: { onUpdate: (u) => ups.push(u), log() {} },
    turn: null,
    pending: new Map(),
    subModels: new Map(),
    hidden: new Set(),
    ctxSize: 200000,
    write: (o) => writes.push(o),
    onStream() {},
    onAssistant() {},
  });
  return { eng, ups, writes };
}

test('Claude: resposta que começa sozinha tem começo e fim, e o pedido do usuário espera ela acabar', async () => {
  const { eng, ups, writes } = fakeClaude();
  // o agente em segundo plano terminou: o Claude Code começa a responder sem pedido nosso
  eng.handle({ type: 'stream_event', event: { type: 'message_start' } });
  eng.handle({ type: 'stream_event', event: { type: 'content_block_delta' } });
  assert.deepEqual(ups.filter((u) => u.sessionUpdate === 'autonomous_turn').map((u) => u.phase), ['start']);
  // eventos dos subagentes (com parent_tool_use_id) não abrem resposta nova
  assert.ok(eng.autoTurn);
  // o usuário manda algo bem nessa hora: o pedido espera, não sai junto
  let resolved = null;
  const p = eng.prompt([{ type: 'text', text: 'e aí?' }]).then((r) => (resolved = r));
  await new Promise((r) => setImmediate(r));
  assert.equal(writes.length, 0, 'o pedido saiu antes da resposta automática acabar');
  // fim da resposta automática
  eng.handle({ type: 'result', subtype: 'success', modelUsage: {} });
  const end = ups.find((u) => u.sessionUpdate === 'autonomous_turn' && u.phase === 'end');
  assert.ok(end && end.usage, 'faltou o fim com o gasto');
  await new Promise((r) => setImmediate(r));
  assert.equal(writes.length, 1, 'o pedido do usuário não saiu depois');
  assert.equal(writes[0].message.content[0].text, 'e aí?');
  // o resultado seguinte é o do pedido do usuário, não o da resposta automática
  eng.handle({ type: 'result', subtype: 'success', modelUsage: {} });
  await p;
  assert.equal(resolved.stopReason, 'end_turn');
});

test('Claude: se o processo cair no meio da resposta automática, ela fecha com erro e ninguém fica esperando', async () => {
  const { eng, ups, writes } = fakeClaude();
  eng.opts.onExit = () => {};
  eng.handle({ type: 'assistant', message: { content: [] } });
  const p = eng.prompt([{ type: 'text', text: 'oi' }]).catch((e) => e);
  eng.stderrTail = '';
  eng.onExit('código 1');
  const end = ups.find((u) => u.sessionUpdate === 'autonomous_turn' && u.phase === 'end');
  assert.match(end.error, /encerrou/);
  const r = await p;
  assert.match(String(r && r.message), /não está rodando/);
  assert.equal(writes.length, 0);
});

test('unificado: o que a IA faz sozinha chega no chat e entra no histórico do time', () => {
  const ups = [];
  const member = {};
  const u = new UnifiedEngine({ members: { claude: member }, onUpdate: (x) => ups.push(x) });
  u.member('claude');
  assert.equal(typeof member.onIdle, 'function');
  member.onIdle({ sessionUpdate: 'autonomous_turn', phase: 'start' });
  member.onIdle({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Os 3 agentes terminaram; ' } });
  member.onIdle({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'verifiquei o front e está tudo certo.' } });
  member.onIdle({ sessionUpdate: 'autonomous_turn', phase: 'end', usage: { output: 10 } });
  assert.deepEqual(
    ups.map((x) => x.sessionUpdate),
    ['autonomous_turn', 'agent_message_chunk', 'agent_message_chunk', 'autonomous_turn']
  );
  assert.equal(ups[3].engine, 'claude');
  const last = u.transcript[u.transcript.length - 1];
  assert.equal(last.text, 'Os 3 agentes terminaram; verifiquei o front e está tudo certo.');
  assert.equal(last.engine, 'claude');
  // Parar fora de um pedido chega na IA que está respondendo sozinha
  let stopped = 0;
  member.cancelIdle = () => stopped++;
  u.cancel();
  assert.equal(stopped, 1);
});

test('Claude: o que sai da resposta automática vem marcado, o que sai de um pedido não', () => {
  const { eng, ups } = fakeClaude();
  eng.handle({ type: 'stream_event', event: {} });
  eng.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } });
  assert.equal(ups[ups.length - 1].idle, true);
  eng.handle({ type: 'result', subtype: 'success', modelUsage: {} });
  eng.turn = { resolve() {}, reject() {} };
  eng.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'b' } });
  assert.equal(ups[ups.length - 1].idle, undefined);
});
