import { settings } from '../core/settings';

const BASE = import.meta.env.BASE_URL;
const STORM_AUDIO_URL = `${BASE}assets/audio/ambient/storm.mp3`;
const WIND_AUDIO_URL = `${BASE}assets/audio/ambient/wind.ogg`;
const CAR_AUDIO_URL = `${BASE}assets/audio/vehicle/engine.mp3`;
const CLICK_AUDIO_URL = `${BASE}assets/audio/ui/click.wav`;
const SIGN_HIT_AUDIO_URL = `${BASE}assets/audio/impact/sign_hit.mp3`;
const VEHICLE_CRASH_AUDIO_URL = `${BASE}assets/audio/impact/vehicle_crash.mp3`;
const AUDIO_PARAM_INTERVAL = 0.033; // 30 Hz smooth continuous updates for crisp gear-shift response
const HAIL_BURST_COOLDOWN = 0.045; // cap transient hail bursts (~22/s max) to keep Web Audio graph lightweight

let shared:
  | {
      ctx: AudioContext;
      out: GainNode;
      ambientOut: GainNode;
      uiOut: GainNode;
      tape: MediaStreamAudioDestinationNode;
      analyser?: AnalyserNode;
      analyserBuf?: Float32Array<ArrayBuffer>;
    }
  | undefined;
let stormRawPromise: Promise<ArrayBuffer | null> | null = null;
let windRawPromise: Promise<ArrayBuffer | null> | null = null;
let carRawPromise: Promise<ArrayBuffer | null> | null = null;
let clickRawPromise: Promise<ArrayBuffer | null> | null = null;
let clickDecodePromise: Promise<AudioBuffer | null> | null = null;
let signHitRawPromise: Promise<ArrayBuffer | null> | null = null;
let vehicleCrashRawPromise: Promise<ArrayBuffer | null> | null = null;
let stormDecodedBuffer: AudioBuffer | null = null;
let windDecodedBuffer: AudioBuffer | null = null;
let signHitBuffer: AudioBuffer | null = null;
let vehicleCrashBuffer: AudioBuffer | null = null;
let carAssets: {
  lowLoop: AudioBuffer;
  lowRefHz: number;
  highLoopA: AudioBuffer;
  highLoopB: AudioBuffer;
  highRefHz: number;
  shiftClip: AudioBuffer;
  shiftRefHz: number;
} | null = null;
let shutterBuffer: AudioBuffer | null = null;
let uiClickBuffer: AudioBuffer | null = null;
let impactNoiseBuffer: AudioBuffer | null = null;
let unlockHooksBound = false;
let suspendedByHidden = false;
let globalUiClickBound = false;
let lastUiClickMs = 0;
let lastImpactMs = 0;
let lastImpactStrength = 0;
let uiClickCount = 0;
let impactCount = 0;
let lastImpactMaterial: ImpactMaterial | null = null;

export type ImpactMaterial = 'vehicle' | 'sign' | 'structure' | 'wood' | 'metal' | 'soft';

export function isAudioReady(): boolean {
  return !!shared && shared.ctx.state === 'running';
}

export function resumeAudio(): void {
  if (shared && shared.ctx.state !== 'running') {
    void shared.ctx.resume().catch(() => {});
  }
}

export function getAudioOutputRms(): {
  state: string;
  outGain: number;
  rms: number;
  uiClickCount: number;
  impactCount: number;
  lastImpactMaterial: ImpactMaterial | null;
} {
  if (!shared) {
    return {
      state: 'uninitialized',
      outGain: 0,
      rms: 0,
      uiClickCount,
      impactCount,
      lastImpactMaterial,
    };
  }
  if (!shared.analyser) {
    const an = shared.ctx.createAnalyser();
    an.fftSize = 512;
    shared.out.connect(an);
    shared.analyser = an;
    shared.analyserBuf = new Float32Array(an.fftSize);
  }
  const buf = shared.analyserBuf!;
  shared.analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i]! * buf[i]!;
  return {
    state: shared.ctx.state,
    outGain: Number(shared.out.gain.value.toFixed(4)),
    rms: Number(Math.sqrt(sum / buf.length).toFixed(5)),
    uiClickCount,
    impactCount,
    lastImpactMaterial,
  };
}

function uiGainForVolume(vol: number): number {
  const v = Math.max(0, Math.min(1, vol));
  return v <= 0.001 ? 0 : Math.pow(v, 1.55) * 0.85;
}

export function audio() {
  if (!shared) {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const out = ctx.createGain();
    out.gain.value = settings.volume * settings.volume;
    const ambientOut = ctx.createGain();
    ambientOut.gain.value = settings.ambientVolume * settings.ambientVolume;
    ambientOut.connect(out);
    const uiOut = ctx.createGain();
    uiOut.gain.value = uiGainForVolume(settings.volume);
    uiOut.connect(ctx.destination);
    const tape = ctx.createMediaStreamDestination();
    out.connect(ctx.destination);
    out.connect(tape);
    shared = { ctx, out, ambientOut, uiOut, tape };

    if (!unlockHooksBound) {
      unlockHooksBound = true;
      const unlock = () => {
        if (!document.hidden) resumeAudio();
      };
      addEventListener('pointerdown', unlock, { passive: true });
      addEventListener('keydown', unlock, { passive: true });
      addEventListener('touchstart', unlock, { passive: true });
      document.addEventListener('visibilitychange', () => {
        if (!shared) return;
        if (document.hidden) {
          if (shared.ctx.state === 'running') {
            suspendedByHidden = true;
            void shared.ctx.suspend().catch(() => {});
          }
        } else if (suspendedByHidden) {
          suspendedByHidden = false;
          resumeAudio();
        }
      });
    }
  }
  return shared;
}

/** Pre-fetches the real storm, wind & pickup engine audio tracks during the loading screen so playback starts immediately. */
export function preloadStormAudio(): Promise<unknown> {
  if (!stormDecodedBuffer && !stormRawPromise) {
    stormRawPromise = fetch(STORM_AUDIO_URL)
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null);
  }
  if (!windDecodedBuffer && !windRawPromise) {
    windRawPromise = fetch(WIND_AUDIO_URL)
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null);
  }
  if (!carAssets && !carRawPromise) {
    carRawPromise = fetch(CAR_AUDIO_URL)
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null);
  }
  if (!uiClickBuffer && !clickRawPromise) {
    clickRawPromise = fetch(CLICK_AUDIO_URL)
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null);
  }
  if (!signHitBuffer && !signHitRawPromise) {
    signHitRawPromise = fetch(SIGN_HIT_AUDIO_URL)
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null);
  }
  if (!vehicleCrashBuffer && !vehicleCrashRawPromise) {
    vehicleCrashRawPromise = fetch(VEHICLE_CRASH_AUDIO_URL)
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null);
  }
  return Promise.all([
    stormRawPromise,
    windRawPromise,
    carRawPromise,
    clickRawPromise,
    signHitRawPromise,
    vehicleCrashRawPromise,
  ]);
}

/** Strips MP3 encoder padding / leading dead silence so recorded impact SFX hit with 0 ms latency. */
function trimLeadingSilence(ctx: AudioContext, src: AudioBuffer, threshold = 0.012): AudioBuffer {
  const chCount = src.numberOfChannels;
  const len = src.length;
  const sr = src.sampleRate;
  let start = 0;
  for (let i = 0; i < len; i++) {
    let peak = 0;
    for (let c = 0; c < chCount; c++) {
      const a = Math.abs(src.getChannelData(c)[i]!);
      if (a > peak) peak = a;
    }
    if (peak >= threshold) {
      start = Math.max(0, i - Math.floor(sr * 0.002));
      break;
    }
  }
  if (start <= 16 || len - start < Math.floor(sr * 0.04)) return src;
  const outLen = len - start;
  const out = ctx.createBuffer(chCount, outLen, sr);
  const fadeIn = Math.min(Math.floor(sr * 0.003), outLen);
  for (let c = 0; c < chCount; c++) {
    const inp = src.getChannelData(c);
    const dst = out.getChannelData(c);
    for (let i = 0; i < outLen; i++) {
      const env = i < fadeIn ? i / fadeIn : 1;
      dst[i] = inp[start + i]! * env;
    }
  }
  return out;
}

/** 4-point Catmull-Rom sample interpolation for click-free pitch-flattening resampling. */
function sampleCubic(arr: Float32Array, pos: number): number {
  const len = arr.length;
  const i1 = Math.max(0, Math.min(len - 1, Math.floor(pos)));
  const t = pos - i1;
  const y0 = arr[Math.max(0, i1 - 1)]!;
  const y1 = arr[i1]!;
  const y2 = arr[Math.min(len - 1, i1 + 1)]!;
  const y3 = arr[Math.min(len - 1, i1 + 2)]!;
  const a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3;
  const a1 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
  const a2 = -0.5 * y0 + 0.5 * y2;
  return ((a0 * t + a1) * t + a2) * t + y1;
}

/**
 * Cuts a slice from the real car recording, dynamically resamples it to flatten its natural RPM sweep
 * to a rock-steady constant pitch `refHz`, then finds the exact autocorrelation phase-locked splice
 * and applies an equal-phase cosine crossfade + RMS normalization -> 100% invisible seamless engine loop!
 */
function buildPhaseLockedEngineLoop(
  ctx: AudioContext,
  src: AudioBuffer,
  startSec: number,
  endSec: number,
  startHz: number,
  endHz: number,
  refHz: number,
  fadeSec = 0.11,
  targetRms = 0.24,
): AudioBuffer {
  const sr = src.sampleRate;
  const chCount = src.numberOfChannels;
  const s0 = Math.max(0, Math.min(src.length - 1, Math.floor(startSec * sr)));
  const s1 = Math.max(s0 + 1024, Math.min(src.length - 1, Math.floor(endSec * sr)));
  const span = s1 - s0;

  // 1. Precompute inverse-pitch resampled source positions so pitch is 100% flat across the clip
  const avgHz = 0.5 * (startHz + endHz);
  const estLen = Math.max(4096, Math.floor(span * (avgHz / refHz)));
  const srcPos = new Float64Array(estLen);
  let p = s0;
  let flatLen = 0;
  while (flatLen < estLen && p < s1 - 2) {
    srcPos[flatLen++] = p;
    const frac = (p - s0) / span;
    const instHz = startHz + (endHz - startHz) * frac;
    p += refHz / Math.max(20, instHz);
  }

  // Resample all channels to flat pitch
  const flatChs: Float32Array[] = [];
  for (let c = 0; c < chCount; c++) {
    const inp = src.getChannelData(c);
    const out = new Float32Array(flatLen);
    for (let i = 0; i < flatLen; i++) out[i] = sampleCubic(inp, srcPos[i]!);
    flatChs.push(out);
  }

  // 2. Autocorrelation search around loop splice to lock exact cylinder-firing phase (zero comb-filtering/thump!)
  const fadeSamples = Math.min(Math.floor(fadeSec * sr), Math.floor(flatLen * 0.28));
  const searchRadius = Math.min(Math.floor((sr / refHz) * 1.15), Math.floor((flatLen - fadeSamples) * 0.18));
  const baseLoopLen = flatLen - fadeSamples - searchRadius;
  const ch0 = flatChs[0]!;

  let bestLen = Math.max(fadeSamples + 64, baseLoopLen);
  let bestScore = -Infinity;
  const cmpStep = 2;
  for (let d = -searchRadius; d <= searchRadius; d += 2) {
    const cand = baseLoopLen + d;
    if (cand <= fadeSamples + 64 || cand + fadeSamples >= flatLen) continue;
    let dot = 0;
    let eA = 0;
    let eB = 0;
    for (let i = 0; i < fadeSamples; i += cmpStep) {
      const a = ch0[i]!;
      const b = ch0[cand + i]!;
      dot += a * b;
      eA += a * a;
      eB += b * b;
    }
    const score = dot / Math.sqrt(eA * eB + 1e-12);
    if (score > bestScore) {
      bestScore = score;
      bestLen = cand;
    }
  }
  // Fine ±2 sample polish around best phase match
  for (let d = -2; d <= 2; d++) {
    const cand = bestLen + d;
    if (cand <= fadeSamples + 64 || cand + fadeSamples >= flatLen) continue;
    let dot = 0;
    let eA = 0;
    let eB = 0;
    for (let i = 0; i < fadeSamples; i++) {
      const a = ch0[i]!;
      const b = ch0[cand + i]!;
      dot += a * b;
      eA += a * a;
      eB += b * b;
    }
    const score = dot / Math.sqrt(eA * eB + 1e-12);
    if (score > bestScore) {
      bestScore = score;
      bestLen = cand;
    }
  }

  // 3. Phase-coherent raised-cosine crossfade across splice -> zero-click infinite loop
  const loopedChs: Float32Array[] = [];
  for (let c = 0; c < chCount; c++) {
    const inp = flatChs[c]!;
    const outArr = new Float32Array(bestLen);
    for (let i = 0; i < bestLen; i++) {
      let s = inp[i]!;
      if (i < fadeSamples) {
        const w = 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeSamples);
        s = inp[i]! * w + inp[bestLen + i]! * (1 - w);
      }
      outArr[i] = s;
    }
    loopedChs.push(outArr);
  }

  // 4. Circular local sliding-window RMS leveling (55ms window) removes ALL rhythmic amplitude swells
  // so top-speed playback sounds 100% steady & continuous with ZERO repeating loop pulse!
  const winHalf = Math.min(Math.floor(sr * 0.028), Math.floor(bestLen * 0.12));
  const winLen = winHalf * 2 + 1;
  const refCh = loopedChs[0]!;
  const envGain = new Float32Array(bestLen);
  let runSq = 0;
  for (let k = -winHalf; k <= winHalf; k++) {
    const v = refCh[(k + bestLen) % bestLen]!;
    runSq += v * v;
  }
  for (let i = 0; i < bestLen; i++) {
    const localRms = Math.sqrt(Math.max(1e-7, runSq / winLen));
    const g = Math.min(3.8, Math.max(0.65, targetRms / localRms));
    envGain[i] = g;
    const oldV = refCh[(i - winHalf + bestLen) % bestLen]!;
    const newV = refCh[(i + winHalf + 1) % bestLen]!;
    runSq += newV * newV - oldV * oldV;
    if (runSq < 0) runSq = 0;
  }

  const loopBuf = ctx.createBuffer(chCount, bestLen, sr);
  for (let c = 0; c < chCount; c++) {
    const inp = loopedChs[c]!;
    const dst = loopBuf.getChannelData(c);
    for (let i = 0; i < bestLen; i++) {
      const leveled = inp[i]! * envGain[i]!;
      dst[i] = Math.abs(leveled) > 0.86 ? Math.tanh(leveled) : leveled;
    }
  }
  return loopBuf;
}

/** Extracts the real mechanical gear-shift drop transient from audio/vehicle/engine.mp3 (t = 0.96..1.25s). */
function buildGearShiftClip(ctx: AudioContext, src: AudioBuffer, startSec: number, endSec: number, targetRms = 0.22): AudioBuffer {
  const sr = src.sampleRate;
  const chCount = src.numberOfChannels;
  const s0 = Math.max(0, Math.min(src.length - 1, Math.floor(startSec * sr)));
  const s1 = Math.max(s0 + 512, Math.min(src.length - 1, Math.floor(endSec * sr)));
  const len = s1 - s0;
  const ch0 = src.getChannelData(0);
  let sumSq = 0;
  for (let i = s0; i < s1; i++) sumSq += ch0[i]! * ch0[i]!;
  const rms = Math.sqrt(sumSq / Math.max(1, len));
  const normGain = rms > 0.002 ? Math.min(3.2, Math.max(0.8, targetRms / rms)) : 1.0;
  const fade = Math.min(Math.floor(sr * 0.032), Math.floor(len * 0.25));

  const out = ctx.createBuffer(chCount, len, sr);
  for (let c = 0; c < chCount; c++) {
    const inp = src.getChannelData(c);
    const dst = out.getChannelData(c);
    for (let i = 0; i < len; i++) {
      let env = 1;
      if (i < fade) env = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
      else if (i >= len - fade) env = 0.5 - 0.5 * Math.cos((Math.PI * (len - 1 - i)) / fade);
      const boosted = inp[s0 + i]! * normGain * env;
      dst[i] = Math.abs(boosted) > 0.86 ? Math.tanh(boosted) : boosted;
    }
  }
  return out;
}

/** Builds all engine loop & shift buffers from the decoded audio/vehicle/engine.mp3 recording. */
function buildCarEngineAssets(ctx: AudioContext, decoded: AudioBuffer) {
  const dur = decoded.duration;
  // Lower-register steady segment (t = 1.20..1.73s, pitch 51.8 -> 55.3 Hz flattened & RMS-leveled to 53.5 Hz)
  const lowLoop = buildPhaseLockedEngineLoop(
    ctx,
    decoded,
    Math.min(1.20, dur * 0.62),
    Math.min(1.73, dur * 0.94),
    51.8,
    55.3,
    53.5,
    0.10,
    0.22,
  );
  // Two mutually incommensurate upper-register loops (flat pitch + flat RMS envelope = 100% constant top-speed roar!)
  const highLoopA = buildPhaseLockedEngineLoop(
    ctx,
    decoded,
    Math.min(0.14, dur * 0.08),
    Math.min(0.96, dur * 0.53),
    57.3,
    63.8,
    60.0,
    0.12,
    0.22,
  );
  const highLoopB = buildPhaseLockedEngineLoop(
    ctx,
    decoded,
    Math.min(0.24, dur * 0.13),
    Math.min(0.89, dur * 0.49),
    58.1,
    63.3,
    60.0,
    0.11,
    0.22,
  );
  // Real recorded gear-shift drop right at t = 0.96..1.25s (64.1 -> 51.1 Hz!)
  const shiftClip = buildGearShiftClip(
    ctx,
    decoded,
    Math.min(0.96, dur * 0.52),
    Math.min(1.25, dur * 0.69),
    0.20,
  );
  return {
    lowLoop,
    lowRefHz: 53.5,
    highLoopA,
    highLoopB,
    highRefHz: 60.0,
    shiftClip,
    shiftRefHz: 60.0,
  };
}

/**
 * Extracts the active core of a decoded track (trimming quiet tails)
 * and bakes an equal-power crossfade at the loop seam for zero clicks or silence gaps.
 */
function buildSeamlessLoop(
  ctx: AudioContext,
  src: AudioBuffer,
  minSkipHeadSec: number,
  minSkipTailSec: number,
  fadeSec = 2.0,
  targetRms = 0.24,
): AudioBuffer {
  const sr = src.sampleRate;
  const chCount = src.numberOfChannels;
  const total = src.length;
  const dur = src.duration;
  if (dur < fadeSec * 3 + 4) return src;

  const win = Math.max(1, Math.floor(sr * 0.5));
  const ch0 = src.getChannelData(0);
  const rmsAt = (sampleIdx: number) => {
    let sum = 0;
    const end = Math.min(total, sampleIdx + win);
    for (let i = sampleIdx; i < end; i++) sum += ch0[i]! * ch0[i]!;
    return Math.sqrt(sum / Math.max(1, end - sampleIdx));
  };

  let peakRms = 0;
  for (let s = 0; s < total - win; s += win) {
    const r = rmsAt(s);
    if (r > peakRms) peakRms = r;
  }
  const thresh = peakRms * 0.14;

  let startSample = Math.floor(Math.min(minSkipHeadSec, dur * 0.12) * sr);
  for (let s = startSample; s < total - win * 4; s += win) {
    if (rmsAt(s) >= thresh) {
      startSample = s;
      break;
    }
  }
  let endSample = Math.floor(Math.max(dur * 0.72, dur - minSkipTailSec) * sr);
  for (let s = total - win; s > startSample + sr * (fadeSec * 2 + 4); s -= win) {
    if (rmsAt(s) >= thresh) {
      endSample = Math.min(total, s + win);
      break;
    }
  }

  const fadeSamples = Math.floor(sr * fadeSec);
  const coreLen = endSample - startSample - fadeSamples;
  if (coreLen < sr * 6) return src;

  // Measure core RMS & normalize gently with soft saturation so quiet storm recordings are rich & never clip!
  let coreSumSq = 0;
  for (let i = 0; i < coreLen; i += 4) {
    const v = ch0[startSample + i]!;
    coreSumSq += v * v;
  }
  const coreRms = Math.sqrt(coreSumSq / Math.max(1, coreLen / 4));
  const normGain = coreRms > 0.002 ? Math.min(3.4, Math.max(0.75, targetRms / coreRms)) : 1.0;

  const out = ctx.createBuffer(chCount, coreLen, sr);
  for (let c = 0; c < chCount; c++) {
    const inp = src.getChannelData(c);
    const dst = out.getChannelData(c);
    for (let i = 0; i < coreLen; i++) {
      let s = inp[startSample + i]!;
      if (i < fadeSamples) {
        const t = i / fadeSamples;
        const aIn = Math.sin(t * Math.PI * 0.5);
        const aOut = Math.cos(t * Math.PI * 0.5);
        s = s * aIn + inp[startSample + coreLen + i]! * aOut;
      }
      const boosted = s * normGain;
      dst[i] = Math.abs(boosted) > 0.85 ? Math.tanh(boosted) : boosted;
    }
  }
  return out;
}

/** Crisp, unmistakable DSLR mechanical mirror-slap & dual-curtain shutter click! */
export function playShutterSound(): void {
  if (settings.volume <= 0.001) return;
  try {
    const { ctx, out } = audio();
    if (ctx.state !== 'running') {
      void ctx.resume().catch(() => {});
    }
    if (!shutterBuffer) {
      const sr = ctx.sampleRate;
      const len = Math.floor(sr * 0.15);
      const buf = ctx.createBuffer(1, len, sr);
      const d = buf.getChannelData(0);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const u = i / sr;
        const wn = Math.random() * 2 - 1;
        lp = lp * 0.72 + wn * 0.28;
        // Stage 1 (0ms): crisp mechanical shutter curtain open + solid DSLR mirror thump
        const thump1 = Math.sin(2 * Math.PI * 220 * u) * Math.exp(-u * 85) * 0.78;
        const click1 = (wn * 0.85 + Math.sin(2 * Math.PI * 2900 * u) * 0.35) * Math.exp(-u * 115) * 0.95;
        // Stage 2 (42ms): second curtain snap + mirror return click
        const u2 = u - 0.042;
        const thump2 = u2 > 0 ? Math.sin(2 * Math.PI * 310 * u2) * Math.exp(-u2 * 105) * 0.58 : 0;
        const click2 = u2 > 0 ? (wn * 0.8 + lp * 0.5 + Math.sin(2 * Math.PI * 3600 * u2) * 0.3) * Math.exp(-u2 * 130) * 0.88 : 0;
        const s = (thump1 + click1 + thump2 + click2) * 1.15;
        d[i] = Math.max(-0.98, Math.min(0.98, Math.tanh(s)));
      }
      shutterBuffer = buf;
    }
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = shutterBuffer;
    const shelf = ctx.createBiquadFilter();
    shelf.type = 'highshelf';
    shelf.frequency.value = 1800;
    shelf.gain.value = 4.5;
    const gain = ctx.createGain();
    gain.gain.value = 1.05;
    src.connect(shelf).connect(gain).connect(out);
    src.onended = () => {
      src.disconnect();
      shelf.disconnect();
      gain.disconnect();
    };
    src.start(t);
  } catch {
    /* ignore */
  }
}

/**
 * Plays the real recorded audio/ui/click.wav for every button/control across menus, settings & gallery.
 * Connected directly to Volume generale via `uiOut` so pause-muting engine/wind never silences UI clicks.
 */
function ensureClickBufferDecoded(ctx: AudioContext): Promise<AudioBuffer | null> {
  if (uiClickBuffer) return Promise.resolve(uiClickBuffer);
  if (clickDecodePromise) return clickDecodePromise;
  if (!clickRawPromise) {
    clickRawPromise = fetch(CLICK_AUDIO_URL)
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null);
  }
  clickDecodePromise = clickRawPromise
    .then((raw) => (raw ? ctx.decodeAudioData(raw.slice(0)) : null))
    .then((decoded) => {
      if (decoded) {
        uiClickBuffer = decoded;
        clickRawPromise = null;
      }
      clickDecodePromise = null;
      return uiClickBuffer;
    })
    .catch(() => {
      clickDecodePromise = null;
      return null;
    });
  return clickDecodePromise;
}

export function playUiClick(kind: 'tap' | 'toggle' | 'back' = 'tap'): void {
  const nowMs = performance.now();
  if (nowMs - lastUiClickMs < 42) return;
  lastUiClickMs = nowMs;

  try {
    const { ctx, uiOut } = audio();
    if (ctx.state !== 'running') void ctx.resume().catch(() => {});
    const targetUiGain = uiGainForVolume(settings.volume);
    uiOut.gain.setTargetAtTime(targetUiGain, ctx.currentTime, 0.015);
    if (targetUiGain <= 0.0001) return;

    const trigger = (buf: AudioBuffer) => {
      if (uiGainForVolume(settings.volume) <= 0.0001) return;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = kind === 'back' ? 0.94 : kind === 'toggle' ? 1.05 : 1.0;
      const g = ctx.createGain();
      g.gain.value = 1.0;
      src.connect(g).connect(uiOut);
      src.onended = () => {
        src.disconnect();
        g.disconnect();
      };
      src.start(ctx.currentTime);
      uiClickCount++;
    };

    if (uiClickBuffer) {
      trigger(uiClickBuffer);
    } else {
      void ensureClickBufferDecoded(ctx).then((buf) => {
        if (buf) trigger(buf);
      });
    }
  } catch {
    /* ignore */
  }
}

/**
 * Installs a single lightweight document-level listener so EVERY button, tab, toggle, dropdown,
 * gallery item, and control across the entire website plays a crisp tactile click sound.
 */
export function installGlobalUiClickAudio(): void {
  if (globalUiClickBound) return;
  globalUiClickBound = true;

  const CLICK_SELECTOR =
    'button, [role="button"], a[href], select, input[type="checkbox"], input[type="radio"], input[type="range"], #gallery article img, #lightbox';

  document.addEventListener(
    'pointerdown',
    (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const target = e.target as Element | null;
      if (!target) return;
      const el = target.closest(CLICK_SELECTOR) as HTMLElement | null;
      if (!el) return;
      if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return;
      // Avoid stacking a UI tap click on top of the mobile shutter/record capture button
      if (el.classList.contains('tc-capture')) return;
      const isBack =
        el.classList.contains('back') ||
        el.classList.contains('close') ||
        el.classList.contains('tc-close') ||
        el.classList.contains('lightbox-close') ||
        /indietro|back|chiudi|close|^[×✕←]$/.test((el.textContent ?? '').trim().toLowerCase());
      const isToggle =
        el.tagName === 'SELECT' ||
        (el.tagName === 'INPUT' && ((el as HTMLInputElement).type === 'checkbox' || (el as HTMLInputElement).type === 'radio'));
      playUiClick(isBack ? 'back' : isToggle ? 'toggle' : 'tap');
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    'change',
    (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.tagName === 'SELECT') playUiClick('toggle');
    },
    { capture: true, passive: true },
  );
}

/**
 * Realistic physically scaled collision / impact sound for hitting vehicles, structures,
 * trees, poles, fences, signs, barrels, rocks & hay bales.
 * Routed into Master `out` bus (respects Volume generale & records onto camcorder tape!).
 */
export function playImpact(intensity: number, material: ImpactMaterial = 'structure'): void {
  const str = Math.max(0, Math.min(1, intensity));
  if (str < 0.08) return;

  const nowMs = performance.now();
  // Cooldown prevents wall-scrape machine-gunning while allowing a significantly harder hit to break through
  if (nowMs - lastImpactMs < 115 && str < lastImpactStrength * 1.35) return;
  lastImpactMs = nowMs;
  lastImpactStrength = str;

  try {
    if (settings.volume <= 0.001 || !isAudioReady()) return;
    const { ctx, out } = audio();

    if (!impactNoiseBuffer) {
      const sr = ctx.sampleRate;
      const len = Math.floor(sr * 0.45);
      const buf = ctx.createBuffer(1, len, sr);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      impactNoiseBuffer = buf;
    }

    const t = ctx.currentTime;

    // Play real recorded audio clips for road signs (sign_hit.mp3) and vehicle crashes (vehicle_crash.mp3)!
    const recordedBuf =
      material === 'sign' ? signHitBuffer : material === 'vehicle' ? vehicleCrashBuffer : null;
    if (recordedBuf) {
      const src = ctx.createBufferSource();
      src.buffer = recordedBuf;
      // Subtle organic pitch variation + intensity-scaled loudness so light bumps & heavy hits feel distinct
      const jitter = 0.94 + Math.random() * 0.12;
      src.playbackRate.value = (material === 'sign' ? 0.96 + str * 0.12 : 0.92 + str * 0.14) * jitter;
      const g = ctx.createGain();
      g.gain.value = material === 'sign' ? 0.42 + str * 0.52 : 0.38 + str * 0.68;
      src.connect(g).connect(out);
      src.onended = () => {
        src.disconnect();
        g.disconnect();
      };
      src.start(t);
      impactCount++;
      lastImpactMaterial = material;
      return;
    }

    const masterAmp = (0.24 + str * 0.62) * (material === 'soft' ? 0.68 : 1.0);
    const bus = ctx.createGain();
    bus.gain.value = masterAmp;
    bus.connect(out);

    let pendingNodes = 0;
    const doneNode = () => {
      if (--pendingNodes <= 0) {
        try { bus.disconnect(); } catch { /* ignore */ }
      }
    };

    // 1. Heavy 1.8-ton chassis low-end thud (gives immediate physical weight to every impact)
    const thudOsc = ctx.createOscillator();
    thudOsc.type = material === 'metal' ? 'triangle' : 'sine';
    const baseHz = material === 'soft' ? 76 : material === 'wood' ? 92 : material === 'metal' ? 118 : 104;
    const endHz = material === 'soft' ? 28 : 34;
    const thudDur = 0.13 + str * 0.15;
    thudOsc.frequency.setValueAtTime(baseHz + str * 28, t);
    thudOsc.frequency.exponentialRampToValueAtTime(endHz, t + thudDur);
    const thudGain = ctx.createGain();
    thudGain.gain.setValueAtTime(0.001, t);
    thudGain.gain.linearRampToValueAtTime(0.85, t + 0.005);
    thudGain.gain.exponentialRampToValueAtTime(0.001, t + thudDur);
    thudOsc.connect(thudGain).connect(bus);
    pendingNodes++;
    thudOsc.onended = () => {
      thudOsc.disconnect();
      thudGain.disconnect();
      doneNode();
    };
    thudOsc.start(t);
    thudOsc.stop(t + thudDur + 0.015);

    // 2. Material-specific body crunch / wood crack / concrete slam / metal clang
    const crunchSrc = ctx.createBufferSource();
    crunchSrc.buffer = impactNoiseBuffer;
    const crunchFilter = ctx.createBiquadFilter();
    const crunchGain = ctx.createGain();
    const crunchDur = (material === 'vehicle' ? 0.24 : material === 'soft' ? 0.12 : 0.19) + str * 0.16;

    if (material === 'vehicle') {
      crunchFilter.type = 'bandpass';
      crunchFilter.frequency.setValueAtTime(760 + str * 420, t);
      crunchFilter.frequency.exponentialRampToValueAtTime(240, t + crunchDur);
      crunchFilter.Q.value = 1.1;
    } else if (material === 'metal') {
      crunchFilter.type = 'bandpass';
      crunchFilter.frequency.setValueAtTime(1480 + str * 520, t);
      crunchFilter.frequency.exponentialRampToValueAtTime(520, t + crunchDur);
      crunchFilter.Q.value = 2.1;
    } else if (material === 'wood') {
      crunchFilter.type = 'bandpass';
      crunchFilter.frequency.setValueAtTime(420 + str * 260, t);
      crunchFilter.frequency.exponentialRampToValueAtTime(160, t + crunchDur);
      crunchFilter.Q.value = 1.6;
    } else if (material === 'soft') {
      crunchFilter.type = 'lowpass';
      crunchFilter.frequency.setValueAtTime(290 + str * 140, t);
      crunchFilter.Q.value = 0.7;
    } else {
      // Concrete / building / boulder heavy dry structural crunch
      crunchFilter.type = 'lowpass';
      crunchFilter.frequency.setValueAtTime(620 + str * 580, t);
      crunchFilter.frequency.exponentialRampToValueAtTime(175, t + crunchDur);
      crunchFilter.Q.value = 0.9;
    }

    crunchGain.gain.setValueAtTime(0.001, t);
    crunchGain.gain.linearRampToValueAtTime(material === 'vehicle' ? 0.95 : 0.78, t + 0.006);
    crunchGain.gain.exponentialRampToValueAtTime(0.001, t + crunchDur);
    crunchSrc.connect(crunchFilter).connect(crunchGain).connect(bus);
    pendingNodes++;
    crunchSrc.onended = () => {
      crunchSrc.disconnect();
      crunchFilter.disconnect();
      crunchGain.disconnect();
      doneNode();
    };
    crunchSrc.start(t);
    crunchSrc.stop(t + crunchDur + 0.015);

    // 3. Metallic fender ring (vehicles & metal poles/signs/barrels/pumps)
    if (material === 'vehicle' || material === 'metal') {
      const ringDur = 0.14 + str * 0.16;
      const freqs = material === 'metal' ? [560, 915] : [385, 645];
      for (let i = 0; i < freqs.length; i++) {
        const ro = ctx.createOscillator();
        ro.type = 'triangle';
        ro.frequency.setValueAtTime(freqs[i]! * (0.95 + Math.random() * 0.10), t);
        ro.frequency.exponentialRampToValueAtTime(freqs[i]! * 0.78, t + ringDur);
        const rg = ctx.createGain();
        rg.gain.setValueAtTime(0.001, t);
        rg.gain.linearRampToValueAtTime(material === 'metal' ? 0.34 : 0.22, t + 0.004);
        rg.gain.exponentialRampToValueAtTime(0.001, t + ringDur);
        ro.connect(rg).connect(bus);
        pendingNodes++;
        ro.onended = () => {
          ro.disconnect();
          rg.disconnect();
          doneNode();
        };
        ro.start(t);
        ro.stop(t + ringDur + 0.015);
      }
    }

    // 4. Crisp high-frequency debris/scrape scatter on medium & heavy collisions
    if (str > 0.28 && material !== 'soft') {
      const debSrc = ctx.createBufferSource();
      debSrc.buffer = impactNoiseBuffer;
      const debFilter = ctx.createBiquadFilter();
      debFilter.type = 'bandpass';
      debFilter.frequency.value = material === 'vehicle' ? 2850 : 1950;
      debFilter.Q.value = 1.2;
      const debDur = 0.08 + str * 0.16;
      const debGain = ctx.createGain();
      debGain.gain.setValueAtTime(0.001, t + 0.008);
      debGain.gain.linearRampToValueAtTime((str - 0.2) * 0.48, t + 0.018);
      debGain.gain.exponentialRampToValueAtTime(0.001, t + debDur);
      debSrc.connect(debFilter).connect(debGain).connect(bus);
      pendingNodes++;
      debSrc.onended = () => {
        debSrc.disconnect();
        debFilter.disconnect();
        debGain.disconnect();
        doneNode();
      };
      debSrc.start(t + 0.008, Math.random() * 0.12);
      debSrc.stop(t + debDur + 0.02);
    }

    impactCount++;
    lastImpactMaterial = material;
  } catch {
    /* ignore */
  }
}

export interface Scene {
  paused: boolean;
  speed: number;
  throttle: number;
  grounded: boolean;
  cab: boolean;
  wind: number;
  rain: number;
  hail: number;
  storm: number;
  cover?: number;
  twister: null | { distance: number; pan: number; kind?: string };
}

export function createSound() {
  const { ctx, out, ambientOut, uiOut } = audio();
  if (ctx.state !== 'running') {
    void ctx.resume().catch(() => {});
  }
  const noise = ctx.createBuffer(1, ctx.sampleRate * 3, ctx.sampleRate);
  const data = noise.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;

  const layer = (type: BiquadFilterType, freq: number, source?: AudioScheduledSourceNode, dest: AudioNode = out) => {
    const src = source ?? Object.assign(ctx.createBufferSource(), { buffer: noise, loop: true });
    const filter = new BiquadFilterNode(ctx, { type, frequency: freq });
    const gain = new GainNode(ctx, { gain: 0 });
    const pan = new StereoPannerNode(ctx);
    src.connect(filter).connect(gain).connect(pan).connect(dest);
    src.start();
    return { filter, gain, pan };
  };

  // Ambient tornado sub-bass rumble -> ambientOut bus
  const rumble = layer('lowpass', 90, undefined, ambientOut);

  // Real recorded pickup engine (from audio/vehicle/engine.mp3) routed into general `out` bus:
  // 3 mutually incommensurate pitch-flattened & RMS-leveled loops -> 100% steady at top speed with ZERO loop pulse!
  const engineFilter = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 1300, Q: 0.85 });
  const engineMasterGain = new GainNode(ctx, { gain: 0 });
  const engineLowGain = new GainNode(ctx, { gain: 0.8 });
  const engineHighGain = new GainNode(ctx, { gain: 0.2 });
  engineLowGain.connect(engineFilter);
  engineHighGain.connect(engineFilter);
  engineFilter.connect(engineMasterGain).connect(out);

  let engineLowSrc: AudioBufferSourceNode | null = null;
  let engineHighSrcA: AudioBufferSourceNode | null = null;
  let engineHighSrcB: AudioBufferSourceNode | null = null;
  let carTrackReady = false;

  const startCarEngine = (assets: NonNullable<typeof carAssets>) => {
    const lowSrc = ctx.createBufferSource();
    lowSrc.buffer = assets.lowLoop;
    lowSrc.loop = true;
    lowSrc.connect(engineLowGain);
    lowSrc.start(0);
    engineLowSrc = lowSrc;

    // Two overlapping incommensurate high-RPM loops at 0.71 gain each (equal-power sum = 1.0) eliminate any top-speed loop beat!
    const hiSubA = new GainNode(ctx, { gain: 0.71 });
    const hiSubB = new GainNode(ctx, { gain: 0.71 });
    hiSubA.connect(engineHighGain);
    hiSubB.connect(engineHighGain);

    const highSrcA = ctx.createBufferSource();
    highSrcA.buffer = assets.highLoopA;
    highSrcA.loop = true;
    highSrcA.connect(hiSubA);
    highSrcA.start(0, assets.highLoopA.duration * 0.27);
    engineHighSrcA = highSrcA;

    const highSrcB = ctx.createBufferSource();
    highSrcB.buffer = assets.highLoopB;
    highSrcB.loop = true;
    highSrcB.connect(hiSubB);
    highSrcB.start(0, assets.highLoopB.duration * 0.64);
    engineHighSrcB = highSrcB;

    carTrackReady = true;
  };

  const triggerGearShiftSound = (shiftHz: number, cab: boolean) => {
    if (!carAssets || ctx.state !== 'running' || settings.volume <= 0.001) return;
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = carAssets.shiftClip;
    src.playbackRate.value = Math.max(0.55, Math.min(2.1, shiftHz / carAssets.shiftRefHz));
    const filt = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: cab ? 1050 : 2800, Q: 0.8 });
    const g = new GainNode(ctx, { gain: cab ? 0.036 : 0.052 });
    src.connect(filt).connect(g).connect(out);
    src.onended = () => {
      src.disconnect();
      filt.disconnect();
      g.disconnect();
    };
    src.start(t);
  };

  // Tire-on-road / field rolling texture (vehicle -> general out bus)
  const tires = layer('bandpass', 360, undefined, out);
  tires.filter.Q.value = 0.85;

  // Tornado voice: low roar plus two howling whistles, tuned per tornado type
  const roar = layer('bandpass', 160, undefined, ambientOut);
  const howlA = layer('bandpass', 600, undefined, ambientOut);
  const howlB = layer('bandpass', 900, undefined, ambientOut);
  roar.filter.Q.value = 0.8;
  // [roar Hz, howl Hz, howl sharpness, roar level, howl level, pulse Hz]
  const VOICES: Record<string, [number, number, number, number, number, number]> = {
    Corda: [240, 940, 14, 0.7, 1.5, 0.9],
    Cono: [160, 560, 8, 1.2, 1.1, 0.6],
    Cuneo: [75, 260, 4, 2.4, 0.7, 0.25],
    Multivortice: [140, 500, 10, 1.4, 1.2, 2.6],
    Gemelli: [180, 660, 12, 1.1, 1.2, 0.7],
  };

  const horn = new OscillatorNode(ctx, { type: 'triangle', frequency: 500 });
  const siren = layer('lowpass', 900, horn, ambientOut);

  // 1. Real recorded storm atmosphere layer (audio/ambient/storm.mp3) -> ambientOut bus
  const stormFilter = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 18000, Q: 0.7 });
  const stormGain = new GainNode(ctx, { gain: 0 });
  stormFilter.connect(stormGain).connect(ambientOut);
  let stormTrackReady = false;

  const startStormBuffer = (buf: AudioBuffer) => {
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.connect(stormFilter);
    src.start(0, Math.random() * Math.max(1, buf.duration - 2));
    stormTrackReady = true;
  };

  // 2. Real recorded prairie/howling wind layer (CC0 audio/ambient/wind.ogg) -> ambientOut bus
  const windFilter = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 2400, Q: 0.65 });
  const windGain = new GainNode(ctx, { gain: 0 });
  windFilter.connect(windGain).connect(ambientOut);
  let windSource: AudioBufferSourceNode | null = null;
  let windTrackReady = false;

  const startWindBuffer = (buf: AudioBuffer) => {
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.connect(windFilter);
    src.start(0, Math.random() * Math.max(1, buf.duration - 2));
    windSource = src;
    windTrackReady = true;
  };

  void preloadStormAudio();

  if (stormDecodedBuffer) {
    startStormBuffer(stormDecodedBuffer);
  } else if (stormRawPromise) {
    void stormRawPromise
      .then((raw) => (raw ? ctx.decodeAudioData(raw.slice(0)) : null))
      .then((decoded) => {
        if (!decoded) return;
        stormDecodedBuffer = buildSeamlessLoop(ctx, decoded, 13.0, 16.0, 2.0);
        stormRawPromise = null; // release compressed MP3 ArrayBuffer after decoding
        startStormBuffer(stormDecodedBuffer);
      })
      .catch(() => { /* ignore */ });
  }

  if (windDecodedBuffer) {
    startWindBuffer(windDecodedBuffer);
  } else if (windRawPromise) {
    void windRawPromise
      .then((raw) => (raw ? ctx.decodeAudioData(raw.slice(0)) : null))
      .then((decoded) => {
        if (!decoded) return;
        windDecodedBuffer = buildSeamlessLoop(ctx, decoded, 0.4, 0.6, 2.0);
        windRawPromise = null; // release compressed OGG ArrayBuffer after decoding
        startWindBuffer(windDecodedBuffer);
      })
      .catch(() => { /* ignore */ });
  }

  if (carAssets) {
    startCarEngine(carAssets);
  } else if (carRawPromise) {
    void carRawPromise
      .then((raw) => (raw ? ctx.decodeAudioData(raw.slice(0)) : null))
      .then((decoded) => {
        if (!decoded) return;
        carAssets = buildCarEngineAssets(ctx, decoded);
        carRawPromise = null; // release compressed MP3 ArrayBuffer after decoding
        startCarEngine(carAssets);
      })
      .catch(() => { /* ignore */ });
  }

  // Eagerly decode real impact SFX (sign_hit.mp3 & vehicle_crash.mp3) with leading-silence trim for 0 ms sync!
  if (!signHitBuffer && signHitRawPromise) {
    void signHitRawPromise
      .then((raw) => (raw ? ctx.decodeAudioData(raw.slice(0)) : null))
      .then((decoded) => {
        if (!decoded) return;
        signHitBuffer = trimLeadingSilence(ctx, decoded);
        signHitRawPromise = null;
      })
      .catch(() => { /* ignore */ });
  }
  if (!vehicleCrashBuffer && vehicleCrashRawPromise) {
    void vehicleCrashRawPromise
      .then((raw) => (raw ? ctx.decodeAudioData(raw.slice(0)) : null))
      .then((decoded) => {
        if (!decoded) return;
        vehicleCrashBuffer = trimLeadingSilence(ctx, decoded);
        vehicleCrashRawPromise = null;
      })
      .catch(() => { /* ignore */ });
  }

  // short filtered noise: hail & debris -> ambientOut; wipers & radio static -> general out
  function burst(freq: number, gain: number, length: number, pan = 0, ambient = false): void {
    if (ctx.state !== 'running') return;
    const src = new AudioBufferSourceNode(ctx, { buffer: noise });
    const filter = new BiquadFilterNode(ctx, { type: 'bandpass', frequency: freq });
    const g = new GainNode(ctx, { gain: 0 });
    const panner = new StereoPannerNode(ctx, { pan });
    const t = ctx.currentTime;
    // Anchor start at t so linearRampToValueAtTime fades in cleanly from 0 instead of clicking from t = 0
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain, t + length * 0.2);
    g.gain.linearRampToValueAtTime(0, t + length);
    src.connect(filter).connect(g).connect(panner).connect(ambient ? ambientOut : out);
    src.onended = () => {
      src.disconnect();
      filter.disconnect();
      g.disconnect();
      panner.disconnect();
    };
    const maxOffset = Math.max(0, noise.duration - length - 0.02);
    src.start(t, Math.random() * maxOffset, length);
  }

  // Cached AudioParam target values avoid flooding the Web Audio automation queue when unchanged
  // (Finite sentinels guaranteed far outside valid ranges — NEVER NaN, since `Math.abs(x - NaN) > eps` is always false!)
  let lastOutGain = -1;
  let lastUiGain = -1;
  let lastAmbientGain = -1;
  let lastStormGain = -1;
  let lastStormFreq = -1;
  let lastWindGain = -1;
  let lastWindFreq = -1;
  let lastWindRate = -1;
  let lastRumbleGain = -1;
  let lastRumblePan = -99;
  let lastRoarGain = -1;
  let lastHowlAGain = -1;
  let lastHowlBGain = -1;
  let lastRoarFreq = -1;
  let lastHowlAFreq = -1;
  let lastHowlBFreq = -1;
  let lastHowlQ = -1;
  let lastTornadoPan = -99;
  // 5-speed automatic transmission state matched to pickup physics (0..38 m/s forward, 0..8 m/s reverse)
  const GEAR_MIN = [0.0, 5.2, 11.0, 17.5, 24.8] as const;
  const GEAR_MAX = [9.4, 16.6, 24.4, 32.2, 41.0] as const;
  let gear = 0; // 0..4 => 1st..5th gear
  let rpm = 0.08;
  let shiftTimer = 0;
  let shiftCooldown = 0;
  let shiftBlip = 0;

  let lastEngineLowRate = -1;
  let lastEngineHighRate = -1;
  let lastEngineHighMix = -1;
  let lastEngineFreq = -1;
  let lastEngineGain = -1;
  let lastTireGain = -1;
  let lastTireFreq = -1;
  let lastHornFreq = -1;
  let lastSirenGain = -1;
  let lastPaused = false;
  let lastCab = false;
  let paramAcc = AUDIO_PARAM_INTERVAL; // fire immediately on first update
  let hailCooldown = 0;
  let wiper = 0;
  let time = 0;

  function update(dt: number, s: Scene): void {
    time += dt;
    paramAcc += dt;
    if (hailCooldown > 0) hailCooldown -= dt;
    if (shiftTimer > 0) shiftTimer = Math.max(0, shiftTimer - dt);
    if (shiftCooldown > 0) shiftCooldown = Math.max(0, shiftCooldown - dt);
    if (shiftBlip > 0) shiftBlip = Math.max(0, shiftBlip - dt * 4.0);

    // Step 5-speed gearbox & physical RPM at full frame rate for razor-accurate shift timing!
    const absSpeed = Math.abs(s.speed);
    const absThrottle = Math.min(1, Math.max(0, Math.abs(s.throttle)));
    const pressingPedal = absThrottle > 0.05;
    const reversing = s.grounded && s.speed < -0.5;
    let targetRpm = 0.07;

    if (!s.paused) {
      if (!s.grounded) {
        // Airborne (e.g. lifted by a tornado!): NEVER rev or shift from midair tumble velocity!
        // Engine responds strictly to actual player throttle pedal, otherwise rests calmly at idle!
        shiftTimer = 0;
        shiftBlip = 0;
        targetRpm = pressingPedal ? 0.14 + absThrottle * 0.48 : 0.07;
      } else if (reversing) {
        gear = 0;
        targetRpm = pressingPedal
          ? Math.min(0.88, 0.14 + (absSpeed / 8.5) * 0.58 + absThrottle * 0.12)
          : Math.min(0.32, 0.08 + (absSpeed / 8.5) * 0.22);
      } else if (absSpeed < 0.45) {
        gear = 0;
        targetRpm = 0.07 + absThrottle * 0.40;
      } else {
        const gMin = GEAR_MIN[gear]!;
        const gMax = GEAR_MAX[gear]!;
        const gSpan = gMax - gMin;
        const gFrac = (absSpeed - gMin) / gSpan;

        // Upshift ONLY while actively accelerating on the ground (never while coasting or airborne!)
        const upThresh = 0.74 + absThrottle * 0.19;
        if (gear < 4 && gFrac > upThresh && shiftCooldown <= 0 && absThrottle > 0.14) {
          const prevHz = 36 + rpm * 64;
          gear++;
          shiftTimer = 0.18;
          shiftCooldown = 0.48;
          triggerGearShiftSound(prevHz, s.cab);
        } else {
          // Downshift smoothly on deceleration (blip ONLY on active kickdown throttle, never when coasting!)
          const downThresh = absThrottle > 0.75 ? 0.24 : 0.11;
          if (gear > 0 && gFrac < downThresh && shiftCooldown <= 0) {
            gear--;
            shiftCooldown = 0.45;
            if (absThrottle > 0.55) shiftBlip = 0.18;
          }
        }

        const nMin = GEAR_MIN[gear]!;
        const nMax = GEAR_MAX[gear]!;
        // Clamp top-gear fraction cleanly to 0.90 so max speed locks rock-steady without rev-limiter oscillation!
        const uMax = gear === 4 ? 0.90 : 1.0;
        const u = Math.max(0, Math.min(uMax, (absSpeed - nMin) / (nMax - nMin)));
        if (pressingPedal) {
          targetRpm = Math.min(0.94, Math.max(0.16, 0.22 + u * 0.66 + absThrottle * 0.06 + shiftBlip));
        } else {
          // Off-throttle coasting: calm low engine-braking RPM, zero self-acceleration!
          targetRpm = Math.min(0.46, Math.max(0.08, 0.10 + u * 0.32));
        }
      }

      // Crisp drop during upshift, smooth climb under throttle, gentle coast-down when off pedal
      const lerpSpeed = shiftTimer > 0 ? 14.0 : targetRpm > rpm ? 7.0 : 4.2;
      rpm += (targetRpm - rpm) * Math.min(1, dt * lerpSpeed);
    }

    const now = ctx.currentTime;

    // Master ("Volume generale") & Ambient ("Volume ambientale") use perceptual quadratic taper (v^2)
    // so 5% = -52 dB (truly whisper-quiet!) and 50% = -12 dB (natural half-loudness).
    const vMaster = Math.max(0, Math.min(1, settings.volume));
    const targetOut = s.paused ? 0 : vMaster * vMaster;
    if (Math.abs(targetOut - lastOutGain) > 0.00005 || (targetOut === 0 && lastOutGain !== 0)) {
      out.gain.setTargetAtTime(targetOut, now, 0.08);
      lastOutGain = targetOut;
    }
    const targetUi = uiGainForVolume(vMaster);
    if (Math.abs(targetUi - lastUiGain) > 0.0005 || (targetUi === 0 && lastUiGain !== 0)) {
      uiOut.gain.setTargetAtTime(targetUi, now, 0.04);
      lastUiGain = targetUi;
    }
    const vAmb = Math.max(0, Math.min(1, settings.ambientVolume));
    const targetAmbient = vAmb * vAmb;
    if (Math.abs(targetAmbient - lastAmbientGain) > 0.00005 || (targetAmbient === 0 && lastAmbientGain !== 0)) {
      ambientOut.gain.setTargetAtTime(targetAmbient, now, 0.08);
      lastAmbientGain = targetAmbient;
    }

    // Immediate response on pause or cab-view transition; throttle smooth continuous curves to 20 Hz
    const stateFlipped = s.paused !== lastPaused || s.cab !== lastCab;
    lastPaused = s.paused;
    lastCab = s.cab;

    const near = s.twister ? Math.max(0, 1 - s.twister.distance / 1500) : 0;

    if (stateFlipped || paramAcc >= AUDIO_PARAM_INTERVAL) {
      paramAcc = 0;

      // 1. Real recorded storm bed (audio/ambient/storm.mp3, RMS-normalized) — enters gently as storm clouds build & swells in rain/tornado!
      const cloudBuild = Math.max(0, ((s.cover ?? 0) - 0.48) / 0.52) * 0.28;
      const stormDrive = Math.min(1, Math.max(cloudBuild, s.storm * 0.98, s.rain * 0.92, near * 0.92));
      const realStormVol = stormTrackReady ? Math.pow(stormDrive, 0.78) * 1.05 * (s.cab ? 0.65 : 1.0) : 0;
      if (Math.abs(realStormVol - lastStormGain) > 0.003) {
        stormGain.gain.setTargetAtTime(realStormVol, now, 0.35);
        lastStormGain = realStormVol;
      }
      const stormCut = s.cab ? 1450 : 18000;
      if (stormCut !== lastStormFreq) {
        stormFilter.frequency.setTargetAtTime(stormCut, now, 0.2);
        lastStormFreq = stormCut;
      }

      // 2. Real recorded prairie wind loop (CC0 audio/ambient/wind.ogg) — gentle subtle breeze in calm weather, builds smoothly in storms
      const windNorm = Math.min(1, Math.max(0, (s.wind - 1.5) / 48));
      const gustPulse = 0.88 + 0.12 * Math.sin(time * 1.15);
      const windVol = windTrackReady ? (0.11 + Math.pow(windNorm, 0.92) * 0.36) * (s.cab ? 0.56 : 1.0) * gustPulse : 0;
      if (Math.abs(windVol - lastWindGain) > 0.003) {
        windGain.gain.setTargetAtTime(windVol, now, 0.25);
        lastWindGain = windVol;
      }
      const windCut = s.cab ? 880 + windNorm * 1600 : 2200 + windNorm * 11500;
      if (Math.abs(windCut - lastWindFreq) > 12) {
        windFilter.frequency.setTargetAtTime(windCut, now, 0.25);
        lastWindFreq = windCut;
      }
      if (windSource) {
        const windRate = 0.88 + windNorm * 0.34;
        if (Math.abs(windRate - lastWindRate) > 0.005) {
          windSource.playbackRate.setTargetAtTime(windRate, now, 0.4);
          lastWindRate = windRate;
        }
      }

      // Per-type tornado roar and howl, swelling with proximity and panned towards the funnel
      // Skipped entirely when silent (zero automation spam & zero per-frame array allocations!)
      const reachN = near * near * (s.cab ? 0.6 : 1);
      if (reachN <= 0.0001) {
        if (lastRoarGain !== 0) {
          roar.gain.gain.setTargetAtTime(0, now, 0.3);
          lastRoarGain = 0;
        }
        if (lastHowlAGain !== 0) {
          howlA.gain.gain.setTargetAtTime(0, now, 0.3);
          lastHowlAGain = 0;
        }
        if (lastHowlBGain !== 0) {
          howlB.gain.gain.setTargetAtTime(0, now, 0.3);
          lastHowlBGain = 0;
        }
      } else {
        const kind = s.twister?.kind ?? '';
        const voice = VOICES[kind] ?? VOICES.Cono!;
        const roarHz = voice[0];
        const howlHz = voice[1];
        const howlQ = voice[2];
        const roarLvl = voice[3];
        const howlLvl = voice[4];
        const pulse = voice[5];
        const swell = 0.75 + 0.25 * Math.sin(time * pulse * 6.283) * Math.sin(time * 1.7);
        const sway = Math.sin(time * 0.9) * 0.18 + Math.sin(time * 2.3) * 0.07;

        const nextRoarFreq = roarHz * (1 + sway * 0.4);
        if (Math.abs(nextRoarFreq - lastRoarFreq) > 1.5) {
          roar.filter.frequency.setTargetAtTime(nextRoarFreq, now, 0.2);
          lastRoarFreq = nextRoarFreq;
        }
        const nextRoarGain = reachN * roarLvl * swell;
        if (Math.abs(nextRoarGain - lastRoarGain) > 0.004) {
          roar.gain.gain.setTargetAtTime(nextRoarGain, now, 0.3);
          lastRoarGain = nextRoarGain;
        }
        if (howlQ !== lastHowlQ) {
          howlA.filter.Q.value = howlQ;
          howlB.filter.Q.value = howlQ;
          lastHowlQ = howlQ;
        }
        const nextHowlAFreq = howlHz * (1 + sway);
        if (Math.abs(nextHowlAFreq - lastHowlAFreq) > 3) {
          howlA.filter.frequency.setTargetAtTime(nextHowlAFreq, now, 0.15);
          lastHowlAFreq = nextHowlAFreq;
        }
        const nextHowlBFreq = howlHz * (kind === 'Gemelli' ? 1.19 : 1.5) * (1 - sway);
        if (Math.abs(nextHowlBFreq - lastHowlBFreq) > 3) {
          howlB.filter.frequency.setTargetAtTime(nextHowlBFreq, now, 0.15);
          lastHowlBFreq = nextHowlBFreq;
        }
        const nextHowlAGain = reachN * howlLvl * swell;
        if (Math.abs(nextHowlAGain - lastHowlAGain) > 0.004) {
          howlA.gain.gain.setTargetAtTime(nextHowlAGain, now, 0.3);
          lastHowlAGain = nextHowlAGain;
        }
        const nextHowlBGain = reachN * howlLvl * 0.55;
        if (Math.abs(nextHowlBGain - lastHowlBGain) > 0.004) {
          howlB.gain.gain.setTargetAtTime(nextHowlBGain, now, 0.3);
          lastHowlBGain = nextHowlBGain;
        }
        const tPan = (s.twister?.pan ?? 0) * 0.8;
        if (Math.abs(tPan - lastTornadoPan) > 0.015) {
          roar.pan.pan.setTargetAtTime(tPan, now, 0.15);
          howlA.pan.pan.setTargetAtTime(tPan, now, 0.15);
          howlB.pan.pan.setTargetAtTime(tPan, now, 0.15);
          lastTornadoPan = tPan;
        }
      }

      // Sub-bass tornado proximity rumble
      const rumbleVol = near * near * 2.2;
      if (Math.abs(rumbleVol - lastRumbleGain) > 0.004) {
        rumble.gain.gain.setTargetAtTime(rumbleVol, now, 0.4);
        lastRumbleGain = rumbleVol;
      }
      if (rumbleVol > 0.0005) {
        const pan = s.twister?.pan ?? 0;
        if (Math.abs(pan - lastRumblePan) > 0.015) {
          rumble.pan.pan.setTargetAtTime(pan, now, 0.1);
          lastRumblePan = pan;
        }
      }

      // Real recorded pickup engine (audio/vehicle/engine.mp3) driven by 5-speed gearbox & RPM -> routed to Volume generale!
      if (carTrackReady && carAssets && engineLowSrc && engineHighSrcA && engineHighSrcB) {
        // 36 Hz deep idle purr -> 98 Hz smooth top-speed roar (rock-steady in 5th gear, crisp drop on every upshift!)
        const engineHz = 36 + rpm * 62;
        const lowRate = Math.max(0.55, Math.min(2.05, engineHz / carAssets.lowRefHz));
        const highRate = Math.max(0.55, Math.min(2.05, engineHz / carAssets.highRefHz));
        const tc = shiftTimer > 0 ? 0.035 : 0.06;
        if (Math.abs(lowRate - lastEngineLowRate) > 0.004) {
          engineLowSrc.playbackRate.setTargetAtTime(lowRate, now, tc);
          lastEngineLowRate = lowRate;
        }
        if (Math.abs(highRate - lastEngineHighRate) > 0.004) {
          engineHighSrcA.playbackRate.setTargetAtTime(highRate, now, tc);
          // Subtle +0.35% detune on 2nd high tap prevents phase-locking/comb beats at sustained top speed!
          engineHighSrcB.playbackRate.setTargetAtTime(highRate * 1.0035, now, tc);
          lastEngineHighRate = highRate;
        }

        // Keep at least 28% low-register warmth blended even at top speed so all 3 incommensurate loops mask any seam!
        const loadBlend = Math.min(1, Math.max(0, (rpm * 0.76 + absThrottle * 0.30 - 0.16) / 0.62));
        const highMix = (loadBlend * loadBlend * (3 - 2 * loadBlend)) * 0.78;
        if (Math.abs(highMix - lastEngineHighMix) > 0.008) {
          engineLowGain.gain.setTargetAtTime(Math.cos(highMix * Math.PI * 0.5), now, 0.09);
          engineHighGain.gain.setTargetAtTime(Math.sin(highMix * Math.PI * 0.5), now, 0.09);
          lastEngineHighMix = highMix;
        }

        // Torque-converter shift cut dips volume & closes exhaust brightness briefly across every upshift
        const shiftCut = shiftTimer > 0 ? 1.0 - 0.28 * Math.sin((shiftTimer / 0.18) * Math.PI) : 1.0;
        const throttlePresence = pressingPedal ? 1.0 : 0.62;
        const engCut =
          (s.cab ? 620 + rpm * 920 + absThrottle * 420 : 1050 + rpm * 2800 + absThrottle * 1900) *
          (shiftTimer > 0 ? 0.78 : throttlePresence);
        if (Math.abs(engCut - lastEngineFreq) > 15) {
          engineFilter.frequency.setTargetAtTime(engCut, now, 0.08);
          lastEngineFreq = engCut;
        }

        // Balanced, restrained pickup engine loudness (quiet at 5% master volume, comfortable cruise at 50-80%)
        const engVol =
          (0.048 + rpm * 0.042 + absThrottle * 0.038) *
          (s.cab ? 0.74 : 1.0) *
          shiftCut;
        if (Math.abs(engVol - lastEngineGain) > 0.002) {
          engineMasterGain.gain.setTargetAtTime(engVol, now, shiftTimer > 0 ? 0.035 : 0.09);
          lastEngineGain = engVol;
        }
      }

      // Tire rolling sound ONLY while wheels are touching the ground (silent when airborne in a tornado!)
      const speedNorm = s.grounded ? Math.min(1, absSpeed / 28) : 0;
      const tireVol = speedNorm * speedNorm * 0.09 * (s.cab ? 0.65 : 1.0);
      if (Math.abs(tireVol - lastTireGain) > 0.002) {
        tires.gain.gain.setTargetAtTime(tireVol, now, 0.12);
        lastTireGain = tireVol;
      }
      const tireFreq = 260 + speedNorm * 340;
      if (Math.abs(tireFreq - lastTireFreq) > 8) {
        tires.filter.frequency.setTargetAtTime(tireFreq, now, 0.15);
        lastTireFreq = tireFreq;
      }

      // Distant tornado siren — skip horn frequency automation entirely when silent!
      const sirenVol = s.twister && s.twister.distance > 500 && s.twister.distance < 2500 ? 0.025 : 0;
      if (sirenVol !== lastSirenGain) {
        siren.gain.gain.setTargetAtTime(sirenVol, now, 1);
        lastSirenGain = sirenVol;
      }
      if (sirenVol > 0) {
        const hornFreq = 520 + 180 * Math.sin(time * 1.3);
        if (Math.abs(hornFreq - lastHornFreq) > 2) {
          horn.frequency.setTargetAtTime(hornFreq, now, 0.05);
          lastHornFreq = hornFreq;
        }
      }
    }

    if (s.paused) return;
    if (s.hail > 0.01 && hailCooldown <= 0 && Math.random() < s.hail * dt * 40) {
      hailCooldown = HAIL_BURST_COOLDOWN;
      burst(s.cab ? 1800 : 3500, 0.28, 0.04, Math.random() * 2 - 1, true);
    }
    if (near > 0.6 && Math.random() < dt * 5) burst(150 + Math.random() * 500, near * 0.7, 0.25, s.twister!.pan, true);
    if (s.cab && (s.rain > 0.03 || s.hail > 0.03) && (wiper -= dt) < 0) {
      wiper = 0.8;
      burst(700, 0.12, 0.45, 0, false);
    }
  }

  // CB radio: static around a synthetic voice
  function radio(text: string): void {
    if (settings.volume <= 0.001) return;
    burst(1800, 0.25, 0.5);
    if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') return;
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = settings.language === 'en' ? 'en-US' : 'it-IT';
      u.rate = 1.1;
      u.pitch = 0.6;
      u.volume = Math.max(0, Math.min(1, settings.volume));
      u.onend = () => burst(2200, 0.2, 0.35);
      u.onerror = () => {};
      speechSynthesis.speak(u);
    } catch {
      /* speech synthesis unavailable or blocked */
    }
  }

  // Pre-allocated telemetry object avoids 2 string + 2 object allocations per frame
  const telemetryBuf = { gear: 1, rpm: 0.08, shifting: false };

  return {
    update,
    radio,
    get stormLoaded() {
      return stormTrackReady;
    },
    get windLoaded() {
      return windTrackReady;
    },
    get carLoaded() {
      return carTrackReady;
    },
    get impactAudioLoaded() {
      return !!signHitBuffer && !!vehicleCrashBuffer;
    },
    get engineTelemetry() {
      telemetryBuf.gear = gear + 1;
      telemetryBuf.rpm = Math.round(rpm * 1000) * 0.001;
      telemetryBuf.shifting = shiftTimer > 0;
      return telemetryBuf;
    },
  };
}
