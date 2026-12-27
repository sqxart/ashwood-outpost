import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, relative, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const privateRulesUrl = new URL('./private-compliance-rules.mjs', import.meta.url);
const privateRules = existsSync(privateRulesUrl) ? await import(privateRulesUrl.href) : null;

export const REQUIRED_PUBLIC_PATHS = [
  'Dockerfile', 'docker-compose.yml', 'docker-compose.prod.yml', 'deploy/Caddyfile', '.dockerignore', '.env.example',
  '.github/workflows/ci.yml', 'scripts/backup-sqlite.mjs', 'public/favicon.svg',
  'LICENSE', 'ASSETS-LICENSE.md', 'THIRD_PARTY_LICENSES.md', 'README.md', 'CONTRACT.md', 'CONTEXT.md',
  'docs/ARCHITECTURE.md', 'docs/AUDIO-PROVENANCE.json', 'public/assets/fonts/Saira-OFL.txt',
  'public/vendor/three/LICENSE', 'public/assets/outpost-theme.css',
];

export const PUBLIC_RUNTIME_DIRS = ['data', 'evidence', 'generated'];

const textExtensions = new Set(['.mjs', '.js', '.cjs', '.json', '.md', '.txt', '.html', '.css', '.yml', '.yaml', '.ps1', '.sh', '.py']);
const ignoredDirectories = new Set(['node_modules', '.git', 'dist-toy', 'dist-toy-probe', 'dist-pages']);
const publicRuntimeDirSet = new Set(PUBLIC_RUNTIME_DIRS);
const publicRuntimeFilePatterns = [
  /(?:^|\/)\.env(?:\..+)?$/i,
  /\.(?:sqlite|sqlite-wal|sqlite-shm|db|log|zip|pem|key)$/i,
];

const publicContentRules = [
  ['local-os-user-path', /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>]+|\/Users\/[A-Za-z0-9._-]+\//i],
  ['possible-plaintext-secret', /\bsk-[A-Za-z0-9]{20,}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b|\bAKIA[0-9A-Z]{16}\b|-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/],
];
const linuxHomePathPattern = /\/home\/[A-Za-z0-9._-]+\//;
const ipv4Pattern = /(?<![A-Za-z0-9_.-])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![0-9.])(\/\d{1,2})?/g;

function isAllowedIp(a, b, c, d, hasCidr, isTestFile) {
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 127 || (a === 0 && b === 0 && c === 0 && d === 0)) return true;
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return true;
  if (hasCidr && d === 0 && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) return true;
  if (!isTestFile) return false;
  if ((a === 1 && b === 1 && c === 1 && d === 1) || (a === 1 && b === 0 && c === 0 && d === 1)) return true;
  if (a === 8 && b === 8 && ((c === 8 && d === 8) || (c === 4 && d === 4))) return true;
  if (a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 0 && c === 0) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224) return true;
  if ((c === 0 && d === 0) || (c === 255 && d === 255)) return true;
  return false;
}

function hasLeakedIpAddress(line, fileRel) {
  const isTestFile = fileRel.startsWith('tests/');
  for (const match of line.matchAll(ipv4Pattern)) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    const c = Number(match[3]);
    const d = Number(match[4]);
    if (!isAllowedIp(a, b, c, d, Boolean(match[5]), isTestFile)) return true;
  }
  return false;
}

function isLeakedRuntimePath(rel, isDirectory) {
  const normalized = rel.replaceAll('\\', '/');
  if (isDirectory && publicRuntimeDirSet.has(normalized)) return true;
  if (PUBLIC_RUNTIME_DIRS.some(dir => normalized === dir || normalized.startsWith(`${dir}/`))) return true;
  if (isDirectory) return false;
  if (normalized === '.env.example' || normalized.endsWith('/.env.example')) return false;
  return publicRuntimeFilePatterns.some(pattern => pattern.test(normalized));
}

function walkFiles(directory, root, found = []) {
  const skipDirRecurse = new Set([
    ...PUBLIC_RUNTIME_DIRS,
    ...(privateRules?.PRIVATE_SKIP_DIRS ?? []),
  ]);
  const ignoredDirPrefixes = privateRules?.PRIVATE_IGNORED_DIR_PREFIXES ?? [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(directory, entry.name);
    const rel = relative(root, full).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      if (ignoredDirectories.has(entry.name) || ignoredDirPrefixes.some(prefix => entry.name.startsWith(prefix))) continue;
      found.push({ full, rel, directory: true });
      if (skipDirRecurse.has(rel)) continue;
      walkFiles(full, root, found);
    } else if (entry.isFile()) found.push({ full, rel });
  }
  return found;
}

export function scanCompliance({ root, mode = 'public' }) {
  const absoluteRoot = resolve(root);
  if (!['public', 'private'].includes(mode)) throw new Error(`Unknown compliance scan mode: ${mode}`);
  const files = walkFiles(absoluteRoot, absoluteRoot);
  const paths = new Set(files.map(file => file.rel));
  const violations = [];
  const contentRules = [
    ...publicContentRules,
    ...(privateRules?.PRIVATE_CONTENT_RULES ?? []),
  ];

  if (mode === 'public') {
    for (const file of files) {
      if (isLeakedRuntimePath(file.rel, Boolean(file.directory))) {
        violations.push({ file: file.rel, line: 1, rule: 'leaked-runtime-file' });
      } else if (privateRules?.matchesPrivatePath(file.rel)) {
        violations.push({ file: file.rel, line: 1, rule: 'private-path-present' });
      }
    }
    for (const required of REQUIRED_PUBLIC_PATHS) {
      if (!paths.has(required)) violations.push({ file: required, line: 1, rule: 'required-public-file-missing' });
    }
  }

  for (const file of files) {
    if (file.directory || file.rel.startsWith('public/vendor/')) continue;
    if (!['Dockerfile', 'Caddyfile', '.env.example'].includes(file.rel.split('/').at(-1)) && !textExtensions.has(file.rel.slice(file.rel.lastIndexOf('.')).toLowerCase())) continue;
    if (mode === 'private' && privateRules?.matchesPrivatePath(file.rel)) continue;
    const content = readFileSync(file.full, 'utf8');
    const lines = content.split(/\r?\n/);
    const isTestFile = file.rel.startsWith('tests/');
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      for (const [rule, pattern] of contentRules) {
        if (pattern.test(line)) violations.push({ file: file.rel, line: index + 1, rule });
      }
      if (!isTestFile && linuxHomePathPattern.test(line)) {
        violations.push({ file: file.rel, line: index + 1, rule: 'local-linux-home-path' });
      }
      if (hasLeakedIpAddress(line, file.rel)) {
        violations.push({ file: file.rel, line: index + 1, rule: 'leaked-ip-address' });
      }
    }
  }
  return { root: absoluteRoot, mode, filesScanned: files.length, violations };
}

function main() {
  const args = process.argv.slice(2);
  let root = fileURLToPath(new URL('../', import.meta.url));
  let mode = 'public';
  const json = args.includes('--json');
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--root') root = resolve(args[++i]);
    else if (args[i] === '--mode') mode = args[++i];
    else if (args[i] !== '--json') throw new Error(`Unknown argument: ${args[i]}`);
  }
  const result = scanCompliance({ root, mode });
  if (json) console.log(JSON.stringify(result, null, 2));
  else if (!result.violations.length) console.log(`Compliance scan passed (${mode}), ${result.filesScanned} files scanned.`);
  else for (const violation of result.violations) console.error(`${violation.file}:${violation.line} ${violation.rule}`);
  if (result.violations.length) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
