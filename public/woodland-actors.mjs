import * as THREE from './vendor/three/three.module.js';

export function createContactShadow(){
  const n=96,data=new Uint8Array(n*n*4);
  for(let j=0;j<n;j++)for(let i=0;i<n;i++){
    const x=(i+.5)/n*2-1,y=(j+.5)/n*2-1,at=(j*n+i)*4,r2=x*x+y*y;
    const inner=Math.max(0,Math.exp(-10.5*r2)-.02);
    const outer=Math.max(0,Math.exp(-2.85*r2)-.055);
    const aIn=.72*inner,aOut=.38*outer,alpha=aIn+aOut*(1-aIn);
    const wIn=alpha>1e-4?aIn/alpha:0;
    data[at]=Math.round(14*wIn+31*(1-wIn));
    data[at+1]=Math.round(23*wIn+57*(1-wIn));
    data[at+2]=Math.round(24*wIn+60*(1-wIn));
    data[at+3]=Math.round(Math.min(1,alpha)*255);
  }
  const texture=new THREE.DataTexture(data,n,n);texture.magFilter=texture.minFilter=THREE.LinearFilter;texture.needsUpdate=true;
  const material=new THREE.MeshBasicMaterial({map:texture,color:0xffffff,transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-1});
  const geo=new THREE.PlaneGeometry(2.25,1.52);geo.rotateX(-Math.PI/2);
  return {attach(root,scale=1){
    const shadow=new THREE.Mesh(geo,material);
    shadow.name='actorContact';shadow.scale.setScalar(scale);
    shadow.position.set(.09,.026,-.07);shadow.renderOrder=1;root.add(shadow);
  },dispose(){texture.dispose();material.dispose();geo.dispose();}};
}

// Shared relative blend shapes are computed once on each decoded S1 mesh. The GLB
// quantizes object-space positions to normalized shorts; attribute getters return
// decoded units. Offsets are measured against that mesh's decoded local height.
const readyGeometry=new WeakSet();
const actorPoses=new WeakMap();
const profiles={
  hero:{pace:10.5,step:.143,arm:.105,brace:.07},
  companion:{pace:9.4,step:.113,arm:.084,brace:.06},
  rusher:{pace:13.0,step:.17,arm:.12,brace:.15},
  ranger:{pace:8.1,step:.09,arm:.085,brace:.105},
  elite:{pace:6.9,step:.103,arm:.077,brace:.165},
  defector:{pace:10.2,step:.136,arm:.092,brace:.105},
};
const smooth=(a,b,x)=>THREE.MathUtils.smoothstep(x,a,b);
const capeRole=role=>role==='hero'||role==='companion'||role==='defector';

function addPoseTargets(geo,role,isGear){
  if(readyGeometry.has(geo)||geo.morphAttributes.position?.length)return;
  const p=geo.getAttribute('position');
  if(!p)return;
  geo.computeBoundingBox();
  const box=geo.boundingBox, height=box.max.y-box.min.y, width=box.max.x-box.min.x;
  if(height<.001||width<.001)return;
  const center=(box.min.x+box.max.x)*.5, style=profiles[role];
  const names=['woodland-left','woodland-right','woodland-ready'];
  const deltas=names.map(()=>new Float32Array(p.count*3));
  for(let i=0;i<p.count;i++){
    const y=(p.getY(i)-box.min.y)/height, x=(p.getX(i)-center)/(width*.5);
    const side=Math.tanh(x*5), outer=smooth(.18,.67,Math.abs(x));
    const foot=(1-smooth(.015,.52,y))*(.34+.66*outer);
    const shoulder=smooth(.39,.64,y)*(1-smooth(.85,1,y));
    const arm=shoulder*outer, upper=smooth(.32,.83,y);
    for(let k=0;k<2;k++){
      const stridingSide=(k===0?1:-1)*side, j=i*3;
      if(isGear){
        // Roots stay fixed to their mount. The cape hem flares and twists, the
        // ranged stave rocks with the draw arm, rigid horns remain aligned.
        if(capeRole(role)){
          const hem=(1-y)**1.7;
          deltas[k][j]=height*hem*(k===0?.115:-.115);
          deltas[k][j+1]=height*.038*hem*(.55+.45*stridingSide);
          deltas[k][j+2]=-height*hem*(.14+.055*stridingSide);
        }else if(role==='ranger'){
          deltas[k][j+2]=-height*style.arm*.53*stridingSide;
        }
      }else{
        deltas[k][j]=height*.019*upper*(k===0?1:-1);
        deltas[k][j+1]=height*(.067*foot*Math.max(0,stridingSide)-.012*upper);
        deltas[k][j+2]=height*stridingSide*(style.step*foot-style.arm*arm);
      }
    }
    const j=i*3;
    if(isGear){
      const trim=capeRole(role)?1-y:1;
      deltas[2][j+1]=-height*style.brace*.26*trim;
      deltas[2][j+2]=height*(role==='ranger'?-.13:role==='rusher'?.09:-.075)*trim;
    }else{
      deltas[2][j]=height*style.brace*.13*arm*side;
      deltas[2][j+1]=-height*style.brace*upper*.53;
      deltas[2][j+2]=height*style.brace*(role==='ranger'?-1:1)*(upper+.43*arm);
    }
  }
  geo.morphTargetsRelative=true;
  geo.morphAttributes.position=deltas.map((data,i)=>{
    const target=new THREE.Float32BufferAttribute(data,3);target.name=names[i];return target;
  });
  geo.computeBoundingSphere();
  readyGeometry.add(geo);
}

export function prepareWoodlandPose(template,role){
  if(!profiles[role]||!template.getObjectByName('WoodlandEquipment'))return;
  template.traverse(mesh=>{
    if(!mesh.isMesh)return;
    addPoseTargets(mesh.geometry,role,mesh.name==='WoodlandEquipment');
    if(!mesh.morphTargetDictionary?.['woodland-right'])mesh.updateMorphTargets();
  });
}

export function bindWoodlandPose(body,instance,role){
  const channels=[];
  instance.traverse(mesh=>{
    if(mesh.morphTargetDictionary?.['woodland-right']!==undefined)channels.push(mesh.morphTargetInfluences);
  });
  if(channels.length)actorPoses.set(body,{channels,profile:profiles[role],walk:0,ready:0});
}

export function linkGhostPose(source,ghost){
  source.traverse(mesh=>{
    if(!mesh.morphTargetInfluences||!mesh.name)return;
    const copy=ghost.getObjectByName(mesh.name);
    if(copy?.isMesh)copy.morphTargetInfluences=mesh.morphTargetInfluences;
  });
}

export function animateWoodlandEquipment(body,moving,seconds,dt,phase=0,readiness=0){
  const pose=actorPoses.get(body);
  if(!pose||dt<=0)return;
  const blend=1-Math.exp(-dt*17);
  pose.walk+=((moving?1:0)-pose.walk)*blend;
  pose.ready+=(readiness-pose.ready)*blend;
  const beat=Math.sin(seconds*pose.profile.pace+phase);
  const left=Math.max(0,beat)*pose.walk, right=Math.max(0,-beat)*pose.walk;
  // A slow chest breath is visible at rest without rocking the feet or world pose.
  const breathe=(1-pose.walk)*(.05+.04*Math.sin(seconds*2.1+phase));
  for(const weights of pose.channels){
    weights[0]=left;weights[1]=right;weights[2]=Math.max(breathe,pose.ready);
  }
}
