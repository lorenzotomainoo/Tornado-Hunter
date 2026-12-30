import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { settings } from '../core/settings';
import { loadGLTFModel } from '../graphics/AssetManager';
import type { QualityProfile } from '../graphics/GraphicsQualityManager';
import type { VortexSample } from '../graphics/TornadoRenderer';
import type { Weather } from '../graphics/WeatherSystem';
import type { createRoads, Sample } from '../roads/roads';

// ============================================================================
// Public Types & Interfaces
// ============================================================================

export type RoadsAPI = ReturnType<typeof createRoads> & {
  segmentExists?: (axis: 0 | 1, i: number, u: number) => boolean;
  isAsphaltIndex?: (i: number) => boolean;
};

export interface TrafficCollider {
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  yaw: number;
}

export interface SmokePoint {
  x: number;
  y: number;
  z: number;
  intensity: number;
}

export type VortexSampler = (x: number, z: number, out: VortexSample) => VortexSample;

// ============================================================================
// Constants & Curated Authentic Automotive Paint Palette
// ============================================================================

const ROAD_SPACING = 768;
const INV_ROAD_SPACING = 1 / ROAD_SPACING;

const SPAWN_MIN_DIST = 58;
const SPAWN_MAX_DIST = 335;
const DESPAWN_DIST = 385;
const DESPAWN_DIST_SQ = DESPAWN_DIST * DESPAWN_DIST;
const DEFAULT_SHADOW_MAX_DIST_SQ = 82 * 82;

const MAX_POOL_SIZE = 18;
const QUALITY_MAX_CARS = [6, 10, 14, 16, 18] as const;

const LANE_OFFSET_ASPHALT = 1.95;
const LANE_OFFSET_DIRT = 1.45;
const TURN_ENTRY_DIST = 11.5;

// Realistic equal-mass inelastic vehicle collision constants (1800 kg pickup vs 1550 kg traffic car)
const PLAYER_OBB_HX = 0.99;
const PLAYER_OBB_HZ = 2.52;
const PLAYER_OBB_HY = 1.15;
const INV_MASS_PLAYER = 1 / 1800;
const INV_MASS_CAR = 1 / 1550;
const INV_MASS_SUM = INV_MASS_PLAYER + INV_MASS_CAR;
const SEP_RATIO_PLAYER = INV_MASS_PLAYER / INV_MASS_SUM;
const SEP_RATIO_CAR = INV_MASS_CAR / INV_MASS_SUM;
const COLLISION_RESTITUTION = 0.10;
const MAX_SEPARATION_PER_FRAME = 0.40;

const MODEL_SPECS = [
  {
    id: 'wagon',
    url: `${import.meta.env.BASE_URL}assets/models/vehicles/country_wagon.glb`,
    wheelRadius: 0.34,
    hx: 1.04,
    hy: 0.74,
    hz: 2.54,
    cruiseMin: 15.5,
    cruiseMax: 21.5,
    dirtMax: 12.5,
    hoodZ: 1.75,
    hoodY: 1.05,
  },
  {
    id: 'coupe',
    url: `${import.meta.env.BASE_URL}assets/models/vehicles/muscle_coupe.glb`,
    wheelRadius: 0.345,
    hx: 1.0,
    hy: 0.67,
    hz: 2.46,
    cruiseMin: 18.5,
    cruiseMax: 25.0,
    dirtMax: 13.5,
    hoodZ: 1.68,
    hoodY: 0.96,
  },
] as const;

interface PaintSwatch {
  hex: number;
  metalness: number;
  roughness: number;
  clearcoat: number;
}

const PAINT_PALETTE: readonly PaintSwatch[] = [
  { hex: 0x5c1420, metalness: 0.56, roughness: 0.24, clearcoat: 0.85 }, // Deep Burgundy
  { hex: 0x1b3b28, metalness: 0.52, roughness: 0.25, clearcoat: 0.82 }, // Prairie Forest Green
  { hex: 0x16294a, metalness: 0.58, roughness: 0.23, clearcoat: 0.88 }, // Navy Blue
  { hex: 0xd8ccb4, metalness: 0.14, roughness: 0.28, clearcoat: 0.78 }, // Vintage Cream
  { hex: 0xb88424, metalness: 0.42, roughness: 0.26, clearcoat: 0.80 }, // Ochre Yellow
  { hex: 0x46637d, metalness: 0.62, roughness: 0.22, clearcoat: 0.86 }, // Steel Blue
  { hex: 0xa8b0b8, metalness: 0.78, roughness: 0.20, clearcoat: 0.92 }, // Metallic Silver
  { hex: 0x8c3f1e, metalness: 0.58, roughness: 0.24, clearcoat: 0.84 }, // Burnt Copper
  { hex: 0x9e1b22, metalness: 0.46, roughness: 0.22, clearcoat: 0.90 }, // Cherry Red
  { hex: 0xdce0e4, metalness: 0.22, roughness: 0.22, clearcoat: 0.90 }, // Pearl White
  { hex: 0x2b3036, metalness: 0.64, roughness: 0.25, clearcoat: 0.82 }, // Slate Charcoal
  { hex: 0x184e56, metalness: 0.56, roughness: 0.23, clearcoat: 0.86 }, // Petrol Teal
];

const DAMAGE_CHAR_COLOR = new THREE.Color(0x24211e);
const HEADLIGHT_EMISSIVE_ON = new THREE.Color(0xffdf9e);
const BRAKE_EMISSIVE_ON = new THREE.Color(0xff140c);
const TAIL_EMISSIVE_DIM = new THREE.Color(0x880806);

// ============================================================================
// Baked Car Template (Shared Geometries & Non-Paint Materials)
// ============================================================================

interface BakedWheelTemplate {
  pivot: THREE.Vector3;
  tireGeo: THREE.BufferGeometry | null;
  rimGeo: THREE.BufferGeometry | null;
}

interface BakedCarTemplate {
  specIndex: number;
  paintGeo: THREE.BufferGeometry;
  glassGeo: THREE.BufferGeometry | null;
  headlightGeo: THREE.BufferGeometry | null;
  brakeGeo: THREE.BufferGeometry | null;
  chromeGeo: THREE.BufferGeometry | null;
  trimGeo: THREE.BufferGeometry | null;
  grilleGeo: THREE.BufferGeometry | null;
  rubyLensGeo: THREE.BufferGeometry | null;

  glassMat: THREE.Material | null;
  chromeMat: THREE.Material | null;
  trimMat: THREE.MeshStandardMaterial | null;
  grilleMat: THREE.Material | null;
  rubyLensMat: THREE.Material | null;
  tireMat: THREE.Material | null;
  rimMat: THREE.Material | null;

  wheelFL: BakedWheelTemplate;
  wheelFR: BakedWheelTemplate;
  rearAxle: BakedWheelTemplate; // Merged RL + RR solid live axle (exact same spin, 0 steer)
}

// ============================================================================
// Geometry Normalization & Merging Helpers (Load-Time Only)
// ============================================================================

function prepareGeometry(
  src: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  bakeColor?: THREE.Color,
): THREE.BufferGeometry {
  const g = src.index ? src.toNonIndexed() : src.clone();
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  const posAttr = g.getAttribute('position');
  const count = posAttr.count;
  if (!g.getAttribute('uv')) {
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }

  if (bakeColor) {
    const existingColor = g.getAttribute('color');
    const colArr = new Float32Array(count * 3);
    if (existingColor) {
      for (let i = 0; i < count; i++) {
        colArr[i * 3] = existingColor.getX(i) * bakeColor.r;
        colArr[i * 3 + 1] = existingColor.getY(i) * bakeColor.g;
        colArr[i * 3 + 2] = existingColor.getZ(i) * bakeColor.b;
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

  // Strip unused attributes so mergeGeometries succeeds cleanly while preserving vertex colors if present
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

function sanitizeGlassMaterial(src: THREE.Material): THREE.MeshStandardMaterial {
  const std = src as THREE.MeshPhysicalMaterial;
  // Strip KHR_materials_transmission completely so Three.js NEVER runs a double-scene transmissionRenderTarget pass!
  if (std.isMeshPhysicalMaterial && std.transmission > 0) {
    std.transmission = 0;
  }
  const mat = new THREE.MeshStandardMaterial({
    name: `${src.name || 'TrafficGlass'}_Optimized`,
    color: std.color ? std.color.clone() : new THREE.Color(0x0b1216),
    metalness: 0.12,
    roughness: 0.06,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
    envMapIntensity: 1.5,
  });
  return mat;
}

function sanitizeSharedMaterial(src: THREE.Material): THREE.Material {
  const mat = src.clone();
  const phys = mat as THREE.MeshPhysicalMaterial;
  if (phys.isMeshPhysicalMaterial && phys.transmission > 0) {
    phys.transmission = 0;
    phys.transparent = true;
    phys.opacity = Math.max(0.62, phys.opacity || 0.72);
    phys.depthWrite = false;
  }
  if (!mat.transparent) {
    mat.side = THREE.DoubleSide;
  }
  mat.needsUpdate = true;
  return mat;
}

function buildBakedTemplate(root: THREE.Object3D, specIndex: number): BakedCarTemplate | null {
  // CRITICAL: Strip ALL embedded KHR_lights_punctual lights from GLB root so traffic cars
  // NEVER inject extra Three.js dynamic lights into global PBR shaders!
  const embeddedLights: THREE.Light[] = [];
  root.traverse((obj) => {
    if ((obj as THREE.Light).isLight) {
      embeddedLights.push(obj as THREE.Light);
    }
  });
  for (let i = 0; i < embeddedLights.length; i++) {
    const l = embeddedLights[i]!;
    l.removeFromParent();
    l.dispose?.();
  }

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
  for (const w of [wheelFLSteer, wheelFRSteer, wheelRLSteer, wheelRRSteer, wheelFLSpin, wheelFRSpin, wheelRLSpin, wheelRRSpin]) {
    if (w) wheelNodes.add(w);
  }

  const paintGeos: THREE.BufferGeometry[] = [];
  const glassGeos: THREE.BufferGeometry[] = [];
  const headlightGeos: THREE.BufferGeometry[] = [];
  const brakeGeos: THREE.BufferGeometry[] = [];
  const chromeGeos: THREE.BufferGeometry[] = [];
  const trimGeos: THREE.BufferGeometry[] = [];
  const grilleGeos: THREE.BufferGeometry[] = [];
  const rubyLensGeos: THREE.BufferGeometry[] = [];

  let glassSrc: THREE.Material | null = null;
  let chromeSrc: THREE.Material | null = null;
  let grilleSrc: THREE.Material | null = null;
  let rubyLensSrc: THREE.Material | null = null;
  let tireSrc: THREE.Material | null = null;
  let rimSrc: THREE.Material | null = null;

  const fallbackCol = new THREE.Color(0x16171a);
  const isInsideWheel = (obj: THREE.Object3D): boolean => {
    let p: THREE.Object3D | null = obj;
    while (p) {
      if (wheelNodes.has(p)) return true;
      p = p.parent;
    }
    return false;
  };

  bodyNode.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    if (bodyNode === root && isInsideWheel(mesh)) return;

    const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial | undefined;
    if (!mat) return;
    const name = mat.name || '';

    // Skip thin transparent headlight outer cover so glowing headlamps render crisp with 0 extra alpha pass
    if (name === 'Headlight_Clear_Lens') return;

    relMat.copy(invRoot).multiply(mesh.matrixWorld);

    if (name === 'Car_Body_Paint') {
      paintGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else if (name.includes('Tinted_Glass') || (mat as THREE.MeshPhysicalMaterial).transmission > 0) {
      if (!glassSrc) glassSrc = mat;
      glassGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else if (name === 'Headlight_Low_Mat' || name === 'Headlight_High_Mat') {
      headlightGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else if (name === 'Brake_LED_Mat' || name === 'Third_Brake_LED_Mat') {
      brakeGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else if (name === 'Classic_Chrome_Trim' || name === 'Reverse_LED_Mat') {
      if (name === 'Classic_Chrome_Trim' && !chromeSrc) chromeSrc = mat;
      chromeGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else if (name.includes('Grille_Mesh')) {
      if (!grilleSrc) grilleSrc = mat;
      grilleGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else if (name === 'Taillight_Ruby_Lens') {
      if (!rubyLensSrc) rubyLensSrc = mat;
      rubyLensGeos.push(prepareGeometry(mesh.geometry, relMat));
    } else {
      // Consolidate Chassis, SatinBlack, GlossBlack & Interior panels into 1 vertex-colored trim draw call!
      const c = mat.color ? mat.color : fallbackCol;
      trimGeos.push(prepareGeometry(mesh.geometry, relMat, c));
    }
  });

  const paintGeo = mergeBucket(paintGeos);
  if (!paintGeo) return null;

  const bakeWheelSpin = (
    spinNode: THREE.Object3D | undefined,
    pivotInRoot: THREE.Vector3,
    targetTires: THREE.BufferGeometry[],
    targetRims: THREE.BufferGeometry[],
  ) => {
    if (!spinNode) return;
    const pivotMat = new THREE.Matrix4().makeTranslation(-pivotInRoot.x, -pivotInRoot.y, -pivotInRoot.z);
    spinNode.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;
      const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial | undefined;
      if (!mat) return;
      const name = mat.name || '';
      if (name.includes('Brake_Caliper') || name.includes('Brake_Pad')) return;

      // Transform mesh into car-root space, then shift by -pivotInRoot so spin origin is exact (0,0,0)
      relMat.copy(pivotMat).multiply(invRoot).multiply(mesh.matrixWorld);
      if (name.includes('Tire_')) {
        if (name.includes('Tire_Tread') && !tireSrc) tireSrc = mat;
        else if (!tireSrc) tireSrc = mat;
        targetTires.push(prepareGeometry(mesh.geometry, relMat));
      } else {
        if (name.includes('Alloy_Rim') && !rimSrc) rimSrc = mat;
        else if (!rimSrc) rimSrc = mat;
        targetRims.push(prepareGeometry(mesh.geometry, relMat));
      }
    });
  };

  const getPivotInRoot = (node: THREE.Object3D | undefined, fallbackX: number, fallbackY: number, fallbackZ: number) => {
    const p = new THREE.Vector3(fallbackX, fallbackY, fallbackZ);
    if (node) {
      node.getWorldPosition(p);
      p.applyMatrix4(invRoot);
    }
    return p;
  };

  const spec = MODEL_SPECS[specIndex]!;
  const pivotFL = getPivotInRoot(wheelFLSteer ?? wheelFLSpin, 0.8, spec.wheelRadius, 1.4);
  const pivotFR = getPivotInRoot(wheelFRSteer ?? wheelFRSpin, -0.8, spec.wheelRadius, 1.4);
  const pivotRL = getPivotInRoot(wheelRLSteer ?? wheelRLSpin, 0.8, spec.wheelRadius, -1.4);
  const pivotRR = getPivotInRoot(wheelRRSteer ?? wheelRRSpin, -0.8, spec.wheelRadius, -1.4);
  const pivotRearAxle = new THREE.Vector3(0, 0.5 * (pivotRL.y + pivotRR.y), 0.5 * (pivotRL.z + pivotRR.z));

  const flTires: THREE.BufferGeometry[] = [];
  const flRims: THREE.BufferGeometry[] = [];
  bakeWheelSpin(wheelFLSpin, pivotFL, flTires, flRims);

  const frTires: THREE.BufferGeometry[] = [];
  const frRims: THREE.BufferGeometry[] = [];
  bakeWheelSpin(wheelFRSpin, pivotFR, frTires, frRims);

  const rearTires: THREE.BufferGeometry[] = [];
  const rearRims: THREE.BufferGeometry[] = [];
  bakeWheelSpin(wheelRLSpin, pivotRearAxle, rearTires, rearRims);
  bakeWheelSpin(wheelRRSpin, pivotRearAxle, rearTires, rearRims);

  const trimMat =
    trimGeos.length > 0
      ? new THREE.MeshStandardMaterial({
          name: 'Traffic_MergedTrim',
          color: 0xffffff,
          vertexColors: true,
          metalness: 0.16,
          roughness: 0.56,
          side: THREE.DoubleSide,
          envMapIntensity: 0.9,
        })
      : null;

  let rubyMat: THREE.Material | null = null;
  if (rubyLensSrc) {
    const r = sanitizeSharedMaterial(rubyLensSrc) as THREE.MeshStandardMaterial;
    r.transparent = true;
    r.depthWrite = false;
    r.opacity = Math.max(0.42, r.opacity);
    rubyMat = r;
  }

  const glassMat = glassSrc ? sanitizeGlassMaterial(glassSrc) : null;
  const chromeMat = chromeSrc ? sanitizeSharedMaterial(chromeSrc) : null;
  const grilleMat = grilleSrc ? sanitizeSharedMaterial(grilleSrc) : null;
  const tireMat = tireSrc ? sanitizeSharedMaterial(tireSrc) : null;
  const rimMat = rimSrc ? sanitizeSharedMaterial(rimSrc) : null;

  return {
    specIndex,
    paintGeo,
    glassGeo: mergeBucket(glassGeos),
    headlightGeo: mergeBucket(headlightGeos),
    brakeGeo: mergeBucket(brakeGeos),
    chromeGeo: mergeBucket(chromeGeos),
    trimGeo: mergeBucket(trimGeos),
    grilleGeo: mergeBucket(grilleGeos),
    rubyLensGeo: mergeBucket(rubyLensGeos),

    glassMat,
    chromeMat,
    trimMat,
    grilleMat,
    rubyLensMat: rubyMat,
    tireMat,
    rimMat,

    wheelFL: { pivot: pivotFL, tireGeo: mergeBucket(flTires), rimGeo: mergeBucket(flRims) },
    wheelFR: { pivot: pivotFR, tireGeo: mergeBucket(frTires), rimGeo: mergeBucket(frRims) },
    rearAxle: { pivot: pivotRearAxle, tireGeo: mergeBucket(rearTires), rimGeo: mergeBucket(rearRims) },
  };
}

// ============================================================================
// Car Pool Instance
// ============================================================================

type CarMode = 'driving' | 'tumbling';
type RoadState = 'lane' | 'turn';
type TurnAction = 'none' | 'straight' | 'turnPos' | 'turnNeg' | 'uturn';

interface TrafficCar {
  active: boolean;
  specIndex: number;
  root: THREE.Group;
  bodyGroup: THREE.Group;
  paintMesh: THREE.Mesh;
  paintMat: THREE.MeshPhysicalMaterial;
  headlightMat: THREE.MeshStandardMaterial;
  brakeMat: THREE.MeshStandardMaterial;
  wheelFLSteer: THREE.Group;
  wheelFLSpin: THREE.Group;
  wheelFRSteer: THREE.Group;
  wheelFRSpin: THREE.Group;
  rearAxleSpin: THREE.Group;

  // Base paint properties for restoring on recycle & lerping on damage
  baseColor: THREE.Color;
  baseRoughness: number;
  baseMetalness: number;
  baseClearcoat: number;

  // World & scene position
  wx: number;
  wz: number;
  sx: number;
  sz: number;
  y: number;
  yaw: number;
  pitch: number;
  roll: number;

  // Road-following state
  mode: CarMode;
  roadState: RoadState;
  axis: 0 | 1;
  roadIndex: number;
  dir: 1 | -1;
  u: number;
  isAsphalt: boolean;
  speed: number;
  cruiseSpeed: number;
  steerAngle: number;
  wheelSpin: number;
  braking: boolean;
  offRoadCheckTimer: number;

  // Cached next intersection plan
  plannedJ: number;
  plannedUCross: number;
  plannedAction: TurnAction;

  // Smooth Cubic Bezier turn / U-turn spline state (world coords -> floating-origin invariant)
  turnP0x: number;
  turnP0z: number;
  turnP1x: number;
  turnP1z: number;
  turnP2x: number;
  turnP2z: number;
  turnP3x: number;
  turnP3z: number;
  turnT: number;
  turnLen: number;
  turnIsUTurn: boolean;
  turnNewAxis: 0 | 1;
  turnNewI: number;
  turnNewDir: 1 | -1;
  turnNewU: number;
  turnNewAsphalt: boolean;

  // Dynamic rigid-body tumbling & damage state
  vx: number;
  vy: number;
  vz: number;
  avx: number;
  avy: number;
  avz: number;
  quat: THREE.Quaternion;
  damage: number;
  lastAppliedDamage: number;
  crumpleRoll: number;
  crumplePitch: number;
  flickerSeed: number;
  tumbleAge: number;
  settledTimer: number;
  hitByTornado: boolean;
}

function instantiateCar(template: BakedCarTemplate, paletteIdx: number): TrafficCar {
  const root = new THREE.Group();
  root.visible = false;

  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  const sw = PAINT_PALETTE[paletteIdx % PAINT_PALETTE.length]!;
  const baseColor = new THREE.Color(sw.hex);
  const paintMat = new THREE.MeshPhysicalMaterial({
    name: 'Traffic_BodyPaint',
    color: baseColor.clone(),
    metalness: sw.metalness,
    roughness: sw.roughness,
    clearcoat: sw.clearcoat,
    clearcoatRoughness: 0.12,
    transmission: 0,
    envMapIntensity: 1.45,
    side: THREE.DoubleSide,
    shadowSide: THREE.BackSide,
  });

  const headlightMat = new THREE.MeshStandardMaterial({
    name: 'Traffic_Headlight',
    color: 0xf4ead2,
    emissive: HEADLIGHT_EMISSIVE_ON.clone(),
    emissiveIntensity: 0,
    roughness: 0.1,
    metalness: 0.05,
  });

  const brakeMat = new THREE.MeshStandardMaterial({
    name: 'Traffic_BrakeLED',
    color: 0x3a0505,
    emissive: BRAKE_EMISSIVE_ON.clone(),
    emissiveIntensity: 0,
    roughness: 0.16,
    metalness: 0.05,
  });

  const paintMesh = new THREE.Mesh(template.paintGeo, paintMat);
  paintMesh.castShadow = false; // toggled dynamically within 110m
  paintMesh.receiveShadow = true;
  paintMesh.matrixAutoUpdate = false;
  paintMesh.updateMatrix();
  bodyGroup.add(paintMesh);

  const addBodyPart = (geo: THREE.BufferGeometry | null, mat: THREE.Material | null, receiveShadow: boolean) => {
    if (!geo || !mat) return;
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = false;
    m.receiveShadow = receiveShadow;
    m.matrixAutoUpdate = false;
    m.updateMatrix();
    bodyGroup.add(m);
  };

  addBodyPart(template.glassGeo, template.glassMat, false);
  addBodyPart(template.headlightGeo, headlightMat, false);
  addBodyPart(template.brakeGeo, brakeMat, false);
  addBodyPart(template.chromeGeo, template.chromeMat, true);
  addBodyPart(template.trimGeo, template.trimMat, true);
  addBodyPart(template.grilleGeo, template.grilleMat, true);
  addBodyPart(template.rubyLensGeo, template.rubyLensMat, false);

  const buildWheelNode = (wt: BakedWheelTemplate, withSteer: boolean) => {
    const steer = new THREE.Group();
    steer.position.copy(wt.pivot);
    const spin = new THREE.Group();
    if (wt.tireGeo && template.tireMat) {
      const m = new THREE.Mesh(wt.tireGeo, template.tireMat);
      m.castShadow = false;
      m.receiveShadow = true;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      spin.add(m);
    }
    if (wt.rimGeo && template.rimMat) {
      const m = new THREE.Mesh(wt.rimGeo, template.rimMat);
      m.castShadow = false;
      m.receiveShadow = true;
      m.matrixAutoUpdate = false;
      m.updateMatrix();
      spin.add(m);
    }
    if (withSteer) {
      steer.add(spin);
      root.add(steer);
      return { steer, spin };
    }
    spin.position.copy(wt.pivot);
    root.add(spin);
    return { steer, spin };
  };

  const fl = buildWheelNode(template.wheelFL, true);
  const fr = buildWheelNode(template.wheelFR, true);
  const rear = buildWheelNode(template.rearAxle, false);

  return {
    active: false,
    specIndex: template.specIndex,
    root,
    bodyGroup,
    paintMesh,
    paintMat,
    headlightMat,
    brakeMat,
    wheelFLSteer: fl.steer,
    wheelFLSpin: fl.spin,
    wheelFRSteer: fr.steer,
    wheelFRSpin: fr.spin,
    rearAxleSpin: rear.spin,

    baseColor,
    baseRoughness: sw.roughness,
    baseMetalness: sw.metalness,
    baseClearcoat: sw.clearcoat,

    wx: 0,
    wz: 0,
    sx: 0,
    sz: 0,
    y: 0,
    yaw: 0,
    pitch: 0,
    roll: 0,

    mode: 'driving',
    roadState: 'lane',
    axis: 0,
    roadIndex: 0,
    dir: 1,
    u: 0,
    isAsphalt: true,
    speed: 0,
    cruiseSpeed: 18,
    steerAngle: 0,
    wheelSpin: 0,
    braking: false,
    offRoadCheckTimer: 0,

    plannedJ: 0,
    plannedUCross: 0,
    plannedAction: 'none',

    turnP0x: 0,
    turnP0z: 0,
    turnP1x: 0,
    turnP1z: 0,
    turnP2x: 0,
    turnP2z: 0,
    turnP3x: 0,
    turnP3z: 0,
    turnT: 0,
    turnLen: 15,
    turnIsUTurn: false,
    turnNewAxis: 0,
    turnNewI: 0,
    turnNewDir: 1,
    turnNewU: 0,
    turnNewAsphalt: true,

    vx: 0,
    vy: 0,
    vz: 0,
    avx: 0,
    avy: 0,
    avz: 0,
    quat: new THREE.Quaternion(),
    damage: 0,
    lastAppliedDamage: -1,
    crumpleRoll: 0,
    crumplePitch: 0,
    flickerSeed: Math.random() * 100,
    tumbleAge: 0,
    settledTimer: 0,
    hitByTornado: false,
  };
}

// ============================================================================
// Road Math Helpers (Zero-Allocation)
// ============================================================================

function wrapAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function isAsphaltRoad(roads: RoadsAPI, roadIndex: number): boolean {
  if (roads.isAsphaltIndex) return roads.isAsphaltIndex(roadIndex);
  return ((roadIndex % 3) + 3) % 3 === 0;
}

function findCrossingU(roads: RoadsAPI, axis: 0 | 1, i: number, j: number): number {
  const other = 1 - axis;
  let u = j * ROAD_SPACING;
  // 6 fixed-point iterations match roads.ts crossing() to < 0.5mm even on sweeping S-curves
  for (let k = 0; k < 6; k++) {
    u = roads.line(other, j, roads.line(axis, i, u));
  }
  return u;
}

// ============================================================================
// TrafficSystem
// ============================================================================

export class TrafficSystem {
  private readonly group = new THREE.Group();
  private readonly roads: RoadsAPI;
  private readonly templates: (BakedCarTemplate | null)[] = [null, null];
  private readonly pool: TrafficCar[] = [];

  private maxCars: number = QUALITY_MAX_CARS[2];
  private shadowsEnabled = true;
  private shadowMaxDistSq = DEFAULT_SHADOW_MAX_DIST_SQ;
  private readonly modelPopulated = [false, false];
  private spawnCooldown = 0;
  private time = 0;
  private rngState: number;

  // Pre-allocated public output views (zero per-frame allocations!)
  private readonly colliderBacking: TrafficCollider[] = [];
  private readonly activeColliders: TrafficCollider[] = [];
  private readonly smokeBacking: SmokePoint[] = [];
  private readonly activeSmokePoints: SmokePoint[] = [];

  // Reusable scratch temporaries (zero per-frame GC!)
  private readonly tmpSample: Sample = { height: 0, asphalt: 40, dirt: 40 };
  private readonly tmpVortex: VortexSample = {
    active: false,
    cx: 0,
    cz: 0,
    radius: 20,
    dist: Infinity,
    windX: 0,
    windZ: 0,
    windSpeed: 0,
    strength: 0,
    ef: 0,
  };
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly tmpQuatDelta = new THREE.Quaternion();
  private readonly tmpQuatTarget = new THREE.Quaternion();
  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpAxis = new THREE.Vector3();
  private readonly tmpNormal = new THREE.Vector3();
  private readonly tmpFace = new THREE.Vector3();
  private readonly tmpLaneOut = { x: 0, z: 0, tx: 0, tz: 1, invSpeedScale: 1 };
  private readonly tmpTurnOut = { x: 0, z: 0, tx: 0, tz: 1, invSpeedScale: 1 };

  // Pre-allocated spawn candidate buffers (max 2 axes * 3 nearby roads = 6 candidates)
  private readonly candAxis = new Uint8Array(12);
  private readonly candI = new Int32Array(12);
  private readonly candAsphalt = new Uint8Array(12);
  private readonly candWeight = new Float32Array(12);

  constructor(scene: THREE.Scene, roads: RoadsAPI, seed = 1987) {
    this.roads = roads;
    this.rngState = (seed ^ 0x5bf03635) >>> 0 || 1337;
    this.group.name = 'Traffic_System_Root';
    scene.add(this.group);

    for (let i = 0; i < MAX_POOL_SIZE; i++) {
      this.colliderBacking.push({ x: 0, y: 0, z: 0, hx: 1.02, hy: 0.72, hz: 2.5, yaw: 0 });
      this.smokeBacking.push({ x: 0, y: 0, z: 0, intensity: 0 });
    }
  }

  private modelsStarted = false;

  /** Streams traffic GLBs after initial boot so they never compete with hero pickup / terrain loading. */
  public startBackgroundModels(): void {
    if (this.modelsStarted) return;
    this.modelsStarted = true;
    void (async () => {
      for (let idx = 0; idx < MODEL_SPECS.length; idx++) {
        const spec = MODEL_SPECS[idx]!;
        const gltf = await loadGLTFModel(spec.url);
        if (!gltf) continue;
        const baked = buildBakedTemplate(gltf.scene, idx);
        if (!baked) continue;
        this.templates[idx] = baked;
        this.populateModelSlots(idx);
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
      }
    })();
  }

  private rand(): number {
    // Fast xorshift32 PRNG (zero allocations, deterministic variety)
    let x = this.rngState;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x >>> 0;
    return this.rngState / 4294967296;
  }

  private populateModelSlots(specIdx: number): void {
    if (this.modelPopulated[specIdx]) return;
    const tmpl = this.templates[specIdx];
    if (!tmpl) return;
    this.modelPopulated[specIdx] = true;

    const perModel = MAX_POOL_SIZE >> 1;
    const basePalette = specIdx * perModel;
    for (let i = 0; i < perModel; i++) {
      const car = instantiateCar(tmpl, basePalette + i);
      this.pool.push(car);
      this.group.add(car.root);
    }
  }

  public get ready(): boolean {
    return this.pool.length > 0;
  }

  public get activeCount(): number {
    let n = 0;
    for (let i = 0; i < this.pool.length; i++) {
      if (this.pool[i]!.active) n++;
    }
    return n;
  }

  public get damagedSmokePoints(): readonly SmokePoint[] {
    return this.activeSmokePoints;
  }

  public getColliders(): readonly TrafficCollider[] {
    return this.activeColliders;
  }

  public applyQuality(profile: QualityProfile): void {
    const idx = Math.max(0, Math.min(QUALITY_MAX_CARS.length - 1, profile.level));
    this.maxCars = QUALITY_MAX_CARS[idx]!;
    this.shadowsEnabled = profile.shadowsEnabled;
    const sd = Math.min(profile.shadowDistance + 12, 92);
    this.shadowMaxDistSq = sd * sd;
  }

  public shift(dx: number, dz: number): void {
    for (let i = 0; i < this.pool.length; i++) {
      const car = this.pool[i]!;
      if (!car.active) continue;
      car.sx -= dx;
      car.sz -= dz;
      car.root.position.x -= dx;
      car.root.position.z -= dz;
    }
    for (let i = 0; i < this.activeColliders.length; i++) {
      const c = this.activeColliders[i]!;
      c.x -= dx;
      c.z -= dz;
    }
    for (let i = 0; i < this.activeSmokePoints.length; i++) {
      const s = this.activeSmokePoints[i]!;
      s.x -= dx;
      s.z -= dz;
    }
  }

  /**
   * Exact zero-allocation 2D OBB SAT collision & realistic inelastic vehicle physics between
   * the player pickup (scene-space position, yaw & velocity) and active traffic cars.
   * Writes velocity impulse into `outDeltaVel` and exact positional separation into `outSeparation`.
   */
  public resolvePlayerCollision(
    playerPos: THREE.Vector3,
    playerYaw: number,
    playerVel: THREE.Vector3,
    outDeltaVel?: THREE.Vector3,
    outSeparation?: THREE.Vector3,
  ): boolean {
    if (outDeltaVel) outDeltaVel.set(0, 0, 0);
    if (outSeparation) outSeparation.set(0, 0, 0);
    let hitAny = false;

    // Player pickup OBB axes in XZ: forward (sin(yaw), cos(yaw)), right (-cos(yaw), sin(yaw))
    const pFx = Math.sin(playerYaw);
    const pFz = Math.cos(playerYaw);
    const pRx = -pFz;
    const pRz = pFx;

    for (let i = 0; i < this.pool.length; i++) {
      const car = this.pool[i]!;
      if (!car.active) continue;

      const spec = MODEL_SPECS[car.specIndex]!;
      const carHx = spec.hx - 0.03;
      const carHy = spec.hy;
      const carHz = spec.hz - 0.03;

      // Rotated car local axes in world space (exact for upright, pitched, rolled on side, or overturned cars)
      this.tmpRight.set(1, 0, 0).applyQuaternion(car.root.quaternion);
      this.tmpUp.set(0, 1, 0).applyQuaternion(car.root.quaternion);
      this.tmpVec.set(0, 0, 1).applyQuaternion(car.root.quaternion);

      const centerX = car.sx + this.tmpUp.x * carHy;
      const centerY = car.y + this.tmpUp.y * carHy;
      const centerZ = car.sz + this.tmpUp.z * carHy;

      const carVertHalfY =
        Math.abs(this.tmpRight.y) * carHx +
        Math.abs(this.tmpUp.y) * carHy +
        Math.abs(this.tmpVec.y) * carHz;
      if (Math.abs(playerPos.y - centerY) > PLAYER_OBB_HY + carVertHalfY) continue;

      const dx = playerPos.x - centerX;
      const dz = playerPos.z - centerZ;
      if (dx * dx + dz * dz > 30.25) continue; // Fast 5.5m broadphase rejection

      // Traffic car horizontal OBB basis & exact projected half-extents
      let cFx: number;
      let cFz: number;
      let cRx: number;
      let cRz: number;
      let extR: number;
      let extF: number;

      if (car.mode === 'driving') {
        cFx = Math.sin(car.yaw);
        cFz = Math.cos(car.yaw);
        cRx = -cFz;
        cRz = cFx;
        extR = carHx;
        extF = carHz;
      } else {
        const zHoriz = Math.hypot(this.tmpVec.x, this.tmpVec.z);
        if (zHoriz > 0.25) {
          cFx = this.tmpVec.x / zHoriz;
          cFz = this.tmpVec.z / zHoriz;
        } else {
          const uHoriz = Math.hypot(this.tmpUp.x, this.tmpUp.z);
          if (uHoriz > 1e-4) {
            cFx = this.tmpUp.x / uHoriz;
            cFz = this.tmpUp.z / uHoriz;
          } else {
            cFx = Math.sin(car.yaw);
            cFz = Math.cos(car.yaw);
          }
        }
        cRx = -cFz;
        cRz = cFx;
        extR =
          Math.abs(this.tmpRight.x * cRx + this.tmpRight.z * cRz) * carHx +
          Math.abs(this.tmpUp.x * cRx + this.tmpUp.z * cRz) * carHy +
          Math.abs(this.tmpVec.x * cRx + this.tmpVec.z * cRz) * carHz;
        extF =
          Math.abs(this.tmpRight.x * cFx + this.tmpRight.z * cFz) * carHx +
          Math.abs(this.tmpUp.x * cFx + this.tmpUp.z * cFz) * carHy +
          Math.abs(this.tmpVec.x * cFx + this.tmpVec.z * cFz) * carHz;
      }

      // 2D SAT across the 4 candidate separating axes (pR, pF, cR, cF)
      const rr = Math.abs(pRx * cRx + pRz * cRz);
      const rf = Math.abs(pRx * cFx + pRz * cFz);
      const fr = Math.abs(pFx * cRx + pFz * cRz);
      const ff = Math.abs(pFx * cFx + pFz * cFz);

      // Axis 1: player right (pR)
      let dist = dx * pRx + dz * pRz;
      let pen = PLAYER_OBB_HX + (rr * extR + rf * extF) - Math.abs(dist);
      if (pen <= 0) continue;
      let bestPen = pen;
      let bestNx = dist >= 0 ? pRx : -pRx;
      let bestNz = dist >= 0 ? pRz : -pRz;

      // Axis 2: player forward (pF)
      dist = dx * pFx + dz * pFz;
      pen = PLAYER_OBB_HZ + (fr * extR + ff * extF) - Math.abs(dist);
      if (pen <= 0) continue;
      if (pen < bestPen) {
        bestPen = pen;
        bestNx = dist >= 0 ? pFx : -pFx;
        bestNz = dist >= 0 ? pFz : -pFz;
      }

      // Axis 3: car right (cR)
      dist = dx * cRx + dz * cRz;
      pen = (rr * PLAYER_OBB_HX + fr * PLAYER_OBB_HZ) + extR - Math.abs(dist);
      if (pen <= 0) continue;
      if (pen < bestPen) {
        bestPen = pen;
        bestNx = dist >= 0 ? cRx : -cRx;
        bestNz = dist >= 0 ? cRz : -cRz;
      }

      // Axis 4: car forward (cF)
      dist = dx * cFx + dz * cFz;
      pen = (rf * PLAYER_OBB_HX + ff * PLAYER_OBB_HZ) + extF - Math.abs(dist);
      if (pen <= 0) continue;
      if (pen < bestPen) {
        bestPen = pen;
        bestNx = dist >= 0 ? cFx : -cFx;
        bestNz = dist >= 0 ? cFz : -cFz;
      }

      hitAny = true;

      // 1) Pure positional separation split cleanly by inverse mass (ZERO artificial velocity spike!)
      const sepP = Math.min(bestPen * SEP_RATIO_PLAYER, MAX_SEPARATION_PER_FRAME);
      const sepC = Math.min(bestPen * SEP_RATIO_CAR, MAX_SEPARATION_PER_FRAME);
      if (outSeparation) {
        outSeparation.x += bestNx * sepP;
        outSeparation.z += bestNz * sepP;
      }
      const pushX = -bestNx * sepC;
      const pushZ = -bestNz * sepC;
      car.wx += pushX;
      car.wz += pushZ;
      car.sx += pushX;
      car.sz += pushZ;
      car.root.position.x = car.sx;
      car.root.position.z = car.sz;
      if (car.mode === 'driving' && car.roadState === 'lane') {
        car.u += car.axis === 0 ? pushZ : pushX;
      }

      // 2) Realistic equal-mass inelastic velocity impulse (ONLY when approaching: closingSpeed > 0.05)
      const sinY = Math.sin(car.yaw);
      const cosY = Math.cos(car.yaw);
      const carVx = car.mode === 'tumbling' ? car.vx : sinY * car.speed;
      const carVz = car.mode === 'tumbling' ? car.vz : cosY * car.speed;
      const relVx = playerVel.x - carVx;
      const relVz = playerVel.z - carVz;
      const closingSpeed = -(relVx * bestNx + relVz * bestNz);

      if (closingSpeed > 0.05) {
        const j = ((1 + COLLISION_RESTITUTION) * closingSpeed) / INV_MASS_SUM;
        const dvP = j * INV_MASS_PLAYER;
        const dvC = j * INV_MASS_CAR;

        // Gentle tangential metal-on-metal scrape friction (Coulomb-capped so grazing feels solid, never snags)
        const tx = -bestNz;
        const tz = bestNx;
        const relVt = relVx * tx + relVz * tz;
        const maxScrapeP = Math.min(3.0, dvP * 0.35 + 0.35);
        const scrapeP = Math.sign(relVt) * Math.min(Math.abs(relVt) * 0.12, maxScrapeP);
        const scrapeC = scrapeP * (INV_MASS_CAR / INV_MASS_PLAYER);

        if (outDeltaVel) {
          outDeltaVel.x += bestNx * dvP - tx * scrapeP;
          outDeltaVel.z += bestNz * dvP - tz * scrapeP;
        }

        const impCarVx = -bestNx * dvC + tx * scrapeC;
        const impCarVz = -bestNz * dvC + tz * scrapeC;

        // Off-center impact lever arm on car OBB -> realistic yaw spin cross(arm, impulse)_y
        const localR = THREE.MathUtils.clamp(dx * cRx + dz * cRz, -extR, extR);
        const localF = THREE.MathUtils.clamp(dx * cFx + dz * cFz, -extF, extF);
        const armX = cRx * localR + cFx * localF;
        const armZ = cRz * localR + cFz * localF;
        const torqueY = armZ * impCarVx - armX * impCarVz;

        if (closingSpeed > 7.5) {
          // Road crash (>27 km/h) -> skid/spin off-road; NO skyward launch (tiny hop only on >80 km/h T-bone!)
          const liftY =
            closingSpeed > 22.0
              ? THREE.MathUtils.clamp(0.15 + (closingSpeed - 22.0) * 0.035, 0.15, 0.55)
              : 0;
          if (car.mode !== 'tumbling') {
            this.enterTumblingMode(car, carVx + impCarVx, liftY, carVz + impCarVz, false);
          } else {
            car.vx += impCarVx;
            car.vz += impCarVz;
            if (liftY > 0) car.vy = Math.max(car.vy, liftY);
            car.settledTimer = 0;
          }
          // Pure yaw spin from off-center contact lever arm — ZERO random pitch/roll flips!
          car.avy = THREE.MathUtils.clamp(car.avy + torqueY / 2.65, -4.5, 4.5);
          car.damage = Math.min(1, car.damage + Math.min(0.55, closingSpeed * 0.026));
        } else if (car.mode === 'tumbling') {
          // Gentle-to-moderate nudge on an already tumbling/wrecked car
          car.vx += impCarVx;
          car.vz += impCarVz;
          car.avy = THREE.MathUtils.clamp(car.avy + torqueY / 2.65, -3.5, 3.5);
          car.settledTimer = 0;
          if (closingSpeed > 1.2) {
            car.damage = Math.min(1, car.damage + Math.min(0.12, closingSpeed * 0.014));
          }
        } else {
          // Gentle road bump / side-swipe on driving AI car -> absorb momentum cleanly & brake
          const fwdPush = impCarVx * sinY + impCarVz * cosY;
          if (fwdPush > 0.5) {
            car.speed = Math.min(car.cruiseSpeed * 1.15, car.speed + fwdPush * 0.45);
          } else {
            car.speed = Math.max(0, Math.min(car.speed, car.speed + fwdPush * 0.7));
            if (closingSpeed > 1.2) car.speed = Math.min(car.speed, 1.5);
          }
          car.braking = true;
          if (closingSpeed > 1.0) {
            car.damage = Math.min(1, car.damage + Math.min(0.12, closingSpeed * 0.014));
          }
        }
      } else if (car.mode === 'driving') {
        car.braking = true;
      }
    }

    if (hitAny && outSeparation) {
      const sepLenSq = outSeparation.x * outSeparation.x + outSeparation.z * outSeparation.z;
      if (sepLenSq > MAX_SEPARATION_PER_FRAME * MAX_SEPARATION_PER_FRAME) {
        const s = MAX_SEPARATION_PER_FRAME / Math.sqrt(sepLenSq);
        outSeparation.x *= s;
        outSeparation.z *= s;
      }
    }

    return hitAny;
  }

  public update(
    dt: number,
    origin: { x: number; z: number },
    playerPos: THREE.Vector3,
    playerVel: THREE.Vector3,
    weather: Weather,
    sampleVortex?: VortexSampler,
    cameraPos?: THREE.Vector3,
  ): void {
    this.activeColliders.length = 0;
    this.activeSmokePoints.length = 0;

    if (this.pool.length === 0) return;

    const density = Math.max(0, Math.min(1, settings.traffic));
    const targetCount = density <= 0.001 ? 0 : Math.min(this.pool.length, Math.max(1, Math.round(this.maxCars * density)));

    // Immediate zero-cost despawn & 0 draw calls when traffic slider is at 0%
    if (targetCount === 0) {
      this.group.visible = false;
      for (let i = 0; i < this.pool.length; i++) {
        const car = this.pool[i]!;
        if (car.active) {
          car.active = false;
          car.root.visible = false;
        }
      }
      return;
    }
    this.group.visible = true;

    const clampedDt = dt > 0 ? Math.min(dt, 0.05) : 0;
    this.time += clampedDt;

    const playerWX = origin.x + playerPos.x;
    const playerWZ = origin.z + playerPos.z;
    const camPos = cameraPos ?? playerPos;

    // 1. Trim excess cars if density or quality dropped (despawn farthest first)
    let activeNow = this.activeCount;
    while (activeNow > targetCount) {
      let farIdx = -1;
      let farDistSq = -1;
      for (let i = 0; i < this.pool.length; i++) {
        const car = this.pool[i]!;
        if (!car.active) continue;
        const dx = car.wx - playerWX;
        const dz = car.wz - playerWZ;
        const dSq = dx * dx + dz * dz;
        if (dSq > farDistSq) {
          farDistSq = dSq;
          farIdx = i;
        }
      }
      if (farIdx < 0) break;
      const victim = this.pool[farIdx]!;
      victim.active = false;
      victim.root.visible = false;
      activeNow--;
    }

    // 2. Spawn new cars on nearby valid roads up to targetCount
    if (clampedDt > 0) {
      this.spawnCooldown -= clampedDt;
      if (activeNow < targetCount && this.spawnCooldown <= 0) {
        if (this.trySpawnCar(origin, playerWX, playerWZ, playerVel)) {
          activeNow++;
          this.spawnCooldown = activeNow < targetCount * 0.5 ? 0.12 : 0.45;
        } else {
          this.spawnCooldown = 0.6;
        }
      }
    }

    // Weather factors shared across all cars
    const headlightsWanted = weather.night > 0.14 || weather.rain > 0.22 || weather.storm > 0.28 || weather.fog > 0.38;
    const weatherSpeedScale = Math.max(0.58, 1 - weather.rain * 0.22 - weather.fog * 0.15 - weather.storm * 0.1);
    const tailNightGlow = weather.night > 0.12 || weather.storm > 0.35 || weather.rain > 0.25;

    // 3. Update every active car (road AI, obstacle yielding, tornado physics, visual damage)
    let colliderOutCount = 0;
    let smokeOutCount = 0;

    for (let i = 0; i < this.pool.length; i++) {
      const car = this.pool[i]!;
      if (!car.active) continue;

      const dxP = car.wx - playerWX;
      const dzP = car.wz - playerWZ;
      const distPlayerSq = dxP * dxP + dzP * dzP;

      // Recycle cars beyond 385m (or settled wrecks beyond 220m after 35s)
      if (distPlayerSq > DESPAWN_DIST_SQ || (car.mode === 'tumbling' && car.settledTimer > 35 && distPlayerSq > 220 * 220)) {
        car.active = false;
        car.root.visible = false;
        continue;
      }

      // Keep scene coords strictly aligned with floating origin BEFORE sampling scene-space vortex
      car.sx = car.wx - origin.x;
      car.sz = car.wz - origin.z;

      if (clampedDt > 0) {
        // Sample tornado vortex in scene coordinates
        let hasVortex = false;
        if (sampleVortex) {
          sampleVortex(car.sx, car.sz, this.tmpVortex);
          hasVortex = this.tmpVortex.active && this.tmpVortex.strength > 0.08;
        }

        if (car.mode === 'driving') {
          const core = Math.max(16, this.tmpVortex.radius);
          if (hasVortex && (this.tmpVortex.windSpeed > 22 || (this.tmpVortex.dist < core * 1.95 && this.tmpVortex.strength > 0.22))) {
            const sinY = Math.sin(car.yaw);
            const cosY = Math.cos(car.yaw);
            this.enterTumblingMode(
              car,
              sinY * car.speed + this.tmpVortex.windX * 0.22,
              1.4,
              cosY * car.speed + this.tmpVortex.windZ * 0.22,
              true,
            );
          } else {
            this.updateDrivingCar(car, i, clampedDt, playerWX, playerWZ, playerVel, weatherSpeedScale, distPlayerSq);
          }
        }

        if (car.mode === 'tumbling') {
          this.updateTumblingCar(car, clampedDt, hasVortex, distPlayerSq);
        }
      }

      if (!car.active) continue;

      // Sync scene coordinates cleanly with floating origin
      car.sx = car.wx - origin.x;
      car.sz = car.wz - origin.z;
      car.root.position.set(car.sx, car.y, car.sz);

      // Update visual damage (paint charring, crumpled suspension, flickering lights)
      this.updateCarVisuals(car, headlightsWanted, tailNightGlow);

      // Cast shadows ONLY on main body paint mesh within shadow frustum of camera
      const dxC = car.sx - camPos.x;
      const dzC = car.sz - camPos.z;
      car.paintMesh.castShadow = this.shadowsEnabled && dxC * dxC + dzC * dzC < this.shadowMaxDistSq;

      // Publish zero-allocation collider entry (accounting for overturned orientation!)
      const spec = MODEL_SPECS[car.specIndex]!;
      const col = this.colliderBacking[colliderOutCount++]!;
      this.tmpUp.set(0, spec.hy, 0).applyQuaternion(car.root.quaternion);
      col.x = car.sx + this.tmpUp.x;
      col.y = car.y + this.tmpUp.y;
      col.z = car.sz + this.tmpUp.z;
      col.hx = spec.hx;
      col.hy = spec.hy;
      col.hz = spec.hz;
      col.yaw = car.yaw;
      this.activeColliders.push(col);

      // Publish zero-allocation engine smoke point for damaged cars
      if (car.damage > 0.32) {
        const sp = this.smokeBacking[smokeOutCount++]!;
        this.tmpVec.set(0, spec.hoodY, spec.hoodZ).applyQuaternion(car.root.quaternion);
        sp.x = car.sx + this.tmpVec.x;
        sp.y = car.y + this.tmpVec.y;
        sp.z = car.sz + this.tmpVec.z;
        sp.intensity = Math.min(1, (car.damage - 0.25) * 1.35);
        this.activeSmokePoints.push(sp);
      }
    }
  }

  // ==========================================================================
  // Road Evaluation & Spawning
  // ==========================================================================

  private roadExistsAt(axis: 0 | 1, roadIndex: number, u: number, isAsphalt: boolean): boolean {
    if (this.roads.segmentExists && !this.roads.segmentExists(axis, roadIndex, u)) {
      return false;
    }
    const across = this.roads.line(axis, roadIndex, u);
    const wx = axis === 0 ? across : u;
    const wz = axis === 0 ? u : across;
    const s = this.roads.sample(wx, wz, this.tmpSample);
    if (isAsphalt) {
      return s.asphalt < 1.5;
    }
    return s.dirt < 1.5 || s.asphalt < 1.5;
  }

  private evalLanePoint(
    axis: 0 | 1,
    roadIndex: number,
    dir: 1 | -1,
    u: number,
    isAsphalt: boolean,
    out: { x: number; z: number; tx: number; tz: number; invSpeedScale: number },
  ): void {
    const c = this.roads.line(axis, roadIndex, u);
    const cPrev = this.roads.line(axis, roadIndex, u - 2);
    const cNext = this.roads.line(axis, roadIndex, u + 2);
    const slope = (cNext - cPrev) * 0.25; // d(across)/du
    const invHypot = 1 / Math.sqrt(1 + slope * slope);

    // Unit forward tangent along travel direction `dir`
    let tx: number;
    let tz: number;
    let cx: number;
    let cz: number;
    if (axis === 0) {
      // x = line(0, i, z), moving along z * dir
      cx = c;
      cz = u;
      tx = slope * dir * invHypot;
      tz = dir * invHypot;
    } else {
      // z = line(1, i, x), moving along x * dir
      cx = u;
      cz = c;
      tx = dir * invHypot;
      tz = slope * dir * invHypot;
    }

    // Right-hand vector R = T x Up = (-tz, 0, tx) in Three.js Y-up right-handed coords
    const laneOffset = isAsphalt ? LANE_OFFSET_ASPHALT : LANE_OFFSET_DIRT;
    out.x = cx - tz * laneOffset;
    out.z = cz + tx * laneOffset;
    out.tx = tx;
    out.tz = tz;
    out.invSpeedScale = invHypot;
  }

  private trySpawnCar(
    origin: { x: number; z: number },
    playerWX: number,
    playerWZ: number,
    playerVel?: THREE.Vector3,
  ): boolean {
    // Find an inactive pool slot
    let slot: TrafficCar | null = null;
    const startOffset = Math.floor(this.rand() * this.pool.length);
    for (let k = 0; k < this.pool.length; k++) {
      const candidate = this.pool[(startOffset + k) % this.pool.length]!;
      if (!candidate.active) {
        slot = candidate;
        break;
      }
    }
    if (!slot) return false;

    // Gather nearby roads within SPAWN_MAX_DIST of player across both axes (strongly favoring asphalt!)
    let candCount = 0;
    let totalWeight = 0;
    for (let axis = 0; axis < 2; axis++) {
      const playerAcross = axis === 0 ? playerWX : playerWZ;
      const playerAlong = axis === 0 ? playerWZ : playerWX;
      const baseI = Math.round(playerAcross * INV_ROAD_SPACING);
      for (let off = -1; off <= 1; off++) {
        const i = baseI + off;
        const approxAcross = this.roads.line(axis, i, playerAlong);
        const perpDist = Math.abs(approxAcross - playerAcross);
        if (perpDist > SPAWN_MAX_DIST - 25) continue;
        const asph = isAsphaltRoad(this.roads, i);
        const w = asph ? 5.5 : 1.0;
        this.candAxis[candCount] = axis;
        this.candI[candCount] = i;
        this.candAsphalt[candCount] = asph ? 1 : 0;
        this.candWeight[candCount] = w;
        totalWeight += w;
        candCount++;
      }
    }
    if (candCount === 0 || totalWeight <= 0) return false;

    // Try up to 6 weighted road placement attempts
    for (let attempt = 0; attempt < 6; attempt++) {
      let pick = this.rand() * totalWeight;
      let chosen = 0;
      for (let c = 0; c < candCount; c++) {
        pick -= this.candWeight[c]!;
        if (pick <= 0) {
          chosen = c;
          break;
        }
      }

      const axis = this.candAxis[chosen]! as 0 | 1;
      const roadIndex = this.candI[chosen]!;
      const isAsphalt = this.candAsphalt[chosen]! === 1;
      const dir: 1 | -1 = this.rand() < 0.5 ? 1 : -1;

      const playerAlong = axis === 0 ? playerWZ : playerWX;
      const playerAcross = axis === 0 ? playerWX : playerWZ;
      const approxPerp = Math.abs(this.roads.line(axis, roadIndex, playerAlong) - playerAcross);
      const maxAlong = Math.sqrt(Math.max(400, SPAWN_MAX_DIST * SPAWN_MAX_DIST - approxPerp * approxPerp));
      const minAlong = approxPerp < SPAWN_MIN_DIST ? Math.sqrt(SPAWN_MIN_DIST * SPAWN_MIN_DIST - approxPerp * approxPerp) : 0;
      const signAlong = this.rand() < 0.5 ? 1 : -1;
      const u = playerAlong + signAlong * (minAlong + this.rand() * Math.max(25, maxAlong - minAlong));

      // Verify road exists both at spawn point and 35m ahead (never spawn on missing T-junction branch!)
      if (!this.roadExistsAt(axis, roadIndex, u, isAsphalt)) continue;
      if (!this.roadExistsAt(axis, roadIndex, u + dir * 35, isAsphalt)) continue;

      // Avoid spawning right inside an intersection mouth (< 18m before crossing)
      const nearJ = Math.round(u * INV_ROAD_SPACING);
      const nearCross = findCrossingU(this.roads, axis, roadIndex, nearJ);
      if (Math.abs(u - nearCross) < 18) continue;

      this.evalLanePoint(axis, roadIndex, dir, u, isAsphalt, this.tmpLaneOut);
      const wx = this.tmpLaneOut.x;
      const wz = this.tmpLaneOut.z;

      const dxP = wx - playerWX;
      const dzP = wz - playerWZ;
      const dPSq = dxP * dxP + dzP * dzP;
      if (dPSq < SPAWN_MIN_DIST * SPAWN_MIN_DIST || dPSq > SPAWN_MAX_DIST * SPAWN_MAX_DIST) continue;

      // Never pop in closely right ahead of a fast-moving player pickup
      if (playerVel && dPSq < 96 * 96) {
        const pSpdSq = playerVel.x * playerVel.x + playerVel.z * playerVel.z;
        if (pSpdSq > 14 * 14) {
          const fwdDot = dxP * playerVel.x + dzP * playerVel.z;
          if (fwdDot > 0 && fwdDot * fwdDot > 0.45 * dPSq * pSpdSq) continue;
        }
      }

      // Ensure clear spacing (>= 36m) from all other active traffic cars
      let blocked = false;
      for (let j = 0; j < this.pool.length; j++) {
        const other = this.pool[j]!;
        if (!other.active) continue;
        const dx = wx - other.wx;
        const dz = wz - other.wz;
        if (dx * dx + dz * dz < 36 * 36) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      // Reset car cleanly into this lane with fresh randomized authentic paint color
      this.resetCarOnRoad(slot, origin, axis, roadIndex, dir, u, isAsphalt);
      return true;
    }

    return false;
  }

  private resetCarOnRoad(
    car: TrafficCar,
    origin: { x: number; z: number },
    axis: 0 | 1,
    roadIndex: number,
    dir: 1 | -1,
    u: number,
    isAsphalt: boolean,
  ): void {
    const spec = MODEL_SPECS[car.specIndex]!;

    // Pick a fresh authentic automotive paint swatch with subtle clearcoat/roughness variation
    const sw = PAINT_PALETTE[Math.floor(this.rand() * PAINT_PALETTE.length)]!;
    car.baseColor.setHex(sw.hex);
    car.baseRoughness = Math.max(0.14, Math.min(0.34, sw.roughness + (this.rand() - 0.5) * 0.05));
    car.baseMetalness = Math.max(0.08, Math.min(0.84, sw.metalness + (this.rand() - 0.5) * 0.08));
    car.baseClearcoat = Math.max(0.65, Math.min(1.0, sw.clearcoat + (this.rand() - 0.5) * 0.1));

    car.paintMat.color.copy(car.baseColor);
    car.paintMat.roughness = car.baseRoughness;
    car.paintMat.metalness = car.baseMetalness;
    car.paintMat.clearcoat = car.baseClearcoat;

    car.active = true;
    car.mode = 'driving';
    car.roadState = 'lane';
    car.axis = axis;
    car.roadIndex = roadIndex;
    car.dir = dir;
    car.u = u;
    car.isAsphalt = isAsphalt;

    car.cruiseSpeed = isAsphalt
      ? spec.cruiseMin + this.rand() * (spec.cruiseMax - spec.cruiseMin)
      : 9.5 + this.rand() * (spec.dirtMax - 9.5);
    car.speed = car.cruiseSpeed * 0.85;
    car.steerAngle = 0;
    car.wheelSpin = 0;
    car.braking = false;
    car.offRoadCheckTimer = 0.4 + this.rand() * 0.4;

    car.damage = 0;
    car.lastAppliedDamage = 0;
    car.crumpleRoll = (this.rand() < 0.5 ? 1 : -1) * (0.012 + this.rand() * 0.024);
    car.crumplePitch = (this.rand() - 0.5) * 0.064;
    car.tumbleAge = 0;
    car.settledTimer = 0;
    car.hitByTornado = false;
    car.vx = car.vy = car.vz = 0;
    car.avx = car.avy = car.avz = 0;
    car.bodyGroup.position.set(0, 0, 0);
    car.bodyGroup.rotation.set(0, 0, 0);

    this.evalLanePoint(axis, roadIndex, dir, u, isAsphalt, this.tmpLaneOut);
    car.wx = this.tmpLaneOut.x;
    car.wz = this.tmpLaneOut.z;
    car.sx = car.wx - origin.x;
    car.sz = car.wz - origin.z;
    car.yaw = Math.atan2(this.tmpLaneOut.tx, this.tmpLaneOut.tz);

    this.alignCarToTerrain(car, 1.0);
    this.planNextIntersection(car);

    car.root.position.set(car.sx, car.y, car.sz);
    car.root.visible = true;
  }

  private planNextIntersection(car: TrafficCar): void {
    car.plannedAction = 'none';
    let j = Math.round(car.u * INV_ROAD_SPACING);
    let uCross = findCrossingU(this.roads, car.axis, car.roadIndex, j);
    if (car.dir === 1) {
      for (let guard = 0; guard < 8 && uCross <= car.u + 4; guard++) {
        j++;
        uCross = findCrossingU(this.roads, car.axis, car.roadIndex, j);
      }
    } else {
      for (let guard = 0; guard < 8 && uCross >= car.u - 4; guard++) {
        j--;
        uCross = findCrossingU(this.roads, car.axis, car.roadIndex, j);
      }
    }
    car.plannedJ = j;
    car.plannedUCross = uCross;
  }

  // ==========================================================================
  // Driving AI, Smooth Turning & Yielding
  // ==========================================================================

  private updateDrivingCar(
    car: TrafficCar,
    carIdx: number,
    dt: number,
    playerWX: number,
    playerWZ: number,
    playerVel: THREE.Vector3,
    weatherSpeedScale: number,
    distPlayerSq: number,
  ): void {
    const spec = MODEL_SPECS[car.specIndex]!;
    let targetSpeed = car.cruiseSpeed * weatherSpeedScale;

    // Slow down gracefully for upcoming turns & dead-end U-turns
    if (car.roadState === 'turn') {
      targetSpeed = Math.min(targetSpeed, car.turnIsUTurn ? 5.2 : 8.8);
    } else {
      const distToCross = (car.plannedUCross - car.u) * car.dir;

      // Decide intersection action ~52m ahead
      if (car.plannedAction === 'none' && distToCross < 52) {
        this.decideIntersectionAction(car, distToCross);
      }

      if (car.plannedAction === 'turnPos' || car.plannedAction === 'turnNeg') {
        if (distToCross < 36) {
          const turnTarget = 8.2 + Math.max(0, (distToCross - TURN_ENTRY_DIST) * 0.25);
          targetSpeed = Math.min(targetSpeed, turnTarget);
        }
        if (distToCross <= TURN_ENTRY_DIST) {
          this.beginSmoothTurn(car);
        }
      } else if (car.plannedAction === 'uturn') {
        if (distToCross < 36) {
          const uTurnTarget = 5.0 + Math.max(0, (distToCross - 6.0) * 0.28);
          targetSpeed = Math.min(targetSpeed, uTurnTarget);
        }
        if (distToCross <= 6.2) {
          this.beginSmoothUTurn(car);
        }
      } else if (distToCross < -6) {
        this.planNextIntersection(car);
      }
    }

    // Check obstacles ahead (player pickup + all other active traffic cars) for smooth braking & yielding
    const fx = Math.sin(car.yaw);
    const fz = Math.cos(car.yaw);
    const rx = -fz; // right vector R = T x Up
    const rz = fx;

    let minSafeSpeed = targetSpeed;

    // 1) Player pickup avoidance (tight lane corridor so opposite-lane traffic passes cleanly)
    {
      const dx = playerWX - car.wx;
      const dz = playerWZ - car.wz;
      const dSq = dx * dx + dz * dz;
      if (dSq < 42 * 42) {
        const fwd = dx * fx + dz * fz;
        const lat = Math.abs(dx * rx + dz * rz);
        const corridor = car.roadState === 'turn' ? 2.85 : (car.isAsphalt ? 2.15 : 2.05);
        if (fwd > 1.0 && fwd < 40 && lat < corridor) {
          const pForwardSpeed = Math.max(0, playerVel.x * fx + playerVel.z * fz);
          const gap = fwd - 7.8;
          const safe = gap <= 0 ? 0 : Math.min(targetSpeed, pForwardSpeed * 0.85 + gap * 0.72);
          if (safe < minSafeSpeed) minSafeSpeed = safe;
        }
      }
    }

    // 2) Other AI traffic cars avoidance + intersection yielding
    for (let j = 0; j < this.pool.length; j++) {
      if (j === carIdx) continue;
      const other = this.pool[j]!;
      if (!other.active) continue;

      const dx = other.wx - car.wx;
      const dz = other.wz - car.wz;
      const dSq = dx * dx + dz * dz;
      if (dSq > 40 * 40) continue;

      const fwd = dx * fx + dz * fz;
      const lat = Math.abs(dx * rx + dz * rz);

      // Same-lane lead vehicle or wrecked car in path
      if (fwd > 0.5 && fwd < 38 && lat < 2.25) {
        const oFx = Math.sin(other.yaw);
        const oFz = Math.cos(other.yaw);
        const sameDir = oFx * fx + oFz * fz;
        if (sameDir > 0.35 || other.mode === 'tumbling' || other.speed < 2.0) {
          const leadSpeed = other.mode === 'tumbling' ? 0 : Math.max(0, other.speed * sameDir);
          const gap = fwd - 9.0;
          const safe = gap <= 0 ? 0 : leadSpeed + gap * 0.65;
          if (safe < minSafeSpeed) minSafeSpeed = safe;
        }
      } else if (fwd > 2.0 && fwd < 22 && lat < 7.5 && other.speed > 2.0) {
        // Cross-traffic approaching intersection ahead: yield politely if the other car is closer to crossing
        const oFx = Math.sin(other.yaw);
        const oFz = Math.cos(other.yaw);
        if (Math.abs(oFx * fx + oFz * fz) < 0.45) {
          // Check if the other car is heading toward our path
          const otherHeadingTowardUs = -(dx * oFx + dz * oFz);
          if (otherHeadingTowardUs > -3.0 && otherHeadingTowardUs < 16.0 && j < carIdx) {
            const safe = Math.max(0, (fwd - 10.5) * 0.55);
            if (safe < minSafeSpeed) minSafeSpeed = safe;
          }
        }
      }
    }

    targetSpeed = Math.max(0, minSafeSpeed);

    // Realistic acceleration & braking dynamics
    const speedDiff = targetSpeed - car.speed;
    let accel: number;
    if (speedDiff >= 0) {
      accel = Math.min(3.4, speedDiff * 1.15);
    } else {
      accel = Math.max(-9.5, speedDiff * 2.8);
    }
    car.speed = Math.max(0, car.speed + accel * dt);
    car.braking = accel < -1.4 || (car.speed < 1.2 && targetSpeed < 1.2);

    // Advance position along either straight/curved lane or Bezier intersection turn
    let desiredYaw = car.yaw;
    if (car.roadState === 'lane') {
      this.evalLanePoint(car.axis, car.roadIndex, car.dir, car.u, car.isAsphalt, this.tmpLaneOut);
      car.u += car.speed * dt * car.dir * this.tmpLaneOut.invSpeedScale;
      this.evalLanePoint(car.axis, car.roadIndex, car.dir, car.u, car.isAsphalt, this.tmpLaneOut);
      car.wx = this.tmpLaneOut.x;
      car.wz = this.tmpLaneOut.z;
      desiredYaw = Math.atan2(this.tmpLaneOut.tx, this.tmpLaneOut.tz);

      // Periodic off-road guard so a car can NEVER drive off a missing segment into wheat fields
      car.offRoadCheckTimer -= dt;
      if (car.offRoadCheckTimer <= 0) {
        car.offRoadCheckTimer = 0.55;
        const aheadExists = this.roadExistsAt(car.axis, car.roadIndex, car.u + car.dir * 12, car.isAsphalt);
        const s = this.roads.sample(car.wx, car.wz, this.tmpSample);
        if (!aheadExists || (s.asphalt > 2.2 && s.dirt > 2.2)) {
          const behindExists = this.roadExistsAt(car.axis, car.roadIndex, car.u - car.dir * 14, car.isAsphalt);
          if (behindExists) {
            this.beginSmoothUTurn(car);
          } else {
            // Safely recycle off-road orphan instead of driving through wheat
            car.active = false;
            car.root.visible = false;
            return;
          }
        }
      }
    } else {
      // C1-continuous Cubic Bezier curve B(t) = (1-t)^3 P0 + 3(1-t)^2 t P1 + 3(1-t) t^2 P2 + t^3 P3
      car.turnT += (car.speed * dt) / Math.max(4.5, car.turnLen);
      if (car.turnT >= 1.0) {
        // Seamless exit onto target right-hand road lane
        car.roadState = 'lane';
        car.axis = car.turnNewAxis;
        car.roadIndex = car.turnNewI;
        car.dir = car.turnNewDir;
        car.u = car.turnNewU;
        car.isAsphalt = car.turnNewAsphalt;
        car.cruiseSpeed = car.isAsphalt
          ? spec.cruiseMin + this.rand() * (spec.cruiseMax - spec.cruiseMin)
          : 9.5 + this.rand() * (spec.dirtMax - 9.5);
        this.evalLanePoint(car.axis, car.roadIndex, car.dir, car.u, car.isAsphalt, this.tmpLaneOut);
        car.wx = this.tmpLaneOut.x;
        car.wz = this.tmpLaneOut.z;
        desiredYaw = Math.atan2(this.tmpLaneOut.tx, this.tmpLaneOut.tz);
        this.planNextIntersection(car);
      } else {
        const t = car.turnT;
        const mt = 1 - t;
        const mt2 = mt * mt;
        const t2 = t * t;
        car.wx =
          mt2 * mt * car.turnP0x +
          3 * mt2 * t * car.turnP1x +
          3 * mt * t2 * car.turnP2x +
          t2 * t * car.turnP3x;
        car.wz =
          mt2 * mt * car.turnP0z +
          3 * mt2 * t * car.turnP1z +
          3 * mt * t2 * car.turnP2z +
          t2 * t * car.turnP3z;
        const dtx =
          3 * mt2 * (car.turnP1x - car.turnP0x) +
          6 * mt * t * (car.turnP2x - car.turnP1x) +
          3 * t2 * (car.turnP3x - car.turnP2x);
        const dtz =
          3 * mt2 * (car.turnP1z - car.turnP0z) +
          6 * mt * t * (car.turnP2z - car.turnP1z) +
          3 * t2 * (car.turnP3z - car.turnP2z);
        if (dtx * dtx + dtz * dtz > 1e-5) {
          desiredYaw = Math.atan2(dtx, dtz);
        }
      }
    }

    // Smooth yaw tracking & front wheel steering toward curve tangent
    if (!Number.isFinite(car.wx) || !Number.isFinite(car.wz) || !Number.isFinite(desiredYaw)) {
      car.active = false;
      car.root.visible = false;
      return;
    }
    const yawDiff = wrapAngle(desiredYaw - car.yaw);
    const yawAlpha = 1 - Math.exp(-12 * dt);
    car.yaw = wrapAngle(car.yaw + yawDiff * yawAlpha);

    // Distance-gated wheel spin/steer updates (sub-pixel past 155m)
    const isNear = distPlayerSq <= 155 * 155;
    if (isNear) {
      // Steering angle combines immediate yaw correction + curvature lookahead
      const lookSteer = THREE.MathUtils.clamp(yawDiff * 2.4, -0.46, 0.46);
      car.steerAngle += (lookSteer - car.steerAngle) * (1 - Math.exp(-10 * dt));
      car.wheelFLSteer.rotation.y = car.steerAngle;
      car.wheelFRSteer.rotation.y = car.steerAngle;

      // Spin all 4 wheels at exact speed / wheelRadius
      car.wheelSpin += (car.speed * dt) / spec.wheelRadius;
      if (car.wheelSpin > 6283.185) car.wheelSpin -= 6283.185;
      car.wheelFLSpin.rotation.x = car.wheelSpin;
      car.wheelFRSpin.rotation.x = car.wheelSpin;
      car.rearAxleSpin.rotation.x = car.wheelSpin;
    }

    // Align height, pitch & roll to terrain ground normal (fast 1-sample mode past 145m)
    this.alignCarToTerrain(car, 1 - Math.exp(-11 * dt), distPlayerSq > 145 * 145);
  }

  private decideIntersectionAction(car: TrafficCar, distToCross: number): void {
    const otherAxis = (1 - car.axis) as 0 | 1;
    const otherIsAsphalt = isAsphaltRoad(this.roads, car.plannedJ);
    const vCross = this.roads.line(car.axis, car.roadIndex, car.plannedUCross);

    const straightOk = this.roadExistsAt(car.axis, car.roadIndex, car.plannedUCross + car.dir * 30, car.isAsphalt);
    const turnPosOk = this.roadExistsAt(otherAxis, car.plannedJ, vCross + 30, otherIsAsphalt);
    const turnNegOk = this.roadExistsAt(otherAxis, car.plannedJ, vCross - 30, otherIsAsphalt);

    if (!straightOk) {
      // Mandatory turn at T-junction / L-corner, or smooth turnaround U-turn at dead-end spur!
      if (turnPosOk && turnNegOk) {
        car.plannedAction = this.rand() < 0.5 ? 'turnPos' : 'turnNeg';
      } else if (turnPosOk) {
        car.plannedAction = 'turnPos';
      } else if (turnNegOk) {
        car.plannedAction = 'turnNeg';
      } else {
        car.plannedAction = 'uturn';
      }
      return;
    }

    // Too close to intersection mouth to safely initiate a voluntary turn -> continue straight
    if (distToCross < TURN_ENTRY_DIST * 0.85 || (!turnPosOk && !turnNegOk)) {
      car.plannedAction = 'straight';
      return;
    }

    // Weight turn probability: stay mostly on asphalt highways, eagerly turn from dirt onto asphalt
    let turnChance = 0.28;
    if (car.isAsphalt && !otherIsAsphalt) turnChance = 0.14;
    else if (!car.isAsphalt && otherIsAsphalt) turnChance = 0.65;
    else if (car.isAsphalt && otherIsAsphalt) turnChance = 0.34;

    if (this.rand() > turnChance) {
      car.plannedAction = 'straight';
      return;
    }

    if (turnPosOk && turnNegOk) {
      car.plannedAction = this.rand() < 0.5 ? 'turnPos' : 'turnNeg';
    } else {
      car.plannedAction = turnPosOk ? 'turnPos' : 'turnNeg';
    }
  }

  private setupCubicTurn(
    car: TrafficCar,
    p0x: number,
    p0z: number,
    p1x: number,
    p1z: number,
    p2x: number,
    p2z: number,
    p3x: number,
    p3z: number,
    isUTurn: boolean,
    newAxis: 0 | 1,
    newI: number,
    newDir: 1 | -1,
    newU: number,
    newAsphalt: boolean,
  ): void {
    // Approximate Cubic Bezier arc length via 10 chord segments (zero allocation)
    let len = 0;
    let prevX = p0x;
    let prevZ = p0z;
    for (let k = 1; k <= 10; k++) {
      const t = k * 0.1;
      const mt = 1 - t;
      const mt2 = mt * mt;
      const t2 = t * t;
      const x = mt2 * mt * p0x + 3 * mt2 * t * p1x + 3 * mt * t2 * p2x + t2 * t * p3x;
      const z = mt2 * mt * p0z + 3 * mt2 * t * p1z + 3 * mt * t2 * p2z + t2 * t * p3z;
      len += Math.hypot(x - prevX, z - prevZ);
      prevX = x;
      prevZ = z;
    }

    car.roadState = 'turn';
    car.turnP0x = p0x;
    car.turnP0z = p0z;
    car.turnP1x = p1x;
    car.turnP1z = p1z;
    car.turnP2x = p2x;
    car.turnP2z = p2z;
    car.turnP3x = p3x;
    car.turnP3z = p3z;
    car.turnT = 0;
    car.turnLen = Math.max(6.0, len);
    car.turnIsUTurn = isUTurn;
    car.turnNewAxis = newAxis;
    car.turnNewI = newI;
    car.turnNewDir = newDir;
    car.turnNewU = newU;
    car.turnNewAsphalt = newAsphalt;
  }

  private beginSmoothTurn(car: TrafficCar): void {
    const newAxis = (1 - car.axis) as 0 | 1;
    const newI = car.plannedJ;
    const newDir: 1 | -1 = car.plannedAction === 'turnPos' ? 1 : -1;
    const newAsphalt = isAsphaltRoad(this.roads, newI);
    const vCross = this.roads.line(car.axis, car.roadIndex, car.plannedUCross);
    const newU = vCross + newDir * TURN_ENTRY_DIST;

    // Entry point & tangent (current right-hand lane)
    this.evalLanePoint(car.axis, car.roadIndex, car.dir, car.u, car.isAsphalt, this.tmpLaneOut);
    const p0x = this.tmpLaneOut.x;
    const p0z = this.tmpLaneOut.z;
    const t0x = this.tmpLaneOut.tx;
    const t0z = this.tmpLaneOut.tz;

    // Exit point & tangent (target right-hand lane on perpendicular road)
    this.evalLanePoint(newAxis, newI, newDir, newU, newAsphalt, this.tmpTurnOut);
    const p3x = this.tmpTurnOut.x;
    const p3z = this.tmpTurnOut.z;
    const t1x = this.tmpTurnOut.tx;
    const t1z = this.tmpTurnOut.tz;

    // Solve ray intersection P0 + s*T0 = P3 - r*T1 (i.e. s*T0 + r*T1 = P3 - P0)
    // Cubic handles C1 = P0 + (2/3)*s*T0 and C2 = P3 - (2/3)*r*T1 guarantee EXACT entry & exit tangents even when clamped!
    const dx = p3x - p0x;
    const dz = p3z - p0z;
    const chord = Math.hypot(dx, dz);
    const det = t0x * t1z - t0z * t1x;
    let sHandle = chord * 0.45;
    let rHandle = chord * 0.45;
    if (Math.abs(det) > 0.15) {
      const s = (dx * t1z - dz * t1x) / det;
      const r = (t0x * dz - t0z * dx) / det;
      sHandle = THREE.MathUtils.clamp(s * 0.68, 2.5, 13.5);
      rHandle = THREE.MathUtils.clamp(r * 0.68, 2.5, 13.5);
    }

    const p1x = p0x + t0x * sHandle;
    const p1z = p0z + t0z * sHandle;
    const p2x = p3x - t1x * rHandle;
    const p2z = p3z - t1z * rHandle;

    this.setupCubicTurn(car, p0x, p0z, p1x, p1z, p2x, p2z, p3x, p3z, false, newAxis, newI, newDir, newU, newAsphalt);
  }

  /**
   * Smooth C1-continuous turnaround U-turn inside a terminating road's semicircular end-cap,
   * reversing seamlessly onto the opposite right-hand lane without ever leaving the road.
   */
  private beginSmoothUTurn(car: TrafficCar): void {
    const newDir = -car.dir as 1 | -1;
    const exitU = car.u - car.dir * 2.0;

    // Entry point & forward tangent (current right-hand lane)
    this.evalLanePoint(car.axis, car.roadIndex, car.dir, car.u, car.isAsphalt, this.tmpLaneOut);
    const p0x = this.tmpLaneOut.x;
    const p0z = this.tmpLaneOut.z;
    const t0x = this.tmpLaneOut.tx;
    const t0z = this.tmpLaneOut.tz;

    // Exit point & forward tangent (opposite right-hand lane heading back)
    this.evalLanePoint(car.axis, car.roadIndex, newDir, exitU, car.isAsphalt, this.tmpTurnOut);
    const p3x = this.tmpTurnOut.x;
    const p3z = this.tmpTurnOut.z;
    const t1x = this.tmpTurnOut.tx;
    const t1z = this.tmpTurnOut.tz;

    // Loop smoothly inside the dead-end bulb (handles extend ~5.5m along +T0 / -T1 -> apex stays on pavement!)
    const reach = car.isAsphalt ? 5.6 : 4.8;
    const p1x = p0x + t0x * reach;
    const p1z = p0z + t0z * reach;
    const p2x = p3x - t1x * reach;
    const p2z = p3z - t1z * reach;

    this.setupCubicTurn(
      car,
      p0x,
      p0z,
      p1x,
      p1z,
      p2x,
      p2z,
      p3x,
      p3z,
      true,
      car.axis,
      car.roadIndex,
      newDir,
      exitU,
      car.isAsphalt,
    );
  }

  private alignCarToTerrain(car: TrafficCar, smoothAlpha: number, farSimple = false): void {
    const hC = this.roads.sample(car.wx, car.wz, this.tmpSample).height;
    let targetY = hC;
    let targetPitch = 0;
    let targetRoll = 0;
    if (!farSimple) {
      const fx = Math.sin(car.yaw);
      const fz = Math.cos(car.yaw);
      const lx = fz; // +X local = left = (+cos(yaw), 0, -sin(yaw))
      const lz = -fx;

      const hF = this.roads.sample(car.wx + fx * 1.45, car.wz + fz * 1.45, this.tmpSample).height;
      const hR = this.roads.sample(car.wx - fx * 1.45, car.wz - fz * 1.45, this.tmpSample).height;
      const hL = this.roads.sample(car.wx + lx * 0.85, car.wz + lz * 0.85, this.tmpSample).height;
      const hRt = this.roads.sample(car.wx - lx * 0.85, car.wz - lz * 0.85, this.tmpSample).height;

      targetY = Math.max(hC, 0.25 * (hF + hR + hL + hRt));
      // Nose-up (+Z -> +Y) is negative X rotation; left-up (+X -> +Y) is positive Z rotation
      targetPitch = -Math.atan2(hF - hR, 2.9);
      targetRoll = Math.atan2(hL - hRt, 1.7);
    }

    if (smoothAlpha >= 0.999) {
      car.y = targetY;
      car.pitch = targetPitch;
      car.roll = targetRoll;
    } else {
      car.y += (targetY - car.y) * smoothAlpha;
      car.pitch += (targetPitch - car.pitch) * smoothAlpha;
      car.roll += (targetRoll - car.roll) * smoothAlpha;
    }

    this.tmpEuler.set(car.pitch, car.yaw, car.roll, 'YXZ');
    car.root.quaternion.setFromEuler(this.tmpEuler);
    car.quat.copy(car.root.quaternion);
  }

  // ==========================================================================
  // Tornado Rigid-Body Tumbling & Crash Physics
  // ==========================================================================

  private enterTumblingMode(car: TrafficCar, vx: number, vy: number, vz: number, fromTornado = false): void {
    car.mode = 'tumbling';
    car.braking = false;
    car.vx = vx;
    car.vy = vy;
    car.vz = vz;
    if (fromTornado) {
      car.avx = (this.rand() - 0.5) * 2.2;
      car.avy = (this.rand() - 0.5) * 2.5;
      car.avz = (this.rand() < 0.5 ? 1 : -1) * (1.2 + this.rand() * 1.4);
    } else {
      car.avx = 0;
      car.avy = 0;
      car.avz = 0;
    }
    car.quat.copy(car.root.quaternion);
    car.tumbleAge = 0;
    car.settledTimer = 0;
    if (fromTornado) car.hitByTornado = true;
    car.damage = Math.max(car.damage, 0.14);
  }

  /**
   * Smoothly steers a settled upright car (after a road crash or glancing tornado nudge)
   * back onto the nearest road lane via a C1 Cubic Bezier merge so hit cars resume driving
   * naturally instead of staying stopped forever and blocking traffic.
   */
  private recoverCarToRoad(car: TrafficCar): boolean {
    let bestAxis: 0 | 1 = car.axis;
    let bestI = car.roadIndex;
    let bestU = car.u;
    let bestAsphalt = car.isAsphalt;
    let bestScore = Infinity;
    let found = false;

    for (let axis = 0; axis < 2; axis++) {
      const ax = axis as 0 | 1;
      const across = axis === 0 ? car.wx : car.wz;
      const along = axis === 0 ? car.wz : car.wx;
      const i = Math.round(across * INV_ROAD_SPACING);
      const isAsph = isAsphaltRoad(this.roads, i);
      const centre = this.roads.line(axis, i, along);
      const perpDist = Math.abs(across - centre);
      if (perpDist > 52) continue;

      const existPos = this.roadExistsAt(ax, i, along + 18, isAsph);
      const existNeg = this.roadExistsAt(ax, i, along - 18, isAsph);
      if (!existPos && !existNeg) continue;

      const score = perpDist - (isAsph ? 4.5 : 0);
      if (score < bestScore) {
        bestScore = score;
        bestAxis = ax;
        bestI = i;
        bestU = along;
        bestAsphalt = isAsph;
        found = true;
      }
    }

    if (!found) return false;

    // Pick travel direction matching car's current forward heading (verifying full merge + continuing lane exists!)
    const fx = Math.sin(car.yaw);
    const fz = Math.cos(car.yaw);
    this.evalLanePoint(bestAxis, bestI, 1, bestU, bestAsphalt, this.tmpLaneOut);
    const dotPos = fx * this.tmpLaneOut.tx + fz * this.tmpLaneOut.tz;
    const distFromRoad = Math.max(0, bestScore + (bestAsphalt ? 4.5 : 0));
    let lookAhead = THREE.MathUtils.clamp(13 + distFromRoad * 1.15, 14, 34);
    let bestDir: 1 | -1 = dotPos >= 0 ? 1 : -1;
    const laneClear = (dir: 1 | -1, ahead: number) =>
      this.roadExistsAt(bestAxis, bestI, bestU + dir * ahead, bestAsphalt) &&
      this.roadExistsAt(bestAxis, bestI, bestU + dir * (ahead + 16), bestAsphalt);

    if (!laneClear(bestDir, lookAhead)) {
      const oppDir = (-bestDir) as 1 | -1;
      if (laneClear(oppDir, lookAhead)) {
        bestDir = oppDir;
      } else if (laneClear(bestDir, 12)) {
        lookAhead = 12;
      } else if (laneClear(oppDir, 12)) {
        bestDir = oppDir;
        lookAhead = 12;
      } else {
        return false;
      }
    }

    const p0x = car.wx;
    const p0z = car.wz;
    const exitU = bestU + bestDir * lookAhead;

    this.evalLanePoint(bestAxis, bestI, bestDir, exitU, bestAsphalt, this.tmpTurnOut);
    const p3x = this.tmpTurnOut.x;
    const p3z = this.tmpTurnOut.z;
    const t1x = this.tmpTurnOut.tx;
    const t1z = this.tmpTurnOut.tz;

    const chord = Math.hypot(p3x - p0x, p3z - p0z);
    const reach = THREE.MathUtils.clamp(chord * 0.42, 4.0, 14.0);
    const p1x = p0x + fx * reach;
    const p1z = p0z + fz * reach;
    const p2x = p3x - t1x * reach;
    const p2z = p3z - t1z * reach;

    const spec = MODEL_SPECS[car.specIndex]!;
    car.mode = 'driving';
    car.vx = 0;
    car.vy = 0;
    car.vz = 0;
    car.avx = 0;
    car.avy = 0;
    car.avz = 0;
    car.settledTimer = 0;
    car.tumbleAge = 0;
    car.braking = false;
    car.offRoadCheckTimer = 1.8;
    car.cruiseSpeed = (bestAsphalt
      ? spec.cruiseMin + this.rand() * (spec.cruiseMax - spec.cruiseMin)
      : 9.5 + this.rand() * (spec.dirtMax - 9.5)) * (1 - car.damage * 0.25);
    car.speed = Math.min(car.cruiseSpeed * 0.35, 3.2);

    this.setupCubicTurn(
      car,
      p0x,
      p0z,
      p1x,
      p1z,
      p2x,
      p2z,
      p3x,
      p3z,
      false,
      bestAxis,
      bestI,
      bestDir,
      exitU,
      bestAsphalt,
    );
    return true;
  }

  private updateTumblingCar(car: TrafficCar, dt: number, hasVortex: boolean, distPlayerSq: number): void {
    car.tumbleAge += dt;

    // NaN / extreme velocity stability guard (e.g. violent crash + EF5 vortex simultaneously)
    if (
      !Number.isFinite(car.wx) ||
      !Number.isFinite(car.y) ||
      !Number.isFinite(car.wz) ||
      !Number.isFinite(car.vx) ||
      !Number.isFinite(car.vy) ||
      !Number.isFinite(car.vz) ||
      !Number.isFinite(car.quat.w)
    ) {
      car.active = false;
      car.root.visible = false;
      return;
    }

    // Gravity
    car.vy -= 9.81 * dt;

    // Sample terrain height & exact surface normal around the car
    const hC = this.roads.sample(car.wx, car.wz, this.tmpSample).height;
    const hXp = this.roads.sample(car.wx + 1.2, car.wz, this.tmpSample).height;
    const hXm = this.roads.sample(car.wx - 1.2, car.wz, this.tmpSample).height;
    const hZp = this.roads.sample(car.wx, car.wz + 1.2, this.tmpSample).height;
    const hZm = this.roads.sample(car.wx, car.wz - 1.2, this.tmpSample).height;
    const hGround = Math.max(hC, 0.25 * (hXp + hXm + hZp + hZm));

    const dhdx = (hXp - hXm) / 2.4;
    const dhdz = (hZp - hZm) / 2.4;
    const invNLen = 1 / Math.sqrt(dhdx * dhdx + 1 + dhdz * dhdz);
    const tnx = -dhdx * invNLen;
    const tny = invNLen;
    const tnz = -dhdz * invNLen;
    this.tmpNormal.set(tnx, tny, tnz);

    let inFunnelCapture = false;

    if (hasVortex) {
      const vx = this.tmpVortex;
      const core = Math.max(15, vx.radius);
      const outerCapture = core * 2.35;

      if (vx.dist < outerCapture && vx.strength > 0.16) {
        const rFade = THREE.MathUtils.smoothstep(outerCapture - vx.dist, 0, core * 1.15);
        const sFade = THREE.MathUtils.smoothstep(vx.strength, 0.16, 0.42);
        const capture = rFade * sFade;

        if (capture > 0.04) {
          inFunnelCapture = true;
          car.hitByTornado = true;
          car.settledTimer = 0;

          const dx = car.sx - vx.cx;
          const dz = car.sz - vx.cz;
          const dSafe = Math.max(vx.dist, 0.5);
          const rx = dx / dSafe;
          const rz = dz / dSafe;
          const tx = rz;
          const tz = -rx;

          // Swirling orbital velocity + updraft lift into funnel wall
          const targetOrbitR = THREE.MathUtils.clamp(core * (0.72 + 0.32 * Math.sin(car.flickerSeed)), 10, 52);
          const targetAgl = (10 + vx.ef * 7.5 + (car.flickerSeed % 9)) * capture + Math.sin(this.time * 1.5 + car.flickerSeed) * 3.5;
          const targetY = hGround + targetAgl;

          const orbitSpeed = THREE.MathUtils.clamp(19 + vx.ef * 5.2 + core * 0.25, 20, 44) * capture;
          const radialSpeed = THREE.MathUtils.clamp((targetOrbitR - vx.dist) * 1.15, -22, 16);
          const desVx = tx * orbitSpeed + rx * radialSpeed;
          const desVz = tz * orbitSpeed + rz * radialSpeed;

          const gainXZ = 3.2 * capture;
          car.vx += (desVx - car.vx) * Math.min(1, gainXZ * dt);
          car.vz += (desVz - car.vz) * Math.min(1, gainXZ * dt);

          const liftAccel = 9.81 * Math.min(1.15, capture * 1.6) + (targetY - car.y) * 2.5 * capture - car.vy * 1.45 * capture;
          car.vy += THREE.MathUtils.clamp(liftAccel, -16, 44) * dt;

          // Violent 3D tumbling spin inside vortex
          car.avx += Math.sin(this.time * 2.3 + car.flickerSeed) * 4.8 * capture * dt;
          car.avy += (2.4 + vx.ef * 0.45) * capture * dt;
          car.avz += Math.cos(this.time * 1.9 + car.flickerSeed * 1.7) * 5.2 * capture * dt;

          const spinMag = Math.hypot(car.avx, car.avy, car.avz);
          if (spinMag > 4.6) {
            const k = 4.6 / spinMag;
            car.avx *= k;
            car.avy *= k;
            car.avz *= k;
          }

          car.damage = Math.min(1, car.damage + dt * 0.085 * capture);
        }
      } else if (vx.windSpeed > 15) {
        // Outer storm inflow pushes & skids loose cars
        const push = Math.min(1, (vx.windSpeed - 15) / 45) * 0.35;
        car.vx += vx.windX * push * dt;
        car.vz += vx.windZ * push * dt;
      }
    }

    // Air drag + numeric safety clamps
    const airDamp = Math.exp(-0.24 * dt);
    car.vx *= airDamp;
    car.vz *= airDamp;
    const hSpdPre = Math.hypot(car.vx, car.vz);
    if (hSpdPre > 58) {
      const k = 58 / hSpdPre;
      car.vx *= k;
      car.vz *= k;
    }
    car.vy = THREE.MathUtils.clamp(car.vy, -38, 42);
    if (!inFunnelCapture) {
      const spinAirDamp = Math.exp(-0.55 * dt);
      car.avx *= spinAirDamp;
      car.avy *= spinAirDamp;
      car.avz *= spinAirDamp;
    }
    const angMagPre = Math.hypot(car.avx, car.avy, car.avz);
    if (angMagPre > 6.0) {
      const k = 6.0 / angMagPre;
      car.avx *= k;
      car.avy *= k;
      car.avz *= k;
    }

    // Integrate linear position
    car.wx += car.vx * dt;
    car.wz += car.vz * dt;
    car.y += car.vy * dt;

    // Integrate 3D angular velocity quaternion
    const omega = Math.hypot(car.avx, car.avy, car.avz);
    if (omega > 1e-4) {
      this.tmpAxis.set(car.avx / omega, car.avy / omega, car.avz / omega);
      this.tmpQuatDelta.setFromAxisAngle(this.tmpAxis, omega * dt);
      car.quat.premultiply(this.tmpQuatDelta).normalize();
    }

    // Compute exact ground support clearance relative to terrain normal so upright tires sit at 0.0
    // on both flat asphalt & sloped hills, while flipped roof/side orientations rest cleanly flush!
    const spec = MODEL_SPECS[car.specIndex]!;
    const invTny = 1 / Math.max(0.75, tny);

    this.tmpUp.set(0, 1, 0).applyQuaternion(car.quat);
    this.tmpRight.set(1, 0, 0).applyQuaternion(car.quat);
    this.tmpVec.set(0, 0, 1).applyQuaternion(car.quat);

    let rDotN = this.tmpRight.x * tnx + this.tmpRight.y * tny + this.tmpRight.z * tnz;
    let uDotN = this.tmpUp.x * tnx + this.tmpUp.y * tny + this.tmpUp.z * tnz;
    let fDotN = this.tmpVec.x * tnx + this.tmpVec.y * tny + this.tmpVec.z * tnz;
    let minLocalN =
      Math.min(0, uDotN * spec.hy * 2) -
      Math.abs(rDotN) * spec.hx -
      Math.abs(fDotN) * (spec.hz * 0.72);
    let groundClear = Math.max(0, -minLocalN * invTny);

    // Gravitational settling onto nearest stable resting face (4 wheels / roof / left or right side)
    // whenever touching/near ground and NOT captured by the tornado funnel -> NEVER freezes in a wheelie!
    let alignDot = 1.0;
    if (car.y <= hGround + groundClear + 0.12 && !inFunnelCapture && car.vy <= 1.5) {
      if (this.tmpUp.y > 0.35) {
        this.tmpFace.copy(this.tmpUp); // Upright on all 4 wheels
      } else if (this.tmpUp.y < -0.55) {
        this.tmpFace.copy(this.tmpUp).negate(); // Inverted flat on roof
      } else if (Math.abs(this.tmpRight.y) >= 0.45) {
        this.tmpFace.copy(this.tmpRight);
        if (this.tmpRight.y < 0) this.tmpFace.negate(); // Rolled past ~70 deg -> flat on left/right side
      } else {
        // Pitched nose-up/down without roll -> drop cleanly back onto wheels (or roof if already past vertical)
        this.tmpFace.copy(this.tmpUp);
        if (this.tmpUp.y < -0.15) this.tmpFace.negate();
      }

      alignDot = this.tmpFace.dot(this.tmpNormal);
      if (alignDot < 0.9999) {
        this.tmpQuatTarget.setFromUnitVectors(this.tmpFace, this.tmpNormal);
        this.tmpQuatTarget.multiply(car.quat).normalize();
        const settleAlpha = 1 - Math.exp(-8.5 * dt);
        car.quat.slerp(this.tmpQuatTarget, settleAlpha).normalize();

        // Refresh basis & exact ground support height immediately after settling rotation
        this.tmpUp.set(0, 1, 0).applyQuaternion(car.quat);
        this.tmpRight.set(1, 0, 0).applyQuaternion(car.quat);
        this.tmpVec.set(0, 0, 1).applyQuaternion(car.quat);
        rDotN = this.tmpRight.x * tnx + this.tmpRight.y * tny + this.tmpRight.z * tnz;
        uDotN = this.tmpUp.x * tnx + this.tmpUp.y * tny + this.tmpUp.z * tnz;
        fDotN = this.tmpVec.x * tnx + this.tmpVec.y * tny + this.tmpVec.z * tnz;
        minLocalN =
          Math.min(0, uDotN * spec.hy * 2) -
          Math.abs(rDotN) * spec.hx -
          Math.abs(fDotN) * (spec.hz * 0.72);
        groundClear = Math.max(0, -minLocalN * invTny);
      }
    }

    if (car.y <= hGround + groundClear) {
      const impactY = Math.max(0, -car.vy);
      const horizSpeed = Math.hypot(car.vx, car.vz);
      car.y = hGround + groundClear;

      if (impactY > 2.2) {
        // Hard crash bounce (e.g. tornado drop) + visible damage accumulation!
        car.damage = Math.min(1, car.damage + impactY * 0.055 + horizSpeed * 0.008);
        car.vy = impactY * 0.28;
        car.avx += (this.rand() - 0.5) * impactY * 0.35;
        car.avz += (this.rand() - 0.5) * impactY * 0.35;
      } else {
        car.vy = 0;
      }

      // Ground scraping friction (tires skid slightly further than upside-down sheet metal)
      const groundFric = Math.exp((this.tmpUp.y > 0.7 ? -3.8 : -5.0) * dt);
      car.vx *= groundFric;
      car.vz *= groundFric;

      // Decompose angular velocity into terrain-normal yaw spin (decays naturally) & tilt wobble (damps fast)
      const omegaN = car.avx * tnx + car.avy * tny + car.avz * tnz;
      const tiltX = car.avx - omegaN * tnx;
      const tiltY = car.avy - omegaN * tny;
      const tiltZ = car.avz - omegaN * tnz;
      const yawFric = Math.exp(-3.2 * dt);
      const tiltFric = Math.exp(-9.5 * dt);
      car.avx = omegaN * yawFric * tnx + tiltX * tiltFric;
      car.avy = omegaN * yawFric * tny + tiltY * tiltFric;
      car.avz = omegaN * yawFric * tnz + tiltZ * tiltFric;

      if (horizSpeed < 0.45 && impactY < 1.0 && omega < 0.35 && alignDot > 0.995 && !inFunnelCapture) {
        car.settledTimer += dt;
      }

      // If this sliding car impacts another driving AI car on the road, transfer momentum cleanly
      if (horizSpeed > 3.0) {
        for (let j = 0; j < this.pool.length; j++) {
          const other = this.pool[j]!;
          if (other === car || !other.active || other.mode !== 'driving') continue;
          const odx = other.wx - car.wx;
          const odz = other.wz - car.wz;
          const odSq = odx * odx + odz * odz;
          if (odSq > 10.5 || odSq < 1e-4) continue;
          const od = Math.sqrt(odSq);
          const onx = odx / od;
          const onz = odz / od;
          const closing = car.vx * onx + car.vz * onz;
          if (closing > 1.5) {
            const ovx = Math.sin(other.yaw) * other.speed + onx * closing * 0.55;
            const ovz = Math.cos(other.yaw) * other.speed + onz * closing * 0.55;
            car.vx -= onx * closing * 0.55;
            car.vz -= onz * closing * 0.55;
            this.enterTumblingMode(other, ovx, 0, ovz, false);
            other.avy = (this.rand() - 0.5) * Math.min(2.4, closing * 0.25);
          }
        }
      }
    }

    // Recover upright hit cars back onto the road after a brief realistic pause so they NEVER block traffic forever!
    if (!inFunnelCapture && car.settledTimer >= 1.1) {
      const upright = this.tmpUp.y > 0.62;
      const drivable = upright && (!car.hitByTornado || car.damage < 0.72);
      if (drivable && this.recoverCarToRoad(car)) {
        return;
      }
      // Flipped/totaled or stranded far off-road wrecks clear automatically (avoid vanishing right in front of the player)
      const clearTimeout = distPlayerSq < 55 * 55 ? 22.0 : upright ? 7.5 : 14.0;
      if (car.settledTimer > clearTimeout) {
        car.active = false;
        car.root.visible = false;
        return;
      }
    }

    // Keep yaw approx updated for collider OBB orientation (tmpVec already holds forward)
    car.yaw = Math.atan2(this.tmpVec.x, this.tmpVec.z);
    car.root.quaternion.copy(car.quat);

    // Freewheeling spin while airborne/tumbling
    car.wheelSpin += (Math.hypot(car.vx, car.vz) * 0.55 * dt) / spec.wheelRadius;
    if (car.wheelSpin > 6283.185) car.wheelSpin -= 6283.185;
    car.wheelFLSpin.rotation.x = car.wheelSpin;
    car.wheelFRSpin.rotation.x = car.wheelSpin;
    car.rearAxleSpin.rotation.x = car.wheelSpin;
  }

  // ==========================================================================
  // Visual Damage, Paint Scuffing & Headlight/Brake Flicker
  // ==========================================================================

  private updateCarVisuals(car: TrafficCar, headlightsOn: boolean, tailNightGlow: boolean): void {
    const d = car.damage;

    // Update paint darkening/scratching & crumpled suspension whenever damage changed
    if (Math.abs(d - car.lastAppliedDamage) > 0.015) {
      car.lastAppliedDamage = d;
      car.paintMat.color.copy(car.baseColor).lerp(DAMAGE_CHAR_COLOR, d * 0.52);
      car.paintMat.roughness = THREE.MathUtils.lerp(car.baseRoughness, 0.9, d);
      car.paintMat.metalness = THREE.MathUtils.lerp(car.baseMetalness, 0.14, d * 0.85);
      car.paintMat.clearcoat = THREE.MathUtils.lerp(car.baseClearcoat, 0.04, d);

      // Subtle damaged suspension slump (<= 0.04 rad so cars never tilt into the sky)
      car.bodyGroup.position.y = -d * 0.045;
      car.bodyGroup.rotation.z = d * car.crumpleRoll;
      car.bodyGroup.rotation.x = d * car.crumplePitch;
    }

    // Flicker/dim headlights & brake lights when damaged
    let lightHealth = 1.0;
    if (d > 0.18) {
      const intact = Math.max(0, 1 - (d - 0.18) / 0.72);
      const flickWave = Math.sin(this.time * 19.0 + car.flickerSeed) * Math.sin(this.time * 31.7 + car.flickerSeed * 2.1);
      const flickerOn = flickWave > -0.25 + d * 0.85 ? 1.0 : 0.12;
      lightHealth = intact * flickerOn;
    }

    // Headlights
    const hlIntensity = (headlightsOn || (car.mode === 'tumbling' && d < 0.7) ? 2.4 : 0.0) * lightHealth;
    car.headlightMat.emissiveIntensity = hlIntensity;

    // Brake & tail lights
    if (car.braking && car.mode === 'driving') {
      car.brakeMat.emissive.copy(BRAKE_EMISSIVE_ON);
      car.brakeMat.emissiveIntensity = 3.2 * lightHealth;
    } else if (tailNightGlow || car.mode === 'tumbling') {
      car.brakeMat.emissive.copy(TAIL_EMISSIVE_DIM);
      car.brakeMat.emissiveIntensity = 1.15 * lightHealth;
    } else {
      car.brakeMat.emissiveIntensity = 0.0;
    }
  }

  public dispose(): void {
    for (let i = 0; i < this.pool.length; i++) {
      const car = this.pool[i]!;
      car.paintMat.dispose();
      car.headlightMat.dispose();
      car.brakeMat.dispose();
    }
    this.pool.length = 0;

    for (let i = 0; i < this.templates.length; i++) {
      const t = this.templates[i];
      if (!t) continue;
      t.paintGeo.dispose();
      t.glassGeo?.dispose();
      t.headlightGeo?.dispose();
      t.brakeGeo?.dispose();
      t.chromeGeo?.dispose();
      t.trimGeo?.dispose();
      t.grilleGeo?.dispose();
      t.rubyLensGeo?.dispose();
      t.wheelFL.tireGeo?.dispose();
      t.wheelFL.rimGeo?.dispose();
      t.wheelFR.tireGeo?.dispose();
      t.wheelFR.rimGeo?.dispose();
      t.rearAxle.tireGeo?.dispose();
      t.rearAxle.rimGeo?.dispose();
      t.glassMat?.dispose();
      t.chromeMat?.dispose();
      t.trimMat?.dispose();
      t.grilleMat?.dispose();
      t.rubyLensMat?.dispose();
      t.tireMat?.dispose();
      t.rimMat?.dispose();
      this.templates[i] = null;
    }
    this.group.removeFromParent();
  }
}
