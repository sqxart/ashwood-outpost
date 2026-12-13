// Loaded only by the deterministic server/Worker acceptance child process.
// Rejects any accidental real model fetch and records the tier actually sent.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { settings } from '../../model.mjs';
settings.provider='deepseek';settings.model='offline';settings.maxCalls=null;
process.env.DEEPSEEK_API_KEY='offline-fixture';
globalThis.fetch=async (_url,options)=>{
  if(process.env.ASHWOOD_OFFLINE_DELAY_MS)await new Promise(r=>setTimeout(r,Number(process.env.ASHWOOD_OFFLINE_DELAY_MS)));
  const body=JSON.parse(options.body),initial=JSON.parse(body.messages.find(m=>m.role==='user').content);
  appendFileSync(join(process.env.ASHWOOD_USAGE_DIR,'model-tiers.jsonl'),JSON.stringify({tier:initial.unlockedTier,request:initial.playerRequest})+'\n');
  const denied=initial.playerRequest.includes('越级');
  const op=denied?"{type:'shield',amount:5,duration:1}":"{type:'burst',x:v.target.x,y:v.target.y,radius:1.2,damage:3,element:'fire'}";
  const candidate={name:'确定性初阶火种',description:'在目标位置造成小范围火焰伤害',requirements:['在目标位置造成范围伤害'],manaCost:16,cooldown:3,duration:1,spaceVersion:2,source:`function step(v,e,m){return {ops:e.type==='cast'?[${op}]:[],memory:m}}`};
  if(initial.playerRequest.includes('回放'))Object.assign(candidate,{manaCost:35,source:"function step(v,e,m){return {ops:e.type==='cast'?[{type:'burst',x:v.target.x,y:v.target.y,radius:2,damage:18,element:'fire'}]:[],memory:m}}"});
  if(initial.playerRequest.includes('植物'))Object.assign(candidate,{name:'确定性植物图腾',source:"function step(v,e,m){return {ops:e.type==='cast'?[{type:'burst',x:v.target.x,y:v.target.y,radius:1.2,damage:3,element:'plant'},{type:'decoy',x:v.target.x,y:v.target.y,radius:.3,duration:4,element:'plant'}]:[],memory:m}}"});
  const written=body.messages.some(m=>m.role==='tool');
  const name=written?'submit_module':'write_module',args=written?{summary:'真实沙箱已验证范围伤害'}:candidate;
  return {ok:true,text:async()=>JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'offline-'+body.messages.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]},finish_reason:'tool_calls'}],usage:{prompt_tokens:1,completion_tokens:1}})};
};
