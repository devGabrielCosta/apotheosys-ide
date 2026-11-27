(function () {
  'use strict';

  const U = window.ApoUtils || {};
  const esc = U.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]));
  const safeHref = U.safeHref || ((u) => {
    const raw = String(u == null ? '' : u).trim();
    if (!raw || /[\u0000-\u001f\u007f]/.test(raw) || raw.startsWith('//')) return null;
    if (/^(https?|mailto):/i.test(raw)) return raw;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
    return raw;
  });

  const MAX_QUOTE_DEPTH = 4;

  function decodeBasicEntities(s) {
    return String(s || '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
  }

  function applyEmphasis(s) {
    return s
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  }

  function renderInlineCode(c, insideLink) {
    if (!insideLink) {
      const looksPath = /^[\w./\\-]+\.[a-z0-9]{1,8}(:\d+)?$/i.test(c) && /[\\/.]/.test(c);
      if (looksPath) {
        const filePart = c.replace(/:\d+$/, '');
        const lineMatch = c.match(/:(\d+)$/);
        const line = lineMatch ? lineMatch[1] : '';
        return `<code class="path" tabindex="0" role="button" data-href="${esc(filePart)}" data-line="${esc(line)}">${esc(c)}</code>`;
      }
    }
    return `<code>${esc(c)}</code>`;
  }

  function inline(s) {
    let text = String(s == null ? '' : s).replace(/\u0000/g, '');
    const codes = [];
    text = text.replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push(c);
      return '\u0000C' + (codes.length - 1) + '\u0000';
    });
    text = esc(text);

    const links = [];
    text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, label, rawUrl) => {
      const unescapedUrl = decodeBasicEntities(rawUrl);
      const href = safeHref(unescapedUrl);
      const formattedLabel = applyEmphasis(label);
      if (!href) return formattedLabel;
      const safeLabel = formattedLabel.replace(/\u0000C(\d+)\u0000/g, (__, idx) => renderInlineCode(codes[Number(idx)] || '', true));
      links.push(`<a href="#" data-href="${esc(href)}">${safeLabel}</a>`);
      return '\u0000L' + (links.length - 1) + '\u0000';
    });

    text = text.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, pre1, rawUrl) => {
      const unescapedUrl = decodeBasicEntities(rawUrl);
      const href = safeHref(unescapedUrl);
      if (!href) return m;
      links.push(`<a href="#" data-href="${esc(href)}">${esc(href)}</a>`);
      return pre1 + '\u0000L' + (links.length - 1) + '\u0000';
    });

    text = applyEmphasis(text);

    text = text.replace(/\u0000L(\d+)\u0000/g, (_, idx) => links[Number(idx)] || '');

    return text.replace(/\u0000C(\d+)\u0000/g, (_, idx) => renderInlineCode(codes[Number(idx)] || '', false));
  }

  function codeBlock(code, lang) {
    return (
      `<div class="code"><div class="code-head"><span>${esc(lang || 'código')}</span><button type="button" class="copy" title="Copiar" aria-label="Copiar código">Copiar</button></div>` +
      `<pre><code>${esc(code)}</code></pre></div>`
    );
  }

  function splitTableCells(row) {
    const trimmed = String(row || '').trim();
    let start = 0;
    let end = trimmed.length;
    if (trimmed.startsWith('|')) start = 1;
    if (end > start && trimmed.endsWith('|') && !trimmed.endsWith('\\|')) end--;
    const slice = trimmed.slice(start, end);
    const out = [];
    let buf = '';
    let inCode = false;
    for (let i = 0; i < slice.length; i++) {
      const ch = slice[i];
      if (ch === '\\' && !inCode && i + 1 < slice.length && slice[i + 1] === '|') {
        buf += '|';
        i++;
        continue;
      }
      if (ch === '`') {
        inCode = !inCode;
        buf += ch;
        continue;
      }
      if (ch === '|' && !inCode) {
        out.push(buf.trim());
        buf = '';
        continue;
      }
      buf += ch;
    }
    out.push(buf.trim());
    return out;
  }

  function table(rows) {
    const head = splitTableCells(rows[0]);
    const body = rows.slice(2).map(splitTableCells);
    return (
      '<div class="tbl"><table><thead><tr>' +
      head.map((c) => `<th>${inline(c)}</th>`).join('') +
      '</tr></thead><tbody>' +
      body.map((r) => '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') +
      '</tbody></table></div>'
    );
  }

  function md(src, depth) {
    const d = Number(depth) || 0;
    const out = [];
    const lines = String(src == null ? '' : src).replace(/\r/g, '').split('\n');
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
        if (d < MAX_QUOTE_DEPTH) {
          out.push('<blockquote>' + md(q.join('\n'), d + 1) + '</blockquote>');
        } else {
          out.push('<p>' + inline(q.join('\n')).replace(/\n/g, '<br>') + '</p>');
        }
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

  function splitLinesWithOffsets(src) {
    const lines = [];
    let pos = 0;
    while (pos <= src.length) {
      const nl = src.indexOf('\n', pos);
      if (nl === -1) {
        if (pos < src.length) {
          lines.push({ text: src.slice(pos), start: pos, end: src.length, hasNl: false });
        }
        break;
      }
      lines.push({ text: src.slice(pos, nl), start: pos, end: nl + 1, hasNl: true });
      pos = nl + 1;
      if (pos === src.length) break;
    }
    return lines;
  }

  function startsBlock(line, nextLine) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) return true;
    if (/^(#{1,6})\s+/.test(line)) return true;
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) return true;
    if (/^\s*>/.test(line)) return true;
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) return true;
    if (/^\s*\|.*\|\s*$/.test(line) && nextLine != null && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(nextLine)) return true;
    return false;
  }

  function extractClosedBlocks(rem, isFinal) {
    const lines = splitLinesWithOffsets(rem);
    const n = lines.length;
    const blocks = [];
    let consumed = 0;
    let i = 0;

    while (i < n) {
      const cur = lines[i];
      const line = cur.text;

      if (!line.trim()) {
        if (cur.hasNl || isFinal) {
          consumed = cur.end;
          i++;
          continue;
        }
        break;
      }

      let m;
      if ((m = line.match(/^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/))) {
        const fence = m[1];
        let j = i + 1;
        while (j < n && !lines[j].text.trim().startsWith(fence)) j++;
        if (j < n && (lines[j].hasNl || isFinal)) {
          blocks.push(rem.slice(cur.start, lines[j].end));
          consumed = lines[j].end;
          i = j + 1;
          continue;
        }
        if (isFinal) {
          blocks.push(rem.slice(cur.start));
          consumed = rem.length;
        }
        break;
      }

      if (/^(#{1,6})\s+/.test(line) || /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        if (cur.hasNl || isFinal) {
          blocks.push(rem.slice(cur.start, cur.end));
          consumed = cur.end;
          i++;
          continue;
        }
        break;
      }

      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < n && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1].text)) {
        let j = i + 2;
        while (j < n && /^\s*\|/.test(lines[j].text)) j++;
        if (j < n || isFinal) {
          const endPos = lines[j - 1].end;
          blocks.push(rem.slice(cur.start, endPos));
          consumed = endPos;
          i = j;
          continue;
        }
        break;
      }

      if (/^\s*>/.test(line)) {
        let j = i + 1;
        while (j < n && /^\s*>/.test(lines[j].text)) j++;
        if (j < n || isFinal) {
          const endPos = lines[j - 1].end;
          blocks.push(rem.slice(cur.start, endPos));
          consumed = endPos;
          i = j;
          continue;
        }
        break;
      }

      if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
        let j = i + 1;
        while (j < n && (/^\s*([-*+]|\d+[.)])\s+/.test(lines[j].text) || /^\s{2,}\S/.test(lines[j].text))) {
          j++;
        }
        if (j < n || isFinal) {
          const endPos = lines[j - 1].end;
          blocks.push(rem.slice(cur.start, endPos));
          consumed = endPos;
          i = j;
          continue;
        }
        break;
      }

      let j = i + 1;
      while (j < n) {
        const nextLine = lines[j].text;
        if (!nextLine.trim()) break;
        const afterNext = j + 1 < n ? lines[j + 1].text : null;
        if (startsBlock(nextLine, afterNext)) break;
        j++;
      }
      if (j < n || isFinal) {
        const endPos = lines[j - 1].end;
        blocks.push(rem.slice(cur.start, endPos));
        consumed = endPos;
        i = j;
        continue;
      }
      break;
    }

    return { blocks, consumed };
  }

  function appendHtmlBefore(container, html, refNode) {
    if (!html) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    container.insertBefore(tpl.content, refNode || null);
  }

  function renderStreaming(container, fullText, state) {
    if (!container) return;
    const src = String(fullText == null ? '' : fullText).replace(/\r/g, '');

    if (!state) {
      container.innerHTML = md(src);
      return;
    }

    const isFinal = !!state.final;
    const prefixValid =
      typeof state.offset === 'number' &&
      state.offset >= 0 &&
      state.offset <= src.length &&
      state.tailEl &&
      state.tailEl.parentNode === container &&
      (state.offset === 0 || src.slice(Math.max(0, state.offset - 32), state.offset) === state.prefixTail);

    if (!prefixValid) {
      container.innerHTML = '';
      state.offset = 0;
      state.prefixTail = '';
      state.lastTail = '';
      state.live = null;
      state.tailEl = document.createElement('div');
      state.tailEl.className = 'md-live';
      container.appendChild(state.tailEl);
    }

    const rem = src.slice(state.offset);
    const { blocks, consumed } = extractClosedBlocks(rem, isFinal);

    if (blocks.length) {
      for (let i = 0; i < blocks.length; i++) {
        appendHtmlBefore(container, md(blocks[i]), state.tailEl);
      }
      state.offset += consumed;
      state.prefixTail = src.slice(Math.max(0, state.offset - 32), state.offset);
    }

    if (isFinal) {
      const leftover = src.slice(state.offset);
      if (leftover.trim()) {
        appendHtmlBefore(container, md(leftover), state.tailEl);
      }
      if (state.tailEl && state.tailEl.parentNode === container) {
        state.tailEl.remove();
      }
      state.tailEl = null;
      state.live = null;
      state.offset = 0;
      state.prefixTail = '';
      state.lastTail = '';
      state.final = false;
      return;
    }

    const tail = src.slice(state.offset);
    if (tail !== state.lastTail) {
      state.lastTail = tail;
      if (!renderLiveCode(state, tail)) {
        state.live = null;
        state.tailEl.innerHTML = tail.trim() ? md(tail) : '';
      }
    }
  }

  function openFenceParts(tail) {
    const fm = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)[^\n]*\n/.exec(tail);
    if (!fm) return null;
    const fence = fm[1];
    const body = tail.slice(fm[0].length);
    const lines = body.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim().startsWith(fence)) return null;
    }
    const lastNl = body.lastIndexOf('\n');
    const committed = lastNl >= 0 ? body.slice(0, lastNl) : '';
    let partial = lastNl >= 0 ? body.slice(lastNl + 1) : body;
    if (/^\s*[`~]+\s*$/.test(partial)) partial = '';
    return { opener: fm[0], lang: fm[2], committed, hasNl: lastNl >= 0, partial };
  }

  function renderLiveCode(state, tail) {
    const tailEl = state.tailEl;
    if (!tailEl || typeof document.createTextNode !== 'function') return false;
    const parts = openFenceParts(tail);
    if (!parts) return false;
    let live = state.live;
    const reuse =
      live &&
      live.start === state.offset &&
      live.opener === parts.opener &&
      live.committedNode &&
      live.committedNode.parentNode &&
      parts.committed.startsWith(live.committed);
    if (!reuse) {
      tailEl.innerHTML = codeBlock('', parts.lang);
      const codeEl = tailEl.querySelector ? tailEl.querySelector('code') : null;
      if (!codeEl) return false;
      codeEl.textContent = '';
      const committedNode = document.createTextNode('');
      const partialNode = document.createTextNode('');
      codeEl.appendChild(committedNode);
      codeEl.appendChild(partialNode);
      live = { start: state.offset, opener: parts.opener, committed: '', committedNode, partialNode };
      state.live = live;
    }
    const delta = parts.committed.slice(live.committed.length);
    if (delta) {
      if (typeof live.committedNode.appendData === 'function') live.committedNode.appendData(delta);
      else live.committedNode.data = (live.committedNode.data || '') + delta;
      live.committed = parts.committed;
    }
    const shown = parts.partial ? (parts.committed || parts.hasNl ? '\n' : '') + parts.partial : '';
    if (live.partialNode.data !== shown) live.partialNode.data = shown;
    return true;
  }

  window.ApoMd = { md, inline, renderStreaming, openFenceParts };
})();
