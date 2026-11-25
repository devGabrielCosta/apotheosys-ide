'use strict';
const { MEMBER_IDS, QUOTA_OF, ENGINE_NAME, engineIdOf, createEngine } = require('./index');

const TIERS = ['rapido', 'construcao', 'critico'];
const TIER_NAME = { rapido: 'rápida', construcao: 'construção', critico: 'crítica' };
const PREFERENCE = {
  rapido: ['agy', 'claude', 'codex'],
  construcao: ['claude', 'codex', 'agy'],
  critico: ['claude', 'codex', 'agy'],
};
const DEFAULT_MODELS = {
  claude: { rapido: { model: 'haiku' }, construcao: { model: 'sonnet' }, critico: { model: 'opus', effort: 'high' } },
  codex: { rapido: { effort: 'low' }, construcao: { effort: 'medium' }, critico: { effort: 'high' } },
  agy: { rapido: {}, construcao: {}, critico: {} },
};
const CRITICAL =
  /(arquitetur|revis[aã]o final|revise o diff|revisar o diff|code review|\breview\b|trade.?off|impasse|vulnerabilidad|seguran[cç]a|estrat[eé]gi|decis[aã]o|decidir|design de sistema|n[aã]o consigo resolver|travad)/i;
const BUILD =
  /(implement|\bcri(e|ar|a)\b|adicion|corrij|corrig|consert|refator|debug|depur|\bbug|\bedit|alter|\bmud(e|ar|a)\b|escrev|\btestes?\b|\bfix|feature|migr|integr|instal|configur)/i;
const FAST = /(\bbusc|procur|\bach(e|ar)\b|\bonde\b|\blist|resum|explic|o que (é|e|faz)|\bleia\b|\bler\b|\bmape|\bmostr|\bqual\b|\bquais\b|quantos|tradu)/i;
const FORCE = /(?:^|\s)@(claude|codex|gpt|gemini|agy|antigravity)\b/i;
const MAX_CONTEXT = 12000;
const MAX_ENTRY = 3000;
const LIMIT_COOLDOWN_MS = 30 * 60 * 1000;
const FAIL_COOLDOWN_MS = 2 * 60 * 1000;

function classify(text) {
  const t = String(text || '');
  if (CRITICAL.test(t)) return { tier: 'critico', reason: 'decisão difícil ou revisão' };
  if (BUILD.test(t)) return { tier: 'construcao', reason: 'implementação ou mudança no código' };
  if (FAST.test(t)) return { tier: 'rapido', reason: 'busca, leitura ou resumo' };
  if (t.length > 600) return { tier: 'construcao', reason: 'pedido longo' };
  return { tier: 'rapido', reason: 'conversa curta' };
}

function forcedEngine(text) {
  const m = String(text || '').match(FORCE);
  return m ? engineIdOf(m[1]) : null;
}

function pick(list, re) {
  return list.find((c) => re.test(c.value)) || null;
}

function effortFrom(choice, want) {
  const efforts = (choice && choice.efforts) || [];
  if (!efforts.length) return null;
  if (want && efforts.includes(want)) return want;
  return choice.defaultEffort || efforts[0];
}

function modelsFromChoices(choices) {
  const list = choices || [];
  const out = { claude: {}, codex: {}, agy: {} };
  const gem = list.filter((c) => /^gemini:/i.test(c.value));
  if (gem.length) {
    const fast = pick(gem, /flash|lite/i) || gem[0];
    const build = pick(gem, /pro|neon|hydrogen|orchestrator/i) || gem.find((c) => !/flash|lite/i.test(c.value)) || gem[0];
    const crit = pick(gem, /ultra|neon|hydrogen|pro|orchestrator/i) || build;
    out.agy = {
      rapido: { model: fast.value.slice(7), effort: effortFrom(fast, 'low') },
      construcao: { model: build.value.slice(7), effort: effortFrom(build) },
      critico: { model: crit.value.slice(7), effort: effortFrom(crit, 'high') },
    };
  }
  const gpt = list.filter((c) => /^gpt:/.test(c.value) && c.value !== 'gpt:default');
  if (gpt.length) {
    const fast = pick(gpt, /mini|nano/i) || gpt[0];
    const build = pick(gpt, /codex/i) || gpt.find((c) => !/mini|nano/i.test(c.value)) || gpt[0];
    const crit = gpt.find((c) => !/mini|nano|codex/i.test(c.value)) || build;
    out.codex = {
      rapido: { model: fast.value.slice(4), effort: effortFrom(fast, 'low') || 'low' },
      construcao: { model: build.value.slice(4), effort: effortFrom(build, 'medium') || 'medium' },
      critico: { model: crit.value.slice(4), effort: effortFrom(crit, 'high') || 'high' },
    };
  }
  return out;
}

function routingText(blocks) {
  const texts = (blocks || []).filter((b) => b && b.type === 'text').map((b) => b.text || '');
  const own = texts.filter((t) => !/^\s*\[/.test(t));
  return (own.length ? own : texts).join('\n');
}

function encodeResume(map) {
  const clean = {};
  Object.entries(map || {}).forEach(([k, v]) => {
    if (v && MEMBER_IDS.includes(k)) clean[k] = String(v);
  });
  return Object.keys(clean).length ? `unified:${Buffer.from(JSON.stringify(clean), 'utf8').toString('base64url')}` : null;
}

function decodeResume(value) {
  const s = String(value || '');
  if (!s.startsWith('unified:')) return {};
  try {
    const obj = JSON.parse(Buffer.from(s.slice(8), 'base64url').toString('utf8'));
    const out = {};
    MEMBER_IDS.forEach((k) => {
      if (obj && typeof obj[k] === 'string' && obj[k]) out[k] = obj[k];
    });
    return out;
  } catch {
    return {};
  }
}

function clip(text, max) {
  const t = String(text || '').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

class UnifiedEngine {
  constructor(opts) {
    this.opts = opts || {};
    this.kind = 'unified';
    this.members = {};
    this.resumeMap = decodeResume(this.opts.resume);
    this.transcript = [];
    this.seen = {};
    this.cooldown = {};
    this.turn = null;
    this.exited = false;
    this.pinned = engineIdOf(this.opts.model);
    this.lastEngine = null;
    this.lastPlan = null;
    this.totals = null;
  }

  get configOptions() {
    return [];
  }

  get sessionId() {
    const map = { ...this.resumeMap };
    Object.entries(this.members).forEach(([id, m]) => {
      if (m && m.sessionId) map[id] = m.sessionId;
    });
    return encodeResume(map);
  }

  log(s) {
    if (this.opts.log) this.opts.log(s);
  }

  available() {
    const raw = typeof this.opts.available === 'function' ? this.opts.available() : this.opts.available || MEMBER_IDS;
    const out = [];
    (raw || []).forEach((x) => {
      const id = engineIdOf(x);
      if (id && !out.includes(id)) out.push(id);
    });
    return out;
  }

  exhausted(id, now) {
    const t = now || Date.now();
    if (this.cooldown[id] && this.cooldown[id] > t) return true;
    const st = this.opts.statusOf ? this.opts.statusOf(id) : null;
    return !!(st && st.exhausted);
  }

  member(id) {
    if (this.members[id]) return this.members[id];
    const o = this.opts;
    let m = o.members && o.members[id];
    if (!m && o.createMember) m = o.createMember(id, { resume: this.resumeMap[id] || null });
    if (!m) m = createEngine(id, { exe: o.exe && o.exe[id], log: o.log, resume: this.resumeMap[id] || null, onModels: o.onModels && ((list) => o.onModels(id, list)) });
    this.members[id] = m;
    return m;
  }

  modelFor(id, tier) {
    const fromChoices = this.opts.choices ? modelsFromChoices(typeof this.opts.choices === 'function' ? this.opts.choices() : this.opts.choices)[id] : null;
    const custom = this.opts.models && this.opts.models[id] && this.opts.models[id][tier];
    const base = (DEFAULT_MODELS[id] && DEFAULT_MODELS[id][tier]) || {};
    const chosen = { ...base, ...((fromChoices && fromChoices[tier]) || {}), ...(custom || {}) };
    return { model: chosen.model || null, effort: chosen.effort || null };
  }

  plan(text) {
    const avail = this.available();
    const now = Date.now();
    const forced = forcedEngine(text);
    const { tier, reason } = classify(text);
    const order = [];
    const push = (id, why) => {
      if (!avail.includes(id) || order.some((x) => x.engine === id) || this.exhausted(id, now)) return;
      order.push({ engine: id, tier, why, ...this.modelFor(id, tier) });
    };
    if (forced) push(forced, 'pedido do usuário');
    if (this.pinned) push(this.pinned, 'fixado pelo usuário');
    PREFERENCE[tier].forEach((id) => push(id, reason));
    avail.forEach((id) => push(id, 'reserva'));
    const plan = { tier, reason, forced, order, available: avail };
    this.lastPlan = plan;
    return plan;
  }

  contextFor(id, partial) {
    const m = this.members[id];
    const fresh = !(m && m.sessionId) && !this.resumeMap[id];
    const from = fresh ? 0 : this.seen[id] || 0;
    const entries = this.transcript.slice(from).filter((e) => fresh || e.engine !== id);
    const lines = [];
    let size = 0;
    for (let i = entries.length - 1; i >= 0 && size < MAX_CONTEXT; i--) {
      const e = entries[i];
      const who = e.role === 'user' ? 'Usuário' : ENGINE_NAME[e.engine] || 'IA';
      const line = `${who}: ${clip(e.text, MAX_ENTRY)}`;
      size += line.length;
      lines.unshift(line);
    }
    const parts = [];
    if (lines.length)
      parts.push(
        `[Apotheosys: você faz parte de um time de IAs que atende o usuário como uma só. Contexto compartilhado do que aconteceu ${fresh ? 'nesta conversa' : 'desde a sua última participação'}, sem repetir para o usuário:]\n${lines.join('\n')}`
      );
    if (partial && partial.text)
      parts.push(`[Apotheosys: ${ENGINE_NAME[partial.engine] || 'a IA anterior'} parou no meio deste pedido (${partial.reason}). Continue de onde parou sem repetir o que já foi dito:]\n${clip(partial.text, MAX_ENTRY)}`);
    return parts.length ? parts.join('\n\n') : null;
  }

  emitUpdate(u) {
    if (this.opts.onUpdate) this.opts.onUpdate(u);
  }

  forward(ev, req) {
    if (ev.update) this.emitUpdate(ev.update);
    if (req && req.onEvent) req.onEvent(ev);
  }

  systemPromptFor(id) {
    const sp = this.opts.systemPrompt;
    return typeof sp === 'function' ? sp(id) : sp || '';
  }

  record(userText, id, text) {
    this.transcript.push({ role: 'user', text: userText }, { role: 'assistant', engine: id, text });
    if (this.transcript.length > 60) {
      const cut = this.transcript.length - 60;
      this.transcript = this.transcript.slice(cut);
      Object.keys(this.seen).forEach((k) => (this.seen[k] = Math.max(0, this.seen[k] - cut)));
    }
    this.seen[id] = this.transcript.length;
  }

  async start() {
    if (!this.available().length) throw new Error('Nenhuma IA conectada para o modo unificado.');
  }

  async prompt(blocks) {
    const r = await this.run({ prompt: blocks });
    return { stopReason: r.stopReason, usage: r.usage, engine: r.engine };
  }

  async run(req) {
    const r = req || {};
    if (this.exited) throw new Error('O Apotheosys unificado foi encerrado');
    if (this.turn) throw new Error('Já tem uma resposta em andamento');
    const blocks = Array.isArray(r.prompt) ? r.prompt : [{ type: 'text', text: String(r.prompt == null ? '' : r.prompt) }];
    const userText = routingText(blocks);
    const plan = this.plan(userText);
    if (!plan.order.length) {
      const err = new Error(plan.available.length ? 'Todas as IAs conectadas atingiram o limite de uso agora.' : 'Nenhuma IA conectada para o modo unificado.');
      err.allExhausted = !!plan.available.length;
      throw err;
    }
    const ctrl = new AbortController();
    const turn = { ctrl, tried: [] };
    this.turn = turn;
    const onOuterAbort = () => ctrl.abort();
    if (r.signal) {
      if (r.signal.aborted) ctrl.abort();
      else r.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    let partial = null;
    let lastErr = null;
    try {
      for (const step of plan.order) {
        if (ctrl.signal.aborted) break;
        if (turn.tried.length && this.exhausted(step.engine)) continue;
        const id = step.engine;
        const prev = turn.tried[turn.tried.length - 1];
        this.emitUpdate({
          sessionUpdate: 'engine_selected',
          engine: id,
          name: ENGINE_NAME[id],
          tier: plan.tier,
          tierName: TIER_NAME[plan.tier],
          model: step.model,
          effort: step.effort,
          reason: step.why,
          failoverFrom: prev ? prev.engine : null,
          failoverReason: prev ? prev.reason : null,
        });
        const mode = this.opts.modeFor ? this.opts.modeFor(id) : null;
        try {
          const res = await this.member(id).run({
            prompt: blocks,
            context: this.contextFor(id, partial),
            cwd: this.opts.cwd,
            model: step.model,
            effort: step.effort,
            systemPrompt: this.systemPromptFor(id),
            mcpServers: typeof this.opts.mcpServers === 'function' ? this.opts.mcpServers(id) : this.opts.mcpServers,
            allowedTools: this.opts.allowedTools ? this.opts.allowedTools(id) : undefined,
            addDirs: this.opts.addDirs,
            autonomy: this.opts.autonomy,
            permissionMode: mode || undefined,
            web: this.opts.web,
            onPermission: this.opts.onPermission,
            onEvent: (ev) => this.forward(ev, r),
            signal: ctrl.signal,
          });
          if (res.stopReason !== 'cancelled') {
            this.record(userText, id, [partial && partial.text, res.text].filter(Boolean).join('\n'));
            this.lastEngine = id;
          }
          const usage = res.usage ? { ...res.usage, engine: id } : null;
          return { engine: id, tier: plan.tier, text: res.text, stopReason: res.stopReason, usage, sessionId: this.sessionId, tried: turn.tried };
        } catch (e) {
          if (ctrl.signal.aborted) break;
          lastErr = e;
          const limit = !!e.limit;
          const reason = limit ? 'limite de uso' : 'falha';
          turn.tried.push({ engine: id, reason, message: e.message });
          this.cooldown[id] = Date.now() + (limit ? this.opts.limitCooldownMs || LIMIT_COOLDOWN_MS : this.opts.failCooldownMs || FAIL_COOLDOWN_MS);
          if (limit && this.opts.onLimit) this.opts.onLimit(id, QUOTA_OF[id], e.message);
          this.log(`[unificado] ${ENGINE_NAME[id]} ${reason}: ${e.message}\n`);
          if (e.partial) partial = { engine: id, text: [partial && partial.text, e.partial].filter(Boolean).join('\n'), reason };
          else if (partial) partial = { ...partial, reason };
        }
      }
      if (ctrl.signal.aborted) return { engine: this.lastEngine, tier: plan.tier, text: '', stopReason: 'cancelled', usage: null, sessionId: this.sessionId, tried: turn.tried };
      const allLimit = turn.tried.length && turn.tried.every((t) => t.reason === 'limite de uso');
      const err = new Error(
        allLimit
          ? 'Todas as IAs conectadas atingiram o limite de uso agora.'
          : `Nenhuma IA conseguiu responder: ${turn.tried.map((t) => `${ENGINE_NAME[t.engine]} (${t.message})`).join('; ')}`
      );
      err.allExhausted = !!allLimit;
      err.cause = lastErr;
      err.tried = turn.tried;
      throw err;
    } finally {
      if (r.signal) r.signal.removeEventListener('abort', onOuterAbort);
      if (this.turn === turn) this.turn = null;
    }
  }

  cancel() {
    if (this.turn) this.turn.ctrl.abort();
  }

  async setAutonomy(autonomy) {
    this.opts.autonomy = autonomy;
  }

  async setModel(model) {
    this.pinned = engineIdOf(model);
  }

  async setConfig() {
  }

  dispose() {
    if (this.exited) return;
    this.cancel();
    this.exited = true;
    Object.values(this.members).forEach((m) => {
      try {
        if (m && m.dispose) m.dispose();
      } catch {}
    });
    if (this.opts.onExit) this.opts.onExit('fechado');
  }
}

module.exports = { UnifiedEngine, TIERS, TIER_NAME, PREFERENCE, DEFAULT_MODELS, classify, forcedEngine, modelsFromChoices, routingText, encodeResume, decodeResume };
