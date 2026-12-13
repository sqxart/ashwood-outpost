import { buildCasterContext, castAs, distance, lineClear } from '../world.mjs';
import { randomUUID } from './crypto-compat.mjs';

/** 内置哨戒协议无需远程生成，点亮即可执行。 */
export const DEFAULT_V1_PROTOCOL=Object.freeze({id:'station-v1-default',name:'前哨哨戒协议 v1',
  description:'固定锚点向来袭敌军发射哨戒光束。',manaCost:24,cooldown:5,duration:3,spaceVersion:2,
  source:"function step(view,event,memory){return {memory:memory,ops:event.type==='cast'?[{type:'beam',x2:view.hero.x+view.aim.x*10,y2:view.hero.y+view.aim.y*10,width:0.6,damage:12,element:'lightning'}]:[]};}"});

/** 确保维护站扩展状态始终是可存档的纯 JSON 数据。 */
export function ensureStationEvolution(w,prop){
  const ext=w.ext??={},stations=ext.stations??={};
  const station=stations[prop.id]??={};
  const evo=station.evolution??={state:'idle',version:1,activeVersion:1,triggerSig:null,litToken:null,evolutionId:null,queuedAt:null,
    v1Candidate:{...DEFAULT_V1_PROTOCOL},v2Candidate:null,pendingSource:null,reverted:false,error:null};
  syncStationEvolutionProp(w,prop.id);
  return evo;
}

/** 将存档中的最高版本与当前生效版本投影到实体快照。 */
export function syncStationEvolutionProp(w,stationId){
  const evo=w.ext?.stations?.[stationId]?.evolution,prop=w.props.find(p=>p.id===stationId);
  if(evo&&prop)prop.stationEvolution={state:evo.state,version:evo.activeVersion,triggerSig:evo.triggerSig};
}

/** 清理指定协议版本的全部持续作用，不影响其他施法者。 */
export function clearStationProtocol(w, stationId, version) {
  const prefix = `protocol:${stationId}:v${version}:`;
  const belongs = value => String(value.abilityId ?? value.skillId ?? '').startsWith(prefix);
  for (const key of ['active', 'projectiles', 'fields', 'effects']) {
    w[key] = (w[key] ?? []).filter(value => !belongs(value));
  }
  for (const entity of [w.player, ...(w.companions ?? []), ...w.enemies, ...w.props]) {
    if (entity.statuses) entity.statuses = entity.statuses.filter(value => !belongs(value));
    if (String(entity.burnSource ?? '').startsWith(prefix)) {
      entity.burnUntil = 0;
      delete entity.burnSource;
      delete entity.burnContext;
      delete entity.burnHitTargetIds;
    }
  }
  w.props = w.props.filter(prop => {
    if (!belongs(prop)) return true;
    (w.removedEntityIds ??= []).push(prop.id);
    return false;
  });
}

/** 退回内置哨戒协议并刷新维护站投影。 */
export function revertLocalStationProtocol(w, stationId) {
  const station = w.ext?.stations?.[stationId];
  const evo = station?.evolution;
  if (!evo) return { ok: false, stationId };
  clearStationProtocol(w, stationId, 2);
  Object.assign(evo, { activeVersion: 1, reverted: true, litToken: randomUUID(), pendingSource: null });
  if (evo.state === 'queued' || evo.state === 'compiling') {
    Object.assign(evo, { state: 'failed', error: '已退回初版协议', queuedAt: null });
  }
  station.nextProtocolCastAt = w.time;
  syncStationEvolutionProp(w, stationId);
  if (w.ext.maintenanceNotice?.stationId === stationId) w.ext.maintenanceNotice = null;
  return { ok: true, stationId, version: 1 };
}

/** 守护最近且可见的敌军，不消耗玩家魔力。 */
export function castStationProtocol(w,prop){
  if(!prop.active)return;
  const station=w.ext.stations[prop.id],evo=station.evolution;
  if(w.time<(station.nextProtocolCastAt??0))return;
  const target=w.enemies.filter(e=>e.hp>0&&distance(prop,e)<=10&&lineClear(w,prop,e)).sort((a,b)=>distance(prop,a)-distance(prop,b))[0];
  if(!target)return;
  const version=evo.activeVersion===2&&evo.v2Candidate?2:1;
  const candidate=version===2?evo.v2Candidate:evo.v1Candidate;
  const ctx=buildCasterContext('anchor',prop,{abilityNs:`protocol:${prop.id}:v${version}`,tier:3,
    allowedOps:['projectile','steer','despawn','marker','burst','beam','field','status','push','decoy','end']});
  const result=castAs(w,ctx,candidate,{x:target.x-prop.x,y:target.y-prop.y,targetId:target.id,targetX:target.x,targetY:target.y,targetZ:target.z??0,surfaceId:target.surfaceId??null});
  // 施法事务会替换扩展对象，必须重新读取当前站点。
  w.ext.stations[prop.id].nextProtocolCastAt=w.time+(result?candidate.cooldown:1);
}

/** 使用已有协议在本地执行哨戒，不创建后台生成任务。 */
export function createLocalMaintenanceManager() {
  function step(w, dt) {
    for (const [id, station] of Object.entries(w.ext?.stations ?? {})) {
      const evo = station.evolution;
      if (!evo) continue;
      evo.pendingSource ??= null;
      if (!evo.v2Candidate) evo.activeVersion = 1;
      syncStationEvolutionProp(w, id);
      const prop = w.props.find(p => p.id === id);
      if (prop) castStationProtocol(w, prop);
    }
    if (w.ext?.maintenanceNotice && w.ext.maintenanceNotice.until <= w.time) {
      w.ext.maintenanceNotice = null;
    }
  }

  return {
    onEnter(w, ctx = {}) {
      for (const id of Object.keys(w.ext?.stations ?? {})) syncStationEvolutionProp(w, id);
      step(w);
    },
    step,
    enqueue(w, prop) {
      ensureStationEvolution(w, prop);
      castStationProtocol(w, prop);
      return Promise.resolve(null);
    },
  };
}
