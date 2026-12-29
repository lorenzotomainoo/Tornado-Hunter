import { createTerrain, hash } from '../core/noise';

const SPACING = 768;
const INV_SPACING = 1 / SPACING;
const STEP = 256;
const INV_STEP = 1 / STEP;
const HALF_INV_STEP = 0.5 * INV_STEP;
export const HALF = [4, 3] as const; // asphalt, dirt

export interface Sample { height: number; asphalt: number; dirt: number; asphaltSigned?: number } // edge distances, <0 on road

export function createRoads(seed: number) {
  const terrain = createTerrain(seed);
  const crossings = new Map<number, number>();
  const base = (axis: number, i: number) => i * SPACING + (hash(seed, axis, i) - 0.5) * 240;
  const control = (axis: number, i: number, k: number) => (hash(seed, axis + 10, i, k) - 0.5) * 90;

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

  // Per-axis exists() interval cache: valid while u in [exLo, exHi) for same i
  const exI = [Number.NaN, Number.NaN];
  const exLo = [0, 0];
  const exHi = [0, 0];
  const exRes = [true, true];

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
      for (let n = 0; n < 4; n++) u = line(1 - axis, j, line(axis, i, u));
      if (crossings.size > 5000) crossings.clear();
      crossings.set(key, u);
    }
    return u;
  }

  const isAsphalt = (i: number) => ((i % 3) + 3) % 3 === 0;

  // Some dirt segments between two junctions are missing: T-junctions and forks.
  function exists(axis: number, i: number, u: number): boolean {
    if (isAsphalt(i)) return true;
    if (exI[axis] === i && u >= exLo[axis]! && u < exHi[axis]!) return exRes[axis]!;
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
    const res = hash(seed, axis + 20, i, j) > 0.3;
    exI[axis] = i;
    exLo[axis] = lo;
    exHi[axis] = hi;
    exRes[axis] = res;
    return res;
  }

  function sample(x: number, z: number, out?: Sample): Sample {
    let edge0 = 40;
    let edge1 = 40;
    let signed0 = 99;
    let asphHits = 0;
    let sum = 0;
    let sumH = 0;
    let blend = 0;

    // Because SPACING=768 and |base(i) - i*768| <= 120, only i = Math.round(across / 768) can ever be within 110m
    // (for i = near +/- 1, |across - base(i)| >= 768 - 384 - 120 = 264 > 110 ALWAYS!).
    for (let axis = 0; axis < 2; axis++) {
      const across = axis === 0 ? x : z;
      const along = axis === 0 ? z : x;
      const i = Math.round(across * INV_SPACING);
      const bv = getBase(axis, i);
      const da = across - bv;
      if (da > 110 || da < -110) continue;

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
      }

      const type = isAsphalt(i) ? 0 : 1;
      const signed = (across - centre) * invHypot;
      const e = Math.abs(signed) - HALF[type];
      if (type === 0 && e < 2.4 && exists(axis, i, along)) {
        asphHits++;
      }
      const curEdge = type === 0 ? edge0 : edge1;
      if (e >= curEdge || !exists(axis, i, along)) continue;
      if (type === 0) {
        edge0 = e;
        signed0 = signed;
      } else {
        edge1 = e;
      }
      if (e < 12) {
        const w = 1 - smooth((e - 2) * 0.1);
        const h = axis === 0 ? terrain(centre, along) : terrain(along, centre);
        sum += w;
        sumH += w * h;
        if (w > blend) blend = w;
      }
    }

    let height = terrain(x, z);
    if (sum > 0) height += (sumH / sum - height) * blend;
    const nearest = edge0 < edge1 ? edge0 : edge1;
    // Skip expensive Math.exp on >85% of samples far from roads (at nearest >= 10, ditch depth < 2e-13m)
    if (nearest < 10) {
      const d = (nearest - 3) * (1 / 1.3);
      height -= 0.7 * Math.exp(-d * d); // ditch
    }
    // Pause yellow centerline cleanly before & inside 4-way asphalt intersections (199 sentinel -> rejected by gradient guard!)
    const finalSigned = asphHits >= 2 ? 199 : signed0;
    if (out) {
      out.height = height;
      out.asphalt = edge0;
      out.dirt = edge1;
      out.asphaltSigned = finalSigned;
      return out;
    }
    return { height, asphalt: edge0, dirt: edge1, asphaltSigned: finalSigned };
  }

  return { sample, line };
}

function smooth(t: number): number {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}
