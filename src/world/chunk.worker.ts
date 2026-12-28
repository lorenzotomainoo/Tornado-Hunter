import { fieldAt } from './fields';
import { createRoads, type Sample } from '../roads/roads';
import { count, edgeIndex, LODS, SIZE, type Request, type Result } from './types';

const FIELDS = [
  [0.55, 0.38, 0.1],
  [0.19, 0.25, 0.07],
  [0.42, 0.33, 0.16],
  [0.14, 0.085, 0.05],
  [0.21, 0.19, 0.08], // fertile olive-earth soil beneath sunflower fields
] as const;

let roads: ReturnType<typeof createRoads> | undefined;
let roadsSeed = Number.NaN;
const tmpSample: Sample = { height: 0, asphalt: 40, dirt: 40 };

// Reusable worker scratch grids (sized to max LOD0 = (128+3)^2 = 17,161 cells) to avoid GC churn
const MAX_GRID = (LODS[0] + 3) * (LODS[0] + 3);
const gridH = new Float32Array(MAX_GRID);
const gridAsph = new Float32Array(MAX_GRID);
const gridDirt = new Float32Array(MAX_GRID);
const gridAsphSigned = new Float32Array(MAX_GRID);

self.onmessage = (event: MessageEvent<Request>) => {
  const { seed, cx, cz, lod } = event.data;
  if (!roads || roadsSeed !== seed) {
    roads = createRoads(seed);
    roadsSeed = seed;
  }
  const r = roads;
  const n = LODS[lod]!;
  const step = SIZE / n;
  const row = n + 3;
  const baseX = cx * SIZE;
  const baseZ = cz * SIZE;

  // One extra ring of samples so normals match seamlessly across chunk borders
  let gi = 0;
  for (let j = -1; j <= n + 1; j++) {
    const wz = baseZ + j * step;
    for (let i = -1; i <= n + 1; i++) {
      const s = r.sample(baseX + i * step, wz, tmpSample);
      gridH[gi] = s.height;
      gridAsph[gi] = s.asphalt;
      gridDirt[gi] = s.dirt;
      gridAsphSigned[gi] = s.asphaltSigned ?? 99;
      gi++;
    }
  }

  const total = count(n);
  const position = new Float32Array(total * 3);
  const normal = new Float32Array(total * 3);
  const color = new Float32Array(total * 3);
  const road = new Float32Array(total * 3);
  const widen = Math.max(0, step * 0.5 - 1.5); // keep distant roads continuous
  const twoStep = 2 * step;
  const twoStepSq = twoStep * twoStep;

  for (let j = 0; j <= n; j++) {
    const lz = j * step;
    const wz = baseZ + lz;
    const vRow = j * (n + 1);
    const gRow = (j + 1) * row + 1;
    for (let i = 0; i <= n; i++) {
      const v = vRow + i;
      const v3 = v * 3;
      const g = gRow + i;
      const lx = i * step;
      const wx = baseX + lx;

      position[v3] = lx;
      position[v3 + 1] = gridH[g]!;
      position[v3 + 2] = lz;

      const nx = gridH[g - 1]! - gridH[g + 1]!;
      const nz = gridH[g - row]! - gridH[g + row]!;
      const invLen = 1 / Math.sqrt(nx * nx + twoStepSq + nz * nz);
      normal[v3] = nx * invLen;
      normal[v3 + 1] = twoStep * invLen;
      normal[v3 + 2] = nz * invLen;

      const fCol = FIELDS[fieldAt(seed, wx, wz)]!;
      color[v3] = fCol[0];
      color[v3 + 1] = fCol[1];
      color[v3 + 2] = fCol[2];

      road[v3] = gridAsph[g]! - widen;
      road[v3 + 1] = gridDirt[g]! - widen;
      road[v3 + 2] = gridAsphSigned[g]!;
    }
  }

  const skirtBase = (n + 1) * (n + 1);
  for (let side = 0; side < 4; side++) {
    const sideBase = skirtBase + side * (n + 1);
    for (let t = 0; t <= n; t++) {
      const from = edgeIndex(n, side, t);
      const to = sideBase + t;
      const f3 = from * 3;
      const t3 = to * 3;
      position[t3] = position[f3]!;
      position[t3 + 1] = position[f3 + 1]! - 4;
      position[t3 + 2] = position[f3 + 2]!;
      normal[t3] = normal[f3]!;
      normal[t3 + 1] = normal[f3 + 1]!;
      normal[t3 + 2] = normal[f3 + 2]!;
      color[t3] = color[f3]!;
      color[t3 + 1] = color[f3 + 1]!;
      color[t3 + 2] = color[f3 + 2]!;
      road[t3] = road[f3]!;
      road[t3 + 1] = road[f3 + 1]!;
      road[t3 + 2] = road[f3 + 2]!;
    }
  }

  const result: Result = { seed, cx, cz, lod, position, normal, color, road };
  (self as unknown as Worker).postMessage(result, [position.buffer, normal.buffer, color.buffer, road.buffer]);
};
