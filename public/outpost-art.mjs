import { woodlandLightGLSL } from './forest-light.mjs';
// Static set dressing is batched per structure, so a hundred fern fronds or masonry
// joints do not become a hundred scene objects. All coordinates use Three's Y-up axes.
const PI = Math.PI;
const WHITE = Object.freeze({r:1,g:1,b:1});
const STONE = [0x78847c, 0x949b89, 0x828a79, 0x69786f, 0xa3a492];
const ROCK = [0x717e74, 0x99a18b, 0x58695f, 0x849180];
const BARK = [0x655344, 0x4b4539, 0x736453];
const MOSS = [0x526747, 0x74885b, 0x617a4a];
const TIMBER = [0x766146, 0x614f3b, 0x887150, 0x675544];
const SWATCHES = {
  T1: [0xc18a3d, 0x594f35], T2: [0x538d89, 0x335351],
  T3: [0xb28a48, 0x3c5150], T4: [0x719455, 0x405638], T5: [0x907198, 0x494352],
  skybridge: [0x68a9a6, 0x365858], aqueduct: [0x718e5e, 0x394d38],
  observatory: [0x847a9c, 0x484452], outpost: [0xbd8c44, 0x505341]
};

function randomAt(x,z,salt) {
  let state = (Math.imul(Math.round(x*67),73856093) ^ Math.imul(Math.round(z*53),19349663) ^ salt) >>> 0;
  return () => {state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};
}

function triangleGeometry(THREE, triangles) {
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(triangles.flat(2),3));
  geometry.computeVertexNormals();
  return geometry;
}

function templates(THREE) {
  // Four rings make distinct chamfered edges/corners visible even at play distance.
  const footprint=[[-.38,-.5],[.38,-.5],[.5,-.38],[.5,.38],[.38,.5],[-.38,.5],[-.5,.38],[-.5,-.38]];
  const rings=[[-.5,.87],[-.38,1],[.35,1],[.5,.86]].map(([y,s])=>footprint.map(([x,z])=>[x*s,y,z*s]));
  const faces=[];
  for(let j=0;j<8;j++){
    const k=(j+1)%8;
    faces.push([[0,.5,0],rings[3][k],rings[3][j]],[[0,-.5,0],rings[0][j],rings[0][k]]);
    for(let i=0;i<3;i++)faces.push([rings[i][j],rings[i+1][j],rings[i+1][k]],[rings[i][j],rings[i+1][k],rings[i][k]]);
  }
  return {
    brick:triangleGeometry(THREE,faces), box:new THREE.BoxGeometry(1,1,1),
    log:new THREE.CylinderGeometry(.40,.5,1,8), rock:new THREE.DodecahedronGeometry(.55,0),
    spike:new THREE.ConeGeometry(.5,1,5)
  };
}

function textureFor(THREE, cache, file, repeat=false) {
  if(typeof document==='undefined'||typeof Image==='undefined')return null;
  if(!cache.has(file)){
    const t=new THREE.TextureLoader().load('/assets/night-art/'+file+'.webp');
    t.colorSpace=THREE.SRGBColorSpace;
    if(repeat)t.wrapS=t.wrapT=THREE.RepeatWrapping;
    t.anisotropy=2;
    cache.set(file,t);
  }
  return cache.get(file);
}

export function nightArtResources(THREE, view) {
  if(view.nightResources)return view.nightResources;
  const textures=new Map(), materials=new Map();
  const create=(key,clipped)=>{
    const alpha=key==='foliage';
    if(key==='contact')return new THREE.MeshBasicMaterial({vertexColors:true,transparent:true,depthWrite:false,side:THREE.DoubleSide,clippingPlanes:clipped?[view.clip]:null});
    const mat=new THREE.MeshStandardMaterial({
      roughness:key==='metal'?.68:.93,metalness:key==='metal'?.35:0,
      vertexColors:true,side:THREE.DoubleSide,clippingPlanes:clipped?[view.clip]:null
    });
    if(alpha){
      mat.alphaTest=.48;
      mat.map=textureFor(THREE,textures,'architecture-foliage');
    }else if(key==='wood'||key==='masonry'){
      mat.map=textureFor(THREE,textures,key,true);
    }
    return mat;
  };
  view.nightResources={
    shapes:templates(THREE),textures,materials,
    material(key,clipped){const id=key+(clipped?':cut':'');if(!materials.has(id))materials.set(id,create(key,clipped));return materials.get(id);}
  };
  return view.nightResources;
}

export function nightTexture(THREE, view, file, repeat = true) {
  if (view?.softwareRenderer) return null;
  return textureFor(THREE, nightArtResources(THREE, view).textures, file, repeat);
}

export function buildingSurface(THREE,view,kind,theme) {
  const mineral=theme==='T2'||theme==='aqueduct';
  const plain=kind==='pitFloor'?0x3b4d4f:kind==='wall'?0x778176:kind==='roof'?0x655b49:mineral?0x708682:0x969988;
  if(view?.softwareRenderer)return new THREE.MeshStandardMaterial({color:plain,roughness:.94,clippingPlanes:[view.clip],side:THREE.DoubleSide});
  const art=nightArtResources(THREE,view);
  const id='surface:'+kind+':'+theme;
  if(art.materials.has(id))return art.materials.get(id);
  const tint=kind==='pitFloor'?0x455858:kind==='roof'?0xb7b0a1:theme==='T5'?0xbcb3ca:mineral?0xb3c8c5:0xd6d4bf;
  const map=textureFor(THREE,art.textures,kind==='wall'?'masonry':kind==='roof'?'wood':'flagstone',true);
  const mat=new THREE.MeshStandardMaterial({color:map?tint:plain,map,roughness:.94,clippingPlanes:[view.clip],side:THREE.DoubleSide});
  if(map){
    // Original wall cubes are stretched to their collision rectangle. Sample in
    // metres instead, to keep the masonry courses consistent on a 1m or 20m wall.
    mat.onBeforeCompile=shader=>{
      shader.vertexShader=shader.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vSurfaceWorld;').replace('#include <uv_vertex>',`#include <uv_vertex>
#ifdef USE_MAP
      vec3 stoneP=(modelMatrix*vec4(position,1.0)).xyz;
      vSurfaceWorld=stoneP;
      vec3 stoneN=abs(normalize(mat3(modelMatrix)*normal));
      vMapUv=(stoneN.y>0.7?stoneP.xz:stoneN.x>stoneN.z?vec2(stoneP.z,stoneP.y):stoneP.xy)*0.35;
#endif`);
      const canopy=view.terrainMaterial?.userData?.canopyLight;
      if(canopy){
        shader.uniforms.uCanopyLight={value:canopy};
        shader.fragmentShader=shader.fragmentShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vSurfaceWorld;\n'+woodlandLightGLSL)
          .replace('#include <map_fragment>', '#include <map_fragment>\ndiffuseColor.rgb *= woodlandLight(vSurfaceWorld);');
      }
    };
    mat.customProgramCacheKey=()=> 'ashwood-surface-metres-canopy-2';
  }
  art.materials.set(id,mat);return mat;
}

class Scenery {
  constructor(THREE,resources,group,clipped){
    this.T=THREE;this.r=resources;this.group=group;this.clipped=clipped;
    this.batches=new Map();this.obj=new THREE.Object3D();this.normalMatrix=new THREE.Matrix3();
    this.v=new THREE.Vector3();this.n=new THREE.Vector3();this.c=new THREE.Color();
  }
  batch(kind){
    if(!this.batches.has(kind))this.batches.set(kind,{p:[],n:[],c:[],uv:[]});
    return this.batches.get(kind);
  }
  solid(shape,material,color,x,y,z,sx,sy,sz,rx=0,ry=0,rz=0){
    const object=this.obj;object.position.set(x,y,z);object.scale.set(sx,sy,sz);object.rotation.set(rx,ry,rz,'YXZ');object.updateMatrix();
    this.stamp(this.r.shapes[shape],color,material);
  }
  stamp(geo,color,material){
    const dst=this.batch(material),position=geo.attributes.position,normal=geo.attributes.normal;
    const matrix=this.obj.matrix,nm=this.normalMatrix.getNormalMatrix(matrix);this.c.setHex(color);
    if(material==='wood'||material==='masonry')this.c.lerp(WHITE,material==='wood'?.47:.32);
    const count=geo.index?geo.index.count:position.count;
    for(let i=0;i<count;i++){
      const j=geo.index?geo.index.getX(i):i;
      const p=this.v.fromBufferAttribute(position,j).applyMatrix4(matrix),n=this.n.fromBufferAttribute(normal,j).applyMatrix3(nm).normalize();
      dst.p.push(p.x,p.y,p.z);dst.n.push(n.x,n.y,n.z);dst.c.push(this.c.r,this.c.g,this.c.b);
      if(Math.abs(n.y)>.65)dst.uv.push(p.x*.32,p.z*.32);else dst.uv.push((Math.abs(n.x)>Math.abs(n.z)?p.z:p.x)*.32,p.y*.32);
    }
  }
  beam(start,end,width,depth,color,round=false){
    const a=new this.T.Vector3(...start),b=new this.T.Vector3(...end),dir=b.clone().sub(a),length=dir.length();
    if(length<.001)return;
    const o=this.obj;o.position.copy(a).lerp(b,.5);o.scale.set(width,length,depth);
    o.quaternion.setFromUnitVectors(new this.T.Vector3(0,1,0),dir.normalize());o.updateMatrix();
    this.stamp(round?this.r.shapes.log:this.r.shapes.box,color,'wood');
  }
  face(vertices,color,kind,uv=null){
    const dst=this.batch(kind);this.c.setHex(color);
    const a=new this.T.Vector3(...vertices[0]),b=new this.T.Vector3(...vertices[1]),c=new this.T.Vector3(...vertices[2]);
    const n=b.sub(a).cross(c.sub(a)).normalize();
    if(kind==='masonry'||kind==='wood')this.c.lerp(WHITE,kind==='wood'?.47:.32);
    for(let i=0;i<vertices.length;i++){const v=vertices[i];dst.p.push(...v);dst.n.push(n.x,n.y,n.z);dst.c.push(this.c.r,this.c.g,this.c.b);dst.uv.push(...(uv?uv[i]:Math.abs(n.y)>.65?[v[0]*.3,v[2]*.3]:[Math.abs(n.x)>Math.abs(n.z)?v[2]*.3:v[0]*.3,v[1]*.3]));}
  }
  contact(x,y,z,rx,rz,strength,angle=0){
    const d=this.batch('contact'),n=13,c=Math.cos(angle),s=Math.sin(angle),coords=[[x,y,z,1]];
    for(const [size,alpha] of [[.53,.69],[1,0]])for(let i=0;i<n;i++){
      const a=i*2*PI/n,r=size*(.94+.08*Math.sin(5*a+angle));
      const dx=rx*r*Math.cos(a),dz=rz*r*Math.sin(a);
      coords.push([x+dx*c-dz*s,y,z+dz*c+dx*s,alpha]);
    }
    const tri=(a,b,c)=>{for(const j of [a,b,c]){const [x,y,z,opacity]=coords[j];d.p.push(x,y,z);d.n.push(0,1,0);d.uv.push(0,0);d.c.push(.035,.045,.027,opacity*strength);}};
    for(let i=0;i<n;i++){
      const a=1+i,b=1+(i+1)%n;tri(0,b,a);tri(a,b,b+n);tri(a,b+n,a+n);
    }
  }
  // Cutouts are shaped in depth, anchored off-centre and only used for foliage
  // and loose hillside debris. Actual trunks, masonry and lookout timbers remain 3D.
  plant(cell,x,y,z,w,h,angle,tint=0xffffff,lean=.42,mirror=false){
    const along=[Math.cos(angle)*w/2,0,Math.sin(angle)*w/2],back=[Math.sin(angle)*lean*h,h,-Math.cos(angle)*lean*h];
    const at=(s,t)=>[x+along[0]*s+back[0]*t,y+back[1]*t,z+along[2]*s+back[2]*t-.06*h*(1-s*s)];
    const col=cell%2,row=Math.floor(cell/2),margin=.004;
    const uv=(s,t)=>[col*.5+margin+(mirror?1-s:s)*(.5-2*margin),(1-row)*.5+margin+t*(.5-2*margin)];
    for(const [left,right] of [[-1,0],[0,1]]){
      const l=(left+1)/2,r=(right+1)/2;
      this.face([at(left,0),at(right,0),at(right,1)],tint,'foliage',[uv(l,0),uv(r,0),uv(r,1)]);
      this.face([at(left,0),at(right,1),at(left,1)],tint,'foliage',[uv(l,0),uv(r,1),uv(l,1)]);
    }
  }
  finish(){
    for(const [kind,d] of this.batches){
      const g=new this.T.BufferGeometry();
      for(const [attr,values,size] of [['position',d.p,3],['normal',d.n,3],['color',d.c,kind==='contact'?4:3],['uv',d.uv,2]])g.setAttribute(attr,new this.T.Float32BufferAttribute(values,size));
      g.computeBoundingSphere();
      const mesh=new this.T.Mesh(g,this.r.material(kind,this.clipped));mesh.name='outpost-art-'+kind;this.group.add(mesh);
    }
    this.batches.clear();
  }
}

function masonry(b,x,y,z,w,h,d,color,tilt=0,twist=0){
  b.solid('brick','masonry',color,x,y,z,w,h,d,tilt,twist,0);
}
function wood(b,x,y,z,w,h,d,color,rx=0,ry=0,rz=0){
  b.solid('box','wood',color,x,y,z,w,h,d,rx,ry,rz);
}
function stoneStrip(b,x,z,left,right,base,random,rows){
  const length=right-left,unit=.92;
  for(let row=0;row<rows;row++){
    let start=left;let n=0;
    while(start<right-.12){
      const w=Math.min(right-start,unit*(.75+random()*.58)*(n===0&&row%2?.58:1));
      const centre=start+w/2,edge=Math.min(centre-left,right-centre);
      if(row<rows-1||edge>.48&&random()>.17){
        const h=.36+random()*.04;
        masonry(b,x+centre,base+.19+row*.38,z+(random()-.5)*.07,w+.025,h,.61+random()*.10,STONE[Math.floor(random()*STONE.length)],(random()-.5)*.035,(random()-.5)*.06);
        if(row===rows-1&&random()>.62)b.solid('rock','plain',MOSS[row%3],x+centre,base+.39+row*.38,z,w*.78,.09,.48,0,0,0);
      }
      start+=Math.max(.1,w);n++;
    }
  }
}

function pennant(b,x,y,z,width,height,main,reverse=false){
  // The split hem and painted double chevron survive the far camera.
  const spread=reverse?-1:1;
  const at=(u,t,offset=0)=>[x+u*width*spread,y-t*height,z+Math.sin(u*5+t*2)*.10+t*.18+offset];
  const cols=6;
  for(let i=0;i<cols;i++){
    const u=i/cols-.5,v=(i+1)/cols-.5;
    const tip=s=>.87+.13*Math.abs(Math.sin(s*5.2));
    const c=i%3===0?main[1]:main[0];
    b.face([at(u,0),at(u,tip(u)),at(v,tip(v))],c,'plain');
    b.face([at(u,0),at(v,tip(v)),at(v,0)],c,'plain');
  }
  for(const t of [.34,.49]){
    for(const s of [-1,1]){
      b.face([at(0,t+.14,.012),at(.29*s,t,.012),at(.29*s,t+.065,.012)],0xe4c681,'plain');
      b.face([at(0,t+.14,.012),at(.29*s,t+.065,.012),at(0,t+.2,.012)],0xe4c681,'plain');
    }
  }
  b.beam([x-width*.6,y+.07,z],[x+width*.6,y+.07,z],.105,.105,TIMBER[0],true);
}

function arch(b,x,z,y,swatch){
  for(const side of [-1,1]){
    for(let i=0;i<5;i++)masonry(b,x+side*2.39,y+.22+i*.42,z,1.02+(i===0?.25:0),.45,.92,STONE[(i+(side+1))%5],0,side*.025*(i%2));
    masonry(b,x+side*2.39,y+2.22,z,1.25,.23,1.16,STONE[1]);
    pennant(b,x+side*3.17,y+2.13,z+.43,.86,1.55,swatch,side<0);
  }
  // Individual tapered voussoirs follow the opening instead of floating boxes.
  const n=11;
  for(let i=0;i<n;i++){
    const a=i*PI/n+.008,beta=(i+1)*PI/n-.008,isKey=i===Math.floor(n/2);
    const outer=isKey?3.07:2.91,depth=isKey?.59:.49;
    const p=(theta,r,d)=>[x+Math.cos(theta)*r,y+2.13+Math.sin(theta)*r*.67,z+d];
    const vertices=[p(a,2.06,-depth),p(beta,2.06,-depth),p(beta,outer,-depth),p(a,outer,-depth),p(a,2.06,depth),p(beta,2.06,depth),p(beta,outer,depth),p(a,outer,depth)];
    const faces=[[0,1,2,3],[4,7,6,5],[0,4,5,1],[3,2,6,7],[0,3,7,4],[1,5,6,2]];
    for(const [a0,a1,a2,a3] of faces){
      const c=isKey?0xbab7a0:STONE[(i+2)%5];b.face([vertices[a0],vertices[a1],vertices[a2]],c,'masonry');b.face([vertices[a0],vertices[a2],vertices[a3]],c,'masonry');
    }
  }
}

function lookout(b,x,z,base,swatch){
  const y=base,w=2.6,d=1.85;
  for(const dx of [-1.05,1.05])for(const dz of [-.67,.67])wood(b,x+dx,y+1.49,z+dz,.23,2.98,.24,TIMBER[0],0,0,dx*.025);
  for(const dx of [-1,1])b.beam([x+dx*1.05,y+.3,z+.69],[x-dx*.95,y+2.82,z+.69],.15,.13,TIMBER[2]);
  for(let i=0;i<7;i++)wood(b,x-w/2+(i+.5)*w/7,y+3.04,z,w/7-.015,.21,d,TIMBER[i%4]);
  for(const dx of [-1.22,1.22])for(const dz of [-.78,.78])wood(b,x+dx,y+3.85,z+dz,.14,1.64,.14,TIMBER[1]);
  for(const dz of [-.8,.8])wood(b,x,y+3.55,z+dz,2.6,.15,.16,TIMBER[2]);
  for(let i=0;i<10;i++){
    const dx=(i-4.5)*.31;
    const eave=4.45+(1-Math.abs(dx)/1.5)*.57;
    wood(b,x+dx,y+eave,z,.34,.085,2.25,TIMBER[(i+1)%4],-.035,0,-Math.sign(dx)*.35);
  }
  pennant(b,x+.44,y+3.53,z+.86,.88,1.12,swatch);
}

function cluster(b,x,z,base,r,random,large=false){
  b.contact(x,base+.055,z,r*1.43,r*.92,large?.49:.34,random()*PI);
  const n=large?8:4;
  for(let i=0;i<n;i++){
    const a=random()*PI*2,range=(.18+random()*.82)*r,s=(.13+random()*.23)*r;
    const xx=x+Math.cos(a)*range,zz=z+Math.sin(a)*range;
    b.solid('rock','masonry',ROCK[i%4],xx,base+s*.23,zz,s*1.6,s*.8,s*1.18,random()*.23,random()*5,random()*.18);
    if(i%3===0)b.solid('rock','plain',MOSS[(i/3)%3],xx,base+s*.43,zz,s*1.18,s*.28,s*.91,0,a,0);
  }
  const count=large?16:7;
  for(let i=0;i<count;i++){
    const a=random()*2*PI,t=random()*r;
    const h=(.34+random()*.53)*Math.min(1.8,r);
    b.plant(i%3===0?3:0,x+Math.cos(a)*t,base+.015,z+Math.sin(a)*t,h*(1.1+random()*.55),h,(random()-.5)*1.8,i%3===0?0xc8d6b6:0x9db29c,.45,random()>.5);
  }
  if(large)b.plant(2,x,base+.03,z,r*1.3,r*.68,random()*.7-.35,0xc7d0bd,.35,random()>.5);
}

function tree(b,x,z,base,scale,random){
  const at=(dx,dy,dz)=>[x+dx*scale,base+dy*scale,z+dz*scale];
  const trunk=at(.35,2.4,-.22),fork=at(-.05,3.95,-.41);
  b.beam(at(0,0,0),trunk,.78*scale,.7*scale,BARK[0],true);
  b.beam(trunk,fork,.56*scale,.5*scale,BARK[2],true);
  for(let i=0;i<6;i++){
    const a=i*PI/3+random()*.37,dx=Math.cos(a),dz=Math.sin(a),length=1.25+random()*.75;
    b.beam(at(dx*length,.035,dz*length),at(dx*.28,.6,dz*.28),.26*scale,.22*scale,BARK[i%3],true);
    const mid=at(dx*1.18,3.45+random()*.9,dz*.95),tip=at(dx*2.12,4.65+random()*.86,dz*1.87);
    b.beam(i%2?fork:trunk,mid,.3*scale,.25*scale,BARK[i%3],true);
    b.beam(mid,tip,.18*scale,.13*scale,BARK[(i+1)%3],true);
    for(let j=0;j<4;j++){
      const w=scale*(1.8+random()*1.22);
      const xx=tip[0]+(random()-.5)*1.7*scale,zz=tip[2]+(random()-.5)*1.5*scale;
      b.plant(1,xx,tip[1]-.65*scale+(j%2)*.42*scale,zz,w,w*.84,(random()-.5)*1.7,[0x667f71,0x78917b,0x9aab82,0xb8c29a][j],.61,j%2===0);
    }
  }
}

function conduit(b,x,z,y,h){
  for(const dx of [0,.35]){
    b.solid('log','metal',0x718783,x+dx,y+h/2,z,.22,h,.22);
    for(let i=0;i<=3;i++)b.solid('log','metal',0xaa8f56,x+dx,y+.17+(h-.3)*i/3,z,.32,.11,.32);
  }
}

function lowerRoom(b,hall,theme,random,underground){
  for(const w of hall.walls||[]){
    if(w.z1< -5||w.z1>1||(w.z1< -2)!==underground||w.z2-w.z1<.75)continue;
    const [x1,z1,x2,z2]=w.rect,width=x2-x1,depth=z2-z1;
    if(Math.max(width,depth)<3)continue;
    if(random()>.55)continue;
    const x=width>depth?x1+width*.24:(x1+x2)/2,z=depth>width?z1+depth*.24:(z1+z2)/2,y=w.z1;
    if(theme==='T3'||theme==='observatory')conduit(b,x,z,y,1.5);
    else if(theme==='T2'||theme==='T5'){
      for(let i=0;i<3;i++){
        const h=.56+random()*.8;b.solid('spike','plain',theme==='T5'?0x8f75a8:0x629b96,x+(random()-.5)*.65,y+h*.44,z+(random()-.5)*.65,.40,h,.42,0,random()*2,(random()-.5)*.32);
      }
    }else cluster(b,x,z,y,.7,random);
  }
}

function themedGate(b,x,z,y,role,random,swatch){
  if(role==='T1'||role==='outpost'){
    arch(b,x,z+.16,y,swatch);
    lookout(b,x+6.5,z-.38,y,swatch);
    // The fractured top courses follow existing walls; the broken ends trail
    // off towards the breach and catch the light instead of outlining a box.
    for(const [a,end,n] of [[-9.3,-7.6,4],[-7.5,-5.8,3],[-5.75,-4.8,2],[7.9,8.8,3]]){
      stoneStrip(b,x,z+.01,a,end,y+.93,random,n);
    }
    return;
  }
  if(role==='T4'){
    const a=[x-3.3,y,z-.08],k=[x-2.55,y+2.55,z-.3],m=[x+.1,y+3.07,z-.55],e=[x+3.15,y+.65,z+.15];
    b.beam(a,k,.88,.73,BARK[0],true);b.beam(k,m,.65,.7,BARK[1],true);b.beam(m,e,.53,.5,BARK[2],true);
    for(let i=0;i<11;i++){
      const dx=(i-5)*.5,h=y+2.65-Math.abs(dx)*.38;
      b.plant(1,x+dx,h,z-.22,1.6,1.1,(random()-.5)*1.5,0x90ad84,.55,i%2===0);
    }
    tree(b,x-5.7,z-.35,y,.95,random);
    for(const dx of [-2.8,2.8])b.solid('spike','plain',0x8ec7ab,x+dx,y+1.25,z,.67,2.35,.65,0,.4,dx*.09);
    return;
  }
  for(const side of [-1,1]){
    const px=x+side*2.65;
    if(role==='T3'){
      wood(b,px,y+1.6,z,.46,3.2,.5,TIMBER[0]);
      conduit(b,px+side*.38,z+.08,y,3.1);
      pennant(b,px+side*.87,y+2.1,z+.26,.7,1.12,swatch);
    }else{
      for(let i=0;i<4;i++)masonry(b,px,y+.25+i*.49,z,1.04-i*.05,.51,.85,STONE[(i+2)%5]);
      const h=role==='T5'?2.1:1.15;
      b.solid('spike','plain',role==='T5'?0xb59ac5:0x82b4ad,px,y+1.96+h*.46,z,.8,h,.74,.08,side*.4,-side*.16);
    }
  }
  if(role==='T3'){
    wood(b,x,y+3.19,z,6.35,.36,.54,TIMBER[2]);
    b.beam([x-3.1,y+3.49,z],[x+3.1,y+3.49,z],.20,.20,TIMBER[1],true);
  }
}

export function buildOutpostArt(THREE,view,structure){
  if(!Array.isArray(structure.bounds))return;
  const resources=nightArtResources(THREE,view),low=new THREE.Group(),high=new THREE.Group(),deep=new THREE.Group();
  const role=structure.theme||'outpost',swatch=SWATCHES[role]||SWATCHES.outpost;
  const idle=randomAt(structure.bounds[0],structure.bounds[1],1349);
  const detail=new Scenery(THREE,resources,low,true),silhouette=new Scenery(THREE,resources,high,false),cellar=new Scenery(THREE,resources,deep,true);
  const door=structure.links?.find(l=>l.id.split(':').at(-1)==='front-door');
  let gate=null;
  if(door){
    const x=(door.start.x+door.end.x)/2,z=(door.start.y+door.end.y)/2,y=door.start.z??0;
    gate={x,z,y};
    // The piers sit outside the real four-metre doorway. Keep the high artwork
    // separate so that entering the hall can cut the gate without cutting trees flat.
    themedGate(silhouette,x,z,y,role,idle,swatch);
    // Shallow threshold pavers sit flush with the traversable landing. Their
    // broken corners show the crossing without inventing inaccessible steps.
    for(let row=0;row<3;row++)for(let lane=0;lane<4;lane++){
      const px=x+(lane-1.5)*1.01+(row%2?.14:0);
      detail.solid('brick','masonry',STONE[(lane+row)%STONE.length],
        px,y+.026+row*.004,z+.42+row*.47,.94+.06*idle(),.055,.44,0,(idle()-.5)*.055,0);
    }
    for(const side of [-1,1])detail.contact(x+side*2.6,y+.057,z+.08,1.55,1.02,.6);
    stoneStrip(detail,x,z+.20,-9.7,-2.8,y,idle,3);stoneStrip(detail,x,z+.20,2.8,9.7,y,idle,3);
    for(const side of [-1,1]){
      tree(silhouette,x+side*9.95,z-.25,y,.98+idle()*.32,idle);
      tree(silhouette,x+side*9.95,z-10,y,.85+idle()*.35,idle);
      for(const [dx,dz,r] of [[9.7,.4,2],[5.45,.27,1.48],[3.15,.5,.82],[10.2,3.6,1.15],[7.8,5,.84],[8.4,10.5,1.2],[11.5,14.2,1.35],[9.0,15,.82]]){
        cluster(detail,x+side*(dx+idle()*.8-.4),z+dz+idle()*.85,y,r*(.91+idle()*.24),idle,r>1.3);
      }
      // A few scattered small fissure plants lead toward the entrance, leaving
      // the entire main combat lane clear.
      for(let i=0;i<19;i++){
        const dz=idle()*13+.6,dx=3.8+dz*.14+idle()*2.6,h=.19+idle()*.33;
        detail.plant(i%3===0?3:0,x+side*dx,y+.025,z+dz,h*1.4,h,(idle()-.5)*1.3,0xb3c5aa,.5,i%2===0);
      }
    }
  }
  if(!door){
    // The raid courts and seeded ruins share masonry, but take their dress
    // from the real footprint, pillars and gallery rather than the T1 gate.
    const [west,north,east,south]=structure.bounds;
    const gallery=structure.surfaces?.find(s=>s.id.split(':').at(-1)==='gallery');
    const mid=(west+east)/2;
    for(const side of [-1,1]){
      const wallX=side<0?west+.42:east-.42;
      for(let i=0;i<4;i++){
        const z=north+(south-north)*(.15+i*.225);
        cluster(detail,wallX,z,0,.76+idle()*.44,idle,true);
        if(i%2===0){
          const h=1.43+idle()*.40;
          masonry(detail,wallX,.41,z,.64,.78,.8,STONE[i]);
          masonry(detail,wallX,1.02,z,.55,.55,.72,STONE[i+1]);
          pennant(detail,wallX,h,z+.39,.63,.89,swatch,side<0);
        }
      }
      // Hanging roots and large fractured stones on the OUTSIDE of the
      // parapet describe its depth without occupying the fighting floor.
      for(let i=0;i<7;i++){
        const x=mid+side*(.7+i*.61),z=south+.18;
        const drop=.35+idle()*.75;
        detail.solid('rock','masonry',ROCK[i%4],x,-drop*.68,z,.70,drop*1.6,.51,.08,idle()*2,.13);
        detail.plant(0,x,.11,z+.12,.75,.53,.33,0x8f9e83,1.0,i%2===0);
      }
    }
    if(gallery){
      const [x1,z1,x2,z2]=gallery.rect,level=gallery.z;
      for(const x of [x1+.35,x2-.35]){
        masonry(detail,x,level+.55,z1+.5,.62,1.1,.65,STONE[2]);
        pennant(detail,x,level+1.22,z1+.87,.48,.72,swatch);
        cluster(detail,x,z2-.48,level,.58,idle);
      }
    }
  }
  lowerRoom(detail,structure,role,idle,false);
  lowerRoom(cellar,structure,role,idle,true);
  detail.finish();silhouette.finish();cellar.finish();
  if(!low.children.length&&!high.children.length&&!deep.children.length)return;
  low.name='outpost-set-dressing';high.name='outpost-exterior-silhouette';deep.name='outpost-cellar-dressing';deep.visible=false;
  view.structureGroup.add(low,high,deep);
  (view.nightPacks??=[]).push({low,high,deep,gate});
}

export function syncOutpostArt(view){
  if(view?.softwareRenderer)return;
  const player=view.state?.world;
  if(!player)return;
  for(const pack of view.nightPacks||[]){
    const {gate}=pack;
    const insideGate=gate&&Math.abs(player.x-gate.x)<11.2&&player.y<=gate.z+1.6&&player.y>=gate.z-20;
    pack.high.visible=!view.info?.underground&&!insideGate;
    pack.low.visible=!view.info?.underground;
    pack.deep.visible=view.info?.level===-4||view.info?.stair?.from===-4;
  }
}

export function clearOutpostArt(view,release){
  for(const {low,high,deep} of view.nightPacks||[]){
    for(const group of [low,high,deep]){
      group.traverse(node=>{if(node.isMesh)node.geometry.dispose();});
      group.removeFromParent();
    }
  }
  view.nightPacks=[];
  if(release&&view.nightResources){
    for(const geo of Object.values(view.nightResources.shapes))geo.dispose();
    for(const t of view.nightResources.textures.values())t.dispose();
    for(const m of view.nightResources.materials.values())m.dispose();
    view.nightResources=null;
  }
}
