'use strict';
// Roteador que aprende: guarda, por tier (rápida, construção, crítica) e por IA, se os últimos
// turnos deram certo (terminou sem erro e o usuário não desfez). A taxa de acerto vira um fator
// no peso do balanceamento do modo unificado, entre 0,5 e 1,5. Com poucos dados o fator é 1.
const MAX_OUTCOMES = 30;
const MIN_OUTCOMES = 5;

class RouterStats {
  constructor(saved) {
    this.data = {};
    if (saved && typeof saved === 'object') {
      for (const [tier, engines] of Object.entries(saved)) {
        if (!engines || typeof engines !== 'object') continue;
        for (const [engine, list] of Object.entries(engines)) {
          if (!Array.isArray(list)) continue;
          const clean = list.filter((x) => x === 0 || x === 1).slice(-MAX_OUTCOMES);
          if (clean.length) (this.data[tier] = this.data[tier] || {})[engine] = clean;
        }
      }
    }
  }

  record(tier, engine, ok) {
    if (!tier || !engine) return;
    const t = (this.data[tier] = this.data[tier] || {});
    const list = (t[engine] = t[engine] || []);
    list.push(ok ? 1 : 0);
    if (list.length > MAX_OUTCOMES) list.splice(0, list.length - MAX_OUTCOMES);
  }

  // troca o último resultado registrado (ex.: o usuário desfez o turno que tinha dado certo)
  amendLast(tier, engine, ok) {
    const list = this.data[tier] && this.data[tier][engine];
    if (list && list.length) list[list.length - 1] = ok ? 1 : 0;
    else this.record(tier, engine, ok);
  }

  rate(tier, engine) {
    const list = this.data[tier] && this.data[tier][engine];
    if (!list || list.length < MIN_OUTCOMES) return null;
    const ok = list.reduce((a, b) => a + b, 0);
    // suavizado: poucos dados não levam a extremos
    return (ok + 1) / (list.length + 2);
  }

  factor(tier, engine) {
    const r = this.rate(tier, engine);
    return r == null ? 1 : 0.5 + r;
  }

  summary() {
    const out = [];
    for (const [tier, engines] of Object.entries(this.data)) {
      for (const [engine, list] of Object.entries(engines)) {
        const r = this.rate(tier, engine);
        out.push({ tier, engine, outcomes: list.length, rate: r == null ? null : Math.round(r * 100) / 100 });
      }
    }
    return out;
  }

  dump() {
    return JSON.parse(JSON.stringify(this.data));
  }
}

module.exports = { RouterStats, MIN_OUTCOMES };
