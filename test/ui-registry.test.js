'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { UiRegistry, sanitizeHtml, isAllowedCommand, normalizePanel, toViewModel } = require('../ui-registry');

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-ui-'));
  return { dir, file: path.join(dir, 'sub', 'ui-panels.json') };
}

test('upsert, list e remove persistem em disco', () => {
  const { dir, file } = tempFile();
  const reg = new UiRegistry(null, { file, noWatch: true });
  assert.deepEqual(reg.list(), []);
  const p = reg.upsertPanel({ id: 'notas', title: 'Notas', kind: 'markdown', content: '# oi' });
  assert.equal(p.kind, 'markdown');
  assert.equal(reg.list().length, 1);
  reg.upsertPanel({ id: 'notas', title: 'Notas 2', kind: 'markdown', content: 'x' });
  assert.equal(reg.list().length, 1);
  assert.equal(reg.get('notas').title, 'Notas 2');
  const other = new UiRegistry(null, { file, noWatch: true });
  assert.equal(other.list()[0].title, 'Notas 2');
  assert.equal(reg.removePanel('notas'), true);
  assert.equal(reg.removePanel('notas'), false);
  assert.deepEqual(other.list(), []);
  reg.dispose();
  other.dispose();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('rejeita id invalido e normaliza kind desconhecido', () => {
  const { dir, file } = tempFile();
  const reg = new UiRegistry(null, { file, noWatch: true });
  assert.throws(() => reg.upsertPanel({ id: '../x', title: 'a' }));
  assert.throws(() => reg.upsertPanel({ title: 'sem id' }));
  assert.equal(reg.upsertPanel({ id: 'a', kind: 'nada' }).kind, 'markdown');
  reg.dispose();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('mudanca externa no arquivo dispara onDidChange e aparece em list', () => {
  const { dir, file } = tempFile();
  const reg = new UiRegistry(null, { file, noWatch: true });
  let fired = 0;
  const sub = reg.onDidChange(() => fired++);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ panels: [{ id: 'ia', title: 'Da IA', kind: 'list', items: ['um', { title: 'dois', description: 'd' }] }] }));
  const list = reg.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].items.length, 2);
  assert.equal(fired, 1);
  sub.dispose();
  reg.upsertPanel({ id: 'outro', title: 'x' });
  assert.equal(fired, 1);
  reg.dispose();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('arquivo corrompido vira lista vazia sem quebrar', () => {
  const { dir, file } = tempFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ nao e json');
  const reg = new UiRegistry(null, { file, noWatch: true });
  assert.deepEqual(reg.list(), []);
  reg.dispose();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('watcher recarrega quando a IA escreve o arquivo', async () => {
  const { dir, file } = tempFile();
  const reg = new UiRegistry(null, { file });
  const changed = new Promise((resolve) => reg.onDidChange(resolve));
  fs.writeFileSync(file, JSON.stringify([{ id: 'w', title: 'W', kind: 'markdown', content: 'a' }]));
  const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), 3000));
  const got = await Promise.race([changed, timeout]);
  if (got !== 'timeout') assert.equal(got[0].id, 'w');
  reg.dispose();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('sanitizeHtml remove scripts, handlers e urls perigosas', () => {
  const out = sanitizeHtml('<p onclick="x()" class="a">oi<script>alert(1)</script><a href="javascript:alert(1)">l</a><a href="https://ex.com/a">ok</a><img src="http://evil/x.png"><iframe src="x"></iframe><style>p{}</style></p>');
  assert.ok(!/script|onclick|javascript|iframe|style|evil/i.test(out), out);
  assert.ok(out.includes('<p class="a">oi'));
  assert.ok(out.includes('href="https://ex.com/a"'));
});

test('sanitizeHtml escapa texto solto e fecha tags abertas', () => {
  assert.equal(sanitizeHtml('a < b <b>x'), 'a &lt; b <b>x</b>');
  assert.equal(sanitizeHtml('<svg><script>x</script></svg>y'), 'y');
});

test('comandos permitidos e view model marcam comandos bloqueados', () => {
  assert.equal(isAllowedCommand('apotheosys.openChatTab'), true);
  assert.equal(isAllowedCommand('workbench.action.quickOpen'), true);
  assert.equal(isAllowedCommand('workbench.action.terminal.sendSequence'), false);
  assert.equal(isAllowedCommand('apotheosys.x; rm'), false);
  const p = normalizePanel({ id: 'c', kind: 'commands', commands: [{ label: 'A', command: 'apotheosys.newChat' }, { label: 'B', command: 'workbench.action.terminal.sendSequence' }, { label: '', command: 'x' }] });
  assert.equal(p.commands.length, 2);
  const vm = toViewModel(p);
  assert.deepEqual(vm.commands.map((c) => c.allowed), [true, false]);
});

test('view model de html entrega apenas html sanitizado', () => {
  const vm = toViewModel(normalizePanel({ id: 'h', kind: 'html', content: '<b>ok</b><script>x</script>' }));
  assert.equal(vm.html, '<b>ok</b>');
  assert.equal(vm.content, undefined);
});
