'use strict';
const vscode = require('vscode');
const crypto = require('crypto');
const os = require('os');
const { detectShells } = require('./terminal-shells');

const VIEW_ID = 'apotheosys.terminal';
const SNIPPETS_KEY = 'apotheosys.terminal.snippets';
const CWD_KEY = 'apotheosys.terminal.recentCwd';
const MAX_CWD = 8;

function workspaceFolders() {
  return (vscode.workspace.workspaceFolders || []).map((f) => ({ name: f.name, path: f.uri.fsPath }));
}

class TerminalSideView {
  constructor(context) {
    this.context = context;
    this.view = null;
    this.disposables = [];
  }

  snippets() {
    const list = this.context.globalState.get(SNIPPETS_KEY, []);
    return Array.isArray(list) ? list.filter((s) => s && typeof s.command === 'string') : [];
  }

  recentCwds() {
    const list = this.context.globalState.get(CWD_KEY, []);
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : [];
  }

  async rememberCwd(dir) {
    if (!dir) return;
    const list = [dir, ...this.recentCwds().filter((p) => p !== dir)].slice(0, MAX_CWD);
    await this.context.globalState.update(CWD_KEY, list);
  }

  terminals() {
    const active = vscode.window.activeTerminal;
    return vscode.window.terminals.map((t, i) => ({ index: i, name: t.name, active: t === active }));
  }

  termByIndex(index) {
    return vscode.window.terminals[Number(index)] || null;
  }

  post() {
    if (!this.view) return;
    let shells = [];
    try {
      shells = detectShells();
    } catch {}
    this.view.webview.postMessage({
      type: 'state',
      shells: shells.map((s) => ({ id: s.id, name: s.name, icon: s.icon })),
      terminals: this.terminals(),
      snippets: this.snippets(),
      folders: workspaceFolders(),
      recentCwds: this.recentCwds(),
    });
  }

  launchShell(id, cwd) {
    const shell = detectShells().find((s) => s.id === id);
    if (!shell) return;
    const term = vscode.window.createTerminal({ name: shell.name, shellPath: shell.shellPath, shellArgs: shell.shellArgs, cwd: cwd || undefined, iconPath: new vscode.ThemeIcon(shell.icon || 'terminal') });
    term.show();
    if (cwd) this.rememberCwd(cwd);
    this.post();
  }

  async newTerminal(cwd) {
    const term = vscode.window.createTerminal({ name: 'Terminal', cwd: cwd || undefined });
    term.show();
    if (cwd) await this.rememberCwd(cwd);
    this.post();
  }

  focusTerminal(index) {
    const term = this.termByIndex(index);
    if (term) term.show();
  }

  killTerminal(index) {
    const term = this.termByIndex(index);
    if (term) term.dispose();
    setTimeout(() => this.post(), 120);
  }

  async renameTerminal(index) {
    const term = this.termByIndex(index);
    if (!term) return;
    const name = await vscode.window.showInputBox({ prompt: 'Novo nome do terminal', value: term.name });
    if (!name) return;
    term.show();
    await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name });
    setTimeout(() => this.post(), 120);
  }

  async splitTerminal(index) {
    const term = this.termByIndex(index);
    if (term) term.show();
    await vscode.commands.executeCommand('workbench.action.terminal.split');
    setTimeout(() => this.post(), 120);
  }

  async moveToEditor(index) {
    const term = this.termByIndex(index);
    if (term) term.show();
    await vscode.commands.executeCommand('workbench.action.terminal.moveToEditor');
    setTimeout(() => this.post(), 120);
  }

  clearTerminal(index) {
    const term = this.termByIndex(index);
    if (!term) return;
    term.show();
    vscode.commands.executeCommand('workbench.action.terminal.clear');
  }

  runSnippet(index, newTerm) {
    const snip = this.snippets()[Number(index)];
    if (!snip) return;
    let term = newTerm ? null : vscode.window.activeTerminal;
    if (!term) term = vscode.window.createTerminal({ name: snip.label || 'Comando' });
    term.show();
    term.sendText(snip.command, true);
  }

  async addSnippet() {
    const command = await vscode.window.showInputBox({ prompt: 'Comando para salvar', placeHolder: 'Ex.: npm run dev' });
    if (!command) return;
    const label = await vscode.window.showInputBox({ prompt: 'Nome do atalho (opcional)', value: command.slice(0, 30) });
    const list = [...this.snippets(), { label: label || command.slice(0, 30), command }];
    await this.context.globalState.update(SNIPPETS_KEY, list);
    this.post();
  }

  async removeSnippet(index) {
    const list = this.snippets();
    list.splice(Number(index), 1);
    await this.context.globalState.update(SNIPPETS_KEY, list);
    this.post();
  }

  async openInFolder(dir) {
    if (dir === '__pick__') {
      const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, title: 'Abrir terminal nesta pasta', openLabel: 'Abrir terminal' });
      if (!picked || !picked.length) return;
      return this.newTerminal(picked[0].fsPath);
    }
    return this.newTerminal(dir);
  }

  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage(async (m) => {
      try {
        if (!m || typeof m !== 'object') return;
        switch (m.type) {
          case 'ready': return this.post();
          case 'launch': return this.launchShell(m.id, m.cwd);
          case 'new': return this.newTerminal(m.cwd);
          case 'focus': return this.focusTerminal(m.index);
          case 'kill': return this.killTerminal(m.index);
          case 'rename': return this.renameTerminal(m.index);
          case 'split': return this.splitTerminal(m.index);
          case 'editor': return this.moveToEditor(m.index);
          case 'clear': return this.clearTerminal(m.index);
          case 'runSnippet': return this.runSnippet(m.index, m.newTerm);
          case 'addSnippet': return this.addSnippet();
          case 'removeSnippet': return this.removeSnippet(m.index);
          case 'folder': return this.openInFolder(m.path);
        }
      } catch (e) {
        vscode.window.showErrorMessage(`Terminal: ${e.message}`);
      }
    });
    const refresh = () => this.post();
    this.disposables.push(
      vscode.window.onDidOpenTerminal(refresh),
      vscode.window.onDidCloseTerminal(refresh),
      vscode.window.onDidChangeActiveTerminal(refresh)
    );
    view.onDidDispose(() => {
      this.disposables.forEach((d) => d.dispose());
      this.disposables = [];
      if (this.view === view) this.view = null;
    });
  }

  html(webview, media) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const uri = (...p) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...p));
    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('shared', 'tokens.css')}">
<link href="${uri('main.css')}" rel="stylesheet">
<link href="${uri('hub.css')}" rel="stylesheet">
<link href="${uri('browser.css')}" rel="stylesheet">
<link href="${uri('terminal.css')}" rel="stylesheet">
</head>
<body class="hub-page">
<div id="terminal"></div>
<script nonce="${nonce}" src="${uri('shared', 'utils.js')}"></script>
<script nonce="${nonce}" src="${uri('terminal.js')}"></script>
</body>
</html>`;
  }
}

function registerTerminalView(context) {
  const view = new TerminalSideView(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, view, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('apotheosys.terminal.focus', () => vscode.commands.executeCommand(VIEW_ID + '.focus'))
  );
  return view;
}

module.exports = { registerTerminalView, TerminalSideView, workspaceFolders };
