/**
 * 《灰林前哨》可复用 Shader 材质工厂
 * 所有着色器均原生支持：
 * 1. LayerScene 的立体楼层局部剖切（clippingPlanes）
 * 2. 浅色 S1 昼景高对比度（深色边缘勾边 + HDR 亮芯触发受控 Bloom）
 * 3. 纯数学 SDF 与过程噪声（无需外部贴图、零请求开销）
 */

const COMMON_GLSL_NOISE = /* glsl */ `
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm2(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 3; i++) {
    v += a * valueNoise(p);
    p *= 2.04;
    a *= 0.5;
  }
  return v;
}
`;

/**
 * 创建极坐标挥砍刀光 / 剑气着色器材质。
 * 几何预设为 XY 或 XZ 平面局部半径 [-1..1] 的环形或方片，通过 uAngleSpan 控制可见扇区。
 */
export function createSlashShaderMaterial(THREE, {
  baseColor,
  coreColor,
  rimColor = 0x1b241f,
  hdrBoost = 2.0,
  arcRad = Math.PI * 0.55,
  innerRadius = 0.42,
  outerRadius = 1.0,
  maxRadius = 1.04,
  weaponStyle = 0,
  sweepDir = 1,
  thrust = false,
  zigzag = false,
  pulseStart = 0,
  pierce = false,
  isWave = false,
  isCombo3 = false,
  clippingPlanes = null,
} = {}) {
  return new THREE.ShaderMaterial({
    customProgramCacheKey: () => 'ashwood-vfx-slash-v1',
    transparent: true,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    side: THREE.DoubleSide,
    clipping: Boolean(clippingPlanes?.length),
    clippingPlanes: clippingPlanes || [],
    uniforms: {
      uBaseColor: { value: new THREE.Color(baseColor ?? 0xd8fbff) },
      uCoreColor: { value: new THREE.Color(coreColor ?? 0xffffff) },
      uRimColor: { value: new THREE.Color(rimColor) },
      uBoost: { value: hdrBoost },
      uProgress: { value: 0.0 },
      uOpacity: { value: 1.0 },
      uArcRad: { value: arcRad },
      uBand: { value: new THREE.Vector2(innerRadius, outerRadius) },
      uMaxRadius: { value: maxRadius },
      uWeaponStyle: { value: weaponStyle },
      uSweepDir: { value: sweepDir },
      uThrust: { value: thrust ? 1 : 0 },
      uZigzag: { value: zigzag ? 1 : 0 },
      uPulseStart: { value: pulseStart },
      uPierce: { value: pierce ? 1 : 0 },
      uIsWave: { value: isWave ? 1.0 : 0.0 },
      uCombo3: { value: isCombo3 ? 1.0 : 0.0 },
      uTime: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      #include <common>
      #include <clipping_planes_pars_vertex>
      varying vec2 vLocalPos;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vLocalPos = position.xz;
        vec3 blade = position;
        vec4 mvPosition = modelViewMatrix * vec4(blade, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }
    `,
    fragmentShader: /* glsl */ `
      #include <common>
      #include <clipping_planes_pars_fragment>
      uniform vec3 uBaseColor;
      uniform vec3 uCoreColor;
      uniform vec3 uRimColor;
      uniform float uBoost;
      uniform float uProgress;
      uniform float uOpacity;
      uniform float uArcRad;
      uniform vec2 uBand;
      uniform float uMaxRadius;
      uniform float uWeaponStyle;
      uniform float uSweepDir;
      uniform float uThrust;
      uniform float uZigzag;
      uniform float uPulseStart;
      uniform float uIsWave;
      uniform float uCombo3;
      uniform float uTime;
      varying vec2 vLocalPos;
      varying vec2 vUv;
      ${COMMON_GLSL_NOISE}

      void main() {
        #include <clipping_planes_fragment>
        // 局部坐标：+Z 为正向弧顶（与 Ashwood 剑气基准一致）
        if (uZigzag > 0.5) {
          // 细剑锐角箭镞折线刀浪：宽实渐变锋面 + 亮白锐利前刃 + 后缘高速破风流纹，兼顾昼景暗边对比。
          float wingFade = smoothstep(0.0, 0.10, vUv.x) * (1.0 - smoothstep(0.90, 1.0, vUv.x));
          float frontRim = smoothstep(0.935, 0.99, vUv.y) * (1.0 - smoothstep(0.99, 1.0, vUv.y));
          float backEdge = smoothstep(0.0, 0.18, vUv.y);
          float bodyMask = backEdge * (1.0 - smoothstep(0.96, 1.0, vUv.y));
          float vFlow = 0.5 + 0.5 * sin(vUv.y * 14.0 - uProgress * 12.0 + abs(vUv.x - 0.5) * 18.0);
          float streak = mix(0.68, 1.0, vFlow);
          float frontEdge = smoothstep(0.66, 0.94, vUv.y) * (1.0 - smoothstep(0.96, 1.0, vUv.y));
          float centerTip = 1.0 - abs(vUv.x - 0.5) * 1.25;
          float coreGlow = clamp(frontEdge * (0.76 + 0.34 * centerTip), 0.0, 1.0);
          float lifeFade = 1.0 - smoothstep(0.58, 1.0, uProgress);
          float alpha = clamp((bodyMask * streak * (0.58 + 0.42 * vUv.y) + frontRim * 0.24) * wingFade * lifeFade * uOpacity, 0.0, 1.0);
          if (alpha < 0.015) discard;
          vec3 bladeCol = mix(uRimColor * 0.85, uBaseColor, smoothstep(0.08, 0.72, vUv.y));
          bladeCol = mix(bladeCol, uCoreColor * uBoost, pow(coreGlow, 1.35));
          bladeCol = mix(bladeCol, uRimColor * 0.72, frontRim * 0.65);
          gl_FragColor = vec4(bladeCol, alpha);
          return;
        }
        if (uThrust > 0.5) {
          // 细剑“闪光”笔直高速星光突刺：无抖动直线聚光矛刺 + 刺尖十字/八芒星闪爆 + 破风小光环。
          float phase = (uProgress - uPulseStart) / mix(1.0, 0.5, uCombo3);
          if (phase < 0.0 || phase >= 1.0) discard;
          float shotT = clamp(phase / 0.26, 0.0, 1.0);
          float head = mix(0.18, 0.98, 1.0 - pow(1.0 - shotT, 3.0));
          float tail = mix(0.0, 0.78, smoothstep(0.18, 0.96, phase));
          float along = vLocalPos.y;
          if (along > head + 0.10 || along < tail - 0.06) discard;

          float u = clamp((along - tail) / max(0.08, head - tail), 0.0, 1.0);
          float lanceEnv = sin(3.14159 * pow(u, 0.65)) * (1.0 - 0.58 * smoothstep(0.74, 1.0, u));
          float halfWidth = mix(0.012, 0.054, lanceEnv);
          float radial = abs(vLocalPos.x) / max(0.004, halfWidth);
          float inSeg = step(tail - 0.03, along) * step(along, head + 0.008);
          float spearMask = inSeg * (1.0 - smoothstep(0.45, 1.0, radial));
          float spearCore = step(tail - 0.01, along) * step(along, head) * (1.0 - smoothstep(0.06, 0.46, radial));

          // 刺尖十字与轻微斜向星芒瞬闪
          float tipZ = head - 0.035;
          vec2 sp = vec2(vLocalPos.x, along - tipZ);
          float starLife = smoothstep(0.02, 0.14, phase) * (1.0 - smoothstep(0.24, 0.76, phase));
          float crossH = exp(-abs(sp.y) * 95.0) * exp(-abs(sp.x) * 14.0);
          float crossV = exp(-abs(sp.x) * 95.0) * exp(-abs(sp.y) * 11.0);
          float d1 = abs(sp.x * 0.7071 + sp.y * 0.7071);
          float d2 = abs(sp.x * 0.7071 - sp.y * 0.7071);
          float diagStar = max(exp(-d1 * 120.0) * exp(-d2 * 24.0), exp(-d2 * 120.0) * exp(-d1 * 24.0)) * 0.65;
          float starGlow = clamp((max(crossH, crossV) + diagStar) * starLife, 0.0, 1.25);

          // 刺身前中段扁椭圆破风小光环
          float ringPhase = smoothstep(0.05, 0.62, phase);
          float ringLife = smoothstep(0.04, 0.14, phase) * (1.0 - smoothstep(0.22, 0.66, phase));
          float ringZ = mix(0.28, 0.68, smoothstep(0.06, 0.52, phase));
          float ringRx = mix(0.045, 0.165, ringPhase);
          float ringRz = mix(0.022, 0.058, ringPhase);
          float eDist = length(vec2(vLocalPos.x / max(0.01, ringRx), (along - ringZ) / max(0.01, ringRz)));
          float windRing = exp(-pow((eDist - 1.0) / 0.24, 2.0)) * ringLife * 0.85;

          float fade = smoothstep(tail - 0.03, tail + 0.12, along) * (1.0 - smoothstep(0.55, 1.0, phase));
          float bodyAlpha = spearMask * fade;
          float alpha = clamp(max(max(bodyAlpha, starGlow), windRing) * uOpacity, 0.0, 1.0);
          if (alpha < 0.015) discard;

          vec3 col = mix(uRimColor, uBaseColor, 1.0 - smoothstep(0.32, 0.92, radial));
          float coreHot = clamp(max(spearCore * fade, max(starGlow * 0.95, windRing * 0.55)), 0.0, 1.0);
          col = mix(col, mix(uCoreColor, vec3(uBoost), 0.65), coreHot);
          gl_FragColor = vec4(col, alpha);
          return;
        }
        float r = length(vLocalPos);
        float angle = atan(vLocalPos.x, vLocalPos.y); // -PI..PI, 0 为 +Z 轴正前方
        float halfArc = max(0.25, uArcRad * 0.5);
        float normAngle = angle / halfArc; // [-1..1]

        if (abs(normAngle) > 1.08 || r < 0.22 || r > uMaxRadius) discard;

        // 径向包络：外刃厚实锋利，内侧渐收
        // Each mesh has its own radial envelope, including the third strike's outer ring.
        float band = (r - uBand.x) / (uBand.y - uBand.x);
        bool heavy = uWeaponStyle == 1.0;
        bool rapier = uWeaponStyle == 2.0;
        float innerEdge = (heavy ? 0.0 : rapier ? 0.35 : 0.12) + 0.2 * abs(normAngle);
        float outerEdge = 1.0 - 0.10 * normAngle * normAngle;
        float radialMask = smoothstep(innerEdge - 0.12, innerEdge + 0.08, band) *
                           (1.0 - smoothstep(outerEdge - 0.08, outerEdge + 0.01, band));

        // 挥砍扫掠方向（非剑气时从 -1 快速扫过 +1；剑气保持对称月牙）
        float sweepHead = mix(-0.62, 1.15, clamp(uProgress * 2.6, 0.0, 1.0));
        float sweepMask = 1.0;
        if (uIsWave < 0.5 && uThrust < 0.5) {
          float signedAngle = normAngle * uSweepDir;
          float behind = sweepHead - signedAngle;
          sweepMask = smoothstep(-0.08, 0.16, behind) * (1.0 - smoothstep(0.65, 1.65, behind));
          if (rapier) sweepMask = max(sweepMask, exp(-abs(normAngle) * 6.0));
        } else {
          sweepMask = 1.0 - smoothstep(0.65, 1.05, abs(normAngle));
        }

        // 程序化条纹撕裂与溶解消散
        float n = fbm2(vec2(normAngle * 5.0 - uTime * 3.0, r * 9.0));
        float dissolve = smoothstep(uProgress * 0.92 - 0.15, uProgress * 0.92 + 0.22, n * 0.72 + (1.0 - uProgress) * 0.45);
        float edgeSharp = smoothstep(outerEdge - 0.25, outerEdge - 0.07, band) * radialMask;
        if (rapier) edgeSharp = max(edgeSharp, exp(-abs(normAngle) * 18.0) * radialMask);

        // S1 浅色昼景需要清晰暗色轮廓托底，保证高饱和法术在浅灰绿地面上依然锐利
        float rimBand = smoothstep(0.05, 0.25, radialMask * sweepMask) * (1.0 - smoothstep(0.25, 0.52, radialMask * sweepMask));
        float alpha = clamp(radialMask * sweepMask * mix(1.0, dissolve, step(0.15, uProgress)) * uOpacity, 0.0, 1.0);
        if (alpha < 0.015) discard;

        vec3 col = mix(uRimColor, uBaseColor * 0.95, smoothstep(0.05, 0.42, radialMask));
        // 高亮度刀刃亮芯 + 第三段重击双刃加强（外环不溢白，仅最细刀锋触发 HDR Bloom）
        float coreStreak = pow(clamp(edgeSharp * (1.0 + uCombo3 * 0.25), 0.0, 1.0), 1.8);
        col = mix(col, uCoreColor * uBoost, clamp(coreStreak * 1.1, 0.0, 1.0));
        col = mix(col, uRimColor * 0.85, rimBand * (heavy ? 0.90 : 0.55));

        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
}

/**
 * 创建高速流动能量光束 / 折射光束着色器材质。
 * vUv.x 沿光束行进方向 [0..1]，vUv.y 横跨光束宽度 [0..1]。
 */
export function createBeamShaderMaterial(THREE, {
  baseColor,
  coreColor,
  hdrBoost = 2.35,
  isRefract = false,
  clippingPlanes = null,
} = {}) {
  return new THREE.ShaderMaterial({
    customProgramCacheKey: () => 'ashwood-vfx-beam-v1',
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    clipping: Boolean(clippingPlanes?.length),
    clippingPlanes: clippingPlanes || [],
    uniforms: {
      uBaseColor: { value: new THREE.Color(baseColor ?? 0x7692ff) },
      uCoreColor: { value: new THREE.Color(coreColor ?? 0xffffff) },
      uBoost: { value: hdrBoost },
      uTime: { value: 0.0 },
      uProgress: { value: 0.0 },
      uIsRefract: { value: isRefract ? 1.0 : 0.0 },
      uOpacity: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      #include <common>
      #include <clipping_planes_pars_vertex>
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }
    `,
    fragmentShader: /* glsl */ `
      #include <common>
      #include <clipping_planes_pars_fragment>
      uniform vec3 uBaseColor;
      uniform vec3 uCoreColor;
      uniform float uBoost;
      uniform float uTime;
      uniform float uProgress;
      uniform float uIsRefract;
      uniform float uOpacity;
      varying vec2 vUv;
      ${COMMON_GLSL_NOISE}

      void main() {
        #include <clipping_planes_fragment>
        float lateral = abs(vUv.y * 2.0 - 1.0);
        // 细微锯齿扰动，折射光束带更强电流颤动
        float jitter = (valueNoise(vec2(vUv.x * 14.0 - uTime * 22.0, uTime * 9.0)) - 0.5) * mix(0.14, 0.28, uIsRefract);
        float d = clamp(lateral + jitter * (1.0 - lateral * 0.4), 0.0, 1.2);

        // 随生命周期先充能缩窄再消散
        float lifeEnv = smoothstep(0.0, 0.14, uProgress) * (1.0 - smoothstep(0.62, 1.0, uProgress));
        float widthScale = mix(0.65, 1.0, lifeEnv);
        d /= max(0.25, widthScale);

        float outerGlow = exp(-d * d * 4.2);
        float core = exp(-d * d * 18.0);
        // 沿光束前进的流光脉冲
        float pulse = 0.72 + 0.28 * sin(vUv.x * 26.0 - uTime * 28.0);
        // 两端渐收，防止平头截面穿帮
        float endFade = smoothstep(0.0, 0.06, vUv.x) * smoothstep(1.0, 0.94, vUv.x);

        float alpha = clamp((outerGlow * 0.85 + core * 0.4) * lifeEnv * endFade * uOpacity, 0.0, 1.0);
        if (alpha < 0.015) discard;

        vec3 col = mix(uBaseColor * 1.15, uCoreColor * uBoost * pulse, clamp(core * 1.25, 0.0, 1.0));
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
}

/**
 * 创建 SDF 战术投影圆盘 Shader 材质，统一驱动：
 * - mode 0: 七系持续领域（field）与图腾/信标环
 * - mode 1: 宿敌 1.0s 进度预警圈（telegraph）
 * - mode 2: 爆发 / 共鸣 / 过载 / 落地冲击波（burst / resonance / overcharge / landing）
 * - mode 3: 施法脚底星轨阵（castRune）
 */
export function createFieldShaderMaterial(THREE, {
  baseColor,
  coreColor,
  secondaryColor = null,
  hdrBoost = 2.0,
  mode = 0,
  variant = 0,
  clippingPlanes = null,
} = {}) {
  return new THREE.ShaderMaterial({
    customProgramCacheKey: () => 'ashwood-vfx-field-v1',
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    clipping: Boolean(clippingPlanes?.length),
    clippingPlanes: clippingPlanes || [],
    uniforms: {
      uBaseColor: { value: new THREE.Color(baseColor ?? 0xff8a36) },
      uCoreColor: { value: new THREE.Color(coreColor ?? 0xfff0b8) },
      uSecondaryColor: { value: new THREE.Color(secondaryColor ?? baseColor ?? 0x79d9cf) },
      uBoost: { value: hdrBoost },
      uMode: { value: mode },
      uVariant: { value: variant },
      uTime: { value: 0.0 },
      uProgress: { value: 0.0 },
      uPull: { value: 0.0 },
      uOvercharged: { value: 0.0 },
      uOpacity: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      #include <common>
      #include <clipping_planes_pars_vertex>
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }
    `,
    fragmentShader: /* glsl */ `
      #include <common>
      #include <clipping_planes_pars_fragment>
      uniform vec3 uBaseColor;
      uniform vec3 uCoreColor;
      uniform vec3 uSecondaryColor;
      uniform float uBoost;
      uniform float uMode;
      uniform float uVariant;
      uniform float uTime;
      uniform float uProgress;
      uniform float uPull;
      uniform float uOvercharged;
      uniform float uOpacity;
      varying vec2 vUv;
      ${COMMON_GLSL_NOISE}

      void main() {
        #include <clipping_planes_fragment>
        vec2 p = vUv * 2.0 - 1.0;
        float r = length(p);
        if (r > 1.0) discard;
        float theta = atan(p.y, p.x);

        vec3 outCol = uBaseColor;
        float alpha = 0.0;

        if (uMode < 0.5) {
          // Mode 0: 七系领域与光环（外框虚线刻度 + 元素内纹 + 牵引流）
          // Mark the actual radius with restrained broken pigment. The spell's
          // material occupies its rim, leaving the active battlefield legible.
          float edge=1.0-smoothstep(.012,.042,abs(r-.952));
          float ticks=smoothstep(.08,.45,cos(theta*18.0));
          float shell=smoothstep(.24,.69,r)*(1.0-smoothstep(.93,.995,r));
          float pattern=0.0;
          if(uVariant<.5){
            float grain=fbm2(p*4.8+vec2(uTime*.35,-uTime*.72));
            float tongues=sin(theta*11.0+grain*7.0-uTime*1.8);
            float rift=.72+.15*tongues+.07*sin(theta*19.0+uTime);
            pattern=(1.0-smoothstep(.014,.086,abs(r-rift)))*(.55+.45*grain);
          }else if(uVariant<1.5){
            float vane=sin(theta*3.0+r*10.0-uTime*2.6);
            pattern=pow(max(0.0,vane),9.0)*(.4+.6*r);
          }else if(uVariant<2.5){
            float fracture=.66+.13*sin(9.0*theta)+.095*sin(22.0*theta+floor(uTime*5.0));
            pattern=1.0-smoothstep(.009,.04,abs(r-fracture));
          }else if(uVariant<3.5){
            float axis=abs(sin(theta*3.0));
            float branches=abs(sin(theta*6.0+r*12.0));
            pattern=max(1.0-smoothstep(.018,.078,axis),.64*(1.0-smoothstep(.02,.09,branches)))*shell;
          }else if(uVariant<4.5){
            float vine=sin(theta*6.0+r*11.0-uTime*.72);
            pattern=pow(max(vine,0.0),7.0)*(.42+.58*abs(cos(theta*9.0-r*5.0)));
          }else if(uVariant<5.5){
            float orbit=length(vec2(p.x+.24*sin(uTime*.5),p.y*.71));
            pattern=(1.0-smoothstep(.011,.04,abs(orbit-.52)))*(.44+.56*ticks);
          }else{
            float fold=r+.095*sin(theta*4.0-uTime);
            pattern=(1.0-smoothstep(.016,.098,abs(fold-.70)))*(.50+.50*sin(theta*3.0+uTime));
          }
          float glyph=smoothstep(.25,.8,cos(theta*8.0+sin(theta*2.0)))*(1.0-smoothstep(.012,.03,abs(r-.84)));
          float energy=pattern*shell;
          alpha=clamp((edge*(.40+.43*ticks)+energy*.76+glyph*.32+shell*.046)*uOpacity,0.0,.94);
          outCol=mix(uBaseColor*.68,uCoreColor*(.93*uBoost),clamp(energy*.87+edge*.27+uOvercharged*.15,0.0,1.0));
        } else if (uMode < 1.5) {
          // Mode 1: 宿敌 1.0s 预警圈（清晰警示底 + 由内向外精确进度填充 + 临界闪光）
          float outerRim = exp(-pow(abs(r - 0.94) * 38.0, 2.0));
          float dash = step(0.1, sin(theta * 16.0 - uTime * 3.0));
          float fillEdge = exp(-pow(abs(r - uProgress * 0.92) * 34.0, 2.0));
          float innerFill = (1.0 - smoothstep(uProgress * 0.92 - 0.02, uProgress * 0.92 + 0.02, r)) * 0.48;
          float baseDanger = (1.0 - smoothstep(0.92, 0.96, r)) * 0.2;
          float urgentPulse = step(0.82, uProgress) * (0.5 + 0.5 * sin(uTime * 36.0));
          alpha = clamp((outerRim * mix(0.65, 1.0, dash) + fillEdge + innerFill + baseDanger) * uOpacity, 0.0, 0.98);
          outCol = mix(uBaseColor * 0.78, uCoreColor * (uBoost * 0.92 + urgentPulse * 0.65), clamp(fillEdge * 0.85 + outerRim * 0.55 + urgentPulse * 0.45, 0.0, 1.0));
        } else if (uMode < 2.5) {
          // Mode 2: 径向冲击波（burst / resonance / overcharge / landing）
          float waveR = mix(0.14, 0.96, pow(uProgress, 0.72));
          float ring1 = exp(-pow(abs(r - waveR) * 26.0, 2.0));
          float ring2 = exp(-pow(abs(r - waveR * 0.68) * 22.0, 2.0)) * 0.72;
          float fade = 1.0 - smoothstep(0.42, 1.0, uProgress);
          float flash = (1.0 - smoothstep(0.0, 0.45, uProgress)) * (1.0 - r) * 0.35;
          alpha = clamp((ring1 + ring2 + flash) * fade * uOpacity, 0.0, 0.98);
          vec3 mixedTone = mix(uBaseColor * 0.82, uSecondaryColor * 0.88, smoothstep(0.35, 0.75, ring2 / max(0.01, ring1 + ring2)));
          outCol = mix(mixedTone, uCoreColor * uBoost, clamp(ring1 * 0.72 + flash, 0.0, 1.0));
        } else {
          // Mode 3: 施法星轨法阵（castRune / marker）
          float ringA = exp(-pow(abs(r - 0.88) * 34.0, 2.0));
          float star = abs(cos(theta * 3.0 + uTime * 2.5)) * 0.35 + 0.45;
          float ringStar = exp(-pow(abs(r - star) * 30.0, 2.0)) * 0.78;
          float fade = 1.0 - smoothstep(0.55, 1.0, uProgress);
          alpha = clamp((ringA + ringStar) * fade * uOpacity, 0.0, 0.98);
          outCol = mix(uBaseColor * 0.8, uCoreColor * uBoost, clamp(ringA * 0.7, 0.0, 1.0));
        }

        if (alpha < 0.012) discard;
        gl_FragColor = vec4(outCol, alpha);
      }
    `,
  });
}

/**
 * 创建菲涅尔能量护盾罩 Shader 材质（用于角色/敌怪护盾表现）。
 */
export function createShieldShaderMaterial(THREE, { baseColor = 0x7692ff, coreColor = 0xe4ecff, hdrBoost = 2.0 } = {}) {
  return new THREE.ShaderMaterial({
    customProgramCacheKey: () => 'ashwood-vfx-shield-v1',
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uBaseColor: { value: new THREE.Color(baseColor) },
      uCoreColor: { value: new THREE.Color(coreColor) },
      uBoost: { value: hdrBoost },
      uTime: { value: 0.0 },
      uOpacity: { value: 0.85 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormalW;
      varying vec3 vViewDir;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vViewDir = normalize(cameraPosition - worldPos.xyz);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uBaseColor;
      uniform vec3 uCoreColor;
      uniform float uBoost;
      uniform float uTime;
      uniform float uOpacity;
      varying vec3 vNormalW;
      varying vec3 vViewDir;
      varying vec2 vUv;
      void main() {
        float fresnel = pow(1.0 - abs(dot(normalize(vNormalW), normalize(vViewDir))), 2.2);
        float scan = 0.65 + 0.35 * sin(vUv.y * 28.0 - uTime * 5.0);
        float alpha = clamp((fresnel * 0.92 + 0.08) * scan * uOpacity, 0.0, 0.95);
        vec3 col = mix(uBaseColor, uCoreColor * uBoost, smoothstep(0.4, 0.95, fresnel));
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
}

/**
 * 创建零贴图程序化软光晕材质（用于弹道中心光核、光束端点星芒与无 Bloom 降级伪辉光）。
 */
export function createGlowDiscMaterial(THREE, { color = 0xffffff, hdrBoost = 2.1, additive = true } = {}) {
  return new THREE.ShaderMaterial({
    customProgramCacheKey: () => 'ashwood-vfx-glow-v1',
    transparent: true,
    depthWrite: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uColor: { value: new THREE.Color(color) },
      uBoost: { value: hdrBoost },
      uOpacity: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uBoost;
      uniform float uOpacity;
      varying vec2 vUv;
      void main() {
        float d = length(vUv * 2.0 - 1.0);
        if (d > 1.0) discard;
        float glow = exp(-d * d * 4.5) * (1.0 - smoothstep(0.75, 1.0, d));
        float core = exp(-d * d * 18.0);
        vec3 col = uColor * mix(1.0, uBoost, core);
        gl_FragColor = vec4(col, clamp(glow * uOpacity, 0.0, 1.0));
      }
    `,
  });
}

/** 形态着色器共用视空间裁切与色板。位移先于 mvPosition，折线的剖切随电弧更新。 */
function formShader(THREE, options, key, uniforms, declarations, fragment, vertex = '') {
  const { baseColor = 0x78cce6, coreColor = 0xffffff, hdrBoost = 2, clippingPlanes = [] } = options;
  return new THREE.ShaderMaterial({
    customProgramCacheKey: () => key,
    transparent: true, side: THREE.DoubleSide, depthWrite: false,
    clipping: true, clippingPlanes,
    uniforms: {
      uBaseColor: { value: new THREE.Color(baseColor) }, uCoreColor: { value: new THREE.Color(coreColor) },
      uBoost: { value: hdrBoost }, uTime: { value: 0 }, uProgress: { value: 0 }, uOpacity: { value: 1 },
      ...uniforms,
    },
    vertexShader: `
      #include <clipping_planes_pars_vertex>
      varying vec2 vUv;
      varying vec3 vLocal, vNormal, vEye;
      uniform float uTime;
      ${declarations}
      void main() {
        vUv = uv;
        vec3 pos = position;
        ${vertex}
        vLocal = pos;
        vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
        vEye = -mvPosition.xyz;
        vNormal = normalMatrix * normal;
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }
    `,
    fragmentShader: `
      #include <clipping_planes_pars_fragment>
      varying vec2 vUv;
      varying vec3 vLocal, vNormal, vEye;
      uniform vec3 uBaseColor, uCoreColor;
      uniform float uBoost, uTime, uOpacity, uProgress;
      ${declarations}
      ${COMMON_GLSL_NOISE}
      void main() {
        #include <clipping_planes_fragment>
        ${fragment}
        if (alpha * uOpacity < 0.008) discard;
        gl_FragColor = vec4(col, clamp(alpha * uOpacity, 0.0, 1.0));
      }
    `,
  });
}

/** 局部 XZ 极坐标在圆台和吸积盘上连续；对数半径让靠近奇点的臂纹卷得更紧。 */
export function createVortexShaderMaterial(THREE, options = {}) {
  return formShader(THREE, options, 'ashwood-vfx-vortex-v1', {
    uSwirlSpeed: { value: 1 }, uPull: { value: 0 }, uSingularity: { value: 0 }, uOvercharged: { value: 0 },
  }, 'uniform float uSwirlSpeed, uPull, uSingularity, uOvercharged;', `
    float r = max(0.025, length(vLocal.xz));
    float angle = atan(vLocal.z, vLocal.x);
    float phase = angle * 3.0 + log(r) * mix(5.0, 10.0, uSingularity)
                + uTime * uSwirlSpeed * (2.0 + min(abs(uPull), 3.0));
    float dist = abs(fract(phase / 6.283185 + 0.5) - 0.5) * r;
    float arm = 1.0 - smoothstep(0.012, 0.088, dist);
    float filament = 1.0 - smoothstep(0.004, 0.025, dist);
    float alpha = (0.07 + 0.63 * arm + 0.24 * filament) * (1.0 - 0.55 * uProgress);
    vec3 col = mix(uBaseColor * mix(0.62, 0.18, uSingularity),
                   uCoreColor * (uBoost + 0.4 * uOvercharged), filament);
  `);
}

/** 顶点沿分段带横向跳变，两端固定；片元叠加细锯齿与白热电芯。 */
export function createArcBoltShaderMaterial(THREE, options = {}) {
  return formShader(THREE, options, 'ashwood-vfx-arc-v1', { uSeed: { value: 0 } },
    'uniform float uSeed;', `
      float taper = sin(3.141593 * vUv.x);
      float fine = abs(fract(vUv.x * 39.0 + uSeed + floor(uTime * 18.0) * 0.37) - 0.5);
      float d = abs(vUv.y - 0.5 - (fine - 0.25) * taper * 0.38);
      float core = 1.0 - smoothstep(0.03, 0.12, d);
      float alpha = (1.0 - smoothstep(0.06, 0.5, d)) * smoothstep(0.0, 0.13, taper) * (1.0 - 0.7 * uProgress);
      vec3 col = mix(uBaseColor, mix(uCoreColor, vec3(1.0), 0.7) * uBoost, core);
    `, `
      float tick = floor(uTime * 14.0) + uSeed;
      float segment = round(uv.x * 24.0);
      float coarse = sin(segment * 1.7 + tick * 3.1);
      float jag = fract(sin(segment * 45.3 + tick * 17.2) * 4375.8) - 0.5;
      pos.z += sin(uv.x * 3.141593) * (0.43 * coarse + 0.38 * jag);
    `);
}

/** 交错六角晶胞沿罩面排布，视线掠过棱面时留下亮边，脉冲由底向顶扫过。 */
export function createPrismShieldShaderMaterial(THREE, options = {}) {
  return formShader(THREE, options, 'ashwood-vfx-prism-shield-v1', { uPulse: { value: 0 } },
    'uniform float uPulse;', `
      vec2 cell = vUv * vec2(24.0, 12.0 * 1.73205);
      vec2 tile = vec2(1.0, 1.73205);
      vec2 a = mod(cell, tile) - tile * 0.5;
      vec2 b = mod(cell + tile * 0.5, tile) - tile * 0.5;
      vec2 h = abs(dot(a,a) < dot(b,b) ? a : b);
      float edge = max(h.x, dot(h, vec2(0.5, 0.866025)));
      float grid = smoothstep(0.435, 0.492, edge);
      float rim = pow(1.0 - abs(dot(normalize(vNormal), normalize(vEye))), 2.0);
      float wave = exp(-12.0 * abs(vUv.y - (1.0 - uPulse))) * uPulse;
      float alpha = 0.045 + grid * 0.36 + rim * 0.6 + wave * 0.75;
      vec3 col = mix(uBaseColor * 0.72, uCoreColor * uBoost, clamp(grid * 0.38 + rim + wave, 0.0, 1.0));
    `);
}

/** 残痕保留元素各自的笔触，消散时边缘先碎开，再褪去中心颜色。 */
export function createResidueShaderMaterial(THREE, options = {}) {
  return formShader(THREE, options, 'ashwood-vfx-residue-v1', { uVariant: { value: 0 } },
    'uniform float uVariant;', `
      vec2 p = vUv * 2.0 - 1.0;
      float r = length(p);
      float a = atan(p.y, p.x);
      float grain = fbm2(p * 6.5);
      float d;
      if (uVariant < 0.5) {
        d = abs(grain - 0.46) * 1.4;                         // 焦土火裂
      } else if (uVariant < 1.5) {
        d = min(abs(sin(3.0*a))*r, abs(fract(5.0*r + abs(sin(3.0*a))) - 0.5)*0.6); // 霜枝
      } else if (uVariant < 2.5) {
        d = abs(p.y + 0.38*sin(5.0*p.x) + 0.42*(abs(fract(p.x*6.0)-0.5)-0.25)); // 折电
      } else if (uVariant < 3.5) {
        d = abs(sin(3.0*a + r*9.0 + 1.2*grain))*0.39;       // 藤须
      } else if (uVariant < 4.5) {
        d = abs(fract(log(max(r, 0.03))*1.8 + a/3.141593)-0.5)*0.52; // 内卷轨迹
      } else if (uVariant < 5.5) {
        d = max(0.0, r*0.52 + grain - 0.69);                 // 侵蚀斑块
      } else {
        d = min(abs(r-0.72-0.09*sin(a*3.0)),abs(r-0.50-0.08*cos(a*2.0))); // 风蚀双环
      }
      float line = 1.0 - smoothstep(0.012, 0.072, d);
      float edge = 1.0 - smoothstep(0.62, 0.98, r + uProgress * (0.15 + 0.36*grain));
      float alpha = (0.13 + line*0.78) * edge * (1.0 - smoothstep(0.0, 1.0, uProgress));
      vec3 col = mix(uBaseColor*0.19, mix(uBaseColor,uCoreColor,0.32)*uBoost, line*(0.94-0.55*uProgress));
    `);
}
