(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const msgs = $('messages');
  const empty = $('empty');
  const input = $('input');
  const sendBtn = $('send');
  const optsEl = $('opts');
  const usageEl = $('usage');
  const banner = $('banner');
  const ctxBtn = $('ctx');
  const slashEl = $('slash');
  const subtitleEl = $('subtitle');
  const working = $('working');
  const modelBtn = $('modelBtn');
  const picker = $('picker');
  const usagePop = $('usagePop');
  const accountsPop = $('accountsPop');
  const post = (m) => vscode.postMessage(m);
  const SVGNS = 'http://www.w3.org/2000/svg';
  const ICON_CHECK = '<svg viewBox="0 0 16 16" class="ic-check"><path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_CHEVRON = '<svg viewBox="0 0 16 16" class="ic-chev"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const EFF_LABEL = { low: 'Baixo', medium: 'Médio', high: 'Alto', xhigh: 'Extra', max: 'Máximo' };

  let orchestrators = [];
  let orchestrator = null;
  let orchLabel = '';
  let effort = null;
  let engineKind = '';

  const zeroUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thought: 0, costUsd: 0, hasCost: false, turns: 0, durationMs: 0, byModel: {} });
  const usage = { ctx: null, totals: zeroUsage(), last: null, limits: null, plans: {}, subs: {}, loading: [] };

  const ICON_SEND = '<svg viewBox="0 0 16 16"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_STOP = '<svg viewBox="0 0 16 16"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/></svg>';
  const ICON_FILE = '<svg viewBox="0 0 16 16" class="ic"><path d="M4 1.5h5L12.5 5v9.5h-8.5z M9 1.5V5h3.5" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';

  let state = vscode.getState() || {};
  let attach = state.attach !== false;
  let busy = false;
  let loading = false;
  let turn = null;
  let cur = null;
  let lastUser = null;
  let activeFile = null;
  let commands = [];
  let slashItems = [];
  let slashIdx = 0;
  let stick = true;
  let turnStartedAt = 0;
  let replaying = false;
  let subLimits = null;
  let pendingTurn = null;
  let pendingTimer = null;
  const tools = new Map();


  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }
  function pre(text, cls) {
    const p = el('pre', cls);
    p.textContent = text;
    return p;
  }
  function truncate(s, n) {
    n = n || 6000;
    s = String(s || '');
    return s.length > n ? s.slice(0, n) + `\n… (+${s.length - n} caracteres)` : s;
  }
  function basename(p) {
    return String(p || '').split(/[\\/]/).filter(Boolean).pop() || p;
  }
  function cleanTitle(t) {
    return String(t || '').replace(/(?:\/?[A-Za-z]:)?(?:[\\/][^\s\\/]+)+[\\/]([^\s\\/]+)/g, '$1');
  }
  function fmt(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + 'M';
    if (n >= 1e3) return Math.round(n / 1e3) + 'k';
    return String(n);
  }


  function safeHref(u) {
    if (/^(https?|file|mailto|vscode):/i.test(u)) return u;
    if (/^[a-z][\w+.-]*:/i.test(u)) return null;
    return u;
  }

  function inline(s) {
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push(c);
      return '\u0000' + (codes.length - 1) + '\u0000';
    });
    s = esc(s);
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, t, u) => {
      const h = safeHref(u.replace(/&amp;/g, '&'));
      return h ? `<a href="#" data-href="${esc(h)}">${t}</a>` : t;
    });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, pre1, u) => `${pre1}<a href="#" data-href="${u}">${u}</a>`);
    s = s
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, n) => {
      const c = codes[n];
      const looksPath = /^[\w./\\-]+\.[a-z0-9]{1,8}(:\d+)?$/i.test(c) && /[\\/.]/.test(c);
      return looksPath ? `<code class="path" data-href="${esc(c.replace(/:\d+$/, ''))}" data-line="${(c.match(/:(\d+)$/) || [])[1] || ''}">${esc(c)}</code>` : `<code>${esc(c)}</code>`;
    });
  }

  function codeBlock(code, lang) {
    return (
      `<div class="code"><div class="code-head"><span>${esc(lang || 'código')}</span><button class="copy" title="Copiar">Copiar</button></div>` +
      `<pre><code>${esc(code)}</code></pre></div>`
    );
  }

  function table(rows) {
    const cells = (r) => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
    const head = cells(rows[0]);
    const body = rows.slice(2).map(cells);
    return (
      '<div class="tbl"><table><thead><tr>' + head.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>' +
      body.map((r) => '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') +
      '</tbody></table></div>'
    );
  }

  function md(src) {
    const out = [];
    const lines = String(src).replace(/\r/g, '').split('\n');
    let para = [];
    let list = null;
    const flushPara = () => {
      if (para.length) out.push('<p>' + inline(para.join('\n')).replace(/\n/g, '<br>') + '</p>');
      para = [];
    };
    const flushList = () => {
      if (list) out.push(`<${list.tag}>` + list.items.map((x) => `<li>${inline(x)}</li>`).join('') + `</${list.tag}>`);
      list = null;
    };
    const flush = () => {
      flushPara();
      flushList();
    };
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      let m;
      if ((m = line.match(/^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/))) {
        flush();
        const fence = m[1];
        const code = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(fence)) code.push(lines[i++]);
        i++;
        out.push(codeBlock(code.join('\n'), m[2]));
        continue;
      }
      if ((m = line.match(/^(#{1,6})\s+(.*)/))) {
        flush();
        const n = Math.min(m[1].length + 2, 6);
        out.push(`<h${n}>${inline(m[2])}</h${n}>`);
        i++;
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
        flush();
        const rows = [];
        while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++]);
        out.push(table(rows));
        continue;
      }
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        flush();
        out.push('<hr>');
        i++;
        continue;
      }
      if (/^\s*>/.test(line)) {
        flush();
        const q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
        out.push('<blockquote>' + md(q.join('\n')) + '</blockquote>');
        continue;
      }
      if ((m = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)/))) {
        flushPara();
        const tag = /\d/.test(m[1]) ? 'ol' : 'ul';
        if (!list || list.tag !== tag) {
          flushList();
          list = { tag, items: [] };
        }
        list.items.push(m[2]);
        i++;
        continue;
      }
      if (!line.trim()) {
        flush();
        i++;
        continue;
      }
      if (list && /^\s{2,}\S/.test(line)) {
        list.items[list.items.length - 1] += ' ' + line.trim();
        i++;
        continue;
      }
      flushList();
      para.push(line);
      i++;
    }
    flush();
    return out.join('');
  }


  msgs.addEventListener('scroll', () => {
    stick = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 60;
  });
  function scroll(force) {
    if (force) stick = true;
    if (stick) msgs.scrollTop = msgs.scrollHeight;
  }


  function reset(isLoading) {
    turn = cur = lastUser = null;
    tools.clear();
    loading = !!isLoading;
    [...msgs.children].forEach((c) => c !== empty && c.remove());
    empty.hidden = false;
    usage.ctx = null;
    usage.totals = zeroUsage();
    usage.last = null;
    renderUsage();
    stick = true;
  }

  function add(node) {
    empty.hidden = true;
    msgs.appendChild(node);
    scroll();
    return node;
  }

  function addUser(text, file, images) {
    const b = el('div', 'user');
    if (Array.isArray(images) && images.length) {
      const g = el('div', 'user-imgs');
      images.forEach((img) => {
        const im = document.createElement('img');
        im.src = img.url;
        g.appendChild(im);
      });
      b.appendChild(g);
    }
    const t = el('div', 'user-text');
    t.innerHTML = esc(text).replace(/(^|\s)(@[\w.-]+)/g, '$1<span class="mention">$2</span>');
    b.appendChild(t);
    if (file) b.appendChild(el('div', 'user-file', ICON_FILE + esc(file)));
    if (typeof images === 'number' && images) b.appendChild(el('div', 'user-file', `${images} ${images === 1 ? 'imagem' : 'imagens'}`));
    b._text = text;
    finalizePending();
    turn = cur = null;
    turnStartedAt = Date.now();
    lastUser = b;
    add(b);
    scroll(true);
    return b;
  }

  function ensureTurn() {
    if (!turn && pendingTurn && !busy) {
      turn = pendingTurn;
      subagentsReturned(turn._flow);
    }
    if (!turn) {
      turn = add(el('div', 'turn'));
      lastUser = null;
    }
    return turn;
  }

  const dirty = new Set();
  function queueRender(block) {
    dirty.add(block);
    if (dirty.size === 1) {
      requestAnimationFrame(() => {
        dirty.forEach((b) => (b.body.innerHTML = md(b.text)));
        dirty.clear();
        scroll();
      });
    }
  }

  function closeThought() {
    if (cur && cur.kind === 'thought') cur.summary.textContent = 'Raciocínio';
  }

  function chunk(kind, content) {
    const text = content && content.type === 'text' ? content.text : '';
    if (!text) return;
    ensureTurn();
    if (!cur || cur.kind !== kind) {
      closeThought();
      if (kind === 'thought') {
        const d = el('details', 'thought');
        const s = el('summary', null, 'Pensando…');
        const body = el('div', 'md');
        d.append(s, body);
        turn.appendChild(d);
        cur = { kind, text: '', body, summary: s };
      } else {
        const body = el('div', 'md answer');
        turn.appendChild(body);
        cur = { kind, text: '', body };
      }
    }
    cur.text += text;
    queueRender(cur);
  }

  const KIND = { read: 'Ler', edit: 'Editar', delete: 'Apagar', move: 'Mover', search: 'Buscar', execute: 'Terminal', think: 'Pensar', fetch: 'Web', switch_mode: 'Modo', agent: 'Agente', gemini: 'Gemini', claude: 'Claude', gpt: 'GPT', other: 'Ferramenta' };
  const STATUS = { pending: 'aguardando', in_progress: 'rodando', completed: 'feito', failed: 'falhou' };

  function fileLink(p, line) {
    const a = el('a', 'loc', ICON_FILE + esc(basename(p)) + (line ? ':' + line : ''));
    a.href = '#';
    a.title = p;
    a.dataset.href = p;
    if (line) a.dataset.line = line;
    return a;
  }

  function diffView(c) {
    const wrap = el('div', 'diff');
    if (c.path) wrap.appendChild(fileLink(c.path));
    const a = c.oldText ? String(c.oldText).split('\n') : [];
    const b = c.newText ? String(c.newText).split('\n') : [];
    let s = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    let ea = a.length - 1;
    let eb = b.length - 1;
    while (ea >= s && eb >= s && a[ea] === b[eb]) {
      ea--;
      eb--;
    }
    const rows = [];
    for (let i = Math.max(0, s - 2); i < s; i++) rows.push([' ', a[i]]);
    for (let i = s; i <= ea; i++) rows.push(['-', a[i]]);
    for (let i = s; i <= eb; i++) rows.push(['+', b[i]]);
    for (let i = ea + 1; i <= Math.min(a.length - 1, ea + 2); i++) rows.push([' ', a[i]]);
    const body = el('pre', 'diff-body');
    rows.slice(0, 400).forEach(([k, l]) => {
      const ln = el('div', k === '+' ? 'add' : k === '-' ? 'del' : 'ctx');
      ln.textContent = k + ' ' + l;
      body.appendChild(ln);
    });
    if (rows.length > 400) body.appendChild(el('div', 'ctx', esc(`… mais ${rows.length - 400} linhas`)));
    wrap.appendChild(body);
    return wrap;
  }

  function commandOf(d) {
    const r = d.rawInput || d.args || {};
    return r.CommandLine || r.command || r.cmd || '';
  }

  function renderTool(t) {
    const d = t.data;
    const n = t.node;
    const st = d.status || 'pending';
    const open = n.classList.contains('open');
    n.className = 'tool st-' + st + (open ? ' open' : '');
    n.querySelector('.kind').textContent = KIND[d.kind] || KIND.other;
    const te = n.querySelector('.title');
    te.textContent = cleanTitle(d.title || d.name || '');
    te.title = d.title || '';
    n.querySelector('.st').textContent = STATUS[st] || st;
    n.classList.toggle('k-agent', d.kind === 'agent' || d.kind === 'claude');
    n.classList.toggle('k-gemini', d.kind === 'gemini');
    n.classList.toggle('k-gpt', d.kind === 'gpt');
    let sub = n.querySelector('.sub');
    if (t.sub) {
      if (!sub) {
        sub = el('div', 'sub');
        n.insertBefore(sub, n.querySelector('.tool-body'));
      }
      sub.textContent = `${t.sub.count} ${t.sub.count === 1 ? 'ação' : 'ações'} · ${KIND[t.sub.kind] || 'Ferramenta'}: ${cleanTitle(t.sub.title)}`;
    }
    const body = n.querySelector('.tool-body');
    body.innerHTML = '';
    const cmd = commandOf(d);
    if (cmd && d.kind === 'execute') body.appendChild(pre('$ ' + cmd, 'cmd'));
    const locs = el('div', 'locs');
    (d.locations || []).forEach((l) => l && l.path && locs.appendChild(fileLink(l.path, l.line)));
    if (locs.childNodes.length && !(d.content || []).some((c) => c.type === 'diff')) body.appendChild(locs);
    let hasOut = false;
    (d.content || []).forEach((c) => {
      if (c.type === 'diff') body.appendChild(diffView(c));
      else if (c.type === 'content' && c.content && c.content.type === 'text' && c.content.text) {
        body.appendChild(pre(truncate(c.content.text), 'out'));
        hasOut = true;
      }
    });
    const isAgent = AGENT_KINDS[d.kind];
    const packet = isAgent && (d.rawInput || d.args || {}).prompt;
    if (packet) {
      body.insertBefore(pre(truncate(packet, 8000), 'out packet'), body.firstChild);
      body.insertBefore(el('div', 'io-label', 'O que ele recebeu'), body.firstChild);
    }
    if (!hasOut && d.rawOutput && typeof d.rawOutput.output === 'string' && d.rawOutput.output.trim()) {
      if (isAgent) body.appendChild(el('div', 'io-label', 'O que ele devolveu'));
      body.appendChild(pre(truncate(d.rawOutput.output), 'out'));
    }
    n.classList.toggle('noBody', !body.childNodes.length);
  }

  function toolCall(u) {
    let t = tools.get(u.toolCallId);
    if (!t) {
      ensureTurn();
      closeThought();
      cur = null;
      const node = el(
        'div',
        'tool',
        '<div class="tool-head"><span class="dot"></span><span class="kind"></span><span class="title"></span><span class="st"></span></div><div class="tool-body"></div>'
      );
      node.querySelector('.tool-head').addEventListener('click', () => node.classList.toggle('open'));
      t = { data: {}, node };
      tools.set(u.toolCallId, t);
      if (!AGENT_KINDS[u.kind]) turn.appendChild(node);
    }
    Object.keys(u).forEach((k) => {
      if (k === 'subActivity') {
        t.sub = { count: ((t.sub && t.sub.count) || 0) + 1, kind: u.subActivity.kind, title: u.subActivity.title };
      } else if (k === 'agentStats') {
        t.data.agentStats = { ...(t.data.agentStats || {}), ...u.agentStats };
      } else if (u[k] !== undefined && u[k] !== null && k !== 'sessionUpdate') t.data[k] = u[k];
    });
    if (t.data.status === 'failed') t.node.classList.add('open');
    renderTool(t);
    if (AGENT_KINDS[t.data.kind]) agentNode(t, u.toolCallId);
    scroll();
  }


  const AGENT_KINDS = { agent: 1, gemini: 1, claude: 1, gpt: 1 };
  const flows = new Set();

  function fmtDur(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}min ${s % 60}s`;
  }

  function scheduleDraw(f) {
    if (f.drawQueued) return;
    f.drawQueued = true;
    requestAnimationFrame(() => {
      f.drawQueued = false;
      drawFlow(f);
    });
  }

  function createFlow(requestText) {
    ensureTurn();
    closeThought();
    cur = null;
    const f = { rows: [], nodes: new Map(), edges: new Map() };
    f.el = el('div', 'flow');
    f.head = el('div', 'flow-head', '<span class="flow-title">Fluxo de agentes</span><span class="flow-sum"></span>');
    f.stage = el('div', 'flow-stage');
    f.svg = document.createElementNS(SVGNS, 'svg');
    f.svg.setAttribute('class', 'flow-edges');
    f.rowsEl = el('div', 'flow-rows');
    f.stage.append(f.svg, f.rowsEl);
    f.detail = el('div', 'flow-detail');
    f.el.append(f.head, f.stage, f.detail);
    turn.appendChild(f.el);
    turn._flow = f;
    if (requestText) {
      const short = requestText.replace(/\s+/g, ' ').trim();
      addRow(f, [makeNode(f, 'request', { title: 'Seu pedido', sub: short.length > 70 ? short.slice(0, 70) + '…' : short, eng: 'user', status: 'done', root: true, request: true })]);
    }
    addRow(f, [makeNode(f, 'root', { title: orchLabel || 'Orquestrador', sub: 'analisando o pedido', eng: engineKind, status: 'running', root: true, start: turnStartedAt || Date.now() })]);
    f.ro = new ResizeObserver(() => scheduleDraw(f));
    f.ro.observe(f.stage);
    flows.add(f);
    flowSummary(f);
    return f;
  }

  function addRow(f, nodes, agents) {
    const r = el('div', 'flow-row');
    nodes.forEach((n) => r.appendChild(n.el));
    f.rowsEl.appendChild(r);
    f.rows.push({ el: r, nodes, agents: !!agents });
    scheduleDraw(f);
  }

  function agentCount(f) {
    let n = 0;
    f.nodes.forEach((x) => x.tool && n++);
    return n;
  }

  function rootPhase(f) {
    const root = f.nodes.get('root');
    if (!root || root.status !== 'running') return;
    const agents = [...f.nodes.values()].filter((x) => x.tool);
    root.sub = !agents.length
      ? 'analisando o pedido'
      : f.waiting
      ? 'esperando os subagentes voltarem'
      : agents.some((x) => x.status === 'running')
      ? 'distribuindo e acompanhando'
      : 'juntando as respostas';
    paintNode(root);
  }

  function makeNode(f, id, o) {
    const n = Object.assign({ id, f, start: Date.now(), end: null, actions: 0, tokens: 0 }, o);
    n.el = el('div', 'fnode', '<div class="fn-top"><span class="fn-dot"></span><span class="fn-title"></span><span class="fn-st"></span></div><div class="fn-sub"></div><div class="fn-stats"></div>');
    n.el.addEventListener('click', () => toggleDetail(f, n));
    f.nodes.set(id, n);
    paintNode(n);
    return n;
  }

  function subOverLimit(n) {
    if (!n.subId || n.status !== 'running') return '';
    const lim = subLimits || {};
    const mins = (Date.now() - n.start) / 60000;
    if (lim.maxMinutes && mins > lim.maxMinutes) return `passou de ${lim.maxMinutes} min`;
    if (lim.maxSteps && n.actions > lim.maxSteps) return `passou de ${lim.maxSteps} passos`;
    return '';
  }

  function paintNode(n) {
    const warn = subOverLimit(n);
    n.el.className =
      `fnode eng-${n.eng || 'x'} st-${n.status}` + (n.root ? ' root' : '') + (n.final ? ' final' : '') + (n.open ? ' open' : '') + (n.tool ? ' clickable' : '') + (warn ? ' warn' : '') + (n.killed ? ' killed' : '');
    const q = (s) => n.el.querySelector(s);
    q('.fn-title').textContent = n.title || '';
    q('.fn-sub').textContent = warn ? `⚠ ${warn}${n.activity ? ' · ' + n.activity : ''}` : n.killed ? 'encerrado' : n.subId && n.status === 'running' && n.activity ? n.activity : n.sub || '';
    q('.fn-st').textContent = n.status === 'done' ? '✓' : n.status === 'failed' ? '✕' : '';
    const parts = [];
    if (n.model) parts.push(n.model);
    if (n.actions) parts.push(`${n.actions} ${n.subId ? (n.actions === 1 ? 'passo' : 'passos') : n.actions === 1 ? 'ação' : 'ações'}`);
    if (n.tokens) parts.push(`${fmt(n.tokens)} ${n.subId ? 'de contexto' : 'tokens'}`);
    if (!n.final && !n.request) parts.push(fmtDur((n.end || Date.now()) - n.start));
    q('.fn-stats').textContent = parts.join(' · ');
    n.el.title = n.activity ? `Agora: ${n.activity}` : n.sub || '';
    let kill = q('.fn-kill');
    if (n.subId && n.status === 'running') {
      if (!kill) {
        kill = el('button', 'fn-kill', '■');
        kill.title = 'Encerrar este subagente';
        kill.addEventListener('click', (e) => {
          e.stopPropagation();
          post({ type: 'killSubagent', id: n.subId });
        });
        q('.fn-top').appendChild(kill);
      }
    } else if (kill) kill.remove();
  }

  const subNodes = new Map();

  function normRole(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function applySubagents(list) {
    bgRunning = (list || []).filter((x) => x.status === 'running').length;
    renderWorking();
    const candidates = [];
    flows.forEach((f) => f.nodes.forEach((n) => n.tool && n.tool.data.asyncAgent && !n.subId && candidates.push(n)));
    (list || []).forEach((sub) => {
      let n = subNodes.get(sub.id);
      if (!n) {
        const fresh = (c) => replaying || !sub.startedAt || sub.startedAt >= c.start - 120000;
        n = candidates.find((c) => !c.subId && fresh(c) && normRole(c.title) === normRole(sub.role)) || candidates.find((c) => !c.subId && fresh(c) && !sub.role);
        if (!n) return;
        n.subId = sub.id;
        subNodes.set(sub.id, n);
      }
      if (sub.role) n.title = sub.role;
      if (sub.startedAt) n.start = sub.startedAt;
      n.actions = sub.steps || 0;
      n.tokens = sub.context || 0;
      n.activity = sub.activity || '';
      n.killed = sub.status === 'killed';
      n.status = sub.status === 'running' ? 'running' : sub.status === 'done' ? 'done' : 'failed';
      n.end = n.status === 'running' ? null : sub.lastAt || Date.now();
      if (n.tool) n.tool.returned = n.status !== 'running';
      paintNode(n);
      rootPhase(n.f);
      flowSummary(n.f);
      scheduleDraw(n.f);
    });
  }

  function agentNode(t, id) {
    const d = t.data;
    if (!t.fnode) {
      const f = (turn && turn._flow) || createFlow();
      const last = f.rows[f.rows.length - 1];
      const parallel = last.agents && last.nodes.some((n) => n.status === 'running');
      const node = makeNode(f, id, { status: 'running', eng: d.kind === 'agent' ? 'claude' : d.kind, tool: t });
      if (parallel) {
        last.el.appendChild(node.el);
        last.nodes.push(node);
        scheduleDraw(f);
      } else addRow(f, [node], true);
      t.node.hidden = true;
      f.detail.appendChild(t.node);
      t.fnode = node;
    }
    const n = t.fnode;
    if (n.subId) {
      paintNode(n);
      return;
    }
    const ri = d.rawInput || d.args || {};
    const s = d.agentStats || {};
    if (d.kind === 'agent') {
      n.title = s.agentType || ri.subagent_type || 'agente';
      n.sub = ri.description || cleanTitle(d.title || '');
    } else if (d.kind === 'gemini') {
      n.title = 'Gemini';
      n.model = ri.model ? String(ri.model).replace(/^gemini-/, '') : '';
      n.sub = cleanTitle(d.title || '');
    } else if (d.kind === 'gpt') {
      n.title = 'GPT';
      n.model = ri.model || '';
      n.sub = cleanTitle(d.title || '');
    } else {
      n.title = ri.agent ? 'Claude · ' + ri.agent : 'Claude';
      n.model = ri.model || '';
      n.sub = cleanTitle(d.title || '');
    }
    n.actions = s.toolUses != null ? s.toolUses : (t.sub && t.sub.count) || 0;
    n.tokens = s.tokens || 0;
    if (s.activity) n.activity = s.activity;
    if (!n.model && ri.model && d.kind === 'agent') n.model = String(ri.model).replace(/_/g, '-');
    let st = d.status === 'completed' ? 'done' : d.status === 'failed' ? 'failed' : 'running';
    if (d.asyncAgent && st === 'done' && !t.returned) st = 'running';
    if (st !== 'running' && !n.end) n.end = s.durationMs ? n.start + s.durationMs : Date.now();
    n.status = st;
    paintNode(n);
    rootPhase(n.f);
    flowSummary(n.f);
    scheduleDraw(n.f);
  }

  function flowSummary(f) {
    const agents = [...f.nodes.values()].filter((n) => n.tool);
    if (!agents.length) {
      f.head.querySelector('.flow-sum').textContent = 'decidindo quem faz o quê';
      return;
    }
    const running = agents.filter((n) => n.status === 'running').length;
    const tokens = agents.reduce((a, n) => a + (n.tokens || 0), 0);
    const parts = [`${agents.length} ${agents.length === 1 ? 'agente' : 'agentes'}`];
    if (running) parts.push(`${running} rodando`);
    if (tokens) parts.push(`${fmt(tokens)} tokens`);
    f.head.querySelector('.flow-sum').textContent = parts.join(' · ');
  }

  function toggleDetail(f, n) {
    if (!n.tool) return;
    const opening = !n.open;
    f.nodes.forEach((x) => {
      if (x.tool) {
        x.open = false;
        x.tool.node.hidden = true;
        paintNode(x);
      }
    });
    if (opening) {
      n.open = true;
      n.tool.node.hidden = false;
      n.tool.node.classList.add('open');
      paintNode(n);
    }
  }

  function hasAsyncRunning(f) {
    return [...f.nodes.values()].some((n) => n.tool && n.tool.data.asyncAgent && n.status === 'running' && (n.subId || !n.tool.returned));
  }

  function subagentsReturned(f) {
    if (!f) return;
    f.nodes.forEach((n) => {
      if (n.tool && n.tool.data.asyncAgent && !n.tool.returned && !n.subId) {
        n.tool.returned = true;
        agentNode(n.tool, n.id);
      }
    });
    f.waiting = false;
    rootPhase(f);
  }

  function bumpPending() {
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(finalizePending, 6000);
  }

  function finalizePending() {
    clearTimeout(pendingTimer);
    if (!pendingTurn) return;
    const t = pendingTurn;
    pendingTurn = null;
    if (t._flow) {
      subagentsReturned(t._flow);
      finishFlow(t._flow, 'end_turn');
    }
    if (turn === t) turn = cur = null;
  }

  function finishFlow(f, stopReason, durationMs) {
    const root = f.nodes.get('root');
    f.nodes.forEach((n) => {
      if (n.status === 'running' && !n.root && !n.subId) {
        n.status = stopReason === 'cancelled' || stopReason === 'error' ? 'failed' : 'done';
        n.end = n.end || Date.now();
        paintNode(n);
      }
    });
    root.status = stopReason === 'error' ? 'failed' : 'done';
    root.end = durationMs ? root.start + durationMs : Date.now();
    paintNode(root);
    const final = makeNode(f, 'final', { title: stopReason === 'cancelled' ? 'Interrompido' : 'Resposta', sub: 'síntese do orquestrador', eng: engineKind, status: stopReason === 'cancelled' ? 'failed' : 'done', final: true });
    addRow(f, [final]);
    flowSummary(f);
  }

  function drawFlow(f) {
    if (!f.stage.isConnected) return;
    const box = f.stage.getBoundingClientRect();
    if (!box.width) return;
    f.svg.setAttribute('width', box.width);
    f.svg.setAttribute('height', box.height);
    f.svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
    const want = new Set();
    for (let r = 1; r < f.rows.length; r++) {
      for (const a of f.rows[r - 1].nodes) {
        for (const b of f.rows[r].nodes) {
          const key = a.id + '>' + b.id;
          want.add(key);
          const ra = a.el.getBoundingClientRect();
          const rb = b.el.getBoundingClientRect();
          const x1 = ra.left + ra.width / 2 - box.left;
          const y1 = ra.bottom - box.top;
          const x2 = rb.left + rb.width / 2 - box.left;
          const y2 = rb.top - box.top;
          const dy = Math.max(6, (y2 - y1) / 2);
          const d = `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
          let p = f.edges.get(key);
          if (!p) {
            p = document.createElementNS(SVGNS, 'path');
            p.setAttribute('d', d);
            f.svg.appendChild(p);
            f.edges.set(key, p);
            const len = p.getTotalLength();
            p.style.strokeDasharray = len;
            p.style.strokeDashoffset = len;
            p.getBoundingClientRect();
            requestAnimationFrame(() => (p.style.strokeDashoffset = 0));
            setTimeout(() => {
              p.style.strokeDasharray = '';
              p.style.strokeDashoffset = '';
              p.drawn = true;
              scheduleDraw(f);
            }, 650);
          } else p.setAttribute('d', d);
          const target = b.final ? a : b;
          const active = p.drawn && b.status === 'running';
          p.setAttribute('class', `edge eng-${target.eng || 'x'}` + (p.drawn ? '' : ' drawing') + (active ? ' flowing' : '') + (b.status === 'failed' ? ' failed' : ''));
        }
      }
    }
    f.edges.forEach((p, k) => {
      if (!want.has(k)) {
        p.remove();
        f.edges.delete(k);
      }
    });
  }

  setInterval(() => {
    flows.forEach((f) => {
      if (!f.el.isConnected) {
        f.ro.disconnect();
        flows.delete(f);
        return;
      }
      f.nodes.forEach((n) => n.status === 'running' && paintNode(n));
    });
  }, 1000);

  function plan(u) {
    ensureTurn();
    closeThought();
    let p = turn.querySelector(':scope > .plan');
    if (!p) {
      p = el('div', 'plan');
      turn.appendChild(p);
      cur = null;
    }
    p.innerHTML =
      '<div class="plan-h">Plano</div>' +
      (u.entries || []).map((e) => `<div class="pe ${esc(e.status)}"><span class="box"></span><span>${esc(e.content)}</span></div>`).join('');
    scroll();
  }

  const PERM_LABEL = { allow_once: 'Permitir', allow_always: 'Sempre permitir', reject_once: 'Negar', reject_always: 'Sempre negar' };

  function permission(m) {
    ensureTurn();
    closeThought();
    cur = null;
    const tc = m.toolCall || {};
    const box = el('div', 'perm');
    box.dataset.req = m.reqId;
    const VERB = { read: 'ler', edit: 'editar', delete: 'apagar', move: 'mover', search: 'buscar', execute: 'rodar um comando', fetch: 'acessar a web', agent: 'criar um agente', gemini: 'chamar o Gemini', claude: 'chamar o Claude', gpt: 'chamar o GPT' };
    const who = { gemini: 'O Gemini', gpt: 'O GPT' }[document.body.dataset.engine] || 'O Claude';
    const what = VERB[tc.kind] || 'usar uma ferramenta';
    box.appendChild(el('div', 'perm-q', `${who} quer <b>${esc(what)}</b>: ${esc(cleanTitle(tc.title || tc.name || ''))}`));
    const cmd = commandOf(tc);
    if (cmd) box.appendChild(pre('$ ' + cmd, 'cmd'));
    (tc.content || []).forEach((c) => c && c.type === 'diff' && box.appendChild(diffView(c)));
    const btns = el('div', 'perm-btns');
    const answer = (o) => {
      post({ type: 'permission', reqId: m.reqId, optionId: o.optionId });
      btns.remove();
      box.classList.add('done', /^allow/.test(o.kind) ? 'ok' : 'no');
      box.appendChild(el('div', 'perm-r', esc(PERM_LABEL[o.kind] || o.name)));
    };
    (m.options || []).forEach((o, i) => {
      const b = el('button', /^allow/.test(o.kind) ? 'btn primary' : 'btn');
      b.textContent = PERM_LABEL[o.kind] || o.name;
      b.title = o.name;
      b.addEventListener('click', () => answer(o));
      btns.appendChild(b);
    });
    box.appendChild(btns);
    turn.appendChild(box);
    scroll(true);
  }

  function permissionsCancelled() {
    document.querySelectorAll('.perm:not(.done)').forEach((box) => {
      const b = box.querySelector('.perm-btns');
      if (b) b.remove();
      box.classList.add('done', 'no');
      box.appendChild(el('div', 'perm-r', 'cancelado'));
    });
  }

  function endTurn(m) {
    const stopReason = m.stopReason;
    closeThought();
    const NOTE = { cancelled: 'Interrompido.', max_tokens: 'Parou no limite de tokens.', max_turn_requests: 'Parou no limite de passos.', refusal: 'O modelo recusou o pedido.' };
    if (turn && NOTE[stopReason]) turn.appendChild(el('div', 'note', esc(NOTE[stopReason])));
    if (turn && turn._flow) {
      const f = turn._flow;
      if (!agentCount(f)) {
        f.ro.disconnect();
        flows.delete(f);
        f.el.remove();
        turn._flow = null;
      } else if (hasAsyncRunning(f) && stopReason !== 'cancelled' && stopReason !== 'error') {
        f.waiting = true;
        rootPhase(f);
        pendingTurn = turn;
        bumpPending();
        clearTimeout(pendingTimer);
      } else finishFlow(f, stopReason, m.usage && m.usage.durationMs);
    }
    if (m.usage) {
      addUsage(m.usage);
      if (turn) {
        const u = m.usage;
        const inTotal = u.input + u.cacheRead + u.cacheWrite;
        const parts = [m.model || orchLabel, fmtDur(u.durationMs), `${fmt(inTotal)} entrada`, `${fmt(u.output)} saída`];
        if (inTotal && u.cacheRead) parts.push(`${Math.round((u.cacheRead / inTotal) * 100)}% do cache`);
        if (u.costUsd) parts.push('US$ ' + u.costUsd.toFixed(4).replace('.', ','));
        const meta = el('div', 'turn-meta', esc(parts.filter(Boolean).join(' · ')));
        meta.title = 'Gasto deste turno, somando orquestrador e agentes. Clique para ver o uso completo.';
        meta.addEventListener('click', () => openPop(usagePop));
        turn.appendChild(meta);
      }
    }
    turn = cur = null;
    scroll();
  }


  function addUsage(u) {
    const t = usage.totals;
    ['input', 'output', 'cacheRead', 'cacheWrite', 'thought', 'durationMs'].forEach((k) => (t[k] += u[k] || 0));
    if (u.costUsd != null) {
      t.costUsd += u.costUsd;
      t.hasCost = true;
    }
    t.turns++;
    Object.entries(u.byModel || {}).forEach(([k, v]) => {
      const mm = t.byModel[k] || (t.byModel[k] = { tokens: 0, costUsd: 0 });
      mm.tokens += v.tokens || 0;
      mm.costUsd += v.costUsd || 0;
    });
    usage.last = u;
    renderUsage();
  }

  function ring(p) {
    const r = 6;
    const c = 2 * Math.PI * r;
    return (
      `<svg class="ring" viewBox="0 0 16 16"><circle cx="8" cy="8" r="${r}" class="ring-bg"/>` +
      `<circle cx="8" cy="8" r="${r}" class="ring-fg${p > 0.8 ? ' warn' : ''}" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${(c * (1 - Math.min(1, p))).toFixed(2)}" transform="rotate(-90 8 8)"/></svg>`
    );
  }

  const LIMIT_NAME = { five_hour: 'Janela de 5 horas', seven_day: 'Semana', seven_day_opus: 'Semana (Opus)', seven_day_sonnet: 'Semana (Sonnet)' };

  function resetText(sec) {
    if (!sec) return '';
    const d = new Date(sec * 1000);
    const now = new Date();
    const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return `zera às ${hm}`;
    return `zera ${d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' })} ${hm}`;
  }

  function limitWindows() {
    const live = usage.limits || {};
    const base = (usage.subs.claude && usage.subs.claude.windows) || [];
    const list = base.map((w) => {
      const l = w.key && live[w.key];
      return l && l.utilization != null ? { ...w, utilization: l.utilization, resetsAt: l.resetsAt } : w;
    });
    Object.entries(live).forEach(([k, v]) => {
      if (v && v.utilization != null && !list.some((w) => w.key === k)) list.push({ key: k, label: LIMIT_NAME[k] || k, utilization: v.utilization, resetsAt: v.resetsAt });
    });
    return list;
  }

  function geminiGroup() {
    const g = usage.subs.gemini;
    if (!g || !g.groups.length) return null;
    const fam = String(orchestrator || '').split(':').slice(1).join(':');
    return (/^gemini/i.test(fam) ? g.groups.find((x) => /gemini/i.test(x.name)) : g.groups.find((x) => !/gemini/i.test(x.name))) || g.groups[0];
  }

  function currentFive() {
    if (engineKind === 'gemini') {
      const g = geminiGroup();
      return g && g.windows.find((w) => w.key === 'five_hour');
    }
    return limitWindows().find((w) => w.key === 'five_hour');
  }

  function renderUsage() {
    const pct = usage.ctx && usage.ctx.size ? usage.ctx.used / usage.ctx.size : 0;
    const anyConnected = providers.some((p) => p.status === 'connected');
    const five = currentFive();
    if (!anyConnected && !usage.ctx && !usage.totals.turns) {
      usageEl.hidden = true;
      usagePop.hidden = true;
      return;
    }
    usageEl.hidden = false;
    let html = ring(five ? five.utilization : pct);
    if (usage.ctx) html += `<span title="Contexto da conversa">${Math.round(pct * 100)}%</span>`;
    if (five) html += `<span class="lim${five.utilization > 0.8 ? ' warn' : ''}" title="Janela de 5h da assinatura">5h ${Math.round(five.utilization * 100)}%</span>`;
    if (!usage.ctx && !five) html += '<span>Uso</span>';
    usageEl.innerHTML = html;
    usageEl.title = 'Uso: contexto, limites da assinatura e tokens. Clique para detalhes.';
    if (!usagePop.hidden) renderUsagePop();
  }

  function agoText(ts) {
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return 'agora';
    if (s < 3600) return `há ${Math.round(s / 60)} min`;
    return `há ${Math.round(s / 3600)} h`;
  }

  function insightsText(t) {
    return t
      .replace(/^Last 24h/gm, 'Últimas 24h')
      .replace(/^Last 7d/gm, 'Últimos 7 dias')
      .replace(/(\d+) requests/g, '$1 pedidos')
      .replace(/(\d+) sessions/g, '$1 sessões')
      .replace(/Top skills:/g, 'Skills que mais gastam:')
      .replace(/Top subagents:/g, 'Subagentes que mais gastam:')
      .replace(/Top MCP servers:/g, 'MCPs que mais gastam:');
  }

  function setWidths(root) {
    root.querySelectorAll('[data-w]').forEach((e) => (e.style.width = Math.min(100, Math.max(0, Number(e.dataset.w))) + '%'));
  }

  function bar(p) {
    const cls = p > 0.8 ? ' warn' : p > 0.5 ? ' mid' : '';
    return `<div class="ubar"><div class="ubar-fill${cls}" data-w="${(p * 100).toFixed(1)}"></div></div>`;
  }

  function renderUsagePop() {
    const t = usage.totals;
    let h = '<div class="pk-head">Uso</div>';
    if (usage.ctx && usage.ctx.size) {
      const p = usage.ctx.used / usage.ctx.size;
      h +=
        `<div class="us-sec"><div class="us-row"><b>Contexto da conversa</b><span>${fmt(usage.ctx.used)} de ${fmt(usage.ctx.size)} (${Math.round(p * 100)}%)</span></div>${bar(p)}` +
        '<div class="us-hint">Quanto da memória do orquestrador está ocupada. Perto do limite ele resume a conversa.</div></div>';
    }
    const lims = limitWindows();
    const claudeOn = providers.some((p) => p.id === 'claude' && p.status === 'connected');
    const winRow = (w) => {
      const reset = w.resetsAt ? resetText(w.resetsAt) : w.resets ? 'zera ' + w.resets : '';
      return `<div class="us-row"><span>${esc(w.label)}</span><span>${Math.round(w.utilization * 100)}% usado${reset ? ' · ' + esc(reset) : ''}</span></div>${bar(w.utilization)}`;
    };
    const head = (title, id) => {
      const sub = usage.subs[id];
      const when = usage.loading.includes(id) ? 'atualizando…' : sub ? agoText(sub.at) : '';
      return `<div class="us-row"><b>${title}</b><span><button class="linkbtn" data-act="refreshUsage">atualizar</button>${when ? ' · ' + esc(when) : ''}</span></div>`;
    };
    if (lims.length || claudeOn) {
      h += '<div class="us-sec">' + head(`Assinatura do Claude${usage.plans.claude ? ' (' + esc(usage.plans.claude) + ')' : ''}`, 'claude');
      lims.forEach((w) => (h += winRow(w)));
      if (!lims.length) h += `<div class="us-hint">${usage.loading.includes('claude') ? 'Lendo o uso da assinatura…' : 'Ainda sem dados de limite.'}</div>`;
      const sub = usage.subs.claude;
      if (sub && sub.insights) {
        h += `<details class="us-ins"><summary>De onde vem o seu uso</summary><pre>${esc(insightsText(sub.insights))}</pre><div class="us-hint">Dados do próprio Claude Code, somando todas as sessões deste computador.</div></details>`;
      }
      h += '</div>';
    }
    const gem = usage.subs.gemini;
    const gemOn = providers.some((p) => p.id === 'gemini' && p.status === 'connected');
    if (gem || gemOn) {
      h += '<div class="us-sec">' + head(`Assinatura do Antigravity${usage.plans.gemini ? ' (' + esc(usage.plans.gemini) + ')' : ''}`, 'gemini');
      ((gem && gem.groups) || []).forEach((g) => {
        h += `<div class="us-sub" title="${esc(g.models)}">${esc(g.name)}</div>`;
        g.windows.forEach((w) => (h += winRow(w)));
      });
      if (!gem) h += `<div class="us-hint">${usage.loading.includes('gemini') ? 'Lendo o uso da assinatura…' : 'Ainda sem dados de limite.'}</div>`;
      else h += '<div class="us-hint">Dentro de cada grupo os modelos dividem o mesmo limite. Tarefas curtas e modelos mais leves fazem o limite durar mais.</div>';
      h += '</div>';
    }
    if (t.turns) {
      const inTotal = t.input + t.cacheRead + t.cacheWrite;
      const cell = (label, v, hint) => `<div class="us-cell" title="${esc(hint)}"><span>${label}</span><b>${fmt(v)}</b></div>`;
      h +=
        `<div class="us-sec"><div class="us-row"><b>Esta conversa</b><span>${t.turns} ${t.turns === 1 ? 'turno' : 'turnos'} · ${fmtDur(t.durationMs)}</span></div><div class="us-grid">` +
        cell('Entrada', inTotal, 'Tudo que os modelos leram: mensagens, arquivos, prompt de sistema') +
        cell('Do cache', t.cacheRead, 'Parte da entrada reaproveitada do cache (bem mais barata)') +
        cell('Gravado no cache', t.cacheWrite, 'Entrada nova guardada no cache para os próximos turnos') +
        cell('Saída', t.output, 'Texto e chamadas de ferramenta que os modelos escreveram') +
        cell('Raciocínio', t.thought, 'Tokens de pensamento (já contam na saída)') +
        '</div>';
      if (t.hasCost && t.costUsd) h += `<div class="us-row"><span>Custo equivalente na API</span><b>US$ ${t.costUsd.toFixed(4).replace('.', ',')}</b></div><div class="us-hint">Sua assinatura cobre. Serve de régua do peso de cada pedido.</div>`;
      const models = Object.entries(t.byModel).sort((a, b) => b[1].tokens - a[1].tokens);
      if (models.length) {
        const max = models[0][1].tokens || 1;
        h += '<div class="us-sub">Por modelo</div>';
        models.forEach(([name, v]) => {
          h += `<div class="us-row"><span>${esc(name)}</span><span>${fmt(v.tokens)}${v.costUsd ? ' · US$ ' + v.costUsd.toFixed(4).replace('.', ',') : ''}</span></div>${bar(v.tokens / max).replace('ubar-fill', 'ubar-fill model')}`;
        });
      }
      h += '</div>';
    }
    if (!usage.ctx && !lims.length && !t.turns) h += '<div class="us-hint">Mande a primeira mensagem para ver o uso.</div>';
    const insOpen = usagePop.querySelector('.us-ins[open]');
    usagePop.innerHTML = h;
    if (insOpen) {
      const d = usagePop.querySelector('.us-ins');
      if (d) d.open = true;
    }
    setWidths(usagePop);
  }

  usagePop.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act="refreshUsage"]');
    if (b) post({ type: 'refreshUsage', force: true });
  });


  let quotas = [];
  const fbChip = $('fbChip');

  function quotaOfValue(v) {
    const [k, ...r] = String(v || '').split(':');
    if (k === 'claude') return 'claude';
    if (k === 'gpt') return 'gpt';
    return /^gemini/i.test(r.join(':')) ? 'gemini' : 'agy3p';
  }

  function quotaFor(value) {
    return quotas.find((q) => q.key === quotaOfValue(value)) || null;
  }

  function renderFallback(fb) {
    fbChip.hidden = !fb;
    if (!fb) return;
    fbChip.textContent = `Reserva · ${fb.from} volta ${fb.untilText || 'depois'}`;
    fbChip.title = `${fb.from} atingiu o limite (${fb.reason}). O Apotheosys trocou sozinho para ${orchLabel}. Na próxima conversa nova ele volta para ${fb.from} se o limite já tiver zerado.`;
  }
  fbChip.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePop(usagePop);
  });


  function currentOrch() {
    return orchestrators.find((o) => o.value === orchestrator) || null;
  }

  function renderModelBtn() {
    const o = currentOrch();
    modelBtn.hidden = !o;
    if (!o) return;
    modelBtn.innerHTML =
      `<span class="eng-dot eng-${esc(o.value.split(':')[0])}"></span><span class="mb-name">${esc(o.name)}</span>` +
      (effort && o.efforts && o.efforts.length > 1 ? `<span class="mb-eff">${esc(EFF_LABEL[effort] || effort)}</span>` : '') +
      ICON_CHEVRON;
  }

  function renderPicker() {
    picker.innerHTML = '<div class="pk-head">Escolha o orquestrador</div>';
    const list = el('div', 'pk-list');
    let group = null;
    orchestrators.forEach((o) => {
      if (o.group !== group) {
        group = o.group;
        list.appendChild(el('div', 'pk-group', esc(group)));
      }
      const sel = o.value === orchestrator;
      const q = quotaFor(o.value);
      const out = q && q.exhausted;
      const desc = out ? `Sem limite agora${q.untilText ? ', volta ' + q.untilText : ''}` : o.description || '';
      const it = el(
        'button',
        'pk-item' + (sel ? ' sel' : '') + (out ? ' out' : ''),
        `<div class="pk-text"><div class="pk-name">${esc(o.name)}</div><div class="pk-desc">${esc(desc)}</div></div>${sel ? ICON_CHECK : ''}`
      );
      it.addEventListener('click', () => {
        picker.hidden = true;
        if (o.value === orchestrator) return;
        orchestrator = o.value;
        effort = null;
        renderModelBtn();
        post({ type: 'setConfig', configId: 'orchestrator', value: o.value });
      });
      list.appendChild(it);
    });
    picker.appendChild(list);
    const o = currentOrch();
    if (o && o.efforts && o.efforts.length > 1) {
      const row = el('div', 'pk-effort', `<span>Esforço <span class="muted">(${esc(EFF_LABEL[effort] || effort || '')})</span></span>`);
      const track = el('div', 'eff-track');
      const idx = o.efforts.indexOf(effort);
      o.efforts.forEach((lv, i) => {
        const d = el('button', 'edot' + (i === idx ? ' on' : i < idx ? ' past' : ''));
        d.title = EFF_LABEL[lv] || lv;
        d.addEventListener('click', () => {
          if (lv === effort) return;
          effort = lv;
          renderPicker();
          renderModelBtn();
          post({ type: 'setConfig', configId: 'effort', value: lv });
        });
        track.appendChild(d);
      });
      row.appendChild(track);
      picker.appendChild(row);
    }
    const s = picker.querySelector('.pk-item.sel');
    if (s) s.scrollIntoView({ block: 'nearest' });
  }


  const POPS = [picker, usagePop, accountsPop];
  function openPop(p) {
    POPS.forEach((x) => x !== p && (x.hidden = true));
    p.hidden = false;
    if (p === picker) renderPicker();
    if (p === usagePop) {
      renderUsagePop();
      post({ type: 'refreshUsage' });
    }
    if (p === accountsPop) renderAccounts();
  }
  function togglePop(p) {
    if (p.hidden) openPop(p);
    else p.hidden = true;
  }
  modelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePop(picker);
  });
  usageEl.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePop(usagePop);
  });
  document.addEventListener('click', (e) => {
    if (e.target.closest('.pop, #modelBtn, #usage, #accts, .turn-meta')) return;
    POPS.forEach((x) => (x.hidden = true));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      POPS.forEach((x) => (x.hidden = true));
      const s = $('settings');
      if (s) s.hidden = true;
    }
  });

  function onUpdate(u) {
    if (pendingTurn && !busy && !/usage_update|available_commands_update|config_option_update|current_mode_update/.test(u.sessionUpdate)) bumpPending();
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        return chunk('text', u.content);
      case 'agent_thought_chunk':
        return chunk('thought', u.content);
      case 'user_message_chunk': {
        if (!loading) return;
        const t = u.content && u.content.type === 'text' ? u.content.text : '';
        if (!t) return;
        if (lastUser && !turn) {
          lastUser._text += t;
          lastUser.querySelector('.user-text').textContent = lastUser._text;
        } else addUser(t, null);
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        return toolCall(u);
      case 'plan':
        return plan(u);
      case 'available_commands_update':
        commands = u.availableCommands || [];
        return;
      case 'usage_update':
        if (u.size) {
          usage.ctx = { used: u.used || 0, size: u.size };
          renderUsage();
        }
        return;
      case 'subagents_status':
        applySubagents(u.list);
        return;
      case 'rate_limits':
        usage.limits = { ...(usage.limits || {}), ...(u.windows || {}) };
        renderUsage();
        return;
      case 'current_mode_update': {
        const s = optsEl.querySelector('select[data-id="mode"]');
        if (s) s.value = u.currentModeId;
        return;
      }
      case 'config_option_update':
        return;
    }
  }


  let bgRunning = 0;

  function renderWorking() {
    const label = working.querySelector('.w-label');
    const stop = $('stopLink');
    if (busy) {
      working.hidden = false;
      working.classList.remove('bg');
      label.textContent = bgRunning ? `Trabalhando · ${bgRunning} em segundo plano` : 'Trabalhando';
      stop.textContent = 'parar (Esc)';
      stop.dataset.mode = 'cancel';
    } else if (bgRunning) {
      working.hidden = false;
      working.classList.add('bg');
      label.textContent = `${bgRunning} ${bgRunning === 1 ? 'subagente rodando' : 'subagentes rodando'} em segundo plano`;
      stop.textContent = bgRunning === 1 ? 'encerrar' : 'encerrar todos';
      stop.dataset.mode = 'killAll';
    } else working.hidden = true;
  }

  function setBusy(b) {
    busy = b;
    sendBtn.classList.toggle('stop', b);
    sendBtn.title = b ? 'Parar (Esc)' : 'Enviar (Enter)';
    sendBtn.innerHTML = b ? ICON_STOP : ICON_SEND;
    renderWorking();
    if (!b) input.focus();
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 240) + 'px';
  }

  const BUILTIN = [
    { name: 'nova', description: 'Começar uma conversa nova', local: false },
    { name: 'conversas', description: 'Abrir as conversas salvas' },
    { name: 'regra', description: 'Criar uma regra deste projeto (a IA valida). Ex.: /regra nunca use travessão' },
    { name: 'regra-global', description: 'Criar uma regra que vale em todo projeto' },
    { name: 'regras', description: 'Abrir o gerenciador de regras' },
    { name: 'lembrar', description: 'Guardar algo na memória deste projeto (a IA etiqueta)' },
    { name: 'lembrar-global', description: 'Guardar algo na memória global' },
    { name: 'memoria', description: 'Buscar na memória. Ex.: /memoria deploy' },
    { name: 'skill', description: 'Criar uma skill descrevendo em texto livre' },
    { name: 'exportar', description: 'Exportar esta conversa em Markdown' },
    { name: 'config', description: 'Abrir as configurações', local: true },
    { name: 'uso', description: 'Ver o uso e os limites', local: true },
  ];

  function runBuiltin(name, arg) {
    if (name === 'config') return openSettings();
    if (name === 'uso') return openPop(usagePop);
    post({ type: 'command', name, arg });
  }

  let attachments = [];
  const attsEl = $('atts');

  function renderAtts() {
    if (!attsEl) return;
    attsEl.innerHTML = '';
    attsEl.hidden = !attachments.length;
    attachments.forEach((a, i) => {
      const w = el('div', 'att');
      const im = document.createElement('img');
      im.src = a.url;
      const x = el('button', 'x', '×');
      x.title = 'Tirar';
      x.addEventListener('click', () => {
        attachments.splice(i, 1);
        renderAtts();
      });
      w.append(im, x);
      attsEl.appendChild(w);
    });
  }

  function addImageFile(file) {
    if (!file || !/^image\//.test(file.type)) return;
    if (file.size > 8 * 1024 * 1024) return setBanner('Imagem grande demais (máximo 8 MB).', 'error');
    if (attachments.length >= 6) return setBanner('No máximo 6 imagens por mensagem.', 'error');
    const r = new FileReader();
    r.onload = () => {
      const url = String(r.result);
      attachments.push({ url, mimeType: file.type, data: url.slice(url.indexOf(',') + 1) });
      renderAtts();
    };
    r.readAsDataURL(file);
  }

  input.addEventListener('paste', (e) => {
    const items = [...((e.clipboardData && e.clipboardData.items) || [])].filter((it) => it.kind === 'file' && /^image\//.test(it.type));
    if (!items.length) return;
    e.preventDefault();
    items.forEach((it) => addImageFile(it.getAsFile()));
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    const files = [...((e.dataTransfer && e.dataTransfer.files) || [])].filter((f) => /^image\//.test(f.type));
    if (!files.length) return;
    e.preventDefault();
    files.forEach(addImageFile);
  });

  function send() {
    const text = input.value.trim();
    if (!text && !attachments.length) return;
    const cmd = text.match(/^\/([\w-]+)(?:\s+([\s\S]*))?$/);
    if (cmd && BUILTIN.some((b) => b.name === cmd[1].toLowerCase())) {
      runBuiltin(cmd[1].toLowerCase(), cmd[2] || '');
      input.value = '';
      autosize();
      hidePopup();
      return;
    }
    if (busy) return;
    const useFile = attach && activeFile;
    const label = useFile ? activeFile.rel + (activeFile.selection ? ' · ' + activeFile.selection : '') : null;
    const imgs = attachments;
    const body = text || 'Veja a imagem.';
    addUser(body, label, imgs);
    if (orchestrator) createFlow(body);
    post({ type: 'send', text: body, attach: !!useFile, label, images: imgs.map((a) => ({ mimeType: a.mimeType, data: a.data })) });
    attachments = [];
    renderAtts();
    input.value = '';
    autosize();
    hidePopup();
    setBusy(true);
  }

  function renderCtx() {
    if (!activeFile) {
      ctxBtn.hidden = true;
      return;
    }
    ctxBtn.hidden = false;
    ctxBtn.classList.toggle('off', !attach);
    ctxBtn.innerHTML = ICON_FILE + '<span>' + esc(activeFile.name) + '</span>' + (activeFile.selection ? `<span class="sel">${esc(activeFile.selection)}</span>` : '');
    ctxBtn.title = (attach ? 'Anexando ' : 'Não anexar ') + activeFile.rel + (activeFile.selection ? ' (seleção ' + activeFile.selection + ')' : '') + '. Clique para alternar.';
  }

  const OPT_ORDER = { orchestrator: 0, autonomy: 1, model: 2, thought_level: 3 };
  function renderOptions(list) {
    optsEl.innerHTML = '';
    (list || [])
      .filter((o) => o.type === 'select' && Array.isArray(o.options))
      .sort((a, b) => (OPT_ORDER[a.id] ?? 9) - (OPT_ORDER[b.id] ?? 9))
      .forEach((o) => {
        const s = el('select', 'opt opt-' + o.id);
        const cur = o.options.find((x) => x.value === o.currentValue);
        s.title = o.name + (cur && cur.description ? ': ' + cur.description : '');
        s.dataset.id = o.id;
        const groups = {};
        o.options.forEach((x) => {
          const op = document.createElement('option');
          op.value = x.value;
          op.textContent = x.name;
          if (x.description) op.title = x.description;
          if (x.group) {
            if (!groups[x.group]) {
              groups[x.group] = document.createElement('optgroup');
              groups[x.group].label = x.group;
              s.appendChild(groups[x.group]);
            }
            groups[x.group].appendChild(op);
          } else s.appendChild(op);
        });
        s.value = o.currentValue;
        s.addEventListener('change', () => post({ type: 'setConfig', configId: o.id, value: s.value }));
        optsEl.appendChild(s);
      });
  }

  function setBanner(text, kind, actions) {
    banner.innerHTML = '';
    if (!text) {
      banner.hidden = true;
      return;
    }
    banner.className = kind || '';
    banner.appendChild(el('span', 'banner-text', esc(text)));
    (actions || []).forEach(([label, msg]) => {
      const b = el('button', 'btn small');
      b.textContent = label;
      b.addEventListener('click', () => {
        setBanner(null);
        post(msg);
      });
      banner.appendChild(b);
    });
    const x = el('button', 'x', '×');
    x.title = 'Fechar';
    x.addEventListener('click', () => setBanner(null));
    banner.appendChild(x);
    banner.hidden = false;
  }

  let mentions = [];
  let popMode = null;
  let mentionStart = -1;
  const MENTION_KIND = { agent: 'Agente', ia: 'IA', skill: 'Skill' };

  function hidePopup() {
    slashEl.hidden = true;
    slashItems = [];
    popMode = null;
  }
  const hideSlash = hidePopup;

  function updateSlash() {
    const caret = input.selectionStart || 0;
    const before = input.value.slice(0, caret);
    const sm = input.value.match(/^\/(\S*)$/);
    const mm = before.match(/(^|\s)@([\w.-]*)$/);
    if (sm) {
      popMode = 'slash';
      const q = sm[1].toLowerCase();
      const engineCmds = commands.filter((c) => !BUILTIN.some((b) => b.name === c.name)).map((c) => ({ ...c, from: 'IA' }));
      slashItems = [...BUILTIN.map((b) => ({ ...b, from: 'Apotheosys' })), ...engineCmds].filter((c) => c.name.toLowerCase().includes(q)).slice(0, 18);
    } else if (mm && mentions.length) {
      popMode = 'mention';
      mentionStart = caret - mm[2].length - 1;
      const q = mm[2].toLowerCase();
      slashItems = mentions.filter((c) => c.name.toLowerCase().includes(q) || (c.description || '').toLowerCase().includes(q)).slice(0, 18);
    } else return hidePopup();
    if (!slashItems.length) return hidePopup();
    slashIdx = Math.min(slashIdx, slashItems.length - 1);
    slashEl.innerHTML = '';
    slashItems.forEach((c, i) => {
      const tag = popMode === 'mention' ? `<i class="mk mk-${c.kind}">${MENTION_KIND[c.kind] || ''}</i>` : c.from === 'IA' ? '<i class="mk">IA</i>' : '';
      const it = el('div', 'slash-item' + (i === slashIdx ? ' sel' : ''), `${tag}<b>${popMode === 'mention' ? '@' : '/'}${esc(c.name)}</b><span>${esc(c.description || '')}</span>`);
      it.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pickSlash(i);
      });
      slashEl.appendChild(it);
    });
    slashEl.hidden = false;
    const sel = slashEl.querySelector('.sel');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  }

  function pickSlash(i) {
    const item = slashItems[i];
    if (popMode === 'mention') {
      const caret = input.selectionStart || 0;
      const v = input.value;
      input.value = v.slice(0, mentionStart) + '@' + item.name + ' ' + v.slice(caret);
      const pos = mentionStart + item.name.length + 2;
      input.setSelectionRange(pos, pos);
    } else {
      const b = BUILTIN.find((x) => x.name === item.name);
      if (b && (b.local || ['nova', 'conversas', 'regras', 'exportar'].includes(b.name))) {
        input.value = '';
        hidePopup();
        autosize();
        return runBuiltin(b.name, '');
      }
      input.value = '/' + item.name + ' ';
    }
    hidePopup();
    input.focus();
    autosize();
  }

  input.addEventListener('input', () => {
    autosize();
    slashIdx = 0;
    updateSlash();
  });
  input.addEventListener('keydown', (e) => {
    if (!slashEl.hidden) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        slashIdx = (slashIdx + (e.key === 'ArrowDown' ? 1 : -1) + slashItems.length) % slashItems.length;
        return updateSlash();
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        return pickSlash(slashIdx);
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        return hideSlash();
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && busy && slashEl.hidden) post({ type: 'cancel' });
  });
  sendBtn.addEventListener('click', () => (busy ? post({ type: 'cancel' }) : send()));
  $('stopLink').addEventListener('click', (e) => post({ type: e.currentTarget.dataset.mode === 'killAll' ? 'killAllSubagents' : 'cancel' }));
  ctxBtn.addEventListener('click', () => {
    attach = !attach;
    state = { ...state, attach };
    vscode.setState(state);
    renderCtx();
  });

  msgs.addEventListener('click', (e) => {
    const copy = e.target.closest('.copy');
    if (copy) {
      const code = copy.closest('.code').querySelector('code').textContent;
      post({ type: 'copy', text: code });
      copy.textContent = 'Copiado';
      setTimeout(() => (copy.textContent = 'Copiar'), 1200);
      return;
    }
    const a = e.target.closest('[data-href]');
    if (a) {
      e.preventDefault();
      post({ type: 'openLink', href: a.dataset.href, line: a.dataset.line ? Number(a.dataset.line) : undefined });
    }
  });


  let providers = [];
  const emptyAccounts = $('emptyAccounts');
  const acctsBtn = $('accts');
  const ACCT_STATUS = { connected: 'conectado', disconnected: 'desconectado', missing: 'não instalado', checking: 'verificando…' };

  function accountsInto(container, closable) {
    container.innerHTML = '';
    const head = el('div', 'acct-head', '<b>Suas IAs</b>');
    const refresh = el('button', 'linkbtn', 'Verificar de novo');
    refresh.addEventListener('click', () => post({ type: 'refreshProviders' }));
    head.appendChild(refresh);
    if (closable) {
      const x = el('button', 'x', '×');
      x.title = 'Fechar';
      x.addEventListener('click', () => (accountsPop.hidden = true));
      head.appendChild(x);
    }
    container.appendChild(head);
    providers.forEach((p) => {
      const row = el('div', 'acct st-' + p.status);
      const detail = p.loggingIn ? 'Esperando você entrar no terminal…' : p.detail || ACCT_STATUS[p.status] || '';
      row.innerHTML =
        `<span class="acct-dot st-${esc(p.status)}"></span>` +
        `<div class="acct-info"><div class="acct-name">${esc(p.name)} <span class="acct-via">via ${esc(p.via)}</span></div>` +
        `<div class="acct-detail">${esc(detail)}</div></div>`;
      if (p.status === 'connected') {
        const on = p.enabled !== false;
        const sw = el('button', 'switch small' + (on ? ' on' : ''), '<span></span>');
        sw.title = on ? `Desligar ${p.name} sem sair da conta` : `Ligar ${p.name}`;
        sw.addEventListener('click', () => post({ type: 'toggleProvider', provider: p.id, on: !on }));
        row.insertBefore(sw, row.firstChild);
        if (!on) {
          row.classList.add('off');
          row.querySelector('.acct-detail').textContent = 'Desligado: não orquestra nem vira agente';
        }
      }
      let btn = null;
      if (p.status === 'connected' && p.canLogout && p.enabled !== false) {
        btn = el('button', 'btn small');
        btn.textContent = 'Desconectar';
        btn.addEventListener('click', () => post({ type: 'logout', provider: p.id }));
      } else if (p.status === 'disconnected') {
        btn = el('button', 'btn small primary');
        btn.textContent = p.loggingIn ? 'Abrir de novo' : 'Conectar';
        btn.addEventListener('click', () => post({ type: 'login', provider: p.id }));
      } else if (p.status === 'missing') {
        btn = el('button', 'btn small');
        btn.textContent = 'Instalar';
        btn.addEventListener('click', () => post({ type: 'install', provider: p.id }));
      }
      if (btn) row.appendChild(btn);
      container.appendChild(row);
    });
    container.appendChild(
      el('div', 'acct-hint', 'Conectar abre o login da própria CLI (terminal + navegador). Assim que você entrar, a IA aparece aqui sozinha e os modelos dela entram na lista de orquestradores.')
    );
  }

  function renderAccounts() {
    const any = providers.some((p) => p.status === 'connected');
    const allChecking = providers.length && providers.every((p) => p.status === 'checking');
    emptyAccounts.hidden = any || allChecking || !providers.length;
    if (!emptyAccounts.hidden) accountsInto(emptyAccounts, false);
    if (!accountsPop.hidden) accountsInto(accountsPop, true);
    acctsBtn.innerHTML =
      providers
        .map((p) => {
          const off = p.status === 'connected' && p.enabled === false;
          return `<span class="acct-dot st-${off ? 'off' : esc(p.status)}" title="${esc(p.name)}: ${off ? 'desligado' : esc(ACCT_STATUS[p.status] || '')}"></span>`;
        })
        .join('') + '<span>IAs</span>';
  }

  acctsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePop(accountsPop);
  });


  const settingsEl = $('settings');
  const accessChip = $('accessChip');
  let access = null;
  let limitsCfg = null;

  const LEVELS = [
    { id: 'ask', name: 'Pedir tudo', desc: 'Pede sua permissão antes de editar arquivos e antes de rodar qualquer comando.' },
    { id: 'edits', name: 'Edita sem pedir', desc: 'Edita arquivos direto. Pede antes de rodar comandos no terminal.' },
    { id: 'auto', name: 'Quase tudo', desc: 'Edita e roda comandos seguros sozinho. Só pede antes de ações irreversíveis.', tag: 'recomendado' },
    { id: 'full', name: 'Acesso total', desc: 'Faz qualquer coisa sem pedir: terminal, instalar programas, apagar e criar arquivos. Você acompanha pela árvore.', danger: true },
  ];

  function toggleHtml(key, on, label, hint, disabled) {
    return (
      `<div class="set-row${disabled ? ' disabled' : ''}"><div class="set-text"><div class="set-label">${label}</div>${hint ? `<div class="set-hint">${hint}</div>` : ''}</div>` +
      `<button class="switch${on ? ' on' : ''}" data-key="${key}" aria-pressed="${on}" ${disabled ? 'disabled' : ''}><span></span></button></div>`
    );
  }

  let setTab = state.setTab || 'acesso';
  let kb = null;
  const kbBusy = {};
  const kbMsg = {};
  const drafts = {};
  const kbScope = { rule: 'project', memory: 'project', skill: 'global' };
  let memFilter = '';
  let memTag = null;
  const TABS = [
    ['acesso', 'Acesso'],
    ['regras', 'Regras'],
    ['memoria', 'Memória'],
    ['skills', 'Skills'],
    ['limites', 'Limites'],
  ];

  function scopeSeg(key) {
    const v = kbScope[key];
    const noProj = kb && !kb.hasProject;
    return (
      `<div class="seg scope-seg"><button class="seg-btn${v === 'project' ? ' on' : ''}" data-scope="${key}:project"${noProj ? ' disabled title="Abra uma pasta para usar o escopo de projeto"' : ''}>Este projeto</button>` +
      `<button class="seg-btn${v === 'global' ? ' on' : ''}" data-scope="${key}:global">Global</button></div>`
    );
  }

  function composerHtml(key, placeholder, button, busyText) {
    const busyNow = !!kbBusy[key];
    const msg = kbMsg[key];
    return (
      `<div class="kb-add"><textarea class="kb-input" data-input="${key}" rows="2" placeholder="${esc(placeholder)}"${busyNow ? ' disabled' : ''}>${esc(drafts[key] || '')}</textarea>` +
      `<div class="kb-add-bar">${scopeSeg(key)}<span class="grow"></span>` +
      `<button class="btn small primary" data-kbadd="${key}"${busyNow ? ' disabled' : ''}>${busyNow ? `<span class="spin"></span> ${esc(busyText)}` : esc(button)}</button></div>` +
      (msg ? `<div class="kb-msg ${msg.ok ? 'ok' : 'no'}">${esc(msg.message)}</div>` : '') +
      '</div>'
    );
  }

  function scopeBadge(scope) {
    return `<span class="scope-badge ${scope}">${scope === 'project' ? 'Projeto' : 'Global'}</span>`;
  }

  function accessTab() {
    let h = '<div class="set-sec"><div class="set-title">O que os agentes podem fazer</div><div class="levels">';
    LEVELS.forEach((l) => {
      const sel = access.level === l.id;
      h +=
        `<button class="level${sel ? ' sel' : ''}${l.danger ? ' danger' : ''}" data-level="${l.id}">` +
        `<span class="radio"></span><span class="lv-text"><span class="lv-name">${esc(l.name)}${l.tag ? ` <span class="lv-tag">${esc(l.tag)}</span>` : ''}</span>` +
        `<span class="lv-desc">${esc(l.desc)}</span></span></button>`;
    });
    h += '</div><div class="set-hint">"Só planejar", no seletor de autonomia, sempre trava edições, mesmo com acesso total.</div></div>';
    h += '<div class="set-sec"><div class="set-title">Onde podem mexer</div><div class="set-hint">A pasta do projeto aberto sempre está liberada.</div>';
    h += toggleHtml('wholeComputer', access.wholeComputer, 'Computador inteiro', access.wholeComputer ? 'Liberado: ' + esc(access.dirs.join('  ')) : 'Todas as unidades (C:, D:, ...)');
    if (!access.wholeComputer) {
      h += '<div class="folders">';
      access.folders.forEach((f) => {
        h += `<div class="folder"><span title="${esc(f)}">${esc(f)}</span><button class="x" data-remove="${esc(f)}" title="Remover">×</button></div>`;
      });
      h += '<button class="btn small" data-act="addFolder">+ Adicionar pasta</button></div>';
    }
    h += '</div><div class="set-sec"><div class="set-title">Administrador</div>';
    if (access.isAdmin) h += '<div class="set-note ok">O VS Code está rodando como administrador: os comandos dos agentes já têm privilégio de admin.</div>';
    else
      h += toggleHtml(
        'admin',
        access.admin,
        'Deixar pedir elevação',
        'Quando precisar, o agente abre o comando como administrador e o Windows mostra o aviso do UAC para você aprovar. Para não ter aviso nenhum, abra o VS Code como administrador.'
      );
    h += '</div><div class="set-sec"><div class="set-title">Internet</div>';
    h += toggleHtml('web', access.web, 'Buscar e ler páginas na web', 'Pesquisa e leitura de sites pelos agentes.');
    return h + '</div>';
  }

  function rulesTab() {
    if (!kb) return '<div class="set-hint">Carregando…</div>';
    const c = kb.config;
    let h = '<div class="set-sec">' + toggleHtml('kb:rulesOn', c.rulesOn, 'Usar regras', 'As regras ativas valem para o orquestrador e para todo agente que ele criar.');
    h += '<button class="btn primary manage" data-act="openRules">Abrir o gerenciador de regras</button>';
    h += composerHtml('rule', 'Escreva uma regra em texto livre. Ex.: nunca use travessão nos textos', 'Validar e adicionar', 'Validando…');
    h += '<div class="set-hint">Uma IA rápida confere se a regra é clara, aplicável e se não briga com as outras. Se passar, ela entra reescrita e já vale na próxima mensagem.</div></div>';
    h += `<div class="set-sec"><div class="set-title">Regras (${kb.rules.length})</div>`;
    if (!kb.rules.length) h += '<div class="set-hint">Nenhuma regra ainda.</div>';
    kb.rules.forEach((r) => {
      const on = r.enabled !== false;
      h +=
        `<div class="kb-item rule${on ? '' : ' off'}"><button class="switch small${on ? ' on' : ''}" data-kb="ruleToggle" data-id="${esc(r.id)}" data-on="${on}" title="${on ? 'Desativar' : 'Ativar'}"><span></span></button>` +
        `<div class="kb-text" title="${r.original && r.original !== r.text ? 'Você escreveu: ' + esc(r.original) : ''}">${esc(r.text)}</div>` +
        `<button class="scope-badge ${r.scope} clickable" data-kb="ruleScope" data-id="${esc(r.id)}" data-scope-to="${r.scope === 'project' ? 'global' : 'project'}" title="Clique para mudar para ${r.scope === 'project' ? 'global' : 'este projeto'}">${r.scope === 'project' ? 'Projeto' : 'Global'}</button>` +
        `<button class="x" data-kb="ruleRemove" data-id="${esc(r.id)}" title="Apagar">×</button></div>`;
    });
    return h + '</div>';
  }

  function memList() {
    const q = memFilter
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '');
    const list = kb.memories.filter((m) => {
      if (memTag && !(m.tags || []).includes(memTag)) return false;
      if (!q) return true;
      const hay = `${m.text} ${(m.tags || []).join(' ')} ${m.context || ''}`.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
      return q.split(/\s+/).every((w) => hay.includes(w));
    });
    if (!list.length) return '<div class="set-hint">Nada por aqui.</div>';
    return list
      .map(
        (m) =>
          `<div class="kb-item mem"><div class="kb-body"><div class="kb-text">${esc(m.text)}</div>` +
          `<div class="kb-tags">${(m.tags || []).map((t) => `<button class="tag${t === memTag ? ' on' : ''}" data-tag="${esc(t)}">${esc(t)}</button>`).join('')}${scopeBadge(m.scope)}</div>` +
          (m.context ? `<div class="kb-ctx">útil quando: ${esc(m.context)}</div>` : '') +
          `</div><button class="x" data-kb="memoryRemove" data-id="${esc(m.id)}" title="Apagar">×</button></div>`
      )
      .join('');
  }

  function memoryTab() {
    if (!kb) return '<div class="set-hint">Carregando…</div>';
    const c = kb.config;
    let h = '<div class="set-sec">';
    h += toggleHtml('kb:memoryOn', c.memoryOn, 'Usar memória', 'Memórias que batem com a sua mensagem entram junto, e o orquestrador pode buscar mais quando precisar.');
    h += toggleHtml('kb:autoSave', c.autoSave, 'A IA guarda memórias sozinha', 'Quando você disser uma preferência ou decisão, ou ela aprender algo que vai valer de novo, ela guarda com etiquetas.', !c.memoryOn);
    h += '<div class="set-row"><div class="set-text"><div class="set-label">Memórias por mensagem</div><div class="set-hint">Quantas memórias relevantes entram automaticamente em cada pedido.</div></div><div class="seg">';
    [0, 3, 5, 8].forEach((v) => (h += `<button class="seg-btn${c.perMessage === v ? ' on' : ''}" data-permsg="${v}">${v}</button>`));
    h += '</div></div>';
    h += composerHtml('memory', 'Algo que a IA deve lembrar. Ex.: o deploy deste site é na Vercel', 'Guardar', 'Etiquetando…');
    h += '</div>';
    h += `<div class="set-sec"><div class="set-title">Memórias (${kb.memories.length})</div>`;
    h += `<input class="kb-search" data-input="memsearch" placeholder="Buscar na memória…" value="${esc(memFilter)}">`;
    if (kb.topics.length)
      h += `<div class="kb-tags topics">${kb.topics.map((t) => `<button class="tag${t.tag === memTag ? ' on' : ''}" data-tag="${esc(t.tag)}">${esc(t.tag)} <span>${t.count}</span></button>`).join('')}</div>`;
    h += `<div id="memList">${memList()}</div>`;
    return h + '</div>';
  }

  function skillsTab() {
    if (!kb) return '<div class="set-hint">Carregando…</div>';
    const c = kb.config;
    let h = '<div class="set-sec">' + toggleHtml('kb:skillsOn', c.skillsOn, 'Usar skills', 'O orquestrador recebe só o nome e a descrição de cada skill e carrega o resto quando a tarefa pede.');
    h += composerHtml('skill', 'Descreva a skill. Ex.: revisar acessibilidade de telas React com checklist WCAG', 'Criar com IA', 'Escrevendo…');
    h += '<div class="set-hint">Mesmo formato do Claude Code (SKILL.md): o que você criar aqui também aparece lá.</div></div>';
    h += `<div class="set-sec"><div class="set-title">Skills (${kb.skills.length})</div>`;
    if (!kb.skills.length) h += '<div class="set-hint">Nenhuma skill em ~/.claude/skills nem em .claude/skills do projeto.</div>';
    kb.skills.forEach((s) => {
      h +=
        `<div class="kb-item skill${s.enabled ? '' : ' off'}"><button class="switch small${s.enabled ? ' on' : ''}" data-kb="skillToggle" data-name="${esc(s.name)}" data-on="${s.enabled}"><span></span></button>` +
        `<div class="kb-body"><div class="kb-text"><b>${esc(s.name)}</b> ${scopeBadge(s.scope)}</div><div class="kb-ctx">${esc(s.description)}</div></div>` +
        `<button class="linkbtn" data-kb="skillOpen" data-name="${esc(s.name)}">abrir</button>` +
        (s.ours ? `<button class="x" data-kb="skillRemove" data-name="${esc(s.name)}" title="Apagar">×</button>` : '') +
        '</div>';
    });
    return h + '</div>';
  }

  function limitsTab() {
    if (!limitsCfg) return '';
    let h = '<div class="set-sec">';
    h += toggleHtml(
      'autoSwitch',
      limitsCfg.autoSwitch,
      'Trocar de IA sozinho no limite',
      'Quando a IA do orquestrador bater o limite da assinatura, segue com outra que tenha limite sobrando (ex.: Claude esgotou → Claude via Antigravity → Gemini), levando um resumo da conversa. IA sem limite também deixa de receber agentes.'
    );
    h += '<div class="set-row"><div class="set-text"><div class="set-label">Considerar esgotada a partir de</div><div class="set-hint">Trocar um pouco antes evita parar no meio de uma tarefa.</div></div><div class="seg">';
    [0.85, 0.9, 0.95, 1].forEach((v) => {
      h += `<button class="seg-btn${Math.abs(limitsCfg.threshold - v) < 0.001 ? ' on' : ''}" data-threshold="${v}">${Math.round(v * 100)}%</button>`;
    });
    h += '</div></div>';
    const st = quotas
      .map((q) => `<div class="us-row"><span>${esc(q.name)}</span><span class="${q.exhausted ? 'q-out' : ''}">${q.exhausted ? 'sem limite' + (q.untilText ? ', volta ' + esc(q.untilText) : '') : Math.round((q.worst || 0) * 100) + '% usado'}</span></div>`)
      .join('');
    if (st) h += '<div class="q-list">' + st + '</div>';
    h += '</div><div class="set-sec"><div class="set-title">Subagentes</div>';
    h += '<div class="set-hint">Avisa (ou encerra) o subagente que ficar preso numa busca longa. Vale para os subagentes do Gemini, que rodam em segundo plano.</div>';
    const segRow = (label, hint, key, values, unit) =>
      `<div class="set-row"><div class="set-text"><div class="set-label">${label}</div><div class="set-hint">${hint}</div></div><div class="seg">` +
      values.map((v) => `<button class="seg-btn${Number(limitsCfg[key]) === v ? ' on' : ''}" data-sublim="${key}" data-v="${v}">${v ? v + unit : 'sem'}</button>`).join('') +
      '</div></div>';
    h += segRow('Tempo máximo', 'Depois disso o nó fica laranja e você recebe um aviso.', 'maxMinutes', [5, 10, 20, 0], ' min');
    h += segRow('Passos máximos', 'Cada leitura, busca ou comando conta um passo.', 'maxSteps', [50, 80, 150, 0], '');
    h += toggleHtml('autoKill', !!limitsCfg.autoKill, 'Encerrar sozinho', 'Em vez de só avisar, o orquestrador encerra o subagente que passar do limite e conta o que ele já tinha achado.');
    return h + '</div>';
  }

  function renderSettings() {
    if (!access) return;
    accessChip.hidden = access.level !== 'full';
    if (settingsEl.hidden) return;
    let h = '<div class="set-head"><b>Configurações</b><button class="x" data-act="close" title="Fechar">×</button></div>';
    h += '<div class="set-tabs">' + TABS.map(([id, name]) => `<button class="set-tab${setTab === id ? ' on' : ''}" data-tab="${id}">${name}</button>`).join('') + '</div>';
    const body = { acesso: accessTab, regras: rulesTab, memoria: memoryTab, skills: skillsTab, limites: limitsTab }[setTab] || accessTab;
    h += body();
    const scrollTop = settingsEl.scrollTop;
    settingsEl.innerHTML = h;
    settingsEl.scrollTop = scrollTop;
  }

  settingsEl.addEventListener('input', (e) => {
    const key = e.target.dataset && e.target.dataset.input;
    if (!key) return;
    if (key === 'memsearch') {
      memFilter = e.target.value;
      const l = settingsEl.querySelector('#memList');
      if (l && kb) l.innerHTML = memList();
    } else drafts[key] = e.target.value;
  });

  settingsEl.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t || t.disabled) return;
    const d = t.dataset;
    if (d.act === 'close') {
      settingsEl.hidden = true;
      return;
    }
    if (d.act === 'openRules') return post({ type: 'openRules' });
    if (d.tab) {
      setTab = d.tab;
      state = { ...state, setTab };
      vscode.setState(state);
      return renderSettings();
    }
    if (d.scope) {
      const [key, scope] = d.scope.split(':');
      kbScope[key] = scope;
      return renderSettings();
    }
    if (d.kbadd) {
      const key = d.kbadd;
      const text = (drafts[key] || '').trim();
      if (!text) return;
      kbMsg[key] = null;
      const action = { rule: 'addRule', memory: 'addMemory', skill: 'createSkill' }[key];
      return post({ type: 'kb', action, text, scope: kbScope[key] });
    }
    if (d.tag) {
      memTag = memTag === d.tag ? null : d.tag;
      return renderSettings();
    }
    if (d.permsg) return post({ type: 'kb', action: 'config', patch: { perMessage: Number(d.permsg) } });
    if (d.kb) {
      if (d.kb === 'ruleToggle') return post({ type: 'kb', action: 'ruleToggle', id: d.id, enabled: d.on !== 'true' });
      if (d.kb === 'ruleScope') return post({ type: 'kb', action: 'ruleScope', id: d.id, scope: d.scopeTo });
      if (d.kb === 'skillToggle') return post({ type: 'kb', action: 'skillToggle', name: d.name, enabled: d.on !== 'true' });
      return post({ type: 'kb', action: d.kb, id: d.id, name: d.name });
    }
    if (d.act === 'addFolder') return post({ type: 'addFolder' });
    if (d.remove) return post({ type: 'removeFolder', folder: d.remove });
    if (d.level) {
      if (d.level !== access.level) post({ type: 'setAccess', patch: { level: d.level } });
      return;
    }
    if (d.threshold) return post({ type: 'setAccess', patch: { threshold: Number(d.threshold) } });
    if (d.sublim) return post({ type: 'setAccess', patch: { [d.sublim]: Number(d.v) } });
    if (d.key === 'autoKill') return post({ type: 'setAccess', patch: { autoKill: !limitsCfg.autoKill } });
    if (d.key && d.key.startsWith('kb:')) {
      const k = d.key.slice(3);
      return post({ type: 'kb', action: 'config', patch: { [k]: !(kb && kb.config[k]) } });
    }
    if (d.key === 'autoSwitch') return post({ type: 'setAccess', patch: { autoSwitch: !limitsCfg.autoSwitch } });
    if (d.key) post({ type: 'setAccess', patch: { [d.key]: !access[d.key] } });
  });

  function openSettings() {
    POPS.forEach((x) => (x.hidden = true));
    settingsEl.hidden = false;
    post({ type: 'openSettings' });
    renderSettings();
  }
  accessChip.addEventListener('click', openSettings);
  $('cfgBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (settingsEl.hidden) openSettings();
    else settingsEl.hidden = true;
  });


  function replay(events) {
    replaying = true;
    try {
      (events || []).forEach((ev) => {
        if (ev.type === 'user') {
          addUser(ev.text, ev.label, ev.images || 0);
          if (orchestrator) createFlow(ev.text);
        } else if (ev.type === 'update') onUpdate(ev.update || {});
        else if (ev.type === 'turnEnd') endTurn(ev);
        else if (ev.type === 'note') add(el('div', 'note', esc(ev.text)));
      });
      finalizePending();
      if (turn && turn._flow) {
        if (!agentCount(turn._flow)) {
          turn._flow.ro.disconnect();
          flows.delete(turn._flow);
          turn._flow.el.remove();
        } else finishFlow(turn._flow, 'cancelled');
      }
      turn = cur = null;
    } finally {
      replaying = false;
    }
    if ((events || []).length) add(el('div', 'note resumed', 'Conversa reaberta. Pode continuar de onde parou.'));
    scroll(true);
  }

  const recentEl = $('recent');
  function renderRecent(list) {
    if (!recentEl) return;
    recentEl.innerHTML = '';
    recentEl.hidden = !list || !list.length;
    if (recentEl.hidden) return;
    recentEl.appendChild(el('div', 'recent-h', 'Continuar uma conversa'));
    list.forEach((s) => {
      const b = el('button', 'recent-item', `<span class="recent-title">${esc(s.title)}</span><span class="recent-meta">${esc(s.when)} · ${s.turns} ${s.turns === 1 ? 'mensagem' : 'mensagens'}</span>`);
      b.title = s.orchestratorName ? `Orquestrada por ${s.orchestratorName}` : '';
      b.addEventListener('click', () => post({ type: 'openSession', id: s.id }));
      recentEl.appendChild(b);
    });
    const all = el('button', 'linkbtn', 'Ver todas as conversas');
    all.addEventListener('click', () => post({ type: 'history' }));
    recentEl.appendChild(all);
  }


  window.addEventListener('message', (ev) => {
    const m = ev.data;
    switch (m.type) {
      case 'status':
        if (m.state === 'starting') setBanner(m.text || 'Iniciando…', 'info');
        else if (m.state === 'ready') setBanner(null);
        else if (m.state === 'stopped') setBanner(m.text || 'O orquestrador parou.', 'error', [['Reiniciar', { type: 'restart' }]]);
        else if (m.state === 'noProviders') {
          setBanner(null);
          renderAccounts();
        }
        break;
      case 'session':
        renderOptions(m.configOptions);
        subtitleEl.textContent = m.subtitle || '';
        subtitleEl.hidden = !m.subtitle;
        document.body.dataset.engine = m.engine || '';
        engineKind = m.engine || '';
        orchestrators = m.orchestrators || [];
        orchestrator = m.orchestrator;
        orchLabel = m.orchestratorName || '';
        effort = m.effort;
        usage.plans = m.plans || {};
        quotas = m.quotas || [];
        subLimits = m.subLimits || subLimits;
        renderFallback(m.fallback);
        if (!settingsEl.hidden) renderSettings();
        renderModelBtn();
        if (!picker.hidden) renderPicker();
        if (!usagePop.hidden) renderUsagePop();
        break;
      case 'note':
        add(el('div', 'note', esc(m.text)));
        break;
      case 'providers':
        providers = m.list || [];
        renderAccounts();
        renderUsage();
        break;
      case 'mentions':
        mentions = m.list || [];
        break;
      case 'replay':
        replay(m.events);
        break;
      case 'recent':
        renderRecent(m.list);
        break;
      case 'kb':
        kb = m;
        renderSettings();
        break;
      case 'kbBusy':
        kbBusy[m.key] = m.on;
        renderSettings();
        break;
      case 'kbResult':
        kbMsg[m.key] = { ok: m.ok, message: m.message };
        if (m.ok) drafts[m.key] = '';
        renderSettings();
        break;
      case 'settings':
        access = m.access;
        limitsCfg = m.limits || null;
        renderSettings();
        break;
      case 'showSettings':
        openSettings();
        break;
      case 'showUsage':
        openPop(usagePop);
        break;
      case 'subUsage':
        usage.subs = m.usage || {};
        usage.loading = m.loading || [];
        renderUsage();
        break;
      case 'showAccounts':
        openPop(accountsPop);
        break;
      case 'reset':
        reset(m.loading);
        break;
      case 'loaded':
        loading = false;
        closeThought();
        turn = cur = null;
        scroll(true);
        break;
      case 'update':
        onUpdate(m.update || {});
        break;
      case 'permission':
        permission(m);
        break;
      case 'permissionsCancelled':
        permissionsCancelled();
        break;
      case 'busy':
        setBusy(m.busy);
        break;
      case 'turnEnd':
        endTurn(m);
        break;
      case 'activeFile':
        activeFile = m.file;
        renderCtx();
        break;
      case 'error': {
        const actions = m.login
          ? [['Fazer login no terminal', { type: 'login' }], ['Tentar de novo', { type: 'restart' }]]
          : m.running
          ? []
          : [['Reiniciar', { type: 'restart' }]];
        setBanner(m.message, 'error', actions);
        break;
      }
    }
  });

  setBusy(false);
  autosize();
  input.focus();
  post({ type: 'ready' });
})();
