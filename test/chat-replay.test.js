'use strict';
// Chat (media/main.js) carregado com um DOM falso: reabrir uma conversa cujo último pedido não
// terminou não pode deixar nada "rodando" sem explicação.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function harness() {
  const made = [];
  function fakeEl(tag) {
    const store = { children: [], dataset: {}, style: {}, attrs: {}, tag };
    const cls = new Set();
    const target = function () {};
    const p = new Proxy(target, {
      get(t, k) {
        if (k === '__store') return store;
        if (k === 'className') return [...cls].join(' ');
        if (k in store) return store[k];
        if (k === 'then' || k === Symbol.toPrimitive || k === Symbol.iterator) return undefined;
        // campos que o chat pendura nos elementos (_flow, _text...): só existem se ele mesmo gravou
        if (typeof k === 'string' && k.startsWith('_')) return undefined;
        if (k === 'appendChild' || k === 'insertBefore' || k === 'prepend' || k === 'append' || k === 'replaceWith' || k === 'before' || k === 'after') return (c) => (store.children.push(c), c);
        if (k === 'querySelector' || k === 'closest') return () => fakeEl();
        if (k === 'querySelectorAll' || k === 'getElementsByClassName') return () => [];
        if (k === 'contains') return () => true;
        if (k === 'getBoundingClientRect') return () => ({ left: 0, top: 0, width: 100, height: 40, right: 100, bottom: 40 });
        if (k === 'classList')
          return { add: (...c) => c.forEach((x) => cls.add(x)), remove: (...c) => c.forEach((x) => cls.delete(x)), toggle: (c, on) => ((on === undefined ? !cls.has(c) : on) ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c) };
        if (k === 'getAttribute') return (n) => store.attrs[n];
        if (k === 'setAttribute') return (n, v) => (store.attrs[n] = v);
        if (/^(offset|client|scroll)(Width|Height|Top|Left)$/.test(String(k))) return 0;
        if (k === 'textContent' || k === 'innerHTML' || k === 'value' || k === 'title') return '';
        if (k === 'children' || k === 'childNodes') return [];
        if (k === 'parentElement' || k === 'parentNode' || k === 'lastElementChild' || k === 'firstElementChild' || k === 'previousElementSibling' || k === 'nextElementSibling') return null;
        return () => fakeEl();
      },
      set(t, k, v) {
        if (k === 'className') {
          cls.clear();
          String(v).split(/\s+/).filter(Boolean).forEach((x) => cls.add(x));
        } else store[k] = v;
        return true;
      },
    });
    made.push(p);
    return p;
  }
  const listeners = {};
  const posted = [];
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    IntersectionObserver: class { observe() {} disconnect() {} unobserve() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    navigator: { clipboard: { writeText: async () => {} }, platform: 'Win32', userAgent: 'node' },
    localStorage: { getItem: () => null, setItem() {} },
    acquireVsCodeApi: () => ({ postMessage: (m) => posted.push(m), getState: () => null, setState() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: (type, fn) => ((listeners[type] = listeners[type] || []).push(fn)),
    removeEventListener() {},
  };
  ctx.document = {
    createElement: fakeEl,
    createElementNS: (ns, tag) => fakeEl(tag),
    createTextNode: () => fakeEl(),
    createDocumentFragment: () => fakeEl(),
    getElementById: () => fakeEl(),
    querySelector: () => fakeEl(),
    querySelectorAll: () => [],
    addEventListener() {},
    body: fakeEl(),
    documentElement: fakeEl(),
    activeElement: null,
    hasFocus: () => true,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['shared/utils.js', 'chat/markdown.js', 'chat/flow-graph.js', 'main.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'media', f), 'utf8'), ctx, { filename: f });
  const send = (data) => (listeners.message || []).forEach((fn) => fn({ data }));
  const texts = () => made.map((e) => String(e.__store.textContent || '') + String(e.__store.innerHTML || ''));
  return { send, texts, made };
}

const user = { type: 'user', text: 'refatora o loader de fases' };
const tool = (status) => ({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'flutter test', status } });

test('chat: conversa reaberta com o último pedido pela metade mostra o motivo e não deixa nada "rodando"', () => {
  const h = harness();
  h.send({ type: 'replay', events: [user, tool('in_progress')] });
  const all = h.texts();
  assert.ok(all.some((t) => /Este pedido não terminou: a conversa foi fechada antes da resposta/.test(t)), 'falta a justificativa');
  assert.ok(all.includes('interrompido'), 'a ferramenta deveria aparecer como interrompida');
  const rodando = h.made.filter((e) => e.__store.textContent === 'rodando');
  assert.equal(rodando.length, 1); // só o primeiro desenho, antes de fechar; nada fica assim no fim
});

test('chat: conversa reaberta que terminou normalmente não ganha aviso de interrompido', () => {
  const h = harness();
  h.send({ type: 'replay', events: [user, tool('in_progress'), { type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } }, { type: 'turnEnd', stopReason: 'end_turn' }] });
  const all = h.texts();
  assert.ok(!all.some((t) => /Este pedido não terminou/.test(t)));
  assert.ok(!all.includes('interrompido'));
});

test('chat: parar no meio fecha as ferramentas que estavam rodando', () => {
  const h = harness();
  h.send({ type: 'replay', events: [user, tool('in_progress'), { type: 'turnEnd', stopReason: 'cancelled' }] });
  const all = h.texts();
  assert.ok(all.includes('interrompido'));
  assert.ok(!all.some((t) => /Este pedido não terminou/.test(t)));
});
