import * as THREE from 'three';

const N = 512; // toroidal window of flattened wheat (power of 2)
const MASK = N - 1;

export function createTrail(TEXEL = 0.5) {
  const data = new Uint8Array(N * N);
  const rowCount = new Uint16Array(N);
  const colCount = new Uint16Array(N);
  const texture = new THREE.DataTexture(data, N, N, THREE.RedFormat);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;

  const invTexel = 1 / TEXEL;
  let cx = 0;
  let cz = 0;
  let dirty = false;
  let cooldown = 0; // 30 Hz upload cadence during continuous driving, 0-latency on first dirty frame after idle

  // Cached circle stamp half-widths for the most recent integer radius (avoids 40 Math.sqrt/frame)
  let cachedR = -1;
  let cachedHalfWidths: Int16Array = new Int16Array(0);

  function getHalfWidths(r: number): Int16Array {
    if (r === cachedR) return cachedHalfWidths;
    const len = r * 2 + 1;
    const hw = new Int16Array(len);
    const r2 = r * r;
    for (let dz = -r; dz <= r; dz++) {
      hw[dz + r] = Math.floor(Math.sqrt(r2 - dz * dz));
    }
    cachedR = r;
    cachedHalfWidths = hw;
    return hw;
  }

  // Clear only columns and rows entering the toroidal window that actually contain non-zero pixels
  function recentre(x: number, z: number): void {
    const nx = Math.floor(x * invTexel);
    const nz = Math.floor(z * invTexel);
    if (Math.abs(nx - cx) >= N || Math.abs(nz - cz) >= N) {
      data.fill(0);
      rowCount.fill(0);
      colCount.fill(0);
      dirty = true;
      cx = nx;
      cz = nz;
      return;
    }
    while (cx !== nx) {
      const step = nx > cx ? 1 : -1;
      cx += step;
      const col = (cx + (step > 0 ? N / 2 - 1 : -N / 2)) & MASK;
      if (colCount[col]! > 0) {
        let remaining = colCount[col]!;
        for (let j = 0; j < N && remaining > 0; j++) {
          const idx = (j << 9) | col;
          if (data[idx] !== 0) {
            data[idx] = 0;
            rowCount[j]!--;
            remaining--;
          }
        }
        colCount[col] = 0;
        dirty = true;
      }
    }
    while (cz !== nz) {
      const step = nz > cz ? 1 : -1;
      cz += step;
      const row = (cz + (step > 0 ? N / 2 - 1 : -N / 2)) & MASK;
      if (rowCount[row]! > 0) {
        const rowBase = row << 9;
        let remaining = rowCount[row]!;
        for (let i = 0; i < N && remaining > 0; i++) {
          const idx = rowBase | i;
          if (data[idx] !== 0) {
            data[idx] = 0;
            colCount[i]!--;
            remaining--;
          }
        }
        rowCount[row] = 0;
        dirty = true;
      }
    }
  }

  function stamp(x: number, z: number, radius: number): void {
    const r = Math.ceil(radius * invTexel);
    const hw = getHalfWidths(r);
    const px = Math.floor(x * invTexel);
    const pz = Math.floor(z * invTexel);
    for (let dz = -r; dz <= r; dz++) {
      const maxDx = hw[dz + r]!;
      const row = (pz + dz) & MASK;
      const rowBase = row << 9;
      for (let dx = -maxDx; dx <= maxDx; dx++) {
        const col = (px + dx) & MASK;
        const k = rowBase | col;
        if (data[k] !== 255) {
          data[k] = 255;
          rowCount[row]!++;
          colCount[col]!++;
          dirty = true;
        }
      }
    }
  }

  function flush(): void {
    if (!dirty) {
      cooldown = 0;
      return;
    }
    if (cooldown > 0) {
      cooldown--;
      return;
    }
    texture.needsUpdate = true;
    dirty = false;
    cooldown = 1; // Upload at most every 2 frames during continuous driving (halves 262KB texSubImage2D stalls)
  }

  return { texture, recentre, stamp, flush };
}
