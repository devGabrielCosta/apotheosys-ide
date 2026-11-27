import { serve, runChild, resolveCwd, safeOption, clampTimeout, accessLevel, validAddDirs, text } from "./lib/server.mjs";

const CLAUDE = process.env.CLAUDE_PATH || "claude";
const DEFAULT_TIMEOUT_S = clampTimeout(process.env.CLAUDE_TIMEOUT_S, 900);
const MODELS = /^(opus|sonnet|haiku|fable|claude-[\w.-]+)$/i;
const LIMIT = /usage limit|rate.?limit|limit (reached|exceeded)|reached your|hit your (usage |rate )?limit|quota (exceeded|exhausted|reached)|exceeded (your |the )?(current )?quota|(usage|credits?) exhausted|resource_exhausted|(status|http|error|code)\W{0,3}429|429 too many|too many requests|out of (credits|usage)/i;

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
        timeout_seconds: { type: "number", description: `Limite de tempo (máximo 3600). Padrão: ${DEFAULT_TIMEOUT_S}.` },
      },
      required: ["prompt"],
    },
  },
];

async function askClaude(a, ctx) {
  if (!a.prompt || typeof a.prompt !== "string") return text("Falta o 'prompt'.", true);
  const cwd = resolveCwd(a.cwd);
  const model = safeOption(a.model, "model") || "sonnet";
  if (!MODELS.test(model)) return text(`Modelo desconhecido: ${model}. Use opus, sonnet ou haiku.`, true);
  const agent = safeOption(a.agent, "agent");
  const timeout = clampTimeout(a.timeout_seconds, DEFAULT_TIMEOUT_S);
  const access = accessLevel();
  const editing = a.mode === "edit" && access !== "plan" && access !== "ask";
  let permission = "plan";
  let tools = "Read,Glob,Grep";
  if (editing) {
    permission = access === "full" ? "bypassPermissions" : access === "auto" ? "auto" : "acceptEdits";
    tools = access === "full" || access === "auto" ? "Read,Edit,Write,Glob,Grep,Bash,PowerShell" : "Read,Edit,Write,Glob,Grep";
  }
  const args = ["-p", "--output-format", "text", "--model", model, "--permission-mode", permission, "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--tools", tools];
  validAddDirs().forEach((d) => args.push("--add-dir", d));
  if (agent) args.push("--agent", agent);
  const tail = "\n\nNo final, responda só neste formato curto: RESUMO (até 5 linhas) · ARQUIVOS alterados · PENDÊNCIAS.";
  const note = a.mode === "edit" && !editing ? "\n\n[O usuário não liberou edição agora: só leia e proponha.]" : "";
  ctx.progress("Claude trabalhando");
  const r = await runChild(CLAUDE, args, { cwd, input: a.prompt + note + tail, timeoutMs: timeout * 1000, ctx });
  if (r.cancelled) return text("Cancelado.", true);
  if (r.timedOut) return text(`Tempo esgotado (${timeout}s).\n${r.out}`.trim(), true);
  if (r.spawnError) return text(`Falha ao iniciar o Claude (${CLAUDE}): ${r.err}`, true);
  const out = r.out.trim();
  if (r.code === 0 && out) return text(out);
  const hint = LIMIT.test(r.err + out) ? "\n\nLIMITE: o Claude atingiu o limite de uso da conta. Delegue esta parte para outra IA conectada." : "";
  return text(`Claude saiu com código ${r.code}.\n${out}\n${r.err.trim().slice(-2000)}${hint}`.trim(), true);
}

serve({ name: "claude-bridge", tools: TOOLS, maxConcurrent: 3, call: (name, args, ctx) => askClaude(args, ctx) });
