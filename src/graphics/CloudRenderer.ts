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

const skyFragment = /* glsl */ `
  uniform sampler3D noise;
  uniform vec3 sky, zenith, sunDir, sunColor, eye, flashPos, fogColor;
  uniform vec2 cell, cloudShadowOffset;
  uniform mat4 invProj, camWorld;
  uniform float time, cover, dark, flash, stormGreen, night, rain, cloudSteps;
  varying vec2 vUv;

  const float BASE = 680.0;
  const float TOP = 2750.0;
  const float INV_SPAN = 1.0 / (TOP - BASE);

  vec4 n4(vec3 p) { return texture(noise, p); }

  // Dual-lobe Henyey-Greenstein phase function for realistic cloud silver lining + backscatter
  float hg(float cosTheta, float g) {
    float g2 = g * g;
    return (1.0 - g2) / (4.0 * 3.14159265 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
  }
  float cloudPhase(float cosTheta) {
    return mix(hg(cosTheta, 0.72), hg(cosTheta, -0.25), 0.32);
  }

  float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float density(vec3 p, vec3 drift, float deckThreshold, float storm, float rotSpeed, vec3 detailScroll) {
    float h = (p.y - BASE) * INV_SPAN;
    if (h < -0.18 || h > 1.1) return 0.0;

    // Layer 1: Stratus / Cumulus deck with Worley cauliflower erosion (skip upper 36% & clear gaps)
    vec3 q = (p + drift) * (1.0 / 2900.0);
    float deck = 0.0;
    if (h > -0.01 && h < 0.63) {
      vec4 baseN = n4(q);
      if (baseN.a > deckThreshold - 0.28) {
        vec4 detailN = n4(q * 3.1 + detailScroll);
        float shape = baseN.a * 0.68 + detailN.g * 0.22 + detailN.b * 0.10;
        float deckProfile = smoothstep(0.0, 0.06, h) * (1.0 - smoothstep(0.24, 0.62, h));
        deck = clamp((shape - deckThreshold) * 4.4, 0.0, 1.0) * deckProfile;
        // Carve wispy Worley edges
        deck = max(0.0, deck - (1.0 - detailN.g) * 0.24 * (1.0 - cover * 0.45));
      }
    }

    // Layer 2: High fibrous cirrus / storm outflow veil (skip lower 68% where cirrusH == 0)
    float cirrus = 0.0;
    if (h > 0.68 && h < 1.05) {
      float cirrusH = smoothstep(0.68, 0.82, h) * (1.0 - smoothstep(0.88, 1.05, h));
      cirrus = max(0.0, n4(q * vec3(1.6, 4.0, 0.7) + vec3(0.1, 0.0, 0.3)).r - (0.64 - cover * 0.25)) * cirrusH * 0.55;
    }

    // Layer 3: Towering Rotating Supercell Mesocyclone + Wall Cloud + Anvil + Mammatus
    float supercell = 0.0;
    if (storm > 0.001) {
      vec2 d = p.xz - cell;
      float r2 = dot(d, d);
      if (r2 < 8410000.0) { // 2900^2
        float r = sqrt(r2);
        float anvilSpread = smoothstep(0.62, 0.86, h) * 1650.0;
        float rad = mix(840.0, 520.0, smoothstep(0.0, 0.55, h)) + anvilSpread;
        bool inMammBand = h > 0.54 && h < 0.74 && r > 550.0 && r < 2200.0;
        bool inWallBand = p.y < BASE + 95.0 && p.y > BASE - 280.0;
        // Skip trig + 2x 3D noise fetches when clearly outside the supercell column/anvil/wall envelope
        if (r < rad + 520.0 || inMammBand || (inWallBand && r < 680.0)) {
          float swirl = time * rotSpeed + (1.0 - clamp(r * (1.0 / 1800.0), 0.0, 1.0)) * 2.2 - h * 1.6;
          float cs = cos(swirl), sn = sin(swirl);
          vec2 spun = mat2(cs, sn, -sn, cs) * d;
          vec4 cellN = n4(vec3(spun.x, p.y * 0.85, spun.y) * (1.0 / 1050.0));
          vec4 cellFine = n4(vec3(spun.x, p.y * 1.15 - time * 14.0, spun.y) * (1.0 / 380.0));

          // Mesocyclone striated collar bands
          float bands = sin(h * 26.0 - r * 0.008 + cellN.r * 5.0) * 0.5 + 0.5;
          float billow = (cellN.a - 0.46) * 2.2 + (cellFine.g - 0.5) * 0.9 + (bands - 0.5) * 0.35;

          float tower = ((rad - r) * (1.0 / 290.0) + billow * 1.65) * smoothstep(0.0, 0.04, h) * (1.0 - smoothstep(0.86, 1.02, h));

          float mammatus = 0.0;
          if (inMammBand) {
            float mammatusMask = smoothstep(0.54, 0.64, h) * (1.0 - smoothstep(0.66, 0.74, h)) * smoothstep(550.0, 1100.0, r) * (1.0 - smoothstep(1400.0, 2200.0, r));
            mammatus = pow(cellFine.g, 1.8) * mammatusMask * 1.3;
          }

          float wall = 0.0;
          if (inWallBand) {
            float wallRad = 360.0 + stormGreen * 90.0;
            wall = ((wallRad - r) * (1.0 / 105.0) + billow * 1.25)
              * smoothstep(BASE - 280.0, BASE - 165.0, p.y)
              * (1.0 - smoothstep(BASE + 15.0, BASE + 95.0, p.y));
          }

          supercell = max(max(tower, wall), mammatus) * storm;
        }
      }
    }

    return clamp(max(max(deck, cirrus), supercell), 0.0, 1.0);
  }

  // Macro-only optical depth query for sun self-shadowing: 1 fetch per layer (cuts shadow tap cost 50%+)
  float densityShadow(vec3 p, vec3 drift, float deckThreshold, float storm, float rotSpeed) {
    float h = (p.y - BASE) * INV_SPAN;
    if (h < -0.18 || h > 1.05) return 0.0;

    float deck = 0.0;
    if (h > -0.01 && h < 0.63) {
      float baseA = n4((p + drift) * (1.0 / 2900.0)).a;
      float deckProfile = smoothstep(0.0, 0.06, h) * (1.0 - smoothstep(0.24, 0.62, h));
      deck = clamp((baseA - deckThreshold) * 3.8, 0.0, 1.0) * deckProfile;
    }

    float supercell = 0.0;
    if (storm > 0.001) {
      vec2 d = p.xz - cell;
      float r2 = dot(d, d);
      if (r2 < 7840000.0) { // 2800^2
        float r = sqrt(r2);
        float anvilSpread = smoothstep(0.62, 0.86, h) * 1650.0;
        float rad = mix(840.0, 520.0, smoothstep(0.0, 0.55, h)) + anvilSpread;
        if (r < rad + 480.0) {
          float swirl = time * rotSpeed + (1.0 - clamp(r * (1.0 / 1800.0), 0.0, 1.0)) * 2.2 - h * 1.6;
          float cs = cos(swirl), sn = sin(swirl);
          vec2 spun = mat2(cs, sn, -sn, cs) * d;
          float cellA = n4(vec3(spun.x, p.y * 0.85, spun.y) * (1.0 / 1050.0)).a;
          float billow = (cellA - 0.46) * 2.2;
          float tower = ((rad - r) * (1.0 / 290.0) + billow * 1.55) * smoothstep(0.0, 0.04, h) * (1.0 - smoothstep(0.86, 1.02, h));
          supercell = max(0.0, tower) * storm;
        }
      }
    }

    return clamp(max(deck, supercell), 0.0, 1.0);
  }

  void main() {
    vec4 v = invProj * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
    vec3 ray = normalize((camWorld * vec4(v.xyz / v.w, 0.0)).xyz);

    // Immediate sub-horizon early-out skips sky math, sun powers & 3D noise for the entire lower ~45% of sky RT!
    if (ray.y <= 0.0) {
      vec3 gCol = mix(fogColor, fogColor * 0.55, smoothstep(0.0, -0.25, ray.y));
      gl_FragColor = vec4(gCol, 1.0);
      return;
    }

    // Physical atmospheric gradient: horizon matches fogColor identically (seamless even during lightning flashes!)
    vec3 col = mix(fogColor, zenith, pow(ray.y, 0.42));
    // Subtle horizon Mie scattering warm/cool glow around sun azimuth
    float sunCos = dot(ray, sunDir);
    float sunAmt = max(sunCos, 0.0);
    float diskClear = pow(max(0.0, 1.0 - cover), 2.1) * (1.0 - night * 0.92);
    float haloClear = (1.0 - cover * 0.78) * (1.0 - night * 0.85);
    col += sunColor * (pow(sunAmt, 950.0) * 5.0 * diskClear + (pow(sunAmt, 42.0) * 0.26 + pow(sunAmt, 5.0) * 0.07) * haloClear);

    // Night stars & soft moon glow when sky is clear at night
    if (night > 0.2 && ray.y > 0.04) {
      float moon = max(sunCos, 0.0);
      float moonDisk = smoothstep(0.99984, 0.99991, sunCos) * (0.65 + 0.7 * n4(ray * 22.0).r);
      col += vec3(0.75, 0.85, 1.0) * (moonDisk * 1.6 + pow(moon, 900.0) * 0.35 + pow(moon, 18.0) * 0.12) * night * (1.0 - cover * 0.85);
      float clearNight = smoothstep(0.05, 0.35, ray.y) * night * (1.0 - cover * 0.92);
      // Milky Way band
      float bandD = dot(ray, vec3(0.72, -0.34, 0.6)) * 4.5;
      float milky = exp(-bandD * bandD) * smoothstep(0.35, 0.85, n4(ray * 3.0).r * 0.65 + n4(ray * 9.0).b * 0.35);
      col += vec3(0.10, 0.12, 0.19) * milky * clearNight;
      // Round stars with varied size and colour
      vec2 starUv = ray.xz / (ray.y + 0.3) * 150.0;
      float starRnd = hash12(floor(starUv));
      float star = step(0.985 - milky * 0.03, starRnd) * smoothstep(0.42, 0.08, length(fract(starUv) - 0.5));
      vec3 starCol = mix(vec3(1.0, 0.86, 0.7), vec3(0.75, 0.86, 1.0), fract(starRnd * 57.0));
      col += starCol * star * clearNight * (0.3 + 1.5 * fract(starRnd * 131.0)) * (0.8 + 0.2 * sin(time * 2.5 + starRnd * 600.0));
    }

    // Volumetric cloud raymarch with empty-space 2x stepping & horizon-adaptive step LOD
    if (ray.y > 0.01) {
      float near = max(0.0, (BASE - 280.0 - eye.y) / ray.y);
      float far = min((TOP - eye.y) / ray.y, near + 7600.0);
      float horizonLod = mix(0.65, 1.0, smoothstep(0.01, 0.14, ray.y));
      int steps = int(clamp(cloudSteps * horizonLod, 16.0, 60.0));
      float stepLen = (far - near) / float(steps);
      // Subtle damped IGN offset prevents both raymarch banding AND visible half-res checkerboard dots!
      float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      float t = near + stepLen * (0.25 + 0.5 * jitter);

      // Hoist per-fragment cloud invariants outside the raymarch loop
      vec3 drift = vec3(cloudShadowOffset.x * 1.4, 0.0, cloudShadowOffset.y * 1.4);
      float deckThreshold = 0.78 - cover * 0.56;
      float storm = cover > 0.32 ? smoothstep(0.32, 0.78, cover) : 0.0;
      float rotSpeed = 0.075 + stormGreen * 0.05;
      vec3 detailScroll = vec3(time * 0.004, -time * 0.002, 0.0);
      vec3 sunStep1 = sunDir * 145.0;
      vec3 sunStep2 = sunDir * 380.0;
      bool allowSecondTap = cloudSteps >= 28.0 && ray.y > 0.06;

      float through = 1.0;
      vec3 lightSum = vec3(0.0);
      float phase = cloudPhase(sunCos);
      vec3 stormTint = mix(vec3(0.06, 0.075, 0.095), vec3(0.045, 0.082, 0.072), stormGreen);
      vec3 topTint = mix(vec3(0.88, 0.91, 0.95), vec3(0.42, 0.46, 0.50), dark * 0.65) * (1.0 - night * 0.84);
      float ambScale = 1.0 - dark * 0.46;
      vec3 sunLightMul = sunColor * (0.35 + 1.45 * phase) * (1.0 - dark * 0.58) * (1.0 - night * 0.86);
      bool coarse = true;

      for (int i = 0; i < 60; i++) {
        if (t >= far) break;
        vec3 p = eye + ray * t;
        float d = density(p, drift, deckThreshold, storm, rotSpeed, detailScroll);
        if (d > 0.012) {
          if (coarse && t - stepLen > near) {
            // Back-step once from coarse empty-space stride to capture crisp cloud boundary
            t -= stepLen;
            coarse = false;
            p = eye + ray * t;
            d = density(p, drift, deckThreshold, storm, rotSpeed, detailScroll);
          }
          if (d > 0.012) {
            // Macro-only adaptive 1-or-2 tap sun optical depth
            float ds1 = densityShadow(p + sunStep1, drift, deckThreshold, storm, rotSpeed);
            float ds2 = (allowSecondTap && through > 0.24 && ds1 < 0.72)
              ? densityShadow(p + sunStep2, drift, deckThreshold, storm, rotSpeed)
              : ds1 * 0.85;
            float optical = (ds1 * 0.65 + ds2 * 0.35) * 1.8;
            float beer = exp(-optical * 2.2);
            float powder = 1.0 - exp(-d * 3.8);
            float scatter = max(beer * (0.45 + 0.95 * powder), exp(-optical * 0.45) * 0.28);

            float h = clamp((p.y - BASE) * (1.0 / 1450.0), 0.0, 1.0);
            vec3 ambient = mix(stormTint, topTint, smoothstep(0.0, 0.85, h)) * ambScale;
            vec3 sunLit = sunLightMul * scatter * (0.35 + 0.65 * h);
            vec3 c = ambient + sunLit;

            // Internal lightning illumination scattering through the supercell anvil & wall cloud
            if (flash > 0.01) {
              float ld = length(p.xz - flashPos.xz);
              float lAtten = exp(-ld * (1.0 / 1250.0)) * (0.55 + 0.8 * (1.0 - d * 0.5));
              c += vec3(0.68, 0.78, 1.0) * flash * lAtten * 2.8;
            }

            float a = 1.0 - exp(-d * stepLen * 0.0135);
            lightSum += c * a * through;
            through *= 1.0 - a;
            if (through < 0.025) break;
          }
          coarse = false;
          t += stepLen;
        } else {
          coarse = true;
          t += stepLen * 2.0;
        }
      }
      // Aerial perspective blends distant clouds naturally into the horizon haze
      float horizonBlend = smoothstep(0.01, 0.14, ray.y);
      vec3 cloudComp = lightSum + col * through;
      col = mix(col, cloudComp, horizonBlend);
    }

    // Distant rain curtains & virga shafts dropping from the supercell base (skip in clear skies!)
    if (cover > 0.38) {
      vec2 to = cell - eye.xz;
      float distToCell = max(length(to), 1.0);
      vec2 rHoriz = normalize(ray.xz + vec2(1e-5));
      float side = dot(rHoriz, vec2(-to.y, to.x) / distToCell);
      float ahead = smoothstep(-0.05, 0.25, dot(rHoriz, to / distToCell));
      if (ahead > 0.001 && abs(side) < 0.38) {
        float streak = n4(vec3(side * 10.0 + ray.y * 2.4, ray.y * 0.35 - time * 0.04, time * 0.02)).r;
        float shaft = ahead
          * smoothstep(0.38, 0.04, abs(side))
          * smoothstep(BASE / distToCell, -0.02, ray.y)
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
  const target = new THREE.WebGLRenderTarget(4, 4, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });

  const uniforms = {
    ...weather.env,
    noise: { value: noiseTex },
    eye: { value: new THREE.Vector3() },
    cell: { value: new THREE.Vector2() },
    invProj: { value: new THREE.Matrix4() },
    camWorld: { value: new THREE.Matrix4() },
    cloudSteps: { value: 44 },
  };

  const scene = new THREE.Scene();
  const flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  scene.add(
    new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({
        uniforms,
        fragmentShader: skyFragment,
        depthTest: false,
        depthWrite: false,
        vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      }),
    ),
  );

  const cell = new THREE.Vector2(900, 2800);
  const size = new THREE.Vector2();
  const lastCamQuat = new THREE.Quaternion();
  let cloudScale = 0.5;
  let maxSkyPixels = 589824; // 1024x576 volumetric sky ceiling
  let lowQuality = false;
  let frameTick = 0;
  let renderedOnce = false;

  function applyQuality(profile: QualityProfile): void {
    // Cap scale & area so Cinematic/1440p/4K never wastes >1M volumetric sky pixels (bilinear clouds + crisp stars)
    cloudScale = Math.min(profile.cloudScale, 0.56);
    maxSkyPixels = profile.level >= 3 ? 589824 : profile.level === 2 ? 480000 : 320000;
    lowQuality = profile.level === 0;
    // Diminishing step curve above 44 (paired with 2x empty-space stepping gives denser cloud sampling with ~40% fewer steps)
    const rawSteps = profile.cloudSteps;
    uniforms.cloudSteps.value = rawSteps <= 44 ? rawSteps : Math.round(44 + (rawSteps - 44) * 0.45);
    renderedOnce = false;
  }

  function render(camera: THREE.PerspectiveCamera, origin: { x: number; z: number }, dt: number): void {
    renderer.getSize(size);
    const rawW = size.x * cloudScale;
    const rawH = size.y * cloudScale;
    const area = Math.max(1, rawW * rawH);
    const areaScale = area > maxSkyPixels ? Math.sqrt(maxSkyPixels / area) : 1.0;
    const w = Math.max(64, Math.floor(rawW * areaScale));
    const h = Math.max(64, Math.floor(rawH * areaScale));
    let resized = false;
    if (target.width !== w || target.height !== h) {
      target.setSize(w, h);
      resized = true;
    }

    camera.updateMatrixWorld();

    cell.x += 6 * dt;
    cell.y += 2 * dt;
    const wx = camera.position.x + origin.x;
    const wz = camera.position.z + origin.z;
    if (Math.hypot(cell.x - wx, cell.y - wz) > 7000) cell.set(wx - 1800, wz + 2800);
    uniforms.cell.value.set(cell.x - origin.x, cell.y - origin.z);

    // On Low quality, render volumetric sky every 2nd frame while camera orientation is steady (no pan lag!)
    frameTick++;
    if (
      lowQuality &&
      renderedOnce &&
      !resized &&
      (frameTick & 1) === 1 &&
      weather.env.flash.value < 0.05 &&
      Math.abs(lastCamQuat.dot(camera.quaternion)) > 0.99992
    ) {
      return;
    }
    lastCamQuat.copy(camera.quaternion);
    renderedOnce = true;

    uniforms.invProj.value.copy(camera.projectionMatrixInverse);
    uniforms.camWorld.value.copy(camera.matrixWorld);
    uniforms.eye.value.copy(camera.position);

    const prevRT = renderer.getRenderTarget();
    renderer.setRenderTarget(target);
    renderer.render(scene, flat);
    renderer.setRenderTarget(prevRT);
  }

  return {
    render,
    applyQuality,
    follow: (x: number, z: number) => cell.set(x, z),
    texture: target.texture,
    cell: uniforms.cell.value,
    noiseTex,
  };
}
