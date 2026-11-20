(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('hub');
  const logo = document.body.dataset.logo;
  const post = (m) => vscode.postMessage(m);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  function bar(p) {
    const cls = p > 0.8 ? ' warn' : p > 0.5 ? ' mid' : '';
    return `<div class="ubar"><div class="ubar-fill${cls}" data-w="${Math.round(p * 1000) / 10}"></div></div>`;
  }

  const ST = { connected: 'conectado', disconnected: 'desconectado', missing: 'não instalado', checking: 'verificando…' };
  const EFF = { minimal: 'mínimo', low: 'baixo', medium: 'médio', high: 'alto', xhigh: 'extra', max: 'máximo' };

  function render(s) {
    let h = `<div class="hub-top"><img class="hub-logo" src="${esc(logo)}" alt=""><div class="hub-name"><b>Apotheosys</b><span>central de IAs</span></div></div>`;
    h += '<button class="btn primary big" data-a="openChat">Abrir o chat</button>';

    const pend = s.pendingPermissions;
    let now;
    if (pend) now = `<div class="now alert" data-a="openChat"><span class="dot pulse"></span><div><b>${pend} ${pend === 1 ? 'permissão esperando' : 'permissões esperando'} você</b><span>clique para responder</span></div></div>`;
    else if (s.busy || s.runningAgents)
      now = `<div class="now busy" data-a="openChat"><span class="dot pulse"></span><div><b>Trabalhando</b><span>${s.runningAgents ? `${s.runningAgents} ${s.runningAgents === 1 ? 'agente rodando' : 'agentes rodando'}` : esc(s.orchestrator)}</span></div></div>`;
    else if (s.unseen) now = `<div class="now new" data-a="openChat"><span class="dot"></span><div><b>${s.unseen} ${s.unseen === 1 ? 'resposta nova' : 'respostas novas'}</b><span>${esc(s.title || 'na conversa atual')}</span></div></div>`;
    else now = `<div class="now idle"><span class="dot"></span><div><b>Livre</b><span>${esc(s.title ? 'conversa: ' + s.title : 'nenhuma tarefa rodando')}</span></div></div>`;
    h += now;

    h += '<div class="sec"><div class="sec-h">Orquestrador</div>';
    h += `<div class="kv"><span>Modelo</span><b>${esc(s.orchestrator || '—')}${s.effort ? ` <i>${esc(EFF[s.effort] || s.effort)}</i>` : ''}</b></div>`;
    h += `<div class="kv"><span>Autonomia</span><b>${esc(s.autonomy)}</b></div>`;
    h += `<div class="kv"><span>Acesso</span><b class="${s.accessLevel === 'full' ? 'danger' : ''}">${esc(s.accessLabel)}</b></div>`;
    if (s.fallback) h += `<div class="kv warn"><span>Reserva</span><b>${esc(s.fallback)}</b></div>`;
    h += '</div>';

    h += '<div class="sec"><div class="sec-h">IAs<span class="grow"></span><button class="linkbtn" data-a="accounts">gerenciar</button></div>';
    s.providers.forEach((p) => {
      const off = p.status === 'connected' && p.enabled === false;
      h += `<div class="ia${off ? ' off' : ''}"><div class="ia-row"><span class="acct-dot st-${off ? 'off' : esc(p.status)}"></span><b>${esc(p.name)}</b><span class="ia-st">${off ? 'desligado' : esc(ST[p.status] || p.status)}</span>`;
      if (p.status === 'connected') h += `<button class="switch small${off ? '' : ' on'}" data-a="toggleProvider" data-id="${esc(p.id)}" data-on="${off ? 'true' : 'false'}" title="${off ? 'Ligar' : 'Desligar sem sair da conta'}"><span></span></button>`;
      if (p.status === 'disconnected') h += `<button class="linkbtn" data-a="login" data-id="${esc(p.id)}">conectar</button>`;
      if (p.status === 'missing') h += `<button class="linkbtn" data-a="install" data-id="${esc(p.id)}">instalar</button>`;
      h += '</div>';
      (off ? [] : p.limits || []).forEach((l) => {
        h += `<div class="lim-row"><span>${esc(l.label)}</span><span class="${l.exhausted ? 'q-out' : ''}">${l.exhausted ? 'sem limite' + (l.until ? ', volta ' + esc(l.until) : '') : Math.round(l.utilization * 100) + '%'}</span></div>${bar(l.utilization)}`;
      });
      h += '</div>';
    });
    h += '<button class="linkbtn" data-a="usage">ver uso detalhado</button></div>';

    h += '<div class="sec"><div class="sec-h">Atalhos</div><div class="shortcuts">' +
      `<button class="sc" data-a="newChat"><b>Nova conversa</b></button>` +
      `<button class="sc" data-a="rules"><b>Regras</b><span>${s.rulesActive} ativas</span></button>` +
      `<button class="sc" data-a="settings"><b>Memória e skills</b><span>${s.memories} memórias · ${s.skills} skills</span></button>` +
      `<button class="sc" data-a="settings"><b>Configurações</b><span>acesso, limites</span></button>` +
      '</div></div>';

    h += '<div class="sec"><div class="sec-h">Conversas<span class="grow"></span><button class="linkbtn" data-a="history">ver todas</button></div>';
    if (!s.recent.length) h += '<div class="muted-line">As conversas aparecem aqui depois da primeira resposta.</div>';
    s.recent.forEach((r) => {
      h += `<button class="conv${r.current ? ' cur' : ''}" data-a="openSession" data-id="${esc(r.id)}"><span class="conv-t">${esc(r.title)}</span><span class="conv-m">${esc(r.when)} · ${r.turns} ${r.turns === 1 ? 'msg' : 'msgs'}${r.current ? ' · atual' : ''}</span></button>`;
    });
    h += '</div>';

    root.innerHTML = h;
    root.querySelectorAll('[data-w]').forEach((e) => (e.style.width = Math.min(100, Number(e.dataset.w)) + '%'));
  }

  root.addEventListener('click', (e) => {
    const t = e.target.closest('[data-a]');
    if (!t) return;
    post({ type: t.dataset.a, id: t.dataset.id, on: t.dataset.on });
  });

  window.addEventListener('message', (ev) => {
    if (ev.data.type === 'state') render(ev.data.state);
  });

  post({ type: 'ready' });
})();
