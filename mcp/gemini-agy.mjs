import { existsSync, mkdirSync, writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { serve, runChild, resolveCwd, safeOption, clampTimeout, accessLevel, validAddDirs, proc, text } from "./lib/server.mjs";

const AGY =
  process.env.AGY_PATH ||
  (process.env.LOCALAPPDATA && existsSync(join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")) ? join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe") : "agy");
const DEFAULT_TIMEOUT_S = clampTimeout(process.env.AGY_TIMEOUT_S, 600);
const MAX_ARG = 4000;
const LIMIT = /usage limit|rate.?limit|limit (reached|exceeded)|reached your|hit your (usage |rate )?limit|quota (exceeded|exhausted|reached)|exceeded (your |the )?(current )?quota|(usage|credits?) exhausted|resource_exhausted|(status|http|error|code)\W{0,3}429|429 too many|too many requests|out of (credits|usage)/i;
// "auto" pula todas as permissões do agy (inclusive terminal), então só com acesso total:
// no acesso auto o Gemini não tem classificador de comandos como o Claude, e cai em accept-edits.
const ALLOWED_MODES = { plan: ["plan"], ask: ["plan"], edits: ["plan", "accept-edits"], auto: ["plan", "accept-edits"], full: ["plan", "accept-edits", "auto"] };
// o agy headless não consegue perguntar: nega a ferramenta e às vezes sai com código 0 e sem texto
const DENIED = /headless mode cannot prompt|cannot prompt for (the )?permission|required the \S+ permission/i;
const MODE_UNAVAILABLE = /--mode (\S+) is not available/i;
const LIMIT_COOLDOWN_MS = Math.max(0, Number(process.env.AGY_LIMIT_COOLDOWN_S ?? 1800)) * 1000;
const USER_SETTINGS = join(homedir(), ".gemini", "antigravity-cli", "settings.json");
// regra de permissão do agy (mesma sintaxe do settings.json do usuário): libera só escrita de arquivo, não comandos
const WRITE_RULE = "write_file(*)";

let limitUntil = 0;
let limitDetail = "";

const TOOLS = [
  {
    name: "ask_gemini",
    description:
      "Envia um pedido ao Gemini (Antigravity CLI, conta Google AI Ultra do usuario) e devolve a resposta em texto. " +
      "Bom para propostas de design, layout, UI, paleta, componentes, segunda opiniao e leitura de muito conteudo. " +
      "Por padrao roda em modo 'plan': le os arquivos do 'cwd' mas nao edita. Os modos que editam so funcionam se o usuario liberou. " +
      "Se a resposta trouxer LIMITE, a cota do Gemini acabou: nao chame de novo, faca voce mesmo ou use outra IA.",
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

function limitMessage() {
  const until = new Date(limitUntil).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  return (
    `LIMITE: a cota do Gemini (agy) acabou${limitDetail ? ` (${limitDetail})` : ""}. ` +
    `NAO chame ask_gemini de novo nesta conversa (bloqueado ate ${until}): faca voce mesmo ou delegue para outra IA conectada.`
  );
}

function limitLine(s) {
  const line = String(s || "")
    .split(/\r?\n/)
    .find((l) => LIMIT.test(l));
  return line ? line.trim().slice(0, 160) : "";
}

// Junta a configuração do usuário (modelo, pastas confiáveis, regras) com a regra de escrita,
// para a sessão funcionar igual se o agy tratar --settings como sobreposição ou como substituição.
function writeSettingsFile() {
  let base = {};
  try {
    const raw = JSON.parse(readFileSync(USER_SETTINGS, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) base = raw;
  } catch {}
  const perms = base.permissions && typeof base.permissions === "object" ? { ...base.permissions } : {};
  const allow = Array.isArray(perms.allow) ? perms.allow.slice() : [];
  if (!allow.includes(WRITE_RULE)) allow.push(WRITE_RULE);
  const dir = join(tmpdir(), "apotheosys");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `agy-settings-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ ...base, permissions: { ...perms, allow } }), { mode: 0o600 });
  return file;
}

// plan: só lê. accept-edits: edita arquivos com a regra write_file liberada, sem terminal.
// auto (só com acesso total): pula as permissões, porque o modo auto não existe em toda conta.
function agyArgs({ mode, access, body, timeout, model, effort, addDirs, settingsFile }) {
  // ALLOWED_MODES só deixa chegar "auto" com acesso auto ou total; a checagem dupla é defesa
  const skip = mode === "auto" && access === "full";
  const args = ["-p", body, "--output-format", "text"];
  if (skip) args.push("--dangerously-skip-permissions");
  else args.push("--mode", mode === "auto" ? "plan" : mode);
  if (settingsFile) args.push("--settings", settingsFile);
  args.push("--print-timeout", `${timeout}s`);
  (addDirs || []).forEach((d) => args.push("--add-dir", d));
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  return args;
}

async function askGemini(a, ctx) {
  if (!a.prompt || typeof a.prompt !== "string") return text("Falta o 'prompt'.", true);
  if (limitUntil > Date.now()) return text(limitMessage(), true);
  const cwd = resolveCwd(a.cwd);
  const model = safeOption(a.model, "model");
  const effort = safeOption(a.effort, "effort");
  if (effort && !["low", "medium", "high", "xhigh", "max"].includes(effort)) return text(`Esforço inválido: ${effort}.`, true);
  const timeout = clampTimeout(a.timeout_seconds, DEFAULT_TIMEOUT_S);
  const access = accessLevel();
  const allowed = ALLOWED_MODES[access] || ["plan"];
  const rawMode = a.mode || "plan";
  if (!["plan", "edit", "accept-edits", "auto"].includes(rawMode)) return text(`Modo inválido: ${rawMode}. Use plan, edit, accept-edits ou auto.`, true);
  const wanted = rawMode === "edit" ? "accept-edits" : rawMode;
  const mode = allowed.includes(wanted) ? wanted : wanted === "auto" && allowed.includes("accept-edits") ? "accept-edits" : "plan";
  const downgraded = mode === "plan" && wanted !== "plan";
  const skipping = mode === "auto";
  const guard = skipping
    ? ""
    : "IMPORTANTE: NAO rode comandos de terminal/shell (sao bloqueados no modo headless e a sessao termina sem resposta). " +
      "Use apenas as ferramentas de ler, listar, buscar e editar arquivos.\n\n";
  let body = guard + a.prompt + (downgraded ? "\n\n[O usuario nao liberou edicao agora: so leia e proponha.]" : "");
  let spill = null;
  let settingsFile = null;
  const viaCmd = proc.resolveCommand(AGY).viaCmd;
  try {
    if (body.length > MAX_ARG || (viaCmd && /[\r\n]/.test(body))) {
      const dir = join(tmpdir(), "apotheosys");
      mkdirSync(dir, { recursive: true });
      spill = join(dir, `pedido-${randomUUID()}.md`);
      writeFileSync(spill, body, { mode: 0o600 });
      body = `${guard}O pedido completo esta no arquivo ${spill}. Leia o arquivo inteiro e siga o que ele pede.`.replace(/\r?\n+/g, " ").trim();
    }
    if (mode === "accept-edits") settingsFile = writeSettingsFile();
    const args = agyArgs({ mode, access, body, timeout, model, effort, addDirs: validAddDirs(), settingsFile });
    ctx.progress("Gemini trabalhando");
    const r = await runChild(AGY, args, { cwd, timeoutMs: (timeout + 30) * 1000, ctx });
    if (r.cancelled) return text("Cancelado.", true);
    if (r.timedOut) return text(`Tempo esgotado (${timeout + 30}s).\n${r.out}\n${r.err}`.trim(), true);
    if (r.spawnError) return text(`Falha ao iniciar o agy (${AGY}): ${r.err}`, true);
    const out = r.out.trim();
    const all = `${r.out}\n${r.err}`;
    const errTail = r.err.trim().slice(-1500);
    // uma resposta longa e bem-sucedida pode falar de "rate limit" no próprio conteúdo: aí só vale o stderr
    const limitSource = r.code !== 0 || out.length < 400 ? all : r.err;
    if (LIMIT.test(limitSource)) {
      limitUntil = Date.now() + LIMIT_COOLDOWN_MS;
      limitDetail = limitLine(limitSource);
      return text(`${limitMessage()}${out ? `\n\nO que veio antes do limite:\n${out}` : ""}`, true);
    }
    const modeOff = all.match(MODE_UNAVAILABLE);
    const modeNote = modeOff ? `[O agy avisou que o modo "${modeOff[1]}" não existe nesta conta e rodou no modo padrão.]\n\n` : "";
    if (DENIED.test(all)) {
      const why =
        mode === "plan"
          ? "o modo plan não grava nada"
          : "o agy headless negou a permissão de escrita (não dá para perguntar ao usuário sem janela)";
      const fix =
        mode === "plan"
          ? ""
          : access === "auto" || access === "full"
            ? ' Tente de novo com mode "auto" ou faça a edição com outra IA.'
            : " Para o Gemini editar sozinho o usuário precisa liberar acesso auto ou total; por ora faça a edição com outra IA a partir da proposta.";
      if (mode === "plan" && out) return text(`${modeNote}${out}\n\n[Aviso: o Gemini tentou gravar arquivos, mas ${why}.]`);
      return text(`${modeNote}O Gemini NAO alterou arquivos: ${why}.${fix}${out ? `\n\nResposta dele:\n${out}` : ""}\n${errTail}`.trim(), true);
    }
    if (r.code === 0 && out) {
      const prefix = downgraded ? `[Rodei em modo plan: o usuário não liberou "${rawMode}".]\n\n` : "";
      return text(prefix + modeNote + out);
    }
    if (r.code === 0) return text(`${modeNote}O agy terminou sem nenhuma resposta (código 0, saída vazia). Trate como falha: nada foi confirmado.\n${errTail}`.trim(), true);
    const hint = /auth|login|sign in|credential/i.test(all) ? "\n\nO agy parece nao estar logado. Peca ao usuario para conectar o Gemini no Apotheosys." : "";
    return text(`agy saiu com codigo ${r.code}.\n${modeNote}${out}\n${errTail}${hint}`.trim(), true);
  } finally {
    [spill, settingsFile].forEach((f) => {
      if (!f) return;
      try {
        unlinkSync(f);
      } catch {}
    });
  }
}

serve({ name: "gemini-agy", tools: TOOLS, maxConcurrent: 3, call: (name, args, ctx) => askGemini(args, ctx) });
