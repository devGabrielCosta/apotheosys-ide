import http from "node:http";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export class WsClient extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.chunks = head && head.length ? [Buffer.from(head)] : [];
    this.size = this.chunks.length ? this.chunks[0].length : 0;
    this.frags = [];
    this.closed = false;
    socket.setNoDelay(true);
    socket.on("data", (d) => {
      this.chunks.push(d);
      this.size += d.length;
      this.parse();
    });
    const end = () => {
      if (this.closed) return;
      this.closed = true;
      this.emit("close");
    };
    socket.on("close", end);
    socket.on("end", end);
    socket.on("error", end);
    if (this.size) setImmediate(() => this.parse());
  }

  buffer() {
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks)];
    return this.chunks[0] || Buffer.alloc(0);
  }

  parse() {
    for (;;) {
      if (this.size < 2) return;
      const buf = this.buffer();
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) return;
        mask = buf.subarray(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len));
      const rest = buf.subarray(off + len);
      this.chunks = rest.length ? [rest] : [];
      this.size = rest.length;
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      if (op === 0x8) {
        this.close();
        return;
      }
      if (op === 0x9) {
        this.sendFrame(0xa, payload);
        continue;
      }
      if (op === 0xa) continue;
      this.frags.push(payload);
      if (fin) {
        const msg = Buffer.concat(this.frags).toString("utf8");
        this.frags = [];
        this.emit("message", msg);
      }
    }
  }

  sendFrame(op, payload) {
    if (this.closed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | op;
    const mask = crypto.randomBytes(4);
    const data = Buffer.alloc(len);
    for (let i = 0; i < len; i++) data[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, data]));
  }

  send(textMsg) {
    this.sendFrame(0x1, Buffer.from(String(textMsg), "utf8"));
  }

  close() {
    if (this.closed) return;
    try {
      this.sendFrame(0x8, Buffer.alloc(0));
    } catch {}
    this.closed = true;
    try {
      this.socket.end();
    } catch {}
    this.emit("close");
  }
}

export function wsConnect(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      host: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key },
    });
    const timer = setTimeout(() => req.destroy(new Error("Tempo esgotado ao conectar no navegador.")), timeoutMs);
    req.on("upgrade", (res, socket, head) => {
      clearTimeout(timer);
      const expected = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
      if (res.headers["sec-websocket-accept"] !== expected) {
        socket.destroy();
        return reject(new Error("Handshake WebSocket inválido."));
      }
      resolve(new WsClient(socket, head));
    });
    req.on("response", (res) => {
      clearTimeout(timer);
      res.resume();
      reject(new Error(`O navegador recusou a conexão (HTTP ${res.statusCode}).`));
    });
    req.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end();
  });
}

export class Cdp extends EventEmitter {
  constructor(ws) {
    super();
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || "Erro do navegador."));
        else p.resolve(msg.result || {});
      } else if (msg.method) this.emit("event", msg);
    });
    ws.on("close", () => {
      this.closed = true;
      this.pending.forEach((p) => {
        clearTimeout(p.timer);
        p.reject(new Error("A conexão com o navegador foi fechada."));
      });
      this.pending.clear();
      this.emit("close");
    });
  }

  send(method, params = {}, sessionId, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error("A conexão com o navegador foi fechada."));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`O navegador não respondeu a ${method} a tempo.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      this.ws.send(JSON.stringify(msg));
    });
  }

  close() {
    this.ws.close();
  }
}

export function findChrome(env = process.env, platform = process.platform) {
  if (env.APO_CHROME_PATH && existsSync(env.APO_CHROME_PATH)) return env.APO_CHROME_PATH;
  const list = [];
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean);
    roots.forEach((r) => list.push(join(r, "Google", "Chrome", "Application", "chrome.exe")));
    roots.forEach((r) => list.push(join(r, "Chromium", "Application", "chrome.exe")));
    roots.forEach((r) => list.push(join(r, "Microsoft", "Edge", "Application", "msedge.exe")));
    roots.forEach((r) => list.push(join(r, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")));
  } else if (platform === "darwin") {
    list.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
    );
  } else {
    list.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium", "/usr/bin/microsoft-edge", "/usr/bin/brave-browser");
  }
  return list.find((p) => existsSync(p)) || null;
}

export function userDataDir(exe, env = process.env, platform = process.platform) {
  if (env.APO_CHROME_USER_DATA) return env.APO_CHROME_USER_DATA;
  const name = String(exe || "").toLowerCase();
  const kind = /msedge|edge/.test(name) ? "edge" : /brave/.test(name) ? "brave" : /chromium/.test(name) ? "chromium" : "chrome";
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    return { chrome: join(base, "Google", "Chrome", "User Data"), edge: join(base, "Microsoft", "Edge", "User Data"), brave: join(base, "BraveSoftware", "Brave-Browser", "User Data"), chromium: join(base, "Chromium", "User Data") }[kind];
  }
  if (platform === "darwin") {
    const base = join(homedir(), "Library", "Application Support");
    return { chrome: join(base, "Google", "Chrome"), edge: join(base, "Microsoft Edge"), brave: join(base, "BraveSoftware", "Brave-Browser"), chromium: join(base, "Chromium") }[kind];
  }
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return { chrome: join(base, "google-chrome"), edge: join(base, "microsoft-edge"), brave: join(base, "BraveSoftware", "Brave-Browser"), chromium: join(base, "chromium") }[kind];
}

export function readActivePort(dir) {
  try {
    const [port, wsPath] = readFileSync(join(dir, "DevToolsActivePort"), "utf8").split(/\r?\n/);
    if (!/^\d+$/.test(String(port).trim())) return null;
    return { port: Number(port), path: String(wsPath || "/devtools/browser").trim() };
  } catch {
    return null;
  }
}

export const KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
};

export function snapshotScript(maxChars) {
  return `(() => {
  const max = ${Math.max(500, Math.min(60000, Number(maxChars) || 12000))};
  const vis = (el) => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; };
  document.querySelectorAll('[data-apo-ref]').forEach((e) => e.removeAttribute('data-apo-ref'));
  const sel = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=textbox],[role=combobox],[role=searchbox],[contenteditable=""],[contenteditable=true],[onclick]';
  const items = [];
  let n = 0;
  for (const el of document.querySelectorAll(sel)) {
    if (!vis(el)) continue;
    n++;
    if (n > 300) break;
    el.setAttribute('data-apo-ref', String(n));
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? 'input:' + (el.type || 'text') : tag);
    const label = String(el.getAttribute('aria-label') || el.innerText || (el.type !== 'password' ? el.value : '') || el.placeholder || el.title || el.alt || el.name || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    const extra = [];
    const href = tag === 'a' ? el.getAttribute('href') : null;
    if (href) extra.push(href.slice(0, 80));
    if (el.disabled) extra.push('desabilitado');
    if (el.checked) extra.push('marcado');
    if ((tag === 'input' || tag === 'textarea') && el.value && el.type !== 'password') extra.push('valor="' + String(el.value).slice(0, 40) + '"');
    const r = el.getBoundingClientRect();
    const inView = r.bottom > 0 && r.top < innerHeight;
    items.push('[' + n + '] ' + role + (label ? ' "' + label + '"' : '') + (extra.length ? ' (' + extra.join(', ') + ')' : '') + (inView ? '' : ' [fora da tela]'));
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim();
  const doc = document.documentElement;
  return { title: document.title, url: location.href, scroll: Math.round(scrollY) + '/' + Math.max(0, Math.round(doc.scrollHeight - innerHeight)), elements: items, text: text.slice(0, max), textTruncated: text.length > max };
})()`;
}

export function locateScript({ ref, selector, text }) {
  return `(() => {
  const ref = ${JSON.stringify(ref == null ? null : String(ref))};
  const selector = ${JSON.stringify(selector || null)};
  const needle = ${JSON.stringify(text ? String(text).toLowerCase() : null)};
  let el = null;
  if (ref) el = document.querySelector('[data-apo-ref="' + ref.replace(/[^0-9]/g, '') + '"]');
  else if (selector) el = document.querySelector(selector);
  else if (needle) {
    const cands = [...document.querySelectorAll('a,button,input,select,textarea,summary,label,[role],[onclick],[contenteditable]')];
    el = cands.find((c) => String(c.innerText || c.value || c.getAttribute('aria-label') || '').trim().toLowerCase() === needle) || cands.find((c) => String(c.innerText || c.value || c.getAttribute('aria-label') || '').toLowerCase().includes(needle));
  }
  if (!el) return { ok: false };
  window.__apoLast = el;
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const label = String(el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 80);
  return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2, label, tag: el.tagName.toLowerCase() };
})()`;
}
