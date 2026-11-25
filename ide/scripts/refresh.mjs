import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveToolchain } from './toolchain.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ideDir = path.resolve(__dirname, '..');
const vscodeDir = path.join(ideDir, 'vscode');
const appDir = path.join(ideDir, 'VSCode-win32-x64', 'resources', 'app');
const bundleDir = path.join(vscodeDir, 'out-vscode-min');
const skipApply = process.argv.includes('--skip-apply');
const buildInstaller = process.argv.includes('--installer');

const tc = resolveToolchain(vscodeDir);

function run(command, args, cwd, env) {
	const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', shell: false });
	if (result.error) {
		console.error(result.error.message);
		process.exit(1);
	}
	if (result.status !== 0) {
		process.exit(result.status ?? 1);
	}
}

function removeSourceMaps(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			removeSourceMaps(full);
		} else if (entry.name.endsWith('.map')) {
			fs.rmSync(full, { force: true });
		}
	}
}

function refreshChecksums() {
	const productPath = path.join(appDir, 'product.json');
	const overridePath = path.join(ideDir, 'product.json');
	const current = JSON.parse(fs.readFileSync(productPath, 'utf8'));
	const override = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
	const product = {
		...current,
		...override,
		checksums: { ...(current.checksums ?? {}) }
	};
	for (const file of Object.keys(product.checksums)) {
		const targetFile = path.join(appDir, 'out', file);
		if (fs.existsSync(targetFile)) {
			const content = fs.readFileSync(targetFile);
			product.checksums[file] = crypto.createHash('sha256').update(content).digest('base64').replace(/=+$/, '');
		}
	}
	fs.writeFileSync(productPath, `${JSON.stringify(product, null, '\t')}\n`, 'utf8');
}

if (!fs.existsSync(appDir)) {
	console.error('Pacote ide/VSCode-win32-x64 nao encontrado. Rode node ide/scripts/build.mjs primeiro.');
	process.exit(1);
}

if (!skipApply) {
	run(tc.nodeBin, [path.join(__dirname, 'apply-apotheosys.mjs')], ideDir, tc.env);
}

const env = {
	...tc.env,
	APOTHEOSYS_LOW_MEMORY_BUNDLE: '1',
	APOTHEOSYS_NO_SOURCEMAPS: '1',
	GOMAXPROCS: process.env.GOMAXPROCS || '2',
	GOGC: process.env.GOGC || '40',
	NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=2560'
};
run(tc.nodeBin, ['--experimental-strip-types', 'build/next/index.ts', 'bundle', '--out', 'out-vscode-min', '--target', 'desktop', '--minify', '--nls'], vscodeDir, env);

const outDir = path.join(appDir, 'out');
fs.rmSync(outDir, { recursive: true, force: true });
fs.cpSync(bundleDir, outDir, { recursive: true });
removeSourceMaps(outDir);
refreshChecksums();

for (const name of ['apotheosys', 'apotheosys-theme']) {
	const src = path.join(vscodeDir, 'extensions', name);
	const dest = path.join(appDir, 'extensions', name);
	if (fs.existsSync(src)) {
		fs.rmSync(dest, { recursive: true, force: true });
		fs.cpSync(src, dest, { recursive: true });
	}
}

fs.rmSync(path.join(appDir, 'extensions', 'copilot'), { recursive: true, force: true });

console.log('Apotheosys IDE atualizada em ide/VSCode-win32-x64.');

if (buildInstaller && process.platform === 'win32') {
	run(tc.nodeBin, [path.join(__dirname, 'installer.mjs'), '--skip-apply'], ideDir, tc.env);
}
