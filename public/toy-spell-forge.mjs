import { checkToyInputSafety, isStaticToyMode } from './toy-bridge.mjs';
const { TOY_MAX_TOKENS, buildToySpellMessages, buildToyRepairMessages, extractSpellJson, detectUnsupportedSpellMechanic } = await import(
  import.meta.url.startsWith('file:') ? '../src/toy-spell-prompt.mjs' : '/shared/toy-spell-prompt.mjs'
);
const { checkContentGuard } = await import(
  import.meta.url.startsWith('file:') ? '../src/content-guard.mjs' : '/shared/content-guard.mjs'
);
const { HERO_BUFF_SPECS } = await import(
  import.meta.url.startsWith('file:') ? '../src/hero-buffs.mjs' : '/shared/hero-buffs.mjs'
);

/**
 * B 站 Toy `toy.llmChat` 真·AI 自由造法闭环：
 * 安全审核 → Round 1（直出 JSON）→ Worker QuickJS trial.mjs 试演 → 失败带摘要修复 1 轮（硬上限 2 轮）。
 * 任何失败均返回结构化中文提示与一键降级 0 Token 造法标记，不暴露厂商/Key/模型名。
 */

const ERROR_MESSAGES = {
  not_login: { message: '请先登录 B 站账号后再使用 AI 生成，也可直接点「快速本地生成」。', canFallbackOffline: true },
  no_credential: { message: 'AI 生成通道尚未配置，可先点「快速本地生成」。', canFallbackOffline: true },
  rate_limited: { message: '操作太频繁，请稍后再试，或先点「快速本地生成」。', canFallbackOffline: true },
  up_quota_exceeded: { message: '今日 AI 生成额度已用完，明日 0 点恢复；现在可点「快速本地生成」。', canFallbackOffline: true },
  content_rejected: { message: '输入或生成内容未通过安全检测，请调整为游戏内魔法描述后重试。', canFallbackOffline: true },
  unsupported_mechanic: { message: '当前法术工坊暂不支持该核心机制；可改用护盾盾反、暗影易伤、印记引爆或元素图腾等玩法。', canFallbackOffline: false },
  invalid_key: { message: 'AI 生成服务凭证暂不可用，请稍后重试或点「快速本地生成」。', canFallbackOffline: true },
  insufficient_quota: { message: 'AI 生成额度已耗尽，可先点「快速本地生成」。', canFallbackOffline: true },
  model_unavailable: { message: 'AI 生成服务暂不可用，请稍后重试或点「快速本地生成」。', canFallbackOffline: true },
  vendor_rate_limited: { message: 'AI 生成服务较忙（限流中），请稍后重试或先点「快速本地生成」。', canFallbackOffline: true },
  vendor_error: { message: 'AI 生成服务暂不可用，请稍后重试或点「快速本地生成」。', canFallbackOffline: true },
  bad_request: { message: '本次请求格式不合规，请精简描述后重试或点「快速本地生成」。', canFallbackOffline: true },
  safety_unavailable: { message: '安全检测暂不可用，本次未放行；请稍后重试或点「快速本地生成」。', canFallbackOffline: true },
  not_supported: { message: '当前环境暂不支持 AI 生成，可点「快速本地生成」。', canFallbackOffline: true },
  timeout: { message: 'AI 生成响应超时，请稍后重试，或点「快速本地生成」。', canFallbackOffline: true },
  invalid_output: { message: '两次自动校验仍未生成可用魔法，可简化描述再试，或直接点「快速本地生成」。', canFallbackOffline: true },
  unknown: { message: 'AI 生成暂时不可用，请稍后重试或点「快速本地生成」。', canFallbackOffline: true },
};

const OFFICIAL_LLM_CODES = new Set([
  'no_credential',
  'not_login',
  'rate_limited',
  'up_quota_exceeded',
  'content_rejected',
  'invalid_key',
  'insufficient_quota',
  'model_unavailable',
  'vendor_rate_limited',
  'vendor_error',
  'bad_request',
]);

/** 归一化 `toy.llmChat`（优先读取官方 `error.llmCode`）与安全检测的各类错误码，返回面向玩家的清晰中文提示。 */
export function mapToyLlmError(error) {
  if (!error) return { code: 'unknown', ...ERROR_MESSAGES.unknown };
  const llmCode = typeof error?.llmCode === 'string' ? error.llmCode.trim().toLowerCase() : '';
  if (llmCode && Object.hasOwn(ERROR_MESSAGES, llmCode)) {
    const entry = ERROR_MESSAGES[llmCode];
    return { code: llmCode, message: entry.message, canFallbackOffline: entry.canFallbackOffline };
  }
  const rawCode = String(error?.code ?? error?.errCode ?? error?.reason ?? error?.status ?? '').trim().toLowerCase();
  if (rawCode && Object.hasOwn(ERROR_MESSAGES, rawCode)) {
    const entry = ERROR_MESSAGES[rawCode];
    return { code: rawCode, message: entry.message, canFallbackOffline: entry.canFallbackOffline };
  }
  const rawMsg = String(error?.message ?? error ?? '').toLowerCase();
  const hay = `${llmCode} ${rawCode} ${rawMsg}`;
  let code = 'unknown';
  if (hay.includes('not_login') || hay.includes('not login') || hay.includes('unlogin') || hay.includes('未登录')) code = 'not_login';
  else if (hay.includes('no_credential') || hay.includes('no credential') || hay.includes('未配置')) code = 'no_credential';
  else if (hay.includes('insufficient_quota') || hay.includes('欠费') || hay.includes('余额不足')) code = 'insufficient_quota';
  else if (hay.includes('up_quota_exceeded') || hay.includes('quota_exceeded') || hay.includes('今日') || hay.includes('耗尽')) code = 'up_quota_exceeded';
  else if (hay.includes('vendor_rate_limited')) code = 'vendor_rate_limited';
  else if (hay.includes('307044') || hay.includes('rate_limit') || hay.includes('rate limit') || hay.includes('too many') || hay.includes('频繁')) code = 'rate_limited';
  else if (hay.includes('content_rejected') || hay.includes('rejected') || hay.includes('敏感') || hay.includes('违规') || hay.includes('未通过安全检测')) code = 'content_rejected';
  else if (hay.includes('invalid_key')) code = 'invalid_key';
  else if (hay.includes('model_unavailable')) code = 'model_unavailable';
  else if (hay.includes('vendor_error')) code = 'vendor_error';
  else if (hay.includes('bad_request')) code = 'bad_request';
  else if (hay.includes('safety_unavailable') || hay.includes('unavailable') || hay.includes('无法完成输入安全检测')) code = 'safety_unavailable';
  else if (hay.includes('not_supported') || hay.includes('not support') || hay.includes('不支持')) code = 'not_supported';
  else if (hay.includes('timeout') || hay.includes('超时') || hay.includes('failed to fetch') || hay.includes('networkerror') || hay.includes('load failed')) code = 'timeout';
  else if (hay.includes('invalid_output') || hay.includes('两轮试演')) code = 'invalid_output';
  else if (OFFICIAL_LLM_CODES.has(llmCode)) code = llmCode;
  const entry = ERROR_MESSAGES[code] || ERROR_MESSAGES.unknown;
  return { code, message: entry.message, canFallbackOffline: entry.canFallbackOffline };
}

export async function getToyLlmAvailability(toy = globalThis.window?.toy) {
  if (!toy || typeof toy.llmChat !== 'function') {
    return { available: false, code: 'not_supported', label: '当前环境未挂载 AI 接口，可使用快速本地生成与法术殿堂' };
  }
  if (typeof toy.isSupport === 'function') {
    try {
      const ok = await toy.isSupport('llmChat');
      if (!ok) return { available: false, code: 'not_supported', label: '当前环境暂未启用 AI 造法，可使用快速本地生成' };
    } catch {
      return { available: false, code: 'not_supported', label: '当前环境暂未启用 AI 造法，可使用快速本地生成' };
    }
  }
  return { available: true, code: 'ready', label: 'AI 自由造法就绪（繁忙时自动切快速本地生成）' };
}

function readLlmContent(response) {
  if (typeof response === 'string') return response;
  if (response?.code !== undefined && Number(response.code) !== 0) {
    throw Object.assign(new Error(response.message || response.msg || String(response.code)), { code: response.code });
  }
  if (response?.error) {
    throw Object.assign(new Error(typeof response.error === 'string' ? response.error : (response.error.message || 'AI 接口异常')), {
      code: response.error?.code || response.code,
    });
  }
  const content = response?.content
    ?? response?.text
    ?? response?.data?.content
    ?? response?.data?.text
    ?? response?.choices?.[0]?.message?.content
    ?? response?.data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw Object.assign(new Error('AI 返回内容为空'), { code: 'invalid_output' });
  }
  return content;
}

/** 将底层校验/沙箱报错转为面向玩家的简短中文原因（不含内部代码术语）。 */
export function formatForgeErrorReason(detail = '', errorCode = '') {
  const text = String(detail || '');
  if (/魔力预算|总作用超过/.test(text)) return '威力超出魔力预算';
  if (/未命中前方目标|偏离前方目标/.test(text)) return '弹体未命中前方目标';
  if (/未产生有效伤害|未造成有效/.test(text)) return '未产生有效伤害或效果';
  if (/ops 数组和 memory 对象|JSON|不是合法|缺少 step/.test(text)) return '脚本格式异常';
  if (/位移目标位置不可达|位移坐标无效|位移距离|最多位移/.test(text)) return '位移落点被挡或超距';
  if (/作用中心须在|位置超出范围|起点须在身边|光束起点超出|诱饵位置超出/.test(text)) return '施法位置超出射程';
  if (/状态每秒伤害|damage|超出范围|光束长度|速度.*12|不超过12|领域速度/.test(text)) return '参数超出允许范围';
  if (/重复|标记必须唯一|同时维持|同时最多/.test(text)) return '弹体或标记数量超限';
  if (/需要二阶|当前成长阶段尚不支持|未知原语|禁用标识符/.test(text)) return '包含当前阶段不支持的效果';
  if (/Random|Math\.random|Date\.now|performance\.now|JSON restore|reproduce|回放/i.test(text)) return '回放稳定性未通过';
  if (/timeout|timed out|interrupt|超时/i.test(text)) return '脚本执行超时';
  if (/undefined|null|TypeError|ReferenceError|SyntaxError|is not a function|props/i.test(text)) return '生成脚本运行出错';
  if (/expecting\s/i.test(text)) return '脚本语法错误';
  if (errorCode === 'invalid_output') return '自动校验未通过';
  return '';
}

const r2 = n => Math.round(n * 100) / 100;

function wrapStepEnsureMemory(source) {
  const src = String(source || '');
  if (!src.trim() || src.includes('__awOrig')) return null;
  if (/\bfunction\s+step\s*\(/.test(src)) {
    const renamed = src.replace(/\bfunction\s+step\s*\(/, 'function __awOrig(');
    return `function step(view,event,memory){const _m=memory&&typeof memory==='object'&&!Array.isArray(memory)?memory:{};\n${renamed}\nconst _r=__awOrig(view,event,_m);const _o=_r&&Array.isArray(_r.ops)?_r.ops:[];const _nm=_r&&_r.memory&&typeof _r.memory==='object'&&!Array.isArray(_r.memory)?_r.memory:_m;return {ops:_o,memory:_nm};}`;
  }
  return null;
}

/**
 * 确定性 0 Token 运行时安全规整壳：
 * - 零随机、零全局副作用，计数器全部写入 memory，保证 JSON restore 回放 100% 一致；
 * - 绝不包含禁用标识符，绝不在非 ops 对象字面量写 `type:` 键名，100% 通过 spell-share 静态校验。
 */
export function wrapStepWithSafeClamps(source, { tier = 2, preferDashShift = false, powerScale = 1, forbidden = false, alignAim = false } = {}) {
  const src = String(source || '');
  if (!src.trim() || src.includes('__awSafeOrig') || !/\bfunction\s+step\s*\(/.test(src)) return null;
  const baseBody = src.replace(/\bfunction\s+step\s*\(/, 'function __awSafeOrig(');
  const safeTier = Math.max(1, Math.min(5, Math.floor(Number(tier) || 2)));
  const maxRange = safeTier >= 2 ? 15.2 : 7.6;
  const maxRadius = safeTier >= 2 ? 5.6 : 2.8;
  const maxLife = safeTier >= 2 ? 11.5 : 7.5;
  const maxBolts = forbidden ? 60 : safeTier >= 2 ? 30 : 11;
  const maxDur = safeTier >= 2 ? 4 : 3.8;
  const maxBuffDur = forbidden ? 120 : 30;
  const buffSpecMap = Object.fromEntries(
    Object.entries(HERO_BUFF_SPECS).map(([k, s]) => [k, [s.min, forbidden ? s.fMax : s.max, s.def]]),
  );
  const ps = Math.max(0.45, Math.min(1, Number(powerScale) || 1));
  const dashFlag = preferDashShift ? 'true' : 'false';
  const tier2Ok = safeTier >= 2 ? 'true' : 'false';
  const aimFlag = alignAim ? 'true' : 'false';
  return `function step(view,event,memory){
${baseBody}
const _cl=(v,a,b,d)=>{const n=Number(v);return Number.isFinite(n)?Math.min(b,Math.max(a,n)):d;};
const _fin=v=>typeof v==='number'&&Number.isFinite(v);
const _els=['fire','wind','lightning','ice','plant','space','shadow'];
const _okEl=e=>_els.indexOf(e)>=0?e:'fire';
const _mIn=memory&&typeof memory==='object'&&!Array.isArray(memory)?memory:{};
const _vIn=view&&typeof view==='object'?Object.assign({fields:[],markers:[],decoys:[],bolts:[],enemies:[]},view):view;
const _raw=__awSafeOrig(_vIn,event,_mIn);
const _mOut=_raw&&_raw.memory&&typeof _raw.memory==='object'&&!Array.isArray(_raw.memory)?Object.assign({},_mIn,_raw.memory):Object.assign({},_mIn);
const _inOps=_raw&&Array.isArray(_raw.ops)?_raw.ops:[];
const _hero=view&&view.hero||{x:0,y:0};
const _hx=_fin(_hero.x)?_hero.x:0,_hy=_fin(_hero.y)?_hero.y:0;
const _aim=view&&view.aim||{x:1,y:0};
const _amx=_fin(_aim.x)?_aim.x:1,_amy=_fin(_aim.y)?_aim.y:0;
const _ad=Math.hypot(_amx,_amy)||1;
const _ux=_amx/_ad,_uy=_amy/_ad;
const _maxR=${maxRange},_maxRad=${maxRadius},_maxLife=${maxLife},_maxBolts=${maxBolts},_maxDur=${maxDur},_maxBuffDur=${maxBuffDur},_ps=${ps},_dashOnly=${dashFlag},_t2=${tier2Ok};
const _aa=${aimFlag};
const _bs=${JSON.stringify(buffSpecMap)};
const _usedTags=_mOut._awUsed&&typeof _mOut._awUsed==='object'&&!Array.isArray(_mOut._awUsed)?Object.assign(Object.create(null),_mOut._awUsed):Object.create(null);
const _tagMap=_mOut._awMap&&typeof _mOut._awMap==='object'&&!Array.isArray(_mOut._awMap)?Object.assign(Object.create(null),_mOut._awMap):Object.create(null);
const _bolts=view&&Array.isArray(view.bolts)?view.bolts:[];
let _live=_bolts.length;
for(let i=0;i<_bolts.length;i++){const bt=_bolts[i]&&_bolts[i].tag;if(typeof bt==='string'&&bt)_usedTags[bt]=1;}
let _seq=Number.isInteger(_mOut._awS)?_mOut._awS:0;
let _shifts=Number.isInteger(_mOut._awSh)?_mOut._awSh:0;
let _mk=Number.isInteger(_mOut._awMk)?_mOut._awMk:0;
let _rem=_fin(view&&view.remainingPower)?Math.max(0,view.remainingPower):999;
let _tagMapN=Object.keys(_tagMap).length;
let _usedN=Object.keys(_usedTags).length;
const _recTag=t=>{if(_usedN<64&&!_usedTags[t]){_usedTags[t]=1;_usedN++;}else _usedTags[t]=1;};
const _nextTag=p=>{let t;do{_seq++;t=p+_seq;}while(_usedTags[t]);_recTag(t);return t;};
const _pullPt=(tx,ty,cap)=>{const dx=tx-_hx,dy=ty-_hy,d=Math.hypot(dx,dy);if(d<=cap)return {x:tx,y:ty};return {x:_hx+dx/d*cap,y:_hy+dy/d*cap};};
const _absPt=(tx,ty,cap)=>{if(_isHitPt(tx,ty))return {x:tx,y:ty};const dHero=Math.hypot(tx-_hx,ty-_hy);if(dHero>cap&&Math.hypot(tx,ty)<=cap+0.6){return _pullPt(_hx+tx,_hy+ty,cap);}return _pullPt(tx,ty,cap);};
const _isHitPt=(tx,ty)=>{if(!event||event.type!=='impact'||!Array.isArray(event.hits))return false;for(let k=0;k<event.hits.length;k++){const h=event.hits[k];if(h&&Math.hypot((h.x||0)-tx,(h.y||0)-ty)<0.15)return true;}return false;};
const _out=[];
const _t2Set={field:1,status:1,push:1,decoy:1,shield:1,shift:1,buff:1};
const _cost=(kind,o)=>{
  if(kind==='projectile')return (o.damage||1)*(o.pierce?1.6:1);
  if(kind==='burst')return (o.damage||1)*(1+(o.radius||1)*0.6)+Math.abs(o.impulse||0)*(1+(o.radius||1)*0.4)*2.5;
  if(kind==='beam'){const x1=o.x1!==undefined?o.x1:_hx,y1=o.y1!==undefined?o.y1:_hy;const len=Math.max(0.2,Math.hypot((o.x2||_hx)-x1,(o.y2||_hy)-y1));return (o.damage||1)*(1+len*0.06+(o.width||0.25)*0.6)+Math.abs(o.push||0)*1.5;}
  if(kind==='field')return (o.damage||1)*(o.duration||1)*(1+(o.radius||1)*0.5)*(1+(o.pull||0)*0.25);
  if(kind==='status')return o.consume===true?1:(o.damage||0.5)*(o.duration||1);
  if(kind==='push')return (o.force||0.2)<=0.6?(o.force||0.2)*0.8:(o.force||0.2)*2;
  if(kind==='shield')return (o.amount||1)*0.8;
  if(kind==='decoy')return 6+Math.max(0,(o.radius||0.3)-0.3)*6;
  if(kind==='shift')return 4+Math.hypot((o.x||_hx)-_hx,(o.y||_hy)-_hy)*0.8;
  return 0;
};
let _estCount=0,_estTotal=0;
const _nowT=_fin(view&&view.time)?view.time:0;
for(let j=0;j<_inOps.length&&j<20;j++){
  const s=_inOps[j];if(!s||typeof s!=='object')continue;
  const sk=s['type'];if(typeof sk!=='string'||(!_t2&&_t2Set[sk]))continue;
  if(sk==='field'&&typeof s.tag==='string'&&typeof _mOut['_awF_'+s.tag]==='number'&&_nowT<_mOut['_awF_'+s.tag])continue;
  const ec=_cost(sk,s);
  if(ec>0){_estCount++;_estTotal+=ec;}
}
const _psStep=(_estCount>=2&&_rem>=6&&_estTotal>_rem)?Math.max(0.5,Math.min(_ps,(_rem/_estTotal)*0.92)):_ps;
const _fitCost=(kind,o,budget,allowMin)=>{
  let c=_cost(kind,o);
  if(c<=budget+0.001)return o;
  if(c<=0||budget<1.2)return null;
  for(let pass=0;pass<2;pass++){
    const f=Math.max(0.3,Math.min(0.95,(budget/c)*0.92));
    if(kind==='projectile'||kind==='beam'){o.damage=_cl(Math.round(o.damage*f*10)/10,1,14,1);if(kind==='beam'&&Math.abs(o.push||0)>0)o.push=_cl(Math.round(o.push*f*10)/10,-2,2,0);}
    else if(kind==='burst'){o.damage=_cl(Math.round(o.damage*f*10)/10,1,18,1);if(o.radius>1.2)o.radius=_cl(Math.round(o.radius*0.85*10)/10,0.3,_maxRad,1.2);if(Math.abs(o.impulse||0)>0)o.impulse=_cl(Math.round(o.impulse*f*10)/10,-3,3,0);}
    else if(kind==='field'){o.damage=_cl(Math.round(o.damage*f*10)/10,1,5,1);if(o.duration>1.2)o.duration=_cl(Math.round(o.duration*0.85*10)/10,0.5,_maxDur,1.2);if(o.radius>1.2)o.radius=_cl(Math.round(o.radius*0.85*10)/10,0.3,_maxRad,1.2);if(o.pull>0.5)o.pull=_cl(Math.round(o.pull*0.75*10)/10,0,4,0);}
    else if(kind==='shield'){o.amount=_cl(Math.round(o.amount*f*10)/10,1,30,1);}
    else if(kind==='status'&&o.consume!==true){o.damage=_cl(Math.round(o.damage*f*10)/10,0.1,5,0.5);}
    else if(kind==='push'){o.force=_cl(Math.round(o.force*f*10)/10,0.2,3,0.4);}
    else if(kind==='decoy'){o.radius=0.3;}
    c=_cost(kind,o);
    if(c<=budget+0.001)return o;
  }
  if(allowMin){
    if(kind==='field'){o.damage=1;o.duration=Math.min(o.duration||1.5,1.5);o.radius=Math.min(o.radius||1.2,1.2);o.pull=Math.min(o.pull||0,0.5);}
    else if(kind==='burst'){o.damage=Math.min(o.damage||4,4);o.radius=Math.min(o.radius||1.2,1.2);o.impulse=0;}
    else if(kind==='projectile'){o.damage=Math.min(o.damage||3,3);o.pierce=false;}
    else if(kind==='beam'){o.damage=Math.min(o.damage||3,3);o.push=0;o.width=0.2;}
    else if(kind==='shield'){o.amount=Math.min(o.amount||6,6);}
    if(_cost(kind,o)<=budget+0.001)return o;
  }
  return null;
};
let _cx=_hx,_cy=_hy;
let _firstMk=null,_hasEff=false;
for(let i=0;i<_inOps.length&&_out.length<20;i++){
  const srcOp=_inOps[i];
  if(!srcOp||typeof srcOp!=='object')continue;
  const k=srcOp['type'];
  if(typeof k!=='string')continue;
  if(!_t2&&_t2Set[k])continue;
  const o=Object.assign({},srcOp);
  if(k==='projectile'){
    if(_live>=_maxBolts)continue;
    let tg=o.tag;
    if(typeof tg==='number')tg='p'+tg;
    const origTg=(typeof tg==='string'&&tg&&tg.length<=32)?tg:'';
    if(!origTg||_usedTags[origTg]){
      tg=_nextTag('ap');
      if(origTg&&_tagMapN<32){if(!_tagMap[origTg])_tagMapN++;_tagMap[origTg]=tg;}
    }else _recTag(tg);
    o.tag=tg;
    if(o.x!==undefined||o.y!==undefined){
      const px=_fin(o.x)?o.x:_hx,py=_fin(o.y)?o.y:_hy;
      if(!_isHitPt(px,py)){const q=_pullPt(px,py,_maxR-0.4);o.x=q.x;o.y=q.y;}
    }else{
      let dx=_fin(o.dx)?o.dx:0,dy=_fin(o.dy)?o.dy:0;
      const hd=Math.hypot(dx,dy);if(hd>2.35){dx=dx/hd*2.35;dy=dy/hd*2.35;}
      o.dx=dx;o.dy=dy;
    }
    let vx=_fin(o.vx)?o.vx:_ux*9,vy=_fin(o.vy)?o.vy:_uy*9;
    if(_aa&&Math.abs(vy)<1e-6&&vx>0&&o.x===undefined&&o.y===undefined&&!(Math.abs(o.dx||0)>0.01)&&!(Math.abs(o.dy||0)>0.01)&&Math.hypot(_ux-1,_uy)>0.25){
      const sp0=vx;vx=_ux*sp0;vy=_uy*sp0;
    }
    const sp=Math.hypot(vx,vy);if(sp>11.6){vx=vx/sp*11.6;vy=vy/sp*11.6;}
    o.vx=vx;o.vy=vy;
    if(o.vz!==undefined)o.vz=_cl(o.vz,-11.5,11.5,0);
    if(o.z!==undefined){o.z=_cl(o.z,0,2.8,0.8);if(o.vz!==undefined&&o.vz<-5)o.vz=-5;}
    if(o.worldZ!==undefined)o.worldZ=_cl(o.worldZ,-19,31,0);
    if(o.gravity!==undefined)o.gravity=_cl(o.gravity,0,19.5,0);
    o.damage=_cl(o.damage*_psStep,1,14,6);
    o.life=_cl(o.life,0.25,_maxLife,2);
    o.radius=_cl(o.radius,0.1,0.4,0.2);
    o.element=_okEl(o.element);
    if(o.collision!==undefined&&o.collision!=='targets'&&o.collision!=='ground')o.collision='targets';
    if(o.collision==='ground'&&!(o.gravity>0.1))o.collision='targets';
    const fitted=_fitCost(k,o,_rem,_out.length===0);if(!fitted)continue;
    _rem-=_cost(k,fitted);_live++;_hasEff=true;_out.push(fitted);
  }else if(k==='steer'){
    if(typeof o.tag==='number')o.tag='p'+o.tag;
    if(typeof o.tag==='string'&&_tagMap[o.tag])o.tag=_tagMap[o.tag];
    if(typeof o.tag!=='string'||!o.tag||!_usedTags[o.tag])continue;
    let vx=_fin(o.vx)?o.vx:0,vy=_fin(o.vy)?o.vy:0;
    if(_aa){
      const sb=_bolts.find(p=>p&&p.tag===o.tag);
      const e0=view&&Array.isArray(view.enemies)?view.enemies.find(e=>e&&e.hp>0):null;
      if(sb&&e0){
        const edx=e0.x-sb.x,edy=e0.y-sb.y,ed=Math.hypot(edx,edy)||1;
        vx=vx*0.6+(edx/ed)*5.2;
        vy=vy*0.6+(edy/ed)*5.2;
      }
    }
    const sp=Math.hypot(vx,vy);if(sp>11.6){vx=vx/sp*11.6;vy=vy/sp*11.6;}
    o.vx=vx;o.vy=vy;if(o.vz!==undefined)o.vz=_cl(o.vz,-11.5,11.5,0);
    _out.push(o);
  }else if(k==='despawn'){
    if(typeof o.tag==='number')o.tag='p'+o.tag;
    if(typeof o.tag==='string'&&_tagMap[o.tag])o.tag=_tagMap[o.tag];
    if(typeof o.tag!=='string'||!o.tag)continue;
    _out.push(o);
  }else if(k==='marker'){
    if(_mk>=11)continue;
    let tg=o.tag;if(typeof tg==='number')tg='m'+tg;
    if(typeof tg!=='string'||!tg||tg.length>32)tg=_nextTag('am');
    o.tag=tg;
    const q=_absPt(_fin(o.x)?o.x:_hx,_fin(o.y)?o.y:_hy,_maxR-0.4);
    o.x=q.x;o.y=q.y;o.radius=_cl(o.radius,0.1,_maxRad,0.5);o.duration=_cl(o.duration,0.1,15.5,1);o.element=_okEl(o.element);
    if(!_firstMk)_firstMk=o;
    _mk++;_out.push(o);
  }else if(k==='burst'){
    const bx=_fin(o.x)?o.x:_hx+_ux*2,by=_fin(o.y)?o.y:_hy+_uy*2;
    if(!_isHitPt(bx,by)){const q=_absPt(bx,by,_maxR-0.4);o.x=q.x;o.y=q.y;}
    o.radius=_cl(o.radius,0.3,_maxRad,1.6);
    o.damage=_cl(o.damage*_psStep,1,18,8);
    if(o.impulse!==undefined)o.impulse=_cl(o.impulse,-3,3,0);
    o.element=_okEl(o.element);
    const fitted=_fitCost(k,o,_rem,_out.length===0);if(!fitted)continue;
    _rem-=_cost(k,fitted);_out.push(fitted);
  }else if(k==='field'){
    const hasTag=typeof o.tag==='string'&&o.tag.length>0&&o.tag.length<=32;
    const isUpd=hasTag&&typeof _mOut['_awF_'+o.tag]==='number'&&_nowT<_mOut['_awF_'+o.tag];
    const fx=_fin(o.x)?o.x:_hx+_ux*3,fy=_fin(o.y)?o.y:_hy+_uy*3;
    if(!_isHitPt(fx,fy)){const q=_absPt(fx,fy,_maxR-0.4);o.x=q.x;o.y=q.y;}
    if(o.vx!==undefined||o.vy!==undefined){
      let vx=_fin(o.vx)?o.vx:0,vy=_fin(o.vy)?o.vy:0;
      const sp=Math.hypot(vx,vy);if(sp>9.5){vx=vx/sp*9.5;vy=vy/sp*9.5;}
      o.vx=vx;o.vy=vy;
    }
    if(o.pull!==undefined)o.pull=_cl(o.pull,0,4,0);
    o.radius=_cl(o.radius,0.3,_maxRad,2);
    o.damage=_cl(o.damage*_psStep,1,5,2.5);
    o.duration=_cl(o.duration,0.5,_maxDur,2.5);
    o.element=_okEl(o.element);
    if(isUpd){_out.push(o);continue;}
    const fitted=_fitCost(k,o,_rem,_out.length===0);if(!fitted)continue;
    _rem-=_cost(k,fitted);if(hasTag)_mOut['_awF_'+o.tag]=_nowT+fitted.duration-0.05;_out.push(fitted);
  }else if(k==='beam'){
    let x1=_fin(o.x1)?o.x1:_cx,y1=_fin(o.y1)?o.y1:_cy;
    let x2=_fin(o.x2)?o.x2:x1+_ux*8,y2=_fin(o.y2)?o.y2:y1+_uy*8;
    const relOrigin=o.x1!==undefined&&o.y1!==undefined&&Math.hypot(x1-_cx,y1-_cy)>2.5&&Math.hypot(x1,y1)<=8.5;
    if(relOrigin){x1=_cx+x1;y1=_cy+y1;if(Math.hypot(x2-_cx,y2-_cy)>_maxR&&Math.hypot(x2,y2)<=16.5){x2=_cx+x2;y2=_cy+y2;}}
    else if(Math.hypot(x2-_cx,y2-_cy)>_maxR&&Math.hypot(x2,y2)<=16.5){x2=_cx+x2;y2=_cy+y2;}
    const d1=Math.hypot(x1-_cx,y1-_cy);if(d1>2.3){x1=_cx+(x1-_cx)/d1*2.3;y1=_cy+(y1-_cy)/d1*2.3;}
    if(o.x1!==undefined||o.y1!==undefined){o.x1=x1;o.y1=y1;}
    let dx=x2-x1,dy=y2-y1,len=Math.hypot(dx,dy);
    if(len<0.25){x2=x1+_ux*3;y2=y1+_uy*3;}
    else if(len>_maxR-0.4){const s=(_maxR-0.4)/len;x2=x1+dx*s;y2=y1+dy*s;}
    o.x2=x2;o.y2=y2;
    o.width=_cl(o.width,0.15,0.8,0.25);
    o.damage=_cl(o.damage*_psStep,1,14,8);
    if(o.push!==undefined)o.push=_cl(o.push,-2,2,0);
    o.element=_okEl(o.element);
    const fitted=_fitCost(k,o,_rem,_out.length===0);if(!fitted)continue;
    _rem-=_cost(k,fitted);_out.push(fitted);
  }else if(k==='shift'){
    if(_shifts>=2)continue;
    const rawSx=_fin(o.x)?o.x:_hx+_ux*3,rawSy=_fin(o.y)?o.y:_hy+_uy*3;
    let sx=rawSx,sy=rawSy;
    if(Math.hypot(sx-_hx,sy-_hy)>6&&Math.hypot(rawSx,rawSy)<=6.6){sx=_hx+rawSx;sy=_hy+rawSy;}
    let dx=sx-_hx,dy=sy-_hy,d=Math.hypot(dx,dy);
    if(d<0.05){dx=_ux;dy=_uy;d=1;}
    const td=_cl(d,0.6,5.6,3);
    o.x=_hx+dx/d*td;o.y=_hy+dy/d*td;
    if(_dashOnly||o.mode==='dash')o.mode='dash';
    const fitted=_fitCost(k,o,_rem,_out.length===0);if(!fitted)continue;
    _rem-=_cost(k,fitted);_shifts++;_cx=fitted.x;_cy=fitted.y;_out.push(fitted);
  }else if(k==='status'){
    if(typeof o.targetId!=='string'||!o.targetId)continue;
    if(typeof o.key!=='string'||!o.key.trim())o.key='st1';
    o.key=o.key.trim().slice(0,32);
    if(o.label!==undefined){if(typeof o.label!=='string'||!o.label.trim())delete o.label;else o.label=o.label.trim().slice(0,32);}
    o.element=_okEl(o.element);
    if(o.consume!==true){
      if(o.effect)o.damage=_cl(o.damage*_psStep,0,5,0);
      else o.damage=_cl(o.damage*_psStep,0.1,5,0.5);
      o.duration=_cl(o.duration,0.1,8,2.5);
    }
    const fitted=_fitCost(k,o,_rem);if(!fitted)continue;
    _rem-=_cost(k,fitted);_out.push(fitted);
  }else if(k==='push'){
    if(typeof o.targetId!=='string'||!o.targetId)continue;
    let dx=_fin(o.dx)?o.dx:_ux,dy=_fin(o.dy)?o.dy:_uy;
    if(Math.hypot(dx,dy)<0.05){dx=_ux;dy=_uy;}
    o.dx=dx;o.dy=dy;o.force=_cl(o.force,0.2,3,0.8);
    const fitted=_fitCost(k,o,_rem);if(!fitted)continue;
    _rem-=_cost(k,fitted);_out.push(fitted);
  }else if(k==='decoy'){
    const q=_absPt(_fin(o.x)?o.x:_hx+_ux*2,_fin(o.y)?o.y:_hy+_uy*2,_maxR-0.4);
    o.x=q.x;o.y=q.y;o.duration=_cl(o.duration,2,8,5);o.radius=_cl(o.radius,0.3,1.2,0.5);o.element=_okEl(o.element);
    const fitted=_fitCost(k,o,_rem,_out.length===0);if(!fitted)continue;
    _rem-=_cost(k,fitted);_out.push(fitted);
  }else if(k==='shield'){
    o.amount=_cl(o.amount*_psStep,1,30,12);o.duration=_cl(o.duration,0.5,6,3);
    const fitted=_fitCost(k,o,_rem,_out.length===0);if(!fitted)continue;
    _rem-=_cost(k,fitted);_out.push(fitted);
  }else if(k==='buff'){
    const sp=_bs[o.kind];if(!sp)continue;
    if(o.amount!==undefined)o.amount=_cl(o.amount,sp[0],sp[1],sp[2]);
    o.duration=_cl(o.duration,0.5,_maxBuffDur,12);
    if(o.element!==undefined)o.element=_okEl(o.element);
    _out.push(o);
  }else if(k==='end'){
    if(_aa&&event&&event.type==='cast'&&(_out.length>0||_inOps.length>1))continue;
    _out.push(o);
  }
}
if(_aa&&event&&event.type==='cast'&&!_hasEff&&_firstMk&&!_out.some(x=>{const t=x['type'];return t==='burst'||t==='field'||t==='beam'||t==='projectile'||t==='shield'||t==='buff'||t==='shift'||t==='decoy'||t==='status'||t==='push';})){
  if(_t2){
    const mf={type:'field',tag:'awmf',x:_firstMk.x,y:_firstMk.y,radius:_cl(_firstMk.radius,1,2.8,2),damage:2.5,duration:_cl(_firstMk.duration,1.5,_maxDur,3),pull:0.8,element:_okEl(_firstMk.element)};
    const fmf=_fitCost('field',mf,_rem,true);if(fmf){_rem-=_cost('field',fmf);_mOut['_awF_awmf']=_nowT+fmf.duration-0.05;_out.push(fmf);}
  }else{
    const mb={type:'burst',x:_firstMk.x,y:_firstMk.y,radius:_cl(_firstMk.radius,0.8,_maxRad,1.8),damage:8,element:_okEl(_firstMk.element),impulse:-0.8};
    const fmb=_fitCost('burst',mb,_rem,true);if(fmb){_rem-=_cost('burst',fmb);_out.push(fmb);}
  }
}
const _usedKeys=Object.keys(_usedTags).slice(-48);
const _uSave={};for(let ui=0;ui<_usedKeys.length;ui++)_uSave[_usedKeys[ui]]=1;
_mOut._awUsed=_uSave;
if(_tagMapN>0){const _mSave={};const _mkList=Object.keys(_tagMap).slice(-32);for(let mi=0;mi<_mkList.length;mi++)_mSave[_mkList[mi]]=_tagMap[_mkList[mi]];_mOut._awMap=_mSave;}
_mOut._awS=_seq;_mOut._awSh=_shifts;_mOut._awMk=_mk;
return {ops:_out,memory:_mOut};
}`;
}

function patchStatusDamage(source) {
  let changed = false;
  const patched = String(source || '').replace(/\{[^{}]*\btype\s*:\s*['"]status['"][^{}]*\}/g, obj => {
    if (/\bconsume\s*:\s*true\b/.test(obj)) return obj;
    if (/\bdamage\s*:\s*(-?\d+(?:\.\d+)?)/.test(obj)) {
      return obj.replace(/\bdamage\s*:\s*(-?\d+(?:\.\d+)?)/, (m, val) => {
        const n = Number(val);
        if (!Number.isFinite(n) || n < 0.1) { changed = true; return 'damage:0.5'; }
        if (n > 5) { changed = true; return 'damage:5'; }
        return m;
      });
    }
    changed = true;
    return obj.replace(/(\btype\s*:\s*['"]status['"]\s*,?)/, '$1damage:0.5,');
  });
  return changed ? patched : null;
}

function patchNumericBounds(source, errorText, tier, forbidden = false) {
  let next = String(source || '');
  const maxRange = tier >= 2 ? 15.5 : 7.5;
  const maxRadius = tier >= 2 ? 5.8 : 2.9;
  const maxLife = tier >= 2 ? 11.5 : 7.5;
  if (/强度超出范围|增益持续时间超出范围/.test(errorText)) {
    const maxBuffDur = forbidden ? 120 : 30;
    next = next.replace(/\{[^{}]*\btype\s*:\s*['"]buff['"][^{}]*\}/g, obj => {
      let out = obj;
      const kindM = /\bkind\s*:\s*['"]([a-zA-Z]+)['"]/.exec(out);
      const spec = kindM ? HERO_BUFF_SPECS[kindM[1]] : null;
      if (spec) {
        const hi = forbidden ? spec.fMax : spec.max;
        out = out.replace(/\bamount\s*:\s*(-?\d+(?:\.\d+)?)/, (m, v) => {
          const n = Number(v);
          if (!Number.isFinite(n)) return `amount:${spec.def}`;
          if (n > hi) return `amount:${hi}`;
          if (n < spec.min) return `amount:${spec.min}`;
          return m;
        });
      }
      out = out.replace(/\bduration\s*:\s*(-?\d+(?:\.\d+)?)/, (m, v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return 'duration:12';
        if (n > maxBuffDur) return `duration:${maxBuffDur}`;
        if (n < 0.5) return 'duration:0.5';
        return m;
      });
      return out;
    });
  }
  if (/光束长度/.test(errorText)) {
    next = next.replace(/\*\s*(?:1[6-9]|2\d)(?:\.\d+)?\b/g, `*${maxRange}`);
    if (tier < 2) next = next.replace(/\*\s*(?:[89]|1[0-5])(?:\.\d+)?\b/g, `*${maxRange}`);
  }
  if (/速度不超过12|速度.*12|速度无效/.test(errorText)) {
    next = next.replace(/(\b(?:vx|vy|vz)\s*:\s*[^,}\n]*?\*\s*)(1[2-9](?:\.\d+)?|[2-9]\d(?:\.\d+)?)/g, '$111.5');
    next = next.replace(/(\b(?:vx|vy|vz)\s*:\s*)(-?)(1[2-9](?:\.\d+)?|[2-9]\d(?:\.\d+)?)/g, '$1$211.5');
  }
  if (/弹体伤害超出范围/.test(errorText)) {
    next = next.replace(/\{[^{}]*\btype\s*:\s*['"]projectile['"][^{}]*\}/g, obj =>
      obj.replace(/\bdamage\s*:\s*(\d+(?:\.\d+)?)/, (m, v) => Number(v) > 14 ? 'damage:14' : Number(v) < 1 ? 'damage:1' : m));
  }
  if (/爆发伤害超出范围/.test(errorText)) {
    next = next.replace(/\{[^{}]*\btype\s*:\s*['"]burst['"][^{}]*\}/g, obj =>
      obj.replace(/\bdamage\s*:\s*(\d+(?:\.\d+)?)/, (m, v) => Number(v) > 18 ? 'damage:18' : Number(v) < 1 ? 'damage:1' : m));
  }
  if (/区域每秒伤害超出范围/.test(errorText)) {
    next = next.replace(/\{[^{}]*\btype\s*:\s*['"]field['"][^{}]*\}/g, obj =>
      obj.replace(/\bdamage\s*:\s*(\d+(?:\.\d+)?)/, (m, v) => Number(v) > 5 ? 'damage:5' : Number(v) < 1 ? 'damage:1' : m));
  }
  if (/区域持续超出范围/.test(errorText)) {
    const maxFieldDur = tier >= 2 ? 4 : 3.8;
    next = next.replace(/\{[^{}]*\btype\s*:\s*['"]field['"][^{}]*\}/g, obj =>
      obj.replace(/\bduration\s*:\s*(\d+(?:\.\d+)?)/, (m, v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return m;
        if (n > maxFieldDur) return `duration:${maxFieldDur}`;
        if (n < 0.5) return 'duration:0.5';
        return m;
      }));
  }
  if (/作用半径超出范围|标记半径超出范围/.test(errorText)) {
    next = next.replace(/\bradius\s*:\s*(\d+(?:\.\d+)?)/g, (m, v) => Number(v) > maxRadius ? `radius:${maxRadius}` : m);
  }
  if (/弹体持续超出范围/.test(errorText)) {
    next = next.replace(/\blife\s*:\s*(\d+(?:\.\d+)?)/g, (m, v) => Number(v) > maxLife ? `life:${maxLife}` : m);
  }
  if (/护盾超出范围/.test(errorText)) {
    next = next.replace(/\bamount\s*:\s*(\d+(?:\.\d+)?)/g, (m, v) => Number(v) > 30 ? 'amount:30' : Number(v) < 1 ? 'amount:1' : m);
  }
  return next !== source ? next : null;
}

function scaleDownSourcePower(source, factor = 0.78) {
  let changed = false;
  const scaleProp = (obj, prop, min, max = Infinity) => obj.replace(
    new RegExp(`(\\b${prop}\\s*:\\s*)(\\d+(?:\\.\\d+)?)`),
    (m, prefix, raw) => {
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= min) return m;
      const next = Math.max(min, Math.min(max, r2(n * factor)));
      if (next === n) return m;
      changed = true;
      return `${prefix}${next}`;
    },
  );
  const patched = String(source || '').replace(/\{[^{}]*\btype\s*:\s*['"](field|burst|projectile|beam|shield)['"][^{}]*\}/g, (obj, kind) => {
    let out = obj;
    if (kind === 'field') {
      out = scaleProp(out, 'damage', 1.2, 5);
      out = scaleProp(out, 'radius', 1.0, 6);
      out = scaleProp(out, 'duration', 1.2, 4);
      out = scaleProp(out, 'pull', 0.4, 4);
    } else if (kind === 'burst') {
      out = scaleProp(out, 'damage', 3, 18);
      out = scaleProp(out, 'radius', 1.2, 6);
      out = scaleProp(out, 'impulse', 0.3, 3);
    } else if (kind === 'projectile') {
      out = scaleProp(out, 'damage', 3, 14);
    } else if (kind === 'beam') {
      out = scaleProp(out, 'damage', 3, 14);
    } else if (kind === 'shield') {
      out = scaleProp(out, 'amount', 6, 30);
    }
    return out;
  });
  return changed ? patched : null;
}

/** 0 Token 语法微修：把对象字面量内误写的 `key=val` 修回 `key:val`（如 `{type:'burst',x=h.x,y=h.y}`）。 */
function patchObjectAssignSyntax(source) {
  let changed = false;
  const patched = String(source || '').replace(/\{(?:[^{}]|\{[^{}]*\})*\}/g, block => {
    if (!/\btype\s*:\s*['"]/.test(block)) return block;
    const fixed = block.replace(/([{,]\s*[A-Za-z_$][\w$]*)\s*=(?!=)/g, (m, keyPart) => {
      changed = true;
      return `${keyPart}:`;
    });
    return fixed;
  });
  return changed ? patched : null;
}

const RESERVED_JS_IDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'return', 'const', 'let', 'var', 'function',
  'true', 'false', 'null', 'undefined', 'new', 'this', 'typeof', 'void', 'in', 'of',
  'break', 'continue', 'switch', 'case', 'default', 'try', 'catch', 'finally', 'throw',
  'view', 'event', 'memory', 'Math', 'Number', 'String', 'Array', 'Object', 'Boolean',
]);

/** 0 Token 补全严格模式下漏写的变量声明（如 `;a=view.aim` 或 `tick` 裸用 `a`/`h`）。 */
function patchUndeclaredVar(source, errorText) {
  const match = /['"]?([A-Za-z_$][\w$]*)['"]?\s+is not defined/.exec(String(errorText || ''));
  if (!match) return null;
  const id = match[1];
  if (!id || RESERVED_JS_IDS.has(id)) return null;
  const src = String(source || '');
  const assignRe = new RegExp(`([;{}()\\s])(${id})\\s*=(?!=)`, 'g');
  let bareChanged = false;
  const fixedAssign = src.replace(assignRe, (full, p1, p2, offset) => {
    const before = src.slice(Math.max(0, offset - 12), offset + p1.length);
    if (/\b(?:const|let|var)\s+$/.test(before)) return full;
    if (p1 === '(' || p1 === '{') return full;
    bareChanged = true;
    return `${p1}let ${p2}=`;
  });
  if (bareChanged) return fixedAssign;
  if (id === 'a' || id === 'h') {
    const fnRe = /(function\s+(?:__awSafeOrig|step)\s*\(\s*([A-Za-z_$][\w$]*)\s*,[^)]*\)\s*\{)/;
    const fnMatch = fnRe.exec(src);
    if (fnMatch) {
      const vp = fnMatch[2] || 'view';
      const decl = id === 'a' ? `const a=${vp}.aim;` : `const h=${vp}.hero;`;
      return src.replace(fnRe, `$1${decl}`);
    }
  }
  return null;
}

/** 0 Token 降阶改写 T1 法术中误混入的二阶原语：field 转同元素 burst，删去其余二阶原语并在 cast 无输出时补一发爆发。 */
function downgradeTier2OpsForT1(source, fallbackElement = 'fire') {
  const src = String(source || '');
  const validEls = new Set(['fire', 'wind', 'lightning', 'ice', 'plant', 'space', 'shadow']);
  const el = validEls.has(String(fallbackElement || '').toLowerCase()) ? String(fallbackElement).toLowerCase() : 'fire';
  let changed = false;
  let downgraded = false;

  // 1. 将 field 原地降级为 burst（保留 x,y,element，聚怪保留负 impulse，无偏移的 hero 坐标改指 target）
  let fixed = src.replace(/\{[^{}]*\btype\s*:\s*['"]field['"][^{}]*\}/g, obj => {
    const xM = /\bx\s*:\s*([^,}]+)/.exec(obj);
    const yM = /\by\s*:\s*([^,}]+)/.exec(obj);
    const rM = /\bradius\s*:\s*(\d+(?:\.\d+)?)/.exec(obj);
    const dM = /\bdamage\s*:\s*(\d+(?:\.\d+)?)/.exec(obj);
    const pM = /\bpull\s*:\s*(\d+(?:\.\d+)?)/.exec(obj);
    const eM = /\belement\s*:\s*['"]([a-z]+)['"]/i.exec(obj);
    let xExpr = xM ? xM[1].trim() : 'view.target.x';
    let yExpr = yM ? yM[1].trim() : 'view.target.y';
    if (/^(?:view|v)\.hero\.x$/.test(xExpr) && /^(?:view|v)\.hero\.y$/.test(yExpr)) {
      const vp = xExpr.startsWith('v.') ? 'v' : 'view';
      xExpr = `${vp}.target.x`;
      yExpr = `${vp}.target.y`;
    }
    const radius = Math.min(2.8, Math.max(0.3, rM ? Number(rM[1]) : 2));
    const dmg = Math.min(12, Math.max(4, Math.round((dM ? Number(dM[1]) : 2.5) * 3)));
    const pull = pM ? Number(pM[1]) : 0;
    const impulse = pull > 0 ? -Math.min(2, pull) : 0;
    const opEl = eM && validEls.has(eM[1].toLowerCase()) ? eM[1].toLowerCase() : el;
    changed = true;
    downgraded = true;
    return `{type:'burst',x:${xExpr},y:${yExpr},radius:${radius},damage:${dmg},element:'${opEl}'${impulse ? `,impulse:${impulse}` : ''}}`;
  });

  // 2. 删除其余二阶专属原语
  const restRe = /ops\.push\(\s*\{[^{}]*\btype\s*:\s*['"](?:status|push|shield|decoy|shift|buff)['"][^{}]*\}\s*\)\s*;?/g;
  if (restRe.test(fixed)) {
    restRe.lastIndex = 0;
    fixed = fixed.replace(restRe, '');
    changed = true;
  }
  if (!changed) return null;

  // 3. 若源码无任何基础输出原语，或 cast 分支内已无基础输出原语，则在 cast 首行注入一发目标爆发
  const hasAnyBase = /\btype\s*:\s*['"](?:projectile|beam|burst)['"]/.test(fixed);
  const castMatch = /(?:if\s*\(\s*(?:event|e)\.type\s*===\s*['"]cast['"]\s*\)\s*\{)([\s\S]*?)(?:\}\s*else\b|\}\s*return\b|\}\s*\})/.exec(fixed);
  const castHasBase = castMatch ? /\btype\s*:\s*['"](?:projectile|beam|burst)['"]/.test(castMatch[1]) : hasAnyBase;
  if (!hasAnyBase || !castHasBase) {
    const fnParam = /function\s+(?:__awSafeOrig|step)\s*\(\s*([A-Za-z_$][\w$]*)/.exec(fixed)?.[1] || 'view';
    const injectOp = `ops.push({type:'burst',x:${fnParam}.target.x,y:${fnParam}.target.y,radius:2.2,damage:10,element:'${el}',impulse:0.6});`;
    const castOpenRe = /(if\s*\(\s*(?:event|e)\.type\s*===\s*['"]cast['"]\s*\)\s*\{)/;
    if (castOpenRe.test(fixed)) {
      fixed = fixed.replace(castOpenRe, `$1${injectOp}`);
      downgraded = true;
    } else {
      return null;
    }
  }
  return { source: fixed, kind: downgraded ? 'downgrade_t1' : 'strip_t2_ops' };
}

/**
 * 0 Token 确定性候选自愈器：针对高频机械错误生成微修候选，零额外大模型调用。
 * 返回：{ candidate, kind, progress } 或 null。
 */
export function healSpellCandidate(candidate, errorText = '', tier = 2) {
  if (!candidate || typeof candidate !== 'object') return null;
  const err = String(errorText || '');
  const forbidden = candidate.forbidden === true;
  const maxMana = forbidden ? 100 : (Number(candidate.budgetVersion) >= 2 ? (tier >= 2 ? 80 : 45) : (tier >= 2 ? 60 : 35));

  // 0. 对象字面量语法误写（如 x=h.x 写成等号导致 expecting '}'）
  if (/expecting\s+['"]?[:}]|SyntaxError/i.test(err)) {
    const fixed = patchObjectAssignSyntax(candidate.source);
    if (fixed) {
      return { candidate: { ...candidate, source: fixed }, kind: 'syntax_assign', progress: '自动修正脚本对象语法并重验…' };
    }
  }

  // 0.5 严格模式漏写变量声明（如 const h=view.hero;a=view.aim; 或 tick 裸用 a/h）
  if (/is not defined/.test(err)) {
    const fixed = patchUndeclaredVar(candidate.source, err);
    if (fixed) {
      return { candidate: { ...candidate, source: fixed }, kind: 'undeclared_var', progress: '自动补全变量声明并重验…' };
    }
  }

  // 0.6 T1 误混入二阶原语：field 降级为 burst 并移除超阶附加原语，确保 cast 有合法基础输出
  if (tier < 2 && /原语\s+\w+\s+需要二阶法术/.test(err)) {
    const downgraded = downgradeTier2OpsForT1(candidate.source, candidate.element);
    if (downgraded) {
      return {
        candidate: { ...candidate, source: downgraded.source },
        kind: downgraded.kind,
        progress: downgraded.kind === 'downgrade_t1' ? '自动转为一阶等价爆发并重验…' : '自动移除超阶附加原语并重验…',
      };
    }
  }

  // 1. 缺 memory 对象或 ops 返回值结构缺失
  if (/ops 数组和 memory 对象|memory 对象/.test(err)) {
    const wrapped = wrapStepEnsureMemory(candidate.source);
    if (wrapped) {
      return { candidate: { ...candidate, source: wrapped }, kind: 'memory_wrap', progress: '自动补全状态返回结构并重验…' };
    }
  }

  // 2. status.damage: 0 或缺省
  if (/状态每秒伤害|status.*damage|damage.*0\.1/i.test(err)) {
    const patched = patchStatusDamage(candidate.source);
    if (patched) {
      return { candidate: { ...candidate, source: patched }, kind: 'status_damage', progress: '自动修正状态伤害下限并重验…' };
    }
  }

  // 3. 轻度数值越界（光束长度/速度/伤害/半径/持续时间/护盾/自身增益）
  if (/超出范围|光束长度|速度不超过12|速度.*12|速度无效/.test(err)) {
    const patched = patchNumericBounds(candidate.source, err, tier, forbidden);
    if (patched) {
      return { candidate: { ...candidate, source: patched }, kind: 'numeric_clamp', progress: '自动收敛越界数值并重验…' };
    }
  }

  // 3.5 元数据范围越界（魔力消耗/冷却/持续时间）
  if (/魔力消耗须在|冷却.*须在|持续.*须在/.test(err)) {
    const minMana = forbidden ? 1 : 6;
    const minCd = forbidden ? 0.5 : 2;
    const maxCd = forbidden ? 30 : 24;
    const maxDurMeta = forbidden ? 60 : (tier >= 2 ? 30 : 8);
    const nextMana = Number.isFinite(Number(candidate.manaCost)) ? Math.min(maxMana, Math.max(minMana, Math.round(Number(candidate.manaCost)))) : (tier >= 2 ? 28 : 22);
    const nextCd = Number.isFinite(Number(candidate.cooldown)) ? Math.min(maxCd, Math.max(minCd, Math.round(Number(candidate.cooldown) * 2) / 2)) : 6;
    const nextDur = Number.isFinite(Number(candidate.duration)) ? Math.min(maxDurMeta, Math.max(0.5, Math.round(Number(candidate.duration) * 10) / 10)) : (tier >= 2 ? 6 : 3);
    if (nextMana !== candidate.manaCost || nextCd !== candidate.cooldown || nextDur !== candidate.duration) {
      return {
        candidate: { ...candidate, manaCost: nextMana, cooldown: nextCd, duration: nextDur },
        kind: 'meta_clamp',
        progress: '自动收敛法术基础参数并重验…',
      };
    }
  }

  // 4. 魔力功率预算超支：先直接拉满合法 manaCost，再套安全规整壳（预算感知）或缩放参数
  if (/魔力预算|总作用超过/.test(err)) {
    const curMana = Number(candidate.manaCost) || 0;
    if (curMana < maxMana) {
      return {
        candidate: { ...candidate, manaCost: maxMana },
        kind: 'budget_mana',
        progress: `功率偏高，自动调整魔耗至 ${maxMana} 重验…`,
      };
    }
    const wrapped = wrapStepWithSafeClamps(candidate.source, { tier, powerScale: 0.9, forbidden });
    if (wrapped) {
      return {
        candidate: { ...candidate, source: wrapped },
        kind: 'safe_wrap_budget',
        progress: '满额魔耗仍偏高，自动启用安全规整壳重验…',
      };
    }
    const scaled = scaleDownSourcePower(candidate.source, 0.78);
    if (scaled) {
      return {
        candidate: { ...candidate, source: scaled },
        kind: 'budget_scale',
        progress: '满额魔耗仍偏高，自动微调威力与范围重验…',
      };
    }
  }

  // 5. 兜底 0 Token 运行时安全规整壳（重复/数字 tag、相对坐标误写、弹量超限、偏移/半径/射程/位移撞墙等）
  const srcStr = String(candidate.source || '');
  const isAlreadyWrapped = srcStr.includes('__awSafeOrig');
  if (isAlreadyWrapped && srcStr.includes('const _aa=false;') && /未命中前方目标|未产生有效伤害|未造成有效|总伤害 0|有效战斗指标/.test(err)) {
    return {
      candidate: { ...candidate, source: srcStr.replace('const _aa=false;', 'const _aa=true;') },
      kind: 'safe_wrap_aim',
      progress: '自动对齐施法朝向并补全阵地效果重验…',
    };
  }
  if (!isAlreadyWrapped && /超出范围|光束长度|速度|重复|标记必须唯一|同时维持|同时最多|位移|作用中心|起点须在身边|位置超出|ops 数组和 memory 对象|需要二阶|类型|未产生有效伤害|未造成有效|未命中前方目标|总伤害 0|推动方向|能力消耗|状态标记|状态名称|状态元素|诱饵元素|碰撞模式|有效战斗指标|cannot read property|TypeError|undefined|invalid|未通过/i.test(err)) {
    const preferDash = /位移目标位置不可达/.test(err);
    const wrapped = wrapStepWithSafeClamps(candidate.source, {
      tier,
      preferDashShift: preferDash,
      powerScale: 1,
      forbidden,
    });
    if (wrapped) {
      return {
        candidate: { ...candidate, source: wrapped },
        kind: preferDash ? 'safe_wrap_dash' : 'safe_wrap',
        progress: preferDash ? '自动调整位移模式并安全规整重验…' : '自动规整弹体与参数范围并重验…',
      };
    }
  }

  return null;
}

const FORGE_TRACE_LIMIT = 5;
const forgeTraceBuffer = [];
let forgeTraceSeq = 0;

function compactTraceBaseSpell(spell) {
  if (!spell || typeof spell !== 'object') return null;
  return {
    id: String(spell.id || '').slice(0, 64),
    name: String(spell.name || '').slice(0, 40),
    element: String(spell.element || '').slice(0, 20),
    tier: Math.max(1, Math.min(5, Math.floor(Number(spell.tier) || 2))),
    version: Math.max(1, Math.floor(Number(spell.version) || 1)),
  };
}

function compactTraceSummary(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const out = {};
  const dmg = Number(summary.damage ?? summary.totalDamage);
  const hits = Number(summary.hits ?? summary.uniqueTargetsHit);
  const ops = Number(summary.ops ?? summary.totalSpawned);
  const buffs = Number(summary.buffs ?? summary.heroBuffsApplied);
  const shield = Number(summary.shield ?? summary.maxHeroShield ?? summary.heroShield);
  const groundImpacts = Number(summary.groundImpacts);
  const heroHealed = Number(summary.heroHealed);
  if (Number.isFinite(dmg) && dmg > 0) out.damage = Math.round(dmg * 100) / 100;
  if (Number.isFinite(hits) && hits > 0) out.hits = Math.trunc(hits);
  if (Number.isFinite(ops) && ops > 0) out.ops = Math.trunc(ops);
  if (Number.isFinite(buffs) && buffs > 0) out.buffs = Math.trunc(buffs);
  if (Number.isFinite(shield) && shield > 0) out.shield = Math.round(shield * 100) / 100;
  if (Number.isFinite(groundImpacts) && groundImpacts > 0) out.groundImpacts = Math.trunc(groundImpacts);
  if (Number.isFinite(heroHealed) && heroHealed > 0) out.heroHealed = Math.round(heroHealed * 100) / 100;
  return Object.keys(out).length ? out : null;
}

/** 记录最近 5 条造法追踪（环形缓冲，永不存放密钥或 BYOK 配置）。 */
export function recordForgeTrace(entry = {}) {
  if (!entry || typeof entry !== 'object') return null;
  const traceId = entry.traceId || `tr-${Date.now().toString(36)}-${(++forgeTraceSeq).toString(36)}`;
  const rawSource = typeof entry.rawSource === 'string' ? entry.rawSource.slice(0, 3000) : '';
  const finalSource = typeof entry.finalSource === 'string' ? entry.finalSource.slice(0, 3000) : '';
  const roundErrors = Array.isArray(entry.roundErrors)
    ? entry.roundErrors.slice(0, 8).map((item, idx) => ({
      round: Number.isInteger(item?.round) ? item.round : idx + 1,
      stage: String(item?.stage || 'trial').slice(0, 24),
      error: String(item?.error || '').slice(0, 240),
    })).filter(item => item.error)
    : [];
  const record = {
    traceId,
    ts: entry.ts || new Date().toISOString(),
    prompt: String(entry.prompt || '').trim().slice(0, 400),
    mode: String(entry.mode || 'create').slice(0, 24),
    baseSpellSummary: compactTraceBaseSpell(entry.baseSpell || entry.baseSpellSummary),
    tier: Math.max(0, Math.min(5, Math.floor(Number(entry.tier) || 2))),
    forbidden: entry.forbidden === true,
    channel: String(entry.channel || 'toy_llm').slice(0, 24),
    rawSource,
    finalSource,
    healKind: entry.healKind ? String(entry.healKind).slice(0, 40) : '',
    roundErrors,
    trialSummary: compactTraceSummary(entry.trialSummary),
    version: Math.max(1, Math.floor(Number(entry.version) || 1)),
    spellId: String(entry.spellId || '').slice(0, 80),
    spellName: String(entry.spellName || '').slice(0, 60),
    ok: entry.ok === true,
    errorCode: String(entry.errorCode || '').slice(0, 40),
  };
  const existingIdx = forgeTraceBuffer.findIndex(item => item.traceId === traceId);
  if (existingIdx >= 0) forgeTraceBuffer.splice(existingIdx, 1);
  forgeTraceBuffer.push(record);
  while (forgeTraceBuffer.length > FORGE_TRACE_LIMIT) forgeTraceBuffer.shift();
  return record;
}

/** 返回最近 5 条造法追踪（最新在前）。 */
export function getForgeTraces() {
  return [...forgeTraceBuffer].reverse().map(item => ({
    ...item,
    roundErrors: item.roundErrors.map(err => ({ ...err })),
    ...(item.baseSpellSummary ? { baseSpellSummary: { ...item.baseSpellSummary } } : {}),
    ...(item.trialSummary ? { trialSummary: { ...item.trialSummary } } : {}),
  }));
}

export function clearForgeTraces() {
  forgeTraceBuffer.length = 0;
}

/**
 * 执行最多 2 轮 `toy.llmChat` 自由造法（硬上限 2 轮，每轮失败最多追加 3 次 0 Token 确定性自愈重验）。
 * 返回：{ ok, entry, spell, rounds, summary, rawSource, finalSource, trace } 或 { ok:false, errorCode, errorMessage, detail, reasonHint, canFallbackOffline:true, rounds, rawSource, finalSource, trace }
 */
export async function forgeToyAiSpell({
  request,
  tier = 2,
  mode = 'create',
  baseSpell = null,
  secondarySpell = null,
  equipSlot = null,
  forbidden = false,
  toy = globalThis.window?.toy,
  toyMode = isStaticToyMode(),
  trialSpell,
  maxTokens = TOY_MAX_TOKENS,
  onProgress = () => {},
} = {}) {
  const cleaned = String(request ?? '').trim();
  const baseMeta = { prompt: cleaned, mode, baseSpell, tier, forbidden: Boolean(forbidden), channel: 'toy_llm' };
  const roundErrors = [];
  let lastRawSource = '';
  let lastFinalSource = '';
  let lastHealKind = '';
  let lastSpellName = '';
  const saveTrace = extra => recordForgeTrace({
    ...baseMeta,
    rawSource: lastRawSource,
    finalSource: lastFinalSource || lastRawSource,
    healKind: lastHealKind,
    roundErrors,
    spellName: lastSpellName,
    ...extra,
  });

  if (cleaned.length < 2) {
    return { ok: false, errorCode: 'empty', errorMessage: '请先输入 2 字以上的法术构思。', canFallbackOffline: true, rounds: 0 };
  }
  if (typeof trialSpell !== 'function') {
    throw new Error('缺少 Worker 沙箱试演回调 trialSpell');
  }

  // 第一道本地内容检查（零耗时，避免浪费限额）
  const localGuard = checkContentGuard(cleaned, { field: '法术构思' });
  if (!localGuard.ok) {
    roundErrors.push({ round: 0, stage: 'guard', error: localGuard.message });
    const trace = saveTrace({ ok: false, errorCode: 'content_rejected' });
    return { ok: false, errorCode: 'content_rejected', errorMessage: localGuard.message, canFallbackOffline: true, rounds: 0, trace };
  }

  // 第一道半：本地能力边界预检（区分安全违规与不支持机制，零额度直拒且不降级糊弄）
  const capability = detectUnsupportedSpellMechanic(cleaned, { forbidden: Boolean(forbidden) });
  if (!capability.supported) {
    roundErrors.push({ round: 0, stage: 'capability', error: capability.message });
    const trace = saveTrace({ ok: false, errorCode: 'unsupported_mechanic' });
    return {
      ok: false,
      errorCode: 'unsupported_mechanic',
      errorMessage: `${capability.message}${capability.suggestion}`,
      unsupportedCategory: capability.category,
      canFallbackOffline: false,
      rounds: 0,
      trace,
    };
  }

  const avail = await getToyLlmAvailability(toy);
  if (!avail.available) {
    const mapped = mapToyLlmError({ code: avail.code });
    roundErrors.push({ round: 0, stage: 'availability', error: mapped.message });
    const trace = saveTrace({ ok: false, errorCode: mapped.code });
    return { ok: false, errorCode: mapped.code, errorMessage: mapped.message, canFallbackOffline: true, rounds: 0, trace };
  }

  // 第二道官方 checkInputSafety（unavailable 严禁放行）
  onProgress('正在进行输入安全检测…');
  try {
    await checkToyInputSafety(cleaned, { scene: 'spell_create', toy, toyMode });
  } catch (error) {
    const mapped = mapToyLlmError(error);
    roundErrors.push({ round: 0, stage: 'safety', error: mapped.message });
    const trace = saveTrace({ ok: false, errorCode: mapped.code });
    return { ok: false, errorCode: mapped.code, errorMessage: mapped.message, canFallbackOffline: true, rounds: 0, trace };
  }

  const cappedTokens = Math.max(256, Math.min(TOY_MAX_TOKENS, Math.floor(Number(maxTokens) || TOY_MAX_TOKENS)));
  let previousOutput = '';
  let lastError = '';

  for (let round = 1; round <= 2; round++) {
    onProgress(round === 1 ? 'AI 正在构筑术式（第 1/2 轮）…' : '自动验术发现问题，正在修复（第 2/2 轮）…');
    const messages = round === 1
      ? buildToySpellMessages({ request: cleaned, tier, mode, baseSpell, secondarySpell, forbidden: Boolean(forbidden) })
      : buildToyRepairMessages({ request: cleaned, tier, previousOutput, errorSummary: lastError, forbidden: Boolean(forbidden) });
    let rawOutput = '';
    try {
      const response = await toy.llmChat({ messages, maxTokens: cappedTokens });
      rawOutput = readLlmContent(response);
      previousOutput = rawOutput;
    } catch (error) {
      const mapped = mapToyLlmError(error);
      roundErrors.push({ round, stage: 'llm', error: error?.message || mapped.message });
      const trace = saveTrace({ ok: false, errorCode: mapped.code });
      return { ok: false, errorCode: mapped.code, errorMessage: mapped.message, canFallbackOffline: true, rounds: round, trace };
    }

    let candidate;
    try {
      candidate = extractSpellJson(rawOutput, { defaultTier: tier, forbidden: Boolean(forbidden) });
      lastRawSource = String(candidate.source || '');
      lastFinalSource = lastRawSource;
      lastSpellName = String(candidate.name || '');
    } catch (error) {
      if (error?.code === 'unsupported_mechanic') {
        roundErrors.push({ round, stage: 'extract', error: error.message || ERROR_MESSAGES.unsupported_mechanic.message });
        const trace = saveTrace({ ok: false, errorCode: 'unsupported_mechanic' });
        return {
          ok: false,
          errorCode: 'unsupported_mechanic',
          errorMessage: error.message || ERROR_MESSAGES.unsupported_mechanic.message,
          canFallbackOffline: false,
          rounds: round,
          trace,
        };
      }
      if (error?.code === 'content_rejected') {
        const mapped = mapToyLlmError(error);
        roundErrors.push({ round, stage: 'guard', error: mapped.message });
        const trace = saveTrace({ ok: false, errorCode: mapped.code });
        return { ok: false, errorCode: mapped.code, errorMessage: mapped.message, canFallbackOffline: true, rounds: round, trace };
      }
      lastError = error?.message || 'JSON 解析失败';
      roundErrors.push({ round, stage: 'extract', error: lastError });
      continue;
    }

    onProgress(`正在自动校验「${candidate.name}」（第 ${round}/2 轮）…`);
    let trialRes = await trialSpell(candidate, { tier, commit: true, equipSlot });
    if (trialRes?.ok && trialRes?.passed !== false) {
      const spell = trialRes.entry || candidate;
      lastFinalSource = String(spell.source || candidate.source || '');
      const trace = saveTrace({
        ok: true,
        spellId: spell.id || '',
        spellName: spell.name || lastSpellName,
        version: spell.version || 1,
        trialSummary: trialRes.summary || {},
      });
      return {
        ok: true,
        rounds: round,
        spell,
        entry: spell,
        duplicate: Boolean(trialRes.duplicate),
        summary: trialRes.summary || {},
        rawSource: lastRawSource,
        finalSource: lastFinalSource,
        trace,
      };
    }
    const firstError = trialRes?.errorSummary || (trialRes?.errors || []).join('；') || trialRes?.error || '自动校验未通过';
    lastError = firstError;
    roundErrors.push({ round, stage: 'trial', error: firstError });

    // 0 Token 确定性自愈闭环（每轮最多 3 次不同微修，不额外消耗模型轮次）
    let current = candidate;
    let roundError = firstError;
    const seen = new Set([`${current.manaCost}|${current.source}`]);
    for (let attempt = 0; attempt < 3; attempt++) {
      const healed = healSpellCandidate(current, roundError, tier);
      if (!healed) break;
      const sig = `${healed.candidate.manaCost}|${healed.candidate.source}`;
      if (seen.has(sig)) break;
      seen.add(sig);
      current = healed.candidate;
      lastHealKind = healed.kind;
      lastFinalSource = String(current.source || '');
      onProgress(healed.progress);
      trialRes = await trialSpell(current, { tier, commit: true, equipSlot });
      if (trialRes?.ok && trialRes?.passed !== false) {
        const spell = trialRes.entry || current;
        lastFinalSource = String(spell.source || current.source || '');
        const trace = saveTrace({
          ok: true,
          healKind: healed.kind,
          spellId: spell.id || '',
          spellName: spell.name || lastSpellName,
          version: spell.version || 1,
          trialSummary: trialRes.summary || {},
        });
        return {
          ok: true,
          rounds: round,
          budgetHealed: healed.kind === 'budget_mana' || healed.kind === 'budget_scale' || healed.kind === 'safe_wrap_budget',
          autoHealed: true,
          healKind: healed.kind,
          spell,
          entry: spell,
          duplicate: Boolean(trialRes.duplicate),
          summary: trialRes.summary || {},
          rawSource: lastRawSource,
          finalSource: lastFinalSource,
          trace,
        };
      }
      roundError = trialRes?.errorSummary || (trialRes?.errors || []).join('；') || trialRes?.error || roundError;
      lastError = roundError;
      roundErrors.push({ round, stage: `heal:${healed.kind}`, error: roundError });
    }
    // Round 2 始终基于干净未套壳的原始候选与首次真实报错修复，避免把 200 行壳代码喂回模型导致复读
    previousOutput = JSON.stringify(candidate);
    lastError = firstError;
  }

  const mapped = mapToyLlmError({ code: 'invalid_output' });
  const reasonHint = formatForgeErrorReason(lastError, mapped.code);
  const trace = saveTrace({ ok: false, errorCode: mapped.code });
  return {
    ok: false,
    errorCode: mapped.code,
    errorMessage: mapped.message,
    detail: lastError,
    reasonHint,
    canFallbackOffline: true,
    rounds: 2,
    rawSource: lastRawSource,
    finalSource: lastFinalSource,
    trace,
  };
}
