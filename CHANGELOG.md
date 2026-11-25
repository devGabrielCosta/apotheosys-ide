# Changelog

## 2.1.0

- Aba **Ferramentas** nas configurações para gerenciar ferramentas personalizadas (Toolsmith) e servidores MCP: aprovar, ligar/desligar, abrir código e remover
- Controles de **Automação e proteção** nas configurações: roteamento inteligente, verificação automática antes de entregar (com ciclos máximos de 1 a 5) e checkpoints de desfazer turno
- Badge discreto de verificação automática diretamente no turno (`running`, `passed`, `failed`), com saída expansível
- Feedback real no chip de aprendizado em 1 clique (`learningResult`) e criação automática da bolha do usuário para mensagens vindas da fila ou redirecionamento (`userBubble`)
- Melhorias de acessibilidade e contraste: tokens `--vscode-*` calibrados para tema escuro, claro e alto contraste, foco visível em todos os campos, áreas clicáveis >= 22x22px, diálogos modais com `aria-expanded` e restauração de foco no `Escape`, sem controles interativos aninhados em Markdown ou nós estáticos do grafo
- Melhorias de performance no DOM: cache de elementos por nó no grafo de fluxo, seleção por teclado no menu `/` e `@` sem reconstruir a lista, cache do corpo de ferramentas, preservação de grupos abertos na auditoria e busca com debounce e índices `O(1)` no gerenciador de regras
- Proteção contra regras duplicadas e vazias no gerenciador de regras e abertura segura de conversas a partir da Central

## 2.0.0

- **Roteamento inteligente (Smart Routing):** orienta o orquestrador a distribuir tarefas entre camadas rápidas, de construção e críticas conforme a complexidade
- **Mapa automático do repositório (Repo Map):** resumo estrutural do projeto injetado no contexto para reduzir buscas repetitivas
- **Verificação automática antes de entregar:** incentiva testes, checagem de tipos, lint ou build com ciclos configuráveis de correção
- **Checkpoints de desfazer turno:** captura o estado antes de edições e adiciona o botão "Desfazer turno" no rodapé do turno
- **Worktrees isolados:** barra de gerenciamento de worktrees ativos para ver diff, aplicar na branch atual ou descartar
- **Fila de mensagens e redirecionamento (Steer):** envie novas instruções enquanto o orquestrador trabalha, com opção de redirecionar o turno em andamento
- **Auditoria de contexto e compactação:** chip `Ctx %` com detalhamento do orçamento de contexto, regras, memórias e skills injetadas no último turno e compactação em 1 clique
- **Aprendizado em 1 clique:** detecta regras e preferências no seu pedido e oferece salvar direto como memória ou regra
- **Streaming incremental de Markdown:** blocos fechados não são reconstruídos durante a geração, preservando seleção de texto e desempenho

## 1.2.0

- Liga e desliga cada IA sem sair da conta (painel IAs e Central). Desligada, ela não orquestra, não vira agente, não entra na reserva nem no validador. Se for a que está orquestrando, a conversa passa para outra IA com o resumo

## 1.1.1

- Indicador de subagentes rodando em segundo plano depois que o orquestrador responde, com encerrar todos
- O orquestrador fica sabendo dos subagentes em segundo plano a cada mensagem nova e decide se ainda servem
- Regras novas são repassadas também aos subagentes que já estão rodando
- Regras do usuário vencem as instruções fixas do Apotheosys (menos acesso e Só planejar)
- [autonomia] vai em toda mensagem (sobrevive a compactação)
- Pastas com vários repositórios git: o orquestrador sabe quais são e roda o git dentro de cada um
- Corrige acentos quebrados quando um caractere vinha cortado entre dois pedaços da saída das CLIs

## 1.1.0

- Subagentes do Gemini acompanhados um a um pelos arquivos do próprio Antigravity: cada nó só fecha quando aquele subagente termina, é encerrado ou falha
- Nó ao vivo: passos, contexto, tempo e a ação atual
- Botão para encerrar um subagente direto na árvore
- Limites de tempo e de passos por subagente, com aviso ou encerramento automático
- Orquestrador manda condição de parada e pastas a ignorar em toda busca

## 1.0.1

- Contas das IAs conferidas na abertura do VS Code e antes de qualquer ação que use IA (corrige "nenhuma IA disponível" fora do chat)
- Modelos prontos de regra entram direto, sem validação
- Sugestões de regras a partir do seu uso (pedidos no Claude Code e no Apotheosys)

## 1.0.0

- Central na barra de atividades com badge (permissões esperando e respostas novas), status das IAs, limites, agentes rodando e conversas
- Servidores MCP rodam com o Node embutido do editor: não precisa ter Node instalado
- Localização das CLIs no Windows, macOS e Linux, e em VS Code, Insiders, Cursor e Windsurf
- Tour de boas-vindas (Comece com o Apotheosys)
- Pastas não confiáveis: agentes só leem e propõem

## 0.11.0

- Gerenciador de regras: prévia da IA antes de salvar, edição com revalidação, prioridade, categorias, filtros, revisão de conflitos, modelos prontos, importar e exportar

## 0.10.0

- `@` para chamar agentes, IAs e skills; comandos `/` do Apotheosys; colar imagem; o que cada agente recebeu e devolveu; exportar conversa

## 0.9.0

- Regras validadas por IA, memória com etiquetas, skills no formato SKILL.md, servidor MCP do Apotheosys para todos os orquestradores

## 0.8.0

- Conversas salvas e reabertas com a árvore, retomando a sessão da IA

## 0.7.0

- GPT via Codex (conta do ChatGPT)

## 0.6.0

- Troca automática de IA quando uma bate o limite da assinatura

## 0.5.0

- Árvore de agentes na conversa, configurações de acesso, uso das assinaturas sem gastar token

## 0.1.0 a 0.4.0

- Chat na barra lateral secundária, Claude orquestrando, ponte para o Gemini, seletor de orquestrador e uso detalhado
