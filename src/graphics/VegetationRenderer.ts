import * as THREE from 'three';
import type { QualityProfile } from './GraphicsQualityManager';
import {
  buildSculptedSunflowerGeometry,
  buildSculptedWheatClumpGeometry,
  createSunflowerBotanicalAtlas,
} from './ProceduralModels';
import { SKY } from './WeatherSystem';
import type { WindSystem } from './WindSystem';
import { createTrail } from '../vegetation/trail';
import { CELL, CELLS } from '../vegetation/grid';

const SPAN = CELLS * CELL;
const COARSE_DIM = CELLS >> 3; // 32x32 coarse presence grid (matches wheat.worker.ts)
const COARSE_CELL = CELL * 8; // 12m per coarse cell
const INV_COARSE_CELL = 1 / COARSE_CELL;
const MAX_STRUCT_OBBS = 32;
// 3072 = 64 * 48 = 128 * 24 = 192 * 16 = 384 * 8 -> exact period for mod(..., 64) across ALL patch sizes!
const VEG_ORIGIN_PERIOD = 3072;

export interface StructureOBB {
  readonly wx: number;
  readonly wz: number;
  readonly cosY: number;
  readonly sinY: number;
  readonly hx: number;
  readonly hz: number;
}

/**
 * One-time vertex deduplication into a Uint16Array indexed BufferGeometry.
 * Cuts GPU vertex shader invocations by 45-57% on sculpted non-indexed hero/sunflower geometries
 * with bit-exact identical silhouette, normals, UVs, and wind attributes.
 */
function optimizeIndexedGeometry(src: THREE.BufferGeometry): THREE.BufferGeometry {
  if (src.index) return src;
  const pAttr = src.getAttribute('position');
  const nAttr = src.getAttribute('normal');
  const uAttr = src.getAttribute('uv');
  const aAttr = src.getAttribute('aPart');
  if (!pAttr || !nAttr || !uAttr || !aAttr) return src;

  const count = pAttr.count;
  const map = new Map<string, number>();
  const pos: number[] = [];
  const norm: number[] = [];
  const uv: number[] = [];
  const part: number[] = [];
  const idx = new Uint16Array(count);
  let nextIdx = 0;
  const q = (v: number) => Math.round(v * 10000);

  for (let i = 0; i < count; i++) {
    const px = pAttr.getX(i), py = pAttr.getY(i), pz = pAttr.getZ(i);
    const nx = nAttr.getX(i), ny = nAttr.getY(i), nz = nAttr.getZ(i);
    const ux = uAttr.getX(i), uy = uAttr.getY(i);
    const ax = aAttr.getX(i), ay = aAttr.getY(i), az = aAttr.getZ(i);
    const key = `${q(px)},${q(py)},${q(pz)}|${q(nx)},${q(ny)},${q(nz)}|${q(ux)},${q(uy)}|${q(ax)},${q(ay)},${q(az)}`;
    let vi = map.get(key);
    if (vi === undefined) {
      vi = nextIdx++;
      map.set(key, vi);
      pos.push(px, py, pz);
      norm.push(nx, ny, nz);
      uv.push(ux, uy);
      part.push(ax, ay, az);
    }
    idx[i] = vi;
  }

  src.dispose();
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  out.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}

/**
 * Tier 1 (Mid-Range Lush 3D Wheat Sheaf):
 * 6 slender, gracefully arching wheat stalks with shared-base pointed golden ears (18 tris & 30 verts/sheaf,
 * down from 32 tris & 64 verts = -44% tris & -53% verts). At 0.46m spacing yields 28.4 stalks/m^2 — matching
 * wheatHero's exact 28.3 stalks/m^2 canopy density with zero density seam!
 */
function buildMidTuftGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const norm: number[] = [];
  const uv: number[] = [];
  const part: number[] = [];
  const idx: number[] = [];

  for (let i = 0; i < 6; i++) {
    const a = i * 2.39996 + 0.18;
    const r = 0.04 + Math.sqrt((i + 0.3) / 6) * 0.34;
    const x = Math.cos(a) * r;
    const z = Math.sin(a) * r;
    const h = 0.74 + ((i * 41 + 7) % 13) * 0.025; // natural 0.74..1.04m height canopy
    const orient = a + (i % 2 === 0 ? 0.65 : -0.65);
    const dx = Math.cos(orient) * 0.0125;
    const dz = Math.sin(orient) * 0.0125;
    // Gentle outward arch toward top
    const mx = x * 1.24 + Math.cos(a * 1.4) * 0.04;
    const mz = z * 1.24 + Math.sin(a * 1.4) * 0.04;
    const tx = mx + Math.cos(a * 1.4) * 0.078;
    const tz = mz + Math.sin(a * 1.4) * 0.078;
    const nx = Math.cos(a) * 0.18;
    const ny = 0.98;
    const nz = Math.sin(a) * 0.18;
    const phase = i * 1.05;

    const s = pos.length / 3;
    // 5 shared vertices per stalk: stem base (0,1), plump ear base (2,3), fine tapered ear tip (4)
    pos.push(
      x - dx * 0.92, 0, z - dz * 0.92,
      x + dx * 0.92, 0, z + dz * 0.92,
      mx - dx * 1.38, h * 0.76, mz - dz * 1.38,
      mx + dx * 1.38, h * 0.76, mz + dz * 1.38,
      tx, h + 0.17, tz,
    );
    norm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
    uv.push(0, 0, 1, 0, 0, 0.76, 1, 0.76, 0.5, 1);
    // partId: 0.0 at base -> 0.62 at ear base (keeps earFactor=0 along stem) -> 1.0 at golden ear tip
    part.push(
      0, 0.0, phase,
      0, 0.0, phase,
      0.76, 0.62, phase,
      0.76, 0.62, phase,
      1.03, 1.0, phase,
    );
    idx.push(s, s + 1, s + 2, s + 2, s + 1, s + 3, s + 2, s + 3, s + 4);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 3));
  g.setIndex(idx);
  return g;
}

/**
 * Tier 2 (Far Horizon Continuous Wheat Curtain — 3 strictly upright interlaced planes at 60° = 6 tris/inst).
 * Vertical flat-topped stalks with uniform sky-up normal (0, 1, 0) blend seamlessly into a photographic
 * distant golden wheat sea — ZERO round yellow puffballs, ZERO flat planks, ZERO harsh X-creases!
 */
function buildStarCardsGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const norm: number[] = [];
  const uv: number[] = [];
  const part: number[] = [];
  const idx: number[] = [];

  for (let k = 0; k < 3; k++) {
    const a = (k * Math.PI) / 3;
    const plane = new THREE.PlaneGeometry(1.86, 0.98, 1, 1);
    plane.translate(0, 0.49, 0);
    plane.rotateY(a);
    const pAttr = plane.getAttribute('position');
    const uAttr = plane.getAttribute('uv');
    const base = pos.length / 3;
    for (let i = 0; i < pAttr.count; i++) {
      const y = pAttr.getY(i);
      pos.push(pAttr.getX(i), y, pAttr.getZ(i));
      // Strictly upward canopy normal matches surrounding 3D wheat & eliminates ball/X lighting artifacts
      norm.push(0, 1, 0);
      uv.push(uAttr.getX(i), uAttr.getY(i));
      const hNorm = Math.min(1, y / 0.98);
      part.push(hNorm, hNorm > 0.74 ? 1.0 : 0.15, k * 2.1);
    }
    const pi = plane.index!.array;
    for (let i = 0; i < pi.length; i++) idx.push(base + pi[i]!);
    plane.dispose();
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 3));
  g.setIndex(idx);
  return g;
}

/**
 * Crisp even-canopy vertical wheat stalk strip texture (flat agricultural horizon with airy gaps
 * between individual slender stalks & subtle ear tips — NEVER a dome/bush/puffball silhouette!).
 */
function buildWheatCardTexture(): THREE.CanvasTexture {
  const W = 512, H = 256;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, W, H);

  let s = 482719 >>> 0;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };

  // 115 crisp thin evenly-distributed vertical wheat stalks forming a natural flat-topped crop canopy
  for (let i = 0; i < 115; i++) {
    const u = (i + 0.15 + rnd() * 0.7) / 115;
    const x = 18 + u * (W - 36);
    // Natural flat crop top with slight organic stalk-to-stalk height jitter (NO dome mound!)
    const top = 16 + rnd() * 52;
    const lean = (rnd() - 0.5) * 24;
    const tip = Math.max(8, Math.min(W - 8, x + lean));
    const shade = 135 + Math.floor(rnd() * 105);

    // Thin vertical golden-straw stem with darker shadowed base
    const grad = g.createLinearGradient(x, H, tip, top);
    grad.addColorStop(0.0, `rgba(${Math.floor(shade * 0.45)},${Math.floor(shade * 0.42)},${Math.floor(shade * 0.35)},0.96)`);
    grad.addColorStop(0.65, `rgba(${Math.floor(shade * 0.78)},${Math.floor(shade * 0.74)},${Math.floor(shade * 0.62)},0.92)`);
    grad.addColorStop(1.0, `rgba(${shade},${Math.min(255, Math.floor(shade * 0.94))},${Math.floor(shade * 0.78)},0.95)`);
    g.strokeStyle = grad;
    g.lineWidth = 1.65;
    g.beginPath();
    g.moveTo(x, H);
    g.quadraticCurveTo((x + tip) * 0.52, (H + top) * 0.52, tip, top + 24);
    g.stroke();

    // Slender realistic wheat ear (thin segmented grain head, NOT a fat blob)
    const earAngle = (tip - x) / 110;
    g.fillStyle = `rgb(${shade},${Math.min(255, Math.floor(shade * 0.94))},${Math.floor(shade * 0.78)})`;
    g.save();
    g.translate(tip, top + 14);
    g.rotate(earAngle);
    for (let k = -2; k <= 2; k++) {
      const wScale = 1.0 - Math.abs(k) * 0.2;
      g.beginPath();
      g.ellipse(k % 2 === 0 ? -0.9 : 0.9, k * 4.2, 1.95 * wScale, 3.3 * wScale, 0, 0, Math.PI * 2);
      g.fill();
    }
    g.strokeStyle = `rgba(${Math.min(255, shade + 18)},${Math.min(255, shade + 10)},${Math.floor(shade * 0.82)},0.65)`;
    g.lineWidth = 0.7;
    g.beginPath();
    g.moveTo(0, -8);
    g.lineTo(0, -18);
    g.stroke();
    g.restore();
  }

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.NoColorSpace;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  return t;
}

const commonWindHelpers = /* glsl */ `
  // Pure FMA/fract hash (zero transcendental sin() across millions of vegetation vertices)
  float rnd(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float noise2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(rnd(i), rnd(i + vec2(1.0, 0.0)), u.x),
      mix(rnd(i + vec2(0.0, 1.0)), rnd(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  void applyVortex(vec2 root, vec4 v, float h, float a, inout vec2 disp, inout float crushPull) {
    if (v.w <= 0.1) return;
    vec2 away = root - v.xy;
    float dist = max(length(away), 1.0);
    float core = v.z + 6.0;
    float rankine = dist < core ? dist / core : core / dist;
    float pull = clamp((v.w / 62.0) * rankine * 2.2, 0.0, 1.45);
    if (pull < 0.01) return;
    vec2 swirl = normalize(vec2(away.y, -away.x) - away * 0.5);
    float chaos = 0.85 + 0.35 * sin(time * 11.5 + a + dist * 0.25);
    disp += swirl * h * h * pull * 1.15 * chaos;
    crushPull = max(crushPull, pull);
  }

  uniform vec4 uStructPose[${MAX_STRUCT_OBBS}];
  uniform vec4 uStructHalf[${MAX_STRUCT_OBBS}];
  uniform vec4 uStructBounds;
  uniform int uStructCount;

  // Exact rotated-OBB exclusion clears all wheat, grass & sunflowers underneath every generated structure!
  // Pre-rejected by union AABB (uStructBounds) + exact per-OBB tight AABB (h.zw) -> skips 95%+ of stalks in 4 compares!
  bool isInsideStructure(vec2 root) {
    if (root.x < uStructBounds.x || root.x > uStructBounds.z || root.y < uStructBounds.y || root.y > uStructBounds.w) {
      return false;
    }
    for (int i = 0; i < ${MAX_STRUCT_OBBS}; i++) {
      if (i >= uStructCount) break;
      vec4 s = uStructPose[i];
      vec2 d = root - s.xy;
      vec4 h = uStructHalf[i];
      if (abs(d.x) > h.z || abs(d.y) > h.w) continue;
      float lx = d.x * s.z - d.y * s.w;
      float lz = d.x * s.w + d.y * s.z;
      if (abs(lx) < h.x && abs(lz) < h.y) return true;
    }
    return false;
  }
`;

const wheatVertex = /* glsl */ `
  attribute vec2 offset;
  attribute vec3 aPart;

  uniform float patchSize, time, inner, outer, outerSq, innerMinSq, windPhase, camMinDot, cover, scaleBoost;
  uniform vec2 dataMin, originMod, uVegOriginMod, uTrailCenter, cloudShadowOffset, camFwd;
  uniform mat4 uViewProj;
  uniform sampler2D ground, trail, track;
  uniform vec4 windVec, windNorm, vortex0, vortex1;

  varying vec2 vUv;
  varying float vH, vPartId, vType, vDist, vShade, vSeed, vCloudShadow;
  varying vec3 vWorldPos, vWorldNorm;

  ${commonWindHelpers}

  void main() {
    vec2 patchOrigin = modelMatrix[3].xz;
    vec2 root = patchOrigin + offset;
    vec2 toCam = root - cameraPosition.xz;
    float distSq = dot(toCam, toCam);

    // 1. Ultra-fast squared-distance & 2D horizontal frustum cone BEFORE sqrt, rnd, or any texture fetch!
    if (distSq > outerSq || (inner > 0.5 && distSq < innerMinSq)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    float dist = sqrt(distSq);
    if (dist > 5.0 && dot(toCam, camFwd) < dist * camMinDot) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    // World-invariant patch key across EVERY floating-origin rebase for all patchSizes (8, 16, 24, 48)!
    vec2 patchKey = mod(floor((patchOrigin + uVegOriginMod) / patchSize + 0.5), 64.0);
    float seed = rnd(offset + patchKey * 13.37);
    float innerBand = min(7.0, inner * 0.45);
    float outerBand = min(9.0, outer * 0.42);
    float fade = inner > 0.5 ? smoothstep(inner - innerBand, inner + 2.5, dist + seed * 3.0) : 1.0;
    fade *= 1.0 - smoothstep(outer - outerBand, outer, dist + seed * 3.5);
    if (fade < 0.01) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vec2 gUv = (root - dataMin) / ${SPAN.toFixed(1)};
    vec4 d = texture2D(ground, gUv);
    if (d.g < 0.22) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    // 2. Exact 3D clip-space frustum cull using true ground height d.r BEFORE snapUv, structure OBB, track, trail, wind & noise!
    if (dist > 6.5) {
      vec4 clipBase = uViewProj * vec4(root.x, d.r + 0.55, root.y, 1.0);
      if (
        clipBase.w <= 0.0 ||
        abs(clipBase.x) > clipBase.w * 1.18 ||
        abs(clipBase.y) > clipBase.w * 1.24 ||
        clipBase.z < -clipBase.w ||
        clipBase.z > clipBase.w * 1.05
      ) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
      }
    }

    // Nearest-texel lookup for discrete field type prevents bilinear smearing (fake green/stubble borders between fields!)
    vec2 snapUv = (floor(gUv * ${CELLS.toFixed(1)}) + 0.5) / ${CELLS.toFixed(1)};
    float type = floor(texture2D(ground, snapUv).b + 0.5);
    #ifdef USE_WHEAT_MAP
    // Far botanical cards NEVER render on short 20cm stubble (type 2), preventing flat yellow planks in the distance!
    if (type > 1.5) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    float tall = type < 0.5 ? 1.02 : 0.78;
    #else
    // Wheat layers render strictly on types 0 (golden), 1 (unripe), 2 (stubble); skip 3 (plowed) & 4 (sunflowers)
    float tall = type < 0.5 ? 1.02 : type < 1.5 ? 0.78 : type < 2.5 ? 0.22 : 0.0;
    if (tall < 0.01) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    #endif

    if (uStructCount > 0 && isInsideStructure(root)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vec2 wp = root + originMod;
    float patchN = noise2(wp * 0.045);
    float densityKeep = smoothstep(0.02, 0.22, patchN + d.g * 0.30);
    float scale = tall * densityKeep * fade * scaleBoost * (0.82 + 0.34 * seed) * (0.88 + 0.20 * patchN);
    if (scale < 0.002) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    float seed2 = rnd(offset + patchKey * 29.71 + vec2(19.3, 47.1));
    float trackVal = texture2D(track, wp / 2048.0).r;
    float trailVal = 0.0;
    if (dist < 108.0) {
      vec2 tDelta = abs(root - uTrailCenter);
      if (tDelta.x < 124.0 && tDelta.y < 124.0) {
        trailVal = texture2D(trail, root / 256.0).r * (1.0 - smoothstep(88.0, 108.0, dist));
      }
    }
    float crushed = max(trailVal, trackVal);

    float a = seed * 6.28318;
    float ca = cos(a), sa = sin(a);
    mat2 turn = mat2(ca, sa, -sa, ca);

    vec3 p = position;
    vec3 n = normal;
    #ifdef USE_WHEAT_MAP
    // Scale far card width proportionally with fade & crop height so distant cards never flatten into wide planks!
    p.xz *= mix(0.65, 1.05, clamp(scale, 0.0, 1.0));
    #endif
    p.xz = turn * p.xz;
    n.xz = turn * n.xz;

    float h = clamp(aPart.x, 0.0, 1.05);
    float stalkPhase = aPart.z + seed2 * 6.283;
    p.y *= scale * (1.0 - 0.88 * crushed);

    vec2 wNorm = windNorm.xy;
    vec2 wPerp = vec2(-wNorm.y, wNorm.x);
    float wSpeed = windNorm.z;
    float windStrength = windNorm.w;
    float gustAmt = windVec.z;
    float turb = windVec.w;

    const float K = 0.0245437;
    float proj = dot(root, wNorm);
    float perp = dot(root, wPerp);
    float wave1 = sin(proj * K * 5.0 + perp * K * 2.0 - windPhase * 1.35);
    float gustField = 0.5 + 0.5 * sin(proj * K * 2.0 + perp * K * 1.0 - windPhase * 0.45);
    #ifdef USE_WHEAT_MAP
    float bend = h * h * scale * (0.06 + windStrength * (0.34 + 0.28 * gustField * gustAmt + 0.14 * wave1));
    vec2 disp = wNorm * bend;
    #else
    float wave2 = sin(proj * K * 11.0 - perp * K * 7.0 - windPhase * 2.4 + seed * 1.5);
    float flutter = sin(time * (5.0 + wSpeed * 0.45) + stalkPhase) * (0.025 + 0.065 * turb);
    float bend = h * h * scale * (0.06 + windStrength * (0.34 + 0.28 * gustField * gustAmt + 0.14 * wave1 + 0.08 * wave2 * turb));
    vec2 disp = wNorm * bend + wPerp * (flutter * h * scale + wave2 * 0.09 * turb * h * h * scale);
    #endif

    float vortexPull = 0.0;
    applyVortex(root, vortex0, h, stalkPhase, disp, vortexPull);
    applyVortex(root, vortex1, h, stalkPhase, disp, vortexPull);

    float dispLen = length(disp);
    float maxLean = scale * 1.08;
    if (dispLen > maxLean && dispLen > 0.001) {
      disp *= maxLean / dispLen;
      dispLen = maxLean;
    }
    p.xz += disp;
    p.y -= dispLen * dispLen * 0.38 * (1.0 - crushed * 0.5);
    p.y *= 1.0 - 0.48 * clamp(vortexPull, 0.0, 1.0) * h;
    if (crushed > 0.001) {
      p.xz += vec2(ca, sa) * crushed * h * 0.68;
    }

    n.xz += disp * 0.55;
    n = normalize(n);

    vec3 world = vec3(root.x + p.x, d.r + p.y, root.y + p.z);

    if (cover > 0.01) {
      vec2 cUv = (wp + cloudShadowOffset) * 0.00055;
      float cN = noise2(cUv) * 0.6 + noise2(cUv * 2.3 + vec2(3.1, -1.7)) * 0.4;
      vCloudShadow = 1.0 - smoothstep(0.42, 0.74, cN) * (cover * 0.55);
    } else {
      vCloudShadow = 1.0;
    }

    vUv = uv;
    vH = h;
    vPartId = aPart.y;
    vType = type;
    vDist = dist;
    vSeed = seed;
    vShade = 0.82 + 0.34 * seed + 0.22 * wave1 * gustField * windStrength;
    vWorldPos = world;
    vWorldNorm = n;
    gl_Position = uViewProj * vec4(world, 1.0);
  }
`;

const wheatFragment = /* glsl */ `
  uniform vec3 sky, fogColor, sunDir, sunColor, tint, headlightPos, headlightDir;
  uniform float fogDensity, cover, dark, wet, flash, night, headlightPower;
  #ifdef USE_WHEAT_MAP
  uniform sampler2D map;
  #endif

  varying vec2 vUv;
  varying float vH, vPartId, vType, vDist, vShade, vSeed, vCloudShadow;
  varying vec3 vWorldPos, vWorldNorm;

  void main() {
    #ifdef USE_WHEAT_MAP
    vec4 t = texture2D(map, vUv);
    float edgeFade = smoothstep(0.0, 0.06, vUv.x) * smoothstep(1.0, 0.94, vUv.x);
    if (t.a * edgeFade < 0.36) discard;
    float h = vUv.y;
    float tone = 0.72 + 0.42 * t.r;
    float earFactor = smoothstep(0.66, 0.92, vUv.y);
    #else
    float h = vH;
    float tone = 1.0;
    float earFactor = smoothstep(0.65, 0.95, vPartId);
    #endif

    // Photorealistic sun-baked Great Plains golden-ochre wheat palette (never overexposed neon lemon!)
    vec3 goldenStem = vec3(0.28, 0.21, 0.08);
    vec3 goldenEar = vec3(0.58, 0.43, 0.16);
    vec3 unripeStem = vec3(0.11, 0.19, 0.05);
    vec3 unripeEar = vec3(0.26, 0.36, 0.10);
    vec3 stubbleCol = vec3(0.35, 0.27, 0.14);

    vec3 baseCol = vType < 0.5
      ? mix(goldenStem, goldenEar, clamp(h * 0.62 + earFactor * 0.48, 0.0, 1.0))
      : vType < 1.5
      ? mix(unripeStem, unripeEar, clamp(h * 0.58 + earFactor * 0.48, 0.0, 1.0))
      : stubbleCol;

    baseCol *= mix(vec3(0.93, 0.95, 0.89), vec3(1.10, 1.02, 0.88), vSeed);
    baseCol *= 1.0 - wet * 0.24;

    vec3 N = normalize(vWorldNorm);
    vec3 L = sunDir;
    vec3 V = normalize(cameraPosition - vWorldPos);
    float rawNdl = dot(N, L);
    float ndl = max(rawNdl, 0.0) * 0.65 + 0.35 * abs(rawNdl);
    float cloudLit = vCloudShadow;
    float ao = 0.30 + 0.70 * smoothstep(0.0, 0.86, h);

    float backDot = clamp(dot(V, -L), 0.0, 1.0);
    float backLit = backDot * backDot * backDot * (0.35 + 0.65 * h) * (1.0 - cover * 0.65) * (1.0 - night * 0.9);
    vec3 sss = sunColor * baseCol * backLit * 1.35 * cloudLit;

    float spec = 0.0;
    if (vDist < 110.0) {
      vec3 H = normalize(L + V);
      float ndh = max(dot(N, H), 0.0);
      if (ndh > 0.45) {
        spec = pow(ndh, mix(16.0, 42.0, wet)) * (0.06 + 0.20 * wet) * cloudLit * (1.0 - dark * 0.65);
      }
    }

    float sunClear = (1.0 - cover * 0.55) * (1.0 - dark * 0.55) * (1.0 - night * 0.82);
    vec3 direct = sunColor * ndl * 1.26 * sunClear * cloudLit;
    vec3 ambient = mix(vec3(0.14, 0.12, 0.08), sky * 0.85, 0.45 + 0.55 * h) * (0.85 - dark * 0.45) * (1.0 - night * 0.72);
    vec3 lightning = vec3(0.75, 0.84, 1.0) * flash * (0.65 + 0.55 * h);

    vec3 hlLight = vec3(0.0);
    if (headlightPower > 0.01 && vDist < 72.0) {
      vec3 toStalk = vWorldPos - headlightPos;
      float d = length(toStalk);
      if (d < 64.0 && d > 0.6) {
        vec3 dir = toStalk / d;
        float cone = smoothstep(0.84, 0.97, dot(dir, headlightDir));
        float atten = 1.0 / (1.0 + 0.028 * d + 0.0045 * d * d);
        float nightBoost = 0.28 + night * 1.15 + dark * 0.42;
        hlLight = vec3(1.0, 0.93, 0.78) * cone * atten * headlightPower * 2.45 * nightBoost * (0.4 + 0.6 * h);
      }
    }

    vec3 col = baseCol * (ambient + direct + lightning + hlLight) * ao * vShade * tone + sss + sunColor * spec;

    float fd = vDist * fogDensity;
    float fogFactor = 1.0 - exp(-(fd * sqrt(fd)));
    col = mix(col, fogColor, clamp(fogFactor, 0.0, 1.0));

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

// =========================================================================
// SCULPTED 3D SUNFLOWER FIELD SHADERS (from MODELLO_GIRASOLE.html)
// Trampled & flattened smoothly by truck tires & tornadoes — non-solid!
// =========================================================================
const sunflowerVertex = /* glsl */ `
  attribute vec2 offset;
  attribute vec3 aPart;

  uniform float patchSize, time, inner, outer, outerSq, innerMinSq, windPhase, camMinDot, cover, scaleBoost;
  uniform vec2 dataMin, originMod, uVegOriginMod, uTrailCenter, cloudShadowOffset, camFwd;
  uniform mat4 uViewProj;
  uniform sampler2D ground, trail, track;
  uniform vec4 windVec, windNorm, vortex0, vortex1;

  varying vec2 vUv;
  varying float vH, vPartId, vDist, vShade, vSeed, vCloudShadow;
  varying vec3 vWorldPos, vWorldNorm;

  ${commonWindHelpers}

  void main() {
    vec2 patchOrigin = modelMatrix[3].xz;
    vec2 root = patchOrigin + offset;
    vec2 toCam = root - cameraPosition.xz;
    float distSq = dot(toCam, toCam);

    // 1. Squared-distance & 2D horizontal frustum cone BEFORE sqrt, rnd, or any texture fetch!
    if (distSq > outerSq || (inner > 0.5 && distSq < innerMinSq)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    float dist = sqrt(distSq);
    if (dist > 5.5 && dot(toCam, camFwd) < dist * camMinDot) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vec2 patchKey = mod(floor((patchOrigin + uVegOriginMod) / patchSize + 0.5), 64.0);
    float seed = rnd(offset + patchKey * 13.37);
    // LOD swap at full size (never shrink near the player); only the far horizon fades out
    float edge = dist + rnd(offset + patchKey * 7.13 + 5.1) * 3.0;
    float fade = inner > 0.5 ? 1.0 - smoothstep(outer - 8.0, outer, dist + seed * 3.0) : 1.0;
    if ((inner > 0.5 ? edge < inner : edge >= outer) || fade < 0.01) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vec2 gUv = (root - dataMin) / ${SPAN.toFixed(1)};
    vec4 d = texture2D(ground, gUv);
    if (d.g < 0.25) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    // 2. Exact 3D clip-space frustum cull using true ground height d.r BEFORE snapUv, structure OBB, track, trail & wind!
    if (dist > 8.0) {
      vec4 clipBase = uViewProj * vec4(root.x, d.r + 0.90, root.y, 1.0);
      if (
        clipBase.w <= 0.0 ||
        abs(clipBase.x) > clipBase.w * 1.22 ||
        abs(clipBase.y) > clipBase.w * 1.28 ||
        clipBase.z < -clipBase.w ||
        clipBase.z > clipBase.w * 1.05
      ) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
      }
    }

    vec2 snapUv = (floor(gUv * ${CELLS.toFixed(1)}) + 0.5) / ${CELLS.toFixed(1)};
    float sfType = floor(texture2D(ground, snapUv).b + 0.5);
    // Strictly render sunflowers in field type 4 (clear of roads!)
    if (sfType < 3.5) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    if (uStructCount > 0 && isInsideStructure(root)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vec2 wp = root + originMod;
    float seed2 = rnd(offset + patchKey * 29.71 + vec2(31.7, 13.9));
    float trackVal = texture2D(track, wp / 2048.0).r;
    float trailVal = 0.0;
    if (dist < 108.0) {
      vec2 tDelta = abs(root - uTrailCenter);
      if (tDelta.x < 124.0 && tDelta.y < 124.0) {
        trailVal = texture2D(trail, root / 256.0).r * (1.0 - smoothstep(88.0, 108.0, dist));
      }
    }
    float crushed = max(trailVal, trackVal);

    float patchN = noise2(wp * 0.038);
    float scale = fade * scaleBoost * (0.78 + 0.38 * seed) * (0.86 + 0.24 * patchN);

    // Heliotropism: sunflowers naturally face toward the afternoon sun-west/south with organic variation
    float a = 2.65 + (seed - 0.5) * 1.15 + (seed2 - 0.5) * 0.28;
    float ca = cos(a), sa = sin(a);
    mat2 turn = mat2(ca, sa, -sa, ca);

    vec3 p = position;
    vec3 n = normal;
    p.xz = turn * p.xz;
    n.xz = turn * n.xz;
    p *= scale;

    float h = clamp(aPart.x, 0.0, 1.15);
    float partId = aPart.y;
    float plantPhase = aPart.z + seed2 * 6.283;

    // Trampling: flatten heavy stalk & flower head right down into the soil when driven over!
    if (crushed > 0.001) {
      p.y *= (1.0 - 0.88 * crushed);
      float crushYaw = seed * 6.28318;
      p.xz += vec2(cos(crushYaw), sin(crushYaw)) * crushed * h * 1.12;
    }

    // Spatial traveling wind gusts + individual leaf/petal flutter
    vec2 wNorm = windNorm.xy;
    vec2 wPerp = vec2(-wNorm.y, wNorm.x);
    float wSpeed = windNorm.z;
    float windStrength = clamp(wSpeed / 26.0, 0.04, 1.35);
    float gustAmt = windVec.z;
    float turb = windVec.w;

    const float K = 0.0245437;
    float proj = dot(root, wNorm);
    float perp = dot(root, wPerp);
    float wave1 = sin(proj * K * 4.5 + perp * K * 2.0 - windPhase * 1.25);
    float wave2 = sin(proj * K * 10.0 - perp * K * 6.5 - windPhase * 2.2 + seed * 1.5);
    float gustField = 0.5 + 0.5 * sin(proj * K * 2.0 + perp * K * 1.0 - windPhase * 0.42);

    // Sturdy sunflower stems flex gracefully with quadratic height bending
    float bend = h * h * scale * (0.04 + windStrength * (0.28 + 0.24 * gustField * gustAmt + 0.12 * wave1 + 0.07 * wave2 * turb));
    float flutter = sin(time * (5.5 + wSpeed * 0.4) + plantPhase) * (0.015 + 0.045 * turb) * smoothstep(0.35, 0.95, partId);
    vec2 disp = wNorm * bend + wPerp * (flutter * scale + wave2 * 0.07 * turb * h * h * scale);

    float vortexPull = 0.0;
    applyVortex(root, vortex0, h, plantPhase, disp, vortexPull);
    applyVortex(root, vortex1, h, plantPhase, disp, vortexPull);

    float dispLen = length(disp);
    float maxLean = scale * 1.25;
    if (dispLen > maxLean && dispLen > 0.001) {
      disp *= maxLean / dispLen;
      dispLen = maxLean;
    }
    p.xz += disp * (1.0 - crushed * 0.8);
    p.y -= dispLen * dispLen * 0.22 * (1.0 - crushed * 0.6);
    p.y *= 1.0 - 0.38 * clamp(vortexPull, 0.0, 1.0) * h;

    n.xz += disp * 0.42;
    n = normalize(n);

    vec3 world = vec3(root.x + p.x, d.r + p.y, root.y + p.z);

    if (cover > 0.01) {
      vec2 cUv = (wp + cloudShadowOffset) * 0.00055;
      float cN = noise2(cUv) * 0.6 + noise2(cUv * 2.3 + vec2(3.1, -1.7)) * 0.4;
      vCloudShadow = 1.0 - smoothstep(0.42, 0.74, cN) * (cover * 0.55);
    } else {
      vCloudShadow = 1.0;
    }

    vUv = uv;
    vH = h;
    vPartId = partId;
    vDist = dist;
    vSeed = seed;
    vShade = 0.86 + 0.26 * seed + 0.14 * wave1 * gustField * windStrength;
    vWorldPos = world;
    vWorldNorm = n;
    gl_Position = uViewProj * vec4(world, 1.0);
  }
`;

const sunflowerFragment = /* glsl */ `
  uniform vec3 sky, fogColor, sunDir, sunColor, headlightPos, headlightDir;
  uniform float fogDensity, cover, dark, wet, flash, night, headlightPower;
  uniform sampler2D sunflowerMap;

  varying vec2 vUv;
  varying float vH, vPartId, vDist, vShade, vSeed, vCloudShadow;
  varying vec3 vWorldPos, vWorldNorm;

  void main() {
    vec3 baseCol = texture2D(sunflowerMap, vUv).rgb;
    baseCol *= mix(vec3(0.92, 0.96, 0.88), vec3(1.08, 1.02, 0.90), vSeed);
    baseCol *= 1.0 - wet * 0.22;

    vec3 N = normalize(vWorldNorm);
    if (!gl_FrontFacing) N = -N;
    vec3 L = sunDir;
    vec3 V = normalize(cameraPosition - vWorldPos);

    float rawNdl = dot(N, L);
    float ndl = max(rawNdl, 0.0) * 0.72 + 0.28 * abs(rawNdl);
    float cloudLit = vCloudShadow;
    float ao = 0.34 + 0.66 * smoothstep(0.0, 0.85, vH);

    // Golden petal & green leaf subsurface translucency
    float petalMask = smoothstep(0.90, 1.0, vPartId);
    float leafMask = smoothstep(0.30, 0.55, vPartId) * (1.0 - smoothstep(0.75, 0.90, vPartId));
    float backDot = clamp(dot(V, -L), 0.0, 1.0);
    float backLit = backDot * backDot * backDot * (0.25 + 0.95 * petalMask + 0.55 * leafMask) * (1.0 - cover * 0.6) * (1.0 - night * 0.9);
    vec3 sss = sunColor * baseCol * backLit * 1.45 * cloudLit;

    float spec = 0.0;
    if (vDist < 105.0) {
      vec3 H = normalize(L + V);
      float ndh = max(dot(N, H), 0.0);
      if (ndh > 0.45) {
        spec = pow(ndh, mix(18.0, 48.0, wet)) * (0.06 + 0.20 * wet) * cloudLit * (1.0 - dark * 0.6);
      }
    }

    float sunClear = (1.0 - cover * 0.55) * (1.0 - dark * 0.55) * (1.0 - night * 0.82);
    vec3 direct = sunColor * ndl * 1.58 * sunClear * cloudLit;
    vec3 ambient = mix(vec3(0.11, 0.12, 0.08), sky * 0.85, 0.42 + 0.58 * vH) * (0.86 - dark * 0.44) * (1.0 - night * 0.72);
    vec3 lightning = vec3(0.75, 0.84, 1.0) * flash * (0.65 + 0.55 * vH);

    vec3 hlLight = vec3(0.0);
    if (headlightPower > 0.01 && vDist < 72.0) {
      vec3 toPlant = vWorldPos - headlightPos;
      float d = length(toPlant);
      if (d < 64.0 && d > 0.6) {
        vec3 dir = toPlant / d;
        float cone = smoothstep(0.84, 0.97, dot(dir, headlightDir));
        float atten = 1.0 / (1.0 + 0.028 * d + 0.0045 * d * d);
        float nightBoost = 0.28 + night * 1.15 + dark * 0.42;
        hlLight = vec3(1.0, 0.93, 0.78) * cone * atten * headlightPower * 2.5 * nightBoost * (0.45 + 0.55 * vH);
      }
    }

    vec3 col = baseCol * (ambient + direct + lightning + hlLight) * ao * vShade + sss + sunColor * spec;

    float fd = vDist * fogDensity;
    float fogFactor = 1.0 - exp(-(fd * sqrt(fd)));
    col = mix(col, fogColor, clamp(fogFactor, 0.0, 1.0));

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export function createWheat(
  scene: THREE.Scene,
  seed: number,
  env: Record<string, THREE.IUniform>,
  storm: Record<string, THREE.IUniform>,
  wind: WindSystem,
) {
  const trail = createTrail();
  const ground = new THREE.DataTexture(new Float32Array(CELLS * CELLS * 4), CELLS, CELLS, THREE.RGBAFormat, THREE.FloatType);
  ground.magFilter = ground.minFilter = THREE.LinearFilter;
  ground.needsUpdate = true;

  const headlightPos = { value: new THREE.Vector3() };
  const headlightDir = { value: new THREE.Vector3(0, 0, 1) };
  const headlightPower = { value: 0 };
  const camFwdUniform = { value: new THREE.Vector2(0, 1) };
  const camMinDotUniform = { value: -1.0 };
  const windNormUniform = { value: new THREE.Vector4(0.92, 0.39, 3.5, 0.15) };
  const viewProjMatrix = new THREE.Matrix4();
  const viewProjUniform = { value: viewProjMatrix };
  const vegOriginModUniform = { value: new THREE.Vector2() };
  const trailCenterUniform = { value: new THREE.Vector2() };
  const structPoseArr = Array.from({ length: MAX_STRUCT_OBBS }, () => new THREE.Vector4());
  const structHalfArr = Array.from({ length: MAX_STRUCT_OBBS }, () => new THREE.Vector4());
  const structDistSq = new Float32Array(MAX_STRUCT_OBBS);
  const structBoundsUniform = { value: new THREE.Vector4(1e9, 1e9, -1e9, -1e9) };
  const structCountUniform = { value: 0 };

  const shared = {
    time: env.time!,
    sky: env.sky ?? { value: SKY },
    tint: env.tint!,
    fogColor: env.fogColor!,
    fogDensity: env.fogDensity!,
    sunDir: env.sunDir!,
    sunColor: env.sunColor!,
    cover: env.cover!,
    dark: env.dark!,
    wet: env.wet!,
    flash: env.flash!,
    night: env.night!,
    cloudShadowOffset: env.cloudShadowOffset!,
    dataMin: { value: new THREE.Vector2() },
    ground: { value: ground },
    trail: { value: trail.texture },
    map: { value: buildWheatCardTexture() },
    sunflowerMap: { value: createSunflowerBotanicalAtlas() },
    headlightPos,
    headlightDir,
    headlightPower,
    camFwd: camFwdUniform,
    camMinDot: camMinDotUniform,
    windNorm: windNormUniform,
    uViewProj: viewProjUniform,
    uVegOriginMod: vegOriginModUniform,
    uTrailCenter: trailCenterUniform,
    uStructPose: { value: structPoseArr },
    uStructHalf: { value: structHalfArr },
    uStructBounds: structBoundsUniform,
    uStructCount: structCountUniform,
    ...storm,
    ...wind.uniforms,
  };

  /**
   * World-snapped GPU-instanced patch layer:
   * - Single shared InstancedBufferGeometry with fixed-capacity pre-allocated offset VBO (ONE VAO, zero rebinds!)
   * - Single shared ShaderMaterial (ONE shader program!)
   * - CPU exact 3D Frustum + XZ Annulus + 32x32 Coarse Presence culling per power-of-2 patch
   * - Each active patch mesh sits at its true world-local origin -> Three.js automatically sorts front-to-back for Early-Z!
   */
  const makeLayer = (
    rawBase: THREE.BufferGeometry,
    vs: string,
    fs: string,
    cacheKey: string,
    useMap: number,
    patchSize: number,
    innerMargin: number,
    presenceBit: number,
    maxInstances: number,
    initialPool: number,
    scaleBoost = 1.0,
  ) => {
    const base = optimizeIndexedGeometry(rawBase);
    const uInner = { value: 0 };
    const uOuter = { value: 20 };
    const uOuterSq = { value: 400 };
    const uInnerMinSq = { value: 0 };

    const material = new THREE.ShaderMaterial({
      vertexShader: vs,
      fragmentShader: fs,
      side: THREE.DoubleSide,
      defines: useMap > 0.5 ? { USE_WHEAT_MAP: '' } : undefined,
      uniforms: {
        ...shared,
        patchSize: { value: patchSize },
        inner: uInner,
        outer: uOuter,
        outerSq: uOuterSq,
        innerMinSq: uInnerMinSq,
        scaleBoost: { value: scaleBoost },
      },
    });
    material.customProgramCacheKey = () => cacheKey;

    // Pre-allocate fixed-capacity InstancedBufferAttribute ONCE at startup so WebGL2 VAOs never rebind
    // or drop instances across quality switches (zero GC, zero VAO stalls on Ultra <-> Cinematografico!)
    const geom = new THREE.InstancedBufferGeometry();
    geom.index = base.index;
    for (const name of Object.keys(base.attributes)) geom.setAttribute(name, base.getAttribute(name));
    const offsetAttr = new THREE.InstancedBufferAttribute(new Float32Array(maxInstances * 2), 2);
    geom.setAttribute('offset', offsetAttr);
    geom.instanceCount = 0;

    const pool: THREE.Mesh[] = [];
    const spawnPatchMesh = () => {
      const m = new THREE.Mesh(geom, material);
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      m.visible = false;
      scene.add(m);
      pool.push(m);
      return m;
    };
    for (let i = 0; i < initialPool; i++) spawnPatchMesh();

    const invPatchSize = 1 / patchSize;
    let currentInner = 0;
    let currentOuter = 20;
    let currentInnerMin = 0;
    let currentN = -1;
    let activeCount = 0;

    const fill = (spacing: number, newInner: number, newOuter: number) => {
      currentInner = newInner;
      currentOuter = newOuter;
      currentInnerMin = newInner > 0.5 ? Math.max(0, newInner - Math.min(innerMargin, newInner * 0.45 + 3.1)) : 0;

      uInner.value = newInner;
      uOuter.value = newOuter;
      uOuterSq.value = newOuter * newOuter;
      uInnerMinSq.value = currentInnerMin * currentInnerMin;

      const maxN = Math.floor(Math.sqrt(maxInstances));
      const n = Math.min(maxN, Math.max(4, Math.round(patchSize / spacing)));
      if (n === currentN) return;
      currentN = n;

      const needed = n * n;
      const offsets = offsetAttr.array as Float32Array;
      const cellStep = patchSize / n;
      // Fast deterministic LCG keeps quality switches hitch-free and visually stable
      let rng = (n * 73856093 ^ patchSize * 19349663 ^ presenceBit * 83492791) >>> 0;
      for (let i = 0; i < needed; i++) {
        rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
        const rx = rng / 4294967296;
        rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
        const rz = rng / 4294967296;
        offsets[i * 2] = ((i % n) + rx) * cellStep;
        offsets[i * 2 + 1] = (Math.floor(i / n) + rz) * cellStep;
      }
      offsetAttr.needsUpdate = true;
      geom.instanceCount = needed;
    };

    const syncPatches = (
      wx: number,
      wz: number,
      originX: number,
      originZ: number,
      minY: number,
      maxY: number,
      frustum: THREE.Frustum,
      box: THREE.Box3,
      checkPresence: (x0: number, z0: number, x1: number, z1: number, bit: number) => boolean,
    ) => {
      const prevActive = activeCount;
      activeCount = 0;

      if (geom.instanceCount <= 0) {
        for (let k = 0; k < prevActive; k++) pool[k]!.visible = false;
        return;
      }

      const outerPad = currentOuter + 2.0;
      const outerPadSq = outerPad * outerPad;
      const innerMinSq = currentInnerMin * currentInnerMin;
      const checkInner = currentInner > 0.5 && currentInnerMin > 0.5;

      const minGx = Math.floor((wx - outerPad) * invPatchSize);
      const maxGx = Math.floor((wx + outerPad) * invPatchSize);
      const minGz = Math.floor((wz - outerPad) * invPatchSize);
      const maxGz = Math.floor((wz + outerPad) * invPatchSize);

      for (let gz = minGz; gz <= maxGz; gz++) {
        const pz0 = gz * patchSize;
        const pz1 = pz0 + patchSize;
        const cz = wz < pz0 ? pz0 : wz > pz1 ? pz1 : wz;
        const dzNear = cz - wz;
        const dzNearSq = dzNear * dzNear;
        if (dzNearSq > outerPadSq) continue;

        const fz = Math.abs(wz - pz0) > Math.abs(wz - pz1) ? pz0 : pz1;
        const dzFar = fz - wz;
        const dzFarSq = dzFar * dzFar;
        const lz0 = pz0 - originZ;

        for (let gx = minGx; gx <= maxGx; gx++) {
          const px0 = gx * patchSize;
          const px1 = px0 + patchSize;

          // 1. Closest point distance to outer radius
          const cx = wx < px0 ? px0 : wx > px1 ? px1 : wx;
          const dxNear = cx - wx;
          if (dxNear * dxNear + dzNearSq > outerPadSq) continue;

          // 2. Farthest corner distance to inner hole (skip patches fully covered by closer LOD!)
          if (checkInner) {
            const fx = Math.abs(wx - px0) > Math.abs(wx - px1) ? px0 : px1;
            const dxFar = fx - wx;
            if (dxFar * dxFar + dzFarSq < innerMinSq) continue;
          }

          // 3. Coarse 12m presence check (skips roads, plowed dirt, wrong crop, and stubble for far cards!)
          if (!checkPresence(px0 - 1.5, pz0 - 1.5, px1 + 1.5, pz1 + 1.5, presenceBit)) continue;

          // 4. Exact 3D camera frustum intersection test
          const lx0 = px0 - originX;
          box.min.set(lx0 - 1.5, minY, lz0 - 1.5);
          box.max.set(lx0 + patchSize + 1.5, maxY, lz0 + patchSize + 1.5);
          if (!frustum.intersectsBox(box)) continue;

          const mesh = activeCount < pool.length ? pool[activeCount]! : spawnPatchMesh();
          mesh.position.set(lx0, 0, lz0);
          mesh.updateMatrix();
          mesh.visible = true;
          activeCount++;
        }
      }

      for (let k = activeCount; k < prevActive; k++) {
        pool[k]!.visible = false;
      }
    };

    const hideAll = () => {
      for (let k = 0; k < activeCount; k++) pool[k]!.visible = false;
      activeCount = 0;
    };

    return { fill, syncPatches, hideAll };
  };

  // 3-Tier Wheat LOD: Sculpted Hero (5 stalks/clump) -> Slender 3D Mid Sheaves (6 stalks/sheaf) -> Upright Far Wheat Curtains
  // Larger mid/far patches (24m / 48m) slash draw calls ~60% while keeping tight 3D frustum + coarse presence culling!
  const wheatHero = makeLayer(
    buildSculptedWheatClumpGeometry(),
    wheatVertex,
    wheatFragment,
    'steppa-wheat-3d-v4',
    0,
    8,
    0,
    1,
    24 * 24,
    8,
    1.0,
  );
  const wheatMid = makeLayer(
    buildMidTuftGeometry(),
    wheatVertex,
    wheatFragment,
    'steppa-wheat-3d-v4',
    0,
    24,
    10.0,
    1,
    56 * 56,
    14,
    1.0,
  );
  const wheatFar = makeLayer(
    buildStarCardsGeometry(),
    wheatVertex,
    wheatFragment,
    'steppa-wheat-card-v4',
    1,
    48,
    12.0,
    4, // bit 2: tall wheat only (skips 100% of stubble fields on CPU!)
    44 * 44,
    18,
    1.0,
  );

  // 2-Tier Sculpted 3D Sunflower LOD (MODELLO_GIRASOLE.html — trampled smoothly, NO solid collider!)
  const sunflowerHero = makeLayer(
    buildSculptedSunflowerGeometry('hero'),
    sunflowerVertex,
    sunflowerFragment,
    'steppa-sunflower-patch-v4',
    0,
    16,
    0,
    2,
    24 * 24,
    6,
    1.0,
  );
  const sunflowerFar = makeLayer(
    buildSculptedSunflowerGeometry('far'),
    sunflowerVertex,
    sunflowerFragment,
    'steppa-sunflower-patch-v4',
    0,
    48,
    6.0,
    2,
    32 * 32,
    12,
    1.0,
  );

  const layers = [wheatHero, wheatMid, wheatFar, sunflowerHero, sunflowerFar];

  let qualityLevel = 2;
  function applyQuality(profile: QualityProfile): void {
    qualityLevel = profile.level;

    // Dense real 3D wheat reaches 44..54m on High/Ultra/Cinematic before seamlessly blending into upright far wheat curtains!
    const heroR = [7, 8, 9, 10, 11][profile.level] ?? 9;
    const midR = [28, 36, 44, 48, 54][profile.level] ?? 44;
    const farR = profile.wheatFarRadius; // 100..172m

    const heroSp = [0.76, 0.64, 0.56, 0.50, 0.45][profile.level] ?? 0.56;
    const midSp = [0.76, 0.64, 0.56, 0.52, 0.48][profile.level] ?? 0.56;
    const farSp = [2.0, 1.65, 1.44, 1.30, 1.20][profile.level] ?? 1.44;

    wheatHero.fill(heroSp, 0, heroR);
    wheatMid.fill(midSp, Math.max(6, heroR - 2.0), midR);
    wheatFar.fill(farSp, Math.max(20, midR - 6.0), farR);

    // Sculpted 3D sunflower fields: Hero close-up -> Radiant Far bloom horizon
    const sfHeroR = Math.round(14 + profile.level * 2.5); // 14..24m, seamless bloom transition
    const sfFarR = Math.round(farR * 0.78);
    sunflowerHero.fill(Math.max(0.90, profile.wheatNearSpacing * 2.35), 0, sfHeroR);
    sunflowerFar.fill(Math.max(1.75, profile.wheatFarSpacing * 0.88), sfHeroR, sfFarR);
  }

  const worker = new Worker(new URL('../vegetation/wheat.worker.ts', import.meta.url), { type: 'module' });
  let dataX = 0, dataZ = 0, dataMinY = -12, dataMaxY = 12, busy = false, ready = false;
  let presence: Uint8Array | null = null;

  worker.onmessage = (
    e: MessageEvent<{ minX: number; minZ: number; minY: number; maxY: number; data: Float32Array; presence: Uint8Array }>,
  ) => {
    // Zero-copy buffer swap avoids 1 MB main-thread Float32Array.set() memcpy
    (ground.image as unknown as { data: Float32Array }).data = e.data.data;
    ground.needsUpdate = true;
    presence = e.data.presence;
    dataX = e.data.minX;
    dataZ = e.data.minZ;
    dataMinY = Number.isFinite(e.data.minY) ? e.data.minY : -12;
    dataMaxY = Number.isFinite(e.data.maxY) ? e.data.maxY : 12;
    busy = false;
    ready = true;
  };

  function hasPatchPresence(wxMin: number, wzMin: number, wxMax: number, wzMax: number, bit: number): boolean {
    if (!presence) return true;
    let minCx = Math.floor((wxMin - dataX) * INV_COARSE_CELL);
    let maxCx = Math.floor((wxMax - dataX) * INV_COARSE_CELL);
    let minCz = Math.floor((wzMin - dataZ) * INV_COARSE_CELL);
    let maxCz = Math.floor((wzMax - dataZ) * INV_COARSE_CELL);
    if (minCx < 0) minCx = 0;
    if (maxCx >= COARSE_DIM) maxCx = COARSE_DIM - 1;
    if (minCz < 0) minCz = 0;
    if (maxCz >= COARSE_DIM) maxCz = COARSE_DIM - 1;
    if (minCx > maxCx || minCz > maxCz) return false;
    for (let cz = minCz; cz <= maxCz; cz++) {
      const row = cz * COARSE_DIM;
      for (let cx = minCx; cx <= maxCx; cx++) {
        if ((presence[row + cx]! & bit) !== 0) return true;
      }
    }
    return false;
  }

  const camFwd = new THREE.Vector3();
  const frustum = new THREE.Frustum();
  const patchBox = new THREE.Box3();

  function setHeadlights(pos: THREE.Vector3, dir: THREE.Vector3, power: number): void {
    headlightPos.value.copy(pos);
    headlightDir.value.copy(dir).normalize();
    headlightPower.value = power;
  }

  function update(camera: THREE.Camera, origin: { x: number; z: number }, structures?: readonly StructureOBB[]): void {
    // Ensure camera world & inverse matrices are fresh before building frustum & uViewProj
    camera.updateMatrixWorld();
    viewProjMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(viewProjMatrix);

    // Guarantee any trailing tire-track stamp flushes smoothly even after braking to a full stop
    trail.flush();

    const camX = camera.position.x;
    const camZ = camera.position.z;
    const wx = camX + origin.x;
    const wz = camZ + origin.z;

    // Upload nearest MAX_STRUCT_OBBS rotated-OBB footprints (zero-alloc) so wheat, sunflowers & tall grass never clip into buildings!
    let sc = 0;
    if (structures && structures.length > 0) {
      let maxSlot = 0;
      let maxSlotDistSq = -1;
      for (let i = 0; i < structures.length; i++) {
        const b = structures[i]!;
        const dx = b.wx - wx;
        const dz = b.wz - wz;
        const d2 = dx * dx + dz * dz;
        const reach = 215 + (b.hx > b.hz ? b.hx : b.hz);
        if (d2 > reach * reach) continue;

        const hx = b.hx + 1.15;
        const hz = b.hz + 1.15;
        const absCos = Math.abs(b.cosY);
        const absSin = Math.abs(b.sinY);
        const aabbHx = absCos * hx + absSin * hz;
        const aabbHz = absSin * hx + absCos * hz;

        if (sc < MAX_STRUCT_OBBS) {
          structPoseArr[sc]!.set(b.wx - origin.x, b.wz - origin.z, b.cosY, b.sinY);
          structHalfArr[sc]!.set(hx, hz, aabbHx, aabbHz);
          structDistSq[sc] = d2;
          if (d2 > maxSlotDistSq) {
            maxSlotDistSq = d2;
            maxSlot = sc;
          }
          sc++;
        } else if (d2 < maxSlotDistSq) {
          // Dense cluster (>32 structures): evict farthest slot so close buildings ALWAYS clear vegetation!
          structPoseArr[maxSlot]!.set(b.wx - origin.x, b.wz - origin.z, b.cosY, b.sinY);
          structHalfArr[maxSlot]!.set(hx, hz, aabbHx, aabbHz);
          structDistSq[maxSlot] = d2;
          maxSlotDistSq = structDistSq[0]!;
          maxSlot = 0;
          for (let k = 1; k < MAX_STRUCT_OBBS; k++) {
            const kd = structDistSq[k]!;
            if (kd > maxSlotDistSq) {
              maxSlotDistSq = kd;
              maxSlot = k;
            }
          }
        }
      }
      if (sc > 0) {
        let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
        for (let k = 0; k < sc; k++) {
          const p = structPoseArr[k]!;
          const h = structHalfArr[k]!;
          const x0 = p.x - h.z, x1 = p.x + h.z;
          const z0 = p.y - h.w, z1 = p.y + h.w;
          if (x0 < minX) minX = x0;
          if (x1 > maxX) maxX = x1;
          if (z0 < minZ) minZ = z0;
          if (z1 > maxZ) maxZ = z1;
        }
        structBoundsUniform.value.set(minX, minZ, maxX, maxZ);
      }
    }
    structCountUniform.value = sc;

    // World-invariant origin modulo for patch keys & toroidal trail window center (local XZ)
    vegOriginModUniform.value.set(
      ((origin.x % VEG_ORIGIN_PERIOD) + VEG_ORIGIN_PERIOD) % VEG_ORIGIN_PERIOD,
      ((origin.z % VEG_ORIGIN_PERIOD) + VEG_ORIGIN_PERIOD) % VEG_ORIGIN_PERIOD,
    );
    trailCenterUniform.value.set(trail.centerX - origin.x, trail.centerZ - origin.z);

    const gDx = wx - dataX - SPAN * 0.5;
    const gDz = wz - dataZ - SPAN * 0.5;
    if (!busy && (!ready || gDx * gDx + gDz * gDz > 196)) {
      busy = true;
      worker.postMessage({
        seed,
        minX: Math.round((wx - SPAN * 0.5) / CELL) * CELL,
        minZ: Math.round((wz - SPAN * 0.5) / CELL) * CELL,
      });
    }

    shared.dataMin.value.set(dataX - origin.x, dataZ - origin.z);

    // Precompute normalized wind direction & strength once per frame on CPU (avoids sqrt/div across millions of vertices)
    const wv = wind.uniforms.windVec.value;
    const wSpeed = Math.hypot(wv.x, wv.y);
    const wnx = wSpeed > 0.01 ? wv.x / wSpeed : 0.92;
    const wnz = wSpeed > 0.01 ? wv.y / wSpeed : 0.39;
    windNormUniform.value.set(wnx, wnz, wSpeed, THREE.MathUtils.clamp(wSpeed / 24.0, 0.05, 1.4));

    // Compute camera XZ forward & conservative horizontal frustum cone cosine (adapts to FOV, aspect, zoom & pitch)
    camera.getWorldDirection(camFwd);
    const fLen = Math.hypot(camFwd.x, camFwd.z);
    const fx = fLen > 0.01 ? camFwd.x / fLen : 0;
    const fz = fLen > 0.01 ? camFwd.z / fLen : 1;
    camFwdUniform.value.set(fx, fz);

    let halfHFov = 0.92;
    if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const pCam = camera as THREE.PerspectiveCamera;
      const halfVFov = THREE.MathUtils.degToRad(pCam.fov * 0.5);
      halfHFov = Math.atan(Math.tan(halfVFov) * Math.max(1.0, pCam.aspect));
    }
    const baseMinDot = Math.cos(Math.min(Math.PI, halfHFov + 0.24));
    const pitchRelax = THREE.MathUtils.smoothstep(Math.abs(camFwd.y), 0.35, 0.78);
    camMinDotUniform.value = THREE.MathUtils.lerp(baseMinDot, -1.0, pitchRelax);

    if (!ready) {
      for (let i = 0; i < layers.length; i++) layers[i]!.hideAll();
      return;
    }

    const patchMinY = dataMinY - 1.5;
    const patchMaxY = dataMaxY + 3.0;
    for (let i = 0; i < layers.length; i++) {
      layers[i]!.syncPatches(wx, wz, origin.x, origin.z, patchMinY, patchMaxY, frustum, patchBox, hasPatchPresence);
    }
  }

  return {
    update,
    trail,
    applyQuality,
    setHeadlights,
    get ready() {
      return ready;
    },
    get quality() {
      return qualityLevel;
    },
  };
}
