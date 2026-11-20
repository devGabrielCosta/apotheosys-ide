
import { spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";

const CODEX = process.env.CODEX_PATH || "codex";
const DEFAULT_TIMEOUT_S = Number(process.env.CODEX_TIMEOUT_S || 900);

const TOOLS = [
  {
    name: "ask_gpt",
    description:
      "Delega uma tarefa para um agente GPT (Codex CLI, conta do ChatGPT do usuário). Bom para código, " +
      "depuração, raciocínio e segunda opinião. Mande um pacote enxuto: objetivo, critério de pronto, caminhos " +
      "dos arquivos. mode 'plan' só lê; 'edit' pode editar arquivos e rodar comandos no projeto.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Tarefa completa para o agente GPT." },
        cwd: { type: "string", description: "Pasta do projeto (caminho absoluto)." },
        mode: { type: "string", enum: ["plan", "edit"], description: "plan (padrão) só lê; edit pode editar." },
        model: { type: "string", description: "Modelo opcional do Codex. Padrão: o configurado no Codex." },
        timeout_seconds: { type: "number", description: `Limite de tempo. Padrão: ${DEFAULT_TIMEOUT_S}.` },
      },
      required: ["prompt"],
    },
  },
];

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

function runCodex({ prompt, cwd, mode, model, timeout_seconds }) {
  return new Promise((resolve) => {
    const timeout = Math.max(10, Number(timeout_seconds) || DEFAULT_TIMEOUT_S);
    const access = process.env.APO_ACCESS || "edits";
    const outFile = join(tmpdir(), `apotheosys-gpt-${process.pid}-${Date.now()}.txt`);
    const tail = "\n\nNo final, responda só neste formato curto: RESUMO (até 5 linhas) · ARQUIVOS alterados · PENDÊNCIAS.";
    const args = ["exec", "--skip-git-repo-check", "--ephemeral", "-o", outFile];
    if (mode === "edit") {
      if (access === "full") args.push("--dangerously-bypass-approvals-and-sandbox");
      else args.push("-s", "workspace-write");
    } else args.push("-s", "read-only");
    if (model) args.push("-m", model);
    (process.env.APO_ADD_DIRS || "").split("|").filter(Boolean).forEach((d) => args.push("--add-dir", d));
    args.push("-");

    let out = "";
    let err = "";
    let child;
    try {
      child = spawn(CODEX, args, {
        cwd: cwd && existsSync(cwd) ? cwd : process.cwd(),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        shell: !/[\\/]/.test(CODEX),
      });
    } catch (e) {
      return resolve({ ok: false, text: `Falha ao iniciar o Codex (${CODEX}): ${e.message}` });
    }
    child.stdin.end(prompt + tail);
    const killer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, text: `Tempo esgotado (${timeout}s).` });
    }, timeout * 1000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(killer);
      resolve({ ok: false, text: `Erro ao rodar o Codex: ${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(killer);
      let last = "";
      try {
        last = readFileSync(outFile, "utf8").trim();
        unlinkSync(outFile);
      } catch {
      }
      if (code === 0 && (last || out.trim())) return resolve({ ok: true, text: last || out.trim() });
      const hint = /login|auth|sign in/i.test(err + out) ? "\n\nO Codex parece não estar logado. Peça ao usuário para conectar o GPT no Apotheosys." : "";
      resolve({ ok: false, text: `Codex saiu com código ${code}.\n${last || out.trim()}\n${err.trim().slice(-2000)}${hint}`.trim() });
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
          serverInfo: { name: "codex-bridge", version: "1.0.0" },
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    case "tools/call": {
      if (params?.name !== "ask_gpt")
        return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Ferramenta desconhecida: ${params?.name}` } });
      const a = params.arguments || {};
      if (!a.prompt)
        return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Falta o 'prompt'." }], isError: true } });
      const r = await runCodex(a);
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: r.text }], isError: !r.ok } });
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Método não suportado: ${method}` } });
  }
});
