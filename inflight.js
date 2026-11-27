'use strict';
// Turno em andamento gravado em disco (síncrono, sobrevive a a IDE fechar ou travar): se a janela
// cai no meio de uma tarefa, a próxima ativação oferece continuar de onde parou.
const fs = require('fs');
const path = require('path');

const FILE = 'inflight.json';
const MAX_AGE_MS = 24 * 3600 * 1000;
const FILES_THROTTLE_MS = 3000;
const MAX_FILES = 40;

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
    const all = this.read();
    all[sessionId] = { sessionId, text: String((info && info.text) || '').slice(0, 4000), cwd: (info && info.cwd) || '', engine: (info && info.engine) || '', files: [], startedAt: Date.now(), pid: process.pid };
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

  clear(sessionId) {
    if (!sessionId) return;
    this.lastFilesWrite.delete(sessionId);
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
  const files = (e.files || []).length ? `\nArquivos que já tinham sido alterados: ${e.files.join(', ')}.` : '\nNenhum arquivo tinha sido alterado ainda.';
  return (
    'A IDE fechou no meio do meu pedido anterior, antes de você terminar. Pedido original:\n\n' +
    `"""\n${e.text}\n"""\n` +
    files +
    '\n\nConfira o estado atual desses arquivos e continue de onde parou, sem refazer o que já está pronto. Se já estiver tudo feito, só me diga o que falta conferir.'
  );
}

module.exports = { InflightStore, resumePrompt, MAX_AGE_MS };
