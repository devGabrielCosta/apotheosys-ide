'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MemoryStore, RulesStore, SkillsStore, parseFrontmatter, tokens, normalize } = require('../knowledge');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apo-kb-'));
}

test('normaliza acentos com a faixa unicode certa', () => {
  assert.equal(normalize('Ação Público'), 'acao publico');
});

test('aceita siglas de duas letras', () => {
  const t = tokens('Ajustar a UI em TS e o DB do PR');
  ['ui', 'ts', 'db', 'pr'].forEach((x) => assert.ok(t.includes(x), x));
  assert.ok(!t.includes('em'));
});

test('BM25 acha por sinônimo e sigla', () => {
  const store = new MemoryStore(tmp());
  const cwd = tmp();
  store.save(cwd, { text: 'O banco de dados usa DynamoDB single table', tags: ['dynamo'], scope: 'project', type: 'arquitetura' });
  store.save(cwd, { text: 'Prefere tailwind para estilos', tags: ['css'], scope: 'global', type: 'preferencia' });
  store.save(cwd, { text: 'Rodar npm run check antes de commitar', tags: ['git'], scope: 'project', type: 'comando' });
  const db = store.search(cwd, { query: 'como está o db?', limit: 3, minScore: 0.1 });
  assert.match(db[0].text, /DynamoDB/);
  const css = store.search(cwd, { query: 'css', limit: 3, minScore: 0.1 });
  assert.match(css[0].text, /tailwind/);
  const only = store.search(cwd, { query: 'commit', types: ['comando'], minScore: 0.1 });
  assert.equal(only.length, 1);
});

test('touch não reescreve o memory.json do projeto', async () => {
  const g = tmp();
  const cwd = tmp();
  const store = new MemoryStore(g);
  store.save(cwd, { text: 'usar pnpm sempre', tags: ['pnpm'], scope: 'project' });
  const file = store.file('project', cwd);
  const before = fs.statSync(file).mtimeMs;
  await new Promise((r) => setTimeout(r, 20));
  store.search(cwd, { query: 'pnpm', touch: true, minScore: 0.1 });
  store.flushHits();
  assert.equal(fs.statSync(file).mtimeMs, before);
  assert.equal(new MemoryStore(g).all(cwd)[0].hits, 1);
});

test('memórias parecidas são mescladas', () => {
  const store = new MemoryStore(tmp());
  const cwd = tmp();
  store.save(cwd, { text: 'o usuário odeia comentários no código', tags: ['estilo'], scope: 'global' });
  const r = store.save(cwd, { text: 'o usuário odeia comentários no código', tags: ['codigo'], scope: 'global' });
  assert.ok(r.merged);
  assert.equal(store.all(cwd).length, 1);
  assert.deepEqual(store.all(cwd)[0].tags.sort(), ['codigo', 'estilo']);
});

test('regras: não duplica e ignora itens inválidos', () => {
  const g = tmp();
  const cwd = tmp();
  const rules = new RulesStore(g);
  rules.add(cwd, { text: 'Nunca use travessão.', scope: 'global' });
  const dup = rules.add(cwd, { text: 'nunca use travessão.', scope: 'global' });
  assert.ok(dup.duplicate);
  fs.writeFileSync(rules.file('global', cwd), JSON.stringify({ rules: [{ text: { x: 1 } }, null, { id: 'ok', text: 'valida' }] }));
  assert.deepEqual(rules.list(cwd).map((r) => r.text), ['valida']);
});

test('frontmatter com bloco multilinha, aspas e lista', () => {
  const { meta, body } = parseFrontmatter('---\nname: "minha: skill"\ndescription: >\n  Faz uma coisa\n  em duas linhas\ntags:\n  - a\n  - "b"\n---\ncorpo');
  assert.equal(meta.name, 'minha: skill');
  assert.equal(meta.description, 'Faz uma coisa em duas linhas');
  assert.deepEqual(meta.tags, ['a', 'b']);
  assert.equal(body, 'corpo');
});

test('skills: cria com descrição segura e só reescreve as próprias', () => {
  const home = tmp();
  const store = new SkillsStore();
  store.dirs = () => [{ scope: 'project', dir: path.join(home, 'p') }, { scope: 'global', dir: path.join(home, 'g') }];
  const slug = store.create(home, { name: 'Revisar Acessibilidade', description: 'Usa: dois pontos\ne quebra', body: 'passos', scope: 'project' });
  assert.equal(slug, 'revisar-acessibilidade');
  const s = store.list(home)[0];
  assert.equal(s.description, 'Usa: dois pontos e quebra');
  assert.throws(() => store.create(home, { name: slug, description: 'x', body: 'y', scope: 'project' }));
  store.create(home, { name: slug, description: 'nova', body: 'y', scope: 'project', overwrite: true });
  assert.equal(store.list(home)[0].description, 'nova');
  fs.mkdirSync(path.join(home, 'g', 'alheia'), { recursive: true });
  fs.writeFileSync(path.join(home, 'g', 'alheia', 'SKILL.md'), '---\nname: alheia\ndescription: x\n---\nx');
  assert.throws(() => store.create(home, { name: 'alheia', description: 'x', body: 'y', scope: 'global', overwrite: true }));
});
