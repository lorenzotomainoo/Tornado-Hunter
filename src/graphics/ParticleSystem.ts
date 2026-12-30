import * as THREE from 'three';
import { getSoftParticleTexture } from './AssetManager';
import type { QualityProfile } from './GraphicsQualityManager';
import type { TruckTelemetry } from './VehicleRenderer';
import type { Weather } from './WeatherSystem';
import type { WindSystem } from './WindSystem';

const MAX_PARTICLES = 2200;
const MAX_DROPLETS = 720;
const DROP_BUDGET_TIERS = [220, 360, 500, 620, MAX_DROPLETS] as const;

export interface ParticlePlowEmitter {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly active: boolean;
  readonly speed: number;
}

export interface ParticleSmokeEmitter {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly intensity: number;
}

export interface ParticleExtraEmitters {
  readonly plowPoints?: readonly ParticlePlowEmitter[];
  readonly smokePoints?: readonly ParticleSmokeEmitter[];
}

/**
 * Zero-Allocation Dense-Compacted GPU-Instanced Environmental Particle System:
 * Single draw call rendering soft volumetric sprites for:
 * - Dry wheel dust plumes behind tires on dirt roads & steppe fields
 * - Wet tire water/mud spray splashes on rain-soaked asphalt & puddles
 * - Subtle truck exhaust smoke puffs
 * - Ground raindrop impact mist splashes around the vehicle
 * - Wind-swept steppe dust & flying golden straw/dust sheets during violent squalls & tornadoes
 */
export class ParticleSystem {
  private readonly mesh: THREE.Mesh;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly mat: THREE.ShaderMaterial;

  // Dedicated velocity-stretched glistening water-droplet spray system (0 draw calls when dry or parked!)
  private readonly dropMesh: THREE.Mesh;
  private readonly dropGeo: THREE.InstancedBufferGeometry;
  private readonly dropMat: THREE.ShaderMaterial;
  private readonly dropPosX = new Float32Array(MAX_DROPLETS);
  private readonly dropPosY = new Float32Array(MAX_DROPLETS);
  private readonly dropPosZ = new Float32Array(MAX_DROPLETS);
  private readonly dropVelX = new Float32Array(MAX_DROPLETS);
  private readonly dropVelY = new Float32Array(MAX_DROPLETS);
  private readonly dropVelZ = new Float32Array(MAX_DROPLETS);
  private readonly dropAge = new Float32Array(MAX_DROPLETS);
  private readonly dropMaxAge = new Float32Array(MAX_DROPLETS);
  private readonly dropSize = new Float32Array(MAX_DROPLETS);
  private readonly dropColR = new Float32Array(MAX_DROPLETS);
  private readonly dropColG = new Float32Array(MAX_DROPLETS);
  private readonly dropColB = new Float32Array(MAX_DROPLETS);
  private readonly dropBaseAlpha = new Float32Array(MAX_DROPLETS);
  private readonly dropGpuPosVel = new Float32Array(MAX_DROPLETS * 8);
  private readonly dropGpuColorU8 = new Uint8Array(MAX_DROPLETS * 4);
  private readonly dropPosVelBuf: THREE.InstancedInterleavedBuffer;
  private readonly dropColorAttr: THREE.InstancedBufferAttribute;
  private dropActiveCount = 0;
  private dropBudget = 500;
  private dropReplaceCursor = 0;
  private dropletEmitAcc = 0;

  // Dense Structure-of-Arrays (SoA) CPU pool: active particles are tightly packed in [0, activeCount)
  private readonly posX = new Float32Array(MAX_PARTICLES);
  private readonly posY = new Float32Array(MAX_PARTICLES);
  private readonly posZ = new Float32Array(MAX_PARTICLES);
  private readonly velX = new Float32Array(MAX_PARTICLES);
  private readonly velY = new Float32Array(MAX_PARTICLES);
  private readonly velZ = new Float32Array(MAX_PARTICLES);
  private readonly age = new Float32Array(MAX_PARTICLES);
  private readonly maxAge = new Float32Array(MAX_PARTICLES);
  private readonly size0 = new Float32Array(MAX_PARTICLES);
  private readonly size1 = new Float32Array(MAX_PARTICLES);
  private readonly rot = new Float32Array(MAX_PARTICLES);
  private readonly spin = new Float32Array(MAX_PARTICLES);
  private readonly colR = new Float32Array(MAX_PARTICLES);
  private readonly colG = new Float32Array(MAX_PARTICLES);
  private readonly colB = new Float32Array(MAX_PARTICLES);
  private readonly baseAlpha = new Float32Array(MAX_PARTICLES);
  private readonly gravity = new Float32Array(MAX_PARTICLES);
  private readonly drag = new Float32Array(MAX_PARTICLES);
  private readonly windFactor = new Float32Array(MAX_PARTICLES);

  // Compact GPU instance buffers (24 bytes/particle vs 36 bytes/particle, 2 subData uploads vs 3):
  // gpuGeo interleaved stride 5: (x, y, z, size, rot)
  // gpuColorU8 normalized RGBA: (r, g, b, alpha) in [0..255]
  private readonly gpuGeo = new Float32Array(MAX_PARTICLES * 5);
  private readonly gpuColorU8 = new Uint8Array(MAX_PARTICLES * 4);
  private readonly geoBuf: THREE.InstancedInterleavedBuffer;
  private readonly attrColor: THREE.InstancedBufferAttribute;

  private activeCount = 0;
  private budget = 920;
  private replaceCursor = 0;
  private wheelEmitAcc = 0;
  private exhaustAcc = 0;
  private rainSplashAcc = 0;
  private gustDustAcc = 0;
  private readonly tmpWind = new THREE.Vector3();

  // Local terrain-plane height cache around truck: avoids per-particle roads.sample() noise calls
  private groundCacheValid = false;
  private groundCacheX = 0;
  private groundCacheZ = 0;
  private groundCacheY = 0;
  private groundSlopeX = 0;
  private groundSlopeZ = 0;

  constructor(scene: THREE.Scene, weather: Weather) {
    const quad = new THREE.PlaneGeometry(1, 1);
    const g = new THREE.InstancedBufferGeometry();
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    g.setAttribute('uv', quad.getAttribute('uv'));

    this.geoBuf = new THREE.InstancedInterleavedBuffer(this.gpuGeo, 5);
    this.geoBuf.setUsage(THREE.DynamicDrawUsage);

    this.attrColor = new THREE.InstancedBufferAttribute(this.gpuColorU8, 4, true);
    this.attrColor.setUsage(THREE.DynamicDrawUsage);

    g.setAttribute('iPosSize', new THREE.InterleavedBufferAttribute(this.geoBuf, 4, 0));
    g.setAttribute('iRot', new THREE.InterleavedBufferAttribute(this.geoBuf, 1, 4));
    g.setAttribute('iColor', this.attrColor);
    g.instanceCount = 0;
    this.geo = g;

    this.mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        sprite: { value: getSoftParticleTexture() },
        tint: weather.env.tint,
        fogColor: weather.env.fogColor,
        fogDensity: weather.env.fogDensity,
        flash: weather.env.flash,
      },
      vertexShader: /* glsl */ `
        attribute vec4 iPosSize;
        attribute vec4 iColor;
        attribute float iRot;
        uniform vec3 tint, fogColor;
        uniform float fogDensity, flash;
        varying vec2 vUv;
        varying vec4 vCol;
        void main() {
          vec4 vCenter = viewMatrix * vec4(iPosSize.xyz, 1.0);
          float sz = iPosSize.w;
          // Early FOV/zoom-safe view-space frustum cull skips trig, fog & rasterization for off-screen dust & mist quads
          float halfSz = sz * 0.75;
          if (
            vCenter.z > halfSz ||
            abs(vCenter.x * projectionMatrix[0][0]) > -vCenter.z + halfSz * projectionMatrix[0][0] ||
            abs(vCenter.y * projectionMatrix[1][1]) > -vCenter.z + halfSz * projectionMatrix[1][1]
          ) {
            vUv = uv;
            vCol = vec4(0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          float dist = length(vCenter.xyz);
          // Fade & clip-reject particles too close to the lens or effectively invisible (zero fragments!)
          float nearFade = smoothstep(0.95, 2.5, dist);
          float alpha = iColor.a * nearFade;
          if (alpha < 0.008) {
            vUv = uv;
            vCol = vec4(0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          float c = cos(iRot), s = sin(iRot);
          vec2 local = mat2(c, s, -s, c) * position.xy * sz;
          vCenter.xy += local;

          // Compute lighting & exponential distance fog once per vertex instead of per overdrawn fragment
          vec3 lit = iColor.rgb * (tint * 0.92 + 0.14) + vec3(0.55, 0.65, 0.9) * flash * 0.35;
          float fogFactor = 1.0 - exp(-pow(dist * fogDensity, 1.55));
          vCol = vec4(mix(lit, fogColor, clamp(fogFactor, 0.0, 1.0)), alpha);
          vUv = uv;
          gl_Position = projectionMatrix * vCenter;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D sprite;
        varying vec2 vUv;
        varying vec4 vCol;
        void main() {
          float a = texture2D(sprite, vUv).a * vCol.a;
          if (a < 0.008) discard;
          gl_FragColor = vec4(vCol.rgb, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });

    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 3;
    scene.add(this.mesh);

    // Velocity-stretched glistening wheel water-droplet spray (procedural teardrop shader, 0 textures!)
    const dg = new THREE.InstancedBufferGeometry();
    dg.index = quad.index;
    dg.setAttribute('position', quad.getAttribute('position'));
    dg.setAttribute('uv', quad.getAttribute('uv'));

    this.dropPosVelBuf = new THREE.InstancedInterleavedBuffer(this.dropGpuPosVel, 8);
    this.dropPosVelBuf.setUsage(THREE.DynamicDrawUsage);
    this.dropColorAttr = new THREE.InstancedBufferAttribute(this.dropGpuColorU8, 4, true);
    this.dropColorAttr.setUsage(THREE.DynamicDrawUsage);

    dg.setAttribute('iDropPosSize', new THREE.InterleavedBufferAttribute(this.dropPosVelBuf, 4, 0));
    dg.setAttribute('iDropVel', new THREE.InterleavedBufferAttribute(this.dropPosVelBuf, 4, 4));
    dg.setAttribute('iDropColor', this.dropColorAttr);
    dg.instanceCount = 0;
    this.dropGeo = dg;

    this.dropMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        tint: weather.env.tint,
        fogColor: weather.env.fogColor,
        fogDensity: weather.env.fogDensity,
        flash: weather.env.flash,
      },
      vertexShader: /* glsl */ `
        attribute vec4 iDropPosSize;
        attribute vec4 iDropVel;
        attribute vec4 iDropColor;
        uniform vec3 tint, fogColor;
        uniform float fogDensity, flash;
        varying vec2 vUv;
        varying vec4 vCol;
        void main() {
          vec4 vCenter = viewMatrix * vec4(iDropPosSize.xyz, 1.0);
          float sz = iDropPosSize.w;
          float padSz = sz * 2.5;
          if (
            vCenter.z > sz * 2.0 ||
            abs(vCenter.x * projectionMatrix[0][0]) > -vCenter.z + padSz * projectionMatrix[0][0] ||
            abs(vCenter.y * projectionMatrix[1][1]) > -vCenter.z + padSz * projectionMatrix[1][1]
          ) {
            vUv = uv;
            vCol = vec4(0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          float dist = length(vCenter.xyz);
          float alpha = iDropColor.a * smoothstep(0.55, 1.7, dist);
          if (alpha < 0.008) {
            vUv = uv;
            vCol = vec4(0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          // Align microscopic spray droplets gently along screen-projected velocity
          vec3 vVel = (viewMatrix * vec4(iDropVel.xyz, 0.0)).xyz;
          float speed2D = length(vVel.xy);
          vec2 axisY = speed2D > 0.25 ? (vVel.xy / speed2D) : vec2(0.0, 1.0);
          vec2 axisX = vec2(axisY.y, -axisY.x);
          float stretch = clamp(1.0 + speed2D * 0.07 * iDropVel.w, 1.0, 2.2);
          vCenter.xy += axisX * (position.x * sz * 0.85) + axisY * (position.y * sz * stretch);

          vec3 lit = iDropColor.rgb * (tint * 0.90 + 0.18) + vec3(0.55, 0.66, 0.92) * flash * 0.30;
          float fogFactor = 1.0 - exp(-pow(dist * fogDensity, 1.55));
          vCol = vec4(mix(lit, fogColor, clamp(fogFactor, 0.0, 1.0)), alpha);
          vUv = uv;
          gl_Position = projectionMatrix * vCenter;
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        varying vec4 vCol;
        void main() {
          vec2 p = vUv * 2.0 - 1.0;
          float r2 = dot(p, p);
          if (r2 > 1.0) discard;
          // Soft feathered microscopic water-mist droplet so clusters fuse into a delicate cloud
          float radial = smoothstep(1.0, 0.0, r2);
          float body = radial * sqrt(radial);
          // Subtle lit water-mist sheen (luminance-scaled so wet spray never glows unnaturally at night)
          float litLum = dot(vCol.rgb, vec3(0.299, 0.587, 0.114));
          float sheen = smoothstep(0.55, 0.0, dot(p - vec2(0.12, 0.16), p - vec2(0.12, 0.16))) * (0.14 * litLum);
          float a = body * vCol.a;
          if (a < 0.008) discard;
          gl_FragColor = vec4(vCol.rgb + vec3(sheen), a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });

    this.dropMesh = new THREE.Mesh(dg, this.dropMat);
    this.dropMesh.frustumCulled = false;
    this.dropMesh.visible = false;
    this.dropMesh.renderOrder = 4;
    scene.add(this.dropMesh);
  }

  applyQuality(profile: QualityProfile): void {
    this.budget = Math.max(1, Math.min(MAX_PARTICLES, profile.particleBudget));
    if (this.activeCount > this.budget) {
      this.activeCount = this.budget;
      this.geo.instanceCount = this.activeCount;
      this.mesh.visible = this.activeCount > 0;
    }
    if (this.replaceCursor >= this.budget) {
      this.replaceCursor = 0;
    }
    this.dropBudget = Math.max(1, Math.min(MAX_DROPLETS, DROP_BUDGET_TIERS[profile.level] ?? 500));
    if (this.dropActiveCount > this.dropBudget) {
      this.dropActiveCount = this.dropBudget;
      this.dropGeo.instanceCount = this.dropActiveCount;
      this.dropMesh.visible = this.dropActiveCount > 0;
    }
    if (this.dropReplaceCursor >= this.dropBudget) {
      this.dropReplaceCursor = 0;
    }
  }

  /** Shifts only live packed particles cleanly when floating origin rebases (keeps GPU buffers synced even if paused). */
  shift(dx: number, dz: number): void {
    const posX = this.posX;
    const posZ = this.posZ;
    const gpuGeo = this.gpuGeo;
    const n = this.activeCount;
    for (let i = 0; i < n; i++) {
      posX[i]! -= dx;
      posZ[i]! -= dz;
      const o5 = i * 5;
      gpuGeo[o5]! -= dx;
      gpuGeo[o5 + 2]! -= dz;
    }
    if (n > 0) {
      this.geoBuf.clearUpdateRanges();
      this.geoBuf.addUpdateRange(0, n * 5);
      this.geoBuf.needsUpdate = true;
    }
    const dPosX = this.dropPosX;
    const dPosZ = this.dropPosZ;
    const dGpu = this.dropGpuPosVel;
    const dn = this.dropActiveCount;
    for (let i = 0; i < dn; i++) {
      dPosX[i]! -= dx;
      dPosZ[i]! -= dz;
      const o8 = i * 8;
      dGpu[o8]! -= dx;
      dGpu[o8 + 2]! -= dz;
    }
    if (dn > 0) {
      this.dropPosVelBuf.clearUpdateRanges();
      this.dropPosVelBuf.addUpdateRange(0, dn * 8);
      this.dropPosVelBuf.needsUpdate = true;
    }
    this.groundCacheValid = false;
  }

  private refreshGroundPlane(cx: number, cz: number, groundAt: (x: number, z: number) => number): void {
    const dx = cx - this.groundCacheX;
    const dz = cz - this.groundCacheZ;
    if (this.groundCacheValid && dx * dx + dz * dz < 9) return;
    const step = 12;
    const y0 = groundAt(cx, cz);
    const yx = groundAt(cx + step, cz);
    const yz = groundAt(cx, cz + step);
    this.groundCacheX = cx;
    this.groundCacheZ = cz;
    this.groundCacheY = y0;
    this.groundSlopeX = (yx - y0) / step;
    this.groundSlopeZ = (yz - y0) / step;
    this.groundCacheValid = true;
  }

  private sampleLocalGround(x: number, z: number): number {
    return (
      this.groundCacheY +
      (x - this.groundCacheX) * this.groundSlopeX +
      (z - this.groundCacheZ) * this.groundSlopeZ
    );
  }

  private spawnDroplet(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    size: number,
    r: number,
    g: number,
    b: number,
    alpha: number,
  ): void {
    let i: number;
    if (this.dropActiveCount < this.dropBudget) {
      i = this.dropActiveCount++;
    } else {
      i = this.dropReplaceCursor;
      if (++this.dropReplaceCursor >= this.dropBudget) this.dropReplaceCursor = 0;
    }
    this.dropPosX[i] = x;
    this.dropPosY[i] = y;
    this.dropPosZ[i] = z;
    this.dropVelX[i] = vx;
    this.dropVelY[i] = vy;
    this.dropVelZ[i] = vz;
    this.dropAge[i] = 0;
    this.dropMaxAge[i] = life;
    this.dropSize[i] = size;
    this.dropColR[i] = r;
    this.dropColG[i] = g;
    this.dropColB[i] = b;
    this.dropBaseAlpha[i] = alpha;
  }

  private spawn(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    s0: number,
    s1: number,
    r: number,
    g: number,
    b: number,
    alpha: number,
    grav: number,
    dragVal: number,
    windF: number,
  ): void {
    let i: number;
    if (this.activeCount < this.budget) {
      i = this.activeCount++;
    } else {
      i = this.replaceCursor;
      if (++this.replaceCursor >= this.budget) this.replaceCursor = 0;
    }
    this.posX[i] = x;
    this.posY[i] = y;
    this.posZ[i] = z;
    this.velX[i] = vx;
    this.velY[i] = vy;
    this.velZ[i] = vz;
    this.age[i] = 0;
    this.maxAge[i] = life;
    this.size0[i] = s0;
    this.size1[i] = s1;
    this.rot[i] = Math.random() * 6.283185;
    this.spin[i] = (Math.random() - 0.5) * 2.8;
    this.colR[i] = r;
    this.colG[i] = g;
    this.colB[i] = b;
    this.baseAlpha[i] = alpha;
    this.gravity[i] = grav;
    this.drag[i] = dragVal;
    this.windFactor[i] = windF;
  }

  update(
    dt: number,
    truckPos: THREE.Vector3,
    truckSpeed: number,
    surface: 'asphalt' | 'dirt' | 'field',
    telemetry: TruckTelemetry,
    weather: Weather,
    wind: WindSystem,
    groundAt: (x: number, z: number) => number,
    extraEmitters?: ParticleExtraEmitters,
  ): void {
    if (dt <= 0) return;
    const stepDt = dt > 0.05 ? 0.05 : dt;
    const absSpeed = Math.abs(truckSpeed);
    const wet = weather.env.wet.value;
    const rain = weather.rain;
    const budgetScale = this.budget / 920;

    // Sample wind at exact (x, z, y) scene coordinates
    wind.sample(truckPos.x, truckPos.z, truckPos.y + 1.2, this.tmpWind);
    const wx = this.tmpWind.x;
    const wy = this.tmpWind.y;
    const wz = this.tmpWind.z;
    const windSpeed = Math.sqrt(wx * wx + wz * wz);

    // 1. Wheel dust plumes (dry dirt/field) & cohesive rooster-tail mist + microscopic droplet cloud (wet surfaces)
    const wetRoad = Math.min(1, Math.max(wet, rain * 1.15));
    const fwdX = telemetry.headlightDir.x;
    const fwdZ = telemetry.headlightDir.z;
    const fLen = Math.hypot(fwdX, fwdZ) || 1;
    const nfX = fwdX / fLen;
    const nfZ = fwdZ / fLen;
    const dirSign = truckSpeed >= 0 ? 1 : -1;
    // Direction water sprays OUT behind the tire relative to travel direction
    const backX = -nfX * dirSign;
    const backZ = -nfZ * dirSign;
    // Left vector (+X in pickup local space) = cross(up, fwd) = (nfZ, 0, -nfX)
    const leftX = nfZ;
    const leftZ = -nfX;

    if (absSpeed > 1.8) {
      const isWetSpray = wetRoad > 0.12;
      const rate = isWetSpray
        ? (surface === 'asphalt'
            ? (44 + 30 * wetRoad) * wetRoad
            : Math.max(32, (44 + 30 * wetRoad) * wetRoad)) * Math.min(2.1, absSpeed / 10)
        : (surface === 'asphalt' ? 0 : 36 * Math.min(2.4, absSpeed / 11));
      this.wheelEmitAcc = Math.min(14, this.wheelEmitAcc + stepDt * rate * budgetScale);
      while (this.wheelEmitAcc >= 1) {
        this.wheelEmitAcc -= 1;
        // Favor rear wheels (72% wet, 65% dry) for a realistic trailing rooster-tail mist cloud
        const rearProb = isWetSpray ? 0.72 : 0.65;
        const wi = Math.random() < rearProb ? (Math.random() < 0.5 ? 2 : 3) : (Math.random() < 0.5 ? 0 : 1);
        if (!telemetry.wheelGrounded[wi]) continue;
        const wp = telemetry.wheelWorldPos[wi]!;
        const sideSign = wi === 0 || wi === 2 ? 1 : -1;
        const isRear = wi >= 2;

        if (isWetSpray) {
          const lateralJ = (Math.random() - 0.5) * 0.22;
          const muddy = surface !== 'asphalt';
          const j = (Math.random() - 0.5) * 0.06;
          // Soft silvery-watery mist on wet asphalt; blended muddy spray mist on wet dirt/fields
          let r = 0.75 + j;
          let g = 0.80 + j;
          let b = 0.86 + j;
          if (muddy) {
            const mudMix = 0.52 + Math.random() * 0.18;
            const mr = surface === 'field' ? 0.38 : 0.42;
            const mg = surface === 'field' ? 0.31 : 0.35;
            const mb = surface === 'field' ? 0.22 : 0.26;
            r += (mr - r) * mudMix;
            g += (mg - g) * mudMix;
            b += (mb - b) * mudMix;
          }
          // Low-hugging translucent spray-cloud mist that expands gently and dissolves into the wake
          const backOff = isRear ? (0.32 + Math.random() * 0.28) : (0.22 + Math.random() * 0.18);
          const carry = absSpeed * (0.32 + Math.random() * 0.28);
          const splay = sideSign * ((isRear ? 0.20 : 0.40) + Math.random() * (isRear ? 0.58 : 0.52));
          const upV = (isRear ? 0.46 : 0.34) + Math.random() * (0.62 + absSpeed * 0.038);
          const s0 = isRear ? (0.22 + wetRoad * 0.06) : (0.16 + wetRoad * 0.04);
          const s1 = isRear
            ? (0.78 + Math.min(0.27, absSpeed * 0.014))
            : (0.54 + Math.min(0.20, absSpeed * 0.011));
          const mistAlpha = (0.14 + 0.14 * Math.min(1, absSpeed / 20)) * wetRoad * (isRear ? 1.0 : 0.74);
          this.spawn(
            wp.x + backX * backOff + leftX * lateralJ,
            wp.y + (isRear ? 0.10 : 0.08) + Math.random() * 0.12,
            wp.z + backZ * backOff + leftZ * lateralJ,
            nfX * dirSign * carry + leftX * splay + wx * 0.26,
            upV,
            nfZ * dirSign * carry + leftZ * splay + wz * 0.26,
            0.40 + Math.random() * 0.40,
            s0,
            s1,
            r,
            g,
            b,
            mistAlpha,
            1.15,
            2.4,
            0.62,
          );
        } else if (surface !== 'asphalt') {
          const lateralJ = (Math.random() - 0.5) * 0.28;
          const fieldTint = surface === 'field' ? 0.05 : 0;
          this.spawn(
            wp.x + backX * 0.3 + leftX * lateralJ,
            wp.y + 0.16,
            wp.z + backZ * 0.3 + leftZ * lateralJ,
            (Math.random() - 0.5) * 1.8 + wx * 0.35,
            0.75 + Math.random() * 1.4,
            (Math.random() - 0.5) * 1.8 + wz * 0.35,
            1.15 + Math.random() * 0.95,
            0.55,
            2.9 + absSpeed * 0.09,
            0.54 + fieldTint,
            0.44 + fieldTint * 0.6,
            0.29,
            0.28 * (1 - wetRoad * 0.7),
            -0.35,
            1.4,
            0.85,
          );
        }
      }

      // 1b. Dense microscopic water-droplet cloud suspended in the wet tire wake (fuses with mist plume!)
      if (wetRoad > 0.12) {
        const dropScale = this.dropBudget / 500;
        const speedFactor = Math.min(2.4, Math.pow(absSpeed / 9.5, 1.15));
        const dropRate = (95 + 265 * wetRoad) * speedFactor * dropScale;
        this.dropletEmitAcc = Math.min(42, this.dropletEmitAcc + stepDt * dropRate);
        while (this.dropletEmitAcc >= 1) {
          this.dropletEmitAcc -= 1;
          // 75% rear tires (cohesive highway rooster-tail mist cloud), 25% front wheel arches
          const wi = Math.random() < 0.75 ? (Math.random() < 0.5 ? 2 : 3) : (Math.random() < 0.5 ? 0 : 1);
          if (!telemetry.wheelGrounded[wi]) continue;
          const wp = telemetry.wheelWorldPos[wi]!;
          const sideSign = wi === 0 || wi === 2 ? 1 : -1;
          const isRear = wi >= 2;
          const treadOff = (Math.random() - 0.5) * 0.24;
          const ejectBackOff = 0.30 + Math.random() * 0.30;

          // Tight cohesive spray cone directly behind each spinning tire contact patch
          const carryFrac = 0.26 + Math.random() * 0.38;
          const carryV = truckSpeed * carryFrac;
          const outwardV = sideSign * ((isRear ? 0.14 : 0.36) + Math.random() * (0.48 + absSpeed * 0.028));
          const upV = ((isRear ? 0.78 : 0.56) + Math.random() * 0.88) + absSpeed * (0.052 + Math.random() * 0.058);

          const isMudSpeck = surface !== 'asphalt' && Math.random() < 0.38;
          const dr = isMudSpeck ? 0.32 : 0.76;
          const dg = isMudSpeck ? 0.25 : 0.82;
          const db = isMudSpeck ? 0.18 : 0.88;
          const wetScale = Math.min(1, 0.35 + wetRoad * 0.72);
          const spdAlphaScale = Math.min(1, 0.45 + absSpeed / 16);
          const dAlpha = (isMudSpeck ? 0.34 + Math.random() * 0.18 : 0.28 + Math.random() * 0.24) * wetScale * spdAlphaScale;
          // 2.2..4.8cm soft feathered micro-spray puffs (~55% visible core = 1.2..2.6cm -> cohesive 2.5..5.5px cloud from chase cam)
          const dSize = 0.022 + Math.random() * 0.026;
          const dLife = 0.32 + Math.random() * 0.38;

          this.spawnDroplet(
            wp.x + backX * ejectBackOff + leftX * (sideSign * 0.02 + treadOff),
            wp.y + 0.04 + Math.random() * 0.16,
            wp.z + backZ * ejectBackOff + leftZ * (sideSign * 0.02 + treadOff),
            nfX * carryV + leftX * outwardV + wx * 0.24 + (Math.random() - 0.5) * 0.55,
            upV,
            nfZ * carryV + leftZ * outwardV + wz * 0.24 + (Math.random() - 0.5) * 0.55,
            dLife,
            dSize,
            dr,
            dg,
            db,
            dAlpha,
          );
        }
      }
    }

    // 2. Subtle warm diesel exhaust smoke from tailpipe
    this.exhaustAcc = Math.min(4, this.exhaustAcc + stepDt * (4 + Math.min(12, absSpeed * 0.5)) * budgetScale);
    while (this.exhaustAcc >= 1) {
      this.exhaustAcc -= 1;
      const ep = telemetry.exhaustWorldPos;
      const ed = telemetry.exhaustDir;
      this.spawn(
        ep.x,
        ep.y,
        ep.z,
        ed.x * 1.6 + (Math.random() - 0.5) * 0.4 + wx * 0.2,
        0.35 + Math.random() * 0.4,
        ed.z * 1.6 + (Math.random() - 0.5) * 0.4 + wz * 0.2,
        0.85 + Math.random() * 0.55,
        0.16,
        0.85,
        0.36,
        0.38,
        0.40,
        0.18,
        -0.4,
        2.0,
        0.7,
      );
    }

    const needRainSplashes = rain > 0.15;
    const needGustDust = windSpeed > 11.5;
    if (needRainSplashes || needGustDust) {
      this.refreshGroundPlane(truckPos.x, truckPos.z, groundAt);
    }

    // 3. Rain ground impact splashes around truck
    if (needRainSplashes) {
      this.rainSplashAcc = Math.min(8, this.rainSplashAcc + stepDt * rain * 62 * Math.min(1.6, budgetScale));
      while (this.rainSplashAcc >= 1) {
        this.rainSplashAcc -= 1;
        const rx = truckPos.x + (Math.random() - 0.5) * 28;
        const rz = truckPos.z + (Math.random() - 0.5) * 28;
        const gy = this.sampleLocalGround(rx, rz);
        this.spawn(
          rx,
          gy + 0.08,
          rz,
          wx * 0.15 + (Math.random() - 0.5) * 0.7,
          0.9 + Math.random() * 1.1,
          wz * 0.15 + (Math.random() - 0.5) * 0.7,
          0.22 + Math.random() * 0.14,
          0.12,
          0.42,
          0.74,
          0.80,
          0.86,
          0.26 * rain,
          6.8,
          1.2,
          0.25,
        );
      }
    }

    // 4. Wind-blown steppe dust & flying mist sheets in strong storm gusts / tornado inflow
    // Capped scale & tighter quad radius prevent runaway alpha overdraw at Cinematic during peak storms
    if (needGustDust) {
      const gustRate = Math.min(68, (windSpeed - 11.5) * 2.3) * Math.min(1.3, budgetScale);
      this.gustDustAcc = Math.min(6, this.gustDustAcc + stepDt * gustRate);
      while (this.gustDustAcc >= 1) {
        this.gustDustAcc -= 1;
        const gx = truckPos.x + (Math.random() - 0.5) * 48 - wx * 0.55;
        const gz = truckPos.z + (Math.random() - 0.5) * 48 - wz * 0.55;
        const gy = this.sampleLocalGround(gx, gz) + 0.4 + Math.random() * 3.8;
        const isMist = rain > 0.35;
        this.spawn(
          gx,
          gy,
          gz,
          wx * 0.85 + (Math.random() - 0.5) * 3,
          wy * 0.45 + Math.random() * 1.6,
          wz * 0.85 + (Math.random() - 0.5) * 3,
          1.25 + Math.random() * 0.95,
          isMist ? 1.85 : 1.35,
          isMist ? 4.55 : 4.0,
          isMist ? 0.54 : 0.46,
          isMist ? 0.58 : 0.38,
          isMist ? 0.62 : 0.24,
          isMist ? 0.14 : 0.22,
          0.1,
          0.6,
          1.0,
        );
      }
    }

    // 5. Optional external world emitters (working tractor plow dust/clods & tornado-damaged vehicle smoke)
    if (extraEmitters !== undefined) {
      const extScale = Math.min(1.3, budgetScale);
      const plowPoints = extraEmitters.plowPoints;
      if (plowPoints !== undefined) {
        const isDampSoil = wetRoad > 0.25;
        for (let pi = 0; pi < plowPoints.length; pi++) {
          const p = plowPoints[pi]!;
          if (!p.active || p.speed < 0.35) continue;
          const dx = p.x - truckPos.x;
          const dz = p.z - truckPos.z;
          if (dx * dx + dz * dz > 240 * 240) continue;
          const spdF = Math.min(2.2, p.speed / 3.5);
          const expected = (isDampSoil ? 11 : 16) * spdF * extScale * stepDt;
          const whole = expected | 0;
          let count = whole + (Math.random() < expected - whole ? 1 : 0);
          if (count > 3) count = 3;
          for (let k = 0; k < count; k++) {
            const j = (Math.random() - 0.5) * 0.08;
            if (isDampSoil) {
              // Damp dark soil clods & low earthy mist when plowing wet ground
              this.spawn(
                p.x + (Math.random() - 0.5) * 1.4,
                p.y + 0.12 + Math.random() * 0.18,
                p.z + (Math.random() - 0.5) * 1.4,
                (Math.random() - 0.5) * 1.1 + wx * 0.22,
                0.35 + Math.random() * 0.55,
                (Math.random() - 0.5) * 1.1 + wz * 0.22,
                0.55 + Math.random() * 0.45,
                0.28 + Math.random() * 0.12,
                0.95 + Math.random() * 0.35,
                0.27 + j,
                0.22 + j * 0.8,
                0.16 + j * 0.6,
                0.18 + 0.10 * wetRoad,
                2.6,
                1.9,
                0.42,
              );
            } else {
              // Subtle low golden-brown tilled soil-dust puffs behind working tractor plows
              this.spawn(
                p.x + (Math.random() - 0.5) * 1.45,
                p.y + 0.14 + Math.random() * 0.22,
                p.z + (Math.random() - 0.5) * 1.45,
                (Math.random() - 0.5) * 1.15 + wx * 0.30,
                0.45 + Math.random() * 0.75,
                (Math.random() - 0.5) * 1.15 + wz * 0.30,
                1.05 + Math.random() * 0.85,
                0.42 + Math.random() * 0.18,
                1.65 + Math.random() * 0.70,
                0.52 + j,
                0.41 + j * 0.75,
                0.26 + j * 0.45,
                0.22 * (1 - wetRoad * 0.55),
                -0.18,
                1.45,
                0.78,
              );
            }
          }
        }
      }

      const smokePoints = extraEmitters.smokePoints;
      if (smokePoints !== undefined) {
        for (let si = 0; si < smokePoints.length; si++) {
          const s = smokePoints[si]!;
          if (s.intensity <= 0.02) continue;
          const dx = s.x - truckPos.x;
          const dz = s.z - truckPos.z;
          if (dx * dx + dz * dz > 280 * 280) continue;
          const inten = s.intensity > 1.5 ? 1.5 : s.intensity;
          const expected = (6 + 14 * inten) * extScale * stepDt;
          const whole = expected | 0;
          let count = whole + (Math.random() < expected - whole ? 1 : 0);
          if (count > 3) count = 3;
          for (let k = 0; k < count; k++) {
            const shade = 0.11 + (1 - Math.min(1, inten)) * 0.12 + Math.random() * 0.08;
            this.spawn(
              s.x + (Math.random() - 0.5) * 0.42,
              s.y + 0.10 + Math.random() * 0.20,
              s.z + (Math.random() - 0.5) * 0.42,
              (Math.random() - 0.5) * 0.65 + wx * 0.25,
              1.35 + Math.random() * (0.95 + inten * 0.65),
              (Math.random() - 0.5) * 0.65 + wz * 0.25,
              1.35 + Math.random() * (1.1 + inten * 0.4),
              0.26 + Math.random() * 0.14,
              1.55 + Math.random() * (0.85 + inten * 0.45),
              shade,
              shade * 0.98,
              shade * 0.96,
              Math.min(0.58, 0.24 + inten * 0.24),
              -0.85,
              1.1,
              0.68,
            );
          }
        }
      }
    }

    // Integrate only dense active particles [0, activeCount) with O(1) swap-remove on expiry
    const posX = this.posX;
    const posY = this.posY;
    const posZ = this.posZ;
    const velX = this.velX;
    const velY = this.velY;
    const velZ = this.velZ;
    const age = this.age;
    const maxAge = this.maxAge;
    const size0 = this.size0;
    const size1 = this.size1;
    const rot = this.rot;
    const spin = this.spin;
    const colR = this.colR;
    const colG = this.colG;
    const colB = this.colB;
    const baseAlpha = this.baseAlpha;
    const gravity = this.gravity;
    const drag = this.drag;
    const windFactor = this.windFactor;
    const gpuGeo = this.gpuGeo;
    const gpuColorU8 = this.gpuColorU8;

    let n = this.activeCount;
    let i = 0;
    const windDt = stepDt * 1.4;
    const wyDt = wy * stepDt * 0.45;

    while (i < n) {
      const a = age[i]! + stepDt;
      const ma = maxAge[i]!;
      if (a >= ma) {
        const last = --n;
        if (i !== last) {
          posX[i] = posX[last]!;
          posY[i] = posY[last]!;
          posZ[i] = posZ[last]!;
          velX[i] = velX[last]!;
          velY[i] = velY[last]!;
          velZ[i] = velZ[last]!;
          age[i] = age[last]!;
          maxAge[i] = maxAge[last]!;
          size0[i] = size0[last]!;
          size1[i] = size1[last]!;
          rot[i] = rot[last]!;
          spin[i] = spin[last]!;
          colR[i] = colR[last]!;
          colG[i] = colG[last]!;
          colB[i] = colB[last]!;
          baseAlpha[i] = baseAlpha[last]!;
          gravity[i] = gravity[last]!;
          drag[i] = drag[last]!;
          windFactor[i] = windFactor[last]!;
        }
        continue;
      }

      age[i] = a;
      const u = a / ma;

      // Fast 2nd-order Padé approximation of exp(-drag * stepDt) (error < 0.02% for drag*dt <= 0.12)
      const x = drag[i]! * stepDt;
      const damp = 1 / (1 + x + 0.5 * x * x);
      const wf = windFactor[i]!;
      const wfDt = wf * windDt;

      const curVx = velX[i]!;
      const curVz = velZ[i]!;
      const vx = curVx * damp + (wx - curVx) * wfDt;
      const vy = (velY[i]! - gravity[i]! * stepDt) * damp + wyDt * wf;
      const vz = curVz * damp + (wz - curVz) * wfDt;

      velX[i] = vx;
      velY[i] = vy;
      velZ[i] = vz;

      const px = posX[i]! + vx * stepDt;
      const py = posY[i]! + vy * stepDt;
      const pz = posZ[i]! + vz * stepDt;
      posX[i] = px;
      posY[i] = py;
      posZ[i] = pz;

      const rAngle = rot[i]! + spin[i]! * stepDt;
      rot[i] = rAngle;

      const size = size0[i]! + (size1[i]! - size0[i]!) * u;
      // Smooth bell fade-in/fade-out envelope (4*u*(1-u)) avoids per-particle Math.sin
      const envAlpha = 4 * u * (1 - u) * (1 - u * 0.35) * baseAlpha[i]!;

      const o5 = i * 5;
      gpuGeo[o5] = px;
      gpuGeo[o5 + 1] = py;
      gpuGeo[o5 + 2] = pz;
      gpuGeo[o5 + 3] = size;
      gpuGeo[o5 + 4] = rAngle;

      const o4 = i * 4;
      const rByte = (colR[i]! * 255 + 0.5) | 0;
      const gByte = (colG[i]! * 255 + 0.5) | 0;
      const bByte = (colB[i]! * 255 + 0.5) | 0;
      const aByte = (envAlpha * 255 + 0.5) | 0;
      gpuColorU8[o4] = rByte > 255 ? 255 : rByte < 0 ? 0 : rByte;
      gpuColorU8[o4 + 1] = gByte > 255 ? 255 : gByte < 0 ? 0 : gByte;
      gpuColorU8[o4 + 2] = bByte > 255 ? 255 : bByte < 0 ? 0 : bByte;
      gpuColorU8[o4 + 3] = aByte > 255 ? 255 : aByte < 0 ? 0 : aByte;

      i++;
    }

    this.activeCount = n;
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0;
    if (n > 0) {
      // Subrange upload of only the compact live slice (24 bytes * activeCount)
      this.geoBuf.clearUpdateRanges();
      this.geoBuf.addUpdateRange(0, n * 5);
      this.geoBuf.needsUpdate = true;

      this.attrColor.clearUpdateRanges();
      this.attrColor.addUpdateRange(0, n * 4);
      this.attrColor.needsUpdate = true;
    }

    // Integrate compact microscopic water-droplet cloud pool (suspended aerosol wake, O(1) swap-remove)
    let dn = this.dropActiveCount;
    if (dn > 0) {
      const dPosX = this.dropPosX;
      const dPosY = this.dropPosY;
      const dPosZ = this.dropPosZ;
      const dVelX = this.dropVelX;
      const dVelY = this.dropVelY;
      const dVelZ = this.dropVelZ;
      const dAge = this.dropAge;
      const dMaxAge = this.dropMaxAge;
      const dSize = this.dropSize;
      const dColR = this.dropColR;
      const dColG = this.dropColG;
      const dColB = this.dropColB;
      const dBaseAlpha = this.dropBaseAlpha;
      const dGpu = this.dropGpuPosVel;
      const dGpuCol = this.dropGpuColorU8;
      const floorY = truckPos.y - 2.2;
      // Higher air drag & lighter effective gravity keep micro-droplets hovering in a cohesive dissolving mist cloud
      const dropDamp = 1 / (1 + 2.35 * stepDt);
      const dropWindDt = stepDt * 0.85;
      const gravDt = 5.6 * stepDt;

      let di = 0;
      while (di < dn) {
        const a = dAge[di]! + stepDt;
        const ma = dMaxAge[di]!;
        const nextPy = dPosY[di]! + dVelY[di]! * stepDt;
        if (a >= ma || (dVelY[di]! < 0 && nextPy < floorY)) {
          const last = --dn;
          if (di !== last) {
            dPosX[di] = dPosX[last]!;
            dPosY[di] = dPosY[last]!;
            dPosZ[di] = dPosZ[last]!;
            dVelX[di] = dVelX[last]!;
            dVelY[di] = dVelY[last]!;
            dVelZ[di] = dVelZ[last]!;
            dAge[di] = dAge[last]!;
            dMaxAge[di] = dMaxAge[last]!;
            dSize[di] = dSize[last]!;
            dColR[di] = dColR[last]!;
            dColG[di] = dColG[last]!;
            dColB[di] = dColB[last]!;
            dBaseAlpha[di] = dBaseAlpha[last]!;
          }
          continue;
        }

        dAge[di] = a;
        const u = a / ma;
        const vx = dVelX[di]! * dropDamp + (wx - dVelX[di]!) * dropWindDt;
        const vy = (dVelY[di]! - gravDt) * dropDamp;
        const vz = dVelZ[di]! * dropDamp + (wz - dVelZ[di]!) * dropWindDt;
        dVelX[di] = vx;
        dVelY[di] = vy;
        dVelZ[di] = vz;

        const px = dPosX[di]! + vx * stepDt;
        const py = dPosY[di]! + vy * stepDt;
        const pz = dPosZ[di]! + vz * stepDt;
        dPosX[di] = px;
        dPosY[di] = py;
        dPosZ[di] = pz;

        // Smooth soft (1 - u)^2 evaporation dissolve in the trailing wake
        const oneMinusU = 1.0 - u;
        const fade = (u < 0.10 ? u * 10.0 : 1.0) * oneMinusU * oneMinusU;
        const alpha = fade * dBaseAlpha[di]!;
        const o8 = di * 8;
        dGpu[o8] = px;
        dGpu[o8 + 1] = py;
        dGpu[o8 + 2] = pz;
        dGpu[o8 + 3] = dSize[di]! * (1.0 + u * 0.28);
        // Subtle relative velocity vector for delicate stretch in fast wake
        dGpu[o8 + 4] = vx - nfX * truckSpeed * 0.45;
        dGpu[o8 + 5] = vy;
        dGpu[o8 + 6] = vz - nfZ * truckSpeed * 0.45;
        dGpu[o8 + 7] = 1.0;

        const o4 = di * 4;
        dGpuCol[o4] = (dColR[di]! * 255 + 0.5) | 0;
        dGpuCol[o4 + 1] = (dColG[di]! * 255 + 0.5) | 0;
        dGpuCol[o4 + 2] = (dColB[di]! * 255 + 0.5) | 0;
        const aByte = (alpha * 255 + 0.5) | 0;
        dGpuCol[o4 + 3] = aByte > 255 ? 255 : aByte < 0 ? 0 : aByte;
        di++;
      }

      this.dropActiveCount = dn;
      this.dropGeo.instanceCount = dn;
      this.dropMesh.visible = dn > 0;
      if (dn > 0) {
        this.dropPosVelBuf.clearUpdateRanges();
        this.dropPosVelBuf.addUpdateRange(0, dn * 8);
        this.dropPosVelBuf.needsUpdate = true;

        this.dropColorAttr.clearUpdateRanges();
        this.dropColorAttr.addUpdateRange(0, dn * 4);
        this.dropColorAttr.needsUpdate = true;
      }
    } else if (this.dropMesh.visible) {
      this.dropMesh.visible = false;
      this.dropGeo.instanceCount = 0;
    }
  }

  get count(): number {
    return this.activeCount + this.dropActiveCount;
  }
}
