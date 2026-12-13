/** 房间、楼层与靶场重开的瞬态边界；旧靶场用移动世代区分。 */
export function combatScope(snapshot) {
  if (!snapshot?.world || snapshot.location === 'camp') return null;
  const mission = snapshot.mission;
  const run = mission?.runId ?? (mission?.kind === 'range' ? snapshot.movement?.epoch : null);
  return JSON.stringify([snapshot.world.id, run, mission?.roomIndex, mission?.floor]);
}

// Static omissions refer to the last version, not to absent geometry. Dynamic
// position, profile and acknowledgements always come from the new snapshot.
export function mergeSnapshot(previous,next){
  const merged={...next};
  for(const key of ['chunks','space','worlds','library','relicCatalog','trialManuals']){
    if(next[key]===null&&previous?.epoch===next.epoch)merged[key]=previous[key];
  }
  const sameProfile=previous?.epoch===next.epoch&&previous?.profileVersion===next.profileVersion;
  if(next.profile===null&&sameProfile&&previous?.profile)merged.profile=previous.profile;
  if(next.hub===null&&sameProfile&&previous?.hub)merged.hub=previous.hub;
  else if(merged.hub?.persistent===null&&previous?.epoch===next.epoch&&previous?.hub?.persistent)merged.hub={...merged.hub,persistent:previous.hub.persistent};
  if(next.combat?.skills===null&&sameProfile&&previous?.combat?.skills)merged.combat={...next.combat,skills:previous.combat.skills};
  if(next.research===null&&previous?.researchVersion===next.researchVersion)merged.research=previous.research;
  return merged;
}

/** 仅比较已序列化的相邻 SSE 帧。数组增删或换序时整组替换，绝不按旧下标套用实体。 */
export function snapshotChanges(previous, next) {
  const changes = [], path = [];
  function visit(a, b) {
    if (a === b) return;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a)!==Array.isArray(b)) {
      changes.push([path.slice(), b]);
      return;
    }
    if (Array.isArray(b) && (a.length!==b.length || b.some((item,i)=>item?.id!==a[i]?.id))) {
      changes.push([path.slice(), b]);
      return;
    }
    for (const key of Object.keys(b)) {
      path.push(Array.isArray(b) ? Number(key) : key);
      visit(a[key], b[key]);
      path.pop();
    }
    for (const key of Object.keys(a)) if (!Object.hasOwn(b,key)) changes.push([[...path,key]]);
  }
  visit(previous,next);
  return changes;
}

/** 只复制修改路径上的容器；省略值表示删除，null 是可传输的实际值。 */
export function applySnapshotChanges(previous, changes) {
  const next = {...previous}, owned = new WeakSet([next]);
  for (const [path, ...value] of changes) {
    let parent = next;
    for (let i=0; i<path.length-1; i++) {
      const key = path[i];
      if (!Object.hasOwn(parent,key)) throw Error('快照增量缺少基线');
      const child = parent[key];
      if (!owned.has(child)) {
        const copy = Array.isArray(child) ? child.slice() : {...child};
        Object.defineProperty(parent,key,{value:copy,writable:true,configurable:true,enumerable:true});
        owned.add(copy);
      }
      parent = parent[key];
    }
    const key = path.at(-1);
    if (!value.length) delete parent[key];
    else Object.defineProperty(parent,key,{value:value[0],writable:true,configurable:true,enumerable:true});
  }
  return next;
}
