import { woodlandLightGLSL } from './forest-light.mjs';
import * as THREE from './vendor/three/three.module.js';

export function biomeWeights({moisture,ether}){
  if(!Number.isFinite(moisture)||!Number.isFinite(ether))return [1,0,0,0];
  const wet=THREE.MathUtils.smoothstep(moisture,.50-.09,.50+.09);
  const high=THREE.MathUtils.smoothstep(ether,.54-.09,.54+.09);
  return [wet*(1-high),(1-wet)*(1-high),wet*high,(1-wet)*high];
}

// The forest light is painted in world coordinates. The camera and streamed
// chunk origins may move, but a sun patch always stays on the same flagstones.
export function createWoodlandGround(){
  const material = new THREE.MeshStandardMaterial({ vertexColors:true, roughness:.96,
    polygonOffset:true, polygonOffsetFactor:1, polygonOffsetUnits:1 });
  const loader = new THREE.TextureLoader();
  const ready = {value:0};
  let loaded = 0;
  const loadTexture = (url, onLoad) => (typeof document === 'undefined' || typeof Image === 'undefined')
    ? new THREE.Texture()
    : loader.load(url, onLoad);
  const surface = (url,onLoad) => {
    const t = loadTexture(url,onLoad);
    t.wrapS=t.wrapT=THREE.RepeatWrapping;
    t.colorSpace=THREE.SRGBColorSpace;
    t.anisotropy=4;
    return t;
  };
  const surfaceLoaded=()=>{if(++loaded===3)ready.value=1;};
  const stone=surface('/assets/night-art/flagstone.webp',surfaceLoaded);
  const earth=surface('/assets/night-art/earth.webp',surfaceLoaded);
  material.userData.campMaps={earth,stone};
  const canopy=loadTexture('/assets/night-art/canopy-light.png',surfaceLoaded);
  const biomeReady={value:0};
  let biomesLoaded=0;
  const biomes=['ashwood','autumn','mycelia','amethyst'].map(name=>surface(
    `/assets/textures/terrain/${name}-albedo.webp`,()=>{if(++biomesLoaded===4)biomeReady.value=1;}
  ));
  canopy.wrapS=canopy.wrapT=THREE.RepeatWrapping;
  material.userData.canopyLight=canopy;
  material.onBeforeCompile=shader=>{
    Object.assign(shader.uniforms,{uTrailStone:{value:stone},uForestSoil:{value:earth},uSurfaceReady:ready,uCanopyLight:{value:canopy}});
    const [uAshwood,uAutumn,uMycelia,uAmethyst]=biomes.map(value=>({value}));
    Object.assign(shader.uniforms,{uAshwood,uAutumn,uMycelia,uAmethyst,uBiomeReady:biomeReady});
    shader.vertexShader=shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute float paving, biomeSurface;
        attribute vec4 biomeWeight;
        varying vec4 vWoodland, vBiomeWeight;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vWoodland=vec4((modelMatrix*vec4(position,1.0)).xz,paving,biomeSurface);
        vBiomeWeight=biomeWeight;`);
    shader.fragmentShader=shader.fragmentShader
      .replace('#include <common>', `#include <common>
        ${woodlandLightGLSL}
        uniform sampler2D uTrailStone, uForestSoil;
        uniform sampler2D uAshwood, uAutumn, uMycelia, uAmethyst;
        uniform float uSurfaceReady, uBiomeReady;
        varying vec4 vWoodland, vBiomeWeight;
        float canopyNoise(vec2 p){
          vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f);
          const vec2 k=vec2(123.34,354.45);
          vec4 n=vec4(dot(i,k),dot(i+vec2(1,0),k),dot(i+vec2(0,1),k),dot(i+1.0,k));
          n=fract(n*.013); n=fract(n*(n+19.19)*45.43);
          return mix(mix(n.x,n.y,f.x),mix(n.z,n.w,f.x),f.y);
        }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        if(vWoodland.z<-.05){
          float cloud=canopyNoise(vWoodland.xy*.10)*.70+canopyNoise(vWoodland.xy*.27)*.30;
          diffuseColor.rgb=mix(vec3(.038,.070,.084),vec3(.13,.21,.22),cloud);
        }else if(uSurfaceReady>.5){
          vec2 groundXY=vWoodland.xy;
          float broad=canopyNoise(groundXY*.25);
          float leaves=canopyNoise(groundXY*.91+11.7);
          float fine=canopyNoise(groundXY*2.2);
          float road=smoothstep(.15,.82,vWoodland.z + .27*(leaves-.5));
          vec2 warp=.21*vec2(broad-.5,canopyNoise(groundXY*.18+7.)-.5);
          mat2 turn=mat2(.843,-.538,.538,.843);
          mat2 crossTurn=mat2(.605,.796,-.796,.605);
          vec2 stoneUv=turn*groundXY*.285+warp;
          vec3 slab=mix(texture2D(uTrailStone,stoneUv).rgb,
            texture2D(uTrailStone,crossTurn*groundXY*.265+vec2(.31,.77)-warp).rgb,smoothstep(.40,.63,broad));
          vec3 clay=mix(texture2D(uForestSoil,crossTurn*groundXY*.21+warp).rgb,
            texture2D(uForestSoil,turn*groundXY*.31+vec2(.17,.48)).rgb,smoothstep(.42,.65,leaves)*.65);
          vec3 biomeTex=clay;
          if(uBiomeReady>.5 && vWoodland.w>.5){
            vec2 uv=turn*groundXY*.25+warp;
            vec3 ash=texture2D(uAshwood,uv).rgb;
            vec3 autumn=texture2D(uAutumn,uv).rgb;
            vec3 mycelia=texture2D(uMycelia,uv).rgb;
            vec3 amethyst=texture2D(uAmethyst,uv).rgb;
            const vec3 luma=vec3(.2126,.7152,.0722);
            vec4 heights=vec4(dot(ash,luma),dot(autumn,luma),dot(mycelia,luma),dot(amethyst,luma));
            heights+=.16*vec4(fine,leaves,broad,canopyNoise(groundXY*1.45));
            vec4 weightedHeight=vBiomeWeight+heights*.28;
            float maxScore=max(max(weightedHeight.x,weightedHeight.y),max(weightedHeight.z,weightedHeight.w));
            vec4 scores=max(weightedHeight-(maxScore-.24),vec4(0.0))*smoothstep(0.0,.12,vBiomeWeight);
            biomeTex=(ash*scores.x+autumn*scores.y+mycelia*scores.z+amethyst*scores.w)/dot(scores,vec4(1.0));
          }
          vec3 surface=mix(biomeTex,slab,road);
          float rim=smoothstep(.10,.48,road)*(1.0-smoothstep(.72,.98,road));
          float puddle=smoothstep(.69,.76,canopyNoise(groundXY*.73+warp*1.6))*rim;
          float glint=pow(max(0.,sin(groundXY.y*17.+groundXY.x*2.3+fine*6.+broad*4.)),16.);
          surface=mix(surface,vec3(.095,.16,.17)+.055*glint,puddle*.43);
          vec3 temperature=woodlandLight(vec3(groundXY.x,0.,groundXY.y));
          float grey=dot(surface,vec3(.21,.72,.07));
          surface=mix(surface,grey*vec3(.86,1.,1.04),clamp((1.-temperature.r)*.32,0.,.24));
          vec3 tint=diffuseColor.rgb/(.09+dot(diffuseColor.rgb,vec3(.2126,.7152,.0722)));
          diffuseColor.rgb=surface*temperature*mix(vec3(1.),clamp(tint,vec3(.55),vec3(1.65)),.33);
        }`);
  };
  material.customProgramCacheKey=()=>'ashwood-woodland-ground-v1';
  material.addEventListener('dispose',()=>{for(const texture of [stone,earth,canopy,...biomes])texture.dispose();});
  return material;
}

// 在世界坐标中平铺石纹，实例与普通网格使用相同的纹理尺度。
export function useWorldMap(material){
  if(!material.map)return material;
  material.onBeforeCompile=shader=>{
    shader.vertexShader=shader.vertexShader.replace('#include <uv_vertex>',`#include <uv_vertex>
      #ifdef USE_MAP
        mat4 surfaceMatrix=modelMatrix;
        #ifdef USE_INSTANCING
          surfaceMatrix=modelMatrix*instanceMatrix;
        #endif
        vec3 p=(surfaceMatrix*vec4(position,1.0)).xyz;
        vec3 n=abs(normalize(mat3(surfaceMatrix)*normal));
        vMapUv=(n.y>.7?p.xz:n.x>n.z?p.zy:p.xy)*.4;
      #endif`);
  };
  material.customProgramCacheKey=()=>'ashwood-world-map-metres-1';
  return material;
}

// Scalar road coverage, interpolated by the chunk mesh; texture-scale erosion
// feathers the boundary further in the fragment shader.
export function courtyardPaving(x,y,bounds,kind){
  const center=(bounds[0]+bounds[2])*.5;
  if(kind==='trial'){
    const path=16+1.45*Math.sin((y-20)*.18);
    return THREE.MathUtils.clamp(1.23-Math.abs(x-path)*.142,0,1);
  }
  const width=bounds[2]-bounds[0];
  const normalized=Math.abs(x-center)/(Math.max(1,width)*.5);
  return THREE.MathUtils.clamp(1.05-normalized*.93+.1*Math.sin(y*.38),0,1);
}
