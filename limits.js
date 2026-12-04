'use strict';

const QUOTA_NAME = { claude: 'Claude', gemini: 'Gemini', agy3p: 'Claude/GPT via Antigravity', gpt: 'GPT (ChatGPT)', unified: 'Apotheosys (todas as IAs)' };
const STALE_MS = 6 * 3600 * 1000;

function quotaOf(value) {
  const [kind, ...rest] = String(value || '').split(':');
  if (kind === 'claude') return 'claude';
  if (kind === 'gpt') return 'gpt';
  if (kind === 'unified') return 'unified';
  return /^gemini/i.test(rest.join(':')) ? 'gemini' : 'agy3p';
}

function timeOnly(text, now) {
  const m = String(text)
    .trim()
    .match(/^(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]*)\))?$/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  const ap = (m[3] || '').toLowerCase();
  if (!ap && !m[2]) return null;
  if (h > 23 || min > 59) return null;
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  const d = new Date(now);
  d.setHours(h, min, 0, 0);
  if (d.getTime() <= now.getTime() - 60000) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function parseResetText(t, nowArg) {
  if (!t) return null;
  const now = nowArg ? new Date(nowArg) : new Date();
  const clean = String(t).replace(/\s*\([^)]*\)\s*$/, '').trim();
  const only = timeOnly(clean, now);
  if (only) return Math.floor(only / 1000);
  const norm = clean
    .replace(/\b(\d{1,2})\s*(am|pm)\b/i, '$1:00 $2')
    .replace(/(\d)(am|pm)\b/i, '$1 $2')
    .replace(/^(\w{3,9}\.? \d{1,2})(?:st|nd|rd|th)?,?\s*(?!\d{4})/i, `$1, ${now.getFullYear()} `);
  let ms = Date.parse(norm);
  if (Number.isNaN(ms)) return null;
  if (ms < now.getTime() - 86400000) {
    const d = new Date(ms);
    d.setFullYear(d.getFullYear() + 1);
    ms = d.getTime();
  }
  return Math.floor(ms / 1000);
}

function fresh(reading, nowMs) {
  return !!reading && (!reading.at || nowMs - reading.at < STALE_MS);
}

function windowsFor(key, subUsage, live, nowMs) {
  const now = nowMs || Date.now();
  const usage = subUsage || {};
  if (key === 'unified') return [];
  if (key === 'claude') {
    const reading = usage.claude;
    const base = ((reading && reading.windows) || [])
      .map((w) => ({ key: w.key, label: w.label, utilization: w.utilization, resetsAt: parseResetText(w.resets, now) }))
      .filter((w) => w.resetsAt || fresh(reading, now));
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
  if (key === 'gpt') {
    const reading = usage.gpt;
    const wins = ((reading && reading.windows) || []).filter((w) => w.resetsAt || fresh(reading, now));
    // o backend do ChatGPT disse que o uso normal está bloqueado: vale mais que as porcentagens
    if (reading && reading.blocked && fresh(reading, now)) {
      const resets = wins.map((w) => w.resetsAt).filter(Boolean);
      return [...wins, { key: 'blocked', label: 'Uso bloqueado pela OpenAI', utilization: 1, resetsAt: resets.length ? Math.max(...resets) : null }];
    }
    return wins;
  }
  const reading = usage.gemini;
  const groups = (reading && reading.groups) || [];
  const g = groups.find((x) => (key === 'gemini' ? /gemini/i.test(x.name) : !/gemini/i.test(x.name)));
  return g ? g.windows.filter((w) => w.resetsAt || fresh(reading, now)) : [];
}

// janela de um modelo só (semana do Opus, do Sonnet...): não conta como a IA inteira sem cota
const MODEL_WINDOW = /opus|sonnet|haiku|fable/i;

function quotaStatus(key, { subUsage, live, forced, threshold }) {
  const now = Date.now() / 1000;
  const f = forced && forced[key];
  if (f && f.until > now) return { exhausted: true, until: f.until, reason: f.reason || 'limite atingido', worst: 1 };
  let worst = 0;
  let until = null;
  let reason = '';
  windowsFor(key, subUsage || {}, live).forEach((w) => {
    if (w.resetsAt && w.resetsAt <= now) return;
    // sublimite de um modelo (ex.: semana do Opus) não trava a IA inteira: os outros modelos seguem
    if (MODEL_WINDOW.test(`${w.key || ''} ${w.label || ''}`)) return;
    if (w.utilization > worst) worst = w.utilization;
    if (w.utilization >= threshold) {
      if (!until || (w.resetsAt && w.resetsAt > until)) until = w.resetsAt || null;
      reason = `${Math.round(w.utilization * 100)}% da ${/5|five|sess/i.test(`${w.key} ${w.label}`) ? 'janela de 5h' : 'semana'}`;
    }
  });
  return { exhausted: !!reason, until, reason, worst };
}

const LIMIT_ERROR = /usage limit|rate.?limit|limit (reached|exceeded)|reached your|hit your (usage |rate )?limit|quota (exceeded|exhausted|reached)|exceeded (your |the )?(current )?quota|(usage|credits?) exhausted|resource_exhausted|(status|http|error|code)\W{0,3}429|429 too many|too many requests|out of (credits|usage)/i;

function isLimitError(message) {
  return LIMIT_ERROR.test(String(message || ''));
}

const FALLBACK_ORDER = {
  claude: [/^gemini:claude-opus/, /^gemini:claude-sonnet/, /^gemini:gemini-4-neon$/, /^gemini:gemini/, /^gemini:/, /^gpt:/],
  gemini: [/^claude:opus$/, /^claude:sonnet$/, /^claude:/, /^gemini:claude-opus/, /^gemini:/, /^gpt:/],
  agy3p: [/^claude:opus$/, /^claude:/, /^gemini:gemini-4-neon$/, /^gemini:gemini/, /^gpt:/],
  gpt: [/^claude:opus$/, /^claude:/, /^gemini:claude-opus/, /^gemini:gemini-4-neon$/, /^gemini:/],
  unified: [],
};

function pickFallback(current, choices, statusOf, skip) {
  const from = quotaOf(current);
  const avoid = new Set([from, ...(skip || [])]);
  for (const re of FALLBACK_ORDER[from] || []) {
    const c = choices.find((x) => re.test(x.value) && x.value !== current && !avoid.has(quotaOf(x.value)) && !statusOf(quotaOf(x.value)).exhausted);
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

module.exports = {
  MODEL_WINDOW, QUOTA_NAME, quotaOf, quotaStatus, isLimitError, pickFallback, parseResetText, untilText, windowsFor };
