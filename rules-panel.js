'use strict';
const vscode = require('vscode');
const path = require('path');
const crypto = require('crypto');
const { quickAI, validateRulePrompt, rulesReviewPrompt, RULE_CATEGORIES } = require('./ai-quick');
const { collectUsage, suggestRulesPrompt } = require('./usage-insights');

const TEMPLATES = [
  { category: 'Comunicação', text: 'Responda sempre em português do Brasil.' },
  { category: 'Escrita', text: 'Nunca use travessão nos textos.' },
  { category: 'Comunicação', text: 'Seja direto: respostas curtas, sem enrolação.' },
  { category: 'Testes', text: 'Rode o build e os testes antes de dizer que terminou.' },
  { category: 'Git', text: 'Nunca faça commit ou push sem eu pedir.' },
  { category: 'Código', text: 'Prefira editar arquivos existentes a criar arquivos novos.' },
  { category: 'Código', text: 'Siga o padrão de código que o projeto já usa.' },
  { category: 'Segurança', text: 'Nunca coloque chaves, senhas ou tokens no código.' },
  { category: 'Design', text: 'Use os tokens e componentes do design system; não invente valores visuais soltos.' },
  { category: 'Fluxo de trabalho', text: 'Antes de uma mudança grande, mostre o plano e espere meu OK.' },
];

class RulesPanel {
  constructor(provider) {
    this.p = provider;
    this.panel = null;
  }

  get cwd() {
    return this.p.cwd();
  }

  show() {
    if (this.panel) return this.panel.reveal(vscode.ViewColumn.Active);
    const media = vscode.Uri.joinPath(this.p.context.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel('apotheosys.rules', 'Regras · Apotheosys', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media],
    });
    this.panel.iconPath = vscode.Uri.joinPath(media, 'logo.png');
    this.panel.webview.html = this.html(this.panel.webview, media);
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.post({ type: 'toast', ok: false, message: e.message })));
    this.panel.onDidDispose(() => (this.panel = null));
  }

  post(msg) {
    if (this.panel) this.panel.webview.postMessage(msg);
  }

  state() {
    const folders = vscode.workspace.workspaceFolders;
    const hasProject = !!(folders && folders.length);
    this.post({
      type: 'state',
      rules: this.p.rules.list(this.cwd),
      enabled: this.p.kbConfig().rulesOn,
      hasProject,
      projectName: hasProject ? path.basename(this.cwd) : '',
      files: { global: this.p.rules.file('global', this.cwd), project: hasProject ? this.p.rules.file('project', this.cwd) : '' },
      categories: RULE_CATEGORIES,
      templates: TEMPLATES,
      suggestions: this.p.context.globalState.get('ruleSuggestions', null),
    });
  }

  changed() {
    this.p.postKb();
  }

  async validate(text, excludeId) {
    const exes = await this.p.quickAiExes();
    const active = this.p.rules.active(this.cwd).filter((r) => r.id !== excludeId);
    return quickAI(validateRulePrompt(text, active), exes);
  }

  async onMessage(m) {
    const cwd = this.cwd;
    const R = this.p.rules;
    const busy = (key, on) => this.post({ type: 'busy', key, on });
    switch (m.type) {
      case 'ready':
        this.state();
        this.p.ensureProviders().catch(() => {});
        return;
      case 'validate': {
        const text = String(m.text || '').trim();
        if (!text) return;
        busy(m.key, true);
        try {
          const j = await this.validate(text, m.editId);
          this.post({ type: 'validated', key: m.key, text, result: j || { valida: false, motivo: 'sem resposta da IA' } });
        } catch (e) {
          this.post({ type: 'validated', key: m.key, text, result: { valida: false, motivo: `Não consegui validar agora (${e.message}).`, erro: true } });
        } finally {
          busy(m.key, false);
        }
        return;
      }
      case 'save': {
        const text = String(m.text || '').trim();
        if (!text) return;
        const category = RULE_CATEGORIES.includes(m.category) ? m.category : 'Outros';
        if (m.editId) R.update(cwd, m.editId, { text, original: m.original || text, category, updated: Date.now() });
        else R.add(cwd, { text, scope: m.scope === 'project' ? 'project' : 'global', original: m.original || text, category });
        this.post({ type: 'toast', ok: true, message: m.editId ? 'Regra atualizada. Vale a partir da próxima mensagem.' : 'Regra ativa. Vale a partir da próxima mensagem.' });
        return this.changed();
      }
      case 'suggest': {
        busy('suggest', true);
        try {
          const exes = await this.p.quickAiExes();
          const usage = collectUsage({ cwd, sessionStore: this.p.store });
          if (!usage.project.length && !usage.others.length) {
            this.post({ type: 'toast', ok: false, message: 'Ainda não tem histórico de pedidos para analisar.' });
            return;
          }
          const memories = this.p.memory.all(cwd).slice(-25).map((x) => x.text);
          const j = await quickAI(suggestRulesPrompt({ usage, rules: R.list(cwd).map((x) => x.text), memories }), exes);
          const items = ((j && j.sugestoes) || [])
            .filter((x) => x && x.regra)
            .map((x, i) => ({
              id: `s${Date.now().toString(36)}${i}`,
              text: String(x.regra).trim(),
              category: RULE_CATEGORIES.includes(x.categoria) ? x.categoria : 'Outros',
              scope: /proj/i.test(x.escopo || '') ? 'project' : 'global',
              reason: String(x.motivo || '').trim(),
            }));
          await this.p.context.globalState.update('ruleSuggestions', { at: Date.now(), basis: usage.project.length + usage.others.length, items });
          this.post({ type: 'toast', ok: true, message: items.length ? `${items.length} sugestões a partir de ${usage.project.length + usage.others.length} pedidos seus.` : 'Não achei padrões novos para virar regra.' });
        } catch (e) {
          this.post({ type: 'toast', ok: false, message: `Não consegui gerar sugestões (${e.message}).` });
        } finally {
          busy('suggest', false);
        }
        return this.state();
      }
      case 'addSuggestion':
      case 'dismissSuggestion': {
        const cur = this.p.context.globalState.get('ruleSuggestions', null);
        if (!cur) return;
        const it = cur.items.find((x) => x.id === m.id);
        if (it && m.type === 'addSuggestion') {
          const hasProject = !!(vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length);
          const scope = m.scope || (it.scope === 'project' && hasProject ? 'project' : 'global');
          R.add(cwd, { text: it.text, scope, original: it.text, category: it.category });
          this.post({ type: 'toast', ok: true, message: 'Regra ativa. Vale a partir da próxima mensagem.' });
        }
        await this.p.context.globalState.update('ruleSuggestions', { ...cur, items: cur.items.filter((x) => x.id !== m.id) });
        return this.changed();
      }
      case 'toggle':
        R.update(cwd, m.id, { enabled: !!m.enabled });
        return this.changed();
      case 'scope':
        R.update(cwd, m.id, { scope: m.scope });
        return this.changed();
      case 'category':
        R.update(cwd, m.id, { category: m.category });
        return this.changed();
      case 'move':
        R.move(cwd, m.id, m.dir);
        return this.changed();
      case 'remove': {
        const r = R.find(cwd, m.id);
        if (!r) return;
        const ok = await vscode.window.showWarningMessage(`Apagar a regra "${r.text}"?`, { modal: true }, 'Apagar');
        if (ok !== 'Apagar') return;
        R.remove(cwd, m.id);
        return this.changed();
      }
      case 'duplicate': {
        const r = R.find(cwd, m.id);
        if (!r) return;
        const to = r.scope === 'project' ? 'global' : 'project';
        R.add(cwd, { text: r.text, scope: to, original: r.original, category: r.category });
        this.post({ type: 'toast', ok: true, message: `Copiada para ${to === 'project' ? 'este projeto' : 'global'}.` });
        return this.changed();
      }
      case 'setAll': {
        await vscode.workspace.getConfiguration('apotheosys').update('rules.enabled', !!m.on, vscode.ConfigurationTarget.Global);
        return this.changed();
      }
      case 'review': {
        const active = R.active(cwd);
        if (active.length < 2) return this.post({ type: 'review', problems: [], note: 'Precisa de pelo menos duas regras ativas para comparar.' });
        busy('review', true);
        try {
          const j = await quickAI(rulesReviewPrompt(active), await this.p.quickAiExes());
          const problems = ((j && j.problemas) || []).map((pb) => ({
            tipo: pb.tipo,
            explicacao: pb.explicacao,
            sugestao: pb.sugestao,
            ids: (pb.regras || []).map((n) => active[n - 1] && active[n - 1].id).filter(Boolean),
          }));
          this.post({ type: 'review', problems, note: problems.length ? '' : 'Nenhum conflito, redundância ou regra vaga. Tudo certo.' });
        } catch (e) {
          this.post({ type: 'review', problems: [], note: `Não consegui revisar agora (${e.message}).` });
        } finally {
          busy('review', false);
        }
        return;
      }
      case 'export': {
        const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(cwd, 'apotheosys-regras.json')), filters: { JSON: ['json'] } });
        if (!uri) return;
        const data = { app: 'apotheosys', kind: 'rules', exported: new Date().toISOString(), rules: R.list(cwd).map(({ id, ...r }) => r) };
        await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(data, null, 2), 'utf8'));
        return this.post({ type: 'toast', ok: true, message: `Exportadas ${data.rules.length} regras.` });
      }
      case 'import': {
        const pick = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { JSON: ['json'] }, openLabel: 'Importar regras' });
        if (!pick || !pick.length) return;
        let data;
        try {
          data = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(pick[0])).toString('utf8'));
        } catch {
          return this.post({ type: 'toast', ok: false, message: 'Arquivo inválido.' });
        }
        const list = Array.isArray(data) ? data : data.rules || [];
        const existing = new Set(R.list(cwd).map((r) => `${r.scope}|${r.text.toLowerCase()}`));
        let n = 0;
        list.forEach((r) => {
          const text = String((r && r.text) || r || '').trim();
          const scope = r && r.scope === 'project' ? 'project' : 'global';
          if (!text || existing.has(`${scope}|${text.toLowerCase()}`)) return;
          R.add(cwd, { text, scope, original: (r && r.original) || text, category: (r && r.category) || 'Outros' });
          if (r && r.enabled === false) {
            const added = R.list(cwd).find((x) => x.text === text && x.scope === scope);
            if (added) R.update(cwd, added.id, { enabled: false });
          }
          n++;
        });
        this.post({ type: 'toast', ok: true, message: n ? `Importadas ${n} regras (repetidas foram puladas).` : 'Nada novo para importar.' });
        return this.changed();
      }
      case 'openFile': {
        const f = m.scope === 'project' ? R.file('project', cwd) : R.file('global', cwd);
        try {
          await vscode.window.showTextDocument(vscode.Uri.file(f), { preview: true });
        } catch {
          this.post({ type: 'toast', ok: false, message: 'Esse arquivo ainda não existe (é criado na primeira regra).' });
        }
        return;
      }
    }
  }

  html(webview, media) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const css1 = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const css2 = webview.asWebviewUri(vscode.Uri.joinPath(media, 'rules.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'rules.js'));
    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${css1}" rel="stylesheet">
<link href="${css2}" rel="stylesheet">
<title>Regras</title>
</head>
<body class="rules-page">
<div id="app"></div>
<div id="toast" hidden></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

module.exports = { RulesPanel };
