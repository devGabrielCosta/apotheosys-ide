'use strict';
// Teste de ponta a ponta na IDE de verdade: abre a Apotheosys IDE (ou o VS Code indicado em
// APO_IDE_EXE) com esta pasta como extensão em desenvolvimento e roda test/integration/suite.js
// dentro dela. Abre uma janela por alguns segundos e fecha sozinha.
//   node test/integration/run.js
// Não faz parte de `node test/run.js` (precisa de interface gráfica).
//   node test/integration/run.js --prompt   também manda um prompt de verdade pelo chat (gasta um pouco de cota)
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_EXE = path.join(ROOT, 'ide', 'VSCode-win32-x64', 'Apotheosys.exe');
const exe = process.env.APO_IDE_EXE || DEFAULT_EXE;

if (!fs.existsSync(exe)) {
  console.error(`Não achei a IDE em ${exe}. Rode node ide/scripts/refresh.mjs ou aponte APO_IDE_EXE para um Code.exe.`);
  process.exit(2);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-ui-'));
const workspace = path.join(tmp, 'projeto');
fs.mkdirSync(workspace, { recursive: true });
fs.writeFileSync(path.join(workspace, 'README.md'), '# projeto de teste\n');
const result = path.join(tmp, 'resultado.json');

const args = [
  `--extensionDevelopmentPath=${ROOT}`,
  `--extensionTestsPath=${path.join(__dirname, 'suite.js')}`,
  `--user-data-dir=${path.join(tmp, 'dados')}`,
  `--extensions-dir=${path.join(tmp, 'extensoes')}`,
  '--disable-workspace-trust',
  '--skip-welcome',
  '--skip-release-notes',
  '--disable-updates',
  '--new-window',
  workspace,
];

const withPrompt = process.argv.includes('--prompt');
const env = { ...process.env, APO_UI_RESULT: result, APO_UI_WORKSPACE: workspace };
if (withPrompt) env.APO_UI_PROMPT = '1';
delete env.ELECTRON_RUN_AS_NODE;
delete env.VSCODE_IPC_HOOK_CLI;

console.log(`Abrindo ${path.basename(exe)} para o teste de interface...`);
const child = cp.spawn(exe, args, { env, stdio: 'inherit' });
const killer = setTimeout(() => {
  console.error(`Tempo esgotado (${withPrompt ? 8 : 3} min): fechando a IDE.`);
  child.kill();
}, (withPrompt ? 8 : 3) * 60000);

child.on('exit', (code) => {
  clearTimeout(killer);
  let report = null;
  try {
    report = JSON.parse(fs.readFileSync(result, 'utf8'));
  } catch {}
  try {
    console.log(`Prompt: ${fs.readFileSync(`${result}.prompt.txt`, 'utf8')}`);
  } catch {}
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
  if (!report) {
    console.error(`A IDE saiu (código ${code}) sem gravar o resultado do teste.`);
    process.exit(1);
  }
  for (const r of report.results) console.log(`${r.ok ? 'ok    ' : 'FALHOU'} ${r.name}${r.ok ? '' : `\n       ${r.error}`}`);
  const failed = report.results.filter((r) => !r.ok).length;
  console.log(`\n${report.results.length - failed} ok, ${failed} falharam`);
  process.exit(failed ? 1 : 0);
});
