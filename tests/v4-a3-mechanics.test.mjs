import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeWorld, cast, damage, move, wall, lineClear, fx } from '../world.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld, registerWorldSystems } from '../src/world.mjs';
import { listSimSystems, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { validateTrialReachability, validateStructureReachability } from '../src/pieces.mjs';
import { isSolidObstacle } from '../src/space.mjs';
import { createSpellExecutor } from '../src/spell-ops.mjs';
import { TRIAL_MANUALS, trialManualsFor, stepTrialFeatures } from '../src/trial-manuals.mjs';
import { ECONOMY } from '../src/economy.mjs';
import { startTestServer, stopTestChild } from './verify-process.mjs';

const at = (surfaceId, x, y = 2) => ({ x, y, z: 0, surfaceId, layer: 'ground' });
const floor = (id, left, right) => ({ id, rect: [left,0,right,4], z: 0, layer: 'ground', holes: [], walkable: true });
function courtyard() {
  return {
    surfaces: [floor('start',0,4),floor('bank',6,10),floor('inner',10,14)], walls: [], terrainHoles: [[4,0,6,4]],
    spawn: at('start',2), links: [
      { id:'door', kind:'door', from:'bank', to:'inner', start:at('bank',10), end:at('inner',10), gateId:'gate' },
      { id:'gap', kind:'gap', from:'start', to:'bank', start:at('start',4), end:at('bank',6), requires:'space', minTier:2 },
    ],
    anchors: [
      { id:'gate', kind:'bridge-gate', ...at('inner',10.5) },
      { id:'pad', kind:'plant-pad', unlockGateId:'gate', ...at('bank',8) },
      { id:'inner-beacon', kind:'beacon', ...at('inner',12) },
    ],
  };
}
function registerSystems(t) {
  const before = new Set(listSimSystems().map(s => s.id));
  registerWorldSystems();
  for (const s of listSimSystems()) if (!before.has(s.id)) t.after(() => unregisterSimSystem(s.id));
}
function trial(id = 'T1') {
  const w = makeWorld();
  Object.assign(w, { mission:{kind:'trial',id}, paused:false, defeated:false, props:[], enemies:[], companions:[], effects:[], space:{structures:[courtyard()]} });
  Object.assign(w.player, at('start',2), {tier:3});
  return w;
}
test('断崖和相邻桥门均需解锁，锁后的压板无法从门前触及', () => {
  const s = courtyard();
  const check = (tier, abilities) => validateTrialReachability(s, {tier, abilities});
  assert.throws(() => validateStructureReachability(s), /inner-beacon.*纯步行/);
  for (const [tier, abilities] of [[1,['space','plant']],[3,[]],[3,['space']],[2,['space','plant']]])
    assert.throws(() => check(tier, abilities), /信标 inner-beacon.*不可达/);
  const result = check(3,['plant','space']);
  assert.equal(result.ok,true);
  assert.deepEqual([...result.walkReached],['start']);
  assert.deepEqual(result.abilityReached,new Set(['start','bank','inner']));
  Object.assign(s.anchors[1], at('inner',12));
  assert.throws(() => check(3,['plant','space']), /inner-beacon/);
  s.links[1].end.x = NaN;
  assert.throws(() => check(3,['plant','space']), /gap.*端点/);
});

test('dash 预扫在断崖和实墙前整段跳过，blink 只带存活的异面伙伴落地', () => {
  const w = trial('T3'), p = w.player;
  const caster = {kind:'hero',team:'hero',tier:2};
  const active = {id:'a',caster,power:30,operations:0};
  const apply = createSpellExecutor({ resolveCasterEntity: () => p, wall, lineClear, move, fx });
  const shift = (x, mode) => apply(w,active,[{type:'shift',mode,x,y:2}],{type:'cast'});
  const mana = p.mana;
  shift(7,'dash');
  assert.deepEqual([p.x,p.y,p.mana,active.power,active.operations,active.shifts,w.effects.length],[2,2,mana,30,0,0,0]);
  const wallStructure = courtyard();
  wallStructure.walls.push({id:'wall',kind:'wall',rect:[2.5,0,2.6,4],z1:0,z2:3});
  w.space.structures = [wallStructure];
  shift(3.5,'dash');
  assert.deepEqual([p.x,p.mana,active.power,active.shifts,w.effects.length],[2,mana,30,0,0]);
  w.space.structures = [courtyard()];
  shift(3,'dash');
  assert.ok(Math.abs(p.x-3)<1e-8);
  assert.equal(active.power,30-4.8);
  const companion = {id:'c',hp:8,nav:{},...at('start',1.5)};
  w.companions = [companion,{...companion,id:'dead',hp:0},{...companion,id:'there',...at('bank',9)}];
  w.props.push({kind:'rock',...at('bank',6.2),radius:.35});
  shift(7,'blink');
  assert.equal(p.surfaceId,'bank');
  assert.deepEqual([companion.x,companion.z,companion.layer,companion.surfaceId,companion.nav],[7.8,p.z,p.layer,p.surfaceId,undefined]);
  assert.equal(w.companions[1].surfaceId,'start');
  assert.equal(w.companions[2].x,9);
});

test('导雷桩、冰罐、蚀痕、压板与当层共鸣分别驱动试炼机关', t => {
  registerSystems(t);
  const w = trial('T5');
  const gate = id => ({id,kind:'bridge-gate',...at('start',1)});
  const [a,b,c,d,other] = ['a','b','c','d','other'].map(gate);
  Object.assign(d,{requiresResonance:true});
  Object.assign(other,{requiresResonance:true,layer:'upper'});
  const rod = {id:'rod',kind:'lightning-rod',unlockGateId:'a',hp:50,...at('start',2)};
  const jar = {id:'jar',kind:'frost-jar',hp:0,...at('start',2)};
  const core = {id:'core',kind:'shadow-core',unlockGateId:'b',hp:25,...at('start',2)};
  const e = {id:'e',kind:'rusher',hp:60,windup:8,rush:6,...at('start',3)};
  w.enemies = [e,{...e,id:'up',z:4}];
  w.props = [a,b,c,d,other,rod,jar,core,{id:'pad',kind:'plant-pad',unlockGateId:'c'}];
  assert.ok(isSolidObstacle(a));
  damage(w,rod,1,{element:'fire'});
  assert.ok(isSolidObstacle(a));
  damage(w,rod,1,{element:'lightning'});
  assert.equal(a.unlocked,true);
  assert.equal(isSolidObstacle(a),false);
  damage(w,rod,1,{element:'lightning'});
  assert.deepEqual(w.enemies.map(e=>e.hp),[46,60]);
  damage(w,core,100,{element:'fire'});
  w.ext={unlockedPads:{pad:true}};
  stepTrialFeatures(w,.1);
  assert.equal(core.hp,25);
  assert.ok(isSolidObstacle(b));
  assert.deepEqual([jar.shattered,e.freezeUntil,e.windup,e.rush],[true,w.time+2,0,0]);
  assert.equal(w.enemies[1].freezeUntil,undefined);
  assert.equal(w.effects.filter(f=>f.kind==='burst'&&f.element==='ice').length,1);
  assert.ok(c.unlocked);
  damage(w,core,25,{element:'shadow'});
  stepTrialFeatures(w,.1);
  assert.equal(core.broken,true);
  assert.equal(isSolidObstacle(b),false);
  const spell = {id:'pair',name:'共鸣',manaCost:5,cooldown:0,duration:1,source:"function step(){return {ops:[{type:'end'}],memory:{}};}"};
  w.skills = [{...spell,element:'ice',slot:'q'},{...spell,id:'pair2',element:'lightning',slot:'e'}];
  cast(w,'q',{x:1,y:0});
  assert.equal(w.ext.resonanceFloors,undefined);
  cast(w,'e',{x:1,y:0});
  stepTrialFeatures(w,.1);
  assert.ok(w.props.find(p=>p.id==='d').unlocked);
  assert.ok(isSolidObstacle(w.props.find(p=>p.id==='other')));
  w.mission.id='T2';
  const guard = {...e,id:'outpost:guard-upper',hp:100};
  w.enemies=[guard];
  damage(w,guard,4,{kind:'fall'});
  assert.equal(guard.hp,0);
});

test('石碑驻留十秒后高亮，F 轮换并施法，借用不会写入 SQLite', t => {
  const dir = mkdtempSync(join(tmpdir(),'ashwood-stele-'));
  const path = join(dir,'worlds.sqlite');
  let store = new WorldStore(path), game = new StreamingWorld(store,{startTier:1,emptyLibrary:true});
  t.after(()=>{game.cancelInspections();store.close();rmSync(dir,{recursive:true,force:true});});
  game.startMission('T1');
  const w=game.runtime;
  const stele = {id:'trial-stele-test',kind:'trial-stele',...at('terrain',w.player.x+.7,w.player.y)};
  w.props.push(stele);
  assert.equal(game.nearby().id,stele.id);
  assert.equal(trialManualsFor('T1',stele).length,2);
  assert.equal(trialManualsFor('T1',{element:'lightning'})[0].slotHint,'q');
  for(let i=0;i<99;i++){game.setInput({});game.tick(.1);}
  assert.ok(!stele.highlightHint);
  game.setInput({});game.tick(.1);
  assert.ok(stele.highlightHint);
  game.activate();
  assert.equal(w.player.borrowed.skillId,TRIAL_MANUALS[0].id);
  game.activate();
  const borrowed=w.player.borrowed;
  assert.equal(borrowed.skillId,TRIAL_MANUALS[1].id);
  assert.notEqual(borrowed.skill,TRIAL_MANUALS[1]);
  assert.equal(borrowed.until,w.time+180);
  assert.equal(borrowed.slot,'borrowed');
  assert.equal(game.cast('borrowed',{x:w.player.x+2,y:w.player.y}),true);
  assert.equal(w.stats.abilityCasts,1);
  assert.ok(w.effects.some(f=>f.kind==='beam' && f.abilityId===borrowed.skillId));
  assert.equal(game.library.length,0);
  function assertClean() {
    for(const table of ['worlds','profile']) assert.doesNotMatch(store.db.prepare('SELECT state FROM '+table).get().state,/"borrowed"\s*:/);
  }
  game.save();assertClean();
  game.cancelInspections();store.close();store=new WorldStore(path);game=new StreamingWorld(store);
  assert.equal(game.runtime.player.borrowed,undefined);
  game.activate();
  const player=game.runtime.player;
  assert.ok(player.borrowed);game.camp();
  assert.equal(player.borrowed,undefined);assertClean();
});

test('POST adopt-manual 扣费并持久刻录，重试幂等且检查前置', async t => {
  const dir=mkdtempSync(join(tmpdir(),'ashwood-adopt-'));
  let server;
  t.after(async()=>{await stopTestChild(server?.child);rmSync(dir,{recursive:true,force:true});});
  server=await startTestServer(dir,{ASHWOOD_START_TIER:'1',ASHWOOD_EMPTY_LIBRARY:'1'});
  const post=manualId=>fetch(server.base+'/api/adopt-manual',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({manualId})});
  const state=async()=>(await fetch(server.base+'/api/state')).json();
  const before=(await state()).profile.researchPoints;
  assert.equal((await post('missing')).status,400);
  assert.equal((await post('manual-t4-shadow-pierce')).status,400);
  const id=TRIAL_MANUALS[0].id;
  assert.deepEqual(await Promise.all([post(id),post(id)].map(async r=>(await r).status)),[200,200]);
  await stopTestChild(server.child);server=await startTestServer(dir);
  const after=await state();
  assert.equal(after.profile.researchPoints,before-ECONOMY.researchCost.create);
  assert.deepEqual(after.library.map(m=>m.id),[id]);
});

test('升降机关必须位于可达的起点，风术可独立接通升降', () => {
  const s=courtyard();
  const head={...floor('upper',0,4),z:4,layer:'upper'};
  const landing={...at('upper',2),z:4,layer:'upper'};
  const turbine={id:'wind',kind:'wind-turbine',updraft:{targetSurfaceId:'upper'},...at('start',2)};
  s.surfaces.push(head);
  s.links=[{id:'lift',kind:'lift',from:'start',to:'upper',start:at('start',2),end:landing,landing}];
  s.anchors=[{id:'high',kind:'beacon',...landing},turbine];
  const reachable=validateTrialReachability(s);
  assert.ok(!reachable.walkReached.has('upper'));
  assert.ok(reachable.abilityReached.has('upper'));
  Object.assign(turbine,at('bank',8));
  assert.throws(()=>validateTrialReachability(s),/信标 high/);
  assert.ok(validateTrialReachability(s,{abilities:['wind']}).abilityReached.has('upper'));
});

test('借用到期恢复原槽，已解锁四阶的工坊免费刻录', t => {
  const store=new WorldStore(':memory:'), game=new StreamingWorld(store,{startTier:4,emptyLibrary:true});
  t.after(()=>{game.cancelInspections();store.close();});
  const before=game.profile.state.researchPoints;
  const original=game.adoptTrialManual(TRIAL_MANUALS[0].id);
  assert.equal(game.profile.state.researchPoints,before);
  game.equip(original.id,'q');game.startMission('T1');
  const w=game.runtime;
  w.props.push({id:'stele',kind:'trial-stele',manualIds:[TRIAL_MANUALS[1].id],...at('terrain',w.player.x+.5,w.player.y)});
  game.activate();
  assert.notEqual(w.player.borrowed.skillId,original.id);
  // 借用期间原有 Q 槽仍施放自备法术，绝不被覆盖；V/borrowed 键施放借用秘典。
  game.cast('q',{x:w.player.x+2,y:w.player.y});
  assert.equal(w.active.at(-1).skillId,original.id);
  game.cast('borrowed',{x:w.player.x+2,y:w.player.y});
  assert.equal(w.active.at(-1).skillId,TRIAL_MANUALS[1].id);
  w.time=w.player.borrowed.until;
  assert.equal(game.cast('borrowed',{x:w.player.x+2,y:w.player.y}),true);
  assert.match(game.message,/尚未借用制式秘典/);
  stepTrialFeatures(w,.1);
  assert.equal(w.player.borrowed,undefined);
});
