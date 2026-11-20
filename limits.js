'use strict';

const QUOTA_NAME = { claude: 'Claude', gemini: 'Gemini', agy3p: 'Claude/GPT via Antigravity', gpt: 'GPT (ChatGPT)' };

function quotaOf(value) {
  const [kind, ...rest] = String(value || '').split(':');
  if (kind === 'claude') return 'claude';
  if (kind === 'gpt') return 'gpt';
  return /^gemini/i.test(rest.join(':')) ? 'gemini' : 'agy3p';
}

function parseResetText(t) {
  if (!t) return null;
  const now = new Date();
  const norm = String(t)
    .replace(/\b(\d{1,2})\s*(am|pm)\b/i, '$1:00 $2')
    .replace(/(\d)(am|pm)\b/i, '$1 $2')
    .replace(/^(\w{3} \d{1,2}),?\s*/, `$1, ${now.getFullYear()} `);
  let ms = Date.parse(norm);
  if (Number.isNaN(ms)) return null;
  if (ms < now.getTime() - 86400000) ms = new Date(ms).setFullYear(now.getFullYear() + 1);
  return Math.floor(ms / 1000);
}

function windowsFor(key, subUsage, live) {
  if (key === 'claude') {
    const base = ((subUsage.claude && subUsage.claude.windows) || []).map((w) => ({ key: w.key, label: w.label, utilization: w.utilization, resetsAt: parseResetText(w.resets) }));
    Object.entries(live || {}).forEach(([k, v]) => {
      if (!v || v.utilization == null) return;
      const w = base.find((x) => x.key === k);
      if (w) {
        w.utilization = v.utilization;
        if (v.resetsAt) w.resetsAt = v.resetsAt;
      } else base.push({ key: k, label: k, utilization: v.utilization, resetsAt: v.resetsAt });
    });
    return base;
  }
  const groups = (subUsage.gemini && subUsage.gemini.groups) || [];
  const g = groups.find((x) => (key === 'gemini' ? /gemini/i.test(x.name) : !/gemini/i.test(x.name)));
  return g ? g.windows : [];
}

function quotaStatus(key, { subUsage, live, forced, threshold }) {
  const now = Date.now() / 1000;
  const f = forced && forced[key];
  if (f && f.until > now) return { exhausted: true, until: f.until, reason: f.reason || 'limite atingido', worst: 1 };
  let worst = 0;
  let until = null;
  let reason = '';
  windowsFor(key, subUsage || {}, live).forEach((w) => {
    if (w.utilization > worst) worst = w.utilization;
    if (w.utilization >= threshold && (!w.resetsAt || w.resetsAt > now)) {
      if (!until || (w.resetsAt && w.resetsAt > until)) until = w.resetsAt || null;
      reason = `${Math.round(w.utilization * 100)}% da ${/5|five|sess/i.test(w.key + w.label) ? 'janela de 5h' : 'semana'}`;
    }
  });
  return { exhausted: !!reason, until, reason, worst };
}

const LIMIT_ERROR = /usage limit|rate.?limit|limit (reached|exceeded)|reached your|quota|exhausted|resource_exhausted|\b429\b|too many requests|out of (credits|usage)/i;

function isLimitError(message) {
  return LIMIT_ERROR.test(String(message || ''));
}

const FALLBACK_ORDER = {
  claude: [/^gemini:claude-opus/, /^gemini:claude-sonnet/, /^gemini:gemini-4-neon$/, /^gemini:gemini/, /^gemini:/, /^gpt:/],
  gemini: [/^claude:opus$/, /^claude:sonnet$/, /^claude:/, /^gemini:claude-opus/, /^gemini:/, /^gpt:/],
  agy3p: [/^claude:opus$/, /^claude:/, /^gemini:gemini-4-neon$/, /^gemini:gemini/, /^gpt:/],
  gpt: [/^claude:opus$/, /^claude:/, /^gemini:claude-opus/, /^gemini:gemini-4-neon$/, /^gemini:/],
};

function pickFallback(current, choices, statusOf) {
  const from = quotaOf(current);
  for (const re of FALLBACK_ORDER[from] || []) {
    const c = choices.find((x) => re.test(x.value) && x.value !== current && quotaOf(x.value) !== from && !statusOf(quotaOf(x.value)).exhausted);
    if (c) return c.value;
  }
  return null;
}

function untilText(until) {
  if (!until) return '';
  const d = new Date(until * 1000);
  const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? `às ${hm}` : `${d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' })} ${hm}`;
}

module.exports = { QUOTA_NAME, quotaOf, quotaStatus, isLimitError, pickFallback, parseResetText, untilText, windowsFor };
