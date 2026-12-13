import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { outpostBlueprint,placeStructure,validateStructure } from '../src/structures.mjs';
import { GENERATOR_VERSION_V2, GENERATOR_VERSION_V3, structuresFor, hash } from '../src/generator.mjs';
import * as sp from '../src/space.mjs';
import { layeredRuntime } from '../src/world.mjs';
import { stepWorld,cast,equip,observation,navigation as worldNavigation } from '../world.mjs';
const space={structures:[placeStructure(outpostBlueprint())]};
const close=(actual,expected,tolerance=.15)=>assert.ok(Math.abs(actual-expected)<tolerance,`${actual} versus ${expected}`);
function walk(p,x,y){for(let i=0;i<1000&&Math.hypot(p.x-x,p.y-y)>.06;i++){const d=Math.hypot(x-p.x,y-p.y),before={...p};sp.moveOnSurfaces(space,p,(x-p.x)/d*Math.min(d,.08),(y-p.y)/d*Math.min(d,.08));if(Math.hypot(p.x-before.x,p.y-before.y)<.001)throw new Error(`blocked ${JSON.stringify(p)} toward ${x},${y}`);}close(p.x,x);close(p.y,y);}
function spellBolt(w,target){
  equip(w,{name:'跨层法术测试',description:'沿目标高度发射真实法术弹体',manaCost:8,cooldown:3,duration:.1,spaceVersion:2,source:"function step(v,e,m){const h=v.hero,t=v.target,d=Math.max(.2,Math.hypot(t.x-h.x,t.y-h.y));return {ops:e.type==='cast'?[{type:'projectile',tag:'cross-floor',z:1.2,vx:(t.x-h.x)/d*10,vy:(t.y-h.y)/d*10,vz:(t.z-h.z-.35)/d*10,damage:7,life:2}]:[],memory:m}}"},'q');
  cast(w,'q',{x:0,y:1,...target});assert.equal(w.stats.shots,0);
}
test('continuous front door, upstairs, terrace, basement, rear exit; overlapping heights',()=>{
  const p={x:16,y:29,z:0,surfaceId:'terrain'};
  walk(p,16,18);walk(p,8.5,18);walk(p,8.5,3);close(p.z,4);walk(p,19,3);walk(p,19,23);close(p.z,4);assert.equal(p.surfaceId,'outpost:terrace');
  walk(p,19,3);walk(p,8.5,3);walk(p,8.5,18);close(p.z,0);walk(p,23.5,18);walk(p,23.5,3);close(p.z,-4);
  walk(p,25.45,3);walk(p,25.45,6);walk(p,32,6);walk(p,32,21);close(p.z,0);assert.equal(p.surfaceId,'terrain');
  assert.deepEqual(sp.supports(space,16,10).map(s=>s.height).sort((a,b)=>a-b),[-4,0,4]);
});
test('edges, walls, floors block; actual windows and exposed terrace permit rays',()=>{
  assert.equal(sp.stepPosition(space,{x:13.9,y:25.5,z:4,surfaceId:'outpost:terrace'},13.9,26.4),null);
  assert.ok(sp.trace(space,{x:16,y:10,z:.8},{x:16,y:10,z:4.8}));
  assert.ok(sp.trace(space,{x:25,y:14,z:.8},{x:28,y:14,z:.8}));
  assert.equal(sp.trace(space,{x:25,y:10,z:.8},{x:28,y:10,z:.8}),null);
  assert.equal(sp.visible(space,{x:20,y:33,z:0},{x:20,y:25.4,z:4}),true);
  assert.equal(sp.skyVisible(space,{x:16,y:10,z:0}),false);assert.equal(sp.skyVisible(space,{x:20,y:23,z:4}),true);
  assert.equal(sp.trace(space,{x:16,y:10,z:0},{x:16,y:10,z:-.1},.05).kind,'surface');
  assert.equal(sp.trace(space,{x:16,y:10,z:0},{x:16,y:10,z:.1},.05),null);
});
test('structure variants alter level count / exit without breaking connection references',()=>{
  for(const options of [{},{upper:false},{basement:false},{rearExit:false}]){const s=placeStructure(outpostBlueprint(options),{id:'variant',x:64,y:-32});assert.equal(validateStructure(s),true);const local={structures:[s]};for(const a of s.anchors)assert.ok(sp.supportNear(local,a.x,a.y,a.z,a.surfaceId));
    const actor={...s.spawn};for(const [dx,dy]of [[0,-11],[-7.5,0],[0,-15]])sp.moveOnSurfaces(local,actor,dx,dy);close(actor.z,options.upper===false?0:4);
    assert.equal(Boolean(s.surfaces.find(f=>f.id==='variant:tunnel')),options.basement!==false&&options.rearExit!==false);
    if(options.basement!==false)assert.equal(sp.bodyBlocked(local,{x:90,y:-26,z:-4}),options.rearExit===false);}
  const invalid=placeStructure(outpostBlueprint());invalid.links[0].start.z=99;assert.throws(()=>validateStructure(invalid),/端点/);
});
test('Q spell bolt can hit visible other floor; closed floor prevents collision and acquisition',()=>{
  const w=layeredRuntime();w.player.x=20;w.player.y=33;w.enemies=[{id:'target',kind:'ranger',x:20,y:25.4,z:4,surfaceId:'outpost:terrace',hp:100,maxHp:100,stunUntil:100,burnUntil:0}];
  spellBolt(w,{targetX:20,targetY:25.4,targetZ:4,targetId:'target'});for(let i=0;i<25;i++)stepWorld(w,{},.05);assert.ok(w.enemies[0].hp<100);
  w.player.x=16;w.player.y=10;w.player.z=0;w.enemies[0].x=16;w.enemies[0].y=10;w.enemies[0].surfaceId='outpost:upper';
  assert.equal(observation(w,{id:'a',target:{x:16,y:10,z:0},spaceVersion:2,aim:{x:1,y:0}}).enemies.length,0);
});
test('legacy field stays on the captured surface after caster changes floor',()=>{
  const w=layeredRuntime(JSON.parse(readFileSync(new URL('../fixtures/legacy-library.json',import.meta.url),'utf8')));Object.assign(w.player,{x:16,y:16,z:0,surfaceId:'outpost:hall'});
  w.enemies=[0,4,-4].map((z,i)=>({id:'e'+i,kind:'ranger',x:16,y:10,z,surfaceId:['outpost:hall','outpost:upper','outpost:basement'][i],hp:100,maxHp:100,stunUntil:100,burnUntil:0}));
  cast(w,'q',{x:0,y:-1,targetX:16,targetY:10,targetZ:0});Object.assign(w.player,{x:16,y:16,z:4,surfaceId:'outpost:upper'});
  for(let i=0;i<12;i++)stepWorld(w,{},.05);assert.ok(w.enemies[0].hp<100);assert.equal(w.enemies[1].hp,100);assert.equal(w.enemies[2].hp,100);
});

test('Agent timestep follows the real simulation at non-default frame durations',()=>{
  const w=layeredRuntime();w.skills=[{id:'clock-fixture',slot:'q',name:'clock fixture',description:'test only',spaceVersion:2,manaCost:8,cooldown:3,duration:4,source:'function step(view,event,memory){if(event.type===\"tick\")memory.elapsed=(memory.elapsed||0)+view.dt;return {ops:[],memory:memory};}'}];
  cast(w,'q',{x:1,y:0,targetX:19,targetY:29,targetZ:0});for(let i=0;i<10;i++)stepWorld(w,{},.03);assert.ok(Math.abs(w.active[0].memory.elapsed-w.time)<1e-8);
});

test('basement stair exit slides smoothly into tunnel without edge snagging',()=>{
  // 沿地下室楼梯东侧边缘 (x=24.9) 走过北端，不会被楼梯边缘吸上去
  const p1={x:24.9,y:2.5,z:-4,surfaceId:'outpost:basement'};
  walk(p1,24.9,6);walk(p1,28,6);close(p1.z,-4);assert.equal(p1.surfaceId,'outpost:tunnel');
  // 从东侧楼梯接近底部 (y=4.4, z≈-3.87) 直接向右拐出到地下室并进走廊，不卡死
  const p2={x:23.5,y:15.5,z:-.17,surfaceId:'outpost:downstairs'};
  walk(p2,23.5,4.4);
  for(let i=0;i<25;i++)sp.moveOnSurfaces(space,p2,.12,0);
  assert.ok(p2.x>25.2&&p2.surfaceId==='outpost:basement');
  walk(p2,28,6);close(p2.z,-4);assert.equal(p2.surfaceId,'outpost:tunnel');
});

test('Q spell bolt hits targets both upward and downward across floors',()=>{
  const w=layeredRuntime();
  // 地面仰射二层露台目标
  Object.assign(w.player,{x:20,y:33,z:0,surfaceId:'terrain'});
  w.enemies=[{id:'upTarget',kind:'ranger',x:20,y:25.4,z:4,surfaceId:'outpost:terrace',hp:100,maxHp:100,stunUntil:100,burnUntil:0}];
  spellBolt(w,{targetX:20,targetY:25.4,targetZ:4,targetId:'upTarget'});
  for(let i=0;i<30;i++)stepWorld(w,{},.05);
  assert.ok(w.enemies[0].hp<100,'upward cross-floor bolt should hit');
  // 二层露台俯射地面目标
  const w2=layeredRuntime();
  Object.assign(w2.player,{x:20,y:25.4,z:4,surfaceId:'outpost:terrace'});
  w2.enemies=[{id:'downTarget',kind:'ranger',x:20,y:33,z:0,surfaceId:'terrain',hp:100,maxHp:100,stunUntil:100,burnUntil:0}];
  spellBolt(w2,{targetX:20,targetY:33,targetZ:0,targetId:'downTarget'});
  for(let i=0;i<30;i++)stepWorld(w2,{},.05);
  assert.ok(w2.enemies[0].hp<100,'downward cross-floor bolt should hit');
});

// Captured from the linear-open-list implementation at eedaf72. Compare doubles exactly.
const navigationBaselines = [
  {
    version: GENERATOR_VERSION_V2, farX: 40000,
    crossFloor: [
      [-.9783295427926093, .20705387149049928], [.8165104658613788, -.5773306324272375],
      [-.9862446071147823, -.16529239225387407], [1, 0],
      [-.4693817375736916, .8829953479109061], [.9481522731546327, -.3178164044093741],
      [-.6444720560262392, -.7646278630819779], [0, -1],
    ],
    detourY: [-1, 1, 1, 1, 1, 1, -1, 1],
  },
  {
    version: GENERATOR_VERSION_V3, farX: -40000,
    crossFloor: [
      [-.9783295427926091, .20705387149049953], [.8165104658613791, -.5773306324272374],
      [-.9862446071147823, -.16529239225387407], [1, 0],
      [-.46938173757369134, .8829953479109062], [.9481522731546327, -.317816404409374],
      [-.6444720560262374, -.7646278630819795], [0, -1],
    ],
    detourY: [1, 1, 1, 1, -1, 1, -1, -1],
  },
];

for (const [index, baseline] of navigationBaselines.entries()) {
  test(`navigation matches cross-floor, direct and detour directions in ${baseline.version}`, () => {
    const space = { structures: structuresFor('nav-equivalence', { version: baseline.version }) };
    const ruin = space.structures.find(s => s.id === 'ruin-aqueduct');
    const ground = ruin.anchors.filter(a => a.z === 0), cellar = ruin.anchors.filter(a => a.z < 0);
    const [left, top, right, bottom] = ruin.bounds;
    const obstacles = Array.from({ length: 16 }, (_, i) => ({
      id: 'obstacle-' + i, kind: i % 2 ? 'tree' : 'crate', z: i % 3 ? 0 : -4,
      x: left + hash(2101, i, 0) * (right - left), y: top + hash(2101, i, 1) * (bottom - top),
    }));
    for (let i = 0; i < 8; i++) {
      const a = ground[i % ground.length], b = cellar[(3 * i + 1) % cellar.length];
      const [from, to] = i % 2 ? [b, a] : [a, b];
      const [x, y] = baseline.crossFloor[i];
      assert.deepEqual(sp.navigation(space, from, to, obstacles), { x, y }, `${from.id} → ${to.id}`);

      // Fractional positions outside the packed half-meter grid exercise both coordinate signs.
      const actor = {
        id: 'actor', x: baseline.farX + Math.sign(baseline.farX) * (i * 8 + .125),
        y: 4 * i + .375, z: 0, surfaceId: 'terrain',
      };
      const sign = i % 2 ? -1 : 1;
      const target = { ...actor, x: actor.x + sign * (4 + i % 3) };
      const diagonal = { ...target, y: actor.y + (i % 4) + .5 };
      const dx = diagonal.x - actor.x, dy = diagonal.y - actor.y, d = Math.hypot(dx, dy);
      assert.deepEqual(sp.navigation(space, actor, diagonal, obstacles), { x: dx / d, y: dy / d }, `direct ${i}`);

      const front = { id: 'front', kind: 'crate', x: actor.x + sign * .5, y: actor.y + (hash(91, i, index) - .5) * .35, z: 0 };
      assert.deepEqual(sp.navigation(space, actor, target, [...obstacles, front]), { x: 0, y: baseline.detourY[i] }, `detour ${i}`);
    }
  });
}

test('navigation preserves FIFO on symmetric detours and observes shared geometry invalidation', () => {
  const structure = { walls: [] }, space = { structures: [structure], arenaBounds: [-2, -2, 6, 2] };
  const actor = { id: 'actor', x: 0, y: 0, z: 0, surfaceId: 'terrain' }, target = { ...actor, x: 4 };
  const obstacle = { id: 'crate', kind: 'crate', x: .5, y: 0 };
  assert.deepEqual(sp.navigation(space, actor, target, [obstacle]), { x: 0, y: 1 });
  structure.walls.push({ rect: [.4, -2, .6, 2], z1: 0, z2: 3 });
  sp.invalidateGeometry({ structures: space.structures });
  assert.deepEqual(sp.navigation(space, actor, target), { x: 0, y: 0 });
  structure.walls.pop();
  sp.invalidateGeometry(space);
  assert.deepEqual(sp.navigation(space, actor, target), { x: 1, y: 0 });
});

test('world navigation sees same-tick prop and obstacle edits between two actors', () => {
  const prop = { id: 'prop', kind: 'crate', x: .5, y: 0, hp: 1 };
  const world = { time: 1, space: { structures: [] }, obstacles: [], props: [prop] };
  const actor = { id: 'actor', x: 0, y: 0, z: 0, surfaceId: 'terrain' }, target = { ...actor, x: 4 };
  const route = () => worldNavigation(world, { ...actor }, target);
  const direct = { x: 1, y: 0 }, detour = { x: 0, y: 1 };
  assert.deepEqual(route(), detour);
  prop.hp = 0;
  assert.deepEqual(route(), direct);
  prop.hp = 1;
  assert.deepEqual(route(), detour);
  world.props[0] = { ...prop, x: 32 };
  assert.deepEqual(route(), direct);
  world.obstacles.push(prop);
  assert.deepEqual(route(), detour);
  prop.x = 32;
  assert.deepEqual(route(), direct);
  prop.x = .5;
  assert.deepEqual(route(), detour);
  world.obstacles = [];
  assert.deepEqual(route(), direct);
  world.time++;
  world.props = [prop];
  assert.deepEqual(route(), detour);
});

test('repeated navigation matches cold searches after target, obstacle, arena and wall changes', () => {
  const structure = { walls: [] }, space = { structures: [structure], arenaBounds: [-2, -2, 6, 2] };
  const actor = { id: 'actor', x: 0, y: 0, z: 0, surfaceId: 'terrain' }, target = { ...actor, x: 4 };
  const front = { id: 'front', kind: 'crate', x: .5, y: 0 };
  const side = { id: 'side', kind: 'crate', x: -.45, y: .6, radius: .45, hp: 0 };
  const obstacles = [front, side];
  function check(label, y) {
    const warm = sp.navigation(space, actor, target, obstacles);
    const cold = sp.navigation(space, { ...actor }, target, obstacles);
    assert.deepEqual(cold, { x: 0, y }, label);
    assert.deepEqual(warm, cold, label);
  }
  check('symmetric detour', 1);
  check('same actor, same target', 1);
  target.y = -.3; check('target below the obstacle', -1);
  target.y = .3; check('target above the obstacle', 1);
  target.y = 0; check('target back on axis', 1);
  side.hp = 1; check('solid side obstacle', -1);
  side.radius = .02; check('narrow side obstacle', 1);
  side.radius = .45; check('wide side obstacle', -1);
  side.hp = 0; check('destroyed side obstacle', 1);
  space.arenaBounds[3] = .45; check('clipped arena', -1);
  space.arenaBounds[3] = 2; check('expanded arena', 1);
  structure.walls.push({ rect: [-.7, .4, .7, .6], z1: 0, z2: 2 });
  sp.invalidateGeometry({ structures: space.structures });
  check('wall added via shared geometry', -1);
  structure.walls.pop();
  sp.invalidateGeometry(space);
  check('wall removed', 1);
});
