import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setImmediate as settle } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';
import * as vendor from '../../public/vendor/three/three.module.js';
import { generateChunk, structuresFor, GENERATOR_VERSION_V4 as version } from '../../src/generator.mjs';
import { createAbyssMission, abyssStructure } from '../../src/abyss-spiral.mjs';
import { RAID_ROOM_TEMPLATES, buildRoomFromTemplate } from '../../src/raid-rooms.mjs';

// Run in a fresh worker so constructor hooks also see the first allocation and never
// interfere with other tests running under --test-isolation=none.
class ThreeMemoryTracker {
  live=new Map();
  disposed=new WeakSet();
  wrap() {
    const three={...vendor};
    for(const [name,Base] of Object.entries(vendor)){
      const proto=Base?.prototype;
      if(!proto)continue;
      const kind=Base===vendor.BufferGeometry||proto instanceof vendor.BufferGeometry?'geometries':
        Base===vendor.Material||proto instanceof vendor.Material?'materials':
        Base===vendor.Texture||proto instanceof vendor.Texture?'textures':
        Base===vendor.InstancedMesh?'instances':null;
      if(!kind)continue;
      const tracker=this;
      three[name]=class extends Base {
        constructor(...args){
          super(...args);
          tracker.live.set(this,{kind,name});
          this.addEventListener('dispose',()=>{
            assert.ok(tracker.live.delete(this),'double disposal: '+name);
            tracker.disposed.add(this);
          });
        }
      };
    }
    return three;
  }
  counts(excluded=new Set()){
    const counts={geometries:0,textures:0,materials:0,instances:0};
    for(const [resource,{kind}] of this.live)if(!excluded.has(resource))counts[kind]++;
    return counts;
  }
  checkDraw(scene){
    scene.traverseVisible(node=>{
      for(const resource of [node,node.geometry,...[node.material??[]].flat()]){
        assert.ok(!this.disposed.has(resource),'drawing retired '+node.name);
        if(resource?.map?.isTexture)assert.ok(!this.disposed.has(resource.map));
      }
    });
  }
}

const tracker=new ThreeMemoryTracker(),three=tracker.wrap();
const dimensions={left:0,top:0,width:320,height:180};
const stubGradient=()=>({addColorStop(){}});
function element(){
  return {
    classList:{toggle(){}},append(){},remove(){},setAttribute(){},querySelector(){return null;},
    appendChild(child){child.parentElement=this;},insertBefore(child){this.appendChild(child);},
    getBoundingClientRect:()=>dimensions,
    getContext:()=>new Proxy({createRadialGradient:stubGradient,createLinearGradient:stubGradient,getImageData:(_,__,w,h)=>({data:new Uint8ClampedArray(Math.max(1,(w|0)*(h|0)*4))})}, {get:(target,prop)=>prop in target?target[prop]:()=>{}}),
  };
}
const doc={querySelector:()=>element(),getElementById:()=>null,createElement:element};
Object.assign(globalThis,{window:new EventTarget(),document:doc,Image:class {},devicePixelRatio:1,
  ResizeObserver:class {observe(){} disconnect(){}},__memoryThree:three});
three.TextureLoader.prototype.load=()=>new three.Texture();

// Rendering still traverses the real scene. Replace just the GPU driver at its boundary.
let liveRenderers=0,drawCalls=0;
three.WebGLRenderer=class {
  shadowMap={};
  info={get memory(){return tracker.counts();},render:{calls:0,triangles:0},reset(){}};
  constructor({canvas}){this.domElement=canvas;assert.equal(++liveRenderers,1);}
  getSize(v){return v.set(dimensions.width,dimensions.height);}
  getPixelRatio(){return 1;}
  async compileAsync() {} // 让预热样件也进入完整生命周期计数。
  setSize(){} setPixelRatio(){} clear(){} dispose(){liveRenderers--;}
  render(scene){tracker.checkDraw(scene);drawCalls++;}
};
const root=new URL('../../public/',import.meta.url).href;
const hooks=registerHooks({
  resolve(specifier,context,next){
    if(specifier.startsWith('/shared/'))return next(new URL('../../src/'+specifier.slice(8),import.meta.url).href,context);
    return next(specifier,context);
  },
  load(url,context,next){
    const result=next(url,context);
    if(!url.startsWith(root)||!url.endsWith('.mjs'))return result;
    let source=String(result.source).replace(/import \* as THREE from '[^']*three\.module\.js';/g,'const THREE=globalThis.__memoryThree;');
    if(url===root+'models.mjs')source+='\nexport const staticPools=()=>[...geometries.values(),...materials.values(),...textures.values(),...auraTextures.values(),...auraMaterials.values()];';
    if(url===root+'layer-scene.mjs')source+='\nexport const layerScenePools=()=>[...lockReticleTextures.values(),...footRingTextures.values(),...dustBokehTextures.values()];';
    if(url===root+'layer-building.mjs')source+='\nexport const layerBuildingPools=()=>[...chasmRimTextures.values(),...routeCompassTextures.values()];';
    if(url===root+'layer-effects.mjs')source+='\nexport const layerEffectsPools=()=>[...telegraphTexCache.values()].flatMap(e=>Object.values(e).filter(Boolean));';
    if(url===root+'layer-visibility.mjs')source+='\nexport const layerVisibilityPools=()=>[...mistTextureCache.values()];';
    if(url===root+'vfx/vfx-spell-forms.mjs')source+='\nexport const spellFormPools=()=>[...spellFormTextures.values()];';
    return {...result,source};
  },
});
const {WorldScene}=await import('../../public/scene.mjs');
const {LayerScene,layerScenePools}=await import('../../public/layer-scene.mjs');
const {layerBuildingPools}=await import('../../public/layer-building.mjs');
const {layerEffectsPools}=await import('../../public/layer-effects.mjs');
const {layerVisibilityPools}=await import('../../public/layer-visibility.mjs');
const {spellFormPools}=await import('../../public/vfx/vfx-spell-forms.mjs');
const {createHubDiorama}=await import('../../public/hub-diorama.mjs');
const {createWorkshopPreview}=await import('../../public/workshop-preview.mjs');
const {staticPools:modelStaticPools,registerModelEnhancer}=await import('../../public/models.mjs');
const staticPools=()=>[...modelStaticPools(),...layerScenePools(),...layerBuildingPools(),...layerEffectsPools(),...layerVisibilityPools(),...spellFormPools()];
const {createModelEnhancer}=await import('../../public/model-loader.mjs');
const {GLTFLoader}=await import('../../public/vendor/three/addons/loaders/GLTFLoader.js');
const assets=new Set();
const ghostBoneTextures=[];
const slotNames=['hero','rusher','companion','crate','sword-blade','sword-rapier','sword-greatsword'];
globalThis.fetch=async()=>Response.json({version:1,slots:Object.fromEntries(slotNames.map(name=>[name,{url:name,status:'ready'}]))});
GLTFLoader.prototype.loadAsync=async url=>{
  const scene=new three.Group(),geo=new three.BoxGeometry(),mat=new three.MeshStandardMaterial({map:new three.Texture()});
  for(const resource of [geo,mat,mat.map])assets.add(resource);
  if(url.startsWith('sword-')){
    const mesh=new three.InstancedMesh(geo,mat,1);assets.add(mesh);scene.add(mesh);
  }else if(url==='hero'){
    const count=geo.attributes.position.count;
    geo.setAttribute('skinIndex',new three.Uint16BufferAttribute(new Uint16Array(count*4),4));
    const weights=new three.Float32BufferAttribute(new Float32Array(count*4),4);
    for(let i=0;i<count;i++)weights.setX(i,1);
    geo.setAttribute('skinWeight',weights);
    const bone=new three.Bone(),mesh=new three.SkinnedMesh(geo,mat);
    mesh.add(bone);mesh.bind(new three.Skeleton([bone]));scene.add(mesh);
  }else scene.add(new three.Mesh(geo,mat));
  return {scene};
};
const pending=new Set();
let active;
const enhance=createModelEnhancer({onHeroReady:(hero,clone)=>{
  if(hero===active?.hero)active.rebuildHeroGhost?.(clone);
}});
registerModelEnhancer((...args)=>{
  const ready=enhance(...args);
  pending.add(ready);ready.finally(()=>pending.delete(ready));
});
function canvas(){const node=element();node.parentElement=element();return node;}
const seed='memory-r',persistent=structuresFor(seed,{version,worldKind:'persistent'});
const template=RAID_ROOM_TEMPLATES[0];
const raid=buildRoomFromTemplate({...template,templateId:template.id,layoutId:'raid-memory',rewardPreview:[]},0);
const abyss=abyssStructure(createAbyssMission(seed));
const rooms=[['persistent',persistent],...['T1','T2','T3','T4','T5'].map(t=>['trial',structuresFor('trial-'+t,{version,worldKind:'trial'})]),['raid',[raid]],['abyss',[abyss]]];
// Two 15-room circuits end in the same occupied room with identical transient effects.
const circuit=[0,1,6,2,7,3,0,4,6,5,7,1,0,6,5];
const weapons=['balanced','rapier','greatsword'];
function snapshot(i,sequence){
  const [kind,structures]=rooms[i],space={structures};
  if(kind!=='persistent')space.arenaBounds=structures[0].bounds;
  const coords=kind==='persistent'?[[0,0],[1,0],[0,1]]:[[0,0]];
  const chunks=coords.map(([cx,cy])=>generateChunk(seed,cx,cy,version,{worldKind:kind}));
  const position={x:8,y:8,z:0},enemy={...position,id:'foe',kind:'rusher',hp:36,maxHp:36,attackX:1,windup:99};
  const entities=[enemy,{...enemy,id:'elevated',z:12,shield:15,freezeUntil:4},{...position,id:'gate',kind:'bridge-gate',hp:20}];
  const combat={companions:[{...position,id:'ally',kind:'companion',hp:72,maxHp:72}],
    vision:{radius:6,inMist:true},mistEchoes:[{...position,id:'echo'}],
    projectiles:[{...position,id:'bolt',element:'fire',vx:4,vy:0}],
    effects:[{...position,id:'slash',kind:'slash',angle:1,until:99}]};
  return {location:'world',time:1,world:{...position,seed,version,kind,id:'room-'+sequence,weapon:weapons[i%3]},
    mission:{roomIndex:i},space,chunks,entities,combat};
}
function remaining(){
  const shared=new Set([...staticPools(),...assets]);
  for(const resource of shared)assert.ok(!tracker.disposed.has(resource),'disposed a shared resource');
  const leaks=[...tracker.live].filter(([resource])=>!shared.has(resource)).map(([,entry])=>entry.name);
  assert.deepEqual(leaks,[]);
  return tracker.counts(shared);
}
// Base-world props can leave before their asynchronous enhancement finishes.
active=new WorldScene(canvas());
active.renderer.isWebGLRenderer=true;
const base=snapshot(0,0);
base.chunks[0].entities.push({...base.world,kind:'crate',id:'pending',hp:10});
active.update(base);active.render(16,{x:100,y:80});
active.update({...base,chunks:[]});
await Promise.all(pending);
active.update(base);await Promise.all(pending);
active.dispose();remaining();

active=new LayerScene(canvas());
active.renderer.isWebGLRenderer=true;
const hub=createHubDiorama({scene:active,doc}),workshop=createWorkshopPreview({scene:active,doc});
let seq=0,now=performance.now();
async function visit(i){
  const state=snapshot(i,++seq);
  active.update(state);
  await Promise.all(pending);await settle();
  active.update({...state,chunks:undefined});
  active.render(now+=16,{x:120,y:85});
  assert.ok(active.dynamic.has('foe')&&active.spellMeshes.has('bolt'));
  assert.equal(active.dynamic.get('foe').g.userData.bodyRoot.userData.modelSlot,'rusher');
  assert.equal(active.hero.getObjectByName('glbHolder').children.length,1);
  assert.equal(active.chunks.size,state.chunks.length);
}
function preview(i){
  const state={profile:{weapon:weapons[i%3],equipped:{q:'demo'}},library:[{id:'demo',element:i%2?'ice':'fire'}]};
  for(const [id,card] of [['hub-diorama',hub],['workshop-preview',workshop]]){
    card.sync(state,true);assert.equal(active.activeView,id);
    active.render(now+=16,null);
    card.sync(state,false);assert.equal(active.activeView,'world');
    assert.equal(active.canvas.parentElement,active.homeHost);
  }
}
await Promise.all(pending);
// Use the native three-pass draw path in the driver fixture. Exercise allocation
// and teardown of the actual high-quality composer before switching to low.
for(let i=0;i<80&&!active.postPipeline;i++)await settle();
assert.ok(active.postPipeline?.composer);
active.postPipeline.setQuality('low');
// Bone textures are allocated lazily by a real draw. Materialise them to check
// both ghost replacement and final disposal without a physical graphics driver.
const {clone}=await import('../../public/vendor/three/addons/utils/SkeletonUtils.js');
for(let i=0;i<2;i++){
  active.rebuildHeroGhost(clone);
  const skeleton=active.ghost.getObjectByProperty('isSkinnedMesh',true).skeleton;
  skeleton.computeBoneTexture();
  const observation={disposals:0};
  skeleton.boneTexture.addEventListener('dispose',()=>observation.disposals++);
  ghostBoneTextures.push(observation);
}
assert.equal(ghostBoneTextures[0].disposals,1);
for(let round=0;round<3;round++){
  for(let i=0;i<rooms.length;i++)await visit(i);
  preview(round);
}
const readings={};
for(let i=0;i<30;i++){
  await visit(circuit[i%15]);
  if(i===14||i===29)readings['room'+(i+1)]=active.renderer.info.memory;
}
for(let i=1;i<=20;i++){preview(i);if(i===10||i===20)readings['preview'+i]=active.renderer.info.memory;}
assert.equal(liveRenderers,1);
assert.ok(drawCalls>100);
active.postPipeline.setQuality('high');
const composer=active.postPipeline.composer;
const targets=[composer.renderTarget1,composer.renderTarget2,active.postPipeline.bloomPass.renderTargetBright];
const released=new Set();
for(const target of targets)target.addEventListener('dispose',()=>released.add(target));
hub.dispose();workshop.dispose();active.dispose();
assert.equal(released.size,targets.length);
assert.equal(liveRenderers,0);
assert.deepEqual(ghostBoneTextures.map(sample=>sample.disposals),[1,1]);
readings.afterDispose=remaining();
hooks.deregister();
parentPort.postMessage(readings);
