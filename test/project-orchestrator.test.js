'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ProjectOrchestrator, projectKey } = require('../project-orchestrator');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('projectKey normaliza caminhos iguais e separa projetos diferentes', () => {
  const a1 = projectKey(path.join(os.tmpdir(), 'projeto-a'));
  const a2 = projectKey(path.join(os.tmpdir(), 'projeto-a', '.'));
  const b = projectKey(path.join(os.tmpdir(), 'projeto-b'));
  assert.equal(a1, a2);
  assert.notEqual(a1, b);
});

test('multiplos chats locais no mesmo projeto compartilham um unico orquestrador em fila coordenada', async () => {
  const regDir = makeTempDir('apo-reg-');
  const projDir = makeTempDir('apo-proj-');
  const order = [];
  const contextNotes = [];

  const hub = new ProjectOrchestrator({
    cwd: projDir,
    registryDir: regDir,
    executor: async (req, sink, contextNote) => {
      order.push(`start:${req.channelId}:${req.text}`);
      contextNotes.push(contextNote);
      sink.post({ type: 'update', update: { text: `eco-${req.channelId}-${req.text}` } });
      await new Promise((r) => setTimeout(r, 40));
      sink.post({ type: 'turnEnd', stopReason: 'end_turn' });
      order.push(`end:${req.channelId}:${req.text}`);
      return { stopReason: 'end_turn' };
    },
  });

  try {
    const ev1 = [];
    const ev2 = [];
    hub.registerChannel('chat-1', { label: 'Chat #1' }, { post: (m) => ev1.push(m) });
    hub.registerChannel('chat-2', { label: 'Chat #2' }, { post: (m) => ev2.push(m) });

    const p1 = hub.dispatch({ channelId: 'chat-1', label: 'Chat #1', text: 'criar api' }, { post: (m) => ev1.push(m) });
    const p2 = hub.dispatch({ channelId: 'chat-2', label: 'Chat #2', text: 'criar tela' }, { post: (m) => ev2.push(m) });
    await Promise.all([p1, p2]);

    assert.deepEqual(order, [
      'start:chat-1:criar api',
      'end:chat-1:criar api',
      'start:chat-2:criar tela',
      'end:chat-2:criar tela',
    ]);
    assert.ok(ev1.some((e) => e.type === 'update' && e.update.text === 'eco-chat-1-criar api'));
    assert.ok(!ev1.some((e) => e.type === 'update' && e.update.text === 'eco-chat-2-criar tela'));
    assert.ok(ev2.some((e) => e.type === 'note' && /fila|frente/i.test(e.text)));
    assert.ok(ev2.some((e) => e.type === 'update' && e.update.text === 'eco-chat-2-criar tela'));
    assert.ok(contextNotes[0].includes('Chat #1'));
    assert.ok(contextNotes[1].includes('Chat #2'));

    const notified = hub.notifyChannel('chat-2', 'Aviso do orquestrador');
    assert.equal(notified, true);
    assert.ok(ev2.some((e) => e.type === 'note' && e.text === 'Aviso do orquestrador'));
  } finally {
    hub.dispose();
    fs.rmSync(regDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(projDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('duas janelas no mesmo projeto elegem um host e fazem failover automatico; projetos diferentes ficam isolados', async () => {
  const regDir = makeTempDir('apo-reg2-');
  const projA = makeTempDir('apo-projA-');
  const projB = makeTempDir('apo-projB-');

  let hostAExecutions = 0;
  let clientAExecutions = 0;
  let hostBExecutions = 0;

  const winA1 = new ProjectOrchestrator({
    cwd: projA,
    registryDir: regDir,
    executor: async (req, sink) => {
      hostAExecutions++;
      sink.post({ type: 'update', update: { text: `hostA:${req.text}` } });
      sink.post({ type: 'turnEnd', stopReason: 'end_turn' });
      return { stopReason: 'end_turn' };
    },
  });

  const winA2 = new ProjectOrchestrator({
    cwd: projA,
    registryDir: regDir,
    executor: async (req, sink) => {
      clientAExecutions++;
      sink.post({ type: 'update', update: { text: `promotedA:${req.text}` } });
      sink.post({ type: 'turnEnd', stopReason: 'end_turn' });
      return { stopReason: 'end_turn' };
    },
  });

  const winB = new ProjectOrchestrator({
    cwd: projB,
    registryDir: regDir,
    executor: async (req, sink) => {
      hostBExecutions++;
      sink.post({ type: 'update', update: { text: `hostB:${req.text}` } });
      sink.post({ type: 'turnEnd', stopReason: 'end_turn' });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    assert.equal(await winA1.ensureRole(), 'host');
    assert.equal(await winA2.ensureRole(), 'client');
    assert.equal(await winB.ensureRole(), 'host');

    const evRemote = [];
    await winA2.dispatch({ channelId: 'remote-chat-1', label: 'Janela 2', text: 'oi do cliente' }, { post: (m) => evRemote.push(m) });
    assert.equal(hostAExecutions, 1);
    assert.equal(clientAExecutions, 0);
    assert.ok(evRemote.some((e) => e.type === 'update' && e.update.text === 'hostA:oi do cliente'));

    const evB = [];
    await winB.dispatch({ channelId: 'chat-b1', label: 'Proj B', text: 'tarefa B' }, { post: (m) => evB.push(m) });
    assert.equal(hostBExecutions, 1);
    assert.ok(evB.some((e) => e.type === 'update' && e.update.text === 'hostB:tarefa B'));

    winA1.dispose();

    const evFailover = [];
    await winA2.dispatch({ channelId: 'remote-chat-1', label: 'Janela 2', text: 'apos failover' }, { post: (m) => evFailover.push(m) });
    assert.equal(winA2.role, 'host');
    assert.equal(clientAExecutions, 1);
    assert.ok(evFailover.some((e) => e.type === 'update' && e.update.text === 'promotedA:apos failover'));
  } finally {
    winA1.dispose();
    winA2.dispose();
    winB.dispose();
    fs.rmSync(regDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(projA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(projB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('cancelar chat na fila nao cancela o chat ativo no orquestrador', async () => {
  const regDir = makeTempDir('apo-reg3-');
  const projDir = makeTempDir('apo-proj3-');
  let activeCancelled = false;
  let releaseFirst;

  const hub = new ProjectOrchestrator({
    cwd: projDir,
    registryDir: regDir,
    onCancelActive: () => {
      activeCancelled = true;
    },
    executor: async (req, sink) => {
      if (req.channelId === 'chat-1') {
        await new Promise((r) => {
          releaseFirst = r;
        });
      }
      sink.post({ type: 'turnEnd', stopReason: 'end_turn' });
      return { stopReason: 'end_turn' };
    },
  });

  try {
    await hub.ensureRole();
    const p1 = hub.dispatch({ channelId: 'chat-1', label: 'Chat 1', text: 'longo' }, { post: () => {} });
    await new Promise((r) => setTimeout(r, 20));
    const p2 = hub.dispatch({ channelId: 'chat-2', label: 'Chat 2', text: 'na fila' }, { post: () => {} });

    const cancelled = await hub.cancelChannel('chat-2');
    assert.equal(cancelled, true);
    assert.equal(activeCancelled, false);
    const res2 = await p2;
    assert.equal(res2.stopReason, 'cancelled');

    releaseFirst();
    const res1 = await p1;
    assert.equal(res1.stopReason, 'end_turn');
  } finally {
    hub.dispose();
    fs.rmSync(regDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(projDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
