import { ELEMENTS } from './economy.mjs';
import { computeSpellPowerBudget } from './hero-buffs.mjs';

export const LINEAGE_HISTORY_LIMIT = 6;

export const REFACTOR_OPERATORS = Object.freeze([
  Object.freeze({
    id: 'homing',
    badge: '+追踪制导',
    title: '追踪制导',
    summary: '为弹道与投射物补强自动锁敌引导，降低空枪率。',
    minTier: 1,
    diff: ['+自动追踪转向', '保持原源系与载体'],
    tags: Object.freeze(['low-hit']),
  }),
  Object.freeze({
    id: 'efficiency',
    badge: '-25% 魔耗提速',
    title: '降耗提速',
    summary: '压缩魔耗与冷却，加快循环衔接，减少卡手。',
    minTier: 1,
    diff: ['-25% 魔力消耗', '-15% 冷却时间'],
    tags: Object.freeze(['no-mana', 'cd-mash']),
  }),
  Object.freeze({
    id: 'expand',
    badge: '+范围扩域',
    title: '范围扩域',
    summary: '放大爆裂、光束与领域覆盖面，同时增强清群容错。',
    minTier: 1,
    diff: ['+30% 覆盖半径', '保持原源系'],
    tags: Object.freeze(['low-hit']),
  }),
  Object.freeze({
    id: 'repel',
    badge: '+斥力弹反环',
    title: '斥力弹反环',
    summary: '施法瞬间震开近身敌军并附加短暂斥力弹反护环。',
    minTier: 2,
    diff: ['+斥力弹反', '+近身击退缓冲'],
    tags: Object.freeze(['high-damage-taken', 'melee-threat']),
  }),
  Object.freeze({
    id: 'armorBreak',
    badge: '+破甲/易伤',
    title: '破甲易伤',
    summary: '附加虚弱/易伤印记与破甲压制，放大后续爆发收益。',
    minTier: 2,
    diff: ['+虚弱破甲印记', '+额外持续侵蚀'],
    tags: Object.freeze(['low-dpc']),
  }),
  Object.freeze({
    id: 'shieldFlow',
    badge: '+护盾回流',
    title: '护盾回流',
    summary: '施法同步展开护盾并回复节奏，提升高压换血容错。',
    minTier: 2,
    diff: ['+施法护盾', '+回魔续航增益'],
    tags: Object.freeze(['high-damage-taken', 'no-mana']),
  }),
]);

const OPERATOR_MAP = new Map(REFACTOR_OPERATORS.map(op => [op.id, op]));

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function shortText(value, limit = 40) {
  if (typeof value !== 'string') return '';
  return value.replace(/\p{Cc}/gu, '').trim().slice(0, limit);
}

/** 规范化任意法术的 lineage 字段，旧存档或缺失时宽容回退为 v1。 */
export function normalizeLineage(raw, fallback = {}) {
  const rootId = shortText(raw?.rootId ?? fallback.parentId ?? fallback.id, 80) || 'legacy';
  const rootName = shortText(raw?.rootName ?? fallback.parentName ?? fallback.name, 60) || '未命名术式';
  const rawVersion = Number(raw?.version ?? fallback.version ?? 1);
  const version = Number.isInteger(rawVersion) && rawVersion >= 1 ? Math.min(999, rawVersion) : 1;
  const rawHistory = Array.isArray(raw?.tweakHistory) ? raw.tweakHistory : [];
  const tweakHistory = rawHistory
    .map(item => shortText(String(item ?? ''), 24))
    .filter(Boolean)
    .slice(-LINEAGE_HISTORY_LIMIT);
  return { rootId, rootName, version, tweakHistory };
}

/** 在父代法术基础上推进一代 lineage，最多保留最近 6 条短标签。 */
export function advanceLineage(parent, tweakLabel) {
  const base = normalizeLineage(parent?.lineage, {
    id: parent?.id,
    name: parent?.name,
    parentId: parent?.parentId,
    parentName: parent?.parentName,
    version: parent?.version,
  });
  const label = shortText(tweakLabel, 24);
  const tweakHistory = label
    ? [...base.tweakHistory, label].slice(-LINEAGE_HISTORY_LIMIT)
    : [...base.tweakHistory];
  const nextVersion = Math.max((Number(parent?.version) || base.version || 1) + 1, base.version + 1);
  return {
    rootId: base.rootId,
    rootName: base.rootName,
    version: Math.min(999, nextVersion),
    tweakHistory,
  };
}

/** 生成用于魔法库、槽位提示与 AW1 分享卡的一行谱系摘要。 */
export function formatLineageSummary(skill) {
  const ln = normalizeLineage(skill?.lineage, skill || {});
  const steps = ln.tweakHistory.length ? ` → ${ln.tweakHistory.join(' → ')}` : '';
  return `v${ln.version} · 衍生自 ${ln.rootName}${steps}`;
}

/** 根据遥测单法术行提取最多 2 枚中性客观标签，零说教。 */
export function extractRefactorTags(skillStats, takenStats = null) {
  const labels = [];
  const signals = new Set();
  if (skillStats && typeof skillStats === 'object') {
    const casts = Number(skillStats.casts) || 0;
    const hitRate = Number(skillStats.hitRate);
    const noMana = Number(skillStats.noManaTries) || 0;
    const cdMash = Number(skillStats.cdMashTries) || 0;
    const dpc = Number(skillStats.dpc) || 0;
    if (casts >= 3 && Number.isFinite(hitRate) && hitRate < 65) {
      labels.push({ code: 'low-hit', text: `近期命中率 ${Math.round(hitRate)}%` });
      signals.add('low-hit');
    }
    if (noMana >= 2) {
      labels.push({ code: 'no-mana', text: `缺魔卡手 ${noMana} 次` });
      signals.add('no-mana');
    }
    if (cdMash >= 2) {
      labels.push({ code: 'cd-mash', text: `冷却连按 ${cdMash} 次` });
      signals.add('cd-mash');
    }
    if (casts >= 4 && dpc > 0 && dpc < 12 && labels.length < 2) {
      labels.push({ code: 'low-dpc', text: `均次伤害 ${round1(dpc)}` });
      signals.add('low-dpc');
    }
  }
  const takenTotal = Number(takenStats?.total) || 0;
  if (takenTotal >= 25) {
    signals.add('high-damage-taken');
    if ((Number(takenStats?.melee) || 0) >= takenTotal * 0.45) signals.add('melee-threat');
  }
  return { labels: labels.slice(0, 2), signals: [...signals] };
}

/** 根据法术阶位与实战信号，为「修改旧魔法」模式排序返回全部已解锁的快捷重构卡（高相关度标推荐置顶）。 */
export function rankRefactorOperators({ tier = 2, skillStats = null, takenStats = null } = {}) {
  const safeTier = Math.max(1, Number(tier) || 1);
  const { labels, signals } = extractRefactorTags(skillStats, takenStats);
  const signalSet = new Set(signals);
  const scored = REFACTOR_OPERATORS
    .filter(op => op.minTier <= safeTier)
    .map((op, index) => {
      let score = 0;
      for (const tag of op.tags) {
        if (signalSet.has(tag)) score += 10;
      }
      if (op.id === 'homing') score += 3;
      if (op.id === 'efficiency') score += 2.5;
      if (op.id === 'expand') score += 2;
      if (op.id === 'shieldFlow') score += 1.5;
      return { op, score, index };
    })
    .sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return {
    labels,
    cards: scored.map(({ op, score }) => ({
      id: op.id,
      badge: op.badge,
      title: op.title,
      summary: op.summary,
      minTier: op.minTier,
      diff: [...op.diff],
      recommended: score >= 10,
    })),
  };
}

function resolveBaseElement(skill) {
  if (ELEMENTS.includes(skill?.element)) return skill.element;
  if (Array.isArray(skill?.fusionElements)) {
    const first = skill.fusionElements.find(el => ELEMENTS.includes(el));
    if (first) return first;
  }
  return 'fire';
}

function stripTrailingVersion(name) {
  return String(name || '术式').replace(/\s+v\d+$/i, '').trim() || '术式';
}

function hasSteerLogic(source) {
  return /\btype\s*:\s*['"]steer['"]/.test(source) || /\bhomingSpeed\b/.test(source);
}

/**
 * 确定性源码重写：保留原法术源码的主体逻辑，注入对应算子强化并确保不超过功率预算。
 * 使用纯 JSON 安全的 ES 语句，在 QuickJS 沙箱内 <50ms 编译试演。
 */
function wrapSourceWithOperator(baseSource, { operatorId, element, tier, budget, manaCost, cooldown, duration, forbidden }) {
  const safeEl = JSON.stringify(element);
  const src = String(baseSource || '').trim();
  if (!src) throw new Error('基础法术缺少源码');

  // 避免多次重构套壳无限增长：将上一代包装函数重新提取为内层名。
  const baseFnName = '__v6BaseStep';
  const safeInner = `function __v6Run(stepFn, view, event, memory){ return stepFn(view, event, memory); }`;
  const innerDecl = `(function(){ ${src}\nif(typeof step!=='function')throw Error('缺少 step');\nreturn step; })()`;

  let castHook = '';
  let tickHook = '';
  let extraNote = '';

  if (operatorId === 'homing') {
    extraNote = '弹体自动制导锁敌';
    tickHook = `
    if(event.type==='tick' && Array.isArray(view.bolts) && Array.isArray(view.enemies) && view.enemies.length){
      const existingTags = new Set(ops.filter(o=>o&&o.type==='steer').map(o=>o.tag));
      for(const b of view.bolts.slice(0,4)){
        if(!b || !b.tag || existingTags.has(b.tag)) continue;
        const pool = view.enemies.filter(e=>e&&e.hp>0&&(!Array.isArray(b.hitIds)||!b.hitIds.includes(e.id)));
        const list = pool.length ? pool : view.enemies.filter(e=>e&&e.hp>0);
        if(!list.length) continue;
        list.sort((a,c)=>Math.hypot(a.x-b.x,a.y-b.y)-Math.hypot(c.x-b.x,c.y-b.y));
        const t=list[0], dx=t.x-b.x, dy=t.y-b.y, d=Math.hypot(dx,dy)||1;
        const spd=Math.min(11, Math.max(8, Math.hypot(b.vx||0,b.vy||0)||9.5));
        ops.push({type:'steer',tag:b.tag,vx:+(dx/d*spd).toFixed(3),vy:+(dy/d*spd).toFixed(3)});
      }
    }`;
    if (!hasSteerLogic(src)) {
      castHook = `
    if(event.type==='cast'){
      const hasProj = ops.some(o=>o&&o.type==='projectile');
      if(!hasProj && view.target && Number.isFinite(view.target.x) && Number.isFinite(view.target.y)){
        const dx=view.target.x-view.hero.x, dy=view.target.y-view.hero.y, d=Math.hypot(dx,dy)||1;
        const dmg=${forbidden ? 14 : Math.max(3, Math.min(8, Math.floor(budget * 0.14)))};
        ops.push({type:'projectile',tag:'v6h',dx:+(dx/d*0.5).toFixed(3),dy:+(dy/d*0.5).toFixed(3),vx:+(dx/d*9.5).toFixed(3),vy:+(dy/d*9.5).toFixed(3),damage:dmg,life:2.2,radius:0.26,element:${safeEl}});
      }
    }`;
    }
  } else if (operatorId === 'efficiency') {
    extraNote = '能耗与冷却精简';
    // 通过调整原语伤害微幅缩放保证降耗后仍严格在预算内。
    const dmgScale = forbidden ? 1 : 0.8;
    castHook = `
    for(const o of ops){
      if(!o || typeof o!=='object') continue;
      if((o.type==='projectile'||o.type==='burst'||o.type==='beam') && typeof o.damage==='number'){
        o.damage = Math.max(1, +(o.damage * ${dmgScale}).toFixed(2));
      } else if(o.type==='field' && typeof o.damage==='number'){
        o.damage = Math.max(1, +(o.damage * ${dmgScale}).toFixed(2));
      } else if(o.type==='shield' && typeof o.amount==='number'){
        o.amount = Math.max(1, Math.round(o.amount * ${dmgScale}));
      }
    }`;
  } else if (operatorId === 'expand') {
    extraNote = '作用范围扩大';
    castHook = `
    for(const o of ops){
      if(!o || typeof o!=='object') continue;
      if((o.type==='burst'||o.type==='field'||o.type==='marker') && typeof o.radius==='number'){
        o.radius = Math.min(${forbidden ? 12 : (tier >= 2 ? 4.2 : 2.8)}, +(o.radius * 1.3).toFixed(2));
        if(o.type==='burst' && typeof o.damage==='number' && ${!forbidden}) o.damage = Math.max(1, +(o.damage * 0.82).toFixed(2));
        if(o.type==='field' && typeof o.damage==='number' && ${!forbidden}) o.damage = Math.max(1, +(o.damage * 0.82).toFixed(2));
      } else if(o.type==='beam' && typeof o.width==='number'){
        o.width = Math.min(${forbidden ? 2 : 0.8}, +(o.width * 1.3).toFixed(2));
        if(typeof o.damage==='number' && ${!forbidden}) o.damage = Math.max(1, +(o.damage * 0.88).toFixed(2));
      } else if(o.type==='projectile' && typeof o.radius==='number'){
        o.radius = Math.min(${forbidden ? 1 : 0.4}, +(o.radius * 1.25).toFixed(2));
      }
    }`;
  } else if (operatorId === 'repel') {
    if (tier < 2) throw new Error('斥力弹反环需要复合学者（Tier 2）权限');
    extraNote = '斥力弹反护环';
    castHook = `
    if(event.type==='cast'){
      ops.unshift({type:'buff',kind:'auraRepel',duration:${Math.min(forbidden ? 12 : 5, Math.max(3, duration))},element:${safeEl}});
      ops.push({type:'burst',x:view.hero.x,y:view.hero.y,radius:2.2,damage:3,element:${safeEl},impulse:1.4});
    }`;
  } else if (operatorId === 'armorBreak') {
    if (tier < 2) throw new Error('破甲易伤需要复合学者（Tier 2）权限');
    extraNote = '附加虚弱破甲印记';
    castHook = `
    if(event.type==='cast' && view.target && view.target.id){
      ops.push({type:'status',targetId:view.target.id,key:'v6_brk',label:'破甲',element:${safeEl},damage:1,duration:${Math.min(forbidden ? 10 : 4, Math.max(2.5, duration))},effect:'weaken'});
    }`;
  } else if (operatorId === 'shieldFlow') {
    if (tier < 2) throw new Error('护盾回流需要复合学者（Tier 2）权限');
    extraNote = '施法护盾与回魔续航';
    const shieldAmt = forbidden ? 30 : clamp(Math.round(budget * 0.16), 6, 16);
    castHook = `
    if(event.type==='cast'){
      ops.unshift({type:'shield',amount:${shieldAmt},duration:${Math.min(forbidden ? 10 : 4, Math.max(2, duration))}});
      ops.unshift({type:'buff',kind:'manaRegen',duration:${Math.min(forbidden ? 10 : 5, Math.max(3, duration))},element:${safeEl}});
    }`;
  } else {
    throw new Error(`未知重构算子：${operatorId}`);
  }

  // 非efficiency/expand算子适当对内层输出做轻微缩减，保证叠加新效果后仍在功率天平之内。
  const autoScale = !forbidden && (operatorId === 'repel' || operatorId === 'armorBreak' || operatorId === 'shieldFlow')
    ? `
    if(event.type==='cast'){
      for(const o of ops){
        if(!o || typeof o!=='object') continue;
        if((o.type==='projectile'||o.type==='burst'||o.type==='beam'||o.type==='field') && typeof o.damage==='number'){
          o.damage = Math.max(1, +(o.damage * 0.72).toFixed(2));
        }
      }
    }`
    : '';

  const wrapped = `function step(view, event, memory){
  ${safeInner}
  const ${baseFnName} = ${innerDecl};
  const baseOut = __v6Run(${baseFnName}, view, event, memory || {});
  const ops = Array.isArray(baseOut && baseOut.ops) ? baseOut.ops.slice() : [];
  const nextMemory = (baseOut && baseOut.memory && typeof baseOut.memory === 'object' && !Array.isArray(baseOut.memory)) ? baseOut.memory : {};
  ${autoScale}
  ${castHook}
  ${tickHook}
  if(ops.length > 20) ops.length = 20;
  return { ops, memory: nextMemory };
}`;

  return { source: wrapped, extraNote };
}

/**
 * 基于既有法术与指定重构算子生成新一代候选法术（不修改原对象、保留 element 与 fusionElements）。
 */
export function buildRefactoredSpell(baseSkill, operatorId, { tier = null, idSuffix = null } = {}) {
  if (!baseSkill || typeof baseSkill !== 'object' || typeof baseSkill.source !== 'string' || !baseSkill.source.trim()) {
    throw new Error('请选择有效的已有魔法进行重构');
  }
  const op = OPERATOR_MAP.get(operatorId);
  if (!op) throw new Error(`未知重构算子：${operatorId}`);
  const effectiveTier = Math.max(1, Math.min(4, Number(tier ?? baseSkill.tier ?? 2) || 2));
  if (op.minTier > effectiveTier) throw new Error(`「${op.title}」需要 Tier ${op.minTier} 权限`);

  const element = resolveBaseElement(baseSkill);
  const fusionElements = Array.isArray(baseSkill.fusionElements)
    ? [...new Set(baseSkill.fusionElements.filter(el => ELEMENTS.includes(el)))].slice(0, 2)
    : [];
  const forbidden = baseSkill.forbidden === true;
  const budgetVersion = 2;
  const minMana = forbidden ? 1 : 6;
  const maxMana = forbidden ? 100 : (effectiveTier >= 2 ? 80 : 45);
  const minCd = forbidden ? 0.5 : 2;
  const maxCd = forbidden ? 30 : 24;
  const minDur = 0.5;
  const maxDur = forbidden ? 60 : (effectiveTier >= 2 ? 30 : 8);

  let manaCost = clamp(Number(baseSkill.manaCost) || 12, minMana, maxMana);
  let cooldown = clamp(Number(baseSkill.cooldown) || 5, minCd, maxCd);
  let duration = clamp(Number(baseSkill.duration) || 3, minDur, maxDur);

  if (operatorId === 'efficiency') {
    manaCost = clamp(Math.round(manaCost * 0.75), minMana, maxMana);
    cooldown = clamp(round1(cooldown * 0.85), minCd, maxCd);
  } else if (operatorId === 'shieldFlow' && !forbidden) {
    manaCost = clamp(Math.max(manaCost, 14), minMana, maxMana);
  } else if ((operatorId === 'repel' || operatorId === 'armorBreak') && !forbidden) {
    manaCost = clamp(Math.max(manaCost, 12), minMana, maxMana);
  }

  const probeSkill = { manaCost, cooldown, duration, budgetVersion, forbidden };
  const budget = computeSpellPowerBudget(probeSkill, false);

  const { source, extraNote } = wrapSourceWithOperator(baseSkill.source, {
    operatorId,
    element,
    tier: effectiveTier,
    budget,
    manaCost,
    cooldown,
    duration,
    forbidden,
  });

  if (source.length > 24000) {
    throw new Error('该法术已连续叠套多层重构，请使用「修改旧魔法」自由描述重塑以精简术式');
  }

  const lineage = advanceLineage(baseSkill, op.badge);
  const baseName = stripTrailingVersion(baseSkill.name).slice(0, 48);
  const name = `${baseName} v${lineage.version}`;
  const cleanDesc = String(baseSkill.description || baseSkill.name || '').replace(/（重构：[^）]+）/g, '').trim();
  const description = `${cleanDesc}（重构：${op.badge} · ${extraNote}）`.slice(0, 380);
  const suffix = idSuffix || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const id = `refactored-${lineage.rootId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'spell'}-v${lineage.version}-${suffix}`.slice(0, 72);

  return {
    id,
    name,
    description,
    element,
    ...(fusionElements.length ? { fusionElements } : {}),
    tier: effectiveTier,
    spaceVersion: Math.max(1, Number(baseSkill.spaceVersion) || 2),
    budgetVersion,
    ...(forbidden ? { forbidden: true } : {}),
    manaCost,
    cooldown,
    duration,
    source,
    version: lineage.version,
    parentId: baseSkill.id || null,
    parentName: baseSkill.name || null,
    mode: 'refactor',
    refactorOperator: operatorId,
    lineage,
  };
}
