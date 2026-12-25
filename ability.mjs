let QuickJS = null;
let seedSpells = [];
const SEED_EVENT_MAP = new Map([
  ['seed-fire', new Set(['cast', 'impact'])],
  ['seed-ice', new Set(['cast', 'tick'])],
  ['seed-wind', new Set(['cast'])],
  ['seed-lightning', new Set(['cast'])],
  ['seed-plant', new Set(['cast'])],
  ['seed-space', new Set(['cast'])],
]);
const SENTRY_V1_SOURCE = "function step(view,event,memory){return {memory:memory,ops:event.type==='cast'?[{type:'beam',x2:view.hero.x+view.aim.x*10,y2:view.hero.y+view.aim.y*10,width:0.6,damage:12,element:'lightning'}]:[]};}";
const SENTRY_V1_EVENTS = new Set(['cast']);
const STATIC_ABILITY_EVENTS = new Map([[SENTRY_V1_SOURCE, SENTRY_V1_EVENTS]]);

export function setSeedSpells(list = []) {
  if (!Array.isArray(list)) throw new TypeError('种子法术必须是数组');
  seedSpells = structuredClone(list);
  STATIC_ABILITY_EVENTS.clear();
  for (const skill of seedSpells) {
    const events = SEED_EVENT_MAP.get(skill?.id);
    if (events && typeof skill.source === 'string') STATIC_ABILITY_EVENTS.set(skill.source, events);
  }
  STATIC_ABILITY_EVENTS.set(SENTRY_V1_SOURCE, SENTRY_V1_EVENTS);
}

/** 精确识别仅响应特定事件且其余事件恒空操作的内置静态源码，跳过无效沙箱往返。 */
export function handlesAbilityEvent(source, eventType) {
  const handled = STATIC_ABILITY_EVENTS.get(source);
  return handled ? handled.has(eventType) : true;
}
let sharedRuntime = null;
let currentDeadline = Infinity;
let sharedContext = null;
let makeRunner = null;
const runnerCache = new Map();

export function hasQuickJSInstance() {
  return Boolean(QuickJS);
}

export function setQuickJSInstance(instance) {
  if (instance === QuickJS) return;
  disposeContext();
  sharedRuntime?.dispose();
  sharedRuntime = null;
  currentDeadline = Infinity;
  QuickJS = instance ?? null;
}

export function initAbilityRuntime({ quickjs, seedSpells } = {}) {
  if (seedSpells !== undefined) setSeedSpells(seedSpells);
  if (quickjs !== undefined) setQuickJSInstance(quickjs);
}

if (typeof process !== 'undefined' && Boolean(process.versions?.node)) {
  const fsSpec = 'node:' + 'fs';
  const qjsSpec = 'quickjs-' + 'emscripten';
  const [{ readFileSync }, { getQuickJS }] = await Promise.all([import(fsSpec), import(qjsSpec)]);
  setSeedSpells(JSON.parse(readFileSync(new URL('./fixtures/seed-spells.json', import.meta.url), 'utf8')));
  setQuickJSInstance(await getQuickJS());
}

/** 编译器和所有法术共享同一个受限运行时。 */
function ensureRuntime() {
  if (!QuickJS) throw new Error('QuickJS 运行时尚未初始化，请先调用 setQuickJSInstance 或 initAbilityRuntime');
  if (!sharedRuntime) {
    try {
      sharedRuntime = QuickJS.newRuntime();
      sharedRuntime.setMemoryLimit(8 * 1024 * 1024);
      if (sharedRuntime.setMaxStackSize) sharedRuntime.setMaxStackSize(320 * 1024);
      sharedRuntime.setInterruptHandler(() => Date.now() > currentDeadline);
      const warm = sharedRuntime.newContext();
      const warmed = warm.evalCode('"use strict";function w(x){let s=0;for(let i=0;i<20000;i++)s+=Math.cos(i)*Math.hypot(i,1);return JSON.stringify({s,x});}w({a:[1,2,3]})');
      warmed.value?.dispose();
      warmed.error?.dispose();
      warm.dispose();
    } catch (error) {
      sharedRuntime?.dispose();
      sharedRuntime = null;
      throw error;
    }
  }
  return sharedRuntime;
}

// 此函数整体在 QuickJS 内执行。按描述符遍历，避免触发内置 getter。
function prepareSandbox() {
  'use strict';
  const root = globalThis;
  const prototype = Object.getPrototypeOf(root);
  const baseline = new Set(Reflect.ownKeys(root));
  const seen = new Set([root]);
  function freeze(value) {
    if (!value || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) return;
    seen.add(value);
    freeze(Object.getPrototypeOf(value));
    for (const key of Reflect.ownKeys(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      freeze(desc.value);
      freeze(desc.get);
      freeze(desc.set);
    }
    Object.freeze(value);
  }
  freeze(prototype);
  // 迭代器、生成器等共享原型只能从实例或语法取得。
  for (const instance of [[][Symbol.iterator](), ''[Symbol.iterator](), new Map().entries(),
    new Set().values(), ''.matchAll(/x/g), Iterator.from({next(){}}), [].values().take(0),
    Iterator.concat([]), function*(){}, async function(){}, async function*(){}]) {
    freeze(Object.getPrototypeOf(instance));
  }
  for (const key of baseline) {
    const desc = Object.getOwnPropertyDescriptor(root, key);
    freeze(desc.value);
    freeze(desc.get);
    freeze(desc.set);
    if ('value' in desc) desc.writable = false;
    desc.configurable = false;
    Object.defineProperty(root, key, desc);
  }
  const {parse, stringify} = JSON;
  return source => {
    // Function 只捕获全局作用域。法术无法访问缓存、baseline 或调用器的局部变量。
    const instantiate = Function('"use strict";\n' + source +
      '\n;if(typeof step!=="function")throw Error("需要定义 step(view,event,memory)");\nreturn step;');
    return (v, e, m) => {
      try {
        const step = instantiate();
        return stringify(step(parse(v), parse(e), parse(m)));
      } finally {
        let clean = Object.isExtensible(root) && Object.getPrototypeOf(root) === prototype;
        for (const key of Reflect.ownKeys(root)) {
          if (!baseline.has(key) && !Reflect.deleteProperty(root, key)) clean = false;
        }
        if (!clean) throw new Error('sandbox_context_fouled');
      }
    };
  };
}

function takeValue(context, result) {
  if (!result.error) return result.value;
  const error = result.error;
  try {
    // 只取错误信息，避免在宿主上展开用户抛出的任意对象。
    const message = context.getProp(error, 'message');
    try {
      throw new Error(context.typeof(message) === 'string' ? context.getString(message) : context.getString(error));
    } finally { message.dispose(); }
  } finally { error.dispose(); }
}

/** 服务监听前预热共享运行时，第一发法术直接使用已准备的隔离上下文。 */
export function prepareAbilityRuntime() {
  if (sharedContext) return;
  const context = ensureRuntime().newContext();
  try {
    makeRunner = takeValue(context, context.evalCode(`(${prepareSandbox})()`, 'sandbox.js', {type:'global'}));
    sharedContext = context;
  } catch (error) {
    context.dispose();
    throw error;
  }
}

function disposeContext() {
  for (const runner of runnerCache.values()) runner.dispose();
  runnerCache.clear();
  makeRunner?.dispose();
  sharedContext?.dispose();
  sharedContext = makeRunner = null;
}

function replaceContext() {
  disposeContext();
  prepareAbilityRuntime();
}

function runnerFor(context, source) {
  let runner = runnerCache.get(source);
  if (runner) {
    runnerCache.delete(source);
  } else {
    // 保留脚本语法边界（例如顶层 return）；仅编译，不执行任何用户语句。
    takeValue(context, context.evalCode('"use strict";\n' + source, 'ability.js',
      {type:'global', compileOnly:true})).dispose();
    if (runnerCache.size === 64) {
      const oldest = runnerCache.keys().next().value;
      runnerCache.get(oldest).dispose();
      runnerCache.delete(oldest);
    }
    const body = context.newString(source);
    try { runner = takeValue(context, context.callFunction(makeRunner, context.undefined, body)); }
    finally { body.dispose(); }
  }
  runnerCache.set(source, runner);
  return runner;
}

export function normalizeAbility(value, tier=1) {
  if (!value || typeof value.source !== 'string' || !value.source.trim() || value.source.length > 24000) throw new Error('没有完整的能力程序');
  for (const key of ['name','description']) if(typeof value[key] !== 'string' || !value[key].trim() || value[key].length > 400) throw new Error('能力说明不完整');
  const forbidden = value.forbidden === true;
  const budgetVersion = value.budgetVersion === 2 ? 2 : 1;
  const ranges = forbidden
    ? [['manaCost',1,100],['cooldown',0.5,30],['duration',0.1,60]]
    : budgetVersion >= 2
      ? [['manaCost',6,tier>=2?80:45],['cooldown',2,24],['duration',0.1,tier>=2?30:8]]
      : [['manaCost',8,tier>=2?60:35],['cooldown',3,16],['duration',0.1,tier>=2?16:4]];
  for (const [key,min,max] of ranges) {
    if(!Number.isFinite(value[key]) || value[key]<min || value[key]>max) throw new Error(`${key}须在${min}—${max}之间`);
  }
  return {
    spaceVersion:value.spaceVersion??1,
    name:value.name,
    description:value.description,
    source:value.source,
    manaCost:value.manaCost,
    cooldown:value.cooldown,
    duration:value.duration,
    tier,
    ...(budgetVersion >= 2 ? { budgetVersion: 2 } : {}),
    ...(forbidden ? { forbidden: true } : {}),
  };
}

/** 仅在 QuickJS 隔离运行时内检验法术源码语法，不执行任何语句；无运行时则回退跳过。 */
export function compileCheckAbility(source) {
  if (typeof source !== 'string' || !source.trim()) throw new Error('法术源码不能为空');
  if (source.length > 24000) throw new Error('法术源码超过 24000 字符上限');
  if (!QuickJS) return;
  prepareAbilityRuntime();
  const context = sharedContext;
  let failed = true;
  try {
    currentDeadline = Date.now() + 15;
    takeValue(context, context.evalCode('"use strict";\n' + source, 'ability.js',
      { type: 'global', compileOnly: true })).dispose();
    failed = false;
  } finally {
    currentDeadline = Infinity;
    if (sharedRuntime?.hasPendingJob?.()) {
      disposeContext();
      sharedRuntime.dispose();
      sharedRuntime = null;
      if (!failed) throw new Error('语法检查不能留下待处理的微任务');
    } else if (failed) replaceContext();
  }
}

/** 每次调用使用新的法术词法帧；异常退出时回收整个上下文。 */
export function evaluate(source,view,event,memory={}) {
  prepareAbilityRuntime();
  const context = sharedContext;
  let sv, se, sm, result, failed = true;
  try {
    sv = context.newString(JSON.stringify(view));
    se = context.newString(JSON.stringify(event));
    sm = context.newString(JSON.stringify(memory));
    currentDeadline=Date.now()+15;
    const runner = runnerFor(context, source);
    result = takeValue(context, context.callFunction(runner, context.undefined, sv, se, sm));
    const json = context.typeof(result) === 'string' ? context.getString(result) : undefined;
    if(typeof json!=='string'||json.length>28000)throw new Error('能力输出为空或过大');
    const output=JSON.parse(json);
    if(!output||!Array.isArray(output.ops)||output.ops.length>20||!output.memory||Array.isArray(output.memory)||typeof output.memory!=='object'||JSON.stringify(output.memory).length>6000)throw new Error('能力须返回 ops 数组和 memory 对象');
    failed = false;
    return output;
  } finally {
    currentDeadline=Infinity;
    result?.dispose();
    sm?.dispose();
    se?.dispose();
    sv?.dispose();
    if (sharedRuntime?.hasPendingJob?.()) {
      // 同步法术留下的微任务属于整个运行时，不能随下一次调用继续执行。
      disposeContext();
      sharedRuntime.dispose();
      sharedRuntime = null;
      if (!failed) throw new Error('同步法术不能留下待处理的微任务');
    } else if (failed) replaceContext();
  }
}
