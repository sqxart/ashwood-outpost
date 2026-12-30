import { ELEMENTS } from './economy.mjs';
import { assertContentAllowed } from './content-guard.mjs';
import { normalizeLineage } from './spell-refactor.mjs';

export const SPELL_SHARE_PREFIX = 'AW1:';

const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);
const forbidden = new Set([
  'eval', 'Function', 'import', 'export', 'require', 'process', 'globalThis', 'window', 'document',
  'fetch', 'XMLHttpRequest', 'WebSocket', 'localStorage', 'sessionStorage', 'setTimeout', 'setInterval',
  'Proxy', 'Reflect', 'AsyncFunction', 'Promise', '__proto__',
]);
const tierTwoOps = new Set(['shift', 'field', 'status', 'push', 'decoy', 'shield', 'buff']);
const allowedOps = new Set(['projectile', 'steer', 'despawn', 'marker', 'burst', 'beam', ...tierTwoOps, 'end']);

function checkShareObject(raw) {
  if (!raw || typeof raw !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) {
    throw new Error('分享法术必须是普通对象');
  }
  const pending = [raw], visited = new WeakSet();
  while (pending.length) {
    const value = pending.pop();
    if (visited.has(value)) continue;
    visited.add(value);
    for (const key of Reflect.ownKeys(value)) {
      if (unsafeKeys.has(key)) throw new Error(`分享法术包含禁用属性 ${key}`);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!Object.hasOwn(descriptor, 'value')) throw new Error('分享法术字段必须是普通数据');
      if (descriptor.value && typeof descriptor.value === 'object') pending.push(descriptor.value);
    }
  }
}

function checkedText(value, limit, label) {
  if (typeof value !== 'string') throw new Error(`${label}必须是文本`);
  const text = value.replace(/\p{Cc}/gu, '').trim();
  if (!text || text.length > limit) throw new Error(`${label}长度须为 1 至 ${limit} 字符`);
  return text;
}

function checkedList(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 12) throw new Error(`${label}必须是最多 12 条的文本数组`);
  return Array.from(value, item => {
    if (typeof item !== 'string' || !item.length || item.length > 300) {
      throw new Error(`${label}每条须为 1 至 300 字符的文本`);
    }
    return item;
  });
}

function checkedNumber(value, min, max, label) {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${label}须在 ${min} 至 ${max} 之间`);
  return value;
}

const unicodeEscape = /\\u(?:\{([0-9a-f]+)\}|([0-9a-f]{4}))/giu;
const literalEscape = /\\(?:u(?:\{([0-9a-f]+)\}|([0-9a-f]{4}))|x([0-9a-f]{2})|([0-7]{1,3})|(\r\n|[\s\S]))/giu;

function codePoint(hex, radix = 16) {
  const code = Number.parseInt(hex, radix);
  if (code > 0x10ffff) throw new Error('法术源码包含无效字符转义');
  return String.fromCodePoint(code);
}

function literalValue(text) {
  const escapes = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  return text.replace(literalEscape, (_, braced, unicode, hex, octal, escaped) => {
    if (braced || unicode || hex) return codePoint(braced || unicode || hex);
    if (octal) return codePoint(octal, 8);
    return /^[\r\n\u2028\u2029]/u.test(escaped) ? '' : escapes[escaped] ?? escaped;
  });
}

const REGEX_PREFIX_KEYWORDS = new Set(['return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof', 'new', 'else', 'do', 'yield', 'await', 'of']);

/** 跳过注释、字符串与正则字面量正文，同时检查模板插值里的可执行代码。 */
function tokenizeSource(source) {
  const js = /\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n])*"|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n])*'|\d+(?:\.\d+)?|(?:[$_\p{ID_Start}]|\\u(?:\{[\da-fA-F]+\}|[\da-fA-F]{4}))(?:[$\u200c\u200d\p{ID_Continue}]|\\u(?:\{[\da-fA-F]+\}|[\da-fA-F]{4}))*|===?|!==?|=>|\+\+|--|./ysu;
  const template = /(?:\\[\s\S]|[^`\\$]|\$(?!\{))*(\$\{|`)/yu;
  const tokens = [], braces = [];
  let inTemplate = false, canRegex = true;
  for (let index = 0; index < source.length;) {
    if (!inTemplate && canRegex && source[index] === '/' && source[index + 1] !== '/' && source[index + 1] !== '*') {
      let end = index + 1, inClass = false, closed = false;
      while (end < source.length) {
        const ch = source[end];
        if (ch === '\r' || ch === '\n' || ch === '\u2028' || ch === '\u2029') break;
        if (ch === '\\') { end += 2; continue; }
        if (ch === '[' && !inClass) inClass = true;
        else if (ch === ']' && inClass) inClass = false;
        else if (ch === '/' && !inClass) { closed = true; end++; break; }
        end++;
      }
      if (closed) {
        while (end < source.length && /[a-z]/i.test(source[end])) end++;
        tokens.push({ regex: source.slice(index, end) });
        index = end;
        canRegex = false;
        continue;
      }
    }
    const lexer = inTemplate ? template : js;
    lexer.lastIndex = index;
    const match = lexer.exec(source);
    if (!match) throw new Error('法术源码包含未闭合的模板字符串');
    index = lexer.lastIndex;
    const text = match[0];
    if (inTemplate) {
      if (match[1] === '${') {
        braces.push(true);
        tokens.push({ text: '${' });
        canRegex = true;
      } else {
        tokens.push({ text: '`' });
        canRegex = false;
      }
      inTemplate = false;
    } else if (/^\s/u.test(text) || text.startsWith('//') || text.startsWith('/*')) {
      continue;
    } else if (text === '`') {
      inTemplate = true;
      tokens.push({ text });
    } else if (text === '{') {
      braces.push(false);
      tokens.push({ text });
      canRegex = true;
    } else if (text === '}') {
      inTemplate = braces.pop() === true;
      tokens.push({ text });
      canRegex = false;
    } else if (text.startsWith('"') || text.startsWith("'")) {
      if (text.length === 1) throw new Error('法术源码包含未闭合的字符串');
      tokens.push({ literal: literalValue(text.slice(1, -1)) });
      canRegex = false;
    } else {
      const resolved = text.replace(unicodeEscape, (_, braced, fixed) => codePoint(braced || fixed));
      const prevText = tokens.at(-1)?.text;
      tokens.push({ text: resolved });
      if (/^\d/.test(resolved) || resolved === ')' || resolved === ']' || resolved === '++' || resolved === '--') {
        canRegex = false;
      } else if (/^[$_\p{ID_Start}]/u.test(resolved)) {
        // 成员属性名（如 obj.in）不是前缀关键字，后续斜杠按除号解析。
        canRegex = prevText !== '.' && prevText !== '?.' && REGEX_PREFIX_KEYWORDS.has(resolved);
      } else {
        canRegex = true;
      }
    }
  }
  if (inTemplate || braces.includes(true)) throw new Error('法术源码包含未闭合的模板字符串');
  return tokens;
}

function hasOpsReturn(tokens, start) {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const { text, literal } = tokens[i];
    if (depth === 1 && ['{', ','].includes(tokens[i - 1]?.text) && (text ?? literal) === 'ops' &&
        [':', ',', '}'].includes(tokens[i + 1]?.text)) return true;
    if (['{', '${', '(', '['].includes(text)) depth++;
    if (['}', ')', ']'].includes(text) && --depth === 0) break;
  }
  return false;
}

function definesStep(tokens, index) {
  const next = tokens[index + 1]?.text;
  const previous = tokens[index - 1]?.text;
  if (previous === 'function') return next === '(';
  if (next !== '=' || previous === '.') return false;
  const rhs = index + 2;
  if (tokens[rhs]?.text === 'function' || tokens[rhs + 1]?.text === '=>') return true;
  if (tokens[rhs]?.text !== '(') return false;
  let depth = 1;
  for (let i = rhs + 1; i < tokens.length; i++) {
    if (tokens[i].text === '(') depth++;
    if (tokens[i].text === ')' && --depth === 0) return tokens[i + 1]?.text === '=>';
  }
  return false;
}

function collectOpVarNames(tokens) {
  const names = new Set();
  let i = 0;
  while (i < tokens.length) {
    const key = tokens[i].text ?? tokens[i].literal;
    const isOpsArray = key === 'ops' && (tokens[i + 1]?.text === ':' || tokens[i + 1]?.text === '=') && tokens[i + 2]?.text === '[';
    const isPushCall = tokens[i].text === 'push' && tokens[i - 1]?.text === '.' && tokens[i + 1]?.text === '(';
    if (isOpsArray || isPushCall) {
      let depth = 0;
      const open = isOpsArray ? '[' : '(';
      const close = isOpsArray ? ']' : ')';
      for (let j = i + (isOpsArray ? 2 : 1); j < tokens.length; j++) {
        const t = tokens[j].text;
        if (t === open || t === '{' || t === '[' || t === '(') depth++;
        else if (t === close || t === '}' || t === ']' || t === ')') {
          if (--depth === 0) break;
        }
        if (depth === 1 && t && /^[$_\p{ID_Start}]/u.test(t) && tokens[j - 1]?.text !== '.') {
          names.add(t);
        }
      }
    }
    i++;
  }
  return names;
}

function checkSource(source, tier) {
  if (typeof source !== 'string' || !source.trim() || source.length > 24000) {
    throw new Error('法术源码长度须为 1 至 24000 字符');
  }
  const tokens = tokenizeSource(source);
  const opVarNames = collectOpVarNames(tokens);
  let stepFound = false, operationFound = false, opsReturned = false, element;
  // 区分 ops 动作对象与 memory / 非 ops 辅助对象，避免把自定义状态字段误判为未知原语。
  const braceKinds = [];
  const bracketOpsDepth = [];
  let pushCallDepth = 0;
  const callStack = [];
  for (let i = 0; i < tokens.length; i++) {
    const { text, literal } = tokens[i];
    const prev = tokens[i - 1]?.text;
    const prev2 = tokens[i - 2]?.text;
    const prev2Lit = tokens[i - 2]?.literal;
    const prev3 = tokens[i - 3]?.text;
    const next = tokens[i + 1];
    if (text === '(') {
      const isPush = prev === 'push' && prev2 === '.';
      callStack.push(isPush);
      if (isPush) pushCallDepth++;
    } else if (text === ')') {
      if (callStack.pop()) pushCallDepth = Math.max(0, pushCallDepth - 1);
    } else if (text === '[') {
      const isOpsArr = (prev === ':' || prev === '=') && (prev2 === 'ops' || prev2Lit === 'ops');
      bracketOpsDepth.push(isOpsArr);
    } else if (text === ']') {
      bracketOpsDepth.pop();
    } else if (text === '{') {
      const isMemoryObj = (prev === ':' || prev === '=') && (prev2 === 'memory' || prev2Lit === 'memory');
      const parentKind = braceKinds.at(-1);
      const inOpsArrayTop = bracketOpsDepth.at(-1) === true;
      const isDeclVar = prev === '=' && (prev3 === 'const' || prev3 === 'let' || prev3 === 'var') && prev2;
      const isAuxDecl = isDeclVar && !opVarNames.has(prev2) && prev2 !== 'memory';
      if (isMemoryObj || parentKind === 'memory') braceKinds.push('memory');
      else if (inOpsArrayTop || pushCallDepth > 0 || (isDeclVar && opVarNames.has(prev2))) braceKinds.push('op');
      else if (isAuxDecl || parentKind === 'aux') braceKinds.push('aux');
      else braceKinds.push('code');
    } else if (text === '}') {
      braceKinds.pop();
    }
    const curKind = braceKinds.at(-1);
    const skipTypeCheck = curKind === 'memory' || curKind === 'aux';
    if (forbidden.has(text)) throw new Error(`法术源码包含禁用标识符 ${text}`);
    if (text === 'step' && definesStep(tokens, i)) stepFound = true;
    if (!skipTypeCheck && (text ?? literal) === 'type' && next?.text === ':' && tokens[i + 2]?.literal !== undefined) {
      const action = tokens[i + 2].literal;
      if (!allowedOps.has(action)) throw new Error(`法术源码包含未知原语 ${action}`);
      if (tier < 2 && tierTwoOps.has(action)) throw new Error(`原语 ${action} 需要二阶法术`);
      operationFound = true;
    }
    if (!operationFound && !opsReturned && (text === 'return' || text === '=>')) {
      let start = i + 1;
      while (tokens[start]?.text === '(') start++;
      opsReturned = (text === 'return' || start > i + 1) && tokens[start]?.text === '{' && hasOpsReturn(tokens, start);
    }
    if (!element && ELEMENTS.includes(text ?? literal)) element = text ?? literal;
  }
  if (!stepFound) throw new Error('法术源码缺少 step 函数定义');
  if (!operationFound && !opsReturned) throw new Error('法术源码缺少合法原语或 ops 返回值');
  return element;
}

export function normalizeSharedSpell(raw) {
  checkShareObject(raw);
  const read = key => Object.hasOwn(raw, key) ? raw[key] : undefined;
  const tier = read('tier') === undefined ? 2 : read('tier');
  const spaceVersion = read('spaceVersion') === undefined ? 2 : read('spaceVersion');
  if (!Number.isInteger(tier) || tier < 1 || tier > 5) throw new Error('法术阶级须为 1 至 5 的整数');
  if (spaceVersion !== 1 && spaceVersion !== 2) throw new Error('空间版本须为 1 或 2');
  const name = checkedText(read('name'), 60, '法术名称');
  const description = checkedText(read('description'), 400, '法术描述');
  const forbidden = read('forbidden') === true;
  const budgetVersion = read('budgetVersion') === 2 ? 2 : (read('budgetVersion') === undefined ? 1 : (() => { throw new Error('预算版本须为 1 或 2'); })());
  const manaCost = checkedNumber(read('manaCost'), forbidden ? 1 : (budgetVersion >= 2 ? 6 : 8), forbidden ? 100 : (budgetVersion >= 2 ? (tier >= 2 ? 80 : 45) : (tier >= 2 ? 60 : 35)), '魔力消耗');
  const cooldown = checkedNumber(read('cooldown'), forbidden ? 0.5 : (budgetVersion >= 2 ? 2 : 3), forbidden ? 30 : (budgetVersion >= 2 ? 24 : 16), '冷却时间');
  const duration = checkedNumber(read('duration'), 0.1, forbidden ? 60 : (budgetVersion >= 2 ? (tier >= 2 ? 30 : 8) : (tier >= 2 ? 16 : 4)), '持续时间');
  assertContentAllowed(name, { field: '法术名称' });
  assertContentAllowed(description, { field: '法术描述' });
  const source = read('source');
  const inferred = checkSource(source, tier);
  const element = Object.hasOwn(raw, 'element') ? raw.element : inferred ?? 'fire';
  if (!ELEMENTS.includes(element)) throw new Error('法术源系无效');
  const fusion = read('fusionElements');
  const fusionElements = Array.isArray(fusion) && fusion.length <= 2 ? Array.from(fusion) : [];
  if (fusion !== undefined && (!Array.isArray(fusion) || fusion.length > 2 ||
      fusionElements.some(value => !ELEMENTS.includes(value)) || new Set(fusionElements).size !== fusionElements.length)) {
    throw new Error('融合源系须为最多两个互不重复的合法源系');
  }
  const requirements = checkedList(read('requirements'), '需求');
  const assumptions = checkedList(read('assumptions'), '假设');
  for (const text of requirements) assertContentAllowed(text, { field: '法术需求' });
  for (const text of assumptions) assertContentAllowed(text, { field: '法术假设' });
  const rawLineage = read('lineage');
  const lineage = rawLineage !== undefined
    ? normalizeLineage(rawLineage, { name, version: rawLineage?.version ?? 1 })
    : null;
  return { spaceVersion, tier, name, description, element, ...(fusionElements.length ? { fusionElements } : {}),
    manaCost, cooldown, duration, requirements, assumptions, source,
    ...(lineage ? { lineage } : {}),
    ...(budgetVersion >= 2 ? { budgetVersion: 2 } : {}),
    ...(forbidden ? { forbidden: true } : {}) };
}

function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ((crc ^ -1) >>> 0).toString(16).padStart(8, '0');
}

function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function encodeSpellShareCode(spell) {
  const { name, description, element, fusionElements, tier, manaCost, cooldown, duration, spaceVersion,
    requirements, assumptions, source, budgetVersion, forbidden, lineage } = normalizeSharedSpell(spell);
  const compactLineage = lineage
    ? {
      r: lineage.rootId,
      n: lineage.rootName,
      v: lineage.version,
      ...(lineage.tweakHistory?.length ? { h: lineage.tweakHistory.slice(-6) } : {}),
    }
    : null;
  const payload = { v: 1, n: name, d: description, e: element, ...(fusionElements?.length ? { fe: fusionElements } : {}),
    t: tier, m: manaCost, c: cooldown, u: duration, sv: spaceVersion, ...(requirements.length ? { r: requirements } : {}),
    ...(assumptions.length ? { a: assumptions } : {}),
    ...(compactLineage ? { ln: compactLineage } : {}),
    ...(budgetVersion >= 2 ? { bv: 2 } : {}),
    ...(forbidden ? { fb: 1 } : {}),
    s: source };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const code = `${SPELL_SHARE_PREFIX}${base64Url(bytes)}.${crc32(bytes)}`;
  // 服务端对整个 JSON 请求体按 UTF-8 字节限长。
  if (new TextEncoder().encode(JSON.stringify({ code })).byteLength > 32768) throw new Error('分享码请求超出 32768 字节上限');
  return code;
}

export function decodeSpellShareCode(code) {
  if (typeof code !== 'string') throw new Error('分享码必须是文本');
  const compact = code.replace(/\s/gu, '');
  if (compact.length > 36000) throw new Error('分享码超出 36000 字符上限');
  if (!compact.startsWith(SPELL_SHARE_PREFIX)) throw new Error('分享码必须以 AW1: 开头');
  const parts = /^([A-Za-z0-9_-]+)\.([0-9a-f]{8})$/.exec(compact.slice(SPELL_SHARE_PREFIX.length));
  if (!parts) throw new Error('分享码格式错误或已截断');
  const [, payload, checksum] = parts;
  let bytes;
  try {
    bytes = Uint8Array.from(atob(payload.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
  } catch {
    throw new Error('分享码内容无效或已截断');
  }
  if (base64Url(bytes) !== payload || crc32(bytes) !== checksum) throw new Error('分享码校验失败，内容已被更改或截断');
  let decoded;
  try {
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('分享码内容不是有效的 UTF-8 JSON');
  }
  checkShareObject(decoded);
  const { v, n, d, e, fe, t, m, c, u, sv, r, a, s, bv, fb, ln } = decoded;
  if (v !== 1) throw new Error('分享码版本无效');
  const lineage = ln && typeof ln === 'object' && !Array.isArray(ln)
    ? normalizeLineage({ rootId: ln.r, rootName: ln.n, version: ln.v, tweakHistory: ln.h }, { name: n })
    : undefined;
  return normalizeSharedSpell({ name: n, description: d, ...(Object.hasOwn(decoded, 'e') ? { element: e } : {}),
    fusionElements: fe, tier: t, manaCost: m, cooldown: c, duration: u, spaceVersion: sv,
    requirements: r, assumptions: a, source: s,
    ...(lineage ? { lineage } : {}),
    ...(bv === 2 ? { budgetVersion: 2 } : {}),
    ...(fb === 1 || fb === true ? { forbidden: true } : {}) });
}

export function validateSpellShareCode(code) {
  try {
    return { ok: true, spell: decodeSpellShareCode(code) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}
