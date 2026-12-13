// Picking view responsibilities; scheduling remains in LayerScene.
const { isOtherFloorTargetKind, isPickableKind } = await import(import.meta.url.startsWith('file:') ? '../src/entity-kinds.mjs' : '/shared/entity-kinds.mjs');
const inspectDisks={'gale-rift':6,'mana-cluster':5.5,'brood-sac':6,'plant-pad':1.2,'wind-turbine':1.6};
/** 剖切会隐藏网格或其父组，射线本身不检查可见性。 */
function shown(node){
  for(let part=node;part;part=part.parent)if(part.visible===false)return false;
  return true;
}
export function createPickingView({THREE,visible,trace,eye,supportNear,floorOf}){
return {
  inspectAt(clientX,clientY){
    if(!this.state?.world)return null;
    const rect=this.canvasRect||this.cacheCanvasRect(),x=clientX-rect.left,y=clientY-rect.top;
    if(x<0||y<0||x>rect.width||y>rect.height)return null;
    const candidates=[];
    for(const {e,g} of this.dynamic.values()){
      const z=e.z??0;
      if(!shown(g)||e.kind==='tree'||e.kind==='rock'||z>(this.clipValue??Infinity))continue;
      const disk=inspectDisks[e.kind]&&(e.updraft?.radius??e.radius??inspectDisks[e.kind]);
      const height=e.portal?1.6:e.poiKind==='corrupt-obelisk'?1.5:e.kind==='plant-pad'?.14:.8;
      const center=this.project(e.x,e.y,z+height);
      let distance=Math.hypot(x-center.x,y-center.y),sample=null;
      if(disk){
        const base=this.project(e.x,e.y,z+.05),rx=this.project(e.x+disk,e.y,z+.05).x-base.x;
        const ry=this.project(e.x,e.y+disk,z+.05).y-base.y;
        const u=(x-base.x)/rx,v=(y-base.y)/ry;
        if(u*u+v*v<=1){
          distance=Math.min(distance,Math.hypot(x-base.x,y-base.y));
          sample=new THREE.Vector3(e.x+u*disk,z+.07,e.y+v*disk);
        }
      }
      if(distance<=32||sample)candidates.push({e,g,height,distance,sample});
    }
    if(!candidates.length)return null;
    candidates.sort((a,b)=>a.distance-b.distance);
    // 检视沿相机射线检查剖切后的遮挡物，独立于施法拾取缓存。
    const blockers=[];
    const collect=o=>{if(shown(o)&&o.isMesh&&o.material?.depthWrite&&o.material.visible!==false)blockers.push(o);};
    this.structureGroup?.traverseVisible(collect);
    for(const chunk of this.chunks?.values()||[]){
      if(chunk.group.visible)for(const child of chunk.group.children)if(child.name!=='groundDetails')collect(child);
    }
    const ray=this.inspectRay??=new THREE.Raycaster(),ndc=new THREE.Vector3();
    const exposed=(point,group)=>{
      ndc.copy(point).project(this.camera);ray.setFromCamera(ndc,this.camera);
      ray.far=ray.ray.origin.distanceTo(point)-.04;
      const blocked=ray.intersectObjects(blockers,false).some(hit=>{
        const planes=hit.object.material.clippingPlanes;
        return !planes?.some(plane=>plane.distanceToPoint(hit.point)<0);
      });
      if(blocked)return false;
      for(const {g} of candidates){
        if(g===group)continue;
        const hits=ray.intersectObject(g,true);
        if(hits.some(({object,face})=>{
          const mat=Array.isArray(object.material)?object.material[face?.materialIndex]:object.material;
          if(!mat?.visible||mat.transparent||!mat.depthWrite)return false;
          for(let part=object;part!==g;part=part.parent)if(!part.visible)return false;
          return true;
        }))return false;
      }
      return true;
    };
    for(const {e,g,height,sample} of candidates){
      if(sample&&exposed(sample,g))return e;
      const point=new THREE.Vector3(e.x,(e.z??0)+height,e.y);
      if(exposed(point,g))return e;
      if(height>.2){
        point.y+=e.kind==='crate'||e.kind==='brood-sac' ? .14 : .65;
        if(exposed(point,g))return e;
      }
    }
    return null;
  },
  otherFloorTargets(){
    const p=this.state?.world;if(!p||!this.info)return [];const out=[];
    for(const entry of this.dynamic.values()){const e=entry.e;if(!entry.g.visible||e.hp<=0||!isOtherFloorTargetKind(e.kind))continue;const lv=floorOf(e.z??0);if(lv===this.info.level)continue;out.push({e,level:lv,up:lv>this.info.level,screen:this.project(e.x,e.y,(e.z??0)+1.9)});}
    return out;
  },
  meleeAim(clientX,clientY){
    return this.ground(clientX,clientY,true);
  },
  ground(clientX,clientY,melee=this.canvas?.meleeIntent===true){
    this.blockedAim=null;
    if(!this.state?.world)return null;
    const p=this.state.world,now=performance.now();
    const cacheKey=`${melee},${Math.round(clientX)},${Math.round(clientY)},${p.x},${p.y},${p.z},${p.surfaceId},${this.clipValue},${this.zoom},${this.pickRevision||0},${this.camera.position.x},${this.camera.position.y},${this.camera.position.z}`;
    if(cacheKey===this.cachedGroundKey&&now-this.cachedGroundAt<32){this.blockedAim=this.cachedBlockedAim;return this.cachedGround;}
    const saveCache=result=>{this.cachedGround=result;this.cachedBlockedAim=this.blockedAim;this.cachedGroundKey=cacheKey;this.cachedGroundAt=now;return result;};
    const rect=this.canvasRect||this.cacheCanvasRect();this.ray.setFromCamera(new THREE.Vector2((clientX-rect.left)/rect.width*2-1,1-(clientY-rect.top)/rect.height*2),this.camera);
    const recordBlock=hit=>{if(!hit||this.blockedAim)return;this.blockedAim={x:hit.x,y:hit.y,z:hit.z,reason:hit.kind==='wall'?'墙体':'楼板'};};
    // 可见角色优先于其所在楼板；拾取永远不包含被剖切掉的楼层。
    const candidates=[];let blockedEntityHit=null;
    for(const entry of this.dynamic.values()){const e=entry.e;if(!entry.g.visible||e.hp<=0||!(isPickableKind(e.kind)||e.poiKind||e.portal))continue;const screen=this.project(e.x,e.y,(e.z??0)+(e.portal?1.6:.8));const d=Math.hypot(screen.x-(clientX-rect.left),screen.y-(clientY-rect.top));if(d>=23)continue;
      if(visible(this.state.space,p,e))candidates.push({e,d});
      else if(!blockedEntityHit)blockedEntityHit=trace(this.state.space,eye(p),eye(e));
    }
    if(candidates.length){candidates.sort((a,b)=>a.d-b.d);return saveCache({...candidates[0].e});}
    if(blockedEntityHit)recordBlock(blockedEntityHit);
    const hits=this.ray.intersectObjects(this.surfaceMeshes.filter(m=>m.visible&&m.userData.surface.walkable));
    for(const hit of hits){const s=hit.object.userData.surface,at={x:hit.point.x,y:hit.point.z,z:hit.point.y-.015,surfaceId:s.id,layer:s.layer};const block=trace(this.state.space,eye(p),{...at,z:at.z+.12});if(!block)return saveCache(at);recordBlock(block);}
    this.plane.constant=0;const v=new THREE.Vector3();if(this.ray.ray.intersectPlane(this.plane,v)){const s=supportNear(this.state.space,v.x,v.z,0,'terrain');if(s&&Math.abs(s.height)<.1){const at={x:v.x,y:v.z,z:s.height,surfaceId:s.id,layer:s.layer};const block=trace(this.state.space,eye(p),eye(at));if(!block)return saveCache(at);recordBlock(block);}}
    if(!melee)return saveCache(null);
    // 墙体和楼板仍会阻挡施法，挥剑只需玩家脚下平面上的方向。
    const plane=this.plane.clone();
    plane.constant=-(p.z??0);
    if(!this.ray.ray.intersectPlane(plane,v)){
      const feet=this.project(p.x,p.y,p.z??0);
      const dx=clientX-rect.left-feet.x,dy=clientY-rect.top-feet.y;
      const length=Math.hypot(dx,dy);
      v.x=p.x+(length?dx/length:(p.aimX??1));
      v.z=p.y+(length?dy/length:(p.aimY??0));
    }
    return saveCache({x:v.x,y:v.z,z:p.z??0,surfaceId:p.surfaceId,aimOnly:true});
  }
};
}
