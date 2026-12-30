import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';

export interface PBRTextureSet {
  diff: THREE.Texture;
  nor: THREE.Texture;
  arm: THREE.Texture;
}

type TextureKind = 'diff' | 'detail';

const ALL_TEXTURES = new Map<THREE.Texture, TextureKind>();
const PBR_CACHE = new Map<string, PBRTextureSet>();
const GLTF_CACHE = new Map<string, Promise<GLTF | null>>();
const gltfLoader = new GLTFLoader();

let currentAnisotropy = 4;
let currentMaxDiffSize = 1024;
let currentMaxDetailSize = 512;

function anisoFor(kind: TextureKind): number {
  // Cap diffuse at 8x and normal/ARM/bump detail maps at 4x: virtually identical sharpness at grazing angles
  // while cutting anisotropic texture-fetch bandwidth ~50-65% at Cinematic (16x) quality!
  const cap = kind === 'diff' ? 8 : 4;
  return Math.max(1, Math.min(cap, currentAnisotropy));
}

/** Registers procedural textures so they stay aligned with the active anisotropy budget. */
export function registerManagedTexture(tex: THREE.Texture, kind: TextureKind = 'diff'): void {
  tex.anisotropy = anisoFor(kind);
  ALL_TEXTURES.set(tex, kind);
}

let trackedTotal = 0;
let trackedDone = 0;

export function getAssetLoadProgress(): { loaded: number; total: number; ratio: number } {
  return {
    loaded: trackedDone,
    total: trackedTotal,
    ratio: trackedTotal === 0 ? 1 : Math.min(1, trackedDone / trackedTotal),
  };
}

function targetSizeFor(kind: TextureKind): number {
  return kind === 'diff' ? currentMaxDiffSize : currentMaxDetailSize;
}

/** Downscales oversized loaded images via an offscreen canvas on Low/Medium tiers to protect GPU VRAM. */
function downscaleIfNeeded(
  src: HTMLImageElement | ImageBitmap | HTMLCanvasElement,
  maxSize: number,
): HTMLImageElement | ImageBitmap | HTMLCanvasElement {
  const isDrawable =
    src instanceof HTMLImageElement ||
    src instanceof HTMLCanvasElement ||
    (typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap);
  if (!isDrawable) return src;
  const w = (src instanceof HTMLImageElement ? src.naturalWidth : src.width) || src.width || 0;
  const h = (src instanceof HTMLImageElement ? src.naturalHeight : src.height) || src.height || 0;
  if (w <= 0 || h <= 0 || (w <= maxSize && h <= maxSize)) return src;
  const scale = maxSize / Math.max(w, h);
  const nw = Math.max(4, Math.round(w * scale));
  const nh = Math.max(4, Math.round(h * scale));
  const c = document.createElement('canvas');
  c.width = nw;
  c.height = nh;
  const ctx = c.getContext('2d');
  if (!ctx) {
    c.width = 0;
    c.height = 0;
    return src;
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, nw, nh);
  return c;
}

/** Creates a tiny 4x4 renderable placeholder texture immediately so WebGL never warns before async image loads. */
function seedTexture(hex: string, srgb: boolean, kind: TextureKind): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 4;
  c.height = 4;
  const g = c.getContext('2d')!;
  g.fillStyle = hex;
  g.fillRect(0, 0, 4, 4);
  const t = new THREE.Texture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = anisoFor(kind);
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  ALL_TEXTURES.set(t, kind);
  return t;
}

function loadInto(tex: THREE.Texture, url: string, kind: TextureKind, track = false): void {
  const img = new Image();
  let settled = false;
  const settle = () => {
    img.onload = null;
    img.onerror = null;
    if (!track || settled) return;
    settled = true;
    trackedDone++;
  };
  if (track) trackedTotal++;
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    try {
      const finalMax = targetSizeFor(kind);
      const readyImg = downscaleIfNeeded(img, finalMax);
      const prevImg = tex.image;
      // Dispose old immutable WebGL2 texStorage2D before changing dimensions (prevents GL_INVALID_VALUE overflow!)
      tex.dispose();
      tex.image = readyImg;
      tex.anisotropy = anisoFor(kind);
      tex.needsUpdate = true;
      if (prevImg && prevImg !== readyImg && prevImg instanceof HTMLCanvasElement) {
        prevImg.width = 0;
        prevImg.height = 0;
      }
    } catch {
      // Keep safe seeded fallback texture silently
    } finally {
      settle();
    }
  };
  img.onerror = () => {
    // Keep safe seeded fallback texture silently
    settle();
  };
  img.src = url;
}

let initialBudgetLocked = false;

/**
 * Sets max uploaded texture dimensions for diffuse ('diff') and normal/ARM ('detail') maps.
 * Applied on initial startup so Low/Medium tiers save VRAM without stalling mid-game quality switches
 * (avoids synchronous 21-texture dispose/re-decode/texImage2D hitches when toggling quality!).
 */
export function setAssetTextureBudget(maxDiffSize: number, maxDetailSize: number): void {
  if (!Number.isFinite(maxDiffSize) || !Number.isFinite(maxDetailSize)) return;
  const nextDiff = Math.max(256, maxDiffSize);
  // Cap normal/ARM prop detail maps at 512px (saves 75% VRAM & improves GPU L2 texture cache hit rate)
  const nextDetail = Math.max(256, Math.min(512, maxDetailSize));
  if (initialBudgetLocked) return;
  if (nextDiff === currentMaxDiffSize && nextDetail === currentMaxDetailSize) {
    initialBudgetLocked = true;
    return;
  }
  currentMaxDiffSize = nextDiff;
  currentMaxDetailSize = nextDetail;
  initialBudgetLocked = true;
}

export function setAssetAnisotropy(anisotropy: number): void {
  if (!Number.isFinite(anisotropy)) return;
  const nextAniso = Math.max(1, anisotropy);
  if (nextAniso === currentAnisotropy) return;
  currentAnisotropy = nextAniso;
  for (const [t, kind] of ALL_TEXTURES) {
    const target = anisoFor(kind);
    // Update sampler anisotropy without setting needsUpdate=true (avoids 144MB full texImage2D re-upload hitch!)
    if (t.anisotropy !== target) {
      t.anisotropy = target;
    }
  }
}

export function getPBRSet(name: 'asphalt' | 'mud' | 'soil' | 'grass' | 'wood' | 'metal' | 'bark'): PBRTextureSet {
  const cached = PBR_CACHE.get(name);
  if (cached) return cached;

  const defaults: Record<typeof name, string> = {
    asphalt: '#282a2d',
    mud: '#3b2919',
    soil: '#523b24',
    grass: '#5e5028',
    wood: '#594430',
    metal: '#5c4b42',
    bark: '#443528',
  };

  const diff = seedTexture(defaults[name], true, 'diff');
  const nor = seedTexture('#8080ff', false, 'detail');
  const arm = seedTexture('#d0c800', false, 'detail'); // R=AO(0.8), G=Rough(0.78), B=Metal(0)

  const base = `${import.meta.env.BASE_URL}assets/textures/${name}`;
  loadInto(diff, `${base}/diff.jpg`, 'diff', true);
  loadInto(nor, `${base}/nor.jpg`, 'detail', true);
  loadInto(arm, `${base}/arm.jpg`, 'detail', true);

  const set: PBRTextureSet = { diff, nor, arm };
  PBR_CACHE.set(name, set);
  return set;
}

export interface TerrainPBRArray {
  diff: THREE.DataArrayTexture;
  nor: THREE.DataArrayTexture;
  arm: THREE.DataArrayTexture;
}

let cachedTerrainArray: TerrainPBRArray | null = null;

/**
 * Packs the 4 terrain CC0 PBR sets (0=asphalt, 1=mud, 2=soil, 3=grass) into 3 WebGL2 DataArrayTextures.
 * Keeps total terrain fragment shader texture image units <= 8 (safe under WebGL2's 16-unit limit even with shadow maps!)
 * while preserving native hardware RepeatWrapping, mipmaps, and anisotropic filtering per layer.
 */
export function getTerrainPBRArray(): TerrainPBRArray {
  if (cachedTerrainArray) return cachedTerrainArray;

  const DIM = 512;
  const LAYERS = 4;
  const stride = DIM * DIM * 4;

  const diffData = new Uint8Array(stride * LAYERS);
  const norData = new Uint8Array(stride * LAYERS);
  const armData = new Uint8Array(stride * LAYERS);

  const seedLayer = (arr: Uint8Array, layer: number, r: number, g: number, b: number) => {
    const base = layer * stride;
    for (let i = 0; i < stride; i += 4) {
      arr[base + i] = r;
      arr[base + i + 1] = g;
      arr[base + i + 2] = b;
      arr[base + i + 3] = 255;
    }
  };

  // Seed realistic defaults synchronously so frame 0 renders cleanly before async JPGs arrive
  seedLayer(diffData, 0, 44, 46, 50); // asphalt
  seedLayer(diffData, 1, 58, 42, 26); // mud
  seedLayer(diffData, 2, 82, 60, 38); // soil
  seedLayer(diffData, 3, 92, 82, 44); // grass
  for (let l = 0; l < LAYERS; l++) {
    seedLayer(norData, l, 128, 128, 255);
    seedLayer(armData, l, 210, 215, 0);
  }

  const makeArrTex = (data: Uint8Array<ArrayBuffer>, srgb: boolean, kind: TextureKind) => {
    const t = new THREE.DataArrayTexture(data, DIM, DIM, LAYERS);
    t.format = THREE.RGBAFormat;
    t.type = THREE.UnsignedByteType;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.anisotropy = anisoFor(kind);
    t.needsUpdate = true;
    ALL_TEXTURES.set(t, kind);
    return t;
  };

  const diff = makeArrTex(diffData, true, 'diff');
  const nor = makeArrTex(norData, false, 'detail');
  const arm = makeArrTex(armData, false, 'detail');

  const scratch = document.createElement('canvas');
  scratch.width = scratch.height = DIM;
  const ctx = scratch.getContext('2d', { willReadFrequently: true });

  // Coalesce multi-layer DataArrayTexture uploads per frame (avoids 12 separate 4MB texImage3D + mipmap stalls!)
  const pendingUploads = new Set<THREE.DataArrayTexture>();
  let uploadScheduled = false;
  let remainingLayers = 12;
  const scheduleArrayUpload = (tex: THREE.DataArrayTexture) => {
    pendingUploads.add(tex);
    if (uploadScheduled) return;
    uploadScheduled = true;
    requestAnimationFrame(() => {
      uploadScheduled = false;
      for (const t of pendingUploads) t.needsUpdate = true;
      pendingUploads.clear();
    });
  };

  const names = ['asphalt', 'mud', 'soil', 'grass'] as const;
  const loadLayer = (url: string, target: Uint8Array, tex: THREE.DataArrayTexture, layer: number) => {
    trackedTotal++;
    const img = new Image();
    let settled = false;
    const settle = () => {
      img.onload = null;
      img.onerror = null;
      if (settled) return;
      settled = true;
      trackedDone++;
      remainingLayers--;
      if (remainingLayers <= 0) {
        // Release 1MB scratch canvas backing store once all 12 terrain layers have loaded
        scratch.width = 0;
        scratch.height = 0;
      }
    };
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        if (ctx && scratch.width === DIM) {
          ctx.drawImage(img, 0, 0, DIM, DIM);
          const px = ctx.getImageData(0, 0, DIM, DIM).data;
          target.set(px, layer * stride);
          scheduleArrayUpload(tex);
        }
      } catch {
        // Retain seeded default terrain layer on decode/canvas error
      } finally {
        settle();
      }
    };
    img.onerror = settle;
    img.src = url;
  };

  for (let l = 0; l < names.length; l++) {
    const base = `${import.meta.env.BASE_URL}assets/textures/${names[l]}`;
    loadLayer(`${base}/diff.jpg`, diffData, diff, l);
    loadLayer(`${base}/nor.jpg`, norData, nor, l);
    loadLayer(`${base}/arm.jpg`, armData, arm, l);
  }

  cachedTerrainArray = { diff, nor, arm };
  return cachedTerrainArray;
}

function registerGLTFTexture(
  tex: THREE.Texture | null | undefined,
  kind: TextureKind,
  downscaleCache?: Map<string, HTMLCanvasElement>,
  imageIds?: WeakMap<object, number>,
  nextIdRef?: { value: number },
  replacedBitmaps?: Set<ImageBitmap>,
  retainedImages?: Set<unknown>,
): void {
  if (!tex) return;
  if (ALL_TEXTURES.has(tex)) {
    if (retainedImages && tex.image) retainedImages.add(tex.image);
    return;
  }
  tex.anisotropy = anisoFor(kind);
  // Ensure mipmapped trilinear filtering on GLB textures for crisp distant props & GPU L2 cache efficiency
  if (tex.minFilter === THREE.LinearFilter || tex.minFilter === THREE.LinearMipmapNearestFilter) {
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
  }
  ALL_TEXTURES.set(tex, kind);
  const desired = targetSizeFor(kind);
  if (tex.image) {
    const prevImg = tex.image as HTMLImageElement | ImageBitmap | HTMLCanvasElement;
    let scaled: HTMLImageElement | ImageBitmap | HTMLCanvasElement = prevImg;
    if (downscaleCache && imageIds && nextIdRef && typeof prevImg === 'object') {
      let id = imageIds.get(prevImg);
      if (id === undefined) {
        id = nextIdRef.value++;
        imageIds.set(prevImg, id);
      }
      const key = `${id}_${desired}`;
      const cached = downscaleCache.get(key);
      if (cached) {
        scaled = cached;
      } else {
        scaled = downscaleIfNeeded(prevImg, desired);
        if (scaled !== prevImg && scaled instanceof HTMLCanvasElement) {
          downscaleCache.set(key, scaled);
        }
      }
    } else {
      scaled = downscaleIfNeeded(prevImg, desired);
    }
    if (scaled !== prevImg) {
      tex.dispose();
      tex.image = scaled;
      tex.needsUpdate = true;
      if (typeof ImageBitmap !== 'undefined' && prevImg instanceof ImageBitmap) {
        if (replacedBitmaps) replacedBitmaps.add(prevImg);
        else prevImg.close();
      }
    } else if (retainedImages) {
      retainedImages.add(prevImg);
    }
  }
}

export function loadGLTFModel(url: string, track = false): Promise<GLTF | null> {
  let promise = GLTF_CACHE.get(url);
  if (!promise) {
    if (track) trackedTotal++;
    promise = new Promise((resolve) => {
      let settled = false;
      const settle = (result: GLTF | null) => {
        if (settled) return;
        settled = true;
        if (track) trackedDone++;
        resolve(result);
      };
      try {
        gltfLoader.load(
          url,
          (gltf) => {
            try {
              const downscaleCache = new Map<string, HTMLCanvasElement>();
              const imageIds = new WeakMap<object, number>();
              const nextIdRef = { value: 1 };
              const replacedBitmaps = new Set<ImageBitmap>();
              const retainedImages = new Set<unknown>();
              const visitedMats = new Set<THREE.Material>();
              const lightsToRemove: THREE.Light[] = [];

              const scenesToScan = gltf.scenes && gltf.scenes.length > 0 ? gltf.scenes : [gltf.scene];
              for (let si = 0; si < scenesToScan.length; si++) {
                const root = scenesToScan[si];
                if (!root) continue;
                root.traverse((obj) => {
                  if ((obj as THREE.Light).isLight) {
                    lightsToRemove.push(obj as THREE.Light);
                    return;
                  }
                  if ((obj as THREE.Mesh).isMesh) {
                    const mesh = obj as THREE.Mesh;
                    mesh.castShadow = true;
                    mesh.receiveShadow = true;
                    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
                    for (const m of mats) {
                      if (!m || visitedMats.has(m)) continue;
                      visitedMats.add(m);
                      // Prevent KHR_materials_transmission from triggering Three.js's hidden 2x full-scene transmissionRenderTarget pass!
                      const pm = m as THREE.MeshPhysicalMaterial;
                      if (
                        pm.isMeshPhysicalMaterial &&
                        (pm.transmission > 0 || pm.transmissionMap || pm.thickness > 0 || pm.thicknessMap || pm.dispersion > 0)
                      ) {
                        const prevTrans = pm.transmission;
                        pm.transmission = 0;
                        pm.thickness = 0;
                        pm.dispersion = 0;
                        if (pm.transmissionMap) {
                          if (typeof ImageBitmap !== 'undefined' && pm.transmissionMap.image instanceof ImageBitmap) {
                            replacedBitmaps.add(pm.transmissionMap.image);
                          }
                          pm.transmissionMap.dispose();
                          pm.transmissionMap = null;
                        }
                        if (pm.thicknessMap) {
                          if (typeof ImageBitmap !== 'undefined' && pm.thicknessMap.image instanceof ImageBitmap) {
                            replacedBitmaps.add(pm.thicknessMap.image);
                          }
                          pm.thicknessMap.dispose();
                          pm.thicknessMap = null;
                        }
                        if (prevTrans > 0) {
                          const hasBlendAlpha = pm.transparent && pm.opacity > 0.05 && pm.opacity < 0.98;
                          pm.transparent = true;
                          // Preserve intentional BLEND glass alpha (e.g. storefront 0.34, tractor cab 0.46, tinted car 0.76)
                          pm.opacity = hasBlendAlpha
                            ? Math.max(0.32, pm.opacity)
                            : Math.max(0.38, Math.min(0.75, 1 - prevTrans * 0.55));
                          pm.depthWrite = false;
                        }
                        pm.needsUpdate = true;
                      }
                      const sm = m as THREE.MeshStandardMaterial;
                      registerGLTFTexture(sm.map, 'diff', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                      registerGLTFTexture(sm.normalMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                      registerGLTFTexture(sm.roughnessMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                      registerGLTFTexture(sm.metalnessMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                      registerGLTFTexture(sm.aoMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                      registerGLTFTexture(sm.bumpMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                      registerGLTFTexture(sm.alphaMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                      registerGLTFTexture(sm.emissiveMap, 'diff', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                      if (pm.isMeshPhysicalMaterial) {
                        registerGLTFTexture(pm.clearcoatMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                        registerGLTFTexture(pm.clearcoatRoughnessMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                        registerGLTFTexture(pm.clearcoatNormalMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                        registerGLTFTexture(pm.specularColorMap, 'diff', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                        registerGLTFTexture(pm.specularIntensityMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                        registerGLTFTexture(pm.sheenColorMap, 'diff', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                        registerGLTFTexture(pm.sheenRoughnessMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                        registerGLTFTexture(pm.iridescenceMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                        registerGLTFTexture(pm.iridescenceThicknessMap, 'detail', downscaleCache, imageIds, nextIdRef, replacedBitmaps, retainedImages);
                      }
                    }
                  }
                });
              }

              // Strip unused KHR_lights_punctual lights embedded in GLBs so they never inflate WebGL shader light counts
              for (let i = 0; i < lightsToRemove.length; i++) {
                const light = lightsToRemove[i]!;
                light.dispose?.();
                light.removeFromParent();
              }
              // Safely close replaced ImageBitmaps only after all textures in this GLB finished downscaling
              for (const bmp of replacedBitmaps) {
                if (!retainedImages.has(bmp)) bmp.close();
              }

              settle(gltf);
            } catch {
              settle(null);
            }
          },
          undefined,
          () => {
            settle(null);
          },
        );
      } catch {
        settle(null);
      }
    });
    GLTF_CACHE.set(url, promise);
  }
  return promise;
}

/** Procedural high-frequency automotive paint micro-detail (orange peel + fine weathering micro-scratches). */
let cachedCarPaintMaps: { normalMap: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } | undefined;
export function createCarPaintMaps(): { normalMap: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  if (cachedCarPaintMaps) return cachedCarPaintMaps;
  const N = 256;
  const nCanvas = document.createElement('canvas');
  nCanvas.width = nCanvas.height = N;
  const ng = nCanvas.getContext('2d')!;
  const nImg = ng.createImageData(N, N);

  const rCanvas = document.createElement('canvas');
  rCanvas.width = rCanvas.height = N;
  const rg = rCanvas.getContext('2d')!;
  const rImg = rg.createImageData(N, N);

  // Subtle tileable orange peel + metallic flake variation
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const idx = (y * N + x) * 4;
      const fx = (x / N) * Math.PI * 2;
      const fy = (y / N) * Math.PI * 2;
      const gx =
        Math.cos(fx * 14 + fy * 3) * 4 +
        Math.sin(fx * 29 - fy * 17) * 3 +
        ((Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1) * 4;
      const gy =
        Math.sin(fy * 15 - fx * 4) * 4 +
        Math.cos(fy * 31 + fx * 13) * 3 +
        ((Math.sin(x * 39.346 + y * 11.135) * 43758.5453) % 1) * 4;
      nImg.data[idx] = Math.max(0, Math.min(255, 128 + gx));
      nImg.data[idx + 1] = Math.max(0, Math.min(255, 128 + gy));
      nImg.data[idx + 2] = 252;
      nImg.data[idx + 3] = 255;

      const grain = Math.abs(Math.sin(x * 17.3 + y * 31.7) * 43758.5453) % 1;
      const rough = Math.floor(52 + grain * 36 + Math.sin(fx * 3) * Math.cos(fy * 3) * 14);
      rImg.data[idx] = rough;
      rImg.data[idx + 1] = rough;
      rImg.data[idx + 2] = rough;
      rImg.data[idx + 3] = 255;
    }
  }
  ng.putImageData(nImg, 0, 0);
  rg.putImageData(rImg, 0, 0);

  // Add faint brush/branch micro-scratches on roughness & normal
  rg.strokeStyle = 'rgba(215,215,215,0.45)';
  ng.strokeStyle = 'rgba(150,115,250,0.45)';
  for (let i = 0; i < 42; i++) {
    const sx = ((i * 73) % N), sy = ((i * 139) % N);
    const len = 12 + (i % 5) * 9;
    const ang = ((i * 19) % 10 - 5) * 0.04;
    rg.lineWidth = 0.8;
    rg.beginPath();
    rg.moveTo(sx, sy);
    rg.lineTo(sx + Math.cos(ang) * len, sy + Math.sin(ang) * len);
    rg.stroke();
    ng.lineWidth = 0.8;
    ng.beginPath();
    ng.moveTo(sx, sy);
    ng.lineTo(sx + Math.cos(ang) * len, sy + Math.sin(ang) * len);
    ng.stroke();
  }

  const normalMap = new THREE.CanvasTexture(nCanvas);
  normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.colorSpace = THREE.NoColorSpace;
  normalMap.repeat.set(5, 5);
  normalMap.anisotropy = anisoFor('detail');
  ALL_TEXTURES.set(normalMap, 'detail');

  const roughnessMap = new THREE.CanvasTexture(rCanvas);
  roughnessMap.wrapS = roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.colorSpace = THREE.NoColorSpace;
  roughnessMap.repeat.set(4, 4);
  roughnessMap.anisotropy = anisoFor('detail');
  ALL_TEXTURES.set(roughnessMap, 'detail');

  cachedCarPaintMaps = { normalMap, roughnessMap };
  return cachedCarPaintMaps;
}

/** Procedural off-road all-terrain tire tread albedo/bump/roughness map. */
let cachedTireTreadMaps: { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } | undefined;
export function createTireTreadMaps(): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  if (cachedTireTreadMaps) return cachedTireTreadMaps;
  const W = 256, H = 512;
  const col = document.createElement('canvas');
  col.width = W; col.height = H;
  const cg = col.getContext('2d')!;

  const bmp = document.createElement('canvas');
  bmp.width = W; bmp.height = H;
  const bg = bmp.getContext('2d')!;

  const rgh = document.createElement('canvas');
  rgh.width = W; rgh.height = H;
  const rg = rgh.getContext('2d')!;

  // Base dark rubber + grooves
  cg.fillStyle = '#151618'; cg.fillRect(0, 0, W, H);
  bg.fillStyle = '#252525'; bg.fillRect(0, 0, W, H);
  rg.fillStyle = '#e5e5e5'; rg.fillRect(0, 0, W, H);

  // Raised aggressive chevron mud-terrain tread blocks
  const rows = 24;
  const step = H / rows;
  for (let i = 0; i < rows; i++) {
    const y = i * step;
    // Left & right shoulder lugs
    cg.fillStyle = '#232427';
    bg.fillStyle = '#ececec';
    rg.fillStyle = '#b4b4b4';
    for (const [x0, x1, skew] of [[12, 82, 10], [174, 244, -10], [92, 124, 5], [132, 164, -5]] as const) {
      for (const ctx of [cg, bg, rg]) {
        ctx.beginPath();
        ctx.moveTo(x0, y + 3);
        ctx.lineTo(x1, y + 3 + skew);
        ctx.lineTo(x1, y + step - 4 + skew);
        ctx.lineTo(x0, y + step - 4);
        ctx.closePath();
        ctx.fill();
      }
    }
    // Dust settled inside deep sipes/grooves
    cg.fillStyle = 'rgba(72, 54, 34, 0.35)';
    cg.fillRect(83, y, 8, step);
    cg.fillRect(165, y, 8, step);
  }

  const make = (c: HTMLCanvasElement, srgb: boolean) => {
    const kind: TextureKind = srgb ? 'diff' : 'detail';
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = anisoFor(kind);
    ALL_TEXTURES.set(t, kind);
    return t;
  };
  cachedTireTreadMaps = { map: make(col, true), bumpMap: make(bmp, false), roughnessMap: make(rgh, false) };
  return cachedTireTreadMaps;
}

/** Soft multi-lobe volumetric smoke/dust/spray sprite texture (RGBA). */
let sharedParticleTex: THREE.CanvasTexture | undefined;
export function getSoftParticleTexture(): THREE.CanvasTexture {
  if (sharedParticleTex) return sharedParticleTex;
  const N = 128;
  const c = document.createElement('canvas');
  c.width = c.height = N;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, N, N);

  // Layered off-center puffs for organic non-circular dust/cloud silhouette
  const puffs = [
    [64, 64, 58, 0.55],
    [50, 56, 38, 0.35],
    [78, 60, 36, 0.32],
    [62, 78, 34, 0.3],
    [58, 48, 30, 0.28],
  ] as const;
  for (const [cx, cy, r, a] of puffs) {
    const grad = g.createRadialGradient(cx, cy, 0, cx, cy, r);
    grad.addColorStop(0, `rgba(255,255,255,${a})`);
    grad.addColorStop(0.45, `rgba(240,236,230,${a * 0.55})`);
    grad.addColorStop(1, 'rgba(220,215,208,0)');
    g.fillStyle = grad;
    g.beginPath();
    g.arc(cx, cy, r, 0, Math.PI * 2);
    g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  sharedParticleTex = t;
  return t;
}

/** Realistic organic tree foliage cluster texture (alpha-cutout leaves with depth shading). */
let sharedFoliageTex: THREE.CanvasTexture | undefined;
export function getFoliageTexture(): THREE.CanvasTexture {
  if (sharedFoliageTex) return sharedFoliageTex;
  const N = 256;
  const c = document.createElement('canvas');
  c.width = c.height = N;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, N, N);

  // Subtle dark twigs radiating from center
  g.strokeStyle = '#3b2e20';
  g.lineWidth = 4;
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + 0.3;
    g.beginPath();
    g.moveTo(128, 134);
    g.lineTo(128 + Math.cos(a) * 86, 128 + Math.sin(a) * 86);
    g.stroke();
  }
  // 140 overlapping lanceolate leaves
  for (let i = 0; i < 140; i++) {
    const ang = i * 2.39996;
    const rad = Math.sqrt(i / 140) * 98;
    const x = 128 + Math.cos(ang) * rad;
    const y = 128 + Math.sin(ang) * rad;
    const rot = ang + ((i % 7) - 3) * 0.25;
    const shade = 0.62 + (i / 140) * 0.45 + ((i * 17) % 10) * 0.015;
    const r = Math.min(255, Math.floor(88 * shade));
    const gr = Math.min(255, Math.floor(118 * shade));
    const b = Math.min(255, Math.floor(54 * shade));
    g.save();
    g.translate(x, y);
    g.rotate(rot);
    g.fillStyle = `rgb(${r},${gr},${b})`;
    g.beginPath();
    g.ellipse(0, 0, 17, 7, 0, 0, Math.PI * 2);
    g.fill();
    g.restore();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.anisotropy = anisoFor('diff');
  ALL_TEXTURES.set(t, 'diff');
  sharedFoliageTex = t;
  return t;
}
