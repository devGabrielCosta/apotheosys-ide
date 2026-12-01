'use strict';
// Livro da conversa: o registro que o Apotheosys guarda de cada conversa, fora da sessão da IA.
//
// <id>.jsonl         uma entrada por pedido: { n, at, user, answer, files, commands, engine }
//                    (só cresce; uma linha corrompida no fim, de queda no meio da gravação, é ignorada)
// <id>.resumos.json  { n: resumo de 1 a 3 linhas } (escrito depois, pela IA barata)
// <id>.estado.json   Estado vivo: { objetivos, decisoes: [{ texto, arquivos, entrada, substituida }],
//                    regras, pendencias, atualizado }
//
// A extensão escreve; as IAs leem pelas ferramentas conversa_* (servidor do Apotheosys). Fica só
// nesta máquina. Qualquer IA (Claude, Gemini, GPT) lê o mesmo Livro.
const fs = require('fs');
const path = require('path');
// busca (BM25) carregada só quando usada: o guarda abre o Livro a cada edição e não precisa dela
const loadSearch = () => require('../knowledge');

const ANSWER_MAX = 20000;
const READ_ANSWER_MAX = 4000;
const READ_TOTAL_MAX = 24000;
const LIMITS = { objetivos: 8, decisoes: 40, regras: 15, pendencias: 15 };
const CACHE = new Map();

function safeId(id) {
  return String(id || '').replace(/[^\w.-]/g, '').slice(0, 80);
}

function clip(s, n) {
  const t = String(s || '');
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

class Ledger {
  constructor(dir, id) {
    this.dir = dir;
    this.id = safeId(id);
    if (!this.id) throw new Error('Livro sem id de conversa');
    this.file = path.join(dir, `${this.id}.jsonl`);
    this.summariesFile = path.join(dir, `${this.id}.resumos.json`);
    this.stateFile = path.join(dir, `${this.id}.estado.json`);
  }

  // lista das entradas; reaproveita a leitura anterior enquanto os arquivos não mudam (o Livro é
  // consultado várias vezes por pedido e cresce sem parar)
  sig() {
    let st;
    try {
      st = fs.statSync(this.file);
    } catch {
      return null;
    }
    let sumSig = '';
    try {
      const s2 = fs.statSync(this.summariesFile);
      sumSig = `${s2.size}:${s2.mtimeMs}`;
    } catch {}
    return `${st.size}:${st.mtimeMs}|${sumSig}`;
  }

  entries() {
    const sig = this.sig();
    if (!sig) return [];
    const hit = CACHE.get(this.file);
    if (hit && hit.sig === sig) return hit.list;
    let raw = '';
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    const sums = readJson(this.summariesFile, {});
    const out = [];
    raw.split('\n').forEach((line) => {
      if (!line.trim()) return;
      try {
        const e = JSON.parse(line);
        if (e && Number.isInteger(e.n)) out.push({ ...e, resumo: sums[e.n] || e.resumo || '', palavras: sums[`k${e.n}`] || '' });
      } catch {}
    });
    CACHE.set(this.file, { sig, list: out });
    if (CACHE.size > 20) CACHE.delete(CACHE.keys().next().value);
    return out;
  }

  // só as decisões em vigor para um arquivo (sem ler as entradas: usado pelo guarda a cada edição)
  decisionsFor(file) {
    const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
    const want = norm(file);
    const base = want.split('/').pop();
    const hit = (p) => {
      const x = norm(p);
      return x === want || x.endsWith('/' + want) || want.endsWith('/' + x) || x.split('/').pop() === base;
    };
    return this.state().decisoes.filter((d) => !d.substituida && ((d.arquivos || []).some(hit) || norm(d.texto).includes(base)));
  }

  count() {
    return this.entries().length;
  }

  append(e) {
    fs.mkdirSync(this.dir, { recursive: true });
    const list = this.entries();
    const n = list.length ? list[list.length - 1].n + 1 : 1;
    const entry = {
      n,
      at: Date.now(),
      user: clip(e.user, 8000),
      answer: clip(e.answer, ANSWER_MAX),
      // resumo provisório até a IA barata escrever o dela
      resumo: clip(String(e.answer || '').replace(/\s+/g, ' ').trim(), 240),
      files: [...new Set((e.files || []).map(String))].slice(0, 60),
      commands: (e.commands || []).map((c) => clip(c, 200)).slice(0, 30),
      engine: e.engine ? String(e.engine) : '',
    };
    // queda no meio da gravação anterior deixa a última linha sem fim: a nova sempre começa numa
    // linha própria (linhas vazias são ignoradas na leitura). Conferir o último byte exigiria abrir o
    // arquivo para leitura, e no Windows o antivírus examina o arquivo inteiro a cada abertura.
    fs.appendFileSync(this.file, '\n' + JSON.stringify(entry) + '\n');
    // a leitura em cache continua valendo: só ganha a entrada nova (sem reler o Livro inteiro)
    const hit = CACHE.get(this.file);
    if (hit && hit.list === list) {
      list.push({ ...entry });
      hit.sig = this.sig();
    }
    return entry;
  }

  // resumo da IA barata e, opcional, palavras-chave (sinônimos e termos com que alguém procuraria
  // esta entrada depois: a busca é por palavras e não acharia um pedido feito com outras)
  setSummary(n, resumo, palavras) {
    this.setSummaries([{ n, resumo, palavras }]);
  }

  setSummaries(items) {
    const list = this.entries();
    const sums = readJson(this.summariesFile, {});
    const done = [];
    for (const it of items || []) {
      const n = Number(it && it.n);
      if (!Number.isInteger(n) || n < 1) continue;
      if (it.resumo) sums[n] = clip(String(it.resumo).trim(), 400);
      const kw = Array.isArray(it.palavras) ? it.palavras.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8).join(', ') : String(it.palavras || '').trim();
      if (kw) sums[`k${n}`] = clip(kw, 200);
      done.push(n);
    }
    if (!done.length) return;
    fs.mkdirSync(this.dir, { recursive: true });
    writeAtomic(this.summariesFile, JSON.stringify(sums));
    const hit = CACHE.get(this.file);
    if (hit && hit.list === list) {
      for (const n of done) {
        const e = list.find((x) => x.n === n);
        if (e) {
          e.resumo = sums[n] || e.resumo;
          e.palavras = sums[`k${n}`] || '';
        }
      }
      hit.sig = this.sig();
    }
  }

  // apagar a conversa apaga o Livro dela
  remove() {
    CACHE.delete(this.file);
    for (const f of [this.file, this.summariesFile, this.stateFile]) {
      try {
        fs.rmSync(f, { force: true });
      } catch {}
    }
  }

  state() {
    const s = readJson(this.stateFile, null) || {};
    return {
      objetivos: Array.isArray(s.objetivos) ? s.objetivos : [],
      decisoes: Array.isArray(s.decisoes) ? s.decisoes : [],
      regras: Array.isArray(s.regras) ? s.regras : [],
      pendencias: Array.isArray(s.pendencias) ? s.pendencias : [],
      atualizado: s.atualizado || 0,
    };
  }

  // junta o que a IA barata devolveu ao Estado vivo: decisões novas ganham a entrada de origem;
  // as que ela disse que mudaram ficam marcadas como substituídas (não somem: guardam o histórico)
  mergeState(upd, n) {
    const cur = this.state();
    const list = (v) => (Array.isArray(v) ? v.map((x) => clip(String(x || '').trim(), 300)).filter(Boolean) : null);
    const objetivos = list(upd && upd.objetivos);
    const regras = list(upd && upd.regras);
    const pendencias = list(upd && upd.pendencias);
    const decisoes = [...cur.decisoes];
    const subst = list(upd && upd.decisoes_substituidas) || [];
    subst.forEach((t) => {
      const key = t.toLowerCase();
      decisoes.forEach((d) => {
        if (!d.substituida && String(d.texto).toLowerCase().includes(key.slice(0, 60))) d.substituida = n;
      });
    });
    (Array.isArray(upd && upd.decisoes_novas) ? upd.decisoes_novas : []).forEach((d) => {
      const texto = clip(String(typeof d === 'string' ? d : (d && d.texto) || '').trim(), 300);
      if (!texto || decisoes.some((x) => !x.substituida && x.texto === texto)) return;
      const arquivos = Array.isArray(d && d.arquivos) ? d.arquivos.map(String).slice(0, 10) : [];
      // em lote, a IA diz de qual entrada veio cada decisão; sem isso, vale a última do lote
      const de = Number(d && d.entrada);
      decisoes.push({ texto, arquivos, entrada: Number.isInteger(de) && de >= 1 && de <= n ? de : n });
    });
    const active = decisoes.filter((d) => !d.substituida);
    const old = decisoes.filter((d) => d.substituida).slice(-20);
    const next = {
      objetivos: (objetivos || cur.objetivos).slice(0, LIMITS.objetivos),
      decisoes: [...old, ...active.slice(-LIMITS.decisoes)],
      regras: (regras || cur.regras).slice(0, LIMITS.regras),
      pendencias: (pendencias || cur.pendencias).slice(0, LIMITS.pendencias),
      atualizado: Date.now(),
    };
    fs.mkdirSync(this.dir, { recursive: true });
    writeAtomic(this.stateFile, JSON.stringify(next, null, 2));
    return next;
  }

  // texto do Estado vivo para a IA ler (só o que vale agora)
  stateText() {
    const s = this.state();
    const parts = [];
    if (s.objetivos.length) parts.push(`Objetivos:\n${s.objetivos.map((x) => `- ${x}`).join('\n')}`);
    const dec = s.decisoes.filter((d) => !d.substituida);
    if (dec.length) parts.push(`Decisões em vigor:\n${dec.map((d) => `- ${d.texto}${d.arquivos && d.arquivos.length ? ` [${d.arquivos.join(', ')}]` : ''} (entrada ${d.entrada})`).join('\n')}`);
    if (s.regras.length) parts.push(`Regras do projeto:\n${s.regras.map((x) => `- ${x}`).join('\n')}`);
    if (s.pendencias.length) parts.push(`Pendências:\n${s.pendencias.map((x) => `- ${x}`).join('\n')}`);
    return parts.join('\n\n');
  }

  // busca por relevância (BM25) com um empurrão para o que é mais recente
  search(query, k = 5) {
    const list = this.entries();
    if (!list.length) return [];
    const { tokens, bm25 } = loadSearch();
    const q = tokens(query);
    // o pedido do usuário pesa dobrado e a resposta entra só no começo: no benchmark com uma
    // conversa real, a resposta longa diluía as palavras do pedido
    const docs = list.map((e) => tokens(`${e.user} ${e.user} ${e.resumo} ${e.palavras || ''} ${e.palavras || ''} ${String(e.answer || '').slice(0, 1200)} ${(e.files || []).join(' ')}`));
    const scores = bm25(docs, q);
    const last = list.length;
    return list
      .map((e, i) => ({ e, s: scores[i] * (1 + 0.15 * (e.n / last)) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, Math.max(1, Math.min(20, k)))
      .map(({ e, s }) => ({ n: e.n, at: e.at, pedido: clip(e.user, 300), resumo: e.resumo, arquivos: e.files, relevancia: Math.round(s * 100) / 100 }));
  }

  read(from, to) {
    const list = this.entries();
    const a = Math.max(1, Math.floor(Number(from) || 1));
    const b = Math.min(list.length, Math.floor(Number(to) || a));
    const out = [];
    let total = 0;
    for (const e of list) {
      if (e.n < a || e.n > b) continue;
      const item = { n: e.n, at: e.at, pedido: e.user, resposta: clip(e.answer, READ_ANSWER_MAX), arquivos: e.files, comandos: e.commands };
      total += JSON.stringify(item).length;
      if (total > READ_TOTAL_MAX && out.length) break;
      out.push(item);
    }
    return out;
  }

  // tudo o que a conversa fez e decidiu sobre um arquivo
  byFile(file) {
    const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
    const want = norm(file);
    const base = want.split('/').pop();
    const hit = (p) => {
      const x = norm(p);
      return x === want || x.endsWith('/' + want) || want.endsWith('/' + x) || x.split('/').pop() === base;
    };
    const entradas = this.entries()
      .filter((e) => (e.files || []).some(hit) || norm(e.user).includes(base) || norm(e.resumo).includes(base))
      .map((e) => ({ n: e.n, at: e.at, pedido: clip(e.user, 300), resumo: e.resumo }));
    const decisoes = this.state().decisoes.filter((d) => !d.substituida && ((d.arquivos || []).some(hit) || norm(d.texto).includes(base)));
    return { entradas, decisoes };
  }
}

// Pacote de reidratação: o que uma sessão nova da IA recebe no lugar do histórico inteiro quando
// o Apotheosys renova a sessão (sessão rotativa). Estado vivo + resumos recentes + entradas antigas
// ligadas ao pedido atual (busca no Livro) + a última troca completa. O resto fica a uma chamada
// de conversa_buscar/conversa_ler.
function rehydrationPack(led, query) {
  const list = led.entries();
  if (!list.length) return '';
  const one = (s, n) => clip(String(s || '').replace(/\s+/g, ' ').trim(), n);
  const parts = [];
  const st = led.stateText();
  if (st) parts.push(`Estado vivo da conversa:\n${st}`);
  const recent = list.slice(-6);
  parts.push(`Últimos pedidos (resumo):\n${recent.map((e) => `- #${e.n} ${one(e.user, 160)} → ${one(e.resumo, 240)}`).join('\n')}`);
  const seen = new Set(recent.map((e) => e.n));
  const hits = query ? led.search(query, 8).filter((h) => !seen.has(h.n)).slice(0, 3) : [];
  if (hits.length) parts.push(`Entradas antigas que parecem ligadas ao pedido atual (abra com conversa_ler se precisar):\n${hits.map((h) => `- #${h.n} ${one(h.pedido, 160)} → ${one(h.resumo, 240)}`).join('\n')}`);
  const last = list[list.length - 1];
  parts.push(`Última troca completa (#${last.n}):\nUsuário: ${clip(last.user, 3000)}\nVocê: ${clip(last.answer, 5000)}`);
  return parts.join('\n\n');
}

// prompt para a IA barata: resumo e palavras-chave de cada entrada e o Estado vivo atualizado.
// Recebe uma entrada ou um lote (pedidos que chegaram enquanto a atualização anterior rodava):
// uma chamada só para todos, em vez de uma fila de chamadas de ~1 min cada.
function ledgerUpdatePrompt(stateText, entries) {
  const list = (Array.isArray(entries) ? entries : [entries]).filter(Boolean);
  const per = list.length > 1 ? Math.max(800, Math.floor(6000 / list.length)) : 3000;
  const blocks = list
    .map((e) =>
      [
        `### Pedido do usuário (entrada ${e.n})`,
        clip(e.user, Math.min(2000, per)),
        '',
        'O que a IA respondeu e fez:',
        clip(e.answer, per),
        e.files && e.files.length ? `Arquivos alterados: ${e.files.slice(0, 20).join(', ')}` : '',
      ].join('\n')
    )
    .join('\n\n');
  const ns = list.map((e) => e.n);
  const ex = ns[0];
  return `Você mantém o "Estado vivo" de uma conversa entre um usuário e uma IA que trabalha num projeto de software.
Português do Brasil, direto, sem travessão.

Estado vivo atual:
${stateText || '(vazio)'}

${list.length > 1 ? `Pedidos novos desde a última atualização (entradas ${ns.join(', ')}):` : 'Pedido novo:'}

${blocks}

Responda SOMENTE com JSON:
{"resumos": {"${ex}": "o que foi pedido e feito nesta entrada, em 1 a 3 linhas"},
 "palavras": {"${ex}": ["3 a 6 termos e sinônimos com que alguém procuraria esta entrada depois, inclusive com outras palavras (ex.: atualizar, instalar versão nova, update)"]},
 "objetivos": ["objetivos em andamento da conversa (lista completa e atual, no máximo 8)"],
 "decisoes_novas": [{"texto": "decisão nova e durável (regra de produto, escolha técnica, preferência)", "arquivos": ["arquivos a que ela se aplica, se houver"], "entrada": ${ex}}],
 "decisoes_substituidas": ["trecho do texto de uma decisão em vigor que estes pedidos mudaram ou anularam"],
 "regras": ["regras do projeto que valem sempre (lista completa e atual, no máximo 15)"],
 "pendencias": ["o que ficou para fazer (lista completa e atual, no máximo 15)"]}
Em "resumos" e "palavras", uma chave para cada entrada: ${ns.join(', ')}. Deixe listas vazias quando não houver nada. Não invente decisões: só o que o usuário pediu ou aceitou.`;
}

// aplica a resposta da IA barata a um lote de entradas (aceita também o formato antigo, "resumo")
function applyLedgerUpdate(led, j, entries) {
  if (!j || typeof j !== 'object') return false;
  const list = (Array.isArray(entries) ? entries : [entries]).filter(Boolean);
  if (!list.length) return false;
  const last = list[list.length - 1].n;
  const resumos = j.resumos && typeof j.resumos === 'object' ? j.resumos : {};
  const palavras = j.palavras && typeof j.palavras === 'object' && !Array.isArray(j.palavras) ? j.palavras : {};
  const items = list.map((e) => ({
    n: e.n,
    resumo: resumos[e.n] || resumos[String(e.n)] || (list.length === 1 ? j.resumo : '') || '',
    palavras: palavras[e.n] || palavras[String(e.n)] || (list.length === 1 && Array.isArray(j.palavras) ? j.palavras : ''),
  }));
  led.setSummaries(items);
  led.mergeState(j, last);
  return true;
}

module.exports = { Ledger, ledgerUpdatePrompt, applyLedgerUpdate, rehydrationPack, safeId };
