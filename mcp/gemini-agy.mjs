import { existsSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { serve, runChild, resolveCwd, safeOption, clampTimeout, accessLevel, validAddDirs, proc, text } from "./lib/server.mjs";

const AGY =
  process.env.AGY_PATH ||
  (process.env.LOCALAPPDATA && existsSync(join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")) ? join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe") : "agy");
const DEFAULT_TIMEOUT_S = clampTimeout(process.env.AGY_TIMEOUT_S, 600);
const MAX_ARG = 4000;
const LIMIT = /usage limit|rate.?limit|limit (reached|exceeded)|reached your|quota|exhausted|resource_exhausted|\b429\b|too many requests|out of (credits|usage)/i;
const ALLOWED_MODES = { plan: ["plan"], ask: ["plan"], edits: ["plan", "accept-edits"], auto: ["plan", "accept-edits", "auto"], full: ["plan", "accept-edits", "auto"] };

const TOOLS = [
  {
    name: "ask_gemini",
    description:
      "Envia um pedido ao Gemini (Antigravity CLI, conta Google AI Ultra do usuario) e devolve a resposta em texto. " +
      "Bom para propostas de design, layout, UI, paleta, componentes, segunda opiniao e leitura de muito conteudo. " +
      "Por padrao roda em modo 'plan': le os arquivos do 'cwd' mas nao edita. Os modos que editam so funcionam se o usuario liberou.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "O pedido completo para o Gemini." },
        cwd: { type: "string", description: "Pasta do projeto que o Gemini pode ler (caminho absoluto)." },
        mode: { type: "string", enum: ["plan", "edit", "accept-edits", "auto"], description: "plan (padrao) so le. edit, accept-edits e auto editam, se o usuario liberou." },
        model: { type: "string", description: "Modelo opcional (veja 'agy models')." },
        effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"], description: "Esforco de raciocinio opcional." },
        timeout_seconds: { type: "number", description: `Limite de tempo (maximo 3600). Padrao: ${DEFAULT_TIMEOUT_S}.` },
      },
      required: ["prompt"],
    },
  },
];

async function askGemini(a, ctx) {
  if (!a.prompt || typeof a.prompt !== "string") return text("Falta o 'prompt'.", true);
  const cwd = resolveCwd(a.cwd);
  const model = safeOption(a.model, "model");
  const effort = safeOption(a.effort, "effort");
  if (effort && !["low", "medium", "high", "xhigh", "max"].includes(effort)) return text(`Esforço inválido: ${effort}.`, true);
  const timeout = clampTimeout(a.timeout_seconds, DEFAULT_TIMEOUT_S);
  const allowed = ALLOWED_MODES[accessLevel()] || ["plan"];
  const rawMode = a.mode || "plan";
  const wanted = rawMode === "edit" ? "accept-edits" : rawMode;
  const mode = allowed.includes(wanted) ? wanted : "plan";
  const downgraded = mode !== wanted;
  const guard =
    "IMPORTANTE: NAO rode comandos de terminal/shell (sao bloqueados no modo headless e a sessao termina sem resposta). " +
    "Use apenas as ferramentas de ler, listar, buscar e editar arquivos.\n\n";
  let body = guard + a.prompt + (downgraded ? "\n\n[O usuario nao liberou edicao agora: so leia e proponha.]" : "");
  let spill = null;
  const viaCmd = proc.resolveCommand(AGY).viaCmd;
  if (body.length > MAX_ARG || (viaCmd && /[\r\n]/.test(body))) {
    const dir = join(tmpdir(), "apotheosys");
    mkdirSync(dir, { recursive: true });
    spill = join(dir, `pedido-${randomUUID()}.md`);
    writeFileSync(spill, body, { mode: 0o600 });
    body = `${guard}O pedido completo esta no arquivo ${spill}. Leia o arquivo inteiro e siga o que ele pede.`.replace(/\r?\n+/g, " ").trim();
  }
  const args = ["-p", body, "--output-format", "text", "--mode", mode, "--print-timeout", `${timeout}s`];
  validAddDirs().forEach((d) => args.push("--add-dir", d));
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  ctx.progress("Gemini trabalhando");
  try {
    const r = await runChild(AGY, args, { cwd, timeoutMs: (timeout + 30) * 1000, ctx });
    if (r.cancelled) return text("Cancelado.", true);
    if (r.timedOut) return text(`Tempo esgotado (${timeout + 30}s).\n${r.out}\n${r.err}`.trim(), true);
    if (r.spawnError) return text(`Falha ao iniciar o agy (${AGY}): ${r.err}`, true);
    const out = r.out.trim();
    if (r.code === 0 && out) return text(downgraded ? `[Rodei em modo plan: o usuário não liberou "${rawMode}".]\n\n${out}` : out);
    const hint = LIMIT.test(r.err + r.out)
      ? "\n\nLIMITE: o Gemini atingiu o limite de uso da conta. Delegue esta parte para outra IA conectada."
      : /auth|login|sign in|credential/i.test(r.err + r.out)
        ? "\n\nO agy parece nao estar logado. Peca ao usuario para conectar o Gemini no Apotheosys."
        : "";
    return text(`agy saiu com codigo ${r.code}.\n${out}\n${r.err.trim().slice(-2000)}${hint}`.trim(), true);
  } finally {
    if (spill)
      try {
        unlinkSync(spill);
      } catch {}
  }
}

serve({ name: "gemini-agy", tools: TOOLS, maxConcurrent: 3, call: (name, args, ctx) => askGemini(args, ctx) });
