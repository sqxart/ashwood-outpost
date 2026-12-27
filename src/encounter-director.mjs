/**
 * 灰林前哨 · 五轴程序化遭遇导演。
 * 阵型只规定职责骨架（前排 / 狙击 / 咏唱 / 潜猎 / 支援），物种、源系、秘典法术、原生魔法与站位
 * 五个维度各自独立抽取；近 3～4 次遭遇用过的主源系、阵型、伏击与秘典法术压到牌底。
 * 生成期函数全部是纯函数（同种子同结果），运行期状态只写入 w.ext.encounterDirector 的纯 JSON。
 */
import { ARCHETYPES, SPECIES_CATALOG, MONSTER_CATALOG, BOSS_CATALOG, V58_AFFIX_IDS } from '../public/monster-catalog.mjs';
import { CODEX_ENEMY_SPELLS, codexEnemySpell, codexEnemySpellsByElement } from './codex-enemy-pool.mjs';
import { bodyBlocked, moveOnSurfaces, navigation as spaceNavigation, sameSurface, supportNear, trace, isSolidObstacle, obstacleRadius } from './space.mjs';
import { applyHeroBuff, getHeroBuffEntry } from './hero-buffs.mjs';

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
function emitNote(w, text, kind = 'info', worldOps = null) {
  if (worldOps?.note) { worldOps.note(w, text, kind); return; }
  const journal = (w.journal ??= []);
  journal.push({ id: `n${(w.nextId = (w.nextId ?? 0) + 1)}`, time: w.time ?? 0, text, kind });
  if (journal.length > 60) journal.splice(0, journal.length - 60);
}
function isWallAt(w, x, y, r, z = 0, worldOps = null) {
  if (worldOps?.wall) return worldOps.wall(w, x, y, r, z);
  if (w.space?.structures?.length) return bodyBlocked(w.space, { x, y, z }, r);
  return Boolean(w.grid?.walls?.some(([wx, wy]) => Math.abs(x - wx - .5) < r + .5 && Math.abs(y - wy - .5) < r + .5));
}
function isLineClear(w, a, b, worldOps = null) {
  if (worldOps?.lineClear) return worldOps.lineClear(w, a, b);
  if (w.space?.structures?.length) return !trace(w.space, { x: a.x, y: a.y, z: (a.z ?? 0) + .6 }, { x: b.x, y: b.y, z: (b.z ?? 0) + .6 }, 0);
  return true;
}
function dirToward(w, e, target, worldOps = null) {
  if (worldOps?.navigation) return worldOps.navigation(w, e, target);
  if (w.space?.structures?.length) return spaceNavigation(w.space, e, target);
  const dx = target.x - e.x, dy = target.y - e.y, d = Math.hypot(dx, dy) || 1;
  return { x: dx / d, y: dy / d };
}
function moveActor(w, e, dx, dy, r, worldOps = null) {
  if (worldOps?.move) { worldOps.move(w, e, dx, dy, r, false); return; }
  if (w.space?.structures?.length) { moveOnSurfaces(w.space, e, dx, dy, r); return; }
  if (!isWallAt(w, e.x + dx, e.y, r, e.z ?? 0, worldOps)) e.x += dx;
  if (!isWallAt(w, e.x, e.y + dy, r, e.z ?? 0, worldOps)) e.y += dy;
}

export const DIRECTOR_ELEMENTS = Object.freeze(['fire', 'wind', 'lightning', 'ice', 'plant', 'space', 'shadow']);
export const ELEMENT_LABELS = Object.freeze({ fire: '炽焰', wind: '狂岚', lightning: '狂雷', ice: '玄冰', plant: '荆棘', space: '虚空', shadow: '暗影' });
export const SLOT_LABELS = Object.freeze({ tank: '盾卫', skirmisher: '突袭', caster: '咏唱', sniper: '狙击', stalker: '潜猎', support: '支援' });

/** 九个物种各自能胜任的职责；阵型只按职责抽物种，不固定名单。 */
export const SPECIES_SLOTS = Object.freeze({
  shieldbearer: ['tank'], 'root-warden': ['tank', 'support'], 'mycelia-broodmother': ['support', 'tank'],
  'spore-bomber': ['skirmisher'], 'moss-burrower': ['skirmisher', 'stalker'], 'shadow-hound': ['stalker', 'skirmisher'],
  'spell-weaver': ['caster', 'support'], 'prism-eye': ['sniper', 'caster'], 'echo-mimic': ['caster', 'sniper', 'stalker'],
});
export const DIRECTOR_SPECIES = Object.freeze([...Object.keys(ARCHETYPES), ...Object.keys(SPECIES_CATALOG)]);
/** 中阶物种按 22% 概率获得原生魔法；精英与首领恒定获得。 */
export const MID_TIER_SPECIES = Object.freeze(['spell-weaver', 'moss-burrower', 'prism-eye', 'shadow-hound', 'echo-mimic']);
export const NATIVE_MID_TIER_CHANCE = .22;
export const CODEX_ELITE_CHANCE = .35;

export const SQUAD_ROLES = Object.freeze({
  'anti-ranged': Object.freeze({ id: 'anti-ranged', label: '铁壁折光阵', tempo: '稳守推进', slots: ['tank', 'tank', 'sniper', 'support'],
    terrain: 'cover', counterTip: '塔盾挡正面远程：绕到背后，或用折射、重剑震地击碎塔盾。' }),
  'anti-melee': Object.freeze({ id: 'anti-melee', label: '荆棘风筝阵', tempo: '远程风筝', slots: ['sniper', 'caster', 'skirmisher', 'tank'],
    terrain: 'high', counterTip: '远程手会后撤拉扯：借位移贴近狙击手，或用牵引打乱站位。' }),
  'mage-coven': Object.freeze({ id: 'mage-coven', label: '四象咏唱团', tempo: '高频法团', slots: ['caster', 'caster', 'sniper', 'support'],
    terrain: 'high', codexCasters: 2, counterTip: '咏唱团轮流施法：预警圈亮起立刻离开，再集火施法者。' }),
  'balanced-triad': Object.freeze({ id: 'balanced-triad', label: '均衡铁三角', tempo: '攻守兼备', slots: ['tank', 'skirmisher', 'caster', 'stalker'],
    terrain: 'mixed', counterTip: '前排掩护后排：先处理突袭者，再绕开盾卫打施法者。' }),
  'stealth-pack': Object.freeze({ id: 'stealth-pack', label: '暗影伏击群', tempo: '侧翼突袭', slots: ['stalker', 'stalker', 'skirmisher', 'caster'],
    terrain: 'low', counterTip: '潜猎者从侧后扑来：背靠墙体，用范围法术逼出潜伏者。' }),
});
export const SQUAD_ROLE_IDS = Object.freeze(Object.keys(SQUAD_ROLES));

export const COUNTER_TIPS = Object.freeze({
  fire: '炽焰落点固定：预警圈亮起就横移离开，玄冰法术可以压制。',
  wind: '狂岚会牵引击退：背靠墙体站位，贴近后打断施法者。',
  lightning: '狂雷会连锁：与同伴拉开 4 米，或绕到掩体后断开视线。',
  ice: '玄冰会减速：先走出冰圈再反击，炽焰法术可以破冰。',
  plant: '荆棘持续缠绕：别在毒圈里硬拼，狂雷爆发清场最快。',
  space: '虚空光束沿直线：侧向走位躲开，蓄力时打断最有效。',
  shadow: '暗影从侧后突袭：保持移动，狂岚法术能吹散影袭。',
});

export const AMBUSH_KINDS = Object.freeze({
  'four-element-coven': Object.freeze({ id: 'four-element-coven', title: '四象法师团奇袭', subtitle: '伪装的秘典引来了咏唱团，预警圈亮起就走位，再集火施法者。',
    roleId: 'mage-coven', decoys: ['tome', 'rift'] }),
  'startle-pod': Object.freeze({ id: 'startle-pod', title: '惊蛰伪装囊', subtitle: '伪装破裂，潜伏的魔物从四周扑来，先拉开距离。',
    roleId: 'stealth-pack', decoys: ['chest', 'fleeing'] }),
  'forbidden-hunters': Object.freeze({ id: 'forbidden-hunters', title: '禁忌猎杀组', subtitle: '禁忌之力引来了猎杀小队，保持移动，别被包夹。',
    roleId: 'anti-melee', decoys: [] }),
});
export const AMBUSH_KIND_IDS = Object.freeze(Object.keys(AMBUSH_KINDS));
export const DECOY_KINDS = Object.freeze({
  tome: Object.freeze({ id: 'tome', name: '发光的秘典', propKind: 'crate' }),
  rift: Object.freeze({ id: 'rift', name: '不稳定的裂隙', propKind: 'crate' }),
  chest: Object.freeze({ id: 'chest', name: '无人看守的宝箱', propKind: 'crate' }),
  fleeing: Object.freeze({ id: 'fleeing', name: '受惊的弱小魔物' }),
});

export const HEAVY_TOKEN_LIMIT = 2;
export const HEAVY_TOKEN_STAGGER = .8;
export const ENEMY_PROGRAM_CAP = 2;
export const CODEX_ELITE_CAST = Object.freeze({ damageScale: .32, heroDamageCapPerCast: 14, windup: .9, cooldown: 5.5 });
export const DEFECTOR_CAST = Object.freeze({ damageScale: .45, heroDamageCapPerCast: 22, windup: 1 });

/** 图鉴位序固定，只能在末尾追加，避免旧档位图错位。 */
export const BESTIARY_SPECIES = Object.freeze([...DIRECTOR_SPECIES, ...Object.keys(BOSS_CATALOG), 'defector']);
export const BESTIARY_FLAGS = Object.freeze([
  ...AMBUSH_KIND_IDS.map(id => 'ambush:' + id), ...V58_AFFIX_IDS.map(id => 'affix:' + id), ...SQUAD_ROLE_IDS.map(id => 'role:' + id),
]);

/** 32 位 FNV 混合到 [0,1)，不依赖其他模块，避免与地形生成器循环引用。 */
export function directorRoll(...parts) {
  let h = 2166136261;
  for (const ch of JSON.stringify(parts)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  h ^= h >>> 15; h = Math.imul(h, 2246822507); h ^= h >>> 13; h = Math.imul(h, 3266489909); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export function createEncounterDeck() { return { role: [], element: [], codex: [], ambush: [], count: 0 }; }

/** 牌底规则：最近 window 次用过的条目先排除；仍至少保留两个可选项，避免退化成固定轮换。 */
export function antiRepeatPick(items, recent = [], roll = 0, window = Math.min(4, items.length - 2)) {
  const blocked = new Set(recent.slice(-Math.max(0, window)));
  const fresh = items.filter(item => !blocked.has(item));
  const pool = fresh.length ? fresh : items;
  return pool[Math.min(pool.length - 1, Math.floor(roll * pool.length))];
}
export function pushRecent(recent, value, keep = 4) {
  recent.push(value);
  if (recent.length > keep) recent.splice(0, recent.length - keep);
  return recent;
}

function speciesFor(slot, biome, roll) {
  const all = DIRECTOR_SPECIES.filter(id => SPECIES_SLOTS[id]?.includes(slot));
  const local = all.filter(id => SPECIES_CATALOG[id]?.biome === biome);
  // 本地群系物种有一半机会优先出场，其余时间仍从全部九种物种抽取。
  const pool = local.length && roll < .5 ? local : all;
  return pool[Math.min(pool.length - 1, Math.floor(directorRoll(roll, slot) * pool.length))];
}

function drawCodex(element, deck, roll) {
  const pool = codexEnemySpellsByElement(element).map(spell => spell.id);
  if (!pool.length) return null;
  const id = antiRepeatPick(pool, deck.codex, roll, Math.min(4, pool.length - 1));
  pushRecent(deck.codex, id);
  return id;
}

/**
 * 生成一次遭遇：阵型骨架 × 物种 × 1～2 主源系 × 秘典 / 原生魔法 × 站位偏好。
 * 传入 deck 时按牌底规则避开最近用过的阵型、主源系与秘典法术，并把本次结果压入牌底。
 */
export function composeEncounter({ seed = 'ashwood', key = 'encounter', level = 1, biome = null, deck = null, roleId = null,
  size = null, eliteChance = null, elements: forcedElements = null } = {}) {
  const d = deck ?? createEncounterDeck();
  const r = salt => directorRoll(seed, key, level, d.count, salt);
  const role = SQUAD_ROLES[roleId] ?? SQUAD_ROLES[antiRepeatPick(SQUAD_ROLE_IDS, d.role, r(1), 3)];
  const main = forcedElements?.[0] && DIRECTOR_ELEMENTS.includes(forcedElements[0]) ? forcedElements[0] : antiRepeatPick(DIRECTOR_ELEMENTS, d.element, r(2));
  const dual = forcedElements ? forcedElements.length > 1 : r(3) < Math.min(.8, .3 + level * .05);
  const others = DIRECTOR_ELEMENTS.filter(el => el !== main);
  const second = dual ? (DIRECTOR_ELEMENTS.includes(forcedElements?.[1]) && forcedElements[1] !== main ? forcedElements[1] : others[Math.floor(r(4) * others.length)]) : null;
  const elements = second ? [main, second] : [main];
  const count = Math.max(2, Math.min(4, size ?? (3 + (level >= 6 && r(5) < .45 ? 1 : 0))));
  const slots = role.slots.slice(0, count);
  let codexCasters = 0;
  const members = slots.map((slot, i) => {
    const archetype = speciesFor(slot, biome, r(10 + i));
    const info = MONSTER_CATALOG[archetype];
    const elite = info.kind === 'elite' || (i === 0 && r(20 + i) < (eliteChance ?? (level >= 4 ? .2 : 0)));
    const element = elements[i % elements.length];
    const casterSlot = slot === 'caster' || slot === 'sniper';
    const forcedCoven = role.codexCasters && casterSlot && codexCasters < role.codexCasters;
    const codexElite = Boolean(forcedCoven || ((archetype === 'spell-weaver' || elite && info.kind === 'ranger') && r(30 + i) < CODEX_ELITE_CHANCE));
    if (codexElite) codexCasters++;
    const codexSpellId = codexElite ? drawCodex(element, d, r(40 + i)) : null;
    const native = elite || info.kind === 'elite' || (MID_TIER_SPECIES.includes(archetype) && r(50 + i) < NATIVE_MID_TIER_CHANCE);
    return { archetype, kind: info.kind, name: info.name, hp: info.hp, elite, slot, element,
      codexElite: Boolean(codexSpellId), codexSpellId, nativePrimitive: native,
      squadRoleLabel: `${role.label}·${SLOT_LABELS[slot]}` };
  });
  pushRecent(d.role, role.id, 3);
  pushRecent(d.element, main);
  d.count++;
  return {
    id: `${role.id}:${elements.join('+')}:${d.count}`, roleId: role.id, roleLabel: role.label, tempoLabel: role.tempo,
    terrain: role.terrain, elements, members, counterTip: role.counterTip,
    codexSpellIds: members.map(m => m.codexSpellId).filter(Boolean),
    scoutHint: `${role.tempo} / ${role.label}`,
  };
}

/** 给已有实体挂上遭遇导演字段；物种可选覆盖，HUD 只读这些纯 JSON 字段。 */
export function applyMemberToEntity(e, member, encounter, { overrideSpecies = true } = {}) {
  if (overrideSpecies && member.archetype) {
    const info = MONSTER_CATALOG[member.archetype];
    e.archetype = member.archetype; e.kind = info.kind; e.name = info.name;
    if (!(e.hp > 0) || e.hp === e.maxHp) { e.hp = info.hp; e.maxHp = info.hp; }
    if (member.elite) e.elite = true;
  }
  e.squadId = encounter.id;
  e.squadRole = member.slot;
  e.squadRoleLabel = member.squadRoleLabel;
  e.directorElements = [...encounter.elements];
  if (member.codexSpellId) {
    const spell = codexEnemySpell(member.codexSpellId);
    e.codexElite = true;
    e.codexSpellId = member.codexSpellId;
    if (spell) e.sampledSpells = [{ id: spell.id, name: spell.name, element: spell.element, codex: true }];
  }
  if (member.nativePrimitive) e.directorNative = true;
  return e;
}

const SLOT_PRIORITY = { sniper: 0, caster: 1, tank: 2, support: 3, skirmisher: 4, stalker: 5 };
/**
 * 地形感知站位：狙击 / 棱镜眼 / 施法者优先 z≥2 的高台或高能晶簇旁，盾卫贴近折射棱镜与易燃罐，
 * 潜猎者偏好低处与远离队友的侧翼。返回与 members 同序的落点数组，可直接写入锚点。
 */
export function placeSquad(members, points, props = []) {
  const near = (p, kinds, r) => props.some(o => kinds.includes(o.kind) && Math.hypot(o.x - p.x, o.y - p.y) <= r && Math.abs((o.z ?? 0) - (p.z ?? 0)) < 1.6);
  const score = (slot, p) => {
    const z = p.z ?? 0;
    if (slot === 'sniper' || slot === 'caster') return (z >= 2 ? 6 : 0) + z * .5 + (near(p, ['mana-cluster'], 4.5) ? 4 : 0);
    if (slot === 'tank') return (near(p, ['refract-prism', 'barrel'], 3.5) ? 5 : 0) - Math.max(0, z) * .4;
    if (slot === 'stalker') return -Math.max(0, z) * .6;
    return 0;
  };
  const free = points.map((p, i) => ({ p, i }));
  const result = new Array(members.length).fill(null);
  const order = members.map((m, i) => i).sort((a, b) => (SLOT_PRIORITY[members[a].slot] ?? 9) - (SLOT_PRIORITY[members[b].slot] ?? 9) || a - b);
  for (const index of order) {
    if (!free.length) break;
    let best = 0;
    for (let k = 1; k < free.length; k++) if (score(members[index].slot, free[k].p) > score(members[index].slot, free[best].p)) best = k;
    result[index] = free.splice(best, 1)[0].p;
  }
  return result;
}

/** 深渊物种小队到阵型骨架的映射：保持旧名单与站位抽签，只补阵型标签与源系色调。 */
const ABYSS_SQUAD_ROLES = Object.freeze({
  sentries: 'balanced-triad', vanguard: 'anti-ranged', spores: 'stealth-pack', casters: 'mage-coven', grove: 'anti-melee',
  pursuit: 'stealth-pack', veterans: 'balanced-triad', 'shadow-pack': 'stealth-pack', 'iron-phalanx': 'anti-ranged',
  'arcane-volley': 'mage-coven', 'twin-elites': 'anti-melee',
});
export function abyssSquadRole(squadId) { return SQUAD_ROLES[ABYSS_SQUAD_ROLES[squadId]] ?? SQUAD_ROLES['balanced-triad']; }
export function slotOfSpecies(id) { return SPECIES_SLOTS[id]?.[0] ?? (id === 'ranger' ? 'sniper' : id === 'elite' ? 'tank' : 'skirmisher'); }

/** 深渊传送门侦察提示：一行中文，告诉玩家门后是哪类阵型。 */
export function abyssScoutHint({ assembly, boss = false, rest = false, wager = false, bossName = '', formationName = '' } = {}) {
  if (boss) return `首领层 / ${bossName || '深渊首领'}`;
  if (rest) return '整备层 / 无守军';
  if (wager) return '奇遇事件 / 星界赌约';
  if (!assembly) return '深渊守军 / 未知阵型';
  const role = abyssSquadRole(assembly.squadId);
  return `${role.tempo} / ${role.label}${formationName ? ' · ' + formationName : ''}`;
}

/** 区域行动九间战斗房：按 templateId 给两套候选骨架，再由 variantId 选定。 */
const RAID_ROOM_ROLES = Object.freeze({
  'courtyard-colonnade': ['balanced-triad', 'anti-melee'], 'split-terraces': ['anti-melee', 'mage-coven'],
  'sunken-crucible': ['stealth-pack', 'balanced-triad'], 'wind-spiral': ['anti-melee', 'mage-coven'],
  'prism-gallery': ['anti-ranged', 'balanced-triad'], 'blighted-basin': ['stealth-pack', 'anti-melee'],
  'bastion-bridge': ['anti-ranged', 'anti-melee'], 'monolith-sanctum': ['anti-ranged', 'mage-coven'],
  'twin-waves-arena': ['balanced-triad', 'mage-coven'],
});
export const RAID_DIRECTOR_TEMPLATES = Object.freeze(Object.keys(RAID_ROOM_ROLES));

/**
 * 在不改变房间物种与机关解法的前提下，给战斗房守军挂阵型标签、主源系、秘典施法者与原生魔法。
 * 只补字段，不增删实体，保证既有房间解法与快照结构不变。
 */
const isEnemyGuard = a => a && !a.boss && a.kind !== 'spore-nest' && a.hp > 0 && a.team !== 'hero' && a.team !== 'environment'
  && (a.team === 'enemy' || a.kind === 'rusher' || a.kind === 'ranger' || a.kind === 'elite');

export function decorateRoomGuards(anchors, { seed = 'raid', key = 'room', roleId, level = 1, props = [] } = {}) {
  const guards = anchors.filter(isEnemyGuard);
  if (!guards.length) return null;
  const role = SQUAD_ROLES[roleId] ?? SQUAD_ROLES['balanced-triad'];
  const r = salt => directorRoll(seed, key, salt);
  const main = DIRECTOR_ELEMENTS[Math.floor(r(1) * DIRECTOR_ELEMENTS.length)];
  const others = DIRECTOR_ELEMENTS.filter(el => el !== main);
  const elements = r(2) < .5 + level * .04 ? [main, others[Math.floor(r(3) * others.length)]] : [main];
  const encounter = { id: `${role.id}:${key}`, elements, roleId: role.id };
  const deck = createEncounterDeck();
  let codexCasters = 0;
  for (const [i, e] of guards.entries()) {
    const slot = e.archetype ? slotOfSpecies(e.archetype) : e.kind === 'ranger' ? 'sniper' : e.elite || e.kind === 'elite' ? 'tank' : 'skirmisher';
    const casterSlot = slot === 'caster' || slot === 'sniper';
    const eligible = e.archetype === 'spell-weaver' || (e.elite || e.kind === 'elite') && e.kind === 'ranger';
    const codexElite = (role.codexCasters && casterSlot && codexCasters < role.codexCasters) || (eligible && r(10 + i) < CODEX_ELITE_CHANCE);
    const element = elements[i % elements.length];
    const codexSpellId = codexElite ? drawCodex(element, deck, r(20 + i)) : null;
    if (codexSpellId) codexCasters++;
    const native = Boolean(e.elite || e.kind === 'elite' || (MID_TIER_SPECIES.includes(e.archetype) && r(30 + i) < NATIVE_MID_TIER_CHANCE));
    applyMemberToEntity(e, { slot, element, codexSpellId, nativePrimitive: native, squadRoleLabel: `${role.label}·${SLOT_LABELS[slot]}` },
      encounter, { overrideSpecies: false });
  }
  void props;
  return { roleId: role.id, roleLabel: role.label, elements, scoutHint: `${role.tempo} / ${role.label}` };
}
export function raidRoomRole(templateId, variantId = 0) {
  const roles = RAID_ROOM_ROLES[templateId];
  return roles ? roles[Math.abs(Number(variantId) || 0) % roles.length] : null;
}

/** 遗迹守卫：按群系与楼层高度选物种，高台给狙击 / 施法，地下给潜猎，地面按群系阵型。 */
export function ruinGuardSpecies(biome, z, roll, { restrictBiome = false } = {}) {
  const slot = z >= 2 ? (roll < .5 ? 'sniper' : 'caster') : z <= -2 ? (roll < .6 ? 'stalker' : 'skirmisher') : (roll < .4 ? 'tank' : roll < .7 ? 'skirmisher' : 'support');
  if (restrictBiome) {
    const allowed = DIRECTOR_SPECIES.filter(id => SPECIES_SLOTS[id]?.includes(slot) && (!SPECIES_CATALOG[id] || SPECIES_CATALOG[id].biome === biome));
    if (allowed.length) return { slot, archetype: allowed[Math.min(allowed.length - 1, Math.floor(directorRoll(biome, z, roll) * allowed.length))] };
  }
  return { slot, archetype: speciesFor(slot, biome, directorRoll(biome, z, roll)) };
}

// ───────────────────────── 运行期：令牌、施法上限、伏击、图鉴发现 ─────────────────────────

export function directorState(w) {
  w.ext ??= {};
  return w.ext.encounterDirector ??= { deck: createEncounterDeck(), tokens: [], lastTokenAt: null, castLog: [], discoveries: [],
    orbs: [], seenS: 0, seenA: 0, scanAt: 0, nextDecoyAt: null, decoyId: null, ambushSerial: 0, lastForbiddenAt: null };
}

/** 小队攻击令牌：同时最多 2 个重型法术前摇，任意两次授予至少间隔 0.8 秒。 */
export function requestAttackToken(w, e, duration = 1) {
  const s = directorState(w);
  s.tokens = s.tokens.filter(t => t.until > w.time && w.enemies.some(o => o.id === t.id && o.hp > 0));
  if (s.tokens.some(t => t.id === e.id)) return true;
  if (s.tokens.length >= HEAVY_TOKEN_LIMIT) return false;
  if (s.lastTokenAt != null && w.time - s.lastTokenAt < HEAVY_TOKEN_STAGGER && s.lastTokenAt <= w.time) return false;
  s.tokens.push({ id: e.id, until: w.time + duration + .2 });
  s.lastTokenAt = w.time;
  return true;
}
export function releaseAttackToken(w, e) {
  const s = w.ext?.encounterDirector;
  if (s) s.tokens = s.tokens.filter(t => t.id !== e.id);
}
export function heavyWindupCount(w) {
  const s = w.ext?.encounterDirector;
  return s ? s.tokens.filter(t => t.until > w.time).length : 0;
}
/** 敌方 QuickJS 活跃程序数；达到上限后新施法退回普通法弹。 */
export function activeEnemyPrograms(w) {
  let n = 0;
  for (const a of w.active ?? []) if (!a.finished && !a.impactOnly && a.caster?.kind === 'nemesis' && !(a.until < w.time)) n++;
  return n;
}
export const canStartEnemyProgram = w => activeEnemyPrograms(w) < ENEMY_PROGRAM_CAP;

/** 记录敌方施法归属，供重击复盘提示查找施法者与法术名。 */
export function recordEnemyCast(w, castId, info) {
  if (!castId) return;
  const s = directorState(w);
  s.castLog.push({ castId, attackerName: info.attackerName, spellName: info.spellName, element: info.element });
  if (s.castLog.length > 24) s.castLog.splice(0, s.castLog.length - 24);
}

export function noteHeavyHit(w, amount, source = {}) {
  const p = w.player;
  if (!p || !(amount > 0)) return;
  const entry = source.castId ? w.ext?.encounterDirector?.castLog?.find(c => c.castId === source.castId) : null;
  const caster = !entry && source.casterEntityId ? w.enemies.find(e => e.id === source.casterEntityId) : null;
  const info = entry ?? (caster ? { attackerName: caster.name, spellName: '法术冲击', element: source.element } : null);
  if (!info) return;
  if (amount < 10 && p.hp > 0) return;
  const element = DIRECTOR_ELEMENTS.includes(info.element) ? info.element : (DIRECTOR_ELEMENTS.includes(source.element) ? source.element : 'space');
  w.lastHeavyHitTip = { attackerName: String(info.attackerName || '敌方施法者'), spellName: String(info.spellName || '法术冲击'),
    element, counterTip: COUNTER_TIPS[element], at: w.time };
}

function bitOf(list, id) { const i = list.indexOf(id); return i < 0 ? 0 : 2 ** i; }
/** 本局首次见到的物种 / 伏击 / 新词缀 / 阵型写入发现队列，由宿敌系统交给长期档案。 */
export function queueDiscovery(w, kind, id) {
  const s = directorState(w);
  if (kind === 'species') {
    const bit = bitOf(BESTIARY_SPECIES, id);
    if (!bit || Math.floor(s.seenS / bit) % 2) return false;
    s.seenS += bit;
  } else if (kind === 'ambush' || kind === 'affix' || kind === 'role') {
    const bit = bitOf(BESTIARY_FLAGS, kind + ':' + id);
    if (!bit || Math.floor(s.seenA / bit) % 2) return false;
    s.seenA += bit;
  } else if (kind !== 'codex') return false;
  s.discoveries.push([kind, id]);
  if (s.discoveries.length > 32) s.discoveries.splice(0, s.discoveries.length - 32);
  return true;
}
export function drainDiscoveries(w) {
  const s = w.ext?.encounterDirector;
  if (!s?.discoveries.length) return [];
  const list = s.discoveries; s.discoveries = [];
  return list;
}

const solid = w => [...(w.obstacles ?? []), ...(w.props ?? [])].filter(o => isSolidObstacle(o, w.time));
function standPoint(w, origin, angle, radius, worldOps = null) {
  const x = origin.x + Math.cos(angle) * radius, y = origin.y + Math.sin(angle) * radius, z = origin.z ?? 0;
  const support = w.space?.structures?.length ? supportNear(w.space, x, y, z, origin.surfaceId) : null;
  if (w.space?.structures?.length && (!support || Math.abs(support.height - z) > .45)) return null;
  if (!w.space?.structures?.length && w.grid && (x < 1 || y < 1 || x > w.grid.width - 1 || y > w.grid.height - 1)) return null;
  if (isWallAt(w, x, y, .4, z, worldOps)) return null;
  if (solid(w).some(o => Math.abs((o.z ?? 0) - z) < 1.4 && Math.hypot(o.x - x, o.y - y) < .45 + obstacleRadius(o))) return null;
  if (w.enemies.some(o => o.hp > 0 && Math.abs((o.z ?? 0) - z) < 1.4 && Math.hypot(o.x - x, o.y - y) < 1)) return null;
  const point = { x, y, z: support?.height ?? z, surfaceId: support?.id ?? origin.surfaceId ?? null, layer: support?.layer ?? origin.layer ?? 'ground' };
  return isLineClear(w, origin, point, worldOps) ? point : null;
}
function ringPoints(w, center, count, radii, start = 0, worldOps = null) {
  const points = [];
  for (const radius of radii) for (let i = 0; i < 12 && points.length < count; i++) {
    const point = standPoint(w, center, start + i * Math.PI / 6, radius, worldOps);
    if (point && !points.some(p => Math.hypot(p.x - point.x, p.y - point.y) < 1.4)) points.push(point);
  }
  return points;
}

const ambushAllowed = w => w.combatTuning && !w.challenge && !w.paused && !w.defeated && w.player?.hp > 0
  && !/^T[1-5]$/.test(w.mission?.id ?? '') && !w.mission?.trainingRange && !w.mission?.practiceRange
  && !(w.camp && Math.hypot(w.player.x - w.camp.x, w.player.y - w.camp.y) < 10);

/** 放置一个伪装诱饵（秘典 / 逃窜弱怪 / 裂隙 / 宝箱）；返回诱饵实体或 null。 */
export function placeAmbushDecoy(w, { kind = null, decoy = null, worldOps = null } = {}) {
  const s = directorState(w);
  const ambushId = kind ?? antiRepeatPick(['four-element-coven', 'startle-pod'], s.deck.ambush, directorRoll(w.seed, 'ambush', s.ambushSerial), 1);
  const def = AMBUSH_KINDS[ambushId];
  const decoyKind = decoy ?? def.decoys[Math.floor(directorRoll(w.seed, 'decoy', s.ambushSerial) * def.decoys.length)] ?? 'chest';
  const [at] = ringPoints(w, w.player, 1, [8.5, 7, 10], directorRoll(w.seed, 'decoy-angle', s.ambushSerial) * Math.PI * 2, worldOps);
  if (!at) return null;
  const id = `ambush-decoy-${w.nextId++}`;
  const info = DECOY_KINDS[decoyKind];
  let entity;
  if (decoyKind === 'fleeing') {
    entity = { id, kind: 'rusher', name: info.name, team: 'enemy', ...at, hp: 14, maxHp: 14, passiveTarget: true, ambushDecoy: true,
      ambushKind: ambushId, decoyKind, homeX: at.x, homeY: at.y, homeZ: at.z, homeSurfaceId: at.surfaceId, cooldown: 0, windup: 0, rush: 0, spellAffixes: [] };
    w.enemies.push(entity);
  } else {
    entity = { id, kind: info.propKind, name: info.name, ...at, hp: 12, maxHp: 12, ambushDecoy: true, ambushKind: ambushId, decoyKind };
    (w.props ??= []).push(entity);
  }
  s.decoyId = id;
  return entity;
}

function removeEntity(w, entity) {
  entity.ambushDecoy = false;
  const before = w.props?.length ?? 0;
  w.props = (w.props ?? []).filter(p => p !== entity);
  if (w.props.length === before) { entity.hp = 0; w.enemies = w.enemies.filter(e => e !== entity); }
  (w.removedEntityIds ??= []).push(entity.id);
}

/** 触发伏击：按阵型骨架生成小队落在玩家四周，并写入顶部横幅。 */
export function triggerAmbush(w, ambushId, { center = w.player, decoy = null, tune = null, worldOps = null } = {}) {
  const def = AMBUSH_KINDS[ambushId];
  if (!def) return null;
  const s = directorState(w);
  if (decoy) removeEntity(w, decoy);
  if (s.decoyId === decoy?.id) s.decoyId = null;
  s.ambushSerial++;
  pushRecent(s.deck.ambush, ambushId, 2);
  const level = Math.max(1, w.mission?.floor ?? ((w.mission?.roomIndex ?? 0) + 1));
  const encounter = composeEncounter({ seed: w.seed, key: `ambush:${ambushId}:${s.ambushSerial}`, level, deck: s.deck, roleId: def.roleId,
    size: ambushId === 'forbidden-hunters' ? 3 : 3 + (level >= 5 ? 1 : 0) });
  const anchor = center === w.player ? w.player : { ...center };
  const points = ringPoints(w, anchor, encounter.members.length, ambushId === 'startle-pod' ? [3.6, 4.6, 5.6] : [5.5, 6.5, 4.5],
    directorRoll(w.seed, 'ambush-ring', s.ambushSerial) * Math.PI * 2, worldOps);
  const placed = placeSquad(encounter.members.slice(0, points.length), points);
  const spawned = [];
  for (const [i, at] of placed.entries()) {
    if (!at) continue;
    const m = encounter.members[i];
    const e = { id: `ambush-${s.ambushSerial}-${i}-${w.nextId++}`, kind: m.kind, archetype: m.archetype, name: m.name, team: 'enemy', ...at,
      hp: m.hp, maxHp: m.hp, elite: m.elite, ambushId, homeX: at.x, homeY: at.y, homeZ: at.z, homeSurfaceId: at.surfaceId,
      cooldown: w.time + 1.2, windup: 0, rush: 0, stunUntil: 0, burnUntil: 0 };
    applyMemberToEntity(e, m, encounter, { overrideSpecies: false });
    if (tune) tune(w, e);
    w.enemies.push(e);
    spawned.push(e);
  }
  w.lastAmbushBanner = { id: `ambush-${s.ambushSerial}`, title: def.title, subtitle: def.subtitle, at: w.time };
  queueDiscovery(w, 'ambush', ambushId);
  queueDiscovery(w, 'role', encounter.roleId);
  emitNote(w, `${def.title}：${def.subtitle}`, 'combat', worldOps);
  return { encounter, spawned };
}

function forbiddenPressure(w) {
  const p = w.player;
  if (!p?.buffs) return (w.ext?.spellStacks?.count ?? 0) >= 12;
  for (const kind of Object.keys(p.buffs)) if (getHeroBuffEntry(p, kind, w.time)?.forbidden) return true;
  return (w.ext?.spellStacks?.count ?? 0) >= 12;
}

/** 击杀噬魔虹吸怪后掉落魔力 + 极速光球，靠近即可拾取。 */
export function spawnManaRapidOrb(w, at, { mana = 22, rapidAmount = .35, rapidDuration = 5, life = 10 } = {}) {
  const s = directorState(w);
  const orb = { id: `mana-orb-${w.nextId++}`, kind: 'mana-rapid', x: at.x, y: at.y, z: at.z ?? 0, surfaceId: at.surfaceId ?? null,
    mana, rapidAmount, rapidDuration, until: w.time + life };
  (s.orbs ??= []).push(orb);
  w.effects.push({ id: `fx-${orb.id}`, kind: 'orb', x: orb.x, y: orb.y, z: orb.z, surfaceId: orb.surfaceId,
    radius: .9, element: 'space', label: '噬魔光球', startedAt: w.time, until: orb.until });
  return orb;
}

/** 击杀秘典精英或四象咏唱团成员后，按概率掉落其施展的秘典法术（含完整规范化 spell 供认领）。 */
export function maybeOfferCapturedSpell(w, enemy, { force = false, worldOps = null } = {}) {
  const spellId = enemy?.codexSpellId ?? enemy?.sampledSpells?.find(s => s?.codex)?.id;
  if (!spellId) return null;
  const baked = codexEnemySpell(spellId);
  if (!baked) return null;
  const isCoven = String(enemy.squadId || '').startsWith('mage-coven');
  const chance = isCoven ? .65 : .45;
  if (!force && directorRoll(w.seed, 'capture', enemy.id) >= chance) return null;
  const spell = {
    id: `captured-${baked.id}`, name: baked.name, summary: baked.summary || '',
    description: baked.summary || `缴获自${enemy.name}的${ELEMENT_LABELS[baked.element] || ''}秘典法术`,
    element: baked.element, tier: baked.tier, spaceVersion: baked.spaceVersion ?? 2,
    manaCost: baked.manaCost, cooldown: baked.cooldown, duration: baked.duration,
    previewRadius: baked.previewRadius ?? 2.2, source: baked.source, captured: true,
  };
  const offer = {
    id: `offer-${enemy.id}-${w.nextId++}`, spellId: baked.id, name: baked.name, element: baked.element,
    sourceName: enemy.name, at: w.time, spell,
  };
  w.capturedSpellOffer = offer;
  queueDiscovery(w, 'codex', baked.id);
  emitNote(w, `缴获秘典法术「${baked.name}」，可前往面板一键认领。`, 'combat', worldOps);
  return offer;
}

/** 由词缀系统每帧调用：图鉴发现扫描、光球拾取、诱饵放置与触发、禁忌猎杀组。 */
export function stepEncounterDirector(w, dt, { tune = null, worldOps = null } = {}) {
  const s = directorState(w);
  const p = w.player;
  if (s.orbs?.length && p && p.hp > 0) {
    const kept = [];
    for (const orb of s.orbs) {
      if (!(orb.until > w.time)) continue;
      if (sameSurface(orb, p) && Math.hypot(orb.x - p.x, orb.y - p.y) <= 2.4) {
        p.mana = Math.min(p.maxMana, (p.mana ?? 0) + orb.mana);
        applyHeroBuff(p, w.time, { kind: 'rapid', label: '极速', amount: orb.rapidAmount, duration: orb.rapidDuration, element: 'space' });
        w.effects.push({ id: `pickup-${orb.id}`, kind: 'burst', x: orb.x, y: orb.y, z: orb.z, surfaceId: orb.surfaceId,
          radius: 1.3, element: 'space', startedAt: w.time, until: w.time + .4 });
        w.effects = w.effects.filter(fx => fx.id !== `fx-${orb.id}`);
        emitNote(w, `拾取噬魔光球：回复 ${orb.mana} 魔力并获得极速。`, 'combat', worldOps);
      } else kept.push(orb);
    }
    s.orbs = kept;
  }
  if (!w.combatTuning || !p) return;
  if (!(s.scanAt > w.time)) {
    s.scanAt = w.time + .5;
    for (const e of w.enemies) {
      if (!(e.hp > 0) || e.passiveTarget || distance(e, p) > 12) continue;
      const species = e.bossProfile ?? e.archetype ?? (e.kind === 'defector' ? 'defector' : null);
      if (species) queueDiscovery(w, 'species', species);
      for (const id of e.spellAffixes ?? []) if (V58_AFFIX_IDS.includes(id)) queueDiscovery(w, 'affix', id);
    }
  }
  if (!ambushAllowed(w)) return;
  s.nextDecoyAt ??= w.time + 75;
  const decoy = s.decoyId ? [...(w.props ?? []), ...w.enemies].find(o => o.id === s.decoyId && o.ambushDecoy) : null;
  if (s.decoyId && !decoy) s.decoyId = null;
  if (decoy) {
    if (decoy.decoyKind === 'fleeing' && decoy.hp > 0) {
      const d = Math.hypot(decoy.x - p.x, decoy.y - p.y);
      if (d < 7 && d > .01) {
        const away = dirToward(w, decoy, { x: decoy.x * 2 - p.x, y: decoy.y * 2 - p.y, z: decoy.z, surfaceId: decoy.surfaceId }, worldOps);
        moveActor(w, decoy, away.x * 2.1 * dt, away.y * 2.1 * dt, .3, worldOps);
      }
    }
    const close = sameSurface(decoy, p) && Math.hypot(decoy.x - p.x, decoy.y - p.y) <= 2.4;
    if (close || !(decoy.hp > 0) || decoy.hp < decoy.maxHp) triggerAmbush(w, decoy.ambushKind, { center: decoy, decoy, tune, worldOps });
  } else if (w.time >= s.nextDecoyAt) {
    s.nextDecoyAt = w.time + 90 + directorRoll(w.seed, 'decoy-gap', s.ambushSerial) * 60;
    if (directorRoll(w.seed, 'decoy-chance', s.ambushSerial) < .6) placeAmbushDecoy(w, { worldOps });
  }
  if (forbiddenPressure(w) && (s.lastForbiddenAt == null || w.time - s.lastForbiddenAt >= 150 || s.lastForbiddenAt > w.time)) {
    s.lastForbiddenAt = w.time;
    triggerAmbush(w, 'forbidden-hunters', { tune, worldOps });
  }
}

export { CODEX_ENEMY_SPELLS, V58_AFFIX_IDS };
