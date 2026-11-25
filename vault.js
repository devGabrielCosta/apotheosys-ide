'use strict';

const NAME_RE = /^[A-Z0-9_]{1,64}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MIN_VALUE_LENGTH = 4;
const MAX_VALUE_LENGTH = 16384;
const INDEX_KEY = 'apotheosys.vault.index';
const SECRET_PREFIX = 'apotheosys.vault.secret.';

function validateName(name) {
  const n = String(name == null ? '' : name).trim();
  if (!NAME_RE.test(n)) {
    throw new Error('Nome de segredo inválido. Use apenas letras maiúsculas, números e sublinhado (A-Z, 0-9, _), até 64 caracteres.');
  }
  return n;
}

function cleanDescription(description) {
  return String(description == null ? '' : description)
    .replace(/[\r\n\0]+/g, ' ')
    .trim()
    .slice(0, 200);
}

class Vault {
  constructor(context) {
    this.context = context;
    this.secrets = context.secrets;
    this.state = context.globalState;
  }

  readIndex() {
    const raw = this.state.get(INDEX_KEY);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  }

  async writeIndex(index) {
    await this.state.update(INDEX_KEY, index);
  }

  async list() {
    const index = this.readIndex();
    return Object.keys(index)
      .sort()
      .map((name) => ({
        name,
        description: String((index[name] && index[name].description) || ''),
        updatedAt: Number((index[name] && index[name].updatedAt) || 0),
      }));
  }

  async has(name) {
    const n = validateName(name);
    const value = await this.secrets.get(SECRET_PREFIX + n);
    return typeof value === 'string' && value.length > 0;
  }

  async set(name, value, description) {
    const n = validateName(name);
    const v = String(value == null ? '' : value);
    if (v.length < MIN_VALUE_LENGTH) throw new Error(`O valor do segredo precisa ter ao menos ${MIN_VALUE_LENGTH} caracteres.`);
    if (v.length > MAX_VALUE_LENGTH) throw new Error('O valor do segredo é grande demais.');
    await this.secrets.store(SECRET_PREFIX + n, v);
    const index = this.readIndex();
    const previous = index[n] || {};
    index[n] = {
      description: description === undefined ? String(previous.description || '') : cleanDescription(description),
      updatedAt: Date.now(),
    };
    await this.writeIndex(index);
    return { saved: true };
  }

  async requestFromUser(name, description) {
    const n = validateName(name);
    const vscode = require('vscode');
    const desc = cleanDescription(description);
    const entered = await vscode.window.showInputBox({
      title: `Apotheosys pede o segredo ${n}`,
      prompt: desc ? `${n}: ${desc}` : `Digite o valor de ${n}. A IA nunca verá este valor.`,
      placeHolder: 'Valor do segredo',
      password: true,
      ignoreFocusOut: true,
    });
    if (entered === undefined || entered === '') return { saved: false, cancelled: true };
    try {
      await this.set(n, entered, desc);
    } catch (err) {
      return { saved: false, error: err && err.message ? String(err.message) : 'Falha ao guardar o segredo.' };
    }
    return { saved: true };
  }

  async delete(name) {
    const n = validateName(name);
    await this.secrets.delete(SECRET_PREFIX + n);
    const index = this.readIndex();
    const existed = Object.prototype.hasOwnProperty.call(index, n);
    delete index[n];
    await this.writeIndex(index);
    return { deleted: existed };
  }

  async resolveEnv(mapping) {
    const out = {};
    const src = mapping && typeof mapping === 'object' ? mapping : {};
    for (const key of Object.keys(src)) {
      if (!ENV_RE.test(key)) throw new Error(`Nome de variável de ambiente inválido: ${key}`);
      const ref = String(src[key] == null ? '' : src[key]).replace(/^secret:/, '');
      const n = validateName(ref);
      const value = await this.secrets.get(SECRET_PREFIX + n);
      if (typeof value !== 'string' || !value) throw new Error(`Segredo "${n}" não existe no cofre. Peça ao usuário com vault_request.`);
      out[key] = value;
    }
    return out;
  }

  async allSecrets() {
    const out = [];
    for (const name of Object.keys(this.readIndex())) {
      const value = await this.secrets.get(SECRET_PREFIX + name);
      if (typeof value === 'string' && value) out.push({ name, value });
    }
    return out;
  }
}

module.exports = { Vault, validateName, NAME_RE, ENV_RE, MIN_VALUE_LENGTH };
