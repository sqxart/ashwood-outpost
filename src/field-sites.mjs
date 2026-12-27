import { ECONOMY, scaleReward } from './economy.mjs';
import { decorateRoomGuards } from './encounter-director.mjs';

const INTERACTABLE_SITES = new Set(['element-altar', 'field-anvil', 'glimmer-spring']);

function resolvedLoot(base, key, tier = 0) {
  const scaled = scaleReward(base, key);
  if (tier >= ECONOMY.freeResearchTier) {
    return { rp: 0, salvage: (scaled.salvage ?? 0) + (scaled.rp ?? 0) * ECONOMY.rpToSalvageRate };
  }
  return { rp: scaled.rp ?? 0, salvage: scaled.salvage ?? 0 };
}

function formatLootSummary(reward) {
  const parts = [];
  if (reward.rp > 0) parts.push(`${reward.rp} 研究点`);
  if (reward.salvage > 0) parts.push(`${reward.salvage} 残骸材料`);
  return parts.join('、');
}

const sites = {
  'element-altar': ['献祭共鸣','恢复魔力。接下来 45 秒，法术冷却缩短 25%，祭坛对应源系伤害提高 20%。'],
  'field-anvil': ['淬炼佩剑',key=>'获得 '+scaleReward({salvage:10},key).salvage+' 残骸材料。接下来 45 秒，剑伤提高 25%。'],
  'glimmer-spring': ['汲取微光清泉','泉水洗去蚀雾积累。留在泉中每秒回复 6 生命与 8 魔力。'],
  'puzzle-stash': ['查看藏宝坪',(key,tier)=>'重盾卫与织法者看守着噬法挑战箱。借助棱镜或法术破甲开箱，可获'+chestLootText(key,tier)+'及圣物抉择。'],
  'hunt-circle': ['追踪精锐领队',(key,tier)=>'击败领队可额外获得 '+formatLootSummary(resolvedLoot({rp:5,salvage:12},key,tier))+'。孢虫与织法者随行。'],
  'corrupt-obelisk': ['调查腐化方尖碑',(key,tier)=>'方尖碑释放蚀雾，周期孵化守卫。击毁后净化周围 6 米，并获得 '+formatLootSummary(resolvedLoot({rp:6},key,tier))+'。'],
};
export function siteInteraction(e) {
  return e.poiKind && INTERACTABLE_SITES.has(e.poiKind) && sites[e.poiKind] && !e.claimed && !(e.hp<=0) ? sites[e.poiKind][0] : null;
}
export const chestReward = Object.freeze({rp:8,salvage:12});
export function chestRewardMessage(key, tier = 0){
  const r=resolvedLoot(chestReward,key,tier);
  const parts=[];
  if(r.rp>0)parts.push('研究点 +'+r.rp);
  if(r.salvage>0)parts.push('残骸材料 +'+r.salvage);
  return '开启「噬法挑战宝箱」：'+parts.join('，')+'，并发现一件待选战术圣物。';
}
export function chestLootText(key, tier = 0) {
  return formatLootSummary(resolvedLoot(chestReward, key, tier));
}
export function siteDescription(e,key='standard',tier=0) {
  const elementNames={fire:'炽焰',wind:'狂岚',ice:'玄冰',plant:'植物',space:'空间',shadow:'暗影',lightning:'狂雷'};
  const description=sites[e.poiKind][1];
  return (typeof description==='function'?description(key,tier):description) + (e.element ? ' 共鸣源系 · '+elementNames[e.element] : '') +
    (e.claimed||e.chestState==='claimed'||e.defeated ? ' · 已完成' : '');
}
export function useFieldSite(game,e) {
  const w=game.runtime,p=w.player;
  switch(e.poiKind) {
    case 'element-altar':
      p.mana=p.maxMana;
      p.altarBoon={element:e.element,until:w.time+45};
      e.claimed=e.active=true;
      break;
    case 'field-anvil':
      game.profile.grant({salvage:10},'field-anvil',e.name,(w.worldInstanceId||game.world.id)+':'+e.id);
      p.forgedSwordUntil=w.time+45;
      e.claimed=e.active=true;
      break;
    case 'glimmer-spring': p.mistCorrosion=0; break;
  }
  game.message=e.name+' · '+siteDescription(e,game.profile.state.difficulty,game.profile.state.tier);
  game.save();
}

export function batheInSpring(w,dt) {
  const p=w.player;
  if(!w.props.some(e=>e.poiKind==='glimmer-spring'&&Math.abs((e.z??0)-p.z)<1.2&&Math.hypot(e.x-p.x,e.y-p.y)<=e.radius))return;
  p.mistCorrosion=0;
  p.hp=Math.min(p.maxHp,p.hp+6*dt);
  p.mana=Math.min(p.maxMana,p.mana+8*dt);
}

/** 为野外据点周边守卫挂载阵型角色与主源系元数据（纯增量，不改现有物种和位置）。 */
export function decorateFieldSiteGuards(w, site) {
  if (!site?.id || !Array.isArray(w?.enemies)) return null;
  const guards = w.enemies.filter(e => e.hp > 0 && e.team !== 'hero' && (e.team === 'enemy' || ['rusher', 'ranger', 'elite'].includes(e.kind)) && Math.hypot(e.x - site.x, e.y - site.y) <= 10);
  if (!guards.length) return null;
  const roleId = site.poiKind === 'puzzle-stash' ? 'anti-ranged' : site.poiKind === 'hunt-circle' ? 'stealth-pack' : 'mage-coven';
  return decorateRoomGuards(guards, { seed: w.seed ?? 'ashwood', key: `site:${site.id}`, roleId, level: 2 });
}
