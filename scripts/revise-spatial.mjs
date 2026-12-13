import fs from 'node:fs';
import { runCodingAgent } from '../coding-agent.mjs';
const library=JSON.parse(fs.readFileSync(new URL('../fixtures/library.json',import.meta.url),'utf8'));
const jobs=[
  ['烬落火雨','保留现有火雨的范围火场、两枚下落火球和消耗/持续设计，改用多层空间。火雨由天空落下：完整屋顶/楼板下的对象不能受到火雨或其火场伤害；露台/野外开敞目标仍受到伤害。火球真实撞顶，不要穿顶。火场只绑定施放时选定表面，不能伤害相同平面位置的楼上/地下。写 spaceVersion:2，保留中文原名。用真实前哨 scene:outpost 验证开敞露台有伤害、大厅顶棚下无伤害、重叠楼层不误伤、施法中保存恢复。不要扩充新的技能机制。'],
  ['灼焰领域','保留原灼焰领域的区域半径、持续、进入施加灼烧及离开后继续灼烧的行为，使用多层空间。领域绑定施放时捕获的可行走表面，高度不同的楼层不算区域内，施法者改换楼层不能把领域一起带走。程序观察可以看到开放处其他层目标，因此要在源码里正确区分高度/表面。不要把不同但连续同高的大厅和露台地板ID误当隔绝空间。写 spaceVersion:2，保留中文原名。用真实前哨 scene:outpost 验证同层伤害、重叠楼层隔离、离开区域后持续伤害、保存恢复。不要增加新的玩法要求。']
];
for(const [name,spatial] of jobs){
  const original=library.find(s=>s.name===name),previous=Object.fromEntries(['name','description','manaCost','cooldown','duration','source','spaceVersion'].map(k=>[k,original[k]])),jobId='spatial-preserve-'+original.generationId;
  console.log('START',name);
  try{
    const result=await runCodingAgent({request:spatial+'\n严格以提供的现有 source 为行为基线，不追溯旧请求。此前候选改动了原数值/重入行为，已经拒绝采用。仅作空间适配。火雨必须保持 manaCost35 / cooldown10 / duration4 / radius4.5 / fieldDps5 / fieldDuration4 / boltDamage2 / 非贯穿 / spawnTime0.2和0.9；只允许为天空和层高修正起点高度及增加exposure。领域必须保持原逐帧遍历、remaining<2时刷新到3秒，离开再进入仍可刷新；禁止memory.applied一次性过滤，禁止改变数字或追加新行为。请写必要的原行为回归断言，真实跑出这些行为。' ,tier:2,previous,jobId,onProgress:p=>console.log(name,p.stage,p.revision||0,p.attempts?.length||0)});
    fs.writeFileSync(new URL(`../evidence/revised-preserved-${name}.json`,import.meta.url),JSON.stringify(result,null,2));
    console.log('READY',name,result.candidate?.generationId);
  }catch(e){process.exitCode=1;console.error('FAILED',name,e.message);fs.writeFileSync(new URL(`../evidence/failed-preserved-${name}.json`,import.meta.url),JSON.stringify({error:e.message,generationId:e.generationId},null,2));}
}
