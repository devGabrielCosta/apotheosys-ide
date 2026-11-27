'use strict';
const fs = require('fs');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const mode = process.env.FAKE_MODE || 'echo';
  if (process.env.FAKE_PIDFILE) fs.writeFileSync(process.env.FAKE_PIDFILE, String(process.pid));
  if (mode === 'sleep') {
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'fail') {
    process.stderr.write('falhou de propósito');
    process.exit(3);
  }
  const outIdx = process.argv.indexOf('-o');
  const promptIdx = process.argv.indexOf('-p');
  const fromArg = promptIdx >= 0 && process.argv[promptIdx + 1] && !process.argv[promptIdx + 1].startsWith('--') ? process.argv[promptIdx + 1] : '';
  const body = `ARGS=${JSON.stringify(process.argv.slice(2))}\nINPUT=${input || fromArg}`;
  if (outIdx >= 0) fs.writeFileSync(process.argv[outIdx + 1], body);
  if (mode === 'claudejson') {
    // como o claude -p --output-format json; a sessão "sess-sumiu-00" não existe mais
    const r = process.argv.indexOf('--resume');
    if (r >= 0 && process.argv[r + 1] === 'sess-sumiu-00') {
      process.stderr.write('No conversation found with session ID: sess-sumiu-00');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: body, session_id: process.env.FAKE_SESSION || 'sess-abcdef12' }));
    return;
  }
  process.stdout.write(body);
});
