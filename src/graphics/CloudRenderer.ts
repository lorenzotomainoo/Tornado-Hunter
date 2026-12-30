import * as THREE from 'three';
import type { QualityProfile } from './GraphicsQualityManager';
import type { Weather } from './WeatherSystem';

/**
 * Generates a tileable 64^3 3D RGBA noise texture shared between CloudRenderer & TornadoRenderer:
 * - R: Multi-octave smooth value/Perlin FBM (macro cloud billow & funnel shape)
 * - G: Tileable inverted Worley / cellular noise (crisp cauliflower cumulus & mammatus lobes)
 * - B: High-frequency FBM detail (fine turbulent wisps & dust erosion)
 * - A: Worley FBM (secondary cellular detail)
 */
let sharedNoise3D: THREE.Data3DTexture | undefined;

export function noise3D(): THREE.Data3DTexture {
  if (sharedNoise3D) return sharedNoise3D;
  const N = 64;
  const data = new Uint8Array(N * N * N * 4);

  // Deterministic PRNG so noise is consistent across reloads
  let seed = 133742;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const makeLattice = (G: number) => {
    const arr = new Float32Array(G * G * G);
    for (let i = 0; i < arr.length; i++) arr[i] = rand();
    return arr;
  };

  const smooth = (t: number) => t * t * (3 - 2 * t);
  const sampleVal = (lat: Float32Array, G: number, u: number, v: number, w: number) => {
    const mask = G - 1;
    const x = u * G;
    const y = v * G;
    const z = w * G;
    const fx0 = Math.floor(x);
    const fy0 = Math.floor(y);
    const fz0 = Math.floor(z);
    const X = fx0 & mask;
    const Y = fy0 & mask;
    const Z = fz0 & mask;
    const X1 = (X + 1) & mask;
    const Y1 = (Y + 1) & mask;
    const Z1 = (Z + 1) & mask;
    const fx = smooth(x - fx0);
    const fy = smooth(y - fy0);
    const fz = smooth(z - fz0);
    const z0 = Z * G;
    const z1 = Z1 * G;
    const r00 = (z0 + Y) * G;
    const r10 = (z0 + Y1) * G;
    const r01 = (z1 + Y) * G;
    const r11 = (z1 + Y1) * G;
    const p00 = lat[r00 + X]! + (lat[r00 + X1]! - lat[r00 + X]!) * fx;
    const p10 = lat[r10 + X]! + (lat[r10 + X1]! - lat[r10 + X]!) * fx;
    const p01 = lat[r01 + X]! + (lat[r01 + X1]! - lat[r01 + X]!) * fx;
    const p11 = lat[r11 + X]! + (lat[r11 + X1]! - lat[r11 + X]!) * fx;
    const c0 = p00 + (p10 - p00) * fy;
    const c1 = p01 + (p11 - p01) * fy;
    return c0 + (c1 - c0) * fz;
  };

  // Precompute tileable Worley feature points for cell grid size C (power-of-two)
  const makeWorleyPoints = (C: number) => {
    const pts = new Float32Array(C * C * C * 3);
    for (let i = 0; i < pts.length; i++) pts[i] = rand();
    return pts;
  };

  const sampleWorley = (pts: Float32Array, C: number, u: number, v: number, w: number) => {
    const mask = C - 1;
    const x = u * C;
    const y = v * C;
    const z = w * C;
    const cx = Math.floor(x);
    const cy = Math.floor(y);
    const cz = Math.floor(z);
    let minD2 = 9.0;
    for (let dz = -1; dz <= 1; dz++) {
      const nz = ((cz + dz) & mask) * C;
      const pzBase = cz + dz - z;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = (nz + ((cy + dy) & mask)) * C;
        const pyBase = cy + dy - y;
        for (let dx = -1; dx <= 1; dx++) {
          const idx = (ny + ((cx + dx) & mask)) * 3;
          const ddx = cx + dx + pts[idx]! - x;
          const ddy = pyBase + pts[idx + 1]!;
          const ddz = pzBase + pts[idx + 2]!;
          const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
          if (d2 < minD2) minD2 = d2;
        }
      }
    }
    return Math.max(0, Math.min(1, 1 - Math.sqrt(minD2)));
  };

  const lat4 = makeLattice(4);
  const lat8 = makeLattice(8);
  const lat16 = makeLattice(16);
  const wor4 = makeWorleyPoints(4);
  const wor8 = makeWorleyPoints(8);

  let o = 0;
  for (let z = 0; z < N; z++) {
    const w = z / N;
    for (let y = 0; y < N; y++) {
      const v = y / N;
      for (let x = 0; x < N; x++) {
        const u = x / N;
        const p4 = sampleVal(lat4, 4, u, v, w);
        const p8 = sampleVal(lat8, 8, u, v, w);
        const p16 = sampleVal(lat16, 16, u, v, w);
        const w4 = sampleWorley(wor4, 4, u, v, w);
        const w8 = sampleWorley(wor8, 8, u, v, w);

        const perlinFbm = p4 * 0.56 + p8 * 0.30 + p16 * 0.14;
        const worley = w4 * 0.65 + w8 * 0.35;
        const detail = p8 * 0.45 + p16 * 0.55;
        const perlinWorley = Math.max(0, Math.min(1, perlinFbm * 0.58 + worley * 0.42));

        data[o++] = Math.round(perlinFbm * 255);
        data[o++] = Math.round(worley * 255);
        data[o++] = Math.round(detail * 255);
        data[o++] = Math.round(perlinWorley * 255);
      }
    }
  }

  const t = new THREE.Data3DTexture(data, N, N, N);
  t.format = THREE.RGBAFormat;
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
  t.magFilter = t.minFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  sharedNoise3D = t;
  return t;
}

// Pass 1: Volumetric Cloud Raymarch (outputs premultiplied cloudLight.rgb + transmittance.a)
// Rendered at ~0.36..0.56x resolution with full [0,1] Interleaved Gradient Noise jitter,
// then reconstructed with a 5-tap bilinear 3x3 Gaussian in Pass 2 -> ZERO banding, ZERO brushstrokes!
const cloudFragment = /* glsl */ `
  uniform sampler3D noise;
  uniform vec3 sunDir, sunColor, eye, flashPos;
  uniform vec2 cell, cloudShadowOffset;
  uniform float time, cover, dark, flash, stormGreen, night, cloudSteps;
  varying vec2 vUv;
  varying vec3 vRay;

  const float BASE = 700.0;
  const float TOP = 2700.0;
  const float INV_SPAN = 1.0 / (TOP - BASE);
  const float DECK_TOP = 1660.0; // Tight 960m cumulus/stratocumulus slab -> ~1.5x finer raymarch steps!

  vec4 n4(vec3 p) { return texture(noise, p); }

  // Dual-lobe Henyey-Greenstein phase function for realistic cloud silver lining + soft backscatter
  float hg(float cosTheta, float g) {
    float g2 = g * g;
    return (1.0 - g2) / (4.0 * 3.14159265 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
  }
  float cloudPhase(float cosTheta) {
    return mix(hg(cosTheta, 0.74), hg(cosTheta, -0.22), 0.34);
  }

  float density(
    vec3 p,
    vec3 drift,
    float deckThreshold,
    float storm,
    float rotSpeed,
    vec3 detailScroll,
    bool nearSupercell,
    float fineFade,
    out float lobeAO
  ) {
    lobeAO = 1.0;
    float h = (p.y - BASE) * INV_SPAN;
    if (h < -0.16 || h > 1.04) return 0.0;

    // Layer 1: Sculpted Multi-Scale Cumulus / Stratocumulus Deck (strictly Nyquist-matched frequencies!)
    float deck = 0.0;
    if (h > 0.0 && p.y < DECK_TOP) {
      vec3 q = (p + drift) * (1.0 / 3400.0);
      vec4 baseN = n4(q);
      // weatherMap in [0,1] => coverage >= deckThreshold - 0.14; baseN.a <= coverage guarantees deck == 0.0
      if (baseN.a > deckThreshold - 0.14) {
        float weatherMap = n4(vec3(q.x * 0.34 + 0.37, 0.25, q.z * 0.34 + 0.19)).r;
        float coverage = deckThreshold + (weatherMap - 0.5) * 0.28;
        if (baseN.a > coverage) {
          // Local cumulus cloud height varies naturally by weather & coverage (tall sculpted domes)
          float localSpan = mix(560.0, 940.0, clamp(cover * 0.85 + (1.0 - weatherMap) * 0.45, 0.0, 1.0));
          float hNorm = clamp((p.y - BASE) / localSpan, 0.0, 1.2);
          if (hNorm < 1.05) {
            vec4 detailN = n4(q * 2.55 + detailScroll);
            // Flat condensation base + sculpted cauliflower dome top
            float baseFlat = smoothstep(0.0, 0.12, hNorm);
            float topDome = 1.0 - smoothstep(0.42 + detailN.g * 0.26, 1.02, hNorm);
            float deckProfile = baseFlat * topDome;

            // Natural cumulus body: Perlin-Worley base broken into irregular feathery wisps (never clay spheres!)
            float baseCloud = clamp((baseN.a - coverage) * 3.1, 0.0, 1.0) * deckProfile;
            // Blend Perlin FBM (detailN.b/r) + Worley (detailN.g) so edges are ragged/fluffy rather than spherical
            float lobeField = detailN.g * 0.42 + detailN.b * 0.36 + detailN.r * 0.22;
            float lobeErode = (1.0 - lobeField) * mix(0.46, 0.30, hNorm) * (1.0 - cover * 0.32);
            deck = clamp((baseCloud - lobeErode * (1.0 - baseCloud * 0.52)) * 1.45, 0.0, 1.0);
            lobeAO = mix(0.72, 1.06, lobeField);

            // Feathery close-range cumulus wisp sculpting (Nyquist-safe 4.6x frequency + smooth distance fade)
            if (fineFade > 0.02 && deck > 0.004) {
              vec4 fineN = n4(q * 4.6 + detailScroll * 1.6);
              float fineLobe = fineN.b * 0.62 + fineN.g * 0.38;
              float wisp = (1.0 - fineLobe) * 0.24 * fineFade;
              deck = max(0.0, deck - wisp * (1.0 - deck * 0.68));
              lobeAO *= mix(0.86, 1.05, fineLobe);
            }
          }
        }
      }
    }

    // Layer 2: Towering Rotating Supercell Mesocyclone + Wall Cloud + Anvil + Mammatus
    float supercell = 0.0;
    if (nearSupercell) {
      vec2 d = p.xz - cell;
      float r2 = dot(d, d);
      if (r2 < 8410000.0) { // 2900^2
        float r = sqrt(r2);
        float anvilSpread = smoothstep(0.60, 0.86, h) * 1650.0;
        float rad = mix(840.0, 520.0, smoothstep(0.0, 0.55, h)) + anvilSpread;
        bool inMammBand = h > 0.54 && h < 0.74 && r > 550.0 && r < 2200.0;
        bool inWallBand = p.y < BASE + 95.0 && p.y > BASE - 280.0;
        if (r < rad + 520.0 || inMammBand || (inWallBand && r < 680.0)) {
          float swirl = time * rotSpeed + (1.0 - clamp(r * (1.0 / 1800.0), 0.0, 1.0)) * 2.2 - h * 1.6;
          float cs = cos(swirl), sn = sin(swirl);
          vec2 spun = mat2(cs, sn, -sn, cs) * d;
          vec4 cellN = n4(vec3(spun.x, p.y * 0.85, spun.y) * (1.0 / 1080.0));
          vec4 cellFine = fineFade > 0.05
            ? n4(vec3(spun.x, p.y * 1.1 - time * 12.0, spun.y) * (1.0 / 520.0))
            : cellN;

          float bands = sin(h * 20.0 - r * 0.0065 + cellN.r * 4.2) * 0.5 + 0.5;
          float billow = (cellN.a - 0.46) * 2.0 + (cellFine.g - 0.5) * 0.65 + (bands - 0.5) * 0.28;

          float tower = ((rad - r) * (1.0 / 290.0) + billow * 1.5) * smoothstep(0.0, 0.05, h) * (1.0 - smoothstep(0.86, 1.02, h));

          float mammatus = 0.0;
          if (inMammBand) {
            float mammatusMask = smoothstep(0.54, 0.64, h) * (1.0 - smoothstep(0.66, 0.74, h)) * smoothstep(550.0, 1100.0, r) * (1.0 - smoothstep(1400.0, 2200.0, r));
            mammatus = pow(cellFine.g, 1.7) * mammatusMask * 1.2;
          }

          float wall = 0.0;
          if (inWallBand) {
            float wallRad = 360.0 + stormGreen * 90.0;
            wall = ((wallRad - r) * (1.0 / 105.0) + billow * 1.1)
              * smoothstep(BASE - 280.0, BASE - 165.0, p.y)
              * (1.0 - smoothstep(BASE + 15.0, BASE + 95.0, p.y));
          }

          supercell = max(max(tower, wall), mammatus) * storm;
          if (supercell > deck) {
            lobeAO = mix(0.64, 1.05, cellFine.g);
          }
        }
      }
    }

    return clamp(max(deck, supercell), 0.0, 1.0);
  }

  // Macro-only optical depth query for sun self-shadowing: 1 fetch per active layer
  float densityShadow(vec3 p, vec3 drift, float deckThreshold, float storm, float rotSpeed, bool nearSupercell) {
    if (!nearSupercell && (p.y >= DECK_TOP || p.y <= BASE)) return 0.0;
    float h = (p.y - BASE) * INV_SPAN;
    if (h < -0.16 || h > 1.04) return 0.0;

    float deck = 0.0;
    if (h > 0.0 && p.y < DECK_TOP) {
      float baseA = n4((p + drift) * (1.0 / 3400.0)).a;
      if (baseA > deckThreshold) {
        float hNorm = clamp((p.y - BASE) * (1.0 / 820.0), 0.0, 1.0);
        float deckProfile = smoothstep(0.0, 0.14, hNorm) * (1.0 - smoothstep(0.52, 1.0, hNorm));
        deck = smoothstep(0.0, 0.34, baseA - deckThreshold) * deckProfile;
      }
    }

    float supercell = 0.0;
    if (nearSupercell) {
      vec2 d = p.xz - cell;
      float r2 = dot(d, d);
      if (r2 < 7840000.0) { // 2800^2
        float r = sqrt(r2);
        float anvilSpread = smoothstep(0.60, 0.86, h) * 1650.0;
        float rad = mix(840.0, 520.0, smoothstep(0.0, 0.55, h)) + anvilSpread;
        if (r < rad + 480.0) {
          float swirl = time * rotSpeed + (1.0 - clamp(r * (1.0 / 1800.0), 0.0, 1.0)) * 2.2 - h * 1.6;
          float cs = cos(swirl), sn = sin(swirl);
          vec2 spun = mat2(cs, sn, -sn, cs) * d;
          float cellA = n4(vec3(spun.x, p.y * 0.85, spun.y) * (1.0 / 1080.0)).a;
          float billow = (cellA - 0.46) * 2.1;
          float tower = ((rad - r) * (1.0 / 290.0) + billow * 1.5) * smoothstep(0.0, 0.04, h) * (1.0 - smoothstep(0.86, 1.02, h));
          supercell = max(0.0, tower) * storm;
        }
      }
    }

    return clamp(max(deck, supercell), 0.0, 1.0);
  }

  void main() {
    vec3 ray = normalize(vRay);

    // Transparent output below horizon or in clear sky (zero work!)
    float storm = cover > 0.32 ? smoothstep(0.32, 0.78, cover) : 0.0;
    if (ray.y <= 0.008 || (cover < 0.04 && storm < 0.04 && stormGreen < 0.04)) {
      gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }

    // Analytic ray-to-supercell horizontal proximity test (5 FLOPs) skips towering supercell bounds on ~85% of sky rays
    bool nearSupercell = false;
    bool nearWall = false;
    if (storm > 0.001) {
      vec2 toCell = cell - eye.xz;
      float rLen2 = dot(ray.xz, ray.xz);
      float proj = max(0.0, dot(toCell, ray.xz) / max(rLen2, 1e-6));
      vec2 closest = toCell - ray.xz * proj;
      float minCellDist2 = dot(closest, closest);
      nearSupercell = minCellDist2 < 8410000.0; // 2900^2
      nearWall = minCellDist2 < 490000.0;       // 700^2
    }

    // Tight vertical slab keeps stepLen fine (~55..85m) so clouds build up smoothly across many steps
    float minAlt = nearWall ? (BASE - 280.0) : (BASE - 10.0);
    float maxAlt = nearSupercell ? TOP : DECK_TOP;
    float invRayY = 1.0 / ray.y;
    float near = max(0.0, (minAlt - eye.y) * invRayY);
    float far = min((maxAlt - eye.y) * invRayY, near + (nearSupercell ? 6400.0 : 3800.0));

    float horizonLod = mix(0.80, 1.0, smoothstep(0.01, 0.14, ray.y));
    float slabScale = nearSupercell ? 1.0 : 0.88;
    int steps = int(clamp(cloudSteps * horizonLod * slabScale, 22.0, 56.0));
    float stepLen = max(25.0, (far - near) / float(steps));

    // FULL [0, 1] Interleaved Gradient Noise phase offset completely eliminates horizontal slice bands!
    // Pass 2 reconstructs 3x3 IGN neighborhoods into silky-smooth volumetric clouds with zero stipple!
    float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    float t = near + stepLen * jitter;

    vec3 drift = vec3(cloudShadowOffset.x * 1.4, 0.0, cloudShadowOffset.y * 1.4);
    float deckThreshold = 0.72 - cover * 0.50;
    float rotSpeed = 0.075 + stormGreen * 0.05;
    vec3 detailScroll = vec3(time * 0.0035, -time * 0.0018, 0.0);
    vec3 sunStep1 = sunDir * 95.0;
    vec3 sunStep2 = sunDir * 250.0;
    vec3 sunStep3 = sunDir * 520.0;
    bool allowExtraTap = cloudSteps >= 30.0 && ray.y > 0.05;
    float fineRayFade = smoothstep(0.04, 0.15, ray.y);

    float sunCos = dot(ray, sunDir);
    float sunAmt = max(sunCos, 0.0);
    float through = 1.0;
    vec3 lightSum = vec3(0.0);
    float phase = cloudPhase(sunCos);

    // Photorealistic Plains sky lighting: rich cool blue-slate bases, luminous sculpted ivory cumulus domes, moody teal supercells
    // Calibrated for ACES Filmic so sunlit cauliflower billows show crisp 3D depth instead of clipping to flat white!
    vec3 fairBase = vec3(0.24, 0.31, 0.43);
    vec3 stormBase = mix(vec3(0.08, 0.105, 0.145), vec3(0.045, 0.082, 0.078), stormGreen);
    vec3 baseTint = mix(fairBase, stormBase, clamp(dark * 0.85 + storm * 0.48, 0.0, 1.0)) * (1.0 - night * 0.86);
    vec3 topTint = mix(vec3(0.76, 0.82, 0.90), vec3(0.36, 0.41, 0.48), dark * 0.72) * (1.0 - night * 0.86);
    float ambScale = 1.0 - dark * 0.38;
    vec3 sunLightMul = sunColor * (0.42 + 1.12 * phase) * (1.0 - dark * 0.56) * (1.0 - night * 0.88);
    float sunAmt2 = sunAmt * sunAmt;
    float sunAmt4 = sunAmt2 * sunAmt2;
    vec3 silverMul = sunColor * (sunAmt4 * sunAmt4) * 0.65 * (1.0 - night * 0.85) * (1.0 - dark * 0.68);
    bool hasFlash = flash > 0.01;
    vec3 flashTint = vec3(0.68, 0.78, 1.0) * flash * 2.8;

    // Smooth uniform-step integration with crisp cauliflower lobeAO self-shadowing
    for (int i = 0; i < 56; i++) {
      if (i >= steps || t >= far) break;
      vec3 p = eye + ray * t;
      float fineFade = fineRayFade * smoothstep(4200.0, 1400.0, t) * smoothstep(0.12, 0.45, through);
      float lobeAO = 1.0;
      float d = density(p, drift, deckThreshold, storm, rotSpeed, detailScroll, nearSupercell, fineFade, lobeAO);
      if (d > 0.006) {
        // 2-to-3 tap macro optical depth toward sun (skip far taps when near tap is already dense)
        float ds1 = densityShadow(p + sunStep1, drift, deckThreshold, storm, rotSpeed, nearSupercell);
        float ds2 = (allowExtraTap && t < 4600.0 && through > 0.18 && ds1 < 0.85)
          ? densityShadow(p + sunStep2, drift, deckThreshold, storm, rotSpeed, nearSupercell)
          : ds1 * 0.80;
        float ds3 = (allowExtraTap && t < 3400.0 && through > 0.35 && ds1 + ds2 < 1.15)
          ? densityShadow(p + sunStep3, drift, deckThreshold, storm, rotSpeed, nearSupercell)
          : ds2 * 0.74;
        float optical = (ds1 * 0.48 + ds2 * 0.34 + ds3 * 0.18) * 2.65 + (1.0 - lobeAO) * 0.45;

        // Multi-scattering (direct Beer-Lambert + soft multiple-scattering lift -> sculpted 3D volume!)
        float beerDirect = exp(-optical * 2.15);
        float beerMulti = exp(-optical * 0.52) * 0.36;
        float powder = 1.0 - exp(-d * 3.4);
        float scatter = max(beerDirect * (0.48 + 0.85 * powder), beerMulti);

        float h = clamp((p.y - BASE) * (1.0 / 920.0), 0.0, 1.0);
        // Distinct cool-shaded cumulus undersides vs bright zenith-lit tops
        vec3 ambient = mix(baseTint, topTint, smoothstep(0.04, 0.82, h)) * ambScale * mix(0.56, 1.02, h) * lobeAO;
        vec3 sunLit = sunLightMul * scatter * mix(0.28, 1.08, smoothstep(0.0, 0.75, h)) * mix(0.72, 1.10, lobeAO);
        vec3 c = ambient + sunLit + silverMul * (1.0 - d) * beerDirect;

        if (hasFlash) {
          float ld = length(p.xz - flashPos.xz);
          float lAtten = exp(-ld * (1.0 / 1250.0)) * (0.55 + 0.8 * (1.0 - d * 0.5));
          c += flashTint * lAtten;
        }

        float segTrans = exp(-d * stepLen * 0.0102);
        lightSum += c * (1.0 - segTrans) * through;
        through *= segTrans;
        if (through < 0.018) break;
      }
      t += stepLen;
    }

    // Layer 3 (Analytic High Cirrus Veil): subtle wispy ice clouds high above the cumulus deck
    if (through > 0.04 && ray.y > 0.025) {
      float tCirrus = (2550.0 - eye.y) * invRayY;
      if (tCirrus > 0.0 && tCirrus < 26000.0) {
        vec3 pc = eye + ray * tCirrus;
        vec3 qc = (pc + drift * 0.7) * (1.0 / 3800.0);
        float cRaw = n4(qc * vec3(1.2, 3.0, 0.85) + vec3(0.1, 0.0, 0.3)).r - (0.68 - cover * 0.22);
        if (cRaw > 0.0) {
          float ca = smoothstep(0.0, 0.32, cRaw) * 0.42 * smoothstep(0.025, 0.14, ray.y) * smoothstep(26000.0, 11000.0, tCirrus);
          vec3 cirrusCol = topTint * ambScale * 0.96 + sunLightMul * (0.52 + 0.32 * phase);
          lightSum += cirrusCol * ca * through;
          through *= 1.0 - ca;
        }
      }
    }

    gl_FragColor = vec4(lightSum, through);
  }
`;

// Pass 2: Crisp Full/High-Res Atmospheric Sky + 5-Tap Bilinear 3x3 Gaussian Cloud Reconstruction
// Linearly filtering premultiplied (cloudLight, through) is mathematically exact (zero halos) and
// turns 3x3 IGN neighborhoods into silky-smooth volumetric clouds while keeping sun, stars & horizon razor-sharp!
const skyCompositeFragment = /* glsl */ `
  uniform sampler2D cloudTex;
  uniform sampler3D noise;
  uniform vec2 cloudTexel, cell;
  uniform vec3 zenith, sunDir, sunColor, eye, fogColor;
  uniform float time, cover, dark, flash, night;
  varying vec2 vUv;
  varying vec3 vRay;

  float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  void main() {
    vec3 ray = normalize(vRay);

    if (ray.y <= 0.0) {
      vec3 gCol = mix(fogColor, fogColor * 0.55, smoothstep(0.0, -0.25, ray.y));
      gl_FragColor = vec4(gCol, 1.0);
      return;
    }

    // Physical atmospheric gradient: horizon matches fogColor identically (seamless even during lightning flashes!)
    vec3 col = mix(fogColor, zenith, pow(ray.y, 0.42));

    // Crisp analytical sun disk & Mie scattering halo
    float sunCos = dot(ray, sunDir);
    float sunAmt = max(sunCos, 0.0);
    if (sunAmt > 0.001) {
      float diskClear = pow(max(0.0, 1.0 - cover), 2.1) * (1.0 - night * 0.92);
      float haloClear = (1.0 - cover * 0.78) * (1.0 - night * 0.85);
      col += sunColor * (pow(sunAmt, 950.0) * 5.0 * diskClear + (pow(sunAmt, 42.0) * 0.26 + pow(sunAmt, 5.0) * 0.07) * haloClear);
    }

    // Eerie green supercell glow along the horizon on stormy nights
    float dread = night * smoothstep(0.55, 0.95, cover);
    col += vec3(0.014, 0.040, 0.030) * dread * exp(-ray.y * 7.0);

    // Crisp night stars, Milky Way & moon when sky is clear at night
    if (night > 0.2 && ray.y > 0.04) {
      float moon = sunAmt;
      float moonDisk = smoothstep(0.99984, 0.99991, sunCos) * (0.65 + 0.7 * texture(noise, ray * 22.0).r);
      col += vec3(0.75, 0.85, 1.0) * (moonDisk * 1.6 + pow(moon, 900.0) * 0.35 + pow(moon, 18.0) * 0.12) * night * (1.0 - cover * 0.85);
      float clearNight = smoothstep(0.05, 0.35, ray.y) * night * (1.0 - cover * 0.92);
      if (clearNight > 0.005) {
        float bandD = dot(ray, vec3(0.72, -0.34, 0.6)) * 4.5;
        float milky = exp(-bandD * bandD) * smoothstep(0.35, 0.85, texture(noise, ray * 3.0).r * 0.65 + texture(noise, ray * 9.0).b * 0.35);
        col += vec3(0.10, 0.12, 0.19) * milky * clearNight;
        vec2 starUv = ray.xz / (ray.y + 0.3) * 150.0;
        float starRnd = hash12(floor(starUv));
        float star = step(0.985 - milky * 0.03, starRnd) * smoothstep(0.42, 0.08, length(fract(starUv) - 0.5));
        vec3 starCol = mix(vec3(1.0, 0.86, 0.7), vec3(0.75, 0.86, 1.0), fract(starRnd * 57.0));
        col += starCol * star * clearNight * (0.3 + 1.5 * fract(starRnd * 131.0)) * (0.8 + 0.2 * sin(time * 2.5 + starRnd * 600.0));
      }
    }

    // Reconstruct volumetric clouds with tight 5-tap bilinear 3x3 tent (erases IGN stipple while keeping crisp cauliflower lobes!)
    if (ray.y > 0.008 && cover >= 0.04) {
      vec2 d = cloudTexel * 0.55;
      vec4 c0 = texture2D(cloudTex, vUv);
      vec4 c1 = texture2D(cloudTex, vUv + vec2(-d.x, -d.y));
      vec4 c2 = texture2D(cloudTex, vUv + vec2( d.x, -d.y));
      vec4 c3 = texture2D(cloudTex, vUv + vec2(-d.x,  d.y));
      vec4 c4 = texture2D(cloudTex, vUv + vec2( d.x,  d.y));
      vec4 cloud = c0 * 0.24 + (c1 + c2 + c3 + c4) * 0.19;

      // Aerial perspective blends distant clouds naturally into horizon haze
      float horizonBlend = smoothstep(0.012, 0.15, ray.y);
      vec3 cloudComp = cloud.rgb + col * cloud.a;
      col = mix(col, cloudComp, horizonBlend);
    }

    // Distant rain curtains & virga shafts dropping from the supercell base
    if (cover > 0.38) {
      vec2 to = cell - eye.xz;
      float distToCell = max(length(to), 1.0);
      vec2 rHoriz = normalize(ray.xz + vec2(1e-5));
      float side = dot(rHoriz, vec2(-to.y, to.x) / distToCell);
      float ahead = smoothstep(-0.05, 0.25, dot(rHoriz, to / distToCell));
      if (ahead > 0.001 && abs(side) < 0.38) {
        float streak = texture(noise, vec3(side * 10.0 + ray.y * 2.4, ray.y * 0.35 - time * 0.04, time * 0.02)).r;
        float shaft = ahead
          * smoothstep(0.38, 0.04, abs(side))
          * smoothstep(700.0 / distToCell, -0.02, ray.y)
          * smoothstep(0.38, 0.78, cover);
        vec3 shaftCol = fogColor * mix(0.48, 0.32, dark) + vec3(0.45, 0.55, 0.75) * flash * 0.3;
        col = mix(col, shaftCol, shaft * (0.35 + streak * 0.55));
      }
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;

export function createSky(renderer: THREE.WebGLRenderer, weather: Weather) {
  const noiseTex = noise3D();
  const cloudTarget = new THREE.WebGLRenderTarget(4, 4, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
  const target = new THREE.WebGLRenderTarget(4, 4, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });

  const sharedEye = { value: new THREE.Vector3() };
  const sharedCell = { value: new THREE.Vector2() };
  const sharedInvProj = { value: new THREE.Matrix4() };
  const sharedCamWorld = { value: new THREE.Matrix4() };
  const cloudSteps = { value: 42 };
  const cloudTexel = { value: new THREE.Vector2(1 / 4, 1 / 4) };

  const cloudUniforms = {
    ...weather.env,
    noise: { value: noiseTex },
    eye: sharedEye,
    cell: sharedCell,
    invProj: sharedInvProj,
    camWorld: sharedCamWorld,
    cloudSteps,
  };

  const compositeUniforms = {
    ...weather.env,
    noise: { value: noiseTex },
    cloudTex: { value: cloudTarget.texture },
    cloudTexel,
    eye: sharedEye,
    cell: sharedCell,
    invProj: sharedInvProj,
    camWorld: sharedCamWorld,
  };

  const flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quadGeo = new THREE.PlaneGeometry(2, 2);
  // Perspective view ray is strictly affine across NDC -> compute invProj & camWorld once per vertex instead of per pixel!
  const quadVert = /* glsl */ `
    uniform mat4 invProj, camWorld;
    varying vec2 vUv;
    varying vec3 vRay;
    void main() {
      vUv = uv;
      vec4 v = invProj * vec4(position.xy, 1.0, 1.0);
      vRay = (camWorld * vec4(v.xyz / v.w, 0.0)).xyz;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `;

  const cloudMat = new THREE.ShaderMaterial({
    uniforms: cloudUniforms,
    fragmentShader: cloudFragment,
    depthTest: false,
    depthWrite: false,
    vertexShader: quadVert,
  });
  const cloudScene = new THREE.Scene();
  cloudScene.add(new THREE.Mesh(quadGeo, cloudMat));

  const compositeMat = new THREE.ShaderMaterial({
    uniforms: compositeUniforms,
    fragmentShader: skyCompositeFragment,
    depthTest: false,
    depthWrite: false,
    vertexShader: quadVert,
  });
  const compositeScene = new THREE.Scene();
  compositeScene.add(new THREE.Mesh(quadGeo, compositeMat));

  const cell = new THREE.Vector2(900, 2800);
  const size = new THREE.Vector2();
  const lastCamQuat = new THREE.Quaternion();
  const lastCamPos = new THREE.Vector3();
  const lastSunDir = new THREE.Vector3();
  const lastCell = new THREE.Vector2();
  let lastCamFov = -1;
  let lastCover = -1;
  let lastDark = -1;
  let lastStormGreen = -1;
  let lastNight = -1;
  let cloudScale = 0.48;
  let maxCloudPixels = 440000;
  let skyScale = 0.85;
  let maxSkyPixels = 1600000;
  let lowQuality = false;
  let frameTick = 0;
  let renderedOnce = false;

  const TIER_CLOUD_PIXELS = [220000, 320000, 440000, 540000, 650000] as const;
  const TIER_SKY_PIXELS = [600000, 920000, 1300000, 1700000, 2100000] as const;

  function applyQuality(profile: QualityProfile): void {
    // Cloud raymarch runs at 0.36..0.56x with full IGN + 5-tap 3x3 Gaussian reconstruction in Pass 2
    const cloudScaleByTier = [0.36, 0.42, 0.48, 0.52, 0.56] as const;
    const skyScaleByTier = [0.65, 0.78, 0.88, 0.94, 1.0] as const;
    cloudScale = cloudScaleByTier[profile.level] ?? 0.48;
    skyScale = skyScaleByTier[profile.level] ?? 0.88;
    maxCloudPixels = TIER_CLOUD_PIXELS[profile.level] ?? 440000;
    maxSkyPixels = TIER_SKY_PIXELS[profile.level] ?? 1300000;
    lowQuality = profile.level === 0;
    // Fine uniform step counts on tight cumulus slab -> silky volumetric clouds with zero banding
    const stepsByTier = [28, 34, 42, 48, 54] as const;
    cloudSteps.value = stepsByTier[profile.level] ?? 42;
    renderedOnce = false;
  }

  function render(camera: THREE.PerspectiveCamera, origin: { x: number; z: number }, dt: number): void {
    renderer.getSize(size);

    const rawCW = size.x * cloudScale;
    const rawCH = size.y * cloudScale;
    const cArea = Math.max(1, rawCW * rawCH);
    const cAreaScale = cArea > maxCloudPixels ? Math.sqrt(maxCloudPixels / cArea) : 1.0;
    const cw = Math.max(64, Math.floor(rawCW * cAreaScale));
    const ch = Math.max(64, Math.floor(rawCH * cAreaScale));

    const rawSW = size.x * skyScale;
    const rawSH = size.y * skyScale;
    const sArea = Math.max(1, rawSW * rawSH);
    const sAreaScale = sArea > maxSkyPixels ? Math.sqrt(maxSkyPixels / sArea) : 1.0;
    const sw = Math.max(64, Math.floor(rawSW * sAreaScale));
    const sh = Math.max(64, Math.floor(rawSH * sAreaScale));

    let resized = false;
    if (cloudTarget.width !== cw || cloudTarget.height !== ch) {
      cloudTarget.setSize(cw, ch);
      cloudTexel.value.set(1 / cw, 1 / ch);
      resized = true;
    }
    if (target.width !== sw || target.height !== sh) {
      target.setSize(sw, sh);
      resized = true;
    }

    camera.updateMatrixWorld();

    cell.x += 6 * dt;
    cell.y += 2 * dt;
    const wx = camera.position.x + origin.x;
    const wz = camera.position.z + origin.z;
    if (Math.hypot(cell.x - wx, cell.y - wz) > 7000) cell.set(wx - 1800, wz + 2800);
    sharedCell.value.set(cell.x - origin.x, cell.y - origin.z);

    // Zero-lag stationary/paused sky reuse:
    // - When paused (dt === 0) and camera/weather/sun are unchanged, skip re-raymarching completely!
    // - When camera is completely still (parked / tripod) or steady on Low quality, update sky at half rate (zero pan lag!).
    frameTick++;
    const env = weather.env;
    const fovSame = Math.abs(lastCamFov - camera.fov) < 0.001;
    const weatherSteady =
      env.flash.value < 0.02 &&
      Math.abs(env.cover.value - lastCover) < 0.002 &&
      Math.abs(env.dark.value - lastDark) < 0.002 &&
      Math.abs(env.stormGreen.value - lastStormGreen) < 0.002 &&
      Math.abs(env.night.value - lastNight) < 0.002 &&
      lastCell.distanceToSquared(sharedCell.value) < 4.0 &&
      env.sunDir.value.dot(lastSunDir) > 0.999999;

    if (renderedOnce && !resized && fovSame && weatherSteady) {
      const quatDot = Math.abs(lastCamQuat.dot(camera.quaternion));
      const camStill = quatDot > 0.99999995 && lastCamPos.distanceToSquared(camera.position) < 0.01;
      if (dt === 0 && camStill) {
        return;
      }
      if ((frameTick & 1) === 1 && (camStill || (lowQuality && quatDot > 0.99995))) {
        return;
      }
    }

    lastCamQuat.copy(camera.quaternion);
    lastCamPos.copy(camera.position);
    lastCamFov = camera.fov;
    lastCover = env.cover.value;
    lastDark = env.dark.value;
    lastStormGreen = env.stormGreen.value;
    lastNight = env.night.value;
    lastCell.copy(sharedCell.value);
    lastSunDir.copy(env.sunDir.value);
    renderedOnce = true;

    sharedInvProj.value.copy(camera.projectionMatrixInverse);
    sharedCamWorld.value.copy(camera.matrixWorld);
    sharedEye.value.copy(camera.position);

    const prevRT = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    // Skip volumetric cloud pass completely on clear skies (cover < 0.04)
    if (env.cover.value >= 0.04) {
      renderer.setRenderTarget(cloudTarget);
      renderer.render(cloudScene, flat);
    }
    renderer.setRenderTarget(target);
    renderer.render(compositeScene, flat);
    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget(prevRT);
  }

  function dispose(): void {
    cloudTarget.dispose();
    target.dispose();
    quadGeo.dispose();
    cloudMat.dispose();
    compositeMat.dispose();
  }

  return {
    render,
    applyQuality,
    dispose,
    follow: (x: number, z: number) => cell.set(x, z),
    texture: target.texture,
    cell: sharedCell.value,
    noiseTex,
  };
}
