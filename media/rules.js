(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');
  const toastEl = document.getElementById('toast');
  const post = (m) => vscode.postMessage(m);
  const U = window.ApoUtils || {};
  const esc = U.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]));
  const cssEsc = U.cssEsc || ((s) => String(s == null ? '' : s).replace(/([^\w-])/g, '\\$1'));
  const norm = U.normText || ((s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));

  let S = null;
  const saved = vscode.getState() || {};
  const ui = {
    q: saved.q || '',
    status: saved.status || 'all',
    scope: saved.scope || 'all',
    cat: saved.cat || '',
    newScope: saved.newScope || 'project',
    draft: '',
    preview: null,
    busy: {},
    editing: {},
    review: null,
    reviewNote: '',
  };

  function keep() {
    vscode.setState({ q: ui.q, status: ui.status, scope: ui.scope, cat: ui.cat, newScope: ui.newScope });
  }

  let toastTimer = null;
  let searchTimer = null;
  function toast(message, ok) {
    toastEl.textContent = message;
    toastEl.className = ok === false ? 'no' : 'ok';
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), 3500);
  }

  function hasActiveFilter() {
    return Boolean(ui.q.trim() || ui.status !== 'all' || ui.scope !== 'all' || ui.cat);
  }

  function catSelect(value, attrs, label) {
    return `<select class="cat-select" aria-label="${esc(label || 'Categoria da regra')}" ${attrs}>${S.categories
      .map((c) => `<option value="${esc(c)}"${c === value ? ' selected' : ''}>${esc(c)}</option>`)
      .join('')}</select>`;
  }

  function seg(name, current, options) {
    return `<div class="seg">${options
      .map(
        ([v, label, dis]) =>
          `<button type="button" class="seg-btn${current === v ? ' on' : ''}" data-seg="${esc(name)}" data-v="${esc(v)}"${dis ? ' disabled' : ''}>${esc(label)}</button>`
      )
      .join('')}</div>`;
  }

  function problemsFor(id) {
    return (ui.review || []).filter((p) => Array.isArray(p.ids) && p.ids.includes(id));
  }

  const TIPO = { conflito: 'Conflito', redundante: 'Redundante', vaga: 'Vaga' };

  function previewHtml(pv, key, scopeLabel) {
    const r = pv.result || {};
    const conflicts = (r.conflita_com || []).length;
    const eKey = esc(key);
    if (!r.valida) {
      if (r.erro) {
        return (
          `<div class="pv bad" role="status"><div class="pv-head">Não deu para validar agora</div><div class="pv-why">${esc(r.motivo || 'A IA de validação não respondeu.')}</div>` +
          `<div class="pv-actions"><button type="button" class="btn small primary" data-act="retryValidate" data-key="${eKey}">Tentar de novo</button>` +
          `<button type="button" class="btn small" data-act="forceSave" data-key="${eKey}">Salvar sem validar</button>` +
          `<button type="button" class="btn small" data-act="dismiss" data-key="${eKey}">Voltar e editar</button></div></div>`
        );
      }
      return (
        `<div class="pv bad" role="status"><div class="pv-head">A IA não aprovou</div><div class="pv-why">${esc(r.motivo || '')}</div>` +
        `<div class="pv-actions"><button type="button" class="btn small" data-act="dismiss" data-key="${eKey}">Voltar e editar</button>` +
        `<button type="button" class="btn small" data-act="forceSave" data-key="${eKey}">Salvar mesmo assim</button></div></div>`
      );
    }
    return (
      `<div class="pv good"><div class="pv-head">Sugestão da IA${scopeLabel ? ` · ${esc(scopeLabel)}` : ''}</div>` +
      `<textarea class="pv-text" data-pv="${eKey}" rows="2" aria-label="Texto sugerido pela IA">${esc(pv.edited != null ? pv.edited : r.regra || pv.text)}</textarea>` +
      `<div class="pv-meta"><span>Categoria</span>${catSelect(pv.category || r.categoria || 'Outros', `data-pvcat="${eKey}"`, 'Categoria da sugestão')}</div>` +
      (conflicts ? `<div class="pv-warn">Pode conflitar com ${conflicts} regra(s) já ativa(s). Confira na lista ou rode a revisão.</div>` : '') +
      `<div class="pv-why">${esc(r.motivo || '')}</div>` +
      `<div class="pv-actions"><button type="button" class="btn small primary" data-act="savePreview" data-key="${eKey}">Salvar regra</button>` +
      `<button type="button" class="btn small" data-act="saveOriginal" data-key="${eKey}" title="${esc(pv.text)}">Usar o meu texto</button>` +
      `<button type="button" class="btn small" data-act="dismiss" data-key="${eKey}">Descartar</button></div></div>`
    );
  }

  function ruleCard(r, idx, total, filteredMode) {
    const on = r.enabled !== false;
    const ed = ui.editing[r.id];
    const pbs = problemsFor(r.id);
    const key = 'edit:' + r.id;
    const busy = ui.busy[key];
    const eid = esc(r.id);
    const scopeCls = r.scope === 'project' ? 'project' : 'global';
    const nextScope = scopeCls === 'project' ? 'global' : 'project';
    const noProj = !S.hasProject;
    const cantSwitchScope = noProj && nextScope === 'project';
    const cantDuplicate = noProj;
    const moveUpDis = filteredMode || idx === 0;
    const moveDownDis = filteredMode || idx === total - 1;
    const moveUpTitle = filteredMode ? 'Limpe os filtros para reordenar' : 'Subir (mais prioridade)';
    const moveDownTitle = filteredMode ? 'Limpe os filtros para reordenar' : 'Descer';

    let body;
    if (ed && ed.preview) {
      body = previewHtml(ed.preview, key);
    } else if (ed) {
      body =
        `<textarea class="edit-text" data-edit="${eid}" rows="2" aria-label="Editar texto da regra">${esc(ed.text)}</textarea>` +
        `<div class="pv-actions"><button type="button" class="btn small primary" data-act="revalidate" data-id="${eid}"${busy ? ' disabled' : ''}>${busy ? '<span class="spin"></span> Validando…' : 'Validar e salvar'}</button>` +
        `<button type="button" class="btn small" data-act="cancelEdit" data-id="${eid}">Cancelar</button></div>`;
    } else {
      body =
        `<div class="r-text" tabindex="0" role="button" aria-label="Editar regra" data-act="startEdit" data-id="${eid}" title="Clique para editar">${esc(r.text)}</div>` +
        (r.original && r.original !== r.text ? `<div class="r-orig">você escreveu: “${esc(r.original)}”</div>` : '');
    }

    return (
      `<div class="r-card${on ? '' : ' off'}${pbs.length ? ' flagged' : ''}" id="rule-${eid}">` +
      `<div class="r-prio"><button type="button" class="mv" data-act="move" data-id="${eid}" data-dir="-1"${moveUpDis ? ' disabled' : ''} title="${esc(moveUpTitle)}" aria-label="Subir prioridade">▲</button>` +
      `<span>${idx + 1}</span><button type="button" class="mv" data-act="move" data-id="${eid}" data-dir="1"${moveDownDis ? ' disabled' : ''} title="${esc(moveDownTitle)}" aria-label="Descer prioridade">▼</button></div>` +
      `<button type="button" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${on ? 'Desligar regra' : 'Ligar regra'}" class="switch${on ? ' on' : ''}" data-act="toggle" data-id="${eid}" data-on="${on}" title="${on ? 'Desligar' : 'Ligar'}"><span></span></button>` +
      `<div class="r-main">${body}` +
      (pbs.length ? `<div class="r-flags">${pbs.map((p) => `<span class="flag ${esc(p.tipo)}">${esc(TIPO[p.tipo] || p.tipo)}</span>`).join('')}</div>` : '') +
      `<div class="r-meta">${catSelect(r.category || 'Outros', `data-cat="${eid}"`)}` +
      `<button type="button" class="scope-badge ${scopeCls} clickable" data-act="scope" data-id="${eid}" data-to="${nextScope}"${cantSwitchScope ? ' disabled' : ''} title="${cantSwitchScope ? 'Abra uma pasta no VS Code para mover para o projeto' : 'Mover para ' + (scopeCls === 'project' ? 'global' : 'este projeto')}">${scopeCls === 'project' ? 'Projeto' : 'Global'}</button>` +
      (r.created ? `<span class="r-date">${esc(new Date(r.updated || r.created).toLocaleDateString('pt-BR'))}</span>` : '') +
      `<span class="grow"></span><button type="button" class="linkbtn" data-act="duplicate" data-id="${eid}"${cantDuplicate ? ' disabled' : ''} title="${cantDuplicate ? 'Abra uma pasta no VS Code para copiar para o projeto' : 'Criar uma cópia no outro escopo'}">copiar para ${scopeCls === 'project' ? 'global' : 'projeto'}</button>` +
      `<button type="button" class="x" data-act="remove" data-id="${eid}" title="Apagar" aria-label="Apagar regra">×</button></div></div></div>`
    );
  }

  function filtered(scope) {
    const q = norm(ui.q);
    return S.rules.filter((r) => {
      if (r.scope !== scope) return false;
      if (ui.status === 'on' && r.enabled === false) return false;
      if (ui.status === 'off' && r.enabled !== false) return false;
      if (ui.cat && (r.category || 'Outros') !== ui.cat) return false;
      if (q && !norm(`${r.text} ${r.original || ''} ${r.category || ''}`).includes(q)) return false;
      return true;
    });
  }

  function group(scope, title, sub) {
    if (ui.scope !== 'all' && ui.scope !== scope) return '';
    if (scope === 'project' && !S.hasProject) {
      return `<section class="r-group"><div class="g-head"><b>${esc(title)}</b></div><div class="empty">Abra uma pasta no VS Code para ter regras de projeto.</div></section>`;
    }
    const all = S.rules.filter((r) => r.scope === scope);
    const idxById = new Map();
    for (let i = 0; i < all.length; i++) idxById.set(all[i].id, i);
    const list = filtered(scope);
    const filteredOut = all.length !== list.length;
    const activeFilter = hasActiveFilter();
    return (
      `<section class="r-group"><div class="g-head"><b>${esc(title)}</b><span class="g-sub">${esc(sub)}</span><span class="grow"></span>` +
      `<span class="g-count">${list.length}${filteredOut ? ` de ${all.length}` : ''}</span><button type="button" class="linkbtn" data-act="openFile" data-scope="${esc(scope)}">abrir arquivo</button></div>` +
      (list.length
        ? list.map((r) => ruleCard(r, idxById.get(r.id), all.length, activeFilter)).join('')
        : `<div class="empty">${all.length ? 'Nenhuma regra com esse filtro.' : 'Nenhuma regra aqui ainda.'}</div>`) +
      '</section>'
    );
  }

  function renderGroupsHtml() {
    return group('project', 'Este projeto', S.projectName || '') + group('global', 'Global', 'vale em todos os projetos');
  }

  function renderListOnly() {
    if (!S) return;
    const container = document.getElementById('rulesList');
    if (container) {
      container.innerHTML = renderGroupsHtml();
    } else {
      render();
    }
  }

  function render() {
    if (!S) return;
    if (!S.hasProject && ui.newScope === 'project') ui.newScope = 'global';
    const active = S.rules.filter((r) => r.enabled !== false);
    const proj = S.rules.filter((r) => r.scope === 'project').length;
    const glob = S.rules.length - proj;
    const usedCats = [...new Set(S.rules.map((r) => r.category || 'Outros'))];
    const ae = document.activeElement;
    const focusKey = ae && ae.dataset ? ae.dataset.input || ae.dataset.pv || ae.dataset.edit : '';
    let focusSig = '';
    if (!focusKey && ae && app.contains(ae) && U.focusSignature) {
      try {
        focusSig = U.focusSignature(ae);
      } catch {
        focusSig = '';
      }
    }
    const selStart = ae && typeof ae.selectionStart === 'number' ? ae.selectionStart : null;
    const selEnd = ae && typeof ae.selectionEnd === 'number' ? ae.selectionEnd : selStart;

    let h =
      `<header class="r-header"><div class="r-title"><h1>Regras</h1><p>O que o orquestrador e todos os agentes são obrigados a seguir.</p></div>` +
      `<div class="r-stats"><span><b>${active.length}</b> ativas</span><span><b>${proj}</b> do projeto</span><span><b>${glob}</b> globais</span></div>` +
      `<div class="r-master"><span>${S.enabled ? 'Regras ligadas' : 'Regras desligadas'}</span><button type="button" role="switch" aria-checked="${S.enabled ? 'true' : 'false'}" aria-label="${S.enabled ? 'Desligar todas as regras' : 'Ligar todas as regras'}" class="switch${S.enabled ? ' on' : ''}" data-act="master"><span></span></button></div></header>`;
    if (!S.enabled) h += '<div class="banner-off">As regras estão desligadas: nenhuma é enviada aos agentes. Ligue no botão acima.</div>';

    h += '<main class="r-grid"><div class="r-left">';
    const sc = !S.hasProject ? 'global' : ui.newScope;
    h +=
      `<div class="card"><div class="card-h">Nova regra</div>` +
      `<textarea class="new-text" data-input="new" rows="3" aria-label="Texto da nova regra" placeholder="Escreva em texto livre. Ex.: não quero que mexam no package.json sem me avisar">${esc(ui.draft)}</textarea>` +
      `<div class="row">${seg('newScope', sc, [
        ['project', S.hasProject ? `Este projeto${S.projectName ? ' (' + S.projectName + ')' : ''}` : 'Este projeto', !S.hasProject],
        ['global', 'Global'],
      ])}<span class="grow"></span>` +
      `<button type="button" class="btn primary" data-act="validateNew"${ui.busy.new ? ' disabled' : ''}>${ui.busy.new ? '<span class="spin"></span> Validando…' : 'Validar com IA'}</button></div>` +
      (ui.preview ? previewHtml(ui.preview, 'new', sc === 'project' ? 'este projeto' : 'global') : '') +
      `<div class="hint">A IA confere se a regra é clara e aplicável, se não briga com as outras, e reescreve de forma objetiva. Você decide se salva a versão dela ou a sua. Atalho: Ctrl+Enter valida.</div></div>`;

    const sg = S.suggestions;
    h += `<div class="card sugg"><div class="card-h">Sugestões para você<span class="grow"></span><button type="button" class="btn small" data-act="suggest"${ui.busy.suggest ? ' disabled' : ''}>${ui.busy.suggest ? '<span class="spin"></span> Analisando…' : sg ? 'Gerar de novo' : 'Gerar'}</button></div>`;
    if (sg && Array.isArray(sg.items) && sg.items.length) {
      h += sg.items
        .map((s) => {
          const sScope = !S.hasProject ? 'global' : s.scope === 'project' ? 'project' : 'global';
          const sid = esc(s.id);
          return (
            `<div class="sg"><div class="sg-text">${esc(s.text)}</div><div class="sg-why">${esc(s.reason)}</div>` +
            `<div class="sg-meta"><span class="scope-badge ${sScope}">${sScope === 'project' ? 'Projeto' : 'Global'}</span><span class="sg-cat">${esc(s.category)}</span><span class="grow"></span>` +
            `<button type="button" class="btn small primary" data-act="addSuggestion" data-id="${sid}">Adicionar</button><button type="button" class="x" data-act="dismissSuggestion" data-id="${sid}" title="Dispensar" aria-label="Dispensar sugestão">×</button></div></div>`
          );
        })
        .join('');
      const when = Number(sg.at) ? new Date(Number(sg.at)).toLocaleString('pt-BR') : '';
      h += `<div class="hint">Geradas${when ? ' ' + esc(when) : ''} a partir de ${Number(sg.basis) || 0} pedidos seus.</div>`;
    } else {
      h += `<div class="hint">${sg ? 'Você já usou ou dispensou todas as sugestões. Gere de novo quando tiver mais conversas.' : 'A IA lê seus pedidos recentes no Claude Code e no Apotheosys, acha o que você vive repetindo ou corrigindo e propõe regras para isso. Fica tudo entre o seu computador e a sua própria IA.'}</div>`;
    }
    h += '</div>';

    const existingNorms = new Set(S.rules.map((r) => norm(r.text)));
    const tplHtml = S.templates
      .map((t, i) => ({ t, i }))
      .filter(({ t }) => !existingNorms.has(norm(t.text)))
      .map(({ t, i }) => `<button type="button" class="tpl" data-act="template" data-i="${i}" title="${esc(t.category)}">${esc(t.text)}</button>`)
      .join('');
    h += `<div class="card"><div class="card-h">Modelos prontos<span class="grow"></span><span class="hint">clique e já entra, sem validar</span></div><div class="tpls">${
      tplHtml || '<div class="hint">Você já usa todos os modelos.</div>'
    }</div></div>`;

    const ruleById = new Map();
    const scopePosById = new Map();
    const scopeCounts = { project: 0, global: 0 };
    S.rules.forEach((r) => {
      ruleById.set(r.id, r);
      const k = r.scope === 'project' ? 'project' : 'global';
      scopeCounts[k] += 1;
      scopePosById.set(r.id, scopeCounts[k]);
    });

    h += `<div class="card"><div class="card-h">Revisão do conjunto<span class="grow"></span><button type="button" class="btn small" data-act="review"${ui.busy.review ? ' disabled' : ''}>${ui.busy.review ? '<span class="spin"></span> Revisando…' : 'Checar conflitos'}</button></div>`;
    if (ui.review && ui.review.length) {
      h += ui.review
        .map(
          (p, i) =>
            `<div class="pb"><div class="pb-head"><span class="flag ${esc(p.tipo)}">${esc(TIPO[p.tipo] || p.tipo)}</span>${(p.ids || [])
              .map((id) => {
                const r = ruleById.get(id);
                return r
                  ? `<button type="button" class="linkbtn" data-act="jump" data-id="${esc(id)}">#${scopePosById.get(id)} ${r.scope === 'project' ? 'projeto' : 'global'}</button>`
                  : '';
              })
              .join('')}</div><div class="pb-text">${esc(p.explicacao)}</div>` +
            (p.sugestao ? `<div class="pb-sug">Sugestão: ${esc(p.sugestao)}</div><button type="button" class="linkbtn" data-act="useSuggestion" data-i="${i}">usar sugestão como nova regra</button>` : '') +
            '</div>'
        )
        .join('');
    } else {
      h += `<div class="hint">${esc(ui.reviewNote || 'A IA lê todas as regras ativas e aponta conflitos, repetições e regras vagas demais para aplicar.')}</div>`;
    }
    h += '</div>';

    h +=
      `<div class="card"><div class="card-h">Arquivos</div><div class="hint">Global: ${esc(S.files.global)}</div>${S.files.project ? `<div class="hint">Projeto: ${esc(S.files.project)} (pode versionar no git para o time usar as mesmas regras)</div>` : ''}` +
      `<div class="row"><button type="button" class="btn small" data-act="import">Importar JSON</button><button type="button" class="btn small" data-act="export">Exportar JSON</button></div></div>`;
    h += '</div>';

    h +=
      '<div class="r-right"><div class="toolbar">' +
      `<input class="search" data-input="q" placeholder="Buscar regras…" aria-label="Buscar regras" value="${esc(ui.q)}">` +
      seg('status', ui.status, [
        ['all', 'Todas'],
        ['on', 'Ligadas'],
        ['off', 'Desligadas'],
      ]) +
      seg('scope', ui.scope, [
        ['all', 'Todos'],
        ['project', 'Projeto'],
        ['global', 'Global'],
      ]) +
      `<select class="cat-select" data-filtercat aria-label="Filtrar por categoria"><option value="">Todas as categorias</option>${usedCats
        .map((c) => `<option value="${esc(c)}"${c === ui.cat ? ' selected' : ''}>${esc(c)}</option>`)
        .join('')}</select>` +
      '</div>' +
      '<div class="prio-hint">Ordem = prioridade. Em conflito, regra do projeto vence a global e a de cima vence a de baixo.</div>' +
      `<div id="rulesList">${renderGroupsHtml()}</div>` +
      '</div></main>';

    const scrollY = window.scrollY;
    app.innerHTML = h;
    window.scrollTo(0, scrollY);
    if (focusKey) {
      const k = cssEsc(focusKey);
      const elx = app.querySelector(`[data-input="${k}"],[data-pv="${k}"],[data-edit="${k}"]`);
      if (elx) {
        elx.focus();
        if (selStart != null && elx.setSelectionRange) {
          elx.setSelectionRange(selStart, selEnd != null ? selEnd : selStart);
        }
      }
    } else if (focusSig) {
      let again = null;
      try {
        again = app.querySelector(focusSig);
      } catch {
        again = null;
      }
      if (again && !again.disabled) again.focus({ preventScroll: true });
    }
  }

  function validateNew() {
    const text = ui.draft.trim();
    if (!text) return;
    ui.preview = null;
    post({ type: 'validate', key: 'new', text });
  }

  function revalidateEdit(id) {
    const ed = ui.editing[id];
    if (!ed || !ed.text.trim()) return;
    post({ type: 'validate', key: 'edit:' + id, text: ed.text.trim(), editId: id });
  }

  function savePreview(key, useOriginal) {
    if (key === 'new') {
      const pv = ui.preview;
      if (!pv) return;
      const r = pv.result || {};
      const text = String(useOriginal ? pv.text : pv.edited != null ? pv.edited : r.regra || pv.text || '').trim();
      if (!text) {
        toast('Escreva o texto da regra antes de salvar.', false);
        return;
      }
      const scope = !S.hasProject ? 'global' : ui.newScope;
      post({ type: 'save', text, original: pv.text, scope, category: pv.category || r.categoria || 'Outros' });
      ui.preview = null;
      ui.draft = '';
    } else {
      const id = key.slice(5);
      const ed = ui.editing[id];
      if (!ed || !ed.preview) return;
      const r = ed.preview.result || {};
      const text = String(useOriginal ? ed.preview.text : ed.preview.edited != null ? ed.preview.edited : r.regra || ed.preview.text || '').trim();
      if (!text) {
        toast('Escreva o texto da regra antes de salvar.', false);
        return;
      }
      const rule = S.rules.find((x) => x.id === id);
      post({ type: 'save', editId: id, text, original: ed.preview.text, category: ed.preview.category || r.categoria || (rule && rule.category) || 'Outros' });
      delete ui.editing[id];
    }
    render();
  }

  function startEdit(id) {
    if (!S) return;
    const r = S.rules.find((x) => x.id === id);
    if (!r) return;
    ui.editing[id] = { text: r.text };
    render();
    const ta = app.querySelector(`[data-edit="${cssEsc(id)}"]`);
    if (ta) ta.focus();
  }

  function jumpToRule(id) {
    let elx = document.getElementById('rule-' + id);
    if (!elx && hasActiveFilter()) {
      ui.q = '';
      ui.status = 'all';
      ui.scope = 'all';
      ui.cat = '';
      keep();
      render();
      elx = document.getElementById('rule-' + id);
    }
    if (elx) {
      elx.scrollIntoView({ behavior: 'smooth', block: 'center' });
      elx.classList.add('pulse');
      setTimeout(() => elx.classList.remove('pulse'), 1500);
    }
  }

  app.addEventListener('input', (e) => {
    const d = e.target.dataset;
    if (!d) return;
    if (d.input === 'new') ui.draft = e.target.value;
    else if (d.input === 'q') {
      ui.q = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        keep();
        renderListOnly();
      }, 120);
    } else if (d.pv) {
      if (d.pv === 'new' && ui.preview) ui.preview.edited = e.target.value;
      else if (ui.editing[d.pv.slice(5)] && ui.editing[d.pv.slice(5)].preview) ui.editing[d.pv.slice(5)].preview.edited = e.target.value;
    } else if (d.edit && ui.editing[d.edit]) {
      ui.editing[d.edit].text = e.target.value;
    }
  });

  app.addEventListener('change', (e) => {
    const d = e.target.dataset;
    if (!d) return;
    if (d.cat) post({ type: 'category', id: d.cat, category: e.target.value });
    else if (d.filtercat !== undefined) {
      ui.cat = e.target.value;
      keep();
      render();
    } else if (d.pvcat) {
      if (d.pvcat === 'new' && ui.preview) ui.preview.category = e.target.value;
      else if (ui.editing[d.pvcat.slice(5)] && ui.editing[d.pvcat.slice(5)].preview) {
        ui.editing[d.pvcat.slice(5)].preview.category = e.target.value;
      }
    }
  });

  app.addEventListener('keydown', (e) => {
    const d = e.target.dataset || {};
    if (d.input === 'new' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      validateNew();
      return;
    }
    if (d.edit) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        revalidateEdit(d.edit);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        delete ui.editing[d.edit];
        render();
        return;
      }
    }
    if (d.act === 'startEdit' && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      startEdit(d.id);
    }
  });

  app.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act],[data-seg]');
    if (!t || t.disabled) return;
    const d = t.dataset;
    if (d.seg) {
      if (d.seg === 'newScope' && d.v === 'project' && S && !S.hasProject) return;
      ui[d.seg] = d.v;
      keep();
      return render();
    }
    if (!S) return;
    switch (d.act) {
      case 'master':
        return post({ type: 'setAll', on: !S.enabled });
      case 'validateNew':
        return validateNew();
      case 'savePreview':
        return savePreview(d.key, false);
      case 'saveOriginal':
      case 'forceSave':
        return savePreview(d.key, true);
      case 'dismiss':
        if (d.key === 'new') ui.preview = null;
        else if (ui.editing[d.key.slice(5)]) ui.editing[d.key.slice(5)].preview = null;
        render();
        {
          const back = app.querySelector(d.key === 'new' ? '[data-input="new"]' : `[data-edit="${cssEsc(d.key.slice(5))}"]`);
          if (back) back.focus();
        }
        return;
      case 'retryValidate':
        if (d.key === 'new') {
          if (ui.preview && ui.preview.text) ui.draft = ui.draft || ui.preview.text;
          return validateNew();
        }
        {
          const id = d.key.slice(5);
          const ed = ui.editing[id];
          if (!ed) return;
          ed.preview = null;
          return revalidateEdit(id);
        }
      case 'template': {
        const tp = S.templates[Number(d.i)];
        if (!tp) return;
        const scope = !S.hasProject ? 'global' : ui.newScope;
        return post({ type: 'save', text: tp.text, original: tp.text, scope, category: tp.category });
      }
      case 'suggest':
        return post({ type: 'suggest' });
      case 'addSuggestion':
        return post({ type: 'addSuggestion', id: d.id });
      case 'dismissSuggestion':
        return post({ type: 'dismissSuggestion', id: d.id });
      case 'startEdit':
        return startEdit(d.id);
      case 'cancelEdit':
        delete ui.editing[d.id];
        return render();
      case 'revalidate':
        return revalidateEdit(d.id);
      case 'toggle':
        return post({ type: 'toggle', id: d.id, enabled: d.on !== 'true' });
      case 'scope':
        if (!S.hasProject && d.to === 'project') return;
        return post({ type: 'scope', id: d.id, scope: d.to });
      case 'move':
        if (hasActiveFilter()) return;
        return post({ type: 'move', id: d.id, dir: Number(d.dir) });
      case 'remove':
        return post({ type: 'remove', id: d.id });
      case 'duplicate':
        if (!S.hasProject) return;
        return post({ type: 'duplicate', id: d.id });
      case 'review':
        ui.review = null;
        ui.reviewNote = '';
        return post({ type: 'review' });
      case 'jump':
        return jumpToRule(d.id);
      case 'useSuggestion': {
        const p = ui.review && ui.review[Number(d.i)];
        if (!p) return;
        ui.draft = p.sugestao;
        render();
        const ta = app.querySelector('[data-input="new"]');
        if (ta) {
          ta.focus();
          ta.scrollIntoView({ block: 'center' });
        }
        return;
      }
      case 'import':
      case 'export':
      case 'openFile':
        return post({ type: d.act, scope: d.scope });
    }
  });

  window.addEventListener('message', (ev) => {
    if (!ev.data || typeof ev.data !== 'object') return;
    const m = ev.data;
    switch (m.type) {
      case 'state':
        S = m;
        if (!S.hasProject && ui.newScope === 'project') ui.newScope = 'global';
        Object.keys(ui.editing).forEach((id) => {
          if (!S.rules.some((r) => r.id === id)) delete ui.editing[id];
        });
        if (ui.review) ui.review = ui.review.filter((p) => Array.isArray(p.ids) && p.ids.some((id) => S.rules.some((r) => r.id === id)));
        return render();
      case 'busy':
        ui.busy[m.key] = m.on;
        return render();
      case 'validated':
        if (m.key === 'new') ui.preview = { text: m.text, result: m.result };
        else if (ui.editing[m.key.slice(5)]) ui.editing[m.key.slice(5)].preview = { text: m.text, result: m.result };
        return render();
      case 'review':
        ui.review = m.problems || [];
        ui.reviewNote = m.note || '';
        return render();
      case 'toast':
        return toast(m.message, m.ok);
    }
  });

  post({ type: 'ready' });
})();
