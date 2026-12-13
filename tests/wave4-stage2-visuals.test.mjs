import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import * as THREE from 'three';
import { GLTFLoader } from '../public/vendor/three/addons/loaders/GLTFLoader.js';
import { EffectComposer } from '../public/vendor/three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from '../public/vendor/three/addons/postprocessing/RenderPass.js';
import { OutputPass } from '../public/vendor/three/addons/postprocessing/OutputPass.js';
import { UnrealBloomPass } from '../public/vendor/three/addons/postprocessing/UnrealBloomPass.js';
import { LayeredPostPipeline } from '../public/vfx/vfx-post.mjs';
import { StylizedParticlePool, OneShotRingPool, RibbonTrailPool } from '../public/vfx/vfx-particles.mjs';
import { createFieldShaderMaterial } from '../public/vfx/vfx-shaders.mjs';
import { FloatingNumberPool } from '../public/vfx/vfx-floating-text.mjs';
import { createModelEnhancer } from '../public/model-loader.mjs';
import { structuresFor, generateChunk, seedNumber, terrainAt } from '../src/generator.mjs';
import { layerOfZ } from '../src/pieces.mjs';

const mounts=registerHooks({resolve(spec,ctx,next){
  if(spec.startsWith('/shared/'))return next(new URL('../src/'+spec.slice(8),import.meta.url).href,ctx);
  return next(spec,ctx);
}});
let LayerScene,WorldScene,isSoftwareRenderer,floorOf,routeMarkers,models;
try{
  ({LayerScene,floorOf,routeMarkers}=await import('../public/layer-scene.mjs'));
  ({WorldScene,isSoftwareRenderer}=await import('../public/scene.mjs'));
  models=await import('../public/models.mjs');
}finally{mounts.deregister();}
const app=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-5,`${a} ≠ ${b}`);
const snapshot=()=>({time:12,world:{id:'visual',x:0,y:0,z:0},space:{structures:[]},entities:[],combat:{}});
function disposalCount(resource){
  let count=0;resource.addEventListener('dispose',()=>count++);return ()=>count;
}

test('首屏已有实体与后续创建的宿敌都选用 defector，精英仍选 elite',()=>{
  const recorded=[];
  const sync=app.match(/for\(const \{g,e\} of scene\.dynamic\.values\(\)\)enhance\([^\n]+/)[0];
  const scene=Object.create(LayerScene.prototype);
  const state=snapshot();
  state.entities=['defector','ranger'].map((kind,i)=>({id:kind,kind,hp:120,maxHp:120,elite:true,x:i,y:0,z:0}));
  scene.update(state);
  new Function('scene','enhance',sync)(scene,(_,meta)=>recorded.push(meta.kind));
  assert.deepEqual(recorded,['defector','elite']);
  models.registerModelEnhancer((_,meta)=>recorded.push(meta.kind));
  try{for(const e of state.entities)models.buildEnemyModel(e);}
  finally{models.registerModelEnhancer(null);}
  assert.deepEqual(recorded,['defector','elite','defector','elite']);
});

test('模型短暂加载失败后重试。实例克隆材质保留漫反射，主角剪影更新后释放独占灰盒',async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:{}});
  t.after(()=>{if(previous)Object.defineProperty(globalThis,'window',previous);else delete globalThis.window;});
  const gray=new THREE.MeshStandardMaterial({metalness:.94,roughness:.11,map:new THREE.Texture()});
  const proto=new THREE.Group();proto.add(new THREE.Mesh(new THREE.BoxGeometry(),gray));
  let requests=0;
  t.mock.method(GLTFLoader.prototype,'loadAsync',async()=>{
    if(++requests===1)throw Error('temporary network failure');
    return {scene:proto};
  });
  t.mock.method(globalThis,'fetch',async()=>({ok:true,json:async()=>({version:1,slots:{
    hero:{url:'visual-test/model'},defector:{url:'visual-test/model'},beacon:{url:'visual-test/model'}
  }})}));
  const hero=models.heroModel(),body=hero.userData.bodyRoot;
  const oldGeometry=disposalCount(body.children[0].geometry),oldMaterial=disposalCount(body.children[0].material);
  let ghostRebuilt=false;
  const enhance=createModelEnhancer({manifestUrl:'visual-test/manifest',onHeroReady:()=>{
    ghostRebuilt=true;assert.equal(oldGeometry(),0);
  }});
  const defector=models.buildEnemyModel({kind:'defector',hp:100,maxHp:100}),beacon=models.buildPropModel({kind:'beacon'});
  for(const g of [hero,defector,beacon])enhance(g,{kind:g.userData.visualSlot});
  for(let i=0;i<80&&!body.userData.modelSlot;i++)await delay(20);
  assert.equal(requests,2);assert.ok(ghostRebuilt);assert.equal(oldGeometry(),1);assert.equal(oldMaterial(),1);
  const installed=g=>g.userData.bodyRoot.children[0].children[0];
  const h=installed(hero),d=installed(defector),b=installed(beacon);
  assert.equal(h.receiveShadow,false);assert.equal(d.castShadow,true);
  assert.ok(h.material.emissiveMap===gray.map);assert.equal(h.material.emissiveIntensity,.30);
  assert.equal(d.material.emissiveIntensity,.22);assert.equal(d.material.metalness,.15);assert.equal(d.material.roughness,.72);
  assert.ok(d.material!==h.material);assert.ok(b.material===gray);assert.equal(gray.metalness,.94);
  const gone=disposalCount(d.material),shared=disposalCount(gray);
  defector.userData.releaseModel();assert.equal(gone(),1);assert.equal(shared(),0);
});

for (const failure of ['manifest', 'GLB']) {
  test(`${failure} 连续两次加载失败后，常驻主角冷却重试并且只换模一次`, async t => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
    t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; });
    let now = 0, manifests = 0, prototypes = 0, ready = 0;
    t.mock.method(performance, 'now', () => now);
    const url = 'recovery-test/' + failure;
    const proto = new THREE.Group();
    proto.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
    t.mock.method(globalThis, 'fetch', async () => {
      const ok = ++manifests > 2 || failure !== 'manifest';
      return { ok, status: ok ? 200 : 503, json: async () => ({ version: 1, slots: { hero: { url } } }) };
    });
    t.mock.method(GLTFLoader.prototype, 'loadAsync', async () => {
      if (++prototypes <= 2 && failure === 'GLB') throw Error('模型暂时离线');
      return { scene: proto };
    });
    const hero = models.heroModel(), body = hero.userData.bodyRoot, original = body.children[0];
    const enhance = createModelEnhancer({ manifestUrl: url + '/manifest', onHeroReady: () => ready++ });
    const attempt = () => enhance(hero, { kind: 'hero' });
    await Promise.all([attempt(), attempt()]);
    assert.equal(body.children[0], original);
    const failedCounts = failure === 'manifest' ? [2, 0] : [1, 2];
    assert.deepEqual([manifests, prototypes], failedCounts);
    now = 1999;
    await attempt();
    assert.deepEqual([manifests, prototypes], failedCounts);
    now = 2000;
    await Promise.all([attempt(), attempt(), attempt()]);
    assert.equal(body.userData.modelSlot, 'hero');
    assert.notEqual(body.children[0], original);
    const installed = body.children[0];
    now += 5000;
    await attempt();
    assert.equal(body.children[0], installed);
    assert.deepEqual([manifests, prototypes, ready], failure === 'manifest' ? [3, 1, 1] : [1, 3, 1]);
    hero.userData.releaseModel();
    proto.children[0].geometry.dispose(); proto.children[0].material.dispose();
  });
}

test('两轴升降梯保留连续坡面与剖切，实心台阶、双侧护栏和端板跟随原坡显隐',()=>{
  const scene=Object.create(LayerScene.prototype),space={structures:structuresFor('trial-T3')};
  scene.buildStructure(space);
  for(const axis of ['x','y'])for(const rise of [-4,4]){
    const s={id:axis+rise,rect:[0,0,8,8],axis,z:0,zEnd:rise,walkable:true,holes:[],layer:'stairs'};
    const plane=scene.surfaceMesh(s),parts=scene.wallMeshes.filter(m=>m.userData.ramp===s);
    assert.ok(scene.surfaceMeshes.includes(plane));assert.equal(plane.userData.surface,s);
    const treads=parts.find(m=>m.name==='stairTreads');
    assert.equal(treads.count,Math.ceil(8/.42));
    assert.equal(parts.filter(m=>m.name==='stairParapet').length,2);
    assert.equal(parts.filter(m=>m.name==='stairLanding').length,2);
    const matrix=new THREE.Matrix4(),pos=new THREE.Vector3(),scale=new THREE.Vector3(),rotation=new THREE.Quaternion();
    let last;
    for(let i=0;i<treads.count;i++){
      treads.getMatrixAt(i,matrix);matrix.decompose(pos,rotation,scale);
      assert.ok(scale.y>=.48);
      if(last!==undefined)near(pos.y-last,rise/treads.count);
      last=pos.y;
    }
    for(const level of [-4,0,4]){
      scene.state={world:{x:0,y:0,z:level}};scene.info={level,covered:true};scene.applyFloorView(1);
      assert.equal(plane.visible,Math.min(0,rise)<=scene.clipValue-.2);
      for(const m of parts){assert.equal(m.visible,plane.visible);assert.ok(m.material.clippingPlanes.includes(scene.clip));}
    }
  }
  const values={basement:-4,ground:0,mid:2,upper:4};
  for(const z of [-4,-2,-1.999,1,1.001,3,3.001,4])assert.equal(floorOf(z),values[layerOfZ(z)]);
  for(const id of ['upper-flight','outbound','return','descent','updraft']){
    const markers=routeMarkers({links:[{id:'ruin:'+id,start:{x:0,y:0,z:-4},end:{x:2,y:0,z:0}}]});
    assert.deepEqual(markers.map(m=>m.text),['地面 ↑','地下 ↓']);
  }
});

test('折射束在局部 X 两端精确连接三维端点，支持斜射、下射和反向',()=>{
  const scene=Object.create(LayerScene.prototype),state=snapshot();
  for(const [x2,y2,z2] of [[3,4,0],[-3,4,2],[-3,-4,-2]]){
    const e={id:'ray',kind:'refract-beam',x:1,y:0,x1:1,y1:0,x2,y2,z:0,z2,angle:Math.atan2(y2,x2-1),length:Math.hypot(x2-1,y2),until:12.24};
    state.combat.effects=[e];scene.update(state);
    const mesh=scene.spellMeshes.get(e.id);
    const start=mesh.localToWorld(new THREE.Vector3(-.5,0,0)),end=mesh.localToWorld(new THREE.Vector3(.5,0,0));
    near(start.distanceTo(new THREE.Vector3(1,.72,0)),0);near(end.distanceTo(new THREE.Vector3(x2,z2+.72,y2)),0);
  }
});

test('悬停识别可见实体与气旋边缘，排除剖切和遮挡，保持施法拾取结果与缓存',()=>{
  const scene=Object.create(LayerScene.prototype),state=snapshot();
  scene.update(state);
  scene.camera=new THREE.OrthographicCamera(-10,10,8,-8,.1,100);
  scene.camera.position.set(0,29,24);scene.camera.lookAt(0,0,0);scene.camera.updateMatrixWorld();
  scene.canvasRect={left:137,top:58,width:800,height:640};scene.ray=new THREE.Raycaster();scene.plane=new THREE.Plane(new THREE.Vector3(0,1,0));
  const pick=(x,y,z)=>{const p=scene.project(x,y,z);return [137+p.x,58+p.y];};
  for(const kind of ['gale-rift','mana-cluster','brood-sac','wind-turbine','refract-prism','plant-pad','beacon','companion','defector','elite','spore-nest','crate','barrel']){
    const e={id:kind,kind,x:0,y:0,z:0,hp:kind==='companion'?0:20},g=new THREE.Group();
    scene.dynamic.clear();scene.dynamic.set(kind,{g,e});
    const xy=pick(0,0,kind==='plant-pad'?.14:.8);
    scene.pickRevision++;const before=scene.ground(...xy),cacheKey=scene.cachedGroundKey;
    assert.equal(scene.inspectAt(...xy),e);assert.equal(scene.cachedGroundKey,cacheKey);assert.deepEqual(scene.ground(...xy),before);
    if(kind==='gale-rift')assert.equal(scene.inspectAt(...pick(5,0,.05)),e);
    if(kind==='beacon')assert.equal(before?.id,undefined);
    g.visible=false;assert.equal(scene.inspectAt(...xy),null);
    g.visible=true;scene.clipValue=-1;assert.equal(scene.inspectAt(...xy),null);scene.clipValue=10.5;
  }
  const wall=new THREE.Mesh(new THREE.BoxGeometry(8,8,.5),new THREE.MeshStandardMaterial());
  wall.position.set(0,3,2);scene.structureGroup.add(wall);wall.updateMatrixWorld();
  assert.equal(scene.inspectAt(...pick(0,0,.8)),null);
  wall.visible=false;assert.equal(scene.inspectAt(...pick(0,0,.8)).kind,'barrel');
});

test('占用中的 GPU 粒子和文字实例释放，Bloom 各级缓冲与输出材质恰好释放一次',()=>{
  const scene=new THREE.Scene(),particles=new StylizedParticlePool({THREE,scene}),numbers=new FloatingNumberPool({THREE,scene});
  const rings=new OneShotRingPool({THREE,scene,createFieldMaterial:createFieldShaderMaterial}),trails=new RibbonTrailPool({THREE,scene});
  rings.spawn({});trails.track('bolt',0,0,0);
  assert.equal(rings.activeCount,1);assert.equal(trails.trails.size,1);
  const counts=[particles,numbers].flatMap(pool=>[pool.mesh,pool.geometry,pool.material].map(disposalCount));
  particles.emitBurst({count:3});particles.update(.01);numbers.spawn({amount:32});numbers.update(.01,new THREE.PerspectiveCamera());
  assert.equal(particles.activeCount,3);assert.equal(numbers.activeGlyphCount,2);
  particles.dispose();numbers.dispose();rings.dispose();trails.dispose();
  assert.equal(rings.activeCount,0);assert.equal(trails.trails.size,0);
  assert.deepEqual([particles.activeCount,numbers.activeGlyphCount,numbers.activeNumberCount,scene.children.length],[0,0,0,0]);
  const renderer={getSize:v=>v.set(64,32),getPixelRatio:()=>1};
  const pipeline=new LayeredPostPipeline({THREE,renderer,scene,camera:new THREE.PerspectiveCamera(),
    postModules:{EffectComposer,RenderPass,UnrealBloomPass,OutputPass}});
  const bloom=pipeline.bloomPass;
  for(const resource of [pipeline.composer.renderTarget1,pipeline.composer.renderTarget2,bloom.renderTargetBright,
    ...bloom.renderTargetsHorizontal,...bloom.renderTargetsVertical,bloom.materialHighPassFilter,pipeline.outputPass.material])counts.push(disposalCount(resource));
  pipeline.setQuality('low');pipeline.dispose();
  assert.ok(counts.every(count=>count()===1));
  assert.deepEqual([pipeline.renderTarget,pipeline.composer,pipeline.bloomPass,pipeline.outputPass],[null,null,null,null]);
});

test('行走起伏与机关反馈驱动当前可见的模型，静止后复位，附件跨换模保留',()=>{
  const scene=Object.create(LayerScene.prototype);scene.state=snapshot();
  const entry=(kind,extra={})=>{
    const e={kind,x:1,y:0,z:0,...extra},g=kind==='companion'?models.companionModel(e):models.buildPropModel(e);
    const body=g.userData.bodyRoot;body.clear();body.add(new THREE.Group());body.userData.modelSlot=kind;
    return {e,g,moving:true};
  };
  const walker=entry('companion'),body=walker.g.userData.bodyRoot;
  scene.animateEntity(walker,1,.05);assert.ok(body.position.y>0);assert.notEqual(body.rotation.z,0);
  walker.moving=false;for(let i=0;i<100;i++)scene.animateEntity(walker,1+i/60,1/60);
  near(body.position.y,0);near(body.rotation.z,0);
  const wind=entry('wind-turbine');scene.animateEntity(wind,1,.1);near(wind.g.userData.bodyRoot.rotation.y,.08);
  wind.e.active=true;scene.animateEntity(wind,1.1,.1);near(wind.g.userData.bodyRoot.rotation.y,.83);
  const prism=entry('refract-prism',{lastRefractAt:12});
  scene.animateEntity(prism,1,.1);assert.ok(prism.g.userData.refractFlash.visible);assert.ok(prism.g.userData.refractFlash.parent===prism.g);
  scene.state.time+=.5;scene.animateEntity(prism,1.5,.1);assert.equal(prism.g.userData.refractFlash.visible,false);
  for(const kind of ['gale-rift','mana-cluster','brood-sac']){
    const item=entry(kind);scene.animateEntity(item,1,.1);
    const d=item.g.userData;
    if(d.featherRings){assert.ok(d.featherRings[0].rotation.y*d.featherRings[1].rotation.y<0);assert.ok(d.risingRing.parent===item.g);}
    else{assert.ok(d.pulseRing.parent===item.g);assert.ok(d.pulseRing.scale.x>1);}
  }
});

test('两层共用环境反射与补光方向，分别保持世界和主角半球光强度',()=>{
  const host=Object.create(WorldScene.prototype);
  host.envRT=new THREE.WebGLRenderTarget(16,16);
  for(const intensity of [1.75,1.95]){
    const scene=new THREE.Scene();host.lightScene(scene,intensity);
    assert.ok(scene.environment===host.envRT.texture);assert.equal(scene.environmentIntensity,.85);
    const hemi=scene.children.find(light=>light.isHemisphereLight);
    assert.equal(hemi.groundColor.getHex(),0x8c9b86);assert.equal(hemi.intensity,intensity);
    for(const [name,color,level,pos] of [['fillLight',0xfcf4e4,.95,[6,16,26]],['rimLight',0xc8eeff,1.15,[16,18,-18]]]){
      const light=scene.getObjectByName(name);assert.equal(light.color.getHex(),color);
      assert.equal(light.intensity,level);assert.deepEqual(light.position.toArray(),pos);
    }
  }
  host.envRT.dispose();
});

test('悬停卡跟随鼠标并夹紧屏幕边界，静止指针同步状态，离开即隐藏',()=>{
  const tip={hidden:true,style:{},offsetWidth:208,offsetHeight:90,append(heading,body){Object.assign(this,{heading,body});}};
  const doc={createElement:()=>({textContent:''}),querySelector:()=>null};
  const canvas=new EventTarget(),state={world:{},library:[{id:'chip',name:'回旋飞叶'}]};
  let target={kind:'companion',hp:0,maxHp:80,stasis:true,equippedChip:'chip'};
  const scene={canvas,render(){},inspectAt:()=>target};
  const helpers=app.slice(app.indexOf('const inspectNames='));
  const setInspect=new Function('scene','state','$','document','window','innerWidth','innerHeight','modal','ENCOUNTER_KIND_LABELS',
    'let inspectEnabled=true;'+helpers+';return value=>{inspectEnabled=value;};')(
    scene,state,()=>tip,doc,new EventTarget(),640,360,()=>false,{hold:'微光充能协防'});
  canvas.dispatchEvent(Object.assign(new Event('pointermove'),{clientX:637,clientY:355,pointerType:'mouse'}));
  state.world.tacticalPaused=true;
  setInspect(false);scene.render(80);assert.equal(tip.hidden,true);
  setInspect(true);scene.render(100);
  assert.equal(tip.hidden,false);assert.equal(tip.heading.textContent,'灰林巡修员');
  assert.match(tip.body.textContent,/生命 0 \/ 80[\s\S]*回旋飞叶[\s\S]*按 F/);
  assert.ok(parseInt(tip.style.left)+tip.offsetWidth<=640);assert.ok(parseInt(tip.style.top)+tip.offsetHeight<=360);
  target={kind:'beacon',name:'前哨维护站',active:true,stationEvolution:{version:2}};
  scene.render(180);assert.match(tip.body.textContent,/已点亮[\s\S]*守护协议 v2/);
  target={kind:'defector',hp:82,sampledSpells:[{name:'炽焰抛射爆'},{name:'狂雷穿透光束'}]};
  scene.render(260);assert.match(tip.body.textContent,/炽焰抛射爆、狂雷穿透光束/);
  target={kind:'crate',challengeChest:true,chestState:'claimed',hp:0};
  scene.render(340);assert.match(tip.body.textContent,/奖励已领取/);
  canvas.dispatchEvent(new Event('pointerleave'));assert.equal(tip.hidden,true);
});

test('草石细节每块一次实例绘制、确定性重建且避开道路与建筑，卸载释放实例',()=>{
  const scene=Object.create(WorldScene.prototype),seed='visual-ground',chunk=generateChunk(seed,1,1);
  const theme=models.THEME_PALETTES.outpost,group=new THREE.Group();
  const bounds=[32,32,43,58];Object.assign(scene,{geo:{},materials:new Map(),scene:new THREE.Scene(),chunks:new Map(),state:{space:{structures:[{bounds}]}}});
  const build=()=>{scene.scatterGround(group,chunk,seedNumber(seed),{},theme);return group.children.at(-1);};
  const a=build(),b=build();assert.equal(a.count,56);assert.deepEqual(a.instanceMatrix.array,b.instanceMatrix.array);
  for(let i=0;i<a.count;i++){
    const matrix=new THREE.Matrix4();a.getMatrixAt(i,matrix);
    const [x,,y]=new THREE.Vector3().setFromMatrixPosition(matrix).toArray();
    assert.equal(terrainAt(seedNumber(seed),x,y).path,false);
    assert.ok(x<bounds[0]||x>bounds[2]||y<bounds[1]||y>bounds[3]);
  }
  const disposed=[a,b].map(disposalCount);scene.chunks.set('1,1',{group,ground:{geometry:new THREE.BufferGeometry()}});
  scene.removeChunk('1,1');assert.ok(disposed.every(n=>n()===1));assert.equal(scene.chunks.size,0);
});

test('软件渲染器识别 SwiftShader/llvmpipe 并与硬件 GPU 区分',()=>{
  const makeRenderer=(rendererName,unmaskedName)=>({
    getContext:()=>({
      RENDERER:0x1F01,
      getExtension:name=>name==='WEBGL_debug_renderer_info'?{UNMASKED_RENDERER_WEBGL:0x9246}:null,
      getParameter:param=>param===0x1F01?rendererName:param===0x9246?unmaskedName:null,
    }),
  });
  assert.equal(isSoftwareRenderer(null),false);
  assert.equal(isSoftwareRenderer(makeRenderer('WebKit WebGL','ANGLE (Google, ANGLE (Google SwiftShader Device), OpenGL)')),true);
  assert.equal(isSoftwareRenderer(makeRenderer('llvmpipe (LLVM 15.0)',null)),true);
  assert.equal(isSoftwareRenderer(makeRenderer('WebKit WebGL','ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11)')),false);
});
