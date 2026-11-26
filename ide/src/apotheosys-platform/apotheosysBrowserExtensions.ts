/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Session } from 'electron';

const APO_HOME = path.join(os.homedir(), '.apotheosys');
const EXTENSIONS_DIR = path.join(APO_HOME, 'browser-extensions');
const EXTENSIONS_LIST = path.join(APO_HOME, 'browser-extensions.json');

const loadedBySession = new WeakMap<Session, Set<string>>();

function readListedExtensionDirs(): string[] {
	try {
		const raw = fs.readFileSync(EXTENSIONS_LIST, 'utf8');
		const parsed = JSON.parse(raw);
		const list: unknown[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.extensions) ? parsed.extensions : [];
		return list.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
	} catch {
		return [];
	}
}

function readFolderExtensionDirs(): string[] {
	try {
		return fs.readdirSync(EXTENSIONS_DIR, { withFileTypes: true })
			.filter(entry => entry.isDirectory())
			.map(entry => path.join(EXTENSIONS_DIR, entry.name));
	} catch {
		return [];
	}
}

function isExtensionDir(dir: string): boolean {
	try {
		return fs.statSync(path.join(dir, 'manifest.json')).isFile();
	} catch {
		return false;
	}
}

function resolveExtensionDirs(): string[] {
	const dirs = new Set<string>();
	for (const dir of [...readListedExtensionDirs(), ...readFolderExtensionDirs()]) {
		if (isExtensionDir(dir)) {
			dirs.add(path.normalize(dir));
		}
	}
	return [...dirs];
}

/**
 * Loads the user's unpacked browser extensions into an Electron session. Only
 * applies to persistent, user-facing sessions; agent sessions are skipped so an
 * automated page never inherits the user's extensions. Safe to call repeatedly:
 * each extension is loaded at most once per session.
 */
export async function loadApotheosysBrowserExtensions(electronSession: Session, isAgentSession: boolean, log?: (message: string) => void): Promise<void> {
	if (isAgentSession || !electronSession.extensions) {
		return;
	}
	const dirs = resolveExtensionDirs();
	if (!dirs.length) {
		return;
	}
	let loaded = loadedBySession.get(electronSession);
	if (!loaded) {
		loaded = new Set<string>();
		loadedBySession.set(electronSession, loaded);
	}
	for (const dir of dirs) {
		if (loaded.has(dir)) {
			continue;
		}
		loaded.add(dir);
		try {
			await electronSession.extensions.loadExtension(dir, { allowFileAccess: true });
		} catch (error) {
			log?.(`[ApotheosysBrowserExtensions] falha ao carregar ${dir}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
