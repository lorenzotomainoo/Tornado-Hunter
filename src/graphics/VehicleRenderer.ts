import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { QualityProfile } from './GraphicsQualityManager';
import type { Weather } from './WeatherSystem';
import type { WindSystem } from './WindSystem';
import { settings } from '../core/settings';
import { RADIUS, REST, type createPhysics } from '../vehicle/physics';
import { loadTruckModel } from './truckModel';

export interface TruckTelemetry {
  wheelWorldPos: THREE.Vector3[];
  wheelGrounded: boolean[];
  exhaustWorldPos: THREE.Vector3;
  exhaustDir: THREE.Vector3;
  headlightPos: THREE.Vector3;
  headlightDir: THREE.Vector3;
  headlightPower: number;
  braking: boolean;
  reversing: boolean;
  dirtiness: number;
  wiperActive: boolean;
  wiperSweep: number; // 0 = parked, 1 = full upstroke
  wiperPhase: number; // 0..1 continuous cycle phase synced with glass raindrop clearing
  wiperPeriod: number;
}

// Pickup wheel arch centers from MODELLO_PICKUP.html (matches Rapier3D FL, FR, RL, RR ordering: +X left, -X right)
const WHEEL_MOUNTS = [
  { x: 0.99, z: 1.66, isLeft: true, isFront: true },
  { x: -0.99, z: 1.66, isLeft: false, isFront: true },
  { x: 0.99, z: -1.62, isLeft: true, isFront: false },
  { x: -0.99, z: -1.62, isLeft: false, isFront: false },
] as const;

// Shifts MODELLO_PICKUP.html ground-at-0 coordinates to Rapier3D chassis center-of-mass coordinates
const BODY_Y_OFFSET = -0.86;
const WHEEL_RADIUS = RADIUS - 0.005; // 0.475 core + 0.005 3D tread lugs = 0.480 exact match to Rapier3D RADIUS
const WHEEL_WIDTH = 0.35;
const GEAR_LABELS = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8'] as const;

// =====================================================================
// 1. TEXTURE PROCEDURALI DEL MODELLO PICKUP (MICRO-GRANA & SPALLA PNEUMATICO)
// =====================================================================
function createSatinMicroTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const imgData = ctx.createImageData(size, size);
  const data = imgData.data;
  // Soft low-contrast satin weave (smooth value noise instead of harsh single-pixel random static -> zero bed/paint stipple!)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const fx = (x / size) * Math.PI * 2;
      const fy = (y / size) * Math.PI * 2;
      const wave = Math.sin(fx * 6) * Math.cos(fy * 6) * 1.8 + Math.sin(fx * 13 + fy * 11) * 1.2;
      const v = Math.round(128 + wave);
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(imgData, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(12, 12);
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  return tex;
}

function createTireSidewallTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = '#9e9e9e';
  ctx.lineWidth = 2;
  for (let y = 20; y < size - 20; y += 14) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(size, y);
    ctx.stroke();
  }
  ctx.fillStyle = '#686868';
  for (let x = 0; x < size; x += 12) {
    ctx.fillRect(x, 0, 5, 48);
    ctx.fillRect(x + 6, size - 48, 5, 48);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(6, 1);
  return tex;
}

// Geometry baking & batching helpers (preserves 100% of every bevel, tread lug & spoke while cutting draw calls 90%!)
const _m4 = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scl = new THREE.Vector3(1, 1, 1);
const _eul = new THREE.Euler();

function bakePart(
  src: THREE.BufferGeometry,
  x: number,
  y: number,
  z: number,
  rx = 0,
  ry = 0,
  rz = 0,
  disposeSrc = true,
): THREE.BufferGeometry {
  const g = src.index ? src.toNonIndexed() : src.clone();
  if (disposeSrc) src.dispose();
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  const count = g.getAttribute('position').count;
  if (!g.getAttribute('uv')) {
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  for (const key of Object.keys(g.attributes)) {
    if (key !== 'position' && key !== 'normal' && key !== 'uv') {
      g.deleteAttribute(key);
    }
  }
  _pos.set(x, y, z);
  _eul.set(rx, ry, rz, 'XYZ');
  _quat.setFromEuler(_eul);
  _scl.set(1, 1, 1);
  _m4.compose(_pos, _quat, _scl);
  g.applyMatrix4(_m4);
  return g;
}

function mergeAndDispose(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(geos, false);
  for (let i = 0; i < geos.length; i++) geos[i]!.dispose();
  return merged;
}

function createBeveledBodySide(
  zFront: number,
  zRear: number,
  archCenterZ: number,
  archRadius: number,
  yBottom: number,
  yTop: number,
  thickness: number,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(zRear, yBottom);
  shape.lineTo(archCenterZ - archRadius, yBottom);
  shape.absarc(archCenterZ, yBottom + 0.05, archRadius, Math.PI, 0, true);
  shape.lineTo(zFront, yBottom);
  shape.lineTo(zFront, yTop - 0.08);
  shape.quadraticCurveTo(zFront, yTop, zFront - 0.08, yTop);
  shape.lineTo(zRear + 0.08, yTop);
  shape.quadraticCurveTo(zRear, yTop, zRear, yTop - 0.08);
  shape.closePath();

  const extrudeGeo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelSegments: 2,
    steps: 1,
    bevelSize: 0.045,
    bevelThickness: 0.045,
    curveSegments: 10,
  });
  extrudeGeo.rotateY(-Math.PI / 2);
  extrudeGeo.computeVertexNormals();
  return extrudeGeo;
}

function createTireLatheGeometry(): THREE.BufferGeometry {
  const hw = WHEEL_WIDTH * 0.5;
  const rInner = 0.295; // low-profile sidewall around a larger rim
  const rOuter = WHEEL_RADIUS - 0.018;
  const pts = [
    new THREE.Vector2(rInner, -hw * 0.84),
    new THREE.Vector2(rInner + 0.05, -hw * 0.96),
    new THREE.Vector2(rInner + 0.12, -hw * 1.02),
    new THREE.Vector2(rOuter - 0.03, -hw * 0.95),
    new THREE.Vector2(rOuter, -hw * 0.78),
    new THREE.Vector2(rOuter + 0.005, 0),
    new THREE.Vector2(rOuter, hw * 0.78),
    new THREE.Vector2(rOuter - 0.03, hw * 0.95),
    new THREE.Vector2(rInner + 0.12, hw * 1.02),
    new THREE.Vector2(rInner + 0.05, hw * 0.96),
    new THREE.Vector2(rInner, hw * 0.84),
  ];
  const geo = new THREE.LatheGeometry(pts, 28);
  geo.rotateZ(Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

export function createTruck(scene: THREE.Scene) {
  const root = new THREE.Group();
  root.name = 'Pickup_Truck_Root';
  scene.add(root);

  const bodySuspension = new THREE.Group();
  bodySuspension.name = 'Body_Suspension';
  root.add(bodySuspension);

  // --- MATERIALI FOTOREALISTICI NERO OPACO & CONTRASTI (da MODELLO_PICKUP.html) ---
  const satinMicroTex = createSatinMicroTexture();
  const tireSidewallTex = createTireSidewallTexture();

  const matteBaseColor = new THREE.Color(0x0c0d0f); // satin matte black
  const matteBlackPaint = new THREE.MeshPhysicalMaterial({
    color: matteBaseColor.clone(),
    metalness: 0.6,
    roughness: 0.44,
    clearcoat: 0.65,
    clearcoatRoughness: 0.14,
    envMapIntensity: 1.9,
  });

  const trimBaseColor = new THREE.Color(0x1e2024);
  const mudColor = new THREE.Color(0x362719);
  const satinCharcoalTrim = new THREE.MeshStandardMaterial({
    color: trimBaseColor.clone(),
    metalness: 0.12,
    roughness: 0.78,
    bumpMap: satinMicroTex,
    bumpScale: 0.0014,
    envMapIntensity: 1.0,
  });

  const glossPianoBlack = new THREE.MeshPhysicalMaterial({
    color: 0x0c0d10,
    metalness: 0.35,
    roughness: 0.14,
    clearcoat: 1.0,
    clearcoatRoughness: 0.06,
    envMapIntensity: 1.65,
  });

  const brushedGunmetal = new THREE.MeshStandardMaterial({
    color: 0x4a4f58,
    metalness: 0.85,
    roughness: 0.35,
    envMapIntensity: 1.3,
  });

  const darkShutlineMat = new THREE.MeshStandardMaterial({
    color: 0x050608,
    roughness: 0.95,
    metalness: 0.0,
  });

  // Side & rear privacy glass (sleek smoked look from exterior while allowing side/mirror glances)
  const tintedGlassMat = new THREE.MeshPhysicalMaterial({
    color: 0x0b0e13,
    metalness: 0.1,
    roughness: 0.06,
    transparent: true,
    opacity: 0.74,
    ior: 1.5,
    reflectivity: 0.95,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  // Front windshield glass: sleek glossy reflections outside, crystal-clear visibility from cab view!
  const windshieldGlassMat = new THREE.MeshPhysicalMaterial({
    color: 0x121922,
    metalness: 0.08,
    roughness: 0.05,
    transparent: true,
    opacity: 0.34,
    ior: 1.5,
    reflectivity: 0.95,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const clearLensMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    metalness: 0.12,
    roughness: 0.06,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
  });

  const smokedTailLensMat = new THREE.MeshStandardMaterial({
    color: 0x1a0808,
    metalness: 0.15,
    roughness: 0.08,
    transparent: true,
    opacity: 0.56,
    depthWrite: false,
  });

  const interiorLeatherMat = new THREE.MeshStandardMaterial({
    color: 0x181a1f,
    emissive: new THREE.Color(0x0d1522),
    emissiveIntensity: 0.16,
    roughness: 0.82,
    metalness: 0.05,
  });

  const tireRubberMat = new THREE.MeshStandardMaterial({
    color: 0x151619,
    roughness: 0.88,
    metalness: 0.04,
    bumpMap: tireSidewallTex,
    bumpScale: 0.012,
  });

  const caliperCrimsonMat = new THREE.MeshStandardMaterial({
    color: 0x8f1118,
    metalness: 0.45,
    roughness: 0.24,
  });

  // Emissive LED materials (animated dynamically by headlights, braking & reversing!)
  const drlLedMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: new THREE.Color(0xf0f6ff),
    emissiveIntensity: 2.2,
    roughness: 0.1,
    envMapIntensity: 0,
  });

  const projectorLedMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: new THREE.Color(0xfff8eb),
    emissiveIntensity: 2.8,
    roughness: 0.1,
    envMapIntensity: 0,
  });

  const amberLedMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(2.2, 1.05, 0.05),
    toneMapped: false,
  });

  const rearMarkerRedMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(1.65, 0.08, 0.08),
    toneMapped: false,
  });

  const brakeLedMat = new THREE.MeshStandardMaterial({
    color: 0x550000,
    emissive: new THREE.Color(0xff1010),
    emissiveIntensity: 0.65,
    roughness: 0.15,
    envMapIntensity: 0,
  });

  const reverseLedMat = new THREE.MeshStandardMaterial({
    color: 0xd1d5db,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.0,
    roughness: 0.15,
    envMapIntensity: 0,
  });

  // Materials that don't need shadow-map PCF sampling in their fragment shader (LEDs, glass, lenses)
  const NO_RECEIVE_SHADOW_MATS = new Set<THREE.Material>([
    windshieldGlassMat,
    tintedGlassMat,
    clearLensMat,
    smokedTailLensMat,
    drlLedMat,
    projectorLedMat,
    amberLedMat,
    rearMarkerRedMat,
    brakeLedMat,
    reverseLedMat,
  ]);
  // Secondary interior/trim materials whose tiny parts don't need separate shadow-pass draw calls
  const NO_CAST_SHADOW_MATS = new Set<THREE.Material>([
    interiorLeatherMat,
    darkShutlineMat,
    brushedGunmetal,
    caliperCrimsonMat,
  ]);

  // --- STATIC BODY BATCHER (shifts all model Y coords by BODY_Y_OFFSET & merges per material!) ---
  const bodyBatches = new Map<THREE.Material, { castShadow: boolean; geos: THREE.BufferGeometry[] }>();
  const addBody = (
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    x: number,
    y: number,
    z: number,
    rx = 0,
    ry = 0,
    rz = 0,
    castShadow = true,
    disposeSrc = true,
  ) => {
    const canCast = castShadow && !NO_CAST_SHADOW_MATS.has(mat);
    let entry = bodyBatches.get(mat);
    if (!entry) {
      entry = { castShadow: canCast, geos: [] };
      bodyBatches.set(mat, entry);
    } else if (canCast) {
      entry.castShadow = true;
    }
    entry.geos.push(bakePart(geo, x, y + BODY_Y_OFFSET, z, rx, ry, rz, disposeSrc));
  };

  // Smooth bevelled solid from a side profile of [z, y] points, centred on X
  const profileSolid = (pts: [number, number][], width: number, bevel: number) => {
    const shape = new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y)));
    const g = new THREE.ExtrudeGeometry(shape, {
      depth: width - bevel * 2,
      bevelEnabled: true,
      bevelSize: bevel,
      bevelThickness: bevel,
      bevelSegments: 3,
    });
    g.rotateY(-Math.PI / 2);
    g.translate(width / 2 - bevel, 0, 0);
    return g;
  };

  // =================================================================
  // A. TELAIO SOTTOSTANTE, ASSALI E SOSPENSIONI
  // =================================================================
  for (const x of [-0.44, 0.44]) {
    addBody(new THREE.BoxGeometry(0.13, 0.15, 4.55), satinCharcoalTrim, x, 0.57, 0.02);
  }
  for (const z of [1.62, 0.45, -0.55, -1.62]) {
    addBody(new THREE.BoxGeometry(0.96, 0.11, 0.14), satinCharcoalTrim, 0, 0.56, z);
  }

  // Assale posteriore rigido + Differenziale (unsprung mass, attached to root & articulates with rear wheels!)
  const rearAxleGroup = new THREE.Group();
  rearAxleGroup.name = 'Rear_Axle';
  rearAxleGroup.position.set(0, -REST, -1.62);
  root.add(rearAxleGroup);
  const rearAxleGeo = mergeAndDispose([
    bakePart(new THREE.CylinderGeometry(0.058, 0.058, 1.78, 10), 0, 0, 0, 0, 0, Math.PI / 2),
    bakePart(new THREE.SphereGeometry(0.155, 12, 10), 0, 0, 0),
  ]);
  const rearAxleMesh = new THREE.Mesh(rearAxleGeo, satinCharcoalTrim);
  rearAxleMesh.castShadow = false;
  rearAxleMesh.receiveShadow = true;
  rearAxleMesh.matrixAutoUpdate = false;
  rearAxleMesh.updateMatrix();
  rearAxleGroup.add(rearAxleMesh);

  // Bracci sospensione anteriore & ammortizzatori coilover
  for (const x of [-0.64, 0.64]) {
    addBody(new THREE.CylinderGeometry(0.042, 0.042, 0.46, 8), brushedGunmetal, x, 0.68, 1.66);
    addBody(new THREE.CylinderGeometry(0.058, 0.058, 0.24, 8), caliperCrimsonMat, x, 0.72, 1.66);
    addBody(new THREE.CylinderGeometry(0.042, 0.042, 0.46, 8), brushedGunmetal, x, 0.68, -1.62);
    addBody(new THREE.CylinderGeometry(0.058, 0.058, 0.24, 8), caliperCrimsonMat, x, 0.72, -1.62);
    addBody(
      new THREE.BoxGeometry(0.38, 0.06, 0.22),
      satinCharcoalTrim,
      x * 0.85,
      0.48,
      1.66,
      0,
      0,
      x > 0 ? -0.15 : 0.15,
    );
  }

  // =================================================================
  // B. FIANCHI SCOLPITI CON PASSARUOTA ARCUATI (EXTRUDE BEVELED)
  // =================================================================
  const frontFenderGeo = createBeveledBodySide(2.58, 0.92, 1.66, 0.56, 0.66, 1.30, 0.24);
  for (const side of [-1, 1]) {
    addBody(frontFenderGeo, matteBlackPaint, side > 0 ? 1.00 : -0.76, 0, 0, 0, 0, 0, true, false);
  }
  frontFenderGeo.dispose();

  const rearBedSideGeo = createBeveledBodySide(-0.94, -2.62, -1.62, 0.56, 0.66, 1.36, 0.20);
  for (const side of [-1, 1]) {
    addBody(rearBedSideGeo, matteBlackPaint, side > 0 ? 1.00 : -0.80, 0, 0, 0, 0, 0, true, false);
  }
  rearBedSideGeo.dispose();

  const linerGeo = new THREE.CylinderGeometry(0.55, 0.55, 0.44, 14, 1, true, 0, Math.PI);
  linerGeo.rotateZ(Math.PI / 2);
  for (const [lx, ly, lz] of [
    [0.80, 0.66, 1.66],
    [-0.80, 0.66, 1.66],
    [0.80, 0.66, -1.62],
    [-0.80, 0.66, -1.62],
  ] as const) {
    addBody(linerGeo, darkShutlineMat, lx, ly, lz, 0, 0, 0, false, false);
  }
  linerGeo.dispose();

  // =================================================================
  // C. MUSO, COFANO SCOLPITO CON POWER-DOME, GRIGLIA E FARI LED
  // =================================================================
  addBody(new RoundedBoxGeometry(1.62, 0.58, 1.56, 2, 0.08), matteBlackPaint, 0, 0.98, 1.78);
  // Sculpted hood with a rounded leading edge
  addBody(profileSolid([[0.98, 1.25], [2.56, 1.21], [2.58, 1.27], [2.42, 1.34], [1.65, 1.39], [0.98, 1.4]], 1.92, 0.05), matteBlackPaint, 0, 0, 0);
  addBody(new RoundedBoxGeometry(0.98, 0.11, 1.36, 2, 0.048), matteBlackPaint, 0, 1.40, 1.74, 0.036);
  addBody(new RoundedBoxGeometry(0.72, 0.06, 0.46, 1, 0.02), satinCharcoalTrim, 0, 1.445, 1.66, 0.04);
  for (let i = -2; i <= 2; i++) {
    addBody(new THREE.BoxGeometry(0.085, 0.035, 0.34), glossPianoBlack, i * 0.125, 1.465, 1.66, 0.04);
  }

  // Griglia anteriore aggressiva multistrato
  addBody(new RoundedBoxGeometry(1.48, 0.58, 0.18, 2, 0.045), glossPianoBlack, 0, 1.04, 2.55);
  addBody(new RoundedBoxGeometry(1.32, 0.46, 0.16, 1, 0.03), darkShutlineMat, 0, 1.04, 2.57);
  // Honeycomb mesh grille with a brushed centre bar
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 8 - (row % 2); col++) {
      addBody(new THREE.TorusGeometry(0.084, 0.017, 4, 6), glossPianoBlack, -0.54 + col * 0.155 + (row % 2) * 0.077, 0.9 + row * 0.14, 2.645);
    }
  }
  addBody(new RoundedBoxGeometry(1.38, 0.07, 0.06, 2, 0.025), brushedGunmetal, 0, 1.04, 2.68);
  for (const x of [-0.18, 0, 0.18]) {
    addBody(new THREE.BoxGeometry(0.065, 0.022, 0.03), amberLedMat, x, 1.255, 2.65, 0, 0, 0, false);
  }

  // Fari Anteriori Incassati con C-Shaped DRL LED + Proiettori + Vetro Trasparente
  for (const side of [-1, 1]) {
    addBody(new RoundedBoxGeometry(0.32, 0.44, 0.16, 1, 0.035), glossPianoBlack, side * 0.82, 1.08, 2.53);
    addBody(new THREE.BoxGeometry(0.28, 0.035, 0.05), drlLedMat, side * 0.82, 1.26, 2.60, 0, 0, 0, false);
    addBody(new THREE.BoxGeometry(0.035, 0.36, 0.05), drlLedMat, side * 0.945, 1.08, 2.60, 0, 0, 0, false);
    addBody(new THREE.BoxGeometry(0.22, 0.032, 0.05), drlLedMat, side * 0.84, 0.91, 2.60, 0, 0, 0, false);
    addBody(new THREE.CylinderGeometry(0.052, 0.052, 0.04, 12), projectorLedMat, side * 0.80, 1.14, 2.60, Math.PI / 2, 0, 0, false);
    addBody(new THREE.CylinderGeometry(0.048, 0.048, 0.04, 12), projectorLedMat, side * 0.80, 1.01, 2.60, Math.PI / 2, 0, 0, false);
    addBody(new THREE.BoxGeometry(0.04, 0.08, 0.04), amberLedMat, side * 0.96, 1.20, 2.54, 0, 0, 0, false);
    addBody(new THREE.BoxGeometry(0.33, 0.45, 0.04), clearLensMat, side * 0.82, 1.08, 2.63, 0, 0, 0, false);
  }

  // Paraurti Anteriore Off-Road Smussato + Skid Plate + Ganci Traino + Fendinebbia
  addBody(new RoundedBoxGeometry(2.02, 0.25, 0.34, 2, 0.065), satinCharcoalTrim, 0, 0.67, 2.58);
  for (const side of [-1, 1]) {
    addBody(new RoundedBoxGeometry(0.36, 0.20, 0.30, 1, 0.05), matteBlackPaint, side * 0.86, 0.72, 2.52, 0, -side * 0.14, 0);
    addBody(new THREE.BoxGeometry(0.14, 0.065, 0.05), projectorLedMat, side * 0.68, 0.67, 2.74, 0, 0, 0, false);
  }
  addBody(new THREE.BoxGeometry(0.88, 0.11, 0.08), darkShutlineMat, 0, 0.66, 2.73);
  addBody(new RoundedBoxGeometry(1.16, 0.065, 0.58, 1, 0.02), brushedGunmetal, 0, 0.51, 2.46, -0.36);
  for (const x of [-0.44, 0.44]) {
    addBody(new THREE.TorusGeometry(0.055, 0.019, 6, 14), brushedGunmetal, x, 0.58, 2.74, Math.PI / 2);
  }

  // =================================================================
  // D. CABINA DOPPIA (CREW CAB) CON TUMBLEHOME, PORTE E INTERNI
  // =================================================================
  addBody(new RoundedBoxGeometry(2.02, 0.66, 1.84, 3, 0.08), matteBlackPaint, 0, 1.00, 0.04);
  for (const side of [-1, 1]) {
    addBody(new THREE.BoxGeometry(0.04, 0.10, 1.72), matteBlackPaint, side * 1.01, 1.12, 0.04);
    addBody(new THREE.BoxGeometry(0.015, 0.62, 0.018), darkShutlineMat, side * 1.015, 1.00, 0.02, 0, 0, 0, false);
    addBody(new THREE.BoxGeometry(0.015, 0.62, 0.018), darkShutlineMat, side * 1.015, 1.00, 0.90, 0, 0, 0, false);
  }

  // Tetto rastremato + nervature + antenna a pinna di squalo
  addBody(profileSolid([[0.64, 1.86], [0.48, 1.94], [0.05, 1.975], [-0.74, 1.95], [-0.86, 1.86]], 1.7, 0.045), matteBlackPaint, 0, 0, 0);
  addBody(new RoundedBoxGeometry(0.055, 0.09, 0.18, 1, 0.02), glossPianoBlack, 0, 1.99, -0.58, -0.22);

  // Montanti A, B, C e cornici finestrini
  for (const side of [-1, 1]) {
    addBody(new RoundedBoxGeometry(0.11, 0.74, 0.13, 1, 0.03), matteBlackPaint, side * 0.84, 1.60, 0.84, -0.52, 0, side * 0.16);
    addBody(new THREE.BoxGeometry(0.08, 0.62, 0.17), glossPianoBlack, side * 0.87, 1.60, 0.02, 0, 0, side * 0.16);
    addBody(new RoundedBoxGeometry(0.13, 0.64, 0.24, 1, 0.035), matteBlackPaint, side * 0.84, 1.60, -0.78, 0.08, 0, side * 0.16);
    addBody(new THREE.BoxGeometry(0.06, 0.04, 1.68), glossPianoBlack, side * 0.94, 1.32, 0.02);
  }

  // Vetri oscurati laterali/posteriori + parabrezza anteriore chiaro per guida interna
  addBody(new THREE.BoxGeometry(1.58, 0.66, 0.02), windshieldGlassMat, 0, 1.60, 0.84, -0.52, 0, 0, false);
  addBody(new THREE.BoxGeometry(1.54, 0.54, 0.025), tintedGlassMat, 0, 1.60, -0.84, 0.06, 0, 0, false);
  for (const side of [-1, 1]) {
    addBody(new THREE.BoxGeometry(0.025, 0.56, 1.56), tintedGlassMat, side * 0.86, 1.60, 0.02, 0, 0, side * 0.16, false);
  }

  // Interni cabina (cruscotto, palpebra rialzata per strumentazione leggibile, console, sedili sportivi)
  addBody(new RoundedBoxGeometry(1.54, 0.24, 0.40, 1, 0.05), interiorLeatherMat, 0, 1.26, 0.72);
  // Palpebra strumentazione sagomata e compatta (lascia piena visuale su cofano, tachimetro e display marcia!)
  addBody(new RoundedBoxGeometry(0.45, 0.032, 0.20, 1, 0.014), interiorLeatherMat, 0.40, 1.560, 0.69);
  addBody(new THREE.BoxGeometry(0.028, 0.17, 0.18), interiorLeatherMat, 0.185, 1.470, 0.69);
  addBody(new THREE.BoxGeometry(0.028, 0.17, 0.18), interiorLeatherMat, 0.615, 1.470, 0.69);
  addBody(new THREE.BoxGeometry(0.42, 0.17, 0.04), darkShutlineMat, 0.40, 1.470, 0.72);
  addBody(new THREE.BoxGeometry(0.30, 0.34, 1.10), interiorLeatherMat, 0, 1.15, 0.18);
  for (const x of [-0.42, 0.42]) {
    addBody(new RoundedBoxGeometry(0.48, 0.52, 0.16, 1, 0.04), interiorLeatherMat, x, 1.38, 0.12, -0.14);
    addBody(new RoundedBoxGeometry(0.24, 0.18, 0.11, 1, 0.035), interiorLeatherMat, x, 1.70, 0.07);
    addBody(new RoundedBoxGeometry(0.54, 0.50, 0.16, 1, 0.04), interiorLeatherMat, x, 1.38, -0.60, -0.10);
    addBody(new RoundedBoxGeometry(0.24, 0.16, 0.11, 1, 0.035), interiorLeatherMat, x, 1.68, -0.64);
  }

  // Specchietti laterali piano black con freccia LED + 4 maniglie + pedane laterali rock sliders
  for (const side of [-1, 1]) {
    addBody(new THREE.BoxGeometry(0.14, 0.07, 0.08), satinCharcoalTrim, side * 1.00, 1.37, 0.68);
    addBody(new RoundedBoxGeometry(0.25, 0.18, 0.14, 2, 0.045), glossPianoBlack, side * 1.13, 1.41, 0.64);
    addBody(new THREE.BoxGeometry(0.16, 0.022, 0.025), amberLedMat, side * 1.13, 1.41, 0.715, 0, 0, 0, false);

    addBody(new THREE.BoxGeometry(0.05, 0.055, 0.19), glossPianoBlack, side * 1.02, 1.20, 0.24);
    addBody(new THREE.BoxGeometry(0.05, 0.055, 0.19), glossPianoBlack, side * 1.02, 1.20, -0.52);

    addBody(new RoundedBoxGeometry(0.20, 0.065, 1.98, 1, 0.022), satinCharcoalTrim, side * 1.04, 0.61, 0.04);
  }

  // =================================================================
  // E. CASSONE POSTERIORE COMPLETAMENTE VUOTO + PORTELLONE SCOLPITO
  // =================================================================
  addBody(new THREE.BoxGeometry(1.74, 0.09, 1.72), satinCharcoalTrim, 0, 0.80, -1.80);
  for (let bx = -0.72; bx <= 0.72; bx += 0.144) {
    addBody(new THREE.BoxGeometry(0.048, 0.028, 1.62), satinCharcoalTrim, bx, 0.855, -1.80);
  }
  for (const side of [-1, 1]) {
    addBody(new RoundedBoxGeometry(0.18, 0.055, 1.74, 1, 0.022), satinCharcoalTrim, side * 0.91, 1.385, -1.78);
    addBody(new RoundedBoxGeometry(0.24, 0.26, 0.78, 1, 0.06), satinCharcoalTrim, side * 0.75, 0.96, -1.62);
    addBody(new THREE.TorusGeometry(0.028, 0.008, 5, 10), brushedGunmetal, side * 0.81, 0.94, -1.12, 0, Math.PI / 2, 0);
    addBody(new THREE.TorusGeometry(0.028, 0.008, 5, 10), brushedGunmetal, side * 0.81, 0.94, -2.44, 0, Math.PI / 2, 0);
  }
  addBody(new THREE.BoxGeometry(1.78, 0.56, 0.09), satinCharcoalTrim, 0, 1.10, -0.98);

  // Portellone posteriore
  addBody(new RoundedBoxGeometry(1.94, 0.66, 0.14, 2, 0.045), matteBlackPaint, 0, 1.04, -2.62);
  addBody(new RoundedBoxGeometry(1.96, 0.055, 0.16, 1, 0.022), satinCharcoalTrim, 0, 1.385, -2.62);
  addBody(new THREE.BoxGeometry(1.38, 0.24, 0.04), glossPianoBlack, 0, 1.07, -2.69);
  addBody(new THREE.BoxGeometry(0.26, 0.065, 0.05), satinCharcoalTrim, 0, 1.27, -2.69);

  // =================================================================
  // F. PASSARUOTA ALLARGATI (WIDEBODY FLARES), PARAURTI POST & DOPPIO SCARICO
  // =================================================================
  const flareCoords = [
    { x: 1.00, z: 1.66, side: 1, front: true },
    { x: -1.00, z: 1.66, side: -1, front: true },
    { x: 1.00, z: -1.62, side: 1, front: false },
    { x: -1.00, z: -1.62, side: -1, front: false },
  ] as const;
  for (const fp of flareCoords) {
    // Wide angular off-road arch
    addBody(
      profileSolid(
        [[-0.76, 0], [-0.52, 0.54], [-0.32, 0.67], [0.32, 0.67], [0.52, 0.54], [0.76, 0], [0.59, 0], [0.41, 0.45], [0.25, 0.54], [-0.25, 0.54], [-0.41, 0.45], [-0.59, 0]],
        0.2,
        0.025,
      ),
      satinCharcoalTrim,
      fp.x + fp.side * 0.035,
      0.62,
      fp.z,
    );
    addBody(
      new THREE.BoxGeometry(0.035, 0.03, 0.095),
      fp.front ? amberLedMat : rearMarkerRedMat,
      fp.x + fp.side * 0.14,
      0.62 + 0.44,
      fp.z + (fp.front ? 0.36 : -0.36),
      0,
      0,
      0,
      false,
    );
  }

  addBody(new RoundedBoxGeometry(2.02, 0.22, 0.28, 2, 0.06), satinCharcoalTrim, 0, 0.67, -2.64);
  addBody(new THREE.BoxGeometry(0.42, 0.16, 0.04), darkShutlineMat, 0, 0.67, -2.77);
  addBody(new THREE.BoxGeometry(0.14, 0.12, 0.18), satinCharcoalTrim, 0, 0.53, -2.68);
  for (const x of [-0.60, 0.60]) {
    addBody(new THREE.CylinderGeometry(0.058, 0.058, 0.28, 12), brushedGunmetal, x, 0.55, -2.68, Math.PI / 2);
    addBody(new THREE.CylinderGeometry(0.046, 0.046, 0.29, 10), darkShutlineMat, x, 0.55, -2.69, Math.PI / 2, 0, 0, false);
  }

  // =================================================================
  // G. FARI POSTERIORI 3D FUMÉ, TERZO STOP E LUCI FRENO DINAMICHE
  // =================================================================
  for (const side of [-1, 1]) {
    addBody(new RoundedBoxGeometry(0.20, 0.50, 0.14, 1, 0.035), glossPianoBlack, side * 0.89, 1.06, -2.64);
    addBody(new THREE.BoxGeometry(0.055, 0.42, 0.05), brakeLedMat, side * 0.93, 1.06, -2.70, 0, 0, 0, false);
    addBody(new THREE.BoxGeometry(0.12, 0.055, 0.05), brakeLedMat, side * 0.86, 1.24, -2.70, 0, 0, 0, false);
    addBody(new THREE.BoxGeometry(0.12, 0.055, 0.05), brakeLedMat, side * 0.86, 0.88, -2.70, 0, 0, 0, false);
    addBody(new THREE.BoxGeometry(0.085, 0.13, 0.045), reverseLedMat, side * 0.86, 1.06, -2.70, 0, 0, 0, false);
    addBody(new THREE.BoxGeometry(0.21, 0.51, 0.04), smokedTailLensMat, side * 0.89, 1.06, -2.725, 0, 0, 0, false);
  }
  addBody(new THREE.BoxGeometry(0.46, 0.05, 0.05), brakeLedMat, 0, 1.90, -0.84, 0, 0, 0, false);

  // Storm-chaser roof rails, light bar (follows the headlights) and whip antenna
  for (const side of [-1, 1]) {
    addBody(new RoundedBoxGeometry(0.05, 0.05, 1.3, 1, 0.02), satinCharcoalTrim, side * 0.66, 2.05, -0.16);
    for (const z of [-0.72, 0.4]) addBody(new THREE.BoxGeometry(0.06, 0.07, 0.08), satinCharcoalTrim, side * 0.66, 2.0, z);
    // Mud flaps
    for (const z of [0.9, -2.38]) addBody(new THREE.BoxGeometry(0.28, 0.3, 0.035), darkShutlineMat, side * 0.98, 0.48, z);
  }
  addBody(new RoundedBoxGeometry(1.1, 0.1, 0.11, 2, 0.035), glossPianoBlack, 0, 2.08, 0.42);
  for (let i = 0; i < 6; i++) {
    addBody(new THREE.BoxGeometry(0.13, 0.05, 0.02), drlLedMat, -0.425 + i * 0.17, 2.08, 0.48, 0, 0, 0, false);
  }
  addBody(new THREE.CylinderGeometry(0.006, 0.01, 0.9, 5), glossPianoBlack, -0.7, 2.4, -0.7, -0.12);

  // Tailgate trim lines, rear step and sliding-window frame
  for (const y of [0.9, 1.23]) addBody(new THREE.BoxGeometry(1.5, 0.018, 0.03), brushedGunmetal, 0, y, -2.7);
  addBody(new RoundedBoxGeometry(0.9, 0.05, 0.16, 1, 0.02), darkShutlineMat, 0, 0.79, -2.76);
  for (const x of [-0.28, 0.28]) addBody(new THREE.BoxGeometry(0.025, 0.52, 0.035), glossPianoBlack, x, 1.6, -0.86, 0.06);

  // Licence plate with the game's name
  const plateCanvas = document.createElement('canvas');
  plateCanvas.width = 256;
  plateCanvas.height = 96;
  const pCtx = plateCanvas.getContext('2d')!;
  pCtx.fillStyle = '#e8e6df';
  pCtx.fillRect(0, 0, 256, 96);
  pCtx.fillStyle = '#15171c';
  pCtx.font = '700 54px system-ui, sans-serif';
  pCtx.textAlign = 'center';
  pCtx.textBaseline = 'middle';
  pCtx.fillText('DOPPLER', 128, 52);
  const plateTex = new THREE.CanvasTexture(plateCanvas);
  plateTex.colorSpace = THREE.SRGBColorSpace;
  const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.15), new THREE.MeshStandardMaterial({ map: plateTex, roughness: 0.4 }));
  plate.position.set(0, 0.67 + BODY_Y_OFFSET, -2.795);
  plate.rotation.y = Math.PI;
  plate.matrixAutoUpdate = false;
  plate.updateMatrix();
  bodySuspension.add(plate);

  // Panel gaps (hood, doors, fuel flap) and window weatherstrips
  for (const side of [-1, 1]) {
    addBody(new THREE.BoxGeometry(0.012, 0.012, 1.8), darkShutlineMat, side * 1.035, 0.74, 0.04, 0, 0, 0, false);
    addBody(new THREE.BoxGeometry(0.012, 0.012, 1.45), darkShutlineMat, side * 0.9, 1.42, 1.76, 0.03, 0, 0, false);
    addBody(new THREE.TorusGeometry(0.085, 0.006, 4, 24), darkShutlineMat, side * 1.047, 1.13, -1.12, 0, Math.PI / 2, 0, false);
    addBody(new THREE.BoxGeometry(0.03, 0.025, 1.66), brushedGunmetal, side * 0.965, 1.345, 0.02, 0, 0, 0, false);
    // Mirror glass and polished exhaust tips
    addBody(new THREE.BoxGeometry(0.2, 0.135, 0.008), brushedGunmetal, side * 1.13, 1.41, 0.566, 0, 0, 0, false);
    addBody(new THREE.TorusGeometry(0.062, 0.011, 8, 20), brushedGunmetal, side * 0.6, 0.55, -2.83, 0, 0, 0, false);
  }
  addBody(new THREE.BoxGeometry(1.8, 0.012, 0.012), darkShutlineMat, 0, 1.405, 1.02, 0, 0, 0, false);

  // Soft contact shadow: grounds the truck on the road (static gradient, no noise)
  const aoCanvas = document.createElement('canvas');
  aoCanvas.width = 128;
  aoCanvas.height = 256;
  const aoCtx = aoCanvas.getContext('2d')!;
  aoCtx.shadowColor = 'rgba(0,0,0,0.95)';
  aoCtx.shadowBlur = 26;
  aoCtx.shadowOffsetX = 256;
  aoCtx.fillRect(-256 + 28, 36, 72, 184);
  const contact = new THREE.Mesh(
    new THREE.PlaneGeometry(3.1, 7.0),
    new THREE.MeshBasicMaterial({
      map: new THREE.CanvasTexture(aoCanvas),
      transparent: true,
      opacity: 0.6,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    }),
  );
  contact.rotation.x = -Math.PI / 2;
  contact.position.y = -REST - RADIUS + 0.035;
  contact.matrixAutoUpdate = false;
  contact.updateMatrix();
  root.add(contact);

  // Finalizza tutti i batch statici dentro bodySuspension (1 mesh per materiale!)
  const bodyMeshes: THREE.Object3D[] = [];
  for (const [mat, entry] of bodyBatches) {
    const mergedGeo = mergeAndDispose(entry.geos);
    const mesh = new THREE.Mesh(mergedGeo, mat);
    bodyMeshes.push(mesh);
    mesh.castShadow = entry.castShadow;
    mesh.receiveShadow = !NO_RECEIVE_SHADOW_MATS.has(mat);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    bodySuspension.add(mesh);
  }

  // --- TERGICRISTALLI 3D DI DIMENSIONI REALI (56 cm lato guida + 52 cm passeggero, montati sul piano parabrezza) ---
  const wiperPlane = new THREE.Group();
  wiperPlane.name = 'Windshield_Wiper_Plane';
  wiperPlane.position.set(0, 1.60 + BODY_Y_OFFSET, 0.84);
  wiperPlane.rotation.x = -0.52;
  bodySuspension.add(wiperPlane);

  const wiperRubberMat = new THREE.MeshStandardMaterial({
    color: 0x0b0c0e,
    roughness: 0.92,
    metalness: 0.02,
  });

  function buildRealWiper(pivotX: number, bladeLen: number, armReach: number): THREE.Group {
    const pivot = new THREE.Group();
    // Flush on outer windshield surface (glass half-thickness = 0.010m -> mount at +0.015m)
    pivot.position.set(pivotX, -0.332, 0.015);
    wiperPlane.add(pivot);

    // Braccio metallico rastremato con snodo a molla e gancio a J (profilo snello OEM)
    const armGeo = mergeAndDispose([
      // Testa dello snodo a molla
      bakePart(new THREE.BoxGeometry(0.056, 0.020, 0.015), -0.028, 0, 0.013),
      // Braccio principale in acciaio nero satinato
      bakePart(new THREE.BoxGeometry(armReach, 0.010, 0.008), -armReach * 0.5 - 0.036, 0.005, 0.013, 0, 0, -0.025),
      // Clip centrale di attacco alla spazzola aerodinamica
      bakePart(new THREE.BoxGeometry(0.040, 0.015, 0.014), -armReach - 0.018, 0.008, 0.011),
    ]);
    const armMesh = new THREE.Mesh(armGeo, glossPianoBlack);
    armMesh.castShadow = false;
    armMesh.receiveShadow = false;
    armMesh.matrixAutoUpdate = false;
    armMesh.updateMatrix();
    pivot.add(armMesh);

    // Perno protettivo + spazzola aerodinamica frameless "beam blade" + labbro in gomma (batched -> 1 draw call, 0 shadow bloat!)
    const bladeCenter = -(armReach + 0.01);
    const bladeGeo = mergeAndDispose([
      // Perno di fissaggio + cappuccio protettivo sulla base del parabrezza
      bakePart(new THREE.CylinderGeometry(0.019, 0.023, 0.024, 10), 0, 0, 0.008, Math.PI / 2, 0, 0),
      // Dorso rigido aerodinamico sagomato
      bakePart(new THREE.BoxGeometry(bladeLen, 0.010, 0.009), bladeCenter, 0.010, 0.007),
      // Spoiler superiore antivento
      bakePart(new THREE.BoxGeometry(bladeLen * 0.94, 0.005, 0.007), bladeCenter, 0.014, 0.010, 0.35),
      // Tappini terminali spazzola
      bakePart(new THREE.BoxGeometry(0.014, 0.012, 0.010), bladeCenter - bladeLen * 0.5, 0.010, 0.007),
      bakePart(new THREE.BoxGeometry(0.014, 0.012, 0.010), bladeCenter + bladeLen * 0.5, 0.010, 0.007),
      // Labbro tergente in gomma nera aderente al vetro
      bakePart(new THREE.BoxGeometry(bladeLen * 0.98, 0.005, 0.006), bladeCenter, 0.006, 0.001),
    ]);
    const bladeMesh = new THREE.Mesh(bladeGeo, wiperRubberMat);
    bladeMesh.castShadow = false;
    bladeMesh.receiveShadow = false;
    bladeMesh.matrixAutoUpdate = false;
    bladeMesh.updateMatrix();
    pivot.add(bladeMesh);

    return pivot;
  }

  // Lato guida (+X = 0.54): spazzola reale da 55 cm (raggio max 0.64m -> sfiora il tetto a 3 cm!)
  // Lato passeggero (-X = -0.06): spazzola reale da 51 cm (raggio max 0.60m -> copre centro e lato destro)
  const wiperDriver = buildRealWiper(0.54, 0.55, 0.355);
  const wiperPassenger = buildRealWiper(-0.06, 0.51, 0.335);
  const WIPER_PARK_ANGLE = -0.07; // 4° sopra l'orizzontale a riposo alla base del parabrezza
  const WIPER_DRIVER_ARC = -1.42; // ~81° di corsa fino al montante A sinistro
  const WIPER_PASSENGER_ARC = -1.36; // ~78° di corsa sincronizzata
  wiperDriver.rotation.z = WIPER_PARK_ANGLE;
  wiperPassenger.rotation.z = WIPER_PARK_ANGLE;

  // --- VOLANTE ANIMATO + TACHIMETRO/CONTAGIRI HD LEGGIBILE IN VISTA CABINA ---
  const steeringPivot = new THREE.Group();
  steeringPivot.position.set(0.40, 1.325 + BODY_Y_OFFSET, 0.465);
  steeringPivot.rotation.x = 0.36;
  bodySuspension.add(steeringPivot);

  const steeringWheelGeo = mergeAndDispose([
    bakePart(new THREE.TorusGeometry(0.148, 0.018, 8, 22), 0, 0, 0),
    bakePart(new THREE.CylinderGeometry(0.044, 0.044, 0.026, 12), 0, 0, 0, Math.PI / 2),
    bakePart(new THREE.BoxGeometry(0.27, 0.022, 0.015), 0, -0.012, 0),
    bakePart(new THREE.BoxGeometry(0.024, 0.12, 0.015), 0, -0.070, 0),
  ]);
  const steeringWheel = new THREE.Mesh(steeringWheelGeo, satinCharcoalTrim);
  steeringPivot.add(steeringWheel);

  // Quadro strumenti HD 512x256 (Tachimetro analogico + Display digitale marcia/velocità + Contagiri RPM reale!)
  const gaugeCanvas = document.createElement('canvas');
  gaugeCanvas.width = 512;
  gaugeCanvas.height = 256;
  const gCtx = gaugeCanvas.getContext('2d')!;
  const gaugesTex = new THREE.CanvasTexture(gaugeCanvas);
  gaugesTex.colorSpace = THREE.SRGBColorSpace;
  gaugesTex.generateMipmaps = false;
  gaugesTex.minFilter = THREE.LinearFilter;
  gaugesTex.magFilter = THREE.LinearFilter;
  const gaugePanel = new THREE.Mesh(
    new THREE.PlaneGeometry(0.41, 0.165),
    new THREE.MeshBasicMaterial({ map: gaugesTex }),
  );
  // Posizionato sopra il piantone sterzo e inclinato verso gli occhi del guidatore: 100% leggibile in Cab View!
  gaugePanel.position.set(0.40, 1.472 + BODY_Y_OFFSET, 0.675);
  gaugePanel.rotation.set(-0.22, Math.PI, 0);
  gaugePanel.matrixAutoUpdate = false;
  gaugePanel.updateMatrix();
  bodySuspension.add(gaugePanel);

  // Offscreen static dial backdrop cache (rebuilt ONLY when mph or lightsOn changes -> ~10x faster cab updates!)
  const gaugeBgCanvas = document.createElement('canvas');
  gaugeBgCanvas.width = 512;
  gaugeBgCanvas.height = 256;
  const gBgCtx = gaugeBgCanvas.getContext('2d')!;
  let bgMph: boolean | null = null;
  let bgLights: boolean | null = null;

  let shownSpeedVal = -1;
  let shownRpmQ = -1;
  let shownGear = '';
  let shownLight = false;
  let shownWiper = false;
  let shownMph = false;
  let gaugeTimer = 0.1;

  function drawStaticDial(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    rad: number,
    maxLabel: number,
    stepLabel: number,
    unit: string,
    isRpm: boolean,
    lightsOn: boolean,
  ): void {
    const startA = Math.PI * 0.74;
    const sweepA = Math.PI * 1.52;

    // Bezel metallico scuro + fondo quadrante
    ctx.fillStyle = '#0c0f15';
    ctx.beginPath();
    ctx.arc(cx, cy, rad + 6, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = lightsOn ? '#475569' : '#334155';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(cx, cy, rad + 4, 0, Math.PI * 2);
    ctx.stroke();

    // Arco scala principale
    ctx.strokeStyle = lightsOn ? '#94a3b8' : '#64748b';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(cx, cy, rad, startA, startA + sweepA);
    ctx.stroke();

    // Zona rossa per RPM >= 5500
    if (isRpm) {
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(cx, cy, rad - 3, startA + sweepA * 0.78, startA + sweepA);
      ctx.stroke();
    }

    // Tacche principali e secondarie + numeri leggibili
    const majorCount = Math.round(maxLabel / stepLabel);
    const totalTicks = majorCount * 2;
    ctx.font = '600 13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let t = 0; t <= totalTicks; t++) {
      const frac = t / totalTicks;
      const a = startA + sweepA * frac;
      const isMajor = t % 2 === 0;
      const redZone = isRpm && frac >= 0.78;
      ctx.strokeStyle = redZone ? '#f87171' : isMajor ? '#f1f5f9' : '#64748b';
      ctx.lineWidth = isMajor ? 2.6 : 1.4;
      const rIn = isMajor ? rad - 13 : rad - 8;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * rIn, cy + Math.sin(a) * rIn);
      ctx.lineTo(cx + Math.cos(a) * (rad - 1), cy + Math.sin(a) * (rad - 1));
      ctx.stroke();

      if (isMajor) {
        const lbl = Math.round(frac * maxLabel);
        ctx.fillStyle = redZone ? '#fca5a5' : '#e2e8f0';
        ctx.fillText(String(lbl), cx + Math.cos(a) * (rad - 24), cy + Math.sin(a) * (rad - 24));
      }
    }

    // Etichetta unità in basso
    ctx.fillStyle = '#94a3b8';
    ctx.font = '700 12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(unit, cx, cy + rad * 0.62);
  }

  function rebuildGaugeBackdrop(mph: boolean, lightsOn: boolean): void {
    bgMph = mph;
    bgLights = lightsOn;

    gBgCtx.fillStyle = '#07090d';
    gBgCtx.fillRect(0, 0, 512, 256);

    const maxSpd = mph ? 100 : 160;
    drawStaticDial(gBgCtx, 108, 134, 84, maxSpd, 20, mph ? 'MPH' : 'KM/H', false, lightsOn);
    drawStaticDial(gBgCtx, 404, 134, 84, 7, 1, 'RPM ×1000', true, lightsOn);

    // Schermo digitale centrale (stile Ford Raptor)
    gBgCtx.fillStyle = '#0d121a';
    gBgCtx.strokeStyle = '#334155';
    gBgCtx.lineWidth = 2;
    gBgCtx.fillRect(206, 48, 100, 160);
    gBgCtx.strokeRect(206, 48, 100, 160);

    gBgCtx.fillStyle = '#94a3b8';
    gBgCtx.font = '600 12px system-ui, sans-serif';
    gBgCtx.textAlign = 'center';
    gBgCtx.textBaseline = 'middle';
    gBgCtx.fillText(mph ? 'MPH' : 'KM/H', 256, 144);

    if (lightsOn) {
      gBgCtx.fillStyle = '#38bdf8';
      gBgCtx.beginPath();
      gBgCtx.arc(234, 70, 6, 0, Math.PI * 2);
      gBgCtx.fill();
    }
  }

  function drawNeedle(cx: number, cy: number, rad: number, val: number, lightsOn: boolean): void {
    const startA = Math.PI * 0.74;
    const sweepA = Math.PI * 1.52;
    const clamped = Math.max(0, Math.min(1, val));
    const ang = startA + sweepA * clamped;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);

    gCtx.save();
    gCtx.strokeStyle = '#ff3b30';
    gCtx.shadowColor = '#ff453a';
    gCtx.shadowBlur = lightsOn ? 10 : 5;
    gCtx.lineWidth = 4;
    gCtx.lineCap = 'round';
    gCtx.beginPath();
    gCtx.moveTo(cx - ca * 14, cy - sa * 14);
    gCtx.lineTo(cx + ca * (rad - 11), cy + sa * (rad - 11));
    gCtx.stroke();
    gCtx.restore();

    gCtx.fillStyle = '#e2e8f0';
    gCtx.beginPath();
    gCtx.arc(cx, cy, 8, 0, Math.PI * 2);
    gCtx.fill();
    gCtx.fillStyle = '#1e293b';
    gCtx.beginPath();
    gCtx.arc(cx, cy, 3.5, 0, Math.PI * 2);
    gCtx.fill();
  }

  function drawGauges(
    speedMs: number,
    rpmNorm: number,
    gearLabel: string,
    lightsOn: boolean,
    wiperOn: boolean,
    dt: number,
    inCab: boolean,
  ): void {
    // Draw once on initial frame so dash is populated if glimpsed through windshield; skip ALL 512x256 GPU uploads outside cab!
    if (!inCab && shownSpeedVal >= 0) return;

    gaugeTimer += dt;
    const mph = settings.mph;
    const speedDisp = Math.round(Math.abs(speedMs) * (mph ? 2.237 : 3.6));
    const rpmQ = Math.round(rpmNorm * 60);
    if (
      speedDisp === shownSpeedVal &&
      rpmQ === shownRpmQ &&
      gearLabel === shownGear &&
      lightsOn === shownLight &&
      wiperOn === shownWiper &&
      mph === shownMph
    ) {
      return;
    }
    if (gaugeTimer < 0.04 && shownSpeedVal >= 0) return;
    gaugeTimer = 0;
    shownSpeedVal = speedDisp;
    shownRpmQ = rpmQ;
    shownGear = gearLabel;
    shownLight = lightsOn;
    shownWiper = wiperOn;
    shownMph = mph;

    if (bgMph !== mph || bgLights !== lightsOn) {
      rebuildGaugeBackdrop(mph, lightsOn);
    }

    gCtx.drawImage(gaugeBgCanvas, 0, 0);

    const maxSpd = mph ? 100 : 160;
    drawNeedle(108, 134, 84, speedDisp / maxSpd, lightsOn);
    drawNeedle(404, 134, 84, rpmNorm, lightsOn);

    // Velocità digitale grande + indicatore marcia attiva (P / R / D1..D5)
    gCtx.textAlign = 'center';
    gCtx.textBaseline = 'middle';
    gCtx.fillStyle = '#f8fafc';
    gCtx.font = '700 42px ui-monospace, Consolas, system-ui, sans-serif';
    gCtx.fillText(String(speedDisp), 256, 114);

    gCtx.fillStyle = '#e8a33d';
    gCtx.font = '700 24px ui-monospace, Consolas, system-ui, sans-serif';
    gCtx.fillText(gearLabel, 256, 184);

    if (wiperOn) {
      gCtx.strokeStyle = '#67e8f9';
      gCtx.lineWidth = 2.4;
      gCtx.beginPath();
      gCtx.arc(278, 76, 9, Math.PI * 1.15, Math.PI * 1.85);
      gCtx.stroke();
      gCtx.beginPath();
      gCtx.moveTo(278, 76);
      gCtx.lineTo(283, 66);
      gCtx.stroke();
    }

    gaugesTex.needsUpdate = true;
  }

  // --- BACKWARD-FACING REAR BRAKE SPOTLIGHT (aimed strictly behind & down onto asphalt -> ZERO false red glow on tailgate/emblem/rear window, AND drops global NUM_POINT_LIGHTS to 0!) ---
  const brakeLight = new THREE.SpotLight(0xff1616, 0, 11, Math.PI * 0.38, 0.92, 1.5);
  brakeLight.position.set(0, 0.86 + BODY_Y_OFFSET, -2.84);
  brakeLight.target.position.set(0, -1.6 + BODY_Y_OFFSET, -8.5);
  brakeLight.castShadow = false;
  bodySuspension.add(brakeLight, brakeLight.target);

  // --- FARI ANTERIORI FUNZIONANTI (SpotLight + Fasci Volumetrici Fresnel Morbidi) ---
  const headlights: THREE.SpotLight[] = [];
  const beamMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    uniforms: {
      opacity: { value: 0.0 },
      color: { value: new THREE.Color(0xf6f9ff) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      varying float vAlong;
      void main() {
        vAlong = clamp(uv.y, 0.0, 1.0);
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vec3 nView = normalMatrix * normal;
        float nLen = length(nView);
        vNormalView = nLen > 1e-4 ? nView / nLen : vec3(0.0, 0.0, 1.0);
        float vLen = length(mvPos.xyz);
        vViewDir = vLen > 1e-4 ? -mvPos.xyz / vLen : vec3(0.0, 0.0, 1.0);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float opacity;
      uniform vec3 color;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      varying float vAlong;
      void main() {
        float nLen = length(vNormalView);
        float vLen = length(vViewDir);
        if (nLen < 1e-4 || vLen < 1e-4) discard;
        float ndv = clamp(abs(dot(vNormalView / nLen, vViewDir / vLen)), 0.0, 1.0);
        float edge = pow(max(1e-4, ndv), 2.6);
        float nearFade = smoothstep(1.0, 0.84, vAlong);
        float farFade = pow(max(1e-4, vAlong), 2.1);
        float a = clamp(edge * nearFade * farFade * opacity, 0.0, 1.0);
        if (a < 0.002) discard;
        gl_FragColor = vec4(color * a * 1.4, a);
      }
    `,
  });

  const beamParts: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    const spot = new THREE.SpotLight(0xf6f9ff, 0, 92, Math.PI * 0.22, 0.62, 1.35);
    spot.position.set(side * 0.80, 1.08 + BODY_Y_OFFSET, 2.65);
    spot.target.position.set(side * 1.05, 0.25 + BODY_Y_OFFSET, 24);
    spot.castShadow = false;
    spot.shadow.mapSize.set(512, 512);
    spot.shadow.bias = -0.0005;
    bodySuspension.add(spot, spot.target);
    headlights.push(spot);

    const cone = new THREE.CylinderGeometry(0.14, 2.1, 14, 20, 1, true);
    cone.translate(0, -7, 0);
    cone.rotateX(-Math.PI / 2);
    beamParts.push(bakePart(cone, side * 0.80, 1.08 + BODY_Y_OFFSET, 2.66, 0.06, 0, 0));
  }
  const beamMesh = new THREE.Mesh(mergeAndDispose(beamParts), beamMat);
  beamMesh.renderOrder = 3;
  beamMesh.visible = false;
  beamMesh.matrixAutoUpdate = false;
  beamMesh.updateMatrix();
  bodySuspension.add(beamMesh);

  // =================================================================
  // H. RUOTE OFF-ROAD 35" IPER-DETTAGLIATE (LATHE + 60 TASSELLI 3D + 6 DOPPIE RAZZE + PINZE ROSSE)
  //    Batched per materiale (3 draw call/ruota + pinza, 25x meno triangoli su tasselli e zero shadow bloat!)
  // =================================================================
  const sharedTireGeo = createTireLatheGeometry();

  function buildWheelGeometries(isLeft: boolean) {
    const outSign = isLeft ? 1 : -1;
    const rubberGeos: THREE.BufferGeometry[] = [bakePart(sharedTireGeo, 0, 0, 0, 0, 0, 0, false)];
    const rimGeos: THREE.BufferGeometry[] = [];
    const metalGeos: THREE.BufferGeometry[] = [];

    // Constant UV on tread lugs zeroes bump gradient so sidewall bump stays cleanly on the tire carcass
    const flattenUV = (g: THREE.BufferGeometry) => {
      const uv = g.getAttribute('uv');
      for (let i = 0; i < uv.count; i++) uv.setXY(i, 0.5, 0.5);
      return g;
    };
    const lugProto = flattenUV(new THREE.BoxGeometry(WHEEL_WIDTH * 0.40, 0.030, 0.072));
    const shoulderProto = flattenUV(new THREE.BoxGeometry(0.045, 0.045, 0.055));

    // 24x2 tasselli 3D battistrada + 12 tasselli laterali spalla (merged into tire mesh -> 1 draw call!)
    const numTreads = 24;
    for (let i = 0; i < numTreads; i++) {
      const baseAngle = (i / numTreads) * Math.PI * 2;
      const offsets = [-0.088, 0.088];
      for (let rowIdx = 0; rowIdx < 2; rowIdx++) {
        const a = baseAngle + rowIdx * (Math.PI / numTreads);
        const ty = Math.cos(a) * (WHEEL_RADIUS - 0.010);
        const tz = Math.sin(a) * (WHEEL_RADIUS - 0.010);
        rubberGeos.push(bakePart(lugProto, offsets[rowIdx]!, ty, tz, -a, 0, 0, false));
      }
      if (i % 2 === 0) {
        const sa = baseAngle;
        const sy = Math.cos(sa) * (WHEEL_RADIUS - 0.052);
        const sz = Math.sin(sa) * (WHEEL_RADIUS - 0.052);
        rubberGeos.push(bakePart(shoulderProto, outSign * (WHEEL_WIDTH * 0.48), sy, sz, -sa, 0, 0, false));
      }
    }
    lugProto.dispose();
    shoulderProto.dispose();

    // Cerchio in lega concavo nero lucido (barrel + lip + 6 doppie razze + mozzo)
    rimGeos.push(
      bakePart(new THREE.CylinderGeometry(0.305, 0.305, WHEEL_WIDTH * 0.84, 28, 1, true), 0, 0, 0, 0, 0, Math.PI / 2),
      bakePart(new THREE.TorusGeometry(0.3, 0.02, 8, 30), outSign * (WHEEL_WIDTH * 0.40), 0, 0, 0, Math.PI / 2, 0),
      bakePart(new THREE.CylinderGeometry(0.068, 0.078, 0.055, 12), outSign * (WHEEL_WIDTH * 0.28), 0, 0, 0, 0, Math.PI / 2),
    );
    const spokeProto = new THREE.BoxGeometry(0.028, 0.25, 0.028);
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      for (const spread of [-0.14, 0.14]) {
        const sa = a + spread;
        rimGeos.push(
          bakePart(
            spokeProto,
            outSign * (WHEEL_WIDTH * 0.34),
            Math.cos(sa) * 0.172,
            Math.sin(sa) * 0.172,
            -sa,
            0,
            outSign * 0.22,
            false,
          ),
        );
      }
    }
    spokeProto.dispose();

    // 6 dadi ruota gunmetal + disco freno ventilato
    const nutProto = new THREE.CylinderGeometry(0.011, 0.011, 0.028, 6);
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      metalGeos.push(
        bakePart(nutProto, outSign * (WHEEL_WIDTH * 0.31), Math.cos(a) * 0.048, Math.sin(a) * 0.048, 0, 0, Math.PI / 2, false),
      );
    }
    nutProto.dispose();
    // Beadlock bolts around the rim lip
    const boltProto = new THREE.SphereGeometry(0.011, 6, 4);
    for (let i = 0; i < 18; i++) {
      const a = (i / 18) * Math.PI * 2;
      metalGeos.push(bakePart(boltProto, outSign * (WHEEL_WIDTH * 0.45), Math.cos(a) * 0.3, Math.sin(a) * 0.3, 0, 0, 0, false));
    }
    boltProto.dispose();
    metalGeos.push(
      bakePart(new THREE.CylinderGeometry(0.205, 0.205, 0.026, 18), -outSign * 0.035, 0, 0, 0, 0, Math.PI / 2),
    );

    return {
      tire: mergeAndDispose(rubberGeos),
      rim: mergeAndDispose(rimGeos),
      metal: mergeAndDispose(metalGeos),
    };
  }

  const leftWheelGeos = buildWheelGeometries(true);
  const rightWheelGeos = buildWheelGeometries(false);
  sharedTireGeo.dispose();
  const caliperGeo = new RoundedBoxGeometry(0.075, 0.145, 0.095, 1, 0.018);

  const wheelNodes = WHEEL_MOUNTS.map((spec, i) => {
    const outSign = spec.isLeft ? 1 : -1;
    const geos = spec.isLeft ? leftWheelGeos : rightWheelGeos;

    const mount = new THREE.Group();
    mount.name = spec.isFront
      ? spec.isLeft
        ? 'Wheel_FL_Steer'
        : 'Wheel_FR_Steer'
      : spec.isLeft
        ? 'Wheel_RL_Mount'
        : 'Wheel_RR_Mount';
    mount.position.set(spec.x, -REST, spec.z);
    root.add(mount);

    const spin = new THREE.Group();
    spin.name = ['Wheel_FL_Spin', 'Wheel_FR_Spin', 'Wheel_RL_Spin', 'Wheel_RR_Spin'][i]!;
    mount.add(spin);

    const tireMesh = new THREE.Mesh(geos.tire, tireRubberMat);
    tireMesh.castShadow = true;
    tireMesh.receiveShadow = true;
    tireMesh.matrixAutoUpdate = false;
    tireMesh.updateMatrix();
    const rimMesh = new THREE.Mesh(geos.rim, brushedGunmetal);
    rimMesh.castShadow = false;
    rimMesh.receiveShadow = true;
    rimMesh.matrixAutoUpdate = false;
    rimMesh.updateMatrix();
    const metalMesh = new THREE.Mesh(geos.metal, brushedGunmetal);
    metalMesh.castShadow = false;
    metalMesh.receiveShadow = false;
    metalMesh.matrixAutoUpdate = false;
    metalMesh.updateMatrix();
    spin.add(tireMesh, rimMesh, metalMesh);

    // Pinza freno sportiva rossa fissa (sterza con la ruota ma NON ruota col battistrada!)
    const caliper = new THREE.Mesh(caliperGeo, caliperCrimsonMat);
    caliper.position.set(-outSign * 0.035, 0.05, -0.155);
    caliper.name = spec.isLeft ? 'Brake_Caliper_L' : 'Brake_Caliper_R';
    caliper.matrixAutoUpdate = false;
    caliper.updateMatrix();
    mount.add(caliper);

    return { mount, spin, spec };
  });

  // Detailed GLB pickup: replaces the procedural body and wheels once loaded (they stay as fallback)
  loadTruckModel({
    body: bodySuspension,
    procedural: [...bodyMeshes, plate, rearAxleMesh],
    wheels: wheelNodes,
    yOffset: BODY_Y_OFFSET,
    radius: RADIUS,
    swap: {
      MatteBlack_Paint: matteBlackPaint,
      PianoBlack_Trim: glossPianoBlack,
      Tinted_Auto_Glass: tintedGlassMat,
      Headlight_Clear_Lens: clearLensMat,
      Taillight_Smoked_Lens: smokedTailLensMat,
      Headlight_DRL_Mat: drlLedMat,
      Headlight_Projector_Mat: projectorLedMat,
      Brake_LED_Mat: brakeLedMat,
      Third_Brake_LED_Mat: brakeLedMat,
      Reverse_LED_Mat: reverseLedMat,
    },
    windshield: windshieldGlassMat,
    paint: matteBlackPaint,
  });

  // Metodi rigging preservati fedelmente da MODELLO_PICKUP.html
  function setBraking(isBraking: boolean, lightsOn: boolean, nightDark = 0): void {
    if (isBraking) {
      brakeLedMat.emissiveIntensity = 5.2;
      // Soft realistic red brake wash behind bumper on asphalt (richer at night/storms, zero glow on vehicle body!)
      brakeLight.intensity = 1.6 + nightDark * 5.4;
    } else {
      brakeLedMat.emissiveIntensity = lightsOn ? 1.15 : 0.65;
      brakeLight.intensity = 0;
    }
  }

  function setReversing(isReversing: boolean): void {
    reverseLedMat.emissiveIntensity = isReversing ? 4.2 : 0.0;
  }

  // Telemetria zero-allocazioni per particelle, fari sul grano/pioggia e audio
  const telemetry: TruckTelemetry = {
    wheelWorldPos: WHEEL_MOUNTS.map(() => new THREE.Vector3()),
    wheelGrounded: [true, true, true, true],
    exhaustWorldPos: new THREE.Vector3(),
    exhaustDir: new THREE.Vector3(),
    headlightPos: new THREE.Vector3(),
    headlightDir: new THREE.Vector3(0, 0, 1),
    headlightPower: 0,
    braking: false,
    reversing: false,
    dirtiness: 0,
    wiperActive: false,
    wiperSweep: 0,
    wiperPhase: 0,
    wiperPeriod: 1.5,
  };

  let dirtiness = 0;
  let wheelAngle = 0;
  let prevSpeed = 0;
  let pitch = 0;
  let exhaustSide = 0;
  let manualLights: boolean | null = null;
  let headlightShadowEnabled = false;
  let wiperPhase = 0;
  let wiperPause = 0;
  let wiperRunning = false;
  const tmpForward = new THREE.Vector3();
  const tmpColor = new THREE.Color();

  let currentPaintHex: number | null = null;
  function setPaintColor(hex: number | null): void {
    if (hex === currentPaintHex) return;
    currentPaintHex = hex;
    if (hex === null) {
      matteBlackPaint.color.setHex(0x111316);
    } else {
      matteBlackPaint.color.setHex(hex);
    }
  }

  function toggleHeadlights(): boolean {
    manualLights = manualLights === null ? true : !manualLights;
    return manualLights;
  }

  function applyQuality(_profile: QualityProfile): void {
    // Keep SpotLight shadow count constant (0) across all tiers so switching quality NEVER triggers
    // a 5-10s synchronous ANGLE/D3D11 recompilation of every PBR material shader in the scene!
    headlightShadowEnabled = false;
    headlights[0]!.castShadow = false;
    headlights[1]!.castShadow = false;
  }

  function update(
    physics: ReturnType<typeof createPhysics>,
    dt: number,
    weather: Weather,
    _wind: WindSystem,
    controls: { throttle: number; handbrake: boolean },
    engineInfo?: { gear: number; rpm: number } | null,
    inCab = true,
  ): void {
    const { state, vehicle } = physics;
    root.position.copy(physics.position);
    root.quaternion.copy(physics.rotation);
    contact.visible = state.grounded; // never floating while airborne

    // 1. Sterzata ruote anteriori + rotazione 4 ruote + sospensioni verticali Rapier3D
    const wheelSpeed = state.grounded ? state.speed : controls.throttle * 12;
    wheelAngle += (wheelSpeed / WHEEL_RADIUS) * dt;
    if (wheelAngle > 6283.185 || wheelAngle < -6283.185) wheelAngle %= 6283.185;
    let rearLeftY = -REST;
    let rearRightY = -REST;

    for (let i = 0; i < wheelNodes.length; i++) {
      const node = wheelNodes[i]!;
      const susp = vehicle.wheelSuspensionLength(i) ?? REST;
      const clampedSusp = THREE.MathUtils.clamp(susp, 0.14, REST + 0.30);
      node.mount.position.y = -clampedSusp;
      if (node.spec.isFront) {
        node.mount.rotation.y = state.steer;
      } else if (node.spec.isLeft) {
        rearLeftY = -clampedSusp;
      } else {
        rearRightY = -clampedSusp;
      }
      node.spin.rotation.x = wheelAngle;
      telemetry.wheelGrounded[i] = susp < REST + 0.28;
    }

    // Articolazione realistica assale rigido posteriore in base alle sospensioni RL/RR
    rearAxleGroup.position.y = (rearLeftY + rearRightY) * 0.5;
    rearAxleGroup.rotation.z = Math.atan2(rearLeftY - rearRightY, 1.98);

    // 2. Beccheggio dinamico sospensioni su accelerazione/frenata (solo a ruote a terra, mai in aria nel tornado!)
    const braking = controls.handbrake || (state.grounded && controls.throttle * state.speed < -0.6);
    const reversing = state.grounded && controls.throttle < -0.1 && state.speed < 0.35 && !controls.handbrake;
    const measuredAccel = state.grounded && dt > 0.0005 ? THREE.MathUtils.clamp((state.speed - prevSpeed) / dt, -26, 20) : 0;
    const pedalImpulse = state.grounded ? (braking ? -Math.sign(state.speed || 1) * 10 : controls.throttle * 6) : 0;
    const accelNow = measuredAccel * 0.7 + pedalImpulse * 0.3;
    prevSpeed = state.grounded ? state.speed : 0;

    const targetPitch = THREE.MathUtils.clamp(-accelNow * 0.0022, -0.04, 0.04);
    pitch = THREE.MathUtils.lerp(pitch, targetPitch, Math.min(1, dt * 7.5));
    bodySuspension.rotation.x = pitch;

    // Volante sincronizzato con la sterzata
    steeringWheel.rotation.z = -state.steer * 4.8;

    // 3. Fari anteriori (C-DRL + doppi proiettori LED + fendinebbia + SpotLight + fasci Fresnel)
    const autoOn = weather.night > 0.12 || weather.env.dark.value > 0.35 || weather.rain > 0.15;
    const lightsOn = manualLights ?? autoOn;
    const targetHL = lightsOn ? 1.0 : 0.0;
    telemetry.headlightPower += (targetHL - telemetry.headlightPower) * Math.min(1, dt * 8);

    const hlVal = telemetry.headlightPower;
    drlLedMat.emissiveIntensity = 1.6 + hlVal * 1.1;
    projectorLedMat.emissiveIntensity = 0.35 + hlVal * 3.4;

    const spotIntensity = hlVal * (8 + weather.night * 68 + weather.env.dark.value * 14);
    headlights[0]!.intensity = spotIntensity;
    headlights[1]!.intensity = spotIntensity;
    headlights[0]!.castShadow = headlightShadowEnabled && hlVal > 0.2;

    const beamVis = hlVal * (0.04 + weather.fog * 0.09 + weather.rain * 0.08 + weather.night * 0.14);
    beamMat.uniforms.opacity!.value = Math.min(0.24, beamVis);
    beamMesh.visible = beamVis > 0.01;

    // 4. Luci freni (C-bar + terzo stop + luce ambiente asfalto) & retromarcia (da MODELLO_PICKUP.html!)
    telemetry.braking = braking;
    telemetry.reversing = reversing;
    setBraking(braking, lightsOn, Math.min(1, weather.night + weather.env.dark.value * 0.45));
    setReversing(reversing);

    // 5. Reazione dinamica della vernice nero opaco a pioggia e fango
    const wet = weather.env.wet.value;
    // Own reference to the sky map so envMapIntensity can boost the paint reflections
    if (scene.environment && matteBlackPaint.envMap !== scene.environment) {
      matteBlackPaint.envMap = scene.environment;
      matteBlackPaint.needsUpdate = true;
    }
    matteBlackPaint.clearcoatRoughness = THREE.MathUtils.lerp(0.14, 0.04, wet);
    matteBlackPaint.roughness = THREE.MathUtils.lerp(0.44, 0.24, wet);
    matteBlackPaint.envMapIntensity = THREE.MathUtils.lerp(1.9, 2.3, wet);

    const wetRain = Math.max(weather.rain, weather.hail);
    if (state.surface !== 'asphalt') {
      const rate = (state.surface === 'dirt' ? 1.4 : 0.9) * (1 + wet * 1.8);
      dirtiness = Math.min(1, dirtiness + (Math.abs(state.speed) * dt * rate) / 1400);
    } else if (wetRain > 0.2) {
      dirtiness = Math.max(0.05, dirtiness - wetRain * dt * 0.025);
    }
    telemetry.dirtiness = dirtiness;
    tmpColor.copy(trimBaseColor).lerp(mudColor, dirtiness * 0.65);
    satinCharcoalTrim.color.copy(tmpColor);
    satinCharcoalTrim.roughness = THREE.MathUtils.lerp(0.78, 0.34, wet * 0.7);
    interiorLeatherMat.emissiveIntensity = 0.14 + weather.night * 0.32 + weather.env.dark.value * 0.16;

    // 5b. Tergicristalli automatici realistici (si avviano appena inizia a piovere/grandinare e si parcheggiano a fine corsa!)
    const precip = Math.min(1, Math.max(weather.rain, weather.hail));
    const raining = precip > 0.02;
    // Cadenza adattiva: pioggia leggera intermittente -> media continua -> tempesta rapida
    const wiperPeriod = THREE.MathUtils.lerp(1.48, 0.70, Math.pow(precip, 0.85));
    telemetry.wiperPeriod = wiperPeriod;

    if (raining) {
      if (!wiperRunning) {
        if (wiperPause > 0) {
          wiperPause -= dt;
        } else {
          wiperRunning = true;
          wiperPhase = 0;
        }
      }
    }

    if (wiperRunning) {
      wiperPhase += dt / wiperPeriod;
      if (wiperPhase >= 1.0) {
        wiperPhase = 0;
        if (!raining) {
          wiperRunning = false;
          wiperPause = 0;
        } else if (precip < 0.24) {
          // Pioggerella leggera: breve pausa intermittente a fondo corsa come su un pickup reale
          wiperRunning = false;
          wiperPause = THREE.MathUtils.lerp(1.4, 0.12, precip / 0.24);
        }
      }
    }

    // Profilo di corsa morbido sinusoidale (accelerazione graduale al centro, decelerazione dolce ai fine corsa)
    const sweep = wiperRunning ? 0.5 - 0.5 * Math.cos(wiperPhase * Math.PI * 2) : 0;
    telemetry.wiperActive = raining || wiperRunning;
    telemetry.wiperSweep = sweep;
    telemetry.wiperPhase = wiperRunning ? wiperPhase : 0;
    wiperDriver.rotation.z = WIPER_PARK_ANGLE + WIPER_DRIVER_ARC * sweep;
    wiperPassenger.rotation.z = WIPER_PARK_ANGLE + WIPER_PASSENGER_ARC * sweep;

    // Aggiorna solo la matrice mondo del root (evita 30x matrix traversal duplicato prima di renderer.render!)
    root.updateMatrix();
    if (root.parent) {
      root.matrixWorld.multiplyMatrices(root.parent.matrixWorld, root.matrix);
    } else {
      root.matrixWorld.copy(root.matrix);
    }
    for (let i = 0; i < wheelNodes.length; i++) {
      const node = wheelNodes[i]!;
      telemetry.wheelWorldPos[i]!
        .set(node.mount.position.x, node.mount.position.y - WHEEL_RADIUS + 0.06, node.spec.z)
        .applyMatrix4(root.matrixWorld);
    }

    tmpForward.set(0, 0, 1).applyQuaternion(root.quaternion).normalize();
    telemetry.headlightPos.set(0, 1.08 + BODY_Y_OFFSET, 2.62).applyMatrix4(root.matrixWorld);
    telemetry.headlightDir.copy(tmpForward);

    // Alterna tra terminale di scarico sinistro e destro (-0.60 / +0.60) per fumo da doppio scarico!
    exhaustSide = 1 - exhaustSide;
    telemetry.exhaustWorldPos
      .set(exhaustSide ? 0.60 : -0.60, 0.55 + BODY_Y_OFFSET, -2.84)
      .applyMatrix4(root.matrixWorld);
    telemetry.exhaustDir.copy(tmpForward).negate();

    if (inCab || shownSpeedVal < 0) {
      const absSpd = Math.abs(state.speed);
      const gearIdx = Math.max(0, Math.min(GEAR_LABELS.length - 1, (engineInfo?.gear ?? 1) - 1));
      const gearText =
        state.speed < -0.5
          ? 'R'
          : absSpd < 0.35 && Math.abs(controls.throttle) < 0.05
          ? 'P'
          : GEAR_LABELS[gearIdx]!;
      const rpmNorm = engineInfo ? engineInfo.rpm : THREE.MathUtils.clamp(0.11 + (absSpd % 10) * 0.075, 0.1, 0.95);
      drawGauges(state.speed, rpmNorm, gearText, lightsOn, telemetry.wiperActive, dt, inCab);
    }
  }

  return {
    root,
    update,
    applyQuality,
    toggleHeadlights,
    setPaintColor,
    telemetry,
    setBraking: (b: boolean) => setBraking(b, telemetry.headlightPower > 0.5),
    setReversing,
    refs: {
      bodySuspension,
      wheelFLSteer: wheelNodes[0]!.mount,
      wheelFRSteer: wheelNodes[1]!.mount,
      wheelFLSpin: wheelNodes[0]!.spin,
      wheelFRSpin: wheelNodes[1]!.spin,
      wheelRLSpin: wheelNodes[2]!.spin,
      wheelRRSpin: wheelNodes[3]!.spin,
    },
  };
}
