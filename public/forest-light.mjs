// A shared, world-locked canopy pattern covers the ground and the stonework.
// Below ground its gaze-independent cool bounce replaces outdoor sunlight.
export const woodlandLightGLSL = `
  uniform sampler2D uCanopyLight;
  vec3 woodlandLight(vec3 worldP){
    vec2 p=worldP.xz;
    float axis=abs(sin(dot(p-vec2(16.,27.),vec2(.141,-.073))+.10*sin(p.y*.30)));
    float opening=1.0-smoothstep(.18,.91,axis);
    float canopy=texture2D(uCanopyLight,mat2(.94,-.34,.34,.94)*p*.044+vec2(.21,.57)).r;
    float light=smoothstep(.25,.94,canopy)*(.16+.84*opening);
    float down=smoothstep(-3.9,-.1,worldP.y);
    vec3 outside=mix(vec3(.27,.51,.65),vec3(1.63,1.27,.87),light);
    return mix(vec3(.64,.82,.91),outside,down);
  }
`;
