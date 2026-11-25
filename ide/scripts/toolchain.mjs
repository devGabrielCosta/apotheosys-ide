import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function readExpectedNode(vscodeDir) {
	try {
		return fs.readFileSync(path.join(vscodeDir, '.nvmrc'), 'utf8').trim() || '24.22.1';
	} catch {
		return '24.22.1';
	}
}

export function resolveToolchain(vscodeDir) {
	const expected = readExpectedNode(vscodeDir);
	const win = process.platform === 'win32';
	const candidates = [];
	const nvmHome = process.env.NVM_HOME || path.join(os.homedir(), 'AppData', 'Local', 'nvm');
	if (win) {
		candidates.push(path.join(nvmHome, `v${expected}`));
		candidates.push(path.join(nvmHome, expected));
		candidates.push(path.join('M:\\Users\\mathe\\AppData\\Local\\nvm', `v${expected}`));
	} else {
		const nvmDir = process.env.NVM_DIR || path.join(os.homedir(), '.nvm');
		candidates.push(path.join(nvmDir, 'versions', 'node', `v${expected}`, 'bin'));
	}

	let nodeDir = null;
	let nodeBin = process.execPath;
	for (const dir of candidates) {
		const exe = path.join(dir, win ? 'node.exe' : 'node');
		if (fs.existsSync(exe)) {
			nodeDir = dir;
			nodeBin = exe;
			break;
		}
	}

	const env = { ...process.env };
	delete env.ELECTRON_RUN_AS_NODE;
	if (nodeDir) {
		env.PATH = `${nodeDir}${path.delimiter}${env.PATH || env.Path || ''}`;
	}
	const lowMemoryDefaults = {
		APOTHEOSYS_LOW_MEMORY_BUNDLE: '1',
		APOTHEOSYS_NO_SOURCEMAPS: '1',
		APOTHEOSYS_NO_MANGLE: '1',
		APOTHEOSYS_SKIP_WIN32_SIGNING: '1',
		GOMAXPROCS: '4'
	};
	for (const [key, value] of Object.entries(lowMemoryDefaults)) {
		if (env[key] === undefined) {
			env[key] = value;
		}
	}
	if (win && !env.vs2022_install && fs.existsSync('M:\\BuildTools')) {
		env.vs2022_install = 'M:\\BuildTools';
	}

	const pnpmJsCandidates = [];
	if (nodeDir) {
		pnpmJsCandidates.push(path.join(nodeDir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'));
	}
	const appDataNpm = process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs') : null;
	if (appDataNpm) {
		pnpmJsCandidates.push(appDataNpm);
	}
	let pnpmScript = null;
	for (const p of pnpmJsCandidates) {
		if (fs.existsSync(p)) {
			pnpmScript = p;
			break;
		}
	}

	return { expected, nodeDir, nodeBin, pnpmScript, env };
}

export function runPnpm(toolchain, args, cwd, opts = {}) {
	const stdio = opts.stdio || 'inherit';
	const encoding = opts.encoding;
	if (toolchain.pnpmScript) {
		return spawnSync(toolchain.nodeBin, [toolchain.pnpmScript, ...args], {
			cwd,
			env: toolchain.env,
			stdio,
			encoding,
			shell: false
		});
	}
	if (process.platform === 'win32') {
		return spawnSync('cmd.exe', ['/d', '/s', '/c', 'pnpm.cmd', ...args], {
			cwd,
			env: toolchain.env,
			stdio,
			encoding,
			shell: false
		});
	}
	return spawnSync('pnpm', args, {
		cwd,
		env: toolchain.env,
		stdio,
		encoding,
		shell: false
	});
}
