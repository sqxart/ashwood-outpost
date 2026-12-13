import * as THREE from './vendor/three/three.module.js';

export const SKY_PHASES=Object.freeze({
  dawn:Object.freeze({label:'晨霭',sky:0xd4dace,sunColor:0xffe8c4,sunIntensity:1.9,fillColor:0xbcd0d6,fillIntensity:.58,rimColor:0x9ac6d4,rimIntensity:.78,exposure:1.03,hemiSky:0xdfe9ec,hemiGround:0x879684,hemiIntensity:1.45,envIntensity:.72}),
  day:Object.freeze({label:'晴昼',sky:0xcbd2c1,sunColor:0xffddae,sunIntensity:2,fillColor:0xc0d5d4,fillIntensity:.53,rimColor:0x9bc5d0,rimIntensity:.76,exposure:1.02,hemiSky:0xffffff,hemiGround:0x8c9b86,hemiIntensity:1.75,envIntensity:.85}),
  dusk:Object.freeze({label:'暮金',sky:0xd9bfa4,sunColor:0xff9248,sunIntensity:1.78,fillColor:0x8f88b8,fillIntensity:.56,rimColor:0xffbf78,rimIntensity:.84,exposure:1.01,hemiSky:0xffbc82,hemiGround:0x6e5c52,hemiIntensity:1.15,envIntensity:.52}),
  moon:Object.freeze({label:'星蚀月夜',sky:0x3b4860,sunColor:0x7ba4f2,sunIntensity:.68,fillColor:0x5c79ad,fillIntensity:.58,rimColor:0x9fe0ff,rimIntensity:.94,exposure:1.01,hemiSky:0x5d78ab,hemiGround:0x2c3648,hemiIntensity:.78,envIntensity:.28}),
});

const cycle=['day','dusk','moon','dawn'];
const phaseDuration=120,transitionDuration=20;
const colorKeys=['sky','sunColor','fillColor','rimColor','hemiSky','hemiGround'];
const intensityKeys=['sunIntensity','fillIntensity','rimIntensity','exposure','hemiIntensity','envIntensity'];

export function createSkyController(){
  let mode='auto';
  const color=new THREE.Color(),endColor=new THREE.Color();
  const setPhase=(phase='auto')=>{mode=Object.hasOwn(SKY_PHASES,phase)?phase:'auto';};
  const resolve=(simSeconds=0)=>{
    if(mode!=='auto')return {phase:mode,locked:true,...SKY_PHASES[mode]};
    const seconds=Number.isFinite(simSeconds)?Math.max(0,simSeconds):0;
    const i=Math.floor(seconds/phaseDuration)%cycle.length,phase=cycle[i];
    const amount=THREE.MathUtils.smoothstep(seconds%phaseDuration,phaseDuration-transitionDuration,phaseDuration);
    const start=SKY_PHASES[phase],end=SKY_PHASES[cycle[(i+1)%cycle.length]];
    const palette={phase,locked:false,...start};
    if(amount>0){
      for(const key of colorKeys)palette[key]=color.setHex(start[key]).lerp(endColor.setHex(end[key]),amount).getHex();
      for(const key of intensityKeys)palette[key]=THREE.MathUtils.lerp(start[key],end[key],amount);
    }
    return palette;
  };
  const apply=(layerScene,simSeconds=0,dt=.016)=>{
    if(!layerScene||layerScene.softwareRenderer||layerScene.info?.underground)return;
    const palette=resolve(simSeconds),amount=1-Math.exp(-Math.max(0,dt)*3);
    const {scene,heroScene,renderer,skyColor}=layerScene;
    skyColor?.lerp(color.setHex(palette.sky),amount);
    scene?.background?.lerp?.(color,amount);
    scene?.fog?.color.lerp(color,amount);
    for(const light of scene?.children??[]){
      if(!light.isDirectionalLight)continue;
      const key=light.name==='fillLight'?'fill':light.name==='rimLight'?'rim':(!light.name||light.name==='sunLight')?'sun':null;
      if(!key)continue;
      light.color.lerp(color.setHex(palette[key+'Color']),amount);
      light.intensity=THREE.MathUtils.lerp(light.intensity,palette[key+'Intensity'],amount);
    }
    // 同步调节主世界与角色前置场景的半球光及环境反射强度，让暮金和月夜在地表和人物受光上形成清晰明暗层次。
    for(const targetScene of [scene,heroScene]){
      if(!targetScene)continue;
      if(typeof targetScene.environmentIntensity==='number'){
        targetScene.environmentIntensity=THREE.MathUtils.lerp(targetScene.environmentIntensity,palette.envIntensity,amount);
      }
      for(const light of targetScene.children??[]){
        if(!light.isHemisphereLight)continue;
        light.color.lerp(color.setHex(palette.hemiSky),amount);
        light.groundColor?.lerp?.(endColor.setHex(palette.hemiGround),amount);
        light.intensity=THREE.MathUtils.lerp(light.intensity,palette.hemiIntensity,amount);
      }
    }
    if(renderer)renderer.toneMappingExposure=THREE.MathUtils.lerp(renderer.toneMappingExposure,palette.exposure,amount);
    return palette;
  };
  return {setPhase,resolve,apply};
}
