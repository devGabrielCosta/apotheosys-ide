'use strict';
const fs = require('fs');
const nodePath = require('path');
// os caminhos do Windows são montados com path.win32 mesmo rodando em outro sistema (testes, CI no Linux)
let path = nodePath;

function firstExisting(candidates, exists) {
  for (const c of candidates) {
    if (c && exists(c)) return c;
  }
  return null;
}

function pathDirs(env) {
  return String(env.PATH || env.Path || '').split(path.delimiter).map((d) => d.trim()).filter(Boolean);
}

function resolveGitBash(env, exists) {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean);
  const hard = [];
  for (const r of roots) {
    hard.push(path.join(r, 'Git', 'bin', 'bash.exe'));
  }
  const direct = firstExisting(hard, exists);
  if (direct) return direct;
  for (const dir of pathDirs(env)) {
    const m = /^(.*[\\/]Git)[\\/](?:cmd|bin|mingw64[\\/]bin|usr[\\/]bin)[\\/]?$/i.exec(dir);
    if (m) {
      const candidate = firstExisting([path.join(m[1], 'bin', 'bash.exe'), path.join(m[1], 'usr', 'bin', 'bash.exe')], exists);
      if (candidate) return candidate;
    }
  }
  return null;
}

function detectShells(opts) {
  const env = (opts && opts.env) || process.env;
  const platform = (opts && opts.platform) || process.platform;
  const exists = (opts && opts.exists) || ((p) => { try { return fs.existsSync(p); } catch { return false; } });
  const shells = [];
  path = platform === 'win32' ? nodePath.win32 : nodePath.posix;

  if (platform === 'win32') {
    const windir = env.WINDIR || env.SystemRoot || 'C:\\Windows';
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const localApp = env.LOCALAPPDATA || '';

    const powershell = path.join(windir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (exists(powershell)) shells.push({ id: 'powershell', name: 'Windows PowerShell', icon: 'terminal-powershell', shellPath: powershell });

    const pwsh = firstExisting([
      path.join(pf, 'PowerShell', '7', 'pwsh.exe'),
      path.join(pf, 'PowerShell', '7-preview', 'pwsh.exe'),
      path.join(localApp, 'Microsoft', 'WindowsApps', 'pwsh.exe'),
    ], exists);
    if (pwsh) shells.push({ id: 'pwsh', name: 'PowerShell 7', icon: 'terminal-powershell', shellPath: pwsh });

    const cmd = path.join(windir, 'System32', 'cmd.exe');
    if (exists(cmd)) shells.push({ id: 'cmd', name: 'Prompt de Comando', icon: 'terminal-cmd', shellPath: cmd });

    const gitBash = resolveGitBash(env, exists);
    if (gitBash) shells.push({ id: 'gitbash', name: 'Git Bash', icon: 'terminal-bash', shellPath: gitBash, shellArgs: ['--login', '-i'] });

    const wsl = path.join(windir, 'System32', 'wsl.exe');
    if (exists(wsl)) shells.push({ id: 'wsl', name: 'WSL', icon: 'terminal-linux', shellPath: wsl });
  } else {
    const candidates = [
      { id: 'bash', name: 'Bash', paths: ['/bin/bash', '/usr/bin/bash'] },
      { id: 'zsh', name: 'Zsh', paths: ['/bin/zsh', '/usr/bin/zsh'] },
      { id: 'fish', name: 'Fish', paths: ['/usr/bin/fish', '/usr/local/bin/fish', '/opt/homebrew/bin/fish'] },
      { id: 'sh', name: 'Shell (sh)', paths: ['/bin/sh', '/usr/bin/sh'] },
    ];
    for (const c of candidates) {
      const found = firstExisting(c.paths, exists);
      if (found) shells.push({ id: c.id, name: c.name, icon: 'terminal-bash', shellPath: found });
    }
  }

  return shells;
}

module.exports = { detectShells };
