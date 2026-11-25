# Apotheosys

Central de IAs dentro do VS Code. Claude, Gemini e GPT trabalhando juntos: um orquestrador recebe o seu pedido, decide quem faz cada parte, cria os agentes e mostra tudo numa árvore que se desenha na conversa.

Usa as contas que você já tem. Nada de chave de API.

## O que você precisa

| IA | O que instalar | Conta |
|---|---|---|
| Claude | extensão **Claude Code** (ou o `claude` CLI) | assinatura Claude |
| Gemini | **Antigravity CLI** (`agy`) | conta Google |
| GPT | **Codex CLI** + `@agentclientprotocol/codex-acp` | conta do ChatGPT |

Basta uma delas para começar. No painel **IAs** cada uma tem um botão de *Conectar* ou *Instalar*; assim que você entra, ela aparece sozinha.

## Onde fica

- **Chat:** aba **Apotheosys** na barra lateral secundária (ao lado do Chat e do Claude Code). `Ctrl+Alt+G` abre.
- **Central:** ícone do Apotheosys na barra de atividades, com o status das IAs, os limites, o que está rodando e as conversas. O **badge** mostra permissões esperando você e respostas que você ainda não viu.

## Como funciona

- **Orquestrador:** escolha qualquer modelo das IAs conectadas (Opus é o padrão) e o esforço. Ele decide se faz sozinho ou divide em agentes, em paralelo quando dá.
- **Roteamento inteligente (Smart Routing):** distribui subtarefas entre camadas rápidas, de construção e críticas para equilibrar velocidade, qualidade e consumo.
- **Mapa do repositório (Repo Map):** gera um mapa leve da estrutura do projeto aberto para que o orquestrador encontre arquivos sem varreduras desnecessárias.
- **Árvore de agentes:** pedido -> orquestrador -> agentes -> resposta. Clique num agente para ver exatamente o que ele recebeu e o que devolveu.
- **Agentes de qualquer IA:** o Claude delega para o Gemini e o GPT, o Gemini para o Claude e o GPT, e assim por diante. Os agentes do projeto (`.claude/agents`) também entram.
- **Economia de tokens:** agentes nascem enxutos, recebem só o pacote de contexto da tarefa e devolvem um resumo curto.

## No chat

- `@` chama um agente, uma IA ou uma skill pelo nome
- **Ctrl+V** ou arrastar cola imagens (PNG, JPEG, WebP ou GIF)
- O arquivo aberto (ou a seleção) vai junto, e dá para desligar no chip
- **Fila e redirecionamento (Steer):** envie mensagens enquanto um turno ainda roda para enfileirar; clique em **Redirecionar agora** para interromper o turno atual e aplicar a nova instrução imediatamente
- **Auditoria de contexto e compactação:** clique no chip `Ctx %` para ver quanto do contexto está ocupado, quais regras, memórias e skills entraram no último turno e compactar a conversa em 1 clique
- **Checkpoints de desfazer turno:** quando um turno edita arquivos, o botão **Desfazer turno** aparece no rodapé para reverter todas as alterações daquele turno
- **Worktrees isolados:** quando há worktrees git ativos, uma barra acima do campo de entrada permite ver o diff, aplicar as mudanças na branch atual ou descartar
- **Verificação automática:** acompanha testes, lint, checagem de tipos ou build diretamente no turno, com ciclos configuráveis de correção
- **Aprendizado em 1 clique:** ao detectar uma regra ou preferência na sua mensagem, oferece um chip para salvar direto na memória ou nas regras

### Comandos `/`

| Comando | O que faz |
|---|---|
| `/nova` | Começa uma conversa nova |
| `/conversas` | Abre a lista de conversas salvas |
| `/regra <texto>` | Valida com IA e cria uma regra para o projeto atual |
| `/regra-global <texto>` | Valida com IA e cria uma regra global |
| `/regras` | Abre o gerenciador completo de regras |
| `/lembrar <texto>` | Guarda uma memória com etiquetas para o projeto atual |
| `/lembrar-global <texto>` | Guarda uma memória global com etiquetas |
| `/memoria [termo]` | Busca memórias salvas (ou mostra as mais recentes) |
| `/memorias` | Abre a aba **Memória** nas configurações |
| `/skill <descrição>` | Cria uma skill em `SKILL.md` a partir de texto livre |
| `/skills` | Abre a aba **Skills** nas configurações |
| `/exportar` | Exporta a conversa atual em Markdown |
| `/config` | Abre o painel de configurações no chat |
| `/uso` | Abre o detalhamento de uso, contexto e limites das assinaturas |

## Regras, memória, skills e ferramentas

- **Regras:** texto livre, validado por IA antes de entrar, para o projeto ou global. Gerenciador próprio com prioridade, categorias, edição, revisão de conflitos, modelos prontos, sugestões a partir do seu uso e importar/exportar.
- **Memória:** JSON com etiquetas e contexto. As memórias que batem com a sua mensagem vão junto, e o orquestrador busca e guarda sozinho o que vale lembrar.
- **Skills:** formato `SKILL.md` do Claude Code. O orquestrador recebe só a lista e carrega a skill quando precisa.
- **Ferramentas e MCPs (Toolsmith):** aba **Ferramentas** nas configurações para aprovar ferramentas personalizadas e servidores MCP, ligar/desligar MCPs, inspecionar o código ou remover itens.

Regras e memórias de projeto ficam em `.apotheosys/` dentro do projeto: dá para versionar no git e o time inteiro usar as mesmas.

## Acesso, automação e limites

- **O que os agentes podem fazer:** pedir tudo, editar sem pedir, quase tudo, ou acesso total. Pastas extras ou o computador inteiro, elevação de administrador e internet.
- **Automação e proteção:** controles nas configurações para ativar ou desativar **Roteamento inteligente** (`apotheosys.routing.smart`), **Verificar antes de entregar** (`apotheosys.verify.enabled`), **Ciclos máximos de verificação** (`apotheosys.verify.maxCycles`, de 1 a 5) e **Checkpoints de desfazer turno** (`apotheosys.checkpoints.enabled`).
- **Limites das assinaturas:** lidos dos próprios `/usage` do Claude e do Antigravity, sem gastar token. Quando uma IA bate o limite, o Apotheosys troca para outra com limite sobrando, leva o resumo da conversa e reenvia a mensagem.
- **Limites de subagentes:** tempo máximo, passos máximos e encerramento automático configuráveis.
- **Pastas não confiáveis:** os agentes só leem e propõem.

## Conversas

Cada conversa é salva sozinha. Ao reabrir o VS Code a última volta na tela, com a árvore, e a IA retoma a própria sessão na próxima mensagem. Lista completa no ícone de histórico, com busca, e exportação em Markdown.

## Configurações

Tudo em **Configurações -> Apotheosys** (`apotheosys.*`) ou pela engrenagem no chat. Caminhos das CLIs podem ser fixados em `apotheosys.claudePath`, `apotheosys.path` (agy), `apotheosys.codexPath`, `apotheosys.codexAcpPath` e `apotheosys.nodePath`.
