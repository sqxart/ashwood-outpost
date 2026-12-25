import { existsSync } from 'node:fs';

const CANDIDATES = {
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ],
};

/** 优先使用 CHROME_PATH，否则按当前操作系统回退到标准 Chrome/Chromium/Edge 可执行路径。 */
export function resolveChromePath({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const override = env?.CHROME_PATH?.trim();
  if (override) return override;
  const list = CANDIDATES[platform] || CANDIDATES.linux;
  const found = list.find(candidate => exists(candidate));
  return found || undefined;
}
