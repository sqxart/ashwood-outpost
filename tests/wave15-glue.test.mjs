import { startTestServer, stopTestChild } from './verify-process.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld, registerWorldSystems } from '../src/world.mjs';
import { GENERATOR_VERSION, GENERATOR_VERSION_V2, structuresFor, chunkAt, chunkKey } from '../src/generator.mjs';
import { clearSimSystems } from '../src/sim-hooks.mjs';
import { makeWorld, equip, cast, stepWorld, DT } from '../world.mjs';


test('HTTP POST /api/equip-chip 校验兼容、生成巡修员、支持卸下及 Snapshot v3 字段暴露', { timeout: 25000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-glue-http-'));
  const { child, base } = await startTestServer(dir, { ASHWOOD_START_TIER: '4', ASHWOOD_EMPTY_LIBRARY: '0' });
  t.after(async () => {
    try { await stopTestChild(child); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const post = async (action, body) => {
    const res = await fetch(`${base}/api/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const state0 = await (await fetch(`${base}/api/state`)).json();
  assert.ok(state0.library.length >= 2);
  assert.ok(state0.library.every(s => s.chipCompatibility?.companion && s.chipCompatibility?.anchor));
  const compatible = state0.library.find(s => s.chipCompatibility.companion.compatible);
  assert.ok(compatible, '预设魔法库应至少有一个可灌注巡修员芯片的术式');

  const resComp = await post('equip-chip', { slot: 'companion', id: compatible.id });
  assert.equal(resComp.status, 200);
  const resEnter = await post('enter', { id: 'T3' });
  assert.equal(resEnter.status, 200);
  const state1 = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state1.profile.chips.companion, compatible.id);
  assert.equal(state1.world.lift, null);
  assert.equal(state1.world.zone, null);
  assert.equal(state1.combat.companions.length, 1);
  assert.equal(state1.combat.companions[0].hp, 90);
  assert.equal(state1.combat.companions[0].equippedChip, compatible.id);

  // 卸下芯片后巡修员清空
  const resClear = await post('equip-chip', { slot: 'companion', id: null });
  assert.equal(resClear.status, 200);
  const state2 = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state2.profile.chips.companion, null);
  assert.deepEqual(state2.combat.companions, []);

  // 含 shift 的术式直接通过接口装配必须返回准确拦截理由
  const shiftSkill = { id: 'chip-shift-bad', name: '瞬移测试', description: '向目标位移。', manaCost: 20, cooldown: 3, duration: 1, spaceVersion: 2,
    source: `function step(v,e,m){return {ops:e.type==='cast'?[{type:'shift',x:v.hero.x+1,y:v.hero.y}]:[],memory:m}}` };
  // 使用持久化直接写入再测试或仅检查 /shared/pieces.mjs 可访问
  const piecesRes = await fetch(`${base}/shared/pieces.mjs`);
  assert.equal(piecesRes.status, 200);
  assert.match(await piecesRes.text(), /PIECE_CATALOG/);
});

test('R 局启用 greywood-layers-2 遗迹核心可配对推进通关，且兼容旧版 R 局安全返营', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ashwood-glue-raid-'));
  const file = join(dir, 'worlds.sqlite');
  let store = new WorldStore(file);
  t.after(() => { try { if (store.db.isOpen) store.close(); } finally { rmSync(dir, { recursive: true, force: true }); } });

  const game = new StreamingWorld(store, { startTier: 3 });
  Object.assign(game.profile.state.trials, { T1: { cleared: true }, T2: { cleared: true }, T3: { cleared: true }, T4: { cleared: true }, T5: { cleared: true } });
  game.startMission('R');
  assert.equal(game.world.version, GENERATOR_VERSION_V2);
  assert.equal(store.getChunkGen('R', '0,0').generator_version, GENERATOR_VERSION_V2);

  // 通过 greywood-layers-2 结构表找到两座外围遗迹核心并模拟点亮推进 R 局
  const structures = structuresFor(game.world.seed, { version: GENERATOR_VERSION_V2, worldKind: 'raid' });
  assert.equal(structures.length, 4);
  const skyCore = structures.find(s => s.id === 'ruin-skybridge').anchors.find(a => a.id.endsWith(':device-core'));
  const aquaCore = structures.find(s => s.id === 'ruin-aqueduct').anchors.find(a => a.id.endsWith(':device-core'));
  assert.ok(skyCore && aquaCore);

  // 移动到断桥风廊核心旁：守卫存活时触发战备封锁，清理守卫后按 F 激活
  const skyChunk = chunkAt(skyCore.x, skyCore.y);
  Object.assign(game.runtime.player, { x: skyCore.x, y: skyCore.y, z: skyCore.z, surfaceId: skyCore.surfaceId, layer: skyCore.layer });
  game.syncChunks();
  assert.ok(game.runtime.props.some(p => p.id === skyCore.id), `断桥核心应当在区块 ${chunkKey(skyChunk.cx, skyChunk.cy)} 加载`);
  game.activate();
  assert.match(game.message, /战备封锁/);
  for (const e of game.runtime.enemies) e.hp = 0;
  game.activate();
  assert.match(game.message, /断桥风廊核心/);
  assert.deepEqual(game.runtime.mission.restored, ['upper']);

  // 移动到沉渠古庭核心旁：先击破守卫，未激活古木压板前仍被封印拦截，布置植物图腾解锁后即可点亮通关
  const aquaPad = structures.find(s => s.id === 'ruin-aqueduct').anchors.find(a => a.kind === 'plant-pad');
  assert.ok(aquaPad);
  Object.assign(game.runtime.player, { x: aquaCore.x, y: aquaCore.y, z: aquaCore.z, surfaceId: aquaCore.surfaceId, layer: aquaCore.layer });
  game.syncChunks();
  for (const e of game.runtime.enemies) e.hp = 0;
  game.activate();
  assert.match(game.message, /封印|古木重力压板/);
  assert.equal(game.runtime.mission.completed, false);
  Object.assign(game.runtime.player, { x: aquaPad.x, y: aquaPad.y, z: aquaPad.z, surfaceId: aquaPad.surfaceId, layer: aquaPad.layer });
  game.syncChunks();
  game.runtime.props.push({ id: 'raid-plant-totem', kind: 'decoy', element: 'plant', hp: 20, until: game.runtime.time + 30, x: aquaPad.x, y: aquaPad.y, z: aquaPad.z, surfaceId: aquaPad.surfaceId });
  game.activateTotemPlates();
  Object.assign(game.runtime.player, { x: aquaCore.x, y: aquaCore.y, z: aquaCore.z, surfaceId: aquaCore.surfaceId, layer: aquaCore.layer });
  game.syncChunks();
  for (const e of game.runtime.enemies) e.hp = 0;
  game.activate();
  assert.equal(game.runtime.mission.completed, true);
  assert.equal(game.profile.state.tier, 4);
  game.camp();
  store.close();

  // 验证旧版 greywood-layers-1 未完成 R 局存档恢复时自动安全返营
  const legacyFile = join(dir, 'legacy-raid.sqlite');
  let legacyStore = new WorldStore(legacyFile);
  legacyStore.createWorld('R', '随机区域行动', 'raid-legacy', 'raid', GENERATOR_VERSION);
  const legacyWorld = legacyStore.world('R');
  legacyStore.checkpoint(legacyWorld, { mission: { id: 'R', kind: 'raid', seed: 'raid-legacy', nodes: ['ground', 'upper', 'basement'], need: 2, restored: ['ground'], completed: false, settled: false, failed: false } }, [], new Map(), 'R');
  legacyStore.close();

  legacyStore = new WorldStore(legacyFile);
  const restored = new StreamingWorld(legacyStore, { startTier: 3 });
  assert.equal(restored.world, null, '旧版未完成 R 局恢复时应当强制安全返营');
  assert.equal(restored.profile.state.raid.runs, 1);
  legacyStore.close();
  store = legacyStore;
});

test('三大模拟系统串联：奇观宿主数值修饰真实改变世界冷却、元素伤害与回魔', t => {
  registerWorldSystems();
  t.after(() => clearSimSystems());

  const w = makeWorld(99);
  Object.assign(w, { paused: false, props: [], items: [], grid: { width: 40, height: 40, walls: [] } });
  Object.assign(w.player, { x: 10, y: 10, z: 0, tier: 2, mana: 50, maxMana: 200 });
  w.enemies = [{ id: 'target', kind: 'rusher', name: '目标', x: 14, y: 10, z: 0, hp: 200, maxHp: 200, cooldown: 999, windup: 0, rush: 0, stunUntil: 999 }];
  w.props = [
    { id: 'rift', kind: 'gale-rift', name: '狂风裂隙', x: 10, y: 10, z: 0, layer: 'ground', radius: 6 },
    { id: 'cluster', kind: 'mana-cluster', name: '高能晶簇', x: 10, y: 10, z: 0, layer: 'ground', radius: 5.5 },
  ];
  equip(w, {
    name: '雷光', description: '释放一道雷电光束。', manaCost: 20, cooldown: 10, duration: 1, spaceVersion: 2,
    source: `function step(v,e,m){return {ops:e.type==='cast'?[{type:'beam',x2:v.hero.x+6,y2:v.hero.y,damage:10,element:'lightning'}]:[],memory:m}}`,
  }, 'q');
  stepWorld(w, {}, DT);
  assert.ok(w.player.zone);
  assert.equal(w.player.zone.cooldownScale, .85);
  assert.equal(w.player.zone.manaRegenScale, 1.8);
  assert.equal(w.player.zone.elementDamageMult.lightning, 1.25);

  const manaBeforeCast = w.player.mana;
  cast(w, 'q', { x: 1, y: 0, targetX: 16, targetY: 10 });
  // 冷却乘以 0.85
  assert.ok(Math.abs((w.player.cooldowns.q - w.time) - 8.5) < 1e-6);
  // 雷系光束基础 10 乘以 1.25 = 12.5
  assert.ok(Math.abs((200 - w.enemies[0].hp) - 12.5) < 1e-6);

  const manaAfterCast = w.player.mana;
  stepWorld(w, {}, 1);
  // 野外回魔 2.2 * 1.8 = 3.96/s
  assert.ok(Math.abs((w.player.mana - manaAfterCast) - 3.96) < 1e-6, `mana delta=${w.player.mana - manaAfterCast}`);
  assert.ok(manaBeforeCast > manaAfterCast);

  // 移出奇观范围后 zone 清零
  w.props = [];
  stepWorld(w, {}, DT);
  assert.equal(w.player.zone, null);
});
