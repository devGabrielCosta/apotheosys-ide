'use strict';
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const vscode = require('vscode');
const { runSecure, truncateMiddle } = require('./lib/secure-exec');
const { buildRules, redactWithRules } = require('./lib/redact');
const { validateName } = require('./vault');

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const HIGHLIGHT_MS = 4000;
const DIFF_SCHEME = 'apotheosys-diff';
const DEFAULT_RUN_TIMEOUT_MS = 30000;
const MAX_OUTPUT_CHARS = 200000;
// o que volta para a IA: começo e fim, 30 mil no máximo (a captura guarda até 200 mil)
const OUTPUT_TO_AI_CHARS = 30000;
// ide_editor_read sem intervalo: só as primeiras linhas (arquivo grande inteiro custava ~60 mil tokens)
const EDITOR_READ_DEFAULT_LINES = 200;

const READ_ONLY_ACTIONS = new Set([
  'ide_state',
  'ide_editor_read',
  'ide_diagnostics',
  'ide_symbols',
  'ide_terminal_list',
  'ide_config_get',
]);

function normPath(p) {
  return String(p || '').replace(/^\/(?=[a-zA-Z]:)/, '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
}

function severityName(sev) {
  if (sev === vscode.DiagnosticSeverity.Error) return 'error';
  if (sev === vscode.DiagnosticSeverity.Warning) return 'warning';
  if (sev === vscode.DiagnosticSeverity.Information) return 'info';
  if (sev === vscode.DiagnosticSeverity.Hint) return 'hint';
  return 'unknown';
}

function symbolKindName(kind) {
  const names = vscode.SymbolKind;
  if (names && typeof names[kind] === 'string') return names[kind];
  return String(kind);
}

function parseViewColumn(value) {
  if (typeof value === 'number') {
    if (value === 1) return vscode.ViewColumn.One;
    if (value === 2) return vscode.ViewColumn.Two;
    if (value === 3) return vscode.ViewColumn.Three;
  }
  const key = String(value || 'active').toLowerCase();
  if (key === 'beside') return vscode.ViewColumn.Beside;
  if (key === 'one' || key === '1') return vscode.ViewColumn.One;
  if (key === 'two' || key === '2') return vscode.ViewColumn.Two;
  if (key === 'three' || key === '3') return vscode.ViewColumn.Three;
  return vscode.ViewColumn.Active;
}

function safeSerialize(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function flattenDocumentSymbols(items, containerName, out) {
  if (!Array.isArray(items)) return;
  for (const sym of items) {
    if (out.length >= 200) break;
    if (sym && sym.range) {
      out.push({
        name: sym.name,
        detail: sym.detail || '',
        kind: symbolKindName(sym.kind),
        line: sym.range.start.line + 1,
        endLine: sym.range.end.line + 1,
        containerName: containerName || '',
      });
      if (Array.isArray(sym.children) && sym.children.length) {
        flattenDocumentSymbols(sym.children, sym.name, out);
      }
    } else if (sym && sym.location && sym.location.range) {
      out.push({
        name: sym.name,
        detail: '',
        kind: symbolKindName(sym.kind),
        line: sym.location.range.start.line + 1,
        endLine: sym.location.range.end.line + 1,
        containerName: sym.containerName || containerName || '',
      });
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      if (rejected) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejected = true;
        const err = new Error('Corpo da requisição excedeu o limite de 2 MB.');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('JSON inválido no corpo da requisição.');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (!rejected) {
        rejected = true;
        reject(err);
      }
    });
  });
}

function waitShellIntegration(term, ms) {
  if (term.shellIntegration || typeof vscode.window.onDidChangeTerminalShellIntegration !== 'function') return Promise.resolve();
  return new Promise((resolve) => {
    let sub = null;
    const timer = setTimeout(() => {
      if (sub) sub.dispose();
      resolve();
    }, ms);
    sub = vscode.window.onDidChangeTerminalShellIntegration((ev) => {
      if (ev.terminal !== term) return;
      clearTimeout(timer);
      sub.dispose();
      resolve();
    });
  });
}

class IdeBridge {
  constructor(opts) {
    const cfg = opts || {};
    this.getAccessLevel = typeof cfg.getAccessLevel === 'function' ? cfg.getAccessLevel : () => 'auto';
    this.getCwd =
      typeof cfg.getCwd === 'function'
        ? cfg.getCwd
        : () => {
            const folders = vscode.workspace.workspaceFolders;
            return folders && folders.length ? folders[0].uri.fsPath : process.cwd();
          };
    this.provider = cfg.provider || null;
    this.vault = cfg.vault || null;
    this.uiRegistry = cfg.uiRegistry || null;
    this.server = null;
    this.token = null;
    this.url = null;
    this.decorations = new Set();
    this.diffContents = new Map();
    this.diffEmitter = null;
    this.diffRegistration = null;
    this.diffSeq = 0;
  }

  setVault(vault) {
    this.vault = vault || null;
  }

  setUiRegistry(registry) {
    this.uiRegistry = registry || null;
  }

  requireVault() {
    if (!this.vault) throw new Error('O cofre de segredos não está disponível nesta janela.');
    return this.vault;
  }

  requireUi() {
    if (!this.uiRegistry) throw new Error('O registro de painéis de UI não está disponível nesta janela.');
    return this.uiRegistry;
  }

  async redactSecrets(text) {
    const value = String(text == null ? '' : text);
    if (!this.vault || typeof this.vault.allSecrets !== 'function' || !value) return value;
    try {
      const rules = buildRules(await this.vault.allSecrets());
      return redactWithRules(value, rules).text;
    } catch {
      return value;
    }
  }

  ensureDiffProvider() {
    if (this.diffRegistration) return;
    this.diffEmitter = new vscode.EventEmitter();
    const contentProvider = {
      onDidChange: this.diffEmitter.event,
      provideTextDocumentContent: (uri) => this.diffContents.get(uri.toString()) || '',
    };
    this.diffRegistration = vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, contentProvider);
  }

  async start() {
    if (this.server && this.url && this.token) {
      return { url: this.url, token: this.token };
    }
    this.ensureDiffProvider();
    this.token = crypto.randomBytes(32).toString('hex');
    const server = http.createServer((req, res) => {
      this.handleHttp(req, res).catch((err) => {
        this.sendJson(res, err && err.statusCode ? err.statusCode : 500, {
          ok: false,
          error: (err && err.message) || String(err),
        });
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    this.server = server;
    this.url = `http://127.0.0.1:${addr.port}`;
    return { url: this.url, token: this.token };
  }

  dispose() {
    if (this.server) {
      const s = this.server;
      this.server = null;
      try {
        s.close();
      } catch {}
    }
    this.url = null;
    this.token = null;
    for (const entry of this.decorations) {
      clearTimeout(entry.timer);
      try {
        entry.type.dispose();
      } catch {}
    }
    this.decorations.clear();
    if (this.diffRegistration) {
      try {
        this.diffRegistration.dispose();
      } catch {}
      this.diffRegistration = null;
    }
    if (this.diffEmitter) {
      try {
        this.diffEmitter.dispose();
      } catch {}
      this.diffEmitter = null;
    }
    this.diffContents.clear();
  }

  sendJson(res, status, payload) {
    if (res.writableEnded) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  isAuthorized(req) {
    if (!this.token) return false;
    const header = String((req.headers && req.headers.authorization) || '');
    const expected = `Bearer ${this.token}`;
    const a = Buffer.from(header, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  isReadOnly(action, params) {
    if (READ_ONLY_ACTIONS.has(action)) return true;
    const p = params && typeof params === 'object' ? params : {};
    if (action === 'ide_debug_breakpoints') {
      return !p.action || p.action === 'list';
    }
    if (action === 'ide_command') {
      return p.list === true;
    }
    if (action === 'ide_theme') {
      return !p.theme && !p.colorTheme && !p.iconTheme;
    }
    if (action === 'ide_window') {
      return !p.action || p.action === 'info';
    }
    return false;
  }

  async handleHttp(req, res) {
    const pathname = String(req.url || '').split('?')[0];
    if (pathname !== '/rpc') {
      return this.sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
    }
    if (req.method !== 'POST') {
      return this.sendJson(res, 405, { ok: false, error: 'Método não permitido.' });
    }
    if (!this.isAuthorized(req)) {
      return this.sendJson(res, 401, { ok: false, error: 'Não autorizado.' });
    }
    const body = await readJsonBody(req);
    const action = String((body && (body.action || body.method)) || '').trim();
    const params = body && body.params && typeof body.params === 'object' ? body.params : {};
    if (!action) {
      return this.sendJson(res, 400, { ok: false, error: 'Campo "action" é obrigatório.' });
    }
    const level = String(this.getAccessLevel() || 'plan');
    if (level === 'plan' && !this.isReadOnly(action, params)) {
      return this.sendJson(res, 403, { ok: false, error: `Ação "${action}" bloqueada no modo somente planejamento (plan).` });
    }
    try {
      const result = await this.dispatch(action, params);
      return this.sendJson(res, 200, { ok: true, result });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 400;
      return this.sendJson(res, code, { ok: false, error: (err && err.message) || String(err) });
    }
  }

  resolveFilePath(rawPath) {
    const p = String(rawPath || '').trim();
    if (!p) throw new Error('Caminho do arquivo não informado.');
    if (path.isAbsolute(p)) return path.resolve(p);
    return path.resolve(this.getCwd(), p);
  }

  async openDoc(rawPath) {
    const full = this.resolveFilePath(rawPath);
    const target = normPath(full);
    const open = vscode.workspace.textDocuments.find((d) => d.uri && d.uri.scheme === 'file' && normPath(d.uri.fsPath) === target);
    if (open) return open;
    return vscode.workspace.openTextDocument(vscode.Uri.file(full));
  }

  highlightChangedLines(fileLinesMap) {
    for (const [uriKey, lineRanges] of fileLinesMap.entries()) {
      const editors = vscode.window.visibleTextEditors.filter((ed) => ed.document && ed.document.uri.toString() === uriKey);
      if (!editors.length || !lineRanges.length) continue;
      const deco = vscode.window.createTextEditorDecorationType({
        backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
        isWholeLine: true,
      });
      for (const ed of editors) {
        const ranges = lineRanges.map(([startLine, endLine]) => {
          const s = clamp(startLine, 0, Math.max(0, ed.document.lineCount - 1));
          const e = clamp(endLine, s, Math.max(0, ed.document.lineCount - 1));
          return new vscode.Range(s, 0, e, 0);
        });
        ed.setDecorations(deco, ranges);
      }
      const entry = { type: deco, timer: null };
      entry.timer = setTimeout(() => {
        this.decorations.delete(entry);
        try {
          deco.dispose();
        } catch {}
      }, HIGHLIGHT_MS);
      this.decorations.add(entry);
    }
  }

  async dispatch(action, params) {
    switch (action) {
      case 'ide_state':
        return this.actionState();
      case 'ide_layout':
        return this.actionLayout(params);
      case 'ide_editor_open':
        return this.actionEditorOpen(params);
      case 'ide_editor_read':
        return this.actionEditorRead(params);
      case 'ide_editor_edit':
        return this.actionEditorEdit(params);
      case 'ide_editor_diff':
        return this.actionEditorDiff(params);
      case 'ide_editor_close':
        return this.actionEditorClose(params);
      case 'ide_diagnostics':
        return this.actionDiagnostics(params);
      case 'ide_symbols':
        return this.actionSymbols(params);
      case 'ide_terminal_create':
        return this.actionTerminalCreate(params);
      case 'ide_terminal_run':
        return this.actionTerminalRun(params);
      case 'ide_terminal_list':
        return this.actionTerminalList();
      case 'ide_terminal_kill':
        return this.actionTerminalKill(params);
      case 'ide_debug_start':
        return this.actionDebugStart(params);
      case 'ide_debug_stop':
        return this.actionDebugStop(params);
      case 'ide_debug_breakpoints':
        return this.actionDebugBreakpoints(params);
      case 'ide_command':
        return this.actionCommand(params);
      case 'ide_config_get':
        return this.actionConfigGet(params);
      case 'ide_config_set':
        return this.actionConfigSet(params);
      case 'ide_theme':
        return this.actionTheme(params);
      case 'ide_notify':
        return this.actionNotify(params);
      case 'ide_window':
        return this.actionWindow(params);
      case 'secret.list':
        return this.actionSecretList();
      case 'secret.request':
        return this.actionSecretRequest(params);
      case 'secret.delete':
        return this.actionSecretDelete(params);
      case 'exec.secure':
        return this.actionExecSecure(params);
      case 'ui.list':
        return this.actionUi('list', params);
      case 'ui.upsertPanel':
        return this.actionUi('upsertPanel', params);
      case 'ui.removePanel':
        return this.actionUi('removePanel', params);
      case 'ui.openPanel':
        return this.actionUi('openPanel', params);
      case 'project.chats':
        return this.actionProjectChats();
      case 'project.notify':
        return this.actionProjectNotify(params);
      default: {
        const err = new Error(`Ação desconhecida: ${action}`);
        err.statusCode = 404;
        throw err;
      }
    }
  }

  async actionSecretList() {
    const secrets = await this.requireVault().list();
    return { count: secrets.length, secrets: secrets.map((s) => ({ name: s.name, description: s.description, updatedAt: s.updatedAt })) };
  }

  async actionProjectChats() {
    const hub = this.provider && this.provider.projectOrchestrator;
    if (!hub) return { enabled: false, channels: [], queueLength: 0 };
    const snap = await hub.fetchSnapshot();
    return { enabled: true, ...snap };
  }

  async actionProjectNotify(params) {
    const hub = this.provider && this.provider.projectOrchestrator;
    if (!hub) throw new Error('Orquestrador único por projeto não está ativo nesta janela.');
    const channelId = String((params && params.channelId) || '').trim();
    const message = String((params && params.message) || '').trim();
    if (!channelId || !message) throw new Error('Informe channelId e message.');
    const delivered = hub.notifyChannel(channelId, message);
    return { delivered, channelId };
  }

  async actionSecretRequest(params) {
    const vault = this.requireVault();
    const name = validateName(params.name);
    const res = await vault.requestFromUser(name, params.description);
    return { name, saved: !!(res && res.saved), cancelled: !!(res && res.cancelled), error: res && res.error ? String(res.error) : undefined };
  }

  async actionSecretDelete(params) {
    const name = validateName(params.name);
    const res = await this.requireVault().delete(name);
    return { name, deleted: !!(res && res.deleted) };
  }

  async actionExecSecure(params) {
    const vault = this.requireVault();
    const cwd = params.cwd ? this.resolveFilePath(params.cwd) : this.getCwd();
    return runSecure(
      {
        command: params.command,
        args: params.args,
        shell: params.shell,
        cwd,
        env: params.env,
        timeoutMs: params.timeoutMs,
        input: params.input,
        maxChars: OUTPUT_TO_AI_CHARS,
      },
      vault
    );
  }

  async actionUi(method, params) {
    const reg = this.requireUi();
    if (typeof reg[method] !== 'function') throw new Error(`O registro de UI não suporta "${method}".`);
    let res;
    if (method === 'list') res = await reg.list();
    else if (method === 'upsertPanel') res = await reg.upsertPanel(params);
    else {
      const id = String(params.id || '').trim();
      if (!id) throw new Error('Informe "id" do painel.');
      res = await reg[method](id);
    }
    return safeSerialize(res === undefined ? { ok: true } : res);
  }

  async actionState() {
    const workspaceFolders = (vscode.workspace.workspaceFolders || []).map((f) => ({
      name: f.name,
      path: f.uri.fsPath,
      index: f.index,
    }));
    const tabGroups = (vscode.window.tabGroups.all || []).map((g) => ({
      viewColumn: g.viewColumn,
      isActive: g.isActive,
      tabs: (g.tabs || []).map((t) => ({
        label: t.label,
        isActive: t.isActive,
        isDirty: t.isDirty,
        isPinned: t.isPinned,
        path: t.input && t.input.uri ? t.input.uri.fsPath : null,
      })),
    }));
    const ed = vscode.window.activeTextEditor;
    let activeEditor = null;
    if (ed && ed.document) {
      const doc = ed.document;
      const sel = ed.selection;
      activeEditor = {
        path: doc.uri.fsPath,
        uri: doc.uri.toString(),
        languageId: doc.languageId,
        isDirty: doc.isDirty,
        lineCount: doc.lineCount,
        cursor: { line: sel.active.line + 1, column: sel.active.character + 1 },
        selection: {
          startLine: sel.start.line + 1,
          startCol: sel.start.character + 1,
          endLine: sel.end.line + 1,
          endCol: sel.end.character + 1,
          isEmpty: sel.isEmpty,
          text: sel.isEmpty ? '' : doc.getText(sel).slice(0, 4000),
        },
      };
    }
    if (activeEditor) activeEditor.selection.text = await this.redactSecrets(activeEditor.selection.text);
    let errors = 0;
    let warnings = 0;
    let infos = 0;
    let hints = 0;
    let filesWithIssues = 0;
    for (const [, diags] of vscode.languages.getDiagnostics()) {
      if (!diags || !diags.length) continue;
      filesWithIssues++;
      for (const d of diags) {
        if (d.severity === vscode.DiagnosticSeverity.Error) errors++;
        else if (d.severity === vscode.DiagnosticSeverity.Warning) warnings++;
        else if (d.severity === vscode.DiagnosticSeverity.Information) infos++;
        else if (d.severity === vscode.DiagnosticSeverity.Hint) hints++;
      }
    }
    const terminals = vscode.window.terminals.map((t) => ({
      name: t.name,
      active: t === vscode.window.activeTerminal,
      hasShellIntegration: !!t.shellIntegration,
    }));
    const session = vscode.debug.activeDebugSession;
    const wb = vscode.workspace.getConfiguration('workbench');
    return {
      workspaceFolders,
      tabGroups,
      activeEditor,
      diagnostics: { errors, warnings, infos, hints, total: errors + warnings + infos + hints, filesWithIssues },
      terminals,
      debug: {
        active: !!session,
        session: session ? { id: session.id, name: session.name, type: session.type } : null,
        breakpointsCount: vscode.debug.breakpoints.length,
      },
      theme: {
        colorTheme: wb.get('colorTheme') || null,
        iconTheme: wb.get('iconTheme') || null,
      },
    };
  }

  async actionLayout(params) {
    const target = String(params.target || params.part || (params.viewId ? 'viewId' : '')).trim();
    const action = String(params.action || 'toggle').toLowerCase();
    if (!target) throw new Error('Informe "target" ou "viewId" para controlar o layout.');

    if (target === 'viewId' || params.viewId) {
      const id = String(params.viewId || params.id || '').trim();
      if (!id) throw new Error('Informe "viewId" da view para focar.');
      const cmd = id.endsWith('.focus') ? id : `${id}.focus`;
      try {
        await vscode.commands.executeCommand(cmd);
      } catch {
        await vscode.commands.executeCommand(id);
      }
      return { target: 'viewId', viewId: id, applied: true };
    }

    const wb = vscode.workspace.getConfiguration('workbench');
    const edCfg = vscode.workspace.getConfiguration('editor');

    switch (target) {
      case 'sidebar':
        if (action === 'show') await vscode.commands.executeCommand('workbench.action.focusSideBar');
        else if (action === 'hide') await vscode.commands.executeCommand('workbench.action.closeSidebar');
        else if (action === 'left' || action === 'right') await wb.update('sideBar.location', action, vscode.ConfigurationTarget.Global);
        else await vscode.commands.executeCommand('workbench.action.toggleSidebarVisibility');
        break;
      case 'auxiliarybar':
        if (action === 'show') await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar');
        else if (action === 'hide') await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
        else await vscode.commands.executeCommand('workbench.action.toggleAuxiliaryBar');
        break;
      case 'panel':
        if (action === 'show') await vscode.commands.executeCommand('workbench.action.focusPanel');
        else if (action === 'hide') await vscode.commands.executeCommand('workbench.action.closePanel');
        else if (action === 'left') await vscode.commands.executeCommand('workbench.action.positionPanelLeft');
        else if (action === 'right') await vscode.commands.executeCommand('workbench.action.positionPanelRight');
        else if (action === 'bottom') await vscode.commands.executeCommand('workbench.action.positionPanelBottom');
        else await vscode.commands.executeCommand('workbench.action.togglePanel');
        break;
      case 'statusbar':
        if (action === 'show') await wb.update('statusBar.visible', true, vscode.ConfigurationTarget.Global);
        else if (action === 'hide') await wb.update('statusBar.visible', false, vscode.ConfigurationTarget.Global);
        else await vscode.commands.executeCommand('workbench.action.toggleStatusbarVisibility');
        break;
      case 'activitybar':
        if (action === 'show') await wb.update('activityBar.location', 'default', vscode.ConfigurationTarget.Global);
        else if (action === 'hide') await wb.update('activityBar.location', 'hidden', vscode.ConfigurationTarget.Global);
        else await vscode.commands.executeCommand('workbench.action.toggleActivityBarVisibility');
        break;
      case 'minimap':
        if (action === 'show') await edCfg.update('minimap.enabled', true, vscode.ConfigurationTarget.Global);
        else if (action === 'hide') await edCfg.update('minimap.enabled', false, vscode.ConfigurationTarget.Global);
        else await vscode.commands.executeCommand('editor.action.toggleMinimap');
        break;
      case 'zen':
        await vscode.commands.executeCommand('workbench.action.toggleZenMode');
        break;
      case 'centered':
        await vscode.commands.executeCommand('workbench.action.toggleCenteredLayout');
        break;
      case 'fullscreen':
        await vscode.commands.executeCommand('workbench.action.toggleFullScreen');
        break;
      case 'maximizePanel':
        await vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
        break;
      case 'closeEditors':
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        break;
      case 'splitEditor':
        if (action === 'left') await vscode.commands.executeCommand('workbench.action.splitEditorLeft');
        else if (action === 'right') await vscode.commands.executeCommand('workbench.action.splitEditorRight');
        else if (action === 'bottom') await vscode.commands.executeCommand('workbench.action.splitEditorDown');
        else await vscode.commands.executeCommand('workbench.action.splitEditor');
        break;
      case 'sidebarPosition':
        if (action === 'left' || action === 'right') await wb.update('sideBar.location', action, vscode.ConfigurationTarget.Global);
        else await vscode.commands.executeCommand('workbench.action.toggleSidebarPosition');
        break;
      case 'panelPosition':
        if (action === 'left') await vscode.commands.executeCommand('workbench.action.positionPanelLeft');
        else if (action === 'right') await vscode.commands.executeCommand('workbench.action.positionPanelRight');
        else await vscode.commands.executeCommand('workbench.action.positionPanelBottom');
        break;
      default:
        throw new Error(`Alvo de layout não suportado: ${target}`);
    }
    return { target, action, applied: true };
  }

  async actionEditorOpen(params) {
    const full = this.resolveFilePath(params.path);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(full));
    const opts = {
      viewColumn: parseViewColumn(params.viewColumn),
      preview: params.preview !== undefined ? !!params.preview : false,
    };
    let selection = null;
    if (params.line != null) {
      const startLine = clamp(Math.floor(Number(params.line)) - 1, 0, Math.max(0, doc.lineCount - 1));
      const startCol = Math.max(0, Math.floor(Number(params.column || 1)) - 1);
      const startPos = new vscode.Position(startLine, startCol);
      let endPos = startPos;
      if (params.endLine != null) {
        const endLine = clamp(Math.floor(Number(params.endLine)) - 1, startLine, Math.max(0, doc.lineCount - 1));
        endPos = new vscode.Position(endLine, doc.lineAt(endLine).text.length);
      }
      selection = new vscode.Range(startPos, endPos);
      opts.selection = selection;
    }
    const editor = await vscode.window.showTextDocument(doc, opts);
    if (selection) {
      editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
    return {
      path: doc.uri.fsPath,
      languageId: doc.languageId,
      lineCount: doc.lineCount,
      isDirty: doc.isDirty,
    };
  }

  async actionEditorRead(params) {
    let doc;
    if (params.path) {
      doc = await this.openDoc(params.path);
    } else if (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document) {
      doc = vscode.window.activeTextEditor.document;
    } else {
      throw new Error('Nenhum editor ativo e nenhum "path" informado.');
    }
    const totalLines = doc.lineCount;
    const startLine = params.startLine != null ? clamp(Math.floor(Number(params.startLine)), 1, Math.max(1, totalLines)) : 1;
    const ranged = params.startLine != null || params.endLine != null;
    const endLine =
      params.endLine != null
        ? clamp(Math.floor(Number(params.endLine)), startLine, Math.max(1, totalLines))
        : Math.min(totalLines, startLine + (ranged ? totalLines : EDITOR_READ_DEFAULT_LINES) - 1);
    let text = '';
    if (totalLines > 0) {
      const startPos = new vscode.Position(startLine - 1, 0);
      const endLineIdx = endLine - 1;
      const endPos = new vscode.Position(endLineIdx, doc.lineAt(endLineIdx).text.length);
      text = doc.getText(new vscode.Range(startPos, endPos));
    }
    const active = vscode.window.activeTextEditor;
    let selection = null;
    if (active && active.document && active.document.uri.toString() === doc.uri.toString()) {
      const sel = active.selection;
      selection = {
        startLine: sel.start.line + 1,
        startCol: sel.start.character + 1,
        endLine: sel.end.line + 1,
        endCol: sel.end.character + 1,
        isEmpty: sel.isEmpty,
        text: sel.isEmpty ? '' : doc.getText(sel).slice(0, 4000),
      };
    }
    text = await this.redactSecrets(text);
    if (selection) selection.text = await this.redactSecrets(selection.text);
    return {
      path: doc.uri.fsPath,
      text,
      // leitura parcial: diz o que ficou de fora e como pedir o resto
      ...(endLine < totalLines
        ? { range: `${startLine}-${endLine}`, hint: `Mostrando as linhas ${startLine} a ${endLine} de ${totalLines}. Para outro trecho, passe startLine e endLine.` }
        : {}),
      isDirty: doc.isDirty,
      languageId: doc.languageId,
      lineCount: totalLines,
      startLine,
      endLine,
      selection,
    };
  }

  async actionEditorEdit(params) {
    const edits = Array.isArray(params.edits) ? params.edits : [];
    if (!edits.length) throw new Error('Informe ao menos uma edição em "edits".');
    const wsEdit = new vscode.WorkspaceEdit();
    const touchedDocs = new Map();
    const highlightMap = new Map();

    for (const item of edits) {
      if (!item || typeof item !== 'object') throw new Error('Item de edição inválido.');
      const doc = item.path
        ? await this.openDoc(item.path)
        : vscode.window.activeTextEditor
          ? vscode.window.activeTextEditor.document
          : null;
      if (!doc) throw new Error('Informe "path" ou mantenha um editor ativo para editar.');
      const uriStr = doc.uri.toString();
      touchedDocs.set(uriStr, doc);
      const newText = String(item.newText ?? '');
      let range;
      let hlStart = 0;
      let hlEnd = 0;
      if (item.replaceAll) {
        const lastIdx = Math.max(0, doc.lineCount - 1);
        const lastLen = doc.lineCount > 0 ? doc.lineAt(lastIdx).text.length : 0;
        range = new vscode.Range(new vscode.Position(0, 0), new vscode.Position(lastIdx, lastLen));
        hlStart = 0;
        hlEnd = Math.max(0, newText.split(/\r?\n/).length - 1);
      } else {
        const sLine = clamp(Math.floor(Number(item.startLine || 1)) - 1, 0, Math.max(0, doc.lineCount));
        const sCol = Math.max(0, Math.floor(Number(item.startCol || 1)) - 1);
        const eLineRaw = item.endLine != null ? Math.floor(Number(item.endLine)) - 1 : sLine;
        const eLine = clamp(eLineRaw, sLine, Math.max(0, doc.lineCount));
        let eCol;
        if (item.endCol != null) {
          eCol = Math.max(0, Math.floor(Number(item.endCol)) - 1);
        } else if (eLine < doc.lineCount) {
          eCol = doc.lineAt(eLine).text.length;
        } else {
          eCol = 0;
        }
        range = new vscode.Range(new vscode.Position(sLine, sCol), new vscode.Position(eLine, eCol));
        const addedLines = newText.split(/\r?\n/).length;
        hlStart = sLine;
        hlEnd = sLine + Math.max(0, addedLines - 1);
      }
      wsEdit.replace(doc.uri, range, newText);
      if (!highlightMap.has(uriStr)) highlightMap.set(uriStr, []);
      highlightMap.get(uriStr).push([hlStart, hlEnd]);
    }

    const applied = await vscode.workspace.applyEdit(wsEdit);
    if (!applied) throw new Error('Falha ao aplicar as edições no workspace.');

    const savedFiles = [];
    if (params.save) {
      for (const doc of touchedDocs.values()) {
        await doc.save();
        savedFiles.push(doc.uri.fsPath);
      }
    }
    this.highlightChangedLines(highlightMap);
    return {
      applied: true,
      files: [...touchedDocs.values()].map((d) => d.uri.fsPath),
      saved: !!params.save,
      savedFiles,
    };
  }

  async actionEditorDiff(params) {
    this.ensureDiffProvider();
    let leftUri;
    let rightUri;
    let title = String(params.title || '').trim();

    if (params.leftPath && params.rightPath) {
      const leftFull = this.resolveFilePath(params.leftPath);
      const rightFull = this.resolveFilePath(params.rightPath);
      leftUri = vscode.Uri.file(leftFull);
      rightUri = vscode.Uri.file(rightFull);
      if (!title) title = `${path.basename(leftFull)} <-> ${path.basename(rightFull)}`;
    } else if (params.proposedText !== undefined) {
      let targetPath = params.path || params.leftPath;
      if (!targetPath && vscode.window.activeTextEditor) {
        targetPath = vscode.window.activeTextEditor.document.uri.fsPath;
      }
      if (!targetPath) throw new Error('Informe "path" ou abra um arquivo para comparar com "proposedText".');
      const full = this.resolveFilePath(targetPath);
      leftUri = vscode.Uri.file(full);
      const base = path.basename(full);
      rightUri = vscode.Uri.from({
        scheme: DIFF_SCHEME,
        path: `/${++this.diffSeq}/${base}`,
        query: 'proposed',
      });
      this.diffContents.set(rightUri.toString(), String(params.proposedText));
      if (this.diffEmitter) this.diffEmitter.fire(rightUri);
      if (!title) title = `${base} (proposta)`;
    } else {
      throw new Error('Informe "leftPath" e "rightPath", ou "path" com "proposedText".');
    }

    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
    return {
      opened: true,
      title,
      left: leftUri.toString(),
      right: rightUri.toString(),
    };
  }

  async actionEditorClose(params) {
    const toClose = [];
    if (params.all) {
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) toClose.push(tab);
      }
    } else if (params.active) {
      const activeGroup = vscode.window.tabGroups.activeTabGroup;
      if (activeGroup && activeGroup.activeTab) toClose.push(activeGroup.activeTab);
    } else if (params.path) {
      const target = normPath(this.resolveFilePath(params.path));
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
          if (tab.input && tab.input.uri && normPath(tab.input.uri.fsPath) === target) {
            toClose.push(tab);
          }
        }
      }
    } else {
      throw new Error('Informe "path", "active: true" ou "all: true".');
    }
    if (!toClose.length) return { closed: 0 };
    await vscode.window.tabGroups.close(toClose);
    return { closed: toClose.length };
  }

  actionDiagnostics(params) {
    const filterPath = params.path ? normPath(this.resolveFilePath(params.path)) : null;
    const filterSev = params.severity ? String(params.severity).toLowerCase() : null;
    const entries = vscode.languages.getDiagnostics();
    const items = [];
    let total = 0;

    for (const [uri, diags] of entries) {
      if (filterPath && normPath(uri.fsPath) !== filterPath) continue;
      for (const d of diags) {
        const sev = severityName(d.severity);
        if (filterSev && sev !== filterSev) continue;
        total++;
        if (items.length < 100) {
          items.push({
            path: uri.fsPath,
            line: d.range.start.line + 1,
            column: d.range.start.character + 1,
            endLine: d.range.end.line + 1,
            endColumn: d.range.end.character + 1,
            severity: sev,
            message: d.message,
            source: d.source || '',
            code: typeof d.code === 'object' && d.code !== null ? d.code.value : d.code ?? null,
          });
        }
      }
    }
    return { total, shown: items.length, items };
  }

  async actionSymbols(params) {
    if (params.query && !params.path) {
      const raw = await vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', String(params.query));
      const list = Array.isArray(raw) ? raw.slice(0, 100) : [];
      const symbols = list.map((s) => ({
        name: s.name,
        kind: symbolKindName(s.kind),
        containerName: s.containerName || '',
        path: s.location && s.location.uri ? s.location.uri.fsPath : null,
        line: s.location && s.location.range ? s.location.range.start.line + 1 : null,
        column: s.location && s.location.range ? s.location.range.start.character + 1 : null,
      }));
      return { scope: 'workspace', count: symbols.length, symbols };
    }
    let uri;
    if (params.path) {
      uri = vscode.Uri.file(this.resolveFilePath(params.path));
    } else if (vscode.window.activeTextEditor) {
      uri = vscode.window.activeTextEditor.document.uri;
    } else {
      throw new Error('Informe "path", "query" ou abra um arquivo no editor.');
    }
    const raw = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', uri);
    const symbols = [];
    flattenDocumentSymbols(raw, '', symbols);
    return { scope: 'document', path: uri.fsPath, count: symbols.length, symbols };
  }

  actionTerminalCreate(params) {
    const name = String(params.name || 'Apotheosys');
    const cwd = params.cwd ? this.resolveFilePath(params.cwd) : this.getCwd();
    const shown = params.show === true;
    const term = vscode.window.createTerminal({ name, cwd, hideFromUser: !shown });
    if (shown) term.show(true);
    if (params.command) term.sendText(String(params.command), true);
    return {
      name: term.name,
      cwd,
      shown,
      commandSent: !!params.command,
    };
  }

  async actionTerminalRun(params) {
    const command = String(params.command || '').trim();
    if (!command) throw new Error('Informe "command" para executar no terminal.');
    const timeoutMs = clamp(Number(params.timeoutMs) || DEFAULT_RUN_TIMEOUT_MS, 1000, 120000);
    const shown = params.show === true;
    const wanted = String(params.name || 'Apotheosys');
    const target = wanted.toLowerCase();
    let term = vscode.window.terminals.find((t) => t.name === wanted) || vscode.window.terminals.find((t) => t.name.toLowerCase() === target) || null;
    if (!term) {
      const cwd = params.cwd ? this.resolveFilePath(params.cwd) : this.getCwd();
      term = vscode.window.createTerminal({ name: wanted, cwd, hideFromUser: !shown });
    }
    if (shown) term.show(true);
    await waitShellIntegration(term, 8000);

    if (term.shellIntegration && typeof term.shellIntegration.executeCommand === 'function') {
      const execution = term.shellIntegration.executeCommand(command);
      let output = '';
      let truncated = false;
      let exitCode = null;
      let timedOut = false;

      let endListener = null;
      const exitPromise = new Promise((resolve) => {
        if (typeof vscode.window.onDidEndTerminalShellExecution !== 'function') return resolve(null);
        endListener = vscode.window.onDidEndTerminalShellExecution((ev) => {
          if (ev.execution === execution) {
            exitCode = ev.exitCode !== undefined ? ev.exitCode : null;
            resolve(exitCode);
          }
        });
      });

      const readPromise = (async () => {
        const stream = execution.read();
        for await (const chunk of stream) {
          if (timedOut) break;
          const str = String(chunk || '');
          if (output.length + str.length <= MAX_OUTPUT_CHARS) {
            output += str;
          } else {
            output += str.slice(0, Math.max(0, MAX_OUTPUT_CHARS - output.length));
            truncated = true;
          }
        }
      })();

      let timer = null;
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve('timeout');
        }, timeoutMs);
      });

      try {
        await Promise.race([Promise.all([readPromise, exitPromise]), timeoutPromise]);
      } finally {
        if (timer) clearTimeout(timer);
        if (endListener) {
          try {
            endListener.dispose();
          } catch {}
        }
      }

      const capped = truncateMiddle(output, OUTPUT_TO_AI_CHARS);
      output = await this.redactSecrets(capped.text);
      if (capped.truncated) truncated = true;
      return {
        terminal: term.name,
        command,
        mode: 'shellIntegration',
        output,
        truncated,
        exitCode,
        timedOut,
      };
    }

    term.sendText(command, true);
    return {
      terminal: term.name,
      command,
      mode: 'sendText',
      output: null,
      note: 'Comando enviado ao terminal sem shellIntegration ativa para captura de saída.',
    };
  }

  actionTerminalList() {
    return {
      terminals: vscode.window.terminals.map((t) => ({
        name: t.name,
        active: t === vscode.window.activeTerminal,
        hasShellIntegration: !!t.shellIntegration,
      })),
    };
  }

  actionTerminalKill(params) {
    const name = String(params.name || '').trim();
    if (!name) throw new Error('Informe "name" do terminal para encerrar.');
    const lower = name.toLowerCase();
    const term = vscode.window.terminals.find((t) => t.name === name) || vscode.window.terminals.find((t) => t.name.toLowerCase() === lower);
    if (!term) throw new Error(`Terminal "${name}" não encontrado.`);
    const killedName = term.name;
    term.dispose();
    return { killed: killedName };
  }

  async actionDebugStart(params) {
    const folders = vscode.workspace.workspaceFolders || [];
    let folder = folders[0];
    if (params.folder) {
      const target = normPath(this.resolveFilePath(params.folder));
      folder = folders.find((f) => normPath(f.uri.fsPath) === target || f.name === params.folder) || folder;
    }
    const nameOrConfig = params.configuration && typeof params.configuration === 'object' ? params.configuration : String(params.name || '').trim();
    if (!nameOrConfig) throw new Error('Informe "name" ou "configuration" para iniciar o debug.');
    const started = await vscode.debug.startDebugging(folder, nameOrConfig);
    return { started: !!started };
  }

  async actionDebugStop(params) {
    const active = vscode.debug.activeDebugSession;
    if (!active) return { stopped: false, note: 'Nenhuma sessão de debug ativa.' };
    if (params.sessionId && active.id !== params.sessionId) {
      return { stopped: false, note: `Sessão ativa (${active.id}) não corresponde ao sessionId informado.` };
    }
    await vscode.debug.stopDebugging(active);
    return { stopped: true, session: { id: active.id, name: active.name } };
  }

  actionDebugBreakpoints(params) {
    const action = String(params.action || 'list').toLowerCase();
    if (action === 'list') {
      const breakpoints = vscode.debug.breakpoints.map((bp) => {
        if (bp instanceof vscode.SourceBreakpoint) {
          return {
            type: 'source',
            id: bp.id,
            path: bp.location.uri.fsPath,
            line: bp.location.range.start.line + 1,
            enabled: bp.enabled,
            condition: bp.condition || null,
          };
        }
        return {
          type: 'function',
          id: bp.id,
          functionName: bp.functionName || null,
          enabled: bp.enabled,
          condition: bp.condition || null,
        };
      });
      return { count: breakpoints.length, breakpoints };
    }
    if (action === 'add') {
      const full = this.resolveFilePath(params.path);
      const line = Math.floor(Number(params.line));
      if (!Number.isFinite(line) || line < 1) throw new Error('Informe "line" (>= 1) para adicionar breakpoint.');
      const loc = new vscode.Location(vscode.Uri.file(full), new vscode.Position(line - 1, 0));
      const bp = new vscode.SourceBreakpoint(loc, true, params.condition ? String(params.condition) : undefined);
      vscode.debug.addBreakpoints([bp]);
      return { added: true, path: full, line, condition: bp.condition || null };
    }
    if (action === 'remove') {
      const targetPath = params.path ? normPath(this.resolveFilePath(params.path)) : null;
      const targetLine = params.line != null ? Math.floor(Number(params.line)) : null;
      const matches = vscode.debug.breakpoints.filter((bp) => {
        if (!(bp instanceof vscode.SourceBreakpoint)) return false;
        if (targetPath && normPath(bp.location.uri.fsPath) !== targetPath) return false;
        if (targetLine != null && bp.location.range.start.line + 1 !== targetLine) return false;
        return true;
      });
      if (matches.length) vscode.debug.removeBreakpoints(matches);
      return { removed: matches.length };
    }
    if (action === 'clear') {
      const all = [...vscode.debug.breakpoints];
      if (all.length) vscode.debug.removeBreakpoints(all);
      return { removed: all.length };
    }
    throw new Error(`Ação de breakpoint inválida: ${action}`);
  }

  async actionCommand(params) {
    if (params.list === true) {
      const all = await vscode.commands.getCommands(true);
      const filter = params.filter ? String(params.filter).toLowerCase() : '';
      const filtered = filter ? all.filter((c) => c.toLowerCase().includes(filter)) : all;
      return { total: filtered.length, shown: Math.min(200, filtered.length), commands: filtered.slice(0, 200) };
    }
    const command = String(params.command || '').trim();
    if (!command) throw new Error('Informe "command" ou "list: true".');
    const args = Array.isArray(params.args) ? params.args : [];
    const res = await vscode.commands.executeCommand(command, ...args);
    return { executed: command, result: safeSerialize(res) };
  }

  actionConfigGet(params) {
    const section = params.section ? String(params.section) : undefined;
    const key = params.key ? String(params.key) : '';
    const cfg = vscode.workspace.getConfiguration(section);
    if (key) {
      return { section: section || '', key, value: safeSerialize(cfg.get(key)) };
    }
    if (section) {
      const inspected = vscode.workspace.getConfiguration().inspect(section);
      const val = vscode.workspace.getConfiguration().get(section);
      return {
        section,
        key: '',
        value: safeSerialize(val),
        hasOverride: !!(inspected && (inspected.workspaceValue !== undefined || inspected.globalValue !== undefined)),
      };
    }
    throw new Error('Informe "section" ou "key" para ler a configuração.');
  }

  async actionConfigSet(params) {
    const section = params.section ? String(params.section) : undefined;
    const key = String(params.key || '').trim();
    if (!key) throw new Error('Informe "key" para alterar a configuração.');
    const targetName = String(params.target || 'user').toLowerCase();
    const target = targetName === 'workspace' ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    const cfg = vscode.workspace.getConfiguration(section);
    await cfg.update(key, params.value, target);
    return {
      updated: true,
      section: section || '',
      key,
      target: targetName === 'workspace' ? 'workspace' : 'user',
    };
  }

  async actionTheme(params) {
    const wb = vscode.workspace.getConfiguration('workbench');
    const colorTheme = params.colorTheme || params.theme;
    if (colorTheme) {
      await wb.update('colorTheme', String(colorTheme), vscode.ConfigurationTarget.Global);
    }
    if (params.iconTheme) {
      await wb.update('iconTheme', String(params.iconTheme), vscode.ConfigurationTarget.Global);
    }
    return {
      colorTheme: wb.get('colorTheme') || null,
      iconTheme: wb.get('iconTheme') || null,
    };
  }

  actionNotify(params) {
    const message = String(params.message || '').trim();
    if (!message) throw new Error('Informe "message" para a notificação.');
    const level = String(params.level || 'info').toLowerCase();
    if (level === 'error') vscode.window.showErrorMessage(message);
    else if (level === 'warning') vscode.window.showWarningMessage(message);
    else vscode.window.showInformationMessage(message);
    return { shown: true, level, message };
  }

  async actionWindow(params) {
    const action = String(params.action || 'info').toLowerCase();
    if (action === 'info') {
      return {
        appName: vscode.env.appName,
        appHost: vscode.env.appHost,
        language: vscode.env.language,
        uriScheme: vscode.env.uriScheme,
        focused: vscode.window.state.focused,
        active: vscode.window.state.active,
      };
    }
    const map = {
      reload: 'workbench.action.reloadWindow',
      newwindow: 'workbench.action.newWindow',
      closewindow: 'workbench.action.closeWindow',
      zoomin: 'workbench.action.zoomIn',
      zoomout: 'workbench.action.zoomOut',
      zoomreset: 'workbench.action.zoomReset',
      fullscreen: 'workbench.action.toggleFullScreen',
      devtools: 'workbench.action.toggleDevTools',
    };
    const cmd = map[action];
    if (!cmd) throw new Error(`Ação de janela não suportada nesta ponte: ${action}`);
    await vscode.commands.executeCommand(cmd);
    return { action, executed: cmd };
  }
}

module.exports = { IdeBridge, READ_ONLY_ACTIONS };
