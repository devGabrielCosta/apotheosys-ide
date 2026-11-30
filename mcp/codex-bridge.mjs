import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { serve, runChild, resolveCwd, safeOption, clampTimeout, accessLevel, validAddDirs, text, conversationContext, CONTEXT_PARAM, ESCALATE_TAIL, ESCALATE_PARAM, escalationRequest, escalatedPrompt, prefixed, commitContext, capReply, recordUsage, contextWanted } from "./lib/server.mjs";

const CODEX = process.env.CODEX_PATH || "codex";
const DEFAULT_TIMEOUT_S = clampTimeout(process.env.CODEX_TIMEOUT_S, 900);
const LIMIT = /usage limit|rate.?limit|limit (reached|exceeded)|reached your|hit your (usage |rate )?limit|quota (exceeded|exhausted|reached)|exceeded (your |the )?(current )?quota|(usage|credits?) exhausted|resource_exhausted|(status|http|error|code)\W{0,3}429|429 too many|too many requests|out of (credits|usage)/i;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
// depois de bater o limite, não tenta de novo até a hora de voltar (evita turnos perdidos)
const LIMIT_LOCK_MS = 30 * 60 * 1000;
let limitUntil = 0;

const REUSE_IDLE_MS = Math.max(0, Number(process.env.CODEX_REUSE_IDLE_S ?? 1800)) * 1000;
const REUSE_MAX_TURNS = Math.max(1, Number(process.env.CODEX_REUSE_MAX_TURNS ?? 8));
const sessions = new Map();

function reusable(key, wantNew) {
  const c = sessions.get(key);
  if (wantNew || !c) return null;
  if (Date.now() - c.at > REUSE_IDLE_MS || c.turns >= REUSE_MAX_TURNS) {
    sessions.delete(key);
    return null;
  }
  return c;
}

function parseEvents(raw) {
  const res = { threadId: "", message: "", error: "", usage: null };
  for (const line of String(raw || "").split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    let ev;
    try {
      ev = JSON.parse(s);
    } catch {
      continue;
    }
    if (ev.type === "thread.started" && /^[\w-]{8,80}$/.test(String(ev.thread_id || ""))) res.threadId = String(ev.thread_id);
    else if (ev.type === "item.completed" && ev.item && ev.item.type === "agent_message" && typeof ev.item.text === "string") res.message = ev.item.text.trim();
    else if (ev.type === "turn.completed" && ev.usage) res.usage = ev.usage;
    else if ((ev.type === "error" || ev.type === "turn.failed") && (ev.message || (ev.error && ev.error.message))) res.error = String(ev.message || ev.error.message);
  }
  return res;
}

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
        nova_conversa: {
          type: "boolean",
          description: "Por padrão chamadas seguidas continuam a mesma sessão do Codex (ele lembra o que já leu e gasta menos). Use true para uma tarefa sem relação com a anterior.",
        },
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
  const sandbox = editing ? (access === "full" ? "full" : "workspace-write") : "read-only";
  if (Date.now() < limitUntil) {
    const mins = Math.ceil((limitUntil - Date.now()) / 60000);
    return text(`LIMITE: o GPT atingiu o limite de uso da conta há pouco (tento de novo em ~${mins} min). Delegue esta parte para outra IA conectada.`, true);
  }
  // sem esforço pedido: leitura e análise (mode plan) vão no esforço baixo; o ESCALAR sobe se não der
  const effort = safeOption(a.effort, "effort") || (a.mode === "edit" ? null : "low");
  if (effort && !EFFORTS.includes(effort)) return text(`Esforço inválido: ${effort}.`, true);
  const key = [cwd, sandbox, model || "", effort || ""].join("|");
  const prev = reusable(key, a.nova_conversa === true);
  const argsFor = (resume) => {
    const args = ["exec", "--json", "--skip-git-repo-check", "-o", outFile];
    if (sandbox === "full") args.push("--dangerously-bypass-approvals-and-sandbox");
    else args.push("-s", sandbox);
    if (model) args.push("-m", model);
    if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
    validAddDirs().forEach((d) => args.push("--add-dir", d));
    if (resume) args.push("resume", resume);
    args.push("-");
    return args;
  };
  // escada de escalonamento por esforço (o modelo do Codex é o configurado nele)
  const LADDER = ["minimal", "low", "medium", "high", "xhigh"];
  const at = LADDER.indexOf(effort || "medium");
  const nextEffort = a.escalar !== false && at >= 0 && at < LADDER.length - 1 ? LADDER[Math.max(at + 1, LADDER.indexOf("medium"))] : null;
  const tail =
    "\n\nO pacote acima é o ponto de partida: leia e investigue o que mais precisar no projeto para fazer bem feito." +
    (nextEffort ? ESCALATE_TAIL : "") +
    "\n\nNo final, responda só neste formato curto: RESUMO (até 5 linhas) · ARQUIVOS alterados · PENDÊNCIAS.";
  const note = a.mode === "edit" && !editing ? "\n\n[O usuário não liberou edição agora: só leia e proponha.]" : "";
  ctx.progress(prev ? "GPT trabalhando (continuando a sessão)" : "GPT trabalhando");
  try {
    const run = (resume) =>
      runChild(CODEX, argsFor(resume), {
        cwd,
        input: conversationContext(key, { fresh: !resume, enabled: contextWanted(a) }) + a.prompt + note + tail,
        timeoutMs: timeout * 1000,
        ctx,
      });
    let r = await run(prev && prev.id);
    let resumed = !!prev;
    if (prev && !r.cancelled && !r.timedOut && !r.spawnError && r.code !== 0 && !LIMIT.test(r.err + r.out)) {
      sessions.delete(key);
      resumed = false;
      r = await run(null);
    }
    if (r.cancelled) return text("Cancelado.", true);
    if (r.timedOut) return text(`Tempo esgotado (${timeout}s).`, true);
    if (r.spawnError) return text(`Falha ao iniciar o Codex (${CODEX}): ${r.err}`, true);
    const events = parseEvents(r.out);
    if (events.usage) {
      const u = events.usage;
      recordUsage({ engine: "gpt", model: model || "", input: Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0)), cacheRead: u.cached_input_tokens, output: u.output_tokens });
    }
    if (events.threadId) sessions.set(key, { id: events.threadId, at: Date.now(), turns: resumed && prev ? prev.turns + 1 : 1 });
    let last = "";
    try {
      last = readFileSync(outFile, "utf8").trim();
    } catch {}
    last = last || events.message;
    if (r.code === 0 && last) {
      const out = last;
      commitContext(key);
      const esc = a.escalar !== false ? escalationRequest(out) : null;
      if (esc === null) return text((resumed ? "[continuei a sessão anterior com o GPT; use nova_conversa: true para uma tarefa nova]\n\n" : "") + capReply(out));
      const from = effort || "medium";
      if (!nextEffort) return text(`[O GPT (esforço ${from}) pediu um modelo maior, mas este já é o esforço máximo. O que ele disse:]\n\n${esc}`);
      ctx.progress(`GPT pediu escalonamento: esforço ${from} -> ${nextEffort}`);
      const up = await askGpt({ ...a, effort: nextEffort, nova_conversa: true, prompt: escalatedPrompt(a.prompt, `o GPT com esforço ${from}`, esc) }, ctx);
      return prefixed(up, `[escalei o GPT de esforço ${from} para ${nextEffort}: ${esc.split(/\r?\n/)[0].slice(0, 200)}]\n\n`);
    }
    if (LIMIT.test(r.err + r.out + last)) limitUntil = Date.now() + LIMIT_LOCK_MS;
    const hint = LIMIT.test(r.err + r.out + last)
      ? "\n\nLIMITE: o GPT atingiu o limite de uso da conta. Delegue esta parte para outra IA conectada."
      : /login|auth|sign in/i.test(r.err + r.out)
        ? "\n\nO Codex parece não estar logado. Peça ao usuário para conectar o GPT no Apotheosys."
        : "";
    return text(`Codex saiu com código ${r.code}.\n${last || events.error || r.out.trim().slice(-2000)}\n${r.err.trim().slice(-2000)}${hint}`.trim(), true);
  } finally {
    try {
      unlinkSync(outFile);
    } catch {}
  }
}

serve({ name: "codex-bridge", tools: TOOLS, maxConcurrent: 3, call: (name, args, ctx) => askGpt(args, ctx) });
