import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, stepWorld, damage, move, swordAttack, action } from '../world.mjs';
import * as nemesis from '../src/nemesis.mjs';
import { registerMonsterAffixesSystem, unregisterMonsterAffixesSystem, rollMonsterAffixes, AFFIX_CATALOG } from '../src/monster-affixes.mjs';
import { queuePrismRefract, stepMechanisms } from '../src/mechanisms.mjs';

import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, openSync, closeSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARCHETYPES } from '../src/monster-affixes.mjs';
import { DIFFICULTIES, ECONOMY } from '../src/economy.mjs';
import { Profile } from '../src/profile.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { registerEvolutionSystem, recordCombatTelemetry, summarizeTelemetry } from '../src/evolution.mjs';
import { unregisterSimSystem } from '../src/sim-hooks.mjs';
import { generateChunk, GENERATOR_VERSION_V3 } from '../src/generator.mjs';
import { createGauntletMission, gauntletChunk, stepGauntlet } from '../src/raid-gauntlet.mjs';
import { checkBeaconGate } from '../src/encounters.mjs';
import { buildEnemyModel } from '../public/models.mjs';

function nemesisArena(extra = {}) {
  const w = makeWorld(4321);
  Object.assign(w, { paused:false, started:true, enemies:[], props:[], items:[], camp:{x:-100,y:-100}, space:{structures:[]} });
  w.grid.walls = [];
  Object.assign(w.player, {x:10, y:10, z:0, surfaceId:'terrain', layer:'ground', tier:2});
  const skill = {id:'stage4-ice', name:'玄冰回响', description:'冰环', tier:2, manaCost:60, cooldown:5,
    duration:.1, element:'ice', previewRadius:1, source:`function step(view,event,memory){return {ops:event.type==='cast'?[
      {type:'burst',x:view.target.x,y:view.target.y,radius:.6,damage:18,impulse:-3,element:'ice'},
      {type:'field',x:view.target.x+.4,y:view.target.y,radius:1,damage:5,duration:4,pull:4,element:'plant'},
      {type:'projectile',tag:'late',vx:view.aim.x*2,vy:view.aim.y*2,damage:14,life:4,element:'ice'}]:[],memory};}`};
  const e = {id:'stage4-defector',kind:'defector',name:'灰林叛逃者',team:'enemy', hp:180,maxHp:180,
    x:16,y:10,z:0,surfaceId:'terrain',layer:'ground',homeX:16,homeY:10,homeZ:0,homeSurfaceId:'terrain',
    tacticalMode:true,sampledSpells:[skill],...extra};
  w.enemies.push(e);
  return {w,e,skill};
}

test('宿敌入场、首批区块及后续加载共用本地库，重载保留抽样', () => {
  const {w,e,skill}=nemesisArena();
  delete e.sampledSpells; delete e.tacticalMode;
  nemesis.onChunkLoad(w);
  nemesis.onEnter(w,{library:[skill]});
  const late={...e,id:'late'};
  delete late.sampledSpells; delete late.tacticalMode;
  w.enemies.push(late); nemesis.onChunkLoad(w);
  for (const mob of [e,late]) {
    assert.equal(mob.tacticalMode,true); assert.deepEqual(mob.sampledSpells.map(s=>s.id),[skill.id]);
  }
  const restored=structuredClone(late);
  w.enemies=[restored]; nemesis.onChunkLoad(w);
  assert.deepEqual(restored.sampledSpells, late.sampledSpells);
});

test('宿敌近战距离外切向环绕并换向，远距离以3.4米每秒追击', () => {
  const {w,e}=nemesisArena({cooldownUntil:100,boltCooldownUntil:100});
  const beforeY=e.y;
  nemesis.step(w,.05);
  assert.ok(Math.abs(e.y-beforeY)>.1); assert.ok(Math.abs(e.x-16)<1e-8);
  w.time=2.45;const prevY=e.y; nemesis.step(w,.05);
  assert.ok((e.y-prevY)*(prevY-beforeY)<0);
  Object.assign(e,{x:23,y:10}); w.time+=.05; nemesis.step(w,.05);
  assert.ok(Math.abs(e.x-22.83)<1e-8);
});

test('宿敌只在同层贴脸闪现；原地震退限距，冷却与硬控阻止再次发动', () => {
  const {w,e}=nemesisArena({x:12,windup:1,cooldownUntil:100,boltCooldownUntil:100});
  nemesis.step(w,.05);
  assert.ok(Math.abs(e.x-16.5)<1e-8);
  assert.ok(Math.abs(w.player.x-8.6)<1e-8);
  assert.equal(w.player.hp,92); assert.equal(e.windup,0); assert.equal(e.blinkUntil,6.5);
  assert.ok(w.effects.some(f=>f.kind==='burst'&&f.radius===2.2&&f.x===12&&f.y===10));
  e.x=w.player.x+1; w.time=.5; nemesis.step(w,0); assert.equal(w.player.hp,92); assert.equal(e.blinkUntil,6.5);
  w.time=7; e.stunUntil=8; nemesis.step(w,0); assert.equal(e.blinkUntil,6.5);
  w.time=8.1; e.z=4; e.surfaceId='upper'; nemesis.step(w,0); assert.equal(e.blinkUntil,6.5);
});

test('宿敌快弹先抬手0.38秒，发出三条9.5米每秒的奥术弹道', () => {
  const {w,e}=nemesisArena({cooldownUntil:100});
  nemesis.step(w,0); assert.equal(e.windup,.38); assert.equal(w.projectiles.length,0);
  w.time=.379; nemesis.step(w,0); assert.equal(w.projectiles.length,0);
  w.time=.38; nemesis.step(w,0); assert.equal(w.projectiles.length,3);
  const angles=w.projectiles.map(p=>{
    assert.equal(p.tag,'arc'); assert.equal(p.damage,5); assert.equal(p.element,'ice');
    assert.ok(Math.abs(Math.hypot(p.vx,p.vy)-9.5)<1e-8);
    return Math.atan2(-p.vy,-p.vx);
  }).sort((a,b)=>a-b);
  for (const [i,angle] of [-.18,0,.18].entries()) assert.ok(Math.abs(angles[i]-angle)<1e-8);
  assert.ok(Math.abs(e.boltCooldownUntil-2.58)<1e-8);
  w.time=2; nemesis.step(w,0); assert.equal(e.windup,0);assert.equal(w.projectiles.length,3);
});

test('一秒大招按速度提前0.45秒，限制2.6米；静止与无支撑落点回归当前位置', () => {
  for (const [vx,expectedX] of [[0,10],[.2,10.01],[2,11],[10,13.1]]) {
    const {w,e}=nemesisArena({cooldownUntil:100,boltCooldownUntil:100});
    nemesis.step(w,0); w.time=.05; w.player.x+=vx*.05; e.cooldownUntil=0; nemesis.step(w,0);
    assert.ok(Math.abs(e.telegraphTarget.x-expectedX)<1e-8); assert.equal(e.telegraphTarget.y,10);
    assert.equal(e.telegraphUntil-w.time,1);
  }
  const {w,e}=nemesisArena({cooldownUntil:2,boltCooldownUntil:2});
  w.space.arenaBounds=[0,0,18,10.8]; nemesis.step(w,0);
  w.time=.05;w.player.y+=.2;e.cooldownUntil=0;nemesis.step(w,0);
  assert.equal(e.telegraphTarget.y,10.2);
});

test('战术宿敌一次大招多段合计封顶22，不给玩家施加硬控', t => {
  nemesis.registerNemesisSystem();
  t.after(()=>nemesis.unregisterNemesisSystem());
  const {w}=nemesisArena({boltCooldownUntil:100});
  for (let i=0;i<105;i++) stepWorld(w,{},.05);
  const ledger=Object.values(w.ext.heroDamageByCast);
  assert.deepEqual(ledger,[22]); assert.equal(w.stats.damageTaken,22);
  assert.deepEqual([w.player.x,w.player.y],[10,10]);
  for (const key of ['rootUntil','freezeUntil','stunUntil']) assert.equal(w.player[key]??0,0);
});

function monsterArena(extra = {}) {
  const {w} = nemesisArena();
  const e = {id:'stage4-enemy', kind:'rusher', name:'战术守卫', team:'enemy', hp:76, maxHp:76,
    x:13, y:10, z:0, surfaceId:'terrain', layer:'ground', homeX:13, homeY:10, homeZ:0,
    cooldown:100, windup:0, rush:0, ...extra};
  w.enemies=[e];
  return {w,e};
}

function affixSystem(t) {
  t.after(unregisterMonsterAffixesSystem);
  return registerMonsterAffixesSystem();
}

function finiteState(value) {
  if (typeof value==='number') assert.ok(Number.isFinite(value), '战斗状态必须是有限数值');
  if (value && typeof value==='object') Object.values(value).forEach(finiteState);
}

function nearNumber(actual, expected) {
  assert.ok(Math.abs(actual-expected)<1e-7, `实际 ${actual}，期望 ${expected}`);
}

function friend(id, x, y, z=0) {
  return {id, kind:'companion', team:'hero', x, y, z, hp:40, maxHp:40,
    surfaceId:z?'upper':'terrain', layer:z?'upper':'ground'};
}

test('塔盾正面减免七成弹道并拒绝击退，侧后方可正常造成伤害与位移',()=>{
  const {w,e}=monsterArena({archetype:'shieldbearer',faceX:-1,faceY:0});
  for(const [dx,dy,dz,loss] of [[-3,0,0,3],[3,0,0,10],[0,3,0,10],[-.1,0,4,10]]){
    const hp=e.hp;
    damage(w,e,10,{team:'hero',kind:'projectile',origin:{x:e.x+dx,y:e.y+dy,z:dz}});
    nearNumber(hp-e.hp,loss);
  }
  const x=e.x;
  move(w,e,1,0);assert.equal(e.x,x);
  move(w,e,-1,0);nearNumber(e.x,x-1);
  const hp=e.hp;damage(w,e,5,{team:'hero'});assert.equal(hp-e.hp,5);
});

test('真实重剑第三击、棱镜折射、过载与26点爆发分别破盾三秒，破盾后增伤四分之一',()=>{
  for(const kind of ['greatsword','refract','overcharged','heavy']){
    const {w,e}=monsterArena({archetype:'shieldbearer',faceX:-1,faceY:0,x:11.6,hp:200,maxHp:200});
    if(kind==='greatsword'){
      Object.assign(w.player,{weapon:'greatsword',comboStep:2,comboUntil:1,upgrades:{swordFinisher:1}});
      swordAttack(w,{x:1,y:0,targetX:e.x,targetY:e.y});
      assert.ok(w.effects.some(f=>f.kind==='slash'&&f.finisherKind==='earth-shatter'));
    }else if(kind==='refract'){
      const prism={id:'stage4-prism',kind:'refract-prism',x:11,y:10,z:0,layer:'ground',surfaceId:'terrain'};
      w.props=[prism];assert.ok(queuePrismRefract(w,prism,w.player,{damage:10},{castId:'stage4-prism',element:'space'}));
      w.time=.05;stepMechanisms(w,.05);assert.ok(w.effects.some(f=>f.kind==='refract-beam'));
    }else damage(w,e,kind==='heavy'?26:4,{team:'hero',kind:'projectile',overcharged:kind==='overcharged'});
    nearNumber(e.shieldBrokenUntil,w.time+3);
    const hp=e.hp;damage(w,e,8,{team:'hero',kind:'projectile',origin:w.player});nearNumber(hp-e.hp,10);
    w.time=e.shieldBrokenUntil;const after=e.hp;
    damage(w,e,8,{team:'hero',kind:'projectile',origin:w.player});nearNumber(after-e.hp,2.4);
  }
});

test('孢虫0.75秒预警后自爆，对同层玩家和同伴扣16生命并留4.5秒毒雾',t=>{
  affixSystem(t);
  const {w,e}=monsterArena({archetype:'spore-bomber',x:11.4,hp:30,maxHp:30});
  const ally=friend('near',10.8,10.5),up=friend('up',10.8,10.5,4);
  w.companions=[ally,up];stepWorld(w,{},.05);
  nearNumber(e.fuseUntil,w.time+.75);
  assert.ok(w.effects.some(f=>f.kind==='telegraph'&&f.radius===2.6&&f.until===e.fuseUntil));
  const deadline=e.fuseUntil;w.time=deadline-.06;stepWorld(w,{},.05);assert.equal(e.hp,30);
  stepWorld(w,{},.05);assert.equal(e.hp,0);assert.equal(w.player.hp,84);assert.equal(ally.hp,24);assert.equal(up.hp,40);
  const pool=w.fields.find(f=>f.element==='plant'&&f.team==='enemy');nearNumber(pool.until-pool.start,4.5);
  for(let i=0;i<8;i++)stepWorld(w,{},.05);
  assert.ok(w.player.hp<84);assert.equal(up.hp,40);finiteState(w);
});

test('在孢虫引爆前击杀只引发半径1.8米的小爆',t=>{
  affixSystem(t);
  for(const armed of [true,false]){
    const {w,e}=monsterArena({archetype:'spore-bomber',x:11.2,hp:30,maxHp:30});
    if(armed)stepWorld(w,{},.05);
    damage(w,e,32,{team:'hero'});
    assert.equal(w.player.hp,91);
    assert.equal(w.effects.filter(f=>f.kind==='burst'&&f.radius===1.8).length,1);
    assert.equal(w.fields.length,0);
  }
});

test('织法者以22点织盾替队友吸收伤害、提高移速，其慢球按目标运动连续转向',()=>{
  const {w,e}=monsterArena({archetype:'spell-weaver',kind:'ranger',x:18,hp:44,maxHp:44});
  const ally={...e,id:'front',archetype:null,kind:'rusher',x:16,hp:20,maxHp:76};w.enemies.push(ally);
  stepWorld(w,{},.05);
  assert.equal(ally.wardShield,22);nearNumber(ally.wardHasteUntil,w.time+3);
  nearNumber(e.weaveUntil,w.time+5.5);nearNumber(e.orbUntil,w.time+3.2);
  assert.ok(w.effects.some(f=>f.kind==='beam'&&f.x1===e.x&&f.x2===16));
  damage(w,ally,25,{team:'hero'});assert.equal(ally.hp,17);assert.equal(ally.wardShield,0);
  const beforeX=ally.x;w.player.y=11;stepWorld(w,{},.05);
  nearNumber(Math.hypot(ally.x-beforeX,ally.y-10),1.65*1.25*.05);
  const ball=w.projectiles.find(b=>b.tag==='weaver-orb');
  assert.ok(ball.vy>0);nearNumber(Math.hypot(ball.vx,ball.vy),4);
});

test('按种子、实体ID与层数抽取，两种不同源系可重现，12条词缀均可抽到',()=>{
  const seen=new Set(), pairs=new Set();
  for(let i=0;i<200;i++){
    const options={seed:'stage4',entityId:'enemy-'+i,level:i%6+1};
    const draw=rollMonsterAffixes(options);
    assert.deepEqual(draw,rollMonsterAffixes(options));
    assert.ok(draw.length>=1&&draw.length<=2);
    assert.equal(new Set(draw.map(id=>AFFIX_CATALOG[id].element)).size,draw.length);
    for(const id of draw)seen.add(id);
    pairs.add(draw.join(','));
    assert.equal(rollMonsterAffixes({...options,extraMinAffix:2}).length,2);
  }
  assert.equal(Object.keys(AFFIX_CATALOG).length,12);
  assert.deepEqual([...seen].sort(),Object.keys(AFFIX_CATALOG).sort());assert.ok(pairs.size>12);
});

for(const [id,delay,interval,loss] of [
  ['meteor-ember',.85,5.2,11],['storm-chain',.65,5,9],['prism-mirror',.7,5.5,10],['briar-snare',.9,6,7],
])test(id+' 锁定目标，预警结束时只命中同层范围内的单位',t=>{
  const sys=affixSystem(t),{w,e}=monsterArena({spellAffixes:[id]});
  const ally=friend('ally',9.4,10),flank=friend('flank',10,12.1),up=friend('upper',9.8,10,4);
  w.companions=[ally,flank,up];sys.step(w);
  assert.ok(w.effects.some(f=>f.kind==='telegraph'&&f.until===delay));assert.equal(w.player.hp,100);
  w.time=delay-.001;sys.step(w);assert.equal(w.player.hp,100);
  w.time=delay;sys.step(w);assert.equal(w.player.hp,100-loss);assert.equal(ally.hp,40-loss);assert.equal(up.hp,40);
  assert.equal(flank.hp,id==='storm-chain'?31:40);
  if(id==='briar-snare')nearNumber(w.player.snaredUntil,delay+1.1);
  if(id==='prism-mirror'||id==='storm-chain')assert.ok(w.effects.some(f=>f.kind==='beam'));
  w.time=interval-.001;sys.step(w);assert.equal(w.effects.filter(f=>f.kind==='telegraph').length,1);
  w.time=interval;sys.step(w);assert.equal(w.effects.filter(f=>f.kind==='telegraph').length,2);
  finiteState(w);
});

test('炽焰尾迹要求移动，两道火痕间隔0.6秒；领域在1.8秒内每秒扣5生命',t=>{
  const sys=affixSystem(t),{w,e}=monsterArena({kind:'spore-nest',x:10.2,spellAffixes:['fire-wake']});
  sys.step(w);sys.step(w);assert.equal(w.fields.length,0);
  w.time=.1;e.x+=.2;sys.step(w);
  const f=w.fields[0];nearNumber(f.x,10.2);nearNumber(f.until-f.start,1.8);assert.equal(f.dps,5);
  stepWorld(w,{},.1);nearNumber(w.player.hp,99.5);
  w.time=.69;e.x+=.2;sys.step(w);assert.equal(w.fields.length,1);
  w.time=.7;e.x+=.2;sys.step(w);assert.equal(w.fields.length,2);finiteState(w);
});

test('玄冰新星对近处同层玩家减速1.5秒；齐射三枚冰枪，实际弹道命中',t=>{
  const sys=affixSystem(t),{w,e}=monsterArena({kind:'spore-nest',x:16,spellAffixes:['frost-nova']});
  sys.step(w);assert.equal(w.player.hp,100);e.x=14;
  w.companions.push(friend('upper',10,10,4));sys.step(w);assert.equal(w.player.hp,92);
  nearNumber(w.player.frostSlowUntil,1.5);assert.equal(w.companions[0].hp,40);
  nearNumber(e.affixTimers['frost-novaAt'],5.5);
  e.spellAffixes=['glacial-lance'];w.time=1;sys.step(w);
  const bolts=w.projectiles.filter(b=>b.tag==='glacial-lance');
  assert.equal(bolts.length,3);assert.ok(new Set(bolts.map(b=>b.vy)).size===3);
  assert.ok(bolts.every(b=>b.element==='ice'&&Math.hypot(b.vx,b.vy)>9));
  nearNumber(e.affixTimers['glacial-lanceAt'],5.8);
  for(let i=0;i<10;i++)stepWorld(w,{},.05);
  assert.ok(w.player.hp<92);finiteState(w);
});

test('悬雷法球一边移动一边脉冲扣血；狂岚牵引把玩家向2.5秒风涡中心拉近',t=>{
  const sys=affixSystem(t),{w,e}=monsterArena({kind:'spore-nest',x:11.8,spellAffixes:['thunder-orb']});
  sys.step(w);const orb=w.fields[0];assert.equal(e.affixTimers['thunder-orbAt'],6);const initialX=orb.x;
  for(let i=0;i<28;i++)stepWorld(w,{},.05);
  assert.ok(orb.x<initialX);nearNumber(w.player.hp,88);
  e.spellAffixes=['gale-vortex'];sys.step(w);
  const vortex=w.fields.find(f=>f.element==='wind');assert.ok(vortex);nearNumber(vortex.until-vortex.start,2.5);
  const previous=w.player.x=vortex.x+.8;stepWorld(w,{},.05);
  assert.ok(w.player.x<previous&&w.player.x>=vortex.x);finiteState(w);
});

test('顺风狂躁令同一追击步长增加28%，实际普攻间隔缩短20%',()=>{
  const make=spellAffixes=>monsterArena({kind:'ranger',x:18,spellAffixes,cooldown:0});
  const base=make([]), swift=make(['tailwind-haste']);
  for(const {w,e} of [base,swift]){e.cooldown=100;stepWorld(w,{},.05);}
  nearNumber((18-swift.e.x)/(18-base.e.x),1.28);
  for(const {w,e} of [base,swift]){e.x=16;e.cooldown=0;stepWorld(w,{},.05);w.time=e.windup;stepWorld(w,{},.05);}
  nearNumber((swift.e.cooldown-swift.w.time)/(base.e.cooldown-base.w.time),.8);
  finiteState(swift.w);
});

test('空间折跃在受击后移到3.5米侧翼并留残影，5.5秒内再次受击不动',t=>{
  affixSystem(t);const {w,e}=monsterArena({spellAffixes:['void-blink']});
  damage(w,e,5,{team:'hero'});nearNumber(Math.hypot(e.x-10,e.y-10),3.5);
  nearNumber(e.x,10);assert.equal(e.voidBlinkUntil,5.5);assert.ok(w.effects.some(f=>f.kind==='burst'&&f.x===13));
  const y=e.y;w.time=3;damage(w,e,5,{team:'hero'});nearNumber(e.y,y);
  w.time=5.5;damage(w,e,5,{team:'hero'});assert.ok(Math.abs(e.y-y)>1);finiteState(w);
});

test('暗影幻影被半血或致命伤唤出一次，能协同攻击，6秒到期',t=>{
  affixSystem(t);
  for(const lethal of [false,true]){
    const {w,e}=monsterArena({x:11,spellAffixes:['umbral-echo']});
    damage(w,e,lethal?90:40,{team:'hero'});const echo=w.enemies.find(v=>v!==e);
    assert.ok(echo);assert.ok(echo.hp<10);assert.deepEqual(echo.spellAffixes,[]);nearNumber(echo.echoUntil,6);
    if(!lethal)damage(w,e,99,{team:'hero'});assert.equal(w.enemies.length,2);
    for(let i=0;i<40;i++)stepWorld(w,{},.05);
    assert.ok(w.player.hp<100);
    w.time=5.99;stepWorld(w,{},.05);assert.ok(echo.hp<=0);finiteState(w);
  }
});

test('区块遥测优先本块，再合并八邻块，最后使用全局；易爆脉冲只伤同层一次', t=>{
  const {w}=nemesisArena();
  const system=registerEvolutionSystem({manager:{step(){}}});
  t.after(()=>unregisterSimSystem('evolution'));
  for(const x of [-1,0,1])for(const y of [-1,0,1])if(x||y)
    recordCombatTelemetry(w,x+','+y,{element:'wind',damage:4,distance:6});
  recordCombatTelemetry(w,'8,8',{element:'fire',damage:1000,isMelee:true});
  assert.equal(summarizeTelemetry(w,'0,0').total,32);
  assert.equal(summarizeTelemetry(w,'0,0').dominantElement,'wind');
  assert.equal(summarizeTelemetry(w,'80,80').total,1032);
  recordCombatTelemetry(w,'0,0',{element:'plant',damage:1});
  assert.equal(summarizeTelemetry(w,'0,0').dominantElement,'plant');
  w.companions=[{...w.player,id:'above',z:4,surfaceId:'roof'}, {...w.player,id:'near',x:11}];
  w.ext.volatilePulses=[{...w.player,pulseAt:.8}];
  w.time=.79;system.step(w,.05);assert.equal(w.player.hp,100);
  w.time=.8;system.step(w,.05);assert.equal(w.player.hp,88);
  assert.deepEqual(w.companions.map(c=>c.hp),[100,88]);
  assert.equal(w.ext.volatilePulses.length,0);w.time=1.1;system.step(w,.05);assert.equal(w.player.hp,88);
});

test('四档难度持久化，试炼与回收按档取整，存档恢复保留生命比例和词缀',t=>{
  const store=new WorldStore(':memory:');t.after(()=>store.close());
  const game=new StreamingWorld(store,{startTier:4,emptyLibrary:true});
  assert.equal(game.profile.public().difficulty,'standard');
  assert.equal(Profile.normalize({difficulty:'constructor'}).difficulty,'standard');
  for(const [key,cfg] of Object.entries(DIFFICULTIES)){
    game.setDifficulty(key);
    const profile=new Profile(store);
    assert.equal(profile.public().difficulty,key);
    assert.deepEqual(profile.public().difficulties[key],cfg);
    const before=profile.state.researchPoints, salvage=profile.state.salvage;
    const res=profile.clearTrial('T1','trial-'+key);
    const base=res.first?ECONOMY.rewards.trialFirstClear.T1:ECONOMY.rewards.trialReplay;
    const convertedRp=Math.round(base.rp*cfg.rewardMult);
    const convertedSalvage=convertedRp*2;
    assert.deepEqual(res.reward,{rp:0,salvage:Math.round(base.salvage*cfg.rewardMult)+convertedSalvage,convertedRp,convertedSalvage});
    assert.equal(profile.state.researchPoints,before);
    assert.equal(profile.state.salvage-salvage,res.reward.salvage);
    assert.equal(profile.grant({salvage:13},'salvage','击退守卫').salvage,Math.round(13*cfg.rewardMult));
    game.profile=profile;
    game.startMission('T5');const w=game.runtime, enemy=w.enemies.find(e=>e.archetype);
    assert.equal(w.combatTuning.id,key);assert.ok(enemy);
    assert.equal(enemy.maxHp,Math.round(ARCHETYPES[enemy.archetype].hp*cfg.hpMult));
    assert.ok(enemy.spellAffixes.length>=Math.max(1,cfg.extraMinAffix));
    w.player.hp=100;damage(w,w.player,10,{team:'enemy'});assert.equal(w.player.hp,100-10*cfg.dmgMult);
    enemy.hp=enemy.maxHp*.625;
    const id=enemy.id, hp=enemy.hp, affixes=structuredClone(enemy.spellAffixes);
    game.save();game.camp();game.enter('T5');
    const restored=game.runtime.enemies.find(e=>e.id===id);
    assert.equal(restored.hp,hp);assert.deepEqual(restored.spellAffixes,affixes);
    game.camp();
  }
});

test('默认探索追击提速，四档移速和攻速应用到敌人；原生模拟保持旧参数',()=>{
  function pace(key,kind){
    const {w}=nemesisArena();
    if(key)w.combatTuning={...DIFFICULTIES[key],baseSpeedMult:1.35,baseCooldownMult:.84};
    const e={id:'pace',kind,x:19,y:10,z:0,hp:30,maxHp:30,cooldown:100,homeX:19,homeY:10,spellAffixes:[]};w.enemies=[e];
    stepWorld(w,{},.05);const speed=(19-e.x)/.05;
    Object.assign(e,{x:12,y:10,windup:w.time+.01,attackX:-1,attackY:0,attackZ:0});stepWorld(w,{},.05);
    return [speed,e.cooldown-w.time];
  }
  for(const kind of ['rusher','ranger']){
    const [raw,delay]=pace(null,kind);assert.ok(Math.abs(raw-(kind==='rusher'?1.65:1.1))<1e-8);
    for(const [key,cfg] of Object.entries(DIFFICULTIES)){
      const [speed,interval]=pace(key,kind);
      assert.ok(Math.abs(speed-(kind==='rusher'?2.25:1.65)*1.35*cfg.speedMult)<1e-8);
      assert.ok(Math.abs(interval-delay*.84*cfg.cooldownMult)<1e-8);
    }
  }
});

test('V3 地表、狩猎圈、藏宝坪与破阵房中能遇到战术怪，首领实装本地术式',()=>{
  const found=new Set(),sites=new Set();
  for(let cy=-6;cy<=6;cy++)for(let cx=-6;cx<=6;cx++){
    const chunk=generateChunk('stage4-mix',cx,cy,GENERATOR_VERSION_V3,{worldKind:'persistent'});
    for(const e of chunk.entities)if(e.archetype){
      assert.equal(e.kind,ARCHETYPES[e.archetype].kind);
      if(!e.id.includes('/poi/'))found.add(e.archetype);
      else sites.add(e.id.split('/poi/')[1].split('/')[0]);
    }
  }
  assert.equal(found.size,3);assert.deepEqual([...sites].sort(),['hunt-circle','puzzle-stash']);
  const mission=createGauntletMission('mix'),{skill}=nemesisArena();
  const roles=new Set();
  for(let i=0;i<mission.totalRooms;i++){
    mission.roomIndex=i;
    for(const e of gauntletChunk(mission,i*4,0,[skill]).entities){
      if(e.archetype)roles.add(e.archetype);
      if(e.boss){assert.equal(e.tacticalMode,true);assert.equal(e.sampledSpells[0].id,skill.id);}
    }
  }
  assert.equal(roles.size,3);
});

test('Three.js 槽位替换后塔盾、毒囊、法轮、元素饰件与织盾仍在实体根节点',()=>{
  for(const [archetype,role] of Object.entries(ARCHETYPES)){
    const entity={kind:role.kind,archetype,hp:role.hp,maxHp:role.hp,wardShield:22,shieldBrokenUntil:2,fuseUntil:2,spellAffixes:['fire-wake','prism-mirror']};
    const model=buildEnemyModel(entity,'outpost',1);
    model.remove(model.userData.bodyRoot);
    for(const name of ['源系光环','源系棱晶','织盾球壳',({shieldbearer:'晶石塔盾','spore-bomber':'发光毒囊','spell-weaver':'浮空奥术法轮'})[archetype]])assert.ok(model.getObjectByName(name),name);
    assert.equal(model.getObjectByName('源系棱晶').children.length,2);
    model.updateMatrixWorld();
    model.traverse(o=>assert.ok(o.matrixWorld.elements.every(Number.isFinite)));
    if(archetype==='shieldbearer')assert.ok(model.getObjectByName('玄铁盾面').material.transparent);
  }
});

test('织法追踪球可以用风吹偏，也能被玩家身上的护盾反射并击中敌人',()=>{
  for(const shield of [false,true]){
    const {w,e}=monsterArena({archetype:'spell-weaver',kind:'ranger',x:18});
    stepWorld(w,{},.05);
    const bolt=w.projectiles.find(b=>b.tag==='weaver-orb');
    Object.assign(bolt,{x:10.4,y:10,vx:-4,vy:0});
    if(!shield){
      action(w,{type:'wind'});assert.equal(bolt.turnRate,0);assert.ok(bolt.vx>0);continue;
    }
    Object.assign(w.player,{shield:22,shieldUntil:10});
    stepWorld(w,{},.05);assert.equal(bolt.team,'hero');assert.ok(bolt.vx>0);assert.equal(w.player.hp,100);
    const hp=e.hp;
    for(let i=0;i<44;i++)stepWorld(w,{},.05);
    assert.ok(e.hp<hp);
  }
});

test('已经亮起的引信与陨火预警在施法者被控时仍准点结算',t=>{
  affixSystem(t);
  for(const bomber of [false,true]){
    const {w,e}=monsterArena(bomber?{x:11.3,archetype:'spore-bomber'}:{spellAffixes:['meteor-ember']});
    stepWorld(w,{},.05);
    e.stunUntil=10;
    const warning=w.effects.find(f=>f.kind==='telegraph');
    w.time=warning.until-.04;stepWorld(w,{},.05);
    assert.equal(w.player.hp,bomber?84:89);
  }
});

test('遇敌和房间增援首次快照已应用深渊难度与双系组合',()=>{
  const {w,skill}=nemesisArena();
  w.combatTuning=DIFFICULTIES.abyss;w.enemies=[];
  w.space.structures=[{id:'room',bounds:[0,0,24,24],surfaces:[{id:'floor',rect:[0,0,24,24],z:0,walkable:true}],walls:[],links:[]}];
  for(const kind of ['hold','defector']){
    const core={id:'device-core',kind:'beacon',x:12,y:12,z:0,surfaceId:'floor',encounter:{kind,state:'pending'}};
    checkBeaconGate(w,core,{library:[skill]});
    for(const e of w.enemies){
      assert.equal(e.maxHp,Math.round(e.baseMaxHp*2.25));assert.equal(e.spellAffixes.length,2);
      if(e.kind==='defector')assert.equal(e.sampledSpells[0].id,skill.id);
    }
    assert.ok(w.enemies.length);w.enemies=[];
  }
  w.mission=createGauntletMission('abyss','abyss');w.mission.roomIndex=5;
  assert.ok(w.mission.rooms[5].doubleWave);
  let saved;
  stepGauntlet({runtime:w,epoch:0,save(){saved=structuredClone(w.enemies);}});
  assert.deepEqual(saved.map(e=>e.maxHp),[304,99,68]);assert.ok(saved.every(e=>e.spellAffixes.length===2));
});

test('据点按钮展示倍率并提交所选档，悬停卡逐条解释角色与双系术式',async()=>{
  const source=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
  const root={replaceChildren(...items){this.items=items;}},description={};
  const get=id=>id==='difficultySelector'?root:description;
  const doc={createElement:()=>({append(child){this.mult=child;},setAttribute(key,value){this[key]=value;}})};
  const calls=[],profile={difficulty:'hazard',difficulties:DIFFICULTIES};
  const buttons=source.slice(source.indexOf('  const difficulties=p.difficulties'),source.indexOf('  // 1. 五阶渐进试炼层'));
  new Function('p','$','document','run','post',buttons)(profile,get,doc,fn=>fn(),(path,data)=>calls.push([path,data.key]));
  assert.equal(root.items.length,4);assert.equal(description.textContent,DIFFICULTIES.hazard.desc);
  for(const [index,cfg] of Object.values(DIFFICULTIES).entries()){
    const button=root.items[index];assert.equal(button.textContent,cfg.label);
    assert.equal(button.mult.textContent,'战利品 ×'+cfg.rewardMult);
    assert.equal(button['aria-pressed'],String(cfg.id==='hazard'));button.onclick();
    assert.deepEqual(calls.at(-1),['difficulty',cfg.id]);
  }
  const inspect=new Function('ARCHETYPES','AFFIX_CATALOG',source.slice(source.indexOf('const inspectNames='),source.indexOf('function installInspectTooltip'))+'\nreturn inspectCard;')(ARCHETYPES,AFFIX_CATALOG);
  const card=inspect({kind:'rusher',archetype:'shieldbearer',spellAffixes:['thunder-orb','fire-wake']},{});
  assert.equal(card.title,ARCHETYPES.shieldbearer.name);
  for(const description of [ARCHETYPES.shieldbearer.desc,AFFIX_CATALOG['thunder-orb'].desc,AFFIX_CATALOG['fire-wake'].desc])
    assert.ok(card.detail.includes(description));
});

test('HTTP 难度切换即时回读，拒绝未知档，重开服务保留选择',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'ashwood-stage4-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  async function start(){
    const log=join(directory,'http.log'), fd=openSync(log,'w');
    let child;
    try{
      child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url),windowsHide:true,
        env:{...process.env,LAYERS_PORT:'0',LAYERS_DATA_DIR:directory,ASHWOOD_MULTIUSER:'0',ASHWOOD_START_TIER:'4',ASHWOOD_EMPTY_LIBRARY:'1'},
        stdio:['ignore',fd,fd]});
    }finally{closeSync(fd);}
    const closed=once(child,'close');
    const close=async()=>{if(child.exitCode===null)child.kill();await closed;};
    for(let i=0;i<300 && child.exitCode===null;i++){
      const address=readFileSync(log,'utf8').match(/Layers ready: (http:\/\/[^/\s]+)/)?.[1];
      if(address)return {address,close};
      await delay(50);
    }
    await close();throw new Error(readFileSync(log,'utf8')||'隔离服务启动超时');
  }
  let server=await start();
  try{
    for(const key of Object.keys(DIFFICULTIES)){
      const response=await fetch(server.address+'/api/difficulty',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({difficulty:key})});
      assert.equal(response.status,200);
      assert.equal((await(await fetch(server.address+'/api/state')).json()).profile.difficulty,key);
    }
    const rejected=await fetch(server.address+'/api/difficulty',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key:'constructor'})});
    assert.equal(rejected.status,400);
  }finally{await server.close();}
  server=await start();
  try{assert.equal((await(await fetch(server.address+'/api/state')).json()).profile.difficulty,'abyss');}
  finally{await server.close();}
});
