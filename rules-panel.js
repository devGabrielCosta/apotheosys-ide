'use strict';
const vscode = require('vscode');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { quickAI, validateRulePrompt, rulesReviewPrompt, RULE_CATEGORIES } = require('./ai-quick');
const { collectUsage, suggestRulesPrompt } = require('./usage-insights');
const { normalize } = require('./knowledge');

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
    this.validateSeq = new Map();
  }

  get cwd() {
    return this.p.cwd();
  }

  hasProject() {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || !folders.length) return false;
    const first = folders[0].uri && folders[0].uri.fsPath;
    if (!first) return false;
    return path.resolve(first).toLowerCase() !== path.resolve(os.homedir()).toLowerCase();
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
    this.panel.onDidDispose(() => {
      this.panel = null;
      this.validateSeq.clear();
    });
  }

  post(msg) {
    if (this.panel) this.panel.webview.postMessage(msg);
  }

  state() {
    const hasProject = this.hasProject();
    this.post({
      type: 'state',
      rules: this.p.rules.list(hasProject ? this.cwd : null),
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
    const active = this.p.rules.active(this.hasProject() ? this.cwd : null).filter((r) => r.id !== excludeId);
    return quickAI(validateRulePrompt(text, active), exes);
  }

  async onMessage(m) {
    if (!m || typeof m !== 'object' || typeof m.type !== 'string') return;
    const hasProject = this.hasProject();
    const cwd = hasProject ? this.cwd : null;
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
        const vKey = String(m.key || 'default');
        const seq = (this.validateSeq.get(vKey) || 0) + 1;
        this.validateSeq.set(vKey, seq);
        busy(m.key, true);
        try {
          const j = await this.validate(text, m.editId);
          if (this.validateSeq.get(vKey) !== seq) return;
          this.post({ type: 'validated', key: m.key, text, result: j || { valida: false, motivo: 'sem resposta da IA' } });
        } catch (e) {
          if (this.validateSeq.get(vKey) !== seq) return;
          this.post({ type: 'validated', key: m.key, text, result: { valida: false, motivo: `Não consegui validar agora (${e.message}).`, erro: true } });
        } finally {
          if (this.validateSeq.get(vKey) === seq) busy(m.key, false);
        }
        return;
      }
      case 'save': {
        const text = String(m.text || '').trim();
        if (!text) {
          this.post({ type: 'toast', ok: false, message: 'Escreva o texto da regra antes de salvar.' });
          return;
        }
        const category = RULE_CATEGORIES.includes(m.category) ? m.category : 'Outros';
        const wantedProject = m.scope === 'project';
        const scope = wantedProject && hasProject ? 'project' : 'global';
        if (m.editId) {
          R.update(cwd, m.editId, { text, original: m.original || text, category, updated: Date.now() });
        } else {
          const added = R.add(cwd, { text, scope, original: m.original || text, category });
          if (added && added.duplicate) {
            this.post({ type: 'toast', ok: false, message: 'Esta regra já existe.' });
            return this.state();
          }
        }
        const msg =
          !m.editId && wantedProject && !hasProject
            ? 'Sem pasta de projeto aberta: regra salva como global.'
            : m.editId
              ? 'Regra atualizada. Vale a partir da próxima mensagem.'
              : 'Regra ativa. Vale a partir da próxima mensagem.';
        this.post({ type: 'toast', ok: true, message: msg });
        return this.changed();
      }
      case 'suggest': {
        busy('suggest', true);
        try {
          const exes = await this.p.quickAiExes();
          const usage = collectUsage({ cwd: this.cwd, sessionStore: this.p.store });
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
          const requested = m.scope || it.scope;
          const wantedProject = requested === 'project';
          const scope = wantedProject && hasProject ? 'project' : 'global';
          const added = R.add(cwd, { text: it.text, scope, original: it.text, category: it.category });
          if (added && added.duplicate) {
            this.post({ type: 'toast', ok: false, message: 'Esta regra já existe.' });
          } else {
            const msg = wantedProject && !hasProject
              ? 'Sem pasta de projeto aberta: regra salva como global. Vale a partir da próxima mensagem.'
              : 'Regra ativa. Vale a partir da próxima mensagem.';
            this.post({ type: 'toast', ok: true, message: msg });
          }
        }
        await this.p.context.globalState.update('ruleSuggestions', { ...cur, items: cur.items.filter((x) => x.id !== m.id) });
        return this.changed();
      }
      case 'toggle':
        R.update(cwd, m.id, { enabled: !!m.enabled });
        return this.changed();
      case 'scope': {
        if (m.scope === 'project' && !hasProject) {
          this.post({ type: 'toast', ok: false, message: 'Abra uma pasta de projeto para mover regras para o escopo do projeto.' });
          return this.state();
        }
        const nextScope = m.scope === 'project' ? 'project' : 'global';
        R.update(cwd, m.id, { scope: nextScope });
        return this.changed();
      }
      case 'category':
        R.update(cwd, m.id, { category: RULE_CATEGORIES.includes(m.category) ? m.category : 'Outros' });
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
        if (to === 'project' && !hasProject) {
          this.post({ type: 'toast', ok: false, message: 'Abra uma pasta de projeto para copiar regras para o escopo do projeto.' });
          return;
        }
        const added = R.add(cwd, { text: r.text, scope: to, original: r.original, category: r.category });
        if (added && added.duplicate) {
          this.post({ type: 'toast', ok: false, message: 'Esta regra já existe nesse escopo.' });
          return;
        }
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
        const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(this.cwd, 'apotheosys-regras.json')), filters: { JSON: ['json'] } });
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
        if (!data || typeof data !== 'object' || !Array.isArray(data.rules)) {
          return this.post({ type: 'toast', ok: false, message: 'Arquivo inválido: esperado JSON com a lista "rules".' });
        }
        const existing = new Set(R.list(cwd).map((r) => `${r.scope}|${normalize(r.text)}`));
        let n = 0;
        let fallbackGlobal = 0;
        data.rules.forEach((r) => {
          const rawText = typeof r === 'string' ? r : r && typeof r.text === 'string' ? r.text : '';
          const text = rawText.trim();
          if (!text) return;
          const wantedProject = !!(r && typeof r === 'object' && r.scope === 'project');
          const scope = wantedProject && hasProject ? 'project' : 'global';
          if (wantedProject && !hasProject) fallbackGlobal++;
          const key = `${scope}|${normalize(text)}`;
          if (existing.has(key)) return;
          existing.add(key);
          const category = r && typeof r === 'object' && RULE_CATEGORIES.includes(r.category) ? r.category : 'Outros';
          const original = r && typeof r === 'object' && typeof r.original === 'string' && r.original.trim() ? r.original.trim() : text;
          const added = R.add(cwd, { text, scope, original, category });
          if (added && !added.duplicate) {
            if (r && typeof r === 'object' && r.enabled === false) R.update(cwd, added.id, { enabled: false });
            n++;
          }
        });
        const suffix = fallbackGlobal && !hasProject ? ' Regras de projeto entraram como globais por não haver pasta aberta.' : '';
        this.post({ type: 'toast', ok: true, message: n ? `Importadas ${n} regras (repetidas foram puladas).${suffix}` : 'Nada novo para importar.' });
        return this.changed();
      }
      case 'openFile': {
        if (m.scope === 'project' && !hasProject) {
          this.post({ type: 'toast', ok: false, message: 'Abra uma pasta de projeto para abrir o arquivo de regras do projeto.' });
          return;
        }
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
    const tokensUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'shared', 'tokens.css'));
    const utilsUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'shared', 'utils.js'));
    const css1 = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const css2 = webview.asWebviewUri(vscode.Uri.joinPath(media, 'rules.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'rules.js'));
    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${tokensUri}">
<link href="${css1}" rel="stylesheet">
<link href="${css2}" rel="stylesheet">
<title>Regras</title>
</head>
<body class="rules-page">
<div id="app"></div>
<div id="toast" hidden></div>
<script nonce="${nonce}" src="${utilsUri}"></script>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

module.exports = { RulesPanel };
