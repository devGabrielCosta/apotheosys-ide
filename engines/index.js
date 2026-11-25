'use strict';
const { isLimitError } = require('../limits');

const MEMBER_IDS = ['claude', 'codex', 'agy'];
const ALIAS = { claude: 'claude', codex: 'codex', gpt: 'codex', agy: 'agy', gemini: 'agy', antigravity: 'agy' };
const QUOTA_OF = { claude: 'claude', codex: 'gpt', agy: 'gemini' };
const PROVIDER_OF = { claude: 'claude', codex: 'gpt', agy: 'gemini' };
const ENGINE_NAME = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', unified: 'Apotheosys' };
const DEFAULT_MODEL = { claude: 'sonnet', codex: null, agy: null };
const CLAUDE_TOOLS = ['Task', 'Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite', 'NotebookEdit'];
const AGY_EFFORT = /-(low|medium|high|xhigh)$/;

function engineIdOf(id) {
  return ALIAS[String(id || '').trim().toLowerCase()] || null;
}

function envMap(env) {
  if (Array.isArray(env)) {
    const out = {};
    env.forEach((e) => {
      if (e && e.name) out[e.name] = String(e.value == null ? '' : e.value);
    });
    return out;
  }
  const out = {};
  Object.entries(env && typeof env === 'object' ? env : {}).forEach(([k, v]) => (out[k] = String(v == null ? '' : v)));
  return out;
}

function normalizeMcp(servers) {
  if (!servers) return [];
  if (!Array.isArray(servers)) {
    const map = servers.mcpServers && typeof servers.mcpServers === 'object' ? servers.mcpServers : servers;
    servers = Object.entries(map).map(([name, s]) => ({ name, ...(s || {}) }));
  }
  const seen = new Set();
  const out = [];
  servers.forEach((s) => {
    if (!s || !s.name || !s.command || seen.has(s.name)) return;
    seen.add(s.name);
    out.push({ name: String(s.name), command: String(s.command), args: Array.isArray(s.args) ? s.args.map(String) : [], env: envMap(s.env) });
  });
  return out;
}

function toClaudeMcpConfig(servers) {
  const mcpServers = {};
  normalizeMcp(servers).forEach((s) => (mcpServers[s.name] = { type: 'stdio', command: s.command, args: s.args, env: s.env }));
  return { mcpServers };
}

function toAcpMcpServers(servers) {
  return normalizeMcp(servers).map((s) => ({ name: s.name, command: s.command, args: s.args, env: Object.entries(s.env).map(([name, value]) => ({ name, value })) }));
}

function agyModel(model, effort) {
  if (!model || model === 'default') return null;
  return effort && !AGY_EFFORT.test(model) ? `${model}-${effort}` : model;
}

function textOf(u) {
  return u && u.content && u.content.type === 'text' ? u.content.text || '' : '';
}

function toEvent(u, engine) {
  const update = { ...u, engine };
  const base = { engine, update };
  switch (u && u.sessionUpdate) {
    case 'agent_message_chunk':
      return { ...base, type: 'text', text: textOf(u) };
    case 'agent_thought_chunk':
      return { ...base, type: 'thought', text: textOf(u) };
    case 'tool_call':
    case 'tool_call_update':
      return { ...base, type: 'tool', id: u.toolCallId, name: u.name, kind: u.kind, title: u.title, status: u.status };
    case 'plan':
      return { ...base, type: 'plan', entries: u.entries || [] };
    case 'usage_update':
      return { ...base, type: 'usage', used: u.used, size: u.size };
    case 'rate_limits':
      return { ...base, type: 'limit', windows: u.windows || {}, status: u.status };
    default:
      return { ...base, type: 'update' };
  }
}

function toBlocks(prompt) {
  if (Array.isArray(prompt)) return prompt.slice();
  return [{ type: 'text', text: String(prompt == null ? '' : prompt) }];
}

function defaultFactory(id) {
  if (id === 'claude') return (o) => new (require('./claude').ClaudeEngine)(o);
  if (id === 'codex') return (o) => new (require('./codex').CodexEngine)(o);
  return (o) => new (require('./gemini').GeminiEngine)(o);
}

function instanceOptions(id, req, deps, handlers) {
  const mcp = normalizeMcp(req.mcpServers);
  const common = {
    cwd: req.cwd,
    autonomy: req.autonomy || 'perguntar',
    systemPrompt: req.systemPrompt || '',
    addDirs: req.addDirs || [],
    log: deps.log || (() => {}),
    resume: req.resume || null,
    ...handlers,
  };
  if (id === 'claude') {
    const tools = req.tools || CLAUDE_TOOLS.concat(req.web ? ['WebSearch', 'WebFetch'] : []);
    return {
      ...common,
      exe: deps.exe,
      model: req.model || DEFAULT_MODEL.claude,
      effort: req.effort || null,
      permissionMode: req.permissionMode || null,
      mcpConfig: mcp.length ? toClaudeMcpConfig(mcp) : null,
      tools,
      allowedTools: req.allowedTools || mcp.map((s) => `mcp__${s.name}`),
      baseTotals: req.baseTotals || null,
    };
  }
  if (id === 'codex') {
    return { ...common, exe: deps.exe, model: req.model || null, effort: req.effort || null, mode: req.permissionMode || null, mcpServers: mcp };
  }
  return { ...common, kind: 'gemini', exe: deps.exe, model: agyModel(req.model, req.effort), mode: req.permissionMode || null, mcpServers: toAcpMcpServers(mcp), onModels: deps.onModels };
}

function runKey(id, req) {
  const mcp = normalizeMcp(req.mcpServers).map((s) => [s.name, s.command, s.args.join(' ')]);
  const model = id === 'claude' ? null : req.model || null;
  return JSON.stringify([req.cwd || '', model, req.effort || null, mcp, String(req.systemPrompt || '').length, (req.addDirs || []).join('|')]);
}

class EngineRunner {
  constructor(id, deps) {
    this.id = id;
    this.name = ENGINE_NAME[id];
    this.quota = QUOTA_OF[id];
    this.provider = PROVIDER_OF[id];
    this.deps = deps || {};
    this.factory = this.deps.factory || defaultFactory(id);
    this.sessionId = this.deps.resume || null;
    this.live = null;
    this.key = null;
    this.current = null;
    this.busy = false;
    this.lastModel = null;
    this.lastMode = null;
  }

  async detect() {
    const { PROVIDERS } = require('../providers');
    const p = PROVIDERS[this.provider];
    const cfg = this.deps.config || { get: () => undefined };
    try {
      return await p.detect(this.deps.exe || p.exe(cfg), { native: this.id === 'codex', ...(this.deps.detectCtx || {}) });
    } catch (e) {
      return { status: 'disconnected', detail: e.message };
    }
  }

  async ensure(req) {
    const key = runKey(this.id, req);
    if (this.live && !this.live.exited && key === this.key) return this.live;
    this.disposeLive();
    let inst;
    const opts = instanceOptions(this.id, { ...req, resume: req.resume || this.sessionId }, this.deps, {
      onUpdate: (u) => this.current && this.current(u),
      onPermission: (toolCall, options) => (this.permission ? this.permission(toolCall, options) : null),
      onExit: (info) => {
        if (inst) inst.exited = true;
        if (this.live === inst) this.live = null;
        if (this.deps.log) this.deps.log(`[${this.id}] encerrou: ${info}\n`);
      },
    });
    inst = this.factory(opts);
    this.live = inst;
    this.key = key;
    this.lastModel = opts.model || null;
    this.lastMode = `${opts.autonomy}|${req.permissionMode || ''}`;
    try {
      await inst.start();
    } catch (e) {
      this.disposeLive();
      throw e;
    }
    if (inst.sessionId) this.sessionId = inst.sessionId;
    return inst;
  }

  async run(req) {
    const r = req || {};
    const id = this.id;
    const emit = (ev) => {
      if (r.onEvent) r.onEvent(ev);
    };
    if (this.busy) throw new Error(`${this.name} já está respondendo`);
    if (r.signal && r.signal.aborted) return { engine: id, text: '', stopReason: 'cancelled', usage: null, sessionId: this.sessionId };
    this.busy = true;
    let limitHit = false;
    let text = '';
    let onAbort = null;
    try {
      const inst = await this.ensure(r);
      const mode = `${r.autonomy || 'perguntar'}|${r.permissionMode || ''}`;
      if (mode !== this.lastMode && inst.setAutonomy) {
        await inst.setAutonomy(r.autonomy || 'perguntar', r.permissionMode || undefined).catch(() => {});
        this.lastMode = mode;
      }
      if (id === 'claude' && r.model && this.lastModel !== r.model && inst.setModel) {
        await inst.setModel(r.model).catch(() => {});
        this.lastModel = r.model;
      }
      this.permission = r.onPermission || null;
      this.current = (u) => {
        const ev = toEvent(u, id);
        if (ev.type === 'text') text += ev.text;
        if (ev.type === 'limit' && ev.status === 'rejected') limitHit = true;
        emit(ev);
      };
      if (r.signal) {
        onAbort = () => inst.cancel();
        r.signal.addEventListener('abort', onAbort, { once: true });
      }
      const blocks = toBlocks(r.prompt);
      if (r.context) blocks.unshift({ type: 'text', text: r.context });
      const res = (await inst.prompt(blocks)) || {};
      if (inst.sessionId) this.sessionId = inst.sessionId;
      const out = { engine: id, text, stopReason: res.stopReason || 'end_turn', usage: res.usage || null, sessionId: this.sessionId };
      emit({ engine: id, type: 'done', stopReason: out.stopReason, usage: out.usage, sessionId: out.sessionId });
      return out;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      err.engine = id;
      err.limit = limitHit || isLimitError(err.message);
      err.partial = text;
      emit({ engine: id, type: 'error', message: err.message, limit: err.limit });
      throw err;
    } finally {
      if (onAbort && r.signal) r.signal.removeEventListener('abort', onAbort);
      this.current = null;
      this.permission = null;
      this.busy = false;
    }
  }

  cancel() {
    if (this.live && this.live.cancel) this.live.cancel();
  }

  disposeLive() {
    const inst = this.live;
    this.live = null;
    this.key = null;
    if (!inst) return;
    try {
      inst.dispose();
    } catch {}
  }

  dispose() {
    this.disposeLive();
  }
}

function createEngine(id, deps) {
  const raw = String(id || '').trim().toLowerCase();
  if (raw === 'unified') {
    const { UnifiedEngine } = require('./unified');
    return new UnifiedEngine(deps || {});
  }
  const eid = engineIdOf(raw);
  if (!eid) throw new Error(`Engine desconhecido: ${id}`);
  return new EngineRunner(eid, deps);
}

module.exports = {
  MEMBER_IDS,
  QUOTA_OF,
  PROVIDER_OF,
  ENGINE_NAME,
  DEFAULT_MODEL,
  engineIdOf,
  normalizeMcp,
  toClaudeMcpConfig,
  toAcpMcpServers,
  agyModel,
  toEvent,
  instanceOptions,
  EngineRunner,
  createEngine,
};
