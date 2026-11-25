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

  window.ApoUtils = {
    esc,
    cssEsc,
    normText,
    safeHref,
    EFF_LABEL,
    ALLOWED_IMG_MIME,
    fmtBytes,
    fmtDuration,
  };
})();
