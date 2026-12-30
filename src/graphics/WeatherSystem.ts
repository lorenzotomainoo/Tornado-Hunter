import * as THREE from 'three';
import type { WeatherSyncState } from '../net/types';

export const SKY = new THREE.Color(0x9ba3a6);

// [cover, rain, darkness, hail, storm, fog, supercellGreen]
export const STATES = [
  { name: 'Sereno', v: [0.12, 0.0, 0.0, 0.0, 0.0, 0.08, 0.0] },
  { name: 'Velato', v: [0.35, 0.0, 0.08, 0.0, 0.0, 0.14, 0.0] },
  { name: 'Coperto', v: [0.72, 0.0, 0.32, 0.0, 0.15, 0.24, 0.1] },
  { name: 'Pioggerellina', v: [0.78, 0.28, 0.42, 0.0, 0.25, 0.38, 0.15] },
  { name: 'Pioggia', v: [0.88, 0.72, 0.58, 0.0, 0.45, 0.58, 0.25] },
  { name: 'Supercella', v: [0.95, 0.45, 0.82, 0.15, 0.85, 0.62, 0.95] },
  { name: 'Temporale', v: [0.96, 1.0, 0.78, 0.0, 1.0, 0.82, 0.65] },
  { name: 'Grandine', v: [0.98, 0.65, 0.86, 1.0, 0.9, 0.88, 0.8] },
  { name: 'Schiarita', v: [0.42, 0.0, 0.12, 0.0, 0.05, 0.18, 0.0] },
] as const;

export const HOURS = [
  { name: 'Mattina', dir: [-0.62, 0.44, 0.65], sun: 0xffe6bc, horizon: 0xa9bfd6, zenith: 0x2f66a8, night: 0.0, exposure: 1.06 },
  { name: 'Pomeriggio', dir: [0.32, 0.84, 0.43], sun: 0xfff6e6, horizon: 0xaec8dc, zenith: 0x1f579f, night: 0.0, exposure: 1.08 },
  { name: 'Tramonto', dir: [-0.24, 0.09, 0.96], sun: 0xff8c38, horizon: 0xd88850, zenith: 0x2b3b5e, night: 0.18, exposure: 1.04 },
  { name: 'Notte', dir: [0.35, 0.52, -0.78], sun: 0x8fb0e6, horizon: 0x18263d, zenith: 0x060e24, night: 1.0, exposure: 1.05 },
] as const;

// Pre-normalized sun directions & colors avoid repeated vector normalization / hex unpacking each frame
const HOUR_SUN_DIRS = HOURS.map((h) => new THREE.Vector3(h.dir[0], h.dir[1], h.dir[2]).normalize());
const HOUR_SUN_COLS = HOURS.map((h) => new THREE.Color(h.sun));
const HOUR_HORIZONS = HOURS.map((h) => new THREE.Color(h.horizon));
const HOUR_ZENITHS = HOURS.map((h) => new THREE.Color(h.zenith));

export interface WeatherEnv {
  [key: string]: THREE.IUniform;
  time: THREE.IUniform<number>;
  sky: THREE.IUniform<THREE.Color>;
  tint: THREE.IUniform<THREE.Color>;
  wet: THREE.IUniform<number>;
  flash: THREE.IUniform<number>;
  flashPos: THREE.IUniform<THREE.Vector3>;
  cover: THREE.IUniform<number>;
  dark: THREE.IUniform<number>;
  sunDir: THREE.IUniform<THREE.Vector3>;
  sunColor: THREE.IUniform<THREE.Color>;
  zenith: THREE.IUniform<THREE.Color>;
  fogColor: THREE.IUniform<THREE.Color>;
  fogDensity: THREE.IUniform<number>;
  stormGreen: THREE.IUniform<number>;
  night: THREE.IUniform<number>;
  rain: THREE.IUniform<number>;
  cloudShadowOffset: THREE.IUniform<THREE.Vector2>;
}

export function createWeather() {
  const env: WeatherEnv = {
    time: { value: 0 },
    sky: { value: SKY },
    tint: { value: new THREE.Color(1, 1, 1) },
    wet: { value: 0 },
    flash: { value: 0 },
    flashPos: { value: new THREE.Vector3(0, 600, 500) },
    cover: { value: 0.12 },
    dark: { value: 0.0 },
    sunDir: { value: HOUR_SUN_DIRS[0]!.clone() },
    sunColor: { value: HOUR_SUN_COLS[0]!.clone() },
    zenith: { value: HOUR_ZENITHS[0]!.clone() },
    fogColor: { value: new THREE.Color(0x9ba3a6) },
    fogDensity: { value: 0.00065 },
    stormGreen: { value: 0 },
    night: { value: 0 },
    rain: { value: 0 },
    cloudShadowOffset: { value: new THREE.Vector2(0, 0) },
  };

  const now: number[] = [...STATES[0]!.v];
  let index = 0; // Always starts with clear open sky ("Sereno"), clouds approach gradually!
  let hour = 0;
  let age = 0;
  let stateDuration = 22 + Math.random() * 18;
  let remoteControlled = false;
  let tornadoProximity = 0; // 0..1 reduces visibility & increases storm darkness near vortex
  let exposure = 1.08;

  const grey = new THREE.Color(0x3a434c);
  const stormOlive = new THREE.Color(0x283530);
  const nightGrey = new THREE.Color(0x0b1018);
  const white = new THREE.Color(1, 1, 1);
  const tmpSun = new THREE.Color();
  const tmpStorm = new THREE.Color();
  const targetHorizon = new THREE.Color();
  const targetZenith = new THREE.Color();
  let curNight = 0;
  let curSunsetDim = 1.0;
  let initialized = false;
  let lastHour = -1;
  let lastProx = -1;
  let lastFlash = -1;

  const next = () => {
    index = (index + 1) % STATES.length;
    age = 0;
    stateDuration = 24 + Math.random() * 26;
  };

  function setTornadoProximity(prox: number): void {
    tornadoProximity = Number.isFinite(prox) ? (prox <= 0 ? 0 : prox >= 1 ? 1 : prox) : 0;
  }

  function update(dt: number): void {
    const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
    const hourChanged = hour !== lastHour;
    // When paused (dt <= 0), never snap an in-progress weather transition! Only snap on init or explicit hour switch (KeyT).
    if (
      safeDt <= 0 &&
      initialized &&
      !hourChanged &&
      tornadoProximity === lastProx &&
      env.flash.value === lastFlash
    ) {
      return;
    }

    const snapWeather = !initialized;
    const snapHour = !initialized || (safeDt <= 0 && hourChanged);
    initialized = true;
    lastHour = hour;
    lastProx = tornadoProximity;

    if (safeDt > 0) {
      age += safeDt;
      if (!remoteControlled && age > stateDuration) next();
    }
    const k = safeDt > 0 ? 1 - Math.exp(-safeDt / 6.5) : snapWeather ? 1 : 0;
    if (k > 0) {
      const target = STATES[index]!.v;
      for (let i = 0; i < 7; i++) {
        now[i]! += (target[i]! - now[i]!) * k;
      }
    }

    const cover = now[0]!;
    const rain = now[1]!;
    const darkRaw = now[2]! + tornadoProximity * 0.25;
    const dark = darkRaw <= 0 ? 0 : darkRaw >= 0.96 ? 0.96 : darkRaw;
    const storm = now[4]!;
    const fogRaw = now[5]! + tornadoProximity * 0.65;
    const fogAmt = fogRaw <= 0 ? 0 : fogRaw >= 1 ? 1 : fogRaw;
    const sGreenRaw = now[6]! + tornadoProximity * 0.35;
    const sGreen = sGreenRaw <= 0 ? 0 : sGreenRaw >= 1 ? 1 : sGreenRaw;

    const h = HOURS[hour]!;
    const hk = safeDt > 0 ? 1 - Math.exp(-safeDt / 3.0) : snapHour ? 1 : 0;
    const targetSunsetDim = hour === 2 ? 0.78 : 1.0;
    if (hk > 0) {
      curNight += (h.night - curNight) * hk;
      curSunsetDim += (targetSunsetDim - curSunsetDim) * hk;
      exposure += (h.exposure * (1 - dark * 0.14) - exposure) * hk;
    }

    env.time.value += safeDt;
    env.cover.value = cover;
    env.dark.value = dark;
    env.rain.value = rain;
    env.stormGreen.value = sGreen;
    env.night.value = curNight;

    // Ground soaks quickly during rain and dries gradually
    if (safeDt > 0) {
      const nextWet = env.wet.value + (rain > 0.08 ? (rain * safeDt) / 20 : -safeDt / 110);
      env.wet.value = nextWet <= 0 ? 0 : nextWet >= 1 ? 1 : nextWet;

      // Crisp exponential decay for lightning flashes (clamped cleanly to 0 to avoid subnormal floats)
      if (env.flash.value > 0.0005) {
        env.flash.value *= Math.exp(-safeDt * 10.5);
      } else {
        env.flash.value = 0;
      }

      // Drift cloud shadow projection coordinates with ambient storm flow
      env.cloudShadowOffset.value.x += (8 + storm * 14) * safeDt;
      env.cloudShadowOffset.value.y += (3.5 + storm * 6) * safeDt;
    }
    lastFlash = env.flash.value;

    const targetSunDir = HOUR_SUN_DIRS[hour]!;
    if (snapHour) {
      env.sunDir.value.copy(targetSunDir);
    } else if (hk > 0 && env.sunDir.value.distanceToSquared(targetSunDir) > 1e-8) {
      env.sunDir.value.lerp(targetSunDir, hk);
      if (env.sunDir.value.lengthSq() > 1e-8) {
        env.sunDir.value.normalize();
      } else {
        env.sunDir.value.copy(targetSunDir);
      }
    }

    if (hk > 0) {
      env.sunColor.value.lerp(HOUR_SUN_COLS[hour]!, hk);
    }

    tmpStorm.copy(grey).lerp(stormOlive, sGreen * 0.65).lerp(nightGrey, curNight * 0.85);

    targetZenith.copy(HOUR_ZENITHS[hour]!).lerp(tmpStorm, cover * 0.72).multiplyScalar(1 - dark * 0.52);
    if (snapHour) env.zenith.value.copy(targetZenith);
    else if (hk > 0) env.zenith.value.lerp(targetZenith, hk);

    targetHorizon.copy(HOUR_HORIZONS[hour]!).lerp(tmpStorm, cover * 0.78).multiplyScalar(1 - dark * 0.42);
    // Subtle dusty/hazy lift near violent tornado
    if (tornadoProximity > 0.01) {
      targetHorizon.lerp(tmpSun.setRGB(0.22, 0.2, 0.17).multiplyScalar(1 - curNight * 0.75), tornadoProximity * 0.45);
    }
    if (snapHour) SKY.copy(targetHorizon);
    else if (hk > 0) SKY.lerp(targetHorizon, hk);

    env.fogColor.value.copy(SKY);
    // Subtle blue-white lightning glow lifts the horizon fog smoothly without breaking sky continuity
    if (env.flash.value > 0.005) {
      const fBlend = env.flash.value * 0.24;
      env.fogColor.value.lerp(tmpSun.setRGB(0.46, 0.55, 0.72), fBlend > 0.42 ? 0.42 : fBlend);
    }

    // Distance fog density scales naturally from clear horizon to heavy rain / tornado whiteout
    env.fogDensity.value = 0.0004 + fogAmt * 0.00175 + rain * 0.00085 + tornadoProximity * 0.0018;

    const nightDim = 1 - curNight * 0.78;
    env.tint.value
      .copy(white)
      .lerp(env.sunColor.value, 0.65)
      .lerp(stormOlive, sGreen * 0.22)
      .multiplyScalar((1 - dark * 0.52) * curSunsetDim * nightDim)
      .addScalar(env.flash.value * 1.35);
  }

  function setRemoteControlled(remote: boolean): void {
    remoteControlled = remote;
  }

  function getSyncState(): WeatherSyncState {
    return {
      index,
      now: [...now],
      hour,
      age,
      duration: stateDuration,
    };
  }

  function applyRemoteState(s: WeatherSyncState): void {
    if (Number.isFinite(s.index)) {
      index = Math.max(0, Math.min(STATES.length - 1, Math.round(s.index)));
    }
    if (Number.isFinite(s.hour)) {
      hour = Math.max(0, Math.min(HOURS.length - 1, Math.round(s.hour)));
    }
    if (Number.isFinite(s.age) && s.age >= 0) {
      age = s.age;
    }
    if (Number.isFinite(s.duration) && s.duration > 1) {
      stateDuration = s.duration;
    }
    if (Array.isArray(s.now)) {
      const blend = initialized ? 0.35 : 1;
      for (let i = 0; i < 7; i++) {
        const targetVal = s.now[i];
        if (typeof targetVal === 'number' && Number.isFinite(targetVal)) {
          now[i]! += (targetVal - now[i]!) * blend;
        }
      }
    }
  }

  return {
    env,
    update,
    next,
    setTornadoProximity,
    setRemoteControlled,
    getSyncState,
    applyRemoteState,
    storm4: () => {
      index = 6; // Temporale
      age = 0;
    },
    supercell: () => {
      index = 5; // Supercella
      age = 0;
    },
    nextHour: () => {
      hour = (hour + 1) % HOURS.length;
    },
    get rain() {
      return now[1]!;
    },
    get hail() {
      return now[3]!;
    },
    get storm() {
      return now[4]!;
    },
    get fog() {
      return now[5]!;
    },
    get night() {
      return curNight;
    },
    get exposure() {
      return exposure;
    },
    get name() {
      return STATES[index]!.name;
    },
    get hourName() {
      return HOURS[hour]!.name;
    },
  };
}

export type Weather = ReturnType<typeof createWeather>;
