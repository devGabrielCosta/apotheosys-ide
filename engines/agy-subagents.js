'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const BRAIN = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function describe(tc) {
  if (!tc) return '';
  const a = tc.args || {};
  const pick = a.toolSummary || a.CommandLine || a.Path || a.AbsolutePath || a.SearchPath || a.Query || a.Pattern || a.Url || '';
  const short = String(pick).replace(/\s+/g, ' ').slice(0, 90);
  return short ? `${tc.name}: ${short}` : tc.name;
}

class AgySubagentWatcher {
  constructor({ parentId, onChange, log }) {
    this.parentId = parentId;
    this.onChange = onChange;
    this.log = log || (() => {});
    this.cache = new Map();
    this.reported = new Set();
    this.seenMessages = new Set();
    this.timer = null;
    this.idleSince = 0;
  }

  get dir() {
    return path.join(BRAIN, this.parentId, '.system_generated');
  }

  start() {
    if (this.timer) return;
    this.idleSince = 0;
    this.tick();
    this.timer = setInterval(() => this.tick(), 2000);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  scanMessages() {
    const dir = path.join(this.dir, 'messages');
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'read.json');
    } catch {
      return;
    }
    for (const f of files) {
      if (this.seenMessages.has(f)) continue;
      this.seenMessages.add(f);
      const m = readJson(path.join(dir, f));
      if (m && m.sender) this.reported.add(m.sender);
    }
  }

  transcript(id) {
    const file = path.join(BRAIN, id, '.system_generated', 'logs', 'transcript.jsonl');
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return null;
    }
    const c = this.cache.get(id);
    if (c && c.size === st.size) return c.info;
    let lines = [];
    try {
      lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    } catch {
      return c ? c.info : null;
    }
    let first = null;
    let last = null;
    let lastTool = null;
    let ctx = 0;
    let error = '';
    let finalText = '';
    for (const l of lines) {
      let o;
      try {
        o = JSON.parse(l);
      } catch {
        continue;
      }
      if (!first) first = o.created_at;
      last = o.created_at || last;
      if (o.tool_calls && o.tool_calls.length) lastTool = o.tool_calls[o.tool_calls.length - 1];
      if (o.type === 'PLANNER_RESPONSE' && (o.input_tokens || o.cache_read_tokens)) ctx = (o.input_tokens || 0) + (o.cache_read_tokens || 0) + (o.output_tokens || 0);
      if (o.type === 'ERROR_MESSAGE') error = 'erro';
      if (o.type === 'PLANNER_RESPONSE' && !o.tool_calls && typeof o.content === 'string') finalText = o.content;
    }
    const lastLine = (() => {
      try {
        return JSON.parse(lines[lines.length - 1]);
      } catch {
        return null;
      }
    })();
    const info = {
      steps: lines.length,
      startedAt: Date.parse(first) || 0,
      lastAt: Date.parse(last) || 0,
      activity: describe(lastTool),
      context: ctx,
      error: lastLine && lastLine.type === 'ERROR_MESSAGE' ? error : '',
      finished: !!(lastLine && lastLine.type === 'PLANNER_RESPONSE' && !lastLine.tool_calls),
      finalText: finalText.slice(0, 400),
    };
    this.cache.set(id, { size: st.size, info });
    return info;
  }

  snapshot() {
    const dir = path.join(this.dir, 'subagents');
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    this.scanMessages();
    const out = [];
    for (const f of files) {
      const reg = readJson(path.join(dir, f));
      if (!reg || !reg.conversationId) continue;
      const t = this.transcript(reg.conversationId) || { steps: 0, startedAt: 0, lastAt: 0, activity: '', context: 0, error: '', finished: false };
      let status = 'running';
      if (/KILLED/.test(reg.state)) status = 'killed';
      else if (/ERROR|FAILED/.test(reg.state) || t.error) status = 'failed';
      else if (this.reported.has(reg.conversationId) || /DONE|COMPLETED|FINISHED/.test(reg.state)) status = 'done';
      else if (t.finished && Date.now() - t.lastAt > 30000) status = 'done';
      out.push({
        id: reg.conversationId,
        role: (reg.subagentDescriptor && reg.subagentDescriptor.role) || '',
        type: (reg.subagentDescriptor && reg.subagentDescriptor.typeName) || '',
        spawnStep: reg.spawnStepIndex,
        status,
        ...t,
      });
    }
    return out.sort((a, b) => (a.spawnStep || 0) - (b.spawnStep || 0) || a.startedAt - b.startedAt);
  }

  tick() {
    let list;
    try {
      list = this.snapshot();
    } catch (e) {
      this.log(`[subagentes] ${e.message}\n`);
      return;
    }
    const key = JSON.stringify(list.map((x) => [x.id, x.status, x.steps, x.activity]));
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.onChange(list);
    }
    const running = list.some((x) => x.status === 'running');
    if (running) this.idleSince = 0;
    else if (!this.idleSince) this.idleSince = Date.now();
    else if (Date.now() - this.idleSince > 60000) this.stop();
  }
}

module.exports = { AgySubagentWatcher, BRAIN };
