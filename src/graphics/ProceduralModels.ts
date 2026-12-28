import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { registerManagedTexture } from './AssetManager';

export interface SolidColliderTemplate {
  kind: 'box' | 'cylinder';
  lx: number;
  ly: number;
  lz: number;
  ry: number;
  hx: number;
  hy: number;
  hz: number;
}

export interface BatchedPart {
  geo: THREE.BufferGeometry;
  mat: THREE.Material;
  castShadow: boolean;
}

function createPRNG(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fbm3D(x: number, y: number, z: number): number {
  return (
    0.52 * Math.sin(x * 4.3 + y * 3.1 + z * 2.7) +
    0.28 * Math.cos(x * 9.1 - y * 7.4 + z * 6.2) +
    0.14 * Math.sin(x * 17.3 + y * 15.8 - z * 14.1) +
    0.06 * Math.cos(x * 31.0 - y * 27.5 + z * 29.2)
  );
}

const _m4 = new THREE.Matrix4();
const _vPos = new THREE.Vector3();
const _vScl = new THREE.Vector3(1, 1, 1);
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();

function bakeGeo(
  src: THREE.BufferGeometry,
  x: number,
  y: number,
  z: number,
  rx = 0,
  ry = 0,
  rz = 0,
  sx = 1,
  sy = 1,
  sz = 1,
  disposeSrc = true,
  withVertexColor?: THREE.Color,
): THREE.BufferGeometry {
  const g = src.index ? src.toNonIndexed() : src.clone();
  if (disposeSrc) src.dispose();
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  const count = g.getAttribute('position').count;
  if (!g.getAttribute('uv')) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  const keep = new Set(withVertexColor || g.getAttribute('color') ? ['position', 'normal', 'uv', 'color'] : ['position', 'normal', 'uv']);
  for (const k of Object.keys(g.attributes)) {
    if (!keep.has(k)) g.deleteAttribute(k);
  }
  if (withVertexColor && !g.getAttribute('color')) {
    const arr = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      arr[i * 3] = withVertexColor.r;
      arr[i * 3 + 1] = withVertexColor.g;
      arr[i * 3 + 2] = withVertexColor.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  }
  _vPos.set(x, y, z);
  _e.set(rx, ry, rz, 'XYZ');
  _q.setFromEuler(_e);
  _vScl.set(sx, sy, sz);
  _m4.compose(_vPos, _q, _vScl);
  g.applyMatrix4(_m4);
  return g;
}

function mergeSafe(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const hasAnyColor = geos.some((g) => !!g.getAttribute('color'));
  if (hasAnyColor) {
    for (const g of geos) {
      if (!g.getAttribute('color')) {
        const c = g.getAttribute('position').count;
        const arr = new Float32Array(c * 3).fill(1);
        g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
      }
    }
  }
  const merged = mergeGeometries(geos, false)!;
  for (let i = 0; i < geos.length; i++) geos[i]!.dispose();
  return merged;
}

// =====================================================================
// 1. HAY BALES (from MODELLO_BALLA_FIENO.html) — Round & Rectangular
// =====================================================================
function createHayTextures() {
  const size = 256;
  const barrelC = document.createElement('canvas');
  barrelC.width = barrelC.height = size;
  const bCtx = barrelC.getContext('2d')!;
  const barrelBump = document.createElement('canvas');
  barrelBump.width = barrelBump.height = size;
  const bbCtx = barrelBump.getContext('2d')!;

  bCtx.fillStyle = '#5c4522';
  bCtx.fillRect(0, 0, size, size);
  bbCtx.fillStyle = '#282828';
  bbCtx.fillRect(0, 0, size, size);

  const rand = createPRNG(42077);
  const pal = [
    [43, 68, 64],
    [46, 58, 74],
    [38, 62, 52],
    [49, 44, 68],
    [56, 32, 48],
    [34, 55, 40],
  ] as const;

  for (let i = 0; i < 1500; i++) {
    const layer = i / 1500;
    const x = rand() * size;
    const y = rand() * size;
    const len = 8 + rand() * 18;
    const thick = 0.8 + rand() * 1.4;
    const ang = rand() < 0.24 ? (rand() - 0.5) * 1.15 : (rand() - 0.5) * 0.34;
    const p = pal[Math.floor(rand() * pal.length)]!;
    const l = Math.max(18, Math.min(86, p[2] - 14 + layer * 24 + (rand() - 0.5) * 10));
    const col = `hsl(${p[0] + (rand() - 0.5) * 6},${p[1]}%,${l}%)`;
    const bLum = Math.floor(65 + layer * 175);
    const dx = Math.cos(ang) * len;
    const dy = Math.sin(ang) * len;

    for (const [ox, oy] of [[0, 0], [-size, 0], [size, 0]] as const) {
      bCtx.strokeStyle = col;
      bCtx.lineWidth = thick;
      bCtx.lineCap = 'round';
      bCtx.beginPath();
      bCtx.moveTo(x + ox, y + oy);
      bCtx.lineTo(x + ox + dx, y + oy + dy);
      bCtx.stroke();

      bbCtx.strokeStyle = `rgb(${bLum},${bLum},${bLum})`;
      bbCtx.lineWidth = thick;
      bbCtx.beginPath();
      bbCtx.moveTo(x + ox, y + oy);
      bbCtx.lineTo(x + ox + dx, y + oy + dy);
      bbCtx.stroke();
    }
  }

  // Spiral end-cap texture (Archimedean rolled hay spiral!)
  const capC = document.createElement('canvas');
  capC.width = capC.height = size;
  const cCtx = capC.getContext('2d')!;
  const capBump = document.createElement('canvas');
  capBump.width = capBump.height = size;
  const cbCtx = capBump.getContext('2d')!;
  cCtx.fillStyle = '#58411f';
  cCtx.fillRect(0, 0, size, size);
  cbCtx.fillStyle = '#262626';
  cbCtx.fillRect(0, 0, size, size);

  const cx = size * 0.5, cy = size * 0.5, maxR = size * 0.49;
  const rand2 = createPRNG(91827);
  const turns = 11.5;
  for (let i = 0; i < 1700; i++) {
    const progress = i / 1700;
    const baseTheta = progress * turns * Math.PI * 2 + (rand2() - 0.5) * 0.55;
    const spiralR = (baseTheta / (turns * Math.PI * 2)) * maxR + (rand2() - 0.5) * 6;
    if (spiralR < 2 || spiralR > maxR) continue;
    const px = cx + Math.cos(baseTheta) * spiralR;
    const py = cy + Math.sin(baseTheta) * spiralR;
    const tangent = baseTheta + Math.PI * 0.5 + (rand2() - 0.5) * 0.48;
    const len = 6 + rand2() * 13;
    const thick = 0.8 + rand2() * 1.2;
    const p = pal[Math.floor(rand2() * 4)]!;
    const ringCrev = Math.sin((spiralR / maxR) * Math.PI * 22) * 8;
    const l = Math.max(20, Math.min(85, p[2] + ringCrev + (rand2() - 0.5) * 14));
    const hx = Math.cos(tangent) * len * 0.5;
    const hy = Math.sin(tangent) * len * 0.5;
    cCtx.strokeStyle = `hsl(${p[0]},${p[1]}%,${l}%)`;
    cCtx.lineWidth = thick;
    cCtx.lineCap = 'round';
    cCtx.beginPath();
    cCtx.moveTo(px - hx, py - hy);
    cCtx.lineTo(px + hx, py + hy);
    cCtx.stroke();
    const bLum = Math.floor(110 + ringCrev * 5 + rand2() * 110);
    cbCtx.strokeStyle = `rgb(${bLum},${bLum},${bLum})`;
    cbCtx.lineWidth = thick;
    cbCtx.beginPath();
    cbCtx.moveTo(px - hx, py - hy);
    cbCtx.lineTo(px + hx, py + hy);
    cbCtx.stroke();
  }

  // Twine sisal texture
  const twC = document.createElement('canvas');
  twC.width = 64; twC.height = 16;
  const tCtx = twC.getContext('2d')!;
  tCtx.fillStyle = '#9c542b';
  tCtx.fillRect(0, 0, 64, 16);
  for (let x = -16; x < 80; x += 6) {
    tCtx.strokeStyle = '#c47442';
    tCtx.lineWidth = 2.5;
    tCtx.beginPath();
    tCtx.moveTo(x, 0);
    tCtx.lineTo(x + 16, 16);
    tCtx.stroke();
  }

  const mk = (c: HTMLCanvasElement, srgb: boolean, rx = 1, ry = 1) => {
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(rx, ry);
    registerManagedTexture(t, srgb ? 'diff' : 'detail');
    return t;
  };
  return {
    barrelMap: mk(barrelC, true),
    barrelBump: mk(barrelBump, false),
    capMap: mk(capC, true),
    capBump: mk(capBump, false),
    twineMap: mk(twC, true, 24, 1),
  };
}

function createStrawTuftMiniGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const rand = createPRNG(3319);
  for (let s = 0; s < 2; s++) {
    const a = s * 3.1 + rand() * 0.6;
    const len = 0.14 + rand() * 0.08;
    const lean = 0.03 + rand() * 0.04;
    // Open-ended 3-sided straw blade (3 tris instead of 6 with hidden base cap!)
    const g = new THREE.ConeGeometry(0.005, len, 3, 1, true);
    g.translate(0, len * 0.5, 0);
    g.rotateX(lean * 4);
    g.rotateY(a);
    parts.push(bakeGeo(g, 0, 0, 0, 0, 0, 0, 1, 1, 1, true, new THREE.Color(0xf2d27e)));
  }
  return mergeSafe(parts);
}

export function buildHayBaleAssets(wrapFog: (m: THREE.MeshStandardMaterial) => THREE.MeshStandardMaterial) {
  const tex = createHayTextures();
  const barrelMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'hayBarrel',
      map: tex.barrelMap,
      bumpMap: tex.barrelBump,
      bumpScale: 0.022,
      roughness: 0.86,
      metalness: 0.02,
      vertexColors: true,
    }),
  );
  const capMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'hayCap',
      map: tex.capMap,
      bumpMap: tex.capBump,
      bumpScale: 0.025,
      roughness: 0.87,
      metalness: 0.02,
      vertexColors: true,
    }),
  );
  const twineMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'hayTwine',
      map: tex.twineMap,
      roughness: 0.88,
      metalness: 0.0,
    }),
  );
  const tuftMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'hayTuft',
      color: 0xffffff,
      roughness: 0.76,
      metalness: 0.02,
      vertexColors: true,
    }),
  );

  const tuftProto = createStrawTuftMiniGeo();

  // --- ROUND BALE (1.50m dia x 1.25m len, sculpted shoulders, spiral end caps, 5 twine rings, 120 3D straw tufts) ---
  const radius = 0.75;
  const halfLen = 0.625;
  const bevelR = 0.145;
  const flatBottomY = -radius + 0.045;
  const flatCapR = radius - bevelR;
  const flatBarrelHalf = halfLen - bevelR;
  const yOffset = -flatBottomY;

  const profile: THREE.Vector2[] = [];
  for (let i = 0; i <= 4; i++) profile.push(new THREE.Vector2((i / 4) * flatCapR, -halfLen));
  for (let i = 1; i <= 3; i++) {
    const a = -Math.PI * 0.5 + (i / 3) * (Math.PI * 0.5);
    profile.push(new THREE.Vector2(flatCapR + Math.cos(a) * bevelR, -flatBarrelHalf + Math.sin(a) * bevelR));
  }
  for (let i = 1; i < 8; i++) profile.push(new THREE.Vector2(radius, THREE.MathUtils.lerp(-flatBarrelHalf, flatBarrelHalf, i / 8)));
  for (let i = 0; i <= 3; i++) {
    const a = (i / 3) * (Math.PI * 0.5);
    profile.push(new THREE.Vector2(flatCapR + Math.cos(a) * bevelR, flatBarrelHalf + Math.sin(a) * bevelR));
  }
  for (let i = 3; i >= 0; i--) profile.push(new THREE.Vector2((i / 4) * flatCapR, halfLen));

  const coreGeo = new THREE.LatheGeometry(profile, 18);
  coreGeo.rotateZ(-Math.PI / 2);

  const twineXs = [-0.44, -0.22, 0.0, 0.22, 0.44];
  const pos = coreGeo.getAttribute('position');
  const uv = coreGeo.getAttribute('uv');
  const colors = new Float32Array(pos.count * 3);
  const cCrev = new THREE.Color(0x9e7d42), cCrn = new THREE.Color(0xfff4d4), tmpC = new THREE.Color();

  const barrelIdx: number[] = [];
  const capIdx: number[] = [];
  const idxAttr = coreGeo.index!;
  for (let i = 0; i < idxAttr.count; i += 3) {
    const ia = idxAttr.getX(i), ib = idxAttr.getX(i + 1), ic = idxAttr.getX(i + 2);
    const avgX = (pos.getX(ia) + pos.getX(ib) + pos.getX(ic)) / 3;
    if (Math.abs(avgX) > flatBarrelHalf + bevelR * 0.62) capIdx.push(ia, ib, ic);
    else barrelIdx.push(ia, ib, ic);
  }
  coreGeo.clearGroups();
  coreGeo.setIndex([...barrelIdx, ...capIdx]);
  coreGeo.addGroup(0, barrelIdx.length, 0);
  coreGeo.addGroup(barrelIdx.length, capIdx.length, 1);

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const radialDist = Math.hypot(y, z);
    const theta = Math.atan2(z, y);
    const n = fbm3D(x * 1.4, y * 1.4, z * 1.4);
    const disp = n * 0.022;

    if (Math.abs(x) > flatBarrelHalf + bevelR * 0.55) {
      const spiralGroove = Math.sin(radialDist * 42.0 + theta) * 0.011 * THREE.MathUtils.clamp(radialDist / flatCapR, 0.15, 1.0);
      x += (Math.sign(x) || 1) * (spiralGroove + disp * 0.65);
      uv.setXY(i, 0.5 + z / (radius * 2.02), 0.5 + y / (radius * 2.02));
      tmpC.copy(cCrev).lerp(cCrn, THREE.MathUtils.clamp(0.55 + spiralGroove * 28 + n * 0.25, 0.35, 1));
    } else {
      let twG = 0;
      for (const tx of twineXs) {
        const dx = Math.abs(x - tx);
        if (dx < 0.045) twG -= 0.014 * Math.cos((dx / 0.045) * Math.PI * 0.5);
      }
      const newR = radialDist + disp + twG;
      if (radialDist > 0.0001) {
        y = (y / radialDist) * newR;
        z = (z / radialDist) * newR;
      }
      uv.setXY(i, ((theta + Math.PI) / (Math.PI * 2)) * 2.0, ((x + halfLen) / (halfLen * 2)) * 1.5);
      tmpC.copy(cCrev).lerp(cCrn, THREE.MathUtils.clamp(0.62 + n * 0.35 + twG * 18, 0.32, 1));
    }
    if (y < flatBottomY + 0.09) {
      const b = THREE.MathUtils.clamp((flatBottomY + 0.09 - y) / 0.14, 0, 1);
      const sb = b * b * (3 - 2 * b);
      y = THREE.MathUtils.lerp(y, flatBottomY, sb * 0.88);
      z *= 1.0 + sb * 0.035;
    }
    pos.setXYZ(i, x, y, z);
    colors[i * 3] = tmpC.r;
    colors[i * 3 + 1] = tmpC.g;
    colors[i * 3 + 2] = tmpC.b;
  }
  coreGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  coreGeo.computeVertexNormals();
  coreGeo.translate(0, yOffset, 0);

  // Twine loops merged
  const roundTwines: THREE.BufferGeometry[] = [];
  for (let idx = 0; idx < twineXs.length; idx++) {
    const tx = twineXs[idx]!;
    const pts: THREE.Vector3[] = [];
    for (let s = 0; s < 20; s++) {
      const a = (s / 20) * Math.PI * 2;
      const rL = radius - 0.005 + fbm3D(tx * 1.4, Math.cos(a) * radius * 1.4, Math.sin(a) * radius * 1.4) * 0.014;
      let py = Math.cos(a) * rL;
      let pz = Math.sin(a) * rL;
      if (py < flatBottomY + 0.09) {
        const b = THREE.MathUtils.clamp((flatBottomY + 0.09 - py) / 0.14, 0, 1);
        const sb = b * b * (3 - 2 * b);
        py = THREE.MathUtils.lerp(py, flatBottomY - 0.002, sb * 0.88);
        pz *= 1.0 + sb * 0.035;
      }
      pts.push(new THREE.Vector3(tx, py + yOffset, pz));
    }
    roundTwines.push(bakeGeo(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts, true), 16, 0.006, 3, true), 0, 0, 0));
  }

  // Protruding 3D straw tufts baked into 1 merged geometry for InstancedMesh!
  const roundTufts: THREE.BufferGeometry[] = [];
  const tRand = createPRNG(7741);
  const up = new THREE.Vector3(0, 1, 0), nDir = new THREE.Vector3(), tQ = new THREE.Quaternion(), tE = new THREE.Euler();
  for (let i = 0; i < 36; i++) {
    const zone = tRand();
    let px = 0, py = 0, pz = 0;
    if (zone < 0.48) {
      const side = tRand() > 0.5 ? 1 : -1;
      const r = (0.15 + Math.sqrt(tRand()) * 0.82) * (radius - 0.04);
      const a = tRand() * Math.PI * 2;
      px = side * (halfLen - 0.015);
      py = Math.cos(a) * r;
      pz = Math.sin(a) * r;
      nDir.set(side * 0.88, Math.cos(a) * 0.35, Math.sin(a) * 0.35).normalize();
    } else {
      const a = tRand() * Math.PI * 2;
      px = (tRand() - 0.5) * (flatBarrelHalf * 2.1);
      py = Math.cos(a) * (radius - 0.01);
      pz = Math.sin(a) * (radius - 0.01);
      nDir.set((tRand() - 0.5) * 0.35, Math.cos(a), Math.sin(a)).normalize();
    }
    if (py + yOffset < 0.06) { py = 0.06 - yOffset; nDir.y = Math.abs(nDir.y) + 0.3; nDir.normalize(); }
    tQ.setFromUnitVectors(up, nDir);
    tE.setFromQuaternion(tQ);
    const sc = 0.92 + tRand() * 0.72;
    roundTufts.push(bakeGeo(tuftProto, px, py + yOffset, pz, tE.x, tE.y, tE.z, sc, sc, sc, false));
  }

  // --- RECTANGULAR BALE (1.12m x 0.54m x 0.46m, flake seams, 2 twine rings, 3D straw tufts) ---
  const rw = 1.12, rh = 0.54, rd = 0.46;
  const rGeo = new RoundedBoxGeometry(rw, rh, rd, 3, 0.085);
  const rPos = rGeo.getAttribute('position');
  const rUv = rGeo.getAttribute('uv');
  const rCols = new Float32Array(rPos.count * 3);
  const rTwines = [-0.27, 0.27];
  for (let i = 0; i < rPos.count; i++) {
    let x = rPos.getX(i), y = rPos.getY(i), z = rPos.getZ(i);
    const n = fbm3D(x * 2.2, y * 2.4, z * 2.4);
    const flakeSeam = Math.pow(Math.abs(Math.sin(((x + rw * 0.5) / rw) * 8 * Math.PI)), 8.0);
    let twI = 0;
    for (const tx of rTwines) {
      const dx = Math.abs(x - tx);
      if (dx < 0.042) twI -= 0.016 * Math.cos((dx / 0.042) * Math.PI * 0.5);
    }
    const rDisp = n * 0.016 - flakeSeam * 0.014 + twI;
    const lenYZ = Math.hypot(y, z);
    if (lenYZ > 0.001) { y += (y / lenYZ) * rDisp; z += (z / lenYZ) * rDisp; }
    rPos.setXYZ(i, x, y, z);
    rUv.setXY(i, (x + z) * 1.4, (y + z) * 1.4);
    tmpC.copy(cCrev).lerp(cCrn, THREE.MathUtils.clamp(0.66 + n * 0.28 - flakeSeam * 0.35 + twI * 18, 0.28, 1));
    rCols[i * 3] = tmpC.r; rCols[i * 3 + 1] = tmpC.g; rCols[i * 3 + 2] = tmpC.b;
  }
  rGeo.setAttribute('color', new THREE.BufferAttribute(rCols, 3));
  rGeo.computeVertexNormals();
  rGeo.translate(0, rh * 0.5 - 0.012, 0);

  const rectTwineGeos: THREE.BufferGeometry[] = [];
  for (const tx of rTwines) {
    const hw = rh * 0.5 - 0.016, hd = rd * 0.5 - 0.016;
    const pts: THREE.Vector3[] = [];
    for (let s = 0; s < 18; s++) {
      const a = (s / 18) * Math.PI * 2;
      const py = Math.sign(Math.sin(a)) * Math.pow(Math.abs(Math.sin(a)), 0.38) * hw;
      const pz = Math.sign(Math.cos(a)) * Math.pow(Math.abs(Math.cos(a)), 0.38) * hd;
      pts.push(new THREE.Vector3(tx, py + rh * 0.5 - 0.012, pz));
    }
    rectTwineGeos.push(bakeGeo(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts, true), 14, 0.0055, 3, true), 0, 0, 0));
  }

  const rectTufts: THREE.BufferGeometry[] = [];
  const rRand = createPRNG(6031);
  for (let i = 0; i < 24; i++) {
    const px = (rRand() - 0.5) * (rw * 0.94);
    const face = Math.floor(rRand() * 3);
    const py = face === 0 ? rh - 0.02 : 0.1 + rRand() * (rh - 0.15);
    const pz = face === 0 ? (rRand() - 0.5) * (rd * 0.88) : (face === 1 ? 1 : -1) * (rd * 0.5 - 0.015);
    nDir.set((rRand() - 0.5) * 0.4, face === 0 ? 0.9 : 0.25, face === 0 ? 0.2 : (face === 1 ? 0.85 : -0.85)).normalize();
    tQ.setFromUnitVectors(up, nDir);
    tE.setFromQuaternion(tQ);
    const sc = 0.78 + rRand() * 0.58;
    rectTufts.push(bakeGeo(tuftProto, px, py, pz, tE.x, tE.y, tE.z, sc, sc, sc, false));
  }
  tuftProto.dispose();

  return {
    roundCoreGeo: coreGeo,
    roundCoreMats: [barrelMat, capMat],
    roundTwineGeo: mergeSafe(roundTwines),
    roundTuftGeo: mergeSafe(roundTufts),
    rectCoreGeo: rGeo,
    rectCoreMat: barrelMat,
    rectTwineGeo: mergeSafe(rectTwineGeos),
    rectTuftGeo: mergeSafe(rectTufts),
    twineMat,
    tuftMat,
  };
}

// =====================================================================
// 2. OAK & MEADOW BROADLEAF TREES (from MODELLO_QUERCIA.html)
// =====================================================================
function createOakTextures() {
  const barkSize = 256;
  const size = 512;
  const barkC = document.createElement('canvas');
  barkC.width = barkC.height = barkSize;
  const bCtx = barkC.getContext('2d')!;
  const barkB = document.createElement('canvas');
  barkB.width = barkB.height = barkSize;
  const bbCtx = barkB.getContext('2d')!;

  bCtx.fillStyle = '#241b15';
  bCtx.fillRect(0, 0, barkSize, barkSize);
  bbCtx.fillStyle = '#1e1e1e';
  bbCtx.fillRect(0, 0, barkSize, barkSize);

  const rand = createPRNG(6029);
  for (let i = 0; i < 95; i++) {
    const startX = rand() * barkSize;
    const width = 2.5 + rand() * 6;
    const freq1 = 1 + Math.floor(rand() * 3);
    const amp1 = 3.5 + rand() * 6;
    const phase1 = rand() * Math.PI * 2;
    const pick = rand();
    const r = pick < 0.45 ? 66 + Math.floor(rand() * 26) : pick < 0.82 ? 82 + Math.floor(rand() * 28) : 52 + Math.floor(rand() * 20);
    const g = r - 10;
    const b = r - 18;
    const bLum = 165 + Math.floor(rand() * 75);

    for (const ox of [-barkSize, 0, barkSize]) {
      bCtx.strokeStyle = `rgb(${r},${g},${b})`;
      bCtx.lineWidth = width;
      bCtx.lineCap = 'round';
      bCtx.beginPath();
      bbCtx.strokeStyle = `rgb(${bLum},${bLum},${bLum})`;
      bbCtx.lineWidth = width * 0.9;
      bbCtx.beginPath();
      for (let s = 0; s <= 16; s++) {
        const y = (s / 16) * barkSize;
        const x = startX + ox + Math.sin((y / barkSize) * Math.PI * 2 * freq1 + phase1) * amp1;
        if (s === 0) { bCtx.moveTo(x, y); bbCtx.moveTo(x, y); }
        else { bCtx.lineTo(x, y); bbCtx.lineTo(x, y); }
      }
      bCtx.stroke();
      bbCtx.stroke();
      bCtx.strokeStyle = 'rgba(22,16,12,0.7)';
      bCtx.lineWidth = 1.2;
      bCtx.stroke();
    }
  }
  for (let m = 0; m < 45; m++) {
    bCtx.fillStyle = rand() > 0.42 ? 'rgba(64,82,42,0.28)' : 'rgba(134,144,128,0.22)';
    bCtx.beginPath();
    bCtx.ellipse(rand() * barkSize, rand() * barkSize, 3 + rand() * 6, 2 + rand() * 5, rand() * Math.PI, 0, Math.PI * 2);
    bCtx.fill();
  }

  // Lobed Oak Leaf Sprig texture (512x512 alpha cutout with color bleeding!)
  const leafC = document.createElement('canvas');
  leafC.width = leafC.height = size;
  const lCtx = leafC.getContext('2d')!;
  lCtx.clearRect(0, 0, size, size);
  const sc = 0.5;

  const drawTwig = (x0: number, y0: number, x1: number, y1: number, w: number) => {
    lCtx.strokeStyle = '#4e3c28';
    lCtx.lineWidth = w * sc;
    lCtx.lineCap = 'round';
    lCtx.beginPath();
    lCtx.moveTo(x0 * sc, y0 * sc);
    lCtx.lineTo(x1 * sc, y1 * sc);
    lCtx.stroke();
  };

  const traceOakLeaf = (ctx: CanvasRenderingContext2D, len: number, wid: number) => {
    const lobes = 4;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    for (let i = 0; i <= lobes; i++) {
      const t1 = (i + 0.5) / lobes, t2 = Math.min(1, (i + 1) / lobes);
      const envMid = Math.sin(Math.pow(t1, 0.68) * Math.PI);
      const env2 = Math.sin(Math.pow(t2, 0.68) * Math.PI);
      if (i < lobes) ctx.quadraticCurveTo(wid * 0.6 * envMid, -len * t1, wid * 0.24 * env2, -len * t2);
      else ctx.quadraticCurveTo(wid * 0.16, -len * 0.98, 0, -len);
    }
    for (let i = lobes; i >= 0; i--) {
      const t1 = Math.max(0, (i - 0.5) / lobes), t2 = Math.max(0, (i - 1) / lobes);
      const envMid = Math.sin(Math.pow(t1, 0.68) * Math.PI);
      const env2 = Math.sin(Math.pow(t2, 0.68) * Math.PI);
      if (i > 0) ctx.quadraticCurveTo(-wid * 0.6 * envMid, -len * t1, -wid * 0.24 * env2, -len * t2);
      else ctx.closePath();
    }
  };

  const pals = [
    ['#2c4f1e', '#3f6d29', '#598c38', '#7da852'],
    ['#345c22', '#4b7d30', '#689e42', '#8bb85e'],
    ['#244419', '#365e23', '#4c7a31', '#6e9646'],
    ['#3e6626', '#568834', '#76ab48', '#98c468'],
  ] as const;

  drawTwig(512, 980, 512, 260, 14);
  drawTwig(512, 740, 260, 470, 9);
  drawTwig(512, 680, 770, 430, 9);
  drawTwig(512, 500, 320, 250, 7);
  drawTwig(512, 470, 710, 230, 7);

  const placements: [number, number, number, number, number, number][] = [
    [470, 830, -1.18, 255, 145, 2],
    [555, 815, 1.15, 265, 150, 0],
    [380, 610, -1.35, 270, 152, 2],
    [340, 550, -0.52, 250, 140, 1],
    [265, 480, -0.98, 275, 156, 3],
    [640, 580, 1.32, 275, 154, 0],
    [685, 515, 0.48, 255, 142, 1],
    [765, 440, 0.95, 280, 158, 3],
    [420, 385, -0.88, 245, 138, 1],
    [325, 265, -0.55, 255, 144, 3],
    [605, 365, 0.85, 250, 140, 1],
    [705, 245, 0.52, 260, 146, 3],
    [495, 420, -0.35, 265, 148, 0],
    [530, 390, 0.38, 265, 148, 1],
    [512, 280, -0.06, 285, 162, 3],
  ];

  for (const [cx, cy, ang, len, wid, t] of placements) {
    const pal = pals[t % 4]!;
    lCtx.save();
    lCtx.translate(cx * sc, cy * sc);
    lCtx.rotate(ang);
    traceOakLeaf(lCtx, len * sc, wid * sc);
    const grad = lCtx.createLinearGradient(0, 0, 0, -len * sc);
    grad.addColorStop(0, pal[0]);
    grad.addColorStop(0.55, pal[1]);
    grad.addColorStop(1, pal[2]);
    lCtx.fillStyle = grad;
    lCtx.fill();
    lCtx.strokeStyle = pal[3];
    lCtx.lineWidth = 1.6;
    lCtx.beginPath();
    lCtx.moveTo(0, 2);
    lCtx.lineTo(0, -len * sc * 0.92);
    lCtx.stroke();
    lCtx.restore();
  }

  // Color bleeding under alpha edges eliminates dark haloing!
  const img = lCtx.getImageData(0, 0, size, size);
  for (let i = 0; i < img.data.length; i += 4) {
    if (img.data[i + 3]! < 40) {
      img.data[i] = 58;
      img.data[i + 1] = 98;
      img.data[i + 2] = 36;
    }
  }
  lCtx.putImageData(img, 0, 0);

  const mk = (c: HTMLCanvasElement, srgb: boolean, wrap: boolean) => {
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    if (wrap) t.wrapS = t.wrapT = THREE.RepeatWrapping;
    registerManagedTexture(t, srgb ? 'diff' : 'detail');
    return t;
  };
  return { barkMap: mk(barkC, true, true), barkBump: mk(barkB, false, true), leafMap: mk(leafC, true, false) };
}

function buildTaperedBranch(
  points: THREE.Vector3[],
  rStart: number,
  rEnd: number,
  tubSegs: number,
  radSegs: number,
  rootFlare: boolean,
): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points);
  const frames = curve.computeFrenetFrames(tubSegs, false);
  const pos: number[] = [], uv: number[] = [], col: number[] = [], idx: number[] = [];
  const cRoot = new THREE.Color(0x6e6458), cTrunk = new THREE.Color(0x9e9284), cTwig = new THREE.Color(0x7a6c5c), tmp = new THREE.Color();
  const arcLen = curve.getLength();

  for (let i = 0; i <= tubSegs; i++) {
    const t = i / tubSegs;
    const p = curve.getPointAt(t);
    const N = frames.normals[i]!, B = frames.binormals[i]!;
    let baseR = THREE.MathUtils.lerp(rStart, rEnd, Math.pow(t, 0.82));
    let flare = 0;
    if (rootFlare && t < 0.24) {
      const f = 1 - t / 0.24;
      flare = f * f;
      baseR *= 1 + flare * 0.58;
    }
    if (rootFlare) tmp.copy(cRoot).lerp(cTrunk, THREE.MathUtils.clamp(t * 3.5, 0, 1));
    else tmp.copy(cTrunk).lerp(cTwig, t * 0.75);

    for (let j = 0; j <= radSegs; j++) {
      const u = j / radSegs;
      const theta = u * Math.PI * 2;
      const buttress = flare > 0.001 ? 1 + flare * 0.26 * Math.cos(theta * 5 + 0.4) : 1;
      const r = baseR * buttress * (1 + 0.045 * Math.sin(theta * 4 + t * 14));
      const ct = Math.cos(theta), st = Math.sin(theta);
      pos.push(p.x + (N.x * ct + B.x * st) * r, p.y + (N.y * ct + B.y * st) * r, p.z + (N.z * ct + B.z * st) * r);
      uv.push(u * Math.max(1, Math.round(rStart * 12)), t * arcLen * 0.85);
      col.push(tmp.r, tmp.g, tmp.b);
    }
  }
  const stride = radSegs + 1;
  for (let i = 0; i < tubSegs; i++) {
    for (let j = 0; j < radSegs; j++) {
      const a = i * stride + j, b = (i + 1) * stride + j, c = (i + 1) * stride + j + 1, d = i * stride + j + 1;
      idx.push(a, b, d, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  const nonIdx = g.toNonIndexed();
  g.dispose();
  nonIdx.computeVertexNormals();
  return nonIdx;
}

function createCurvedOakClusterGeo(): THREE.BufferGeometry {
  const cards: THREE.BufferGeometry[] = [];
  const makeCard = (rotY: number, tiltX: number, rollZ: number, sW: number, sH: number, offY: number) => {
    const g = new THREE.PlaneGeometry(sW, sH, 1, 1);
    g.translate(0, sH * 0.5, 0);
    const nonIdx = g.index ? g.toNonIndexed() : g;
    if (nonIdx !== g) g.dispose();
    _q.setFromEuler(new THREE.Euler(tiltX, rotY, rollZ, 'YXZ'));
    _m4.compose(_vPos.set(0, offY, 0), _q, _vScl.set(1, 1, 1));
    nonIdx.applyMatrix4(_m4);
    return nonIdx;
  };
  cards.push(
    makeCard(0, 0.42, 0.08, 1.25, 1.25, -0.05),
    makeCard((Math.PI * 2) / 3, 0.48, -0.1, 1.2, 1.2, 0),
    makeCard((Math.PI * 4) / 3, 0.38, 0.12, 1.22, 1.18, 0.04),
  );
  const merged = mergeSafe(cards);
  merged.computeVertexNormals();
  // Blend spherical canopy normals for volumetric soft leaf shading!
  const pos = merged.getAttribute('position');
  const norm = merged.getAttribute('normal');
  const center = new THREE.Vector3(0, 0.52, 0), vp = new THREE.Vector3(), vn = new THREE.Vector3(), vs = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    vp.fromBufferAttribute(pos, i);
    vn.fromBufferAttribute(norm, i);
    vs.subVectors(vp, center);
    if (vs.lengthSq() < 1e-4) vs.set(0, 1, 0);
    vs.normalize().lerp(vn, 0.2).normalize();
    norm.setXYZ(i, vs.x, vs.y, vs.z);
  }
  return merged;
}

export function buildOakTreeAssets(
  wrapFog: (m: THREE.MeshStandardMaterial) => THREE.MeshStandardMaterial,
  wrapWindCanopy: (m: THREE.MeshStandardMaterial) => THREE.MeshStandardMaterial,
) {
  const tex = createOakTextures();
  const barkMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'oakBark',
      map: tex.barkMap,
      bumpMap: tex.barkBump,
      bumpScale: 0.036,
      roughness: 0.92,
      metalness: 0.02,
      vertexColors: true,
    }),
  );
  const innerCanopyMat = wrapWindCanopy(
    new THREE.MeshStandardMaterial({
      name: 'oakInner',
      color: 0x223b16,
      roughness: 0.92,
      metalness: 0.0,
    }),
  );
  const foliageMat = wrapWindCanopy(
    new THREE.MeshStandardMaterial({
      name: 'oakFoliage',
      map: tex.leafMap,
      alphaTest: 0.42,
      side: THREE.DoubleSide,
      roughness: 0.66,
      metalness: 0.02,
      vertexColors: true,
    }),
  );

  const clusterProto = createCurvedOakClusterGeo();
  const baseIco = new THREE.IcosahedronGeometry(1, 0);
  const icoPos = baseIco.getAttribute('position');
  for (let i = 0; i < icoPos.count; i++) {
    const vx = icoPos.getX(i), vy = icoPos.getY(i), vz = icoPos.getZ(i);
    const bump = 0.86 + 0.16 * Math.sin(vx * 5 + vy * 4) * Math.cos(vz * 5);
    icoPos.setXYZ(i, vx * bump, vy * bump * 0.82, vz * bump);
  }
  const icoProto = baseIco.index ? baseIco.toNonIndexed() : baseIco.clone();
  baseIco.dispose();
  icoProto.computeVertexNormals();

  const buildVariant = (preset: 'quercia' | 'meadow', seed: number) => {
    const rand = createPRNG(seed);
    const isQ = preset === 'quercia';
    const woodGeos: THREE.BufferGeometry[] = [];
    const coreGeos: THREE.BufferGeometry[] = [];
    const foliageGeos: THREE.BufferGeometry[] = [];

    const trunkH = isQ ? 3.55 : 3.35;
    const trunkBaseR = isQ ? 0.56 : 0.44;
    const trunkTopR = isQ ? 0.30 : 0.25;
    const leanX = isQ ? 0.36 : 0.05;
    const leanZ = isQ ? -0.14 : 0.03;

    woodGeos.push(
      buildTaperedBranch(
        [
          new THREE.Vector3(0, -0.25, 0),
          new THREE.Vector3(leanX * 0.28, trunkH * 0.32, leanZ * 0.28),
          new THREE.Vector3(leanX * 0.68, trunkH * 0.68, leanZ * 0.68),
          new THREE.Vector3(leanX, trunkH, leanZ),
        ],
        trunkBaseR,
        trunkTopR,
        10,
        8,
        true,
      ),
    );

    // 5 Surface Roots grasping the soil
    for (let r = 0; r < 5; r++) {
      const ang = (r / 5) * Math.PI * 2 + (rand() - 0.5) * 0.4;
      const reach = trunkBaseR * (1.7 + rand() * 0.5);
      woodGeos.push(
        buildTaperedBranch(
          [
            new THREE.Vector3(Math.cos(ang) * trunkBaseR * 0.45, 0.55, Math.sin(ang) * trunkBaseR * 0.45),
            new THREE.Vector3(Math.cos(ang) * reach * 0.62, 0.14, Math.sin(ang) * reach * 0.62),
            new THREE.Vector3(Math.cos(ang) * reach, -0.15, Math.sin(ang) * reach),
          ],
          trunkBaseR * 0.34,
          0.04,
          4,
          5,
          false,
        ),
      );
    }

    const up = new THREE.Vector3(0, 1, 0);
    const qRot = new THREE.Quaternion();
    const qSpin = new THREE.Quaternion();
    const tmpCol = new THREE.Color();
    const leafTints = [new THREE.Color(0xdbe8c8), new THREE.Color(0xeef5d8), new THREE.Color(0xc2d6ae), new THREE.Color(0xb2c99e)];

    const growLimb = (start: THREE.Vector3, dir: THREE.Vector3, len: number, radius: number, depth: number, lowSide: boolean) => {
      const d = dir.clone().normalize();
      const perp = new THREE.Vector3().crossVectors(d, up);
      if (perp.lengthSq() < 0.001) perp.set(1, 0, 0);
      perp.normalize();
      const perp2 = new THREE.Vector3().crossVectors(d, perp).normalize();

      const g1 = (rand() - 0.5) * len * 0.18;
      const g2 = (rand() - 0.5) * len * 0.18;
      const lift = len * (lowSide ? 0.06 : 0.08);
      const m1 = start.clone().addScaledVector(d, len * 0.36).addScaledVector(perp, g1).addScaledVector(perp2, g2).add(new THREE.Vector3(0, lift, 0));
      const m2 = start.clone().addScaledVector(d, len * 0.72).addScaledVector(perp, -g1 * 0.7).addScaledVector(perp2, g2 * 0.8).add(new THREE.Vector3(0, lift * 1.3, 0));
      const end = start.clone().addScaledVector(d, len).add(new THREE.Vector3(0, lift * 0.8, 0));

      const rNext = radius * 0.64;
      woodGeos.push(buildTaperedBranch([start, m1, m2, end], radius, rNext, depth === 0 ? 5 : 3, depth === 0 ? 5 : 4, false));

      if (depth >= 1) {
        const lobeR = isQ ? 1.35 + rand() * 0.45 : 1.25 + rand() * 0.40;
        const cR = lobeR * (isQ ? 0.58 : 0.46);
        coreGeos.push(bakeGeo(icoProto, end.x, end.y, end.z, 0, 0, 0, cR, cR, cR, false));

        // Volumetric oak-leaf sprig clusters around each limb tip (lean overdraw, full lush crown!)
        const count = isQ ? 7 : 6;
        for (let c = 0; c < count; c++) {
          const theta = rand() * Math.PI * 2;
          const phi = Math.acos(2 * rand() - 1);
          const dist = lobeR * (0.38 + 0.65 * Math.cbrt(rand()));
          const off = new THREE.Vector3(Math.sin(phi) * Math.cos(theta) * dist, Math.cos(phi) * dist * 0.84, Math.sin(phi) * Math.sin(theta) * dist);
          const cPos = end.clone().add(off);
          const out = off.clone().normalize();
          if (out.lengthSq() < 0.001) out.set(0, 1, 0);
          qRot.setFromUnitVectors(up, out);
          qSpin.setFromAxisAngle(up, rand() * Math.PI * 2);
          qRot.multiply(qSpin);
          _e.setFromQuaternion(qRot);

          const heightTint = THREE.MathUtils.clamp((cPos.y - 2.0) / 7.5, 0, 1);
          tmpCol.copy(leafTints[Math.floor(rand() * 4)]!).multiplyScalar(0.84 + heightTint * 0.28 + (rand() - 0.5) * 0.1);
          const sc = (1.02 + rand() * 0.50) * (isQ ? 1.12 : 1.04);
          foliageGeos.push(bakeGeo(clusterProto, cPos.x, cPos.y, cPos.z, _e.x, _e.y, _e.z, sc, sc, sc, false, tmpCol));
        }
        return;
      }

      const numChildren = 3;
      const baseAz = rand() * Math.PI * 2;
      for (let ch = 0; ch < numChildren; ch++) {
        const az = baseAz + (ch / numChildren) * Math.PI * 2 + (rand() - 0.5) * 0.45;
        const spread = 0.5 + rand() * 0.26;
        const childDir = d
          .clone()
          .multiplyScalar(Math.cos(spread))
          .addScaledVector(perp, Math.cos(az) * Math.sin(spread))
          .addScaledVector(perp2, Math.sin(az) * Math.sin(spread));
        childDir.y = Math.max(lowSide ? 0.08 : 0.18, childDir.y + 0.15);
        childDir.normalize();
        const spawn = start.clone().lerp(end, 0.78 + rand() * 0.22);
        growLimb(spawn, childDir, len * (0.72 + rand() * 0.18), rNext * 0.88, depth + 1, lowSide);
      }
    };

    const crownOrigin = new THREE.Vector3(leanX, trunkH - 0.12, leanZ);
    if (isQ) {
      growLimb(new THREE.Vector3(leanX * 0.58, 2.15, leanZ * 0.58), new THREE.Vector3(-0.92, 0.26, 0.28), 2.35, 0.22, 0, true);
      growLimb(new THREE.Vector3(leanX * 0.75, 2.75, leanZ * 0.75), new THREE.Vector3(0.86, 0.34, -0.36), 2.25, 0.21, 0, true);
      for (const [dx, dy, dz, l, r] of [
        [-0.55, 0.76, 0.34, 2.55, 0.26],
        [0.62, 0.7, 0.36, 2.5, 0.25],
        [0.18, 0.82, -0.54, 2.6, 0.26],
        [-0.48, 0.74, -0.46, 2.45, 0.24],
        [0.04, 0.96, 0.08, 2.75, 0.27],
      ] as const) {
        growLimb(crownOrigin, new THREE.Vector3(dx, dy, dz), l, r, 0, false);
      }
    } else {
      for (const [dx, dy, dz, l, r] of [
        [-0.84, 0.44, 0.3, 2.5, 0.22],
        [0.86, 0.42, 0.24, 2.55, 0.22],
        [0.55, 0.54, -0.64, 2.45, 0.21],
        [-0.58, 0.52, -0.62, 2.4, 0.21],
        [-0.32, 0.84, 0.44, 2.5, 0.22],
        [0.36, 0.82, -0.32, 2.5, 0.22],
      ] as const) {
        growLimb(crownOrigin, new THREE.Vector3(dx, dy, dz), l, r, 0, false);
      }
    }

    return {
      woodGeo: mergeSafe(woodGeos),
      coreGeo: mergeSafe(coreGeos),
      foliageGeo: mergeSafe(foliageGeos),
      trunkRadius: trunkBaseR * 0.92,
    };
  };

  const quercia = buildVariant('quercia', 4401);
  const meadow = buildVariant('meadow', 8821);
  clusterProto.dispose();
  icoProto.dispose();

  return { barkMat, innerCanopyMat, foliageMat, quercia, meadow };
}

// =====================================================================
// 3. WOODEN RANCH & SPLIT-RAIL FENCES (from MODELLO_STACCIONATA.html)
// =====================================================================
function createFenceTextures() {
  const size = 256;
  const makeWood = (seed: number, hue: number, sat: number, light: number, vert: boolean, damp: boolean) => {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const ctx = c.getContext('2d')!;
    const b = document.createElement('canvas');
    b.width = b.height = size;
    const bCtx = b.getContext('2d')!;
    const rand = createPRNG(seed);
    ctx.fillStyle = `hsl(${hue},${sat}%,${light}%)`;
    ctx.fillRect(0, 0, size, size);
    bCtx.fillStyle = '#808080';
    bCtx.fillRect(0, 0, size, size);

    for (let i = 0; i < 300; i++) {
      const p = rand() * size;
      const th = 0.7 + rand() * 1.6;
      const ls = (rand() - 0.5) * 22;
      ctx.strokeStyle = `hsla(${hue + (rand() - 0.5) * 6},${sat}%,${Math.max(12, Math.min(80, light + ls))}%,0.34)`;
      ctx.lineWidth = th;
      const bl = Math.floor(128 + ls * 4);
      bCtx.strokeStyle = `rgba(${bl},${bl},${bl},0.35)`;
      bCtx.lineWidth = th;
      const amp = 2 + rand() * 4.5;
      const ph = rand() * Math.PI * 2;
      for (const cx of [ctx, bCtx]) {
        cx.beginPath();
        for (let s = 0; s <= 8; s++) {
          const t = s / 8;
          const w = Math.sin(t * Math.PI * 2 + ph) * amp;
          const x = vert ? p + w : t * size;
          const y = vert ? t * size : p + w;
          if (s === 0) cx.moveTo(x, y);
          else cx.lineTo(x, y);
        }
        cx.stroke();
      }
    }
    for (let k = 0; k < 16; k++) {
      const p0 = rand() * size, st = rand() * size * 0.75, len = 15 + rand() * 55;
      ctx.strokeStyle = 'rgba(20,14,10,0.78)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      if (vert) { ctx.moveTo(p0, st); ctx.lineTo(p0, st + len); }
      else { ctx.moveTo(st, p0); ctx.lineTo(st + len, p0); }
      ctx.stroke();
    }
    if (damp && vert) {
      const g = ctx.createLinearGradient(0, size * 0.72, 0, size);
      g.addColorStop(0, 'rgba(32,26,18,0)');
      g.addColorStop(1, 'rgba(22,18,12,0.65)');
      ctx.fillStyle = g;
      ctx.fillRect(0, size * 0.72, size, size * 0.28);
    }
    const map = new THREE.CanvasTexture(c);
    map.colorSpace = THREE.SRGBColorSpace;
    map.wrapS = map.wrapT = THREE.RepeatWrapping;
    registerManagedTexture(map, 'diff');
    const bumpMap = new THREE.CanvasTexture(b);
    bumpMap.wrapS = bumpMap.wrapT = THREE.RepeatWrapping;
    registerManagedTexture(bumpMap, 'detail');
    return { map, bumpMap };
  };

  return {
    oak: makeWood(3101, 28, 32, 36, true, true),
  };
}

export function buildFenceAssets(wrapFog: (m: THREE.MeshStandardMaterial) => THREE.MeshStandardMaterial) {
  const tex = createFenceTextures();
  const oakMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'fenceOak',
      map: tex.oak.map,
      bumpMap: tex.oak.bumpMap,
      bumpScale: 0.025,
      roughness: 0.86,
      metalness: 0.02,
    }),
  );
  const steelMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'fenceSteel',
      color: 0xa6aeb6,
      roughness: 0.36,
      metalness: 0.86,
    }),
  );

  // 2.50m Modular Ranch Post-and-Rail Bay (exact MODELLO_STACCIONATA.html proportions,
  // lean chamfered posts + bowed rails + low-poly 3D carriage bolts: ~83% fewer wood tris & ~95% fewer bolt tris!)
  const span = 2.5;
  const postW = 0.15;
  const height = 1.36;
  const capH = 0.052;
  const grooveH = 0.014;
  const shaftH = height - capH - grooveH;

  const woodParts: THREE.BufferGeometry[] = [];
  const steelParts: THREE.BufferGeometry[] = [];

  // Left & Right sculpted ranch posts (chamfered segments=1 shaft + groove + pyramid cap)
  for (const px of [-span * 0.5, span * 0.5]) {
    woodParts.push(
      bakeGeo(new RoundedBoxGeometry(postW, shaftH, postW, 1, 0.016), px, shaftH * 0.5 - 0.04, 0),
      bakeGeo(new THREE.BoxGeometry(postW * 0.88, grooveH + 0.008, postW * 0.88), px, shaftH + grooveH * 0.5 - 0.04, 0),
      bakeGeo(new THREE.CylinderGeometry(postW * 0.15 * Math.SQRT2, postW * 0.51 * Math.SQRT2, capH, 4, 1), px, shaftH + grooveH + capH * 0.5 - 0.042, 0, 0, Math.PI * 0.25, 0),
    );
  }

  // 3 Bowed sculpted horizontal rails + lean 3D carriage bolts & square washers
  const railHeights = [0.38, 0.78, 1.18];
  const washerProto = new THREE.BoxGeometry(0.028, 0.028, 0.006);
  const boltProto = new THREE.OctahedronGeometry(0.011, 0);
  for (let r = 0; r < railHeights.length; r++) {
    const ry = railHeights[r]!;
    const railGeo = new THREE.BoxGeometry(span + 0.08, 0.145, 0.042, 4, 1, 1);
    const rp = railGeo.getAttribute('position');
    const bowY = r === 1 ? -0.007 : 0.010;
    for (let i = 0; i < rp.count; i++) {
      const u = rp.getX(i) / ((span + 0.08) * 0.5);
      rp.setY(i, rp.getY(i) + (1 - u * u) * bowY);
    }
    railGeo.computeVertexNormals();
    woodParts.push(bakeGeo(railGeo, 0, ry, postW * 0.5 + 0.021));

    for (const bx of [-span * 0.5, span * 0.5]) {
      for (const oy of [-0.036, 0.036]) {
        steelParts.push(
          bakeGeo(washerProto, bx, ry + oy, postW * 0.5 + 0.045, 0, 0, 0, 1, 1, 1, false),
          bakeGeo(boltProto, bx, ry + oy, postW * 0.5 + 0.049, 0, 0, 0, 1, 1, 0.65, false),
        );
      }
    }
  }
  washerProto.dispose();
  boltProto.dispose();

  return {
    span,
    woodGeo: mergeSafe(woodParts),
    steelGeo: mergeSafe(steelParts),
    oakMat,
    steelMat,
  };
}

// =====================================================================
// 4. AMERICAN FARMSTEAD — BARN + SILO + WINDMILL + WATER TROUGH (from MODELLO_FATTORIA.html)
// =====================================================================
function createFarmTextures() {
  const size = 256;
  // Aged Barn Red vertical planks
  const barnC = document.createElement('canvas');
  barnC.width = barnC.height = size;
  const bCtx = barnC.getContext('2d')!;
  const barnB = document.createElement('canvas');
  barnB.width = barnB.height = size;
  const bbCtx = barnB.getContext('2d')!;
  const rand = createPRNG(1892);
  const planks = 14, pw = size / planks;
  for (let p = 0; p < planks; p++) {
    const x0 = p * pw;
    bCtx.fillStyle = `hsl(${3 + (rand() - 0.5) * 4},${65 + (rand() - 0.5) * 10}%,${31 + (rand() - 0.5) * 6}%)`;
    bCtx.fillRect(x0, 0, pw, size);
    const bl = 148 + Math.floor((rand() - 0.5) * 26);
    bbCtx.fillStyle = `rgb(${bl},${bl},${bl})`;
    bbCtx.fillRect(x0, 0, pw, size);
    for (let g = 0; g < 14; g++) {
      const gx = x0 + rand() * pw;
      bCtx.fillStyle = rand() > 0.45 ? 'rgba(38,8,6,0.14)' : 'rgba(185,72,58,0.11)';
      bCtx.fillRect(gx, 0, 1.0, size);
    }
    bCtx.fillStyle = 'rgba(28,6,5,0.72)';
    bCtx.fillRect(x0, 0, 1.5, size);
    bbCtx.fillStyle = '#202020';
    bbCtx.fillRect(x0, 0, 1.8, size);
  }
  const dg = bCtx.createLinearGradient(0, size * 0.72, 0, size);
  dg.addColorStop(0, 'rgba(92,74,56,0)');
  dg.addColorStop(1, 'rgba(92,74,56,0.25)');
  bCtx.fillStyle = dg;
  bCtx.fillRect(0, size * 0.72, size, size * 0.28);

  // Galvanized standing-seam roof & silo spangle metal
  const metalC = document.createElement('canvas');
  metalC.width = metalC.height = size;
  const mCtx = metalC.getContext('2d')!;
  const metalB = document.createElement('canvas');
  metalB.width = metalB.height = size;
  const mbCtx = metalB.getContext('2d')!;
  mCtx.fillStyle = '#a8b0b8';
  mCtx.fillRect(0, 0, size, size);
  mbCtx.fillStyle = '#808080';
  mbCtx.fillRect(0, 0, size, size);
  const rand2 = createPRNG(7711);
  for (let i = 0; i < 450; i++) {
    const x = rand2() * size, y = rand2() * size, r = 1.5 + rand2() * 3.5;
    mCtx.fillStyle = rand2() > 0.5 ? 'rgba(235,240,246,0.16)' : 'rgba(105,114,124,0.16)';
    mCtx.fillRect(x, y, r, r);
  }
  const ribs = 20, rs = size / ribs;
  for (let i = 0; i < ribs; i++) {
    const rx = i * rs;
    const g = mCtx.createLinearGradient(rx, 0, rx + rs, 0);
    g.addColorStop(0, 'rgba(65,72,80,0.42)');
    g.addColorStop(0.15, 'rgba(245,248,252,0.46)');
    g.addColorStop(0.35, 'rgba(155,163,172,0.08)');
    g.addColorStop(1, 'rgba(65,72,80,0.36)');
    mCtx.fillStyle = g;
    mCtx.fillRect(rx, 0, rs, size);
    mbCtx.fillStyle = '#f0f0f0';
    mbCtx.fillRect(rx + rs * 0.1, 0, rs * 0.12, size);
    mbCtx.fillStyle = '#303030';
    mbCtx.fillRect(rx, 0, rs * 0.08, size);
  }

  // Stone foundation
  const stC = document.createElement('canvas');
  stC.width = stC.height = 256;
  const sCtx = stC.getContext('2d')!;
  sCtx.fillStyle = '#6e6a63';
  sCtx.fillRect(0, 0, 256, 256);
  const rand3 = createPRNG(5501);
  for (let r = 0; r < 6; r++) {
    let x = (r % 2) * -18;
    const y = r * (256 / 6);
    while (x < 256) {
      const w = 28 + rand3() * 28;
      const l = 100 + Math.floor((rand3() - 0.5) * 34);
      sCtx.fillStyle = `rgb(${l + 4},${l},${l - 4})`;
      sCtx.fillRect(x + 2, y + 2, w - 4, 256 / 6 - 4);
      x += w;
    }
  }

  const mk = (c: HTMLCanvasElement, srgb: boolean, rx: number, ry: number) => {
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(rx, ry);
    registerManagedTexture(t, srgb ? 'diff' : 'detail');
    return t;
  };
  return {
    barnMap: mk(barnC, true, 2.2, 1.4),
    barnBump: mk(barnB, false, 2.2, 1.4),
    metalMap: mk(metalC, true, 2.5, 2.0),
    metalBump: mk(metalB, false, 2.5, 2.0),
    stoneMap: mk(stC, true, 3.0, 1.0),
  };
}

export function buildFarmsteadAssets(wrapFog: (m: THREE.MeshStandardMaterial) => THREE.MeshStandardMaterial) {
  const tex = createFarmTextures();
  const barnRedMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'farmBarnRed',
      map: tex.barnMap,
      bumpMap: tex.barnBump,
      bumpScale: 0.025,
      roughness: 0.82,
      metalness: 0.04,
    }),
  );
  // Batched vertex-colored matte wood/trim/hay material (replaces 3 separate draw calls + 3 shadow passes with 1!)
  const woodTrimMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'farmWoodTrim',
      color: 0xffffff,
      roughness: 0.78,
      metalness: 0.03,
      vertexColors: true,
    }),
  );
  const colWhite = new THREE.Color(0xf3efe6);
  const colTimber = new THREE.Color(0x5c4632);
  const colHay = new THREE.Color(0xdcb860);

  const galvMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'farmGalv',
      map: tex.metalMap,
      bumpMap: tex.metalBump,
      bumpScale: 0.02,
      roughness: 0.40,
      metalness: 0.82,
    }),
  );
  const stoneMat = wrapFog(
    new THREE.MeshStandardMaterial({ name: 'farmStone', map: tex.stoneMap, roughness: 0.90, metalness: 0.03 }),
  );
  const ironMat = wrapFog(
    new THREE.MeshStandardMaterial({ name: 'farmIron', color: 0x22252a, roughness: 0.48, metalness: 0.82 }),
  );
  const windowMat = wrapFog(
    new THREE.MeshStandardMaterial({
      name: 'farmWin',
      color: 0x16222c,
      emissive: new THREE.Color(0xffb347),
      emissiveIntensity: 0.35,
      roughness: 0.14,
      metalness: 0.2,
    }),
  );

  const SCALE = 1.38; // Authentic American barn/silo real-world scale (~7.5m x 10.2m barn + 12m silo!)
  const buckets = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const push = (
    mat: THREE.Material,
    geo: THREE.BufferGeometry,
    x: number,
    y: number,
    z: number,
    rx = 0,
    ry = 0,
    rz = 0,
    sx = 1,
    sy = 1,
    sz = 1,
    vc?: THREE.Color,
  ) => {
    let arr = buckets.get(mat);
    if (!arr) { arr = []; buckets.set(mat, arr); }
    const b = bakeGeo(geo, x, y, z, rx, ry, rz, sx, sy, sz, true, vc);
    b.scale(SCALE, SCALE, SCALE);
    arr.push(b);
  };
  const pushWhite = (g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) =>
    push(woodTrimMat, g, x, y, z, rx, ry, rz, 1, 1, 1, colWhite);
  const pushTimber = (g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) =>
    push(woodTrimMat, g, x, y, z, rx, ry, rz, 1, 1, 1, colTimber);
  const pushHay = (g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) =>
    push(woodTrimMat, g, x, y, z, rx, ry, rz, 1, 1, 1, colHay);

  // --- GAMBREL RED BARN (centered at bx = -1.35, bz = -0.35) ---
  const bx = -1.35, bz = -0.35;
  const barnW = 5.4, barnL = 7.4, foundH = 0.42, eaveY = 3.45, knuckleX = 1.92, knuckleY = 5.18, ridgeY = 6.08;
  const sideWallH = eaveY - foundH;

  // Stone foundation + entry concrete thresholds
  push(stoneMat, new THREE.BoxGeometry(barnW + 0.18, foundH + 0.16, barnL + 0.18), bx, foundH * 0.5 - 0.08, bz);
  push(stoneMat, new THREE.BoxGeometry(2.55, 0.16, 0.55), bx, 0.05, bz + barnL * 0.5 + 0.25);
  push(stoneMat, new THREE.BoxGeometry(2.55, 0.16, 0.55), bx, 0.05, bz - barnL * 0.5 - 0.25);

  // Main red barn box body + gambrel gables (front & back)
  push(barnRedMat, new THREE.BoxGeometry(barnW, sideWallH, barnL), bx, foundH + sideWallH * 0.5, bz);
  const gableShape = new THREE.Shape();
  gableShape.moveTo(-barnW * 0.5, eaveY - 0.02);
  gableShape.lineTo(barnW * 0.5, eaveY - 0.02);
  gableShape.lineTo(knuckleX, knuckleY);
  gableShape.lineTo(0, ridgeY);
  gableShape.lineTo(-knuckleX, knuckleY);
  gableShape.closePath();
  const gableBody = new THREE.ExtrudeGeometry(gableShape, { depth: barnL - 0.04, bevelEnabled: false });
  gableBody.translate(0, 0, -(barnL - 0.04) * 0.5);
  const gPos = gableBody.getAttribute('position'), gUv = gableBody.getAttribute('uv');
  for (let i = 0; i < gPos.count; i++) gUv.setXY(i, (gPos.getX(i) + barnW * 0.5) / 2.2, gPos.getY(i) / 2.2);
  push(barnRedMat, gableBody, bx, 0, bz);

  // White corner boards, sliding crossbuck X-brace doors, loft door & hay-hood pulley
  const doorW = 1.15, doorH = 2.70;
  for (const zSign of [-1, 1]) {
    const zWall = bz + zSign * (barnL * 0.5 + 0.04);
    for (const sx of [-1, 1]) {
      pushWhite(new THREE.BoxGeometry(0.16, sideWallH + 0.05, 0.24), bx + sx * (barnW * 0.5 - 0.03), foundH + sideWallH * 0.5, bz + zSign * (barnL * 0.5 - 0.05));
    }
    // Iron sliding track + white header + double crossbuck doors
    push(ironMat, new THREE.BoxGeometry(barnW - 0.35, 0.06, 0.07), bx, foundH + doorH + 0.20, zWall + zSign * 0.05);
    pushWhite(new THREE.BoxGeometry(barnW - 0.25, 0.14, 0.14), bx, foundH + doorH + 0.28, zWall + zSign * 0.04);

    for (const side of [-1, 1]) {
      const dx = bx + side * (doorW * 0.5);
      const dy = foundH + doorH * 0.5;
      push(barnRedMat, new THREE.BoxGeometry(doorW, doorH, 0.08), dx, dy, zWall);
      pushWhite(new THREE.BoxGeometry(doorW, 0.095, 0.10), dx, dy + doorH * 0.5 - 0.045, zWall);
      pushWhite(new THREE.BoxGeometry(doorW, 0.095, 0.10), dx, dy - doorH * 0.5 + 0.045, zWall);
      pushWhite(new THREE.BoxGeometry(doorW, 0.08, 0.10), dx, dy + 0.05, zWall);
      pushWhite(new THREE.BoxGeometry(0.095, doorH, 0.10), dx - doorW * 0.5 + 0.045, dy, zWall);
      pushWhite(new THREE.BoxGeometry(0.095, doorH, 0.10), dx + doorW * 0.5 - 0.045, dy, zWall);
      const dAng = Math.atan2(doorH * 0.44, doorW - 0.18);
      const dLen = Math.hypot(doorW - 0.18, doorH * 0.44);
      for (const oy of [-0.66, 0.72]) {
        for (const ds of [-1, 1]) {
          pushWhite(new THREE.BoxGeometry(dLen, 0.075, 0.09), dx, dy + oy, zWall, 0, 0, ds * dAng);
        }
      }
    }
  }

  // Hayloft upper door + iron hoist pulley beam (+Z)
  const fZ = bz + barnL * 0.5 + 0.06;
  pushWhite(new THREE.BoxGeometry(1.16, 1.32, 0.14), bx, 4.35, fZ);
  push(barnRedMat, new THREE.BoxGeometry(0.98, 1.14, 0.16), bx, 4.35, fZ + 0.01);
  const lAng = Math.atan2(1.04, 0.88), lLen = Math.hypot(0.88, 1.04);
  for (const ds of [-1, 1]) pushWhite(new THREE.BoxGeometry(lLen, 0.06, 0.17), bx, 4.35, fZ + 0.015, 0, 0, ds * lAng);
  push(ironMat, new THREE.BoxGeometry(0.08, 0.12, 0.92), bx, 5.56, fZ + 0.34);
  push(ironMat, new THREE.CylinderGeometry(0.11, 0.11, 0.04, 10), bx, 5.42, fZ + 0.68, 0, 0, Math.PI * 0.5);

  // Multi-pane windows along side walls & gables (glass proud of frame + crisp white mullions!)
  const addWin = (wx: number, wy: number, wz: number, ry: number, w = 0.76, h = 0.96) => {
    pushWhite(new THREE.BoxGeometry(w + 0.16, h + 0.16, 0.10), wx, wy, wz, 0, ry, 0);
    push(windowMat, new THREE.BoxGeometry(w, h, 0.118), wx, wy, wz, 0, ry, 0);
    pushWhite(new THREE.BoxGeometry(0.036, h + 0.02, 0.136), wx, wy, wz, 0, ry, 0);
    pushWhite(new THREE.BoxGeometry(w + 0.02, 0.036, 0.136), wx, wy + h * 0.17, wz, 0, ry, 0);
    pushWhite(new THREE.BoxGeometry(w + 0.02, 0.036, 0.136), wx, wy - h * 0.17, wz, 0, ry, 0);
  };
  for (const wz of [-2.2, -0.75, 0.75, 2.2]) {
    addWin(bx + barnW * 0.5 + 0.02, 2.05, bz + wz, Math.PI * 0.5);
    addWin(bx - barnW * 0.5 - 0.02, 2.05, bz + wz, -Math.PI * 0.5);
  }
  for (const wx of [-1.78, 1.78]) {
    addWin(bx + wx, 2.05, bz + barnL * 0.5 + 0.02, 0, 0.72, 0.92);
    addWin(bx + wx, 2.05, bz - barnL * 0.5 - 0.02, Math.PI, 0.72, 0.92);
  }
  addWin(bx, 4.45, bz - barnL * 0.5 - 0.02, Math.PI, 0.88, 1.04);

  // 4-Pitch Galvanized Gambrel Roof + Hay-Hood + Ventilated White Cupola + Weathervane
  const roofLenZ = barnL + 0.76;
  const lowerP1 = new THREE.Vector2(barnW * 0.5 + 0.34, eaveY - 0.22);
  const lowerP2 = new THREE.Vector2(knuckleX, knuckleY);
  const lowerLen = lowerP1.distanceTo(lowerP2) + 0.06;
  const lowerAngle = Math.atan2(lowerP2.y - lowerP1.y, lowerP1.x - lowerP2.x);
  const upperP2 = new THREE.Vector2(0, ridgeY);
  const upperLen = lowerP2.distanceTo(upperP2) + 0.06;
  const upperAngle = Math.atan2(upperP2.y - lowerP2.y, lowerP2.x - upperP2.x);

  for (const side of [-1, 1]) {
    push(galvMat, new THREE.BoxGeometry(lowerLen, 0.11, roofLenZ), bx + side * (lowerP1.x + lowerP2.x) * 0.5, (lowerP1.y + lowerP2.y) * 0.5 + 0.04, bz, 0, 0, -side * lowerAngle);
    pushWhite(new THREE.BoxGeometry(lowerLen - 0.04, 0.05, roofLenZ - 0.04), bx + side * (lowerP1.x + lowerP2.x) * 0.5, (lowerP1.y + lowerP2.y) * 0.5 - 0.02, bz, 0, 0, -side * lowerAngle);
    push(galvMat, new THREE.BoxGeometry(upperLen, 0.11, roofLenZ), bx + side * knuckleX * 0.5, (knuckleY + ridgeY) * 0.5 + 0.04, bz, 0, 0, -side * upperAngle);
    pushWhite(new THREE.BoxGeometry(upperLen - 0.04, 0.05, roofLenZ - 0.04), bx + side * knuckleX * 0.5, (knuckleY + ridgeY) * 0.5 - 0.02, bz, 0, 0, -side * upperAngle);
    push(galvMat, new THREE.BoxGeometry(1.15, 0.09, 0.85), bx + side * 0.52, ridgeY - 0.14, bz + barnL * 0.5 + 0.48, 0, 0, -side * upperAngle);
  }
  push(galvMat, new THREE.BoxGeometry(0.28, 0.09, roofLenZ + 0.04), bx, ridgeY + 0.09, bz);

  // Cupola + louvers + iron weathervane
  const cupY = ridgeY + 0.05;
  pushWhite(new THREE.BoxGeometry(1.16, 0.36, 1.16), bx, cupY + 0.16, bz);
  pushWhite(new THREE.BoxGeometry(1.02, 0.62, 1.02), bx, cupY + 0.62, bz);
  for (let ly = 0.42; ly <= 0.82; ly += 0.13) {
    pushTimber(new THREE.BoxGeometry(0.72, 0.03, 1.06), bx, cupY + ly, bz, 0.35);
    pushTimber(new THREE.BoxGeometry(1.06, 0.03, 0.72), bx, cupY + ly, bz, 0, 0, 0.35);
  }
  push(galvMat, new THREE.ConeGeometry(0.92, 0.62, 4), bx, cupY + 1.24, bz, 0, Math.PI * 0.25, 0);
  push(ironMat, new THREE.CylinderGeometry(0.016, 0.022, 0.68, 6), bx, cupY + 1.86, bz);
  push(ironMat, new THREE.BoxGeometry(0.56, 0.02, 0.02), bx, cupY + 2.16, bz);

  // Side Lean-To Equipment Shed (-X) with hay bales underneath
  const shedW = 2.05, shedL = 5.2, shedX = bx - barnW * 0.5 - shedW * 0.5, shedZ = bz - 0.2;
  push(stoneMat, new THREE.BoxGeometry(shedW + 0.15, 0.20, shedL + 0.15), shedX, 0.06, shedZ);
  push(barnRedMat, new THREE.BoxGeometry(shedW, 2.35, 0.16), shedX, 1.32, shedZ - shedL * 0.5 + 0.08);
  for (const pz of [-2.65, -1.0, 0.65, 2.25]) {
    push(stoneMat, new THREE.BoxGeometry(0.24, 0.34, 0.24), bx - barnW * 0.5 - shedW + 0.14, 0.17, bz + pz);
    pushTimber(new THREE.BoxGeometry(0.15, 2.15, 0.15), bx - barnW * 0.5 - shedW + 0.14, 1.38, bz + pz);
  }
  pushWhite(new THREE.BoxGeometry(0.16, 0.18, shedL + 0.1), bx - barnW * 0.5 - shedW + 0.14, 2.48, shedZ);
  push(galvMat, new THREE.BoxGeometry(shedW + 0.38, 0.09, shedL + 0.42), shedX - 0.08, 2.86, shedZ, 0, 0, 0.33);
  pushHay(new RoundedBoxGeometry(1.15, 0.62, 1.25, 1, 0.06), shedX + 0.15, 0.47, bz - 1.5);
  pushHay(new RoundedBoxGeometry(1.15, 0.62, 1.25, 1, 0.06), shedX + 0.15, 1.08, bz - 1.5);

  // --- GALVANIZED GRAIN SILO (sx = 2.95, sz = -1.25) ---
  const sx = 2.95, sz = -1.25, siloR = 1.48, siloH = 7.45, siloBaseH = 0.48;
  const domeY = siloBaseH + siloH;
  push(stoneMat, new THREE.CylinderGeometry(siloR + 0.16, siloR + 0.22, siloBaseH + 0.15, 18), sx, siloBaseH * 0.5 - 0.07, sz);
  push(galvMat, new THREE.CylinderGeometry(siloR, siloR, siloH, 20, 1), sx, siloBaseH + siloH * 0.5, sz);
  for (let ry = siloBaseH + 0.9; ry < domeY; ry += 1.05) {
    push(galvMat, new THREE.TorusGeometry(siloR + 0.015, 0.022, 4, 20), sx, ry, sz, Math.PI * 0.5);
  }
  for (let dy = siloBaseH + 0.7; dy < domeY - 0.5; dy += 1.05) {
    push(ironMat, new THREE.BoxGeometry(0.56, 0.68, 0.10), sx, dy, sz + siloR + 0.02);
  }
  push(galvMat, new THREE.SphereGeometry(siloR + 0.03, 18, 8, 0, Math.PI * 2, 0, Math.PI * 0.48), sx, domeY, sz, 0, 0, 0, 1, 0.86, 1);
  const apexY = domeY + siloR * 0.86;
  push(galvMat, new THREE.CylinderGeometry(0.24, 0.28, 0.26, 10), sx, apexY + 0.08, sz);
  push(galvMat, new THREE.ConeGeometry(0.36, 0.18, 10), sx, apexY + 0.26, sz);
  // External safety-cage ladder
  const ladX = sx + siloR + 0.22;
  for (const lz of [-0.18, 0.18]) push(ironMat, new THREE.BoxGeometry(0.034, domeY, 0.034), ladX, domeY * 0.5 + 0.2, sz + lz);
  for (let py = 0.7; py <= domeY; py += 0.46) push(ironMat, new THREE.BoxGeometry(0.022, 0.022, 0.36), ladX, py, sz);
  for (let cy = 2.4; cy <= domeY; cy += 1.05) push(ironMat, new THREE.TorusGeometry(0.34, 0.015, 4, 10, Math.PI * 1.35), ladX + 0.24, cy, sz, Math.PI * 0.5, 0, -Math.PI * 0.675);
  // Curved blower pipe
  const pipePts = [
    new THREE.Vector3(sx - siloR - 0.24, 0.45, sz + 0.32),
    new THREE.Vector3(sx - siloR - 0.24, domeY - 0.15, sz + 0.32),
    new THREE.Vector3(sx - siloR * 0.72, domeY + 0.72, sz + 0.22),
    new THREE.Vector3(sx - 0.22, apexY + 0.14, sz + 0.06),
  ];
  push(galvMat, new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pipePts), 12, 0.085, 6, false), 0, 0, 0);

  // Barn-to-Silo Red Connector Tunnel
  push(stoneMat, new THREE.BoxGeometry(1.55, 0.42, 1.85), 1.48, 0.15, -1.25);
  push(barnRedMat, new THREE.BoxGeometry(1.55, 2.25, 1.75), 1.48, 1.46, -1.25);
  for (const side of [-1, 1]) push(galvMat, new THREE.BoxGeometry(1.68, 0.08, 1.15), 1.48, 2.82, -1.25 + side * 0.48, side * 0.42);

  // --- AMERICAN LATTICE WINDMILL TOWER (wx = 4.55, wz = 2.15; 18-blade rotor animated separately!) ---
  const wx = 4.55, wz = 2.15, towerH = 6.25, baseSp = 0.62, topSp = 0.14;
  for (const [cx, cz] of [[1, 1], [1, -1], [-1, -1], [-1, 1]] as const) {
    const pBot = new THREE.Vector3(wx + cx * baseSp, -0.1, wz + cz * baseSp);
    const pTop = new THREE.Vector3(wx + cx * topSp, towerH, wz + cz * topSp);
    const dir = pTop.clone().sub(pBot);
    const mid = pBot.clone().add(pTop).multiplyScalar(0.5);
    const leg = new THREE.BoxGeometry(0.055, dir.length(), 0.055);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    const e = new THREE.Euler().setFromQuaternion(q);
    push(galvMat, leg, mid.x, mid.y, mid.z, e.x, e.y, e.z);
  }
  for (let l = 1; l < 5; l++) {
    const t = l / 5, y = t * towerH, s = THREE.MathUtils.lerp(baseSp, topSp, t);
    push(galvMat, new THREE.BoxGeometry(s * 2, 0.035, 0.035), wx, y, wz + s);
    push(galvMat, new THREE.BoxGeometry(s * 2, 0.035, 0.035), wx, y, wz - s);
    push(galvMat, new THREE.BoxGeometry(0.035, 0.035, s * 2), wx + s, y, wz);
    push(galvMat, new THREE.BoxGeometry(0.035, 0.035, s * 2), wx - s, y, wz);
  }
  pushTimber(new THREE.BoxGeometry(0.76, 0.05, 0.76), wx, towerH - 0.55, wz);
  push(ironMat, new THREE.BoxGeometry(0.036, towerH + 0.35, 0.036), wx, (towerH + 0.35) * 0.5, wz);
  // Windmill gearbox + red/white tail vane (rotated by 0.42 rad around Y)
  const headY = towerH + 0.35, hyaw = 0.42;
  const rotOff = (ox: number, oz: number): [number, number] => [
    wx + ox * Math.cos(hyaw) + oz * Math.sin(hyaw),
    wz - ox * Math.sin(hyaw) + oz * Math.cos(hyaw),
  ];
  const [tx, tz] = rotOff(0, -1.25);
  const [tbx, tbz] = rotOff(0, -0.62);
  push(ironMat, new THREE.BoxGeometry(0.24, 0.28, 0.42), wx, headY, wz, 0, hyaw, 0);
  push(galvMat, new THREE.BoxGeometry(0.045, 0.045, 1.32), tbx, headY + 0.04, tbz, 0, hyaw, 0);
  push(barnRedMat, new THREE.BoxGeometry(0.025, 0.62, 0.78), tx, headY + 0.14, tz, 0, hyaw, 0);
  pushWhite(new THREE.BoxGeometry(0.03, 0.10, 0.78), tx, headY + 0.34, tz, 0, hyaw, 0);

  // Galvanized water trough + milk cans
  push(galvMat, new THREE.CylinderGeometry(0.46, 0.42, 0.54, 14), 3.25, 0.27, 3.05, 0, -0.35, 0, 1.85, 1, 1);
  for (const [mx, mz] of [[1.55, 3.35], [1.82, 3.22]] as const) {
    push(galvMat, new THREE.CylinderGeometry(0.16, 0.17, 0.55, 8), mx, 0.27, mz);
  }

  // Animated 18-blade multi-vane Windmill Rotor geometry (scaled by SCALE!)
  const rotorParts: THREE.BufferGeometry[] = [
    bakeGeo(new THREE.TorusGeometry(1.18 * 0.45, 0.016, 4, 16), 0, 0, 0),
    bakeGeo(new THREE.TorusGeometry(1.18 * 0.92, 0.020, 4, 20), 0, 0, 0),
  ];
  for (let b = 0; b < 18; b++) {
    const a = (b / 18) * Math.PI * 2;
    const g = new THREE.BoxGeometry(0.19, 1.18 * 0.66, 0.015);
    g.rotateY(0.42);
    g.translate(0, 1.18 * 0.66, 0);
    g.rotateZ(a);
    rotorParts.push(bakeGeo(g, 0, 0, 0));
  }
  const rotorGeo = mergeSafe(rotorParts);
  rotorGeo.scale(SCALE, SCALE, SCALE);
  const [rx, rz] = rotOff(0, 0.34);

  const parts: BatchedPart[] = [];
  for (const [mat, geos] of buckets) {
    parts.push({ geo: mergeSafe(geos), mat, castShadow: mat !== windowMat });
  }

  // Exact tangible Rapier3D physics collider templates in Farmstead local coordinates (scaled by SCALE!)
  const colliders: SolidColliderTemplate[] = [
    // Main Gambrel Barn body
    { kind: 'box', lx: bx * SCALE, ly: 3.1 * SCALE, lz: bz * SCALE, ry: 0, hx: (barnW * 0.5 + 0.1) * SCALE, hy: 3.1 * SCALE, hz: (barnL * 0.5 + 0.1) * SCALE },
    // Side Lean-To Equipment Shed (-X)
    { kind: 'box', lx: shedX * SCALE, ly: 1.5 * SCALE, lz: shedZ * SCALE, ry: 0, hx: (shedW * 0.5 + 0.1) * SCALE, hy: 1.5 * SCALE, hz: (shedL * 0.5 + 0.1) * SCALE },
    // Barn-to-Silo Connector Tunnel
    { kind: 'box', lx: 1.48 * SCALE, ly: 1.45 * SCALE, lz: -1.25 * SCALE, ry: 0, hx: 0.85 * SCALE, hy: 1.45 * SCALE, hz: 0.95 * SCALE },
    // Galvanized Grain Silo cylinder
    { kind: 'cylinder', lx: sx * SCALE, ly: 4.5 * SCALE, lz: sz * SCALE, ry: 0, hx: (siloR + 0.25) * SCALE, hy: 4.5 * SCALE, hz: (siloR + 0.25) * SCALE },
    // Windmill tower base
    { kind: 'box', lx: wx * SCALE, ly: 3.0 * SCALE, lz: wz * SCALE, ry: 0, hx: 0.72 * SCALE, hy: 3.0 * SCALE, hz: 0.72 * SCALE },
    // Galvanized Water Trough
    { kind: 'box', lx: 3.25 * SCALE, ly: 0.35 * SCALE, lz: 3.05 * SCALE, ry: -0.35, hx: 0.88 * SCALE, hy: 0.35 * SCALE, hz: 0.48 * SCALE },
  ];

  return {
    parts,
    rotorGeo,
    rotorMat: galvMat,
    rotorOffset: new THREE.Vector3(rx * SCALE, headY * SCALE, rz * SCALE),
    rotorYaw: hyaw,
    colliders,
  };
}

// =====================================================================
// 4B. ROADSIDE STEPPE OUTPOST & WOODEN WATER TOWER
//     (from MODELLO_EMPORIO_E_TORRE_ACQUA.html — spawns rarely along roads)
// =====================================================================
function createOutpostTextures() {
  const S = 256;
  const mk = (c: HTMLCanvasElement, srgb: boolean, rx = 1, ry = 1) => {
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(rx, ry);
    registerManagedTexture(t, srgb ? 'diff' : 'detail');
    return t;
  };

  const makeClapboard = (seed: number, hue0: number, sat0: number, lum0: number, planks: number, horiz: boolean, dust: boolean) => {
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const ctx = c.getContext('2d')!;
    const b = document.createElement('canvas');
    b.width = b.height = S;
    const bCtx = b.getContext('2d')!;
    const rand = createPRNG(seed);
    const step = S / planks;

    for (let i = 0; i < planks; i++) {
      const p0 = i * step;
      const hue = hue0 + (rand() - 0.5) * 6;
      const sat = Math.max(8, sat0 + (rand() - 0.5) * 12);
      const lum = Math.max(18, Math.min(72, lum0 + (rand() - 0.5) * 9));
      if (horiz) {
        const g = ctx.createLinearGradient(0, p0, 0, p0 + step);
        g.addColorStop(0, `hsl(${hue},${sat}%,${lum + 4}%)`);
        g.addColorStop(0.84, `hsl(${hue},${sat}%,${lum - 2}%)`);
        g.addColorStop(1, `hsl(${hue},${sat}%,${lum - 14}%)`);
        ctx.fillStyle = g;
        ctx.fillRect(0, p0, S, step);
        const bg = bCtx.createLinearGradient(0, p0, 0, p0 + step);
        bg.addColorStop(0, '#6e6e6e');
        bg.addColorStop(0.85, '#c8c8c8');
        bg.addColorStop(1, '#1e1e1e');
        bCtx.fillStyle = bg;
        bCtx.fillRect(0, p0, S, step);
      } else {
        ctx.fillStyle = `hsl(${hue},${sat}%,${lum}%)`;
        ctx.fillRect(p0, 0, step, S);
        const bVal = 148 + Math.floor((rand() - 0.5) * 26);
        bCtx.fillStyle = `rgb(${bVal},${bVal},${bVal})`;
        bCtx.fillRect(p0, 0, step, S);
      }
      for (let g = 0; g < 18; g++) {
        const off = rand() * step;
        const th = 0.6 + rand() * 1.1;
        const dark = rand() > 0.46;
        ctx.fillStyle = dark ? 'rgba(34,24,15,0.14)' : 'rgba(225,214,194,0.12)';
        bCtx.fillStyle = dark ? 'rgba(92,92,92,0.22)' : 'rgba(195,195,195,0.18)';
        if (horiz) {
          ctx.fillRect(0, p0 + off, S, th);
          bCtx.fillRect(0, p0 + off, S, th);
        } else {
          ctx.fillRect(p0 + off, 0, th, S);
          bCtx.fillRect(p0 + off, 0, th, S);
        }
      }
      ctx.fillStyle = 'rgba(24,16,10,0.75)';
      bCtx.fillStyle = '#181818';
      if (horiz) {
        ctx.fillRect(0, p0, S, 1.4);
        bCtx.fillRect(0, p0, S, 1.6);
      } else {
        ctx.fillRect(p0, 0, 1.4, S);
        bCtx.fillRect(p0, 0, 1.6, S);
      }
    }
    if (dust) {
      const dg = ctx.createLinearGradient(0, S * 0.68, 0, S);
      dg.addColorStop(0, 'rgba(138,114,78,0)');
      dg.addColorStop(1, 'rgba(138,114,78,0.28)');
      ctx.fillStyle = dg;
      ctx.fillRect(0, S * 0.68, S, S * 0.32);
    }
    return { map: c, bump: b };
  };

  // Fieldstone masonry
  const stC = document.createElement('canvas');
  stC.width = stC.height = S;
  const stCtx = stC.getContext('2d')!;
  const stB = document.createElement('canvas');
  stB.width = stB.height = S;
  const stBCtx = stB.getContext('2d')!;
  stCtx.fillStyle = '#5c5346';
  stCtx.fillRect(0, 0, S, S);
  stBCtx.fillStyle = '#282828';
  stBCtx.fillRect(0, 0, S, S);
  const sRand = createPRNG(6641);
  const rows = 9, rowH = S / rows;
  for (let r = 0; r < rows; r++) {
    let x = (r % 2) * -14;
    const y0 = r * rowH;
    while (x < S) {
      const w = 24 + sRand() * 22;
      const h = rowH - 2.5;
      stCtx.fillStyle = `hsl(${32 + (sRand() - 0.5) * 14},${14 + sRand() * 14}%,${42 + (sRand() - 0.5) * 18}%)`;
      stCtx.beginPath();
      stCtx.roundRect(x + 1, y0 + 1, w - 2, h, 3.5);
      stCtx.fill();
      const bLum = 155 + Math.floor((sRand() - 0.5) * 65);
      stBCtx.fillStyle = `rgb(${bLum},${bLum},${bLum})`;
      stBCtx.beginPath();
      stBCtx.roundRect(x + 1, y0 + 1, w - 2, h, 3.5);
      stBCtx.fill();
      x += w;
    }
  }

  // Corrugated rusted galvanized metal roof
  const rfC = document.createElement('canvas');
  rfC.width = rfC.height = S;
  const rfCtx = rfC.getContext('2d')!;
  const rfB = document.createElement('canvas');
  rfB.width = rfB.height = S;
  const rfBCtx = rfB.getContext('2d')!;
  const rRand = createPRNG(8821);
  const waves = 24, wStep = S / waves;
  for (let i = 0; i < waves; i++) {
    const x0 = i * wStep;
    const g = rfCtx.createLinearGradient(x0, 0, x0 + wStep, 0);
    g.addColorStop(0, '#6a727a');
    g.addColorStop(0.28, '#aeb6bf');
    g.addColorStop(0.55, '#89919a');
    g.addColorStop(0.85, '#5d656d');
    g.addColorStop(1, '#6a727a');
    rfCtx.fillStyle = g;
    rfCtx.fillRect(x0, 0, wStep, S);
    const bg = rfBCtx.createLinearGradient(x0, 0, x0 + wStep, 0);
    bg.addColorStop(0, '#303030');
    bg.addColorStop(0.32, '#f2f2f2');
    bg.addColorStop(0.75, '#484848');
    bg.addColorStop(1, '#303030');
    rfBCtx.fillStyle = bg;
    rfBCtx.fillRect(x0, 0, wStep, S);
  }
  for (let s = 0; s < 90; s++) {
    rfCtx.fillStyle = rRand() > 0.35 ? 'rgba(134,68,34,0.22)' : 'rgba(218,224,232,0.12)';
    rfCtx.fillRect(rRand() * S, rRand() * S, 1 + rRand() * 2.5, 10 + rRand() * 42);
  }

  // Vintage painted "OUTPOST 04" signboard (kept at 512x128 for razor-sharp lettering!)
  const sgC = document.createElement('canvas');
  sgC.width = 512;
  sgC.height = 128;
  const sgCtx = sgC.getContext('2d')!;
  const sgRand = createPRNG(4040);
  for (let i = 0; i < 4; i++) {
    sgCtx.fillStyle = `hsl(34,26%,${68 + (sgRand() - 0.5) * 6}%)`;
    sgCtx.fillRect(0, i * 32, 512, 32);
    sgCtx.fillStyle = 'rgba(42,28,18,0.45)';
    sgCtx.fillRect(0, i * 32, 512, 1.5);
  }
  sgCtx.strokeStyle = 'rgba(54,34,22,0.78)';
  sgCtx.lineWidth = 4;
  sgCtx.strokeRect(11, 9, 490, 110);
  sgCtx.fillStyle = 'rgba(46,28,18,0.86)';
  sgCtx.font = 'bold 46px Georgia, "Times New Roman", serif';
  sgCtx.textAlign = 'center';
  sgCtx.textBaseline = 'middle';
  sgCtx.fillText('OUTPOST  04', 256, 67);
  for (let e = 0; e < 220; e++) {
    sgCtx.fillStyle = 'rgba(196,182,156,0.34)';
    sgCtx.fillRect(sgRand() * 512, sgRand() * 128, 1.5 + sgRand() * 5, 1 + sgRand() * 2);
  }

  const clap = makeClapboard(2048, 30, 24, 43, 14, true, true);
  const timb = makeClapboard(5119, 27, 28, 33, 8, false, false);
  const redw = makeClapboard(7301, 22, 34, 36, 22, false, false);

  return {
    sidingMap: mk(clap.map, true, 2.2, 1.4),
    sidingBump: mk(clap.bump, false, 2.2, 1.4),
    timberMap: mk(timb.map, true, 1, 1),
    timberBump: mk(timb.bump, false, 1, 1),
    redwoodMap: mk(redw.map, true, 2.4, 1),
    redwoodBump: mk(redw.bump, false, 2.4, 1),
    stoneMap: mk(stC, true, 2.5, 1.2),
    stoneBump: mk(stB, false, 2.5, 1.2),
    roofMap: mk(rfC, true, 3.0, 2.0),
    roofBump: mk(rfB, false, 3.0, 2.0),
    signMap: mk(sgC, true, 1, 1),
  };
}

export function buildOutpostAssets(wrapFog: (m: THREE.MeshStandardMaterial) => THREE.MeshStandardMaterial) {
  const tex = createOutpostTextures();
  const SCALE = 1.24; // Real-world roadside proportions (~7.7m emporium + ~10.4m water tower!)

  const sidingMat = wrapFog(new THREE.MeshStandardMaterial({ name: 'outpostSiding', map: tex.sidingMap, bumpMap: tex.sidingBump, bumpScale: 0.028, roughness: 0.86, metalness: 0.02 }));
  const timberMat = wrapFog(new THREE.MeshStandardMaterial({ name: 'outpostTimber', map: tex.timberMap, bumpMap: tex.timberBump, bumpScale: 0.024, roughness: 0.85, metalness: 0.02 }));
  const redwoodMat = wrapFog(new THREE.MeshStandardMaterial({ name: 'outpostRedwood', map: tex.redwoodMap, bumpMap: tex.redwoodBump, bumpScale: 0.026, roughness: 0.82, metalness: 0.03 }));
  const stoneMat = wrapFog(new THREE.MeshStandardMaterial({ name: 'outpostStone', map: tex.stoneMap, bumpMap: tex.stoneBump, bumpScale: 0.035, roughness: 0.92, metalness: 0.02 }));
  const roofMat = wrapFog(new THREE.MeshStandardMaterial({ name: 'outpostRoof', map: tex.roofMap, bumpMap: tex.roofBump, bumpScale: 0.028, roughness: 0.52, metalness: 0.76 }));
  // Batched vertex-colored iron/drum material (replaces 4 separate metal/drum materials -> 6 fewer main+shadow draw calls!)
  const metalPropMat = wrapFog(new THREE.MeshStandardMaterial({ name: 'outpostMetal', color: 0xffffff, roughness: 0.58, metalness: 0.64, vertexColors: true }));
  const colRust = new THREE.Color(0x3b2a22);
  const colDarkIron = new THREE.Color(0x222428);
  const colDrumRed = new THREE.Color(0x8c2d23);
  const colDrumOchre = new THREE.Color(0xb37c2d);

  const windowGlowMat = wrapFog(new THREE.MeshStandardMaterial({ name: 'outpostGlass', color: 0x6f5b42, emissive: 0xffa63e, emissiveIntensity: 0.58, roughness: 0.16, metalness: 0.25 }));
  const lanternGlowMat = wrapFog(new THREE.MeshStandardMaterial({ name: 'outpostLantern', color: 0xfff5d6, emissive: 0xff9d2e, emissiveIntensity: 2.2, roughness: 0.15 }));
  const signMat = wrapFog(new THREE.MeshStandardMaterial({ name: 'outpostSign', map: tex.signMap, bumpMap: tex.timberBump, bumpScale: 0.012, roughness: 0.82, metalness: 0.02 }));
  const crateMat = wrapFog(new THREE.MeshStandardMaterial({ name: 'outpostCrate', color: 0xa68254, bumpMap: tex.timberBump, bumpScale: 0.016, roughness: 0.84, metalness: 0.02 }));

  const buckets = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const push = (mat: THREE.Material, g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, vc?: THREE.Color) => {
    let arr = buckets.get(mat);
    if (!arr) { arr = []; buckets.set(mat, arr); }
    arr.push(bakeGeo(g, x * SCALE, y * SCALE, z * SCALE, rx, ry, rz, sx * SCALE, sy * SCALE, sz * SCALE, true, vc));
  };
  const pushRust = (g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) => push(metalPropMat, g, x, y, z, rx, ry, rz, 1, 1, 1, colRust);
  const pushIron = (g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) => push(metalPropMat, g, x, y, z, rx, ry, rz, 1, 1, 1, colDarkIron);

  // --- A. STEPPE OUTPOST EMPORIUM (shifted by ox=-1.35, oz=-0.55) ---
  const ox = -1.35, oz = -0.55;
  const cabW = 6.2, cabD = 4.6, deckY = 0.44, wallTopY = 3.42, ridgeY = 4.78, porchD = 2.05;
  const wallH = wallTopY - deckY;
  const porchFrontZ = cabD * 0.5 + porchD - 0.14;
  const porchRoofY = 2.86;
  const frontZ = cabD * 0.5 - 0.09;

  // Stone foundation + veranda piers
  push(stoneMat, new THREE.BoxGeometry(cabW + 0.18, deckY + 0.08, cabD + 0.18), ox, deckY * 0.5 - 0.04, oz);
  for (const px of [-2.95, -1.0, 1.0, 2.95]) {
    push(stoneMat, new THREE.BoxGeometry(0.32, deckY + 0.06, 0.32), ox + px, deckY * 0.5 - 0.03, oz + cabD * 0.5 + porchD - 0.16);
  }

  // Veranda timber deck + framing + front stairs
  push(timberMat, new THREE.BoxGeometry(cabW + 0.28, 0.12, porchD), ox, deckY - 0.03, oz + cabD * 0.5 + porchD * 0.5);
  push(timberMat, new THREE.BoxGeometry(1.95, 0.06, 0.34), ox, deckY * 0.52, oz + cabD * 0.5 + porchD + 0.18);
  for (const sx of [-0.88, 0.88]) {
    push(timberMat, new THREE.BoxGeometry(0.08, deckY * 0.58, 0.44), ox + sx, deckY * 0.26, oz + cabD * 0.5 + porchD + 0.14, -0.45);
  }

  // 4 Veranda posts + iron bases + knee braces + top beam + side rails + hitching rail
  const postXs = [-2.98, -1.06, 1.06, 2.98];
  const pH = porchRoofY - deckY;
  for (let idx = 0; idx < postXs.length; idx++) {
    const px = postXs[idx]!;
    push(timberMat, new THREE.BoxGeometry(0.15, pH, 0.15), ox + px, deckY + pH * 0.5, oz + porchFrontZ);
    pushIron(new THREE.BoxGeometry(0.18, 0.06, 0.18), ox + px, deckY + 0.04, oz + porchFrontZ);
    for (const dir of [-1, 1]) {
      if ((idx === 0 && dir < 0) || (idx === 3 && dir > 0)) continue;
      push(timberMat, new THREE.BoxGeometry(0.46, 0.09, 0.09), ox + px + dir * 0.18, porchRoofY - 0.22, oz + porchFrontZ, 0, 0, dir * 0.78);
    }
  }
  push(timberMat, new THREE.BoxGeometry(cabW + 0.24, 0.16, 0.16), ox, porchRoofY, oz + porchFrontZ);
  for (const sx of [-2.98, 2.98]) {
    push(timberMat, new THREE.BoxGeometry(0.10, 0.08, porchD - 0.22), ox + sx, deckY + 0.86, oz + cabD * 0.5 + porchD * 0.5 - 0.05);
    push(timberMat, new THREE.BoxGeometry(0.08, 0.07, porchD - 0.22), ox + sx, deckY + 0.44, oz + cabD * 0.5 + porchD * 0.5 - 0.05);
  }
  push(timberMat, new THREE.CylinderGeometry(0.042, 0.042, 1.96, 8), ox + 2.02, deckY + 0.86, oz + porchFrontZ, 0, 0, Math.PI * 0.5);

  // Main clapboard cabin box + corner trim + front/rear triangular gable ends
  push(sidingMat, new THREE.BoxGeometry(cabW, wallH, cabD), ox, deckY + wallH * 0.5, oz);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      push(timberMat, new THREE.BoxGeometry(0.16, wallH + 0.04, 0.22), ox + sx * (cabW * 0.5 - 0.04), deckY + wallH * 0.5, oz + sz * (cabD * 0.5 - 0.06));
    }
  }
  const gableShape = new THREE.Shape();
  gableShape.moveTo(-cabW * 0.5, wallTopY - 0.02);
  gableShape.lineTo(cabW * 0.5, wallTopY - 0.02);
  gableShape.lineTo(0, ridgeY);
  gableShape.closePath();
  for (const endSign of [-1, 1]) {
    const gg = new THREE.ExtrudeGeometry(gableShape, { depth: 0.16, bevelEnabled: false });
    gg.translate(0, 0, -0.08);
    const gp = gg.getAttribute('position'), gu = gg.getAttribute('uv');
    for (let i = 0; i < gp.count; i++) gu.setXY(i, (gp.getX(i) + cabW * 0.5) / 2.6, gp.getY(i) / 2.2);
    push(sidingMat, gg, ox, 0, oz + endSign * (cabD * 0.5 - 0.09));
  }

  // Front paneled door + transom window + warm storefront windows with louvered shutters
  const doorW = 1.06, doorH = 2.16;
  push(timberMat, new THREE.BoxGeometry(doorW + 0.22, doorH + 0.44, 0.22), ox, deckY + (doorH + 0.40) * 0.5, oz + frontZ + 0.04);
  push(windowGlowMat, new THREE.BoxGeometry(doorW - 0.16, 0.28, 0.24), ox, deckY + doorH + 0.19, oz + frontZ + 0.05);
  push(windowGlowMat, new THREE.BoxGeometry(doorW - 0.30, doorH * 0.44, 0.24), ox, deckY + doorH * 0.72, oz + frontZ + 0.05);
  pushIron(new THREE.OctahedronGeometry(0.038, 0), ox + doorW * 0.36, deckY + doorH * 0.48, oz + frontZ + 0.17);

  const addOutpostWindow = (wx: number, wy: number, wz: number, ry: number, w: number, h: number, shutters: boolean) => {
    const cs = Math.cos(ry), sn = Math.sin(ry);
    const put = (mat: THREE.Material, g: THREE.BufferGeometry, lx: number, ly: number, lz: number) => {
      push(mat, g, wx + lx * cs + lz * sn, wy + ly, wz - lx * sn + lz * cs, 0, ry, 0);
    };
    put(timberMat, new THREE.BoxGeometry(w + 0.18, h + 0.18, 0.16), 0, 0, 0);
    put(timberMat, new THREE.BoxGeometry(w + 0.28, 0.09, 0.28), 0, -h * 0.5 - 0.04, 0.04);
    put(windowGlowMat, new THREE.BoxGeometry(w, h, 0.18), 0, 0, 0.01);
    put(timberMat, new THREE.BoxGeometry(0.036, h + 0.02, 0.20), -w * 0.17, 0, 0.02);
    put(timberMat, new THREE.BoxGeometry(0.036, h + 0.02, 0.20), w * 0.17, 0, 0.02);
    put(timberMat, new THREE.BoxGeometry(w + 0.02, 0.036, 0.20), 0, 0, 0.02);
    if (shutters) {
      const shW = 0.34;
      for (const side of [-1, 1]) {
        put(timberMat, new THREE.BoxGeometry(shW, h, 0.05), side * (w * 0.5 + shW * 0.5 + 0.10), 0, 0.09);
        put(crateMat, new THREE.BoxGeometry(shW - 0.08, h - 0.14, 0.06), side * (w * 0.5 + shW * 0.5 + 0.10), 0, 0.095);
      }
    }
  };
  addOutpostWindow(ox - 1.84, deckY + 1.45, oz + frontZ + 0.06, 0, 1.52, 1.34, true);
  addOutpostWindow(ox + 1.84, deckY + 1.45, oz + frontZ + 0.06, 0, 1.52, 1.34, true);
  addOutpostWindow(ox + cabW * 0.5 + 0.02, deckY + 1.55, oz + 0.55, Math.PI * 0.5, 0.96, 1.08, true);
  addOutpostWindow(ox - cabW * 0.5 - 0.02, deckY + 1.55, oz + 0.85, -Math.PI * 0.5, 0.88, 1.02, false);

  // External Steppe Stone Chimney (-X side)
  const chimX = ox - cabW * 0.5 - 0.26, chimZ = oz - 0.65;
  push(stoneMat, new THREE.BoxGeometry(0.76, 2.35, 1.18), chimX, 1.16, chimZ);
  push(stoneMat, new THREE.BoxGeometry(0.64, 1.65, 0.94), chimX + 0.05, 3.12, chimZ);
  push(stoneMat, new THREE.BoxGeometry(0.56, 1.75, 0.82), chimX + 0.08, 4.78, chimZ);
  push(stoneMat, new THREE.BoxGeometry(0.68, 0.12, 0.94), chimX + 0.08, 5.70, chimZ);
  pushRust(new THREE.CylinderGeometry(0.14, 0.15, 0.42, 8), chimX + 0.08, 5.95, chimZ);
  pushRust(new THREE.ConeGeometry(0.24, 0.12, 8), chimX + 0.08, 6.24, chimZ);

  // Corrugated Rusted Gable Roof + Exposed Rafter Tails + Ridge Cap + "OUTPOST 04" Signboard
  const roofStartZ = -cabD * 0.5 - 0.38;
  const roofEndZ = porchFrontZ + 0.34;
  const roofTotalL = roofEndZ - roofStartZ;
  const roofMidZ = oz + (roofStartZ + roofEndZ) * 0.5;
  const halfSpanX = cabW * 0.5 + 0.44;
  const riseY = ridgeY - (wallTopY - 0.18);
  const pitchAngle = Math.atan2(riseY, halfSpanX);
  const slopeLen = Math.hypot(halfSpanX, riseY) + 0.08;
  const slopeMidX = halfSpanX * 0.5;
  const slopeMidY = (ridgeY + (wallTopY - 0.18)) * 0.5;

  for (const side of [-1, 1]) {
    push(roofMat, new THREE.BoxGeometry(slopeLen, 0.09, roofTotalL), ox + side * slopeMidX, slopeMidY + 0.05, roofMidZ, 0, 0, -side * pitchAngle);
    push(timberMat, new THREE.BoxGeometry(slopeLen - 0.06, 0.045, roofTotalL - 0.06), ox + side * slopeMidX, slopeMidY - 0.01, roofMidZ, 0, 0, -side * pitchAngle);
    for (let rz = roofStartZ + 0.35; rz <= roofEndZ - 0.35; rz += 0.95) {
      push(timberMat, new THREE.BoxGeometry(0.46, 0.10, 0.075), ox + side * (cabW * 0.5 + 0.18), wallTopY - 0.14, oz + rz, 0, 0, -side * pitchAngle);
    }
  }
  push(roofMat, new THREE.BoxGeometry(0.32, 0.10, roofTotalL + 0.06), ox, ridgeY + 0.10, roofMidZ);

  // "OUTPOST 04" wooden signboard above veranda
  const sy = porchRoofY + 0.48, sz = oz + porchFrontZ + 0.02;
  push(signMat, new THREE.BoxGeometry(3.45, 0.78, 0.10), ox, sy, sz);
  push(timberMat, new THREE.BoxGeometry(3.62, 0.11, 0.15), ox, sy + 0.42, sz);
  push(timberMat, new THREE.BoxGeometry(3.62, 0.10, 0.15), ox, sy - 0.41, sz);
  for (const sx of [-1.76, 1.76]) push(timberMat, new THREE.BoxGeometry(0.12, 0.94, 0.15), ox + sx, sy, sz);

  // Hanging kerosene porch lantern + supply crates + oak barrel + fuel drums
  const lx = ox - 0.78, lz = oz + porchFrontZ - 0.12;
  pushIron(new THREE.BoxGeometry(0.022, 0.34, 0.022), lx, porchRoofY - 0.22, lz);
  pushRust(new THREE.ConeGeometry(0.13, 0.09, 8), lx, porchRoofY - 0.40, lz);
  push(lanternGlowMat, new THREE.CylinderGeometry(0.085, 0.075, 0.18, 8), lx, porchRoofY - 0.52, lz);
  pushRust(new THREE.CylinderGeometry(0.095, 0.105, 0.05, 8), lx, porchRoofY - 0.63, lz);

  for (const [cx, cy, cz, cw, ch, cd, cry] of [
    [-2.35, deckY + 0.02, cabD * 0.5 + 0.52, 0.72, 0.52, 0.58, 0.08],
    [-1.55, deckY + 0.02, cabD * 0.5 + 0.48, 0.64, 0.46, 0.54, -0.05],
    [-2.28, deckY + 0.54, cabD * 0.5 + 0.50, 0.54, 0.42, 0.46, -0.18],
  ] as const) {
    push(crateMat, new THREE.BoxGeometry(cw, ch, cd), ox + cx, cy + ch * 0.5, oz + cz, 0, cry, 0);
  }
  push(timberMat, new THREE.CylinderGeometry(0.27, 0.26, 0.78, 10), ox + 2.42, deckY + 0.41, oz + cabD * 0.5 + 0.55);
  for (const [dx, dz, col] of [[3.65, 2.35, colDrumRed], [3.75, 1.68, colDrumOchre]] as const) {
    push(metalPropMat, new THREE.CylinderGeometry(0.28, 0.28, 0.86, 12), ox + dx, 0.43, oz + dz, 0, 0, 0, 1, 1, 1, col);
    pushIron(new THREE.TorusGeometry(0.286, 0.014, 4, 12), ox + dx, 0.29, oz + dz, Math.PI * 0.5);
    pushIron(new THREE.TorusGeometry(0.286, 0.014, 4, 12), ox + dx, 0.57, oz + dz, Math.PI * 0.5);
  }

  // --- B. WOODEN WATER TOWER (tx = 4.15, tz = -1.65) ---
  const tx = 4.15, tz = -1.65;
  const legBase = 1.32, legTop = 0.96, platformY = 4.35, tankR = 1.34, tankH = 2.65;

  // Stone foundation plinths + angled timber lattice legs + central pillar + X-bracing
  for (const [sx, sz] of [[1, 1], [1, -1], [-1, -1], [-1, 1]] as const) {
    push(stoneMat, new THREE.BoxGeometry(0.46, 0.48, 0.46), tx + sx * legBase, 0.18, tz + sz * legBase);
    const pBot = new THREE.Vector3(tx + sx * legBase, 0.36, tz + sz * legBase);
    const pTop = new THREE.Vector3(tx + sx * legTop, platformY, tz + sz * legTop);
    const dir = pTop.clone().sub(pBot);
    const mid = pBot.clone().add(pTop).multiplyScalar(0.5);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
    const e = new THREE.Euler().setFromQuaternion(q);
    push(timberMat, new THREE.BoxGeometry(0.18, dir.length(), 0.18), mid.x, mid.y, mid.z, e.x, e.y, e.z);
  }
  push(stoneMat, new THREE.BoxGeometry(0.52, 0.48, 0.52), tx, 0.18, tz);
  push(timberMat, new THREE.BoxGeometry(0.20, platformY - 0.36, 0.20), tx, (platformY + 0.36) * 0.5, tz);

  const bayLevels = [0.40, 2.32, platformY - 0.16];
  for (let l = 0; l < 2; l++) {
    const y0 = bayLevels[l]!, y1 = bayLevels[l + 1]!;
    const s0 = THREE.MathUtils.lerp(legBase, legTop, (y0 - 0.36) / (platformY - 0.36));
    const s1 = THREE.MathUtils.lerp(legBase, legTop, (y1 - 0.36) / (platformY - 0.36));
    push(timberMat, new THREE.BoxGeometry(s1 * 2 + 0.16, 0.14, 0.14), tx, y1, tz + s1);
    push(timberMat, new THREE.BoxGeometry(s1 * 2 + 0.16, 0.14, 0.14), tx, y1, tz - s1);
    push(timberMat, new THREE.BoxGeometry(0.14, 0.14, s1 * 2 + 0.16), tx + s1, y1, tz);
    push(timberMat, new THREE.BoxGeometry(0.14, 0.14, s1 * 2 + 0.16), tx - s1, y1, tz);

    const diagSpan = Math.hypot(s0 + s1, y1 - y0);
    const tilt = Math.atan2(s0 + s1, y1 - y0);
    const midS = (s0 + s1) * 0.5, midY = (y0 + y1) * 0.5;
    for (const face of [-1, 1]) {
      push(timberMat, new THREE.BoxGeometry(0.08, diagSpan, 0.08), tx, midY, tz + face * midS, 0, 0, tilt);
      push(timberMat, new THREE.BoxGeometry(0.08, diagSpan, 0.08), tx, midY, tz + face * midS, 0, 0, -tilt);
      push(timberMat, new THREE.BoxGeometry(0.08, diagSpan, 0.08), tx + face * midS, midY, tz, tilt, 0, 0);
      push(timberMat, new THREE.BoxGeometry(0.08, diagSpan, 0.08), tx + face * midS, midY, tz, -tilt, 0, 0);
    }
  }

  // Timber deck + Cylindrical redwood stave tank + 7 iron tension hoops + conical metal roof + vent finial
  const tankBaseY = platformY + 0.16;
  const tankTopY = tankBaseY + tankH;
  push(timberMat, new THREE.CylinderGeometry(tankR + 0.36, tankR + 0.36, 0.16, 16), tx, platformY + 0.08, tz);
  push(redwoodMat, new THREE.CylinderGeometry(tankR, tankR * 1.015, tankH, 18, 1), tx, tankBaseY + tankH * 0.5, tz);
  for (const f of [0.06, 0.18, 0.32, 0.48, 0.65, 0.82, 0.95]) {
    const hy = tankBaseY + f * tankH;
    const hr = THREE.MathUtils.lerp(tankR * 1.015, tankR, f) + 0.016;
    pushRust(new THREE.TorusGeometry(hr, 0.018, 4, 18), tx, hy, tz, Math.PI * 0.5);
  }
  push(roofMat, new THREE.ConeGeometry(tankR + 0.24, 1.08, 18), tx, tankTopY + 0.52, tz);
  pushRust(new THREE.CylinderGeometry(0.12, 0.14, 0.22, 8), tx, tankTopY + 1.12, tz);
  pushRust(new THREE.ConeGeometry(0.20, 0.14, 8), tx, tankTopY + 1.28, tz);

  // Side timber ladder + articulated water delivery spout & counterweight
  const ladBotX = tx + legBase + 0.24, ladTopX = tx + tankR + 0.28, ladTopY = platformY + 0.65;
  const ladDir = new THREE.Vector3(ladTopX - ladBotX, ladTopY, 0);
  const ladQ = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), ladDir.clone().normalize());
  const ladE = new THREE.Euler().setFromQuaternion(ladQ);
  for (const lzOff of [-0.20, 0.20]) {
    push(timberMat, new THREE.BoxGeometry(0.06, ladDir.length(), 0.09), (ladBotX + ladTopX) * 0.5, ladTopY * 0.5, tz + lzOff, ladE.x, ladE.y, ladE.z);
  }
  for (let r = 1; r <= 12; r++) {
    const t = r / 13;
    push(timberMat, new THREE.BoxGeometry(0.032, 0.032, 0.42), THREE.MathUtils.lerp(ladBotX, ladTopX, t), t * ladTopY, tz);
  }
  const spZ = tz + tankR - 0.15;
  pushIron(new THREE.CylinderGeometry(0.11, 0.11, 0.48, 8), tx, platformY - 0.15, spZ + 0.20, Math.PI * 0.5);
  pushRust(new THREE.CylinderGeometry(0.095, 0.12, 1.48, 8), tx, platformY - 0.50, spZ + 1.02, 1.08);
  pushIron(new THREE.BoxGeometry(0.026, 1.15, 0.026), tx, platformY + 0.20, spZ + 0.72, -0.62);
  pushIron(new THREE.IcosahedronGeometry(0.12, 0), tx, platformY + 0.63, spZ + 0.28);

  const NO_SHADOW_OUTPOST = new Set<THREE.Material>([windowGlowMat, lanternGlowMat, signMat, crateMat]);
  const parts: BatchedPart[] = [];
  for (const [mat, geos] of buckets) {
    parts.push({ geo: mergeSafe(geos), mat, castShadow: !NO_SHADOW_OUTPOST.has(mat) });
  }

  // Compound tangible Rapier3D physics colliders (scaled by SCALE!)
  const colliders: SolidColliderTemplate[] = [
    // Main Emporium cabin + front veranda hull
    { kind: 'box', lx: ox * SCALE, ly: 2.35 * SCALE, lz: (oz + porchD * 0.45) * SCALE, ry: 0, hx: (cabW * 0.5 + 0.18) * SCALE, hy: 2.35 * SCALE, hz: ((cabD + porchD) * 0.5 + 0.08) * SCALE },
    // External Stone Chimney
    { kind: 'box', lx: chimX * SCALE, ly: 2.4 * SCALE, lz: chimZ * SCALE, ry: 0, hx: 0.45 * SCALE, hy: 2.4 * SCALE, hz: 0.65 * SCALE },
    // Right-side fuel drums
    { kind: 'box', lx: (ox + 3.70) * SCALE, ly: 0.45 * SCALE, lz: (oz + 2.02) * SCALE, ry: 0, hx: 0.42 * SCALE, hy: 0.45 * SCALE, hz: 0.65 * SCALE },
    // Wooden Water Tower lattice & tank
    { kind: 'box', lx: tx * SCALE, ly: 3.8 * SCALE, lz: tz * SCALE, ry: 0, hx: (legBase + 0.26) * SCALE, hy: 3.8 * SCALE, hz: (legBase + 0.26) * SCALE },
  ];

  return { parts, colliders };
}

// =====================================================================
// 5. SCULPTED 3D SUNFLOWER ATLAS + GEOMETRY (from MODELLO_GIRASOLE.html)
//    Single-draw-call GPU-instanced botanical sunflower (trampled by truck!)
// =====================================================================
export function createSunflowerBotanicalAtlas(): THREE.CanvasTexture {
  // 512x512 2x2 Quadrant Atlas:
  // Q0 (0..0.5, 0..0.5): Fibrous hairy green stem
  // Q1 (0.5..1, 0..0.5): Veined cordate green leaf
  // Q2 (0..0.5, 0.5..1): Golden striated ligulate petals
  // Q3 (0.5..1, 0.5..1): Dark brown + golden pollen Fibonacci seed disk
  const S = 512, H = 256;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d')!;
  const rand = createPRNG(5123);

  // Q0 (top-left in canvas = v 0.5..1 in GL, let's keep standard canvas y-flip in mind:
  // Canvas y=0..256 -> UV.y = 0.5..1.0; Canvas y=256..512 -> UV.y = 0.0..0.5!)

  // Bottom-Left (UV x: 0..0.5, y: 0..0.5 -> Canvas x: 0..256, y: 256..512): STEM & CALYX (rich botanical forest green)
  ctx.fillStyle = '#335820';
  ctx.fillRect(0, H, H, H);
  for (let i = 0; i < 180; i++) {
    ctx.fillStyle = rand() > 0.45 ? 'rgba(112,154,68,0.20)' : 'rgba(26,48,14,0.24)';
    ctx.fillRect(rand() * H, H, 1.5, H);
  }

  // Bottom-Right (UV x: 0.5..1, y: 0..0.5 -> Canvas x: 256..512, y: 256..512): VEINED LEAF
  const lg = ctx.createLinearGradient(H, S, H, H);
  lg.addColorStop(0, '#2c541d');
  lg.addColorStop(0.55, '#3b6b26');
  lg.addColorStop(1, '#528634');
  ctx.fillStyle = lg;
  ctx.fillRect(H, H, H, H);
  const lcx = H + H * 0.5;
  ctx.strokeStyle = 'rgba(165,202,102,0.68)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(lcx, S);
  ctx.lineTo(lcx, H + 8);
  ctx.stroke();
  for (let i = 0; i < 10; i++) {
    const t = (i + 0.5) / 11;
    const sy = S - t * (H * 0.9);
    const rx = H * 0.44 * Math.sin(t * Math.PI * 0.88 + 0.2);
    for (const s of [-1, 1]) {
      ctx.lineWidth = Math.max(1.2, (1 - t * 0.6) * 2.8);
      ctx.beginPath();
      ctx.moveTo(lcx, sy);
      ctx.quadraticCurveTo(lcx + s * rx * 0.5, sy - 8, lcx + s * rx, sy - 34);
      ctx.stroke();
    }
  }

  // Top-Left (UV x: 0..0.5, y: 0.5..1 -> Canvas x: 0..256, y: 0..256): GOLDEN PETALS
  const pg = ctx.createLinearGradient(0, H, 0, 0);
  pg.addColorStop(0.0, '#c86a08');
  pg.addColorStop(0.24, '#f2a40c');
  pg.addColorStop(0.65, '#ffcf18');
  pg.addColorStop(1.0, '#ffe852');
  ctx.fillStyle = pg;
  ctx.fillRect(0, 0, H, H);
  for (let i = 0; i < 90; i++) {
    ctx.fillStyle = rand() > 0.5 ? 'rgba(255,248,185,0.2)' : 'rgba(185,95,5,0.14)';
    ctx.fillRect(rand() * H, 0, 1.8, H);
  }

  // Top-Right (UV x: 0.5..1, y: 0.5..1 -> Canvas x: 256..512, y: 0..256): FIBONACCI SEED DISK
  const dcx = H + H * 0.5, dcy = H * 0.5;
  const dg = ctx.createRadialGradient(dcx, dcy, 4, dcx, dcy, H * 0.5);
  dg.addColorStop(0, '#1e1108');
  dg.addColorStop(0.55, '#462b12');
  dg.addColorStop(0.84, '#b87a14');
  dg.addColorStop(1, '#6b4714');
  ctx.fillStyle = dg;
  ctx.fillRect(H, 0, H, H);
  for (let s = 0; s < 320; s++) {
    const f = s / 320;
    const r = Math.sqrt(f) * (H * 0.45);
    const th = s * 2.39996323;
    ctx.fillStyle = f < 0.62 ? 'rgba(24,13,6,0.72)' : 'rgba(235,178,42,0.78)';
    ctx.beginPath();
    ctx.arc(dcx + Math.cos(th) * r, dcy + Math.sin(th) * r, 2.2 + f * 1.4, 0, Math.PI * 2);
    ctx.fill();
  }

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  registerManagedTexture(t, 'diff');
  return t;
}

/**
 * Builds a single-draw-call sculpted 3D Sunflower plant geometry (from MODELLO_GIRASOLE.html):
 * Curved gooseneck stem + spiraling 3D heart-shaped cordate leaves + green receptacle +
 * dual staggered rings of sculpted 3D golden petals + domed Fibonacci seed disk!
 * Packed with aPart (height 0..1, partId: 0=stem, 0.4=leaf, 1.0=petal/head, phase) for wind & trampling shader!
 */
export function buildSculptedSunflowerGeometry(lod: 'hero' | 'far'): THREE.BufferGeometry {
  const rand = createPRNG(1200);
  const height = 1.65;
  const headR = 0.165;
  const faceYaw = 0.35;
  const nodAngle = 0.24; // slightly upturned so golden bloom shines clearly from all approach angles
  const dirFX = Math.sin(faceYaw), dirFZ = Math.cos(faceYaw);

  const pos: number[] = [], norm: number[] = [], uv: number[] = [], part: number[] = [];

  const pushGeo = (g: THREE.BufferGeometry, qx: number, qy: number, partId: number, phase: number) => {
    const ni = g.index ? g.toNonIndexed() : g;
    if (!ni.getAttribute('normal')) ni.computeVertexNormals();
    const p = ni.getAttribute('position');
    const n = ni.getAttribute('normal');
    const u = ni.getAttribute('uv');
    for (let i = 0; i < p.count; i++) {
      const px = p.getX(i), py = p.getY(i), pz = p.getZ(i);
      pos.push(px, py, pz);
      norm.push(n.getX(i), n.getY(i), n.getZ(i));
      const rawU = u ? THREE.MathUtils.clamp(u.getX(i), 0.02, 0.98) : 0.5;
      const rawV = u ? THREE.MathUtils.clamp(u.getY(i), 0.02, 0.98) : 0.5;
      uv.push(qx * 0.5 + rawU * 0.5, qy * 0.5 + rawV * 0.5);
      part.push(THREE.MathUtils.clamp(py / height, 0, 1.15), partId, phase);
    }
    if (ni !== g) ni.dispose();
    g.dispose();
  };

  // A. Gooseneck curved stem (Q0: qx=0, qy=0)
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, -0.02, 0),
    new THREE.Vector3(0.03, height * 0.35, -0.02),
    new THREE.Vector3(0.04, height * 0.72, 0.02),
    new THREE.Vector3(dirFX * 0.14, height, dirFZ * 0.14),
  ]);
  if (lod === 'hero') {
    const stemGeo = new THREE.TubeGeometry(curve, 4, 0.019, 3, false);
    pushGeo(stemGeo, 0, 0, 0.0, 0);
  } else {
    // Lean crossed stem planes for far LOD (4 tris!)
    for (let s = 0; s < 2; s++) {
      const sg = new THREE.PlaneGeometry(0.068, height, 1, 1);
      sg.translate(0, height * 0.5, 0);
      sg.rotateY(s * Math.PI * 0.5);
      pushGeo(sg, 0, 0, 0.0, 0);
    }
  }

  // B. Spiraling 3D Cordate (heart-shaped) Leaves (Q1: qx=1, qy=0)
  const leafCount = lod === 'hero' ? 4 : 2;
  const makeLeaf = (len: number, wid: number) => {
    const segU = lod === 'hero' ? 2 : 1, segV = lod === 'hero' ? 2 : 1;
    const lp: number[] = [], lu: number[] = [], li: number[] = [];
    for (let iv = 0; iv <= segV; iv++) {
      const v = Math.max(0, Math.min(1, iv / segV));
      const hw = wid * 0.5 * Math.sin(Math.pow(v, 0.44) * Math.PI);
      const fz = v * len;
      const ay = Math.sin(v * Math.PI * 0.72) * len * 0.15 - Math.pow(v, 1.8) * len * 0.38;
      for (let iu = 0; iu <= segU; iu++) {
        const un = (iu / segU) * 2 - 1;
        const au = Math.abs(un);
        const lobe = (1 - Math.min(1, v * 3.5)) * Math.sin(au * Math.PI) * len * 0.1;
        lp.push(un * hw, ay + au * wid * 0.08 * (1 - v * 0.4), fz - lobe);
        lu.push(un * 0.5 + 0.5, v);
      }
    }
    const st = segU + 1;
    for (let iv = 0; iv < segV; iv++) {
      for (let iu = 0; iu < segU; iu++) {
        const a = iv * st + iu, b = (iv + 1) * st + iu, c = (iv + 1) * st + iu + 1, d = iv * st + iu + 1;
        li.push(a, b, d, b, c, d);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(lp, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(lu, 2));
    g.setIndex(li);
    return g;
  };

  for (let n = 0; n < leafCount; n++) {
    const t = THREE.MathUtils.lerp(0.24, 0.76, n / Math.max(1, leafCount - 1));
    const nodePos = curve.getPointAt(t);
    const az = n * 2.39996 + 0.4;
    const sz = Math.sin(THREE.MathUtils.lerp(0.32, 0.88, n / Math.max(1, leafCount - 1)) * Math.PI);
    const lLen = 0.28 + sz * 0.16;
    const lg = makeLeaf(lLen, lLen * 0.82);
    _q.setFromEuler(new THREE.Euler(0.24, az, (rand() - 0.5) * 0.18, 'YXZ'));
    _m4.compose(nodePos.clone().add(new THREE.Vector3(Math.sin(az) * 0.05, 0.02, Math.cos(az) * 0.05)), _q, _vScl.set(1, 1, 1));
    lg.applyMatrix4(_m4);
    pushGeo(lg, 1, 0, 0.45, n * 1.2);
  }

  // C. 360° Flower Head: Sleek Green Receptacle + Sculpted Golden Petals + Domed Fibonacci Seed Disk!
  const headPos = curve.getPointAt(1.0);
  const headMat = new THREE.Matrix4().compose(
    headPos,
    new THREE.Quaternion().setFromEuler(new THREE.Euler(nodAngle, faceYaw, 0, 'YXZ')),
    new THREE.Vector3(1, 1, 1),
  );

  // Back green receptacle dome (Q0: sleek organic calyx — no oversized green bulge!)
  if (lod === 'hero') {
    const rec = new THREE.SphereGeometry(headR * 0.84, 6, 2, 0, Math.PI * 2, Math.PI * 0.5, Math.PI * 0.5);
    rec.rotateX(Math.PI * 0.5);
    rec.scale(1, 1, 0.26);
    rec.applyMatrix4(headMat);
    pushGeo(rec, 0, 0, 0.15, 0);
  } else {
    const recDisk = new THREE.CircleGeometry(headR * 0.80, 6);
    recDisk.rotateY(Math.PI);
    recDisk.translate(0, 0, -0.015);
    recDisk.applyMatrix4(headMat);
    pushGeo(recDisk, 0, 0, 0.15, 0);
  }

  // Front domed Fibonacci seed disk (Q3: qx=1, qy=1)
  const disk = new THREE.CircleGeometry(headR * 0.88, lod === 'hero' ? 8 : 6);
  disk.translate(0, 0, 0.016);
  disk.applyMatrix4(headMat);
  pushGeo(disk, 1, 1, 0.85, 0);

  // Sculpted 3D Golden Petals (Q2: qx=0, qy=1)
  if (lod === 'hero') {
    const pLen = headR * 1.16, pWid = headR * 0.35;
    const petalProto = new THREE.PlaneGeometry(pWid, pLen, 1, 2);
    petalProto.translate(0, pLen * 0.5, 0);
    const pp = petalProto.getAttribute('position');
    for (let i = 0; i < pp.count; i++) {
      const v = THREE.MathUtils.clamp(pp.getY(i) / pLen, 0, 1);
      const u = pp.getX(i) / (pWid * 0.5);
      const prof = Math.sin(Math.pow(v, 0.58) * Math.PI);
      pp.setX(i, u * pWid * 0.5 * prof);
      pp.setZ(i, Math.sin(v * Math.PI * 0.65) * pLen * 0.14 - Math.pow(v, 2.2) * pLen * 0.18 + Math.abs(u) * 0.008);
    }
    const rings = [
      { count: 10, zOff: 0.004, tilt: -0.06, sc: 1.0 },
      { count: 8, zOff: 0.011, tilt: 0.12, sc: 0.90 },
    ];
    for (let rIdx = 0; rIdx < rings.length; rIdx++) {
      const ring = rings[rIdx]!;
      for (let p = 0; p < ring.count; p++) {
        const ang = (p / ring.count) * Math.PI * 2 + rIdx * (Math.PI / ring.count);
        const pg = petalProto.clone();
        const lq = new THREE.Quaternion()
          .setFromAxisAngle(new THREE.Vector3(0, 0, 1), ang - Math.PI * 0.5)
          .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), ring.tilt));
        const lm = new THREE.Matrix4().compose(
          new THREE.Vector3(Math.cos(ang) * headR * 0.82, Math.sin(ang) * headR * 0.82, ring.zOff),
          lq,
          new THREE.Vector3(ring.sc, ring.sc, ring.sc),
        );
        pg.applyMatrix4(headMat.clone().multiply(lm));
        pushGeo(pg, 0, 1, 1.0, p * 0.4);
      }
    }
    petalProto.dispose();
  } else {
    // Ultra-lean Far LOD radiant golden petal star-ring (16 tris!)
    const ringGeo = new THREE.RingGeometry(headR * 0.78, headR * 2.02, 8, 1);
    const rp = ringGeo.getAttribute('position'), ru = ringGeo.getAttribute('uv');
    for (let i = 0; i < rp.count; i++) {
      const x = rp.getX(i), y = rp.getY(i);
      const r = Math.hypot(x, y);
      const outer = r > headR * 1.2 ? 1 : 0;
      const wave = outer ? 1 + 0.12 * Math.sin(Math.atan2(y, x) * 8) : 1;
      rp.setXYZ(i, x * wave, y * wave, outer ? -0.015 : 0.01);
      ru.setXY(i, 0.5, outer ? 0.92 : 0.08);
    }
    ringGeo.applyMatrix4(headMat);
    pushGeo(ringGeo, 0, 1, 1.0, 0);
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  out.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 3));
  return out;
}

/**
 * Builds the Sculpted Hero 3D Wheat Clump Geometry (from MODELLO_GRANO.html):
 * Curved tubular stems, arched tapering leaves, braided 3D kernel ears & delicate golden awns!
 * Strictly clamped Math.pow inputs guarantee zero NaN vertices and ~290 lean tris/clump!
 */
export function buildSculptedWheatClumpGeometry(): THREE.BufferGeometry {
  const rand = createPRNG(700);
  const pos: number[] = [], norm: number[] = [], uv: number[] = [], part: number[] = [];

  const pushRaw = (g: THREE.BufferGeometry, hMin: number, hMax: number, partId: number, phase: number) => {
    const ni = g.index ? g.toNonIndexed() : g;
    if (!ni.getAttribute('normal')) ni.computeVertexNormals();
    const p = ni.getAttribute('position');
    const n = ni.getAttribute('normal');
    const u = ni.getAttribute('uv');
    for (let i = 0; i < p.count; i++) {
      const px = p.getX(i), py = p.getY(i), pz = p.getZ(i);
      pos.push(px, py, pz);
      norm.push(n.getX(i), n.getY(i), n.getZ(i));
      uv.push(u ? u.getX(i) : 0.5, u ? u.getY(i) : 0.5);
      const hn = THREE.MathUtils.clamp((py - hMin) / Math.max(0.01, hMax - hMin), 0, 1.05);
      part.push(hn, partId, phase);
    }
    if (ni !== g) ni.dispose();
    g.dispose();
  };

  // 5 organically staggered sculpted stalks per hero clump (curved stem + arched leaf + slim braided 3D kernels + fine awns!)
  const up = new THREE.Vector3(0, 1, 0);
  const kernelProto = new THREE.TetrahedronGeometry(0.0105, 0);
  kernelProto.scale(0.92, 2.05, 0.78);
  const awnProto = new THREE.PlaneGeometry(0.0032, 0.088, 1, 1);
  awnProto.translate(0, 0.044, 0);

  for (let s = 0; s < 5; s++) {
    const a = s * 2.39996 + 0.25;
    const rad = 0.04 + Math.sqrt((s + 0.25) / 5) * 0.25;
    const bx = Math.cos(a) * rad, bz = Math.sin(a) * rad;
    const height = 0.84 + rand() * 0.28;
    const lean = 0.08 + rand() * 0.12;
    const droop = 0.06 + rand() * 0.08;
    const lx = Math.cos(a * 1.3), lz = Math.sin(a * 1.3);
    const phase = s * 1.26;

    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(bx, 0, bz),
      new THREE.Vector3(bx + lx * lean * 0.3, height * 0.35, bz + lz * lean * 0.3),
      new THREE.Vector3(bx + lx * lean * 0.8, height * 0.72, bz + lz * lean * 0.8),
      new THREE.Vector3(bx + lx * (lean + droop), height * 0.98, bz + lz * (lean + droop)),
    ]);

    // Curved slender tubular stem (18 tris)
    const stem = new THREE.TubeGeometry(curve, 3, 0.0068, 3, false);
    pushRaw(stem, 0, height, 0.0, phase);

    // Arched tapering side leaf emerging from mid-node
    const origin = curve.getPointAt(s % 2 === 0 ? 0.36 : 0.56);
    const yaw = a + 1.4;
    const dx = Math.cos(yaw), dz = Math.sin(yaw);
    const lLen = 0.20 - (s % 2) * 0.03;
    const lg = new THREE.PlaneGeometry(0.018, lLen, 1, 2);
    lg.translate(0, lLen * 0.5, 0);
    const lp = lg.getAttribute('position');
    for (let i = 0; i < lp.count; i++) {
      const u = THREE.MathUtils.clamp(lp.getY(i) / lLen, 0, 1);
      const taper = Math.sin(Math.pow(Math.max(0, 1 - u), 0.65) * Math.PI * 0.5);
      lp.setX(i, lp.getX(i) * taper);
      lp.setZ(i, Math.sin(u * Math.PI * 0.75) * lLen * 0.28 - u * u * lLen * 0.38);
    }
    lg.rotateX(Math.PI * 0.45);
    lg.rotateY(Math.atan2(dx, dz));
    lg.translate(origin.x, origin.y, origin.z);
    pushRaw(lg, 0, height, 0.45, phase);

    // Sculpted slender braided wheat ear (3 staggered pairs of golden kernels + delicate awns!)
    for (let row = 0; row < 3; row++) {
      const frac = row / 2;
      const t = THREE.MathUtils.lerp(0.80, 0.99, frac);
      const pt = curve.getPointAt(t);
      const tan = curve.getTangentAt(t).normalize();
      const sA = new THREE.Vector3().crossVectors(tan, new THREE.Vector3(1, 0, 0));
      if (sA.lengthSq() < 0.001) sA.crossVectors(tan, new THREE.Vector3(0, 0, 1));
      sA.normalize();
      const sB = new THREE.Vector3().crossVectors(tan, sA).normalize();
      const prof = 0.72 + 0.35 * Math.sin(frac * Math.PI);
      const angBase = row % 2 === 0 ? 0 : Math.PI * 0.5;

      for (let k = 0; k < 2; k++) {
        const ang = angBase + k * Math.PI;
        const out = sA.clone().multiplyScalar(Math.cos(ang)).addScaledVector(sB, Math.sin(ang)).normalize();
        const kDir = tan.clone().multiplyScalar(0.86).addScaledVector(out, 0.36).normalize();
        const q = new THREE.Quaternion().setFromUnitVectors(up, kDir);
        const kp = pt.clone().addScaledVector(out, 0.005 * prof);
        const kg = kernelProto.clone();
        kg.applyMatrix4(new THREE.Matrix4().compose(kp, q, new THREE.Vector3(prof, prof, prof)));
        pushRaw(kg, 0, height, 1.0, phase);

        if (row >= 1) {
          const aDir = tan.clone().multiplyScalar(0.93).addScaledVector(out, 0.22).normalize();
          const aq = new THREE.Quaternion().setFromUnitVectors(up, aDir);
          const ag = awnProto.clone();
          ag.applyMatrix4(new THREE.Matrix4().compose(kp.clone().addScaledVector(kDir, 0.020 * prof), aq, new THREE.Vector3(1, 0.85, 1)));
          pushRaw(ag, 0, height, 1.0, phase);
        }
      }
    }
  }

  kernelProto.dispose();
  awnProto.dispose();

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  out.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 3));
  return out;
}
