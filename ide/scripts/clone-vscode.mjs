import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ideDir = path.resolve(__dirname, '..');
const vscodeDir = path.join(ideDir, 'vscode');

const args = process.argv.slice(2);
const update = args.includes('--update');
const refIndex = args.indexOf('--ref');
const ref = refIndex !== -1 ? args[refIndex + 1] : (process.env.VSCODE_REF || 'main');
const repoUrl = process.env.VSCODE_REPO || 'https://github.com/microsoft/vscode.git';

function run(command, commandArgs, cwd) {
	const result = spawnSync(command, commandArgs, {
		cwd,
		stdio: 'inherit',
		shell: false
	});
	if (result.status !== 0) {
		process.exit(result.status ?? 1);
	}
}

if (fs.existsSync(path.join(vscodeDir, '.git'))) {
	if (update) {
		console.log(`Atualizando Code-OSS em ${vscodeDir} (ref: ${ref})...`);
		run('git', ['fetch', '--depth', '1', 'origin', ref], vscodeDir);
		run('git', ['checkout', 'FETCH_HEAD'], vscodeDir);
	} else {
		console.log(`Code-OSS ja esta clonado em ${vscodeDir}. Use --update para atualizar.`);
	}
	process.exit(0);
}

console.log(`Clonando Code-OSS (${ref}) em ${vscodeDir}...`);
run('git', ['clone', '--depth', '1', '--branch', ref, repoUrl, vscodeDir], ideDir);
console.log('Clone concluido.');
