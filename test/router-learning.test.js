'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { RouterStats } = require('../router-learning');
const { UnifiedEngine } = require('../engines/unified');

test('com poucos resultados o fator é neutro; depois segue a taxa de acerto', () => {
  const st = new RouterStats();
  for (let i = 0; i < 4; i++) st.record('construcao', 'claude', false);
  assert.equal(st.factor('construcao', 'claude'), 1);
  st.record('construcao', 'claude', false);
  assert.ok(st.factor('construcao', 'claude') < 0.7);
  for (let i = 0; i < 10; i++) st.record('construcao', 'agy', true);
  assert.ok(st.factor('construcao', 'agy') > 1.4);
  assert.equal(st.factor('rapido', 'agy'), 1, 'tiers são separadas');
});

test('só os últimos 30 resultados contam e o estado salvo volta limpo', () => {
  const st = new RouterStats();
  for (let i = 0; i < 40; i++) st.record('rapido', 'codex', i >= 30);
  assert.equal(st.data.rapido.codex.length, 30);
  const back = new RouterStats(JSON.parse(JSON.stringify(st.dump())));
  assert.equal(back.rate('rapido', 'codex'), st.rate('rapido', 'codex'));
  assert.deepEqual(new RouterStats({ x: { y: ['a', 2] }, z: 5 }).data, {});
});

test('roteador unificado usa o fator aprendido no balanceamento', () => {
  const base = { cwd: 'x', available: ['claude', 'agy'], statusOf: () => ({ worst: 0 }) };
  const pedido = 'implemente a função de exportar no arquivo api.js';
  const neutro = new UnifiedEngine(base).plan(pedido);
  assert.equal(neutro.order[0].engine, 'claude');
  const aprendido = new UnifiedEngine({ ...base, learnedFactor: (tier, id) => (id === 'claude' ? 0.5 : 1.5) }).plan(pedido);
  assert.equal(aprendido.order[0].engine, 'agy');
});
