'use strict';
const { run } = require('./providers');

function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function askClaude(exe, prompt) {
  const r = await run(
    exe,
    ['-p', prompt, '--model', 'haiku', '--output-format', 'json', '--strict-mcp-config', '--disable-slash-commands', '--tools', '', '--no-session-persistence'],
    120000
  );
  const outer = extractJson(r.out);
  if (!outer) throw new Error((r.err || r.out || 'sem resposta').trim().slice(-300));
  if (outer.is_error) throw new Error(String(outer.result || 'erro do Claude').slice(0, 300));
  return extractJson(outer.result);
}

async function askGemini(exe, prompt) {
  const r = await run(exe, ['-p', prompt, '--output-format', 'text', '--mode', 'plan', '--model', 'gemini-3.8-flash-low', '--print-timeout', '100s'], 120000);
  return extractJson(r.out);
}

async function quickAI(prompt, { claudeExe, agyExe }) {
  const errors = [];
  if (claudeExe) {
    try {
      const j = await askClaude(claudeExe, prompt);
      if (j) return j;
    } catch (e) {
      errors.push('Claude: ' + e.message);
    }
  }
  if (agyExe) {
    try {
      const j = await askGemini(agyExe, prompt);
      if (j) return j;
    } catch (e) {
      errors.push('Gemini: ' + e.message);
    }
  }
  throw new Error(errors.join(' | ') || 'nenhuma IA disponível para validar');
}

function validateRulePrompt(text, existing) {
  const list = existing.length ? existing.map((r, i) => `${i + 1}. ${r.text}`).join('\n') : '(nenhuma)';
  return `Você valida regras que um usuário quer impor aos agentes de IA de programação que trabalham para ele.

Regra proposta: """${text}"""

Regras já ativas:
${list}

Uma regra é VÁLIDA quando é uma instrução clara, aplicável e verificável sobre como os agentes devem trabalhar, escrever, responder ou se comportar.
É INVÁLIDA quando é vaga a ponto de não dar para aplicar, é uma pergunta ou pedido de tarefa (e não uma regra), pede algo perigoso ou ilegal, ou contradiz diretamente uma regra já ativa.
Se for válida, reescreva de forma curta e clara, no imperativo, em português do Brasil, mantendo exatamente a intenção do usuário.

Escolha também a categoria que melhor descreve a regra, entre: ${RULE_CATEGORIES.join(', ')}.

Responda SOMENTE com JSON, sem texto fora dele:
{"valida": true|false, "motivo": "uma frase curta", "regra": "texto reescrito (vazio se inválida)", "categoria": "uma das categorias", "conflita_com": [números das regras em conflito]}`;
}

const RULE_CATEGORIES = ['Escrita', 'Código', 'Git', 'Testes', 'Segurança', 'Design', 'Comunicação', 'Fluxo de trabalho', 'Outros'];

function rulesReviewPrompt(rules) {
  return `Você revisa o conjunto de regras que um usuário impõe aos agentes de IA de programação que trabalham para ele.

Regras ativas (numeradas; "projeto" vale só no projeto atual e tem prioridade sobre "global"):
${rules.map((r, i) => `${i + 1}. [${r.scope === 'project' ? 'projeto' : 'global'}] ${r.text}`).join('\n')}

Aponte só problemas reais:
- "conflito": duas regras que mandam fazer coisas incompatíveis ou opostas. Aponte mesmo quando a prioridade (projeto acima de global) já decidiria quem vence: o usuário quer saber
  que elas brigam, para decidir se mantém as duas
- "redundante": regras que dizem a mesma coisa (dá para juntar)
- "vaga": regra que um agente não consegue aplicar ou verificar
Para cada problema, sugira uma correção concreta em português do Brasil, sem travessão. Se estiver tudo bem, devolva a lista vazia.

Responda SOMENTE com JSON:
{"problemas": [{"tipo": "conflito|redundante|vaga", "regras": [números], "explicacao": "frase curta", "sugestao": "texto da regra corrigida ou o que fazer"}]}`;
}

function tagMemoryPrompt(text, topics) {
  return `Você organiza a memória de longo prazo de um assistente de programação.

Memória a guardar: """${text}"""

Etiquetas que já existem (reaproveite quando fizer sentido): ${topics.slice(0, 60).join(', ') || '(nenhuma)'}

Gere de 2 a 6 etiquetas curtas (minúsculas, sem acento, palavras ligadas por hífen) que ajudem a achar essa memória depois,
e uma frase curta dizendo em que situação ela é útil.

Responda SOMENTE com JSON:
{"etiquetas": ["..."], "contexto": "..."}`;
}

function draftSkillPrompt(text) {
  return `Você escreve "skills" para agentes de IA de programação: instruções reutilizáveis que o agente carrega quando a tarefa pede.

O usuário descreveu a skill assim: """${text}"""

Escreva:
- nome: curto, minúsculo, com hífens (ex.: revisar-acessibilidade)
- descricao: uma frase dizendo O QUE a skill faz e QUANDO usar (é o que o orquestrador lê para decidir)
- instrucoes: o passo a passo em Markdown, direto, em português do Brasil, sem travessão

Responda SOMENTE com JSON:
{"nome": "...", "descricao": "...", "instrucoes": "..."}`;
}

module.exports = { quickAI, validateRulePrompt, tagMemoryPrompt, draftSkillPrompt, extractJson, rulesReviewPrompt, RULE_CATEGORIES };
