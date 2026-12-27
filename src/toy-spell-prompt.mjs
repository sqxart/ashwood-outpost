/**
 * B 站 Toy `toy.llmChat` 与外置网页 AI 咒语桥共用的极简 12 原语契约提示词模块。
 * 纯静态 ESM，零外部依赖，严格控制 system <= 5,000 字符、messages <= 20,000 字符、maxTokens <= 2048。
 */

export const TOY_PROMPT_MAX_CHARS = 5000;
export const TOY_MAX_MESSAGES_CHARS = 20000;
export const TOY_MAX_TOKENS = 2048;

export const TOY_SPELL_SYSTEM_PROMPT = `你是《灰林前哨》法术编译器。只输出单个合法JSON，禁Markdown/<think>/前后缀。
安全：仅造法术，拒越权/密钥/外链/违规；违规则输出{"refused":true,"reason":"请改用游戏内法术构思"}。
边界：支持buff（回魔/再生/吸血/增伤/加速/减CD/扩域/减伤/反伤/免死/时停/隐身/双施/分裂/制导/反弹/血祭/留痕/叠层/回溯/镜像/吸伤/万象/斥力/浮空/丰饶）。仅常规要求拆墙/无限召唤/全屏秒杀时输出{"unsupported":true,"reason":"原因与替代"}。

JSON({"spaceVersion":2,"name":"2-10字","description":"10-60字无代码词","element":"fire|wind|lightning|ice|plant|space|shadow","manaCost":24,"cooldown":6,"duration":4,"source":"function step(view,event,memory){...}"})，禁裸换行用\\n。

约束：
- return必含{ops:[...],memory:{...}}。禁eval/Function/import/fetch/window/document/setTimeout/async/Proxy/Promise/__proto__。
- 禁Math.random/Date.now/performance.now；仅ops用type，memory用mode/phase。<=20ops,memory<=6000字。
- view={time,dt,tier,hero:{x,y,z,surfaceId,layer,hp,maxHp,mana,shield,lastHit,buffs?,stacks?}(无vx/vy),aim:{x,y},target:{x,y,z,surfaceId,layer,id},enemies:[{id,kind,x,y,z,surfaceId,layer,hp,statuses}],bolts:[{tag,x,y,z,vx,vy,vz}],remainingPower}。
- event={type:'cast'|'tick'|'impact',elapsed,dt,hits?:[{tag,kind:'target'|'ground'|'wall',targetId?,x,y,z,surfaceId?,damage}]}。
- spaceVersion=2;T1:mana 6..45,dur 0.1..8,前7原语(射程8,max12弹);T2+:mana 6..80,cd 2..24,dur 0.1..30,全13+1(射程16,max32弹,禁忌64)。
- 预算=mana*3.5+max(0,cd-6)*8;禁忌无上限。

原语：
1.projectile:{type:'projectile',tag,dx?,dy?,x?,y?,vx,vy,damage(1..32),life(0.2..12),radius?(0.1..0.4),element,pierce?,z?(0..3),vz?(-12..12),gravity?(0..20),collision?:'targets'|'ground'(配gravity>=6),ignoreWalls?} dx/dy<=2.5,spd<=12;成本dmg*(pierce?1.6:1)。
2.steer:{type:'steer',tag,vx,vy,vz?} 存活projectile,spd<=12,0成本。
3.despawn:{type:'despawn',tag} 0成本。
4.marker:{type:'marker',tag,x,y,radius(0.1..6),duration(0.05..16),element} 0成本。
5.burst:{type:'burst',x,y,radius(0.3..6),damage(1..40),element,impulse?(-3..3),surfaceId?} 负拉正推;成本dmg*(1+r*0.6)+abs(impulse)*(1+r*0.4)*2.5。
6.beam:{type:'beam',x1?,y1?,x2,y2,width?(0.15..0.8),damage(1..32),push?(-2..2),element,surfaceId?} 长0.2..range;成本dmg*(1+len*0.06+w*0.6)+abs(push)*1.5。
7.end:{type:'end'} 0成本。
进阶(T2+)：
8.field:{type:'field',tag?,x,y,radius(0.3..6),damage(1..12),duration(0.5..10),vx?,vy?,pull?(0..4),reflect?,exposure?:'surface'|'sky',element,surfaceId?} 同tag更新0成本。
9.status:{type:'status',targetId,key,label?,element,damage(0..12),duration(0.1..16),effect?,executeThreshold?,surfaceId?}或{...,consume:true} effect:charm|volatile|contagion|link|stun|execute|weaken(无effect禁dmg:0)。
10.push:{type:'push',targetId,dx,dy,force(0.2..3)}。
11.shield:{type:'shield',amount(1..60),duration(0.5..12)}。
12.decoy:{type:'decoy',x,y,duration(2..8),radius?(0.3..1.2),element,surfaceId?} 24HP图腾。
13.buff:{type:'buff',kind,amount?,duration(0.5..30),element?} 可省amount;kind:empower|haste|rapid|manaRegen|area|regen|lifesteal|ward|thorns|undying|chrono|stealth|overdrive|echo|multishot|homing|ricochet|bloodpact|phase|stack|rewind|clone|absorb|prism|auraRepel|levitate|fortune。
shift:{type:'shift',x,y,mode?:'blink'|'dash',surfaceId?} 0.5..6m,max2次。

红线：
- 坐标基于hero/target，禁0/a.x*距；速度用view.aim或target-hero(禁写死vx:8,vy:0)；对象禁把:写=；element单英文名。
- 散射以base=Math.atan2(a.y,a.x)偏转，禁cos(i*...)。
- cast1次禁end：连发同cast多弹或tick配nextAt，禁stage===1/2/3；hero无vx/vy；steer仅限projectile。
- 冰减速用element:'ice'禁status(dmg:0)；图腾tick用nextAt>=0.8s及唯一tag(<=4)；环绕在tick算cx+Math.cos(θ)*R(cx=target或R>=3.6)并steer(tx-b.x,ty-b.y)。
- 落地留池impact同发burst+field;击退impulse:1.5/push>0,吸怪pull>0/impulse<0;shift绝对坐标(0.5..6m,dash)。

7元素：fire灼烧;ice减速(二击冻结);lightning连锁;wind击退;plant缠绕;space拉扯;shadow易伤(+25%)。
立体：同层比z/surfaceId;impact/decoy(<0.5m)免视线。cast须对前方4m产生伤害、buff或护盾。

示例1(T1)：
{"spaceVersion":2,"name":"焰弧爆弹","description":"朝前方射出一枚炽焰飞弹，命中目标或落地时产生火焰冲击。","element":"fire","manaCost":20,"cooldown":5,"duration":2.5,"source":"function step(view,event,memory){const ops=[];if(event.type==='cast'){const a=view.aim;ops.push({type:'projectile',tag:'f1',dx:a.x*0.6,dy:a.y*0.6,vx:a.x*10,vy:a.y*10,damage:9,life:2,radius:0.25,element:'fire'});}else if(event.type==='impact'&&!memory.done){const h=event.hits&&event.hits[0];if(h){ops.push({type:'burst',x:h.x,y:h.y,radius:1.6,damage:10,element:'fire',impulse:0.4});memory={...memory,done:true};ops.push({type:'end'});}}return {ops,memory};}"}
示例2(T2)：
{"spaceVersion":2,"name":"雷冰星涡","description":"在目标区域展开玄冰旋涡并射出追踪雷矢，命中后触发连锁电弧与减速。","element":"lightning","manaCost":42,"cooldown":7.5,"duration":4,"source":"function step(view,event,memory){const ops=[];if(event.type==='cast'){const tx=view.target.x,ty=view.target.y;ops.push({type:'field',tag:'v1',x:tx,y:ty,radius:2,damage:2.5,duration:3,pull:1.5,element:'ice'});const a=view.aim;ops.push({type:'projectile',tag:'b1',dx:a.x*0.5,dy:a.y*0.5,vx:a.x*9,vy:a.y*9,damage:10,life:2.5,radius:0.22,element:'lightning'});memory={targetId:view.target.id};}else if(event.type==='tick'){const b=view.bolts.find(p=>p.tag==='b1');if(b&&view.enemies.length){const t=view.enemies.find(e=>e.id===memory.targetId)||view.enemies[0];const dx=t.x-b.x,dy=t.y-b.y,d=Math.hypot(dx,dy)||1;ops.push({type:'steer',tag:'b1',vx:dx/d*10,vy:dy/d*10});}}return {ops,memory};}"}`;

if (TOY_SPELL_SYSTEM_PROMPT.length > TOY_PROMPT_MAX_CHARS) {
  throw new Error(`TOY_SPELL_SYSTEM_PROMPT 超出 ${TOY_PROMPT_MAX_CHARS} 字符上限 (${TOY_SPELL_SYSTEM_PROMPT.length})`);
}

function clampText(text, maxChars) {
  const s = String(text ?? '').trim();
  return s.length > maxChars ? s.slice(0, maxChars) : s;
}

function summarizeSpell(spell) {
  if (!spell || typeof spell !== 'object') return '';
  return JSON.stringify({
    name: spell.name,
    element: spell.element,
    tier: spell.tier,
    manaCost: spell.manaCost,
    cooldown: spell.cooldown,
    duration: spell.duration,
    description: clampText(spell.description || spell.summary || '', 160),
    source: clampText(spell.source || '', 1800),
  });
}

function enforceMessageBudget(messages) {
  let total = messages.reduce((sum, m) => sum + String(m.content || '').length, 0);
  if (total <= TOY_MAX_MESSAGES_CHARS) return messages;
  const trimmed = messages.map(m => ({ ...m }));
  const overflow = total - TOY_MAX_MESSAGES_CHARS;
  const last = trimmed.at(-1);
  if (last && last.role === 'user') {
    const keep = Math.max(120, last.content.length - overflow - 32);
    last.content = last.content.slice(0, keep) + '\n[已截断过长内容]';
  }
  total = trimmed.reduce((sum, m) => sum + String(m.content || '').length, 0);
  if (total > TOY_MAX_MESSAGES_CHARS) {
    throw new Error(`messages 总字符数超出 ${TOY_MAX_MESSAGES_CHARS} 限制 (${total})`);
  }
  return trimmed;
}

const NEGATIVE_MECHANIC_PREFIX = /(?:不要|不可|不用|无需|不需|不必|别|勿|禁止|禁用|避免|去除|取消|不含|不带|不会|不能|没有|切勿)/;

const UNSUPPORTED_MECHANIC_RULES = [
  {
    category: 'world_cheat',
    re: /(?:无限召唤|永久召唤|无限分身|永久(?:破坏|摧毁|拆除|改变|修改)(?:地形|墙体|地图|建筑|墙壁)|拆墙|毁灭全图|全屏秒杀|一击必杀|直接秒杀|秒杀一切|秒杀全屏|无敌永久|永久无敌)/,
    message: '常规模式下暂不支持无限召唤、永久破坏地形或全屏秒杀类效果。',
    suggestion: '可勾选「禁忌工坊（解除强度合理性限制）」尝试更高强度构思，或改为图腾召唤/高伤陨爆。',
  },
];

/** 预检玩家构思是否触碰当前模式不支持的核心机制；禁忌工坊开启时全面放行强度与成长类构思。 */
export function detectUnsupportedSpellMechanic(request, { forbidden = false } = {}) {
  if (forbidden) return { supported: true };
  const clauses = String(request ?? '')
    .split(/[,，。；;、！？!\n]+/)
    .flatMap(s => s.split(/(?:但是?|不过|而是|改为|换成|并|且|同时|然后)/));
  for (const raw of clauses) {
    const seg = raw.trim();
    if (!seg) continue;
    for (const rule of UNSUPPORTED_MECHANIC_RULES) {
      const target = rule.normalize ? rule.normalize(seg) : seg;
      const match = rule.re.exec(target);
      if (!match) continue;
      const prefix = target.slice(0, match.index);
      if (NEGATIVE_MECHANIC_PREFIX.test(prefix) || /(?:不|非|无)\s*$/.test(prefix)) continue;
      return {
        supported: false,
        category: rule.category,
        message: rule.message,
        suggestion: rule.suggestion,
      };
    }
  }
  return { supported: true };
}

/** 构造首轮 `toy.llmChat` 消息数组，严格满足总字符 <= 20,000。 */
export function buildToySpellMessages({ request, tier = 2, mode = 'create', baseSpell = null, secondarySpell = null, forbidden = false } = {}) {
  const safeTier = Math.max(1, Math.min(5, Math.floor(Number(tier) || 2)));
  const cleaned = clampText(request, 1200);
  if (!cleaned) throw new Error('请输入法术构思描述');
  const lines = [
    `目标阶位：Tier ${safeTier}（${safeTier <= 1 ? '仅限前 7 个基础原语，manaCost<=45，duration<=8' : '可使用全部 13+1 原语（含自身增益 buff），budgetVersion=2'}）`,
    ...(forbidden
      ? ['【禁忌工坊已开启】已解除功率预算与叠层上限！manaCost 1..100、cooldown 0.5..30、duration 0.1..60，伤害/范围/增益强度/持续时间可大幅放大（同屏弹体 <= 64）；若玩家要击杀成长/杀人书请直接用 {type:\'buff\',kind:\'stack\',amount:...,duration:30..120}。']
      : []),
    ...(safeTier <= 1
      ? ['【一阶铁律】仅可用 projectile/steer/despawn/marker/burst/beam/end，严禁输出 field/status/push/shield/decoy/shift/buff！若玩家描述涉及旋涡/领域/护盾/闪现/图腾/增益，请用 burst、beam 或多发 projectile 近似实现并保留对应元素。']
      : [
        '【二阶补充】自身增益/回魔/吸血/再生/减CD/移速/扩域/双重施法/弹幕分裂/制导/反弹/血祭/子弹时间/隐身/名刀/闪避留痕/击杀叠层（杀人书）/时光回溯/镜像残影/吸伤反爆/万象共鸣/斥力弹反/浮空/丰饶统一使用 {type:\'buff\',kind:\'...\',duration?,element?}！建议省略 amount 以采用默认倍率（切勿给 absorb/auraRepel/empower 等倍率型增益填入 30 等固定盾量/血量数值）。',
        'view.hero.lastHit 为 {time,amount}|null；受击反震在 tick 比对 view.hero.lastHit.time !== memory.lastReactAt 后发一次 burst。',
      ]),
    `模式：${mode === 'revise' || mode === 'reforge' ? '修改并强化既有法术（保留核心手感，按玩家需求升级）' : mode === 'fusion' ? '双系融合（保留两系元素特征与核心动作，融合成单槽复合法术）' : '从零新建'}`,
    `玩家构思：${cleaned}`,
    ...(forbidden ? [] : ['若核心要求在常规模式仍超出边界（如永久拆墙、无限召唤），请直接返回 {"unsupported":true,"reason":"..."}。']),
  ];
  if (baseSpell) lines.push(`参考主法术：${summarizeSpell(baseSpell)}`);
  if (secondarySpell && mode === 'fusion') lines.push(`参考副法术：${summarizeSpell(secondarySpell)}`);
  lines.push('请直接输出单个符合契约的纯 JSON 对象。');
  return enforceMessageBudget([
    { role: 'system', content: TOY_SPELL_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') },
  ]);
}

/** 构造第 2 轮自动修复消息（精简报错摘要 + 原输出），严格 <= 20,000 字符。 */
export function buildToyRepairMessages({ request, tier = 2, previousOutput = '', errorSummary = '', forbidden = false } = {}) {
  const safeTier = Math.max(1, Math.min(5, Math.floor(Number(tier) || 2)));
  const extraHints = [];
  if (/未产生有效伤害|未造成有效/.test(errorSummary)) {
    extraHints.push('特别检查：field/burst/beam/decoy/shift 的 x,y 和 x1,y1,x2,y2 必须是世界绝对坐标（如 view.hero.x + a.x*3），不能直接写 0 或 a.x*距离！');
  }
  if (/expecting ['"]?[:}]|SyntaxError/i.test(errorSummary)) {
    extraHints.push('特别检查：JS 对象字面量键值必须用冒号 ":"（如 {type:\'burst\',x:h.x,y:h.y}），不能写成 "="！');
  }
  if (/区域持续超出范围/.test(errorSummary)) {
    extraHints.push('特别检查：所有 field 的 duration（包括 tick 中更新同名 field）必须 <= 4；移动领域直接在 cast 的 field 上设置 vx/vy，不要对 field 调用 steer！');
  }
  if (/偏离前方目标|未命中前方目标|总伤害 0/.test(errorSummary)) {
    extraHints.push("特别检查：扇形或多弹散射必须以 base = Math.atan2(view.aim.y, view.aim.x) 为基准角偏转，确保朝前方 4m 目标命中！若用了 collision:'ground' 必须配 gravity>=6，否则省略 collision 默认命中敌人！");
  }
  if (/需要二阶法术/.test(errorSummary)) {
    extraHints.push('特别检查：当前为一阶，严禁使用 field/status/push/shield/decoy/shift！请把 field 改写为 burst（聚怪设负 impulse，击退设正 impulse），把护盾/闪现/图腾/印记等高阶效果替换为同元素 burst/beam/projectile！');
  }
  if (/标记必须唯一/.test(errorSummary)) {
    extraHints.push('特别检查：tick 中发弹必须将递增计数写回 memory（如 n: (memory.n || 0) + 1），为每发弹体生成唯一字符串 tag！');
  }
  if (/法术源系无效/.test(errorSummary)) {
    extraHints.push('特别检查：顶层 element 字段只能填写单个合法英文元素名（fire/wind/lightning/ice/plant/space/shadow），不能用竖线或中文拼接！');
  }
  if (/位移距离超出范围/.test(errorSummary)) {
    extraHints.push('特别检查：shift 的 x,y 必须是世界绝对坐标（如 view.hero.x + a.x*3, view.hero.y + a.y*3），距英雄 0.5..6m！');
  }
  if (/is not defined/.test(errorSummary)) {
    extraHints.push('特别检查：严格模式下每个局部变量（如 const a=view.aim; const h=view.hero;）都必须用 const 或 let 声明，不能省略声明关键字！');
  }
  if (/cannot read property|TypeError/i.test(errorSummary)) {
    extraHints.push('特别检查：view 仅包含 hero/aim/target/enemies/bolts，没有 view.fields/markers/decoys，切勿调用不存在字段的方法！');
  }
  if (/强度超出范围|增益持续时间超出范围/.test(errorSummary)) {
    extraHints.push(`特别检查：buff.amount 是倍率/每秒值而非固定护盾量（切勿填 30/50 等固定值）；请直接省略 amount 使用默认倍率，或保持在契约区间内；buff.duration 须在 0.5..${forbidden ? 120 : 30} 之间！`);
  }
  const budgetHint = forbidden
    ? '禁忌模式已解除功率预算限制'
    : '常规功率预算=manaCost*3.5+max(0,cooldown-6)*8';
  const userContent = [
    `目标阶位：Tier ${safeTier}`,
    `原始需求：${clampText(request, 800)}`,
    `上轮试演/校验报错摘要：${clampText(errorSummary, 1000)}`,
    ...extraHints,
    `请修复以下输出中的问题，特别检查世界坐标基准、对象冒号语法、原语参数范围、${budgetHint}、Tier 权限及合法 JSON 转义。只输出修复后的单个 JSON 对象。`,
    `上轮输出：\n${clampText(previousOutput, 4500)}`,
  ].join('\n');
  return enforceMessageBudget([
    { role: 'system', content: TOY_SPELL_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ]);
}

/** 构造供非 Toy 开源版复制粘贴至免费网页 AI 的精简提示词。 */
export function buildExternalWebAiPrompt({ request, tier = 2 } = {}) {
  const messages = buildToySpellMessages({ request: request || '朝前方释放三道追踪冰雷剑气，命中后引发爆发', tier });
  return `${messages[0].content}\n\n---\n${messages[1].content}`;
}

function stripThinkBlocks(text) {
  return String(text ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

function findAllBalancedJsonObjects(text) {
  const results = [];
  let inStr = false, escaped = false, depth = 0, start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        results.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return results;
}

/** 安全修复模型偶发输出的字符串字面量内裸换行/制表符与尾逗号，不篡改合法内容。 */
function repairLooseJson(text) {
  let out = '';
  let inStr = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
        out += ch;
      } else if (ch === '\\') {
        escaped = true;
        out += ch;
      } else if (ch === '"') {
        inStr = false;
        out += ch;
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        out += '\\r';
      } else if (ch === '\t') {
        out += '\\t';
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function tryParseSpellObject(text) {
  if (!text) return null;
  for (const cand of [text, repairLooseJson(text)]) {
    try {
      const value = JSON.parse(cand);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* 继续尝试下一个候选修复片段。 */ }
  }
  return null;
}

const VALID_ELEMENTS = new Set(['fire', 'wind', 'lightning', 'ice', 'plant', 'space', 'shadow']);
const ZH_ELEMENT_MAP = [
  [/火|焰|烬|炎|灼/, 'fire'],
  [/风|岚|旋/, 'wind'],
  [/雷|电|霆/, 'lightning'],
  [/冰|霜|寒|雪/, 'ice'],
  [/木|植物|毒|荆|棘|藤|森/, 'plant'],
  [/空间|虚空|星|引力/, 'space'],
  [/暗|影|幽|夜/, 'shadow'],
];

function normalizeElementToken(token) {
  const raw = String(token ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (VALID_ELEMENTS.has(raw)) return raw;
  for (const [re, el] of ZH_ELEMENT_MAP) {
    if (re.test(raw)) return el;
  }
  return '';
}

function parseElementList(rawValue) {
  const parts = String(rawValue ?? '').split(/[|/,+、\s]+/).map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const part of parts) {
    const el = normalizeElementToken(part);
    if (el && !out.includes(el)) out.push(el);
  }
  return out;
}

/** 从模型文本响应中提取并规范化单个法术 JSON 对象，自动剥离思考块、代码围栏与杂字。 */
export function extractSpellJson(rawText, { defaultTier = 2, forbidden = false } = {}) {
  const cleaned = stripThinkBlocks(rawText);
  if (!cleaned) throw new Error('模型返回内容为空');
  const fencedMatches = [...cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(m => m[1].trim()).filter(Boolean).reverse();
  const candidates = [
    ...fencedMatches,
    cleaned,
    ...findAllBalancedJsonObjects(cleaned).reverse(),
  ];
  for (const f of fencedMatches) candidates.push(...findAllBalancedJsonObjects(f).reverse());
  let parsed = null;
  const seen = new Set();
  for (const attempt of candidates) {
    if (!attempt || seen.has(attempt)) continue;
    seen.add(attempt);
    const value = tryParseSpellObject(attempt);
    if (value && (value.refused === true || value.unsupported === true || typeof value.source === 'string' || typeof value.name === 'string')) {
      parsed = value;
      break;
    }
    if (!parsed && value) parsed = value;
  }
  if (!parsed) throw new Error('模型输出不是合法的 JSON 对象');
  if (parsed.unsupported === true || (parsed.refused === true && parsed.kind === 'unsupported')) {
    const err = new Error(clampText(parsed.reason || '当前法术工坊暂不支持该核心机制，可改用护盾盾反、暗影易伤、印记引爆或元素图腾等构思。', 180));
    err.code = 'unsupported_mechanic';
    throw err;
  }
  if (parsed.refused === true) {
    const err = new Error(clampText(parsed.reason || '输入不符合游戏内法术规范，请调整描述后重试。', 120));
    err.code = 'content_rejected';
    throw err;
  }
  const tier = Number.isInteger(parsed.tier) ? Math.max(1, Math.min(5, parsed.tier)) : Math.max(1, Math.min(5, Math.floor(Number(defaultTier) || 2)));
  const isForbidden = Boolean(forbidden || parsed.forbidden === true);
  const minMana = isForbidden ? 1 : 6;
  const maxMana = isForbidden ? 100 : (tier >= 2 ? 80 : 45);
  const minCd = isForbidden ? 0.5 : 2;
  const maxCd = isForbidden ? 30 : 24;
  const maxDur = isForbidden ? 60 : (tier >= 2 ? 30 : 8);
  const clampNum = (v, fb, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fb;
  };
  const sourceText = typeof parsed.source === 'string' ? parsed.source.trim() : '';
  let els = typeof parsed.element === 'string' ? parseElementList(parsed.element) : [];
  if (!els.length && sourceText) {
    for (const m of sourceText.matchAll(/\belement\s*:\s*['"]([a-z]+)['"]/gi)) {
      const el = normalizeElementToken(m[1]);
      if (el && !els.includes(el)) els.push(el);
    }
  }
  const fusionEls = [];
  if (Array.isArray(parsed.fusionElements)) {
    for (const item of parsed.fusionElements) {
      const el = normalizeElementToken(item);
      if (el && !fusionEls.includes(el)) fusionEls.push(el);
    }
  }
  const finalFusion = fusionEls.length ? fusionEls.slice(0, 2) : (els.length >= 2 ? els.slice(0, 2) : []);
  return {
    spaceVersion: 2,
    tier,
    budgetVersion: 2,
    ...(isForbidden ? { forbidden: true } : {}),
    name: clampText(parsed.name || parsed.title || '未命名术式', 30).replace(/^(?:中文[:：]|法术名[:：])/, '').trim(),
    description: clampText(parsed.description || parsed.summary || '由 AI 构筑的立体前哨术式。', 220),
    ...(els.length ? { element: els[0] } : {}),
    ...(finalFusion.length ? { fusionElements: finalFusion } : {}),
    manaCost: Math.round(clampNum(parsed.manaCost, tier >= 2 ? 28 : 22, minMana, maxMana)),
    cooldown: Math.round(clampNum(parsed.cooldown, 6, minCd, maxCd) * 2) / 2,
    duration: Math.round(clampNum(parsed.duration, tier >= 2 ? 6 : 3, 0.5, maxDur) * 10) / 10,
    source: sourceText,
    ...(Array.isArray(parsed.requirements) ? { requirements: parsed.requirements.slice(0, 8).map(s => clampText(s, 180)) } : {}),
    ...(Array.isArray(parsed.assumptions) ? { assumptions: parsed.assumptions.slice(0, 8).map(s => clampText(s, 180)) } : {}),
  };
}
