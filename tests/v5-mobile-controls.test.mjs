import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Element } from './helpers/dom-element.mjs';
import { unlockedSlots } from '../src/economy.mjs';
import { createInput } from '../public/input.mjs';
import { detectTouchCapability, computeJoystickAxes, computeWheelAimTarget, isInsideCancelZone,
  findSmartTarget, mountMobileControls } from '../public/mobile-controls.mjs';

const origin = { x: 10, y: 20, z: 2, aimX: 0, aimY: -2, surfaceId: 'deck' };
const zero = { x: 0, y: 0, sprint: false };
const entity = (id, kind, dx, hp = 5, dz = 0) => ({ id, kind, x: 10 + dx, y: 20, z: 2 + dz, hp });

test('touch detection supports force flag, coarse pointer and hybrid devices', () => {
  assert.equal(detectTouchCapability({}), false);
  assert.equal(detectTouchCapability({ location: { search: '?touch=0' } }), false);
  assert.equal(detectTouchCapability({ location: { search: '?other=1&touch=1' } }), true);
  assert.equal(detectTouchCapability({ matchMedia: q => ({ matches: q === '(pointer: coarse)' }) }), true);
  assert.equal(detectTouchCapability({ navigator: { maxTouchPoints: 1 } }), true);
  assert.equal(detectTouchCapability({
    navigator: { maxTouchPoints: 10, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    matchMedia: q => ({ matches: q === '(pointer: fine)' }),
  }), false);
});

test('joystick deadzone, analog travel, sprint edge and diagonal clamp', () => {
  assert.equal(computeJoystickAxes(54 * .12, 0).x, 0);
  assert.deepEqual(computeJoystickAxes(0, -27), { x: 0, y: -.5, magnitude: .5, sprint: false, clampedX: 0, clampedY: -27 });
  assert.equal(computeJoystickAxes(54 * .85, 0).sprint, true);
  const axes = computeJoystickAxes(-120, 160);
  assert.equal(Math.hypot(axes.x, axes.y), 1);
  assert.ok(Math.abs(Math.hypot(axes.clampedX, axes.clampedY) - 54) < 1e-10);
});

test('targeting filters distance, floor, dead enemies and decoys before selecting props or facing', () => {
  const enemies = [entity('decoy','decoy',0), entity('high','guard',1,5,1.26), entity('dead','guard',1,0),
    entity('far','guard',9), entity('edge','guard',8.5,1,-1.25)];
  const props = [entity('rod','lightning-rod',1), entity('broken','crate',.5,0), entity('keg','barrel',6)];
  const state = { combat: { enemies, props } };
  assert.equal(findSmartTarget(state, origin).id, 'edge');
  enemies.push(entity('close','guard',2));
  assert.equal(findSmartTarget(state, origin, {includeMechanisms:true}).id, 'close');
  enemies.length = 0;
  assert.equal(findSmartTarget(state, origin).id, 'keg');
  assert.equal(findSmartTarget(state, origin, {includeMechanisms:true}).id, 'rod');
  assert.deepEqual(findSmartTarget(state, origin, {maxRange:.2}), {x:10,y:16.5,z:2,surfaceId:'deck',worldSpace:true});
  const t2State = { combat: { enemies: [], props: [
    { ...entity('t2-stele', 'trial-stele', 0.6) },
    { ...entity('upper-return-draft', 'wind-turbine', 1.2), active: true, descentLanding: { x: 16, y: 11, z: 0 } },
    { ...entity('done-rod', 'lightning-rod', 1.8), active: true },
    { ...entity('done-turbine', 'wind-turbine', 2.2), active: true },
    { ...entity('wind-turbine', 'wind-turbine', 4.1), active: false },
  ] } };
  assert.equal(findSmartTarget(t2State, origin, { maxRange: 15, includeMechanisms: true }).id, 'wind-turbine');
});

test('wheel scales to 15 m, with a 16 px aim threshold and explicit cancel hit testing', () => {
  assert.equal(computeWheelAimTarget(origin, 15, 0).isAiming, false);
  assert.equal(computeWheelAimTarget(origin, 16, 0).isAiming, true);
  const { target, ratio } = computeWheelAimTarget(origin, -36, 0);
  assert.deepEqual(target, {x:2.5,y:20,z:2,surfaceId:'deck',worldSpace:true}); assert.equal(ratio,.5);
  assert.equal(computeWheelAimTarget(origin, 0, -97).cancelled, false);
  assert.equal(computeWheelAimTarget(origin, 0, -98).cancelled, true);
  assert.equal(computeWheelAimTarget(origin, 720, 0).target.x, 25);
  const cancelRect = {left:20,top:30,right:80,bottom:90};
  assert.ok(isInsideCancelZone(20,90,cancelRect));
  assert.ok(computeWheelAimTarget(origin, 50, 20, {clientX:21,clientY:45,cancelRect}).cancelled);
  assert.equal(computeWheelAimTarget(origin, 0, -150, {clientX:19,clientY:45,cancelRect}).cancelled,false);
});

// Exercise the real projection without loading WebGL or the browser's /shared import map.
test('projection preserves landscape at every zoom and supplies portrait width', () => {
  const source = readFileSync(new URL('../public/scene.mjs', import.meta.url), 'utf8');
  const method = source.slice(source.indexOf('  projection(){'), source.indexOf('  changeZoom('));
  const project = Function(`return ({${method}}).projection`)();
  for (const aspect of [.4,.75,1,1.6,3]) for (const zoom of [.78,1,1.7]) {
    let updated = false;
    const camera = {updateProjectionMatrix(){updated = true;}};
    project.call({aspect,zoom,camera});
    const width = camera.right - camera.left;
    if (aspect >= 1) assert.equal(width, Math.min(58,24/zoom*aspect));
    else assert.ok(width >= 16 / Math.max(1,zoom));
    assert.equal(camera.top,-camera.bottom); assert.equal(camera.top,width/aspect/2); assert.ok(updated);
  }
});

class TouchElement extends Element {
  constructor(tag) {
    super(tag);
    this.events = new EventTarget();
    this.classList.add = (...keys) => keys.forEach(key => this.classList.toggle(key,true));
    this.classList.remove = (...keys) => keys.forEach(key => this.classList.toggle(key,false));
    this.style.setProperty = (key,value) => {this.style[key]=value;};
    this.style.removeProperty = key => {delete this.style[key];};
  }
  addEventListener(...args){ this.events.addEventListener(...args); }
  removeEventListener(...args){ this.events.removeEventListener(...args); }
  emit(name, props={}) {
    const {target=this,...rest}=props;
    const e = Object.assign(new Event(name,{cancelable:true}), { pointerType:'touch',pointerId:1,button:0,clientX:100,clientY:250 }, rest);
    Object.defineProperty(e,'target',{value:target});
    this.events.dispatchEvent(e); return e;
  }
  setPointerCapture(id){ this.capture = id; }
  getBoundingClientRect(){return this.rect ?? {left:0,top:0,width:400,height:800,right:400,bottom:800};}
}

function fixture(t) {
  const doc = new TouchElement('document'), win = new TouchElement('window');
  const html = doc.documentElement = new TouchElement('html'); doc.append(html);
  doc.createElement = tag => new TouchElement(tag);
  doc.createElementNS = (ns,tag) => Object.assign(new TouchElement(tag), {namespaceURI:ns});
  const get = doc.getElementById = id => html.querySelector('#'+id);
  for (const id of ['worldHud','worldCanvas','interaction','activateButton']) html.append(Object.assign(new TouchElement('div'),{id}));
  win.location = {search:'?touch=1'}; win.innerHeight=800;
  win.visualViewport = Object.assign(new TouchElement('viewport'),{height:800,offsetTop:0});
  let time=0, modal=false;
  const timers = new Map(), intervals = new Set();
  win.performance = {now:()=>time};
  win.setTimeout = (fn,delay) => {timers.set(fn,time+delay);return fn;};
  win.clearTimeout = id => timers.delete(id);
  win.setInterval = fn => {intervals.add(fn);return fn;}; win.clearInterval = id => intervals.delete(id);
  const advance = ms => {time+=ms;for(const [fn,at] of timers)if(at<=time){timers.delete(fn);fn();}};
  const state={world:{...origin,cooldowns:{}},time:3,profile:{tier:2},combat:{enemies:[entity('foe','guard',2)],
    props:[],skills:[{slot:'q',name:'雷击',element:'lightning'},{slot:'e',name:'风刃',element:'wind'}]}};
  const calls=[], casts=[];
  const movement={position:{...origin,dashCharges:1,dashRechargeAt:3.9},time:3,combatTime:3,packet:()=>[]};
  for (const [key,value] of Object.entries({window:win,document:doc})) {
    const previous=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{if(previous)Object.defineProperty(globalThis,key,previous);else delete globalThis[key];});
  }
  const canvas=get('worldCanvas');
  const input=createInput({canvas,view:()=>({inWorld:Boolean(state.world),paused:modal,tacticalPaused:state.world?.tacticalPaused}),
    action:(...args)=>calls.push(args),changed:()=>calls.push(['changed']),intent:()=>calls.push(['intent'])});
  const controls=mountMobileControls({doc,win,canvas,input,movement,getState:()=>state,unlockedSlots,
    castSlot:(...args)=>casts.push(args),beginCharge:(...args)=>calls.push(['charge',...args]),
    cancelCharge:key=>calls.push(['cancel-charge',key]),isModalOpen:()=>modal});
  t.after(()=>controls.dispose());
  return {state,doc,win,get,controls,input,canvas,calls,casts,movement,advance,intervals,timers,setModal:value=>{modal=value;}};
}

test('virtual input shares keyboard sprint, sanitizes axes and preserves desktop picking and mouse attack', t => {
  const {doc,canvas,win,input,calls,movement,state,setModal}=fixture(t);
  doc.emit('keydown',{code:'KeyA'}); doc.emit('keydown',{code:'ShiftLeft'});
  assert.deepEqual(input.axes(),{x:-1,y:0,sprint:true});
  input.setVirtualAxes({x:3,y:4}); assert.deepEqual(input.axes(),{x:.6,y:.8,sprint:true});
  input.setVirtualAxes({x:Infinity,y:NaN}); assert.equal(input.axes().x,-1);
  const target=findSmartTarget(state,origin); input.setVirtualTarget(target);
  input.triggerAction('attack-start'); assert.deepEqual(calls.at(-1),['attack',target]);
  const scene={ground:()=>({x:1,y:1}),meleeAim:()=>({x:2,y:3})};
  const packet=()=>input.packet(origin,scene,movement);
  assert.equal(packet().targetId,'foe'); assert.ok(packet().attackHold);
  input.triggerAction('dash'); movement.position.dashUntil=4;assert.equal(packet().attack,false);
  movement.time=4;assert.ok(packet().attackHold);
  win.emit('pointerup',{pointerId:9});assert.ok(input.attack);
  input.clear();assert.deepEqual(input.axes(),zero);assert.equal(input.getVirtualTarget(),null);
  setModal(true); const before=calls.length;input.triggerAction('attack-start');input.triggerAction('dash');assert.equal(calls.length,before);
  setModal(false); canvas.emit('pointerdown');assert.equal(input.attack,false);
  canvas.emit('pointerdown',{pointerType:'mouse'});assert.equal(input.attack,true);assert.equal(packet().targetX,2);
  win.emit('pointerup',{pointerType:'mouse'});assert.equal(packet().targetX,1);assert.equal(input.attack,false);
});

test('independent joystick, attack and dash fingers retain ownership and refresh the held target', t => {
  const {get,input,win,controls,calls,state}=fixture(t), zone=get('mobileJoystickZone'), attack=get('mobileAttackBtn');
  zone.emit('pointerdown'); zone.emit('pointermove',{clientX:160,pointerId:9});assert.deepEqual(input.axes(),zero);
  zone.emit('pointermove',{clientX:160});assert.deepEqual(input.axes(),{x:1,y:0,sprint:true});
  assert.ok(get('mobileJoystickBase').classList.contains('is-sprinting'));
  attack.emit('pointerdown',{pointerId:2});get('mobileDashBtn').emit('pointerdown',{pointerId:3});
  assert.deepEqual(calls.at(-1),['dash',{x:1,y:0,sprint:true}]);
  zone.emit('pointercancel');win.emit('pointerup');assert.deepEqual(input.axes(),zero);
  state.combat.enemies=[entity('new','guard',4)];controls.sync();assert.equal(input.getVirtualTarget().id,'new');
  attack.emit('pointerup',{pointerId:3});assert.equal(controls.getDebugState().attackId,2);
  attack.emit('pointerup',{pointerId:2});assert.equal(controls.getDebugState().attackId,null);assert.equal(input.getVirtualTarget(),null);
});

test('wheel taps, directed overcharge, cancel rectangle and lost capture produce at most one cast', t => {
  const {get,casts,calls,advance}=fixture(t), wheel=get('mobileSkillWheel'), button=wheel.firstChild;
  const down=()=>wheel.emit('pointerdown',{target:button});
  get('mobileSkillCancelZone').rect={left:300,right:372,top:10,bottom:82};
  down();advance(549);wheel.emit('pointerup');assert.equal(casts[0][1],false);assert.equal(casts[0][2].id,'foe');
  down();advance(550);assert.ok(button.classList.contains('is-overcharged-ready'));
  const vector=get('mobileAimVector');
  wheel.emit('pointermove',{clientX:136});assert.equal(vector.hidden,false);
  assert.equal(vector.classList.contains('is-cancelling'),false);
  wheel.emit('pointerup',{clientX:136}); assert.deepEqual(casts[1],['q',true,{x:17.5,y:20,z:2,surfaceId:'deck',worldSpace:true}]);
  down();wheel.emit('pointermove',{clientX:340,clientY:48});assert.equal(vector.classList.contains('is-cancelling'),true);
  wheel.emit('pointermove',{clientX:136});assert.equal(vector.classList.contains('is-cancelling'),false);
  wheel.emit('pointerup',{clientX:340,clientY:48});wheel.emit('lostpointercapture');
  assert.equal(vector.hidden,true);assert.equal(vector.classList.contains('is-cancelling'),false);
  down();wheel.emit('pointercancel');wheel.emit('pointerup');
  assert.equal(casts.length,2);assert.equal(calls.filter(([name])=>name==='cancel-charge').length,4);
  assert.equal(wheel.emit('contextmenu').defaultPrevented,true);
});

test('sync updates unlocked slots, equipment, cooldown, dash recharge, interaction and modal cancellation', t => {
  const {get,controls,state,setModal,input,casts}=fixture(t), wheel=get('mobileSkillWheel');
  assert.equal(wheel.children.length,2);state.profile.upgrades={extraSlots:4};state.world.cooldowns.q=3.6;
  get('activateButton').textContent='F 激活终端'; let activations=0;get('activateButton').click=()=>activations++;
  controls.sync();assert.equal(wheel.children.length,6);assert.ok(wheel.firstChild.disabled);
  assert.equal(wheel.firstChild.children[2].textContent,'0.6');assert.equal(wheel.firstChild.dataset.element,'lightning');
  assert.ok(wheel.children[2].disabled);assert.equal(get('mobileDashBtn').children[1].textContent,'1');
  assert.ok(Math.abs(+get('mobileDashBtn').firstChild.firstChild.style.strokeDashoffset-50)<1e-8);
  const interact=get('mobileInteractBtn');assert.equal(interact.textContent,'F 激活终端');interact.emit('click');assert.equal(activations,1);
  get('interaction').hidden=true;controls.sync();assert.ok(interact.hidden);
  wheel.emit('pointerdown',{target:wheel.children[1]});get('mobileAttackBtn').emit('pointerdown',{pointerId:2});
  setModal(true);controls.sync();wheel.emit('pointerup');assert.ok(get('mobileControlsRoot').hidden);assert.equal(input.attack,false);assert.equal(casts.length,0);
  state.world=null;setModal(false);controls.sync();assert.equal(controls.getDebugState().visible,false);
});

test('pinch only counts canvas fingers, resets on cancel, and keyboard and timer state restore on teardown', t => {
  const {win,doc,canvas,controls,calls,intervals,get}=fixture(t);
  canvas.emit('pointerdown',{pointerType:'pen'});assert.equal(controls.getDebugState().pinchPointers,0);
  canvas.emit('pointerdown');canvas.emit('pointerdown',{clientX:150,pointerId:2});
  canvas.emit('pointermove',{clientX:200,pointerId:2});assert.equal(calls.at(-1)[0],'zoom');assert.ok(calls.at(-1)[1]<0);
  canvas.emit('pointercancel',{pointerId:2});assert.equal(controls.getDebugState().pinchPointers,1);
  let scrolled=0; doc.activeElement={tagName:'TEXTAREA',closest:()=>true,scrollIntoView:()=>scrolled++};
  win.visualViewport.height=500;win.visualViewport.emit('resize');assert.equal(scrolled,1);
  assert.equal(doc.documentElement.style['--aw-kb-offset'],'300px');assert.equal(doc.documentElement.style['--aw-vvh'],'500px');
  win.visualViewport.height=800;win.visualViewport.emit('scroll');assert.equal(doc.documentElement.style['--aw-kb-offset'],'0px');
  controls.setTouchMode(false);assert.equal(intervals.size,0);controls.setTouchMode(true);assert.equal(intervals.size,1);
  controls.dispose();assert.equal(intervals.size,0);assert.equal(get('mobileControlsRoot'),null);assert.equal(doc.documentElement.style['--aw-vvh'],undefined);
});
