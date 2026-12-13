// A shallow volume marks the active edge; shared uniforms lock it to the
// existing field's element, lifetime and pause/replay time.
export function fieldFringe(THREE, field, clips){
  const geometry=new THREE.CylinderGeometry(.94,.83,1,48,1,true);
  geometry.translate(0,.50,0);
  const keys=['uTime','uVariant','uBaseColor','uCoreColor','uOpacity','uOvercharged'];
  const uniforms=Object.fromEntries(keys.map(k=>[k,field.uniforms[k]]));
  const material=new THREE.ShaderMaterial({customProgramCacheKey:()=>'ashwood-field-fringe-v1',uniforms,transparent:true,depthWrite:false,side:THREE.DoubleSide,
    clipping:true,clippingPlanes:clips,forceSinglePass:true,
    vertexShader:`#include <clipping_planes_pars_vertex>
      varying vec2 vRim;
      void main(){vRim=uv;vec4 mvPosition=modelViewMatrix*vec4(position,1.);gl_Position=projectionMatrix*mvPosition;
      #include <clipping_planes_vertex>
      }`,
    fragmentShader:`#include <clipping_planes_pars_fragment>
      varying vec2 vRim;uniform float uTime,uVariant,uOpacity,uOvercharged;uniform vec3 uBaseColor,uCoreColor;
      void main(){
        #include <clipping_planes_fragment>
        float a=vRim.x*6.2831853, h=vRim.y, time=uTime;
        float mask=0.,heat=0.;
        if(uVariant<.5){
          float tongue=pow(.5+.5*sin(a*17.+1.0*sin(a*7.-time*2.5)+h*3.),2.);
          float tip=.12+.64*tongue*(.76+.24*sin(a*5.+time*4.));
          mask=(1.-smoothstep(tip-.10,tip+.02,h))*smoothstep(0.,.09,h);
          heat=1.-h/max(.02,tip);
        }else if(uVariant<1.5){
          float line=.33+.24*sin(3.*a+time*2.7);
          mask=(1.-smoothstep(.018,.085,abs(h-line)))*smoothstep(.07,.70,sin(3.*a-time*2.0)*.5+.5);
          heat=.65;
        }else if(uVariant<2.5){
          float line=.40+.19*sin(13.*a)+.16*sin(29.*a+floor(time*7.));
          mask=(1.-smoothstep(.013,.055,abs(h-line)))*smoothstep(.16,.50,cos(2.*a-time));heat=.88;
        }else if(uVariant<3.5){
          float tip=.18+.64*pow(max(cos(a*12.),0.),3.);
          mask=(1.-smoothstep(tip-.017,tip+.017,h))*smoothstep(.03,.18,h);
          heat=smoothstep(tip-.12,tip,h);
        }else if(uVariant<4.5){
          float blade=max(0.,cos(a*16.+h*2.+.35*sin(time*2.)));
          float tip=.09+.58*pow(blade,2.);
          mask=(1.-smoothstep(tip-.055,tip,h))*smoothstep(0.,.13,h);heat=h;
        }else{
          float line=.31+.22*sin(a*(uVariant<5.5?2.:5.)+time*1.1);
          mask=(1.-smoothstep(.02,.09,abs(h-line)))*pow(max(0.,sin(a*4.-time)),.65);heat=.6;
        }
        float alpha=mask*(.63+.16*uOvercharged)*uOpacity;
        if(alpha<.014)discard;
        gl_FragColor=vec4(mix(uBaseColor*.81,uCoreColor*1.24,clamp(heat,0.,1.)),alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`
  });
  const mesh=new THREE.Mesh(geometry,material);mesh.name='elemental-field-edge';mesh.userData.ownGeometry=true;
  mesh.renderOrder=4;return mesh;
}
