import { mergeSnapshot, snapshotChanges } from '../public/snapshot.mjs';

const generation=Date.now();
let serial=generation*1000;
const histories=new WeakMap();
export const snapshotGeneration=generation;
export const findSnapshot=(game,order)=>histories.get(game)?.get(Number(order));

/** 按 JSON 语义复制运行态。与旧帧相同的子树沿用其独立副本。 */
export function cloneJsonFrame(value,previous,key=''){
  if(value===null||typeof value==='string'||typeof value==='boolean')return value;
  if(typeof value==='number')return Number.isFinite(value)?(value===0?0:value):null;
  if(typeof value==='bigint')throw new TypeError('快照无法编码大整数');
  if(typeof value!=='object')return undefined;
  if(typeof value.toJSON==='function'){
    value=value.toJSON(key);
    if(value===null||typeof value==='string'||typeof value==='boolean')return value;
    if(typeof value==='number')return Number.isFinite(value)?(value===0?0:value):null;
    if(typeof value!=='object')return undefined;
  }
  if(Array.isArray(value)){
    let out=Array.isArray(previous)&&previous.length===value.length?previous:new Array(value.length);
    for(let i=0;i<value.length;i++){
      const item=cloneJsonFrame(value[i],previous?.[i],String(i))??null;
      if(out===previous && item!==out[i])out=previous.slice();
      if(out!==previous)out[i]=item;
    }
    return out;
  }
  const base=previous && typeof previous==='object' && !Array.isArray(previous)?previous:null;
  let out=base;
  for(const name of Object.keys(value)){
    const item=cloneJsonFrame(value[name],base?.[name],name);
    if(item===undefined){
      if(base && Object.hasOwn(base,name)){
        if(out===base)out={...base};
        delete out[name];
      }
      continue;
    }
    if(out===base && (!base || item!==base[name]))out={...base};
    if(out!==base){
      if(name==='__proto__')Object.defineProperty(out,name,{value:item,enumerable:true,configurable:true,writable:true});
      else out[name]=item;
    }
  }
  if(base){
    for(const name in base){
      if(Object.hasOwn(base,name)&&!Object.hasOwn(value,name)){
        if(out===base)out={...base};
        delete out[name];
      }
    }
  }
  return out??{};
}

function staticMask(r) {
  if (!r) return 0;
  return (r.chunks !== null ? 1 : 0)
    | (r.space !== null ? 2 : 0)
    | (r.worlds !== null ? 4 : 0)
    | (r.library !== null ? 8 : 0)
    | (r.relicCatalog !== null ? 16 : 0)
    | (r.trialManuals !== null ? 32 : 0)
    | (r.profile !== null ? 64 : 0)
    | (r.hub !== null ? 128 : 0)
    | (r.combat && r.combat.skills !== null ? 256 : 0);
}

/** 比较候选帧时保留编码结果，HTTP 与推流可直接发送选中的字符串。 */
export function encodeSnapshot(game,payload,base,{needWire=false,force=true,delta=true}={}){
  const raw=cloneJsonFrame(payload,base?.frame);
  let frame=base?mergeSnapshot(base.frame,raw):raw;
  const mask=staticMask(raw);
  const slimTransition=!delta && base && mask!==base.staticMask;
  const changes=base?snapshotChanges(base.frame,frame):null;
  if(!force && !slimTransition && changes && changes.every(([path])=>path.length===1&&path[0]==='savedAt'))return null;
  const order=++serial;
  let data=raw,wire;
  if(delta){
    if(changes){
      data={_order:order,_base:base.order,_delta:changes};
      if(needWire||changes.length>=16)wire=JSON.stringify(data);
    }
    if(!changes || changes.length>=16 && wire.length>8192){
      const full={...raw,_order:order,_generation:generation};
      const fullWire=needWire||changes?JSON.stringify(full):undefined;
      if(!changes || fullWire.length<=wire.length){
        // 比较长度时生成的全量编码也是最终响应体。
        data=full;wire=fullWire;frame=raw;
      }
    }
  }
  const next={order,frame,staticMask:mask};
  if(delta){
    let history=histories.get(game);
    if(!history)histories.set(game,history=new Map());
    history.set(order,next);
    if(history.size>48)history.delete(history.keys().next().value);
  }
  return {data,next,wire:needWire?(wire??JSON.stringify(data)):undefined};
}
