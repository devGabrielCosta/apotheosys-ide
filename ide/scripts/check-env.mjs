import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveToolchain, runPnpm } from './toolchain.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ideDir = path.resolve(__dirname, '..');
const vscodeDir = path.join(ideDir, 'vscode');
const tc = resolveToolchain(vscodeDir);

function readTextSafe(filePath) {
	try {
		return fs.readFileSync(filePath, 'utf8').trim();
	} catch {
		return null;
	}
}

function runCommand(command, args) {
	const result = spawnSync(command, args, {
		encoding: 'utf8',
		shell: false
	});
	if (result.error || result.status !== 0) {
		return null;
	}
	return `${result.stdout || ''}${result.stderr || ''}`.trim();
}

function checkNode() {
	const expected = tc.expected;
	const detected = runCommand(tc.nodeBin, ['-v']);
	const current = detected ? detected.replace(/^v/, '') : process.versions.node;
	const exact = current === expected;
	const majorMatch = current.split('.')[0] === expected.split('.')[0];
	return {
		name: 'Node.js',
		ok: exact,
		warn: !exact && majorMatch,
		detail: `v${current} em ${tc.nodeBin} (esperado v${expected})`,
		fix: `nvm install ${expected} && nvm use ${expected}`
	};
}

function checkPnpm() {
	let expected = '12.x';
	const pkgRaw = readTextSafe(path.join(vscodeDir, 'package.json'));
	if (pkgRaw) {
		try {
			const pkg = JSON.parse(pkgRaw);
			if (typeof pkg.packageManager === 'string') {
				expected = pkg.packageManager;
			}
		} catch {
		}
	}
	const r = runPnpm(tc, ['--version'], ideDir, { stdio: 'pipe', encoding: 'utf8' });
	const output = !r.error && r.status === 0 ? `${r.stdout || ''}`.trim() : null;
	return {
		name: 'pnpm',
		ok: Boolean(output),
		warn: false,
		detail: output ? `v${output} (esperado ${expected})` : `nao encontrado (esperado ${expected})`,
		fix: 'npm install -g pnpm@12.16.0'
	};
}

function checkPython() {
	const py3 = runCommand('python', ['--version']) || runCommand('py', ['-3', '--version']) || runCommand('python3', ['--version']);
	const ok = Boolean(py3 && /Python 3\./i.test(py3));
	return {
		name: 'Python 3',
		ok,
		warn: false,
		detail: py3 || 'nao encontrado',
		fix: process.platform === 'win32'
			? 'winget install -e --id Python.Python.3.12'
			: 'Instale python3 pelo gerenciador de pacotes do sistema'
	};
}

function checkGit() {
	const output = runCommand('git', ['--version']);
	return {
		name: 'Git',
		ok: Boolean(output),
		warn: false,
		detail: output || 'nao encontrado',
		fix: process.platform === 'win32'
			? 'winget install -e --id Git.Git'
			: 'Instale git pelo gerenciador de pacotes do sistema'
	};
}

function checkCppBuildTools() {
	if (process.platform !== 'win32') {
		const compiler = runCommand('g++', ['--version']) || runCommand('clang++', ['--version']);
		return {
			name: 'Compilador C++',
			ok: Boolean(compiler),
			warn: false,
			detail: compiler ? compiler.split('\n')[0] : 'nao encontrado',
			fix: 'Instale build-essential (Linux) ou xcode-select --install (macOS)'
		};
	}

	const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
	const vswherePath = path.join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
	if (!fs.existsSync(vswherePath)) {
		return {
			name: 'Visual Studio C++ Build Tools',
			ok: false,
			warn: false,
			detail: 'vswhere.exe nao encontrado',
			fix: 'winget install -e --id Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"'
		};
	}

	const installPath = runCommand(vswherePath, [
		'-latest',
		'-products', '*',
		'-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
		'-property', 'installationPath'
	]);

	return {
		name: 'Visual Studio C++ Build Tools',
		ok: Boolean(installPath),
		warn: false,
		detail: installPath || 'workload VC Tools x86/x64 nao encontrado',
		fix: 'winget install -e --id Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"'
	};
}

function checkDiskSpace() {
	const minFreeGb = 15;
	try {
		const stats = fs.statfsSync(ideDir);
		const freeBytes = Number(stats.bavail) * Number(stats.bsize);
		const freeGb = freeBytes / (1024 ** 3);
		return {
			name: 'Espaco em disco',
			ok: freeGb >= minFreeGb,
			warn: false,
			detail: `${freeGb.toFixed(1)} GB livres em ${path.parse(ideDir).root} (minimo ${minFreeGb} GB)`,
			fix: `Libere pelo menos ${minFreeGb} GB no volume ${path.parse(ideDir).root}`
		};
	} catch (err) {
		return {
			name: 'Espaco em disco',
			ok: false,
			warn: true,
			detail: `nao foi possivel verificar (${err instanceof Error ? err.message : String(err)})`,
			fix: `Garanta pelo menos ${minFreeGb} GB livres no disco`
		};
	}
}

function main() {
	const checks = [
		checkNode(),
		checkPnpm(),
		checkPython(),
		checkGit(),
		checkCppBuildTools(),
		checkDiskSpace()
	];

	console.log('Verificacao de ambiente para Apotheosys IDE:\n');
	const missing = [];

	for (const item of checks) {
		const tag = item.ok ? '[OK]' : (item.warn ? '[AVISO]' : '[FALTA]');
		console.log(`${tag} ${item.name}: ${item.detail}`);
		if (!item.ok) {
			missing.push(item);
		}
	}

	if (missing.length > 0) {
		console.log('\nComandos sugeridos para corrigir pendencias:');
		for (const item of missing) {
			console.log(`- ${item.name}: ${item.fix}`);
		}
		process.exitCode = 1;
	} else {
		console.log('\nAmbiente pronto para compilar e executar a Apotheosys IDE.');
	}
}

main();
