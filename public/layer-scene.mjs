import { createBuildingView } from './layer-building.mjs';
import { createEffectsView } from './layer-effects.mjs';
import { createVisibilityView } from './layer-visibility.mjs';
import { createPickingView } from './layer-picking.mjs';
import * as THREE from './vendor/three/three.module.js';
import { WorldScene } from './scene.mjs';
import { THEME_PALETTES, themeTexture, buildEnemyModel, heroModel, companionModel } from './models.mjs';
import { inside,heightAt,surfaces,visible,trace,eye,supportNear } from '/shared/space.mjs';

/** 原地切换破防金环等敌人瞬态挂件，复用既有几何与材质以保持零重编及静态导入契约。 */
function toggleStaggerHalo(g,active,scene){
  const cur=g.getObjectByName('破防金环');
  if(active&&!cur){
    scene.geo??={};
    scene.geo.staggerHalo??=new THREE.TorusGeometry(1.18,.08,6,24);
    scene.materials??=new Map();
    let mat=scene.materials.get('staggerHalo');
    if(!mat){mat=new THREE.MeshBasicMaterial({color:0xffda75,transparent:true,opacity:.84,depthWrite:false});scene.materials.set('staggerHalo',mat);}
    const ring=new THREE.Mesh(scene.geo.staggerHalo,mat);
    ring.name='破防金环';ring.rotation.x=Math.PI/2;ring.position.y=.08;
    g.add(ring);
  }else if(!active&&cur){
    cur.removeFromParent();
  }
}

/** 楼层表：高度、编号、名称与统一配色（楼板、脚下圈、HUD 共用）。 */
export const FLOORS=[
  {z:8,code:'3F',name:'三层',color:0xd9c58f,wall:0x8a7a52,css:'#c9a94f'},
  {z:4,code:'2F',name:'二层',color:0xd9c58f,wall:0x8a7a52,css:'#c9a94f'},
  {z:2,code:'1.5F',name:'中段',color:0xc7be97,wall:0x767862,css:'#aeb07a'},
  {z:0,code:'1F',name:'地面',color:0xb6bca8,wall:0x66776b,css:'#8d9a80'},
  {z:-4,code:'B1',name:'地下',color:0x6f9a9b,wall:0x4c6a6c,css:'#4f8a8d'}
];
/** 七大源系法术、刀光与共鸣共用光效色。 */
export const ELEMENT_COLORS={fire:0xff8a36,wind:0x79d9cf,lightning:0xccb5ff,ice:0x8edfff,plant:0x8ac85e,space:0x7692ff,shadow:0xab65c9};
/** 三阶试炼分别使用赤砂、幽青和墨金材质与雾色。 */
export const THEMES=THEME_PALETTES;
const STAIR_COLOR=0xe0bf4a, ROOF_COLOR=0x52695f, CLIP_ABOVE=3.3;
const gripEuler=new THREE.Euler(),gripQuaternion=new THREE.Quaternion();

/** 远端只播放已收到的模拟时间，断流时的外推年龄与播放游标分开累计。 */
function advanceRemoteClock(clock, dt) {
  if (clock.pending) {
    const extra = Math.min(.08, Math.max(0,clock.pending-1)/30 + Math.max(0,clock.quiet-.07));
    clock.delay += ((.06+extra)-clock.delay)*(extra ? .75 : .15);
    clock.quiet=0; clock.pending=0;
  }
  const lead=clock.latest-clock.play;
  const error=lead+clock.quiet-clock.delay;
  const rate=Math.max(.75,Math.min(1.6,1+error*3.8));
  const played=Math.min(lead,dt*rate);
  clock.play+=played;
  clock.coast=played>=lead ? Math.min(.38,clock.coast+Math.max(0,dt-played/rate)) : 0;
  clock.quiet+=dt;
}

function syncSwordSocket(sword,body,socket){
  const p=socket?.position;
  if(Array.isArray(p)&&p.length===3)sword.position.fromArray(p);
  else if(p?.x!=null&&p.y!=null&&p.z!=null)sword.position.copy(p);
  else sword.position.set(socket?.x??.34,socket?.y??.68,socket?.z??.22);
  sword.position.applyQuaternion(body.quaternion).add(body.position);
  sword.quaternion.copy(body.quaternion);
  const q=socket?.quaternion,r=socket?.rotation;
  if(q){
    if(Array.isArray(q))gripQuaternion.fromArray(q);
    else gripQuaternion.set(q.x,q.y,q.z,q.w);
    sword.quaternion.multiply(gripQuaternion);
  }else if(r||socket?.rx!==undefined||socket?.ry!==undefined||socket?.rz!==undefined){
    gripEuler.set(r?.x??r?.[0]??socket.rx??0,r?.y??r?.[1]??socket.ry??0,r?.z??r?.[2]??socket.rz??0,r?.order??'XYZ');
    sword.quaternion.multiply(gripQuaternion.setFromEuler(gripEuler));
  }
}

function trimDewBase(g){
  const data=g.userData;
  // 新版 prop-dew-bud.glb 已清除方形底板并居中接地，仅保留贴地呼吸光晕。
  const geometry=new THREE.RingGeometry(.10,.96,40,4);
  const positions=geometry.attributes.position,colors=[];
  for(let i=0;i<positions.count;i++){
    const radius=Math.hypot(positions.getX(i),positions.getY(i));
    const t=THREE.MathUtils.clamp((radius-.10)/.86,0,1);
    colors.push(1,1,1,Math.sin(Math.PI*t)**2);
  }
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,4));
  const halo=new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({
    color:0x8af5e2,vertexColors:true,transparent:true,opacity:.28,depthWrite:false
  }));
  halo.rotation.x=-Math.PI/2;halo.position.y=.032;
  g.add(halo);data.dewGroundHalo=halo;
  data.dewBaseTrimmed=true;
}

/** 按高度取所在楼层；以楼梯中点切换，避免在楼梯上来回跳。 */
export const floorOf=(z=0)=>z<=-2?-4:z<=1?0:z<=3?2:z<=6?4:8;
export const floorMeta=level=>FLOORS.find(f=>f.z===level)||FLOORS.find(f=>f.z===0);
/** 按墙体底高归属楼层，防止门楣/窗楣（z1=level+2.5）被错分到上一层。 */
export const wallFloor=w=>w.z1<-.1?-4:w.z1<3.9?0:w.z1<7.9?4:8;

/**
 * 计算玩家的楼层状态，供渲染与 HUD 共用。
 * covered：头顶有楼板/屋顶/地层覆盖（即“在室内”），决定是否剖切。
 * nearStructure：是否在建筑外扩 1.5m 范围内，确保站在门口或露台时保持剖切激活。
 */
export function floorInfo(space,p){
  if(!space||!p)return null;
  const all=surfaces(space),hasMid=all.some(s=>s.zEnd===undefined&&Math.abs(s.z-2)<.4);
  const rawLevel=floorOf(p.z),level=!hasMid&&rawLevel===2?(p.z>=2?4:0):rawLevel;
  const stair=all.find(s=>s.zEnd!==undefined&&inside(p,s.rect)&&Math.abs(heightAt(s,p.x,p.y)-p.z)<.6);
  const overhead=all.some(s=>s.zEnd===undefined&&s.z>p.z+1&&inside(p,s.rect));
  const underTerrain=p.z<-1&&!space.structures.some(s=>s.terrainHoles.some(h=>inside(p,h)));
  const inOpenBasin=all.some(s=>s.zEnd===undefined&&visibilityView.isOpenBasinSurface(s)&&Math.abs(s.z-p.z)<1.2&&inside(p,s.rect));
  const nearStructure=space.structures.some(s=>inside(p,s.bounds,-5.0));
  const levels=[...new Set(space.structures.flatMap(s=>s.surfaces.filter(f=>f.walkable&&f.zEnd===undefined).map(f=>floorOf(f.z))))].sort((a,b)=>b-a);
  return {level,stair:stair?{from:floorOf(Math.min(stair.z,stair.zEnd)),to:floorOf(Math.max(stair.z,stair.zEnd))}:null,covered:overhead||underTerrain,underground:level===-4&&(overhead||underTerrain||!inOpenBasin),nearStructure,levels};
}

/** 仅从真实连接生成引导，端点坐标随建筑平移，不凭楼层猜测出口。 */
export function routeMarkers(structure){
  const labels={upstairs:['大厅 ↓','二层 ↑'],downstairs:['大厅 ↑','地下 ↓'],'exit-stairs':['野外 ↑','地下 ↓'],'terrace-door':['露台','观察室'],'tunnel-door':['出口 →','设备间 ←']};
  return (structure.links||[]).flatMap(link=>{
    const suffix=link.id.split(':').at(-1);
    let pair=labels[suffix];
    if(!pair&&(link.kind==='stair'||link.kind==='lift'||/(?:flight|outbound|return|descent|updraft)/.test(suffix))){
      pair=[link.start,link.end].map((p,i)=>{
        const goal=i?link.start:link.end;
        return floorMeta(floorOf(goal.z)).name+(goal.z>p.z?' ↑':' ↓');
      });
    }
    if(!pair)return [];
    return [link.start,link.end].map((p,i)=>({...p,text:pair[i]}));
  });
}

export class LayerScene extends WorldScene {
  constructor(canvas){
    super(canvas);
    if (this.renderer) {
      try {
        this.initializeLayers();
      } catch {
        this.dispose();
        this.enterTextMode();
      }
    }
    // 冻结入口等待首次连接后才挂载 HUD，暂存这段期间的模式与存盘通知。
    const win = canvas?.ownerDocument?.defaultView;
    this.motionPreference = win?.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (win) {
      const pending = new Map();
      const events = ['ashwood:sim-mode','ashwood:persistence-warning','ashwood:archive-conflict','ashwood:archive-open'];
      const remember = event => {
        if (event.type === 'ashwood:sim-mode') pending.clear();
        pending.set(event.type, event);
      };
      for (const type of events) win.addEventListener(type, remember);
      this.takeStartupNotices = () => {
        for (const type of events) win.removeEventListener(type, remember);
        const notices = [...pending.values()];
        pending.clear();
        return notices;
      };
    }
  }
  initializeLayers(){
    this._budgetDriverToken = Symbol('LayerSceneBudget');
    void import('./model-budget-queue.mjs').then(mod => {
      if (this.disposed) return;
      this._modelBudget = mod;
      mod.setModelBudgetFrameDriver(this._budgetDriverToken, true, this.renderer, () => ({
        renderer: this.renderer,
        camera: this.camera,
        scene: this.scene,
        heroScene: this.heroScene,
        postTarget: this.postPipeline && this.postPipeline.quality !== 'low'
          ? this.postPipeline.composer?.renderTarget1 : null,
      }));
    }).catch(() => {});
    this.renderer.shadowMap.enabled=false;
    this.renderer.toneMapping=THREE.ACESFilmicToneMapping;this.renderer.toneMappingExposure=1.02;
    this.preferredQuality = this.readStoredQuality() ?? (this.softwareRenderer || this.lowEndGpu ? 'low' : this.renderProfile?.defaultQuality ?? 'high');
    if (this.renderProfile?.isMobile) this.setRenderQuality(this.preferredQuality, { persist: false });
    else {
      this.renderer.setPixelRatio((this.softwareRenderer || this.lowEndGpu) ? 1 : Math.min(globalThis.devicePixelRatio || 1, 1.25));
      this.resize();
    }
    this.structureGroup=new THREE.Group();this.scene.add(this.structureGroup);
    this.surfaceMeshes=[];this.wallMeshes=[];this.decorGroups=[];this.dynamic=new Map();this.spellMeshes=new Map();this.structureKey='';this.labels=[];
    this.geo.decorColumn=new THREE.CylinderGeometry(.5,.5,1,8);
    this.geo.decorRing=new THREE.TorusGeometry(.5,.04,4,24);
    this.camera.far=200;this.camera.updateProjectionMatrix();
    this.skyColor=new THREE.Color(0xcbd2c1);this.caveColor=new THREE.Color(0x1d2725);
    this.scene.fog=new THREE.Fog(0xcbd2c1,70,120);
    this.scene.traverse(o=>{
      if(o.isDirectionalLight&&!o.name){o.color.setHex(0xffddae);o.intensity=2.0;}
      if(o.name==='fillLight'){o.color.setHex(0xc0d5d4);o.intensity=.53;}
      if(o.name==='rimLight'){o.color.setHex(0x9bc5d0);o.intensity=.76;}
    });
    this.initSkyController?.();
    // 剖切平面：只保留 y ≤ constant 的建筑几何；只作用于建筑材质，不切树木和角色。
    this.renderer.localClippingEnabled=true;this.renderer.autoClear=false;
    this.clip=new THREE.Plane(new THREE.Vector3(0,-1,0),10.5);this.structureMaterials=new Map();
    this.viewLevel=0;this.clipValue=10.5;this.info=null;this.blockedAim=null;this.heroVisualOffset=new THREE.Vector3();
    this.cachedGround=null;this.cachedBlockedAim=null;this.cachedGroundKey='';this.cachedGroundAt=0;
    // 跨层瞄准线与视线受阻环。
    this.aimLineGeo=new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(),new THREE.Vector3()]);
    this.aimLine=new THREE.Line(this.aimLineGeo,new THREE.LineBasicMaterial({color:0xfffa00,transparent:true,opacity:.8,depthWrite:false}));
    this.aimLine.frustumCulled=false;
    this.aimLine.visible=false;this.scene.add(this.aimLine);
    this.blockMark=new THREE.Mesh(this.geo.circle,new THREE.MeshBasicMaterial({color:0xe05a47,transparent:true,opacity:.9,side:THREE.DoubleSide,depthWrite:false}));
    this.blockMark.rotation.x=-Math.PI/2;this.blockMark.visible=false;this.scene.add(this.blockMark);
    // 压暗层：覆盖建筑主楼区域（20.4×20.4），仅在室内压暗下层房间与楼梯井，不影响建筑外露天草地。
    this.dimPlane=new THREE.Mesh(new THREE.PlaneGeometry(20.4,20.4),new THREE.MeshBasicMaterial({color:0x0f1716,transparent:true,opacity:0,depthWrite:false}));
    this.dimPlane.rotation.x=-Math.PI/2;this.dimPlane.renderOrder=5;this.scene.add(this.dimPlane);
    // 角色单独成景：先画世界，再画“被遮挡的剪影”，最后画角色本体。
    this.scene.remove(this.hero);this.heroScene=new THREE.Scene();this.heroScene.add(this.hero);
    this.lightScene(this.heroScene,1.95);
    const key=new THREE.DirectionalLight(0xfff7df,1.8);key.position.set(-15,28,15);this.heroScene.add(key);
    this.footRing=new THREE.Mesh(new THREE.RingGeometry(.62,.84,40),new THREE.MeshBasicMaterial({color:floorMeta(2).color,transparent:true,opacity:.68,side:THREE.DoubleSide,depthWrite:false}));
    this.footRing.rotation.x=-Math.PI/2;this.footRing.position.y=.05;this.hero.add(this.footRing);
    this.ghostScene=new THREE.Scene();
    this.ghostMaterial=new THREE.MeshBasicMaterial({color:0xfffa00,transparent:true,opacity:.55,depthWrite:false,depthFunc:THREE.GreaterDepth});
    if(!this.softwareRenderer){
      this.contacts=this.createWoodlandContact?.();
      this.contacts?.attach(this.hero);
    }
    this.rebuildHeroGhost();
    if(typeof window!=='undefined'&&this.renderer){this.initDust();this._initPostPipeline();}
  }
  restoreLayerContext() {
    if (this.postPipeline && this._postModules) {
      const { quality } = this.postPipeline;
      this.postPipeline.dispose();
      this.postPipeline = null;
      this._buildPostPipeline(quality);
    }
    this._modelBudget?.invalidateRendererTextures?.(this.renderer);
    this._vfxWarmedModes?.clear();
    this._vfxWarmingModes?.clear();
    this._vfxShadersWarmed = false;
    this.__vfxEngine?.invalidateShaders?.();
    const collect = this._modelBudget?.collectObjectTextures;
    if (typeof collect === 'function') {
      const restoredTextures = [];
      for (const root of [this.scene, this.heroScene, this.ghostScene]) {
        if (root) restoredTextures.push(...collect(root));
      }
      if (restoredTextures.length) {
        this._modelBudget.enqueueTexturePrewarm?.(restoredTextures, { priority: 95, renderer: this.renderer });
      }
    }
    const mode = this.postPipeline && this.postPipeline.quality !== 'low' ? 'hdr' : 'direct';
    void this.warmupVfxShaders?.({ mode });
  }
  initDust(){
    if(typeof window==='undefined'||!this.renderer||this.dust)return;
    const count=this.renderProfile?.dustCount ?? 144;
    const positions=new Float32Array(count*3),seeds=new Float32Array(count*3);
    for(let i=0;i<count;i++){seeds[i*3]=(i*.61803398875%1)*32;seeds[i*3+1]=(i*.41421356237%1)*5;seeds[i*3+2]=(i*.73205080757%1)*32;}
    const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.BufferAttribute(positions,3));
    this.dust=new THREE.Points(geometry,new THREE.PointsMaterial({color:0xd7e1d5,size:.035,transparent:true,opacity:.26,depthWrite:false,sizeAttenuation:true}));
    this.dust.name='ambientDust';this.dust.userData.seeds=seeds;this.dust.frustumCulled=false;this.dust.visible=false;this.scene.add(this.dust);
  }
  animateDust(seconds){
    if(!this.dust)return;
    this.dust.visible=Boolean(this.state?.world);if(!this.dust.visible)return;
    const attribute=this.dust.geometry.attributes.position,seeds=this.dust.userData.seeds;
    for(let i=0;i<attribute.count;i++){
      const x=seeds[i*3]+seconds*.075,z=seeds[i*3+2]+seconds*.045;
      attribute.setXYZ(i,((x-this.follow.x)%32+32)%32-16,(seeds[i*3+1]+seconds*.055)%5+.25,((z-this.follow.z)%32+32)%32-16);
    }
    this.dust.position.copy(this.follow);attribute.needsUpdate=true;
  }
  createTelegraph(entry){
    const group=new THREE.Group();group.name='enemyTelegraph';group.visible=false;
    if(entry.e.kind==='ranger'){
      const line=new THREE.Mesh(new THREE.BoxGeometry(.045,.045,1),new THREE.MeshBasicMaterial({color:0xff5b32,transparent:true,opacity:.9,depthWrite:false}));
      line.name='rangerAim';line.position.y=.9;group.add(line);group.userData.line=line;
    }else{
      const corridor=new THREE.Mesh(new THREE.PlaneGeometry(.9,3.15),new THREE.MeshBasicMaterial({color:0xf03c32,transparent:true,opacity:.24,side:THREE.DoubleSide,depthWrite:false}));
      corridor.name='rushCorridor';corridor.rotation.x=-Math.PI/2;corridor.position.set(0,.06,3.15/2);group.add(corridor);
      const shape=new THREE.Shape();shape.moveTo(-.10,2.12);shape.lineTo(.10,2.12);shape.lineTo(.10,2.56);shape.lineTo(.34,2.56);shape.lineTo(0,3.1);shape.lineTo(-.34,2.56);shape.lineTo(-.10,2.56);shape.closePath();
      const arrow=new THREE.Mesh(new THREE.ShapeGeometry(shape),new THREE.MeshBasicMaterial({color:0xff513a,transparent:true,opacity:.88,side:THREE.DoubleSide,depthWrite:false}));
      arrow.name='rushArrow';arrow.rotation.x=Math.PI/2;arrow.position.y=.069;group.add(arrow);
    }
    entry.telegraphVisual=group;this.scene.add(group);
  }
  syncTelegraph(entry){
    const visual=entry.telegraphVisual;if(!visual)return;
    const {e,g}=entry,simTime=this.state?.time??0,winding=(e.windup??0)>simTime,length=Math.hypot(e.attackX||0,e.attackY||0);
    visual.visible=Boolean(this.state?.world&&g.visible&&e.hp!==0&&winding&&length);if(!visual.visible)return;
    const dx=e.attackX/length,dy=e.attackY/length;
    visual.position.set(g.position?.x??e.x,g.position?.y??(e.z??0),g.position?.z??e.y);visual.rotation.y=Math.atan2(dx,dy);
    const line=visual.userData.line;
    if(line && (entry.aimSpace!==this.state?.space || entry.aimEntity!==e)){
      entry.aimSpace=this.state?.space;entry.aimEntity=e;
      const from={x:e.x,y:e.y,z:(e.z??0)+.9},to={x:e.x+dx*8,y:e.y+dy*8,z:from.z};
      const hit=this.state?.space?trace(this.state.space,from,to):null,distance=hit?8*hit.t:8;
      line.scale.z=distance;line.position.z=distance/2;
    }
  }
  removeTelegraph(entry){
    const visual=entry.telegraphVisual;if(!visual)return;
    this.scene.remove(visual);visual.traverse(o=>{if(o.isMesh){o.geometry.dispose();o.material.dispose();}});entry.telegraphVisual=null;
  }
  clearHeroGhost(){
    this.ghost?.removeFromParent();
    this.ghost?.traverse(node=>{if(node.isInstancedMesh)node.dispose();});
    for(const skeleton of this.ghostSkeletons??[])skeleton.dispose();
    this.ghostSkeletons?.clear();
    this.ghost=null;
    this.bodySword=this.ghostSword=null;
  }
  rebuildHeroGhost(cloneVisual=body=>body.clone(true)){
    if(!this.hero||!this.ghostScene)return;
    this.clearHeroGhost();
    this.ghostSkeletons=new Set();
    this.ghost=new THREE.Group();
    const body=this.hero.userData.bodyRoot;
    if(body){
      const visual=cloneVisual(body);
      this.bodySword=body.getObjectByName('hero_sword');
      this.ghostSword=visual.getObjectByName('hero_sword');
      const borrowed=new Set();
      body.traverse(node=>{if(node.isSkinnedMesh)borrowed.add(node.skeleton);});
      visual.traverse(node=>{
        if(node.isSkinnedMesh&&!borrowed.has(node.skeleton))this.ghostSkeletons.add(node.skeleton);
      });
      this.linkWoodlandGhostPose?.(body,visual);
      for(const name of ['footRing','vfxShieldDome','vfxFreezeCrystal']){
        const excluded=visual.getObjectByName(name);excluded?.parent?.remove(excluded);
      }
      visual.traverse(o=>{if(o.isMesh){o.material=this.ghostMaterial;o.castShadow=o.receiveShadow=false;}});
      this.ghost.add(visual);
    }
    this.ghost.scale.copy(this.hero.scale);this.ghostScene.add(this.ghost);
  }
  readStoredQuality() {
    try {
      const quality = globalThis.localStorage?.getItem('ashwood.graphics.quality');
      if (['low', 'medium', 'high'].includes(quality)) return quality;
    } catch {}
  }
  getRenderQuality() {
    return this.preferredQuality ?? this.renderProfile?.defaultQuality ?? 'high';
  }
  _transitionPostQuality(nextQuality) {
    const pipeline = this.postPipeline;
    if (!pipeline || this.disposed) return;
    const mode = nextQuality !== 'low' ? 'hdr' : 'direct';
    if (typeof pipeline.transitionQuality === 'function' && typeof this.renderer?.compile === 'function') {
      void pipeline.transitionQuality(nextQuality, {
        warmupExtra: !this.softwareRenderer && this.camera
          ? () => this.warmupVfxShaders?.({ mode })
          : undefined,
      }).catch(() => {});
    } else {
      pipeline.setQuality?.(nextQuality);
    }
  }
  setRenderQuality(nextQuality, { persist = true } = {}) {
    if (!['low', 'medium', 'high'].includes(nextQuality)) return;
    this.preferredQuality = nextQuality;
    if (this.renderer && this.renderProfile?.isMobile) {
      const cap = this.softwareRenderer ? 1 : Math.min(this.renderProfile?.pixelRatio ?? 2, this._mobilePixelRatioCap ?? 2);
      this.renderer.setPixelRatio(Math.min(globalThis.window?.devicePixelRatio || 1, cap));
      this.resize();
    }
    if (this._transitionPostQuality) this._transitionPostQuality(nextQuality);
    else this.postPipeline?.setQuality(nextQuality);
    if (persist) {
      try { globalThis.localStorage?.setItem('ashwood.graphics.quality', nextQuality); } catch {}
    }
  }
  _recordMobileFrameMs(frameMs) {
    if (this.softwareRenderer || !this.renderProfile?.isMobile || !this.renderer || !(frameMs > 0 && frameMs < 250)) return;
    const samples = (this._mobileFrameMsSamples ??= []);
    samples.push(frameMs);
    if (samples.length < 36) return;
    const sorted = [...samples].sort((a, b) => a - b);
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    samples.length = 0;
    if (p95 <= 42) return;
    const current = this._mobilePixelRatioCap ?? this.renderProfile?.pixelRatio ?? 2;
    const next = current > 1.55 ? 1.5 : current > 1.3 ? 1.25 : null;
    if (next == null) return;
    this._mobilePixelRatioCap = next;
    this.renderer.setPixelRatio(Math.min(globalThis.window?.devicePixelRatio || 1, next));
    this.resize();
  }
  _buildPostPipeline(quality) {
    const { LayeredPostPipeline, ...postModules } = this._postModules;
    this.postPipeline = new LayeredPostPipeline({ THREE, renderer: this.renderer, scene: this.scene,
      ghostScene: this.ghostScene, heroScene: this.heroScene, camera: this.camera, postModules, quality,
      bloom: { threshold: 1.75, strength: .28, radius: .26 }, autoDowngrade: true,
      onAutoDowngrade: nextQuality => this._transitionPostQuality(nextQuality) });
    const r = this.canvasRect;
    if (r) this.postPipeline.setSize(r.width, r.height);
  }
  async _initPostPipeline(){
    if(typeof window==='undefined'||!this.renderer)return;
    try{
      const [{LayeredPostPipeline},{EffectComposer},{RenderPass},{UnrealBloomPass},{OutputPass}]=await Promise.all([
        import('./vfx/vfx-post.mjs'),
        import('./vendor/three/addons/postprocessing/EffectComposer.js'),
        import('./vendor/three/addons/postprocessing/RenderPass.js'),
        import('./vendor/three/addons/postprocessing/UnrealBloomPass.js'),
        import('./vendor/three/addons/postprocessing/OutputPass.js')
      ]);
      if(this.disposed)return;
      this._postModules = { LayeredPostPipeline, EffectComposer, RenderPass, UnrealBloomPass, OutputPass };
      this._buildPostPipeline(this.getRenderQuality());
    }catch{this.postPipeline=null;}
    if(!this.disposed&&!this.softwareRenderer&&this.renderer&&this.camera){
      const mode=this.postPipeline&&this.postPipeline.quality!=='low'?'hdr':'direct';
      void this.warmupVfxShaders?.({mode});
    }
  }
  resize(){
    if(super.resize()===false)return false;
    const r=this.canvasRect;
    if(r)this.postPipeline?.setSize(r.width,r.height);
    return true;
  }
  /** 延迟建立图层资源，支持无画布、未运行构造函数的场景验证。 */
  initLayerResources(){
    this.scene??=new THREE.Scene();this.structureGroup??=new THREE.Group();
    if(!this.structureGroup.parent)this.scene.add(this.structureGroup);
    this.geo??={};this.geo.cube??=new THREE.BoxGeometry(1,1,1);this.geo.circle??=new THREE.RingGeometry(.37,.44,32);
    this.geo.crystal??=new THREE.OctahedronGeometry(.42);this.geo.decorColumn??=new THREE.CylinderGeometry(.5,.5,1,8);this.geo.decorRing??=new THREE.TorusGeometry(.5,.04,4,24);
    this.geo.mistPlane??=new THREE.PlaneGeometry(1,1);this.geo.unitRing??=new THREE.RingGeometry(.91,1,48);
    this.edgeGeo??=new THREE.EdgesGeometry(this.geo.cube);
    this.clip??=new THREE.Plane(new THREE.Vector3(0,-1,0),10.5);this.clipValue??=10.5;this.viewLevel??=0;this.heroVisualOffset??=new THREE.Vector3();
    this.wallLineMaterial??=new THREE.LineBasicMaterial({color:0x1b241f,transparent:true,opacity:.55,clippingPlanes:[this.clip]});
    this.skyColor??=new THREE.Color(0xcbd2c1);this.caveColor??=new THREE.Color(0x1d2725);
    this.materials??=new Map();this.chunks??=new Map();this.dynamic??=new Map();this.spellMeshes??=new Map();this.elevationRigs??=new Map();this.soundRipples??=new Map();
    this.surfaceMeshes??=[];this.wallMeshes??=[];this.decorGroups??=[];this.mistMeshes??=[];this.labels??=[];
  }
  /** 亮顶、厚墙基与柱肋独立于碰撞主墙；同步时复用全部几何。 */

  /** 剖切时封边始终贴住新顶面，墙基、柱肋和轮廓同步显隐。 */

  /** 叠加低透明雾片与柔和椭圆边界，共用剖切平面。 */

  /** 跨层目标用托盘、垂直光柱和玩家层落点共同标明真实高度。 */

  /** 目标同层、隐藏或移除时释放独占材质，缓存几何继续共用。 */

  /** 只克隆敌人材质；保留共享原件，恢复时不污染其他敌人与图腾。 */

  /** 删除模型时只释放虚化副本，不销毁模型系统的共享材质。 */

  /** 暗雾环以顶点透明度形成渐变，普通区域保持近乎通透。 */

  /** 仅同步后端回响，敌人显形或停止活动后自动移除提示。 */

  /** 建筑专用材质：带剖切平面，按颜色与双面属性缓存。 */


  terrain(chunk,seed,options=this.terrainOptions()){
    const mesh=super.terrain(chunk,seed,options),geometry=mesh.geometry;
    const structures=this.state?.space?.structures||[];
    const floors=structures.flatMap(s=>s.surfaces.filter(f=>f.z===0&&f.zEnd===undefined));
    const holes=[...structures.flatMap(s=>s.terrainHoles||[]),...floors.flatMap(f=>f.holes||[])];
    if(!floors.length&&!holes.length)return mesh;
    const offsetX=chunk.cx*32,offsetY=chunk.cy*32,eps=1e-4;
    const posAttr=geometry.attributes.position,colAttr=geometry.attributes.color;
    const pavAttr=geometry.attributes.paving,bwAttr=geometry.attributes.biomeWeight,bsAttr=geometry.attributes.biomeSurface;
    const normAttr=geometry.attributes.normal;
    const positions=Array.from(posAttr.array);
    const colors=colAttr?Array.from(colAttr.array):null;
    const paving=pavAttr?Array.from(pavAttr.array):null;
    const biomeWeight=bwAttr?Array.from(bwAttr.array):null;
    const biomeSurface=bsAttr?Array.from(bsAttr.array):null;
    const normals=normAttr?Array.from(normAttr.array):null;
    const index=geometry.index.array,keep=[];
    let vertexCount=posAttr.count;
    const points=Array.from({length:vertexCount},(_,i)=>({
      x:posAttr.getX(i)+offsetX,y:posAttr.getZ(i)+offsetY
    }));
    const mkVert=i=>({
      idx:i,x:points[i].x,y:points[i].y,
      px:positions[i*3],py:positions[i*3+1],pz:positions[i*3+2],
      c:colors?[colors[i*3],colors[i*3+1],colors[i*3+2]]:null,
      p:paving?paving[i]:0,
      w:biomeWeight?[biomeWeight[i*4],biomeWeight[i*4+1],biomeWeight[i*4+2],biomeWeight[i*4+3]]:null,
      s:biomeSurface?biomeSurface[i]:0,
      n:normals?[normals[i*3],normals[i*3+1],normals[i*3+2]]:null,
    });
    const lerpVert=(a,b,t)=>{
      const l=(u,v)=>u+(v-u)*t;
      return {
        idx:-1,x:l(a.x,b.x),y:l(a.y,b.y),
        px:l(a.px,b.px),py:l(a.py,b.py),pz:l(a.pz,b.pz),
        c:a.c?[l(a.c[0],b.c[0]),l(a.c[1],b.c[1]),l(a.c[2],b.c[2])]:null,
        p:l(a.p,b.p),
        w:a.w?[l(a.w[0],b.w[0]),l(a.w[1],b.w[1]),l(a.w[2],b.w[2]),l(a.w[3],b.w[3])]:null,
        s:l(a.s,b.s),
        n:a.n?[l(a.n[0],b.n[0]),l(a.n[1],b.n[1]),l(a.n[2],b.n[2])]:null,
      };
    };
    const commitVert=v=>{
      if(v.idx>=0)return v.idx;
      const idx=vertexCount++;
      positions.push(v.px,v.py,v.pz);
      if(colors)colors.push(...v.c);
      if(paving)paving.push(v.p);
      if(biomeWeight)biomeWeight.push(...v.w);
      if(biomeSurface)biomeSurface.push(v.s);
      if(normals){
        const len=Math.hypot(v.n[0],v.n[1],v.n[2])||1;
        normals.push(v.n[0]/len,v.n[1]/len,v.n[2]/len);
      }
      v.idx=idx;return idx;
    };
    const clipHalfPlane=(poly,keepFn,interT)=>{
      if(poly.length<3)return [];
      const out=[];
      for(let k=0;k<poly.length;k++){
        const a=poly[k],b=poly[(k+1)%poly.length];
        const ka=keepFn(a),kb=keepFn(b);
        if(ka)out.push(a);
        if(ka!==kb)out.push(lerpVert(a,b,interT(a,b)));
      }
      return out.length>=3?out:[];
    };
    const subtractHole=(poly,h)=>{
      let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;
      for(const v of poly){if(v.x<minX)minX=v.x;if(v.x>maxX)maxX=v.x;if(v.y<minY)minY=v.y;if(v.y>maxY)maxY=v.y;}
      if(minX>=h[2]-eps||maxX<=h[0]+eps||minY>=h[3]-eps||maxY<=h[1]+eps)return [poly];
      const pieces=[];
      let rem=poly;
      const split=(insideFn,outsideFn,tFn)=>{
        const out=clipHalfPlane(rem,outsideFn,tFn);
        if(out.length>=3)pieces.push(out);
        rem=clipHalfPlane(rem,insideFn,tFn);
      };
      split(v=>v.x>=h[0],v=>v.x<=h[0],(a,b)=>(h[0]-a.x)/(b.x-a.x));
      if(rem.length<3)return pieces;
      split(v=>v.x<=h[2],v=>v.x>=h[2],(a,b)=>(h[2]-a.x)/(b.x-a.x));
      if(rem.length<3)return pieces;
      split(v=>v.y>=h[1],v=>v.y<=h[1],(a,b)=>(h[1]-a.y)/(b.y-a.y));
      if(rem.length<3)return pieces;
      split(v=>v.y<=h[3],v=>v.y>=h[3],(a,b)=>(h[3]-a.y)/(b.y-a.y));
      return pieces;
    };
    const triArea=p=>{
      if(p.length<3)return 0;
      let area=0;
      for(let k=1;k<p.length-1;k++){
        area+=(p[k].x-p[0].x)*(p[k+1].y-p[0].y)-(p[k+1].x-p[0].x)*(p[k].y-p[0].y);
      }
      return Math.abs(area);
    };
    let appended=false;
    for(let i=0;i<index.length;i+=3){
      const i0=index[i],i1=index[i+1],i2=index[i+2];
      const v0=points[i0],v1=points[i1],v2=points[i2];
      const minX=Math.min(v0.x,v1.x,v2.x),maxX=Math.max(v0.x,v1.x,v2.x);
      const minY=Math.min(v0.y,v1.y,v2.y),maxY=Math.max(v0.y,v1.y,v2.y);
      const center={x:(v0.x+v1.x+v2.x)/3,y:(v0.y+v1.y+v2.y)/3};
      // 楼板完整覆盖三角形时挖空，保住外墙边缘的草地。
      if(floors.some(f=>inside(center,f.rect)&&inside(v0,f.rect)&&inside(v1,f.rect)&&inside(v2,f.rect)))continue;
      const hitHoles=holes.filter(h=>minX<h[2]-eps&&maxX>h[0]+eps&&minY<h[3]-eps&&maxY>h[1]+eps);
      if(!hitHoles.length){keep.push(i0,i1,i2);continue;}
      // 洞口边界改用 2D 多边形差集裁剪，避免奇数边界被 2m 格子多挖出 1m 白缝。
      if(hitHoles.some(h=>minX>=h[0]-eps&&maxX<=h[2]+eps&&minY>=h[1]-eps&&maxY<=h[3]+eps))continue;
      let polys=[[mkVert(i0),mkVert(i1),mkVert(i2)]];
      for(const h of hitHoles){
        polys=polys.flatMap(poly=>subtractHole(poly,h));
        if(!polys.length)break;
      }
      for(const poly of polys){
        if(triArea(poly)<1e-6)continue;
        for(let k=1;k<poly.length-1;k++){
          const a=poly[0],b=poly[k],c=poly[k+1];
          const area=(b.x-a.x)*(c.y-a.y)-(c.x-a.x)*(b.y-a.y);
          if(Math.abs(area)<1e-6)continue;
          const ia=commitVert(a),ib=commitVert(b),ic=commitVert(c);
          if(ia!==i0||ib!==i1||ic!==i2)appended=true;
          keep.push(ia,ib,ic);
        }
      }
    }
    if(appended){
      geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
      if(colors)geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
      if(paving)geometry.setAttribute('paving',new THREE.Float32BufferAttribute(paving,1));
      if(biomeWeight)geometry.setAttribute('biomeWeight',new THREE.Float32BufferAttribute(biomeWeight,4));
      if(biomeSurface)geometry.setAttribute('biomeSurface',new THREE.Float32BufferAttribute(biomeSurface,1));
      if(normals)geometry.setAttribute('normal',new THREE.Float32BufferAttribute(normals,3));
    }
    geometry.setIndex(keep);return mesh;
  }
  /** 互动物件由动态实体层统一渲染，避免区块内的旧模型与实时状态重叠。 */
  buildChunk(chunk,world){return super.buildChunk({...chunk,entities:chunk.entities.filter(e=>['tree','rock'].includes(e.kind))},world);}
  /** 根据关卡主题着色楼板，保留楼梯与屋顶识别色。 */


  /** 重建建筑时统一切换天光、地下雾与墙体材质。 */

  /** 装饰材质共用建筑剖切平面，完整保留服务端的可走几何。 */

  enemyModel(e){return buildEnemyModel(e,this.themeKey,this.state?.time??0);}
  /** 剑气以局部 +Z 为弧顶；先绕 Z 转 -90°，再绕 X 放平，原 +X 恰好映射到 +Z。 */

/** 同步实体与七系法术，刀光采用真实朝向扇环，共鸣采用扩散脉冲。 */
  update(state){
    this.initLayerResources();
    // 区域行动与深渊换层共用世界 ID，必须在新房间/新楼层的首帧比对弹体之前清场。
    const prevScope=this.vfxScopeKey,prevWorld=this.state?.world,nextWorld=state.world;
    const scope=this.combatScope(state);
    if(prevScope!==scope||!prevWorld||!nextWorld||nextWorld.paused||nextWorld.tacticalPaused||!this.renderer){
      this.heroVisualOffset.set(0,0,0);
      this.correctionPending=false;
    }else{
      // 一次渲染前抵达的所有权威帧共享同一个视觉锚点；残差始终从该点重新计算。
      const anchor=this.correctionAnchor??=new THREE.Vector3();
      if(!this.correctionPending)anchor.set(prevWorld.x,prevWorld.z??0,prevWorld.y).add(this.heroVisualOffset);
      this.correctionPending=true;
      this.heroVisualOffset.set(anchor.x-nextWorld.x,anchor.y-(nextWorld.z??0),anchor.z-nextWorld.y);
      if(this.heroVisualOffset.lengthSq()>3.5**2){this.heroVisualOffset.set(0,0,0);this.correctionPending=false;}
    }
    if(this.vfxScopeKey!=null&&this.vfxScopeKey!==scope)this.clearSpellEffectsState?.();
    if(this.vfxScopeKey!==scope){
      if(this.heroSlashAnim?.progress===1)this.animateHeroSlash(this.hero?.userData.bodyRoot);
      this.heroSlashAnim=null;this.animPausedAt=null;this.animPauseDuration=0;this._hitStopTimeOffset=0;}
    const realSeconds=performance.now()/1000;
    if(state.world?.tacticalPaused)this.animPausedAt??=realSeconds;
    else if(this.animPausedAt!=null){this.animPauseDuration+=realSeconds-this.animPausedAt;this.animPausedAt=null;}
    this.vfxScopeKey=scope;this.state=state;this.pickRevision=(this.pickRevision||0)+1;
    const worldScopeKey=JSON.stringify([state.world?.id,state.world?.version,state.world?.kind,state.mission?.runId,state.mission?.roomIndex,state.mission?.floor,state.space?.arenaBounds]);
    const key=JSON.stringify([state.world?.id,state.world?.version,state.world?.kind,state.mission?.runId,state.mission?.roomIndex,state.mission?.floor,state.space?.arenaBounds,state.space?.structures.map(s=>[s.id,s.theme])]);
    if(key!==this.structureKey){
      const nextStructures=state.space?.structures||[];
      const sameWorldScope=this.worldScopeKey===worldScopeKey&&this._builtStructures!=null;
      if(!sameWorldScope){
        for(const k of this.chunks.keys())this.removeChunk(k);
        for(const entry of this.dynamic.values())this.removeDynamic(entry);
        for(const id of this.elevationRigs.keys())this.removeElevation(id);
        this.dynamic.clear();
        this.postPipeline?.resetPerfWindow?.(10);
      }else{
        // 同世界内流式增减远端遗迹时，仅清理实际与变动建筑相交的边缘区块，避免全图重刷引发树种闪烁。
        const sig=s=>`${s.id}|${s.theme??''}|${s.bounds?.join(',')??''}`;
        const prevMap=new Map(this._builtStructures.map(s=>[sig(s),s.bounds]));
        const nextMap=new Map(nextStructures.map(s=>[sig(s),s.bounds]));
        const dirty=[];
        for(const [id,bounds] of prevMap)if(!nextMap.has(id)&&bounds)dirty.push(bounds);
        for(const [id,bounds] of nextMap)if(!prevMap.has(id)&&bounds)dirty.push(bounds);
        if(dirty.length){
          const margin=4;
          for(const chunkKey of [...this.chunks.keys()]){
            const [cx,cy]=chunkKey.split(',').map(Number);
            if(!Number.isFinite(cx)||!Number.isFinite(cy))continue;
            const x0=cx*32,y0=cy*32,x1=x0+32,y1=y0+32;
            if(dirty.some(b=>x0<b[2]+margin&&x1>b[0]-margin&&y0<b[3]+margin&&y1>b[1]-margin))this.removeChunk(chunkKey);
          }
          this.syncedChunks=null;
        }
      }
      this.worldScopeKey=worldScopeKey;
      this.structureKey=key;
      this._builtStructures=nextStructures.map(s=>({id:s.id,theme:s.theme,bounds:s.bounds?s.bounds.slice():null}));
      this.buildStructure(state.space);
      if(!state.chunks&&this.lastChunks)state.chunks=this.lastChunks;
    }
    if(state.chunks)this.lastChunks=state.chunks;
    if(this.camp&&this.hero&&this.aim&&this.follow)super.update(state);
    const weapon=state.world?.weapon??state.combat?.player?.weapon??'balanced';
    if(this.hero&&this.hero.userData.weapon!==weapon){
      this.hero.userData.setWeapon?.(weapon);
      this.hero.userData.weapon=weapon;
      this.syncWeaponModel?.(this.hero,weapon);
    }
    const enchantElement=state.world?.enchant?.element??state.combat?.player?.enchant?.element;
    if(this.hero&&this.hero.userData.enchantElement!==enchantElement){
      this.hero.userData.setWeaponEnchant?.(enchantElement);
      this.hero.userData.enchantElement=enchantElement;
    }
    this.structureGroup.visible=Boolean(state.world);if(this.beam)this.beam.visible=false;
    if(state.world&&typeof window!=='undefined'&&!this.softwareRenderer&&this.renderer&&this.camera&&!this.disposed){
      const mode=this.postPipeline&&this.postPipeline.quality!=='low'?'hdr':'direct';
      if(!this._vfxWarmedModes?.has(mode)){
        void this.warmupVfxShaders?.({mode});
      }
    }
    this.info=state.world?floorInfo(state.space,state.world):null;
    const time=state.time??0,desired=new Set();
    // 合并补帧只收集远端坐标，模型、视野和持久特效在本次 update 中只遍历一次。
    const clock=this.remoteClock;
    const align = prevScope!==scope || !prevWorld || !nextWorld || nextWorld.paused || nextWorld.tacticalPaused || !this.renderer || time<clock?.latest;
    const history = align ? [] : state._motionHistory || [];
    if (align || !clock) this.remoteClock={play:time,latest:time,delay:.06,coast:0,pending:0,quiet:0};
    else if (time>clock.latest) {clock.latest=time;clock.pending+=history.length+1;clock.coast=0;}
    const tracks = new Map();
    for (const frame of history) {
      for (const list of [frame.entities,frame.combat?.companions]) for (const actor of list || []) {
        const existing=this.dynamic.get(actor.id);
        if ((existing && !existing.motionSamples) || actor.kind==='tree' || actor.kind==='rock') continue;
        if (!tracks.has(actor.id)) tracks.set(actor.id,[]);
        tracks.get(actor.id).push({actor,time:frame.time});
      }
    }

    const obstacles=[...(state.combat?.props??[]),...(state.entities??[]).filter(e=>e.kind==='tree'||e.kind==='rock')];
    this.remoteObstacles=obstacles;
    for(const e of [...(state.entities||[]),...(state.combat?.companions||[])]){
      if(['tree','rock'].includes(e.kind)||(e.hp<=0&&this.isEnemyKind(e.kind)))continue;
      desired.add(e.id);
      const signature=[e.kind,e.poiKind,e.portalOption?.rewardType,Boolean(e.challengeChest),e.hp<=0,e.active,e.stasis,e.element,
        e.elite,(e.baseMaxHp??e.maxHp)>=100,e.archetype,e.variant,e.phase,e.phaseTwoTriggered,e.spellAffixes?.join(','),e.ward,
        (e.adaptations||[]).join(','),Boolean(e.boss),Boolean(e.wardShield>0),e.archetype==='shieldbearer'&&Boolean(e.shieldBrokenUntil>time),e.archetype==='spore-bomber'&&Boolean(e.fuseUntil>time),
        Boolean(e.unlocked),Boolean(e.shattered),Boolean(e.broken),Boolean(e.highlightHint),Boolean(e.burned),
        Boolean(e.cracked),['bounce-cap','dew-orb'].includes(e.kind)&&e.cooldownUntil>time,e.kind==='shadow-core'&&e.shadowUntil>time,this.themeKey].join(':');
      let entry=this.dynamic.get(e.id);
      if(!entry||entry.signature!==signature){
        if(entry?.ward&&!e.ward&&entry.g.visible){
          const element=entry.ward==='overcharge'?'glimmer':entry.ward==='fall-or-resonance'?'wind':'ice';
          this.__vfxEngine?.particles.emitBurst({x:e.x,y:e.y,z:(e.z??0)+1,element,count:18,speed:3.5,upward:2.6,life:.45,stretch:1.3});
        }
        const oldMesh=entry?.g;
        if(entry)this.removeDynamic(entry);
        const g=e.kind==='companion'?companionModel(e):['ranger','rusher','elite','defector'].includes(e.kind)?this.enemyModel(e):this.buildEntity(e,0);
        if(e.kind==='decoy'&&g.isMesh)g.material=this.mat(ELEMENT_COLORS[e.element]||ELEMENT_COLORS.plant);
        // 替换模型只交接显示资源，位置、速度采样和转向仍属于同一实体。
        if(oldMesh){g.position.copy(oldMesh.position);g.rotation.copy(oldMesh.rotation);}
        entry??={};
        Object.assign(entry,{g,signature,ward:e.ward,telegraphVisual:null,ghostOpacity:null});
        this.dynamic.set(e.id,entry);this.scene.add(g);
        if(g.userData.isEnemy||g.userData.isCompanion)this.contacts?.attach(g);
      }
      if(entry.g.userData.isEnemy||entry.g.userData.isCompanion){
        for (const sample of tracks.get(e.id) || []) this.syncActorMotion(entry,sample.actor,sample.time,false);
        this.syncActorMotion(entry,e,time,align);
      }else{
        entry.g.position.set(e.x,e.z??0,e.y);
        if(Number.isFinite(e.yaw))entry.g.rotation.y=e.yaw;
        else if(!['wind-turbine','refract-prism'].includes(e.kind))entry.g.rotation.y=0;
      }
      entry.e=e;entry.g.userData.entity=e;if(entry.g.userData.hp){entry.g.userData.hp.scale.x=Math.max(.01,(e.hp||0)/Math.max(1,e.maxHp||1));entry.g.userData.hp.visible=false;}
      if(entry.g.userData.isEnemy)toggleStaggerHalo(entry.g,Boolean(e.staggerUntil>time),this);
      if(entry.g.userData.isEnemy||entry.g.userData.releaseOrgans)this.syncOrganAttachments(entry.g,e.hp>0?e.abyssOrgans:null);
      if(entry.g.userData.dewClipPlane)entry.g.userData.dewClipPlane.constant=-(e.z??0)-.004;
      if(entry.g.userData.isEnemy&&!entry.telegraphVisual)this.createTelegraph(entry);
      // 图腾水平尺寸与物理碰撞半径同步，竖直高度保持不变。
      if(e.kind==='decoy'){const scale=(e.radius||.3)/.3;entry.g.scale.set(scale,1,scale);}
      const p=state.world,remains=['frost-jar','shadow-core','leaf-wall'].includes(e.kind);
      entry.g.visible=Boolean(p&&(e.kind==='companion'||e.hp!==0||remains)&&(Math.abs((e.z??0)-p.z)<1.5||visible(state.space,p,e)));if(p&&e.kind==='crate'&&e.hp===0)entry.g.visible=Math.abs(e.z-p.z)<1.5;
      this.syncElevation(entry,p);this.syncEnemyGhost(entry,p);
      this.syncTelegraph(entry);
    }
    for(const [id,entry]of this.dynamic)if(!desired.has(id)){this.removeDynamic(entry);this.removeElevation(id);this.dynamic.delete(id);}
    if(state.world)this.updateSpellEffects(state);
    if(!this.renderer)this.updateVision();
    this.updateMistEchoes();
    this.cachedGroundAt=0;
  }
  /** 其他楼层中当前可见、可交互的目标，供 HUD 挂 ↑/↓ 标记。 */

  /** 屏幕坐标拾取可见目标或可走表面，带同帧轻量缓存以减少重复射线计算。 */

  /** 根据楼层状态更新剖切高度、压暗层、地下模式、楼板与墙体显示。 */

  // MovementPrediction.reconcile binds its position to this same world object.
  get worldPosition(){return this.state?.world;}

  combatAnimationTime(now=performance.now()/1000){
    // 出招和渲染共用含微顿偏移的时钟，连续挥剑时各自从本次起手开始计时。
    return (this.animPausedAt??now)-(this.animPauseDuration||0)-(this._hitStopTimeOffset||0);
  }

  animateHeroSlash(body){
    if(!body)return;
    const anim=this.heroSlashAnim;
    if(!anim)return;
    const t=anim.progress,{weapon,combo,finisherKind}=anim.spec;
    const beat=Math.sin(Math.PI*t),side=combo===2?-1:1;
    body.position.x=body.position.y=body.position.z=0;
    body.rotation.x=body.rotation.y=body.rotation.z=0;
    if(t>=1){this.heroSlashAnim=null;return;}
    if(weapon==='rapier'){
      const star=finisherKind==='star-pierce';
      const pulse=Math.sin(Math.PI*t*(star?3:1))**2;
      body.position.z=.52*pulse;
      body.position.x=star?.13*pulse*Math.sin((t-.5)*Math.PI):0;
      body.rotation.x=.16*pulse;
    }else if(finisherKind==='earth-shatter'){
      const rise=Math.min(1,t/.74);
      const landing=t>.74?Math.sin(Math.PI*(t-.74)/.26):0;
      body.position.y=1.15*4*rise*(1-rise)-.12*landing;
      body.rotation.x=-.23*Math.sin(Math.PI*rise)+.34*landing;
    }else if(finisherKind==='moon-cleave'){
      body.rotation.y=2*Math.PI*t*t*(3-2*t);
    }else{
      const heavy=weapon==='greatsword';
      body.rotation.y=-side*(heavy?1.42:1.06)*Math.sin(2*Math.PI*t);
      body.rotation.z=side*(heavy?.30:.13)*beat;
      body.position.y=heavy?-.12*beat:0;
      body.rotation.x=(heavy?.22:.09)*beat*side;
    }
  }

  animateStride(body,moving,seconds,dt,phase=0,readiness=0){
    if(!body)return;
    const weight=1-Math.exp(-dt*16),beat=seconds*10+phase;
    const bob=moving ? .075*Math.abs(Math.sin(beat)) : 0;
    const tilt=moving ? .048*Math.cos(beat) : 0;
    body.position.y+=(bob-body.position.y)*weight;
    body.rotation.z+=(tilt-body.rotation.z)*weight;
    this.animateWoodlandEquipment?.(body,moving,seconds,dt,phase,readiness);
  }
  animateEntity({g,e,moving},seconds,dt){
    const data=g.userData,body=data.bodyRoot,simTime=this.state.time??0;
    if(e.kind==='dew-orb'&&!data.dewBaseTrimmed&&body?.userData.modelSlot==='prop-dew-bud')trimDewBase(g);
    if(data.dewGroundHalo){
      const cooling=e.cooldownUntil>simTime,pulse=Math.sin(seconds*2.5);
      data.dewGroundHalo.scale.setScalar(cooling?.73:1+.045*pulse);
      data.dewGroundHalo.material.opacity=cooling?.08:.28+.045*pulse;
    }
    if(data.sigils)data.sigils.rotation.y=seconds*.95;
    if(data.rankRings)data.rankRings.forEach((ring,i)=>{ring.rotation.y=seconds*(i?-.62:.48);});
    if(data.wardShell)data.wardShell.rotation.y=seconds*.55;
    if(data.isEnemy||data.isCompanion){
      let intent=0;
      if(e.stasis)intent=.45;
      else if((e.windup??0)>simTime)intent=.96;
      else if((e.rush??0)>simTime)intent=.72;
      this.animateStride(body,moving&&!e.stasis,seconds,dt,g.id*.7,intent);
      const organRoot=data._organState?.organRoot;
      if(organRoot&&body)organRoot.position.y=body.position.y;
      if(!data.isEnemy)return;
      const winding=(e.windup??0)>simTime,phase=seconds*2.4+e.x*.7+e.y*.3;
      if(data.body){
        const rushing=e.rush>simTime,active=moving||rushing||winding||Math.hypot(e.vx||0,e.vy||0)>.1;
        data.body.scale.y=1+Math.sin(phase)*.025;
        data.leftArm.rotation.x=active?Math.sin(seconds*(rushing?15:6)+e.x)*.22:Math.sin(phase)*.035;
        data.rightArm.rotation.x=-data.leftArm.rotation.x;data.core.rotation.y=seconds*.6;
      }
      if(data.sacs)data.sacs.scale.setScalar(e.fuseUntil>simTime?1.16+.22*Math.sin(seconds*26):1);
      if(data.brokenShield)data.brokenShield.visible=Math.sin(seconds*15)>-.42;
      if(data.wheels)data.wheels.forEach((wheel,i)=>{wheel.rotation.y=(i?1:-1)*seconds*.85;});
      data.windupRing.visible=winding;
      if(winding)data.windupRing.scale.setScalar(1.1*(1+Math.sin(seconds*10)*.16));

    }else if(data.steleRing){
      const wave=.5+.5*Math.sin(seconds*4);
      data.steleRing.scale.setScalar(.88*(1+.22*wave));
      data.steleOuterRing.scale.setScalar(1.13*(1+.22*(1-wave)));
    }else if(data.slipstreamWings){
      data.slipstreamWings.rotation.y=seconds*.9;
      data.slipstreamWings.position.y=.46+.12*Math.sin(seconds*2.4);
      data.slipstreamRing.rotation.z=-seconds*.48;
    }else if(data.dewCore){
      const cooling=e.cooldownUntil>simTime;
      data.dewCore.rotation.y=seconds*(cooling?.35:1.25);
      data.dewCore.position.y=.82+Math.sin(seconds*2.5)*(cooling?.035:.12);
    }else if(data.amethystRing){
      data.amethystRing.scale.setScalar(1.04+.2*(1+Math.sin(seconds*4)));
    }else if(data.vortex){
      data.vortex.rotation.z+=dt*(e.active?1.45:.18);
    }else if(e.kind==='wind-turbine'){
      const rotor=body?.userData.modelSlot?body:data.blades;
      if(rotor)rotor.rotation.y+=dt*(e.active?7.5:.8);
      if(data.windRing)data.windRing.position.y=e.active ? .12+.6*(.5+.5*Math.sin(seconds*4)) : .04;
    }else if(e.kind==='refract-prism'){
      const prism=body?.userData.modelSlot?body:data.core;
      const elapsed=simTime-e.lastRefractAt;
      const flash=Number.isFinite(e.lastRefractAt)&&elapsed>=0?Math.max(0,1-elapsed/.45):0;
      if(prism){
        prism.rotation.y+=dt*(1.1+flash*9);
        prism.position.y=(prism===body ? .09 : 1.1)+.07*Math.sin(seconds*2.2);
      }
      data.prismRing?.scale.setScalar(.8+flash*.85);
      if(data.refractFlash){data.refractFlash.visible=flash>0;data.refractFlash.scale.setScalar(1.8-flash);}
    }else if(e.kind==='beacon'&&data.core){
      data.core.rotation.y+=dt*(e.active ? .95 : .35);data.core.position.y=1.4+Math.sin(seconds*1.8)*.06;
      if(data.orbit)data.orbit.rotation.z=seconds*.65;
    }else if(data.featherRings){
      data.featherRings[0].rotation.y=seconds*.95;data.featherRings[1].rotation.y=-seconds*.72;
      const phase=(seconds*.6)%1;data.risingRing.position.y=.18+1.6*phase;
      data.risingRing.scale.setScalar(.92+.48*phase);
    }else if(data.pulseRing){
      const wave=.5+.5*Math.sin(seconds*(e.kind==='brood-sac'?2.5:3.2));
      data.pulseRing.scale.setScalar(1.06+.52*wave);data.pulseRing.position.y=.12+.28*wave;
    }
  }

  render(now,pointer){
    if(this.contextLost)return;
    this.flushPendingChunks?.(4.5,2);
    this._modelBudget?.flushModelBudgetFrame?.({ renderer: this.renderer, maxTasks: 2, maxTextures: 2, budgetMs: 4.5 });
    if(this.activeView&&this.activeView!=='world'){
      this.subViews?.get(this.activeView)?.(now,pointer,this.renderer);
      return;
    }
    // 无头实例仍可更新视野，实际绘制需要基础场景的相机与渲染器。
    if(!this.renderer||!this.camera){this.initLayerResources();this.applyFloorView(.1);this.updateVision(.1);return;}
    const frameMs=this.last==null?null:Math.max(0,now-this.last);
    const dt=Math.min(.1,frameMs/1000);
    if(frameMs!=null){
      this.frameTimes.push(frameMs);
      if(this.frameTimes.length>300)this.frameTimes.shift();
    }
    this.last=now;
    if(!this.state)return;
    const p=this.worldPosition;
    const vfxEntities=this.__vfxEngine?.entities;
    if (this.motionPreference && this.motionPreference.matches !== this._lastReducedMotion && vfxEntities) {
      this._lastReducedMotion = this.motionPreference.matches;
      vfxEntities.setReducedMotion(this._lastReducedMotion);
    }
    const visualDt=vfxEntities?.advanceVisualTime && !p?.tacticalPaused ? vfxEntities.advanceVisualTime(dt) : dt;
    if(dt>visualDt)this._hitStopTimeOffset=(this._hitStopTimeOffset||0)+(dt-visualDt);
    const seconds=this.combatAnimationTime(now*.001),motionDt=p?.tacticalPaused?0:visualDt;
    this.animateSpellEffects(seconds,motionDt);
    this.hero?.userData?.updateWeaponTrail?.({
      active: Boolean(this.heroSlashAnim && this.heroSlashAnim.progress < 1),
      progress: this.heroSlashAnim?.progress ?? 0,
    });
    if(p){
      this.correctionPending=false;
      this.heroVisualOffset??=new THREE.Vector3();
      if(motionDt>0&&(this.heroVisualOffset.x||this.heroVisualOffset.y||this.heroVisualOffset.z)){
        const distance=this.heroVisualOffset.length();
        const correction=Math.min(distance * -Math.expm1(-motionDt*18), 6*motionDt);
        this.heroVisualOffset.multiplyScalar(1-correction/distance);
        if(this.heroVisualOffset.lengthSq()<4e-6)this.heroVisualOffset.set(0,0,0);
      }
      const hx=p.x+this.heroVisualOffset.x,hy=(p.z??0)+this.heroVisualOffset.y,hz=p.y+this.heroVisualOffset.z;
      const jump=Math.hypot(hx-this.follow.x,hz-this.follow.z)>8||Math.abs(hy-this.follow.y)>3;
      const moving=!jump&&(Math.hypot(hx-this.follow.x,hz-this.follow.z)>.0008||p.dashUntil>(this.state.time??0));
      const attack=this.heroSlashAnim;
      const brace=attack?Math.sin(Math.PI*attack.progress)*.78:0;
      const body=this.hero.userData.bodyRoot;
      this.animateStride(body,moving,seconds,motionDt,0,brace);
      this.hero.position.set(hx,hy,hz);this.follow.copy(this.hero.position);
      this.animateHeroSlash(body);
      const sword=this.hero.getObjectByName('heroSword');
      if(sword&&body){
        syncSwordSocket(sword,body,this.hero.userData.swordSocket);
        const glow=sword.getObjectByName('swordEnchantGlow');
        if(glow?.visible)glow.material.opacity=.35+.12*Math.sin(seconds*7);
      }
      if(jump&&this.info){this.viewLevel=this.info.level;this.clipValue=(this.info.covered||this.info.nearStructure||this.info.level!==0)?this.viewLevel+CLIP_ABOVE:(this.fullClipHeight||10.5);}
    }
    // 使用绝对时间驱动呼吸与预警，复用已有网格，不在动画中分配资源。
    this.animateDust(seconds);
    this.updateVision(dt);
    for(const m of this.soundRipples?.values()||[]){const phase=(seconds*(m.userData.echo.active?1.8:1)+m.position.x*.13)%1;m.scale.setScalar(.55+phase*1.85);m.material.opacity=Math.max(.28,(1-phase)*(m.userData.echo.active?.85:.5));}
    const remoteDt=p&&!p.paused&&!p.tacticalPaused?motionDt:0;
    if (remoteDt && this.remoteClock) advanceRemoteClock(this.remoteClock,remoteDt);
    for(const entry of this.dynamic.values()){
      if (remoteDt && entry.motionSamples) this.animateActorMotion(entry,this.remoteClock,remoteDt,this.state.space,this.remoteObstacles);
      this.syncTelegraph(entry);
      if(entry.g.visible)this.animateEntity(entry,seconds,motionDt);
    }
    this.camera.position.set(this.follow.x,this.follow.y+29,this.follow.z+24);this.camera.lookAt(this.follow.x,this.follow.y,this.follow.z);
    const shake=this.__vfxEngine?.entities?.cameraShakeOffset;
    if(shake?.lengthSq()>0)this.camera.position.add(shake);
    if(p){
      this.applyFloorView(dt);
      if(!this.softwareRenderer)this.syncOutpostArt?.();
      const target=pointer?this.ground(pointer.x,pointer.y):null;
      this.aim.visible=Boolean(target);this.aimLine.visible=false;this.blockMark.visible=false;
      if(target){
        const crossLayer=floorOf(target.z??0)!==floorOf(p.z);
        this.aim.material.color.setHex(crossLayer||target.id?0xfffa00:0xffffff);
        this.aim.scale.setScalar(crossLayer?1.25:1);
        this.aim.position.set(target.x,(target.z??0)+.08,target.y);
        this.hero.rotation.y=Math.atan2(target.x-p.x,target.y-p.y);
        if(crossLayer||target.id){
          const pos=this.aimLineGeo.attributes.position;
          pos.setXYZ(0,p.x,(p.z??0)+.9,p.y);
          pos.setXYZ(1,target.x,(target.z??0)+(target.id?.65:.12),target.y);
          pos.needsUpdate=true;
          this.aimLine.material.color.setHex(crossLayer?0xfffa00:0xffffff);
          this.aimLine.visible=true;
        }
      }else if(this.blockedAim){
        this.blockMark.position.set(this.blockedAim.x,this.blockedAim.z+.08,this.blockedAim.y);
        this.blockMark.visible=true;
      }
      if(this.heroSlashAnim)this.hero.rotation.y=Math.PI/2-this.heroSlashAnim.angle;
      this.aimed=target;
    }else{this.clip.constant=10.5;this.dimPlane.visible=false;this.aimLine.visible=false;this.blockMark.visible=false;this.scene.background.copy(this.skyColor);this.scene.fog.color.copy(this.skyColor);for(const c of this.chunks.values())c.group.visible=true;}
    if(!this.softwareRenderer){
      this.understory?.animate(seconds);
      if(!this.info?.underground)this.applySkyPhase?.(this.state.time??seconds,dt);
    }
    this.ghost.visible=this.hero.visible&&Boolean(p);this.ghost.position.copy(this.hero.position);this.ghost.rotation.copy(this.hero.rotation);this.ghost.scale.copy(this.hero.scale);
    if(this.ghostSword&&this.bodySword)this.ghostSword.visible=this.bodySword.visible;
    const silhouette=this.ghost.children[0],body=this.hero.userData.bodyRoot;
    if(silhouette&&body){silhouette.position.copy(body.position);silhouette.rotation.copy(body.rotation);}
    this.heroScene.fog=null;
    this.__vfxEngine?.syncAttachments?.();
    this.postPipeline?.updateImpact?.(dt);
    if(frameMs!=null)this._recordMobileFrameMs?.(frameMs);
    if(this.postPipeline){
      if(frameMs!=null)this.postPipeline.recordFrameMs(frameMs);
      const targetMode=this.postPipeline.quality!=='low'?'hdr':'direct';
      if(this._vfxRenderMode!==targetMode&&!this.softwareRenderer&&this.camera&&!this.disposed){
        this._vfxRenderMode=targetMode;
        void this.warmupVfxShaders?.({mode:targetMode});
      }
      this.postPipeline.render();
    }
    else{
      this.renderer.clear();this.renderer.render(this.scene,this.camera);
      this.renderer.render(this.ghostScene,this.camera);this.renderer.render(this.heroScene,this.camera);
    }
  }
  dispose(){
    if(this.disposed)return;this.disposed=true;
    if (this._modelBudget) {
      this._modelBudget.setModelBudgetFrameDriver(this._budgetDriverToken, false);
      // 多场景共用队列，最后一个场景退出时才清理全局状态。
      if (!this._modelBudget.getModelBudgetDiagnostics().activeDrivers) this._modelBudget.clearModelBudgetQueue();
      this._modelBudget = null;
    }
    this.contacts?.dispose?.();
    if(this.structureGroup)this.clearStructure(true);
    this.__vfxEngine?.dispose();
    for(const entry of this.dynamic?.values()??[])this.removeDynamic(entry);
    this.dynamic?.clear();
    for(const id of this.elevationRigs?.keys()??[])this.removeElevation(id);
    for(const ripple of this.soundRipples?.values()??[])ripple.material.dispose();
    this.soundRipples?.clear();
    this.takeStartupNotices?.();
    this.clearHeroGhost();
    this.postPipeline?.dispose();
    for(const mesh of [this.aimLine,this.dimPlane,this.footRing,this.dust,this.visionShroud]){
      if(mesh){mesh.geometry.dispose();mesh.material.dispose();}
    }
    this.blockMark?.material.dispose();
    this.ghostMaterial?.dispose();
    this.edgeGeo?.dispose();
    this.wallLineMaterial?.dispose();
    this.edgeWarningMaterial?.dispose();
    this.stairMaterial?.dispose();
    for(const material of this.structureMaterials?.values()??[])material.dispose();
    this.structureMaterials?.clear();
    super.dispose();
  }
  diagnostics(){const value=super.diagnostics();let count=0;this.scene.traverse(()=>count++);const stats=this.postPipeline?.lastRenderStats;return{...value,...(stats?{drawCalls:stats.drawCalls,triangles:stats.triangles}:{}),postQuality:this.postPipeline?.quality||'low',vfx:this.getVfxDiagnostics?.(),sceneObjects:count,dynamic:this.dynamic.size,structures:this.surfaceMeshes.length,floor:this.info,clip:this.clipValue,target:this.aimed?{id:this.aimed.id,x:this.aimed.x,y:this.aimed.y,z:this.aimed.z,surfaceId:this.aimed.surfaceId}:null};}
}

const visibilityView=createVisibilityView({THREE,visible,floorOf,floorMeta,wallFloor,CLIP_ABOVE});
const removeDynamic=visibilityView.removeDynamic;
visibilityView.removeDynamic=function(entry){
  this._modelBudget?.cancelModelTasksByOwner?.(entry.g);
  const data=entry.g.userData;
  for(const material of data.dewClonedMaterials??[])material.dispose();
  if(data.dewGroundHalo){
    data.dewGroundHalo.removeFromParent();
    data.dewGroundHalo.traverse(o=>{if(o.isMesh){o.geometry.dispose();o.material.dispose();}});
  }
  this.removeTelegraph(entry);removeDynamic.call(this,entry);data.releaseOrgans?.();data.releaseModel?.();
};
Object.assign(LayerScene.prototype, createBuildingView({THREE,themeTexture,THEMES,inside,heightAt,surfaces,visible,supportNear,floorOf,floorMeta,routeMarkers,STAIR_COLOR,ROOF_COLOR}), createEffectsView({THREE,ELEMENT_COLORS,trace,eye,supportNear}), visibilityView, createPickingView({THREE,visible,trace,eye,supportNear,floorOf}));

const baseTriggerLocalHit = LayerScene.prototype.triggerLocalHit;
LayerScene.prototype.triggerLocalHit = function(spec) {
  const result = baseTriggerLocalHit.call(this, spec);
  const isCrit = Boolean(spec?.crit);
  const isShatter = Boolean(spec?.shatter || spec?.armored);
  const isResonance = Boolean(spec?.resonance);
  const entities = this.__vfxEngine?.entities;
  entities?.triggerHitStop?.({ durationMs: isCrit || isShatter || isResonance ? 36 : 26 });
  entities?.triggerImpactShake?.({ kind: 'hit', crit: isCrit, shatter: isShatter, resonance: isResonance });
  this.postPipeline?.pulseImpact?.(isCrit || isResonance ? 0.105 : isShatter ? 0.085 : 0.055);
  return result;
};
