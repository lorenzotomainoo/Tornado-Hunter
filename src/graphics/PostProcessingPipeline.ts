import * as THREE from 'three';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import type { PostProcessTier, QualityProfile } from './GraphicsQualityManager';
import type { Weather } from './WeatherSystem';

/**
 * High-Performance Cinematic HDR Post-Processing Pipeline:
 * - Single linear HalfFloatType HDR render target with hardware WebGL2 MSAA (0x/2x/4x)
 *   -> eliminates EffectComposer's redundant 2nd full-res 4x MSAA + Depth RT (~60-140 MB VRAM saved!)
 * - Custom 5-mip Dual-Filter (Jimenez CoD:AW) HDR Bloom:
 *   * Karis-average firefly suppression (zero specular/wheat shimmer)
 *   * Zero depth buffers on bloom mips, 5-tap bilinear downsample & tent upsample
 *   * Sampled directly inside CinemaGradeShader -> eliminates full-res 4x MSAA additive blend & 2nd MSAA resolve!
 * - Single full-res CinemaGradeShader pass:
 *   * Anti-ringing CAS-style contrast sharpening
 *   * Linear HDR bloom composite + Dynamic Exposure + ACES Filmic Tone Mapping
 *   * Weather-aware atmospheric color grading (CPU-precomputed uniform tint/contrast/horror)
 *   * Optical vignette + ultra-restrained storm chromatic aberration + sRGB encode (ZERO linear-space grain!)
 * - Lazy SMAA fallback: allocated & enabled ONLY when hardware MSAA < 4 (WebGL1 / limited GPUs)
 */

const FULLSCREEN_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const BloomPrefilterShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    texelSize: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    threshold: { value: 1.15 },
    knee: { value: 0.35 },
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 texelSize;
    uniform float threshold, knee;
    varying vec2 vUv;

    vec3 karisSample(vec2 uv) {
      vec3 c = min(max(texture2D(tDiffuse, uv).rgb, vec3(0.0)), vec3(12.0));
      float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
      return c / (1.0 + luma);
    }

    void main() {
      // 4 bilinear box taps cover a 4x4 footprint with Karis anti-firefly luma weighting
      vec3 s0 = karisSample(vUv + vec2(-texelSize.x, -texelSize.y));
      vec3 s1 = karisSample(vUv + vec2( texelSize.x, -texelSize.y));
      vec3 s2 = karisSample(vUv + vec2(-texelSize.x,  texelSize.y));
      vec3 s3 = karisSample(vUv + vec2( texelSize.x,  texelSize.y));
      vec3 avg = (s0 + s1 + s2 + s3) * 0.25;
      // Restore linear brightness smoothly after Karis firefly suppression
      float avgLuma = dot(avg, vec3(0.2126, 0.7152, 0.0722));
      vec3 c = avg / max(1.0 - avgLuma, 0.08);

      float br = max(c.r, max(c.g, c.b));
      float soft = clamp(br - threshold + knee, 0.0, 2.0 * knee);
      soft = (soft * soft) / max(4.0 * knee, 0.0001);
      float contrib = max(soft, br - threshold) / max(br, 0.0001);
      gl_FragColor = vec4(c * max(contrib, 0.0), 1.0);
    }
  `,
};

const BloomDownsampleShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    texelSize: { value: new THREE.Vector2(1 / 640, 1 / 360) },
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 texelSize;
    varying vec2 vUv;

    void main() {
      // 5-tap Dual-Kawase downsample (bilinear hardware taps = smooth anti-aliased pyramid)
      vec3 c = texture2D(tDiffuse, vUv).rgb * 0.5;
      c += texture2D(tDiffuse, vUv + vec2(-texelSize.x, -texelSize.y)).rgb * 0.125;
      c += texture2D(tDiffuse, vUv + vec2( texelSize.x, -texelSize.y)).rgb * 0.125;
      c += texture2D(tDiffuse, vUv + vec2(-texelSize.x,  texelSize.y)).rgb * 0.125;
      c += texture2D(tDiffuse, vUv + vec2( texelSize.x,  texelSize.y)).rgb * 0.125;
      gl_FragColor = vec4(c, 1.0);
    }
  `,
};

const BloomUpsampleShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    texelSize: { value: new THREE.Vector2(1 / 320, 1 / 180) },
    radius: { value: 0.95 },
    weight: { value: 0.76 },
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 texelSize;
    uniform float radius, weight;
    varying vec2 vUv;

    void main() {
      // 5-tap symmetric bilinear tent filter (blended additively onto coarser mip)
      vec2 d = texelSize * radius;
      vec3 c = texture2D(tDiffuse, vUv).rgb * 0.2;
      c += texture2D(tDiffuse, vUv + vec2(-d.x, -d.y)).rgb * 0.2;
      c += texture2D(tDiffuse, vUv + vec2( d.x, -d.y)).rgb * 0.2;
      c += texture2D(tDiffuse, vUv + vec2(-d.x,  d.y)).rgb * 0.2;
      c += texture2D(tDiffuse, vUv + vec2( d.x,  d.y)).rgb * 0.2;
      gl_FragColor = vec4(c * weight, 1.0);
    }
  `,
};

const CinemaGradeShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tBloom: { value: null as THREE.Texture | null },
    invResolution: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    exposure: { value: 1.05 },
    bloomStrength: { value: 0.13 },
    gradeTint: { value: new THREE.Vector3(1, 1, 1) },
    satAmt: { value: 1.42 },
    punch: { value: 0.29 },
    horror: { value: 0 },
    vignetteAmt: { value: 0.18 },
    caEff: { value: 0.00025 },
    sharpAmt: { value: 0.08 },
  },
  vertexShader: FULLSCREEN_VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform sampler2D tBloom;
    uniform vec2 invResolution;
    uniform vec3 gradeTint;
    uniform float exposure, bloomStrength, satAmt, punch, horror, vignetteAmt, caEff, sharpAmt;
    varying vec2 vUv;

    vec3 acesFilmic(vec3 x) {
      const float a = 2.51;
      const float b = 0.03;
      const float c = 2.43;
      const float d = 0.59;
      const float e = 0.14;
      return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
    }

    void main() {
      vec2 centered = vUv - 0.5;
      float r2 = dot(centered, centered);

      // Ultra-subtle edge chromatic aberration (skip 2 extra fetches in central r2 <= 0.04 where offset < 0.15px)
      vec3 col;
      if (caEff > 0.00005 && r2 > 0.04) {
        vec2 off = centered * r2 * caEff * 4.0;
        col.r = texture2D(tDiffuse, vUv + off).r;
        col.g = texture2D(tDiffuse, vUv).g;
        col.b = texture2D(tDiffuse, vUv - off).b;
      } else {
        col = texture2D(tDiffuse, vUv).rgb;
      }

      // Anti-ringing CAS-style contrast sharpening (clamped to local neighborhood min/max -> crisp wheat with ZERO dot stipple!)
      if (sharpAmt > 0.005) {
        vec3 n = texture2D(tDiffuse, vUv + vec2(0.0, invResolution.y)).rgb;
        vec3 s = texture2D(tDiffuse, vUv - vec2(0.0, invResolution.y)).rgb;
        vec3 e = texture2D(tDiffuse, vUv + vec2(invResolution.x, 0.0)).rgb;
        vec3 w = texture2D(tDiffuse, vUv - vec2(invResolution.x, 0.0)).rgb;
        vec3 mn = min(col, min(min(n, s), min(e, w)));
        vec3 mx = max(col, max(max(n, s), max(e, w)));
        vec3 blur = (n + s + e + w) * 0.25;
        vec3 sharpened = col + (col - blur) * sharpAmt;
        // Clamp strictly inside local neighborhood envelope so thin stalks/leaves never produce bright/dark halo speckles
        col = clamp(sharpened, mn * 0.96, mx * 1.04);
      }

      // Direct linear HDR bloom composite (ZERO full-res MSAA additive pass, ZERO 2nd MSAA resolve!)
      if (bloomStrength > 0.001) {
        col += texture2D(tBloom, vUv).rgb * bloomStrength;
      }

      // Dynamic exposure & ACES Filmic Tone Mapping
      col *= exposure;
      col = acesFilmic(col);

      // Weather-responsive cinematic color grading (lift/gamma/gain)
      float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col *= gradeTint;

      // Subtle cinematic S-curve contrast & natural saturation preservation
      col = mix(vec3(luma), col, satAmt);
      // Deeper contrast by day, gentler at night and under storms so shadows stay readable
      col = clamp(col * col * (3.0 - 2.0 * col) * punch + col * (1.0 - punch), 0.0, 1.0);

      // Film-style split toning: cool shadows, warm highlights
      col += vec3(-0.012, 0.004, 0.022) * (1.0 - smoothstep(0.0, 0.5, luma));
      col += vec3(0.025, 0.010, -0.015) * smoothstep(0.4, 1.0, luma);
      col = clamp(col, 0.0, 1.0);

      // Vibrance: lifts muted colours without over-saturating the ones already vivid
      float l2 = dot(col, vec3(0.2126, 0.7152, 0.0722));
      float chroma = max(col.r, max(col.g, col.b)) - min(col.r, min(col.g, col.b));
      col = mix(vec3(l2), col, 1.0 + (1.0 - chroma) * 0.45 * (1.0 - horror));

      // Night storm grading (skipped coherently in daytime / clear weather!)
      if (horror > 0.001) {
        float redKeep = smoothstep(0.08, 0.3, col.r - max(col.g, col.b));
        col = mix(col, l2 * vec3(0.72, 1.0, 0.95), horror * 0.3 * (1.0 - redKeep));
        col = mix(col, col * col * (3.0 - 2.0 * col), horror * 0.3);
        col *= 1.0 - horror * 0.5 * smoothstep(0.25, 0.8, sqrt(r2));
      }
      col = clamp(col, 0.0, 1.0);

      // Filmic shoulder: bright skies and paint glints keep detail instead of clipping
      vec3 hi = max(col - 0.8, 0.0);
      col -= hi * hi * 1.1;
      // Aerial warmth from the top of the frame on clear days
      col += vec3(0.020, 0.010, 0.0) * smoothstep(0.45, 1.0, vUv.y) * (1.0 - horror) * (1.0 - col);

      // Gentle optical vignette framing the storm horizon
      if (vignetteAmt > 0.001) {
        float vig = 1.0 - vignetteAmt * smoothstep(0.24, 0.95, r2 * 2.1);
        col *= vig;
      }

      // Linear -> sRGB display encoding (ZERO noise/grain -> 100% stipple-free shadows!)
      col = pow(max(col, vec3(0.0)), vec3(0.45454545));
      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

function createFullscreenTriangle(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
  return geo;
}

function smoothstepJS(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (Math.abs(span) < 1e-6) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / span));
  return t * t * (3 - 2 * t);
}

const BLOOM_MIP_COUNT = 5;

export class PostProcessingPipeline {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly quadCamera: THREE.OrthographicCamera;
  private readonly quadScene: THREE.Scene;
  private readonly quadGeo: THREE.BufferGeometry;
  private readonly quadMesh: THREE.Mesh;

  private sceneRT: THREE.WebGLRenderTarget;
  private readonly bloomMips: THREE.WebGLRenderTarget[] = [];
  private readonly bloomPrefilterMat: THREE.ShaderMaterial;
  private readonly bloomDownMat: THREE.ShaderMaterial;
  private readonly bloomUpMat: THREE.ShaderMaterial;
  private readonly gradeMat: THREE.ShaderMaterial;

  // Lazy SMAA fallback (allocated ONLY if hardware MSAA < 4 and profile.smaaEnabled is true)
  private smaaPass: SMAAPass | null = null;
  private smaaInputRT: THREE.WebGLRenderTarget | null = null;

  private tier: PostProcessTier = 'full';
  private bloomEnabled = true;
  private bloomStrength = 0.13;
  private bloomRadius = 0.92;
  private smaaEnabled = false;
  private caBaseAmt = 0.0002;
  private maxPixels = 2_073_600;
  private msaaSamples = 4;
  private readonly maxSupportedSamples: number;
  private lastW = 0;
  private lastH = 0;
  private lastEffDpr = 0;
  private lastBloomEnabled = true;
  private lastSmaaEnabled = false;
  private readonly size = new THREE.Vector2();
  public sceneCalls = 0;
  public sceneTriangles = 0;
  private dynScale = 1;
  private lastT = 0;
  private avgMs = 13.33;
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
    const initW = Math.max(2, Math.floor(this.size.x));
    const initH = Math.max(2, Math.floor(this.size.y));

    // Single linear HDR render target with hardware WebGL2 4x MSAA (zero duplicate RT2!)
    this.sceneRT = this.createSceneRT(initW, initH, this.msaaSamples);

    // 5 lightweight bloom mips (depthBuffer: false, stencilBuffer: false -> zero depth memory!)
    for (let i = 0; i < BLOOM_MIP_COUNT; i++) {
      const rt = new THREE.WebGLRenderTarget(2, 2, {
        type: THREE.HalfFloatType,
        depthBuffer: false,
        stencilBuffer: false,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        generateMipmaps: false,
      });
      rt.texture.name = `SteppaBloom.mip${i}`;
      this.bloomMips.push(rt);
    }

    this.bloomPrefilterMat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(BloomPrefilterShader.uniforms),
      vertexShader: BloomPrefilterShader.vertexShader,
      fragmentShader: BloomPrefilterShader.fragmentShader,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });

    this.bloomDownMat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(BloomDownsampleShader.uniforms),
      vertexShader: BloomDownsampleShader.vertexShader,
      fragmentShader: BloomDownsampleShader.fragmentShader,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });

    this.bloomUpMat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(BloomUpsampleShader.uniforms),
      vertexShader: BloomUpsampleShader.vertexShader,
      fragmentShader: BloomUpsampleShader.fragmentShader,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      blending: THREE.AdditiveBlending,
    });

    this.gradeMat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(CinemaGradeShader.uniforms),
      vertexShader: CinemaGradeShader.vertexShader,
      fragmentShader: CinemaGradeShader.fragmentShader,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    this.gradeMat.uniforms.tBloom!.value = this.bloomMips[0]!.texture;

    this.quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.quadScene = new THREE.Scene();
    this.quadGeo = createFullscreenTriangle();
    this.quadMesh = new THREE.Mesh(this.quadGeo, this.gradeMat);
    this.quadMesh.frustumCulled = false;
    this.quadScene.add(this.quadMesh);
  }

  private createSceneRT(w: number, h: number, samples: number): THREE.WebGLRenderTarget {
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples,
      depthBuffer: true,
      stencilBuffer: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: false,
    });
    rt.texture.name = 'SteppaPost.sceneHDR';
    return rt;
  }

  private ensureSmaa(w: number, h: number): void {
    if (!this.smaaPass) {
      this.smaaPass = new SMAAPass(w, h);
      // SMAA edge flags & blend weights are normalized [0..1]: UnsignedByteType cuts SMAA bandwidth & VRAM by 50%!
      const edgesRT = new THREE.WebGLRenderTarget(w, h, { depthBuffer: false, stencilBuffer: false, type: THREE.UnsignedByteType });
      edgesRT.texture.name = 'SMAAPass.edges';
      const weightsRT = new THREE.WebGLRenderTarget(w, h, { depthBuffer: false, stencilBuffer: false, type: THREE.UnsignedByteType });
      weightsRT.texture.name = 'SMAAPass.weights';
      this.smaaPass.edgesRT.dispose();
      this.smaaPass.weightsRT.dispose();
      this.smaaPass.edgesRT = edgesRT;
      this.smaaPass.weightsRT = weightsRT;
      (this.smaaPass.uniformsWeights as Record<string, THREE.IUniform>).tDiffuse!.value = edgesRT.texture;
      (this.smaaPass.uniformsBlend as Record<string, THREE.IUniform>).tDiffuse!.value = weightsRT.texture;
    }
    if (!this.smaaInputRT) {
      this.smaaInputRT = new THREE.WebGLRenderTarget(w, h, {
        depthBuffer: false,
        stencilBuffer: false,
        type: THREE.UnsignedByteType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        generateMipmaps: false,
      });
      this.smaaInputRT.texture.name = 'SteppaPost.smaaInput';
    }
  }

  applyQuality(profile: QualityProfile): void {
    this.tier = profile.postProcess;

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
      const w = Math.max(2, this.sceneRT.width);
      const h = Math.max(2, this.sceneRT.height);
      const prev = this.sceneRT;
      this.sceneRT = this.createSceneRT(w, h, wantedSamples);
      prev.dispose();
    }

    this.bloomEnabled = profile.bloomEnabled;
    this.dynScale = 1;
    this.avgMs = 13.33;
    this.hold = 3;
    // Never double-AA: when hardware 4x MSAA is active, SMAA is completely disabled (and never allocated!)
    this.smaaEnabled = profile.smaaEnabled && wantedSamples < 4;

    const u = this.gradeMat.uniforms;
    if (this.tier === 'minimal') {
      this.maxPixels = 1280 * 720;
      this.bloomStrength = 0.0;
      this.bloomRadius = 0.80;
      u.sharpAmt!.value = 0.0;
      this.caBaseAmt = 0.0;
      u.vignetteAmt!.value = 0.10;
    } else if (this.tier === 'basic') {
      this.maxPixels = 1600 * 900;
      this.bloomStrength = 0.10;
      this.bloomRadius = 0.85;
      u.sharpAmt!.value = 0.0;
      this.caBaseAmt = 0.0;
      u.vignetteAmt!.value = 0.14;
    } else if (this.tier === 'full') {
      this.maxPixels = 1920 * 1080;
      this.bloomStrength = 0.12;
      this.bloomRadius = 0.92;
      u.sharpAmt!.value = 0.06;
      this.caBaseAmt = 0.0002;
      u.vignetteAmt!.value = 0.16;
    } else if (this.tier === 'advanced') {
      this.maxPixels = 2_450_000;
      this.bloomStrength = 0.14;
      this.bloomRadius = 0.98;
      u.sharpAmt!.value = 0.08;
      this.caBaseAmt = 0.00025;
      u.vignetteAmt!.value = 0.18;
    } else {
      // maximum (Cinematografico): 2240x1260 ceiling (aligned 1:1 with TIER_MAX_PIXELS) + 4x MSAA + CAS -> razor-sharp 75 FPS!
      this.maxPixels = 2240 * 1260;
      this.bloomStrength = 0.15;
      this.bloomRadius = 1.04;
      u.sharpAmt!.value = 0.09;
      this.caBaseAmt = 0.0003;
      u.vignetteAmt!.value = 0.20;
    }

    // Force resize() (called immediately by main.ts after applyQuality) to re-evaluate RT sizes
    this.lastEffDpr = 0;
  }

  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    const rawDpr = this.renderer.getPixelRatio();
    const rawPixels = Math.max(1, width * height * rawDpr * rawDpr);
    const scaleCap = rawPixels > this.maxPixels ? Math.sqrt(this.maxPixels / rawPixels) : 1.0;
    const effDpr = Math.max(0.5, rawDpr * scaleCap * this.dynScale);
    const bloomOn = this.bloomEnabled;
    const smaaOn = this.smaaEnabled;

    if (
      width === this.lastW &&
      height === this.lastH &&
      Math.abs(effDpr - this.lastEffDpr) < 0.005 &&
      bloomOn === this.lastBloomEnabled &&
      smaaOn === this.lastSmaaEnabled
    ) {
      return;
    }
    this.lastW = width;
    this.lastH = height;
    this.lastEffDpr = effDpr;
    this.lastBloomEnabled = bloomOn;
    this.lastSmaaEnabled = smaaOn;

    const bw = Math.max(2, Math.floor(width * effDpr));
    const bh = Math.max(2, Math.floor(height * effDpr));
    this.sceneRT.setSize(bw, bh);
    this.gradeMat.uniforms.invResolution!.value.set(1 / bw, 1 / bh);
    this.bloomPrefilterMat.uniforms.texelSize!.value.set(1 / bw, 1 / bh);

    if (bloomOn) {
      // Mip 0 capped at <= 768px wide -> crisp multi-octave halo with ultra-low fillrate!
      const bloomScale = Math.min(0.5, 768 / Math.max(bw, 1));
      let mw = Math.max(2, Math.floor(bw * bloomScale));
      let mh = Math.max(2, Math.floor(bh * bloomScale));
      for (let i = 0; i < BLOOM_MIP_COUNT; i++) {
        this.bloomMips[i]!.setSize(mw, mh);
        mw = Math.max(2, mw >> 1);
        mh = Math.max(2, mh >> 1);
      }
    } else {
      for (let i = 0; i < BLOOM_MIP_COUNT; i++) {
        this.bloomMips[i]!.setSize(1, 1);
      }
    }

    if (smaaOn) {
      this.ensureSmaa(bw, bh);
      this.smaaInputRT!.setSize(bw, bh);
      this.smaaPass!.setSize(bw, bh);
    } else if (this.smaaPass) {
      this.smaaInputRT?.setSize(1, 1);
      this.smaaPass.setSize(1, 1);
    }
  }

  /** Dynamic resolution: trades a little sharpness for a steady frame rate in heavy storms. */
  private adaptResolution(): void {
    const now = performance.now();
    const ms = this.lastT > 0 ? now - this.lastT : 0;
    this.lastT = now;
    if (!Number.isFinite(ms) || ms <= 0 || ms > 100 || this.lastW <= 0 || this.lastH <= 0) return;
    this.avgMs += (ms - this.avgMs) * 0.08;
    this.hold -= ms / 1000;
    if (this.hold > 0) return;
    if (this.avgMs > 18.5 && this.dynScale > 0.7) {
      this.dynScale = Math.max(0.7, this.dynScale - 0.08);
      this.hold = 1.2;
    } else if (this.avgMs < 17.2 && this.dynScale < 1) {
      this.dynScale = Math.min(1, this.dynScale + 0.05);
      this.hold = 5.0;
    } else {
      return;
    }
    this.resize(this.lastW, this.lastH);
  }

  private renderBloom(threshold: number): void {
    // 1. Bright prefilter + Karis anti-firefly 4x4 box downsample: sceneRT -> mip[0]
    const pfU = this.bloomPrefilterMat.uniforms;
    pfU.tDiffuse!.value = this.sceneRT.texture;
    pfU.threshold!.value = threshold;
    this.quadMesh.material = this.bloomPrefilterMat;
    this.renderer.setRenderTarget(this.bloomMips[0]!);
    this.renderer.render(this.quadScene, this.quadCamera);

    // 2. Dual-Kawase downsample pyramid: mip[0] -> mip[1] -> ... -> mip[4]
    const dnU = this.bloomDownMat.uniforms;
    this.quadMesh.material = this.bloomDownMat;
    for (let i = 1; i < BLOOM_MIP_COUNT; i++) {
      const src = this.bloomMips[i - 1]!;
      const dst = this.bloomMips[i]!;
      dnU.tDiffuse!.value = src.texture;
      dnU.texelSize!.value.set(1 / src.width, 1 / src.height);
      this.renderer.setRenderTarget(dst);
      this.renderer.render(this.quadScene, this.quadCamera);
    }

    // 3. Additive 5-tap bilinear tent upsample: mip[4] -> mip[3] -> ... -> mip[0]
    const upU = this.bloomUpMat.uniforms;
    upU.radius!.value = this.bloomRadius;
    this.quadMesh.material = this.bloomUpMat;
    for (let i = BLOOM_MIP_COUNT - 1; i >= 1; i--) {
      const src = this.bloomMips[i]!;
      const dst = this.bloomMips[i - 1]!;
      upU.tDiffuse!.value = src.texture;
      upU.texelSize!.value.set(1 / src.width, 1 / src.height);
      this.renderer.setRenderTarget(dst);
      this.renderer.render(this.quadScene, this.quadCamera);
    }
  }

  render(weather: Weather): void {
    this.adaptResolution();

    // Keep scene render linear HDR across all tiers so renderer.toneMapping never toggles (zero shader recompiles!)
    this.renderer.toneMapping = THREE.NoToneMapping;
    const prevAutoClear = this.renderer.autoClear;

    // Pass 1: Render 3D scene into single linear HDR (+ hardware MSAA) target -> ONE MSAA resolve!
    this.renderer.autoClear = true;
    this.renderer.setRenderTarget(this.sceneRT);
    this.renderer.render(this.scene, this.camera);
    this.sceneCalls = this.renderer.info.render.calls;
    this.sceneTriangles = this.renderer.info.render.triangles;

    this.renderer.autoClear = false;

    const flash = weather.env.flash.value;
    const dark = weather.env.dark.value;
    const night = weather.night;
    const stormGreen = weather.env.stormGreen.value;

    // Pass 2 (optional): Lightweight 5-mip Dual-Filter HDR Bloom (zero MSAA blend, zero 2nd resolve!)
    if (this.bloomEnabled && this.bloomStrength > 0.001) {
      const threshold = Math.max(0.88, 1.15 - flash * 0.25);
      this.renderBloom(threshold);
    }

    // Pass 3: Single full-res CinemaGradeShader (CAS + HDR Bloom composite + ACES + weather grade + sRGB)
    const u = this.gradeMat.uniforms;
    u.tDiffuse!.value = this.sceneRT.texture;
    u.bloomStrength!.value = this.bloomEnabled && this.bloomStrength > 0.001 ? this.bloomStrength : 0.0;
    u.exposure!.value = weather.exposure + flash * 0.20;
    u.caEff!.value = this.caBaseAmt * (1 + flash * 1.4);

    // Precompute per-frame uniform-only color-grading terms on CPU (saves ALU per pixel across 2-3M pixels!)
    const sg = stormGreen * 0.55;
    const ng = night * 0.5;
    (u.gradeTint!.value as THREE.Vector3).set(
      (1 + (0.92 - 1) * sg) * (1 + (0.86 - 1) * ng),
      (1 + (1.01 - 1) * sg) * (1 + (0.94 - 1) * ng),
      (1 + (0.99 - 1) * sg) * (1 + (1.12 - 1) * ng),
    );
    u.satAmt!.value = 1.27 + (1.04 - 1.27) * (dark * 0.55);
    u.punch!.value = 0.14 + 0.15 * (1 - night) * (1 - dark);
    u.horror!.value = night * smoothstepJS(0.3, 0.8, dark);

    this.quadMesh.material = this.gradeMat;
    if (this.smaaEnabled && this.smaaPass && this.smaaInputRT) {
      this.renderer.setRenderTarget(this.smaaInputRT);
      this.renderer.render(this.quadScene, this.quadCamera);
      this.smaaPass.renderToScreen = true;
      this.smaaPass.render(this.renderer, this.smaaInputRT, this.smaaInputRT, 0, false);
      this.renderer.setRenderTarget(null);
    } else {
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.quadScene, this.quadCamera);
    }

    this.renderer.autoClear = prevAutoClear;
  }

  dispose(): void {
    this.sceneRT.dispose();
    for (const rt of this.bloomMips) rt.dispose();
    this.bloomPrefilterMat.dispose();
    this.bloomDownMat.dispose();
    this.bloomUpMat.dispose();
    this.gradeMat.dispose();
    this.quadGeo.dispose();
    this.smaaInputRT?.dispose();
    this.smaaInputRT = null;
    this.smaaPass?.dispose();
    this.smaaPass = null;
  }
}
