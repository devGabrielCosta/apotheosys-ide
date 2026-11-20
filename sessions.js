'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_EVENTS_BYTES = 3 * 1024 * 1024;
const SKIP_UPDATES = /^(available_commands_update|config_option_update|current_mode_update|rate_limits|session_info_update)$/;

class SessionStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  file(id) {
    return path.join(this.dir, `${id.replace(/[^\w-]/g, '')}.json`);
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

  save(s) {
    if (!s || !s.events.some((e) => e.type === 'user')) return;
    let json = JSON.stringify(s);
    if (json.length > MAX_EVENTS_BYTES) {
      s.events = s.events.filter((e) => !(e.type === 'update' && e.update.sessionUpdate === 'agent_thought_chunk'));
      s.events.forEach((e) => {
        if (e.type === 'update' && e.update.rawOutput) e.update = { ...e.update, rawOutput: { output: String(e.update.rawOutput.output || '').slice(0, 2000) } };
      });
      json = JSON.stringify(s);
    }
    const tmp = this.file(s.id) + '.tmp';
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, this.file(s.id));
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
    } catch {
    }
  }

  list() {
    let names = [];
    try {
      names = fs.readdirSync(this.dir).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    const out = [];
    for (const n of names) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(this.dir, n), 'utf8'));
        const turns = s.events.filter((e) => e.type === 'user').length;
        out.push({ id: s.id, title: s.title || '(sem título)', cwd: s.cwd, updated: s.updated, orchestratorName: s.orchestratorName || '', turns });
      } catch {
      }
    }
    return out.sort((a, b) => b.updated - a.updated);
  }
}

module.exports = { SessionStore };
