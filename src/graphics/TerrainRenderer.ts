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
        vec3 sampleLayerOpt(vec2 uv, float layer, float blendMask, bool dualTap) {
          vec3 col = texture(tTerrainDiff, vec3(uv, layer)).rgb;
          if (dualTap) {
            vec2 uv2 = mat2(0.8, -0.6, 0.6, 0.8) * (uv * 0.41 + vec2(13.7, 7.3));
            vec3 b = texture(tTerrainDiff, vec3(uv2, layer)).rgb;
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
        float distCam = length(cameraPosition - vWorldPos);
        float detailFade = 1.0 - smoothstep(20.0, 86.0, distCam);
        bool needDetailNorm = distCam < 88.0;
        bool needArm = distCam < 110.0;
        bool needFieldAntiTile = distCam < 260.0;
        bool needRoadAntiTile = distCam < 95.0;

        float macro1 = terrainNoise(wp * 0.017);
        float macro2 = terrainNoise(wp * 0.071 + vec2(4.2, -9.1));
        float antiTileBlend = smoothstep(0.2, 0.8, macro1 * 0.65 + macro2 * 0.35);

        vec2 uvAsph = wp * 0.24;
        vec2 uvMud = wp * 0.28;
        vec2 uvSoil = wp * 0.22;
        vec2 uvGrass = wp * 0.16;

        float asphMask = 1.0 - smoothstep(-0.14, 0.14, vRoad.x);
        float dirtMask = 1.0 - smoothstep(-0.22, 0.28, vRoad.y);
        // Gate toroidal 256m trail lookup to valid range (saves 1 texture fetch on distant terrain & prevents wraparound)
        float wheelTrack = distCam < 120.0
          ? texture2D(trail, vWorldPos.xz / 256.0).r * (1.0 - smoothstep(100.0, 120.0, distCam))
          : 0.0;
        float scour = texture2D(track, wp / 2048.0).r * (1.0 - asphMask * 0.85);
        float slopeMask = smoothstep(0.965, 0.86, vWorldNorm.y);

        vec3 groundAlbedo = vec3(0.0);
        vec3 groundArm = vec3(0.85, 0.85, 0.0);
        vec3 groundNor = vec3(0.0, 0.0, 1.0);
        vec3 soilDiff = vec3(0.0);
        vec3 soilArm = vec3(0.86, 0.88, 0.0);
        vec3 soilNor = vec3(0.0, 0.0, 1.0);

        // Layer 2 (soil) & Layer 3 (grass) skipped completely on solid asphalt interior
        if (asphMask < 0.999) {
          soilDiff = sampleLayerOpt(uvSoil, 2.0, antiTileBlend, needFieldAntiTile);
          if (needArm) soilArm = texture(tTerrainArm, vec3(uvSoil, 2.0)).rgb;
          if (needDetailNorm) soilNor = decodeNorm(texture(tTerrainNor, vec3(uvSoil, 2.0)).rgb);

          float plowedMask = smoothstep(0.32, 0.18, vFieldColor.r + vFieldColor.g);
          float grassMix = (1.0 - plowedMask) * (1.0 - slopeMask * 0.85) * (0.45 + 0.4 * macro2);
          float nearestRoad = min(vRoad.x, vRoad.y);
          float vergeMask = 1.0 - smoothstep(0.6, 3.2, nearestRoad);

          vec3 fieldTint = mix(vFieldColor * 1.45, vec3(1.0), 0.35);
          // Skip all 4 grass texture taps on pure plowed fields and solid dirt roads!
          if (dirtMask < 0.999 && (grassMix > 0.005 || vergeMask > 0.005)) {
            vec3 grassDiff = sampleLayerOpt(uvGrass, 3.0, antiTileBlend, needFieldAntiTile);
            vec3 grassArm = needArm ? texture(tTerrainArm, vec3(uvGrass, 3.0)).rgb : vec3(0.88, 0.86, 0.0);
            vec3 grassNor = needDetailNorm ? decodeNorm(texture(tTerrainNor, vec3(uvGrass, 3.0)).rgb) : vec3(0.0, 0.0, 1.0);

            groundAlbedo = mix(soilDiff * fieldTint, grassDiff * fieldTint, grassMix);
            groundAlbedo *= 0.82 + 0.34 * macro1;
            groundArm = mix(soilArm, grassArm, grassMix);
            groundNor = mix(soilNor, grassNor, grassMix);

            if (vergeMask > 0.001) {
              vec3 vergeAlbedo = mix(grassDiff * vec3(0.75, 0.72, 0.45), soilDiff * 0.85, 0.42 + slopeMask * 0.45);
              groundAlbedo = mix(groundAlbedo, vergeAlbedo, vergeMask * 0.8);
              groundArm = mix(groundArm, soilArm, vergeMask * 0.5);
              groundNor = mix(groundNor, soilNor, vergeMask * 0.5);
            }
          } else {
            groundAlbedo = soilDiff * fieldTint * (0.82 + 0.34 * macro1);
            groundArm = soilArm;
            groundNor = soilNor;
          }
        }

        // Layer 1 (mud) strictly when dirtMask, wheel tracks, or tornado scour are active
        float ruts = 0.0;
        vec3 mudDiff = vec3(0.0);
        vec3 mudArm = vec3(0.8, 0.8, 0.0);
        vec3 mudNor = vec3(0.0, 0.0, 1.0);
        bool needMud = (dirtMask > 0.001) || (wheelTrack > 0.005) || (scour > 0.005);
        if (needMud) {
          mudDiff = sampleLayerOpt(uvMud, 1.0, antiTileBlend, needRoadAntiTile);
          if (needArm) mudArm = texture(tTerrainArm, vec3(uvMud, 1.0)).rgb;
          if (needDetailNorm) mudNor = decodeNorm(texture(tTerrainNor, vec3(uvMud, 1.0)).rgb);

          if (dirtMask > 0.001) {
            ruts = 1.0 - smoothstep(0.22, 0.78, abs(vRoad.y + 1.95));
            vec3 dirtCol = mix(soilDiff * 0.85, mudDiff * 0.72, 0.35 + ruts * 0.5 + wet * 0.35);
            dirtCol *= 1.0 - 0.25 * ruts;
            vec3 dirtArm = mix(soilArm, mudArm, 0.45 + ruts * 0.45);
            vec3 dirtNor = mix(soilNor, mudNor, 0.5 + ruts * 0.4);

            groundAlbedo = mix(groundAlbedo, dirtCol, dirtMask);
            groundArm = mix(groundArm, dirtArm, dirtMask);
            groundNor = mix(groundNor, dirtNor, dirtMask);
          }
        }

        // Layer 0 (asphalt) strictly where asphMask > 0 (eliminates 4 wasted taps + patch/oil noise on 95% of pixels!)
        if (asphMask > 0.001) {
          vec3 asphDiff = sampleLayerOpt(uvAsph, 0.0, antiTileBlend * 0.65, needRoadAntiTile);
          vec3 asphArm = needArm ? texture(tTerrainArm, vec3(uvAsph, 0.0)).rgb : vec3(0.84, 0.78, 0.0);
          vec3 asphNor = needDetailNorm ? decodeNorm(texture(tTerrainNor, vec3(uvAsph, 0.0)).rgb) : vec3(0.0, 0.0, 1.0);

          float edgeFw = max(fwidth(vRoad.x), 0.025);
          float edgeLine = (1.0 - smoothstep(0.055, 0.055 + edgeFw, abs(vRoad.x + 0.36))) * smoothstep(0.20, 0.65, macro2 + 0.35);
          // Signed centerline coordinate vRoad.z crosses 0.0 cleanly along roads; reject intersection sentinel jumps via directional gradient!
          float centerDist = abs(vRoad.z);
          float centerFw = max(fwidth(vRoad.z), 0.03);
          float gradX = abs(dFdx(vRoad.z)) / max(length(dFdx(wp)), 1e-4);
          float gradY = abs(dFdy(vRoad.z)) / max(length(dFdy(wp)), 1e-4);
          float validCenter = 1.0 - smoothstep(1.65, 2.35, max(gradX, gradY));
          float dashPhase = fract((wp.x + wp.y) * 0.095);
          float dashMask = smoothstep(0.38, 0.41, dashPhase) * (1.0 - smoothstep(0.95, 0.98, dashPhase));
          // Authentic crisp yellow rural highway center line (cleanly paused at intersections, zero T-bars!)
          float centerLine = (1.0 - smoothstep(0.085, 0.085 + centerFw, centerDist)) * dashMask * validCenter * step(0.5, -vRoad.x) * step(centerDist, 2.5);
          vec3 asphCol = asphDiff * (0.48 + 0.16 * macro1);
          // Repair patches and oil stains strictly on nearby asphalt (was running 2 noise octaves on 100% of field pixels!)
          if (distCam < 120.0) {
            float asphDetFade = 1.0 - smoothstep(80.0, 120.0, distCam);
            float patchM = smoothstep(0.70, 0.72, terrainNoise(wp * vec2(0.23, 0.31) + 5.0));
            float oil = smoothstep(0.66, 0.85, terrainNoise(wp * 1.3)) * smoothstep(0.55, 0.8, macro2);
            asphCol *= 1.0 - (patchM * 0.22 + oil * 0.3) * asphDetFade;
          }
          asphCol = mix(asphCol, vec3(0.72, 0.70, 0.62), edgeLine * 0.78);
          asphCol = mix(asphCol, vec3(0.88, 0.66, 0.14), centerLine * 0.88);

          groundAlbedo = mix(groundAlbedo, asphCol, asphMask);
          groundArm = mix(groundArm, asphArm, asphMask);
          groundNor = mix(groundNor, asphNor, asphMask);
        }

        float onRoad = max(asphMask, dirtMask);

        if (wheelTrack > 0.005) {
          float mudTrackAmt = wheelTrack * (1.0 - asphMask * 0.85) * (0.45 + 0.45 * wet);
          groundAlbedo = mix(groundAlbedo, mudDiff * 0.48, mudTrackAmt * 0.78);
          groundArm = mix(groundArm, vec3(0.55, 0.46, 0.0), mudTrackAmt * 0.6);
          groundNor = mix(groundNor, mudNor * 1.2, mudTrackAmt * 0.6);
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
          // Subtle natural pebbles strictly on dirt tracks and road verges (no painted blocky blotches!)
          float stony = max(dirtMask, 1.0 - smoothstep(0.4, 3.0, min(vRoad.x, vRoad.y))) * (1.0 - asphMask);
          if (stony > 0.005) {
            float peb = smoothstep(0.68, 0.84, terrainNoise(wp * 9.0));
            float pebLit = terrainNoise(wp * 9.0 + 0.22) - terrainNoise(wp * 9.0 - 0.22);
            groundAlbedo *= 1.0 + peb * stony * nearFade * (0.14 - pebLit * 0.85);
          }

          // Sun-baked cracks strictly in dry off-road soil
          float dryPatch = smoothstep(0.55, 0.75, macro2) * offRoad * (1.0 - smoothstep(0.05, 0.4, wet));
          if (dryPatch > 0.005) {
            float crack = 1.0 - smoothstep(0.015, 0.06, abs(terrainNoise(wp * 1.7) - 0.5));
            groundAlbedo *= 1.0 - crack * dryPatch * nearFade * 0.45;
          }
        }

        // Tyre tread pressed into soft ground (guarded: skips 2 transcendental sin() on 99.5% of pixels!)
        if (wheelTrack > 0.005) {
          if (nearFade > 0.001 && offRoad > 0.005) {
            float tread = smoothstep(-0.35, 0.35, sin((wp.x + wp.y) * 17.0) * sin((wp.x - wp.y) * 17.0));
            groundAlbedo *= 1.0 - wheelTrack * offRoad * nearFade * tread * 0.45;
          }
          groundAlbedo *= 1.0 - wheelTrack * asphMask * wet * 0.3;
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
        if (detailFade > 0.001 || puddleMask > 0.001) {
          vec3 nPerturb = mix(groundNor * (0.65 * detailFade), puddleNormal, puddleMask);
          vec3 tangent = normalize(vec3(1.0, 0.0, 0.0) - geomN * geomN.x);
          vec3 bitangent = normalize(cross(geomN, tangent));
          tWorldNormal = normalize(tangent * nPerturb.x + bitangent * (-nPerturb.y) + geomN * max(0.2, nPerturb.z));
          if (puddleMask > 0.001) {
            tWorldNormal = normalize(mix(tWorldNormal, normalize(vec3(puddleNormal.x * 0.5, 1.0, -puddleNormal.y * 0.5)), puddleMask * 0.88));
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
        float wetRefl = max(puddleMask, wet * asphMask * 0.35 * (1.0 - smoothstep(80.0, 120.0, distCam)));
        if (wetRefl > 0.01) {
          vec3 V = normalize(cameraPosition - vWorldPos);
          vec3 R = reflect(-V, tWorldNormal);
          R.y = abs(R.y);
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

        float heightAtten = exp(-max(vWorldPos.y + 4.0, 0.0) * 0.015);
        float fd = distCam * fogDensity;
        float fogFactor = 1.0 - exp(-(fd * sqrt(fd)) * mix(0.85, 1.15, heightAtten));
        fogFactor = clamp(fogFactor, 0.0, 1.0);
        gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, fogFactor);
        `,
      );
  };

  mat.customProgramCacheKey = () => 'steppa-pbr-terrain-array-v6';
  return mat;
}
