import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import * as THREE from 'three';
import { createInput } from '../public/input.mjs';
import { EntityVfxController } from '../public/vfx/vfx-hit-react.mjs';
import { WEAPONS, swordStrikeShape } from '../src/economy.mjs';
import { MovementPrediction, mobilityDefaults } from '../src/movement.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld } from '../src/world.mjs';

// Resolve the same two browser mount points as server.mjs. No renderer or canvas.
const mounts = registerHooks({ resolve(spec, context, next) {
  if (spec.startsWith('/shared/')) return next(new URL('../src/' + spec.slice(8), import.meta.url).href, context);
  if (spec === './vendor/three/three.module.js') return next('three', context);
  return next(spec, context);
} });
let LayerScene;
try { ({ LayerScene } = await import('../public/layer-scene.mjs')); }
finally { mounts.deregister(); }

const slash = { id: 'swing', kind: 'slash', x: 2, y: 3, z: 4, angle: 0, arc: 95, combo: 1, radius: 2.6, until: 10.45 };
function snapshot(effects = [], time = 10) {
  return { time, world: { id: 'test', x: 2, y: 3, z: 4 }, space: { structures: [] }, entities: [], combat: { effects } };
}
const near = (a,b) => assert.ok(Math.abs(a-b)<1e-6, `${a} ≠ ${b}`);
const blades = scene => scene.scene.children.filter(m => m.name === 'swordSlash');

test('区域行动换房或重新开局时撤下活动尾迹、粒子、扩散环与飘字，不触发旧弹命中', t => {
  const scene = Object.create(LayerScene.prototype);
  /** 构造同一世界内的相邻快照，弹体 ID 在每次开局后可以复用。 */
  function room(runId, roomIndex, x) {
    const state = snapshot();
    state.world.id = 'R';
    state.mission = { runId, roomIndex };
    state.combat.projectiles = x == null ? [] : [{ id: 'bolt', x, y: 1, z: 1 }];
    if (x === 2) state.combat.effects = [{ id: 'hit', kind: 'hit', x, y: 1, amount: 8 },
      { id: 'shield', kind: 'titan-aegis', x, y: 1 }, { id: 'landing', kind: 'landing', x, y: 1, z: 0 }];
    return state;
  }
  scene.update(room('a', 0, 1));
  const engine = scene.__vfxEngine;
  t.after(() => { scene.clearSpellEffectsState(); engine.dispose(); });
  const spawnRing = t.mock.method(engine.rings, 'spawn');
  for (const [roomIndex, nextRun, nextIndex] of [[0, 'a', 1], [1, 'b', 1]]) {
    scene.update(room('a', roomIndex, 1));
    scene.update(room('a', roomIndex, 2));
    scene.animateSpellEffects(10, 1 / 60);
    const trail = engine.trails.trails.get('bolt');
    assert.equal(trail.dying, false);
    assert.equal(trail.points.length, 2);
    assert.ok(engine.trails.geometry.drawRange.count > 0);
    assert.ok(Object.values(scene.getVfxDiagnostics()).every(count => count > 0));
    const ringsBefore = spawnRing.mock.callCount();
    scene.update(room(nextRun, nextIndex));
    assert.equal(spawnRing.mock.callCount(), ringsBefore);
    assert.equal(scene.spellMeshes.size, 0);
    assert.equal(engine.trails.geometry.drawRange.count, 0);
    assert.ok(Object.values(scene.getVfxDiagnostics()).every(count => count === 0));
    scene.animateSpellEffects(10.05, .05);
    assert.ok(Object.values(scene.getVfxDiagnostics()).every(count => count === 0));
  }
});

test('超过 600 个共鸣后，保留窗口内的事件去重，最早事件可以再次触发', t => {
  const scene = Object.create(LayerScene.prototype);
  scene.update(snapshot());
  const engine = scene.__vfxEngine;
  t.after(() => { scene.clearSpellEffectsState(); engine.dispose(); });
  const bursts = t.mock.method(engine.particles, 'emitBurst', () => {});
  const pulse = (id, kind = 'resonance') => scene.update(snapshot([{ id, kind, x: 0, y: 0, radius: 1 }]));
  for (let id = 0; id <= 600; id++) pulse(String(id));
  assert.equal(bursts.mock.callCount(), 601);
  pulse('1'); pulse('600', 'overcharge');
  assert.equal(bursts.mock.callCount(), 601);
  pulse('0');
  assert.equal(bursts.mock.callCount(), 602);
  // 一次性命中与持久脉冲共用同一窗口。
  pulse('0', 'hit'); pulse('1', 'hit');
  assert.equal(bursts.mock.callCount(), 603);
});

test('四向与斜向的刀浪主面、重击外环全部采样点通过局部裁切并指向目标', () => {
  const scene = Object.create(LayerScene.prototype);
  for (const angle of [0, Math.PI/2, Math.PI, -Math.PI/2, -0.731]) {
    scene.update(snapshot([{ ...slash, angle, combo: 3 }]));
    const group = scene.spellMeshes.get(slash.id);
    near(group.position.y, slash.z + 0.92);
    group.updateMatrixWorld(true);
    assert.equal(group.children.length, 4);
    for (const mesh of group.children) {
      const mat = mesh.material, u = mat.uniforms;
      assert.deepEqual([mesh.userData.ownGeometry,mat.depthTest,mat.depthWrite,mat.polygonOffset,mat.polygonOffsetFactor,mat.polygonOffsetUnits],
        [true,true,false,true,-3,-3]);
      assert.match(mat.fragmentShader, /r > uMaxRadius/);
      const pos = mesh.geometry.attributes.position;
      if (mesh === group.children[0] || mesh === group.children[3]) assert.equal(pos.count, 66);
      for (let i=0; i<pos.count; i++) {
        const v = new THREE.Vector3().fromBufferAttribute(pos,i);
        const radius = Math.hypot(v.x,v.z), theta = Math.atan2(v.x,v.z);
        assert.ok(radius>=0.22 && radius<=u.uMaxRadius.value);
        assert.ok(Math.abs(theta)<=u.uArcRad.value/2+1e-6);
        // The band's color/alpha envelope must also reach this mesh.
        assert.ok(radius>=u.uBand.value.x-1e-6 && radius<=u.uBand.value.y+1e-6);
        const world = mesh.localToWorld(v).sub(group.position);
        const dot = (world.x*Math.cos(angle)+world.z*Math.sin(angle))/Math.hypot(world.x,world.z);
        near(dot, Math.cos(theta));
        assert.ok(dot>=Math.cos(u.uArcRad.value/2)-1e-6);
      }
    }
  }
});

test('左键起播后逐渲染帧前进，同向权威事件认领同一组并修正剑式，未认领刀光到期释放', () => {
  const scene = Object.create(LayerScene.prototype);
  scene.update(snapshot());
  const mesh = scene.triggerLocalSlash({ ...slash, angle: -Math.PI+0.04, weapon:'rapier', dashStrike:true });
  assert.deepEqual(blades(scene), [mesh]);
  const start = mesh.userData.slash.startedAtSeconds;
  for (const t of [1/120, 1/60, 0.12]) {
    scene.animateSpellEffects(start+t, 1/120);
    near(mesh.children[0].material.uniforms.uProgress.value, t/0.34);
  }
  scene.update(snapshot()); // An in-flight snapshot can precede the acknowledgement.
  assert.deepEqual(blades(scene), [mesh]);
  const corrected = { ...slash, angle: Math.PI-0.04, combo:3, arc:42, radius:4.4, weapon:'rapier', finisherKind:'star-pierce' };
  scene.update(snapshot([corrected]));
  assert.equal(scene.spellMeshes.get(slash.id), mesh);
  assert.deepEqual(blades(scene), [mesh]);
  assert.equal(mesh.userData.slash.serverId, slash.id);
  assert.equal(mesh.children.length,4);
  near(mesh.rotation.y,Math.PI/2-corrected.angle);
  near(mesh.scale.x,corrected.radius);
  near(mesh.children[0].material.uniforms.uProgress.value,0.12/0.34);
  assert.equal(mesh.children[0].material.uniforms.uWeaponStyle.value,2);
  assert.equal(mesh.children[0].material.uniforms.uPierce.value,1);
  const opposite = scene.triggerLocalSlash({ ...slash, angle:0 });
  let disposed = 0;
  opposite.children[0].material.addEventListener('dispose',()=>disposed++);
  scene.update(snapshot([corrected,{ ...slash,id:'other',angle:Math.PI }]));
  assert.equal(blades(scene).length,3);
  scene.animateSpellEffects(opposite.userData.slash.startedAtSeconds+0.46,0.016);
  assert.equal(disposed,1);
  assert.equal(blades(scene).length,2);
  scene.clearSpellEffectsState();
  assert.equal(blades(scene).length,0);
});

test('无本地输入的双快照保持渐隐放大，录制时间独立于网页时钟，裂地落点只爆发一次', () => {
  const scene = Object.create(LayerScene.prototype);
  scene.update(snapshot([slash]));
  const blade = scene.spellMeshes.get(slash.id).children[0], opacity=blade.material.opacity;
  scene.update(snapshot([slash],10.3));
  assert.ok(blade.material.opacity<opacity && blade.scale.x>1);
  const heavy = { ...slash,id:'heavy',weapon:'greatsword',combo:3,finisherKind:'earth-shatter',impactX:7,impactY:8,impactRadius:2.2 };
  const vfx = scene.__vfxEngine, rings=[], bursts=[];
  vfx.rings.spawn = spec => rings.push(spec);
  vfx.particles.emitBurst = spec => bursts.push(spec);
  for(let i=0;i<2;i++) scene.update(snapshot([heavy]));
  assert.equal(rings.length,1);
  assert.deepEqual([rings[0].x,rings[0].y,rings[0].endRadius],[7,8,2.2]);
  assert.equal(bursts.filter(b=>b.x===7&&b.y===8).length,1);
  const material=scene.spellMeshes.get('heavy').children[0].material;
  assert.equal(material.uniforms.uWeaponStyle.value,1);
  scene.animateSpellEffects(1000,1/60);
  near(material.uniforms.uProgress.value,1/60/0.50);
});

test('受击首帧可见，慢帧恢复原材质，后续时间戳或掉血各触发一次', () => {
  const fx=new EntityVfxController({THREE}), group=new THREE.Group();
  const skin=new THREE.MeshBasicMaterial(), mesh=new THREE.Mesh(new THREE.BoxGeometry(),skin);
  group.add(mesh);
  const enemy={id:'enemy',hp:20,lastHitAt:9.9};
  let hits=0;
  const sync=()=>fx.syncEntity(enemy,group,10,{emitBurst(){hits++;}});
  sync(); fx.update(0.1,1,()=>group);
  assert.ok(mesh.material===fx.hitFlashMaterial);
  fx.update(1/60,1.1,()=>group); assert.ok(mesh.material===skin);
  enemy.lastHitAt=10; enemy.hp=16; sync(); sync();
  fx.update(1/60,1.2,()=>group); assert.ok(mesh.material===fx.hitFlashMaterial);
  enemy.hp=13; sync(); sync(); assert.equal(hits,3);
  fx.syncEntity({id:'stale',hp:9,lastHitAt:8},new THREE.Group(),10,{emitBurst(){assert.fail('stale hit');}});
  fx.clear(()=>group); assert.ok(mesh.material===skin);
});

test('Space 仅在世界内按下时闪避，按住防滚动，文本框保留输入，短按左键发出攻击边沿', t => {
  const doc=new EventTarget(),win=new EventTarget(),canvas=new EventTarget();
  canvas.focus=()=>{};
  const docDescriptor=Object.getOwnPropertyDescriptor(globalThis,'document');
  const winDescriptor=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.assign(globalThis,{document:doc,window:win});
  t.after(()=>{
    if(docDescriptor)Object.defineProperty(globalThis,'document',docDescriptor);else delete globalThis.document;
    if(winDescriptor)Object.defineProperty(globalThis,'window',winDescriptor);else delete globalThis.window;
  });
  const calls=[],view={paused:false,inWorld:true};
  const input=createInput({canvas,view:()=>view,action:(...args)=>calls.push(args),changed(){}});
  function key(code,repeat=false,tagName='CANVAS'){
    doc.tagName=tagName;
    const e=Object.assign(new Event('keydown',{cancelable:true}),{code,repeat});
    doc.dispatchEvent(e); return e.defaultPrevented;
  }
  key('KeyW');
  assert.equal(key('Space'),true); assert.equal(key('Space',true),true);
  for(const tag of ['INPUT','SELECT','TEXTAREA'])assert.equal(key('Space',false,tag),false);
  view.paused=true; assert.equal(key('Space'),false);
  view.paused=false;view.inWorld=false;assert.equal(key('Space'),false);
  key('KeyM');
  assert.deepEqual(calls,[['dash',{x:0,y:-1,sprint:false}]]);
  view.inWorld=true;
  canvas.dispatchEvent(Object.assign(new Event('pointerdown'),{button:0,clientX:2,clientY:3}));
  assert.equal(input.attack,true);win.dispatchEvent(new Event('pointerup'));assert.equal(input.attack,false);
  assert.deepEqual(calls[1],['attack',{x:2,y:3}]);
  calls.length=0;input.clear();key('KeyG');key('KeyT');
  key('KeyB');
  assert.equal(calls.some(([action])=>action==='camp'),false);
  view.tacticalPaused=true;
  for(const code of ['KeyT','KeyG','KeyC','KeyR','KeyM','KeyH','Escape'])key(code);
  for(const code of ['KeyW','ArrowRight','Space','KeyF','KeyQ','KeyE','Digit1','Digit2','Digit3','Digit4']){
    assert.ok(key(code));
    doc.dispatchEvent(Object.assign(new Event('keyup'),{code}));
  }
  canvas.dispatchEvent(Object.assign(new Event('pointerdown'),{button:0}));
  canvas.dispatchEvent(Object.assign(new Event('wheel'),{deltaY:60}));
  assert.deepEqual(input.axes(),{x:0,y:0,sprint:false});
  assert.equal(input.attack,false);
  assert.deepEqual(calls.map(c=>c[0]),['toggle-inspect','toggle-pause','toggle-pause','toggle-inspect','reset-camera','workshop','camp','help','help','zoom']);
  view.tacticalPaused=false;key('KeyD');key('KeyQ');
  assert.equal(input.axes().x,1);assert.equal(calls.at(-1)[0],'charge');
});

test('输入处理在 HTTP 前移动和出刀，预支时长仅计一次，认领前双格 HUD 随预测充能', () => {
  const source=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
  const handler=source.slice(source.indexOf('function handleInputAction('),source.indexOf("window.addEventListener('pagehide'"));
  const helpers=source.slice(source.indexOf('function triggerLocalDash('));
  const frame=source.slice(source.indexOf('function frame(now){'),source.indexOf('  scene.render(now,input.pointer);'));
  const movement=new MovementPrediction('test-controller'), state=snapshot();
  Object.assign(state.world,mobilityDefaults,{z:0,weapon:'rapier',cooldowns:{melee:12}});
  state.location='world';state.combat.player={...state.world};
  state.movement={epoch:'enter',session:null,ack:0,time:10};
  movement.reconcile(state);
  const scene=Object.create(LayerScene.prototype);scene.update(state);
  scene.ground=()=>({x:12,y:3,z:0});
  const makeCell=()=>({style:{setProperty(k,v){this[k]=v;}},classList:{toggle(k,v){this[k]=v;}}});
  const hud={dataset:{},children:[{},makeCell(),makeCell(),{}],classList:makeCell().classList,setAttribute(){}};
  hud.firstElementChild=hud.children[0];hud.lastElementChild=hud.children.at(-1);
  const $=id=>id==='dashHud'?hud:id==='floorBadge'?{style:{}}:{};
  const posts=[],axes=()=>({x:0,y:0,sprint:false});
  const harness=new Function('state','scene','movement','WEAPONS','swordStrikeShape','$','axes','postControlled',`
    const input={pointer:{x:10,y:5}},connection={connected:true},modal=()=>false,run=fn=>fn();
    const floorOf=()=>0,floorInfo=()=>({}),floorMeta=()=>({}),floorBadgeText=()=>'',updateFloorStack=()=>{};
    let lastFrame=0,localMeleeReadyAt=0,lastPerfectDodgeUntil=0;
    ${handler}
    ${helpers}
    ${frame}}
    return {action:handleInputAction,frame};
  `)(state,scene,movement,WEAPONS,swordStrikeShape,$,axes,(action,data)=>{
    posts.push({action,data,packet:movement.packet(),x:scene.worldPosition.x,blades:blades(scene).length});
  });
  harness.action('dash',axes());
  near(posts[0].x,2+18.5/60);assert.deepEqual(posts[0].data,{dx:1,dy:0});
  assert.deepEqual(posts[0].packet.commands[0].dash,posts[0].data);
  assert.equal(movement.position.dashCharges,1);
  assert.equal(hud.children[1].style['--fill'],'100%');
  assert.notEqual(hud.children[2].style['--fill'],'100%');
  harness.action('attack',{x:10,y:5});
  assert.equal(posts[1].action,'attack');assert.equal(posts[1].blades,1);
  const material=blades(scene)[0].children[0].material;
  assert.equal(material.uniforms.uPierce.value,1);near(material.uniforms.uArcRad.value,30*Math.PI/180);
  harness.frame(1000/120);harness.frame(1000/60);
  near(scene.worldPosition.x,posts[0].x);
  harness.frame(100);near(scene.worldPosition.x,2+0.1*18.5);
  harness.frame(200);near(scene.worldPosition.x,2+0.18*18.5);
  assert.ok(parseInt(hud.children[2].style['--fill'])>=10);
  harness.action('dash',{x:0,y:-1,sprint:false});
  assert.equal(posts[2].data.dy,-1);assert.equal(movement.position.dashCharges,0);
  harness.action('dash',axes());assert.equal(posts.length,3);
});


test('三剑刀光和身体同拍，权威认领不重播也不移动英雄根节点', t=>{
  const scene=Object.create(LayerScene.prototype);
  scene.update(snapshot());
  const root=new THREE.Group(),body=new THREE.Group();
  root.position.set(2,4,3);root.add(body);root.userData.bodyRoot=body;
  const position=root.position.clone();
  t.after(()=>{scene.clearSpellEffectsState();scene.__vfxEngine.dispose();});
  function swing(weapon,combo,finisherKind){
    const spec={...slash,weapon,combo,finisherKind};
    const mesh=scene.triggerLocalSlash(spec),anim=scene.heroSlashAnim;
    scene.update(snapshot([{...spec,id:weapon+combo}]));
    assert.equal(scene.heroSlashAnim,anim);
    assert.equal(anim,mesh.userData.slash);
    return mesh;
  }
  function pose(mesh,p){
    scene.animateSpellEffects(mesh.userData.slash.startedAtSeconds+p*mesh.userData.slash.duration,0);
    scene.animateHeroSlash(body);
    assert.deepEqual(root.position,position);
    assert.deepEqual(scene.worldPosition,{id:'test',x:2,y:3,z:4});
  }
  for(const weapon of ['balanced','greatsword']){
    const first=swing(weapon,1);pose(first,.25);
    const yaw=body.rotation.y;
    assert.equal(first.children[0].material.uniforms.uSweepDir.value,1);
    const second=swing(weapon,2);pose(second,.25);
    assert.equal(second.children[0].material.uniforms.uSweepDir.value,-1);
    near(yaw,-body.rotation.y);
  }
  const moon=swing('balanced',3,'moon-cleave');pose(moon,.5);near(body.rotation.y,Math.PI);
  const shatter=swing('greatsword',3,'earth-shatter');
  pose(shatter,.37);near(body.position.y,1.15);
  pose(shatter,.87);near(body.position.y,-.12);
  const pierce=swing('rapier',1);near(pierce.userData.slash.duration,.24);
  pose(pierce,.5);near(body.position.z,.52);
  const star=swing('rapier',3,'star-pierce');
  const rays=star.children.filter(c=>c.name==='前刺星芒');
  assert.deepEqual(rays.map(c=>Math.sign(c.rotation.y)),[-1,0,1]);
  assert.deepEqual(rays.map(c=>c.material.uniforms.uPulseStart.value),[0,.25,.5]);
  for(const ray of rays)assert.equal(ray.material.uniforms.uThrust.value,1);
  near(star.userData.slash.duration,.32);
  for(let i=0;i<3;i++){
    pose(star,(i+.5)/3);near(body.position.z,.52);near(body.rotation.y,0);
    pose(star,(i+1)/3);near(body.position.z,0);
  }
});

test('词缀或护甲变化会重建外观，破甲与完美偏转各只触发一次粒子', t=>{
  const scene=Object.create(LayerScene.prototype),state=snapshot();
  const enemy={id:'marked',kind:'defector',hp:120,maxHp:120,x:3,y:3,z:4,
    spellAffixes:['meteor-ember'],ward:'magic',adaptations:[]};
  state.entities=[enemy];scene.update(state);
  const engine=scene.__vfxEngine;
  t.after(()=>{scene.clearSpellEffectsState();engine.dispose();});
  const entry=()=>scene.dynamic.get(enemy.id);
  const shell=entry().g.userData.wardShell;
  assert.equal(shell.children[0].material.wireframe,true);
  assert.deepEqual(entry().g.userData.rankRings.map(r=>r.material.depthWrite),[false,false]);
  const signature=entry().signature;enemy.adaptations=['adapt-ice'];scene.update(state);
  assert.notEqual(entry().signature,signature);
  assert.equal(entry().g.userData.sigils.children.length,2);
  for(const ward of ['fall-or-resonance','overcharge']){
    enemy.ward=ward;scene.update(state);
    assert.equal(entry().g.userData.wardShell.children.length,2);
  }
  const shards=t.mock.method(engine.particles,'emitBurst',()=>{});
  const rings=t.mock.method(engine.rings,'spawn',()=>{});
  const armored=entry().signature;enemy.ward=null;
  scene.update(state);scene.update(state);
  assert.notEqual(entry().signature,armored);assert.equal(entry().g.userData.wardShell,undefined);
  assert.equal(shards.mock.callCount(),1);
  state.combat.effects=[{id:'rebound',kind:'parry',x:3,y:3,z:4,element:'wind'}];
  scene.update(state);scene.update(state);
  assert.equal(rings.mock.callCount(),1);assert.equal(shards.mock.callCount(),2);
  assert.equal(rings.mock.calls[0].arguments[0].element,'glimmer');
});

test('长剑与细剑挥剑接反向冲刺不被幽灵冲刺斩拉回，冲刺后点击左键仍触发冲刺斩', t => {
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  for (const weapon of ['balanced', 'rapier']) {
    const game = new StreamingWorld(store, { startTier: 4 });
    game.setWeapon(weapon);
    game.startMission('T1');
    const w = game.runtime, p = w.player;
    w.enemies = []; w.props = []; w.obstacles = []; w.space = { structures: [] };
    const pred = new MovementPrediction(`dash-cancel-${weapon}`);
    pred.reconcile(game.snapshot());
    pred.beginInput();
    pred.advance({ x: 1, y: 0 }, 0.017);
    const startX = pred.position.x;

    // 1. 先朝右 (+X) 点击挥剑，并在同一 tick 前立刻朝反方向 (-X) 按冲刺
    assert.equal(game.attack({ x: startX + 3, y: pred.position.y, movement: pred.packet() }), true);
    pred.advance({ dash: { dx: -1, dy: 0 } }, 0.02);
    assert.equal(game.dash({ dx: -1, dy: 0, movement: pred.packet() }), true);
    game.tick(0.033);
    assert.equal(p.dashCharges, 1);
    assert.ok(p.dashUntil > w.time, `${weapon} 冲刺不应被之前挥剑转成的幽灵冲刺斩掐断`);
    assert.equal(p.lungeUntil, 0, `${weapon} 不应残留反方向突进`);
    assert.ok(w.effects.some(e => e.kind === 'slash' && !e.dashStrike), '前置挥剑应作为普通挥剑先行出手');

    for (let i = 0; i < 6; i++) {
      pred.advance({}, 0.033);
      game.setInput({ movement: pred.packet() });
      game.tick(0.033);
      pred.reconcile(game.snapshot());
    }
    near(p.x, startX - 3.33);
    near(pred.position.x, startX - 3.33);

    // 2. 模拟按住左键发心跳包后紧接按下 Space 冲刺：即使同帧带有旧 attack 心跳包，也不应吞掉冲刺；之后再单独点左键仍正常打出冲刺斩
    pred.advance({ dash: { dx: 1, dy: 0 } }, 0.017);
    assert.equal(game.dash({ dx: 1, dy: 0, movement: pred.packet() }), true);
    assert.equal(game.attack({ x: pred.position.x + 4, y: pred.position.y, movement: pred.packet() }), true);
    game.tick(0.033);
    assert.equal(p.dashUntil, 0);
    assert.ok(p.lungeSpeed > 0);
    assert.equal(w.effects.findLast(e => e.kind === 'slash').dashStrike, true);
    game.camp();
  }
});

test('细剑剑气使用 4 子网格宽实锐角箭镞刀浪、统一尾迹配色及衔接点并保留 +Z 0.92 顶点契约', () => {
  const scene = Object.create(LayerScene.prototype);
  const rapierWave = { id: 'r-wave', tag: 'sword-wave', weapon: 'rapier', x: 1, y: 2, z: 4, vx: 0, vy: 12, until: 10.65, element: 'wind' };
  const rapierPlain = { id: 'r-plain', tag: 'sword-wave', weapon: 'rapier', x: 3, y: 2, z: 4, vx: 0, vy: 12, until: 10.65 };
  const balancedWave = { id: 'b-wave', tag: 'sword-wave', weapon: 'balanced', x: 5, y: 2, z: 4, vx: 0, vy: 12, until: 10.65, element: 'wind' };
  const neutralRef = { id: 'n-ref', tag: 'fire-bolt', x: 7, y: 2, z: 4, vx: 0, vy: 12, until: 10.65, element: 'neutral' };
  scene.update({ time: 10, world: { id: 'test', x: 1, y: 2, z: 4 }, space: { structures: [] }, entities: [], combat: { projectiles: [rapierWave, rapierPlain, balancedWave, neutralRef], effects: [] } });
  const rGroup = scene.spellMeshes.get('r-wave');
  const bGroup = scene.spellMeshes.get('b-wave');
  assert.equal(rGroup.children.length, 4);
  assert.equal(rGroup.children[0].material.uniforms.uZigzag.value, 1);
  assert.equal(bGroup.children[0].material.uniforms.uZigzag.value, 0);
  for (const child of rGroup.children) assert.equal(child.userData.ownGeometry, true);
  const pos = rGroup.children[0].geometry.attributes.position;
  let minZ = Infinity, maxZ = -Infinity, minX = Infinity, maxX = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    minZ = Math.min(minZ, pos.getZ(i));
    maxZ = Math.max(maxZ, pos.getZ(i));
    minX = Math.min(minX, pos.getX(i));
    maxX = Math.max(maxX, pos.getX(i));
  }
  near(maxZ, 0.92);
  assert.ok(maxZ - minZ > 1.4 && maxX - minX > 1.6, '箭镞刃面应保持宽实体量');
  assert.ok(pos.getZ(7) >= 0.919 && pos.getZ(7) - pos.getZ(6) > 0.5, '箭尖处前后缘应保持充足锋面厚度');

  const trails = scene.__vfxEngine.trails.trails;
  const rTrail = trails.get('r-wave');
  const pTrail = trails.get('r-plain');
  const bTrail = trails.get('b-wave');
  const nTrail = trails.get('n-ref');
  near(rTrail.width, 0.52);
  near(bTrail.width, 0.42);
  near(rTrail.points[0].z, 2 - 0.15);
  near(bTrail.points[0].z, 2 - 0.05);
  for (const t of [rTrail, pTrail, bTrail]) {
    near(t.r, nTrail.r); near(t.g, nTrail.g); near(t.b, nTrail.b);
  }
  scene.clearSpellEffectsState();
  scene.__vfxEngine.dispose();
});

test('细剑星光突刺去除 zigWave 抖动，三段 star-pierce 追加连刺并维持核心合约', () => {
  const scene = Object.create(LayerScene.prototype);
  const spec1 = { id: 'r1', kind: 'slash', x: 2, y: 3, z: 4, angle: 0, arc: 42, combo: 1, radius: 3.4, weapon: 'rapier', until: 10.24 };
  const spec3 = { id: 'r3', kind: 'slash', x: 2, y: 3, z: 4, angle: 0, arc: 42, combo: 3, radius: 4.4, weapon: 'rapier', finisherKind: 'star-pierce', until: 10.32 };
  scene.update({ time: 10, world: { id: 'test', x: 2, y: 3, z: 4 }, space: { structures: [] }, entities: [], combat: { projectiles: [], effects: [spec1, spec3] } });
  const g1 = scene.spellMeshes.get('r1');
  const g3 = scene.spellMeshes.get('r3');
  assert.equal(g1.children.length, 2);
  assert.equal(g3.children.length, 4);
  for (const child of [...g1.children, ...g3.children]) {
    assert.equal(child.material.uniforms.uThrust.value, 1);
    assert.ok(!child.material.fragmentShader.includes('zigWave'), '突刺着色器不得保留锯齿抖动');
    assert.ok(!child.material.fragmentShader.includes('zigOffset'), '突刺着色器不得保留锯齿偏移');
  }
  const coreRays = g3.children.filter(c => c.name === '前刺星芒');
  assert.deepEqual(coreRays.map(c => Math.sign(c.rotation.y)), [-1, 0, 1]);
  assert.deepEqual(coreRays.map(c => c.material.uniforms.uPulseStart.value), [0, 0.25, 0.5]);
  scene.clearSpellEffectsState();
  scene.__vfxEngine.dispose();
});

test('阵亡、区域行动与试炼结束提示均已统一为按 M 返营（无按 B 残留）', t => {
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4 });
  game.startMission('T1');
  game.runtime.defeated = true;
  game.setInput({ paused: false });
  game.tick(0.033);
  assert.ok(game.message.includes('按 M 返营'));
  assert.ok(!game.message.includes('按 B'));
  game.camp();
  for (const rel of ['../src/world.mjs', '../src/raid-gauntlet.mjs']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(/按\s*B/.test(src), false, `${rel} 不得残留按 B 文案`);
  }
});

test('闪避后按住左键自动恢复连续挥剑、保留连招不断，前突自动冲刺斩、后撤安全续平砍', t => {
  const doc = new EventTarget(), win = new EventTarget(), canvas = new EventTarget();
  canvas.focus = () => {};
  const docDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const winDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.assign(globalThis, { document: doc, window: win });
  t.after(() => {
    if (docDesc) Object.defineProperty(globalThis, 'document', docDesc); else delete globalThis.document;
    if (winDesc) Object.defineProperty(globalThis, 'window', winDesc); else delete globalThis.window;
  });
  const view = { paused: false, tacticalPaused: false, inWorld: true };
  const input = createInput({ canvas, view: () => view, action() {}, changed() {} });
  const mockScene = { ground: () => ({ x: 10, y: 0, z: 0 }) };
  const mockMove = { time: 1.0, position: { dashUntil: 0 }, packet: () => ({}) };

  canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { button: 0, clientX: 5, clientY: 5 }));
  let pkt = input.packet({ x: 0, y: 0 }, mockScene, mockMove);
  assert.equal(pkt.attack, true);
  assert.equal(pkt.attackHold, true);

  doc.tagName = 'CANVAS';
  doc.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { code: 'Space', repeat: false }));
  assert.equal(input.attack, false);
  mockMove.position.dashUntil = 1.18;
  pkt = input.packet({ x: 0, y: 0 }, mockScene, mockMove);
  assert.equal(pkt.attack, false, '闪避途中不得提前放出恢复挥剑');
  assert.equal(pkt.attackHold, false);

  mockMove.time = 1.19;
  pkt = input.packet({ x: 0, y: 0 }, mockScene, mockMove);
  assert.equal(pkt.attack, true, '闪避结束瞬间按住左键必须自动恢复连挥');
  assert.equal(pkt.attackHold, true);

  win.dispatchEvent(new Event('pointerup'));
  pkt = input.packet({ x: 0, y: 0 }, mockScene, mockMove);
  assert.equal(pkt.attack, false);
  assert.equal(pkt.attackHold, false);

  // 权威世界校验：保留连招段数 + 顺向保持按住触发冲刺斩 + 后撤躲招自动续挥不反拉
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4 });
  game.startMission('T1');
  const w = game.runtime, p = w.player;
  w.enemies = []; w.props = []; w.obstacles = []; w.space = { structures: [] };
  const predForward = new MovementPrediction('resume-fwd');
  predForward.reconcile(game.snapshot());
  predForward.beginInput();
  assert.equal(game.attack({ x: p.x + 4, y: p.y, movement: predForward.packet() }), true);
  game.tick(0.033);
  assert.equal(p.comboStep, 1);

  predForward.advance({ dash: { dx: 1, dy: 0 } }, 0.02);
  assert.equal(game.dash({ dx: 1, dy: 0, movement: predForward.packet() }), true);
  game.tick(0.033);
  assert.ok(p.comboUntil > w.time + 1.1, '闪避应顺延连招有效窗');
  for (let i = 0; i < 6; i++) {
    predForward.advance({}, 0.033);
    game.setInput({ movement: predForward.packet() });
    game.tick(0.033);
    predForward.reconcile(game.snapshot());
  }
  game.setInput({ movement: predForward.packet(), attack: true, attackHold: true, aimX: 4, aimY: 0, targetX: p.x + 4, targetY: p.y });
  game.tick(0.033);
  assert.equal(w.effects.findLast(e => e.kind === 'slash').dashStrike, true, '顺向按住左键闪避后应自动衔接强力冲刺斩');
  assert.ok(p.lungeSpeed > 0);
  game.camp();

  const gameBack = new StreamingWorld(store, { startTier: 4 });
  gameBack.startMission('T1');
  const wb = gameBack.runtime, pb = wb.player;
  wb.enemies = []; wb.props = []; wb.obstacles = []; wb.space = { structures: [] };
  const predBack = new MovementPrediction('resume-back');
  predBack.reconcile(gameBack.snapshot());
  predBack.beginInput();
  assert.equal(gameBack.attack({ x: pb.x + 4, y: pb.y, movement: predBack.packet() }), true);
  gameBack.tick(0.033);
  assert.equal(pb.comboStep, 1);

  predBack.advance({ dash: { dx: -1, dy: 0 } }, 0.02);
  assert.equal(gameBack.dash({ dx: -1, dy: 0, movement: predBack.packet() }), true);
  gameBack.tick(0.033);
  for (let i = 0; i < 6; i++) {
    predBack.advance({}, 0.033);
    gameBack.setInput({ movement: predBack.packet() });
    gameBack.tick(0.033);
    predBack.reconcile(gameBack.snapshot());
  }
  const backStartX = pb.x;
  gameBack.setInput({ movement: predBack.packet(), attack: true, attackHold: true, aimX: 4, aimY: 0, targetX: pb.x + 4, targetY: pb.y });
  gameBack.tick(0.033);
  const backSlash = wb.effects.findLast(e => e.kind === 'slash');
  assert.equal(backSlash.dashStrike, false, '后撤闪避按住恢复应衔接普通连挥而非反向拉回冲刺斩');
  assert.equal(backSlash.combo, 2, '闪避后应延续第 2 段连招');
  assert.equal(pb.lungeUntil, 0);
  assert.ok(pb.x <= backStartX + 0.01);
  gameBack.camp();
});

test('冲刺斩包含破风外刃、细剑三层贯空与双冲击波环，且认领不重复播放', () => {
  const scene = Object.create(LayerScene.prototype);
  scene.update(snapshot());
  const localBalanced = scene.triggerLocalSlash({
    ...slash, id: 'dash-bal', angle: 0, combo: 2, radius: 3.8, weapon: 'balanced',
    dashStrike: true, impactX: 3.6, impactY: 3, impactRadius: 2.1,
  });
  assert.ok(localBalanced.children.some(c => c.name === '冲刺破风'));
  scene.animateSpellEffects(localBalanced.userData.slash.startedAtSeconds + 0.016, 0.016);
  const diagBefore = scene.__vfxEngine.rings.activeCount;
  assert.equal(diagBefore, 2, '本地冲刺斩应立即释放起手与落点双层冲击环');
  assert.ok(scene.__vfxEngine.particles.activeCount >= 20);

  scene.update(snapshot([{
    ...slash, id: 'dash-bal', angle: 0, combo: 2, radius: 3.8, weapon: 'balanced',
    dashStrike: true, impactX: 3.6, impactY: 3, impactRadius: 2.1, until: 10.45,
  }]));
  assert.equal(scene.__vfxEngine.rings.activeCount, diagBefore, '同向认领不得重复播放冲击波环');

  scene.update(snapshot([{
    ...slash, id: 'dash-rap', angle: 0, combo: 1, radius: 6.4, weapon: 'rapier',
    dashStrike: true, impactX: 4.4, impactY: 3, impactRadius: 1.9, until: 10.45,
  }]));
  const rDashMesh = scene.spellMeshes.get('dash-rap');
  assert.equal(rDashMesh.children.length, 3);
  assert.ok(rDashMesh.children.some(c => c.name === '破风星芒'));
  assert.equal(scene.__vfxEngine.rings.activeCount, 4, '新 ID 服务端冲刺斩快照应发射额外 2 个冲击环');

  scene.clearSpellEffectsState();
  scene.__vfxEngine.dispose();
});

test('服务端 attackHold 跨冷却持续连挥零漏刀，松手、冲刺与超时立即停止', t => {
  const store = new WorldStore(':memory:');
  t.after(() => store.close());
  const game = new StreamingWorld(store, { startTier: 4 });
  game.startMission('T1');
  const w = game.runtime, p = w.player;
  w.enemies = []; w.props = []; w.obstacles = [];

  // 第一包于冷却尾巴触发未成行时，attackHold=true 下后续 tick 自动无缝接出多刀
  const pred = new MovementPrediction('hold-chain');
  pred.reconcile(game.snapshot());
  pred.beginInput();
  const seenSlashes = new Set();
  const trackSlashes = () => {
    for (const e of w.effects) if (e.kind === 'slash') seenSlashes.add(e.id);
  };
  game.setInput({
    movement: pred.packet(), attack: true, attackHold: true,
    aimX: 4, aimY: 0, targetX: p.x + 4, targetY: p.y,
  });
  for (let i = 0; i < 24; i++) {
    game.tick(1 / 30);
    trackSlashes();
    // 冷却末包在未重发 /api/input 的空隙间依然要按住出刀
  }
  const afterHold = seenSlashes.size;
  assert.ok(afterHold >= 3, `0.8s 内仅靠 attackHold 应连出 >=3 刀，实得 ${afterHold}`);

  // 松开左键通知立即终止后续出刀
  game.setInput({ attack: false, attackHold: false });
  for (let i = 0; i < 15; i++) { game.tick(1 / 30); trackSlashes(); }
  assert.equal(seenSlashes.size, afterHold, '松手后冷却转好也不得继续挥剑');

  // 冲刺清空 attackHold 并中止遗留挥剑
  game.setInput({ attack: true, attackHold: true, aimX: 4, aimY: 0, targetX: p.x + 4, targetY: p.y });
  game.tick(1 / 30);
  trackSlashes();
  pred.reconcile(game.snapshot());
  pred.advance({ dash: { dx: 1, dy: 0 } }, 0.02);
  const beforeDash = seenSlashes.size;
  assert.equal(game.dash({ dx: 1, dy: 0, movement: pred.packet() }), true);
  for (let i = 0; i < 15; i++) { game.tick(1 / 30); trackSlashes(); }
  assert.equal(seenSlashes.size, beforeDash, '冲刺清除 attackHold 后不得残留连续挥剑');

  // 超过 1.2s 无输入进入 idle 分支同样清理 attackHold
  game.setInput({ attack: true, attackHold: true, aimX: 4, aimY: 0, targetX: p.x + 4, targetY: p.y });
  game.tick(1.3);
  trackSlashes();
  const idleCount = seenSlashes.size;
  game.setInput({ aimX: 4, aimY: 0 });
  for (let i = 0; i < 15; i++) { game.tick(1 / 30); trackSlashes(); }
  assert.equal(seenSlashes.size, idleCount, '超时进入 idle 后应彻底清零 attackHold');
});


function motionPacket(t, x, y, extra={}, space={structures:[]}) {
  const state = snapshot([], t);
  state.space = space;
  const enemy = {id:'walker',kind:'rusher',hp:20,maxHp:20,x,y,z:0,...extra};
  state.entities = [enemy];
  state.combat.companions = [{...enemy,id:'friend',kind:'companion'}];
  return state;
}

test('连续补发十帧保留怪物与伙伴的转角和末尾停步，两种收包入口一致', t => {
  for (const batched of [false,true]) {
    const scene = motionScene();
    t.after(() => scene.__vfxEngine.dispose());
    scene.update(motionPacket(10,1,1));
    const packets = Array.from({length:10}, (_,i) => motionPacket(10+(i+1)/30,
      1 + Math.min(5,i+1)*.1, 1 + Math.max(0,Math.min(4,i-4))*.1));
    if (batched) scene.update({...packets.at(-1),_motionHistory:packets.slice(0,-1)});
    else for (const packet of packets) scene.update(packet);
    const paths = new Map([...scene.dynamic].map(([id,e])=>[id,[e.g.position.clone()]]));
    for (let i=1; i<=45; i++) {
      scene.render(i*1000/60,null);
      for (const [id,entry] of scene.dynamic) paths.get(id).push(entry.g.position.clone());
    }
    for (const path of paths.values()) {
      assert.ok(path.some(p=>p.x>1.45 && p.z<1.05),'显示轨迹必须经过折角');
      for (let i=1; i<path.length; i++) {
        assert.ok(path[i].distanceTo(path[i-1]) < .10, '积压帧分散到各绘制帧');
        assert.ok(path[i].x>=path[i-1].x-1e-6 && path[i].z>=path[i-1].z-1e-6);
      }
      near(path.at(-1).x,1.5);
      near(path.at(-1).z,1.4);
    }
  }
});

test('断流超过100ms沿墙滑行，380ms止步，恢复直线同向时平顺追赶', t => {
  const scene = motionScene();
  t.after(() => scene.__vfxEngine.dispose());
  const space = {structures:[{id:'deck',bounds:[0,0,8,8],terrainHoles:[],
    walls:[{rect:[3,0,3.1,8],z1:3.9,z2:6}],
    surfaces:[{id:'deck-top',rect:[0,0,4,4],holes:[],walkable:true,z:4}]}]};
  const extra = {z:4,surfaceId:'deck-top'};
  scene.update(motionPacket(10,2.4,3,extra,space));
  scene.update(motionPacket(10.05,2.55,3.15,extra,space));
  const positions = [];
  for (let i=1; i<=36; i++) {
    scene.render(i*1000/60,null);
    positions.push(scene.dynamic.get('walker').g.position.clone());
  }
  assert.ok(positions[18].z>positions[8].z+.15,'贴墙方向在断流后仍连续推进');
  for (const p of positions) { assert.ok(p.x<=2.7+1e-6 && p.z<=4); near(p.y,4); }
  near(positions[30].z,positions[35].z);
  const packets = Array.from({length:10}, (_,i)=>motionPacket(10.05+(i+1)/30,
    2.65,Math.min(3.97,3.15+(i+1)*.09),extra,space));
  scene.update({...packets.at(-1),_motionHistory:packets.slice(0,-1)});
  let last = positions.at(-1);
  for (let i=37; i<=52; i++) {
    scene.render(i*1000/60,null);
    const p = scene.dynamic.get('walker').g.position.clone();
    assert.ok(p.z >= last.z-.00001 && p.distanceTo(last)<.14,'同向重传不能把显示坐标拉回过去');
    last = p;
  }
  assert.ok(last.z>positions.at(-1).z);
  // 独立的断流把外推引向平台边沿；剩余惯性不能跨出可走支撑面。
  scene.update(motionPacket(11,2.65,3.96,{...extra,vx:0,vy:4},space));
  for (let i=53; i<=115; i++) {
    scene.render(i*1000/60,null);
    const p=scene.dynamic.get('friend').g.position;
    assert.ok(p.z<=4);
    near(p.y,4);
  }
});
/** 保留真实的场景同步与逐帧渲染逻辑，以空绘制器代替 GPU。 */
function motionScene() {
  const scene = Object.create(LayerScene.prototype);
  scene.renderer = { clear() {}, render() {} };
  scene.softwareRenderer = true;
  scene.scene = new THREE.Scene();
  scene.scene.background = new THREE.Color();
  scene.scene.fog = new THREE.Fog(0, 1, 2);
  scene.camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 100);
  scene.hero = new THREE.Group();
  scene.hero.userData = {};
  scene.follow = new THREE.Vector3(2, 4, 3);
  scene.ghost = new THREE.Group();
  scene.ghostScene = new THREE.Scene();
  scene.heroScene = new THREE.Scene();
  scene.aim = new THREE.Group();
  scene.aimLine = new THREE.Group();
  scene.aimLineGeo = { attributes: { position: { setXYZ() {}, needsUpdate: false } } };
  scene.blockMark = new THREE.Group();
  scene.dimPlane = new THREE.Group();
  scene.skyColor = new THREE.Color();
  scene.frameTimes = [];
  scene.last = 0;
  scene.applyFloorView = () => {};
  scene.updateVision = () => {};
  scene.animateHeroSlash = () => {};
  scene.animateStride = () => {};
  scene.buildStructure = () => {};
  scene.initLayerResources();
  return scene;
}

test('LayerScene 视觉纠偏与实体位置在渲染时指数平滑收敛，无渲染器与大跃迁即刻归位', () => {
  const headless = Object.create(LayerScene.prototype);
  headless.update(snapshot([], 10));
  headless.update({ ...snapshot([], 10.1), world: { id: 'test', x: 3.0, y: 3, z: 4 } });
  assert.equal(headless.heroVisualOffset.length(), 0, '无头场景无 renderer 时不累计平滑偏移');

  const scene = motionScene();
  const enemy = { id: 'e-1', kind: 'rusher', x: 5, y: 6, z: 0, hp: 20, maxHp: 20 };

  scene.update({ time: 10, world: { id: 'test', x: 2, y: 3, z: 4 }, space: { structures: [] }, entities: [enemy], combat: { effects: [] } });
  const entry = scene.dynamic.get('e-1');
  assert.equal(entry.g.position.x, 5);

  // 对账产生 1.0m 回纠误差：首帧位置不得猛跳回 1.0，应平滑保留视觉延续并在多帧内收敛
  scene.update({ time: 10.05, world: { id: 'test', x: 1.0, y: 3, z: 4 }, space: { structures: [] }, entities: [{ ...enemy, x: 7 }], combat: { effects: [] } });
  assert.ok(Math.abs(scene.heroVisualOffset.x - 1.0) < 1e-6);
  scene.render(16, null);
  assert.ok(scene.hero.position.x > 1.5 && scene.hero.position.x < 2.0, `首帧应缓步回纠，实为 ${scene.hero.position.x}`);
  assert.ok(entry.g.position.x > 5 && entry.g.position.x < 7, `怪物位置应逐步插值向 7 移动，实为 ${entry.g.position.x}`);
  for (let ms = 32; ms <= 400; ms += 16) scene.render(ms, null);
  assert.ok(Math.abs(scene.hero.position.x - 1.0) < 0.02, '400ms 内视觉位置应收敛至权威坐标');
  assert.ok(Math.abs(entry.g.position.x - 7) < 0.02);

  // 超过 3.5m 传送立即归零偏移
  scene.update({ time: 10.5, world: { id: 'test', x: 8.0, y: 3, z: 4 }, space: { structures: [] }, entities: [enemy], combat: { effects: [] } });
  assert.equal(scene.heroVisualOffset.length(), 0);

  scene.clearSpellEffectsState();
  scene.__vfxEngine.dispose();
});

test('vfx-manager 跨海迟到刀光与本地施法起手去重不双发', () => {
  const scene = Object.create(LayerScene.prototype);
  scene.update(snapshot());
  const local = scene.triggerLocalSlash({ ...slash, angle: 0.1, weapon: 'balanced', combo: 1 });
  const start = local.userData.slash.startedAtSeconds;
  // 0.46s 时 pendingSlashes 照常释放（保留既有清理契约），进入短期过期记录
  scene.animateSpellEffects(start + 0.46, 0.016);
  assert.equal(blades(scene).length, 0);

  // 0.1s 后服务器延迟推来同向权威挥剑事件：应识别为同一刀回声而不绘制第二把重复刀光
  scene.update({
    ...snapshot([{ ...slash, id: 'delayed-srv-slash', angle: 0.12, weapon: 'balanced', combo: 1, until: 10.9 }]),
    world: { id: 'test', x: 2, y: 3, z: 4 },
  });
  assert.equal(blades(scene).length, 0, '跨海迟到的同向挥剑回声不应重复创建第二组刀光');

  // 真正全新方向的一刀照常立即渲染
  scene.update(snapshot([{ ...slash, id: 'fresh-srv-slash', angle: Math.PI, weapon: 'balanced', combo: 2, until: 10.9 }]));
  assert.equal(blades(scene).length, 1);

  // 本地 0ms 施法星轨法阵触发后，同一秒内到达的服务器 cast 事件不双发冲击环
  const ringBefore = scene.__vfxEngine.rings.activeCount;
  scene.triggerLocalCast({ x: 2, y: 3, z: 4, element: 'fire', overcharged: false });
  assert.equal(scene.__vfxEngine.rings.activeCount, ringBefore + 1);
  const spawnedCastCount = scene.__vfxEngine.rings.activeCount;
  scene.update(snapshot([{ id: 'srv-cast-echo', kind: 'cast', x: 2.1, y: 3.1, z: 4, radius: 1, element: 'fire', until: 10.45 }]));
  assert.equal(scene.__vfxEngine.rings.activeCount, spawnedCastCount, '权威 cast 回声到达不得再次生成重复法阵');

  scene.clearSpellEffectsState();
  scene.__vfxEngine.dispose();
});

test('60Hz 弹芯、剑气尾迹和持久法术在两次快照之间连续推进，断流限幅，折射切断旧轨迹', t => {
  const scene=motionScene();
  t.after(()=>scene.__vfxEngine.dispose());
  let seconds=10;
  scene.combatAnimationTime=()=>seconds;
  const bolt={id:'bolt',x:2,y:3,z:4,vx:6,vy:0,vz:2,gravity:8};
  const wave={...bolt,id:'wave',tag:'sword-wave',weapon:'rapier'};
  const effects=[
    {id:'warn',kind:'telegraph',x:2,y:3,z:4,startedAt:10,until:11},
    {id:'ring',kind:'resonance',x:2,y:3,z:4,radius:2,until:10.8},
    {id:'ray',kind:'beam',x:2,y:3,z:4,until:10.24},
  ];
  function sync(shift=0, vx=6, vy=0) {
    const state=snapshot(effects,seconds);
    state.combat.projectiles=[bolt,wave].map(b=>({...b,x:b.x+shift,vx,vy}));
    scene.update(state);
  }
  sync();
  const meshes=scene.spellMeshes, m=meshes.get('bolt'), trail=()=>scene.__vfxEngine.trails.trails.get('wave').points;
  const ring=meshes.get('ring'),scale=ring.scale.x,opacity=ring.material.opacity;
  for(let i=1;i<=6;i++){
    seconds=10+i/60;
    scene.animateSpellEffects(seconds,1/60);
    near(m.position.x,2+.1*i);
    near(m.position.y,4+2*i/60-4*(i/60)**2);
    near(meshes.get('wave').position.x,m.position.x);
    near(meshes.get('warn').material.uniforms.uProgress.value,i/60);
    near(meshes.get('ray').children[0].material.uniforms.uProgress.value,i/60/.24);
  }
  assert.ok(trail().length>=3 && trail().length<=10);
  assert.ok(ring.scale.x>scale && ring.material.opacity<opacity);
  const before=m.position.clone(), yaw=m.rotation.y;
  sync(.5,0,6);
  assert.ok(m.position.equals(before),'小幅校准不能在收包时移动网格');
  for(let i=0;i<6;i++){seconds+=1/60;scene.animateSpellEffects(seconds,1/60);}
  near(m.position.x,2.5);near(m.position.z,3.6);assert.ok(m.rotation.y<yaw);
  seconds+=1;scene.animateSpellEffects(seconds,.1);
  near(m.position.z,3+.16*6);
  near(meshes.get('warn').material.uniforms.uProgress.value,1);
  sync(10);near(m.position.x,12);assert.equal(trail().length,1);
});

test('同帧多次对账、怪物与伙伴换模、急停及传送保持显示连续',t=>{
  const scene=motionScene();t.after(()=>scene.__vfxEngine.dispose());
  let clock=3;
  const enemy={id:'enemy',kind:'rusher',x:2,y:3,z:0,hp:20,maxHp:20};
  const buddy={...enemy,id:'buddy',kind:'companion'};
  function sync(x,heroX,{changed=false,paused=false}={}){
    const state=snapshot([],clock);
    state.world={id:'motion',x:heroX,y:3,z:0,paused,tacticalPaused:paused};
    state.entities=[{...enemy,x,ward:changed?'magic':null}];
    state.combat.companions=[{...buddy,x,variant:changed?'golem':'companion'}];
    scene.update(state);
  }
  sync(2,2);clock+=.1;sync(2.3,1.2);
  clock+=.01;sync(2.33,1.4);clock+=.01;sync(2.36,1.8);
  near(scene.heroVisualOffset.x,.2);
  scene.render(16,null);
  assert.ok(scene.hero.position.x>1.8 && scene.hero.position.x<2);
  const old=['enemy','buddy'].map(id=>{
    const g=scene.dynamic.get(id).g;
    g.rotation.y=-Math.PI+.025;
    return {g,pos:g.position.clone(),yaw:g.rotation.y};
  });
  clock+=.05;sync(2.51,1.8,{changed:true});
  let i=0;
  for(const id of ['enemy','buddy']){
    const entry=scene.dynamic.get(id),original=old[i++];
    assert.notEqual(entry.g,original.g);
    assert.ok(entry.g.position.equals(original.pos));
    near(entry.g.rotation.y,original.yaw);
    entry.targetYaw=Math.PI-.025;
  }
  for(let ms=32;ms<=192;ms+=16)scene.render(ms,null);
  for(const id of ['enemy','buddy']){
    const entry=scene.dynamic.get(id);
    assert.ok(entry.g.position.x>2.51 && entry.g.position.x<=2.81);
    assert.ok(Math.abs(entry.g.rotation.y)>3,'跨 ±π 按短弧转身');
  }
  clock+=.2;sync(2.7,1.8,{changed:true,paused:true});
  for(const {g} of scene.dynamic.values())near(g.position.x,2.7);
  clock+=.1;sync(18,1.8);
  for(const {g} of scene.dynamic.values())near(g.position.x,18);
});


test('350ms 断流时飞弹与剑气持续飞行，寿命、侧墙与弧顶楼板限制外推', t => {
  const scene = motionScene();
  t.after(() => scene.__vfxEngine.dispose());
  let seconds = 10;
  scene.combatAnimationTime = () => seconds;
  const state = snapshot([], seconds);
  state.space.structures = [{ id:'room', bounds:[0,0,9,9], terrainHoles:[],
    walls:[{ rect:[4, 2, 4.3, 4], z1:0, z2:4 }],
    surfaces:[{ id:'ceiling', rect:[1, 5, 8, 7], z:1.36, holes:[] }] }];
  const bolt = { id:'bolt', team:'enemy', x:2, y:0, z:1, vx:6, vy:0, radius:.2, until:11 };
  state.combat.projectiles = [bolt, { ...bolt, id:'wave', team:'hero', tag:'sword-wave' },
    { ...bolt, id:'wall', y:3 }, { ...bolt, id:'roof', y:6, vz:4, gravity:20 },
    { ...bolt, id:'short', until:10.2 }];
  scene.update(state);
  const meshes = scene.spellMeshes;
  for (let frame = 1; frame <= 30; frame++) {
    const age = frame / 60;
    seconds = 10 + age;
    scene.animateSpellEffects(seconds, 1 / 60);
    for (const id of ['bolt','wave']) near(meshes.get(id).position.x, 2 + 6 * Math.min(.42, age));
    assert.ok(meshes.get('wall').position.x <= 3.95 + 1e-7);
    assert.ok(meshes.get('roof').position.y <= 1.36 + 1e-5);
  }
  near(meshes.get('wall').position.x, 3.95);
  assert.ok(meshes.get('roof').position.y > 1.35);
  near(meshes.get('short').position.x, 3.2);
  const points = scene.__vfxEngine.trails.trails.get('wave').points;
  assert.ok(points.length >= 3 && points[0].x > 4.3, '剑气拖尾持续更新到最后的安全位置');
});

test('同帧补发十条弹道时保持可见位置，停表不续命，暂停和反弹立刻对齐', t => {
  const scene = motionScene();
  t.after(() => scene.__vfxEngine.dispose());
  let seconds = 10;
  scene.combatAnimationTime = () => seconds;
  const base = { id:'bolt', x:2, y:3, z:1, vx:12, vy:0, team:'enemy', radius:.2, until:12 };
  const sync = (time, x, extra={}, paused=false) => {
    const state = snapshot([], time);
    state.world.paused = paused;
    state.combat.projectiles = [{...base, x, ...extra}];
    scene.update(state);
  };
  sync(10, 2);
  const mesh = scene.spellMeshes.get('bolt');
  seconds += .02;
  scene.animateSpellEffects(seconds,.02);
  const before = mesh.position.x;
  // 模拟主线程解冻后首个 RAF 之前的重传；十次 update 共用上次实际画出的位置。
  seconds += .34;
  for (let i=1; i<=10; i++) {
    sync(10+i/30, 2+12*i/30);
    near(mesh.position.x,before);
  }
  for (let i=1; i<=6; i++) {
    seconds += 1/60;
    scene.animateSpellEffects(seconds,1/60);
    assert.ok(mesh.position.x > before && mesh.position.x <= 6 + .2*i + 1e-6);
  }
  near(mesh.position.x,7.2);
  // 重复的 HTTP/SSE 基线不能把动画的外推年龄重置为零。
  sync(10+10/30, 6);
  seconds += .4;
  scene.animateSpellEffects(seconds,1/60);
  near(mesh.position.x,6 + 12*.42);
  sync(10.8, 10.8, {team:'hero',vx:-12});
  near(mesh.position.x,10.8);
  assert.equal(scene.__vfxEngine.trails.trails.get('bolt').points.length,1);
  sync(10.9, 9.7, {team:'hero',vx:-12}, true);
  seconds += .1;
  scene.animateSpellEffects(seconds,.1);
  near(mesh.position.x,9.7);
});


test('合并的历史帧保留瞬态命中和两次反弹，静态网格只同步最终态', t => {
  const scene = motionScene();
  t.after(() => scene.__vfxEngine.dispose());
  let seconds = 10;
  scene.combatAnimationTime = () => seconds;
  const strike = { id:'short-hit', kind:'hit', x:2, y:3, z:1, amount:7 };
  function frame(time, x, team, effects=[]) {
    const state = snapshot(effects,time);
    state.combat.projectiles = [{id:'orb',team,x,y:3,z:1,vx:team==='enemy'?6:-6,vy:0,until:12}];
    return state;
  }
  scene.update(frame(10,2,'enemy'));
  seconds += .08;
  scene.animateSpellEffects(seconds,.08);
  const bursts = t.mock.method(scene.__vfxEngine.particles,'emitBurst',()=>{});
  const next = frame(10.18,2.7,'enemy');
  next._motionHistory = [frame(10.1,2.55,'hero',[strike]),frame(10.15,2.50,'hero',[strike])];
  scene.update(next);
  near(scene.spellMeshes.get('orb').position.x,2.7);
  assert.equal(scene.__vfxEngine.trails.trails.get('orb').points.length,1);
  assert.equal(bursts.mock.callCount(),1);
});

test('深渊换层 floor 变更先清 VFX，飞弹自然到期温和收尾，弧线弹安全区间复用减少 trace', t => {
  // 1. 深渊 floor 换层清 VFX
  const scene = motionScene();
  t.after(() => scene.__vfxEngine.dispose());
  const f1 = snapshot([], 10);
  f1.world.id = 'ABYSS';
  f1.mission = { runId: 'abyss-1', floor: 1 };
  f1.combat.projectiles = [{ id: 'ab-bolt', team: 'enemy', x: 1, y: 1, z: 1, vx: 4, vy: 0, until: 10.3 }];
  scene.update(f1);
  assert.ok(scene.spellMeshes.has('ab-bolt'));
  const spawnRing = t.mock.method(scene.__vfxEngine.rings, 'spawn');
  const f2 = snapshot([], 10.05);
  f2.world.id = 'ABYSS';
  f2.mission = { runId: 'abyss-1', floor: 2 };
  scene.update(f2);
  assert.equal(scene.spellMeshes.size, 0);
  assert.equal(spawnRing.mock.callCount(), 0);

  // 2. 自然到期仅温和粒子淡出不炸扩散环；提前命中保留爆散与环
  const expScene = motionScene();
  t.after(() => expScene.__vfxEngine.dispose());
  const pStart = snapshot([], 10);
  pStart.combat.projectiles = [{ id: 'nat', team: 'hero', x: 1, y: 1, z: 1, vx: 4, vy: 0, until: 10.5 }];
  expScene.update(pStart);
  const burstMock = t.mock.method(expScene.__vfxEngine.particles, 'emitBurst');
  const ringMock = t.mock.method(expScene.__vfxEngine.rings, 'spawn');
  const pNaturalEnd = snapshot([], 10.5);
  expScene.update(pNaturalEnd);
  assert.equal(burstMock.mock.callCount(), 1);
  assert.equal(burstMock.mock.calls[0].arguments[0].count, 3);
  assert.equal(ringMock.mock.callCount(), 0);

  // 3. 弧线弹连续推进命中安全窗口缓存，减少重复 trace（含重力抛物线 vz 随时间线性递减）
  let traceCalls = 0;
  let fakeHit = null;
  const arcScene = motionScene();
  t.after(() => arcScene.__vfxEngine.dispose());
  const mockTrace = () => { traceCalls++; return fakeHit; };
  arcScene.update(snapshot([], 19.9));
  const arc0 = snapshot([], 20);
  arc0.space = { structures: [{ id: 'arena', bounds: [0, 0, 9, 9], terrainHoles: [], walls: [], surfaces: [] }] };
  arc0.combat.projectiles = [
    { id: 'arc1', team: 'hero', x: 0, y: 0, z: 1, vx: 6, vy: 0, vz: 6, gravity: 10, until: 21 },
  ];
  arcScene.__vfxEngine.syncSnapshot(arcScene, arc0, { trace: mockTrace });
  const initialCalls = traceCalls;
  assert.ok(initialCalls >= 10, `首次完整预测应分段校验，实测 ${initialCalls}`);

  traceCalls = 0;
  const dt = 0.033;
  const arc1 = snapshot([], 20 + dt);
  arc1.space = arc0.space;
  arc1.combat.projectiles = [
    { id: 'arc1', team: 'hero', x: 6 * dt, y: 0, z: 1 + 6 * dt - 5 * dt * dt, vx: 6, vy: 0, vz: 6 - 10 * dt, gravity: 10, until: 21 },
  ];
  arcScene.__vfxEngine.syncSnapshot(arcScene, arc1, { trace: mockTrace });
  assert.ok(traceCalls <= 3, `应只增量验证末尾新区间，实测 ${traceCalls}`);

  // 障碍命中弹直接沿用剩余缩短后的命中区间，不再重复 trace
  fakeHit = { t: 0.5 };
  const hit0 = snapshot([], 25);
  hit0.space = arc0.space;
  hit0.combat.projectiles = [{ id: 'arc-hit', team: 'hero', x: 1, y: 0, z: 1, vx: 6, vy: 0, vz: 0, gravity: 0, until: 26 }];
  arcScene.__vfxEngine.syncSnapshot(arcScene, hit0, { trace: mockTrace });
  traceCalls = 0;
  fakeHit = null;
  const hit1 = snapshot([], 25 + dt);
  hit1.space = arc0.space;
  hit1.combat.projectiles = [{ id: 'arc-hit', team: 'hero', x: 1 + 6 * dt, y: 0, z: 1, vx: 6, vy: 0, vz: 0, gravity: 0, until: 26 }];
  arcScene.__vfxEngine.syncSnapshot(arcScene, hit1, { trace: mockTrace });
  assert.equal(traceCalls, 0, '已命中前方障碍的弹体应直接沿用缩短后的剩余命中区间');

  // 4. 敌怪普通追击恢复按移动朝向，仅蓄力/冲锋用 attackX/Y
  const visScene = motionScene();
  t.after(() => visScene.__vfxEngine.dispose());
  const enemyAt = (time, x, extra = {}) => ({
    ...snapshot([], time),
    entities: [{ id: 'e1', kind: 'rusher', hp: 20, maxHp: 20, x, y: 0, z: 0, attackX: 0, attackY: -1, ...extra }],
  });
  visScene.render(0, null);
  visScene.update(enemyAt(10, 0));
  visScene.update(enemyAt(10.1, 1, { vx: 3, vy: 0, windup: 0, rush: 0 }));
  for (let ms = 16; ms <= 500; ms += 16) visScene.render(ms, null);
  assert.ok(Math.abs(visScene.dynamic.get('e1').g.rotation.y - Math.atan2(3, 0)) < 0.01);
  visScene.update(enemyAt(10.4, 1.3, { vx: 3, vy: 0, windup: 10.9 }));
  for (let ms = 516; ms <= 1000; ms += 16) visScene.render(ms, null);
  assert.ok(Math.abs(visScene.dynamic.get('e1').g.rotation.y - Math.atan2(0, -1)) < 0.01);
});

