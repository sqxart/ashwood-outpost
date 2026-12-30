import { createForestUnderstory } from './woodland-understory.mjs';
import * as THREE from './vendor/three/three.module.js';
import { biomeWeights, createWoodlandGround, courtyardPaving, useWorldMap } from './woodland-ground.mjs';
import { THEME_PALETTES, buildPropModel, heroModel } from './models.mjs';
import { terrainAt, terrainVertices, seedNumber, hash, CHUNK_SIZE, TILE_SIZE } from '/shared/generator.mjs';

const BIOMES={
  amethyst:{ground:0x80669a,crown:0x655778,tip:0xb392d2,rock:0xaf7cda},
  ashwood:{ground:0x708363,crown:0x426b4d,tip:0x81915f,rock:0x828780},
  mycelia:{ground:0x437d79,crown:0x367875,tip:0x83dbc2,rock:0x569c9b},
  autumn:{ground:0xb69268,crown:0xad673c,tip:0xe9b454,rock:0xbc9573},
};
const courtTints={T1:0x80978d,T2:0x678f9c,T3:0xada086,T4:0x739d7e,T5:0x93839e};
const onDeck=(x,y,b)=>x>=b[0]&&x<=b[2]&&y>=b[1]&&y<=b[3];
const biomeGround=Object.fromEntries(Object.entries(BIOMES).map(([k,v])=>[k,new THREE.Color(v.ground)]));

/** 判断 WebGL 上下文是否为 SwiftShader/llvmpipe 等软件光栅化器。 */
export function isSoftwareRenderer(renderer) {
  const gl = renderer?.getContext?.();
  if (!gl?.getParameter) return false;
  const dbg = gl.getExtension?.('WEBGL_debug_renderer_info');
  const name = [gl.getParameter(gl.RENDERER), dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : ''].filter(Boolean).join(' ');
  return /SwiftShader|llvmpipe|Software|Basic Render Driver/i.test(name);
}

/** 判断 WebGL 上下文是否为 Intel UHD/HD 入门级核显，默认跳过高带宽 HDR 4× MSAA 后处理。 */
export function isLowEndIntegratedGpu(renderer) {
  const gl = renderer?.getContext?.();
  if (!gl?.getParameter) return false;
  const dbg = gl.getExtension?.('WEBGL_debug_renderer_info');
  const name = [gl.getParameter(gl.RENDERER), dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : ''].filter(Boolean).join(' ');
  return /Intel\(R\)\s*(UHD|HD)\s*Graphics/i.test(name);
}

/** 在创建正式 WebGLRenderer 之前通过 1×1 临时画布探测 GPU 能力，避免低端核显提前锁定 MSAA/RGBA 后台缓冲。 */
function probeCanvasGpuCaps(canvas) {
  const doc = canvas?.ownerDocument ?? globalThis.document;
  const scratch = doc?.createElement?.('canvas');
  if (!scratch?.getContext) return { software: false, lowEndGpu: false };
  scratch.width = 1;
  scratch.height = 1;
  let gl = null;
  try {
    gl = scratch.getContext('webgl2', { powerPreference: 'high-performance' })
      || scratch.getContext('webgl', { powerPreference: 'high-performance' });
    if (!gl?.getParameter) return { software: false, lowEndGpu: false };
    const shim = { getContext: () => gl };
    return {
      software: isSoftwareRenderer(shim),
      lowEndGpu: isLowEndIntegratedGpu(shim),
    };
  } catch {
    return { software: false, lowEndGpu: false };
  } finally {
    try { gl?.getExtension?.('WEBGL_lose_context')?.loseContext?.(); } catch {}
  }
}

export function resolveRendererProfile({ win = globalThis.window, software = false, lowEndGpu = false } = {}) {
  const params = new URLSearchParams(win?.location?.search);
  const isMobile = Boolean(params.get('mobile') === '1' || params.get('touch') === '1' ||
    win?.matchMedia?.('(pointer: coarse)').matches || /Android|iPhone|iPad|iPod|Mobile|BiliApp|MicroMessenger/i.test(win?.navigator?.userAgent || ''));
  const dpr = win?.devicePixelRatio || 1;
  if (software) return { isMobile, antialias: !isMobile, pixelRatio: 1, defaultQuality: 'low', dustCount: isMobile ? 48 : 144 };
  if (lowEndGpu) return { isMobile, antialias: false, pixelRatio: 1, defaultQuality: 'low', dustCount: isMobile ? 48 : 144 };
  if (!isMobile) return { isMobile, antialias: true, pixelRatio: Math.min(dpr, 1.5), defaultQuality: 'high', dustCount: 144 };
  const lowTier = (win?.navigator?.hardwareConcurrency ?? 4) <= 6 || (win?.navigator?.deviceMemory ?? 4) <= 4;
  return { isMobile, antialias: true, pixelRatio: lowTier ? Math.min(dpr, 1.5) : Math.min(dpr, 2), defaultQuality: 'low', dustCount: 48 };
}

function bakeSky(renderer) {
  if (typeof window === 'undefined' || !renderer?.isWebGLRenderer || typeof THREE.PMREMGenerator !== 'function' || isSoftwareRenderer(renderer)) return null;
  const width=64, height=32, pixels=new Uint8Array(width*height*4);
  const ground=new THREE.Color(0xb5ada0), horizon=new THREE.Color(0xc5d2b7), sky=new THREE.Color(0xffefd7);
  const color=new THREE.Color();
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const elevation=Math.sin(Math.PI*((y+.5)/height-.5));
    color.copy(horizon).lerp(elevation>0?sky:ground,Math.abs(elevation));
    const sun=Math.max(0,Math.cos(2*Math.PI*(x/width-.35)))*Math.max(0,elevation);
    color.multiplyScalar(.84+.22*sun);
    const i=(y*width+x)*4;
    pixels[i]=Math.min(255,color.r*255);pixels[i+1]=Math.min(255,color.g*255);pixels[i+2]=Math.min(255,color.b*255);pixels[i+3]=255;
  }
  const texture=new THREE.DataTexture(pixels,width,height);
  texture.mapping=THREE.EquirectangularReflectionMapping;texture.needsUpdate=true;
  let pmrem;
  try{
    pmrem=new THREE.PMREMGenerator(renderer);
    return pmrem.fromEquirectangular(texture);
  }finally{texture.dispose();pmrem?.dispose();}
}

export class WorldScene {
  constructor(canvas) {
    this.themeKey='outpost';
    this.canvas = canvas;
    this.homeHost = canvas?.parentElement || null;
    this.activeView = 'world';
    this.contextLost = false;
    this.subViews = new Map();
    try {
      this.initializeWorld(canvas);
    } catch {
      WorldScene.prototype.dispose.call(this);
      this.enterTextMode();
    }
  }
  /** 在画布区域保留故障说明，界面仍可调用同一场景实例。 */
  enterTextMode() {
    this.renderer = null;
    this.softwareRenderer = true;
    this.contextLost = true;
    this.hero = { userData: {} };
    this.dynamic = new Map();
    this.labels = [];
    const doc = this.canvas?.ownerDocument ?? globalThis.document;
    const notice = doc?.createElement('div');
    if (notice && this.homeHost) {
      notice.setAttribute('role', 'status');
      notice.textContent = '3D 画面暂不可用。请在浏览器中开启硬件加速后刷新页面。营地、法术工坊和存档仍可使用。';
      Object.assign(notice.style, { position: 'absolute', top: '45%', left: '10%', right: '10%',
        textAlign: 'center', padding: '12px', background: '#faf8ee', color: '#242620', pointerEvents: 'none' });
      this.homeHost.appendChild(notice);
    }
    // 实例级空操作也覆盖子类混入的绘图方法，避免触发延迟的 GPU 资源分配。
    const skip = () => null;
    for (let proto = Object.getPrototypeOf(this); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name !== 'constructor' && typeof Object.getOwnPropertyDescriptor(proto, name).value === 'function') this[name] = skip;
      }
    }
    this.update = state => { this.state = state; };
    this.otherFloorTargets = () => [];
    this.project = () => ({ x: 0, y: 0 });
    this.diagnostics = () => ({ renderChunks: 0, sceneObjects: 0, geometries: 0,
      drawCalls: 0, triangles: 0, frameP95: 0, postQuality: 'low' });
    this.dispose = () => { notice?.remove(); this.takeStartupNotices?.(); };
  }
  initializeWorld(canvas) {
    const probedGpu = probeCanvasGpuCaps(canvas);
    const initialProfile = resolveRendererProfile({ software: probedGpu.software, lowEndGpu: probedGpu.lowEndGpu });
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: initialProfile.antialias,
      alpha: false,
      powerPreference: 'high-performance',
    });
    // 关闭每帧着色器编连后的同步 gl.getProgramInfoLog() 阻塞，避免战斗首发特效或受击时冻帧。
    if (this.renderer.debug) this.renderer.debug.checkShaderErrors = false;
    this.softwareRenderer = isSoftwareRenderer(this.renderer);
    this.lowEndGpu = isLowEndIntegratedGpu(this.renderer);
    this.renderProfile = resolveRendererProfile({ software: this.softwareRenderer, lowEndGpu: this.lowEndGpu });
    this.renderer.setPixelRatio(this.renderProfile.pixelRatio);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.scene = new THREE.Scene(); this.scene.background = new THREE.Color(0xcbd2c1);
    this.scene.fog = new THREE.Fog(0xcbd2c1, 50, 85);
    this.camera = new THREE.OrthographicCamera(-20,20,13,-13,.1,140);
    this.follow = new THREE.Vector3(16,0,16);
    this.envRT=bakeSky(this.renderer);
    this.lightScene(this.scene,1.75);
    const light = new THREE.DirectionalLight(0xfff7df,2.8);light.position.set(-15,28,15);this.scene.add(light);
    this.geo = { cube: new THREE.BoxGeometry(1,1,1), trunk: new THREE.CylinderGeometry(.16,.25,1,5),
      crown: new THREE.ConeGeometry(1,1,6), rock: new THREE.DodecahedronGeometry(1,0), crystal: new THREE.OctahedronGeometry(.42),
      circle: new THREE.RingGeometry(.37,.44,32) };
    this.materials = new Map(); this.chunks = new Map(); this.zoom = 1; this.frameTimes=[];this.last=performance.now();this.sceneObjects=0;
    this.terrainMaterial = this.softwareRenderer
      ? new THREE.MeshStandardMaterial({vertexColors:true,roughness:1,flatShading:false,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1})
      : createWoodlandGround();
    this.understory = this.softwareRenderer ? null : createForestUnderstory();
    this.hero = heroModel();this.scene.add(this.hero);
    this.aim = new THREE.Mesh(this.geo.circle,new THREE.MeshBasicMaterial({color:0xffffff,side:THREE.DoubleSide,depthWrite:false}));this.aim.rotation.x=-Math.PI/2;this.scene.add(this.aim);
    this.beam = new THREE.Mesh(this.geo.cube,this.mat(0xf4f2cf));this.beam.visible=false;this.scene.add(this.beam);
    this.ray = new THREE.Raycaster();this.plane=new THREE.Plane(new THREE.Vector3(0,1,0),0);
    this.camp = this.buildCamp();this.scene.add(this.camp);
    this.resizeObserver=new ResizeObserver(()=>this.resize());this.resizeObserver.observe(canvas);
    this.onResize=()=>this.resize();this.onScroll=()=>this.cacheCanvasRect();
    this.handleContextLost = event => {
      event.preventDefault?.();
      this.contextLost = true;
      this.onContextLost?.(event);
    };
    this.handleContextRestored = event => {
      this.contextLost = false;
      this.envRT?.dispose?.();
      this.envRT = bakeSky(this.renderer);
      this.scene.environment = this.envRT?.texture ?? null;
      if (this.heroScene) this.heroScene.environment = this.scene.environment;
      this.resize();
      this.restoreLayerContext?.();
      this.onContextRestored?.(event);
    };
    canvas?.addEventListener?.('webglcontextlost', this.handleContextLost);
    canvas?.addEventListener?.('webglcontextrestored', this.handleContextRestored);
    this.onVisibility = () => { if (!globalThis.document?.hidden) this.last = null; };
    globalThis.document?.addEventListener?.('visibilitychange',this.onVisibility);
    window.addEventListener('resize',this.onResize);window.addEventListener('scroll',this.onScroll,true);this.resize();
  }
  lightScene(scene,hemisphereIntensity){
    if(this.envRT){scene.environment=this.envRT.texture;scene.environmentIntensity=.85;}
    scene.add(new THREE.HemisphereLight(0xffffff,0x8c9b86,hemisphereIntensity));
    const fill=new THREE.DirectionalLight(0xfcf4e4,.95),rim=new THREE.DirectionalLight(0xc8eeff,1.15);
    fill.name='fillLight';fill.position.set(6,16,26);
    rim.name='rimLight';rim.position.set(16,18,-18);scene.add(fill,rim);
  }
  dispose(){
    if(this.worldDisposed)return;
    this.worldDisposed=true;
    globalThis.document?.removeEventListener?.('visibilitychange',this.onVisibility);
    this.resizeObserver?.disconnect();
    this.canvas?.removeEventListener?.('webglcontextlost', this.handleContextLost);
    this.canvas?.removeEventListener?.('webglcontextrestored', this.handleContextRestored);
    this.subViews?.clear();
    if(this.onResize)window.removeEventListener('resize',this.onResize);
    if(this.onScroll)window.removeEventListener('scroll',this.onScroll,true);
    for(const key of this.chunks?.keys() ?? [])this.removeChunk(key);
    if(this.hero){
      this.hero.userData.modelDisposed=true;
      this.hero.userData.releaseWeapon?.();
      this.hero.userData.releaseModel?.();
    }
    this.aim?.material.dispose();
    if(this.scene)this.scene.environment=null;
    if(this.heroScene)this.heroScene.environment=null;
    this.envRT?.dispose();this.envRT=null;
    this.understory?.dispose();
    this.terrainMaterial?.dispose();for(const g of Object.values(this.geo ?? {}))g.dispose();
    for(const m of this.materials?.values() ?? [])m.dispose();
    this.materials?.clear();
    this.scene?.clear();this.heroScene?.clear();
    this.renderer?.dispose();
  }
  mat(color) { if(!this.materials.has(color))this.materials.set(color,new THREE.MeshStandardMaterial({color,roughness:.95}));return this.materials.get(color); }
  part(group,w,h,d,color,x=0,y=0,z=0) { const m=new THREE.Mesh(this.geo.cube,this.mat(color));m.scale.set(w,h,d);m.position.set(x,y,z);group.add(m);return m; }
  buildCamp() {
    const group=new THREE.Group();
    const maps=this.terrainMaterial?.userData.campMaps;
    const paving=(kind,...args)=>{
      const mesh=this.part(group,...args);
      if(maps&&!mesh.material.map){
        mesh.material.map=maps[kind];
        useWorldMap(mesh.material);
      }
    };
    paving('earth',100,.1,100,0xb0baa4,16,-.2,16);
    for(let i=-2;i<=3;i++)paving('stone',4,.02,60,0xcbd0bb,16+i*8,-.13,16);
    paving('stone',5,.35,5,0xd1d3c0,16,.05,16);
    this.part(group,1.6,2.1,1.1,0x354a3e,16,1,16);
    this.part(group,1.7,.18,1.2,0xfffa00,16,2.12,16);
    this.part(group,.1,4,.1,0x33463b,18,1.8,17);
    this.part(group,1.5,.65,.06,0xfffa00,18.7,3.4,17);
    for(let i=0;i<8;i++){
      const g=new THREE.Group();this.part(g,2,1.5,1.4,0x74846e);this.part(g,2.3,.2,1.7,0x9ba58c,0,.8,0);g.position.set(3+i*4,.6,4);group.add(g);
    }
    return group;
  }
  cacheCanvasRect(){
    const r=this.canvas?.getBoundingClientRect?.();
    if(!r||!(r.width>0)||!(r.height>0))return this.canvasRect??{left:r?.left??0,top:r?.top??0,width:1,height:1};
    this.canvasRect={left:r.left,top:r.top,width:r.width,height:r.height};
    this.cachedGroundKey='';
    return this.canvasRect;
  }
  resize(){
    const r=this.canvas?.getBoundingClientRect?.();
    if(!r||!(r.width>0)||!(r.height>0))return false;
    this.canvasRect={left:r.left,top:r.top,width:r.width,height:r.height};
    this.cachedGroundKey='';
    this.renderer.setSize(r.width,r.height,false);
    this.aspect=r.width/r.height;
    this.projection();
    return true;
  }
  setViewHost(container,viewMode='world'){
    if(this.activeView!=='world' && viewMode==='world')this.last=null;
    this.activeView=viewMode||'world';
    const canvas=this.renderer?.domElement;
    if(canvas&&container?.appendChild&&canvas.parentElement!==container)container.appendChild(canvas);
    return this.resize();
  }
  restoreWorldHost(){
    if(this.activeView!=='world')this.last=null;
    this.activeView='world';
    const canvas=this.renderer?.domElement,host=this.homeHost;
    if(canvas&&host&&canvas.parentElement!==host){
      if(host.firstChild&&typeof host.insertBefore==='function')host.insertBefore(canvas,host.firstChild);
      else host.appendChild?.(canvas);
    }
    return this.resize();
  }
  registerSubView(viewMode,renderFn){
    if(typeof renderFn==='function')this.subViews.set(viewMode,renderFn);
    else if(renderFn==null)this.subViews.delete(viewMode);
  }
  projection(){
    const aspect=Math.max(.35,this.aspect||1);
    const minWidth=aspect<1?16/Math.max(1,this.zoom):0;
    const width=Math.min(58,Math.max(minWidth,(24/this.zoom)*aspect));
    const halfH=width/aspect/2;
    this.camera.left=-width/2;this.camera.right=width/2;
    this.camera.top=halfH;this.camera.bottom=-halfH;
    this.camera.updateProjectionMatrix();
  }
  changeZoom(delta){this.zoom=Math.max(.78,Math.min(1.7,this.zoom*Math.exp(-delta*.001)));this.projection();}
  /** 按当前世界状态提取地形模式与生成器版本，隔离持久世界、试炼与区域行动地形。 */
  terrainOptions(world=this.state?.world){return world?{version:world.version,worldKind:world.kind,...(world.worldModifiers?{worldModifiers:world.worldModifiers}:{})}:undefined;}
  terrain(chunk,seed,options=this.terrainOptions()){
    const colors=THEME_PALETTES[this.themeKey]||THEME_PALETTES.outpost;
    const points=terrainVertices(seed,chunk.cx,chunk.cy,options),positions=[],rgb=[],paving=[],weights=[],biomeSurface=[],indices=[],n=CHUNK_SIZE/TILE_SIZE+1,c=new THREE.Color();
    const seedValue=seedNumber(seed),smooth=THREE.MathUtils.smoothstep;
    const grass=new THREE.Color(colors.grass),moss=new THREE.Color(colors.moss),shale=new THREE.Color(colors.shale),path=new THREE.Color(colors.path);
    const bounds=this.state?.space?.arenaBounds,tint=new THREE.Color(),outside=[];
    const v4=options?.version==='greywood-layers-4';
    const obstacles=!bounds&&v4&&(!options.worldKind||options.worldKind==='persistent')
      ?chunk.entities.filter(e=>e.kind==='tree'||e.kind==='rock'):[];
    const slopes=new Map();
    for(const p of points){
      const voidTile=bounds&&!onDeck(p.x,p.y,bounds);
      const cloud=(Math.sin(p.x*.13+p.y*.065)+Math.cos(p.y*.18-p.x*.04))*.25+.5;
      outside.push(Boolean(voidTile));
      c.copy(moss).lerp(grass,smooth(p.richness,.28,.43)).lerp(shale,smooth(p.richness,.55,.70));
      let road=p.path?4:0;
      for(const [dx,dy] of [[-1,0],[1,0],[0,-1],[0,1]])if(terrainAt(seedValue,p.x+dx,p.y+dy,options).path)road++;
      let height=voidTile?-9+cloud:p.height;
      if(!p.path&&road===0&&obstacles.length){
        const distance=obstacles.reduce((nearest,e)=>Math.min(nearest,Math.hypot(p.x-e.x,p.y-e.y)),.95);
        if(distance<.95){
          height+=.08+.08*(1-distance/.95);
          slopes.set(paving.length,.95-distance);
        }
      }
      positions.push(p.x-chunk.cx*CHUNK_SIZE,height,p.y-chunk.cy*CHUNK_SIZE);
      const slab=hash(seedValue,Math.floor(p.x/2),Math.floor(p.y/2),52);
      c.lerp(path,road/8).multiplyScalar(.8+p.richness*.055+(road/8)*slab*.08);
      if(p.biome){
        tint.copy(biomeGround.amethyst)
          .lerp(biomeGround.ashwood,smooth(p.climate,.29,.37))
          .lerp(biomeGround.mycelia,smooth(p.climate,.50,.58))
          .lerp(biomeGround.autumn,smooth(p.climate,.66,.74));
        c.lerp(tint,.76).multiplyScalar(.81+.28*p.richness).lerp(path,road/12);
      }
      if(bounds){
        c.setHex(voidTile?0x506878:(courtTints[this.themeKey]||0x778d87)).lerp(tint.setHex(voidTile?0xa7bfc8:0xa1aca4),voidTile?cloud:slab*.5);
        road=voidTile?-8:8*courtyardPaving(p.x,p.y,bounds,options?.worldKind);
      }
      paving.push(road/8);
      rgb.push(c.r,c.g,c.b);
      const hasAxes=v4&&Number.isFinite(p.moisture)&&Number.isFinite(p.ether);
      biomeSurface.push(Number(hasAxes&&!bounds));
      weights.push(...(hasAxes?biomeWeights(p):[1,0,0,0]));
    }
    // Cut each raised corner back to ground level inside its obstacle footprint.
    // The rest of the original triangle stays level, including along the road.
    const cuts=new Map();
    const cut=(from,to)=>{
      const key=from*points.length+to;
      if(cuts.has(key))return cuts.get(key);
      const a=points[from],b=points[to];
      const t=slopes.get(from)/Math.hypot(b.x-a.x,b.y-a.y);
      const index=paving.length;
      cuts.set(key,index);
      const lerp=THREE.MathUtils.lerp;
      positions.push(lerp(positions[from*3],positions[to*3],t),a.height,lerp(positions[from*3+2],positions[to*3+2],t));
      for(let i=0;i<3;i++)rgb.push(lerp(rgb[from*3+i],rgb[to*3+i],t));
      for(let i=0;i<4;i++)weights.push(lerp(weights[from*4+i],weights[to*4+i],t));
      paving.push(lerp(paving[from],paving[to],t));biomeSurface.push(biomeSurface[from]);
      return index;
    };
    const triangle=(a,b,c)=>{
      if(!slopes.has(a)&&!slopes.has(b)&&!slopes.has(c)){indices.push(a,b,c);return;}
      const corners=[a,b,c],flat=[];
      for(let i=0;i<3;i++){
        const v=corners[i];
        if(!slopes.has(v)){flat.push(v);continue;}
        const before=cut(v,corners[(i+2)%3]),after=cut(v,corners[(i+1)%3]);
        flat.push(before,after);indices.push(before,v,after);
      }
      for(let i=1;i<flat.length-1;i++)indices.push(flat[0],flat[i],flat[i+1]);
    };
    for(let y=0;y<n-1;y++)for(let x=0;x<n-1;x++){
      const i=y*n+x;
      if(!bounds||outside[i]===outside[i+n]&&outside[i]===outside[i+1]&&outside[i]===outside[i+n+1]){
        triangle(i,i+n,i+1);triangle(i+1,i+n,i+n+1);
      }
    }
    const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));geometry.setAttribute('color',new THREE.Float32BufferAttribute(rgb,3));geometry.setIndex(indices);geometry.computeVertexNormals();
    geometry.setAttribute('paving',new THREE.Float32BufferAttribute(paving,1));
    geometry.setAttribute('biomeWeight',new THREE.Float32BufferAttribute(weights,4));
    geometry.setAttribute('biomeSurface',new THREE.Float32BufferAttribute(biomeSurface,1));
    return new THREE.Mesh(geometry,this.terrainMaterial);
  }
  buildEntity(e,seed,options=this.terrainOptions()){
    const g=buildPropModel(e,this.state?.time??0);
    g.position.set(e.x,terrainAt(seed,e.x,e.y,options).height,e.y);g.userData.entity=e;return g;
  }
  scatterGround(group,chunk,seed,options,theme){
    // One faceted primitive serves as a thin blade, rounded pebble or squat roadside stone.
    const cap=this.renderProfile?.isMobile?28:56;
    const tries=this.renderProfile?.isMobile?60:100;
    this.geo.groundChip??=new THREE.CylinderGeometry(.22,.5,1,5,1);
    const detail=new THREE.InstancedMesh(this.geo.groundChip,this.mat(0xffffff),cap);
    const dummy=new THREE.Object3D(),color=new THREE.Color(),areas=this.state?.space?.structures||chunk.structures||[];
    const random=i=>hash(seed,chunk.cx,chunk.cy,731+i);
    let count=0;
    for(let i=0;i<tries&&count<cap;i++){
      const x=(chunk.cx+random(i*4))*CHUNK_SIZE,y=(chunk.cy+random(i*4+1))*CHUNK_SIZE;
      const ground=terrainAt(seed,x,y,options);
      if(ground.path||areas.some(({bounds:b})=>x>=b[0]&&x<=b[2]&&y>=b[1]&&y<=b[3]))continue;
      const turn=random(i*4+2)*Math.PI*2,roll=random(i*4+3);
      const edge=terrainAt(seed,x+Math.cos(turn)*1.6,y+Math.sin(turn)*1.6,options).path;
      const grass=!edge&&ground.type!=='shale'&&roll>.26;
      const blades=grass?(roll>.7?3:2):1;
      for(let j=0;j<blades&&count<cap;j++){
        const yaw=turn+j*2.2,h=grass?.18+.14*roll:edge?.21:.11;
        dummy.scale.set(grass?.075:edge?.4:.25,h,grass?.035:edge?.23:.19);
        dummy.rotation.set(grass?.32:0,yaw,grass?.26:0,'YXZ');
        dummy.position.set(x+.04*j*Math.cos(yaw),ground.height+h*.46,y+.04*j*Math.sin(yaw));
        dummy.updateMatrix();detail.setMatrixAt(count,dummy.matrix);
        color.setHex(grass?theme.crown:edge?theme.wall:theme.rock).multiplyScalar(.84+roll*.33);
        detail.setColorAt(count++,color);
      }
    }
    detail.name='groundDetails';detail.count=count;
    group.add(detail);
  }
  buildChunk(chunk,world){
    const theme=THEME_PALETTES[this.themeKey]||THEME_PALETTES.outpost;
    const options=this.terrainOptions(world);
    const group=new THREE.Group(),seed=seedNumber(world.seed);
    const ground=this.terrain(chunk,world.seed,options);ground.position.set(chunk.cx*CHUNK_SIZE,0,chunk.cy*CHUNK_SIZE);group.add(ground);
    const trees=chunk.entities.filter(e=>e.kind==='tree'),rocks=chunk.entities.filter(e=>e.kind==='rock'),matrix=new THREE.Matrix4(),dummy=new THREE.Object3D();
    const instance=(items,geometry,color,transform,biomePart)=>{
      if(!items.length)return;
      const colored=biomePart&&items[0].biome;
      const m=new THREE.InstancedMesh(geometry,this.mat(colored?0xffffff:color),items.length);
      items.forEach((e,i)=>{
        transform(e,dummy);dummy.updateMatrix();matrix.copy(dummy.matrix);m.setMatrixAt(i,matrix);
        if(colored)m.setColorAt(i,new THREE.Color(BIOMES[e.biome][biomePart]));
      });m.instanceMatrix.needsUpdate=true;group.add(m);
    };
    const hasUnderstory=!this.softwareRenderer&&this.understory;
    if(hasUnderstory)this.understory.populate(group,chunk,seed,options,this.state?.space?.structures||chunk.structures||[],{isMobile:Boolean(this.renderProfile?.isMobile)});
    const biomeForest=hasUnderstory&&options?.version==='greywood-layers-4'&&(!options.worldKind||options.worldKind==='persistent');
    const stylizedTrees=biomeForest?[]:hasUnderstory?trees.filter(e=>e.biome==='amethyst'||e.biome==='mycelia'):trees;
    instance(stylizedTrees,this.geo.trunk,theme.trunk,(e,d)=>{d.position.set(e.x,terrainAt(seed,e.x,e.y,options).height+1,e.y);d.scale.set(1,2,1);d.rotation.set(0,0,0);});
    instance(stylizedTrees,this.geo.crown,theme.crown,(e,d)=>{d.position.set(e.x,2.8,e.y);d.scale.set(1.2+e.variant*.2,2.6+e.variant*.5,1.2+e.variant*.2);d.rotation.set(0,e.variant,0);},'crown');
    instance(stylizedTrees,this.geo.crown,theme.crownTip,(e,d)=>{d.position.set(e.x,3.65,e.y);d.scale.set(.83,1.8,.83);d.rotation.set(0,e.variant,0);},'tip');
    const fungi=biomeForest?[]:trees.filter(e=>e.biome==='mycelia');
    instance(fungi,this.geo.rock,0x96dfcb,(e,d)=>{d.position.set(e.x,3.55,e.y);d.scale.set(1.38,.45,1.38);d.rotation.set(0,e.variant,0);});
    if(!biomeForest)instance(rocks.filter(e=>e.biome!=='amethyst'&&(!hasUnderstory||e.biome==='mycelia')),this.themeKey==='T2'?this.geo.crystal:this.geo.rock,theme.rock,(e,d)=>{d.position.set(e.x,.45,e.y);d.scale.set(1,.7,1.1);d.rotation.set(0,e.variant,0);},'rock');
    const crystals=biomeForest?[]:rocks.filter(e=>e.biome==='amethyst');
    for(const side of [-1,0,1])instance(crystals,this.geo.crystal,0xaf7cda,(e,d)=>{d.position.set(e.x+side*.36,.58,e.y);d.scale.set(1,side?2:3,1);d.rotation.set(0,e.variant,-side*.36);});
    if(this.renderer?.isWebGLRenderer&&!this.softwareRenderer&&!this.state?.space?.arenaBounds)this.scatterGround(group,chunk,seed,options,theme);
    for(const e of chunk.entities)if(['crate','barrel','beacon','decoy'].includes(e.kind))group.add(this.buildEntity(e,seed,options));
    this.scene.add(group);return {group,ground,revision:chunk.revision};
  }
  removeChunk(key){
    const chunk=this.chunks.get(key);
    if(!chunk)return;
    this.scene.remove(chunk.group);
    if(!this.softwareRenderer)this.understory?.removeChunk(chunk.group);
    chunk.ground.geometry.dispose();
    for(const prop of chunk.group.children){
      if(prop.isInstancedMesh)prop.dispose();
      if(prop.userData.entity){
        prop.userData.modelDisposed=true;
        prop.userData.releaseModel?.();
      }
    }
    this.chunks.delete(key);
  }
  flushPendingChunks(budgetMs=4.5,maxCount=2){
    const queue=this._pendingChunks;
    if(!queue?.length||!this.state?.world)return 0;
    const world=this.state.world,start=performance.now();
    let built=0;
    while(queue.length&&built<maxCount){
      if(built>0&&performance.now()-start>=budgetMs)break;
      const c=queue.shift();
      const old=this.chunks.get(c.key);
      if(old&&old.revision===c.revision)continue;
      if(old)this.removeChunk(c.key);
      this.chunks.set(c.key,this.buildChunk(c,world));
      built++;
    }
    return built;
  }
  update(state){
    const changedWorld=this.worldId!==state.world?.id||this.worldVersion!==state.world?.version||this.worldKind!==state.world?.kind;
    this.state=state;this.camp.visible=state.location==='camp';this.hero.visible=!this.camp.visible;this.aim.visible=!this.camp.visible;
    if(changedWorld){
      if(this._pendingChunks)this._pendingChunks.length=0;
      for(const key of this.chunks.keys())this.removeChunk(key);
      this.worldId=state.world?.id;this.worldVersion=state.world?.version;this.worldKind=state.world?.kind;
      this.follow.set(state.world?.x??16,0,state.world?.y??16);this.hero.position.copy(this.follow);
    }
    // 合并增量后静态区块沿用同一数组，跳过每次快照的全场景遍历。
    if(state.chunks&&(changedWorld||state.chunks!==this.syncedChunks||this.chunks.size!==state.chunks.length)){
      this.syncedChunks=state.chunks;
      const desired=new Set(state.chunks.map(c=>c.key));
      for(const key of this.chunks.keys())if(!desired.has(key))this.removeChunk(key);
      const pending=[];
      for(const c of state.chunks){
        const old=this.chunks.get(c.key);
        if(!old||old.revision!==c.revision)pending.push(c);
      }
      if(!this.renderer||changedWorld||pending.length<=1){
        if(this._pendingChunks)this._pendingChunks.length=0;
        for(const c of pending){
          if(this.chunks.has(c.key))this.removeChunk(c.key);
          this.chunks.set(c.key,this.buildChunk(c,state.world));
        }
      }else{
        const hx=state.world?.x??0,hy=state.world?.y??0;
        pending.sort((a,b)=>Math.hypot((a.cx+.5)*CHUNK_SIZE-hx,(a.cy+.5)*CHUNK_SIZE-hy)-Math.hypot((b.cx+.5)*CHUNK_SIZE-hx,(b.cy+.5)*CHUNK_SIZE-hy));
        const nearest=pending.shift();
        if(nearest){
          if(this.chunks.has(nearest.key))this.removeChunk(nearest.key);
          this.chunks.set(nearest.key,this.buildChunk(nearest,state.world));
        }
        this._pendingChunks=pending;
      }
    }
  }
  ground(clientX,clientY){const r=this.canvasRect||this.cacheCanvasRect();this.ray.setFromCamera(new THREE.Vector2((clientX-r.left)/r.width*2-1,1-(clientY-r.top)/r.height*2),this.camera);const p=new THREE.Vector3();return this.ray.ray.intersectPlane(this.plane,p)?{x:p.x,y:p.z}:null;}
  project(x,y,height=0){const p=new THREE.Vector3(x,height,y).project(this.camera),r=this.canvasRect||this.cacheCanvasRect();return {x:(p.x+1)*r.width/2,y:(1-p.y)*r.height/2};}
  render(now,pointer){
    if(this.contextLost)return;
    if(this.activeView!=='world'){
      this.subViews.get(this.activeView)?.(now,pointer,this.renderer);
      return;
    }
    this.flushPendingChunks?.(4.5,2);
    const dt=this.last==null?0:Math.min(.1,(now-this.last)/1000);if(this.last!=null)this.frameTimes.push(now-this.last);if(this.frameTimes.length>300)this.frameTimes.shift();this.last=now;
    if(!this.state)return;
    const w=this.state.world;
    const options=this.terrainOptions(w);
    if(w){const h=terrainAt(seedNumber(w.seed),w.x,w.y,options).height;this.hero.position.lerp(new THREE.Vector3(w.x,h,w.y),1-Math.exp(-dt*24));this.follow.lerp(new THREE.Vector3(w.x,0,w.y),1-Math.exp(-dt*12));}
    this.camera.position.set(this.follow.x,28,this.follow.z+23);this.camera.lookAt(this.follow.x,0,this.follow.z);
    if(w&&pointer){const p=this.ground(pointer.x,pointer.y);if(p){this.aim.position.set(p.x,terrainAt(seedNumber(w.seed),p.x,p.y,options).height+.045,p.y);this.hero.rotation.y=Math.atan2(p.x-w.x,p.y-w.y);}}
    const fx=this.state.fx;this.beam.visible=Boolean(w&&fx);
    if(fx&&w){const dx=fx.tx-fx.x,dy=fx.ty-fx.y;this.beam.position.set((fx.x+fx.tx)/2,.9,(fx.y+fx.ty)/2);this.beam.scale.set(.07,.07,Math.hypot(dx,dy));this.beam.rotation.y=Math.atan2(dx,dy);}
    this.renderer.render(this.scene,this.camera);
  }
  diagnostics(){let sceneObjects=0;this.scene?.traverse(()=>sceneObjects++);this.sceneObjects=sceneObjects;const frames=[...this.frameTimes].sort((a,b)=>a-b);return {renderChunks:this.chunks.size,sceneObjects,geometries:this.renderer.info.memory.geometries,drawCalls:this.renderer.info.render.calls,triangles:this.renderer.info.render.triangles,frameP95:frames[Math.floor(frames.length*.95)]||0};}
}
