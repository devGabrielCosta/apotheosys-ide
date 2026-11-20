'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseResetText, windowsFor, quotaStatus, quotaOf, pickFallback, isLimitError } = require('../limits');

const NOW = new Date(2026, 10, 20, 14, 0, 0).getTime();

test('reset só com hora vira hoje ou amanhã', () => {
  const later = new Date(parseResetText('3pm', NOW) * 1000);
  assert.equal(later.getDate(), 20);
  assert.equal(later.getHours(), 15);
  const earlier = new Date(parseResetText('11:30am', NOW) * 1000);
  assert.equal(earlier.getDate(), 21);
  assert.equal(earlier.getHours(), 11);
  assert.equal(earlier.getMinutes(), 30);
  const tz = new Date(parseResetText('11:30pm (America/Sao_Paulo)', NOW) * 1000);
  assert.equal(tz.getHours(), 23);
});

test('reset com data passada há muito vira o ano seguinte', () => {
  const jan = new Date(parseResetText('Jan 3, 9am', NOW) * 1000);
  assert.equal(jan.getFullYear(), 2027);
  assert.equal(jan.getMonth(), 0);
});

test('texto inválido devolve null', () => {
  assert.equal(parseResetText('', NOW), null);
  assert.equal(parseResetText('qualquer coisa', NOW), null);
  assert.equal(parseResetText('15', NOW), null);
});

test('GPT não herda a cota do Antigravity', () => {
  const subUsage = { gemini: { at: NOW, groups: [{ name: 'Claude e GPT (via Antigravity)', windows: [{ key: 'five_hour', utilization: 1, resetsAt: NOW / 1000 + 3600 }] }] } };
  assert.deepEqual(windowsFor('gpt', subUsage, {}, NOW), []);
  assert.equal(windowsFor('agy3p', subUsage, {}, NOW).length, 1);
  const st = quotaStatus('gpt', { subUsage, live: {}, forced: {}, threshold: 0.95 });
  assert.equal(st.exhausted, false);
});

test('leitura velha sem reset é ignorada', () => {
  const old = NOW - 7 * 3600 * 1000;
  const subUsage = { gemini: { at: old, groups: [{ name: 'Modelos Gemini', windows: [{ key: 'five_hour', utilization: 1, resetsAt: null }] }] } };
  assert.deepEqual(windowsFor('gemini', subUsage, {}, NOW), []);
  const recent = { gemini: { at: NOW - 1000, groups: subUsage.gemini.groups } };
  assert.equal(windowsFor('gemini', recent, {}, NOW).length, 1);
});

test('quotaOf separa os provedores', () => {
  assert.equal(quotaOf('claude:opus'), 'claude');
  assert.equal(quotaOf('gpt:gpt-5'), 'gpt');
  assert.equal(quotaOf('gemini:gemini-4-neon'), 'gemini');
  assert.equal(quotaOf('gemini:claude-opus-4'), 'agy3p');
});

test('fallback pula provedores já tentados', () => {
  const choices = [{ value: 'claude:opus' }, { value: 'gemini:gemini-4-neon' }, { value: 'gpt:gpt-5' }];
  const ok = () => ({ exhausted: false });
  assert.equal(pickFallback('claude:opus', choices, ok), 'gemini:gemini-4-neon');
  assert.equal(pickFallback('claude:opus', choices, ok, ['gemini']), 'gpt:gpt-5');
  assert.equal(pickFallback('claude:opus', choices, () => ({ exhausted: true })), null);
});

test('detecta erro de limite', () => {
  assert.ok(isLimitError('429 Too Many Requests'));
  assert.ok(isLimitError('You have reached your usage limit'));
  assert.ok(!isLimitError('arquivo não encontrado'));
});
