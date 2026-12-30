import { enableCombatTelemetry, resetCombatTelemetry, resetRoomTelemetry, projectCombatTelemetry } from './combat-telemetry.mjs';
import { buildRefactoredSpell, normalizeLineage } from './spell-refactor.mjs';
import { inspectionReady, recordInspection, runInspectionTask, cancelOwnerInspections } from './inspection-adapter.mjs';
import { frozenCopy } from './public-state.mjs';
import { markMilestone, teachingBlocker } from './progression.mjs';
import { randomUUID, dirnameCompat } from './crypto-compat.mjs';
import { advanceMovement, mobilityDefaults } from './movement.mjs';
import { withInspector } from './inspector.mjs';
import { GENERATOR_VERSION,GENERATOR_VERSION_V2,GENERATOR_VERSION_V3,GENERATOR_VERSION_V4,isV3Plus,generateChunk,structuresFor,normalizeWorldModifiers,surveyWatchtower,chunkAt,chunkKey,CHUNK_SIZE,LOAD_RADIUS,seedNumber } from './generator.mjs';
import { BIOME_ECOLOGY_SYSTEM_ID, registerBiomeEcologySystem } from './biome-ecology.mjs';
import { ABYSS_SYSTEM_ID, registerAbyssSystem, createAbyssMission, abyssStructure, abyssChunk, abyssInteraction,
  abyssCombatTuning, restoreAbyssBoons, mergeAbyssBoons, stepAbyssSpiral, activateAbyss, chooseAbyssBoon,
  abyssBoonCards, abyssMutationCards, syncAbyssDomainLaws, abyssRerollCost, rerollAbyssBoons, grantShield, prepareAbyssEventEnemy } from './abyss-spiral.mjs';
import { createGauntletMission, gauntletStructure, gauntletChunk, gauntletInteraction, stepGauntlet, activateGauntlet } from './raid-gauntlet.mjs';
import { ensurePendingEvent, resolveRogueEventChoice, projectPendingEvent } from './rogue-events.mjs';
import { chestReward, chestRewardMessage, siteInteraction, useFieldSite, batheInSpring } from './field-sites.mjs';
import { keyAt } from './chunk-key.mjs';
import { visible,isSolidObstacle,supportNear,visionState,isEntityRevealed } from './space.mjs';
import { makeWorld,stepWorld,entityCastSources,equip,cast,copy,clearAbilityStatuses,combatStatus,resolveSkillElement,triggerDash,damage,swordAttack,note,fx,DT } from '../world.mjs';
import { placeStructure } from './structures.mjs';
import { fireMonsterBolt } from './enemy-primitives.mjs';
import { clearRunSpellStacks, getBuffPower, getHeroStacks, observedHeroBuffs } from './hero-buffs.mjs';
import { compileCheckAbility, hasQuickJSInstance } from '../ability.mjs';
import { decodeSpellShareCode, normalizeSharedSpell } from './spell-share.mjs';
import { computeRelicSetBonuses } from './relic-sets.mjs';
import { projectBossSnapshot } from './abyss-boss-phases.mjs';
import { RELIC_CATALOG, RELIC_SCHOOLS, RELIC_RARITIES, FOURTH_SLOT_UNLOCK_COUNT } from './relics.mjs';
import { RELIC_EFFECTS_SYSTEM_ID, registerRelicEffectsSystem, relicFieldEffects, relicChargeStatus, clearUnequippedFields } from './relic-effects.mjs';
import { TRIAL_MANUALS, steleInteraction, borrowTrialManual, descentInteraction, activateDescentDraft, manualGateInteraction, openManualGate, stepTrialFeatures, onTrialDamage } from './trial-manuals.mjs';
import { Profile } from './profile.mjs';
import { DIFFICULTIES,scaleReward,ECONOMY,tierInfo,ALL_SLOTS,unlockedSlots,spellTier,slotLockMessage } from './economy.mjs';
import { MISSIONS,isMission,missionState,nodeOf,nodeName,resolveRaidNode,shouldForceCampLegacyRaid,hubEntries,worldKindFor,chunkOptionsForWorld } from './missions.mjs';
import { isEnemyKind, isDynamicKind, isStaticObstacleKind } from './entity-kinds.mjs';
import { emitWorldEnter, emitWorldCamp, emitChunkLoad, emitChunkUnload, emitBeaconLit, checkBeaconGate, resolveInteractPriority, collectMissionOverlays, listSimSystems } from './sim-hooks.mjs';
import { inspectChipCompatibility, inspectionKey } from './caster.mjs';
import { registerCompanionsSystem, syncCompanionsOnEnter, stepCompanions, reviveCompanion, companionInteractPriority, applyCompanionVariant } from './companions.mjs';
import { registerMechanismsSystem, stepMechanisms, plantTotemOnPad } from './mechanisms.mjs';
import { registerModifiersSystem, computeStaticModifiers, evaluateZoneModifiers } from './modifiers.mjs';
import { EVOLUTION_SYSTEM_ID, registerEvolutionSystem } from './evolution.mjs';
import { ENCOUNTER_SYSTEM_ID, registerEncountersSystem, triggerChallengeChest, restoreEncounterGuards } from './encounters.mjs';
import { MONSTER_AFFIXES_SYSTEM_ID, registerMonsterAffixesSystem, tuneMonster, removeExpiredSummons, shieldFaces } from './monster-affixes.mjs';
import { NEMESIS_SYSTEM_ID, registerNemesisSystem, flushNemesisCodex, markNonBlockingNemesis } from './nemesis.mjs';

/** 幂等注册奇观、巡修员、语义机关、演化、遭遇与宿敌模拟系统，供真实服务与全链路测试调用。 */
export function registerWorldSystems(){
  const registered=new Set(listSimSystems().map(s=>s.id));
  if(!registered.has(RELIC_EFFECTS_SYSTEM_ID))registerRelicEffectsSystem();
  if(!registered.has('modifiers'))registerModifiersSystem();
  if(!registered.has('companions'))registerCompanionsSystem();
  // 试炼机关沿用机关系统的扣血通知，模拟沙箱仍共用原注册表。
  const mechanisms=listSimSystems().find(s=>s.id==='mechanisms')??registerMechanismsSystem();
  mechanisms.onDamage??=(w,target,amount,source)=>{
    // 靶场锁血模式下在 emitSimDamage 阶段立即回满，避免单帧多段/爆发伤害跌至 0 后污染 settledDeaths、击杀计数或清掉持续状态。
    if(w.mission?.kind==='range'&&target?.rangeDummy&&w.mission.rangeOptions?.immortal!==false&&target.hp<Math.max(2,target.maxHp*0.5)){
      const refill=target.maxHp-target.hp;
      target.hp=target.maxHp;
      const tracked=w.mission.dummyHp??={};
      if(Number.isFinite(tracked[target.id]))tracked[target.id]+=refill;
      else tracked[target.id]=target.maxHp+Math.max(0,target.shield||0);
      return;
    }
    // 导雷桩是机关，普通攻击不能提前拆掉唯一的开门触点。
    if(w.mission?.id==='T1'&&target.kind==='lightning-rod'&&!target.active&&source?.element!=='lightning')
      target.hp=target.maxHp??target.hp;
    // T3 对岸靶卫只能由折射棱镜光束击破，避免抛物弹跳过棱镜教学。
    if(w.mission?.id==='T3'&&target.prismTarget&&source?.kind!=='refract-beam'){
      target.hp=target.maxHp??Math.max(target.hp,24);
      if(!(target.hintUntil>w.time)){target.hintUntil=w.time+2;note(w,'对岸靶卫受折射屏障保护，请先射击断层中间的「折射棱镜」！','combat');}
      return;
    }
    // T3 中转过载卫在护甲未破前保底留血，确保玩家通过三层把控瞬发或长按过载破甲。
    if(w.mission?.id==='T3'&&target.ward==='overcharge'&&amount>0){
      if(target.hp<15)target.hp=15;
      if(!(target.hintUntil>w.time)){
        target.hintUntil=w.time+1.8;
        note(w,w.player?.focusStacks>=3?'已叠满 3 层「把控」！按任意法术键（Q/E/1–4/V）立即瞬发过载破甲！':'【过载试炼】挥剑击中守卫叠满 3 层「把控」瞬发过载，或长按法术键 0.55 秒蓄力破甲。','combat');
      }
    }
    // 坠落致死也由战斗引擎结算击杀和掉落。
    if(w.mission?.id==='T2'&&target.fallOutKill&&source?.kind==='fall'&&amount>0&&target.hp>0)
      damage(w,target,target.hp,{team:'environment'});
    onTrialDamage(w,target,amount,source);
  };
  if(!registered.has(EVOLUTION_SYSTEM_ID))registerEvolutionSystem();
  if(!registered.has(ENCOUNTER_SYSTEM_ID))registerEncountersSystem();
  if(!registered.has(MONSTER_AFFIXES_SYSTEM_ID))registerMonsterAffixesSystem();
  if(!registered.has(NEMESIS_SYSTEM_ID))registerNemesisSystem();
  if(!registered.has(ABYSS_SYSTEM_ID))registerAbyssSystem();
  if(!registered.has(BIOME_ECOLOGY_SYSTEM_ID))registerBiomeEcologySystem();
}
const arrays=['active','projectiles','fields','effects','drops'];
const enemy=e=>isEnemyKind(e.kind);
const dynamic=e=>isDynamicKind(e.kind);
const instanceStructure=m=>m?.abyss?abyssStructure(m):m?.gauntlet?gauntletStructure(m):null;
const instanceInteraction=(w,e,tier=w?.player?.tier??0)=>w.mission?.abyss?abyssInteraction(e):gauntletInteraction(e,w,tier);
/** 格式化实得研究点与残骸材料播报，T4 自动跳过研究点 +0。 */
function formatGrantedReward(reward = {}) {
  const parts = [];
  if (reward?.rp > 0) parts.push(`研究点 +${reward.rp}`);
  if (reward?.salvage > 0) parts.push(`残骸材料 +${reward.salvage}`);
  return parts.join('，');
}
const debuffTimers=[
  ['burn','灼烧','fire','持续受到火焰伤害'],
  ['chill','冰缓','ice','移动与行动速度降低'],
  ['freeze','冻结','ice','无法移动或行动'],
  ['root','缠绕定身','plant','无法移动'],
  ['stun','眩晕','lightning','无法行动与施法'],
  ['shadow','暗影蚀痕','shadow','受到伤害提高 25%'],
  ['shock','感电','lightning','雷系易伤与传导受击'],
];

/** 在快照层汇总界面减益，保持底层 combatStatus() 的法术观察契约和 21 条 Trace 哈希稳定。 */
function playerDebuffs(w,vision){
  const {player:p,time}=w,debuffs=new Map();
  const add=(key,label,element,until,effect)=>{
    if(!Number.isFinite(until)||until<=time||debuffs.has(key))return;
    const remaining=+(until-time).toFixed(2);
    if(remaining>0)debuffs.set(key,{key,label,element,until,remaining,effect});
  };
  for(const [key,label,element,effect] of debuffTimers)add(key,label,element,p[key+'Until'],effect);
  for(const s of p.statuses||[]){
    if(s.beneficial===true)continue;
    add(s.key||s.id||'status',s.label||'持续负面状态',s.element||'neutral',s.until,
      s.dps>0?'持续扣血':(s.effect||'持续减益'));
  }
  if(vision?.corrosiveMist)
    add('corrosive-mist',vision.mistLabel||'蚀骨紫瘴','shadow',time+1,'侵蚀值持续累积，降低魔力回复');
  const zone=p.zone;
  if(zone?.moveSpeedScale<1||zone?.manaRegenScale<1){
    const anomaly=zone.activeAnomalies?.find(a=>a.kind!=='gale-rift'&&a.kind!=='mana-cluster');
    if(anomaly||!zone.activeAnomalies?.length)
      add('zone-debuff',anomaly?.label||'区域减益','plant',time+1,'移动与魔力回复受阻');
  }
  return [...debuffs.values()];
}

function stepInstance(game){
  const w=game.runtime;
  if(w.paused||w.defeated)return;
  if(w.mission?.abyss)stepAbyssSpiral(game);
  else if(w.mission?.gauntlet)stepGauntlet(game);
}
let defaultLibrary = [];
let defaultSeedSpells = [];
const starterSpellIds = new Set();

export function setWorldFixtures({ library, seedSpells } = {}) {
  if (library !== undefined && !Array.isArray(library)) throw new TypeError('默认法术库必须是数组');
  if (seedSpells !== undefined && !Array.isArray(seedSpells)) throw new TypeError('种子法术必须是数组');
  const nextLibrary = library === undefined ? defaultLibrary : structuredClone(library);
  const nextSeeds = seedSpells === undefined ? defaultSeedSpells : structuredClone(seedSpells);
  defaultLibrary = nextLibrary;
  defaultSeedSpells = nextSeeds;
  starterSpellIds.clear();
  for (const skill of defaultLibrary) starterSpellIds.add(skill.id);
  for (const skill of defaultSeedSpells) starterSpellIds.add(skill.id);
}

export function getWorldFixtures() {
  return structuredClone({ library: defaultLibrary, seedSpells: defaultSeedSpells });
}

if (typeof process !== 'undefined' && Boolean(process.versions?.node)) {
  const fsSpec = 'node:' + 'fs';
  const { readFileSync } = await import(fsSpec);
  setWorldFixtures({
    library: JSON.parse(readFileSync(new URL('../fixtures/library.json', import.meta.url), 'utf8')),
    seedSpells: JSON.parse(readFileSync(new URL('../fixtures/seed-spells.json', import.meta.url), 'utf8')),
  });
}

const isStoreOpen = store => store?.isOpen !== undefined ? Boolean(store.isOpen) : store?.db?.isOpen !== false;

function supplyPlantTotem(library) {
  const plant = defaultSeedSpells.find(skill => skill.id === 'seed-plant');
  if (!plant) return false;
  if (library.some(skill => skill.source === plant.source)) return false;
  for (const skill of library.filter(skill => skill.source?.includes('decoy'))) {
    // 重铸法术可能产生其他元素，只有存活的植物图腾能压住机关。
    const probe = layeredRuntime([]);
    probe.skills = [{ ...skill, slot: 'q' }];
    const p = probe.player;
    try {
      cast(probe, 'q', { x: 0, y: 1, targetX: p.x, targetY: p.y + 2, targetZ: p.z });
      for (let i = 0; i <= Math.ceil(Math.min(skill.duration, 16) / .05); i++) {
        if (probe.props.some(e => e.kind === 'decoy' && e.element === 'plant' && e.hp > 0)) return false;
        if (!probe.active.length) break;
        stepWorld(probe, {}, .05);
      }
    } catch { /* 旧法术无法运行时仍需补发基础图腾。 */ }
  }
  // 玩家可能已用原编号重铸过种子法术。
  let id = plant.id;
  while (library.some(skill => skill.id === id)) id += '-base';
  library.push({ ...structuredClone(plant), id });
  return true;
}
/** 递归平移绝对时间戳；记忆由虚拟时钟负责，导航缓存不参与恢复。 */
function shiftTimeSuffixes(obj,dt,visited=new WeakSet()){
  if(!obj||typeof obj!=='object'||visited.has(obj))return;
  visited.add(obj);
  for(const [key,value] of Object.entries(obj)){
    if(key==='nav'||key==='memory'||value==null)continue;
    if(/(?:Until|At|LastTick)$/.test(key)&&typeof value==='number'){
      if(!Number.isFinite(value))throw new Error(`休眠计时字段 ${key} 必须是有限数字或 null`);
      // startedAt 的零值也是有效起点；其余到期戳的零值表示尚未触发。
      if(value>0||key==='startedAt')obj[key]=value+dt;
    }else if(typeof value==='object')shiftTimeSuffixes(value,dt,visited);
  }
}
/** 休眠区块恢复时平移实体及技能时钟，避免离线推进。 */
const shiftTimes=(item,dt)=>{
  if(Number.isFinite(item.start))item.start+=dt;
  for(const key of ['until','cooldown','windup','rush','invulnerable','lastTick'])if(Number.isFinite(item[key])&&item[key]>0)item[key]+=dt;
  // startedAt 统一由后缀扫描处理，避免重复平移；状态结算的零时刻仍需保留。
  for(const s of item.statuses||[])for(const key of ['until','lastTick'])if(Number.isFinite(s[key]))s[key]+=dt;
  shiftTimeSuffixes(item,dt);
  if(item.memory&&dt)item.timeOffset=(item.timeOffset||0)+dt;
  delete item.nav;
};
export function layeredRuntime(library=structuredClone(defaultLibrary),options={}){
  const w=makeWorld();
  const seed=options.seed??'trial';
  const worldOptions=options.world?chunkOptionsForWorld(options.world):(options.worldKind||options.version?{version:options.version||GENERATOR_VERSION,worldKind:options.worldKind??worldKindFor(seed),blueprintRev:options.blueprintRev??1}:null);
  const structures=options.deferStructures?[]:worldOptions?structuresFor(seed,{...worldOptions,...(options.blueprint?{blueprint:options.blueprint}:{}) }):structuresFor('trial');
  Object.assign(w,{paused:false,tacticalPaused:false,started:true,mission:null,space:{version:2,structures},grid:{width:100000,height:100000,walls:[]},enemies:[],props:[],items:[],drops:[],journal:[],explored:[],distance:0});
  Object.assign(w.player,{x:16,y:29,z:0,surfaceId:'terrain',layer:'ground',tier:2,hp:120,maxHp:120,mana:120,maxMana:120});w.camp={x:16,y:29,z:0};
  w.skills=Array.isArray(library)&&library.length>0?['烬落火雨','灼焰领域'].map((name,i)=>({skill:library.find(s=>s.name===name)||library[i],slot:i?'e':'q'})).filter(({skill})=>Boolean(skill?.id&&typeof skill.source==='string'&&skill.source.trim())).map(({skill,slot})=>({...copy(skill),slot})):[];return w;
}
/** 移除指定技能产生的对象；单纯换下英雄槽时保留其他施法者的绑定。 */
function skillResidue(item,id,all){
  const ability=item.abilityId??item.skillId;
  return ability===id || all&&(item.skillId===id||String(ability||'').endsWith(':'+id));
}
/** 从休眠实体和实时角色上撤销该技能施加的持续状态。 */
function cleanSkillTarget(entity,id,all){
  if(entity.statuses)entity.statuses=entity.statuses.filter(s=>!skillResidue(s,id,all));
  if(entity.burnSource&&skillResidue({abilityId:entity.burnSource},id,all)){
    entity.burnUntil=0;delete entity.burnSource;delete entity.burnContext;delete entity.burnHitTargetIds;
  }
}
/** 清理检查点或运行时上的绑定与实例，保留同库其它技能及研究产物。 */
function cleanSkillState(w,id,all){
  if(all){
    if(w.skills)w.skills=w.skills.filter(s=>s.id!==id);
    if(w.companions)w.companions=w.companions.filter(c=>c.equippedChip!==id);
    for(const slot of ['companion','anchor'])if(w.ext?.chips?.[slot]===id)w.ext.chips[slot]=null;
    const runtime=w.ext?.relicRuntime;
    if(runtime?.mirrorQueue)runtime.mirrorQueue=runtime.mirrorQueue.filter(item=>item.skill.id!==id);
    const chips=w.ext?.chipSkills;
    if(Array.isArray(chips))w.ext.chipSkills=chips.filter(s=>s.id!==id);
    else if(chips)delete chips[id];
  }
  for(const key of ['active','projectiles','fields','effects','props'])if(w[key])w[key]=w[key].filter(s=>!skillResidue(s,id,all));
  for(const target of [w.player,...(w.companions||[]),...(w.enemies||[]),...(w.props||[])])if(target)cleanSkillTarget(target,id,all);
}
function indexDeviceName(names,prop){
  if(prop.kind!=='beacon')return;
  const node=/^(?:outpost:)?device-(.+)$/.exec(prop.id)?.[1];
  if(node && !names.has(node))names.set(node,prop.name);
}

/** 区块与生成器使用相同的半开包围盒；落在边界上的锚点另外按其实际坐标归属。 */
function ruinChunkKeys(structure){
  const [left,top,right,bottom]=structure.bounds;
  const keys=new Set();
  for(let y=Math.floor(top/CHUNK_SIZE);y<Math.ceil(bottom/CHUNK_SIZE);y++){
    for(let x=Math.floor(left/CHUNK_SIZE);x<Math.ceil(right/CHUNK_SIZE);x++)keys.add(chunkKey(x,y));
  }
  for(const anchor of structure.anchors)keys.add(keyAt(anchor));
  return keys;
}

/** 远域遗迹在同一大区内只有一个槽位，其生态后缀可能随选址变化。 */
function ruinSlot(id){
  return /^ruin-far--?\d+,-?\d+-/.exec(id)?.[0]??id;
}

/** 判断一座待生成的遗迹是否越过另一个生成版本已经占用的区块。 */
function crossesRevision(keys,lookup,version,rev){
  for(const key of keys){
    const binding=lookup(key);
    if(binding&&(binding.generator_version!==version||binding.blueprint_rev!==rev))return true;
  }
  return false;
}

/** 回溯已探索遗迹的原始布局，并在一个事务中补齐老档的跨块绑定、发布新修订。 */
function publishPersistentBlueprint(store,world,bp){
  const options=chunkOptionsForWorld(world),id=world.id;
  return store.transaction(()=>{
    const rows=store.listChunkGens(id),occupied=new Map(rows.map(row=>[row.key,row]));
    const lockedRuins={...store.getWorldBlueprint(id)?.lockedRuins};
    const layouts=new Map();
    let latest=world.blueprint_rev;
    function lockStructure(structure,row){
      const slot=ruinSlot(structure.id);
      if(lockedRuins[slot])return;
      lockedRuins[slot]={rev:row.blueprint_rev,version:row.generator_version};
      for(const key of ruinChunkKeys(structure)){
        if(!occupied.has(key))occupied.set(key,store.setChunkGen(id,key,row.generator_version,row.blueprint_rev));
      }
    }
    for(const row of rows){
      const {generator_version:version,blueprint_rev:rev}=row;
      latest=Math.max(latest,rev);
      const layoutKey=version+'/'+rev;
      if(!layouts.has(layoutKey)){
        const opts={...options,version,blueprintRev:rev,blueprint:store.getWorldBlueprint(id,rev)};
        const ruins=structuresFor(world.seed,opts).filter(s=>s.id.startsWith('ruin-'))
          .map(s=>({structure:s,keys:ruinChunkKeys(s)}));
        layouts.set(layoutKey,{opts,ruins});
      }
      const {opts,ruins}=layouts.get(layoutKey);
      for(const {structure,keys} of ruins)if(keys.has(row.key))lockStructure(structure,row);
      if(version===GENERATOR_VERSION_V4){
        const [x,y]=row.key.split(',').map(Number);
        const slot=`ruin-far-${Math.floor(x/4)},${Math.floor(y/4)}-`;
        if(lockedRuins[slot])continue;
        const far=generateChunk(world.seed,x,y,version,opts).structures.find(s=>ruinSlot(s.id)===slot);
        if(far&&(rev===1||!crossesRevision(ruinChunkKeys(far),k=>occupied.get(k),version,rev)))lockStructure(far,row);
      }
    }
    for(let rev=latest+1;rev<=latest+32;rev++){
      const structures=structuresFor(world.seed,{...options,blueprint:bp,blueprintRev:rev});
      const free=structures.filter(s=>s.id.startsWith('ruin-')&&!lockedRuins[s.id]);
      if(free.some(s=>[...ruinChunkKeys(s)].some(k=>occupied.has(k))))continue;
      const snapshot={...bp,lockedRuins};
      return store.saveWorldBlueprintRevision(id,snapshot,rev);
    }
    throw new Error('新蓝图的候选布局均与已探索区块重叠，已保留原有布局');
  });
}

/** 兼容已扣过额度、但施法上下文缺少上限字段的旧程序。 */
function hasDamageBudget(w, active) {
  return active.caster?.heroDamageCapPerCast > 0 || Object.hasOwn(w.ext?.heroDamageByCast ?? {}, active.id);
}

const RANGE_DUMMIES = Object.freeze([
  { id: 'range-dummy-b', kind: 'rusher', name: '靶场石桩 · 前左', x: 12.8, y: 12.9, z: 0, hp: 3000, maxHp: 3000, shield: 0, maxShield: 0 },
  { id: 'range-dummy-a', kind: 'rusher', name: '靶场石桩 · 主靶', x: 15.6, y: 13.2, z: 0, hp: 3000, maxHp: 3000, shield: 0, maxShield: 0 },
  { id: 'range-dummy-f', kind: 'rusher', name: '靶场石桩 · 前右', x: 18.2, y: 13.0, z: 0, hp: 3000, maxHp: 3000, shield: 0, maxShield: 0 },
  { id: 'range-dummy-d', kind: 'rusher', name: '靶场石桩 · 后左', x: 13.6, y: 10.4, z: 0, hp: 3000, maxHp: 3000, shield: 0, maxShield: 0 },
  { id: 'range-dummy-e', kind: 'ranger', name: '靶场石桩 · 后中', x: 16.2, y: 10.2, z: 0, hp: 3000, maxHp: 3000, shield: 0, maxShield: 0 },
  { id: 'range-dummy-c', kind: 'elite', name: '靶场护盾桩 · 破甲靶', x: 18.8, y: 10.6, z: 0, hp: 3600, maxHp: 3600, shield: 60, maxShield: 60, ward: 'overcharge' },
]);

/** 靶场中心区可切换的四种木桩预设；标准桩采用双排错位 6 靶（精锐护盾桩后右），避免斜向 3D 视角遮挡并避开东侧坡道与西侧风轮。 */
const RANGE_PRESETS = Object.freeze({
  static: RANGE_DUMMIES,
  caster: Object.freeze([
    { id: 'range-caster-a', kind: 'ranger', name: '弹幕施法桩', x: 14.5, y: 12.5, z: 0, hp: 3200, maxHp: 3200, shield: 0, maxShield: 0, rangeRole: 'caster', boltEvery: 2.4, boltPhase: 0 },
    { id: 'range-caster-b', kind: 'ranger', name: '弹幕施法桩', x: 17.5, y: 12.5, z: 0, hp: 3200, maxHp: 3200, shield: 0, maxShield: 0, rangeRole: 'caster', boltEvery: 2.4, boltPhase: 1.2 },
  ]),
  shield: Object.freeze([
    { id: 'range-shield-a', kind: 'rusher', archetype: 'shieldbearer', name: '塔盾折光桩', x: 16, y: 12.5, z: 0, hp: 3600, maxHp: 3600, shield: 0, maxShield: 0, rangeRole: 'shield', faceX: 0, faceY: 1 },
  ]),
  blink: Object.freeze([
    { id: 'range-blink-a', kind: 'rusher', name: '闪现风筝桩', x: 14.5, y: 13, z: 0, hp: 3000, maxHp: 3000, shield: 0, maxShield: 0, rangeRole: 'blink' },
    { id: 'range-blink-b', kind: 'rusher', name: '闪现风筝桩', x: 17.5, y: 13, z: 0, hp: 3000, maxHp: 3000, shield: 0, maxShield: 0, rangeRole: 'blink' },
  ]),
});
export const RANGE_DUMMY_PRESETS = Object.freeze(Object.keys(RANGE_PRESETS));
const RANGE_PRESET_LABELS = Object.freeze({ static: '标准桩', caster: '弹幕施法桩', shield: '塔盾折光桩', blink: '闪现风筝桩' });
export const RANGE_MANA_MODES = Object.freeze(['infinite', 'real']);
export const RANGE_RAPID_COOLDOWN = 0.5;
/** 不随预设切换的固定靶：北侧高台崖边靶（可击落）与西区棱镜受击靶。 */
const RANGE_FIXED_DUMMIES = Object.freeze([
  { id: 'range-terrace', kind: 'rusher', name: '高台靶 · 可击落', x: 15.2, y: 5.15, z: 4, surfaceId: 'range:terrace', layer: 'upper', hp: 3000, maxHp: 3000, shield: 0, maxShield: 0, rangeRole: 'terrace' },
  { id: 'range-prism-target', kind: 'rusher', name: '棱镜受击靶', x: 4, y: 9, z: 0, hp: 2400, maxHp: 2400, shield: 0, maxShield: 0, rangeRole: 'prism' },
]);
const RANGE_RESPAWN_PROPS = Object.freeze(['range:barrel']);
const rangeDummySpecs = preset => [...(RANGE_PRESETS[preset] ?? RANGE_DUMMIES), ...RANGE_FIXED_DUMMIES];
const freshRangeStats = time => ({ lastCastDmg: 0, totalDmg: 0, dps: 0, resetAt: time, hits: 0, firstHitAt: null, lastHitAt: null, lastCastAt: null });
/** 首火缓冲：尚未通关 T1 时按 1.0x 标准强度、零额外词缀生成，解锁 Q 后才套用所选难度。 */
export function firstSparkCushion(state, missionId) {
  if (missionId !== 'T1' || !state) return false;
  const t1 = state.trials?.T1;
  return !(t1?.cleared || t1?.skipped) && !((state.tier ?? 0) >= 1);
}

/** 32×32 试法庭院：出生点 (16,24) 与中心通道留空，西区机关、东区生态、北侧 z=4 高台。 */
function rangeCourtyardBlueprint() {
  const at = (x, y, z, surfaceId) => ({ x, y, z, surfaceId, layer: z > 0 ? 'upper' : z < 0 ? 'basement' : 'ground' });
  const b = { theme: 'range', name: '前哨全能试法庭院', bounds: [0, 0, 32, 32], spawn: at(16, 24, 0, 'terrain'),
    surfaces: [], walls: [], links: [], anchors: [], terrainHoles: [], mistZones: [], decors: [] };
  b.surfaces.push({ id: 'terrace', label: '北侧高台', rect: [10, 1, 22, 6], z: 4, layer: 'upper', walkable: true, holes: [] });
  b.surfaces.push({ id: 'ramp', label: '高台坡道', rect: [19.5, 6, 22, 10], z: 4, zEnd: 0, axis: 'y', layer: 'stairs', walkable: true, holes: [] });
  b.links.push({ id: 'ramp', kind: 'stair', surface: 'ramp', from: 'terrace', to: 'terrain', start: at(20.75, 6, 4, 'terrace'), end: at(20.75, 10, 0, 'terrain') });
  b.walls.push({ id: 'terrace-north', kind: 'wall', rect: [10, 1, 22, 1.4], z1: 0, z2: 3.9 },
    { id: 'terrace-west', kind: 'wall', rect: [10, 1, 10.4, 6], z1: 0, z2: 3.9 },
    { id: 'terrace-south', kind: 'wall', rect: [10, 5.6, 19.5, 6], z1: 0, z2: 3.9 });
  const start = at(12, 8.5, 0, 'terrain'), landing = at(12, 4, 4, 'terrace');
  b.links.push({ id: 'updraft', kind: 'lift', from: 'terrain', to: 'terrace', start, end: landing, landing, requiresMechanism: 'wind' });
  b.anchors.push(
    { id: 'turbine', kind: 'wind-turbine', name: '常驻上升气流', ...start, active: true, chargedUntil: null, rangeAlwaysOn: true,
      updraft: { ...start, radius: 1.4, height: 4, targetSurfaceId: 'terrace', landing } },
    { id: 'prism', kind: 'refract-prism', name: '能量折射棱镜', ...at(5.5, 13, 0, 'terrain'), radius: .65, lastRefractAt: null },
    { id: 'barrel', kind: 'barrel', name: '爆炸桶', ...at(3.5, 16.5, 0, 'terrain'), hp: 9, maxHp: 9, burnUntil: 0 },
    { id: 'pad', kind: 'plant-pad', name: '古木压板（图腾演示）', ...at(6, 19.5, 0, 'terrain'), trigger: 'plant-decoy', active: false, radius: 1.4 },
    { id: 'cluster', kind: 'mana-cluster', name: '高能晶簇', ...at(26.5, 11.5, 0, 'terrain'), radius: 2.6, nextPulseAt: null },
    { id: 'slipstream', kind: 'autumn-slipstream', name: '秋林顺风带', ...at(27, 15.5, 0, 'terrain'), radius: 2.2 },
    { id: 'spring', kind: 'gale-rift', name: '微光清泉', ...at(24.5, 19.5, 0, 'terrain'), poiKind: 'glimmer-spring', radius: 1.6 },
  );
  b.mistZones.push({ id: 'mist', label: '蚀雾测试圈', rect: [27.5, 18.5, 30.5, 21.5], z: 0, layer: 'ground', corrosive: true, severity: 1 });
  return b;
}
let rangeLayoutCache = null;
/** 放置后的庭院结构与道具模板只构建一次；每次进场深拷贝道具，结构本体冻结共享。 */
function rangeLayout() {
  if (rangeLayoutCache) return rangeLayoutCache;
  const placed = placeStructure(rangeCourtyardBlueprint(), { id: 'range' });
  const props = placed.anchors.map(a => ({ ...a }));
  rangeLayoutCache = { structure: { ...placed, anchors: [] }, props };
  return rangeLayoutCache;
}

function makeRangeDummy(spec, time = 0) {
  return {
    ...spec,
    homeX: spec.x,
    homeY: spec.y,
    homeZ: spec.z ?? 0,
    surfaceId: spec.surfaceId ?? 'terrain',
    layer: spec.layer ?? 'ground',
    elite: spec.kind === 'elite',
    ...(spec.kind !== 'elite' ? { baseMaxHp: 60 } : {}),
    speed: 0,
    damage: 0,
    cooldown: time + 9999,
    windup: 0,
    rush: 0,
    attackX: 0,
    attackY: 0,
    burnUntil: 0,
    stunUntil: 0,
    ...(spec.shield > 0 ? { shieldUntil: time + 120 } : {}),
    passiveTarget: true,
    rangeDummy: true,
  };
}

/** 所有靶场假人均自由受击退/牵引/坠落影响，不再钉回或定时归位；仅越界时兜底救援，崖壁坠落重叠时推至墙外侧。 */
function holdRangeDummy(w, e, spec) {
  e.cooldown = w.time + 9999; e.windup = 0; e.rush = 0;
  if (spec.shield > 0 && e.shield > 0) e.shieldUntil = w.time + 120;
  const z = e.z ?? 0;
  if (!Number.isFinite(e.x) || !Number.isFinite(e.y) || !Number.isFinite(z)
    || e.x < 1 || e.x > 31 || e.y < 1 || e.y > 31 || z < -5) {
    Object.assign(e, { x: spec.x, y: spec.y, z: spec.z ?? 0, surfaceId: spec.surfaceId ?? 'terrain', layer: spec.layer ?? 'ground', vx: 0, vy: 0 });
    delete e.nav; delete e.fall;
    return;
  }
  // 高台靶坠落至 z=0 时若落点嵌入 terrace-south/terrace-west 墙体，顺势推到墙外侧以便继续自由受推。
  if (!e.fall && e.surfaceId === 'terrain' && z < 1) {
    if (e.x > 9.7 && e.x < 19.8 && e.y >= 5.5 && e.y < 6.32) e.y = 6.32;
    else if (e.x > 9.68 && e.x <= 10.7 && e.y >= 1 && e.y < 6.32) e.x = 9.68;
  }
}

const RANGE_BOLT_ELEMENTS = ['fire', 'ice', 'lightning'];
/** 弹幕施法桩：0.5 秒蓄光预警后向玩家射出可格挡的慢速飞弹。 */
function stepRangeCaster(w, e, spec, dt = 1 / 30) {
  e.nextBoltAt ??= w.time + 1 + (spec.boltPhase || 0);
  const chrono = w.player?.buffs ? getBuffPower(w.player, 'chrono', w.time) : 0;
  if (chrono > 0) {
    const chronoScale = Math.max(0.08, 1 - Math.min(0.92, chrono));
    if (e.nextBoltAt > w.time) e.nextBoltAt += dt * (1 - chronoScale);
  }
  if (!e.boltWarned && w.time >= e.nextBoltAt - .5) {
    e.boltWarned = true;
    fx(w, 'burst', e.x, e.y, { z: (e.z ?? 0) + .9, radius: .7, element: RANGE_BOLT_ELEMENTS[(e.boltCount ?? 0) % 3] });
  }
  if (w.time < e.nextBoltAt || (e.stunUntil ?? 0) > w.time) return;
  const element = RANGE_BOLT_ELEMENTS[(e.boltCount ?? 0) % 3];
  fireMonsterBolt(w, e, w.player, { tag: 'range-caster', speed: 7, damage: 5, element, radius: .26, life: 3.2 });
  e.boltCount = (e.boltCount ?? 0) + 1; e.boltWarned = false;
  e.nextBoltAt = w.time + (spec.boltEvery || 2.4);
}
/** 塔盾折光桩：正面弹体每 3 秒折返一枚（伤害压到 6），绕后或重击破盾可破解。 */
function stepRangeShield(w, e) {
  if (e.mirrorReadyAt > w.time) return;
  for (const b of w.projectiles) {
    if (b.team !== 'hero' || b.rangeMirrored) continue;
    const dx = b.x - e.x, dy = b.y - e.y;
    if (Math.hypot(dx, dy) > 1.4 || !shieldFaces(w, e, dx, dy)) continue;
    Object.assign(b, { team: 'enemy', vx: -b.vx, vy: -b.vy, vz: -(b.vz || 0), hitIds: [], damage: Math.min(b.damage || 6, 6), rangeMirrored: true, turnRate: 0, targetId: 'hero', preventHardControl: true });
    fx(w, 'shield', b.x, b.y, { z: b.z ?? .6, radius: .9, element: 'space' });
    e.mirrorReadyAt = w.time + 3;
    note(w, '塔盾折光桩折返了一枚弹体：绕到背后或用重击破盾。', 'combat');
    break;
  }
}
/** 闪现风筝桩：受击后向玩家侧翼闪现，冷却 1.6 秒，落点限制在中心区。 */
function stepRangeBlink(w, e, damageDealt = 0) {
  const dmgDone = (e.rangeBlinkDmg ?? 0) + (damageDealt > 0 ? damageDealt : 0);
  const hpDropped = Number.isFinite(e.rangeBlinkHp) && e.hp < e.rangeBlinkHp;
  const dealtMore = damageDealt > 0 || (w.mission?.dummyDmg?.[e.id] ?? 0) > (e.rangeBlinkDmg ?? 0);
  if ((hpDropped || dealtMore) && !(e.blinkReadyAt > w.time)) {
    const p = w.player, side = (e.blinkCount ?? 0) % 2 ? -1 : 1;
    const angle = Math.atan2(e.y - p.y, e.x - p.x) + side * Math.PI / 2;
    const x = Math.min(21, Math.max(11, e.x + Math.cos(angle) * 3.2)), y = Math.min(15.5, Math.max(9.8, e.y + Math.sin(angle) * 3.2));
    fx(w, 'burst', e.x, e.y, { z: (e.z ?? 0) + .5, radius: 1, element: 'space' });
    e.x = x; e.y = y; delete e.nav;
    e.blinkReadyAt = w.time + 1.6; e.blinkCount = (e.blinkCount ?? 0) + 1;
  }
  e.rangeBlinkHp = e.hp;
  e.rangeBlinkDmg = Math.max(dmgDone, w.mission?.dummyDmg?.[e.id] ?? 0);
}

/** 把遭遇导演写入运行时的伏击横幅、重击复盘与缴获法术投影进快照；缴获法术不外发源码。 */
function projectEncounterNotices(w) {
  const out = {};
  const banner = w.lastAmbushBanner;
  if (banner && typeof banner === 'object') out.ambushBanner = { id: banner.id ?? null, title: String(banner.title ?? ''), subtitle: String(banner.subtitle ?? ''), at: Number.isFinite(banner.at) ? banner.at : null };
  const tip = w.lastHeavyHitTip;
  if (tip && typeof tip === 'object') out.heavyHitTip = { attackerName: String(tip.attackerName ?? ''), spellName: String(tip.spellName ?? ''), element: tip.element ?? null, counterTip: String(tip.counterTip ?? ''), at: Number.isFinite(tip.at) ? tip.at : null };
  const offer = w.capturedSpellOffer;
  if (offer && typeof offer === 'object') out.capturedSpellOffer = { id: offer.id ?? null, spellId: offer.spellId ?? null, name: String(offer.name ?? offer.spell?.name ?? ''), element: offer.element ?? offer.spell?.element ?? null, sourceName: String(offer.sourceName ?? ''), at: Number.isFinite(offer.at) ? offer.at : null, claimable: typeof offer.spell?.source === 'string' && Boolean(offer.spell.source.trim()) };
  return out;
}

function sharedSpellId(spell) {
  const basis = JSON.stringify([spell.name, spell.tier, spell.element, spell.spaceVersion ?? 2, spell.fusionElements ?? [], spell.manaCost, spell.cooldown, spell.duration, spell.source]);
  let h1 = 0x811c9dc5, h2 = 0x9e3779b1;
  for (let i = 0; i < basis.length; i++) {
    const ch = basis.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b);
  }
  return `shared-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export class StreamingWorld {
  /**
   * @param {import('./store.mjs').WorldStore | import('./memory-store.mjs').MemoryStore} store 世界存储
   * @param {{startTier?:number,startSalvage?:number,emptyLibrary?:boolean}} options 首次建档的阶位、初始残骸与空魔法库开关
   */
  constructor(store,options={}){
    if(options.registerSystems===true)registerWorldSystems();
    this.blueprintForge=options.blueprintForge??null;
    this.pendingBlueprints=new Map();
    this.dataDir=options.dataDir??(store?.filename&&store.filename!==':memory:'?dirnameCompat(store.filename):null);
    this.sessionKey=options.sessionKey??null;
    this.scheduler=options.scheduler??null;
    this.ledger=options.ledger??null;
    this.onRetentionEvent=typeof options.onRetentionEvent==='function'?options.onRetentionEvent:null;
    this.retentionEmitted=new Set();
    this.cachedWorlds=null;this.inspectedLibrary=null;this.worldSignature=null;
    this.store=store;this.profile=new Profile(store,options);this.world=null;this.runtime=null;this.chunks=new Map();this.epoch=1;this.combatEventSeq=0;this.input={};this.lastInputActive=false;this.inputAt=-Infinity;this.clock=0;this.savedAt=0;this.loadedTotal=0;this.unloadedTotal=0;this.peakChunks=0;this.peakEntities=0;this.message='欢迎回到灰林前哨据点。';this.lastSaved=new Date().toISOString();
    const savedLibrary=this.store.library();
    this.pendingAttack=null;
    if(!savedLibrary&&options.emptyLibrary===true){
      this.library=[];this.store.saveLibrary([]);
    }else{
      this.library=savedLibrary||structuredClone(defaultLibrary);
      if(!savedLibrary){supplyPlantTotem(this.library);this.store.saveLibrary(this.library);}
    }
    // 等术库恢复后再补旧档默认槽位，已卸下的槽位保持原样。
    const equipped = this.profile.state.equipped;
    if (equipped == null) {
      // 内置术库的第二条是旧版示例；新建单机档沿用原配的灼焰领域。
      const starterE = !savedLibrary && this.library.find(skill => skill.id === 'generated-e670d814-49e8-4f19-bd31-f6dee890a526');
      this.profile.state.equipped = { q: this.library[0]?.id ?? null, e: starterE?.id ?? this.library[1]?.id ?? null };
      this.profile.persist();
    } else {
      const missing = Object.keys(equipped).filter(slot => equipped[slot] && !this.library.some(skill => skill.id === equipped[slot]));
      for (const slot of missing) equipped[slot] = null;
      if (missing.length) this.profile.persist();
    }
    this.inspectionTasks=[];this.warmInspections=options.warmInspections!==false;this.warmLibrary(this.library);
    const id=store.session();if(id&&store.world(id)){this.enter(id);if(shouldForceCampLegacyRaid(this.world,this.runtime?.mission))this.camp();}
  }
  /** 发布云端或本地取得的蓝图，并同步当前世界的地形修订。 */
  applyPersistentBlueprint(id,bp){
    const world=this.store.world(id);
    if(!world)return null;
    const rev=world.kind==='persistent'?publishPersistentBlueprint(this.store,world,bp)
      :this.store.saveWorldBlueprintRevision(id,bp);
    if(this.world?.id===id){
      this.world.blueprint_rev=rev;
      this.worldBlueprint=this.blueprintForRev(rev);
      this.worldOptions=chunkOptionsForWorld(this.world);
      this.runtime.space.terrainOptions.blueprintRev=rev;
      this.towerSurveys.clear();
      this.epoch++;
    }
    this.cachedWorlds=null;
    return rev;
  }
  /** 创建持久世界：新存档位需要地区守护者权限，已有旧存档不受影响；可选传入 AI 共创词条。 */
  createSlot(id,name,seed,{version=GENERATOR_VERSION_V3,worldModifiers=null}={}){
    if(this.world)throw new Error('先返回据点');if(this.profile.state.tier<3||!this.profile.state.trials?.T5?.cleared)throw new Error('通过第五试炼层、成为地区守护者后才能创建新的持久世界');
    if(!id||!String(id).trim()){
      do{id='w-'+randomUUID().slice(0,8);}while(this.store.world(id));
    }
    this.store.createWorld(id,name,seed,'persistent',version,normalizeWorldModifiers(worldModifiers));
    return id;
  }
  create(id,name,seed,blueprintPrompt='',options={}){
    id=this.createSlot(id,name,seed,options);
    this.enter(id);
    const prompt=String(blueprintPrompt||'').trim();
    if(prompt&&this.blueprintForge){
      const ticket={};
      this.pendingBlueprints.set(id,ticket);
      const onComplete=bp=>{
        if(this.pendingBlueprints.get(id)!==ticket||!isStoreOpen(this.store)||!this.store.world(id))return;
        this.pendingBlueprints.delete(id);
        this.applyPersistentBlueprint(id,bp);
        this.message=`持久世界 ${id} 的 AI 蓝图《${bp.title}》已锻造完成（未踏足的外围区域将应用新布局）。`;
      };
      const release=()=>{if(this.pendingBlueprints.get(id)===ticket)this.pendingBlueprints.delete(id);};
      try{
        options.admitBlueprint?.();
        ticket.job=this.blueprintForge.forge({prompt,onComplete});
        if(this.blueprintForge.lastError)throw new Error(this.blueprintForge.lastError);
      }
      catch(error){
        release();
        this.message=`世界已开启。遗迹采用种子布局。${error.message}`;
        return;
      }
      ticket.job?.then?.(release,release);
      this.message=`世界 ${id} 已开启，AI 建筑师正在后台按「${prompt.slice(0,24)}」锻造外围遗迹…`;
    }
  }
  deleteWorld(id){
    if(this.world&&this.world.id===id)throw new Error('不能删除当前正在探索的世界，请先返营');
    const target=typeof id==='string'&&this.store.world(id);
    if(!target||target.kind!=='persistent')throw new Error('只能删除已创建的持久世界');
    this.store.resetWorld(id);
    const ticket=this.pendingBlueprints.get(id);
    this.pendingBlueprints.delete(id);
    if(ticket?.job&&this.blueprintForge?.activePromise===ticket.job)this.blueprintForge.cancel();
    this.cachedWorlds=null;this.epoch++;
    this.message='已彻底删除世界「'+target.name+'」。';
    return {ok:true,id};
  }
  /** 从据点启动一次新任务，恢复检查点走 enter。 */
  missionEntry(id){
    if(this.world)throw new Error('先返回据点');const m=MISSIONS[id];if(!m)throw new Error('入口不存在');
    if(id==='ABYSS'&&this.store.world(id)?.kind==='persistent')throw new Error('已有同名持久世界');
    if(this.profile.state.tier<m.requiresTier)throw new Error(hubEntries(this.profile.state,[]).trials.find(t=>t.id===id)?.locked||'需要地区守护者权限');
    if(m.requiresTrial&&!this.profile.state.trials[m.requiresTrial]?.cleared)throw new Error(`需要先通过${MISSIONS[m.requiresTrial].name}`);
    return m;
  }
  startMission(id,options={}){
    const m=this.missionEntry(id);
    const abyss=id==='ABYSS';
    const seed=abyss?String(options.seed??('abyss-'+randomUUID())).trim().slice(0,64):m.kind==='raid'?`raid-${Date.now().toString(36)}-${Math.floor(Math.random()*1e6).toString(36)}`:`trial-${id}`;
    const version=id==='R'||abyss?GENERATOR_VERSION_V2:(options.legacyLayout?GENERATOR_VERSION:GENERATOR_VERSION_V4);
    const gauntlet=id==='R'&&options.gauntlet===true;
    const blueprint=id==='R'&&!gauntlet?(this.blueprintForge?.consumeForRaid()||null):null;
    if(abyss&&!seed)throw new Error('请输入种子');
    this.store.resetWorld(id);this.store.createWorld(id,m.name,seed,m.kind,version);
    if(blueprint)this.store.setWorldBlueprint(id,blueprint,1);
    const mission=abyss?createAbyssMission(seed,this.profile.state.difficulty,{
      adaptive:options.adaptive??true,endgame:this.profile.state.tier>=ECONOMY.freeResearchTier,
    }):gauntlet?createGauntletMission(seed,this.profile.state.difficulty,{tier:this.profile.state.tier}):missionState(id,seed);
    this.enter(id,{mission,message:gauntlet?`${mission.rooms[0].name} · ${mission.goal}`:blueprint?`【AI 蓝图 · ${blueprint.title}】${blueprint.summary}`:`${m.name}：${m.goal}`});
  }
  /** 统一恢复世界和任务状态，首次加载完成后只保存一次。 */
  enter(id,{mission=null,deferSave=false,message=null}={}){
    if(this.world?.transient)this.exitTrialRange({silent:true});
    if(this.world)throw new Error('先返回据点');this.world=this.store.world(id);if(!this.world)throw new Error('世界尚未创建');
    this.blueprintRevisions=new Map();
    this.worldBlueprint=this.blueprintForRev(this.world.blueprint_rev);
    this.towerSurveys=new Map();
    const worldOptions=chunkOptionsForWorld(this.world);
    this.worldOptions=worldOptions;
    this.pendingAttack=null;
    const gifted=id==='T4' && supplyPlantTotem(this.library);
    if(gifted){this.store.saveLibrary(this.library);this.warmLibrary(this.library.slice(-1));}
    this.runtime=Object.assign(layeredRuntime(this.library,{seed:this.world.seed,world:this.world,blueprint:this.worldBlueprint,deferStructures:true}),this.world.state);
    this.runtime.space={version:2,structures:[],terrainOptions:{...worldOptions,seedNum:seedNumber(this.world.seed)}};
    this.runtime.seed=this.world.seed;
    this.runtime.combatTuning=firstSparkCushion(this.profile.state,id)
      ?{...DIFFICULTIES.standard,affixBonusChance:0,extraMinAffix:0,firstSparkCushion:true,baseSpeedMult:1.35,baseCooldownMult:.84}
      :{...(DIFFICULTIES[this.profile.state.difficulty]||DIFFICULTIES.standard),baseSpeedMult:1.35,baseCooldownMult:.84};
    if(this.runtime.tacticalPaused)this.runtime.paused=Boolean(this.runtime.defeated);
    this.runtime.tacticalPaused=false;
    this.runtime.ext ??= {};this.runtime.companions ??= [];
    this.restoreDormantCastIndex();
    this.runtime.player={...mobilityDefaults,...this.runtime.player};
    delete this.runtime.player.borrowed;
    this.runtime.player.mistCorrosion ??= 0;
    this.movement={epoch:randomUUID(),session:null,ack:0,received:0,queue:[],retired:new Set()};
    if(mission)this.runtime.mission=mission;
    const activeMission=this.runtime.mission;
    markNonBlockingNemesis(this.runtime);
    markNonBlockingNemesis(activeMission);
    if(activeMission?.abyss){
      activeMission.pendingBoonCards ??= abyssBoonCards(activeMission.pendingBoonChoice);
      const {difficulty,floor,activeMutations,mutationLevels}=activeMission;
      activeMission.activeMutationCards=abyssMutationCards(activeMutations,{levels:mutationLevels});
      activeMission.unlockedHighTierBoons ??= Math.floor(activeMission.clearedFloors/10);
      if(!activeMission.domainLaws||!activeMission.domainLawCards)syncAbyssDomainLaws(activeMission);
      this.runtime.combatTuning=abyssCombatTuning(difficulty,floor,activeMutations,mutationLevels,activeMission.domainLaws);
      this.runtime.camp={x:-100,y:-100,z:0};
    }
    if(mission&&(mission.abyss||mission.gauntlet))Object.assign(this.runtime.player,instanceStructure(mission).spawn);
    if(worldOptions.worldKind==='trial'){
      Object.assign(this.runtime.space,{arenaBounds:[-16,-16,52,60],arenaLabel:'试炼石台'});
      const p=this.runtime.player,[x1,y1,x2,y2]=this.runtime.space.arenaBounds;
      if(p.x<x1+.3||p.x>x2-.3||p.y<y1+.3||p.y>y2-.3)Object.assign(p,{...this.runtime.camp,surfaceId:'terrain',layer:'ground',lift:null,fall:null});
    }
    if(this.runtime.mission?.id){this.runtime.mission.runId ||= randomUUID();this.runtime.mission.progress ||= {};}
    if(this.runtime.mission?.id==='T1')this.profile.awakenSpark();
    if(!deferSave && mission)resetCombatTelemetry(this.runtime);
    else enableCombatTelemetry(this.runtime);
    for(const k of arrays)this.runtime[k]=[];this.runtime.enemies=[];this.runtime.props=[];this.runtime.obstacles=[];
    this.applyBonuses();this.syncEquippedSkills();
    const p=this.runtime.player;
    if(!deferSave&&(mission||p.shield===0)&&p.bonuses.openingShieldBonus>0)grantShield(p,p.bonuses.openingShieldBonus);
    this.staticEntities=null;this.chunks.clear();this.center=null;this.input={};this.inputAt=-Infinity;this.lastNote=this.runtime.journal.at(-1)?.id;this.syncChunks();
    const ctx={world:this.world,profile:this.profile,store:this.store,mission:this.runtime.mission,library:this.library,dataDir:this.dataDir,sessionKey:this.sessionKey};
    ctx.overlays=ctx.mission?.gauntlet||ctx.mission?.abyss?[]:collectMissionOverlays(ctx.mission?.id??this.world.id,this.world.seed,this.profile.state.flags??{});
    if(activeMission?.abyss||activeMission?.gauntlet){
      const room=activeMission.abyss?activeMission.rooms?.[0]:activeMission.rooms?.[activeMission.roomIndex];
      ensurePendingEvent(activeMission,room);
      // 受伤钩子的悬赏奖励与击破状态共同落盘。
      ctx.checkpointBounty=settle=>this.withRoomCheckpoint(()=>{
        const result=settle();
        this.save();
        return result;
      });
    }
    emitWorldEnter(this.runtime,{...ctx,scheduler:this.scheduler,ledger:this.ledger});
    if(!listSimSystems().some(s=>s.id==='companions'))syncCompanionsOnEnter(this.runtime,ctx);
    if(!deferSave)this.save();this.message=message??this.runtime.mission?.goal??(worldOptions.worldKind==='raid'?'营地南北均可通行，向外围探索三座立体遗迹。':'沿前哨通道推进，留意高台与地下入口。');
    if(gifted)this.message+=' 已获赠前哨基础植物图腾术式。';
  }
  setDifficulty(key){
    if(this.runtime)throw new Error('返回据点后可切换灾变难度');
    this.profile.setDifficulty(key);
  }
  /** 将长期档案的整备强化与圣物加成应用到当前世界角色身上。 */
  applyBonuses(){
    if(!this.runtime)return;
    const w=this.runtime,p=w.player,abyss=w.mission?.abyss&&!w.mission.settled;
    const base=computeStaticModifiers(this.profile);
    let b=base;
    if(abyss){
      const m=w.mission;
      b=mergeAbyssBoons(restoreAbyssBoons(w),base,m.activeMutations,m.mutationLevels,m.difficulty);
    }
    clearUnequippedFields(this.runtime, b.equippedSpecials, b.setBonuses);
    const nextHp=120+b.maxHpBonus,nextMana=120+b.maxManaBonus;
    if(nextHp>p.maxHp)p.hp=Math.min(nextHp,p.hp+(nextHp-p.maxHp));
    else if(nextHp<p.maxHp)p.hp=Math.min(nextHp,p.hp);
    if(nextMana>p.maxMana)p.mana=Math.min(nextMana,p.mana+(nextMana-p.maxMana));
    else if(nextMana<p.maxMana)p.mana=Math.min(nextMana,p.mana);
    p.maxHp=nextHp;p.maxMana=nextMana;p.bonuses=b;p.tier=spellTier(this.profile.state);p.sparkAwakened=Boolean(this.profile.state.sparkAwakened);p.windAwakened=Boolean(this.profile.state.windAwakened);p.upgrades={...this.profile.state.upgrades};p.weapon=this.profile.state.weapon;
    // 剑技读取整备等级时优先使用 upgrades，同步局内提升以便原战斗入口生效。
    if(abyss&&b.swordWaveLevel>base.swordWaveLevel)p.upgrades.swordWave=b.swordWaveLevel;
    if(abyss&&b.swordFinisherLevel>(base.swordFinisherLevel??0))p.upgrades.swordFinisher=b.swordFinisherLevel;
  }
  /** 同步据点已解锁的六槽默认装配到当前运行时。 */
  syncEquippedSkills(){
    if(!this.runtime)return;
    const w=this.runtime, unlocked=unlockedSlots(this.profile.state), equipped=this.profile.state.equipped;
    const library=new Map(this.library.map(skill=>[skill.id,skill]));
    // 新存档记录库绑定的来源；外部注入的试演槽不参加整备对账。
    const bound=new Set(w.librarySkillIds??this.library.map(s=>s.id));
    if(!w.librarySkillIds && this.world.state.skills){
      // 迁移旧档时，仅将可确认的默认法术或已登记研发编号认作历史库绑定。
      for(const skill of w.skills)if(starterSpellIds.has(skill.id)||skill.generationId&&skill.id==='generated-'+skill.generationId)
        bound.add(skill.id);
    }
    const obsolete=new Map(), pending=this.store.pendingSkillRemovals(this.world.id);
    for(const id of pending)if(!library.has(id)){bound.add(id);obsolete.set(id,true);}
    for(const skill of [...w.skills]){
      if(!skill?.id||typeof skill.source!=='string'||!skill.source.trim()){
        w.skills=w.skills.filter(s=>s!==skill);
        continue;
      }
      if(!bound.has(skill.id))continue;
      const missing=!library.has(skill.id);
      if(missing||unlocked.includes(skill.slot)&&equipped[skill.slot]!==skill.id){
        w.skills=w.skills.filter(s=>s!==skill);
        if(missing||!Object.values(equipped).includes(skill.id))obsolete.set(skill.id,missing);
      }
    }
    for(const id of Object.values(w.ext?.chips||{}))if(id&&!library.has(id))obsolete.set(id,true);
    if(obsolete.size||pending.length)this.store.transaction(()=>{
      for(const [id,all] of obsolete){
        cleanSkillState(w,id,all);this.cleanStoredSkill(id,all);
      }
      for(const id of pending)this.store.finishSkillRemoval(this.world.id,id);
    });
    for(const slot of unlocked){
      const skill=library.get(equipped[slot]),current=w.skills.find(s=>s.slot===slot);
      if(skill&&(!current||bound.has(current.id))&&current?.id!==skill.id)
        w.skills=w.skills.filter(s=>s.slot!==slot).concat({...copy(skill),slot});
    }
    w.librarySkillIds=w.skills.filter(s=>library.has(s.id)).map(s=>s.id);
  }
  /** 等所有返营写入成功后再释放世界；撤离计局与位置共享一次提交。 */
  camp(){
    if(this.world?.transient){
      this.exitTrialRange();
      return;
    }
    const mission=this.runtime?.mission;
    const finish=()=>{
      this.settleMission();
      if(this.runtime){
        clearRunSpellStacks(this.runtime);
        if(listSimSystems().some(s=>s.id===NEMESIS_SYSTEM_ID))flushNemesisCodex(this.runtime,this.profile);
        emitWorldCamp(this.runtime,{world:this.world,profile:this.profile,store:this.store,mission,dataDir:this.dataDir,sessionKey:this.sessionKey});
      }
      this.recover();this.save(null);
    };
    if((mission?.kind==='raid'||mission?.abyss)&&!mission.settled){
      const {state,version,publicVersion,publicCache}=this.profile;
      const {message,campNote,savedAt,lastSaved,center,loadedTotal,unloadedTotal,epoch}=this;
      const w=this.runtime,player={...w.player},defeated=w.defeated,paused=w.paused,tacticalPaused=w.tacticalPaused;
      // 败退回出生点可能换区块；保留原驻留集合，便于存档失败原地重试。
      const resident=defeated?{chunks:new Map(this.chunks),space:{...w.space},arrays:Object.fromEntries(
        [...arrays,'enemies','props','obstacles'].map(key=>[key,w[key]]))}:null;
      const nemesis=w.ext?.nemesis&&structuredClone(w.ext.nemesis),abyss=w.ext?.abyss;
      try{this.store.transaction(finish);}
      catch(error){
        Object.assign(this.profile,{state,version,publicVersion,publicCache});
        Object.assign(this,{message,campNote,savedAt,lastSaved,center,loadedTotal,unloadedTotal,epoch,cachedWorlds:null});
        Object.assign(w,{player,defeated,paused,tacticalPaused});
        if(nemesis)w.ext.nemesis=nemesis;else delete w.ext.nemesis;
        if(abyss)w.ext.abyss=abyss;
        if(resident){this.staticEntities=null;this.chunks=resident.chunks;Object.assign(w,resident.arrays,{space:resident.space});}
        mission.settled=false;throw error;
      }
    }else finish();
    if(this.runtime)delete this.runtime.player.borrowed;
    this.staticEntities=null;this.landmarkCache=null;this.world=null;this.worldBlueprint=null;this.towerSurveys?.clear();this.runtime=null;this.input={};this.unloadedTotal+=this.chunks.size;this.chunks.clear();this.epoch++;this.center=null;
    this.notifyMovementWaiters();
    if(!this.campNote)this.message='已返营。各层的位置、物件与术式已保存。';this.campNote=null;
  }
  /** 返营时结算本局行动或深渊探索。 */
  settleMission(){
    const w=this.runtime,m=w?.mission;
    if(!m?.id||m.settled||!(m.kind==='raid'||m.abyss))return;
    m.settled=true;
    if(m.abyss){
      this.profile.recordAbyssRun({runId:m.runId,clearedFloors:m.clearedFloors,difficulty:m.difficulty,weapon:w.player.weapon,
        skills:w.skills.map(s=>s.id),relics:this.profile.state.relics.equipped,boons:m.chosenBoons});
      this.applyBonuses();
      this.campNote=true;this.message='已从深渊返营，突破 '+m.clearedFloors+' 层。';return;
    }
    if(m.gauntlet){
      const cleared=m.rooms.filter(room=>room.cleared).length;
      this.profile.recordRaid({nodes:Math.floor(cleared/2),success:false,full:false});
      this.campNote=true;this.message=`区域行动撤离，已肃清 ${cleared} / ${m.totalRooms} 房。所选裂隙奖励已保留。`;return;
    }
    const nodes=m.restored.length;this.profile.recordRaid({nodes,success:m.completed,full:nodes>=m.nodes.length});
    this.campNote=true;this.message=m.completed?`区域行动完成，恢复 ${nodes} 个节点，回收已入账。`:`已从区域行动撤离，恢复 ${nodes} 个节点；节点奖励已保留。`;
  }
  entities(){
    if(!this.runtime)return [];
    this.staticEntities??=[...this.chunks.values()].flatMap(c=>c.entities).filter(e=>!dynamic(e));
    return [...this.runtime.enemies,...this.runtime.props,...this.staticEntities];
  }
  durableState(){
    const w=this.runtime;
    const {borrowed:_borrowed,...player}=w.player;
    const keys=['worldInstanceId','time','nextId','stats','skills','distance','defeated','paused','tacticalPaused','journal','mission','ext','companions'];
    const state={player,castLedgerVersion:1,...Object.fromEntries(keys.map(k=>[k,w[k]]))};
    state.librarySkillIds=w.skills.filter(s=>this.library.some(item=>item.id===s.id)).map(s=>s.id);
    if(state.ext&&Object.hasOwn(state.ext,'runtimeGeneration')){
      const {runtimeGeneration:_runtimeGeneration,...ext}=state.ext;state.ext=ext;
    }
    return state;
  }
  runtimeKey(a,obj,anchors=new Map(this.runtime.active.map(a=>[a.id,a.target]))){return keyAt(a==='active'?obj.target:anchors.get(obj.owner)||obj);}
  chunkStates(){const states=new Map([...this.chunks.keys()].map(k=>[k,{time:this.runtime.time,...Object.fromEntries(arrays.map(a=>[a,[]]))}]));
    const anchors=new Map(this.runtime.active.map(a=>[a.id,a.target]));
    for(const a of arrays)for(const obj of this.runtime[a]){const key=this.runtimeKey(a,obj,anchors);if(states.has(key))states.get(key)[a].push(obj);}return states;
  }
  /** 检查点受外层事务保护时，保存时间和世界摘要也在提交成功后发布。 */
  save(location=this.world?.id??null){
    if(this.world?.transient)return false;
    const runtime = this.runtime;
    if(runtime)removeExpiredSummons(runtime,runtime.time);
    // 真正被击杀的召唤物仍可在本帧回收，残体不进入检查点。
    const enemies = runtime?.enemies.filter(e => !(e.echoUntil != null && e.hp <= 0)) ?? [];
    const deletedIds = [...new Set([...(runtime?.removedEntityIds ?? []),
      ...(runtime?.enemies.filter(e => e.echoUntil != null && e.hp <= 0).map(e => e.id) ?? [])])];
    const changed = this.store.checkpoint(this.world, runtime ? this.durableState() : null,
      runtime ? [...enemies, ...runtime.props] : [], runtime ? this.chunkStates() : new Map(), location, deletedIds);
    const publish = () => {
      this.lastSaved = new Date().toISOString();
      this.savedAt = this.clock;
      if (changed) this.cachedWorlds = null;
      if (runtime?.removedEntityIds?.length && deletedIds.length) {
        const flushed = new Set(deletedIds);
        runtime.removedEntityIds = runtime.removedEntityIds.filter(id => !flushed.has(id));
        if (!runtime.removedEntityIds.length) delete runtime.removedEntityIds;
      }
    };
    if (this.store.committed) this.store.committed.push(publish);
    else publish();
    return changed;
  }
  discoverFieldSites(){
    if(!isV3Plus(this.world.version)||this.world.kind!=='persistent')return;
    const {player,space,props,enemies}=this.runtime;
    for(const group of [props,enemies])for(const site of group){
      if(!site.poiKind||site.poiDiscovered)continue;
      const explored=site.claimed||site.defeated||site.hp<=0||
        Math.hypot(site.x-player.x,site.y-player.y,(site.z??0)-player.z)<=5&&visible(space,player,site);
      if(!explored)continue;
      site.poiDiscovered=true;
      for(const survey of this.towerSurveys.values())survey.points=survey.points?.filter(p=>p.id!==site.id);
    }
  }
  /** 缓存仅属于当前进入的世界，空蓝图也是有效的历史快照。 */
  blueprintForRev(rev){
    if(!this.blueprintRevisions.has(rev))this.blueprintRevisions.set(rev,this.store.getWorldBlueprint(this.world.id,rev));
    return this.blueprintRevisions.get(rev);
  }
  /** 按绑定修订生成；首次落地时将整座遗迹的覆盖区块与当前区块一同提交。 */
  loadGeneratedChunk(key,x,y,options){
    const id=this.world.id,existing=this.store.getChunkGen(id,key);
    const version=existing?.generator_version??options.version,rev=existing?.blueprint_rev??options.blueprintRev;
    const mission=this.runtime.mission,blueprint=this.blueprintForRev(rev);
    markNonBlockingNemesis(mission);
    const chunk=mission?.abyss?abyssChunk(mission,x,y,this.library,this.runtime.time):
      mission?.gauntlet?gauntletChunk(mission,x,y,this.library):
      generateChunk(this.world.seed,x,y,version,{...options,blueprintRev:rev,blueprint});
    const reserved=new Set([key]);
    if(options.worldKind==='persistent'){
      const owners=this.worldBlueprint?.lockedRuins??{};
      const hidden=new Set();
      for(const s of chunk.structures){
        if(!s.id.startsWith('ruin-'))continue;
        const owner=owners[ruinSlot(s.id)];
        if(owner&&(owner.rev!==rev||owner.version!==version)){hidden.add(s.id);continue;}
        const keys=ruinChunkKeys(s);
        // 新远域遗迹若跨进已探索的空地，则整座舍弃，防止只出现半座。
        if(!owner&&rev>1&&s.id.startsWith('ruin-far-')&&crossesRevision(keys,k=>this.store.getChunkGen(id,k),version,rev)){
          hidden.add(s.id);
          continue;
        }
        if(!existing)for(const k of keys)reserved.add(k);
      }
      if(hidden.size)chunk.structures=chunk.structures.filter(s=>!hidden.has(s.id));
      if(hidden.size||this.worldBlueprint?.lockedRuins)chunk.entities=chunk.entities.filter(e=>{
        const structureId=e.id.split(':',1)[0],owner=owners[ruinSlot(structureId)];
        return !hidden.has(structureId)&&(!owner||(owner.rev===rev&&owner.version===version));
      });
    }
    if(!existing)this.store.transaction(()=>{
      for(const k of reserved)this.store.setChunkGen(id,k,version,rev);
    });
    return chunk;
  }
  /** 旧档没有休眠引用表，首次进入时从存档中的施法来源重建。 */
  restoreDormantCastIndex() {
    const w = this.runtime, saved = this.world.state;
    if (saved.time == null || saved.castLedgerVersion >= 1 || w.ext.dormantCastChunks) return;
    const rows = this.store.listDormantCastRows(this.world.id);
    const byChunk = new Map();
    for (const row of rows) {
      const state = JSON.parse(row.state);
      const ids = byChunk.get(row.key) ?? new Set();
      if (row.entity) {
        for (const source of entityCastSources(state)) ids.add(source.castId);
      } else {
        for (const active of state.active || []) if (hasDamageBudget(w, active)) ids.add(active.id);
        for (const item of [...(state.projectiles || []), ...(state.fields || [])]) if (item.castId) ids.add(item.castId);
      }
      if (ids.size) byChunk.set(row.key, ids);
    }
    for (const [key, ids] of byChunk) (w.ext.dormantCastChunks ??= {})[key] = [...ids];
  }
  /** 按实际落盘区块登记离场的伤害来源；尚未首次命中的延迟弹也能保护后续额度。 */
  rememberDormantCasts(wanted, anchors) {
    const w = this.runtime;
    const leaving = new Map();
    for (const key of this.chunks.keys()) if (!wanted.has(key)) leaving.set(key, new Set());
    for (const active of w.active) {
      if (hasDamageBudget(w, active))
        leaving.get(this.runtimeKey('active', active, anchors))?.add(active.id);
    }
    for (const kind of ['projectiles', 'fields']) for (const item of w[kind]) {
      if (item.castId) leaving.get(this.runtimeKey(kind, item, anchors))?.add(item.castId);
    }
    for (const entity of [...w.enemies, ...w.props]) {
      const ids = leaving.get(keyAt(entity));
      if (ids) for (const source of entityCastSources(entity)) ids.add(source.castId);
    }
    for (const [key, ids] of leaving) {
      if (ids.size) ((w.ext ??= {}).dormantCastChunks ??= {})[key] = [...ids];
      else delete w.ext?.dormantCastChunks?.[key];
    }
  }
  syncChunks(){
    // 区块绑定的状态与计时器必须挂在 props / enemies 实体上随区块休眠；w.ext 只保存世界级状态。
    const p=this.runtime.player,{cx,cy}=chunkAt(p.x,p.y);
    if(this.center?.cx===cx&&this.center?.cy===cy){this.discoverFieldSites();return;}
    const wanted=new Set();for(let y=cy-LOAD_RADIUS;y<=cy+LOAD_RADIUS;y++)for(let x=cx-LOAD_RADIUS;x<=cx+LOAD_RADIUS;x++)wanted.add(chunkKey(x,y));
    // 卸载通知先于检查点，系统写入实体的休眠状态随本次保存落盘。
    const previousUnloads=this.unloadedTotal;
    for(const [key,chunk] of this.chunks)if(!wanted.has(key))emitChunkUnload(this.runtime,key,chunk);
    const anchors = new Map(this.runtime.active.map(a => [a.id, a.target]));
    const newlyLoaded=[];
    const resident=new Set([...this.runtime.enemies,...this.runtime.props].map(e=>e.id));
    const worldOptions=chunkOptionsForWorld(this.world);
    const removedSet=this.runtime.removedEntityIds?.length?new Set(this.runtime.removedEntityIds):null;
    const currentKey=chunkKey(cx,cy);
    let visitedChanged=false;
    const applyChunkSync=()=>{
      if(this.chunks.size){
        this.rememberDormantCasts(wanted, anchors);
        this.save();
      }
      this.staticEntities=null;
      for(const key of this.chunks.keys())if(!wanted.has(key)){this.chunks.delete(key);this.unloadedTotal++;}
      this.runtime.enemies=this.runtime.enemies.filter(e=>wanted.has(keyAt(e)));this.runtime.props=this.runtime.props.filter(e=>wanted.has(keyAt(e)));
      for(const a of arrays)this.runtime[a]=this.runtime[a].filter(o=>wanted.has(this.runtimeKey(a,o,anchors)));
      for(const key of wanted)if(!this.chunks.has(key)){
        const [x,y]=key.split(',').map(Number);
        const chunk=this.loadGeneratedChunk(key,x,y,worldOptions);
        const saved=this.store.chunk(this.world.id,key),dt=saved?this.runtime.time-saved.time:0;
        const savedEntities=this.store.entitiesByIds(this.world.id,chunk.entities.filter(dynamic).map(e=>e.id));
        const initial=chunk.entities.filter(dynamic).map(e=>savedEntities.get(e.id)||e).filter(e=>keyAt(e)===key),more=this.store.entities(this.world.id,key);
        const byId=new Map([...initial,...more].map(e=>[e.id,e]));chunk.entities=chunk.entities.filter(e=>!dynamic(e));
        for(const e of byId.values()){
          if(resident.has(e.id)||removedSet?.has(e.id))continue;
          resident.add(e.id);shiftTimes(e,dt);
          if(e.echoUntil!=null&&e.hp<=0){(this.runtime.removedEntityIds??=[]).push(e.id);continue;}
          if(e.kind==='crate'&&e.challengeChest&&e.chestState==='claimed')e.chestNotified=true;
          if(enemy(e)){tuneMonster(this.runtime,e);this.runtime.enemies.push(e);}else this.runtime.props.push(e);
        }
        if(saved)for(const a of arrays)for(const obj of saved[a]||[]){shiftTimes(obj,dt);this.runtime[a].push(obj);}
        delete this.runtime.ext?.dormantCastChunks?.[key];
        this.chunks.set(key,chunk);this.loadedTotal++;
        newlyLoaded.push([key,chunk,dt]);
      }
      if(this.store.visit(this.world.id,currentKey))visitedChanged=true;
    };
    if(typeof this.store.transaction==='function')this.store.transaction(applyChunkSync);
    else applyChunkSync();
    if(visitedChanged)this.cachedWorlds=null;
    const dormant = this.runtime.ext?.dormantCastChunks;
    if (dormant && !Object.keys(dormant).length) delete this.runtime.ext.dormantCastChunks;
    this.center={cx,cy};this.runtime.space.structures=[...new Map([...this.chunks.values()].flatMap(c=>c.structures).map(s=>[s.id,s])).values()];
    const room=instanceStructure(this.runtime.mission);
    if(room)Object.assign(this.runtime.space,{arenaBounds:room.bounds,arenaLabel:room.name});
    removeExpiredSummons(this.runtime,this.runtime.time);
    restoreEncounterGuards(this.runtime,this.store,this.world.id);
    this.runtime.obstacles=[...this.chunks.values()].flatMap(c=>c.entities).filter(e=>isStaticObstacleKind(e.kind));
    for(const [key,chunk,dt] of newlyLoaded)emitChunkLoad(this.runtime,key,chunk,dt);
    this.discoverFieldSites();
    if(this.unloadedTotal!==previousUnloads){
      // 区块钩子也可能改变驻留实体；只保留最终仍在内存中的行。
      const id=this.world.id, keys=new Set(this.chunks.keys());
      const ids=new Set([...this.runtime.enemies,...this.runtime.props].map(e=>e.id));
      const prune=()=>this.store.pruneBaseline(id,ids,keys);
      if(this.store.committed)this.store.committed.push(prune);
      else prune();
    }
    this.peakChunks=Math.max(this.peakChunks,this.chunks.size);this.peakEntities=Math.max(this.peakEntities,this.entities().length);this.epoch++;
  }
  /** 将输入时长排入服务端模拟，并在消费后确认序号。 */
  setInput(input,{movementOnly=false}={}){
    this.lastInputActive=false;
    if(!this.world||this.runtime.paused)return false;
    const packet=input.movement,m=this.movement;
    let active=false;
    if(packet){
      if(!this.world||packet.epoch!==m.epoch||typeof packet.session!=='string'||!Array.isArray(packet.commands))return false;
      if(m.session!==packet.session){
        // 交接请求必须匹配页面观察到的控制者，已退役的输入流保持失效。
        if(m.retired.has(packet.session)||packet.claim!==true||packet.baseSession!==m.session||packet.commands.length&&packet.commands[0]?.seq!==1)return false;
        if(m.session)m.retired.add(m.session);
        this.pendingAttack=null;
        Object.assign(m,{session:packet.session,ack:0,received:0,queue:[],time:this.runtime.time,combatMoveUntil:this.runtime.player.combatMoveUntil,
          actions:[],actionAck:0,actionErrors:new Map(),sequencedMelee:false,inputRevision:0,
          meleeReadyAt:this.runtime.player.cooldowns?.melee??0});
        this.notifyMovementWaiters();
        active=true;
      }
      for(const command of packet.commands){
        if(command.seq<=m.received)continue;
        if(command.seq!==m.received+1||!Number.isFinite(command.dt)||command.dt<=0||command.dt>.05)break;
        m.queue.push({...command});m.received=command.seq;
        if(Math.abs(Number(command.x)||0)>0.01||Math.abs(Number(command.y)||0)>0.01||Boolean(command.sprint))active=true;
      }
      // 同一动作可随 POST 或心跳先到，两个入口均只入队一次。
      if(Array.isArray(packet.actions)){
        for(const a of packet.actions.slice(0,32)){
          const last=m.actions.at(-1);
          if(!a||!Number.isSafeInteger(a.id)||a.id<=(last?.id??m.actionAck))continue;
          if(a.id!==(last?.id??m.actionAck)+1||!Number.isSafeInteger(a.seq)||a.seq<0||
              a.seq>m.received||a.seq<(last?.seq??0)||!['attack','hold','cast','activate'].includes(a.type)||
              a.type!=='activate'&&(!Number.isFinite(a.target?.x)||!Number.isFinite(a.target?.y)))break;
          m.actions.push({...a});
          active=true;
          if(a.type==='hold'||a.predictsHold===true)m.sequencedMelee=true;
        }
      }
    }
    if(movementOnly){this.inputAt=this.clock;this.lastInputActive=input?.paused!==true&&active;return true;}
    if(Number.isSafeInteger(input.inputRevision)){
      if(input.inputRevision<m.inputRevision){this.lastInputActive=input?.paused!==true&&active;return true;}
      m.inputRevision=input.inputRevision;
    }
    // 只比较瞄准方向，指针沿同一射线的距离波动不算转向。
    if(Number.isFinite(input.aimX)&&Number.isFinite(input.aimY)&&(input.aimX||input.aimY)){
      const previous=this.input;
      const angle=Math.atan2(input.aimY,input.aimX)-Math.atan2(previous.aimY,previous.aimX);
      if(!(previous.aimX||previous.aimY)||Math.cos(angle)<Math.cos(0.005))active=true;
    }
    this.input={...input,x:Math.max(-1,Math.min(1,Number(input.x)||0)),y:Math.max(-1,Math.min(1,Number(input.y)||0)),sprint:Boolean(input.sprint)};
    delete this.input.movement;this.inputAt=this.clock;
    if(Math.abs(this.input.x)>0.01||Math.abs(this.input.y)>0.01||this.input.sprint||this.input.attack||this.input.attackHold)active=true;
    this.lastInputActive=input?.paused!==true&&active;
    return true;
  }
  movementState(includeActions=false){return this.world?{epoch:this.movement.epoch,session:this.movement.session,ack:this.movement.ack,time:this.movement.time,combatMoveUntil:this.movement.combatMoveUntil,
    ...(includeActions&&this.movement.actionAck?{meleeReadyAt:this.movement.meleeReadyAt}:{}),
    ...(includeActions&&this.movement.actionAck?{actionAck:this.movement.actionAck}:{})}:null;}
  /** 截止到某条输入消费移动。两个动作之间可以处理多条命令，但战斗时钟只由主 tick 推进。 */
  consumeMovement(limit=Infinity){
    const w=this.runtime,m=this.movement;
    let cursor=w.time,consumed=0;
    // 连续移动共用碰撞列表；战斗动作可能整批替换实体对象。
    let obstacles;
    const rebase=()=>{
      const shift=until=>until>cursor?w.time+(until-cursor):0;
      w.player.dashUntil=shift(w.player.dashUntil);w.player.lungeUntil=shift(w.player.lungeUntil);
      m.combatMoveUntil=shift(m.combatMoveUntil);cursor=w.time;
    };
    const actions=()=>{
      while(m.actions?.length&&m.actions[0].seq<=m.ack){
        const a=m.actions[0],melee=a.type==='attack'||a.type==='hold';
        const ready=!melee||m.time+1e-9>=(m.meleeReadyAt??0);
        // 合包可包含数刀。只在输入时钟和权威冷却都就绪时出刀，期间保留后续位移。
        if(!a.cancelled&&melee&&ready&&w.player.cooldowns.melee>w.time)return false;
        m.actions.shift();rebase();m.actionAck=a.id;
        obstacles=undefined;
        try{
          if(a.cancelled)throw new Error('移动指令未确认，动作已取消');
          if(a.type==='activate'){
            if(!this.activate())m.actionErrors.set(a.id,false);
          }
          else if(a.type==='cast')this.cast(a.slot,a.target,{overcharged:a.overcharged===true});
          else if(ready)this.strikeAt(a.target,a.type==='hold');
        }catch(error){
          // 心跳先到时保留原业务错误，随后抵达的 POST 仍能收到相同结果。
          m.actionErrors.set(a.id,error.message);
        }
        if(m.actionErrors.size>32)m.actionErrors.delete(m.actionErrors.keys().next().value);
        if(this.movement!==m)return false;
      }
      return true;
    };
    let canAdvance=actions();
    for(const command of m.queue){
      if(!canAdvance||command.seq>limit)break;
      if(!w.defeated&&!w.paused){
        if(command.dash&&w.player.dashCharges===0&&w.player.dashRechargeAt>w.time&&m.time>=w.player.dashRechargeAt)break;
        if(this.pendingAttack&&Number.isFinite(this.pendingAttack.atSeq)&&command.seq>this.pendingAttack.atSeq){
          rebase();
          const before=w.player.cooldowns?.melee;
          swordAttack(w,this.pendingAttack);this.pendingAttack=null;
          obstacles=undefined;
          if(w.player.cooldowns.melee!==before)m.combatMoveUntil=w.player.combatMoveUntil;
        }
        if(command.dash&&triggerDash(w,command.dash,{motionTime:cursor}))m.meleeReadyAt=m.time;
        obstacles??=[...(w.obstacles||[]),...w.props].filter(o=>isSolidObstacle(o,w.time));
        advanceMovement(w.space,w.player,command,command.dt,obstacles,{time:cursor,combatMoveUntil:m.combatMoveUntil});
        cursor+=command.dt;
      }
      m.time+=command.dt;m.ack=command.seq;consumed++;canAdvance=actions();
    }
    m.queue.splice(0,consumed);
    if(this.movement===m)rebase();
    this.notifyMovementWaiters();
    return consumed;
  }
  /** 点击使用按下时捕获的目标，长按额外检查闪避与剑锋的夹角。 */
  strikeAt(target,held=false){
    const w=this.runtime,p=w.player,before=p.cooldowns.melee;
    if(w.paused||w.defeated)return;
    swordAttack(w,{targetX:target.x,targetY:target.y,targetZ:target.z,targetId:target.id,surfaceId:target.surfaceId,attackHold:held});
    if(p.cooldowns.melee!==before){
      this.movement.meleeReadyAt=this.movement.time+(p.cooldowns.melee-w.time);
      this.movement.combatMoveUntil=p.combatMoveUntil;this.combatEventSeq++;
    }
  }
  /** 先消费请求携带的位置增量，再让区域判定、挥剑或施法读取玩家坐标。 */
  flushActionMovement(packet){
    if(!this.setInput({movement:packet},{movementOnly:true}))return false;
    const m=this.movement,id=packet.actionId;
    // POST 和心跳可以乱序；已经结算的动作不必等待同包更晚的输入。
    if(id!=null&&id<=m.actionAck)return true;
    const seq=id!=null?m.actions.find(a=>a.id===id)?.seq:packet.seq??packet.commands.at(-1)?.seq??m.ack;
    if(!Number.isSafeInteger(seq)||seq<0||seq>m.received)return false;
    const w=this.runtime,{x,y,z}=w.player;
    this.consumeMovement(seq);
    if(this.movement!==m)return true;
    w.distance+=Math.hypot(w.player.x-x,w.player.y-y,w.player.z-z);
    if(w.player.x!==x||w.player.y!==y)this.syncChunks();
    return m.ack>=seq;
  }
  actionResult(packet){
    const m=this.movement;
    if(m.actionErrors?.get(packet.actionId)===false)return false;
    if(m.actionErrors?.has(packet.actionId))throw new Error(m.actionErrors.get(packet.actionId));
    return m.actionAck>=packet.actionId;
  }
  /** 停机时废弃未消费的动作，并唤醒等待权威确认的请求。 */
  stopInput(){
    if(this.movement){
      this.movement.epoch=randomUUID();
      this.movement.queue.length=0;
      this.movement.actions=[];
    }
    this.pendingAttack=null;
    this.notifyMovementWaiters();
  }
  notifyMovementWaiters(){
    if(this.movementWaiters)for(const check of this.movementWaiters)check();
  }
  /** HTTP 只在真实冷却或充能阻挡动作时等待主 tick。返回成功时施法保存已结束。 */
  async completeInputAction(type,data,perform){
    const packet=data.movement,result=perform(),m=this.movement;
    if(!packet||!this.runtime||this.runtime.paused||this.runtime.defeated||
       packet.epoch!==m.epoch||packet.session!==m.session)return result;
    const id=packet.actionId;
    const edge=id==null?null:m.actions?.find(a=>a.id===id);
    const seq=edge?.seq??packet.seq??packet.commands?.at?.(-1)?.seq??m.ack;
    // 冲刺已经执行或可靠入队，权威位置与实际消费的 ack 随 SSE 到达。
    if(type==='dash'&&result===true)return true;
    if(!edge&&(type==='cast'||type==='activate'))return result;
    if(!edge&&(!Number.isSafeInteger(seq)||seq<=m.ack||seq>m.received||id!=null))return result;
    const ready=await new Promise(resolve=>{
      const waiters=this.movementWaiters??=new Set();
      const finish=ok=>{waiters.delete(check);clearTimeout(timer);resolve(ok);};
      const check=()=>{
        if(!this.runtime||this.runtime.paused||this.runtime.defeated||this.movement!==m||
           m.epoch!==packet.epoch||m.session!==packet.session)finish(false);
        else if(m.ack>=seq&&(id==null||m.actionAck>=id))finish(true);
      };
      const timer=setTimeout(()=>{
        if(edge)edge.cancelled=true;
        if(type==='dash')for(const c of m.queue)if(c.seq===seq)delete c.dash;
        finish(false);
      },5000);
      waiters.add(check);check();
    });
    if(!ready)return false;
    if(id!=null)return this.actionResult(packet);
    return result===false?perform():result;
  }
  awakenAtLocation(){
    if(this.runtime?.mission?.id==='T2'&&!this.profile.state.windAwakened&&((this.runtime.player.z??0)<=-3.2||this.runtime.player.layer==='basement')){
      this.profile.awakenWind();this.applyBonuses();this.syncEquippedSkills();this.save();
      this.message='已在地下唤醒【风之共鸣】！E 槽与数字槽扩展已开放，按 R 装配第二道法术。';
    }
  }
  researchSubmitted(){if(!this.runtime)return;markMilestone(this.runtime,'research');this.runtime.stats.researchSubmitted=(this.runtime.stats.researchSubmitted||0)+1;this.save();}
  togglePause(paused){
    const w=this.runtime;
    if(!w||w.defeated)return;
    const next=typeof paused==='boolean'?paused:!w.tacticalPaused;
    if(next===w.tacticalPaused)return;
    w.tacticalPaused=next;
    w.paused=next;
    // 暂停或恢复前发送的输入包不能跨过该边界重放。
    Object.assign(this.movement,{epoch:randomUUID(),ack:0,received:0,time:w.time,actions:[],actionAck:0,actionErrors:new Map(),sequencedMelee:false,inputRevision:0});
    this.movement.queue.length=0;
    this.pendingAttack=null;
    this.input={};this.inputAt=this.clock;
    this.notifyMovementWaiters();
    this.message=next?'战术暂停中 · 按 T 继续战斗':'已恢复战斗';
    this.save();this.epoch++;
  }
  tick(dt){
    // 浏览器移动输入只消费一次，战斗独立按 30 Hz 推进；旧的方向输入仍由 stepWorld 处理。
    this.clock+=dt;if(!this.world)return;const w=this.runtime,input=this.clock-this.inputAt<1.2?this.input:{},before={x:w.player.x,y:w.player.y,z:w.player.z,combatMoveUntil:w.player.combatMoveUntil};
    const m=this.movement;
    if(w.paused){
      if(w.tacticalPaused){m.queue.length=0;this.pendingAttack=null;}
      m.time=w.time;
      if(this.clock-this.savedAt>=2.5)this.save();
      return;
    }
    this.awakenAtLocation();
    const lastEffId=w.effects.at(-1)?.id,lastProjId=w.projectiles.at(-1)?.id,prevMeleeCd=w.player.cooldowns?.melee??0;
    const idle=!this.world?.transient&&(input.paused||this.clock-this.inputAt>=1.2);
    if(m.session){
      const consumed=this.consumeMovement();
      if(this.movement!==m)return;
      let autoTime=0;
      if(!idle&&!w.defeated&&!consumed&&m.automaticDash&&w.player.dashUntil>w.time){
        const obstacles=[...(w.obstacles||[]),...w.props].filter(o=>isSolidObstacle(o,w.time));
        advanceMovement(w.space,w.player,{},dt,obstacles,{time:w.time});autoTime=dt;
      }
      // 把未消费的位移窗口平移到下一快照，空网络帧不能吞掉闪避或突刺。
      const nextTime=w.time+(idle||w.defeated?0:dt);
      const shift=until=>until>w.time+autoTime?nextTime+(until-w.time-autoTime):0;
      w.player.dashUntil=shift(w.player.dashUntil);w.player.lungeUntil=shift(w.player.lungeUntil);
      m.combatMoveUntil=shift(m.combatMoveUntil);
      if(!w.player.dashUntil)m.automaticDash=false;
      m.time=Math.max(nextTime,m.time);
    }
    if(idle){
      this.pendingAttack=null;
      delete this.input.attack;
      delete this.input.attackHold;
      w.distance+=Math.hypot(w.player.x-before.x,w.player.y-before.y,w.player.z-before.z);
      if(!this.world?.transient){
        this.syncChunks();
        if(!input.paused)this.stepTrial(dt);
        stepInstance(this);
        if(!w.paused&&!w.defeated&&listSimSystems().some(s=>s.id===NEMESIS_SYSTEM_ID))flushNemesisCodex(w,this.profile);
        if(this.clock-this.savedAt>=2.5)this.save();
      }else if(!input.paused){
        this.stepTrialRange(dt);
      }
      return;
    }
    let stepInput=m.sequencedMelee&&input.attack?{...input,attack:false}:input;
    if(this.pendingAttack&&!w.paused&&!w.defeated){
      stepInput={...input,...this.pendingAttack,attack:true};this.pendingAttack=null;
    }
    const beforeStepMelee=w.player.cooldowns?.melee;
    removeExpiredSummons(w,w.time+dt);
    stepWorld(w,stepInput,dt,{locomotion:!m.session});
    // 单击攻击消费后立即清除；按住左键连挥保留至冷却结束出刀、松手、冲刺或超时清理。
    if(!this.input.attackHold)delete this.input.attack;
    if(m.session&&w.player.cooldowns?.melee!==beforeStepMelee&&stepInput.attack)m.combatMoveUntil=w.player.combatMoveUntil;
    const registered=new Set(listSimSystems().map(s=>s.id));
    if(!registered.has('modifiers')){const zone=evaluateZoneModifiers(w);if(zone!==null||w.player.zone!=null)w.player.zone=zone;}
    if(!registered.has('companions')&&(w.companions?.length||w.ext?.chips?.anchor))stepCompanions(w,dt);
    if(!registered.has('mechanisms')&&(w.props.some(e=>['plant-pad','wind-turbine','refract-prism'].includes(e.kind))||w.space?.structures?.some(s=>s.mistZones?.length)))stepMechanisms(w,dt);
    if(!w.defeated&&!w.paused)batheInSpring(w,dt);
    w.distance+=Math.hypot(w.player.x-before.x,w.player.y-before.y,w.player.z-before.z);
    if(this.world?.transient){
      this.stepTrialRange(dt);
    }else{
      this.activateTotemPlates();this.stepTrial(dt);this.collectSalvage();removeExpiredSummons(w,w.time,true);this.syncChunks();this.awakenAtLocation();
      stepInstance(this);
    }
    const tailEff=w.effects.at(-1);
    if((tailEff&&tailEff.id!==lastEffId&&['slash','cast','overcharge','resonance'].includes(tailEff.kind))
      ||w.projectiles.at(-1)?.id!==lastProjId
      ||(w.player.cooldowns?.melee??0)!==prevMeleeCd){
      this.combatEventSeq++;
    }
    const note=w.journal.at(-1);if(note?.id!==this.lastNote){this.lastNote=note?.id;if(note?.kind==='failure'||note?.kind==='combat'&&note.text.includes('坠落'))this.message=note.text;}
    if(w.defeated)this.message='已失去战斗能力。按 M 返营休整后继续，已完成的修改保留。';
    if(!this.world?.transient && this.clock-this.savedAt>=2.5)this.save();
  }
  stepTrialRange(dt){
    const w=this.runtime;
    if(!w||w.mission?.kind!=='range')return;
    delete w.removedEntityIds;
    if(w.paused)return;
    const m=w.mission,opts=m.rangeOptions??={manaMode:'infinite',dummyPreset:'static',immortal:true};
    if(typeof opts.immortal!=='boolean')opts.immortal=true;
    const immortal=opts.immortal!==false;
    const p=w.player;
    p.hp=p.maxHp;
    if(opts.manaMode==='infinite'){p.mana=p.maxMana;this.clampRangeCooldowns();}
    w.defeated=false;
    if(w.drops?.length)w.drops=[];
    const respawns=m.dummyRespawns??={},tracked=m.dummyHp??={};
    const stats=m.rangeStats??=freshRangeStats(w.time);
    let dealt=0;
    for(const spec of rangeDummySpecs(opts.dummyPreset)){
      const alive=w.enemies.find(e=>e.id===spec.id);
      let specDealt=0;
      if(alive){
        const rawPool=alive.hp+Math.max(0,alive.shield||0);
        const pool=Math.max(0,rawPool),prev=tracked[spec.id];
        if(Number.isFinite(prev)&&prev>pool){specDealt=prev-pool;dealt+=specDealt;}
        if(immortal&&alive.hp<Math.max(1,alive.maxHp*0.2))alive.hp=alive.maxHp;
        tracked[spec.id]=Math.max(0,alive.hp)+Math.max(0,alive.shield||0);
      }
      if(alive&&(immortal||alive.hp>0)){
        delete respawns[spec.id];
        holdRangeDummy(w,alive,spec);
        if(spec.rangeRole==='caster')stepRangeCaster(w,alive,spec,dt);
        else if(spec.rangeRole==='shield')stepRangeShield(w,alive);
        else if(spec.rangeRole==='blink')stepRangeBlink(w,alive,specDealt);
        continue;
      }
      if(alive)w.enemies=w.enemies.filter(e=>e!==alive);
      respawns[spec.id]??=w.time+1.2;
      if(w.time>=respawns[spec.id]){
        delete respawns[spec.id];
        const fresh=makeRangeDummy(spec,w.time);
        w.enemies.push(fresh);
        tracked[spec.id]=fresh.hp+(fresh.shield||0);
      }
    }
    if(dealt>0){
      const amount=Math.round(dealt*10)/10;
      stats.totalDmg=Math.round((stats.totalDmg+amount)*10)/10;
      stats.lastCastDmg=Math.round((stats.lastCastDmg+amount)*10)/10;
      stats.hits++;
      stats.firstHitAt??=w.time;stats.lastHitAt=w.time;
    }
    if(stats.firstHitAt!=null)stats.dps=Math.round(stats.totalDmg/Math.max(1,stats.lastHitAt-stats.firstHitAt));
    this.stepRangeProps();
  }
  /** 无限魔力模式下把法术槽冷却压到 0.5 秒内；近战、冲刺等动作冷却保持原样。 */
  clampRangeCooldowns(){
    const w=this.runtime,cds=w?.player?.cooldowns;
    if(!cds)return;
    const cap=w.time+RANGE_RAPID_COOLDOWN;
    for(const key of Object.keys(cds)){
      if(!(ALL_SLOTS.includes(key)||key.startsWith('borrowed')))continue;
      if(cds[key]>cap)cds[key]=cap;
    }
  }
  /** 西区爆炸桶 3 秒后复位；古木压板被植物图腾压下 8 秒后自动抬起；上升气流常驻。 */
  stepRangeProps(){
    const w=this.runtime,m=w.mission,respawns=m.propRespawns??={};
    for(const id of RANGE_RESPAWN_PROPS){
      const alive=w.props.find(e=>e.id===id);
      if(alive&&alive.hp>0){delete respawns[id];continue;}
      if(alive)w.props=w.props.filter(e=>e!==alive);
      respawns[id]??=w.time+3;
      if(w.time>=respawns[id]){
        delete respawns[id];
        const spec=rangeLayout().props.find(e=>e.id===id);
        if(spec)w.props.push({...spec});
      }
    }
    for(const prop of w.props){
      if(prop.kind==='wind-turbine'&&prop.rangeAlwaysOn){prop.active=true;prop.chargedUntil=w.time+4;continue;}
      if(prop.kind!=='plant-pad')continue;
      if(prop.active){
        if(w.time>=(prop.rangeResetAt??0)){prop.active=false;if(w.ext?.unlockedPads)delete w.ext.unlockedPads[prop.id];}
        continue;
      }
      if(!plantTotemOnPad(w,prop))continue;
      prop.active=true;prop.rangeResetAt=w.time+8;
      ((w.ext??={}).unlockedPads??={})[prop.id]=true;
      this.message='古木压板被植物图腾压下（演示），8 秒后复位。';
    }
  }
  /** 靶场一键选项：魔力模式、木桩预设、锁血不死、假人复位与伤害统计清零；只改内存，不写存档。 */
  setRangeOptions(data={}){
    const w=this.runtime;
    if(!w||w.mission?.kind!=='range')throw new Error('当前不在法术靶场中');
    const m=w.mission,opts=m.rangeOptions??={manaMode:'infinite',dummyPreset:'static',immortal:true};
    if(typeof opts.immortal!=='boolean')opts.immortal=true;
    const notes=[];
    if(data.manaMode!=null){
      if(!RANGE_MANA_MODES.includes(data.manaMode))throw new Error('未知的魔力模式');
      if(opts.manaMode!==data.manaMode){
        opts.manaMode=data.manaMode;
        if(data.manaMode==='infinite'){w.player.mana=w.player.maxMana;this.clampRangeCooldowns();}
        notes.push(data.manaMode==='infinite'?'无限魔力 · 0.5 秒冷却':'真实魔力与冷却');
      }
    }
    if(data.immortal!=null){
      if(typeof data.immortal!=='boolean')throw new Error('未知的锁血选项');
      if(opts.immortal!==data.immortal){
        opts.immortal=data.immortal;
        if(opts.immortal){
          for(const spec of rangeDummySpecs(opts.dummyPreset)){
            const alive=w.enemies.find(e=>e.id===spec.id);
            if(alive&&alive.hp<=0){alive.hp=alive.maxHp;delete m.dummyRespawns?.[spec.id];}
            else if(!alive){
              const fresh=makeRangeDummy(spec,w.time);
              w.enemies.push(fresh);delete m.dummyRespawns?.[spec.id];
              (m.dummyHp??={})[spec.id]=fresh.hp+(fresh.shield||0);
            }
          }
        }
        notes.push(opts.immortal?'锁血不死':'可击杀模式');
      }
    }
    let presetChanged=false;
    if(data.dummyPreset!=null){
      if(!RANGE_DUMMY_PRESETS.includes(data.dummyPreset))throw new Error('未知的木桩预设');
      if(opts.dummyPreset!==data.dummyPreset){
        const before=new Set(rangeDummySpecs(opts.dummyPreset).map(s=>s.id));
        opts.dummyPreset=data.dummyPreset;
        const keep=rangeDummySpecs(opts.dummyPreset);
        const keepIds=new Set(keep.map(s=>s.id));
        w.enemies=w.enemies.filter(e=>!before.has(e.id)||keepIds.has(e.id));
        if(w.projectiles?.length)w.projectiles=w.projectiles.filter(b=>b.tag!=='range-caster');
        m.dummyHp={};
        for(const spec of keep){
          let alive=w.enemies.find(e=>e.id===spec.id);
          if(!alive){alive=makeRangeDummy(spec,w.time);w.enemies.push(alive);delete m.dummyRespawns?.[spec.id];}
          m.dummyHp[spec.id]=Math.max(0,alive.hp)+Math.max(0,alive.shield||0);
        }
        presetChanged=true;
        notes.push(RANGE_PRESET_LABELS[opts.dummyPreset]);
      }
    }
    if(data.resetDummies){
      const specs=rangeDummySpecs(opts.dummyPreset);
      const specIds=new Set(specs.map(s=>s.id));
      w.enemies=w.enemies.filter(e=>!e.rangeDummy&&!specIds.has(e.id));
      if(w.projectiles?.length)w.projectiles=w.projectiles.filter(b=>b.tag!=='range-caster');
      m.dummyRespawns={};
      m.dummyHp={};
      for(const spec of specs){
        const fresh=makeRangeDummy(spec,w.time);
        w.enemies.push(fresh);
        m.dummyHp[spec.id]=fresh.hp+(fresh.shield||0);
      }
      notes.push('靶场假人已复位');
    }
    if(data.resetStats||presetChanged){m.rangeStats=freshRangeStats(w.time);if(data.resetStats)notes.push('伤害统计已清零');}
    this.rangePrefs={manaMode:opts.manaMode,dummyPreset:opts.dummyPreset,immortal:opts.immortal!==false};
    this.epoch++;
    if(notes.length===1&&data.resetDummies&&notes[0]==='靶场假人已复位')this.message='靶场假人已复位。';
    else if(notes.length)this.message='靶场设置：'+notes.join('，')+'。';
    return {rangeOptions:{...opts},rangeStats:{...m.rangeStats}};
  }
  /** 收录击败法团或秘典精英后掉落的缴获法术：沙箱复核后写入魔法库并标记为缴获来源。 */
  claimCapturedSpell(data={}){
    const w=this.runtime,offer=w?.capturedSpellOffer;
    if(!offer)throw new Error('当前没有可收录的缴获法术');
    if(data.id!=null&&data.id!==offer.id)throw new Error('这道缴获法术已失效');
    if(!offer.spell||typeof offer.spell.source!=='string'||!offer.spell.source.trim())throw new Error('这道缴获法术暂时无法收录');
    const spell=normalizeSharedSpell({...offer.spell,name:offer.spell.name||offer.name,element:offer.spell.element||offer.element});
    this.verifySharedSpellSandbox(spell);
    const existing=this.library.find(s=>s.source===spell.source&&s.name===spell.name);
    let entry=existing;
    if(!existing){
      let id='captured-'+sharedSpellId(spell).slice(7);
      if(this.library.some(s=>s.id===id))id=`${id}-${randomUUID().slice(0,6)}`;
      entry=this.recordSkill({...spell,id,version:1,captured:true,capturedFrom:String(offer.sourceName||'').slice(0,24)});
    }
    delete w.capturedSpellOffer;
    try{this.profile.recordBestiaryDiscovery?.('codex',offer.spellId??entry.id);}catch{}
    this.cachedWorlds=null;this.epoch++;
    this.message=existing?`魔法库已收录「${entry.name}」。`:`已收录缴获法术「${entry.name}」，可在工坊修订或融合。`;
    this.save();
    return {entry,duplicate:Boolean(existing)};
  }
  stepTrial(dt){
    const w=this.runtime;
    if(w.mission?.kind!=='trial'||w.paused||w.defeated)return;
    // 独立运行的世界也要结算哨兵落地；已由伤害钩子结算的守卫生命为零。
    if(w.mission.id==='T2')for(const e of w.enemies){
      if(e.fallOutKill&&e.hp>0&&!e.fall&&(e.layer==='ground'||e.layer==='basement'))
        damage(w,e,e.hp,{team:'environment'});
    }
    let opened;
    stepTrialFeatures(w,dt,{onUnlockGate:gate=>{opened=gate;}});
    if(opened){this.message=opened.name+'已开启。';this.epoch++;this.save();}
  }
  nearby(){
    if(!this.runtime)return null;const w=this.runtime;
    const distance=e=>Math.hypot(e.x-w.player.x,e.y-w.player.y,(e.z??0)-w.player.z);
    const tier=this.profile?.state?.tier??w.player?.tier??0;
    const interactive=[...w.props,...w.enemies.filter(e=>e.poiKind)].filter(e=>distance(e)<2.4&&
      (steleInteraction(w,e)||descentInteraction(w,e)||manualGateInteraction(w,e)||instanceInteraction(w,e,tier)||siteInteraction(e)||e.kind==='beacon'&&!e.active&&!e.poiKind)&&visible(w.space,w.player,e));
    const defaultNearby=interactive.sort((a,b)=>distance(a)-distance(b))[0]||null;
    if(defaultNearby){
      const label=steleInteraction(w,defaultNearby)||descentInteraction(w,defaultNearby)||manualGateInteraction(w,defaultNearby)||instanceInteraction(w,defaultNearby,tier)||siteInteraction(defaultNearby);
      if(label)return {...defaultNearby,label};
    }
    const resolved=resolveInteractPriority(w,defaultNearby);
    if(resolved!==defaultNearby)return resolved;
    return companionInteractPriority(w)||defaultNearby;
  }
  /** 激活设备或唤醒休整巡修员，并立即同步权限。 */
  activate(data={}){
    if(!this.runtime||this.runtime.paused||this.runtime.defeated)return false;
    if(data.movement){
      const m=this.movement;
      if(!this.flushActionMovement(data.movement))return false;
      if(data.movement.actionId!=null)return this.movement!==m||this.actionResult(data.movement);
    }
    this.combatEventSeq++;
    const e=this.nearby();if(!e){this.message='靠近本层设备后按 F。';return false;}
    if(steleInteraction(this.runtime,e)){
      this.message=borrowTrialManual(this.runtime,e);
      // 秘典仅在本次试炼有效，检查点仍需保存刚消费的移动。
      this.save();return true;
    }
    const descent=activateDescentDraft(this.runtime,e);
    if(descent){
      this.inputAt=this.clock;
      this.input={...this.input,paused:false};
      this.save();
      this.message=descent;
      return true;
    }
    const manualGate=openManualGate(this.runtime,e);
    if(manualGate){
      this.message=manualGate;
      this.epoch++;
      this.save();
      return true;
    }
    const tier=this.profile?.state?.tier??this.runtime.player?.tier??0;
    if(instanceInteraction(this.runtime,e,tier)||siteInteraction(e)){
      const entity=this.runtime.props.find(p=>p.id===e.id)||this.runtime.enemies.find(p=>p.id===e.id);
      this.withRoomCheckpoint(()=>{
        if(this.runtime.mission?.abyss&&activateAbyss(this,entity))return;
        if(this.runtime.mission?.gauntlet&&activateGauntlet(this,entity))return;
        if(siteInteraction(entity))useFieldSite(this,entity);
      });
      return true;
    }
    if(e.kind==='revive-companion'){
      const comp=this.runtime.companions?.find(c=>c.id===e.id);
      const shortName=!comp?.variant||comp.variant==='companion'?'巡修员':(comp.name||'随行伙伴');
      if(!reviveCompanion(this.runtime,e.id))return false;
      this.save();this.message=`已唤醒${shortName}，重新投入协同防线。`;return true;
    }
    if(e.trigger==='plant-decoy'){this.message='在古木压板上布置植物图腾，即可唤醒终端。';return false;}
    if(e.lockedBy&&!this.runtime.ext?.unlockedPads?.[e.lockedBy]&&!this.runtime.props.some(p=>p.id===e.lockedBy&&p.active)){
      this.message=this.runtime.mission?.kind==='trial'?'终端被封印：请先在「古木重力压板」上布置植物图腾，打开吊桥闸门后再点亮大厅终端。':'遗迹核心被封印：请先在同遗迹「古木重力压板」上施放植物图腾解除封锁。';return false;
    }
    const blocked=teachingBlocker(this.runtime,e);if(blocked){this.message=blocked;return false;}
    const ctx={world:this.world,profile:this.profile,store:this.store,mission:this.runtime.mission,library:this.library,dataDir:this.dataDir,sessionKey:this.sessionKey};
    const gateBlocked=checkBeaconGate(this.runtime,e,ctx);if(gateBlocked){this.message=gateBlocked;this.epoch++;this.save();return true;}
    this.lightBeacon(e);
    return true;
  }

  lightBeacon(e){
    // 压板解锁、节点进度和档案奖励随同一检查点提交。
    this.withRoomCheckpoint(()=>{
      e.active=true;
      if(e.trigger==='plant-decoy')(this.runtime.ext.unlockedPads??={})[e.id]=true;
      this.onBeaconLit(e);
      this.applyBonuses();this.syncEquippedSkills();this.save();
    });
  }

  /** 奖励与房间状态共同提交；失败时从上次完整检查点恢复。 */
  withRoomCheckpoint(operation){
    if(this.store.isTransaction??this.store.db?.isTransaction)return operation();
    const worldId=this.world.id,priorProfile=this.profile.state;
    try{return this.store.transaction(operation);}
    catch(error){
      this.profile.state=priorProfile;this.profile.version++;this.cachedWorlds=null;
      this.world=null;this.enter(worldId,{deferSave:true});throw error;
    }
  }
  chooseAbyssBoon(boonId){return chooseAbyssBoon(this,boonId);}
  rerollAbyssBoons(){return rerollAbyssBoons(this);}

  /** 在同一检查点结算当前房间的事件选项（事务前完成参数与费用预检）。 */
  chooseMissionEvent(choiceId, options = {}){
    const w=this.runtime,m=w?.mission;
    if(!m||!(m.abyss||m.gauntlet)||m.settled||w.defeated)throw new Error('当前无法处理肉鸽事件');
    if(!m.pendingEvent)throw new Error('当前没有可处理的肉鸽事件');
    if(options.eventId!=null&&options.eventId!==m.pendingEvent.id)throw new Error('事件已过期或与当前房间不匹配');
    if(options.runId!=null&&options.runId!==m.runId)throw new Error('当前行动批次已变更，事件选项已失效');
    if(!m.pendingEvent.choices.some(c=>c.id===choiceId))throw new Error('无效的事件选项');
    if(choiceId==='forge-temper')this.profile.checkSalvageCost(12);
    if(choiceId==='broker-relic')this.profile.checkSalvageCost(20);
    return this.withRoomCheckpoint(()=>resolveRogueEventChoice(this,choiceId,{
      eventId:options.eventId,runId:options.runId,
      structure:instanceStructure(m),onSpawnEnemy:m.abyss?prepareAbyssEventEnemy:undefined,
    }));
  }

  /** 古木庭压板由同层存活的植物图腾触发，后台研发不阻塞机关。 */
  activateTotemPlates(){
    const w=this.runtime;if(!w)return;
    for(const plate of w.props.filter(p=>p.trigger==='plant-decoy'&&(p.kind==='beacon'?!p.active:!w.ext.unlockedPads?.[p.id]))){
      if(!plantTotemOnPad(w,plate))continue;
      if(plate.kind==='beacon'){this.lightBeacon(plate);continue;}
      plate.active=true;
      (w.ext.unlockedPads??={})[plate.id]=true;
      if(w.mission?.abyss)this.message='古木重力压板已激活！圣殿巨卫护甲已被击碎。';
      else if(w.mission?.kind==='trial')this.message='古木重力压板已激活！吊桥闸门已开启，快过桥点亮大厅终端。';
      else this.message='古木重力压板已激活！同遗迹核心的封印已解除，快去点亮核心。';
      this.save();
    }
  }
  /** 击毁回收：敌人、木箱、易燃罐被摧毁时结算残骸材料，同一实体只结算一次（标记随实体存档）；挑战箱单独结算并防重。 */
  collectSalvage(){
    if(this.world?.transient)return;
    const batch = [], encounters = [], chests = [], kinds = [];
    let total = 0;
    for (const e of [...this.runtime.enemies, ...this.runtime.props]) {
      if (!(e.hp <= 0)) continue;
      if (!e.defeated && (e.poiKind === 'hunt-circle' || e.poiKind === 'corrupt-obelisk')) encounters.push(e);
      if (e.kind === 'crate' && e.challengeChest) {
        if (e.chestState !== 'claimed' || !e.chestNotified) chests.push(e);
        continue;
      }
      const value = ECONOMY.rewards.kill[e.kind];
      if (value && !e.salvaged) {
        batch.push(e);
        kinds.push(e.name || e.kind);
        total += value;
      }
    }
    if (!batch.length && !encounters.length && !chests.length) return;
    const priorProfile = this.profile.state, priorVersion = this.profile.version;
    const flags = ['salvaged', 'defeated', 'chestState', 'pendingChestClaim', 'chestNotified'];
    // 同一实体可能同时属于遭遇和普通回收；保留旧存档中字段缺省的形态。
    const snapshots = new Map();
    for (const e of new Set([...batch, ...encounters, ...chests])) {
      snapshots.set(e, Object.fromEntries(flags.filter(key => Object.hasOwn(e, key)).map(key => [key, e[key]])));
    }
    let message = this.message;
    try {
      this.store.transaction(() => {
        for (const e of encounters) {
          e.defeated = true;
          const base = e.poiKind === 'hunt-circle' ? {rp:5, salvage:12} : {rp:6};
          const claimId = (this.runtime.worldInstanceId || this.world.id) + ':' + e.id;
          const reward = this.profile.grant(base, 'field-encounter', e.name, claimId);
          const summary = formatGrantedReward(reward ?? {});
          message = e.name + '已清除' + (summary ? '，' + summary : '');
        }
        for (const e of batch) e.salvaged = true;
        if (total) {
          const fort = this.runtime.player?.buffs ? getBuffPower(this.runtime.player, 'fortune', this.runtime.time) : 0;
          const scaledTotal = fort > 0 ? Math.round(total * Math.min(5, fort)) : total;
          this.profile.grant({salvage:scaledTotal}, 'salvage', `回收 ${kinds.join('、')}`);
        }
        for (const chest of chests) {
          // 已领的挑战箱只补记通知；未领的仍使用原来的宝箱领取凭据。
          if (chest.chestState !== 'claimed') triggerChallengeChest(this.runtime, chest, {
            world:this.world, profile:this.profile, store:this.store, mission:this.runtime.mission,
            library:this.library, dataDir:this.dataDir, sessionKey:this.sessionKey,
          });
          chest.salvaged = chest.chestNotified = true;
          message = this.challengeChestMessage();
        }
        this.save();
      });
    } catch (error) {
      this.profile.state = priorProfile;
      this.profile.version = priorVersion;
      for (const [e, prior] of snapshots) {
        for (const key of flags) {
          if (Object.hasOwn(prior, key)) e[key] = prior[key];
          else delete e[key];
        }
      }
      throw error;
    }
    this.message = message;
    this.epoch += chests.length;
    this.cachedWorlds = null;
  }
  challengeChestMessage(){
    return chestRewardMessage(this.profile.state.difficulty,this.profile.state.tier);
  }
  /** 信标点亮后的成长结算：持久世界给信标奖励，任务实例推进节点目标。 */
  onBeaconLit(e){
    this.cachedWorlds=null;
    this.landmarkCache=null;
    if(e.watchtowerBeacon)this.towerSurveys.delete(e.id.split(':')[0]);
    emitBeaconLit(this.runtime,e,{scheduler:this.scheduler,ledger:this.ledger,world:this.world,profile:this.profile,store:this.store,mission:this.runtime.mission,library:this.library,dataDir:this.dataDir,sessionKey:this.sessionKey});
    const m=this.runtime?.mission?.id?this.runtime.mission:null,rawNode=nodeOf(e.id),node=m?.kind==='raid'?resolveRaidNode(rawNode):rawNode,display=nodeName(rawNode||node);
    if(!m){
      const {reward:r,note}=this.profile.rewardCredit(scaleReward(ECONOMY.rewards.beacon,this.profile.state.difficulty),`${this.world.name} · ${e.name}`);
      const claimId=`${this.runtime.worldInstanceId||this.world.id}:beacon:${e.id}`;
      const granted=this.profile.change('beacon',note,s=>{
        s.researchPoints+=r.rp;s.salvage+=r.salvage;s.restoredBeacons++;return r;
      },r.rp,r.salvage,claimId);
      const summary=formatGrantedReward(granted);this.message=`${e.name}已点亮${summary?`。${summary}`:''}。`;return;
    }
    if(!node||!m.nodes.includes(node)||m.restored.includes(node)){this.message=`${e.name}已点亮，但不是本次目标节点。`;return;}
    m.restored.push(node);const def=MISSIONS[m.id],progress=`（${m.restored.length} / ${m.need}）`;
    if(m.kind==='raid'){
      const r=this.profile.grant(ECONOMY.rewards.raidNode,'raid-node',`区域行动 · 恢复${display}`,`raidNode:${m.runId}:${node}`);const nodeSummary=formatGrantedReward(r);this.message=`${display}已恢复${progress}${nodeSummary?`。${nodeSummary}`:''}。`;
      if(!m.completed&&m.restored.length>=m.need){m.completed=true;const s=this.profile.grant(ECONOMY.rewards.raidSuccess,'raid-success','区域行动完成','raidSuccess:'+m.runId);const up=this.profile.raiseTier(def.grantsTier);const sSummary=formatGrantedReward(s);this.message=`前哨网络已恢复！${sSummary}${up?`${sSummary?'。':''}权限跃迁：${tierInfo(def.grantsTier).title}`:''}。可继续恢复剩余节点，或按 M 返回据点。`;}
      else if(m.restored.length===m.nodes.length){const f=this.profile.grant(ECONOMY.rewards.raidFullRestore,'raid-full','区域行动三节点全恢复','raidFull:'+m.runId);const fSummary=formatGrantedReward(f);this.message=`三处节点全部恢复！${fSummary?`额外${fSummary}。`:''}按 M 返回据点。`;}
      return;
    }
    if(m.restored.length<m.need){this.message=`${display}已点亮${progress}。`;return;}
    if(m.completed)return;m.completed=true;m.settled=true;const res=this.profile.clearTrial(m.id,m.runId);
    this.recordRetentionOnClear('trial_clear',m.id);
    const resSummary=formatGrantedReward(res.reward);
    this.message=`${def.short}${res.first?'已通关':'练习已通关'}！${resSummary}${res.tierUp?`${resSummary?'。':''}权限跃迁：${tierInfo(def.grantsTier).title}`:''}。可按 M 键返回营地。`;
  }
  attack(target={}){
    if(!this.runtime||this.runtime.paused||this.runtime.defeated)return false;
    const p=this.runtime.player,x=Number.isFinite(target.x)?target.x:p.x+p.aimX,y=Number.isFinite(target.y)?target.y:p.y+p.aimY;
    const aim={aimX:x-p.x,aimY:y-p.y,targetX:x,targetY:y,targetZ:target.z,targetId:target.id,surfaceId:target.surfaceId};
    const packet=target.movement;
    if(packet?.actionId!=null){
      if(!this.flushActionMovement(packet))return false;
      return this.actionResult(packet);
    }
    if(packet&&!this.setInput({movement:packet},{movementOnly:true}))return false;
    this.inputAt=this.clock;
    this.pendingAttack={...aim,atSeq:this.movement.session?(packet?.seq??packet?.commands.at(-1)?.seq??this.movement.received):null};
    return true;
  }
  dash(data={}){
    if(!this.runtime||this.runtime.paused||this.runtime.defeated)return false;
    if(data.movement){
      // 在请求内走完闪避前缀；冷却挡住的边沿仍留在原队列等待权威 tick。
      const packet=data.movement,flushed=this.flushActionMovement(packet),m=this.movement;
      if(!Array.isArray(packet.commands)||packet.session!==m.session||packet.epoch!==m.epoch)return false;
      const edge=packet.commands.findLast(command=>command.dash);
      if(!flushed&&(!edge || !m.queue.some(c=>c.seq===edge.seq&&c.dash)))return false;
      if(!edge||edge.seq>=this.movement.received){
        delete this.input.attack;delete this.input.attackHold;
      }
      if(edge)return true;
    }else if(this.movement.session)return false;
    if(this.input.paused)return false;
    delete this.input.attack;delete this.input.attackHold;
    if(this.pendingAttack&&!data.movement){
      swordAttack(this.runtime,this.pendingAttack);
      this.pendingAttack=null;
    }
    this.inputAt=this.clock;
    const accepted=triggerDash(this.runtime,data);
    if(accepted)this.movement.automaticDash=true;
    return accepted;
  }
  /** 按档案解锁的六槽或独立借用秘典键施法，转发长按过载选项。 */
  cast(slot,target,options={}){
    if(this.runtime?.tacticalPaused)return false;
    if(options.movement){
      if(!this.flushActionMovement(options.movement))return false;
      if(options.movement.actionId!=null)return this.actionResult(options.movement);
    }
    if(!this.runtime||this.runtime.defeated)throw new Error('先进入世界');
    const borrowed=this.runtime.player.borrowed;
    const borrowedActive=borrowed&&(borrowed.until==null||borrowed.until>this.runtime.time)&&borrowed.skill;
    if(slot==='borrowed'){
      if(!borrowedActive){this.message='尚未借用制式秘典，请靠近石碑按 F 借用。';return true;}
    }else{
      const inRange=this.runtime.mission?.kind==='range'&&slot==='q';
      if(!inRange&&!unlockedSlots(this.profile.state).includes(slot))throw new Error(slotLockMessage(slot));
      if(!this.runtime.skills.some(s=>s.slot===slot&&s.id&&typeof s.source==='string'&&s.source.trim())){
        this.message=`${slot.toUpperCase()} 槽尚未装配魔法，可在法术工坊装配后再试。`;
        return true;
      }
    }
    const p=this.runtime.player;
    const equippedSkill=slot==='borrowed'?null:this.runtime.skills.find(s=>s.slot===slot);
    const rangeMission=this.runtime.mission?.kind==='range'?this.runtime.mission:null;
    const rangeInfinite=rangeMission&&(rangeMission.rangeOptions?.manaMode??'infinite')==='infinite';
    if(rangeInfinite){p.mana=p.maxMana;this.clampRangeCooldowns();}
    const result=cast(this.runtime,slot,{x:target.x-p.x,y:target.y-p.y,targetX:target.x,targetY:target.y,targetZ:target.z,targetId:target.id,surfaceId:target.surfaceId},options);
    if(rangeMission){
      const stats=rangeMission.rangeStats??=freshRangeStats(this.runtime.time);
      stats.lastCastDmg=0;stats.lastCastAt=this.runtime.time;
      if(rangeInfinite){p.mana=p.maxMana;this.clampRangeCooldowns();}
    }
    if(this.movement.session)this.movement.combatMoveUntil=this.runtime.player.combatMoveUntil;
    if(equippedSkill&&this.runtime.mission?.kind!=='range'){
      const casts=this.runtime.stats?.abilityCastsById?.[equippedSkill.id]||0;
      if(casts>=5)this.emitRetentionEvent(equippedSkill,'casts>=5',this.runtime.mission?.id||this.world?.id||'world',casts);
    }
    this.save();this.combatEventSeq++;this.message=result.message;return true;
  }
  isPlayerForgedSkill(skill){
    if(!skill||typeof skill.id!=='string'||!skill.id)return false;
    if(starterSpellIds.has(skill.id)||skill.id.startsWith('seed-')||skill.id.startsWith('manual-'))return false;
    return true;
  }
  emitRetentionEvent(skill,reason,missionId,casts){
    if(!this.onRetentionEvent||!this.isPlayerForgedSkill(skill))return false;
    this.retentionEmitted??=new Set();
    const key=`${skill.id}:${reason}`;
    if(this.retentionEmitted.has(key))return false;
    this.retentionEmitted.add(key);
    const count=Number.isFinite(casts)?casts:(this.runtime?.stats?.abilityCastsById?.[skill.id]||0);
    try{
      this.onRetentionEvent({
        event:'playable_verified',
        spellId:skill.id,
        spellName:skill.name||'',
        tier:skill.tier??2,
        forbidden:skill.forbidden===true,
        reason,
        casts:count,
        missionId:missionId||this.runtime?.mission?.id||this.world?.id||'world',
        ts:new Date().toISOString(),
      });
    }catch{ /* 留存标签异常不影响战斗 */ }
    return true;
  }
  recordRetentionOnClear(reason,missionId){
    if(!this.onRetentionEvent||!this.runtime?.skills?.length)return;
    for(const skill of this.runtime.skills){
      if(this.isPlayerForgedSkill(skill))this.emitRetentionEvent(skill,reason,missionId);
    }
  }
  /** 判断当前世界是否处于脱战安全状态（决定换槽/重构是否 0s 就绪）。 */
  isOutOfCombat(){
    const w=this.runtime;
    if(!w)return true;
    if(w.mission?.kind==='range')return true;
    const m=w.mission;
    const room=m?.abyss?m.rooms?.[0]:m?.gauntlet?m.rooms?.[m.roomIndex]:null;
    if(room&&(room.cleared||room.rest))return true;
    const p=w.player;
    if(!p)return true;
    const nearSafeProp=(w.props||[]).some(prop=>{
      if(!prop||prop.hp<=0)return false;
      const dist=Math.hypot((prop.x??0)-(p.x??0),(prop.y??0)-(p.y??0));
      if(Math.abs((prop.z??0)-(p.z??0))>2.5)return false;
      if(prop.kind==='trial-stele'||prop.poiKind==='field-anvil'||prop.poiKind==='element-altar'||prop.raidAnvil)return dist<=3.6;
      if(prop.kind==='beacon'&&prop.active)return dist<=6.5;
      return false;
    });
    if(nearSafeProp)return true;
    const hasLiveThreat=(w.enemies||[]).some(e=>e&&e.hp>0&&!e.dead&&Math.abs((e.z??0)-(p.z??0))<2.5&&Math.hypot((e.x??0)-(p.x??0),(e.y??0)-(p.y??0))<=14);
    return !hasLiveThreat;
  }
  /** 在据点或世界中装配六槽，并持久化默认配置（激战换槽继承冷却并至少 1.0s 缓冲）。 */
  equip(id,slot){
    if(!ALL_SLOTS.includes(slot))throw new Error('请选择有效法术槽位');
    if(!unlockedSlots(this.profile.state).includes(slot))throw new Error(slotLockMessage(slot));
    const skill=this.library.find(a=>a.id===id);if(!skill)throw new Error('魔法不存在');
    this.profile.setEquipped(slot,id);
    if(this.runtime){
      const w=this.runtime,p=w.player;
      const old=w.skills.find(a=>a.slot===slot);
      if(old&&old.id!==id){
        w.active=w.active.filter(a=>(a.abilityId??a.skillId)!==old.id);
        w.projectiles=w.projectiles.filter(b=>b.abilityId!==old.id);
        w.fields=w.fields.filter(f=>f.abilityId!==old.id);
        w.effects=w.effects.filter(f=>f.abilityId!==old.id);
        clearAbilityStatuses(w,old.id,false);
      }
      w.skills=w.skills.filter(a=>a.slot!==slot).concat({...copy(skill),slot});
      w.librarySkillIds=[...new Set([...(w.librarySkillIds||[]),id])];
      p.cooldowns??={};
      if(w.mission?.kind==='range'){
        p.cooldowns[slot]=0;
      }else if(!old||old.id!==id){
        if(this.isOutOfCombat()){
          p.cooldowns[slot]=0;
        }else{
          const rem=Math.max(0,(p.cooldowns[slot]??0)-w.time);
          p.cooldowns[slot]=w.time+(rem>=1?rem:1);
        }
      }
      this.save();
    }
    this.message=`已将 ${skill.name} 装配至 ${slot.toUpperCase()} 槽。`;
  }
  /** 0 消耗定向重构：生成新一代 ID（保留旧代护住芯片引用），若原法术在槽则自动热更。 */
  refactorSkill({baseId=null,operatorId,equipSlot=null}={}){
    if(this.profile.state.tier<1)throw new Error(this.profile.state.sparkAwakened?'先通关第一试炼层，解锁术式修订':'修订术式需先通关第一试炼层（Tier 1）。');
    const tier=Math.max(1,this.profile.state.tier||1);
    const resolvedBaseId=baseId||ALL_SLOTS.map(s=>this.profile.state.equipped?.[s]).find(Boolean)||this.library[0]?.id;
    const baseSkill=this.library.find(s=>s.id===resolvedBaseId);
    if(!baseSkill)throw new Error('请选择要重构的已有魔法');
    const candidate=buildRefactoredSpell(baseSkill,operatorId,{tier});
    compileCheckAbility(candidate.source);
    this.verifySharedSpellSandbox(candidate);
    const entry=this.recordSkill(candidate);
    const equippedSlots=ALL_SLOTS.filter(s=>this.profile.state.equipped?.[s]===baseSkill.id);
    const targetSlots=equipSlot&&ALL_SLOTS.includes(equipSlot)&&unlockedSlots(this.profile.state).includes(equipSlot)
      ?[...new Set([equipSlot,...equippedSlots])]
      :equippedSlots;
    for(const slot of targetSlots){
      this.equip(entry.id,slot);
    }
    const ln=normalizeLineage(entry.lineage,entry);
    this.message=targetSlots.length
      ?`已完成重构《${entry.name}》（v${ln.version}），已热更至 ${targetSlots.map(s=>s.toUpperCase()).join('/')} 槽。`
      :`已完成重构《${entry.name}》（v${ln.version}），已收入魔法库并保留旧代。`;
    return {entry,replacedSlots:targetSlots,baseId:baseSkill.id,operatorId};
  }
  /** 清理同谱系下未装备且未灌注共鸣芯片的历史旧代法术，防刷屏同时护住引用。 */
  pruneLineageSkills({rootId=null}={}){
    const equippedIds=new Set(Object.values(this.profile.state.equipped||{}).filter(Boolean));
    const chipIds=new Set([this.profile.state.chips?.companion,this.profile.state.chips?.anchor].filter(Boolean));
    const groups=new Map();
    for(const skill of this.library){
      const ln=normalizeLineage(skill.lineage,skill);
      if(rootId&&ln.rootId!==rootId)continue;
      if(!groups.has(ln.rootId))groups.set(ln.rootId,[]);
      groups.get(ln.rootId).push({skill,ln});
    }
    const removable=[];
    for(const items of groups.values()){
      if(items.length<=1)continue;
      const sorted=[...items].sort((a,b)=>(b.ln.version-a.ln.version));
      const latestId=sorted[0].skill.id;
      for(const {skill} of sorted){
        if(skill.id===latestId)continue;
        if(equippedIds.has(skill.id)||chipIds.has(skill.id))continue;
        if(this.library.length-removable.length<=1)break;
        removable.push(skill.id);
      }
    }
    const removedIds=[];
    for(const id of removable){
      try{
        this.deleteSkill(id);
        removedIds.push(id);
      }catch{
        break;
      }
    }
    this.message=removedIds.length?`已清理 ${removedIds.length} 个未装备旧代法术。`:'没有可清理的未装备旧代法术。';
    return {removedIds,count:removedIds.length};
  }
  unequip(slot) {
    this.profile.unequipSlot(slot);
    if (this.runtime) {
      this.runtime.skills = this.runtime.skills.filter(skill => skill.slot !== slot);
      this.save();
    }
    this.message = `已从 ${slot.toUpperCase()} 槽卸下魔法。`;
  }
  /** 为巡修员或哨戒锚点灌注共鸣芯片，装配前经沙箱兼容预检并同步当前世界。 */
  equipChip(slot,skillId=null){
    if(!['companion','anchor'].includes(slot))throw new Error('无效的共鸣芯片槽位');
    if(skillId){
      const skill=this.library.find(s=>s.id===skillId);if(!skill)throw new Error('魔法不存在');
      const check=inspectChipCompatibility(skill,slot);
      if(!check.compatible)throw new Error(check.reason||'芯片沙箱预检未通过，请选用稳定攻击或控场术式');
      this.profile.setChip(slot,skill.id);
      this.message=`已为${slot==='companion'?'巡修员':'哨戒锚点'}灌注芯片《${skill.name}》。`;
    }else{
      this.profile.setChip(slot,null);
      this.message=`已卸下${slot==='companion'?'巡修员':'哨戒锚点'}共鸣芯片。`;
    }
    this.inspectedLibrary=null;this.epoch++;
    if(this.runtime){
      if(slot==='companion'&&!skillId){
        this.runtime.companions=this.runtime.companions.filter(c=>c.id!=='companion-1'&&!c.equippedChip);
        if(this.runtime.ext?.chips)this.runtime.ext.chips.companion=null;
      }
      if(slot==='anchor'&&!skillId&&this.runtime.ext?.chips)this.runtime.ext.chips.anchor=null;
      syncCompanionsOnEnter(this.runtime,{world:this.world,profile:this.profile,store:this.store,mission:this.runtime.mission,library:this.library,dataDir:this.dataDir,sessionKey:this.sessionKey});
      this.save();
    }
  }
  /** 在删除或旧槽对账时处理休眠行，避免再次加载区块时复活。 */
  cleanStoredSkill(id,all){
    this.store.cleanSkillRows(id,this.world.id,(state,entity)=>{
      if(entity){
        if(skillResidue(state,id,all))return null;
        cleanSkillTarget(state,id,all);
      }else cleanSkillState(state,id,all);
      return state;
    });
  }
  /** 删除库中魔法，同步卸下槽位并清理当前世界中的持续作用。 */
  deleteSkill(id){
    const removed=this.library.find(s=>s.id===id);if(!removed)throw new Error('魔法不存在');
    if(this.library.length<=1)throw new Error('请至少保留一项基础魔法');
    const library=this.library.filter(s=>s.id!==id);
    this.store.transaction(()=>{
      this.store.saveLibrary(library);
      this.store.markSkillRemoval(id);
      if(this.runtime){
        this.cleanStoredSkill(id,true);
        this.store.finishSkillRemoval(this.world.id,id);
      }
      this.profile.unequipSkill(id);
    });
    this.library=library;this.inspectedLibrary=null;this.epoch++;
    if(this.runtime){clearAbilityStatuses(this.runtime,id);cleanSkillState(this.runtime,id,true);this.save();}
    this.message='已删除魔法 '+removed.name+'。';return removed;
  }
  /** 切换剑种，立即同步实战角色并保存档案。 */
  setWeapon(weapon){this.profile.setWeapon(weapon);if(this.runtime){this.runtime.player.weapon=weapon;this.save();}this.message='已切换剑种。';}
  /** 一键完成教学试炼、补齐空槽默认魔法并按需返回营地。 */
  skipTrials({ returnCamp = true } = {}) {
    const result = this.profile.skipTrials();
    const equipped = this.profile.state.equipped || {};
    const used = new Set(Object.values(equipped).filter(Boolean));
    const pool = (this.library || []).filter(skill => skill?.id && !used.has(skill.id));
    for (const slot of ['q', 'e']) {
      if (!equipped[slot] && pool.length) {
        const pick = pool.shift();
        this.profile.setEquipped(slot, pick.id);
        used.add(pick.id);
      }
    }
    if (returnCamp && this.runtime?.mission?.kind === 'trial') {
      this.camp();
    } else {
      if (this.runtime) this.runtime.player.tier = Math.max(this.runtime.player.tier ?? 0, this.profile.state.tier);
      this.save();
    }
    this.epoch++;
    this.message = result.alreadyUnlocked
      ? '全部教学与玩法已解锁。'
      : '已跳过教学试炼，开放法术工坊、随机区域行动、深渊螺旋与持久世界。';
    return result;
  }
  setCompanionKind(kind){
    const cfg=this.profile.setCompanionKind(kind);
    if(this.runtime){
      const companion=this.runtime.companions?.find(c=>c.id==='companion-1');
      if(companion)applyCompanionVariant(companion,kind);
      (this.runtime.ext??={}).companionKind=kind;
      this.save();
    }
    this.message=cfg.name;
  }
  /** 将试演通过的新魔法收入魔法库并持久化（先落盘再发布内存引用）。 */
  recordSkill(candidate){
    if(!candidate)return null;
    const id=candidate.id||'generated-'+candidate.generationId,entry={...candidate,id};
    if(!this.library.some(s=>s.id===id)){
      const nextLibrary=[...this.library,entry];
      this.store.saveLibrary(nextLibrary);
      this.library=nextLibrary;
      this.inspectedLibrary=null;
      this.epoch++;
      this.warmLibrary([entry]);
    }
    return entry;
  }
  /** 法术入库与点数核销共用一次提交，失败时保留原档案和术库引用。 */
  settleResearchSkill(job, candidate){
    const priorProfile = this.profile.state, priorVersion = this.profile.version;
    const entry = candidate && { ...candidate, id: candidate.id || 'generated-' + candidate.generationId };
    const added = entry && !this.library.some(skill => skill.id === entry.id);
    const nextLibrary = added ? [...this.library, entry] : this.library;
    try {
      this.store.transaction(() => {
        if (added) this.store.saveLibrary(nextLibrary);
        this.profile.settleResearch(job.reserved, candidate?.name || '', job.reservationId || job.id);
      });
    } catch (error) {
      this.profile.state = priorProfile;
      this.profile.version = priorVersion;
      throw error;
    }
    if (added) {
      this.library = nextLibrary;
      this.inspectedLibrary = null;
      this.epoch++;
      this.warmLibrary([entry]);
    }
    if (candidate?.name) this.message = `研究完成：《${candidate.name}》已通过沙箱试演并收入魔法库。`;
  }
  adoptTrialManual(manualId){
    const manual=TRIAL_MANUALS.find(m=>m.id===manualId);
    if(!manual)throw new Error('制式秘典不存在');
    const existing=this.library.find(s=>s.id===manualId);
    if(existing)return existing;
    const state=this.profile.state, mission=MISSIONS[manual.trial];
    if(spellTier(state)<manual.minTier || state.tier<mission.requiresTier ||
       mission.requiresTrial && !state.trials[mission.requiresTrial]?.cleared)throw new Error('尚未解锁此试炼秘典');
    const cost=state.tier>=ECONOMY.freeResearchTier?0:ECONOMY.researchCost.create;
    if(state.researchPoints<cost)throw new Error('研究点不足');
    const entry=structuredClone(manual), library=[...this.library,entry];
    const message=`已刻录「${manual.name}」，可在工坊改写。`;
    // 点数和术库共用一次提交，成功后才发布新的内存列表。
    const version=this.profile.version;
    try{
      this.store.transaction(()=>{
        this.store.saveLibrary(library);
        this.profile.change('adopt-manual',message,s=>{s.researchPoints-=cost;},-cost);
      });
    }catch(error){this.profile.state=state;this.profile.version=version;throw error;}
    this.library=library;this.inspectedLibrary=null;this.epoch++;this.message=message;
    this.warmLibrary([entry]);return entry;
  }
  /** 轻量化隔离沙箱试演分享法术，拒绝运行时抛错、死循环或触发「能力已停止」的源码。 */
  verifySharedSpellSandbox(spell){
    compileCheckAbility(spell.source);
    if(!hasQuickJSInstance())return;
    const w=makeWorld(7331);
    w.paused=false;
    w.props=[];w.items=[];w.journal=[];w.camp={x:2,y:2};
    w.player.tier=Math.max(spell.tier??2,1);
    w.player.x=10;w.player.y=12;w.player.z=0;w.player.hp=100;w.player.maxHp=100;
    w.player.mana=Math.max(w.player.maxMana||120,spell.manaCost||60);
    w.enemies=[
      {id:'share-a',kind:'rusher',name:'试演木桩',x:14,y:12,z:0,homeX:14,homeY:12,hp:200,maxHp:200,elite:false,cooldown:999,windup:0,rush:0,attackX:0,attackY:0,burnUntil:0,stunUntil:999},
      {id:'share-b',kind:'rusher',name:'试演木桩',x:15.5,y:13,z:0,homeX:15.5,homeY:13,hp:200,maxHp:200,elite:false,cooldown:999,windup:0,rush:0,attackX:0,attackY:0,burnUntil:0,stunUntil:999},
    ];
    equip(w,copy(spell),'q');
    cast(w,'q',{x:1,y:0,targetX:14,targetY:12,targetZ:0,targetId:'share-a'});
    const steps=Math.ceil(2/DT);
    for(let i=0;i<steps;i++)stepWorld(w,{x:0,y:0,aimX:1,aimY:0},DT);
    const stopped=w.journal.find(n=>n.kind==='failure'&&n.text.startsWith('能力已停止'));
    if(stopped)throw new Error(`法术沙箱试演未通过：${stopped.text}`);
  }
  /** 校验并导入分享法术（按源码与参数去重，含语法校验、沙箱试演与 64 条上限，不覆盖已有自定义术式）。 */
  importSharedSpell(rawOrCode){
    let spell;
    if(typeof rawOrCode==='string')spell=decodeSpellShareCode(rawOrCode);
    else if(rawOrCode&&typeof rawOrCode==='object')spell=normalizeSharedSpell(rawOrCode);
    else throw new Error('请提供有效的法术分享码');
    this.verifySharedSpellSandbox(spell);
    const fusionKey=JSON.stringify(spell.fusionElements??[]);
    const existing=this.library.find(s=>s.source===spell.source&&s.name===spell.name&&(s.tier??2)===spell.tier
      &&(s.spaceVersion??1)===spell.spaceVersion&&JSON.stringify(s.fusionElements??[])===fusionKey
      &&s.manaCost===spell.manaCost&&s.cooldown===spell.cooldown&&s.duration===spell.duration&&(s.element||'fire')===spell.element);
    if(existing){
      this.message=`魔法库已收录「${existing.name}」。`;
      return {entry:existing,duplicate:true};
    }
    const sharedCount=this.library.filter(s=>s.shared||String(s.id||'').startsWith('shared-')).length;
    if(sharedCount>=64)throw new Error('分享法术库已达 64 个上限，请先删除不需要的分享法术');
    let id=sharedSpellId(spell);
    if(this.library.some(s=>s.id===id))id=`${id}-${randomUUID().slice(0,6)}`;
    const entry=this.recordSkill({...spell,id,version:1,shared:true});
    this.message=`已导入分享法术「${entry.name}」。`;
    return {entry,duplicate:false};
  }
  /** 进入内存瞬态靶场试放指定魔法或当前全配装，不修改持久化档案、世界存档或槽位配置。 */
  enterTrialRange(skillOrId){
    if(this.world&&!this.world.transient)throw new Error('请先返回据点后再进入法术靶场');
    const equippedMode=!skillOrId||(typeof skillOrId==='object'&&skillOrId.mode==='equipped'&&!skillOrId.id&&!skillOrId.source);
    let slotsToMount=[];
    if(equippedMode){
      const unlocked=unlockedSlots(this.profile.state), equipped=this.profile.state.equipped||{};
      const seenSlots=new Set();
      for(const slot of ALL_SLOTS){
        if(!unlocked.includes(slot)||seenSlots.has(slot))continue;
        const id=equipped[slot];
        const found=id?this.library.find(s=>s.id===id):null;
        if(found&&typeof found.source==='string'&&found.source.trim()){
          compileCheckAbility(found.source);
          slotsToMount.push({skill:found,slot});
          seenSlots.add(slot);
        }
      }
      if(!slotsToMount.length&&this.library.length){
        const fallback=this.library[0];
        if(fallback&&typeof fallback.source==='string'&&fallback.source.trim()){
          compileCheckAbility(fallback.source);
          slotsToMount.push({skill:fallback,slot:'q'});
        }
      }
      if(!slotsToMount.length)throw new Error('请选择要试放的魔法');
    }else{
      let skill=null, inlineChecked=false;
      if(typeof skillOrId==='string')skill=this.library.find(s=>s.id===skillOrId);
      else if(skillOrId&&typeof skillOrId==='object'){
        skill=skillOrId.id?this.library.find(s=>s.id===skillOrId.id):null;
        if(!skill&&skillOrId.source){
          const normalized=normalizeSharedSpell(skillOrId);
          compileCheckAbility(normalized.source);
          inlineChecked=true;
          const safeId=typeof skillOrId.id==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(skillOrId.id)?skillOrId.id:sharedSpellId(normalized);
          skill={...normalized,id:safeId};
        }
      }
      if(!skill||typeof skill.source!=='string'||!skill.source.trim())throw new Error('请选择要试放的魔法');
      // 按编号切入旧术库前同样预检语法，失败时保留原靶场现场。
      if(!inlineChecked)compileCheckAbility(skill.source);
      slotsToMount=[{skill,slot:'q'}];
    }
    const primarySkill=slotsToMount[0].skill;
    const isMultiEquipped=equippedMode&&slotsToMount.length>1;
    const rangeLabel=isMultiEquipped?`当前配装（${slotsToMount.length} 槽）`:primarySkill.name;
    if(this.world?.transient)this.exitTrialRange({silent:true});
    this.world={id:'RANGE',name:'法术靶场',seed:'trial-range',kind:'trial',version:GENERATOR_VERSION_V4,transient:true,worldModifiers:{traits:[]}};
    this.blueprintRevisions=new Map();this.worldBlueprint=null;this.towerSurveys=new Map();this.worldOptions=chunkOptionsForWorld(this.world);this.pendingAttack=null;
    this.runtime=layeredRuntime([],{seed:'trial-range',world:this.world,deferStructures:true});
    const layout=rangeLayout();
    this.runtime.space={version:2,structures:[layout.structure],arenaBounds:[0,0,32,32],arenaLabel:'前哨全能试法庭院',terrainOptions:{...this.worldOptions,seedNum:seedNumber('trial-range')}};
    this.runtime.seed='trial-range';
    this.runtime.combatTuning={...(DIFFICULTIES[this.profile.state.difficulty]||DIFFICULTIES.standard),baseSpeedMult:1.35,baseCooldownMult:.84};
    this.runtime.ext={};this.runtime.companions=[];
    this.runtime.player={...mobilityDefaults,...this.runtime.player,x:16,y:20,z:0,surfaceId:'terrain',layer:'ground',aimX:0,aimY:-1,mistCorrosion:0};
    this.runtime.camp={x:16,y:24,z:0};
    this.movement={epoch:randomUUID(),session:null,ack:0,received:0,queue:[],retired:new Set()};
    this.applyBonuses();
    const p=this.runtime.player;
    p.tier=Math.max(p.tier??0,...slotsToMount.map(x=>x.skill.tier??2),2);
    p.sparkAwakened=true;p.windAwakened=true;p.hp=p.maxHp;p.mana=p.maxMana;
    this.runtime.skills=slotsToMount.map(({skill,slot})=>({...copy(skill),slot}));
    const prefs={manaMode:RANGE_MANA_MODES.includes(this.rangePrefs?.manaMode)?this.rangePrefs.manaMode:'infinite',
      dummyPreset:RANGE_DUMMY_PRESETS.includes(this.rangePrefs?.dummyPreset)?this.rangePrefs.dummyPreset:'static',
      immortal:this.rangePrefs?.immortal!==false};
    this.rangePrefs={...prefs};
    enableCombatTelemetry(this.runtime);
    this.runtime.enemies=rangeDummySpecs(prefs.dummyPreset).map(spec=>makeRangeDummy(spec,this.runtime.time));
    this.runtime.props=layout.props.map(prop=>structuredClone(prop));this.runtime.obstacles=[];
    const goalText=isMultiEquipped
      ?`正在试放当前已装配全部术式（${slotsToMount.map(x=>x.slot.toUpperCase()).join('/')}），按对应槽位键施放`
      :`正在试放「${primarySkill.name}」，按 Q 或点击 Q 槽施放`;
    this.runtime.mission={id:'RANGE',runId:randomUUID(),kind:'range',name:'前哨全能试法庭院',goal:goalText,trialRangeMode:equippedMode?'equipped':'single',trialSpellCount:slotsToMount.length,trialSpellId:primarySkill.id,trialSpellName:rangeLabel,dummyRespawns:{},
      rangeOptions:prefs,rangeStats:freshRangeStats(this.runtime.time),dummyHp:Object.fromEntries(this.runtime.enemies.map(e=>[e.id,e.hp+(e.shield||0)]))};
    this.staticEntities=null;this.input={};this.inputAt=-Infinity;this.center={cx:0,cy:0};
    this.chunks=new Map([['0,0',{key:'0,0',cx:0,cy:0,structures:[layout.structure],entities:[],terrain:'outpost',revision:1}]]);
    this.epoch++;
    this.message=isMultiEquipped?`已进入试法庭院，已带入当前全部 ${slotsToMount.length} 个已装配术式。`:`已进入试法庭院，按 Q 或点击 Q 槽试放「${primarySkill.name}」。`;
    return {trialSpellId:primarySkill.id,trialSpellName:rangeLabel,trialSpellCount:slotsToMount.length,mode:equippedMode?'equipped':'single'};
  }
  /** 安静退出瞬态靶场回据点，不触发任务结算也不写入存储。 */
  exitTrialRange({silent=false}={}){
    if(!this.world?.transient)return false;
    this.staticEntities=null;this.landmarkCache=null;this.world=null;this.worldBlueprint=null;
    this.towerSurveys?.clear();this.runtime=null;this.input={};this.chunks.clear();
    this.epoch++;this.center=null;this.notifyMovementWaiters();
    if(!silent)this.message='已退出法术靶场，回到前哨据点。';
    return true;
  }
  adopt(candidate,slot){const entry=this.recordSkill(candidate);if(entry&&slot)this.equip(entry.id,slot);}
  /** 前哨整备处购买强化，若在世界内则立即同步属性上限。 */
  upgrade(key){const item=this.profile.buyUpgrade(key);if(this.runtime){this.applyBonuses();this.save();}this.message=`已强化 ${item.label} 至 Lv.${item.level}。`;return item;}
  buyOverclock(key){
    const item=this.profile.buyOverclock(key);
    this.applyBonuses();
    this.message=`超限精炼：${item.label} Lv.${item.level}。`;
    return item;
  }
  /** 选择待选战术圣物入库并按需自动装备，若在世界内则刷新属性并保存。 */
  chooseRelic(choiceId,relicId,options={}){
    const picked=this.profile.chooseRelic(choiceId,relicId,options);
    if(this.runtime){this.applyBonuses();this.save();}
    this.cachedWorlds=null;this.epoch++;
    const comp=picked.duplicateCompensation;
    const compSummary=formatGrantedReward(comp).replaceAll('残骸材料','残骸');
    this.message=comp ? `已重铸「${picked.name}」${compSummary?`，${compSummary}`:''}。` : `已收入战术圣物「${picked.name}」。`;
    return picked;
  }
  /** 装备或卸下已拥有的战术圣物，同步属性加成。 */
  equipRelic(relicId,equip=true){
    this.profile.equipRelic(relicId,equip);
    if(this.runtime){this.applyBonuses();this.save();}
    this.cachedWorlds=null;this.epoch++;
    const relic=this.profile.state.relics?.owned?.find(r=>r.id===relicId);
    this.message=`${equip?'已装备':'已卸下'}战术圣物「${relic?.name||relicId}」。`;
    return {ok:true,equipped:this.profile.public().relics?.equipped||[]};
  }
  /** 批量替换当前装备的战术圣物列表，按 maxRelicSlots() 当前解锁的槽位数校验，同步属性加成。 */
  setEquippedRelics(ids){
    this.profile.setEquippedRelics(ids);
    if(this.runtime){this.applyBonuses();this.save();}
    this.cachedWorlds=null;this.epoch++;
    const equipped=this.profile.public().relics?.equipped||[];
    this.message=`已更新战术圣物装配（当前 ${equipped.length} 件）。`;
    return {ok:true,equipped};
  }
  /** 败退时同时复位位置和位移时钟，避免下次进入时续乘旧风轮。 */
  recover(){
    const w=this.runtime;
    if(!w)return;
    if(w.tacticalPaused)w.paused=false;
    w.tacticalPaused=false;
    const p=w.player;
    if(w.defeated){
      const spawn=instanceStructure(w.mission)?.spawn??{x:16,y:29,z:0,surfaceId:'terrain',layer:'ground'};
      Object.assign(p,spawn,{lift:null,fall:null,lungeUntil:0,dashUntil:0,dashStrikeUntil:0,combatMoveUntil:0});
      w.defeated=false;w.paused=false;this.syncChunks();
    }
    p.hp=p.maxHp;p.mana=p.maxMana;
  }
  getWorlds(){
    if(!this.cachedWorlds){
      this.cachedWorlds=this.store.worlds();
      const current=this.cachedWorlds.find(w=>w.id===this.world?.id);
      if(current&&this.runtime){
        // 摘要失效后合并尚未到期存档的变化，避免把旧数据库摘要缓存到下次事件。
        this.store.liveCounts(this.world.id,[...this.runtime.enemies,...this.runtime.props],current);
      }
      this.cachedWorlds=frozenCopy(this.cachedWorlds);
      // 自动存档只推进更新时间时，战斗客户端继续复用已有建筑与区块。
      const signature=JSON.stringify(this.cachedWorlds,(key,value)=>key==='updated_at'?undefined:value);
      if(signature!==this.worldSignature){this.worldSignature=signature;this.epoch++;}
    }
    return this.cachedWorlds;
  }
  /** 新增的定义逐身份预热；会话关闭可丢弃剩余任务。 */
  warmLibrary(skills) {
    if (!this.warmInspections) return;
    for (const skill of skills) for (const kind of ['companion', 'anchor', 'nemesis']) {
      const key = inspectionKey(skill, kind);
      if (inspectionReady(skill, kind, key)) continue;
      if (this.inspectionTasks.some(task => task.skill === skill && task.key === key)) continue;
      const task = { skill, kind, key };
      this.inspectionTasks.push(task);
      runInspectionTask({ owner: this, ...task }, reply => {
        if (!reply.cancelled && reply.result && reply.kind === kind && reply.key === key && isStoreOpen(this.store)
            && this.library.includes(skill) && inspectionKey(skill, kind) === reply.key) {
          recordInspection(reply);
          if (kind !== 'nemesis') {
            const preview = this.inspectedLibrary?.find(entry => entry.id === skill.id)?.chipCompatibility?.[kind];
            // 只有已展示的芯片结论改变时，客户端才需要重新接收法术库。
            if (preview && (preview.compatible !== reply.result.compatible || preview.blocker !== reply.result.blocker ||
                preview.reason !== reply.result.reason)) {
              this.inspectedLibrary = null;
              this.epoch++;
            }
          }
        }
        this.inspectionTasks.splice(this.inspectionTasks.indexOf(task), 1);
      });
    }
  }

  /** 关闭会话时同时释放排队任务与在途任务的回调。 */
  cancelInspections() {
    cancelOwnerInspections(this);
    this.inspectionTasks.length = 0;
  }
  /** 直接调用返回完整结果；HTTP 快照可先返回同形状的静态预检。 */
  getInspectedLibrary({nonBlocking=false}={}){
    if(!this.inspectedLibrary||this.inspectedLibrary.length!==this.library.length||(!nonBlocking&&!this.inspectionComplete)){
      this.inspectedLibrary=frozenCopy(this.library.map(s=>({...withInspector(s),chipCompatibility:{
        companion:inspectChipCompatibility(s,'companion',{nonBlocking}),anchor:inspectChipCompatibility(s,'anchor',{nonBlocking})}})));
      this.inspectionComplete=!nonBlocking;
    }
    return this.inspectedLibrary;
  }
  /** 重建路标时批量回读核心状态，后续快照复用同一份缓存。 */
  snapshotLandmarks(options){
    const {id,seed}=this.world,{version,worldKind,blueprintRev,worldModifiers}=options;
    const blueprint=this.worldBlueprint,cache=this.landmarkCache;
    if(cache && cache.id===id && cache.seed===seed && cache.version===version && cache.worldKind===worldKind
      && cache.blueprintRev===blueprintRev && cache.blueprint===blueprint && cache.worldModifiers===worldModifiers)return cache;
    const structures=structuresFor(seed,{...options,blueprint}).map(structure=>{
      const owner=blueprint?.lockedRuins?.[structure.id];
      if(!owner)return structure;
      return structuresFor(seed,{...options,version:owner.version,blueprintRev:owner.rev,blueprint:this.blueprintForRev(owner.rev)})
        .find(s=>s.id===structure.id);
    }),ruins=[],towers=[];
    for(const structure of structures){
      if(structure.id.startsWith('ruin-')){
        const core=structure.anchors.find(a=>a.id.endsWith(':device-core'));
        if(core)ruins.push({structure,core,node:resolveRaidNode(structure.id)});
      }
      if(structure.theme==='watchtower')towers.push({tower:structure,beacon:structure.anchors.find(a=>a.watchtowerBeacon)});
    }
    const saved=this.store.entitiesByIds(id,ruins.map(({core})=>core.id));
    for(const landmark of ruins)landmark.restored=Boolean(saved.get(landmark.core.id)?.active);
    return this.landmarkCache={id,seed,version,worldKind,blueprintRev,blueprint,worldModifiers,structures,ruins,towers};
  }
  watchtowerWaypoints({structures,towers},options,propsById){
    const points=new Map();
    for(const {tower,beacon} of towers){
      let survey=this.towerSurveys.get(tower.id);
      if(survey?.structure!==tower){
        survey={structure:tower,lit:Boolean(this.store.entity(this.world.id,beacon.id)?.active)};
        this.towerSurveys.set(tower.id,survey);
      }
      const live=propsById.get(beacon.id);
      if(live)survey.lit=Boolean(live.active);
      points.set(tower.id,{id:tower.id,name:tower.name,x:beacon.x,y:beacon.y,z:beacon.z,wpKind:'watchtower',restored:survey.lit});
      if(!survey.lit)continue;
      if(!survey.points){
        const candidates=surveyWatchtower(this.world.seed,options,structures,beacon);
        const saved=this.store.entitiesByIds(this.world.id,candidates.map(p=>p.id));
        const loaded=new Map([...this.runtime.props,...this.runtime.enemies].map(e=>[e.id,e]));
        survey.points=candidates.filter(p=>{
          const e=loaded.get(p.id)||saved.get(p.id);
          return !(e?.poiDiscovered||e?.claimed||e?.defeated||e?.hp<=0);
        });
      }
      for(const p of survey.points)points.set(p.id,p);
    }
    return [...points.values()];
  }
  snapshot(since, options = {}){
    const worlds=this.getWorlds(),sameEpoch=since!==undefined&&since!==null&&since!==''&&Number(since)===this.epoch;
    const profileVersion=this.profile.version;
    const sameProfile=sameEpoch&&options?.profileVersion!==undefined&&options?.profileVersion!==null&&options?.profileVersion!==''&&Number(options.profileVersion)===profileVersion;
    const worldOptions=this.world?chunkOptionsForWorld(this.world):null;
    const w=this.runtime,p=w?.player,vision=w?visionState(w.space,p,[...w.enemies,...w.props],this.world.seed,{time:w.time,terrainOptions:worldOptions,clearedMists:w.ext?.clearedMists}):null;
    const allEntities=this.entities(),propsById=new Map();
    if(w)for(const prop of w.props)propsById.set(prop.id,prop);
    const visibleEntities=w?allEntities.filter(e=>!(e.echoUntil!=null&&e.hp<=0)&&(isEntityRevealed(w.space,p,e,vision)
      ||(e.kind==='shadow-core'&&Math.abs((e.z??0)-(p.z??0))<1.8&&Math.hypot(e.x-p.x,e.y-p.y)<=12)
      ||(e.prismTarget&&Math.abs((e.z??0)-(p.z??0))<1.8&&Math.hypot(e.x-p.x,e.y-p.y)<=18))):[],revealed=new Set(visibleEntities);
    // 仅为可听见的活动敌人发送回响；静止或被实体几何遮挡的敌人不泄露位置。
    const mistEchoes=w?w.enemies.filter(e=>e.hp>0&&!revealed.has(e)&&Math.hypot(e.x-p.x,e.y-p.y)<=vision.radius+5.5&&visible(w.space,p,e)&&(e.windup>w.time||e.rush>w.time||Math.hypot(e.vx||0,e.vy||0)>.1||Boolean(e.nav))).map(e=>({id:e.id,x:e.x,y:e.y,z:e.z??0,active:Boolean(e.windup>w.time||e.rush>w.time)})):[];
    const support=p?supportNear(w.space,p.x,p.y,p.z,p.surfaceId):null;
    const location=p?(support?.label||(support?.id&&w.space?.structures?.find(s=>s.surfaces?.some(f=>f.id===support.id))?.name)||w.space?.arenaLabel||'前哨野外'):'前哨据点';
    const projectEncounter=prop=>{
      const enc=prop?.encounter;if(!enc)return null;
      const base={kind:enc.kind,progress:Number(enc.progress)||0,duration:Number(enc.duration)||0,state:enc.state||'pending'};
      if(enc.kind==='prism-seal'){
        base.remainingSeals=Array.isArray(enc.sealIds)
          ?enc.sealIds.filter(id=>{const seal=propsById.get(id);return !seal||!(seal.hp<=0);}).length
          :2;
      }
      return base;
    };
    const landmarks=w&&!w.mission?.gauntlet&&!w.mission?.abyss&&(worldOptions?.version===GENERATOR_VERSION_V2||isV3Plus(worldOptions?.version))?this.snapshotLandmarks(worldOptions):null;
    const ruinWaypoints=(landmarks?.ruins??[]).map(landmark=>{
      const {structure:s,core,node}=landmark;
      const live=propsById.get(core.id);
      // 核心卸载后仍需展示最近一次观察到的点亮状态。
      if(live?.active)landmark.restored=true;
      const encounter=projectEncounter(live);
      return {id:s.id,name:s.name,node,x:core.x,y:core.y,z:core.z??0,restored:Boolean(landmark.restored||w.mission?.restored?.includes(node)),...(live?.lockedBy?{lockedBy:live.lockedBy}:{}),...(encounter?{encounter}:{}) };
    });
    if(landmarks&&isV3Plus(worldOptions?.version)&&worldOptions.worldKind==='persistent')ruinWaypoints.push(...this.watchtowerWaypoints(landmarks,worldOptions,propsById));
    const projectStationProp=prop=>{
      if(prop?.kind!=='beacon')return prop;
      const evo=w.ext?.stations?.[prop.id]?.evolution;
      const se=evo
        ?{state:evo.state||'idle',version:evo.activeVersion===2?2:1,triggerSig:evo.triggerSig??null}
        :(prop.stationEvolution?{state:prop.stationEvolution.state||'idle',version:prop.stationEvolution.version===2?2:1,triggerSig:prop.stationEvolution.triggerSig??null}:undefined);
      const enc=projectEncounter(prop);
      return se||enc?{...prop,...(se?{stationEvolution:se}:{}),...(enc?{encounter:enc}:{})}:prop;
    };
    const projectedEntities=w?visibleEntities.map(projectStationProp):visibleEntities;
    const projectedProps=w?w.props.map(projectStationProp):null;
    const notice=w?.ext?.maintenanceNotice&&(w.ext.maintenanceNotice.until==null||w.ext.maintenanceNotice.until>w.time)?w.ext.maintenanceNotice:null;
    const evolutionNotifications=notice?[{
      id:notice.evolutionId?`${notice.evolutionId}:${notice.stationId}:${notice.createdAt??0}`:`maintenance-${notice.stationId}-v${notice.toVersion??2}-${notice.createdAt??0}`,
      stationId:notice.stationId,
      version:notice.toVersion??2,
      fromVersion:notice.fromVersion??1,
      name:notice.name??null,
      summary:notice.summary??null,
      text:`维护站协议热更新 v${notice.fromVersion??1} → v${notice.toVersion??2}：${notice.name||'守护协议'}${notice.summary?`（${notice.summary}）`:''}`,
      createdAt:notice.createdAt??w.time,
      until:notice.until,
    }]:[];
    const intelCards=w?(w.ext?.nemesis?.intelCards||[])
      .filter(card=>card&&(card.until==null||card.until>w.time))
      .map(card=>({
        ...card,
        text:typeof card.text==='string'&&card.text?card.text:[card.title,card.summary].filter(Boolean).join(' — '),
      })):[];
    let deviceNames;
    if(w?.mission?.kind==='trial'){
      const structures=w.space.structures;
      if(this.anchorNames?.structures!==structures){
        const names=new Map();
        for(const s of structures)for(const a of s.anchors||[])indexDeviceName(names,a);
        this.anchorNames={structures,names};
      }
      deviceNames=new Map();
      for(const prop of w.props)indexDeviceName(deviceNames,prop);
      for(const [node,name] of this.anchorNames.names)if(deviceNames.get(node)==null)deviceNames.set(node,name);
    }
    const isRange=w?.mission?.kind==='range';
    const rawProfile=sameProfile?null:this.profile.public();
    const projectedProfile=isRange&&rawProfile&&!rawProfile.sparkAwakened?{...rawProfile,sparkAwakened:true}:rawProfile;
    const projectedMission=w?.mission?.id?(isRange
      ?{...w.mission,pendingEvent:null,name:w.mission.name||'法术靶场',goal:w.mission.goal||'自由试放术式，点击退出或按 M 返回据点',nodeNames:[]}
      :{...w.mission,pendingEvent:projectPendingEvent(w.mission),name:MISSIONS[w.mission.id]?.name??w.mission.name,goal:w.mission.gauntlet||w.mission.abyss?w.mission.goal:(MISSIONS[w.mission.id]?.goal??w.mission.goal),nodeNames:w.mission.gauntlet||w.mission.abyss?[]:(w.mission.nodes||[]).map(n=>{
        const devName=w.mission.kind==='trial'?deviceNames.get(n):null;
        return {node:n,name:devName||nodeName(n),restored:w.mission.restored.includes(n)};
      }),
        ...(w.mission.abyss?{chosenBoonCards:abyssBoonCards(w.mission.chosenBoons),activeMutationCards:abyssMutationCards(w.mission.activeMutations,{includeDescription:true,levels:w.mission.mutationLevels}),
          boonRerollCount:w.mission.boonRerollCount??0,boonRerollCost:w.mission.pendingBoonChoice?abyssRerollCost(this.profile.state,w.mission.boonRerollCount??0):null}:{})})
      :null;
    return {app:'greywood-layers',epoch:this.epoch,profileVersion,time:w?.time??0,location:w?'world':'camp',world:w?{...p,paused:Boolean(w.paused),tacticalPaused:Boolean(w.tacticalPaused),id:this.world.id,kind:worldOptions.worldKind,name:this.world.name,seed:this.world.seed,version:worldOptions.version,worldModifiers:this.world.worldModifiers,distance:w.distance,center:this.center,place:location,vision,lift:p.lift??null,zone:p.zone??null,ruinWaypoints}:null,
      mission:projectedMission,
      movement:this.movementState(true),
      relics:{equipped:[...(this.profile.state.relics?.equipped ?? [])],setBonuses:computeRelicSetBonuses(this.profile.state.relics,RELIC_CATALOG)},
      relicCatalog:sameEpoch?null:{items:RELIC_CATALOG,schools:RELIC_SCHOOLS,rarities:RELIC_RARITIES,unlockCount:FOURTH_SLOT_UNLOCK_COUNT},
      trialManuals:sameEpoch?null:TRIAL_MANUALS.map(({id,trial,element,minTier,slotHint,name,description,manaCost,cooldown})=>({id,trial,element,minTier,slotHint,name,description,manaCost,cooldown})),
      worlds:sameEpoch?null:worlds,profile:projectedProfile,hub:sameProfile?null:hubEntries(this.profile.state,sameEpoch&&w?null:worlds),nearby:this.nearby(),message:this.message,savedAt:this.lastSaved,chunks:sameEpoch?null:[...this.chunks.values()],space:sameEpoch?null:(w?.space||null),entities:projectedEntities,
      evolution:w?{notifications:evolutionNotifications}:null,
      nemesis:w?{intelCards}:null,
      combat:w?{boss:projectBossSnapshot(w),paused:Boolean(w.paused),tacticalPaused:Boolean(w.tacticalPaused),telemetry:projectCombatTelemetry(w),player:{...p,...combatStatus(w),...relicChargeStatus(w),debuffs:playerDebuffs(w,vision),activeBuffs:observedHeroBuffs(p,w.time)||[],spellStacks:getHeroStacks(w)},vision,mistEchoes,enemies:w.enemies.filter(e=>revealed.has(e)),companions:w.companions||[],props:projectedProps,projectiles:w.projectiles,fields:w.fields,effects:relicFieldEffects(w),drops:w.drops,skills:sameProfile?null:w.skills.map(skill=>{
        const {source,inspector,...s}=skill;
        return {...s,element:s.element||resolveSkillElement(skill)};
      }),active:w.active.map(({source,memory,...a})=>a),defeated:w.defeated,stats:w.stats,events:w.events.slice(-15),...projectEncounterNotices(w)}:null,
      library:sameEpoch?null:this.getInspectedLibrary({nonBlocking:true}),stats:{activeChunks:this.chunks.size,entities:allEntities.length,programs:w?.active.length||0,loaded:this.loadedTotal,unloaded:this.unloadedTotal,peakChunks:this.peakChunks,peakEntities:this.peakEntities,chunkSize:CHUNK_SIZE,loadRadius:LOAD_RADIUS}};
  }
}
