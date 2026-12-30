import * as THREE from 'three';

export type QualityLevel = 0 | 1 | 2 | 3 | 4;
export type PostProcessTier = 'minimal' | 'basic' | 'full' | 'advanced' | 'maximum';

export interface QualityProfile {
  level: QualityLevel;
  id: 'low' | 'medium' | 'high' | 'ultra' | 'cinematic';
  name: string;
  pixelRatioMax: number;
  anisotropy: number;
  textureMipBias: number;
  maxTextureSize: number;
  maxDetailTextureSize: number;
  shadowsEnabled: boolean;
  shadowMapSize: number;
  shadowDistance: number;
  shadowRadius: number;
  headlightShadows: boolean;
  wheatNearSpacing: number;
  wheatFarSpacing: number;
  wheatNearRadius: number;
  wheatFarRadius: number;
  cloudScale: number;
  cloudSteps: number;
  tornadoSteps: number;
  tornadoDebrisCount: number;
  rainCount: number;
  hailCount: number;
  particleBudget: number;
  propDrawDistance: number;
  propDensity: number;
  postProcess: PostProcessTier;
  bloomEnabled: boolean;
  smaaEnabled: boolean;
  iblUpdateInterval: number;
}

export const QUALITY_PROFILES: readonly QualityProfile[] = [
  {
    level: 0,
    id: 'low',
    name: 'Basso',
    pixelRatioMax: 1.0,
    anisotropy: 1,
    textureMipBias: 1.0,
    maxTextureSize: 512,
    maxDetailTextureSize: 512,
    shadowsEnabled: true,
    shadowMapSize: 512,
    shadowDistance: 36,
    shadowRadius: 1,
    headlightShadows: false,
    wheatNearSpacing: 0.78,
    wheatFarSpacing: 3.1,
    wheatNearRadius: 26,
    wheatFarRadius: 100,
    cloudScale: 0.3,
    cloudSteps: 20,
    tornadoSteps: 24,
    tornadoDebrisCount: 500,
    rainCount: 2200,
    hailCount: 400,
    particleBudget: 260,
    propDrawDistance: 170,
    propDensity: 0.4,
    postProcess: 'minimal',
    bloomEnabled: false,
    smaaEnabled: false,
    iblUpdateInterval: 5.0,
  },
  {
    level: 1,
    id: 'medium',
    name: 'Medio',
    pixelRatioMax: 1.05,
    anisotropy: 2,
    textureMipBias: 0.4,
    maxTextureSize: 1024,
    maxDetailTextureSize: 512,
    shadowsEnabled: true,
    shadowMapSize: 1024,
    shadowDistance: 48,
    shadowRadius: 2,
    headlightShadows: false,
    wheatNearSpacing: 0.6,
    wheatFarSpacing: 2.5,
    wheatNearRadius: 34,
    wheatFarRadius: 128,
    cloudScale: 0.35,
    cloudSteps: 28,
    tornadoSteps: 32,
    tornadoDebrisCount: 950,
    rainCount: 4000,
    hailCount: 800,
    particleBudget: 480,
    propDrawDistance: 250,
    propDensity: 0.65,
    postProcess: 'basic',
    bloomEnabled: true,
    smaaEnabled: false,
    iblUpdateInterval: 3.5,
  },
  {
    level: 2,
    id: 'high',
    name: 'Alto',
    pixelRatioMax: 1.15,
    anisotropy: 4,
    textureMipBias: 0.0,
    maxTextureSize: 1024,
    maxDetailTextureSize: 1024,
    shadowsEnabled: true,
    shadowMapSize: 2048,
    shadowDistance: 56,
    shadowRadius: 2.2,
    headlightShadows: false,
    wheatNearSpacing: 0.5,
    wheatFarSpacing: 2.1,
    wheatNearRadius: 40,
    wheatFarRadius: 148,
    cloudScale: 0.39,
    cloudSteps: 34,
    tornadoSteps: 38,
    tornadoDebrisCount: 1500,
    rainCount: 5800,
    hailCount: 1150,
    particleBudget: 720,
    propDrawDistance: 340,
    propDensity: 0.85,
    postProcess: 'full',
    bloomEnabled: true,
    smaaEnabled: true,
    iblUpdateInterval: 2.8,
  },
  {
    level: 3,
    id: 'ultra',
    name: 'Ultra',
    pixelRatioMax: 1.25,
    anisotropy: 8,
    textureMipBias: 0.0,
    maxTextureSize: 1024,
    maxDetailTextureSize: 1024,
    shadowsEnabled: true,
    shadowMapSize: 2048,
    shadowDistance: 62,
    shadowRadius: 2.4,
    headlightShadows: false,
    wheatNearSpacing: 0.46,
    wheatFarSpacing: 1.95,
    wheatNearRadius: 42,
    wheatFarRadius: 160,
    cloudScale: 0.43,
    cloudSteps: 40,
    tornadoSteps: 42,
    tornadoDebrisCount: 2000,
    rainCount: 6800,
    hailCount: 1350,
    particleBudget: 950,
    propDrawDistance: 400,
    propDensity: 1.0,
    postProcess: 'advanced',
    bloomEnabled: true,
    smaaEnabled: true,
    iblUpdateInterval: 2.4,
  },
  {
    level: 4,
    id: 'cinematic',
    name: 'Cinematografico',
    pixelRatioMax: 1.35,
    anisotropy: 16,
    textureMipBias: -0.15,
    maxTextureSize: 1024,
    maxDetailTextureSize: 1024,
    shadowsEnabled: true,
    shadowMapSize: 2560,
    shadowDistance: 70,
    shadowRadius: 2.6,
    headlightShadows: false,
    wheatNearSpacing: 0.43,
    wheatFarSpacing: 1.8,
    wheatNearRadius: 45,
    wheatFarRadius: 172,
    cloudScale: 0.48,
    cloudSteps: 46,
    tornadoSteps: 48,
    tornadoDebrisCount: 2500,
    rainCount: 7800,
    hailCount: 1600,
    particleBudget: 1200,
    propDrawDistance: 450,
    propDensity: 1.0,
    postProcess: 'maximum',
    bloomEnabled: true,
    smaaEnabled: true,
    iblUpdateInterval: 2.0,
  },
] as const;

/** Per-tier total drawing-buffer pixel cap (aligned 1:1 with PostProcessingPipeline HDR RT ceilings for 75 FPS!). */
const TIER_MAX_PIXELS = [1_166_400, 1_440_000, 2_073_600, 2_450_000, 2_822_400] as const;

export function detectDeviceTier(renderer: THREE.WebGLRenderer): QualityLevel {
  const gl = renderer.getContext();
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  const cores = navigator.hardwareConcurrency || 4;
  const maxTex = renderer.capabilities.maxTextureSize || 4096;

  let gpuName = '';
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) gpuName = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
  } catch {
    /* ignore */
  }

  const lowGpu = /SwiftShader|llvmpipe|Intel\(R\) HD|Intel\(R\) UHD|Mali-G5|Adreno \(TM\) 5|Apple A1[0-2]/i.test(gpuName);
  const highGpu = /RTX|RX 6|RX 7|RX 8|RX 9|Radeon RX|GTX 16|GTX 10[78]|Arc [AB][57]|M[2-5]|Apple GPU/i.test(gpuName);

  if (isMobile || maxTex <= 2048) return 0;
  if (lowGpu || cores <= 4) return 1;
  if (highGpu && cores >= 8 && maxTex >= 8192) return 3;
  return 2;
}

export class GraphicsQualityManager {
  private _level: QualityLevel;
  private _auto: boolean;
  private readonly listeners = new Set<(profile: QualityProfile) => void>();
  private readonly renderer: THREE.WebGLRenderer;
  private readonly resolvedProfiles: readonly QualityProfile[];
  private emaFrameMs = 16.67;
  private lowTimer = 0;
  private steadyTimer = 0;
  private cooldown = 3.0;
  private failedUpgradeLevel = -1;

  constructor(renderer: THREE.WebGLRenderer, initialLevel?: number, auto = false) {
    this.renderer = renderer;
    const maxAnisotropy = Math.min(16, renderer.capabilities.getMaxAnisotropy());
    const maxShadowCap = renderer.capabilities.maxTextureSize >= 4096 ? 4096 : 2048;
    // Pre-clamp all 5 tiers once so `profile` getter is a zero-allocation O(1) lookup
    this.resolvedProfiles = QUALITY_PROFILES.map((p) => ({
      ...p,
      anisotropy: Math.min(p.anisotropy, maxAnisotropy),
      shadowMapSize: Math.min(p.shadowMapSize, maxShadowCap),
    }));
    this._auto = auto;
    const detected = detectDeviceTier(renderer);
    const clamped =
      initialLevel !== undefined && initialLevel >= 0 && initialLevel < QUALITY_PROFILES.length
        ? (initialLevel as QualityLevel)
        : detected;
    this._level = clamped;
    this.applyRendererSettings();
  }

  get level(): QualityLevel {
    return this._level;
  }

  get auto(): boolean {
    return this._auto;
  }

  get profile(): QualityProfile {
    return this.resolvedProfiles[this._level]!;
  }

  get fpsEstimate(): number {
    return this.emaFrameMs > 0.1 ? 1000 / this.emaFrameMs : 60;
  }

  get frameTimeMs(): number {
    return this.emaFrameMs;
  }

  setAuto(enabled: boolean): void {
    this._auto = enabled;
    this.lowTimer = 0;
    this.steadyTimer = 0;
    this.cooldown = 2.0;
    this.failedUpgradeLevel = -1;
  }

  setLevel(level: number, disableAuto = false): void {
    if (disableAuto) {
      this._auto = false;
      this.failedUpgradeLevel = -1;
    }
    const clamped = Math.max(0, Math.min(QUALITY_PROFILES.length - 1, Math.round(level))) as QualityLevel;
    if (clamped === this._level) return;
    this._level = clamped;
    this.emaFrameMs = 15.0;
    this.lowTimer = 0;
    this.steadyTimer = 0;
    this.cooldown = 3.5;
    this.applyRendererSettings();
    const prof = this.resolvedProfiles[this._level]!;
    for (const fn of this.listeners) fn(prof);
  }

  cycle(): QualityProfile {
    const next = ((this._level + 1) % QUALITY_PROFILES.length) as QualityLevel;
    this.setLevel(next, true);
    return this.resolvedProfiles[this._level]!;
  }

  subscribe(listener: (profile: QualityProfile) => void): () => void {
    this.listeners.add(listener);
    listener(this.resolvedProfiles[this._level]!);
    return () => this.listeners.delete(listener);
  }

  /** Computes effective pixelRatio honoring both tier cap and total drawing-buffer pixel budget. */
  syncPixelRatio(width = window.innerWidth, height = window.innerHeight): number {
    if (width <= 0 || height <= 0) return this.renderer.getPixelRatio();
    const p = this.resolvedProfiles[this._level]!;
    const rawDpr = window.devicePixelRatio || 1;
    let dpr = Math.min(rawDpr, p.pixelRatioMax);
    const area = Math.max(1, width * height);
    const maxPixels = TIER_MAX_PIXELS[this._level]!;
    if (area * dpr * dpr > maxPixels) {
      dpr = Math.max(0.5, Math.sqrt(maxPixels / area));
    }
    dpr = Math.round(dpr * 100) / 100;
    if (Math.abs(this.renderer.getPixelRatio() - dpr) > 0.01) {
      this.renderer.setPixelRatio(dpr);
    }
    return dpr;
  }

  private applyRendererSettings(): void {
    const p = this.resolvedProfiles[this._level]!;
    this.syncPixelRatio();
    this.renderer.shadowMap.enabled = p.shadowsEnabled;
  }

  /** Call once per frame with real wall-clock delta in seconds. */
  sampleFrame(realDt: number): void {
    if (realDt <= 0 || realDt > 0.25) return;
    const ms = realDt * 1000;
    this.emaFrameMs += (ms - this.emaFrameMs) * 0.06;

    if (!this._auto) return;
    if (this.cooldown > 0) {
      this.cooldown -= realDt;
      return;
    }

    // Downgrade smoothly if sustained below ~47 FPS (21 ms); remember failed level to prevent ping-ponging!
    if (this.emaFrameMs > 21.0 && this._level > 0) {
      this.lowTimer += realDt;
      this.steadyTimer = 0;
      if (this.lowTimer > 2.2) {
        this.failedUpgradeLevel = this._level;
        this.setLevel(this._level - 1, false);
      }
    } else if (this.emaFrameMs <= 17.4 && ms <= 19.5 && this._level < 3) {
      // Upgrade smoothly when holding rock-solid 60Hz/75Hz stability (3x longer hold before retrying a downgraded tier!)
      const nextLevel = this._level + 1;
      const requiredSteady = nextLevel === this.failedUpgradeLevel ? 22.5 : 7.5;
      this.steadyTimer += realDt;
      this.lowTimer = 0;
      if (this.steadyTimer > requiredSteady) {
        this.failedUpgradeLevel = -1;
        this.setLevel(nextLevel, false);
      }
    } else {
      this.lowTimer = Math.max(0, this.lowTimer - realDt * 0.5);
      this.steadyTimer = Math.max(0, this.steadyTimer - realDt * 0.5);
    }
  }
}
