import{assertContentAllowed}from'./content-guard.mjs';
import{ELEMENTS}from'./economy.mjs';
import{HERO_BUFF_KINDS,HERO_BUFF_SPECS,ENEMY_STATUS_EFFECTS,ENEMY_EFFECT_LABELS}from'./hero-buffs.mjs';

const BUFF_SET=new Set(HERO_BUFF_KINDS),EFF_SET=new Set(ENEMY_STATUS_EFFECTS);
export const RUNE_MUTEX_PAIRS=Object.freeze([['pull','pierce'],['charm','stun']]);
const mutexOf=id=>{for(const[a,b]of RUNE_MUTEX_PAIRS){if(id===a)return b;if(id===b)return a;}return null;};
const normEls=(arr,fb)=>{const out=[];for(const x of arr){if(ELEMENTS.includes(x)&&!out.includes(x))out.push(x);}return out.length?out.slice(-2):fb;};
const normTrigs=(arr,cap=3)=>{const out=[];for(const x of arr){if(!x||out.includes(x))continue;const m=mutexOf(x),i=m?out.indexOf(m):-1;if(i>=0)out[i]=x;else out.push(x);}return out.slice(-cap);};
const normBuffs=(arr,cap=3)=>{const out=[];for(const x of arr){if(x&&x!=='none'&&BUFF_SET.has(x)&&!out.includes(x))out.push(x);}return out.slice(-cap);};
const EFF_COST={charm:14,volatile:10,contagion:12,link:10,stun:10,execute:12,weaken:8};
const EFF_UI={charm:['魅惑内斗','令敌倒戈攻击同伴'],volatile:['亡语尸爆','死后炸伤周围敌军'],contagion:['瘟疫传染','死后传染邻近敌军'],link:['灵魂链接','多敌分摊所受伤害'],stun:['眩晕定身','短暂打断敌方行动'],weaken:['虚弱减伤','降低敌方造成伤害'],execute:['低血斩杀','低血量直接处决']};
const BUFF_HINT={empower:'提升伤害',haste:'提高移速',rapid:'缩短冷却',manaRegen:'持续回魔',area:'扩大范围',regen:'持续回血',lifesteal:'伤害吸血',ward:'降低承伤',thorns:'近战反伤',undying:'免死一次',chrono:'放缓敌军',stealth:'短暂隐身',overdrive:'剑意霸体',echo:'延迟回响',multishot:'弹幕分裂',homing:'自动追踪',ricochet:'触壁反弹',bloodpact:'血祭狂战',phase:'闪避留痕',stack:'击杀叠层',rewind:'时光回溯',clone:'残影协攻',absorb:'吸伤反爆',prism:'万象共鸣',auraRepel:'斥力弹反',levitate:'免疫控制',fortune:'提高掉落'};
const EFF_ORDER=['charm','volatile','contagion','link','stun','weaken','execute'].filter(id=>EFF_SET.has(id));
for(const id of ENEMY_STATUS_EFFECTS)if(!EFF_ORDER.includes(id))EFF_ORDER.push(id);

const F=Object.freeze,lw=a=>a.map(([k,s])=>[k,s.split('|')]);
/** 纯前端 0 Token 确定性自由造法编译器。 */
export const OFFLINE_RUNE_SLOTS=F({
  carriers:F([{id:'projectile',label:'剑气弹道',hint:'高速飞弹直击前方'},{id:'beam',label:'穿透射线',hint:'瞬发贯穿光束'},{id:'orbit',label:'环绕剑阵',hint:'飞刃绕身旋飞'},{id:'meteor',label:'范围陨爆',hint:'蓄鸣范围炸裂'},{id:'vortex',label:'龙卷牵引',hint:'持续旋涡拉扯'},{id:'totem',label:'图腾诱饵',hint:'图腾吸仇协攻'},{id:'shield',label:'护盾反击',hint:'护盾震击近敌'},{id:'dash',label:'位移突袭',hint:'疾闪范围斩击'},{id:'buff',label:'自身增益',hint:'施放后为自身施加增益'},{id:'hex',label:'咒印控制',hint:'对敌施加控制或诅咒'}]),
  elements:F([{id:'fire',label:'炽焰',color:'#e85d22',noun:'焰'},{id:'ice',label:'玄冰',color:'#2b7de9',noun:'冰'},{id:'lightning',label:'狂雷',color:'#c48f00',noun:'雷'},{id:'wind',label:'狂岚',color:'#1b9aaa',noun:'岚'},{id:'plant',label:'藤木',color:'#2f855a',noun:'藤'},{id:'space',label:'星界',color:'#6b21a8',noun:'星'},{id:'shadow',label:'暗影',color:'#3b3248',noun:'影'}]),
  triggers:F([{id:'burst',label:'命中引爆',hint:'命中二次爆裂'},{id:'homing',label:'追踪制导',hint:'弹体自动锁敌'},{id:'dot',label:'持续蚀伤',hint:'持续侵蚀印记'},{id:'pull',label:'聚怪牵引',hint:'向中心拉扯打断'},{id:'shield',label:'护盾回复',hint:'施法同步加盾'},{id:'pierce',label:'贯穿击退',hint:'穿透附带击退'},...EFF_ORDER.map(id=>({id,label:EFF_UI[id]?.[0]||ENEMY_EFFECT_LABELS[id]||id,hint:EFF_UI[id]?.[1]||ENEMY_EFFECT_LABELS[id]||id}))]),
  buffs:F([{id:'none',label:'无附加',hint:'不附加自身增益'},...HERO_BUFF_KINDS.map(id=>({id,label:HERO_BUFF_SPECS[id].label,hint:BUFF_HINT[id]||HERO_BUFF_SPECS[id].label}))]),
  pacings:F([{id:'fast',label:'快节奏低耗',manaScale:.8,cd:4,dmgScale:.85},{id:'balanced',label:'均衡稳健',manaScale:1,cd:6,dmgScale:1},{id:'heavy',label:'高伤高冷',manaScale:1.25,cd:9,dmgScale:1.22}]),
});

const ELEMENT_LEXICON=lw([['fire','火|焰|炽|炎|熔|爆炎|烈火|火星|火球|燃烧|灼烧|炙|融|陨火'],['ice','冰|霜|寒|冻|雪|玄冰|冰霜|冻结|冰锥|冰晶|减速|冷'],['lightning','雷|电|霆|弧|闪电|狂雷|落雷|雷暴|电光|连锁|雷击|霹雳'],['wind','风|岚|飓|漩|狂岚|风刃|龙卷|飓风|气流|疾风|吹散'],['plant','木|藤|荆|棘|草|孢|毒|剧毒|藤蔓|荆棘|植物|森林|缠绕|中毒|自然|花|叶|藤木'],['space','空|星|虚空|黑洞|折跃|引力|星界|宇宙|裂隙|传送|瞬移|空间|重力|坍缩'],['shadow','暗|影|夜|鬼|魂|蚀|暗影|幽影|虚弱|易伤|诅咒|死|深渊|光|圣光|曜']]);
const CARRIER_LEXICON=lw([['orbit','剑阵|环绕|绕身|飞剑|旋转|护体剑|周身|刀阵|环飞|绕圈|光环'],['vortex','龙卷|旋涡|漩涡|黑洞|风暴|领域|法阵|陷阱|持续区域|火海|雷云|毒雾|冰原|引力井'],['totem','图腾|诱饵|炮台|哨戒|召唤|木桩|分身|傀儡|晶塔|信标|魔偶'],['beam','射线|光束|激光|贯穿线|雷枪|光柱|直线斩|穿云|射线斩|束'],['meteor','陨爆|陨石|天降|轰炸|落雷阵|范围炸|爆破|炸裂|震荡|塌陷|范围爆发|坠落|榴弹|爆弹'],['dash','位移|闪现|突袭|突进|瞬移|冲锋|踏步|闪避|穿刺突|闪斩|跃击'],['shield','护盾|护罩|反击|反弹|壁垒|金钟|庇护|防反|装甲|震退盾|护体'],['buff','闪避留痕|移速|迅捷|减伤|坚毅|反伤|荆棘|剑意|霸体|全弹|留痕|弹壁反弹|回溯|镜像|残影|吸伤|万象|共鸣|斥力|浮空|丰饶|双倍掉落|掉落|回魔|回蓝|吸血|再生|回血|减cd|减冷却|子弹时间|时停|隐身|双重施法|分裂|弹壁|血祭|名刀|杀人书|叠层|成长|增伤|扩域|狂暴|增益|buff'],['hex','魅惑|内斗|尸爆|亡语|传染|瘟疫|灵魂链接|斩杀|处决|虚弱|眩晕'],['projectile','剑气|飞弹|弹道|箭|火球|冰锥|风刃|镖|飞刃|弹|射出|发射|投掷|连射']]);
const TRIGGER_WORDS=Object.fromEntries(lw([['homing','追踪|制导|自动拐|索敌|锁敌|自动追|跟敌'],['burst','引爆|爆炸|爆裂|炸开|二段爆|原地爆|余爆|轰爆|爆发'],['dot','燃烧|灼烧|中毒|剧毒|持续伤|流血|侵蚀|印记|腐蚀|dot'],['pull','聚怪|牵引|拉扯|吸附|吸怪|卷入|拖入|聚集|拉近|吸住'],['shield','护盾|回复护盾|加盾|套盾|护罩|保命|回盾|防护|盾'],['pierce','贯穿|穿透|击退|震退|弹开|吹飞|贯通|穿敌'],['freeze','冻结|冰冻|减速|定身|缠绕|控制|禁锢|眩晕|易伤']]));
const COUNT_WORDS=lw([[5,'五道|五发|5道|5发|五枚|五颗|弹幕|齐射|散射|满屏'],[3,'三道|三发|三连|3道|3发|3连|三枚|三颗|三重|扇形'],[2,'两道|双发|二连|双道|2道|2发|双刃|成对']]);

const ELEMENT_META=Object.fromEntries(OFFLINE_RUNE_SLOTS.elements.map(e=>[e.id,e]));
const BUFF_MAP=[['rewind',/回溯/],['clone',/镜像|残影/],['absorb',/吸伤/],['prism',/万象|共鸣/],['auraRepel',/斥力/],['levitate',/浮空/],['fortune',/双倍掉落|掉落|丰饶/],['stack',/杀人书|叠层|成长/],['bloodpact',/血祭|狂战/],['echo',/双重施法|回响/],['multishot',/分裂/],['ricochet',/弹壁|弹射|反弹/],['homing',/全弹|制导/],['chrono',/子弹时间|时停/],['stealth',/隐身/],['undying',/名刀|免死/],['lifesteal',/吸血/],['regen',/再生|回血|治疗/],['manaRegen',/回魔|回蓝/],['rapid',/减cd|减冷却|冷却/i],['area',/扩域|变大|范围/],['ward',/减伤|坚毅/],['thorns',/反伤|荆棘/],['haste',/移速|疾风|迅捷/],['phase',/留痕/],['overdrive',/霸体|剑意/],['empower',/增伤|狂暴|强化/]];
const HEX_MAP=[['charm',/魅惑|内斗/],['volatile',/尸爆|亡语/],['contagion',/传染|瘟疫/],['link',/灵魂链接|链接/],['execute',/斩杀|处决/],['weaken',/虚弱/],['stun',/眩晕/]];
const CARRIER_NAME={projectile:'剑气',beam:'光束',orbit:'剑阵',meteor:'陨爆',vortex:'旋涡',totem:'图腾',shield:'壁垒',buff:'圣印',hex:'咒印',dash:'闪袭'};
const TRIGGER_NAME={burst:'裂爆',homing:'追灵',dot:'蚀印',pull:'聚引',shield:'佑盾',pierce:'贯锋',charm:'魅惑',volatile:'尸爆',contagion:'瘟疫',link:'魂链',stun:'眩晕',weaken:'虚弱',execute:'斩杀'};

const pickBuff=t=>(BUFF_MAP.find(([,r])=>r.test(t||''))||BUFF_MAP.at(-1))[0];
const pickHex=t=>(HEX_MAP.find(([,r])=>r.test(t||''))||HEX_MAP[0])[0];
const r1=n=>Math.round(n*10)/10;
const clamp=(n,lo,hi)=>Math.min(hi,Math.max(lo,n));
const safeEl=el=>ELEMENTS.includes(el)?el:'fire';
const J=JSON.stringify;
const buffCostOf=(k,d,fb)=>fb||!k||!HERO_BUFF_SPECS[k]?0:HERO_BUFF_SPECS[k].def*HERO_BUFF_SPECS[k].cost*(0.5+Math.min(d,30)*0.04);
const effCostOf=(e,dps,d,fb)=>fb||!e?0:(EFF_COST[e]??8)+dps*d;
const scoreLex=(t,arr)=>arr.map(([id,ws])=>[id,ws.reduce((s,w)=>s+(t.includes(w)?(w.length>=2?3:1):0),0)]).sort((a,b)=>b[1]-a[1]);
const hashText=t=>{let h=2166136261;for(let i=0;i<t.length;i++)h=Math.imul(h^t.charCodeAt(i),16777619);return h>>>0;};
const pickElements=t=>{const sc=scoreLex(t,ELEMENT_LEXICON).filter(([,s])=>s>0);return sc.length?{primary:sc[0][0],secondary:sc[1]?.[1]>=1?sc[1][0]:null,isPoison:/毒|腐|瘴|孢/.test(t),isLight:/圣光|耀光|圣辉|光线|光明/.test(t)}:{primary:OFFLINE_RUNE_SLOTS.elements[hashText(t)%OFFLINE_RUNE_SLOTS.elements.length].id,secondary:null,isPoison:false,isLight:false};};
const pickPacing=t=>/快|低耗|省蓝|短冷|速发|连发|轻灵|急速/.test(t)?'fast':/重击|核爆|高伤|强力|巨型|毁灭|终极|大招|高冷|爆发秒/.test(t)?'heavy':'balanced';
const pickCount=t=>COUNT_WORDS.find(([,ws])=>ws.some(w=>t.includes(w)))?.[0]||1;

function resolveName({carrier,primary,secondary,trigger,count,isPoison,isLight,pacing,customName}){
  if(customName&&String(customName).trim())return String(customName).trim().slice(0,18);
  const p=isPoison?'毒':isLight?'耀':(ELEMENT_META[primary]?.noun||'灵'),s=secondary?(ELEMENT_META[secondary]?.noun||''):'';
  const pre=pacing==='heavy'?'极':pacing==='fast'?'疾':'',c=count>=5?'万':count===3?'三连':'';
  const base=`${pre}${s?p+s:p}${(TRIGGER_NAME[trigger]||'').slice(0,1)}${CARRIER_NAME[carrier]||'术式'}`;
  return(c&&base.length<=6?`${c}${base}`:base).slice(0,10);
}

/** 构造在 trial.mjs 靶场稳健命中的 12/13 原语源码，对齐 budgetVersion: 2。 */
function buildSource(spec){
  const{carrier,el,subEl,tier,count,hasBurst,hasHoming,hasDot,hasPull,hasShield,hasPierce,hasFreeze,manaCost,cooldown,duration,forbidden,rawText}=spec;
  const isT2=tier>=2,useSub=subEl||el,elJ=J(el),subJ=J(useSub);
  const rawBudget=forbidden?9999:manaCost*3.5+Math.max(0,cooldown-6)*8;
  const effs=isT2?(spec.effs||[]):[];
  const optBuffs=isT2&&carrier!=='buff'?(spec.optBuffs||[]):[];
  const optDur=spec.optDur??(forbidden?30:8),effDps=0.5,effDur=spec.effDur??(forbidden?15:5);
  const optCost=optBuffs.reduce((s,k)=>s+buffCostOf(k,optDur,forbidden),0);
  const effCost=carrier==='hex'?0:effs.reduce((s,e)=>s+effCostOf(e,effDps,effDur,forbidden),0);
  const optLine=optBuffs.map(k=>`ops.push({type:'buff',kind:'${k}',duration:${optDur},element:${elJ}});`).join('');
  const effLine=carrier==='hex'?'':effs.map(e=>`if(view.target.id)ops.push({type:'status',targetId:view.target.id,key:'hx_${e}',element:${subJ},damage:${effDps},duration:${effDur},effect:'${e}'});`).join('');
  const bAfter=Math.max(0,rawBudget-optCost-effCost);
  const shieldAmt=hasShield&&isT2?clamp(Math.round(bAfter*0.22),6,18):0;
  const shieldLine=shieldAmt>0?`ops.push({type:'shield',amount:${shieldAmt},duration:${r1(Math.min(4,duration))}});`:'';
  const pre=`${optLine}${effLine}${shieldLine}`,rem=Math.max(0,bAfter-shieldAmt*0.8);

  if(carrier==='beam'){
    const bc=count>=3?2:1,w=hasPierce?0.55:0.42,push=hasPull?-1.4:hasPierce?1.2:0,len=isT2?12:7.5,uF=1+len*0.06+w*0.6;
    const resv=(hasBurst?18:0)+(hasDot&&isT2?8:0);
    const dmg=clamp(Math.floor(Math.max(6,(rem-resv)/bc-Math.abs(push)*1.5)/uF*10)/10,3,13);
    const bR=hasBurst?1.3:0,bD=hasBurst?clamp(Math.floor((rem-bc*(dmg*uF+Math.abs(push)*1.5)-(hasDot&&isT2?7:0))/(1+bR*0.6)),3,12):0;
    const bLine=hasBurst&&bD>=3?`ops.push({type:'burst',x:tx,y:ty,radius:${bR},damage:${bD},element:${subJ}${hasPull?',impulse:-0.8':''}});`:'';
    const dLine=hasDot&&isT2?`if(view.target.id)ops.push({type:'status',targetId:view.target.id,key:'mark',label:'蚀印',element:${subJ},damage:1.5,duration:3});`:'';
    const loop=bc===2?`for(let i=-1;i<=1;i+=2){const g=i*0.14,c=Math.cos(g),s=Math.sin(g),rx=ax*c-ay*s,ry=ax*s+ay*c;ops.push({type:'beam',x2:hx+rx*${len},y2:hy+ry*${len},width:${w},damage:${dmg},push:${push},element:${elJ}});}`:`ops.push({type:'beam',x2:hx+ax*${len},y2:hy+ay*${len},width:${w},damage:${dmg},push:${push},element:${elJ}});`;
    return`function step(view,event,memory){const ops=[];if(event.type==='cast'){const hx=view.hero.x,hy=view.hero.y,ax=view.aim.x,ay=view.aim.y,tx=view.target.x,ty=view.target.y;${pre}${loop}${bLine}${dLine}ops.push({type:'end'});}return{ops,memory};}`;
  }
  if(carrier==='orbit'){
    const bl=clamp(count>=5?5:count>=3?4:3,3,isT2?5:4);
    const dmg=clamp(Math.floor(Math.max(4,rem-(hasBurst?10:0))/(bl+1)),2,10);
    const life=r1(Math.min(isT2?6:3.6,duration));
    return`function step(view,event,memory){const ops=[];if(event.type==='cast'){const hx=view.hero.x,hy=view.hero.y,tx=view.target.x,ty=view.target.y;${pre}const n=${bl};for(let i=0;i<n;i++){const a=(i*Math.PI*2)/n;ops.push({type:'projectile',tag:'o'+i,dx:Math.cos(a)*1.4,dy:Math.sin(a)*1.4,vx:-Math.sin(a)*7.5,vy:Math.cos(a)*7.5,damage:${dmg},life:${life},radius:0.28,pierce:false,element:i%2===0?${elJ}:${subJ}});}const dx=tx-hx,dy=ty-hy,dl=Math.hypot(dx,dy)||1;ops.push({type:'projectile',tag:'oa',dx:dx/dl*0.6,dy:dy/dl*0.6,vx:dx/dl*9,vy:dy/dl*9,damage:${clamp(dmg,3,9)},life:2.2,radius:0.26,element:${elJ}});memory={n,t0:view.time,hit:false};}else if(event.type==='tick'){const n=memory.n||${bl},ab=(view.time-(memory.t0||0))*3.2;for(let i=0;i<n;i++){const tag='o'+i,b=view.bolts.find(p=>p.tag===tag);if(!b)continue;const ta=ab+(i*Math.PI*2)/n,vx=(view.hero.x+Math.cos(ta)*2.6-b.x)*5,vy=(view.hero.y+Math.sin(ta)*2.6-b.y)*5,sp=Math.hypot(vx,vy)||1,k=sp>10?10/sp:1;ops.push({type:'steer',tag,vx:vx*k,vy:vy*k});}}else if(event.type==='impact'&&!memory.hit){const h=event.hits&&event.hits[0];if(h&&h.kind==='target'){${hasBurst?`ops.push({type:'burst',x:h.x,y:h.y,radius:1.4,damage:${clamp(Math.floor(rem*0.18),3,8)},element:${subJ}});`:''}memory={...memory,hit:true};}}return{ops,memory};}`;
  }
  if(carrier==='meteor'){
    const r=isT2?clamp(hasPull?2.4:2.1,1.4,2.8):1.7,imp=hasPull?-1.4:hasPierce?1.1:0;
    const dResv=hasDot&&isT2?7:0,bDmg=hasFreeze?4:5;
    const dmg=clamp(Math.floor(Math.max(8,rem-dResv-bDmg-Math.abs(imp)*(1+r*0.4)*2.5)/(1+r*0.6)*10)/10,4,16);
    const sLine=hasDot&&isT2?`if(view.target.id)ops.push({type:'status',targetId:view.target.id,key:'burn',label:'余烬',element:${subJ},damage:1.6,duration:3});`:'';
    return`function step(view,event,memory){const ops=[];if(event.type==='cast'){const tx=view.target.x,ty=view.target.y;${pre}ops.push({type:'marker',tag:'m1',x:tx,y:ty,radius:${r},duration:0.8,element:${elJ}});const dx=tx-view.hero.x,dy=ty-view.hero.y,dl=Math.hypot(dx,dy)||1;ops.push({type:'projectile',tag:'mk',dx:dx/dl*0.5,dy:dy/dl*0.5,vx:dx/dl*9,vy:dy/dl*9,damage:${bDmg},life:1.8,radius:0.24,element:${hasFreeze?"'ice'":subJ}});memory={tx,ty,fired:false};}else if(event.type==='tick'&&!memory.fired&&event.elapsed>=0.2){ops.push({type:'burst',x:memory.tx,y:memory.ty,radius:${r},damage:${dmg},element:${elJ},impulse:${imp}});${sLine}memory={...memory,fired:true};ops.push({type:'end'});}return{ops,memory};}`;
  }
  if(carrier==='vortex'&&isT2){
    const r=clamp(hasPull?2.6:2.2,1.5,3.0),pull=hasPull?2.4:1.5,dur=clamp(r1(Math.min(3.5,duration)),1.8,3.5);
    const unit=dur*(1+r*0.5)*(1+pull*0.25),dps=clamp(Math.floor(Math.max(12,rem-(hasBurst?14:0)-6)/unit*10)/10,1.2,4.5);
    const bD=clamp(Math.floor(Math.max(6,rem-dps*unit-6)/1.9),3,10);
    const fLine=hasHoming?`if(event.elapsed<${r1(dur-0.15)}&&view.enemies.length){const t=view.enemies[0],vx=(t.x-memory.fx)*1.5,vy=(t.y-memory.fy)*1.5,s=Math.hypot(vx,vy)||1,k=s>4?4/s:1;ops.push({type:'field',tag:'vx',x:t.x,y:t.y,vx:vx*k,vy:vy*k,radius:${r},damage:${dps},duration:${dur},pull:${pull},element:${elJ}});}`:'';
    const dLine=hasDot?`if(view.target.id)ops.push({type:'status',targetId:view.target.id,key:'vxmark',label:'涡蚀',element:${subJ},damage:1.2,duration:3});`:'';
    const eB=hasBurst?`if(!memory.b&&event.elapsed>=0.45){ops.push({type:'burst',x:memory.fx,y:memory.fy,radius:1.5,damage:${bD},element:${subJ}});memory={...memory,b:true};}`:'';
    return`function step(view,event,memory){const ops=[];if(event.type==='cast'){const tx=view.target.x,ty=view.target.y;${pre}ops.push({type:'field',tag:'vx',x:tx,y:ty,radius:${r},damage:${dps},duration:${dur},pull:${pull},element:${elJ}});${dLine}memory={fx:tx,fy:ty,b:false};}else if(event.type==='tick'){${fLine}${eB}}return{ops,memory};}`;
  }
  if(carrier==='totem'&&isT2){
    const dDur=clamp(r1(Math.min(5,Math.max(3,duration))),3,5),sh=count>=3?3:2,sDmg=clamp(Math.floor(Math.max(8,rem-10)/sh),2,10);
    return`function step(view,event,memory){const ops=[];if(event.type==='cast'){const dx=view.hero.x+view.aim.x*2.6,dy=view.hero.y+view.aim.y*2.6;${pre}ops.push({type:'decoy',x:dx,y:dy,duration:${dDur},radius:0.35,element:${elJ}});memory={dx,dy,fired:0,nextAt:0.15};}else if(event.type==='tick'&&memory.fired<${sh}&&event.elapsed>=memory.nextAt){const t=view.enemies[0]||view.target,rx=t.x-memory.dx,ry=t.y-memory.dy,rl=Math.hypot(rx,ry)||1;ops.push({type:'projectile',tag:'tt'+memory.fired,x:memory.dx,y:memory.dy,vx:rx/rl*9.5,vy:ry/rl*9.5,damage:${sDmg},life:2.2,radius:0.24,element:memory.fired%2?${subJ}:${elJ}});memory={...memory,fired:memory.fired+1,nextAt:event.elapsed+0.55};}return{ops,memory};}`;
  }
  if(carrier==='shield'&&isT2){
    const sh=clamp(Math.round(bAfter*0.36),10,26),rm=Math.max(8,bAfter-sh*0.8),bD=clamp(Math.floor(Math.max(4,rm-5)/2.2),3,12);
    return`function step(view,event,memory){const ops=[];if(event.type==='cast'){${optLine}${effLine}ops.push({type:'shield',amount:${sh},duration:${r1(Math.min(4.5,Math.max(2.5,duration)))}});const ax=view.aim.x,ay=view.aim.y;ops.push({type:'burst',x:view.hero.x+ax*1.2,y:view.hero.y+ay*1.2,radius:1.8,damage:${clamp(Math.floor(bD*0.75),3,9)},element:${elJ},impulse:${hasPull?-0.9:0.8}});ops.push({type:'projectile',tag:'sh',dx:ax*0.5,dy:ay*0.5,vx:ax*10,vy:ay*10,damage:${clamp(Math.floor(rm*0.25),3,9)},life:1.8,radius:0.25,element:${subJ}});memory={lastHit:0};}else if(event.type==='tick'&&view.hero.lastHit&&view.hero.lastHit.time>memory.lastHit){ops.push({type:'burst',x:view.hero.x,y:view.hero.y,radius:2,damage:5,element:${subJ},impulse:1});memory={...memory,lastHit:view.hero.lastHit.time};}return{ops,memory};}`;
  }
  if(carrier==='hex'&&isT2){
    const hxs=effs.length?effs:[pickHex(rawText)],d=forbidden?20:(hxs.length>=3?4:6),dps=forbidden?2:0.5;
    const perT=hxs.reduce((s,h)=>s+effCostOf(h,dps,d,false),0)||1,capN=Math.max(1,Math.min(4,Math.floor(12/hxs.length)));
    const maxN=forbidden?capN:clamp(Math.floor(Math.max(1,rawBudget-optCost)/perT),1,capN);
    const emit=hxs.map((h,i)=>`ops.push({type:'status',targetId:e.id,key:'hx_${h}',element:${i%2?subJ:elJ},damage:${dps},duration:${d},effect:'${h}'});`).join('');
    const fbEmit=hxs.map((h,i)=>`ops.push({type:'status',targetId:view.target.id,key:'hx_${h}',element:${i%2?subJ:elJ},damage:${dps},duration:${d},effect:'${h}'});`).join('');
    return`function step(view,event,memory){if(event.type!=='cast')return{ops:[],memory};const ops=[];${optLine}for(const e of view.enemies.slice(0,${maxN})){${emit}}if(ops.every(o=>o.type!=='status')&&view.target.id){${fbEmit}}ops.push({type:'end'});return{ops,memory};}`;
  }
  if(carrier==='buff'&&isT2){
    const rawBuffs=(spec.optBuffs&&spec.optBuffs.length)?spec.optBuffs:[pickBuff(rawText)];
    const bOps=rawBuffs.map(k=>`{type:'buff',kind:'${k}',duration:${optDur},element:${elJ}}`).join(',');
    return`function step(view,event,memory){if(event.type!=='cast')return{ops:[],memory};const ops=[${bOps}];${effLine}ops.push({type:'end'});return{ops,memory};}`;
  }
  if(carrier==='dash'&&isT2){
    const bD=clamp(Math.floor(Math.max(8,rem-6.08)/2.14),4,15);
    return`function step(view,event,memory){const ops=[];if(event.type==='cast'){const hx=view.hero.x,hy=view.hero.y,ax=view.aim.x,ay=view.aim.y;${pre}ops.push({type:'shift',x:hx+ax*2.6,y:hy+ay*2.6,mode:'dash'});ops.push({type:'burst',x:view.target.x,y:view.target.y,radius:1.9,damage:${bD},element:${elJ},impulse:${hasPull?-1:0.6}});ops.push({type:'end'});}return{ops,memory};}`;
  }

  const sh=clamp(count>=5?5:count>=3?3:count===2?2:1,1,5),sp=sh===1?0:sh===2?0.14:sh===3?0.2:0.15;
  const pierce=hasPierce&&sh<=3,pF=pierce?1.6:1,bR=hasBurst?14:0,dR=hasDot&&isT2?7:0;
  const dmg=clamp(Math.floor(Math.max(6,rem-bR-dR)/(sh*pF)*10)/10,2,13);
  const bD=hasBurst?clamp(Math.floor(Math.max(0,rem-sh*dmg*pF-dR)/1.9),3,12):0;
  const life=r1(Math.min(isT2?3.2:2.6,Math.max(1.8,duration)));
  const steer=hasHoming?`else if(event.type==='tick'){for(let i=0;i<${sh};i++){const b=view.bolts.find(p=>p.tag==='p'+i);if(!b)continue;const u=view.enemies.filter(e=>!(b.hitIds||[]).includes(e.id));if(!u.length)continue;const t=u.find(e=>e.id===memory.tid)||u[0],dx=t.x-b.x,dy=t.y-b.y,d=Math.hypot(dx,dy)||1;ops.push({type:'steer',tag:b.tag,vx:dx/d*10,vy:dy/d*10});}}`:'';
  const impOps=[];
  if(hasBurst&&bD>=3)impOps.push(`ops.push({type:'burst',x:h.x,y:h.y,radius:1.5,damage:${bD},element:${subJ}${hasPull?',impulse:-0.9':hasPierce?',impulse:0.6':''}});`);
  if(hasDot&&isT2)impOps.push(`if(h.targetId)ops.push({type:'status',targetId:h.targetId,key:'mark',label:'蚀印',element:${subJ},damage:1.5,duration:3});`);
  const impact=impOps.length?`else if(event.type==='impact'&&!memory.done){const h=event.hits&&event.hits[0];if(h){${impOps.join('')}memory={...memory,done:true};}}`:'';
  const loop=sh===1?`ops.push({type:'projectile',tag:'p0',dx:ax*0.5,dy:ay*0.5,vx:ax*10,vy:ay*10,damage:${dmg},life:${life},radius:0.25,pierce:${pierce},element:${elJ}});`:`for(let i=0;i<${sh};i++){const g=(i-${(sh-1)/2})*${sp},c=Math.cos(g),s=Math.sin(g),rx=ax*c-ay*s,ry=ax*s+ay*c;ops.push({type:'projectile',tag:'p'+i,dx:rx*0.5,dy:ry*0.5,vx:rx*10,vy:ry*10,damage:${dmg},life:${life},radius:0.24,pierce:${pierce},element:i%2?${subJ}:${elJ}});}`;
  return`function step(view,event,memory){const ops=[];if(event.type==='cast'){const ax=view.aim.x,ay=view.aim.y;${pre}${loop}memory={tid:view.target.id,done:false};}${steer}${impact}return{ops,memory};}`;
}

function makeDescription({carrier,primary,secondary,count,hasHoming,hasBurst,hasDot,hasPull,hasShield,hasPierce,hasFreeze,isPoison,isLight,effs=[],buffs=[]}){
  const elName=isPoison?'剧毒藤蔓':isLight?'耀光暗影':(ELEMENT_META[primary]?.label||'炽焰');
  const pair=secondary?`${elName}与${ELEMENT_META[secondary]?.label||secondary}`:elName;
  const cT=count>=5?'五道':count===3?'三道':count===2?'双道':'一道';
  const lead={projectile:`朝前方释放${cT}${pair}剑气`,beam:`挥出贯穿前方的${pair}射线`,orbit:`唤出环绕周身的${pair}飞剑阵`,meteor:`在目标区域唤落${pair}陨爆`,vortex:`在前方展开持续牵引的${pair}旋涡`,totem:`立起诱饵图腾并协同射出${pair}飞弹`,shield:`展开${pair}护盾并震击周围敌军`,dash:`向前疾闪突袭并释放${pair}斩爆`}[carrier]||`释放${pair}术式`;
  const ex=[];
  if(hasHoming)ex.push('追踪敌方');if(hasBurst)ex.push('命中后原地引爆');if(hasPull)ex.push('牵引聚怪');if(hasDot)ex.push('附加持续蚀伤');if(hasFreeze)ex.push('附带减速控制');if(hasPierce)ex.push('贯穿击退');if(hasShield)ex.push('回复护盾');
  for(const ef of effs)ex.push(`施加${ENEMY_EFFECT_LABELS[ef]||ef}`);
  if(buffs.length)ex.push(`赋予自身${buffs.map(k=>HERO_BUFF_SPECS[k]?.label||k).join('与')}`);
  return`${lead}${ex.length?'，'+ex.join('并'):''}。`;
}

function finalizeSpell({carrier,primary,secondary,count,trigger,effs,flags,pacing,tier,customName,isPoison,isLight,modeLabel,rawText='',buff='none',buffs,forbidden=false}){
  const safeTier=Math.max(1,Math.min(5,Math.floor(Number(tier)||2)));
  const ec=safeTier<=1&&['vortex','totem','shield','dash','buff','hex'].includes(carrier)?'meteor':carrier;
  const pace=OFFLINE_RUNE_SLOTS.pacings.find(p=>p.id===pacing)||OFFLINE_RUNE_SLOTS.pacings[1];
  const rawBuffs=Array.isArray(buffs)?buffs:(buff&&buff!=='none'?[buff]:[]);
  const optBuffs=safeTier>=2?normBuffs(rawBuffs,forbidden?5:3):[];
  const vEffs=safeTier>=2?(effs??(EFF_SET.has(trigger)?[trigger]:[])):[];
  const optDur=forbidden?30:(ec==='buff'?(optBuffs.length>=3?8:optBuffs.length===2?10:15):(optBuffs.length>=3?6:optBuffs.length===2?7:8));
  const effDur=forbidden?15:(vEffs.length>=3?4:5);
  const baseMana={projectile:24,beam:26,orbit:30,meteor:28,vortex:34,totem:32,shield:30,dash:28,buff:24,hex:26}[ec]||24;
  const extraMana=(count>=3?6:0)+(flags.hasBurst?4:0)+(flags.hasShield?4:0)+vEffs.length*5+(ec==='buff'?Math.max(0,optBuffs.length-1)*6:optBuffs.length*8);
  const manaCost=Math.round(clamp((baseMana+extraMana)*pace.manaScale,14,safeTier>=2?56:34));
  let cooldown=clamp(pace.cd+(ec==='vortex'||ec==='totem'?1.5:0)+(optBuffs.length>=2?2:0)+(vEffs.length>=2?1:0),3.5,14);
  if(!forbidden&&safeTier>=2){
    const bC=optBuffs.reduce((s,k)=>s+buffCostOf(k,optDur,false),0);
    const eC=ec==='hex'?0:vEffs.reduce((s,e)=>s+effCostOf(e,0.5,effDur,false),0);
    const need=bC+eC+(ec==='buff'?0:36)+(flags.hasShield?12:0)+(flags.hasBurst?14:0);
    if(manaCost*3.5+Math.max(0,cooldown-6)*8<need)cooldown=Math.min(20,Math.ceil(Math.max(6,6+(need-manaCost*3.5)/8)*2)/2);
  }
  const duration=safeTier<=1?(ec==='beam'?1:ec==='orbit'?3.5:2.8):(ec==='buff'?optDur:ec==='vortex'||ec==='totem'?4.5:ec==='orbit'?5:ec==='beam'?1:3.2);
  const el=safeEl(primary),subEl=secondary&&secondary!==el?safeEl(secondary):null;
  const source=buildSource({carrier:ec,el,subEl,tier:safeTier,count,effs:vEffs,optBuffs,optDur,effDur,...flags,manaCost,cooldown,duration,rawText,forbidden});
  const name=resolveName({carrier:ec,primary:el,secondary:subEl,trigger:trigger||vEffs[0]||'',count,isPoison,isLight,pacing,customName});
  const bName=(optBuffs.length?optBuffs:[pickBuff(rawText)]).map(k=>HERO_BUFF_SPECS[k]?.label||k).join('与');
  const hName=(vEffs.length?vEffs:[pickHex(rawText)]).map(k=>ENEMY_EFFECT_LABELS[k]||k).join('与');
  const description=ec==='buff'?`施放后获得持续${duration}秒的${bName}自身增益${vEffs.length?`，并对目标施加${hName}`:''}。`:ec==='hex'?`对前方敌人施加${hName}咒印${optBuffs.length?`并赋予自身${bName}`:''}。`:makeDescription({carrier:ec,primary:el,secondary:subEl,count,...flags,isPoison,isLight,effs:vEffs,buffs:optBuffs});
  return{spaceVersion:2,tier:safeTier,budgetVersion:2,...(forbidden?{forbidden:true}:{}),name,description,element:el,...(subEl?{fusionElements:[el,subEl]}:{}),manaCost,cooldown,duration,assumptions:[`0 Token ${modeLabel}确定性编译`,`载体：${CARRIER_NAME[ec]}`],source};
}

/** 从中文自然语言脑洞确定性编译合法法术（0 Token，纯前端）。 */
export function compileOfflineSpellFromText(text,{tier=2,forbidden=false}={}){
  const cleaned=String(text??'').trim();
  if(!cleaned)throw new Error('请输入法术描述，或展开下方「选标签拼魔法」');
  assertContentAllowed(cleaned,{field:'法术构思'});
  const{primary,secondary,isPoison,isLight}=pickElements(cleaned);
  const sc=scoreLex(cleaned,CARRIER_LEXICON),carrier=sc[0][1]>0?sc[0][0]:'projectile';
  const flags={hasHoming:TRIGGER_WORDS.homing.some(w=>cleaned.includes(w)),hasBurst:TRIGGER_WORDS.burst.some(w=>cleaned.includes(w)),hasDot:TRIGGER_WORDS.dot.some(w=>cleaned.includes(w))||isPoison,hasPull:TRIGGER_WORDS.pull.some(w=>cleaned.includes(w)),hasShield:TRIGGER_WORDS.shield.some(w=>cleaned.includes(w)),hasPierce:TRIGGER_WORDS.pierce.some(w=>cleaned.includes(w)),hasFreeze:TRIGGER_WORDS.freeze.some(w=>cleaned.includes(w))};
  const trigger=flags.hasBurst?'burst':flags.hasHoming?'homing':flags.hasPull?'pull':flags.hasShield?'shield':flags.hasDot?'dot':flags.hasPierce?'pierce':'burst';
  return finalizeSpell({carrier,primary,secondary,count:pickCount(cleaned),trigger,flags,pacing:pickPacing(cleaned),tier,isPoison,isLight,modeLabel:'意图编译',rawText:cleaned,forbidden:Boolean(forbidden)});
}

/** 从可视化标签槽位确定性拼装合法法术（兼容单选与多选：元素1-2、对敌效果1-3/增益0-3、自身增益0-3/禁忌0-5）。 */
export function compileOfflineSpellFromBlocks({carrier='projectile',element,elements,trigger,triggers,buff,buffs,pacing='balanced',tier=2,forbidden=false,customName=''}={}){
  if(customName)assertContentAllowed(customName,{field:'法术名称'});
  const isFb=Boolean(forbidden),vc=OFFLINE_RUNE_SLOTS.carriers.some(c=>c.id===carrier)?carrier:'projectile';
  const vp=OFFLINE_RUNE_SLOTS.pacings.some(p=>p.id===pacing)?pacing:'balanced';
  const els=normEls(Array.isArray(elements)?elements:[element??'fire'],['fire']);
  const trigOk=new Set(OFFLINE_RUNE_SLOTS.triggers.map(t=>t.id));
  const rawTrigs=(triggers!==undefined?(Array.isArray(triggers)?triggers:[triggers]):(trigger!==undefined?[trigger]:(vc==='buff'?[]:['burst']))).filter(t=>trigOk.has(t));
  const vTrigs=normTrigs(rawTrigs,3);if(!vTrigs.length&&vc!=='buff')vTrigs.push('burst');
  const vBuffs=normBuffs(Array.isArray(buffs)?buffs:(buff?[buff]:[]),isFb?5:3);
  const tSet=new Set(vTrigs),ve=els[0],subEl=els[1]||null;
  const flags={hasBurst:tSet.has('burst'),hasHoming:tSet.has('homing'),hasDot:tSet.has('dot'),hasPull:tSet.has('pull'),hasShield:tSet.has('shield'),hasPierce:tSet.has('pierce'),hasFreeze:ve==='ice'||subEl==='ice'};
  const count=vc==='orbit'?4:vc==='projectile'&&(vp!=='fast'||subEl)?(vp==='fast'?2:3):1;
  return finalizeSpell({carrier:vc,primary:ve,secondary:subEl,count,trigger:vTrigs[0]||'',effs:vTrigs.filter(t=>EFF_SET.has(t)),buffs:vBuffs,flags,pacing:vp,tier,customName,isPoison:false,isLight:false,modeLabel:'标签拼装',forbidden:isFb});
}
