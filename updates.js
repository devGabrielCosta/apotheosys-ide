'use strict';
// Aviso de versão nova e "o que há de novo".
// O repositório é privado: a API do GitHub responde 404 sem login. Então a versão mais nova vem das
// tags (git ls-remote, que usa a chave SSH de quem tem acesso) e a API fica como alternativa para
// quando o repositório for público.

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// saída do `git ls-remote --tags`: "<sha>\trefs/tags/v2.4.0" (e "^{}" das tags anotadas)
function latestFromTags(text) {
  let best = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /refs\/tags\/(v?\d+\.\d+\.\d+)(\^\{\})?$/.exec(line.trim());
    if (m && (!best || compareVersions(m[1], best) > 0)) best = m[1];
  }
  return best ? best.replace(/^v/, '') : null;
}

// run(exe, args, opts) -> {code, stdout}; fetchJson(url) -> objeto ou lança
async function latestVersion({ repo, run, fetchJson }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo || ''))) return null;
  if (run) {
    try {
      const r = await run('git', ['ls-remote', '--tags', `git@github.com:${repo}.git`], {
        timeoutMs: 20000,
        env: { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10', GIT_TERMINAL_PROMPT: '0' },
      });
      const v = r && r.code === 0 ? latestFromTags(r.out) : null;
      if (v) return { version: v, url: `https://github.com/${repo}/releases` };
    } catch {}
  }
  if (fetchJson) {
    try {
      const j = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`);
      const v = j && parseVersion(j.tag_name) ? String(j.tag_name).replace(/^v/, '') : null;
      if (v) return { version: v, url: j.html_url || `https://github.com/${repo}/releases` };
    } catch {}
  }
  return null;
}

// state: {lastCheck, dismissed}. Decide se confere agora (uma vez por dia).
function shouldCheck(state, now, everyMs = 24 * 3600 * 1000) {
  return !state || !state.lastCheck || now - state.lastCheck >= everyMs;
}

// Trecho do CHANGELOG.md de uma versão (de "## X.Y.Z" até o próximo "## ").
function changelogSection(text, version) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^##\\s+v?${String(version).replace(/\./g, '\\.')}\\b`).test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join('\n').trim() || null;
}

// Na ativação: registra a versão instalada e diz se acabou de atualizar.
// saved: {version, since, previous}. Devolve {state, updatedFrom}.
// existingUser: já havia estado da extensão (versão anterior à que passou a gravar a versão)
function noteVersion(saved, current, now, existingUser = false) {
  if (!saved || !saved.version) {
    if (existingUser) return { state: { version: current, since: now, previous: 'anterior' }, updatedFrom: 'anterior' };
    return { state: { version: current, since: now, previous: null }, updatedFrom: null };
  }
  if (saved.version === current) return { state: saved, updatedFrom: null };
  const upgraded = compareVersions(saved.version, current) < 0;
  return { state: { version: current, since: now, previous: saved.version }, updatedFrom: upgraded ? saved.version : null };
}

module.exports = { parseVersion, compareVersions, latestFromTags, latestVersion, shouldCheck, changelogSection, noteVersion };
