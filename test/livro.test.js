'use strict';
// Livro da conversa: registro de cada pedido e do que foi feito, fora do contexto da IA, com um
// Estado vivo (objetivos, decisões, regras, pendências) e ferramentas conversa_* para consultar.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { Ledger, ledgerUpdatePrompt } = require('../lib/ledger');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apo-livro-'));

test('Livro: grava cada pedido, busca por assunto, lê por número e responde por arquivo', () => {
  const dir = tmp();
  try {
    const led = new Ledger(dir, '2026-12-01-abcd');
    led.append({ user: 'tira o anúncio entre as fases', answer: 'Removi o intersticial de win_screen.dart.', files: ['Jogo 2/lib/screens/win_screen.dart'], commands: ['flutter analyze'] });
    led.append({ user: 'publica a 1.0.3 no Play Console', answer: 'AAB enviado para revisão.', files: [] });
    led.append({ user: 'no tutorial o trio de gatinhos precisa de destaque', answer: 'Destaque do trio entrou no tutorial_script.dart.', files: ['Jogo 2/lib/game/tutorial_script.dart'] });
    assert.equal(led.count(), 3);
    const r = led.search('anúncio entre fases');
    assert.equal(r[0].n, 1);
    assert.match(r[0].resumo, /intersticial/);
    const lidas = led.read(2, 3);
    assert.deepEqual(lidas.map((e) => e.n), [2, 3]);
    assert.match(lidas[1].pedido, /trio de gatinhos/);
    const arq = led.byFile('win_screen.dart');
    assert.deepEqual(arq.entradas.map((e) => e.n), [1]);
    // uma linha cortada no fim (queda no meio da gravação) não quebra o Livro
    fs.appendFileSync(led.file, '{"n":4,"user":"meio');
    assert.equal(new Ledger(dir, '2026-12-01-abcd').count(), 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Estado vivo: decisões com a entrada de origem; decisão substituída fica marcada e sai do que vale', () => {
  const dir = tmp();
  try {
    const led = new Ledger(dir, 'conv-1');
    led.append({ user: 'nunca mostrar anúncio entre fases', answer: 'ok' });
    led.mergeState({ objetivos: ['lançar a 1.0.4'], decisoes_novas: [{ texto: 'Anúncio nunca entre fases; só premiado e opcional', arquivos: ['win_screen.dart'] }], regras: ['preço sempre termina em 0.99'], pendencias: ['traduzir o tutorial'] }, 1);
    let st = led.stateText();
    assert.match(st, /Anúncio nunca entre fases.*\[win_screen\.dart\] \(entrada 1\)/);
    assert.match(st, /preço sempre termina em 0\.99/);
    led.append({ user: 'pode mostrar anúncio entre fases a cada 5 vitórias', answer: 'ok' });
    led.mergeState({ decisoes_substituidas: ['Anúncio nunca entre fases'], decisoes_novas: [{ texto: 'Intersticial a cada 5 vitórias', arquivos: ['win_screen.dart'] }] }, 2);
    st = led.stateText();
    assert.doesNotMatch(st, /Anúncio nunca entre fases/);
    assert.match(st, /Intersticial a cada 5 vitórias.*\(entrada 2\)/);
    // listas que a IA não mandou continuam como estavam
    assert.match(st, /lançar a 1\.0\.4/);
    // a decisão que vale para o arquivo aparece na consulta por arquivo
    assert.equal(led.byFile('lib/screens/win_screen.dart').decisoes[0].texto, 'Intersticial a cada 5 vitórias');
    // o prompt da IA barata leva o estado atual e a entrada nova
    const p = ledgerUpdatePrompt(st, led.entries()[1]);
    assert.match(p, /entrada 2/);
    assert.match(p, /decisoes_substituidas/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ferramentas conversa_*: qualquer IA consulta o Livro da conversa aberta', async () => {
  const dir = tmp();
  try {
    const led = new Ledger(dir, 'conv-mcp');
    led.append({ user: 'configura o AdMob do Kitty Yarn Rush', answer: 'IDs de banner, intersticial e premiado configurados.', files: ['Jogo 2/lib/ads.dart'] });
    led.mergeState({ decisoes_novas: [{ texto: 'Anúncios só premiados', arquivos: ['ads.dart'] }] }, 1);
    const ptr = path.join(dir, 'ptr.json');
    fs.writeFileSync(ptr, JSON.stringify({ dir, id: 'conv-mcp' }));
    const server = path.join(__dirname, '..', 'mcp', 'apotheosys-server.mjs');
    const child = cp.spawn(process.execPath, [server], { env: { ...process.env, APO_CWD: dir, APO_STORAGE: dir, APO_HAS_PROJECT: '0', APO_LEDGER_POINTER: ptr, APO_TOOLSET: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const waiting = new Map();
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const m = line.trim() ? JSON.parse(line) : null;
        if (m && waiting.has(m.id)) {
          waiting.get(m.id)(m);
          waiting.delete(m.id);
        }
      }
    });
    let seq = 0;
    const rpc = (method, params) =>
      new Promise((ok) => {
        const id = ++seq;
        waiting.set(id, ok);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    try {
      const names = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
      for (const n of ['conversa_estado', 'conversa_buscar', 'conversa_ler', 'conversa_arquivo']) assert.ok(names.includes(n), n);
      const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result.content[0].text;
      assert.match(await call('conversa_estado', {}), /Anúncios só premiados/);
      assert.match(await call('conversa_buscar', { consulta: 'AdMob' }), /configura o AdMob/);
      assert.match(await call('conversa_ler', { de: 1 }), /IDs de banner/);
      assert.match(await call('conversa_arquivo', { caminho: 'ads.dart' }), /Anúncios só premiados/);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pacote de reidratação: Estado vivo, resumos recentes, entrada antiga ligada ao pedido e a última troca', () => {
  const { rehydrationPack } = require('../lib/ledger');
  const dir = tmp();
  try {
    const led = new Ledger(dir, 'conv-pack');
    led.append({ user: 'configura o AdMob com banner no menu', answer: 'Banner no menu configurado.' });
    for (let i = 0; i < 7; i++) led.append({ user: `ajuste de fase ${i}`, answer: `fase ${i} ajustada` });
    led.mergeState({ pendencias: ['traduzir o tutorial'] }, 8);
    const p = rehydrationPack(led, 'o banner do AdMob sumiu do menu');
    assert.match(p, /Pendências:\n- traduzir o tutorial/);
    assert.match(p, /Últimos pedidos[\s\S]*#8 ajuste de fase 6/);
    assert.doesNotMatch(p.split('Entradas antigas')[0], /#1 /); // a #1 não está entre as recentes...
    assert.match(p, /Entradas antigas[\s\S]*#1 configura o AdMob/); // ...mas a busca traz
    assert.match(p, /Última troca completa \(#8\)/);
    assert.equal(rehydrationPack(new Ledger(dir, 'vazia'), 'x'), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guarda: decisões do Livro presas ao arquivo aparecem uma vez antes da edição', () => {
  const { checkDecisions } = require('../mcp/hooks/guard');
  const dir = tmp();
  const sess = `teste-dec-${process.pid}-${Date.now()}`;
  try {
    const led = new Ledger(dir, 'conv-dec');
    led.append({ user: 'anúncio só premiado', answer: 'ok' });
    led.mergeState({ decisoes_novas: [{ texto: 'Anúncio só premiado e opcional', arquivos: ['lib/ads.dart'] }] }, 1);
    const ptr = path.join(dir, 'ptr.json');
    fs.writeFileSync(ptr, JSON.stringify({ dir, id: 'conv-dec' }));
    const ev = (f) => ({ session_id: sess, tool_name: 'Edit', tool_input: { file_path: path.join(dir, f) } });
    const why = checkDecisions(ev('lib/ads.dart'), ptr);
    assert.match(why, /Antes de editar "ads\.dart"[\s\S]*Anúncio só premiado e opcional \(entrada 1\)[\s\S]*repita a mesma chamada/);
    assert.equal(checkDecisions(ev('lib/ads.dart'), ptr), null); // repetir libera
    assert.equal(checkDecisions(ev('lib/shop.dart'), ptr), null); // arquivo sem decisão
    // decisão nova para o arquivo: avisa de novo
    led.mergeState({ decisoes_novas: [{ texto: 'Premiado dá 2 vidas', arquivos: ['ads.dart'] }] }, 2);
    assert.match(checkDecisions(ev('lib/ads.dart'), ptr), /Premiado dá 2 vidas/);
    assert.equal(checkDecisions(ev('lib/ads.dart'), ''), null); // sem Livro: nada
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.join(os.tmpdir(), 'apotheosys-guard', `${sess}.decisoes.json`), { force: true });
  }
});

test('replay da rotação: renova depois de ociosidade e no teto, e o custo simulado cai', async () => {
  const { replay } = await import('../scripts/replay-rotacao.mjs');
  const t = (m) => new Date(Date.UTC(2026, 11, 1, 10, m)).toISOString();
  const user = (m, text) => JSON.stringify({ type: 'user', timestamp: t(m), message: { content: text } });
  const asst = (m, read) => JSON.stringify({ type: 'assistant', timestamp: t(m), message: { usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: read } } });
  const lines = [user(0, 'a'), asst(1, 50000), asst(2, 60000), user(3, 'b'), asst(4, 70000), user(30, 'c (voltou depois de 26 min)'), asst(31, 71000), asst(32, 72000)];
  const r = replay(lines, { idleMin: 10, maxCtx: 80000, minCtx: 20000, pack: 6000 });
  assert.equal(r.turns, 3);
  assert.equal(r.rotations, 1);
  const sum = (u) => u.input + u.write + u.read;
  assert.ok(sum(r.sim) < sum(r.real) * 0.75, `${sum(r.sim)} vs ${sum(r.real)}`);
});

test('Livro: gravar não relê tudo, e depois de uma linha cortada a próxima entrada fica inteira', () => {
  const dir = tmp();
  try {
    const led = new Ledger(dir, 'conv-rapida');
    const big = 'x'.repeat(8000);
    const t = Date.now();
    for (let i = 0; i < 150; i++) led.append({ user: `pedido ${i}`, answer: big });
    assert.ok(Date.now() - t < 3000, `150 gravações em ${Date.now() - t} ms`);
    led.setSummary(150, 'resumo novo');
    assert.equal(led.entries()[149].resumo, 'resumo novo');
    // outro processo (o servidor MCP) lê do disco e vê o mesmo
    const fresh = new Ledger(dir, 'conv-rapida');
    assert.equal(fresh.count(), 150);
    fs.appendFileSync(led.file, '{"n":151,"user":"cort');
    led.append({ user: 'depois da queda', answer: 'ok' });
    const list = new Ledger(dir, 'conv-rapida').entries();
    assert.equal(list[list.length - 1].user, 'depois da queda');
    assert.equal(list[list.length - 1].n, 151);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Estado vivo em lote: uma chamada para vários pedidos, palavras-chave entram na busca, apagar leva tudo', () => {
  const { applyLedgerUpdate } = require('../lib/ledger');
  const dir = tmp();
  try {
    const led = new Ledger(dir, 'conv-lote');
    led.append({ user: 'permite que eu atualize direto da IDE', answer: 'Botão Atualizar agora baixa e instala.' });
    led.append({ user: 'tira o banner do menu', answer: 'Banner removido de menu.dart.', files: ['lib/menu.dart'] });
    const batch = led.entries();
    const p = ledgerUpdatePrompt('', batch);
    assert.match(p, /entradas 1, 2/);
    assert.match(p, /\(entrada 1\)[\s\S]*\(entrada 2\)/);
    assert.match(p, /"palavras"/);
    // resposta como a IA barata devolve (chaves como texto)
    const j = {
      resumos: { 1: 'Atualização pela IDE com o botão Atualizar agora.', 2: 'Banner do menu removido.' },
      palavras: { 1: ['instalar versão nova', 'update', 'atualizar'], 2: ['anúncio', 'propaganda'] },
      decisoes_novas: [{ texto: 'Sem banner no menu', arquivos: ['menu.dart'], entrada: 2 }, { texto: 'Atualizar sem sair da IDE', entrada: 1 }],
      pendencias: ['testar o instalador'],
    };
    assert.equal(applyLedgerUpdate(led, j, batch), true);
    const list = led.entries();
    assert.equal(list[0].resumo, 'Atualização pela IDE com o botão Atualizar agora.');
    assert.match(list[1].palavras, /propaganda/);
    assert.match(led.stateText(), /Sem banner no menu \[menu\.dart\] \(entrada 2\)/);
    assert.match(led.stateText(), /Atualizar sem sair da IDE \(entrada 1\)/);
    // a busca acha pelo sinônimo, que não aparece no pedido nem na resposta
    assert.equal(led.search('propaganda')[0].n, 2);
    assert.equal(led.search('instalar versão nova')[0].n, 1);
    // formato antigo (uma entrada, "resumo") continua aceito
    led.append({ user: 'x', answer: 'y' });
    applyLedgerUpdate(led, { resumo: 'resumo antigo' }, led.entries()[2]);
    assert.equal(led.entries()[2].resumo, 'resumo antigo');
    led.remove();
    assert.equal(new Ledger(dir, 'conv-lote').count(), 0);
    assert.equal(led.stateText(), '');
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
