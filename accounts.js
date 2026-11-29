'use strict';
// Várias contas de Claude e de GPT dentro do Apotheosys.
//
// Cada conta extra é uma pasta própria em ~/.apotheosys/accounts/<provedor>/<id>, com o login dela:
// o Claude Code lê CLAUDE_CONFIG_DIR e o Codex lê CODEX_HOME. A "conta da máquina" é a que o CLI
// usa sem nada disso, e o Apotheosys nunca mexe nela.
//
// A lista de contas é uma só (vale para todas as janelas). A ordem de uso é de cada janela: a conta
// ativa é a primeira da fila daquela janela que não está sem cota. Duas janelas podem usar contas
// diferentes ao mesmo tempo.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// gemini: experimental. O agy guarda o login num lugar só da máquina; ANTIGRAVITY_CREDENTIAL_SCOPE
// separa por "escopo" (se a versão do agy respeitar). A IDE confere antes de logar.
const PROVIDERS = ['claude', 'gpt', 'gemini'];
const MACHINE = 'machine';
const ENV_VAR = { claude: 'CLAUDE_CONFIG_DIR', gpt: 'CODEX_HOME', gemini: 'ANTIGRAVITY_CREDENTIAL_SCOPE' };
const NAME = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini' };

function defaultHome() {
  return path.join(os.homedir(), '.apotheosys');
}

class AccountStore {
  constructor(home = defaultHome()) {
    this.home = home;
    this.file = path.join(home, 'accounts.json');
    this.root = path.join(home, 'accounts');
  }

  read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {};
    }
  }

  write(data) {
    fs.mkdirSync(this.home, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  entry(data, provider) {
    const p = (data[provider] = data[provider] || {});
    p.accounts = Array.isArray(p.accounts) ? p.accounts : [];
    p.machine = p.machine && typeof p.machine === 'object' ? p.machine : {};
    return p;
  }

  // a conta da máquina sempre existe, como primeira da lista
  list(provider) {
    if (!PROVIDERS.includes(provider)) return [];
    const p = this.entry(this.read(), provider);
    const machine = { id: MACHINE, label: p.machine.label || 'Conta da máquina', machine: true, ...pick(p.machine) };
    return [machine, ...p.accounts.filter((a) => a && /^[\w-]{1,40}$/.test(a.id)).map((a) => ({ ...a, machine: false, dir: this.dirOf(provider, a.id) }))];
  }

  get(provider, id) {
    return this.list(provider).find((a) => a.id === id) || null;
  }

  dirOf(provider, id) {
    return path.join(this.root, provider, id);
  }

  add(provider, label) {
    if (!PROVIDERS.includes(provider)) throw new Error(`Provedor sem suporte a várias contas: ${provider}`);
    const data = this.read();
    const p = this.entry(data, provider);
    const id = `c${crypto.randomBytes(4).toString('hex')}`;
    const clean = String(label || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60) || `${NAME[provider]} ${p.accounts.length + 2}`;
    fs.mkdirSync(this.dirOf(provider, id), { recursive: true });
    p.accounts.push({ id, label: clean, createdAt: Date.now() });
    this.write(data);
    return this.get(provider, id);
  }

  update(provider, id, patch) {
    const data = this.read();
    const p = this.entry(data, provider);
    const target = id === MACHINE ? p.machine : p.accounts.find((a) => a.id === id);
    if (!target) return null;
    Object.assign(target, pick(patch), patch && patch.label ? { label: String(patch.label).trim().slice(0, 60) } : {});
    this.write(data);
    return this.get(provider, id);
  }

  // tira a conta da lista e apaga a pasta dela (o login daquela conta). A da máquina não sai.
  remove(provider, id) {
    if (id === MACHINE) return false;
    const data = this.read();
    const p = this.entry(data, provider);
    const before = p.accounts.length;
    p.accounts = p.accounts.filter((a) => a.id !== id);
    if (p.accounts.length === before) return false;
    this.write(data);
    const dir = this.dirOf(provider, id);
    // só apaga dentro da pasta de contas do Apotheosys
    if (path.resolve(dir).startsWith(path.resolve(this.root) + path.sep)) fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  markExhausted(provider, id, until) {
    return this.update(provider, id, { exhaustedUntil: Math.round(Number(until) || Date.now() / 1000 + 3600) });
  }

  clearExhausted(provider, id) {
    return this.update(provider, id, { exhaustedUntil: 0 });
  }

  isExhausted(provider, id, now = Date.now() / 1000) {
    const a = this.get(provider, id);
    return !!(a && Number(a.exhaustedUntil) > now);
  }

  // variáveis que fazem o CLI usar esta conta (vazio para a da máquina)
  env(provider, id) {
    if (!id || id === MACHINE || !ENV_VAR[provider]) return {};
    // o agy recebe um nome de escopo, não uma pasta
    if (provider === 'gemini') return { [ENV_VAR.gemini]: `apotheosys-${id}` };
    return { [ENV_VAR[provider]]: this.dirOf(provider, id) };
  }
}

function pick(o) {
  const out = {};
  if (!o || typeof o !== 'object') return out;
  ['email', 'plan', 'exhaustedUntil', 'checkedAt'].forEach((k) => {
    if (o[k] !== undefined) out[k] = o[k];
  });
  return out;
}

// fila da janela: a ordem salva, sem contas que sumiram, com as novas no fim
function orderQueue(accounts, saved) {
  const ids = accounts.map((a) => a.id);
  const kept = (Array.isArray(saved) ? saved : []).filter((id, i, arr) => ids.includes(id) && arr.indexOf(id) === i);
  return [...kept, ...ids.filter((id) => !kept.includes(id))];
}

// a conta da vez: a primeira da fila que não está sem cota (ou a primeira, se todas estiverem)
function activeAccount(queue, isExhausted) {
  return queue.find((id) => !isExhausted(id)) || null;
}

function moveInQueue(queue, id, delta) {
  const q = [...queue];
  const i = q.indexOf(id);
  const j = Math.max(0, Math.min(q.length - 1, i + delta));
  if (i < 0 || i === j) return q;
  q.splice(i, 1);
  q.splice(j, 0, id);
  return q;
}

module.exports = { AccountStore, PROVIDERS, MACHINE, ENV_VAR, orderQueue, activeAccount, moveInQueue };
