export function frozenCopy(value){
  function freeze(v){if(v&&typeof v==='object'){for(const child of Object.values(v))freeze(child);Object.freeze(v);}return v;}
  return freeze(structuredClone(value));
}
