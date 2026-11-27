// Gera .tar.gz com permissões de Linux a partir do Windows. O tar do Windows (bsdtar) grava tudo
// como 666, e aí o binário da IDE não roda no Linux sem chmod. Aqui cada arquivo ganha 755 quando
// é executável (binário ELF ou script com #!) e 644 quando não é; pastas ganham 755.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';

const BLOCK = 512;

function octal(n, len) {
	return n.toString(8).padStart(len - 1, '0') + '\0';
}

function header({ name, size, mode, mtime, type, prefix = '' }) {
	const b = Buffer.alloc(BLOCK, 0);
	b.write(name, 0, 100, 'utf8');
	b.write(octal(mode, 8), 100, 8, 'ascii');
	b.write(octal(0, 8), 108, 8, 'ascii');
	b.write(octal(0, 8), 116, 8, 'ascii');
	b.write(octal(size, 12), 124, 12, 'ascii');
	b.write(octal(mtime, 12), 136, 12, 'ascii');
	b.fill(' ', 148, 156);
	b.write(type, 156, 1, 'ascii');
	b.write('ustar\0', 257, 6, 'ascii');
	b.write('00', 263, 2, 'ascii');
	b.write('root', 265, 32, 'ascii');
	b.write('root', 297, 32, 'ascii');
	b.write(prefix, 345, 155, 'utf8');
	let sum = 0;
	for (const x of b) sum += x;
	b.write(octal(sum, 7) + ' ', 148, 8, 'ascii');
	return b;
}

// Divide o caminho em prefix/name do ustar; null quando não cabe (aí vai num cabeçalho pax).
export function splitUstar(p) {
	if (Buffer.byteLength(p) <= 100) return { name: p, prefix: '' };
	for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) {
		const prefix = p.slice(0, i);
		const name = p.slice(i + 1);
		if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100 && name) return { name, prefix };
	}
	return null;
}

function paxRecord(key, value) {
	const body = ` ${key}=${value}\n`;
	let len = Buffer.byteLength(body);
	let total = len + String(len).length;
	if (String(total).length !== String(len).length) total = len + String(total).length;
	return `${total}${body}`;
}

function pad(size) {
	const r = size % BLOCK;
	return r ? Buffer.alloc(BLOCK - r, 0) : null;
}

export function isExecutable(file) {
	let fd;
	try {
		fd = fs.openSync(file, 'r');
		const b = Buffer.alloc(4);
		const n = fs.readSync(fd, b, 0, 4, 0);
		if (n >= 4 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) return true;
		return n >= 2 && b[0] === 0x23 && b[1] === 0x21;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

// Escreve `dirName` (pasta dentro de `cwd`) em `outFile` (.tar.gz).
export async function writeTarGz(cwd, dirName, outFile, { isExec = isExecutable } = {}) {
	const out = fs.createWriteStream(outFile);
	const gz = zlib.createGzip({ level: 6 });
	gz.pipe(out);
	const write = async (buf) => {
		if (!gz.write(buf)) await once(gz, 'drain');
	};
	let execCount = 0;

	async function entry(rel, abs, st) {
		const isDir = st.isDirectory();
		const tarPath = rel.split(path.sep).join('/') + (isDir ? '/' : '');
		const mode = isDir || isExec(abs) ? 0o755 : 0o644;
		if (!isDir && mode === 0o755) execCount++;
		const size = isDir ? 0 : st.size;
		const mtime = Math.floor(st.mtimeMs / 1000);
		let parts = splitUstar(tarPath);
		if (!parts) {
			const pax = Buffer.from(paxRecord('path', tarPath), 'utf8');
			await write(header({ name: 'PaxHeader', size: pax.length, mode: 0o644, mtime, type: 'x' }));
			await write(pax);
			const p = pad(pax.length);
			if (p) await write(p);
			parts = { name: tarPath.slice(-100).replace(/^[^/]*\//, ''), prefix: '' };
		}
		await write(header({ ...parts, size, mode, mtime, type: isDir ? '5' : '0' }));
		if (isDir) return;
		const rs = fs.createReadStream(abs, { highWaterMark: 1 << 20 });
		for await (const chunk of rs) await write(chunk);
		const p = pad(size);
		if (p) await write(p);
	}

	async function walk(rel) {
		const abs = path.join(cwd, rel);
		const st = fs.lstatSync(abs);
		if (st.isSymbolicLink()) return;
		await entry(rel, abs, st);
		if (!st.isDirectory()) return;
		for (const name of fs.readdirSync(abs).sort()) await walk(path.join(rel, name));
	}

	await walk(dirName);
	await write(Buffer.alloc(BLOCK * 2, 0));
	gz.end();
	await once(out, 'close');
	return { execCount };
}
