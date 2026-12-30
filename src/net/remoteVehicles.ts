import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { loadGLTFModel } from '../graphics/AssetManager';
import type { Weather } from '../graphics/WeatherSystem';
import type { PlayerInfo, VehicleModelId, VehicleSnapshot } from './types';

// Distance LOD thresholds (metres)
const DETAIL_MAX_DIST = 115;
const SHADOW_MAX_DIST = 85;
const PROXY_MAX_DIST = 650;
const NAMETAG_MAX_DIST = 800;

// Interpolation & dead-reckoning parameters (15-20 Hz snapshots)
const RENDER_DELAY_MS = 65;
const MAX_EXTRAP_MS = 180;
const SNAP_ERROR_DIST_SQ = 35 * 35;
const SNAPSHOT_RING_SIZE = 4;

// Ground-to-Rapier-chassis-COM vertical offset (matches VehicleRenderer.ts BODY_Y_OFFSET)
const CHASSIS_GROUND_Y = -0.86;

interface ModelConfig {
  readonly url: string;
  readonly fallbackWheelRadius: number;
  readonly fallbackWheelX: number;
  readonly fallbackFrontZ: number;
  readonly fallbackRearZ: number;
}

const MODEL_CONFIGS: Record<VehicleModelId, ModelConfig> = {
  pickup: {
    // ?mp=1 avoids colliding with truckModel.ts which mutates/disposes the base GLB cache entry,
    // while still hitting the browser HTTP cache cleanly.
    url: `${import.meta.env.BASE_URL}assets/models/vehicles/pickup_truck.glb?mp=1`,
    fallbackWheelRadius: 0.44,
    fallbackWheelX: 0.93,
    fallbackFrontZ: 1.66,
    fallbackRearZ: -1.62,
  },
  wagon: {
    url: `${import.meta.env.BASE_URL}assets/models/vehicles/country_wagon.glb`,
    fallbackWheelRadius: 0.34,
    fallbackWheelX: 0.84,
    fallbackFrontZ: 1.44,
    fallbackRearZ: -1.42,
  },
  coupe: {
    url: `${import.meta.env.BASE_URL}assets/models/vehicles/muscle_coupe.glb`,
    fallbackWheelRadius: 0.345,
    fallbackWheelX: 0.82,
    fallbackFrontZ: 1.38,
    fallbackRearZ: -1.36,
  },
};

interface BakedRemoteTemplate {
  readonly model: VehicleModelId;
  readonly paintGeo: THREE.BufferGeometry;
  readonly trimGeo: THREE.BufferGeometry | null;
  readonly glassGeo: THREE.BufferGeometry | null;
  readonly headlightGeo: THREE.BufferGeometry | null;
  readonly brakeGeo: THREE.BufferGeometry | null;
  readonly wheelGeo: THREE.BufferGeometry | null;
  readonly wheelRadius: number;
  readonly pivotFL: THREE.Vector3;
  readonly pivotFR: THREE.Vector3;
  readonly pivotRL: THREE.Vector3;
  readonly pivotRR: THREE.Vector3;
}

interface SnapshotSample {
  recvMs: number;
  wx: number;
  wy: number;
  wz: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  vx: number;
  vy: number;
  vz: number;
  steer: number;
  lights: boolean;
  braking: boolean;
}

interface RemoteCarEntry {
  readonly id: string;
  name: string;
  colorHex: number;
  colorCss: string;
  model: VehicleModelId;

  readonly root: THREE.Group;
  readonly detailGroup: THREE.Group;
  readonly proxyMesh: THREE.Mesh;
  readonly nametag: THREE.Sprite;
  nametagMat: THREE.SpriteMaterial;
  nametagTex: THREE.CanvasTexture;

  paintMesh: THREE.Mesh | null;
  headlightMesh: THREE.Mesh | null;
  brakeMesh: THREE.Mesh | null;
  wheelFLSteer: THREE.Group | null;
  wheelFRSteer: THREE.Group | null;
  wheelSpins: THREE.Group[];
  wheelRadius: number;
  hasBakedDetail: boolean;
  lastLights: boolean;
  lastBraking: boolean;

  // Snapshot ring buffer (pre-allocated, zero GC)
  readonly ring: SnapshotSample[];
  ringCount: number;
  ringHead: number;
  hasSnapshot: boolean;

  // Smoothed world-space pose (floating-origin invariant)
  displayWx: number;
  displayWy: number;
  displayWz: number;
  readonly displayQuat: THREE.Quaternion;
  displaySteer: number;
  wheelSpin: number;
}

// ============================================================================
// Geometry Baking & Low-Poly Proxy Builders (Load-Time Only)
// ============================================================================

function prepareGeometry(
  src: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  bakeColor?: THREE.Color,
): THREE.BufferGeometry {
  const g = src.index ? src.toNonIndexed() : src.clone();
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  const count = g.getAttribute('position').count;
  if (!g.getAttribute('uv')) {
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }

  if (bakeColor) {
    const existing = g.getAttribute('color');
    const colArr = new Float32Array(count * 3);
    if (existing) {
      for (let i = 0; i < count; i++) {
        colArr[i * 3] = existing.getX(i) * bakeColor.r;
        colArr[i * 3 + 1] = existing.getY(i) * bakeColor.g;
        colArr[i * 3 + 2] = existing.getZ(i) * bakeColor.b;
      }
    } else {
      for (let i = 0; i < count; i++) {
        colArr[i * 3] = bakeColor.r;
        colArr[i * 3 + 1] = bakeColor.g;
        colArr[i * 3 + 2] = bakeColor.b;
      }
    }
    g.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
  }

  const keepColor = Boolean(bakeColor || g.getAttribute('color'));
  for (const key of Object.keys(g.attributes)) {
    if (key !== 'position' && key !== 'normal' && key !== 'uv' && !(keepColor && key === 'color')) {
      g.deleteAttribute(key);
    }
  }

  g.applyMatrix4(matrix);
  return g;
}

function mergeBucket(geos: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  if (geos.length === 0) return null;
  let anyColor = false;
  for (let i = 0; i < geos.length; i++) {
    if (geos[i]!.getAttribute('color')) {
      anyColor = true;
      break;
    }
  }
  if (anyColor) {
    for (let i = 0; i < geos.length; i++) {
      const g = geos[i]!;
      if (!g.getAttribute('color')) {
        const count = g.getAttribute('position').count;
        const arr = new Float32Array(count * 3);
        arr.fill(1);
        g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
      }
    }
  }
  const merged = mergeGeometries(geos, false);
  for (let i = 0; i < geos.length; i++) geos[i]!.dispose();
  return merged;
}

function buildProxyGeometry(model: VehicleModelId): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const addBox = (w: number, h: number, d: number, y: number, z: number) => {
    const b = new THREE.BoxGeometry(w, h, d);
    const g = b.toNonIndexed();
    b.dispose();
    g.translate(0, y + CHASSIS_GROUND_Y, z);
    parts.push(g);
  };

  if (model === 'pickup') {
    // Lower hull + crew cab + raised hood (~36 tris)
    addBox(1.96, 0.72, 5.25, 0.88, 0.0);
    addBox(1.74, 0.68, 1.85, 1.56, 0.08);
    addBox(1.82, 0.20, 1.50, 1.28, 1.72);
  } else if (model === 'wagon') {
    // Long estate silhouette (~36 tris)
    addBox(1.92, 0.66, 5.05, 0.72, 0.0);
    addBox(1.66, 0.56, 2.75, 1.30, -0.45);
    addBox(1.76, 0.16, 1.35, 1.08, 1.60);
  } else {
    // Low sleek muscle coupe (~36 tris)
    addBox(1.88, 0.60, 4.86, 0.66, 0.0);
    addBox(1.56, 0.48, 1.82, 1.18, -0.22);
    addBox(1.74, 0.14, 1.48, 0.98, 1.52);
  }

  const merged = mergeGeometries(parts, false);
  for (let i = 0; i < parts.length; i++) parts[i]!.dispose();
  merged.computeBoundingSphere();
  return merged;
}

function bakeRemoteTemplate(root: THREE.Object3D, model: VehicleModelId): BakedRemoteTemplate | null {
  const cfg = MODEL_CONFIGS[model];
  root.updateMatrixWorld(true);
  const invRoot = root.matrixWorld.clone().invert();
  const relMat = new THREE.Matrix4();

  const bodyNode = root.getObjectByName('Body_Suspension') ?? root;
  const wheelFLSteer = root.getObjectByName('Wheel_FL_Steer');
  const wheelFRSteer = root.getObjectByName('Wheel_FR_Steer');
  const wheelRLSteer = root.getObjectByName('Wheel_RL_Steer');
  const wheelRRSteer = root.getObjectByName('Wheel_RR_Steer');
  const wheelFLSpin = root.getObjectByName('Wheel_FL_Spin');
  const wheelFRSpin = root.getObjectByName('Wheel_FR_Spin');
  const wheelRLSpin = root.getObjectByName('Wheel_RL_Spin');
  const wheelRRSpin = root.getObjectByName('Wheel_RR_Spin');

  const wheelNodes = new Set<THREE.Object3D>();
  for (const w of [
    wheelFLSteer,
    wheelFRSteer,
    wheelRLSteer,
    wheelRRSteer,
    wheelFLSpin,
    wheelFRSpin,
    wheelRLSpin,
    wheelRRSpin,
  ]) {
    if (w) wheelNodes.add(w);
  }

  const isInsideWheel = (obj: THREE.Object3D): boolean => {
    let p: THREE.Object3D | null = obj;
    while (p) {
      if (wheelNodes.has(p)) return true;
      p = p.parent;
    }
    return false;
  };

  const getPivotInRoot = (node: THREE.Object3D | undefined, fx: number, fy: number, fz: number): THREE.Vector3 => {
    const p = new THREE.Vector3(fx, fy, fz);
    if (node) {
      node.getWorldPosition(p);
      p.applyMatrix4(invRoot);
    }
    return p;
  };

  const pivotFL = getPivotInRoot(
    wheelFLSteer ?? wheelFLSpin,
    cfg.fallbackWheelX,
    cfg.fallbackWheelRadius,
    cfg.fallbackFrontZ,
  );
  const pivotFR = getPivotInRoot(
    wheelFRSteer ?? wheelFRSpin,
    -cfg.fallbackWheelX,
    cfg.fallbackWheelRadius,
    cfg.fallbackFrontZ,
  );
  const pivotRL = getPivotInRoot(
    wheelRLSteer ?? wheelRLSpin,
    cfg.fallbackWheelX,
    cfg.fallbackWheelRadius,
    cfg.fallbackRearZ,
  );
  const pivotRR = getPivotInRoot(
    wheelRRSteer ?? wheelRRSpin,
    -cfg.fallbackWheelX,
    cfg.fallbackWheelRadius,
    cfg.fallbackRearZ,
  );

  // Bake ONE shared wheel BufferGeometry centered at (0,0,0) from Wheel_FL_Spin
  const wheelParts: THREE.BufferGeometry[] = [];
  const fallbackTireCol = new THREE.Color(0x16171a);
  const fallbackRimCol = new THREE.Color(0x7c8490);
  if (wheelFLSpin) {
    const pivotMat = new THREE.Matrix4().makeTranslation(-pivotFL.x, -pivotFL.y, -pivotFL.z);
    wheelFLSpin.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;
      const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as
        | THREE.MeshStandardMaterial
        | undefined;
      const name = mat?.name || '';
      if (name.includes('Brake_Caliper') || name.includes('Brake_Pad')) return;
      relMat.copy(pivotMat).multiply(invRoot).multiply(mesh.matrixWorld);
      const c = mat?.color
        ? mat.color
        : name.includes('Tire')
          ? fallbackTireCol
          : fallbackRimCol;
      wheelParts.push(prepareGeometry(mesh.geometry, relMat, c));
    });
  }

  let wheelGeo = mergeBucket(wheelParts);
  let wheelRadius = cfg.fallbackWheelRadius;
  if (wheelGeo) {
    wheelGeo.computeBoundingBox();
    if (wheelGeo.boundingBox) {
      const h = (wheelGeo.boundingBox.max.y - wheelGeo.boundingBox.min.y) * 0.5;
      if (Number.isFinite(h) && h > 0.18 && h < 0.75) {
        wheelRadius = h;
      }
    }
  } else {
    // Simple shared cylinder fallback wheel if GLB lacked Wheel_FL_Spin
    const cyl = new THREE.CylinderGeometry(wheelRadius, wheelRadius, 0.28, 14);
    cyl.rotateZ(Math.PI / 2);
    wheelGeo = prepareGeometry(cyl, new THREE.Matrix4(), fallbackTireCol);
    cyl.dispose();
  }

  // Align ground contact of the baked vehicle cleanly to Rapier chassis COM offset
  const minWheelBottom = Math.min(pivotFL.y, pivotFR.y, pivotRL.y, pivotRR.y) - wheelRadius;
  const yShift = CHASSIS_GROUND_Y - (Number.isFinite(minWheelBottom) ? minWheelBottom : 0);
  const yShiftMat = new THREE.Matrix4().makeTranslation(0, yShift, 0);

  pivotFL.y += yShift;
  pivotFR.y += yShift;
  pivotRL.y += yShift;
  pivotRR.y += yShift;

  const paintGeos: THREE.BufferGeometry[] = [];
  const trimGeos: THREE.BufferGeometry[] = [];
  const glassGeos: THREE.BufferGeometry[] = [];
  const headlightGeos: THREE.BufferGeometry[] = [];
  const brakeGeos: THREE.BufferGeometry[] = [];

  const fallbackTrimCol = new THREE.Color(0x1a1c20);
  const bedlinerCol = new THREE.Color(0x2b2e33);

  bodyNode.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    if (bodyNode === root && isInsideWheel(mesh)) return;

    const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as
      | THREE.MeshStandardMaterial
      | undefined;
    if (!mat) return;
    const name = mat.name || '';

    // Skip thin transparent outer light lenses so glowing LEDs stay crisp with 0 extra alpha pass
    if (name === 'Headlight_Clear_Lens' || name === 'Taillight_Smoked_Lens') return;

    relMat.copy(yShiftMat).multiply(invRoot).multiply(mesh.matrixWorld);

    if (name === 'Car_Body_Paint' || name === 'MatteBlack_Paint') {
      paintGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else if (
      name.includes('Tinted_Glass') ||
      name.includes('Tinted_Auto_Glass') ||
      (mat as THREE.MeshPhysicalMaterial).transmission > 0
    ) {
      glassGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else if (
      name === 'Headlight_Low_Mat' ||
      name === 'Headlight_High_Mat' ||
      name === 'Headlight_DRL_Mat' ||
      name === 'Headlight_Projector_Mat'
    ) {
      headlightGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else if (name === 'Brake_LED_Mat' || name === 'Third_Brake_LED_Mat') {
      brakeGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else {
      const c = name === 'Spray_Bedliner' ? bedlinerCol : mat.color ? mat.color : fallbackTrimCol;
      trimGeos.push(prepareGeometry(mesh.geometry, relMat, c));
    }
  });

  const paintGeo = mergeBucket(paintGeos);
  if (!paintGeo) {
    for (let i = 0; i < trimGeos.length; i++) trimGeos[i]!.dispose();
    for (let i = 0; i < glassGeos.length; i++) glassGeos[i]!.dispose();
    for (let i = 0; i < headlightGeos.length; i++) headlightGeos[i]!.dispose();
    for (let i = 0; i < brakeGeos.length; i++) brakeGeos[i]!.dispose();
    wheelGeo.dispose();
    return null;
  }

  return {
    model,
    paintGeo,
    trimGeo: mergeBucket(trimGeos),
    glassGeo: mergeBucket(glassGeos),
    headlightGeo: mergeBucket(headlightGeos),
    brakeGeo: mergeBucket(brakeGeos),
    wheelGeo,
    wheelRadius,
    pivotFL,
    pivotFR,
    pivotRL,
    pivotRR,
  };
}

// ============================================================================
// High-DPI Camera-Facing Nametag Texture
// ============================================================================

function drawNametagCanvas(name: string, colorCss: string): THREE.CanvasTexture {
  const w = 512;
  const h = 128;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, w, h);

  const label = (name || 'Player').slice(0, 14);
  ctx.font = '700 46px system-ui, -apple-system, "Segoe UI", sans-serif';
  const textWidth = Math.min(365, ctx.measureText(label).width);

  const dotRadius = 15;
  const padX = 28;
  const gap = 18;
  const pillW = Math.min(w - 16, padX * 2 + dotRadius * 2 + gap + textWidth);
  const pillH = 82;
  const pillX = (w - pillW) * 0.5;
  const pillY = (h - pillH) * 0.5;
  const r = pillH * 0.5;

  // Rounded dark translucent pill
  ctx.beginPath();
  ctx.moveTo(pillX + r, pillY);
  ctx.lineTo(pillX + pillW - r, pillY);
  ctx.arcTo(pillX + pillW, pillY, pillX + pillW, pillY + r, r);
  ctx.arcTo(pillX + pillW, pillY + pillH, pillX + pillW - r, pillY + pillH, r);
  ctx.lineTo(pillX + r, pillY + pillH);
  ctx.arcTo(pillX, pillY + pillH, pillX, pillY + r, r);
  ctx.arcTo(pillX, pillY, pillX + r, pillY, r);
  ctx.closePath();

  ctx.fillStyle = 'rgba(10, 14, 22, 0.80)';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
  ctx.stroke();

  // Player color badge dot
  const dotCx = pillX + padX + dotRadius;
  const dotCy = h * 0.5;
  ctx.beginPath();
  ctx.arc(dotCx, dotCy, dotRadius, 0, Math.PI * 2);
  ctx.fillStyle = colorCss || '#e2e8f0';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
  ctx.stroke();

  // High-contrast crisp player name
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
  ctx.shadowBlur = 6;
  ctx.shadowOffsetY = 2;
  ctx.fillStyle = '#f8fafc';
  ctx.fillText(label, dotCx + dotRadius + gap, dotCy + 2, 365);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

// ============================================================================
// Remote Vehicle Manager
// ============================================================================

export function createRemoteVehicles(scene: THREE.Scene, weather: Weather) {
  const group = new THREE.Group();
  group.name = 'Remote_Vehicles_Root';
  scene.add(group);

  // Shared materials across ALL remote vehicles (zero per-car cloning for non-paint parts!)
  const sharedTrimMat = new THREE.MeshStandardMaterial({
    name: 'Remote_SharedTrim',
    color: 0xffffff,
    vertexColors: true,
    metalness: 0.18,
    roughness: 0.56,
    side: THREE.DoubleSide,
    envMapIntensity: 0.95,
  });

  const sharedGlassMat = new THREE.MeshStandardMaterial({
    name: 'Remote_SharedGlass',
    color: 0x0b1218,
    metalness: 0.14,
    roughness: 0.06,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
    side: THREE.DoubleSide,
    envMapIntensity: 1.5,
  });

  const sharedWheelMat = new THREE.MeshStandardMaterial({
    name: 'Remote_SharedWheel',
    color: 0xffffff,
    vertexColors: true,
    metalness: 0.24,
    roughness: 0.66,
    envMapIntensity: 0.9,
  });

  const sharedHeadlightOffMat = new THREE.MeshStandardMaterial({
    name: 'Remote_HeadlightOff',
    color: 0xdbe2ea,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
    roughness: 0.15,
    metalness: 0.1,
  });

  const sharedHeadlightOnMat = new THREE.MeshStandardMaterial({
    name: 'Remote_HeadlightOn',
    color: 0xffffff,
    emissive: new THREE.Color(0xfff1cc),
    emissiveIntensity: 3.4,
    roughness: 0.1,
    metalness: 0.05,
    envMapIntensity: 0,
  });

  const sharedBrakeOffMat = new THREE.MeshStandardMaterial({
    name: 'Remote_BrakeOff',
    color: 0x450808,
    emissive: new THREE.Color(0x880806),
    emissiveIntensity: 0.45,
    roughness: 0.2,
    metalness: 0.05,
  });

  const sharedBrakeOnMat = new THREE.MeshStandardMaterial({
    name: 'Remote_BrakeOn',
    color: 0x6b0808,
    emissive: new THREE.Color(0xff1410),
    emissiveIntensity: 4.8,
    roughness: 0.12,
    metalness: 0.05,
    envMapIntensity: 0,
  });

  // Shared per-color paint materials (cached by colorHex)
  const paintMaterials = new Map<number, THREE.MeshPhysicalMaterial>();
  function getPaintMaterial(hex: number): THREE.MeshPhysicalMaterial {
    let mat = paintMaterials.get(hex);
    if (!mat) {
      mat = new THREE.MeshPhysicalMaterial({
        name: `Remote_Paint_${hex.toString(16)}`,
        color: new THREE.Color(hex),
        metalness: 0.50,
        roughness: 0.28,
        clearcoat: 0.82,
        clearcoatRoughness: 0.12,
        envMapIntensity: 1.55,
        side: THREE.DoubleSide,
        shadowSide: THREE.BackSide,
      });
      if (scene.environment) mat.envMap = scene.environment;
      paintMaterials.set(hex, mat);
    }
    return mat;
  }

  // Shared low-poly proxy geometries (1 per model, ~36 tris)
  const proxyGeos: Partial<Record<VehicleModelId, THREE.BufferGeometry>> = {};
  function getProxyGeo(model: VehicleModelId): THREE.BufferGeometry {
    let g = proxyGeos[model];
    if (!g) {
      g = buildProxyGeometry(model);
      proxyGeos[model] = g;
    }
    return g;
  }

  // Lazy GLB baking cache (starts loading ONLY when multiplayer activates!)
  const templates: Partial<Record<VehicleModelId, BakedRemoteTemplate>> = {};
  const loadingModels = new Set<VehicleModelId>();
  const cars = new Map<string, RemoteCarEntry>();

  function ensureModelLoading(model: VehicleModelId): void {
    if (templates[model] || loadingModels.has(model)) return;
    loadingModels.add(model);
    const cfg = MODEL_CONFIGS[model];
    void loadGLTFModel(cfg.url, false).then((gltf) => {
      loadingModels.delete(model);
      if (!gltf) return;
      const baked = bakeRemoteTemplate(gltf.scene, model);
      if (!baked) return;
      templates[model] = baked;
      // Hot-swap any active remote cars waiting for this model template
      for (const entry of cars.values()) {
        if (entry.model === model && !entry.hasBakedDetail) {
          attachBakedDetail(entry, baked);
        }
      }
    });
  }

  function clearDetailGroup(entry: RemoteCarEntry): void {
    while (entry.detailGroup.children.length > 0) {
      entry.detailGroup.remove(entry.detailGroup.children[entry.detailGroup.children.length - 1]!);
    }
    entry.paintMesh = null;
    entry.headlightMesh = null;
    entry.brakeMesh = null;
    entry.wheelFLSteer = null;
    entry.wheelFRSteer = null;
    entry.wheelSpins.length = 0;
    entry.hasBakedDetail = false;
  }

  function attachBakedDetail(entry: RemoteCarEntry, tmpl: BakedRemoteTemplate): void {
    clearDetailGroup(entry);
    const paintMat = getPaintMaterial(entry.colorHex);

    const paintMesh = new THREE.Mesh(tmpl.paintGeo, paintMat);
    paintMesh.castShadow = false;
    paintMesh.receiveShadow = true;
    paintMesh.matrixAutoUpdate = false;
    paintMesh.updateMatrix();
    entry.detailGroup.add(paintMesh);
    entry.paintMesh = paintMesh;

    if (tmpl.trimGeo) {
      const m = new THREE.Mesh(tmpl.trimGeo, sharedTrimMat);
      m.castShadow = false;
      m.receiveShadow = true;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      entry.detailGroup.add(m);
    }

    if (tmpl.glassGeo) {
      const m = new THREE.Mesh(tmpl.glassGeo, sharedGlassMat);
      m.castShadow = false;
      m.receiveShadow = false;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      entry.detailGroup.add(m);
    }

    if (tmpl.headlightGeo) {
      const m = new THREE.Mesh(
        tmpl.headlightGeo,
        entry.lastLights ? sharedHeadlightOnMat : sharedHeadlightOffMat,
      );
      m.castShadow = false;
      m.receiveShadow = false;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      entry.detailGroup.add(m);
      entry.headlightMesh = m;
    }

    if (tmpl.brakeGeo) {
      const m = new THREE.Mesh(tmpl.brakeGeo, entry.lastBraking ? sharedBrakeOnMat : sharedBrakeOffMat);
      m.castShadow = false;
      m.receiveShadow = false;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      entry.detailGroup.add(m);
      entry.brakeMesh = m;
    }

    if (tmpl.wheelGeo) {
      const makeWheel = (pivot: THREE.Vector3, isRight: boolean, withSteer: boolean) => {
        const spin = new THREE.Group();
        const wheelMesh = new THREE.Mesh(tmpl.wheelGeo!, sharedWheelMat);
        if (isRight) {
          wheelMesh.rotation.y = Math.PI;
        }
        wheelMesh.castShadow = false;
        wheelMesh.receiveShadow = true;
        wheelMesh.matrixAutoUpdate = false;
        wheelMesh.updateMatrix();
        spin.add(wheelMesh);
        entry.wheelSpins.push(spin);

        if (withSteer) {
          const steer = new THREE.Group();
          steer.position.copy(pivot);
          steer.add(spin);
          entry.detailGroup.add(steer);
          return steer;
        }
        spin.position.copy(pivot);
        entry.detailGroup.add(spin);
        return null;
      };

      entry.wheelFLSteer = makeWheel(tmpl.pivotFL, false, true);
      entry.wheelFRSteer = makeWheel(tmpl.pivotFR, true, true);
      makeWheel(tmpl.pivotRL, false, false);
      makeWheel(tmpl.pivotRR, true, false);
    }

    entry.wheelRadius = tmpl.wheelRadius;
    entry.hasBakedDetail = true;
  }

  function createCarEntry(player: PlayerInfo): RemoteCarEntry {
    const root = new THREE.Group();
    root.name = `RemoteCar_${player.id}`;
    root.visible = false;

    const detailGroup = new THREE.Group();
    detailGroup.visible = false;
    root.add(detailGroup);

    const paintMat = getPaintMaterial(player.colorHex);
    const proxyMesh = new THREE.Mesh(getProxyGeo(player.model), paintMat);
    proxyMesh.castShadow = false;
    proxyMesh.receiveShadow = true;
    proxyMesh.matrixAutoUpdate = false;
    proxyMesh.updateMatrix();
    root.add(proxyMesh);

    const nametagTex = drawNametagCanvas(player.name, player.colorCss);
    const nametagMat = new THREE.SpriteMaterial({
      map: nametagTex,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      fog: false,
    });
    const nametag = new THREE.Sprite(nametagMat);
    nametag.renderOrder = 10;
    nametag.visible = false;
    nametag.frustumCulled = false;

    group.add(root);
    group.add(nametag);

    const ring: SnapshotSample[] = [];
    for (let i = 0; i < SNAPSHOT_RING_SIZE; i++) {
      ring.push({
        recvMs: 0,
        wx: 0,
        wy: 0,
        wz: 0,
        qx: 0,
        qy: 0,
        qz: 0,
        qw: 1,
        vx: 0,
        vy: 0,
        vz: 0,
        steer: 0,
        lights: false,
        braking: false,
      });
    }

    const entry: RemoteCarEntry = {
      id: player.id,
      name: player.name,
      colorHex: player.colorHex,
      colorCss: player.colorCss,
      model: player.model,
      root,
      detailGroup,
      proxyMesh,
      nametag,
      nametagMat,
      nametagTex,
      paintMesh: null,
      headlightMesh: null,
      brakeMesh: null,
      wheelFLSteer: null,
      wheelFRSteer: null,
      wheelSpins: [],
      wheelRadius: MODEL_CONFIGS[player.model].fallbackWheelRadius,
      hasBakedDetail: false,
      lastLights: false,
      lastBraking: false,
      ring,
      ringCount: 0,
      ringHead: 0,
      hasSnapshot: false,
      displayWx: 0,
      displayWy: 0,
      displayWz: 0,
      displayQuat: new THREE.Quaternion(),
      displaySteer: 0,
      wheelSpin: 0,
    };

    const existingTmpl = templates[player.model];
    if (existingTmpl) {
      attachBakedDetail(entry, existingTmpl);
    } else {
      ensureModelLoading(player.model);
    }

    return entry;
  }

  function removeCarEntry(entry: RemoteCarEntry): void {
    group.remove(entry.root);
    group.remove(entry.nametag);
    entry.nametagTex.dispose();
    entry.nametagMat.dispose();
    clearDetailGroup(entry);
  }

  function syncPlayers(players: readonly PlayerInfo[], selfId: string): void {
    const keep = new Set<string>();
    for (let i = 0; i < players.length; i++) {
      const p = players[i]!;
      if (!p.connected || p.id === selfId) continue;
      keep.add(p.id);

      let entry = cars.get(p.id);
      if (!entry) {
        entry = createCarEntry(p);
        cars.set(p.id, entry);
        continue;
      }

      // Update paint color if host reassigned it
      if (entry.colorHex !== p.colorHex) {
        entry.colorHex = p.colorHex;
        const paintMat = getPaintMaterial(p.colorHex);
        entry.proxyMesh.material = paintMat;
        if (entry.paintMesh) entry.paintMesh.material = paintMat;
      }

      // Update model if changed
      if (entry.model !== p.model) {
        entry.model = p.model;
        entry.proxyMesh.geometry = getProxyGeo(p.model);
        entry.wheelRadius = MODEL_CONFIGS[p.model].fallbackWheelRadius;
        const tmpl = templates[p.model];
        if (tmpl) {
          attachBakedDetail(entry, tmpl);
        } else {
          clearDetailGroup(entry);
          ensureModelLoading(p.model);
        }
      }

      // Rebuild nametag texture ONLY if name or color CSS changed
      if (entry.name !== p.name || entry.colorCss !== p.colorCss) {
        entry.name = p.name;
        entry.colorCss = p.colorCss;
        entry.nametagTex.dispose();
        entry.nametagTex = drawNametagCanvas(p.name, p.colorCss);
        entry.nametagMat.map = entry.nametagTex;
        entry.nametagMat.needsUpdate = true;
      }
    }

    for (const [id, entry] of cars) {
      if (!keep.has(id)) {
        removeCarEntry(entry);
        cars.delete(id);
      }
    }
  }

  function pushSnapshots(snapshots: readonly VehicleSnapshot[]): void {
    const nowMs = performance.now();
    for (let i = 0; i < snapshots.length; i++) {
      const s = snapshots[i]!;
      const entry = cars.get(s.id);
      if (!entry) continue;

      if (
        !Number.isFinite(s.wx) ||
        !Number.isFinite(s.wy) ||
        !Number.isFinite(s.wz) ||
        !Number.isFinite(s.qx) ||
        !Number.isFinite(s.qy) ||
        !Number.isFinite(s.qz) ||
        !Number.isFinite(s.qw)
      ) {
        continue;
      }

      const slotIdx = entry.ringHead;
      const dst = entry.ring[slotIdx]!;
      dst.recvMs = nowMs;
      dst.wx = s.wx;
      dst.wy = s.wy;
      dst.wz = s.wz;
      dst.qx = s.qx;
      dst.qy = s.qy;
      dst.qz = s.qz;
      dst.qw = s.qw;
      dst.vx = Number.isFinite(s.vx) ? s.vx : 0;
      dst.vy = Number.isFinite(s.vy) ? s.vy : 0;
      dst.vz = Number.isFinite(s.vz) ? s.vz : 0;
      dst.steer = Number.isFinite(s.steer) ? s.steer : 0;
      dst.lights = Boolean(s.lights);
      dst.braking = Boolean(s.braking);

      entry.ringHead = (slotIdx + 1) % SNAPSHOT_RING_SIZE;
      if (entry.ringCount < SNAPSHOT_RING_SIZE) entry.ringCount++;

      if (!entry.hasSnapshot) {
        entry.hasSnapshot = true;
        entry.displayWx = s.wx;
        entry.displayWy = s.wy;
        entry.displayWz = s.wz;
        entry.displayQuat.set(s.qx, s.qy, s.qz, s.qw).normalize();
        entry.displaySteer = dst.steer;
      }
    }
  }

  // Zero-allocation scratch temporaries for update()
  const tmpQuatA = new THREE.Quaternion();
  const tmpQuatB = new THREE.Quaternion();
  const tmpTargetQuat = new THREE.Quaternion();
  const tmpFwd = new THREE.Vector3();
  const tmpCamPos = new THREE.Vector3();

  function getRingSample(entry: RemoteCarEntry, chronologicalIndex: number): SnapshotSample {
    const oldest = (entry.ringHead - entry.ringCount + SNAPSHOT_RING_SIZE) % SNAPSHOT_RING_SIZE;
    return entry.ring[(oldest + chronologicalIndex) % SNAPSHOT_RING_SIZE]!;
  }

  function update(dt: number, camera: THREE.Camera, origin: { x: number; z: number }): void {
    if (cars.size === 0) return;

    const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.1) : 0;
    const nowMs = performance.now();
    const renderTimeMs = nowMs - RENDER_DELAY_MS;
    const smoothAlpha = safeDt > 0 ? 1 - Math.exp(-safeDt * 22) : 1;

    // Sync wet roughness & IBL envMap on the small set of cached paint materials
    const wet = weather.env.wet.value;
    const paintRough = THREE.MathUtils.lerp(0.28, 0.12, wet);
    const coatRough = THREE.MathUtils.lerp(0.12, 0.04, wet);
    for (const mat of paintMaterials.values()) {
      if (scene.environment && mat.envMap !== scene.environment) {
        mat.envMap = scene.environment;
        mat.needsUpdate = true;
      }
      mat.roughness = paintRough;
      mat.clearcoatRoughness = coatRough;
    }

    tmpCamPos.copy(camera.position);

    for (const entry of cars.values()) {
      if (!entry.hasSnapshot || entry.ringCount === 0) {
        entry.root.visible = false;
        entry.nametag.visible = false;
        continue;
      }

      const newest = getRingSample(entry, entry.ringCount - 1);
      const oldest = getRingSample(entry, 0);

      let targetWx = newest.wx;
      let targetWy = newest.wy;
      let targetWz = newest.wz;
      let targetVx = newest.vx;
      let targetVz = newest.vz;
      let targetSteer = newest.steer;
      let lightsOn = newest.lights;
      let brakingOn = newest.braking;

      if (entry.ringCount === 1 || renderTimeMs >= newest.recvMs) {
        // Gentle clamped dead-reckoning extrapolation up to MAX_EXTRAP_MS
        const extrapMs = Math.min(MAX_EXTRAP_MS, Math.max(0, renderTimeMs - newest.recvMs));
        const extrapSec = extrapMs * 0.001;
        // Soft velocity damping during late-packet extrapolation prevents overshoot
        const damp = 1 - 0.35 * (extrapMs / MAX_EXTRAP_MS);
        targetWx = newest.wx + newest.vx * extrapSec * damp;
        targetWy = newest.wy + newest.vy * extrapSec * damp * 0.5;
        targetWz = newest.wz + newest.vz * extrapSec * damp;
        tmpTargetQuat.set(newest.qx, newest.qy, newest.qz, newest.qw).normalize();
      } else if (renderTimeMs <= oldest.recvMs) {
        targetWx = oldest.wx;
        targetWy = oldest.wy;
        targetWz = oldest.wz;
        targetVx = oldest.vx;
        targetVz = oldest.vz;
        targetSteer = oldest.steer;
        lightsOn = oldest.lights;
        brakingOn = oldest.braking;
        tmpTargetQuat.set(oldest.qx, oldest.qy, oldest.qz, oldest.qw).normalize();
      } else {
        // Find exact bracketing snapshots in ring buffer
        let s0 = oldest;
        let s1 = newest;
        for (let i = 0; i < entry.ringCount - 1; i++) {
          const a = getRingSample(entry, i);
          const b = getRingSample(entry, i + 1);
          if (renderTimeMs >= a.recvMs && renderTimeMs <= b.recvMs) {
            s0 = a;
            s1 = b;
            break;
          }
        }
        const span = Math.max(1, s1.recvMs - s0.recvMs);
        const alpha = THREE.MathUtils.clamp((renderTimeMs - s0.recvMs) / span, 0, 1);

        targetWx = s0.wx + (s1.wx - s0.wx) * alpha;
        targetWy = s0.wy + (s1.wy - s0.wy) * alpha;
        targetWz = s0.wz + (s1.wz - s0.wz) * alpha;
        targetVx = s0.vx + (s1.vx - s0.vx) * alpha;
        targetVz = s0.vz + (s1.vz - s0.vz) * alpha;
        targetSteer = s0.steer + (s1.steer - s0.steer) * alpha;
        lightsOn = alpha < 0.5 ? s0.lights : s1.lights;
        brakingOn = alpha < 0.5 ? s0.braking : s1.braking;

        tmpQuatA.set(s0.qx, s0.qy, s0.qz, s0.qw).normalize();
        tmpQuatB.set(s1.qx, s1.qy, s1.qz, s1.qw).normalize();
        tmpTargetQuat.copy(tmpQuatA).slerp(tmpQuatB, alpha);
      }

      // Snap immediately on large teleport/reset (> 35m), otherwise smoothly converge
      const errX = targetWx - entry.displayWx;
      const errY = targetWy - entry.displayWy;
      const errZ = targetWz - entry.displayWz;
      if (errX * errX + errY * errY + errZ * errZ > SNAP_ERROR_DIST_SQ) {
        entry.displayWx = targetWx;
        entry.displayWy = targetWy;
        entry.displayWz = targetWz;
        entry.displayQuat.copy(tmpTargetQuat);
        entry.displaySteer = targetSteer;
      } else {
        entry.displayWx += errX * smoothAlpha;
        entry.displayWy += errY * smoothAlpha;
        entry.displayWz += errZ * smoothAlpha;
        entry.displayQuat.slerp(tmpTargetQuat, smoothAlpha);
        entry.displaySteer += (targetSteer - entry.displaySteer) * smoothAlpha;
      }

      // Convert world coordinates directly into current floating-origin scene space
      const sx = entry.displayWx - origin.x;
      const sy = entry.displayWy;
      const sz = entry.displayWz - origin.z;

      const dx = sx - tmpCamPos.x;
      const dy = sy - tmpCamPos.y;
      const dz = sz - tmpCamPos.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

      if (dist < PROXY_MAX_DIST) {
        entry.root.visible = true;
        entry.root.position.set(sx, sy, sz);
        entry.root.quaternion.copy(entry.displayQuat);

        if (dist < DETAIL_MAX_DIST && entry.hasBakedDetail) {
          entry.detailGroup.visible = true;
          entry.proxyMesh.visible = false;
          if (entry.paintMesh) entry.paintMesh.castShadow = dist < SHADOW_MAX_DIST;

          // Animate spinning wheels from signed forward velocity & front wheel steering
          tmpFwd.set(0, 0, 1).applyQuaternion(entry.displayQuat);
          const signedSpeed = targetVx * tmpFwd.x + targetVz * tmpFwd.z;
          entry.wheelSpin += (signedSpeed / Math.max(0.2, entry.wheelRadius)) * safeDt;
          if (entry.wheelSpin > 6283.185 || entry.wheelSpin < -6283.185) {
            entry.wheelSpin %= 6283.185;
          }
          for (let wi = 0; wi < entry.wheelSpins.length; wi++) {
            entry.wheelSpins[wi]!.rotation.x = entry.wheelSpin;
          }
          if (entry.wheelFLSteer) entry.wheelFLSteer.rotation.y = entry.displaySteer;
          if (entry.wheelFRSteer) entry.wheelFRSteer.rotation.y = entry.displaySteer;

          // Toggle shared emissive headlight & brake-light materials
          if (lightsOn !== entry.lastLights) {
            entry.lastLights = lightsOn;
            if (entry.headlightMesh) {
              entry.headlightMesh.material = lightsOn ? sharedHeadlightOnMat : sharedHeadlightOffMat;
            }
          }
          if (brakingOn !== entry.lastBraking) {
            entry.lastBraking = brakingOn;
            if (entry.brakeMesh) {
              entry.brakeMesh.material = brakingOn ? sharedBrakeOnMat : sharedBrakeOffMat;
            }
          }
        } else {
          // Distant 1-draw-call simplified silhouette proxy (or instant fallback while GLB loads)
          entry.detailGroup.visible = false;
          entry.proxyMesh.visible = true;
          entry.proxyMesh.castShadow = !entry.hasBakedDetail && dist < SHADOW_MAX_DIST;
        }
      } else {
        entry.root.visible = false;
      }

      // Readable camera-facing nametag up to 800m (stays upright even if remote car rolls)
      if (dist < NAMETAG_MAX_DIST) {
        entry.nametag.visible = true;
        const yLift = 2.05 + THREE.MathUtils.clamp(dist * 0.022, 0, 9.5);
        entry.nametag.position.set(sx, sy + yLift, sz);
        const scaleW = THREE.MathUtils.clamp(dist * 0.145, 3.4, 52);
        entry.nametag.scale.set(scaleW, scaleW * 0.26, 1);
      } else {
        entry.nametag.visible = false;
      }
    }
  }

  function clear(): void {
    for (const entry of cars.values()) {
      removeCarEntry(entry);
    }
    cars.clear();
  }

  return {
    syncPlayers,
    pushSnapshots,
    update,
    clear,
    get activeCount(): number {
      return cars.size;
    },
  };
}
