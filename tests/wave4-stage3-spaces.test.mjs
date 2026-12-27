import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import * as THREE from 'three';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld, layeredRuntime, registerWorldSystems } from '../src/world.mjs';
import { GENERATOR_VERSION as v1, GENERATOR_VERSION_V2 as v2, GENERATOR_VERSION_V3 as v3,
  generateChunk, structuresFor, terrainAt, terrainVertices, seedNumber, v3SpawnSafe } from '../src/generator.mjs';
import { MovementPrediction, advanceMovement } from '../src/movement.mjs';
import { moveOnSurfaces, supports, trace, visionState } from '../src/space.mjs';
import { stepMechanisms } from '../src/mechanisms.mjs';
import { buildRuinStructure } from '../src/pieces.mjs';
import { siteDescription } from '../src/field-sites.mjs';
import { listSimSystems, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { stepWorld, swordAttack } from '../world.mjs';

const mount=registerHooks({resolve(spec,ctx,next){
  return next(spec.startsWith('/shared/')?new URL('../src/'+spec.slice(8),import.meta.url).href:spec,ctx);
}});
let LayerScene, WorldScene, models;
try {
  ({LayerScene}=await import('../public/layer-scene.mjs'));
  ({WorldScene}=await import('../public/scene.mjs'));
  models=await import('../public/models.mjs');
} finally { mount.deregister(); }

function gameFor(t,systems=false) {
  if(systems){
    const before=new Set(listSimSystems().map(s=>s.id));
    registerWorldSystems();
    for(const s of listSimSystems())if(!before.has(s.id))t.after(()=>unregisterSimSystem(s.id));
  }
  const store=new WorldStore(':memory:');
  t.after(()=>store.close());
  const game=new StreamingWorld(store,{startTier:4});
  game.profile.change('fixture','通关记录',p=>{
    for(let i=1;i<=5;i++)p.trials['T'+i]={cleared:true};
  });
  return game;
}

test('生成契约：两旧版本、四种模式的建筑、两个区块、地面及顶点哈希',()=>{
  const hashes=[
    '388c8bd9ee97e2064dd5e06a22f6878e4bdb70d44c8471f6e19ac4b40e0ff346','8a6c3f9a899a434c8afaa9acc1af9150913c7f529d76841326d125b135ac3727',
    'a987e3ec7c6fc212276b8aa7453fd4452fa55bb188b602060fd0bd18125f94af','388c8bd9ee97e2064dd5e06a22f6878e4bdb70d44c8471f6e19ac4b40e0ff346',
    '52a7c64ea98e67d1de99b6eb135317930ca7c574ae68178300090f4ac89991e4','521f6be24c0365c3242587783f25556ea07cdbef9613893ad7e6799c37bda3aa',
    'd668235a511808aa9f36dc8b4a2e0331cdbc3417c1b83e86887e08b5361e65b0','ef9253f55a4e4844ff29dcff36e9037dffb5524f04b7691a6a7a9c7246f050be',
  ];
  const seed='stage3-contract';
  for(const version of [v1,v2])for(const worldKind of [undefined,'trial','raid','persistent']){
    const o={version,worldKind};
    const data=[structuresFor(seed,o),generateChunk(seed,0,0,version,o),generateChunk(seed,-2,3,version,o),
      terrainAt(seedNumber(seed),37,-10,o),terrainVertices(seed,1,-1,o)];
    assert.equal(createHash('sha256').update(JSON.stringify(data)).digest('hex'),hashes.shift());
  }
});

test('五个试炼在四边阻挡玩家与击退，共享预测回放和边界弹道；南向仍可跨区',t=>{
  const game=gameFor(t);
  for(let n=1;n<=5;n++){
    game.startMission('T'+n);
    const {space,player:p}=game.runtime;
    const prediction=new MovementPrediction('trial-player');
    assert.deepEqual(game.snapshot().space.arenaBounds,[-16,-16,52,60]);
    for(const [x,y,dx,dy] of [[-15.4,35,-1,0],[51.4,35,1,0],[40,-15.4,0,-1],[40,59.4,0,1]]){
      Object.assign(p,{x,y,z:0,surfaceId:'terrain',layer:'ground'});
      game.syncChunks();
      prediction.reconcile(structuredClone(game.snapshot()));
      prediction.advance({x:dx,y:dy,sprint:true},.2);
      assert.ok(game.setInput({movement:prediction.packet()}));game.tick(1/30);
      assert.equal(prediction.position.x,p.x);assert.equal(prediction.position.y,p.y);
      const pos=[p.x,p.y];prediction.reconcile(structuredClone(game.snapshot()));
      assert.deepEqual([prediction.position.x,prediction.position.y],pos);
      assert.ok(p.x>=-15.7&&p.x<=51.7&&p.y>=-15.7&&p.y<=59.7);
      const pushed={...p};moveOnSurfaces(space,pushed,dx*10,dy*10,.36);
      assert.ok(pushed.x>=-15.7&&pushed.x<=51.7&&pushed.y>=-15.7&&pushed.y<=59.7);
      assert.deepEqual(supports(space,x+dx*3,y+dy*3),[]);
      assert.equal(trace(space,{x,y,z:1},{x:x+dx*3,y:y+dy*3,z:1},.05)?.kind,'wall');
    }
    Object.assign(p,{x:16,y:29});moveOnSurfaces(space,p,0,26);game.syncChunks();
    assert.ok(Math.abs(p.y-55)<1e-7);assert.equal(game.chunks.size,9);game.camp();
  }
});

test('实际 Three.js 地形与基座使用同一台缘，外圈顶点下沉，换房释放几何',()=>{
  const scene=Object.create(LayerScene.prototype),bounds=[-16,-16,52,60];
  const space={structures:[],arenaBounds:bounds};
  scene.state={space,world:{id:'T1',kind:'trial',version:v1}};
  scene.buildStructure(space);
  assert.ok(scene.arenaGroup.parent===scene.structureGroup);
  assert.equal(scene.arenaGroup.children.filter(o=>o.name==='cornerRune').length,4);
  const cliff=scene.arenaGroup.getObjectByName('arenaCliff').geometry;
  cliff.computeBoundingBox();assert.ok(cliff.boundingBox.min.y<=-7);
  const mesh=WorldScene.prototype.terrain.call(scene,{cx:1,cy:1},'trial-T1');
  const pos=mesh.geometry.attributes.position;
  for(let i=0;i<pos.count;i++){
    const outside=pos.getX(i)+32>52 || pos.getZ(i)+32>60;
    if(outside)assert.ok(pos.getY(i)<-6);else assert.equal(pos.getY(i),0);
  }
  let disposed=false;cliff.addEventListener('dispose',()=>{disposed=true;});
  scene.buildStructure({structures:[]});assert.ok(disposed);assert.ok(scene.arenaGroup===null);mesh.geometry.dispose();
});

const seed='stage3-field',opts={version:v3,worldKind:'persistent'};
function findSites(){
  const found=new Map();
  for(let cy=-9;cy<=9&&found.size<6;cy++)for(let cx=-9;cx<=9;cx++){
    const e=generateChunk(seed,cx,cy,v3,opts).entities.find(e=>e.poiKind);
    if(e&&!found.has(e.poiKind))found.set(e.poiKind,{cx,cy,e});
  }
  assert.equal(found.size,6);return found;
}

test('V3 地貌跨区连续，出生带与主楼安全，四群落及六种奇遇由种子确定',t=>{
  const seen=new Set(),numeric=seedNumber(seed);
  for(let x=-380;x<=380;x+=12)for(let y=-380;y<=380;y+=12)
    seen.add(terrainAt(numeric,x,y,opts).biome);
  assert.deepEqual([...seen].sort(),['amethyst','ashwood','autumn','mycelia']);
  for(let x=-24;x<=56;x++)for(let y=-12;y<=69;y++){
    const terrain=terrainAt(numeric,x,y,opts);
    if(Math.hypot(x-16,y-29)<=40)assert.equal(terrain.biome,'ashwood');
    if(v3SpawnSafe(x,y))assert.equal(terrain.mist,false);
  }
  const left=terrainVertices(seed,0,1,opts).filter(p=>p.x===32);
  assert.deepEqual(left,terrainVertices(seed,1,1,opts).filter(p=>p.x===32));
  const game=gameFor(t,true);game.create('A','灰林',seed,'',opts);
  assert.equal(game.world.version,v3);
  assert.ok(game.runtime.space.structures[0].mistZones.every(z=>z.rect[0]>35));
  for(const e of game.entities().filter(e=>e.poiKind||['tree','rock','ranger','rusher','spore-nest','defector'].includes(e.kind)))
    assert.ok(!v3SpawnSafe(e.x,e.y));
  for(const {cx,cy,e} of findSites().values()){
    assert.ok(Math.hypot(e.x-16,e.y-29)>44);
    assert.deepEqual(generateChunk(seed,cx,cy,v3,opts).entities.find(p=>p.id===e.id),e);
  }
});

test('野外 F 键、战利品、冷却与伤害增益、净化及区块重载走真实运行时',t=>{
  const game=gameFor(t,true);game.setDifficulty('standard');game.create('A','灰林',seed,'',opts);
  const w=game.runtime;
  const visit=e=>{
    Object.assign(w.player,{x:e.x,y:e.y+1,z:0,surfaceId:'terrain',layer:'ground'});game.syncChunks();
    return game.entities().find(a=>a.id===e.id);
  };
  const sites=findSites();
  for(const [k,{e}] of sites){
    const target=visit(e),p=w.player;
    const rp=game.profile.state.researchPoints,materials=game.profile.state.salvage;
    const interactive = ['element-altar', 'field-anvil', 'glimmer-spring'].includes(k);
    if (interactive) {
      assert.equal(game.nearby()?.id, e.id);
      p.mana=0;p.mistCorrosion=80;game.activate();assert.ok(game.message.includes(e.name));
    } else {
      assert.notEqual(game.nearby()?.id, e.id);
    }
    if(k==='element-altar'){
      assert.equal(p.mana,p.maxMana);assert.deepEqual(p.altarBoon,{element:e.element,until:w.time+45});
      const skill=w.skills.find(s=>s.slot==='q');
      game.cast('q',{x:p.x+2,y:p.y,z:0});
      assert.ok(Math.abs(p.cooldowns.q-w.time-skill.cooldown*p.bonuses.cooldownScale*.75)<1e-8);
    }
    if(k==='field-anvil'){
      assert.equal(game.profile.state.salvage,materials+10);assert.equal(p.forgedSwordUntil,w.time+45);
    }
    if(k==='glimmer-spring'){
      assert.equal(p.mistCorrosion,0);p.hp=20;p.mana=0;
      game.setInput({});game.tick(.1);assert.ok(w.player.hp>=20.6 && w.player.mana>=.8);
    }
    if(k==='puzzle-stash'){
      assert.equal(w.enemies.filter(s=>s.id.startsWith(e.id+'/')).length,2);
      target.hp=0;game.collectSalvage();assert.equal(target.chestState,'claimed');
      assert.equal(game.profile.state.researchPoints,rp);assert.equal(game.profile.state.salvage,materials+28);
    }
    if(k==='corrupt-obelisk'||k==='hunt-circle'){
      if(k==='corrupt-obelisk'){
        assert.ok(visionState(w.space,p,game.entities(),seed).corrosiveMist);
        target.hatchAt=0;game.setInput({});game.tick(.05);assert.ok(target.childIds.length);
      }
      target.hp=0;game.collectSalvage();
      assert.equal(game.profile.state.researchPoints,rp);
      assert.equal(game.profile.ledger().find(row=>row.kind==='field-encounter').salvage,k==='hunt-circle'?22:12);
      if(k==='corrupt-obelisk')assert.ok(visionState(w.space,p,game.entities(),seed).purified);
    }
    const wealth=[game.profile.state.researchPoints,game.profile.state.salvage];
    visit({x:16,y:28});const restored=visit(e);
    if(k!=='glimmer-spring')assert.ok(restored.claimed||restored.defeated);
    game.collectSalvage();assert.deepEqual([game.profile.state.researchPoints,game.profile.state.salvage],wealth);
  }
});

test('六种奇遇与封印/开放传送门可拾取，Tooltip 展示对应效果',()=>{
  const app=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
  const inspect=new Function('siteDescription',app.slice(app.indexOf('const inspectNames='),app.indexOf('function installInspectTooltip'))+'\nreturn inspectCard;')(siteDescription);
  const scene=Object.create(LayerScene.prototype);scene.initLayerResources();
  scene.state={world:{x:0,y:0,z:0}};scene.canvasRect={left:0,top:0,width:300,height:300};
  scene.camera=new THREE.OrthographicCamera(-4,4,4,-4,.1,50);
  scene.camera.position.set(0,8,8);scene.camera.lookAt(0,0,0);scene.camera.updateMatrixWorld();
  const examples=[...findSites().values()].map(({e})=>e);
  const portal={id:'portal',kind:'beacon',name:'奥术研究裂隙',portal:true,portalOption:{label:'奥术研究裂隙',bonusSummary:'研究点 +10',rewardType:'research'}};
  examples.push({...portal,active:false},{...portal,active:true});
  for(const example of examples){
    const e={...example,x:0,y:0,z:0},g=models.buildPropModel(e);
    scene.dynamic=new Map([[e.id,{e,g}]]);g.updateMatrixWorld(true);
    const height=e.portal?1.6:e.poiKind==='corrupt-obelisk'?1.5:.8;
    const center=scene.project(0,0,height);
    assert.equal(scene.inspectAt(center.x,center.y)?.id,e.id);assert.ok(g.children.length>=2);
    const card=inspect(e,{});
    assert.ok(card.title.includes(e.name));assert.ok(card.detail.length>8);
    if(e.portal){
      const before=g.userData.vortex.rotation.z;
      scene.animateEntity({e,g},1,.1);assert.ok(g.userData.vortex.rotation.z>before);
      assert.ok(card.detail.includes(e.active?'靠近按 F 进入':'肃清当前房间后开启'));
    }
  }
});

test('叶轮在实机 tick 与输入预测中连续上升，结束时绑定落脚面',()=>{
  const s=buildRuinStructure('ruin-skybridge'),w=layeredRuntime([]);
  const turbine=structuredClone(s.anchors.find(e=>e.kind==='wind-turbine'));
  w.space={structures:[s]};w.props=[turbine];turbine.active=true;turbine.chargedUntil=8;
  Object.assign(w.player,turbine.updraft);stepMechanisms(w,0);
  const landing=turbine.updraft.landing,heights=[];
  for(let i=0;i<7;i++){
    const p=structuredClone(w.player),time=w.time;
    advanceMovement(w.space,p,{x:1},.1,[],{time});
    stepWorld(w,{},.1);stepMechanisms(w,.1);
    heights.push(w.player.z);assert.ok(Math.abs(w.player.z-p.z)<1e-8);
  }
  assert.ok(heights.slice(0,6).every((z,i)=>z>0&&z<landing.z&&(!i||z>heights[i-1])));
  assert.equal(w.player.surfaceId,landing.surfaceId);assert.equal(w.player.lift,null);
});

test('铁砧和祭坛实际增加命中伤害，45 秒到期恢复原值',()=>{
  const strike=(time,forged,altar)=>{
    const w=layeredRuntime([]);w.space={structures:[]};w.time=time;
    Object.assign(w.player,{x:10,y:10,weapon:'balanced',forgedSwordUntil:forged?45:0,
      enchant:{element:'ice',until:60},altarBoon:{element:'ice',until:altar?45:0}});
    const enemy={id:'guard',kind:'rusher',elite:true,hp:100,x:11,y:10,z:0,surfaceId:'terrain',layer:'ground'};
    w.enemies=[enemy];swordAttack(w,{x:1,y:0});return 100-enemy.hp;
  };
  const base=strike(10,false,false);
  assert.ok(base>4);assert.equal(strike(10,true,false),base*1.25);
  assert.ok(Math.abs(strike(10,false,true)-base-.8)<1e-9);
  assert.equal(strike(45,true,true),base);
});

test('选门检查点失败时路线与收益一同回滚，可以原门重试',t=>{
  const game=gameFor(t);game.setDifficulty('standard');game.startMission('R',{gauntlet:true});
  game.runtime.enemies.forEach(e=>e.hp=0);game.tick(1/30);
  const door=game.runtime.props.find(e=>e.portal&&e.portalOption.rewardType!=='relic');
  Object.assign(game.runtime.player,{x:door.x,y:door.y+1,z:door.z,surfaceId:door.surfaceId});game.save();
  const before=structuredClone(game.profile.state),checkpoint=game.store.checkpoint;
  game.store.checkpoint=()=>{throw new Error('模拟存档失败');};
  try{assert.throws(()=>game.activate(),/模拟存档失败/);}finally{game.store.checkpoint=checkpoint;}
  assert.deepEqual(game.profile.state,before);assert.equal(game.runtime.mission.roomIndex,0);
  assert.equal(game.nearby().id,door.id);game.activate();assert.equal(game.runtime.mission.roomIndex,1);
  assert.equal(game.profile.state.researchPoints-before.researchPoints,0);
  assert.equal(game.profile.state.salvage-before.salvage,door.portalOption.rewardType==='research'?20:door.portalOption.rewardType==='salvage'?18:0);
});

test('宿敌休眠时仍封锁核心，异区击破、区块卸载与读档后仍保持肃清',t=>{
  const game=gameFor(t,true);game.create('A','驻守测试',seed,'',opts);
  const w=game.runtime,core=w.props.find(e=>e.kind==='beacon');
  core.encounter={kind:'defector',state:'active',defectorId:'guard-away'};
  const guard={id:'guard-away',kind:'defector',encounterBeaconId:core.id,x:90,y:12,z:0,hp:20,maxHp:20,surfaceId:'terrain',layer:'ground'};
  w.enemies.push(guard);game.save();
  Object.assign(w.player,{x:90,y:12});game.syncChunks();
  Object.assign(w.player,{x:16,y:29});game.syncChunks();
  game.setInput({});game.tick(.05);
  assert.equal(w.props.find(e=>e.id===core.id).encounter.state,'active');
  Object.assign(w.player,{x:90,y:12});game.syncChunks();w.enemies.find(e=>e.id===guard.id).hp=0;
  Object.assign(w.player,{x:16,y:29});game.syncChunks();game.save();
  const resumed=new StreamingWorld(game.store);
  assert.equal(resumed.runtime.props.find(e=>e.id===core.id).encounter.state,'cleared');
});

test('Raid 入口显式切换七房模式，无参入口保留三遗迹', () => {
  const store = new WorldStore(':memory:');
  try {
    const game = new StreamingWorld(store, { startTier: 3 });
    game.profile.change('fixture', '已通过 T5', p => { p.trials.T5 = { cleared: true }; });
    game.startMission('R');
    assert.deepEqual(game.runtime.mission.nodes, ['ground', 'upper', 'basement']);
    assert.equal(game.snapshot().world.ruinWaypoints.length, 3);
    assert.ok(!game.runtime.space.arenaBounds);
    game.camp();
    game.startMission('R', { gauntlet: true });
    const state = game.snapshot();
    assert.equal(state.mission.gauntlet, true);
    assert.equal(state.mission.roomIndex, 0);
    assert.equal(state.mission.totalRooms, 7);
    assert.equal(state.mission.rooms.length, 7);
    assert.ok(state.mission.rooms[5].doubleWave);
    assert.match(state.mission.rooms[6].templateId, /^boss-/);
    assert.equal(state.world.ruinWaypoints.length, 0);
    assert.deepEqual(state.space.arenaBounds, state.space.structures[0].bounds);
    assert.equal(state.combat.props.filter(e => e.portal).length, 2);
    assert.ok(state.combat.props.filter(e => e.portal).every(e => !e.active));
  } finally { store.close(); }
});

test('七房实机接口串行推进，封印、收益、换房与读档、精锐双波及最终结算', async t => {
  const { createGauntletMission } = await import('../src/raid-gauntlet.mjs');
  const { registerWorldSystems } = await import('../src/world.mjs');
  const { listSimSystems, unregisterSimSystem } = await import('../src/sim-hooks.mjs');
  const { moveOnSurfaces } = await import('../src/space.mjs');
  const before = new Set(listSimSystems().map(system => system.id));
  registerWorldSystems();
  for (const system of listSimSystems()) if (!before.has(system.id)) t.after(() => unregisterSimSystem(system.id));
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  let game = new StreamingWorld(store, { startTier: 3 });
  game.setDifficulty('standard');
  const seed = 'raid-walk-1';
  store.createWorld('R', '随机区域行动', seed, 'raid', 'greywood-layers-2');
  game.enter('R', { mission: createGauntletMission(seed) });

  const use = entity => {
    assert.ok(entity);
    Object.assign(game.runtime.player, { x: entity.x, y: entity.y + 1.1, z: entity.z,
      surfaceId: entity.surfaceId, layer: entity.layer });
    assert.equal(game.nearby()?.id, entity.id);
    game.activate();
  };
  const defeatWave = () => {
    for (const enemy of game.runtime.enemies) enemy.hp = 0;
    game.tick(1 / 30);
  };
  for (let i = 0; i < game.runtime.mission.totalRooms; i++) {
    const w = game.runtime, m = w.mission, room = m.rooms[i], p = w.player;
    const structure = w.space.structures[0];
    assert.equal(m.roomIndex, i);
    assert.equal(structure.id, room.layoutId);
    assert.deepEqual(w.space.arenaBounds, structure.bounds);
    const doors = w.props.filter(e => e.portal);
    if (!room.eventKind && i < m.totalRooms - 1) {
      use(doors[0]);
      assert.equal(m.roomIndex, i);
      assert.ok(doors.every(e => !e.active));
    }
    if (room.doubleWave) {
      // 从楼梯前走上长廊。
      const flight = structure.links[0];
      Object.assign(p, flight.start, { y: flight.start.y + .8 });
      moveOnSurfaces(w.space, p, 0, flight.end.y - p.y - .8, .3, w.props);
      assert.equal(p.surfaceId, flight.to);
      assert.equal(p.z, flight.end.z);
    }
    if (room.eventKind === 'fountain') {
      const spring = w.props.find(e => e.raidSpring), hp = p.maxHp, mana = p.maxMana;
      p.hp = 10; p.mana = 10;
      use(spring);
      assert.equal(p.hp, 10 + hp * .4);
      assert.equal(p.mana, 10 + mana * .6);
      assert.ok(spring.active);
      assert.ok(w.props.some(e => e.challengeChest));
    }
    if (room.doubleWave) {
      defeatWave();
      assert.equal(room.wave, 2);
      assert.ok(w.enemies.some(e => e.elite && e.hp > 0));
      assert.ok(doors.every(e => !e.active));
    }
    if (i === m.totalRooms - 1) {
      use(w.props.find(e => e.raidCore));
      assert.ok(!m.completed);
      assert.equal(w.enemies.filter(e => e.kind === 'defector' && e.boss).length, 1);
    }
    const countBeforeClear = game.profile.state.relics.pendingChoices.length;
    defeatWave();
    assert.ok(room.cleared);
    if (room.doubleWave) assert.equal(game.profile.state.relics.pendingChoices.length, countBeforeClear + 1);
    if (i === m.totalRooms - 1) {
      const rp = game.profile.state.researchPoints, salvage = game.profile.state.salvage;
      use(w.props.find(e => e.raidCore));
      assert.ok(m.completed && m.settled);
      assert.equal(game.profile.state.researchPoints - rp, 20);
      assert.equal(game.profile.state.salvage - salvage, 25);
      assert.equal(game.profile.state.tier, 4);
      assert.equal(game.profile.state.raid.fullRestores, 1);
      assert.equal(game.profile.state.raid.bestNodes, 3);
      game.camp();
      assert.equal(game.profile.state.raid.runs, 1);
      assert.equal(game.profile.state.raid.successes, 1);
      break;
    }
    assert.equal(doors.length, room.rewardPreview.length);
    assert.ok(doors.every(e => e.active));
    if (i === 1) {
      game.save();
      game = new StreamingWorld(store);
      assert.equal(game.runtime.mission.roomIndex, i);
      assert.equal(game.runtime.space.structures[0].id, room.layoutId);
      assert.ok(game.runtime.props.filter(e => e.portal).every(e => e.active));
      assert.ok(game.runtime.enemies.every(e => e.hp === 0));
    }
    const live = game.runtime, player = live.player;
    const available = live.props.filter(e => e.portal);
    const door = available.find(e => e.portalOption.eventKind === 'fountain') || available.at(-1);
    const option = door.portalOption, reward = option.rewardType;
    const rp = game.profile.state.researchPoints, salvage = game.profile.state.salvage;
    const choices = game.profile.state.relics.pendingChoices.length;
    const movementEpoch = game.movementState().epoch;
    player.hp = 20; player.mana = 20;
    const skills = structuredClone(live.skills), bonuses = structuredClone(player.bonuses);
    player.dashRechargeAt = live.time + 4;
    const cooldown = player.dashRechargeAt;
    const follower = { id: 'test-patrol', kind: 'companion', hp: 36, cooldownUntil: live.time + 8 };
    live.companions = [follower];
    live.projectiles.push({ id: 'old-room-shot', x: player.x, y: player.y });
    live.fields.push({ id: 'old-room-field', x: player.x, y: player.y });
    use(door);
    assert.notEqual(game.movementState().epoch, movementEpoch);
    assert.equal(live.mission.roomIndex, i + 1);
    for (const key of ['templateId','roomName','goal','encounterType','variantId','layoutId'])
      assert.equal(live.mission.rooms[i+1][key], option[key]);
    assert.equal(live.projectiles.length, 0);
    assert.equal(live.fields.length, 0);
    assert.deepEqual(live.skills, skills);
    assert.deepEqual(player.bonuses, bonuses);
    assert.equal(player.dashRechargeAt, cooldown);
    assert.ok(Math.hypot(follower.x - player.x, follower.y - player.y) < 2);
    assert.equal(follower.hp, 36);
    assert.equal(player.surfaceId, live.space.structures[0].spawn.surfaceId);
    assert.ok(!live.props.some(e => e.id.startsWith(structure.id + ':')));
    assert.equal(game.profile.state.researchPoints - rp, reward === 'research' ? 10 : 0);
    assert.equal(game.profile.state.salvage - salvage, reward === 'salvage' ? 18 : 0);
    assert.equal(game.profile.state.relics.pendingChoices.length - choices, reward === 'relic' ? 1 : 0);
    assert.equal(player.hp, 20 + (reward === 'salvage' ? 30 : 0));
    assert.equal(player.mana, 20 + (reward === 'salvage' ? 40 : 0));
  }
});
