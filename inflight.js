'use strict';
// Turno em andamento gravado em disco (síncrono, sobrevive a a IDE fechar ou travar): se a janela
// cai no meio de uma tarefa, a próxima ativação oferece continuar de onde parou.
const fs = require('fs');
const path = require('path');

const FILE = 'inflight.json';
const MAX_AGE_MS = 24 * 3600 * 1000;
const FILES_THROTTLE_MS = 3000;
const MAX_FILES = 40;
const MAX_STEPS = 40;
const MAX_AGENTS = 20;
const MAX_AGENT_STEPS = 12;
const clip = (x, n) => {
  const t = String(x || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
};

// outra janela da IDE ainda rodando esse turno não conta como interrompida
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

class InflightStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, FILE);
    this.lastFilesWrite = new Map();
  }

  read() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
    } catch {
      return {};
    }
  }

  write(all) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(all));
      fs.renameSync(tmp, this.file);
    } catch {}
  }

  start(sessionId, info) {
    if (!sessionId) return;
    if (this.diaries) this.diaries.delete(sessionId);
    const all = this.read();
    all[sessionId] = { sessionId, text: String((info && info.text) || '').slice(0, 4000), cwd: (info && info.cwd) || '', engine: (info && info.engine) || '', files: [], steps: [], agents: {}, cpId: '', startedAt: Date.now(), pid: process.pid };
    this.write(all);
  }

  // chamado a cada edição; grava no máximo a cada FILES_THROTTLE_MS (force no fim da lista)
  files(sessionId, files, force) {
    if (!sessionId) return;
    const now = Date.now();
    if (!force && now - (this.lastFilesWrite.get(sessionId) || 0) < FILES_THROTTLE_MS) return;
    const all = this.read();
    if (!all[sessionId]) return;
    this.lastFilesWrite.set(sessionId, now);
    all[sessionId].files = [...new Set(files || [])].slice(0, MAX_FILES);
    this.write(all);
  }

  // Diário do turno: passos do orquestrador e o andamento de cada agente. Fica em memória e vai
  // para o disco no máximo a cada FILES_THROTTLE_MS (force quando um agente termina), para que,
  // se a IDE cair, a retomada saiba o que já foi feito em vez de recomeçar do zero.
  diary(sessionId) {
    if (!this.diaries) this.diaries = new Map();
    if (!this.diaries.has(sessionId)) this.diaries.set(sessionId, { steps: [], agents: {}, cpId: '' });
    return this.diaries.get(sessionId);
  }

  setCheckpoint(sessionId, cpId) {
    if (!sessionId) return;
    this.diary(sessionId).cpId = cpId || '';
    this.flushDiary(sessionId, true);
  }

  step(sessionId, text) {
    if (!sessionId || !text) return;
    const d = this.diary(sessionId);
    const t = clip(text, 160);
    if (d.steps[d.steps.length - 1] === t) return;
    d.steps.push(t);
    if (d.steps.length > MAX_STEPS) d.steps.splice(0, d.steps.length - MAX_STEPS);
    this.flushDiary(sessionId);
  }

  // a: { id, role, task, engine, status, activity, result, files }
  agent(sessionId, a) {
    if (!sessionId || !a || !a.id) return;
    const d = this.diary(sessionId);
    const prev = d.agents[a.id] || { id: a.id, steps: [], files: [], startedAt: Date.now() };
    const cur = { ...prev, role: clip(a.role || prev.role, 60), task: clip(a.task || prev.task, 300), engine: a.engine || prev.engine || '', status: a.status || prev.status || 'running' };
    if (a.activity) {
      const t = clip(a.activity, 160);
      if (cur.steps[cur.steps.length - 1] !== t) cur.steps = [...cur.steps, t].slice(-MAX_AGENT_STEPS);
    }
    if (a.files && a.files.length) cur.files = [...new Set([...cur.files, ...a.files])].slice(0, 30);
    if (a.result) cur.result = clip(a.result, 1500);
    const ended = cur.status !== 'running' && prev.status === 'running';
    d.agents[a.id] = cur;
    const ids = Object.keys(d.agents);
    if (ids.length > MAX_AGENTS) ids.slice(0, ids.length - MAX_AGENTS).forEach((k) => delete d.agents[k]);
    this.flushDiary(sessionId, ended || !prev.task);
  }

  flushDiary(sessionId, force) {
    const now = Date.now();
    const key = `d:${sessionId}`;
    if (!force && now - (this.lastFilesWrite.get(key) || 0) < FILES_THROTTLE_MS) {
      if (!this.diaryTimers) this.diaryTimers = new Map();
      if (!this.diaryTimers.has(key)) {
        const t = setTimeout(() => {
          this.diaryTimers.delete(key);
          this.flushDiary(sessionId, true);
        }, FILES_THROTTLE_MS);
        if (t.unref) t.unref();
        this.diaryTimers.set(key, t);
      }
      return;
    }
    const all = this.read();
    if (!all[sessionId]) return;
    this.lastFilesWrite.set(key, now);
    const d = this.diary(sessionId);
    Object.assign(all[sessionId], { steps: d.steps, agents: d.agents, cpId: d.cpId });
    this.write(all);
  }

  clear(sessionId) {
    if (!sessionId) return;
    this.lastFilesWrite.delete(sessionId);
    this.lastFilesWrite.delete(`d:${sessionId}`);
    if (this.diaries) this.diaries.delete(sessionId);
    if (this.diaryTimers && this.diaryTimers.has(`d:${sessionId}`)) {
      clearTimeout(this.diaryTimers.get(`d:${sessionId}`));
      this.diaryTimers.delete(`d:${sessionId}`);
    }
    const all = this.read();
    if (!all[sessionId]) return;
    delete all[sessionId];
    this.write(all);
  }

  // turnos interrompidos deste projeto, do mais recente para o mais antigo. Ignora os do próprio
  // processo (ainda rodando) e os muito antigos, que são descartados.
  interrupted(cwd, now) {
    const t = now || Date.now();
    const all = this.read();
    let changed = false;
    const out = [];
    for (const [id, e] of Object.entries(all)) {
      if (!e || typeof e !== 'object' || t - (e.startedAt || 0) > MAX_AGE_MS) {
        delete all[id];
        changed = true;
        continue;
      }
      if (e.pid === process.pid || alive(e.pid)) continue;
      if (cwd && e.cwd && path.resolve(e.cwd).toLowerCase() !== path.resolve(cwd).toLowerCase()) continue;
      out.push(e);
    }
    if (changed) this.write(all);
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }
}

function resumePrompt(e) {
  const L = [];
  L.push('A IDE fechou no meio do meu pedido anterior, antes de você terminar. Pedido original:', '', '"""', e.text, '"""', '');
  L.push((e.files || []).length ? `Arquivos que já tinham sido alterados: ${e.files.join(', ')}.` : 'Nenhum arquivo tinha sido alterado ainda.');
  if ((e.steps || []).length) {
    L.push('', 'Últimos passos que você deu (do diário do Apotheosys):');
    e.steps.slice(-15).forEach((x) => L.push(`- ${x}`));
  }
  const agents = Object.values(e.agents || {});
  const done = agents.filter((a) => a.status === 'done');
  const cut = agents.filter((a) => a.status !== 'done');
  if (done.length) {
    L.push('', 'Agentes que JÁ TERMINARAM (não refaça o trabalho deles):');
    done.forEach((a) => {
      L.push(`- ${a.role || 'agente'}: ${a.task}${a.files && a.files.length ? ` [arquivos: ${a.files.join(', ')}]` : ''}`);
      if (a.result) L.push(`  resultado: ${a.result}`);
    });
  }
  if (cut.length) {
    L.push('', 'Agentes que foram INTERROMPIDOS no meio (relance só o que falta, passando o que eles já tinham feito):');
    cut.forEach((a) => {
      L.push(`- ${a.role || 'agente'}: ${a.task}`);
      if (a.steps && a.steps.length) L.push(`  já tinha feito: ${a.steps.slice(-6).join(' → ')}`);
      if (a.files && a.files.length) L.push(`  arquivos que mexeu: ${a.files.join(', ')}`);
    });
  }
  L.push('', 'Confira só o estado atual dos arquivos alterados (não releia o projeto do zero) e continue de onde parou, sem refazer o que já está pronto. Se já estiver tudo feito, só me diga o que falta conferir.');
  return L.join('\n');
}

module.exports = { InflightStore, resumePrompt, MAX_AGE_MS };
