import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveToolchain, runPnpm } from './toolchain.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ideDir = path.resolve(__dirname, '..');
const vscodeDir = path.join(ideDir, 'vscode');

const args = process.argv.slice(2);
const skipApply = args.includes('--skip-apply');
const noCompile = args.includes('--no-compile');
const watchMode = args.includes('--watch');
const extraArgs = args.filter(a => !['--skip-apply', '--no-compile', '--watch'].includes(a));

const tc = resolveToolchain(vscodeDir);

function runOrExit(result) {
	if (result.error) {
		console.error(result.error.message);
		process.exit(1);
	}
	if (result.status !== 0) {
		process.exit(result.status ?? 1);
	}
}

function run(command, commandArgs, cwd) {
	runOrExit(spawnSync(command, commandArgs, {
		cwd,
		env: tc.env,
		stdio: 'inherit',
		shell: false
	}));
}

if (!fs.existsSync(vscodeDir)) {
	console.error('Diretorio ide/vscode nao encontrado. Execute node ide/scripts/clone-vscode.mjs primeiro.');
	process.exit(1);
}

if (!skipApply) {
	run(tc.nodeBin, [path.join(__dirname, 'apply-apotheosys.mjs')], ideDir);
}

if (!fs.existsSync(path.join(vscodeDir, 'node_modules'))) {
	console.log('Instalando dependencias do Code-OSS via pnpm...');
	runOrExit(runPnpm(tc, ['install'], vscodeDir));
}

if (watchMode) {
	console.log('Iniciando modo watch do Code-OSS...');
	runOrExit(runPnpm(tc, ['run', 'watch-client-transpile'], vscodeDir));
	process.exit(0);
}

if (!noCompile) {
	console.log('Compilando cliente da Apotheosys IDE...');
	runOrExit(runPnpm(tc, ['run', 'transpile-client'], vscodeDir));
}

console.log('Iniciando Apotheosys IDE em modo desenvolvimento...');
if (process.platform === 'win32') {
	run('cmd.exe', ['/d', '/s', '/c', path.join(vscodeDir, 'scripts', 'code.bat'), ...extraArgs], vscodeDir);
} else {
	run(path.join(vscodeDir, 'scripts', 'code.sh'), extraArgs, vscodeDir);
}
