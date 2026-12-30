import * as THREE from 'three';
import { audio, isAudioReady } from '../audio/audio';
import type { Weather } from './WeatherSystem';

const MAX_SEGS = 1400; // pre-allocated pooled segment capacity (main bolt + branches + forks)
const THUNDER_VARIANTS = 3;
const THUNDER_RATE = 11025; // >13x Nyquist for 420 Hz lowpass thunder rumble (4x faster bake, 4x less RAM)

/**
 * Branched 3D Volumetric Lightning System:
 * - Zero per-strike BufferGeometry allocations (reuses fixed DynamicDrawUsage quad ribbon buffers with subrange uploads)
 * - Renders blazing HDR white-violet core + wide electric-blue atmospheric glow halo (triggers Bloom!)
 * - forceSinglePass prevents Three.js transparent DoubleSide 2-pass duplication (cuts lightning draw calls in half!)
 * - Authentic multi-flicker re-strike envelope (2-4 sub-pulses over ~0.28s)
 * - Drives weather.env.flash + flashPos for terrain, cloud, truck, wheat & LightingSystem.flashLight
 * - Supports both dramatic Cloud-to-Ground forked bolts and distant Cloud-to-Cloud sheet flashes
 * - Incrementally bakes low-rate thunder AudioBuffers on demand so the first strike causes zero frame hitch
 */
export class LightningSystem {
  private readonly coreMesh: THREE.Mesh;
  private readonly haloMesh: THREE.Mesh;
  private readonly coreGeo: THREE.BufferGeometry;
  private readonly haloGeo: THREE.BufferGeometry;
  private readonly corePosAttr: THREE.BufferAttribute;
  private readonly haloPosAttr: THREE.BufferAttribute;
  private readonly corePos: Float32Array;
  private readonly haloPos: Float32Array;
  private readonly coreMat: THREE.ShaderMaterial;
  private readonly haloMat: THREE.ShaderMaterial;

  private readonly segA: THREE.Vector3[] = [];
  private readonly segB: THREE.Vector3[] = [];
  private readonly segW: Float32Array = new Float32Array(MAX_SEGS);
  private segCount = 0;

  private active = false;
  private age = 0;
  private duration = 0.28;
  private waitBolt = 3.5;
  private waitSheet = 2.0;

  private readonly thunderBuffers: (AudioBuffer | null)[] = [null, null, null];
  private readonly tmpMid = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpView = new THREE.Vector3();
  private readonly tmpSide = new THREE.Vector3();

  constructor(scene: THREE.Scene) {
    for (let i = 0; i < MAX_SEGS; i++) {
      this.segA.push(new THREE.Vector3());
      this.segB.push(new THREE.Vector3());
    }

    const buildRibbon = (hdrScale: number, halo: boolean) => {
      const pos = new Float32Array(MAX_SEGS * 4 * 3);
      const uv = new Float32Array(MAX_SEGS * 4 * 2);
      const idx = new Uint16Array(MAX_SEGS * 6);
      for (let i = 0; i < MAX_SEGS; i++) {
        const v = i * 4;
        const uo = i * 8;
        uv[uo] = 0; uv[uo + 1] = 0;
        uv[uo + 2] = 1; uv[uo + 3] = 0;
        uv[uo + 4] = 0; uv[uo + 5] = 1;
        uv[uo + 6] = 1; uv[uo + 7] = 1;
        const io = i * 6;
        idx[io] = v; idx[io + 1] = v + 1; idx[io + 2] = v + 2;
        idx[io + 3] = v + 2; idx[io + 4] = v + 1; idx[io + 5] = v + 3;
      }
      const g = new THREE.BufferGeometry();
      const posAttr = new THREE.BufferAttribute(pos, 3);
      posAttr.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute('position', posAttr);
      g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      g.setDrawRange(0, 0);

      const m = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        forceSinglePass: true,
        uniforms: {
          intensity: { value: 0 },
          hdr: { value: hdrScale },
        },
        vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
        fragmentShader: /* glsl */ `
          uniform float intensity, hdr;
          varying vec2 vUv;
          void main() {
            float edge = abs(vUv.x - 0.5) * 2.0;
            float falloff = ${halo ? 'pow(max(0.0, 1.0 - edge), 2.8)' : 'smoothstep(1.0, 0.15, edge)'};
            vec3 col = ${halo ? 'vec3(0.45, 0.64, 1.0)' : 'mix(vec3(0.75, 0.85, 1.0), vec3(1.0, 0.98, 1.0), falloff)'};
            gl_FragColor = vec4(col * hdr * intensity * falloff, falloff * intensity);
          }
        `,
      });
      const mesh = new THREE.Mesh(g, m);
      mesh.frustumCulled = false;
      mesh.visible = false;
      mesh.renderOrder = 5;
      scene.add(mesh);
      return { mesh, g, m, pos, posAttr };
    };

    const halo = buildRibbon(1.7, true);
    this.haloMesh = halo.mesh;
    this.haloGeo = halo.g;
    this.haloPosAttr = halo.posAttr;
    this.haloMat = halo.m;
    this.haloPos = halo.pos;

    const core = buildRibbon(9, false);
    this.coreMesh = core.mesh;
    this.coreGeo = core.g;
    this.corePosAttr = core.posAttr;
    this.coreMat = core.m;
    this.corePos = core.pos;
  }

  private getThunderBuffer(variant: number): AudioBuffer {
    const existing = this.thunderBuffers[variant];
    if (existing) return existing;
    const { ctx } = audio();
    const rate = THUNDER_RATE;
    const dur = 4.6;
    const len = Math.floor(rate * dur);
    const buf = ctx.createBuffer(1, len, rate);
    const d = buf.getChannelData(0);

    // One-pole lowpass coefficient adjusted for 11025 Hz rate (same cutoff feel as 0.992 at 48kHz)
    const lpKeep = 0.966;
    const lpGain = 0.18;
    const freq1 = 6 + variant * 2.5;
    const freq2 = 15 + variant * 3.5;
    const decayStep = Math.exp(-0.85 / rate);
    const attackInv = 4.5 / rate;
    let low = 0;
    let decay = 1;
    let mod = 0.86;

    for (let i = 0; i < len; i++) {
      if ((i & 15) === 0) {
        const t = i / rate;
        mod = 0.72 + 0.28 * Math.sin(t * freq1) + 0.14 * Math.cos(t * freq2);
      }
      const n = Math.random() * 2 - 1;
      low = low * lpKeep + n * lpGain;
      const attack = i * attackInv;
      const env = (attack < 1 ? attack : 1) * decay;
      decay *= decayStep;
      d[i] = low * env * mod;
    }
    this.thunderBuffers[variant] = buf;
    return buf;
  }

  private playThunder(distance: number, distantSheet: boolean): void {
    if (!isAudioReady()) return;
    try {
      const { ctx, ambientOut } = audio();
      if (ctx.state !== 'running') return;
      const variant = (Math.random() * THUNDER_VARIANTS) | 0;
      const src = ctx.createBufferSource();
      src.buffer = this.getThunderBuffer(variant);
      src.playbackRate.value = distantSheet ? 0.68 + Math.random() * 0.14 : 0.82 + Math.random() * 0.2;
      const lpf = ctx.createBiquadFilter();
      lpf.type = 'lowpass';
      lpf.frequency.value = distantSheet ? 240 : 420;
      const gain = new GainNode(ctx, { gain: 0 });
      // Very subtle single-thunder accent layered gently beneath audio/ambient/storm.mp3
      const vol = distantSheet
        ? Math.min(0.055, 70 / Math.max(250, distance))
        : Math.min(0.11, 150 / Math.max(200, distance));
      gain.gain.value = vol;
      src.connect(lpf).connect(gain).connect(ambientOut);
      src.onended = () => {
        src.disconnect();
        lpf.disconnect();
        gain.disconnect();
      };
      src.start(ctx.currentTime + Math.min(6.0, distance / 343));
    } catch {
      /* audio not resumed yet */
    }
  }

  private pushSeg(ax: number, ay: number, az: number, bx: number, by: number, bz: number, width: number): void {
    if (this.segCount >= MAX_SEGS) return;
    const i = this.segCount++;
    this.segA[i]!.set(ax, ay, az);
    this.segB[i]!.set(bx, by, bz);
    this.segW[i] = width;
  }

  private generateBranch(
    x: number,
    y: number,
    z: number,
    steps: number,
    width: number,
    spread: number,
    drop: number,
    depth: number,
  ): void {
    let cx = x, cy = y, cz = z;
    for (let i = 0; i < steps && cy > -5 && this.segCount < MAX_SEGS; i++) {
      const nx = cx + (Math.random() - 0.5) * spread;
      const ny = cy - drop * (0.75 + Math.random() * 0.55);
      const nz = cz + (Math.random() - 0.5) * spread;
      const w = width * (1 - (i / steps) * (depth === 2 ? 0.35 : 0.8)); // branches taper to a point
      // Fractal jag: split every step into 3 kinked sub-segments
      let px = cx, py = cy, pz = cz;
      for (let k = 1; k <= 3; k++) {
        const j = k < 3 ? spread * 0.22 : 0;
        const qx = cx + ((nx - cx) * k) / 3 + (Math.random() - 0.5) * j;
        const qy = cy + ((ny - cy) * k) / 3 + (Math.random() - 0.5) * j * 0.5;
        const qz = cz + ((nz - cz) * k) / 3 + (Math.random() - 0.5) * j;
        this.pushSeg(px, py, pz, qx, qy, qz, w);
        px = qx; py = qy; pz = qz;
      }
      if (depth > 0 && Math.random() < (depth === 2 ? 0.24 : 0.16)) {
        const subSteps = Math.max(3, Math.floor(steps * 0.42));
        this.generateBranch(nx, ny, nz, subSteps, w * 0.55, spread * 1.15, drop * 0.85, depth - 1);
      }
      cx = nx;
      cy = ny;
      cz = nz;
    }
  }

  private updateBillboards(camera: THREE.Camera): void {
    const segCount = this.segCount;
    if (segCount === 0) return;
    const camPos = camera.position;
    const corePos = this.corePos;
    const haloPos = this.haloPos;

    for (let i = 0; i < segCount; i++) {
      const a = this.segA[i]!;
      const b = this.segB[i]!;
      const wCore = this.segW[i]!;
      const wHalo = wCore * 9;

      // Cross of unnormalized (b - a) and (camPos - mid) yields exact ribbon side axis with 1 sqrt instead of 3
      this.tmpMid.addVectors(a, b).multiplyScalar(0.5);
      this.tmpDir.subVectors(b, a);
      this.tmpView.subVectors(camPos, this.tmpMid);
      this.tmpSide.crossVectors(this.tmpDir, this.tmpView);
      const lenSq = this.tmpSide.lengthSq();
      if (lenSq < 1e-6) this.tmpSide.set(1, 0, 0);
      else this.tmpSide.multiplyScalar(1 / Math.sqrt(lenSq));

      const sx = this.tmpSide.x;
      const sy = this.tmpSide.y;
      const sz = this.tmpSide.z;
      const cx = sx * wCore;
      const cy = sy * wCore;
      const cz = sz * wCore;
      const hx = sx * wHalo;
      const hy = sy * wHalo;
      const hz = sz * wHalo;
      const base = i * 12;

      // Core ribbon quad
      corePos[base] = a.x - cx;
      corePos[base + 1] = a.y - cy;
      corePos[base + 2] = a.z - cz;
      corePos[base + 3] = a.x + cx;
      corePos[base + 4] = a.y + cy;
      corePos[base + 5] = a.z + cz;
      corePos[base + 6] = b.x - cx;
      corePos[base + 7] = b.y - cy;
      corePos[base + 8] = b.z - cz;
      corePos[base + 9] = b.x + cx;
      corePos[base + 10] = b.y + cy;
      corePos[base + 11] = b.z + cz;

      // Wide bloom glow halo ribbon quad
      haloPos[base] = a.x - hx;
      haloPos[base + 1] = a.y - hy;
      haloPos[base + 2] = a.z - hz;
      haloPos[base + 3] = a.x + hx;
      haloPos[base + 4] = a.y + hy;
      haloPos[base + 5] = a.z + hz;
      haloPos[base + 6] = b.x - hx;
      haloPos[base + 7] = b.y - hy;
      haloPos[base + 8] = b.z - hz;
      haloPos[base + 9] = b.x + hx;
      haloPos[base + 10] = b.y + hy;
      haloPos[base + 11] = b.z + hz;
    }

    // Upload only the active segment subrange instead of full MAX_SEGS buffer
    const floatCount = segCount * 12;
    this.corePosAttr.clearUpdateRanges();
    this.corePosAttr.addUpdateRange(0, floatCount);
    this.corePosAttr.needsUpdate = true;

    this.haloPosAttr.clearUpdateRanges();
    this.haloPosAttr.addUpdateRange(0, floatCount);
    this.haloPosAttr.needsUpdate = true;

    this.coreGeo.setDrawRange(0, segCount * 6);
    this.haloGeo.setDrawRange(0, segCount * 6);
  }

  public strike(cell: THREE.Vector2, camera: THREE.Camera, weather: Weather): void {
    this.segCount = 0;
    const sx = cell.x + (Math.random() - 0.5) * 1450;
    const sz = cell.y + (Math.random() - 0.5) * 1450;
    const dx = sx - camera.position.x;
    const dz = sz - camera.position.z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    // Scale ribbon width softly with distance so bolts remain crisp up close AND legible 1.5km away
    const width = Math.max(1.2, Math.min(4.8, dist * 0.0024));

    this.generateBranch(sx, 710, sz, 22, width, 68, 36, 2);
    this.updateBillboards(camera);

    this.active = true;
    this.age = 0;
    this.duration = 0.42 + Math.random() * 0.2;
    // Set leader-stroke intensity immediately so frame 0 blazes in sync with weather.env.flash instead of reusing the prior bolt's decayed value!
    this.coreMat.uniforms.intensity!.value = 1.0;
    this.haloMat.uniforms.intensity!.value = 0.85;
    this.coreMesh.visible = this.haloMesh.visible = true;

    weather.env.flashPos.value.set(sx, 580, sz);
    weather.env.flash.value = Math.max(weather.env.flash.value, 1.0);
    this.playThunder(dist, false);
  }

  private triggerSheetFlash(cell: THREE.Vector2, camera: THREE.Camera, weather: Weather): void {
    const sx = cell.x + (Math.random() - 0.5) * 2200;
    const sz = cell.y + (Math.random() - 0.5) * 2200;
    const dx = sx - camera.position.x;
    const dz = sz - camera.position.z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    weather.env.flashPos.value.set(sx, 820, sz);
    weather.env.flash.value = Math.max(weather.env.flash.value, 0.35 + Math.random() * 0.3);
    if (Math.random() < 0.55) this.playThunder(dist + 400, true);
  }

  public update(dt: number, camera: THREE.Camera, cell: THREE.Vector2, weather: Weather): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    if (this.active) {
      this.age += dt;
      if (this.age >= this.duration) {
        this.active = false;
        this.coreMat.uniforms.intensity!.value = 0;
        this.haloMat.uniforms.intensity!.value = 0;
        this.coreMesh.visible = this.haloMesh.visible = false;
      } else {
        const u = this.age / this.duration;
        // Leader flash followed by two return strokes, with near-darkness in between
        const flicker = Math.max(Math.exp(-u * 12), 0.85 * Math.exp(-Math.abs(u - 0.38) * 20), 0.65 * Math.exp(-Math.abs(u - 0.68) * 16));
        const env = (1 - u * 0.5) * Math.max(0.06, flicker);
        this.coreMat.uniforms.intensity!.value = env;
        this.haloMat.uniforms.intensity!.value = env * 0.85;
        if (env > 0.55) {
          weather.env.flash.value = Math.max(weather.env.flash.value, env * 0.95);
        }
      }
    }

    if (weather.storm > 0.42) {
      const rate = 0.6 + weather.storm * 0.8;
      if ((this.waitBolt -= dt * rate) <= 0) {
        this.strike(cell, camera, weather);
        this.waitBolt = 2.8 + Math.random() * 8.5;
      }
      if ((this.waitSheet -= dt * rate) <= 0) {
        this.triggerSheetFlash(cell, camera, weather);
        this.waitSheet = 1.6 + Math.random() * 5.0;
      }
    }
  }

  public dispose(): void {
    this.coreGeo.dispose();
    this.haloGeo.dispose();
    this.coreMat.dispose();
    this.haloMat.dispose();
  }
}
