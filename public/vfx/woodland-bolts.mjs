// Each bolt's local +Z is its direction of travel. Multiple disconnected
// ridges share one geometry and material, including a fork or a spray of leaves.
function ridges(THREE,strokes){
  const positions=[];
  for(const stroke of strokes){
    let previous;
    for(const [x,y,z,w,h] of stroke){
      const ring=[[x+w,y,z],[x,y+h,z],[x-w,y,z],[x,y-h,z]];
      if(previous){
        for(let j=0;j<4;j++){
          const k=(j+1)%4;
          positions.push(...previous[j],...previous[k],...ring[j],...previous[k],...ring[k],...ring[j]);
        }
      }else positions.push(...ring[0],...ring[2],...ring[1],...ring[0],...ring[3],...ring[2]);
      previous=ring;
    }
    positions.push(...previous[0],...previous[1],...previous[2],...previous[0],...previous[2],...previous[3]);
  }
  const geo=new THREE.BufferGeometry();
  geo.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geo.computeVertexNormals();
  return geo;
}
const forms={
  wind:[
    [[-.66,0,-1.42,.015,.015],[-.59,.045,-.90,.11,.055],[-.26,.09,-.10,.23,.10],[.11,.10,.57,.17,.08],[.52,.04,1.04,.014,.012]],
    [[.13,-.10,-1.04,.012,.012],[.14,-.10,-.60,.075,.049],[.36,-.08,-.08,.125,.064],[.66,-.06,.38,.075,.045],[.83,-.03,.63,.01,.01]]
  ],
  lightning:[
    [[-.27,0,-1.49,.015,.012],[.35,0,-.64,.12,.079],[-.31,0,-.54,.19,.125],[.23,0,.24,.11,.079],[-.15,0,.20,.18,.10],[.23,0,1.49,.015,.013]],
    [[-.25,0,-.50,.07,.03],[-.74,-.04,-.24,.096,.05],[-.53,-.06,-.12,.072,.038],[-.88,-.08,.49,.012,.009]]
  ],
  plant:[
    [[0,.02,-1.11,.012,.012],[.02,.05,-.76,.078,.048],[.06,.19,.03,.36,.155],[.01,.24,.57,.23,.105],[-.17,.21,1.24,.011,.008]],
    [[0,0,-.79,.02,.01],[-.27,0,-.47,.16,.075],[-.54,-.01,-.08,.18,.08],[-.66,.02,.45,.013,.01]],
    [[0,0,-.80,.02,.01],[.24,-.04,-.56,.13,.065],[.47,-.07,-.24,.15,.066],[.63,-.09,.15,.014,.01]]
  ]
};

/** 每个引擎持有自己的弹体几何缓存，弹体消失时只销毁材质。 */
export function createBoltGeometryCache(THREE) {
  const geometries = new Map();
  return {
    get(element, size) {
      const key = element + '/' + size;
      if (!geometries.has(key)) {
        const geometry = element === 'halo'
          ? new THREE.PlaneGeometry(size, size).rotateX(-Math.PI / 2)
          : elementBoltGeometry(THREE, element, size);
        geometries.set(key, geometry);
      }
      return geometries.get(key);
    },
    dispose() {
      for (const geometry of geometries.values()) geometry.dispose();
      geometries.clear();
    },
  };
}

export function elementBoltGeometry(THREE,element,radius){
  let geo;
  if(forms[element]){
    geo=ridges(THREE,forms[element]);
  }else if(element==='space'||element==='shadow'){
    geo=new THREE.TorusGeometry(.73,element==='space'?.13:.25,5,element==='space'?6:18);
    geo.rotateY(Math.PI*.30);
  }else{
    geo=new THREE.OctahedronGeometry(1,element==='fire'?1:0);
    const p=geo.attributes.position;
    for(let i=0;i<p.count;i++){
      let x=p.getX(i),y=p.getY(i),z=p.getZ(i);
      if(element==='ice'){
        x*=.53;y*=.46;z*=1.62;
      }else{
        x=x*(.65+.17*z)-.26*Math.max(-z,0)**2;
        y*=.62+.21*z;z=z<0?z*1.73:z*.83;
      }
      p.setXYZ(i,x,y,z);
    }
    geo.computeVertexNormals();
  }
  const pos=geo.attributes.position,normal=geo.attributes.normal,tones=[];
  for(let i=0;i<pos.count;i++){
    const lit=Math.max(0,normal.getY(i)*.76+normal.getZ(i)*.26-normal.getX(i)*.49);
    const shade=.49+.51*lit;
    tones.push(shade,shade,Math.min(1,shade+.045));
  }
  geo.setAttribute('color',new THREE.Float32BufferAttribute(tones,3));
  geo.scale(radius,radius,radius);
  return geo;
}
