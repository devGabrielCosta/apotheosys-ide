import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { serve, runChild, resolveCwd, safeOption, clampTimeout, accessLevel, validAddDirs, text, conversationContext, CONTEXT_PARAM, ESCALATE_TAIL, ESCALATE_PARAM, escalationRequest, escalatedPrompt, prefixed } from "./lib/server.mjs";

const CODEX = process.env.CODEX_PATH || "codex";
const DEFAULT_TIMEOUT_S = clampTimeout(process.env.CODEX_TIMEOUT_S, 900);
const LIMIT = /usage limit|rate.?limit|limit (reached|exceeded)|reached your|hit your (usage |rate )?limit|quota (exceeded|exhausted|reached)|exceeded (your |the )?(current )?quota|(usage|credits?) exhausted|resource_exhausted|(status|http|error|code)\W{0,3}429|429 too many|too many requests|out of (credits|usage)/i;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];

const TOOLS = [
  {
    name: "ask_gpt",
    background: true,
    description:
      "Delega uma tarefa para um agente GPT (Codex CLI, conta do ChatGPT do usuário). Bom para código, " +
      "depuração, raciocínio e segunda opinião. Mande um pacote enxuto: objetivo, critério de pronto, caminhos " +
      "dos arquivos. mode 'plan' só lê; 'edit' pode editar arquivos e rodar comandos no projeto, se o usuário liberou.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Tarefa completa para o agente GPT." },
        cwd: { type: "string", description: "Pasta do projeto (caminho absoluto)." },
        mode: { type: "string", enum: ["plan", "edit"], description: "plan (padrão) só lê; edit pode editar." },
        model: { type: "string", description: "Modelo opcional do Codex. Padrão: o configurado no Codex." },
        effort: { type: "string", enum: ["minimal", "low", "medium", "high", "xhigh"], description: "Esforço de raciocínio opcional: low para tarefa simples, high para a difícil." },
        timeout_seconds: { type: "number", description: `Limite de tempo (máximo 3600). Padrão: ${DEFAULT_TIMEOUT_S}.` },
        ...CONTEXT_PARAM,
        ...ESCALATE_PARAM,
      },
      required: ["prompt"],
    },
  },
];

async function askGpt(a, ctx) {
  if (!a.prompt || typeof a.prompt !== "string") return text("Falta o 'prompt'.", true);
  const cwd = resolveCwd(a.cwd);
  const model = safeOption(a.model, "model");
  const timeout = clampTimeout(a.timeout_seconds, DEFAULT_TIMEOUT_S);
  const access = accessLevel();
  const editing = a.mode === "edit" && access !== "plan" && access !== "ask";
  const outFile = join(tmpdir(), `apotheosys-gpt-${randomUUID()}.txt`);
  const args = ["exec", "--skip-git-repo-check", "--ephemeral", "-o", outFile];
  if (editing) {
    if (access === "full") args.push("--dangerously-bypass-approvals-and-sandbox");
    else args.push("-s", "workspace-write");
  } else args.push("-s", "read-only");
  if (model) args.push("-m", model);
  const effort = safeOption(a.effort, "effort");
  if (effort && !EFFORTS.includes(effort)) return text(`Esforço inválido: ${effort}.`, true);
  if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
  validAddDirs().forEach((d) => args.push("--add-dir", d));
  args.push("-");
  // escada de escalonamento por esforço (o modelo do Codex é o configurado nele)
  const LADDER = ["minimal", "low", "medium", "high", "xhigh"];
  const at = LADDER.indexOf(effort || "medium");
  const nextEffort = a.escalar !== false && at >= 0 && at < LADDER.length - 1 ? LADDER[Math.max(at + 1, LADDER.indexOf("medium"))] : null;
  const tail =
    "\n\nO pacote acima é o ponto de partida: leia e investigue o que mais precisar no projeto para fazer bem feito." +
    (nextEffort ? ESCALATE_TAIL : "") +
    "\n\nNo final, responda só neste formato curto: RESUMO (até 5 linhas) · ARQUIVOS alterados · PENDÊNCIAS.";
  const note = a.mode === "edit" && !editing ? "\n\n[O usuário não liberou edição agora: só leia e proponha.]" : "";
  ctx.progress("GPT trabalhando");
  try {
    // --ephemeral: o Codex não lembra de nada entre chamadas, então o contexto vai inteiro toda vez
    const context = conversationContext(`codex|${cwd}`, { fresh: true, enabled: a.com_contexto !== false });
    const r = await runChild(CODEX, args, { cwd, input: context + a.prompt + note + tail, timeoutMs: timeout * 1000, ctx });
    if (r.cancelled) return text("Cancelado.", true);
    if (r.timedOut) return text(`Tempo esgotado (${timeout}s).`, true);
    if (r.spawnError) return text(`Falha ao iniciar o Codex (${CODEX}): ${r.err}`, true);
    let last = "";
    try {
      last = readFileSync(outFile, "utf8").trim();
    } catch {}
    if (r.code === 0 && (last || r.out.trim())) {
      const out = last || r.out.trim();
      const esc = a.escalar !== false ? escalationRequest(out) : null;
      if (esc === null) return text(out);
      const from = effort || "medium";
      if (!nextEffort) return text(`[O GPT (esforço ${from}) pediu um modelo maior, mas este já é o esforço máximo. O que ele disse:]\n\n${esc}`);
      ctx.progress(`GPT pediu escalonamento: esforço ${from} -> ${nextEffort}`);
      const up = await askGpt({ ...a, effort: nextEffort, prompt: escalatedPrompt(a.prompt, `o GPT com esforço ${from}`, esc) }, ctx);
      return prefixed(up, `[escalei o GPT de esforço ${from} para ${nextEffort}: ${esc.split(/\r?\n/)[0].slice(0, 200)}]\n\n`);
    }
    const hint = LIMIT.test(r.err + r.out + last)
      ? "\n\nLIMITE: o GPT atingiu o limite de uso da conta. Delegue esta parte para outra IA conectada."
      : /login|auth|sign in/i.test(r.err + r.out)
        ? "\n\nO Codex parece não estar logado. Peça ao usuário para conectar o GPT no Apotheosys."
        : "";
    return text(`Codex saiu com código ${r.code}.\n${last || r.out.trim()}\n${r.err.trim().slice(-2000)}${hint}`.trim(), true);
  } finally {
    try {
      unlinkSync(outFile);
    } catch {}
  }
}

serve({ name: "codex-bridge", tools: TOOLS, maxConcurrent: 3, call: (name, args, ctx) => askGpt(args, ctx) });
