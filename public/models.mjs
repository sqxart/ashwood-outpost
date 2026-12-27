import { AFFIX_CATALOG } from './monster-catalog.mjs';
import * as THREE from './vendor/three/three.module.js';
const BOSS_MODEL_SLOTS = Object.freeze({
  'sanctum-warden': 'boss-aqueduct',
  'spire-oracle': 'boss-skybridge',
  'void-sovereign': 'boss-observatory',
  'eclipse-overlord': 'boss-abyss',
});
let modelEnhancer = null;
export function registerModelEnhancer(fn) { modelEnhancer = typeof fn === 'function' ? fn : null; }

// Business attachments stay on the entity root when its visual body is replaced.
function finishModel(g, meta, attachments = []) {
  const bodyRoot = new THREE.Group();
  bodyRoot.name = 'bodyRoot';bodyRoot.userData.isVisualBody = true;
  for (const child of [...g.children]) if (!attachments.includes(child.name)) bodyRoot.add(child);
  g.add(bodyRoot);g.userData.bodyRoot = bodyRoot;g.userData.visualSlot=meta.kind;
  g.userData.attachments = attachments;
  if(meta.procedural)g.userData.procedural=true;
  if (meta.entity) g.userData.entity = meta.entity;
  if(!meta.procedural)modelEnhancer?.(g, { ...meta, bodyRoot });
  return g;
}
const palette={ground:0xb9c1a8,path:0xcdd0bb,wall:0x727d6d,ink:0x26332b,yellow:0xfffa00,fire:0xffab48,wind:0x91e2cd,enemy:0xa36349};
const material=(color,extra={})=>new THREE.MeshStandardMaterial({color,roughness:.9,metalness:0,...extra});
export function mesh(geometry,color,extra={}){const m=new THREE.Mesh(geometry,material(color,extra));m.castShadow=true;m.receiveShadow=true;return m;}
export function box(w,h,d,color,x=0,y=0,z=0){const m=mesh(new THREE.BoxGeometry(w,h,d),color);m.position.set(x,y,z);return m;}
const auraTextures=new Map(),auraMaterials=new Map();
function createAuraTexture(style='rune'){
  if(auraTextures.has(style))return auraTextures.get(style);
  if(typeof document==='undefined'||typeof document.createElement!=='function')return null;
  const size=256,canvas=document.createElement('canvas');
  canvas.width=size;canvas.height=size;
  const ctx=canvas.getContext?.('2d');
  if(!ctx)return null;
  const c=size/2,rMax=size*0.49;
  const strokeArc=(r,a0,a1,lw,alpha)=>{
    ctx.strokeStyle=`rgba(255,255,255,${alpha})`;
    ctx.lineWidth=lw;
    ctx.lineCap='round';
    ctx.beginPath();ctx.arc(c,c,r,a0,a1);ctx.stroke();
  };
  if(style==='updraft-ribbon'){
    ctx.clearRect(0,0,size,size);
    const drawRibbon=(offsetX,width,alphaPeak)=>{
      for(let s=0;s<48;s++){
        const t0=s/48,t1=(s+1)/48;
        const env=Math.sin(Math.PI*t0)**1.4;
        if(env<0.02)continue;
        const x0=(offsetX+t0*size)%size,x1=x0+(size/48)*1.6;
        const y0=size*(1-t0),y1=size*(1-t1);
        const lw=width*(0.35+0.65*env);
        ctx.strokeStyle=`rgba(255,255,255,${(alphaPeak*env).toFixed(3)})`;
        ctx.lineWidth=lw;ctx.lineCap='round';
        for(const shift of [-size,0,size]){
          ctx.beginPath();ctx.moveTo(x0+shift,y0);ctx.lineTo(x1+shift,y1);ctx.stroke();
        }
      }
    };
    drawRibbon(0,18,0.86);
    drawRibbon(size*0.33,12,0.58);
    drawRibbon(size*0.67,15,0.72);
    const tex=new THREE.CanvasTexture(canvas);
    tex.wrapS=THREE.RepeatWrapping;tex.wrapT=THREE.ClampToEdgeWrapping;
    tex.needsUpdate=true;
    auraTextures.set(style,tex);return tex;
  }
  const wash=ctx.createRadialGradient(c,c,rMax*0.1,c,c,rMax);
  if(style==='swirl'){
    wash.addColorStop(0,'rgba(255,255,255,0)');
    wash.addColorStop(0.55,'rgba(255,255,255,0.08)');
    wash.addColorStop(0.84,'rgba(255,255,255,0.34)');
    wash.addColorStop(0.92,'rgba(255,255,255,0.68)');
    wash.addColorStop(1,'rgba(255,255,255,0)');
    ctx.fillStyle=wash;ctx.fillRect(0,0,size,size);
    for(let arm=0;arm<4;arm++){
      const base=arm*Math.PI*0.5;
      for(let s=0;s<28;s++){
        const t0=s/28,t1=(s+1)/28;
        const r0=rMax*(0.94-t0*0.42),r1=rMax*(0.94-t1*0.42);
        const a0=base+t0*2.05,a1=base+t1*2.05;
        const alpha=(1-t0)*0.82*(0.35+0.65*Math.sin(Math.PI*t0));
        ctx.strokeStyle=`rgba(255,255,255,${alpha.toFixed(3)})`;
        ctx.lineWidth=1.8+(1-t0)*6.2;ctx.lineCap='round';
        ctx.beginPath();
        ctx.moveTo(c+Math.cos(a0)*r0,c+Math.sin(a0)*r0);
        ctx.lineTo(c+Math.cos(a1)*r1,c+Math.sin(a1)*r1);
        ctx.stroke();
      }
    }
    for(let i=0;i<4;i++)strokeArc(rMax*0.92,i*Math.PI*0.5+0.12,i*Math.PI*0.5+0.62,2.6,0.72);
  }else if(style==='pulse'){
    wash.addColorStop(0,'rgba(255,255,255,0.06)');
    wash.addColorStop(0.56,'rgba(255,255,255,0.12)');
    wash.addColorStop(0.70,'rgba(255,255,255,0.38)');
    wash.addColorStop(0.84,'rgba(255,255,255,0.18)');
    wash.addColorStop(0.92,'rgba(255,255,255,0.82)');
    wash.addColorStop(1,'rgba(255,255,255,0)');
    ctx.fillStyle=wash;ctx.fillRect(0,0,size,size);
    strokeArc(rMax*0.89,0,Math.PI*2,4.2,0.92);
    strokeArc(rMax*0.68,0,Math.PI*2,2.6,0.62);
    for(let i=0;i<8;i++){
      const a=i*Math.PI*0.25,rx=c+Math.cos(a)*rMax*0.785,ry=c+Math.sin(a)*rMax*0.785;
      ctx.save();ctx.translate(rx,ry);ctx.rotate(a+Math.PI*0.25);
      ctx.fillStyle='rgba(255,255,255,0.82)';ctx.fillRect(-3.4,-3.4,6.8,6.8);ctx.restore();
    }
  }else if(style==='spore'){
    wash.addColorStop(0,'rgba(255,255,255,0.05)');
    wash.addColorStop(0.58,'rgba(255,255,255,0.16)');
    wash.addColorStop(0.83,'rgba(255,255,255,0.42)');
    wash.addColorStop(0.94,'rgba(255,255,255,0.62)');
    wash.addColorStop(1,'rgba(255,255,255,0)');
    ctx.fillStyle=wash;ctx.fillRect(0,0,size,size);
    ctx.strokeStyle='rgba(255,255,255,0.72)';ctx.lineWidth=3.6;ctx.beginPath();
    for(let i=0;i<=96;i++){
      const a=i/96*Math.PI*2;
      const rr=rMax*(0.85+0.045*Math.sin(a*3+0.5)+0.028*Math.cos(a*5-0.8));
      const x=c+Math.cos(a)*rr,y=c+Math.sin(a)*rr;
      if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);
    }
    ctx.closePath();ctx.stroke();
    for(let i=0;i<14;i++){
      const a=i/14*Math.PI*2+0.12*Math.sin(i*2.3);
      const rr=rMax*(0.72+0.16*((i*37%10)/10));
      const mx=c+Math.cos(a)*rr,my=c+Math.sin(a)*rr,rad=4+(i%3)*2.5;
      const g=ctx.createRadialGradient(mx,my,0,mx,my,rad);
      g.addColorStop(0,'rgba(255,255,255,0.95)');
      g.addColorStop(0.45,'rgba(255,255,255,0.42)');
      g.addColorStop(1,'rgba(255,255,255,0)');
      ctx.fillStyle=g;ctx.beginPath();ctx.arc(mx,my,rad,0,Math.PI*2);ctx.fill();
    }
  }else if(style==='spring'){
    wash.addColorStop(0,'rgba(255,255,255,0.14)');
    wash.addColorStop(0.55,'rgba(255,255,255,0.22)');
    wash.addColorStop(0.84,'rgba(255,255,255,0.48)');
    wash.addColorStop(0.95,'rgba(255,255,255,0.68)');
    wash.addColorStop(1,'rgba(255,255,255,0)');
    ctx.fillStyle=wash;ctx.fillRect(0,0,size,size);
    strokeArc(rMax*0.91,0,Math.PI*2,3.4,0.88);
    strokeArc(rMax*0.74,0,Math.PI*2,2.2,0.58);
    strokeArc(rMax*0.56,0,Math.PI*2,1.6,0.40);
    for(let i=0;i<6;i++)strokeArc(rMax*0.825,i*Math.PI/3+0.1,i*Math.PI/3+0.55,3.2,0.72);
  }else{
    wash.addColorStop(0,'rgba(255,255,255,0)');
    wash.addColorStop(0.62,'rgba(255,255,255,0.08)');
    wash.addColorStop(0.82,'rgba(255,255,255,0.34)');
    wash.addColorStop(0.90,'rgba(255,255,255,0.78)');
    wash.addColorStop(1,'rgba(255,255,255,0)');
    ctx.fillStyle=wash;ctx.fillRect(0,0,size,size);
    for(let i=0;i<3;i++){
      const a0=i*(Math.PI*2/3)+0.16;
      strokeArc(rMax*0.885,a0,a0+1.72,4.4,0.92);
      strokeArc(rMax*0.74,a0+0.35,a0+1.52,2.0,0.58);
    }
    for(let i=0;i<12;i++){
      const a=i*(Math.PI/6);
      ctx.strokeStyle=i%3===0?'rgba(255,255,255,0.92)':'rgba(255,255,255,0.55)';
      ctx.lineWidth=i%3===0?2.6:1.5;
      ctx.beginPath();
      ctx.moveTo(c+Math.cos(a)*rMax*0.755,c+Math.sin(a)*rMax*0.755);
      ctx.lineTo(c+Math.cos(a)*rMax*0.84,c+Math.sin(a)*rMax*0.84);
      ctx.stroke();
    }
    for(let i=0;i<4;i++){
      const a=i*Math.PI*0.5,rx=c+Math.cos(a)*rMax*0.885,ry=c+Math.sin(a)*rMax*0.885;
      ctx.save();ctx.translate(rx,ry);ctx.rotate(a+Math.PI*0.25);
      ctx.fillStyle='rgba(255,255,255,0.95)';ctx.fillRect(-3.8,-3.8,7.6,7.6);ctx.restore();
    }
  }
  const tex=new THREE.CanvasTexture(canvas);
  tex.needsUpdate=true;
  auraTextures.set(style,tex);
  return tex;
}
function auraMaterial(style,color,opacity,clippingPlanes){
  const tex=createAuraTexture(style);
  if(!tex)return null;
  if(clippingPlanes?.length){
    return new THREE.MeshBasicMaterial({map:tex,color,transparent:true,opacity,side:THREE.DoubleSide,depthWrite:false,clippingPlanes});
  }
  const key=`${style}:${color}:${opacity}`;
  if(!auraMaterials.has(key)){
    auraMaterials.set(key,new THREE.MeshBasicMaterial({map:tex,color,transparent:true,opacity,side:THREE.DoubleSide,depthWrite:false}));
  }
  return auraMaterials.get(key);
}
export function ring(radius,color,opacity=.7,style='rune',clippingPlanes=null){
  const mat=auraMaterial(style,color,opacity,clippingPlanes);
  const geo=mat?new THREE.PlaneGeometry(radius*2,radius*2):new THREE.RingGeometry(radius*.86,radius,48);
  const m=new THREE.Mesh(geo,mat||new THREE.MeshBasicMaterial({color,transparent:true,opacity,side:THREE.DoubleSide,depthWrite:false,...(clippingPlanes?.length?{clippingPlanes}:{})}));
  m.rotation.x=-Math.PI/2;m.position.y=.04;
  m.userData.isAuraRing=true;m.userData.baseOpacity=opacity;m.userData.auraStyle=style;
  if(mat&&!clippingPlanes?.length)m.userData.sharedAuraMaterial=true;
  return m;
}
const swordShapes={balanced:[.11,.74,.26],greatsword:[.22,.98,.33],rapier:[.047,.83,.18]};
export const WEAPON_TRAIL_PROFILES = {
  balanced: { color: 0xaef2e0, width: 0.11, length: 0.92, maxOpacity: 0.42, fadePower: 1.4 },
  greatsword: { color: 0xffc663, width: 0.24, length: 1.24, maxOpacity: 0.56, fadePower: 1.0 },
  rapier: { color: 0xbde8ff, width: 0.055, length: 1.04, maxOpacity: 0.48, fadePower: 1.9 },
};
const enchantColors={fire:0xff8a36,wind:0x79d9cf,lightning:0xccb5ff,ice:0x8edfff,plant:0x8ac85e,space:0x7692ff,shadow:0xab65c9};
export function heroModel(weapon='balanced'){
  const g=new THREE.Group();g.add(box(.48,.7,.33,palette.ink,0,.61,0));
  const head=mesh(new THREE.SphereGeometry(.23,8,6),0xdacfb5);head.position.y=1.17;g.add(head);
  g.add(box(.5,.09,.35,palette.yellow,0,.96,0));
  g.add(box(.16,.27,.17,0x202821,-.13,.16,0),box(.16,.27,.17,0x202821,.13,.16,0));
  g.add(box(.48,.08,.4,0x3d4b3c,0,1.33,0),ring(.48,0xf5f6e5));
  const scarf=box(.14,.44,.045,palette.yellow,.23,.72,.2);scarf.rotation.z=-.2;g.add(scarf);
  // Capture the procedural body before the shared sword and scene attachments arrive.
  const bodyResources=g.children.flatMap(child=>child.userData?.sharedAuraMaterial?[child.geometry]:[child.geometry,child.material]);
  g.userData.releaseModel=()=>{
    for(const resource of bodyResources)resource.dispose();
    bodyResources.length=0;
  };
  const sword=new THREE.Group();sword.name='heroSword';sword.userData.socket='handR';sword.position.set(.34,.68,.22);
  g.userData.swordSocket={x:-.34,y:.72,z:.24,position:[-.34,.72,.24],rotation:[.32,0,-.14],rx:.32,ry:0,rz:-.14,rotX:.32,rotY:0,rotZ:-.14};
  const blade=piece(sword,'剑刃','box',0xe3ecd8,[1,1,.045]);
  const guard=piece(sword,'护手','box',0xdca83b,[1,.065,.078],[0,.13,0]);
  const grip=piece(sword,'剑柄','box',palette.ink,[.065,.26,.065]);
  const glbHolder=new THREE.Group();glbHolder.name='glbHolder';
  const glow=new THREE.Mesh(geometry('torus'),new THREE.MeshBasicMaterial({color:0xfffa00,transparent:true,opacity:.35,depthWrite:false}));
  glow.name='swordEnchantGlow';
  const edge=new THREE.Mesh(geometry('box'),new THREE.MeshBasicMaterial({color:0xfffa00,transparent:true,opacity:.68,depthWrite:false}));
  edge.name='swordEnchantEdge';
  const trailMat = new THREE.MeshBasicMaterial({
    color: 0xaef2e0, transparent: true, opacity: 0, depthWrite: false,
    blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  const trail = new THREE.Mesh(geometry('box'), trailMat);
  trail.name = 'weaponTrailRibbon';
  trail.visible = false;
  sword.add(trail);
  sword.add(glbHolder,glow,edge);
  g.add(sword);
  g.userData.syncSwordVisibility=({slashing}={})=>{
    const data=g.userData;
    data.slashing=Boolean(slashing??data.slashing);
    const body=data.bodyRoot;
    const builtIn=body?.userData.modelSlot==='hero' && data.weapon==='balanced' &&
      !Object.hasOwn(enchantColors,data.enchantElement) && !data.slashing;
    sword.visible=!builtIn;
    const silverSword=body?.getObjectByName('hero_sword');
    if(silverSword)silverSword.visible=builtIn;
  };
  const clearWeapon=()=>{
    delete glbHolder.userData.request;
    // Object3D.clone borrows prototype geometry, materials and skeletons.
    glbHolder.traverse(node=>{if(node.isInstancedMesh)node.dispose();});
    glbHolder.clear();
  };
  function syncTrailAppearance() {
    const { weapon, enchantElement } = g.userData;
    const profile = Object.hasOwn(WEAPON_TRAIL_PROFILES, weapon) ? WEAPON_TRAIL_PROFILES[weapon] : WEAPON_TRAIL_PROFILES.balanced;
    g.userData.trailProfile = profile;
    trailMat.color.setHex(profile.color);
    if (Object.hasOwn(enchantColors, enchantElement)) trailMat.color.lerp(edge.material.color, 0.4);
  }
  /** 拖尾跟随剑座，在挥砍中段按武器宽度、长度和衰减曲线显形。 */
  g.userData.updateWeaponTrail = ({ active = false, progress = 0 } = {}) => {
    if (!active || progress <= 0.04 || progress >= 0.96) {
      trail.visible = false;
      trailMat.opacity = 0;
      return;
    }
    const prof = g.userData.trailProfile || WEAPON_TRAIL_PROFILES.balanced;
    const arc = Math.sin(Math.PI * progress);
    trail.visible = true;
    trail.scale.set(prof.width * (0.7 + 0.55 * arc), prof.length * (0.8 + 0.3 * arc), 0.014);
    trail.position.set(-prof.width * 0.65, 0.16 + prof.length * 0.48, -0.09);
    trail.rotation.set(0.18, 0, 0.14 * (1 - progress));
    trailMat.opacity = Math.pow(Math.max(0, arc), prof.fadePower) * prof.maxOpacity;
  };
  g.userData.setWeapon=weapon=>{
    const [width,length,guardWidth]=Object.hasOwn(swordShapes,weapon)?swordShapes[weapon]:swordShapes.balanced;
    blade.scale.set(width,length,.045);blade.position.y=.16+length/2;
    guard.scale.x=guardWidth;
    glow.scale.set(width*1.65,length*1.06,.5);glow.position.copy(blade.position);glow.position.z=.03;
    edge.scale.set(Math.max(.016,width*.24),length*.98,.018);edge.position.copy(blade.position);edge.position.setX(width*.43);edge.position.z=.036;
    clearWeapon();
    blade.visible=guard.visible=grip.visible=true;
    g.userData.weapon=weapon;
    g.userData.syncSwordVisibility();
    syncTrailAppearance();
  };
  g.userData.setWeaponEnchant=element=>{
    const active=Object.hasOwn(enchantColors,element);
    glow.visible=edge.visible=active;
    if(active){glow.material.color.setHex(enchantColors[element]);edge.material.color.setHex(enchantColors[element]);}
    g.userData.enchantElement=element;
    g.userData.syncSwordVisibility();
    syncTrailAppearance();
  };
  g.userData.releaseWeapon=()=>{clearWeapon();glow.material.dispose();edge.material.dispose();trailMat.dispose();};
  g.userData.setWeapon(weapon);
  g.userData.setWeaponEnchant();
  return finishModel(g,{kind:'hero'},['heroSword']);
}

/** 建筑、野外与兵种共用的六套主题色，独立于碰撞数据。 */
export const THEME_PALETTES={
  outpost:{sky:0xcbd2c1,cave:0x1d2725,floor:0xb6bca8,wall:0x727d76,roof:0x52695f,path:0xcbd0b5,grass:0x9fab8c,moss:0x889c7c,shale:0xafb9aa,trunk:0x636c52,crown:0x5e7961,crownTip:0x81977a,rock:0x839081,armor:0x465e55,accent:0x94aa98,glow:0xd9f89a},
  T1:{sky:0xe5b899,cave:0x50352c,floor:0xc79269,wall:0x9a5940,roof:0x754731,path:0xdcb084,grass:0xba865b,moss:0x9d744c,shale:0xcb9574,trunk:0x745037,crown:0x9c8148,crownTip:0xc5a266,rock:0xa66248,armor:0x8d4130,accent:0xc78c56,glow:0xffbd59},
  T2:{sky:0x9cc9cb,cave:0x123639,floor:0x608f91,wall:0x37676c,roof:0x285357,path:0x6a9a9c,grass:0x477773,moss:0x315e5d,shale:0x649f9c,trunk:0x32534e,crown:0x397f79,crownTip:0x70afa4,rock:0x377e88,armor:0x254d60,accent:0x568d9a,glow:0x70ffe7},
  T3:{sky:0xbcb59c,cave:0x202321,floor:0x77765a,wall:0x383f39,roof:0x30372f,path:0x8c8768,grass:0x666e54,moss:0x434c40,shale:0x5e6558,trunk:0x3f4434,crown:0x596349,crownTip:0x9a9360,rock:0x363e3e,armor:0x303b3d,accent:0xb59b52,glow:0xffda75},
  T4:{sky:0xb9d1b3,cave:0x172b26,floor:0x90a58a,wall:0x536d59,roof:0x425e50,path:0xa7b69a,grass:0x698b59,moss:0x50774f,shale:0x889e88,trunk:0x554d37,crown:0x497c50,crownTip:0x98c278,rock:0x607d70,armor:0x3d5954,accent:0xbdc88a,glow:0x9effd0},
  T5:{sky:0xaaa0c6,cave:0x20132f,floor:0x827593,wall:0x51415f,roof:0x392d49,path:0x9a89ad,grass:0x6c587c,moss:0x514260,shale:0x847498,trunk:0x4a3a56,crown:0x66517b,crownTip:0xab87cc,rock:0x68527f,armor:0x392e4d,accent:0xb793d8,glow:0xe1a7ff},
  skybridge:{sky:0xc4dfe6,cave:0x1b3036,floor:0xbdc9cd,wall:0x65808b,roof:0x485f6b,path:0xd1dbe0,grass:0x8eaeb5,moss:0x6d9398,shale:0x9fb4bd,trunk:0x52656e,crown:0x63989e,crownTip:0x94cfc9,rock:0x6e8791,armor:0x3f5b66,accent:0x8be9de,glow:0x7ffce8},
  aqueduct:{sky:0x9dbda9,cave:0x13261f,floor:0x6d877a,wall:0x3c5b4f,roof:0x2a4239,path:0x7e998b,grass:0x4b7561,moss:0x375d4c,shale:0x658075,trunk:0x3b4d3f,crown:0x3e7552,crownTip:0x79b37c,rock:0x43665b,armor:0x2e4a44,accent:0x88bf7c,glow:0x9eff72},
  observatory:{sky:0xaeb9dc,cave:0x171b30,floor:0x8690b2,wall:0x475075,roof:0x333b5c,path:0x99a3c7,grass:0x646e94,moss:0x4d5678,shale:0x7b85aa,trunk:0x444969,crown:0x5c6999,crownTip:0x94a3d6,rock:0x535e87,armor:0x363e61,accent:0xdcc57a,glow:0x8edaff},
};
const textures=new Map();
const css=c=>'#'+c.toString(16).padStart(6,'0');
/** 低噪点手绘风纹理；无画布的后端只读取模型和主题色。 */
export function themeTexture(themeKey='outpost',surfaceKind='floor'){
  if(typeof document==='undefined')return null;
  const key=`${themeKey}:${surfaceKind}`;if(textures.has(key))return textures.get(key);
  const p=THEME_PALETTES[themeKey]||THEME_PALETTES.outpost;
  const canvas=document.createElement('canvas');canvas.width=canvas.height=256;const c=canvas.getContext('2d');
  const base=p[surfaceKind]??p.floor;c.fillStyle=css(base);c.fillRect(0,0,256,256);
  const roof=surfaceKind==='roof',wall=surfaceKind==='wall';
  const line=(points,color,width=2)=>{c.strokeStyle=color;c.lineWidth=width;c.beginPath();points.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.stroke();};
  if(themeKey==='T1'){
    for(let y=0;y<=256;y+=wall?32:64){line([[0,y+5],[64,y],[128,y+7],[192,y+2],[256,y+5]],'#683d2b',3);line([[0,y+12],[80,y+8],[180,y+15],[256,y+12]],'#e5b183',2);}
    line([[44,0],[49,43],[32,62],[40,95]],'#754431');line([[204,256],[198,214],[214,190],[208,163]],'#754431');
  }else if(themeKey==='T2'){
    for(let x=0;x<=256;x+=64){line([[x,0],[x,256]],'#244f58',3);line([[0,x],[256,x]],'#244f58',3);}
    for(let x=32;x<256;x+=64)for(let y=32;y<256;y+=64)line([[x,y-15],[x+15,y],[x,y+15],[x-15,y],[x,y-15]],'#8fb5ac',2);
    line([[0,148],[38,148],[54,132],[82,132],[98,148],[148,148],[164,164],[208,164],[224,148],[256,148]],'#72d7c9',3);
  }else if(themeKey==='T3'){
    c.fillStyle='#272e2c';for(let y=6;y<256;y+=64)for(let x=6;x<256;x+=128)c.fillRect(x,y,116,52);
    for(let y=0;y<=256;y+=64)line([[0,y],[256,y]],'#9d8444',3);
    line([[0,32],[64,32],[80,48],[176,48],[192,32],[256,32]],'#b9a057',3);
    for(let y=12;y<256;y+=64)for(let x=12;x<256;x+=32){c.fillStyle='#d0b976';c.fillRect(x,y,3,3);}
  }else if(themeKey==='T4'){
    for(let x=16;x<256;x+=48)line([[x,0],[x+12,64],[x-8,128],[x+10,192],[x,256]],'#456b4b',3);
    for(let x=32;x<256;x+=64)for(let y=32;y<256;y+=64)line([[x,y-20],[x+20,y],[x,y+20],[x-20,y],[x,y-20]],'#b4d3b1',2);
  }else if(themeKey==='T5'){
    for(let y=0;y<256;y+=64){line([[0,y],[64,y+16],[128,y],[192,y+16],[256,y]],'#392646',4);line([[0,y+6],[128,y+6],[144,y+22],[256,y+22]],'#c49de6',2);}
    for(let x=32;x<256;x+=64)line([[x,0],[x,256]],'#59436e',2);
  }else if(themeKey==='skybridge'){
    for(let y=0;y<=256;y+=wall?40:64){line([[0,y],[256,y]],'#4d6772',3);for(let x=(y%128?64:0);x<256;x+=128)line([[x,y],[x,y+64]],'#8ee6dc',2);}
    line([[0,128],[64,96],[128,128],[192,96],[256,128]],'#dcf5f7',2);
  }else if(themeKey==='aqueduct'){
    for(let x=0;x<=256;x+=48)line([[x,0],[x,256]],'#264037',3);
    for(let y=24;y<256;y+=64)line([[0,y],[48,y-10],[96,y],[144,y+10],[192,y],[256,y-6]],'#87c981',2);
  }else if(themeKey==='observatory'){
    for(let y=0;y<256;y+=64){line([[0,y],[256,y]],'#353e61',3);line([[0,y+32],[256,y+32]],'#97a8db',1.5);}
    for(let x=64;x<256;x+=128)line([[x-24,64],[x,40],[x+24,64],[x,88],[x-24,64]],'#e6cf85',2);
  }else{
    for(let y=0;y<=256;y+=wall?48:64){line([[0,y],[256,y]],'#536963',3);for(let x=(y%128?64:0);x<256;x+=128)line([[x,y],[x,y+64]],'#536963',3);}
    c.fillStyle='#68816a';for(let i=0;i<26;i++)c.fillRect((i*83)%256,(i*41)%256,3+i%4,2);
  }
  c.fillStyle=themeKey==='T1'?'#e7bc88':'#ffffff';c.globalAlpha=.12;
  for(let i=0;i<32;i++)c.fillRect((i*73+19)%256,(i*97+31)%256,2+i%3,1);c.globalAlpha=1;
  if(roof)for(let i=0;i<256;i+=32)line([[i,0],[i,256]],'#182a2a66',3);
  const t=new THREE.CanvasTexture(canvas);t.colorSpace=THREE.SRGBColorSpace;t.wrapS=t.wrapT=THREE.RepeatWrapping;if(wall)t.repeat.set(4,2);
  textures.set(key,t);return t;
}

/** 所有模型共享单位几何与材质，动画仅修改变换。 */
const geometries=new Map(),materials=new Map();
function geometry(kind){
  if(!geometries.has(kind))geometries.set(kind,kind==='box'?new THREE.BoxGeometry(1,1,1):kind==='crystal'?new THREE.OctahedronGeometry(.5):kind==='cone'?new THREE.ConeGeometry(.5,1,3):kind==='orb'?new THREE.IcosahedronGeometry(.5,0):kind==='torus'?new THREE.TorusGeometry(.5,.045,4,24):kind==='ring'?new THREE.RingGeometry(.86,1,40):kind==='disc'?new THREE.PlaneGeometry(2,2):kind==='ribbon-cyl'?new THREE.CylinderGeometry(.5,.5,1,24,1,true):new THREE.CylinderGeometry(.5,.5,1,kind==='octagon'?8:10));
  return geometries.get(kind);
}
function sharedMaterial(color,glow=false,opacity=1){
  const key=`${color}:${glow}:${opacity}`;
  if(!materials.has(key))materials.set(key,new THREE.MeshStandardMaterial({color,roughness:glow?.4:.83,metalness:glow?.4:.15,emissive:glow?color:0,emissiveIntensity:glow?.65:0,transparent:opacity<1,opacity,depthWrite:opacity===1,side:THREE.DoubleSide,flatShading:true}));
  return materials.get(key);
}
function piece(g,name,kind,color,size,pos=[0,0,0],glow=false,opacity=1){
  const m=new THREE.Mesh(geometry(kind),sharedMaterial(color,glow,opacity));m.name=name;m.scale.set(...size);m.position.set(...pos);m.castShadow=m.receiveShadow=opacity===1;g.add(m);return m;
}
function halo(g,name,r,color,y=.04,opacity=.70,style='rune',clippingPlanes=null){
  const mat=auraMaterial(style,color,opacity,clippingPlanes);
  const m=mat?new THREE.Mesh(geometry('disc'),mat):piece(g,name,'ring',color,[r,r,r],[0,y,0],true,opacity);
  if(mat){m.name=name;m.scale.set(r,r,r);m.position.set(0,y,0);m.castShadow=m.receiveShadow=false;g.add(m);}
  m.rotation.x=-Math.PI/2;
  m.userData.isAuraRing=true;m.userData.baseOpacity=opacity;m.userData.auraStyle=style;
  return m;
}

function attachSpeciesParts(g,species){
  const attachments=[];
  const organ=(name,x,y,z)=>{
    const group=new THREE.Group();group.name=name;group.position.set(x,y,z);
    attachments.push(name);g.add(group);return group;
  };
  switch(species){
    case 'moss-burrower': {
      const shell=organ('苔岩背甲',0,.95,-.42);
      piece(shell,'苔岩甲片','orb',0x81915f,[1.18,.68,.9]);
      const claws=organ('前探钻爪',0,.31,.45);
      for(const side of [-1,1])piece(claws,'钻爪','cone',0xd9f89a,[.26,.68,.24],[side*.32,0,.21],true).rotation.x=Math.PI/2;
      break;
    }
    case 'root-warden': {
      const shield=organ('盘根木盾',-.52,.74,.5);
      piece(shield,'木盾','octagon',0x81915f,[.74,.19,.87]).rotation.x=Math.PI/2;
      for(const side of [-1,1])piece(shield,'盘根','box',0xc5a266,[.105,.74,.08],[side*.16,0,.12]).rotation.z=side*.34;
      const crown=organ('古树荆冠',0,1.55,.06);
      for(const side of [-1,0,1])piece(crown,'枝刺','cone',0xa7b69a,[.16,.49,.16],[side*.28,.12,0]).rotation.z=-side*.45;
      break;
    }
    case 'prism-eye': {
      const core=organ('虚空棱镜核',0,1.03,.46);
      piece(core,'棱镜','crystal',0xbbebff,[.56,.83,.46],[0,0,0],true);
      const rings=organ('双悬浮环',0,.83,0);
      for(const side of [-1,1])piece(rings,'悬浮环','torus',0xceadff,[1.58,1.58,1],[0,side*.23,0],true,.74).rotation.x=Math.PI/2+side*.35;
      break;
    }
    case 'mycelia-broodmother': {
      const cluster=organ('菌丝孢卵囊',0,.77,-.55);
      for(const side of [-1,0,1])piece(cluster,'孢卵','orb',side?0x83dbc2:0x9effd0,[.52,.67,.55],[side*.35,side?0:.21,-.16],true);
      break;
    }
    case 'shadow-hound': {
      const wings=organ('幽影骨翼',0,.88,-.23),horns=organ('暗紫双角',0,1.45,.17);
      for(const side of [-1,1]){
        piece(wings,'骨翼','cone',0xab87cc,[.34,.93,.22],[side*.59,.13,-.16]).rotation.z=-side*1.03;
        piece(horns,'幽影角','cone',0x80669a,[.17,.48,.16],[side*.28,.12,0],true).rotation.z=-side*.33;
      }
      break;
    }
    case 'echo-mimic': {
      const mirror=organ('拟态镜面',0,.91,.41);
      piece(mirror,'镜框','octagon',0xb793d8,[.68,.15,.83]).rotation.x=Math.PI/2;
      piece(mirror,'镜心','octagon',0x9ce7ff,[.54,.08,.64],[0,0,.09],true).rotation.x=Math.PI/2;
      const crystals=organ('双奥术晶',0,1.17,0);
      for(const side of [-1,1])piece(crystals,'奥术晶','crystal',0xceadff,[.26,.53,.23],[side*.63,0,0],true);
      break;
    }
  }
  return attachments;
}

/** 突袭兽、棘刺哨兵与重装守卫的轮廓、武器和姿态各不相同。 */
export function buildEnemyModel(e,themeKey='outpost',time=0){
  const theme=THEME_PALETTES[themeKey]||THEME_PALETTES.outpost,g=new THREE.Group();
  const p={...theme,accent:new THREE.Color(theme.accent).multiplyScalar(1.18).getHex()};
  const elite=e.elite===true||(e.baseMaxHp??e.maxHp)>=100||e.kind==='elite',ranger=e.kind==='ranger'&&!elite;
  g.name=elite?'精锐裂岩守卫':ranger?'棘刺哨兵':'突袭兽';
  const body=new THREE.Group();body.name='躯干';body.position.y=ranger?.95:.83;g.add(body);
  piece(body,'胸部装甲','box',p.armor,[elite?.95:.65,.7,.48]);
  const breast=piece(body,'斜胸护板','box',p.accent,[elite?1.03:.73,.34,.18],[0,.12,.27]);breast.rotation.x=-.22;
  piece(body,'腰甲','octagon',p.accent,[.6,.16,.5],[0,-.42,0]);
  const core=piece(body,'共鸣胸核','crystal',p.glow,[ranger?.42:.26,ranger?.54:.3,.22],[0,.12,.4],true);
  const head=new THREE.Group();head.name='头盔';head.position.set(0,.59,ranger?0:.17);body.add(head);
  piece(head,'棱面头盔','orb',p.armor,[.52,.52,.5]);piece(head,'眉甲','box',p.accent,[.56,.1,.24],[0,.08,.19]);
  for(const s of [-1,1]){
    piece(head,'兽瞳','box',p.glow,[.1,.08,.06],[s*.14,0,.25],true);
    const horn=piece(head,'头盔双角','cone',p.accent,[.13,.43,.15],[s*.25,.29,0]);horn.rotation.z=-s*.35;
  }
  const leftArm=new THREE.Group(),rightArm=new THREE.Group();
  leftArm.name='左臂';rightArm.name='右臂';
  for(const [arm,s] of [[leftArm,-1],[rightArm,1]]){
    arm.position.set(s*(elite?.63:.47),.22,0);body.add(arm);
    piece(arm,'上臂','box',p.armor,[.22,.46,.25],[0,-.2,0]);
    const shoulder=piece(arm,'三角肩甲','cone',p.accent,[elite?.62:.45,.35,.48],[0,.1,0]);shoulder.rotation.z=s*.3;
    if(elite)piece(arm,'重装肩甲外层','box',p.armor,[.55,.15,.57],[s*.08,.28,0]);
    piece(arm,'腕甲','box',p.accent,[.29,.29,.3],[0,-.53,.1]);
    if(!ranger&&!elite)for(const dx of [-.09,.09]){const claw=piece(arm,'发光爪刃','cone',p.glow,[.08,.5,.1],[dx,-.65,.32],true);claw.rotation.x=-1.05;}
  }
  if(ranger){
    piece(body,'立领','box',p.accent,[.83,.25,.4],[0,.41,-.04]);
    const cape=piece(body,'长披风','cone',p.armor,[1.05,1.35,.3],[0,-.12,-.32]);cape.rotation.z=Math.PI;
    const crown=piece(head,'环形冠冕','torus',p.glow,[.95,.95,.95],[0,.23,0],true);crown.rotation.x=Math.PI/2;
    piece(leftArm,'小型护盾','octagon',p.accent,[.52,.14,.65],[-.15,-.4,.24]).rotation.x=Math.PI/2;
    piece(rightArm,'悬浮枪管','octagon',p.armor,[.3,.8,.3],[.08,-.32,.44]).rotation.x=Math.PI/2;
    piece(rightArm,'发射棱晶','crystal',p.glow,[.25,.25,.6],[.08,-.32,.83],true);
    halo(g,'悬浮底环',.6,p.glow,.17,.55);
    for(const s of [-1,1])piece(g,'浮悬胫甲','cone',p.accent,[.23,.55,.27],[s*.2,.42,0]);
  }else{
    body.rotation.x=.15;
    for(const s of [-1,1]){
      piece(g,'反关节腿甲','box',p.armor,[.27,.4,.29],[s*.27,.47,-.12]).rotation.x=-.35;
      piece(g,'兽腿胫甲','box',p.accent,[.21,.32,.23],[s*.27,.24,.02]).rotation.x=.4;
      piece(g,'爪足','box',p.armor,[.33,.16,.48],[s*.27,.09,.15]);
    }
    for(let i=0;i<3;i++)piece(body,elite?'背部大晶柱':'锋利背刺',elite?'crystal':'cone',elite?p.glow:p.accent,[elite?.34:.16,.5+i*.12,.28],[(i-1)*.3,.34,-.36],elite).rotation.x=-.5;
  }
  if(elite){
    piece(rightArm,'裂岩锤柄','octagon',p.accent,[.12,1.3,.12],[0,-.5,.28]);
    piece(rightArm,'裂岩重锤','box',p.armor,[.95,.42,.48],[0,-1.02,.28]);
    piece(rightArm,'锤面晶刃','crystal',p.glow,[1.2,.25,.43],[0,-1.02,.29],true);
    piece(leftArm,'副手重刃','cone',p.glow,[.25,.82,.32],[0,-.85,.2],true).rotation.z=Math.PI;
    g.scale.setScalar(1.35);
  }
  const hp=piece(g,'生命条','box',0xe99a6c,[1,.065,.07],[0,elite?2.08:1.95,0]);
  const windupRing=halo(g,'蓄力预警环',1.1,0xff8c42,.055,.38);windupRing.visible=false;
  Object.assign(g.userData,{hp,body,leftArm,rightArm,head,core,windupRing,isEnemy:true});
  const bossSlot=typeof e.bossProfile==='string'&&Object.hasOwn(BOSS_MODEL_SLOTS,e.bossProfile)?BOSS_MODEL_SLOTS[e.bossProfile]:null;
  const modelSlot=bossSlot||(e.kind==='defector'?'defector':(elite?'elite':e.kind));
  const organs=attachSpeciesParts(g,e.archetype??e.kind);
  finishModel(g,{kind:modelSlot,entity:e,themeKey},['生命条','蓄力预警环',...organs]);
  if(elite||e.boss||e.kind==='defector')attachRankRings(g,e.boss||e.kind==='defector');
  if(e.archetype==='shieldbearer'){
    const broken=e.shieldBrokenUntil>time, metal=broken?0xb23f36:0x333e43, gold=broken?0xff6946:0xedbd55;
    const shield=new THREE.Group();shield.name='晶石塔盾';shield.position.set(-.23,.98,.62);g.add(shield);
    piece(shield,'玄铁盾面','box',metal,[.83,1.4,.22],[0,0,0],false,broken?.45:1);
    for(const side of [-1,1])piece(shield,'金纹护边','box',gold,[.065,1.46,.25],[side*.39,0,0],true);
    piece(shield,'盾心','crystal',gold,[.39,.84,.22],[0,0,.18],true);
    piece(g,'战锤锤柄','octagon',0xa18452,[.12,1.03,.12],[.55,.84,.37]);
    piece(g,'战锤锤头','box',metal,[.62,.33,.41],[.55,1.32,.37]);
    g.userData.brokenShield=broken?shield:null;
  }else if(e.archetype==='spore-bomber'){
    const sacs=new THREE.Group();sacs.name='发光毒囊';sacs.position.set(0,1.14,-.46);g.add(sacs);
    for(const [x,y,diameter] of [[0,.16,.85],[-.36,0,.48],[.36,-.07,.54]])
      piece(sacs,'孢囊','orb',e.fuseUntil>time?0xffa43b:0xc9fa63,[diameter,diameter,diameter],[x,y,0],true);
    g.userData.sacs=sacs;
  }else if(e.archetype==='spell-weaver'){
    const wheels=[0,1].map(i=>{
      const wheel=piece(g,'浮空奥术法轮','torus',i?0xceadff:0x7ddfff,[1.8+i*.28,1.8+i*.28,1],[0,.92+i*.26,0],true,.78);
      wheel.rotation.x=Math.PI/2+(i?.36:-.36);return wheel;
    });
    g.userData.wheels=wheels;
    for(const x of [-.26,0,.26])piece(g,'织法晶冠','crystal',0xbbebff,[.19,.48,.19],[x,2.08-Math.abs(x)*.5,0],true);
  }
  attachMonsterMagic(g,e);
  if(e.staggerUntil>time)halo(g,'破防金环',1.18,0xffda75,.08,.84);
  if(e.poiKind==='hunt-circle'){
    halo(g,'狩猎符环',1.32,0xffb75a);
    for(const side of [-1,1])piece(g,'猎首角标','cone',0xffcf76,[.16,.56,.18],[side*.21,2.42,0],true).rotation.z=-side*.46;
  }
  return g;
}

const PROP_ELEMENTS={plant:0x8ac85e,ice:0x8edfff,lightning:0xccb5ff,fire:0xff8a36,wind:0x79d9cf,space:0x7692ff,shadow:0xab65c9};
// Shared open bands let the terrain and original GLB show through the runes.
function runeBand(kind){
  if(!geometries.has(kind)){
    const lightning=kind==='ward-arc',n=lightning?36:16;
    const geo=new THREE.RingGeometry(.95,1,n);
    geo.rotateX(-Math.PI/2);
    const pos=geo.attributes.position;
    for(let i=0;i<pos.count;i++){
      const tooth=(i%(n+1))%2,d=lightning?1:tooth?.76:1;
      pos.setXYZ(i,pos.getX(i)*d,lightning?tooth*.14:0,pos.getZ(i)*d);
    }
    geometries.set(kind,geo);
  }
  return geometries.get(kind);
}
function luminous(geo,color,opacity,wireframe=false){
  const key=`rune:${color}:${opacity}:${wireframe}`;
  if(!materials.has(key))materials.set(key,new THREE.MeshBasicMaterial({
    color,opacity,wireframe,side:THREE.DoubleSide,blending:THREE.AdditiveBlending,transparent:true,depthWrite:false,
  }));
  return new THREE.Mesh(geo,materials.get(key));
}
function attachRankRings(g,boss){
  const radius=(boss?1.65:1.45)/g.scale.x;
  g.userData.rankRings=[0,1].map(i=>{
    const color=boss?(i?0xff8291:0xfe304f):(i?0xffec96:0xffb83b);
    const ring=luminous(runeBand('rank-star'),color,i?.87:.98);
    ring.name=boss?'宿敌符文环':'精锐星环';
    ring.scale.setScalar(radius*(i?.79:1));ring.position.y=.055+i*.012;
    g.add(ring);return ring;
  });
}
function attachWard(g,ward){
  const shell=new THREE.Group();shell.name='护甲晶壳';shell.position.y=1;
  if(ward==='magic'){
    if(!geometries.has('ward-hex'))geometries.set('ward-hex',new THREE.CylinderGeometry(.84,.79,1.63,6,1,true));
    const hex=geometries.get('ward-hex');
    shell.add(luminous(hex,0x99e9ff,.79,true),luminous(hex,0x72ceff,.14));
  }else{
    const storm=ward==='overcharge';
    for(const side of [-1,1]){
      const hoop=luminous(storm?runeBand('ward-arc'):geometry('torus'),storm?0xffd668:0x64f5b3,.8);
      hoop.scale.setScalar(storm?.94:1.92);
      hoop.rotation.x=storm?side*.35:Math.PI/2+side*.49;
      hoop.position.y=side*.24;
      shell.add(hoop);
    }
  }
  g.add(shell);g.userData.wardShell=shell;
}
function attachMonsterMagic(g,e){
  const marks=(e.spellAffixes||[]).map(id=>AFFIX_CATALOG[id]).filter(Boolean);
  for(const adaptation of e.adaptations||[])marks.push({name:adaptation,element:adaptation.replace(/^adapt-/,'')});
  if(!marks.length && Array.isArray(e.directorElements)){
    for(const el of e.directorElements)if(PROP_ELEMENTS[el])marks.push({name:el,element:el});
  }
  if(e.ward)attachWard(g,e.ward);
  if(marks.length){
    halo(g,'源系光环',.82,PROP_ELEMENTS[marks[0].element]??0xffcb71,.07,.76);
    const sigils=new THREE.Group();sigils.name='源系棱晶';sigils.position.y=1.62;g.add(sigils);
    marks.forEach((mark,i)=>{
      const a=i*2*Math.PI/marks.length;
      piece(sigils,mark.name,'crystal',PROP_ELEMENTS[mark.element]??0xffcb71,[.25,.42,.25],[.85*Math.cos(a),0,.85*Math.sin(a)],true);
    });
    g.userData.sigils=sigils;
  }
  if(e.wardShield>0)piece(g,'织盾球壳','orb',0x9ce7ff,[1.95,2.35,1.85],[0,1,0],true,.24);
  return g;
}
function buildPortal(g,e){
  const color=e.active?({relic:0xffcb59,research:0x67c5ff,salvage:0x85ed99,fountain:0xc592ff,'boon-upgrade':0xffc857,'abyss-temper':0xff7b47})[e.portalOption?.rewardType]||0x67c5ff:0x9e3547;
  const height=1.55;
  for(const side of [-1,1]){
    piece(g,'裂隙门墩','octagon',0x4d565b,[.72,.3,.82],[side*1.14,.15,0]);
    piece(g,'玄石立柱','box',0x566166,[.4,1.35,.5],[side*1.14,.9,0]);
  }
  for(let i=0;i<9;i++){
    const a=i*Math.PI/8;
    piece(g,'拱顶楔石','box',i===4?0xbea274:0x586369,[.45,.49,.56],[1.14*Math.cos(a),height+1.14*Math.sin(a),0]).rotation.z=a;
  }
  const vortex=g.userData.vortex=new THREE.Group();vortex.name='portalVortex';vortex.position.y=height;g.add(vortex);
  piece(vortex,'裂隙光幕','orb',color,[2.04,2.3,.11],[0,0,0],true,.42);
  piece(vortex,'符印门环','torus',color,[2.1,2.1,.8],[0,0,.12],true);
  for(let arm=0;arm<2;arm++)for(let i=0;i<7;i++){
    const a=arm*Math.PI+i*.38,r=.2+.105*i;
    piece(vortex,'漩涡符文','crystal',color,[.11,.25,.08],[r*Math.cos(a),r*Math.sin(a),.16],true).rotation.z=a;
  }
  if(!e.active){
    const locks=new THREE.Group();locks.name='portalLocks';g.add(locks);
    for(const side of [-1,1])piece(locks,'封印锁链','box',0x952c3d,[.12,1.9,.12],[0,height,.23],true).rotation.z=side*.75;
  }
  return finishModel(g,{kind:'abyss-portal',entity:e},['portalVortex','portalLocks']);
}
function buildFieldModel(g,e){
  const k=e.raidSpring?'glimmer-spring':e.poiKind;
  const color=({ 'element-altar':PROP_ELEMENTS[e.element], 'field-anvil':0xffac58, 'glimmer-spring':0x75e7dc,
    'puzzle-stash':0xae98ff,'corrupt-obelisk':0xc96fe8 })[k]||0x94c5ff;
  const glow=e.claimed?0x788579:color;
  const fieldRing=halo(g,'野外刻印',k==='glimmer-spring'?e.radius:1.24,glow,.04,.6,k==='glimmer-spring'?'spring':'rune');
  if(k==='glimmer-spring')g.userData.springRing=fieldRing;
  if(k==='glimmer-spring'){
    piece(g,'泉池','octagon',0x5b777c,[2.8,.27,2.8],[0,.12,0]);
    piece(g,'泉眼','cylinder',color,[2.42,.09,2.42],[0,.28,0],true,.86);
    for(let i=0;i<6;i++)piece(g,'泉晶','crystal',color,[.27,.5+i%2*.22,.27],[1.26*Math.sin(i),.48,1.26*Math.cos(i)],true);
    piece(g,'悬浮泉滴','orb',0xc7fff5,[.32,.55,.32],[0,.82,0],true);
  }else if(k==='field-anvil'){
    piece(g,'锻台石墩','octagon',0x695743,[1.12,.7,1.12],[0,.35,0]);
    piece(g,'铁砧砧面','box',0x465156,[1.55,.32,.68],[0,.88,0]);
    piece(g,'锻造尖喙','cone',0x88938e,[.45,.72,.5],[.96,.86,0]).rotation.z=-Math.PI/2;
    piece(g,'余火锤柄','box',0x815636,[.12,.75,.14],[-.2,1.38,0]).rotation.z=-.4;
    piece(g,'余火锤头','box',glow,[.62,.26,.3],[-.07,1.66,0],true);
  }else if(k==='puzzle-stash'){
    piece(g,'符文藏宝箱','box',e.hp<=0?0x524c56:0x6f5178,[1.32,e.hp<=0?.23:.84,.95],[0,e.hp<=0?.12:.43,0]);
    if(e.hp>0){
      for(const side of [-1,1])piece(g,'封印箍','box',0xc4a657,[.14,.9,1],[.43*side,.46,0]);
      piece(g,'封印钥石','crystal',color,[.36,.62,.18],[0,.67,.53],true);
      halo(g,'封印阵',.68,color,1.12);
    }
  }else if(k==='corrupt-obelisk'){
    piece(g,'方尖碑基座','octagon',0x413847,[1.54,.34,1.54],[0,.17,0]);
    piece(g,'方尖碑身','box',0x51445b,[.68,1.75,.68],[0,1.14,0]);
    piece(g,'孢晶碑冠','crystal',color,[.94,1.25,.94],[0,2.27,0],true);
    for(let i=0;i<3;i++)halo(g,'蚀雾符纹',.55+i*.11,color,.52+i*.4,.70,'spore');
  }else{
    piece(g,'祭坛石座','octagon',0x788183,[1.65,.35,1.65],[0,.18,0]);
    for(let i=0;i<3;i++)piece(g,'祭坛石爪','crystal',0x527077,[.28,1.05,.28],[.58*Math.cos(i*2.1),.72,.58*Math.sin(i*2.1)]);
    piece(g,'源系祭晶','crystal',glow,[.7,.96,.7],[0,1.27,0],true);
    halo(g,'祭晶星轨',.68,glow,1.24);
  }
  return finishModel(g,{kind:k,entity:e},['野外刻印']);
}
function buildEcologyProp(g,e,time){
  const attachments=[],data=g.userData;
  const keep=(key,node)=>{data[key]=node;attachments.push(node.name);return node;};
  let procedural=false;
  switch(e.kind){
    case 'trial-stele': {
      piece(g,'石碑基底','box',0x686d64,[1.3,.26,.85],[0,.13,0]);
      piece(g,'立碑','box',0x697575,[.77,1.65,.36],[0,1,0]);
      keep('steleRune',piece(g,'石碑符文','crystal',0xaad7c9,[.33,.55,.12],[0,1.23,.2],true));
      if(e.highlightHint===true){
        const color=0xffd65c;
        keep('steleRing',halo(g,'石碑金光环',.88,color,.17,.88));
        keep('steleOuterRing',halo(g,'石碑外脉冲环',1.13,color,.21,.58));
        keep('steleBeam',piece(g,'石碑金光束','cylinder',color,[.14,2.8,.14],[0,1.65,.24],true,.46));
      }
      break;
    }
    case 'bridge-gate': {
      const width=Math.max(1.4,(e.radius??1)*2);
      procedural=Boolean(e.unlocked||e.active);
      if(procedural){
        piece(g,'桥闸门槛','box',0x536660,[width,.16,.45],[0,.08,0]);
        keep('gateGuide',piece(g,'亮绿导行条','box',0x99ec78,[width*.91,.035,.12],[0,.17,0],true));
      }else{
        for(const side of [-1,1])piece(g,'桥闸立柱','box',0x586568,[.26,1.9,.48],[side*width*.45,.95,0]);
        piece(g,'暗铁横梁','box',0x303937,[width,.28,.42],[0,1.54,0]);
        piece(g,'桥闸拦杆','box',0x414e4d,[width,.17,.28],[0,.65,0]);
      }
      break;
    }
    case 'lightning-rod': {
      const lit=Boolean(e.active);
      piece(g,'导雷石座','octagon',0x3d4349,[.94,.22,.94],[0,.11,0]);
      piece(g,'束铜底座箍','octagon',0xb4794b,[.66,.12,.66],[0,.26,0]);
      piece(g,'避雷铜柱','cylinder',0xc4824f,[.24,1.76,.24],[0,1.02,0]);
      for(const y of [.62,1.02,1.42]){
        const ring=piece(g,'导雷感应线圈','torus',lit?0xd9b3ff:0x89a9e8,[.52,.52,.18],[0,y,0],true);
        ring.rotation.x=Math.PI/2;
      }
      for(let i=0;i<4;i++){
        const a=i*Math.PI/2+Math.PI/4,x=Math.cos(a),z=Math.sin(a);
        piece(g,'绝缘电极翼','box',0x6c7a89,[.10,.56,.22],[.26*x,.88,.26*z]).rotation.y=-a;
      }
      keep('rodTip',piece(g,'避雷尖端球','orb',lit?0xdfb0ff:0x9cc4ff,[.34,.34,.34],[0,1.98,0],true));
      halo(g,'引雷底环',lit?.66:.54,lit?0xd59fff:0x7aaeff,.20,lit?.88:.48);
      if(lit)keep('rodArc',halo(g,'避雷电弧环',.56,0xd59fff,1.84,.88));
      break;
    }
    case 'frost-jar': {
      procedural=Boolean(e.shattered||e.hp<=0);
      if(procedural){
        for(let i=0;i<6;i++){
          const angle=i*2.4;
          piece(g,'碎落冰片','crystal',0x9bd5ea,[.22,.32,.15],[Math.sin(angle)*.44,.08,Math.cos(angle)*.44],true).rotation.z=i*.72;
        }
      }else{
        piece(g,'寒霜陶罐','cylinder',0x577b8f,[.69,.82,.69],[0,.45,0]);
        piece(g,'冰封罐盖','octagon',0xace1ff,[.61,.13,.61],[0,.9,0],true);
        keep('frostSeal',halo(g,'冰纹封印环',.39,0x8edfff,.58,.8));
      }
      break;
    }
    case 'shadow-core': {
      procedural=Boolean(e.broken||e.hp<=0);
      keep('shadowCore',piece(g,procedural?'黯灭残核':'暗影靶心核','crystal',procedural?0x392e43:0x8e5ec2,
        procedural?[.45,.3,.44]:[.78,1.16,.78],[0,procedural?.18:1.04,0],!procedural));
      if(procedural){
        for(let i=0;i<4;i++){
          const a=i*Math.PI/2+.32,x=Math.cos(a),z=Math.sin(a);
          piece(g,'碎裂玄石残座','octagon',0x271e30,[.62,.16,.48],[.38*x,.08,.38*z]).rotation.y=-a;
          piece(g,'斜插断柱','crystal',0x45334f,[.19,.36+i*.04,.24],[.52*x,.19,.52*z]).rotation.set(.67*z,0,-.67*x);
        }
        break;
      }
      const active=e.shadowUntil>time;
      keep('shadowRing',halo(g,'暗影蚀痕环',active?.95:.82,active?0xd394ff:0xb266ff,.96,active?.92:.68));
      piece(g,'八角沉石基盘','octagon',0x271e30,[1.64,.22,1.64],[0,.11,0]);
      piece(g,'内阶暗曜石台','octagon',0x362844,[1.25,.18,1.25],[0,.30,0]).rotation.y=Math.PI/8;
      for(let i=0;i<4;i++){
        const a=Math.PI*(i+.5)/2,x=Math.cos(a),z=Math.sin(a);
        piece(g,'玄石托爪','crystal',0x46334f,[.24,.66,.24],[.46*x,.53,.46*z]).rotation.set(-.48*z,0,.48*x);
        const width=active?.047:.028;
        piece(g,'紫晶能量丝','crystal',active?0xda98ff:0x734b91,[width,.83,width],[.34*x,.87,.34*z],true)
          .rotation.set(-.34*z,0,.34*x);
      }
      for(const side of [-1,1]){
        piece(g,'倾斜暗影符环','torus',active?0xb66aed:0x754a94,[1.17,1.17,.45],[0,1.04,0],true)
          .rotation.set(.66,side*.55,0);
      }
      g.userData.onModelReady=()=>{if(g.userData.shadowCore&&!g.userData.procedural)g.userData.shadowCore.visible=false;};
      break;
    }
    case 'autumn-slipstream': {
      const radius=e.radius??4.5;
      const wings=new THREE.Group();wings.name='金叶旋风翼';wings.position.y=.46;g.add(wings);keep('slipstreamWings',wings);
      for(const side of [-1,1])for(let i=0;i<4;i++){
        const angle=i*.55+(side<0?Math.PI:0);
        const d=radius*(.23+i*.085);
        const leaf=piece(wings,'旋风金叶','crystal',i%2?0xffcc60:0xf59843,[.19,.13,.55],[Math.cos(angle)*d,i*.12,Math.sin(angle)*d],true);
        leaf.rotation.y=-angle;
      }
      keep('slipstreamRing',halo(g,'顺风气流环',radius,0xffa446,.10,.68,'swirl'));
      break;
    }
    case 'leaf-wall': {
      procedural=Boolean(e.burned||e.hp<=0);
      const leaves=new THREE.Group();leaves.name='落叶墙体';g.add(leaves);attachments.push(leaves.name);
      for(let i=0;i<7;i++){
        const x=(i-3)*.25,y=procedural?.06:.48+.12*Math.sin(i*1.9);
        const leaf=piece(leaves,procedural?'落叶灰烬':'赤橙秋叶','orb',procedural?0x504540:i%2?0xba572f:0xe08b3f,
          procedural?[.42,.09,.44]:[.67,1.12,.66],[x,y,.11*Math.cos(i*2.1)]);
        leaf.rotation.y=i*1.9;
      }
      break;
    }
    case 'bounce-cap': {
      procedural=e.cooldownUntil>time;
      const flatten=procedural?.55:1;
      piece(g,'弹菇菌柱','cylinder',0x819d79,[.49,.63*flatten,.49],[0,.315*flatten,0]);
      piece(g,'青绿巨菌伞','orb',procedural?0x456950:0x66ac71,[2,.67*flatten,2],[0,.72*flatten,0]);
      for(let i=0;i<6;i++)piece(g,'菌伞斑纹','orb',procedural?0x658a68:0xb3e5a5,[.18,.08,.18],
        [Math.cos(i*Math.PI/3)*.56,.96*flatten,Math.sin(i*Math.PI/3)*.56]);
      keep('bounceRing',halo(g,'弹力菌环',1.08,procedural?0x5a8060:0xaef3a1,.09,procedural?.32:.76,'pulse'));
      break;
    }
    case 'dew-orb': {
      const cooling=e.cooldownUntil>time;
      piece(g,'露珠苔座','octagon',0x50745e,[.9,.19,.88],[0,.095,0]);
      for(let i=0;i<3;i++){
        const angle=i*Math.PI*2/3;
        piece(g,'托露苔叶','crystal',0x6ca77d,[.24,.14,.58],[Math.sin(angle)*.27,.19,Math.cos(angle)*.27]).rotation.y=angle;
      }
      const size=cooling?.56:1;
      keep('dewCore',piece(g,'露珠晶核','crystal',cooling?0x4c8781:0x9dfff3,[.48*size,.72*size,.48*size],[0,.82,0],!cooling));
      break;
    }
    case 'amethyst-column': {
      for(const side of [-1,0,1]){
        const crystal=piece(g,'天然紫晶簇','crystal',side?0x915ac2:0xb37bde,[.56,side?1.33:2.15,.56],[side*.36,side?.67:1.08,0],true);
        crystal.rotation.z=-side*.28;
      }
      if(e.cracked)keep('amethystRing',halo(g,'裂晶脉冲环',1.04,0xdb75ff,.18,.83));
      break;
    }
    default:return null;
  }
  return finishModel(g,{kind:e.kind,entity:e,procedural},attachments);
}

/** 精细互动物件只改变外观，木箱的完整外轮廓保持 1.05 × 0.9 × 1.05。 */
export function buildPropModel(e,time=0){
  const g=new THREE.Group();g.name=e.kind;g.userData.entity=e;
  if(e.portal)return buildPortal(g,e);
  if(e.poiKind==='hunt-circle')return buildEnemyModel(e);
  if(e.poiKind||e.raidSpring)return attachMonsterMagic(buildFieldModel(g,e),e);
  const ecology=buildEcologyProp(g,e,time);
  if(ecology)return ecology;
  if(e.kind==='crate'){
    if(e.hp<=0){
      for(let i=0;i<5;i++){const m=piece(g,'散落木板','box',i%2?0x9b8c65:0x7b7055,[.92,.06,.15],[Math.sin(i*2)*.24,.05+i*.018,Math.cos(i*2)*.25]);m.rotation.y=i*.9;}
      return g;
    }
    piece(g,'箱体','box',0x92734e,[.97,.82,.97],[0,.48,0]);
    for(const x of [-.46,.46])for(const z of [-.46,.46])piece(g,'边框立柱','box',0x534937,[.13,.9,.13],[x,.48,z]);
    for(const s of [-1,1])for(const side of [false,true]){
      for(const y of [.1,.86])piece(g,'横向木框','box',0xb5a077,side?[.12,.12,1.05]:[1.05,.12,.12],side?[s*.46,y,0]:[0,y,s*.46]);
      for(const angle of [-.72,.72]){const brace=piece(g,'斜十字木筋','box',0xb8a078,[.09,1.02,.06],side?[s*.487,.48,0]:[0,.48,s*.487]);brace.rotation.set(0,side?Math.PI/2:0,angle);}
    }
    for(const x of [-.38,.38])for(const z of [-.38,.38])piece(g,'铜钉顶扣','octagon',0xc49a59,[.1,.045,.1],[x,.91,z]);
  }else if(e.kind==='barrel'){
    piece(g,'赤红罐体','cylinder',0xa14030,[.82,1.05,.82],[0,.54,0]);
    for(const y of [.12,.95])piece(g,'铁箍','cylinder',0x35413f,[.9,.13,.9],[0,y,0]);
    piece(g,'亮黄警戒腰带','cylinder',0xe9c54e,[.85,.21,.85],[0,.56,0]);
    piece(g,'顶盖','octagon',0x4c4236,[.68,.08,.68],[0,1.1,0]);
    piece(g,'引信','box',0x302b29,[.08,.18,.08],[.12,1.2,0]);
    piece(g,'火花晶核','crystal',0xffd676,[.14,.22,.14],[.12,1.33,0],true);
  }else if(e.kind==='beacon'){
    const glow=e.active?0xcaff9a:0x7cb8b3;
    for(let i=0;i<3;i++)piece(g,'八角阶梯石座','octagon',i%2?0x566965:0x81918a,[1.5-i*.26,.16,1.5-i*.26],[0,.08+i*.16,0]);
    for(const x of [-.4,.4])for(const z of [-.4,.4]){const m=piece(g,'导能支柱','box',0x405955,[.12,.95,.12],[x,.91,z]);m.rotation.set(z*.4,0,-x*.4);}
    const core=piece(g,'悬浮核心水晶','crystal',glow,[.65,.95,.65],[0,1.4,0],true);g.userData.core=core;
    g.userData.beaconBaseRing=halo(g,'底部共鸣环',.82,glow,.04,.65,'rune');g.userData.beaconInnerRing=halo(g,'内环',.58,glow,.5,.45,'pulse');
    if(e.active){
      const orbit=piece(g,'旋转角饰环','torus',0xffdf6c,[1.5,1.5,1.5],[0,1.4,0],true);orbit.rotation.x=1.1;g.userData.orbit=orbit;
      piece(g,'通天光束柱','cylinder',0xcaffdd,[.14,5,.14],[0,4,0],true,.2);
      for(let i=0;i<4;i++)piece(g,'光环角饰','crystal',0xffec8d,[.14,.3,.14],[Math.sin(i*Math.PI/2)*.7,1.4,Math.cos(i*Math.PI/2)*.7],true);
    }
  }else if(e.kind==='decoy'){
    const element=e.element||'plant',color=PROP_ELEMENTS[element]||PROP_ELEMENTS.plant;
    piece(g,'图腾底座','octagon',0x374b47,[.66,.15,.66],[0,.08,0]);
    piece(g,'符文台阶','octagon',0x2a3936,[.52,.038,.52],[0,.174,0]);
    halo(g,'源系符文台',.31,color,.196,.88,'pulse');
    halo(g,'源系光环',.64,color,.025,.78,'rune');
    if(element==='plant'){
      piece(g,'藤蔓木桩','cylinder',0x735d3b,[.31,1.05,.31],[0,.65,0]);
      for(let i=0;i<4;i++){const vine=piece(g,'缠绕藤环','torus',color,[.4,.4,.4],[0,.35+i*.2,0]);vine.rotation.x=1.2;const leaf=piece(g,'叶片','crystal',color,[.23,.45,.1],[Math.sin(i*2)*.25,.68+i*.15,Math.cos(i*2)*.25]);leaf.rotation.z=i;}
    }else if(element==='ice'){
      for(let i=0;i<3;i++){const m=piece(g,'三棱尖晶簇','cone',color,[.28,1.15-i*.2,.3],[(i-1)*.2,.72-i*.08,0],true);m.rotation.z=(i-1)*-.25;}
    }else if(element==='lightning'){
      piece(g,'磁暴方尖碑','cone',0x424359,[.42,1.3,.42],[0,.78,0]);
      for(const y of [.5,1.08]){const m=piece(g,'金属磁环','torus',color,[.83,.83,.83],[0,y,0],true);m.rotation.x=Math.PI/2;}
      piece(g,'磁暴晶核','crystal',color,[.25,.4,.25],[0,1.45,0],true);
    }else if(element==='fire'){
      piece(g,'黑曜石火盆','octagon',0x373335,[.55,.5,.55],[0,.43,0]);
      for(let i=0;i<3;i++)piece(g,'炎核','crystal',i===1?0xffd877:color,[.24,.75-i*.12,.24],[(i-1)*.15,1+i*.08,0],true);
    }else if(element==='wind'){
      piece(g,'风轮柱','octagon',0x698980,[.18,.85,.18],[0,.58,0]);
      for(let i=0;i<4;i++){const wing=piece(g,'浮翼','cone',color,[.22,.65,.12],[Math.sin(i*Math.PI/2)*.24,1+Math.cos(i*Math.PI/2)*.24,0],true);wing.rotation.z=-i*Math.PI/2;}
      piece(g,'风轮轴心','orb',0xe3fff2,[.23,.23,.23],[0,1,0],true);
    }else if(element==='space'){
      const core=piece(g,'星仪八面体','crystal',color,[.46,.65,.46],[0,.92,0],true);g.userData.core=core;
      for(const s of [-1,1]){const orbit=piece(g,'双轨道星仪','torus',color,[.85,.85,.85],[0,.92,0],true);orbit.rotation.set(.8,s*.7,0);}
    }else{
      piece(g,'裂隙尖碑','cone',0x30223e,[.5,1.4,.38],[0,.85,0]);
      for(const s of [-1,1])piece(g,'暗紫裂隙','crystal',color,[.12,.94,.1],[s*.14,.88,.18],true).rotation.z=s*.16;
      piece(g,'暗影眼','orb',color,[.22,.13,.1],[0,1.02,.22],true);
    }
  }else if(e.kind==='wind-turbine'){
    piece(g,'叶轮底座','octagon',0x465b56,[1.35,.2,.135/.1],[0,.1,0]);
    const pylon=piece(g,'叶轮立柱','cylinder',0x728a84,[.28,1.3,.28],[0,.75,0]);
    const blades=new THREE.Group();blades.position.y=1.35;g.add(blades);g.userData.blades=blades;
    for(let i=0;i<4;i++){const wing=piece(blades,'风叶','box',e.active?0x9df7e2:0x95aca3,[.75,.08,.22],[Math.cos(i*Math.PI/2)*.42,0,Math.sin(i*Math.PI/2)*.42],Boolean(e.active));wing.rotation.y=i*Math.PI/2;}
    g.userData.windRing=halo(g,'风轮气环',e.updraft?.radius||1.6,e.active?0x84f5dc:0x6e857e,.04,e.active?.75:.35,'swirl');
    if(e.active){
      const updraftCol=piece(g,'上升风柱','cylinder',0x9efae7,[.9,4,.9],[0,2.1,0],true,.18);
      const ribbonMat=auraMaterial('updraft-ribbon',0xbefcf0,.52);
      if(ribbonMat){
        const outerRibbon=new THREE.Mesh(geometry('ribbon-cyl'),ribbonMat);
        outerRibbon.name='上升风旋带';outerRibbon.scale.set(1.55,1.02,1.55);outerRibbon.userData.isUpdraftRibbon=true;
        const innerRibbon=new THREE.Mesh(geometry('ribbon-cyl'),ribbonMat);
        innerRibbon.name='内上升风旋带';innerRibbon.scale.set(1.18,.88,1.18);innerRibbon.rotation.y=Math.PI*.6;innerRibbon.userData.isUpdraftRibbon=true;
        updraftCol.add(outerRibbon,innerRibbon);
        g.userData.updraftRibbons=[outerRibbon,innerRibbon];
      }
      g.userData.updraftColumn=updraftCol;
    }
  }else if(e.kind==='refract-prism'){
    piece(g,'棱镜基座','octagon',0x3f4c55,[1.1,.22,1.1],[0,.11,0]);
    const core=piece(g,'折射棱镜','crystal',0x9de6ff,[.78,1.25,.78],[0,1.1,0],true);g.userData.core=core;
    g.userData.prismRing=halo(g,'棱镜共鸣环',.8,0x89d6ff,.05,.65,'pulse');
    g.userData.refractFlash=halo(g,'折射闪环',1,0xe6fbff,.12,.9,'pulse');
    g.userData.refractFlash.visible=false;
  }else if(e.kind==='plant-pad'){
    piece(g,'古木压板台','box',0x55493a,[2.4,.12,2.4],[0,.06,0]);
    piece(g,'压板符文框','box',e.active?0x9ef06e:0x719457,[1.7,.04,1.7],[0,.13,0],Boolean(e.active));
  }else if(['gale-rift','mana-cluster','brood-sac','spore-nest'].includes(e.kind)){
    const r=e.radius??(e.kind==='mana-cluster'?5.5:6);
    const tint=e.kind==='gale-rift'?0x79d9cf:e.kind==='mana-cluster'?0x8cc8ff:0xb45de6;
    const zoneStyle=e.kind==='gale-rift'?'swirl':e.kind==='mana-cluster'?'pulse':'spore';
    g.userData.zoneRing=halo(g,'奇观领域环',r,tint,.035,.48,zoneStyle);
    if(e.kind==='gale-rift'){
      piece(g,'风隙柱','cylinder',tint,[.35,2.4,.35],[0,1.2,0],true,.45);
      g.userData.risingRing=halo(g,'悬风环',1.1,tint,1.1,.75,'pulse');
      g.userData.featherRings=[1,-1].map((side,index)=>{
        const orbit=new THREE.Group();orbit.name='风羽流动环';g.add(orbit);
        const radius=1.25+index*.48,color=index?0xe6c77b:0x8ae4d4;
        halo(orbit,'风轨',radius,color,.16+index*.12,.42,'swirl');
        for(let j=0;j<3;j++){
          const angle=j*Math.PI*2/3;
          const feather=piece(orbit,'风羽','crystal',color,[.15,.12,.48],[radius*Math.cos(angle),.25+index*.12,radius*Math.sin(angle)],true);
          feather.rotation.set(side*.3,-angle,0,'YXZ');
        }
        return orbit;
      });
    }
    else if(e.kind==='mana-cluster'){for(let i=0;i<3;i++)piece(g,'高能晶簇','crystal',tint,[.45,1.4-i*.25,.45],[(i-1)*.35,.75,0],true);}
    else if(e.kind==='spore-nest'){piece(g,'腐菌孢巢','orb',0x463159,[1.05,.72,1.05],[0,.46,0]);piece(g,'毒孢菌盖','crystal',tint,[.55,.5,.55],[0,.88,0],true);}
    else{piece(g,'母体孢囊','orb',0x4d2a66,[1.15,.95,1.15],[0,.62,0]);piece(g,'孢囊晶核','crystal',tint,[.48,.68,.48],[0,1.02,0],true);}
    if(e.kind==='mana-cluster'||e.kind==='brood-sac'){
      g.userData.pulseRing=halo(g,'领域脉冲',1.25,e.kind==='mana-cluster'?0xa79eff:0x9e53bd,.19,.56,e.kind==='brood-sac'?'spore':'pulse');
    }
  }
  if(e.kind==='crate'&&!(e.hp>0))return g;
  const attachments=e.kind==='beacon'?['底部共鸣环','内环','悬浮核心水晶','旋转角饰环','通天光束柱','光环角饰']:
    e.kind==='wind-turbine'?['风轮气环','上升风柱']:['奇观领域环','悬风环','风羽流动环','领域脉冲','棱镜共鸣环','折射闪环'];
  const modelKind=e.kind==='crate'&&e.challengeChest?'cursed-chest':e.kind;
  finishModel(g,{kind:modelKind,entity:e},attachments);
  return attachMonsterMagic(g,e);
}

/** 灰林巡修员灰盒模型：前哨工兵廓形、状态光环与休整姿态。 */
export function companionModel(c){
  const g=new THREE.Group();g.name='灰林巡修员';
  if(c?.variant==='golem'){
    piece(g,'石甲躯干','box',0x65786c,[.79,.8,.56],[0,.62,0]);
    piece(g,'铁卫石盾','octagon',0xa7b69a,[.58,.18,.86],[-.45,.64,.33]).rotation.x=Math.PI/2;
    piece(g,'护目头盔','orb',0xe3ecd8,[.4,.36,.4],[0,1.13,0]);
    for(const side of [-1,1])piece(g,'铁卫肩甲','box',0x889e88,[.28,.3,.36],[side*.42,.87,0]);
  }else if(c?.variant==='raven'){
    piece(g,'轻装躯干','orb',0x51415f,[.44,.65,.34],[0,.71,0]);
    piece(g,'护目头盔','orb',0xe3ecd8,[.32,.33,.32],[0,1.13,0]);
    const wings=new THREE.Group();wings.name='星盘羽翼';g.add(wings);
    for(const side of [-1,1])piece(wings,'暗紫肩羽','cone',0xab87cc,[.28,.76,.18],[side*.39,.8,-.16]).rotation.z=-side*.74;
    halo(wings,'星环',.49,0xceadff,.9,.70);
  }else{
    piece(g,'工装躯干','box',0x3d6664,[.45,.65,.32],[0,.58,0]);
    const head=piece(g,'护目头盔','orb',0xe3ecd8,[.38,.38,.38],[0,1.08,0]);head.castShadow=true;
    piece(g,'探照目镜','box',0x7ef2d4,[.26,.09,.12],[0,1.08,.18],true);
    piece(g,'工程背包','box',0xdca83b,[.34,.4,.2],[0,.64,-.22]);
  }
  halo(g,'协同光环',.56,c?.stasis?0xffc46b:0x76f2d4,.04,c?.stasis?.85:.6);
  const hp=piece(g,'生命条','box',0x76f2d4,[.9,.06,.06],[0,1.6,0]);
  Object.assign(g.userData,{hp,isCompanion:true});
  return finishModel(g,{kind:'companion',entity:c},['生命条','协同光环']);
}
