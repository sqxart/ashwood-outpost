import { woodlandMist } from './woodland-mist.mjs';
import { syncOrganAttachments } from './model-loader.mjs';
// Visibility view responsibilities; scheduling remains in LayerScene.
const { isGhostableKind, isEnemyKind } = await import(import.meta.url.startsWith('file:') ? '../src/entity-kinds.mjs' : '/shared/entity-kinds.mjs');
const {moveOnSurfaces} = await import(import.meta.url.startsWith('file:') ? '../src/space.mjs' : '/shared/space.mjs');

/** 仅修改独享副本，原地提亮中的实例材质按受击前的自发光值复制。 */
function ghostMaterial(original,opacity){
  const material=original.clone(),saved=original.userData._vfxSavedEmissive;
  if(saved){
    material.emissive.setHex(saved.hex);material.emissiveIntensity=saved.intensity;
    delete material.userData._vfxSavedEmissive;
  }
  material.userData.ghostFaded=true;
  material.transparent=true;material.opacity=opacity;material.depthWrite=false;
  return material;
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
return {
  isEnemyKind, isOpenBasinSurface,
  syncActorMotion, animateActorMotion,
  buildMistZone(mist){
    const g=new THREE.Group(),r=mist.rect,width=r[2]-r[0],depth=r[3]-r[1];g.userData.mistZone=mist;
    g.position.set((r[0]+r[2])/2,mist.z,(r[1]+r[3])/2);
    const mats=[];
    const danger=Boolean(mist.corrosive);
    for(const [layer,yOffset,opacity] of [[0,.28,.34],[1,.88,.22]]){
      const mat=this.softwareRenderer
        ? new THREE.MeshBasicMaterial({color:danger?0xb783d4:0xcce2dc,transparent:true,opacity,side:THREE.DoubleSide,depthWrite:false,clippingPlanes:[this.clip]})
        : woodlandMist(THREE,mist,width,depth,this.clip,layer);
      const sheet=new THREE.Mesh(this.geo.mistPlane,mat);
      sheet.rotation.x=-Math.PI/2;sheet.position.y=yOffset;sheet.scale.set(width,depth,1);
      g.add(sheet);
      if(mat.isShaderMaterial)mats.push(mat);
    }
    if(mats.length){g.userData.mistMaterial=mats[0];g.userData.mistMaterials=mats;}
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
  syncEnemyGhost(entry,p){
    const e=entry.e;
    if(['tree','rock','decal','ground-decal'].includes(e.kind))return;
    const faded=Boolean(p&&(e.z??0)>(p.z??0)+2&&(e.z??0)>(this.clipValue??10.5)-.2);
    // 同层敌人占大多数，从未虚化时无需每帧遍历整棵 GLB。
    if(!faded&&!entry.ghostOpacity)return;
    const opacity = isGhostableKind(e.kind) || e.kind === 'companion' ? .32 : .25;
    entry.g.traverse(o=>{
      if(!o.isMesh||o===entry.g.userData.dewGroundHalo||o.name==='actorContact')return;
      const data=o.userData;
      if(faded){
        if(!data.ghostMaterials){
          const original=data.vfxFlashing?(data.vfxOrigMaterial||o.material):o.material;
          data.sharedMaterial=original;
          data.ghostMaterials=Array.isArray(original)?original.map(m=>ghostMaterial(m,opacity)):ghostMaterial(original,opacity);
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
  },
  removeDynamic(entry){
    entry.g.userData.modelDisposed=true;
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
    for(const e of echoes){let m=this.soundRipples.get(e.id);if(!m){m=new THREE.Mesh(this.geo.unitRing,new THREE.MeshBasicMaterial({color:0xdff6ff,transparent:true,opacity:.65,side:THREE.DoubleSide,depthWrite:false}));m.name='soundRipple';m.rotation.x=-Math.PI/2;this.scene.add(m);this.soundRipples.set(e.id,m);}m.userData.echo=e;m.position.set(e.x,(e.z??0)+.15,e.y);}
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
    for(const entry of this.dynamic.values()){this.syncElevation(entry,p);this.syncEnemyGhost(entry,p);}
  }
};
}
