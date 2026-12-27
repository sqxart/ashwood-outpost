// Building view responsibilities; scheduling remains in LayerScene.
import { buildOutpostArt, buildingSurface, clearOutpostArt, nightTexture, syncOutpostArt } from './outpost-art.mjs';
import { isOpenBasinSurface } from './layer-visibility.mjs';
import { useWorldMap } from './woodland-ground.mjs';

const chasmRimTextures = new Map();
function getChasmRimTexture(THREE) {
  if (chasmRimTextures.has('curb')) return chasmRimTextures.get('curb');
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !THREE?.CanvasTexture) return null;
  const size = 128, canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#4e5d56'; ctx.fillRect(0, 0, size, size);
  // Bevelled weathered stone curb blocks with warm chamfer hazard dashes.
  for (let x = 0; x < size; x += 32) {
    ctx.fillStyle = x % 64 === 0 ? '#78867a' : '#6b796e';
    ctx.fillRect(x + 1, 2, 30, size - 4);
    ctx.fillStyle = '#a5afa0';
    ctx.fillRect(x + 1, 2, 30, 8);
    ctx.fillStyle = '#2d3733';
    ctx.fillRect(x, 0, 2, size);
  }
  ctx.fillStyle = '#333e3a'; ctx.fillRect(0, size - 22, size, 22);
  for (let x = 0; x < size; x += 32) {
    ctx.fillStyle = x % 64 === 0 ? '#d8a94a' : '#4a554e';
    ctx.fillRect(x + 2, size - 16, 26, 8);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping; tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  chasmRimTextures.set('curb', tex);
  return tex;
}

const routeCompassTextures = new Map();
function getRouteCompassTexture(THREE) {
  if (routeCompassTextures.has('compass')) return routeCompassTextures.get('compass');
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !THREE?.CanvasTexture) return null;
  const size = 256, canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  const c = size / 2, rMax = size * 0.49;
  // Subtle dark olive backing under the golden compass rim so floor tiles stay visible through the center.
  ctx.strokeStyle = 'rgba(32,28,12,0.52)';
  ctx.lineWidth = 18;
  ctx.beginPath(); ctx.arc(c, c, rMax * 0.80, 0, Math.PI * 2); ctx.stroke();
  const wash = ctx.createRadialGradient(c, c, rMax * 0.56, c, c, rMax);
  wash.addColorStop(0, 'rgba(255,238,64,0)');
  wash.addColorStop(0.54, 'rgba(255,238,64,0.14)');
  wash.addColorStop(0.76, 'rgba(255,244,96,0.56)');
  wash.addColorStop(0.92, 'rgba(255,230,48,0.18)');
  wash.addColorStop(1, 'rgba(255,230,48,0)');
  ctx.fillStyle = wash; ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 4; i++) {
    const a0 = i * (Math.PI * 0.5) + 0.16;
    ctx.strokeStyle = '#ffef38';
    ctx.lineWidth = 5.4; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.arc(c, c, rMax * 0.82, a0, a0 + Math.PI * 0.5 - 0.32); ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(255,246,132,0.58)';
  ctx.lineWidth = 2.0;
  ctx.beginPath(); ctx.arc(c, c, rMax * 0.65, 0, Math.PI * 2); ctx.stroke();
  for (let i = 0; i < 4; i++) {
    const a = i * (Math.PI * 0.5);
    ctx.save();
    ctx.translate(c + Math.cos(a) * rMax * 0.83, c + Math.sin(a) * rMax * 0.83);
    ctx.rotate(a + Math.PI * 0.5);
    ctx.fillStyle = 'rgba(255,250,152,0.96)';
    ctx.beginPath();
    ctx.moveTo(0, -16); ctx.lineTo(11, 5); ctx.lineTo(0, 0); ctx.lineTo(-11, 5); ctx.closePath(); ctx.fill();
    ctx.restore();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  routeCompassTextures.set('compass', tex);
  return tex;
}

export function createBuildingView({THREE,themeTexture,THEMES,inside,heightAt,surfaces,visible,supportNear,floorOf,floorMeta,routeMarkers,STAIR_COLOR,ROOF_COLOR}){
return {
  chasmRimMaterial(){
    this.structureMaterials??=new Map();this.clip??=new THREE.Plane(new THREE.Vector3(0,-1,0),10.5);
    const key=`chasmRim:${this.themeKey}`;
    if(!this.structureMaterials.has(key)){
      const curbTex=this.softwareRenderer?null:getChasmRimTexture(THREE);
      this.structureMaterials.set(key,curbTex
        ?new THREE.MeshStandardMaterial({color:0xe2e7da,map:curbTex,roughness:.78,metalness:.08,clippingPlanes:[this.clip]})
        :this.smat(0x2a3632,false,'flagstone'));
    }
    return this.structureMaterials.get(key);
  },
  routeMarkerResources(){
    this.structureMaterials??=new Map();this.clip??=new THREE.Plane(new THREE.Vector3(0,-1,0),10.5);
    const compassTex=this.softwareRenderer?null:getRouteCompassTexture(THREE);
    const key=compassTex?'routeCompassRing:tex':'routeCompassRing:fallback';
    if(!this.structureMaterials.has(key)){
      this.structureMaterials.set(key,new THREE.MeshBasicMaterial({
        ...(compassTex?{map:compassTex,color:0xffffff}:{color:0xfffa00}),
        transparent:true,opacity:compassTex?.92:.72,depthWrite:false,side:THREE.DoubleSide,clippingPlanes:[this.clip],
      }));
    }
    if(compassTex)this.geo.routeCompass??=new THREE.PlaneGeometry(.96,.96);
    return {geo:compassTex?this.geo.routeCompass:this.geo.circle,mat:this.structureMaterials.get(key),textured:Boolean(compassTex)};
  },
  clearOutpostArt(release=true){clearOutpostArt(this,release);},
  syncOutpostArt(){syncOutpostArt(this);},
  outpostSurface(kind){
    if(!this.softwareRenderer)return buildingSurface(THREE,this,kind,this.themeKey);
    this.structureMaterials??=new Map();
    const key=`outpost:${this.themeKey}:${kind}`;
    if(!this.structureMaterials.has(key))this.structureMaterials.set(key,buildingSurface(THREE,this,kind,this.themeKey));
    return this.structureMaterials.get(key);
  },
  railMaterial(color,hidden=false){
    const key=`rail:${color}:${hidden}`;
    if(!this.structureMaterials.has(key))this.structureMaterials.set(key,new THREE.MeshStandardMaterial({color,roughness:.45,metalness:.65,transparent:hidden,opacity:hidden?0:1,depthWrite:!hidden,clippingPlanes:[this.clip]}));
    return this.structureMaterials.get(key);
  },
  buildWallDecor(m,w){
    const r=w.rect,width=r[2]-r[0],depth=r[3]-r[1],h=w.z2-w.z1,x=m.position.x,y=m.position.z;
    const capColor=new THREE.Color(0x899183).lerp(new THREE.Color(this.theme.accent),.13).getHex();
    const dark=0x4b5850;
    const cap=this.spart(this.structureGroup,width+.06,.09,depth+.06,capColor,x,w.z2+.045,y,'flagstone');cap.name='wallCap';
    const plinth=this.spart(this.structureGroup,width+.08,.18,depth+.08,dark,x,w.z1+.09,y,'masonry');plinth.name='wallPlinth';
    const outline=new THREE.LineSegments(this.edgeGeo,this.wallLineMaterial);outline.name='wallEdges';m.add(outline);
    const baseEdge=new THREE.LineSegments(this.edgeGeo,this.wallLineMaterial);plinth.add(baseEdge);
    const pilasters=[],horizontal=width>=depth,length=Math.max(width,depth),grille=Boolean(w.id?.includes('iron-grille'));
    if(!grille&&w.kind==='wall'&&length>3.8)for(let offset=2;offset<length-.5;offset+=4){
      const rib=this.spart(this.structureGroup,horizontal?.24:width+.1,h,horizontal?depth+.1:.24,this.theme.accent,horizontal?r[0]+offset:x,w.z1+h/2,horizontal?y:r[1]+offset,'masonry');
      rib.name='wallPilaster';pilasters.push(rib);
    }
    if(grille){
      // 地下铁栅栏保留物理碰撞墙的同时渲染为透空锻铁栏柱，方便直接观察并瞄准栅后目标。
      m.material=this.railMaterial(0x2d3538,true);
      plinth.material=this.railMaterial(0x232a2d);
      cap.material=this.railMaterial(0x2d3538);
      outline.visible=baseEdge.visible=false;
      const iron=this.railMaterial(0x354144),steps=Math.max(2,Math.ceil(length/.45));
      for(let i=0;i<=steps;i++){
        const offset=.08+(length-.16)*i/steps;
        const bar=new THREE.Mesh(this.geo.cube,iron);bar.name='grilleBar';bar.scale.set(.07,h,.07);
        bar.position.set(horizontal?r[0]+offset:x,w.z1+h/2,horizontal?y:r[1]+offset);this.structureGroup.add(bar);pilasters.push(bar);
      }
      m.userData.railBars=[.52].map(fraction=>{
        const cross=new THREE.Mesh(this.geo.cube,iron);cross.name='grilleCross';cross.userData.heightFraction=fraction;
        cross.scale.set(horizontal?width:.055,.06,horizontal?.055:depth);cross.position.set(x,w.z1+h*fraction,y);this.structureGroup.add(cross);return cross;
      });
    }
    if(w.kind==='rail'){
      m.material=cap.material=this.railMaterial(0x454e52,true);plinth.material=this.railMaterial(0x3b4346);
      const metal=this.railMaterial(0x454e52),steps=Math.max(1,Math.ceil(length/1.4));
      for(let i=0;i<=steps;i++){
        const offset=.06+(length-.12)*i/steps;
        const post=new THREE.Mesh(this.geo.cube,metal);post.name='railPost';post.scale.set(.09,h,.09);
        post.position.set(horizontal?r[0]+offset:x,w.z1+h/2,horizontal?y:r[1]+offset);this.structureGroup.add(post);pilasters.push(post);
      }
      m.userData.railBars=[.48,.92].map(fraction=>{
        const bar=new THREE.Mesh(this.geo.cube,metal);bar.name='railBar';bar.userData.heightFraction=fraction;
        bar.scale.set(horizontal?width:.06,.06,horizontal?.06:depth);bar.position.set(x,w.z1+h*fraction,y);this.structureGroup.add(bar);return bar;
      });
    }
    m.userData.wallDecor={cap,plinth,pilasters,edges:grille?[]:[outline,baseEdge]};this.syncWallDecor(m,h);
  },
  syncWallDecor(m,h){
    const decor=m.userData.wallDecor;if(!decor)return;const w=m.userData.wall;
    decor.cap.position.y=w.z1+h+.045;decor.cap.visible=decor.plinth.visible=m.visible;
    for(const rib of decor.pilasters){rib.visible=m.visible;rib.scale.y=h;rib.position.y=w.z1+h/2;}
    for(const edge of decor.edges)edge.visible=m.visible;
    for(const bar of m.userData.railBars||[]){bar.visible=m.visible;bar.position.y=w.z1+h*bar.userData.heightFraction;}
  },
  smat(color,doubleSide=false,texKind=null,glow=false){
    this.structureMaterials??=new Map();this.clip??=new THREE.Plane(new THREE.Vector3(0,-1,0),10.5);
    const key=`${this.themeKey}:${color}:${doubleSide}:${texKind}:${glow}`;
    if(!this.structureMaterials.has(key)){
      const map=!texKind||this.softwareRenderer?null:
        ['masonry','flagstone'].includes(texKind)?nightTexture(THREE,this,texKind):themeTexture(this.themeKey,texKind);
      this.structureMaterials.set(key,useWorldMap(new THREE.MeshStandardMaterial({color,map,emissive:glow?color:0,emissiveIntensity:glow?.7:0,roughness:glow?.4:this.themeKey==='T3'?.65:.9,metalness:this.themeKey==='T3'?.3:0,clippingPlanes:[this.clip],side:doubleSide?THREE.DoubleSide:THREE.FrontSide})));
    }
    return this.structureMaterials.get(key);
  },
  spart(group,w,h,d,color,x,y,z,texKind=null){const m=new THREE.Mesh(this.geo.cube,this.smat(color,false,texKind));m.scale.set(w,h,d);m.position.set(x,y,z);group.add(m);return m;},
  surfaceColor(s){
    const base=s.zEnd!==undefined?STAIR_COLOR:s.layer==='roof'?ROOF_COLOR:this.theme?.floor??floorMeta(floorOf(s.z)).color;
    return s.walkable&&s.zEnd===undefined&&s.layer!=='roof'?new THREE.Color(base).multiplyScalar(.85).getHex():base;
  },
  /** 共用一块顶点着色斜纹网格，无 DOM 依赖，所有警示随楼层边线剖切。 */
  initEdgeWarning(){
    if(this.geo.edgeWarning)return;
    const positions=[],colors=[];
    for(let i=-1;i<8;i++){
      let polygon=[[i*.16,0],[(i+1)*.16,0],[(i+1)*.16+.18,.18],[i*.16+.18,.18]];
      for(const bound of [0,1]){
        const input=polygon;polygon=[];
        for(let j=0;j<input.length;j++){
          const a=input[j],b=input[(j+1)%input.length],ina=bound===0?a[0]>=0:a[0]<=1,inb=bound===0?b[0]>=0:b[0]<=1;
          if(ina)polygon.push(a);
          if(ina!==inb){const t=(bound-a[0])/(b[0]-a[0]);polygon.push([bound,a[1]+(b[1]-a[1])*t]);}
        }
      }
      const c=new THREE.Color(i%2===0?0xf0c432:0x1e2421);
      for(let j=1;j<polygon.length-1;j++)for(const p of [polygon[0],polygon[j],polygon[j+1]]){positions.push(p[0],0,p[1]);colors.push(c.r,c.g,c.b);}
    }
    this.geo.edgeWarning=new THREE.BufferGeometry();this.geo.edgeWarning.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));this.geo.edgeWarning.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
    this.edgeWarningMaterial=new THREE.MeshBasicMaterial({vertexColors:true,side:THREE.DoubleSide,clippingPlanes:[this.clip]});
  },
  buildCliffWarnings(s,space){
    if(!s.walkable||s.zEnd!==undefined||s.layer==='roof')return;
    const r=s.rect,all=surfaces(space),walls=space.structures.flatMap(st=>st.walls||[]);
    // Each edge has a tangent interval and an outward normal. Split at every
    // blocker endpoint before sampling, so narrow railings and stair mouths count.
    const edges=[{horizontal:true,fixed:r[1],lo:r[0],hi:r[2],nx:0,ny:-1},{horizontal:true,fixed:r[3],lo:r[0],hi:r[2],nx:0,ny:1},{horizontal:false,fixed:r[0],lo:r[1],hi:r[3],nx:-1,ny:0},{horizontal:false,fixed:r[2],lo:r[1],hi:r[3],nx:1,ny:0}];
    for(const edge of edges){
      const {horizontal,fixed,lo,hi,nx,ny}=edge,blocked=[];
      const cover=rect=>{
        const crossLo=rect[horizontal?1:0],crossHi=rect[horizontal?3:2];
        if(fixed<crossLo-.05||fixed>crossHi+.05)return;
        const a=Math.max(lo,rect[horizontal?0:1]),b=Math.min(hi,rect[horizontal?2:3]);if(b>a)blocked.push([a,b]);
      };
      for(const w of walls)if(w.z1<=s.z+.3&&w.z2>=s.z+(w.kind==='rail'?.1:.2))cover(w.rect);
      for(const other of all){
        if(other===s||!other.walkable)continue;
        if(other.zEnd===undefined){if(Math.abs(other.z-s.z)<.5)cover(other.rect);}
        else if(Math.min(Math.abs(other.z-s.z),Math.abs(other.zEnd-s.z))<.5){
          // Only the matching end joins this floor; the sloping side is not a landing.
          const end=Math.abs(other.z-s.z)<Math.abs(other.zEnd-s.z)?0:1,axis=other.axis==='x'?0:1;
          const landing=other.rect.slice(),coordinate=other.rect[axis+end*2];landing[axis]=coordinate-.05;landing[axis+2]=coordinate+.05;cover(landing);
        }
      }
      const cuts=[lo,hi,...blocked.flat()].sort((a,b)=>a-b);
      for(let i=0;i<cuts.length-1;i++){
        const a=cuts[i],b=cuts[i+1];if(b-a<.001||blocked.some(([start,end])=>(a+b)/2>=start&&(a+b)/2<=end))continue;
        const count=Math.ceil(b-a);
        for(let j=0;j<count;j++){
          const start=a+(b-a)*j/count,length=(b-a)/count,mid=start+length/2,x=horizontal?mid:fixed,y=horizontal?fixed:mid;
          if(s.holes?.some(h=>inside({x:x-nx*.1,y:y-ny*.1},h)))continue;
          const support=supportNear?.(space,x+nx*.45,y+ny*.45,s.z),dropZ=support?support.height:0;
          if(s.z<dropZ+1.8)continue;
          this.initEdgeWarning();
          const warning=new THREE.Mesh(this.geo.edgeWarning,this.edgeWarningMaterial);warning.name='cliffWarning';warning.userData.edge=s;
          warning.scale.x=length;
          if(horizontal){warning.position.set(start,s.z+.032,fixed+(ny>0?-.18:0));}
          else{warning.rotation.y=-Math.PI/2;warning.position.set(fixed+(nx>0?0:.18),s.z+.032,start);}
          this.structureGroup.add(warning);this.wallMeshes.push(warning);
          if(j%3===0){const stone=this.spart(this.structureGroup,.10,.065,.08,0x59605a,x-nx*.28,s.z+.045,y-ny*.28,'flagstone');stone.name='cliffRubble';stone.rotation.y=mid;stone.userData.edge=s;this.wallMeshes.push(stone);}
        }
      }
    }
  },
  surfaceMesh(s){
    const xs=[s.rect[0],s.rect[2],...s.holes.flatMap(h=>[h[0],h[2]])].sort((a,b)=>a-b),ys=[s.rect[1],s.rect[3],...s.holes.flatMap(h=>[h[1],h[3]])].sort((a,b)=>a-b),vertices=[];
    const zOffset=s.zEnd!==undefined?-.14:.015;
    for(let i=0;i<xs.length-1;i++)for(let j=0;j<ys.length-1;j++){
      const x1=xs[i],x2=xs[i+1],y1=ys[j],y2=ys[j+1];if(x1===x2||y1===y2||s.holes.some(h=>inside({x:(x1+x2)/2,y:(y1+y2)/2},h)))continue;
      const points=[[x1,y1],[x1,y2],[x2,y1],[x2,y1],[x1,y2],[x2,y2]];for(const [x,y]of points)vertices.push(x,heightAt(s,x,y)+zOffset,y);
    }
    const geo=new THREE.BufferGeometry();geo.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));geo.computeVertexNormals();
    const uv=[];for(let i=0;i<vertices.length;i+=3)uv.push(vertices[i]/4,vertices[i+2]/4);geo.setAttribute('uv',new THREE.Float32BufferAttribute(uv,2));
    const surfaceMaterial=this.outpostSurface(s.layer==='roof'?'roof':'floor');
    const mesh=new THREE.Mesh(geo,surfaceMaterial);mesh.userData.surface=s;this.structureGroup.add(mesh);this.surfaceMeshes.push(mesh);
    if(s.zEnd!==undefined)this.buildStairFlight(s);
    // 楼板边缘描一圈深色条，让上下层轮廓在斜俯视里更容易分辨。
    if(s.zEnd===undefined&&s.walkable){const r=s.rect,z=s.z+.015,edge=0x26332b;for(const [w,d,x,y]of [[r[2]-r[0],.12,(r[0]+r[2])/2,r[1]+.06],[r[2]-r[0],.12,(r[0]+r[2])/2,r[3]-.06],[.12,r[3]-r[1],r[0]+.06,(r[1]+r[3])/2],[.12,r[3]-r[1],r[2]-.06,(r[1]+r[3])/2]]){const m=this.spart(this.structureGroup,w,.03,d,edge,x,z,y,'flagstone');m.userData.edge=s;this.wallMeshes.push(m);}}
    return mesh;
  },
  buildStairFlight(s){
    const alongX=s.axis==='x',axis=alongX?0:1,cross=1-axis,r=s.rect;
    const length=r[axis+2]-r[axis],width=r[cross+2]-r[cross],middle=(r[cross]+r[cross+2])/2;
    const count=Math.max(1,Math.ceil(length/.42)),run=length/count,rise=s.zEnd-s.z;
    const add=(mesh,name)=>{
      mesh.name=name;mesh.userData.ramp=s;this.structureGroup.add(mesh);this.wallMeshes.push(mesh);
    };
    if(!this.geo.stairBlock){
      const geometry=this.geo.cube.clone(),normal=geometry.attributes.normal,colors=[],c=new THREE.Color();
      for(let i=0;i<normal.count;i++){
        // 顶面保持温润灰石基调避免过曝成平白矩形，侧面压深强化梯级立体感。
        c.setHex(normal.getY(i)>.5?0xede8d4:0x222c2a);colors.push(c.r,c.g,c.b);
      }
      geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
      this.geo.stairBlock=geometry;
      const stepMap=nightTexture(THREE,this,'flagstone',true);
      this.stairMaterial=new THREE.MeshStandardMaterial({color:stepMap?0xffffff:0xcbd0c0,map:stepMap,vertexColors:true,roughness:.93,clippingPlanes:[this.clip]});
      useWorldMap(this.stairMaterial);
    }
    const steps=new THREE.InstancedMesh(this.geo.stairBlock,this.stairMaterial,count),dummy=new THREE.Object3D(),tone=new THREE.Color();
    for(let i=0;i<count;i++){
      const along=r[axis]+(i+.5)*run,top=s.z+rise*(i+(rise>0?1:0))/count+.03;
      dummy.position.set(alongX?along:middle,top-.27,alongX?middle:along);
      dummy.scale.set(alongX?run+.025:width,.54,alongX?width:run+.025);
      dummy.updateMatrix();steps.setMatrixAt(i,dummy.matrix);
      const progress=rise>=0?(i+.5)/count:1-(i+.5)/count;
      const shade=(.62+.5*progress)*(i%2?1:.97);
      tone.setRGB(shade*(.84+.16*progress),shade*.96,shade*(1-.18*progress));
      steps.setColorAt(i,tone);
    }
    if(steps.instanceColor)steps.instanceColor.needsUpdate=true;
    add(steps,'stairTreads');
    // 为每一阶前缘增加防滑暗石棱线，确保俯视背向台阶依然阶阶分明。
    const nosings=new THREE.InstancedMesh(this.geo.cube,this.smat(0x1f2725,false,'flagstone'),count);
    for(let i=0;i<count;i++){
      const along=r[axis]+(i+.5)*run+(rise>=0?-.44:.44)*run,top=s.z+rise*(i+(rise>0?1:0))/count+.03;
      dummy.position.set(alongX?along:middle,top+.008,alongX?middle:along);
      dummy.scale.set(alongX?.11:Math.max(.2,width-.36),.055,alongX?Math.max(.2,width-.36):.11);
      dummy.updateMatrix();nosings.setMatrixAt(i,dummy.matrix);
    }
    add(nosings,'stairNosing');
    const slab=(name,along,across,height,span,thick,breadth,mat,tilt=0)=>{
      const m=new THREE.Mesh(this.geo.cube,typeof mat==='number'?this.smat(mat):mat);
      m.scale.set(alongX?span:breadth,thick,alongX?breadth:span);
      m.position.set(alongX?along:across,height,alongX?across:along);
      if(alongX)m.rotation.z=tilt;else m.rotation.x=-tilt;
      add(m,name);
    };
    const tilt=Math.atan2(rise,length),span=Math.hypot(length,rise),mid=r[axis]+length/2;
    const wallMat=this.smat(0x56635f,false,'masonry'),floorMat=this.outpostSurface('floor');
    const copingMat=this.smat(0xc7bf9f,false,'flagstone');
    for(const across of [r[cross]+.09,r[cross+2]-.09]){
      slab('stairParapet',mid,across,(s.z+s.zEnd)/2+.23,span,.48,.18,wallMat,tilt);
      slab('stairCoping',mid,across,(s.z+s.zEnd)/2+.49,span,.08,.26,copingMat,tilt);
    }
    for(const [along,height] of [[r[axis]-.17,s.z],[r[axis+2]+.17,s.zEnd]]){
      slab('stairLanding',along,middle,height-.035,.35,.12,width,floorMat);
      const inlay=this.smat(height===Math.max(s.z,s.zEnd)?0xe2c88d:0x607c79,false,'flagstone');
      slab('stairLandingInlay',along,middle,height+.032,.09,.014,Math.max(.2,width-.36),inlay);
    }
  },
  clearArena(){
    if(!this.arenaGroup)return;
    this.arenaGroup.traverse(o=>{
      if(o.isInstancedMesh)o.dispose();
      if(o.name==='arenaCliff')o.geometry.dispose();
      if(o.name==='arenaValleyMist')o.material.dispose();
    });
    this.arenaGroup.removeFromParent();this.arenaGroup=null;
  },
  buildArena(bounds){
    const [x1,y1,x2,y2]=bounds,cx=(x1+x2)/2,cy=(y1+y2)/2;
    const corners=[[x1,y1],[x2,y1],[x2,y2],[x1,y2]],vertices=[],blocks=[];
    const group=this.arenaGroup=new THREE.Group();
    group.name='arenaPlatform';this.structureGroup.add(group);
    if(!this.softwareRenderer){
      // A continuous valley below the skirt avoids exposing a rectangular patch
      // of clear colour between the streamed void tiles and the raised court.
      this.geo.valleyFloor??=new THREE.PlaneGeometry(1,1);
      const veil=new THREE.ShaderMaterial({
        depthWrite:true, uniforms:{}, side:THREE.DoubleSide,
        vertexShader:`varying vec2 vGround;void main(){vec4 p=modelMatrix*vec4(position,1.);vGround=p.xz;gl_Position=projectionMatrix*viewMatrix*p;}`,
        fragmentShader:`varying vec2 vGround;void main(){
          float layer=.5+.5*sin(vGround.x*.061+.4*sin(vGround.y*.12)+vGround.y*.10);
          float distant=.5+.5*cos(vGround.x*.22-vGround.y*.096);
          vec3 fog=mix(vec3(.044,.085,.10),vec3(.15,.225,.222),layer*.69+distant*.17);
          gl_FragColor=vec4(fog,1.);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`
      });
      const valley=new THREE.Mesh(this.geo.valleyFloor,veil);valley.name='arenaValleyMist';
      valley.rotation.x=-Math.PI/2;valley.scale.set(x2-x1+400,y2-y1+400,1);valley.position.set(cx,-7.95,cy);group.add(valley);
    }
    for(let side=0;side<4;side++){
      const a=corners[side],b=corners[(side+1)%4],horizontal=a[1]===b[1];
      const length=Math.hypot(b[0]-a[0],b[1]-a[1]),n=Math.ceil(length/2.4);
      const rim=j=>[a[0]+(b[0]-a[0])*j/n,0,a[1]+(b[1]-a[1])*j/n];
      const foot=j=>{const [x,,y]=rim(j);return [cx+(x-cx)*.93,-7+.7*Math.sin(j*Math.PI/n)*Math.cos(j*1.7),cy+(y-cy)*.93];};
      for(let j=0;j<n;j++){
        vertices.push(...rim(j),...foot(j),...foot(j+1),...rim(j),...foot(j+1),...rim(j+1));
        const x=(rim(j)[0]+rim(j+1)[0])/2,y=(rim(j)[2]+rim(j+1)[2])/2;
        blocks.push([x,.26,y,horizontal?length/n-.06:.48,.52,horizontal?.48:length/n-.06]);
        blocks.push([x,-.28,y,horizontal?length/n-.025:.63,.56,horizontal?.63:length/n-.025]);
      }
      const [x,y]=a;
      this.spart(group,1.1,.28,1.1,0x61736c,x,.14,y,'flagstone');
      this.spart(group,.7,1.8,.7,0x485858,x,1.1,y,'masonry');
      const rune=new THREE.Mesh(this.geo.crystal,this.smat(this.theme.glow,false,null,true));
      rune.name='cornerRune';rune.scale.set(.84,1.4,.84);rune.position.set(x,2.35,y);group.add(rune);
    }
    const cliff=new THREE.BufferGeometry();
    cliff.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));cliff.computeVertexNormals();
    // Tiling world-space masonry gives the floating rooms a weathered cliff face.
    cliff.setAttribute('uv',new THREE.Float32BufferAttribute(new Float32Array(vertices.length/3*2),2));
    const skirt=new THREE.Mesh(cliff,this.outpostSurface('wall'));skirt.name='arenaCliff';group.add(skirt);
    const rim=new THREE.InstancedMesh(this.geo.cube,this.smat(0x788887,false,'masonry'),blocks.length),dummy=new THREE.Object3D();
    blocks.forEach(([x,y,z,w,h,d],i)=>{dummy.position.set(x,y,z);dummy.scale.set(w,h,d);dummy.updateMatrix();rim.setMatrixAt(i,dummy.matrix);});
    rim.name='arenaParapet';group.add(rim);
  },
  buildPitWells(structure){
    const surfaces=structure.surfaces||[];
    const basements=surfaces.filter(s=>s.z<=-2&&s.zEnd===undefined&&s.walkable!==false);
    if(!basements.length)return;
    const floors=surfaces.filter(s=>Math.abs(s.z)<.1&&s.zEnd===undefined&&s.walkable);
    const stairs=surfaces.filter(s=>s.zEnd!==undefined&&Math.min(s.z,s.zEnd)<-.5);
    const deepWalls=(structure.walls||[]).filter(w=>w.z1<=-1&&w.z2>.5);
    const overlap=(a,b)=>a[0]<b[2]&&a[2]>b[0]&&a[1]<b[3]&&a[3]>b[1];
    const intersection=(a,b)=>[Math.max(a[0],b[0]),Math.max(a[1],b[1]),Math.min(a[2],b[2]),Math.min(a[3],b[3])];
    const hasArea=r=>r[2]>r[0]&&r[3]>r[1];
    function subtractRects(rect,cuts){
      let parts=[rect];
      for(const cut of cuts){
        parts=parts.flatMap(r=>{
          if(!overlap(r,cut))return [r];
          const [x1,y1,x2,y2]=intersection(r,cut);
          return [[r[0],r[1],x1,r[3]],[x2,r[1],r[2],r[3]],
            [x1,r[1],x2,y1],[x1,y2,x2,r[3]]].filter(hasArea);
        });
      }
      return parts;
    }

    const wells=[],claimed=[],baseRects=[];
    const collect=(rect,owner)=>{
      const rootBelow=basements.filter(b=>overlap(b.rect,rect));
      const rootStairs=stairs.filter(st=>overlap(st.rect,rect));
      if(!rootBelow.length&&!rootStairs.length)return;
      const fallbackZ=Math.min(
        ...rootBelow.map(b=>b.z),
        ...rootStairs.map(st=>Math.min(st.z,st.zEnd)),
      );
      if(!owner)baseRects.push({rect,fallbackZ});
      for(const h of subtractRects(rect,claimed)){
        const below=basements.filter(b=>overlap(b.rect,h));
        wells.push({h,owner,below,fallbackZ});
        claimed.push(h);
      }
    };
    for(const s of floors)for(const h of s.holes||[])collect(h,s);
    // 楼板洞口已经单独处理，地形井只占楼板足迹之外的剩余区域。
    claimed.push(...floors.map(s=>s.rect));
    for(const h of structure.terrainHoles||[])collect(h,null);
    if(!wells.length&&!baseRects.length)return;

    const openings=[...floors.flatMap(s=>s.holes||[]),...wells.map(w=>w.h)];
    const wallMat=this.outpostSurface('wall'),floorMat=this.outpostSurface('pitFloor');
    const rimMat=this.smat(0x2a3632,false,'flagstone'),backMat=this.smat(0x364447,false,'flagstone');
    const frameKey='pitShaftFrame';
    if(!this.structureMaterials.has(frameKey)){
      this.structureMaterials.set(frameKey,new THREE.LineBasicMaterial({color:0xb7d1cb,transparent:true,opacity:.45,depthWrite:false}));
    }
    const addFloor=(rect,y,material,targetList=this.pitFloorMeshes,name='pitWellFloor')=>{
      const width=rect[2]-rect[0],depth=rect[3]-rect[1];
      if(width<=.05||depth<=.05)return;
      const mesh=new THREE.Mesh(this.geo.cube,material);
      mesh.name=name;mesh.position.set((rect[0]+rect[2])/2,y,(rect[1]+rect[3])/2);
      mesh.scale.set(width,.04,depth);this.structureGroup.add(mesh);targetList.push(mesh);
    };
    const basementRects=basements.map(b=>b.rect);
    for(const {rect,fallbackZ} of baseRects){
      for(const part of subtractRects(rect,basementRects)){
        addFloor(part,fallbackZ-.14,floorMat,this.pitBaseMeshes,'pitWellBase');
      }
    }

    for(const {h,owner,below,fallbackZ} of wells){
      const baseZ=below.length?Math.min(...below.map(b=>b.z)):fallbackZ,wallH=Math.max(.5,-baseZ-.02);
      const flights=stairs.filter(st=>overlap(st.rect,h)),projections=flights.map(st=>intersection(st.rect,h));
      const mainY=below.length&&!below.some(isOpenBasinSurface)?baseZ+.02:baseZ-.14;
      for(const rect of subtractRects(h,projections))addFloor(rect,mainY,floorMat);
      for(let i=0;i<projections.length;i++){
        for(const rect of subtractRects(projections[i],projections.slice(0,i)))addFloor(rect,baseZ-.14,backMat);
      }

      const framePoints=[];
      for(const axis of [0,1])for(const side of [-1,1]){
        const cross=1-axis,horiz=axis===1,fixed=h[axis+(side>0?2:0)],lo=h[cross],hi=h[cross+2];
        const topSpans=flights.filter(st=>{
          const top=st.rect[axis+(st.z>=st.zEnd?0:2)];
          return st.axis===(horiz?'y':'x')&&Math.abs(fixed-top)<.35;
        }).map(st=>[st.rect[cross],st.rect[cross+2]]);
        const outside=fixed+side*.001;
        const nearby=openings.filter(r=>outside>=r[axis]&&outside<=r[axis+2]);
        const walls=deepWalls.map(w=>w.rect).filter(r=>outside>=r[axis]-.15&&outside<=r[axis+2]+.15);
        const spans=r=>[r[cross],r[cross+2]];
        const points=[lo,hi,...topSpans.flat(),...nearby.flatMap(spans),...walls.flatMap(spans)];
        const cuts=[...new Set(points.filter(p=>p>=lo&&p<=hi))].sort((a,b)=>a-b);
        for(let i=1;i<cuts.length;i++){
          const start=cuts[i-1],end=cuts[i],length=end-start,mid=(start+end)/2;
          if(nearby.some(r=>mid>=r[cross]&&mid<=r[cross+2]))continue;
          if(horiz)framePoints.push(start,.03,fixed,end,.03,fixed);
          else framePoints.push(fixed,.03,start,fixed,.03,end);
          const out=horiz?{x:mid,y:outside}:{x:outside,y:mid};
          if(owner&&!inside(out,owner.rect))continue;
          if(topSpans.some(([a,b])=>mid>=a&&mid<=b)||walls.some(r=>mid>=r[cross]&&mid<=r[cross+2]))continue;
          const wall=new THREE.Mesh(this.geo.cube,wallMat);wall.name='pitWellWall';
          wall.scale.set(horiz?length:.18,wallH,horiz?.18:length);
          wall.position.set(horiz?mid:fixed+side*.09,baseZ/2,horiz?fixed+side*.09:mid);
          this.structureGroup.add(wall);this.pitWallMeshes.push(wall);
          const rim=new THREE.Mesh(this.geo.cube,rimMat);rim.name='pitWellRim';
          rim.scale.set(horiz?length:.14,.035,horiz?.14:length);
          rim.position.set(horiz?mid:fixed+side*.06,.018,horiz?fixed+side*.06:mid);
          this.structureGroup.add(rim);this.pitWallMeshes.push(rim);
        }
      }
      if(framePoints.length){
        const geo=new THREE.BufferGeometry();
        geo.setAttribute('position',new THREE.Float32BufferAttribute(framePoints,3));
        const frame=new THREE.LineSegments(geo,this.structureMaterials.get(frameKey));
        frame.name='pitShaftFrame';frame.visible=false;
        this.structureGroup.add(frame);this.pitShaftFrames.push(frame);
      }
    }
  },
  buildChasmWalls(structure){
    const overlap=(a,b)=>a[0]<b[2]-.05&&a[2]>b[0]+.05&&a[1]<b[3]-.05&&a[3]>b[1]+.05;
    const basements=(structure.surfaces||[]).filter(f=>f.z<=-2&&f.zEnd===undefined&&f.walkable!==false);
    const stairs=(structure.surfaces||[]).filter(f=>f.zEnd!==undefined&&Math.min(f.z,f.zEnd)<-.5);
    const groundFloors=(structure.surfaces||[]).filter(f=>Math.abs(f.z)<.1&&f.zEnd===undefined&&f.walkable);
    const wallMat=this.outpostSurface('wall'),floorMat=this.outpostSurface('pitFloor'),rimMat=this.chasmRimMaterial();
    for(const h of structure.terrainHoles||[]){
      if(basements.some(b=>overlap(b.rect,h))||stairs.some(st=>overlap(st.rect,h)))continue;
      const bridges=groundFloors.filter(g=>overlap(g.rect,h));
      const base=new THREE.Mesh(this.geo.cube,floorMat);base.name='chasmFloor';
      base.scale.set(h[2]-h[0],.06,h[3]-h[1]);base.position.set((h[0]+h[2])/2,-5.4,(h[1]+h[3])/2);
      this.structureGroup.add(base);this.chasmMeshes.push(base);
      const edges=[
        {horiz:true,fixed:h[1],lo:h[0],hi:h[2],ox:0,oy:-1},
        {horiz:true,fixed:h[3],lo:h[0],hi:h[2],ox:0,oy:1},
        {horiz:false,fixed:h[0],lo:h[1],hi:h[3],ox:-1,oy:0},
        {horiz:false,fixed:h[2],lo:h[1],hi:h[3],ox:1,oy:0},
      ];
      for(const edge of edges){
        const points=[edge.lo,edge.hi];
        for(const b of bridges){
          const c1=b.rect[edge.horiz?0:1],c2=b.rect[edge.horiz?2:3];
          if(c1>edge.lo+.01&&c1<edge.hi-.01)points.push(c1);
          if(c2>edge.lo+.01&&c2<edge.hi-.01)points.push(c2);
        }
        const cuts=[...new Set(points)].sort((a,b)=>a-b);
        for(let i=0;i<cuts.length-1;i++){
          const a=cuts[i],b=cuts[i+1],len=b-a;if(len<.08)continue;
          const mid=(a+b)/2,ex=edge.horiz?mid:edge.fixed,ey=edge.horiz?edge.fixed:mid;
          const bridged=bridges.some(br=>inside({x:ex-edge.ox*.08,y:ey-edge.oy*.08},br.rect));
          const wall=new THREE.Mesh(this.geo.cube,wallMat);wall.name='chasmCliffWall';
          wall.scale.set(edge.horiz?len+.14:.20,5.38,edge.horiz?.20:len+.14);
          wall.position.set(ex+edge.ox*.10,-2.71,ey+edge.oy*.10);
          this.structureGroup.add(wall);this.chasmMeshes.push(wall);
          if(!bridged){
            const rim=new THREE.Mesh(this.geo.cube,rimMat);rim.name='chasmRim';
            rim.scale.set(edge.horiz?len+.16:.19,.055,edge.horiz?.19:len+.16);
            rim.position.set(ex+edge.ox*.08,.028,ey+edge.oy*.08);
            this.structureGroup.add(rim);this.chasmMeshes.push(rim);
          }
        }
      }
      // 为悬跨裂谷的石桥两侧补砌桥墩立壁，消除空浮感。
      for(const br of bridges){
        for(const sx of [br.rect[0]+.10,br.rect[2]-.10]){
          const pier=new THREE.Mesh(this.geo.cube,wallMat);pier.name='chasmBridgePier';
          pier.scale.set(.20,5.38,br.rect[3]-br.rect[1]);
          pier.position.set(sx,-2.71,(br.rect[1]+br.rect[3])/2);
          this.structureGroup.add(pier);this.chasmMeshes.push(pier);
        }
      }
    }
  },
  clearStructure(releaseArt=false){
    this.clearOutpostArt(releaseArt);
    this.clearArena();
    for(const mesh of this.wallMeshes)if(mesh.isInstancedMesh)mesh.dispose();
    for(const mesh of this.surfaceMeshes)mesh.geometry.dispose();
    for(const mist of this.mistMeshes??[])mist.traverse(node=>{if(node.isMesh)node.material.dispose();});
    for(const frame of this.pitShaftFrames||[])frame.geometry.dispose();
    this.structureGroup.clear();
    this.surfaceMeshes=[];this.wallMeshes=[];this.pitWallMeshes=[];this.pitFloorMeshes=[];this.pitBaseMeshes=[];this.pitShaftFrames=[];this.openBasinObjects=new WeakSet();this.chasmMeshes=[];this.decorGroups=[];this.mistMeshes=[];this.labels=[];
  },
  buildStructure(space){
    this.initLayerResources();
    this.clearStructure();
    const previousTheme=this.themeKey;
    this.themeKey=THEMES[space?.structures[0]?.theme]?space.structures[0].theme:'outpost';
    this.theme=THEMES[this.themeKey];
    if(previousTheme!==this.themeKey)for(const key of this.chunks.keys())this.removeChunk(key);
    this.skyColor.setHex(this.theme.sky);this.caveColor.setHex(this.theme.cave);
    this.scene.traverse(o=>{if(o.isHemisphereLight)o.color.setHex(this.theme.sky);});
    this.fullClipHeight=10.5;
    if(space?.arenaBounds)this.buildArena(space.arenaBounds);
    const baseThemeKey=this.themeKey,baseTheme=this.theme;
    for(const structure of space?.structures||[]){
      this.themeKey=THEMES[structure.theme]?structure.theme:baseThemeKey;
      this.theme=THEMES[this.themeKey]||baseTheme;
      // 建筑静止不动，只在重建时按所属沉池登记装饰、墙和路线标记。
      const openBasinRects=structure.surfaces.filter(isOpenBasinSurface).map(s=>s.rect);
      const markBasin=obj=>{
        const r=obj.rect,point=r?{x:(r[0]+r[2])/2,y:(r[1]+r[3])/2}:obj;
        if(openBasinRects.some(rect=>inside(point,rect)))this.openBasinObjects.add(obj);
      };
      for(const obj of [...structure.walls,...(structure.mistZones||[]),...(structure.decors||[])])markBasin(obj);
      for(const s of structure.surfaces){this.surfaceMesh(s);this.buildCliffWarnings(s,space);}
      for(const w of structure.walls){const r=w.rect,h=w.z2-w.z1,m=this.spart(this.structureGroup,r[2]-r[0],h,r[3]-r[1],w.kind==='rail'?0x65786c:w.kind==='pillar'?0xa98b45:this.theme.wall||floorMeta(floorOf(w.z1)).wall,(r[0]+r[2])/2,w.z1+h/2,(r[1]+r[3])/2);m.material=this.outpostSurface('wall');m.userData.wall=w;this.wallMeshes.push(m);this.buildWallDecor(m,w);}
      this.buildPitWells(structure);
      this.buildChasmWalls(structure);
      for(const mist of structure.mistZones||[])this.buildMistZone(mist);
      for(const decor of structure.decors||[]){this.buildDecor(decor);this.fullClipHeight=Math.max(this.fullClipHeight,decor.z+decor.height+1);}
      if(!this.softwareRenderer)buildOutpostArt(THREE,this,structure);
      // 路线标记贴在真实地面与坡道上，采用透底战术罗盘环保留石砖细节。
      const {geo:compassGeo,mat:compassMat}=this.routeMarkerResources();
      for(const {x,y,z,text} of routeMarkers(structure)){
        if(!structure.surfaces.some(s=>s.walkable&&Math.abs(s.z-z)<.1&&inside({x,y},s.rect)))continue;
        const ring=new THREE.Mesh(compassGeo,compassMat);ring.name='routeCompassMarker';ring.rotation.x=-Math.PI/2;ring.scale.set(1.7,1.7,1.7);ring.position.set(x,z+.045,y);this.structureGroup.add(ring);ring.userData.sign={x,y,z};markBasin(ring.userData.sign);this.wallMeshes.push(ring);this.labels.push({x,y,z,text});
      }
      for(const a of structure.anchors||[])if(a.descentLanding){
        const x=a.x,y=a.y,z=a.z??0;
        const ring=new THREE.Mesh(compassGeo,compassMat);ring.name='descentLandingMarker';ring.rotation.x=-Math.PI/2;ring.scale.set(1.5,1.5,1.5);ring.position.set(x,z+.045,y);this.structureGroup.add(ring);ring.userData.sign={x,y,z};markBasin(ring.userData.sign);this.wallMeshes.push(ring);this.labels.push({x,y,z,text:'F · 返一层 ↓'});
      }
    }
    this.themeKey=baseThemeKey;this.theme=baseTheme;
  },
  buildDecor(d){
    const g=new THREE.Group(),p=this.theme,h=d.height||2;
    g.position.set(d.x,d.z,d.y);g.userData.decor=d;this.structureGroup.add(g);this.decorGroups.push(g);
    const part=(name,geo,color,w,height,depth,x,y,z,texKind=null)=>{const glow=color===p.glow||name.includes('焰心')||name.includes('晶核');const m=new THREE.Mesh(geo,this.smat(color,false,texKind,glow));m.name=name;m.scale.set(w,height,depth);m.position.set(x,y,z);g.add(m);return m;};
    const cube=(name,...args)=>part(name,this.geo.cube,...args);
    const column=(name,color,w,height,y,texKind)=>part(name,this.geo.decorColumn,color,w,height,w,0,y,0,texKind);
    if(d.kind==='rubble'){cube('断墙残顶石块',0x748278,.9,h,.65,0,h/2,0,'masonry').rotation.z=.16;return;}
    column('阶梯基座',0x5f6b64,.95,.18,.09,'masonry');column('顶层基座',0x857657,.72,.16,.25,'flagstone');
    if(d.kind==='ancient-tree'){
      column('古木主干',p.trunk,1.1,h*.72,h*.36);
      for(const side of [-1,1]){const m=part('棱镜古木枝冠',this.geo.crystal,p.crown,2.2,h*.5,2.2,side*.6,h*.78,0);m.rotation.z=side*.3;}
      part('古木源系晶核',this.geo.crystal,p.glow,.55,1,.55,0,h*.6,.6);
    }else if(d.kind==='pressure-plate'){
      cube('图腾压板',p.accent,2.4,.1,2.4,0,.05,0,'flagstone');cube('压板源系铭文',p.glow,1.8,.04,1.8,0,.12,0);
    }else if(d.kind==='core'||d.kind==='prism'){
      part('折射核心晶核',this.geo.crystal,p.glow,d.kind==='core'?1.8:.9,h*.65,d.kind==='core'?1.8:.9,0,h*.5,0);
      for(const y of [h*.25,h*.7]){const m=part('核心稳定环',this.geo.decorRing,p.accent,2.1,2.1,2.1,0,y,0);m.rotation.x=Math.PI/2;}
    }else if(d.kind==='crystal'){
      for(let i=0;i<3;i++){const m=part('幽青晶簇',this.geo.crystal,p.glow,.7,h-i*.32,.65,(i-1)*.32,h*.48-i*.09,0);m.rotation.z=(i-1)*-.24;}
    }else if(d.kind==='buttress'){
      cube('风化撑垛',p.wall,.8,h,.85,0,h/2,0,'masonry');cube('风化石冠',p.floor,1.1,.28,1.1,0,h,0,'flagstone');cube('竖向砂岩筋',p.accent,.25,h,.95,0,h/2,0,'masonry');
    }else if(d.kind==='monolith'){
      cube('古石门柱',p.wall,.65,h,.65,0,h/2,0,'masonry');cube('门柱横楣',p.accent,1.15,.25,.8,0,h,0,'flagstone');
      for(let i=0;i<3;i++)cube('古青铭文',p.glow,.35,.08,.02,0,.7+i*.48,.34);
    }else if(d.kind==='conduit'){
      cube('墨金导轨',p.armor,.32,h,.38,0,h/2,0);cube('能量槽道',p.glow,.075,h,.04,0,h/2,.22);
      for(let y=.5;y<h;y+=1)cube('导轨箍环',p.accent,.5,.12,.52,0,y,0);
    }else if(d.kind==='spire'){
      column('魔导棱柱',p.armor,.52,h*.68,h*.34);
      part('高耸棱塔晶尖',this.geo.crystal,p.glow,.85,h*.55,.85,0,h*.8,0);
      for(const y of [h*.4,h*.67]){const m=part('棱塔能量环',this.geo.decorRing,p.accent,1.3,1.3,1.3,0,y,0);m.rotation.x=Math.PI/2;}
    }else if(d.kind==='spore'){
      column('荧光菌柄',p.trunk,.28,h*.58,h*.29);
      part('荧光菌伞',this.geo.crystal,p.crown,1.35,h*.36,1.35,0,h*.64,0);
      part('孢菌晶核',this.geo.crystal,p.glow,.45,.55,.45,0,h*.42,.24);
    }else{
      column('风化石础',0x697971,.61,.29,.36,'masonry');
      column('旧铜下箍',0x917444,.38,.10,.55);
      column('灯柱',0x414f46,.18,h*.56,h*.45);
      column(d.kind==='brazier'?'赤砂火盆':'哨塔灯笼',0x92774f,.67,.18,h*.73);
      part(d.kind==='brazier'?'火盆焰心':'灯标晶核',this.geo.crystal,d.kind==='brazier'?0xffb358:0xffed9c,.47,h*.33,.47,0,h*.88,0);
      for(const side of [-1,1]){
        const arm=cube('锻铜护灯支架',0x667363,.07,h*.30,.075,side*.25,h*.84,0);
        arm.rotation.z=side*.12;
      }
      column('旧铜灯檐',0x716646,.64,.09,h*.99);
      part('灯顶铜饰',this.geo.crystal,0x827852,.28,.31,.28,0,h*1.05,0);
    }
  }
};
}
