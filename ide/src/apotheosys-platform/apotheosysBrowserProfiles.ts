/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const APO_HOME = path.join(os.homedir(), '.apotheosys');
const PROFILES_HOME = path.join(APO_HOME, 'browser-profiles');
const PROFILE_CONFIG = path.join(APO_HOME, 'browser.json');

/** Sanitizes a profile name into a safe folder segment. */
function safeProfileName(name: string): string {
	return String(name || '').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

/**
 * Reads the active browser profile name chosen by the user, or an empty string
 * for the default (shared) profile. The Apotheosys extension writes this file.
 */
export function getActiveBrowserProfile(): string {
	try {
		const parsed = JSON.parse(fs.readFileSync(PROFILE_CONFIG, 'utf8'));
		return typeof parsed?.profile === 'string' ? safeProfileName(parsed.profile) : '';
	} catch {
		return '';
	}
}

/**
 * Resolves the on-disk storage folder for the active named profile, or
 * `undefined` when the default profile is active (which keeps using the
 * built-in shared partition so existing sessions are untouched).
 */
export function getActiveBrowserProfileStoragePath(): string | undefined {
	const name = getActiveBrowserProfile();
	if (!name) {
		return undefined;
	}
	const dir = path.join(PROFILES_HOME, name);
	try {
		fs.mkdirSync(dir, { recursive: true });
	} catch {
		return undefined;
	}
	return dir;
}
