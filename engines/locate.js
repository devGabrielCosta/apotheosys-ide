'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const WIN = process.platform === 'win32';
const EDITOR_DIRS = ['.vscode', '.vscode-insiders', '.cursor', '.windsurf', '.vscode-oss', '.vscode-server'];

function exists(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function onPath(name) {
  const exts = WIN ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').map((e) => e.toLowerCase()) : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      if (exists(p)) return p;
    }
  }
  return null;
}

function claudeFromEditors() {
  for (const ed of EDITOR_DIRS) {
    const base = path.join(os.homedir(), ed, 'extensions');
    let dirs = [];
    try {
      dirs = fs
        .readdirSync(base)
        .filter((d) => d.startsWith('anthropic.claude-code-'))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    } catch {
      continue;
    }
    for (const d of dirs) {
      for (const exe of WIN ? ['claude.exe'] : ['claude']) {
        const p = path.join(base, d, 'resources', 'native-binary', exe);
        if (exists(p)) return p;
      }
    }
  }
  return null;
}

function findClaude(configured) {
  if (configured) return configured;
  const home = os.homedir();
  const known = WIN
    ? [path.join(home, '.local', 'bin', 'claude.exe'), path.join(home, '.claude', 'local', 'claude.exe')]
    : [path.join(home, '.local', 'bin', 'claude'), path.join(home, '.claude', 'local', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
  return claudeFromEditors() || known.find(exists) || onPath('claude') || 'claude';
}

function findAgy(configured) {
  if (configured) return configured;
  const home = os.homedir();
  const known = WIN
    ? [path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')]
    : [path.join(home, '.local', 'bin', 'agy'), path.join(home, '.agy', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  return known.find(exists) || onPath('agy') || 'agy';
}

function findOnPath(name, configured) {
  if (configured) return configured;
  return onPath(name) || name;
}

module.exports = { findClaude, findAgy, findOnPath, onPath };
