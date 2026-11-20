'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const newId = (p) => `${p}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

const projectDir = (cwd) => path.join(cwd, '.apotheosys');

const STOP = new Set(
  'a o e de da do das dos em no na nos nas um uma uns umas para pra por com sem que se ser ter mais menos muito como quando onde qual quais isso esse essa este esta aqui ali sobre entre ate até ja já nao não sim tambem também the and for with from this that what when where have has into are was were you your our their its it is of to in on at by or an be as'
    .split(' ')
);

function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

function tokens(s) {
  return normalize(s)
    .split(/[^a-z0-9#+.-]+/)
    .map((t) => t.replace(/^[.-]+|[.-]+$/g, ''))
    .filter((t) => t.length >= 3 && !STOP.has(t));
}

function normTag(t) {
  return normalize(t)
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9#+.-]/g, '')
    .slice(0, 40);
}

class RulesStore {
  constructor(globalDir) {
    this.globalFile = path.join(globalDir, 'rules.json');
  }

  file(scope, cwd) {
    return scope === 'project' ? path.join(projectDir(cwd), 'rules.json') : this.globalFile;
  }

  read(scope, cwd) {
    return (readJson(this.file(scope, cwd), { rules: [] }).rules || []).map((r) => ({ ...r, scope }));
  }

  write(scope, cwd, rules) {
    writeJson(this.file(scope, cwd), { rules: rules.map(({ scope: _s, ...r }) => r) });
  }

  list(cwd) {
    return [...this.read('project', cwd), ...this.read('global', cwd)];
  }

  active(cwd) {
    return this.list(cwd).filter((r) => r.enabled !== false);
  }

  add(cwd, { text, scope, original, category }) {
    const rules = this.read(scope, cwd);
    const rule = { id: newId('r'), text, original: original || text, category: category || 'Outros', enabled: true, created: Date.now() };
    rules.push(rule);
    this.write(scope, cwd, rules);
    return { ...rule, scope };
  }

  find(cwd, id) {
    return this.list(cwd).find((r) => r.id === id) || null;
  }

  move(cwd, id, dir) {
    for (const scope of ['project', 'global']) {
      const rules = this.read(scope, cwd);
      const i = rules.findIndex((r) => r.id === id);
      if (i < 0) continue;
      const j = i + dir;
      if (j < 0 || j >= rules.length) return false;
      [rules[i], rules[j]] = [rules[j], rules[i]];
      this.write(scope, cwd, rules);
      return true;
    }
    return false;
  }

  replaceAll(cwd, scope, rules) {
    this.write(scope, cwd, rules);
  }

  update(cwd, id, patch) {
    for (const scope of ['project', 'global']) {
      const rules = this.read(scope, cwd);
      const i = rules.findIndex((r) => r.id === id);
      if (i < 0) continue;
      const rule = { ...rules[i], ...patch };
      if (patch.scope && patch.scope !== scope) {
        rules.splice(i, 1);
        this.write(scope, cwd, rules);
        const dest = this.read(patch.scope, cwd);
        dest.push(rule);
        this.write(patch.scope, cwd, dest);
      } else {
        rules[i] = rule;
        this.write(scope, cwd, rules);
      }
      return rule;
    }
    return null;
  }

  remove(cwd, id) {
    for (const scope of ['project', 'global']) {
      const rules = this.read(scope, cwd);
      const left = rules.filter((r) => r.id !== id);
      if (left.length !== rules.length) {
        this.write(scope, cwd, left);
        return true;
      }
    }
    return false;
  }
}

class MemoryStore {
  constructor(globalDir) {
    this.globalFile = path.join(globalDir, 'memory.json');
  }

  file(scope, cwd) {
    return scope === 'project' ? path.join(projectDir(cwd), 'memory.json') : this.globalFile;
  }

  read(scope, cwd) {
    return (readJson(this.file(scope, cwd), { memories: [] }).memories || []).map((m) => ({ ...m, scope }));
  }

  write(scope, cwd, items) {
    const topics = {};
    items.forEach((m) => (m.tags || []).forEach((t) => (topics[t] = (topics[t] || 0) + 1)));
    writeJson(this.file(scope, cwd), { topics, memories: items.map(({ scope: _s, ...m }) => m) });
  }

  all(cwd) {
    return [...this.read('project', cwd), ...this.read('global', cwd)];
  }

  topics(cwd) {
    const t = {};
    this.all(cwd).forEach((m) => (m.tags || []).forEach((x) => (t[x] = (t[x] || 0) + 1)));
    return Object.entries(t)
      .sort((a, b) => b[1] - a[1])
      .map(([tag, count]) => ({ tag, count }));
  }

  save(cwd, { text, tags, context, scope, source }) {
    scope = scope === 'project' ? 'project' : 'global';
    const items = this.read(scope, cwd);
    const clean = String(text || '').trim();
    if (!clean) throw new Error('memória vazia');
    const tagList = [...new Set((tags || []).map(normTag).filter(Boolean))].slice(0, 12);
    const tk = new Set(tokens(clean));
    const twin = items.find((m) => {
      const o = new Set(tokens(m.text));
      if (!o.size || !tk.size) return normalize(m.text) === normalize(clean);
      let inter = 0;
      tk.forEach((x) => o.has(x) && inter++);
      return inter / (tk.size + o.size - inter) >= 0.8;
    });
    if (twin) {
      twin.text = clean;
      twin.tags = [...new Set([...(twin.tags || []), ...tagList])];
      if (context) twin.context = context;
      twin.updated = Date.now();
      this.write(scope, cwd, items);
      return { ...twin, scope, merged: true };
    }
    const m = { id: newId('m'), text: clean, tags: tagList, context: String(context || '').trim(), created: Date.now(), updated: Date.now(), hits: 0, source: source || 'ia' };
    items.push(m);
    this.write(scope, cwd, items);
    return { ...m, scope };
  }

  remove(cwd, id) {
    for (const scope of ['project', 'global']) {
      const items = this.read(scope, cwd);
      const left = items.filter((m) => m.id !== id);
      if (left.length !== items.length) {
        this.write(scope, cwd, left);
        return true;
      }
    }
    return false;
  }

  search(cwd, { query, tags, limit, minScore, touch }) {
    const q = tokens(query);
    const wantTags = (tags || []).map(normTag).filter(Boolean);
    const now = Date.now();
    const scored = this.all(cwd)
      .map((m) => {
        const mt = (m.tags || []).map(normTag);
        const tagWords = new Set(mt.flatMap((t) => t.split('-')));
        const ctx = new Set(tokens(m.context));
        const body = new Set(tokens(m.text));
        let s = 0;
        wantTags.forEach((t) => mt.includes(t) && (s += 4));
        q.forEach((w) => {
          if (mt.includes(w) || tagWords.has(w)) s += 3;
          else if (ctx.has(w)) s += 1.5;
          else if (body.has(w)) s += 1;
          else if ([...tagWords].some((t) => t.length > 4 && (t.startsWith(w) || w.startsWith(t)))) s += 1.5;
        });
        if (s > 0 && m.scope === 'project') s += 0.5;
        if (s > 0) s += Math.max(0, 0.5 - (now - (m.updated || m.created)) / (90 * 86400000));
        return { m, s };
      })
      .filter((x) => x.s >= (minScore == null ? 1 : minScore))
      .sort((a, b) => b.s - a.s)
      .slice(0, limit || 5)
      .map((x) => ({ ...x.m, score: Math.round(x.s * 10) / 10 }));
    if (touch && scored.length) {
      for (const scope of ['project', 'global']) {
        const ids = new Set(scored.filter((x) => x.scope === scope).map((x) => x.id));
        if (!ids.size) continue;
        const items = this.read(scope, cwd);
        items.forEach((m) => ids.has(m.id) && (m.hits = (m.hits || 0) + 1));
        this.write(scope, cwd, items);
      }
    }
    return scored;
  }
}

function parseFrontmatter(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  m[1].split(/\r?\n/).forEach((line) => {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
  });
  return { meta, body: m[2] };
}

class SkillsStore {
  dirs(cwd) {
    return [
      { scope: 'project', dir: path.join(cwd, '.claude', 'skills') },
      { scope: 'global', dir: path.join(os.homedir(), '.claude', 'skills') },
    ];
  }

  list(cwd, disabled) {
    const off = new Set(disabled || []);
    const out = [];
    const seen = new Set();
    for (const { scope, dir } of this.dirs(cwd)) {
      let names = [];
      try {
        names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch {
        continue;
      }
      for (const n of names) {
        const file = path.join(dir, n, 'SKILL.md');
        let text;
        try {
          text = fs.readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        const { meta } = parseFrontmatter(text);
        const name = meta.name || n;
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({ name, description: meta.description || '', scope, file, ours: meta['created-by'] === 'apotheosys', enabled: !off.has(name) });
      }
    }
    return out;
  }

  load(cwd, name) {
    const s = this.list(cwd).find((x) => x.name === name);
    if (!s) return null;
    return fs.readFileSync(s.file, 'utf8');
  }

  create(cwd, { name, description, body, scope }) {
    const slug = normTag(name).replace(/[^a-z0-9-]/g, '') || 'skill';
    const base = this.dirs(cwd).find((d) => d.scope === (scope === 'project' ? 'project' : 'global')).dir;
    const dir = path.join(base, slug);
    if (fs.existsSync(dir)) throw new Error(`já existe uma skill "${slug}"`);
    fs.mkdirSync(dir, { recursive: true });
    const desc = String(description || '').replace(/\r?\n/g, ' ').trim();
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: ${desc}\ncreated-by: apotheosys\n---\n\n${String(body || '').trim()}\n`);
    return slug;
  }

  remove(cwd, name) {
    const s = this.list(cwd).find((x) => x.name === name);
    if (!s || !s.ours) throw new Error('só dá para apagar skills criadas pelo Apotheosys; as outras você pode desligar');
    fs.rmSync(path.dirname(s.file), { recursive: true, force: true });
  }
}

class AgentsStore {
  list(cwd) {
    const out = [];
    const seen = new Set();
    for (const [scope, dir] of [
      ['project', path.join(cwd, '.claude', 'agents')],
      ['global', path.join(os.homedir(), '.claude', 'agents')],
    ]) {
      let files = [];
      try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
      } catch {
        continue;
      }
      for (const f of files) {
        try {
          const { meta } = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'));
          const name = meta.name || f.replace(/\.md$/, '');
          if (seen.has(name)) continue;
          seen.add(name);
          out.push({ name, description: meta.description || '', scope });
        } catch {
          continue;
        }
      }
    }
    return out;
  }
}

module.exports = { RulesStore, MemoryStore, SkillsStore, AgentsStore, tokens, normTag, parseFrontmatter };
