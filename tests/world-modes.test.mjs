import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  GENERATOR_VERSION, GENERATOR_VERSION_V2, CHUNK_SIZE,
  seedNumber, hash, noise, structuresFor, generateChunk, terrainAt, terrainVertices,
} from '../src/generator.mjs';
import { fieldCampBlueprint, outpostBlueprint, placeStructure, validateStructure } from '../src/structures.mjs';
import { validateStructureReachability } from '../src/pieces.mjs';
import { moveOnSurfaces } from '../src/space.mjs';
import { WORLD_KINDS, worldKindFor, chunkOptionsForWorld, MISSIONS, hubEntries } from '../src/missions.mjs';

/** 对修改前采集的 JSON 输出计算摘要，固定结构及连续二十五区块的旧契约。 */
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// 摘要在合入 work/replayability（遗迹核心遭遇与挑战宝箱）后采集，固定未指定 worldKind 时与旧生成器等价。
const LEGACY_BASELINES = [
  ['world-modes-legacy', GENERATOR_VERSION, 'fa0ca23c2d4d9ad4f76575c2e62ec6863590d5084ff295081d0945c6d0003d12', '0643b8d8bc70b2812cf2a8b0b7ad9640fc1ea56f73156ec862dff735f11c5965'],
  ['world-modes-legacy', GENERATOR_VERSION_V2, 'bb402edf45c958b36a78ba5a4ccc96edd8ca968890e8996ea8e38dc279a4294d', 'b727c1c401f5001d78e670d9cefa17f0ed47c031577b9fd5fd0364bb8ddd60aa'],
  ['trial-T1', GENERATOR_VERSION, '95494ceae71dd46203ed3a2aabc7395d8e926fafa541e3a33b97b0f3735ed62c', '9430648f56df45508d010f3deff5d95bae069b08d72b91b1475d69e08f164a43'],
  ['trial-T1', GENERATOR_VERSION_V2, 'c9bea860be941ee3fab03f2503e6cb420897a60386e122315b606789070a4b84', '03444b6d235761dfc3cf68c9ac10dceebde11d9dd4f171c10e8487a520045dec'],
  ['trial-T5', GENERATOR_VERSION, '833c20f41b292b5f7677cf9cb4edc7da1de4ba9d9ad086e451c8034fb5340616', '0369d11ea06cb10c2cbe48b225c1f5d0b5a12ffdf93ea920bae0e4f5569cf661'],
  ['trial-T5', GENERATOR_VERSION_V2, 'ab57abb023deb14d03aa410b8b031b2be862d64c3f287261a2332423bb1a5836', '528bb2d3a0d1d498b764a2f06d17e4e15c13aa07690db2f3a0f8610022a4e618'],
];

test('未指定世界模式时，两版本结构、缓存及区块输出与修改前基线一致', () => {
  for (const [seed, version, structureHash, chunkHash] of LEGACY_BASELINES) {
    const structures = structuresFor(seed, { version });
    assert.equal(digest(structures), structureHash, `${seed}/${version} 结构基线`);
    if (version === GENERATOR_VERSION_V2) {
      assert.equal(structuresFor(seed, { version }), structures);
      assert.equal(structuresFor(seed, { version, worldKind: 'persistent' }), structures);
    }
    const chunks = [];
    for (let cy = -2; cy <= 2; cy++) for (let cx = -2; cx <= 2; cx++) {
      chunks.push(generateChunk(seed, cx, cy, version));
    }
    assert.equal(digest(chunks), chunkHash, `${seed}/${version} 区块基线`);
  }
  assert.equal(digest(terrainVertices('world-modes-legacy', 0, 0)), '814e5b1fac060d9a5ac8cfdf469566711bdc37d0ac9f17aa298337d88f6e6e1a');
});

/** 用冻结的 V1 公式独立核对地表类型、道路与安全区语义。 */
function legacyTerrain(seed, x, y) {
  const cx = Math.floor(x / CHUNK_SIZE), cy = Math.floor(y / CHUNK_SIZE);
  const roadX = cx * CHUNK_SIZE + 16 + (hash(seed, cx, 0, 91) - .5) * 4 + Math.sin(y / 30 + seed % 99) * .9;
  const roadY = cy * CHUNK_SIZE + 16 + (hash(seed, 0, cy, 92) - .5) * 4 + Math.sin(x / 30 + seed % 99) * .9;
  const path = Math.min(Math.abs(x - roadX), Math.abs(y - roadY)) < 2.1;
  const richness = noise(seed, x, y, 48, 61);
  const mist = !path && Math.hypot(x - 16, y - 29) >= 8 && !(x >= 5 && x <= 35 && y >= -1 && y <= 27) && noise(seed, x, y, 28, 77) > .68;
  return { height: 0, path, richness, mist, type: path ? 'path' : richness > .62 ? 'shale' : richness < .35 ? 'moss' : 'grass' };
}

test('V1 默认调用冻结十字路与瘴雾公式，保留 phase2b 的采样语义', () => {
  const seed = seedNumber('mist-deterministic');
  let mistCount = 0;
  for (let x = -160; x <= 160; x += 4) for (let y = -160; y <= 160; y += 4) {
    const expected = legacyTerrain(seed, x, y);
    assert.deepEqual(terrainAt(seed, x, y), expected);
    assert.deepEqual(terrainAt(seed, x, y, { version: GENERATOR_VERSION, worldKind: 'raid' }), expected);
    if (expected.mist) mistCount++;
  }
  assert.ok(mistCount > 0);
  for (let x = 5; x <= 35; x += 2) for (let y = -1; y <= 27; y += 2) assert.equal(terrainAt(seed, x, y).mist, false);
  for (let x = 9; x <= 23; x++) for (let y = 22; y <= 36; y++) {
    if (Math.hypot(x - 16, y - 29) < 8) assert.equal(terrainAt(seed, x, y).mist, false);
  }
  for (const options of [null, {}, { version: 'other', worldKind: 'raid' }]) {
    assert.deepEqual(terrainAt(seed, 32.5, -31.5, options), legacyTerrain(seed, 32.5, -31.5));
  }
});

test('试炼两版本仅保留对应主楼，出生区块正常且全部外围区块没有实体', () => {
  for (const version of [GENERATOR_VERSION, GENERATOR_VERSION_V2]) for (const variant of ['T1', 'T2', 'T3', 'T4', 'T5', 'outpost']) {
    const seed = variant === 'outpost' ? 'trial-custom' : `trial-${variant}`;
    const options = { version, worldKind: 'trial' }, structures = structuresFor(seed, options);
    assert.deepEqual(structures, [placeStructure(outpostBlueprint({ variant }))]);
    assert.deepEqual(structures[0].bounds, [5, -1, 35, 27]);
    if (version === GENERATOR_VERSION_V2) {
      assert.equal(structuresFor(seed, options), structures);
      assert.ok(Object.isFrozen(structures[0].surfaces[0].rect));
      assert.throws(() => { structures[0].anchors[0].hp = 0; }, TypeError);
      assert.equal(structuresFor(seed, { version }).length, 4);
    }
    const origin = generateChunk(seed, 0, 0, version, options);
    assert.deepEqual(origin.entities, generateChunk(seed, 0, 0, GENERATOR_VERSION).entities);
    assert.ok(origin.entities.some(e => e.kind === 'beacon'));
    for (const [cx, cy] of [[-1, 0], [1, 0], [0, 1], [-1, -1], [0, -1], [2, 2]]) {
      assert.equal(generateChunk(seed, cx, cy, version, options).entities.length, 0, `${version}/${variant}/${cx},${cy}`);
    }
  }
});

test('野战营地精确尺寸与开放双门保持出生点对齐，只有补给木箱', () => {
  const blueprint = fieldCampBlueprint();
  assert.equal(blueprint.theme, 'outpost');
  assert.equal(fieldCampBlueprint({ theme: 'T4' }).theme, 'T4');
  assert.equal(blueprint.name, '灰林前哨营地');
  assert.deepEqual(blueprint.bounds, [9, 21, 23, 31]);
  assert.deepEqual(blueprint.surfaces, [{ id: 'camp-pad', label: '灰林前哨营地', layer: 'ground', z: 0, rect: [10, 22, 22, 28], holes: [], walkable: true }]);
  assert.deepEqual(blueprint.walls, [
    { id: 'camp-north-w', rect: [9.8, 21.8, 14, 22.2], z1: 0, z2: 1.25, kind: 'ruin' },
    { id: 'camp-north-e', rect: [18, 21.8, 22.2, 22.2], z1: 0, z2: 1.25, kind: 'ruin' },
    { id: 'camp-west', rect: [9.8, 22, 10.2, 26], z1: 0, z2: 1.25, kind: 'ruin' },
    { id: 'camp-east', rect: [21.8, 22, 22.2, 26], z1: 0, z2: 1.25, kind: 'ruin' },
    { id: 'camp-south-w', rect: [10, 27.8, 14, 28.2], z1: 0, z2: 0.65, kind: 'rail' },
    { id: 'camp-south-e', rect: [18, 27.8, 22, 28.2], z1: 0, z2: 0.65, kind: 'rail' },
  ]);
  assert.deepEqual(blueprint.links, [
    { id: 'camp-south-door', kind: 'door', from: 'camp-pad', to: 'terrain', start: { x: 16, y: 27.4, z: 0 }, end: { x: 16, y: 28.6, z: 0 } },
    { id: 'camp-north-door', kind: 'door', from: 'camp-pad', to: 'terrain', start: { x: 16, y: 22.6, z: 0 }, end: { x: 16, y: 21.4, z: 0 } },
  ]);
  assert.deepEqual(blueprint.anchors, [
    { id: 'camp-crate-west', kind: 'crate', name: '前哨补给箱', x: 12.2, y: 24.5, z: 0, surfaceId: 'camp-pad', layer: 'ground', hp: 18, maxHp: 18 },
    { id: 'camp-crate-east', kind: 'crate', name: '前哨补给箱', x: 19.8, y: 24.5, z: 0, surfaceId: 'camp-pad', layer: 'ground', hp: 18, maxHp: 18 },
  ]);
  assert.deepEqual(blueprint.decors.map(d => [d.id, d.kind, d.x, d.y, d.z, d.height]), [
    ['decor-0', 'brazier', 13.8, 27.2, 0, 2.2], ['decor-1', 'brazier', 18.2, 27.2, 0, 2.2],
    ['decor-2', 'lantern', 13.8, 22.4, 0, 2.5], ['decor-3', 'lantern', 18.2, 22.4, 0, 2.5],
    ['decor-4', 'monolith', 16, 24.5, 0, 2.4],
  ]);
  assert.deepEqual(blueprint.mistZones, []);
  assert.deepEqual(blueprint.terrainHoles, []);
  assert.deepEqual(blueprint.spawn, outpostBlueprint().spawn);
  const camp = placeStructure(blueprint, { id: 'field-camp' });
  assert.equal(validateStructure(camp), true);
  assert.equal(validateStructureReachability(camp), true);
  // 从出生点逐帧穿过南门与北门，再原路返回，验证真实墙体没有封住通道。
  const player = { ...camp.spawn }, space = { structures: [camp] };
  for (const dy of [-0.1, 0.1]) {
    for (let i = 0; i < 90; i++) moveOnSurfaces(space, player, 0, dy);
    assert.ok(Math.abs(player.y - (dy < 0 ? 20 : 29)) < 1e-6);
    assert.equal(player.z, 0);
  }
});

/** 判断两个包围盒是否分离，不将仅接触边界视为重叠。 */
function separated(a, b) {
  return a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3];
}

test('V2 行动使用无信标营地与三处外围遗迹，缓存双向隔离且实体不回写母版', () => {
  for (const seed of ['raid-world-modes-1', 'raid-world-modes-2', 'world-modes-cache']) {
    const options = { version: GENERATOR_VERSION_V2, worldKind: 'raid' };
    const legacy = structuresFor(seed, { version: GENERATOR_VERSION_V2 });
    const structures = structuresFor(seed, options);
    assert.equal(structures.length, 4);
    assert.deepEqual(structures[0], placeStructure(fieldCampBlueprint(), { id: 'field-camp' }));
    assert.deepEqual(structures[0].spawn, { x: 16, y: 29, z: 0, surfaceId: 'terrain', layer: 'ground' });
    assert.equal(structures[0].anchors.some(a => a.kind === 'beacon'), false);
    assert.deepEqual(structures.slice(1).map(s => s.id), ['ruin-skybridge', 'ruin-aqueduct', 'ruin-observatory']);
    for (const [i, structure] of structures.entries()) {
      assert.equal(validateStructure(structure), true);
      assert.equal(validateStructureReachability(structure), true);
      for (const other of structures.slice(i + 1)) assert.ok(separated(structure.bounds, other.bounds));
      if (i > 0) {
        assert.ok(structure.anchors.some(a => a.id === `${structure.id}:device-core`));
        assert.ok(separated(structure.bounds, [-32, -32, 64, 64]));
      }
    }
    assert.equal(structuresFor(seed, options), structures);
    assert.notEqual(structuresFor(seed, { ...options, blueprintRev: 2 }), structures);
    assert.equal(structuresFor(seed, { version: GENERATOR_VERSION_V2 }), legacy);
    assert.equal(legacy[0].id, 'outpost');
    assert.equal(structuresFor(seed, { ...options, worldKind: 'trial' }).length, 1);
    assert.equal(structuresFor(seed, options), structures);
    const origin = generateChunk(seed, 0, 0, GENERATOR_VERSION_V2, options);
    origin.entities.find(e => e.kind === 'crate').hp = 0;
    assert.equal(structures[0].anchors[0].hp, 18);
    assert.equal(generateChunk(seed, 0, 0, GENERATOR_VERSION_V2, options).entities.find(e => e.kind === 'crate').hp, 18);
    assert.deepEqual(structuresFor(seed, { version: GENERATOR_VERSION, worldKind: 'raid' }), structuresFor(seed));
  }
  // 先生成行动再调用默认模式，确保缓存不受调用顺序影响。
  structuresFor('raid-first-cache', { version: GENERATOR_VERSION_V2, worldKind: 'raid' });
  assert.equal(structuresFor('raid-first-cache', { version: GENERATOR_VERSION_V2 })[0].id, 'outpost');
});

test('显式模式的树石避让对应道路，行动营地、出生半径与遗迹缓冲区无树石', () => {
  for (const version of [GENERATOR_VERSION, GENERATOR_VERSION_V2]) {
    const seedText = 'raid-vegetation', seed = seedNumber(seedText), options = { version, worldKind: 'raid' };
    const structures = structuresFor(seedText, options);
    let count = 0;
    const coords = [[0, 0], [-1, 0], [0, 1], [1, 0]];
    for (const s of structures) for (let cx = Math.floor(s.bounds[0] / 32); cx <= Math.floor(s.bounds[2] / 32); cx++) {
      for (let cy = Math.floor(s.bounds[1] / 32); cy <= Math.floor(s.bounds[3] / 32); cy++) coords.push([cx, cy]);
    }
    for (const [cx, cy] of coords) for (const e of generateChunk(seedText, cx, cy, version, options).entities) {
      if (e.kind !== 'tree' && e.kind !== 'rock') continue;
      count++;
      assert.equal(terrainAt(seed, e.x, e.y, options).path, false);
      assert.ok(Math.hypot(e.x - 16, e.y - 29) >= 4.5);
      assert.ok(e.x < 8 || e.x > 24 || e.y < 20 || e.y > 32);
      if (version === GENERATOR_VERSION_V2) for (const s of structures) {
        assert.ok(e.x < s.bounds[0] - 1 || e.x > s.bounds[2] + 1 || e.y < s.bounds[1] - 1 || e.y > s.bounds[3] + 1);
      }
    }
    assert.ok(count > 0);
  }
});

/** 按规格中的全局函数求两条中心线，用于检查路宽、弯曲及接缝连续性。 */
function roadCenters(seed, x, y) {
  return {
    y: 32 + Math.sin(x / 42 + hash(seed, 11, 0, 301) * Math.PI * 2) * 14 + (noise(seed, x, 0, 72, 311) - 0.5) * 18,
    x: 16 + Math.sin(y / 42 + hash(seed, 0, 11, 302) * Math.PI * 2) * 14 + (noise(seed, 0, y, 72, 312) - 0.5) * 18,
  };
}

test('V2 古道中心跨区块连续且不按三十二米重复，地形顶点透传版本与模式', () => {
  const seedText = 'curved-ancient-road', seed = seedNumber(seedText), options = { version: GENERATOR_VERSION_V2 };
  let differences = 0, widthChecks = 0;
  for (let x = -96; x <= 96; x += 1.5) for (let y = -96; y <= 96; y += 1.5) {
    const center = roadCenters(seed, x, y), tile = terrainAt(seed, x, y, options);
    assert.equal(tile.path, Math.min(Math.abs(y - center.y), Math.abs(x - center.x)) < 2.15);
    if (tile.path !== terrainAt(seed, x, y).path) differences++;
  }
  assert.ok(differences > 100);
  for (const boundary of [-64, -32, 0, 32, 64]) {
    const a = roadCenters(seed, boundary - 0.5, boundary - 0.5), b = roadCenters(seed, boundary + 0.5, boundary + 0.5);
    assert.ok(Math.abs(a.x - b.x) < 1);
    assert.ok(Math.abs(a.y - b.y) < 1);
    for (const x of [boundary - 0.5, boundary, boundary + 0.5]) {
      const y = roadCenters(seed, x, 0).y;
      assert.equal(terrainAt(seed, x, y, options).path, true);
      if (Math.abs(x - roadCenters(seed, x, y + 2.151).x) > 2.15) {
        assert.equal(terrainAt(seed, x, y + 2.149, options).path, true);
        assert.equal(terrainAt(seed, x, y + 2.151, options).path, false);
        widthChecks++;
      }
    }
    for (const y of [boundary - 0.5, boundary, boundary + 0.5]) {
      const x = roadCenters(seed, 0, y).x;
      assert.equal(terrainAt(seed, x, y, options).path, true);
    }
  }
  assert.ok(widthChecks > 0);
  assert.ok(Math.abs(roadCenters(seed, 0, 0).y - roadCenters(seed, 32, 0).y) > 1);
  assert.ok(Math.abs(roadCenters(seed, 0, 0).x - roadCenters(seed, 0, 32).x) > 1);
  const raidOptions = { ...options, worldKind: 'raid' };
  const left = terrainVertices(seedText, 0, 0, raidOptions), right = terrainVertices(seedText, 1, 0, raidOptions);
  assert.deepEqual(left.filter(p => p.x === 32), right.filter(p => p.x === 32));
  for (const p of left) assert.deepEqual(p, { x: p.x, y: p.y, ...terrainAt(seed, p.x, p.y, raidOptions) });
  assert.notDeepEqual(left, terrainVertices(seedText, 0, 0));
});

test('V2 瘴雾避开对应建筑安全区及出生八米范围，行动不再保护原主楼占地', () => {
  let releasedMist = 0;
  for (const seedText of ['mist-deterministic', 'raid-mist', 'raid-mist-2']) {
    const seed = seedNumber(seedText);
    for (const worldKind of [undefined, 'persistent', 'trial', 'raid']) {
      const options = { version: GENERATOR_VERSION_V2, worldKind };
      const safe = worldKind === 'raid' ? [9, 21, 23, 31] : [5, -1, 35, 27];
      for (let x = safe[0]; x <= safe[2]; x++) for (let y = safe[1]; y <= safe[3]; y++) assert.equal(terrainAt(seed, x, y, options).mist, false);
      for (let x = 8; x <= 24; x += .5) for (let y = 21; y <= 37; y += .5) {
        if (Math.hypot(x - 16, y - 29) < 8) assert.equal(terrainAt(seed, x, y, options).mist, false);
      }
      for (let x = -64; x <= 64; x += 2) for (let y = -64; y <= 64; y += 2) {
        const tile = terrainAt(seed, x, y, options);
        const inSafe = x >= safe[0] && x <= safe[2] && y >= safe[1] && y <= safe[3];
        assert.equal(tile.mist, !tile.path && Math.hypot(x - 16, y - 29) >= 8 && !inSafe && noise(seed, x, y, 28, 77) > .68);
        if (worldKind === 'raid' && tile.mist && x >= 5 && x <= 35 && y >= -1 && y <= 27) releasedMist++;
      }
    }
  }
  assert.ok(releasedMist > 0);
});

test('无效模式在两版本均给出精确错误，显式 undefined 沿用默认行为', () => {
  for (const version of [GENERATOR_VERSION, GENERATOR_VERSION_V2]) {
    for (const worldKind of ['unknown', '', null, 0]) {
      const error = { message: `不支持的世界模式：${worldKind}` };
      assert.throws(() => structuresFor('invalid-mode', { version, worldKind }), error);
      assert.throws(() => generateChunk('invalid-mode', 0, 0, version, { worldKind }), error);
    }
    assert.deepEqual(generateChunk('undefined-mode', 1, 1, version, { worldKind: undefined }), generateChunk('undefined-mode', 1, 1, version));
  }
});

test('任务辅助函数优先有效模式并推导任务 ID，保留原节点及行动文案', () => {
  assert.deepEqual(WORLD_KINDS, { TRIAL: 'trial', RAID: 'raid', ABYSS: 'abyss', PERSISTENT: 'persistent' });
  assert.ok(Object.isFrozen(WORLD_KINDS));
  for (const id of ['T1', 'T2', 'T3', 'T4', 'T5', 'trial-T2', 'trial-custom']) {
    assert.equal(worldKindFor(id), 'trial');
    assert.equal(worldKindFor({ id, kind: 'invalid' }), 'trial');
  }
  for (const id of ['R', 'raid-example']) assert.equal(worldKindFor(id), 'raid');
  for (const id of ['ABYSS', 'abyss-example']) assert.equal(worldKindFor(id), 'abyss');
  assert.equal(worldKindFor({ id: 'A', kind: 'abyss' }), 'abyss');
  assert.equal(structuresFor('abyss-example', { version: GENERATOR_VERSION_V2, worldKind: 'abyss' })[0].id, 'field-camp');
  for (const id of ['A', 'B', 'C', 'T6', 'custom', '', undefined, null]) assert.equal(worldKindFor(id), 'persistent');
  assert.equal(worldKindFor({ id: 'T1', kind: 'persistent' }), 'persistent');
  assert.equal(worldKindFor({ id: 'R', kind: 'trial' }), 'trial');
  assert.equal(worldKindFor({ id: 'A', kind: 'raid' }), 'raid');
  assert.equal(worldKindFor({ id: 'R', kind: null }), 'raid');
  assert.deepEqual(chunkOptionsForWorld(), { version: GENERATOR_VERSION, worldKind: 'persistent', blueprintRev: 1 });
  assert.deepEqual(chunkOptionsForWorld({ id: 'T3', version: '', blueprint_rev: null }), { version: GENERATOR_VERSION, worldKind: 'trial', blueprintRev: 1 });
  assert.deepEqual(chunkOptionsForWorld({ id: 'R', version: GENERATOR_VERSION_V2, blueprint_rev: 0 }), { version: GENERATOR_VERSION_V2, worldKind: 'raid', blueprintRev: 0 });
  assert.deepEqual(chunkOptionsForWorld({ id: 'A', kind: 'raid', version: GENERATOR_VERSION_V2, blueprint_rev: 3 }), { version: GENERATOR_VERSION_V2, worldKind: 'raid', blueprintRev: 3 });
  assert.deepEqual(MISSIONS.R.nodes, ['ground', 'upper', 'basement']);
  const entries = hubEntries({ tier: 4, trials: { T5: { cleared: true } }, raid: {} }, []);
  assert.equal(entries.abyss.locked, null);
  assert.equal(entries.abyss.bestFloor, 0);
  assert.equal(entries.raid.name, '随机区域行动 · 恢复灰林前哨网络');
  assert.equal(entries.raid.goal, '突破七层裂隙连战，按需抉择战场与整备路线并击败深层首领。');
});
