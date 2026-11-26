'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = () => process.env.APO_HOME_DIR || path.join(os.homedir(), '.apotheosys');
const PROFILES_DIR = () => path.join(HOME(), 'browser-profiles');
const PROFILE_CONFIG = () => path.join(HOME(), 'browser.json');
const EXTENSIONS_DIR = () => path.join(HOME(), 'browser-extensions');
const EXTENSIONS_LIST = () => path.join(HOME(), 'browser-extensions.json');

const DEFAULT_PROFILE = 'Compartilhado';

function safeName(name) {
  return String(name || '').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function activeProfile() {
  const parsed = readJson(PROFILE_CONFIG(), {});
  return safeName(parsed && parsed.profile);
}

function listProfiles() {
  const active = activeProfile();
  const names = [];
  try {
    for (const entry of fs.readdirSync(PROFILES_DIR(), { withFileTypes: true })) {
      if (entry.isDirectory()) names.push(entry.name);
    }
  } catch {}
  const profiles = [{ name: '', label: DEFAULT_PROFILE, active: !active }];
  names.sort((a, b) => a.localeCompare(b)).forEach((name) => profiles.push({ name, label: name, active: name === active }));
  return profiles;
}

function setProfile(name) {
  const safe = safeName(name);
  fs.mkdirSync(HOME(), { recursive: true });
  if (safe) fs.mkdirSync(path.join(PROFILES_DIR(), safe), { recursive: true });
  fs.writeFileSync(PROFILE_CONFIG(), JSON.stringify({ profile: safe }, null, 2));
  return safe;
}

function createProfile(name) {
  const safe = safeName(name);
  if (!safe) throw new Error('Nome de perfil inválido.');
  fs.mkdirSync(path.join(PROFILES_DIR(), safe), { recursive: true });
  return setProfile(safe);
}

function clearProfile(name) {
  const safe = safeName(name);
  if (!safe) throw new Error('O perfil compartilhado não pode ser apagado por aqui.');
  const dir = path.join(PROFILES_DIR(), safe);
  fs.rmSync(dir, { recursive: true, force: true });
  if (activeProfile() === safe) setProfile('');
  return true;
}

function listedDirs() {
  const parsed = readJson(EXTENSIONS_LIST(), []);
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.extensions) ? parsed.extensions : [];
  return list.filter((p) => typeof p === 'string' && p);
}

function writeDirs(dirs) {
  const unique = [...new Set(dirs.map((d) => path.normalize(d)))];
  fs.mkdirSync(HOME(), { recursive: true });
  fs.writeFileSync(EXTENSIONS_LIST(), JSON.stringify(unique, null, 2));
  return unique;
}

function manifestName(dir) {
  const manifest = readJson(path.join(dir, 'manifest.json'), null);
  if (!manifest) return null;
  let name = String(manifest.name || '');
  const short = String(manifest.short_name || '');
  const m = name.match(/^__MSG_(\w+)__$/);
  if (m) {
    const locale = manifest.default_locale || 'en';
    const messages = readJson(path.join(dir, '_locales', locale, 'messages.json'), null) || readJson(path.join(dir, '_locales', 'en', 'messages.json'), null);
    const key = Object.keys(messages || {}).find((k) => k.toLowerCase() === m[1].toLowerCase());
    if (key && messages[key] && messages[key].message) name = messages[key].message;
    else name = short || m[1];
  }
  return { name: name || short || path.basename(dir), version: String(manifest.version || ''), mv: Number(manifest.manifest_version || 0), isTheme: !!manifest.theme };
}

function listExtensions() {
  const folder = [];
  try {
    for (const entry of fs.readdirSync(EXTENSIONS_DIR(), { withFileTypes: true })) {
      if (entry.isDirectory()) folder.push(path.join(EXTENSIONS_DIR(), entry.name));
    }
  } catch {}
  const all = [...new Set([...listedDirs(), ...folder].map((d) => path.normalize(d)))];
  return all
    .map((dir) => {
      const info = manifestName(dir);
      return info ? { path: dir, name: info.name, version: info.version, mv: info.mv } : null;
    })
    .filter(Boolean);
}

function addExtensionDir(dir) {
  const full = path.normalize(String(dir || ''));
  if (!manifestName(full)) throw new Error('Essa pasta não tem manifest.json de extensão.');
  return writeDirs([...listedDirs(), full]);
}

function removeExtensionDir(dir) {
  const full = path.normalize(String(dir || ''));
  return writeDirs(listedDirs().filter((d) => path.normalize(d) !== full));
}

function chromeUserDataDirs() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  if (process.platform === 'win32') {
    return [
      path.join(local, 'Google', 'Chrome', 'User Data'),
      path.join(local, 'Microsoft', 'Edge', 'User Data'),
      path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data'),
    ];
  }
  if (process.platform === 'darwin') {
    const base = path.join(os.homedir(), 'Library', 'Application Support');
    return [path.join(base, 'Google', 'Chrome'), path.join(base, 'Microsoft Edge'), path.join(base, 'BraveSoftware', 'Brave-Browser')];
  }
  const cfg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return [path.join(cfg, 'google-chrome'), path.join(cfg, 'microsoft-edge'), path.join(cfg, 'BraveSoftware', 'Brave-Browser')];
}

function latestVersionDir(extDir) {
  let best = null;
  try {
    for (const entry of fs.readdirSync(extDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(extDir, entry.name);
      if (fs.existsSync(path.join(dir, 'manifest.json'))) best = dir;
    }
  } catch {}
  return best;
}

function findChromeExtensions() {
  const found = new Map();
  for (const userData of chromeUserDataDirs()) {
    let profiles = [];
    try {
      profiles = fs.readdirSync(userData, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      continue;
    }
    for (const profile of profiles) {
      const extRoot = path.join(userData, profile, 'Extensions');
      let ids = [];
      try {
        ids = fs.readdirSync(extRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
      } catch {
        continue;
      }
      for (const id of ids) {
        if (id === 'Temp') continue;
        const dir = latestVersionDir(path.join(extRoot, id));
        if (!dir) continue;
        const info = manifestName(dir);
        if (!info || info.isTheme) continue;
        if (!found.has(id)) found.set(id, { id, path: dir, name: info.name, version: info.version });
      }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function importChromeExtensions(dirs) {
  const valid = (dirs || []).filter((d) => manifestName(d));
  return writeDirs([...listedDirs(), ...valid]);
}

module.exports = {
  DEFAULT_PROFILE,
  safeName,
  activeProfile,
  listProfiles,
  setProfile,
  createProfile,
  clearProfile,
  listExtensions,
  addExtensionDir,
  removeExtensionDir,
  findChromeExtensions,
  importChromeExtensions,
  paths: { HOME, PROFILES_DIR, PROFILE_CONFIG, EXTENSIONS_DIR, EXTENSIONS_LIST },
};
