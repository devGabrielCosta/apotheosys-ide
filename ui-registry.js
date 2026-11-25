'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const KINDS = new Set(['markdown', 'html', 'list', 'commands']);
const ID_RE = /^[\w.-]{1,64}$/;
const MAX_PANELS = 50;
const MAX_CONTENT = 100000;
const MAX_ITEMS = 200;
const MAX_COMMANDS = 40;
const PANEL_VIEW_TYPE = 'apotheosys.panel';

const ALLOWED_COMMANDS = new Set([
  'workbench.action.quickOpen',
  'workbench.action.showCommands',
  'workbench.action.openSettings',
  'workbench.action.files.save',
  'workbench.action.files.saveAll',
  'workbench.action.toggleSidebarVisibility',
  'workbench.action.togglePanel',
  'workbench.action.terminal.toggleTerminal',
  'workbench.action.findInFiles',
  'workbench.view.explorer',
  'workbench.view.scm',
  'workbench.view.search',
  'workbench.view.extensions',
  'workbench.view.debug',
  'workbench.actions.view.problems',
]);

function defaultFile() {
  return path.join(os.homedir(), '.apotheosys-ide', 'ui-panels.json');
}

function isAllowedCommand(id) {
  const c = String(id || '');
  if (/^apotheosys\.[\w.]+$/.test(c)) return true;
  return ALLOWED_COMMANDS.has(c);
}

function str(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function safeArg(v, depth) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (depth > 3) return null;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => safeArg(x, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    Object.keys(v)
      .slice(0, 20)
      .forEach((k) => {
        if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') out[k] = safeArg(v[k], depth + 1);
      });
    return out;
  }
  return null;
}

function normItem(it) {
  if (typeof it === 'string') {
    const title = it.slice(0, 300);
    return title ? { title, description: '' } : null;
  }
  if (!it || typeof it !== 'object') return null;
  const title = str(it.title || it.label || it.name, 300);
  if (!title) return null;
  return { title, description: str(it.description || it.detail, 600) };
}

function normCommand(c) {
  if (!c || typeof c !== 'object') return null;
  const command = str(c.command, 120);
  const label = str(c.label || c.title, 80);
  if (!command || !label) return null;
  const out = { label, command };
  if (c.args !== undefined) out.args = Array.isArray(c.args) ? c.args.slice(0, 5).map((x) => safeArg(x, 0)) : [safeArg(c.args, 0)];
  return out;
}

function normalizePanel(input, now) {
  if (!input || typeof input !== 'object') return null;
  const id = String(input.id == null ? '' : input.id);
  if (!ID_RE.test(id)) return null;
  const kind = KINDS.has(input.kind) ? input.kind : 'markdown';
  const out = {
    id,
    title: str(input.title, 80).trim() || id,
    kind,
    content: str(input.content, MAX_CONTENT),
    updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : now || Date.now(),
  };
  if (kind === 'list') out.items = (Array.isArray(input.items) ? input.items : []).slice(0, MAX_ITEMS).map(normItem).filter(Boolean);
  if (kind === 'commands') out.commands = (Array.isArray(input.commands) ? input.commands : []).slice(0, MAX_COMMANDS).map(normCommand).filter(Boolean);
  return out;
}

const HTML_TAGS = new Set(['p', 'div', 'span', 'br', 'hr', 'b', 'strong', 'i', 'em', 'u', 's', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'img', 'small', 'sub', 'sup', 'kbd', 'details', 'summary']);
const VOID_TAGS = new Set(['br', 'hr', 'img']);
const DROP_CONTENT = /^(script|style|iframe|object|embed|noscript|template|svg|math|form|textarea|title|head)$/;

function escText(s) {
  return String(s).replace(/&(?!#?\w+;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function cleanAttrs(tag, raw) {
  const out = [];
  const re = /([a-zA-Z_:][\w:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(raw))) {
    const name = m[1].toLowerCase();
    const value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] || '';
    if (name === 'class' && /^[\w\s-]{0,120}$/.test(value)) out.push(`class="${escAttr(value)}"`);
    else if (name === 'title') out.push(`title="${escAttr(value.slice(0, 200))}"`);
    else if (name === 'href' && tag === 'a' && /^(https?:\/\/|mailto:)/i.test(value.trim()) && !/[\u0000-\u001f\u007f]/.test(value)) out.push(`href="${escAttr(value.trim())}"`);
    else if (name === 'src' && tag === 'img' && /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(value.trim())) out.push(`src="${escAttr(value.trim())}"`);
    else if (name === 'alt' && tag === 'img') out.push(`alt="${escAttr(value.slice(0, 200))}"`);
  }
  return out.length ? ' ' + out.join(' ') : '';
}

function sanitizeHtml(html) {
  const src = String(html == null ? '' : html);
  const out = [];
  const stack = [];
  const re = /<!--[\s\S]*?-->|<\/?([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  let last = 0;
  let skipUntil = null;
  let m;
  while ((m = re.exec(src))) {
    const text = src.slice(last, m.index);
    last = re.lastIndex;
    if (!skipUntil && text) out.push(escText(text));
    if (m[0].startsWith('<!--')) continue;
    const closing = m[0][1] === '/';
    const tag = m[1].toLowerCase();
    if (skipUntil) {
      if (closing && tag === skipUntil) skipUntil = null;
      continue;
    }
    if (DROP_CONTENT.test(tag)) {
      if (!closing && !/\/\s*>$/.test(m[0])) skipUntil = tag;
      continue;
    }
    if (!HTML_TAGS.has(tag)) continue;
    if (closing) {
      if (VOID_TAGS.has(tag)) continue;
      const i = stack.lastIndexOf(tag);
      if (i < 0) continue;
      while (stack.length > i) out.push(`</${stack.pop()}>`);
      continue;
    }
    out.push(`<${tag}${cleanAttrs(tag, m[2] || '')}>`);
    if (!VOID_TAGS.has(tag)) stack.push(tag);
  }
  if (!skipUntil) out.push(escText(src.slice(last)));
  while (stack.length) out.push(`</${stack.pop()}>`);
  return out.join('');
}

function toViewModel(panel) {
  const vm = { id: panel.id, title: panel.title, kind: panel.kind, updatedAt: panel.updatedAt };
  if (panel.kind === 'html') vm.html = sanitizeHtml(panel.content);
  else if (panel.kind === 'markdown') vm.content = panel.content;
  else if (panel.kind === 'list') {
    vm.content = panel.content;
    vm.items = panel.items || [];
  } else if (panel.kind === 'commands') {
    vm.content = panel.content;
    vm.commands = (panel.commands || []).map((c) => ({ label: c.label, command: c.command, allowed: isAllowedCommand(c.command) }));
  }
  return vm;
}

class UiRegistry {
  constructor(context, opts) {
    this.context = context || null;
    this.file = (opts && opts.file) || defaultFile();
    this.panels = [];
    this.stamp = '';
    this.listeners = new Set();
    this.watcher = null;
    this.timer = null;
    this.selfWrite = 0;
    this.onDidChange = (listener) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
    this.reload(false);
    if (!(opts && opts.noWatch)) this.watch();
  }

  stampOf() {
    try {
      const st = fs.statSync(this.file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '';
    }
  }

  parse() {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return [];
    }
    const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.panels) ? raw.panels : [];
    const seen = new Set();
    const out = [];
    for (const p of arr) {
      const n = normalizePanel(p);
      if (!n || seen.has(n.id)) continue;
      seen.add(n.id);
      out.push(n);
      if (out.length >= MAX_PANELS) break;
    }
    return out;
  }

  reload(notify) {
    const stamp = this.stampOf();
    if (stamp === this.stamp && this.stamp !== '') return false;
    const next = this.parse();
    const changed = JSON.stringify(next) !== JSON.stringify(this.panels);
    this.panels = next;
    this.stamp = stamp;
    if (changed && notify) this.fire();
    return changed;
  }

  fire() {
    for (const l of [...this.listeners]) {
      try {
        l(this.list());
      } catch {}
    }
  }

  watch() {
    const dir = path.dirname(this.file);
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.watcher = fs.watch(dir, (ev, name) => {
        if (name && name !== path.basename(this.file)) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = null;
          this.reload(true);
        }, 150);
      });
      this.watcher.on('error', () => {});
      if (typeof this.watcher.unref === 'function') this.watcher.unref();
    } catch {
      this.watcher = null;
    }
  }

  list() {
    this.reload(true);
    return this.panels.map((p) => ({ ...p }));
  }

  get(id) {
    return this.list().find((p) => p.id === id) || null;
  }

  persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ panels: this.panels }, null, 2));
    fs.renameSync(tmp, this.file);
    this.stamp = this.stampOf();
  }

  upsertPanel(input) {
    this.reload(false);
    const n = normalizePanel({ ...input, updatedAt: Date.now() });
    if (!n) throw new Error('Painel inválido: informe um id com letras, números, ponto, hífen ou sublinhado.');
    const i = this.panels.findIndex((p) => p.id === n.id);
    if (i >= 0) this.panels[i] = n;
    else {
      if (this.panels.length >= MAX_PANELS) throw new Error(`Limite de ${MAX_PANELS} painéis atingido.`);
      this.panels.push(n);
    }
    this.persist();
    this.fire();
    return { ...n };
  }

  removePanel(id) {
    this.reload(false);
    const i = this.panels.findIndex((p) => p.id === id);
    if (i < 0) return false;
    this.panels.splice(i, 1);
    this.persist();
    this.fire();
    return true;
  }

  openPanel(id) {
    this.reload(false);
    if (!this.get(id)) throw new Error(`Painel não encontrado: ${id}`);
    openPanelTab(this.context, this, id);
    return { opened: true, id };
  }

  dispose() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {}
      this.watcher = null;
    }
    this.listeners.clear();
  }
}

function openPanelTab(context, registry, id) {
  const vscode = require('vscode');
  const { openPanelWebview } = require('./side-views');
  const panel = registry.get(id);
  if (!panel) {
    vscode.window.showWarningMessage('Não encontrei esse painel.');
    return null;
  }
  return openPanelWebview(context, registry, id);
}

module.exports = { UiRegistry, openPanelTab, sanitizeHtml, isAllowedCommand, normalizePanel, toViewModel, defaultFile, PANEL_VIEW_TYPE, ALLOWED_COMMANDS };
