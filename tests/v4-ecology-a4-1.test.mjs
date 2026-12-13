import test from 'node:test';
import assert from 'node:assert/strict';
import { damage, makeWorld, stepWorld } from '../world.mjs';
import { trialAbility } from '../trial.mjs';
import { GENERATOR_VERSION_V2 as V2, GENERATOR_VERSION_V3 as V3, GENERATOR_VERSION_V4 as V4,
  generateChunk, structuresFor, seedNumber, terrainAt, chunkAt, v3SpawnSafe } from '../src/generator.mjs';
import { RICH_PIECE_CATALOG, rotatePiece4, generateProceduralRuin, generateFarBiomeRuin } from '../src/ruin-dag.mjs';
import { validateStructureReachability } from '../src/pieces.mjs';
import { heightAt, moveOnSurfaces } from '../src/space.mjs';
import { advanceMovement, MovementPrediction } from '../src/movement.mjs';
import { BIOME_ECOLOGY_SYSTEM_ID, registerBiomeEcologySystem } from '../src/biome-ecology.mjs';
import { emitSimStep, emitSimHit, emitSimDamage, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { ecologyDefaults } from '../src/entity-kinds.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';

const seed = 'ecology-a4', seedNum = seedNumber(seed);
const terrain = { version: V4, worldKind: 'persistent', seedNum };
const approx = (actual, expected) => assert.ok(Math.abs(actual-expected) < 1e-9, `${actual} ≠ ${expected}`);
const point = (x,y) => ({ x,y,z: 0,surfaceId: 'terrain',layer: 'ground' });

function setup(t) {
  registerBiomeEcologySystem();
  t.after(() => unregisterSimSystem(BIOME_ECOLOGY_SYSTEM_ID));
  const w = makeWorld();
  Object.assign(w,{ seed, paused: false, enemies: [], props: [], space: { structures: [], terrainOptions: terrain } });
  Object.assign(w.player,point(16,29),{ mana: 0 });
  return w;
}

test('52 件构件四向复原，每段实体楼梯端点对齐，旧版与群系遗迹隔离', () => {
  assert.equal(Object.keys(RICH_PIECE_CATALOG).length,52);
  for (const piece of Object.values(RICH_PIECE_CATALOG)) {
    let rotated = piece;
    for (let i = 0; i < 4; i++) {
      for (const s of rotated.surfaces.filter(s => s.zEnd !== undefined)) {
        const link = rotated.links.find(l => l.surface === s.id);
        for (const p of [link.start,link.end]) approx(heightAt(s,p.x,p.y),p.z);
      }
      if (rotated.category === 'vertical' && rotated.surfaces.some(s => s.id === 'landing-0')) {
        const walker = { ...rotated.spawn }, space = { structures:[rotated] };
        for (const link of rotated.links) {
          const landing = rotated.surfaces.find(s => s.id === link.to).rect;
          const x = (landing[0]+landing[2])/2, y = (landing[1]+landing[3])/2;
          moveOnSurfaces(space,walker,x-walker.x,y-walker.y);
          approx(walker.x,x); approx(walker.y,y); approx(walker.z,link.end.z);
          assert.equal(walker.surfaceId,link.to);
        }
      }
      rotated = rotatePiece4(rotated,90);
    }
    assert.deepEqual(rotated.bounds,piece.bounds);
    assert.deepEqual(rotated.ports,piece.ports);
  }
  for (const slot of ['ruin-skybridge','ruin-aqueduct','ruin-observatory']) {
    const old = generateProceduralRuin(slot,seed);
    for (const version of [V2,V3]) assert.deepEqual(generateProceduralRuin(slot,seed,{}, { version, biome: 'mycelia' }),old);
    const ruin = generateProceduralRuin(slot,seed,{}, { version: V4, biome: 'mycelia' });
    validateStructureReachability(ruin);
    const required = { 'ruin-skybridge': ['wind-turbine','gale-rift'], 'ruin-aqueduct': ['plant-pad','brood-sac'],
      'ruin-observatory': ['mana-cluster','refract-prism'] };
    for (const kind of required[slot]) assert.ok(ruin.anchors.some(a => a.kind === kind));
  }
  for (const [biome,kinds] of Object.entries({ ashwood: ['gale-rift'], autumn: ['leaf-wall','autumn-slipstream'],
    mycelia: ['bounce-cap','dew-orb'], amethyst: ['amethyst-column'] })) {
    const ruin = generateFarBiomeRuin('ruin-far-test',seed,{ x: -196,y: 168,rotation: 90 },{ biome, version: V4 });
    assert.equal(ruin.theme,biome);
    assert.equal(ruin.links.filter(l => l.kind === 'door').length,5);
    assert.ok(ruin.anchors.some(a => a.id === 'ruin-far-test:device-core'));
    for (const kind of kinds) assert.ok(ruin.anchors.some(a => a.kind === kind));
    assert.ok(validateStructureReachability(ruin));
  }
});

test('同一超区块只生成一座远方遗迹，跨区块按坐标分配全部锚点', t => {
  const chunks = [];
  for (let cx=12; cx<16; cx++) for (let cy=-12; cy<-8; cy++) chunks.push(generateChunk(seed,cx,cy,V4,terrain));
  const intersecting = chunks.filter(c => c.structures.some(s => s.id.startsWith('ruin-far-')));
  assert.ok(intersecting.length >= 2);
  const getRuin = c => c.structures.find(s => s.id.startsWith('ruin-far-'));
  const ruin = getRuin(intersecting[0]), [x1,y1,x2,y2] = ruin.bounds, x=(x1+x2)/2, y=(y1+y2)/2;
  assert.ok(Math.hypot(x-16,y-29)>120);
  assert.equal(terrainAt(seedNum,x,y,terrain).biome,ruin.theme);
  assert.ok(validateStructureReachability(ruin));
  const ids = [];
  for (const c of intersecting) {
    assert.deepEqual(getRuin(c),ruin);
    for (const e of c.entities.filter(e => e.id.startsWith(ruin.id+':'))) {
      assert.deepEqual(chunkAt(e.x,e.y),{ cx:c.cx, cy:c.cy });
      assert.equal(e.ownerChunk,c.key);
      ids.push(e.id);
    }
  }
  assert.deepEqual(ids.sort(),ruin.anchors.map(a => a.id).sort());
  assert.ok(structuresFor(seed,terrain).every(s => !s.id.startsWith('ruin-far-')));
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  store.createWorld('A','A4',seed,'persistent',V4);
  const game = new StreamingWorld(store,{ emptyLibrary:true });
  game.enter('A');
  Object.assign(game.runtime.player,point(x,y));
  game.syncChunks();
  const snapshot = game.snapshot();
  assert.equal(snapshot.space.terrainOptions.seedNum,seedNum);
  assert.deepEqual(snapshot.space.structures.find(s => s.id===ruin.id),ruin);
  assert.ok(snapshot.world.ruinWaypoints.every(wp => !wp.id.startsWith('ruin-far-')));
  assert.equal(game.runtime.props.filter(p => p.id===ruin.id+':device-core').length,1);
  for (const options of [{version:V2}, {version:V3}, ...['raid','trial','abyss'].map(worldKind => ({ version:V4,worldKind }))]) {
    const c=generateChunk(seed,intersecting[0].cx,intersecting[0].cy,options.version,options);
    assert.ok(c.structures.every(s => !s.id.startsWith('ruin-far-')));
    assert.ok(c.entities.every(e => !ecologyDefaults[e.kind]));
  }
});

test('野外五种生态机关均位于所属群系的空地', () => {
  const found = new Set();
  const biomeFor = { 'bounce-cap':'mycelia','dew-orb':'mycelia','leaf-wall':'autumn','autumn-slipstream':'autumn','amethyst-column':'amethyst' };
  for (let cx=-10; cx<10 && found.size<5; cx++) for (let cy=-8; cy<8; cy++) {
    const chunk = generateChunk(seed,cx,cy,V4);
    for (const e of chunk.entities.filter(e => e.surfaceId === 'terrain' && ecologyDefaults[e.kind])) {
      const tile = terrainAt(seedNum,e.x,e.y,terrain);
      assert.equal(tile.biome,biomeFor[e.kind]);
      assert.ok(!tile.path && !v3SpawnSafe(e.x,e.y));
      assert.ok(!chunk.structures.some(({bounds:b}) => e.x>=b[0] && e.x<=b[2] && e.y>=b[1] && e.y<=b[3]));
      for (const [key,val] of Object.entries(ecologyDefaults[e.kind])) assert.equal(e[key],val);
      found.add(e.kind);
    }
  }
  assert.deepEqual(found,new Set(Object.keys(biomeFor)));
});

test('古道增速 1.12 倍，延迟确认时重放无回拉', () => {
  const x = 200;
  let y = 0;
  while (y<64 && !terrainAt(seedNum,x,y,terrain).path) y++;
  assert.ok(y<64);
  const space = { structures: [], terrainOptions: terrain }, start=point(x,y+1);
  const command={ x:1,y:0,dt:1/30 };
  for (const [options,surface,z,worldKind,version,expected] of [
    [{},'terrain',0,'persistent',V4,1.12], [{speedScale:2},'terrain',0,'persistent',V4,2],
    [{},'floor',0,'persistent',V4,1], [{},'terrain',4,'persistent',V4,1],
    [{},'terrain',0,'raid',V4,1], [{},'terrain',0,'persistent',V3,1],
  ]) {
    const p={ ...start,surfaceId:surface,z };
    advanceMovement({ ...space, terrainOptions:{ ...terrain,worldKind,version } },p,command,command.dt,[],
      { ...options, move: dx => { p.x+=dx; } });
    approx(p.x-start.x,7.5*expected*command.dt);
  }
  const client = new MovementPrediction('client'), authority = {...start};
  const snap = (ack,p) => ({ world:{...p}, space,time:ack*command.dt,movement:{epoch:'world',session:'client',ack} });
  client.reconcile(snap(0,start));
  const acknowledged = [];
  let reverseFrames = 0;
  for (let i=1; i<=60; i++) {
    const prev=client.position.x;
    client.advance(command,command.dt);
    advanceMovement(space,authority,command,command.dt);
    acknowledged[i]=snap(i,authority);
    const beforeAck=client.position.x;
    if (i>4) client.reconcile(acknowledged[i-4]);
    assert.equal(client.position.x,beforeAck);
    assert.equal(client.position.x,authority.x);
    if (client.position.x<prev) reverseFrames++;
  }
  assert.equal(reverseFrames,0);
});

test('火击连锁烧穿同层落叶墙并放行，对范围内敌人结算一次火伤', t => {
  const w=setup(t);
  const wall=(id,x) => ({ id,kind:'leaf-wall',...point(x,29),hp:12,maxHp:12 });
  const first=wall('first',18), second=wall('second',20.6), upper={ ...wall('upper',18),surfaceId:'loft',z:4 };
  w.props=[first,second,upper];
  const target={ id:'guard',kind:'rusher',...point(21,29),hp:40,maxHp:40 };
  w.enemies=[target];
  moveOnSurfaces(w.space,w.player,6,0,.3,w.props);
  assert.ok(w.player.x<first.x);
  damage(w,first,2,{ element:'ice',team:'hero' });
  assert.equal(second.hp,12);
  damage(w,first,30,{ element:'fire',team:'hero' });
  assert.deepEqual([first.hp,second.hp,upper.hp,target.hp],[0,0,12,28]);
  assert.ok(w.effects.some(e => e.kind==='burst' && e.element==='fire'));
  moveOnSurfaces(w.space,w.player,6,0,.3,w.props);
  assert.ok(w.player.x>second.x);
});

test('菌菇护盾、滑步、露珠与顺风带生效并遵守逐机关冷却', t => {
  const w=setup(t), p=w.player;
  w.props=['bounce-cap','dew-orb','autumn-slipstream'].map(kind => ({ id:kind,kind,...point(p.x,p.y) }));
  const [cap,dew]=w.props;
  Object.assign(p,{ mistCorrosion:40,dashCharges:1,dashRechargeAt:1.8 });
  emitSimStep(w,.1);
  assert.deepEqual([p.shield,p.mana,p.mistCorrosion,cap.cooldownUntil,dew.cooldownUntil],[12,20,15,4,12]);
  assert.ok(p.shieldUntil>0 && p.bounceUntil>0 && p.slipstreamUntil>0 && p.dashRechargeAt<1.8);
  const walk = {...p}, boosted = {...p};
  delete walk.bounceUntil; delete walk.slipstreamUntil;
  for (const e of [walk,boosted]) advanceMovement(w.space,e,{ x:1 },.1);
  approx(boosted.x-p.x,(walk.x-p.x)*1.25);
  emitSimStep(w,.1);
  assert.deepEqual([p.shield,p.mana],[12,20]);
  w.time=4; emitSimStep(w,.1);
  assert.equal(cap.cooldownUntil,8); assert.equal(p.mana,20);
  w.time=12; emitSimStep(w,.1);
  assert.deepEqual([p.mana,p.mistCorrosion,dew.cooldownUntil],[40,0,24]);
});

test('紫晶回魔在基础回魔之上净增 35%，晶柱把直飞弹折成两枚独立碎弹', t => {
  const w=setup(t);
  Object.assign(w.player,point(-300,200));
  assert.equal(terrainAt(seedNum,-300,200,terrain).biome,'amethyst');
  stepWorld(w,{},.1);
  approx(w.player.mana,2.2*1.35*.1);
  w.props=[{ id:'column',kind:'amethyst-column',...point(-298,200),...ecologyDefaults['amethyst-column'] }];
  w.projectiles=[{ id:'bolt',...point(-300,200),z:.8,team:'hero',damage:20,vx:20,vy:0,radius:.18,hitIds:[],until:2 }];
  stepWorld(w,{},.1);
  assert.equal(w.props[0].hp,40);
  assert.equal(w.projectiles.length,2);
  assert.equal(new Set(w.projectiles.map(b => b.id)).size,2);
  for (const [i,b] of w.projectiles.entries()) {
    approx(Math.atan2(b.vy,b.vx)*180/Math.PI,[-25,25][i]);
    assert.deepEqual([b.damage,b.life,b.until,b.crystalSplit],[11,1,w.time+1,true]);
  }
  assert.ok(w.effects.some(e => e.kind==='crystal'));
});

test('试演与非 V4 持久世界中，三个生态钩子均为空操作', t => {
  const skill={id:'ecology-probe',name:'回声',description:'生成护盾',tier:1,manaCost:10,duration:1,cooldown:3,
    source:"function step(v,e,m){return {ops:e.type==='cast'?[{type:'shield',amount:6,duration:1}]:[],memory:m}}"};
  const before=trialAbility(skill,2);
  assert.ok(before.passed && before.trace.length > 0);
  assert.equal(before.metrics.manaSpent,10);
  const w=setup(t);
  assert.deepEqual(trialAbility(skill,2),before);
  const wall={id:'leaves',kind:'leaf-wall',...point(16,29),hp:12};
  w.props=[wall,{id:'cap',kind:'bounce-cap',...point(16,29)}];
  for (const options of [undefined,...[V2,V3,'greywood-layers-1'].map(version=>({...terrain,version})),
    ...['trial','raid','abyss'].map(worldKind=>({...terrain,worldKind}))]) {
    w.space.terrainOptions=options;
    const original=structuredClone(w);
    emitSimStep(w,.1);
    emitSimDamage(w,wall,10,{element:'fire'});
    emitSimHit(w,{source:'projectile',targetKind:'amethyst-column',projectile:{team:'hero',vx:10,vy:0}});
    assert.deepEqual(w,original);
  }
});
