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
- **Árvore de agentes:** pedido → orquestrador → agentes → resposta. Clique num agente para ver exatamente o que ele recebeu e o que devolveu.
- **Agentes de qualquer IA:** o Claude delega para o Gemini e o GPT, o Gemini para o Claude e o GPT, e assim por diante. Os agentes do projeto (`.claude/agents`) também entram.
- **Economia de tokens:** agentes nascem enxutos, recebem só o pacote de contexto da tarefa e devolvem um resumo curto.

## No chat

- `@` chama um agente, uma IA ou uma skill pelo nome
- `/` mostra os comandos: `/regra`, `/lembrar`, `/memoria`, `/skill`, `/nova`, `/conversas`, `/exportar`, `/config`, `/uso`
- **Ctrl+V** ou arrastar cola imagens
- O arquivo aberto (ou a seleção) vai junto, e dá para desligar no chip

## Regras, memória e skills

- **Regras:** texto livre, validado por IA antes de entrar, para o projeto ou global. Gerenciador próprio com prioridade, categorias, edição, revisão de conflitos, modelos prontos e importar/exportar.
- **Memória:** JSON com etiquetas e contexto. As memórias que batem com a sua mensagem vão junto, e o orquestrador busca e guarda sozinho o que vale lembrar.
- **Skills:** formato `SKILL.md` do Claude Code. O orquestrador recebe só a lista e carrega a skill quando precisa.

Regras e memórias de projeto ficam em `.apotheosys/` dentro do projeto: dá para versionar no git e o time inteiro usar as mesmas.

## Acesso e limites

- **O que os agentes podem fazer:** pedir tudo, editar sem pedir, quase tudo, ou acesso total. Pastas extras ou o computador inteiro, elevação de administrador e internet.
- **Limites das assinaturas:** lidos dos próprios `/usage` do Claude e do Antigravity, sem gastar token. Quando uma IA bate o limite, o Apotheosys troca para outra com limite sobrando, leva o resumo da conversa e reenvia a mensagem.
- **Pastas não confiáveis:** os agentes só leem e propõem.

## Conversas

Cada conversa é salva sozinha. Ao reabrir o VS Code a última volta na tela, com a árvore, e a IA retoma a própria sessão na próxima mensagem. Lista completa no ícone de histórico, com busca, e exportação em Markdown.

## Configurações

Tudo em **Configurações → Apotheosys** (`apotheosys.*`) ou pela engrenagem no chat. Caminhos das CLIs podem ser fixados em `apotheosys.claudePath`, `apotheosys.path` (agy), `apotheosys.codexPath` e `apotheosys.codexAcpPath`.
