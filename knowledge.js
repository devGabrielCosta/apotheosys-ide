'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const newId = (p) => `${p}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;

const jsonCache = new Map();

function readJson(file, fallback) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    jsonCache.delete(file);
    return fallback;
  }
  const c = jsonCache.get(file);
  if (c && c.mtime === st.mtimeMs && c.size === st.size) return JSON.parse(c.text);
  try {
    const text = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(text);
    jsonCache.set(file, { mtime: st.mtimeMs, size: st.size, text });
    return data;
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(data, null, 2);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  try {
    const st = fs.statSync(file);
    jsonCache.set(file, { mtime: st.mtimeMs, size: st.size, text });
  } catch {
    jsonCache.delete(file);
  }
}

const projectDir = (cwd) => path.join(cwd, '.apotheosys');

const STOP = new Set(
  'a o e de da do das dos em no na nos nas um uma uns umas para pra por com sem que se ser ter mais menos muito como quando onde qual quais isso esse essa este esta aqui ali sobre entre ate até ja já nao não sim tambem também me te lhe os as ao aos eu tu ele ela eles elas meu minha seu sua the and for with from this that what when where have has into are was were you your our their its it is of to in on at by or an be as do if so we he me my no up'
    .split(' ')
);

const SYNONYMS = [
  ['js', 'javascript'],
  ['ts', 'typescript'],
  ['db', 'banco', 'database', 'bd', 'dados'],
  ['ui', 'interface', 'tela', 'layout'],
  ['ux', 'usabilidade', 'experiencia'],
  ['ia', 'ai', 'llm', 'modelo'],
  ['pr', 'pull-request', 'merge-request'],
  ['css', 'estilo', 'estilos', 'style'],
  ['api', 'endpoint', 'rota', 'route'],
  ['teste', 'testes', 'test', 'tests', 'spec'],
  ['commit', 'commits', 'git'],
  ['deploy', 'publicar', 'producao', 'prod'],
  ['bug', 'erro', 'falha', 'error'],
  ['doc', 'docs', 'documentacao', 'readme'],
  ['config', 'configuracao', 'settings', 'env'],
];
const SYN = new Map();
SYNONYMS.forEach((group) => group.forEach((w) => SYN.set(w, group)));

const MEMORY_TYPES = ['preferencia', 'arquitetura', 'armadilha', 'comando', 'fato'];

function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function tokens(s) {
  return normalize(s)
    .split(/[^a-z0-9#+.-]+/)
    .map((t) => t.replace(/^[.-]+|[.-]+$/g, ''))
    .filter((t) => t.length >= 2 && !STOP.has(t));
}

function expand(words) {
  const out = new Set();
  words.forEach((w) => {
    out.add(w);
    (SYN.get(w) || []).forEach((x) => out.add(x));
  });
  return [...out];
}

function normTag(t) {
  return normalize(t)
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9#+.-]/g, '')
    .slice(0, 40);
}

function docTokens(m) {
  const tags = (m.tags || []).map(normTag);
  return [...tokens(m.text), ...tokens(m.context), ...tags, ...tags.flatMap((t) => t.split('-')).filter((t) => t.length >= 2)];
}

function bm25(docs, query, k1 = 1.4, b = 0.75) {
  const N = docs.length;
  if (!N || !query.length) return docs.map(() => 0);
  const lens = docs.map((d) => d.length);
  const avg = lens.reduce((a, x) => a + x, 0) / N || 1;
  const df = new Map();
  docs.forEach((d) => new Set(d).forEach((t) => df.set(t, (df.get(t) || 0) + 1)));
  return docs.map((d, i) => {
    const tf = new Map();
    d.forEach((t) => tf.set(t, (tf.get(t) || 0) + 1));
    let s = 0;
    query.forEach((q) => {
      const f = tf.get(q);
      if (!f) return;
      const idf = Math.log(1 + (N - df.get(q) + 0.5) / (df.get(q) + 0.5));
      s += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * lens[i]) / avg));
    });
    return s;
  });
}

class RulesStore {
  constructor(globalDir) {
    this.globalFile = path.join(globalDir, 'rules.json');
  }

  file(scope, cwd) {
    return scope === 'project' ? path.join(projectDir(cwd), 'rules.json') : this.globalFile;
  }

  read(scope, cwd) {
    if (scope === 'project' && !cwd) return [];
    const data = readJson(this.file(scope, cwd), { rules: [] });
    return (Array.isArray(data.rules) ? data.rules : []).filter((r) => r && typeof r.text === 'string').map((r) => ({ ...r, scope }));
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

  add(cwd, { text, scope, original, category, source }) {
    scope = scope === 'project' ? 'project' : 'global';
    const clean = String(text || '').trim();
    if (!clean) throw new Error('regra vazia');
    const rules = this.read(scope, cwd);
    const dup = rules.find((r) => normalize(r.text) === normalize(clean));
    if (dup) return { ...dup, scope, duplicate: true };
    const rule = { id: newId('r'), text: clean, original: original || clean, category: category || 'Outros', enabled: true, created: Date.now(), source: source || 'usuario' };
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
      const clean = { ...patch };
      if (clean.scope && clean.scope !== 'project' && clean.scope !== 'global') delete clean.scope;
      const rule = { ...rules[i], ...clean };
      if (clean.scope && clean.scope !== scope) {
        rules.splice(i, 1);
        this.write(scope, cwd, rules);
        const dest = this.read(clean.scope, cwd);
        dest.push(rule);
        this.write(clean.scope, cwd, dest);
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
    this.globalDir = globalDir;
    this.globalFile = path.join(globalDir, 'memory.json');
    this.hitsFile = path.join(globalDir, 'memory-hits.json');
    this.hits = null;
    this.hitsTimer = null;
  }

  file(scope, cwd) {
    return scope === 'project' ? path.join(projectDir(cwd), 'memory.json') : this.globalFile;
  }

  read(scope, cwd) {
    if (scope === 'project' && !cwd) return [];
    const data = readJson(this.file(scope, cwd), { memories: [] });
    const hits = this.loadHits();
    return (Array.isArray(data.memories) ? data.memories : [])
      .filter((m) => m && typeof m.text === 'string')
      .map((m) => ({ ...m, hits: (m.hits || 0) + ((hits[m.id] && hits[m.id].n) || 0), lastUsed: (hits[m.id] && hits[m.id].at) || m.lastUsed, scope }));
  }

  write(scope, cwd, items) {
    const topics = {};
    items.forEach((m) => (m.tags || []).forEach((t) => (topics[t] = (topics[t] || 0) + 1)));
    writeJson(this.file(scope, cwd), { topics, memories: items.map(({ scope: _s, hits: _h, lastUsed: _l, score: _sc, ...m }) => m) });
  }

  loadHits() {
    if (this.hits) return this.hits;
    this.hits = readJson(this.hitsFile, {}) || {};
    return this.hits;
  }

  touch(ids) {
    const h = this.loadHits();
    const now = Date.now();
    ids.forEach((id) => {
      const cur = h[id] || { n: 0, at: 0 };
      h[id] = { n: cur.n + 1, at: now };
    });
    if (this.hitsTimer) return;
    this.hitsTimer = setTimeout(() => this.flushHits(), 1500);
    if (this.hitsTimer.unref) this.hitsTimer.unref();
  }

  flushHits() {
    clearTimeout(this.hitsTimer);
    this.hitsTimer = null;
    if (!this.hits) return;
    try {
      const disk = readJson(this.hitsFile, {}) || {};
      Object.entries(this.hits).forEach(([id, v]) => {
        const d = disk[id];
        disk[id] = d && d.at > v.at ? d : v;
      });
      writeJson(this.hitsFile, disk);
      this.hits = disk;
    } catch {}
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

  save(cwd, { text, tags, context, scope, source, type, confidence }) {
    scope = scope === 'project' && cwd ? 'project' : 'global';
    const items = this.read(scope, cwd);
    const clean = String(text || '').trim();
    if (!clean) throw new Error('memória vazia');
    const tagList = [...new Set((Array.isArray(tags) ? tags : []).map(normTag).filter(Boolean))].slice(0, 12);
    const kind = MEMORY_TYPES.includes(type) ? type : undefined;
    const conf = Number.isFinite(Number(confidence)) ? Math.max(0, Math.min(1, Number(confidence))) : undefined;
    const tk = new Set(tokens(clean));
    const twin = items.find((m) => {
      const o = new Set(tokens(m.text));
      if (!o.size || !tk.size) return normalize(m.text) === normalize(clean);
      let inter = 0;
      tk.forEach((x) => o.has(x) && inter++);
      return inter / (tk.size + o.size - inter) >= 0.8;
    });
    const now = Date.now();
    if (twin) {
      twin.text = clean;
      twin.tags = [...new Set([...(twin.tags || []), ...tagList])];
      if (context) twin.context = context;
      if (kind) twin.type = kind;
      if (conf !== undefined) twin.confidence = conf;
      twin.updated = now;
      twin.confirmed = now;
      this.write(scope, cwd, items);
      return { ...twin, scope, merged: true };
    }
    const m = { id: newId('m'), text: clean, tags: tagList, context: String(context || '').trim(), created: now, updated: now, confirmed: now, source: source || 'ia' };
    if (kind) m.type = kind;
    if (conf !== undefined) m.confidence = conf;
    items.push(m);
    this.write(scope, cwd, items);
    return { ...m, scope };
  }

  confirm(cwd, id) {
    for (const scope of ['project', 'global']) {
      const items = this.read(scope, cwd);
      const m = items.find((x) => x.id === id);
      if (!m) continue;
      m.confirmed = Date.now();
      this.write(scope, cwd, items);
      return true;
    }
    return false;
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

  search(cwd, { query, tags, limit, minScore, touch, types }) {
    const all = this.all(cwd).filter((m) => !types || !types.length || types.includes(m.type));
    if (!all.length) return [];
    const q = expand(tokens(query));
    const wantTags = (tags || []).map(normTag).filter(Boolean);
    const docs = all.map(docTokens);
    const base = bm25(docs, q);
    const now = Date.now();
    const scored = all
      .map((m, i) => {
        const mt = (m.tags || []).map(normTag);
        let s = base[i];
        wantTags.forEach((t) => mt.includes(t) && (s += 3));
        q.forEach((w) => mt.includes(w) && (s += 1.5));
        if (s <= 0) return { m, s: 0 };
        if (m.scope === 'project') s += 0.4;
        const age = (now - (m.confirmed || m.updated || m.created)) / 86400000;
        s += Math.max(0, 0.5 - age / 180);
        if (m.confidence !== undefined) s *= 0.6 + 0.4 * m.confidence;
        if (age > 365 && !(m.hits > 0)) s *= 0.7;
        return { m, s };
      })
      .filter((x) => x.s > 0 && x.s >= (minScore == null ? 1 : minScore))
      .sort((a, b) => b.s - a.s)
      .slice(0, limit || 5)
      .map((x) => ({ ...x.m, score: Math.round(x.s * 10) / 10 }));
    if (touch && scored.length) this.touch(scored.map((x) => x.id));
    return scored;
  }
}

function unquote(v) {
  const s = String(v).trim();
  if (/^"(.*)"$/.test(s)) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (/^'(.*)'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

function parseFrontmatter(text) {
  const m = String(text).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([\w-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2];
    if (/^[|>][+-]?\s*$/.test(val)) {
      const folded = val.startsWith('>');
      const block = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) block.push(lines[++i].replace(/^\s{1,4}/, ''));
      while (block.length && !block[block.length - 1].trim()) block.pop();
      meta[key] = folded ? block.join(' ').replace(/\s+/g, ' ').trim() : block.join('\n');
      continue;
    }
    if (val === '' && i + 1 < lines.length && /^\s+-\s/.test(lines[i + 1])) {
      const arr = [];
      while (i + 1 < lines.length && /^\s+-\s/.test(lines[i + 1])) arr.push(unquote(lines[++i].replace(/^\s+-\s/, '')));
      meta[key] = arr;
      continue;
    }
    if (!/^["']/.test(val.trim())) {
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !/^\s+-\s/.test(lines[i + 1])) val += ' ' + lines[++i].trim();
    }
    meta[key] = unquote(val);
  }
  return { meta, body: m[2] };
}

function yamlString(s) {
  return JSON.stringify(String(s || '').replace(/\r?\n/g, ' ').trim());
}

function slugify(name, fallback) {
  return normTag(name).replace(/[^a-z0-9-]/g, '').replace(/^-+|-+$/g, '') || fallback;
}

class SkillsStore {
  dirs(cwd) {
    const out = [];
    if (cwd) out.push({ scope: 'project', dir: path.join(cwd, '.claude', 'skills') });
    out.push({ scope: 'global', dir: path.join(os.homedir(), '.claude', 'skills') });
    return out;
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
        const name = typeof meta.name === 'string' && meta.name ? meta.name : n;
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({ name, description: typeof meta.description === 'string' ? meta.description : '', scope, file, ours: meta['created-by'] === 'apotheosys', enabled: !off.has(name) });
      }
    }
    return out;
  }

  load(cwd, name) {
    const s = this.list(cwd).find((x) => x.name === name);
    if (!s) return null;
    return fs.readFileSync(s.file, 'utf8');
  }

  render({ slug, description, body, author }) {
    return `---\nname: ${slug}\ndescription: ${yamlString(description)}\ncreated-by: apotheosys\nauthor: ${author || 'usuario'}\nupdated: ${new Date().toISOString()}\n---\n\n${String(body || '').trim()}\n`;
  }

  create(cwd, { name, description, body, scope, author, overwrite }) {
    const slug = slugify(name, 'skill');
    const target = scope === 'project' && cwd ? 'project' : 'global';
    const base = this.dirs(cwd).find((d) => d.scope === target).dir;
    const dir = path.join(base, slug);
    const file = path.join(dir, 'SKILL.md');
    if (fs.existsSync(file)) {
      const cur = parseFrontmatter(fs.readFileSync(file, 'utf8')).meta;
      if (!overwrite) throw new Error(`já existe uma skill "${slug}"`);
      if (cur['created-by'] !== 'apotheosys') throw new Error(`a skill "${slug}" não foi criada pelo Apotheosys; não posso reescrever`);
    }
    if (!String(body || '').trim()) throw new Error('a skill precisa de instruções');
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, this.render({ slug, description, body, author }));
    fs.renameSync(tmp, file);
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
    const dirs = [];
    if (cwd) dirs.push(['project', path.join(cwd, '.claude', 'agents')]);
    dirs.push(['global', path.join(os.homedir(), '.claude', 'agents')]);
    for (const [scope, dir] of dirs) {
      let files = [];
      try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
      } catch {
        continue;
      }
      for (const f of files) {
        try {
          const { meta } = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'));
          const name = typeof meta.name === 'string' && meta.name ? meta.name : f.replace(/\.md$/, '');
          if (seen.has(name)) continue;
          seen.add(name);
          out.push({ name, description: typeof meta.description === 'string' ? meta.description : '', scope });
        } catch {
          continue;
        }
      }
    }
    return out;
  }
}

module.exports = { RulesStore, MemoryStore, SkillsStore, AgentsStore, tokens, normTag, normalize, parseFrontmatter, readJson, writeJson, slugify, yamlString, bm25, expand, MEMORY_TYPES, projectDir };
