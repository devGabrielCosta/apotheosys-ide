'use strict';
const fs = require('fs');
const path = require('path');

const MANIFESTS = [
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Gemfile',
  '.git/HEAD',
];

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  'coverage',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  '.turbo',
  '.cache',
  'target',
]);

const DEFAULT_TTL_MS = 5000;
// arquivo de código acima disso (~800 linhas, o mesmo limite do prompt e do guarda de leitura) entra
// na lista "Arquivos grandes" do mapa, para a IA buscar o trecho em vez de ler o arquivo inteiro
const BIG_FILE_BYTES = 32 * 1024;
const BIG_FILES_SHOWN = 10;
const CODE_EXT = /\.(m?[jt]sx?|cjs|py|go|rs|java|kt|cs|cpp|cc|c|h|hpp|rb|php|swift|css|scss|vue|svelte)$/i;
const FILE_CAP = 500;
const MAX_DEPTH = 3;

const cache = new Map();

function statMtime(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function readTextSafe(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

function computeSignature(root) {
  const parts = [String(statMtime(root))];
  for (const rel of MANIFESTS) {
    const m = statMtime(path.join(root, rel));
    if (m) parts.push(`${rel}:${m}`);
  }
  try {
    const topDirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !IGNORED_DIRS.has(e.name) && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
    for (const name of topDirs) {
      const m = statMtime(path.join(root, name));
      if (m) parts.push(`dir:${name}:${m}`);
    }
  } catch {}
  return parts.join('|');
}

function hasGitUpwards(startDir) {
  let cur = path.resolve(String(startDir));
  while (true) {
    if (exists(path.join(cur, '.git'))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function detectStack(root, pkg) {
  const stack = new Set();
  if (pkg) {
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}) };
    if ((pkg.engines && pkg.engines.vscode) || pkg.contributes) stack.add('VS Code Extension');
    if (deps.typescript || exists(path.join(root, 'tsconfig.json'))) stack.add('TypeScript');
    if (deps.next) stack.add('Next.js');
    if (deps.nuxt) stack.add('Nuxt');
    if (deps.react) stack.add('React');
    if (deps.vue) stack.add('Vue');
    if (deps.svelte) stack.add('Svelte');
    if (deps['@angular/core']) stack.add('Angular');
    if (deps.vite) stack.add('Vite');
    if (deps.electron) stack.add('Electron');
    stack.add('Node');
  } else if (exists(path.join(root, 'tsconfig.json'))) {
    stack.add('TypeScript');
  }
  if (exists(path.join(root, 'pyproject.toml')) || exists(path.join(root, 'requirements.txt')) || exists(path.join(root, 'setup.py')) || exists(path.join(root, 'Pipfile'))) {
    stack.add('Python');
  }
  if (exists(path.join(root, 'Cargo.toml'))) stack.add('Rust');
  if (exists(path.join(root, 'go.mod'))) stack.add('Go');
  if (exists(path.join(root, 'pom.xml')) || exists(path.join(root, 'build.gradle')) || exists(path.join(root, 'build.gradle.kts'))) {
    stack.add('Java');
  }
  if (exists(path.join(root, 'composer.json'))) stack.add('PHP');
  if (exists(path.join(root, 'Gemfile'))) stack.add('Ruby');
  return [...stack];
}

function detectPackageManager(root, pkg) {
  const pmField = pkg && typeof pkg.packageManager === 'string' ? pkg.packageManager.toLowerCase() : '';
  if (exists(path.join(root, 'pnpm-lock.yaml')) || pmField.startsWith('pnpm')) return 'pnpm';
  if (exists(path.join(root, 'yarn.lock')) || pmField.startsWith('yarn')) return 'yarn';
  if (exists(path.join(root, 'bun.lockb')) || exists(path.join(root, 'bun.lock')) || pmField.startsWith('bun')) return 'bun';
  if (exists(path.join(root, 'package-lock.json')) || pkg) return 'npm';
  if (exists(path.join(root, 'uv.lock'))) return 'uv';
  if (exists(path.join(root, 'poetry.lock')) || /\[tool\.poetry\]/.test(readTextSafe(path.join(root, 'pyproject.toml')))) return 'poetry';
  if (exists(path.join(root, 'pyproject.toml')) || exists(path.join(root, 'requirements.txt')) || exists(path.join(root, 'Pipfile'))) return 'pip';
  if (exists(path.join(root, 'Cargo.toml'))) return 'cargo';
  if (exists(path.join(root, 'go.mod'))) return 'go';
  if (exists(path.join(root, 'composer.json'))) return 'composer';
  if (exists(path.join(root, 'Gemfile'))) return 'bundler';
  return '';
}

function npmScriptCmd(pm, key) {
  if (pm === 'pnpm') return key === 'test' ? 'pnpm test' : `pnpm run ${key}`;
  if (pm === 'yarn') return key === 'test' ? 'yarn test' : `yarn ${key}`;
  if (pm === 'bun') return `bun run ${key}`;
  return key === 'test' ? 'npm test' : `npm run ${key}`;
}

function detectScripts(root, pkg, pm) {
  const scripts = {};
  const raw = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : null;
  if (raw) {
    const pick = (names) => names.find((k) => typeof raw[k] === 'string' && raw[k].trim());
    const testKey = pick(['test', 'test:unit']);
    if (testKey && !/no test specified/i.test(raw[testKey])) scripts.test = npmScriptCmd(pm || 'npm', testKey);
    const tcKey = pick(['typecheck', 'type-check', 'check-types', 'tsc', 'check']);
    if (tcKey) scripts.typecheck = npmScriptCmd(pm || 'npm', tcKey);
    const lintKey = pick(['lint', 'eslint', 'biome']);
    if (lintKey) scripts.lint = npmScriptCmd(pm || 'npm', lintKey);
    const buildKey = pick(['build', 'compile', 'bundle']);
    if (buildKey) scripts.build = npmScriptCmd(pm || 'npm', buildKey);
  }
  if (!scripts.typecheck && exists(path.join(root, 'tsconfig.json'))) {
    scripts.typecheck = pm === 'pnpm' ? 'pnpm exec tsc --noEmit' : 'npx tsc --noEmit';
  }
  if (!scripts.test && exists(path.join(root, 'Cargo.toml'))) {
    scripts.test = 'cargo test';
    scripts.typecheck = scripts.typecheck || 'cargo check';
    scripts.lint = scripts.lint || 'cargo clippy';
    scripts.build = scripts.build || 'cargo build';
  }
  if (!scripts.test && exists(path.join(root, 'go.mod'))) {
    scripts.test = 'go test ./...';
    scripts.lint = scripts.lint || 'go vet ./...';
    scripts.build = scripts.build || 'go build ./...';
  }
  if (!scripts.test && (exists(path.join(root, 'pyproject.toml')) || exists(path.join(root, 'pytest.ini')) || exists(path.join(root, 'tests')))) {
    if (pm === 'uv') scripts.test = 'uv run pytest';
    else if (pm === 'poetry') scripts.test = 'poetry run pytest';
    else if (exists(path.join(root, 'pyproject.toml')) || exists(path.join(root, 'pytest.ini'))) scripts.test = 'pytest';
  }
  return scripts;
}

function scanTree(root) {
  const topDirs = [];
  const big = [];
  let count = 0;
  const walk = (dir, depth) => {
    if (count >= FILE_CAP) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (count >= FILE_CAP) return;
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name) || e.name.startsWith('.')) continue;
        if (depth === 0) topDirs.push(e.name);
        if (depth < MAX_DEPTH) walk(path.join(dir, e.name), depth + 1);
      } else if (e.isFile()) {
        count++;
        if (CODE_EXT.test(e.name)) {
          const full = path.join(dir, e.name);
          try {
            const size = fs.statSync(full).size;
            if (size >= BIG_FILE_BYTES) big.push({ full, size });
          } catch {}
        }
      }
    }
  };
  walk(root, 0);
  topDirs.sort();
  const bigFiles = big
    .filter((b) => !/(^|[\\/])(out[-_][^\\/]*|out|dist|build|min)[\\/]/i.test(path.relative(root, b.full)) && !/\.min\./i.test(b.full))
    .sort((a, b) => b.size - a.size)
    .slice(0, BIG_FILES_SHOWN * 2)
    .map((b) => ({ rel: path.relative(root, b.full).split(path.sep).join('/'), lines: countLines(b.full), size: b.size }))
    // gerado ou minificado (linhas enormes) não é arquivo que a IA vá editar
    .filter((b) => b.lines >= 400 && b.size / b.lines < 300)
    .slice(0, BIG_FILES_SHOWN)
    .map(({ rel, lines }) => ({ rel, lines }));
  return { topDirs, approxFiles: count, capped: count >= FILE_CAP, bigFiles };
}

function countLines(file) {
  try {
    const buf = fs.readFileSync(file);
    let n = 1;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
    return n;
  } catch {
    return 0;
  }
}

function sizeTierOf(n) {
  if (n <= 15) return 'small';
  if (n <= 120) return 'medium';
  return 'large';
}

function buildRepoMap(cwd, opts) {
  if (!cwd) return null;
  const o = opts || {};
  const root = path.resolve(String(cwd));
  const ttlMs = Number.isFinite(o.ttlMs) ? Math.max(0, o.ttlMs) : DEFAULT_TTL_MS;
  const now = Date.now();
  const cached = !o.force && cache.get(root);
  if (cached && now - cached.at < ttlMs) return cached.data;
  const sig = computeSignature(root);
  if (cached && cached.sig === sig) {
    cached.at = now;
    return cached.data;
  }
  const pkg = readJsonSafe(path.join(root, 'package.json'));
  const stack = detectStack(root, pkg);
  const packageManager = detectPackageManager(root, pkg);
  const scripts = detectScripts(root, pkg, packageManager);
  const { topDirs, approxFiles, capped, bigFiles } = scanTree(root);
  const isGit = hasGitUpwards(root);
  const data = {
    cwd: root,
    name: (pkg && typeof pkg.name === 'string' && pkg.name) || path.basename(root),
    stack,
    packageManager,
    scripts,
    topDirs,
    approxFiles,
    capped,
    bigFiles,
    sizeTier: sizeTierOf(approxFiles),
    isGit,
  };
  cache.set(root, { at: now, sig, data });
  return data;
}

function formatRepoMap(map) {
  if (!map) return '';
  const filesLabel = map.capped ? `${map.approxFiles}+` : `~${map.approxFiles}`;
  const lines = [`Projeto: ${map.name} (${map.sizeTier}, ${filesLabel} arquivos, git: ${map.isGit ? 'sim' : 'nao'})`];
  const tech = [];
  if (map.stack && map.stack.length) tech.push(`Stack: ${map.stack.join(', ')}`);
  if (map.packageManager) tech.push(`Gerenciador: ${map.packageManager}`);
  if (tech.length) lines.push(tech.join(' | '));
  if (map.topDirs && map.topDirs.length) {
    const shown = map.topDirs.slice(0, 12);
    const extra = map.topDirs.length > shown.length ? ` (+${map.topDirs.length - shown.length})` : '';
    lines.push(`Pastas: ${shown.join(', ')}${extra}`);
  }
  const scriptParts = Object.entries(map.scripts || {})
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}: \`${v}\``);
  if (scriptParts.length) lines.push(`Scripts: ${scriptParts.join(' | ')}`);
  if (map.bigFiles && map.bigFiles.length) {
    lines.push(`Arquivos grandes (busque o trecho antes, nunca leia inteiro): ${map.bigFiles.map((b) => `${b.rel} (~${b.lines} linhas)`).join(', ')}`);
  }
  return lines.slice(0, 9).join('\n');
}

function clearRepoMapCache(cwd) {
  if (cwd) cache.delete(path.resolve(String(cwd)));
  else cache.clear();
}

module.exports = { buildRepoMap, formatRepoMap, clearRepoMapCache };
