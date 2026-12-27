import { prepareTeaching, unlockWorlds } from './fixtures/progression.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { startTestServer, stopTestChild } from './verify-process.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorld, equip, cast, stepWorld, swordAttack, action, copy, observation, combatStatus, resolveSkillElement, ELEMENTS } from '../world.mjs';
import { ALL_SLOTS, WEAPONS, unlockedSlots, ECONOMY, SPELL_COMPASS } from '../src/economy.mjs';
import { Research } from '../src/research.mjs';
import { MISSIONS, hubEntries } from '../src/missions.mjs';
import { outpostBlueprint, placeStructure, validateStructure } from '../src/structures.mjs';
import { WorldStore } from '../src/store.mjs';
import { StreamingWorld, layeredRuntime } from '../src/world.mjs';
import { structuresFor, terrainAt, seedNumber } from '../src/generator.mjs';
import { visionState, isEntityRevealed, inside } from '../src/space.mjs';
import { runCodingAgent } from '../coding-agent.mjs';

function sceneSource(){return readFileSync(new URL('../public/layer-scene.mjs',import.meta.url),'utf8').replace(/from '(\.\/layer-(?:building|effects|visibility|picking)\.mjs)'/g,(_,file)=>'from '+JSON.stringify(new URL('../public/'+file.slice(2),import.meta.url).href));}
const folder=mkdtempSync(join(tmpdir(),'ashwood-phase2b-'));
const stores=new Set();

test.after(()=>{for(const store of stores)if(store.db.isOpen)store.close();rmSync(folder,{recursive:true,force:true});});

/** 构造没有墙体和干扰物的确定性战斗场。 */
function arena(){
  const w=makeWorld(42);w.paused=false;w.grid.walls=[];w.enemies=[];w.props=[];w.items=[];w.camp={x:2,y:2};
  Object.assign(w.player,{x:10,y:10,z:0,tier:2,mana:120,maxMana:120,upgrades:{swordWave:2}});return w;
}
/** 默认静止的高生命敌人，便于分别测量移动和元素结算。 */
function dummy(id,x=12,y=10,extra={}){return {id,kind:'rusher',name:'试验守卫',x,y,z:0,hp:500,maxHp:500,homeX:x,homeY:y,cooldown:999,windup:0,rush:0,stunUntil:999,...extra};}
/** 生成只在施放时执行给定原语的合法法术。 */
function spell(ops=[],extra={}){return {name:'二阶试验术式',description:'测量实际战斗行为',manaCost:60,cooldown:3,duration:4,spaceVersion:2,source:`function step(v,e,m){return {ops:e.type==='cast'?${JSON.stringify(ops)}:[],memory:m}}`,...extra};}
/** 按真实步长推进指定秒数。 */
function advance(w,seconds){for(let i=0;i<Math.round(seconds/.05);i++)stepWorld(w,{},.05);}
/** 创建隔离数据库，并跟踪连接以便测试结束后释放。 */
function openStore(file){const store=new WorldStore(file);stores.add(store);return store;}
/** 模拟工具回合，避免外部模型请求。 */
function calls(...items){return {message:{role:'assistant',content:null,tool_calls:items.map(([name,args],i)=>({id:`call-${i}`,type:'function',function:{name,arguments:JSON.stringify(args)}}))}};}

test('玩家工坊移除透视镜，后台 inspector 与日志代码保留；六槽和长按入口存在',()=>{
  const ui=readFileSync(new URL('../public/workshop-ui.mjs',import.meta.url),'utf8');
  for(const text of ['AI 研发透视镜','inspector-toggle','inspector-panel','expandedInspectors','renderInspector'])assert.equal(ui.includes(text),false);
  for(const file of ['src/inspector.mjs','coding-agent.mjs','src/world.mjs','src/research.mjs'])assert.match(readFileSync(new URL('../'+file,import.meta.url),'utf8'),/inspector/i);
  const agent=readFileSync(new URL('../coding-agent.mjs',import.meta.url),'utf8');
  for(const file of ['agent-trace.json','response.json','verification.json'])assert.ok(agent.includes(file));
  assert.match(ui,/ALL_SLOTS\.map/);
  const app=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
  const input=readFileSync(new URL('../public/input.mjs',import.meta.url),'utf8');
  for(const key of ['KeyQ','KeyE','Digit1','Digit2','Digit3','Digit4'])assert.ok(input.includes(key));
  assert.match(app,/星图共鸣充能中/);assert.match(app,/>=550/);
});

test('工坊真实渲染六槽，数字槽升级后可装配，任务卡与魔法库状态同步',async()=>{
  /** 最小文档节点替身，仅执行界面逻辑，不启动浏览器。 */
  class Node {
    /** 保存节点状态和子节点，供渲染断言检查。 */
    constructor(){this.children=[];this.dataset={};this.value='';this.className='';this.classList={add(){},remove(){}};}
    /** 追加界面创建的节点。 */
    append(...children){this.children.push(...children);}
    /** 替换当前全部子节点。 */
    replaceChildren(...children){this.children=children;}
    /** 模拟选项列表的添加操作。 */
    add(child){this.append(child);}
    /** 属性和动画监听不影响本测试的装配行为。 */
    setAttribute(){}
    /** 接受渲染层的动画结束监听。 */
    addEventListener(){}
  }
  const oldDocument=globalThis.document,oldOption=globalThis.Option,nodes=new Map();
  globalThis.document={createElement:()=>new Node(),getElementById:id=>{if(!nodes.has(id))nodes.set(id,new Node());return nodes.get(id);}};
  globalThis.Option=Node;
  try{
    const source=readFileSync(new URL('../public/workshop-ui.mjs',import.meta.url),'utf8').replace("'/shared/economy.mjs'",JSON.stringify(new URL('../src/economy.mjs',import.meta.url).href));
    const {createWorkshopUI}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
    const actions=[],ui=createWorkshopUI({onUnequip:(skill,slot)=>actions.push(['unequip',slot]),onEquip:(skill,slot)=>actions.push([skill.id,slot]),onDelete:skill=>actions.push(['delete',skill.id]),onJob:(action,job,slot)=>actions.push([action,slot])});
    const state={profile:{tier:2,equipped:{},upgrades:{}},library:[{id:'test',...spell()}],research:{jobs:[{id:'job',status:'ready',candidate:{id:'test',...spell()}}]}};
    ui.renderLibrary(state);ui.renderJobs(state);
    assert.deepEqual(nodes.get('workshopSlotBar').children.map(n=>n.dataset.slot),ALL_SLOTS);
    let buttons=nodes.get('magicList').children[0].children.find(n=>n.className==='magic-actions').children;
    assert.deepEqual(buttons.map(b=>b.disabled),[false,false,true,true,true,true,true]);assert.equal(buttons[6].title,'至少保留一项基础魔法');
    state.profile.upgrades.extraSlots=4;state.profile.equipped['4']='test';ui.renderLibrary(state);ui.renderJobs(state);
    buttons=nodes.get('magicList').children[0].children.find(n=>n.className==='magic-actions').children;
    assert.equal(buttons.length,7);assert.ok(buttons.slice(0,6).every(b=>!b.disabled));assert.equal(buttons[5].textContent,'✓ 4');assert.match(buttons[5].title,/再次点击从 4 槽卸下/);
    buttons[2].onclick();assert.deepEqual(actions[0],['test','1']);
    const jobButtons=nodes.get('researchJobs').children[0].children.find(n=>n.className==='job-ops').children;
    assert.equal(jobButtons.length,7);jobButtons[4].onclick();assert.deepEqual(actions[1],['research-adopt','3']);
    buttons[5].onclick();jobButtons[5].onclick();assert.deepEqual(actions.slice(2),[['unequip','4'],['unequip','4']]);
    state.library.push({id:'other',...spell()});ui.renderLibrary(state);
    const remove=nodes.get('magicList').children[0].children.find(n=>n.className==='magic-actions').children[6];
    assert.equal(remove.disabled,false);assert.equal(remove.dataset.deleteSkill,'other');remove.onclick();assert.deepEqual(actions.at(-1),['delete','other']);
    nodes.get('researchBase').value='other';state.library.pop();delete state.profile.equipped['4'];ui.renderLibrary(state);assert.equal(nodes.get('researchBase').value,'');
    state.library=[];ui.renderLibrary(state);assert.equal(nodes.get('magicList').children[0].className,'library-empty');assert.match(nodes.get('magicList').children[0].textContent,/断墙哨卡.*造法工坊.*选标签拼魔法/);
  }finally{globalThis.document=oldDocument;globalThis.Option=oldOption;}
});

test('移动领域实际推进并持续牵引、打断；省略扩展参数时功率保持原值',()=>{
  const w=arena();w.enemies=[dummy('caught',12,11.5,{windup:9,rush:9})];
  equip(w,spell([{type:'field',x:12,y:10,radius:2,damage:2,duration:2,vx:1,vy:0,pull:2,element:'wind'}]));
  cast(w,'q',{x:1,y:0});assert.equal(w.active[0].power,120-2*2*2*1.5);
  advance(w,.5);assert.ok(Math.abs(w.fields[0].x-12.5)<1e-6);assert.ok(w.enemies[0].y<11);
  assert.equal(w.enemies[0].windup,0);assert.equal(w.enemies[0].rush,0);assert.ok(w.enemies[0].hp<500);
  const stationary=arena();equip(stationary,spell([{type:'field',x:12,y:10,radius:2,damage:2,duration:2}]));cast(stationary,'q');
  assert.equal(stationary.active[0].power,112);advance(stationary,.5);assert.equal(stationary.fields[0].x,12);
  const layered=layeredRuntime();layered.enemies=[dummy('local',17,16,{surfaceId:'outpost:hall'}),dummy('below',17,16,{z:-4,surfaceId:'outpost:basement'})];layered.props=[];
  Object.assign(layered.player,{x:16,y:16,z:0,surfaceId:'outpost:hall'});
  equip(layered,spell([{type:'field',x:16,y:16,radius:6,damage:1,duration:1,pull:2}]));cast(layered,'q');advance(layered,.5);
  assert.ok(layered.enemies[0].x<17);assert.equal(layered.enemies[1].x,17);assert.equal(layered.enemies[1].hp,500);
});

test('领域参数边界原子回滚，墙体阻挡移动；远距轻推在16米内真实生效',()=>{
  for(const extension of [{vx:11},{vx:null},{vy:Infinity},{pull:4.1},{pull:-1}]){
    const w=arena();equip(w,spell([{type:'field',x:12,y:10,radius:1,damage:1,duration:1,...extension}]));const before=copy(w);
    assert.throws(()=>cast(w,'q'));assert.deepEqual(w,before);
  }
  const wall=arena();wall.grid.walls=[[13,10]];equip(wall,spell([{type:'field',x:12,y:10,radius:1,damage:1,duration:2,vx:10}]));cast(wall,'q');advance(wall,.5);assert.ok(wall.fields[0].x<13);
  const pushed=arena();pushed.enemies=[dummy('far',22,10),dummy('outside',27,10)];
  equip(pushed,spell([{type:'push',targetId:'far',dx:1,dy:0,force:.5},{type:'push',targetId:'outside',dx:1,dy:0,force:1}]));cast(pushed,'q');
  assert.ok(Math.abs(pushed.enemies[0].x-22.5)<1e-8);assert.equal(pushed.enemies[1].x,27);assert.ok(Math.abs(pushed.active[0].power-119.6)<1e-8);
});

test('三剑种朝向、距离和贴身保底不同，重剑真实破箱；命中敌人回魔5点',()=>{
  for(const [weapon,cfg] of Object.entries(WEAPONS)){
    const w=arena();w.player.weapon=weapon;w.player.mana=30;
    w.enemies=[dummy('front'),dummy('side',11,11.732),dummy('back',8,10),dummy('touch',9.6,10),dummy('reach',13.5,10)];
    swordAttack(w,{targetX:12,targetY:10});
    assert.equal(500-w.enemies[0].hp,cfg.damage);assert.equal(w.enemies[2].hp,500);assert.ok(w.enemies[3].hp<500);
    assert.equal(w.enemies[1].hp<500,weapon==='greatsword');assert.equal(w.enemies[4].hp<500,weapon==='rapier');
    const hits=w.enemies.filter(e=>e.hp<500).length;assert.equal(w.player.mana,30+5*hits);assert.equal(w.player.focusStacks,Math.min(3,hits));
    const fx=w.effects.find(e=>e.kind==='slash');assert.equal(fx.arc,cfg.arcDeg);assert.equal(fx.angle,0);assert.equal(fx.radius,cfg.range);
    const before=w.enemies[0].hp;swordAttack(w,{targetX:12,targetY:10});assert.equal(w.enemies[0].hp,before);
  }
  const w=arena();w.player.weapon='greatsword';w.props=[{id:'box',kind:'crate',x:12,y:10,hp:18,maxHp:18}];swordAttack(w,{targetX:12,targetY:10});assert.equal(w.props[0].hp,0);
});

test('三段连招突进、把控过载和附魔真实生效，失败施法不吞把控',()=>{
  const w=arena();w.enemies=[dummy('target')];w.player.mana=30;
  for(let i=1;i<=3;i++){w.enemies[0].x=12;w.time=(i-1)*.4;const hp=w.enemies[0].hp;swordAttack(w,{targetX:12,targetY:10});assert.equal(w.player.comboStep,i);assert.ok(Math.abs(hp-w.enemies[0].hp-WEAPONS.balanced.damage*(i===3?1.4:1))<1e-8);}
  assert.equal(w.player.x,10.5);assert.equal(w.player.mana,45);assert.equal(w.player.focusStacks,3);
  w.player.mana=120;
  equip(w,spell([{type:'burst',x:12,y:10,radius:1,damage:10},{type:'field',x:12,y:10,radius:1,damage:2,duration:1}]));
  const hp=w.enemies[0].hp;cast(w,'q');assert.equal(w.player.focusStacks,0);assert.equal(w.active[0].overcharged,true);
  assert.ok(Math.abs(w.active[0].power-(162-16-3))<1e-8);assert.ok(Math.abs(hp-w.enemies[0].hp-13.5)<1e-8);
  assert.equal(w.fields[0].radius,1.25);assert.equal(w.fields[0].dps,2.7);assert.ok(w.effects.some(e=>e.kind==='overcharge'));
  assert.equal(w.player.enchant.until,w.time+4);
  w.time+=.4;w.player.cooldowns.melee=0;w.enemies[0].x=12;w.player.enchant={element:'ice',until:w.time+4};const enchanted=w.enemies[0].hp;
  swordAttack(w,{targetX:12,targetY:10});assert.equal(enchanted-w.enemies[0].hp,WEAPONS.balanced.damage+4);assert.equal(w.enemies[0].chillUntil,w.time+2.5);
  const failed=arena();Object.assign(failed.player,{focusStacks:3,focusUntil:10});equip(failed,spell([{type:'field',x:12,y:10,radius:1,damage:2,duration:1,pull:5}]));const before=copy(failed);assert.throws(()=>cast(failed,'q'));assert.deepEqual(failed,before);
  const held=arena();equip(held,spell());cast(held,'q',{x:1,y:0},{overcharged:true});assert.equal(held.active[0].power,162);
  const expired=arena();Object.assign(expired.player,{focusStacks:3,focusUntil:.1});advance(expired,.2);assert.equal(expired.player.focusStacks,0);
});

test('左键和动作入口统一挥剑，跨楼层剑气仍可射中露台下的木箱',()=>{
  const melee=arena();melee.enemies=[dummy('near')];stepWorld(melee,{attack:true,targetX:12,targetY:10,targetZ:0});assert.equal(melee.player.comboStep,1);assert.ok(melee.enemies[0].hp<500);
  const actionWorld=arena();actionWorld.enemies=[dummy('near')];action(actionWorld,{type:'melee',targetX:12,targetY:10});assert.equal(actionWorld.enemies[0].hp,500-WEAPONS.balanced.damage);
  const w=layeredRuntime();w.enemies=[];w.props=[{id:'yard',kind:'crate',x:19,y:33,z:0,surfaceId:'terrain',hp:18,maxHp:18}];
  Object.assign(w.player,{x:19,y:25.4,z:4,surfaceId:'outpost:terrace',upgrades:{swordWave:1}});
  for(let i=0;i<3;i++){w.player.cooldowns.melee=0;swordAttack(w,{x:0,y:1,targetX:19,targetY:33,targetZ:0,targetId:'yard',surfaceId:'terrain'});}
  assert.ok(w.effects.some(e=>e.kind==='slash'));
  for(let i=0;i<30;i++)stepWorld(w,{});
  assert.ok(w.props[0].hp<18);assert.equal(w.stats.shots,0);
});

test('七系命中：火焰基础数值、风打断、雷单次溅射、冰缓冻结、根缠、折跃与暗蚀',()=>{
  assert.deepEqual(ELEMENTS,['fire','wind','lightning','ice','plant','space','shadow']);
  for(const element of ELEMENTS){
    const w=arena();w.enemies=[dummy('main',12.5,10,{windup:9,rush:9}),dummy('chain',14.5,10),dummy('stacked',12.5,10,{z:4})];
    equip(w,spell([{type:'burst',x:12,y:10,radius:1,damage:10,element}]));cast(w,'q');
    assert.equal(w.enemies[0].hp,490);assert.equal(w.enemies[2].hp,500);
    if(element==='fire')assert.equal(w.enemies[0].burnUntil,undefined);
    if(element==='wind'){assert.ok(w.enemies[0].x>12.5);assert.equal(w.enemies[0].windup,0);}
    if(element==='lightning'){assert.equal(w.enemies[1].hp,497);assert.equal(w.enemies[0].hp,490);}
    if(element==='ice'){assert.equal(w.enemies[0].chillUntil,2.5);w.player.cooldowns.q=0;w.active=[];cast(w,'q');assert.equal(w.enemies[0].freezeUntil,.9);}
    if(element==='plant'){assert.equal(w.enemies[0].rootUntil,1.5);}
    if(element==='space')assert.ok(Math.abs(w.enemies[0].x-12.15)<1e-8);
    if(element==='shadow'){assert.equal(w.enemies[0].shadowUntil,4);w.player.cooldowns.q=0;w.active=[];cast(w,'q');assert.equal(w.enemies[0].hp,477.5);}
  }
  const fire=arena();fire.enemies=[dummy('main',11,10)];equip(fire,spell([{type:'projectile',tag:'fire',vx:10,vy:0,damage:7,life:1,element:'fire'}]));cast(fire,'q');advance(fire,.1);assert.ok(fire.enemies[0].burnUntil>fire.time);assert.ok(fire.enemies[0].hp<=493);
  const normal=arena(),chilled=arena(),rooted=arena();
  for(const w of [normal,chilled,rooted])w.enemies=[dummy('moving',16,10,{stunUntil:0})];chilled.enemies[0].chillUntil=2;rooted.enemies[0].rootUntil=2;
  advance(normal,.5);advance(chilled,.5);advance(rooted,.5);
  assert.ok(Math.abs((16-chilled.enemies[0].x)/(16-normal.enemies[0].x)-.62)<1e-6);assert.equal(rooted.enemies[0].x,16);
});

test('七源系可用于五种原语，植物诱饵消耗6功率并吸引敌方、到期消失',()=>{
  for(const element of ELEMENTS){
    const w=arena();w.enemies=[dummy('main')];
    equip(w,spell([{type:'projectile',tag:'test',vx:0,vy:0,damage:1,life:1,element},{type:'marker',tag:'test',x:12,y:10,radius:1,duration:1,element},{type:'field',x:12,y:10,radius:1,damage:1,duration:1,element},{type:'status',targetId:'main',key:'test',damage:1,duration:1,element}]));
    cast(w,'q');assert.equal(w.projectiles[0].element,element);assert.equal(w.fields[0].element,element);assert.equal(w.enemies[0].statuses[0].element,element);assert.equal(w.effects.find(e=>e.kind==='marker').element,element);
  }
  const w=arena();w.enemies=[dummy('attacker',16,10,{stunUntil:0,cooldown:0})];
  equip(w,spell([{type:'decoy',x:17,y:10,duration:2,element:'plant'}]));cast(w,'q');assert.equal(w.active[0].power,114);
  advance(w,.05);assert.equal(w.enemies[0].attackX,1);assert.ok(w.enemies[0].windup>w.time);
  advance(w,1.2);assert.ok(w.props[0].hp<24);assert.equal(w.player.hp,100);
  advance(w,1);assert.equal(w.props.some(e=>e.kind==='decoy'),false);assert.equal(w.drops.length,0);
  const locked=arena();locked.player.tier=1;equip(locked,spell([{type:'decoy',x:12,y:10,duration:2}],{manaCost:30}));assert.throws(()=>cast(locked,'q'),/不支持/);
});

test('2.5秒跨槽异系共鸣记录与复合效果生效，同槽、同系和超时不触发',()=>{
  assert.equal(resolveSkillElement({element:'ice',source:"'fire'"}),'ice');assert.equal(resolveSkillElement({source:"element:'plant'"}),'plant');assert.equal(resolveSkillElement({source:''}),'fire');
  for(const [first,second,name] of [['fire','wind','爆燃聚拢爆破'],['lightning','ice','超导碎冰暴'],['plant','fire','焦木爆燃'],['shadow','lightning','幽冥裁决'],['space','plant','异系共鸣脉冲']]){
    const w=arena();w.enemies=[dummy('main')];
    equip(w,spell([],{element:first,manaCost:20}),'q');equip(w,spell([],{element:second,manaCost:20}),'e');
    cast(w,'q',{targetX:12,targetY:10});w.time=2.5;cast(w,'e',{targetX:12,targetY:10});
    const record=w.events.find(e=>e.type==='resonance');assert.equal(record.name,name);assert.equal(record.x,12);assert.equal(record.y,10);
    assert.ok(w.effects.some(e=>e.kind==='resonance'));assert.ok(w.enemies[0].hp<500);assert.equal(w.player.lastCast.slot,'e');assert.equal(w.player.enchant.element,second);
    assert.equal(w.player.mana,first==='space'?88:80);
    if(name==='超导碎冰暴')assert.ok(w.enemies[0].freezeUntil>w.time);
    if(name==='焦木爆燃')assert.ok(w.enemies[0].burnUntil>w.time);
    if(name==='幽冥裁决')assert.ok(w.enemies[0].shadowUntil>w.time);
  }
  for(const [sameSlot,sameElement,late] of [[true,false,false],[false,true,false],[false,false,true]]){
    const w=arena();equip(w,spell([],{element:'fire',manaCost:20}),'q');equip(w,spell([],{element:sameElement?'fire':'wind',manaCost:20}),'e');cast(w,'q');
    w.time=late?2.51:1;w.active=[];w.player.cooldowns.q=0;cast(w,sameSlot?'q':'e');assert.equal(w.events.some(e=>e.type==='resonance'),false);
  }
});

test('整备四级扩展开放六槽，装配/施法/剑种跨世界和数据库重启保留',()=>{
  assert.deepEqual(unlockedSlots({tier:0}),[]);assert.deepEqual(unlockedSlots({tier:1}),['q']);assert.deepEqual(unlockedSlots({tier:2}),['q','e']);
  const file=join(folder,'slots.sqlite');let store=openStore(file),game=new StreamingWorld(store,{startTier:3});
  game.profile.grant({salvage:200},'test','扩展槽补贴');assert.throws(()=>game.equip(game.library[0].id,'1'),/未解锁/);
  assert.deepEqual(ECONOMY.upgrades.extraSlots.costs,[15,25,40,60]);
  const skill=game.recordSkill({...spell([{type:'burst',x:12,y:10,radius:1,damage:2}],{manaCost:8,duration:.1}),id:'six-slots'});
  for(let level=1;level<=4;level++){game.upgrade('extraSlots');assert.deepEqual(unlockedSlots(game.profile.state),ALL_SLOTS.slice(0,2+level));}
  for(const slot of ALL_SLOTS)game.equip(skill.id,slot);
  game.setWeapon('rapier');assert.throws(()=>game.setWeapon('unknown'),/剑种/);unlockWorlds(game);game.create('A','六槽世界','slots');
  assert.equal(game.runtime.player.weapon,'rapier');assert.equal(game.runtime.skills.length,6);
  game.runtime.enemies=[];game.runtime.props=[];Object.assign(game.runtime.player,{x:12,y:10,z:0,surfaceId:'outpost:hall'});
  for(const slot of ALL_SLOTS){game.runtime.active=[];game.runtime.player.mana=120;game.cast(slot,{x:12,y:10,z:0});}
  assert.equal(game.runtime.stats.abilityCasts,6);game.setWeapon('greatsword');game.save();store.close();
  store=openStore(file);game=new StreamingWorld(store);assert.equal(game.profile.state.weapon,'greatsword');assert.equal(game.runtime.player.weapon,'greatsword');assert.equal(game.runtime.skills.length,6);assert.deepEqual(game.snapshot().profile.unlockedSlots,ALL_SLOTS);
});

test('三阶蓝图结构、守卫、物件与主题不同，设备锚点固定；T1→T2→T3可通关',()=>{
  const [t1,t2,t3,normal]=['trial-T1','trial-T2','trial-T3','raid-random'].map(s=>structuresFor(s)[0]);
  assert.deepEqual([t1.theme,t2.theme,t3.theme,normal.theme],['T1','T2','T3','outpost']);
  assert.equal(t1.surfaces.some(s=>s.layer==='basement'),false);assert.ok(t1.walls.some(w=>w.kind==='ruin'));assert.ok(t1.anchors.filter(a=>a.kind==='barrel').length>=2);
  assert.equal(t2.walls.some(w=>w.id==='outpost:terrace-east'),false);assert.ok(t2.walls.some(w=>w.id==='outpost:cellar-divider'));assert.ok(t2.anchors.some(a=>a.id==='outpost:cellar-sentry'));assert.equal(t2.surfaces.some(s=>s.id==='outpost:tunnel'),false);
  assert.ok(t3.walls.some(w=>w.kind==='pillar'));assert.ok(t3.anchors.some(a=>a.elite&&a.hp===125));assert.ok(t3.surfaces.some(s=>s.id==='outpost:tunnel'));
  for(const structure of [t1,t2,t3,normal])for(const [node,point,surface] of [['ground',[12,5,0],'hall'],['upper',[24,23,4],'terrace'],...(structure===t1?[]:[['basement',[12,5,-4],'basement']])]){
    const anchor=structure.anchors.find(a=>a.id==='outpost:device-'+node);assert.deepEqual([anchor.x,anchor.y,anchor.z],point);assert.equal(anchor.surfaceId,'outpost:'+surface);
  }
  const game=new StreamingWorld(openStore(join(folder,'ladder.sqlite')));
  for(const [i,id] of ['T1','T2','T3'].entries()){
    game.startMission(id);assert.equal(game.runtime.space.structures[0].theme,id);prepareTeaching(game);
    for(const node of game.runtime.mission.nodes){const anchor=game.runtime.props.find(e=>e.id==='outpost:device-'+node);Object.assign(game.runtime.player,{x:anchor.x,y:anchor.y+1.5,z:anchor.z,surfaceId:anchor.surfaceId});game.activate();}
    assert.equal(game.runtime.mission.completed,true);assert.equal(game.profile.state.tier,i+1);assert.equal(game.runtime.player.tier,i+1);game.camp();
  }
});

test('新建骨架可首轮读取，write_module→submit_module两轮交付且不额外占用trial编号',async()=>{
  let turns=0,workspace;
  const candidate=spell([{type:'burst',x:15,y:12,radius:1,damage:2}],{manaCost:16,duration:1,requirements:['在目标范围造成伤害']});
  const result=await runCodingAgent({request:'在目标范围造成伤害',tier:2,outputRoot:join(folder,'fast-agent'),maxTurns:2,
    turn:async({messages,folder:working})=>{
      workspace=working;
      if(turns++===0){assert.match(readFileSync(join(working,'module.js'),'utf8'),/function step/);return calls(['read_runtime',{file:'module.js'}],['write_module',candidate]);}
      const write=JSON.parse(messages.at(-1).content);assert.equal(write.automaticSuite.reportId,'trial-1');assert.equal(write.behaviorCheck.passed,true);return calls(['submit_module',{summary:'多目标范围命中和持续期均已验证'}]);
    }});
  assert.equal(turns,2);assert.ok(result.candidate.inspector.passedTrials.some(t=>t.kind==='builtin'&&t.passed));
  const state=JSON.parse(readFileSync(join(workspace,'agent-state.json'),'utf8'));assert.equal(state.reports.length,1);assert.equal(state.reports[0].report.behaviorCheck.passed,true);assert.equal(readdirSync(join(workspace,'reports')).length,1);
});

test('内置行为不通过或自选意图失败时仍阻止直接提交，避免空效果绕过验收',async()=>{
  for(const custom of [false,true]){
    const candidate=spell(custom?[{type:'burst',x:15,y:12,radius:1,damage:2}]:[],{manaCost:16,duration:1,requirements:['测试真实效果']});
    let round=0;
    await assert.rejects(runCodingAgent({request:'测试真实效果',tier:2,outputRoot:join(folder,custom?'custom-failure':'empty-failure'),maxTurns:2,
      turn:async()=>round++===0?calls(['write_module',candidate],...(custom?[['run_trial',{scenario:{checks:[{name:'故意失败的伤害断言',metric:'totalDamage',op:'gte',value:9999}]}}]]:[])):calls(['submit_module',{summary:'未验证的提交应被拒绝'}])}),/上限/);
  }
});

test('阶段2B和2C新增和修改模块均通过语法检查',()=>{
  for(const file of ['world.mjs','coding-agent.mjs','src/economy.mjs','src/profile.mjs','src/world.mjs','src/space.mjs','src/structures.mjs','src/generator.mjs','server.mjs','public/app.mjs','public/workshop-ui.mjs','public/layer-scene.mjs','tests/phase2b.test.mjs','tests/verify-process.mjs']){
    const check=spawnSync(process.execPath,['--check',file],{stdio:'inherit',windowsHide:true});assert.equal(check.status,0,file);
  }
});

test('Runtime v4护盾全吸收仍反馈受击，受击时钟与休眠程序同步且无敌帧不更新',()=>{
  const w=arena();equip(w,spell());cast(w,'q');w.player.shield=20;w.player.shieldUntil=20;
  w.projectiles.push({id:'incoming',team:'enemy',x:10,y:10,vx:0,vy:0,radius:.2,damage:7.123,until:2,hitIds:[]});
  advance(w,.05);const view=observation(w,w.active[0]);assert.equal(view.hero.hp,100);assert.ok(Math.abs(view.hero.shield-12.877)<1e-8);assert.deepEqual(view.hero.lastHit,{time:.05,amount:7.12});
  w.active[0].start=10;w.active[0].until=20;w.active[0].timeOffset=10;w.time=10.2;w.player.lastHitAt=10.1;
  assert.deepEqual(observation(w,w.active[0]).hero.lastHit,{time:.1,amount:7.12});
  w.player.invulnerable=12;w.projectiles.push({id:'immune',team:'enemy',x:10,y:10,vx:0,vy:0,radius:.2,damage:9,until:12,hitIds:[]});
  stepWorld(w,{},.05);assert.equal(w.player.lastHitAt,10.1);
  assert.equal(observation(w,{...w.active[0],start:11}).hero.lastHit,null);
});

test('平面撞墙触发真实impact，离开施法范围后可从碰撞点反弹并创建爆发、领域和光束',()=>{
  const w=arena();w.grid.walls=[[14,10]];
  const source=`function step(v,e,m){if(e.type==='cast')return {ops:[{type:'projectile',tag:'out',vx:10,vy:0,damage:1,life:2}],memory:m};
    if(e.type==='impact'&&!m.done){m.done=true;var h=e.hits[0];m.kind=h.kind;return {ops:[
      {type:'projectile',tag:'back',x:h.x,y:h.y,vx:-8,vy:0,damage:1,life:1},
      {type:'burst',x:h.x,y:h.y,radius:.3,damage:1},
      {type:'field',x:h.x,y:h.y,radius:.3,damage:1,duration:1},
      {type:'beam',x1:h.x,y1:h.y,x2:h.x-2,y2:h.y,damage:1}],memory:m};}return {ops:[],memory:m};}`;
  equip(w,spell([],{source}));cast(w,'q');Object.assign(w.player,{x:2,y:2});advance(w,.45);
  assert.equal(w.active[0].memory.kind,'wall');assert.ok(w.events.some(e=>e.type==='impact'&&e.kind==='wall'));
  assert.ok(w.projectiles.some(b=>b.tag==='back'&&b.x<14));assert.equal(w.fields.length,1);assert.ok(w.effects.some(e=>e.kind==='beam'));assert.ok(w.effects.some(e=>e.kind==='burst'));
  assert.equal(w.journal.some(n=>n.kind==='failure'),false);
});

test('层间碰撞链继承真实命中高度，普通远距起点仍拒绝并回滚',()=>{
  const w=layeredRuntime();w.enemies=[];w.props=[];
  Object.assign(w.player,{x:16,y:10,z:0,surfaceId:'outpost:hall'});
  const source=`function step(v,e,m){if(e.type==='cast')return {ops:[{type:'projectile',tag:'fall',vx:0,vy:0,vz:-4,z:2,damage:1,life:1}],memory:m};
    if(e.type==='impact'&&!m.done){m.done=true;var h=e.hits[0];m.z=h.z;return {ops:[{type:'field',x:h.x,y:h.y,radius:.5,damage:1,duration:1},{type:'projectile',tag:'chain',x:h.x,y:h.y,vx:2,vy:0,damage:1,life:1}],memory:m};}return {ops:[],memory:m};}`;
  equip(w,spell([],{source}));cast(w,'q');Object.assign(w.player,{x:48,y:29,z:0,surfaceId:'terrain'});advance(w,.5);
  assert.ok(w.active[0].memory.done);assert.equal(w.fields[0].z,w.active[0].memory.z);assert.equal(w.fields[0].surfaceId,'outpost:hall');
  assert.ok(Math.abs(w.projectiles.find(b=>b.tag==='chain').z-w.fields[0].z-.6)<1e-8);
  const bad=arena();equip(bad,spell([{type:'projectile',tag:'remote',x:28,y:10,vx:1,vy:0,damage:1,life:1}]));const before=copy(bad);assert.throws(()=>cast(bad,'q'));assert.deepEqual(bad,before);
});

test('field.tag免功率更新位置和速度、不延寿，过期或其他施法标记按新领域计费',()=>{
  const w=arena();equip(w,spell([
    {type:'field',tag:'orbit',x:11,y:10,radius:1,damage:2,duration:2},
    {type:'field',tag:'orbit',x:12,y:11,vx:3,vy:4,pull:2}
  ]));cast(w,'q');assert.equal(w.fields.length,1);assert.equal(w.active[0].power,114);
  assert.deepEqual(['x','y','vx','vy','pull','until'].map(k=>w.fields[0][k]),[12,11,3,4,2,2]);
  const other=copy(w.fields[0]);other.owner='previous-cast';other.tag='new';w.fields.push(other);
  w.active=[];w.player.cooldowns.q=0;w.player.mana=120;cast(w,'q');assert.equal(w.fields.filter(f=>f.tag==='orbit').length,2);assert.equal(w.active[0].power,114);
  const expired=arena();equip(expired,spell([{type:'field',tag:'old',x:12,y:10,radius:1,damage:1,duration:.5}]));cast(expired,'q');advance(expired,.6);assert.equal(expired.fields.length,0);
});

test('field.tag更新拒绝非法速度、牵引和越距，整批操作不留部分更新',()=>{
  for(const invalid of [{vx:11},{vx:null},{pull:5},{pull:-1},{x:29,y:10},{x:null,y:10}]){
    const w=arena();equip(w,spell([{type:'field',tag:'orbit',x:11,y:10,radius:1,damage:1,duration:2},{type:'field',tag:'orbit',...invalid}]));
    const before=copy(w);assert.throws(()=>cast(w,'q'));assert.deepEqual(w,before);
  }
  const blocked=arena();blocked.grid.walls=[[12,10]];equip(blocked,spell([{type:'field',tag:'orbit',x:11,y:10,radius:1,damage:1,duration:2},{type:'field',tag:'orbit',x:14,y:10}]));cast(blocked,'q');assert.equal(blocked.fields[0].x,11);
});

test('ignoreWalls仅穿过身边水平墙，距离外墙体、地面和多层楼板仍拦截',()=>{
  for(const ignoreWalls of [false,true]){
    const w=arena();w.grid.walls=[[11,10],[14,10]];equip(w,spell([{type:'projectile',tag:'sweep',vx:10,vy:0,damage:1,life:1,ignoreWalls}]));cast(w,'q');advance(w,.6);
    const hit=w.events.find(e=>e.type==='impact');assert.equal(hit.kind,'wall');assert.ok(ignoreWalls?hit.x>13:hit.x<11.1);
  }
  const layered=layeredRuntime();layered.enemies=[];layered.props=[];Object.assign(layered.player,{x:16,y:10,z:0,surfaceId:'outpost:hall'});
  equip(layered,spell([{type:'projectile',tag:'floor',vx:0,vy:0,vz:-4,z:.5,damage:1,life:1,ignoreWalls:true}]));cast(layered,'q');advance(layered,.2);
  assert.equal(layered.events.find(e=>e.type==='impact').kind,'ground');
  const wall=layeredRuntime();wall.enemies=[];wall.props=[];Object.assign(wall.player,{x:25,y:14,z:0,surfaceId:'outpost:hall'});
  equip(wall,spell([{type:'projectile',tag:'side',vx:10,vy:0,damage:1,life:1,ignoreWalls:true}]));cast(wall,'q');advance(wall,.2);assert.ok(wall.projectiles[0].x>26.5);
  const flat=arena();equip(flat,spell([{type:'projectile',tag:'floor',vx:0,vy:0,vz:-4,z:.5,damage:1,life:1,ignoreWalls:true}]));cast(flat,'q');advance(flat,.2);assert.equal(flat.events.find(e=>e.type==='impact').kind,'ground');
});

test('burst.impulse支持震退、聚怪、中心兜底和打断，省略时保留旧计费',()=>{
  for(const impulse of [-3,0,3]){
    const w=arena();w.enemies=[dummy('target',12,10,{windup:10,rush:10,stunUntil:0})];
    equip(w,spell([{type:'burst',x:10,y:10,radius:3,damage:2,impulse}]));cast(w,'q');
    assert.ok(Math.abs(w.enemies[0].x-(impulse<0?10.35:12+impulse))<1e-8);assert.equal(w.enemies[0].hp,498);
    assert.ok(Math.abs(w.active[0].power-(120-2*2.8-Math.abs(impulse)*2.2*2.5))<1e-8);
    if(impulse){assert.equal(w.enemies[0].windup,0);assert.equal(w.enemies[0].rush,0);assert.equal(w.enemies[0].stunUntil,.35);}
  }
  const centered=arena();centered.enemies=[dummy('center',10,10)];equip(centered,spell([{type:'burst',x:10,y:10,radius:1,damage:1,impulse:1}]));cast(centered,'q',{x:0,y:1});assert.ok(Math.abs(centered.enemies[0].y-11)<1e-8);
  const bad=arena();equip(bad,spell([{type:'burst',x:10,y:10,radius:1,damage:1,impulse:3.1}]));const before=copy(bad);assert.throws(()=>cast(bad,'q'));assert.deepEqual(bad,before);
});

test('beam在Tier1开放，按线段宽度伤害并推拉；平面及多层墙体截断且不伤另层',()=>{
  for(const layered of [false,true]){
    const w=layered?layeredRuntime():arena();w.props=[];
    Object.assign(w.player,{x:layered?24:10,y:layered?18:10,z:0,surfaceId:layered?'outpost:hall':undefined});
    const x=w.player.x,y=w.player.y;if(!layered)w.grid.walls=[[14,10]];
    w.enemies=[dummy('front',x+1,y),dummy('behind',x+5,y),dummy('off-axis',x+1,y+1.5),dummy('other-floor',x+1,y,{z:4,surfaceId:'outpost:upper'})];
    if(!layered)w.enemies.pop();
    equip(w,spell([{type:'beam',x2:x+6,y2:y,width:.25,damage:4,push:-.5}],{manaCost:30}));w.player.tier=1;cast(w,'q');
    assert.equal(w.enemies[0].hp,496);assert.ok(Math.abs(w.enemies[0].x-(x+.5))<1e-8);
    assert.equal(w.enemies[1].hp,500);assert.equal(w.enemies[2].hp,500);if(layered)assert.equal(w.enemies[3].hp,500);
    const effect=w.effects.find(e=>e.kind==='beam');assert.ok(effect.x2< x+6);assert.equal(effect.y2,y);assert.equal(effect.width,.25);
    assert.ok(Math.abs(w.active[0].power-(60-4*(1+6*.06+.25*.6)-.75))<1e-8);
  }
  const bolt=arena();equip(bolt,spell([{type:'projectile',tag:'anchor',x:15,y:10,vx:0,vy:0,damage:1,life:1},{type:'beam',x1:15,y1:10,x2:18,y2:10,damage:2}]));cast(bolt,'q');assert.ok(bolt.effects.some(e=>e.kind==='beam'&&e.x1===15));
});

test('beam参数范围、起点权限和超预算失败完整回滚，过载同步扩大光束伤害',()=>{
  for(const invalid of [{x1:14,y1:10},{x2:10.1},{x2:27},{width:.1},{width:.9},{damage:15},{push:2.1},{x2:null}]){
    const w=arena();equip(w,spell([{type:'beam',x2:14,y2:10,damage:2,...invalid}]));const before=copy(w);assert.throws(()=>cast(w,'q'));assert.deepEqual(w,before);
  }
  const w=arena();w.enemies=[dummy('wide',12,10.8)];equip(w,spell([{type:'beam',x2:14,y2:10,width:.4,damage:4}]));cast(w,'q',undefined,{overcharged:true});assert.equal(w.enemies[0].hp,494.6);
});

test('shift瞬移与冲刺到达同层目标并计费，越界、穿墙、跨层和第三次位移原子回滚',()=>{
  for(const mode of ['blink','dash']){
    const w=arena();equip(w,spell([{type:'shift',x:13,y:10,mode}]));cast(w,'q');assert.ok(Math.abs(w.player.x-13)<1e-8);assert.equal(w.active[0].shifts,1);assert.equal(w.active[0].power,113.6);
    assert.equal(w.player.invulnerable,mode==='dash'?.25:0);
  }
  for(const ops of [[{type:'shift',x:17,y:10}],[{type:'shift',x:10.1,y:10}],[{type:'shift',x:null,y:10}],[{type:'shift',x:11,y:10},{type:'shift',x:12,y:10},{type:'shift',x:13,y:10}]]){
    const w=arena();equip(w,spell(ops));const before=copy(w);assert.throws(()=>cast(w,'q'));assert.deepEqual(w,before);
  }
  for(const [x,y,z,surfaceId] of [[16,10,0,'outpost:hall'],[20,25,4,'outpost:terrace']]){
    const w=layeredRuntime();w.enemies=[];w.props=[];Object.assign(w.player,{x,y,z,surfaceId});
    equip(w,spell([{type:'shift',x,y:y+3,surfaceId:z===0?'outpost:upper':'terrain'}]));const before=copy(w);assert.throws(()=>cast(w,'q'),/不可达/);assert.deepEqual(w,before);
  }
  const wall=arena();wall.grid.walls=[[12,10]];equip(wall,spell([{type:'shift',x:14,y:10}]));const before=copy(wall);assert.throws(()=>cast(wall,'q'),/不可达/);assert.deepEqual(wall,before);
  for(const edgeX of [11.9,12.1]){
    const edge=arena();edge.grid.walls=[[12,10]];equip(edge,spell([{type:'shift',x:edgeX,y:10}]));cast(edge,'q');
    assert.ok(edge.player.x<=11.71&&edge.player.x>=11.3,`${edgeX} -> ${edge.player.x}`);
    assert.ok(Math.abs(edge.active[0].power-(120-(4+(edge.player.x-10)*.8)))<1e-6);
  }
  const treeEdge=arena();treeEdge.props=[{id:'tree',kind:'tree',x:12,y:10,z:0}];equip(treeEdge,spell([{type:'shift',x:11.2,y:10}]));cast(treeEdge,'q');
  assert.ok(treeEdge.player.x<=11.06&&treeEdge.player.x>=10.9);
  const layeredEdge=layeredRuntime();layeredEdge.enemies=[];layeredEdge.props=[];Object.assign(layeredEdge.player,{x:8,y:10,z:0,surfaceId:'outpost:hall',layer:'ground'});
  equip(layeredEdge,spell([{type:'shift',x:6.1,y:10}]));cast(layeredEdge,'q');assert.ok(layeredEdge.player.x>=6.3&&layeredEdge.player.x<=6.9);
  const locked=arena();locked.player.tier=1;equip(locked,spell([{type:'shift',x:12,y:10}],{manaCost:30}));assert.throws(()=>cast(locked,'q'),/不支持/);
});

test('七系decoy半径真实阻挡敌我，隔墙远处图腾可代理全部四种发射原语',()=>{
  for(const element of ELEMENTS){
    const w=arena();equip(w,spell([{type:'decoy',x:12,y:10,duration:8,radius:1.2,element}]));cast(w,'q');
    assert.equal(w.props[0].element,element);assert.equal(w.props[0].radius,1.2);assert.ok(Math.abs(w.active[0].power-108.6)<1e-8);
    for(let i=0;i<15;i++)stepWorld(w,{x:1},.05);assert.ok(w.player.x<=10.5);
    w.enemies=[dummy('charging',14,10,{stunUntil:0,rush:w.time+1,attackX:-1,attackY:0})];advance(w,.5);assert.ok(w.enemies[0].x>=13.5);
  }
  const w=arena();w.props=[{id:'proxy',kind:'decoy',team:'hero',x:27,y:10,z:0,hp:24,until:10,radius:.3}];w.grid.walls=[[14,10]];w.enemies=[dummy('far',28,10)];
  equip(w,spell([{type:'projectile',tag:'proxy',x:27,y:10,vx:0,vy:0,damage:1,life:1},{type:'burst',x:27,y:10,radius:2,damage:2},{type:'field',x:27,y:10,radius:1,damage:1,duration:1},{type:'beam',x1:27,y1:10,x2:28.5,y2:10,damage:2}]));cast(w,'q');
  assert.equal(w.projectiles.length,1);assert.equal(w.fields.length,1);assert.equal(w.enemies[0].hp,496);advance(w,.05);assert.equal(w.props[0].hp,19.95);
  const layered=layeredRuntime();layered.enemies=[];layered.props=[];Object.assign(layered.player,{x:16,y:16,z:0,surfaceId:'outpost:hall'});
  equip(layered,spell([{type:'decoy',x:18,y:16,duration:8,radius:1.2,element:'ice'}]));cast(layered,'q');for(let i=0;i<15;i++)stepWorld(layered,{x:1},.02);assert.ok(layered.player.x<=16.5);
});

test('status.consume只花1功率结算剩余伤害，无状态免费、跨魔法隔离且不重复触发',()=>{
  const w=arena();w.enemies=[dummy('marked')];
  const source=`function step(v,e,m){if(e.type==='cast')return {ops:[{type:'status',targetId:'marked',key:'bomb',element:'fire',damage:2,duration:4}],memory:m};
    if(e.type==='tick'&&e.elapsed>=1&&!m.done){m.done=true;return {ops:[{type:'status',targetId:'marked',key:'bomb',consume:true},{type:'status',targetId:'marked',key:'bomb',consume:true}],memory:m};}return {ops:[],memory:m};}`;
  equip(w,spell([],{source}));cast(w,'q');advance(w,1);assert.ok(Math.abs(w.enemies[0].hp-(500-2-3*2*1.25))<1e-8);
  assert.equal(w.active[0].power,111);assert.equal(w.enemies[0].statuses.length,0);assert.equal(w.events.filter(e=>e.reason==='consumed').length,1);
  advance(w,1);assert.ok(Math.abs(w.enemies[0].hp-490.5)<1e-8);
  const isolated=arena();isolated.enemies=[dummy('marked')];equip(isolated,spell([{type:'status',targetId:'marked',key:'bomb',damage:2,duration:4}]),'e');cast(isolated,'e');
  equip(isolated,spell([{type:'status',targetId:'marked',key:'bomb',consume:true}]));cast(isolated,'q');assert.equal(isolated.enemies[0].statuses.length,1);assert.equal(isolated.active.find(a=>a.skillId===isolated.skills.find(s=>s.slot==='q').id).power,120);
  const over=arena();over.enemies=[dummy('marked')];equip(over,spell([{type:'status',targetId:'marked',key:'bomb',damage:2,duration:4},{type:'status',targetId:'marked',key:'bomb',consume:true}]));cast(over,'q',undefined,{overcharged:true});assert.equal(over.enemies[0].hp,486.5);assert.equal(over.active[0].power,153);
});

test('远地面空挥零魔耗，附魔和三段连招剑气受整备控制，三维初始零左键火弹',()=>{
  for(const layered of [false,true]){
    const w=layered?layeredRuntime():arena();w.player.upgrades={swordWave:2};w.enemies=[];w.props=[];const {x,y}=w.player,mana=w.player.mana;
    swordAttack(w,{targetX:x+10,targetY:y,targetZ:0});assert.equal(w.player.mana,mana);assert.equal(w.projectiles.length,0);
    w.time=.5;w.player.enchant={element:'ice',until:4};swordAttack(w,{targetX:x+10,targetY:y,targetZ:4});assert.equal(w.player.mana,mana);
    const wave=w.projectiles.find(b=>b.tag==='sword-wave');assert.equal(wave.damage,6);assert.equal(wave.pierce,1);assert.equal(wave.element,'ice');if(layered)assert.ok(wave.vz>0);
    w.time=1;w.player.enchant=null;swordAttack(w,{targetX:x+10,targetY:y,targetZ:0});assert.equal(w.player.comboStep,3);assert.equal(w.projectiles.filter(b=>b.tag==='sword-wave').length,2);assert.equal(w.player.mana,mana);
    w.time=1.5;swordAttack(w,{targetX:x+10,targetY:y,targetZ:0,targetId:'explicit'});if(layered){assert.equal(w.player.mana,mana);assert.equal(w.projectiles.filter(b=>b.tag!=='sword-wave').length,0);}else assert.equal(w.player.mana,mana-2);
  }
  // 3D 世界未解锁剑气整备（swordWave=0）时，左键绝不射出火弹或剑气。
  const zero=layeredRuntime();zero.enemies=[];zero.props=[];zero.player.upgrades={swordWave:0};
  const {x:zx,y:zy}=zero.player,zMana=zero.player.mana;
  swordAttack(zero,{targetX:zx+10,targetY:zy,targetZ:0,targetId:'far-target'});
  zero.time=.5;zero.player.enchant={element:'fire',until:4};swordAttack(zero,{targetX:zx+10,targetY:zy,targetZ:0});
  zero.time=1;zero.player.enchant=null;swordAttack(zero,{targetX:zx+10,targetY:zy,targetZ:0});
  assert.equal(zero.player.comboStep,3);assert.equal(zero.projectiles.length,0);assert.equal(zero.player.mana,zMana);
  const w=arena();w.player.comboStep=2;w.player.comboUntil=1;w.enemies=[dummy('first',12,10),dummy('second',14,10)];swordAttack(w,{targetX:20,targetY:10});const hp=w.enemies.map(e=>e.hp);advance(w,.4);assert.ok(w.enemies.every((e,i)=>e.hp<hp[i]));
});

test('删除魔法清空所有装配引用和场内持续效果，数据库重启不复活且拒删最后一项',()=>{
  const file=join(folder,'delete.sqlite');let store=openStore(file),game=new StreamingWorld(store,{startTier:3});
  const removed=game.recordSkill({id:'to-delete',...spell()});game.equip(removed.id,'q');game.equip(removed.id,'e');unlockWorlds(game);game.create('A','删除测试','delete');
  for(const key of ['active','projectiles','fields','effects'])game.runtime[key].push({id:'fixture-'+key,skillId:removed.id,abilityId:removed.id,target:{x:16,y:29},x:16,y:29,until:10});
  const target=game.runtime.enemies[0];target.statuses=[{id:'status-delete',abilityId:removed.id,key:'bomb',until:10,dps:1}];
  const keep=game.library.find(s=>s.id!==removed.id);game.runtime.effects.push({id:'keep',abilityId:keep.id,x:16,y:29,until:10});
  assert.equal(game.deleteSkill(removed.id).name,removed.name);assert.match(game.message,/已删除魔法/);assert.equal(Object.values(game.profile.state.equipped).includes(removed.id),false);
  for(const key of ['skills','active','projectiles','fields','effects'])assert.equal(game.runtime[key].some(a=>a.id===removed.id||a.skillId===removed.id||a.abilityId===removed.id),false);
  assert.equal(target.statuses.length,0);assert.ok(game.runtime.effects.some(e=>e.id==='keep'));store.close();
  store=openStore(file);game=new StreamingWorld(store);assert.equal(game.library.some(s=>s.id===removed.id),false);assert.equal(Object.values(game.profile.state.equipped).includes(removed.id),false);assert.equal(game.runtime.effects.some(e=>e.abilityId===removed.id),false);
  game.camp();for(const skill of [...game.library].slice(1))game.deleteSkill(skill.id);assert.equal(game.library.length,1);
  assert.throws(()=>game.deleteSkill(game.library[0].id),/至少保留/);assert.throws(()=>game.deleteSkill('missing'),/魔法不存在/);assert.equal(store.library().length,1);
});

test('T3进入任务只保存一次，第一层正门直行穿过双柱，90帧实际tick均低于8ms',t=>{
  const store=openStore(join(folder,'t3-performance.sqlite')),game=new StreamingWorld(store,{startTier:2});
  let saves=0;const checkpoint=store.checkpoint.bind(store);store.checkpoint=(...args)=>{saves++;return checkpoint(...args);};
  game.startMission('T3',{legacyLayout:true});assert.equal(saves,1);assert.equal(store.world('T3').state.mission.id,'T3');
  const frames=[];
  for(let i=0;i<90;i++){
    game.setInput({x:0,y:-1,attack:i%3===0,targetX:16,targetY:3,targetZ:0});
    const start=performance.now();game.tick(.03);frames.push(performance.now()-start);
  }
  assert.ok(Math.abs(game.runtime.player.x-16)<.01);assert.ok(game.runtime.player.y<12,`正门直行应越过柱区，实际y=${game.runtime.player.y}`);
  const max=Math.max(...frames);t.diagnostic(`T3 90帧最大tick=${max.toFixed(3)}ms`);assert.ok(max<8,`单帧耗时${max.toFixed(3)}ms`);
  for(const e of game.runtime.enemies.filter(e=>e.z===-4&&Math.hypot(e.x-game.runtime.player.x,e.y-game.runtime.player.y)>6.5))assert.equal(e.nav,undefined);
});

function modelSource(threeURL){
  return readFileSync(new URL('../public/models.mjs',import.meta.url),'utf8')
    .replace("'./vendor/three/three.module.js'",JSON.stringify(threeURL))
    .replace("'./monster-catalog.mjs'",JSON.stringify(new URL('../public/monster-catalog.mjs',import.meta.url).href));
}

test('无浏览器验证光束网格世界朝向及宽度，图腾按元素着色并同步水平半径',async()=>{
  const threeURL=new URL('../node_modules/three/build/three.module.js',import.meta.url).href,THREE=await import(threeURL);
  const modelsSource=modelSource(threeURL);
  const modelsURL='data:text/javascript;base64,'+Buffer.from(modelsSource).toString('base64');
  const source=sceneSource()
    .replace("'./vendor/three/three.module.js'",JSON.stringify(threeURL))
    .replace("'./models.mjs'",JSON.stringify(modelsURL))
    .replace("import { WorldScene } from './scene.mjs';",'/** 仅隔离基础场景的画布依赖，实际执行上层网格更新。 */ class WorldScene { /** 基础场景更新由测试数据直接提供。 */ update(){} }')
    .replace("'/shared/space.mjs'",JSON.stringify(new URL('../src/space.mjs',import.meta.url).href));
  const {LayerScene,ELEMENT_COLORS}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const renderer=Object.create(LayerScene.prototype),state={time:0,world:{id:'render',x:10,y:10,z:0},space:{structures:[]},entities:[{id:'ice-pillar',kind:'decoy',element:'ice',radius:1.2,hp:24,x:12,y:10,z:0}],combat:{effects:[{id:'diagonal',kind:'beam',x:11.5,y:12,z:0,x1:10,y1:10,x2:13,y2:14,length:5,width:.4,angle:Math.atan2(4,3),element:'lightning',until:.24}]}};
  Object.assign(renderer,{structureKey:JSON.stringify(['render',[]]),scene:new THREE.Scene(),structureGroup:new THREE.Group(),beam:{visible:false},dynamic:new Map(),spellMeshes:new Map(),
    /** 提供实体基础几何，不创建画布或浏览器。 */
    buildEntity:()=>new THREE.Mesh(new THREE.BoxGeometry(.6,1,.6),new THREE.MeshBasicMaterial()),
    /** 复用真实三维材质验证图腾颜色。 */
    mat:color=>new THREE.MeshBasicMaterial({color})});
  renderer.update(state);const beam=renderer.spellMeshes.get('diagonal');assert.equal(beam.geometry.type,'BoxGeometry');
  const from=beam.localToWorld(new THREE.Vector3(-.5,0,0)),to=beam.localToWorld(new THREE.Vector3(.5,0,0));
  assert.ok(Math.hypot(from.x-10,from.z-10)<1e-8);assert.ok(Math.hypot(to.x-13,to.z-14)<1e-8);assert.equal(beam.scale.z,.8);
  const decoy=renderer.dynamic.get('ice-pillar').g;assert.equal(decoy.material.color.getHex(),ELEMENT_COLORS.ice);assert.deepEqual(decoy.scale.toArray(),[4,1,4]);
  let disposed=false;beam.geometry.addEventListener('dispose',()=>{disposed=true;});state.combat.effects=[];renderer.update(state);assert.equal(renderer.spellMeshes.size,0);assert.equal(disposed,true);
  decoy.geometry.dispose();decoy.material.dispose();
});

test('阶段3：工坊右侧大面板 DOM 与世界覆盖层交互契约',()=>{
  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8'),app=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8'),style=readFileSync(new URL('../public/style.css',import.meta.url),'utf8');
  // 按真实标签嵌套定位所属容器，避免仅凭文本出现顺序误判。
  const stack=[],parents=new Map(),counts=new Map();
  for(const token of html.matchAll(/<\/?([a-z][\w-]*)\b([^>]*)>/gi)){
    const [raw,tag,attrs]=token;
    if(raw.startsWith('</')){if(stack.at(-1)?.tag===tag)stack.pop();continue;}
    const id=attrs.match(/\bid="([^"]+)"/)?.[1],classes=attrs.match(/\bclass="([^"]+)"/)?.[1]?.split(/\s+/)||[];
    if(id){parents.set(id,[...stack]);counts.set(id,(counts.get(id)||0)+1);}
    if(!['meta','link','input','br','hr','img'].includes(tag))stack.push({tag,id,classes});
  }
  assert.ok(parents.get('hubWorkshop').some(n=>n.classes.includes('camp-main')));
  assert.match(html,/<button[^>]*id="hubWorkshopBtn"[^>]*data-hub-tab="workshop"/);
  for(const id of ['closeWorldWorkshop','workshopSlotBar','workshopToast','workshopPoints','workshopReserved','workshopSlots','researchMode','researchBase','applyTagsBtn','inspirationTags','researchRequest','researchCostHint','researchStart','researchCancel','researchResume','workshopGuide','researchStatus','researchJobs','magicList']){
    assert.equal(counts.get(id),1,id);assert.ok(parents.get(id).some(n=>n.id==='hubWorkshop'),id);
  }
  assert.match(html,/<dialog id="magicDialog" hidden aria-hidden="true"><\/dialog>/);
  for(const text of ['switchHubTab','worldWorkshopOpen','world-workshop-mode']){assert.ok(app.includes(text));if(text==='world-workshop-mode')assert.ok(style.includes(text));}
  assert.match(style,/@media\(max-width:\s*1120px\)/);assert.match(style,/repeat\(auto-fill,minmax\(280px,1fr\)\)/);
  // 直接执行实际辅助函数与键盘监听，验证切换后仍使用同一 DOM。
  const nodes=new Map(),tabs=['rift','workshop','armory','codex'].map(key=>({dataset:{hubTab:key},classList:{toggle(name,value){this[name]=value;}}}));
  const node=id=>{if(!nodes.has(id))nodes.set(id,{hidden:true,open:false,classList:{toggle(name,value){this[name]=value;}},focus(){this.focused=true;}});return nodes.get(id);};
  let keydown,cleared=0,synced=0;
  const document={getElementById:node,querySelectorAll:()=>tabs,addEventListener:(type,handler)=>{if(type==='keydown')keydown=handler;}};
  const helpers=app.slice(app.indexOf('let worldWorkshopOpen'),app.indexOf('function event('));
  const open=app.slice(app.indexOf('function openMagic(){'),app.indexOf("$('createForm')"));
  const inputSource=readFileSync(new URL('../public/input.mjs',import.meta.url),'utf8');
  const keys=inputSource.slice(inputSource.indexOf("document.addEventListener('keydown'"),inputSource.indexOf("document.addEventListener('keyup'"));
  const api=new Function('document','clearInput','sync',`const $=id=>document.getElementById(id);let state={location:'camp'};const MOVE_KEYS=new Set(),SLOT_KEYS={};const view=()=>({paused:modal(),workshop:worldWorkshopOpen,inWorld:state.location==='world'}),action=kind=>{if(kind==='close-workshop')closeWorldWorkshop();};function renderInspirationTags(){sync();}function updateCostHint(){}function renderMagicList(){}function updateResearch(){}${helpers}${open}${keys}return {openMagic,switchHubTab,isWorkshopVisible,updateCampPanelVisibility,get worldOpen(){return worldWorkshopOpen;},setState(next){state=next;if(next.location!=='world')worldWorkshopOpen=false;updateCampPanelVisibility();}};`)(document,()=>cleared++,()=>synced++);
  api.openMagic();assert.equal(api.isWorkshopVisible(),true);assert.equal(node('hubWorkshop').hidden,false);assert.equal(node('hubRift').hidden,true);assert.equal(synced,1);
  api.switchHubTab('codex');assert.equal(api.isWorkshopVisible(),false);assert.equal(tabs[3].classList.active,true);
  api.setState({location:'world'});assert.equal(node('campPanel').hidden,true);api.openMagic();assert.equal(api.worldOpen,true);assert.equal(node('campPanel').classList['world-workshop-mode'],true);assert.equal(node('closeWorldWorkshop').hidden,false);
  for(const tagName of ['INPUT','TEXTAREA','SELECT'])keydown({target:{tagName},code:'KeyR',preventDefault(){assert.fail('编辑表单不应拦截');}});
  assert.equal(api.worldOpen,true);
  let prevented=0;keydown({target:{tagName:'BUTTON'},code:'Escape',preventDefault(){prevented++;}});assert.equal(api.worldOpen,false);assert.equal(node('campPanel').hidden,true);
  api.openMagic();keydown({target:{tagName:'CANVAS'},code:'KeyR',preventDefault(){prevented++;}});assert.equal(api.worldOpen,false);assert.equal(prevented,2);
  api.openMagic();api.openMagic();assert.equal(api.worldOpen,false);api.openMagic();api.setState({location:'camp'});assert.equal(api.worldOpen,false);assert.equal(node('closeWorldWorkshop').hidden,true);assert.ok(cleared>=6);
});

test('阶段3：多主题怪物与互动物件、七系图腾模型构建',async()=>{
  const threeURL=new URL('../node_modules/three/build/three.module.js',import.meta.url).href,THREE=await import(threeURL);
  const source=modelSource(threeURL);
  const {THEME_PALETTES,themeTexture,buildEnemyModel,buildPropModel}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  for(const theme of ['outpost','T1','T2','T3']){
    assert.ok(THEME_PALETTES[theme].grass);assert.equal(themeTexture(theme,'floor'),null);assert.equal(themeTexture(theme,'wall'),null);assert.equal(themeTexture(theme,'roof'),null);
    for(const kind of ['rusher','ranger','elite']){
      const model=buildEnemyModel({kind,maxHp:kind==='elite'?125:32},theme);assert.ok(model instanceof THREE.Group);
      let meshes=0;model.traverse(m=>{if(m.isMesh)meshes++;});assert.ok(meshes>=25,`${theme}/${kind}`);
      for(const key of ['hp','body','leftArm','rightArm','head','core','windupRing'])assert.ok(model.userData[key]?.isObject3D,key);
      assert.equal(model.userData.isEnemy,true);assert.equal(model.userData.windupRing.visible,false);assert.equal(model.scale.x,kind==='elite'?1.35:1);
      assert.equal(model.userData.core.material.color.getHex(),THEME_PALETTES[theme].glow);
    }
  }
  assert.equal(buildEnemyModel({kind:'ranger',elite:true,maxHp:32}).scale.x,1.35);
  const names=model=>{const out=[];model.traverse(n=>{if(n.isMesh)out.push(n.name);});return out;};
  const fixtures=[['crate',{hp:18},'斜十字木筋'],['crate',{hp:0},'散落木板'],['barrel',{},'亮黄警戒腰带'],['beacon',{active:false},'悬浮核心水晶'],['beacon',{active:true},'通天光束柱']];
  for(const [kind,extra,part] of fixtures){const model=buildPropModel({kind,...extra});assert.ok(model instanceof THREE.Group);assert.ok(names(model).includes(part));assert.ok(names(model).length>=5);}
  const crate=buildPropModel({kind:'crate',hp:18}),bounds=new THREE.Box3().setFromObject(crate),size=bounds.getSize(new THREE.Vector3());
  assert.ok(Math.abs(size.x-1.05)<.01&&Math.abs(size.z-1.05)<.01);assert.ok(Math.abs(size.y-.9)<.02);assert.ok(Math.abs(bounds.getCenter(new THREE.Vector3()).y-.48)<.02);
  const shapes=new Set();
  for(const element of ['plant','ice','lightning','fire','wind','space','shadow']){const model=buildPropModel({kind:'decoy',element}),parts=names(model);assert.ok(parts.includes('源系光环'));assert.ok(parts.length>=5);assert.equal(parts.includes('箱体'),false);shapes.add(parts.join(','));}
  assert.equal(shapes.size,7);
  const first=buildEnemyModel({kind:'rusher'}),second=buildEnemyModel({kind:'rusher'});assert.ok(first.userData.core.geometry===second.userData.core.geometry);assert.ok(first.userData.core.material===second.userData.core.material);
});

test('阶段3：建筑装饰主题差异、坐标平移与设备锚点保持不变',async()=>{
  const {outpostBlueprint,placeStructure,validateStructure}=await import('../src/structures.mjs');
  for(const variant of ['outpost','T1','T2','T3']){
    const blueprint=outpostBlueprint({variant}),placed=placeStructure(blueprint);assert.equal(validateStructure(blueprint),true);assert.equal(validateStructure(placed),true);
    const anchors={ground:[12,5,0],upper:[24,23,4],basement:[12,5,-4]};
    for(const [layer,expected] of Object.entries(anchors)){const device=blueprint.anchors.find(a=>a.id===`device-${layer}`);if(variant==='T1'&&layer==='basement'){assert.equal(device,undefined);continue;}assert.deepEqual([device.x,device.y,device.z],expected);}
    for(const kind of ({outpost:['lantern'],T1:['brazier','buttress','rubble'],T2:['crystal','monolith'],T3:['conduit','spire']})[variant])assert.ok(blueprint.decors.some(d=>d.kind===kind),`${variant}/${kind}`);
    for(const d of blueprint.decors){assert.equal(blueprint.walls.some(w=>w.id===d.id),false);assert.equal(blueprint.surfaces.some(s=>s.id===d.id),false);}
    const shifted=placeStructure(blueprint,{id:'shifted',x:80,y:-64});
    assert.deepEqual(shifted.decors.map(d=>[d.x,d.y,d.z]),blueprint.decors.map(d=>[d.x+80,d.y-64,d.z]));
    if(variant==='T3')for(const w of blueprint.walls.filter(w=>w.z1<=0&&w.z2>0))assert.equal(w.rect[0]<16.3&&w.rect[2]>15.7&&w.rect[1]<20&&w.rect[3]>2,false,`正门直通走廊：${w.id}`);
  }
});

test('阶段4A：真实装配接口自动移出待装配，失败装配保留任务，手动移出仍有效',async()=>{
  const directory=mkdtempSync(join(folder,'equip-api-')),store=openStore(join(directory,'worlds.sqlite')),game=new StreamingWorld(store,{startTier:2});
  const a={id:'ready-a',...spell([],{name:'融合法术',fusionElements:['fire','wind']})},b={id:'ready-b',...spell()},c={id:'ready-c',...spell()};
  store.saveLibrary([a,b,c]);store.close();
  writeFileSync(join(directory,'research.json'),JSON.stringify([a,b,c].map((candidate,i)=>({id:'job-'+i,status:'ready',settled:true,result:{candidate}}))));
  const {child,base}=await startTestServer(directory);
  try{
    const post=async(action,data)=>{const r=await fetch(base+'/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});return {status:r.status,body:await r.json()};};
    assert.equal((await post('equip',{id:a.id,slot:'4'})).status,400);
    let result=await post('equip',{id:a.id,slot:'q'});assert.equal(result.status,200);assert.equal(result.body.research.readyCount,2);
    result=await post('research-adopt',{jobId:'job-1',slot:'e'});assert.equal(result.status,200);assert.equal(result.body.research.readyCount,1);
    result=await post('research-dismiss',{jobId:'job-2'});assert.equal(result.body.research.readyCount,0);
    assert.deepEqual(JSON.parse(readFileSync(join(directory,'research.json'),'utf8')),[]);
    const snapshot=await(await fetch(base+'/api/state')).json();assert.equal(snapshot.profile.equipped.q,a.id);assert.equal(snapshot.profile.equipped.e,b.id);
    const bad=await post('research',{mode:'fusion',baseId:a.id,secondaryId:a.id,request:'合并两个魔法'});assert.equal(bad.status,400);
  }finally{await stopTestChild(child);}
});

test('阶段4A：120毫秒充能与550毫秒完成、释放和取消清理均执行真实前端逻辑',()=>{
  const app=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
  const source=app.slice(app.indexOf('function beginCharge('),app.indexOf("function handleInputAction("));
  const timers=new Map(),classes=new Set(),messages=[],casts=[];let now=0,id=0;
  const api=new Function('setTimeout','clearTimeout','performance','$','event','castSlot','unlockedSlots',`const movement={beginInput(){}},chargeKeys=new Map(),state={world:{},profile:{tier:2}},modal=()=>false;${source}return {beginCharge,releaseCharge,cancelCharge};`)(
    (fn,ms)=>{timers.set(++id,{fn,at:now+ms});return id;},key=>timers.delete(key),{now:()=>now},()=>({classList:{add:c=>classes.add(c),remove:(...cs)=>cs.forEach(c=>classes.delete(c))}}),text=>messages.push(text),(...args)=>casts.push(args),unlockedSlots);
  const at=time=>{now=time;for(const [key,t] of [...timers])if(t.at<=now){timers.delete(key);t.fn();}};
  api.beginCharge('KeyQ','q');at(119);assert.equal(messages.length,0);at(120);assert.equal(messages[0],'星图共鸣充能中…');assert.ok(classes.has('is-charging'));
  at(549);assert.equal(messages.length,1);at(550);assert.equal(messages[1],'✦ 星图共鸣充能完成！松开释放过载魔法');assert.ok(classes.has('is-overcharged-ready'));assert.equal(classes.has('is-charging'),false);
  api.releaseCharge('KeyQ');assert.deepEqual(casts,[['q',true]]);assert.equal(classes.size,0);assert.equal(timers.size,0);
  api.beginCharge('KeyE','e');at(600);api.releaseCharge('KeyE');assert.deepEqual(casts[1],['e',false]);
  api.beginCharge('KeyQ','q');api.cancelCharge('KeyQ');at(2000);assert.equal(messages.length,2);assert.equal(casts.length,2);assert.equal(timers.size,0);
});

test('阶段4A：观察与HUD状态有效期一致，三层剑意和长按过载有不同返回反馈',()=>{
  const w=arena();equip(w,spell([]));Object.assign(w.player,{focusStacks:2,focusUntil:10});
  cast(w,'q',{x:1,y:0});let hero=observation(w,w.active[0]).hero;
  assert.equal(hero.focusStacks,2);assert.equal(hero.focusRemaining,10);assert.equal(hero.enchant.element,'fire');assert.equal(hero.enchant.remaining,4);assert.equal(hero.lastCast.remaining,2.5);
  advance(w,2.6);hero=observation(w,w.active[0]).hero;assert.equal(hero.lastCast,null);assert.ok(Math.abs(hero.enchant.remaining-1.4)<1e-7);
  w.player.cooldowns.q=0;w.active=[];w.player.mana=120;w.player.focusStacks=3;
  assert.match(cast(w,'q',{x:1,y:0}).message,/把控满层瞬发过载/);assert.equal(w.player.focusStacks,0);
  w.active=[];w.player.cooldowns.q=0;w.player.mana=120;assert.match(cast(w,'q',{x:1,y:0},{overcharged:true}).message,/长按共鸣过载/);
  advance(w,10);hero=observation(w,{start:0,aim:{x:1,y:0}}).hero;assert.equal(hero.focusStacks,0);assert.equal(hero.enchant,null);assert.equal(hero.lastCast,null);
});

test('阶段4A：融法Tier校验、14点预扣退还、主副源码提示词与产出持久化',async()=>{
  const store=openStore(join(folder,'fusion.sqlite')),game=new StreamingWorld(store,{startTier:1}),profile=game.profile;
  assert.equal(ECONOMY.researchCost.fusion,14);assert.throws(()=>profile.reserveResearch('fusion'),/Tier 2/);
  profile.raiseTier(2);const points=profile.state.researchPoints;
  const previous={id:'a',element:'fire',...spell([])},secondary={id:'b',element:'wind',...spell([],{source:"function step(v,e,m){return {ops:[],memory:m};} // wind"})};
  let input;const directory=mkdtempSync(join(folder,'fusion-'));
  const research=new Research(directory,{runner:data=>{input=data;return {candidate:{generationId:'fused',...spell([])}};},onSettle:(j,c)=>{profile.settleResearch(j.reserved);game.recordSkill(c);},onRefund:j=>profile.refundResearch(j.reserved)});
  assert.throws(()=>research.start({request:'合成双系法术',mode:'fusion',secondary},previous,{tier:1}),/Tier 2/);
  assert.throws(()=>research.start({request:'合成双系法术',mode:'fusion',secondary:previous},previous),/不同/);
  const reserved=profile.reserveResearch('fusion');assert.equal(reserved,14);assert.equal(profile.state.researchPoints,points-14);assert.equal(profile.state.reservedPoints,14);
  research.start({request:'合成双系法术',mode:'fusion',secondary},previous,{tier:2,reserved});await new Promise(r=>setImmediate(r));
  assert.equal(input.mode,'fusion');assert.deepEqual(input.secondary,secondary);assert.ok(input.request.includes(previous.source));assert.ok(input.request.includes(secondary.source));assert.match(input.request,/单槽双系复合法术/);
  const candidate=research.readyJob().result.candidate;assert.deepEqual(candidate.fusionElements,['fire','wind']);assert.equal(profile.state.reservedPoints,0);assert.deepEqual(store.library().find(s=>s.id===candidate.id).fusionElements,['fire','wind']);
  assert.deepEqual(new Research(directory).readyJob().result.candidate.fusionElements,['fire','wind']);research.dismissByCandidateId(candidate.id);assert.equal(research.public().readyCount,0);
  const failed=new Research(mkdtempSync(join(folder,'fusion-fail-')),{runner:()=>{throw Error('试演失败');},onRefund:j=>profile.refundResearch(j.reserved)});
  failed.start({request:'合成双系法术',mode:'fusion',secondary},previous,{tier:2,reserved:profile.reserveResearch('fusion')});await new Promise(r=>setImmediate(r));assert.equal(profile.state.researchPoints,points-14);assert.equal(profile.state.reservedPoints,0);
  const cancelled=new Research(mkdtempSync(join(folder,'fusion-cancel-')),{runner:()=>new Promise(()=>{}),onRefund:j=>profile.refundResearch(j.reserved)});
  const job=cancelled.start({request:'合成双系法术',mode:'fusion',secondary},previous,{tier:2,reserved:profile.reserveResearch('fusion')});await cancelled.cancel(job.id);assert.equal(profile.state.researchPoints,points-14);
});

test('阶段4A：研发代理读取主副源码并经真实沙箱提交单槽双系程序',async()=>{
  const previous={id:'fire-base',...spell([{type:'burst',x:15,y:12,radius:1,damage:2,element:'fire'}])},secondary={id:'wind-base',...spell([{type:'burst',x:15,y:12,radius:1,damage:2,element:'wind'}])};
  const candidate=spell([{type:'burst',x:15,y:12,radius:1,damage:2,element:'fire'},{type:'burst',x:15,y:12,radius:1,damage:2,element:'wind'}],{manaCost:16,duration:1,requirements:['同一槽位同时施放炽焰与狂岚爆发']});let turns=0;
  const result=await runCodingAgent({request:'融合炽焰与狂岚的范围爆发',mode:'fusion',previous,secondary,tier:2,outputRoot:join(folder,'fusion-agent'),maxTurns:2,turn:async({messages})=>{
    if(turns++===0){const input=JSON.parse(messages[1].content);assert.equal(input.mode,'fusion');assert.equal(input.previousAbility.source,previous.source);assert.equal(input.secondaryAbility.source,secondary.source);assert.match(messages[0].content,/单个法术槽|一个法术槽/);return calls(['write_module',candidate]);}
    const written=JSON.parse(messages.at(-1).content);assert.equal(written.behaviorCheck.passed,true);return calls(['submit_module',{summary:'同一槽位的双系爆发已通过试演'}]);
  }});
  assert.ok(result.candidate.inspector.passedTrials.some(t=>t.kind==='builtin'&&t.passed));
  const w=arena();w.enemies=[dummy('both',15,12)];equip(w,result.candidate);cast(w,'q');assert.equal(w.enemies[0].hp,496);assert.ok(w.effects.some(e=>e.kind==='burst'&&e.element==='fire'));assert.ok(w.effects.some(e=>e.kind==='burst'&&e.element==='wind'));
});

test('阶段4A：罗盘七源六形态可组合，双系铭牌不增加六槽操作按钮',async()=>{
  assert.deepEqual(SPELL_COMPASS.sources.map(s=>s.id),ELEMENTS);assert.deepEqual(SPELL_COMPASS.forms.map(s=>s.id),['projectile','beam','burst','field','decoy','shield-shift']);assert.ok(SPELL_COMPASS.boundary);assert.ok(SPELL_COMPASS.examples.length);
  /** 最小文档节点同时记录标签，验证铭牌实际使用非按钮元素。 */
  class Node{
    constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.value='';this.classList={add(){},remove(){}};}
    append(...children){this.children.push(...children);}replaceChildren(...children){this.children=children;}add(n){this.append(n);}setAttribute(){}addEventListener(){}
  }
  const oldDocument=globalThis.document,oldOption=globalThis.Option,nodes=new Map();
  globalThis.document={createElement:tag=>new Node(tag),getElementById:id=>{if(!nodes.has(id))nodes.set(id,new Node('div'));return nodes.get(id);}};globalThis.Option=Node;
  try{
    const source=readFileSync(new URL('../public/workshop-ui.mjs',import.meta.url),'utf8').replace("'/shared/economy.mjs'",JSON.stringify(new URL('../src/economy.mjs',import.meta.url).href));
    const {createWorkshopUI,createSpellCompass}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
    const compass=createSpellCompass();compass.render();
    assert.equal(nodes.get('spellCompass').children[1].children[2].title,SPELL_COMPASS.forms[1].hint);
    nodes.get('spellCompass').children[0].children[1].onclick();nodes.get('spellCompass').children[1].children[1].onclick();assert.equal(compass.apply([SPELL_COMPASS.tags[0]]),true);assert.match(nodes.get('researchRequest').value,/炽焰系飞弹弹幕/);assert.ok(nodes.get('researchRequest').value.includes(SPELL_COMPASS.tags[0].prompt));
    nodes.get('spellCompass').children[0].children[1].onclick();nodes.get('spellCompass').children[1].children[1].onclick();
    assert.equal(compass.apply([]),false);
    nodes.get('spellCompass').children[0].children[1].onclick();
    for(const formBtn of nodes.get('spellCompass').children[1].children.slice(1)){
      nodes.get('researchRequest').value='';formBtn.onclick();assert.equal(compass.apply([]),true);
      assert.doesNotMatch(nodes.get('researchRequest').value,/实体墙体与楼板仍会阻挡|Tier 2 解锁|有限半径/);
    }
    const decoyTag=SPELL_COMPASS.tags.find(t=>t.id==='decoy');assert.match(decoyTag.prompt,/图腾/);assert.match(decoyTag.prompt,/锚点/);
    const skill={id:'fusion',...spell([]),fusionElements:['fire','wind']},ui=createWorkshopUI({}),state={profile:{tier:2,equipped:{},upgrades:{}},library:[skill],research:{jobs:[{id:'j',status:'ready',candidate:skill}]}};
    ui.renderLibrary(state);ui.renderJobs(state);
    for(const [host,ops] of [['magicList','magic-actions'],['researchJobs','job-ops']]){
      const row=nodes.get(host).children[0];assert.equal(row.children.find(n=>n.className===ops).children.filter(n=>n.tag==='button').length,7);
      const badge=row.children[0].children.find(n=>n.className==='fusion-badge');assert.equal(badge.tag,'span');assert.equal(badge.textContent,'✦ 融合 · 双系');
    }
  }finally{globalThis.document=oldDocument;globalThis.Option=oldOption;}
});

test('阶段4A：T4与T5蓝图、解锁、奖励和图腾压板形成可通关五阶链路',()=>{
  const store=openStore(join(folder,'trials45.sqlite')),game=new StreamingWorld(store,{startTier:3});
  game.setDifficulty('standard');
  assert.deepEqual(hubEntries(game.profile.state,[]).trials.map(t=>t.id),['T1','T2','T3','T4','T5']);assert.throws(()=>game.startMission('T5'),/古木幽影庭/);
  for(const variant of ['T4','T5']){
    const b=outpostBlueprint({variant});assert.equal(validateStructure(b),true);assert.equal(validateStructure(placeStructure(b,{x:80,y:-64})),true);assert.equal(structuresFor('trial-'+variant)[0].theme,variant);
    assert.equal(MISSIONS[variant].requiresTier,3);assert.equal(MISSIONS[variant].need,variant==='T4'?2:3);assert.ok(b.decors.length>=4);
    game.startMission(variant);assert.equal(game.runtime.space.structures[0].theme,variant);const before=game.profile.state.researchPoints;
    for(const node of MISSIONS[variant].nodes){
      const beacon=game.runtime.props.find(p=>p.id.endsWith('device-'+node));
      if(beacon.trigger==='plant-decoy'){
        game.runtime.props.push({id:'plate-totem',kind:'decoy',element:'fire',hp:20,until:100,...Object.fromEntries(['x','y','z','surfaceId'].map(k=>[k,beacon[k]]))});game.activateTotemPlates();assert.equal(beacon.active,false);
        game.runtime.props.at(-1).element='plant';game.activateTotemPlates();assert.equal(beacon.active,true);assert.deepEqual(game.runtime.mission.restored,['ground']);
      }else{beacon.active=true;game.onBeaconLit(beacon);}
    }
    assert.equal(game.runtime.mission.completed,true);assert.equal(game.profile.state.researchPoints-before,ECONOMY.rewards.trialFirstClear[variant].rp);game.camp();
    const replay=game.profile.clearTrial(variant);assert.deepEqual(replay.reward,ECONOMY.rewards.trialReplay);
  }
});

test('阶段4A：真实无栏高台逐帧坠落，落地一次结算落差乘4.5与1.2秒眩晕，栏杆阻挡',()=>{
  for(const variant of ['T2','outpost']){
    const w=layeredRuntime();w.space.structures=structuresFor('trial-'+variant);w.enemies=[];w.props=[];w.camp={x:0,y:0,z:0};Object.assign(w.player,{x:24,y:23,z:4,surfaceId:'outpost:terrace'});
    let e=dummy('falling',25.55,23,{z:4,surfaceId:'outpost:terrace',layer:'upper',stunUntil:0,cooldown:999,homeX:25.55,homeY:23,homeZ:4,homeSurfaceId:'outpost:terrace'});w.enemies=[e];
    equip(w,spell([{type:'push',targetId:e.id,dx:1,dy:0,force:2}]));cast(w,'q',{x:1,y:0});
    e=w.enemies[0];w.active=[];
    if(variant==='outpost'){advance(w,1);assert.equal(e.z,4);assert.equal(e.hp,500);assert.equal(e.fall,undefined);continue;}
    assert.ok(e.fall);assert.equal(e.z,4);assert.equal(e.hp,500);stepWorld(w,{},.05);assert.ok(e.z<4&&e.z>0);assert.equal(e.hp,500);
    for(let i=0;i<30&&e.fall;i++)stepWorld(w,{},.05);
    assert.equal(e.fall,undefined);assert.equal(e.z,0);assert.equal(e.surfaceId,'terrain');assert.equal(e.hp,500-4.5*4);assert.ok(Math.abs(e.stunUntil-w.time-1.2)<1e-8);assert.equal(w.events.filter(e=>e.type==='fall-land').length,1);assert.match(w.journal.at(-1).text,/坠落/);
    advance(w,.5);assert.equal(e.hp,482);assert.equal(e.z,0);
  }
});

test('阶段4A：路线来自真实links，纹理保留构件颜色，机关自发光与T4/T5无浏览器色板有效',async()=>{
  const threeURL=new URL('../node_modules/three/build/three.module.js',import.meta.url).href,THREE=await import(threeURL);
  const modelsSource=modelSource(threeURL);
  const modelsURL='data:text/javascript;base64,'+Buffer.from(modelsSource).toString('base64'),models=await import(modelsURL);
  for(const theme of ['T4','T5']){assert.ok(models.THEME_PALETTES[theme]);for(const kind of ['floor','wall','roof'])assert.equal(models.themeTexture(theme,kind),null);}
  const source=sceneSource().replace("'./vendor/three/three.module.js'",JSON.stringify(threeURL)).replace("import { WorldScene } from './scene.mjs';",'class WorldScene {update(){}}').replace("import { THEME_PALETTES, themeTexture, buildEnemyModel, heroModel, companionModel } from './models.mjs';",`import { THEME_PALETTES, buildEnemyModel, heroModel, companionModel } from ${JSON.stringify(modelsURL)};const themeTexture=()=>new THREE.Texture();`).replace("'/shared/space.mjs'",JSON.stringify(new URL('../src/space.mjs',import.meta.url).href));
  const {LayerScene,routeMarkers}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const t1=routeMarkers(structuresFor('trial-T1')[0]);assert.equal(t1.some(m=>m.text.includes('地下')),false);assert.ok(t1.some(m=>m.text==='二层 ↑'));
  assert.equal(routeMarkers({links:[]}).length,0);assert.ok(routeMarkers(structuresFor('trial-T2')[0]).some(m=>m.text==='地下 ↓'));
  const shifted=routeMarkers(placeStructure(outpostBlueprint({variant:'T1'}),{x:80,y:-64}));assert.deepEqual(shifted.map(m=>[m.x,m.y]),t1.map(m=>[m.x+80,m.y-64]));
  const scene=Object.create(LayerScene.prototype);Object.assign(scene,{themeKey:'T5',theme:models.THEME_PALETTES.T5,clip:new THREE.Plane(),structureMaterials:new Map(),structureGroup:new THREE.Group(),decorGroups:[],geo:{cube:new THREE.BoxGeometry(1,1,1),crystal:new THREE.OctahedronGeometry(1),decorColumn:new THREE.CylinderGeometry(1,1,1),decorRing:new THREE.TorusGeometry(1,.1,4,8)}});
  const material=scene.smat(0x65786c,false,'wall');assert.ok(material.map);assert.equal(material.color.getHex(),0x65786c);
  scene.buildDecor({kind:'core',x:0,y:0,z:0,height:4});let glowing=0;scene.structureGroup.traverse(n=>{if(n.isMesh&&n.material.emissiveIntensity>0&&n.material.emissive.getHex()!==0)glowing++;});assert.ok(glowing>0);
  scene.buildDecor({kind:'spore',x:4,y:0,z:0,height:3});
  let hasSporeCap=false,hasFallbackLantern=false;
  scene.structureGroup.traverse(n=>{if(n.name==='荧光菌伞')hasSporeCap=true;if(n.name==='哨塔灯笼')hasFallbackLantern=true;});
  assert.equal(hasSporeCap,true);assert.equal(hasFallbackLantern,false);
});

test('阶段4A-Plus：六套主题雾区安全分布、完整平移与野外确定性迷雾',()=>{
  for(const variant of ['outpost','T1','T2','T3','T4','T5']){
    const blueprint=outpostBlueprint({variant});assert.ok(blueprint.mistZones.length>0);
    for(const m of blueprint.mistZones){assert.ok(m.id&&m.label&&m.layer);for(const p of [{x:16,y:29,z:0},{x:16,y:20,z:0}])assert.equal(Math.abs(m.z-p.z)<=1.8&&inside(p,m.rect),false);}
    const placed=placeStructure(blueprint,{id:'mist-shift',x:80,y:-64,z:0});
    assert.deepEqual(placed.mistZones,blueprint.mistZones.map(m=>({...m,id:'mist-shift:'+m.id,rect:[m.rect[0]+80,m.rect[1]-64,m.rect[2]+80,m.rect[3]-64]})));
    // 独立无出口蓝图支持高度平移，不触发野外端点必须同高的既有约束。
    const raised=placeStructure({...blueprint,links:[]},{id:'raised',z:4});assert.deepEqual(raised.mistZones.map(m=>m.z),blueprint.mistZones.map(m=>m.z+4));
    const {mistZones,...legacy}=blueprint;assert.deepEqual(placeStructure(legacy).mistZones,[]);
  }
  const seed=seedNumber('mist-deterministic');
  for(let x=9;x<=23;x++)for(let y=22;y<=36;y++)if(Math.hypot(x-16,y-29)<8)assert.equal(terrainAt(seed,x,y).mist,false);
  for(let x=5;x<=35;x+=2)for(let y=-1;y<=27;y+=2)assert.equal(terrainAt(seed,x,y).mist,false);
  const mist=[];for(let x=-160;x<=160;x+=4)for(let y=-160;y<=160;y+=4){const tile=terrainAt(seed,x,y);assert.deepEqual(tile,terrainAt(seed,x,y));if(tile.mist){assert.equal(tile.path,false);mist.push([x,y]);}}
  assert.ok(mist.length>0);assert.equal(terrainAt(seed,16,29).mist,false);assert.equal(terrainAt(seed,16,20).mist,false);
});

test('阶段4A-Plus：视野半径、附魔有效期、同层雾区与野外隔离覆盖',()=>{
  const space={structures:[{bounds:[0,0,20,20],mistZones:[{id:'test',label:'试验浓雾',rect:[1,1,8,8],z:0}]}]},p={x:4,y:4,z:0};
  let v=visionState(space,p,[],'',{terrainMist:false});assert.equal(v.inMist,true);assert.equal(v.mistLabel,'试验浓雾');assert.equal(v.baseRadius,7.5);assert.equal(v.radius,7.5);
  assert.equal(visionState(space,{...p,z:1.8},[],'',{terrainMist:false}).inMist,true);
  v=visionState(space,{...p,z:1.81},[],'',{terrainMist:false});assert.equal(v.inMist,false);assert.equal(v.radius,18.5);
  v=visionState(space,{...p,z:-4},[],'',{terrainMist:false});assert.equal(v.underground,true);assert.equal(v.radius,11);
  assert.equal(visionState(space,{...p,x:12},[],'',{terrainMist:false}).radius,18.5);
  assert.equal(visionState({structures:[]},{x:80,y:80,z:0},[],'',{terrainMist:true}).radius,7.5);
  assert.equal(visionState({structures:[]},{x:80,y:80,z:-4},[],'',{terrainMist:true}).radius,11);
  for(const element of ELEMENTS){v=visionState(space,{...p,enchant:{element,until:11}},[],'',{time:10});const boost=['fire','lightning'].includes(element)?3:0;assert.equal(v.enchantedBoost,boost);assert.equal(v.radius,7.5+boost);}
  for(const enchant of [{element:'fire',until:10},{element:'lightning',until:9,remaining:0}])assert.equal(visionState(space,{...p,enchant},[],'',{time:10}).enchantedBoost,0);
  for(const enchant of [{element:'fire'},{element:'lightning',until:9,remaining:.1}])assert.equal(visionState(space,{...p,enchant},[],'',{time:10}).enchantedBoost,3);
  assert.equal(visionState(space,{...p,z:-4,enchant:{element:'fire',until:20}},[],'',{time:10}).radius,14);
});

test('阶段4A-Plus：敌人揭示严格遵守半径、同跨近层光源及真实墙板遮挡',()=>{
  const space={structures:[]},p={x:0,y:0,z:0},enemyAt=(x,z=0)=>dummy('vision-enemy',x,0,{z});
  const lights=[{id:'lit',kind:'beacon',x:25,y:0,z:0,active:true},{id:'dark',kind:'beacon',x:50,y:0,z:0,active:false},{id:'totem',kind:'decoy',x:50,y:0,z:0},{id:'dead',kind:'decoy',x:80,y:0,z:0,hp:0}];
  const vision=visionState(space,p,lights,'',{terrainMist:true});assert.deepEqual(vision.lights.map(l=>[l.id,l.radius]),[['lit',8.5],['totem',6.5]]);
  assert.equal(isEntityRevealed(space,p,enemyAt(7.5),vision),true);assert.equal(isEntityRevealed(space,p,enemyAt(7.501),vision),false);
  assert.equal(isEntityRevealed(space,p,enemyAt(33.5),vision),true);assert.equal(isEntityRevealed(space,p,enemyAt(33.501),vision),false);
  assert.equal(isEntityRevealed(space,p,enemyAt(56.5),vision),true);assert.equal(isEntityRevealed(space,p,enemyAt(56.501),vision),false);
  assert.equal(isEntityRevealed(space,p,enemyAt(25,2.49),vision),true);assert.equal(isEntityRevealed(space,p,enemyAt(25,2.5),vision),false);
  for(const kind of ['crate','barrel','beacon','decoy','tree','rock'])assert.equal(isEntityRevealed(space,p,{...enemyAt(100),kind},vision),true);
  assert.equal(isEntityRevealed(space,p,{...enemyAt(100),hp:0},vision),true);
  const blocked={structures:[{surfaces:[],terrainHoles:[],walls:[{rect:[2,-2,3,2],z1:0,z2:8,kind:'wall'}]}]};
  assert.equal(isEntityRevealed(blocked,p,enemyAt(5),vision),false);assert.equal(isEntityRevealed(blocked,p,enemyAt(25),vision),false);
  const floor={structures:[{walls:[],terrainHoles:[],surfaces:[{rect:[-2,-2,8,2],holes:[],z:4}]}]};
  assert.equal(isEntityRevealed(floor,p,enemyAt(5,4),{...vision,radius:30}),false);
});

test('阶段4A-Plus：真实快照隐藏敌人与静止位置，仅输出可听见的活动回响',()=>{
  const store=openStore(join(folder,'mist-snapshot.sqlite')),game=new StreamingWorld(store,{startTier:3});game.startMission('T1');const w=game.runtime;
  Object.assign(w.player,{x:100,y:100,z:0,surfaceId:'terrain'});w.time=10;
  w.space={structures:[{id:'mist-arena',bounds:[90,90,140,110],mistZones:[{label:'声波测试雾',rect:[90,90,110,110],z:0}],surfaces:[],links:[],terrainHoles:[],walls:[{rect:[99,94,101,95],z1:0,z2:4,kind:'wall'}]}]};
  w.enemies=[dummy('near',107.5,100),dummy('static',108,100),dummy('moving',109,100,{vx:.2}),dummy('winding',110,100,{windup:11}),dummy('rushing',111,100,{rush:11}),dummy('navigating',112,100,{nav:{x:1,y:0}}),dummy('edge',113,100,{vy:.2}),dummy('far',113.01,100,{vx:1}),dummy('wall',100,91,{vx:1}),dummy('lit',138.5,100),dummy('dead',140,100,{hp:0})];
  w.props=[{id:'light',kind:'beacon',x:130,y:100,z:0,active:true},{id:'crate',kind:'crate',x:140,y:100,z:4,hp:18}];
  let s=game.snapshot();assert.deepEqual(s.world.vision,s.combat.vision);assert.equal(s.world.vision.radius,7.5);
  assert.deepEqual(s.combat.enemies.map(e=>e.id),['near','lit','dead']);
  for(const id of ['static','moving','winding','rushing','navigating','edge','far','wall'])assert.equal(s.entities.some(e=>e.id===id),false);
  assert.ok(s.entities.some(e=>e.id==='crate'));assert.ok(s.entities.some(e=>e.id==='light'));
  assert.deepEqual(s.combat.mistEchoes.map(e=>[e.id,e.active,e.z]),[['moving',false,0],['winding',true,0],['rushing',true,0],['navigating',false,0],['edge',false,0]]);
  w.props.push({id:'friendly',kind:'decoy',x:109,y:100,z:0,hp:10});s=game.snapshot();assert.equal(s.combat.mistEchoes.length,0);assert.ok(s.combat.enemies.some(e=>e.id==='moving'));
});

/** 只替换画布依赖，保留真实 Three.js、建筑和敌人模型进行无头验证。 */
async function plusSceneModule(){
  const threeURL=new URL('../node_modules/three/build/three.module.js',import.meta.url).href,THREE=await import(threeURL);
  const models=modelSource(threeURL);
  const modelsURL='data:text/javascript;base64,'+Buffer.from(models).toString('base64');
  const source=sceneSource().replace("'./vendor/three/three.module.js'",JSON.stringify(threeURL)).replace("'./models.mjs'",JSON.stringify(modelsURL)).replace("import { WorldScene } from './scene.mjs';",'class WorldScene {}').replace("'/shared/space.mjs'",JSON.stringify(new URL('../src/space.mjs',import.meta.url).href));
  return {THREE,...await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))};
}

test('阶段4A-Plus：无构造函数三段墙体、棱线、壁柱与剖切封边同步',async()=>{
  const {LayerScene,THREE}=await plusSceneModule(),scene=Object.create(LayerScene.prototype),space={structures:structuresFor('trial-T3')};
  scene.buildStructure(space);assert.ok(scene.edgeGeo instanceof THREE.EdgesGeometry);
  const walls=scene.wallMeshes.filter(m=>m.userData.wall);assert.ok(walls.length>0);
  for(const m of walls){const w=m.userData.wall,d=m.userData.wallDecor,r=w.rect;assert.equal(d.cap.name,'wallCap');assert.equal(d.plinth.name,'wallPlinth');assert.equal(d.cap.scale.y,.09);assert.equal(d.plinth.scale.y,.18);assert.equal(d.cap.material.map,null);assert.equal(d.cap.scale.x,r[2]-r[0]+.06);assert.equal(d.plinth.scale.z,r[3]-r[1]+.08);assert.ok(d.edges.every(e=>e.isLineSegments&&e.geometry===scene.edgeGeo&&e.material.clippingPlanes[0]===scene.clip));if(w.kind==='wall'&&Math.max(r[2]-r[0],r[3]-r[1])>3.8)assert.ok(d.pilasters.length>0);}
  scene.state={world:{x:16,y:17,z:0}};scene.info={level:0,nearStructure:true,covered:true};scene.applyFloorView(1);
  for(const m of walls){const w=m.userData.wall,d=m.userData.wallDecor;assert.equal(d.cap.visible,m.visible);assert.equal(d.plinth.visible,m.visible);if(w.id.endsWith('ground-north'))assert.equal(m.scale.y,1.8);if(w.id.endsWith('ground-south-left'))assert.equal(m.scale.y,.92);assert.equal(d.cap.position.y,w.z1+m.scale.y+.045);for(const rib of d.pilasters){assert.equal(rib.visible,m.visible);assert.equal(rib.scale.y,m.scale.y);}}
  assert.ok(scene.mistMeshes.every(g=>g.visible===(g.userData.mistZone.z>=-2&&g.userData.mistZone.z<=scene.clipValue-.2)));
  scene.info={level:-4,nearStructure:true,covered:true};scene.state.world.z=-4;scene.applyFloorView(1);assert.ok(scene.mistMeshes.filter(g=>g.userData.mistZone.z===-4).every(g=>g.visible));assert.equal(scene.mistMeshes.find(g=>g.userData.mistZone.z===0).visible,false);
});

test('阶段4A-Plus：跨层托盘投影复用、敌人虚化恢复、暗雾与回响清理兼容无构造函数',async()=>{
  const {LayerScene,THREE,ELEMENT_COLORS}=await plusSceneModule(),scene=Object.create(LayerScene.prototype),space={structures:structuresFor('trial-outpost')};
  const p={id:'plus-render',x:22,y:28.2,z:0},e=dummy('upper-visible',22,25.8,{z:4,kind:'ranger',maxHp:32,hp:32});
  const v={inMist:true,underground:false,radius:7.5,lights:[]};
  const state={time:10,world:p,space,entities:[e],combat:{vision:v,mistEchoes:[{id:'echo',x:28,y:28,z:0,active:true}]}};
  scene.clipValue=3.3;scene.update(state);assert.equal(scene.dynamic.get(e.id).g.visible,true);const rig=scene.elevationRigs.get(e.id);assert.ok(rig);
  assert.deepEqual([rig.rim,rig.elevatedPlinth,rig.dropColumn,rig.groundRing].map(m=>m.material.opacity),[.45,.18,.15,.6]);
  assert.deepEqual(rig.elevatedPlinth.position.toArray(),[22,4.02,25.8]);assert.equal(rig.dropColumn.scale.x,.12);assert.equal(rig.dropColumn.scale.y,4);assert.deepEqual(rig.groundRing.position.toArray(),[22,.04,25.8]);
  const meshes=[];scene.dynamic.get(e.id).g.traverse(o=>{if(o.isMesh)meshes.push(o);});assert.ok(meshes.length>0);
  for(const m of meshes){assert.notEqual(m.material,m.userData.sharedMaterial);assert.equal(m.material.opacity,.32);assert.equal(m.material.transparent,true);assert.equal(m.material.userData.ghostFaded,true);}
  const originals=meshes.map(m=>[m.userData.sharedMaterial,m.userData.sharedMaterial.opacity,m.userData.sharedMaterial.transparent]);
  scene.scene.fog=new THREE.Fog(0xffffff,70,120);scene.updateVision(10);assert.equal(scene.visionShroud.material.opacity,.48);assert.equal(scene.visionShroud.scale.x,7.5*.88);assert.equal(scene.scene.fog.near,38.25);assert.equal(scene.scene.fog.far,63);assert.equal(scene.soundRipples.size,1);
  e.x+=.1;scene.update(state);assert.equal(scene.elevationRigs.get(e.id),rig);
  p.z=4;scene.update(state);assert.equal(scene.elevationRigs.size,0);for(const [i,m] of meshes.entries()){const [orig,opacity,transparent]=originals[i];assert.equal(m.material,orig);assert.equal(m.material.opacity,opacity);assert.equal(m.material.transparent,transparent);}
  p.z=0;scene.update(state);assert.equal(scene.elevationRigs.size,1);scene.clipValue=8;scene.update(state);for(const [i,m] of meshes.entries()){const [orig,opacity]=originals[i];assert.equal(m.material,orig);assert.equal(m.material.opacity,opacity);}
  scene.clipValue=3.3;e.x=16;e.y=10;scene.update(state);assert.equal(scene.dynamic.get(e.id).g.visible,false);assert.equal(scene.elevationRigs.size,0);
  // 同层图腾保持原有元素颜色与半径缩放，新增效果不改写其材质。
  scene.buildEntity=()=>new THREE.Mesh(scene.geo.cube,new THREE.MeshBasicMaterial());scene.mat=color=>new THREE.MeshBasicMaterial({color});
  state.entities=[{id:'ice',kind:'decoy',element:'ice',x:22,y:28,z:0,radius:1.2,hp:20}];state.combat.mistEchoes=[];v.inMist=false;v.underground=true;v.radius=11;
  scene.update(state);scene.updateVision(10);assert.equal(scene.soundRipples.size,0);assert.equal(scene.dynamic.has(e.id),false);assert.equal(scene.visionShroud.material.opacity,.26);assert.equal(scene.scene.fog.near,70);assert.equal(scene.scene.fog.far,120);assert.equal(scene.dynamic.get('ice').g.material.color.getHex(),ELEMENT_COLORS.ice);assert.deepEqual(scene.dynamic.get('ice').g.scale.toArray(),[4,1,4]);
  v.underground=false;scene.updateVision(10);assert.equal(scene.visionShroud.material.opacity,.06);
  state.world=null;state.entities=[];scene.update(state);assert.equal(scene.elevationRigs.size,0);assert.equal(scene.visionShroud.visible,false);
});

test('阶段4A-Plus：实际HUD、小地图及跨层点击反馈保持原战斗状态和攻击输入',async()=>{
  const app=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8'),{floorOf,floorMeta}=await plusSceneModule();
  const nodes=new Map(),callbacks=new Map(),arcs=[],dashes=[],fills=[];
  const ctx={fillRect:(...args)=>fills.push(args),strokeRect(){},beginPath(){},moveTo(){},lineTo(){},stroke(){},fill(){},save(){},restore(){},arc:(...args)=>arcs.push(args),setLineDash:dash=>dashes.push(dash)};
  const $=id=>{if(!nodes.has(id))nodes.set(id,{replaceChildren(...items){this.children=items;},getContext:()=>ctx,focus(){},addEventListener:(name,fn)=>callbacks.set(name,fn)});return nodes.get(id);};
  const document={createElement:()=>({}),querySelector:()=>({})};
  const p={x:16,y:29,z:0,focusStacks:1,focusRemaining:2,enchant:{element:'fire',remaining:4},lastCast:{element:'wind',remaining:2},comboStep:0};
  const vision={inMist:true,underground:false,radius:7.5,enchantedBoost:0,lights:[{x:12,y:5,z:0,radius:8.5},{x:14,y:6,z:0,radius:6.5},{x:14,y:6,z:4,radius:6.5}]};
  const state={world:p,combat:{player:p,vision},space:{structures:structuresFor('outpost')},entities:[]};
  const statusSource=app.slice(app.indexOf('function updateCombatStatus()'),app.indexOf('function updateDiagnostics()'));
  const update=new Function('state','$','document',statusSource+'return updateCombatStatus;')(state,$,document);update();
  assert.deepEqual($('combatStatusHud').children.map(n=>n.textContent),['剑意 ◆◇◇ 2.0s','剑魔附魔 · 炽焰 4.0s','星轨余韵 · 狂岚 2.0s','浓雾受限 · 视野 7.5m']);assert.equal($('combatStatusHud').children[3].className,'combat-badge vision');
  vision.enchantedBoost=3;vision.radius=10.5;update();assert.equal($('combatStatusHud').children[3].textContent,'附魔破雾 · 视野 10.5m');
  vision.enchantedBoost=0;vision.inMist=false;vision.underground=true;vision.radius=11;update();assert.equal($('combatStatusHud').children[3].textContent,'地底微光 · 视野 11.0m');
  vision.underground=false;update();assert.equal($('combatStatusHud').children.length,3);
  const mapSource=app.slice(app.indexOf('function drawMap()'),app.indexOf('/** 鼠标当前指向'));
  new Function('state','$','document','floorOf','floorMeta',mapSource+'drawMap();')(state,$,document,floorOf,floorMeta);
  assert.ok(dashes.some(d=>d.length===2&&d[0]===4&&d[1]===3));assert.ok(dashes.some(d=>d.length===0));
  for(const radius of [11,8.5,6.5])assert.equal(arcs.filter(a=>a[2]===radius*3.8).length,1);
  assert.ok(fills.some(f=>f[2]===8*3.8&&f[3]===9*3.8));
  const clickSource=app.slice(app.indexOf('function handleInputAction('),app.indexOf("window.addEventListener('pagehide'"));
  const messages=[],attacks=[],point={x:22,y:25.8,z:4};p.enchant=null;
  const dispatch=new Function('state','scene','event','run','postControlled','floorOf',clickSource+'return handleInputAction;')(state,{ground:()=>point},text=>messages.push(text),fn=>fn(),(kind,at)=>attacks.push([kind,at]),floorOf);
  const inputSource=readFileSync(new URL('../public/input.mjs',import.meta.url),'utf8').replace('export function','function');
  new Function('document','window',inputSource+'return createInput;')({...document,addEventListener(){}},{addEventListener(){}})({canvas:$('worldCanvas'),view:()=>({inWorld:true,paused:false}),action:dispatch,changed(){}});
  const click=()=>callbacks.get('pointerdown')({button:0,clientX:1,clientY:1});click();assert.match(messages.at(-1),/二层高处 \(2F ↑\).*普通平砍无法触及/);assert.equal(attacks.length,1);
  p.enchant={element:'ice'};click();assert.equal(messages.length,1);p.enchant=null;p.comboStep=2;click();assert.equal(messages.length,1);
  p.comboStep=0;p.z=4;point.z=0;click();assert.match(messages.at(-1),/地下低处 \(B1 ↓\)/);assert.equal(attacks.length,4);
  const textSource=app.slice(app.indexOf('    const dz=(t?.z??0)'),app.indexOf('    if(nextTargetText!==lastTargetText)'));
  const text=new Function('t','state','floorOf','floorMeta','b','const level=floorOf(state.world.z);'+textSource+'return nextTargetText;');
  p.z=0;assert.equal(text({name:'露台哨兵',z:4,hp:32},state,floorOf,floorMeta,null),'露台哨兵 · 2F 二层 ↑ (高差 +4.0m) · 32 生命');p.z=4;assert.match(text({name:'地面目标',z:0,hp:32},state,floorOf,floorMeta,null),/↓ \(高差 -4.0m\)/);
});

test('阶段4B：血蓝条保留数值文本、护盾、低血态与结构修复',()=>{
  /** 解析本函数使用的 span 树，实际执行渲染函数及节点更新。 */
  class Span {
    constructor(classes=''){this.children=[];this.classes=new Set(classes.split(' '));this.style={};this.value='';this.classList={toggle:(c,on)=>on?this.classes.add(c):this.classes.delete(c)};}
    set textContent(v){this.children=[];this.value=v;}
    get textContent(){return this.value+this.children.map(c=>c.textContent).join('');}
    set innerHTML(html){this.children=[];this.value='';const stack=[this];for(const match of html.matchAll(/<span class="([^"]+)">|<\/span>/g)){if(match[1]){const node=new Span(match[1]);stack.at(-1).children.push(node);stack.push(node);}else stack.pop();}}
    querySelector(selector){const [first,...rest]=selector.split(' '),classes=first.split('.').filter(Boolean);for(const child of this.children){if(classes.every(c=>child.classes.has(c))){if(!rest.length)return child;const found=child.querySelector(rest.join(' '));if(found)return found;}const found=child.querySelector(selector);if(found)return found;}return null;}
  }
  const source=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8'),root=new Span();
  const render=new Function('$',source.slice(source.indexOf('function renderVitals('),source.indexOf('function renderHub('))+';return renderVitals;')(()=>root);
  render({hp:30.2,maxHp:120,mana:40.9,maxMana:120,shield:18.1});
  assert.match(root.textContent,/生命 31 \/ 120/);assert.match(root.textContent,/魔力 40 \/ 120/);assert.match(root.textContent,/\+19 盾/);
  const hp=root.querySelector('.vital-fill.hp');assert.ok(hp.classes.has('is-low'));assert.equal(hp.style.width,`${31/120*100}%`);
  assert.equal(root.querySelector('.vital-fill.shield').style.width,`${19/120*100}%`);
  render({hp:200,maxHp:120,mana:-1,shield:0});assert.equal(root.querySelector('.vital-fill.hp'),hp);assert.equal(hp.style.width,'100%');assert.equal(hp.classes.has('is-low'),false);assert.equal(root.querySelector('.vital-shield').hidden,true);assert.equal(root.querySelector('.vital-fill.mana').style.width,'0%');
  root.children.pop();render({});assert.match(root.textContent,/生命 0 \/ 120/);assert.match(root.textContent,/魔力 0 \/ 120/);assert.equal(root.children.length,2);
});

test('阶段4B：零魔法首次开局、重启、已有库及默认夹具兼容',()=>{
  const store=openStore(join(folder,'empty-library.sqlite')),game=new StreamingWorld(store,{emptyLibrary:true});
  assert.equal(game.library.length,0);assert.deepEqual(store.library(),[]);assert.ok(Object.values(game.profile.state.equipped).every(v=>v===null));
  game.startMission('T1');assert.equal(game.runtime.skills.length,0);assert.equal(layeredRuntime([]).skills.length,0);
  const again=new StreamingWorld(store);assert.equal(again.library.length,0);assert.ok(Object.values(again.profile.state.equipped).every(v=>v===null));
  const defaults=new StreamingWorld(openStore(join(folder,'default-library.sqlite')));assert.ok(defaults.library.length>0);assert.equal(layeredRuntime().skills.length,2);
  store.saveLibrary(defaults.library);game.profile.state.tier=1;game.profile.setEquipped('q',defaults.library[0].id);
  const existing=new StreamingWorld(store,{emptyLibrary:true});assert.equal(existing.library.length,defaults.library.length);assert.equal(existing.profile.state.equipped.q,defaults.library[0].id);
});

test('阶段4B：剑气弧顶遵循速度、刀光连招分层渐隐、递归释放全部独占资源',async()=>{
  const {LayerScene,THREE}=await plusSceneModule(),scene=Object.create(LayerScene.prototype);
  const state={time:10,world:{id:'sword-test',x:0,y:0,z:0},space:{structures:[]},entities:[],combat:{projectiles:[],effects:[]}};
  const geometries=[],materials=[];
  for(const [i,[vx,vy]] of [[0,1],[1,0],[0,-1],[-1,0],[3,-4]].entries()){
    state.combat.projectiles.push({id:'wave'+i,tag:'sword-wave',x:i,y:0,z:1,vx,vy,until:10.65,element:'wind'});
  }
  state.combat.projectiles.push({id:'basic',team:'hero',radius:.18,damage:7,x:0,y:0,z:1,vx:0,vy:1,until:10.65});
  state.combat.effects=[{id:'slash',kind:'slash',x:0,y:0,z:0,angle:0,combo:1,until:10.45},{id:'heavy',kind:'slash',x:0,y:0,z:0,angle:Math.PI/2,combo:3,until:10.45}];
  scene.update(state);
  for(const e of state.combat.projectiles){const g=scene.spellMeshes.get(e.id);assert.equal(g.isGroup,true);assert.equal(g.children.length,4);g.updateMatrixWorld(true);const tip=new THREE.Vector3(0,0,.92).applyMatrix4(g.matrixWorld).sub(g.position).normalize();assert.ok(tip.dot(new THREE.Vector3(e.vx,0,e.vy).normalize())>.999999);
    const pos=g.children[0].geometry.attributes.position;let front=0;for(let j=0;j<pos.count;j++)front=Math.max(front,pos.getZ(j));assert.ok(Math.abs(front-.92)<1e-6);
  }
  assert.equal(scene.spellMeshes.get('slash').children.length,3);assert.equal(scene.spellMeshes.get('heavy').children.length,4);
  for(const g of scene.spellMeshes.values())g.traverse(o=>{if(o.isMesh){assert.equal(o.userData.ownGeometry,true);const a={disposed:0},b={disposed:0};o.geometry.addEventListener('dispose',()=>a.disposed++);o.material.addEventListener('dispose',()=>b.disposed++);geometries.push(a);materials.push(b);}});
  const slash=scene.spellMeshes.get('slash'),before=slash.children[0].material.opacity;state.time=10.3;scene.update(state);assert.ok(slash.children[0].material.opacity<before);assert.ok(slash.children[0].scale.x>1);
  state.combat={};scene.update(state);assert.equal(scene.spellMeshes.size,0);assert.ok(geometries.every(g=>g.disposed===1));assert.ok(materials.every(m=>m.disposed===1));
});

test('阶段4B：前庭提前剖切，地上隐藏地下各层网格并保留坡道，地下及楼梯恢复',async()=>{
  const {LayerScene,floorInfo,wallFloor}=await plusSceneModule(),scene=Object.create(LayerScene.prototype),space={structures:structuresFor('trial-T3')};scene.buildStructure(space);
  const bounds=space.structures[0].bounds;assert.equal(floorInfo(space,{x:(bounds[0]+bounds[2])/2,y:bounds[3]+4,z:0}).nearStructure,true);
  const basement=scene.surfaceMeshes.filter(m=>m.userData.surface.z<-2&&m.userData.surface.zEnd===undefined),walls=scene.wallMeshes.filter(m=>m.userData.wall&&wallFloor(m.userData.wall)===-4),ramps=scene.surfaceMeshes.filter(m=>m.userData.surface.zEnd!==undefined&&Math.min(m.userData.surface.z,m.userData.surface.zEnd)===-4),mist=scene.mistMeshes.filter(m=>m.userData.mistZone.z<-2);
  assert.ok(basement.length&&walls.length&&ramps.length&&mist.length);
  for(const level of [0,4,-4,0]){
    scene.state={world:{x:16,y:17,z:level}};scene.info={level,nearStructure:true,covered:true,stair:level===0&&scene.viewLevel===-4?{from:-4,to:0}:null};scene.applyFloorView(1);
    const hidden=level>=0&&!scene.info.stair;
    for(const m of [...basement,...walls,...mist])assert.equal(m.visible,!hidden);
    for(const m of walls){assert.equal(m.userData.wallDecor.cap.visible,!hidden);assert.equal(m.userData.wallDecor.plinth.visible,!hidden);}
    assert.ok(ramps.every(m=>m.visible));
    for(const m of scene.decorGroups.filter(m=>m.userData.decor.z<-2))assert.equal(m.visible,!hidden);
    for(const m of scene.wallMeshes.filter(m=>m.userData.edge?.z<-2))assert.equal(m.visible,!hidden);
    for(const m of scene.wallMeshes.filter(m=>m.userData.sign?.z<-2))assert.equal(m.visible,!hidden);
  }
});

test('遗迹地下模式、楼梯井角落补底、通高井壁保留与奇数地形洞口裁剪',async()=>{
  const {LayerScene,THREE,floorInfo,wallFloor}=await plusSceneModule();
  const structures=structuresFor('greywood-21847',{version:'greywood-layers-4',worldKind:'persistent'});
  const aqueduct=structures.find(s=>s.id==='ruin-aqueduct');
  assert.ok(aqueduct,'应存在 ruin-aqueduct 遗迹');
  const space={structures};
  // 1) 无屋顶的地下遗迹房间（如 canal/core）在 B1 仍应进入 underground 模式
  assert.equal(floorInfo(space,{x:-76,y:-2,z:-4}).underground,true);
  assert.equal(floorInfo(space,{x:-76,y:29,z:-4}).underground,true);
  // 露天沉池（basin/pool）保持非 underground，不隐藏地表视野
  const openBasinSpace={structures:[{
    id:'open-basin-test',bounds:[0,0,12,12],terrainHoles:[[0,0,12,12]],walls:[],links:[],
    surfaces:[{id:'pool',label:'井底清泉',layer:'basin',rect:[0,0,12,12],z:-4,holes:[],walkable:true}],
  }]};
  assert.equal(floorInfo(openBasinSpace,{x:6,y:6,z:-4}).underground,false);

  // 2) 楼梯井角落下方无 B1 地板时也应铺设 pitWellFloor，且 terrainHoles 非地板区铺设 pitWellBase
  const scene=Object.create(LayerScene.prototype);
  scene.buildStructure(space);
  const hasCornerPitFloor=scene.pitFloorMeshes.some(m=>Math.abs(m.position.x-(-58))<10&&Math.abs(m.position.z-(-2))<6&&m.position.x>-68&&m.position.x<-47);
  assert.ok(hasCornerPitFloor,'楼梯井区域应生成完整 pitWellFloor');
  assert.ok(scene.pitBaseMeshes.length>0,'应生成 pitWellBase 补底网格覆盖楼梯间非 B1 地板区');
  const stairFullWalls=scene.wallMeshes.filter(m=>m.userData.wall&&m.userData.wall.id.startsWith('ruin-aqueduct:stair:')&&m.userData.wall.z2>0.5);
  assert.ok(stairFullWalls.length>0,'楼梯井应存在跨层通高围墙');

  // 1F 时：隐藏纯地下墙，保留通高楼梯井壁且墙顶压至 1F 剖切高度；pitFloor 可见、pitBase 隐藏
  scene.state={world:{x:-49,y:7,z:0},space};
  scene.info=floorInfo(space,{x:-49,y:7,z:0});
  scene.applyFloorView(1);
  assert.ok(stairFullWalls.every(m=>m.visible),'1F 应保留通高楼梯井壁');
  assert.ok(stairFullWalls.every(m=>Math.abs(m.position.y+m.scale.y/2-1.80)<0.05),'1F 通高井壁顶高应齐平 1F 剖切面');
  const pureBasementWalls=scene.wallMeshes.filter(m=>m.userData.wall&&wallFloor(m.userData.wall)===-4&&m.userData.wall.z2<=0.5);
  assert.ok(pureBasementWalls.length>0&&pureBasementWalls.every(m=>!m.visible),'1F 应隐藏纯地下墙');
  assert.ok(scene.pitFloorMeshes.every(m=>m.visible),'1F 应显示 pitFloorMeshes');
  assert.ok(scene.pitBaseMeshes.every(m=>!m.visible),'1F 应隐藏 pitBaseMeshes');

  // B1 时：pitFloor 隐藏、pitBase 显示（零空白底板，且不与 B1 地板重叠）
  scene.state={world:{x:-76,y:-2,z:-4},space};
  scene.info=floorInfo(space,{x:-76,y:-2,z:-4});
  assert.equal(scene.info.underground,true);
  scene.applyFloorView(1);
  assert.ok(scene.pitFloorMeshes.every(m=>!m.visible),'B1 应隐藏 pitFloorMeshes');
  assert.ok(scene.pitBaseMeshes.every(m=>m.visible),'B1 应显示 pitBaseMeshes');

  // 3) terrain() 对奇数边界洞口 [-69,-6,-47,12] 裁剪后，洞外 1m 带（x∈[-47,-46]）不应被整格挖空
  const baseProto=Object.getPrototypeOf(LayerScene.prototype);
  const prevTerrain=baseProto.terrain;
  baseProto.terrain=function(chunk){
    const positions=[],colors=[],normals=[],paving=[],biomeWeight=[],biomeSurface=[],indices=[];
    const nx=13,ny=12,cx=chunk.cx*32,cy=chunk.cy*32;
    for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){
      const x=-70+i*2,y=-8+j*2;
      positions.push(x-cx,0,y-cy);
      colors.push(0.4,0.5,0.3);
      normals.push(0,1,0);
      paving.push(0);
      biomeWeight.push(1,0,0,0);
      biomeSurface.push(1);
    }
    for(let j=0;j<ny-1;j++)for(let i=0;i<nx-1;i++){
      const a=j*nx+i,b=a+1,c=a+nx,d=c+1;
      indices.push(a,c,b,b,c,d);
    }
    const geo=new THREE.BufferGeometry();
    geo.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
    geo.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
    geo.setAttribute('normal',new THREE.Float32BufferAttribute(normals,3));
    geo.setAttribute('paving',new THREE.Float32BufferAttribute(paving,1));
    geo.setAttribute('biomeWeight',new THREE.Float32BufferAttribute(biomeWeight,4));
    geo.setAttribute('biomeSurface',new THREE.Float32BufferAttribute(biomeSurface,1));
    geo.setIndex(indices);
    return new THREE.Mesh(geo,new THREE.MeshBasicMaterial());
  };
  let mesh;
  try{
    mesh=scene.terrain({cx:-2,cy:0},'greywood-21847',{version:'greywood-layers-4',worldKind:'persistent'});
  }finally{
    if(prevTerrain===undefined)delete baseProto.terrain;else baseProto.terrain=prevTerrain;
  }
  const pos=mesh.geometry.attributes.position,idx=mesh.geometry.index.array;
  const col=mesh.geometry.attributes.color,norm=mesh.geometry.attributes.normal;
  const pav=mesh.geometry.attributes.paving,bw=mesh.geometry.attributes.biomeWeight,bs=mesh.geometry.attributes.biomeSurface;
  assert.equal(col.count,pos.count);
  assert.equal(norm.count,pos.count);
  assert.equal(pav.count,pos.count);
  assert.equal(bw.count,pos.count);
  assert.equal(bs.count,pos.count);
  const cx=-64,cy=0;
  let hasOuterStrip=false,hasInsideHole=false;
  for(let i=0;i<idx.length;i+=3){
    const xs=[0,1,2].map(k=>pos.getX(idx[i+k])+cx),ys=[0,1,2].map(k=>pos.getZ(idx[i+k])+cy);
    const mx=(xs[0]+xs[1]+xs[2])/3,my=(ys[0]+ys[1]+ys[2])/3;
    if(mx>-46.9&&mx<-46.05&&my>11.05&&my<12.95)hasOuterStrip=true;
    if(mx>-68.9&&mx<-47.1&&my>-5.9&&my<11.9)hasInsideHole=true;
  }
  assert.equal(hasInsideHole,false,'洞口内部不应残留地形三角形');
  assert.equal(hasOuterStrip,true,'洞口奇数边界外侧 1m 地表带不应被误挖空');
});

test('阶段4C：剑气整备模块 Lv.0/1/2 与 3D 世界初始零左键火弹/剑气',()=>{
  const game=new StreamingWorld(openStore(join(folder,'phase4c-swordwave.sqlite')),{emptyLibrary:true});
  game.setDifficulty('standard');
  assert.equal(game.profile.state.upgrades.swordWave,undefined);
  assert.equal(game.profile.bonuses().swordWaveLevel,0);
  game.startMission('T1');
  const w=game.runtime,p=w.player;
  assert.equal(p.upgrades?.swordWave||0,0);
  // Lv.0 时即使连续三段连招、附魔或指向远处明确目标，3D 空间内也不释放火弹或剑气。
  w.enemies=[dummy('far-dummy',p.x+6,p.y,{surfaceId:p.surfaceId,layer:p.layer})];
  w.props=[];
  const baseMana=p.mana;
  p.enchant={element:'fire',until:10};
  for(let i=0;i<3;i++){
    w.time=i*.5;
    swordAttack(w,{targetX:p.x+6,targetY:p.y,targetZ:0,targetId:'far-dummy'});
    assert.equal(w.projectiles.length,0);
  }
  assert.equal(p.comboStep,3);
  assert.equal(p.mana,baseMana);

  // 返营强化 Lv.1：开放三段穿透剑气，多层左键不再发射远距火弹。
  game.camp();
  game.profile.grant({salvage:45},'salvage','阶段4C剑气整备材料');
  const lv1=game.upgrade('swordWave');
  assert.equal(lv1.level,1);
  assert.equal(game.profile.bonuses().swordWaveLevel,1);
  assert.equal(game.profile.state.salvage,30);
  game.startMission('T1');
  const w1=game.runtime;w1.enemies=[];w1.props=[];
  w1.player.enchant={element:'ice',until:10};
  swordAttack(w1,{targetX:w1.player.x+8,targetY:w1.player.y,targetZ:0});
  assert.equal(w1.projectiles.length,0);
  w1.time=.5;swordAttack(w1,{targetX:w1.player.x+8,targetY:w1.player.y,targetZ:0});
  assert.equal(w1.projectiles.length,0);
  w1.time=1.0;swordAttack(w1,{targetX:w1.player.x+8,targetY:w1.player.y,targetZ:0});
  assert.equal(w1.projectiles.filter(b=>b.tag==='sword-wave').length,1);
  w1.time=1.5;swordAttack(w1,{targetX:w1.player.x+8,targetY:w1.player.y,targetZ:0,targetId:'far'});
  assert.equal(w1.projectiles.filter(b=>b.tag!=='sword-wave').length,0);

  // 强化至 Lv.2（满级后继续升级拦截），带附魔第 1 段轻击也可斩出元素剑气。
  const lv2=game.upgrade('swordWave');
  assert.equal(lv2.level,2);
  assert.throws(()=>game.upgrade('swordWave'),/已达最高等级/);
  w1.projectiles=[];w1.time=2.5;w1.player.comboStep=0;w1.player.enchant={element:'lightning',until:10};
  swordAttack(w1,{targetX:w1.player.x+8,targetY:w1.player.y,targetZ:0});
  const enchantWave=w1.projectiles.find(b=>b.tag==='sword-wave');
  assert.ok(enchantWave);
  assert.equal(enchantWave.element,'lightning');
});


test('护甲减免近战且固定物件不被推走，过载法术直接破除过载护甲',()=>{
  const w=arena();w.enemies=[dummy('warded',12,10,{ward:'magic',stunUntil:10})];w.props=[{id:'crate',kind:'crate',x:11,y:10,z:0,hp:40,maxHp:40},{id:'device',kind:'beacon',x:12,y:10,z:0}];
  swordAttack(w,{targetX:12,targetY:10});assert.equal(w.enemies[0].hp,500-.25*WEAPONS.balanced.damage);assert.equal(w.enemies[0].x,12);assert.equal(w.props[0].x,11);assert.equal(w.props[1].hp,undefined);
  w.enemies=[dummy('overcharge',12,10,{ward:'overcharge',elite:true})];
  equip(w,spell([{type:'burst',x:12,y:10,radius:.3,damage:1,element:'wind'}]));cast(w,'q',{x:1,y:0},{overcharged:true});
  assert.equal(w.enemies[0].ward,null);assert.ok(w.journal.some(n=>n.text.includes('护甲已被击碎')));
});

test('阶段4C：叠加型迷雾侵蚀槽在高危雾区累积、降低回魔与攻速及净化消退',()=>{
  const game=new StreamingWorld(openStore(join(folder,'phase4c-mist.sqlite')),{startTier:2});
  // T1 普通赤砂轻雾不叠加侵蚀槽。
  game.startMission('T1');
  const w1=game.runtime;
  Object.assign(w1.player,{x:9,y:12,z:0,surfaceId:'hall',layer:'ground'});
  advance(w1,1);
  assert.equal(w1.player.mistCorrosion,0);

  // T2 地下沉降寒雾属于高危侵蚀雾区，持续累积并影响回魔与挥剑冷却。
  game.camp();
  game.startMission('T2');
  const w=game.runtime,p=w.player;
  w.enemies=[];
  Object.assign(p,{x:20,y:12,z:-4,surfaceId:'basement',layer:'basement',mana:20,maxMana:120,mistCorrosion:0});
  const vCold=visionState(w.space,p,w.props,w.seed,{time:w.time});
  assert.equal(vCold.corrosiveMist,true);
  advance(w,1.5);
  assert.ok(p.mistCorrosion>20);

  // 验证 Stage 1 (>=30) 与 Stage 2 (>=70) 的回魔倍率、挥剑冷却延长及视野收缩。
  const checkStep=(corrosion,expectedFactor,expectedRegen)=>{
    Object.assign(p,{mistCorrosion:corrosion,mana:20,cooldowns:{}});
    const t0=w.time;
    swordAttack(w,{targetX:p.x+2,targetY:p.y,targetZ:p.z});
    assert.ok(Math.abs((p.cooldowns.melee-t0)-WEAPONS[p.weapon].cooldown*expectedFactor)<1e-6);
    const beforeMana=p.mana;
    stepWorld(w,{},.1);
    const actualDelta=p.mana-beforeMana;
    assert.ok(Math.abs(actualDelta-.1*2.2*expectedRegen)<.02);
  };
  checkStep(40,1.2,.65);
  const vStage2=visionState(w.space,{...p,mistCorrosion:80},w.props,w.seed,{time:w.time});
  assert.equal(vStage2.radius,6);
  checkStep(80,1.35,.35);
  assert.equal(combatStatus(w).corrosionStage,2);

  // 施放风/火法术立减 35 点，或靠近已点亮信标形成净化圈快速消退。
  const windSkill=game.recordSkill({id:'phase4c-wind',name:'驱雾微风',description:'风系爆发驱散迷雾侵蚀',manaCost:8,cooldown:.5,duration:.5,spaceVersion:2,source:"function step(v,e,m){return {ops:e.type==='cast'?[{type:'burst',x:v.target.x,y:v.target.y,radius:1.2,damage:5,element:'wind'}]:[],memory:m}}"});
  game.equip(windSkill.id,'q');
  w.player.mistCorrosion=60;w.player.mana=100;
  game.cast('q',{x:w.player.x+1,y:w.player.y,z:w.player.z,surfaceId:w.player.surfaceId});
  assert.equal(w.player.mistCorrosion,25);

  const b=w.props.find(pr=>pr.kind==='beacon'&&Math.abs((pr.z??0)+4)<1);
  if(b){b.x=20;b.y=12;b.z=-4;b.active=true;}
  else w.props.push({id:'purify-beacon',kind:'beacon',x:20,y:12,z:-4,active:true});
  const vPurified=visionState(w.space,w.player,w.props,w.seed,{time:w.time});
  assert.equal(vPurified.purified,true);
  assert.equal(vPurified.corrosiveMist,false);
  advance(w,1);
  assert.equal(w.player.mistCorrosion,0);
});


test('侵蚀 HUD 随数值出现并归零恢复',()=>{
  class Span {
    constructor(classes=''){this.children=[];this.classes=new Set(classes.split(' '));this.style={};this.value='';this.classList={toggle:(c,on)=>on?this.classes.add(c):this.classes.delete(c)};}
    set textContent(v){this.children=[];this.value=v;}
    get textContent(){return this.value+this.children.map(c=>c.textContent).join('');}
    set innerHTML(html){this.children=[];this.value='';const stack=[this];for(const match of html.matchAll(/<span class="([^"]+)">|<\/span>/g)){if(match[1]){const node=new Span(match[1]);stack.at(-1).children.push(node);stack.push(node);}else stack.pop();}}
    querySelector(selector){const [first,...rest]=selector.split(' '),classes=first.split('.').filter(Boolean);for(const child of this.children){if(classes.every(c=>child.classes.has(c))){if(!rest.length)return child;const found=child.querySelector(rest.join(' '));if(found)return found;}const found=child.querySelector(selector);if(found)return found;}return null;}
  }
  const appSource=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8'),root=new Span();
  const render=new Function('$',appSource.slice(appSource.indexOf('function renderVitals('),appSource.indexOf('function renderHub('))+';return renderVitals;')(()=>root);
  render({hp:90,maxHp:120,mana:80,maxMana:120,shield:0,mistCorrosion:0});
  assert.equal(root.children.length,2);
  render({hp:90,maxHp:120,mana:80,maxMana:120,shield:0,mistCorrosion:75});
  assert.equal(root.children.length,3);
  assert.match(root.textContent,/侵蚀 75%/);
  assert.equal(root.querySelector('.vital-fill.corrosion').style.width,'75%');
});
