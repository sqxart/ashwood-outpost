import { sha256Hex } from './crypto-compat.mjs';
import { normalizeAbility } from '../ability.mjs';
import { trialAbility } from '../trial.mjs';

const chipCache = new Map();
const MAX_CHIP_CACHE = 256;
let chipCacheLimit = MAX_CHIP_CACHE;
const reasons = {
  shift: '含自身折跃位移，仅限角色亲自施放',
  shield: '含个人护盾术式，不适配共鸣芯片',
  trial: '芯片沙箱预检未通过，请选用稳定攻击或控场术式',
};

/** 字符串整体分词，只有字面量外的注释被丢弃；说明文字不作为原语声明。 */
function staticBlocker(source) {
  const tokens = (source.match(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[A-Za-z_$][\w$]*|[^\s]/g) || [])
    .filter(token => !token.startsWith('//') && !token.startsWith('/*'));
  const literal = token => /^(["'`])([\s\S]*)\1$/.exec(token || '')?.[2];
  const used = new Set();
  for (let i = 0; i < tokens.length; i++) {
    // 实际法术协议使用 { type: 'shift' }，也识别直接调用的同名原语。
    if ((tokens[i] === 'type' || literal(tokens[i]) === 'type') && tokens[i + 1] === ':') used.add(literal(tokens[i + 2]));
    if (tokens[i + 1] === '(' && tokens[i - 1] !== '.' && tokens[i - 1] !== 'function') used.add(tokens[i]);
  }
  return ['shift', 'shield'].find(op => used.has(op)) || null;
}

/** 将实际试演的规范定义、原始公布的参数及施法身份绑定到同一指纹。 */
export function inspectionKey(skill, kind) {
  const tier=Math.max(skill.tier || 2, 2);
  let definition;
  try { definition=normalizeAbility(skill,tier); }
  catch { // 旧库的无效定义也须单独缓存其失败报告。
    definition=[skill.name,skill.description,skill.source,skill.spaceVersion,skill.manaCost,skill.cooldown,skill.duration];
  }
  return sha256Hex(JSON.stringify(['inspection-v2',kind,skill.moduleHash,definition,
    skill.tier,skill.range,skill.radius,skill.damage,skill.element,skill.fusionElements,skill.previewRadius]));
}

/** 命中时移到队尾，保留最近使用的预检报告。 */
function cachedChip(key) {
  const result = chipCache.get(key);
  if (result) {
    chipCache.delete(key);
    chipCache.set(key, result);
  }
  return result;
}

function trimChipCache() {
  while (chipCache.size > chipCacheLimit) chipCache.delete(chipCache.keys().next().value);
}

/** 调整缓存容量，省略参数时恢复默认值。 */
export function setChipCacheLimit(limit = MAX_CHIP_CACHE) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('芯片缓存容量必须是正整数');
  chipCacheLimit = limit;
  trimChipCache();
}
export const chipCacheSize = () => chipCache.size;
export const hasChipInspection = (skill, kind) => Boolean(cachedChip(inspectionKey(skill, kind)));

/** 回填已核对指纹的报告，并保持直接装备调用方得到的对象只读。 */
export function recordChipInspection(key, result) {
  const existing = cachedChip(key);
  if (existing) return existing;
  if (result.errors) Object.freeze(result.errors);
  chipCache.set(key, Object.freeze(result));
  trimChipCache();
  return result;
}

/** 仅识别能由源码直接确定的阻断，其他定义留给真实试演。 */
function staticChipInspection(skill) {
  const source = String(skill.source || '');
  const moduleHash = skill.moduleHash || sha256Hex(source);
  const blocker = staticBlocker(source);
  return { compatible: !blocker, reason: reasons[blocker] ?? null, blocker, moduleHash };
}

/** 查找已有报告，或立即回填确定的静态阻断。 */
export function readyChipInspection(skill, key) {
  const cached = cachedChip(key);
  if (cached) return cached;
  const preview = staticChipInspection(skill);
  return preview.blocker ? recordChipInspection(key, preview) : null;
}

/** 执行完整试演，降级分片也须在会话校验后才能发布结果。 */
export function computeChipInspection(skill, casterKind, preview = staticChipInspection(skill)) {
  if (preview.blocker) return preview;
  const report = trialAbility(skill, Math.max(skill.tier || 2, 2), { duration: 3 }, { casterKind });
  if (report.passed === false || report.errors?.length) {
    const blocker = report.errors?.some(error => String(error).includes('仅玩家施法者可使用位移')) ? 'shift' : 'trial';
    return { compatible: false, reason: reasons[blocker], blocker, moduleHash: preview.moduleHash,
      ...(blocker === 'trial' ? { errors: report.errors } : {}) };
  }
  return preview;
}

/** 轮询只展示静态检查或已完成的试演；实际装备总是使用完整检查。 */
export function inspectChipCompatibility(skill, casterKind = 'companion', { nonBlocking = false } = {}) {
  const key = inspectionKey(skill, casterKind);
  const cached = cachedChip(key);
  if (cached) return cached;
  const preview = staticChipInspection(skill);
  if (nonBlocking && !preview.blocker) return preview;
  return recordChipInspection(key, computeChipInspection(skill, casterKind, preview));
}

export function clearChipCache() { chipCache.clear(); }
