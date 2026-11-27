'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { QuotaForecast, forecastText } = require('../quota-forecast');

const MIN = 60 * 1000;

test('previsão: ritmo constante acaba antes de renovar', () => {
  const f = new QuotaForecast();
  const t0 = Date.UTC(2026, 10, 27, 12, 0);
  const reset = (t0 + 5 * 60 * MIN) / 1000;
  // 10 pontos percentuais em 30 min, saindo de 40%: 60% restantes levam 180 min
  f.sample('claude:5h', 0.4, reset, t0);
  f.sample('claude:5h', 0.45, reset, t0 + 15 * MIN);
  f.sample('claude:5h', 0.5, reset, t0 + 30 * MIN);
  const r = f.forecast('claude:5h', t0 + 30 * MIN);
  assert.equal(r.endsAt, t0 + 30 * MIN + 150 * MIN);
  assert.match(forecastText(r, t0), /no ritmo atual, acaba/);
});

test('previsão: ritmo lento dura até renovar', () => {
  const f = new QuotaForecast();
  const t0 = Date.UTC(2026, 10, 27, 12, 0);
  const reset = (t0 + 60 * MIN) / 1000;
  f.sample('k', 0.1, reset, t0);
  f.sample('k', 0.14, reset, t0 + 20 * MIN);
  assert.deepEqual(f.forecast('k', t0 + 20 * MIN), { lasts: true });
  assert.equal(forecastText({ lasts: true }), 'no ritmo atual, dura até renovar');
});

test('previsão: poucos dados, uso parado ou janela renovada não preveem nada', () => {
  const f = new QuotaForecast();
  const t0 = Date.UTC(2026, 10, 27, 12, 0);
  f.sample('k', 0.2, null, t0);
  assert.equal(f.forecast('k', t0), null);
  f.sample('k', 0.21, null, t0 + 20 * MIN);
  assert.equal(f.forecast('k', t0 + 20 * MIN), null, 'subiu menos de 3 pontos');
  f.sample('k', 0.5, null, t0 + 40 * MIN);
  assert.ok(f.forecast('k', t0 + 40 * MIN).endsAt);
  // uso caiu: a janela renovou e a série recomeça
  f.sample('k', 0.02, null, t0 + 50 * MIN);
  assert.equal(f.forecast('k', t0 + 50 * MIN), null);
});

test('previsão: amostras com menos de 1 minuto de intervalo não se acumulam', () => {
  const f = new QuotaForecast();
  const t0 = Date.UTC(2026, 10, 27, 12, 0);
  for (let i = 0; i < 50; i++) f.sample('k', 0.3, null, t0 + i * 1000);
  assert.equal(f.series.get('k').points.length, 1);
});

test('previsão sobrevive a reiniciar: dump e restauração, descartando amostras velhas', () => {
  const t0 = Date.UTC(2026, 10, 27, 12, 0);
  const f = new QuotaForecast();
  f.sample('k', 0.2, null, t0);
  f.sample('k', 0.4, null, t0 + 20 * MIN);
  const saved = JSON.parse(JSON.stringify(f.dump()));
  const back = new QuotaForecast(saved, t0 + 25 * MIN);
  assert.ok(back.forecast('k', t0 + 25 * MIN).endsAt);
  const old = new QuotaForecast(saved, t0 + 5 * 60 * MIN);
  assert.equal(old.series.size, 0);
  assert.equal(new QuotaForecast({ lixo: 1, k: { points: 'x' } }).series.size, 0);
});
