'use strict';
// Roda DENTRO da IDE (extension host), chamado por test/integration/run.js.
// As webviews não expõem o DOM para cá; o teste cobre o que a API do VS Code alcança:
// ativação, comandos, vistas e abas abrindo sem erro, e o diagnóstico sem segredos.
const fs = require('fs');
const vscode = require('vscode');

const EXT_ID = 'matheus-local.apotheosys';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`esperei ${ms} ms por: ${label}`);
    await wait(200);
  }
}

function tabsOf(pred) {
  return vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(pred);
}

const CASES = [
  [
    'a extensão ativa sem erro',
    async () => {
      const ext = vscode.extensions.getExtension(EXT_ID);
      if (!ext) throw new Error(`extensão ${EXT_ID} não encontrada`);
      await ext.activate();
      if (!ext.isActive) throw new Error('não ativou');
    },
  ],
  [
    'os comandos principais estão registrados',
    async () => {
      const all = await vscode.commands.getCommands(true);
      const want = ['apotheosys.focus', 'apotheosys.gitGraph', 'apotheosys.diagnostics', 'apotheosys.spendReport', 'apotheosys.whatsNew', 'apotheosys.checkForUpdate', 'apotheosys.openInEditor', 'apotheosys.newChat', 'apotheosys.openSideViewTab', 'apotheosys.usage'];
      const missing = want.filter((c) => !all.includes(c));
      if (missing.length) throw new Error(`faltam: ${missing.join(', ')}`);
    },
  ],
  [
    'a Central (barra lateral) abre',
    async () => {
      await vscode.commands.executeCommand('apotheosys.hub.focus');
    },
  ],
  [
    'o chat abre na lateral',
    async () => {
      await vscode.commands.executeCommand('apotheosys.focus');
      // a aba abrir não basta: o script do chat precisa rodar até o fim e mandar "ready"
      const api = vscode.extensions.getExtension(EXT_ID).exports;
      await waitFor(() => api && api.webviewsReady() > 0, 20000, 'o script do chat carregar (ready)');
    },
  ],
  [
    'uma seção da Central abre em aba',
    async () => {
      await vscode.commands.executeCommand('apotheosys.openSideViewTab', 'agents');
      await waitFor(() => tabsOf((t) => /Agentes/.test(t.label)).length, 10000, 'aba Agentes');
    },
  ],
  [
    'o chat abre no editor',
    async () => {
      await vscode.commands.executeCommand('apotheosys.openInEditor');
      await waitFor(() => tabsOf((t) => t.input instanceof vscode.TabInputWebview && /Apotheosys/i.test(t.label)).length, 10000, 'aba do chat');
    },
  ],
  [
    'o Git Graph abre',
    async () => {
      await vscode.commands.executeCommand('apotheosys.gitGraph');
      await waitFor(() => tabsOf((t) => /git/i.test(t.label)).length, 10000, 'aba do Git Graph');
    },
  ],
  [
    'o diagnóstico abre e não leva e-mail nem a pasta do usuário',
    async () => {
      let cmdError = null;
      vscode.commands.executeCommand('apotheosys.diagnostics').then(null, (e) => (cmdError = e));
      const doc = await waitFor(
        () => {
          if (cmdError) throw new Error(`o comando falhou: ${cmdError && cmdError.stack ? cmdError.stack : cmdError}`);
          return vscode.workspace.textDocuments.find((d) => /diagnostico-.*\.md$/.test(d.fileName));
        },
        60000,
        'documento do diagnóstico'
      );
      const text = doc.getText();
      for (const sec of ['Versões', 'IAs', 'Configurações', 'Log']) if (!text.includes(sec)) throw new Error(`seção "${sec}" ausente`);
      if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(text)) throw new Error('tem e-mail no diagnóstico');
      if (/[A-Za-z]:\\Users\\[^\\~\s]+/i.test(text)) throw new Error('tem caminho da pasta do usuário');
      try {
        fs.unlinkSync(doc.fileName);
      } catch {}
    },
  ],
  [
    'as novidades da versão abrem com o trecho do CHANGELOG',
    async () => {
      let cmdError = null;
      vscode.commands.executeCommand('apotheosys.whatsNew').then(null, (e) => (cmdError = e));
      const doc = await waitFor(
        () => {
          if (cmdError) throw new Error(`o comando falhou: ${cmdError && cmdError.stack ? cmdError.stack : cmdError}`);
          return vscode.workspace.textDocuments.find((d) => /novidades-.*\.md$/.test(d.fileName));
        },
        30000,
        'documento das novidades'
      );
      if (!/O que há de novo no Apotheosys \d/.test(doc.getText())) throw new Error('sem título');
      if (/não tem notas no CHANGELOG/.test(doc.getText())) throw new Error('não achou o trecho do CHANGELOG');
    },
  ],
];

async function run() {
  const results = [];
  for (const [name, fn] of CASES) {
    try {
      await fn();
      results.push({ name, ok: true });
    } catch (e) {
      results.push({ name, ok: false, error: e && e.message ? e.message : String(e) });
    }
  }
  fs.writeFileSync(process.env.APO_UI_RESULT, JSON.stringify({ results }));
  // a IDE fecha quando run() termina; o run.js lê o resultado
}

module.exports = { run };
