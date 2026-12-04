'use strict';
const fs = require('fs');
const readline = require('readline');
const args = process.argv.slice(2);
const send = (x) => process.stdout.write(JSON.stringify(x) + '\n');
if (args[0] === 'login') {
  console.log('Logged in using ChatGPT');
} else if (args[0] === 'app-server') {
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const r = JSON.parse(line);
    if (r.method === 'initialize') send({ id: r.id, result: {} });
    if (r.method === 'model/list') send({ id: r.id, result: { data: [
      { id: 'gpt-6.2-astra', displayName: 'GPT Astra', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }, { reasoningEffort: 'ultra' }], defaultReasoningEffort: 'low' },
      { id: 'gpt-6.2-sol', displayName: 'GPT Sol', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'max' }], defaultReasoningEffort: 'medium' },
      { id: 'gpt-6-luna', displayName: 'GPT Luna', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }], defaultReasoningEffort: 'medium' },
      { id: 'hidden', hidden: true },
    ], nextCursor: null } });
  });
} else {
  let input = '';
  process.stdin.on('data', d => input += d);
  process.stdin.on('end', () => {
    const images = args.flatMap((arg, i) => arg === '-i' ? [args[i + 1]] : []);
    const record = { args, input, images, imageExists: images.map(f => fs.existsSync(f)) };
    if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(record) + '\n');
    if (args.includes('resume') && process.env.FAKE_FAIL_RESUME) {
      process.stderr.write('client authorization approval request failed');
      process.exitCode = 1;
      return;
    }
    const message = JSON.stringify(record);
    const out = args.indexOf('-o');
    if (out >= 0) fs.writeFileSync(args[out + 1], message);
    send({ type: 'thread.started', thread_id: 'fake-thread-12345678' });
    send({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: message } });
    send({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 } });
  });
}
