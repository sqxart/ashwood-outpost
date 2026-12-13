import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamingWorld } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';
import { listSimSystems, unregisterSimSystem } from '../src/sim-hooks.mjs';
import { placeStructure } from '../src/structures.mjs';
import { validateTrialReachability } from '../src/pieces.mjs';
import { trialCourtyardBlueprint, trialValidationCapabilities } from '../src/trial-courtyards.mjs';
import { GENERATOR_VERSION, GENERATOR_VERSION_V4, structuresFor } from '../src/generator.mjs';
import { TRIAL_MANUALS } from '../src/trial-manuals.mjs';
import { bodyBlocked, supportNear } from '../src/space.mjs';

const id = name => 'outpost:'+name;
const variants = ['T1','T2','T3','T4','T5'];
const thing = (g,name) => [...g.runtime.props,...g.runtime.enemies].find(e=>e.id===id(name));

test('五座庭院的硬锁、旧锚点和版本缓存', () => {
  for (const variant of variants) {
    const b = placeStructure(trialCourtyardBlueprint(variant),{id:'outpost'});
    const caps = trialValidationCapabilities(variant);
    const opts = {version:GENERATOR_VERSION_V4,worldKind:'trial'};
    const cached = structuresFor('trial-'+variant,opts);
    assert.deepEqual(cached,[b]);
    assert.equal(structuresFor('trial-'+variant,opts),cached);
    assert.ok(Object.isFrozen(cached[0].links));
    const {walkReached,abilityReached} = validateTrialReachability(b,caps);
    const terminals = b.anchors.filter(a=>a.kind==='beacon');
    for (const a of terminals) {
      assert.ok(abilityReached.has(a.surfaceId));
      for (const dy of a.layer==='ground' ? [1.5,3.5] : [1.5]) {
        const support = supportNear({structures:[b]},a.x,a.y+dy,a.z,a.surfaceId);
        assert.equal(support?.id,a.surfaceId);
        assert.ok(b.anchors.filter(e=>e.kind==='bridge-gate'&&e.z===a.z).every(e=>Math.hypot(e.x-a.x,e.y-a.y-dy)>2));
      }
    }
    for (const [ability,locks] of Object.entries({
      lightning:['ground'],wind:['upper'],space:['ground'],plant:['ground'],shadow:['basement'],resonance:['ground','upper','basement']
    })) {
      if (!caps.abilities.includes(ability)) continue;
      for (const node of locks) {
        const terminal = terminals.find(a=>a.id===id('device-'+node));
        assert.ok(!walkReached.has(terminal.surfaceId));
        const reduced = {...b,anchors:b.anchors.filter(a=>a.kind!=='beacon'||a===terminal)};
        assert.throws(()=>validateTrialReachability(reduced,{...caps,abilities:caps.abilities.filter(a=>a!==ability)}),new RegExp(terminal.id+'.*不可达'));
      }
    }
    if (['T2','T3'].includes(variant)) assert.ok(!walkReached.has(id('upper')));
    // 沿外墙每半米检查人物碰撞，覆盖从院外绕到北岸的路线。
    const space={structures:[b]};
    for (let n=0;n<=20;n+=.5) {
      for (const [x,y] of [[6,n],[26,n],[6+n,0],...(n<8||n>12?[[6+n,20]]:[])])
        assert.ok(bodyBlocked(space,{x,y,z:0}),variant+' 外墙缺口 '+[x,y]);
    }
    assert.equal(b.theme,variant);
    assert.ok(b.anchors.every(e=>e.id.startsWith('outpost:')));
  }
});

function game(t,variant,tier,prepare,registerSystems=true) {
  const previous = new Set(listSimSystems().map(s=>s.id));
  const store = new WorldStore(':memory:');
  const g = new StreamingWorld(store,{startTier:tier,emptyLibrary:true,registerSystems});
  t.after(()=>{
    g.cancelInspections(); store.close();
    for (const s of listSimSystems()) if (!previous.has(s.id)) unregisterSimSystem(s.id);
  });
  g.profile.change('fixture','关闭后台演化',p=>{(p.flags??={}).disableEvolution=true;});
  prepare?.(g);
  g.startMission(variant);
  const {x,y,z,surfaceId} = g.runtime.player;
  assert.deepEqual([x,y,z,surfaceId],[16,29,0,'terrain']);
  assert.equal(g.world.version,GENERATOR_VERSION_V4);
  return g;
}
const frame = 1/30;
function step(g,input={},count=1) {
  for (let i=0;i<count;i++) {
    g.setInput(input); g.tick(frame);
    assert.ok(!g.runtime.defeated,'玩家倒地：'+g.message);
  }
}
function walk(g,...points) {
  for (const [x,y] of points) {
    for (let i=0;i<240;i++) {
      const p=g.runtime.player, dx=x-p.x, dy=y-p.y, d=Math.hypot(dx,dy);
      if (d<.16) break;
      assert.ok(i<239,`无法走到 (${x},${y})，停在 (${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)}) ${p.surfaceId}`);
      step(g,{x:dx/Math.max(d,.25),y:dy/Math.max(d,.25)});
    }
  }
}
function borrow(g,stele,manual) {
  const before = structuredClone(g.profile.state), library = g.library.map(s=>s.id);
  assert.equal(g.nearby()?.id,id(stele));
  for (let i=0;i<7;i++) {
    g.activate();
    if (g.runtime.player.borrowed?.skillId===manual) break;
  }
  assert.equal(g.runtime.player.borrowed?.skillId,manual);
  assert.deepEqual(g.profile.state,before);
  assert.deepEqual(g.library.map(s=>s.id),library);
}
function savedGate(g,name) {
  assert.equal(g.store.entity(g.world.id,id(name))?.unlocked,true);
  assert.match(g.message,/已开启/);
}
function light(g,node) {
  assert.equal(g.nearby()?.id,id('device-'+node));
  g.activate();
  assert.ok(g.runtime.mission.restored.includes(node),g.message);
}
function clear(g) {
  assert.deepEqual(new Set(g.runtime.mission.restored),new Set(g.runtime.mission.nodes));
  assert.equal(g.runtime.mission.completed,true);
  assert.ok(g.profile.state.trials[g.world.id].cleared);
}
function cast(g,slot,target,options) {
  for (let i=0;i<600;i++) {
    const w=g.runtime,p=w.player;
    const spell=slot==='borrowed'?p.borrowed?.skill:w.skills.find(s=>s.slot===slot);
    const cdKey=slot==='borrowed'?'borrowed:'+spell?.id:slot;
    if ((p.cooldowns[cdKey]??0)<=w.time && p.mana>=spell.manaCost) break;
    step(g);
  }
  assert.equal(g.cast(slot,target,options),true);
}
// 持续接近当前目标并朝它挥剑，每一击均交给战斗引擎判定。
function duel(g,name) {
  for (let i=0;i<1200;i++) {
    const e=thing(g,name), p=g.runtime.player;
    if (e.hp<=0) return;
    const dx=e.x-p.x,dy=e.y-p.y,d=Math.hypot(dx,dy);
    step(g,{x:d>1.5?dx/d:0,y:d>1.5?dy/d:0,attack:true,aimX:dx,aimY:dy,targetX:e.x,targetY:e.y,targetZ:e.z,targetId:e.id});
  }
  const p=g.runtime.player,e=thing(g,name); assert.fail(`未击败 ${name}，玩家 (${p.x},${p.y},${p.z})，守卫 (${e.x},${e.y},${e.z}) HP ${e.hp}`);
}

test('T1 去空二层与轻雾、南门、导雷桩、B1 隔离守卫与地下终端',t=>{
  const g=game(t,'T1',0);
  assert.equal(thing(g,'barrel-west'),undefined);
  const t1Struct = g.runtime.space.structures[0];
  assert.equal(t1Struct.surfaces.some(s=>s.id===id('upper')),false);
  assert.equal(t1Struct.mistZones.length,0);
  assert.equal(g.snapshot().mission.nodeNames[0]?.name,'地下终端');
  assert.equal(thing(g,'guard-ground').layer,'basement');
  assert.equal(thing(g,'device-ground').layer,'basement');
  walk(g,[16,18]); step(g,{y:-1},45);
  assert.ok(g.runtime.player.y>=14);
  assert.equal(thing(g,'t1-arch-gate').unlocked,false);
  step(g,{},30);
  assert.equal(thing(g,'guard-ground').x,17);
  assert.equal(thing(g,'guard-ground').y,7);
  assert.equal(g.runtime.player.hp,g.runtime.player.maxHp);
  walk(g,[14.8,17.8]);
  borrow(g,'t1-stele','manual-t1-lightning-beam');
  cast(g,'borrowed',thing(g,'t1-rod'));
  assert.ok(thing(g,'t1-arch-gate').unlocked);
  walk(g,[16,16],[16,11],[22.5,9.5],[22.5,1.4]);
  assert.equal(g.runtime.player.surfaceId,id('basement'));
  walk(g,[19.5,1.4],[19.5,7]);
  cast(g,'borrowed',thing(g,'guard-ground'));
  duel(g,'guard-ground');
  walk(g,[12,6.5]); light(g,'ground'); clear(g);
  g.camp(); g.startMission('T1',{legacyLayout:true});
  assert.equal(g.world.version,GENERATOR_VERSION);
  assert.ok(!thing(g,'t1-arch-gate'));
});

for (const registered of [true,false]) test('T2 首进未解 E 槽可按 V 施放借用风法、去冗余大厅终端与寒霜罐、驱雾与露台推落 · '+(registered?'完整系统':'独立世界'),t=>{
  const g=game(t,'T2',1,undefined,registered);
  assert.equal(thing(g,'device-ground'),undefined);
  assert.equal(thing(g,'frost-jar-1'),undefined);
  assert.equal(g.profile.state.windAwakened,false);
  walk(g,[16,18]);
  assert.equal(g.nearby()?.label,'借用制式秘典');
  borrow(g,'t2-stele','manual-t2-wind-gale');
  // 借用风法通过独立 V 键施放，即使 E 槽尚未解锁也不应报错拦截。
  cast(g,'borrowed',thing(g,'wind-turbine'));
  step(g,{},20);
  assert.equal(thing(g,'wind-turbine').active,true);
  walk(g,[23.5,17],[23.5,3.4]);
  assert.equal(g.runtime.player.surfaceId,id('basement'));
  assert.equal(g.profile.state.windAwakened,true);
  duel(g,'cellar-sentry'); duel(g,'guard-basement');
  walk(g,[12,6.5]); light(g,'basement');
  // 检验对浓雾施放风法能够真实驱散 B1 雾区并立即刷新视野快照。
  walk(g,[20.5,6.5],[20.5,11]);
  assert.equal(g.snapshot().combat.vision.inMist,true);
  cast(g,'borrowed',{x:20,y:12,z:-4,surfaceId:id('basement')});
  step(g,{},25);
  const visionAfterWind=g.snapshot().combat.vision;
  assert.equal(visionAfterWind.inMist,false);
  assert.ok(visionAfterWind.clearedMistIds.includes(id('cellar-east')));
  walk(g,[20.5,3.4],[23.5,3.4],[23.5,17],[16,15.3]); cast(g,'borrowed',thing(g,'wind-turbine'));
  step(g,{},36);
  assert.equal(g.runtime.player.z,4);
  // 升上二层后可借下行缓风柱按 F 安全返回一层大厅，且落点不会误触上升叶轮。
  walk(g,[19,16.5]);
  assert.equal(g.nearby()?.id,id('upper-return-draft'));
  assert.equal(g.nearby()?.label,'乘风返回一层');
  g.activate();
  for (let i=0;i<24&&g.runtime.player.z>0;i++) g.tick(frame);
  assert.equal(g.runtime.player.z,0);
  assert.equal(g.runtime.player.surfaceId,id('hall'));
  walk(g,[16,12.2]);
  if(!thing(g,'wind-turbine').active)cast(g,'borrowed',thing(g,'wind-turbine'));
  for(let i=0;i<60&&!g.runtime.player.lift&&g.runtime.player.z===0;i++)step(g,{y:1});
  step(g,{},36);
  assert.equal(g.runtime.player.z,4);
  walk(g,[20,22.5]);
  const kills=g.runtime.stats.kills;
  cast(g,'borrowed',thing(g,'guard-upper'));
  step(g,{},60);
  assert.ok(g.runtime.events.some(e=>e.type==='fall-start'&&e.targetId===id('guard-upper')));
  assert.ok(thing(g,'guard-upper').hp<=0);
  assert.equal(g.runtime.stats.kills,kills+1);
  walk(g,[24,24.5]); light(g,'upper'); clear(g);
});

function equipManual(g,manualId) {
  const spell=TRIAL_MANUALS.find(m=>m.id===manualId);
  g.recordSkill({...spell}); g.equip(spell.id,spell.slotHint);
}
function duelKeepAlive(g,name) {
  for (let i=0;i<300;i++) {
    if (g.runtime.player.focusStacks>=3) return;
    const e=thing(g,name), p=g.runtime.player;
    const dx=e.x-p.x,dy=e.y-p.y,d=Math.hypot(dx,dy);
    step(g,{x:d>1.5?dx/d:0,y:d>1.5?dy/d:0,attack:true,aimX:dx,aimY:dy,targetX:e.x,targetY:e.y,targetZ:e.z,targetId:e.id});
  }
  assert.fail('未能挥剑叠满 3 层把控');
}

test('T3 三段式：折跃入安全前庭、手动开演武闸门过载破敌、居中棱镜折射与墙后守卫可见',t=>{
  const g=game(t,'T3',2,g=>{
    equipManual(g,'manual-t1-lightning-beam');
    g.equipChip('companion','manual-t1-lightning-beam');
  });
  assert.equal(g.snapshot().mission.nodeNames[0]?.name,'维护终端');
  walk(g,[16,18.2],[12.8,18.0]);
  borrow(g,'t3-stele','manual-t3-space-blink');
  walk(g,[12,16.6]); step(g,{y:-1},40);
  assert.ok(g.runtime.player.y>=16.0);
  const mana=g.runtime.player.mana;
  assert.ok(g.dash({x:0,y:-1}));step(g,{y:-1},12);
  assert.ok(g.runtime.player.y>=16.0);
  assert.equal(g.runtime.player.mana,mana);
  walk(g,[12,16.6]);
  // 未开演武闸门前，裂岩过载卫在演武厅静止待机，不会干扰南岸与安全前庭。
  const eliteBefore=[thing(g,'maintenance-elite').x,thing(g,'maintenance-elite').y];
  const dash=g.recordSkill({id:'rift-dash',name:'冲刺',element:'space',tier:2,spaceVersion:2,manaCost:8,cooldown:1,duration:.25,
    source:"function step(v,e,m){return {ops:e.type==='cast'?[{type:'shift',mode:'dash',x:v.target.x,y:v.target.y}]:[],memory:m};}"});
  g.equip(dash.id,'q');
  const takeoff=g.runtime.player.y;
  cast(g,'q',{x:12,y:11.8,z:0,surfaceId:id('mid-safe')});
  assert.equal(g.runtime.player.y,takeoff);
  const spell=g.runtime.active.find(s=>s.skillId===dash.id);
  assert.deepEqual([spell.operations,spell.shifts,spell.power],[0,0,2*dash.manaCost]);
  g.equip('manual-t1-lightning-beam','q');
  assert.ok(g.runtime.companions.some(c=>c.hp>0&&c.surfaceId!==id('mid-safe')));
  cast(g,'borrowed',{x:12,y:11.8,z:0,surfaceId:id('mid-safe')});
  assert.equal(g.runtime.player.surfaceId,id('mid-safe'));
  assert.ok(g.runtime.companions.some(c=>c.hp>0&&c.surfaceId===id('mid-safe')));

  // 段 2：安全前庭借秘典，靠近东侧演武闸门待机校验 -> 按 F 开闸 -> 攒把控过载破敌点终端开北闸。
  walk(g,[11.3,10.2]);
  borrow(g,'t3-mid-stele','manual-t1-lightning-beam');
  walk(g,[13.0,10.2]);
  step(g,{},20);
  assert.deepEqual([thing(g,'maintenance-elite').x,thing(g,'maintenance-elite').y],eliteBefore);
  assert.equal(g.nearby()?.id,id('t3-arena-gate'));
  g.activate();
  savedGate(g,'t3-arena-gate');
  walk(g,[16.6,10.2]);
  const hpBeforePassiveCheck=g.runtime.player.hp;
  step(g,{},45);
  assert.equal(g.runtime.player.hp,hpBeforePassiveCheck);
  assert.deepEqual([thing(g,'maintenance-elite').x,thing(g,'maintenance-elite').y],eliteBefore);
  assert.equal(thing(g,'maintenance-elite').spellAffixes?.length??0,0);
  assert.equal(thing(g,'maintenance-elite').nativePrimitive,undefined);
  duelKeepAlive(g,'maintenance-elite');
  assert.equal(g.runtime.player.hp,hpBeforePassiveCheck);
  assert.equal(g.runtime.player.focusStacks,3);
  assert.ok(thing(g,'maintenance-elite').hp>=15);
  assert.equal(thing(g,'maintenance-elite').ward,'overcharge');
  cast(g,'borrowed',thing(g,'maintenance-elite'));
  assert.equal(g.runtime.player.focusStacks,0);
  assert.ok(g.runtime.stats.overchargeCasts>=1);
  assert.equal(thing(g,'maintenance-elite').ward,null);
  assert.equal(thing(g,'t3-overcharge-gate').unlocked,false);
  duel(g,'maintenance-elite');
  step(g);
  assert.ok(thing(g,'t3-overcharge-gate').unlocked);
  savedGate(g,'t3-overcharge-gate');

  // 段 3：墙后被动靶卫在快照中可见、不移动不伤人且直击免疫；折射击倒后开门，点亮门后唯一终端通关。
  walk(g,[16.6,9.2],[16.6,6.2]);
  const target=thing(g,'guard-ground');
  const guardBefore=[target.x,target.y];
  assert.ok(g.snapshot().combat.enemies.some(e=>e.id===id('guard-ground')));
  cast(g,'q',target);step(g,{},30);
  assert.equal(target.hp,target.maxHp);
  assert.deepEqual([target.x,target.y],guardBefore);
  assert.equal(g.runtime.player.hp,hpBeforePassiveCheck);
  assert.equal(thing(g,'t3-prism-gate').unlocked,false);
  walk(g,[15.6,4.4]);
  borrow(g,'t3-prism-stele','manual-t1-lightning-beam');
  walk(g,[17.8,2.8]);
  for (let i=0;i<3 && thing(g,'guard-ground').hp>0;i++) {
    cast(g,'borrowed',thing(g,'refract-prism'));
    step(g,{},20);
  }
  assert.ok(g.runtime.mission.progress.refract);
  assert.ok(thing(g,'guard-ground').hp<=0);
  assert.ok(thing(g,'t3-prism-gate').unlocked);
  savedGate(g,'t3-prism-gate');

  assert.equal(thing(g,'device-upper'),undefined);
  assert.equal(thing(g,'device-basement'),undefined);
  walk(g,[17.8,5.8],[14,5.8],[9.2,5.1]);light(g,'ground');clear(g);
});

test('T4 无二层信标、压板解封大厅终端，暗影核心位于铁栅门正前且可贴栅直线击破',t=>{
  const g=game(t,'T4',3,g=>equipManual(g,'manual-t1-fire-lightning'));
  assert.equal(thing(g,'device-upper'),undefined);
  walk(g,[16,18],[15.8,17.2]);
  borrow(g,'t4-plant-stele','manual-t4-plant-totem');
  walk(g,[14.1,18],[12,17],[12,14.6]);step(g,{y:-1},24);
  assert.ok(g.runtime.player.y>=13);
  cast(g,'borrowed',thing(g,'t4-left-pad'));step(g);
  assert.ok(thing(g,'t4-bridge-gate').unlocked);
  savedGate(g,'t4-bridge-gate');
  walk(g,[12,6.5]);light(g,'ground');
  assert.ok(g.runtime.mission.restored.includes('ground'));
  step(g,{},190);assert.ok(thing(g,'t4-bridge-gate').unlocked);
  walk(g,[18,6.5],[18,8.8],[23.5,8.8],[23.5,1.3],[20,1.3],[19.4,13.4]);
  borrow(g,'t4-shadow-stele','manual-t4-shadow-pierce');
  walk(g,[17.4,15]);
  step(g,{x:-1},20);
  assert.ok(g.runtime.player.x>=16.2);
  walk(g,[17.4,15]);
  assert.equal(thing(g,'t4-shadow-gate').yaw,Math.PI/2);
  assert.ok(g.snapshot().entities.some(e=>e.id===id('shadow-core')));
  const core=()=>thing(g,'shadow-core'), hp=core().hp;
  assert.ok(Math.abs(16-core().x)<2.0 && Math.abs(15-core().y)<0.2);
  cast(g,'q',core());step(g,{},40);
  assert.equal(core().hp,hp);
  assert.equal(thing(g,'t4-shadow-gate').unlocked,false);
  cast(g,'borrowed',core());step(g,{},40);
  assert.ok(core().broken);
  assert.ok(thing(g,'t4-shadow-gate').unlocked);
  savedGate(g,'t4-shadow-gate');
  walk(g,[14.5,15],[12,6.5]);light(g,'basement');clear(g);
});

test('T5 三层石碑轮换七系，跨槽共鸣只开本层门',t=>{
  const g=game(t,'T5',3,g=>g.profile.clearTrial('T4'));
  const open=new Set();
  function resonate(node) {
    const name='t5-stele-'+node, elements=new Set();
    const z=g.runtime.player.z, upper=node==='upper', gateY=upper?20:10;
    const returnPoint=[g.runtime.player.x,g.runtime.player.y];
    if (upper) walk(g,[16,18]);
    else walk(g,[20.5,10.8],[17.5,11.3],[16,11.6]);
    step(g,{y:upper?1:-1},18);
    assert.ok(upper?g.runtime.player.y<gateY:g.runtime.player.y>gateY);
    assert.equal(g.runtime.player.z,z);
    if (upper) walk(g,[16,17.5],returnPoint);
    else walk(g,[16,11.6],[17.5,11.3],[20.5,10.8],returnPoint);
    for (let i=0;i<7;i++) {
      assert.equal(g.nearby()?.id,id(name));
      const before=structuredClone(g.profile.state);
      g.activate();
      elements.add(g.runtime.player.borrowed.skill.element);
      assert.deepEqual(g.profile.state,before);
    }
    assert.equal(elements.size,7);
    borrow(g,name,'manual-t1-lightning-beam');
    cast(g,'borrowed',thing(g,'guard-'+node));
    borrow(g,name,'manual-t2-wind-gale');
    cast(g,'borrowed',thing(g,'guard-'+node));
    step(g);open.add(node);
    savedGate(g,'t5-gate-'+node);
    for (const floor of ['ground','upper','basement']) assert.equal(thing(g,'t5-gate-'+floor).unlocked,open.has(floor));
  }
  walk(g,[16,18],[20.5,16],[20.5,12]);resonate('ground');
  walk(g,[20.5,10.8],[16,10.8],[16,8.8]);duel(g,'guard-ground');walk(g,[12,6.5]);light(g,'ground');
  walk(g,[16,8],[16,10.7],[13,10.7],[11,18.7],[8.5,18.7],[8.5,10.4],[11,10.4],[12,16],[18.1,17.3]);resonate('upper');
  walk(g,[16,18.5],[16,21.5]);duel(g,'guard-upper');walk(g,[24,24.5]);light(g,'upper');
  walk(g,[16,21.5],[16,18.5],[12,16],[11,10.4],[8.5,10.4],[8.5,18.7],[23.5,18.7],[23.5,10.4],[21,10.4],[20.2,12]);resonate('basement');
  walk(g,[16,11.2],[16,8.8]);duel(g,'guard-basement');step(g,{},185);walk(g,[12,6.5]);light(g,'basement');clear(g);
  g.save();
  assert.doesNotMatch(g.store.db.prepare('SELECT state FROM profile').get().state,/manual-t[1-5]-|"borrowed"/);
});

test('空库单法术解锁 E 槽不生成残缺幽灵对象且点击 E 不报错', t => {
  const g = game(t, 'T2', 1, g => {
    const custom = g.recordSkill({
      id: 'custom-single-bolt',
      name: '单法测试雷矢',
      element: 'lightning',
      manaCost: 12,
      cooldown: 2,
      duration: 1,
      spaceVersion: 2,
      source: "function step(v,e,m){return {ops:e.type==='cast'?[{type:'beam',x2:v.target.x,y2:v.target.y,damage:10,element:'lightning'}]:[],memory:m};}",
    });
    g.equip(custom.id, 'q');
  });
  Object.assign(g.runtime.player, { x: 16, y: 10, z: -4, surfaceId: id('basement'), layer: 'basement' });
  g.setInput({});
  g.tick(frame);
  assert.equal(g.profile.state.windAwakened, true);
  assert.deepEqual(g.runtime.skills.map(s => s.slot), ['q']);
  assert.equal(g.snapshot().combat.skills.some(s => s.slot === 'e'), false);
  assert.equal(g.cast('e', { x: 16, y: 8, z: -4 }), true);
  assert.match(g.message, /E 槽尚未装配魔法/);
});
