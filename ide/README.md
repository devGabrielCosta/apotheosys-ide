# Apotheosys IDE

Fork proprio do Code-OSS com controle nativo integrado no processo Electron Main e no Workbench para orquestracao completa da IDE pelo Apotheosys.

## Estrutura

- `ide/product.json`: identidade propria da Apotheosys IDE (Open VSX, protocolo `apotheosys://`, pasta de dados `.apotheosys-ide`, GUIDs proprios do instalador Windows e proposed API liberada para `matheus-local.apotheosys`).
- `ide/src/apotheosys-platform/apotheosysBridgeMainService.ts`: servico nativo no Electron Main que sobe servidor HTTP local em `127.0.0.1` com token efemero gerado em runtime, salva `~/.apotheosys-ide/bridge.json` com permissao `0600`, trata `ide_window` direto no Main e encaminha demais acoes `ide_*` para o Workbench via IPC validado (`vscode:apotheosys-ide-request` e `vscode:apotheosys-ide-response`).
- `ide/src/apotheosys-workbench/apotheosysIde.contribution.ts`: contribuicao nativa do Workbench registrada em `WorkbenchPhase.BlockRestore`, com item na barra de status e handlers reais para estado, layout, editores, diagnosticos, terminais, debug, comandos, configuracoes, temas e notificacoes.
- `ide/src/apotheosys-workbench/apotheosysLayouts.contribution.ts` e `media/apotheosysLayouts.css`: presets de layout nativos, barra superior unica de abas do chat estilo navegador e arraste nativo de abas (`_apotheosys.tabDrag`) para editor central, splits, snap zones e janelas flutuantes.
- `ide/src/apotheosys-theme/`: tema escuro padrao `Apotheosys Dark` copiado como extensao built-in.
- `ide/src/launcher/ApotheosysLauncher.cs` e `ide/assets/apotheosys.ico`: lancador Windows e icone oficial da IDE.
- `ide/scripts/`: scripts de automacao para verificar ambiente, clonar Code-OSS, aplicar patches, rodar em dev, empacotar, atualizar bundle incrementalmente e gerar os instaladores Windows (`.exe`) e Linux (tarball).

## Como usar

1. Verificar pre-requisitos do ambiente:

```bash
node ide/scripts/check-env.mjs
```

2. Clonar o Code-OSS (caso `ide/vscode/` ainda nao exista):

```bash
node ide/scripts/clone-vscode.mjs
```

3. Aplicar patches e copiar a extensao Apotheosys e o tema como built-ins:

```bash
node ide/scripts/apply-apotheosys.mjs
```

4. Executar em modo desenvolvimento:

```bash
node ide/scripts/dev.mjs
```

5. Gerar build completo empacotado em `ide/VSCode-win32-x64` (adicione `--installer` para ja gerar o instalador na sequencia):

```bash
node ide/scripts/build.mjs
```

6. Atualizar rapidamente o bundle do Workbench e as extensoes em `ide/VSCode-win32-x64` sem recompilar binarios nativos (adicione `--installer` para tambem atualizar o `.exe` de instalacao):

```bash
node ide/scripts/refresh.mjs
```

7. Gerar ou atualizar apenas o instalador Windows Inno Setup em `ide/dist/ApotheosysIDE-Setup-x64.exe` a partir do pacote atual em `ide/VSCode-win32-x64`:

```bash
node ide/scripts/installer.mjs
```

8. Gerar o pacote Linux (tarball portatil `ide/dist/ApotheosysIDE-linux-x64.tar.gz`). O script empacota `ide/VSCode-linux-x64` e compacta com `tar`; funciona a partir do Windows porque o Electron de Linux e baixado pelo gulp. Pacotes nativos `.deb`/`.rpm` precisam de ferramentas Linux (`dpkg`, `rpmbuild`) e so saem rodando num Linux ou container.

```bash
node ide/scripts/installer-linux.mjs
```

Para instalar no Linux: extraia o tarball e rode o binario na raiz da pasta extraida.

## Seguranca do Bridge Nativo

- Escuta apenas em `127.0.0.1` com porta aleatoria (`0`).
- Gera token efemero de 32 bytes em runtime com `crypto.randomBytes(32).toString('hex')` e valida com `crypto.timingSafeEqual`.
- Limita o corpo de `POST /rpc` a 2 MB e aplica timeout de 30 segundos por requisicao ao Workbench.
- Grava `~/.apotheosys-ide/bridge.json` com modo `0600` e remove o arquivo no encerramento da IDE.
- Nao exporta tokens nem URLs autenticadas para o `process.env` global (evitando heranca por terminais e subprocessos); os servidores MCP leem `~/.apotheosys-ide/bridge.json` diretamente.
