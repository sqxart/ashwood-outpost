import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { getQuickJS, QuickJSContext, QuickJSRuntime } from 'quickjs-emscripten';
import { evaluate } from '../ability.mjs';
import { runCodingAgent } from '../coding-agent.mjs';
import { ECONOMY } from '../src/economy.mjs';
import { Research } from '../src/research.mjs';
import { StreamingWorld } from '../src/world.mjs';
import { WorldStore } from '../src/store.mjs';

const root=dirname(dirname(fileURLToPath(import.meta.url)));
const folder=mkdtempSync(join(tmpdir(),'ashwood-phase2a-'));
test.after(()=>rmSync(folder,{recursive:true,force:true}));
const source=`function step(v,e,m){return {ops:e.type==='cast'?[{type:'burst',x:v.target.x,y:v.target.y,z:v.target.z,radius:1,damage:2,element:'fire'},{type:'end'}]:[],memory:m}}`;
const candidate={spaceVersion:2,name:'试演星火',description:'在指定位置造成一次小范围伤害。',manaCost:16,cooldown:3,duration:1,source,requirements:['在指定位置造成一次小范围伤害']};
const scenario=value=>({name:`星火伤害检查-${value}`,scene:'outpost',hero:{x:16,y:16,z:0},target:{x:16,y:10,z:0},enemies:[{id:'dummy',x:16,y:10,z:0,hp:100}],duration:1,checks:[{name:'命中目标的实际伤害',metric:'totalDamage',op:'eq',value}]});
/** 用确定性的工具调用模拟模型，不发起外部请求。 */
function calls(...items){return {id:'mock-turn',message:{role:'assistant',content:null,tool_calls:items.map(([name,args],i)=>({id:`call-${i}`,type:'function',function:{name,arguments:JSON.stringify(args)}}))}};}

test('QuickJS 单例隔离全局与内存，15ms 中断死循环后仍可继续使用',async t=>{
  const quickJS=await getQuickJS(),original=quickJS.newRuntime;
  let creations=0;
  quickJS.newRuntime=function(...args){creations++;return original.apply(this,args);};
  try{
    const program='var count=0;function step(v,e,m){count++;m.count=(m.count||0)+1;return {ops:[],memory:{count:m.count,global:count}}}';
    const memory={count:8};
    for(let i=0;i<12;i++)assert.deepEqual(evaluate(program,{}, {},memory),{ops:[],memory:{count:9,global:1}});
    assert.deepEqual(memory,{count:8});
    const start=performance.now();
    assert.throws(()=>evaluate('function step(v,e,m){while(true){}}',{},{}),/interrupt/i);
    const elapsed=performance.now()-start;
    assert.ok(elapsed<80,`死循环中断耗时 ${elapsed.toFixed(1)}ms`);
    t.diagnostic(`死循环中断 ${elapsed.toFixed(1)}ms`);
    assert.deepEqual(evaluate(program,{},{}),{ops:[],memory:{count:1,global:1}});
    assert.ok(creations<=1,'连续求值和普通脚本中断应复用同一运行时');
  }finally{quickJS.newRuntime=original;}
});

test('QuickJS 每次重建声明帧，清除字符串、Symbol 和 eval 写入的全局属性',()=>{
  const program=`
    var count = 0;
    let local = 2;
    const topThis = this;
    function once(){ return ++count + local++; }
    function step(v,e,m) {
      const symbol = Symbol.for('phase2a');
      const clean = !Reflect.has(globalThis, symbol) && !('scratch' in globalThis) && !('fromEval' in globalThis);
      globalThis[symbol] = globalThis.scratch = once();
      eval('globalThis.fromEval = 1');
      return {ops:[],memory:{clean,count,local,strict:this===undefined && topThis===undefined}};
    } // 保留行尾注释`;
  for(let i=0;i<3;i++)
    assert.deepEqual(evaluate(program,{},{}).memory,{clean:true,count:1,local:3,strict:true});
  assert.deepEqual(evaluate('const step=()=>({ops:[],memory:{outer:typeof once}})',{},{}).memory,{outer:'undefined'});
  assert.throws(()=>evaluate('function step(){undeclaredPhase2a=1}',{},{}),/undeclaredPhase2a/);
  for(const invalid of ['function step( {','return 1;','export function step(){}'])
    assert.throws(()=>evaluate(invalid,{},{}),Error);
  assert.deepEqual(evaluate(program,{},{}).memory,{clean:true,count:1,local:3,strict:true});
});

test('QuickJS 冻结内置函数、原型与全局绑定，实例和 JSON 传参保持可用',()=>{
  const program=`function step(v,e,m){
    const mutations=[
      ()=>{Array.prototype.push=null}, ()=>{Object.prototype.polluted=1}, ()=>{JSON.parse=null},
      ()=>{globalThis.Reflect=null}, ()=>{Object.getPrototypeOf([].values()).next=null}
    ];
    let blocked=0;
    for(const change of mutations) try{change()}catch(err){if(err instanceof TypeError) blocked++}
    const array=Array.from(new Set([v.x,v.x]));array.push(e.y);
    const map=new Map([['values',array]]);
    return {ops:[],memory:{...m,blocked,values:map.get('values'),polluted:'polluted' in {},
      protoKey:Object.hasOwn(v,'__proto__'),date:new Date(1000).getTime(),regexp:/ash/.test('ashwood'),
      error:new Error('ok').message,typed:new Uint8Array(array)[1]}};
  }`;
  const view=JSON.parse('{"x":1,"__proto__":{"user":true}}');
  for(let i=0;i<2;i++) assert.deepEqual(evaluate(program,view,{y:2},{prior:true}).memory,{
    prior:true,blocked:5,values:[1,2],polluted:false,protoKey:true,date:1000,regexp:true,error:'ok',typed:2});
});

test('QuickJS 64 条 LRU 命中时续期，淘汰和重建时释放对应的 VM 句柄',t=>{
  const called=[], contexts=[];
  const call=QuickJSContext.prototype.callFunction;
  t.mock.method(QuickJSContext.prototype,'callFunction',function(runner,receiver,...args){
    if(args.length===3){called.push(runner);contexts.push(this);}
    return call.call(this,runner,receiver,...args);
  });
  function run(index){
    const program=`function step(){return {ops:[],memory:{index:${index}}}}`;
    assert.equal(evaluate(program,{},{}).memory.index,index);
    return called.at(-1);
  }
  const first=Array.from({length:64},(_,i)=>run(i));
  assert.equal(run(0),first[0]);
  for(let i=64;i<80;i++)run(i);
  assert.equal(new Set(contexts).size,1);
  assert.equal(new Set(called.filter(handle=>handle.alive)).size,64);
  assert.ok(first.slice(1,17).every(handle=>!handle.alive));
  assert.equal(run(0),first[0]);
  assert.notEqual(run(1),first[1]);
  assert.throws(()=>evaluate('function step(){throw Error("reset cache")}',{},{}),/reset cache/);
  assert.ok(called.every(handle=>!handle.alive));
  assert.ok(contexts.every(context=>!context.alive));
  assert.ok(run(0).alive);
});

test('QuickJS 不可删全局、超时、OOM 与脚本异常均就地更换上下文',async t=>{
  const quickJS=await getQuickJS(), runtime=t.mock.method(quickJS,'newRuntime');
  const contexts=t.mock.method(QuickJSRuntime.prototype,'newContext');
  const healthy='function step(){return {ops:[],memory:{clean:!("stuck" in globalThis) && !("partial" in globalThis)}}}';
  assert.equal(evaluate(healthy,{},{}).memory.clean,true);
  for(const [body,expected] of [
    ['Object.defineProperty(globalThis,"stuck",{value:1,configurable:false});return {ops:[],memory:{}}',/sandbox_context_fouled/],
    ['Object.preventExtensions(globalThis);return {ops:[],memory:{}}',/sandbox_context_fouled/],
    ['while(true){}',/interrupt/i],
    ['new ArrayBuffer(16*1024*1024)',/out of memory/i],
    ['throw new Error("partial write")',/partial write/]
  ]){
    const before=contexts.mock.callCount();
    assert.throws(()=>evaluate(`function step(){globalThis.partial=true;${body}}`,{},{}),expected);
    assert.equal(contexts.mock.callCount(),before+1);
    assert.equal(evaluate(healthy,{},{}).memory.clean,true);
    assert.equal(contexts.mock.callCount(),before+1);
  }
  assert.ok(runtime.mock.callCount()<=1);
});

test('Agent 首轮内联契约并预置源码，写入即自动试演，新意图覆盖旧失败后直接提交',async()=>{
  let round=0,workspace;
  const result=await runCodingAgent({request:'在指定位置释放一团小星火',tier:2,previous:{id:'base',...candidate},outputRoot:join(folder,'agent'),maxTurns:3,
    turn:async({messages,folder:working})=>{
      workspace=working;
      if(round++===0){
        const contract=readFileSync(join(root,'CONTRACT.md'),'utf8');
        assert.ok(messages[0].content.includes(contract));
        for(const keyword of ['spaceVersion','run_trial','manaCost'])assert.ok(messages[0].content.includes(keyword));
        assert.equal(JSON.parse(messages[1].content).previousAbility.source,source);
        assert.equal(readFileSync(join(working,'module.js'),'utf8'),source);
        return calls(['write_module',candidate],['run_trial',{scenario:scenario(999)}]);
      }
      if(round===2){
        const write=JSON.parse(messages.find(m=>m.role==='tool').content);
        assert.equal(write.automaticSuite.passed,true);
        assert.equal(write.automaticSuite.reportId,'trial-1');
        assert.ok(write.automaticSuite.summary.scenarios.length>=3);
        assert.equal(JSON.parse(messages.at(-1).content).passed,false);
        return calls(['run_trial',{scenario:scenario(2)}]);
      }
      assert.equal(JSON.parse(messages.at(-1).content).passed,true);
      return calls(['submit_module',{summary:'已验证指定位置的星火造成两点伤害，并通过多楼层试演。'}]);
    }});
  const inspector=result.candidate.inspector;
  assert.ok(inspector.rounds>0);
  assert.equal(inspector.revisions,1);
  assert.ok(inspector.elapsedMs>=0);
  assert.equal(inspector.budgetLimit,32);
  assert.equal(inspector.sandboxTimeoutMs,15);
  assert.equal(inspector.source,source);
  assert.deepEqual(new Set(inspector.passedTrials.map(t=>t.kind)),new Set(['suite','custom']));
  assert.ok(inspector.passedTrials.every(t=>t.passed&&t.id&&t.name));
  const state=JSON.parse(readFileSync(join(workspace,'agent-state.json'),'utf8'));
  assert.equal(state.intentCases.length,1);
  assert.equal(state.intentCases[0].latestReport,'trial-3');
  assert.deepEqual(state.debugging,[]);
  assert.equal(state.reports.length,3);
  assert.equal(JSON.parse(readFileSync(join(workspace,'reports/trial-2.json'),'utf8')).report.passed,false);
  assert.equal(readdirSync(join(workspace,'reports')).length,3);
  assert.equal(JSON.parse(readFileSync(join(workspace,'response.json'),'utf8')).inspector.source,source);
});

test('续作只恢复最新意图义务，缺失契约的隔离工作区也能完成闭环',async()=>{
  const outputRoot=join(folder,'resume');
  let generationId;
  await assert.rejects(runCodingAgent({request:'续作星火测试',jobId:'resume-job',tier:2,outputRoot,maxTurns:1,runtimeRoot:folder,
    turn:async()=>calls(['write_module',candidate],['run_trial',{scenario:scenario(2)}])}),error=>{generationId=error.generationId;return /开发上限/.test(error.message);});
  const filename=join(outputRoot,generationId,'agent-state.json'),saved=JSON.parse(readFileSync(filename,'utf8'));
  saved.intentCases.push({id:'obsolete',latestReport:'old-failure',scenario:scenario(999)});
  saved.reports.unshift({id:'old-failure',custom:true,intentChecks:true,caseId:'obsolete',scenario:scenario(999),report:{passed:false,errors:['旧探针失败']}});
  saved.debugging.push({key:'obsolete',repeats:5,inspectedAt:0});
  writeFileSync(filename,JSON.stringify(saved));
  const result=await runCodingAgent({request:'续作星火测试',jobId:'resume-job',tier:2,outputRoot,maxTurns:1,runtimeRoot:folder,resumeGenerationId:generationId,
    turn:async()=>calls(['submit_module',{summary:'续作保留当前通过的意图场景。'}])});
  assert.equal(result.trial.intentCases.length,1);
  assert.equal(JSON.parse(readFileSync(filename,'utf8')).intentCases.length,1);
});

test('连续自动套件失败仍可修订；第 4 次重复未读时才要求读报告，读后可继续',async()=>{
  let writes=0,workspace;
  const report={passed:false,errors:['需要修复的运行错误'],scenarios:[]};
  const result=await runCodingAgent({request:'修复星火测试',tier:2,outputRoot:join(folder,'retry'),maxTurns:2,
    trialFunctions:{runAbilitySuite:()=>++writes<=4?report:{passed:true,errors:[],scenarios:[]},trialAbility:()=>({passed:true,errors:[]})},
    turn:async({messages,folder:working})=>{
      workspace=working;
      if(writes===0)return calls(...Array.from({length:5},()=>['write_module',candidate]));
      const responses=messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
      assert.equal(responses.filter(r=>r.automaticSuite).length,4);
      assert.ok(responses.at(-1).error.includes('read_trial'));
      return calls(['read_trial',{reportId:'trial-4',section:'errors'}],['write_module',candidate],['run_trial',{scenario:scenario(2)}],['submit_module',{summary:'读报告后已修复套件错误。'}]);
    }});
  assert.equal(result.candidate.inspector.revisions,5);
  assert.equal(JSON.parse(readFileSync(join(workspace,'agent-state.json'),'utf8')).debugging.length,0);
});

test('魔力文案及世界、研究公开元数据保留完整源码，历史说明按展示层统一术语',()=>{
  assert.equal(ECONOMY.upgrades.maxMana.label,'魔力上限');
  const store=new WorldStore(join(folder,'metadata.sqlite'));
  try{
    const game=new StreamingWorld(store,{startTier:2});
    game.recordSkill({...candidate,id:'generated-inspector',version:2,inspector:{rounds:3,revisions:4,elapsedMs:1500,source:'过时源码'}});
    const library=game.snapshot().library;
    for(const skill of library){assert.ok(skill.source);assert.equal(skill.inspector.source,skill.source);assert.equal(skill.inspector.sandboxTimeoutMs,15);assert.ok(!skill.description.includes('灵力'));}
    const generated=library.at(-1);assert.equal(generated.inspector.rounds,3);assert.equal(generated.inspector.revisions,4);
    const research=new Research(join(folder,'metadata'));
    research.jobs=[{id:'old',status:'ready',result:{candidate:{...candidate,version:2}}},{id:'new',status:'ready',result:{candidate:generated}}];
    for(const job of research.public().jobs){assert.equal(job.candidate.source,source);assert.equal(job.candidate.inspector.source,source);assert.equal(job.candidate.inspector.sandboxTimeoutMs,15);}
    assert.equal(research.public().candidate.inspector.elapsedMs,1500);
  }finally{store.close();}
});

test('阶段 2A 修改与新增模块均通过 Node 语法检查',()=>{
  for(const filename of ['ability.mjs','coding-agent.mjs','server.mjs','world.mjs','trial.mjs','src/world.mjs','src/research.mjs','src/inspector.mjs','src/economy.mjs','public/app.mjs','public/workshop-ui.mjs','tests/phase2a.test.mjs','tests/persistence.test.mjs','tests/profile.test.mjs','tests/workshop.test.mjs','tests/verify-process.mjs','scripts/verify-browser-layers.mjs']){
    const result=spawnSync(process.execPath,['--check',filename],{cwd:root,stdio:'inherit',windowsHide:true});
    assert.equal(result.status,0,`${filename}: ${result.stderr||result.error||''}`);
  }
});
