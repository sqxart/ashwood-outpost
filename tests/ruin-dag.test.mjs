import test from 'node:test';
import assert from 'node:assert/strict';
import { RICH_PIECE_CATALOG, rotatePiece4, compileRuinBlueprint, generateProceduralRuin } from '../src/ruin-dag.mjs';
import { GENERATOR_VERSION_V2, structuresFor } from '../src/generator.mjs';
import { validateStructure } from '../src/structures.mjs';
import { validateStructureReachability } from '../src/pieces.mjs';
import { moveOnSurfaces, trace, heightAt, surfaceAt } from '../src/space.mjs';

test('Wave 2A+：space.mjs 对称支持 axis=x 与 axis=y 梯面移动、底部净空及射线追踪', () => {
  const space = {
    structures: [{
      id: 'x-stair-test',
      bounds: [0, 0, 20, 8],
      surfaces: [
        { id: 'low', rect: [0, 0, 4, 8], z: 0, layer: 'ground', holes: [], walkable: true },
        { id: 'ramp', rect: [4, 2, 14, 6], z: 0, zEnd: 4, axis: 'x', layer: 'stairs', holes: [], walkable: true },
        { id: 'high', rect: [14, 0, 20, 8], z: 4, layer: 'upper', holes: [], walkable: true },
        { id: 'under', rect: [4, 0, 14, 8], z: 0, layer: 'ground', holes: [], walkable: true },
      ],
      walls: [],
      links: [{ id: 'ramp', kind: 'stair', surface: 'ramp', from: 'low', to: 'high', start: { x: 4, y: 4, z: 0 }, end: { x: 14, y: 4, z: 4 } }],
      terrainHoles: [],
    }],
  };
  validateStructure(space.structures[0]);
  assert.equal(heightAt(space.structures[0].surfaces[1], 9, 4), 2);
  const walker = { x: 3.5, y: 4, z: 0, surfaceId: 'low', layer: 'ground' };
  for (let i = 0; i < 60; i++) moveOnSurfaces(space, walker, .25, 0);
  assert.equal(walker.surfaceId, 'high');
  assert.equal(walker.z, 4);
  assert.ok(walker.x >= 14);
  // 水平斜坡射线碰撞准确命中斜坡高度面
  const hit = trace(space, { x: 9, y: 4, z: 3 }, { x: 9, y: 4, z: 1 });
  assert.equal(hit.surfaceId, 'ramp');
  assert.ok(Math.abs(hit.z - 2) < 1e-6);
  // 不可从低处斜坡侧面直接钻入净空不足的斜坡底部（x=6.5 处坡高 1.0m < 身高 1.35m，边界 r=0.3 拦在 y=2.3 之前）
  const underWalker = { x: 6.5, y: 1.4, z: 0, surfaceId: 'under', layer: 'ground' };
  moveOnSurfaces(space, underWalker, 0, 2.5);
  assert.ok(underWalker.y < 2.35, `不能钻入 X 向斜坡底板，当前 y=${underWalker.y}`);
});

test('52 个富细节房间构件与 0/90/180/270 四向旋转保持梯面与端口精确一致', () => {
  const keys = Object.keys(RICH_PIECE_CATALOG);
  assert.equal(keys.length, 52);
  for (const key of keys) {
    const base = RICH_PIECE_CATALOG[key];
    assert.ok(base.walls.length >= 2, `${key} 缺少围墙`);
    assert.ok(base.decors.length >= 2, `${key} 缺少装饰`);
    assert.ok(base.ports.length >= 1, `${key} 缺少端口`);
    let cur = base;
    for (let i = 0; i < 4; i++) cur = rotatePiece4(cur, 90);
    assert.deepEqual(cur.bounds, base.bounds, `${key} 转四次应还原 bounds`);
    assert.deepEqual(cur.ports, base.ports, `${key} 转四次应还原 ports`);
    for (const deg of [0, 90, 180, 270]) {
      const rot = rotatePiece4(base, deg);
      for (const s of rot.surfaces.filter(f => f.zEnd !== undefined)) {
        const link = rot.links.find(l => l.surface === s.id);
        assert.ok(link);
        const startSurf = rot.surfaces.find(f => f.id === link.from);
        const endSurf = rot.surfaces.find(f => f.id === link.to);
        assert.ok(startSurf && endSurf);
        assert.ok(Math.abs(heightAt(s, link.start.x, link.start.y) - link.start.z) < 1e-5, `${key}@${deg} start height`);
        assert.ok(Math.abs(heightAt(s, link.end.x, link.end.y) - link.end.z) < 1e-5, `${key}@${deg} end height`);
      }
    }
  }
  assert.throws(() => rotatePiece4(RICH_PIECE_CATALOG['entry-gatehouse'], 45), /0°\/90°\/180°\/270°/);
});

test('Wave 2A+：同构编译器检测空间重叠、生成多种子肉鸽结构且保留全部机关与守卫', () => {
  assert.throws(() => compileRuinBlueprint({
    id: 'ruin-bad', name: '重叠测试',
    nodes: [
      { id: 'a', piece: 'hall-crossroads', rotation: 0 },
      { id: 'b', piece: 'entry-gatehouse', rotation: 0, attachTo: 'a', fromPort: 'north', toPort: 'south' },
      { id: 'c', piece: 'entry-courtyard', rotation: 0, attachTo: 'b', fromPort: 'north', toPort: 'south' },
      { id: 'd', piece: 'hall-atrium', rotation: 0, attachTo: 'c', fromPort: 'east', toPort: 'west' },
      { id: 'e', piece: 'hall-pillared', rotation: 0, attachTo: 'd', fromPort: 'south', toPort: 'north' },
      { id: 'f', piece: 'hall-crossroads', rotation: 0, attachTo: 'e', fromPort: 'west', toPort: 'east' },
    ],
  }), /重叠/);

  const sig = s => JSON.stringify([s.bounds, s.surfaces.length, s.walls.length, s.anchors.length]);
  const a1 = generateProceduralRuin('ruin-skybridge', 'seed-alpha');
  const a2 = generateProceduralRuin('ruin-skybridge', 'seed-beta');
  const a3 = generateProceduralRuin('ruin-aqueduct', 'seed-gamma');
  const a4 = generateProceduralRuin('ruin-observatory', 'seed-delta');
  assert.notEqual(sig(a1), sig(a2), '不同种子应生成不同的遗迹拓扑与构件组合');

  for (const ruin of [a1, a2, a3, a4]) {
    validateStructure(ruin);
    validateStructureReachability(ruin);
    const noLift = structuredClone(ruin);
    noLift.links = noLift.links.filter(l => l.kind !== 'lift');
    validateStructureReachability(noLift);
    assert.ok(ruin.walls.length >= 20, `${ruin.id} 围墙过少`);
    assert.ok(ruin.decors.length >= 8, `${ruin.id} 装饰过少`);
    assert.ok(ruin.anchors.filter(a => ['rusher', 'ranger'].includes(a.kind)).length >= 4, `${ruin.id} 守卫过少`);
    assert.ok(ruin.anchors.some(a => a.id === `${ruin.id}:device-core`), `${ruin.id} 缺少核心信标`);
  }
  assert.ok(a1.anchors.some(a => a.kind === 'wind-turbine') && a1.anchors.some(a => a.kind === 'gale-rift'));
  assert.ok(a3.anchors.some(a => a.kind === 'brood-sac') && a3.anchors.some(a => a.kind === 'plant-pad'));
  assert.ok(a3.anchors.find(a => a.id.endsWith(':device-core')).lockedBy.endsWith(':plant-pad'));
  assert.ok(a4.anchors.some(a => a.kind === 'refract-prism') && a4.anchors.some(a => a.kind === 'mana-cluster'));

  // 紧凑间距检查：外围遗迹距主楼不重叠且入口近在可探索范围内
  const worldStructures = structuresFor('raid-compact-check', { version: GENERATOR_VERSION_V2 });
  assert.equal(worldStructures.length, 4);
  const outpost = worldStructures[0];
  for (const r of worldStructures.slice(1)) {
    const core = r.anchors.find(a => a.id.endsWith(':device-core'));
    const nearDist = Math.hypot(Math.max(r.bounds[0], Math.min(20, r.bounds[2])) - 20, Math.max(r.bounds[1], Math.min(13, r.bounds[3])) - 13);
    assert.ok(nearDist < 65, `${r.id} 外缘距主楼过远：${nearDist}`);
    assert.ok(Math.hypot(core.x - 20, core.y - 13) < 160, `核心距离过远：${r.id}`);
    assert.ok(r.bounds[2] <= outpost.bounds[0] - 9 || r.bounds[0] >= outpost.bounds[2] + 9 || r.bounds[3] <= outpost.bounds[1] - 9 || r.bounds[1] >= outpost.bounds[3] + 9);
  }
});
