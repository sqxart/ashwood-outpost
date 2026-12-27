// Organic feathered mist shaders stay inside the hazard footprint while replacing
// hard rectangular bounds with elliptical (compact) or rounded-SDF (room-wide) masks.
// Combat, vision and corrosion keep their server timings.
export function woodlandMist(THREE,mist,width,depth,clip,layer=0){
  const danger=Boolean(mist.corrosive);
  const compact=Math.min(width,depth)<=6.0;
  return new THREE.ShaderMaterial({
    uniforms:{
      uSeconds:{value:0},
      uSize:{value:new THREE.Vector2(width,depth)},
      uDanger:{value:danger?1:0},
      uLayer:{value:layer},
      uCompact:{value:compact?1:0},
      uTone:{value:new THREE.Color(danger?0x5c2488:0xd8ebe6)}
    },
    clipping:true,clippingPlanes:[clip],transparent:true,depthWrite:false,side:THREE.DoubleSide,
    vertexShader:`#include <clipping_planes_pars_vertex>
      varying vec2 mistUv;
      void main(){mistUv=uv;vec4 mvPosition=modelViewMatrix*vec4(position,1.);gl_Position=projectionMatrix*mvPosition;
      #include <clipping_planes_vertex>
      }`,
    fragmentShader:`#include <clipping_planes_pars_fragment>
      varying vec2 mistUv;uniform vec2 uSize;uniform float uSeconds,uDanger,uLayer,uCompact;uniform vec3 uTone;
      float hash21(vec2 p){
        p=fract(p*vec2(123.34,456.21));
        p+=dot(p,p+45.32);
        return fract(p.x*p.y);
      }
      float noise1(vec2 p){
        vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
        float a=hash21(i),b=hash21(i+vec2(1.,0.));
        float c=hash21(i+vec2(0.,1.)),d=hash21(i+vec2(1.,1.));
        return mix(mix(a,b,f.x),mix(c,d,f.x),f.y);
      }
      float fbm(vec2 p){
        float v=noise1(p)*.54;
        v+=noise1(p*2.07+vec2(13.1,7.7))*.30;
        v+=noise1(p*4.13-vec2(5.9,19.3))*.16;
        return v;
      }
      void main(){
        #include <clipping_planes_fragment>
        vec2 uv=mistUv;
        vec2 coords=uv*uSize;
        float drift=mix(1.,-1.25,uLayer);
        float scale=mix(.84,.58,uLayer);
        float cloud=fbm(coords*scale+vec2(uSeconds*.13*drift,-uSeconds*.06)+uLayer*11.7);
        float strands=fbm(coords*vec2(.66,1.42)+vec2(-uSeconds*.16*drift,cloud*2.4+uLayer*5.3));
        float billow=smoothstep(.22,.78,.54*cloud+.46*strands);

        float veil=0.;
        float edgeBand=0.;
        float coreWeight=0.;
        if(uCompact>.5){
          vec2 centered=(uv-.5)*2.;
          float r=length(centered);
          float warp=(noise1(centered*1.85+vec2(uSeconds*.09*drift,-uSeconds*.06+uLayer*7.3))-.5)*.22;
          warp+=(noise1(centered*3.6-vec2(uSeconds*.11,uSeconds*.07))-.5)*.09;
          float radial=r+warp;
          veil=(1.-smoothstep(.44,.92,radial))*(1.-smoothstep(.84,.99,r));
          edgeBand=1.-smoothstep(0.,.22,abs(radial-.71));
          coreWeight=1.-smoothstep(.08,.84,radial);
        }else{
          vec2 halfSize=uSize*.5;
          float cr=clamp(min(uSize.x,uSize.y)*.28,.85,3.2);
          vec2 q=abs((uv-.5)*uSize)-(halfSize-cr);
          float sdf=length(max(q,0.))+min(max(q.x,q.y),0.)-cr;
          float warpRoom=(noise1(coords*.42+vec2(uSeconds*.08*drift,uLayer*5.7))-.5)*.58;
          float edgeDist=-sdf+warpRoom;
          veil=smoothstep(0.,1.35,edgeDist)*smoothstep(-.02,.22,-sdf);
          edgeBand=1.-smoothstep(0.,.40,abs(edgeDist-.62));
          coreWeight=smoothstep(.25,2.4,edgeDist);
        }

        if(uDanger>.5){
          float iridNoise=noise1(coords*1.35+vec2(-uSeconds*.18,uSeconds*.12+uLayer*4.1));
          float irid=smoothstep(.22,.78,iridNoise);
          vec3 plumBase=vec3(.13,.05,.25);
          vec3 violetMid=vec3(.52,.20,.74);
          vec3 bodyCol=mix(plumBase,uTone*.72+violetMid*.58,smoothstep(.12,.88,billow*.86+.12*coreWeight));
          vec3 rimCol=mix(vec3(.82,.48,1.),vec3(.18,.88,.82),irid*.74);
          vec3 col=mix(bodyCol,rimCol,clamp(edgeBand*(.68+.30*billow),0.,.90));

          vec2 moteUv=coords*1.65+vec2(uSeconds*.14*drift,-uSeconds*.20+uLayer*9.3);
          vec2 moteCell=floor(moteUv);
          vec2 moteF=fract(moteUv)-.5;
          float moteRnd=hash21(moteCell+uLayer*17.1);
          vec2 moteOffset=vec2(sin(uSeconds*1.7+moteRnd*19.),cos(uSeconds*1.3+moteRnd*13.))*.15;
          float motePulse=.5+.5*sin(uSeconds*2.4+moteRnd*27.);
          float motes=step(.66,moteRnd)*(1.-smoothstep(.02,.13,length(moteF-moteOffset)))*motePulse;
          vec3 moteCol=mix(vec3(.48,.99,.92),vec3(.96,.68,1.),smoothstep(.66,1.,moteRnd));
          col=mix(col,moteCol,motes*.92);

          float layerScale=mix(1.,.58,uLayer);
          float alpha=veil*(.24+.22*coreWeight+.34*billow)*layerScale;
          alpha+=veil*edgeBand*(.28*(.55+.45*cloud))*layerScale;
          alpha+=veil*motes*.34;
          gl_FragColor=vec4(col*(.92+.24*billow),min(.82,alpha));
        }else{
          float baseAlpha=mix(.22,.14,uLayer);
          float plumeAlpha=mix(.34,.28,uLayer);
          float rimPuff=edgeBand*smoothstep(.20,.68,cloud)*.18*(1.-uLayer*.35);
          float alpha=veil*(baseAlpha+plumeAlpha*billow)+rimPuff;
          vec3 col=mix(uTone,vec3(.93,.98,.97),billow*.36);
          gl_FragColor=vec4(col*(.94+.18*billow),min(.68,alpha));
        }
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`
  });
}
