import * as THREE from 'three';

const N = 512; // toroidal window of flattened wheat & plowed furrows (power of 2)
const HALF_N = N >> 1;
const MASK = N - 1;

export type Trail = ReturnType<typeof createTrail>;

export function createTrail(TEXEL = 0.5) {
  // Channel R (byte 0): tire track / wheat & sunflower flattening
  // Channel G (byte 1): persistent tractor plowed earth furrow grooves (170..255)
  const data = new Uint8Array(N * N * 2);
  const rowCount = new Uint16Array(N);
  const colCount = new Uint16Array(N);
  const texture = new THREE.DataTexture(data, N, N, THREE.RGFormat, THREE.UnsignedByteType);
  texture.internalFormat = 'RG8';
  texture.unpackAlignment = 1;
  texture.generateMipmaps = false;
  texture.colorSpace = THREE.NoColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;

  const invTexel = 1 / TEXEL;
  const MIN_UPLOAD_INTERVAL_MS = 40; // Caps 512KB texSubImage2D uploads at 25 Hz across 60/75/144Hz monitors
  let cx = 0;
  let cz = 0;
  let hasRecentered = false;
  let dirty = false;
  let nonZeroCount = 0;
  let lastUploadMs = -MIN_UPLOAD_INTERVAL_MS;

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

  // Clear only columns and rows entering the toroidal window that actually contain non-zero pixels (R or G)
  function recentre(x: number, z: number): void {
    const nx = Math.floor(x * invTexel);
    const nz = Math.floor(z * invTexel);
    if (!hasRecentered) {
      hasRecentered = true;
      cx = nx;
      cz = nz;
      return;
    }
    if (nonZeroCount === 0) {
      cx = nx;
      cz = nz;
      return;
    }
    if (Math.abs(nx - cx) >= N || Math.abs(nz - cz) >= N) {
      data.fill(0);
      rowCount.fill(0);
      colCount.fill(0);
      nonZeroCount = 0;
      dirty = true;
      cx = nx;
      cz = nz;
      return;
    }
    while (cx !== nx) {
      const step = nx > cx ? 1 : -1;
      cx += step;
      const col = (cx + (step > 0 ? HALF_N - 1 : -HALF_N)) & MASK;
      if (colCount[col]! > 0) {
        let remaining = colCount[col]!;
        for (let j = 0; j < N && remaining > 0; j++) {
          const idx = ((j << 9) | col) << 1;
          if (data[idx] !== 0 || data[idx + 1] !== 0) {
            data[idx] = 0;
            data[idx + 1] = 0;
            rowCount[j]!--;
            nonZeroCount--;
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
      const row = (cz + (step > 0 ? HALF_N - 1 : -HALF_N)) & MASK;
      if (rowCount[row]! > 0) {
        const rowBase = row << 9;
        let remaining = rowCount[row]!;
        for (let i = 0; i < N && remaining > 0; i++) {
          const idx = (rowBase | i) << 1;
          if (data[idx] !== 0 || data[idx + 1] !== 0) {
            data[idx] = 0;
            data[idx + 1] = 0;
            colCount[i]!--;
            nonZeroCount--;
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
    const minWinX = cx - HALF_N;
    const maxWinX = cx + HALF_N - 1;
    const minWinZ = cz - HALF_N;
    const maxWinZ = cz + HALF_N - 1;
    if (hasRecentered) {
      if (px + r < minWinX || px - r > maxWinX || pz + r < minWinZ || pz - r > maxWinZ) return;
    }
    for (let dz = -r; dz <= r; dz++) {
      const tz = pz + dz;
      if (hasRecentered && (tz < minWinZ || tz > maxWinZ)) continue;
      const maxDx = hw[dz + r]!;
      const row = tz & MASK;
      const rowBase = row << 9;
      for (let dx = -maxDx; dx <= maxDx; dx++) {
        const tx = px + dx;
        if (hasRecentered && (tx < minWinX || tx > maxWinX)) continue;
        const col = tx & MASK;
        const idx = (rowBase | col) << 1;
        if (data[idx] !== 255) {
          const wasEmpty = data[idx] === 0 && data[idx + 1] === 0;
          data[idx] = 255;
          if (wasEmpty) {
            rowCount[row]!++;
            colCount[col]!++;
            nonZeroCount++;
          }
          dirty = true;
        }
      }
    }
  }

  /**
   * Stamps a realistic multi-ridge tractor plowed furrow strip perpendicular to (headingX, headingZ).
   * Writes R = 255 (clears/flattens wheat & sunflowers) and G = 170..255 (parallel plow furrow grooves).
   * Automatically clips to the active toroidal window when recentre() is in use so distant tractors never wrap.
   */
  function stampFurrow(
    x: number,
    z: number,
    headingX: number,
    headingZ: number,
    halfWidth = 0.95,
  ): void {
    const hLen = Math.hypot(headingX, headingZ);
    const fx = hLen > 1e-5 ? headingX / hLen : 0;
    const fz = hLen > 1e-5 ? headingZ / hLen : 1;
    // Perpendicular unit vector across the 4-furrow plow width
    const rx = -fz;
    const rz = fx;
    const halfLen = 0.56;

    const extX = Math.abs(rx) * halfWidth + Math.abs(fx) * halfLen + TEXEL * 0.5;
    const extZ = Math.abs(rz) * halfWidth + Math.abs(fz) * halfLen + TEXEL * 0.5;
    const minTx = Math.floor((x - extX) * invTexel);
    const maxTx = Math.ceil((x + extX) * invTexel);
    const minTz = Math.floor((z - extZ) * invTexel);
    const maxTz = Math.ceil((z + extZ) * invTexel);

    const minWinX = cx - HALF_N;
    const maxWinX = cx + HALF_N - 1;
    const minWinZ = cz - HALF_N;
    const maxWinZ = cz + HALF_N - 1;

    if (hasRecentered) {
      if (maxTx < minWinX || minTx > maxWinX || maxTz < minWinZ || minTz > maxWinZ) return;
    }

    // Spatial ridge frequency tuned cleanly above 2-texel Nyquist so 4 parallel plow shares
    // carve crisp alternating dark/raised earth stripes without Moire aliasing at any heading.
    const ridgeFreq = Math.PI / (TEXEL * 1.04);

    for (let tz = minTz; tz <= maxTz; tz++) {
      if (hasRecentered && (tz < minWinZ || tz > maxWinZ)) continue;
      const wz = (tz + 0.5) * TEXEL;
      const dz = wz - z;
      const row = tz & MASK;
      const rowBase = row << 9;
      for (let tx = minTx; tx <= maxTx; tx++) {
        if (hasRecentered && (tx < minWinX || tx > maxWinX)) continue;
        const wx = (tx + 0.5) * TEXEL;
        const dx = wx - x;
        const along = dx * fx + dz * fz;
        if (along > halfLen || along < -halfLen) continue;
        const across = dx * rx + dz * rz;
        if (across > halfWidth || across < -halfWidth) continue;

        const ridge = 0.5 + 0.5 * Math.cos(across * ridgeFreq);
        const gVal = (170 + Math.round(85 * ridge)) | 0;

        const col = tx & MASK;
        const idx = (rowBase | col) << 1;
        const prevR = data[idx]!;
        const prevG = data[idx + 1]!;
        // Write exact current plow ridge value instead of max(gVal, prevG) so slight curves & overlaps
        // never ratchet troughs up to 255 and flatten parallel furrow grooves.
        if (prevR !== 255 || gVal !== prevG) {
          const wasEmpty = prevR === 0 && prevG === 0;
          data[idx] = 255;
          data[idx + 1] = gVal;
          if (wasEmpty) {
            rowCount[row]!++;
            colCount[col]!++;
            nonZeroCount++;
          }
          dirty = true;
        }
      }
    }
  }

  function flush(): void {
    if (!dirty) return;
    const now = performance.now();
    if (now - lastUploadMs < MIN_UPLOAD_INTERVAL_MS) return;
    texture.needsUpdate = true;
    dirty = false;
    lastUploadMs = now;
  }

  return {
    texture,
    recentre,
    stamp,
    stampFurrow,
    flush,
    get centerX() {
      return cx * TEXEL;
    },
    get centerZ() {
      return cz * TEXEL;
    },
  };
}
