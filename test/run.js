'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const dir = __dirname;
const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.test.js'))
  .sort()
  .map((f) => path.join(dir, f));

if (!files.length) {
  console.error('Nenhum arquivo *.test.js encontrado em test/.');
  process.exit(1);
}

// Pasta temporária só desta rodada, apagada no fim: os testes criam pastas (alguns copiam o
// node.exe, ~68 MB cada) e nem todos limpam. Sem isto, rodada após rodada elas encheram o disco C:.
// os.tmpdir() segue TEMP/TMP (Windows) e TMPDIR (Linux/macOS), e os processos filhos herdam.
const runTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-testrun-'));
const env = { ...process.env, TEMP: runTmp, TMP: runTmp, TMPDIR: runTmp };

let status = 1;
try {
  const res = cp.spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env });
  if (res.error) console.error(res.error.message);
  else if (typeof res.status === 'number') status = res.status;
} finally {
  try {
    fs.rmSync(runTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.error(`Não consegui apagar a pasta temporária dos testes (${runTmp}): ${e.message}`);
  }
}
process.exit(status);
