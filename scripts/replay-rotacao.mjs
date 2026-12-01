#!/usr/bin/env node
// Replay offline da sessão rotativa: relê as conversas reais do Claude Code desta máquina
// (~/.claude/projects/*/*.jsonl, só leitura, nada sai do computador) e simula quanto contexto
// cada pedido teria reprocessado se a sessão fosse renovada a partir do Livro da conversa.
//
//   node scripts/replay-rotacao.mjs [--dias 14] [--ocioso 10] [--teto 80000] [--minimo 20000] [--pacote 6000]
//
// Custo comparado em "unidades de entrada": entrada nova 1x, escrita de cache 1,25x, leitura de
// cache 0,1x (proporção de preço da API). Mede só o custo; a qualidade da resposta depois da
// renovação depende do pacote de reidratação e das ferramentas conversa_*.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && Number(process.argv[i + 1]) >= 0 ? Number(process.argv[i + 1]) : def;
};
const DAYS = arg('dias', 14);
const IDLE_MIN = arg('ocioso', 10);
const MAX_CTX = arg('teto', 80000);
const MIN_CTX = arg('minimo', 20000);
const PACK = arg('pacote', 6000);
const root = process.env.APO_REPLAY_ROOT || path.join(os.homedir(), '.claude', 'projects');
const since = Date.now() - DAYS * 86400000;

const W = { input: 1, write: 1.25, read: 0.1 };
const units = (u) => u.input * W.input + u.write * W.write + u.read * W.read;

export function replay(lines, opt) {
  const o = { idleMin: IDLE_MIN, maxCtx: MAX_CTX, minCtx: MIN_CTX, pack: PACK, ...(opt || {}) };
  const real = { input: 0, write: 0, read: 0 };
  const sim = { input: 0, write: 0, read: 0 };
  let offset = 0;
  let lastAt = 0;
  let lastCtx = 0;
  let turns = 0;
  let rotations = 0;
  for (const raw of lines) {
    let e;
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    if (e.isSidechain) continue;
    const at = Date.parse(e.timestamp || '') || lastAt;
    const isUserTurn = e.type === 'user' && e.message && (typeof e.message.content === 'string' || (Array.isArray(e.message.content) && e.message.content.some((c) => c && c.type === 'text')) ) && !(Array.isArray(e.message.content) && e.message.content.some((c) => c && c.type === 'tool_result'));
    if (isUserTurn) {
      turns++;
      const idle = lastAt && at - lastAt > o.idleMin * 60000;
      const simCtx = Math.max(0, lastCtx - offset);
      if (simCtx > o.pack && ((idle && simCtx >= o.minCtx) || simCtx >= o.maxCtx)) {
        offset = lastCtx - o.pack;
        rotations++;
      }
    }
    const u = e.type === 'assistant' && e.message && e.message.usage;
    if (u) {
      const r = { input: u.input_tokens || 0, write: u.cache_creation_input_tokens || 0, read: u.cache_read_input_tokens || 0 };
      const ctx = r.input + r.write + r.read;
      // a própria compactação do Claude Code derrubou o contexto: a simulação acompanha
      if (ctx < lastCtx * 0.5 && ctx - offset < o.pack) offset = 0;
      const sctx = Math.max(Math.min(ctx, o.pack), ctx - offset);
      const k = ctx ? sctx / ctx : 1;
      real.input += r.input;
      real.write += r.write;
      real.read += r.read;
      sim.input += r.input * k;
      sim.write += r.write * k;
      sim.read += r.read * k;
      lastCtx = ctx;
    }
    if (at) lastAt = at;
  }
  return { real, sim, turns, rotations };
}

function main() {
  const files = [];
  for (const proj of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const dir = path.join(root, proj);
    let list = [];
    try {
      list = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of list) {
      if (!f.endsWith('.jsonl')) continue;
      const full = path.join(dir, f);
      const st = fs.statSync(full);
      if (st.mtimeMs >= since) files.push({ full, proj, size: st.size });
    }
  }
  const tot = { real: { input: 0, write: 0, read: 0 }, sim: { input: 0, write: 0, read: 0 }, turns: 0, rotations: 0 };
  const rows = [];
  for (const f of files) {
    const r = replay(fs.readFileSync(f.full, 'utf8').split('\n'));
    if (!r.turns) continue;
    for (const k of ['input', 'write', 'read']) {
      tot.real[k] += r.real[k];
      tot.sim[k] += r.sim[k];
    }
    tot.turns += r.turns;
    tot.rotations += r.rotations;
    rows.push({ proj: f.proj, turns: r.turns, rot: r.rotations, real: units(r.real), sim: units(r.sim) });
  }
  rows.sort((a, b) => b.real - a.real);
  const M = (n) => `${(n / 1e6).toFixed(2)}M`;
  console.log(`Conversas: ${rows.length} (últimos ${DAYS} dias) · pedidos: ${tot.turns} · renovações simuladas: ${tot.rotations}`);
  console.log(`Política: ocioso > ${IDLE_MIN} min com contexto >= ${MIN_CTX}, ou contexto >= ${MAX_CTX}; pacote ${PACK} tokens`);
  console.log(`Tokens de entrada reprocessados: real ${M(tot.real.input + tot.real.write + tot.real.read)} · com rotação ${M(tot.sim.input + tot.sim.write + tot.sim.read)}`);
  const ur = units(tot.real);
  const us = units(tot.sim);
  console.log(`Custo em unidades de entrada: real ${M(ur)} · com rotação ${M(us)} · economia ${ur ? Math.round((1 - us / ur) * 100) : 0}%`);
  console.log('\nMaiores conversas:');
  rows.slice(0, 8).forEach((r) => console.log(`  ${r.proj.slice(-40).padEnd(40)} pedidos ${String(r.turns).padStart(4)} · renovações ${String(r.rot).padStart(3)} · ${M(r.real)} → ${M(r.sim)}`));
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}` || process.argv[1].endsWith('replay-rotacao.mjs')) main();
