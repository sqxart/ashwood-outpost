import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { makeWorld, stepWorld, damage, buildCasterContext, castAs } from '../world.mjs';
import { DIFFICULTIES } from '../src/economy.mjs';
import { Profile } from '../src/profile.mjs';
import { WorldStore } from '../src/store.mjs';
import { AFFIX_CATALOG, ARCHETYPES, BOSS_CATALOG, MONSTER_CATALOG, SPECIES_CATALOG, V58_AFFIX_IDS } from '../public/monster-catalog.mjs';
import { BOSS_MODEL_SLOTS, resolveSlotName } from '../public/model-loader.mjs';
import { buildEnemyModel } from '../public/models.mjs';
import { CODEX_ENEMY_SPELLS, codexEnemySpell, codexEnemySpellsByElement } from '../src/codex-enemy-pool.mjs';
import {
  SQUAD_ROLES, SQUAD_ROLE_IDS, DIRECTOR_SPECIES, DIRECTOR_ELEMENTS, AMBUSH_KIND_IDS,
  CODEX_ELITE_CAST, HEAVY_TOKEN_LIMIT, HEAVY_TOKEN_STAGGER, ENEMY_PROGRAM_CAP,
  createEncounterDeck, composeEncounter, placeSquad, abyssScoutHint, raidRoomRole,
  requestAttackToken, releaseAttackToken, heavyWindupCount, canStartEnemyProgram,
  activeEnemyPrograms, placeAmbushDecoy, triggerAmbush, stepEncounterDirector,
  maybeOfferCapturedSpell, noteHeavyHit, directorState,
} from '../src/encounter-director.mjs';
import { registerMonsterAffixesSystem, unregisterMonsterAffixesSystem, attachEliteOrgans, tuneMonster } from '../src/monster-affixes.mjs';
import { registerNemesisSystem, unregisterNemesisSystem, equipDefector, sampleNemesisSpells, flushNemesisCodex } from '../src/nemesis.mjs';
import { applyAdaptationDamage } from '../src/evolution.mjs';
import { NATIVE_TELEGRAPH_DELAY, synthesizeEnemyPrimitive } from '../src/enemy-primitives.mjs';
import { abyssAssembly, composeAbyssRoom, ABYSS_COMBAT_MODULES, ABYSS_ELITE_FORMATIONS } from '../src/abyss-composer.mjs';
import { createAbyssMission } from '../src/abyss-spiral.mjs';
import { buildRoomFromTemplate, RAID_ROOM_TEMPLATES } from '../src/raid-rooms.mjs';
import { generateFarBiomeRuin, generateProceduralRuin } from '../src/ruin-dag.mjs';
import { generateChunk, GENERATOR_VERSION_V4 } from '../src/generator.mjs';
import { ROGUE_EVENT_KINDS, ROGUE_EVENTS, ensurePendingEvent, resolveRogueEventChoice, settleBountyTrial } from '../src/rogue-events.mjs';
import { decorateFieldSiteGuards } from '../src/field-sites.mjs';
import { checkBeaconGate } from '../src/encounters.mjs';

const PURE_JSON = value => assert.deepEqual(JSON.parse(JSON.stringify(value)), value);

function tempProfile(t, initialState = null) {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-enc-'));
  const store = new WorldStore(join(dir, 'test.sqlite'));
  if (initialState) {
    store.ensureProfileStorage();
    store.saveProfileState(initialState);
  }
  const profile = new Profile(store);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { profile, store };
}

function arena(extra = {}) {
  const w = makeWorld(2026);
  Object.assign(w, {
    paused: false, started: true, defeated: false,
    camp: { x: -100, y: -100 },
    enemies: [], props: [], items: [], effects: [], fields: [], projectiles: [], active: [],
    combatTuning: { ...DIFFICULTIES.hazard, baseSpeedMult: 1.35, baseCooldownMult: .84 },
    space: { structures: [] },
    ...extra,
  });
  w.grid.walls = [];
  Object.assign(w.player, { x: 10, y: 10, z: 0, surfaceId: 'terrain', layer: 'ground', hp: 120, maxHp: 120, mana: 80, maxMana: 100, tier: 2 });
  return w;
}

test('烘焙秘典敌方法术池覆盖七系且零毫秒查表', () => {
  assert.ok(CODEX_ENEMY_SPELLS.length >= 40 && CODEX_ENEMY_SPELLS.length <= 50, `count=${CODEX_ENEMY_SPELLS.length}`);
  for (const el of DIRECTOR_ELEMENTS) {
    assert.ok(codexEnemySpellsByElement(el).length >= 3, `missing element ${el}`);
  }
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) {
    const s = codexEnemySpell(CODEX_ENEMY_SPELLS[i % CODEX_ENEMY_SPELLS.length].id);
    assert.equal(s.nemesisEligible, true);
    assert.equal(s.preventHardControl, true);
  }
  assert.ok(performance.now() - t0 < 20, 'codex lookup should be near-instant');
  assert.equal(codexEnemySpell('non-existent'), null);
});

test('首领与精英 GLB 槽位映射及演化器官上限 2', () => {
  const expected = {
    'sanctum-warden': 'boss-aqueduct',
    'spire-oracle': 'boss-skybridge',
    'void-sovereign': 'boss-observatory',
    'eclipse-overlord': 'boss-abyss',
  };
  assert.deepEqual(BOSS_MODEL_SLOTS, expected);
  const manifestSlots = Object.fromEntries(Object.values(expected).map(k => [k, { url: k + '.glb' }]));
  for (const [bossProfile, slot] of Object.entries(expected)) {
    assert.equal(resolveSlotName('defector', { bossProfile, boss: true }, manifestSlots), slot);
    const model = buildEnemyModel({ kind: 'defector', bossProfile, boss: true, hp: 200, maxHp: 200 }, 'outpost', 1);
    assert.equal(model.userData.visualSlot, slot);
  }
  const elite = { id: 'e-organ', kind: 'elite', elite: true, hp: 100, maxHp: 100, spellAffixes: ['fire-wake', 'frost-nova'], adaptations: ['adapt-plant', 'adapt-carapace', 'adapt-fire'] };
  attachEliteOrgans(elite);
  assert.equal(elite.abyssOrgans.length, 2);
  assert.ok(elite.abyssOrgans.every(id => id.startsWith('organ-')));
  const preset = ['organ-arcane-halo'];
  const abyssElite = { id: 'e-abyss', elite: true, abyssOrgans: [...preset], spellAffixes: ['fire-wake', 'frost-nova'] };
  attachEliteOrgans(abyssElite);
  assert.deepEqual(abyssElite.abyssOrgans, preset);
  const w = arena();
  const adapted = { id: 'e-adapt', kind: 'rusher', archetype: 'shieldbearer', hp: 80, maxHp: 80, adaptations: ['adapt-ice', 'adapt-carapace'] };
  w.enemies.push(adapted);
  applyAdaptationDamage(w, adapted, 10, { team: 'hero', element: 'fire' });
  assert.ok(adapted.abyssOrgans?.length >= 1 && adapted.abyssOrgans.length <= 2);
});

test('默认难度切换为 hazard，保留旧存档与基础世界兼容', t => {
  assert.equal(DIFFICULTIES.standard.label, '轻松漫游');
  assert.equal(DIFFICULTIES.hazard.label, '险境突变（默认）');
  assert.equal(DIFFICULTIES.cataclysm.label, '灰林灾变');
  assert.equal(DIFFICULTIES.abyss.label, '深渊绝境');
  assert.equal(DIFFICULTIES.standard.affixBonusChance, .28);
  assert.equal(DIFFICULTIES.hazard.affixBonusChance, .48);

  const { profile: fresh } = tempProfile(t);
  assert.equal(fresh.state.difficulty, 'hazard');

  const { profile: legacy } = tempProfile(t, { version: 1, tier: 2, researchPoints: 50, salvage: 10, difficulty: 'standard' });
  assert.equal(legacy.state.difficulty, 'standard');

  const w = makeWorld(1111);
  assert.equal(w.combatTuning, undefined);
});

test('叛逃者与首领混合抽取秘典法术，秘典精英受限施法', t => {
  registerNemesisSystem();
  t.after(() => unregisterNemesisSystem());
  const w = arena();
  const playerSkill = {
    id: 'hero-bolt', name: '试炼火球', description: '火球', tier: 2, manaCost: 20, cooldown: 5, duration: 1.5, element: 'fire', previewRadius: 2,
    source: `function step(view,event,memory){if(event.type!=='cast')return {ops:[],memory};return {ops:[{type:'projectile',tag:'hb',vx:view.aim.x*8,vy:view.aim.y*8,radius:.25,damage:14,life:2,element:'fire'}],memory};}`,
  };
  const def = { id: 'def-1', kind: 'defector', name: '叛逃者', elite: true, hp: 180, maxHp: 180, x: 18, y: 10, z: 0 };
  const boss = { id: 'boss-1', kind: 'defector', boss: true, bossProfile: 'eclipse-overlord', name: '星蚀深渊统领', elite: true, hp: 260, maxHp: 260, x: 20, y: 10, z: 0 };
  equipDefector(w, def, [playerSkill]);
  equipDefector(w, boss, [playerSkill]);
  assert.equal(def.sampledSpells.length, 2);
  assert.equal(def.sampledSpells[0].id, playerSkill.id);
  assert.ok(def.sampledSpells[1].codex);
  assert.equal(boss.sampledSpells.length, 3);
  assert.equal(boss.sampledSpells[0].id, playerSkill.id);
  assert.ok(boss.sampledSpells.slice(1).every(s => s.codex));
  assert.equal(sampleNemesisSpells([], { seed: 7, count: 2, includeCodex: true }).length, 2);
  assert.equal(CODEX_ELITE_CAST.damageScale, .32);
  assert.equal(CODEX_ELITE_CAST.heroDamageCapPerCast, 14);
  assert.equal(CODEX_ELITE_CAST.windup, .9);
  assert.ok(CODEX_ELITE_CAST.cooldown >= 5.5);
});

test('五轴遭遇导演：五阵型、九物种、四场防重复牌底、地形站位与令牌上限', () => {
  assert.equal(SQUAD_ROLE_IDS.length, 5);
  assert.equal(DIRECTOR_SPECIES.length, 9);
  assert.deepEqual([...new Set([...Object.keys(ARCHETYPES), ...Object.keys(SPECIES_CATALOG)])].sort(), [...DIRECTOR_SPECIES].sort());

  const deck = createEncounterDeck();
  const seenRoles = new Set(), seenElements = new Set(), seenSpecies = new Set();
  const roleSeq = [], elSeq = [];
  for (let i = 0; i < 60; i++) {
    const enc = composeEncounter({ seed: 'director-test', key: 'k' + i, level: 5, deck });
    seenRoles.add(enc.roleId);
    seenElements.add(enc.elements[0]);
    roleSeq.push(enc.roleId);
    elSeq.push(enc.elements[0]);
    for (const m of enc.members) seenSpecies.add(m.archetype);
    if (i > 0) assert.notEqual(elSeq[i], elSeq[i - 1], 'main element must not repeat consecutively');
    if (i >= 4) assert.ok(!elSeq.slice(i - 4, i).includes(elSeq[i]), `element repeated inside 4-encounter window at ${i}`);
    if (i >= 3) assert.ok(!roleSeq.slice(i - 3, i).includes(roleSeq[i]), `role repeated inside 3-encounter window at ${i}`);
    PURE_JSON(enc);
  }
  assert.equal(seenRoles.size, 5);
  assert.equal(seenElements.size, 7);
  assert.equal(seenSpecies.size, 9);

  // 地形感知站位：狙击/施法去 z>=2 高台，盾卫去棱镜旁。
  const members = [
    { slot: 'tank' },
    { slot: 'sniper' },
    { slot: 'stalker' },
  ];
  const pts = [
    { x: 4, y: 4, z: 0 },
    { x: 10, y: 10, z: 4 },
    { x: 18, y: 10, z: 0 },
  ];
  const props = [{ kind: 'refract-prism', x: 5, y: 4, z: 0 }];
  const placed = placeSquad(members, pts, props);
  assert.deepEqual(placed[0], pts[0]);
  assert.deepEqual(placed[1], pts[1]);
  assert.deepEqual(placed[2], pts[2]);

  // 攻击令牌上限与 0.8s 错峰 + QuickJS <= 2 活跃上限。
  const w = arena();
  w.enemies = ['a', 'b', 'c'].map(id => ({ id, hp: 50, maxHp: 50 }));
  assert.equal(requestAttackToken(w, w.enemies[0], 2.5), true);
  assert.equal(requestAttackToken(w, w.enemies[1], 2.5), false, 'must enforce 0.8s stagger');
  w.time += HEAVY_TOKEN_STAGGER;
  assert.equal(requestAttackToken(w, w.enemies[1], 2.5), true);
  w.time += HEAVY_TOKEN_STAGGER;
  assert.equal(requestAttackToken(w, w.enemies[2], 2.5), false, 'must enforce <= 2 concurrent tokens');
  assert.equal(heavyWindupCount(w), HEAVY_TOKEN_LIMIT);
  releaseAttackToken(w, w.enemies[0]);
  assert.equal(requestAttackToken(w, w.enemies[2], 2.5), true);

  assert.equal(canStartEnemyProgram(w), true);
  w.active = [
    { id: 'p1', caster: { kind: 'nemesis' }, until: w.time + 5, finished: false },
    { id: 'p2', caster: { kind: 'nemesis' }, until: w.time + 5, finished: false },
  ];
  assert.equal(activeEnemyPrograms(w), ENEMY_PROGRAM_CAP);
  assert.equal(canStartEnemyProgram(w), false);

  // 原生魔法携带中文 label/desc 与 0.65s 预警。
  const prim = synthesizeEnemyPrimitive({ seed: 9, entityId: 'mid-1', element: 'fire', telegraph: NATIVE_TELEGRAPH_DELAY });
  assert.ok(prim.label && prim.desc);
  assert.equal(prim.telegraph, .65);
  PURE_JSON(prim);
});

test('全模式接入：深渊第1层+阵型与侦察提示、Raid 9房、遗迹、野外巡逻、悬赏与赌局', t => {
  // 深渊第 1 层起生效且可复现。
  const a1 = abyssAssembly('enc-seed', 1, 'courtyard');
  const a1Again = abyssAssembly('enc-seed', 1, 'courtyard');
  assert.deepEqual(a1, a1Again);
  assert.ok(a1.formationId && ABYSS_ELITE_FORMATIONS.some(f => f.id === a1.formationId));
  assert.ok(a1.coverVariant && a1.coverVariant !== 'none');
  const room1 = composeAbyssRoom({ floor: 1, assembly: a1, nextOptions: [] }, 0);
  assert.ok(room1.anchors.some(a => a.team === 'enemy' && a.squadRoleLabel));
  const mission = createAbyssMission('enc-seed', 'hazard');
  for (const opt of mission.rooms[0].nextOptions) {
    assert.ok(typeof opt.scoutHint === 'string' && opt.scoutHint.length >= 4);
  }
  assert.match(abyssScoutHint({ boss: true, bossName: '星蚀深渊统领' }), /首领/);

  // Raid 9 间战斗房。
  const combatTemplates = RAID_ROOM_TEMPLATES.filter(tpl => raidRoomRole(tpl.id, 0));
  assert.equal(combatTemplates.length, 9);
  for (const [i, tpl] of combatTemplates.entries()) {
    const built = buildRoomFromTemplate({ ...tpl, templateId: tpl.id, variantId: i, roomIndex: i, layoutId: `raid-${i}`, rewardPreview: [] }, i);
    assert.ok(built.anchors.some(a => a.team === 'enemy' && a.squadRoleLabel), tpl.id);
  }

  // Ruin DAG V4 与远方群系遗迹。
  const farRuin = generateFarBiomeRuin('ruin-far-1', 'enc-seed', {}, { biome: 'amethyst', version: GENERATOR_VERSION_V4 });
  assert.ok(farRuin.anchors.some(a => ['rusher', 'ranger', 'elite'].includes(a.kind) && a.squadRoleLabel));
  const procRuin = generateProceduralRuin('ruin-skybridge', 'enc-seed', {}, { biome: 'autumn', version: GENERATOR_VERSION_V4 });
  assert.ok(procRuin.anchors.some(a => ['rusher', 'ranger', 'elite'].includes(a.kind) && a.squadRoleLabel));

  // 野外巡逻槽位 4/11/18。
  let patrolFound = 0;
  const seenPatrolSlots = new Set();
  for (let cy = -6; cy <= 6; cy++) for (let cx = -6; cx <= 6; cx++) {
    const chunk = generateChunk('enc-wild', cx, cy, GENERATOR_VERSION_V4, { worldKind: 'persistent' });
    for (const e of chunk.entities) {
      if (e.squadRoleLabel && e.ownerChunk && !e.id.includes('/poi/')) {
        patrolFound++;
        const m = String(e.id).match(/\/(\d+)$/);
        if (m) seenPatrolSlots.add(Number(m[1]));
      }
    }
  }
  assert.ok(patrolFound > 0);
  for (const slot of [4, 11, 18]) assert.ok(seenPatrolSlots.has(slot), `missing wild patrol slot ${slot}`);

  // 野外据点守卫修饰。
  const siteW = arena();
  siteW.enemies = [{ id: 'sg-1', team: 'enemy', kind: 'rusher', archetype: 'shieldbearer', hp: 76, maxHp: 76, x: 10, y: 10, z: 0 }];
  decorateFieldSiteGuards(siteW, { id: 'site-1', poiKind: 'puzzle-stash', x: 10, y: 10 });
  assert.ok(siteW.enemies[0].squadRoleLabel);

  // Hold wave。
  const holdW = arena();
  holdW.space.structures = [{ id: 'room', bounds: [0, 0, 24, 24], surfaces: [{ id: 'floor', rect: [0, 0, 24, 24], z: 0, walkable: true }], walls: [], links: [] }];
  checkBeaconGate(holdW, { id: 'device-core', kind: 'beacon', x: 12, y: 12, z: 0, surfaceId: 'floor', encounter: { kind: 'hold', state: 'pending' } });
  assert.ok(holdW.enemies.some(e => e.squadRoleLabel));

  // Rogue event: codex-gambit。
  assert.ok(ROGUE_EVENT_KINDS.includes('codex-gambit'));
  assert.equal(ROGUE_EVENTS['codex-gambit'].title, '秘典破阵赌局');
  const { profile } = tempProfile(t);
  const gmW = arena();
  gmW.mission = { runId: 'r1', abyss: true, seed: 'gm', floor: 3, rooms: [{ layoutId: 'f3', rest: true }], resolvedEvents: [] };
  gmW.space.structures = [{ id: 'f3', spawn: { x: 12, y: 18, z: 0, surfaceId: 'floor' }, bounds: [0, 0, 24, 24],
    surfaces: [{ id: 'floor', rect: [0, 0, 24, 24], z: 0, walkable: true }], walls: [], links: [], terrainHoles: [], anchors: [] }];
  gmW.mission.pendingEvent = { id: 'rogue:f3:codex-gambit', kind: 'codex-gambit', roomKey: 'f3', ...structuredClone(ROGUE_EVENTS['codex-gambit']) };
  const game = { runtime: gmW, profile, epoch: 0, message: '', save() {} };
  resolveRogueEventChoice(game, 'gambit-accept', { structure: gmW.space.structures[0] });
  assert.equal(gmW.enemies.length, 2);
  assert.ok(gmW.enemies.every(e => e.codexGambit && e.codexSpellId));
  for (const e of gmW.enemies) e.hp = 0;
  assert.equal(settleBountyTrial(gmW, gmW.mission.rooms[0], { profile }), true);
  assert.ok(gmW.capturedSpellOffer?.spell?.source);
  assert.equal(gmW.capturedSpellOffer.spell.captured, true);
  PURE_JSON(gmW.capturedSpellOffer);
  assert.equal(ensurePendingEvent(gmW.mission, gmW.mission.rooms[0]), null);
});

test('三类触发伏击与 ambushDecoy 标记，含禁忌猎杀组', t => {
  registerMonsterAffixesSystem();
  t.after(() => unregisterMonsterAffixesSystem());
  const w = arena();
  const decoy = placeAmbushDecoy(w, { kind: 'four-element-coven', decoy: 'tome' });
  assert.ok(decoy && decoy.ambushDecoy === true);
  const res = triggerAmbush(w, 'four-element-coven', { center: decoy, decoy, tune: tuneMonster });
  assert.ok(res.spawned.length >= 2);
  assert.equal(decoy.ambushDecoy, false);
  assert.equal(w.lastAmbushBanner.title, '四象法师团奇袭');
  PURE_JSON(w.lastAmbushBanner);

  const res2 = triggerAmbush(w, 'startle-pod', { tune: tuneMonster });
  assert.ok(res2.spawned.length >= 2);
  assert.equal(w.lastAmbushBanner.title, '惊蛰伪装囊');

  // 禁忌增益触发禁忌猎杀组。
  w.player.buffs = { empower: { kind: 'empower', label: '增伤', amount: .5, until: w.time + 20, forbidden: true } };
  stepEncounterDirector(w, .05, { tune: tuneMonster });
  assert.equal(w.lastAmbushBanner.title, '禁忌猎杀组');
  assert.deepEqual(AMBUSH_KIND_IDS, ['four-element-coven', 'startle-pod', 'forbidden-hunters']);
});

test('三项 V5.8 新词缀：噬魔虹吸、共命法链、窃法回响', t => {
  registerMonsterAffixesSystem();
  t.after(() => unregisterMonsterAffixesSystem());
  assert.deepEqual(V58_AFFIX_IDS, ['mana-leech', 'vengeance-link', 'spell-thief']);
  for (const id of V58_AFFIX_IDS) assert.ok(Object.hasOwn(AFFIX_CATALOG, id));

  // mana-leech
  const w1 = arena();
  const leech = { id: 'ml', kind: 'rusher', name: '虹吸怪', team: 'enemy', x: 12, y: 10, z: 0, hp: 30, maxHp: 30, spellAffixes: ['mana-leech'] };
  w1.enemies.push(leech);
  const manaBefore = w1.player.mana;
  stepWorld(w1, {}, .05);
  assert.ok(w1.player.mana < manaBefore, 'mana-leech should drain mana');
  damage(w1, leech, 99, { team: 'hero', element: 'fire' });
  assert.equal(directorState(w1).orbs.length, 1);
  w1.player.x = leech.x; w1.player.y = leech.y;
  stepWorld(w1, {}, .05);
  assert.equal(directorState(w1).orbs.length, 0);
  assert.ok(w1.player.buffs?.rapid?.until > w1.time);

  // vengeance-link: single target shares, AOE resonates
  const w2 = arena();
  const l1 = { id: 'vl1', kind: 'rusher', name: '链甲一', team: 'enemy', x: 12, y: 10, z: 0, hp: 100, maxHp: 100, spellAffixes: ['vengeance-link'] };
  const l2 = { id: 'vl2', kind: 'rusher', name: '链甲二', team: 'enemy', x: 15, y: 10, z: 0, hp: 100, maxHp: 100, spellAffixes: ['vengeance-link'] };
  w2.enemies.push(l1, l2);
  damage(w2, l1, 20, { team: 'hero', element: 'fire' });
  assert.ok(l2.hp < 100, 'single-target damage should share to linked ally');
  const l1AfterSingle = l1.hp, l2AfterSingle = l2.hp;
  damage(w2, l1, 20, { team: 'hero', element: 'fire', kind: 'burst', aoe: true });
  assert.ok(l1AfterSingle - l1.hp > 20, 'AOE should deal bonus resonance damage to primary');
  assert.ok(l2AfterSingle - l2.hp > 0, 'AOE should deal resonance damage to linked ally');

  // spell-thief: absorbs hitting element and telegraphs weak echo 3s later
  const w3 = arena();
  const thief = { id: 'st', kind: 'ranger', name: '窃法者', team: 'enemy', x: 14, y: 10, z: 0, hp: 100, maxHp: 100, spellAffixes: ['spell-thief'] };
  w3.enemies.push(thief);
  damage(w3, thief, 10, { team: 'hero', element: 'ice' });
  assert.equal(thief.stolenEcho.element, 'ice');
  const hpBefore = w3.player.hp;
  let sawTelegraph = false;
  for (let i = 0; i < 70; i++) {
    stepWorld(w3, {}, .05);
    if (w3.effects.some(fx => fx.kind === 'telegraph' && fx.label === '窃法回响')) sawTelegraph = true;
  }
  assert.equal(sawTelegraph, true);
  assert.ok(w3.player.hp < hpBefore);
});

test('图鉴位图小于 120 字节、首次发现 +3 RP、重击复盘提示与百场无头预算', t => {
  const { profile } = tempProfile(t);
  const startRp = profile.state.researchPoints;
  assert.equal(profile.recordBestiaryDiscovery('species', 'shieldbearer').first, true);
  assert.equal(profile.state.researchPoints, startRp + 3);
  assert.equal(profile.recordBestiaryDiscovery('species', 'shieldbearer').first, false);
  for (const id of [...Object.keys(MONSTER_CATALOG), ...Object.keys(BOSS_CATALOG), 'defector']) {
    profile.recordBestiaryDiscovery('species', id);
  }
  for (const id of AMBUSH_KIND_IDS) profile.recordBestiaryDiscovery('ambush', id);
  for (const id of V58_AFFIX_IDS) profile.recordBestiaryDiscovery('affix', id);
  for (const id of SQUAD_ROLE_IDS) profile.recordBestiaryDiscovery('role', id);
  for (const spell of CODEX_ENEMY_SPELLS) profile.recordBestiaryDiscovery('codex', spell.id);
  const bytes = Buffer.byteLength(JSON.stringify(profile.state.bestiary), 'utf8');
  assert.ok(bytes < 120, `bestiary too large: ${bytes}B`);
  PURE_JSON(profile.state.bestiary);

  registerNemesisSystem();
  t.after(() => unregisterNemesisSystem());
  const w = arena();
  w.enemies.push({ id: 'ce', kind: 'ranger', name: '灰林织法者', team: 'enemy', x: 14, y: 10, z: 0, hp: 50, maxHp: 50, codexElite: true, codexSpellId: CODEX_ENEMY_SPELLS[0].id });
  noteHeavyHit(w, 16, { casterEntityId: 'ce', element: 'fire' });
  assert.equal(w.lastHeavyHitTip.attackerName, '灰林织法者');
  PURE_JSON(w.lastHeavyHitTip);

  const offer = maybeOfferCapturedSpell(w, w.enemies[0], { force: true });
  assert.ok(offer?.spell?.source);
  PURE_JSON(offer);
  flushNemesisCodex(w, profile);

  // 100-encounter headless balance & 30Hz step budget.
  const deck = createEncounterDeck();
  const times = [];
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    const enc = composeEncounter({ seed: 'bench', key: 'e' + i, level: 1 + (i % 12), deck });
    assert.ok(enc.members.length >= 2 && enc.members.length <= 4);
    assert.ok(enc.elements.length >= 1 && enc.elements.length <= 2);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * .95)];
  assert.ok(p95 < 10, `encounter compose P95 too slow: ${p95.toFixed(2)}ms`);

  // 30Hz step budget smoke with live enemy squad + affixes.
  registerMonsterAffixesSystem();
  t.after(() => unregisterMonsterAffixesSystem());
  const bw = arena();
  const enc = composeEncounter({ seed: 'step-bench', key: 's1', level: 4, roleId: 'mage-coven' });
  for (const [i, m] of enc.members.entries()) {
    bw.enemies.push({ id: 'b-' + i, kind: m.kind, archetype: m.archetype, name: m.name, team: 'enemy',
      x: 15 + i * 2, y: 10 + (i % 2) * 2, z: 0, hp: m.hp, maxHp: m.hp, elite: m.elite,
      codexElite: m.codexElite, codexSpellId: m.codexSpellId, spellAffixes: [V58_AFFIX_IDS[i % V58_AFFIX_IDS.length]] });
  }
  const stepMs = [];
  for (let i = 0; i < 90; i++) {
    const t0 = performance.now();
    stepWorld(bw, {}, 1 / 30);
    stepMs.push(performance.now() - t0);
  }
  stepMs.sort((a, b) => a - b);
  assert.ok(stepMs[Math.floor(stepMs.length * .95)] < 25, `step P95 exceeded 25ms: ${stepMs[Math.floor(stepMs.length * .95)].toFixed(2)}ms`);
});
