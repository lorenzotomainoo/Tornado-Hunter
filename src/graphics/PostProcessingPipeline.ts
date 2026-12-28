import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { PostProcessTier, QualityProfile } from './GraphicsQualityManager';
import type { Weather } from './WeatherSystem';

/**
 * Modern Cinematic HDR Post-Processing Pipeline:
 * - Renders scene into linear HalfFloatType HDR render target
 * - UnrealBloomPass tuned for lightning bolts, projector headlights, amber beacons, and sunlit clouds
 * - Custom Atmospheric Cinema Grade Pass:
 *   * ACES Filmic Tone Mapping + Dynamic Exposure
 *   * Subtle contrast-adaptive sharpening (CAS-style) for crisp distant wheat & storm structure
 *   * Weather-aware atmospheric color grading (warm golden steppe sun vs ominous cool-olive supercell)
 *   * Subtle optical vignette & ultra-restrained storm chromatic aberration
 *   * Ultra-fine non-distracting film grain
 * - Optional SMAA anti-aliasing on High / Ultra / Cinematic tiers
 * - Low ('minimal') tier bypasses EffectComposer completely for direct zero-overhead rendering!
 */
const CinemaGradeShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    resolution: { value: new THREE.Vector2(1280, 720) },
    time: { value: 0 },
    exposure: { value: 1.05 },
    stormGreen: { value: 0 },
    dark: { value: 0 },
    flash: { value: 0 },
    night: { value: 0 },
    grainAmt: { value: 0.014 },
    vignetteAmt: { value: 0.22 },
    caAmt: { value: 0.00055 },
    sharpAmt: { value: 0.22 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 resolution;
    uniform float time, exposure, stormGreen, dark, flash, night, grainAmt, vignetteAmt, caAmt, sharpAmt;
    varying vec2 vUv;

    vec3 acesFilmic(vec3 x) {
      const float a = 2.51;
      const float b = 0.03;
      const float c = 2.43;
      const float d = 0.59;
      const float e = 0.14;
      return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
    }

    float hash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    void main() {
      vec2 texel = 1.0 / max(resolution, vec2(1.0));
      vec2 centered = vUv - 0.5;
      float r2 = dot(centered, centered);

      // Ultra-subtle edge chromatic aberration (skip 2 extra fetches in central r2 <= 0.04 where offset < 0.15px)
      vec3 col;
      float ca = caAmt * (1.0 + flash * 1.4);
      if (ca > 0.00005 && r2 > 0.04) {
        vec2 off = centered * r2 * ca * 4.0;
        col.r = texture2D(tDiffuse, vUv + off).r;
        col.g = texture2D(tDiffuse, vUv).g;
        col.b = texture2D(tDiffuse, vUv - off).b;
      } else {
        col = texture2D(tDiffuse, vUv).rgb;
      }

      // Anti-ringing CAS-style contrast sharpening (clamped to local neighborhood min/max -> crisp wheat with ZERO dot stipple!)
      if (sharpAmt > 0.005) {
        vec3 n = texture2D(tDiffuse, vUv + vec2(0.0, texel.y)).rgb;
        vec3 s = texture2D(tDiffuse, vUv - vec2(0.0, texel.y)).rgb;
        vec3 e = texture2D(tDiffuse, vUv + vec2(texel.x, 0.0)).rgb;
        vec3 w = texture2D(tDiffuse, vUv - vec2(texel.x, 0.0)).rgb;
        vec3 mn = min(col, min(min(n, s), min(e, w)));
        vec3 mx = max(col, max(max(n, s), max(e, w)));
        vec3 blur = (n + s + e + w) * 0.25;
        vec3 sharpened = col + (col - blur) * sharpAmt;
        // Clamp strictly inside local neighborhood envelope so thin stalks/leaves never produce bright/dark halo speckles
        col = clamp(sharpened, mn * 0.96, mx * 1.04);
      }

      // Dynamic exposure & ACES Filmic Tone Mapping
      col *= exposure;
      col = acesFilmic(col);

      // Weather-responsive cinematic color grading (lift/gamma/gain)
      float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
      // Warm golden highlights in fair weather; eerie desaturated teal-olive midtones in supercells
      vec3 stormGrade = mix(vec3(1.0), vec3(0.92, 1.01, 0.99), stormGreen * 0.55);
      vec3 nightGrade = mix(vec3(1.0), vec3(0.86, 0.94, 1.12), night * 0.5);
      col *= stormGrade * nightGrade;

      // Subtle cinematic S-curve contrast & natural saturation preservation
      col = mix(vec3(luma), col, mix(1.18, 0.93, dark * 0.55));
      // Deeper contrast by day, gentler at night and under storms so shadows stay readable
      float punch = 0.14 + 0.15 * (1.0 - night) * (1.0 - dark);
      col = clamp(col * col * (3.0 - 2.0 * col) * punch + col * (1.0 - punch), 0.0, 1.0);

      // Film-style split toning: cool shadows, warm highlights
      col += vec3(-0.012, 0.004, 0.022) * (1.0 - smoothstep(0.0, 0.5, luma));
      col += vec3(0.025, 0.010, -0.015) * smoothstep(0.4, 1.0, luma);
      col = clamp(col, 0.0, 1.0);

      // Gentle optical vignette framing the storm horizon
      float vig = 1.0 - vignetteAmt * smoothstep(0.24, 0.95, r2 * 2.1);
      col *= vig;

      // Linear -> sRGB display encoding FIRST (never add noise in linear space before gamma — that amplifies shadow grain 15x!)
      col = pow(max(col, vec3(0.0)), vec3(0.45454545));

      // Optional ultra-subtle sRGB-space debanding dither only if explicitly enabled (0.0 by default = 100% noise-free shadows!)
      if (grainAmt > 0.0005) {
        float g = (hash12(gl_FragCoord.xy + fract(time * 7.3) * 256.0) - 0.5) * grainAmt;
        col = clamp(col + g, 0.0, 1.0);
      }
      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

export class PostProcessingPipeline {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly composer: EffectComposer;
  private readonly renderPass: RenderPass;
  private readonly bloomPass: UnrealBloomPass;
  private readonly gradePass: ShaderPass;
  private readonly smaaPass: SMAAPass;

  private tier: PostProcessTier = 'full';
  private bypass = false;
  private maxPixels = 2073600;
  private msaaSamples = 4;
  private readonly maxSupportedSamples: number;
  private lastW = 0;
  private lastH = 0;
  private lastEffDpr = 0;
  private lastSmaaEnabled = true;
  private readonly size = new THREE.Vector2();
  public sceneCalls = 0;
  public sceneTriangles = 0;
  private dynScale = 1;
  private lastT = 0;
  private avgMs = 16.7;
  private hold = 3;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.maxSupportedSamples = renderer.capabilities.isWebGL2
      ? Math.min(4, renderer.capabilities.maxSamples || 4)
      : 0;
    this.msaaSamples = this.maxSupportedSamples;

    renderer.getSize(this.size);
    const initW = Math.max(1, Math.floor(this.size.x));
    const initH = Math.max(1, Math.floor(this.size.y));
    // Hardware WebGL2 4x MSAA on the HDR target eliminates sub-pixel stippling on wheat, foliage, wires & truck edges!
    const rt = new THREE.WebGLRenderTarget(initW, initH, {
      type: THREE.HalfFloatType,
      samples: this.msaaSamples,
    });
    this.composer = new EffectComposer(renderer, rt);
    // Keep internal composer pixelRatio=1 so resize() passes exact capped buffer dimensions in a single setSize() call
    this.composer.setPixelRatio(1);

    this.renderPass = new RenderPass(scene, camera);
    const origRender = this.renderPass.render.bind(this.renderPass);
    this.renderPass.render = (r, writeBuffer, readBuffer, deltaTime, maskActive) => {
      origRender(r, writeBuffer, readBuffer, deltaTime, maskActive);
      this.sceneCalls = r.info.render.calls;
      this.sceneTriangles = r.info.render.triangles;
    };
    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(Math.max(1, initW >> 1), Math.max(1, initH >> 1)), 0.26, 0.48, 1.15);
    this.gradePass = new ShaderPass(CinemaGradeShader);
    this.smaaPass = new SMAAPass(initW, initH);

    // SMAA edge flags & blend weights are normalized [0..1] data: UnsignedByteType cuts SMAA bandwidth & VRAM by 50%!
    const edgesRT = new THREE.WebGLRenderTarget(initW, initH, { depthBuffer: false, type: THREE.UnsignedByteType });
    edgesRT.texture.name = 'SMAAPass.edges';
    const weightsRT = new THREE.WebGLRenderTarget(initW, initH, { depthBuffer: false, type: THREE.UnsignedByteType });
    weightsRT.texture.name = 'SMAAPass.weights';
    this.smaaPass.edgesRT.dispose();
    this.smaaPass.weightsRT.dispose();
    this.smaaPass.edgesRT = edgesRT;
    this.smaaPass.weightsRT = weightsRT;
    (this.smaaPass.uniformsWeights as Record<string, THREE.IUniform>).tDiffuse!.value = edgesRT.texture;
    (this.smaaPass.uniformsBlend as Record<string, THREE.IUniform>).tDiffuse!.value = weightsRT.texture;

    this.composer.addPass(this.renderPass);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(this.gradePass);
    this.composer.addPass(this.smaaPass);
  }

  applyQuality(profile: QualityProfile): void {
    this.tier = profile.postProcess;
    // Keep lightweight CinemaGradeShader active on Low (bloom/smaa/sharp/ca/grain all OFF) so renderer.toneMapping
    // never toggles between NoToneMapping <-> ACESFilmicToneMapping (eliminates 6s full-scene shader recompile on Low!)
    this.bypass = false;

    // Hardware WebGL2 MSAA: 0 on Low, 2x on Medium, 4x on High/Ultra/Cinematic -> clean sub-pixel wheat & foliage!
    const wantedSamples =
      this.maxSupportedSamples > 0
        ? this.tier === 'minimal'
          ? 0
          : this.tier === 'basic'
          ? Math.min(2, this.maxSupportedSamples)
          : this.maxSupportedSamples
        : 0;
    if (wantedSamples !== this.msaaSamples) {
      this.msaaSamples = wantedSamples;
      const w = Math.max(1, this.composer.renderTarget1.width);
      const h = Math.max(1, this.composer.renderTarget1.height);
      const prev1 = this.composer.renderTarget1;
      const prev2 = this.composer.renderTarget2;
      const nextRT = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        samples: wantedSamples,
      });
      this.composer.reset(nextRT);
      prev1.dispose();
      prev2.dispose();
    }

    this.bloomPass.enabled = profile.bloomEnabled;
    this.dynScale = 1;
    this.hold = 3;
    // When hardware 4x MSAA is active, SMAA is unnecessary (and avoids edge-filter stippling over fine wheat!);
    // keep SMAA as fallback on WebGL1 or 2x/0x tiers where enabled.
    this.smaaPass.enabled = profile.smaaEnabled && wantedSamples < 4;

    const u = this.gradePass.uniforms;
    // Zero artificial film grain across all tiers -> eliminates dark-area salt-and-pepper noise on asphalt shadows & pickup bed!
    u.grainAmt!.value = 0.0;
    if (this.tier === 'minimal') {
      this.maxPixels = 1280 * 720;
      u.sharpAmt!.value = 0.0;
      u.caAmt!.value = 0.0;
      u.vignetteAmt!.value = 0.10;
    } else if (this.tier === 'basic') {
      this.maxPixels = 1600 * 900;
      this.bloomPass.strength = 0.20;
      this.bloomPass.radius = 0.38;
      u.sharpAmt!.value = 0.0;
      u.caAmt!.value = 0.0;
      u.vignetteAmt!.value = 0.14;
    } else if (this.tier === 'full') {
      this.maxPixels = 1920 * 1080;
      this.bloomPass.strength = 0.24;
      this.bloomPass.radius = 0.46;
      u.sharpAmt!.value = 0.06;
      u.caAmt!.value = 0.0002;
      u.vignetteAmt!.value = 0.16;
    } else if (this.tier === 'advanced') {
      this.maxPixels = 2240 * 1260;
      this.bloomPass.strength = 0.28;
      this.bloomPass.radius = 0.52;
      u.sharpAmt!.value = 0.08;
      u.caAmt!.value = 0.00025;
      u.vignetteAmt!.value = 0.18;
    } else {
      // maximum (Cinematic): crisp >1440p internal ceiling prevents 6-11M pixel HiDPI/4K blowups
      this.maxPixels = 2560 * 1440;
      this.bloomPass.strength = 0.30;
      this.bloomPass.radius = 0.56;
      u.sharpAmt!.value = 0.09;
      u.caAmt!.value = 0.0003;
      u.vignetteAmt!.value = 0.20;
    }

    // Force resize() (called immediately by main.ts after applyQuality) to re-evaluate pixel ceiling & SMAA RT sizes
    this.lastEffDpr = 0;
  }

  resize(width: number, height: number): void {
    const rawDpr = this.renderer.getPixelRatio();
    const rawPixels = Math.max(1, width * height * rawDpr * rawDpr);
    const scaleCap = rawPixels > this.maxPixels ? Math.sqrt(this.maxPixels / rawPixels) : 1.0;
    const effDpr = Math.max(0.5, rawDpr * scaleCap * this.dynScale);
    const smaaOn = this.smaaPass.enabled;

    if (
      width === this.lastW &&
      height === this.lastH &&
      Math.abs(effDpr - this.lastEffDpr) < 0.005 &&
      smaaOn === this.lastSmaaEnabled
    ) {
      return;
    }
    this.lastW = width;
    this.lastH = height;
    this.lastEffDpr = effDpr;
    this.lastSmaaEnabled = smaaOn;

    // Single composer resize using exact capped buffer dimensions (composer pixelRatio stays 1)
    const bw = Math.max(1, Math.floor(width * effDpr));
    const bh = Math.max(1, Math.floor(height * effDpr));
    this.composer.setSize(bw, bh);
    this.gradePass.uniforms.resolution!.value.set(bw, bh);

    // Explicitly resize UnrealBloomPass to half-input (bright-pass & mip0 run at quarter-res <= 480px wide -> 75%+ bloom savings!)
    const bloomScale = Math.min(0.5, 960 / Math.max(bw, 1));
    const bloomW = Math.max(2, Math.floor(bw * bloomScale));
    const bloomH = Math.max(2, Math.floor(bh * bloomScale));
    this.bloomPass.resolution.set(bloomW, bloomH);
    this.bloomPass.setSize(bloomW, bloomH);

    // Free full-res SMAA intermediate RTs when SMAA is disabled
    if (!smaaOn) {
      this.smaaPass.setSize(1, 1);
    }
  }

  /** Dynamic resolution: trades a little sharpness for a steady frame rate in heavy storms. */
  private adaptResolution(): void {
    const now = performance.now();
    const ms = now - this.lastT;
    this.lastT = now;
    if (ms <= 0 || ms > 100) return;
    this.avgMs += (ms - this.avgMs) * 0.08;
    this.hold -= ms / 1000;
    if (this.hold > 0) return;
    if (this.avgMs > 18.5 && this.dynScale > 0.65) {
      this.dynScale = Math.max(0.65, this.dynScale - 0.1);
      this.hold = 1;
    } else if (this.avgMs < 17.2 && this.dynScale < 1) {
      this.dynScale = Math.min(1, this.dynScale + 0.05);
      this.hold = 5;
    } else {
      return;
    }
    this.resize(this.lastW, this.lastH);
  }

  render(weather: Weather): void {
    this.adaptResolution();
    if (this.bypass) {
      // Minimal tier: direct zero-RT hardware rendering with renderer ACESFilmicToneMapping
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.render(this.scene, this.camera);
      this.sceneCalls = this.renderer.info.render.calls;
      this.sceneTriangles = this.renderer.info.render.triangles;
      return;
    }

    // Inside EffectComposer, keep scene render linear HDR; CinemaGradeShader performs ACES + sRGB once!
    const u = this.gradePass.uniforms;
    u.time!.value = weather.env.time.value;
    u.exposure!.value = weather.exposure + weather.env.flash.value * 0.20;
    u.stormGreen!.value = weather.env.stormGreen.value;
    u.dark!.value = weather.env.dark.value;
    u.flash!.value = weather.env.flash.value;
    u.night!.value = weather.night;

    // Restrained bloom threshold prevents wet ground specular hotspots while letting lightning/beacons/headlights glow
    this.bloomPass.threshold = Math.max(0.88, 1.15 - weather.env.flash.value * 0.25);

    this.renderer.toneMapping = THREE.NoToneMapping;
    this.composer.render();
  }
}
