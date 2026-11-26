(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('terminal');
  const U = window.ApoUtils || {};
  const esc = U.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]));
  const post = (m) => vscode.postMessage(m);

  function base(dir) {
    const parts = String(dir).replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || dir;
  }

  function render(state) {
    const shells = state.shells || [];
    const terms = state.terminals || [];
    const snippets = state.snippets || [];
    const folders = state.folders || [];
    const recent = state.recentCwds || [];

    let h = '<div class="side-top"><b>Terminal</b><span>Lançador, terminais abertos e comandos salvos.</span></div>';

    h += '<div class="br-sec">Novo terminal</div><div class="tm-shells">';
    shells.forEach((s) => {
      h += `<button type="button" class="btn tm-shell" data-a="launch" data-id="${esc(s.id)}">${esc(s.name)}</button>`;
    });
    h += '<button type="button" class="btn" data-a="new">Padrão</button>';
    h += '</div>';

    h += '<div class="br-sec">Abertos</div>';
    if (terms.length) {
      h += '<div class="br-list">';
      terms.forEach((t) => {
        const sel = t.active ? ' sel' : '';
        h += `<div class="br-item tm-row"><button type="button" class="linkbtn br-link${sel}" data-a="focus" data-index="${t.index}" title="Focar">${t.active ? '● ' : '○ '}${esc(t.name)}</button>`;
        h += `<span class="tm-acts">`;
        h += `<button type="button" class="linkbtn tm-ic" data-a="split" data-index="${t.index}" title="Dividir">⫿</button>`;
        h += `<button type="button" class="linkbtn tm-ic" data-a="editor" data-index="${t.index}" title="Abrir no editor">⇥</button>`;
        h += `<button type="button" class="linkbtn tm-ic" data-a="rename" data-index="${t.index}" title="Renomear">✎</button>`;
        h += `<button type="button" class="linkbtn tm-ic" data-a="clear" data-index="${t.index}" title="Limpar">∅</button>`;
        h += `<button type="button" class="linkbtn br-x" data-a="kill" data-index="${t.index}" title="Encerrar" aria-label="Encerrar">×</button>`;
        h += `</span></div>`;
      });
      h += '</div>';
    } else {
      h += '<div class="br-hint">Nenhum terminal aberto.</div>';
    }

    h += '<div class="br-sec">Comandos salvos</div>';
    if (snippets.length) {
      h += '<div class="br-list">';
      snippets.forEach((s, i) => {
        h += `<div class="br-item tm-row"><button type="button" class="linkbtn br-link" data-a="runSnippet" data-index="${i}" title="${esc(s.command)}">▶ ${esc(s.label || s.command)}</button>`;
        h += `<span class="tm-acts"><button type="button" class="linkbtn tm-ic" data-a="runSnippetNew" data-index="${i}" title="Rodar em novo terminal">＋</button>`;
        h += `<button type="button" class="linkbtn br-x" data-a="removeSnippet" data-index="${i}" title="Remover" aria-label="Remover">×</button></span></div>`;
      });
      h += '</div>';
    } else {
      h += '<div class="br-hint">Salve comandos que você usa sempre.</div>';
    }
    h += '<div class="br-actions"><button type="button" class="btn" data-a="addSnippet">Salvar comando</button></div>';

    const cwds = [];
    folders.forEach((f) => cwds.push({ path: f.path, label: f.name }));
    recent.forEach((p) => { if (!folders.some((f) => f.path === p)) cwds.push({ path: p, label: base(p) }); });
    if (cwds.length) {
      h += '<div class="br-sec">Abrir em pasta</div><div class="br-list">';
      cwds.forEach((c) => {
        h += `<div class="br-item"><button type="button" class="linkbtn br-link" data-a="folder" data-path="${esc(c.path)}" title="${esc(c.path)}">📁 ${esc(c.label)}</button></div>`;
      });
      h += '</div>';
    }
    h += '<div class="br-actions"><button type="button" class="btn" data-a="folderPick">Escolher pasta…</button></div>';

    root.innerHTML = h;
  }

  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    const a = b.dataset.a;
    const index = b.dataset.index;
    if (a === 'launch') post({ type: 'launch', id: b.dataset.id });
    else if (a === 'new') post({ type: 'new' });
    else if (a === 'focus') post({ type: 'focus', index });
    else if (a === 'kill') post({ type: 'kill', index });
    else if (a === 'split') post({ type: 'split', index });
    else if (a === 'editor') post({ type: 'editor', index });
    else if (a === 'rename') post({ type: 'rename', index });
    else if (a === 'clear') post({ type: 'clear', index });
    else if (a === 'runSnippet') post({ type: 'runSnippet', index });
    else if (a === 'runSnippetNew') post({ type: 'runSnippet', index, newTerm: true });
    else if (a === 'addSnippet') post({ type: 'addSnippet' });
    else if (a === 'removeSnippet') post({ type: 'removeSnippet', index });
    else if (a === 'folder') post({ type: 'folder', path: b.dataset.path });
    else if (a === 'folderPick') post({ type: 'folder', path: '__pick__' });
  });

  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'state') render(e.data);
  });

  render({ shells: [], terminals: [], snippets: [], folders: [], recentCwds: [] });
  post({ type: 'ready' });
})();
