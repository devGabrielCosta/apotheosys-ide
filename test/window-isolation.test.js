'use strict';
// Duas janelas da IDE (um projeto em cada) dividem a mesma ponte nativa no processo principal.
// Os agentes de uma janela têm que levar o id dela em todo pedido, senão a ponte agia na janela em
// foco: abas do navegador e comandos da IDE iam parar no outro projeto.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const lib = () => import('../mcp/lib/server.mjs');

test('ponte nativa: todo pedido leva o id da janela dona dos agentes', async () => {
  const { withOwnWindow } = await lib();
  const native = { kind: 'native', url: 'http://127.0.0.1:1', token: 't' };
  assert.deepEqual(withOwnWindow(native, 'editor.open', { path: 'a.ts' }, '7'), { path: 'a.ts', windowId: 7 });
  // o agente não consegue mandar para outra janela passando windowId em ação comum
  assert.deepEqual(withOwnWindow(native, 'terminal.run', { windowId: 3 }, '7'), { windowId: 7 });
  // ide_window pode escolher outra janela de propósito (focar, listar)
  assert.deepEqual(withOwnWindow(native, 'ide_window', { op: 'focus', windowId: 3 }, '7'), { op: 'focus', windowId: 3 });
  assert.deepEqual(withOwnWindow(native, 'ide_window', { op: 'info' }, '7'), { op: 'info', windowId: 7 });
  // a ponte da própria extensão já é desta janela; sem id (VS Code comum) nada muda
  assert.deepEqual(withOwnWindow({ kind: 'extension' }, 'editor.open', { path: 'a' }, '7'), { path: 'a' });
  assert.deepEqual(withOwnWindow(native, 'editor.open', { path: 'a' }, ''), { path: 'a' });
});

test('navegador integrado: o WebSocket CDP vai preso à janela', async () => {
  const { windowScopedWs } = await lib();
  assert.equal(windowScopedWs('ws://127.0.0.1:5000/cdp/abc/ws', '12'), 'ws://127.0.0.1:5000/cdp/abc/ws?window=12');
  assert.equal(windowScopedWs('ws://127.0.0.1:5000/cdp/abc/ws', undefined), 'ws://127.0.0.1:5000/cdp/abc/ws');
});

test('as pontes recebem APO_IDE_WINDOW_ID e a ponte nativa não cai na janela em foco quando o id não existe', () => {
  const root = path.join(__dirname, '..');
  const ext = fs.readFileSync(path.join(root, 'extension.js'), 'utf8');
  assert.match(ext, /ideEnv\.APO_IDE_WINDOW_ID = ideWindowId/);
  assert.match(ext, /browserEnv\.APO_IDE_WINDOW_ID = ideWindowId/);
  assert.match(fs.readFileSync(path.join(root, 'mcp', 'ide-control-server.mjs'), 'utf8'), /params = withOwnWindow\(bridge, action, params\)/);
  assert.match(fs.readFileSync(path.join(root, 'mcp', 'browser-server.mjs'), 'utf8'), /windowScopedWs\(info\.webSocketDebuggerUrl\)/);
  const bridge = fs.readFileSync(path.join(root, 'ide', 'src', 'apotheosys-platform', 'apotheosysBridgeMainService.ts'), 'utf8');
  assert.match(bridge, /return exact && !exact\.isDestroyed\(\) \? exact : undefined;/);
  assert.match(bridge, /searchParams\.get\('window'\)/);
  const wb = fs.readFileSync(path.join(root, 'ide', 'src', 'apotheosys-workbench', 'apotheosysIde.contribution.ts'), 'utf8');
  assert.match(wb, /registerCommand\('apotheosys\.ide\.windowId'/);
});
