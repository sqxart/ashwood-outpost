import { woodlandMist } from './woodland-mist.mjs';
import { syncOrganAttachments } from './model-loader.mjs';
// Visibility view responsibilities; scheduling remains in LayerScene.
const { isGhostableKind, isEnemyKind } = await import(import.meta.url.startsWith('file:') ? '../src/entity-kinds.mjs' : '/shared/entity-kinds.mjs');
const {moveOnSurfaces} = await import(import.meta.url.startsWith('file:') ? '../src/space.mjs' : '/shared/space.mjs');

/** 仅修改独享副本，原地提亮中的实例材质按受击前的自发光值复制。 */
function ghostMaterial(original,opacity){
  const material=original.clone(),saved=original.userData._vfxSavedEmissive;
  if(saved){
    material.emissive?.setHex(saved.hex);
    if('emissiveIntensity' in material)material.emissiveIntensity=saved.intensity;
    delete material.userData._vfxSavedEmissive;
  }
  material.userData.ghostFaded=true;
  material.transparent=true;material.opacity=opacity;material.depthWrite=false;
  if(material.isShaderMaterial&&material.uniforms?.uOpacity)material.uniforms.uOpacity.value=Math.min(material.uniforms.uOpacity.value,opacity);
  return material;
}

const isRenderableObject=o=>Boolean(o&&(o.isMesh||o.isLine||o.isPoints||o.isSprite));

const clamp01=v=>v<0?0:v>1?1:v;
const smoothstep=(e0,e1,x)=>{const t=clamp01((x-e0)/(e1-e0));return t*t*(3-2*t);};
const mistHash=(x,y,seed)=>{const s=Math.sin(x*127.1+y*311.7+seed*74.7)*43758.5453123;return s-Math.floor(s);};
function mistNoise(x,y,seed){
  const ix=Math.floor(x),iy=Math.floor(y),fx=x-ix,fy=y-iy;
  const ux=fx*fx*(3-2*fx),uy=fy*fy*(3-2*fy);
  const a=mistHash(ix,iy,seed),b=mistHash(ix+1,iy,seed);
  const c=mistHash(ix,iy+1,seed),d=mistHash(ix+1,iy+1,seed);
  return a+(b-a)*ux+(c-a)*uy+(a-b-c+d)*ux*uy;
}
function mistFbm(x,y,seed){
  return mistNoise(x,y,seed)*.52+mistNoise(x*2.03+7.1,y*2.03-3.4,seed+11)*.30+mistNoise(x*4.07-5.2,y*4.07+9.8,seed+23)*.18;
}

const mistTextureCache=new Map();

/** 生成并缓存软边径向/圆角 fBM 雾贴图，兼容无 DOM 的 Node 测试环境。 */
function getMistCloudTexture(THREE,danger,compact,layer){
  const key=`cloud:${danger?1:0}:${compact?1:0}:${layer}`;
  if(mistTextureCache.has(key))return mistTextureCache.get(key);
  if(typeof document==='undefined'||typeof document.createElement!=='function')return null;
  const size=256,canvas=document.createElement('canvas');
  canvas.width=size;canvas.height=size;
  const ctx=canvas.getContext?.('2d');
  if(!ctx||!ctx.createImageData)return null;
  const img=ctx.createImageData(size,size),data=img.data;
  const seed=layer*37+(danger?13:3)+(compact?0:101);
  for(let py=0;py<size;py++){
    const v=py/(size-1);
    for(let px=0;px<size;px++){
      const u=px/(size-1);
      const cx=(u-.5)*2,cy=(v-.5)*2;
      const n=mistFbm(u*5.4+layer*2.1,v*5.4-layer*1.7,seed);
      const swirl=mistFbm(u*8.8+n*1.9,v*8.8-n*1.5,seed+41);
      const billow=smoothstep(.26,.76,n*.48+swirl*.52);
      const filament=smoothstep(.48,.82,swirl);
      let veil=0,edgeBand=0,core=0;
      if(compact){
        const r=Math.hypot(cx*1.02,cy*.98);
        const warp=(mistFbm(cx*1.75+2.3,cy*1.75-1.9,seed+7)-.5)*.34;
        const radial=r+warp;
        veil=(1-smoothstep(.40,.90,radial))*(1-smoothstep(.82,.98,r));
        edgeBand=1-smoothstep(0,.21,Math.abs(radial-.67));
        core=1-smoothstep(.08,.78,radial);
      }else{
        const cr=.32,qx=Math.abs(cx)-(1-cr),qy=Math.abs(cy)-(1-cr);
        const sdf=Math.hypot(Math.max(qx,0),Math.max(qy,0))+Math.min(Math.max(qx,qy),0)-cr;
        const warp=(mistFbm(cx*2.1+1.5,cy*2.1+4.2,seed+7)-.5)*.22;
        const dist=-sdf+warp;
        veil=smoothstep(.02,.38,dist)*smoothstep(.0,.08,-sdf);
        edgeBand=1-smoothstep(0,.18,Math.abs(dist-.20));
        core=smoothstep(.08,.56,dist);
      }
      let rC=0,gC=0,bC=0,a=0;
      if(danger){
        const irid=smoothstep(.22,.78,mistNoise(u*6.8+layer*1.4,v*6.8-layer*2.1,seed+59));
        // 深梅靛芯 -> 高对比紫晶涡流 -> 虹彩青绿/兰紫边光
        const coreR=34,coreG=13,coreB=64;
        const midR=142,midG=52,midB=198;
        const rimR=212*(1-irid*.76)+44*(irid*.76);
        const rimG=120*(1-irid*.76)+228*(irid*.76);
        const rimB=252*(1-irid*.76)+214*(irid*.76);
        const midMix=clamp01(billow*.82+filament*.32);
        const rimMix=clamp01(edgeBand*(.72+.28*billow)+filament*.16*irid);
        rC=(coreR+(midR-coreR)*midMix)*(1-rimMix)+rimR*rimMix;
        gC=(coreG+(midG-coreG)*midMix)*(1-rimMix)+rimG*rimMix;
        bC=(coreB+(midB-coreB)*midMix)*(1-rimMix)+rimB*rimMix;
        const layerScale=layer===0?1:.54;
        a=veil*((.28+.24*core+.38*billow)*layerScale+edgeBand*(.32*(.55+.45*n))*layerScale);
        a=Math.min(.86,a);
      }else{
        rC=204+billow*34;gC=228+billow*20;bC=222+billow*24;
        a=veil*((layer===0?.24:.15)+billow*(layer===0?.34:.24));
        a=Math.min(.62,a);
      }
      const idx=(py*size+px)*4;
      data[idx]=Math.round(clamp01(rC/255)*255);
      data[idx+1]=Math.round(clamp01(gC/255)*255);
      data[idx+2]=Math.round(clamp01(bC/255)*255);
      data[idx+3]=Math.round(clamp01(a)*255);
    }
  }
  ctx.putImageData(img,0,0);
  if(danger){
    // 叠加轻盈发光菌孢亮点，强化蚀雾层次感
    const moteCount=layer===0?22:14;
    for(let i=0;i<moteCount;i++){
      const ang=mistHash(i,1,seed)*Math.PI*2;
      const dist=(compact?.18+.56*Math.sqrt(mistHash(i,2,seed)):.14+.68*mistHash(i,2,seed));
      const mx=(.5+Math.cos(ang)*dist*.5)*size;
      const my=(.5+Math.sin(ang)*dist*.5)*size;
      const rad=2.2+mistHash(i,3,seed)*3.4;
      const teal=mistHash(i,4,seed)>.42;
      const grad=ctx.createRadialGradient(mx,my,0,mx,my,rad);
      grad.addColorStop(0,teal?'rgba(140,255,238,0.92)':'rgba(244,186,255,0.88)');
      grad.addColorStop(.45,teal?'rgba(56,214,200,0.42)':'rgba(196,112,246,0.38)');
      grad.addColorStop(1,'rgba(0,0,0,0)');
      ctx.fillStyle=grad;ctx.beginPath();ctx.arc(mx,my,rad,0,Math.PI*2);ctx.fill();
    }
  }
  const tex=new THREE.CanvasTexture(canvas);
  tex.wrapS=THREE.ClampToEdgeWrapping;tex.wrapT=THREE.ClampToEdgeWrapping;
  if('SRGBColorSpace' in THREE)tex.colorSpace=THREE.SRGBColorSpace;
  tex.needsUpdate=true;
  mistTextureCache.set(key,tex);
  return tex;
}

/** 生成并缓存紧凑蚀雾池边缘的虚线羽化孢子环贴图。 */
function getSporeRingTexture(THREE){
  const key='ring:danger:compact';
  if(mistTextureCache.has(key))return mistTextureCache.get(key);
  if(typeof document==='undefined'||typeof document.createElement!=='function')return null;
  const size=256,canvas=document.createElement('canvas');
  canvas.width=size;canvas.height=size;
  const ctx=canvas.getContext?.('2d');
  if(!ctx||!ctx.createImageData)return null;
  const img=ctx.createImageData(size,size),data=img.data;
  for(let py=0;py<size;py++){
    const cy=(py/(size-1)-.5)*2;
    for(let px=0;px<size;px++){
      const cx=(px/(size-1)-.5)*2;
      const r=Math.hypot(cx,cy),ang=Math.atan2(cy,cx);
      const wobble=(mistNoise(Math.cos(ang)*2.2+3,Math.sin(ang)*2.2-1,91)-.5)*.07;
      const ringR=r+wobble;
      const dash=.5+.5*Math.sin(ang*8+mistNoise(cx*2,cy*2,53)*1.1);
      const dashed=smoothstep(.18,.62,dash);
      const thinRing=1-smoothstep(.014,.062,Math.abs(ringR-.82));
      const softHalo=1-smoothstep(.01,.13,Math.abs(ringR-.82));
      const a=Math.min(.94,thinRing*dashed*.88+softHalo*.28)*(1-smoothstep(.91,.99,r));
      const teal=smoothstep(-.4,.5,Math.sin(ang*3+.9));
      const idx=(py*size+px)*4;
      data[idx]=Math.round(202*(1-teal*.72)+52*(teal*.72));
      data[idx+1]=Math.round(118*(1-teal*.72)+236*(teal*.72));
      data[idx+2]=Math.round(252*(1-teal*.72)+220*(teal*.72));
      data[idx+3]=Math.round(clamp01(a)*255);
    }
  }
  ctx.putImageData(img,0,0);
  for(let i=0;i<16;i++){
    const ang=i/16*Math.PI*2+mistHash(i,5,83)*.22;
    const radPos=.81+(mistHash(i,6,83)-.5)*.06;
    const mx=(.5+Math.cos(ang)*radPos*.5)*size;
    const my=(.5+Math.sin(ang)*radPos*.5)*size;
    const rad=2.5+mistHash(i,7,83)*2.8;
    const grad=ctx.createRadialGradient(mx,my,0,mx,my,rad);
    grad.addColorStop(0,i%2?'rgba(128,255,236,0.92)':'rgba(228,158,255,0.88)');
    grad.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle=grad;ctx.beginPath();ctx.arc(mx,my,rad,0,Math.PI*2);ctx.fill();
  }
  const tex=new THREE.CanvasTexture(canvas);
  tex.wrapS=THREE.ClampToEdgeWrapping;tex.wrapT=THREE.ClampToEdgeWrapping;
  if('SRGBColorSpace' in THREE)tex.colorSpace=THREE.SRGBColorSpace;
  tex.needsUpdate=true;
  mistTextureCache.set(key,tex);
  return tex;
}

const SPORE_VENT_LAYOUT=[
  [0.42,0.29,0.27,1.22,0],
  [2.48,0.30,0.26,1.02,1],
  [4.52,0.25,0.31,1.14,2]
];

/** 地下模式下隐藏野外地表动态实体，并在非楼梯通道时隐藏上层残留实体，避免透过 terrainHoles 悬空显形。 */
export function isHiddenUndergroundSurface(e,p,info){
  if(!e||!p||!info?.underground)return false;
  const z=e.z??0;
  if(z<=-1.5||z<=(p.z??0)+2)return false;
  if(e.kind==='companion')return false;
  if(e.surfaceId==='terrain'||e.ownerChunk!=null)return true;
  return !(info.stair&&info.stair.to>=0);
}

function isMistEchoVisible(echo,p,info,clipValue){
  if(!echo)return false;
  const z=echo.z??0,cut=(clipValue??10.5)-.2;
  if(z>cut)return false;
  if(info?.underground&&z>-1.5&&z>((p?.z??0)+2))return false;
  return true;
}

/** 按模拟时间入队。只有真正的位移样本才改变速度，重复时刻的心跳保留原轨迹。 */
function syncActorMotion(entry, e, time, snap) {
  const samples = entry.motionSamples ??= [];
  const last = samples.at(-1);
  if (last && time < last.time && !snap) return;
  const z = e.z ?? 0;
  snap ||= !last || Math.hypot(e.x-last.x, e.y-last.y, z-last.z) > 4;
  // 跨房或传送后只能采用新样本的显式速度，不能沿两端坐标连线继续滑行。
  const anchor = snap ? null : last;
  const previous = anchor?.time === time ? samples.at(-2) : anchor;
  const dx = previous ? e.x-previous.x : 0, dy = previous ? e.y-previous.y : 0;
  const interval = previous ? time-previous.time : 0;
  let vx = e.vx ?? (interval > 0 ? dx/interval : anchor?.vx ?? 0);
  let vy = e.vy ?? (interval > 0 ? dy/interval : anchor?.vy ?? 0);
  if (e.stasis || e.hp<=0 || e.stunUntil>time || e.freezeUntil>time || e.rootUntil>time || Math.hypot(vx,vy)>18) vx=vy=0;
  let yaw = anchor?.yaw;
  if (e.archetype==='shieldbearer' && (e.faceX || e.faceY)) yaw=Math.atan2(e.faceX,e.faceY);
  else if ((e.windup>time || e.rush>time) && (e.attackX || e.attackY)) yaw=Math.atan2(e.attackX,e.attackY);
  else if (Math.hypot(vx,vy)>.15) yaw=Math.atan2(vx,vy);
  else if (dx || dy) yaw=Math.atan2(dx,dy);
  else if (e.attackX || e.attackY) yaw=Math.atan2(e.attackX,e.attackY);
  else if (Number.isFinite(e.yaw)) yaw=e.yaw;
  const sample = {time, x:e.x, y:e.y, z, surfaceId:e.surfaceId, vx, vy, yaw};
  const p = entry.g.position;
  if (snap) {
    samples.length = 0;
    p.set(sample.x, z, sample.y);
    if (Number.isFinite(yaw)) entry.g.rotation.y = yaw;
    entry.recovery = null;
    entry.coast = null;
    entry.basePoint = {x:sample.x,y:sample.y,z};
  } else if (entry.coast && time > last.time) {
    // 重传从上一条权威样本接着播放；保留断流期间屏幕上已经划过的距离。
    entry.recovery = {x:p.x-last.x, y:p.z-last.y};
    entry.basePoint = {x:last.x, y:last.y, z:last.z};
    entry.coast = null;
  }
  if (!snap && last.time === time) samples.pop();
  samples.push(sample);
  if (samples.length > 48) samples.shift();
  entry.targetYaw = undefined;
}

/** 0～120ms 匀速，之后把速度平滑衰减到零；积分给出实际应移动的路程。 */
function coastDuration(age) {
  if (age <= .12) return age;
  const u = Math.min(1,(age-.12)/.26);
  return .12 + .26*(u-u**3+.5*u**4);
}

function animateActorMotion(entry, clock, dt, space, obstacles) {
  const samples = entry.motionSamples;
  while (samples.length>1 && samples[1].time<=clock.play) samples.shift();
  const a=samples[0], b=samples[1], base=entry.basePoint;
  const mix = b ? Math.max(0,Math.min(1,(clock.play-a.time)/(b.time-a.time))) : 0;
  let x=a.x, y=a.y, z=a.z;
  if (b) {
    x += (b.x-a.x)*mix; y += (b.y-a.y)*mix; z += (b.z-a.z)*mix;
  } else if (clock.coast>0 && (a.vx || a.vy)) {
    const coast = entry.coast ??= {id:entry.e.id,x,y,z,surfaceId:a.surfaceId,duration:0};
    const duration=coastDuration(clock.coast), step=duration-coast.duration;
    if (step>0) moveOnSurfaces(space,coast,a.vx*step,a.vy*step,.3,obstacles);
    coast.duration=duration;
    x=coast.x; y=coast.y; z=coast.z;
  }
  const dx=x-base.x, dy=y-base.y;
  base.x=x; base.y=y; base.z=z;
  const offset=entry.recovery;
  if (offset) {
    const distance=Math.hypot(offset.x,offset.y);
    let absorb=-Math.expm1(-dt*(12+Math.min(12,distance*5)));
    // 每个同向分量保留前进余量，避免沿墙斜行时横向分量拉回纵向。
    if (offset.x*dx>0) absorb=Math.min(absorb,.75*dx/offset.x);
    if (offset.y*dy>0) absorb=Math.min(absorb,.75*dy/offset.y);
    if (distance<.0001) entry.recovery=null;
    else {
      const keep=1-absorb;
      offset.x*=keep; offset.y*=keep;
      const shown=entry.g.position;
      const corrected={id:entry.e.id,x:shown.x,y:shown.z,z:shown.y,surfaceId:a.surfaceId};
      moveOnSurfaces(space,corrected,x+offset.x-shown.x,y+offset.y-shown.z,.3,obstacles);
      x=corrected.x; y=corrected.y; z=corrected.z;
    }
  }
  const p=entry.g.position;
  entry.moving=Math.hypot(p.x-x,p.z-y)>.0001;
  p.set(x,z,y);
  const yaw=entry.targetYaw ?? (b?.yaw ?? a.yaw);
  if (Number.isFinite(yaw)) {
    const d=yaw-entry.g.rotation.y;
    entry.g.rotation.y+=Math.atan2(Math.sin(d),Math.cos(d))*-Math.expm1(-dt*21);
  }
}

export function isOpenBasinSurface(s){
  const shortId=String(s?.id||'').split(':').at(-1);
  return s?.layer==='basin'||shortId==='basin'||shortId==='pool'||
    (shortId==='channel'&&String(s?.id||'').includes('aqueduct'))||
    s?.label==='沉池底部'||s?.label==='井底清泉';
}
export function createVisibilityView({THREE,visible,floorOf,floorMeta,wallFloor,CLIP_ABOVE}){
  function syncEnemyGhost(entry,p){
    const e=entry.e;
    if(['tree','rock','decal','ground-decal'].includes(e.kind))return;
    const z=e.z??0,pz=p?.z??0;
    const faded=Boolean(p&&z>pz+2&&(z>(this.clipValue??10.5)-.2||this.info?.underground));
    // 同层敌人占大多数，从未虚化时无需每帧遍历整棵 GLB。
    if(!faded&&!entry.ghostOpacity)return;
    const opacity = isGhostableKind(e.kind) || e.kind === 'companion' ? .32 : .25;
    entry.g.traverse(o=>{
      const data=o.userData;
      if(o.name==='actorContact'){
        if(faded){if(o.visible){o.visible=false;data.ghostHidden=true;}}
        else if(data.ghostHidden){o.visible=true;delete data.ghostHidden;}
        return;
      }
      if(!isRenderableObject(o))return;
      const targetOpacity=o===entry.g.userData.dewGroundHalo?opacity*.4:opacity;
      if(faded){
        if(!data.ghostMaterials){
          const original=data.vfxFlashing?(data.vfxOrigMaterial||o.material):o.material;
          data.sharedMaterial=original;
          data.ghostMaterials=Array.isArray(original)?original.map(m=>ghostMaterial(m,targetOpacity)):ghostMaterial(original,targetOpacity);
        }
        if(data.vfxFlashing)data.vfxOrigMaterial=data.ghostMaterials;
        else o.material=data.ghostMaterials;
        data.ghostFaded=true;
      }else if(data.ghostMaterials||data.sharedMaterial){
        if(data.vfxFlashing)data.vfxOrigMaterial=data.sharedMaterial;
        else o.material=data.sharedMaterial;
        for(const material of [data.ghostMaterials??[]].flat())material.dispose();
        delete data.ghostMaterials;delete data.sharedMaterial;delete data.ghostFaded;
      }
    });
    entry.ghostOpacity=faded?opacity:null;
    if(faded)entry.g.userData.refreshGhost=()=>syncEnemyGhost.call(this,entry,this.state?.world??p);
    else delete entry.g.userData.refreshGhost;
  }
return {
  isEnemyKind, isOpenBasinSurface, isHiddenUndergroundSurface,
  syncActorMotion, animateActorMotion,
  buildMistZone(mist){
    this.geo??={};
    this.geo.mistPlane??=new THREE.PlaneGeometry(1,1);
    this.geo.unitRing??=new THREE.RingGeometry(.91,1,48);
    const g=new THREE.Group(),r=mist.rect,width=r[2]-r[0],depth=r[3]-r[1];g.userData.mistZone=mist;
    g.position.set((r[0]+r[2])/2,mist.z,(r[1]+r[3])/2);
    const mats=[],sheets=[];
    const danger=Boolean(mist.corrosive);
    const compactSoft=Math.min(width,depth)<=6.0;
    const compactPool=danger&&Math.min(width,depth)<=5.0;
    for(const [layer,yOffset,opacity] of [[0,compactPool?.12:.28,danger?.94:.66],[1,compactPool?.36:.88,danger?.58:.44]]){
      let mat;
      if(this.softwareRenderer){
        const tex=getMistCloudTexture(THREE,danger,compactSoft,layer);
        mat=tex
          ? new THREE.MeshBasicMaterial({map:tex,color:0xffffff,transparent:true,opacity,side:THREE.DoubleSide,depthWrite:false,clippingPlanes:[this.clip]})
          : new THREE.MeshBasicMaterial({color:danger?0x6b2fa0:0xcce2dc,transparent:true,opacity:layer===0?.42:.24,side:THREE.DoubleSide,depthWrite:false,clippingPlanes:[this.clip]});
      }else{
        mat=woodlandMist(THREE,mist,width,depth,this.clip,layer);
      }
      const sheet=new THREE.Mesh(this.geo.mistPlane,mat);
      const shrink=compactPool&&layer===1?.92:1;
      sheet.name=`mistSheet-${layer}`;
      sheet.rotation.x=-Math.PI/2;sheet.position.y=yOffset;sheet.scale.set(width*shrink,depth*shrink,1);
      sheet.userData.mistLayer=layer;
      g.add(sheet);
      if(mat.isShaderMaterial)mats.push(mat);
      else if(compactSoft&&Math.abs(width-depth)<=.05)sheets.push(sheet);
    }
    if(compactPool){
      const ringTex=getSporeRingTexture(THREE);
      const ringMat=ringTex
        ? new THREE.MeshBasicMaterial({map:ringTex,color:0xffffff,transparent:true,opacity:.90,side:THREE.DoubleSide,depthWrite:false,clippingPlanes:[this.clip]})
        : new THREE.MeshBasicMaterial({color:0x4cc4be,transparent:true,opacity:.42,side:THREE.DoubleSide,depthWrite:false,clippingPlanes:[this.clip]});
      const ring=new THREE.Mesh(ringTex?this.geo.mistPlane:this.geo.unitRing,ringMat);
      ring.name='mistSporeRing';ring.rotation.x=-Math.PI/2;ring.position.y=.05;
      if(ringTex)ring.scale.set(width,depth,1);
      else ring.scale.set(width*.42,depth*.42,1);
      g.add(ring);

      this.geo.sporeVentStem??=new THREE.CylinderGeometry(.045,.088,.21,6);
      this.geo.sporeVentCap??=new THREE.SphereGeometry(.13,7,5);
      this.geo.sporeVentGlow??=new THREE.SphereGeometry(.062,6,4);
      const ventGlows=[];
      for(const [angle,rx,ry,sc,variant] of SPORE_VENT_LAYOUT){
        const vent=new THREE.Group();vent.name='mistSporeVent';
        vent.position.set(Math.cos(angle)*width*rx,0,Math.sin(angle)*depth*ry);
        vent.rotation.set(variant===1?.08:-.06,angle,(variant-1)*.11);
        vent.scale.setScalar(sc);
        const stem=new THREE.Mesh(this.geo.sporeVentStem,new THREE.MeshStandardMaterial({
          color:0x432b59,roughness:.82,emissive:0x1e1130,emissiveIntensity:.35,clippingPlanes:[this.clip]
        }));
        stem.position.y=.105;
        const cap=new THREE.Mesh(this.geo.sporeVentCap,new THREE.MeshStandardMaterial({
          color:variant===1?0x329f9d:variant===2?0x9349c7:0x7d3db8,roughness:.58,
          emissive:variant===1?0x134e50:0x361452,emissiveIntensity:.45,clippingPlanes:[this.clip]
        }));
        cap.position.y=.235;cap.scale.set(1.22,.56,1.22);
        const glowMat=new THREE.MeshBasicMaterial({
          color:variant===1?0xdf8cff:0x6af5e4,transparent:true,opacity:.95,depthWrite:false,clippingPlanes:[this.clip]
        });
        const glow=new THREE.Mesh(this.geo.sporeVentGlow,glowMat);
        glow.name='mistSporeGlow';glow.position.y=.285;glow.scale.setScalar(1.15);
        vent.add(stem,cap,glow);
        g.add(vent);
        ventGlows.push(glowMat);
      }
      g.userData.mistVentGlows=ventGlows;
    }
    if(mats.length){g.userData.mistMaterial=mats[0];g.userData.mistMaterials=mats;}
    if(sheets.length)g.userData.mistDriftSheets=sheets;
    this.structureGroup.add(g);this.mistMeshes.push(g);
  },
  syncElevation(entry,p){
    const e=entry.e,id=e.id,dz=(e.z??0)-(p?.z??0);
    if(!p||!entry.g.visible||Math.abs(dz)<2.2){this.removeElevation(id);return;}
    let rig=this.elevationRigs.get(id);
    if(!rig){
      const group=new THREE.Group(),color=floorMeta(floorOf(e.z??0)).color;
      const material=opacity=>new THREE.MeshBasicMaterial({color,transparent:true,opacity,side:THREE.DoubleSide,depthWrite:false});
      const elevatedPlinth=new THREE.Mesh(this.geo.decorColumn,material(.18));elevatedPlinth.name='elevatedPlinth';elevatedPlinth.scale.set(2,.06,2);
      // 轮廓环使用世界尺度，避免继承薄底座的竖直压缩。
      const rim=new THREE.Mesh(this.geo.unitRing,material(.45));rim.rotation.x=-Math.PI/2;rim.scale.setScalar(1.04);group.add(rim);
      const dropColumn=new THREE.Mesh(this.geo.decorColumn,material(.15));dropColumn.name='dropColumn';
      const groundRing=new THREE.Mesh(this.geo.unitRing,material(.6));groundRing.name='groundRing';groundRing.rotation.x=-Math.PI/2;groundRing.scale.setScalar(.65);
      group.add(elevatedPlinth,dropColumn,groundRing);this.scene.add(group);rig={group,elevatedPlinth,dropColumn,groundRing,rim};this.elevationRigs.set(id,rig);
    }
    const base=floorOf(p.z??0),top=e.z??0;
    rig.elevatedPlinth.position.set(e.x,top+.02,e.y);rig.rim.position.set(e.x,top+.06,e.y);
    rig.dropColumn.scale.set(.12,Math.abs(top-base),.12);rig.dropColumn.position.set(e.x,(top+base)/2,e.y);
    rig.groundRing.position.set(e.x,base+.04,e.y);
    const color=floorMeta(floorOf(top)).color;rig.group.traverse(o=>{if(o.isMesh)o.material.color.setHex(color);});
  },
  removeElevation(id){
    const rig=this.elevationRigs?.get(id);if(!rig)return;this.scene.remove(rig.group);rig.group.traverse(o=>{if(o.isMesh)o.material.dispose();});this.elevationRigs.delete(id);
  },
  /** 在跨层显示期间借用半透明副本，与受击闪光共用材质恢复目标。 */
  syncEnemyGhost,
  removeDynamic(entry){
    entry.g.userData.modelDisposed=true;
    delete entry.g.userData.refreshGhost;
    this.__vfxEngine?.entities?.remove(entry.e?.id,entry.g);
    this.scene.remove(entry.g);entry.g.traverse(o=>{const materials=o.userData.ghostMaterials;if(materials)for(const m of Array.isArray(materials)?materials:[materials])m.dispose();});
  },
  syncOrganAttachments(group,organSlots){
    return syncOrganAttachments(group,organSlots);
  },
  updateVision(dt=0){
    const seconds=this.state?.time??0;
    for(const g of this.mistMeshes||[]){
      if(!g.visible)continue;
      const mats=g.userData.mistMaterials??(g.userData.mistMaterial?[g.userData.mistMaterial]:[]);
      for(const mat of mats)mat.uniforms.uSeconds.value=seconds;
      for(const sheet of g.userData.mistDriftSheets||[]){
        sheet.rotation.z=seconds*(sheet.userData.mistLayer?-.09:.06);
      }
      const glows=g.userData.mistVentGlows;
      if(glows){
        for(let i=0;i<glows.length;i++)glows[i].opacity=.72+.24*Math.sin(seconds*2.2+i*2.1);
      }
    }
    const p=this.state?.world,vision=this.state?.combat?.vision||p?.vision;
    const ease=1-Math.exp(-dt*5);
    if(this.scene.fog){const fog=this.scene.fog,mist=p&&vision?.inMist&&!vision.watchtowerVision;fog.near+=((mist?30+vision.radius*1.1:70)-fog.near)*ease;fog.far+=((mist?42+vision.radius*2.8:120)-fog.far)*ease;}
    if(!p||!vision){if(this.visionShroud)this.visionShroud.visible=false;return;}
    if(!this.visionShroud){
      const geo=new THREE.RingGeometry(1,14,64,8),colors=[],pos=geo.attributes.position;
      for(let i=0;i<pos.count;i++){const r=Math.hypot(pos.getX(i),pos.getY(i));colors.push(.055,.08,.085,Math.min(1,(r-1)/1.8));}
      geo.setAttribute('color',new THREE.Float32BufferAttribute(colors,4));
      this.visionShroud=new THREE.Mesh(geo,new THREE.MeshBasicMaterial({vertexColors:true,transparent:true,opacity:.06,side:THREE.DoubleSide,depthWrite:false}));
      this.visionShroud.name='visionShroud';this.visionShroud.rotation.x=-Math.PI/2;this.scene.add(this.visionShroud);
    }
    const shroud=this.visionShroud;shroud.visible=true;shroud.position.set(p.x,(p.z??0)+.12,p.y);shroud.scale.setScalar(vision.radius*.88);
    const opacity=vision.inMist&&!vision.watchtowerVision ? .48 : vision.underground ? .26 : .06;
    shroud.material.opacity+=(opacity-shroud.material.opacity)*ease;
  },
  updateMistEchoes(){
    const echoes=this.state?.combat?.mistEchoes||[],ids=new Set(echoes.map(e=>e.id));
    const p=this.state?.world;
    for(const e of echoes){let m=this.soundRipples.get(e.id);if(!m){m=new THREE.Mesh(this.geo.unitRing,new THREE.MeshBasicMaterial({color:0xdff6ff,transparent:true,opacity:.65,side:THREE.DoubleSide,depthWrite:false}));m.name='soundRipple';m.rotation.x=-Math.PI/2;this.scene.add(m);this.soundRipples.set(e.id,m);}m.userData.echo=e;m.position.set(e.x,(e.z??0)+.15,e.y);m.visible=isMistEchoVisible(e,p,this.info,this.clipValue);}
    for(const [id,m] of this.soundRipples)if(!ids.has(id)){this.scene.remove(m);m.material.dispose();this.soundRipples.delete(id);}
  },
  applyFloorView(dt){
    this.initLayerResources();const info=this.info,p=this.state?.world;if(!info||!p)return;
    const level=info.level,meta=floorMeta(level),ease=1-Math.exp(-dt*12);
    this.viewLevel+=(level-this.viewLevel)*ease;if(Math.abs(level-this.viewLevel)<.01)this.viewLevel=level;
    // 在室内、地下或建筑外扩 1.5m 范围内保持剖切激活，远离建筑后平滑恢复完整屋顶。
    const shouldClip=info.covered||info.nearStructure||level!==0;
    const clipTarget=shouldClip?this.viewLevel+CLIP_ABOVE:(this.fullClipHeight||10.5);
    this.clipValue+=(clipTarget-this.clipValue)*ease;if(Math.abs(clipTarget-this.clipValue)<.01)this.clipValue=clipTarget;
    this.clip.constant=this.clipValue;
    const cut=this.clipValue,hideBasement=level>=0&&info.stair?.from!==-4;
    for(const m of this.pitWallMeshes||[])m.visible=!info.underground&&-4<=cut-.2&&(level>-4||Boolean(info.stair));
    for(const frame of this.pitShaftFrames||[])frame.visible=level===-4&&!info.stair;
    for(const m of this.pitFloorMeshes||[])m.visible=hideBasement&&!info.underground&&cut>=-3.5;
    for(const m of this.pitBaseMeshes||[])m.visible=(!hideBasement||info.underground)&&cut>=-4.5;
    for(const m of this.chasmMeshes||[])m.visible=!info.underground&&-4<=cut-.2;
    const hiddenBelow=obj=>hideBasement&&obj.z<-2&&!this.openBasinObjects?.has(obj);
    for(const g of this.decorGroups||[])g.visible=g.userData.decor.z<=cut-.2&&!hiddenBelow(g.userData.decor);
    const clearedMists=this.state?.combat?.vision?.clearedMistIds||p.vision?.clearedMistIds;
    const clearedSet=clearedMists?.length?new Set(clearedMists):null;
    for(const g of this.mistMeshes||[])g.visible=g.userData.mistZone.z<=cut-.2&&!hiddenBelow(g.userData.mistZone)&&!clearedSet?.has(g.userData.mistZone.id);
    // 压暗：仅压暗主楼足迹下的下层空间，保持建筑外草地与露台下方目标明亮可见。
    const dimTarget=level>0?.38:info.covered&&level===0?.45:0;
    if(this.dimPlane){this.dimPlane.position.set(16,level-.06,10);this.dimPlane.material.opacity+=(dimTarget-this.dimPlane.material.opacity)*ease;this.dimPlane.visible=this.dimPlane.material.opacity>.01;}
    // 地下模式：隐藏野外，背景转暗，让“我在地下”一眼可辨。
    const cave=info.underground;
    for(const c of this.chunks.values()){
      c.group.visible=true;
      for(const mesh of c.group.children)mesh.visible=!cave;
    }
    if(this.arenaGroup)this.arenaGroup.visible=!cave;
    this.scene.background?.lerp(cave?this.caveColor:this.skyColor,ease);if(this.scene.fog&&this.scene.background)this.scene.fog.color.copy(this.scene.background);
    for(const m of this.surfaceMeshes){
      const s=m.userData.surface,low=s.zEnd!==undefined?Math.min(s.z,s.zEnd):s.z;
      m.visible=low<=cut-.2&&!(hideBasement&&s.z<-2&&s.zEnd===undefined&&!isOpenBasinSurface(s));
    }
    for(const m of this.wallMeshes){const w=m.userData.wall,sign=m.userData.sign,ramp=m.userData.ramp,edge=m.userData.edge;
      if(w){
        const wLevel=wallFloor(w),spansLevel=w.z1<level&&w.z2>level+.5;
        if(hideBasement&&wLevel===-4&&w.z2<=.5&&!this.openBasinObjects?.has(w)){m.visible=false;this.syncWallDecor(m,w.z2-w.z1);continue;}
        const isLintel=w.z1>wLevel+1.5;
        if(shouldClip&&wLevel===level&&isLintel){m.visible=false;this.syncWallDecor(m,w.z2-w.z1);continue;}
        m.visible=w.z1<=cut-.2;
        const full=w.z2-w.z1;let h=full;
        if(shouldClip&&w.kind!=='rail'&&(wLevel===level||spansLevel)&&w.z2>p.z){
          const cap=w.rect[1]>18?.92:1.80;
          h=Math.min(full,Math.max(.2,level+cap-w.z1));
        }
        m.scale.y=h;m.position.y=w.z1+h/2;this.syncWallDecor(m,h);
      }else if(sign){
        const sameView=Math.abs(sign.z-level)<.1||info.stair?.from===-4||(hideBasement&&sign.z<-2&&this.openBasinObjects?.has(sign));
        m.visible=sameView&&sign.z<=cut-.2&&!hiddenBelow(sign);
      }else if(ramp)m.visible=Math.min(ramp.z,ramp.zEnd)<=cut-.2;
      else if(edge)m.visible=edge.z<=cut-.2&&!(hideBasement&&edge.z<-2&&!isOpenBasinSurface(edge));
    }
    this.footRing?.material.color.setHex(meta.color);
    for(const m of this.soundRipples?.values()||[])m.visible=isMistEchoVisible(m.userData.echo,p,info,cut);
    for(const entry of this.dynamic.values()){
      if(entry.baseVisible!==undefined)entry.g.visible=Boolean(entry.baseVisible&&!isHiddenUndergroundSurface(entry.e,p,info));
      else if(isHiddenUndergroundSurface(entry.e,p,info))entry.g.visible=false;
      this.syncElevation(entry,p);this.syncEnemyGhost(entry,p);
    }
  }
};
}
