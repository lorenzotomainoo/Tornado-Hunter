import * as THREE from 'three';
import { getSoftParticleTexture } from './AssetManager';
import { noise3D } from './CloudRenderer';
import type { QualityProfile } from './GraphicsQualityManager';
import type { WindSystem } from './WindSystem';
import { createTrail } from '../vegetation/trail';
import type { TornadoSyncState } from '../net/types';

const H = 640; // taller funnel connecting deeply into lowered supercell wall cloud
const TRACK = 4; // metres per texel of the tornado scour damage track

export const KINDS = [
  { name: 'Corda', width: [12, 32], flare: 1.65 },
  { name: 'Cono', width: [80, 200], flare: 2.25 },
  { name: 'Cuneo', width: [380, 860], flare: 0.45 },
  { name: 'Multivortice', width: [210, 480], flare: 1.0 },
  { name: 'Gemelli', width: [64, 155], flare: 2.0 },
];
const WIND = [33, 45, 58, 72, 88, 108];
const LOOKS: { col: [number, number, number]; striae: number; density: number }[] = [
  { col: [1.9, 1.95, 2.05], striae: 0.3, density: 1.5 },
  { col: [1.15, 1.15, 1.18], striae: 0.24, density: 1.15 },
  { col: [0.55, 0.6, 0.68], striae: 0.12, density: 1.35 },
  { col: [0.95, 0.9, 0.85], striae: 0.36, density: 1.1 },
  { col: [1.35, 1.3, 1.4], striae: 0.28, density: 1.2 },
];
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const ramp = (t: number, a: number, b: number) => THREE.MathUtils.smoothstep(t, a, b);

const funnelShader = /* glsl */ `
  uniform sampler3D noise;
  uniform vec3 base, sky, fogColor, sunDir, sunColor, tint, flashPos;
  uniform vec2 bend;
  uniform float time, radius, flare, reach, dust, fade, multi, bound, flash, efNorm, fogDensity, night, stormSteps;
  uniform float striae, density;
  uniform vec3 kindCol;
  uniform mat4 projectionMatrix;
  varying vec3 vWorld;

  const float INV_H = 1.0 / ${H}.0;

  vec4 n4(vec3 p) { return texture(noise, p); }

  struct VortexParams {
    float ropeFactor;
    float swayAmp;
    float baseOmega;
    float scale;
    float invScale;
    float invDetailScale;
    float invCurlScale;
    float skirtH;
    float skirtR;
    float skirtMaxR;
    float upMacro;
    float upDetail;
    float upCurl;
    float reachLow;
    float reachHigh;
  };

  // Multi-layered volumetric vortex density:
  // 1) Dense helical inner condensation core
  // 2) Secondary turbulent condensation/debris sheath with curl-like shear
  // 3) Rotating lowered wall-cloud collar merging seamlessly into supercell deck
  // 4) Sub-vortices (for Multivortice morphology)
  // 5) Ground debris cloud & radial outflow dust skirt
  // detailLod: 2 = full close (<850m), 1 = medium (850..1150m, skip curl), 0 = far (>1150m, macro-only)
  vec2 densityLayers(vec3 p, VortexParams vp, int detailLod) {
    float h = clamp(p.y * INV_H, 0.0, 1.0);

    // Organic sinuous S-curve bend + height-varying sway (stronger on narrow rope tornadoes!)
    vec2 sway = vec2(
      sin(h * 6.5 + time * 0.85) * 0.65 + sin(h * 13.0 - time * 1.4) * 0.25,
      cos(h * 5.2 + time * 0.65) * 0.65 + cos(h * 11.0 + time * 1.1) * 0.25
    ) * (vp.swayAmp * h * (1.0 - h));
    vec2 axis = bend * (h * h) + sway;
    vec2 q = p.xz - axis;
    float d = length(q);

    // Non-uniform radius profile: tapered base, subtle mid-bulge, dramatic upper collar flare
    float collarFlare = smoothstep(0.66, 1.0, h) * (1.45 + flare * 0.65);
    float r = radius * (0.92 + 0.12 * sin(h * 9.0 - time * 1.2) + flare * h * h + collarFlare);

    // Tight empty-space bounding rejection skips cos/sin + 3x 3D noise fetches in clear air!
    float dBase = length(p.xz);
    float maxBodyR = h > 0.68 ? max(r * 2.0, r * 1.75 + 225.0) : r * 2.0;
    bool inBody = d < maxBodyR;
    bool inSkirt = dust > 0.001 && p.y < vp.skirtH && dBase < vp.skirtMaxR;
    if (!inBody && !inSkirt) return vec2(0.0);

    // Differential rotation: inner core spins faster than outer sheath & upper collar!
    float angCore = time * vp.baseOmega - h * (7.5 + vp.ropeFactor * 4.0);
    float csC = cos(angCore), snC = sin(angCore);
    vec2 qCore = mat2(csC, snC, -snC, csC) * q;

    // Perlin-Worley FBM + upward helical advection (rising condensation spirals!)
    vec4 nMacro = n4(vec3(qCore.x, p.y - vp.upMacro, qCore.y) * vp.invScale);
    vec4 nDetail = nMacro;
    float nCurl = nMacro.a;
    if (detailLod >= 1) {
      float angSheath = time * vp.baseOmega * 0.55 - h * 4.2;
      float csS = cos(angSheath), snS = sin(angSheath);
      vec2 qSheath = mat2(csS, snS, -snS, csS) * q;
      nDetail = n4(vec3(qSheath.x, p.y - vp.upDetail, qSheath.y) * vp.invDetailScale);
      // Curl-like UV distortion creating dramatic horizontal striated inflow bands (close range only)
      if (inBody && detailLod >= 2) {
        vec3 curlWarp = vec3(nMacro.g - 0.5, nMacro.b - 0.5, nMacro.r - 0.5) * (vp.scale * 0.26);
        nCurl = n4((vec3(qSheath.x, p.y - vp.upCurl, qSheath.y) + curlWarp) * vp.invCurlScale).a;
      }
    }

    float body = 0.0;
    if (inBody) {
      float turb = (nMacro.a - 0.5) * 0.95 + (nDetail.g - 0.5) * 0.55 + (nCurl - 0.5) * 0.55;

      // 1) Dense central condensation core
      float core = smoothstep(r * 0.78, r * 0.28, d + turb * r * 0.55);
      // 2) Outer turbulent condensation & debris veil (striated, slightly wispy)
      float sheath = smoothstep(r * 1.24, r * 0.62, d + turb * r * 0.95) * (0.45 + 0.55 * nCurl);
      body = max(core, sheath * 0.78);

      // 3) Multivortex orbiting suction vortices
      if (multi > 0.5) {
        body *= 0.38;
        float baseOrb = time * (1.35 + efNorm * 0.4) - h * 3.5;
        for (int i = 0; i < 3; i++) {
          float fi = float(i);
          float orb = baseOrb + fi * 2.0944;
          vec2 subCenter = vec2(cos(orb), sin(orb)) * r * (0.58 + 0.1 * sin(time * 2.0 + fi));
          float subD = length(q - subCenter);
          float subR = r * (0.25 + 0.05 * sin(h * 10.0 + fi));
          body = max(body, smoothstep(subR, subR * 0.35, subD + turb * r * 0.26));
        }
      }

      // Touchdown progression from cloud base downward
      body *= smoothstep(vp.reachLow, vp.reachHigh, h);

      // 4) Rotating mesocyclone collar clouds at top (y > 430m) blending seamlessly into sky wall cloud
      if (h > 0.68) {
        float collarH = smoothstep(0.68, 0.88, h) * (1.0 - smoothstep(0.95, 1.0, h));
        float collar = smoothstep(r * 1.75 + 140.0, r * 0.4, d + (nMacro.a - 0.45) * 190.0) * collarH * 0.85;
        body = max(body, collar);
      }
    }

    // 5) Intense Ground Debris Cloud & Radial Outflow Dust Skirt hugging the terrain!
    float skirt = 0.0;
    if (inSkirt) {
      float skirtTurb = (nDetail.a - 0.48) * 1.15 + (nMacro.g - 0.5) * 0.85;
      skirt = dust
        * smoothstep(vp.skirtR, radius * 0.35, dBase + skirtTurb * (radius * 1.5 + 24.0))
        * smoothstep(vp.skirtH, 2.0, p.y)
        * (0.72 + 0.48 * smoothstep(28.0, 0.0, p.y));
    }

    float totalD = clamp(max(body, skirt * 0.92), 0.0, 1.0) * fade;
    // Second component returns dust-vs-condensation weight (1 = soil/debris dust, 0 = dark storm cloud condensation)
    float dustWeight = clamp(skirt * 1.35 + (1.0 - smoothstep(12.0, 195.0 + radius * 0.4, p.y)) * dust * 0.85, 0.0, 1.0);
    return vec2(totalD, dustWeight);
  }

  // Lightweight macro-only density for self-shadowing & sky-occlusion taps (1 3D fetch + 1 rotation)
  float densityShadow(vec3 p, VortexParams vp) {
    float h = clamp(p.y * INV_H, 0.0, 1.0);
    vec2 sway = vec2(
      sin(h * 6.5 + time * 0.85) * 0.65,
      cos(h * 5.2 + time * 0.65) * 0.65
    ) * (vp.swayAmp * h * (1.0 - h));
    vec2 q = p.xz - (bend * (h * h) + sway);
    float d = length(q);

    float collarFlare = smoothstep(0.66, 1.0, h) * (1.45 + flare * 0.65);
    float r = radius * (0.92 + flare * h * h + collarFlare);
    float dBase = length(p.xz);
    float maxBodyR = h > 0.68 ? max(r * 2.0, r * 1.75 + 210.0) : r * 2.0;
    bool inBody = d < maxBodyR;
    bool inSkirt = dust > 0.001 && p.y < vp.skirtH && dBase < vp.skirtMaxR;
    if (!inBody && !inSkirt) return 0.0;

    float angCore = time * vp.baseOmega - h * (7.5 + vp.ropeFactor * 4.0);
    float csC = cos(angCore), snC = sin(angCore);
    vec2 qCore = mat2(csC, snC, -snC, csC) * q;
    float nMacroA = n4(vec3(qCore.x, p.y - vp.upMacro, qCore.y) * vp.invScale).a;
    float turb = (nMacroA - 0.5) * 1.15;

    float body = 0.0;
    if (inBody) {
      body = smoothstep(r * 1.15, r * 0.35, d + turb * r * 0.72) * smoothstep(vp.reachLow, vp.reachHigh, h);
      if (h > 0.68) {
        float collarH = smoothstep(0.68, 0.88, h) * (1.0 - smoothstep(0.95, 1.0, h));
        body = max(body, smoothstep(r * 1.75 + 140.0, r * 0.4, d + (nMacroA - 0.45) * 190.0) * collarH * 0.85);
      }
    }

    float skirt = 0.0;
    if (inSkirt) {
      skirt = dust * smoothstep(vp.skirtR, radius * 0.35, dBase + turb * (radius * 1.2 + 20.0)) * smoothstep(vp.skirtH, 2.0, p.y);
    }
    return clamp(max(body, skirt * 0.92), 0.0, 1.0) * fade;
  }

  void main() {
    vec3 ray = normalize(vWorld - cameraPosition);
    vec3 o = cameraPosition - base;
    float A = dot(ray.xz, ray.xz);
    float C = dot(o.xz, o.xz) - bound * bound;
    float t0;
    float t1;
    if (A > 1e-6) {
      float B = dot(o.xz, ray.xz);
      float disc = B * B - A * C;
      if (disc < 0.0) discard;
      float sqrtD = sqrt(disc);
      float invA = 1.0 / A;
      t0 = max((-B - sqrtD) * invA, 0.0);
      t1 = (-B + sqrtD) * invA;
    } else {
      // Looking straight up/down inside bounding cylinder (guards against 0/0 NaN!)
      if (C > 0.0) discard;
      t0 = 0.0;
      t1 = ${H}.0;
    }

    if (ray.y < -0.0001) t1 = min(t1, -o.y / ray.y);
    else if (ray.y > 0.0001) {
      t1 = min(t1, (${H}.0 - o.y) / ray.y);
      // Skip empty lower air while funnel is still descending from the wall cloud
      if (dust <= 0.001 && reach < 0.88) {
        float minFunnelY = max(0.0, (1.0 - reach - 0.10) * ${H}.0);
        t0 = max(t0, (minFunnelY - o.y) / ray.y);
      }
    }
    if (t1 <= t0) discard;

    // Hoist all per-fragment vortex invariants once before the raymarch loop
    VortexParams vp;
    vp.ropeFactor = clamp(1.0 - radius * (1.0 / 95.0), 0.0, 1.0);
    vp.swayAmp = min(radius, 65.0) * (0.55 + vp.ropeFactor * 0.9) * 2.2;
    vp.baseOmega = clamp(110.0 / (radius + 14.0), 0.55, 4.4) * (0.8 + efNorm * 0.55);
    vp.scale = max(radius, 42.0) * 2.8;
    vp.invScale = 1.0 / vp.scale;
    vp.invDetailScale = 1.0 / (vp.scale * 0.34);
    vp.invCurlScale = 1.0 / (vp.scale * 0.62);
    vp.skirtH = 72.0 + radius * 0.32 + efNorm * 35.0;
    vp.skirtR = radius * 2.75 + 34.0 + efNorm * 45.0;
    vp.skirtMaxR = vp.skirtR + radius * 1.55 + 28.0;
    vp.upMacro = time * (32.0 + efNorm * 26.0);
    vp.upDetail = time * (68.0 + efNorm * 40.0);
    vp.upCurl = time * 42.0;
    vp.reachLow = 1.0 - reach - 0.09;
    vp.reachHigh = 1.0 - reach + 0.05;

    // Distance-adaptive raymarch steps + 3-tier noise LOD + 2.5x empty-space stepping
    float distCam = length(o);
    int detailLod = distCam > 1150.0 ? 0 : (distCam > 850.0 ? 1 : 2);
    float distScale = mix(1.0, 0.50, smoothstep(380.0, 1450.0, distCam));
    int steps = int(clamp(stormSteps * distScale, 14.0, 56.0));
    float len = (t1 - t0) / float(steps);
    float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    float t = t0 + len * jitter;

    float through = 1.0;
    float first = -1.0;
    vec3 sum = vec3(0.0);
    vec3 L = sunDir;
    vec3 sunShadowOff = L * (22.0 + radius * 0.25);
    float fs = max(dot(ray, L), 0.0);
    float fs2 = fs * fs;
    float forwardScatter = fs2 * fs2;
    vec3 directMul = sunColor * (1.0 - night * 0.88) * 0.55;
    vec3 rimSunMul = sunColor * forwardScatter * (1.0 - night) * 0.14;
    vec3 ambTint = tint * 1.15;
    bool hasFlash = flash > 0.01;
    vec3 flashTint = vec3(0.62, 0.74, 1.0) * flash * 0.65;
    // Hoist loop-invariant upper-funnel lightning flicker outside the 56-step raymarch loop
    float innerFlash = pow(max(0.0, sin(time * 1.7) * sin(time * 4.3 + 1.0)), 24.0) * (0.25 + 0.75 * night) * efNorm;
    bool hasInnerFlash = innerFlash > 0.001;

    vec3 dustCol = vec3(0.16, 0.11, 0.068);
    vec3 funnelMidCol = vec3(0.068, 0.082, 0.098);
    vec3 collarDarkCol = vec3(0.036, 0.045, 0.056);
    int emptyRun = 0;
    float lastStride = len;

    for (int i = 0; i < 56; i++) {
      if (t >= t1) break;
      vec3 p = o + ray * t;
      vec2 res = densityLayers(p, vp, detailLod);
      float d = res.x;
      if (d > 0.01) {
        if (emptyRun > 0 && t - lastStride * 0.5 > t0) {
          // Back-step half the coarse stride to capture crisp funnel silhouette edge
          t -= lastStride * 0.5;
          p = o + ray * t;
          res = densityLayers(p, vp, detailLod);
          d = res.x;
        }
        emptyRun = 0;
        if (d > 0.01) {
          float dustW = res.y;
          float hNorm = clamp(p.y * INV_H, 0.0, 1.0);

          // Macro-only adaptive self-shadowing: skip skyOcc beyond 900m or deep core, skip both below 18%
          float sunLit;
          float ambLit;
          if (through > 0.55 && t < 900.0) {
            float lightOcc = densityShadow(p + sunShadowOff, vp);
            float skyOcc = densityShadow(p + vec3(0.0, 32.0, 0.0), vp);
            sunLit = exp(-lightOcc * 2.6);
            ambLit = 0.42 + 0.58 * (1.0 - skyOcc * 0.72);
          } else if (through > 0.18) {
            float lightOcc = densityShadow(p + sunShadowOff, vp);
            sunLit = exp(-lightOcc * 2.6);
            ambLit = 0.48 + 0.38 * hNorm;
          } else {
            sunLit = 0.22;
            ambLit = 0.50 + 0.22 * hNorm;
          }

          vec3 baseAlbedo = mix(mix(funnelMidCol, collarDarkCol, smoothstep(0.62, 0.96, hNorm)), dustCol, dustW);
          vec3 direct = directMul * (sunLit * (0.85 + forwardScatter * 0.45));
          vec3 c = baseAlbedo * (ambLit * ambTint + direct);

          // Rotating condensation bands spiralling up the funnel (guard atan(0,0) NaN on centerline!)
          vec2 rel = p.xz - bend * (hNorm * hNorm);
          float spiral = dot(rel, rel) > 1e-4 ? sin(atan(rel.y, rel.x) * 3.0 + p.y * 0.075 - time * 5.0) : 0.0;
          c *= mix(kindCol * (1.0 + striae * spiral), vec3(1.0), dustW);

          // Lightning flickering inside the upper funnel
          if (hasInnerFlash) {
            c += vec3(0.30, 0.40, 0.90) * innerFlash * smoothstep(0.4, 0.9, hNorm);
          }

          // Silver lining on the thin sunlit edges of the funnel
          c += rimSunMul * (1.0 - d) * (1.0 - dustW);

          // Rim atmospheric edge sheen + eerie lightning flash silhouette backlighting!
          if (hasFlash) {
            c += flashTint * (0.45 + 0.85 * (1.0 - d * 0.65));
          }

          float a = 1.0 - exp(-d * len * (0.115 + 0.045 * dustW) * density);
          sum += c * a * through;
          through *= 1.0 - a;
          if (first < 0.0 && through < 0.90) first = t;
          if (through < 0.045) break;
        }
        lastStride = len;
        t += len;
      } else {
        emptyRun++;
        lastStride = emptyRun > 1 ? len * 2.5 : len * 2.0;
        t += lastStride;
      }
    }

    if (first < 0.0) discard;
    float alpha = 1.0 - through;
    vec3 col = sum / max(alpha, 0.001);

    // Restrained distance haze keeps the ominous dark funnel legible through storm rain
    float fogFactor = 1.0 - exp(-pow(first * fogDensity * 0.56, 1.5));
    col = mix(col, fogColor, clamp(fogFactor, 0.0, 0.88));

    vec4 clip = projectionMatrix * viewMatrix * vec4(cameraPosition + ray * first, 1.0);
    gl_FragDepth = clamp(clip.z / max(clip.w, 1e-5) * 0.5 + 0.5, 0.0, 1.0);
    gl_FragColor = vec4(col, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function createVortex(scene: THREE.Scene, noise: THREE.Data3DTexture, env: Record<string, THREE.IUniform>) {
  const u: Record<string, THREE.IUniform> = {
    noise: { value: noise },
    sky: env.sky!,
    fogColor: env.fogColor!,
    fogDensity: env.fogDensity!,
    sunDir: env.sunDir!,
    sunColor: env.sunColor!,
    tint: env.tint!,
    time: env.time!,
    flash: env.flash!,
    flashPos: env.flashPos!,
    night: env.night!,
    base: { value: new THREE.Vector3() },
    bend: { value: new THREE.Vector2() },
    radius: { value: 20 },
    flare: { value: 1 },
    reach: { value: 0 },
    dust: { value: 0 },
    fade: { value: 0 },
    multi: { value: 0 },
    bound: { value: 100 },
    efNorm: { value: 0.4 },
    stormSteps: { value: 47 },
    striae: { value: 0.2 },
    density: { value: 1 },
    kindCol: { value: new THREE.Color(1, 1, 1) },
    dustSprite: { value: getSoftParticleTexture() },
  };

  const funnelGeo = new THREE.CylinderGeometry(1, 1, 1, 24).translate(0, 0.5, 0);
  funnelGeo.computeBoundingSphere();
  const funnel = new THREE.Mesh(
    funnelGeo,
    new THREE.ShaderMaterial({
      uniforms: u,
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      fragmentShader: funnelShader,
      vertexShader:
        'varying vec3 vWorld; void main() { vec4 w = modelMatrix * vec4(position, 1.0); vWorld = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; gl_Position.z = min(gl_Position.z, gl_Position.w * 0.9999); }',
    }),
  );

  // Layer A: GPU-instanced multi-type solid orbiting debris (straw, planks, branches, sheet metal, earth clods)
  const MAX_DEBRIS = 3200;
  const box = new THREE.BoxGeometry(1, 0.14, 0.34);
  const gDebris = new THREE.InstancedBufferGeometry();
  gDebris.index = box.index;
  gDebris.setAttribute('position', box.getAttribute('position'));
  gDebris.setAttribute('normal', box.getAttribute('normal'));
  const seeds = new Float32Array(MAX_DEBRIS * 4);
  for (let i = 0; i < seeds.length; i++) seeds[i] = Math.random();
  gDebris.setAttribute('seed', new THREE.InstancedBufferAttribute(seeds, 4));
  gDebris.instanceCount = 1800;
  gDebris.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 250);

  const debris = new THREE.Mesh(
    gDebris,
    new THREE.ShaderMaterial({
      uniforms: u,
      vertexShader: /* glsl */ `
        attribute vec4 seed;
        uniform float time, radius, dust, fade, efNorm;
        uniform vec3 base;
        varying float vKind, vDist, vLight;
        void main() {
          float speedScale = 0.045 + 0.11 * seed.y + efNorm * 0.05;
          float life = fract(seed.x + time * speedScale);
          // Spiral inflow at base -> rapid ascent -> radial ejection higher up
          float r = radius * (0.55 + seed.z * 2.1 + life * (0.85 + seed.z * 0.8)) + 6.0;
          float omega = (42.0 + efNorm * 35.0) / (r + 14.0);
          float a = seed.w * 6.28318 + time * omega + life * 4.5;
          float y = pow(life, 1.45) * (85.0 + radius * 1.15) * (0.35 + seed.y * 0.85) + seed.z * 3.5;

          // Distinct realistic debris proportions: straw (thin long), clods (chunky), planks/branches, sheet metal
          vec3 dims = seed.w < 0.42
            ? vec3(0.55, 0.08, 0.08) * (0.6 + seed.z * 0.9)       // straw & stalks
            : seed.w < 0.68
            ? vec3(0.32, 0.28, 0.30) * (0.5 + seed.z * 0.8)       // dirt clods / vegetation chunks
            : seed.w < 0.88
            ? vec3(1.6, 0.12, 0.24) * (0.6 + seed.z * 0.8)        // wooden planks & branches
            : vec3(1.9, 0.05, 1.1) * (0.65 + seed.z * 0.7);       // torn corrugated sheet metal

          float spin = time * (3.5 + seed.y * 8.5) + seed.x * 6.283;
          float cs = cos(spin), sn = sin(spin);
          float cs2 = cos(spin * 0.67), sn2 = sin(spin * 0.67);
          vec3 p = position * dims;
          p.xy = mat2(cs, sn, -sn, cs) * p.xy;
          p.yz = mat2(cs2, sn2, -sn2, cs2) * p.yz;

          vec3 n = normal;
          n.xy = mat2(cs, sn, -sn, cs) * n.xy;
          n.yz = mat2(cs2, sn2, -sn2, cs2) * n.yz;

          vec3 world = base + vec3(cos(a) * r, y, sin(a) * r) + p * fade;
          vKind = seed.w;
          vDist = length(world - cameraPosition);
          vLight = 0.55 + 0.45 * abs(n.y);
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 tint, fogColor;
        uniform float fogDensity, flash;
        varying float vKind, vDist, vLight;
        void main() {
          vec3 c = vKind < 0.42 ? vec3(0.42, 0.30, 0.10)      // golden straw
                 : vKind < 0.68 ? vec3(0.14, 0.10, 0.06)      // earth & leaves
                 : vKind < 0.88 ? vec3(0.22, 0.15, 0.09)      // weathered timber/branches
                 : vec3(0.32, 0.34, 0.36);                    // sheet metal glint
          c = c * tint * vLight + vec3(0.4, 0.5, 0.7) * flash * 0.35;
          float fogFactor = 1.0 - exp(-pow(vDist * fogDensity, 1.5));
          c = mix(c, fogColor, clamp(fogFactor, 0.0, 1.0));
          gl_FragColor = vec4(c, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    }),
  );

  // Layer B: Billowing GPU-instanced radial ground dust & condensation skirt puffs (visually anchors vortex to earth!)
  const MAX_PUFFS = 180;
  const quad = new THREE.PlaneGeometry(1, 1);
  const gPuff = new THREE.InstancedBufferGeometry();
  gPuff.index = quad.index;
  gPuff.setAttribute('position', quad.getAttribute('position'));
  gPuff.setAttribute('uv', quad.getAttribute('uv'));
  const puffSeeds = new Float32Array(MAX_PUFFS * 4);
  for (let i = 0; i < puffSeeds.length; i++) puffSeeds[i] = Math.random();
  gPuff.setAttribute('seed', new THREE.InstancedBufferAttribute(puffSeeds, 4));
  gPuff.instanceCount = 130;
  gPuff.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 250);

  const dustPuffs = new THREE.Mesh(
    gPuff,
    new THREE.ShaderMaterial({
      uniforms: u,
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        attribute vec4 seed;
        uniform float time, radius, dust, fade, efNorm;
        uniform vec3 base;
        varying vec2 vUv;
        varying float vAlpha, vDist, vHeight;
        void main() {
          float life = fract(seed.x + time * (0.14 + 0.12 * seed.y));
          // Slightly compensated opacity preserves dense ground skirt with ~44% less billboard overdraw
          float alpha = sin(life * 3.14159) * dust * fade * (0.39 + efNorm * 0.24);
          if (alpha < 0.015) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          // Radial expansion + violent ground swirl skirt
          float r = radius * (0.45 + seed.z * 1.9 + life * 1.35) + 10.0;
          float omega = (26.0 + efNorm * 22.0) / (r + 18.0);
          float a = seed.w * 6.28318 + time * omega;
          float y = 5.0 + life * (38.0 + radius * 0.35) * (0.5 + seed.y * 0.75);
          vec3 center = base + vec3(cos(a) * r, y, sin(a) * r);

          // Cap world puff size on massive Wedge tornadoes to prevent catastrophic full-screen alpha overdraw
          float baseSize = min(16.0 + radius * 0.42, 115.0);
          float size = baseSize * (0.65 + life * 1.05) * (0.7 + seed.z * 0.6);

          // View-space frustum cull (FOV/zoom-safe via projectionMatrix diagonal) avoids off-screen quad rasterization
          vec4 vCenter = viewMatrix * vec4(center, 1.0);
          float halfSz = size * 0.75;
          if (
            vCenter.z > halfSz ||
            abs(vCenter.x * projectionMatrix[0][0]) > -vCenter.z + halfSz * projectionMatrix[0][0] ||
            abs(vCenter.y * projectionMatrix[1][1]) > -vCenter.z + halfSz * projectionMatrix[1][1]
          ) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          // Camera-facing billboard with slow billowing rotation
          float rot = seed.w * 6.283 + time * (0.45 + seed.y * 0.6) * (seed.z > 0.5 ? 1.0 : -1.0);
          float cr = cos(rot), sr = sin(rot);
          vec2 local = mat2(cr, sr, -sr, cr) * position.xy * size;
          vCenter.xy += local;

          vUv = uv;
          vAlpha = alpha;
          vDist = length(vCenter.xyz);
          vHeight = clamp(y * (1.0 / 90.0), 0.0, 1.0);
          gl_Position = projectionMatrix * vCenter;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D dustSprite;
        uniform vec3 tint, fogColor;
        uniform float fogDensity, flash;
        varying vec2 vUv;
        varying float vAlpha, vDist, vHeight;
        void main() {
          vec4 s = texture2D(dustSprite, vUv);
          float a = s.a * vAlpha;
          if (a < 0.01) discard;
          vec3 c = mix(vec3(0.24, 0.175, 0.115), vec3(0.18, 0.19, 0.20), vHeight) * tint;
          c += vec3(0.55, 0.65, 0.9) * flash * 0.35;
          float fogFactor = 1.0 - exp(-pow(vDist * fogDensity * 0.9, 1.5));
          c = mix(c, fogColor, clamp(fogFactor, 0.0, 1.0));
          gl_FragColor = vec4(c, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    }),
  );

  // Enable frustum culling on all 3 vortex meshes (bounding spheres kept updated in update()) -> 0 off-screen GPU cost!
  funnel.frustumCulled = debris.frustumCulled = dustPuffs.frustumCulled = true;
  funnel.visible = debris.visible = dustPuffs.visible = false;
  funnel.renderOrder = 1;
  dustPuffs.renderOrder = 2;
  scene.add(funnel, debris, dustPuffs);
  return { u, funnel, debris, dustPuffs, gDebris, gPuff };
}

export interface VortexSample {
  active: boolean;
  cx: number;
  cz: number;
  radius: number;
  dist: number;
  windX: number;
  windZ: number;
  windSpeed: number;
  strength: number;
  ef: number;
}

export function createTornado(scene: THREE.Scene, env: Record<string, THREE.IUniform>, windSystem?: WindSystem) {
  const noise = noise3D();
  const vortices = [createVortex(scene, noise, env), createVortex(scene, noise, env)];
  const track = createTrail(TRACK);
  const shared = {
    track: { value: track.texture },
    originMod: { value: new THREE.Vector2() },
    twister: { value: new THREE.Vector4() },
  };
  const pos = new THREE.Vector2();
  const local = new THREE.Vector2();
  const lastStampX = [Number.NaN, Number.NaN];
  const lastStampZ = [Number.NaN, Number.NaN];
  const infoBuf = { x: 0, z: 0, radius: 0, ef: 0, strength: 0, twins: false, contact: false, kindName: '', peakWind: 0 };
  let kind = -1, ef = 0, radius = 0, flareMul = 1, bendMul = 1, age = 0, duration = 1, heading = 0, speed = 10, seek = 0, strength = 0;
  let remoteControlled = false;
  let baseSteps = 44;
  let baseDebrisCount = 1800;
  let basePuffCount = 130;
  let wasActive = false;
  let hasStampedTrack = false;

  function applyQuality(profile: QualityProfile): void {
    const rawSteps = profile.tornadoSteps;
    // Diminishing step curve above 40 (paired with 2.5x empty-space stepping & far LOD gives crisp silhouettes)
    const effSteps = rawSteps <= 40 ? rawSteps : Math.round(40 + (rawSteps - 40) * 0.45);
    baseSteps = effSteps;
    baseDebrisCount = Math.min(3200, profile.tornadoDebrisCount);
    basePuffCount = Math.min(180, Math.max(60, Math.round(profile.tornadoDebrisCount * 0.055)));
    for (let i = 0; i < vortices.length; i++) {
      const v = vortices[i]!;
      v.u.stormSteps!.value = effSteps;
      v.gDebris.instanceCount = baseDebrisCount;
      v.gPuff.instanceCount = basePuffCount;
    }
  }

  function spawn(x: number, z: number, look?: number, instant = false): string {
    // Always randomize tornado type, EF rating, morphology/shape, trajectory, duration & spawn distance
    kind = Math.floor(Math.random() * KINDS.length);
    const k = KINDS[kind]!;
    const minEf = kind === 2 ? 2 : 0;
    const maxEf = kind === 0 ? 4 : 6;
    ef = Math.floor(rand(minEf, maxEf));
    radius = rand(k.width[0]!, k.width[1]!) * 0.5;
    flareMul = rand(0.68, 1.42);
    bendMul = rand(0.55, 1.55);
    age = 0;
    duration = rand(110, 440);
    const dir = look ?? Math.random() * Math.PI * 2;
    heading = dir + (Math.random() < 0.5 ? 1 : -1) * rand(Math.PI * 0.25, Math.PI * 0.75);
    speed = rand(6.5, 16.5);
    seek = Math.random() < 0.35 ? rand(6, 16) : 0;
    strength = 0;
    lastStampX[0] = lastStampX[1] = Number.NaN;
    lastStampZ[0] = lastStampZ[1] = Number.NaN;
    // Clear any stale secondary/previous vortex immediately so switching from Twins leaves zero 1-frame ghost
    for (let i = 0; i < vortices.length; i++) {
      const v = vortices[i]!;
      v.funnel.visible = v.debris.visible = v.dustPuffs.visible = false;
      windSystem?.setVortex(i as 0 | 1, false, 0, 0, 20, 0, 0);
    }
    // Manual spawn (key G): skip the invisible build-up and appear closer
    if (instant) age = duration * 0.22;
    const d = (instant ? rand(320, 520) : rand(560, 1020)) + radius;
    pos.set(x + Math.sin(dir) * d, z + Math.cos(dir) * d);
    return `${k.name} EF${ef}`;
  }

  // Detailed closest-vortex + combined Rankine wind query for realistic orbital vehicle physics
  function sampleVortex(x: number, z: number, out: VortexSample): VortexSample {
    out.active = false;
    out.cx = 0;
    out.cz = 0;
    out.radius = 20;
    out.dist = Infinity;
    out.windX = 0;
    out.windZ = 0;
    out.windSpeed = 0;
    out.strength = 0;
    out.ef = ef;
    if (kind < 0 || !Number.isFinite(x) || !Number.isFinite(z)) return out;

    let bestScore = Infinity;
    for (let i = 0; i < vortices.length; i++) {
      const v = vortices[i]!;
      if (!v.funnel.visible) continue;
      const vx = v.u.base!.value.x;
      const vz = v.u.base!.value.z;
      const dx = x - vx;
      const dz = z - vz;
      const r = Math.max(Math.hypot(dx, dz), 0.1);
      const vr = Math.max(8, v.u.radius!.value);
      const core = vr + 5;
      const vStr = strength * (i ? 0.75 : 1.0);
      const speedAt = WIND[ef]! * vStr * (r < core ? r / core : core / r);
      out.windX += ((dz - dx * 0.45) / r) * speedAt;
      out.windZ += ((-dx - dz * 0.45) / r) * speedAt;

      const normDist = r / core;
      if (normDist < bestScore) {
        bestScore = normDist;
        out.active = true;
        out.cx = vx;
        out.cz = vz;
        out.radius = vr;
        out.dist = r;
        out.strength = vStr;
      }
    }
    out.windSpeed = Math.hypot(out.windX, out.windZ);
    return out;
  }

  // Rankine vortex with inflow in scene coordinates (used by HUD & quick queries)
  function wind(x: number, z: number, out = { x: 0, z: 0 }): { x: number; z: number } {
    out.x = out.z = 0;
    if (kind < 0 || !Number.isFinite(x) || !Number.isFinite(z)) return out;
    for (let i = 0; i < vortices.length; i++) {
      const v = vortices[i]!;
      if (!v.funnel.visible) continue;
      const dx = x - v.u.base!.value.x;
      const dz = z - v.u.base!.value.z;
      const r = Math.max(Math.hypot(dx, dz), 0.1);
      const core = Math.max(8, v.u.radius!.value) + 5;
      const speedAt = WIND[ef]! * strength * (i ? 0.75 : 1.0) * (r < core ? r / core : core / r);
      out.x += ((dz - dx * 0.45) / r) * speedAt;
      out.z += ((-dx - dz * 0.45) / r) * speedAt;
    }
    return out;
  }

  function update(dt: number, origin: { x: number; z: number }, truckX: number, truckZ: number): void {
    if (kind >= 0) {
      age += dt;
      if (!remoteControlled && age > duration) {
        kind = -1;
      } else if (remoteControlled && age > duration) {
        age = duration;
      }
    }

    // Fast idle path: ZERO draw calls, ZERO GPU work, near-zero CPU when no tornado is active!
    if (kind < 0) {
      strength = 0;
      if (wasActive) {
        wasActive = false;
        for (let i = 0; i < vortices.length; i++) {
          const v = vortices[i]!;
          v.funnel.visible = v.debris.visible = v.dustPuffs.visible = false;
          lastStampX[i] = lastStampZ[i] = Number.NaN;
          windSystem?.setVortex(i as 0 | 1, false, 0, 0, 20, 0, 0);
        }
        shared.twister.value.set(0, 0, 0, 0);
      }
      if (hasStampedTrack) {
        track.recentre(truckX, truckZ);
        shared.originMod.value.set(origin.x % (512 * TRACK), origin.z % (512 * TRACK));
        track.flush();
      }
      return;
    }

    wasActive = true;
    track.recentre(truckX, truckZ);
    shared.originMod.value.set(origin.x % (512 * TRACK), origin.z % (512 * TRACK));
    const t = age / duration;
    strength = ramp(t, 0.12, 0.35) * (1 - ramp(t, 0.82, 1));

    if (dt > 0) {
      if (!remoteControlled) {
        heading += (Math.random() - 0.5) * dt * 0.8;
        if ((seek -= dt) < -25) seek = Math.random() < 0.4 ? 12 : 0;
        if (seek > 0) {
          const to = Math.atan2(truckX - pos.x, truckZ - pos.y);
          heading += Math.atan2(Math.sin(to - heading), Math.cos(to - heading)) * dt * 0.4;
        }
      }
      const pace = speed * Math.max(0, 1 + 0.9 * Math.sin(age * 0.11) + 0.4 * Math.sin(age * 0.37));
      pos.x += Math.sin(heading) * pace * dt;
      pos.y += Math.cos(heading) * pace * dt;
    }

    const shrink = 1 - 0.85 * ramp(t, 0.75, 0.92);
    const dustVal = ramp(t, 0.16, 0.32) * (1 - ramp(t, 0.85, 0.97));
    const reachVal = ramp(t, 0.08, 0.22) * (1 - 0.6 * ramp(t, 0.93, 1));
    const fadeVal = ramp(t, 0.08, 0.12) * (1 - ramp(t, 0.95, 1));
    for (let i = 0; i < vortices.length; i++) {
      const v = vortices[i]!;
      const on = (i === 0 || kind === 4) && t > 0.08;
      v.funnel.visible = on;
      // Skip debris & dust puff draws completely when funnel has no ground dust contact yet
      const hasGroundDust = on && dustVal > 0.005 && fadeVal > 0.005;
      v.debris.visible = hasGroundDust;
      v.dustPuffs.visible = hasGroundDust;
      if (!on) {
        lastStampX[i] = lastStampZ[i] = Number.NaN;
        windSystem?.setVortex(i as 0 | 1, false, 0, 0, 20, 0, 0);
        continue;
      }
      const r = Math.max(5, radius * shrink * (i ? 0.6 : 1));
      const flare = KINDS[kind]!.flare * flareMul + 3 * ramp(t, 0.82, 0.92);
      const wx = pos.x + i * Math.cos(age * 0.08) * radius * 7;
      const wz = pos.y + i * Math.sin(age * 0.08) * radius * 7;
      const bend = (45 + 260 * ramp(t, 0.78, 0.98)) * bendMul;
      const bound = r * (1 + flare) * 1.65 + bend + 160;
      const sx = wx - origin.x;
      const sz = wz - origin.z;

      // Twin vortices raymarch two volumes: fewer steps each keeps the frame budget
      v.u.stormSteps!.value = baseSteps * (kind === 4 ? 0.72 : 1);
      // Each type has its own look: pale tight rope, classic cone, black wedge, banded multivortex, ashen twins
      const look = LOOKS[kind]!;
      (v.u.kindCol!.value as THREE.Color).setRGB(look.col[0], look.col[1], look.col[2]);
      v.u.striae!.value = look.striae;
      v.u.density!.value = look.density;
      v.u.base!.value.set(sx, -4, sz);
      v.u.radius!.value = r;
      v.u.flare!.value = flare;
      v.u.bound!.value = bound;
      v.u.efNorm!.value = ef / 5;
      v.u.reach!.value = reachVal;
      v.u.dust!.value = dustVal;
      v.u.fade!.value = fadeVal;
      v.u.multi!.value = kind === 3 ? 1 : 0;
      v.u.bend!.value.set(-Math.sin(heading) * bend, -Math.cos(heading) * bend);
      v.funnel.position.copy(v.u.base!.value);
      v.funnel.scale.set(bound, H, bound);

      // Update conservative bounding spheres so off-screen debris & dust puffs are frustum-culled for 0 GPU cost
      if (hasGroundDust) {
        const distTruck = Math.hypot(wx - truckX, wz - truckZ);
        const distLod = 1 - 0.65 * ramp(distTruck, 320, 980);
        const twinScale = i ? 0.6 : 1.0;
        const dustScale = dustVal * 1.12 > 1 ? 1 : dustVal * 1.12;
        v.gDebris.instanceCount = Math.max(60, Math.round(baseDebrisCount * dustScale * distLod * twinScale));
        // Trim puff count gently at distance and on giant Wedge funnels to avoid excessive alpha overdraw
        const wedgeScale = r > 120 ? Math.max(0.62, 1 - (r - 120) / 600) : 1.0;
        v.gPuff.instanceCount = Math.max(36, Math.round(basePuffCount * (0.55 + 0.45 * distLod) * twinScale * wedgeScale));

        const debrisR = r * 4.5 + 140;
        const debrisY = 60 + r * 0.65;
        v.gDebris.boundingSphere!.center.set(sx, debrisY, sz);
        v.gDebris.boundingSphere!.radius = debrisR;

        const puffR = r * 4.0 + 180;
        v.gPuff.boundingSphere!.center.set(sx, 45 + r * 0.25, sz);
        v.gPuff.boundingSphere!.radius = puffR;
      }

      windSystem?.setVortex(i as 0 | 1, true, sx, sz, r, WIND[ef]!, strength * (i ? 0.7 : 1));

      // Distance-throttled scour track stamping: only stamp when vortex moves >= 3.5m (4m texel size),
      // eliminating 22,801-iteration CPU stamp loops + 256 KB GPU uploads every single frame!
      if (strength > 0.45) {
        const dxS = wx - lastStampX[i]!;
        const dzS = wz - lastStampZ[i]!;
        if (Number.isNaN(dxS) || dxS * dxS + dzS * dzS >= 12.25) {
          lastStampX[i] = wx;
          lastStampZ[i] = wz;
          hasStampedTrack = true;
          track.stamp(wx, wz, Math.min(r * 0.9, 300));
        }
      }
    }

    track.flush();
    local.set(pos.x - origin.x, pos.y - origin.z);
    shared.twister.value.set(local.x, local.y, radius * shrink + 10, strength);
  }

  function setRemoteControlled(remote: boolean): void {
    remoteControlled = remote;
  }

  function getSyncState(): TornadoSyncState {
    return {
      kind,
      ef,
      x: pos.x,
      z: pos.y,
      radius,
      flareMul,
      bendMul,
      age,
      duration,
      heading,
      speed,
      seek,
    };
  }

  function applyRemoteState(s: TornadoSyncState): void {
    if (!Number.isFinite(s.kind) || s.kind < 0 || s.kind >= KINDS.length) {
      kind = -1;
      return;
    }

    const nextKind = Math.round(s.kind);
    const nextEf = Number.isFinite(s.ef) ? Math.max(0, Math.min(5, Math.round(s.ef))) : 0;
    const nextRadius = Number.isFinite(s.radius) ? Math.max(4, s.radius) : 20;
    const nextFlareMul = Number.isFinite(s.flareMul) ? s.flareMul : 1;
    const nextBendMul = Number.isFinite(s.bendMul) ? s.bendMul : 1;
    const nextDuration = Number.isFinite(s.duration) ? Math.max(1, s.duration) : 120;
    const nextAge = Number.isFinite(s.age) ? Math.max(0, Math.min(nextDuration, s.age)) : 0;
    const nextHeading = Number.isFinite(s.heading) ? s.heading : 0;
    const nextSpeed = Number.isFinite(s.speed) ? Math.max(0, s.speed) : 10;
    const nextSeek = Number.isFinite(s.seek) ? s.seek : 0;
    const nextX = Number.isFinite(s.x) ? s.x : pos.x;
    const nextZ = Number.isFinite(s.z) ? s.z : pos.y;

    const needsSnap =
      kind !== nextKind ||
      !Number.isFinite(pos.x) ||
      !Number.isFinite(pos.y) ||
      Math.hypot(nextX - pos.x, nextZ - pos.y) > 90;

    if (needsSnap) {
      lastStampX[0] = lastStampX[1] = Number.NaN;
      lastStampZ[0] = lastStampZ[1] = Number.NaN;
      for (let i = 0; i < vortices.length; i++) {
        const v = vortices[i]!;
        v.funnel.visible = v.debris.visible = v.dustPuffs.visible = false;
        windSystem?.setVortex(i as 0 | 1, false, 0, 0, 20, 0, 0);
      }
      pos.set(nextX, nextZ);
    } else {
      pos.x += (nextX - pos.x) * 0.35;
      pos.y += (nextZ - pos.y) * 0.35;
    }

    kind = nextKind;
    ef = nextEf;
    radius = nextRadius;
    flareMul = nextFlareMul;
    bendMul = nextBendMul;
    age = nextAge;
    duration = nextDuration;
    heading = nextHeading;
    speed = nextSpeed;
    seek = nextSeek;
  }

  return {
    spawn,
    update,
    wind,
    sampleVortex,
    applyQuality,
    setRemoteControlled,
    getSyncState,
    applyRemoteState,
    shared,
    local,
    advance: () => (age += duration * 0.12),
    get active() {
      return kind >= 0;
    },
    get label() {
      return kind < 0 ? 'Cielo' : `${KINDS[kind]!.name} EF${ef}`;
    },
    get info() {
      const v = vortices[0]!;
      if (kind < 0 || !v.funnel.visible) return null;
      const base = v.u.base!.value;
      infoBuf.x = base.x;
      infoBuf.z = base.z;
      infoBuf.radius = v.u.radius!.value;
      infoBuf.ef = ef;
      infoBuf.strength = Math.max(strength, 0.3);
      infoBuf.twins = kind === 4;
      infoBuf.contact = v.u.dust!.value > 0.3;
      infoBuf.kindName = KINDS[kind]!.name;
      infoBuf.peakWind = Math.round(WIND[ef]! * Math.max(0.45, strength));
      return infoBuf;
    },
    get position() {
      return pos;
    },
  };
}
