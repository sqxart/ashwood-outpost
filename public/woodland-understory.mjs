import * as THREE from './vendor/three/three.module.js';
import { disposeOwnedPrototype, loadManifest } from './model-loader.mjs';
import { cancelModelTasksByOwner, collectObjectTextures, enqueueModelTask, prewarmObjectShaders, prewarmTextureBatch, resolveSlotPriority } from './model-budget-queue.mjs';
import { biomeWeights } from './woodland-ground.mjs';
import { CHUNK_SIZE, hash, terrainAt } from '/shared/generator.mjs';

const treeSlots={
  ashwood:['tree-ashwood-oak','tree-ashwood-fir'],
  autumn:['tree-autumn-maple','tree-autumn-ginkgo','tree-autumn-birch'],
  mycelia:['tree-mycelia-cap','tree-mycelia-twisted'],
  amethyst:['tree-amethyst-charred'],
};
const rockSlots={
  ashwood:['rock-ashwood-fern'],
  autumn:['rock-autumn-leafstone'],
  mycelia:['rock-mycelia-glow'],
  amethyst:['crystal-amethyst-spire','rock-amethyst-obsidian','rock-amethyst-riftshard'],
};
const baseClipOffsets={
  'tree-mycelia-twisted':.075,
  'tree-mycelia-cap':.085,
  'rock-ashwood-fern':.07,
};
const accent={ashwood:0xa6c4b2,autumn:0xf0b371,mycelia:0x90c2b9,amethyst:0xa89bbc};
let loaderPromise;
let gltfDecodeChain = Promise.resolve();
function enqueueGltfDecode(fn) {
  if (typeof globalThis.requestAnimationFrame !== 'function') return fn();
  const next = gltfDecodeChain.then(fn, fn);
  gltfDecodeChain = next.then(
    () => new Promise(r => setTimeout(r, 16)),
    () => new Promise(r => setTimeout(r, 16)),
  );
  return next;
}

function getLoader(){
  return loaderPromise??=Promise.all([
    import('./vendor/three/addons/loaders/GLTFLoader.js'),
    import('./vendor/three/addons/libs/meshopt_decoder.module.js'),
  ]).then(([{GLTFLoader},{MeshoptDecoder}])=>new GLTFLoader().setMeshoptDecoder(MeshoptDecoder))
    .catch(error=>{loaderPromise=undefined;throw error;});
}

function addBreeze(material,seconds,influence){
  const compile=material.onBeforeCompile;
  const prevKey=material.customProgramCacheKey();
  material.onBeforeCompile=(shader,renderer)=>{
    compile.call(material,shader,renderer);
    shader.uniforms.uWoodlandBreeze=seconds;
    shader.vertexShader=shader.vertexShader
      .replace('#include <common>','#include <common>\nuniform float uWoodlandBreeze;')
      .replace('#include <begin_vertex>',`#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec3 origin=(modelMatrix*instanceMatrix[3]).xyz;
          float sway=sin(uWoodlandBreeze*1.15+dot(origin.xz,vec2(.31,.47)));
          transformed.x+=sway*${influence}*clamp(position.y+.35,0.0,1.0);
        #endif`);
  };
  material.customProgramCacheKey=()=>`${prevKey}|breeze-${influence}`;
}

function clipLocalBase(material,transform){
  // 直接在归一化后的模型坐标中裁切，各实例可共用材质并独立贴地。
  const m=transform.elements,rowY=new THREE.Vector4(m[1],m[5],m[9],m[13]);
  const compile=material.onBeforeCompile,prevKey=material.customProgramCacheKey();
  material.onBeforeCompile=(shader,renderer)=>{
    compile.call(material,shader,renderer);
    shader.uniforms.uBaseClipRowY={value:rowY};
    shader.vertexShader=shader.vertexShader
      .replace('#include <common>','#include <common>\nuniform vec4 uBaseClipRowY;\nvarying float vBaseClipY;')
      .replace('#include <begin_vertex>','#include <begin_vertex>\nvBaseClipY = dot(uBaseClipRowY, vec4(position, 1.0));');
    shader.fragmentShader=shader.fragmentShader
      .replace('#include <common>','#include <common>\nvarying float vBaseClipY;')
      .replace('#include <clipping_planes_fragment>','#include <clipping_planes_fragment>\nif (vBaseClipY < 0.0) discard;');
  };
  material.customProgramCacheKey=()=>`${prevKey}|base-clip`;
}

function roadsidePoints(chunk,groundAt,avoid){
  const points=[],ox=chunk.cx*CHUNK_SIZE,oz=chunk.cy*CHUNK_SIZE;
  for(const swap of [false,true]){
    const start=swap?oz:ox,cross=swap?ox:oz;
    for(let along=Math.ceil((start-5)/10)*10+5;along<start+CHUNK_SIZE;along+=10){
      for(let offset=0;offset<CHUNK_SIZE;offset++){
        const x=swap?cross+offset:along,z=swap?along:cross+offset;
        const ground=groundAt(x,z);
        if(ground.path||!groundAt(x+(swap?1:0),z+(swap?0:1)).path||avoid(x,z,.75))continue;
        if(points.some(p=>Math.hypot(p.x-x,p.z-z)<8))continue;
        points.push({x,y:ground.height,z,turn:swap?Math.PI/2:0});
        break;
      }
      if(points.length===4)return points;
    }
  }
  return points;
}

export function createForestUnderstory(){
  const browser=typeof document!=='undefined'&&typeof Image!=='undefined';
  const shape=new THREE.PlaneGeometry(1,1);
  shape.translate(0,.5,0);shape.rotateX(-.72);
  const boulder=new THREE.DodecahedronGeometry(.5,0);
  const pole=new THREE.CylinderGeometry(.085,.15,1.55,6);
  pole.translate(0,.775,0);
  const wick=new THREE.OctahedronGeometry(.16);
  const poleMaterial=new THREE.MeshStandardMaterial({color:0x6e5740,roughness:.9});
  const wickMaterial=new THREE.MeshStandardMaterial({color:0xffd27a,emissive:0xffd27a,emissiveIntensity:1.4});
  const breeze={value:0},materials={},loader=new THREE.TextureLoader();
  for(const kind of ['fern','boulder','oak','flowers']){
    const map=browser?loader.load('/assets/night-art/'+kind+'.webp'):new THREE.Texture();
    map.colorSpace=THREE.SRGBColorSpace;map.anisotropy=4;
    const material=kind==='boulder'
      ?new THREE.MeshStandardMaterial({map,roughness:.92,metalness:.04,color:0xd8dcd4})
      :new THREE.MeshBasicMaterial({map,alphaTest:.35,side:THREE.DoubleSide});
    if(kind!=='boulder')addBreeze(material,breeze,'.035');
    materials[kind]=material;
  }
  const prototypes=new Map(),resolvedPrototypes=new Map(),chunks=new Map();
  const retryAt=new Map();
  let disposed=false;
  function buildSlotMesh(slot,proto,items){
    const {model,transform,scale,yaw}=proto;
    const mesh=createBatch(slot,model.geometry,model.material,items.map(({tint,...item})=>item),(dummy,item)=>{
      dummy.position.set(item.x,item.y,item.z);
      dummy.rotation.y=yaw+(item.turn??item.phase*2*Math.PI);
      dummy.scale.setScalar(scale*(item.phase===undefined?1:.88+item.phase*.24));
      dummy.updateMatrix();
      return dummy.matrix.multiply(transform);
    });
    mesh.castShadow=true;
    mesh.receiveShadow=true;
    return mesh;
  }
  function loadSlot(slot){
    if(Date.now()<(retryAt.get(slot)??0))return Promise.resolve(null);
    if(!prototypes.has(slot))prototypes.set(slot,loadManifest().then(async manifest=>{
      const config=manifest?.slots[slot];
      if(disposed||!config?.url||config.status==='pending'||
        (config.type!=='instanced'&&!(config.type==='prefab'&&(slot==='road-lantern'||slot==='waystone-signpost'))))return null;
      const loader=await getLoader();
      if(disposed)return null;
      const {scene}=await enqueueGltfDecode(()=>loader.loadAsync(config.url));
      const model=scene.getObjectByProperty('isMesh',true);
      if(disposed||!model){disposeOwnedPrototype(scene);return null;}
      scene.updateMatrixWorld(true);
      const bounds=new THREE.Box3().setFromObject(model);
      const transform=model.matrixWorld.clone();
      const center=bounds.getCenter(new THREE.Vector3());
      transform.premultiply(new THREE.Matrix4().makeTranslation(-center.x,-bounds.min.y,-center.z));
      const clipOffset=baseClipOffsets[slot];
      if(clipOffset)transform.premultiply(new THREE.Matrix4().makeTranslation(0,-clipOffset,0));
      for(const material of new Set([model.material].flat())){
        if(slot.startsWith('tree-'))addBreeze(material,breeze,'.024');
        if(clipOffset)clipLocalBase(material,transform);
      }
      return {scene,model,transform,scale:config.scale??1,yaw:config.yaw??0,height:bounds.max.y-bounds.min.y-(clipOffset??0),warmed:false};
    }).catch(()=>null).then(proto=>{
      if(!proto&&!disposed){
        prototypes.delete(slot);
        retryAt.set(slot,Date.now()+1000);
      }else if(proto&&!disposed){
        resolvedPrototypes.set(slot,proto);
      }
      return proto;
    }));
    return prototypes.get(slot);
  }

  function createBatch(name,geometry,material,items,place){
    const mesh=new THREE.InstancedMesh(geometry,material,items.length);
    mesh.name=name;
    const dummy=new THREE.Object3D(),color=new THREE.Color();
    items.forEach((item,i)=>{
      const matrix=place(dummy,item);
      mesh.setMatrixAt(i,matrix);
      if(item.tint!==undefined)mesh.setColorAt(i,color.setHex(item.tint).multiplyScalar(.82+item.phase*.27));
    });
    mesh.instanceMatrix.needsUpdate=true;
    mesh.computeBoundingSphere();
    return mesh;
  }

  function batch(group,name,geometry,material,items,place){
    const mesh=createBatch(name,geometry,material,items,place);
    group.add(mesh);
    return mesh;
  }

  function removeChunk(group){
    const root=chunks.get(group);
    if(!root)return;
    cancelModelTasksByOwner(root);
    chunks.delete(group);root.removeFromParent();
    root.traverse(o=>{if(o.isInstancedMesh)o.dispose();});
  }

  return {
    animate(seconds){breeze.value=seconds;},
    populate(group,chunk,seed,options,structures=[],{isMobile=false}={}){
      if(disposed)return;
      removeChunk(group);
      const root=new THREE.Group();root.name='woodland understory';chunks.set(group,root);group.add(root);
      const cover=options?.worldKind==='trial'||options?.worldKind==='raid'||options?.worldKind==='abyss';
      const persistent=options?.version==='greywood-layers-4'&&(!options.worldKind||options.worldKind==='persistent');
      const groundAt=(x,z)=>terrainAt(seed,x,z,options);
      const avoid=(x,z,margin)=>structures.some(({bounds:b})=>x>b[0]-margin&&x<b[2]+margin&&z>b[1]-margin&&z<b[3]+margin);
      const batches=new Map();
      const add=(kind,x,z,w,h,phase,biome,slot)=>{
        const key=slot??kind;
        if(!batches.has(key))batches.set(key,{kind,slot,items:[]});
        batches.get(key).items.push({x,y:groundAt(x,z).height,z,w,h,phase,tint:accent[biome]??0xb7c6ae});
      };
      for(const e of chunk.entities){
        if(e.kind!=='tree'&&e.kind!=='rock')continue;
        const tree=e.kind==='tree';
        const ground=groundAt(e.x,e.y),biome=e.biome??ground.biome;
        if(!persistent&&(biome==='amethyst'||biome==='mycelia'))continue;
        const k=hash(seed,Math.floor(e.x),Math.floor(e.y),341);
        let slot;
        if(persistent){
          const [,second]=biomeWeights(ground).sort((a,b)=>b-a);
          if(second>.20)slot=tree?'tree-ecotone-crystaloak':k<.7?'prop-ecotone-mosslog':'rock-ecotone-waymarker';
          else if(tree){const pool=treeSlots[biome]??treeSlots.ashwood;slot=pool[Math.floor(k*pool.length)];}
          else {const pool=rockSlots[biome]??rockSlots.ashwood;slot=pool[Math.floor(k*pool.length)];}
        }
        if(tree)add('oak',e.x,e.y,3.15+2*k,3.8+2.05*k,k,biome,slot);
        else add('boulder',e.x,e.y,1.55+k*.4,1.23+k*.28,k,biome,slot);
        const dx=Math.cos(k*18)*1.09,dz=Math.sin(k*18)*.84;
        if(k>.36&&!avoid(e.x+dx,e.y+dz,2))add(k>.85?'flowers':'fern',e.x+dx,e.y+dz,.79+k*.43,.54+k*.37,1-k,biome);
      }
      const extraCount=isMobile?10:18;
      if(!cover)for(let n=0;n<extraCount;n++){
        const rand=i=>hash(seed,chunk.cx,chunk.cy,621+n*4+i);
        const x=(chunk.cx+rand(0))*CHUNK_SIZE,z=(chunk.cy+rand(1))*CHUNK_SIZE,ground=groundAt(x,z);
        if(ground.path||avoid(x,z,1.5))continue;
        const t=rand(2);add(t>.73?'flowers':'fern',x,z,1+.9*t,.55+.6*t,t,ground.biome);
      }

      const addPrototype=(slot,items,fallback,onReady)=>{
        if(!browser)return;
        void loadSlot(slot).then(proto=>{
          if(!proto||disposed||chunks.get(group)!==root)return;
          const priority = resolveSlotPriority(slot, 'understory');
          const protoTextures = collectObjectTextures(proto.model);
          const mountReady = async () => {
            if (disposed || chunks.get(group) !== root) return;
            const { scale, height } = proto;
            const mesh = buildSlotMesh(slot, proto, items);
            let attached = false;
            try {
              const warmed = await prewarmObjectShaders(mesh).catch(() => false);
              if (warmed) proto.warmed = true;
              if (disposed || chunks.get(group) !== root) return;
              await enqueueModelTask({ priority, owner: root, run: () => {
                if (disposed || chunks.get(group) !== root) return;
                attached = true;
                root.add(mesh);
                fallback.removeFromParent();
                fallback.dispose();
                onReady?.(height * scale);
              } });
            } finally {
              if (!attached) mesh.dispose();
            }
          };
          // 先分帧预热全部模型贴图与实例化着色器，再移除占位并加入渲染场景。
          if (protoTextures.length) void prewarmTextureBatch(protoTextures, { priority, owner: root }).then(mountReady);
          else void mountReady();
        });
      };
      for(const {kind,slot,items} of batches.values()){
        const readyProto=browser&&slot?resolvedPrototypes.get(slot):null;
        if(readyProto?.warmed){
          // 同树种/岩石母版已完成贴图与着色器预热时直接挂 3D 实例化网格，不再闪回 2D 纸片占位。
          root.add(buildSlotMesh(slot,readyProto,items));
          continue;
        }
        const solid=kind==='boulder';
        const fallback=batch(root,`woodland ${kind}`,solid?boulder:shape,materials[kind],items,(dummy,item)=>{
          const {x,y,z,w,h,phase}=item;
          dummy.position.set(x,y+(solid?h*.36:-.03),z);
          dummy.scale.set(w,h,solid?w*.8:1);
          dummy.rotation.set(0,solid?phase*6.28:0,(phase-.5)*.085);
          dummy.updateMatrix();return dummy.matrix;
        });
        if(slot){fallback.userData.slot=slot;addPrototype(slot,items,fallback);}
      }

      const lamps=persistent?roadsidePoints(chunk,groundAt,avoid):[];
      if(lamps.length){
        const placeAt=height=>(dummy,{x,y,z})=>{
          dummy.position.set(x,y+height,z);dummy.updateMatrix();return dummy.matrix;
        };
        const posts=batch(root,'road-lantern',pole,poleMaterial,lamps,placeAt(0));
        const wicks=batch(root,'road-lantern wick',wick,wickMaterial,lamps,placeAt(1.58));
        addPrototype('road-lantern',lamps,posts,height=>{
          const dummy=new THREE.Object3D(),place=placeAt(height*.86);
          lamps.forEach((lamp,i)=>wicks.setMatrixAt(i,place(dummy,lamp)));
          wicks.instanceMatrix.needsUpdate=true;wicks.computeBoundingSphere();
        });
      }
      const signs=persistent?chunk.entities.filter(e=>e.kind==='waystone-signpost'):[];
      if(signs.length){
        const items=signs.map(({x,y:z})=>({x,y:groundAt(x,z).height,z,turn:0}));
        const fallback=batch(root,'waystone-signpost',pole,poleMaterial,items,(dummy,p)=>{
          dummy.position.set(p.x,p.y,p.z);dummy.updateMatrix();return dummy.matrix;
        });
        addPrototype('waystone-signpost',items,fallback);
      }
    },
    removeChunk,
    dispose(){
      if(disposed)return;
      disposed=true;
      for(const group of chunks.keys())removeChunk(group);
      for(const pending of prototypes.values())void pending.then(proto=>{if(proto)disposeOwnedPrototype(proto.scene);});
      prototypes.clear();
      resolvedPrototypes.clear();
      for(const resource of [shape,boulder,pole,wick,poleMaterial,wickMaterial])resource.dispose();
      for(const m of Object.values(materials)){m.map?.dispose();m.dispose();}
    },
  };
}
