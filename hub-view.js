'use strict';
const vscode = require('vscode');
const crypto = require('crypto');

class HubView {
  constructor(provider) {
    this.p = provider;
    this.view = null;
    this.timer = null;
  }

  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.p.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.p.output.appendLine('[central] ' + e.message)));
    view.onDidChangeVisibility(() => view.visible && this.refresh());
    view.onDidDispose(() => (this.view = null));
    this.p.updateBadge();
  }

  schedule() {
    if (!this.view || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, 250);
  }

  refresh() {
    if (this.view && this.view.visible) this.view.webview.postMessage({ type: 'state', state: this.p.hubState() });
  }

  async onMessage(m) {
    const p = this.p;
    const focusChat = () => vscode.commands.executeCommand('apotheosys.chat.focus');
    switch (m.type) {
      case 'ready':
        this.refresh();
        await p.ensureProviders();
        p.refreshUsage();
        return this.refresh();
      case 'openChat':
        return focusChat();
      case 'newChat':
        await focusChat();
        return p.newChat();
      case 'history':
        return p.pickHistory();
      case 'openSession':
        await focusChat();
        if (p.restoreSession(m.id) && !p.engine) await p.ensureStarted();
        return;
      case 'rules':
        return p.openRules();
      case 'settings':
        await focusChat();
        p.postSettings();
        p.postKb();
        return p.post({ type: 'showSettings' });
      case 'usage':
        await focusChat();
        return p.post({ type: 'showUsage' });
      case 'accounts':
        await focusChat();
        p.post({ type: 'showAccounts' });
        return p.refreshProviders();
      case 'login':
        return p.login(m.id);
      case 'toggleProvider':
        return p.setProviderEnabled(m.id, m.on === 'true');
      case 'install':
        return p.install(m.id);
    }
  }

  html(webview, media) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const css1 = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const css2 = webview.asWebviewUri(vscode.Uri.joinPath(media, 'hub.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'hub.js'));
    const logo = webview.asWebviewUri(vscode.Uri.joinPath(media, 'logo.svg'));
    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${css1}" rel="stylesheet">
<link href="${css2}" rel="stylesheet">
</head>
<body class="hub-page" data-logo="${logo}">
<div id="hub"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

module.exports = { HubView };
