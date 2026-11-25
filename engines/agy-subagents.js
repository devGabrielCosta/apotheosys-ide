'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { StringDecoder } = require('string_decoder');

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

function freshState() {
  return {
    offset: 0,
    tail: '',
    decoder: new StringDecoder('utf8'),
    steps: 0,
    startedAt: 0,
    lastAt: 0,
    activity: '',
    context: 0,
    error: '',
    finished: false,
    sentReport: false,
    finalText: '',
    info: null,
  };
}

function applyEvent(state, o) {
  state.steps++;
  if (!state.startedAt && o.created_at) state.startedAt = Date.parse(o.created_at) || 0;
  if (o.created_at) state.lastAt = Date.parse(o.created_at) || state.lastAt;
  if (o.tool_calls && o.tool_calls.length) {
    state.activity = describe(o.tool_calls[o.tool_calls.length - 1]);
    if (o.tool_calls.some((tc) => tc && tc.name === 'send_message')) state.sentReport = true;
  }
  if (o.type === 'PLANNER_RESPONSE' && (o.input_tokens || o.cache_read_tokens)) {
    state.context = (o.input_tokens || 0) + (o.cache_read_tokens || 0) + (o.output_tokens || 0);
  }
  if (o.type === 'PLANNER_RESPONSE' && !o.tool_calls && typeof o.content === 'string') {
    state.finalText = o.content;
  }
  state.error = o.type === 'ERROR_MESSAGE' ? 'erro' : '';
  state.finished = !!(o.type === 'PLANNER_RESPONSE' && !o.tool_calls);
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
      const m = readJson(path.join(dir, f));
      if (!m) continue;
      this.seenMessages.add(f);
      if (m.sender) this.reported.add(m.sender);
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
    let c = this.cache.get(id);
    if (c && c.offset === st.size) return c.info;
    if (!c || st.size < c.offset) {
      c = freshState();
      this.cache.set(id, c);
    }
    const toRead = st.size - c.offset;
    let chunk = '';
    if (toRead > 0) {
      let fd;
      try {
        fd = fs.openSync(file, 'r');
        const buf = Buffer.allocUnsafe(toRead);
        let pos = 0;
        while (pos < toRead) {
          const n = fs.readSync(fd, buf, pos, toRead - pos, c.offset + pos);
          if (n <= 0) break;
          pos += n;
        }
        c.offset += pos;
        chunk = c.decoder.write(buf.subarray(0, pos));
      } catch {
        return c.info;
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
      }
    }
    const parts = (c.tail + chunk).split('\n');
    c.tail = parts.pop() || '';
    for (const l of parts) {
      const trimmed = l.trim();
      if (!trimmed) continue;
      let o;
      try {
        o = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (o && typeof o === 'object') applyEvent(c, o);
    }
    const trimmedTail = c.tail.trim();
    if (trimmedTail) {
      try {
        const o = JSON.parse(trimmedTail);
        if (o && typeof o === 'object') {
          applyEvent(c, o);
          c.tail = '';
        }
      } catch {}
    }
    c.info = {
      steps: c.steps,
      startedAt: c.startedAt,
      lastAt: c.lastAt,
      activity: c.activity,
      context: c.context,
      error: c.error,
      finished: c.finished,
      sentReport: c.sentReport,
      finalText: c.finalText.slice(0, 400),
    };
    return c.info;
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
      const t = this.transcript(reg.conversationId) || { steps: 0, startedAt: 0, lastAt: 0, activity: '', context: 0, error: '', finished: false, sentReport: false };
      let status = 'running';
      if (/ERROR|FAILED/.test(reg.state) || t.error) status = 'failed';
      else if (this.reported.has(reg.conversationId) || t.sentReport || /DONE|COMPLETED|FINISHED/.test(reg.state)) status = 'done';
      else if (/KILLED/.test(reg.state)) status = t.finished ? 'done' : 'killed';
      else if (t.finished && Date.now() - t.lastAt > 15000) status = 'done';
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
    const key = JSON.stringify(list.map((x) => [x.id, x.status, x.steps, x.activity, x.context, x.error]));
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
