'use strict';
const path = require('path');
const proc = require('./lib/proc');
const { findClaude } = require('./engines/claude');
const { findAgy } = require('./engines/gemini');
const { findOnPath, onPath } = require('./engines/locate');

// env: a conta da vez (CLAUDE_CONFIG_DIR / CODEX_HOME de uma conta extra)
function run(exe, args, timeoutMs, input, env) {
  return proc.run(exe, args, { timeoutMs, input, env });
}

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CLAUDE_MODELS = [
  { id: 'opus', name: 'Opus 5.5', description: 'Para trabalho complexo e o dia a dia' },
  { id: 'sonnet', name: 'Sonnet 5.5', description: 'Mais eficiente para tarefas simples' },
  { id: 'claude-fable-5-2', name: 'Fable 5.2', description: 'Para os desafios mais difíceis' },
  { id: 'haiku', name: 'Haiku 5.5', description: 'O mais rápido, para respostas rápidas' },
];

const EFFORT_SUFFIX = /-(low|medium|high|xhigh)$/;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

function groupAgyModels(rows) {
  const fams = new Map();
  rows.forEach(({ id, name }) => {
    const m = id.match(EFFORT_SUFFIX);
    const fam = m ? id.slice(0, -m[0].length) : id;
    const famName = name.replace(/\s*\((Low|Medium|High|XHigh)\)\s*$/i, '').trim();
    if (!fams.has(fam)) fams.set(fam, { fam, name: famName, efforts: [] });
    if (m) fams.get(fam).efforts.push(m[1]);
  });
  return [...fams.values()].map((f) => {
    const own = /^gemini/i.test(f.fam);
    const efforts = f.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    let description = own ? 'Gemini via Antigravity' : 'via Antigravity';
    if (/flash/i.test(f.fam)) description = 'Rápido e leve';
    else if (/orchestrator/i.test(f.fam)) description = 'Orquestrador do Antigravity';
    return {
      value: 'gemini:' + f.fam,
      name: f.name,
      description,
      group: own ? 'Gemini' : 'Outros via Antigravity',
      efforts,
      defaultEffort: efforts.includes('high') ? 'high' : efforts[efforts.length - 1] || null,
    };
  });
}

const PROVIDERS = {
  claude: {
    id: 'claude',
    name: 'Claude',
    via: 'Claude Code',
    installUrl: 'https://claude.com/claude-code',
    exe: (cfg) => findClaude(cfg.get('claudePath')),
    loginArgs: ['auth', 'login'],
    logoutArgs: ['auth', 'logout'],
    async detect(exe, ctx) {
      const r = await run(exe, ['auth', 'status'], 20000, undefined, ctx && ctx.env);
      if (r.missing) return { status: 'missing', detail: 'Claude Code não encontrado' };
      let info = null;
      try {
        info = JSON.parse(r.out.slice(r.out.indexOf('{')));
      } catch {
      }
      if (!info || !info.loggedIn) return { status: 'disconnected', detail: 'Não conectado' };
      const plan = info.subscriptionType || info.planTier || info.authMethod || '';
      return {
        status: 'connected',
        detail: [plan && plan.charAt(0).toUpperCase() + plan.slice(1), info.email].filter(Boolean).join(' · '),
        plan,
        email: info.email || '',
        models: CLAUDE_MODELS.map((m) => ({
          value: 'claude:' + m.id,
          name: m.name,
          description: m.description,
          group: 'Claude',
          efforts: CLAUDE_EFFORTS,
          defaultEffort: 'medium',
        })),
      };
    },
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini',
    via: 'Antigravity',
    installUrl: 'https://antigravity.google',
    exe: (cfg) => findAgy(cfg.get('path')),
    loginArgs: [],
    logoutArgs: null,
    async detect(exe, ctx) {
      const env = ctx && ctx.env;
      let r = await run(exe, ['models'], 45000, undefined, env);
      if (!r.missing && !/\t/.test(r.out)) r = await run(exe, ['models'], 45000, undefined, env);
      if (r.missing) return { status: 'missing', detail: 'Antigravity CLI (agy) não encontrado' };
      const rows = [];
      r.out.split(/\r?\n/).forEach((line) => {
        const m = line.match(/^(\S+)\t(.+)$/);
        if (m) rows.push({ id: m[1], name: m[2] });
      });
      const models = groupAgyModels(rows);
      if (!models.length) {
        const why = (r.err || r.out || '').trim().split(/\r?\n/).pop();
        return { status: 'disconnected', detail: why && /auth|login|sign/i.test(why) ? 'Não conectado' : why || 'Não conectado' };
      }
      return { status: 'connected', detail: 'Google · Antigravity', models };
    },
  },
  gpt: {
    id: 'gpt',
    name: 'GPT',
    via: 'Codex (conta do ChatGPT)',
    installUrl: 'https://developers.openai.com/codex/cli',
    installCommand: 'npm install -g @openai/codex @agentclientprotocol/codex-acp',
    exe: (cfg) => findOnPath('codex', cfg.get('codexPath')),
    acpExe: (cfg) => findOnPath('codex-acp', cfg.get('codexAcpPath')),
    loginArgs: ['login'],
    logoutArgs: ['logout'],
    async detect(exe, ctx) {
      const r = await run(exe, ['login', 'status'], 20000, undefined, ctx && ctx.env);
      if (r.missing) return { status: 'missing', detail: 'Codex CLI não encontrado' };
      const text = `${r.out}\n${r.err}`;
      if (/not logged in/i.test(text) || !/logged in/i.test(text)) return { status: 'disconnected', detail: 'Não conectado' };
      const how = (text.match(/logged in (?:using|with) ([^\r\n]+)/i) || [])[1] || 'ChatGPT';
      const cached = ctx && ctx.cachedModels && ctx.cachedModels.length ? ctx.cachedModels : null;
      const models = cached || [{ value: 'gpt:default', name: 'GPT (padrão do Codex)', description: 'O modelo configurado no seu Codex', group: 'GPT' }];
      if (ctx && ctx.native) return { status: 'connected', detail: `${how.trim()} · Codex CLI`, loggedIn: true, native: true, models };
      const acpExe = ctx && ctx.acpExe;
      const acpOk = !!acpExe && (path.isAbsolute(acpExe) ? proc.isFile(acpExe) : !!onPath(acpExe));
      if (!acpOk) return { status: 'missing', detail: 'Logado, mas falta o adaptador codex-acp', loggedIn: true };
      return { status: 'connected', detail: how.trim(), loggedIn: true, models };
    },
  },
};

const MODEL_EFFORT = /[-/](minimal|low|medium|high|xhigh)$/i;

function groupGptModels(list) {
  const fams = new Map();
  (list || []).forEach((m) => {
    const id = m.modelId || m.id || m.value;
    if (!id) return;
    const e = id.match(MODEL_EFFORT);
    const fam = e ? id.slice(0, -e[0].length) : id;
    const name = String(m.name || id).replace(/\s*[(/]\s*(minimal|low|medium|high|xhigh)\s*\)?\s*$/i, '').trim();
    if (!fams.has(fam)) fams.set(fam, { fam, name, efforts: [], ids: {} });
    const f = fams.get(fam);
    const lv = e ? e[1].toLowerCase() : 'default';
    if (e) f.efforts.push(lv);
    f.ids[lv] = id;
  });
  const ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh'];
  return [...fams.values()].map((f) => {
    const efforts = f.efforts.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
    return {
      value: 'gpt:' + f.fam,
      name: f.name,
      description: 'via Codex',
      group: 'GPT',
      efforts,
      defaultEffort: efforts.includes('medium') ? 'medium' : efforts[0] || null,
      ids: f.ids,
    };
  });
}

const UNIFIED_CHOICE = {
  value: 'unified:auto',
  name: 'Apotheosys (todas as IAs)',
  description: 'Escolhe a melhor IA conectada para cada parte e troca sozinho quando uma bate o limite',
  group: 'Apotheosys',
  efforts: [],
  defaultEffort: null,
};

function unifiedChoice(connectedIds) {
  const ids = (connectedIds || []).filter(Boolean);
  return ids.length ? { ...UNIFIED_CHOICE, members: ids } : null;
}

async function fetchClaudeUsage(exe, env) {
  const r = await run(exe, ['-p', '/usage', '--output-format', 'json', '--no-session-persistence'], 40000, undefined, env);
  let text = '';
  try {
    text = JSON.parse(r.out.slice(r.out.indexOf('{'))).result || '';
  } catch {
    text = r.out;
  }
  const windows = [];
  const LABEL = [
    [/^current session$/i, 'Sessão (janela de 5h)', 'five_hour'],
    [/^current week \(all models\)$/i, 'Semana (todos os modelos)', 'seven_day'],
    [/^current week \((.+)\)$/i, 'Semana ($1)', null],
  ];
  text.split(/\r?\n/).forEach((line) => {
    const m = line.match(/^\s*(Current [^:]+):\s*(\d+(?:\.\d+)?)%\s*used(?:\s*·\s*resets\s*(.+?))?\s*(?:\([^)]*\))?\s*$/i);
    if (!m) return;
    let label = m[1];
    let key = null;
    for (const [re, pt, k] of LABEL) {
      if (re.test(m[1])) {
        label = m[1].replace(re, pt);
        key = k;
        break;
      }
    }
    windows.push({ key, label, utilization: Number(m[2]) / 100, resets: (m[3] || '').trim() });
  });
  const i = text.search(/What's contributing/i);
  const insights = i >= 0 ? text.slice(i).split(/\r?\n/).slice(2).join('\n').trim() : '';
  return { windows, insights, at: Date.now(), ok: windows.length > 0 };
}

async function fetchGeminiUsage(exe, env) {
  const timeoutSec = 60;
  const r = await run(exe, ['-p', '/usage', '--output-format', 'json', '--print-timeout', `${timeoutSec}s`], (timeoutSec + 15) * 1000, undefined, env);
  let data = null;
  try {
    data = JSON.parse(r.out.slice(r.out.indexOf('{')));
  } catch {
  }
  const groups = ((data && data.command && data.command.data && data.command.data.groups) || []).map((g) => ({
    name: /^gemini/i.test(g.name) ? 'Modelos Gemini' : g.name.replace(/^Claude and GPT models$/i, 'Claude e GPT (via Antigravity)'),
    models: String(g.description || '').replace(/^Models within this group:\s*/i, ''),
    windows: (g.buckets || []).map((b) => {
      const rem = b.remaining_fraction === null || b.remaining_fraction === undefined || b.remaining_fraction === '' ? NaN : Number(b.remaining_fraction);
      const utilization = Number.isFinite(rem) ? Math.max(0, Math.min(1, 1 - rem)) : 0;
      const resetMs = b.reset_time ? Date.parse(b.reset_time) : NaN;
      return {
        key: b.window === '5h' ? 'five_hour' : b.window === 'weekly' ? 'seven_day' : b.window,
        label: b.window === '5h' ? 'Janela de 5h' : b.window === 'weekly' ? 'Semana' : b.name,
        utilization,
        resetsAt: Number.isFinite(resetMs) ? Math.floor(resetMs / 1000) : null,
      };
    }),
  }));
  return { groups, at: Date.now(), ok: groups.length > 0 };
}

module.exports = { PROVIDERS, run, groupAgyModels, groupGptModels, fetchClaudeUsage, fetchGeminiUsage, UNIFIED_CHOICE, unifiedChoice };
