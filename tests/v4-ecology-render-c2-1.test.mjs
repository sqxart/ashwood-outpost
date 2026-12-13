import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import * as THREE from '../public/vendor/three/three.module.js';
import { GLTFLoader } from '../public/vendor/three/addons/loaders/GLTFLoader.js';
import { biomeWeights, createWoodlandGround } from '../public/woodland-ground.mjs';
import { SKY_PHASES, createSkyController } from '../public/sky-cycle.mjs';
import { heroModel, buildPropModel } from '../public/models.mjs';
import { PROP_SLOT_ALIASES, resolveSlotName, resetModelLoaderCache } from '../public/model-loader.mjs';
import { CHUNK_SIZE, TILE_SIZE, terrainAt, seedNumber } from '../src/generator.mjs';

function resolveShared(specifier,context,next){
  return next(specifier.startsWith('/shared/')?new URL(`../src/${specifier.slice(8)}`,import.meta.url).href:specifier,context);
}
const hooks=registerHooks({resolve:resolveShared});
let WorldScene,LayerScene,createForestUnderstory;
try{
  ({WorldScene}=await import('../public/scene.mjs'));
  ({LayerScene}=await import('../public/layer-scene.mjs'));
  ({createForestUnderstory}=await import('../public/woodland-understory.mjs'));
}finally{hooks.deregister();}

const v4={version:'greywood-layers-4',worldKind:'persistent'};
const seed='c2-ecology',numberSeed=seedNumber(seed),grid=CHUNK_SIZE/TILE_SIZE+1;
const near=(a,b,epsilon=1e-6)=>assert.ok(Math.abs(a-b)<epsilon,`${a} != ${b}`);
const attributes=(cx,cy,entities=[],options=v4,state)=>WorldScene.prototype.terrain.call(
  {themeKey:'outpost',terrainMaterial:new THREE.MeshStandardMaterial(),state},{cx,cy,entities},seed,options
).geometry;
const readWeight=(attribute,i)=>[attribute.getX(i),attribute.getY(i),attribute.getZ(i),attribute.getW(i)];
const countDisposals=resource=>{
  let count=0;resource.addEventListener('dispose',()=>count++);return ()=>count;
};
const globalMock=(t,name,value)=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,name);
  Object.defineProperty(globalThis,name,{value,writable:true,configurable:true});
  t.after(()=>original?Object.defineProperty(globalThis,name,original):delete globalThis[name]);
};
const until=async predicate=>{
  for(let i=0;i<40&&!predicate();i++)await tick();
  assert.ok(predicate());
};
const emptySpace={structures:[]};

test('双轴地表权重归一、连续跨过交界，并且相邻区块共享同一条边',()=>{
  assert.deepEqual(biomeWeights({moisture:.50,ether:.54}),[.25,.25,.25,.25]);
  assert.deepEqual(biomeWeights({moisture:.7,ether:.7}),[0,0,1,0]);
  assert.deepEqual(biomeWeights({moisture:.3,ether:.3}),[0,1,0,0]);
  const left=attributes(2,1).getAttribute('biomeWeight'),right=attributes(3,1).getAttribute('biomeWeight');
  let mixed=0;
  for(let i=0;i<left.count;i++){
    const weights=readWeight(left,i);
    near(weights.reduce((a,b)=>a+b),1);
    assert.ok(weights.every(w=>w>=0&&w<=1));
    if(weights.filter(w=>w>.20).length>=2)mixed++;
  }
  assert.ok(mixed>0);
  for(let row=0;row<grid;row++)assert.deepEqual(readWeight(left,(row+1)*grid-1),readWeight(right,row*grid));
  const crossing=[];
  for(let x=40;x<=300;x+=2)crossing.push(biomeWeights(terrainAt(numberSeed,x,87,v4)));
  assert.ok(crossing.slice(0,-12).some((start,i)=>start.some((w,j)=>
    w>.35&&crossing[i+12][j]<w-.22&&crossing.slice(i,i+13).every(weights=>weights[j]>0))));
  for(let i=1;i<crossing.length;i++)assert.ok(crossing[i].every((w,j)=>Math.abs(w-crossing[i-1][j])<.24));
  const legacy=attributes(2,2,[],{version:'greywood-layers-3'}).getAttribute('biomeWeight');
  for(let i=0;i<legacy.count;i++)assert.deepEqual(readWeight(legacy,i),[1,0,0,0]);
});

test('树石微坡在占地内回落到零，古道和试炼不抬高',()=>{
  const isRoad=(x,y)=>[[0,0],[-1,0],[1,0],[0,-1],[0,1]].some(([dx,dy])=>terrainAt(numberSeed,x+dx,y+dy,v4).path);
  const interior=[];
  for(let y=2;y<CHUNK_SIZE;y+=2)for(let x=2;x<CHUNK_SIZE;x+=2)interior.push({x,y});
  const path=interior.find(({x,y})=>terrainAt(numberSeed,x,y,v4).path);
  const [tree,rock]=interior.filter(({x,y})=>!isRoad(x,y)&&x>2&&y>2);
  const entities=[{...tree,kind:'tree'},{...rock,x:rock.x+.25,kind:'rock'},{...path,kind:'tree'}];
  const geometry=attributes(0,0,entities),position=geometry.getAttribute('position');
  const height=({x,y})=>position.getY(y/TILE_SIZE*grid+x/TILE_SIZE);
  near(height(tree),.16);near(height(rock),.08+.08*(1-.25/.95));assert.equal(height(path),0);
  const index=geometry.index.array;
  for(let i=0;i<index.length;i+=3){
    const triangle=Array.from(index.slice(i,i+3),j=>[position.getX(j),position.getY(j),position.getZ(j)]);
    if(triangle.every(([,y])=>y===0))continue;
    assert.ok(entities.slice(0,2).some(e=>triangle.every(([x,,z])=>Math.hypot(x-e.x,z-e.y)<=.950002)));
  }
  const outside=attributes(0,0,entities,{...v4,worldKind:'trial'}).getAttribute('position');
  for(let i=0;i<outside.count;i++)assert.equal(outside.getY(i),0);
});

test('群系地表在无头模式保留 Clay 回退并释放四张纹理',t=>{
  t.mock.method(THREE.TextureLoader.prototype,'load',()=>assert.fail('headless texture request'));
  const material=createWoodlandGround(),shader={uniforms:{},vertexShader:'#include <common>\n#include <begin_vertex>',
    fragmentShader:'#include <common>\n#include <color_fragment>'};
  material.onBeforeCompile(shader);
  assert.equal(shader.uniforms.uBiomeReady.value,0);
  assert.match(shader.vertexShader,/attribute vec4 biomeWeight/);
  assert.match(shader.fragmentShader,/biomeTex=clay/);
  assert.match(shader.fragmentShader,/weightedHeight-\(maxScore-\.24\)/);
  const textures=['uAshwood','uAutumn','uMycelia','uAmethyst'].map(name=>shader.uniforms[name].value);
  assert.equal(new Set(textures).size,4);
  for(const texture of textures){
    assert.equal(texture.wrapS,THREE.RepeatWrapping);assert.equal(texture.wrapT,THREE.RepeatWrapping);
    assert.equal(texture.colorSpace,THREE.SRGBColorSpace);
  }
  const disposed=textures.map(countDisposals);
  material.dispose();assert.deepEqual(disposed.map(count=>count()),[1,1,1,1]);
});

test('软件场景使用原生顶点色地材，区块跳过提灯、林下植被和地表细节',async t=>{
  globalMock(t,'window',new EventTarget());
  globalMock(t,'ResizeObserver',class { observe(){} disconnect(){} });
  const url=new URL('../public/scene.mjs?software-c2',import.meta.url);
  const rendererHook=registerHooks({resolve:resolveShared,load(path,context,next){
    const result=next(path,context);
    return path===url.href?{...result,source:String(result.source).replace('new THREE.WebGLRenderer(', 'new canvas.Renderer(')}:result;
  }});
  let SoftwareWorld;
  try{({WorldScene:SoftwareWorld}=await import(url));}finally{rendererHook.deregister();}
  const canvas={Renderer:class {
    isWebGLRenderer=true;
    getContext(){return {getParameter:()=> 'SwiftShader',RENDERER:0};}
    setPixelRatio(){}
    dispose(){}
  }};
  const scene=new SoftwareWorld(canvas);
  assert.equal(scene.softwareRenderer,true);
  assert.equal(scene.understory,null);
  scene.scatterGround=()=>assert.fail('software scatter');
  const chunk={cx:0,cy:0,entities:[{kind:'tree',x:6,y:6,variant:0,biome:'ashwood'}]};
  const built=scene.buildChunk(chunk,{...v4,kind:'persistent',seed});
  assert.ok(built.ground.material===scene.terrainMaterial);
  assert.equal(scene.terrainMaterial.vertexColors,true);
  assert.equal(scene.terrainMaterial.onBeforeCompile,THREE.Material.prototype.onBeforeCompile);
  assert.ok(built.group.getObjectByName('road-lantern')===undefined);
  assert.ok(built.group.children.some(mesh=>mesh.isInstancedMesh));
  scene.chunks.set('chunk',built);scene.dispose();
});

test('林下交界资源同帧可见，提灯贴路且原型跨区块共享到场景销毁',async t=>{
  const chunk={cx:0,cy:0,entities:[{kind:'tree',x:6,y:8},{kind:'rock',x:8,y:8}]};
  const groups=[new THREE.Group(),new THREE.Group(),new THREE.Group()];
  const headless=createForestUnderstory();
  headless.populate(groups[0],chunk,numberSeed,v4);
  assert.equal(groups[0].getObjectByName('woodland oak').userData.slot,'tree-ecotone-crystaloak');
  assert.match(groups[0].getObjectByName('woodland boulder').userData.slot,/ecotone/);
  const bulb=groups[0].getObjectByName('road-lantern wick');
  assert.equal(bulb.material.emissive.getHex(),0xffd27a);
  assert.ok(bulb.count>0&&bulb.count<=4);
  const matrix=new THREE.Matrix4(),position=new THREE.Vector3(),lamps=[];
  for(let i=0;i<bulb.count;i++){
    bulb.getMatrixAt(i,matrix);position.setFromMatrixPosition(matrix);
    const {x,z}=position;
    assert.equal(terrainAt(numberSeed,x,z,v4).path,false);
    assert.ok(terrainAt(numberSeed,x+1,z,v4).path||terrainAt(numberSeed,x,z+1,v4).path);
    assert.ok(lamps.every(p=>Math.hypot(x-p.x,z-p.z)>=8));lamps.push({x,z});
  }
  groups[0].traverse(obj=>assert.equal(Boolean(obj.isPointLight),false));
  const exclude={bounds:[0,0,CHUNK_SIZE,CHUNK_SIZE]};
  headless.populate(groups[1],chunk,numberSeed,v4,[exclude]);
  assert.ok(groups[1].getObjectByName('road-lantern')===undefined);
  headless.dispose();

  globalMock(t,'window',{});globalMock(t,'document',{});globalMock(t,'Image',class {});
  t.mock.method(THREE.TextureLoader.prototype,'load',()=>new THREE.Texture());
  resetModelLoaderCache();t.after(resetModelLoaderCache);
  const manifest={version:1,slots:{'tree-ecotone-crystaloak':{type:'instanced',url:'c2/tree'},
    'road-lantern':{type:'prefab',url:'c2/light'}}};
  t.mock.method(globalThis,'fetch',async()=>Response.json(manifest));
  const geometry=new THREE.BoxGeometry(),material=new THREE.MeshStandardMaterial({map:new THREE.Texture()});
  const resourceCounts=[geometry,material,material.map].map(countDisposals);
  let treeRequests=0, clock=10000;
  t.mock.method(Date,'now',()=>clock);
  t.mock.method(GLTFLoader.prototype,'loadAsync',async url=>{
    const model=new THREE.Group();
    if(url==='c2/tree'){
      if(++treeRequests===1)throw Error('首次模型请求中断');
      model.add(new THREE.Mesh(geometry,material));
    }
    else model.add(new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial()));
    return {scene:model};
  });
  const forest=createForestUnderstory();t.after(()=>forest.dispose());
  forest.populate(groups[0],chunk,numberSeed,v4);
  await until(()=>treeRequests===1);
  await tick();
  forest.populate(groups[1],chunk,numberSeed,v4);
  await tick();
  assert.equal(treeRequests,1);
  clock+=1001;
  for(const group of groups)forest.populate(group,chunk,numberSeed,v4);
  forest.removeChunk(groups[2]);
  await until(()=>groups.slice(0,2).every(group=>group.getObjectByName('tree-ecotone-crystaloak')));
  assert.equal(treeRequests,2);assert.equal(groups[2].children.length,0);
  const [first,second]=groups.slice(0,2).map(group=>group.getObjectByName('tree-ecotone-crystaloak'));
  assert.ok(first.geometry===second.geometry);assert.ok(second.geometry===geometry);assert.ok(first.material===second.material);
  const disposed=countDisposals(first);
  forest.removeChunk(groups[0]);
  assert.equal(disposed(),1);assert.deepEqual(resourceCounts.map(count=>count()),[0,0,0]);
  forest.dispose();await tick();assert.deepEqual(resourceCounts.map(count=>count()),[1,1,1]);
});

test('四相自动衔接，月夜可锁定，软件渲染和洞窟保持原灯光',()=>{
  const sky=createSkyController();
  assert.deepEqual([0,120,240,360,480].map(t=>sky.resolve(t).phase),['day','dusk','moon','dawn','day']);
  assert.notEqual(sky.resolve(110).sky,SKY_PHASES.day.sky);
  assert.notEqual(sky.resolve(110).sky,SKY_PHASES.dusk.sky);
  for(const phase of Object.keys(SKY_PHASES)){
    sky.setPhase(phase);assert.deepEqual(sky.resolve(2000),{phase,locked:true,...SKY_PHASES[phase]});
  }
  sky.setPhase('moon');
  const scene=new THREE.Scene();scene.background=new THREE.Color(SKY_PHASES.day.sky);scene.fog=new THREE.Fog(SKY_PHASES.day.sky,70,120);
  const sun=new THREE.DirectionalLight(0xffddae,2),fill=new THREE.DirectionalLight(0xc0d5d4,.53),rim=new THREE.DirectionalLight(0x9bc5d0,.76);
  fill.name='fillLight';rim.name='rimLight';scene.add(sun,fill,rim);
  const layer={scene,skyColor:scene.background.clone(),renderer:{toneMappingExposure:1.02}};
  const snapshot=()=>[layer.skyColor.getHex(),scene.background.getHex(),scene.fog.color.getHex(),sun.color.getHex(),sun.intensity,fill.intensity,rim.intensity,layer.renderer.toneMappingExposure];
  const initial=snapshot();
  sky.apply({...layer,softwareRenderer:true},0,1);assert.deepEqual(snapshot(),initial);
  sky.apply({...layer,info:{underground:true}},0,1);assert.deepEqual(snapshot(),initial);
  sky.apply(layer,0,.1);assert.notEqual(scene.background.getHex(),initial[1]);assert.notEqual(scene.background.getHex(),SKY_PHASES.moon.sky);
  sky.apply(layer,0,10);
  assert.equal(scene.background.getHex(),SKY_PHASES.moon.sky);
  assert.equal(scene.fog.color.getHex(),SKY_PHASES.moon.sky);
  assert.ok(fill.intensity>initial[5]&&rim.intensity>initial[6]);
  assert.ok(layer.renderer.toneMappingExposure>1);
  sky.setPhase('invalid');assert.equal(sky.resolve(0).locked,false);
});

test('三剑保留同一手腕挂点，七系附魔显隐和异步剑模换装一致',async t=>{
  const hero=heroModel(),sword=hero.getObjectByName('heroSword'),blade=sword.getObjectByName('剑刃');
  const glow=sword.getObjectByName('swordEnchantGlow'),edge=sword.getObjectByName('swordEnchantEdge');
  const holder=sword.getObjectByName('glbHolder');
  assert.ok(sword.parent===hero);assert.equal(sword.userData.socket,'handR');assert.deepEqual(sword.position.toArray(),[.34,.68,.22]);
  assert.equal(glow.visible,false);assert.equal(edge.visible,false);
  const colors=new Set();
  for(const element of ['fire','wind','lightning','ice','plant','space','shadow']){
    hero.userData.setWeaponEnchant(element);assert.ok(glow.visible&&edge.visible);
    assert.equal(glow.material.color.getHex(),edge.material.color.getHex());colors.add(edge.material.color.getHex());
  }
  assert.equal(colors.size,7);hero.userData.setWeaponEnchant(null);assert.ok(!glow.visible&&!edge.visible);
  const widths=['balanced','greatsword','rapier'].map(weapon=>{hero.userData.setWeapon(weapon);return blade.scale.x;});
  assert.ok(widths[1]>widths[0]&&widths[0]>widths[2]);

  globalMock(t,'window',{});resetModelLoaderCache();t.after(resetModelLoaderCache);
  const slots=Object.fromEntries(['blade','greatsword','rapier'].map(name=>['sword-'+name,{url:'c2/'+name}]));
  t.mock.method(globalThis,'fetch',async()=>Response.json({version:1,slots}));
  const pending=new Map();
  t.mock.method(GLTFLoader.prototype,'loadAsync',url=>new Promise(resolve=>pending.set(url,()=>{
    const scene=new THREE.Group();scene.name=url;scene.add(new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial()));
    resolve({scene});
  })));
  const layer=Object.create(LayerScene.prototype);
  const switchTo=weapon=>{
    hero.userData.setWeapon(weapon);hero.userData.weapon=weapon;return layer.syncWeaponModel(hero,weapon);
  };
  const old=switchTo('greatsword');await until(()=>pending.has('c2/greatsword'));
  const current=switchTo('rapier');await until(()=>pending.has('c2/rapier'));
  assert.equal(blade.visible,true);
  pending.get('c2/rapier')();await current;
  pending.get('c2/greatsword')();await old;
  assert.deepEqual(holder.children.map(child=>child.name),['c2/rapier']);
  assert.ok(sword.getObjectByName('剑刃')===blade);assert.ok(sword.getObjectByName('swordEnchantGlow')===glow);
  const balanced=switchTo('balanced');assert.equal(blade.visible,true);assert.equal(holder.children.length,0);
  await until(()=>pending.has('c2/blade'));pending.get('c2/blade')();await balanced;
  assert.equal(holder.children[0].name,'c2/blade');assert.ok(sword.parent===hero);
});

test('十种实体有清晰部件，实际快照驱动门闸、残留物、计时器和动画',()=>{
  const models={
    'trial-stele':'石碑符文','bridge-gate':'暗铁横梁','lightning-rod':'避雷尖端球','frost-jar':'寒霜陶罐',
    'shadow-core':'暗影靶心核','autumn-slipstream':'顺风气流环','leaf-wall':'赤橙秋叶','bounce-cap':'弹力菌环',
    'dew-orb':'露珠晶核','amethyst-column':'天然紫晶簇',
  };
  const entities=Object.keys(models).map((kind,i)=>({id:kind,kind,x:1+i*.5,y:2,z:0,hp:10,maxHp:10}));
  for(const entity of entities){
    const g=buildPropModel(entity);
    assert.ok(g.getObjectByName(models[entity.kind]),entity.kind);
    for(const name of g.userData.attachments)assert.ok(g.getObjectByName(name).parent===g);
  }
  const scene=Object.create(LayerScene.prototype);scene.hero=heroModel();
  const world={id:'ecology',x:0,y:0,z:0,enchant:{element:'plant'},weapon:'rapier',seed};
  const update=(time,entities)=>scene.update({time,world,space:emptySpace,entities,combat:{}});
  const model=id=>scene.dynamic.get(id).g;
  update(1,entities);
  assert.equal(scene.hero.getObjectByName('swordEnchantGlow').visible,true);
  const oldGate=new THREE.Box3().setFromObject(model('bridge-gate')).max.y;
  const oldCap=model('bounce-cap').getObjectByName('青绿巨菌伞').scale.y;
  const changes={
    'trial-stele':{highlightHint:true},'bridge-gate':{unlocked:true},'lightning-rod':{active:true},'frost-jar':{hp:0,shattered:true},
    'shadow-core':{shadowUntil:4},'leaf-wall':{hp:0,burned:true},'bounce-cap':{cooldownUntil:4},'dew-orb':{cooldownUntil:4},'amethyst-column':{cracked:true},
  };
  const changed=entities.map(entity=>({...entity,...changes[entity.kind]}));
  world.enchant=null;update(2,changed);
  assert.equal(scene.hero.getObjectByName('swordEnchantGlow').visible,false);
  const stele=model('trial-stele').getObjectByName('石碑金光环');
  assert.equal(stele.visible,true);assert.equal(stele.material.color.getHex(),0xffd65c);assert.equal(stele.material.opacity,.88);
  assert.ok(model('bridge-gate').getObjectByName('亮绿导行条'));
  assert.ok(new THREE.Box3().setFromObject(model('bridge-gate')).max.y<oldGate*.2);
  assert.ok(model('lightning-rod').getObjectByName('避雷电弧环'));
  assert.ok(model('frost-jar').visible&&model('frost-jar').getObjectByName('碎落冰片'));
  assert.ok(model('leaf-wall').visible&&model('leaf-wall').getObjectByName('落叶灰烬'));
  const shadowRing=model('shadow-core').getObjectByName('暗影蚀痕环');
  assert.ok(shadowRing);assert.equal(shadowRing.material.color.getHex(),0xd394ff);assert.equal(shadowRing.material.opacity,.92);
  assert.ok(model('amethyst-column').getObjectByName('裂晶脉冲环'));
  assert.ok(model('bounce-cap').getObjectByName('青绿巨菌伞').scale.y<oldCap);
  const smallDew=model('dew-orb').userData.dewCore.scale.y;
  for(const [id,node] of [['trial-stele',stele],['autumn-slipstream',model('autumn-slipstream').userData.slipstreamWings],['dew-orb',model('dew-orb').userData.dewCore]]){
    const before=[...node.scale,...node.position,...node.quaternion];
    scene.animateEntity(scene.dynamic.get(id),.45,.016);
    assert.notDeepEqual([...node.scale,...node.position,...node.quaternion],before);
  }
  update(4,changed);
  const idleShadowRing=model('shadow-core').getObjectByName('暗影蚀痕环');
  assert.ok(idleShadowRing);assert.equal(idleShadowRing.material.color.getHex(),0xb266ff);assert.equal(idleShadowRing.material.opacity,.68);
  near(model('bounce-cap').getObjectByName('青绿巨菌伞').scale.y,oldCap);
  assert.ok(model('dew-orb').userData.dewCore.scale.y>smallDew);
  update(5,changed.map(e=>e.kind==='shadow-core'?{...e,hp:0,broken:true}:e));
  assert.ok(model('shadow-core').visible&&model('shadow-core').getObjectByName('黯灭残核'));
  assert.ok(model('shadow-core').getObjectByName('暗影蚀痕环')===undefined,'击破后应移除暗影蚀痕环');
});

test('暗影核心三态复用几何材质，击破只留下碎座断柱与残核',()=>{
  const scene=Object.create(LayerScene.prototype);
  const entity={id:'core',kind:'shadow-core',x:1,y:2,z:0,hp:10};
  const update=entities=>scene.update({time:2,world:{id:'shadow',x:0,y:0,z:0,seed},space:emptySpace,entities,combat:{}});
  const resources=new Set();
  for(let cycle=0;cycle<3;cycle++){
    for(const state of [{},{shadowUntil:4},{hp:0,broken:true}]){
      update([{...entity,...state}]);
      const g=scene.dynamic.get('core').g, body=g.userData.bodyRoot;
      const parts=name=>body.children.filter(node=>node.name===name);
      assert.ok(g.userData.shadowCore.parent===g);
      if(state.broken){
        assert.ok(g.userData.procedural && !g.getObjectByName('暗影蚀痕环'));
        assert.equal(parts('倾斜暗影符环').length,0);
        assert.equal(parts('紫晶能量丝').length,0);
        assert.equal(parts('碎裂玄石残座').length,4);
        assert.equal(parts('斜插断柱').length,4);
      }else{
        assert.ok(g.userData.shadowRing.parent===g);
        assert.equal(parts('八角沉石基盘')[0].material.color.getHex(),0x271e30);
        assert.equal(parts('内阶暗曜石台')[0].material.color.getHex(),0x362844);
        assert.equal(parts('玄石托爪').length,4);
        const rings=parts('倾斜暗影符环'),threads=parts('紫晶能量丝');
        assert.equal(rings.length,2);assert.equal(threads.length,4);
        assert.ok(rings.every(node=>node.geometry.type==='TorusGeometry' && node.position.y===1.04));
        assert.ok(rings[0].rotation.y*rings[1].rotation.y<0);
        assert.equal(threads[0].material.emissive.getHex(),state.shadowUntil?0xda98ff:0x734b91);
      }
      g.traverse(node=>{
        if(!node.isMesh)return;
        for(const resource of [node.geometry,node.material]){
          if(cycle===0)resources.add(resource);
          else assert.ok(resources.has(resource),node.name);
        }
      });
    }
    const retired=scene.dynamic.get('core').g;
    update([]);
    assert.ok(retired.userData.modelDisposed && !retired.parent && !scene.dynamic.has('core'));
  }
});

test('槽位别名保留显式槽、原型和已登记变体的优先级，静态导入边界不变',()=>{
  for(const [kind,alias] of Object.entries(PROP_SLOT_ALIASES)){
    assert.equal(resolveSlotName(kind,{}, {[alias]:{}}),alias);
    assert.equal(resolveSlotName(kind,{}, {[kind]:{},[alias]:{}}),kind);
    assert.equal(resolveSlotName(kind,{variant:'known'},{known:{},[alias]:{}}),'known');
    assert.equal(resolveSlotName(kind,{archetype:'specimen'},{[alias]:{}}),'specimen');
  }
  assert.equal(resolveSlotName('tree',{variant:'unlisted'},{raven:{}}),'tree');
  const imports=file=>readFileSync(new URL('../public/'+file,import.meta.url),'utf8').match(/^import (?!\().+$/gm);
  assert.deepEqual(imports('layer-scene.mjs'),[
    "import { createBuildingView } from './layer-building.mjs';",
    "import { createEffectsView } from './layer-effects.mjs';",
    "import { createVisibilityView } from './layer-visibility.mjs';",
    "import { createPickingView } from './layer-picking.mjs';",
    "import * as THREE from './vendor/three/three.module.js';",
    "import { WorldScene } from './scene.mjs';",
    "import { THEME_PALETTES, themeTexture, buildEnemyModel, heroModel, companionModel } from './models.mjs';",
    "import { inside,heightAt,surfaces,visible,trace,eye,supportNear } from '/shared/space.mjs';",
  ]);
  assert.deepEqual(imports('models.mjs'),[
    "import { AFFIX_CATALOG } from './monster-catalog.mjs';",
    "import * as THREE from './vendor/three/three.module.js';",
  ]);
});

test('重剑清单启用 flipY 翻转，挂接后剑柄朝下对齐握点且剑尖朝上',async t=>{
  const manifest=JSON.parse(readFileSync(new URL('../public/assets/models/manifest.json',import.meta.url),'utf8'));
  assert.equal(manifest.slots['sword-greatsword']?.flipY,true);
  assert.notEqual(manifest.slots['sword-blade']?.flipY,true);
  assert.notEqual(manifest.slots['sword-rapier']?.flipY,true);

  globalMock(t,'window',{});
  resetModelLoaderCache();
  t.after(resetModelLoaderCache);
  t.mock.method(globalThis,'fetch',async()=>Response.json(manifest));
  t.mock.method(GLTFLoader.prototype,'loadAsync',async url=>{
    assert.equal(url,manifest.slots['sword-greatsword'].url);
    const scene=new THREE.Group();
    const tip=new THREE.Mesh(new THREE.BoxGeometry(.1,.25,.04),new THREE.MeshStandardMaterial());
    tip.name='tipMesh';tip.position.y=.125;
    const hilt=new THREE.Mesh(new THREE.BoxGeometry(.32,.339,.08),new THREE.MeshStandardMaterial());
    hilt.name='hiltMesh';hilt.position.y=1.3195;
    scene.add(tip,hilt);
    return {scene};
  });

  const hero=heroModel('greatsword'),sword=hero.getObjectByName('heroSword'),holder=sword.getObjectByName('glbHolder');
  const layer=Object.create(LayerScene.prototype);
  await layer.syncWeaponModel(hero,'greatsword');
  assert.equal(holder.children.length,1);
  hero.updateMatrixWorld(true);
  const offset=sword.position.clone().negate();
  const fullBox=new THREE.Box3().setFromObject(holder).translate(offset);
  const hiltCenter=new THREE.Box3().setFromObject(holder.getObjectByName('hiltMesh')).translate(offset).getCenter(new THREE.Vector3());
  const tipCenter=new THREE.Box3().setFromObject(holder.getObjectByName('tipMesh')).translate(offset).getCenter(new THREE.Vector3());
  near(fullBox.min.y,-.13,1e-4);
  near(fullBox.max.y,1.14,1e-4);
  assert.ok(hiltCenter.y<.35,`剑柄应翻转至下半段，当前 y=${hiltCenter.y}`);
  assert.ok(tipCenter.y>.75,`剑尖应翻转至上半段，当前 y=${tipCenter.y}`);
});
