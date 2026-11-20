
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";

const AGY =
  process.env.AGY_PATH ||
  (process.env.LOCALAPPDATA && existsSync(join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe"))
    ? join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")
    : "agy");

const DEFAULT_TIMEOUT_S = Number(process.env.AGY_TIMEOUT_S || 600);

const TOOLS = [
  {
    name: "ask_gemini",
    description:
      "Envia um pedido ao Gemini (Antigravity CLI, conta Google AI Ultra do usuario) e devolve a resposta em texto. " +
      "Bom para propostas de design, layout, UI, paleta, componentes e segunda opiniao. " +
      "Por padrao roda em modo 'plan': o Gemini le os arquivos do diretorio 'cwd' mas nao edita nada.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "O pedido completo para o Gemini." },
        cwd: {
          type: "string",
          description: "Pasta do projeto que o Gemini pode ler (caminho absoluto). Padrao: pasta atual do servidor.",
        },
        mode: {
          type: "string",
          enum: ["plan", "accept-edits", "auto"],
          description: "Modo do agente. 'plan' (padrao) so le e propoe. Os outros permitem editar arquivos.",
        },
        model: { type: "string", description: "Modelo opcional (veja 'agy models'). Padrao: o do agy." },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "Esforco de raciocinio opcional.",
        },
        timeout_seconds: { type: "number", description: `Limite de tempo. Padrao: ${DEFAULT_TIMEOUT_S}.` },
      },
      required: ["prompt"],
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function runAgy({ prompt, cwd, mode, model, effort, timeout_seconds }) {
  return new Promise((resolve) => {
    const timeout = Math.max(10, Number(timeout_seconds) || DEFAULT_TIMEOUT_S);
    const guard =
      "IMPORTANTE: NAO rode comandos de terminal/shell (sao bloqueados no modo headless e a sessao termina sem resposta). " +
      "Use apenas as ferramentas de ler, listar e buscar arquivos.\n\n";
    const args = ["-p", guard + prompt, "--output-format", "text", "--mode", mode || "plan", "--print-timeout", `${timeout}s`];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);

    let out = "";
    let err = "";
    let child;
    try {
      child = spawn(AGY, args, {
        cwd: cwd && existsSync(cwd) ? cwd : process.cwd(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return resolve({ ok: false, text: `Falha ao iniciar o agy (${AGY}): ${e.message}` });
    }

    const killer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, text: `Tempo esgotado (${timeout + 30}s).\n${out}\n${err}`.trim() });
    }, (timeout + 30) * 1000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(killer);
      resolve({ ok: false, text: `Erro ao rodar o agy (${AGY}): ${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(killer);
      const text = out.trim();
      if (code === 0 && text) return resolve({ ok: true, text });
      const hint = /auth|login|sign in|credential/i.test(err + out)
        ? "\n\nO agy parece nao estar logado. Peca ao usuario para rodar 'agy' num terminal e fazer login."
        : "";
      resolve({ ok: false, text: `agy saiu com codigo ${code}.\n${text}\n${err.trim()}${hint}`.trim() });
    });
  });
}

const rl = readline.createInterface({ input: process.stdin });

rl.on("line", async (line) => {
  line = line.replace(/^﻿/, "");
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  switch (method) {
    case "initialize":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "gemini-agy", version: "1.0.0" },
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    case "tools/call": {
      if (params?.name !== "ask_gemini") {
        return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Ferramenta desconhecida: ${params?.name}` } });
      }
      const a = params.arguments || {};
      if (!a.prompt) {
        return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Falta o 'prompt'." }], isError: true } });
      }
      const r = await runAgy(a);
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: r.text }], isError: !r.ok } });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Metodo nao suportado: ${method}` } });
  }
});
