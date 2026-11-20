'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

function claudeSlug(cwd) {
  return String(cwd).replace(/[:\\/]/g, '-');
}

function cleanText(t) {
  return String(t || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<pasted_content[\s\S]*?<\/pasted_content[^>]*>/g, '[colou um texto]')
    .replace(/<[a-z-]+>[\s\S]*?<\/[a-z-]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function userTextsFromJsonl(file) {
  const out = [];
  let lines = [];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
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
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => {
        const p = path.join(dir, f);
        return { p, m: fs.statSync(p).mtimeMs };
      })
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
  const here = path.join(base, claudeSlug(cwd));
  const project = [];
  recentFiles(here, 6).forEach((f) => project.push(...userTextsFromJsonl(f)));
  const others = [];
  let dirs = [];
  try {
    dirs = fs
      .readdirSync(base)
      .map((d) => path.join(base, d))
      .filter((d) => d !== here && fs.statSync(d).isDirectory())
      .map((d) => ({ d, m: fs.statSync(d).mtimeMs }))
      .sort((a, b) => b.m - a.m)
      .slice(0, 5)
      .map((x) => x.d);
  } catch {
    dirs = [];
  }
  dirs.forEach((d) => recentFiles(d, 2).forEach((f) => others.push(...userTextsFromJsonl(f).map((x) => ({ ...x, project: path.basename(d) })))));
  if (sessionStore) {
    sessionStore.list().forEach((meta) => {
      const s = sessionStore.load(meta.id);
      if (!s) return;
      const same = String(s.cwd || '').toLowerCase() === String(cwd).toLowerCase();
      (s.events || []).forEach((e) => {
        if (e.type === 'user' && e.text) (same ? project : others).push({ text: cleanText(e.text).slice(0, 400), ts: s.updated || 0 });
      });
    });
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
  const fmt = (list) => list.map((x) => `- ${x.text}`).join('\n') || '(nada)';
  return `Você ajuda um usuário a montar as regras que os agentes de IA de programação dele devem seguir.

Abaixo estão pedidos recentes que ele mesmo escreveu para as IAs. Procure PADRÕES: coisas que ele corrige ou repete, preferências de estilo e de escrita, ferramentas e fluxos que ele sempre usa, coisas que ele não quer que façam.

Pedidos neste projeto:
${fmt(usage.project)}

Pedidos em outros projetos:
${fmt(usage.others)}

Memórias que já existem sobre ele:
${(memories || []).map((m) => `- ${m}`).join('\n') || '(nenhuma)'}

Regras que ele JÁ TEM (não repita nem reescreva estas):
${(rules || []).map((r) => `- ${r}`).join('\n') || '(nenhuma)'}

Sugira de 3 a 6 regras NOVAS, claras, no imperativo, em português do Brasil, sem travessão. Só sugira o que tiver apoio real nos pedidos acima.
Use escopo "projeto" quando o padrão for específico deste projeto e "global" quando aparecer em qualquer projeto ou for preferência pessoal.
No motivo, diga em uma frase qual padrão você viu, sem copiar dados sensíveis.
Categorias possíveis: Escrita, Código, Git, Testes, Segurança, Design, Comunicação, Fluxo de trabalho, Outros.

Responda SOMENTE com JSON:
{"sugestoes": [{"regra": "...", "categoria": "...", "escopo": "projeto|global", "motivo": "..."}]}`;
}

module.exports = { collectUsage, suggestRulesPrompt, claudeSlug };
