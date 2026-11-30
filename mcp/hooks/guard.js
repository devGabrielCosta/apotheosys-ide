'use strict';
// Guarda de economia do Claude Code (hook PreToolUse, passado por --settings).
//
// As regras de economia do prompt ("não leia pelo terminal", "arquivo grande só em trechos",
// "não releia", "delegue acima de ~10 leituras", "nada de brain/transcripts", "diff com --stat")
// eram só texto: a IA podia descumprir sem nada impedir. Aqui elas viram código: a chamada é
// negada com o motivo e o jeito certo de fazer, e a IA segue por esse caminho.
//
// Nunca trava o trabalho: qualquer erro aqui libera a ferramenta (sem saída = permitido).
// Estado por sessão em %TEMP%/apotheosys-guard/<session_id>.json.
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_LINES = Number(process.env.APO_GUARD_MAX_LINES) || 800;
const MAX_READS = Number(process.env.APO_GUARD_MAX_READS) || 12;
const BIG_BYTES = 24 * 1024;
const BINARY = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|7z|exe|dll|woff2?|ttf|mp[34]|wav|ipynb)$/i;
const PRIVATE = /\.gemini[\\/]antigravity-cli[\\/]brain|[\\/]brain[\\/][0-9a-f-]{36}|transcript\.jsonl|[\\/]\.claude[\\/]projects[\\/][^\s"']+\.jsonl/i;

function deny(reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}

function stateFile(sessionId) {
  const dir = path.join(os.tmpdir(), 'apotheosys-guard');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${String(sessionId || 'sem-sessao').replace(/[^\w-]/g, '')}.json`);
}

function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { turn: null, count: 0, warned: false, reads: {} };
  }
}

function saveState(file, st) {
  // não deixa crescer sem fim numa sessão longa
  const keys = Object.keys(st.reads || {});
  if (keys.length > 400) keys.slice(0, keys.length - 400).forEach((k) => delete st.reads[k]);
  fs.writeFileSync(file, JSON.stringify(st));
}

function countLines(file) {
  const buf = fs.readFileSync(file);
  let n = 1;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
  return n;
}

// ---------- terminal: ler ou buscar arquivos por comando ----------
const READERS = /^(?:sudo\s+)?(cat|type|get-content|gc|more|less|grep|egrep|fgrep|rg|select-string|sls|findstr|sed|awk)\b/i;

function limitedProducer(cmd, tool) {
  const t = tool.toLowerCase();
  if (/(^|\s)>{1,2}\s*[^&\s]/.test(cmd.replace(/2>&1/g, ''))) return true; // escreve em arquivo
  if (/<<\s*['"]?\w+/.test(cmd)) return true; // heredoc
  if ((t === 'get-content' || t === 'gc') && /-(totalcount|head|tail|first|last)\b/i.test(cmd)) return true;
  if (/^(grep|egrep|fgrep|rg)$/.test(t) && /(\s-[a-z]*[clqm]\b|\s-m\s*\d|--max-count|--count|--files-with-matches|--files\b|--quiet)/i.test(cmd)) return true;
  if ((t === 'select-string' || t === 'sls') && /-(list|quiet)\b/i.test(cmd)) return true;
  if (t === 'sed' && /-n\s+['"]?\d+(,\d+)?p/.test(cmd)) return true; // um intervalo de linhas
  // "type node" no bash é consulta de comando, não leitura de arquivo
  if (t === 'type' && !/[\\/.]/.test(cmd.replace(/^\S+\s*/, ''))) return true;
  return false;
}

function checkShell(command) {
  const cmd = String(command || '');
  if (PRIVATE.test(cmd)) return 'Não leia conversas internas das IAs (pastas brain e transcripts): é muito texto e não ajuda a tarefa. Se precisar do que um agente fez, peça o resumo a ele.';
  for (const stmt of cmd.split(/;|&&|\|\||\r?\n/)) {
    const parts = stmt.split(/(?<!\|)\|(?!\|)/).map((x) => x.trim());
    const producer = parts[0] || '';
    const piped = parts.length > 1;
    const m = producer.match(READERS);
    if (m && !piped && !limitedProducer(producer, m[1])) {
      return 'Para ler ou buscar em arquivos, use as ferramentas Read (com offset e limit), Grep e Glob, e não o terminal: elas devolvem o resultado cortado e custam muito menos. Use o terminal para rodar programas, testes e builds.';
    }
    if (/\bgit\s+(?:-C\s+\S+\s+)?(diff|show)\b/i.test(producer) && !piped && !/--(stat|shortstat|name-only|name-status|numstat|quiet|exit-code)\b/.test(producer) && !/\s--\s+\S/.test(producer)) {
      return 'Diff inteiro pode ser enorme. Rode primeiro "git diff --stat" para ver o que mudou e depois "git diff -- <arquivo>" só do que você precisa.';
    }
  }
  return null;
}

function main(input) {
  const j = JSON.parse(input || '{}');
  if (j.hook_event_name && j.hook_event_name !== 'PreToolUse') return;
  const tool = String(j.tool_name || '');
  const ti = j.tool_input || {};
  const mainAgent = !j.agent_id;

  if (tool === 'Bash' || tool === 'PowerShell') {
    const why = checkShell(ti.command);
    if (why) deny(why);
    return;
  }
  if (tool !== 'Read' && tool !== 'Grep' && tool !== 'Glob') return;
  const target = String(ti.file_path || ti.path || '');
  if (target && PRIVATE.test(target)) {
    deny('Não leia conversas internas das IAs (pastas brain e transcripts): é muito texto e não ajuda a tarefa. Se precisar do que um agente fez, peça o resumo a ele.');
    return;
  }

  const file = stateFile(j.session_id);
  const st = loadState(file);
  // contador por pedido do usuário (prompt_id muda a cada pedido); só o orquestrador conta
  if (mainAgent) {
    if (st.turn !== (j.prompt_id || null)) {
      st.turn = j.prompt_id || null;
      st.count = 0;
      st.warned = false;
    }
    st.count++;
    if (st.count > MAX_READS && !st.warned) {
      st.warned = true;
      saveState(file, st);
      deny(`Este pedido já passou de ${MAX_READS} leituras e buscas no orquestrador. Delegue o resto da exploração a um agente (Task) com um pacote enxuto (objetivo, arquivos, critério de pronto) e peça a resposta resumida. Se for só mais uma leitura pontual, pode repetir esta chamada.`);
      return;
    }
  }

  if (tool === 'Read' && target && !BINARY.test(target)) {
    let stat = null;
    try {
      stat = fs.statSync(target);
    } catch {}
    if (stat && stat.isFile()) {
      const whole = ti.offset == null && ti.limit == null;
      if (whole && stat.size > BIG_BYTES && stat.size < 20 * 1024 * 1024) {
        const lines = countLines(target);
        if (lines > MAX_LINES) {
          saveState(file, st);
          deny(`"${path.basename(target)}" tem ${lines} linhas. Ache o trecho com Grep (com -n) e leia só ele com Read usando offset e limit (80 a 150 linhas). Se precisar mesmo do arquivo todo, peça a um agente (Task) que leia e resuma.`);
          return;
        }
      }
      // releitura do mesmo trecho sem mudança: nega uma vez; se insistir, libera
      if (mainAgent) {
        const key = `${path.resolve(target).toLowerCase()}|${ti.offset || 0}|${ti.limit || 0}`;
        const prev = st.reads[key];
        if (prev && prev.mtime === stat.mtimeMs && !prev.denied) {
          prev.denied = true;
          saveState(file, st);
          deny(`Você já leu este trecho de "${path.basename(target)}" e ele não mudou desde então: use o que já tem no contexto. Se ele não estiver mais no contexto (depois de uma compactação, por exemplo), repita a chamada que eu libero.`);
          return;
        }
        st.reads[key] = { mtime: stat.mtimeMs, denied: false };
      }
    }
  }
  saveState(file, st);
}

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    try {
      main(input);
    } catch {
      // erro no guarda nunca bloqueia: sem saída, a ferramenta segue
    }
  });
}

module.exports = { checkShell, main, PRIVATE };
