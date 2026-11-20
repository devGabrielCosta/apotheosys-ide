'use strict';
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { findClaude } = require('./locate');

const KIND = {
  Read: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  Bash: 'execute',
  PowerShell: 'execute',
  Glob: 'search',
  Grep: 'search',
  WebFetch: 'fetch',
  WebSearch: 'fetch',
  Task: 'agent',
  Agent: 'agent',
};

function kindOf(name) {
  if (KIND[name]) return KIND[name];
  if (/^mcp__gemini__/.test(name)) return 'gemini';
  if (/^mcp__gpt__/.test(name)) return 'gpt';
  return 'other';
}

function titleOf(name, i) {
  i = i || {};
  switch (kindOf(name)) {
    case 'read':
    case 'edit':
      return i.file_path || i.notebook_path || name;
    case 'execute':
      return i.description || i.command || name;
    case 'search':
      return i.pattern ? i.pattern + (i.path ? ' em ' + i.path : '') : name;
    case 'fetch':
      return i.url || i.query || name;
    case 'agent':
      return (i.subagent_type ? i.subagent_type + ': ' : '') + (i.description || '');
    case 'gemini':
    case 'gpt':
      return String(i.prompt || '').replace(/\s+/g, ' ').slice(0, 100);
    default:
      return name.replace(/^mcp__/, '').replace(/__/g, ' · ');
  }
}

function contentOf(name, i) {
  if (!i) return undefined;
  if (name === 'Edit' && i.old_string != null) return [{ type: 'diff', path: i.file_path, oldText: i.old_string, newText: i.new_string }];
  if (name === 'Write' && i.content != null) return [{ type: 'diff', path: i.file_path, oldText: '', newText: i.content }];
  return undefined;
}

function resultText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x.type === 'text' ? x.text : x.type === 'image' ? '[imagem]' : '')).join('\n');
  return '';
}

function toClaudeContent(blocks) {
  return blocks.map((b) => {
    if (b.type === 'image') return { type: 'image', source: { type: 'base64', media_type: b.mimeType, data: b.data } };
    if (b.type === 'resource_link') return { type: 'text', text: `[Arquivo aberto no editor: ${b.name || b.uri}]` };
    if (b.type === 'resource') {
      const r = b.resource || {};
      return { type: 'text', text: `[Trecho selecionado de ${r.uri}]\n\`\`\`\n${r.text || ''}\n\`\`\`` };
    }
    return { type: 'text', text: b.text || '' };
  });
}

const PERMISSION_MODE = { perguntar: 'manual', auto: 'auto', planejar: 'plan' };

class ClaudeEngine {
  constructor(opts) {
    this.opts = opts;
    this.kind = 'claude';
    this.exe = findClaude(opts.exe);
    this.turn = null;
    this.pending = new Map();
    this.reqSeq = 0;
    this.hidden = new Set();
    this.ctxSize = 200000;
    this.autonomy = opts.autonomy;
    this.autonomyNote = opts.resume ? null : `[autonomia: ${opts.autonomy}]`;
    this.sessionId = opts.resume || null;
    this.totals = opts.baseTotals || null;
    this.turnStart = 0;
    this.exited = false;
    this.buf = '';
  }

  get configOptions() {
    return [];
  }

  start() {
    const o = this.opts;
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--model', o.model,
      '--permission-prompt-tool', 'stdio',
      '--permission-mode', o.permissionMode || PERMISSION_MODE[o.autonomy] || 'manual',
      '--disable-slash-commands',
      '--strict-mcp-config',
      '--append-system-prompt', o.systemPrompt,
    ];
    if (o.effort) args.push('--effort', o.effort);
    (o.addDirs || []).forEach((d) => args.push('--add-dir', d));
    if (o.resume) args.push('--resume', o.resume);
    if (o.tools && o.tools.length) args.push('--tools', o.tools.join(','));
    if (o.mcpConfig) args.push('--mcp-config', JSON.stringify(o.mcpConfig));
    if (o.allowedTools && o.allowedTools.length) args.push('--allowedTools', o.allowedTools.join(','));

    o.log(`[claude] ${this.exe} (modelo ${o.model}, autonomia ${o.autonomy})\n`);
    this.proc = cp.spawn(this.exe, args, { cwd: o.cwd, windowsHide: true, env: process.env, shell: !path.isAbsolute(this.exe) });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => this.onData(d));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => o.log(d));
    this.proc.on('error', (e) => this.onExit(e.code === 'ENOENT' ? `não achei o Claude (${this.exe})` : e.message));
    this.proc.on('exit', (code) => this.onExit(`código ${code}`));
    return Promise.resolve();
  }

  onExit(info) {
    if (this.exited) return;
    this.exited = true;
    const err = new Error(`O Claude encerrou (${info})`);
    if (this.turn) this.turn.reject(err);
    this.turn = null;
    this.pending.forEach((p) => p.reject(err));
    this.pending.clear();
    this.opts.onExit(info);
  }

  onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        this.opts.log(line + '\n');
        continue;
      }
      try {
        this.handle(m);
      } catch (e) {
        this.opts.log(`[claude] erro tratando evento: ${e.message}\n`);
      }
    }
  }

  write(obj) {
    if (!this.exited && this.proc && this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  emit(update) {
    this.opts.onUpdate(update);
  }

  handle(m) {
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') this.sessionId = m.session_id;
        else if (/^task_(started|progress|updated|notification)$/.test(m.subtype)) this.onTask(m);
        break;
      case 'rate_limit_event': {
        const info = m.rate_limit_info || {};
        const windows = info.unifiedWindows || (info.rateLimitType ? { [info.rateLimitType]: { utilization: info.utilization, resetsAt: info.resetsAt, status: info.status } } : {});
        this.emit({ sessionUpdate: 'rate_limits', windows, status: info.status });
        break;
      }
      case 'stream_event':
        if (!m.parent_tool_use_id) this.onStream(m.event || {});
        break;
      case 'assistant':
        this.onAssistant(m);
        break;
      case 'user':
        this.onToolResults(m);
        break;
      case 'result':
        this.onResult(m);
        break;
      case 'control_request':
        this.onControlRequest(m);
        break;
      case 'control_response': {
        const r = m.response || {};
        const p = this.pending.get(r.request_id);
        if (p) {
          this.pending.delete(r.request_id);
          if (r.subtype === 'error') p.reject(new Error(r.error || 'erro'));
          else p.resolve(r.response);
        }
        break;
      }
    }
  }

  onStream(e) {
    if (e.type === 'content_block_delta' && e.delta) {
      if (e.delta.type === 'text_delta') this.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: e.delta.text } });
      else if (e.delta.type === 'thinking_delta' && e.delta.thinking)
        this.emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: e.delta.thinking } });
    } else if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'tool_use') {
      const b = e.content_block;
      if (b.name === 'TodoWrite') return;
      this.emit({ sessionUpdate: 'tool_call', toolCallId: b.id, name: b.name, title: b.name, kind: kindOf(b.name), status: 'pending' });
    }
  }

  onAssistant(m) {
    const parent = m.parent_tool_use_id;
    const msg = m.message || {};
    if (!parent && msg.model) this.leadModel = msg.model;
    if (!parent && msg.usage) {
      const u = msg.usage;
      const used = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      this.lastUsed = used;
      this.emit({ sessionUpdate: 'usage_update', used, size: this.ctxSize });
    }
    for (const b of msg.content || []) {
      if (b.type !== 'tool_use') continue;
      if (parent) {
        if (b.name === 'SubagentHandback') continue;
        this.emit({ sessionUpdate: 'tool_call_update', toolCallId: parent, subActivity: { kind: kindOf(b.name), title: titleOf(b.name, b.input) } });
        continue;
      }
      if (b.name === 'TodoWrite') {
        this.hidden.add(b.id);
        const todos = (b.input && b.input.todos) || [];
        this.emit({ sessionUpdate: 'plan', entries: todos.map((t) => ({ content: t.content || t.activeForm || '', status: t.status })) });
        continue;
      }
      const input = b.input || {};
      this.emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: b.id,
        name: b.name,
        title: titleOf(b.name, input),
        kind: kindOf(b.name),
        status: 'in_progress',
        rawInput: input,
        content: contentOf(b.name, input),
        locations: input.file_path ? [{ path: input.file_path }] : undefined,
      });
    }
  }

  onTask(m) {
    const id = m.tool_use_id;
    if (!id) return;
    const u = m.usage || {};
    const stats = {};
    if (m.subagent_type) stats.agentType = m.subagent_type;
    if (m.description && m.subtype === 'task_progress') stats.activity = m.description;
    if (u.total_tokens != null) stats.tokens = u.total_tokens;
    if (u.tool_uses != null) stats.toolUses = u.tool_uses;
    if (u.duration_ms != null) stats.durationMs = u.duration_ms;
    const status = (m.patch && m.patch.status) || m.status;
    const upd = { sessionUpdate: 'tool_call_update', toolCallId: id, agentStats: stats };
    if (status === 'completed') upd.status = 'completed';
    else if (status === 'failed' || status === 'killed') upd.status = 'failed';
    this.emit(upd);
  }

  onToolResults(m) {
    if (m.parent_tool_use_id) return;
    const content = (m.message && m.message.content) || [];
    if (!Array.isArray(content)) return;
    const meta = m.tool_use_result || {};
    for (const b of content) {
      if (b.type !== 'tool_result' || this.hidden.has(b.tool_use_id)) continue;
      const report = meta.handbackReport && meta.handbackReport.text;
      const text = report || resultText(b.content);
      this.emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: b.tool_use_id,
        status: b.is_error ? 'failed' : 'completed',
        rawOutput: { output: text },
      });
    }
  }

  turnUsage(m) {
    const now = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thought: 0, costUsd: m.total_cost_usd || 0, byModel: {} };
    Object.entries(m.modelUsage || {}).forEach(([name, u]) => {
      now.input += u.inputTokens || 0;
      now.output += u.outputTokens || 0;
      now.cacheRead += u.cacheReadInputTokens || 0;
      now.cacheWrite += u.cacheCreationInputTokens || 0;
      now.thought += u.thinkingTokens || 0;
      now.byModel[name] = { tokens: (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0), costUsd: u.costUSD || 0 };
      if (u.contextWindow && (!this.leadModel || name === this.leadModel)) this.ctxSize = u.contextWindow;
    });
    const prev = this.totals;
    this.totals = now;
    const sub = (k) => Math.max(0, now[k] - ((prev && prev[k]) || 0));
    const byModel = {};
    Object.entries(now.byModel).forEach(([name, v]) => {
      const p = (prev && prev.byModel && prev.byModel[name]) || { tokens: 0, costUsd: 0 };
      const d = { tokens: Math.max(0, v.tokens - p.tokens), costUsd: Math.max(0, v.costUsd - p.costUsd) };
      if (d.tokens) byModel[name] = d;
    });
    return {
      input: sub('input'),
      output: sub('output'),
      cacheRead: sub('cacheRead'),
      cacheWrite: sub('cacheWrite'),
      thought: sub('thought'),
      costUsd: sub('costUsd'),
      durationMs: Date.now() - this.turnStart,
      byModel,
    };
  }

  onResult(m) {
    const usage = this.turnUsage(m);
    this.emit({ sessionUpdate: 'usage_update', used: this.lastUsed || 0, size: this.ctxSize });
    const t = this.turn;
    this.turn = null;
    if (!t) return;
    if (this.cancelled) return t.resolve({ stopReason: 'cancelled', usage });
    if (m.is_error || (m.subtype && m.subtype !== 'success')) {
      const why = m.result || (m.errors && m.errors.join('; ')) || m.subtype;
      return t.reject(new Error(`Claude: ${why}`));
    }
    t.resolve({ stopReason: 'end_turn', usage });
  }

  onControlRequest(m) {
    const r = m.request || {};
    if (r.subtype !== 'can_use_tool') {
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `não suportado: ${r.subtype}` } });
      return;
    }
    const input = r.input || {};
    const toolCall = {
      toolCallId: r.tool_use_id || 'perm-' + m.request_id,
      name: r.tool_name,
      title: titleOf(r.tool_name, input),
      kind: kindOf(r.tool_name),
      rawInput: input,
      content: contentOf(r.tool_name, input),
    };
    const options = [{ optionId: 'allow', name: 'Permitir', kind: 'allow_once' }];
    if (Array.isArray(r.permission_suggestions) && r.permission_suggestions.length)
      options.push({ optionId: 'always', name: 'Sempre permitir', kind: 'allow_always' });
    options.push({ optionId: 'deny', name: 'Negar', kind: 'reject_once' });

    Promise.resolve(this.opts.onPermission(toolCall, options)).then((choice) => {
      let response;
      if (choice === 'allow' || choice === 'always') {
        response = { behavior: 'allow', updatedInput: input };
        if (choice === 'always') response.updatedPermissions = r.permission_suggestions;
      } else {
        response = { behavior: 'deny', message: choice ? 'O usuário negou.' : 'Cancelado pelo usuário.', interrupt: !choice };
      }
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    });
  }

  control(subtype, extra) {
    const id = `apo_${++this.reqSeq}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ type: 'control_request', request_id: id, request: { subtype, ...(extra || {}) } });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`sem resposta para ${subtype}`));
      }, 15000);
    });
  }

  prompt(blocks) {
    if (this.exited) return Promise.reject(new Error('O Claude não está rodando'));
    if (this.turn) return Promise.reject(new Error('Já tem uma resposta em andamento'));
    const content = toClaudeContent(blocks);
    content.unshift({ type: 'text', text: `[autonomia: ${this.autonomy}]` });
    this.autonomyNote = null;
    this.cancelled = false;
    this.turnStart = Date.now();
    return new Promise((resolve, reject) => {
      this.turn = { resolve, reject };
      this.write({ type: 'user', message: { role: 'user', content } });
    });
  }

  cancel() {
    if (!this.turn) return;
    this.cancelled = true;
    this.control('interrupt').catch(() => {});
  }

  async setAutonomy(autonomy, permissionMode) {
    this.autonomy = autonomy;
    this.autonomyNote = `[autonomia: ${autonomy}]`;
    await this.control('set_permission_mode', { mode: permissionMode || PERMISSION_MODE[autonomy] || 'manual' });
  }

  async setModel(model) {
    await this.control('set_model', { model });
  }

  async setConfig() {
  }

  dispose() {
    const pid = this.proc && this.proc.pid;
    this.onExit('fechado');
    try {
      if (process.platform === 'win32' && pid) cp.spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
      else if (this.proc) this.proc.kill();
    } catch {
    }
  }
}

module.exports = { ClaudeEngine, findClaude };
