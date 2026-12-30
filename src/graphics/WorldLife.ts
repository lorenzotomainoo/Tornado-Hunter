import * as THREE from 'three';
import type { WindSystem } from './WindSystem';

/** Small signs of life: a flock of birds by day, fireflies on dry nights, and whisper-thin 3D wind streaks. */
export function createWorldLife(scene: THREE.Scene) {
  const posMod = (v: number, m: number) => ((v % m) + m) % m;

  // Birds: single GPU-instanced draw call for all 14 flapping birds (replaces 28 separate wing meshes / draw calls!)
  const BIRD_COUNT = 14;
  const birdGeo = new THREE.InstancedBufferGeometry();
  birdGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [
        // Left wing (+X)
        0, 0, 0.18, 0.75, 0, -0.12, 0, 0, -0.14,
        // Right wing (-X)
        0, 0, 0.18, -0.75, 0, -0.12, 0, 0, -0.14,
      ],
      3,
    ),
  );
  const birdPhases = new Float32Array(BIRD_COUNT);
  for (let i = 0; i < BIRD_COUNT; i++) birdPhases[i] = i * 2.4;
  birdGeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(birdPhases, 1));
  birdGeo.instanceCount = BIRD_COUNT;

  const birdUniforms = {
    time: { value: 0 },
    center: { value: new THREE.Vector3() },
  };
  const birdMat = new THREE.ShaderMaterial({
    uniforms: birdUniforms,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute float aPhase;
      uniform float time;
      uniform vec3 center;
      void main() {
        float a = time * 0.09 + aPhase * 0.13;
        float r = 90.0 + mod(aPhase, 7.0) * 6.0;
        float flap = sin(time * 7.0 + aPhase) * 0.55;
        vec3 local = vec3(position.x * cos(flap), abs(position.x) * sin(flap), position.z);
        float ca = cos(a), sa = sin(a);
        // Rotate by -a around Y to match bird tangent heading along circular orbit
        vec3 rotPos = vec3(local.x * ca - local.z * sa, local.y, local.x * sa + local.z * ca);
        vec3 worldCenter = vec3(
          center.x + ca * r,
          center.y + 34.0 + sin(aPhase) * 7.0 + sin(time + aPhase),
          center.z + sa * r
        );
        gl_Position = projectionMatrix * viewMatrix * vec4(worldCenter + rotPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      void main() {
        // Linear equivalent of #14161a dark bird silhouette
        gl_FragColor = vec4(0.006, 0.007, 0.009, 1.0);
      }
    `,
  });
  const birdsMesh = new THREE.Mesh(birdGeo, birdMat);
  birdsMesh.frustumCulled = false;
  scene.add(birdsMesh);

  // Fireflies: fixed in the world, wrapped in a box around the camera
  const COUNT = 260;
  const seeds = new Float32Array(COUNT * 3);
  for (let i = 0; i < seeds.length; i++) seeds[i] = Math.random();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(seeds, 3));
  const uniforms = {
    time: { value: 0 },
    amount: { value: 0 },
    anchor: { value: new THREE.Vector2() },
    center: { value: new THREE.Vector3() },
  };
  const flies = new THREE.Points(
    geo,
    new THREE.ShaderMaterial({
      uniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */ `
        uniform float time;
        uniform vec2 anchor;
        uniform vec3 center;
        varying float vGlow;
        void main() {
          vec2 drift = vec2(sin(time * 0.6 + position.y * 40.0), cos(time * 0.5 + position.x * 40.0)) * 0.8;
          vec2 xz = mod(position.xz * 60.0 + drift - anchor, 60.0) - 30.0;
          vec3 p = vec3(center.x + xz.x, center.y + position.y * 1.8 + sin(time + position.z * 50.0) * 0.2, center.z + xz.y);
          vGlow = pow(max(0.0, sin(time * (1.0 + position.x) + position.z * 90.0)), 3.0);
          vec4 mv = viewMatrix * vec4(p, 1.0);
          gl_PointSize = clamp(60.0 / max(-mv.z, 0.5), 1.5, 9.0);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float amount;
        varying float vGlow;
        void main() {
          float a = smoothstep(0.5, 0.0, length(gl_PointCoord - 0.5)) * vGlow * amount;
          if (a < 0.002) discard;
          gl_FragColor = vec4(vec3(2.4, 2.6, 0.7) * a, a);
        }
      `,
    }),
  );
  flies.frustumCulled = false;
  scene.add(flies);

  // Delicate, barely-visible 3D wind streaks gliding effortlessly along the live breeze (1 single-pass draw call, zero alloc!)
  // Uses CPU-integrated windDrift wrapped at exact LCM period (56 * 20 = 1120m) so wind gusts/veering NEVER whip streaks!
  const STREAK_COUNT = 42;
  const STREAK_BOX = 56;
  const STREAK_DRIFT_PERIOD = STREAK_BOX * 20; // exact multiple of 56 for rational speedMul in {0.70, 0.85, 1.00, 1.15, 1.30}
  const ribbonBase = new THREE.PlaneGeometry(1, 1, 8, 1);
  const streakGeo = new THREE.InstancedBufferGeometry();
  streakGeo.index = ribbonBase.index;
  streakGeo.setAttribute('position', ribbonBase.getAttribute('position'));
  streakGeo.setAttribute('uv', ribbonBase.getAttribute('uv'));

  const streakSeeds = new Float32Array(STREAK_COUNT * 4);
  for (let i = 0; i < STREAK_COUNT; i++) {
    streakSeeds[i * 4] = Math.random(); // x slot
    streakSeeds[i * 4 + 1] = Math.random(); // y height slot
    streakSeeds[i * 4 + 2] = Math.random(); // z slot
    streakSeeds[i * 4 + 3] = Math.random(); // phase / speed / length variation
  }
  streakGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(streakSeeds, 4));
  streakGeo.instanceCount = STREAK_COUNT;

  const streakUniforms = {
    time: { value: 0 },
    center: { value: new THREE.Vector3() },
    anchor: { value: new THREE.Vector2() },
    windDrift: { value: new THREE.Vector2() },
    windDir: { value: new THREE.Vector2(0.92, 0.39) },
    windSpeed: { value: 4.0 },
    night: { value: 0.0 },
  };

  const streakMat = new THREE.ShaderMaterial({
    uniforms: streakUniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    forceSinglePass: true,
    vertexShader: /* glsl */ `
      attribute vec4 aSeed;
      uniform float time, windSpeed, night;
      uniform vec3 center;
      uniform vec2 anchor, windDrift, windDir;
      varying vec2 vUv;
      varying float vAlpha;

      void main() {
        // Soft lifecycle fade so streaks gently appear, glide, and dissolve into air
        float lifePhase = fract(time * (0.14 + aSeed.w * 0.10) + aSeed.x * 3.7 + aSeed.z * 2.1);
        float lifeFade = sin(lifePhase * 3.14159265);
        lifeFade = lifeFade * lifeFade;
        if (lifeFade < 0.01) {
          vAlpha = 0.0;
          vUv = uv;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          return;
        }

        // Quantized rational speed multipliers (14/20..26/20) ensure windDrift wrap at 56*20m has ZERO visual jump!
        float speedMul = 0.70 + floor(aSeed.w * 4.999) * 0.15;
        vec2 boxXZ = mod(aSeed.xz * 56.0 + windDrift * speedMul - anchor, 56.0) - 28.0;
        float baseY = center.y + 1.4 + aSeed.y * 12.5;
        vec3 worldCenter = vec3(center.x + boxXZ.x, baseY, center.z + boxXZ.y);

        float len = (4.2 + aSeed.w * 4.8) * (0.85 + clamp(windSpeed / 26.0, 0.0, 0.85));
        float thick = 0.026 + aSeed.w * 0.018;

        // Along-stream coordinate u in [-0.5, +0.5] + subtle organic air ripple
        float u = position.x;
        float ripple = sin(u * 6.283185 + time * 2.8 + aSeed.w * 19.0) * (0.16 + 0.12 * aSeed.y);
        float rippleSide = cos(u * 4.71239 + time * 2.1 + aSeed.x * 13.0) * 0.14;

        vec3 fwd = vec3(windDir.x, 0.0, windDir.y);
        vec3 side = vec3(-windDir.y, 0.0, windDir.x);

        vec3 spinePos = worldCenter + fwd * (u * len) + vec3(0.0, ripple, 0.0) + side * rippleSide;

        // Billboard ribbon thickness perpendicular to both stream direction & camera view ray (guarded against zero-len!)
        vec3 toCamRaw = cameraPosition - spinePos;
        float toCamLen = length(toCamRaw);
        vec3 toCam = toCamLen > 1e-4 ? toCamRaw / toCamLen : vec3(0.0, 1.0, 0.0);
        vec3 widthAxis = cross(fwd, toCam);
        float wLen = length(widthAxis);
        widthAxis = wLen > 0.05 ? widthAxis / wLen : vec3(0.0, 1.0, 0.0);

        // Taper smoothly to hairline points at both head & tail
        float taper = sin(uv.x * 3.14159265);
        vec3 finalPos = spinePos + widthAxis * (position.y * thick * taper);

        float dist = length(cameraPosition - finalPos);
        float distFade = smoothstep(3.8, 10.0, dist) * (1.0 - smoothstep(26.0, 48.0, dist));

        // Barely visible whisper opacity: ~0.048 in light breeze, up to ~0.115 in strong storm gusts
        float windVis = mix(0.048, 0.115, clamp((windSpeed - 3.0) / 28.0, 0.0, 1.0));
        vAlpha = windVis * lifeFade * distFade * (1.0 - night * 0.45);
        vUv = uv;

        gl_Position = projectionMatrix * viewMatrix * vec4(finalPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      varying float vAlpha;
      void main() {
        // Ultra-soft feather across width & along length (loading-screen wind streak feel)
        float along = sin(vUv.x * 3.14159265);
        float across = sin(vUv.y * 3.14159265);
        float a = along * along * across * vAlpha;
        if (a < 0.002) discard;
        gl_FragColor = vec4(vec3(0.92, 0.91, 0.87), a);
      }
    `,
  });

  const windStreaks = new THREE.Mesh(streakGeo, streakMat);
  windStreaks.frustumCulled = false;
  windStreaks.renderOrder = 3;
  scene.add(windStreaks);

  let time = 0;
  let streakDriftX = 0;
  let streakDriftZ = 0;
  return {
    update(
      dt: number,
      camera: THREE.Camera,
      origin: { x: number; z: number },
      ground: number,
      night: number,
      rain: number,
      wind?: WindSystem,
    ): void {
      const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
      time += safeDt;
      const cx = camera.position.x;
      const cz = camera.position.z;

      const day = night < 0.4 && rain < 0.1;
      birdsMesh.visible = day;
      if (day) {
        birdUniforms.time.value = time;
        birdUniforms.center.value.set(cx, ground, cz);
      }

      // Smooth dusk/dawn & rain fade for fireflies (zero draw calls during day/rain)
      const nightFade = night > 0.45 ? Math.min(1, (night - 0.45) * 4) : 0;
      const dryFade = rain < 0.12 ? Math.min(1, (0.12 - rain) * 12) : 0;
      const fireflyAmt = nightFade * dryFade;
      flies.visible = fireflyAmt > 0.005;
      if (flies.visible) {
        uniforms.time.value = time;
        uniforms.amount.value = fireflyAmt;
        uniforms.anchor.value.set(posMod(origin.x + cx, 60), posMod(origin.z + cz, 60));
        uniforms.center.value.set(cx, ground - 0.5, cz);
      }

      // Update barely-visible 3D world wind streaks along live wind direction with smooth integrated drift
      let dirX = streakUniforms.windDir.value.x;
      let dirZ = streakUniforms.windDir.value.y;
      let spd = streakUniforms.windSpeed.value;
      if (wind) {
        const wv = wind.uniforms.windVec.value;
        const rawSpd = Math.hypot(wv.x, wv.y);
        if (rawSpd > 0.1) {
          dirX = wv.x / rawSpd;
          dirZ = wv.y / rawSpd;
          streakUniforms.windDir.value.set(dirX, dirZ);
        }
        spd = rawSpd > 2.0 ? rawSpd : 2.0;
        streakUniforms.windSpeed.value = spd;
      }
      if (safeDt > 0) {
        const glideRate = Math.min(22.0, Math.max(2.5, spd * 0.55 + 2.2));
        streakDriftX = posMod(streakDriftX + dirX * glideRate * safeDt, STREAK_DRIFT_PERIOD);
        streakDriftZ = posMod(streakDriftZ + dirZ * glideRate * safeDt, STREAK_DRIFT_PERIOD);
      }
      streakUniforms.time.value = time;
      streakUniforms.center.value.set(cx, ground, cz);
      streakUniforms.anchor.value.set(posMod(origin.x + cx, STREAK_BOX), posMod(origin.z + cz, STREAK_BOX));
      streakUniforms.windDrift.value.set(streakDriftX, streakDriftZ);
      streakUniforms.night.value = night;
    },
  };
}
