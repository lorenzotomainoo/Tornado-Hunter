import * as THREE from 'three';
import { getTerrainPBRArray } from './AssetManager';
import { SKY } from './WeatherSystem';

export { SKY };

export function createTerrainMaterial(env: Record<string, THREE.IUniform>): THREE.MeshStandardMaterial {
  const terrainArr = getTerrainPBRArray();

  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 1.0,
    metalness: 0.0,
    side: THREE.FrontSide,
    envMapIntensity: 1.05,
  });

  // Only 3 sampler2DArray uniforms (+ track + trail = 5 custom samplers, total <= 8 with shadows & IBL!)
  const extraUniforms: Record<string, THREE.IUniform> = {
    ...env,
    tTerrainDiff: { value: terrainArr.diff },
    tTerrainNor: { value: terrainArr.nor },
    tTerrainArm: { value: terrainArr.arm },
  };

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, extraUniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        /* glsl */ `
        #include <common>
        attribute vec3 color;
        attribute vec3 road;
        uniform vec2 originMod, cloudShadowOffset;
        uniform float cover;
        varying vec3 vFieldColor;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        varying vec3 vRoad;
        varying float vCloudShadow;

        float terrainHashV(vec2 p) {
          vec3 p3 = fract(vec3(p.xyx) * 0.1031);
          p3 += dot(p3, p3.yzx + 33.33);
          return fract((p3.x + p3.y) * p3.z);
        }

        float terrainNoiseV(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(terrainHashV(i), terrainHashV(i + vec2(1.0, 0.0)), u.x),
            mix(terrainHashV(i + vec2(0.0, 1.0)), terrainHashV(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }
        `,
      )
      .replace(
        '#include <worldpos_vertex>',
        /* glsl */ `
        #include <worldpos_vertex>
        vec4 wpTerrain = modelMatrix * vec4(transformed, 1.0);
        vWorldPos = wpTerrain.xyz;
        vWorldNorm = normalize(mat3(modelMatrix) * objectNormal);
        vFieldColor = color;
        vRoad = road;
        // Cloud shadow wavelength is ~1818m vs 2-8m terrain vertices -> per-vertex is visually identical and saves 8 hashes/pixel
        if (cover > 0.01) {
          vec2 cUv = (wpTerrain.xz + originMod + cloudShadowOffset) * 0.00055;
          float cShadowN = terrainNoiseV(cUv) * 0.6 + terrainNoiseV(cUv * 2.3 + vec2(3.1, -1.7)) * 0.4;
          vCloudShadow = 1.0 - smoothstep(0.42, 0.74, cShadowN) * cover * 0.52;
        } else {
          vCloudShadow = 1.0;
        }
        `,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `
        #include <common>
        uniform highp sampler2DArray tTerrainDiff;
        uniform highp sampler2DArray tTerrainNor;
        uniform highp sampler2DArray tTerrainArm;
        uniform sampler2D track;
        uniform sampler2D trail;
        uniform vec2 originMod;
        uniform vec3 sky, fogColor, sunDir, zenith, sunColor;
        uniform float wet, time, fogDensity, cover, rain, flash;

        varying vec3 vFieldColor;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        varying vec3 vRoad;
        varying float vCloudShadow;

        // Pure FMA/fract ALU hash (replaces transcendental sin() hash across all terrain noise octaves)
        float terrainHash(vec2 p) {
          vec3 p3 = fract(vec3(p.xyx) * 0.1031);
          p3 += dot(p3, p3.yzx + 33.33);
          return fract((p3.x + p3.y) * p3.z);
        }

        float terrainNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(terrainHash(i), terrainHash(i + vec2(1.0, 0.0)), u.x),
            mix(terrainHash(i + vec2(0.0, 1.0)), terrainHash(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }

        // Dual-frequency rotated anti-tiling sample over Texture2DArray layers (0=asphalt, 1=mud, 2=soil, 3=grass)
        // Uses explicit uniform-flow screen derivatives (textureGrad) to eliminate mip-level glitches & HLSL X4000 warnings at road edges
        vec3 sampleLayerGrad(vec2 uv, vec2 dUvX, vec2 dUvY, float layer, float blendMask, bool dualTap) {
          vec3 col = textureGrad(tTerrainDiff, vec3(uv, layer), dUvX, dUvY).rgb;
          if (dualTap) {
            mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
            vec2 uv2 = rot * (uv * 0.41 + vec2(13.7, 7.3));
            vec3 b = textureGrad(tTerrainDiff, vec3(uv2, layer), rot * (dUvX * 0.41), rot * (dUvY * 0.41)).rgb;
            col = mix(col, b, blendMask);
          }
          return col;
        }

        vec3 decodeNorm(vec3 n) {
          return n * 2.0 - 1.0;
        }
        `,
      )
      .replace(
        '#include <map_fragment>',
        /* glsl */ `
        vec2 wp = vWorldPos.xz + originMod;
        // Precompute ALL screen-space derivatives in uniform top-level flow (zero non-uniform quad-boundary dark blocks on road edges!)
        vec2 dWpX = dFdx(wp);
        vec2 dWpY = dFdy(wp);
        float roadEdgeFw = max(fwidth(vRoad.x), 0.025);
        float roadCenterFw = max(fwidth(vRoad.z), 0.03);
        float dRoadZX = dFdx(vRoad.z);
        float dRoadZY = dFdy(vRoad.z);

        float distCam = length(cameraPosition - vWorldPos);
        float detailFade = 1.0 - smoothstep(20.0, 86.0, distCam);
        bool needDetailNorm = distCam < 88.0;
        bool needArm = distCam < 110.0;
        bool needFieldAntiTile = distCam < 260.0;
        bool needRoadAntiTile = distCam < 95.0;

        vec2 wpRot = mat2(0.8, -0.6, 0.6, 0.8) * wp;
        float macro1 = terrainNoise(wp * 0.017);
        float macro2 = terrainNoise(wpRot * 0.071 + vec2(4.2, -9.1));
        float antiTileBlend = smoothstep(0.2, 0.8, macro1 * 0.65 + macro2 * 0.35);

        float asphMask = 1.0 - smoothstep(-0.14, 0.14, vRoad.x);
        float dirtMask = 1.0 - smoothstep(-0.22, 0.28, vRoad.y);
        float onRoad = max(asphMask, dirtMask);

        // Toroidal 256m RG trail texture: .r = wheel tracks / flattened wheat, .g = tractor plowed furrows.
        // Fade completes by 106m from camera (< 128m toroidal half-window even with 18m chase-cam offset -> zero wraparound!).
        // Organic UV warp within 85m breaks up 0.5m binary wheel-track texels; textureLod avoids non-uniform mip warnings.
        vec2 trailRG = vec2(0.0);
        if (distCam < 106.0) {
          float trailFade = 1.0 - smoothstep(82.0, 106.0, distCam);
          vec2 trailWp = wp;
          if (distCam < 85.0) {
            float warpAmt = (1.0 - smoothstep(55.0, 85.0, distCam)) * 0.24;
            trailWp += vec2(
              terrainNoise(wpRot * 1.9 + vec2(3.7, 1.9)) - 0.5,
              terrainNoise(wpRot * 1.9 + vec2(-5.3, 8.1)) - 0.5
            ) * warpAmt;
          }
          trailRG = textureLod(trail, trailWp / 256.0, 0.0).rg * trailFade;
        }
        float trackOrganic = 0.0;
        float wheelTrack = 0.0;
        if (trailRG.r > 0.005) {
          trackOrganic = terrainNoise(wpRot * 1.35 + vec2(2.1, -6.4));
          wheelTrack = smoothstep(0.14, 0.84, trailRG.r + (trackOrganic - 0.5) * 0.22);
        }
        float offRoadShoulder = smoothstep(0.20, 1.35, min(vRoad.x, vRoad.y));
        float plowedFurrow = trailRG.g > 0.02
          ? smoothstep(0.04, 0.42, trailRG.g) * offRoadShoulder * (1.0 - onRoad)
          : 0.0;
        float scour = textureLod(track, wp / 2048.0, 0.0).r * (1.0 - asphMask * 0.85);
        float slopeMask = smoothstep(0.955, 0.84, vWorldNorm.y);

        vec3 groundAlbedo = vec3(0.0);
        vec3 groundArm = vec3(0.85, 0.85, 0.0);
        vec3 groundNor = vec3(0.0, 0.0, 1.0);
        vec3 soilDiff = vec3(0.0);
        vec3 soilArm = vec3(0.86, 0.88, 0.0);
        vec3 soilNor = vec3(0.0, 0.0, 1.0);

        // Layer 2 (soil) & Layer 3 (grass) skipped completely on solid asphalt interior
        if (asphMask < 0.999) {
          vec2 uvSoil = wp * 0.22;
          vec2 dSoilX = dWpX * 0.22;
          vec2 dSoilY = dWpY * 0.22;
          soilDiff = sampleLayerGrad(uvSoil, dSoilX, dSoilY, 2.0, antiTileBlend, needFieldAntiTile);
          if (needArm) soilArm = textureGrad(tTerrainArm, vec3(uvSoil, 2.0), dSoilX, dSoilY).rgb;
          if (needDetailNorm) soilNor = decodeNorm(textureGrad(tTerrainNor, vec3(uvSoil, 2.0), dSoilX, dSoilY).rgb);

          float plowedMask = smoothstep(0.32, 0.18, vFieldColor.r + vFieldColor.g);
          float grassMix = (1.0 - plowedMask) * (1.0 - slopeMask * 0.78) * (0.45 + 0.4 * macro2);
          float nearestRoad = min(vRoad.x, vRoad.y);
          float vergeMask = 1.0 - smoothstep(0.35, 3.4 + (macro2 - 0.5) * 1.1, nearestRoad);

          vec3 fieldTint = mix(vFieldColor * 1.45, vec3(1.0), 0.35);
          // Skip all 4 grass texture taps on pure plowed fields and solid dirt roads!
          if (dirtMask < 0.999 && (grassMix > 0.005 || vergeMask > 0.005)) {
            vec2 uvGrass = wp * 0.16;
            vec2 dGrassX = dWpX * 0.16;
            vec2 dGrassY = dWpY * 0.16;
            vec3 grassDiff = sampleLayerGrad(uvGrass, dGrassX, dGrassY, 3.0, antiTileBlend, needFieldAntiTile);
            vec3 grassArm = needArm ? textureGrad(tTerrainArm, vec3(uvGrass, 3.0), dGrassX, dGrassY).rgb : vec3(0.88, 0.86, 0.0);
            vec3 grassNor = needDetailNorm ? decodeNorm(textureGrad(tTerrainNor, vec3(uvGrass, 3.0), dGrassX, dGrassY).rgb) : vec3(0.0, 0.0, 1.0);

            groundAlbedo = mix(soilDiff * fieldTint, grassDiff * fieldTint, grassMix);
            groundAlbedo *= 0.82 + 0.34 * macro1;
            groundArm = mix(soilArm, grassArm, grassMix);
            groundNor = mix(soilNor, grassNor, grassMix);

            if (vergeMask > 0.001) {
              vec3 vergeAlbedo = mix(grassDiff * vec3(0.76, 0.73, 0.47), soilDiff * 0.88, 0.38 + slopeMask * 0.35);
              groundAlbedo = mix(groundAlbedo, vergeAlbedo, vergeMask * 0.76);
              groundArm = mix(groundArm, soilArm, vergeMask * 0.45);
              groundNor = mix(groundNor, soilNor, vergeMask * 0.45);
            }
          } else {
            groundAlbedo = soilDiff * fieldTint * (0.82 + 0.34 * macro1);
            groundArm = soilArm;
            groundNor = soilNor;
          }
        }

        // Layer 1 (mud) strictly when dirtMask, off-asphalt wheel tracks, tractor plowed furrows, or tornado scour are active
        float ruts = 0.0;
        vec3 mudDiff = vec3(0.0);
        vec3 mudArm = vec3(0.8, 0.8, 0.0);
        vec3 mudNor = vec3(0.0, 0.0, 1.0);
        bool needMud = (asphMask < 0.999 && ((dirtMask > 0.001) || (wheelTrack > 0.005) || (plowedFurrow > 0.005))) || (scour > 0.005);
        if (needMud) {
          vec2 uvMud = wp * 0.28;
          vec2 dMudX = dWpX * 0.28;
          vec2 dMudY = dWpY * 0.28;
          mudDiff = sampleLayerGrad(uvMud, dMudX, dMudY, 1.0, antiTileBlend, needRoadAntiTile);
          if (needArm) mudArm = textureGrad(tTerrainArm, vec3(uvMud, 1.0), dMudX, dMudY).rgb;
          if (needDetailNorm) mudNor = decodeNorm(textureGrad(tTerrainNor, vec3(uvMud, 1.0), dMudX, dMudY).rgb);

          if (dirtMask > 0.001 && asphMask < 0.999) {
            ruts = 1.0 - smoothstep(0.22, 0.78, abs(vRoad.y + 1.95));
            vec3 dirtCol = mix(soilDiff * 0.85, mudDiff * 0.72, 0.35 + ruts * 0.5 + wet * 0.35);
            dirtCol *= 1.0 - 0.22 * ruts;
            vec3 dirtArm = mix(soilArm, mudArm, 0.45 + ruts * 0.45);
            vec3 dirtNor = mix(soilNor, mudNor, 0.5 + ruts * 0.4);

            groundAlbedo = mix(groundAlbedo, dirtCol, dirtMask);
            groundArm = mix(groundArm, dirtArm, dirtMask);
            groundNor = mix(groundNor, dirtNor, dirtMask);
          }
        }

        // Layer 0 (asphalt) strictly where asphMask > 0 (eliminates 4 wasted taps + wear noise + gradient sqrt/div on 95% of pixels!)
        if (asphMask > 0.001) {
          vec2 uvAsph = wp * 0.24;
          vec2 dAsphX = dWpX * 0.24;
          vec2 dAsphY = dWpY * 0.24;
          vec3 asphDiff = sampleLayerGrad(uvAsph, dAsphX, dAsphY, 0.0, antiTileBlend * 0.65, needRoadAntiTile);
          vec3 asphArm = needArm ? textureGrad(tTerrainArm, vec3(uvAsph, 0.0), dAsphX, dAsphY).rgb : vec3(0.84, 0.78, 0.0);
          vec3 asphNor = needDetailNorm ? decodeNorm(textureGrad(tTerrainNor, vec3(uvAsph, 0.0), dAsphX, dAsphY).rgb) : vec3(0.0, 0.0, 1.0);

          float edgeLine = (1.0 - smoothstep(0.055, 0.055 + roadEdgeFw, abs(vRoad.x + 0.36))) * smoothstep(0.20, 0.65, macro2 + 0.35);
          // Signed centerline coordinate vRoad.z crosses 0.0 cleanly along roads; reject intersection sentinel jumps via precomputed uniform gradient!
          float centerDist = abs(vRoad.z);
          float roadCenterGradX = abs(dRoadZX) / max(length(dWpX), 1e-4);
          float roadCenterGradY = abs(dRoadZY) / max(length(dWpY), 1e-4);
          float validCenter = 1.0 - smoothstep(1.65, 2.35, max(roadCenterGradX, roadCenterGradY));
          float dashPhase = fract((wp.x + wp.y) * 0.095);
          float dashMask = smoothstep(0.38, 0.41, dashPhase) * (1.0 - smoothstep(0.95, 0.98, dashPhase));
          // Authentic crisp yellow rural highway center line (cleanly paused at ALL 4-way, T-junction & dead-end intersections, zero T-bars!)
          float centerLine = (1.0 - smoothstep(0.085, 0.085 + roadCenterFw, centerDist)) * dashMask * validCenter * step(0.5, -vRoad.x) * step(centerDist, 2.5);
          vec3 asphCol = asphDiff * (0.48 + 0.16 * macro1);
          // Organic rotated multi-frequency asphalt weathering & subtle lane wear (zero axis-aligned dark square patches!)
          if (distCam < 120.0) {
            float asphDetFade = 1.0 - smoothstep(80.0, 120.0, distCam);
            float wearN = terrainNoise(wpRot * 0.14 + vec2(5.1, -2.7)) * 0.6 + terrainNoise(wp * 0.43 + vec2(-3.4, 7.2)) * 0.4;
            float patchM = smoothstep(0.46, 0.84, wearN);
            float oil = smoothstep(0.58, 0.88, terrainNoise(wpRot * 0.95 + vec2(1.7, 4.3))) * smoothstep(0.45, 0.82, macro2);
            float laneTrack = (1.0 - smoothstep(0.35, 1.15, abs(centerDist - 1.75))) * smoothstep(0.35, 1.2, -vRoad.x);
            asphCol *= 1.0 - (patchM * 0.11 + oil * 0.14 + laneTrack * 0.08) * asphDetFade;
          }
          asphCol = mix(asphCol, vec3(0.72, 0.70, 0.62), edgeLine * 0.78);
          asphCol = mix(asphCol, vec3(0.88, 0.66, 0.14), centerLine * 0.88);

          groundAlbedo = mix(groundAlbedo, asphCol, asphMask);
          groundArm = mix(groundArm, asphArm, asphMask);
          groundNor = mix(groundNor, asphNor, asphMask);
        }

        // Dynamic tractor plowed furrows (trail.g > 0.02): true tractor-aligned parallel earth ridges reconstructed from trail.g!
        if (plowedFurrow > 0.005) {
          vec2 fUv = wp / 256.0;
          float fEps = 0.24 / 256.0;
          float gC = textureLod(trail, fUv, 0.0).g;
          float gXp = textureLod(trail, fUv + vec2(fEps, 0.0), 0.0).g;
          float gXm = textureLod(trail, fUv - vec2(fEps, 0.0), 0.0).g;
          float gZp = textureLod(trail, fUv + vec2(0.0, fEps), 0.0).g;
          float gZm = textureLod(trail, fUv - vec2(0.0, fEps), 0.0).g;
          // trail.g encodes parallel tractor plow crests (1.0) vs troughs (0.67) perpendicular to exact tractor heading
          float ridge = clamp((gC - 0.66) * 2.95, 0.0, 1.0) * 2.0 - 1.0;
          vec2 ridgeGrad = vec2(gXp - gXm, gZp - gZm) * 2.4;
          float clod = 0.85 + 0.28 * terrainNoise(wpRot * 3.1 + vec2(4.7, -2.9));
          vec3 tilledCol = mix(soilDiff * vec3(0.52, 0.40, 0.28), mudDiff * vec3(0.48, 0.36, 0.25), 0.48 + wet * 0.34);
          tilledCol *= (0.80 + 0.22 * ridge) * clod;
          vec3 tilledArm = vec3(clamp(0.68 + 0.16 * ridge, 0.46, 0.92), clamp(0.88 - wet * 0.26, 0.42, 0.95), 0.0);
          vec3 tilledNor = normalize(mix(mudNor, normalize(vec3(-ridgeGrad.x, -ridgeGrad.y, 0.78)), 0.78));
          groundAlbedo = mix(groundAlbedo, tilledCol, plowedFurrow * 0.92);
          groundArm = mix(groundArm, tilledArm, plowedFurrow * 0.82);
          groundNor = mix(groundNor, tilledNor, plowedFurrow * 0.86);
        }

        if (wheelTrack > 0.005) {
          // Fade mud tracks smoothly away from the immediate asphalt edge so approaching shoulders never produces dark mud squares
          float asphShoulderFade = smoothstep(0.18, 0.90, vRoad.x);
          float mudTrackAmt = wheelTrack * asphShoulderFade * (1.0 - asphMask) * (0.42 + 0.40 * wet);
          groundAlbedo = mix(groundAlbedo, mudDiff * 0.60, mudTrackAmt * 0.58);
          groundArm = mix(groundArm, vec3(0.62, 0.52, 0.0), mudTrackAmt * 0.5);
          groundNor = mix(groundNor, vec3(mudNor.xy * 1.15, mudNor.z), mudTrackAmt * 0.5);
        }

        if (scour > 0.005) {
          groundAlbedo = mix(groundAlbedo, mudDiff * 0.42, scour * 0.82);
          groundArm = mix(groundArm, mudArm, scour * 0.75);
          groundNor = mix(groundNor, mudNor, scour * 0.7);
        }

        // Surface life and detail. Fine patterns fade with distance so they never turn into grain.
        float nearFade = 1.0 - smoothstep(12.0, 40.0, distCam);
        float offRoad = 1.0 - onRoad;
        float grassy = offRoad * (1.0 - smoothstep(0.0, 0.5, slopeMask));

        // Wind gusts sweeping over nearby/mid fields and verges
        if (grassy > 0.005 && distCam < 240.0) {
          float gustFade = 1.0 - smoothstep(180.0, 240.0, distCam);
          float gust = terrainNoise(wp * 0.045 - vec2(time * 0.32, time * 0.11));
          groundAlbedo *= 1.0 + (smoothstep(0.45, 0.85, gust) - 0.35) * 0.26 * grassy * gustFade;
        }

        if (nearFade > 0.001) {
          // Subtle rotated gravel grain strictly on dirt tracks and road verges (zero axis-aligned dark blotches!)
          float stony = max(dirtMask, 1.0 - smoothstep(0.4, 3.0, min(vRoad.x, vRoad.y))) * (1.0 - asphMask);
          if (stony > 0.005) {
            float g1 = terrainNoise(wpRot * 6.5 + vec2(1.7, -3.1));
            float g2 = terrainNoise(wp * 11.3 + vec2(-4.2, 2.5));
            float gravel = smoothstep(0.42, 0.84, g1 * 0.6 + g2 * 0.4);
            groundAlbedo *= 1.0 + (gravel - 0.35) * stony * nearFade * 0.14;
          }

          // Sun-baked cracks strictly in dry off-road soil
          float dryPatch = smoothstep(0.55, 0.78, macro2) * offRoad * (1.0 - smoothstep(0.05, 0.4, wet));
          if (dryPatch > 0.005) {
            float crack = 1.0 - smoothstep(0.02, 0.09, abs(terrainNoise(wpRot * 1.7) - 0.5));
            groundAlbedo *= 1.0 - crack * dryPatch * nearFade * 0.26;
          }
        }

        // Subtle organic tyre compression on soft off-road soil & wet asphalt darkening (zero checkerboard tread squares!)
        if (wheelTrack > 0.005) {
          if (nearFade > 0.001 && offRoad > 0.005) {
            float soilPress = smoothstep(0.35, 0.78, terrainNoise(wpRot * 5.2 + vec2(trackOrganic * 1.5, -trackOrganic)));
            groundAlbedo *= 1.0 - wheelTrack * offRoad * smoothstep(0.25, 1.0, vRoad.x) * nearFade * soilPress * 0.14;
          }
          groundAlbedo *= 1.0 - wheelTrack * asphMask * wet * 0.22;
        }

        float soakDark = 1.0 - wet * (0.28 + 0.22 * (1.0 - asphMask) + 0.16 * asphMask);
        groundAlbedo *= soakDark;

        float tAO = clamp(groundArm.r, 0.35, 1.0);
        float baseRough = clamp(groundArm.g, 0.34, 0.98);
        // Realistic wet roughness floor prevents blinding single-pixel specular blowouts on wet roads & puddles
        float wetRough = mix(baseRough, mix(0.34, 0.22, asphMask), wet * 0.76);
        float puddleMask = 0.0;
        vec3 puddleNormal = vec3(0.0, 0.0, 1.0);

        if (wet > 0.05 && distCam < 105.0) {
          float puddleDistFade = 1.0 - smoothstep(75.0, 105.0, distCam);
          float puddleNoise = terrainNoise(wp * 0.19 + vec2(macro1 * 1.4, -macro2 * 1.4)) * 0.65 + terrainNoise(wp * 0.52) * 0.35;
          float puddleBias = onRoad * 0.16 + ruts * 0.22 + wheelTrack * 0.12 - slopeMask * 0.45;
          puddleMask = smoothstep(0.67 - wet * 0.22 - puddleBias, 0.78 - wet * 0.16 - puddleBias, puddleNoise)
            * smoothstep(0.15, 0.65, wet) * puddleDistFade;
          groundAlbedo = mix(groundAlbedo, groundAlbedo * 0.70, puddleMask);

          if (puddleMask > 0.02 && rain > 0.04 && distCam < 52.0) {
            float rippleFade = 1.0 - smoothstep(32.0, 52.0, distCam);
            vec2 rg = wp * 2.6;
            vec2 rid = floor(rg);
            vec2 ruv = fract(rg) - 0.5;
            float rSeed = terrainHash(rid);
            float age = fract(time * 1.55 + rSeed);
            vec2 center = (vec2(terrainHash(rid + 17.3), terrainHash(rid + 41.9)) - 0.5) * 0.42;
            vec2 dvec = ruv - center;
            float dlen = length(dvec) + 1e-4;
            float ring = sin((dlen - age * 0.46) * 42.0) * exp(-abs(dlen - age * 0.46) * 26.0) * (1.0 - age) * rain * rippleFade;
            puddleNormal = normalize(vec3((dvec / dlen) * ring * 0.42, 1.0));
          }
        }

        float tRoughness = mix(wetRough, 0.13, puddleMask);

        vec3 geomN = normalize(vWorldNorm);
        vec3 tWorldNormal = geomN;
        float furrowNormFade = plowedFurrow * 0.85 * (1.0 - smoothstep(65.0, 102.0, distCam));
        float normStrength = max(0.65 * detailFade, furrowNormFade);
        if (normStrength > 0.001 || puddleMask > 0.001) {
          vec3 scaledGroundNor = vec3(groundNor.xy * normStrength, max(0.2, groundNor.z));
          vec3 nPerturb = mix(scaledGroundNor, puddleNormal, puddleMask);
          vec3 tangent = normalize(vec3(1.0, 0.0, 0.0) - geomN * geomN.x);
          vec3 bitangent = cross(geomN, tangent);
          tWorldNormal = normalize(tangent * nPerturb.x + bitangent * (-nPerturb.y) + geomN * max(0.2, nPerturb.z));
          if (puddleMask > 0.001) {
            tWorldNormal = normalize(mix(tWorldNormal, normalize(vec3(puddleNormal.x * 0.5, 1.0, puddleNormal.y * 0.5)), puddleMask * 0.88));
          }
        }

        groundAlbedo *= mix(vCloudShadow, 1.0, clamp(flash * 0.85, 0.0, 1.0));

        diffuseColor.rgb = groundAlbedo;
        `,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        /* glsl */ `
        float roughnessFactor = tRoughness;
        `,
      )
      .replace(
        '#include <normal_fragment_maps>',
        /* glsl */ `
        normal = normalize((viewMatrix * vec4(tWorldNormal, 0.0)).xyz);
        `,
      )
      .replace(
        '#include <aomap_fragment>',
        /* glsl */ `
        reflectedLight.indirectDiffuse *= tAO;
        reflectedLight.indirectSpecular *= mix(1.0, tAO, 0.55);
        `,
      )
      .replace(
        '#include <fog_fragment>',
        /* glsl */ `
        // Fresnel sky reflection on nearby puddles and wet asphalt (clean smooth fade out by 120m)
        if (wet > 0.03) {
          float wetRefl = max(puddleMask, wet * asphMask * 0.35 * (1.0 - smoothstep(80.0, 120.0, distCam)));
          if (wetRefl > 0.01) {
            vec3 V = normalize(cameraPosition - vWorldPos);
            vec3 R = reflect(-V, tWorldNormal);
            R.y = max(abs(R.y), 1e-4);
            float f1 = 1.0 - clamp(dot(V, tWorldNormal), 0.0, 1.0);
            float f2 = f1 * f1;
            float fres = 0.03 + 0.97 * f2 * f2 * f1;
            vec3 refl = mix(sky, zenith, pow(R.y, 0.42));
            if (cover > 0.01) {
              float cl = terrainNoise(R.xz / (R.y + 0.15) * 2.2 + time * 0.03);
              refl = mix(refl, fogColor * 0.55, smoothstep(0.35, 0.75, cl) * cover);
            }
            float sunAlign = max(dot(R, sunDir), 0.0);
            if (sunAlign > 0.95 && cover < 0.99) {
              refl += sunColor * pow(sunAlign, 600.0) * 4.0 * (1.0 - cover);
            }
            refl += vec3(0.6, 0.7, 1.0) * flash;
            gl_FragColor.rgb = mix(gl_FragColor.rgb, refl, clamp(fres * wetRefl, 0.0, 0.85));
          }
        }

        float heightAtten = exp(-max(vWorldPos.y + 4.0, 0.0) * 0.015);
        float fd = distCam * fogDensity;
        float fogFactor = 1.0 - exp(-(fd * sqrt(fd)) * mix(0.85, 1.15, heightAtten));
        fogFactor = clamp(fogFactor, 0.0, 1.0);
        gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, fogFactor);
        `,
      );
  };

  mat.customProgramCacheKey = () => 'steppa-pbr-terrain-array-v9';
  return mat;
}
