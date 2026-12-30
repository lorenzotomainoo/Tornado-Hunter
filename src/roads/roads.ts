import { createTerrain, hash } from '../core/noise';

const SPACING = 768;
const INV_SPACING = 1 / SPACING;
const STEP = 256;
const INV_STEP = 1 / STEP;
const HALF_INV_STEP = 0.5 * INV_STEP;
export const HALF = [4, 3] as const; // legacy export (asphalt, dirt)
const HALF_ARTERIAL = 4.4; // main state highway (continuous)
const HALF_SECONDARY = 3.6; // rural county asphalt (T-junctions, L-corners & scenic spurs)
const HALF_DIRT = 3.0; // rural farm dirt tracks
const LANE_OFFSET_ARTERIAL = 2.15; // right-hand lane center on 8.8m arterial highway (between 0m centerline and 4.05m edge line)
const LANE_OFFSET_SECONDARY = 1.75; // right-hand lane center on 7.2m secondary asphalt (between 0m centerline and 3.25m edge line)

export interface Sample { height: number; asphalt: number; dirt: number; asphaltSigned?: number } // edge distances, <0 on road

export function createRoads(seed: number) {
  const terrain = createTerrain(seed);
  const crossings = new Map<number, number>();
  const base = (axis: number, i: number) => i * SPACING + (hash(seed, axis, i) - 0.5) * 240;

  const isAsphaltIndex = (i: number): boolean => i % 3 === 0;
  const isArterialIndex = (i: number): boolean => i % 6 === 0;

  // Varied per-road curvature personality: straight Kansas highways, gently winding county roads, and sweeping S-curves.
  // Strictly bounded |control| <= 82m -> Catmull-Rom peak offset <= 93m, safely inside |da| < 145m early-out.
  function control(axis: number, i: number, k: number): number {
    const p = hash(seed, axis + 30, i);
    const arterial = isArterialIndex(i);
    const h = hash(seed, axis + 10, i, k) - 0.5;
    // Straight prairie highway (~45% of arterials, ~22% of secondary/dirt)
    if (p < (arterial ? 0.45 : 0.22)) {
      const phase = hash(seed, axis + 31, i) * 6.2831853;
      return Math.sin(k * 0.28 + phase) * 16 + h * 20;
    }
    // Sweeping rural S-curves (~25% of arterials, ~38% of secondary/dirt)
    if (p > (arterial ? 0.75 : 0.62)) {
      const phase = hash(seed, axis + 31, i) * 6.2831853;
      const freq = 0.36 + hash(seed, axis + 32, i) * 0.24;
      const macroAmp = arterial ? 46 : 58;
      return Math.sin(k * freq + phase) * macroAmp + h * 46;
    }
    // Classic gently winding rural road
    return h * (arterial ? 74 : 96);
  }

  // Per-axis Catmull-Rom segment caches (eliminates redundant hash & cubic coeff work across chunk/wheat row sweeps)
  const segI = [Number.NaN, Number.NaN];
  const segK = [Number.NaN, Number.NaN];
  const segBase = [0, 0];
  const segB = [0, 0];
  const segC1 = [0, 0];
  const segC2 = [0, 0];
  const segC3 = [0, 0];

  // Per-axis base value cache (separate from segment cache so early-out check doesn't thrash seg coeffs)
  const baseI = [Number.NaN, Number.NaN];
  const baseVal = [0, 0];

  // Per-axis exact-along point cache (axis 0 has constant z across an entire row sweep -> 100% O(1) hit!)
  const ptI = [Number.NaN, Number.NaN];
  const ptU = [Number.NaN, Number.NaN];
  const ptCentre = [0, 0];
  const ptInvHypot = [1, 1];
  const ptH = [Number.NaN, Number.NaN];

  // Per-axis interval cache: valid while u in [exLo, exHi) for same i
  const exI = [Number.NaN, Number.NaN];
  const exLo = [0, 0];
  const exHi = [0, 0];
  const exRes = [true, true];
  const exPrev = [true, true];
  const exNext = [true, true];

  function getBase(axis: number, i: number): number {
    if (baseI[axis] === i) return baseVal[axis]!;
    const v = base(axis, i);
    baseI[axis] = i;
    baseVal[axis] = v;
    return v;
  }

  function loadSegment(axis: number, i: number, k: number): void {
    if (segI[axis] === i && segK[axis] === k) return;
    const bv = getBase(axis, i);
    const a = control(axis, i, k - 1);
    const b = control(axis, i, k);
    const c = control(axis, i, k + 1);
    const d = control(axis, i, k + 2);
    segI[axis] = i;
    segK[axis] = k;
    segBase[axis] = bv;
    segB[axis] = b;
    segC1[axis] = c - a;
    segC2[axis] = 2 * a - 5 * b + 4 * c - d;
    segC3[axis] = 3 * b - a - 3 * c + d;
  }

  // axis 0: x = line(0, i, z); axis 1: z = line(1, i, x). Catmull-Rom over global control points.
  function line(axis: number, i: number, u: number): number {
    const uStep = u * INV_STEP;
    const k = Math.floor(uStep);
    const t = uStep - k;
    loadSegment(axis, i, k);
    return segBase[axis]! + 0.5 * (2 * segB[axis]! + t * (segC1[axis]! + t * (segC2[axis]! + t * segC3[axis]!)));
  }

  function crossing(axis: number, i: number, j: number): number {
    // Numeric bit-packed key avoids string template allocations in hot road/terrain loops
    const key = axis * 4294967296 + (i + 32768) * 65536 + (j + 32768);
    let u = crossings.get(key);
    if (u === undefined) {
      u = base(1 - axis, j);
      for (let n = 0; n < 6; n++) u = line(1 - axis, j, line(axis, i, u));
      if (crossings.size > 5000) crossings.clear();
      crossings.set(key, u);
    }
    return u;
  }

  // Main arterials (i % 6 === 0) are always continuous.
  // Secondary asphalt (i % 3 === 0, not arterial) ONLY starts/ends at continuous arterial highways (j = 6*k),
  // guaranteeing 100% true asphalt T-junctions and ZERO awkward dead-end asphalt stumps at dirt tracks or fields!
  // Dirt tracks ONLY start/ends at existing asphalt highways (arterial or existing secondary asphalt).
  function segExistsByJ(axis: number, i: number, j: number): boolean {
    if (isArterialIndex(i)) return true;
    if (isAsphaltIndex(i)) {
      const b6 = Math.floor(j / 6);
      return hash(seed, axis + 20, i, b6) > 0.35;
    }
    const b6 = Math.floor(j / 6);
    const mid = b6 * 6 + 3;
    const midAsphaltExists = segExistsByJ(1 - axis, mid, i);
    const key = midAsphaltExists ? Math.floor(j / 3) : b6;
    return hash(seed, axis + 20, i, key) > 0.32;
  }

  function loadInterval(axis: number, i: number, u: number): void {
    if (exI[axis] === i && u >= exLo[axis]! && u < exHi[axis]!) return;
    let j = Math.floor(u * INV_SPACING);
    let lo = crossing(axis, i, j);
    while (lo > u) {
      j--;
      lo = crossing(axis, i, j);
    }
    let hi = crossing(axis, i, j + 1);
    while (hi <= u) {
      j++;
      lo = hi;
      hi = crossing(axis, i, j + 1);
    }
    exI[axis] = i;
    exLo[axis] = lo;
    exHi[axis] = hi;
    exRes[axis] = segExistsByJ(axis, i, j);
    exPrev[axis] = segExistsByJ(axis, i, j - 1);
    exNext[axis] = segExistsByJ(axis, i, j + 1);
  }

  function segmentExists(axis: 0 | 1, i: number, u: number): boolean {
    if (isArterialIndex(i)) return true;
    loadInterval(axis, i, u);
    return exRes[axis]!;
  }

  function sample(x: number, z: number, out?: Sample): Sample {
    let edge0 = 40;
    let edge1 = 40;
    let edge0Flare = 1;
    let edge1Flare = 1;
    let signed0 = 99;
    let asphHits = 0;
    let suppressCenter = false;
    let sum = 0;
    let sumH = 0;
    let blend = 0;

    // Because SPACING=768 and |base(i) - i*768| <= 120, only i = Math.round(across / 768) can ever be within 145m
    // (for i = near +/- 1, |across - base(i)| >= 768 - 384 - 120 = 264 > 145 ALWAYS!).
    for (let axis = 0; axis < 2; axis++) {
      const across = axis === 0 ? x : z;
      const along = axis === 0 ? z : x;
      const i = Math.round(across * INV_SPACING);
      const bv = getBase(axis, i);
      const da = across - bv;
      if (da > 145 || da < -145) continue;

      let centre: number;
      let invHypot: number;
      if (ptI[axis] === i && ptU[axis] === along) {
        centre = ptCentre[axis]!;
        invHypot = ptInvHypot[axis]!;
      } else {
        const uStep = along * INV_STEP;
        const k = Math.floor(uStep);
        const t = uStep - k;
        loadSegment(axis, i, k);
        const c1 = segC1[axis]!;
        const c2 = segC2[axis]!;
        const c3 = segC3[axis]!;
        centre = segBase[axis]! + 0.5 * (2 * segB[axis]! + t * (c1 + t * (c2 + t * c3)));
        // Exact analytical Catmull-Rom derivative avoids a second full spline evaluation!
        const slope = HALF_INV_STEP * (c1 + t * (2 * c2 + 3 * t * c3));
        invHypot = 1 / Math.sqrt(1 + slope * slope);
        ptI[axis] = i;
        ptU[axis] = along;
        ptCentre[axis] = centre;
        ptInvHypot[axis] = invHypot;
        ptH[axis] = Number.NaN;
      }

      const asphaltRoad = i % 3 === 0;
      const arterial = asphaltRoad && i % 6 === 0;
      const hw = arterial ? HALF_ARTERIAL : asphaltRoad ? HALF_SECONDARY : HALF_DIRT;
      const signed = (across - centre) * invHypot;
      const absSigned = Math.abs(signed);

      let e: number;
      let nearEnd = false;
      let flareAmt = 1;
      if (arterial) {
        e = absSigned - hw;
      } else {
        loadInterval(axis, i, along);
        if (exRes[axis]) {
          e = absSigned - hw;
          const dTermLo = !exPrev[axis] ? along - exLo[axis]! : 99;
          const dTermHi = !exNext[axis] ? exHi[axis]! - along : 99;
          const dTerm = dTermLo < dTermHi ? dTermLo : dTermHi;
          if (dTerm < 6.0) {
            nearEnd = true;
            flareAmt = smooth(dTerm * 0.35);
          }
        } else {
          // Smooth C1 semicircular end-cap / turnaround where a terminating road ends (zero cliff/ditch discontinuity!)
          const dLo = exPrev[axis] ? along - exLo[axis]! : 99;
          const dHi = exNext[axis] ? exHi[axis]! - along : 99;
          const dEnd = dLo < dHi ? dLo : dHi;
          if (dEnd >= 16) continue;
          // Arc-length scaling along curved terminating roads prevents the end-cap from protruding past angled crossing edges
          const dEndArc = dEnd / invHypot;
          e = Math.sqrt(signed * signed + dEndArc * dEndArc) - hw;
          nearEnd = true;
          flareAmt = 0;
        }
      }

      if (asphaltRoad && e < 3.4) {
        asphHits++;
        if (nearEnd) suppressCenter = true;
      }

      if (asphaltRoad) {
        const k = 3.0 * (flareAmt < edge0Flare ? flareAmt : edge0Flare);
        const canFlare = k > 0.01 && edge0 < 12 && e < 12;
        if (e < edge0 || canFlare) {
          if (e < edge0) {
            signed0 = signed;
            edge0Flare = flareAmt;
          }
          edge0 = canFlare ? smin(edge0, e, k) : e < edge0 ? e : edge0;
        }
      } else {
        const k = 2.4 * (flareAmt < edge1Flare ? flareAmt : edge1Flare);
        const canFlare = k > 0.01 && edge1 < 10 && e < 10;
        if (e < edge1 || canFlare) {
          if (e < edge1) edge1Flare = flareAmt;
          edge1 = canFlare ? smin(edge1, e, k) : e < edge1 ? e : edge1;
        }
      }

      if (e < 12) {
        const w = 1 - smooth((e - 2) * 0.1);
        let h = ptH[axis]!;
        if (Number.isNaN(h)) {
          h = axis === 0 ? terrain(centre, along) : terrain(along, centre);
          ptH[axis] = h;
        }
        sum += w;
        sumH += w * h;
        if (w > blend) blend = w;
      }
    }

    let height = terrain(x, z);
    if (sum > 0) height += (sumH / sum - height) * blend;
    const nearest = edge0 < edge1 ? edge0 : edge1;
    // Wide, gentle drainage swale well-resolved by 2m LOD0 vertices (eliminates dark sawtooth/square normal aliasing along road verges!)
    if (nearest > 0.6 && nearest < 13.5) {
      const shoulderFade = smooth((nearest - 0.6) * 0.45);
      const d = (nearest - 4.2) * (1 / 2.45);
      height -= 0.42 * shoulderFade * Math.exp(-d * d);
    }
    // Pause yellow centerline cleanly before & inside ALL asphalt junctions (4-way, T-junctions & turnarounds — zero T-bar artifacts!)
    const finalSigned = asphHits >= 2 || suppressCenter ? 199 : signed0;
    if (out) {
      out.height = height;
      out.asphalt = edge0;
      out.dirt = edge1;
      out.asphaltSigned = finalSigned;
      return out;
    }
    return { height, asphalt: edge0, dirt: edge1, asphaltSigned: finalSigned };
  }

  function pickRandomSpawn(rng: () => number = Math.random): { x: number; z: number; yaw: number } {
    const asphaltIndices = [-3, 0, 3];
    const tmp: Sample = { height: 0, asphalt: 40, dirt: 40 };
    for (let attempt = 0; attempt < 64; attempt++) {
      const axis: 0 | 1 = rng() < 0.5 ? 0 : 1;
      const i = asphaltIndices[Math.floor(rng() * asphaltIndices.length)] ?? 0;
      const u = (rng() - 0.5) * 3800;
      if (!segmentExists(axis, i, u)) continue;
      // Ensure >= 65m clear of nearest intersections on both sides (asphalt & dirt crossings)
      loadInterval(axis, i, u);
      if (u - exLo[axis]! < 65 || exHi[axis]! - u < 65) continue;

      const c0 = line(axis, i, u);
      const cx = axis === 0 ? c0 : u;
      const cz = axis === 0 ? u : c0;

      const dir = rng() < 0.5 ? 1 : -1;
      const dc = line(axis, i, u + dir * 2) - line(axis, i, u - dir * 2);
      const dx = axis === 0 ? dc : dir * 4;
      const dz = axis === 0 ? dir * 4 : dc;
      const yaw = Math.atan2(dx, dz);

      // Offset cleanly into the right-hand driving lane relative to heading yaw:
      // Forward F = (sin(yaw), 0, cos(yaw)), Right R = F x Up = (-cos(yaw), 0, sin(yaw)) in Three.js Y-up right-handed coords
      const laneOffset = isArterialIndex(i) ? LANE_OFFSET_ARTERIAL : LANE_OFFSET_SECONDARY;
      const lx = cx - Math.cos(yaw) * laneOffset;
      const lz = cz + Math.sin(yaw) * laneOffset;

      sample(lx, lz, tmp);
      if (tmp.asphalt > -1.2 || tmp.dirt < 12 || tmp.asphaltSigned === 199) continue;

      return { x: lx, z: lz, yaw };
    }
    // Guaranteed deterministic fallback at exact midpoint between crossings on continuous arterial highway (axis 0, i = 0),
    // cleanly offset into the right-hand driving lane
    const uFallback = 0.5 * (crossing(0, 0, 0) + crossing(0, 0, 1));
    const c0 = line(0, 0, uFallback);
    const dc = line(0, 0, uFallback + 2) - line(0, 0, uFallback - 2);
    const yawFallback = Math.atan2(dc, 4);
    const lxFallback = c0 - Math.cos(yawFallback) * LANE_OFFSET_ARTERIAL;
    const lzFallback = uFallback + Math.sin(yawFallback) * LANE_OFFSET_ARTERIAL;
    return { x: lxFallback, z: lzFallback, yaw: yawFallback };
  }

  const getSpacing = (): number => SPACING;

  return { sample, line, pickRandomSpawn, isAsphaltIndex, segmentExists, getSpacing };
}

function smooth(t: number): number {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}
