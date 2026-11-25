'use strict';
const fs = require('fs');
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

const res = cp.spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
if (res.error) {
  console.error(res.error.message);
  process.exit(1);
}
process.exit(typeof res.status === 'number' ? res.status : 1);
