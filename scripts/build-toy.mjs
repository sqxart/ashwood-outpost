import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const sdk = 'https://s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js';
const rootResource = /(['"`(\s=])\/(?=assets|shared|sim|vendor|public|style\.css|mobile\.css|favicon\.svg|app\.m?js|local-sim-worker\.m?js|review)/g;
const rootStaticAsset = /(['"`])\/(?!\/)([a-zA-Z0-9_./-]+\.(?:m?js|css|json|wasm|glb|png|jpe?g|svg|webp|ico|ttf|woff2?|ogg|m4a|mp3|wav|html?))\1/g;
const externalUrl = /https?:\/\/[^'"`\s<>)]+/gi;
const textFile = /\.(?:html?|css|m?js|json)$/i;
const moduleReference = /(['"`])((?![a-z][a-z\d+.-]*:|\/\/)[^'"`\s<>?#]+)\.mjs([?#][^'"`\s<>]*)?\1/gi;
const relAssetRef = /(['"`])((?:\.\.?\/)[^'"`\s<>?#]+\.(?:js|css))([?#][^'"`\s<>]*)?\1/gi;
const HASH_SUFFIX_RE = /\.[0-9a-f]{8}(?=\.(?:js|css)$)/i;
const TOY_ALLOWED_EXTENSIONS = new Set([
  '.html', '.htm', '.css', '.js', '.json', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico',
  '.woff2', '.woff', '.ttf', '.eot', '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm', '.wasm', '.glb', '.txt',
]);
const requiredGameFiles = [
  'app.js', 'toy-bridge.js', 'toy-spell-forge.js', 'local-sim-worker.js',
  'sim/trial.js', 'shared/toy-spell-prompt.js', 'shared/offline-spell-compiler.js',
  'assets/codex/spells-v1.json', 'sim/vendor/quickjs/release-sync/emscripten-module.wasm',
];
const sharedFiles = ['generator', 'space', 'structures', 'economy', 'movement', 'entity-kinds', 'pieces',
  'ruin-dag', 'field-sites', 'spell-share', 'spell-feedback', 'content-guard', 'toy-spell-prompt', 'offline-spell-compiler', 'hero-buffs',
  'codex-enemy-pool', 'encounter-director', 'combat-telemetry', 'spell-refactor'];
const TOY_EXCLUDED_PUBLIC = new Set(['review.html', 'review.mjs', 'local-ollama-bridge.mjs', 'assets/mps-beian-badge.png', 'assets/guide/t1-barrel.png']);
const PAGES_EXCLUDED_PUBLIC = new Set(['review.html', 'review.mjs', 'assets/mps-beian-badge.png', 'assets/guide/t1-barrel.png']);

function walk(dir, prefix = '') {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap(entry => {
    const name = posix.join(prefix, entry.name);
    return entry.isDirectory() ? walk(dir, name) : [name];
  });
}

function checkName(name) {
  if (!name || name.includes('\\') || name.includes('..') || /^(?:\/|[a-z]:)/i.test(name)) {
    throw new Error(`无效的 ZIP 条目路径 ${name}`);
  }
}

/** 写入不含外层目录的 ZIP，中央目录与本地文件头共享校验和及压缩参数。 */
export function createZipBuffer(entries) {
  const files = [], directory = [];
  let offset = 0;
  for (const [path, data] of entries) {
    const name = path.replaceAll('\\', '/');
    checkName(name);
    const filename = Buffer.from(name), bytes = Buffer.from(data), compressed = deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12); // 固定为 1980 年 1 月 1 日，使相同输入可重复打包。
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(filename.length, 26);
    files.push(local, filename, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    directory.push(central, filename);
    offset += local.length + filename.length + compressed.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, central, end]);
}

function* readZipDirectory(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > buffer.length) throw new Error('ZIP 缺少中央目录结束记录');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('ZIP 中央目录签名无效');
    const length = buffer.readUInt16LE(offset + 28);
    yield { name: buffer.toString('utf8', offset + 46, offset + 46 + length), method: buffer.readUInt16LE(offset + 10),
      size: buffer.readUInt32LE(offset + 20), localOffset: buffer.readUInt32LE(offset + 42) };
    offset += 46 + length + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  if (offset !== end) throw new Error('ZIP 中央目录长度无效');
}

export function listZipEntries(buffer) {
  return Array.from(readZipDirectory(buffer), entry => entry.name);
}

function readZipText(buffer, { name, method, size, localOffset }) {
  if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`ZIP 文件头无效 ${name}`);
  const start = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
  const bytes = buffer.subarray(start, start + size);
  if (method === 0) return bytes.toString('utf8');
  if (method === 8) return inflateRawSync(bytes).toString('utf8');
  throw new Error(`ZIP 不支持的压缩方式 ${name}`);
}

function isVendorPath(filename) {
  const normalized = filename.replaceAll('\\', '/');
  return normalized.startsWith('vendor/') || normalized.startsWith('sim/vendor/');
}

export function rewriteRootPaths(text, filename) {
  const depth = filename.replaceAll('\\', '/').split('/').length - 1;
  const prefix = depth ? '../'.repeat(depth) : './';
  let result = text.replace(rootResource, (_, delimiter) => delimiter + prefix);
  if (!isVendorPath(filename)) {
    result = result.replace(rootStaticAsset, (_, quote, relPath) => `${quote}${prefix}${relPath}${quote}`);
  }
  return result;
}

function toToyAssetPath(name) {
  if (name === 'vendor/three/LICENSE') return `${name}.txt`;
  return name.replace(/\.mjs$/i, '.js');
}

function transform(name, text, { pages = false } = {}) {
  if (name === 'index.html') {
    if (pages) {
      text = text.replace('<html ', '<html data-static-pages="1" ')
        .replace('</head>', '<script>window.__ASHWOOD_STATIC_PAGES__=true;</script></head>')
        .replace(/<a id="reviewLink"[^>]*>[\s\S]*?<\/a>/, '')
        .replace(/<input id="raidBlueprintPrompt"[^>]*>/, '')
        .replace(/<label>[^<]*<input id="worldBlueprintPrompt"[^>]*><\/label>/, '');
    } else {
      text = text.replace('<html ', '<html data-toy-mode="1" ')
        .replace('</head>', `<script>window.__ASHWOOD_TOY_MODE__=true;</script><script src="${sdk}" defer></script></head>`)
        .replace(/<a id="reviewLink"[^>]*>[\s\S]*?<\/a>/, '')
        .replace(/<input id="raidBlueprintPrompt"[^>]*>/, '')
        .replace(/<label>[^<]*<input id="worldBlueprintPrompt"[^>]*><\/label>/, '');
    }
  }
  if (!pages && (name === 'workshop-ui.mjs' || name === 'app.mjs')) {
    text = text.replace(/\/\* TOY_STRIP_START \*\/[\s\S]*?\/\* TOY_STRIP_END \*\//g, '');
  }
  if (name.startsWith('shared/')) text = text.replaceAll('../public/monster-catalog.mjs', '../monster-catalog.mjs');
  if (name.startsWith('vendor/three/')) {
    // HTML 元素使用页面的命名空间；上游注释中的参考链接不属于运行资源。
    text = text.replace("'http://www.w3.org/1999/xhtml'", 'document.documentElement.namespaceURI')
      .split('\n').map(line => /^\s*(?:\*|\/\*|\/\/|- |https?:\/\/)/.test(line) || line.includes('// valid values:')
        ? line.replace(externalUrl, '') : line).join('\n');
  }
  if (name.startsWith('sim/vendor/quickjs/core/')) text = text.replace(/(["'])@jitl\/quickjs-ffi-types\1/g, '"../ffi-types/index.mjs"');
  if (name === 'sim/vendor/quickjs/release-sync/index.mjs') text = text.replace(/(["'])@jitl\/quickjs-wasmfile-release-sync\/emscripten-module\1/g, '"./emscripten-module.browser.mjs"');
  return rewriteRootPaths(text, name === 'assets/models/manifest.json' ? 'manifest.json' : name)
    .replace(moduleReference, (_, quote, path, suffix = '') => `${quote}${path}.js${suffix}${quote}`);
}

function allowedUrl(value) {
  if (value === 'http://www.w3.org/2000/svg') return true;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    (url.hostname === 's1.hdslb.com' || url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com') || url.hostname === 'b23.tv');
}

function checkToyExtension(name) {
  const ext = extname(name).toLowerCase();
  if (ext === '.mjs') throw new Error(`B 站 Toy 不允许 .mjs 文件 ${name}`);
  if (!ext) throw new Error(`B 站 Toy 不允许无后缀文件 ${name}`);
  if (!TOY_ALLOWED_EXTENSIONS.has(ext)) throw new Error(`B 站 Toy 不支持扩展名 ${ext} (${name})`);
}

function checkModuleReferences(name, text) {
  const reference = text.match(moduleReference)?.[0];
  if (reference) throw new Error(`${name} 含本地 .mjs 模块引用 ${reference}`);
}

function checkRootStaticAsset(name, text) {
  if (isVendorPath(name)) return;
  const absoluteStatic = text.match(rootStaticAsset);
  if (absoluteStatic) throw new Error(`${name} 含根绝对静态资源路径 ${absoluteStatic[0]}`);
}

function shouldHashAsset(name) {
  const normalized = name.replaceAll('\\', '/');
  return !isVendorPath(normalized) && /\.(?:js|css)$/i.test(normalized);
}

function resolveLogicalAsset(names, logicalPath) {
  const normalized = logicalPath.replaceAll('\\', '/');
  if (names.has(normalized)) return normalized;
  const ext = extname(normalized);
  if (!/\.(?:js|css)$/i.test(ext)) return null;
  const dir = posix.dirname(normalized);
  const stem = posix.basename(normalized, ext);
  const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefix = dir === '.' ? '' : `${escape(dir)}/`;
  const re = new RegExp(`^${prefix}${escape(stem)}\\.[0-9a-f]{8}${escape(ext)}$`, 'i');
  for (const candidate of names) if (re.test(candidate)) return candidate;
  return null;
}

function hashDigest(input) {
  return createHash('sha256').update(input).digest('hex').slice(0, 8);
}

function applyContentHashes(entries) {
  const rawHash = new Map();
  for (const [name, data] of entries) {
    if (shouldHashAsset(name)) rawHash.set(name, hashDigest(data));
  }
  const adj = new Map();
  for (const [name, data] of entries) {
    if (name !== 'index.html' && !shouldHashAsset(name)) continue;
    const text = typeof data === 'string' ? data : data.toString('utf8');
    const deps = [];
    const fromDir = posix.dirname(name);
    for (const m of text.matchAll(relAssetRef)) {
      const target = posix.normalize(posix.join(fromDir, m[2]));
      if (rawHash.has(target)) deps.push(target);
    }
    adj.set(name, deps);
  }
  const renameMap = new Map();
  for (const file of rawHash.keys()) {
    const visited = new Set([file]);
    const queue = [file];
    while (queue.length) {
      const cur = queue.shift();
      for (const next of adj.get(cur) || []) {
        if (!visited.has(next)) { visited.add(next); queue.push(next); }
      }
    }
    const ordered = [...visited].sort();
    const merkle = hashDigest(ordered.map(u => `${u}:${rawHash.get(u)}`).join('\n'));
    const dir = posix.dirname(file);
    const ext = extname(file);
    const stem = posix.basename(file, ext);
    const hashed = dir === '.' ? `${stem}.${merkle}${ext}` : `${dir}/${stem}.${merkle}${ext}`;
    renameMap.set(file, hashed);
  }
  const result = new Map();
  for (const [name, data] of entries) {
    const finalName = renameMap.get(name) ?? name;
    if (name === 'index.html' || shouldHashAsset(name)) {
      const fromDir = posix.dirname(name);
      const text = typeof data === 'string' ? data : data.toString('utf8');
      const rewritten = text.replace(relAssetRef, (full, quote, ref, suffix = '') => {
        const target = posix.normalize(posix.join(fromDir, ref));
        const mapped = renameMap.get(target);
        if (!mapped) return full;
        let relNew = posix.relative(fromDir, mapped);
        if (!relNew.startsWith('.')) relNew = `./${relNew}`;
        return `${quote}${relNew}${suffix}${quote}`;
      });
      result.set(finalName, rewritten);
    } else {
      result.set(finalName, data);
    }
  }
  return result;
}

function checkRelativeAssetLinks(name, text, allNames) {
  const cleaned = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/import\.meta\.url\.startsWith\(['"]file:['"]\)\s*\?\s*(['"`])[^'"`]+\1/g, '""');
  const fromDir = posix.dirname(name);
  for (const m of cleaned.matchAll(relAssetRef)) {
    const ref = m[2];
    if (ref.includes('local-ollama-bridge')) continue;
    // shared/generator 在浏览器主线程无 process.versions.node，不会进入 trial-courtyards 分支。
    if (name.startsWith('shared/generator.') && ref === './trial-courtyards.js') continue;
    const target = posix.normalize(posix.join(fromDir, ref));
    if (target.startsWith('..')) continue;
    if (!allNames.has(target)) {
      throw new Error(`${name} 引用了不存在的资源 ${ref} (${target})`);
    }
  }
}

export function verifyToyBundle(dir, zipPath, { probe = false } = {}) {
  const index = readFileSync(join(dir, 'index.html'));
  if (index.length > 1048576) throw new Error('入口页面超过 1 MB');
  if (zipPath) {
    const size = statSync(zipPath).size;
    if (probe ? size >= 15 * 1024 : size > 50 * 1024 * 1024) throw new Error('ZIP 超出体积上限');
    const buffer = readFileSync(zipPath), names = new Set();
    for (const entry of readZipDirectory(buffer)) {
      const { name } = entry;
      checkName(name);
      checkToyExtension(name);
      if (textFile.test(name)) {
        const entryText = readZipText(buffer, entry);
        checkModuleReferences(name, entryText);
        checkRootStaticAsset(name, entryText);
      }
      names.add(name);
    }
    if (!names.has('index.html')) throw new Error('ZIP 根目录缺少入口页面');
    if (!probe) for (const name of requiredGameFiles) {
      if (!resolveLogicalAsset(names, name)) throw new Error(`ZIP 缺少 ${name}`);
    }
  }
  const allFiles = walk(dir);
  const allNames = new Set(allFiles);
  for (const name of allFiles) {
    checkToyExtension(name);
    if (!textFile.test(name)) continue;
    const text = readFileSync(join(dir, name), 'utf8');
    checkModuleReferences(name, text);
    const absolute = text.match(rootResource);
    if (absolute) throw new Error(`${name} 含根绝对资源路径 ${absolute[0]}`);
    checkRootStaticAsset(name, text);
    if (/<iframe/i.test(text)) throw new Error(`${name} 含内嵌页面`);
    for (const [value] of text.matchAll(externalUrl)) if (!allowedUrl(value)) throw new Error(`${name} 含站外地址 ${value}`);
    if (!probe && (name === 'index.html' || shouldHashAsset(name))) {
      checkRelativeAssetLinks(name, text, allNames);
    }
  }
  if (!probe) {
    const html = index.toString();
    if (!html.includes('data-toy-mode="1"') || !html.includes('toy-sdk.js') || html.includes('reviewLink')) throw new Error('正式包入口未正确适配');
    const manifest = readFileSync(join(dir, 'assets/models/manifest.json'), 'utf8');
    if (manifest.includes('"/assets/')) throw new Error('模型清单含绝对路径');
    for (const name of requiredGameFiles) {
      const actual = resolveLogicalAsset(allNames, name);
      if (!actual || !statSync(join(dir, actual), { throwIfNoEntry: false })?.isFile()) throw new Error(`正式包缺少 ${name}`);
    }
    const toyBridgeFile = resolveLogicalAsset(allNames, 'toy-bridge.js');
    if (!toyBridgeFile || !readFileSync(join(dir, toyBridgeFile), 'utf8').includes('checkInputSafety')) {
      throw new Error('正式包缺少输入安全检测接入');
    }
    if (allFiles.some(name => /local-ollama-bridge/i.test(name))) throw new Error('正式包禁止包含 local-ollama-bridge');
    if (allFiles.some(name => /mps-beian-badge/i.test(name))) throw new Error('正式包禁止包含独立站公安备案图标');
    for (const name of allFiles) {
      if (!/\.(?:html?|css|js|json)$/i.test(name) || name.startsWith('vendor/')) continue;
      const text = readFileSync(join(dir, name), 'utf8');
      if (/\b(?:localhost|127\.0\.0\.1|11434|ollama)\b/i.test(text)) throw new Error(`${name} 含本地回环地址或本机模型字面量`);
    }
    const codexPath = join(dir, 'assets/codex/spells-v1.json');
    const codexSize = statSync(codexPath).size;
    if (codexSize > 300 * 1024) throw new Error(`法术秘典超出 300 KB 上限 (${codexSize} B)`);
    const codexData = JSON.parse(readFileSync(codexPath, 'utf8'));
    const codexList = Array.isArray(codexData) ? codexData : codexData?.spells;
    if (!Array.isArray(codexList) || codexList.length < 80) {
      throw new Error(`法术秘典数量不足 80 (${Array.isArray(codexList) ? codexList.length : 0})`);
    }
  }
  return true;
}

function writeBundle(entries, options, probe) {
  const outDir = resolve(options.outDir ?? (probe ? 'dist-toy-probe' : 'dist-toy'));
  const zipPath = options.skipZip ? null : resolve(options.zipPath ?? `${outDir}.zip`);
  rmSync(outDir, { recursive: true, force: true });
  for (const [name, bytes] of entries) {
    const target = join(outDir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  if (zipPath) {
    mkdirSync(dirname(zipPath), { recursive: true });
    writeFileSync(zipPath, createZipBuffer(entries));
  }
  verifyToyBundle(outDir, zipPath, { probe });
  return { outDir, zipPath };
}

export function verifyPagesBundle(dir) {
  const allFiles = walk(dir);
  const allNames = new Set(allFiles);
  if (!allNames.has('.nojekyll')) throw new Error('Pages 静态包缺少 .nojekyll');
  if (!allNames.has('index.html')) throw new Error('Pages 静态包缺少 index.html');
  const html = readFileSync(join(dir, 'index.html'), 'utf8');
  if (!html.includes('data-static-pages="1"') || !html.includes('__ASHWOOD_STATIC_PAGES__')) {
    throw new Error('Pages 静态包入口未注入静态模式标记');
  }
  if (html.includes('toy-sdk.js')) throw new Error('Pages 静态包不应注入 B 站 Toy SDK');
  for (const name of [...requiredGameFiles, 'local-ollama-bridge.js']) {
    const actual = resolveLogicalAsset(allNames, name);
    if (!actual || !statSync(join(dir, actual), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Pages 静态包缺少 ${name}`);
    }
  }
  if (allFiles.some(name => /mps-beian-badge/i.test(name))) {
    throw new Error('Pages 静态包禁止包含公安备案图标');
  }
  for (const name of allFiles) {
    if (!textFile.test(name)) continue;
    const text = readFileSync(join(dir, name), 'utf8');
    checkModuleReferences(name, text);
    const absolute = text.match(rootResource);
    if (absolute) throw new Error(`${name} 含根绝对资源路径 ${absolute[0]}`);
    checkRootStaticAsset(name, text);
    if (name === 'index.html' || shouldHashAsset(name)) checkRelativeAssetLinks(name, text, allNames);
  }
  return true;
}

export function buildToyBundle(options = {}) {
  const pages = Boolean(options.pages);
  const entries = new Map();
  const excluded = pages ? PAGES_EXCLUDED_PUBLIC : TOY_EXCLUDED_PUBLIC;
  function copy(name, source) {
    const bytes = readFileSync(join(root, source));
    entries.set(toToyAssetPath(name), textFile.test(name) ? transform(name, bytes.toString(), { pages }) : bytes);
  }
  for (const name of walk(join(root, 'public'))) {
    if (!excluded.has(name) && !name.endsWith('.map')) copy(name, `public/${name}`);
  }
  // 直接读取服务端的声明，避免导入 server.mjs 时打开数据库并监听端口。
  const server = readFileSync(join(root, 'server.mjs'), 'utf8');
  const list = /export const SIM_SRC_ALLOWLIST = new Set\(\[([\s\S]*?)\]\)/.exec(server)?.[1];
  if (!list || !/^(?:\s*'[\w-]+\.mjs',?\s*)+$/.test(list)) throw new Error('无法读取服务端模拟模块清单');
  for (const [, file] of list.matchAll(/'([^']+)'/g)) {
    if (existsSync(join(root, 'src', file))) copy(`sim/src/${file}`, `src/${file}`);
  }
  for (const file of sharedFiles) {
    if (existsSync(join(root, 'src', `${file}.mjs`))) copy(`shared/${file}.mjs`, `src/${file}.mjs`);
  }
  for (const path of ['world.mjs', 'ability.mjs', 'trial.mjs', 'public/monster-catalog.mjs', 'public/snapshot.mjs',
    'fixtures/library.json', 'fixtures/seed-spells.json', 'fixtures/trial-manuals.json']) copy(`sim/${path}`, path);
  for (const [dir, pkg, files] of [
    ['ffi-types', '@jitl/quickjs-ffi-types', ['index.mjs']],
    ['core', 'quickjs-emscripten-core', ['index.mjs', 'chunk-V2S4ZYJR.mjs', 'chunk-TAV5CUKK.mjs', 'module-ES6BEMUI.mjs', 'module-asyncify-2EFITU5U.mjs']],
    ['release-sync', '@jitl/quickjs-wasmfile-release-sync', ['emscripten-module.browser.mjs', 'emscripten-module.wasm', 'ffi.mjs', 'index.mjs']],
  ]) for (const file of files) copy(`sim/vendor/quickjs/${dir}/${file}`, `node_modules/${pkg}/dist/${file}`);
  const hashed = applyContentHashes(entries);
  if (pages) {
    const outDir = resolve(options.outDir ?? 'dist-pages');
    rmSync(outDir, { recursive: true, force: true });
    for (const [name, bytes] of hashed) {
      const target = join(outDir, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
    writeFileSync(join(outDir, '.nojekyll'), '');
    verifyPagesBundle(outDir);
    return { outDir, zipPath: null };
  }
  return writeBundle(hashed, options, false);
}

export function buildToyProbe(options = {}) {
  const entries = new Map();
  entries.set('index.html', `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Toy 容器能力检测</title>
<style>body{font:16px/1.6 system-ui;background:#edf1f0;color:#182b26;margin:clamp(16px,5vw,60px)}main{max-width:36rem;background:white;padding:1.5rem;border-radius:12px}dt{font-weight:bold}dd{margin:0 0 1em}button{font:inherit;padding:.5em 1em}</style>
<script type="importmap">{"imports":{"probe-mod":"./probe-mod.js"}}</script><script src="${sdk}" defer></script></head>
<body><main><h1>Toy 容器能力检测</h1><dl><dt>ES 模块与导入映射</dt><dd id="module">等待模块加载</dd>
<dt>模块 Worker</dt><dd id="worker">等待启动</dd><dt>Worker 内的 WebAssembly</dt><dd id="wasm">等待计算 20 + 22</dd>
<dt>容器状态与安全区</dt><dd id="container">检测中</dd>
<dt>Toy 接口支持情况</dt><dd id="support">检测中</dd>
<dt>云存档读取</dt><dd id="cloud">检测中</dd>
<dt>容器横屏</dt><dd id="screen">等待操作</dd></dl><button id="fullscreen">测试横屏全屏</button></main>
<script type="module">import 'probe-mod';</script></body></html>`);
  entries.set('probe-mod.js', `const get = id => document.getElementById(id);
get('module').textContent = '通过';
try {
  const worker = new Worker('./probe-worker.js', { type: 'module' });
  worker.onmessage = ({ data }) => {
    get('worker').textContent = '通过';
    get('wasm').textContent = data === 42 ? '通过，计算结果为 42' : '失败：' + data;
    worker.terminate();
  };
  worker.onerror = event => { get('worker').textContent = '失败：' + event.message; worker.terminate(); };
} catch (error) { get('worker').textContent = '失败：' + error.message; }
const toy = window.toy;
const supports = name => typeof toy?.[name] === 'function' &&
  (typeof toy?.isSupport !== 'function' || Boolean(toy.isSupport(name)));
const names = ['setContainerMode', 'onContainerChange', 'getCloudStorage'];
get('support').textContent = JSON.stringify(Object.fromEntries(names.map(name => [name, supports(name)])));
const noToy = '无 window.toy（外部浏览器）';
const renderState = s => { get('container').textContent = s ? JSON.stringify(s) : toy ? '容器状态不可用' : noToy; };
Promise.resolve().then(() => supports('getContainerState') ? toy.getContainerState() : undefined)
  .then(renderState).catch(() => renderState(null));
try { if (supports('onContainerChange')) toy.onContainerChange(renderState); } catch {}
async function probeCloud() {
  if (!toy) { get('cloud').textContent = noToy; return; }
  if (typeof toy.getCloudStorage !== 'function') { get('cloud').textContent = '容器未提供云存档接口'; return; }
  try {
    const result = await window.toy?.getCloudStorage?.(['ashwood_probe_v1']);
    if (result?.code !== undefined && Number(result.code) !== 0) throw new Error(String(result.code));
    get('cloud').textContent = '读取通过';
  } catch (error) { get('cloud').textContent = '读取失败：' + (error?.message ?? error?.code ?? String(error)); }
}
void probeCloud();
get('fullscreen').onclick = async () => {
  try {
    if (!supports('setContainerMode')) throw new Error('容器未提供全屏接口');
    const result = await toy.setContainerMode({ orientation: 'landscape', immersive: true });
    if (result?.code) throw new Error(String(result.code));
    get('screen').textContent = '已请求横屏全屏，请确认画面方向';
  } catch (error) { get('screen').textContent = '失败：' + error.message; }
};`);
  entries.set('probe-worker.js', `try {
  const response = await fetch('./probe-add.wasm');
  if (!response.ok) throw new Error('WASM 读取失败');
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
  self.postMessage(instance.exports.add(20, 22));
} catch (error) { self.postMessage(error.message); }`);
  entries.set('probe-add.wasm', Buffer.from('0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b', 'hex'));
  return writeBundle(entries, options, true);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { probe: { type: 'boolean' }, pages: { type: 'boolean' }, out: { type: 'string' },
    zip: { type: 'string' }, 'skip-zip': { type: 'boolean' } } });
  const build = values.probe ? buildToyProbe : buildToyBundle;
  const result = build({ pages: values.pages, outDir: values.out, zipPath: values.zip, skipZip: values['skip-zip'] });
  console.log(`已通过预检 ${result.zipPath ?? result.outDir}`);
}
