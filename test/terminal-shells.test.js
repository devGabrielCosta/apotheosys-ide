'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectShells } = require('../terminal-shells');

test('Windows: detecta PowerShell, cmd, Git Bash e WSL quando existem', () => {
  const env = { WINDIR: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' };
  const present = new Set([
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Windows\\System32\\cmd.exe',
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Windows\\System32\\wsl.exe',
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  ]);
  const shells = detectShells({ env, platform: 'win32', exists: (p) => present.has(p) });
  const ids = shells.map((s) => s.id);
  assert.deepEqual(ids, ['powershell', 'pwsh', 'cmd', 'gitbash', 'wsl']);
  const git = shells.find((s) => s.id === 'gitbash');
  assert.deepEqual(git.shellArgs, ['--login', '-i']);
});

test('Windows: omite shells ausentes', () => {
  const env = { WINDIR: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' };
  const present = new Set(['C:\\Windows\\System32\\cmd.exe']);
  const shells = detectShells({ env, platform: 'win32', exists: (p) => present.has(p) });
  assert.deepEqual(shells.map((s) => s.id), ['cmd']);
});

test('Windows: acha Git Bash em outra unidade pelo PATH', () => {
  const env = { WINDIR: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', PATH: 'M:\\Program Files\\Git\\cmd;C:\\Windows\\System32' };
  const present = new Set(['C:\\Windows\\System32\\cmd.exe', 'M:\\Program Files\\Git\\bin\\bash.exe']);
  const shells = detectShells({ env, platform: 'win32', exists: (p) => present.has(p) });
  const git = shells.find((s) => s.id === 'gitbash');
  assert.ok(git, 'git bash deveria ser detectado pelo PATH');
  assert.equal(git.shellPath, 'M:\\Program Files\\Git\\bin\\bash.exe');
});

test('Linux: detecta bash e zsh', () => {
  const present = new Set(['/bin/bash', '/usr/bin/zsh', '/bin/sh']);
  const shells = detectShells({ env: {}, platform: 'linux', exists: (p) => present.has(p) });
  assert.deepEqual(shells.map((s) => s.id), ['bash', 'zsh', 'sh']);
});
