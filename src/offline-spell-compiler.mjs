import { assertContentAllowed } from './content-guard.mjs';
import { ELEMENTS } from './economy.mjs';

/** 纯前端 0 Token 确定性自由造法编译器。 */
export const OFFLINE_RUNE_SLOTS = Object.freeze({
  carriers: Object.freeze([{id:'projectile',label:'剑气弹道',hint:'高速飞弹直击前方'},{id:'beam',label:'穿透射线',hint:'瞬发贯穿光束'},{id:'orbit',label:'环绕剑阵',hint:'飞刃绕身旋飞'},{id:'meteor',label:'范围陨爆',hint:'蓄鸣范围炸裂'},{id:'vortex',label:'龙卷牵引',hint:'持续旋涡拉扯'},{id:'totem',label:'图腾诱饵',hint:'图腾吸仇协攻'},{id:'shield',label:'护盾反击',hint:'护盾震击近敌'},{id:'dash',label:'位移突袭',hint:'疾闪范围斩击'}]),
  elements: Object.freeze([{id:'fire',label:'炽焰',color:'#e85d22',noun:'焰'},{id:'ice',label:'玄冰',color:'#2b7de9',noun:'冰'},{id:'lightning',label:'狂雷',color:'#c48f00',noun:'雷'},{id:'wind',label:'狂岚',color:'#1b9aaa',noun:'岚'},{id:'plant',label:'藤木',color:'#2f855a',noun:'藤'},{id:'space',label:'星界',color:'#6b21a8',noun:'星'},{id:'shadow',label:'暗影',color:'#3b3248',noun:'影'}]),
  triggers: Object.freeze([{id:'burst',label:'命中引爆',hint:'命中二次爆裂'},{id:'homing',label:'追踪制导',hint:'弹体自动锁敌'},{id:'dot',label:'持续蚀伤',hint:'持续侵蚀印记'},{id:'pull',label:'聚怪牵引',hint:'向中心拉扯打断'},{id:'shield',label:'护盾回复',hint:'施法同步加盾'},{id:'pierce',label:'贯穿击退',hint:'穿透附带击退'}]),
  pacings: Object.freeze([{id:'fast',label:'快节奏低耗',manaScale:.8,cd:4,dmgScale:.85},{id:'balanced',label:'均衡稳健',manaScale:1,cd:6,dmgScale:1},{id:'heavy',label:'高伤高冷',manaScale:1.25,cd:9,dmgScale:1.22}]),
});

const ELEMENT_LEXICON=[['fire',['火','焰','炽','炎','熔','爆炎','烈火','火星','火球','燃烧','灼烧','炙','融','陨火'],0],['ice',['冰','霜','寒','冻','雪','玄冰','冰霜','冻结','冰锥','冰晶','减速','冷'],0],['lightning',['雷','电','霆','弧','闪电','狂雷','落雷','雷暴','电光','连锁','雷击','霹雳'],0],['wind',['风','岚','飓','漩','狂岚','风刃','龙卷','飓风','气流','疾风','吹散'],0],['plant',['木','藤','荆','棘','草','孢','毒','剧毒','藤蔓','荆棘','植物','森林','缠绕','中毒','自然','花','叶','藤木'],0],['space',['空','星','虚空','黑洞','折跃','引力','星界','宇宙','裂隙','传送','瞬移','空间','重力','坍缩'],0],['shadow',['暗','影','夜','鬼','魂','蚀','暗影','幽影','虚弱','易伤','诅咒','死','深渊','光','圣光','曜'],0]];
const CARRIER_LEXICON=[['orbit',['剑阵','环绕','绕身','飞剑','旋转','护体剑','周身','刀阵','环飞','绕圈','光环']],['vortex',['龙卷','旋涡','漩涡','黑洞','风暴','领域','法阵','陷阱','持续区域','火海','雷云','毒雾','冰原','引力井']],['totem',['图腾','诱饵','炮台','哨戒','召唤','木桩','分身','傀儡','晶塔','信标','魔偶']],['beam',['射线','光束','激光','贯穿线','雷枪','光柱','直线斩','穿云','射线斩','束']],['meteor',['陨爆','陨石','天降','轰炸','落雷阵','范围炸','爆破','炸裂','震荡','塌陷','范围爆发','坠落','榴弹','爆弹']],['dash',['位移','闪现','突袭','突进','瞬移','冲锋','踏步','闪避','穿刺突','闪斩','跃击']],['shield',['护盾','护罩','反击','反弹','壁垒','金钟','庇护','防反','装甲','震退盾','护体']],['buff',['闪避留痕','移速','迅捷','减伤','坚毅','反伤','荆棘','剑意','霸体','全弹','留痕','弹壁反弹','回溯','镜像','残影','吸伤','万象','共鸣','斥力','浮空','丰饶','双倍掉落','掉落','回魔','回蓝','吸血','再生','回血','减cd','减冷却','子弹时间','时停','隐身','双重施法','分裂','弹壁','血祭','名刀','杀人书','叠层','成长','增伤','扩域','狂暴','增益','buff']],['hex',['魅惑','内斗','尸爆','亡语','传染','瘟疫','灵魂链接','斩杀','处决','虚弱','眩晕']],['projectile',['剑气','飞弹','弹道','箭','火球','冰锥','风刃','镖','飞刃','弹','射出','发射','投掷','连射']]];
const TRIGGER_WORDS={homing:['追踪','制导','自动拐','索敌','锁敌','自动追','跟敌'],burst:['引爆','爆炸','爆裂','炸开','二段爆','原地爆','余爆','轰爆','爆发'],dot:['燃烧','灼烧','中毒','剧毒','持续伤','流血','侵蚀','印记','腐蚀','dot'],pull:['聚怪','牵引','拉扯','吸附','吸怪','卷入','拖入','聚集','拉近','吸住'],shield:['护盾','回复护盾','加盾','套盾','护罩','保命','回盾','防护','盾'],pierce:['贯穿','穿透','击退','震退','弹开','吹飞','贯通','穿敌'],freeze:['冻结','冰冻','减速','定身','缠绕','控制','禁锢','眩晕','易伤']};
const COUNT_WORDS=[[5,['五道','五发','5道','5发','五枚','五颗','弹幕','齐射','散射','满屏']],[3,['三道','三发','三连','3道','3发','3连','三枚','三颗','三重','扇形']],[2,['两道','双发','二连','双道','2道','2发','双刃','成对']]];

const ELEMENT_META = Object.fromEntries(OFFLINE_RUNE_SLOTS.elements.map(e => [e.id, e]));
const BUFF_MAP=[['rewind',/回溯/,'时光回溯'],['clone',/镜像|残影/,'镜像残影'],['absorb',/吸伤/,'吸伤反爆'],['prism',/万象|共鸣/,'万象共鸣'],['auraRepel',/斥力/,'斥力弹反'],['levitate',/浮空/,'浮空御风'],['fortune',/双倍掉落|掉落|丰饶/,'丰饶寻宝'],['stack',/杀人书|叠层|成长/,'噬魂叠层'],['bloodpact',/血祭|狂战/,'血祭狂战'],['echo',/双重施法|回响/,'双重施法'],['multishot',/分裂/,'弹幕分裂'],['ricochet',/弹壁|弹射|反弹/,'弹壁反弹'],['homing',/全弹|制导/,'全弹制导'],['chrono',/子弹时间|时停/,'子弹时间'],['stealth',/隐身/,'幽灵隐身'],['undying',/名刀|免死/,'名刀免死'],['lifesteal',/吸血/,'嗜血吸血'],['regen',/再生|回血|治疗/,'生命再生'],['manaRegen',/回魔|回蓝/,'回魔潮汐'],['rapid',/减cd|减冷却|冷却/i,'极速减冷却'],['area',/扩域|变大|范围/,'范围扩张'],['ward',/减伤|坚毅/,'坚毅减伤'],['thorns',/反伤|荆棘/,'荆棘反伤'],['haste',/移速|疾风|迅捷/,'移速迅捷'],['phase',/留痕/,'闪避留痕'],['overdrive',/霸体|剑意/,'剑意霸体'],['empower',/增伤|狂暴|强化/,'伤害增幅']];
const pickBuff=t=>BUFF_MAP.find(([,r])=>r.test(t||''))||BUFF_MAP.at(-1);
const HEX_MAP=[['charm',/魅惑|内斗/,'魅惑'],['volatile',/尸爆|亡语/,'尸爆'],['contagion',/传染|瘟疫/,'瘟疫'],['link',/灵魂链接|链接/,'灵魂链接'],['execute',/斩杀|处决/,'斩杀'],['weaken',/虚弱/,'虚弱'],['stun',/眩晕/,'眩晕']];
const pickHex=t=>HEX_MAP.find(([,r])=>r.test(t||''))||HEX_MAP[0];
const CARRIER_NAME={projectile:'剑气',beam:'光束',orbit:'剑阵',meteor:'陨爆',vortex:'旋涡',totem:'图腾',shield:'壁垒',buff:'圣印',hex:'咒印',dash:'闪袭'};
const TRIGGER_NAME={burst:'裂爆',homing:'追灵',dot:'蚀印',pull:'聚引',shield:'佑盾',pierce:'贯锋'};

const r1 = n => Math.round(n * 10) / 10;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function scoreLexicon(text, entries) {
  return entries.map(([id, words]) => {
    let score = 0;
    for (const w of words) {
      if (text.includes(w)) score += w.length >= 2 ? 3 : 1;
    }
    return [id, score];
  }).sort((a, b) => b[1] - a[1]);
}

function hashText(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

function safeElement(el) {
  return ELEMENTS.includes(el) ? el : 'fire';
}

function pickElements(text) {
  const scored = scoreLexicon(text, ELEMENT_LEXICON).filter(([, s]) => s > 0);
  if (!scored.length) {
    const fallback = OFFLINE_RUNE_SLOTS.elements[hashText(text) % OFFLINE_RUNE_SLOTS.elements.length].id;
    return { primary: fallback, secondary: null, isPoison: false, isLight: false };
  }
  const primary = scored[0][0];
  const secondary = scored[1] && scored[1][1] >= 1 ? scored[1][0] : null;
  const isPoison = /毒|腐|瘴|孢/.test(text);
  const isLight = /圣光|耀光|圣辉|光线|光明/.test(text);
  return { primary, secondary, isPoison, isLight };
}

function pickPacing(text) {
  if (/快|低耗|省蓝|短冷|速发|连发|轻灵|急速/.test(text)) return 'fast';
  if (/重击|核爆|高伤|强力|巨型|毁灭|终极|大招|高冷|爆发秒/.test(text)) return 'heavy';
  return 'balanced';
}

function pickCount(text) {
  for (const [n, words] of COUNT_WORDS) {
    if (words.some(w => text.includes(w))) return n;
  }
  return 1;
}

function resolveName({ carrier, primary, secondary, trigger, count, isPoison, isLight, pacing, customName }) {
  if (customName && String(customName).trim()) {
    return String(customName).trim().slice(0, 18);
  }
  const pNoun = isPoison ? '毒' : isLight ? '耀' : (ELEMENT_META[primary]?.noun || '灵');
  const sNoun = secondary ? (ELEMENT_META[secondary]?.noun || '') : '';
  const prefix = pacing === 'heavy' ? '极' : pacing === 'fast' ? '疾' : '';
  const cLabel = count >= 5 ? '万' : count === 3 ? '三连' : '';
  const trig = TRIGGER_NAME[trigger] || '';
  const base = `${prefix}${sNoun ? pNoun + sNoun : pNoun}${trig.slice(0, 1)}${CARRIER_NAME[carrier] || '术式'}`;
  const raw = cLabel && base.length <= 6 ? `${cLabel}${base}` : base;
  return raw.slice(0, 10);
}

/** 构造在 `trial.mjs` 靶场（hero 16,16 → target 16,12）和通用场景（10,12 → 15,12）都稳健命中的 12 原语源码。 */
function buildSource(spec) {
  const { carrier, el, subEl, tier, count, trigger, hasBurst, hasHoming, hasDot, hasPull, hasShield, hasPierce, hasFreeze, manaCost, duration } = spec;
  const budget = manaCost * 2;
  const isT2 = tier >= 2;
  const useSub = subEl || el;
  const shieldAmt = hasShield && isT2 ? clamp(Math.round(budget * 0.22), 6, 18) : 0;
  const shieldLine = shieldAmt > 0 ? `ops.push({type:'shield',amount:${shieldAmt},duration:${r1(Math.min(4, duration))}});` : '';
  const remAfterShield = budget - shieldAmt * 0.8;

  if (carrier === 'beam') {
    const beamCount = count >= 3 ? 2 : 1;
    const width = hasPierce ? 0.55 : 0.42;
    const push = hasPull ? -1.4 : hasPierce ? 1.2 : 0;
    const rangeLen = isT2 ? 12 : 7.5;
    const unitCostFactor = 1 + rangeLen * 0.06 + width * 0.6;
    const extraReserve = (hasBurst ? 18 : 0) + (hasDot && isT2 ? 8 : 0);
    const avail = Math.max(8, (remAfterShield - extraReserve) / beamCount - Math.abs(push) * 1.5);
    const dmg = clamp(Math.floor(avail / unitCostFactor * 10) / 10, 3, 13);
    const burstR = hasBurst ? 1.3 : 0;
    const burstD = hasBurst ? clamp(Math.floor((remAfterShield - beamCount * (dmg * unitCostFactor + Math.abs(push) * 1.5) - (hasDot && isT2 ? 7 : 0)) / (1 + burstR * 0.6)), 3, 12) : 0;
    const burstLine = hasBurst && burstD >= 3 ? `ops.push({type:'burst',x:tx,y:ty,radius:${burstR},damage:${burstD},element:${JSON.stringify(useSub)}${hasPull ? ',impulse:-0.8' : ''}});` : '';
    const dotLine = hasDot && isT2 ? `if(view.target.id)ops.push({type:'status',targetId:view.target.id,key:'mark',label:'蚀印',element:${JSON.stringify(useSub)},damage:1.5,duration:3});` : '';
    const beamLoop = beamCount === 2
      ? `for(let i=-1;i<=1;i+=2){const ang=i*0.14,ca=Math.cos(ang),sa=Math.sin(ang);const rx=ax*ca-ay*sa,ry=ax*sa+ay*ca;ops.push({type:'beam',x2:hx+rx*${rangeLen},y2:hy+ry*${rangeLen},width:${width},damage:${dmg},push:${push},element:${JSON.stringify(el)}});}`
      : `ops.push({type:'beam',x2:hx+ax*${rangeLen},y2:hy+ay*${rangeLen},width:${width},damage:${dmg},push:${push},element:${JSON.stringify(el)}});`;
    return `function step(view,event,memory){const ops=[];if(event.type==='cast'){const hx=view.hero.x,hy=view.hero.y,ax=view.aim.x,ay=view.aim.y,tx=view.target.x,ty=view.target.y;${shieldLine}${beamLoop}${burstLine}${dotLine}ops.push({type:'end'});}return {ops,memory};}`;
  }

  if (carrier === 'orbit') {
    const blades = clamp(count >= 5 ? 5 : count >= 3 ? 4 : 3, 3, isT2 ? 5 : 4);
    const dmg = clamp(Math.floor(Math.max(4, remAfterShield - (hasBurst ? 10 : 0)) / blades), 2, 11);
    const orbitR = 2.6;
    const speed = 7.5;
    const initLife = r1(Math.min(isT2 ? 6 : 3.6, duration));
    return `function step(view,event,memory){const ops=[];if(event.type==='cast'){const hx=view.hero.x,hy=view.hero.y,tx=view.target.x,ty=view.target.y;${shieldLine}const n=${blades};for(let i=0;i<n;i++){const a=(i*Math.PI*2)/n;const ox=Math.cos(a)*1.4,oy=Math.sin(a)*1.4;ops.push({type:'projectile',tag:'o'+i,dx:ox,dy:oy,vx:-Math.sin(a)*${speed},vy:Math.cos(a)*${speed},damage:${dmg},life:${initLife},radius:0.28,pierce:false,element:i%2===0?${JSON.stringify(el)}:${JSON.stringify(useSub)}});}const ddx=tx-hx,ddy=ty-hy,dl=Math.hypot(ddx,ddy)||1;ops.push({type:'projectile',tag:'oa',dx:(ddx/dl)*0.6,dy:(ddy/dl)*0.6,vx:(ddx/dl)*9,vy:(ddy/dl)*9,damage:${clamp(dmg, 3, 9)},life:2.2,radius:0.26,element:${JSON.stringify(el)}});memory={n,t0:view.time,hit:false};}else if(event.type==='tick'){const n=memory.n||${blades},angBase=(view.time-(memory.t0||0))*3.2;for(let i=0;i<n;i++){const tag='o'+i,b=view.bolts.find(p=>p.tag===tag);if(!b)continue;const tgtA=angBase+(i*Math.PI*2)/n;const gx=view.hero.x+Math.cos(tgtA)*${orbitR},gy=view.hero.y+Math.sin(tgtA)*${orbitR};const vx=(gx-b.x)*5,vy=(gy-b.y)*5,sp=Math.hypot(vx,vy)||1,k=sp>10?10/sp:1;ops.push({type:'steer',tag,vx:vx*k,vy:vy*k});}}else if(event.type==='impact'&&!memory.hit){const h=event.hits&&event.hits[0];if(h&&h.kind==='target'){${hasBurst ? `ops.push({type:'burst',x:h.x,y:h.y,radius:1.4,damage:${clamp(Math.floor(remAfterShield*0.2), 3, 8)},element:${JSON.stringify(useSub)}});` : ''}memory={...memory,hit:true};}}return {ops,memory};}`;
  }

  if (carrier === 'meteor') {
    const r = isT2 ? clamp(hasPull ? 2.4 : 2.1, 1.4, 2.8) : 1.7;
    const imp = hasPull ? -1.4 : hasPierce ? 1.1 : 0;
    const dotReserve = hasDot && isT2 ? 7 : 0;
    const boltDmg = hasFreeze ? 4 : 5;
    const burstBudget = Math.max(8, remAfterShield - dotReserve - boltDmg - Math.abs(imp) * (1 + r * 0.4) * 2.5);
    const burstDmg = clamp(Math.floor(burstBudget / (1 + r * 0.6) * 10) / 10, 4, 16);
    const secLine = hasDot && isT2 ? `if(view.target.id)ops.push({type:'status',targetId:view.target.id,key:'burn',label:'余烬',element:${JSON.stringify(useSub)},damage:1.6,duration:3});` : '';
    const extraFreeze = hasFreeze ? `const dx=tx-view.hero.x,dy=ty-view.hero.y,dl=Math.hypot(dx,dy)||1;ops.push({type:'projectile',tag:'fz',dx:(dx/dl)*0.6,dy:(dy/dl)*0.6,vx:(dx/dl)*10,vy:(dy/dl)*10,damage:${boltDmg},life:1.8,radius:0.24,element:'ice'});` : `const dx=tx-view.hero.x,dy=ty-view.hero.y,dl=Math.hypot(dx,dy)||1;ops.push({type:'projectile',tag:'mk',dx:(dx/dl)*0.5,dy:(dy/dl)*0.5,vx:(dx/dl)*9,vy:(dy/dl)*9,damage:${boltDmg},life:1.8,radius:0.24,element:${JSON.stringify(useSub)}});`;
    return `function step(view,event,memory){const ops=[];if(event.type==='cast'){const tx=view.target.x,ty=view.target.y;${shieldLine}ops.push({type:'marker',tag:'m1',x:tx,y:ty,radius:${r},duration:0.8,element:${JSON.stringify(el)}});${extraFreeze}memory={tx,ty,fired:false};}else if(event.type==='tick'&&!memory.fired&&event.elapsed>=0.2){ops.push({type:'burst',x:memory.tx,y:memory.ty,radius:${r},damage:${burstDmg},element:${JSON.stringify(el)},impulse:${imp}});${secLine}memory={...memory,fired:true};ops.push({type:'end'});}return {ops,memory};}`;
  }

  if (carrier === 'vortex' && isT2) {
    const r = clamp(hasPull ? 2.6 : 2.2, 1.5, 3.0);
    const pull = hasPull ? 2.4 : 1.5;
    const dur = clamp(r1(Math.min(3.5, duration)), 1.8, 3.5);
    const unit = dur * (1 + r * 0.5) * (1 + pull * 0.25);
    const burstReserve = hasBurst ? 14 : 0;
    const dps = clamp(Math.floor((remAfterShield - burstReserve - 6) / unit * 10) / 10, 1.2, 4.5);
    const burstD = clamp(Math.floor((remAfterShield - dps * unit - 6) / (1 + 1.5 * 0.6)), 3, 10);
    const followLine = hasHoming ? `if(event.elapsed<${r1(dur - 0.15)}&&view.enemies.length){const t=view.enemies[0];const vx=(t.x-memory.fx)*1.5,vy=(t.y-memory.fy)*1.5,s=Math.hypot(vx,vy)||1,k=s>4?4/s:1;ops.push({type:'field',tag:'vx',x:t.x,y:t.y,vx:vx*k,vy:vy*k,radius:${r},damage:${dps},duration:${dur},pull:${pull},element:${JSON.stringify(el)}});}` : '';
    const dotLine = hasDot ? `if(view.target.id)ops.push({type:'status',targetId:view.target.id,key:'vxmark',label:'涡蚀',element:${JSON.stringify(useSub)},damage:1.2,duration:3});` : '';
    const endBurst = hasBurst ? `if(!memory.b&&event.elapsed>=0.45){ops.push({type:'burst',x:memory.fx,y:memory.fy,radius:1.5,damage:${burstD},element:${JSON.stringify(useSub)}});memory={...memory,b:true};}` : '';
    return `function step(view,event,memory){const ops=[];if(event.type==='cast'){const tx=view.target.x,ty=view.target.y;${shieldLine}ops.push({type:'field',tag:'vx',x:tx,y:ty,radius:${r},damage:${dps},duration:${dur},pull:${pull},element:${JSON.stringify(el)}});${dotLine}memory={fx:tx,fy:ty,b:false};}else if(event.type==='tick'){${followLine}${endBurst}}return {ops,memory};}`;
  }

  if (carrier === 'totem' && isT2) {
    const decoyDur = clamp(r1(Math.min(5, Math.max(3, duration))), 3, 5);
    const decoyCost = 6;
    const rem = Math.max(10, remAfterShield - decoyCost);
    const shots = count >= 3 ? 3 : 2;
    const shotDmg = clamp(Math.floor((rem - 4) / shots), 3, 10);
    return `function step(view,event,memory){const ops=[];if(event.type==='cast'){const dx=view.hero.x+view.aim.x*2.6,dy=view.hero.y+view.aim.y*2.6;${shieldLine}ops.push({type:'decoy',x:dx,y:dy,duration:${decoyDur},radius:0.35,element:${JSON.stringify(el)}});memory={dx,dy,fired:0,nextAt:0.15};}else if(event.type==='tick'&&memory.fired<${shots}&&event.elapsed>=memory.nextAt){const t=view.enemies[0]||view.target;const rx=t.x-memory.dx,ry=t.y-memory.dy,rl=Math.hypot(rx,ry)||1;ops.push({type:'projectile',tag:'tt'+memory.fired,x:memory.dx,y:memory.dy,vx:(rx/rl)*9.5,vy:(ry/rl)*9.5,damage:${shotDmg},life:2.2,radius:0.24,element:memory.fired%2?${JSON.stringify(useSub)}:${JSON.stringify(el)}});memory={...memory,fired:memory.fired+1,nextAt:event.elapsed+0.55};}return {ops,memory};}`;
  }

  if (carrier === 'shield' && isT2) {
    const shield = clamp(Math.round(budget * 0.42), 10, 26);
    const rem = Math.max(10, budget - shield * 0.8);
    const burstR = 2.0;
    const burstD = clamp(Math.floor(Math.max(4, rem - 5) / (1 + burstR * 0.6)), 3, 12);
    return `function step(view,event,memory){const ops=[];if(event.type==='cast'){${`ops.push({type:'shield',amount:${shield},duration:${r1(Math.min(4.5, Math.max(2.5, duration)))}});`}const tx=view.target.x,ty=view.target.y,ax=view.aim.x,ay=view.aim.y;ops.push({type:'burst',x:view.hero.x+ax*1.2,y:view.hero.y+ay*1.2,radius:1.8,damage:${clamp(Math.floor(burstD*0.75), 3, 9)},element:${JSON.stringify(el)},impulse:${hasPull ? -0.9 : 0.8}});ops.push({type:'projectile',tag:'sh',dx:ax*0.5,dy:ay*0.5,vx:ax*10,vy:ay*10,damage:${clamp(Math.floor(rem*0.25), 3, 9)},life:1.8,radius:0.25,element:${JSON.stringify(useSub)}});memory={lastHit:0,tx,ty};}else if(event.type==='tick'&&view.hero.lastHit&&view.hero.lastHit.time>memory.lastHit){const hx=view.hero.x,hy=view.hero.y;ops.push({type:'burst',x:hx,y:hy,radius:${burstR},damage:5,element:${JSON.stringify(useSub)},impulse:1});memory={...memory,lastHit:view.hero.lastHit.time};}return {ops,memory};}`;
  }

  if (carrier === 'hex' && isT2) {
    const [eff] = pickHex(spec.rawText);
    const d = spec.forbidden ? 20 : 8;
    return `function step(view,event,memory){if(event.type!=='cast')return {ops:[],memory};const ops=[];for(const e of view.enemies.slice(0,4))ops.push({type:'status',targetId:e.id,key:'hx_${eff}',element:${JSON.stringify(el)},damage:2,duration:${d},effect:'${eff}'});if(!ops.length&&view.target.id)ops.push({type:'status',targetId:view.target.id,key:'hx_${eff}',element:${JSON.stringify(el)},damage:2,duration:${d},effect:'${eff}'});ops.push({type:'end'});return {ops,memory};}`;
  }

  if (carrier === 'buff' && isT2) {
    const [kind] = pickBuff(spec.rawText);
    const dur = spec.forbidden ? 30 : 15;
    return `function step(view,event,memory){return event.type==='cast'?{ops:[{type:'buff',kind:'${kind}',duration:${dur},element:${JSON.stringify(el)}},{type:'end'}],memory}:{ops:[],memory};}`;
  }

  if (carrier === 'dash' && isT2) {
    const dist = 2.6;
    const shiftCost = 4 + dist * 0.8;
    const rem = Math.max(12, remAfterShield - shiftCost);
    const burstR = 1.9;
    const burstD = clamp(Math.floor(rem / (1 + burstR * 0.6)), 4, 15);
    return `function step(view,event,memory){const ops=[];if(event.type==='cast'){const hx=view.hero.x,hy=view.hero.y,ax=view.aim.x,ay=view.aim.y;${shieldLine}const sx=hx+ax*${dist},sy=hy+ay*${dist};ops.push({type:'shift',x:sx,y:sy,mode:'dash'});ops.push({type:'burst',x:view.target.x,y:view.target.y,radius:${burstR},damage:${burstD},element:${JSON.stringify(el)},impulse:${hasPull ? -1.0 : 0.6}});ops.push({type:'end'});}return {ops,memory};}`;
  }

  // 默认 / projectile（同时兼容 T1 全部载体降级）
  const shots = clamp(count >= 5 ? 5 : count >= 3 ? 3 : count === 2 ? 2 : 1, 1, 5);
  const spread = shots === 1 ? 0 : shots === 2 ? 0.14 : shots === 3 ? 0.2 : 0.15;
  const pierce = hasPierce && shots <= 3;
  const pFactor = pierce ? 1.6 : 1;
  const burstReserve = hasBurst ? 14 : 0;
  const dotReserve = hasDot && isT2 ? 7 : 0;
  const usable = Math.max(8, remAfterShield - burstReserve - dotReserve);
  const dmg = clamp(Math.floor(usable / (shots * pFactor) * 10) / 10, 2, 13);
  const burstR = 1.5;
  const burstCostAvail = Math.max(0, remAfterShield - shots * dmg * pFactor - dotReserve);
  const burstD = hasBurst ? clamp(Math.floor(burstCostAvail / (1 + burstR * 0.6)), 3, 12) : 0;
  const speed = 10;
  const life = r1(Math.min(isT2 ? 3.2 : 2.6, Math.max(1.8, duration)));
  const steerBlock = hasHoming
    ? `else if(event.type==='tick'){for(let i=0;i<${shots};i++){const tag='p'+i,b=view.bolts.find(p=>p.tag===tag);if(!b||!view.enemies.length)continue;const t=view.enemies.find(e=>e.id===memory.tid)||view.enemies[0];const dx=t.x-b.x,dy=t.y-b.y,d=Math.hypot(dx,dy)||1;ops.push({type:'steer',tag,vx:dx/d*${speed},vy:dy/d*${speed}});}}`
    : '';
  const impactOps = [];
  if (hasBurst && burstD >= 3) {
    impactOps.push(`ops.push({type:'burst',x:h.x,y:h.y,radius:${burstR},damage:${burstD},element:${JSON.stringify(useSub)}${hasPull ? ',impulse:-0.9' : hasPierce ? ',impulse:0.6' : ''}});`);
  }
  if (hasDot && isT2) {
    impactOps.push(`if(h.targetId)ops.push({type:'status',targetId:h.targetId,key:'mark',label:'蚀印',element:${JSON.stringify(useSub)},damage:1.5,duration:3});`);
  }
  const impactBlock = impactOps.length
    ? `else if(event.type==='impact'&&!memory.done){const h=event.hits&&event.hits[0];if(h){${impactOps.join('')}memory={...memory,done:true};}}`
    : '';
  const shotLoop = shots === 1
    ? `ops.push({type:'projectile',tag:'p0',dx:ax*0.5,dy:ay*0.5,vx:ax*${speed},vy:ay*${speed},damage:${dmg},life:${life},radius:0.25,pierce:${pierce},element:${JSON.stringify(el)}});`
    : `for(let i=0;i<${shots};i++){const ang=(i-(${shots}-1)/2)*${spread};const ca=Math.cos(ang),sa=Math.sin(ang);const rx=ax*ca-ay*sa,ry=ax*sa+ay*ca;ops.push({type:'projectile',tag:'p'+i,dx:rx*0.5,dy:ry*0.5,vx:rx*${speed},vy:ry*${speed},damage:${dmg},life:${life},radius:0.24,pierce:${pierce},element:i%2?${JSON.stringify(useSub)}:${JSON.stringify(el)}});}`;
  return `function step(view,event,memory){const ops=[];if(event.type==='cast'){const ax=view.aim.x,ay=view.aim.y;${shieldLine}${shotLoop}memory={tid:view.target.id,done:false};}${steerBlock}${impactBlock}return {ops,memory};}`;
}

function makeDescription({carrier,primary,secondary,count,trigger,hasHoming,hasBurst,hasDot,hasPull,hasShield,hasPierce,hasFreeze,isPoison,isLight}){
  const elName=isPoison?'剧毒藤蔓':isLight?'耀光暗影':(ELEMENT_META[primary]?.label||'炽焰');
  const pair=secondary?`${elName}与${ELEMENT_META[secondary]?.label||secondary}`:elName;
  const countText=count>=5?'五道':count===3?'三道':count===2?'双道':'一道';
  const lead={projectile:`朝前方释放${countText}${pair}剑气`,beam:`挥出贯穿前方的${pair}射线`,orbit:`唤出环绕周身的${pair}飞剑阵`,meteor:`在目标区域唤落${pair}陨爆`,vortex:`在前方展开持续牵引的${pair}旋涡`,totem:`立起诱饵图腾并协同射出${pair}飞弹`,shield:`展开${pair}护盾并震击周围敌军`,dash:`向前疾闪突袭并释放${pair}斩爆`}[carrier]||`释放${pair}术式`;
  const extras=[];
  if(hasHoming)extras.push('追踪敌方');if(hasBurst)extras.push('命中后原地引爆');if(hasPull)extras.push('牵引聚怪');if(hasDot)extras.push('附加持续蚀伤');if(hasFreeze)extras.push('附带减速控制');if(hasPierce)extras.push('贯穿击退');if(hasShield||trigger==='shield')extras.push('回复护盾');
  return `${lead}${extras.length?'，'+extras.join('并'):''}。`;
}

function finalizeSpell({ carrier, primary, secondary, count, trigger, flags, pacing, tier, customName, isPoison, isLight, modeLabel, rawText = '', forbidden = false }) {
  const safeTier = Math.max(1, Math.min(5, Math.floor(Number(tier) || 2)));
  const effectiveCarrier = safeTier <= 1 && ['vortex', 'totem', 'shield', 'dash', 'buff', 'hex'].includes(carrier) ? 'meteor' : carrier;
  const pace = OFFLINE_RUNE_SLOTS.pacings.find(p => p.id === pacing) || OFFLINE_RUNE_SLOTS.pacings[1];
  const baseMana = { projectile: 24, beam: 26, orbit: 30, meteor: 28, vortex: 34, totem: 32, shield: 30, dash: 28, buff: 24, hex: 26 }[effectiveCarrier] || 24;
  const extraMana = (count >= 3 ? 6 : 0) + (flags.hasBurst ? 4 : 0) + (flags.hasShield ? 4 : 0);
  const manaCost = Math.round(clamp((baseMana + extraMana) * pace.manaScale, 14, safeTier >= 2 ? 56 : 34));
  const cooldown = clamp(pace.cd + (effectiveCarrier === 'vortex' || effectiveCarrier === 'totem' ? 1.5 : 0), 3.5, 14);
  const duration = safeTier <= 1
    ? (effectiveCarrier === 'beam' ? 1.0 : effectiveCarrier === 'orbit' ? 3.5 : 2.8)
    : (effectiveCarrier === 'buff' ? (forbidden ? 30 : 15) : effectiveCarrier === 'vortex' || effectiveCarrier === 'totem' ? 4.5 : effectiveCarrier === 'orbit' ? 5.0 : effectiveCarrier === 'beam' ? 1.0 : 3.2);
  const el = safeElement(primary);
  const subEl = secondary && secondary !== el ? safeElement(secondary) : null;
  const source = buildSource({
    carrier: effectiveCarrier,
    el,
    subEl,
    tier: safeTier,
    count,
    trigger,
    ...flags,
    manaCost,
    duration,
    rawText,
    forbidden,
  });
  const name = resolveName({ carrier: effectiveCarrier, primary: el, secondary: subEl, trigger, count, isPoison, isLight, pacing, customName });
  const description = effectiveCarrier === 'buff' ? `施放后获得持续${duration}秒的${pickBuff(rawText)[2]}自身增益。` : effectiveCarrier === 'hex' ? `对前方敌人施加${pickHex(rawText)[2]}咒印。` : makeDescription({ carrier: effectiveCarrier, primary: el, secondary: subEl, count, trigger, ...flags, isPoison, isLight });
  return {
    spaceVersion: 2,
    tier: safeTier,
    budgetVersion: 2,
    ...(forbidden ? { forbidden: true } : {}),
    name,
    description,
    element: el,
    ...(subEl ? { fusionElements: [el, subEl] } : {}),
    manaCost,
    cooldown,
    duration,
    assumptions: [`0 Token ${modeLabel}确定性编译`, `载体：${CARRIER_NAME[effectiveCarrier]}`],
    source,
  };
}

/** 从中文自然语言脑洞确定性编译 12 原语合法法术（0 Token，纯前端）。 */
export function compileOfflineSpellFromText(text, { tier = 2, forbidden = false } = {}) {
  const cleaned = String(text ?? '').trim();
  if (!cleaned) throw new Error('请输入法术描述，或展开下方「选标签拼魔法」');
  assertContentAllowed(cleaned, { field: '法术构思' });
  const { primary, secondary, isPoison, isLight } = pickElements(cleaned);
  const carrierScores = scoreLexicon(cleaned, CARRIER_LEXICON);
  const carrier = carrierScores[0][1] > 0 ? carrierScores[0][0] : 'projectile';
  const count = pickCount(cleaned);
  const pacing = pickPacing(cleaned);
  const flags = {
    hasHoming: TRIGGER_WORDS.homing.some(w => cleaned.includes(w)),
    hasBurst: TRIGGER_WORDS.burst.some(w => cleaned.includes(w)),
    hasDot: TRIGGER_WORDS.dot.some(w => cleaned.includes(w)) || isPoison,
    hasPull: TRIGGER_WORDS.pull.some(w => cleaned.includes(w)),
    hasShield: TRIGGER_WORDS.shield.some(w => cleaned.includes(w)),
    hasPierce: TRIGGER_WORDS.pierce.some(w => cleaned.includes(w)),
    hasFreeze: TRIGGER_WORDS.freeze.some(w => cleaned.includes(w)),
  };
  const trigger = flags.hasBurst ? 'burst' : flags.hasHoming ? 'homing' : flags.hasPull ? 'pull' : flags.hasShield ? 'shield' : flags.hasDot ? 'dot' : flags.hasPierce ? 'pierce' : 'burst';
  return finalizeSpell({ carrier, primary, secondary, count, trigger, flags, pacing, tier, isPoison, isLight, modeLabel: '意图编译', rawText: cleaned, forbidden: Boolean(forbidden) });
}

/** 从可视化标签槽位确定性拼装 12 原语合法法术。 */
export function compileOfflineSpellFromBlocks({
  carrier = 'projectile',
  element = 'fire',
  trigger = 'burst',
  pacing = 'balanced',
  tier = 2,
  customName = '',
} = {}) {
  if (customName) assertContentAllowed(customName, { field: '法术名称' });
  const validCarrier = OFFLINE_RUNE_SLOTS.carriers.some(c => c.id === carrier) ? carrier : 'projectile';
  const validElement = safeElement(element);
  const validTrigger = OFFLINE_RUNE_SLOTS.triggers.some(t => t.id === trigger) ? trigger : 'burst';
  const validPacing = OFFLINE_RUNE_SLOTS.pacings.some(p => p.id === pacing) ? pacing : 'balanced';
  const flags = {
    hasBurst: validTrigger === 'burst',
    hasHoming: validTrigger === 'homing',
    hasDot: validTrigger === 'dot',
    hasPull: validTrigger === 'pull',
    hasShield: validTrigger === 'shield',
    hasPierce: validTrigger === 'pierce',
    hasFreeze: validElement === 'ice',
  };
  const count = validCarrier === 'orbit' ? 4 : validCarrier === 'projectile' && validPacing !== 'fast' ? 3 : 1;
  return finalizeSpell({
    carrier: validCarrier,
    primary: validElement,
    secondary: null,
    count,
    trigger: validTrigger,
    flags,
    pacing: validPacing,
    tier,
    customName,
    isPoison: false,
    isLight: false,
    modeLabel: '标签拼装',
  });
}
