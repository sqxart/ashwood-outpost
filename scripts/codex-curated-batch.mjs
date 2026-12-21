import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const OUT_PATH = resolve(ROOT, 'generated/codex-curated-75.json');

// 12 类彼此独立的法术代码骨架，确保机械手感与实战表现真正差异化而非单纯换色。
const SKELETONS = {
  // 1. 扇形连射 + 命中炸裂（支持 T1）
  fanVolley: ({ tag, el, el2, n, dmg, spd, spread, pierce, life, bRad, bDmg }) => `function step(v,e,m){var ops=[];m=m||{};var h=v.hero,t=v.target;if(e.type==='cast'){var dx=t.x-h.x,dy=t.y-h.y,d=Math.hypot(dx,dy)||1;m.ux=dx/d;m.uy=dy/d;m.s=0;m.done=false;}if((e.type==='cast'||e.type==='tick')&&m.s<${n}&&e.elapsed>=m.s*0.12){var a=(m.s-${((n - 1) / 2).toFixed(1)})*${spread};var c=Math.cos(a),s=Math.sin(a),vx=(m.ux*c-m.uy*s)*${spd},vy=(m.ux*s+m.uy*c)*${spd};ops.push({type:'projectile',tag:'${tag}'+m.s,dx:m.ux*0.5,dy:m.uy*0.5,vx:vx,vy:vy,damage:${dmg},life:${life},radius:0.26,element:'${el}',pierce:${pierce ? 'true' : 'false'}});m.s++;}if(e.type==='impact'&&!m.done){for(var i=0;i<(e.hits||[]).length;i++){var x=e.hits[i];if(x.kind==='target'||x.kind==='ground'){ops.push({type:'burst',x:x.x,y:x.y,z:x.z,surfaceId:x.surfaceId,radius:${bRad},damage:${bDmg},element:'${el2 || el}'});m.done=true;break;}}}return {ops:ops,memory:m};}`,

  // 2. 双弧回旋收束飞镰（steer 轨迹变化，支持 T1）
  boomerangPincer: ({ tag, el, el2, dmg, spd, bend, steerAt, bRad, bDmg }) => `function step(v,e,m){var ops=[];m=m||{};var h=v.hero,t=v.target;if(e.type==='cast'){var dx=t.x-h.x,dy=t.y-h.y,d=Math.hypot(dx,dy)||1;var ux=dx/d,uy=dy/d;m.tx=t.x;m.ty=t.y;m.st=false;m.b=false;[-1,1].forEach(function(sg,i){var a=sg*${bend},c=Math.cos(a),s=Math.sin(a);ops.push({type:'projectile',tag:'${tag}'+i,dx:ux*0.4-uy*sg*0.35,dy:uy*0.4+ux*sg*0.35,vx:(ux*c-uy*s)*${spd},vy:(ux*s+uy*c)*${spd},damage:${dmg},life:1.8,radius:0.27,element:'${el}',pierce:true});});}if(e.type==='tick'&&!m.st&&e.elapsed>=${steerAt}){m.st=true;for(var j=0;j<(v.bolts||[]).length;j++){var b=v.bolts[j],ex=m.tx-b.x,ey=m.ty-b.y,ed=Math.hypot(ex,ey)||1;ops.push({type:'steer',tag:b.tag,vx:ex/ed*${Math.min(12, spd + 2)},vy:ey/ed*${Math.min(12, spd + 2)},vz:0});}}if(e.type==='impact'&&!m.b){for(var k=0;k<(e.hits||[]).length;k++){var hit=e.hits[k];if(hit.kind==='target'){ops.push({type:'burst',x:hit.x,y:hit.y,z:hit.z,surfaceId:hit.surfaceId,radius:${bRad},damage:${bDmg},element:'${el2 || el}'});m.b=true;break;}}}return {ops:ops,memory:m};}`,

  // 3. 交叉瞬发光枪 / 折光射线（支持 T1）
  crossBeam: ({ el, el2, len, w, dmg, push, count, delay, impRad, impDmg }) => `function step(v,e,m){var ops=[];m=m||{};var h=v.hero,t=v.target;if(e.type==='cast'){var dx=t.x-h.x,dy=t.y-h.y,d=Math.hypot(dx,dy)||1;m.ux=dx/d;m.uy=dy/d;m.tx=t.x;m.ty=t.y;m.ts=t.surfaceId;m.n=0;}if((e.type==='cast'||e.type==='tick')&&m.n<${count}&&e.elapsed>=m.n*${delay}){var ang=m.n===0?0:(m.n%2===1?0.09:-0.09);var c=Math.cos(ang),s=Math.sin(ang),ux=m.ux*c-m.uy*s,uy=m.ux*s+m.uy*c;ops.push({type:'beam',x2:h.x+ux*${len},y2:h.y+uy*${len},width:${w},damage:${dmg},push:${push},element:'${mCountEl(el, el2)}'});${impDmg > 0 ? `if(m.n===0)ops.push({type:'burst',x:m.tx,y:m.ty,radius:${impRad},damage:${impDmg},element:'${el2 || el}',...(m.ts?{surfaceId:m.ts}:{})});` : ''}m.n++;}return {ops:ops,memory:m};}`,

  // 4. 聚怪/震爆 + 二段延迟爆（支持 T1，含负向 impulse 拉扯）
  doubleBurst: ({ el, el2, rad1, dmg1, imp1, delay, rad2, dmg2, imp2 }) => `function step(v,e,m){var ops=[];m=m||{};var t=v.target;if(e.type==='cast'){m.x=t.x;m.y=t.y;m.s=t.surfaceId;m.stage=1;ops.push({type:'marker',tag:'mb',x:m.x,y:m.y,radius:${Math.max(rad1, rad2)},duration:${(delay + 0.5).toFixed(2)},element:'${el}'});ops.push({type:'burst',x:m.x,y:m.y,radius:${rad1},damage:${dmg1},impulse:${imp1},element:'${el}',...(m.s?{surfaceId:m.s}:{})});}if(e.type==='tick'&&m.stage===1&&e.elapsed>=${delay}){m.stage=2;ops.push({type:'burst',x:m.x,y:m.y,radius:${rad2},damage:${dmg2},impulse:${imp2},element:'${el2 || el}',...(m.s?{surfaceId:m.s}:{})});}return {ops:ops,memory:m};}`,

  // 5. 高空抛射陨石雨（worldZ + gravity 落地爆裂，适合 T1/T3/T4/T5）
  meteorRain: ({ tag, el, el2, count, baseDmg, grav, rad, bDmg, beamFin }) => `function step(v,e,m){var ops=[];m=m||{};var t=v.target;if(e.type==='cast'){m.cx=t.x;m.cy=t.y;m.cz=t.z||0;m.s=t.surfaceId;m.n=0;m.hit=0;ops.push({type:'marker',tag:'${tag}z',x:m.cx,y:m.cy,radius:${rad + 0.8},duration:${(count * 0.25 + 1.4).toFixed(2)},element:'${el}'});}if((e.type==='cast'||e.type==='tick')&&m.n<${count}&&e.elapsed>=m.n*0.24){var ox=m.n===0?0:(m.n%2===1?0.5:-0.5),oy=m.n===0?0:0.35;ops.push({type:'projectile',tag:'${tag}'+m.n,x:m.cx+ox,y:m.cy+oy,worldZ:Math.min(28,m.cz+3.2+m.n*0.8),vx:0,vy:0,vz:-7,gravity:${grav},damage:${baseDmg},life:2.4,radius:0.34,element:'${el}'});m.n++;}if(e.type==='impact'&&m.hit<${count}){for(var i=0;i<(e.hits||[]).length;i++){var h=e.hits[i];if(h.kind==='ground'||h.kind==='target'){ops.push({type:'burst',x:h.x,y:h.y,z:h.z,surfaceId:h.surfaceId,radius:${rad},damage:${bDmg},element:'${el2 || el}'});m.hit++;${beamFin ? `if(m.hit===1){var dx=h.x-v.hero.x,dy=h.y-v.hero.y,d=Math.hypot(dx,dy)||1;ops.push({type:'beam',x2:v.hero.x+dx/d*9,y2:v.hero.y+dy/d*9,width:0.35,damage:${beamFin},element:'${el2 || el}'});}` : ''}break;}}}return {ops:ops,memory:m};}`,

  // 6. 持续领域 + 同 tag 随动追踪 + 可选结束爆（T2+）
  trackingField: ({ tag, el, el2, rad, dps, dur, pull, speed, endBurst }) => `function step(v,e,m){var ops=[];m=m||{};var t=v.target;if(e.type==='cast'){m.x=t.x;m.y=t.y;m.s=t.surfaceId;m.end=false;ops.push({type:'field',tag:'${tag}',x:m.x,y:m.y,radius:${rad},damage:${dps},duration:${dur},pull:${pull},element:'${el}',...(m.s?{surfaceId:m.s}:{})});}if(e.type==='tick'&&!m.end){var near=(v.enemies||[]).filter(function(o){return o.hp>0&&Math.abs((o.z||0)-(v.hero.z||0))<1;}).sort(function(a,b){return Math.hypot(a.x-m.x,a.y-m.y)-Math.hypot(b.x-m.x,b.y-m.y);})[0];if(near&&${speed}>0){var dx=near.x-m.x,dy=near.y-m.y,d=Math.hypot(dx,dy)||1;if(d>0.25){var stepLen=Math.min(${speed}*(e.dt||0.05),d);m.x+=dx/d*stepLen;m.y+=dy/d*stepLen;ops.push({type:'field',tag:'${tag}',x:m.x,y:m.y,radius:${rad},damage:${dps},duration:${dur},pull:${pull},element:'${el}'});}}${endBurst > 0 ? `if(e.elapsed>=${(dur - 0.15).toFixed(2)}){ops.push({type:'burst',x:m.x,y:m.y,radius:${rad},damage:${endBurst},element:'${el2 || el}',...(m.s?{surfaceId:m.s}:{})});m.end=true;}` : ''}}return {ops:ops,memory:m};}`,

  // 7. 印记挂载 + 延时吞噬引爆（status + consume:true，T2+）
  markDetonate: ({ key, label, el, el2, dps, dur, consumeAt, maxT, openerDmg, extraBeam }) => `function step(v,e,m){var ops=[];m=m||{};var t=v.target,h=v.hero;if(e.type==='cast'){m.ids=[];m.done=false;var foes=(v.enemies||[]).filter(function(o){return o.hp>0&&Math.abs((o.z||0)-(h.z||0))<1&&Math.hypot(o.x-t.x,o.y-t.y)<4.5;}).sort(function(a,b){return Math.hypot(a.x-t.x,a.y-t.y)-Math.hypot(b.x-t.x,b.y-t.y);});for(var i=0;i<foes.length&&i<${maxT};i++){m.ids.push(foes[i].id);ops.push({type:'status',targetId:foes[i].id,key:'${key}',label:'${label}',element:'${el}',damage:${dps},duration:${dur}});}${openerDmg > 0 ? `ops.push({type:'burst',x:t.x,y:t.y,radius:1.6,damage:${openerDmg},element:'${el2 || el}',...(t.surfaceId?{surfaceId:t.surfaceId}:{})});` : ''}${extraBeam ? `var dx=t.x-h.x,dy=t.y-h.y,d=Math.hypot(dx,dy)||1;ops.push({type:'beam',x2:h.x+dx/d*9,y2:h.y+dy/d*9,width:0.32,damage:${extraBeam},element:'${el2 || el}'});` : ''}}if(e.type==='tick'&&!m.done&&e.elapsed>=${consumeAt}){for(var j=0;j<(m.ids||[]).length;j++)ops.push({type:'status',targetId:m.ids[j],key:'${key}',consume:true,element:'${el2 || el}'});m.done=true;}return {ops:ops,memory:m};}`,

  // 8. 环绕护体剑阵 + 智能索敌出击（orbit + steer，T2+）
  orbitBlades: ({ tag, el, el2, count, ringR, dmg, spd, pullBurst }) => `function step(v,e,m){var ops=[];m=m||{};var h=v.hero,t=v.target;if(e.type==='cast'){m.ang=0;m.gone={};for(var i=0;i<${count};i++){var a=i*Math.PI*2/${count};ops.push({type:'projectile',tag:'${tag}'+i,dx:Math.cos(a)*${ringR},dy:Math.sin(a)*${ringR},vx:Math.cos(a+1.4)*6,vy:Math.sin(a+1.4)*6,damage:${dmg},life:4.2,radius:0.25,element:'${el}',pierce:true});}${pullBurst ? `ops.push({type:'burst',x:t.x,y:t.y,radius:2.2,damage:${pullBurst},impulse:-1.2,element:'${el2 || el}',...(t.surfaceId?{surfaceId:t.surfaceId}:{})});` : ''}}if(e.type==='tick'){m.ang=(m.ang||0)+(e.dt||0.05)*2.8;var foes=(v.enemies||[]).filter(function(o){return o.hp>0&&Math.abs((o.z||0)-(h.z||0))<1;}).sort(function(a,b){return Math.hypot(a.x-h.x,a.y-h.y)-Math.hypot(b.x-h.x,b.y-h.y);});for(var j=0;j<(v.bolts||[]).length;j++){var b=v.bolts[j],idx=j;if(foes.length&&e.elapsed>=0.25+idx*0.18){var tgt=foes[idx%foes.length],dx=tgt.x-b.x,dy=tgt.y-b.y,d=Math.hypot(dx,dy)||1;ops.push({type:'steer',tag:b.tag,vx:dx/d*${Math.min(11.8, spd)},vy:dy/d*${Math.min(11.8, spd)},vz:0});}else{var aa=m.ang+idx*Math.PI*2/${count},tx=h.x+Math.cos(aa)*${ringR},ty=h.y+Math.sin(aa)*${ringR},ux=tx-b.x,uy=ty-b.y,ud=Math.hypot(ux,uy)||1,sp=Math.min(${Math.min(11.8, spd)},ud*6+1);ops.push({type:'steer',tag:b.tag,vx:ux/ud*sp,vy:uy/ud*sp,vz:0});}}}return {ops:ops,memory:m};}`,

  // 9. 图腾中继阵地（decoy 锚点发射弹体/光束/领域，T2+）
  totemRelay: ({ tag, el, el2, dur, rad, mode, shotDmg, fieldDps, fieldDur }) => `function step(v,e,m){var ops=[];m=m||{};var t=v.target,h=v.hero;if(e.type==='cast'){m.x=t.x;m.y=t.y;m.s=t.surfaceId;m.n=0;ops.push({type:'decoy',x:m.x,y:m.y,radius:${rad},duration:${dur},element:'${el}',...(m.s?{surfaceId:m.s}:{})});${fieldDps > 0 ? `ops.push({type:'field',tag:'${tag}f',x:m.x,y:m.y,radius:2.2,damage:${fieldDps},duration:${fieldDur},element:'${el2 || el}',...(m.s?{surfaceId:m.s}:{})});` : ''}}if(e.type==='tick'&&m.n<3&&e.elapsed>=0.25+m.n*0.65){var foe=(v.enemies||[]).filter(function(o){return o.hp>0&&Math.abs((o.z||0)-(h.z||0))<1;}).sort(function(a,b){return Math.hypot(a.x-m.x,a.y-m.y)-Math.hypot(b.x-m.x,b.y-m.y);})[0];var tx=foe?foe.x:m.x,ty=foe?foe.y:m.y;var dx=tx-m.x,dy=ty-m.y,d=Math.hypot(dx,dy);if(d<0.1){dx=v.aim.x;dy=v.aim.y;d=1;}if('${mode}'==='beam'){ops.push({type:'beam',x2:m.x+dx/d*4.5,y2:m.y+dy/d*4.5,width:0.34,damage:${shotDmg},element:'${el2 || el}'});}else if('${mode}'==='burst'){ops.push({type:'burst',x:m.x,y:m.y,radius:2.0,damage:${shotDmg},element:'${el2 || el}',...(m.s?{surfaceId:m.s}:{})});}else{ops.push({type:'projectile',tag:'${tag}'+m.n,x:m.x,y:m.y,vx:dx/d*8,vy:dy/d*8,damage:${shotDmg},life:1.2,radius:0.26,element:'${el2 || el}'});}m.n++;}return {ops:ops,memory:m};}`,

  // 10. 护盾 + 受击反震 + 主动余波（shield + lastHit，T2+）
  shieldCounter: ({ el, el2, amount, dur, burstDmg, burstRad, pushForce }) => `function step(v,e,m){var ops=[];m=m||{};var h=v.hero,t=v.target;if(e.type==='cast'){m.last=0;ops.push({type:'shield',amount:${amount},duration:${dur}});ops.push({type:'burst',x:t.x,y:t.y,radius:${burstRad},damage:${burstDmg},impulse:${pushForce},element:'${el}',...(t.surfaceId?{surfaceId:t.surfaceId}:{})});}if(e.type==='tick'&&h.lastHit&&h.lastHit.time>(m.last||0)){m.last=h.lastHit.time;ops.push({type:'burst',x:h.x,y:h.y,radius:${burstRad},damage:${Math.max(4, Math.round(burstDmg * 0.8))},impulse:${pushForce},element:'${el2 || el}'});}return {ops:ops,memory:m};}`,

  // 11. 瞬步闪现双段斩（shift dash + 起终点光束/爆发，T2+）
  shiftStrike: ({ el, el2, dist, mode, beamDmg, burstDmg, shieldAmt }) => `function step(v,e,m){var ops=[];m=m||{};var h=v.hero,t=v.target;if(e.type==='cast'){var dx=t.x-h.x,dy=t.y-h.y,d=Math.hypot(dx,dy)||1;m.ux=dx/d;m.uy=dy/d;m.sx=h.x+m.ux*Math.min(${dist},Math.max(0.8,d*0.65));m.sy=h.y+m.uy*Math.min(${dist},Math.max(0.8,d*0.65));${shieldAmt > 0 ? `ops.push({type:'shield',amount:${shieldAmt},duration:2.5});` : ''}ops.push({type:'shift',x:m.sx,y:m.sy,mode:'${mode}',...(h.surfaceId?{surfaceId:h.surfaceId}:{})});m.fired=false;}if(e.type==='tick'&&!m.fired&&e.elapsed>=0.12){m.fired=true;ops.push({type:'beam',x2:h.x+m.ux*8,y2:h.y+m.uy*8,width:0.38,damage:${beamDmg},element:'${el}'});${burstDmg > 0 ? `ops.push({type:'burst',x:t.x,y:t.y,radius:1.8,damage:${burstDmg},element:'${el2 || el}',...(t.surfaceId?{surfaceId:t.surfaceId}:{})});` : ''}}return {ops:ops,memory:m};}`,

  // 12. 强力击退 / 黑洞牵引控场接追击（field/burst + push，T2+）
  vortexCombo: ({ tag, el, el2, rad, dps, dur, pull, pushF, followDmg, key, label }) => `function step(v,e,m){var ops=[];m=m||{};var t=v.target,h=v.hero;if(e.type==='cast'){m.x=t.x;m.y=t.y;m.s=t.surfaceId;m.fired=false;ops.push({type:'field',tag:'${tag}',x:m.x,y:m.y,radius:${rad},damage:${dps},duration:${dur},pull:${pull},element:'${el}',...(m.s?{surfaceId:m.s}:{})});${key ? `var f=(v.enemies||[]).filter(function(o){return o.hp>0&&Math.abs((o.z||0)-(h.z||0))<1;}).sort(function(a,b){return Math.hypot(a.x-m.x,a.y-m.y)-Math.hypot(b.x-m.x,b.y-m.y);})[0];if(f)ops.push({type:'status',targetId:f.id,key:'${key}',label:'${label}',element:'${el2 || el}',damage:2,duration:2.4});` : ''}}if(e.type==='tick'&&!m.fired&&e.elapsed>=0.65){m.fired=true;${pushF !== 0 ? `var foes=(v.enemies||[]).filter(function(o){return o.hp>0&&Math.hypot(o.x-m.x,o.y-m.y)<${rad + 1};});for(var i=0;i<foes.length&&i<2;i++){var dx=foes[i].x-h.x,dy=foes[i].y-h.y,d=Math.hypot(dx,dy)||1;ops.push({type:'push',targetId:foes[i].id,dx:dx/d,dy:dy/d,force:${pushF}});}` : `ops.push({type:'burst',x:m.x,y:m.y,radius:${Math.min(3.5, rad)},damage:${followDmg},element:'${el2 || el}',...(m.s?{surfaceId:m.s}:{})});`}}return {ops:ops,memory:m};}`,
};

function mCountEl(el, el2) {
  return el2 || el;
}

// 75 个精编法术矩阵：
// T1 = 15 | T2 = 14 | T3 = 16 | T4 = 15 | T5 = 15
const CURATED = [
  // ================= T1 (15 个，严格仅用基础 7 原语) =================
  {
    name: '赤烬三连矢', tier: 1, element: 'fire', manaCost: 28, cooldown: 5, duration: 2.2,
    summary: '连发三枚赤焰飞弹并在命中处炸开小火环',
    description: '朝准星微扇形连射三枚炽焰飞弹，首个命中点激起范围火浪灼烧邻近敌群。',
    archetypes: ['projectile', 'burst'], tags: ['爆发', '弹道'],
    source: SKELETONS.fanVolley({ tag: 'cj', el: 'fire', n: 3, dmg: 6, spd: 10, spread: 0.14, pierce: false, life: 1.5, bRad: 1.4, bDmg: 6 }),
  },
  {
    name: '霜针连刺', tier: 1, element: 'ice', manaCost: 28, cooldown: 5, duration: 2.4,
    summary: '连射三枚冰针减速并连续叠冻目标',
    description: '快速射出三道寒霜细针，先减速后冻结命中之敌，并在末段崩出冰屑。',
    archetypes: ['projectile', 'burst'], tags: ['控制', '弹道'],
    source: SKELETONS.fanVolley({ tag: 'sn', el: 'ice', n: 3, dmg: 6, spd: 11, spread: 0.08, pierce: false, life: 1.6, bRad: 1.3, bDmg: 5 }),
  },
  {
    name: '惊雷一线天', tier: 1, element: 'lightning', manaCost: 26, cooldown: 4.5, duration: 1.2,
    summary: '发出高速雷霆光束贯通直线并触发跳雷',
    description: '瞬发一道凝聚雷光穿透直线上所有敌军，同时激荡电弧跳跃至近旁目标。',
    archetypes: ['beam'], tags: ['爆发', '射线'],
    source: SKELETONS.crossBeam({ el: 'lightning', len: 7.5, w: 0.42, dmg: 12, push: 0.5, count: 1, delay: 0.2, impRad: 1.2, impDmg: 5 }),
  },
  {
    name: '磁雷脉冲丸', tier: 1, element: 'lightning', manaCost: 30, cooldown: 5.5, duration: 2.2,
    summary: '发射穿透雷球并在命中处引爆电弧',
    description: '凝聚一枚贯穿雷球直扑敌阵，首次撞击目标时在原地炸出跳跃雷环。',
    archetypes: ['projectile', 'burst'], tags: ['爆发', '弹道'],
    source: SKELETONS.fanVolley({ tag: 'ml', el: 'lightning', n: 2, dmg: 7, spd: 10.5, spread: 0.1, pierce: true, life: 1.5, bRad: 1.5, bDmg: 6 }),
  },
  {
    name: '青藤毒棘弹', tier: 1, element: 'plant', manaCost: 28, cooldown: 5.5, duration: 2.6,
    summary: '抛射剧毒孢弹落地缠绕并定身敌群',
    description: '投掷两枚带弧线的剧毒孢子弹，落地或命中时爆开毒藤将敌人短暂定身。',
    archetypes: ['projectile', 'burst'], tags: ['剧毒', '控制'],
    source: SKELETONS.meteorRain({ tag: 'dj', el: 'plant', count: 2, baseDmg: 6, grav: 7, rad: 1.6, bDmg: 6 }),
  },
  {
    name: '古木根须震', tier: 1, element: 'plant', manaCost: 26, cooldown: 5, duration: 1.8,
    summary: '在落点两次引爆藤蔓冲击定身周围敌人',
    description: '唤起潜伏地底的古木根须于落点接连破土，困住范围内所有敌人。',
    archetypes: ['burst'], tags: ['控制', '爆发'],
    source: SKELETONS.doubleBurst({ el: 'plant', rad1: 1.8, dmg1: 6, imp1: -0.4, delay: 0.45, rad2: 1.6, dmg2: 7, imp2: 0 }),
  },
  {
    name: '星芒折光束', tier: 1, element: 'space', manaCost: 24, cooldown: 4.5, duration: 1.2,
    summary: '瞬发圣光折光射线贯通敌阵并轻拉目标',
    description: '借星界折光凝成一道清亮圣光射线，穿透直线敌人并收束落点气流。',
    archetypes: ['beam'], tags: ['圣光', '射线'],
    source: SKELETONS.crossBeam({ el: 'space', len: 7.4, w: 0.4, dmg: 12, push: -0.6, count: 1, delay: 0.2, impRad: 0, impDmg: 0 }),
  },
  {
    name: '虚空聚星爆', tier: 1, element: 'space', manaCost: 30, cooldown: 6, duration: 1.8,
    summary: '先以引力拉拢敌群再炸出二段星爆',
    description: '在落点张开微缩星界引力将周围敌人扯向中心，紧接着崩裂造成范围伤害。',
    archetypes: ['burst', 'vortex'], tags: ['聚怪', '爆发'],
    source: SKELETONS.doubleBurst({ el: 'space', rad1: 2.2, dmg1: 5, imp1: -1.2, delay: 0.4, rad2: 1.8, dmg2: 8, imp2: 0.5 }),
  },
  {
    name: '幽影穿刺镖', tier: 1, element: 'shadow', manaCost: 28, cooldown: 5, duration: 2.2,
    summary: '两道暗影飞镖向外撇开后收束穿刺目标',
    description: '左右甩出两枚暗影飞镰，半途折向收束于瞄准点，连续贯穿并施加易伤。',
    archetypes: ['projectile', 'burst'], tags: ['斩击', '弹道'],
    source: SKELETONS.boomerangPincer({ tag: 'yy', el: 'shadow', dmg: 6, spd: 9, bend: 0.48, steerAt: 0.22, bRad: 1.4, bDmg: 6 }),
  },
  {
    name: '暮光噬甲束', tier: 1, element: 'shadow', manaCost: 26, cooldown: 4.8, duration: 1.2,
    summary: '发射穿透暗影射线破甲并附加易伤',
    description: '释放凝炼暮光穿透护盾与直线敌阵，命中的目标短时间内更易受伤。',
    archetypes: ['beam'], tags: ['控制', '射线'],
    source: SKELETONS.crossBeam({ el: 'shadow', len: 7.5, w: 0.45, dmg: 11, push: 0, count: 1, delay: 0.2, impRad: 1.3, impDmg: 5 }),
  },
  {
    name: '双旋风飞镰', tier: 1, element: 'wind', manaCost: 30, cooldown: 5.5, duration: 2.2,
    summary: '掷出两道弧形风镰半途向目标收束合击',
    description: '向两侧斜射狂岚飞镰，短暂外扩后疾速折返汇合于瞄准点并激起风爆。',
    archetypes: ['projectile', 'burst'], tags: ['斩击', '弹道'],
    source: SKELETONS.boomerangPincer({ tag: 'fl', el: 'wind', dmg: 6, spd: 9.5, bend: 0.52, steerAt: 0.22, bRad: 1.5, bDmg: 6 }),
  },
  {
    name: '流风斩影束', tier: 1, element: 'wind', manaCost: 26, cooldown: 4.5, duration: 1.2,
    summary: '沿直线疾射两段轻盈风刃光束并推开敌人',
    description: '借轻风瞬斩前方路径，连续扫出两道狭窄风刃逼退贴近的敌军。',
    archetypes: ['beam'], tags: ['斩击', '射线'],
    source: SKELETONS.crossBeam({ el: 'wind', len: 7.2, w: 0.34, dmg: 8, push: 0.9, count: 2, delay: 0.16, impRad: 0, impDmg: 0 }),
  },
  {
    name: '凛冬冰晶炸', tier: 1, element: 'ice', manaCost: 30, cooldown: 6, duration: 1.8,
    summary: '目标点接连爆发两层霜浪先减速后冰封',
    description: '在指定处引爆双段寒霜，首击冻缓敌军行动，二击立刻凝结坚冰冻结目标。',
    archetypes: ['burst'], tags: ['控制', '爆发'],
    source: SKELETONS.doubleBurst({ el: 'ice', rad1: 1.8, dmg1: 6, imp1: 0, delay: 0.42, rad2: 1.7, dmg2: 7, imp2: 0 }),
  },
  {
    name: '腐孢燃爆丸', tier: 1, element: 'plant', fusionElements: ['plant', 'fire'], manaCost: 32, cooldown: 6, duration: 2.5,
    summary: '抛射毒孢弹落地引发炽焰范围爆裂',
    description: '双系初阶合击：高抛一枚剧毒孢子，撞地后引燃孢雾轰击周围敌群。',
    archetypes: ['projectile', 'burst'], tags: ['剧毒', '爆发'],
    source: SKELETONS.meteorRain({ tag: 'fb', el: 'plant', el2: 'fire', count: 2, baseDmg: 6, grav: 8, rad: 1.7, bDmg: 7 }),
  },
  {
    name: '耀光裂穹枪', tier: 1, element: 'space', fusionElements: ['space', 'lightning'], manaCost: 30, cooldown: 5.5, duration: 1.4,
    summary: '圣光与雷霆交织的穿透双发长枪射线',
    description: '融合圣光折光与狂雷疾速，沿直线连射两记清脆光枪击穿整列敌军。',
    archetypes: ['beam'], tags: ['圣光', '射线'],
    source: SKELETONS.crossBeam({ el: 'space', el2: 'lightning', len: 7.4, w: 0.35, dmg: 9, push: 0, count: 2, delay: 0.18, impRad: 0, impDmg: 0 }),
  },

  // ================= T2 (14 个，解锁全 12 原语) =================
  {
    name: '焦土余烬阵', tier: 2, element: 'fire', manaCost: 36, cooldown: 7, duration: 3.5,
    summary: '铺开追踪敌群的火焰领域并收尾引爆',
    description: '在落点点燃随战况缓移的炽焰领域，持续灼烧目标并在熄灭前轰然炸开。',
    archetypes: ['field', 'burst'], tags: ['领域', '爆发'],
    source: SKELETONS.trackingField({ tag: 'jt', el: 'fire', rad: 2.2, dps: 3, dur: 2.8, pull: 0, speed: 1.4, endBurst: 8 }),
  },
  {
    name: '燃印连环引', tier: 2, element: 'fire', manaCost: 30, cooldown: 6.5, duration: 2.5,
    summary: '挂上灼烧印记片刻后吞噬余烬引爆',
    description: '点燃落点附近至多两名敌人，待火势蔓延一秒后引爆残余灼烧造成瞬时重创。',
    archetypes: ['mark', 'detonate'], tags: ['控制', '引爆'],
    source: SKELETONS.markDetonate({ key: 'ember-m', label: '燃印', el: 'fire', dps: 3, dur: 3.5, consumeAt: 0.9, maxT: 2, openerDmg: 6 }),
  },
  {
    name: '炎铠反震环', tier: 2, element: 'fire', manaCost: 32, cooldown: 7.5, duration: 4,
    summary: '张开护盾并震爆周围受击自动反击',
    description: '披覆吸收伤害的烈焰护盾，展开瞬间推开敌军，期间每次受击均会炸开火环。',
    archetypes: ['shield', 'burst'], tags: ['护盾', '辅助'],
    source: SKELETONS.shieldCounter({ el: 'fire', amount: 18, dur: 3.5, burstDmg: 8, burstRad: 2.1, pushForce: 1.0 }),
  },
  {
    name: '清风聚灵涡', tier: 2, element: 'wind', manaCost: 34, cooldown: 7, duration: 3.2,
    summary: '展开可随动的狂岚漩涡持续牵引割伤',
    description: '在瞄准处凝起跟随近敌游走的聚怪旋风，把四周敌军拉进风眼连续切割。',
    archetypes: ['field', 'vortex'], tags: ['聚怪', '领域'],
    source: SKELETONS.trackingField({ tag: 'qf', el: 'wind', rad: 2.5, dps: 2, dur: 2.8, pull: 2.0, speed: 1.8, endBurst: 0 }),
  },
  {
    name: '踏风瞬步斩', tier: 2, element: 'wind', manaCost: 30, cooldown: 6.5, duration: 1.6,
    summary: '无敌冲刺切入后挥出穿透狂岚射线',
    description: '借疾风瞬步调整站位，随即沿瞄准线释放一道凛冽风刃并炸开落点气流。',
    archetypes: ['shift', 'beam'], tags: ['位移', '斩击'],
    source: SKELETONS.shiftStrike({ el: 'wind', dist: 2.8, mode: 'dash', beamDmg: 10, burstDmg: 6, shieldAmt: 0 }),
  },
  {
    name: '雷云轰顶域', tier: 2, element: 'lightning', manaCost: 34, cooldown: 7, duration: 3.2,
    summary: '部署雷电场周期落雷并连锁周围目标',
    description: '在目标处凝聚低垂雷云领域，持续劈下电弧弹跳邻近敌人，收尾再震雷爆。',
    archetypes: ['field', 'burst'], tags: ['领域', '爆发'],
    source: SKELETONS.trackingField({ tag: 'ly', el: 'lightning', rad: 2.3, dps: 3, dur: 2.5, pull: 0, speed: 1.2, endBurst: 8 }),
  },
  {
    name: '感电爆破印', tier: 2, element: 'lightning', manaCost: 28, cooldown: 6, duration: 2.2,
    summary: '种下雷印后以光束贯通并吞噬引爆',
    description: '标记近身敌人为感电载体，瞬接穿透雷光并迅速引爆印记触发连锁电伤。',
    archetypes: ['mark', 'detonate', 'beam'], tags: ['引爆', '射线'],
    source: SKELETONS.markDetonate({ key: 'shock-m', label: '感电', el: 'lightning', dps: 3, dur: 3.2, consumeAt: 0.75, maxT: 2, openerDmg: 0, extraBeam: 8 }),
  },
  {
    name: '霜寒凝狱阵', tier: 2, element: 'ice', manaCost: 34, cooldown: 7, duration: 3.2,
    summary: '铺开寒冰领域持续减速并反复冰封',
    description: '寒潮迅速席卷目标周边，步入其中的敌人将不断受冻直至彻底僵直冰封。',
    archetypes: ['field', 'vortex'], tags: ['领域', '控制'],
    source: SKELETONS.trackingField({ tag: 'sh', el: 'ice', rad: 2.3, dps: 2, dur: 2.8, pull: 1.0, speed: 0.8, endBurst: 7 }),
  },
  {
    name: '玄冰晶盾术', tier: 2, element: 'ice', manaCost: 32, cooldown: 7.5, duration: 4,
    summary: '凝聚冰晶护盾受击时震出寒霜波',
    description: '冰屑环身结成坚固盾甲，展开与受击瞬间都会释放霜波冻结逼近的敌人。',
    archetypes: ['shield', 'burst'], tags: ['护盾', '控制'],
    source: SKELETONS.shieldCounter({ el: 'ice', amount: 20, dur: 3.8, burstDmg: 7, burstRad: 2.0, pushForce: 0.6 }),
  },
  {
    name: '毒藤哨兵桩', tier: 2, element: 'plant', manaCost: 32, cooldown: 8, duration: 4.5,
    summary: '立起毒藤图腾吸引仇恨并中继射出毒刺',
    description: '在落点生出可挡路的植物诱饵图腾，并由图腾锚点轮流向近敌发射剧毒飞弹。',
    archetypes: ['totem', 'projectile'], tags: ['图腾', '剧毒'],
    source: SKELETONS.totemRelay({ tag: 'dt', el: 'plant', dur: 4.5, rad: 0.45, mode: 'proj', shotDmg: 7, fieldDps: 0, fieldDur: 0 }),
  },
  {
    name: '荆棘缠魂锁', tier: 2, element: 'plant', manaCost: 28, cooldown: 6.5, duration: 2.5,
    summary: '对两名敌人施加毒藤印记并定时引爆',
    description: '同时以剧毒棘蔓缠绕目标持续定身掉血，片刻后催发枯荣爆裂收割。',
    archetypes: ['mark', 'detonate'], tags: ['剧毒', '控制'],
    source: SKELETONS.markDetonate({ key: 'vine-m', label: '缠魂', el: 'plant', dps: 3, dur: 3.4, consumeAt: 0.9, maxT: 2, openerDmg: 6 }),
  },
  {
    name: '星渊引力井', tier: 2, element: 'space', manaCost: 34, cooldown: 7.5, duration: 3.2,
    summary: '张开微型黑洞牵引敌军并周期撕扯',
    description: '折叠目标点空间生成引力涡流，将周围敌军持续拽往奇点中心压制阵型。',
    archetypes: ['field', 'vortex'], tags: ['聚怪', '领域'],
    source: SKELETONS.trackingField({ tag: 'xy', el: 'space', rad: 2.6, dps: 2, dur: 2.6, pull: 2.2, speed: 0, endBurst: 8 }),
  },
  {
    name: '折光棱镜壁', tier: 2, element: 'space', manaCost: 32, cooldown: 7.5, duration: 3.8,
    summary: '展开圣光折光盾并反弹震退近身威胁',
    description: '以棱镜折射圣光构筑防护壁垒，受击时折射圣光冲击波震退四周敌军。',
    archetypes: ['shield', 'burst'], tags: ['圣光', '护盾'],
    source: SKELETONS.shieldCounter({ el: 'space', amount: 18, dur: 3.5, burstDmg: 7, burstRad: 2.0, pushForce: -0.6 }),
  },
  {
    name: '夜幕噬印爆', tier: 2, element: 'shadow', manaCost: 30, cooldown: 6.5, duration: 2.5,
    summary: '施加暗影易伤印记片刻后吞噬引爆',
    description: '在敌影上烙下蚀魂印记维持易伤，随后引爆残留暗影收割脆弱目标。',
    archetypes: ['mark', 'detonate'], tags: ['控制', '引爆'],
    source: SKELETONS.markDetonate({ key: 'shd-m', label: '噬印', el: 'shadow', dps: 3, dur: 3.5, consumeAt: 0.85, maxT: 2, openerDmg: 7 }),
  },

  // ================= T3 (16 个，进阶双系与阵地剑阵) =================
  {
    name: '赤阳绕身剑', tier: 3, element: 'fire', manaCost: 38, cooldown: 8, duration: 4.5,
    summary: '四柄炽焰飞剑环绕护身并依次索敌突刺',
    description: '唤出四柄火气凝成的长剑绕身护法，短暂旋转后轮流疾刺最近敌军并聚火爆燃。',
    archetypes: ['orbit', 'projectile'], tags: ['剑阵', '斩击'],
    source: SKELETONS.orbitBlades({ tag: 'cy', el: 'fire', count: 4, ringR: 1.9, dmg: 7, spd: 11, pullBurst: 7 }),
  },
  {
    name: '火灵烽火台', tier: 3, element: 'fire', manaCost: 40, cooldown: 9, duration: 5.5,
    summary: '筑起火灵图腾铺开火域并连发爆裂火弹',
    description: '立下炽焰烽火台吸引敌军围攻，同时铺开地面火圈并持续朝目标射出火星。',
    archetypes: ['totem', 'field'], tags: ['图腾', '领域'],
    source: SKELETONS.totemRelay({ tag: 'fh', el: 'fire', dur: 5.5, rad: 0.5, mode: 'proj', shotDmg: 7, fieldDps: 2, fieldDur: 3 }),
  },
  {
    name: '青霄剑轮阵', tier: 3, element: 'wind', manaCost: 38, cooldown: 8, duration: 4.5,
    summary: '四道风刃剑气绕身疾转并穿透追击敌军',
    description: '御风结成四剑轮阵守护身侧，感应到敌人即分批破空贯通撕裂阵型。',
    archetypes: ['orbit', 'projectile'], tags: ['剑阵', '斩击'],
    source: SKELETONS.orbitBlades({ tag: 'qx', el: 'wind', count: 4, ringR: 2.0, dmg: 7, spd: 11.5, pullBurst: 0 }),
  },
  {
    name: '怒涛排山掌', tier: 3, element: 'wind', manaCost: 36, cooldown: 7.5, duration: 3.2,
    summary: '卷起狂风领域聚拢敌群后猛力震飞击退',
    description: '先以气旋强力牵引聚怪并挂上风蚀，稍候补上一记沛然掌风击退近身群敌。',
    archetypes: ['vortex', 'push'], tags: ['聚怪', '控制'],
    source: SKELETONS.vortexCombo({ tag: 'nt', el: 'wind', rad: 2.6, dps: 2, dur: 2.5, pull: 2.2, pushF: 2.0, followDmg: 0, key: 'wind-p', label: '裂风' }),
  },
  {
    name: '岚霆风暴眼', tier: 3, element: 'wind', fusionElements: ['wind', 'lightning'], manaCost: 42, cooldown: 8.5, duration: 3.6,
    summary: '追随敌群移动的雷风漩涡拉扯并跳雷',
    description: '融合狂岚与狂雷铸成移动风暴眼，牢牢咬住敌群持续牵引并释放连锁雷击。',
    archetypes: ['field', 'vortex'], tags: ['双系融合', '聚怪'],
    source: SKELETONS.trackingField({ tag: 'lt', el: 'wind', el2: 'lightning', rad: 2.6, dps: 3, dur: 3.0, pull: 1.8, speed: 2.0, endBurst: 9 }),
  },
  {
    name: '天雷飞剑匣', tier: 3, element: 'lightning', manaCost: 38, cooldown: 8, duration: 4.5,
    summary: '三柄雷弧飞剑护体旋转并高频突刺连锁',
    description: '开启剑匣唤出三道跳跃雷剑，逐一锁定敌军疾刺并在命中处引爆电光。',
    archetypes: ['orbit', 'projectile'], tags: ['剑阵', '爆发'],
    source: SKELETONS.orbitBlades({ tag: 'tl', el: 'lightning', count: 3, ringR: 1.8, dmg: 8, spd: 12, pullBurst: 8 }),
  },
  {
    name: '导雷镇岳桩', tier: 3, element: 'lightning', manaCost: 40, cooldown: 9, duration: 5.5,
    summary: '立下导雷图腾由桩身周期发射连锁雷束',
    description: '将镇岳雷桩插入目标点压制敌军，每隔片刻便向近旁敌人射出一道贯穿雷光。',
    archetypes: ['totem', 'beam'], tags: ['图腾', '射线'],
    source: SKELETONS.totemRelay({ tag: 'dl', el: 'lightning', dur: 5.5, rad: 0.45, mode: 'beam', shotDmg: 9, fieldDps: 0, fieldDur: 0 }),
  },
  {
    name: '紫霄破甲印', tier: 3, element: 'lightning', fusionElements: ['lightning', 'shadow'], manaCost: 38, cooldown: 7.5, duration: 2.8,
    summary: '先挂暗影易伤再贯通雷束并吞噬爆破',
    description: '双系协同处决技：先以暗影蚀甲标记敌人，接穿透紫雷后立即引爆全部残印。',
    archetypes: ['mark', 'detonate', 'beam'], tags: ['双系融合', '引爆'],
    source: SKELETONS.markDetonate({ key: 'zx-m', label: '紫霄', el: 'shadow', el2: 'lightning', dps: 3, dur: 3.5, consumeAt: 0.85, maxT: 2, openerDmg: 0, extraBeam: 10 }),
  },
  {
    name: '寒渊冰漩', tier: 3, element: 'ice', manaCost: 40, cooldown: 8.5, duration: 3.5,
    summary: '强力牵引寒冰漩涡将敌群拖入中心冻结',
    description: '唤起刺骨冰漩持续聚拢周围敌军，多重冻伤接连触发大面积冻结与爆碎。',
    archetypes: ['field', 'vortex'], tags: ['聚怪', '控制'],
    source: SKELETONS.vortexCombo({ tag: 'hy', el: 'ice', rad: 2.6, dps: 2, dur: 2.8, pull: 2.0, pushF: 0, followDmg: 10, key: 'ice-v', label: '霜缚' }),
  },
  {
    name: '冰晶守护塔', tier: 3, element: 'ice', manaCost: 40, cooldown: 9, duration: 5.5,
    summary: '立起冰晶图腾持续喷发霜爆压制近敌',
    description: '凝结晶莹冰塔吸引怪物集火，每隔半秒由塔身震出寒波连续减速并冰封敌群。',
    archetypes: ['totem', 'burst'], tags: ['图腾', '控制'],
    source: SKELETONS.totemRelay({ tag: 'bj', el: 'ice', dur: 5.5, rad: 0.5, mode: 'burst', shotDmg: 8, fieldDps: 0, fieldDur: 0 }),
  },
  {
    name: '星霜碎界爆', tier: 3, element: 'ice', fusionElements: ['ice', 'space'], manaCost: 40, cooldown: 8, duration: 3,
    summary: '冰霜与空间聚怪引爆叠加霜印连爆',
    description: '双系控场爆发：先将敌人牵引至冰核并烙下霜痕，片刻后彻底碎裂冰封收割。',
    archetypes: ['mark', 'detonate', 'burst'], tags: ['双系融合', '引爆'],
    source: SKELETONS.markDetonate({ key: 'xs-m', label: '星霜', el: 'ice', el2: 'space', dps: 3, dur: 3.6, consumeAt: 0.9, maxT: 2, openerDmg: 8 }),
  },
  {
    name: '百草机甲桩', tier: 3, element: 'plant', manaCost: 42, cooldown: 9.5, duration: 5.5,
    summary: '立起厚实毒藤图腾并展开定身毒雾域',
    description: '召出坚韧草木守卫桩阻挡路线，脚下同步扩散剧毒孢子领域不断缠绕敌军。',
    archetypes: ['totem', 'field'], tags: ['图腾', '剧毒'],
    source: SKELETONS.totemRelay({ tag: 'bc', el: 'plant', dur: 5.5, rad: 0.6, mode: 'burst', shotDmg: 7, fieldDps: 2, fieldDur: 3 }),
  },
  {
    name: '万毒催芽爆', tier: 3, element: 'plant', manaCost: 36, cooldown: 7.5, duration: 3,
    summary: '给多名目标种下剧毒孢芽后同步引爆',
    description: '瞬间在周围至多三只敌人体内埋入剧毒草芽，稍候同时催芽破体炸开剧毒。',
    archetypes: ['mark', 'detonate'], tags: ['剧毒', '引爆'],
    source: SKELETONS.markDetonate({ key: 'wd-m', label: '毒芽', el: 'plant', dps: 3, dur: 3.5, consumeAt: 0.85, maxT: 3, openerDmg: 6 }),
  },
  {
    name: '星辰护体阵', tier: 3, element: 'space', manaCost: 40, cooldown: 8, duration: 4.5,
    summary: '四颗圣光星子环绕护体并轮番追击目标',
    description: '于身周点亮四道圣光星轨，自动追踪逼近之敌破空撞击并聚拢爆点星屑。',
    archetypes: ['orbit', 'projectile'], tags: ['圣光', '剑阵'],
    source: SKELETONS.orbitBlades({ tag: 'xc', el: 'space', count: 4, ringR: 2.0, dmg: 7, spd: 11, pullBurst: 7 }),
  },
  {
    name: '暗潮噬魂涡', tier: 3, element: 'shadow', manaCost: 42, cooldown: 8.5, duration: 3.6,
    summary: '张开暗影漩涡聚怪易伤并引爆暗潮',
    description: '漆黑潮汐向中心坍缩拉扯敌群，附加蚀魂易伤后激起猛烈暗影冲击清场。',
    archetypes: ['field', 'vortex'], tags: ['聚怪', '控制'],
    source: SKELETONS.vortexCombo({ tag: 'ac', el: 'shadow', rad: 2.6, dps: 2, dur: 2.8, pull: 2.2, pushF: 0, followDmg: 10, key: 'ac-m', label: '暗潮' }),
  },
  {
    name: '幽冥反伤衣', tier: 3, element: 'shadow', manaCost: 38, cooldown: 8.5, duration: 4.5,
    summary: '披覆高额暗影护盾受击释放易伤震爆',
    description: '以凝实暗影编织护甲阻挡伤害，每次受击即向四周迸射破甲影浪反制敌军。',
    archetypes: ['shield', 'burst'], tags: ['护盾', '控制'],
    source: SKELETONS.shieldCounter({ el: 'shadow', amount: 24, dur: 4.2, burstDmg: 9, burstRad: 2.3, pushForce: 1.0 }),
  },

  // ================= T4 (15 个，宗师级多段联动) =================
  {
    name: '流星陨火雨', tier: 4, element: 'fire', manaCost: 48, cooldown: 9.5, duration: 3.8,
    summary: '高空连坠三颗炽焰陨石并接贯通火光',
    description: '撕开天幕降下三枚燃烧陨石依次重砸地面，首颗着陆同时激射火光贯穿残敌。',
    archetypes: ['projectile', 'burst', 'beam'], tags: ['爆发', '弹道'],
    source: SKELETONS.meteorRain({ tag: 'lyh', el: 'fire', count: 3, baseDmg: 7, grav: 9, rad: 1.9, bDmg: 8, beamFin: 8 }),
  },
  {
    name: '业火噬魂阵', tier: 4, element: 'fire', fusionElements: ['fire', 'shadow'], manaCost: 46, cooldown: 9, duration: 3.2,
    summary: '烙印暗影易伤后接烈焰爆裂并吞噬收割',
    description: '先以暗影削弱最多三名敌人防线，再轰出业火热浪，最后引爆残余暗印。',
    archetypes: ['mark', 'detonate', 'burst'], tags: ['双系融合', '引爆'],
    source: SKELETONS.markDetonate({ key: 'yh-m', label: '噬魂', el: 'shadow', el2: 'fire', dps: 3, dur: 3.8, consumeAt: 0.9, maxT: 3, openerDmg: 9 }),
  },
  {
    name: '万刃归宗阵', tier: 4, element: 'wind', manaCost: 46, cooldown: 9, duration: 4.8,
    summary: '五柄狂岚飞剑环绕疾旋后轮番穿透刺杀',
    description: '剑意凝聚成五柄青锋悬护四周，刹那间依次破空疾射贯穿所有视线内敌军。',
    archetypes: ['orbit', 'projectile'], tags: ['剑阵', '斩击'],
    source: SKELETONS.orbitBlades({ tag: 'wr', el: 'wind', count: 5, ringR: 2.1, dmg: 7, spd: 12, pullBurst: 8 }),
  },
  {
    name: '焚天飓风眼', tier: 4, element: 'wind', fusionElements: ['wind', 'fire'], manaCost: 50, cooldown: 10, duration: 4.0,
    summary: '炽焰飓风追逐敌群拉扯并轰然收尾爆燃',
    description: '风火相生化作奔腾火飓，不断卷拢四散敌军并在消散瞬间炸出烈焰冲击。',
    archetypes: ['field', 'vortex', 'burst'], tags: ['双系融合', '聚怪'],
    source: SKELETONS.trackingField({ tag: 'ft', el: 'wind', el2: 'fire', rad: 2.8, dps: 3, dur: 3.2, pull: 2.0, speed: 2.1, endBurst: 11 }),
  },
  {
    name: '五雷轰顶阵', tier: 4, element: 'lightning', manaCost: 46, cooldown: 9, duration: 2.2,
    summary: '三道交叉狂雷光束连环劈落引发跳电',
    description: '连续打出三道略带夹角的粗壮雷柱，以极快频率撕开整片敌阵并跳跃清场。',
    archetypes: ['beam', 'burst'], tags: ['爆发', '射线'],
    source: SKELETONS.crossBeam({ el: 'lightning', len: 10.5, w: 0.44, dmg: 9, push: 0.4, count: 3, delay: 0.22, impRad: 1.8, impDmg: 8 }),
  },
  {
    name: '穹顶磁暴圈', tier: 4, element: 'lightning', fusionElements: ['lightning', 'space'], manaCost: 50, cooldown: 10, duration: 3.8,
    summary: '展开空间引力圈聚怪并连续雷霆收尾',
    description: '借空间奇点把四方怪物强行吸到中心，随后落下高压磁暴领域与电弧爆裂。',
    archetypes: ['field', 'vortex', 'burst'], tags: ['双系融合', '聚怪'],
    source: SKELETONS.trackingField({ tag: 'qd', el: 'space', el2: 'lightning', rad: 2.8, dps: 3, dur: 3.0, pull: 2.4, speed: 0.6, endBurst: 11 }),
  },
  {
    name: '九霄玄冰坠', tier: 4, element: 'ice', manaCost: 48, cooldown: 9.5, duration: 3.8,
    summary: '从高空连落三根巨型冰锥落地大面积冰封',
    description: '九霄凝霜化作三道重冰凌垂直坠落，连续撞击引爆凛冽霜浪彻底冰封敌群。',
    archetypes: ['projectile', 'burst'], tags: ['控制', '爆发'],
    source: SKELETONS.meteorRain({ tag: 'jx', el: 'ice', count: 3, baseDmg: 7, grav: 9, rad: 2.0, bDmg: 8 }),
  },
  {
    name: '永夜霜封域', tier: 4, element: 'ice', fusionElements: ['ice', 'shadow'], manaCost: 48, cooldown: 9.5, duration: 3.8,
    summary: '寒冰领域持续冰封并挂暗影易伤引爆',
    description: '展开极寒与暗影交融的绝域，一边冻缓拉扯敌军一边压低其防线收尾碎冰。',
    archetypes: ['field', 'vortex'], tags: ['双系融合', '控制'],
    source: SKELETONS.vortexCombo({ tag: 'yyf', el: 'ice', el2: 'shadow', rad: 2.8, dps: 3, dur: 3.0, pull: 1.4, pushF: 0, followDmg: 11, key: 'yy-m', label: '永夜' }),
  },
  {
    name: '雷藤神木哨', tier: 4, element: 'plant', fusionElements: ['plant', 'lightning'], manaCost: 48, cooldown: 10, duration: 6,
    summary: '召出巨型植物图腾并持续射出连锁雷光',
    description: '在落点生出缠绕电弧的古木图腾阻挡敌军，同时脚下铺开毒雾并连发雷柱。',
    archetypes: ['totem', 'beam', 'field'], tags: ['双系融合', '图腾'],
    source: SKELETONS.totemRelay({ tag: 'sm', el: 'plant', el2: 'lightning', dur: 6, rad: 0.65, mode: 'beam', shotDmg: 9, fieldDps: 2, fieldDur: 3 }),
  },
  {
    name: '古树缠心狱', tier: 4, element: 'plant', manaCost: 46, cooldown: 9, duration: 3.8,
    summary: '强力藤蔓漩涡聚拢定身再炸开毒孢',
    description: '古树盘根将范围内敌人层层拽回并剧毒侵蚀，末段炸开剧毒孢浪完成收割。',
    archetypes: ['field', 'vortex', 'burst'], tags: ['剧毒', '聚怪'],
    source: SKELETONS.vortexCombo({ tag: 'gs', el: 'plant', rad: 2.8, dps: 3, dur: 3.0, pull: 2.0, pushF: 0, followDmg: 11, key: 'gs-m', label: '缠心' }),
  },
  {
    name: '星穹三折斩', tier: 4, element: 'space', manaCost: 42, cooldown: 8.5, duration: 2.2,
    summary: '携护盾闪现突进并斩出圣光射线与爆裂',
    description: '折叠星穹化作流光位移切入，护盾护体同时向前贯穿圣光并在目标处震爆。',
    archetypes: ['shift', 'beam', 'shield'], tags: ['圣光', '位移'],
    source: SKELETONS.shiftStrike({ el: 'space', dist: 3.8, mode: 'dash', beamDmg: 11, burstDmg: 9, shieldAmt: 16 }),
  },
  {
    name: '天穹回流阵', tier: 4, element: 'space', fusionElements: ['space', 'wind'], manaCost: 48, cooldown: 9.5, duration: 3.8,
    summary: '黑洞引力持续聚拢后反手震飞四周敌群',
    description: '借星穹与狂风形成双向气场，先将敌人紧紧拉到阵眼随后一掌猛推打断全员。',
    archetypes: ['field', 'vortex', 'push'], tags: ['双系融合', '聚怪'],
    source: SKELETONS.vortexCombo({ tag: 'tq', el: 'space', el2: 'wind', rad: 3.0, dps: 2, dur: 3.0, pull: 2.6, pushF: 2.4, followDmg: 0, key: 'tq-m', label: '失重' }),
  },
  {
    name: '幽冥飞刃阵', tier: 4, element: 'shadow', manaCost: 46, cooldown: 9, duration: 4.8,
    summary: '五道暗影飞刃护身飞旋并自动索敌穿刺',
    description: '唤出五柄无声影刃贴身盘旋，片刻后各自疾扑附近敌军撕开暗影易伤破口。',
    archetypes: ['orbit', 'projectile'], tags: ['剑阵', '斩击'],
    source: SKELETONS.orbitBlades({ tag: 'ym', el: 'shadow', count: 5, ringR: 2.0, dmg: 7, spd: 12, pullBurst: 8 }),
  },
  {
    name: '影武者分身', tier: 4, element: 'shadow', manaCost: 48, cooldown: 10, duration: 6,
    summary: '召唤暗影诱饵分身并交替射出蚀甲暗束',
    description: '凝聚分身替自己承伤吸引仇恨，同时从分身处持续发射穿透暗影射线牵制敌群。',
    archetypes: ['totem', 'beam', 'field'], tags: ['图腾', '射线'],
    source: SKELETONS.totemRelay({ tag: 'yw', el: 'shadow', dur: 6, rad: 0.55, mode: 'beam', shotDmg: 9, fieldDps: 2, fieldDur: 3 }),
  },
  {
    name: '琉璃圣盾诀', tier: 4, element: 'space', fusionElements: ['space', 'ice'], manaCost: 44, cooldown: 9, duration: 4.5,
    summary: '凝起高额圣光冰盾受击反震冻结贴脸敌',
    description: '圣光与玄冰铸就晶莹护盾，展开与每次受击都向外释放拉拢并冻伤敌人的光波。',
    archetypes: ['shield', 'burst'], tags: ['圣光', '护盾'],
    source: SKELETONS.shieldCounter({ el: 'space', el2: 'ice', amount: 26, dur: 4.5, burstDmg: 9, burstRad: 2.4, pushForce: -0.8 }),
  },

  // ================= T5 (15 个，深渊宗师终极构筑) =================
  {
    name: '天火雷劫柱', tier: 5, element: 'fire', fusionElements: ['fire', 'lightning'], manaCost: 56, cooldown: 11, duration: 4.0,
    summary: '宗师天劫：三枚陨火坠地并劈下贯穿雷柱',
    description: '引动天火雷劫连降三颗赤炎陨星，撞击地面瞬间补上一记炽烈雷霆射线清场。',
    archetypes: ['projectile', 'burst', 'beam'], tags: ['双系融合', '爆发'],
    source: SKELETONS.meteorRain({ tag: 'th', el: 'fire', el2: 'lightning', count: 3, baseDmg: 8, grav: 10, rad: 2.1, bDmg: 9, beamFin: 10 }),
  },
  {
    name: '太虚剑罡阵', tier: 5, element: 'wind', fusionElements: ['wind', 'space'], manaCost: 54, cooldown: 10.5, duration: 5.0,
    summary: '宗师剑阵：五柄太虚飞剑配合空间聚怪',
    description: '以空间引力将敌群锁入剑心，五柄太虚罡剑周而复始疾刺贯通所有来犯之敌。',
    archetypes: ['orbit', 'vortex', 'projectile'], tags: ['剑阵', '双系融合'],
    source: SKELETONS.orbitBlades({ tag: 'tx', el: 'wind', el2: 'space', count: 5, ringR: 2.2, dmg: 8, spd: 12, pullBurst: 10 }),
  },
  {
    name: '凛雷寂灭涡', tier: 5, element: 'lightning', fusionElements: ['lightning', 'ice'], manaCost: 58, cooldown: 11, duration: 4.2,
    summary: '冰雷双域追击聚怪并持续冻结连锁电击',
    description: '雷霆与极寒合为一炉化作寂灭漩涡，边拖曳敌军冰封边以落雷连环毁灭阵线。',
    archetypes: ['field', 'vortex', 'burst'], tags: ['双系融合', '聚怪'],
    source: SKELETONS.trackingField({ tag: 'll', el: 'ice', el2: 'lightning', rad: 3.0, dps: 3, dur: 3.4, pull: 2.2, speed: 1.8, endBurst: 12 }),
  },
  {
    name: '广寒星陨落', tier: 5, element: 'ice', fusionElements: ['ice', 'space'], manaCost: 56, cooldown: 11, duration: 4.0,
    summary: '坠下三枚寒星巨陨冰封并接空间光柱',
    description: '召请广寒星辰坠落战场，重击爆裂大面积冻结后补发一道圣光折跃射线贯穿。',
    archetypes: ['projectile', 'burst', 'beam'], tags: ['双系融合', '控制'],
    source: SKELETONS.meteorRain({ tag: 'gh', el: 'ice', el2: 'space', count: 3, baseDmg: 8, grav: 10, rad: 2.1, bDmg: 9, beamFin: 9 }),
  },
  {
    name: '焚林毒心柱', tier: 5, element: 'plant', fusionElements: ['plant', 'fire'], manaCost: 56, cooldown: 11.5, duration: 6.5,
    summary: '立起巨木图腾点燃烈焰毒雾阵持续爆燃',
    description: '以古木毒心为桩，脚下燃烧剧毒孢焰领域，桩身不断震出爆燃冲击净化四周。',
    archetypes: ['totem', 'field', 'burst'], tags: ['剧毒', '图腾'],
    source: SKELETONS.totemRelay({ tag: 'flz', el: 'plant', el2: 'fire', dur: 6.5, rad: 0.7, mode: 'burst', shotDmg: 10, fieldDps: 3, fieldDur: 3.2 }),
  },
  {
    name: '黑洞吞星域', tier: 5, element: 'space', fusionElements: ['space', 'shadow'], manaCost: 58, cooldown: 11.5, duration: 4.2,
    summary: '展开超大暗影黑洞强力聚怪并易伤收尾',
    description: '吞噬光芒的深渊奇点疯狂拖拽附近所有敌军，附加蚀魂易伤后于核心轰然坍缩。',
    archetypes: ['field', 'vortex', 'burst'], tags: ['双系融合', '聚怪'],
    source: SKELETONS.vortexCombo({ tag: 'hd', el: 'space', el2: 'shadow', rad: 3.2, dps: 3, dur: 3.2, pull: 2.8, pushF: 0, followDmg: 13, key: 'hd-m', label: '吞星' }),
  },
  {
    name: '九幽雷罚印', tier: 5, element: 'shadow', fusionElements: ['shadow', 'lightning'], manaCost: 54, cooldown: 10.5, duration: 3.5,
    summary: '批量挂暗影易伤贯穿紫雷后全员引爆',
    description: '最多锁住三名强敌刻下九幽雷罚，雷柱轰击破甲后再同时吞噬印记掀起绝杀。',
    archetypes: ['mark', 'detonate', 'beam'], tags: ['双系融合', '引爆'],
    source: SKELETONS.markDetonate({ key: 'jy-m', label: '雷罚', el: 'shadow', el2: 'lightning', dps: 4, dur: 3.6, consumeAt: 0.9, maxT: 3, openerDmg: 0, extraBeam: 11 }),
  },
  {
    name: '赤霄凤舞轮', tier: 5, element: 'fire', fusionElements: ['fire', 'wind'], manaCost: 54, cooldown: 10.5, duration: 5.0,
    summary: '五枚炽羽飞轮环绕护法并疾射引爆聚怪',
    description: '凝聚风火双势化作五柄凤羽利轮绕身疾旋，遇敌即化作流光贯穿并聚拢烈焰。',
    archetypes: ['orbit', 'projectile'], tags: ['剑阵', '双系融合'],
    source: SKELETONS.orbitBlades({ tag: 'cx', el: 'fire', el2: 'wind', count: 5, ringR: 2.2, dmg: 8, spd: 12, pullBurst: 9 }),
  },
  {
    name: '无影残风斩', tier: 5, element: 'wind', fusionElements: ['wind', 'shadow'], manaCost: 50, cooldown: 10, duration: 2.4,
    summary: '开盾瞬步切入斩出高伤暗影狂岚双连',
    description: '身披护盾化作残风瞬息抵近，同时挥出蚀甲暗影光束并于落点掀起无形风暴。',
    archetypes: ['shift', 'beam', 'shield'], tags: ['斩击', '位移'],
    source: SKELETONS.shiftStrike({ el: 'shadow', el2: 'wind', dist: 4.2, mode: 'dash', beamDmg: 13, burstDmg: 11, shieldAmt: 20 }),
  },
  {
    name: '雷神护体甲', tier: 5, element: 'lightning', manaCost: 52, cooldown: 10.5, duration: 5.0,
    summary: '宗师高额雷盾展开与受击连环反震连锁',
    description: '厚重雷霆甲胄笼罩全身，展开时以强力电浪震飞群敌，受击立刻炸开跳电反击。',
    archetypes: ['shield', 'burst'], tags: ['护盾', '爆发'],
    source: SKELETONS.shieldCounter({ el: 'lightning', amount: 28, dur: 4.8, burstDmg: 11, burstRad: 2.6, pushForce: 1.2 }),
  },
  {
    name: '霜火逆乱诀', tier: 5, element: 'ice', fusionElements: ['ice', 'fire'], manaCost: 54, cooldown: 10.5, duration: 3.5,
    summary: '先挂极寒霜印再以烈焰热浪吞噬炸裂',
    description: '冰火两极剧烈冲突：冻结锁定最多三只敌人后瞬间以爆炎吞噬余霜造成巨额裂伤。',
    archetypes: ['mark', 'detonate', 'burst'], tags: ['双系融合', '引爆'],
    source: SKELETONS.markDetonate({ key: 'shn-m', label: '逆乱', el: 'ice', el2: 'fire', dps: 4, dur: 3.6, consumeAt: 0.9, maxT: 3, openerDmg: 10 }),
  },
  {
    name: '百鬼毒瘴泽', tier: 5, element: 'plant', fusionElements: ['plant', 'shadow'], manaCost: 56, cooldown: 11.5, duration: 4.2,
    summary: '大片剧毒暗影沼泽聚怪易伤并爆破收尾',
    description: '污染大地铺开无边剧毒瘴泽，死死拉扯定身敌军并附加蚀甲易伤直至毒爆。',
    archetypes: ['field', 'vortex', 'burst'], tags: ['剧毒', '双系融合'],
    source: SKELETONS.trackingField({ tag: 'bg', el: 'plant', el2: 'shadow', rad: 3.1, dps: 3, dur: 3.4, pull: 1.8, speed: 1.5, endBurst: 12 }),
  },
  {
    name: '耀世圣光裁', tier: 5, element: 'space', manaCost: 56, cooldown: 11, duration: 6.5,
    summary: '立起星门灯塔协同发射圣光射线并布场',
    description: '在战场矗立耀眼圣光星门吸引仇恨，门体周围铺开星域并连续射出圣光裁决束。',
    archetypes: ['totem', 'beam', 'field'], tags: ['圣光', '图腾'],
    source: SKELETONS.totemRelay({ tag: 'ys', el: 'space', dur: 6.5, rad: 0.6, mode: 'beam', shotDmg: 10, fieldDps: 2, fieldDur: 3.2 }),
  },
  {
    name: '群鸦夜袭阵', tier: 5, element: 'shadow', manaCost: 54, cooldown: 10.5, duration: 5.0,
    summary: '五道暗影鸦灵环绕自身分头追猎敌群',
    description: '黑羽翻涌化作五只暗影渡鸦环绕待命，片刻后各自疾扑不同目标撕裂敌阵。',
    archetypes: ['orbit', 'projectile'], tags: ['剑阵', '控制'],
    source: SKELETONS.orbitBlades({ tag: 'qy', el: 'shadow', count: 5, ringR: 2.1, dmg: 8, spd: 12, pullBurst: 9 }),
  },
  {
    name: '星火巡天跃', tier: 5, element: 'space', fusionElements: ['space', 'fire'], manaCost: 52, cooldown: 10, duration: 3.2,
    summary: '携圣光护盾星界突跃双段射爆收割残敌',
    description: '裹挟圣光护盾化作流星瞬步穿阵，跃迁同时释出折光长枪并引爆目标脚下烈焰。',
    archetypes: ['shift', 'beam', 'shield'], tags: ['圣光', '位移'],
    source: SKELETONS.shiftStrike({ el: 'space', el2: 'fire', dist: 4.5, mode: 'dash', beamDmg: 13, burstDmg: 11, shieldAmt: 22 }),
  },
];

mkdirSync(dirname(OUT_PATH), { recursive: true });
writeFileSync(OUT_PATH, JSON.stringify({ generatedAt: Math.floor(Date.now() / 1000), candidates: CURATED }, null, 2), 'utf8');
console.log(`Generated ${CURATED.length} curated spells -> ${OUT_PATH}`);
