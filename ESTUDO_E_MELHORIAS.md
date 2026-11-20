# Estudo de Funcionamento e Plano de Evolução do Apotheosys (v1.2.0 -> v2.0)

Documento técnico e estratégico focado exclusivamente no **Apotheosys** (`M:/Code/Pessoal/apotheosys-vscode`), reunindo o diagnóstico completo da v1.2.0 (núcleo, orquestração, engines, servidores MCP e UI) e um plano priorizado para transformar a extensão em uma máquina de eficiência, previsibilidade e resultado.

---

## 1. Como o Apotheosys v1.2.0 funciona hoje

### Arquitetura em três camadas
1. **Núcleo e orquestração:** `extension.js` (`ApotheosysProvider`) coordena ciclo de vida das engines, permissões, cotas (`limits.js`), provedores (`providers.js`), base de conhecimento (`knowledge.js`), histórico (`sessions.js`), chamadas auxiliares (`ai-quick.js`, `usage-insights.js`) e o prompt dinâmico (`orchestrator/prompt.js`).
2. **Engines e bridges MCP:**
   - Comunicação local via stdio sem API keys externas: Claude via `stream-json` (`engines/claude.js`) e Gemini/GPT via protocolo ACP JSON-RPC 2.0 (`engines/acp.js`, `engines/gemini.js`).
   - Descoberta de binários em `engines/locate.js` e monitoramento de subagentes Antigravity em `engines/agy-subagents.js`.
   - Quatro servidores MCP stdio próprios rodando com o Node embutido do Electron (`ELECTRON_RUN_AS_NODE=1`): `mcp/apotheosys-server.mjs` (memória e skills) e os bridges `mcp/claude-bridge.mjs`, `mcp/codex-bridge.mjs` e `mcp/gemini-agy.mjs`.
3. **Interface (3 Webviews Vanilla JS/CSS):**
   - Chat principal (`media/main.js`, `media/main.css`) com streaming Markdown, árvore de agentes em SVG, popovers e overlay de configurações.
   - Central / Hub (`hub-view.js`, `media/hub.js`, `media/hub.css`) na barra de atividades.
   - Gerenciador de Regras (`rules-panel.js`, `media/rules.js`, `media/rules.css`) com validação/reescrita por IA e revisão de conflitos.

### Pontos fortes que devem ser preservados
- **Zero dependência de API key e zero bloat:** roda direto sobre assinaturas de CLI locais e protocolo stdio sem dependências pesadas.
- **Failover com continuidade real:** `transcript` + `handoffText()` permitem trocar de IA quando uma cota acaba sem perder o fio da conversa.
- **Divulgação progressiva de conhecimento:** regras entram sempre com hierarquia clara, memórias entram sob demanda e skills expõem apenas nome e descrição até `skill_load`.
- **Segurança visual base:** CSP rígida com `nonce` (sem `unsafe-inline`) em Hub e Regras, e integração limpa aos tokens `--vscode-*`.
- **Transparência do fluxo:** a árvore de agentes em SVG torna visível quem está trabalhando em paralelo e quanto está consumindo.

---

## 2. Como virar uma máquina de eficiência e resultado (Saltos de Produto)

Corrigir bugs mantém o Apotheosys estável; as 10 evoluções abaixo são o que multiplicam a velocidade, a qualidade do código entregue e o aproveitamento das cotas.

### 2.1 Roteamento inteligente por perfil de tarefa e cota (Smart Routing)
- **Situação atual:** o orquestrador recebe uma lista estática de motores disponíveis e tende a usar o mesmo modelo pesado para tudo ou delegar sem critério de custo/velocidade.
- **Proposta:** definir perfis explícitos de execução no prompt e nos bridges:
  - **Camada rápida (leitura, mapeamento, grep, resumo, checagem simples):** modelos Flash / Haiku / mini.
  - **Camada de construção (edição multiarquivo, refatoração, debug complexo):** Sonnet / Pro / Codex.
  - **Camada crítica (arquitetura, revisão final de diff, impasse técnico):** Opus / modelo topo de linha.
- **Ganho direto:** reduz latência de triagem em 3x a 5x e preserva a cota nobre para as etapas que realmente definem o resultado.

### 2.2 Política anti-over-delegation calibrada pelo tamanho real
- **Situação atual:** `orchestrator/prompt.js` empurra a criação de 2 a 4 subagentes em paralelo para quase qualquer pedido de análise, mesmo quando o projeto tem 5 arquivos pequenos.
- **Proposta:** injetar métricas leves do workspace no início da sessão (ex.: número aproximado de arquivos de código e pastas raiz) e calibrar a triagem:
  - Projeto pequeno ou pergunta focada em 1 a 3 arquivos: resolver direto ou com 1 agente.
  - Base média/grande ou frentes realmente independentes (backend, frontend, testes, revisão): paralelizar em 2 a 4 frentes.
- **Ganho direto:** elimina overhead de startup de múltiplos agentes em tarefas simples e economiza cota.

### 2.3 Loop fechado de verificação (Definition of Done automático)
- **Situação atual:** após os subagentes terminarem, o orquestrador geralmente confia no resumo textual deles e devolve a resposta ao usuário.
- **Proposta:** criar um modo configurável **"Verificar antes de entregar"** (ligado por padrão em tarefas de código):
  1. Detecta automaticamente os comandos de validação do projeto (`test`, `typecheck`, `lint`, `build`).
  2. Executa a validação após o último edit.
  3. Aciona um agente revisor enxuto olhando apenas o `git diff` (bugs, regressões, regras do usuário violadas).
  4. Se algo falhar, corrige automaticamente (até 2 ciclos) antes de reportar pronto.
- **Ganho direto:** cai drasticamente a taxa de "pronto, mas não compila / quebrou um teste / esqueceu uma regra".

### 2.4 Repo Map vivo em cache (fim da redescoberta toda conversa)
- **Situação atual:** cada nova conversa gasta de 1 a 2 turnos inteiros descobrindo stack, scripts, pacotes e estrutura do repositório.
- **Proposta:** gerar e cachear um resumo ultracompacto do projeto (stack, gerenciador de pacotes, scripts, pastas principais, convenções detectadas e status git), invalidado apenas quando mudam arquivos raiz (`package.json`, `pyproject.toml`, `build.gradle`, `Cargo.toml`, etc.) ou estrutura de pastas.
- **Ganho direto:** primeira resposta já nasce contextualizada, com menos chamadas de ferramenta e menos tokens queimados.

### 2.5 Paralelismo real de escrita com Git Worktrees gerenciados pela extensão
- **Situação atual:** o prompt sugere worktrees e merge com git, mas depende de cada agente criar, usar e limpar worktrees manualmente (alto risco de sujeira e conflito).
- **Proposta:** oferecer na própria camada do Apotheosys (ou como ferramenta MCP dedicada) criação automática de worktrees temporários por agente escritor, exibição consolidada de `git diff --stat`, e botões de 1 clique no chat: **Aplicar tudo**, **Revisar diff no VS Code** ou **Descartar**.
- **Ganho direto:** edição paralela segura de verdade, sem agentes pisando nos arquivos uns dos outros.

### 2.6 Checkpoints automáticos de rollback ("Desfazer este turno")
- **Situação atual:** quando um turno com acesso total altera vários arquivos de forma indesejada (especialmente em pastas sem git), o usuário precisa desfazer manualmente.
- **Proposta:** antes de cada turno que possa editar arquivos, tirar um snapshot leve dos arquivos tocados (ou commit/stash interno fora do histórico do usuário quando houver git) em `globalStorage`, expondo o botão **"Desfazer alterações deste turno"** no rodapé da resposta.
- **Ganho direto:** aumenta radicalmente a confiança para trabalhar em autonomia `auto` e acesso total.

### 2.7 Steering e fila de mensagens sem cancelar o turno
- **Situação atual:** se o orquestrador está no meio de um fluxo longo e o usuário percebe um detalhe novo, a única opção é cancelar (`Escape`) e perder o trabalho em andamento.
- **Proposta:** permitir digitar e enviar uma nota de ajuste enquanto `busy === true`, escolhendo entre:
  - **Enfileirar para o próximo passo/turno** (roda assim que o atual terminar).
  - **Redirecionar agora** (injeta instrução corretiva no próximo ciclo sem matar subagentes úteis).
- **Ganho direto:** elimina desperdício de tempo e tokens por cancelamentos desnecessários.

### 2.8 Memória realmente inteligente + aprendizado em 1 clique
- **Situação atual:** busca em `knowledge.js` descarta siglas de 2 letras (`ui`, `ts`, `db`, `ia`, `pr`), não usa relevância estatística, não diferencia tipos de memória e exige ação manual para registrar lições.
- **Proposta:**
  - Trocar busca simples por **BM25 local** (poucas linhas de JS, zero dependência) + aceitar termos de 2 letras + sinônimos técnicos.
  - Tipar memórias (`preferencia`, `arquitetura`, `armadilha`, `comando`) com campo de confiança/última confirmação para evitar memórias velhas atrapalhando o modelo.
  - **Detector de aprendizado pós-correção:** quando o usuário corrige o comportamento da IA ou resolve um erro recorrente, oferecer um chip discreto no final do turno: *"Salvar como regra / memória?"* com prévia pronta em 1 clique.
- **Ganho direto:** o Apotheosys fica visivelmente mais certeiro a cada semana de uso no mesmo projeto.

### 2.9 Controle determinístico de subagentes e orçamento de contexto visível
- **Situação atual:** encerrar subagente no Gemini depende de pedir via prompt ao LLM (`engines/gemini.js:225`), bridges MCP não suportam cancelamento e o usuário não vê quanto do contexto está ocupado por regras/memórias/histórico.
- **Proposta:**
  - Cancelamento determinístico por ID de processo nos bridges (`notifications/cancelled` + `killTree`) e controle real no watcher.
  - Barra compacta de **saúde do contexto** no composer (ex.: uso estimado de contexto + botão **"Compactar conversa"** que gera um resumo estruturado preservando decisões, arquivos alterados e pendências, descartando logs verbosos).
  - Botão de **Auditoria do turno** (quais regras, memórias e skills foram injetadas naquele turno) para diagnosticar instantaneamente por que a IA seguiu ou ignorou algo.

### 2.10 Suíte de testes automatizados do próprio Apotheosys (`node:test`)
- **Situação atual:** a extensão evoluiu muito rápido (v0.1.0 até v1.2.0) sem testes unitários automatizados, o que permite regressões silenciosas em cotas, persistência, parsing de reset e MCPs.
- **Proposta:** adicionar testes com `node:test` nativo do Node (zero dependência extra) cobrindo `limits.js`, `knowledge.js`, `sessions.js`, `orchestrator/prompt.js`, `engines/locate.js` e contratos JSON-RPC dos 4 servidores MCP, rodando em script `npm test` antes de empacotar o `.vsix`.

---

## 3. Pacote P0: Segurança e Bugs Críticos (Corrigir Primeiro)

### 3.1 Segurança de execução e processos
1. **Eliminar `shell: true` com prompts/JSON em argumentos (`providers.js:21`, `ai-quick.js:17-31`, `engines/claude.js:116,122,126`, `engines/acp.js:13-14`, `mcp/claude-bridge.mjs:46-68`, `mcp/codex-bridge.mjs:45-57`, `mcp/gemini-agy.mjs:58`):**
   - Passar texto livre do usuário ou LLM para `cmd.exe`/`sh` abre injeção de shell e estoura o limite de 8 KB/32 KB no Windows (ex.: `usage-insights.js:68` envia até 14.000 caracteres).
   - No Node atual (correção CVE-2024-27980), `spawn` de `.cmd`/`.bat` com `shell: false` (quando `locate.js` devolve caminho absoluto) falha com `EINVAL`.
   - **Ação:** criar um utilitário único de resolução/execução que resolve o `.js` real por trás de shims `.cmd`/npm (rodando via `process.execPath`), envia prompts por `stdin` sempre que suportado e grava `mcpConfig` em arquivo temporário `0600` (removido no `dispose`).
2. **Fechar bypass de permissões nos MCPs e engines:**
   - `extension.js:896-901`: restringir `APO_ACCESS` para `'ask'`/`'plan'` e limpar `APO_ADD_DIRS` quando `vscode.workspace.isTrusted === false` ou `autonomy === 'planejar'`.
   - `mcp/gemini-agy.mjs:30-34,58`: respeitar `APO_ACCESS` e `APO_ADD_DIRS`, impedindo que outro agente peça `mode: "auto"` sem permissão.
   - `mcp/apotheosys-server.mjs:67-87`: validar `memoryOn`, `autoSave` e `skillsOn` dentro de `call()` (hoje só oculta em `tools/list`).
   - `engines/gemini.js:188-193`: remover fallback silencioso para `MODE_MATCH.auto`, separar regex de `edits` e `auto`, e não engolir erros com `.catch(() => {})` nas linhas 90 e 135.
   - Nos 3 bridges MCP: validar `cwd` (erro explícito se não existir e restringir ao workspace + `APO_ADD_DIRS`), rejeitar valores de `model`/`agent`/`effort` iniciados com `-` e impor teto em `timeout_seconds` (evita overflow de 32 bits no `setTimeout`).
3. **Proteger dados sensíveis em `usage-insights.js:67-114`:**
   - Redigir tokens, chaves API, JWTs, headers `Authorization` e senhas antes de enviar históricos antigos de outros projetos ao `quickAI`.
4. **Blindar XSS e validação de entrada nas Webviews:**
   - Escapar `r.id`, `key`, `r.scope`, `c.kind`, `line` e tornar `toggleHtml()`/`head()` seguros por padrão (`media/rules.js:70-115,203`, `media/main.js:337,1046,1516,1698-1703,1743`). Usar `CSS.escape()` em `querySelector` (`media/rules.js:240,350`).
   - Em `rules-panel.js:153-177,218-231`, validar `scope`, `hasProject` e `category` em todas as mutações e no `import` (hoje objeto sem `text` vira `"[object Object]"` e duplicatas internas passam).
   - Em `media/main.js:1364-1384`, restringir uploads de imagem a `image/(png|jpeg|webp|gif)` (bloquear `image/svg+xml`).
   - Adicionar guarda `if (!ev.data || typeof ev.data !== 'object') return;` nos listeners de `message` de `hub.js`, `rules.js` e `main.js`.
   - Revisar esquemas `vscode:`/`file:` em `safeHref()` (`media/main.js:91-95`) e limitar profundidade recursiva de `blockquote` (`media/main.js:194`).

### 3.2 Bugs funcionais críticos no núcleo e nas engines
1. **Cota de GPT isolada (`limits.js:25-41`):** `windowsFor('gpt', ...)` hoje cai no ramo `agy3p` (Antigravity). Retornar `[]` (ou ler `subUsage.gpt` quando existir) para não bloquear Codex falsamente.
2. **Parser de reset de cota (`limits.js:12-23,52`):** suportar horários sem data (`"3pm"`, `"11:30pm"`) ancorando em hoje/amanhã, tratar virada de ano e invalidar leituras antigas de `subUsage` quando `resetsAt` for `null`.
3. **Ordem de `saveSession()` no `start()` (`extension.js:975-992,223`):** salvar a sessão anterior **antes** de `this.stop()` e `this.engine = engine` para nunca gravar o `sessionId` do motor novo na conversa antiga.
4. **Persistência do orquestrador GPT (`extension.js:133-135`):** mudar a regex para `/^(claude|gemini|gpt):/`.
5. **Categoria de regra perdida (`extension.js:1303`):** passar `category: j.categoria` ao chamar `this.rules.add(...)`.
6. **Trava de reentrância e remoção de monkey-patch (`extension.js:1275-1289,1602`):** bloquear `prompt()` se `this.busy === true`, e fazer `kbActionInner` retornar `{ ok, message }` em vez de sobrescrever temporariamente `this.post`.
7. **Aviso ao desativar regras (`extension.js:1090-1103`):** comparar `rulesKey` mesmo quando `rules.enabled` vira `false`, notificando o orquestrador que as regras foram desligadas.
8. **Retry de sessão vs failover (`extension.js:1632-1678`):** não impedir `failover()` quando a tentativa anterior foi apenas recuperação de sessão expirada; permitir tentar um segundo fallback caso o primeiro também esteja no limite.
9. **Espera completa de `refreshProviders()` (`extension.js:968`):** aguardar `if (this.detecting) await this.detecting;` em vez de checar apenas `!Object.keys(this.providers).length`.
10. **Ciclo de vida limpo sem órfãos (`mcp/*-bridge.mjs`, `mcp/gemini-agy.mjs`, `engines/acp.js`, `engines/claude.js`):**
    - Criar helper compartilhado `killTree(proc)` (`taskkill /pid <pid> /T /F` com `.on('error')` no Windows; `detached: true` + `process.kill(-pid)` com fallback `SIGKILL` em POSIX).
    - Nos bridges MCP, rastrear `Map<requestId, ChildProcess>`, tratar `notifications/cancelled`, encerrar todos os filhos em `rl.on('close')`/`SIGTERM`/`SIGINT`, limitar concorrência e emitir `notifications/progress` periódicos se houver `progressToken`.
    - Em `mcp/codex-bridge.mjs:38`, trocar `${process.pid}-${Date.now()}.txt` por `crypto.randomUUID()` e garantir remoção no `finally`.
11. **Protocolo IPC resiliente (`engines/acp.js`, `engines/claude.js`, `engines/gemini.js`):**
    - Ouvir `proc.on('close')` em vez de `exit` (evita perder última linha do stdout) e capturar `signal`.
    - Anexar `stdin.on('error', () => {})` para evitar crash por `EPIPE`.
    - Validar `msg && typeof msg === 'object'` após `JSON.parse` em `acp.js` e nos 4 MCPs, e proteger `_dispatch(msg)` com `try/catch`.
    - Adicionar `.catch()` em `claude.js:368` (retornando `deny` se `onPermission` falhar), `clearTimeout` em `claude.js:385`, timeout em `AcpConnection.request()` para comandos de controle e trava de concorrência em `GeminiEngine.prompt()`.
    - Corrigir `watchSubagents()` em `gemini.js:89` (checar `this.kind === 'gemini'`) e getter `configOptions` (`gemini.js:41`).

### 3.3 Bugs críticos na UI
1. **Timer cancelado imediatamente (`media/main.js:893-895`):** remover o `clearTimeout(pendingTimer)` logo após `bumpPending()` no `endTurn()`.
2. **Conflito da tecla `Escape` (`media/main.js:1229-1235,1578-1580`):** unificar em um único listener com prioridade: 1) `#slash`, 2) `#settings` ou popovers abertos, 3) só cancelar turno se nada estiver aberto e `busy === true`.
3. **Limpeza completa em `reset()` (`media/main.js:236-247`):** limpar `subNodes`, `dirty`, `pendingTimer`, `pendingTurn`, `bgRunning` e desconectar `ResizeObserver`s; limpar `this.timer` em `hub-view.js:19`.
4. **Overlay de Configurações travado (`media/main.js:1891,1971`):** sempre renderizar cabeçalho com botão fechar e estado "Carregando..." quando `!access` ou `!limitsCfg`.
5. **Escopo `project` sem pasta aberta (`media/main.js:1710`, `media/rules.js:112,114`):** forçar `global` quando `!hasProject` e desabilitar troca/duplicação para `project`.
6. **Atalho "Memória e skills" no Hub (`media/hub.js:58`, `hub-view.js:57-61`):** passar `tab: 'memoria'` até `openSettings(tab)`.

---

## 4. Pacote P1: Performance e Escalabilidade

1. **Índice leve no `SessionStore` (`sessions.js:91-108`, `extension.js:210,315-362`):**
   - Hoje `list()` faz `readFileSync` + `JSON.parse` de todas as sessões (até 3 MB cada) a cada `tool_call` via `hubState()`.
   - Manter `index.json` (ou cache em memória atualizado em `save`/`remove`) com metadados leves (`id`, `title`, `cwd`, `updated`, `orchestratorName`, `turns`) reduz `list()` de O(N * 3 MB) para O(1).
   - Cachear `driveRoots()` (`extension.js:29-40`, hoje faz 24 `fs.existsSync` de `C:` a `Z:` sincronamente, travando em unidades de rede no Windows) e os stores de `knowledge.js` por `mtime`.
   - Limpar `this.saveTimer` no `dispose()` (`extension.js:1907-1912`) e aplicar teto real de tamanho em `sessions.js:64-70`.
2. **Watcher incremental de subagentes (`engines/agy-subagents.js:60-110`):**
   - Trocar `readFileSync` integral do `transcript.jsonl` a cada 2s por leitura assíncrona incremental via `byteOffset`.
   - Em `scanMessages()` (linha 60), só adicionar em `seenMessages` após `readJson()` ter sucesso (evita perder mensagens durante escrita parcial).
   - Incluir `context` e `error` em `lastKey` (linha 164) e aplicar limite de buffer (ex.: 2 MB) nos 3 bridges MCP.
3. **Desacoplar `touch` de `MemoryStore.search` (`knowledge.js:239-247`):**
   - Evitar reescrever `.apotheosys/memory.json` sincronamente a cada mensagem (disputa `.tmp` fixo com `apotheosys-server.mjs` e suja `git status`).
   - Usar `.tmp` único com PID + bytes aleatórios em `writeJson` e persistir `hits` com debounce fora da pasta versionada do projeto.
4. **Renderização eficiente nas Webviews:**
   - **Streaming Markdown (`media/main.js:294-304`):** renderizar blocos já fechados separadamente do bloco aberto em streaming (custo O(1) por frame e preserva seleção de texto do usuário).
   - **Grafo SVG (`media/main.js:763-817`):** separar leituras de `getBoundingClientRect()` das escritas de estilo (elimina layout thrashing) e ligar `setInterval` de 1s apenas enquanto houver nós `running`.
   - **Hub e Regras (`media/hub.js:69`, `media/rules.js:284`, `media/main.js:1561,1899`):** evitar destruir o DOM inteiro com `innerHTML` a cada refresh (preserva foco de digitação, animações `.pulse` e transições das barras `.ubar-fill`).
5. **Ativação mais leve e polling controlado (`package.json:20-22`, `extension.js:537-556`, `providers.js:233`):**
   - Adiar `/usage` (40s a 45s) para quando a view abrir em vez de disparar no `onStartupFinished`.
   - Adicionar trava `inFlight` em `pollLogin` para não empilhar processos `agy models` a cada 6s.
   - Alinhar timeout de `fetchGeminiUsage` (`--print-timeout` vs timeout do `run()`) e proteger contra `NaN` quando `remaining_fraction` faltar.
   - Em `usage-insights.js:23`, ler apenas a cauda dos `.jsonl` por stream em vez de `readFileSync` completo.

---

## 5. Pacote P2: Refino de Orquestração, Base de Conhecimento e UI

1. **Prompt do orquestrador sem contradições (`orchestrator/prompt.js`):**
   - Remover instrução de `git diff --stat` e merge com git quando o diretório não é repositório git (`prompt.js:134-137`).
   - Injetar seção de `invoke_subagent`/`manage_subagents` apenas quando o líder for `gemini` (`prompt.js:139-143`).
   - Liberar `mode` configurável (incluindo edição) no `ask_gemini` quando o nível de acesso permitir (`prompt.js:80`).
   - Enviar `[autonomia: ...]` somente quando o valor mudar de fato, e não em todo turno (`claude.js:395`, `gemini.js:148`).
   - Em `extension.js:1138-1161` (`mentionsNote`), só instruir `ask_claude` quando Claude estiver conectado e com cota disponível.
2. **Continuidade total de motores e helpers (`extension.js`):**
   - Reaproveitar `this.handoff` na troca manual de orquestrador entre provedores diferentes (`extension.js:1734-1769`).
   - Quando um helper esgotado na inicialização recuperar cota, reabilitar seu bridge MCP (ou manter bridges leves registrados com checagem dinâmica de cota).
   - Propagar alterações de `memory.*`, `skills.*`, `rules.enabled` e `disabledProviders` em runtime para a UI e para o MCP `apotheosys-server.mjs`.
3. **Evolução de `ai-quick.js`, `knowledge.js` e `usage-insights.js`:**
   - Suportar GPT/Codex em `quickAI`, respeitar `limits.quotaStatus`, substituir modelo fixo `'gemini-3.8-flash-low'` por configurável e melhorar `extractJson` (balanceamento de chaves + suporte a blocos ```` ```json ````).
   - Corrigir regex Unicode combinante literal em `knowledge.js:35`, `media/rules.js:36` e `media/main.js:1803` para `/[\u0300-\u036f]/g`.
   - Suportar YAML multilinha e aspas em `parseFrontmatter` / `SkillsStore.create` (`knowledge.js:252-313`).
   - Corrigir `cleanText` (não apagar HTML/JSX de código real), `claudeSlug` (espaços/pontos no Windows) e `statSync` protegido em `usage-insights.js`.
   - Checar `fs.existsSync` para `acpExe` absoluto em `providers.js:155` e corrigir `navigation@3` duplicado em `package.json:110-118`.
4. **Modularização e acessibilidade da UI:**
   - Extrair `media/shared/tokens.css`, `media/shared/components.css` e `media/shared/utils.js` (para `hub` e `rules` pararem de carregar os 1.978 linhas de `main.css` e unificar `EFF_LABEL` incluindo `minimal`).
   - Quebrar `media/main.js` (2.153 linhas) em módulos coesos (`markdown.js`, `flow-graph.js`, `tools.js`, `usage.js`, `composer.js`, `settings.js`, `protocol.js`) e padronizar o contrato `postMessage` (`providerId`, `enabled`).
   - Acessibilidade: converter controles clicáveis (`.now`, `.tool-head`, `.fnode`, `.turn-meta`, `.r-text`) em `<button>` ou adicionar `tabindex` + Enter/Space; incluir `role="switch"`, `aria-checked`, `aria-label`, `aria-live="polite"`, `:focus-visible` global e `@media (prefers-reduced-motion: reduce)`.
   - Corrigir `jump` em `media/rules.js:376` (limpar filtro se a regra alvo estiver oculta), desabilitar `▲`/`▼` com filtro ativo, suportar `Ctrl+Enter`/`Escape` na edição inline e adicionar rolagem em `.r-left` (`media/rules.css:72`).

---

## 6. Roadmap sugerido (maior retorno por onda)

### Onda 1 (v1.2.1): Blindagem imediata (1 a 2 dias)
- [ ] Corrigir bugs P0 do núcleo (`limits.js` GPT/reset, ordem `saveSession`, regex `gpt:`, `addRule` categoria, trava `busy`, remoção do monkey-patch em `kbAction`).
- [ ] Corrigir bugs P0 da UI (`endTurn`, conflito `Escape`, `reset()`, `#settings` em branco, aba de Memória/Skills no Hub, escapes XSS).
- [ ] Eliminar `shell: true` com prompts em argv, resolver `.cmd`/`.bat` no Windows, adicionar `killTree` e cleanup de órfãos nos 3 bridges MCP, fechar bypass em `apotheosys-server.mjs` e `gemini-agy.mjs`.

### Onda 2 (v1.3.0): Velocidade e base sólida (2 a 3 dias)
- [ ] Implementar índice leve em `SessionStore`, cache de `driveRoots()` e leitura incremental em `agy-subagents.js`.
- [ ] Desacoplar `touch` de `memory.json` com `.tmp` único e otimizar streaming Markdown + grafo SVG + Hub sem `innerHTML` destrutivo.
- [ ] Limpar contradições de `orchestrator/prompt.js`, adicionar `handoff` na troca manual de motor e criar suíte de testes com `node:test`.

### Onda 3 (v1.4.0): Máquina de resultado (3 a 5 dias)
- [ ] Repo Map vivo em cache + política anti-over-delegation por tamanho do projeto.
- [ ] Smart Routing por perfil de tarefa/cota (rápido vs construção vs revisão).
- [ ] Loop fechado **"Verificar antes de entregar"** (testes/build/lint + revisor focado no diff).
- [ ] Memória BM25 + siglas de 2 letras + sugestão de aprendizado em 1 clique pós-correção.

### Onda 4 (v2.0.0): Controle total e escala
- [ ] Worktrees gerenciados pela extensão para edição paralela com merge/diff em 1 clique.
- [ ] Checkpoints de rollback **"Desfazer este turno"** e steering/fila durante execução.
- [ ] Barra de orçamento de contexto + compactação estruturada + auditoria do turno.
- [ ] Modularização completa de `media/main.js` e acessibilidade integral.
