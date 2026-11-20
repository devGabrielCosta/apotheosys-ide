import { createRequire } from "node:module";
import readline from "node:readline";

const require = createRequire(import.meta.url);
const { MemoryStore, SkillsStore } = require("../knowledge.js");

const CWD = process.env.APO_CWD || process.cwd();
const memory = new MemoryStore(process.env.APO_STORAGE || CWD);
const skills = new SkillsStore();
const disabledSkills = (process.env.APO_DISABLED_SKILLS || "").split("|").filter(Boolean);
const memoryOn = process.env.APO_MEMORY !== "0";
const autoSave = process.env.APO_MEMORY_AUTOSAVE !== "0";
const skillsOn = process.env.APO_SKILLS !== "0";

const TOOLS = [];
if (memoryOn) {
  TOOLS.push(
    {
      name: "memory_search",
      description:
        "Busca na memória de longo prazo do usuário (preferências, decisões, fatos dos projetos). Use antes de tarefas que dependam de " +
        "algo que o usuário já disse ou decidiu. Busque por palavras-chave e/ou etiquetas.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Palavras-chave do que você procura." },
          tags: { type: "array", items: { type: "string" }, description: "Etiquetas exatas (veja memory_topics)." },
          limit: { type: "number", description: "Máximo de resultados (padrão 6)." },
        },
      },
    },
    {
      name: "memory_topics",
      description: "Lista as etiquetas (tópicos) da memória com a contagem de cada uma, para saber o que dá para buscar.",
      inputSchema: { type: "object", properties: {} },
    }
  );
  if (autoSave)
    TOOLS.push({
      name: "memory_save",
      description:
        "Guarda algo durável na memória: preferência do usuário, decisão tomada, fato importante do projeto, lição aprendida. " +
        "NÃO guarde coisas temporárias da tarefa atual. scope 'global' = vale para todos os projetos (ex.: preferências pessoais); " +
        "'project' = só deste projeto. Use etiquetas curtas e diga em que contexto a memória é útil.",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "A memória, numa frase clara e autossuficiente." },
          tags: { type: "array", items: { type: "string" }, description: "2 a 6 etiquetas curtas, sem acento, com hífen." },
          context: { type: "string", description: "Em que situação essa memória vai ser útil." },
          scope: { type: "string", enum: ["global", "project"] },
        },
        required: ["text", "tags", "scope"],
      },
    });
}
if (skillsOn)
  TOOLS.push({
    name: "skill_load",
    description: "Carrega as instruções completas de uma skill da lista que você recebeu. Use quando a tarefa bater com a descrição da skill.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  });

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const text = (t, isError) => ({ content: [{ type: "text", text: t }], isError: !!isError });

function call(name, a) {
  if (name === "memory_search") {
    const found = memory.search(CWD, { query: a.query || "", tags: a.tags, limit: a.limit || 6, minScore: 0.5, touch: true });
    if (!found.length) return text("Nada encontrado na memória para isso.");
    return text(found.map((m) => `- [${m.scope === "project" ? "projeto" : "global"}] ${m.text}\n  etiquetas: ${(m.tags || []).join(", ")}${m.context ? `\n  útil quando: ${m.context}` : ""}`).join("\n"));
  }
  if (name === "memory_topics") {
    const t = memory.topics(CWD);
    return text(t.length ? t.map((x) => `${x.tag} (${x.count})`).join(", ") : "A memória está vazia.");
  }
  if (name === "memory_save") {
    const m = memory.save(CWD, { text: a.text, tags: a.tags, context: a.context, scope: a.scope, source: "ia" });
    return text(m.merged ? "Já existia uma memória parecida; atualizei ela." : "Memória guardada.");
  }
  if (name === "skill_load") {
    if (disabledSkills.includes(a.name)) return text(`A skill "${a.name}" está desligada pelo usuário.`, true);
    const s = skills.load(CWD, a.name);
    return s ? text(s) : text(`Não achei a skill "${a.name}".`, true);
  }
  throw new Error(`Ferramenta desconhecida: ${name}`);
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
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
  if (method === "initialize")
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "apotheosys", version: "1.0.0" } } });
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  if (method === "tools/call") {
    try {
      return send({ jsonrpc: "2.0", id, result: call(params?.name, params?.arguments || {}) });
    } catch (e) {
      return send({ jsonrpc: "2.0", id, result: text(e.message, true) });
    }
  }
  return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Método não suportado: ${method}` } });
});
