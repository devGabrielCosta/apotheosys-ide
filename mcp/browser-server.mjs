import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { serve, text, accessLevel, readNativeBridgeFile } from "./lib/server.mjs";
import { Cdp, wsConnect, findChrome, userDataDir, readActivePort, KEYS, snapshotScript, locateScript } from "./lib/cdp.mjs";

const READ_ONLY = new Set(["browser_status", "browser_tabs", "browser_snapshot", "browser_screenshot"]);
const MAX_TEXT = 60000;

const target = {
  type: "object",
  properties: {
    ref: { type: "string", description: "Número do elemento visto em browser_snapshot, ex.: 12." },
    selector: { type: "string", description: "Seletor CSS (alternativa ao ref)." },
    text: { type: "string", description: "Texto visível do elemento (alternativa ao ref)." },
    tabId: { type: "string", description: "Aba alvo (padrão: a aba ativa)." },
  },
};

const TOOLS = [
  {
    name: "browser_status",
    description: "Conecta ao Chrome da Apotheosys (abre se precisar, com perfil próprio que guarda os logins) e diz o navegador, a aba ativa e as abas abertas.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_tabs",
    description: "Lista as abas abertas no Chrome conectado, marcando a aba ativa.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_new_tab",
    description: "Abre uma aba nova no Chrome (opcionalmente já numa URL), traz para frente e passa a ser a aba ativa.",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "URL a abrir (padrão: about:blank)." } } },
  },
  {
    name: "browser_select_tab",
    description: "Troca a aba ativa e traz ela para frente.",
    inputSchema: { type: "object", properties: { tabId: { type: "string" } }, required: ["tabId"] },
  },
  {
    name: "browser_close_tab",
    description: "Fecha uma aba (padrão: a aba ativa).",
    inputSchema: { type: "object", properties: { tabId: { type: "string" } } },
  },
  {
    name: "browser_navigate",
    description: "Navega a aba para uma URL e espera carregar. Use url \"back\", \"forward\" ou \"reload\" para histórico e recarregar.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, tabId: { type: "string" } }, required: ["url"] },
  },
  {
    name: "browser_snapshot",
    description: "Lê a página: título, URL, texto visível e a lista numerada de elementos clicáveis e campos ([n]). Use os números em browser_click e browser_type.",
    inputSchema: { type: "object", properties: { tabId: { type: "string" }, maxChars: { type: "number", description: "Limite do texto da página (padrão 12000)." } } },
  },
  {
    name: "browser_screenshot",
    description: "Tira um print da aba (só a área visível ou a página inteira).",
    inputSchema: { type: "object", properties: { tabId: { type: "string" }, fullPage: { type: "boolean" } } },
  },
  {
    name: "browser_click",
    description: "Clica de verdade (mouse) num elemento por ref, seletor CSS ou texto visível.",
    inputSchema: target,
  },
  {
    name: "browser_type",
    description: "Digita num campo (por ref, seletor ou texto). clear apaga o que já tinha; submit aperta Enter no final.",
    inputSchema: {
      type: "object",
      properties: { ...target.properties, value: { type: "string", description: "Texto a digitar." }, clear: { type: "boolean" }, submit: { type: "boolean" } },
      required: ["value"],
    },
  },
  {
    name: "browser_press_key",
    description: `Aperta uma tecla na aba ativa: ${Object.keys(KEYS).join(", ")} ou um caractere.`,
    inputSchema: { type: "object", properties: { key: { type: "string" }, tabId: { type: "string" } }, required: ["key"] },
  },
  {
    name: "browser_scroll",
    description: "Rola a página para cima, para baixo, para o topo ou para o fim.",
    inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["up", "down", "top", "bottom"] }, amount: { type: "number", description: "Pixels (padrão: uma tela)." }, tabId: { type: "string" } } },
  },
  {
    name: "browser_wait",
    description: "Espera um texto ou seletor aparecer na página (ou só espera alguns segundos).",
    inputSchema: { type: "object", properties: { text: { type: "string" }, selector: { type: "string" }, seconds: { type: "number", description: "Tempo máximo (padrão 10)." }, tabId: { type: "string" } } },
  },
  {
    name: "browser_eval",
    description: "Roda JavaScript na página e devolve o resultado em JSON (aceita Promise).",
    inputSchema: { type: "object", properties: { expression: { type: "string" }, tabId: { type: "string" } }, required: ["expression"] },
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function browserBase() {
  if (process.env.APO_BROWSER_URL) return process.env.APO_BROWSER_URL.replace(/\/+$/, "");
  if (process.env.APO_BROWSER_MODE === "ide") {
    const bridge = readNativeBridgeFile();
    if (bridge) return `${bridge.url.replace(/\/+$/, "")}/cdp/${bridge.token}`;
    return "";
  }
  const port = Number(process.env.APO_BROWSER_PORT) || 9333;
  return `http://127.0.0.1:${port}`;
}

async function version(base) {
  try {
    const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function launch(base) {
  const exe = findChrome();
  if (!exe) throw new Error("Não achei Chrome, Edge, Chromium ou Brave instalados. Defina apotheosys.browser.chromePath.");
  const port = new URL(base).port || "9333";
  const profile = process.env.APO_BROWSER_PROFILE || join(homedir(), ".apotheosys", "chrome-profile");
  mkdirSync(profile, { recursive: true });
  const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.on("error", () => {});
  child.unref();
  return exe;
}

const state = { cdp: null, info: null, exe: null, sessions: new Map(), active: null, connecting: null };

const USER_WAIT_MS = 90000;

async function tryUserChrome(dir) {
  const active = readActivePort(dir);
  if (!active) return null;
  try {
    return await wsConnect(`ws://127.0.0.1:${active.port}${active.path}`, 60000);
  } catch {
    return null;
  }
}

async function connectUserChrome() {
  const exe = findChrome();
  if (!exe) throw new Error("Não achei Chrome, Edge ou Brave instalados. Defina apotheosys.browser.chromePath.");
  const dir = userDataDir(exe);
  let ws = await tryUserChrome(dir);
  if (!ws) {
    const child = spawn(exe, ["chrome://inspect/#remote-debugging"], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    const until = Date.now() + USER_WAIT_MS;
    while (!ws && Date.now() < until) {
      await sleep(1000);
      ws = await tryUserChrome(dir);
    }
    if (!ws)
      throw new Error(
        "Abri chrome://inspect/#remote-debugging no seu Chrome. Ligue \"Permitir depuração remota\" (é só uma vez), clique em Permitir quando o Chrome perguntar e peça de novo."
      );
  }
  return { ws, info: { Browser: "Seu Chrome (perfil pessoal, com os seus logins)" } };
}

async function connect() {
  if (state.cdp && !state.cdp.closed) return state.cdp;
  if (state.connecting) return state.connecting;
  state.connecting = (async () => {
    let ws;
    let info;
    if (!process.env.APO_BROWSER_URL && process.env.APO_BROWSER_MODE === "user") {
      ({ ws, info } = await connectUserChrome());
    } else {
      const base = browserBase();
      if (!base) {
        throw new Error("Não consegui localizar a ponte da Apotheosys IDE. Reinicie a janela ou mude apotheosys.browser.target para chrome.");
      }
      info = await version(base);
      if (!info) {
        if (process.env.APO_BROWSER_MODE === "ide") {
          throw new Error("Não consegui falar com o navegador integrado da Apotheosys IDE.");
        }
        if (process.env.APO_BROWSER_URL) throw new Error(`Não consegui falar com o navegador em ${base}.`);
        state.exe = launch(base);
        for (let i = 0; i < 40 && !info; i++) {
          await sleep(250);
          info = await version(base);
        }
        if (!info) throw new Error("Abri o navegador, mas a porta de depuração não respondeu. Se ele já estava aberto com o mesmo perfil, feche e tente de novo.");
      }
      ws = await wsConnect(info.webSocketDebuggerUrl);
    }
    const cdp = new Cdp(ws);
    cdp.on("event", (msg) => {
      if (msg.method === "Target.detachedFromTarget") {
        for (const [tid, sid] of state.sessions) if (sid === msg.params.sessionId) state.sessions.delete(tid);
      } else if (msg.method === "Target.targetDestroyed") {
        state.sessions.delete(msg.params.targetId);
        if (state.active === msg.params.targetId) state.active = null;
      }
    });
    cdp.on("close", () => {
      state.cdp = null;
      state.sessions.clear();
      state.active = null;
    });
    await cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
    state.cdp = cdp;
    state.info = info;
    return cdp;
  })();
  try {
    return await state.connecting;
  } finally {
    state.connecting = null;
  }
}

async function pages() {
  const cdp = await connect();
  const { targetInfos = [] } = await cdp.send("Target.getTargets");
  return targetInfos.filter((t) => t.type === "page" && !/^(devtools|chrome-extension):/.test(t.url));
}

async function newTab(url) {
  const cdp = await connect();
  const { targetId } = await cdp.send("Target.createTarget", { url: url || "about:blank" });
  state.active = targetId;
  await cdp.send("Target.activateTarget", { targetId }).catch(() => {});
  return targetId;
}

async function resolveTab(tabId) {
  const list = await pages();
  if (tabId) {
    const t = list.find((p) => p.targetId === tabId || p.targetId.startsWith(String(tabId)));
    if (!t) throw new Error(`Aba "${tabId}" não existe mais. Veja browser_tabs.`);
    return t.targetId;
  }
  if (state.active && list.some((p) => p.targetId === state.active)) return state.active;
  if (list.length) {
    state.active = list[0].targetId;
    return state.active;
  }
  return newTab();
}

async function session(tabId) {
  const cdp = await connect();
  const targetId = await resolveTab(tabId);
  let sid = state.sessions.get(targetId);
  if (!sid) {
    const r = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    sid = r.sessionId;
    state.sessions.set(targetId, sid);
    await cdp.send("Page.enable", {}, sid).catch(() => {});
  }
  return { cdp, sid, targetId };
}

async function evaluate(s, expression, timeoutMs = 30000) {
  const r = await s.cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, s.sid, timeoutMs);
  if (r.exceptionDetails) {
    const ex = r.exceptionDetails;
    throw new Error((ex.exception && (ex.exception.description || ex.exception.value)) || ex.text || "Erro no JavaScript da página.");
  }
  return r.result ? r.result.value : undefined;
}

async function waitLoad(s, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  await sleep(250);
  while (Date.now() < until) {
    try {
      const st = await evaluate(s, "document.readyState", 3000);
      if (st === "complete") return true;
    } catch {}
    await sleep(250);
  }
  return false;
}

const short = (t) => ({ tabId: t.targetId.slice(0, 8), title: t.title, url: t.url, active: t.targetId === state.active });

async function tabsSummary() {
  const list = await pages();
  return list.map(short);
}

async function locate(s, a) {
  if (a.ref == null && !a.selector && !a.text) throw new Error("Informe ref, selector ou text.");
  const r = await evaluate(s, locateScript(a));
  if (!r || !r.ok) throw new Error("Não achei esse elemento. Rode browser_snapshot de novo para ver os números atuais.");
  return r;
}

async function mouseClick(s, x, y) {
  const base = { x, y, button: "left", clickCount: 1 };
  await s.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, s.sid);
  await s.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base }, s.sid);
  await s.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base }, s.sid);
}

async function pressKey(s, key) {
  const k = KEYS[key] || KEYS[String(key).charAt(0).toUpperCase() + String(key).slice(1)];
  if (!k) {
    if (String(key).length === 1) return s.cdp.send("Input.insertText", { text: String(key) }, s.sid);
    throw new Error(`Tecla desconhecida: ${key}.`);
  }
  const ev = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode };
  await s.cdp.send("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...ev, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) }, s.sid);
  await s.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...ev }, s.sid);
}

function clip(t) {
  const sText = String(t);
  return sText.length > MAX_TEXT ? sText.slice(0, MAX_TEXT) + "\n...[truncado]" : sText;
}

async function run(name, a) {
  switch (name) {
    case "browser_status": {
      await connect();
      await resolveTab();
      const tabs = await tabsSummary();
      return { navegador: state.info && state.info.Browser, abas: tabs };
    }
    case "browser_tabs":
      return tabsSummary();
    case "browser_new_tab": {
      const id = await newTab(a.url);
      const s = await session(id);
      if (a.url) await waitLoad(s);
      return { aberta: id.slice(0, 8), abas: await tabsSummary() };
    }
    case "browser_select_tab": {
      const id = await resolveTab(a.tabId);
      state.active = id;
      const cdp = await connect();
      await cdp.send("Target.activateTarget", { targetId: id });
      return { ativa: id.slice(0, 8) };
    }
    case "browser_close_tab": {
      const id = await resolveTab(a.tabId);
      const cdp = await connect();
      await cdp.send("Target.closeTarget", { targetId: id });
      state.sessions.delete(id);
      if (state.active === id) state.active = null;
      return { fechada: id.slice(0, 8), abas: await tabsSummary() };
    }
    case "browser_navigate": {
      const s = await session(a.tabId);
      const url = String(a.url || "").trim();
      if (url === "back" || url === "forward") await evaluate(s, `history.${url}()`);
      else if (url === "reload") await s.cdp.send("Page.reload", {}, s.sid);
      else {
        const full = /^[a-z][\w+.-]*:/i.test(url) ? url : `https://${url}`;
        const r = await s.cdp.send("Page.navigate", { url: full }, s.sid);
        if (r.errorText) throw new Error(`Não abriu ${full}: ${r.errorText}`);
      }
      const loaded = await waitLoad(s);
      const info = await evaluate(s, "({ title: document.title, url: location.href })");
      return { ...info, carregou: loaded };
    }
    case "browser_snapshot": {
      const s = await session(a.tabId);
      const r = await evaluate(s, snapshotScript(a.maxChars));
      return clip(
        `# ${r.title}\n${r.url}\nrolagem: ${r.scroll}\n\n## Elementos\n${r.elements.join("\n") || "(nenhum)"}\n\n## Texto\n${r.text}${r.textTruncated ? "\n...[texto truncado, use maxChars ou role a página]" : ""}`
      );
    }
    case "browser_screenshot": {
      const s = await session(a.tabId);
      await s.cdp.send("Target.activateTarget", { targetId: s.targetId }).catch(() => {});
      const params = { format: "jpeg", quality: 70 };
      if (a.fullPage) {
        const m = await s.cdp.send("Page.getLayoutMetrics", {}, s.sid);
        const size = m.cssContentSize || m.contentSize;
        params.captureBeyondViewport = true;
        params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(8000, Math.ceil(size.height)), scale: 1 };
      }
      const r = await s.cdp.send("Page.captureScreenshot", params, s.sid, 45000);
      const info = await evaluate(s, "document.title + ' | ' + location.href").catch(() => "");
      return { content: [{ type: "image", data: r.data, mimeType: "image/jpeg" }, { type: "text", text: String(info) }], isError: false };
    }
    case "browser_click": {
      const s = await session(a.tabId);
      const el = await locate(s, a);
      await mouseClick(s, el.x, el.y);
      await sleep(400);
      await waitLoad(s, 8000);
      const info = await evaluate(s, "({ title: document.title, url: location.href })").catch(() => ({}));
      return { clicado: `${el.tag} "${el.label}"`, ...info };
    }
    case "browser_type": {
      const s = await session(a.tabId);
      const el = await locate(s, a);
      await mouseClick(s, el.x, el.y);
      if (a.clear) {
        await evaluate(
          s,
          "(() => { const e = document.activeElement; if (!e) return; if (typeof e.select === 'function') e.select(); else if (e.isContentEditable) document.execCommand('selectAll'); })()"
        );
        if (!a.value) await pressKey(s, "Backspace");
      }
      if (a.value) await s.cdp.send("Input.insertText", { text: String(a.value) }, s.sid);
      if (a.submit) {
        await pressKey(s, "Enter");
        await sleep(400);
        await waitLoad(s, 10000);
      }
      return { digitado: `${el.tag} "${el.label}"`, enviado: !!a.submit };
    }
    case "browser_press_key": {
      const s = await session(a.tabId);
      await pressKey(s, a.key);
      return { tecla: a.key };
    }
    case "browser_scroll": {
      const s = await session(a.tabId);
      const amount = Number(a.amount) || 0;
      const dir = a.direction || "down";
      const expr =
        dir === "top"
          ? "scrollTo(0, 0)"
          : dir === "bottom"
            ? "scrollTo(0, document.documentElement.scrollHeight)"
            : `scrollBy(0, ${dir === "up" ? "-" : ""}(${amount} || innerHeight * 0.85))`;
      await evaluate(s, expr);
      return { rolagem: await evaluate(s, "Math.round(scrollY) + '/' + Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight))") };
    }
    case "browser_wait": {
      const s = await session(a.tabId);
      const until = Date.now() + Math.max(1, Math.min(120, Number(a.seconds) || 10)) * 1000;
      if (!a.text && !a.selector) {
        await sleep(until - Date.now());
        return { esperou: true };
      }
      const check = a.selector
        ? `!!document.querySelector(${JSON.stringify(a.selector)})`
        : `(document.body ? document.body.innerText : '').toLowerCase().includes(${JSON.stringify(String(a.text).toLowerCase())})`;
      while (Date.now() < until) {
        if (await evaluate(s, check).catch(() => false)) return { encontrado: true };
        await sleep(300);
      }
      return { encontrado: false };
    }
    case "browser_eval": {
      const s = await session(a.tabId);
      const v = await evaluate(s, String(a.expression || ""), 60000);
      return v === undefined ? "undefined" : v;
    }
    default:
      throw new Error(`Ferramenta desconhecida: ${name}`);
  }
}

async function call(name, args) {
  if (accessLevel() === "plan" && !READ_ONLY.has(name)) return text(`Ação "${name}" bloqueada no modo somente planejamento (plan).`, true);
  try {
    const out = await run(name, args || {});
    if (out && Array.isArray(out.content)) return out;
    return text(typeof out === "string" ? out : JSON.stringify(out, null, 2));
  } catch (e) {
    return text(e && e.message ? e.message : String(e), true);
  }
}

serve({ name: "apotheosys-browser", tools: TOOLS, maxConcurrent: 1, call });
