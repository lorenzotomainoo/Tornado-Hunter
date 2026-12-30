import * as THREE from 'three';
import type { QualityProfile } from '../graphics/GraphicsQualityManager';
import { createMaterial } from './material';
import { edgeIndex, LODS, SIZE, type Request, type Result } from './types';

const ATTR_SPECS = [['position', 3], ['normal', 3], ['color', 3], ['road', 3]] as const;
const ATTR_NAMES = ['position', 'normal', 'color', 'road'] as const;

// Analytic conservative bounds for every 256x256 terrain chunk (noise in [-8.2,+8.2], ditch -0.42, skirt -4.0).
// Eliminates scanning 17,157 vertices via computeBoundingSphere() on the main thread every chunk install.
const CHUNK_BOUNDING_SPHERE = new THREE.Sphere(
  new THREE.Vector3(SIZE * 0.5, -2.25, SIZE * 0.5),
  Math.hypot(SIZE * 0.5, 13.5, SIZE * 0.5),
);
const CHUNK_BOUNDING_BOX = new THREE.Box3(
  new THREE.Vector3(0, -15.5, 0),
  new THREE.Vector3(SIZE, 11.0, SIZE),
);
// Per-LOD pool caps absorb normal cell-step bursts without churn while releasing VRAM on quality downgrades.
const MAX_POOL_PER_LOD = [4, 8, 16] as const;

// Numeric bit-packed key avoids string template allocations in chunk streaming & progress loops
const chunkKey = (cx: number, cz: number) => (cx + 32768) * 65536 + (cz + 32768);

interface Chunk { cx: number; cz: number; lod: number; mesh: THREE.Mesh }
interface WorkerSlot { worker: Worker; busyKey: number; busyLod: number }

export function createWorld(scene: THREE.Scene, seed: number, env: Record<string, THREE.IUniform>) {
  const workerCount = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) >> 1));
  const workers: WorkerSlot[] = [];
  const material = createMaterial(env);
  const chunks = new Map<number, Chunk>();
  const pools: THREE.Mesh[][] = LODS.map(() => []);
  // Max LOD0 vertex count is 17,157 (< 65,535), so Uint16Array halves index VRAM & GPU fetch bandwidth
  const indices = LODS.map(buildIndex);
  const ready: Result[] = [];
  let readyHead = 0;
  // O(1) lookup for chunks currently queued in `ready` (maps key -> latest queued lod)
  const pendingLod = new Map<number, number>();
  // O(1) lookup for chunks currently being built by workers (maps key -> in-flight lod)
  const inFlightLod = new Map<number, number>();

  const origin = { x: 0, z: 0 };
  let lastOriginX = Number.NaN;
  let lastOriginZ = Number.NaN;
  let radius = 5;
  let queue: Request[] = [];
  let queueHead = 0;
  let centreX = Number.NaN;
  let centreZ = Number.NaN;
  const maxReadyAhead = workerCount * 4;

  // Keep shared originMod uniform synced with floating origin even before any tornado spawns
  function syncOriginMod(): void {
    if (origin.x === lastOriginX && origin.z === lastOriginZ) return;
    lastOriginX = origin.x;
    lastOriginZ = origin.z;
    const om = env.originMod?.value as THREE.Vector2 | undefined;
    if (om) om.set(origin.x % 2048, origin.z % 2048);
  }

  function disposeChunkMesh(mesh: THREE.Mesh): void {
    // Detach shared index buffer BEFORE disposing per-chunk vertex VBOs so live chunks stay intact
    mesh.geometry.setIndex(null);
    mesh.geometry.dispose();
  }

  function pump(): void {
    if (ready.length - readyHead >= maxReadyAhead) return;
    for (let w = 0; w < workers.length; w++) {
      const slot = workers[w]!;
      if (slot.busyKey !== -1) continue;
      while (queueHead < queue.length) {
        const next = queue[queueHead++]!;
        const key = chunkKey(next.cx, next.cz);
        // Skip if already installed at requested LOD, already queued, or already in-flight at this LOD
        if (
          chunks.get(key)?.lod === next.lod ||
          inFlightLod.get(key) === next.lod ||
          pendingLod.get(key) === next.lod
        ) {
          continue;
        }
        slot.busyKey = key;
        slot.busyLod = next.lod;
        inFlightLod.set(key, next.lod);
        slot.worker.postMessage(next);
        break;
      }
    }
    if (queueHead > 32 && queueHead >= queue.length) {
      queue.length = 0;
      queueHead = 0;
    }
  }

  for (let w = 0; w < workerCount; w++) {
    const worker = new Worker(new URL('./chunk.worker.ts', import.meta.url), { type: 'module' });
    const slot: WorkerSlot = { worker, busyKey: -1, busyLod: -1 };
    worker.onmessage = (e: MessageEvent<Result>) => {
      const r = e.data;
      const key = chunkKey(r.cx, r.cz);
      if (inFlightLod.get(key) === slot.busyLod) inFlightLod.delete(key);
      slot.busyKey = -1;
      slot.busyLod = -1;
      ready.push(r);
      pendingLod.set(key, r.lod);
      pump();
    };
    workers.push(slot);
  }

  const lodFor = (d: number) => (d <= 1 ? 0 : d <= 2 ? 1 : 2);

  function release(chunk: Chunk): void {
    scene.remove(chunk.mesh);
    const pool = pools[chunk.lod]!;
    if (pool.length < MAX_POOL_PER_LOD[chunk.lod]!) {
      pool.push(chunk.mesh);
    } else {
      disposeChunkMesh(chunk.mesh);
    }
  }

  function install(r: Result): void {
    const key = chunkKey(r.cx, r.cz);
    const old = chunks.get(key);
    let mesh = pools[r.lod]!.pop();
    if (!mesh) {
      const g = new THREE.BufferGeometry();
      for (let k = 0; k < ATTR_SPECS.length; k++) {
        const [name, size] = ATTR_SPECS[k]!;
        g.setAttribute(name, new THREE.BufferAttribute(r[name], size));
      }
      g.setIndex(indices[r.lod]!);
      g.boundingSphere = CHUNK_BOUNDING_SPHERE;
      g.boundingBox = CHUNK_BOUNDING_BOX;
      mesh = new THREE.Mesh(g, material);
      // LOD1+ chunks start >= 256m from the player (well outside the max 135m shadow frustum),
      // so disabling receiveShadow on distant LODs compiles a lighter shader without 9-tap PCF shadows!
      mesh.receiveShadow = r.lod === 0;
      mesh.castShadow = false;
      // Static terrain chunks only move on install/rebase -> skip 121 Matrix4 rebuilds per frame
      mesh.matrixAutoUpdate = false;
    } else {
      // Zero-copy swap of transferred Float32Arrays (same byteLength per LOD -> direct gl.bufferSubData upload)
      for (let k = 0; k < ATTR_NAMES.length; k++) {
        const name = ATTR_NAMES[k]!;
        const attr = mesh.geometry.getAttribute(name) as THREE.BufferAttribute;
        attr.array = r[name];
        attr.needsUpdate = true;
      }
    }
    mesh.position.set(r.cx * SIZE - origin.x, 0, r.cz * SIZE - origin.z);
    mesh.updateMatrix();
    if (old) release(old); // old LOD stays visible until now: no holes
    scene.add(mesh);
    chunks.set(key, { cx: r.cx, cz: r.cz, lod: r.lod, mesh });
  }

  function applyQuality(profile: QualityProfile): void {
    const nextRadius = profile.level === 0 ? 3 : profile.level === 1 ? 4 : 5;
    if (nextRadius === radius) return;
    const shrank = nextRadius < radius;
    radius = nextRadius;
    if (shrank) {
      for (let lod = 0; lod < pools.length; lod++) {
        const pool = pools[lod]!;
        const cap = MAX_POOL_PER_LOD[lod]!;
        while (pool.length > cap) {
          disposeChunkMesh(pool.pop()!);
        }
      }
    }
    // Force chunk grid re-evaluation on next update() so out-of-range chunks release immediately
    centreX = Number.NaN;
    centreZ = Number.NaN;
  }

  function update(worldX: number, worldZ: number, batchLimit = 1): void {
    syncOriginMod();
    const px = Math.floor(worldX / SIZE);
    const pz = Math.floor(worldZ / SIZE);

    let installed = 0;
    while (installed < batchLimit && readyHead < ready.length) {
      const idx = readyHead++;
      const next = ready[idx]!;
      // Release reference to transferred Float32Arrays immediately so GC doesn't hold up to 64 dead chunks
      ready[idx] = undefined as unknown as Result;
      const key = chunkKey(next.cx, next.cz);
      if (pendingLod.get(key) === next.lod) pendingLod.delete(key);
      const d = Math.max(Math.abs(next.cx - px), Math.abs(next.cz - pz));
      // Discard out-of-range or superseded LOD results without consuming batchLimit
      if (d <= radius && lodFor(d) === next.lod && chunks.get(key)?.lod !== next.lod) {
        install(next);
        installed++;
      }
    }
    if (readyHead > 0 && readyHead >= ready.length) {
      ready.length = 0;
      readyHead = 0;
    } else if (readyHead > 32) {
      ready.splice(0, readyHead);
      readyHead = 0;
    }
    if (queueHead < queue.length) pump();

    if (centreX === px && centreZ === pz) return;
    centreX = px;
    centreZ = pz;

    // Prune stale out-of-range or superseded buffered results immediately so fresh close chunks install first
    if (readyHead < ready.length) {
      let write = 0;
      for (let i = readyHead; i < ready.length; i++) {
        const r = ready[i]!;
        const key = chunkKey(r.cx, r.cz);
        const d = Math.max(Math.abs(r.cx - px), Math.abs(r.cz - pz));
        if (d <= radius && lodFor(d) === r.lod && chunks.get(key)?.lod !== r.lod) {
          ready[write++] = r;
        } else if (pendingLod.get(key) === r.lod) {
          pendingLod.delete(key);
        }
      }
      ready.length = write;
      readyHead = 0;
    }

    for (const [key, c] of chunks) {
      if (Math.max(Math.abs(c.cx - px), Math.abs(c.cz - pz)) > radius) {
        release(c);
        chunks.delete(key);
      }
    }

    queue.length = 0;
    queueHead = 0;
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const cx = px + dx;
        const cz = pz + dz;
        const key = chunkKey(cx, cz);
        const lod = lodFor(Math.max(Math.abs(dx), Math.abs(dz)));
        if (chunks.get(key)?.lod !== lod && inFlightLod.get(key) !== lod && pendingLod.get(key) !== lod) {
          queue.push({ seed, cx, cz, lod });
        }
      }
    }
    queue.sort((a, b) => ((a.cx - px) ** 2 + (a.cz - pz) ** 2) - ((b.cx - px) ** 2 + (b.cz - pz) ** 2));
    pump();
  }

  // Floating origin: shift by whole chunks and move every mesh with it.
  function rebase(local: THREE.Vector3): void {
    if (local.x * local.x + local.z * local.z < 4000000) return;
    const sx = Math.round(local.x / SIZE) * SIZE;
    const sz = Math.round(local.z / SIZE) * SIZE;
    origin.x += sx;
    origin.z += sz;
    local.x -= sx;
    local.z -= sz;
    syncOriginMod();
    for (const c of chunks.values()) {
      c.mesh.position.set(c.cx * SIZE - origin.x, 0, c.cz * SIZE - origin.z);
      c.mesh.updateMatrix();
    }
  }

  /** Reports streaming progress for the core 5x5 terrain horizon (1.28km x 1.28km around player). */
  function getLoadProgress(): { loaded: number; total: number; ratio: number; coreReady: boolean } {
    if (Number.isNaN(centreX) || Number.isNaN(centreZ)) {
      return { loaded: 0, total: 1, ratio: 0, coreReady: false };
    }
    const r = Math.min(radius, 2); // 5x5 = 25 core chunks covering 640m in every direction (all LOD0 + inner LOD1)
    let total = 0;
    let loaded = 0;
    let innerDone = true;
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        total++;
        const cx = centreX + dx;
        const cz = centreZ + dz;
        const d = Math.max(Math.abs(dx), Math.abs(dz));
        const wantLod = lodFor(d);
        const c = chunks.get(chunkKey(cx, cz));
        if (c && c.lod === wantLod) {
          loaded++;
        } else if (d <= 1) {
          innerDone = false;
        }
      }
    }
    const ratio = total > 0 ? loaded / total : 1;
    // Inner 3x3 (768m x 768m LOD0) + half of outer ring gives a complete horizon fast; outer LOD1 finishes streaming seamlessly!
    return { loaded, total, ratio, coreReady: innerDone && ratio >= 0.52 };
  }

  return { origin, update, rebase, applyQuality, getLoadProgress };
}

function buildIndex(n: number): THREE.BufferAttribute {
  const quadCount = n * n + 4 * n;
  const out = new Uint16Array(quadCount * 6);
  let k = 0;
  const quad = (a: number, b: number, c: number, d: number) => {
    out[k++] = a; out[k++] = c; out[k++] = b;
    out[k++] = b; out[k++] = c; out[k++] = d;
  };
  const quadAlt = (a: number, b: number, c: number, d: number) => {
    out[k++] = a; out[k++] = c; out[k++] = d;
    out[k++] = a; out[k++] = d; out[k++] = b;
  };
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      if (((i + j) & 1) === 0) {
        quad(a, a + 1, a + n + 1, a + n + 2);
      } else {
        quadAlt(a, a + 1, a + n + 1, a + n + 2);
      }
    }
  }
  for (let side = 0; side < 4; side++) {
    const flip = side === 0 || side === 3; // North (-Z) and East (+X) edges need reversed winding to face outward under FrontSide culling
    for (let t = 0; t < n; t++) {
      const s = (n + 1) * (n + 1) + side * (n + 1) + t;
      if (flip) {
        quad(edgeIndex(n, side, t + 1), edgeIndex(n, side, t), s + 1, s);
      } else {
        quad(edgeIndex(n, side, t), edgeIndex(n, side, t + 1), s, s + 1);
      }
    }
  }
  return new THREE.BufferAttribute(out, 1);
}
