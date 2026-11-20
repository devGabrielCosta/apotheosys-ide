
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import readline from "node:readline";

const CLAUDE = process.env.CLAUDE_PATH || "claude";
const DEFAULT_TIMEOUT_S = Number(process.env.CLAUDE_TIMEOUT_S || 900);

const TOOLS = [
  {
    name: "ask_claude",
    description:
      "Delega uma tarefa para um agente Claude (Claude Code). Bom para implementar código, refatorar, depurar e " +
      "raciocínio longo com ferramentas. Mande um pacote enxuto: objetivo, critério de pronto, caminhos dos arquivos. " +
      "O agente devolve um resumo. mode 'plan' só lê e propõe; 'edit' pode editar arquivos.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Tarefa completa para o agente Claude." },
        cwd: { type: "string", description: "Pasta do projeto (caminho absoluto)." },
        mode: { type: "string", enum: ["plan", "edit"], description: "plan (padrão) só lê; edit pode editar arquivos." },
        model: { type: "string", description: "opus, sonnet (padrão) ou haiku." },
        agent: { type: "string", description: "Nome opcional de um agente de .claude/agents para assumir a tarefa." },
        timeout_seconds: { type: "number", description: `Limite de tempo. Padrão: ${DEFAULT_TIMEOUT_S}.` },
      },
      required: ["prompt"],
    },
  },
];

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

function runClaude({ prompt, cwd, mode, model, agent, timeout_seconds }) {
  return new Promise((resolve) => {
    const timeout = Math.max(10, Number(timeout_seconds) || DEFAULT_TIMEOUT_S);
    const tail =
      "\n\nNo final, responda só neste formato curto: RESUMO (até 5 linhas) · ARQUIVOS alterados · PENDÊNCIAS.";
    const access = process.env.APO_ACCESS || "edits";
    const editing = mode === "edit";
    let permission = "plan";
    let tools = "Read,Glob,Grep";
    if (editing) {
      permission = access === "full" ? "bypassPermissions" : access === "auto" ? "auto" : "acceptEdits";
      tools = access === "full" || access === "auto" ? "Read,Edit,Write,Glob,Grep,Bash,PowerShell" : "Read,Edit,Write,Glob,Grep";
    }
    const args = [
      "-p", prompt + tail,
      "--output-format", "text",
      "--model", model || "sonnet",
      "--permission-mode", permission,
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--tools", tools,
    ];
    (process.env.APO_ADD_DIRS || "").split("|").filter(Boolean).forEach((d) => args.push("--add-dir", d));
    if (agent) args.push("--agent", agent);

    let out = "";
    let err = "";
    let child;
    try {
      child = spawn(CLAUDE, args, {
        cwd: cwd && existsSync(cwd) ? cwd : process.cwd(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        shell: !/[\\/]/.test(CLAUDE),
      });
    } catch (e) {
      return resolve({ ok: false, text: `Falha ao iniciar o Claude (${CLAUDE}): ${e.message}` });
    }
    const killer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, text: `Tempo esgotado (${timeout}s).\n${out}`.trim() });
    }, timeout * 1000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(killer);
      resolve({ ok: false, text: `Erro ao rodar o Claude: ${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(killer);
      const text = out.trim();
      if (code === 0 && text) return resolve({ ok: true, text });
      resolve({ ok: false, text: `Claude saiu com código ${code}.\n${text}\n${err.trim()}`.trim() });
    });
  });
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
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
          serverInfo: { name: "claude-bridge", version: "1.0.0" },
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    case "tools/call": {
      if (params?.name !== "ask_claude")
        return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Ferramenta desconhecida: ${params?.name}` } });
      const a = params.arguments || {};
      if (!a.prompt)
        return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Falta o 'prompt'." }], isError: true } });
      const r = await runClaude(a);
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: r.text }], isError: !r.ok } });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Método não suportado: ${method}` } });
  }
});
