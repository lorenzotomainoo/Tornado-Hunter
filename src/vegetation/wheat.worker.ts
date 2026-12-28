import { createRoads, type Sample } from '../roads/roads';
import { fieldAt } from '../world/fields';
import { CELL, CELLS } from './grid';

let roads: ReturnType<typeof createRoads> | undefined;
let roadsSeed = Number.NaN;
const tmpSample: Sample = { height: 0, asphalt: 40, dirt: 40 };

// 16x16 coarse presence grid (each cell = 16x16 texels = 24m x 24m): bit 0 = wheat, bit 1 = sunflower
const COARSE_DIM = CELLS >> 4;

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

  for (let j = 0; j < CELLS; j++) {
    const z = minZ + (j + 0.5) * CELL;
    const cjRow = (j >> 4) * COARSE_DIM;
    for (let i = 0; i < CELLS; i++) {
      const x = minX + (i + 0.5) * CELL;
      const s = r.sample(x, z, tmpSample);
      const type = fieldAt(seed, x, z);
      const nearest = s.asphalt < s.dirt ? s.asphalt : s.dirt;
      const clear = nearest <= 1.6 ? 0 : nearest >= 2.6 ? 1 : nearest - 1.6;
      const density = type === 3 ? 0 : clear;

      data[o++] = s.height;
      data[o++] = density;
      data[o++] = type;
      data[o++] = 0;

      if (density >= 0.18) {
        if (type <= 2) {
          presence[cjRow + (i >> 4)]! |= 1;
        } else if (type === 4 && density >= 0.25) {
          presence[cjRow + (i >> 4)]! |= 2;
        }
      }
    }
  }

  (self as unknown as Worker).postMessage({ minX, minZ, data, presence }, [data.buffer, presence.buffer]);
};
