import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const require = createRequire(import.meta.url);
const proc = require("../../lib/proc.js");

const MAX_LINE = 4 * 1024 * 1024;
const MAX_TIMEOUT_S = 3600;

export { proc };

export const text = (t, isError) => ({ content: [{ type: "text", text: String(t) }], isError: !!isError });

// ---------- contexto da conversa para as consultas entre IAs (ask_*) ----------
// O chat grava em APO_CONTEXT_FILE a conversa recente com o usuário ({ id, entries: [{ role, text }] }).
// Quem consulta é o orquestrador: a IA consultada recebe essa conversa, e numa conversa reaproveitada
// só o que ela ainda não viu. Subagentes passam com_contexto: false e mandam só o que a tarefa precisa.
const CTX_MAX = 12000;
const CTX_ENTRY = 2000;
const ctxSeen = new Map();

const ctxKey = (e) => `${e.role}\u0000${e.text}`;

export const CONTEXT_PARAM = {
  com_contexto: {
    type: "boolean",
    description:
      "Padrão true: junta a conversa recente do usuário com o orquestrador (só o que esta IA ainda não viu), para ela entender o pedido sem você repetir tudo. Subagentes e tarefas isoladas: passe false e descreva só o que a tarefa precisa (objetivo, arquivos, critério de pronto).",
  },
};

export function conversationContext(convKey, { fresh, enabled } = {}) {
  const file = process.env.APO_CONTEXT_FILE;
  if (enabled === false || !file) return "";
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return "";
  }
  const entries = (Array.isArray(data && data.entries) ? data.entries : []).filter((e) => e && typeof e.text === "string" && e.text.trim());
  const id = String((data && data.id) || "");
  const prev = ctxSeen.get(convKey);
  const seen = !fresh && prev && prev.id === id ? prev.keys : new Set();
  const fresh_ = entries.filter((e) => !seen.has(ctxKey(e)));
  ctxSeen.set(convKey, { id, keys: new Set([...seen, ...entries.map(ctxKey)]) });
  if (!fresh_.length) return "";
  const lines = [];
  let size = 0;
  for (let i = fresh_.length - 1; i >= 0 && size < CTX_MAX; i--) {
    const e = fresh_[i];
    const t = e.text.trim();
    const who = e.current ? "Usuário (pedido atual)" : e.role === "user" ? "Usuário" : "Orquestrador";
    const line = `${who}: ${t.length > CTX_ENTRY ? t.slice(0, CTX_ENTRY) + "…" : t}`;
    size += line.length;
    lines.unshift(line);
  }
  const what = seen.size ? "o que mudou na conversa desde a sua última consulta" : "a conversa recente do usuário com o orquestrador";
  return `[Contexto (${what}). Serve para entender o pedido; não responda a isto diretamente:]\n${lines.join("\n")}\n[Fim do contexto]\n\n`;
}

export function clampTimeout(value, fallback) {
  const n = Number(value);
  const base = Number.isFinite(n) && n > 0 ? n : fallback;
  return Math.max(10, Math.min(MAX_TIMEOUT_S, Math.round(base)));
}

export function safeOption(value, name) {
  if (value === undefined || value === null || value === "") return undefined;
  const s = String(value).trim();
  if (!s) return undefined;
  if (s.startsWith("-") || /[\r\n\0]/.test(s) || s.length > 120) throw new Error(`Valor inválido para ${name}.`);
  return s;
}

function canonical(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function within(child, parent) {
  const a = canonical(child).toLowerCase();
  const b = canonical(parent).toLowerCase().replace(/[\\/]+$/, "");
  if (/^[a-z]:$/.test(b) || b === "") return a.startsWith(b);
  return a === b || a.startsWith(b + sep.toLowerCase()) || a.startsWith(b + "/");
}

export function validAddDirs() {
  return (process.env.APO_ADD_DIRS || "")
    .split("|")
    .map((d) => d.trim())
    .filter((d) => {
      if (!d || d.startsWith("-") || /[\r\n\0]/.test(d)) return false;
      try {
        return statSync(d).isDirectory();
      } catch {
        return false;
      }
    });
}

export function allowedRoots() {
  const roots = [process.env.APO_CWD || process.cwd(), ...validAddDirs()];
  const wtRoot = join(tmpdir(), "apotheosys-wt");
  try {
    if (existsSync(wtRoot) && statSync(wtRoot).isDirectory()) roots.push(wtRoot);
  } catch {}
  return roots;
}

export function resolveCwd(cwd) {
  const roots = allowedRoots();
  if (!cwd) return roots[0];
  const full = resolve(String(cwd));
  if (!existsSync(full)) throw new Error(`A pasta "${cwd}" não existe.`);
  try {
    if (!statSync(full).isDirectory()) throw new Error(`"${cwd}" não é uma pasta.`);
  } catch (e) {
    throw new Error(e.message);
  }
  if (!roots.some((r) => within(full, r))) throw new Error(`A pasta "${cwd}" está fora do projeto e das pastas liberadas pelo usuário.`);
  return full;
}

export function accessLevel() {
  const a = process.env.APO_ACCESS || "plan";
  return ["plan", "ask", "edits", "auto", "full"].includes(a) ? a : "plan";
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === "EPERM");
  }
}

export function readNativeBridgeFile() {
  const bridgeFile = join(homedir(), ".apotheosys-ide", "bridge.json");
  if (!existsSync(bridgeFile)) return null;
  try {
    const raw = readFileSync(bridgeFile, "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return null;
    if (!isPidAlive(data.pid)) return null;
    const url = data.url || (data.port ? `http://127.0.0.1:${data.port}` : null);
    const token = data.token ? String(data.token) : null;
    if (!url || !token) return null;
    return { url: String(url), token, kind: "native" };
  } catch {
    return null;
  }
}

function createRingBuffer(limit) {
  const half = Math.max(1, Math.floor(limit / 2));
  let head = "";
  let tail = "";
  let truncated = false;
  return {
    push(chunk) {
      if (!chunk) return;
      if (!truncated) {
        if (head.length + chunk.length <= limit) {
          head += chunk;
          return;
        }
        const combined = head + chunk;
        head = combined.slice(0, half);
        tail = combined.slice(-half);
        truncated = true;
        return;
      }
      tail += chunk;
      if (tail.length > half) tail = tail.slice(-half);
    },
    value() {
      return truncated ? `${head}\n...[saída truncada]...\n${tail}` : head;
    },
  };
}

export function runChild(command, args, { cwd, env, input, timeoutMs, ctx, maxBytes } = {}) {
  return new Promise((done) => {
    if (ctx && ctx.cancelled) return done({ code: -1, out: "", err: "", cancelled: true });
    const limit = maxBytes || 4 * 1024 * 1024;
    const outBuf = createRingBuffer(limit);
    const errBuf = createRingBuffer(limit);
    let finished = false;
    let child;
    let timer = null;
    const finish = (r) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (ctx) ctx.untrack(child);
      done({ out: outBuf.value(), err: errBuf.value(), ...r });
    };
    try {
      child = proc.guardStreams(proc.spawnSafe(command, args, { cwd, env, group: true }));
    } catch (e) {
      return done({ code: -1, out: "", err: e.message, spawnError: true });
    }
    if (ctx && ctx.cancelled) {
      proc.killTree(child);
      return done({ code: -1, out: "", err: "", cancelled: true });
    }
    if (ctx) ctx.track(child, () => finish({ code: -1, cancelled: true }));
    timer = setTimeout(() => {
      proc.killTree(child);
      finish({ code: -1, timedOut: true });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => outBuf.push(d));
    child.stderr.on("data", (d) => errBuf.push(d));
    child.on("error", (e) => finish({ code: -1, err: e.message, spawnError: true }));
    child.on("close", (code, signal) => finish({ code, signal }));
    if (input != null) child.stdin.end(String(input));
    else child.stdin.end();
  });
}

export function sanitizeSchema(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return { type: "string" };
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "additionalProperties" || k === "$schema") continue;
    out[k] = v;
  }
  if (Array.isArray(out.type)) {
    out.type = out.type.find((t) => typeof t === "string" && t !== "null") || "string";
  }
  if (typeof out.type !== "string" || !out.type) {
    if (out.properties && typeof out.properties === "object") out.type = "object";
    else if (out.items !== undefined) out.type = "array";
    else out.type = "string";
  }
  if (out.type === "array") {
    out.items = out.items && typeof out.items === "object" && !Array.isArray(out.items) ? sanitizeSchema(out.items) : { type: "string" };
  }
  if (out.type === "object" && out.properties && typeof out.properties === "object") {
    const props = {};
    for (const [pk, pv] of Object.entries(out.properties)) {
      props[pk] = sanitizeSchema(pv);
    }
    out.properties = props;
  }
  return out;
}

export function serve({ name, version, tools, call, maxConcurrent }) {
  const send = (msg) => {
    try {
      process.stdout.write(JSON.stringify(msg) + "\n");
    } catch {}
  };
  const running = new Map();
  const children = new Set();
  const limit = Math.max(1, maxConcurrent || 3);
  let active = 0;
  const queue = [];
  let closing = false;

  const acquire = () =>
    new Promise((ok) => {
      if (active < limit) {
        active++;
        ok();
      } else queue.push(ok);
    });
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };

  const killAll = () => {
    const list = [...children];
    children.clear();
    list.forEach((c) => proc.killTree(c));
  };

  const shutdown = () => {
    if (closing) return;
    closing = true;
    killAll();
    running.forEach((r) => r.cancel());
    killAll();
    setTimeout(() => {
      killAll();
      process.exit(0);
    }, 300).unref();
  };

  const listTools = () =>
    (typeof tools === "function" ? tools() : tools).map((t) => ({
      ...t,
      inputSchema: sanitizeSchema(t.inputSchema || { type: "object", properties: {} }),
    }));

  async function handleCall(id, params) {
    const toolName = params && params.name;
    const args = (params && params.arguments && typeof params.arguments === "object" && params.arguments) || {};
    const progressToken = params && params._meta && params._meta.progressToken;
    const own = new Map();
    let cancelled = false;
    const ctx = {
      get cancelled() {
        return cancelled;
      },
      track(child, onCancel) {
        children.add(child);
        own.set(child, onCancel);
      },
      untrack(child) {
        children.delete(child);
        own.delete(child);
      },
      progress(message, progress) {
        if (progressToken === undefined || cancelled) return;
        send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: progress || 0, message } });
      },
    };
    running.set(id, {
      cancel() {
        cancelled = true;
        own.forEach((onCancel, child) => {
          proc.killTree(child);
          if (onCancel) onCancel();
        });
      },
    });
    const started = Date.now();
    const beat = progressToken === undefined ? null : setInterval(() => ctx.progress(`rodando há ${Math.round((Date.now() - started) / 1000)}s`, Math.round((Date.now() - started) / 1000)), 15000);
    await acquire();
    try {
      if (cancelled) return;
      const known = listTools().some((t) => t.name === toolName);
      if (!known) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Ferramenta desconhecida: ${toolName}` } });
      const result = await call(toolName, args, ctx);
      if (!cancelled) send({ jsonrpc: "2.0", id, result });
    } catch (e) {
      if (!cancelled) send({ jsonrpc: "2.0", id, result: text(e && e.message ? e.message : String(e), true) });
    } finally {
      if (beat) clearInterval(beat);
      running.delete(id);
      release();
    }
  }

  function dispatch(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    const { id, method, params } = msg;
    if (method === "notifications/cancelled") {
      const r = params && running.get(params.requestId);
      if (r) r.cancel();
      return;
    }
    if (id === undefined || id === null || typeof method !== "string") return;
    if (method === "initialize")
      return send({
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: (params && params.protocolVersion) || "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name, version: version || "2.0.0" } },
      });
    if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: listTools() } });
    if (method === "tools/call") return handleCall(id, params);
    return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Método não suportado: ${method}` } });
  }

  let buf = "";
  let discarding = false;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    if (discarding) {
      // o resto de uma linha grande demais já foi recusada: descarta até o fim dela
      const nl = chunk.indexOf("\n");
      if (nl < 0) return;
      discarding = false;
      chunk = chunk.slice(nl + 1);
    }
    buf += chunk;
    if (buf.length > MAX_LINE && buf.indexOf("\n") < 0) {
      buf = "";
      discarding = true;
      return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Mensagem grande demais" } });
    }
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/^\uFEFF/, "").trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      try {
        dispatch(msg);
      } catch (e) {
        send({ jsonrpc: "2.0", id: (msg && msg.id) ?? null, error: { code: -32603, message: e.message } });
      }
    }
  });
  process.stdin.on("error", shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.stdout.on("error", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("disconnect", shutdown);
}
