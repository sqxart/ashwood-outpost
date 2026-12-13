// Teaching progress is durable mission state, independent of transient FX/events.
export function markMilestone(world,key){
  if(world.mission?.id)(world.mission.progress ||= {})[key]=true;
}
export function teachingBlocker(world,device){
  const guard=world.enemies.find(g=>g.hp>0&&!g.prismTarget&&Math.abs((g.z??0)-(device.z??0))<1.5&&Math.hypot(g.x-device.x,g.y-device.y)<8.5);
  if(guard)return `【战备封锁】请先击败驻守的「${guard.name}」${guard.ward?'，用法术或机关击破源能护甲':''}，再激活${device.name}。`;
  const mission=world.mission,progress=mission?.progress||{};
  if(mission?.id==='T1'&&!progress.research&&!progress.cast&&!progress.barrel&&!(world.stats.researchSubmitted>0)&&!(world.stats.abilityCasts>0)&&!world.props.some(p=>p.kind==='barrel'&&p.hp<=0))return '【试炼校验】先在入口石碑按 F 借用雷法（按 V 施放）或按 R 提交研究，再点亮地下终端。';
  if(mission?.id==='T3'&&!progress.overcharge&&!(world.stats.overchargeCasts>0))return '【试炼校验】挥剑命中目标叠满 3 层「把控」后按任意法术键（Q/E/1–4/V）瞬发过载，或长按法术键 0.55 秒蓄力过载。';
  return null;
}
