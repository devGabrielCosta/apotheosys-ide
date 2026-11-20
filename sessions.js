'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_EVENTS_BYTES = 3 * 1024 * 1024;
const SKIP_UPDATES = /^(available_commands_update|config_option_update|current_mode_update|rate_limits|session_info_update)$/;
const INDEX = 'index.json';

function metaOf(s) {
  return {
    id: s.id,
    title: s.title || '(sem título)',
    cwd: s.cwd,
    updated: s.updated,
    orchestratorName: s.orchestratorName || '',
    turns: (s.events || []).filter((e) => e.type === 'user').length,
  };
}

function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

class SessionStore {
  constructor(dir) {
    this.dir = dir;
    this.index = null;
    fs.mkdirSync(dir, { recursive: true });
  }

  file(id) {
    return path.join(this.dir, `${String(id).replace(/[^\w-]/g, '')}.json`);
  }

  create(meta) {
    const now = Date.now();
    return {
      id: `${new Date(now).toISOString().slice(0, 10)}-${crypto.randomBytes(4).toString('hex')}`,
      title: '',
      created: now,
      updated: now,
      engines: {},
      transcript: [],
      events: [],
      ...meta,
    };
  }

  record(s, ev) {
    if (!s) return;
    if (ev.type === 'update') {
      const u = ev.update || {};
      if (SKIP_UPDATES.test(u.sessionUpdate || '')) return;
      if (u.sessionUpdate === 'usage_update' || u.sessionUpdate === 'subagents_status') {
        const i = s.events.findIndex((e) => e.type === 'update' && e.update.sessionUpdate === u.sessionUpdate);
        if (i >= 0) s.events.splice(i, 1);
      }
      const last = s.events[s.events.length - 1];
      if (
        last &&
        last.type === 'update' &&
        /^agent_(message|thought)_chunk$/.test(u.sessionUpdate) &&
        last.update.sessionUpdate === u.sessionUpdate &&
        last.update.content &&
        u.content &&
        last.update.content.type === 'text' &&
        u.content.type === 'text'
      ) {
        last.update = { ...last.update, content: { type: 'text', text: last.update.content.text + u.content.text } };
        return;
      }
      s.events.push({ type: 'update', update: u });
    } else s.events.push(ev);
    s.updated = Date.now();
  }

  shrink(s) {
    let json = JSON.stringify(s);
    if (json.length <= MAX_EVENTS_BYTES) return json;
    s.events = s.events.filter((e) => !(e.type === 'update' && e.update.sessionUpdate === 'agent_thought_chunk'));
    s.events.forEach((e) => {
      if (e.type === 'update' && e.update.rawOutput) e.update = { ...e.update, rawOutput: { output: String(e.update.rawOutput.output || '').slice(0, 2000) } };
      if (e.type === 'update' && Array.isArray(e.update.content)) e.update = { ...e.update, content: undefined };
    });
    json = JSON.stringify(s);
    while (json.length > MAX_EVENTS_BYTES) {
      const i = s.events.findIndex((e) => e.type === 'update' && !/^agent_message_chunk$/.test(e.update.sessionUpdate));
      const j = i >= 0 ? i : s.events.findIndex((e) => e.type === 'update');
      if (j < 0) break;
      s.events.splice(j, Math.max(1, Math.ceil(s.events.length / 20)));
      json = JSON.stringify(s);
    }
    if (json.length > MAX_EVENTS_BYTES && Array.isArray(s.transcript)) {
      s.transcript = s.transcript.slice(-20);
      json = JSON.stringify(s);
    }
    return json;
  }

  save(s) {
    if (!s || !s.events.some((e) => e.type === 'user')) return;
    atomicWrite(this.file(s.id), this.shrink(s));
    const idx = this.loadIndex();
    idx[s.id] = metaOf(s);
    this.writeIndex();
  }

  load(id) {
    try {
      return JSON.parse(fs.readFileSync(this.file(id), 'utf8'));
    } catch {
      return null;
    }
  }

  remove(id) {
    try {
      fs.unlinkSync(this.file(id));
    } catch {}
    const idx = this.loadIndex();
    if (idx[id]) {
      delete idx[id];
      this.writeIndex();
    }
  }

  sessionFiles() {
    try {
      return fs.readdirSync(this.dir).filter((n) => n.endsWith('.json') && n !== INDEX);
    } catch {
      return [];
    }
  }

  loadIndex() {
    if (this.index) return this.index;
    let idx = null;
    try {
      idx = JSON.parse(fs.readFileSync(path.join(this.dir, INDEX), 'utf8'));
    } catch {
      idx = null;
    }
    const files = this.sessionFiles();
    const ids = new Set(files.map((n) => n.slice(0, -5)));
    if (!idx || typeof idx !== 'object' || Object.keys(idx).length !== ids.size || ![...ids].every((id) => idx[id])) {
      idx = {};
      for (const n of files) {
        try {
          const s = JSON.parse(fs.readFileSync(path.join(this.dir, n), 'utf8'));
          if (s && s.id) idx[s.id] = metaOf(s);
        } catch {}
      }
      this.index = idx;
      this.writeIndex();
    }
    this.index = idx;
    return idx;
  }

  writeIndex() {
    try {
      atomicWrite(path.join(this.dir, INDEX), JSON.stringify(this.index || {}));
    } catch {}
  }

  list() {
    return Object.values(this.loadIndex()).sort((a, b) => b.updated - a.updated);
  }
}

module.exports = { SessionStore, metaOf };
