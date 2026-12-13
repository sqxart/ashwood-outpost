// Spell effects can mutate these fields through combat callbacks. Geometry,
// obstacles, exploration and camp data are read-only during an invocation.
const MUTABLE_KEYS=['time','nextId','paused','started','defeated','won','player','enemies','props','items','skills','active','projectiles','fields','effects','events','drops','journal','stats','mission','challenge','ext','companions'];
export function cloneSpellState(world){
  return {...world,...structuredClone(Object.fromEntries(MUTABLE_KEYS.filter(key=>Object.hasOwn(world,key)).map(key=>[key,world[key]])))};
}
export function commitSpellState(world,draft){
  for(const key of MUTABLE_KEYS){if(Object.hasOwn(draft,key))world[key]=draft[key];else delete world[key];}
}
