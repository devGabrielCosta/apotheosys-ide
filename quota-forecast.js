'use strict';
// Previsão de cota: guarda amostras do uso de cada janela (5h, semana) e, pelo ritmo da última
// hora, diz se no ritmo atual a cota acaba antes de renovar e a que horas.
const MIN_GAP_MS = 60 * 1000;
const KEEP_MS = 3 * 3600 * 1000;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const MIN_SPAN_MS = 10 * 60 * 1000;
const MIN_RISE = 0.03;

class QuotaForecast {
  // saved: o que dump() devolveu antes (a IDE reiniciou); amostras velhas demais são descartadas
  constructor(saved, now) {
    this.series = new Map();
    const t = now || Date.now();
    if (saved && typeof saved === 'object') {
      for (const [key, s] of Object.entries(saved)) {
        if (!s || !Array.isArray(s.points)) continue;
        const points = s.points.filter((p) => p && Number.isFinite(p.t) && Number.isFinite(p.u) && t - p.t <= KEEP_MS && p.t <= t);
        if (points.length) this.series.set(key, { resetsAt: s.resetsAt || null, points });
      }
    }
  }

  dump() {
    return Object.fromEntries(this.series);
  }

  // util de 0 a 1; resetsAt em segundos (pode faltar)
  sample(key, util, resetsAt, now) {
    const t = now || Date.now();
    const u = Number(util);
    if (!Number.isFinite(u)) return;
    let s = this.series.get(key);
    // janela renovou (reset diferente ou uso caiu): recomeça a série
    if (!s || (resetsAt && s.resetsAt && Math.abs(resetsAt - s.resetsAt) > 120) || (s.points.length && u < s.points[s.points.length - 1].u - 0.01)) {
      s = { resetsAt: resetsAt || null, points: [] };
      this.series.set(key, s);
    }
    if (resetsAt) s.resetsAt = resetsAt;
    const last = s.points[s.points.length - 1];
    if (last && t - last.t < MIN_GAP_MS) {
      last.u = Math.max(last.u, u);
      return;
    }
    s.points.push({ t, u });
    while (s.points.length && t - s.points[0].t > KEEP_MS) s.points.shift();
  }

  // null quando não dá para prever (poucos dados, uso parado); senão { endsAt (ms) } ou { lasts: true }
  forecast(key, now) {
    const t = now || Date.now();
    const s = this.series.get(key);
    if (!s || s.points.length < 2) return null;
    const recent = s.points.filter((p) => t - p.t <= RATE_WINDOW_MS);
    if (recent.length < 2) return null;
    const first = recent[0];
    const last = recent[recent.length - 1];
    const span = last.t - first.t;
    const rise = last.u - first.u;
    if (span < MIN_SPAN_MS || rise < MIN_RISE) return null;
    if (last.u >= 1) return null;
    const rate = rise / span;
    const endsAt = last.t + (1 - last.u) / rate;
    if (s.resetsAt && endsAt >= s.resetsAt * 1000) return { lasts: true };
    return { endsAt: Math.round(endsAt) };
  }
}

function hhmm(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function forecastText(f, now) {
  if (!f) return '';
  if (f.lasts) return 'no ritmo atual, dura até renovar';
  const t = now || Date.now();
  const sameDay = new Date(f.endsAt).toDateString() === new Date(t).toDateString();
  const when = sameDay ? `às ${hhmm(f.endsAt)}` : `${new Date(f.endsAt).toLocaleDateString('pt-BR', { weekday: 'short' })} às ${hhmm(f.endsAt)}`;
  return `no ritmo atual, acaba ${when}`;
}

module.exports = { QuotaForecast, forecastText };
