import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { sha256Hex } from '../src/crypto-compat.mjs';
import { ELEMENTS } from '../src/economy.mjs';
import { assertContentAllowed } from '../src/content-guard.mjs';
import { decodeSpellShareCode, encodeSpellShareCode, normalizeSharedSpell } from '../src/spell-share.mjs';
import { runAbilitySuite, runWorkshopRangeTrial } from '../trial.mjs';
import { makeWorld, equip, cast, stepWorld, DT } from '../world.mjs';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MAX_CODEX_BYTES = 300 * 1024;
const MIN_CODEX_COUNT = 80;

const ELEMENT_LABELS = Object.freeze({
  fire: '炽焰',
  wind: '狂岚',
  lightning: '狂雷',
  ice: '玄冰',
  plant: '植物',
  space: '空间',
  shadow: '暗影',
});

const ARCHETYPE_RULES = [
  ['buff', /type\s*:\s*['"]buff['"]/i],
  ['totem', /type\s*:\s*['"]decoy['"]/i],
  ['shield', /type\s*:\s*['"]shield['"]/i],
  ['shift', /type\s*:\s*['"]shift['"]/i],
  ['beam', /type\s*:\s*['"]beam['"]/i],
  ['field', /type\s*:\s*['"]field['"]/i],
  ['mark', /type\s*:\s*['"]status['"]/i],
  ['detonate', /consume\s*:\s*true|event\.type\s*===?\s*['"]impact['"][\s\S]{0,160}type\s*:\s*['"]burst['"]/i],
  ['vortex', /pull\s*:\s*[0-9.]+|impulse\s*:\s*-[0-9.]+/i],
  ['orbit', /type\s*:\s*['"]steer['"][\s\S]{0,200}(?:Math\.cos|orb|orbit|ring|环绕)/i],
  ['burst', /type\s*:\s*['"]burst['"]/i],
  ['projectile', /type\s*:\s*['"]projectile['"]/i],
  ['push', /type\s*:\s*['"]push['"]/i],
];

const ARCHETYPE_TAGS = Object.freeze({
  buff: '增益',
  projectile: '弹道',
  beam: '射线',
  burst: '爆发',
  field: '领域',
  vortex: '聚怪',
  totem: '图腾',
  shield: '护盾',
  shift: '位移',
  mark: '控制',
  detonate: '引爆',
  orbit: '剑阵',
  push: '控制',
});

function walkSqliteFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkSqliteFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.sqlite')) out.push(full);
  }
  return out;
}

function readLibraryFromSqlite(filePath) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    throw new Error('当前 Node 环境不支持 node:sqlite 只读提取');
  }
  const normalized = resolve(filePath).replaceAll('\\', '/');
  const uri = pathToFileURL(normalized).href + '?mode=ro';
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='metadata'").get();
    if (!table) return [];
    const row = db.prepare("SELECT value FROM metadata WHERE key='library'").get();
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === 'object' && item.source) : [];
  } finally {
    db.close();
  }
}

function normalizeSourceForHash(source) {
  return String(source || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '')
    .replace(/\s+/g, '')
    .trim();
}

function normalizeNameKey(name) {
  return String(name || '')
    .replace(/[\s·\-—_、，。！!？?]/g, '')
    .toLowerCase();
}

function inferElement(raw) {
  if (ELEMENTS.includes(raw.element)) return raw.element;
  const counts = new Map();
  const src = String(raw.source || '');
  for (const match of src.matchAll(/element\s*:\s*['"]([a-z]+)['"]/g)) {
    const el = match[1];
    if (ELEMENTS.includes(el)) counts.set(el, (counts.get(el) || 0) + 1);
  }
  if (counts.size) {
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  const hint = `${raw.name || ''} ${raw.description || ''}`;
  if (/冰|霜|寒|冻/.test(hint)) return 'ice';
  if (/雷|电|霆|弧/.test(hint)) return 'lightning';
  if (/风|岚|旋|飓|斩/.test(hint)) return 'wind';
  if (/木|草|藤|荆|棘|孢|毒|森|芽/.test(hint)) return 'plant';
  if (/空|星|折跃|跃|黑洞|奇点|光|圣/.test(hint)) return 'space';
  if (/影|暗|夜|蚀|幽|噬/.test(hint)) return 'shadow';
  return 'fire';
}

function inferFusionElements(raw, primary) {
  if (Array.isArray(raw.fusionElements)) {
    const clean = [...new Set(raw.fusionElements.filter(el => ELEMENTS.includes(el)))].slice(0, 2);
    if (clean.length === 2) return clean;
  }
  const found = [];
  for (const match of String(raw.source || '').matchAll(/element\s*:\s*['"]([a-z]+)['"]/g)) {
    const el = match[1];
    if (ELEMENTS.includes(el) && !found.includes(el)) found.push(el);
  }
  if (found.length >= 2) {
    const second = found.find(el => el !== primary);
    return second ? [primary, second] : [];
  }
  return [];
}

function inferArchetypes(raw) {
  const src = String(raw.source || '');
  const list = [];
  if (Array.isArray(raw.archetypes)) {
    for (const a of raw.archetypes) if (typeof a === 'string' && a.trim() && !list.includes(a.trim())) list.push(a.trim());
  }
  for (const [key, re] of ARCHETYPE_RULES) {
    if (re.test(src) && !list.includes(key)) list.push(key);
  }
  if (!list.length) list.push('projectile');
  return list.slice(0, 4);
}

function cleanTextPrefix(text) {
  return String(text || '')
    .replace(/^(?:中文|暗影|火焰|狂雷|玄冰|狂岚|植物|空间)\s*[:：]\s*/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function summarize(description, fallbackName) {
  const clean = cleanTextPrefix(description || fallbackName || '');
  const first = clean.split(/[。！？；]/)[0]?.trim() || clean;
  if (first.length <= 48) return first;
  return first.slice(0, 46).replace(/[，、；：,\s]+$/, '') + '…';
}

function clampDescription(description) {
  const text = cleanTextPrefix(description);
  if (text.length <= 160) return text;
  const sentences = text.split(/(?<=[。！？])/);
  let out = '';
  for (const s of sentences) {
    if ((out + s).length > 158) break;
    out += s;
  }
  if (out.length >= 24) return out.trim();
  return text.slice(0, 155).replace(/[，、；：,\s]+$/, '') + '…';
}

const LEGACY_TAG_MAP = Object.freeze({
  spread: '印记传染',
  pull: '聚怪',
  counter: '反击',
  lob: '抛射',
  decoy: '图腾',
  gust: '狂风',
});

function buildTags(raw, element, archetypes, creatorLabel, fusionElements) {
  const tags = new Set();
  if (Array.isArray(raw.tags)) {
    for (const rawTag of raw.tags) {
      if (typeof rawTag !== 'string') continue;
      const trimmed = rawTag.trim();
      if (!trimmed) continue;
      const mapped = LEGACY_TAG_MAP[trimmed.toLowerCase()] || trimmed;
      if (/^[a-z0-9_-]+$/i.test(mapped)) continue;
      if (mapped.length <= 12) tags.add(mapped);
    }
  }
  for (const a of archetypes) {
    if (ARCHETYPE_TAGS[a]) tags.add(ARCHETYPE_TAGS[a]);
  }
  if (fusionElements?.length === 2) tags.add('双系融合');
  const txt = `${raw.name || ''} ${cleanTextPrefix(raw.description || '')}`;
  if (/毒|孢|蚀/.test(txt)) tags.add('剧毒');
  if (/圣光|辉光|折光|耀光|圣盾/.test(txt)) tags.add('圣光');
  if (/剑|刃|斩|枪|物理/.test(txt)) tags.add('斩击');
  if (/冻|寒|减速|定身|束缚|根|缠绕|晕/.test(txt)) tags.add('控制');
  if (/聚|牵|吸|拉|涡|漩/.test(txt)) tags.add('聚怪');
  if (/护盾|盾|守|护|反击|减伤/.test(txt)) tags.add('辅助');
  if (/爆|裂|雷|陨|破/.test(txt)) tags.add('爆发');
  if (/图腾|石像|诱饵|守卫/.test(txt)) tags.add('图腾');
  if (/闪|跃|突进|冲刺|瞬移/.test(txt)) tags.add('位移');
  tags.add(creatorLabel);
  return [...tags].slice(0, 6);
}

function verifyDecoySpawned(normalized) {
  const w = makeWorld(7331);
  w.paused = false; w.props = []; w.items = []; w.journal = []; w.camp = { x: 2, y: 2 };
  w.player.tier = Math.max(normalized.tier ?? 2, 2);
  w.player.x = 10; w.player.y = 12; w.player.z = 0; w.player.mana = Math.max(w.player.maxMana || 120, normalized.manaCost);
  w.enemies = [{ id: 'd-a', kind: 'rusher', name: '木桩', x: 14, y: 12, z: 0, homeX: 14, homeY: 12, hp: 200, maxHp: 200, elite: false, cooldown: 999, windup: 0, rush: 0, attackX: 0, attackY: 0, burnUntil: 0, stunUntil: 999 }];
  equip(w, structuredClone(normalized), 'q');
  cast(w, 'q', { x: 1, y: 0, targetX: 14, targetY: 12, targetZ: 0 });
  for (let i = 0; i < Math.ceil(0.6 / DT); i++) {
    stepWorld(w, { x: 0, y: 0, aimX: 1, aimY: 0 }, DT);
    if (w.enemies.some(e => e.kind === 'decoy') || (w.props || []).some(p => p.kind === 'decoy') || (w.companions || []).some(c => c.kind === 'decoy') || (w.decoy || []).length) return true;
  }
  return Boolean(w.stats?.manaSpent > 0 || w.enemies.length > 1 || w.effects.some(e => e.kind === 'decoy'));
}

function hasEffectiveCombatMetric(rangeRes, suiteRes, archetypes, normalized) {
  const sum = rangeRes.summary || {};
  const ctrl = sum.controlTargets || {};
  const totalCtrl = (ctrl.frozen || 0) + (ctrl.chilled || 0) + (ctrl.rooted || 0) + (ctrl.vulnerable || 0);
  if (sum.totalDamage > 0) return true;
  if (sum.heroShield > 0 || (rangeRes.metrics?.maxHeroShield || 0) > 0) return true;
  if (sum.heroDistanceMoved >= 0.5) return true;
  if (totalCtrl > 0) return true;
  if ((sum.heroBuffsApplied || 0) > 0) return true;
  const statusesTotal = Object.values(rangeRes.metrics?.statusesAppliedByTarget || {}).reduce((a, b) => a + (Number(b) || 0), 0);
  if (statusesTotal > 0) return true;
  if (archetypes.includes('totem') && normalized) {
    if (verifyDecoySpawned(normalized)) return true;
  }
  if (archetypes.includes('field')) {
    const anyActive = (suiteRes.scenarios || []).some(s =>
      (s.metrics?.remainingFields || 0) > 0 || (s.metrics?.totalSpawned || 0) > 0 || (s.metrics?.totalDamage || 0) > 0
    );
    if (anyActive) return true;
  }
  return false;
}

function slugId(prefix, seedText, index, usedIds) {
  const digest = sha256Hex(seedText).slice(0, 10);
  let id = `${prefix}-${digest}`;
  if (usedIds.has(id)) id = `${prefix}-${digest}-${index}`;
  usedIds.add(id);
  return id;
}

function validateAndNormalizeEntry(raw, meta, usedIds, usedSourceHashes, usedNameKeys) {
  const creatorLabel = meta.creatorLabel;
  const sourceKey = meta.sourceKey;
  const rawName = String(raw.name || '').trim();
  const rawDesc = cleanTextPrefix(raw.description || raw.summary || rawName);
  const tier = Number.isInteger(raw.tier) ? Math.min(5, Math.max(1, raw.tier)) : 2;
  const spaceVersion = raw.spaceVersion === 1 || raw.spaceVersion === 2 ? raw.spaceVersion : 2;
  const isV58 = Number(raw.budgetVersion) >= 2
    || /type\s*:\s*['"]buff['"]/.test(String(raw.source || ''))
    || /effect\s*:\s*['"](?:charm|volatile|contagion|link|stun|execute|weaken)['"]/.test(String(raw.source || ''))
    || /\breflect\s*:\s*true\b/.test(String(raw.source || ''));
  const maxMana = isV58 ? (tier >= 2 ? 80 : 45) : (tier >= 2 ? 60 : 35);
  const maxDur = isV58 ? (tier >= 2 ? 30 : 8) : (tier >= 2 ? 16 : 4);
  const maxCd = isV58 ? 24 : 16;
  const manaCost = Math.min(maxMana, Math.max(8, Number(raw.manaCost) || 24));
  const cooldown = Math.min(maxCd, Math.max(2, Number(raw.cooldown) || 6));
  const duration = Math.min(maxDur, Math.max(0.1, Number(raw.duration) || 3));
  const element = inferElement(raw);
  const fusionElements = inferFusionElements(raw, element);

  const srcHash = sha256Hex(normalizeSourceForHash(raw.source));
  if (usedSourceHashes.has(srcHash)) return { ok: false, reason: 'duplicate-source', name: rawName };

  let name = rawName;
  const baseNameKey = normalizeNameKey(name);
  if (usedNameKeys.has(baseNameKey)) {
    if (meta.allowRenameOnCollision) {
      const prefix = ELEMENT_LABELS[element] || '秘';
      const candidate = name.includes(prefix) ? `${name}·${meta.collisionSuffix || '改'}` : `${prefix}${name}`;
      if (usedNameKeys.has(normalizeNameKey(candidate))) return { ok: false, reason: 'duplicate-name', name };
      name = candidate;
    } else {
      return { ok: false, reason: 'duplicate-name', name };
    }
  }

  const normalized = normalizeSharedSpell({
    spaceVersion,
    tier,
    name,
    description: rawDesc,
    element,
    ...(fusionElements.length === 2 ? { fusionElements } : {}),
    ...(isV58 ? { budgetVersion: 2 } : {}),
    manaCost,
    cooldown,
    duration,
    requirements: Array.isArray(raw.requirements) ? raw.requirements.filter(Boolean).slice(0, 4).map(String) : [],
    assumptions: Array.isArray(raw.assumptions) ? raw.assumptions.filter(Boolean).slice(0, 4).map(String) : [],
    source: String(raw.source),
  });

  // 严格合规检查（名称、描述、摘要与标签均不能含外链/违禁词）
  assertContentAllowed(normalized.name, { field: '法术名称' });
  assertContentAllowed(normalized.description, { field: '法术描述' });
  const code = encodeSpellShareCode(normalized);
  const roundtrip = decodeSpellShareCode(code);
  if (roundtrip.source !== normalized.source) throw new Error('AW1 分享码往返源码不一致');

  const trialTier = Math.max(tier, normalized.tier);
  const rangeRes = runWorkshopRangeTrial(normalized, { tier: trialTier });
  if (!rangeRes.ok) return { ok: false, reason: `range-trial: ${rangeRes.errors.join('; ')}`, name };

  const suiteRes = runAbilitySuite(normalized, trialTier);
  if (!suiteRes.passed) return { ok: false, reason: `ability-suite: ${suiteRes.errors.slice(0, 2).join('; ')}`, name };

  const archetypes = inferArchetypes(normalized);
  if (!hasEffectiveCombatMetric(rangeRes, suiteRes, archetypes, normalized)) {
    return { ok: false, reason: 'no-effective-combat-metric', name };
  }

  const compactDesc = meta.compactDescription ? clampDescription(normalized.description) : normalized.description;
  const tags = buildTags(raw, element, archetypes, creatorLabel, fusionElements);
  for (const tag of tags) assertContentAllowed(tag, { field: '法术标签' });
  const summary = raw.summary ? String(raw.summary).trim().slice(0, 60) : summarize(normalized.description, name);
  assertContentAllowed(summary, { field: '法术摘要' });

  usedSourceHashes.add(srcHash);
  usedNameKeys.add(normalizeNameKey(name));

  const id = typeof raw.id === 'string' && /^codex-[a-z0-9-]+$/.test(raw.id) && !usedIds.has(raw.id)
    ? (usedIds.add(raw.id), raw.id)
    : slugId('codex', `${sourceKey}:${name}:${srcHash}`, usedIds.size + 1, usedIds);

  return {
    ok: true,
    entry: {
      id,
      name: normalized.name,
      summary,
      description: compactDesc,
      element: normalized.element,
      ...(normalized.fusionElements?.length ? { fusionElements: normalized.fusionElements } : {}),
      archetypes,
      tier: normalized.tier,
      spaceVersion: normalized.spaceVersion,
      ...(normalized.budgetVersion >= 2 ? { budgetVersion: 2 } : {}),
      manaCost: normalized.manaCost,
      cooldown: normalized.cooldown,
      duration: normalized.duration,
      tags,
      creator: { label: creatorLabel, anonymous: false },
      source: normalized.source,
      stats: { likes: 0, equips: 0, maxAbyssFloor: 0 },
      remixOf: null,
      visibility: 'public',
    },
    metrics: {
      totalDamage: rangeRes.summary.totalDamage,
      uniqueTargetsHit: rangeRes.summary.uniqueTargetsHit,
      heroShield: rangeRes.summary.heroShield,
      heroDistanceMoved: rangeRes.summary.heroDistanceMoved,
    },
  };
}

function collectExistingSources() {
  const groups = [];
  const presetPath = join(ROOT, 'fixtures/library.json');
  const seedPath = join(ROOT, 'fixtures/seed-spells.json');
  groups.push({
    sourceKey: 'preset',
    creatorLabel: '前哨预置',
    allowRenameOnCollision: false,
    compactDescription: true,
    items: JSON.parse(readFileSync(presetPath, 'utf8')),
  });
  groups.push({
    sourceKey: 'seed',
    creatorLabel: '前哨预置',
    allowRenameOnCollision: false,
    compactDescription: true,
    items: JSON.parse(readFileSync(seedPath, 'utf8')),
  });

  // 本机存档（排除 tokyo-20261220），严格只读 mode=ro
  const localDbs = [
    ...(existsSync(join(ROOT, 'data/worlds.sqlite')) ? [join(ROOT, 'data/worlds.sqlite')] : []),
    ...walkSqliteFiles(join(ROOT, 'data/backups')).filter(p => !p.replaceAll('\\', '/').includes('tokyo-20261220')),
  ];
  const localItems = [];
  for (const dbPath of localDbs) localItems.push(...readLibraryFromSqlite(dbPath));
  groups.push({
    sourceKey: 'local',
    creatorLabel: '开发者精选',
    allowRenameOnCollision: true,
    collisionSuffix: '本机',
    compactDescription: true,
    items: localItems,
  });

  // 东京冷备，严格只读 mode=ro
  const tokyoDbs = walkSqliteFiles(join(ROOT, 'data/backups/tokyo-20261220/extracted'));
  const tokyoItems = [];
  for (const dbPath of tokyoDbs) tokyoItems.push(...readLibraryFromSqlite(dbPath));
  groups.push({
    sourceKey: 'tokyo',
    creatorLabel: '早期试玩精选',
    allowRenameOnCollision: true,
    collisionSuffix: '遗典',
    compactDescription: true,
    items: tokyoItems,
  });
  return groups;
}

export function verifyCodexFile(filePath, { minCount = MIN_CODEX_COUNT, maxBytes = MAX_CODEX_BYTES } = {}) {
  const bytes = statSync(filePath).size;
  if (bytes > maxBytes) throw new Error(`秘典体积超限：${bytes} bytes > ${maxBytes} bytes`);
  const payload = JSON.parse(readFileSync(filePath, 'utf8'));
  const list = Array.isArray(payload) ? payload : payload?.spells;
  if (!Array.isArray(list)) throw new Error('秘典 JSON 格式错误，缺少 spells 数组');
  if (list.length < minCount) throw new Error(`秘典法术数量不足：${list.length} < ${minCount}`);

  const seenIds = new Set();
  const seenSrc = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') throw new Error('秘典包含非对象条目');
    if (seenIds.has(item.id)) throw new Error(`秘典存在重复 id: ${item.id}`);
    seenIds.add(item.id);
    const srcHash = sha256Hex(normalizeSourceForHash(item.source));
    if (seenSrc.has(srcHash)) throw new Error(`秘典存在重复源码: ${item.name}`);
    seenSrc.add(srcHash);

    for (const key of ['id', 'name', 'summary', 'element', 'archetypes', 'tier', 'manaCost', 'cooldown', 'tags', 'creator', 'source', 'stats', 'visibility']) {
      if (!(key in item)) throw new Error(`法术 ${item.name} 缺少字段 ${key}`);
    }
    const normalized = normalizeSharedSpell(item);
    assertContentAllowed(item.name, { field: '法术名称' });
    assertContentAllowed(item.summary, { field: '法术摘要' });
    assertContentAllowed(item.description || item.summary, { field: '法术描述' });
    const code = encodeSpellShareCode(normalized);
    decodeSpellShareCode(code);
    const rangeRes = runWorkshopRangeTrial(normalized, { tier: Math.max(item.tier, normalized.tier) });
    if (!rangeRes.ok) throw new Error(`靶场试演失败 (${item.name}): ${rangeRes.errors.join('; ')}`);
    const suiteRes = runAbilitySuite(normalized, Math.max(item.tier, normalized.tier));
    if (!suiteRes.passed) throw new Error(`通用试演失败 (${item.name}): ${suiteRes.errors.join('; ')}`);
    if (!hasEffectiveCombatMetric(rangeRes, suiteRes, item.archetypes || [], normalized)) {
      throw new Error(`法术无有效战斗指标 (${item.name})`);
    }
  }
  return { count: list.length, bytes, payload };
}

function summarizeDistribution(spells) {
  const byCreator = {}, byElement = {}, byTier = {}, byArchetype = {};
  for (const s of spells) {
    const label = s.creator?.label || '未知';
    byCreator[label] = (byCreator[label] || 0) + 1;
    byElement[s.element] = (byElement[s.element] || 0) + 1;
    byTier[`T${s.tier}`] = (byTier[`T${s.tier}`] || 0) + 1;
    for (const a of s.archetypes || []) byArchetype[a] = (byArchetype[a] || 0) + 1;
  }
  return { total: spells.length, byCreator, byElement, byTier, byArchetype };
}

const ENEMY_POOL_PER_ELEMENT = 9;
const ENEMY_POOL_TARGET = 45;

/**
 * 从公开秘典离线烘焙敌方法术池：逐条跑宿敌 QuickJS 试演，只保留可对玩家造成真实威胁、
 * 持续时间短且不含越权原语的条目，并按源系均衡抽取约 45 条写成静态模块，运行时零扫描。
 */
export async function bakeEnemyCodexPool({
  codexPath = join(ROOT, 'public/assets/codex/spells-v1.json'),
  outPath = join(ROOT, 'src/codex-enemy-pool.mjs'),
  perElement = ENEMY_POOL_PER_ELEMENT,
  target = ENEMY_POOL_TARGET,
} = {}) {
  const { computeNemesisInspection } = await import('../src/nemesis.mjs');
  const payload = JSON.parse(readFileSync(codexPath, 'utf8'));
  const list = Array.isArray(payload) ? payload : payload.spells;
  const byElement = Object.fromEntries(ELEMENTS.map(el => [el, []]));
  const rejected = [];
  for (const item of list) {
    if (!ELEMENTS.includes(item.element)) continue;
    if (!(item.duration <= 8) || !(item.cooldown <= 16) || String(item.source).length > 4200) {
      rejected.push({ id: item.id, reason: 'budget' });
      continue;
    }
    const skill = { ...item, tier: Math.max(2, item.tier || 2), previewRadius: 2.2 };
    let report;
    try { report = computeNemesisInspection(skill); } catch (error) { rejected.push({ id: item.id, reason: error.message }); continue; }
    if (!report.eligible || !(report.metrics.heroDamageTaken > 0)) {
      rejected.push({ id: item.id, reason: report.eligible ? 'no-hero-threat' : 'ineligible' });
      continue;
    }
    byElement[item.element].push({ item, moduleHash: report.moduleHash, threat: +report.metrics.heroDamageTaken.toFixed(2) });
  }
  const order = entry => sha256Hex(`enemy-pool:${entry.item.id}`);
  for (const el of ELEMENTS) byElement[el].sort((a, b) => order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0);
  const picked = Object.fromEntries(ELEMENTS.map(el => [el, byElement[el].slice(0, perElement)]));
  let total = ELEMENTS.reduce((n, el) => n + picked[el].length, 0);
  while (total > target) {
    const richest = [...ELEMENTS].sort((a, b) => picked[b].length - picked[a].length)[0];
    picked[richest].pop(); total--;
  }
  const spells = [];
  for (const el of ELEMENTS) for (const { item, moduleHash, threat } of picked[el]) {
    spells.push({
      id: item.id, short: spells.length.toString(36).padStart(2, '0'), name: item.name, summary: item.summary,
      element: item.element, tier: Math.max(2, item.tier || 2), spaceVersion: item.spaceVersion ?? 2,
      manaCost: item.manaCost, cooldown: item.cooldown, duration: item.duration, previewRadius: 2.2,
      moduleHash, threat, nemesisEligible: true, preventHardControl: true, source: item.source,
    });
  }
  const body = `// 自动生成：node scripts/build-spell-codex.mjs --enemy-pool（源：public/assets/codex/spells-v1.json）。
// 每条均已通过宿敌 QuickJS 试演（eligible 且对玩家造成真实伤害），运行时直接查表，不再扫描或试演。
// 请勿手工编辑；重新烘焙会整体覆盖本文件。

export const CODEX_ENEMY_POOL_META = Object.freeze(${JSON.stringify({ codexVersion: payload.codexVersion ?? 'v1', scanned: list.length, accepted: spells.length, perElement })});

export const CODEX_ENEMY_SPELLS = Object.freeze([
${spells.map(s => '  Object.freeze(' + JSON.stringify(s) + ')').join(',\n')},
]);

const BY_ID = new Map(CODEX_ENEMY_SPELLS.map(spell => [spell.id, spell]));
const BY_SHORT = new Map(CODEX_ENEMY_SPELLS.map(spell => [spell.short, spell]));
const BY_ELEMENT = Object.freeze(Object.fromEntries(${JSON.stringify(ELEMENTS)}.map(el =>
  [el, Object.freeze(CODEX_ENEMY_SPELLS.filter(spell => spell.element === el))])));

/** 按 ID 或两位短码取条目，未知时返回 null。 */
export const codexEnemySpell = id => BY_ID.get(id) ?? BY_SHORT.get(id) ?? null;
/** 按源系返回冻结列表；未知源系返回全池。 */
export const codexEnemySpellsByElement = element => BY_ELEMENT[element] ?? CODEX_ENEMY_SPELLS;
/** 图鉴压缩存储使用的两位短码。 */
export const codexShortId = id => BY_ID.get(id)?.short ?? null;
`;
  writeFileSync(outPath, body, 'utf8');
  return { outPath, bytes: Buffer.byteLength(body, 'utf8'), accepted: spells.length,
    byElement: Object.fromEntries(ELEMENTS.map(el => [el, picked[el].length])), rejected: rejected.length };
}

async function main() {
  const { values } = parseArgs({
    options: {
      'enemy-pool': { type: 'boolean', default: false },
      'enemy-pool-out': { type: 'string' },
      'base-codex': { type: 'string' },
      extra: { type: 'string', multiple: true },
      out: { type: 'string', default: join(ROOT, 'public/assets/codex/spells-v1.json') },
      'dump-failures': { type: 'string' },
      'verify-only': { type: 'boolean', default: false },
      'min-count': { type: 'string', default: String(MIN_CODEX_COUNT) },
      'allow-partial': { type: 'boolean', default: false },
      'max-bytes': { type: 'string', default: String(MAX_CODEX_BYTES) },
    },
  });
  if (values['enemy-pool']) {
    const res = await bakeEnemyCodexPool(values['enemy-pool-out'] ? { outPath: resolve(values['enemy-pool-out']) } : {});
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const outPath = resolve(values.out);
  const minCount = Number(values['min-count']) || MIN_CODEX_COUNT;
  const maxBytes = Number(values['max-bytes']) || MAX_CODEX_BYTES;

  if (values['verify-only']) {
    const res = verifyCodexFile(outPath, { minCount, maxBytes });
    const list = Array.isArray(res.payload) ? res.payload : res.payload.spells;
    console.log(JSON.stringify({ ok: true, bytes: res.bytes, maxBytes, ...summarizeDistribution(list) }, null, 2));
    return;
  }

  const usedIds = new Set();
  const usedSourceHashes = new Set();
  const usedNameKeys = new Set();
  const accepted = [];
  const rejected = [];
  const failedItems = [];
  const groups = [];

  if (values['base-codex']) {
    // 增量合并模式：原样保留既有秘典条目（不触碰 data/），仅校验并追加 --extra 新法术。
    const basePayload = JSON.parse(readFileSync(resolve(values['base-codex']), 'utf8'));
    const baseList = Array.isArray(basePayload) ? basePayload : (basePayload.spells || []);
    for (const item of baseList) {
      usedIds.add(item.id);
      usedSourceHashes.add(sha256Hex(normalizeSourceForHash(item.source)));
      usedNameKeys.add(normalizeNameKey(item.name));
      accepted.push(item);
    }
  } else {
    groups.push(...collectExistingSources());
  }

  for (const extraPath of values.extra || []) {
    const raw = JSON.parse(readFileSync(resolve(extraPath), 'utf8'));
    const items = Array.isArray(raw) ? raw : (raw.spells || raw.candidates || []);
    groups.push({
      sourceKey: 'colab',
      creatorLabel: '殿堂精选',
      allowRenameOnCollision: true,
      collisionSuffix: '异式',
      compactDescription: true,
      items,
    });
  }

  for (const group of groups) {
    for (const item of group.items) {
      try {
        const res = validateAndNormalizeEntry(item, group, usedIds, usedSourceHashes, usedNameKeys);
        if (res.ok) accepted.push(res.entry);
        else {
          rejected.push({ source: group.sourceKey, name: res.name, reason: res.reason });
          if (res.reason !== 'duplicate-source' && res.reason !== 'duplicate-name') {
            failedItems.push({ source: group.sourceKey, reason: res.reason, item });
          }
        }
      } catch (err) {
        rejected.push({ source: group.sourceKey, name: item?.name || '?', reason: err.message });
        failedItems.push({ source: group.sourceKey, reason: err.message, item });
      }
    }
  }

  if (values['dump-failures']) {
    const dumpPath = resolve(values['dump-failures']);
    mkdirSync(resolve(dumpPath, '..'), { recursive: true });
    writeFileSync(dumpPath, JSON.stringify({ count: failedItems.length, failures: failedItems }, null, 2), 'utf8');
  }

  const payload = {
    schemaVersion: 1,
    codexVersion: 'v1',
    spells: accepted,
  };
  let json = JSON.stringify(payload);
  // 若体积超 300 KB，先压缩 description 到 summary 仍保持完整校验
  if (Buffer.byteLength(json, 'utf8') > MAX_CODEX_BYTES) {
    for (const s of accepted) {
      if (s.description && s.description.length > 90) s.description = s.description.slice(0, 88) + '…';
    }
    json = JSON.stringify(payload);
  }
  const bytes = Buffer.byteLength(json, 'utf8');
  mkdirSync(resolve(outPath, '..'), { recursive: true });
  writeFileSync(outPath, json, 'utf8');

  const dist = summarizeDistribution(accepted);
  const nonDupRejected = rejected.filter(r => r.reason !== 'duplicate-source' && r.reason !== 'duplicate-name');
  console.log(JSON.stringify({
    outPath,
    bytes,
    maxBytes: MAX_CODEX_BYTES,
    distribution: dist,
    duplicateSkipped: rejected.length - nonDupRejected.length,
    rejectedCount: nonDupRejected.length,
    rejectedSample: nonDupRejected.slice(0, 25),
  }, null, 2));

  if (!values['allow-partial'] && accepted.length < minCount) {
    throw new Error(`有效法术数量不足：${accepted.length} < ${minCount}`);
  }
  if (bytes > MAX_CODEX_BYTES) {
    throw new Error(`秘典体积超限：${bytes} bytes > ${MAX_CODEX_BYTES} bytes`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
