'use strict';
const { spawnSafe, guardStreams, killTree } = require('../lib/proc');

const MAX_BUF = 16 * 1024 * 1024;

class AcpConnection {
  constructor(opts) {
    this.opts = opts;
    this.label = opts.label || 'acp';
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.exited = false;

    this.proc = guardStreams(spawnSafe(opts.command, opts.args, { cwd: opts.cwd, group: true, env: opts.env || undefined }));
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => this._onData(d));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => opts.log(d));
    this.proc.on('error', (e) => this._onExit(e.code === 'ENOENT' ? `não achei "${opts.command}"` : e.message));
    this.proc.on('close', (code, signal) => this._onExit(signal ? `sinal ${signal}` : `código ${code}`));
  }

  _onExit(info) {
    if (this.exited) return;
    this.exited = true;
    const err = new Error(`O ${this.label} encerrou (${info})`);
    this.pending.forEach((p) => {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    });
    this.pending.clear();
    this.opts.onExit(info);
  }

  _onData(chunk) {
    this.buf += chunk;
    if (this.buf.length > MAX_BUF && this.buf.indexOf('\n') < 0) {
      this.opts.log('[acp] linha excedeu 16MB; descartando buffer\n');
      this.buf = '';
      return;
    }
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.opts.log(line + '\n');
        continue;
      }
      if (!msg || typeof msg !== 'object') continue;
      try {
        this._dispatch(msg);
      } catch (e) {
        this.opts.log(`[acp] erro tratando mensagem: ${e && e.message ? e.message : e}\n`);
      }
    }
    if (this.buf.length > MAX_BUF) {
      this.opts.log('[acp] buffer excedeu 16MB; descartando resto\n');
      this.buf = '';
    }
  }

  _dispatch(msg) {
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      Promise.resolve()
        .then(() => this.opts.onRequest(msg.method, msg.params))
        .then(
          (result) => this._write({ jsonrpc: '2.0', id: msg.id, result: result === undefined ? null : result }),
          (err) => this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String((err && err.message) || err) } })
        );
    } else if (msg.method) {
      this.opts.onNotification(msg.method, msg.params || {});
    } else if (this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        const e = new Error(msg.error.message || `Erro do ${this.label}`);
        e.code = msg.error.code;
        e.data = msg.error.data;
        p.reject(e);
      } else {
        p.resolve(msg.result);
      }
    }
  }

  request(method, params, timeoutMs) {
    if (this.exited) return Promise.reject(new Error(`O ${this.label} não está rodando`));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const entry = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) reject(new Error(`Tempo esgotado em ${method} (${timeoutMs}ms)`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this._write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this._write({ jsonrpc: '2.0', method, params });
  }

  _write(obj) {
    if (!this.exited && this.proc && this.proc.stdin && this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  dispose() {
    this._onExit('fechado');
    killTree(this.proc);
  }
}

module.exports = { AcpConnection };
