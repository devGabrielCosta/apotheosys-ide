# Apotheosys: arquitetura

Chat no VS Code que usa Claude e Gemini juntos, com um orquestrador que decide quando vale criar
agente, e um gerenciador de contexto que entrega a cada agente só o que ele precisa.

## Princípios

1. **O orquestrador pensa, os agentes fazem.** O chat principal nunca enche de log, leitura de
   arquivo ou saída de comando. Isso fica na trilha do agente. Pro orquestrador volta só um resumo.
2. **Agente custa caro.** Cada agente começa do zero e precisa reconstruir o contexto. Só cria
   quando o ganho paga esse custo (ver "Triagem").
3. **Contexto é montado, não herdado.** Agente não recebe o histórico do chat. Recebe um *pacote*:
   objetivo, critério de pronto, os trechos que importam e as regras do projeto.
4. **Cada modelo no que é melhor.** Claude para código e raciocínio longo com ferramentas. Gemini
   para contexto gigante (1M tokens), visão e design. Um revisa o outro.
5. **Tudo visível.** Dá pra ver o que cada agente recebeu, o que fez e quanto gastou.

## Visão geral

```
 Você ─► Chat (webview)
           │
           ▼
   ┌──────────────────┐    triagem (modelo rápido, saída em JSON)
   │   Orquestrador   │──► responder direto │ fazer sozinho │ delegar
   └──────────────────┘
      │          ▲  só o resumo volta
      │ pacote   │
      ▼          │
   ┌──────────────────┐   ┌───────────────────┐
   │ Agente (trilha)  │◄──│ Corretor de       │◄── arquivos, decisões,
   │ claude │ gemini  │   │ contexto (broker) │    memória, resultados
   └──────────────────┘   └───────────────────┘
      │
      ▼
   Motores: ClaudeEngine (claude -p stream-json)  │  GeminiEngine (agy acp)
```

## 1. Motores

Uma interface única, dois adaptadores. A UI só conhece os eventos normalizados.

```ts
interface Engine {
  id: 'claude' | 'gemini';
  start(opts: { cwd: string; model?: string; systemAppend?: string; mode?: string }): Promise<void>;
  prompt(blocks: Block[]): AsyncIterable<EngineEvent>; // text, thought, tool, permission, usage, done
  cancel(): void;
  dispose(): void;
}
```

| Motor | Como roda | Login | Observação |
|---|---|---|---|
| Gemini | `agy acp` (JSON-RPC no stdio) | conta Google AI Ultra | já funciona na v0.1 |
| Claude | `claude.exe -p --input-format stream-json --output-format stream-json` | assinatura do Claude Code | binário vem junto da extensão do Claude Code; permissões via `--permission-prompt-tool` |

Os dois usam as assinaturas que você já paga. Nada de chave de API.

## 2. Registro de agentes

Os agentes já existem em `.claude/agents/*.md` (frontend, design-system, qa, seo, de-claude-design...).
O Apotheosys lê esses mesmos arquivos, então um agente serve no Claude Code e aqui. O frontmatter
ganha campos opcionais:

```yaml
---
name: design-system
description: Define e mantém tokens e primitivos...
engine: gemini            # claude | gemini | auto
model: gemini-4-argon     # opcional
needs: [tokens, componentes, regras-de-marca]   # tipos de contexto que ele pede
returns: [arquivos-alterados, decisoes]         # formato do resultado
budget: 60k               # teto de tokens do pacote
---
```

O registro guarda estatísticas por agente (taxa de sucesso, tokens, tempo). O orquestrador usa isso
pra escolher.

## 3. Triagem: vale criar agente?

Cada pedido passa por um modelo rápido (Gemini Flash ou Haiku), que devolve JSON:

```json
{
  "rota": "delegar",
  "porque": "mexe em 3 telas independentes e precisa de revisão visual",
  "agentes": [
    { "papel": "frontend", "motor": "claude", "objetivo": "...", "precisa": ["src/pages/Home.tsx", "tokens"], "entrega": "diff + resumo" },
    { "papel": "gemini-design-review", "motor": "gemini", "depende_de": [0] }
  ]
}
```

Regras da triagem (pontuação simples, ajustável):

| Sinal | Aponta para |
|---|---|
| Pergunta, explicação, mudança pequena num arquivo | responder direto / fazer sozinho |
| Vai ler muita coisa só pra achar uma resposta (exploração) | agente: o lixo da busca fica com ele |
| Partes independentes que podem rodar em paralelo | um agente por parte |
| Precisa de especialidade ou de outro modelo (design → Gemini) | agente especialista |
| Precisa de verificação independente | agente revisor, de preferência no outro modelo |
| Tarefa curta onde explicar custa mais que fazer | **não** criar agente |

Modo de autonomia (configurável): **mostrar o plano e esperar OK** (padrão), ou **executar direto**
quando a confiança da triagem for alta.

## 4. Corretor de contexto

"O que o agente precisa vai pra ele, o lixo não."

- **Banco de contexto** por conversa: itens com `id`, tipo (trecho de arquivo, decisão, preferência,
  resultado de agente, erro), origem, tamanho em tokens, validade e `fixado`.
- **Montagem do pacote**: objetivo + critério de pronto + itens que o agente pede (`needs`) e que
  a triagem apontou + resumo das regras do projeto (CLAUDE.md) + teto de tokens. Se passar do teto,
  corta pelos menos relevantes e resume o que sobrar.
- **Resultado estruturado** de todo agente: `{ resumo, arquivos, achados, perguntas }`. O resumo
  vira item no banco. A saída bruta fica só na trilha do agente.
- **Coleta de lixo**: saída de ferramenta grande é resumida, itens velhos expiram, arquivo que mudou
  invalida o trecho antigo.
- **Bibliotecário Gemini**: quando precisa entender muita coisa (o repo inteiro, um PDF grande), o
  Gemini lê tudo com o contexto de 1M e devolve um pacote compacto para o Claude trabalhar.
- **Memória do projeto** em `.apotheosys/` (decisões, preferências), versionável no git.

## 5. Padrões Claude + Gemini

- **Faz e revisa**: um implementa, o outro revisa. O revisor recebe só o diff e o objetivo.
- **Corrida**: os dois respondem o mesmo pedido, você vê lado a lado e escolhe ou mescla.
- **Plano cruzado**: um planeja, o outro critica o plano antes de qualquer edição.
- **Bibliotecário**: Gemini resume muito contexto, Claude age em cima do resumo.

## 6. Paralelismo seguro (worktree sem gastar rios de token)

Agentes que editam ao mesmo tempo trabalham cada um numa **git worktree** própria. Agente só de
leitura roda direto no workspace. O que mantém isso barato:

1. **A cópia não custa token.** `git worktree add` é git puro, local. Token só se gasta com o que o
   modelo lê ou escreve.
2. **Agente nasce enxuto.** Processo com `--tools` restrito, `--strict-mcp-config` e
   `--disable-slash-commands`: medido aqui, 9k tokens de partida contra 45k do Claude completo.
   O orquestrador, com o que ele precisa, nasce com 20k contra 40k.
3. **Pacote, não histórico.** O agente recebe objetivo, critério de pronto e caminhos. Ele mesmo
   lê só os arquivos que precisa.
4. **Volta só o resumo.** RESUMO, ARQUIVOS, PENDÊNCIAS + `git diff --stat`. O orquestrador não
   relê os arquivos que o agente mexeu.
5. **Quem junta é o git, não o modelo.** Merge automático. O modelo só vê os trechos em conflito,
   e só se houver conflito.
6. **Revisor vê só o diff.** Nunca o arquivo inteiro nem a conversa.
7. **Cache de prompt.** Regras do projeto e prompt do orquestrador ficam no começo, iguais para
   todos: depois da primeira vez são lidos do cache, a uma fração do preço.
8. **Modelo certo pro serviço.** Tarefa mecânica vai pro modelo barato (Haiku, Flash). Opus fica
   para orquestrar e para o que é difícil.
9. **node_modules por junção.** A worktree aponta para o node_modules da principal em vez de
   reinstalar (economiza tempo e disco, não token, mas evita agente rodando `npm install`).

## 7. Interface

- **Chat principal** com o orquestrador e o cartão de plano (aprovar, editar, rodar).
- **Trilhas de agentes**: abas ou cartões com status, motor, tokens e tempo. Clicando, abre o log completo.
- **Inspetor de contexto**: mostra o pacote exato que cada agente recebeu.
- **Fila única de permissões** dos dois motores.
- **Medidor de uso** por motor (as assinaturas têm limite).

## 8. Código

Com o crescimento, passa a ser TypeScript + esbuild no lado da extensão e React + Vite na webview
(mesma stack do site).

```
src/
  engines/      claude.ts, gemini.ts, events.ts
  orchestrator/ triage.ts, planner.ts, runner.ts
  context/      store.ts, packet.ts, gc.ts
  agents/       registry.ts (lê .claude/agents), stats.ts
  workspace/    worktrees.ts, permissions.ts
webview/        React: Chat, PlanCard, AgentLanes, ContextInspector
```

## Decisões (20/11/2026)

- **O seletor de baixo escolhe o orquestrador**, não "a IA", com a lista completa de modelos das
  IAs conectadas (Claude: Opus, Sonnet, Haiku, Fable; Gemini: tudo que o `agy models` devolve).
  Claude Opus é o padrão. Qualquer um orquestra: Claude delega pro Gemini via `ask_gemini`, Gemini
  delega pro Claude via `ask_claude` (`mcp/claude-bridge.mjs`).
- **Contas (v0.3)**: `providers.js` detecta se cada CLI está instalada e logada (`claude auth status`,
  `agy models`). Só aparece o que está conectado. Conectar abre o login da CLI no terminal e a aba
  fica conferindo até entrar. Para acrescentar uma IA nova, basta um item em `PROVIDERS`.
- **Seletor de autonomia**: Perguntar antes (padrão), Automático, Só planejar. No Claude vira
  `--permission-mode` (manual, auto, plan) e uma marca `[autonomia: X]` na próxima mensagem. No
  Gemini vira o modo do agy (default, auto, plan).
- **Worktree sempre** para agentes que editam em paralelo.
- **Ponte Claude → Gemini** pelo MCP `ask_gemini` (empacotado na extensão em `mcp/gemini-agy.mjs`).
- Por enquanto segue em JavaScript puro, sem build. Migra para TS + React quando a UI das trilhas
  de agente crescer.

## Fases

| Fase | Entrega | Status |
|---|---|---|
| 0 | Chat do Gemini na barra lateral | feito (v0.1) |
| 1 | Camada de motores, Claude orquestrador, seletores de orquestrador e autonomia, ponte para o Gemini, logo | feito (v0.2), falta TS/React e histórico do Claude |
| 1.5 | Seletor de orquestrador estilo Claude Code (modelos simplificados + esforço), fluxograma de agentes no chat, painel de uso (contexto, limites 5h/semana, tokens, custo equivalente) | feito (v0.4) |
| 2 | Registro de agentes + chamar agente na mão (`@frontend ...`) com trilha própria e resultado estruturado | |
| 3 | Corretor de contexto + inspetor | |
| 4 | Orquestrador com triagem automática e plano aprovável | |
| 5 | Padrões cruzados (revisão, corrida, bibliotecário), worktrees paralelas, métricas por agente | |
