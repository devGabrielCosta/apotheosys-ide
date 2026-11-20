'use strict';
const vscode = require('vscode');
const path = require('path');
const os = require('os');
const fs = require('fs');
const cp = require('child_process');
const crypto = require('crypto');
const { ClaudeEngine } = require('./engines/claude');
const { GeminiEngine } = require('./engines/gemini');
const { orchestratorPrompt } = require('./orchestrator/prompt');
const { PROVIDERS, run, fetchClaudeUsage, fetchGeminiUsage, groupGptModels } = require('./providers');
const { QUOTA_NAME, quotaOf, quotaStatus, isLimitError, pickFallback, untilText, windowsFor } = require('./limits');
const { SessionStore } = require('./sessions');
const { RulesPanel } = require('./rules-panel');
const { HubView } = require('./hub-view');
const { RulesStore, MemoryStore, SkillsStore, AgentsStore } = require('./knowledge');
const { quickAI, validateRulePrompt, tagMemoryPrompt, draftSkillPrompt } = require('./ai-quick');

const USAGE_FETCHERS = { claude: fetchClaudeUsage, gemini: fetchGeminiUsage };

const ACCESS_LABEL = { ask: 'pedir tudo', edits: 'edita sem pedir', auto: 'quase tudo', full: 'acesso total' };
const ACCESS_MODES = {
  ask: { claude: 'manual', gemini: 'default', gpt: 'ask' },
  edits: { claude: 'acceptEdits', gemini: 'accept-edits', gpt: 'edits' },
  auto: { claude: 'auto', gemini: 'auto', gpt: 'auto' },
  full: { claude: 'bypassPermissions', gemini: 'auto', gpt: 'full' },
};

function driveRoots() {
  if (process.platform !== 'win32') return ['/'];
  const roots = [];
  for (let c = 67; c <= 90; c++) {
    const root = String.fromCharCode(c) + ':\\';
    try {
      if (fs.existsSync(root)) roots.push(root);
    } catch {
    }
  }
  return roots;
}

function detectElevated() {
  if (process.platform !== 'win32') return Promise.resolve(typeof process.getuid === 'function' && process.getuid() === 0);
  return new Promise((resolve) => {
    cp.exec('net session', { windowsHide: true }, (err) => resolve(!err));
  });
}

const VIEW_ID = 'apotheosys.chat';
const HUB_EVENTS = new Set(['session', 'providers', 'subUsage', 'busy', 'permission', 'permissionsCancelled', 'turnEnd', 'recent', 'settings', 'kb', 'reset']);
const DEFAULT_ORCHESTRATOR = 'claude:opus';

const AUTONOMY = [
  { value: 'perguntar', name: 'Perguntar antes', description: 'Mostra o plano antes de criar agentes e pede permissão para editar e rodar comandos.' },
  { value: 'auto', name: 'Automático', description: 'Decide e executa. Só pergunta antes de ações irreversíveis.' },
  { value: 'planejar', name: 'Só planejar', description: 'Lê e propõe, não edita nada.' },
];

function detectRepos(cwd) {
  const isRepo = (d) => {
    try {
      return fs.existsSync(path.join(d, '.git'));
    } catch {
      return false;
    }
  };
  if (isRepo(cwd)) return { root: true, list: [] };
  const list = [];
  const skip = /^(node_modules|\.git|dist|build|out|\.next|coverage|vendor|\.venv|venv)$/i;
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || skip.test(e.name) || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (isRepo(full)) list.push(path.relative(cwd, full).replace(/\\/g, '/'));
      else if (depth < 2 && list.length < 30) walk(full, depth + 1);
    }
  };
  walk(cwd, 1);
  return { root: false, list };
}

function nodeRuntime() {
  const configured = vscode.workspace.getConfiguration('apotheosys').get('nodePath');
  if (configured) return { command: configured, env: {} };
  return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

function workspaceCwd() {
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length ? folders[0].uri.fsPath : os.homedir();
}

function config() {
  return vscode.workspace.getConfiguration('apotheosys');
}

function normPath(p) {
  return String(p || '').replace(/^\/(?=[a-zA-Z]:)/, '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
}

function timeAgo(iso) {
  const t = Date.parse(iso);
  if (!t) return '';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'agora';
  if (s < 3600) return `há ${Math.round(s / 60)} min`;
  if (s < 86400) return `há ${Math.round(s / 3600)} h`;
  return new Date(t).toLocaleDateString('pt-BR');
}

const LOGIN_RE = /auth|login|credential|sign.?in|unauthenticated|not logged/i;

class ApotheosysProvider {
  constructor(context) {
    this.context = context;
    this.output = vscode.window.createOutputChannel('Apotheosys');
    this.view = null;
    this.engine = null;
    this.starting = null;
    this.busy = false;
    this.permissions = new Map();
    this.permSeq = 0;
    this.unseen = 0;
    this.providers = {};
    this.detecting = null;
    this.loginPolls = {};
    let saved = context.globalState.get('orchestrator', DEFAULT_ORCHESTRATOR);
    if (!/^(claude|gemini):/.test(saved)) saved = DEFAULT_ORCHESTRATOR;
    this.orchestrator = saved;
    this.preferred = saved;
    this.fallback = null;
    this.forcedLimits = {};
    this.liveLimits = {};
    this.transcript = [];
    this.turnText = '';
    this.handoff = null;
    this.helperNoteKey = '';
    this.store = new SessionStore(path.join(context.globalStorageUri.fsPath, 'sessions'));
    this.kbDir = context.globalStorageUri.fsPath;
    this.rules = new RulesStore(this.kbDir);
    this.memory = new MemoryStore(this.kbDir);
    this.skills = new SkillsStore();
    this.agents = new AgentsStore();
    this.rulesPanel = new RulesPanel(this);
    this.hub = new HubView(this);
    this.runningAgents = new Map();
    this.agySubs = [];
    this.subWarned = new Set();
    this.pendingKills = new Set();
    this.rulesKey = '';
    this.session = null;
    this.pendingResume = null;
    this.autonomy = context.globalState.get('autonomy', 'perguntar');
    this.efforts = context.globalState.get('efforts', {});
    this.subUsage = context.globalState.get('subUsage', {});
    this.usageFetch = {};
    this.lastEditor = vscode.window.activeTextEditor;

    this.disposables = [
      this.output,
      vscode.window.onDidChangeActiveTextEditor((ed) => {
        if (ed) this.lastEditor = ed;
        this.postActiveFile();
      }),
      vscode.window.onDidChangeTextEditorSelection((ev) => {
        if (ev.textEditor === vscode.window.activeTextEditor) {
          this.lastEditor = ev.textEditor;
          this.postActiveFile();
        }
      }),
      vscode.workspace.onDidCloseTextDocument(() => this.postActiveFile()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('apotheosys.access') && !this.applyingAccess) this.onAccessChanged().catch((err) => this.postError(err));
        if (e.affectsConfiguration('apotheosys.limits') || e.affectsConfiguration('apotheosys.subagents')) {
          this.postSettings();
          this.postSession();
        }
      }),
    ];
    this.isAdmin = false;
    detectElevated().then((v) => {
      this.isAdmin = v;
      this.postSettings();
    });
  }

  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.postError(e)));
    view.onDidChangeVisibility(() => view.visible && this.clearBadge());
    view.onDidDispose(() => {
      this.view = null;
      this.stop();
    });
  }

  post(msg) {
    if (this.session && (msg.type === 'update' || msg.type === 'turnEnd' || msg.type === 'note')) this.store.record(this.session, msg);
    if (this.view) this.view.webview.postMessage(msg);
    if (msg.type === 'turnEnd' || msg.type === 'reset') for (const [id, isAsync] of this.runningAgents) if (!isAsync || msg.type === 'reset') this.runningAgents.delete(id);
    if (HUB_EVENTS.has(msg.type) || (msg.type === 'update' && msg.update && /tool_call/.test(msg.update.sessionUpdate))) this.hub.schedule();
  }

  newSessionRecord() {
    this.session = this.store.create({ cwd: workspaceCwd(), orchestrator: this.orchestrator, orchestratorName: this.orchestratorName() });
  }

  saveSession() {
    const s = this.session;
    if (!s) return;
    s.orchestrator = this.orchestrator;
    s.orchestratorName = this.orchestratorName();
    s.transcript = this.transcript;
    if (this.engine && this.engine.sessionId) s.engines = { ...s.engines, [this.engine.kind]: this.engine.sessionId };
    try {
      this.store.save(s);
    } catch (e) {
      this.output.appendLine(`[sessões] não consegui salvar: ${e.message}`);
    }
    this.postRecent();
  }

  postRecent() {
    const cwd = normPath(workspaceCwd());
    const list = this.store
      .list()
      .filter((x) => normPath(x.cwd) === cwd && (!this.session || x.id !== this.session.id))
      .slice(0, 5)
      .map((x) => ({ ...x, when: timeAgo(new Date(x.updated).toISOString()) }));
    this.post({ type: 'recent', list });
  }

  restoreSession(id) {
    const s = this.store.load(id);
    if (!s) {
      vscode.window.showWarningMessage('Não encontrei essa conversa salva.');
      return false;
    }
    if (this.busy) this.cancel();
    this.saveSession();
    this.stop();
    this.session = s;
    this.transcript = s.transcript || [];
    if (s.orchestrator && this.orchestratorChoices().some((c) => c.value === s.orchestrator)) this.orchestrator = s.orchestrator;
    this.pendingResume = { engines: s.engines || {} };
    this.handoff = null;
    this.post({ type: 'reset' });
    this.post({ type: 'replay', events: s.events || [] });
    this.setTitle(s.title || '');
    this.postSession();
    this.postRecent();
    return true;
  }

  async startFromPending() {
    const p = this.pendingResume;
    this.pendingResume = null;
    const kind = this.orchestrator.split(':')[0];
    const sid = p.engines && p.engines[kind];
    if (sid) {
      this.silent = true;
      try {
        await this.start({ sessionId: sid, resumed: true }, true);
        this.resumedFrom = sid;
        return;
      } catch (e) {
        this.output.appendLine(`[sessões] não deu para retomar a sessão da IA (${e.message}); seguindo com o resumo`);
      } finally {
        this.silent = false;
      }
    }
    if (this.transcript.length) this.handoff = { intro: 'esta conversa foi reaberta e você está continuando de onde ela parou' };
    await this.start(null, true);
  }

  restoreLastOnOpen() {
    if (this.session || this.engine || config().get('sessions.restoreLast', true) === false) return;
    const cwd = normPath(workspaceCwd());
    const last = this.store.list().find((x) => normPath(x.cwd) === cwd);
    if (last) this.restoreSession(last.id);
  }

  bump() {
    if (this.view && this.view.visible) return;
    this.unseen++;
    this.updateBadge();
  }

  clearBadge() {
    this.unseen = 0;
    this.updateBadge();
  }

  updateBadge() {
    const pend = this.permissions.size;
    const total = pend + this.unseen;
    const parts = [];
    if (pend) parts.push(`${pend} ${pend === 1 ? 'permissão esperando você' : 'permissões esperando você'}`);
    if (this.unseen) parts.push(`${this.unseen} ${this.unseen === 1 ? 'resposta nova' : 'respostas novas'}`);
    const badge = total ? { value: total, tooltip: `Apotheosys: ${parts.join(' · ')}` } : undefined;
    if (this.view) this.view.badge = badge;
    if (this.hub.view) this.hub.view.badge = badge;
    this.hub.schedule();
  }

  hubState() {
    const cwd = normPath(workspaceCwd());
    const k = this.kbConfig();
    const a = this.access();
    const aut = AUTONOMY.find((x) => x.value === this.autonomy);
    const providerLimits = (id) => {
      const keys = id === 'claude' ? ['claude'] : id === 'gemini' ? ['gemini', 'agy3p'] : ['gpt'];
      const out = [];
      keys.forEach((key) => {
        const st = this.quota(key);
        const wins = windowsFor(key, this.subUsage, this.liveLimits);
        const five = wins.find((w) => w.key === 'five_hour');
        const week = wins.find((w) => w.key === 'seven_day');
        const label = key === 'agy3p' ? 'Claude/GPT via agy' : null;
        if (five) out.push({ label: label ? `${label} · 5h` : 'Janela de 5h', utilization: five.utilization, exhausted: st.exhausted, until: untilText(st.until) });
        if (week && !label) out.push({ label: 'Semana', utilization: week.utilization, exhausted: false });
      });
      return out;
    };
    return {
      orchestrator: this.orchestratorName(),
      effort: this.currentEffort(),
      autonomy: aut ? aut.name : this.autonomy,
      accessLevel: a.level,
      accessLabel: { ask: 'Pedir tudo', edits: 'Edita sem pedir', auto: 'Quase tudo', full: 'Acesso total' }[a.level],
      fallback: this.fallback && this.orchestrator !== this.preferred ? `${this.fallback.from} volta ${untilText(this.fallback.until) || 'depois'}` : '',
      busy: this.busy,
      runningAgents: [...this.runningAgents.values()].filter((isAsync) => !isAsync).length + this.agySubs.filter((x) => x.status === 'running').length,
      pendingPermissions: this.permissions.size,
      unseen: this.unseen,
      title: this.session && this.session.title,
      providers: Object.values(PROVIDERS).map((pv) => ({
        id: pv.id,
        name: pv.name,
        status: (this.providers[pv.id] || {}).status || 'checking',
        enabled: !this.disabledProviders().has(pv.id),
        limits: (this.providers[pv.id] || {}).status === 'connected' ? providerLimits(pv.id) : [],
      })),
      rulesActive: k.rulesOn ? this.rules.active(workspaceCwd()).length : 0,
      memories: this.memory.all(workspaceCwd()).length,
      skills: this.skills.list(workspaceCwd(), k.disabledSkills).filter((x) => x.enabled).length,
      recent: this.store
        .list()
        .filter((x) => normPath(x.cwd) === cwd)
        .slice(0, 6)
        .map((x) => ({ id: x.id, title: x.title, turns: x.turns, when: timeAgo(new Date(x.updated).toISOString()), current: !!(this.session && x.id === this.session.id) })),
    };
  }

  setTitle(title) {
    if (this.view) this.view.description = title || '';
  }

  postError(e) {
    const message = String((e && e.message) || e);
    this.output.appendLine('[erro] ' + message);
    this.post({ type: 'error', message, login: LOGIN_RE.test(message), running: !!this.engine });
  }

  loggedIn(id) {
    return !!(this.providers[id] && this.providers[id].status === 'connected');
  }

  disabledProviders() {
    return new Set(config().get('disabledProviders', []) || []);
  }

  connected(id) {
    return this.loggedIn(id) && !this.disabledProviders().has(id);
  }

  async setProviderEnabled(id, on) {
    const c = config();
    this.prevOrchestratorName = this.orchestratorName();
    const dis = this.disabledProviders();
    if (on) dis.delete(id);
    else dis.add(id);
    await c.update('disabledProviders', [...dis], vscode.ConfigurationTarget.Global);
    const name = PROVIDERS[id] ? PROVIDERS[id].name : id;
    this.postProviders();
    this.postMentions();
    this.postSession();
    this.hub.schedule();
    this.post({ type: 'note', text: on ? `${name} ligado de novo.` : `${name} desligado: não orquestra, não vira agente e não entra na reserva até você ligar de novo.` });
    if (this.busy) {
      this.pendingProviderChange = { id, on };
      return;
    }
    await this.applyProviderChange(id, on);
  }

  async applyProviderChange(id, on) {
    const kind = this.orchestrator.split(':')[0];
    if (!on && kind === id) {
      const prevName = this.prevOrchestratorName || this.orchestratorName();
      if (!this.resolveOrchestrator()) {
        this.stop();
        this.postSession();
        this.post({ type: 'status', state: 'noProviders' });
        return;
      }
      if (!this.engine) return this.postSession();
      if (this.transcript.length) this.handoff = { intro: `você está assumindo esta conversa porque o usuário desligou ${prevName}` };
      await this.start(null, true);
      this.post({ type: 'note', text: `Segui com ${this.orchestratorName()} no lugar de ${prevName}, com o resumo da conversa.` });
      this.postSession();
      return;
    }
    if (!this.engine && on && !this.resolveOrchestrator()) return;
    if (!this.engine) return this.ensureStarted(true);
    await this.restartKeepingChat();
  }

  orchestratorChoices() {
    const list = [];
    Object.keys(PROVIDERS).forEach((id) => {
      if (this.connected(id)) list.push(...(this.providers[id].models || []));
    });
    return list;
  }

  currentChoice() {
    return this.orchestratorChoices().find((x) => x.value === this.orchestrator) || null;
  }

  orchestratorName() {
    const o = this.currentChoice();
    return o ? o.name : this.orchestrator.split(':').slice(1).join(':');
  }

  currentEffort() {
    const o = this.currentChoice();
    if (!o || !o.efforts || !o.efforts.length) return null;
    const saved = this.efforts[this.orchestrator];
    return o.efforts.includes(saved) ? saved : o.defaultEffort || o.efforts[0];
  }

  engineModelId() {
    const [kind, ...rest] = this.orchestrator.split(':');
    const base = rest.join(':');
    const effort = this.currentEffort();
    if (kind === 'gpt') {
      const c = this.currentChoice();
      return (c && c.ids && (c.ids[effort] || c.ids.default)) || base;
    }
    return kind === 'gemini' && effort ? `${base}-${effort}` : base;
  }

  resolveOrchestrator() {
    const choices = this.orchestratorChoices();
    if (choices.some((c) => c.value === this.orchestrator)) return true;
    const fallback = choices.find((c) => c.value === DEFAULT_ORCHESTRATOR) || choices[0];
    if (!fallback) return false;
    this.orchestrator = fallback.value;
    return true;
  }

  postProviders() {
    this.post({
      type: 'providers',
      list: Object.values(PROVIDERS).map((p) => ({
        id: p.id,
        name: p.name,
        via: p.via,
        canLogout: !!p.logoutArgs,
        ...(this.providers[p.id] || { status: 'checking', detail: 'Verificando…' }),
        enabled: !this.disabledProviders().has(p.id),
        models: undefined,
        loggingIn: !!this.loginPolls[p.id],
      })),
    });
  }

  refreshProviders() {
    if (this.detecting) return this.detecting;
    this.detecting = (async () => {
      this.postProviders();
      await Promise.all(
        Object.values(PROVIDERS).map(async (p) => {
          let result;
          try {
            result = await p.detect(p.exe(config()), this.detectCtx(p));
          } catch (e) {
            result = { status: 'disconnected', detail: e.message };
          }
          this.providers[p.id] = result;
          this.output.appendLine(`[contas] ${p.name}: ${result.status} ${result.detail || ''}`);
          this.postProviders();
        })
      );
    })().finally(() => (this.detecting = null));
    return this.detecting;
  }

  detectCtx(p) {
    return { acpExe: p.acpExe ? p.acpExe(config()) : null, cachedModels: p.id === 'gpt' ? this.context.globalState.get('gptModels', []) : null };
  }

  onGptModels(list) {
    const models = groupGptModels(list);
    if (!models.length) return;
    this.context.globalState.update('gptModels', models);
    if (this.providers.gpt) this.providers.gpt.models = models;
    if (this.orchestrator === 'gpt:default') this.output.appendLine(`[gpt] ${models.length} modelos disponíveis no Codex`);
    this.postSession();
  }

  login(id) {
    const p = PROVIDERS[id];
    if (!p) return;
    const exe = p.exe(config());
    const opts = { name: `Conectar ${p.name}`, cwd: workspaceCwd(), location: { viewColumn: vscode.ViewColumn.Beside } };
    if (path.isAbsolute(exe)) {
      opts.shellPath = exe;
      opts.shellArgs = p.loginArgs;
    }
    const term = vscode.window.createTerminal(opts);
    if (!opts.shellPath) term.sendText([exe, ...p.loginArgs].join(' '));
    term.show();
    this.pollLogin(id);
  }

  pollLogin(id) {
    clearInterval(this.loginPolls[id]);
    const p = PROVIDERS[id];
    const started = Date.now();
    const check = async () => {
      try {
        const r = await p.detect(p.exe(config()), this.detectCtx(p));
        if (r.status === 'connected' || Date.now() - started > 5 * 60 * 1000) {
          clearInterval(this.loginPolls[id]);
          delete this.loginPolls[id];
          this.providers[id] = r;
          this.postProviders();
          if (r.status === 'connected') this.onProvidersChanged();
        }
      } catch {
      }
    };
    this.loginPolls[id] = setInterval(check, id === 'gemini' ? 6000 : 3000);
    this.postProviders();
  }

  async logout(id) {
    const p = PROVIDERS[id];
    if (!p || !p.logoutArgs) return;
    const ok = await vscode.window.showWarningMessage(`Desconectar ${p.name} do Apotheosys? Isso faz logout da CLI (${p.via}) neste computador.`, { modal: true }, 'Desconectar');
    if (ok !== 'Desconectar') return;
    await run(p.exe(config()), p.logoutArgs, 20000);
    await this.refreshProviders();
    this.onProvidersChanged();
  }

  install(id) {
    const p = PROVIDERS[id];
    if (!p) return;
    if (!p.installCommand) return vscode.env.openExternal(vscode.Uri.parse(p.installUrl));
    const term = vscode.window.createTerminal({ name: `Instalar ${p.name}`, cwd: workspaceCwd(), location: { viewColumn: vscode.ViewColumn.Beside } });
    term.sendText(p.installCommand);
    term.show();
    this.pollLogin(id);
  }

  postSubUsage() {
    this.post({ type: 'subUsage', usage: this.subUsage, loading: Object.keys(this.usageFetch) });
  }

  refreshUsage(force) {
    Object.keys(USAGE_FETCHERS).forEach((id) => {
      if (!this.connected(id) || this.usageFetch[id]) return;
      const last = this.subUsage[id];
      if (last && !force && Date.now() - last.at < 60000) return;
      this.usageFetch[id] = USAGE_FETCHERS[id](PROVIDERS[id].exe(config()))
        .then((u) => {
          if (u.ok) {
            this.subUsage = { ...this.subUsage, [id]: u };
            this.context.globalState.update('subUsage', this.subUsage);
          } else this.output.appendLine(`[uso] não consegui ler o /usage do ${PROVIDERS[id].name}`);
        })
        .catch((e) => this.output.appendLine(`[uso] ${PROVIDERS[id].name}: ${e.message}`))
        .finally(() => {
          delete this.usageFetch[id];
          this.postSubUsage();
          this.postSession();
        });
    });
    this.postSubUsage();
  }

  onProvidersChanged() {
    this.refreshUsage();
    this.postMentions();
    const kind = this.orchestrator.split(':')[0];
    const needsRestart = !this.engine || !this.connected(kind);
    if (!this.resolveOrchestrator()) {
      this.stop();
      this.postSession();
      this.post({ type: 'status', state: 'noProviders' });
      return;
    }
    if (needsRestart) this.restart().catch((e) => this.postError(e));
    else this.postSession();
  }

  postSession() {
    const choices = this.orchestratorChoices();
    const opts = [{ id: 'autonomy', name: 'Autonomia', type: 'select', currentValue: this.autonomy, options: AUTONOMY }];
    opts.push(...((this.engine && this.engine.configOptions) || []));
    const kind = this.orchestrator.split(':')[0];
    this.post({
      type: 'session',
      configOptions: opts,
      orchestrators: choices,
      orchestrator: choices.length ? this.orchestrator : null,
      orchestratorName: this.orchestratorName(),
      effort: this.currentEffort(),
      subtitle: choices.length ? '' : 'Conecte uma IA para começar',
      engine: kind,
      plans: {
        claude: (this.providers.claude && this.providers.claude.plan) || '',
        gemini: (this.engine && this.engine.kind === 'gemini' && this.engine.tier) || '',
      },
      fallback: this.fallback && this.orchestrator !== this.preferred ? { ...this.fallback, untilText: untilText(this.fallback.until) } : null,
      subLimits: this.subLimits(),
      quotas: ['claude', 'gemini', 'agy3p', 'gpt'].filter((k) => k !== 'gpt' || this.connected('gpt')).map((k) => {
        const st = this.quota(k);
        return { key: k, name: QUOTA_NAME[k], exhausted: st.exhausted, untilText: untilText(st.until), worst: st.worst };
      }),
    });
  }

  validEditor() {
    const ed = this.lastEditor;
    if (!ed || ed.document.isClosed) return null;
    if (ed.document.uri.scheme !== 'file' && ed.document.uri.scheme !== 'untitled') return null;
    return ed;
  }

  postActiveFile() {
    const ed = this.validEditor();
    if (!ed) return this.post({ type: 'activeFile', file: null });
    const sel = ed.selection;
    this.post({
      type: 'activeFile',
      file: {
        name: path.basename(ed.document.fileName),
        rel: vscode.workspace.asRelativePath(ed.document.uri),
        selection: sel.isEmpty ? null : sel.start.line === sel.end.line ? `L${sel.start.line + 1}` : `L${sel.start.line + 1}-${sel.end.line + 1}`,
      },
    });
  }

  async onMessage(m) {
    switch (m.type) {
      case 'refreshUsage':
        this.refreshUsage(!!m.force);
        break;
      case 'openSettings':
        this.postSettings();
        this.postKb();
        break;
      case 'kb':
        await this.kbAction(m);
        break;
      case 'openRules':
        this.openRules();
        break;
      case 'killSubagent':
        await this.killSubagent(m.id, false);
        break;
      case 'killAllSubagents':
        await this.killAllSubagents();
        break;
      case 'setAccess':
        await this.setAccess(m.patch || {});
        break;
      case 'addFolder':
        await this.addFolder();
        break;
      case 'removeFolder':
        await this.setAccess({ folders: this.access().folders.filter((f) => f !== m.folder) });
        break;
      case 'ready':
        this.postActiveFile();
        this.postProviders();
        this.postSubUsage();
        this.postSettings();
        if (this.engine) {
          this.postSession();
          this.post({ type: 'status', state: 'ready' });
        } else {
          await this.refreshProviders();
          this.restoreLastOnOpen();
          this.onProvidersChanged();
        }
        this.postRecent();
        this.postMentions();
        break;
      case 'send':
        await this.prompt(m.text, m.attach, m.label, m.images);
        break;
      case 'command':
        await this.runCommand(m.name, m.arg);
        break;
      case 'export':
        await this.exportSession();
        break;
      case 'openSession':
        if (this.restoreSession(m.id) && !this.engine) await this.ensureStarted();
        break;
      case 'cancel':
        this.cancel();
        break;
      case 'permission':
        this.answerPermission(m.reqId, m.optionId);
        break;
      case 'setConfig':
        await this.setConfig(m.configId, m.value);
        break;
      case 'newChat':
        await this.newChat();
        break;
      case 'restart':
        await this.restart();
        break;
      case 'login':
        if (m.provider) this.login(m.provider);
        else this.login(this.orchestrator.split(':')[0]);
        break;
      case 'toggleProvider':
        await this.setProviderEnabled(m.provider, !!m.on);
        break;
      case 'logout':
        await this.logout(m.provider);
        break;
      case 'install':
        this.install(m.provider);
        break;
      case 'refreshProviders':
        await this.refreshProviders();
        this.onProvidersChanged();
        break;
      case 'history':
        await this.pickHistory();
        break;
      case 'openLink':
        await this.openLink(m.href, m.line);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(String(m.text || ''));
        break;
    }
  }

  ensureStarted(keepUi) {
    if (this.engine) return Promise.resolve();
    if (!this.starting) this.starting = (this.pendingResume ? this.startFromPending() : this.start(null, !!keepUi)).finally(() => (this.starting = null));
    return this.starting;
  }

  access() {
    const c = config();
    const level = c.get('access.level', 'auto');
    const wholeComputer = !!c.get('access.wholeComputer', false);
    const folders = (c.get('access.folders', []) || []).filter(Boolean);
    return {
      level: ACCESS_MODES[level] ? level : 'auto',
      wholeComputer,
      folders,
      dirs: wholeComputer ? driveRoots() : folders,
      admin: !!c.get('access.admin', false),
      web: c.get('access.web', true) !== false,
      isAdmin: !!this.isAdmin,
    };
  }

  permissionModeFor(kind) {
    if (this.autonomy === 'planejar' || vscode.workspace.isTrusted === false) return 'plan';
    return ACCESS_MODES[this.access().level][kind];
  }

  postSettings() {
    this.post({ type: 'settings', access: this.access(), limits: { ...this.limitsConfig(), ...this.subLimits() } });
  }

  async setAccess(patch) {
    const c = config();
    if (patch.level === 'full' && c.get('access.level') !== 'full') {
      const ok = await vscode.window.showWarningMessage(
        'Dar ACESSO TOTAL aos agentes?',
        {
          modal: true,
          detail:
            'Eles vão poder rodar qualquer comando, instalar programas, apagar e editar arquivos nas pastas liberadas, sem pedir permissão. ' +
            'Use quando você confia na tarefa e consegue acompanhar. Dá para voltar a qualquer momento nas configurações.',
        },
        'Dar acesso total'
      );
      if (ok !== 'Dar acesso total') return this.postSettings();
    }
    if (patch.wholeComputer === true && !c.get('access.wholeComputer')) {
      const ok = await vscode.window.showWarningMessage(
        'Liberar o computador inteiro?',
        { modal: true, detail: `Os agentes vão poder ler e editar arquivos em todas as unidades (${driveRoots().join(', ')}), não só no projeto.` },
        'Liberar'
      );
      if (ok !== 'Liberar') return this.postSettings();
    }
    const KEYS = {
      level: 'access.level',
      wholeComputer: 'access.wholeComputer',
      folders: 'access.folders',
      admin: 'access.admin',
      web: 'access.web',
      autoSwitch: 'limits.autoSwitch',
      threshold: 'limits.threshold',
      maxMinutes: 'subagents.maxMinutes',
      maxSteps: 'subagents.maxSteps',
      autoKill: 'subagents.autoKill',
    };
    this.applyingAccess = true;
    try {
      for (const [k, v] of Object.entries(patch)) {
        if (KEYS[k]) await c.update(KEYS[k], v, vscode.ConfigurationTarget.Global);
      }
    } finally {
      this.applyingAccess = false;
    }
    await this.onAccessChanged();
  }

  async addFolder() {
    const pick = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: true, openLabel: 'Liberar para os agentes' });
    if (!pick || !pick.length) return;
    const folders = new Set(this.access().folders);
    pick.forEach((u) => folders.add(u.fsPath));
    await this.setAccess({ folders: [...folders] });
  }

  async onAccessChanged() {
    this.postSettings();
    const key = JSON.stringify(this.access());
    if (key === this.lastAccessKey) return;
    this.lastAccessKey = key;
    if (!this.engine) return;
    this.post({ type: 'note', text: `Acesso dos agentes: ${ACCESS_LABEL[this.access().level]}. Aplicado sem perder a conversa.` });
    await this.restartKeepingChat();
  }

  createEngine(resumeFrom) {
    const cwd = workspaceCwd();
    const kind = this.orchestrator.split(':')[0];
    const model = this.engineModelId();
    const helpers = { claude: this.helperAvailable('claude'), gemini: this.helperAvailable('gemini'), gpt: this.helperAvailable('gpt') };
    const access = this.access();
    const kbc = this.kbConfig();
    const activeRules = kbc.rulesOn ? this.rules.active(cwd) : [];
    this.rulesKey = JSON.stringify(activeRules.map((r) => r.text));
    const kb = {
      rules: activeRules,
      memoryOn: kbc.memoryOn,
      autoSave: kbc.autoSave,
      skills: kbc.skillsOn ? this.skills.list(cwd, kbc.disabledSkills).filter((s) => s.enabled) : [],
    };
    const systemPrompt = orchestratorPrompt({ cwd, lead: kind, helpers, access, kb, repos: detectRepos(cwd) });
    const apoServer = {
      file: 'apotheosys-server.mjs',
      env: {
        APO_CWD: cwd,
        APO_STORAGE: this.kbDir,
        APO_MEMORY: kbc.memoryOn ? '1' : '0',
        APO_MEMORY_AUTOSAVE: kbc.autoSave ? '1' : '0',
        APO_SKILLS: kbc.skillsOn ? '1' : '0',
        APO_DISABLED_SKILLS: kbc.disabledSkills.join('|'),
      },
    };
    const apoTools = ['memory_search', 'memory_topics', 'memory_save', 'skill_load'].map((t) => `mcp__apotheosys__${t}`);
    let engine;
    const bridges = {
      claude: {
        file: 'claude-bridge.mjs',
        env: { CLAUDE_PATH: PROVIDERS.claude.exe(config()), APO_ACCESS: access.level, APO_ADD_DIRS: access.dirs.join('|') },
      },
      gemini: { file: 'gemini-agy.mjs', env: { AGY_PATH: PROVIDERS.gemini.exe(config()) } },
      gpt: {
        file: 'codex-bridge.mjs',
        env: { CODEX_PATH: PROVIDERS.gpt.exe(config()), APO_ACCESS: access.level, APO_ADD_DIRS: access.dirs.join('|') },
      },
    };
    const bridgeIds = Object.keys(bridges).filter((id) => id !== kind && helpers[id] && !(kind === 'claude' && id === 'claude'));
    const mcpPath = (f) => path.join(this.context.extensionPath, 'mcp', f);
    const rt = nodeRuntime();
    const acpServers = [...bridgeIds.map((id) => [id, bridges[id]]), ['apotheosys', apoServer]].map(([name, b]) => ({
      name,
      command: rt.command,
      args: [mcpPath(b.file)],
      env: Object.entries({ ...rt.env, ...b.env }).map(([k, value]) => ({ name: k, value: String(value) })),
    }));
    const common = {
      cwd,
      autonomy: this.autonomy,
      model,
      systemPrompt,
      addDirs: access.dirs,
      log: (s) => this.output.append(s),
      onUpdate: (u) => this.onUpdate(engine, u),
      onPermission: (toolCall, options) => this.askPermission(engine, toolCall, options),
      onExit: (info) => this.onEngineExit(engine, info),
    };
    if (kind === 'gemini') {
      engine = new GeminiEngine({
        ...common,
        exe: config().get('path'),
        mcpServers: acpServers,
        mode: this.permissionModeFor('gemini'),
        resume: resumeFrom && resumeFrom.sessionId,
      });
    } else if (kind === 'gpt') {
      engine = new GeminiEngine({
        ...common,
        kind: 'gpt',
        exe: PROVIDERS.gpt.acpExe(config()),
        args: [],
        mcpServers: acpServers,
        mode: this.permissionModeFor('gpt'),
        resume: resumeFrom && resumeFrom.sessionId,
        onModels: (list) => this.onGptModels(list),
      });
    } else {
      const mcpServers = {};
      bridgeIds.forEach((id) => {
        mcpServers[id] = { type: 'stdio', command: rt.command, args: [mcpPath(bridges[id].file)], env: { ...rt.env, ...bridges[id].env } };
      });
      mcpServers.apotheosys = { type: 'stdio', command: rt.command, args: [mcpPath(apoServer.file)], env: { ...rt.env, ...apoServer.env } };
      const tools = ['Task', 'Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite', 'NotebookEdit'];
      if (access.web) tools.push('WebSearch', 'WebFetch');
      engine = new ClaudeEngine({
        ...common,
        permissionMode: this.permissionModeFor('claude'),
        effort: this.currentEffort(),
        resume: resumeFrom && resumeFrom.sessionId,
        baseTotals: resumeFrom && resumeFrom.totals,
        exe: config().get('claudePath'),
        mcpConfig: { mcpServers },
        allowedTools: [...bridgeIds.map((id) => `mcp__${id}__ask_${id}`), ...apoTools],
        tools,
      });
    }
    return engine;
  }

  async start(resumeFrom, keepUi) {
    this.stop();
    if (!Object.keys(this.providers).length) await this.refreshProviders();
    if (!this.resolveOrchestrator()) {
      this.postSession();
      this.post({ type: 'status', state: 'noProviders' });
      return;
    }
    if (!resumeFrom) this.post({ type: 'status', state: 'starting', text: `Iniciando ${this.orchestratorName()}…` });
    const engine = this.createEngine(resumeFrom);
    this.engine = engine;
    this.lastAccessKey = JSON.stringify(this.access());
    try {
      await engine.start();
    } catch (e) {
      if (this.engine === engine) this.stop();
      throw e;
    }
    if (this.engine !== engine) return;
    this.helperNoteKey = this.helperKey();
    if (!resumeFrom && !keepUi) {
      this.saveSession();
      this.post({ type: 'reset' });
      this.setTitle('');
      this.transcript = [];
      this.newSessionRecord();
    }
    if (!this.session) this.newSessionRecord();
    if (engine.resumeFailed && this.transcript.length) this.handoff = { intro: 'esta conversa foi reaberta e você está continuando de onde ela parou' };
    this.postSession();
    this.post({ type: 'status', state: 'ready' });
  }

  async restartKeepingChat() {
    const old = this.engine;
    if (!old || !old.sessionId) return this.restart();
    if (this.busy) this.cancel();
    const resumeFrom = { sessionId: old.sessionId, totals: old.totals };
    this.stop();
    this.silent = true;
    try {
      await this.start(resumeFrom);
    } finally {
      this.silent = false;
    }
  }

  onUpdate(engine, u) {
    if (engine !== this.engine || this.silent) return;
    if (u.sessionUpdate === 'session_info_update' && u.title) {
      this.setTitle(u.title);
      if (this.session) this.session.title = u.title;
    }
    if (!this.busy && this.session) {
      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => this.saveSession(), 4000);
    }
    if (u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.type === 'text') this.turnText += u.content.text;
    if (/^tool_call/.test(u.sessionUpdate) && u.toolCallId) {
      const isAgent = /^(agent|gemini|claude|gpt)$/.test(u.kind || '') || this.runningAgents.has(u.toolCallId);
      if (isAgent) {
        const done = (u.status === 'completed' && !u.asyncAgent) || u.status === 'failed';
        if (done) this.runningAgents.delete(u.toolCallId);
        else if (!this.runningAgents.has(u.toolCallId)) this.runningAgents.set(u.toolCallId, !!u.asyncAgent);
      }
    }
    if (u.sessionUpdate === 'subagents_status') this.onSubagents(u.list || []);
    if (u.sessionUpdate === 'rate_limits') {
      this.liveLimits = { ...this.liveLimits, ...(u.windows || {}) };
      if (u.status === 'rejected') {
        const until = Math.max(0, ...Object.values(u.windows || {}).map((w) => (w && w.resetsAt) || 0)) || Date.now() / 1000 + 3600;
        this.forceExhausted('claude', 'o Claude recusou por limite', until);
      }
    }
    this.post({ type: 'update', update: u });
  }

  onEngineExit(engine, info) {
    if (engine !== this.engine) return;
    this.output.appendLine(`[motor] encerrou: ${info}`);
    this.engine = null;
    this.busy = false;
    this.failPermissions();
    this.post({ type: 'busy', busy: false });
    this.post({ type: 'status', state: 'stopped', text: `${this.orchestratorName()} parou (${info}).` });
  }

  stop() {
    this.failPermissions();
    const engine = this.engine;
    this.engine = null;
    this.busy = false;
    if (engine) engine.dispose();
  }

  async restart() {
    this.stop();
    await this.ensureStarted();
  }

  async newChat() {
    if (this.busy) this.cancel();
    this.pendingResume = null;
    this.resumedFrom = null;
    if (this.orchestrator !== this.preferred && !this.quota(quotaOf(this.preferred)).exhausted) {
      this.orchestrator = this.preferred;
      this.fallback = null;
    }
    this.handoff = null;
    await this.restart();
  }

  kbConfig() {
    const c = config();
    return {
      rulesOn: c.get('rules.enabled', true) !== false,
      memoryOn: c.get('memory.enabled', true) !== false,
      autoSave: c.get('memory.autoSave', true) !== false,
      perMessage: Math.max(0, Number(c.get('memory.perMessage', 3)) || 0),
      skillsOn: c.get('skills.enabled', true) !== false,
      disabledSkills: c.get('skills.disabled', []) || [],
    };
  }

  rulesNote() {
    if (!this.kbConfig().rulesOn) return null;
    const active = this.rules.active(workspaceCwd());
    const key = JSON.stringify(active.map((r) => r.text));
    if (key === this.rulesKey) return null;
    this.rulesKey = key;
    const running = this.agySubs.filter((x) => x.status === 'running');
    const relay = running.length
      ? `\nAinda há ${running.length} subagente(s) rodando (${running.map((x) => `"${x.role}"`).join(', ')}): repasse as regras novas para eles agora (send_message).`
      : '';
    return active.length
      ? `[Apotheosys: as regras do usuário mudaram. Valem a partir de agora, no lugar das anteriores:\n${active.map((r) => '- ' + r.text).join('\n')}${relay}]`
      : `[Apotheosys: o usuário desativou todas as regras. Ignore as regras anteriores.${relay}]`;
  }

  memoryNote(text) {
    const k = this.kbConfig();
    if (!k.memoryOn || !k.perMessage) return null;
    const found = this.memory.search(workspaceCwd(), { query: text, limit: k.perMessage, minScore: 2, touch: true });
    if (!found.length) return null;
    return `[Apotheosys, memórias que podem ajudar nesta mensagem:\n${found.map((m) => `- ${m.text}${m.context ? ` (útil quando: ${m.context})` : ''}`).join('\n')}]`;
  }

  async ensureProviders() {
    const known = Object.values(this.providers);
    if (known.length && known.every((x) => x.status !== 'checking')) return;
    await this.refreshProviders();
  }

  async quickAiExes() {
    await this.ensureProviders();
    const exes = {
      claudeExe: this.connected('claude') ? PROVIDERS.claude.exe(config()) : null,
      agyExe: this.connected('gemini') ? PROVIDERS.gemini.exe(config()) : null,
    };
    if (!exes.claudeExe && !exes.agyExe) {
      await this.refreshProviders();
      exes.claudeExe = this.connected('claude') ? PROVIDERS.claude.exe(config()) : null;
      exes.agyExe = this.connected('gemini') ? PROVIDERS.gemini.exe(config()) : null;
    }
    if (!exes.claudeExe && !exes.agyExe) throw new Error('nenhuma IA conectada. Conecte o Claude ou o Gemini no painel IAs');
    return exes;
  }

  mentionables() {
    const cwd = workspaceCwd();
    const k = this.kbConfig();
    const list = [];
    this.agents.list(cwd).forEach((a) => list.push({ kind: 'agent', name: a.name, description: a.description }));
    ['claude', 'gemini', 'gpt'].forEach((id) => {
      if (this.connected(id)) list.push({ kind: 'ia', name: id, description: `Usar o ${PROVIDERS[id].name} como agente` });
    });
    if (k.skillsOn) this.skills.list(cwd, k.disabledSkills).filter((s) => s.enabled).forEach((s) => list.push({ kind: 'skill', name: s.name, description: s.description }));
    return list;
  }

  postMentions() {
    this.post({ type: 'mentions', list: this.mentionables() });
  }

  mentionsNote(text) {
    const names = [...new Set((String(text).match(/(^|\s)@([\w.-]+)/g) || []).map((m) => m.trim().slice(1)))];
    if (!names.length) return null;
    const all = this.mentionables();
    const lead = this.orchestrator.split(':')[0];
    const lines = [];
    names.forEach((n) => {
      const it = all.find((x) => x.name.toLowerCase() === n.toLowerCase());
      if (!it) return;
      if (it.kind === 'agent') {
        const how = lead === 'claude' ? ' (ferramenta Task, subagent_type)' : ' (ask_claude com agent)';
        lines.push(`- @${it.name}: o usuário chamou este agente pelo nome. Delegue a parte que cabe a ele para o agente "${it.name}"${how}.`);
      } else if (it.kind === 'ia') {
        const self = lead === it.name;
        lines.push(`- @${it.name}: o usuário quer o ${PROVIDERS[it.name].name} trabalhando nisso. ${self ? 'Você é ele: faça você mesmo ou com seus próprios agentes.' : `Delegue com ask_${it.name}.`}`);
      } else lines.push(`- @${it.name}: use a skill "${it.name}" (carregue com skill_load e siga).`);
    });
    return lines.length ? `[Apotheosys, menções do usuário nesta mensagem (obrigatório respeitar):\n${lines.join('\n')}]` : null;
  }

  async runCommand(name, arg) {
    const cwd = workspaceCwd();
    const hasProject = !!(vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length);
    const scope = hasProject ? 'project' : 'global';
    arg = String(arg || '').trim();
    const note = (text) => this.post({ type: 'note', text });
    switch (name) {
      case 'nova':
        return this.newChat();
      case 'conversas':
        return this.pickHistory();
      case 'exportar':
        return this.exportSession();
      case 'regra':
      case 'regra-global':
      case 'lembrar':
      case 'lembrar-global':
      case 'skill': {
        if (!arg) return note(`Use /${name} seguido do texto.`);
        const action = name.startsWith('regra') ? 'addRule' : name.startsWith('lembrar') ? 'addMemory' : 'createSkill';
        const sc = name.endsWith('-global') || name === 'skill' ? 'global' : scope;
        const key = { addRule: 'rule', addMemory: 'memory', createSkill: 'skill' }[action];
        note({ rule: 'Validando a regra…', memory: 'Guardando na memória…', skill: 'Escrevendo a skill…' }[key]);
        this.chatResult = null;
        await this.kbAction({ action, text: arg, scope: sc });
        const r = this.chatResult || { ok: false, message: 'sem resposta' };
        this.chatResult = null;
        return note(`${r.ok ? '' : 'Não deu: '}${r.message}${r.ok ? ` (${sc === 'project' ? 'deste projeto' : 'global'})` : ''}`);
      }
      case 'memoria': {
        const found = arg ? this.memory.search(cwd, { query: arg, limit: 8, minScore: 0.5 }) : this.memory.all(cwd).slice(-8);
        if (!found.length) return note(arg ? `Nada na memória sobre "${arg}".` : 'A memória está vazia.');
        return note(`Memória${arg ? ` sobre "${arg}"` : ''}:\n${found.map((m) => `• ${m.text} [${(m.tags || []).join(', ')}]`).join('\n')}`);
      }
      case 'regras':
        return this.openRules();
    }
  }

  sessionMarkdown(s) {
    const out = [`# ${s.title || 'Conversa'}`, '', `_${new Date(s.created).toLocaleString('pt-BR')} · ${s.orchestratorName || ''} · ${s.cwd || ''}_`, ''];
    let text = '';
    const flush = () => {
      if (text.trim()) out.push(text.trim(), '');
      text = '';
    };
    (s.events || []).forEach((e) => {
      if (e.type === 'user') {
        flush();
        const extra = (e.label ? `\n\n_anexo: ${e.label}_` : '') + (e.images ? `\n\n_${e.images} imagem(ns)_` : '');
        out.push('## Você', '', e.text + extra, '', `## ${s.orchestratorName || 'Orquestrador'}`, '');
      } else if (e.type === 'update') {
        const u = e.update || {};
        if (u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.type === 'text') text += u.content.text;
        else if (u.sessionUpdate === 'tool_call' && /^(agent|gemini|claude|gpt)$/.test(u.kind || '')) {
          flush();
          const ri = u.rawInput || {};
          out.push(`> **Agente ${ri.subagent_type || u.kind}**: ${ri.description || u.title || ''}`, '');
        }
      } else if (e.type === 'note') {
        flush();
        out.push(`> _${e.text}_`, '');
      }
    });
    flush();
    return out.join('\n');
  }

  async exportSession() {
    this.saveSession();
    if (!this.session || !this.session.events.some((e) => e.type === 'user')) {
      vscode.window.showInformationMessage('Essa conversa ainda está vazia.');
      return;
    }
    const doc = await vscode.workspace.openTextDocument({ content: this.sessionMarkdown(this.session), language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  cwd() {
    return workspaceCwd();
  }

  openRules() {
    this.rulesPanel.show();
  }

  postKb() {
    this.postMentions();
    if (this.rulesPanel.panel) this.rulesPanel.state();
    const cwd = workspaceCwd();
    const k = this.kbConfig();
    this.post({
      type: 'kb',
      config: k,
      rules: this.rules.list(cwd),
      memories: this.memory
        .all(cwd)
        .sort((a, b) => (b.updated || b.created) - (a.updated || a.created))
        .slice(0, 500),
      topics: this.memory.topics(cwd).slice(0, 40),
      skills: this.skills.list(cwd, k.disabledSkills),
      hasProject: !!(vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length),
    });
  }

  async kbAction(m) {
    const cwd = workspaceCwd();
    const c = config();
    const busy = (key, on) => this.post({ type: 'kbBusy', key, on });
    const origPost = this.post.bind(this);
    this.post = (msg) => {
      if (msg.type === 'kbResult') this.chatResult = { ok: msg.ok, message: msg.message };
      return origPost(msg);
    };
    try {
      return await this.kbActionInner(m, cwd, c, busy);
    } finally {
      this.post = origPost;
    }
  }

  async kbActionInner(m, cwd, c, busy) {
    switch (m.action) {
      case 'addRule': {
        const text = String(m.text || '').trim();
        if (!text) return;
        busy('rule', true);
        try {
          const j = await quickAI(validateRulePrompt(text, this.rules.active(cwd)), await this.quickAiExes());
          if (!j || !j.valida) {
            this.post({ type: 'kbResult', key: 'rule', ok: false, message: (j && j.motivo) || 'A IA não aprovou a regra.' });
            return;
          }
          const rule = this.rules.add(cwd, { text: String(j.regra || text).trim(), scope: m.scope, original: text });
          this.post({ type: 'kbResult', key: 'rule', ok: true, message: `Regra ativa: ${rule.text}` });
        } catch (e) {
          this.post({ type: 'kbResult', key: 'rule', ok: false, message: `Não consegui validar agora (${e.message}).` });
        } finally {
          busy('rule', false);
        }
        break;
      }
      case 'ruleToggle':
        this.rules.update(cwd, m.id, { enabled: !!m.enabled });
        break;
      case 'ruleScope':
        this.rules.update(cwd, m.id, { scope: m.scope });
        break;
      case 'ruleRemove':
        this.rules.remove(cwd, m.id);
        break;
      case 'addMemory': {
        const text = String(m.text || '').trim();
        if (!text) return;
        busy('memory', true);
        try {
          let tags = [];
          let context = '';
          try {
            const j = await quickAI(tagMemoryPrompt(text, this.memory.topics(cwd).map((t) => t.tag)), await this.quickAiExes());
            tags = (j && j.etiquetas) || [];
            context = (j && j.contexto) || '';
          } catch (e) {
            this.output.appendLine(`[memória] etiquetas pela IA falharam: ${e.message}`);
          }
          const saved = this.memory.save(cwd, { text, tags, context, scope: m.scope, source: 'usuario' });
          this.post({ type: 'kbResult', key: 'memory', ok: true, message: saved.merged ? 'Já existia uma parecida; atualizei.' : 'Memória guardada.' });
        } catch (e) {
          this.post({ type: 'kbResult', key: 'memory', ok: false, message: e.message });
        } finally {
          busy('memory', false);
        }
        break;
      }
      case 'memoryRemove':
        this.memory.remove(cwd, m.id);
        break;
      case 'skillToggle': {
        const off = new Set(c.get('skills.disabled', []) || []);
        if (m.enabled) off.delete(m.name);
        else off.add(m.name);
        await c.update('skills.disabled', [...off], vscode.ConfigurationTarget.Global);
        break;
      }
      case 'createSkill': {
        const text = String(m.text || '').trim();
        if (!text) return;
        busy('skill', true);
        try {
          const j = await quickAI(draftSkillPrompt(text), await this.quickAiExes());
          if (!j || !j.nome || !j.instrucoes) throw new Error('a IA não conseguiu montar a skill');
          const name = this.skills.create(cwd, { name: j.nome, description: j.descricao, body: j.instrucoes, scope: m.scope });
          this.post({ type: 'kbResult', key: 'skill', ok: true, message: `Skill "${name}" criada.` });
        } catch (e) {
          this.post({ type: 'kbResult', key: 'skill', ok: false, message: e.message });
        } finally {
          busy('skill', false);
        }
        break;
      }
      case 'skillRemove':
        try {
          this.skills.remove(cwd, m.name);
        } catch (e) {
          this.post({ type: 'kbResult', key: 'skill', ok: false, message: e.message });
        }
        break;
      case 'skillOpen': {
        const s = this.skills.list(cwd).find((x) => x.name === m.name);
        if (s) await vscode.window.showTextDocument(vscode.Uri.file(s.file), { preview: true });
        break;
      }
      case 'config': {
        const KEYS = { rulesOn: 'rules.enabled', memoryOn: 'memory.enabled', autoSave: 'memory.autoSave', perMessage: 'memory.perMessage', skillsOn: 'skills.enabled' };
        for (const [k, v] of Object.entries(m.patch || {})) if (KEYS[k]) await c.update(KEYS[k], v, vscode.ConfigurationTarget.Global);
        break;
      }
    }
    this.postKb();
  }

  subLimits() {
    const c = config();
    return {
      maxMinutes: Number(c.get('subagents.maxMinutes', 10)) || 0,
      maxSteps: Number(c.get('subagents.maxSteps', 80)) || 0,
      autoKill: c.get('subagents.autoKill', false) === true,
    };
  }

  onSubagents(list) {
    this.agySubs = list;
    for (const [id, isAsync] of this.runningAgents) if (isAsync) this.runningAgents.delete(id);
    const lim = this.subLimits();
    list.forEach((sub) => {
      if (sub.status !== 'running' || this.subWarned.has(sub.id)) return;
      const mins = (Date.now() - (sub.startedAt || Date.now())) / 60000;
      const overTime = lim.maxMinutes && mins > lim.maxMinutes;
      const overSteps = lim.maxSteps && sub.steps > lim.maxSteps;
      if (!overTime && !overSteps) return;
      this.subWarned.add(sub.id);
      const why = `${Math.round(mins)} min e ${sub.steps} passos${sub.activity ? `, agora em ${sub.activity}` : ''}`;
      if (lim.autoKill) {
        this.post({ type: 'note', text: `O subagente "${sub.role}" passou do limite (${why}). Encerrando sozinho, como está nas configurações.` });
        this.killSubagent(sub.id, true).catch((e) => this.postError(e));
        return;
      }
      this.post({ type: 'note', text: `Atenção: o subagente "${sub.role}" já está com ${why}. Pode estar preso numa busca sem fim.` });
      vscode.window.showWarningMessage(`Apotheosys: o subagente "${sub.role}" está rodando há ${why}.`, 'Encerrar', 'Deixar rodar').then((a) => {
        if (a === 'Encerrar') this.killSubagent(sub.id, true).catch((e) => this.postError(e));
      });
    });
    this.hub.schedule();
  }

  backgroundNote() {
    const running = this.agySubs.filter((x) => x.status === 'running');
    if (!running.length) return null;
    const list = running
      .map((x) => `- "${x.role}" (${x.steps} passos, ${Math.max(1, Math.round((Date.now() - (x.startedAt || Date.now())) / 60000))} min${x.activity ? `, agora em ${x.activity}` : ''})`)
      .join('\n');
    return `[Apotheosys: ainda rodando em segundo plano:\n${list}\nVeja se eles ainda servem para a mensagem abaixo. Se não servirem, encerre com manage_subagents (kill) antes de seguir.]`;
  }

  async killAllSubagents() {
    const running = this.agySubs.filter((x) => x.status === 'running');
    if (!running.length) return;
    const ok = await vscode.window.showWarningMessage(
      `Encerrar ${running.length === 1 ? 'o subagente' : `os ${running.length} subagentes`} rodando em segundo plano?`,
      { modal: true, detail: running.map((x) => x.role).join(', ') },
      'Encerrar'
    );
    if (ok !== 'Encerrar') return;
    for (const sub of running) this.pendingKills.add(sub.id);
    if (!this.busy) this.flushKills();
  }

  async killSubagent(id, confirmed) {
    const sub = this.agySubs.find((x) => x.id === id);
    if (!sub || sub.status !== 'running') return;
    if (!this.engine || !this.engine.killSubagent) {
      vscode.window.showInformationMessage('Só dá para encerrar subagentes do Gemini com o Gemini como orquestrador.');
      return;
    }
    if (!confirmed) {
      const ok = await vscode.window.showWarningMessage(`Encerrar o subagente "${sub.role}"?`, { modal: true, detail: 'O orquestrador encerra ele e conta o que ele já tinha descoberto.' }, 'Encerrar');
      if (ok !== 'Encerrar') return;
    }
    if (this.busy) {
      this.pendingKills.add(id);
      this.post({ type: 'note', text: `Vou encerrar "${sub.role}" assim que o orquestrador terminar a resposta atual.` });
      return;
    }
    this.post({ type: 'note', text: `Encerrando o subagente "${sub.role}"…` });
    this.busy = true;
    this.post({ type: 'busy', busy: true });
    try {
      this.turnText = '';
      const res = await this.engine.killSubagent(sub);
      this.post({ type: 'turnEnd', stopReason: res && res.stopReason, usage: res && res.usage, model: this.orchestratorName(), engine: this.engine && this.engine.kind });
    } catch (e) {
      this.post({ type: 'turnEnd', stopReason: 'error' });
      throw e;
    } finally {
      this.busy = false;
      this.post({ type: 'busy', busy: false });
      this.saveSession();
    }
  }

  async flushKills() {
    const ids = [...this.pendingKills];
    this.pendingKills.clear();
    const subs = ids.map((id) => this.agySubs.find((x) => x.id === id && x.status === 'running')).filter(Boolean);
    if (!subs.length) return;
    if (subs.length === 1) return this.killSubagent(subs[0].id, true).catch((e) => this.postError(e));
    if (!this.engine || !this.engine.killSubagent) return;
    this.post({ type: 'note', text: `Encerrando ${subs.length} subagentes: ${subs.map((x) => x.role).join(', ')}…` });
    this.busy = true;
    this.post({ type: 'busy', busy: true });
    try {
      const res = await this.engine.killSubagent(subs);
      this.post({ type: 'turnEnd', stopReason: res && res.stopReason, usage: res && res.usage, model: this.orchestratorName(), engine: this.engine && this.engine.kind });
    } catch (e) {
      this.post({ type: 'turnEnd', stopReason: 'error' });
      this.postError(e);
    } finally {
      this.busy = false;
      this.post({ type: 'busy', busy: false });
      this.saveSession();
    }
  }

  limitsConfig() {
    const c = config();
    return { autoSwitch: c.get('limits.autoSwitch', true) !== false, threshold: Number(c.get('limits.threshold', 0.95)) || 0.95 };
  }

  quota(key) {
    return quotaStatus(key, { subUsage: this.subUsage, live: this.liveLimits, forced: this.forcedLimits, threshold: this.limitsConfig().threshold });
  }

  helperAvailable(id) {
    return this.connected(id) && !this.quota(id).exhausted;
  }

  helperKey() {
    return ['claude', 'gemini', 'gpt'].map((id) => `${id}:${this.helperAvailable(id)}`).join(',');
  }

  forceExhausted(key, reason, until) {
    this.forcedLimits[key] = { reason, until: until || Date.now() / 1000 + 3600 };
    this.output.appendLine(`[limite] ${QUOTA_NAME[key]} travado até ${new Date(this.forcedLimits[key].until * 1000).toLocaleString('pt-BR')}: ${reason}`);
  }

  async failover(reason) {
    const from = this.orchestrator;
    const fromName = this.orchestratorName();
    const st = this.quota(quotaOf(from));
    const fb = pickFallback(from, this.orchestratorChoices(), (k) => this.quota(k));
    if (!fb) {
      this.post({ type: 'note', text: `${fromName} atingiu o limite (${reason}) e nenhuma outra IA conectada tem limite sobrando agora.${st.until ? ' Volta ' + untilText(st.until) + '.' : ''}` });
      return false;
    }
    this.orchestrator = fb;
    this.fallback = { from: fromName, reason, until: st.until };
    this.handoff = { intro: `você está assumindo esta conversa porque ${fromName} atingiu o limite de uso` };
    await this.start(null, true);
    this.post({
      type: 'note',
      text: `${fromName} atingiu o limite (${reason}${st.until ? ', volta ' + untilText(st.until) : ''}). Segui com ${this.orchestratorName()} a partir daqui, com o resumo da conversa.`,
    });
    this.postSession();
    return true;
  }

  handoffText() {
    const MAX = 12000;
    const lines = [];
    let size = 0;
    for (let i = this.transcript.length - 1; i >= 0 && size < MAX; i--) {
      const t = this.transcript[i];
      const s = `${t.role === 'user' ? 'Usuário' : 'Orquestrador'}: ${t.text.length > 3000 ? t.text.slice(0, 3000) + '…' : t.text}`;
      lines.unshift(s);
      size += s.length;
    }
    return (
      `[Apotheosys: ${this.handoff.intro}. ` +
      `Abaixo está o que foi conversado até agora. Continue de onde parou, sem repetir o que já foi feito.]\n\n${lines.join('\n\n')}\n\n[Mensagem atual do usuário:]`
    );
  }

  helperNote() {
    const key = this.helperKey();
    if (key === this.helperNoteKey) return null;
    this.helperNoteKey = key;
    const parts = ['claude', 'gemini', 'gpt']
      .filter((id) => this.connected(id))
      .map((id) => {
        const st = this.quota(id);
        return st.exhausted ? `${PROVIDERS[id].name} está SEM limite${st.until ? ' até ' + untilText(st.until) : ''}: não delegue para ele` : `${PROVIDERS[id].name} está disponível`;
      });
    return `[Apotheosys, limites de uso agora: ${parts.join('; ')}.]`;
  }

  cancel() {
    if (this.engine) this.engine.cancel();
    this.failPermissions();
  }

  buildPrompt(text, attach, images) {
    const blocks = [{ type: 'text', text }];
    (images || []).forEach((img) => {
      if (img && img.data && /^image\//.test(img.mimeType || '')) blocks.push({ type: 'image', mimeType: img.mimeType, data: img.data });
    });
    const ed = attach ? this.validEditor() : null;
    if (!ed) return blocks;
    const doc = ed.document;
    const sel = ed.selection;
    const rel = vscode.workspace.asRelativePath(doc.uri);
    if (!sel.isEmpty) {
      const a = sel.start.line + 1;
      const b = sel.end.line + 1;
      blocks.push({ type: 'resource', resource: { uri: `${rel}#L${a}-L${b}`, mimeType: 'text/plain', text: doc.getText(sel) } });
    } else if (doc.uri.scheme === 'file') {
      blocks.push({ type: 'resource_link', uri: doc.uri.toString(), name: rel });
    } else {
      blocks.push({ type: 'resource', resource: { uri: doc.uri.toString(), mimeType: 'text/plain', text: doc.getText() } });
    }
    return blocks;
  }

  async prompt(text, attach, label, images) {
    text = String(text || '').trim();
    if (!text) return;
    if (!this.session) this.newSessionRecord();
    this.store.record(this.session, { type: 'user', text, label: label || null, images: (images || []).length || 0 });
    if (!this.session.title) this.session.title = text.replace(/\s+/g, ' ').slice(0, 70);
    await this.ensureStarted(true);
    if (!this.engine) {
      this.post({ type: 'turnEnd', stopReason: 'error' });
      this.post({ type: 'busy', busy: false });
      this.post({ type: 'status', state: 'noProviders' });
      return;
    }
    const auto = this.limitsConfig().autoSwitch;
    this.busy = true;
    this.post({ type: 'busy', busy: true });
    try {
      if (auto) {
        const st = this.quota(quotaOf(this.orchestrator));
        if (st.exhausted) await this.failover(st.reason);
        this.busy = true;
      }
      let res;
      const resumeGone = async () => {
        this.output.appendLine('[sessões] a IA não achou a sessão antiga; seguindo com o resumo');
        this.resumedFrom = null;
        this.handoff = { intro: 'esta conversa foi reaberta e você está continuando de onde ela parou' };
        await this.start(null, true);
        this.busy = true;
      };
      for (let attempt = 0; ; attempt++) {
        let engine = this.engine;
        if (!engine && attempt === 0 && this.resumedFrom) {
          await resumeGone();
          engine = this.engine;
        }
        if (!engine) throw new Error('Nenhuma IA disponível agora.');
        const blocks = this.buildPrompt(text, attach, images);
        const notes = [];
        if (this.handoff) notes.push(this.handoffText());
        const hn = this.helperNote();
        if (hn) notes.push(hn);
        const rn = this.rulesNote();
        if (rn) notes.push(rn);
        const bn = this.backgroundNote();
        if (bn) notes.push(bn);
        const xn = this.mentionsNote(text);
        if (xn) notes.push(xn);
        const mn = this.memoryNote(text);
        if (mn) notes.push(mn);
        if (notes.length) blocks.unshift({ type: 'text', text: notes.join('\n\n') });
        if (engine.kind === 'gemini') {
          blocks.forEach((b) => {
            if (b.type === 'resource' && !/^[a-z]+:/i.test(b.resource.uri)) b.resource.uri = vscode.Uri.file(path.join(workspaceCwd(), b.resource.uri)).toString();
          });
        }
        this.turnText = '';
        try {
          res = await engine.prompt(blocks);
          this.handoff = null;
          this.resumedFrom = null;
          break;
        } catch (e) {
          if (attempt === 0 && this.resumedFrom && /(conversation|session).*(not found|no longer|invalid|exist)|no conversation found|encerrou/i.test(e.message)) {
            await resumeGone();
            continue;
          }
          if (!auto || attempt > 0 || !isLimitError(e.message)) throw e;
          const key = quotaOf(this.orchestrator);
          const resets = windowsFor(key, this.subUsage, this.liveLimits)
            .map((w) => w.resetsAt)
            .filter((t) => t && t > Date.now() / 1000);
          this.forceExhausted(key, 'deu erro de limite', this.quota(key).until || (resets.length ? Math.min(...resets) : null));
          this.output.appendLine(`[limite] ${e.message}`);
          if (!(await this.failover('deu erro de limite'))) throw e;
          this.busy = true;
        }
      }
      this.transcript.push({ role: 'user', text }, { role: 'assistant', text: this.turnText.trim() });
      if (this.transcript.length > 60) this.transcript = this.transcript.slice(-60);
      this.post({ type: 'turnEnd', stopReason: res && res.stopReason, usage: res && res.usage, model: this.orchestratorName(), engine: this.engine && this.engine.kind });
      this.bump('O Apotheosys respondeu');
      this.refreshUsage(true);
    } catch (e) {
      this.post({ type: 'turnEnd', stopReason: 'error' });
      throw e;
    } finally {
      this.busy = false;
      this.post({ type: 'busy', busy: false });
      this.saveSession();
      if (this.pendingKills.size) this.flushKills();
      if (this.pendingProviderChange) {
        const ch = this.pendingProviderChange;
        this.pendingProviderChange = null;
        this.applyProviderChange(ch.id, ch.on).catch((e) => this.postError(e));
      }
    }
  }

  askPermission(engine, toolCall, options) {
    if (engine !== this.engine) return Promise.resolve(null);
    if (this.access().level === 'full' && this.autonomy !== 'planejar' && vscode.workspace.isTrusted !== false) {
      const allow = (options || []).find((o) => o.kind === 'allow_once') || (options || []).find((o) => /^allow/.test(o.kind));
      if (allow) {
        this.output.appendLine(`[acesso total] aprovado: ${toolCall && (toolCall.title || toolCall.name)}`);
        return Promise.resolve(allow.optionId);
      }
    }
    return new Promise((resolve) => {
      const reqId = ++this.permSeq;
      this.permissions.set(reqId, resolve);
      this.post({ type: 'permission', reqId, toolCall, options });
      this.updateBadge();
    });
  }

  answerPermission(reqId, optionId) {
    const resolve = this.permissions.get(reqId);
    if (!resolve) return;
    this.permissions.delete(reqId);
    resolve(optionId || null);
    this.updateBadge();
  }

  failPermissions() {
    if (!this.permissions.size) return;
    this.permissions.forEach((resolve) => resolve(null));
    this.permissions.clear();
    this.post({ type: 'permissionsCancelled' });
    this.updateBadge();
  }

  async setConfig(configId, value) {
    if (configId === 'orchestrator' || configId === 'effort') {
      const prevKind = this.orchestrator.split(':')[0];
      if (configId === 'orchestrator') {
        if (value === this.orchestrator) return;
        this.orchestrator = value;
        this.preferred = value;
        this.fallback = null;
        await this.context.globalState.update('orchestrator', value);
      } else {
        this.efforts = { ...this.efforts, [this.orchestrator]: value };
        await this.context.globalState.update('efforts', this.efforts);
      }
      const kind = this.orchestrator.split(':')[0];
      const label = configId === 'effort' ? `Esforço agora é ${value}.` : `Orquestrador agora é ${this.orchestratorName()}.`;
      if (this.engine && kind === prevKind && this.engine.kind === kind) {
        if (kind === 'gemini') {
          await this.engine.setModel(this.engineModelId());
        } else if (configId === 'orchestrator') {
          try {
            await this.engine.setModel(this.engineModelId());
          } catch (e) {
            this.output.appendLine(`[orquestrador] troca a quente falhou, reabrindo a conversa: ${e.message}`);
            await this.restartKeepingChat();
          }
        } else {
          await this.restartKeepingChat();
        }
        this.post({ type: 'note', text: label });
        this.postSession();
        return;
      }
      if (this.busy) this.cancel();
      await this.restart();
      return;
    }
    if (configId === 'autonomy') {
      this.autonomy = value;
      await this.context.globalState.update('autonomy', value);
      if (this.engine) await this.engine.setAutonomy(value, this.permissionModeFor(this.engine.kind));
      this.postSession();
      return;
    }
    if (this.engine) await this.engine.setConfig(configId, value);
    this.postSession();
  }

  async pickHistory() {
    await vscode.commands.executeCommand(VIEW_ID + '.focus');
    this.saveSession();
    const cwd = normPath(workspaceCwd());
    const trash = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Apagar esta conversa' };
    const build = () => {
      const all = this.store.list().filter((x) => !this.session || x.id !== this.session.id);
      const here = all.filter((x) => normPath(x.cwd) === cwd);
      const other = all.filter((x) => normPath(x.cwd) !== cwd);
      const item = (x) => ({
        label: x.title,
        description: `${timeAgo(new Date(x.updated).toISOString())} · ${x.turns} ${x.turns === 1 ? 'mensagem' : 'mensagens'}${x.orchestratorName ? ' · ' + x.orchestratorName : ''}`,
        detail: normPath(x.cwd) === cwd ? undefined : x.cwd,
        id: x.id,
        buttons: [trash],
      });
      const items = here.map(item);
      if (other.length) items.push({ label: 'Outras pastas', kind: vscode.QuickPickItemKind.Separator }, ...other.map(item));
      return items;
    };
    const qp = vscode.window.createQuickPick();
    qp.placeholder = 'Abrir uma conversa salva (digite para buscar)';
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.items = build();
    if (!qp.items.length) {
      qp.dispose();
      vscode.window.showInformationMessage('Ainda não tem conversa salva. Elas são salvas sozinhas depois de cada resposta.');
      return;
    }
    qp.onDidTriggerItemButton(async (e) => {
      const ok = await vscode.window.showWarningMessage(`Apagar a conversa "${e.item.label}"?`, { modal: true }, 'Apagar');
      if (ok === 'Apagar') {
        this.store.remove(e.item.id);
        qp.items = build();
        this.postRecent();
      }
      qp.show();
    });
    qp.onDidAccept(() => {
      const pick = qp.selectedItems[0];
      qp.hide();
      if (pick && pick.id && this.restoreSession(pick.id)) this.ensureStarted().catch((err) => this.postError(err));
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  }

  async openLink(href, line) {
    href = String(href || '');
    if (/^(https?|mailto):/i.test(href)) return vscode.env.openExternal(vscode.Uri.parse(href));
    let uri;
    if (/^file:/i.test(href)) uri = vscode.Uri.parse(href);
    else if (path.isAbsolute(href) || /^\/[a-zA-Z]:/.test(href)) uri = vscode.Uri.file(href.replace(/^\/(?=[a-zA-Z]:)/, '').replace(/#.*$/, ''));
    else uri = vscode.Uri.file(path.join(workspaceCwd(), href.replace(/#.*$/, '')));
    const frag = /L(\d+)/.exec(uri.fragment || href.split('#')[1] || '');
    if (!line && frag) line = Number(frag[1]);
    uri = uri.with({ fragment: '' });
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      const opts = { preview: true, viewColumn: vscode.ViewColumn.One };
      if (line) {
        const pos = new vscode.Position(Math.max(0, line - 1), 0);
        opts.selection = new vscode.Range(pos, pos);
      }
      await vscode.window.showTextDocument(doc, opts);
    } catch {
      await vscode.commands.executeCommand('revealInExplorer', uri);
    }
  }

  html(webview, media) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js'));
    const logo = webview.asWebviewUri(vscode.Uri.joinPath(media, 'logo.svg'));
    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} https: data:; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${css}" rel="stylesheet">
<title>Apotheosys</title>
</head>
<body>
<div id="messages">
  <div id="empty">
    <img class="logo" src="${logo}" alt="">
    <div class="empty-title">Apotheosys</div>
    <div class="empty-sub" id="subtitle"></div>
    <div id="emptyAccounts" class="accounts" hidden></div>
    <div id="recent" class="recent" hidden></div>
    <div class="empty-hint">Enter envia, Shift+Enter quebra linha, Esc interrompe.</div>
  </div>
</div>
<div id="settings" hidden></div>
<div id="composer">
  <div id="banner" hidden></div>
  <div id="working" hidden><span class="spin"></span><span class="w-label">Trabalhando</span><span class="dots"></span><button id="stopLink" class="linkbtn">parar (Esc)</button></div>
  <div id="slash" hidden></div>
  <div id="accountsPop" class="accounts pop" hidden></div>
  <div id="picker" class="pop" hidden></div>
  <div id="usagePop" class="pop" hidden></div>
  <div class="box">
    <div id="atts" class="atts" hidden></div>
    <textarea id="input" rows="1" placeholder="O que vamos fazer?  @ chama agente · / comandos · Ctrl+V cola imagem"></textarea>
    <div class="bar">
      <button id="accts" class="chip" title="Suas IAs"></button>
      <button id="cfgBtn" class="chip" title="Configurações: o que os agentes podem fazer"><svg viewBox="0 0 16 16" class="ic"><path fill="currentColor" d="M9.1 1.5 9.4 3a5.2 5.2 0 0 1 1.3.75l1.45-.5 1.1 1.9-1.15 1a5.3 5.3 0 0 1 0 1.5l1.15 1-1.1 1.9-1.45-.5a5.2 5.2 0 0 1-1.3.75l-.3 1.5H6.9l-.3-1.5a5.2 5.2 0 0 1-1.3-.75l-1.45.5-1.1-1.9 1.15-1a5.3 5.3 0 0 1 0-1.5l-1.15-1 1.1-1.9 1.45.5A5.2 5.2 0 0 1 6.6 3l.3-1.5h2.2zM8 5.6A2.4 2.4 0 1 0 8 10.4 2.4 2.4 0 0 0 8 5.6z"/></svg><span>Config</span></button>
      <button id="modelBtn" class="modelbtn" hidden title="Escolher o orquestrador"></button>
      <button id="fbChip" class="chip warn" hidden></button>
      <div id="opts"></div>
      <button id="accessChip" class="chip danger" hidden title="Os agentes estão com acesso total. Clique para mudar.">Acesso total</button>
      <button id="ctx" class="chip" hidden title="Anexar o arquivo aberto (clique para ligar/desligar)"></button>
      <span class="grow"></span>
      <button id="usage" class="usagebtn" hidden title="Uso"></button>
      <button id="send" class="send" title="Enviar (Enter)"></button>
    </div>
  </div>
</div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }

  dispose() {
    this.saveSession();
    this.stop();
    Object.values(this.loginPolls).forEach((t) => clearInterval(t));
    this.disposables.forEach((d) => d.dispose());
  }
}

function activate(context) {
  const provider = new ApotheosysProvider(context);
  provider
    .refreshProviders()
    .then(() => {
      provider.refreshUsage();
      provider.updateBadge();
    })
    .catch(() => {});
  const safe = (fn) => () => fn().catch((e) => provider.postError(e));
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('apotheosys.hub', provider.hub),
    vscode.commands.registerCommand('apotheosys.focus', () => vscode.commands.executeCommand(VIEW_ID + '.focus')),
    vscode.commands.registerCommand('apotheosys.newChat', safe(() => provider.newChat())),
    vscode.commands.registerCommand('apotheosys.history', safe(() => provider.pickHistory())),
    vscode.commands.registerCommand('apotheosys.restart', safe(() => provider.restart())),
    vscode.commands.registerCommand('apotheosys.settings', async () => {
      await vscode.commands.executeCommand(VIEW_ID + '.focus');
      provider.postSettings();
      provider.post({ type: 'showSettings' });
    }),
    vscode.commands.registerCommand('apotheosys.rules', () => provider.openRules()),
    vscode.commands.registerCommand('apotheosys.export', safe(() => provider.exportSession())),
    vscode.commands.registerCommand('apotheosys.accounts', () => {
      provider.post({ type: 'showAccounts' });
      return provider.refreshProviders();
    }),
    provider
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
