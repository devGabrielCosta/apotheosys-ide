'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_TAIL_BYTES = 256 * 1024;
const MAX_SESSIONS = 30;
const PROTOCOL_TAGS =
  'system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|ide_opened_file|ide_selection|user-prompt-submit-hook|fast_mode_info|task-notification|available-deferred-tools|system_instruction|SYSTEM_MESSAGE';
const PROTOCOL_RE = new RegExp(`<(${PROTOCOL_TAGS})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`, 'g');

function claudeSlug(cwd) {
  return String(cwd).replace(/[:\\/.\s]/g, '-');
}

function claudeSlugCandidates(cwd) {
  const primary = claudeSlug(cwd);
  const legacy = String(cwd).replace(/[:\\/]/g, '-');
  return primary === legacy ? [primary] : [primary, legacy];
}

function redactSecrets(t) {
  return String(t || '')
    .replace(/(authorization\s*[:=]\s*)(?:bearer|basic|token)\s+[^\s,;'"`}\]]+/gi, '$1[segredo]')
    .replace(/\b(bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi, '$1[segredo]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[segredo]')
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[segredo]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[segredo]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[segredo]')
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[segredo]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[segredo]')
    .replace(/\b(?:glpat|npm|pypi)-[A-Za-z0-9_-]{16,}\b/g, '[segredo]')
    .replace(/("?(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|senha)"?\s*[:=]\s*)(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s,;'"`}\]]{6,})/gi, '$1[segredo]');
}

function cleanText(t) {
  return redactSecrets(
    String(t || '')
      .replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content[^>]*>/g, '[colou um texto]')
      .replace(PROTOCOL_RE, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function readTailUtf8(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    if (st.size <= maxBytes) return fs.readFileSync(fd, 'utf8');
    const start = st.size - maxBytes;
    const buf = Buffer.allocUnsafe(maxBytes);
    let pos = 0;
    while (pos < maxBytes) {
      const n = fs.readSync(fd, buf, pos, maxBytes - pos, start + pos);
      if (n <= 0) break;
      pos += n;
    }
    const text = buf.toString('utf8', 0, pos);
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(nl + 1) : text;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function userTextsFromJsonl(file) {
  const out = [];
  let lines = [];
  try {
    lines = readTailUtf8(file, MAX_TAIL_BYTES).split('\n');
  } catch {
    return out;
  }
  for (const l of lines) {
    if (!l || l.indexOf('"type":"user"') < 0) continue;
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (o.type !== 'user' || o.isMeta || !o.message) continue;
    const c = o.message.content;
    let text = '';
    if (typeof c === 'string') text = c;
    else if (Array.isArray(c)) {
      if (c.some((x) => x && x.type === 'tool_result')) continue;
      text = c.filter((x) => x && x.type === 'text').map((x) => x.text).join(' ');
    }
    text = cleanText(text);
    if (text.length < 8 || /^\[?(request interrupted|caveat:)/i.test(text)) continue;
    out.push({ text: text.slice(0, 400), ts: Date.parse(o.timestamp) || 0 });
  }
  return out;
}

function recentFiles(dir, limit) {
  try {
    const items = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const p = path.join(dir, f);
      try {
        items.push({ p, m: fs.statSync(p).mtimeMs });
      } catch {}
    }
    return items
      .sort((a, b) => b.m - a.m)
      .slice(0, limit)
      .map((x) => x.p);
  } catch {
    return [];
  }
}

function collectUsage({ cwd, sessionStore, maxChars }) {
  const max = maxChars || 14000;
  const base = path.join(os.homedir(), '.claude', 'projects');
  const hereDirs = new Set(claudeSlugCandidates(cwd).map((s) => path.join(base, s)));
  const project = [];
  hereDirs.forEach((dir) => recentFiles(dir, 6).forEach((f) => project.push(...userTextsFromJsonl(f))));
  const others = [];
  let dirs = [];
  try {
    const raw = [];
    for (const d of fs.readdirSync(base)) {
      const full = path.join(base, d);
      if (hereDirs.has(full)) continue;
      try {
        const st = fs.statSync(full);
        if (st.isDirectory()) raw.push({ d: full, m: st.mtimeMs });
      } catch {}
    }
    dirs = raw
      .sort((a, b) => b.m - a.m)
      .slice(0, 5)
      .map((x) => x.d);
  } catch {
    dirs = [];
  }
  dirs.forEach((d) => recentFiles(d, 2).forEach((f) => others.push(...userTextsFromJsonl(f).map((x) => ({ ...x, project: path.basename(d) })))));
  if (sessionStore) {
    const metas = (sessionStore.list() || [])
      .slice()
      .sort((a, b) => (b.updated || 0) - (a.updated || 0))
      .slice(0, MAX_SESSIONS);
    // cada sessão pode ter MBs; as mais recentes vêm primeiro, então para de abrir quando já
    // há texto de sobra para o orçamento (o pick() só usa uma fração disto)
    const enough = (list, budget) => list.reduce((n, x) => n + x.text.length, 0) >= budget * 3;
    for (const meta of metas) {
      if (enough(project, max * 0.65) && enough(others, max * 0.35)) break;
      const s = sessionStore.load(meta.id);
      if (!s) continue;
      const same = String(s.cwd || '').toLowerCase() === String(cwd).toLowerCase();
      (s.events || []).forEach((e) => {
        if (e.type === 'user' && e.text) {
          const txt = cleanText(e.text);
          if (txt.length >= 8) (same ? project : others).push({ text: txt.slice(0, 400), ts: s.updated || 0 });
        }
      });
    }
  }
  const pick = (list, budget) => {
    const seen = new Set();
    const res = [];
    let used = 0;
    list
      .sort((a, b) => b.ts - a.ts)
      .forEach((x) => {
        const k = x.text.toLowerCase().slice(0, 80);
        if (seen.has(k) || used + x.text.length > budget) return;
        seen.add(k);
        res.push(x);
        used += x.text.length;
      });
    return res;
  };
  return { project: pick(project, Math.round(max * 0.65)), others: pick(others, Math.round(max * 0.35)) };
}

function suggestRulesPrompt({ usage, rules, memories }) {
  const fmt = (list) => list.map((x) => `- ${redactSecrets(x.text)}`).join('\n') || '(nada)';
  return `Você ajuda um usuário a montar as regras que os agentes de IA de programação dele devem seguir.

Abaixo estão pedidos recentes que ele mesmo escreveu para as IAs. Procure PADRÕES: coisas que ele corrige ou repete, preferências de estilo e de escrita, ferramentas e fluxos que ele sempre usa, coisas que ele não quer que façam.

Pedidos neste projeto:
${fmt(usage.project)}

Pedidos em outros projetos:
${fmt(usage.others)}

Memórias que já existem sobre ele:
${(memories || []).map((m) => `- ${redactSecrets(m)}`).join('\n') || '(nenhuma)'}

Regras que ele JÁ TEM (não repita nem reescreva estas):
${(rules || []).map((r) => `- ${redactSecrets(r)}`).join('\n') || '(nenhuma)'}

Sugira de 3 a 6 regras NOVAS, claras, no imperativo, em português do Brasil, sem travessão. Só sugira o que tiver apoio real nos pedidos acima.
Use escopo "projeto" quando o padrão for específico deste projeto e "global" quando aparecer em qualquer projeto ou for preferência pessoal.
No motivo, diga em uma frase qual padrão você viu, sem copiar dados sensíveis.
Categorias possíveis: Escrita, Código, Git, Testes, Segurança, Design, Comunicação, Fluxo de trabalho, Outros.

Responda SOMENTE com JSON:
{"sugestoes": [{"regra": "...", "categoria": "...", "escopo": "projeto|global", "motivo": "..."}]}`;
}

module.exports = { collectUsage, suggestRulesPrompt, claudeSlug, redactSecrets, cleanText };
