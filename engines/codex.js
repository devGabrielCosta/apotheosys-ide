'use strict';
const { spawnSafe, guardStreams, killTree } = require('../lib/proc');
const { findOnPath } = require('./locate');

const MAX_BUF = 16 * 1024 * 1024;
const SANDBOX = { plan: 'read-only', ask: 'read-only', edits: 'workspace-write', auto: 'workspace-write', full: 'full' };
const AUTONOMY_MODE = { planejar: 'plan', perguntar: 'ask', auto: 'auto' };
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE/i;
const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const RESUME_GONE = /no (rollout|session|conversation|thread)[^\n]{0,40}found|(rollout|session|conversation|thread)[^\n]{0,60}(not found|does not exist)/i;

function findCodex(configured) {
  return findOnPath('codex', configured);
}

function safeValue(value, name) {
  if (value === undefined || value === null || value === '') return null;
  const s = String(value).trim();
  if (!s) return null;
  if (s.startsWith('-') || /[\r\n\0]/.test(s)) throw new Error(`Valor inválido para ${name}.`);
  return s;
}

function toml(value) {
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') return `{ ${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)} = ${toml(v)}`).join(', ')} }`;
  return JSON.stringify(String(value));
}

function envObject(env) {
  if (Array.isArray(env)) {
    const out = {};
    env.forEach((e) => {
      if (e && e.name) out[e.name] = String(e.value == null ? '' : e.value);
    });
    return out;
  }
  return env && typeof env === 'object' ? { ...env } : {};
}

function codexMcpArgs(servers) {
  const args = [];
  const passEnv = {};
  (servers || []).forEach((s) => {
    if (!s || !MCP_NAME.test(s.name || '') || !s.command) return;
    const base = `mcp_servers.${s.name}`;
    const env = envObject(s.env);
    const inline = {};
    const forward = [];
    Object.entries(env).forEach(([k, v]) => {
      if (SECRET_ENV.test(k)) {
        forward.push(k);
        passEnv[k] = String(v);
      } else inline[k] = String(v);
    });
    args.push('-c', `${base}.command=${toml(s.command)}`);
    args.push('-c', `${base}.args=${toml((s.args || []).map(String))}`);
    if (Object.keys(inline).length) args.push('-c', `${base}.env=${toml(inline)}`);
    if (forward.length) args.push('-c', `${base}.env_vars=${toml(forward)}`);
  });
  return { args, env: passEnv };
}

function sandboxFor(mode, autonomy) {
  if (autonomy === 'planejar') return 'read-only';
  const key = mode || AUTONOMY_MODE[autonomy] || 'ask';
  return SANDBOX[key] || 'read-only';
}

function buildCodexArgs(o) {
  const opts = o || {};
  const args = ['exec', '--json', '--skip-git-repo-check'];
  const sandbox = sandboxFor(opts.mode, opts.autonomy);
  if (sandbox === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
  else args.push('-s', sandbox);
  const model = safeValue(opts.model, 'model');
  if (model && model !== 'default') args.push('-m', model);
  const effort = safeValue(opts.effort, 'effort');
  if (effort) {
    if (!EFFORTS.includes(effort)) throw new Error(`Esforço inválido: ${effort}.`);
    args.push('-c', `model_reasoning_effort=${toml(effort)}`);
  }
  const cwd = safeValue(opts.cwd, 'cwd');
  if (cwd) args.push('-C', cwd);
  (opts.addDirs || []).forEach((d) => {
    const v = safeValue(d, 'addDir');
    if (v) args.push('--add-dir', v);
  });
  const mcp = codexMcpArgs(opts.mcpServers);
  args.push(...mcp.args);
  (opts.images || []).forEach((p) => {
    const v = safeValue(p, 'image');
    if (v) args.push('-i', v);
  });
  const resume = safeValue(opts.resume, 'resume');
  if (resume) args.push('resume', resume);
  args.push('-');
  return { args, env: mcp.env, sandbox };
}

function blocksToText(blocks) {
  if (typeof blocks === 'string') return blocks;
  return (blocks || [])
    .map((b) => {
      if (!b) return '';
      if (b.type === 'text') return b.text || '';
      if (b.type === 'resource_link') return `[Arquivo aberto no editor: ${b.name || b.uri}]`;
      if (b.type === 'resource') {
        const r = b.resource || {};
        return `[Trecho selecionado de ${r.uri}]\n\`\`\`\n${r.text || ''}\n\`\`\``;
      }
      if (b.type === 'image') return '[imagem anexada]';
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function mcpKind(server, tool) {
  const m = `${server || ''} ${tool || ''}`.match(/ask_(claude|gemini|gpt)/);
  return m ? m[1] : 'other';
}

function itemUpdate(item, phase) {
  const it = item || {};
  const id = it.id || `codex-${Date.now()}`;
  const done = phase === 'completed';
  const failed = it.status === 'failed' || it.status === 'declined' || (it.exit_code != null && it.exit_code !== 0);
  const status = done ? (failed ? 'failed' : 'completed') : 'in_progress';
  const base = { sessionUpdate: phase === 'started' ? 'tool_call' : 'tool_call_update', toolCallId: id, status };
  switch (it.type) {
    case 'command_execution':
      return [{ ...base, name: 'Bash', kind: 'execute', title: it.command || 'comando', rawInput: { command: it.command }, rawOutput: done ? { output: it.aggregated_output || '' } : undefined }];
    case 'file_change': {
      const changes = it.changes || [];
      return [{ ...base, name: 'Edit', kind: 'edit', title: changes.map((c) => c.path).join(', ') || 'arquivos', locations: changes.map((c) => ({ path: c.path })) }];
    }
    case 'mcp_tool_call': {
      const args = it.arguments || {};
      const kind = mcpKind(it.server, it.tool);
      const title = kind !== 'other' && args.prompt ? String(args.prompt).replace(/\s+/g, ' ').slice(0, 100) : `${it.server || 'mcp'} · ${it.tool || ''}`;
      const out = it.result && Array.isArray(it.result.content) ? it.result.content.map((c) => c.text || '').join('\n') : it.error && it.error.message;
      return [{ ...base, name: `mcp__${it.server}__${it.tool}`, kind, title, rawInput: args, rawOutput: done && out ? { output: out } : undefined }];
    }
    case 'web_search':
      return [{ ...base, name: 'WebSearch', kind: 'fetch', title: it.query || 'busca na web' }];
    case 'todo_list':
      return [{ sessionUpdate: 'plan', entries: (it.items || []).map((t) => ({ content: t.text || '', status: t.completed ? 'completed' : 'pending' })) }];
    case 'agent_message':
      return done && it.text ? [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: it.text } }] : [];
    case 'reasoning':
      return done && it.text ? [{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: it.text } }] : [];
    default:
      return [];
  }
}

function eventUpdates(ev) {
  if (!ev || typeof ev !== 'object') return [];
  if (ev.type === 'item.started') return itemUpdate(ev.item, 'started');
  if (ev.type === 'item.updated') return (ev.item && ev.item.type === 'todo_list') ? itemUpdate(ev.item, 'updated') : [];
  if (ev.type === 'item.completed') return itemUpdate(ev.item, 'completed');
  return [];
}

function usageOf(u, model, startedAt) {
  const x = u || {};
  const input = x.input_tokens || 0;
  const output = x.output_tokens || 0;
  const cacheRead = x.cached_input_tokens || 0;
  return {
    input: Math.max(0, input - cacheRead),
    output,
    cacheRead,
    cacheWrite: 0,
    thought: x.reasoning_output_tokens || 0,
    costUsd: null,
    durationMs: Date.now() - startedAt,
    byModel: { [model || 'codex']: { tokens: input + output } },
  };
}

class CodexEngine {
  constructor(opts) {
    this.opts = opts;
    this.kind = 'gpt';
    this.native = true;
    this.exe = findCodex(opts.exe);
    this.sessionId = opts.resume || null;
    this.totals = null;
    this.firstNote = opts.resume ? null : opts.systemPrompt || null;
    this.lastSentAutonomy = null;
    this.proc = null;
    this.turn = null;
    this.exited = false;
  }

  get configOptions() {
    return [];
  }

  async start() {
    this.opts.log(`[codex] ${this.exe} (modelo ${this.opts.model || 'padrão'}, autonomia ${this.opts.autonomy})\n`);
  }

  argsFor() {
    const o = this.opts;
    return buildCodexArgs({ model: o.model, effort: o.effort, mode: o.mode, autonomy: o.autonomy, cwd: o.cwd, addDirs: o.addDirs, mcpServers: o.mcpServers, resume: this.sessionId });
  }

  prompt(blocks) {
    if (this.exited) return Promise.reject(new Error('O Codex não está rodando'));
    if (this.turn) return Promise.reject(new Error('Já tem uma resposta em andamento'));
    const notes = [];
    if (this.firstNote) notes.push(`[Instruções do Apotheosys]\n${this.firstNote}`);
    const autonomy = this.opts.autonomy && this.opts.autonomy !== this.lastSentAutonomy ? this.opts.autonomy : null;
    if (autonomy) notes.push(`[autonomia: ${autonomy}]`);
    const body = [notes.join('\n\n'), blocksToText(blocks)].filter(Boolean).join('\n\n');
    let built;
    try {
      built = this.argsFor();
    } catch (e) {
      return Promise.reject(e);
    }
    const startedAt = Date.now();
    const resumedFrom = this.sessionId;
    return new Promise((resolve, reject) => {
      const turn = { resolve, reject, buf: '', failure: null, lastError: null, stderr: '', usage: null, cancelled: false, settled: false, threadSeen: false };
      this.turn = turn;
      const finish = (fn, value) => {
        if (turn.settled) return;
        turn.settled = true;
        if (this.turn === turn) this.turn = null;
        this.proc = null;
        fn(value);
      };
      let child;
      try {
        child = guardStreams(spawnSafe(this.exe, built.args, { cwd: this.opts.cwd, group: true, env: { ...(this.opts.env || {}), ...(built.env || {}) } }));
      } catch (e) {
        return finish(reject, e);
      }
      this.proc = child;
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => this.onData(turn, d));
      child.stderr.on('data', (d) => {
        turn.stderr = (turn.stderr + d).slice(-8000);
        this.opts.log(d);
      });
      child.on('error', (e) => finish(reject, new Error(e.code === 'ENOENT' ? `não achei o Codex (${this.exe})` : e.message)));
      child.on('close', (code) => {
        if (turn.buf.trim()) this.onLine(turn, turn.buf.trim());
        turn.buf = '';
        if (turn.cancelled) return finish(resolve, { stopReason: 'cancelled', usage: usageOf(turn.usage, this.opts.model, startedAt) });
        if (!turn.usage && resumedFrom && !turn.threadSeen && RESUME_GONE.test(`${turn.failure || ''}\n${turn.lastError || ''}\n${turn.stderr}`)) {
          // a thread do resume sumiu: sem isso toda mensagem seguinte falharia do mesmo jeito
          this.resumeFailed = true;
          this.sessionId = null;
        }
        if (turn.failure) return finish(reject, new Error(`Codex: ${turn.failure}`));
        if (turn.usage) {
          this.firstNote = null;
          if (autonomy) this.lastSentAutonomy = autonomy;
          return finish(resolve, { stopReason: 'end_turn', usage: usageOf(turn.usage, this.opts.model, startedAt) });
        }
        const why = turn.lastError || turn.stderr.trim().split(/\r?\n/).slice(-3).join(' ') || `código ${code}`;
        finish(reject, new Error(`Codex: ${why}`));
      });
      try {
        child.stdin.end(body);
      } catch {}
    });
  }

  onData(turn, chunk) {
    turn.buf += chunk;
    if (turn.buf.length > MAX_BUF && turn.buf.indexOf('\n') < 0) {
      this.opts.log('[codex] linha excedeu 16MB; descartando buffer\n');
      turn.buf = '';
      return;
    }
    let i;
    while ((i = turn.buf.indexOf('\n')) >= 0) {
      const line = turn.buf.slice(0, i).trim();
      turn.buf = turn.buf.slice(i + 1);
      if (line) this.onLine(turn, line);
    }
  }

  onLine(turn, line) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      this.opts.log(line + '\n');
      return;
    }
    try {
      this.handle(turn, ev);
    } catch (e) {
      this.opts.log(`[codex] erro tratando evento: ${e.message}\n`);
    }
  }

  handle(turn, ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'thread.started' && ev.thread_id) {
      turn.threadSeen = true;
      this.sessionId = ev.thread_id;
    }
    else if (ev.type === 'turn.completed') {
      turn.usage = ev.usage || {};
      const u = turn.usage;
      this.opts.onUpdate({ sessionUpdate: 'usage_update', used: (u.input_tokens || 0) + (u.output_tokens || 0), size: this.opts.contextSize || 272000 });
    } else if (ev.type === 'turn.failed') turn.failure = (ev.error && ev.error.message) || 'o turno falhou';
    else if (ev.type === 'error') turn.lastError = ev.message || (ev.error && ev.error.message) || 'erro';
    eventUpdates(ev).forEach((u) => this.opts.onUpdate(u));
  }

  cancel() {
    const t = this.turn;
    if (!t) return;
    t.cancelled = true;
    killTree(this.proc);
  }

  async setAutonomy(autonomy, mode) {
    this.opts.autonomy = autonomy;
    if (mode) this.opts.mode = mode;
  }

  async setModel(model) {
    this.opts.model = model;
  }

  async setConfig() {
  }

  dispose() {
    if (this.exited) return;
    this.cancel();
    this.exited = true;
    this.opts.onExit('fechado');
  }
}

module.exports = { CodexEngine, findCodex, buildCodexArgs, codexMcpArgs, sandboxFor, blocksToText, eventUpdates, toml };
