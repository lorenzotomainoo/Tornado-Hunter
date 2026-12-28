import * as THREE from 'three';
import { getSoftParticleTexture } from './AssetManager';
import type { QualityProfile } from './GraphicsQualityManager';
import type { TruckTelemetry } from './VehicleRenderer';
import type { Weather } from './WeatherSystem';
import type { WindSystem } from './WindSystem';

const MAX_PARTICLES = 2200;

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
          vec3 center = iPosSize.xyz;
          float dist = length(center - cameraPosition);
          // Fade & clip-reject particles too close to the lens or effectively invisible (zero fragments!)
          float nearFade = smoothstep(0.95, 2.5, dist);
          float alpha = iColor.a * nearFade;
          if (alpha < 0.008) {
            vUv = uv;
            vCol = vec4(0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          float sz = iPosSize.w;
          float c = cos(iRot), s = sin(iRot);
          vec2 local = mat2(c, s, -s, c) * position.xy * sz;
          vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
          vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
          vec3 world = center + camRight * local.x + camUp * local.y;

          // Compute lighting & exponential distance fog once per vertex instead of per overdrawn fragment
          vec3 lit = iColor.rgb * (tint * 0.92 + 0.14) + vec3(0.55, 0.65, 0.9) * flash * 0.35;
          float fogFactor = 1.0 - exp(-pow(dist * fogDensity, 1.55));
          vCol = vec4(mix(lit, fogColor, clamp(fogFactor, 0.0, 1.0)), alpha);
          vUv = uv;
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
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
    this.mesh.renderOrder = 3;
    scene.add(this.mesh);
  }

  applyQuality(profile: QualityProfile): void {
    this.budget = Math.min(MAX_PARTICLES, profile.particleBudget);
    if (this.activeCount > this.budget) {
      this.activeCount = this.budget;
      this.geo.instanceCount = this.activeCount;
    }
    if (this.replaceCursor >= this.budget) {
      this.replaceCursor = 0;
    }
  }

  /** Shifts only live packed particles cleanly when floating origin rebases. */
  shift(dx: number, dz: number): void {
    const posX = this.posX;
    const posZ = this.posZ;
    const n = this.activeCount;
    for (let i = 0; i < n; i++) {
      posX[i]! -= dx;
      posZ[i]! -= dz;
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

    // 1. Wheel dust plumes (dry dirt/field) & wet spray/mud splashes (wet road/mud)
    if (absSpeed > 2.2) {
      const rate = (surface === 'asphalt' ? (wet > 0.25 ? 24 : 0) : 34) * Math.min(2.2, absSpeed / 12);
      this.wheelEmitAcc = Math.min(8, this.wheelEmitAcc + stepDt * rate * budgetScale);
      while (this.wheelEmitAcc >= 1) {
        this.wheelEmitAcc -= 1;
        const wi = (Math.random() * 4) | 0;
        if (!telemetry.wheelGrounded[wi]) continue;
        const wp = telemetry.wheelWorldPos[wi]!;
        const jx = (Math.random() - 0.5) * 0.32;
        const jz = (Math.random() - 0.5) * 0.32;

        if (wet > 0.35) {
          const muddy = surface !== 'asphalt';
          const r = muddy ? 0.28 : 0.62;
          const g = muddy ? 0.22 : 0.66;
          const b = muddy ? 0.16 : 0.70;
          this.spawn(
            wp.x + jx,
            wp.y + 0.12,
            wp.z + jz,
            (Math.random() - 0.5) * 2.2 + wx * 0.25,
            1.2 + Math.random() * 2.4 * Math.min(1.5, absSpeed / 14),
            (Math.random() - 0.5) * 2.2 + wz * 0.25,
            0.45 + Math.random() * 0.4,
            0.35,
            1.4 + absSpeed * 0.05,
            r,
            g,
            b,
            0.32 * wet,
            5.2,
            2.2,
            0.55,
          );
        } else if (surface !== 'asphalt') {
          const fieldTint = surface === 'field' ? 0.05 : 0;
          this.spawn(
            wp.x + jx,
            wp.y + 0.16,
            wp.z + jz,
            (Math.random() - 0.5) * 1.8 + wx * 0.35,
            0.75 + Math.random() * 1.4,
            (Math.random() - 0.5) * 1.8 + wz * 0.35,
            1.15 + Math.random() * 0.95,
            0.55,
            2.9 + absSpeed * 0.09,
            0.54 + fieldTint,
            0.44 + fieldTint * 0.6,
            0.29,
            0.28 * (1 - wet * 0.7),
            -0.35,
            1.4,
            0.85,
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
      gpuColorU8[o4] = (colR[i]! * 255 + 0.5) | 0;
      gpuColorU8[o4 + 1] = (colG[i]! * 255 + 0.5) | 0;
      gpuColorU8[o4 + 2] = (colB[i]! * 255 + 0.5) | 0;
      const aByte = (envAlpha * 255 + 0.5) | 0;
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
  }

  get count(): number {
    return this.activeCount;
  }
}
