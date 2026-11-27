'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ToolStore, McpStore } = require('../toolsmith');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('ToolStore: save, list, find, approve, remove, validacoes e autoApprove', () => {
  const globalDir = makeTempDir('apo-ts-global-');
  const projectCwd = makeTempDir('apo-ts-proj-');
  try {
    const store = new ToolStore(globalDir);
    const validCode = 'export default async function (args) { return { ok: true, args }; }\n';

    assert.throws(
      () => store.save(projectCwd, { name: 'a', description: 'curto', code: validCode, scope: 'project' }),
      /nome inválido/i
    );
    assert.throws(
      () => store.save(projectCwd, { name: '1tool', description: 'comeca com numero', code: validCode, scope: 'project' }),
      /nome inválido/i
    );
    assert.throws(
      () => store.save(projectCwd, { name: '!!!', description: 'simbolos', code: validCode, scope: 'project' }),
      /nome inválido/i
    );
    assert.throws(
      () => store.save(projectCwd, { name: '', description: 'vazio', code: validCode, scope: 'project' }),
      /nome inválido/i
    );

    assert.throws(
      () => store.save(projectCwd, { name: 'sem-codigo', description: 'vazio', code: '   ', scope: 'project' }),
      /falta o código/i
    );
    assert.throws(
      () => store.save(projectCwd, { name: 'sem-export', description: 'sem default', code: 'export function run() { return 1; }', scope: 'project' }),
      /export default/i
    );

    const oversized = `export default async function () { return "${'x'.repeat(64 * 1024)}"; }`;
    assert.throws(
      () => store.save(projectCwd, { name: 'grande-demais', description: 'teto', code: oversized, scope: 'project' }),
      /64 KB/i
    );

    const saved = store.save(projectCwd, {
      name: 'Minha Tool',
      description: '  faz   algo util  ',
      inputSchema: { type: 'object', properties: { x: { type: 'number' } } },
      code: validCode,
      scope: 'project',
      author: 'teste',
      autoApprove: false,
    });
    assert.equal(saved.name, 'minha-tool');
    assert.equal(saved.scope, 'project');
    assert.equal(saved.approved, false);
    assert.ok(fs.existsSync(saved.file));

    const foundBefore = store.find(projectCwd, 'minha-tool');
    assert.ok(foundBefore);
    assert.equal(foundBefore.description, 'faz algo util');
    assert.equal(foundBefore.approved, false);
    assert.equal(foundBefore.hash, saved.hash);

    const approved = store.approve(projectCwd, 'minha-tool');
    assert.equal(approved.name, 'minha-tool');
    const foundAfter = store.find(projectCwd, 'minha-tool');
    assert.equal(foundAfter.approved, true);

    assert.throws(() => store.approve(projectCwd, 'inexistente'), /não existe/i);

    const autoSaved = store.save(projectCwd, {
      name: 'auto-tool',
      description: 'aprovada automaticamente',
      code: validCode,
      scope: 'global',
      autoApprove: true,
    });
    assert.equal(autoSaved.scope, 'global');
    assert.equal(autoSaved.approved, true);

    const listed = store.list(projectCwd);
    assert.equal(listed.length, 2);
    const names = listed.map((t) => t.name).sort();
    assert.deepEqual(names, ['auto-tool', 'minha-tool']);
    assert.equal(listed.find((t) => t.name === 'auto-tool').approved, true);

    const updated = store.save(projectCwd, {
      name: 'minha-tool',
      description: 'versao 2',
      code: 'export default async function () { return 2; }\n',
      scope: 'project',
      autoApprove: false,
    });
    assert.notEqual(updated.hash, saved.hash);
    assert.equal(updated.approved, false);

    assert.equal(store.remove(projectCwd, 'minha-tool'), true);
    assert.equal(store.find(projectCwd, 'minha-tool'), null);
    assert.equal(fs.existsSync(saved.file), false);
    assert.equal(store.remove(projectCwd, 'minha-tool'), false);

    assert.equal(store.remove(projectCwd, 'auto-tool'), true);
    assert.equal(store.list(projectCwd).length, 0);
  } finally {
    fs.rmSync(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(projectCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('McpStore: add, list, approve, setEnabled, remove, nomes reservados e hash', () => {
  const globalDir = makeTempDir('apo-mcpstore-global-');
  const projectCwd = makeTempDir('apo-mcpstore-proj-');
  try {
    const store = new McpStore(globalDir);

    for (const reserved of ['apotheosys', 'claude', 'gemini', 'gpt', 'Claude', 'GPT']) {
      assert.throws(
        () => store.add(projectCwd, { name: reserved, command: 'node', args: ['a.js'], scope: 'project' }),
        /inválido ou reservado/i
      );
    }

    assert.throws(
      () => store.add(projectCwd, { name: 'meu-mcp', command: 'node\nrm', args: [], scope: 'project' }),
      /comando inválido/i
    );

    const added = store.add(projectCwd, {
      name: 'Meu Servidor',
      command: 'node',
      args: ['server.mjs', '--port', '3000'],
      env: { API_MODE: 'test', 'bad-key': 'ignorado' },
      description: 'servidor de teste',
      scope: 'project',
      autoApprove: false,
    });
    assert.equal(added.name, 'meu-servidor');
    assert.equal(added.scope, 'project');
    assert.equal(added.approved, false);
    assert.deepEqual(added.env, { API_MODE: 'test' });

    const list1 = store.list(projectCwd);
    assert.equal(list1.length, 1);
    assert.equal(list1[0].approved, false);
    assert.equal(list1[0].enabled, true);

    store.approve(projectCwd, 'meu-servidor');
    assert.equal(store.list(projectCwd)[0].approved, true);

    assert.equal(store.setEnabled(projectCwd, 'meu-servidor', false), true);
    const disabledItem = store.list(projectCwd)[0];
    assert.equal(disabledItem.enabled, false);
    assert.equal(disabledItem.approved, false);

    assert.equal(store.setEnabled(projectCwd, 'meu-servidor', true), true);
    assert.equal(store.list(projectCwd)[0].approved, true);
    assert.equal(store.setEnabled(projectCwd, 'nao-existe', true), false);

    const changedArgs = store.add(projectCwd, {
      name: 'meu-servidor',
      command: 'node',
      args: ['server.mjs', '--port', '4000'],
      env: { API_MODE: 'test' },
      description: 'args alterados',
      scope: 'project',
      autoApprove: false,
    });
    assert.notEqual(changedArgs.hash, added.hash);
    assert.equal(changedArgs.approved, false);
    assert.equal(store.list(projectCwd)[0].approved, false);

    store.approve(projectCwd, 'meu-servidor');
    assert.equal(store.list(projectCwd)[0].approved, true);

    const changedCmd = store.add(projectCwd, {
      name: 'meu-servidor',
      command: 'npx',
      args: ['server.mjs', '--port', '4000'],
      env: { API_MODE: 'test' },
      description: 'comando alterado',
      scope: 'project',
      autoApprove: false,
    });
    assert.notEqual(changedCmd.hash, changedArgs.hash);
    assert.equal(changedCmd.approved, false);
    assert.equal(store.list(projectCwd)[0].approved, false);

    const autoAdded = store.add(projectCwd, {
      name: 'auto-mcp',
      command: 'node',
      args: ['auto.mjs'],
      scope: 'global',
      autoApprove: true,
    });
    assert.equal(autoAdded.approved, true);
    assert.equal(store.list(projectCwd).length, 2);

    assert.throws(() => store.approve(projectCwd, 'inexistente'), /não existe/i);

    assert.equal(store.remove(projectCwd, 'meu-servidor'), true);
    assert.equal(store.remove(projectCwd, 'meu-servidor'), false);
    assert.equal(store.remove(projectCwd, 'auto-mcp'), true);
    assert.equal(store.list(projectCwd).length, 0);
  } finally {
    fs.rmSync(globalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(projectCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
