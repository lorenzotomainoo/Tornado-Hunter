import { createRoads, type Sample } from '../roads/roads';
import { fieldAt } from '../world/fields';
import { CELL, CELLS } from './grid';

let roads: ReturnType<typeof createRoads> | undefined;
let roadsSeed = Number.NaN;
const tmpSample: Sample = { height: 0, asphalt: 40, dirt: 40 };

// 32x32 coarse presence grid (each cell = 8x8 texels = 12m x 12m):
// bit 0 (1) = any wheat/stubble (type <= 2), bit 1 (2) = sunflower (type === 4), bit 2 (4) = tall wheat (type <= 1)
const COARSE_DIM = CELLS >> 3;

// RGBA per cell: ground height, wheat density, field type
self.onmessage = (e: MessageEvent<{ seed: number; minX: number; minZ: number }>) => {
  const { seed, minX, minZ } = e.data;
  if (!roads || roadsSeed !== seed) {
    roads = createRoads(seed);
    roadsSeed = seed;
  }
  const r = roads;
  const data = new Float32Array(CELLS * CELLS * 4);
  const presence = new Uint8Array(COARSE_DIM * COARSE_DIM);
  let o = 0;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let j = 0; j < CELLS; j++) {
    const z = minZ + (j + 0.5) * CELL;
    const cjRow = (j >> 3) * COARSE_DIM;
    for (let i = 0; i < CELLS; i++) {
      const x = minX + (i + 0.5) * CELL;
      const s = r.sample(x, z, tmpSample);
      const h = s.height;
      if (h < minY) minY = h;
      if (h > maxY) maxY = h;

      const type = fieldAt(seed, x, z);
      const nearest = s.asphalt < s.dirt ? s.asphalt : s.dirt;
      const clear = nearest <= 1.6 ? 0 : nearest >= 2.6 ? 1 : nearest - 1.6;
      const density = type === 3 ? 0 : clear;

      data[o++] = h;
      data[o++] = density;
      data[o++] = type;
      data[o++] = 0;

      if (density >= 0.18) {
        if (type <= 1) {
          presence[cjRow + (i >> 3)]! |= 5; // bit 0 (wheat) + bit 2 (tall wheat for far cards)
        } else if (type === 2) {
          presence[cjRow + (i >> 3)]! |= 1; // bit 0 only (short stubble; far cards skip it)
        } else if (type === 4) {
          presence[cjRow + (i >> 3)]! |= 2; // bit 1 (sunflowers; >=0.18 matches bilinear boundary interpolation)
        }
      }
    }
  }

  (self as unknown as Worker).postMessage(
    { minX, minZ, minY, maxY, data, presence },
    [data.buffer, presence.buffer],
  );
};
