(function () {
  'use strict';

  const ESC_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  }

  function cssEsc(s) {
    const str = String(s == null ? '' : s);
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return str.replace(/([^\w-])/g, '\\$1');
  }

  function normText(s) {
    return String(s == null ? '' : s)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  function safeHref(u) {
    const raw = String(u == null ? '' : u).trim();
    if (!raw) return null;
    if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
    const compact = raw.replace(/\s+/g, '');
    if (compact.startsWith('//')) return null;
    if (/^(https?|mailto):/i.test(compact)) return raw;
    if (/^[a-z][a-z0-9+.-]*:/i.test(compact)) return null;
    return raw;
  }

  const EFF_LABEL = {
    minimal: 'Mínimo',
    low: 'Baixo',
    medium: 'Médio',
    high: 'Alto',
    max: 'Máximo',
    xhigh: 'Extra alto',
  };

  const ALLOWED_IMG_MIME = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
  ]);

  function fmtBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let idx = 0;
    let val = n;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx++;
    }
    if (idx === 0) return `${Math.round(val)} B`;
    return `${val.toFixed(1).replace('.', ',')} ${units[idx]}`;
  }

  function fmtDuration(ms) {
    const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}min ${s % 60}s`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h}h ${m}min`;
  }

  function clamp01(p) {
    const n = Number(p);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
  }

  function quotaText(l) {
    if (!l || typeof l !== 'object') return '';
    if (l.exhausted) {
      const until = String(l.until || l.untilText || '').trim();
      return 'esgotado' + (until ? ', volta ' + until : '');
    }
    return Math.round(clamp01(l.utilization) * 100) + '%';
  }

  function isSafeImageSrc(u) {
    const s = String(u == null ? '' : u).trim();
    if (!s || /[\u0000-\u001f\u007f]/.test(s)) return false;
    if (/^data:/i.test(s)) return /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(s);
    return /^(https:|vscode-resource:|vscode-webview-resource:|vscode-webview:)/i.test(s);
  }

  function archiveCount(liveCount, max, chunk) {
    const n = Math.floor(Number(liveCount) || 0);
    const lim = Math.max(1, Math.floor(Number(max) || 0));
    if (n <= lim) return 0;
    const step = Math.max(1, Math.floor(Number(chunk) || 1));
    return Math.min(n - 1, Math.max(step, n - lim));
  }

  function focusSignature(node, skip) {
    if (!node || !node.dataset) return '';
    const ignore = new Set(['on'].concat(skip || []));
    const parts = [];
    Object.keys(node.dataset)
      .sort()
      .forEach((k) => {
        if (ignore.has(k)) return;
        const attr = 'data-' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
        parts.push(`[${attr}="${cssEsc(node.dataset[k])}"]`);
      });
    if (!parts.length) return '';
    return String(node.tagName || '').toLowerCase() + parts.join('');
  }

  window.ApoUtils = {
    esc,
    cssEsc,
    normText,
    safeHref,
    EFF_LABEL,
    ALLOWED_IMG_MIME,
    fmtBytes,
    fmtDuration,
    clamp01,
    quotaText,
    isSafeImageSrc,
    archiveCount,
    focusSignature,
  };
})();
