import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import { isMainThread, workerData } from 'node:worker_threads';
import {complete,completeTurn,providers,providerList,configuredProvider,redact} from './providers.mjs';
const root=path.dirname(fileURLToPath(import.meta.url));
const settingsFile=path.join(root,'settings.json');
export const settings=JSON.parse(fs.readFileSync(settingsFile,'utf8'));
/** 读取本次调用的用量目录，允许同一进程切换独立账本。 */
const usageDir=()=>process.env.ASHWOOD_USAGE_DIR||path.join(root,'data');
const runtimeConfigPath=()=>path.join(usageDir(),'model-settings.json');
export const REASONING_EFFORTS=Object.freeze(['low','medium','high']);
let runtimeConfigCache;
const contract=fs.readFileSync(path.join(root,'CONTRACT.md'),'utf8');
/** 在序列化边界逐个脱敏字符串，保留原始 JSON 结构与数值类型。 */
const serialize=(value,keys=[],space)=>JSON.stringify(value,(key,item)=>{
  if(key==='apiKey'||key==='baseUrl'||(key==='byok'&&typeof item!=='boolean'))return undefined;
  return typeof item==='string'?redact(item,keys):item;
},space);
/** 原子保存脱敏后的调用资料，不保存路由凭据。 */
const write=(file,value,keys=[])=>{const temp=`${file}.${randomUUID()}.tmp`;fs.writeFileSync(temp,serialize(value,keys,2),'utf8');fs.renameSync(temp,file);};

function runtimeConfig(){
  const file=runtimeConfigPath();
  let stamp;
  try{stamp=fs.statSync(file,{throwIfNoEntry:false});}catch{}
  if(!stamp){
    runtimeConfigCache=undefined;
    return;
  }
  const {mtimeMs,ctimeMs,size,ino}=stamp;
  if(runtimeConfigCache?.file!==file||runtimeConfigCache.mtimeMs!==mtimeMs||runtimeConfigCache.ctimeMs!==ctimeMs||runtimeConfigCache.size!==size||runtimeConfigCache.ino!==ino){
    let value;
    try{value=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
    runtimeConfigCache={file,mtimeMs,ctimeMs,size,ino,value};
  }
  return runtimeConfigCache.value;
}

/** 计算当前生效的厂商、基础模型、强模型及思考强度配置，支持环境变量覆盖。 */
function effectiveSettings(){
  const override=runtimeConfig();
  const envProvider=process.env.ASHWOOD_PROVIDER?.trim();
  const provider=envProvider&&Object.hasOwn(providers,envProvider)?envProvider:settings.provider;
  const allowedModels=providers[provider]?.models||[];
  const envModel=process.env.ASHWOOD_MODEL?.trim();
  const envStrongModel=process.env.ASHWOOD_STRONG_MODEL?.trim();
  const fallbackModel=provider===settings.provider?settings.model:(providers[provider]?.model||settings.model);
  const model=envModel&&allowedModels.includes(envModel)?envModel
    :override?.provider===provider&&override?.model&&allowedModels.includes(override.model)?override.model:fallbackModel;
  const strongModel=envStrongModel&&allowedModels.includes(envStrongModel)?envStrongModel:settings.strongModel;
  const reasoningEffort=REASONING_EFFORTS.includes(override?.reasoningEffort) ? override.reasoningEffort
    : REASONING_EFFORTS.includes(settings.reasoningEffort) ? settings.reasoningEffort : 'medium';
  return {...settings,provider,model,strongModel,reasoningEffort};
}

export function updateModelSettings({model,reasoningEffort}={}){
  const effective=effectiveSettings();
  const provider=effective.provider;
  const allowedModels=providers[provider]?.models||[];
  if(model!==undefined&&(typeof model!=='string'||!allowedModels.includes(model))){
    throw new Error('请选择当前厂商支持列表中的模型');
  }
  if(reasoningEffort!==undefined&&!REASONING_EFFORTS.includes(reasoningEffort)){
    throw new Error('思考强度仅支持 low、medium、high');
  }
  const file=runtimeConfigPath();
  fs.mkdirSync(path.dirname(file),{recursive:true});
  write(file,{provider,model:model??effective.model,reasoningEffort:reasoningEffort??effective.reasoningEffort});
  runtimeConfigCache=undefined;
}

/** 合并旧账本与追加日志；同一调用的最终状态覆盖进行中状态。 */
let usageCache;
const sameStamp = (a, b) => a?.ino === b?.ino && a?.size === b?.size &&
  a?.ctimeMs === b?.ctimeMs && a?.mtimeMs === b?.mtimeMs;

/** 明细在临时索引按调用编号去重，常驻内存只保存两种可见范围的累计值。 */
class UsageIndex {
  constructor(){
    this.db=new DatabaseSync('');
    this.db.exec('CREATE TABLE calls(id TEXT PRIMARY KEY,data TEXT)');
    this.get=this.db.prepare('SELECT data FROM calls WHERE id=?');
    this.put=this.db.prepare('INSERT INTO calls VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data');
    this.remove=this.db.prepare('DELETE FROM calls WHERE id=?');
    this.publicCalls=0;
    this.totals=[false,true].map(()=>({calls:0,inputTokens:0,outputTokens:0,groups:new Map()}));
  }
  account(row,sign){
    if (!row || row.kind==='job-start') return;
    if (!row.byok) this.publicCalls+=sign;
    const visible=!row.byok && Object.hasOwn(providers,row.provider) &&
      !row.attempts?.some(a=>a.byok || !Object.hasOwn(providers,a.provider));
    for (const total of visible?this.totals:[this.totals[0]]) {
      total.calls+=sign;
      total.inputTokens+=sign*(Number(row.usage?.input_tokens)||0);
      total.outputTokens+=sign*(Number(row.usage?.output_tokens)||0);
      if (!['completed','failed'].includes(row.status)) continue;
      const attempts=row.attempts?.length?row.attempts:[{...row,success:row.status==='completed'}];
      for(const {provider,model,success,elapsedMs} of attempts){
        if(!provider||!model)continue;
        const key=JSON.stringify([provider,model]);
        const g=total.groups.get(key)??{provider,model,calls:0,successes:0,failures:0,elapsed:0};
        g.calls+=sign;
        g[success?'successes':'failures']+=sign;
        g.elapsed+=sign*(Number(elapsedMs)||0);
        if(g.calls)total.groups.set(key,g);else total.groups.delete(key);
      }
    }
  }
  replace(key,row){
    const old=this.get.get(key)?.data;
    if(old)this.account(JSON.parse(old),-1);
    if(row){this.put.run(key,JSON.stringify(row));this.account(row,1);}
    else this.remove.run(key);
    return old;
  }
  accept(row,unfinished=false){
    if(!row||typeof row!=='object')return;
    const key=row.id==null?'anonymous:'+randomUUID():JSON.stringify(row.id);
    const previous=this.replace(key,row);
    if(unfinished)this.unfinished={key,previous};
  }
}
function usageIndex() {
  const directory = path.resolve(usageDir());
  const legacyFile = path.join(directory, 'usage.json'), logFile = path.join(directory, 'usage.jsonl');
  const legacy = fs.statSync(legacyFile, { throwIfNoEntry: false });
  const log = fs.statSync(logFile, { throwIfNoEntry: false });
  const old = usageCache;
  const sameBase = old?.directory === directory && sameStamp(legacy, old.legacy);
  if (sameBase && sameStamp(log, old.log)) return old;
  const appended = sameBase && log && old.log && log.ino === old.log.ino &&
    log.size > old.log.size && log.mtimeMs >= old.log.mtimeMs;
  if(!appended){ old?.rows.db.close(); usageCache=undefined; }
  const rows = appended ? old.rows : new UsageIndex();
  try {
    rows.db.exec('BEGIN');
    if(rows.unfinished){
      const {key,previous}=rows.unfinished;
      rows.replace(key,previous && JSON.parse(previous));
      rows.unfinished=null;
    }
    const parse = text => { try { return JSON.parse(text); } catch { return null; } };
    if (!appended && legacy) {
      const history = parse(fs.readFileSync(legacyFile, 'utf8'));
      if (Array.isArray(history)) for (const row of history) rows.accept(row);
    }
    let tail = appended ? old.tail : Buffer.alloc(0);
    let offset = appended ? old.log.size : 0;
    if (log && offset < log.size) {
      const fd = fs.openSync(logFile, 'r');
      try {
        const block = Buffer.allocUnsafe(Math.min(65536, log.size - offset));
        while (offset < log.size) {
          const count = fs.readSync(fd, block, 0, Math.min(block.length, log.size - offset), offset);
          if (!count) break;
          offset += count;
          const bytes = Buffer.concat([tail, block.subarray(0, count)]);
          let start = 0, end;
          while ((end = bytes.indexOf(10, start)) !== -1) {
            rows.accept(parse(bytes.toString('utf8', start, end)));
            start = end + 1;
          }
          tail = Buffer.from(bytes.subarray(start));
        }
      } finally { fs.closeSync(fd); }
    }
    // 完整但无换行的尾记录仅进入当前快照，等候后续字节时保留原始缓冲。
    if (tail.length) {
      rows.accept(parse(tail.toString('utf8')),true);
    }
    rows.db.exec('COMMIT');
    usageCache = { directory, legacy, log, rows, tail };
  } catch (error) {
    rows.db.close();
    usageCache=undefined;
    throw error;
  }
  return usageCache;
}

export function ledger() {
  const rows=usageIndex().rows.db.prepare('SELECT data FROM calls ORDER BY rowid').iterate();
  return Array.from(rows,r=>JSON.parse(r.data)).filter(r=>r.kind!=='job-start');
}
// null 取消累计测试额度限制，同时保留实际用量记账。
export const modelBudgetReached=(count,limit=settings.maxCalls)=>Number.isFinite(limit)&&(count??usageIndex().rows.publicCalls)>=limit;
/** 追加模型调用元数据；BYOK 仅有布尔标记，不包含凭据对象。 */
function recordCall(entry,keys=[]){
  try{
    const usageJsonlPath=path.join(usageDir(),'usage.jsonl');
    fs.mkdirSync(path.dirname(usageJsonlPath),{recursive:true});
    fs.appendFileSync(usageJsonlPath,serialize(entry,keys)+'\n','utf8');
  }catch(err){console.warn('recordCall failed:',redact(err?.message||err,keys));}
}

/** 可取消的重试等待，在退出时释放监听器。 */
const sleep=(ms,signal)=>new Promise((resolve,reject)=>{if(signal?.aborted)return reject(new Error('已取消创造'));const onAbort=()=>{clearTimeout(timer);reject(new Error('已取消创造'));};const timer=setTimeout(()=>{signal?.removeEventListener?.('abort',onAbort);resolve();},ms);signal?.addEventListener?.('abort',onAbort,{once:true});});
/** 只重试限流与临时上游故障。 */
const isRetryableError=error=>/(?:HTTP|status)\s*(429|5\d\d)\b/.test(String(error?.message||error))||[429,500,502,503,504].includes(error?.status);
/** 显式 BYOK 优先，否则读取 Worker 瞬态凭据；站内路由支持无密钥回退。 */
function resolveRoute(options,effective=effectiveSettings()){
  const byok=options?.byok??(!isMainThread&&workerData?.byok?workerData.byok:null);
  if(byok)return {byok,provider:'byok',model:byok.model};
  const provider= configuredProvider(options?.provider ?? effective.provider, options?.excludeProviders);
  if(!provider)throw new Error('未配置可用的环境变量密钥，请在设置中选择创造助手');
  const p=providers[provider];
  return {byok:null,provider,model:p.models.includes(effective.model)?effective.model:p.model};
}
/** 返回需从落盘内容中清除的 BYOK 凭据及规范化地址。 */
function routeSecrets(route){
  const {apiKey,baseUrl}=route.byok||{};
  return [apiKey,baseUrl,typeof baseUrl==='string'?baseUrl.trim().replace(/\/+$/,''):null].filter(Boolean);
}
/** 构造无敏感原始 cause/stack 的错误，并保留重试与记账所需字段。 */
function cleanError(error,keys){
  const clean=new Error(redact(error?.message||'模型请求失败',keys));
  clean.code=error.code;clean.status=error.status;clean.triedProviders=error.triedProviders;clean.usage=error.usage?JSON.parse(serialize(error.usage,keys)):null;
  return clean;
}
const needsStrongModel=(taskKind,turnIndex)=>turnIndex>=4||['fusion','maintenance-v2','world-blueprint'].includes(taskKind);
/** 解析本轮实际模型：复杂任务或从第 5 轮起使用强模型。 */
export function resolveTurnModel(options={},effective=effectiveSettings()){
  const {taskKind='ability',turnIndex=0,baseModel=effective.model,provider=effective.provider,strongModel=effective.strongModel}=options;
  const allowed=providers[provider]?.models||[];
  if(!needsStrongModel(taskKind,turnIndex))return baseModel;
  if (allowed.includes(strongModel)) return strongModel;
  if (provider === 'openai') return 'gpt-6.2-astra';
  if ((provider === 'dashscope' || provider === 'qianwen-plan') && allowed.includes('qwen3.8-max')) return 'qwen3.8-max';
  return baseModel;
}
if(settings.strongModel&&!(providers[settings.provider]?.models||[]).includes(settings.strongModel)){
  console.warn(`[model] strongModel "${settings.strongModel}" 不在厂商 ${settings.provider} 可用列表中，已安全回退至 ${settings.model}`);
}
/** 返回站内模型配置和不含凭据的累计用量。 */
export function modelState({ multiuser = false } = {}){
  const effective=effectiveSettings();
  const {groups,...summary}=usageIndex().rows.totals[Number(Boolean(multiuser))];
  summary.statsByModel=Array.from(groups.values(),({elapsed,...g})=>({...g,
    successRate:g.successes/g.calls,avgElapsedMs:Math.round(elapsed/g.calls)}));
  const allowedModels=providers[effective.provider]?.models||[];
  return {
    provider:effective.provider,model:effective.model,
    strongModel:allowedModels.includes(effective.strongModel)?effective.strongModel:null,
    reasoningEffort:effective.reasoningEffort,allowedModels:[...allowedModels],allowedReasoningEfforts:[...REASONING_EFFORTS],
    providers:providerList(), ...summary, canConfigureModel: !multiuser, maxCalls:effective.maxCalls,
  };
}
/** 保存已配置厂商的合法模型选择，配置文件只包含公开参数。 */
export function configure(provider,model){
  if(!providerList().some(p=>p.id===provider&&p.configured))throw new Error('这个厂商还没有可用的环境变量密钥');
  if(!providers[provider].models.includes(model))throw new Error('请选择列表中的模型');
  settings.provider=provider;settings.model=model;write(settingsFile,settings);
  if(effectiveSettings().model!==model)updateModelSettings({model});
}
/** 生成能力并记录脱敏资料；BYOK 不占用站内模型预算。 */
export async function generate({request,tier,previous,feedback,signal,jobId,options}){
  const route=resolveRoute(options),keys=routeSecrets(route);
  if(!route.byok&&modelBudgetReached())throw new Error('本次试玩的创造调用预算已用完。已有能力仍可无限复用；下一轮可调整本地预算。');
  if(signal?.aborted)throw new Error('已取消创造');
  const id=randomUUID(),folder=path.join(root,'generated',id);fs.mkdirSync(folder,{recursive:true});
  const prompt=[previous?'REVISE the supplied ability, preserving all original requirements except the player\'s explicit requested changes.':'CREATE a new ability from the player intent. The combat engine supports runtime abilities through the contract below.',
    'Implement the actual requested logic. Do not substitute a fixed skill, relabel a basic attack, or hide an unsupported essential behavior. Return ONLY the full JSON object. Chinese player-facing name/description/reason. The host handles checking, installation, mana and cooldown. Do not add tools or ask the user to review code.',contract,
    JSON.stringify({playerRequest:request,unlockedTier:tier,previousAbility:previous||null,executionFeedback:feedback||null})].join('\n\n');
  fs.writeFileSync(path.join(folder,'prompt.txt'),redact(prompt,keys));write(path.join(folder,'request.json'),{request,tier,previous,feedback,jobId},keys);
  const record={id,jobId,sessionKey:options?.sessionKey||process.env.ASHWOOD_SESSION_KEY||null,provider:route.provider,model:route.model,...(route.byok?{byok:true}:{}),attempts:[],status:'running',startedAt:new Date().toISOString(),usage:null};recordCall(record,keys);const start=Date.now();
  try{
    const output=await complete({...route,prompt,signal,onAttempt:a=>record.attempts.push(a),timeoutMs:settings.timeoutMs,safetyOptions:options?.safetyOptions});
    record.provider=output.provider||record.provider;record.model=output.model||record.model;
    write(path.join(folder,'provider-response.json'),output.response,keys);write(path.join(folder,'response.json'),output.result,keys);record.usage=output.usage;
    if(typeof output.result.supported!=='boolean'||typeof output.result.source!=='string')throw new Error('模型没有返回完整的能力格式');
    record.status='completed';record.elapsedMs=Date.now()-start;record.sourceHash=createHash('sha256').update(output.result.source).digest('hex');recordCall(record,keys);
    return {id,result:output.result,record};
  }catch(error){const clean=cleanError(error,keys);if(record.attempts.length)record.attempts.at(-1).success=false;record.status='failed';record.error=clean.message;record.elapsedMs=Date.now()-start;recordCall(record,keys);throw clean;}
}

/** 执行一轮工具调用，保留强模型路由和可取消的指数退避。 */
export async function agentTurn({messages,tools,signal,jobId,folder,turnIndex,taskKind,retryBaseMs=250,options}){
  const effective=effectiveSettings();
  const route=resolveRoute(options,effective),keys=routeSecrets(route);
  if(!route.byok&&modelBudgetReached())throw new Error('本地测试调用上限已用完，当前程序与试演记录已保存。');
  if(signal?.aborted)throw new Error('已取消创造');
  const effectiveTurnIndex=turnIndex??options?.turnIndex??messages.filter(m=>m.role==='assistant').length;
  const effectiveTaskKind=taskKind??options?.taskKind??'ability';
  const targetModel=route.byok?(options?.byokModel||route.model):resolveTurnModel({taskKind:effectiveTaskKind,turnIndex:effectiveTurnIndex,provider:route.provider,baseModel:route.model},effective);
  const reasoningEffort=options?.reasoningEffort??(needsStrongModel(effectiveTaskKind,effectiveTurnIndex)?'high':effective.reasoningEffort);
  const id=randomUUID(),record={id,jobId,sessionKey:options?.sessionKey||process.env.ASHWOOD_SESSION_KEY||null,provider:route.provider,model:targetModel,...(route.byok?{byok:true}:{}),taskKind:effectiveTaskKind,attempts:[],status:'running',startedAt:new Date().toISOString(),usage:null,kind:'coding-agent-turn'};
  recordCall(record,keys);const started=Date.now(),turnFolder=path.join(folder,'calls',id);fs.mkdirSync(turnFolder,{recursive:true});
  write(path.join(turnFolder,'request.json'),{model:record.model,taskKind:effectiveTaskKind,turnIndex:effectiveTurnIndex,messageCount:messages.length,newMessages:messages.slice(-4),toolNames:(tools||[]).map(t=>t.function?.name||t.name)},keys);
  try{
    let output;
    for(let attempt=0;attempt<3;attempt++){
      try{
        output=await completeTurn({...route,model:targetModel,messages,tools,signal,
          onAttempt:a=>record.attempts.push(a),excludeProviders:options?.excludeProviders,
          excludeModels:options?.excludeModels,
          reasoningEffort,timeoutMs:effective.timeoutMs,safetyOptions:options?.safetyOptions,
          onRaw:raw=>fs.writeFileSync(path.join(turnFolder,'provider-response.txt'),redact(raw,keys))});
        break;
      }catch(error){
        if(attempt>=2||!isRetryableError(error)||(error?.triedProviders||1)>1||signal?.aborted)throw error;
        await sleep(retryBaseMs*(3**attempt),signal);
      }
    }
    record.provider=output.provider||record.provider;record.model=output.model||record.model;
    record.usage=output.usage;record.status='completed';record.elapsedMs=Date.now()-started;record.finishReason=output.finishReason;recordCall(record,keys);
    write(path.join(turnFolder,'response.json'),output.response,keys);
    const byokModels=route.byok?[route.byok.model,...(route.byok.fallbackModels||[])].filter(Boolean):undefined;
    return {id,...output,...(byokModels?{byokModels}:{})};
  }catch(error){const clean=cleanError(error,keys);if(record.attempts.length)record.attempts.at(-1).success=false;record.status='failed';record.usage=clean.usage;record.error=clean.message;record.elapsedMs=Date.now()-started;recordCall(record,keys);clean.callId=id;throw clean;}
}
