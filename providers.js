'use strict';
const cp = require('child_process');
const path = require('path');
const { findClaude } = require('./engines/claude');
const { findAgy } = require('./engines/gemini');
const { findOnPath, onPath } = require('./engines/locate');

function run(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let child;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    try {
      child = cp.spawn(exe, args, { windowsHide: true, shell: !path.isAbsolute(exe), env: process.env });
    } catch (e) {
      return resolve({ code: -1, out: '', err: e.message, missing: true });
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
      }
      finish({ code: -1, out, err: err || 'tempo esgotado' });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => finish({ code: -1, out, err: e.message, missing: e.code === 'ENOENT' }));
    child.on('close', (code) => {
      const missing = !out.trim() && (code === 9009 || code === 127 || /not recognized|reconhecido|command not found/i.test(err));
      finish({ code, out, err, missing });
    });
  });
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
    async detect(exe) {
      const r = await run(exe, ['auth', 'status'], 20000);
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
    async detect(exe) {
      let r = await run(exe, ['models'], 45000);
      if (!r.missing && !/\t/.test(r.out)) r = await run(exe, ['models'], 45000);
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
      const r = await run(exe, ['login', 'status'], 20000);
      if (r.missing) return { status: 'missing', detail: 'Codex CLI não encontrado' };
      const text = `${r.out}\n${r.err}`;
      if (/not logged in/i.test(text) || !/logged in/i.test(text)) return { status: 'disconnected', detail: 'Não conectado' };
      const acpOk = require('path').isAbsolute(ctx.acpExe) || !!onPath(ctx.acpExe);
      if (!acpOk) return { status: 'missing', detail: 'Logado, mas falta o adaptador codex-acp' };
      const how = (text.match(/logged in (?:using|with) ([^\r\n]+)/i) || [])[1] || 'ChatGPT';
      const cached = ctx.cachedModels && ctx.cachedModels.length ? ctx.cachedModels : null;
      return {
        status: 'connected',
        detail: how.trim(),
        models: cached || [{ value: 'gpt:default', name: 'GPT (padrão do Codex)', description: 'O modelo configurado no seu Codex', group: 'GPT' }],
      };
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

async function fetchClaudeUsage(exe) {
  const r = await run(exe, ['-p', '/usage', '--output-format', 'json', '--no-session-persistence'], 40000);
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

async function fetchGeminiUsage(exe) {
  const r = await run(exe, ['-p', '/usage', '--output-format', 'json', '--print-timeout', '60s'], 45000);
  let data = null;
  try {
    data = JSON.parse(r.out.slice(r.out.indexOf('{')));
  } catch {
  }
  const groups = ((data && data.command && data.command.data && data.command.data.groups) || []).map((g) => ({
    name: /^gemini/i.test(g.name) ? 'Modelos Gemini' : g.name.replace(/^Claude and GPT models$/i, 'Claude e GPT (via Antigravity)'),
    models: String(g.description || '').replace(/^Models within this group:\s*/i, ''),
    windows: (g.buckets || []).map((b) => ({
      key: b.window === '5h' ? 'five_hour' : b.window === 'weekly' ? 'seven_day' : b.window,
      label: b.window === '5h' ? 'Janela de 5h' : b.window === 'weekly' ? 'Semana' : b.name,
      utilization: Math.max(0, Math.min(1, 1 - Number(b.remaining_fraction))),
      resetsAt: b.reset_time ? Math.floor(Date.parse(b.reset_time) / 1000) : null,
    })),
  }));
  return { groups, at: Date.now(), ok: groups.length > 0 };
}

module.exports = { PROVIDERS, run, groupAgyModels, groupGptModels, fetchClaudeUsage, fetchGeminiUsage };
