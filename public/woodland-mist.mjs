// Wisps stay in the actual rectangular hazard footprint; only the coverage and
// edge fade change. Combat, vision and corrosion keep their server timings.
export function woodlandMist(THREE,mist,width,depth,clip,layer=0){
  const danger=Boolean(mist.corrosive);
  return new THREE.ShaderMaterial({
    uniforms:{uSeconds:{value:0},uSize:{value:new THREE.Vector2(width,depth)},uDanger:{value:danger?1:0},
      uLayer:{value:layer},
      uTone:{value:new THREE.Color(danger?0xc88ae2:0xd8ebe6)}},
    clipping:true,clippingPlanes:[clip],transparent:true,depthWrite:false,side:THREE.DoubleSide,
    vertexShader:`#include <clipping_planes_pars_vertex>
      varying vec2 mistUv;
      void main(){mistUv=uv;vec4 mvPosition=modelViewMatrix*vec4(position,1.);gl_Position=projectionMatrix*mvPosition;
      #include <clipping_planes_vertex>
      }`,
    fragmentShader:`#include <clipping_planes_pars_fragment>
      varying vec2 mistUv;uniform vec2 uSize;uniform float uSeconds,uDanger,uLayer;uniform vec3 uTone;
      float noise1(vec2 p){
        vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
        vec4 h=fract(sin(dot(i,vec2(17.3,47.7))+vec4(0.,17.3,47.7,65.))*1173.4);
        return mix(mix(h.x,h.y,f.x),mix(h.z,h.w,f.x),f.y);
      }
      void main(){
        #include <clipping_planes_fragment>
        vec2 uv=mistUv;vec2 coords=uv*uSize;
        vec2 edges=min(uv,1.-uv)*uSize;
        float edge=min(edges.x,edges.y);
        float veil=smoothstep(.02,.52,edge);
        float drift=mix(1.,-1.35,uLayer);
        float scale=mix(.65,.48,uLayer);
        float cloud=noise1(coords*scale+vec2(uSeconds*.12*drift,-uSeconds*.045)+uLayer*11.7);
        float strands=noise1(coords*vec2(.52,1.45)+vec2(-uSeconds*.15*drift,cloud*2.4+uLayer*5.3));
        float billow=smoothstep(.32,.84,.58*cloud+.42*strands);
        float rim=1.-smoothstep(.05,.46,edge);
        float edgePuff=rim*smoothstep(.16,.66,cloud)*.34;
        float baseAlpha=mix(.24,.15,uLayer);
        float plumeAlpha=mix(.36,.32,uLayer);
        float alpha=veil*(baseAlpha+plumeAlpha*billow+.08*uDanger)+edgePuff*(1.-uLayer*.35);
        alpha+=uDanger*.26*(1.-smoothstep(.03,.15,abs(edge-.18)))*smoothstep(.25,.65,cloud);
        vec3 col=mix(uTone,vec3(.93,.98,.97),billow*.32*(1.-uDanger*.55));
        gl_FragColor=vec4(col*(.92+.24*billow),min(.74,alpha));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`
  });
}
