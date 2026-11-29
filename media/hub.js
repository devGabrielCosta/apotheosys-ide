(function () {
  'use strict';
  // side.js roda na mesma página (seções abaixo da Central) e reaproveita esta instância
  const vscode = window.__apoVs || (window.__apoVs = acquireVsCodeApi());
  const root = document.getElementById('hub');
  const logo = document.body.dataset.logo || '';
  const post = (m) => vscode.postMessage(m);
  const U = window.ApoUtils || {};
  const esc = U.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]));
  const cssEsc = U.cssEsc || ((s) => String(s == null ? '' : s).replace(/([^\w-])/g, '\\$1'));

  function clampRatio(p) {
    const n = Number(p);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
  }

  // as outras contas da fila (Claude, GPT, Gemini), cada uma com a % de uso dela
  function otherAccounts(p, off, barHtml) {
    const others = (p.accounts || []).filter((x) => !x.inUse);
    if (off || p.status !== 'connected' || !others.length) return '';
    const pct = (v) => (v == null ? '–' : Math.round(v * 100) + '%');
    let h = '<div class="acct-others"><div class="acct-others-h">Outras contas na fila</div>';
    others.forEach((x) => {
      const reading = x.five == null && x.week == null && !x.exhausted;
      const txt = x.exhausted
        ? 'sem cota' + (x.until ? ', volta ' + x.until : '')
        : reading
          ? 'lendo…'
          : '5h ' + pct(x.five) + ' · semana ' + pct(x.week) + (x.extra != null ? ' · Claude/GPT ' + pct(x.extra) : '');
      h += `<div class="lim-row acct-other${x.exhausted ? ' out' : ''}" title="${esc(x.ago ? 'lido ' + x.ago : 'ainda sem leitura')}"><span>${esc(String(x.pos))}. ${esc(x.label)}</span><span class="${x.exhausted ? 'q-out' : ''}">${esc(txt)}</span></div>`;
      if (!x.exhausted && x.five != null) h += barHtml(Math.min(1, Math.max(0, Number(x.five) || 0)));
    });
    return h + '</div>';
  }

  function bar(p) {
    const safe = clampRatio(p);
    const cls = safe > 0.8 ? ' warn' : safe > 0.5 ? ' mid' : '';
    return `<div class="ubar"><div class="ubar-fill${cls}" data-w="${Math.round(safe * 1000) / 10}"></div></div>`;
  }

  const ST = { connected: 'conectado', disconnected: 'desconectado', missing: 'não instalado', checking: 'verificando…' };
  let lastHtml = '';

  function render(s) {
    if (!s || typeof s !== 'object') return;
    const providers = Array.isArray(s.providers) ? s.providers : [];
    const recent = Array.isArray(s.recent) ? s.recent : [];

    let h = `<div class="hub-top"><img class="hub-logo" src="${esc(logo)}" alt="Logo do Apotheosys"><div class="hub-name"><b>Apotheosys</b><span>central de IAs</span></div></div>`;
    h += '<div class="hub-open-row"><button type="button" class="btn primary big" data-key="openChat" data-a="openChat">Abrir na lateral</button><button type="button" class="btn big" data-key="openEditor" data-a="openEditor" title="Abrir o chat como uma aba no meio do VS Code">Abrir no editor</button></div>';

    const pend = Number(s.pendingPermissions) || 0;
    let now;
    if (pend) {
      now = `<button type="button" class="now alert" data-drag="main" data-drag-label="Principal" data-key="now" data-a="openChat"><span class="dot pulse"></span><div><b>${pend} ${pend === 1 ? 'permissão esperando' : 'permissões esperando'} você</b><span>clique para responder</span></div></button>`;
    } else if (s.busy || s.runningAgents) {
      const ra = Number(s.runningAgents) || 0;
      now = `<button type="button" class="now busy" data-drag="main" data-drag-label="Principal" data-key="now" data-a="openChat"><span class="dot pulse"></span><div><b>Trabalhando</b><span>${ra ? `${ra} ${ra === 1 ? 'agente rodando' : 'agentes rodando'}` : esc(s.orchestrator || '')}</span></div></button>`;
    } else if (s.unseen) {
      const un = Number(s.unseen) || 1;
      now = `<button type="button" class="now new" data-drag="main" data-drag-label="Principal" data-key="now" data-a="openChat"><span class="dot"></span><div><b>${un} ${un === 1 ? 'resposta nova' : 'respostas novas'}</b><span>${esc(s.title || 'na conversa atual')}</span></div></button>`;
    } else {
      now = `<div class="now idle" data-drag="main" data-drag-label="Principal" role="status"><span class="dot"></span><div><b>Livre</b><span>${esc(s.title ? 'conversa: ' + s.title : 'nenhuma tarefa rodando')}</span></div></div>`;
    }
    h += now;

    h += '<div class="sec"><div class="sec-h">IAs<span class="grow"></span><button type="button" class="linkbtn" data-key="connectOther" data-a="connectOther">conectar outra</button><button type="button" class="linkbtn" data-key="accounts" data-a="accounts">gerenciar</button></div>';
    providers.forEach((p) => {
      const off = p.status === 'connected' && p.enabled === false;
      const stCls = off ? 'off' : esc(String(p.status || 'unknown').replace(/[^\w-]/g, ''));
      const pid = esc(p.id);
      const limits = Array.isArray(p.limits) ? p.limits : [];
      const outLim = !off && p.status === 'connected' ? limits.find((l) => l && l.exhausted) : null;
      const stText = off ? 'desligado' : outLim ? 'sem cota' + (outLim.until ? ', volta ' + outLim.until : '') : ST[p.status] || p.status;
      h += `<div class="ia${off ? ' off' : ''}${outLim ? ' out' : ''}"><div class="ia-row"><span class="acct-dot st-${outLim ? 'out' : stCls}"></span><b>${esc(p.name)}</b><span class="ia-st${outLim ? ' q-out' : ''}">${esc(stText)}</span>`;
      if (p.status === 'connected') {
        const checked = off ? 'false' : 'true';
        h += `<button type="button" role="switch" aria-checked="${checked}" aria-label="${off ? 'Ligar' : 'Desligar'} ${esc(p.name)}" class="switch small${off ? '' : ' on'}" data-key="prov-${pid}" data-a="toggleProvider" data-id="${pid}" data-on="${off ? 'true' : 'false'}" title="${off ? 'Ligar' : 'Desligar sem sair da conta'}"><span></span></button>`;
      }
      if (p.status === 'disconnected') {
        h += `<button type="button" class="linkbtn" data-key="login-${pid}" data-a="login" data-id="${pid}">conectar</button>`;
      }
      if (p.status === 'missing') {
        h += `<button type="button" class="linkbtn" data-key="install-${pid}" data-a="install" data-id="${pid}">instalar</button>`;
      }
      h += '</div>';
      // conta em uso nesta janela + acesso às outras contas (Claude e GPT)
      if (p.account && p.status === 'connected') {
        const a = p.account;
        const pos = a.total > 1 ? ` · ${a.pos} de ${a.total} na fila` : '';
        h += `<div class="lim-row acct-line"><span title="Conta em uso nesta janela">Conta: ${esc(a.label || 'da máquina')}${esc(pos)}</span><button type="button" class="linkbtn" data-key="accts-${pid}" data-a="manageAccounts" data-id="${pid}">${a.total > 1 ? 'contas e fila' : '+ outra conta'}</button></div>`;
      }
      (off ? [] : limits).forEach((l) => {
        if (!l) return;
        const util = l.exhausted ? 1 : clampRatio(l.utilization);
        const txt = U.quotaText ? U.quotaText(l) : l.exhausted ? 'esgotado' : Math.round(util * 100) + '%';
        h += `<div class="lim-row"><span>${esc(l.label)}</span><span class="${l.exhausted ? 'q-out' : ''}">${esc(txt)}</span></div>${bar(util)}`;
        if (l.forecast) h += `<div class="lim-fc${/acaba/.test(l.forecast) ? ' soon' : ''}">${esc(l.forecast)}</div>`;
      });
      h += otherAccounts(p, off, bar);
      h += '</div>';
    });
    h += '<button type="button" class="linkbtn" data-key="usage" data-a="usage">ver uso detalhado</button></div>';

    h +=
      '<div class="sec"><div class="sec-h">Atalhos</div><div class="shortcuts">' +
      `<button type="button" class="sc" data-key="newChat" data-a="newChat"><b>Nova conversa</b></button>` +
      `<button type="button" class="sc" data-key="rules" data-a="rules"><b>Regras</b><span>${Number(s.rulesActive) || 0} ativas</span></button>` +
      `<button type="button" class="sc" data-key="settings-memoria" data-a="settings" data-tab="memoria"><b>Memória e skills</b><span>${Number(s.memories) || 0} memórias · ${Number(s.skills) || 0} skills</span></button>` +
      `<button type="button" class="sc" data-key="settings-acesso" data-a="settings" data-tab="acesso"><b>Configurações</b><span>acesso, limites</span></button>` +
      '</div></div>';

    h += '<div class="sec"><div class="sec-h">Conversas<span class="grow"></span><button type="button" class="linkbtn" data-key="history" data-a="history">ver todas</button></div>';
    if (!recent.length) h += '<div class="muted-line">As conversas aparecem aqui depois da primeira resposta.</div>';
    recent.forEach((r) => {
      const rid = esc(r.id);
      const turns = Number(r.turns) || 0;
      h += `<button type="button" class="conv${r.current ? ' cur' : ''}" data-drag="session:${rid}" data-drag-label="${esc(r.title)}" data-key="conv-${rid}" data-a="openSession" data-id="${rid}"><span class="conv-t">${esc(r.title)}</span><span class="conv-m">${esc(r.when)} · ${turns} ${turns === 1 ? 'msg' : 'msgs'}${r.current ? ' · atual' : ''}</span></button>`;
    });
    h += '</div>';

    if (h === lastHtml) return;
    lastHtml = h;

    const scrollTop = window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
    const ae = document.activeElement;
    const focusKey = ae && root.contains(ae) && ae.dataset ? ae.dataset.key || '' : '';

    root.innerHTML = h;
    root.querySelectorAll('[data-w]').forEach((e) => {
      const w = Number(e.dataset.w);
      e.style.width = (Number.isFinite(w) ? Math.min(100, Math.max(0, w)) : 0) + '%';
    });

    window.scrollTo(0, scrollTop);
    if (focusKey) {
      const target = root.querySelector(`[data-key="${cssEsc(focusKey)}"]`);
      if (target) target.focus({ preventScroll: true });
    }
  }

  let dragState = null;
  let suppressClick = false;
  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const t = e.target.closest('[data-drag]');
    if (!t) return;
    dragState = { el: t, id: t.dataset.drag, label: t.dataset.dragLabel || 'Apotheosys', sx: e.clientX, sy: e.clientY, pid: e.pointerId, moved: false };
    try {
      t.setPointerCapture(e.pointerId);
    } catch {}
  });
  root.addEventListener('pointermove', (e) => {
    if (!dragState) return;
    if (!dragState.moved) {
      if (Math.hypot(e.clientX - dragState.sx, e.clientY - dragState.sy) < 6) return;
      dragState.moved = true;
      document.body.classList.add('tab-dragging');
    }
    post({ type: 'hubPointerDrag', phase: 'move', id: dragState.id, label: dragState.label, clientX: e.clientX, clientY: e.clientY });
  });
  const finishHubDrag = (e, cancelled) => {
    if (!dragState) return;
    const st = dragState;
    dragState = null;
    try {
      st.el.releasePointerCapture(st.pid);
    } catch {}
    document.body.classList.remove('tab-dragging');
    if (!st.moved) return;
    suppressClick = true;
    setTimeout(() => {
      suppressClick = false;
    }, 60);
    post({
      type: 'hubPointerDrag',
      phase: cancelled ? 'cancel' : 'end',
      id: st.id,
      label: st.label,
      clientX: e ? e.clientX : 0,
      clientY: e ? e.clientY : 0,
      innerW: window.innerWidth,
      innerH: window.innerHeight,
    });
  };
  root.addEventListener('pointerup', (e) => finishHubDrag(e, false));
  root.addEventListener('pointercancel', (e) => finishHubDrag(e, true));

  root.addEventListener('click', (e) => {
    if (suppressClick) return;
    const t = e.target.closest('[data-a]');
    if (!t) return;
    const msg = { type: t.dataset.a };
    if (t.dataset.id !== undefined) msg.id = t.dataset.id;
    if (t.dataset.on !== undefined) msg.on = t.dataset.on;
    if (t.dataset.tab !== undefined) msg.tab = t.dataset.tab;
    post(msg);
  });

  window.addEventListener('message', (ev) => {
    if (!ev.data || typeof ev.data !== 'object') return;
    // estado com "kind" é de uma seção (side.js), não da Central
    if (ev.data.type === 'state' && !ev.data.kind) render(ev.data.state);
  });

  post({ type: 'ready' });
})();
