import * as THREE from 'three';

export interface VortexField {
  active: boolean;
  x: number;
  z: number;
  coreRadius: number;
  maxWind: number;
  strength: number;
}

export class WindSystem {
  public readonly uniforms = {
    windVec: { value: new THREE.Vector4(2.5, 1.0, 0.3, 0.2) }, // xy = world wind (m/s), z = gust factor (0..2), w = turbulence (0..1)
    windPhase: { value: 0 },
    vortex0: { value: new THREE.Vector4(0, 0, 20, 0) }, // xy = scene pos, z = coreRadius, w = windStrength (m/s)
    vortex1: { value: new THREE.Vector4(0, 0, 20, 0) },
  };

  public readonly vortices: [VortexField, VortexField] = [
    { active: false, x: 0, z: 0, coreRadius: 20, maxWind: 0, strength: 0 },
    { active: false, x: 0, z: 0, coreRadius: 20, maxWind: 0, strength: 0 },
  ];

  private time = 0;
  private angle = 0.42;
  private baseSpeed = 3.5;
  private gust = 0.25;
  private squall = 0;
  private squallTimer = 8;
  private turbulence = 0.15;
  public ambientSpeed = 3.5;
  public readonly ambientDir = new THREE.Vector2(Math.cos(0.42), Math.sin(0.42));

  setVortex(index: 0 | 1, active: boolean, x: number, z: number, coreRadius: number, maxWind: number, strength: number): void {
    const v = this.vortices[index];
    v.active = active && Number.isFinite(x) && Number.isFinite(z);
    v.x = Number.isFinite(x) ? x : 0;
    v.z = Number.isFinite(z) ? z : 0;
    v.coreRadius = Number.isFinite(coreRadius) && coreRadius > 5 ? coreRadius : 5;
    v.maxWind = Number.isFinite(maxWind) && maxWind > 0 ? maxWind : 0;
    v.strength = Number.isFinite(strength) && strength > 0 ? strength : 0;
  }

  update(dt: number, stormIntensity: number, rainIntensity: number, hailIntensity: number): void {
    if (Number.isFinite(dt) && dt > 0) {
      const sInt = Number.isFinite(stormIntensity) ? (stormIntensity < 0 ? 0 : stormIntensity > 1 ? 1 : stormIntensity) : 0;
      const rInt = Number.isFinite(rainIntensity) ? (rainIntensity < 0 ? 0 : rainIntensity > 1 ? 1 : rainIntensity) : 0;
      const hInt = Number.isFinite(hailIntensity) ? (hailIntensity < 0 ? 0 : hailIntensity > 1 ? 1 : hailIntensity) : 0;
      this.time += dt;

      // Storm intensity drives wind speed, directional shear, gusts and squall bursts
      const targetSpeed = 2.8 + sInt * 18.0 + rInt * 5.5 + hInt * 8.0;
      this.baseSpeed += (targetSpeed - this.baseSpeed) * (1 - Math.exp(-dt * 0.6));

      // Sudden storm squalls
      this.squallTimer -= dt;
      if (this.squallTimer <= 0) {
        this.squallTimer = 4 + Math.random() * (14 - sInt * 8);
        this.squall = (0.25 + Math.random() * 0.75) * (0.2 + sInt * 0.95);
      }
      if (this.squall > 1e-5) {
        this.squall *= Math.exp(-dt * 0.45);
      } else {
        this.squall = 0;
      }

      // Subtle slow veering of ambient wind direction + rapid jitter in storms (wrapped to [-PI, PI] for trig precision)
      this.angle += (Math.sin(this.time * 0.13) * 0.04 + Math.sin(this.time * 0.71) * 0.08 * sInt) * dt;
      if (this.angle > Math.PI) this.angle -= Math.PI * 2;
      else if (this.angle < -Math.PI) this.angle += Math.PI * 2;
      this.ambientDir.set(Math.cos(this.angle), Math.sin(this.angle));

      const waveGust = 0.5 + 0.5 * Math.sin(this.time * 0.55) * Math.cos(this.time * 0.23);
      this.gust = (0.2 + waveGust * 0.65 + this.squall) * (0.35 + sInt * 0.9);
      const rawTurb = 0.12 + sInt * 0.72 + this.squall * 0.35;
      this.turbulence = rawTurb < 0.1 ? 0.1 : rawTurb > 1.0 ? 1.0 : rawTurb;
      this.ambientSpeed = this.baseSpeed * (0.8 + 0.45 * this.gust);

      // Smoothly integrate phase so higher winds accelerate wave motion without jumping backwards
      this.uniforms.windPhase.value += dt * (1.2 + this.ambientSpeed * 0.22);
      this.uniforms.windVec.value.set(
        this.ambientDir.x * this.ambientSpeed,
        this.ambientDir.y * this.ambientSpeed,
        this.gust,
        this.turbulence,
      );
    }

    const v0 = this.vortices[0];
    this.uniforms.vortex0.value.set(v0.x, v0.z, v0.coreRadius, v0.active ? v0.maxWind * v0.strength : 0);
    const v1 = this.vortices[1];
    this.uniforms.vortex1.value.set(v1.x, v1.z, v1.coreRadius, v1.active ? v1.maxWind * v1.strength : 0);
  }

  /**
   * Samples 3D wind velocity (m/s) in scene coordinates with zero allocations.
   * Includes ambient gusts, spatial curl turbulence, Rankine vortex tangential swirl, inflow & updraft.
   */
  sample(x: number, z: number, y: number, out: THREE.Vector3): THREE.Vector3 {
    const wv = this.uniforms.windVec.value;
    const t = this.time;
    const hNorm = y <= 0 ? 0 : y >= 14 ? 1 : y / 14;
    const heightScale = 0.7 + 0.3 * hNorm;
    const spatialGust = 0.75 + 0.45 * Math.sin(x * 0.018 + z * 0.011 - t * 1.6) * Math.cos(z * 0.022 - t * 0.8);
    const curlX = Math.sin(z * 0.06 + t * 2.4) * this.turbulence * 4.5;
    const curlZ = Math.cos(x * 0.06 - t * 2.1) * this.turbulence * 4.5;

    const scale = spatialGust * heightScale;
    let vx = wv.x * scale + curlX;
    let vz = wv.y * scale + curlZ;
    let vy = Math.sin(x * 0.04 + z * 0.04 + t * 3.1) * this.turbulence * 1.4;

    for (let i = 0; i < 2; i++) {
      const v = this.vortices[i]!;
      if (!v.active || v.strength <= 0.001) continue;
      const dx = x - v.x;
      const dz = z - v.z;
      const dist = Math.sqrt(dx * dx + dz * dz);
      const r = dist > 0.1 ? dist : 0.1;
      const core = v.coreRadius + 5;
      const rankine = r < core ? r / core : core / r;
      const speedAt = v.maxWind * v.strength * rankine;
      const invR = 1 / r;
      // Tangential swirl + radial inflow towards base
      const inflow = r < core * 1.8 ? 0.52 : 0.38;
      vx += (dz - dx * inflow) * invR * speedAt;
      vz += (-dx - dz * inflow) * invR * speedAt;
      // Strong updraft inside/near funnel core
      const upRange = core * 2.5;
      if (r < upRange) {
        const upFactor = 1 - r / upRange;
        vy += speedAt * 0.55 * upFactor * upFactor;
      }
    }

    return out.set(vx, vy, vz);
  }
}
