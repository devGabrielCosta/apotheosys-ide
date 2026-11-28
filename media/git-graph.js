(function () {
  const vscode = acquireVsCodeApi();
  const U = window.ApoUtils || {
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]),
  };

  const ROW_H = 30;
  const LANE_W = 16;
  const PAD_X = 12;
  const LANE_COLORS = [
    'var(--apo-cyan)',
    'var(--apo-purple)',
    'var(--apo-green)',
    'var(--apo-blue)',
    'var(--warn)',
    'var(--vscode-charts-orange, #d18616)',
    'var(--vscode-charts-red, #f14c4c)',
    'var(--vscode-charts-yellow, #cca700)',
  ];

  const state = {
    repos: [],
    data: null,
    filters: { branch: '__ALL__', search: '', showRemotes: true, showStashes: true, firstParent: false, limit: 150 },
    selectedHash: null,
    compareFrom: null,
    compareTo: null,
    details: null,
    treeView: true,
    collapsedDirs: new Set(),
    commitDraft: '',
    busy: {},
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    repo: $('gg-repo'),
    branch: $('gg-branch'),
    search: $('gg-search'),
    clearSearch: $('gg-clear-search'),
    tRemotes: $('gg-t-remotes'),
    tStashes: $('gg-t-stashes'),
    tFirst: $('gg-t-first'),
    btnFetch: $('gg-btn-fetch'),
    btnPull: $('gg-btn-pull'),
    btnPush: $('gg-btn-push'),
    btnBranch: $('gg-btn-branch'),
    btnStash: $('gg-btn-stash'),
    btnRefresh: $('gg-btn-refresh'),
    ahead: $('gg-ahead'),
    behind: $('gg-behind'),
    compareBar: $('gg-compare-bar'),
    compareLabel: $('gg-compare-label'),
    compareClear: $('gg-compare-clear'),
    headInfo: $('gg-head-info'),
    statsInfo: $('gg-stats-info'),
    rows: $('gg-rows'),
    loadMoreWrap: $('gg-load-more-wrap'),
    loadMore: $('gg-load-more'),
    empty: $('gg-empty'),
    resizer: $('gg-resizer'),
    detailPane: $('gg-detail-pane'),
    detailTitle: $('gg-detail-title'),
    detailBody: $('gg-detail-body'),
    detailClose: $('gg-detail-close'),
    viewTree: $('gg-view-tree'),
    ctxMenu: $('gg-ctx-menu'),
    toast: $('gg-toast'),
  };

  let toastTimer = null;
  let searchTimer = null;

  function laneColor(idx) {
    return LANE_COLORS[Math.abs(Number(idx) || 0) % LANE_COLORS.length];
  }

  function hashColor(str) {
    let h = 0;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return laneColor(Math.abs(h));
  }

  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function relDate(ts) {
    if (!ts) return '';
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(ts));
    if (diff < 60) return 'agora';
    if (diff < 3600) return `${Math.floor(diff / 60)} min`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} h`;
    const days = Math.floor(diff / 86400);
    if (days < 30) return days === 1 ? 'ontem' : `${days} dias`;
    // "5 m" confundia minuto com mês
    const months = Math.floor(diff / (86400 * 30));
    if (diff < 86400 * 365) return months === 1 ? '1 mês' : `${months} meses`;
    const years = Math.floor(diff / (86400 * 365));
    return years === 1 ? '1 ano' : `${years} anos`;
  }

  function fullDate(ts) {
    if (!ts) return '';
    try {
      return new Date(Number(ts) * 1000).toLocaleString('pt-BR');
    } catch {
      return '';
    }
  }

  function showToast(message, ok) {
    el.toast.textContent = String(message || '');
    el.toast.className = `gg-toast ${ok === false ? 'bad' : 'ok'}`;
    el.toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 3600);
  }

  function applyDataStyles(rootEl) {
    if (!rootEl || !rootEl.querySelectorAll) return;
    rootEl.querySelectorAll('[data-bg]').forEach((n) => {
      const v = String(n.dataset.bg || '');
      if (/^var\(--[\w-]+(?:,\s*#[0-9a-f]{3,8})?\)$|^#[0-9a-f]{3,8}$/i.test(v)) n.style.background = v;
    });
    rootEl.querySelectorAll('[data-wpct]').forEach((n) => {
      const w = Number(n.dataset.wpct);
      n.style.width = (Number.isFinite(w) ? Math.min(100, Math.max(0, w)) : 0) + '%';
    });
    rootEl.querySelectorAll('[data-pl]').forEach((n) => {
      const p = Number(n.dataset.pl);
      if (Number.isFinite(p)) n.style.paddingLeft = Math.min(400, Math.max(0, p)) + 'px';
    });
  }

  function hideCtxMenu() {
    el.ctxMenu.hidden = true;
    el.ctxMenu.innerHTML = '';
  }

  function xOf(col) {
    return PAD_X + col * LANE_W;
  }

  function renderGraphSvg(commit, maxCols) {
    const g = commit.graph || { col: 0, color: 0, incoming: [], outgoing: [], passThrough: [] };
    const w = Math.max(64, PAD_X * 2 + Math.max(1, maxCols) * LANE_W);
    const mid = ROW_H / 2;
    const parts = [];

    for (const p of g.passThrough || []) {
      const x = xOf(p.col);
      const dash = p.dashed ? ' stroke-dasharray="3 3"' : '';
      parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${ROW_H}" stroke="${laneColor(p.color)}" stroke-width="2"${dash} />`);
    }

    for (const e of g.incoming || []) {
      const x1 = xOf(e.fromCol);
      const x2 = xOf(e.toCol);
      const dash = e.dashed ? ' stroke-dasharray="3 3"' : '';
      if (x1 === x2) {
        parts.push(`<line x1="${x1}" y1="0" x2="${x2}" y2="${mid}" stroke="${laneColor(e.color)}" stroke-width="2"${dash} />`);
      } else {
        const d = `M ${x1} 0 C ${x1} ${mid * 0.65}, ${x2} ${mid * 0.35}, ${x2} ${mid}`;
        parts.push(`<path d="${d}" fill="none" stroke="${laneColor(e.color)}" stroke-width="2"${dash} />`);
      }
    }

    for (const e of g.outgoing || []) {
      const x1 = xOf(e.fromCol);
      const x2 = xOf(e.toCol);
      const dash = e.dashed ? ' stroke-dasharray="3 3"' : '';
      if (x1 === x2) {
        parts.push(`<line x1="${x1}" y1="${mid}" x2="${x2}" y2="${ROW_H}" stroke="${laneColor(e.color)}" stroke-width="2"${dash} />`);
      } else {
        const d = `M ${x1} ${mid} C ${x1} ${mid + mid * 0.65}, ${x2} ${mid + mid * 0.35}, ${x2} ${ROW_H}`;
        parts.push(`<path d="${d}" fill="none" stroke="${laneColor(e.color)}" stroke-width="2"${dash} />`);
      }
    }

    const cx = xOf(g.col);
    const col = laneColor(g.color);

    if (commit.isUncommitted) {
      parts.push(`<circle cx="${cx}" cy="${mid}" r="5.5" fill="var(--vscode-editor-background)" stroke="var(--warn)" stroke-width="2" stroke-dasharray="2.5 2" />`);
    } else if (commit.isStash) {
      parts.push(`<rect x="${cx - 4.5}" y="${mid - 4.5}" width="9" height="9" rx="2" fill="var(--vscode-editor-background)" stroke="var(--apo-blue)" stroke-width="2" />`);
    } else if (commit.isHead) {
      parts.push(`<circle cx="${cx}" cy="${mid}" r="6.5" fill="none" stroke="${col}" stroke-width="1.5" opacity="0.55" />`);
      parts.push(`<circle cx="${cx}" cy="${mid}" r="4.5" fill="${col}" stroke="var(--vscode-editor-background)" stroke-width="1.5" />`);
    } else if (commit.isMerge) {
      parts.push(`<circle cx="${cx}" cy="${mid}" r="4.8" fill="var(--vscode-editor-background)" stroke="${col}" stroke-width="2.2" />`);
      parts.push(`<circle cx="${cx}" cy="${mid}" r="1.8" fill="${col}" />`);
    } else {
      parts.push(`<circle cx="${cx}" cy="${mid}" r="4" fill="${col}" />`);
    }

    return `<svg class="gg-svg" width="${w}" height="${ROW_H}" viewBox="0 0 ${w} ${ROW_H}">${parts.join('')}</svg>`;
  }

  function renderToolbarMeta() {
    const d = state.data;
    if (!d) return;

    if (state.repos.length > 1) {
      el.repo.hidden = false;
      el.repo.innerHTML = state.repos
        .map((r) => {
          const bits = [r.rel || r.name];
          if (r.branch) bits.push(r.branch);
          if (r.changes) bits.push(`${r.changes} ${r.changes === 1 ? 'alteração' : 'alterações'}`);
          if (r.ahead) bits.push(`↑${r.ahead}`);
          if (r.behind) bits.push(`↓${r.behind}`);
          return `<option value="${U.esc(r.path)}"${r.path === d.repo.path ? ' selected' : ''} title="${U.esc(r.path)}">${U.esc(bits.join(' · '))}</option>`;
        })
        .join('');
    } else {
      el.repo.hidden = true;
    }

    const opts = [
      `<option value="__ALL__"${state.filters.branch === '__ALL__' ? ' selected' : ''}>Todas as branches</option>`,
      `<option value="__CURRENT__"${state.filters.branch === '__CURRENT__' ? ' selected' : ''}>Branch atual (${U.esc(d.status.branch || 'HEAD')})</option>`,
    ];
    if (d.branches && d.branches.length) {
      opts.push('<optgroup label="Locais">');
      for (const b of d.branches) {
        opts.push(`<option value="${U.esc(b.name)}"${state.filters.branch === b.name ? ' selected' : ''}>${b.isHead ? '* ' : ''}${U.esc(b.name)}</option>`);
      }
      opts.push('</optgroup>');
    }
    if (d.remoteBranches && d.remoteBranches.length && state.filters.showRemotes) {
      opts.push('<optgroup label="Remotas">');
      for (const rb of d.remoteBranches.slice(0, 60)) {
        opts.push(`<option value="${U.esc(rb.name)}"${state.filters.branch === rb.name ? ' selected' : ''}>${U.esc(rb.name)}</option>`);
      }
      opts.push('</optgroup>');
    }
    if (d.tags && d.tags.length) {
      opts.push('<optgroup label="Tags">');
      for (const t of d.tags.slice(0, 40)) {
        opts.push(`<option value="${U.esc(t.name)}"${state.filters.branch === t.name ? ' selected' : ''}>${U.esc(t.name)}</option>`);
      }
      opts.push('</optgroup>');
    }
    el.branch.innerHTML = opts.join('');

    el.tRemotes.classList.toggle('on', !!state.filters.showRemotes);
    el.tStashes.classList.toggle('on', !!state.filters.showStashes);
    el.tFirst.classList.toggle('on', !!state.filters.firstParent);

    const ahead = d.status.ahead || 0;
    const behind = d.status.behind || 0;
    el.ahead.textContent = ahead > 0 ? String(ahead) : '';
    el.ahead.hidden = ahead <= 0;
    el.behind.textContent = behind > 0 ? String(behind) : '';
    el.behind.hidden = behind <= 0;

    const headParts = [];
    headParts.push(`<span class="gg-pill-mini">${U.esc(d.repo.name)}</span>`);
    headParts.push(`<span class="gg-pill-mini ok">${U.esc(d.status.branch || 'HEAD desanexado')}</span>`);
    if (d.status.upstream) {
      headParts.push(`<span>${U.esc(d.status.upstream)}</span>`);
    }
    if (d.status.totalChanges > 0) {
      headParts.push(`<span class="gg-pill-mini warn">${d.status.totalChanges} pendente${d.status.totalChanges === 1 ? '' : 's'}</span>`);
    }
    el.headInfo.innerHTML = headParts.join('');

    const stats = [];
    stats.push(`${(d.commits || []).length} exibidos`);
    stats.push(`${(d.branches || []).length} branch${(d.branches || []).length === 1 ? '' : 'es'}`);
    if (d.tags && d.tags.length) stats.push(`${d.tags.length} tag${d.tags.length === 1 ? '' : 's'}`);
    if (d.stashes && d.stashes.length) stats.push(`${d.stashes.length} stash${d.stashes.length === 1 ? '' : 'es'}`);
    if (d.worktrees && d.worktrees.length > 1) stats.push(`${d.worktrees.length} worktrees`);
    el.statsInfo.textContent = stats.join(' · ');

    if (state.compareFrom && state.compareTo) {
      el.compareBar.hidden = false;
      el.compareLabel.textContent = `Comparando ${state.compareFrom.slice(0, 7)} .. ${state.compareTo.slice(0, 7)} (Shift+clique em outro commit para alterar)`;
    } else {
      el.compareBar.hidden = true;
    }
  }

  function renderRows() {
    const d = state.data;
    if (!d || !d.commits || !d.commits.length) {
      el.rows.innerHTML = '';
      el.loadMoreWrap.hidden = true;
      el.empty.hidden = false;
      el.empty.textContent = state.filters.search
        ? `Nenhum commit encontrado para "${state.filters.search}".`
        : 'Nenhum commit encontrado neste repositório.';
      return;
    }
    el.empty.hidden = true;

    const graphW = Math.min(280, Math.max(84, PAD_X * 2 + Math.max(1, d.maxCols || 1) * LANE_W + 10));
    document.documentElement.style.setProperty('--gg-graph-w', `${graphW}px`);

    const html = d.commits
      .map((c) => {
        const classes = ['gg-row'];
        if (c.hash === state.selectedHash) classes.push('selected');
        if (c.isHead) classes.push('is-head');
        if (c.isUncommitted) classes.push('uncommitted');
        if (state.compareFrom === c.hash) classes.push('compare-a');
        if (state.compareTo === c.hash) classes.push('compare-b');

        const refsHtml = (c.refs || [])
          .map((r) => `<span class="gg-ref ${U.esc(r.type)}" data-ref-type="${U.esc(r.type)}" data-ref-name="${U.esc(r.name)}" title="${U.esc(r.name)}">${U.esc(r.name)}</span>`)
          .join('');

        return `<div class="${classes.join(' ')}" role="option" aria-selected="${c.hash === state.selectedHash ? 'true' : 'false'}" data-hash="${U.esc(c.hash)}" data-stash-ref="${U.esc(c.stashRef || '')}">
          <div class="gg-col-graph">${renderGraphSvg(c, d.maxCols || 1)}</div>
          <div class="gg-col-desc">
            ${refsHtml ? `<div class="gg-refs">${refsHtml}</div>` : ''}
            <span class="gg-subject" title="${U.esc(c.subject)}">${U.esc(c.subject)}</span>
          </div>
          <div class="gg-col-author" title="${U.esc(c.author)}${c.email ? ` <${U.esc(c.email)}>` : ''}">
            <span class="gg-avatar" data-bg="${U.esc(hashColor(c.author))}">${U.esc(initials(c.author))}</span>
            <span class="gg-author-name">${U.esc(c.author)}</span>
          </div>
          <div class="gg-col-date" title="${U.esc(fullDate(c.timestamp))}">${U.esc(relDate(c.timestamp))}</div>
          <div class="gg-col-hash" title="Clique direito para ações">${U.esc(c.shortHash)}</div>
        </div>`;
      })
      .join('');

    el.rows.innerHTML = html;
    applyDataStyles(el.rows);
    el.loadMoreWrap.hidden = !d.hasMore;
  }

  function buildTree(files) {
    const root = { dirs: new Map(), files: [] };
    for (const f of files) {
      const segs = String(f.path || '').split('/').filter(Boolean);
      let node = root;
      for (let i = 0; i < segs.length - 1; i++) {
        const seg = segs[i];
        if (!node.dirs.has(seg)) node.dirs.set(seg, { name: seg, dirs: new Map(), files: [] });
        node = node.dirs.get(seg);
      }
      node.files.push(f);
    }
    return root;
  }

  function renderStatBar(add, del) {
    if (add === null && del === null) return '<span class="gg-file-stats">binário</span>';
    const a = Number(add) || 0;
    const d = Number(del) || 0;
    const total = a + d;
    if (!total) return '';
    const aPct = Math.round((a / total) * 100);
    const dPct = 100 - aPct;
    return `<span class="gg-file-stats">
      ${a ? `<span class="gg-add">+${a}</span>` : ''}
      ${d ? `<span class="gg-del">-${d}</span>` : ''}
      <span class="gg-stat-bar" aria-hidden="true"><span class="gg-stat-bar-add" data-wpct="${aPct}"></span><span class="gg-stat-bar-del" data-wpct="${dPct}"></span></span>
    </span>`;
  }

  function renderFileItem(f, idx, mode, extraBtns, depth) {
    const segs = String(f.path || '').split('/');
    const name = segs.pop() || f.path;
    const dir = segs.join('/');
    const st = f.status || 'M';
    const stClass = st === '?' ? 'st-U-untracked' : `st-${st}`;
    const pad = depth ? ` data-pl="${6 + depth * 14}"` : '';
    const subtitle = !state.treeView && dir ? `<span class="gg-file-dir">${U.esc(dir)}</span>` : '';
    const renamed = f.oldPath ? `<span class="gg-file-dir">&larr; ${U.esc(f.oldPath)}</span>` : '';

    return `<div class="gg-file-row" data-file-idx="${idx}" data-file-mode="${U.esc(mode)}"${pad} title="${U.esc(f.path)}">
      <div class="gg-file-left">
        <span class="gg-status-badge ${stClass}">${U.esc(st)}</span>
        <span class="gg-file-name">${U.esc(name)}</span>
        ${subtitle}${renamed}
      </div>
      ${renderStatBar(f.additions, f.deletions)}
      ${extraBtns ? `<div class="gg-file-btns">${extraBtns}</div>` : ''}
    </div>`;
  }

  function renderTreeNodes(node, filesRef, mode, depth, prefix) {
    let html = '';
    const dirNames = [...node.dirs.keys()].sort();
    for (const dName of dirNames) {
      const child = node.dirs.get(dName);
      const key = `${prefix}/${dName}`;
      const collapsed = state.collapsedDirs.has(key);
      const pad = 6 + depth * 14;
      html += `<div class="gg-tree-dir" data-dir-key="${U.esc(key)}" data-pl="${pad}" role="button" tabindex="0" aria-expanded="${collapsed ? 'false' : 'true'}">
        <span>${collapsed ? '&#9656;' : '&#9662;'}</span>
        <span>${U.esc(dName)}</span>
      </div>`;
      if (!collapsed) {
        html += renderTreeNodes(child, filesRef, mode, depth + 1, key);
      }
    }
    for (const f of node.files) {
      const idx = filesRef.indexOf(f);
      html += renderFileItem(f, idx, mode, '', depth);
    }
    return html;
  }

  function renderDetails() {
    const det = state.details;
    if (!det) {
      el.detailPane.hidden = true;
      el.resizer.hidden = true;
      return;
    }
    el.detailPane.hidden = false;
    el.resizer.hidden = false;
    el.viewTree.classList.toggle('on', !!state.treeView);

    if (det.isUncommitted) {
      const total = det.staged.length + det.unstaged.length + det.untracked.length + det.conflicted.length;
      el.detailTitle.innerHTML = `<span class="gg-ref uncommitted">Mudanças pendentes</span><span>${U.esc(det.branch || 'HEAD')} · ${total} arquivo${total === 1 ? '' : 's'}</span>`;

      const aiBusy = !!state.busy.aiMsg;
      const infoHtml = `<div class="gg-detail-info">
        <div class="gg-commit-box">
          <textarea id="gg-commit-msg" class="gg-commit-input" placeholder="Mensagem do commit (Ctrl+Enter para confirmar)...">${U.esc(state.commitDraft)}</textarea>
          <div class="gg-action-bar">
            <button class="btn primary small" data-a="doCommit" ${det.staged.length === 0 ? 'disabled title="Prepare (stage) pelo menos um arquivo antes de commitar"' : ''}>Fazer commit (${det.staged.length})</button>
            <button class="btn small" data-a="aiCommitMsg" ${aiBusy ? 'disabled' : ''}>${aiBusy ? 'Gerando...' : 'Gerar mensagem com IA'}</button>
          </div>
        </div>
        <div class="gg-action-bar">
          <button class="btn small" data-a="stageAll">Preparar tudo (+)</button>
          <button class="btn small" data-a="unstageAll">Despreparar tudo</button>
          <button class="btn small" data-a="aiExplain" data-hash="UNCOMMITTED" data-mode="explain">Explicar diff com IA</button>
          <button class="btn small" data-a="aiExplain" data-hash="UNCOMMITTED" data-mode="review">Revisar riscos com IA</button>
        </div>
      </div>`;

      const renderUncommittedGroup = (title, list, area, btnsFn) => {
        if (!list.length) return '';
        const rows = list
          .map((f, i) => renderFileItem(f, `${area}:${i}`, 'uncommitted', btnsFn(f), 0))
          .join('');
        return `<div class="gg-section-head"><span>${U.esc(title)} (${list.length})</span></div>${rows}`;
      };

      const filesHtml = `<div class="gg-detail-files">
        ${renderUncommittedGroup('Conflitos', det.conflicted, 'conflicted', (f) => `<button class="btn small" data-a="openFile" data-path="${U.esc(f.path)}" title="Abrir arquivo">Abrir</button>`)}
        ${renderUncommittedGroup('Preparadas (Staged)', det.staged, 'staged', (f) => `<button class="btn small" data-a="unstage" data-path="${U.esc(f.path)}" title="Remover do stage">&minus;</button>`)}
        ${renderUncommittedGroup('Alteradas (Unstaged)', det.unstaged, 'unstaged', (f) => `<button class="btn small" data-a="stage" data-path="${U.esc(f.path)}" title="Adicionar ao stage">+</button><button class="btn small" data-a="discard" data-path="${U.esc(f.path)}" data-untracked="0" title="Descartar alteração">&times;</button>`)}
        ${renderUncommittedGroup('Não rastreadas (Untracked)', det.untracked, 'untracked', (f) => `<button class="btn small" data-a="stage" data-path="${U.esc(f.path)}" title="Adicionar ao stage">+</button><button class="btn small" data-a="discard" data-path="${U.esc(f.path)}" data-untracked="1" title="Apagar arquivo não rastreado">&times;</button>`)}
      </div>`;

      const ae = document.activeElement;
      const hadMsgFocus = ae && ae.id === 'gg-commit-msg';
      const selA = hadMsgFocus ? ae.selectionStart : null;
      const selB = hadMsgFocus ? ae.selectionEnd : null;
      el.detailBody.innerHTML = infoHtml + filesHtml;
      applyDataStyles(el.detailBody);
      if (hadMsgFocus) {
        const ta = document.getElementById('gg-commit-msg');
        if (ta) {
          ta.focus({ preventScroll: true });
          const len = ta.value.length;
          try {
            ta.setSelectionRange(Math.min(selA, len), Math.min(selB, len));
          } catch {}
        }
      }
      return;
    }

    if (det.isCompare) {
      el.detailTitle.innerHTML = `<span class="gg-ref remote">Comparação</span><span class="gg-mono">${U.esc(det.fromShort)} .. ${U.esc(det.toShort)}</span><span>${det.stats.files} arquivo${det.stats.files === 1 ? '' : 's'} (<span class="gg-add">+${det.stats.additions}</span> <span class="gg-del">-${det.stats.deletions}</span>)</span>`;
      const infoHtml = `<div class="gg-detail-info">
        <div class="gg-kv">
          <div class="gg-k">Base</div><div class="gg-v gg-mono">${U.esc(det.fromHash)}</div>
          <div class="gg-k">Alvo</div><div class="gg-v gg-mono">${U.esc(det.toHash)}</div>
          <div class="gg-k">Resumo</div><div class="gg-v">${det.stats.files} arquivos, +${det.stats.additions} / -${det.stats.deletions}</div>
        </div>
        <div class="gg-action-bar">
          <button class="btn small" data-a="swapCompare">Inverter ordem</button>
          <button class="btn small" data-a="clearCompare">Fechar comparação</button>
        </div>
      </div>`;
      const filesListHtml = state.treeView
        ? renderTreeNodes(buildTree(det.files), det.files, 'compare', 0, 'cmp')
        : det.files.map((f, i) => renderFileItem(f, i, 'compare', '', 0)).join('');
      el.detailBody.innerHTML = infoHtml + `<div class="gg-detail-files"><div class="gg-section-head"><span>Arquivos alterados (${det.files.length})</span></div>${filesListHtml || '<div class="gg-empty">Sem diferenças entre esses commits.</div>'}</div>`;
      applyDataStyles(el.detailBody);
      return;
    }

    el.detailTitle.innerHTML = `<span class="gg-mono">${U.esc(det.shortHash)}</span><span>${U.esc(det.subject)}</span>`;

    const parentsHtml = (det.parents || []).length
      ? det.parents.map((p) => `<button class="gg-parent-link" data-a="jumpCommit" data-hash="${U.esc(p)}">${U.esc(p.slice(0, 7))}</button>`).join('')
      : '<span class="gg-k">Commit inicial</span>';

    const fullMsg = det.body ? `${det.subject}\n\n${det.body}` : det.subject;

    const infoHtml = `<div class="gg-detail-info">
      <div class="gg-commit-msg">${U.esc(fullMsg)}</div>
      <div class="gg-kv">
        <div class="gg-k">Hash</div>
        <div class="gg-v gg-mono">${U.esc(det.hash)} <button class="linkbtn" data-a="copyHash" data-hash="${U.esc(det.hash)}">copiar</button></div>
        <div class="gg-k">Autor</div>
        <div class="gg-v">${U.esc(det.author)}${det.email ? ` &lt;${U.esc(det.email)}&gt;` : ''}</div>
        <div class="gg-k">Data</div>
        <div class="gg-v">${U.esc(fullDate(det.timestamp))} (${U.esc(relDate(det.timestamp))})</div>
        <div class="gg-k">Pais</div>
        <div class="gg-v">${parentsHtml}</div>
      </div>
      <div class="gg-action-bar">
        <button class="btn small" data-a="checkout" data-ref="${U.esc(det.hash)}">Checkout</button>
        <button class="btn small" data-a="createBranch" data-hash="${U.esc(det.hash)}">+ Branch aqui</button>
        <button class="btn small" data-a="cherryPick" data-hash="${U.esc(det.hash)}">Cherry-pick</button>
        <button class="btn small" data-a="revert" data-hash="${U.esc(det.hash)}">Reverter</button>
        <button class="btn small" data-a="reset" data-hash="${U.esc(det.hash)}">Reset...</button>
        <button class="btn small" data-a="createTag" data-hash="${U.esc(det.hash)}">+ Tag</button>
        <button class="btn small" data-a="startCompare" data-hash="${U.esc(det.hash)}">Comparar</button>
        <button class="btn primary small" data-a="aiExplain" data-hash="${U.esc(det.hash)}" data-mode="explain">Explicar com IA</button>
        <button class="btn small" data-a="aiExplain" data-hash="${U.esc(det.hash)}" data-mode="review">Revisar riscos</button>
      </div>
    </div>`;

    const filesListHtml = state.treeView
      ? renderTreeNodes(buildTree(det.files), det.files, 'commit', 0, det.shortHash)
      : det.files.map((f, i) => renderFileItem(f, i, 'commit', '', 0)).join('');

    const filesHtml = `<div class="gg-detail-files">
      <div class="gg-section-head">
        <span>Arquivos alterados (${det.stats.files})</span>
        <span><span class="gg-add">+${det.stats.additions}</span> <span class="gg-del">-${det.stats.deletions}</span></span>
      </div>
      ${filesListHtml || '<div class="gg-empty">Nenhum arquivo alterado neste commit.</div>'}
    </div>`;

    el.detailBody.innerHTML = infoHtml + filesHtml;
    applyDataStyles(el.detailBody);
  }

  function selectCommit(hash, shiftOrCtrl) {
    if (!hash) return;
    if (shiftOrCtrl && state.selectedHash && state.selectedHash !== 'UNCOMMITTED' && hash !== 'UNCOMMITTED' && hash !== state.selectedHash) {
      state.compareFrom = state.selectedHash;
      state.compareTo = hash;
      renderToolbarMeta();
      renderRows();
      vscode.postMessage({ type: 'compareCommits', fromHash: state.compareFrom, toHash: state.compareTo });
      return;
    }
    state.compareFrom = null;
    state.compareTo = null;
    state.selectedHash = hash;
    renderToolbarMeta();
    renderRows();
    vscode.postMessage({ type: 'commitDetails', hash });
  }

  function openContextMenu(x, y, items) {
    const html = items
      .map((it) => {
        if (it.sep) return '<div class="gg-ctx-sep"></div>';
        if (it.header) return `<div class="gg-ctx-header">${U.esc(it.header)}</div>`;
        return `<button class="gg-ctx-item${it.danger ? ' danger' : ''}" role="menuitem" data-ctx-id="${U.esc(it.id)}"><span>${U.esc(it.label)}</span></button>`;
      })
      .join('');
    el.ctxMenu.innerHTML = html;
    el.ctxMenu.hidden = false;
    el.ctxMenu._handlers = new Map(items.filter((i) => i.id && i.run).map((i) => [i.id, i.run]));

    const rect = el.ctxMenu.getBoundingClientRect();
    const left = Math.min(window.innerWidth - rect.width - 8, Math.max(8, x));
    const top = Math.min(window.innerHeight - rect.height - 8, Math.max(8, y));
    el.ctxMenu.style.left = `${left}px`;
    el.ctxMenu.style.top = `${top}px`;
  }

  function buildCommitMenu(commit, refTarget) {
    const items = [];
    if (refTarget) {
      const rType = refTarget.dataset.refType;
      const rName = refTarget.dataset.refName;
      if (rType === 'branch' || rType === 'head' || rType === 'remote') {
        items.push({ header: `Branch: ${rName}` });
        if (rType !== 'head') {
          items.push({ id: 'ref-checkout', label: `Checkout "${rName}"`, run: () => vscode.postMessage({ type: 'checkout', ref: rName }) });
          items.push({ id: 'ref-merge', label: `Merge "${rName}" na atual`, run: () => vscode.postMessage({ type: 'merge', ref: rName }) });
          items.push({ id: 'ref-rebase', label: `Rebase atual sobre "${rName}"`, run: () => vscode.postMessage({ type: 'rebase', ref: rName }) });
        }
        if (rType === 'branch' || rType === 'head') {
          items.push({ id: 'ref-rename', label: `Renomear "${rName}"`, run: () => vscode.postMessage({ type: 'renameBranch', oldName: rName }) });
        }
        if (rType === 'branch') {
          items.push({ id: 'ref-del', label: `Excluir branch "${rName}"`, danger: true, run: () => vscode.postMessage({ type: 'deleteBranch', name: rName }) });
        }
        items.push({ sep: true });
      } else if (rType === 'tag') {
        items.push({ header: `Tag: ${rName}` });
        items.push({ id: 'tag-checkout', label: `Checkout tag "${rName}"`, run: () => vscode.postMessage({ type: 'checkout', ref: rName }) });
        items.push({ id: 'tag-del', label: `Excluir tag "${rName}"`, danger: true, run: () => vscode.postMessage({ type: 'deleteTag', name: rName }) });
        items.push({ sep: true });
      }
    }

    if (commit.isUncommitted) {
      items.push({ header: 'Mudanças pendentes' });
      items.push({ id: 'u-open', label: 'Abrir painel de alterações', run: () => selectCommit('UNCOMMITTED', false) });
      items.push({ id: 'u-stash', label: 'Guardar no stash...', run: () => vscode.postMessage({ type: 'stashCreate' }) });
      items.push({ id: 'u-explain', label: 'Explicar diff com IA', run: () => vscode.postMessage({ type: 'aiExplainCommit', hash: 'UNCOMMITTED', mode: 'explain' }) });
      items.push({ id: 'u-review', label: 'Revisar riscos com IA', run: () => vscode.postMessage({ type: 'aiExplainCommit', hash: 'UNCOMMITTED', mode: 'review' }) });
      return items;
    }

    if (commit.isStash && commit.stashRef) {
      items.push({ header: commit.stashRef });
      items.push({ id: 'st-apply', label: 'Aplicar stash (manter)', run: () => vscode.postMessage({ type: 'stashAction', action: 'apply', ref: commit.stashRef }) });
      items.push({ id: 'st-pop', label: 'Pop stash (aplicar e remover)', run: () => vscode.postMessage({ type: 'stashAction', action: 'pop', ref: commit.stashRef }) });
      items.push({ id: 'st-drop', label: 'Descartar stash', danger: true, run: () => vscode.postMessage({ type: 'stashAction', action: 'drop', ref: commit.stashRef }) });
      return items;
    }

    items.push({ header: `Commit ${commit.shortHash}` });
    items.push({ id: 'c-checkout', label: 'Checkout neste commit', run: () => vscode.postMessage({ type: 'checkout', ref: commit.hash }) });
    items.push({ id: 'c-branch', label: 'Criar branch a partir daqui...', run: () => vscode.postMessage({ type: 'createBranch', startPoint: commit.hash }) });
    items.push({ id: 'c-tag', label: 'Criar tag aqui...', run: () => vscode.postMessage({ type: 'createTag', hash: commit.hash }) });
    items.push({ sep: true });
    items.push({ id: 'c-cherry', label: 'Cherry-pick na branch atual', run: () => vscode.postMessage({ type: 'cherryPick', hash: commit.hash }) });
    items.push({ id: 'c-revert', label: 'Reverter commit', run: () => vscode.postMessage({ type: 'revert', hash: commit.hash }) });
    items.push({ id: 'c-merge', label: 'Merge este commit na atual', run: () => vscode.postMessage({ type: 'merge', ref: commit.hash }) });
    items.push({ id: 'c-reset', label: 'Reset branch atual para cá...', danger: true, run: () => vscode.postMessage({ type: 'reset', hash: commit.hash }) });
    items.push({ sep: true });
    if (state.selectedHash && state.selectedHash !== 'UNCOMMITTED' && state.selectedHash !== commit.hash) {
      items.push({
        id: 'c-compare',
        label: `Comparar com ${state.selectedHash.slice(0, 7)}`,
        run: () => selectCommit(commit.hash, true),
      });
    }
    items.push({ id: 'c-ai-explain', label: 'Explicar commit com Apotheosys IA', run: () => vscode.postMessage({ type: 'aiExplainCommit', hash: commit.hash, mode: 'explain' }) });
    items.push({ id: 'c-ai-review', label: 'Revisar riscos com Apotheosys IA', run: () => vscode.postMessage({ type: 'aiExplainCommit', hash: commit.hash, mode: 'review' }) });
    items.push({ sep: true });
    items.push({ id: 'c-copy-hash', label: 'Copiar hash completo', run: () => vscode.postMessage({ type: 'copy', text: commit.hash, label: `Hash ${commit.shortHash} copiado.` }) });
    items.push({ id: 'c-copy-msg', label: 'Copiar mensagem', run: () => vscode.postMessage({ type: 'copy', text: commit.subject, label: 'Mensagem copiada.' }) });
    return items;
  }

  function applyFilterUpdate(patch) {
    state.filters = { ...state.filters, ...patch };
    vscode.postMessage({ type: 'setFilters', filters: state.filters });
  }

  el.repo.addEventListener('change', () => vscode.postMessage({ type: 'selectRepo', repo: el.repo.value }));
  el.branch.addEventListener('change', () => applyFilterUpdate({ branch: el.branch.value, limit: 150 }));

  el.search.addEventListener('input', () => {
    const val = el.search.value;
    el.clearSearch.hidden = !val;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => applyFilterUpdate({ search: val, limit: 150 }), 260);
  });

  el.clearSearch.addEventListener('click', () => {
    el.search.value = '';
    el.clearSearch.hidden = true;
    applyFilterUpdate({ search: '', limit: 150 });
  });

  el.tRemotes.addEventListener('click', () => applyFilterUpdate({ showRemotes: !state.filters.showRemotes }));
  el.tStashes.addEventListener('click', () => applyFilterUpdate({ showStashes: !state.filters.showStashes }));
  el.tFirst.addEventListener('click', () => applyFilterUpdate({ firstParent: !state.filters.firstParent }));

  el.btnFetch.addEventListener('click', () => vscode.postMessage({ type: 'fetch' }));
  el.btnPull.addEventListener('click', () => vscode.postMessage({ type: 'pull' }));
  el.btnPush.addEventListener('click', () => {
    const setUpstream = state.data && state.data.status && !state.data.status.upstream;
    vscode.postMessage({ type: 'push', setUpstream });
  });
  el.btnBranch.addEventListener('click', () => vscode.postMessage({ type: 'createBranch' }));
  el.btnStash.addEventListener('click', () => vscode.postMessage({ type: 'stashCreate' }));
  el.btnRefresh.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  // carrega mais sozinho ao chegar perto do fim da lista (o botão continua para quem preferir)
  let loadingMore = false;
  const requestMore = () => {
    if (loadingMore || el.loadMoreWrap.hidden) return;
    loadingMore = true;
    el.loadMore.disabled = true;
    vscode.postMessage({ type: 'loadMore' });
  };
  el.loadMore.addEventListener('click', requestMore);
  el.rows.addEventListener('scroll', () => {
    if (el.rows.scrollHeight - el.rows.scrollTop - el.rows.clientHeight < 240) requestMore();
  });

  el.compareClear.addEventListener('click', () => {
    state.compareFrom = null;
    state.compareTo = null;
    if (state.selectedHash) vscode.postMessage({ type: 'commitDetails', hash: state.selectedHash });
    else state.details = null;
    renderToolbarMeta();
    renderRows();
    renderDetails();
  });

  el.viewTree.addEventListener('click', () => {
    state.treeView = !state.treeView;
    renderDetails();
  });

  el.detailClose.addEventListener('click', () => {
    state.details = null;
    state.selectedHash = null;
    state.compareFrom = null;
    state.compareTo = null;
    renderToolbarMeta();
    renderRows();
    renderDetails();
  });

  el.rows.addEventListener('click', (ev) => {
    hideCtxMenu();
    const row = ev.target.closest('.gg-row');
    if (!row) return;
    selectCommit(row.dataset.hash, ev.shiftKey || ev.ctrlKey);
  });

  el.rows.addEventListener('contextmenu', (ev) => {
    const row = ev.target.closest('.gg-row');
    if (!row || !state.data) return;
    ev.preventDefault();
    const commit = (state.data.commits || []).find((c) => c.hash === row.dataset.hash);
    if (!commit) return;
    const refTarget = ev.target.closest('.gg-ref');
    openContextMenu(ev.clientX, ev.clientY, buildCommitMenu(commit, refTarget));
  });

  el.ctxMenu.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.gg-ctx-item');
    if (!btn) return;
    const fn = el.ctxMenu._handlers && el.ctxMenu._handlers.get(btn.dataset.ctxId);
    hideCtxMenu();
    if (fn) fn();
  });

  document.addEventListener('click', (ev) => {
    if (!el.ctxMenu.hidden && !el.ctxMenu.contains(ev.target)) hideCtxMenu();
  });

  el.detailBody.addEventListener('input', (ev) => {
    if (ev.target && ev.target.id === 'gg-commit-msg') {
      state.commitDraft = ev.target.value;
    }
  });

  el.detailBody.addEventListener('keydown', (ev) => {
    if (ev.target && ev.target.classList && ev.target.classList.contains('gg-tree-dir') && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      const k = ev.target.dataset.dirKey;
      if (state.collapsedDirs.has(k)) state.collapsedDirs.delete(k);
      else state.collapsedDirs.add(k);
      renderDetails();
      const again = el.detailBody.querySelector(`.gg-tree-dir[data-dir-key="${CSS.escape(k)}"]`);
      if (again) again.focus({ preventScroll: true });
      return;
    }
    if (ev.target && ev.target.id === 'gg-commit-msg' && (ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
      ev.preventDefault();
      if (state.details && state.details.isUncommitted && state.details.staged.length > 0) {
        vscode.postMessage({ type: 'commit', message: state.commitDraft });
      }
    }
  });

  el.detailBody.addEventListener('click', (ev) => {
    const dirEl = ev.target.closest('.gg-tree-dir');
    if (dirEl) {
      const k = dirEl.dataset.dirKey;
      if (state.collapsedDirs.has(k)) state.collapsedDirs.delete(k);
      else state.collapsedDirs.add(k);
      renderDetails();
      return;
    }

    const actionBtn = ev.target.closest('[data-a]');
    if (actionBtn) {
      ev.stopPropagation();
      const a = actionBtn.dataset.a;
      if (a === 'copyHash') return vscode.postMessage({ type: 'copy', text: actionBtn.dataset.hash, label: 'Hash copiado.' });
      if (a === 'jumpCommit') return selectCommit(actionBtn.dataset.hash, false);
      if (a === 'checkout') return vscode.postMessage({ type: 'checkout', ref: actionBtn.dataset.ref });
      if (a === 'createBranch') return vscode.postMessage({ type: 'createBranch', startPoint: actionBtn.dataset.hash });
      if (a === 'cherryPick') return vscode.postMessage({ type: 'cherryPick', hash: actionBtn.dataset.hash });
      if (a === 'revert') return vscode.postMessage({ type: 'revert', hash: actionBtn.dataset.hash });
      if (a === 'reset') return vscode.postMessage({ type: 'reset', hash: actionBtn.dataset.hash });
      if (a === 'createTag') return vscode.postMessage({ type: 'createTag', hash: actionBtn.dataset.hash });
      if (a === 'aiExplain') return vscode.postMessage({ type: 'aiExplainCommit', hash: actionBtn.dataset.hash, mode: actionBtn.dataset.mode });
      if (a === 'startCompare') {
        showToast('Segure Shift e clique em outro commit da lista para comparar.', true);
        return;
      }
      if (a === 'swapCompare' && state.compareFrom && state.compareTo) {
        const tmp = state.compareFrom;
        state.compareFrom = state.compareTo;
        state.compareTo = tmp;
        renderToolbarMeta();
        renderRows();
        return vscode.postMessage({ type: 'compareCommits', fromHash: state.compareFrom, toHash: state.compareTo });
      }
      if (a === 'clearCompare') return el.compareClear.click();
      if (a === 'stage') return vscode.postMessage({ type: 'stageFile', filePath: actionBtn.dataset.path });
      if (a === 'unstage') return vscode.postMessage({ type: 'unstageFile', filePath: actionBtn.dataset.path });
      if (a === 'stageAll') return vscode.postMessage({ type: 'stageFile', filePath: '__ALL__' });
      if (a === 'unstageAll') return vscode.postMessage({ type: 'unstageFile', filePath: '__ALL__' });
      if (a === 'discard') return vscode.postMessage({ type: 'discardFile', filePath: actionBtn.dataset.path, isUntracked: actionBtn.dataset.untracked === '1' });
      if (a === 'openFile') return vscode.postMessage({ type: 'openFile', filePath: actionBtn.dataset.path });
      if (a === 'doCommit') return vscode.postMessage({ type: 'commit', message: state.commitDraft });
      if (a === 'aiCommitMsg') return vscode.postMessage({ type: 'aiCommitMessage', branch: state.details && state.details.branch });
      return;
    }

    const fileRow = ev.target.closest('.gg-file-row');
    if (!fileRow || !state.details) return;
    const mode = fileRow.dataset.fileMode;
    const rawIdx = fileRow.dataset.fileIdx;

    if (mode === 'uncommitted') {
      const [area, idxStr] = String(rawIdx).split(':');
      const list = state.details[area] || [];
      const f = list[Number(idxStr)];
      if (!f) return;
      const hasStaged = (state.details.staged || []).some((s) => s.path === f.path);
      vscode.postMessage({ type: 'openDiff', mode: 'uncommitted', file: f, headHash: state.details.headHash, hasStaged });
      return;
    }
    if (mode === 'compare') {
      const f = (state.details.files || [])[Number(rawIdx)];
      if (!f) return;
      vscode.postMessage({ type: 'openDiff', mode: 'compare', file: f, fromHash: state.details.fromHash, toHash: state.details.toHash });
      return;
    }
    const f = (state.details.files || [])[Number(rawIdx)];
    if (!f) return;
    vscode.postMessage({
      type: 'openDiff',
      mode: 'commit',
      file: f,
      hash: state.details.hash,
      parentHash: (state.details.parents && state.details.parents[0]) || '',
    });
  });

  document.addEventListener('keydown', (ev) => {
    const tag = (ev.target && ev.target.tagName) || '';
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if (ev.key === 'Escape') {
      if (!el.ctxMenu.hidden) {
        hideCtxMenu();
        return;
      }
      if (!el.detailPane.hidden && !typing) {
        el.detailClose.click();
      }
      return;
    }
    if (typing) return;

    if (ev.key === '/') {
      ev.preventDefault();
      el.search.focus();
      return;
    }
    if (ev.key === 'r' || ev.key === 'R') {
      ev.preventDefault();
      vscode.postMessage({ type: 'refresh' });
      return;
    }
    if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && state.data && state.data.commits && state.data.commits.length) {
      ev.preventDefault();
      const list = state.data.commits;
      const curIdx = list.findIndex((c) => c.hash === state.selectedHash);
      const nextIdx = ev.key === 'ArrowDown' ? Math.min(list.length - 1, curIdx + 1) : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
      const next = list[nextIdx];
      if (next) {
        selectCommit(next.hash, false);
        const rowEl = el.rows.querySelector(`.gg-row[data-hash="${CSS.escape(next.hash)}"]`);
        if (rowEl) rowEl.scrollIntoView({ block: 'nearest' });
      }
    }
  });

  let resizing = false;
  let startY = 0;
  let startH = 0;

  el.resizer.addEventListener('mousedown', (ev) => {
    resizing = true;
    startY = ev.clientY;
    startH = el.detailPane.getBoundingClientRect().height;
    el.resizer.classList.add('dragging');
    ev.preventDefault();
  });

  window.addEventListener('mousemove', (ev) => {
    if (!resizing) return;
    const dy = startY - ev.clientY;
    const nextH = Math.max(150, Math.min(window.innerHeight * 0.72, startH + dy));
    el.detailPane.style.height = `${Math.round(nextH)}px`;
  });

  window.addEventListener('mouseup', () => {
    if (!resizing) return;
    resizing = false;
    el.resizer.classList.remove('dragging');
  });

  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object' || !m.type) return;
    switch (m.type) {
      case 'graphData':
        state.repos = m.repos || [];
        state.filters = m.filters || state.filters;
        state.data = m.data;
        loadingMore = false;
        el.loadMore.disabled = false;
        renderToolbarMeta();
        renderRows();
        if (state.selectedHash && state.data && !(state.data.commits || []).some((c) => c.hash === state.selectedHash)) {
          if (state.selectedHash === 'UNCOMMITTED') {
            state.selectedHash = null;
            state.details = null;
            renderDetails();
          }
        }
        return;

      case 'empty':
        state.data = null;
        el.rows.innerHTML = '';
        el.loadMoreWrap.hidden = true;
        el.empty.hidden = false;
        el.empty.textContent = m.message || 'Nenhum repositório Git encontrado.';
        return;

      case 'commitDetails':
        state.details = m.details;
        renderDetails();
        return;

      case 'compareDetails':
        state.details = m.details;
        renderDetails();
        return;

      case 'aiCommitMessage':
        state.commitDraft = m.message || '';
        renderDetails();
        showToast('Sugestão de mensagem preenchida pela IA.', true);
        return;

      case 'commitCleared':
        state.commitDraft = '';
        state.selectedHash = null;
        state.details = null;
        renderDetails();
        return;

      case 'busy':
        state.busy[m.key] = !!m.on;
        el.btnFetch.disabled = !!state.busy.fetch;
        el.btnPull.disabled = !!state.busy.pull;
        el.btnPush.disabled = !!state.busy.push;
        if (m.key === 'aiMsg') renderDetails();
        return;

      case 'toast':
        // um erro ao carregar mais não pode deixar o botão travado
        if (!m.ok) {
          loadingMore = false;
          el.loadMore.disabled = false;
        }
        showToast(m.message, m.ok);
        return;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
