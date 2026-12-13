import { existsSync, readFileSync, statSync } from 'node:fs';
import { checkContentGuard, parseBlocklistText } from './content-guard.mjs';

let cachedPath = null;
let cachedMtime = -1;
let cachedWords = [];

export function loadEnvBlocklist(filePath = process.env.ASHWOOD_BLOCKLIST_FILE) {
  if (!filePath) return [];
  try {
    const mtime = statSync(filePath).mtimeMs;
    if (cachedPath === filePath && cachedMtime === mtime) return cachedWords;
    const words = existsSync(filePath) ? parseBlocklistText(readFileSync(filePath, 'utf8')) : [];
    cachedPath = filePath;
    cachedMtime = mtime;
    cachedWords = words;
    return words;
  } catch {
    return [];
  }
}

export function checkServerContentGuard(text, options = {}) {
  return checkContentGuard(text, { ...options, extraBlocklist: loadEnvBlocklist(options.filePath) });
}

export function assertServerContentAllowed(text, options = {}) {
  const result = checkServerContentGuard(text, options);
  if (!result.ok) throw Object.assign(new Error(result.message), { status: 400, publicMessage: result.message });
}
