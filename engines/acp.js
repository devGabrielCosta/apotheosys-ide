'use strict';
const cp = require('child_process');
const path = require('path');

class AcpConnection {
  constructor(opts) {
    this.opts = opts;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.exited = false;

    const shell = !path.isAbsolute(opts.command);
    this.proc = cp.spawn(opts.command, opts.args, { cwd: opts.cwd, shell, windowsHide: true, env: process.env });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => this._onData(d));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => opts.log(d));
    this.proc.on('error', (e) => this._onExit(e.code === 'ENOENT' ? `não achei "${opts.command}"` : e.message));
    this.proc.on('exit', (code, signal) => this._onExit(signal ? `sinal ${signal}` : `código ${code}`));
  }

  _onExit(info) {
    if (this.exited) return;
    this.exited = true;
    const err = new Error(`O agy encerrou (${info})`);
    this.pending.forEach((p) => p.reject(err));
    this.pending.clear();
    this.opts.onExit(info);
  }

  _onData(chunk) {
    this.buf += chunk;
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
      this._dispatch(msg);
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
      if (msg.error) {
        const e = new Error(msg.error.message || 'Erro do agy');
        e.code = msg.error.code;
        e.data = msg.error.data;
        p.reject(e);
      } else {
        p.resolve(msg.result);
      }
    }
  }

  request(method, params) {
    if (this.exited) return Promise.reject(new Error('O agy não está rodando'));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this._write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this._write({ jsonrpc: '2.0', method, params });
  }

  _write(obj) {
    if (!this.exited && this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  dispose() {
    const pid = this.proc.pid;
    this._onExit('fechado');
    try {
      if (process.platform === 'win32' && pid) {
        cp.spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
      } else {
        this.proc.kill();
      }
    } catch {
    }
  }
}

module.exports = { AcpConnection };
