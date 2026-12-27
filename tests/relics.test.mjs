import { startTestServer, stopTestChild } from './verify-process.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Profile } from '../src/profile.mjs';
import { WorldStore } from '../src/store.mjs';
import { MAX_EQUIPPED_RELICS, maxRelicSlots, RELIC_RARITIES, RELIC_SCHOOLS, RELIC_CATALOG, getRelicById, normalizeRelics, rollRelicChoices, mergeRelicModifiers } from '../src/relics.mjs';
import { computeStaticModifiers } from '../src/modifiers.mjs';
import { clearSimSystems, listSimSystems, emitSimStep, emitSimDamage, emitSimHit, emitWorldEnter, emitBeaconLit } from '../src/sim-hooks.mjs';
import { generateProceduralRuin, RICH_PIECE_CATALOG } from '../src/ruin-dag.mjs';
import { validateStructure } from '../src/structures.mjs';
import { validateStructureReachability } from '../src/pieces.mjs';
import { bodyBlocked } from '../src/space.mjs';
import { registerMechanismsSystem, queuePrismRefract } from '../src/mechanisms.mjs';

let encounters;

/** 为每个数据库测试分配系统临时目录，关闭连接后再删除。 */
function profileFixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'ashwood-relics-'));
  const file = join(folder, 'profile.sqlite');
  let store = new WorldStore(file);
  let profile = new Profile(store);
  t.after(() => { store.close(); rmSync(folder, { recursive: true, force: true }); });
  return { get profile() { return profile; }, get store() { return store; },
    /** 关闭并重新读取同一 SQLite 文件，验证落盘状态。 */
    reopen() { store.close(); store = new WorldStore(file); profile = new Profile(store); return profile; } };
}

/** 注册当前测试需要的系统，并在测试结束后恢复空注册表。 */
function systemFixture(t) {
  clearSimSystems();
  t.after(() => { encounters.unregisterEncountersSystem(); clearSimSystems(); assert.deepEqual(listSimSystems(), []); });
  return encounters.registerEncountersSystem();
}

/** 创建一间带明确表面和核心的测试房间。 */
function worldFixture(kind = 'hold') {
  const core = { id: 'ruin-test:device-core', kind: 'beacon', x: 10, y: 10, z: 0, surfaceId: 'ruin-test:floor', layer: 'ground',
    encounter: { kind, progress: 0, duration: kind === 'hold' ? 30 : 0, state: 'pending' } };
  return { seed: 'test-seed', time: 0, player: { x: 10, y: 10, z: 0 }, props: [core], enemies: [],
    space: { structures: [{ id: 'ruin-test', bounds: [0, 0, 20, 20], surfaces: [{ id: core.surfaceId, rect: [0, 0, 20, 20], z: 0, holes: [], walkable: true }],
      walls: [], links: [], terrainHoles: [] }] } };
}

/** 按正常模拟 tick 推进；世界时钟单独维护，遭遇只消费相对步长。 */
function advance(w, duration) {
  const ticks = Math.round(duration * 10);
  for (let i = 0; i < ticks; i++) { w.time += .1; emitSimStep(w, .1); }
}

/** 递归确认状态只含 JSON 类型和有限数值，不让序列化悄悄吞掉非法字段。 */
function assertJson(value) {
  if (typeof value === 'number') assert.ok(Number.isFinite(value));
  else if (value && typeof value === 'object') for (const child of Object.values(value)) assertJson(child);
  else assert.ok(value === null || ['string', 'boolean'].includes(typeof value));
}

test('遭遇模块导入不自注册，显式注册为 encounters / 35，注销恢复为空', async t => {
  clearSimSystems();
  encounters = await import('../src/encounters.mjs');
  t.after(() => { encounters.unregisterEncountersSystem(); clearSimSystems(); });
  assert.deepEqual(listSimSystems(), []);
  assert.equal(encounters.ENCOUNTER_SYSTEM_ID, 'encounters');
  assert.deepEqual(encounters.ENCOUNTER_KINDS, ['hold', 'prism-seal', 'defector']);
  const system = encounters.registerEncountersSystem();
  assert.equal(system.id, 'encounters'); assert.equal(system.priority, 35);
  encounters.registerEncountersSystem(); assert.equal(listSimSystems().length, 1);
  encounters.unregisterEncountersSystem(); assert.deepEqual(listSimSystems(), []);
});

test('36 件目录为深只读中文纯 JSON，获取副本与存档规范化相互独立', t => {
  t.after(clearSimSystems);
  assert.equal(RELIC_CATALOG.length, 36); assert.equal(new Set(RELIC_CATALOG.map(r => r.id)).size, 36);
  assert.equal(Object.keys(RELIC_SCHOOLS).length, 6);
  for (const school of Object.keys(RELIC_SCHOOLS)) assert.equal(RELIC_CATALOG.filter(r => r.school === school).length, 6);
  assert.deepEqual(RELIC_RARITIES, { common: 50, rare: 35, legendary: 15 });
  for (const [rarity, count] of Object.entries({common:12, rare:14, legendary:10}))
    assert.equal(RELIC_CATALOG.filter(r => r.rarity === rarity).length, count);
  assert.equal(MAX_EQUIPPED_RELICS, 3); assert.ok(Object.isFrozen(RELIC_CATALOG));
  for (const relic of RELIC_CATALOG) {
    assertJson(relic);
    if (relic.rarity === "legendary") assert.ok(relic.special.label && relic.special.summary && Object.isFrozen(relic.special));
    else assert.equal(relic.special, null);
    assert.deepEqual(JSON.parse(JSON.stringify(relic)), relic);
    assert.match(relic.name, /[\u4e00-\u9fff]/); assert.match(relic.description, /[\u4e00-\u9fff]/);
    assert.ok(relic.description.length < 50); assert.ok(['elemental', 'tempo', 'bulwark'].includes(relic.kind));
    assert.ok(Object.isFrozen(relic) && Object.isFrozen(relic.modifiers) && Object.isFrozen(relic.affixes));
    assert.ok(relic.affixes.every(a => typeof a.stat === 'string' && typeof a.label === 'string'));
    const copy = getRelicById(relic.id); copy.modifiers.cooldownScale = 50; copy.affixes[0].label = '修改副本';
    assert.notDeepEqual(copy, relic);
  }
  assert.equal(getRelicById('missing'), null);
  assert.deepEqual(normalizeRelics(null), { owned: [], equipped: [], pendingChoices: [] });
  const raw = { owned: [...RELIC_CATALOG.slice(0, 5), null, { id: 'missing' }],
    equipped: ['missing', ...RELIC_CATALOG.slice(0, 5).flatMap(r => [r.id, r.id])], pendingChoices: [null, {}] };
  const normalized = normalizeRelics(raw);
  assert.equal(normalized.owned.length, 5); assert.deepEqual(normalized.equipped, RELIC_CATALOG.slice(0, 3).map(r => r.id));
  normalized.owned[0].name = '独立副本'; assert.notEqual(raw.owned[0].name, normalized.owned[0].name);
});

test('属性合并与 computeStaticModifiers 一致，强化与圣物不重复计算，输入不变', t => {
  const { profile } = profileFixture(t); t.after(clearSimSystems);
  assert.deepEqual(mergeRelicModifiers(profile.state.relics), computeStaticModifiers(profile));
  profile.change('fixture', '初始化强化与圣物', s => {
    s.upgrades = { maxHp: 2, maxMana: 1, shieldCap: 1, slotCooldown: 2, slotArea: 2 };
    s.relics = { owned: structuredClone(RELIC_CATALOG), equipped: [], pendingChoices: [] };
  });
  const baseline = profile.bonuses();
  // 每件目录都走实际宿主合并路径，覆盖所有元素倍率、加法及倍率字段。
  for (const relic of RELIC_CATALOG) {
    profile.setEquippedRelics([relic.id]);
    const before = structuredClone(profile.state);
    assert.deepEqual(mergeRelicModifiers(profile.state.relics, baseline), computeStaticModifiers(profile));
    assert.deepEqual(profile.bonuses(), baseline); assert.deepEqual(profile.state, before);
  }
  profile.setEquippedRelics(['amber-conduit', 'storm-coil', 'resonance-chime']);
  const base = { ...baseline, elementDamageMult: { lightning: 1.5 } }, before = structuredClone(base);
  const result = mergeRelicModifiers(profile.state.relics, base);
  assert.equal(result.cooldownScale, baseline.cooldownScale * .92 * .94 * .92);
  assert.equal(result.elementDamageMult.lightning, 1.5 * 1.2); assert.deepEqual(base, before);
  profile.setEquippedRelics(['outpost-bastion', 'moss-heart', 'frost-seal']);
  assert.equal(computeStaticModifiers(profile).maxHpBonus, baseline.maxHpBonus + 44);
  assert.equal(computeStaticModifiers(profile).shieldCapBonus, baseline.shieldCapBonus + 28);
});

test('候选按种子无放回，优先排除已拥有与待选，池不足仍确定性补齐', t => {
  t.after(clearSimSystems);
  const args = { runId: 'run', node: 'node', seed: 'seed' };
  const first = rollRelicChoices(args);
  assert.equal(first.choiceId, 'run:node'); assert.equal(first.sourceNode, 'node');
  assert.deepEqual(first, rollRelicChoices(args)); assert.equal(new Set(first.options.map(r => r.id)).size, 3);
  const second = rollRelicChoices({ ...args, node: 'next', owned: [first.options[0]], pendingChoices: [first] });
  assert.ok(second.options.every(r => !first.options.some(p => p.id === r.id)));
  const owned = RELIC_CATALOG.slice(0, -1), missing = RELIC_CATALOG.at(-1);
  const fallback = rollRelicChoices({ ...args, owned });
  assert.equal(fallback.options[0].id, missing.id); assert.equal(fallback.options.length, 3);
  assert.equal(new Set(fallback.options.map(r => r.id)).size, 3);
  assert.deepEqual(fallback, rollRelicChoices({ ...args, owned }));
  assert.equal(rollRelicChoices({ ...args, owned: RELIC_CATALOG }).options.length, 3);
  assert.equal(rollRelicChoices({ ...args, count: 1 }).options.length, 1);
  assert.throws(() => rollRelicChoices({ runId: '', node: 'x' }));
  assert.throws(() => rollRelicChoices({ runId: 'r', node: ' ' }));
});

test('节点发放与领取严格幂等，关闭重开 SQLite 保留圣物、待选与完整流水', t => {
  const fixture = profileFixture(t); t.after(clearSimSystems);
  const p = fixture.profile, initialLedger = p.ledger(100).length;
  const choice = p.offerRelicChoice('run-1', 'ruin-skybridge', 'test');
  assert.equal(choice.choiceId, 'run-1:ruin-skybridge');
  assert.equal(p.offerRelicChoice('run-1', 'ruin-skybridge', 'different'), null);
  assert.equal(p.state.relics.pendingChoices.length, 1); assert.equal(p.ledger(100).length, initialLedger + 1);
  assert.throws(() => p.chooseRelic('expired', choice.options[0].id), /圣物抉择已过期或不存在/);
  assert.throws(() => p.chooseRelic(choice.choiceId, 'missing'), /所选圣物不在候选列表内/);
  const picked = p.chooseRelic(choice.choiceId, choice.options[0].id);
  assert.equal(picked.sourceChoiceId, choice.choiceId); assert.ok(Number.isFinite(Date.parse(picked.obtainedAt)));
  assert.equal(p.state.relics.pendingChoices.length, 0); assert.deepEqual(p.state.relics.equipped, [picked.id]);
  picked.name = '外部修改'; assert.notEqual(p.state.relics.owned[0].name, picked.name);
  p.offerRelicChoice('run-1', 'next');
  assert.equal(p.offerRelicChoice('run-1', 'ruin-skybridge'), null);
  const state = structuredClone(p.state), ledger = p.ledger(100);
  const reopened = fixture.reopen(); assert.deepEqual(reopened.state, state); assert.deepEqual(reopened.ledger(100), ledger);
  assert.equal(reopened.offerRelicChoice('run-1', 'ruin-skybridge'), null);
  assert.equal(reopened.offerRelicChoice('run-1', 'next'), null);
});

test('装备接口强制拥有与三槽上限，重复候选替换后旧来源仍不能领取', t => {
  const fixture = profileFixture(t), p = fixture.profile; t.after(clearSimSystems);
  p.change('fixture', '初始化收藏', s => { s.relics.owned = structuredClone(RELIC_CATALOG.slice(0, 12)); });
  const ids = RELIC_CATALOG.slice(0, 4).map(r => r.id);
  p.setEquippedRelics([ids[0], ids[0], ids[1], ids[2]]); assert.deepEqual(p.state.relics.equipped, ids.slice(0, 3));
  const before = structuredClone(p.state), ledger = p.ledger(100);
  assert.throws(() => p.equipRelic(ids[3]), /最多同时装备 3 件战术圣物/);
  assert.throws(() => p.setEquippedRelics(ids), /最多同时装备 3 件战术圣物/);
  assert.throws(() => p.setEquippedRelics('bad'), /必须是数组/);
  assert.throws(() => p.setEquippedRelics(['missing']), /尚未拥有/);
  assert.throws(() => p.equipRelic('missing'), /尚未拥有/);
  assert.deepEqual(p.state, before); assert.deepEqual(p.ledger(100), ledger);
  p.equipRelic(ids[0], false); p.equipRelic(ids[3]); assert.equal(p.state.relics.equipped.length, 3);
  p.change('fixture', '集齐圣物', s => { s.relics.owned = structuredClone(RELIC_CATALOG); });
  const a = p.offerRelicChoice('repeat', 'first');
  const chosenId = a.options[0].id;
  p.chooseRelic(a.choiceId, chosenId, { autoEquip: false });
  let b;
  for (let i = 0; i < 100; i++) {
    const candidate = rollRelicChoices({ runId: 'repeat', node: `next-${i}`, owned: RELIC_CATALOG });
    if (candidate.options.some(r => r.id === chosenId)) { b = p.offerRelicChoice('repeat', `next-${i}`); break; }
  }
  assert.ok(b);
  const {researchPoints, salvage} = p.state;
  assert.deepEqual(p.chooseRelic(b.choiceId, chosenId).duplicateCompensation, {rp:8, salvage:14});
  assert.equal(p.state.relics.owned.length, 36);
  assert.equal(p.state.researchPoints, researchPoints + 8); assert.equal(p.state.salvage, salvage + 14);
  assert.equal(p.ledger(1)[0].rp, 8); assert.equal(p.ledger(1)[0].salvage, 14);
  assert.throws(() => p.chooseRelic(b.choiceId, chosenId), /过期/);
  assert.equal(fixture.reopen().offerRelicChoice('repeat', 'first'), null);
});

test('hold 门禁首次生成波次，离开或跨层暂停，满 30 秒后放行且敌兵不超四名', t => {
  systemFixture(t);
  const w = worldFixture(), e = w.props[0];
  assert.match(encounters.checkBeaconGate(w, e), /核心阵列开始充能（0 \/ 30 秒）/);
  assert.equal(e.encounter.state, 'active'); assert.equal(w.enemies.length, 2);
  encounters.checkBeaconGate(w, e); assert.equal(w.enemies.length, 2);
  advance(w, 10); const progress = e.encounter.progress;
  w.player.x = 18; w.time += 10000; advance(w, 10); assert.equal(e.encounter.progress, progress);
  w.player.x = 10; w.player.z = 2; advance(w, 3); assert.equal(e.encounter.progress, progress);
  w.player.z = 0; advance(w, 20.1);
  assert.equal(e.encounter.progress, 30); assert.equal(e.encounter.state, 'cleared');
  assert.equal(encounters.checkBeaconGate(w, e), null); assert.ok(w.enemies.length <= 4);
  assert.ok(w.enemies.every(p => ['rusher', 'ranger'].includes(p.kind) && p.encounterBeaconId === e.id));
  assertJson(w);
});

test('prism-seal 生成两座魔法封印，未全部击破时拦截，全部击破才放行', t => {
  systemFixture(t);
  const w = worldFixture('prism-seal'), e = w.props[0];
  assert.match(encounters.checkBeaconGate(w, e), /周边 2 座符文封印晶柱/);
  const seals = w.props.filter(p => p.sealCrystal);
  assert.equal(seals.length, 2); assert.equal(new Set(seals.map(p => p.id)).size, 2);
  assert.ok(seals.every(p => p.kind === 'crate' && p.ward === 'magic' && p.hp === 28 && p.surfaceId === e.surfaceId));
  seals[0].hp = 0; emitSimStep(w, .1); assert.match(encounters.checkBeaconGate(w, e), /仍有 1 座/);
  seals[1].hp = 0; emitSimStep(w, .1); assert.equal(encounters.checkBeaconGate(w, e), null);
  assertJson(w);
});

test('真实折射命中两次可破盾，开始前及不同房间折射不计数，恢复后保留累计', t => {
  systemFixture(t); registerMechanismsSystem();
  const w = worldFixture('prism-seal'), e = w.props[0];
  const prism = { id: 'room:prism', kind: 'refract-prism', x: 12, y: 12, z: 0, surfaceId: e.surfaceId, layer: 'ground', lastRefractAt: null };
  w.props.push(prism); w.enemies.push({ id: 'target', kind: 'rusher', x: 13, y: 12, z: 0, hp: 100, maxHp: 100 });
  encounters.checkBeaconGate(w, e);
  emitSimHit(w, { source: { kind: 'refract-beam', prismId: prism.id } });
  assert.equal(e.encounter.refractProgress, 0);
  const other = { ...prism, id: 'other:prism', surfaceId: 'other:floor' }; w.props.push(other);
  w.time = 1; emitSimHit(w, { source: { kind: 'refract-beam', prismId: other.id } });
  assert.equal(e.encounter.refractProgress, 0);
  queuePrismRefract(w, prism, prism, { damage: 1 }, { castId: 'cast-1', damage: 1 });
  advance(w, .1); assert.equal(e.encounter.refractProgress, 1);
  const restored = JSON.parse(JSON.stringify(w));
  emitWorldEnter(restored, {});
  queuePrismRefract(restored, restored.props.find(p => p.id === prism.id), prism, { damage: 1 }, { castId: 'cast-2', damage: 1 });
  advance(restored, .1);
  assert.equal(restored.props[0].encounter.state, 'cleared');
  assert.ok(restored.props.filter(p => p.sealCrystal).every(p => p.hp === 0));
});

test('defector 驻守宿敌存活时拦截，击杀或已生成实体被清除后放行', t => {
  systemFixture(t);
  for (const removed of [false, true]) {
    const w = worldFixture('defector'), e = w.props[0];
    assert.match(encounters.checkBeaconGate(w, e), /正在拦截共鸣/);
    assert.equal(w.enemies.length, 1); const enemy = w.enemies[0];
    assert.equal(enemy.kind, 'defector'); assert.equal(enemy.name, '遗址流亡术士'); assert.equal(enemy.hp, 160);
    assert.equal(enemy.cooldownUntil, 1.5); assert.match(encounters.checkBeaconGate(w, e), /仍在场/);
    if (removed) w.enemies = []; else enemy.hp = 0;
    emitSimStep(w, .1); assert.equal(encounters.checkBeaconGate(w, e), null); assertJson(w);
  }
});

test('普通信标放行，旧核心确定性补齐遭遇，休眠恢复不重刷目标或跳过充能', t => {
  systemFixture(t);
  const w = worldFixture(), core = w.props[0]; delete core.encounter;
  assert.equal(encounters.checkBeaconGate(w, null), null);
  assert.equal(encounters.checkBeaconGate(w, { kind: 'crate' }), null);
  assert.equal(encounters.checkBeaconGate(w, { id: 'outpost:device-ground', kind: 'beacon' }), null);
  encounters.checkBeaconGate(w, core);
  const other = worldFixture(); delete other.props[0].encounter; encounters.checkBeaconGate(other, other.props[0]);
  assert.equal(core.encounter.kind, other.props[0].encounter.kind);
  const restored = JSON.parse(JSON.stringify(w)); restored.time += 100000;
  const count = restored.enemies.length + restored.props.length;
  emitWorldEnter(restored, {}); encounters.checkBeaconGate(restored, restored.props[0]);
  assert.equal(restored.enemies.length + restored.props.length, count); assertJson(restored);
});

test('三座遗迹保留 52 件目录，核心遭遇与同面挑战箱经旋转、平移及可达性检查', t => {
  systemFixture(t);
  assert.equal(Object.keys(RICH_PIECE_CATALOG).length, 52);
  const kinds = new Set();
  for (const seed of ['alpha', 'beta', 'gamma']) for (const id of ['ruin-skybridge', 'ruin-aqueduct', 'ruin-observatory']) for (const rotation of [0, 90, 180, 270]) {
    const ruin = generateProceduralRuin(id, seed, { x: 37, y: -54, rotation });
    assert.equal(validateStructure(ruin), true); validateStructureReachability(ruin);
    const core = ruin.anchors.find(a => a.id === `${id}:device-core`);
    const chests = ruin.anchors.filter(a => a.challengeChest); assert.equal(chests.length, 1);
    const chest = chests[0]; assert.equal(chest.id, `${id}:challenge-chest`);
    assertJson(chest);
    assert.equal(chest.kind, 'crate'); assert.equal(chest.ward, 'magic'); assert.equal(chest.chestState, 'sealed');
    assert.equal(chest.hp, 36); assert.equal(chest.maxHp, 36); assert.equal(chest.surfaceId, core.surfaceId);
    assert.equal(chest.z, core.z); assert.ok(Math.abs(Math.hypot(chest.x - core.x, chest.y - core.y) - 2.2) < 1e-5);
    assert.equal(bodyBlocked({ structures: [ruin] }, chest, .65), false);
    assertJson(core.encounter); assert.equal(core.encounter.state, 'pending'); assert.equal(core.encounter.progress, 0);
    assert.equal(core.encounter.duration, core.encounter.kind === 'hold' ? 30 : 0); kinds.add(core.encounter.kind);
    const w = { seed, time: 0, props: ruin.anchors.filter(a => !['rusher', 'ranger', 'defector'].includes(a.kind)),
      enemies: ruin.anchors.filter(a => ['rusher', 'ranger', 'defector'].includes(a.kind)), space: { structures: [ruin] } };
    encounters.checkBeaconGate(w, core);
    for (const entity of [...w.enemies, ...w.props].filter(p => p.encounterBeaconId || p.sealCrystal)) {
      assert.equal(entity.surfaceId, core.surfaceId); assert.equal(bodyBlocked(w.space, entity, .65), false); assertJson(entity);
    }
  }
  assert.deepEqual([...kinds].sort(), ['defector', 'hold', 'prism-seal']);
});

test('挑战箱伤害与步进仅结算一次，节点回调幂等发放，弱引用上下文不进入世界 JSON', t => {
  systemFixture(t); const fixture = profileFixture(t), profile = fixture.profile;
  profile.setDifficulty('standard');
  const w = worldFixture(), core = w.props[0];
  const chest = { id: 'ruin-test:challenge-chest', kind: 'crate', name: '噬法挑战宝箱', challengeChest: true, chestState: 'sealed', hp: 36 };
  w.props.push(chest);
  const ctx = { profile, mission: { runId: 'chest-run', nodes: ['ruin-test'] } };
  emitWorldEnter(w, ctx);
  assert.deepEqual(encounters.triggerChallengeChest(w, chest), { claimed: false });
  const rp = profile.state.researchPoints, salvage = profile.state.salvage;
  chest.hp = 0; emitSimDamage(w, chest, 36, 'spell'); emitSimStep(w, .1); emitSimDamage(w, chest, 1, 'spell');
  assert.equal(chest.chestState, 'claimed'); assert.equal(chest.salvaged, true);
  assert.equal(profile.state.researchPoints, rp + 8); assert.equal(profile.state.salvage, salvage + 12);
  assert.equal(profile.state.relics.pendingChoices.length, 1);
  assert.equal(profile.state.relics.pendingChoices[0].choiceId, 'chest-run:ruin-test:challenge-chest');
  assert.equal(profile.state.relics.pendingChoices[0].options.length, 3);
  emitBeaconLit(w, core, ctx); emitBeaconLit(w, core, ctx);
  assert.equal(profile.state.relics.pendingChoices.length, 2);
  assert.equal(profile.state.relics.pendingChoices[1].choiceId, 'chest-run:ruin-test');
  assert.equal(profile.ledger(100).filter(l => l.kind === 'challenge-chest').length, 1);
  assert.equal(profile.ledger(100).filter(l => l.kind === 'relic-offer').length, 2);
  assertJson(w); assert.ok(!JSON.stringify(w).includes('researchPoints'));
  const restored = JSON.parse(JSON.stringify(w)); emitWorldEnter(restored, ctx); emitSimStep(restored, .1);
  emitBeaconLit(restored, restored.props[0], ctx); assert.equal(profile.state.relics.pendingChoices.length, 2);
  const result = encounters.triggerChallengeChest(w, { ...chest, id: 'other-chest', chestState: 'sealed' }, ctx);
  assert.equal(result.claimed, true); assert.equal(result.rp, 8); assert.equal(result.salvage, 12);
  assert.equal(result.message, '开启「噬法挑战宝箱」：研究点 +8，残骸材料 +12，并发现一件待选战术圣物。');
  assert.equal(result.choice.choiceId, 'chest-run:other-chest');
  const pending = structuredClone(profile.state.relics); assert.deepEqual(fixture.reopen().state.relics, pending);
});

test('任务节点仅匹配本次目标，行动 ID 按任务、世界上下文与默认值依次回退', t => {
  systemFixture(t); const { profile } = profileFixture(t);
  const w = worldFixture(), e = { id: 'outpost:device-upper', kind: 'beacon' };
  emitBeaconLit(w, e, { profile }); assert.equal(profile.state.relics.pendingChoices.length, 0);
  emitBeaconLit(w, e, { profile, mission: { runId: 'mission-run', nodes: ['upper'] } });
  assert.equal(profile.state.relics.pendingChoices[0].choiceId, 'mission-run:upper');
  const other = worldFixture(); other.mission = { runId: 'runtime-run' };
  emitBeaconLit(other, other.props[0], { profile });
  assert.equal(profile.state.relics.pendingChoices[1].choiceId, 'runtime-run:ruin-test');
  const persistent = worldFixture(); emitBeaconLit(persistent, persistent.props[0], { profile, world: { id: 'A' } });
  assert.equal(profile.state.relics.pendingChoices[2].choiceId, 'A:ruin-test');
  const fallback = worldFixture(); emitBeaconLit(fallback, fallback.props[0], { profile });
  assert.equal(profile.state.relics.pendingChoices[3].choiceId, 'world:ruin-test');
});

test('领取第 24 件自动装入第 4 槽，静态加成与传说机制随 SQLite 恢复', t => {
  assert.equal(maxRelicSlots(23), 3); assert.equal(maxRelicSlots(24), 4);
  const owned = RELIC_CATALOG.slice(0, 23), ids = owned.slice(0, 3).map(r => r.id);
  assert.equal(maxRelicSlots([...owned, owned[0]]), 3);
  const f = profileFixture(t), p = f.profile, special = getRelicById('titan-aegis-heart');
  p.change('fixture', '预备第 24 件', s => { s.relics = { owned, equipped: ids, pendingChoices: [
    { choiceId:'里程碑', sourceNode:'宝箱', options:[special] }] }; });
  const before = computeStaticModifiers(p);
  p.chooseRelic('里程碑', special.id);
  const four = [...ids, special.id];
  assert.deepEqual(p.state.relics.equipped, four);
  p.equipRelic(special.id, false); p.equipRelic(special.id); p.setEquippedRelics(four);
  const saved = f.reopen();
  assert.equal(saved.public().maxEquippedRelics, 4); assert.equal(saved.public().relicCatalogCount, 36);
  assert.deepEqual(saved.state.relics.equipped, four); assert.deepEqual(saved.state.relics.owned.at(-1).special, special.special);
  assert.equal(computeStaticModifiers(saved).maxHpBonus, before.maxHpBonus + 32);
  assert.equal(computeStaticModifiers(saved).shieldCapBonus, before.shieldCapBonus + 24);
});

test('稀有度使用分类权重，高难深层提高传说概率且三选一不全金', () => {
  for (const [difficulty, wave] of [['standard', 1], ['abyss', 10]]) {
    const counts = {common:0,rare:0,legendary:0};
    for (let i=0;i<1000;i++) {
      const {options} = rollRelicChoices({difficulty,wave,rng:()=>(i+.5)/1000});
      counts[options[0].rarity]++;
      assert.equal(new Set(options.map(r=>r.id)).size,3);
      assert.ok(options.filter(r=>r.rarity==='legendary').length<=2);
    }
    if (difficulty==='standard') assert.deepEqual(counts,{common:500,rare:350,legendary:150});
    else assert.ok(counts.legendary>150 && counts.rare>350);
  }
  const forbidden=RELIC_CATALOG.slice(0,4).map(r=>r.id);
  const {options}=rollRelicChoices({owned:RELIC_CATALOG,pending:forbidden.slice(0,2),excludeIds:forbidden.slice(2)});
  assert.equal(options.length,3); assert.ok(options.every(r=>!forbidden.includes(r.id)));
});

test('完整收藏通过 HTTP 重铸一次，四槽与补偿流水落盘', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-relic-recast-'));
  const file = join(dir, 'worlds.sqlite');
  const store = new WorldStore(file);
  let choice, initial;
  try {
    const profile = new Profile(store);
    profile.change('fixture', '集齐圣物', s => { s.relics.owned = structuredClone(RELIC_CATALOG); });
    choice = profile.offerRelicChoice('全收集', '宝箱');
    initial = { rp:profile.state.researchPoints, salvage:profile.state.salvage };
  } finally { store.close(); }
  const { child, base } = await startTestServer(dir);
  t.after(async () => { try { await stopTestChild(child); } finally { rmSync(dir,{recursive:true,force:true}); } });
  const post = (action, body) => fetch(base+'/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const claim = {choiceId:choice.choiceId,relicId:choice.options[0].id};
  const result = await post('relic-choose',claim);
  assert.equal(result.status,200);
  assert.deepEqual((await result.json()).duplicateCompensation,{rp:8,salvage:14});
  assert.equal((await post('relic-choose',claim)).status,400);
  const ids = ['titan-aegis-heart','chrono-evade-ring','storm-coil','amber-conduit'];
  assert.equal((await post('relic-set',{ids})).status,200);
  const snap = await (await fetch(base+'/api/state')).json();
  assert.equal(snap.profile.maxEquippedRelics,4); assert.equal(snap.relicCatalog.items.length,36);
  assert.deepEqual(snap.profile.staticModifiers.equippedSpecials,ids.slice(0,2));
  const reopened = new WorldStore(file);
  try {
    const p = new Profile(reopened);
    assert.deepEqual(p.state.relics.equipped,ids);
    assert.equal(p.state.researchPoints,initial.rp+8); assert.equal(p.state.salvage,initial.salvage+14);
    assert.equal(p.ledger(10).filter(row=>row.kind==='relic-claim' && row.rp===8 && row.salvage===14).length,1);
  } finally { reopened.close(); }
});
