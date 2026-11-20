(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');
  const toastEl = document.getElementById('toast');
  const post = (m) => vscode.postMessage(m);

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

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  function norm(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '');
  }

  let toastTimer = null;
  function toast(message, ok) {
    toastEl.textContent = message;
    toastEl.className = ok === false ? 'no' : 'ok';
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), 3500);
  }

  function catSelect(value, attrs) {
    return `<select class="cat-select" ${attrs}>${S.categories.map((c) => `<option${c === value ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select>`;
  }

  function seg(name, current, options) {
    return `<div class="seg">${options
      .map(([v, label, dis]) => `<button class="seg-btn${current === v ? ' on' : ''}" data-seg="${name}" data-v="${v}"${dis ? ' disabled' : ''}>${esc(label)}</button>`)
      .join('')}</div>`;
  }

  function problemsFor(id) {
    return (ui.review || []).filter((p) => p.ids.includes(id));
  }

  const TIPO = { conflito: 'Conflito', redundante: 'Redundante', vaga: 'Vaga' };

  function previewHtml(pv, key, scopeLabel) {
    const r = pv.result || {};
    const conflicts = (r.conflita_com || []).length;
    if (!r.valida) {
      return (
        `<div class="pv bad"><div class="pv-head">A IA não aprovou</div><div class="pv-why">${esc(r.motivo || '')}</div>` +
        `<div class="pv-actions"><button class="btn small" data-act="forceSave" data-key="${key}">Salvar mesmo assim</button>` +
        `<button class="btn small" data-act="dismiss" data-key="${key}">Voltar e editar</button></div></div>`
      );
    }
    return (
      `<div class="pv good"><div class="pv-head">Sugestão da IA${scopeLabel ? ` · ${esc(scopeLabel)}` : ''}</div>` +
      `<textarea class="pv-text" data-pv="${key}" rows="2">${esc(pv.edited != null ? pv.edited : r.regra || pv.text)}</textarea>` +
      `<div class="pv-meta"><span>Categoria</span>${catSelect(pv.category || r.categoria || 'Outros', `data-pvcat="${key}"`)}</div>` +
      (conflicts ? `<div class="pv-warn">Pode conflitar com ${conflicts} regra(s) já ativa(s). Confira na lista ou rode a revisão.</div>` : '') +
      `<div class="pv-why">${esc(r.motivo || '')}</div>` +
      `<div class="pv-actions"><button class="btn small primary" data-act="savePreview" data-key="${key}">Salvar regra</button>` +
      `<button class="btn small" data-act="saveOriginal" data-key="${key}" title="${esc(pv.text)}">Usar o meu texto</button>` +
      `<button class="btn small" data-act="dismiss" data-key="${key}">Descartar</button></div></div>`
    );
  }

  function ruleCard(r, idx, total) {
    const on = r.enabled !== false;
    const ed = ui.editing[r.id];
    const pbs = problemsFor(r.id);
    const key = 'edit:' + r.id;
    const busy = ui.busy[key];
    let body;
    if (ed && ed.preview) body = previewHtml(ed.preview, key);
    else if (ed) {
      body =
        `<textarea class="edit-text" data-edit="${r.id}" rows="2">${esc(ed.text)}</textarea>` +
        `<div class="pv-actions"><button class="btn small primary" data-act="revalidate" data-id="${r.id}"${busy ? ' disabled' : ''}>${busy ? '<span class="spin"></span> Validando…' : 'Validar e salvar'}</button>` +
        `<button class="btn small" data-act="cancelEdit" data-id="${r.id}">Cancelar</button></div>`;
    } else {
      body =
        `<div class="r-text" data-act="startEdit" data-id="${r.id}" title="Clique para editar">${esc(r.text)}</div>` +
        (r.original && r.original !== r.text ? `<div class="r-orig">você escreveu: “${esc(r.original)}”</div>` : '');
    }
    return (
      `<div class="r-card${on ? '' : ' off'}${pbs.length ? ' flagged' : ''}" id="rule-${r.id}">` +
      `<div class="r-prio"><button class="mv" data-act="move" data-id="${r.id}" data-dir="-1"${idx === 0 ? ' disabled' : ''} title="Subir (mais prioridade)">▲</button>` +
      `<span>${idx + 1}</span><button class="mv" data-act="move" data-id="${r.id}" data-dir="1"${idx === total - 1 ? ' disabled' : ''} title="Descer">▼</button></div>` +
      `<button class="switch${on ? ' on' : ''}" data-act="toggle" data-id="${r.id}" data-on="${on}" title="${on ? 'Desligar' : 'Ligar'}"><span></span></button>` +
      `<div class="r-main">${body}` +
      (pbs.length ? `<div class="r-flags">${pbs.map((p) => `<span class="flag ${esc(p.tipo)}">${esc(TIPO[p.tipo] || p.tipo)}</span>`).join('')}</div>` : '') +
      `<div class="r-meta">${catSelect(r.category || 'Outros', `data-cat="${r.id}"`)}` +
      `<button class="scope-badge ${r.scope} clickable" data-act="scope" data-id="${r.id}" data-to="${r.scope === 'project' ? 'global' : 'project'}" title="Mover para ${r.scope === 'project' ? 'global' : 'este projeto'}">${r.scope === 'project' ? 'Projeto' : 'Global'}</button>` +
      (r.created ? `<span class="r-date">${new Date(r.updated || r.created).toLocaleDateString('pt-BR')}</span>` : '') +
      `<span class="grow"></span><button class="linkbtn" data-act="duplicate" data-id="${r.id}" title="Criar uma cópia no outro escopo">copiar para ${r.scope === 'project' ? 'global' : 'projeto'}</button>` +
      `<button class="x" data-act="remove" data-id="${r.id}" title="Apagar">×</button></div></div></div>`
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
    if (scope === 'project' && !S.hasProject) return `<section class="r-group"><div class="g-head"><b>${title}</b></div><div class="empty">Abra uma pasta no VS Code para ter regras de projeto.</div></section>`;
    const all = S.rules.filter((r) => r.scope === scope);
    const list = filtered(scope);
    const filteredOut = all.length !== list.length;
    return (
      `<section class="r-group"><div class="g-head"><b>${title}</b><span class="g-sub">${esc(sub)}</span><span class="grow"></span>` +
      `<span class="g-count">${list.length}${filteredOut ? ` de ${all.length}` : ''}</span><button class="linkbtn" data-act="openFile" data-scope="${scope}">abrir arquivo</button></div>` +
      (list.length
        ? list.map((r) => ruleCard(r, all.indexOf(r), all.length)).join('')
        : `<div class="empty">${all.length ? 'Nenhuma regra com esse filtro.' : 'Nenhuma regra aqui ainda.'}</div>`) +
      '</section>'
    );
  }

  function render() {
    if (!S) return;
    const active = S.rules.filter((r) => r.enabled !== false);
    const proj = S.rules.filter((r) => r.scope === 'project').length;
    const glob = S.rules.length - proj;
    const usedCats = [...new Set(S.rules.map((r) => r.category || 'Outros'))];
    const focusKey = document.activeElement && (document.activeElement.dataset.input || document.activeElement.dataset.pv || document.activeElement.dataset.edit);
    const caret = document.activeElement && document.activeElement.selectionStart;

    let h = `<header class="r-header"><div class="r-title"><h1>Regras</h1><p>O que o orquestrador e todos os agentes são obrigados a seguir.</p></div>` +
      `<div class="r-stats"><span><b>${active.length}</b> ativas</span><span><b>${proj}</b> do projeto</span><span><b>${glob}</b> globais</span></div>` +
      `<div class="r-master"><span>${S.enabled ? 'Regras ligadas' : 'Regras desligadas'}</span><button class="switch${S.enabled ? ' on' : ''}" data-act="master"><span></span></button></div></header>`;
    if (!S.enabled) h += '<div class="banner-off">As regras estão desligadas: nenhuma é enviada aos agentes. Ligue no botão acima.</div>';

    h += '<main class="r-grid"><div class="r-left">';
    const sc = ui.newScope === 'project' && !S.hasProject ? 'global' : ui.newScope;
    h +=
      `<div class="card"><div class="card-h">Nova regra</div>` +
      `<textarea class="new-text" data-input="new" rows="3" placeholder="Escreva em texto livre. Ex.: não quero que mexam no package.json sem me avisar">${esc(ui.draft)}</textarea>` +
      `<div class="row">${seg('newScope', sc, [
        ['project', S.hasProject ? `Este projeto${S.projectName ? ' (' + S.projectName + ')' : ''}` : 'Este projeto', !S.hasProject],
        ['global', 'Global'],
      ])}<span class="grow"></span>` +
      `<button class="btn primary" data-act="validateNew"${ui.busy.new ? ' disabled' : ''}>${ui.busy.new ? '<span class="spin"></span> Validando…' : 'Validar com IA'}</button></div>` +
      (ui.preview ? previewHtml(ui.preview, 'new', sc === 'project' ? 'este projeto' : 'global') : '') +
      `<div class="hint">A IA confere se a regra é clara e aplicável, se não briga com as outras, e reescreve de forma objetiva. Você decide se salva a versão dela ou a sua.</div></div>`;

    const sg = S.suggestions;
    h += `<div class="card sugg"><div class="card-h">Sugestões para você<span class="grow"></span><button class="btn small" data-act="suggest"${ui.busy.suggest ? ' disabled' : ''}>${ui.busy.suggest ? '<span class="spin"></span> Analisando…' : sg ? 'Gerar de novo' : 'Gerar'}</button></div>`;
    if (sg && sg.items.length) {
      h += sg.items
        .map(
          (s) =>
            `<div class="sg"><div class="sg-text">${esc(s.text)}</div><div class="sg-why">${esc(s.reason)}</div>` +
            `<div class="sg-meta"><span class="scope-badge ${s.scope}">${s.scope === 'project' ? 'Projeto' : 'Global'}</span><span class="sg-cat">${esc(s.category)}</span><span class="grow"></span>` +
            `<button class="btn small primary" data-act="addSuggestion" data-id="${esc(s.id)}">Adicionar</button><button class="x" data-act="dismissSuggestion" data-id="${esc(s.id)}" title="Dispensar">×</button></div></div>`
        )
        .join('');
      h += `<div class="hint">Geradas ${new Date(sg.at).toLocaleString('pt-BR')} a partir de ${sg.basis} pedidos seus.</div>`;
    } else
      h += `<div class="hint">${sg ? 'Você já usou ou dispensou todas as sugestões. Gere de novo quando tiver mais conversas.' : 'A IA lê seus pedidos recentes no Claude Code e no Apotheosys, acha o que você vive repetindo ou corrigindo e propõe regras para isso. Fica tudo entre o seu computador e a sua própria IA.'}</div>`;
    h += '</div>';

    h += `<div class="card"><div class="card-h">Modelos prontos<span class="grow"></span><span class="hint">clique e já entra, sem validar</span></div><div class="tpls">${S.templates
      .filter((t) => !S.rules.some((r) => norm(r.text) === norm(t.text)))
      .map((t, i) => `<button class="tpl" data-act="template" data-i="${S.templates.indexOf(t)}" title="${esc(t.category)}">${esc(t.text)}</button>`)
      .join('') || '<div class="hint">Você já usa todos os modelos.</div>'}</div></div>`;

    h += `<div class="card"><div class="card-h">Revisão do conjunto<span class="grow"></span><button class="btn small" data-act="review"${ui.busy.review ? ' disabled' : ''}>${ui.busy.review ? '<span class="spin"></span> Revisando…' : 'Checar conflitos'}</button></div>`;
    if (ui.review && ui.review.length) {
      h += ui.review
        .map(
          (p, i) =>
            `<div class="pb"><div class="pb-head"><span class="flag ${esc(p.tipo)}">${esc(TIPO[p.tipo] || p.tipo)}</span>${p.ids
              .map((id) => {
                const r = S.rules.find((x) => x.id === id);
                return r ? `<button class="linkbtn" data-act="jump" data-id="${id}">#${S.rules.filter((x) => x.scope === r.scope).indexOf(r) + 1} ${r.scope === 'project' ? 'projeto' : 'global'}</button>` : '';
              })
              .join('')}</div><div class="pb-text">${esc(p.explicacao)}</div>` +
            (p.sugestao ? `<div class="pb-sug">Sugestão: ${esc(p.sugestao)}</div><button class="linkbtn" data-act="useSuggestion" data-i="${i}">usar sugestão como nova regra</button>` : '') +
            '</div>'
        )
        .join('');
    } else h += `<div class="hint">${esc(ui.reviewNote || 'A IA lê todas as regras ativas e aponta conflitos, repetições e regras vagas demais para aplicar.')}</div>`;
    h += '</div>';

    h += `<div class="card"><div class="card-h">Arquivos</div><div class="hint">Global: ${esc(S.files.global)}</div>${S.files.project ? `<div class="hint">Projeto: ${esc(S.files.project)} (pode versionar no git para o time usar as mesmas regras)</div>` : ''}` +
      `<div class="row"><button class="btn small" data-act="import">Importar JSON</button><button class="btn small" data-act="export">Exportar JSON</button></div></div>`;
    h += '</div>';

    h += '<div class="r-right"><div class="toolbar">' +
      `<input class="search" data-input="q" placeholder="Buscar regras…" value="${esc(ui.q)}">` +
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
      `<select class="cat-select" data-filtercat><option value="">Todas as categorias</option>${usedCats.map((c) => `<option${c === ui.cat ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select>` +
      '</div>' +
      '<div class="prio-hint">Ordem = prioridade. Em conflito, regra do projeto vence a global e a de cima vence a de baixo.</div>' +
      group('project', 'Este projeto', S.projectName || '') +
      group('global', 'Global', 'vale em todos os projetos') +
      '</div></main>';

    const scrollY = window.scrollY;
    app.innerHTML = h;
    window.scrollTo(0, scrollY);
    if (focusKey) {
      const elx = app.querySelector(`[data-input="${focusKey}"],[data-pv="${focusKey}"],[data-edit="${focusKey}"]`);
      if (elx) {
        elx.focus();
        if (caret != null && elx.setSelectionRange) elx.setSelectionRange(caret, caret);
      }
    }
  }

  function validateNew() {
    const text = ui.draft.trim();
    if (!text) return;
    ui.preview = null;
    post({ type: 'validate', key: 'new', text });
  }

  function savePreview(key, useOriginal) {
    if (key === 'new') {
      const pv = ui.preview;
      if (!pv) return;
      const r = pv.result || {};
      const text = useOriginal ? pv.text : (pv.edited != null ? pv.edited : r.regra || pv.text).trim();
      const scope = ui.newScope === 'project' && !S.hasProject ? 'global' : ui.newScope;
      post({ type: 'save', text, original: pv.text, scope, category: pv.category || r.categoria || 'Outros' });
      ui.preview = null;
      ui.draft = '';
    } else {
      const id = key.slice(5);
      const ed = ui.editing[id];
      if (!ed || !ed.preview) return;
      const r = ed.preview.result || {};
      const text = useOriginal ? ed.preview.text : (ed.preview.edited != null ? ed.preview.edited : r.regra || ed.preview.text).trim();
      const rule = S.rules.find((x) => x.id === id);
      post({ type: 'save', editId: id, text, original: ed.preview.text, category: ed.preview.category || r.categoria || (rule && rule.category) || 'Outros' });
      delete ui.editing[id];
    }
    render();
  }

  app.addEventListener('input', (e) => {
    const d = e.target.dataset;
    if (d.input === 'new') ui.draft = e.target.value;
    else if (d.input === 'q') {
      ui.q = e.target.value;
      keep();
      render();
    } else if (d.pv) {
      if (d.pv === 'new' && ui.preview) ui.preview.edited = e.target.value;
      else if (ui.editing[d.pv.slice(5)] && ui.editing[d.pv.slice(5)].preview) ui.editing[d.pv.slice(5)].preview.edited = e.target.value;
    } else if (d.edit && ui.editing[d.edit]) ui.editing[d.edit].text = e.target.value;
  });

  app.addEventListener('change', (e) => {
    const d = e.target.dataset;
    if (d.cat) post({ type: 'category', id: d.cat, category: e.target.value });
    else if (d.filtercat !== undefined) {
      ui.cat = e.target.value;
      keep();
      render();
    } else if (d.pvcat) {
      if (d.pvcat === 'new' && ui.preview) ui.preview.category = e.target.value;
      else if (ui.editing[d.pvcat.slice(5)]) ui.editing[d.pvcat.slice(5)].preview.category = e.target.value;
    }
  });

  app.addEventListener('keydown', (e) => {
    if (e.target.dataset.input === 'new' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      validateNew();
    }
  });

  app.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act],[data-seg]');
    if (!t || t.disabled) return;
    const d = t.dataset;
    if (d.seg) {
      ui[d.seg] = d.v;
      keep();
      return render();
    }
    switch (d.act) {
      case 'master':
        return post({ type: 'setAll', on: !S.enabled });
      case 'validateNew':
        return validateNew();
      case 'savePreview':
        return savePreview(d.key, false);
      case 'saveOriginal':
        return savePreview(d.key, true);
      case 'forceSave':
        return savePreview(d.key, true);
      case 'dismiss':
        if (d.key === 'new') ui.preview = null;
        else if (ui.editing[d.key.slice(5)]) ui.editing[d.key.slice(5)].preview = null;
        return render();
      case 'template': {
        const tp = S.templates[Number(d.i)];
        const scope = ui.newScope === 'project' && !S.hasProject ? 'global' : ui.newScope;
        return post({ type: 'save', text: tp.text, original: tp.text, scope, category: tp.category });
      }
      case 'suggest':
        return post({ type: 'suggest' });
      case 'addSuggestion':
        return post({ type: 'addSuggestion', id: d.id });
      case 'dismissSuggestion':
        return post({ type: 'dismissSuggestion', id: d.id });
      case 'startEdit': {
        const r = S.rules.find((x) => x.id === d.id);
        ui.editing[d.id] = { text: r.text };
        render();
        const ta = app.querySelector(`[data-edit="${d.id}"]`);
        if (ta) ta.focus();
        return;
      }
      case 'cancelEdit':
        delete ui.editing[d.id];
        return render();
      case 'revalidate': {
        const ed = ui.editing[d.id];
        if (!ed || !ed.text.trim()) return;
        return post({ type: 'validate', key: 'edit:' + d.id, text: ed.text.trim(), editId: d.id });
      }
      case 'toggle':
        return post({ type: 'toggle', id: d.id, enabled: d.on !== 'true' });
      case 'scope':
        return post({ type: 'scope', id: d.id, scope: d.to });
      case 'move':
        return post({ type: 'move', id: d.id, dir: Number(d.dir) });
      case 'remove':
        return post({ type: 'remove', id: d.id });
      case 'duplicate':
        return post({ type: 'duplicate', id: d.id });
      case 'review':
        ui.review = null;
        ui.reviewNote = '';
        return post({ type: 'review' });
      case 'jump': {
        const elx = document.getElementById('rule-' + d.id);
        if (elx) {
          elx.scrollIntoView({ behavior: 'smooth', block: 'center' });
          elx.classList.add('pulse');
          setTimeout(() => elx.classList.remove('pulse'), 1500);
        }
        return;
      }
      case 'useSuggestion': {
        const p = ui.review[Number(d.i)];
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
    const m = ev.data;
    switch (m.type) {
      case 'state':
        S = m;
        if (!S.hasProject && ui.newScope === 'project') ui.newScope = 'global';
        Object.keys(ui.editing).forEach((id) => {
          if (!S.rules.some((r) => r.id === id)) delete ui.editing[id];
        });
        if (ui.review) ui.review = ui.review.filter((p) => p.ids.some((id) => S.rules.some((r) => r.id === id)));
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
