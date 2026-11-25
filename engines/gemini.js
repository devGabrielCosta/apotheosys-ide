'use strict';
const { AcpConnection } = require('./acp');
const { findAgy } = require('./locate');
const { AgySubagentWatcher } = require('./agy-subagents');

const CTRL_TIMEOUT_MS = 30000;
const MODE = { perguntar: 'default', auto: 'auto', planejar: 'plan' };
const AUTONOMY_MODE_KEY = { planejar: 'plan', perguntar: 'ask', auto: 'auto' };

const MODE_MATCH = {
  plan: /read.?only|plan/i,
  ask: /read.?only|untrusted|on.?request|ask|default/i,
  edits: /(?:accept.?edits?|workspace.?write|\bedits?\b|\bwrite\b)/i,
  auto: /(?:^auto$|\bauto\b)/i,
  full: /full|danger|bypass|yolo/i,
};

function tagBridge(u) {
  const name = `${u.name || ''} ${u.title || ''}`;
  const m = name.match(/ask_(claude|gemini|gpt)/);
  if (!m) return;
  u.kind = m[1];
  if (u.rawInput && u.rawInput.prompt) u.title = String(u.rawInput.prompt).replace(/\s+/g, ' ').slice(0, 100);
  else if (/^Run mcp|ask_/.test(u.title || '')) delete u.title;
}

class GeminiEngine {
  constructor(opts) {
    this.opts = opts;
    this.kind = opts.kind || 'gemini';
    this.exe = this.kind === 'gemini' ? findAgy(opts.exe) : opts.exe;
    this.args = opts.args || (this.kind === 'gemini' ? ['acp'] : []);
    this.sessionId = null;
    this.options = [];
    this.modes = null;
    this.tier = '';
    this.permSeq = 0;
    this.authMethods = [];
    this.busy = false;
    this.lastSentAutonomy = null;
  }

  get configOptions() {
    return this.options;
  }

  stopWatcher() {
    if (this.watcher) {
      this.watcher.stop();
      this.watcher = null;
    }
  }

  async start() {
    const o = this.opts;
    o.log(`[${this.kind}] ${this.exe} ${this.args.join(' ')} (em ${o.cwd})\n`);
    this.conn = new AcpConnection({
      command: this.exe,
      args: this.args,
      cwd: o.cwd,
      label: this.kind === 'gpt' ? 'codex-acp' : 'agy',
      log: o.log,
      onNotification: (method, params) => {
        if (method === 'session/update' && params && params.sessionId === this.sessionId) {
          const u = params.update || {};
          if (u.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) this.options = u.configOptions;
          if (u.name === 'invoke_subagent' && this.kind === 'gemini') this.watchSubagents();
          if (u.name === 'invoke_subagent') {
            const a = u.rawInput || u.args || {};
            u.kind = 'agent';
            u.asyncAgent = true;
            u.rawInput = { subagent_type: a.Role || a.TypeName || 'subagente', description: String(a.Prompt || '').replace(/\s+/g, ' ').slice(0, 120), prompt: a.Prompt || '', model: a.Model };
            delete u.title;
          } else if (u.name === 'schedule') {
            const a = u.rawInput || u.args || {};
            u.title = `Agendou uma checagem em ${a.DurationSeconds || '?'}s`;
          }
          if (/^(read|edit|delete|move)$/.test(u.kind || '') && Array.isArray(u.locations) && u.locations[0] && u.locations[0].path && /^File\s+/i.test(u.title || '')) {
            u.title = u.locations[0].path;
          }
          tagBridge(u);
          o.onUpdate(u);
        }
      },
      onRequest: (method, params) => {
        if (method !== 'session/request_permission') throw new Error(`Método não suportado: ${method}`);
        return Promise.resolve()
          .then(() => o.onPermission(params.toolCall, params.options || []))
          .then((optionId) => ({
            outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
          }));
      },
      onExit: (info) => {
        this.stopWatcher();
        this.busy = false;
        o.onExit(info);
      },
    });
    const init = await this.conn.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'apotheosys', version: '0.7.0' },
      },
      CTRL_TIMEOUT_MS
    );
    this.authMethods = (init && init.authMethods) || [];
    if (this.opts.resume) {
      try {
        await this.loadSession(this.opts.resume);
        if (this.kind === 'gemini') this.watchSubagents();
        await this.setAutonomy(this.opts.autonomy, this.opts.mode).catch((e) => this.opts.log(`[${this.kind}] autonomia: ${e.message}\n`));
        if (this.opts.model) await this.setModel(this.opts.model).catch((e) => this.opts.log(`[${this.kind}] modelo: ${e.message}\n`));
        return;
      } catch (e) {
        this.opts.log(`[${this.kind}] não deu para reabrir a sessão (${e.message}); abrindo uma nova\n`);
        this.resumeFailed = true;
      }
    }
    await this.newSession();
  }

  applySession(res) {
    if (res && Array.isArray(res.configOptions)) this.options = res.configOptions;
    if (res && res.modes) this.modes = res.modes;
    const tier = res && res._meta && res._meta.antigravity && res._meta.antigravity.tier;
    if (tier && tier.name) this.tier = tier.name;
    const models = res && res.models && res.models.availableModels;
    if (models && models.length && this.opts.onModels) this.opts.onModels(models);
  }

  sessionParams() {
    const p = { cwd: this.opts.cwd, mcpServers: this.opts.mcpServers || [] };
    if (this.opts.addDirs && this.opts.addDirs.length) p.additionalDirectories = this.opts.addDirs;
    if (this.opts.systemPrompt && this.kind === 'gemini') p._meta = { antigravity: { systemPrompt: { append: this.opts.systemPrompt } } };
    return p;
  }

  async openSession() {
    try {
      return await this.conn.request('session/new', this.sessionParams(), CTRL_TIMEOUT_MS);
    } catch (e) {
      if (!/auth|login|sign.?in|credential/i.test(e.message) || !this.authMethods.length) throw e;
      const method = this.authMethods.find((m) => /chatgpt|oauth|personal|google/i.test(`${m.id} ${m.name}`)) || this.authMethods[0];
      this.opts.log(`[${this.kind}] pedindo login (${method.id})\n`);
      await this.conn.request('authenticate', { methodId: method.id });
      return this.conn.request('session/new', this.sessionParams(), CTRL_TIMEOUT_MS);
    }
  }

  async newSession() {
    this.stopWatcher();
    const res = await this.openSession();
    this.sessionId = res.sessionId;
    this.applySession(res);
    this.lastSentAutonomy = null;
    if (this.kind !== 'gemini' && this.opts.systemPrompt) this.firstNote = this.opts.systemPrompt;
    await this.setAutonomy(this.opts.autonomy, this.opts.mode).catch((e) => this.opts.log(`[${this.kind}] autonomia: ${e.message}\n`));
    if (this.opts.model) await this.setModel(this.opts.model).catch((e) => this.opts.log(`[${this.kind}] modelo: ${e.message}\n`));
  }

  async setModel(modelId) {
    this.opts.model = modelId;
    if (!modelId || modelId === 'default') return;
    await this.conn.request('session/set_model', { sessionId: this.sessionId, modelId }, CTRL_TIMEOUT_MS);
  }

  async prompt(blocks) {
    if (this.busy) throw new Error('Já tem uma resposta em andamento');
    this.busy = true;
    try {
      const notes = [];
      const hadFirstNote = !!this.firstNote;
      const sendAutonomy = this.opts.autonomy && this.opts.autonomy !== this.lastSentAutonomy ? this.opts.autonomy : null;
      if (hadFirstNote) notes.push(`[Instruções do Apotheosys]\n${this.firstNote}`);
      if (sendAutonomy) notes.push(`[autonomia: ${sendAutonomy}]`);
      if (notes.length) blocks = [{ type: 'text', text: notes.join('\n\n') }, ...blocks];
      const started = Date.now();
      const res = await this.conn.request('session/prompt', { sessionId: this.sessionId, prompt: blocks });
      if (hadFirstNote) this.firstNote = null;
      if (sendAutonomy) this.lastSentAutonomy = sendAutonomy;
      const u = (res && res.usage) || {};
      return {
        stopReason: res && res.stopReason,
        usage: {
          input: u.inputTokens || 0,
          output: u.outputTokens || 0,
          cacheRead: u.cachedReadTokens || 0,
          cacheWrite: u.cachedWriteTokens || 0,
          thought: u.thoughtTokens || 0,
          costUsd: null,
          durationMs: Date.now() - started,
          byModel: this.opts.model ? { [this.opts.model]: { tokens: u.totalTokens || 0 } } : {},
        },
      };
    } finally {
      this.busy = false;
    }
  }

  cancel() {
    if (this.conn && this.sessionId) this.conn.notify('session/cancel', { sessionId: this.sessionId });
  }

  async setConfig(configId, value) {
    const res = await this.conn.request('session/set_config_option', { sessionId: this.sessionId, configId, value }, CTRL_TIMEOUT_MS);
    if (res && Array.isArray(res.configOptions)) this.options = res.configOptions;
    else {
      const opt = this.options.find((x) => x.id === configId);
      if (opt) opt.currentValue = value;
    }
  }

  async setAutonomy(autonomy, mode) {
    this.opts.autonomy = autonomy;
    if (mode) this.opts.mode = mode;
    if (this.kind === 'gemini') return this.setConfig('mode', this.opts.mode || MODE[autonomy] || 'default');
    const modeKey = this.opts.mode || AUTONOMY_MODE_KEY[autonomy] || 'ask';
    const want = MODE_MATCH[modeKey] || MODE_MATCH.ask;
    const list =
      (this.modes && this.modes.availableModes) ||
      (((this.options.find((x) => x.id === 'mode') || {}).options || []).map((x) => ({ id: x.value, name: x.name })));
    const pick = list.find((m) => {
      const text = `${m.id || ''} ${m.name || ''}`;
      if (modeKey !== 'full' && MODE_MATCH.full.test(text)) return false;
      if (modeKey === 'edits' && MODE_MATCH.auto.test(text)) return false;
      return want.test(m.id || '') || want.test(m.name || '');
    });
    if (!pick) {
      this.opts.log(`[${this.kind}] modo "${modeKey}" não encontrado; mantendo modo atual\n`);
      return;
    }
    try {
      await this.conn.request('session/set_mode', { sessionId: this.sessionId, modeId: pick.id }, CTRL_TIMEOUT_MS);
    } catch (e) {
      this.opts.log(`[${this.kind}] set_mode falhou (${e.message}); tentando config mode\n`);
      await this.setConfig('mode', pick.id);
    }
  }

  async listSessions() {
    const res = await this.conn.request('session/list', { cwd: this.opts.cwd }, CTRL_TIMEOUT_MS);
    return (res && res.sessions) || [];
  }

  async loadSession(sessionId) {
    this.stopWatcher();
    this.sessionId = sessionId;
    this.lastSentAutonomy = null;
    if (this.kind !== 'gemini' && this.opts.systemPrompt) this.firstNote = this.opts.systemPrompt;
    const res = await this.conn.request('session/load', { ...this.sessionParams(), sessionId }, CTRL_TIMEOUT_MS);
    this.applySession(res);
  }

  watchSubagents() {
    if (!this.sessionId) return;
    if (!this.watcher || this.watcher.parentId !== this.sessionId) {
      this.stopWatcher();
      this.watcher = new AgySubagentWatcher({
        parentId: this.sessionId,
        log: this.opts.log,
        onChange: (list) => this.opts.onUpdate({ sessionUpdate: 'subagents_status', list }),
      });
    }
    this.watcher.start();
  }

  async killSubagent(subOrList) {
    const subs = Array.isArray(subOrList) ? subOrList : [subOrList];
    const who = subs.map((x) => `"${x.role}" (conversationId ${x.id})`).join(', ');
    const text =
      `[Apotheosys: o usuário mandou encerrar ${subs.length === 1 ? 'o subagente' : 'os subagentes'} ${who}. ` +
      'Encerre agora com manage_subagents (kill) e responda numa frase curta o que eles já tinham descoberto, sem continuar a busca.]';
    return this.prompt([{ type: 'text', text }]);
  }

  dispose() {
    this.stopWatcher();
    if (this.conn) this.conn.dispose();
  }
}

module.exports = { GeminiEngine, findAgy };
