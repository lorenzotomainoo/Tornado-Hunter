import * as THREE from 'three';
import type { Weather } from './state';

/**
 * Photorealistic Windshield Raindrop Overlay (Cab View Only):
 * - Completely skipped when not in cab view or dry (zero draw calls, zero GPU fill-rate cost!)
 * - Quad tightly clipped to the windshield viewing aperture [0.08..0.98] x [0.26..0.84], cutting pixel shading by ~48%
 * - Precomputed wiper cadence & droplet thresholds on CPU + squared-radius guard before atan()
 * - Soft refractive droplets & slow gravity-running rivulets with subtle specular rim glints
 * - Synchronized wiper clearing zone (real 3D wiper blades animate on the windshield mesh!)
 */
export function createGlass(weather: Weather) {
  const uniforms = {
    time: weather.env.time,
    aspect: { value: 1 },
    uWiperT: { value: 1.65 },
    uWiperPhase: { value: 0 },
    uSlide0: { value: 0 },
    uThresh0: { value: 0 },
    uThresh1: { value: 0 },
    uShineScale: { value: 0.52 },
  };

  // Tight-fitted windshield quad in NDC covering only UV [0.08..0.98] x [0.26..0.84]
  // NDC x = 2*u - 1 -> [-0.84, 0.96] (width 1.80, center 0.06)
  // NDC y = 2*v - 1 -> [-0.48, 0.68] (height 1.16, center 0.10)
  const quadGeo = new THREE.PlaneGeometry(1.8, 1.16);
  quadGeo.translate(0.06, 0.1, 0);

  const material = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = position.xy * 0.5 + 0.5;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float time, aspect, uWiperT, uWiperPhase, uSlide0, uThresh0, uThresh1, uShineScale;
      varying vec2 vUv;

      float rnd(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
      }

      void main() {
        // Soft edge feathering along windshield A-pillars, roofline & dash cowl
        float glassMask = smoothstep(0.26, 0.34, vUv.y) * smoothstep(0.84, 0.76, vUv.y)
                        * smoothstep(0.08, 0.16, vUv.x) * smoothstep(0.98, 0.90, vUv.x);
        if (glassMask < 0.01) discard;

        vec2 p = vec2(vUv.x * aspect, vUv.y);
        float since = 9.0;

        // Dual wiper sweep arcs synced to the real 3D windshield wiper blades (left/driver & right/passenger)!
        vec2 d0 = p - vec2(aspect * 0.28, 0.16);
        float r0sq = dot(d0, d0);
        if (r0sq > 0.012 && r0sq < 0.42) {
          float s = 1.0 - (atan(d0.y, d0.x) - 0.12) * 0.68;
          if (s >= 0.0 && s <= 1.0) {
            float halfS = s * 0.5;
            since = min(since, min(fract(uWiperPhase - halfS), fract(uWiperPhase - 1.0 + halfS)) * uWiperT);
          }
        }
        vec2 d1 = p - vec2(aspect * 0.68, 0.16);
        float r1sq = dot(d1, d1);
        if (r1sq > 0.012 && r1sq < 0.38) {
          float s = 1.0 - (atan(d1.y, d1.x) - 0.12) * 0.68;
          if (s >= 0.0 && s <= 1.0) {
            float halfS = s * 0.5;
            since = min(since, min(fract(uWiperPhase - halfS), fract(uWiperPhase - 1.0 + halfS)) * uWiperT);
          }
        }

        float alpha = 0.0;
        float shine = 0.0;
        float rim = 0.0;
        float timeAge = time * 0.14;

        // Layer 1 (unrolled): slow gravity-running rivulets
        {
          vec2 g = vec2(p.x * 11.0, p.y * 5.5 + uSlide0);
          vec2 id = floor(g);
          if (rnd(id + 13.7) <= uThresh0) {
            float age = fract(timeAge + rnd(id * 1.9)) * 7.5;
            if (age <= since) {
              vec2 jitter = (vec2(rnd(id + 3.1), rnd(id + 7.7)) - 0.5) * 0.44;
              vec2 d = fract(g) - 0.5 - jitter;
              d.y *= 0.48;
              float len = length(d);
              float rDrop = 0.16 + 0.05 * rnd(id + 11.3);
              if (len < rDrop * 1.05) {
                float drop = smoothstep(rDrop, rDrop * 0.35, len);
                float spec = drop * smoothstep(rDrop * 0.72, 0.01, length(d - vec2(-0.045, 0.055)));
                float edgeRim = smoothstep(rDrop * 1.05, rDrop * 0.78, len) * smoothstep(rDrop * 0.48, rDrop * 0.82, len);
                alpha = drop * 0.24;
                shine = spec * uShineScale;
                rim = edgeRim * 0.28;
              }
            }
          }
        }

        // Layer 2 (unrolled): soft beaded windshield droplets
        {
          vec2 g = p * 16.0;
          vec2 id = floor(g);
          if (rnd(id + 27.4) <= uThresh1) {
            float age = fract(timeAge + rnd(id * 1.9)) * 7.5;
            if (age <= since) {
              vec2 jitter = (vec2(rnd(id + 3.1), rnd(id + 7.7)) - 0.5) * 0.44;
              vec2 d = fract(g) - 0.5 - jitter;
              float len = length(d);
              float rDrop = 0.18 + 0.05 * rnd(id + 11.3);
              if (len < rDrop * 1.05) {
                float drop = smoothstep(rDrop, rDrop * 0.35, len);
                float spec = drop * smoothstep(rDrop * 0.72, 0.01, length(d - vec2(-0.045, 0.055)));
                float edgeRim = smoothstep(rDrop * 1.05, rDrop * 0.78, len) * smoothstep(rDrop * 0.48, rDrop * 0.82, len);
                alpha = max(alpha, drop * 0.18);
                shine = max(shine, spec * uShineScale);
                rim = max(rim, edgeRim * 0.28);
              }
            }
          }
        }

        float finalAlpha = clamp(max(alpha, shine * 0.48) * glassMask, 0.0, 0.62);
        if (finalAlpha < 0.005) discard;
        vec3 dropCol = mix(vec3(0.24, 0.29, 0.34), vec3(0.88, 0.93, 0.98), clamp(shine, 0.0, 1.0));
        dropCol *= 1.0 - rim * 0.45;
        gl_FragColor = vec4(dropCol, finalAlpha);
      }
    `,
  });

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  scene.add(new THREE.Mesh(quadGeo, material));

  function render(
    renderer: THREE.WebGLRenderer,
    view: string,
    aspect: number,
    wiper?: { wiperPhase: number; wiperPeriod: number; wiperActive: boolean },
  ): void {
    // Skip completely when outside the cab or when weather is dry
    if (view !== 'cab') return;
    const level = weather.rain > weather.hail ? weather.rain : weather.hail;
    if (level < 0.025) return;

    const clamped = level > 1 ? 1 : level;
    const t = weather.env.time.value;
    const wiperT = wiper ? wiper.wiperPeriod : 1.48 + (0.70 - 1.48) * clamped;
    const phase = wiper ? wiper.wiperPhase : (t / wiperT) % 1;

    uniforms.aspect.value = aspect;
    uniforms.uWiperT.value = wiperT;
    uniforms.uWiperPhase.value = phase;
    uniforms.uSlide0.value = t * (0.28 + clamped * 0.45);
    uniforms.uThresh0.value = clamped * 0.32;
    uniforms.uThresh1.value = clamped * 0.46;
    uniforms.uShineScale.value = 0.52 + weather.env.flash.value * 0.45;

    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(scene, camera);
    renderer.autoClear = prevAutoClear;
  }

  return { render };
}
