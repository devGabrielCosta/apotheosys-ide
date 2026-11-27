'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson, slugify, projectDir } = require('./knowledge');

const NAME_RE = /^[a-z][a-z0-9-]{1,40}$/;
const MAX_CODE = 64 * 1024;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

class Approvals {
  constructor(globalDir) {
    this.file = path.join(globalDir, 'approvals.json');
  }

  read() {
    const d = readJson(this.file, {});
    return d && typeof d === 'object' ? d : {};
  }

  has(hash) {
    return !!this.read()[hash];
  }

  set(hash, info) {
    const d = this.read();
    d[hash] = { ...(info || {}), at: Date.now() };
    writeJson(this.file, d);
  }

  revoke(hash) {
    const d = this.read();
    if (!d[hash]) return;
    delete d[hash];
    writeJson(this.file, d);
  }
}

class ToolStore {
  constructor(globalDir) {
    this.globalDir = globalDir;
    this.approvals = new Approvals(globalDir);
  }

  base(scope, cwd) {
    return scope === 'project' && cwd ? projectDir(cwd) : this.globalDir;
  }

  manifestFile(scope, cwd) {
    return path.join(this.base(scope, cwd), 'tools.json');
  }

  codeFile(scope, cwd, name) {
    return path.join(this.base(scope, cwd), 'tools', `${name}.mjs`);
  }

  readManifest(scope, cwd) {
    const d = readJson(this.manifestFile(scope, cwd), { tools: [] });
    return (Array.isArray(d.tools) ? d.tools : []).filter((t) => t && NAME_RE.test(t.name));
  }

  list(cwd) {
    const out = [];
    const seen = new Set();
    // uma leitura de approvals.json por listagem, não uma por ferramenta. O hash do código é
    // sempre recalculado do conteúdo atual: é ele que libera a execução, então não vai para cache.
    const approved = this.approvals.read();
    for (const scope of ['project', 'global']) {
      if (scope === 'project' && !cwd) continue;
      for (const t of this.readManifest(scope, cwd)) {
        if (seen.has(t.name)) continue;
        seen.add(t.name);
        const file = this.codeFile(scope, cwd, t.name);
        let code = '';
        try {
          code = fs.readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        const hash = sha(code);
        out.push({ ...t, scope, file, hash, approved: !!approved[hash] });
      }
    }
    return out;
  }

  find(cwd, name) {
    return this.list(cwd).find((t) => t.name === name) || null;
  }

  save(cwd, { name, description, inputSchema, code, scope, author, autoApprove }) {
    const slug = slugify(name, '');
    if (!NAME_RE.test(slug)) throw new Error('nome inválido: use letras minúsculas, números e hífen (2 a 40)');
    const src = String(code || '');
    if (!src.trim()) throw new Error('falta o código da ferramenta');
    if (src.length > MAX_CODE) throw new Error('código grande demais (máximo 64 KB)');
    if (!/export\s+default/.test(src)) throw new Error('o módulo precisa de "export default async function (args, ctx)"');
    const target = scope === 'project' && cwd ? 'project' : 'global';
    const file = this.codeFile(target, cwd, slug);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, src);
    const tools = this.readManifest(target, cwd).filter((t) => t.name !== slug);
    const schema = inputSchema && typeof inputSchema === 'object' ? inputSchema : { type: 'object', properties: {} };
    tools.push({ name: slug, description: String(description || '').replace(/\s+/g, ' ').trim().slice(0, 400), inputSchema: schema, author: author || 'ia', updated: Date.now() });
    writeJson(this.manifestFile(target, cwd), { tools });
    const hash = sha(src);
    if (autoApprove) this.approvals.set(hash, { kind: 'tool', name: slug });
    return { name: slug, scope: target, file, hash, approved: this.approvals.has(hash) };
  }

  approve(cwd, name) {
    const t = this.find(cwd, name);
    if (!t) throw new Error(`ferramenta "${name}" não existe`);
    this.approvals.set(t.hash, { kind: 'tool', name });
    return t;
  }

  remove(cwd, name) {
    for (const scope of ['project', 'global']) {
      if (scope === 'project' && !cwd) continue;
      const tools = this.readManifest(scope, cwd);
      if (!tools.some((t) => t.name === name)) continue;
      writeJson(this.manifestFile(scope, cwd), { tools: tools.filter((t) => t.name !== name) });
      try {
        fs.unlinkSync(this.codeFile(scope, cwd, name));
      } catch {}
      return true;
    }
    return false;
  }
}

function mcpHash(s) {
  return sha(JSON.stringify({ command: s.command, args: s.args || [], env: s.env || {} }));
}

class McpStore {
  constructor(globalDir) {
    this.globalDir = globalDir;
    this.approvals = new Approvals(globalDir);
  }

  file(scope, cwd) {
    return scope === 'project' && cwd ? path.join(projectDir(cwd), 'mcp.json') : path.join(this.globalDir, 'mcp.json');
  }

  read(scope, cwd) {
    const d = readJson(this.file(scope, cwd), { servers: [] });
    return (Array.isArray(d.servers) ? d.servers : []).filter((s) => s && NAME_RE.test(s.name) && typeof s.command === 'string' && s.command);
  }

  list(cwd) {
    const out = [];
    const seen = new Set();
    for (const scope of ['project', 'global']) {
      if (scope === 'project' && !cwd) continue;
      for (const s of this.read(scope, cwd)) {
        if (seen.has(s.name)) continue;
        seen.add(s.name);
        const hash = mcpHash(s);
        out.push({ ...s, args: Array.isArray(s.args) ? s.args.map(String) : [], env: s.env && typeof s.env === 'object' ? s.env : {}, scope, hash, approved: this.approvals.has(hash) && s.enabled !== false });
      }
    }
    return out;
  }

  add(cwd, { name, command, args, env, description, scope, author, autoApprove }) {
    const slug = slugify(name, '');
    if (!NAME_RE.test(slug) || ['apotheosys', 'claude', 'gemini', 'gpt'].includes(slug)) throw new Error('nome inválido ou reservado');
    if (!command || typeof command !== 'string' || /[\r\n\0]/.test(command)) throw new Error('comando inválido');
    const list = Array.isArray(args) ? args.map(String) : [];
    const vars = {};
    Object.entries(env && typeof env === 'object' ? env : {}).forEach(([k, v]) => {
      if (/^[A-Z_][A-Z0-9_]*$/i.test(k)) vars[k] = String(v);
    });
    const target = scope === 'project' && cwd ? 'project' : 'global';
    const servers = this.read(target, cwd).filter((s) => s.name !== slug);
    const entry = { name: slug, command, args: list, env: vars, description: String(description || '').slice(0, 300), author: author || 'ia', enabled: true, updated: Date.now() };
    servers.push(entry);
    writeJson(this.file(target, cwd), { servers });
    const hash = mcpHash(entry);
    if (autoApprove) this.approvals.set(hash, { kind: 'mcp', name: slug });
    return { ...entry, scope: target, hash, approved: this.approvals.has(hash) };
  }

  approve(cwd, name) {
    const s = this.list(cwd).find((x) => x.name === name);
    if (!s) throw new Error(`MCP "${name}" não existe`);
    this.approvals.set(s.hash, { kind: 'mcp', name });
    return s;
  }

  setEnabled(cwd, name, on) {
    for (const scope of ['project', 'global']) {
      const servers = this.read(scope, cwd);
      const s = servers.find((x) => x.name === name);
      if (!s) continue;
      s.enabled = !!on;
      writeJson(this.file(scope, cwd), { servers });
      return true;
    }
    return false;
  }

  remove(cwd, name) {
    for (const scope of ['project', 'global']) {
      if (scope === 'project' && !cwd) continue;
      const servers = this.read(scope, cwd);
      if (!servers.some((s) => s.name === name)) continue;
      writeJson(this.file(scope, cwd), { servers: servers.filter((s) => s.name !== name) });
      return true;
    }
    return false;
  }
}

module.exports = { ToolStore, McpStore, Approvals, sha, mcpHash, NAME_RE };
