import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { crc32, deflateRawSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const sdk = 'https://s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js';
const rootResource = /(['"`(\s=])\/(?=assets|shared|sim|vendor|public|style\.css|mobile\.css|favicon\.svg|app\.mjs|local-sim-worker\.mjs|review)/g;
const externalUrl = /https?:\/\/[^'"`\s<>)]+/gi;
const textFile = /\.(?:html|css|m?js|json)$/i;
const forbiddenFile = /\.(?:ps1|cmd|sh|db|sqlite|env|map)$/i;
const sharedFiles = ['generator', 'space', 'structures', 'economy', 'movement', 'entity-kinds', 'pieces',
  'ruin-dag', 'field-sites', 'spell-share', 'content-guard'];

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

export function listZipEntries(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > buffer.length) throw new Error('ZIP 缺少中央目录结束记录');
  const count = buffer.readUInt16LE(end + 10), names = [];
  let offset = buffer.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('ZIP 中央目录签名无效');
    const length = buffer.readUInt16LE(offset + 28);
    names.push(buffer.toString('utf8', offset + 46, offset + 46 + length));
    offset += 46 + length + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  if (offset !== end) throw new Error('ZIP 中央目录长度无效');
  return names;
}

export function rewriteRootPaths(text, filename) {
  const depth = filename.replaceAll('\\', '/').split('/').length - 1;
  const prefix = depth ? '../'.repeat(depth) : './';
  return text.replace(rootResource, (_, delimiter) => delimiter + prefix);
}

function transform(name, text) {
  if (name === 'index.html') {
    text = text.replace('<html ', '<html data-toy-mode="1" ')
      .replace('</head>', `<script>window.__ASHWOOD_TOY_MODE__=true;</script><script src="${sdk}" defer></script></head>`)
      .replace(/<a id="reviewLink"[^>]*>[\s\S]*?<\/a>/, '')
      .replace(/<label>[^<]*<input id="worldBlueprintPrompt"[^>]*><\/label>/, '');
  }
  if (name === 'shared/generator.mjs') text = text.replace('../public/monster-catalog.mjs', '../monster-catalog.mjs');
  if (name.startsWith('vendor/three/')) {
    // HTML 元素使用页面的命名空间；上游注释中的参考链接不属于运行资源。
    text = text.replace("'http://www.w3.org/1999/xhtml'", 'document.documentElement.namespaceURI')
      .split('\n').map(line => /^\s*(?:\*|\/\*|\/\/|- |https?:\/\/)/.test(line) || line.includes('// valid values:')
        ? line.replace(externalUrl, '') : line).join('\n');
  }
  if (name.startsWith('sim/vendor/quickjs/core/')) text = text.replace(/(["'])@jitl\/quickjs-ffi-types\1/g, '"../ffi-types/index.mjs"');
  if (name === 'sim/vendor/quickjs/release-sync/index.mjs') text = text.replace(/(["'])@jitl\/quickjs-wasmfile-release-sync\/emscripten-module\1/g, '"./emscripten-module.browser.mjs"');
  return rewriteRootPaths(text, name === 'assets/models/manifest.json' ? 'manifest.json' : name);
}

function allowedUrl(value) {
  if (value === 'http://www.w3.org/2000/svg') return true;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    (url.hostname === 's1.hdslb.com' || url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com') || url.hostname === 'b23.tv');
}

export function verifyToyBundle(dir, zipPath, { probe = false } = {}) {
  const index = readFileSync(join(dir, 'index.html'));
  if (index.length > 1048576) throw new Error('入口页面超过 1 MB');
  if (zipPath) {
    if (statSync(zipPath).size > (probe ? 50 * 1024 : 50 * 1024 * 1024)) throw new Error('ZIP 超出体积上限');
    const entries = listZipEntries(readFileSync(zipPath));
    if (!entries.includes('index.html')) throw new Error('ZIP 根目录缺少入口页面');
    for (const name of entries) {
      checkName(name);
      if (forbiddenFile.test(name)) throw new Error(`ZIP 含禁用文件 ${name}`);
    }
  }
  for (const name of walk(dir)) {
    if (forbiddenFile.test(name)) throw new Error(`禁用文件 ${name}`);
    if (!textFile.test(name)) continue;
    const text = readFileSync(join(dir, name), 'utf8');
    const absolute = text.match(rootResource);
    if (absolute) throw new Error(`${name} 含根绝对资源路径 ${absolute[0]}`);
    if (/<iframe/i.test(text)) throw new Error(`${name} 含内嵌页面`);
    for (const [value] of text.matchAll(externalUrl)) if (!allowedUrl(value)) throw new Error(`${name} 含站外地址 ${value}`);
  }
  if (!probe) {
    const html = index.toString();
    if (!html.includes('data-toy-mode="1"') || !html.includes('toy-sdk.js') || html.includes('reviewLink')) throw new Error('正式包入口未正确适配');
    const manifest = readFileSync(join(dir, 'assets/models/manifest.json'), 'utf8');
    if (manifest.includes('"/assets/')) throw new Error('模型清单含绝对路径');
    if (!statSync(join(dir, 'sim/vendor/quickjs/release-sync/emscripten-module.wasm')).isFile()) throw new Error('缺少 QuickJS WASM');
  }
  return true;
}

function writeBundle(entries, options, probe) {
  const outDir = resolve(options.outDir ?? (probe ? 'dist-toy-probe' : 'dist-toy'));
  const zipPath = options.skipZip ? null : resolve(options.zipPath ?? `${outDir}.zip`);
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

export function buildToyBundle(options = {}) {
  const entries = new Map();
  function copy(name, source) {
    const bytes = readFileSync(join(root, source));
    entries.set(name, textFile.test(name) ? transform(name, bytes.toString()) : bytes);
  }
  for (const name of walk(join(root, 'public'))) {
    if (!['review.html', 'review.mjs'].includes(name) && !name.endsWith('.map')) copy(name, `public/${name}`);
  }
  // 直接读取服务端的声明，避免导入 server.mjs 时打开数据库并监听端口。
  const server = readFileSync(join(root, 'server.mjs'), 'utf8');
  const list = /export const SIM_SRC_ALLOWLIST = new Set\(\[([\s\S]*?)\]\)/.exec(server)?.[1];
  if (!list || !/^(?:\s*'[\w-]+\.mjs',?\s*)+$/.test(list)) throw new Error('无法读取服务端模拟模块清单');
  for (const [, file] of list.matchAll(/'([^']+)'/g)) copy(`sim/src/${file}`, `src/${file}`);
  for (const file of sharedFiles) copy(`shared/${file}.mjs`, `src/${file}.mjs`);
  for (const path of ['world.mjs', 'ability.mjs', 'trial.mjs', 'public/monster-catalog.mjs', 'public/snapshot.mjs',
    'fixtures/library.json', 'fixtures/seed-spells.json', 'fixtures/trial-manuals.json']) copy(`sim/${path}`, path);
  for (const [dir, pkg, files] of [
    ['ffi-types', '@jitl/quickjs-ffi-types', ['index.mjs']],
    ['core', 'quickjs-emscripten-core', ['index.mjs', 'chunk-V2S4ZYJR.mjs', 'chunk-TAV5CUKK.mjs', 'module-ES6BEMUI.mjs', 'module-asyncify-2EFITU5U.mjs']],
    ['release-sync', '@jitl/quickjs-wasmfile-release-sync', ['emscripten-module.browser.mjs', 'emscripten-module.wasm', 'ffi.mjs', 'index.mjs']],
  ]) for (const file of files) copy(`sim/vendor/quickjs/${dir}/${file}`, `node_modules/${pkg}/dist/${file}`);
  return writeBundle(entries, options, false);
}

export function buildToyProbe(options = {}) {
  const entries = new Map();
  entries.set('index.html', `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Toy 容器能力检测</title>
<style>body{font:16px/1.6 system-ui;background:#edf1f0;color:#182b26;margin:clamp(16px,5vw,60px)}main{max-width:36rem;background:white;padding:1.5rem;border-radius:12px}dt{font-weight:bold}dd{margin:0 0 1em}button{font:inherit;padding:.5em 1em}</style>
<script type="importmap">{"imports":{"probe-mod":"./probe-mod.mjs"}}</script><script src="${sdk}" defer></script></head>
<body><main><h1>Toy 容器能力检测</h1><dl><dt>ES 模块与导入映射</dt><dd id="module">等待模块加载</dd>
<dt>模块 Worker</dt><dd id="worker">等待启动</dd><dt>Worker 内的 WebAssembly</dt><dd id="wasm">等待计算 20 + 22</dd>
<dt>容器状态与安全区</dt><dd id="container">检测中</dd>
<dt>容器横屏</dt><dd id="screen">等待操作</dd></dl><button id="fullscreen">测试横屏全屏</button></main>
<script type="module">import 'probe-mod';</script></body></html>`);
  entries.set('probe-mod.mjs', `const get = id => document.getElementById(id);
get('module').textContent = '通过';
try {
  const worker = new Worker('./probe-worker.mjs', { type: 'module' });
  worker.onmessage = ({ data }) => {
    get('worker').textContent = '通过';
    get('wasm').textContent = data === 42 ? '通过，计算结果为 42' : '失败：' + data;
    worker.terminate();
  };
  worker.onerror = event => { get('worker').textContent = '失败：' + event.message; worker.terminate(); };
} catch (error) { get('worker').textContent = '失败：' + error.message; }
const renderState = s => { get('container').textContent = s ? JSON.stringify(s) : '无 window.toy（外部浏览器）'; };
Promise.resolve().then(() => window.toy?.getContainerState?.()).then(renderState).catch(() => renderState(null));
try { window.toy?.onContainerChange?.(renderState); } catch {}
get('fullscreen').onclick = async () => {
  try {
    if (!window.toy?.setContainerMode) throw new Error('容器未提供全屏接口');
    const result = await window.toy.setContainerMode({ orientation: 'landscape', immersive: true });
    if (result?.code) throw new Error(String(result.code));
    get('screen').textContent = '已请求横屏全屏，请确认画面方向';
  } catch (error) { get('screen').textContent = '失败：' + error.message; }
};`);
  entries.set('probe-worker.mjs', `try {
  const response = await fetch('./probe-add.wasm');
  if (!response.ok) throw new Error('WASM 读取失败');
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
  self.postMessage(instance.exports.add(20, 22));
} catch (error) { self.postMessage(error.message); }`);
  entries.set('probe-add.wasm', Buffer.from('0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b', 'hex'));
  return writeBundle(entries, options, true);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { probe: { type: 'boolean' }, out: { type: 'string' },
    zip: { type: 'string' }, 'skip-zip': { type: 'boolean' } } });
  const build = values.probe ? buildToyProbe : buildToyBundle;
  const result = build({ outDir: values.out, zipPath: values.zip, skipZip: values['skip-zip'] });
  console.log(`已通过预检 ${result.zipPath ?? result.outDir}`);
}
