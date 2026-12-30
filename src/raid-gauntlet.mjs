import { resetRoomTelemetry } from './combat-telemetry.mjs';
import { randomUUID } from './crypto-compat.mjs';
import { CHUNK_SIZE, chunkAt, chunkKey, seedNumber, hash } from './generator.mjs';
import { MISSIONS, missionState } from './missions.mjs';
import { ECONOMY, scaleReward, tierInfo } from './economy.mjs';
import { tuneMonster } from './monster-affixes.mjs';
import { equipDefector } from './nemesis.mjs';
import { RAID_ROOM_TEMPLATES, RAID_BOSS_TEMPLATES, buildRoomFromTemplate, point, soldier } from './raid-rooms.mjs';
import { buildSavedRoom } from './raid-saved-room.mjs';
import { ensurePendingEvent, clearPendingEvent, settleBountyTrial } from './rogue-events.mjs';

export { RAID_ROOM_TEMPLATES, RAID_BOSS_TEMPLATES, buildRoomFromTemplate };
const cache = new WeakMap();
const totalRooms = 7;
const eventTemplates = {fountain:'spring-sanctuary',anvil:'anvil-foundry',wager:'wager-altar',altar:'wager-altar'};
const rewardTypes = ['research','salvage','relic'];
const combatTemplates = RAID_ROOM_TEMPLATES.filter(t => !Object.values(eventTemplates).includes(t.id) && !['courtyard-colonnade','twin-waves-arena'].includes(t.id));
const byId = new Map([...RAID_ROOM_TEMPLATES,...RAID_BOSS_TEMPLATES].map(t => [t.id,t]));

function rewardText(base, difficulty, tier = 0) {
  const scaled = scaleReward(base, difficulty);
  if (tier >= ECONOMY.freeResearchTier && scaled.rp > 0) {
    return (scaled.salvage ?? 0) + scaled.rp * ECONOMY.rpToSalvageRate + ' 残骸';
  }
  return scaled.rp + ' 研究点';
}

function rewardSummary(type, difficulty, tier = 0) {
  const r = scaleReward({rp:10,salvage:18},difficulty);
  const converted = tier >= ECONOMY.freeResearchTier;
  switch(type) {
    case 'research': return converted ? '残骸 +' + r.rp * ECONOMY.rpToSalvageRate : '研究点 +' + r.rp;
    case 'salvage': return '残骸 +' + r.salvage + '，生命 +30，魔力 +40';
    case 'relic': return '圣物三选一';
    case 'fountain': return '回复 40% 生命、60% 魔力，可挑战噬法宝箱';
    case 'anvil': return '残骸 +' + r.salvage + '，回复 30 生命，淬剑后 45 秒内剑伤 +25%';
    case 'wager': return '可直接通行，或迎战双精锐换取两次圣物抉择和 ' + rewardText({rp:20}, difficulty, tier);
    case 'altar': return '献出当前生命的四分之一，换取 ' + rewardText({rp:24}, difficulty, tier) + '、满魔和炽焰祝福';
  }
}
function optionFor(template, layer, branchIndex, variant, rewardType, difficulty, eventKind = null, tier = 0) {
  const altar = eventKind === 'altar';
  const roomName = altar ? '余烬献祭密室' : template.name;
  const encounterType = altar ? '余烬献祭' : template.encounterType;
  return {roomIndex:layer,branchIndex,templateId:template.id,roomName,name:roomName,encounterType,
    goal:altar ? '按 F 献出当前生命的四分之一，也可从北门离开。' : template.goal,
    variantId:variant,layoutId:`raid-room-${layer}-${template.id}-${variant}`,width:template.width,depth:template.depth,theme:template.theme,
    doubleWave:template.id === 'twin-waves-arena',eventKind,rewardType,
    label:`【${roomName} · ${encounterType}】`,bonusSummary:rewardSummary(eventKind||rewardType,difficulty,tier)};
}
function roomFor(option, rewardPreview) {
  const {label,bonusSummary,...room} = option;
  return {...room,cleared:false,wave:1,rewardPreview};
}
export function createGauntletMission(seed,difficulty='standard',options={}) {
  const tier = options?.tier ?? 0;
  const n = seedNumber(seed), forcedEventLayer = 2 + Math.floor(hash(n,0,0,1)*3);
  const layers = Array.from({length:totalRooms},(_,layer) => {
    const roll = (index,salt) => hash(n,layer,index,salt);
    let pool, eventKind = null, eventBranch = -1;
    if (layer === 0) pool = [byId.get('courtyard-colonnade')];
    else if (layer === totalRooms-1) pool = [RAID_BOSS_TEMPLATES[Math.floor(roll(0,2)*RAID_BOSS_TEMPLATES.length)]];
    else if (layer === totalRooms-2) pool = [byId.get('twin-waves-arena')];
    else {
      const count = layer === 1 || roll(0,3)<.55 ? 2 : 3;
      pool = combatTemplates.map((t,i) => [roll(i,4),t]).sort((a,b) => a[0]-b[0]).slice(0,count).map(([,t]) => t);
      if (layer === forcedEventLayer || roll(0,5)<.4) {
        const events = Object.keys(eventTemplates);
        eventKind = events[Math.floor(roll(0,6)*events.length)];
        eventBranch = Math.floor(roll(0,7)*count);
        pool[eventBranch] = byId.get(eventTemplates[eventKind]);
      }
    }
    const shift = Math.floor(roll(0,8)*rewardTypes.length);
    return pool.map((t,i) => {
      const event = i === eventBranch ? eventKind : null;
      const variant = 4*Math.floor(roll(i,9)*1024)+i;
      return optionFor(t,layer,i,variant,event?'event':rewardTypes[(shift+i)%rewardTypes.length],difficulty,event,tier);
    });
  });
  const rooms = layers.map((candidates,i) => roomFor(candidates[0],layers[i+1]||[]));
  return {...missionState('R',seed),gauntlet:true,roomIndex:0,totalRooms,rooms,goal:rooms[0].goal,
    pendingEvent:null,resolvedEvents:[]};
}

export function gauntletStructure(mission) {
  const i = mission.roomIndex, room = mission.rooms[i];
  if (!cache.has(room)) cache.set(room,room.templateId ? buildRoomFromTemplate(room,i) : buildSavedRoom(room,i));
  return cache.get(room);
}

export function gauntletChunk(mission, cx, cy, library) {
  const s = gauntletStructure(mission), key = chunkKey(cx, cy), [x1, y1, x2, y2] = s.bounds;
  const overlaps = x1 < (cx + 1) * CHUNK_SIZE && x2 > cx * CHUNK_SIZE && y1 < (cy + 1) * CHUNK_SIZE && y2 > cy * CHUNK_SIZE;
  const entities = overlaps ? s.anchors.filter(a => {
    const tile = chunkAt(a.x, a.y);
    return tile.cx === cx && tile.cy === cy;
  }).map(a => ({ ...structuredClone(a), ownerChunk: key })) : [];
  for (const e of entities) if (e.kind === 'defector' && library) equipDefector(mission, e, library);
  return { key, cx, cy, entities, structures: overlaps ? [s] : [], revision: 0 };
}

export function gauntletInteraction(e, w = null, tier = w?.player?.tier ?? 0) {
  if (e.portal) return (e.active ? '进入' : '肃清后开启') + e.portalOption.label + ' ' + e.portalOption.bonusSummary;
  if (e.active) return null;
  if (e.raidSpring) return '饮用微光清泉，回复 40% 生命与 60% 魔力';
  if (e.raidAnvil) return '淬剑并修整，领取残骸';
  if (e.raidWager) return e.eventKind==='altar'
    ? (tier >= ECONOMY.freeResearchTier ? '献出当前生命的四分之一，换取残骸与炽焰祝福' : '献出当前生命的四分之一，换取研究点与炽焰祝福')
    : '接下赌约，迎战两名精锐';
  if (e.raidCore) return '点亮终极核心信标';
  return null;
}

function checkBossWard(game,room) {
  if (room.padTriggered) return;
  const w=game.runtime;
  let opened=false;
  if (room.templateId==='boss-twin-spires') {
    const prisms=w.props.filter(e=>e.kind==='refract-prism');
    // 仅已命中目标的折射才会留下束光。记住两座棱镜各自的进度，途中可存档。
    for(const beam of w.effects.filter(e=>e.kind==='refract-beam')) {
      const charged=room.chargedPrisms??=[];
      if(prisms.some(p=>p.id===beam.prismId)&&!charged.includes(beam.prismId))charged.push(beam.prismId);
    }
    opened=room.chargedPrisms?.length===2;
  } else opened=w.props.some(e=>e.kind==='plant-pad' && w.ext.unlockedPads?.[e.id]);
  if(!opened)return;
  room.padTriggered=true;
  const boss=w.enemies.find(e=>e.boss&&e.hp>0);
  if(boss){
    boss.ward=null; boss.shield=0; boss.stunUntil=Math.max(boss.stunUntil||0,w.time+3);
    game.message=room.templateId==='boss-twin-spires'?'双塔棱镜贯穿了首领护甲。':'古木根须击碎了首领护甲。';
  }
  game.save();
}

export function stepGauntlet(game) {
  const w=game.runtime,m=w?.mission;
  if(!m?.gauntlet||m.completed||w.defeated)return;
  const room=m.rooms[m.roomIndex], boss=m.roomIndex===m.totalRooms-1;
  const doubleWave=room.doubleWave||room.encounterType==='elite-waves';
  if(boss)checkBossWard(game,room);
  if(room.cleared||w.enemies.some(e=>e.hp>0&&!e.dead))return;
  if(doubleWave && room.wave===1){
    room.wave=2;
    const s=gauntletStructure(m),x=s.bounds[0]+room.width/2;
    const ground=point(x,9,0,s.id+':floor'),upper=point(x+3,4.8,4,s.id+':gallery');
    const reinforcements=[soldier(s.id+':second-elite','elite','裂隙重装先锋',ground,135,{elite:true,ward:'magic'}),
      soldier(s.id+':second-ranger','ranger','灰林织法者',upper,44,{archetype:'spell-weaver'}),
      soldier(s.id+':second-bomber','rusher','剧毒自爆孢虫',point(x-2.5,10,0,ground.surfaceId),30,{archetype:'spore-bomber'})];
    for(const e of reinforcements)tuneMonster(w,e);
    w.enemies.push(...reinforcements);
    m.goal=game.message='第二波援军抵达，击退重装先锋与高台射手。';
    game.epoch++;
    game.save();
    return;
  }
  // 仅恢复清房动作改写的状态，保留本拍击杀结果供下一拍重试。
  const priorRoomCleared = room.cleared, priorGoal = m.goal, priorMsg = game.message;
  const priorBountyClaimed = room.bountyTrial?.claimed;
  const priorPortals = w.props.filter(p => p.portal).map(p => [p, p.active]);
  const priorProfile = game.profile.state, priorVersion = game.profile.version;
  try {
    game.store.transaction(() => {
      const wagerMsgParts=[];
      room.cleared=true;
      settleBountyTrial(w,room,{profile:game.profile});
      if(room.templateId==='blighted-basin'||room.encounterType==='infestation')
        game.profile.grant({rp:8,salvage:14},'raid-room','铲除变异孢巢',m.runId+':'+(room.templateId?room.layoutId:'infestation'));
      if(doubleWave)game.profile.offerRelicChoice(m.runId,'精锐双波房',m.seed,m.roomIndex+1);
      if(room.wagerAccepted){
        const wagerReward=game.profile.grant({rp:20},'raid-wager','星界赌约',m.runId+':'+room.layoutId+':wager')??{};
        for(const i of [1,2])game.profile.offerRelicChoice(m.runId,room.layoutId+'-赌约-'+i,m.seed,m.roomIndex+1);
        if(wagerReward.rp>0)wagerMsgParts.push(`研究点 +${wagerReward.rp}`);
        if(wagerReward.salvage>0)wagerMsgParts.push(`残骸 +${wagerReward.salvage}`);
      }
      for(const p of w.props)if(p.portal)p.active=true;
      m.goal=boss?'登上圣坛，按 F 点亮终极核心信标。':room.eventKind&&!room.wagerAccepted&&!room.bountyTrial?room.goal:'北侧裂隙门已开启，按 F 选择下一房。';
      game.message=room.wagerAccepted?`赌约达成，已取得${wagerMsgParts.length?wagerMsgParts.join('、')+'与':''}两次圣物抉择。`:m.goal;
      game.save();
    });
  } catch (error) {
    game.profile.state = priorProfile;
    game.profile.version = priorVersion;
    room.cleared = priorRoomCleared;
    if (room.bountyTrial) room.bountyTrial.claimed = priorBountyClaimed;
    m.goal = priorGoal;
    game.message = priorMsg;
    for (const [portal, active] of priorPortals) portal.active = active;
    throw error;
  }
  game.epoch++;
}

function enterNextRoom(game, option) {
  const w=game.runtime,m=w.mission,previous=m.rooms[option.roomIndex];
  clearPendingEvent(m);
  const room=option.templateId ? roomFor(option,previous.rewardPreview) : {...previous,variantId:option.variantId,layoutId:`raid-room-${option.roomIndex}-${option.variantId}`};
  m.rooms[option.roomIndex]=room;
  room.entryReward=option.rewardType;
  m.roomIndex=option.roomIndex;
  m.goal=room.goal;

  const s = gauntletStructure(m), spawn = s.spawn, p = w.player;
  for (const key of ['enemies', 'props', 'active', 'projectiles', 'fields', 'effects', 'drops', 'obstacles']) w[key] = [];
  for (const key of ['volatilePulses', 'refractQueue', 'refractCounts']) delete w.ext[key];
  if(w.ext.relicRuntime)for(const key of ['mirrorQueue','gravityFields','iceFields','meteorUntil'])delete w.ext.relicRuntime[key];
  Object.assign(p, spawn, { fall: null, lift: null, dashUntil: 0, lungeUntil: 0, rootUntil: 0, snaredUntil: 0, frostSlowUntil: 0, zone: null });
  for (const companion of w.companions) {
    Object.assign(companion, spawn, { x: spawn.x + 1.3, targetBeaconId: null, stuckAt: null, lastProgressPos: { ...spawn } });
    delete companion.nav;
  }
  game.movement = { epoch: randomUUID(), session: null, ack: 0, received: 0, queue: [], retired: new Set(), time: w.time, combatMoveUntil: p.combatMoveUntil };
  game.input = {}; game.inputAt = -Infinity; game.pendingAttack = null;
  game.unloadedTotal += game.chunks.size;
  game.chunks.clear(); game.center = null;
  resetRoomTelemetry(w);
  game.syncChunks();
  ensurePendingEvent(m,room);
  game.message = `第 ${m.roomIndex + 1} / ${m.totalRooms} 房 · ${room.name}。${option.bonusSummary}。`;
}

function restore(p, hp, mana) {
  p.hp = Math.min(p.maxHp, p.hp + hp);
  p.mana = Math.min(p.maxMana, p.mana + mana);
}

export function activateGauntlet(game,target) {
  const w=game.runtime,m=w?.mission;
  if(!m?.gauntlet||!target)return false;
  const e=w.props.find(p=>p.id===target.id);
  if(!e||!(e.portal||e.raidSpring||e.raidAnvil||e.raidWager||e.raidCore))return false;
  const p=w.player,room=m.rooms[m.roomIndex];
  if(w.defeated||m.settled||!e.portal&&e.active)return true;
  if(e.raidSpring){
    e.active=true;
    restore(p,p.maxHp*.4,p.maxMana*.6);
    game.message='饮下微光泉水，回复 40% 生命与 60% 魔力。';
  }else if(e.raidAnvil){
    e.claimed=e.active=true;
    p.forgedSwordUntil=w.time+45;
    restore(p,30,0);
    const anvilReward=game.profile.grant({salvage:18},'raid-anvil','野战锻台',m.runId+':'+e.id);
    game.message=`淬剑完成，回复 30 生命${anvilReward?.salvage?`，残骸 +${anvilReward.salvage}`:''}，接下来 45 秒内剑伤提高 25%。`;
  }else if(e.raidWager){
    e.active=true;
    if(e.eventKind==='altar'){
      p.hp=Math.max(1,p.hp*.75);p.mana=p.maxMana;p.altarBoon={element:'fire',until:w.time+45};
      const altarReward=game.profile.grant({rp:24},'raid-altar','余烬献祭',m.runId+':'+e.id)??{};
      const altarText=altarReward.salvage&&!altarReward.rp?`残骸 +${altarReward.salvage}`:altarReward.rp?`研究点 +${altarReward.rp}`:'';
      game.message=`余烬燃起，魔力已满${altarText?`，${altarText}`:''}。接下来 45 秒内，炽焰伤害提高 20%，法术冷却缩短 25%。`;
    }else{
      room.wagerAccepted=true;room.cleared=false;
      for(const door of w.props)if(door.portal)door.active=false;
      const s=gauntletStructure(m);
      for(const x of [8,16]){
        const at=point(s.bounds[0]+x,13,0,s.id+':floor');
        const enemy=soldier(s.id+':wager-'+x,'elite','星界赌约精卫',at,120,{elite:true});
        tuneMonster(w,enemy);w.enemies.push(enemy);
      }
      m.goal=game.message='赌约已立，两名精卫倒下后北门将重新开启。';
    }
  }else if(e.portal){
    const option=e.portalOption;
    if(!room.cleared||!e.active||option.roomIndex!==m.roomIndex+1){
      game.message='传送门仍被封印，先肃清当前房间。';return true;
    }
    const claim=m.runId+':'+room.layoutId+':door';
    if(option.rewardType==='relic')game.profile.offerRelicChoice(m.runId,e.id,m.seed,m.roomIndex+1);
    if(option.rewardType==='research')game.profile.grant({rp:10},'raid-door',e.name,claim);
    if(option.rewardType==='salvage'){
      game.profile.grant({salvage:18},'raid-door',e.name,claim);
      restore(p,30,40);
    }
    enterNextRoom(game,option);
  }else{
    if(m.roomIndex!==m.totalRooms-1||!room.cleared||w.enemies.some(enemy=>enemy.hp>0&&!enemy.dead)){
      game.message='核心仍被封印，请先击败首领与护卫。';return true;
    }
    e.active=true;m.completed=true;m.settled=true;m.restored=[...m.nodes];
    const sReward=game.profile.grant(ECONOMY.rewards.raidSuccess,'raid-success','区域行动完成',m.runId+':success')??{};
    const fReward=game.profile.grant(ECONOMY.rewards.raidFullRestore,'raid-full','全部房间战利品已回收',m.runId+':full')??{};
    const tierUp=game.profile.raiseTier(MISSIONS.R.grantsTier);
    game.profile.recordRaid({nodes:3,success:true,full:true});
    game.applyBonuses();
    const totalRp=(sReward.rp??0)+(fReward.rp??0),totalSalvage=(sReward.salvage??0)+(fReward.salvage??0);
    const rewardParts=[];
    if(totalRp>0)rewardParts.push(`研究点 +${totalRp}`);
    if(totalSalvage>0)rewardParts.push(`残骸材料 +${totalSalvage}`);
    const tierText=tierUp?`。权限跃迁：${tierInfo(MISSIONS.R.grantsTier).title}`:'';
    m.goal=game.message=`随机区域行动完成，已肃清 ${m.totalRooms} / ${m.totalRooms} 房${rewardParts.length?`。${rewardParts.join('，')}`:''}${tierText}。按 M 返回据点。`;
  }
  game.epoch++;
  game.save();
  return true;
}
