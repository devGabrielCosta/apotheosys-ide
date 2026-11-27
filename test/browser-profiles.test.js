'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-home-'));
  process.env.APO_HOME_DIR = dir;
  delete require.cache[require.resolve('../browser-profiles')];
  return dir;
}

function writeExt(dir, name, extra) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name, version: '1.0.0', manifest_version: 3, ...extra }));
  return dir;
}

test('perfis: padrão ativo, criar, trocar e apagar', () => {
  freshHome();
  const P = require('../browser-profiles');
  assert.equal(P.activeProfile(), '');
  assert.deepEqual(P.listProfiles().find((p) => p.active).name, '');

  P.createProfile('Trabalho');
  assert.equal(P.activeProfile(), 'Trabalho');
  assert.ok(P.listProfiles().some((p) => p.name === 'Trabalho' && p.active));

  P.setProfile('');
  assert.equal(P.activeProfile(), '');

  P.setProfile('Trabalho');
  P.clearProfile('Trabalho');
  assert.equal(P.activeProfile(), '');
  assert.ok(!P.listProfiles().some((p) => p.name === 'Trabalho'));
});

test('perfis: nome é sanitizado em pasta segura', () => {
  freshHome();
  const P = require('../browser-profiles');
  assert.equal(P.safeName('Casa / Pessoal!!'), 'Casa-Pessoal');
});

test('extensões: adicionar pasta válida, resolver nome e remover', () => {
  const home = freshHome();
  const P = require('../browser-profiles');
  const ext = writeExt(path.join(home, 'ext-a'), 'uBlock Teste');
  P.addExtensionDir(ext);
  const list = P.listExtensions();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'uBlock Teste');
  assert.equal(list[0].mv, 3);
  P.removeExtensionDir(ext);
  assert.equal(P.listExtensions().length, 0);
});

test('extensões: pasta sem manifest é rejeitada', () => {
  const home = freshHome();
  const P = require('../browser-profiles');
  fs.mkdirSync(path.join(home, 'vazio'), { recursive: true });
  assert.throws(() => P.addExtensionDir(path.join(home, 'vazio')), /manifest/);
});

test('extensões: nome localizado __MSG__ resolve pelo _locales', () => {
  const home = freshHome();
  const P = require('../browser-profiles');
  const dir = writeExt(path.join(home, 'loc'), '__MSG_appName__', { default_locale: 'en' });
  fs.mkdirSync(path.join(dir, '_locales', 'en'), { recursive: true });
  fs.writeFileSync(path.join(dir, '_locales', 'en', 'messages.json'), JSON.stringify({ appName: { message: 'Dark Reader' } }));
  P.addExtensionDir(dir);
  assert.equal(P.listExtensions()[0].name, 'Dark Reader');
});

// no macOS o Chrome fica em ~/Library, que o teste não consegue redirecionar
test('importar do Chrome: varre User Data, pega a versão mais recente e ignora temas', { skip: process.platform === 'darwin' }, () => {
  const home = freshHome();
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.LOCALAPPDATA = home;
  process.env.XDG_CONFIG_HOME = home;
  // onde o Chrome guarda os perfis: Windows em LOCALAPPDATA, Linux em ~/.config
  const userData = process.platform === 'win32' ? path.join(home, 'Google', 'Chrome', 'User Data') : path.join(home, 'google-chrome');
  try {
    const P = require('../browser-profiles');
    const extRoot = path.join(userData, 'Default', 'Extensions', 'abcdefghijklmno');
    writeExt(path.join(extRoot, '1.0.0_0'), 'Velha');
    const nova = writeExt(path.join(extRoot, '2.0.0_0'), 'Extensão Real');
    const tema = path.join(userData, 'Default', 'Extensions', 'themexxxxxxxxxx');
    writeExt(path.join(tema, '1.0_0'), 'Meu Tema Escuro', { theme: { colors: {} } });
    const found = P.findChromeExtensions();
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.equal(found[0].name, 'Extensão Real');
    assert.equal(path.normalize(found[0].path), path.normalize(nova));
    const imported = P.importChromeExtensions(found.map((f) => f.path));
    assert.ok(imported.some((d) => path.normalize(d) === path.normalize(nova)));
    assert.equal(P.listExtensions()[0].name, 'Extensão Real');
  } finally {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
  }
});
