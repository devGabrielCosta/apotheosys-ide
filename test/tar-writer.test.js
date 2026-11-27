'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { pathToFileURL } = require('url');

function entries(buf) {
  const out = [];
  let pax = null;
  for (let off = 0; off + 512 <= buf.length; ) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136), 8);
    const type = str(156, 157);
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      pax = /path=(.*)\n/.exec(body.toString('utf8'))[1];
      continue;
    }
    const prefix = str(345, 500);
    const name = pax || (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    pax = null;
    out.push({ name, mode: parseInt(str(100, 108), 8), type, body: body.toString('utf8') });
  }
  return out;
}

test('tar do Linux marca ELF e scripts como executáveis e guarda caminhos longos', async () => {
  const { writeTarGz } = await import(pathToFileURL(path.join(__dirname, '..', 'ide', 'scripts', 'tar-writer.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-tar-'));
  try {
    const pkg = path.join(dir, 'pkg');
    const long = path.join(pkg, 'd'.repeat(90), 'e'.repeat(90), `${'f'.repeat(120)}.js`);
    fs.mkdirSync(path.dirname(long), { recursive: true });
    fs.mkdirSync(path.join(pkg, 'bin'));
    fs.writeFileSync(path.join(pkg, 'app'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1]));
    fs.writeFileSync(path.join(pkg, 'bin', 'run'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(pkg, 'a.txt'), 'x'.repeat(700));
    fs.writeFileSync(long, 'longo');
    const out = path.join(dir, 'o.tar.gz');
    const r = await writeTarGz(dir, 'pkg', out);
    assert.equal(r.execCount, 2);
    const list = entries(zlib.gunzipSync(fs.readFileSync(out)));
    const by = Object.fromEntries(list.map((e) => [e.name, e]));
    assert.equal(by['pkg/'].mode, 0o755);
    assert.equal(by['pkg/app'].mode, 0o755);
    assert.equal(by['pkg/bin/run'].mode, 0o755);
    assert.equal(by['pkg/a.txt'].mode, 0o644);
    assert.equal(by['pkg/a.txt'].body.length, 700);
    const longRel = path.relative(dir, long).split(path.sep).join('/');
    assert.equal(by[longRel].body, 'longo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
