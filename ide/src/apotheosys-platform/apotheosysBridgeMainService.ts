import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { BrowserWindow, IpcMainEvent } from 'electron';
import { Disposable, DisposableStore } from '../../../base/common/lifecycle.js';
import { validatedIpcMain } from '../../../base/parts/ipc/electron-main/ipcMain.js';
import { ILogService } from '../../log/common/log.js';
import { IBrowserViewGroupMainService } from '../../browserView/electron-main/browserViewGroupMainService.js';
import { BrowserViewStorageScope, getAgentBrowserViewCreationDefaults } from '../../browserView/common/browserView.js';
import { CDPRequest } from '../../browserView/common/cdp/types.js';
import { IAgentNetworkFilterService } from '../../networkFilter/common/networkFilterService.js';

export const APOTHEOSYS_IDE_REQUEST_CHANNEL = 'vscode:apotheosys-ide-request';
export const APOTHEOSYS_IDE_RESPONSE_CHANNEL = 'vscode:apotheosys-ide-response';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CDP_SESSION_ID = 'apotheosys';
const MAX_WS_BUFFER_BYTES = 64 * 1024 * 1024;

function wsFrame(op: number, payload: Buffer): Buffer {
	const len = payload.length;
	let header: Buffer;
	if (len < 126) {
		header = Buffer.from([0x80 | op, len]);
	} else if (len < 65536) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | op;
		header[1] = 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | op;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	return Buffer.concat([header, payload]);
}

class WsServerConnection {
	private chunks: Buffer[] = [];
	private size = 0;
	private frags: Buffer[] = [];
	private closed = false;

	constructor(
		private readonly socket: net.Socket,
		head: Buffer,
		private readonly onText: (text: string) => void,
		private readonly onClose: () => void
	) {
		socket.setNoDelay(true);
		socket.on('data', (d: Buffer) => this.push(d));
		const end = () => this.finish();
		socket.on('close', end);
		socket.on('end', end);
		socket.on('error', end);
		if (head && head.length) {
			this.push(Buffer.from(head));
		}
	}

	private push(d: Buffer): void {
		this.chunks.push(d);
		this.size += d.length;
		if (this.size > MAX_WS_BUFFER_BYTES) {
			this.close();
			return;
		}
		this.parse();
	}

	private parse(): void {
		for (; ;) {
			if (this.closed || this.size < 2) {
				return;
			}
			if (this.chunks.length > 1) {
				this.chunks = [Buffer.concat(this.chunks)];
			}
			const buf = this.chunks[0];
			const fin = (buf[0] & 0x80) !== 0;
			const op = buf[0] & 0x0f;
			const masked = (buf[1] & 0x80) !== 0;
			let len = buf[1] & 0x7f;
			let off = 2;
			if (len === 126) {
				if (buf.length < 4) {
					return;
				}
				len = buf.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (buf.length < 10) {
					return;
				}
				len = Number(buf.readBigUInt64BE(2));
				off = 10;
			}
			if (!masked) {
				this.close();
				return;
			}
			if (buf.length < off + 4 + len) {
				return;
			}
			const mask = buf.subarray(off, off + 4);
			const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
			for (let i = 0; i < payload.length; i++) {
				payload[i] ^= mask[i & 3];
			}
			const rest = buf.subarray(off + 4 + len);
			this.chunks = rest.length ? [rest] : [];
			this.size = rest.length;
			if (op === 0x8) {
				this.close();
				return;
			}
			if (op === 0x9) {
				this.write(0xa, payload);
				continue;
			}
			if (op === 0xa) {
				continue;
			}
			this.frags.push(payload);
			if (fin) {
				const text = Buffer.concat(this.frags).toString('utf8');
				this.frags = [];
				this.onText(text);
			}
		}
	}

	private write(op: number, payload: Buffer): void {
		if (this.closed || this.socket.destroyed) {
			return;
		}
		this.socket.write(wsFrame(op, payload));
	}

	send(text: string): void {
		this.write(0x1, Buffer.from(text, 'utf8'));
	}

	close(): void {
		if (!this.closed && !this.socket.destroyed) {
			try {
				this.socket.write(wsFrame(0x8, Buffer.alloc(0)));
			} catch {
			}
		}
		try {
			this.socket.end();
		} catch {
		}
		this.finish();
	}

	private finish(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.onClose();
	}
}

interface IBridgeRpcRequest {
	readonly action: string;
	readonly params?: Record<string, unknown>;
}

interface IBridgeIpcResponse {
	readonly id: string;
	readonly ok: boolean;
	readonly result?: unknown;
	readonly error?: string;
}

interface IPendingRequest {
	readonly resolve: (value: unknown) => void;
	readonly reject: (reason: Error) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

export class ApotheosysBridgeMainService extends Disposable {
	private readonly token: string;
	private readonly bridgeFilePath: string;
	private readonly pending = new Map<string, IPendingRequest>();
	private readonly server: http.Server;
	private readonly ipcListener: (event: IpcMainEvent, response: IBridgeIpcResponse) => void;
	private url: string | undefined;
	private readonly cdpConnections = new Set<WsServerConnection>();

	constructor(
		@ILogService private readonly logService: ILogService,
		@IBrowserViewGroupMainService private readonly browserViewGroupMainService: IBrowserViewGroupMainService,
		@IAgentNetworkFilterService private readonly agentNetworkFilterService: IAgentNetworkFilterService
	) {
		super();

		this.token = crypto.randomBytes(32).toString('hex');
		// APOTHEOSYS_BRIDGE_FILE: instâncias de teste usam um arquivo próprio, sem tocar no da IDE do usuário
		this.bridgeFilePath = process.env.APOTHEOSYS_BRIDGE_FILE || path.join(os.homedir(), '.apotheosys-ide', 'bridge.json');

		this.ipcListener = (_event: IpcMainEvent, response: IBridgeIpcResponse) => {
			if (!response || typeof response.id !== 'string') {
				return;
			}
			const entry = this.pending.get(response.id);
			if (!entry) {
				return;
			}
			this.pending.delete(response.id);
			clearTimeout(entry.timer);
			if (response.ok) {
				entry.resolve(response.result);
			} else {
				entry.reject(new Error(response.error || 'Erro ao executar acao no workbench'));
			}
		};

		validatedIpcMain.on(APOTHEOSYS_IDE_RESPONSE_CHANNEL, this.ipcListener);

		this.server = http.createServer((req, res) => {
			void this.handleHttpRequest(req, res);
		});

		this.server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
			void this.handleCdpUpgrade(req, socket, head);
		});

		this.server.on('error', err => {
			this.logService.error('[ApotheosysBridgeMainService] erro no servidor HTTP:', err);
		});

		this.server.listen(0, '127.0.0.1', () => {
			const address = this.server.address();
			if (!address || typeof address === 'string') {
				return;
			}
			this.url = `http://127.0.0.1:${address.port}`;
			this.writeBridgeInfo(this.url);
			this.logService.info(`[ApotheosysBridgeMainService] ativo em ${this.url}`);
			this.guardBridgeInfo();
		});
	}

	// O bridge.json é um só para a máquina. Outra instância da IDE (um teste, uma segunda janela de
	// outro perfil) grava o dela por cima e apaga ao fechar, e os agentes desta perdem o navegador e
	// o controle da IDE ("Não consegui localizar a ponte"). Se o arquivo sumir ou apontar para um
	// processo que já morreu, esta instância grava o dela de novo.
	private guardTimer: ReturnType<typeof setInterval> | undefined;

	private guardBridgeInfo(): void {
		this.guardTimer = setInterval(() => {
			if (!this.url) {
				return;
			}
			let owner: number | undefined;
			try {
				owner = (JSON.parse(fs.readFileSync(this.bridgeFilePath, 'utf8')) as { pid?: number }).pid;
			} catch {
				owner = undefined;
			}
			if (owner === process.pid) {
				return;
			}
			if (typeof owner === 'number' && owner > 0) {
				try {
					process.kill(owner, 0);
					return;
				} catch (err) {
					if ((err as NodeJS.ErrnoException)?.code === 'EPERM') {
						return;
					}
				}
			}
			this.logService.info('[ApotheosysBridgeMainService] bridge.json sumiu ou é de uma instância encerrada; gravando de novo');
			this.writeBridgeInfo(this.url);
		}, 5000);
		this.guardTimer.unref?.();
	}

	private writeBridgeInfo(url: string): void {
		try {
			const dir = path.dirname(this.bridgeFilePath);
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			const payload = JSON.stringify({
				url,
				token: this.token,
				pid: process.pid,
				startedAt: Date.now()
			}, null, 2);
			fs.writeFileSync(this.bridgeFilePath, payload, { encoding: 'utf8', mode: 0o600 });
		} catch (err) {
			this.logService.error('[ApotheosysBridgeMainService] falha ao gravar bridge.json:', err);
		}
	}

	private removeBridgeInfo(): void {
		try {
			if (!fs.existsSync(this.bridgeFilePath)) {
				return;
			}
			const raw = fs.readFileSync(this.bridgeFilePath, 'utf8');
			const parsed = JSON.parse(raw) as { pid?: number };
			if (parsed.pid === process.pid) {
				fs.unlinkSync(this.bridgeFilePath);
			}
		} catch {
			try {
				fs.unlinkSync(this.bridgeFilePath);
			} catch {
				return;
			}
		}
	}

	private isAuthorized(req: http.IncomingMessage): boolean {
		const header = req.headers['authorization'];
		if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
			return false;
		}
		const provided = Buffer.from(header.slice(7), 'utf8');
		const expected = Buffer.from(this.token, 'utf8');
		if (provided.length !== expected.length) {
			return false;
		}
		return crypto.timingSafeEqual(provided, expected);
	}

	private readRequestBody(req: http.IncomingMessage): Promise<string> {
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			let totalBytes = 0;

			req.on('data', (chunk: Buffer) => {
				totalBytes += chunk.length;
				if (totalBytes > MAX_BODY_BYTES) {
					req.destroy();
					reject(new Error('PAYLOAD_TOO_LARGE'));
					return;
				}
				chunks.push(chunk);
			});

			req.on('end', () => {
				resolve(Buffer.concat(chunks).toString('utf8'));
			});

			req.on('error', err => {
				reject(err);
			});
		});
	}

	private sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
		const data = JSON.stringify(body);
		res.writeHead(statusCode, {
			'Content-Type': 'application/json; charset=utf-8',
			'Content-Length': Buffer.byteLength(data)
		});
		res.end(data);
	}

	private cdpRoute(rawUrl: string | undefined): string | undefined {
		const match = /^\/cdp\/([0-9a-f]+)(\/[^?]*)?/.exec(rawUrl || '');
		if (!match) {
			return undefined;
		}
		const provided = Buffer.from(match[1], 'utf8');
		const expected = Buffer.from(this.token, 'utf8');
		if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
			return undefined;
		}
		return (match[2] || '/').replace(/\/+$/, '') || '/';
	}

	private handleCdpHttp(route: string, res: http.ServerResponse): void {
		if (route === '/json/version') {
			this.sendJson(res, 200, {
				'Browser': 'Apotheosys IDE (navegador integrado)',
				'Protocol-Version': '1.3',
				'webSocketDebuggerUrl': `${(this.url || '').replace(/^http/, 'ws')}/cdp/${this.token}/ws`
			});
			return;
		}
		this.sendJson(res, 404, { ok: false, error: 'Endpoint CDP nao encontrado' });
	}

	private async handleCdpUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): Promise<void> {
		const route = this.cdpRoute(req.url);
		const key = req.headers['sec-websocket-key'];
		if (route !== '/ws' || typeof key !== 'string') {
			socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
			return;
		}
		// ?window=<id>: a janela da IDE dona dos agentes que pediram. As abas que eles abrem e as que
		// eles enxergam ficam só nela, nunca na janela de outro projeto.
		const windowParam = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('window');
		const win = this.resolveTargetWindow(windowParam ? { windowId: windowParam } : {});
		if (!win) {
			socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
			return;
		}
		const sessionId = `${CDP_SESSION_ID}-w${win.id}`;
		let groupId: string;
		try {
			// A sessão de agente padrão fica só na memória: logins (Google, AWS, Play Console) somem ao
			// fechar a IDE. Sem o filtro de rede de agentes, as abas dos agentes usam a sessão global,
			// persistente e a mesma das abas do usuário: logou uma vez, vale para todas as sessões.
			const defaults = getAgentBrowserViewCreationDefaults(sessionId, sessionId);
			const session = this.agentNetworkFilterService.isEnabled() ? defaults.session : { scope: BrowserViewStorageScope.Global } as const;
			groupId = await this.browserViewGroupMainService.createGroup(
				{ audience: { type: 'agent', sessionId } },
				{
					host: { windowId: win.id },
					...defaults,
					session
				}
			);
		} catch (err) {
			this.logService.error('[ApotheosysBridgeMainService] falha ao criar grupo do navegador integrado:', err);
			socket.end('HTTP/1.1 500 Internal Server Error\r\n\r\n');
			return;
		}
		const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		const store = new DisposableStore();
		const connection: WsServerConnection = new WsServerConnection(socket, head, text => {
			let message: CDPRequest;
			try {
				message = JSON.parse(text) as CDPRequest;
			} catch {
				return;
			}
			if (!message || typeof message.id !== 'number' || typeof message.method !== 'string') {
				return;
			}
			this.browserViewGroupMainService.sendCDPMessage(groupId, message).catch(err => {
				const error = { code: -32000, message: err instanceof Error ? err.message : String(err) };
				connection.send(JSON.stringify({ id: message.id, error, sessionId: message.sessionId }));
			});
		}, () => {
			this.cdpConnections.delete(connection);
			store.dispose();
			this.browserViewGroupMainService.destroyGroup(groupId).catch(() => undefined);
		});
		this.cdpConnections.add(connection);
		store.add(this.browserViewGroupMainService.onDynamicCDPMessage(groupId)(msg => connection.send(JSON.stringify(msg))));
		store.add(this.browserViewGroupMainService.onDynamicDidDestroy(groupId)(() => connection.close()));
	}

	private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const cdpRoute = this.cdpRoute(req.url);
		if (cdpRoute) {
			this.handleCdpHttp(cdpRoute, res);
			return;
		}
		if (!this.isAuthorized(req)) {
			this.sendJson(res, 401, { ok: false, error: 'Nao autorizado' });
			return;
		}

		const reqUrl = req.url || '/';
		if (req.method !== 'POST' || reqUrl !== '/rpc') {
			this.sendJson(res, 404, { ok: false, error: 'Endpoint nao encontrado' });
			return;
		}

		let rawBody: string;
		try {
			rawBody = await this.readRequestBody(req);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const status = message === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
			this.sendJson(res, status, { ok: false, error: message });
			return;
		}

		let parsed: IBridgeRpcRequest;
		try {
			parsed = JSON.parse(rawBody) as IBridgeRpcRequest;
		} catch {
			this.sendJson(res, 400, { ok: false, error: 'JSON invalido' });
			return;
		}

		if (!parsed || typeof parsed.action !== 'string' || !parsed.action.startsWith('ide_')) {
			this.sendJson(res, 400, { ok: false, error: 'Acao ide_* obrigatoria' });
			return;
		}

		try {
			const params = (parsed.params && typeof parsed.params === 'object') ? parsed.params : {};
			const result = parsed.action === 'ide_window'
				? this.handleWindowAction(params)
				: await this.forwardToRenderer(parsed.action, params);
			this.sendJson(res, 200, { ok: true, result });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.sendJson(res, 500, { ok: false, error: message });
		}
	}

	private resolveTargetWindow(params: Record<string, unknown>): BrowserWindow | undefined {
		// Com id, é aquela janela ou nenhuma: cair na janela em foco fazia os agentes de um projeto
		// abrirem abas e mexerem na IDE da janela de outro projeto.
		const raw = params['windowId'];
		const wanted = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : undefined;
		if (wanted !== undefined) {
			const exact = BrowserWindow.fromId(wanted);
			return exact && !exact.isDestroyed() ? exact : undefined;
		}
		const focused = BrowserWindow.getFocusedWindow();
		if (focused && !focused.isDestroyed()) {
			return focused;
		}
		return BrowserWindow.getAllWindows().find(w => !w.isDestroyed());
	}

	private serializeWindow(win: BrowserWindow): Record<string, unknown> {
		return {
			id: win.id,
			title: win.getTitle(),
			focused: win.isFocused(),
			visible: win.isVisible(),
			maximized: win.isMaximized(),
			minimized: win.isMinimized(),
			fullScreen: win.isFullScreen(),
			bounds: win.getBounds(),
			zoomLevel: win.webContents.getZoomLevel()
		};
	}

	private handleWindowAction(params: Record<string, unknown>): unknown {
		const op = String(params['op'] ?? params['command'] ?? 'list');

		if (op === 'list') {
			return {
				windows: BrowserWindow.getAllWindows()
					.filter(w => !w.isDestroyed())
					.map(w => this.serializeWindow(w))
			};
		}

		const win = this.resolveTargetWindow(params);
		if (!win) {
			throw new Error('Nenhuma janela ativa encontrada');
		}

		switch (op) {
			case 'focus': {
				if (win.isMinimized()) {
					win.restore();
				}
				win.show();
				win.focus();
				return this.serializeWindow(win);
			}
			case 'bounds': {
				const current = win.getBounds();
				const nextBounds = (params['bounds'] && typeof params['bounds'] === 'object')
					? (params['bounds'] as Record<string, unknown>)
					: params;
				const hasUpdate = typeof nextBounds['x'] === 'number'
					|| typeof nextBounds['y'] === 'number'
					|| typeof nextBounds['width'] === 'number'
					|| typeof nextBounds['height'] === 'number';
				if (hasUpdate) {
					win.setBounds({
						x: typeof nextBounds['x'] === 'number' ? nextBounds['x'] : current.x,
						y: typeof nextBounds['y'] === 'number' ? nextBounds['y'] : current.y,
						width: typeof nextBounds['width'] === 'number' ? nextBounds['width'] : current.width,
						height: typeof nextBounds['height'] === 'number' ? nextBounds['height'] : current.height
					});
				}
				return { id: win.id, bounds: win.getBounds() };
			}
			case 'zoom': {
				if (typeof params['level'] === 'number') {
					win.webContents.setZoomLevel(params['level']);
				} else if (typeof params['delta'] === 'number') {
					win.webContents.setZoomLevel(win.webContents.getZoomLevel() + params['delta']);
				}
				return { id: win.id, zoomLevel: win.webContents.getZoomLevel() };
			}
			case 'devtools': {
				const isOpen = win.webContents.isDevToolsOpened();
				if (params['open'] === true) {
					if (!isOpen) {
						win.webContents.openDevTools();
					}
				} else if (params['open'] === false) {
					if (isOpen) {
						win.webContents.closeDevTools();
					}
				} else if (isOpen) {
					win.webContents.closeDevTools();
				} else {
					win.webContents.openDevTools();
				}
				return { id: win.id, devToolsOpened: win.webContents.isDevToolsOpened() };
			}
			case 'maximize': {
				if (win.isMaximized() && params['toggle'] === true) {
					win.unmaximize();
				} else {
					win.maximize();
				}
				return this.serializeWindow(win);
			}
			case 'minimize': {
				win.minimize();
				return this.serializeWindow(win);
			}
			default:
				throw new Error(`Operacao de janela desconhecida: ${op}`);
		}
	}

	private forwardToRenderer(action: string, params: Record<string, unknown>): Promise<unknown> {
		const win = this.resolveTargetWindow(params);
		if (!win) {
			return Promise.reject(new Error('Nenhuma janela do workbench disponivel'));
		}

		const id = crypto.randomBytes(12).toString('hex');
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Timeout ao aguardar resposta do workbench para ${action}`));
			}, REQUEST_TIMEOUT_MS);

			this.pending.set(id, { resolve, reject, timer });

			try {
				win.webContents.send(APOTHEOSYS_IDE_REQUEST_CHANNEL, { id, action, params });
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	override dispose(): void {
		if (this.guardTimer) {
			clearInterval(this.guardTimer);
		}
		validatedIpcMain.removeListener(APOTHEOSYS_IDE_RESPONSE_CHANNEL, this.ipcListener);
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(new Error('Servico encerrado'));
		}
		this.pending.clear();
		for (const connection of [...this.cdpConnections]) {
			connection.close();
		}
		try {
			this.server.close();
		} catch {
		}
		this.removeBridgeInfo();
		super.dispose();
	}
}
