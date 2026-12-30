import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { loadGLTFModel, registerManagedTexture } from '../graphics/AssetManager';
import type { QualityProfile } from '../graphics/GraphicsQualityManager';
import type { VortexSample } from '../graphics/TornadoRenderer';
import type { Weather } from '../graphics/WeatherSystem';
import { hash } from '../core/noise';
import type { createRoads, Sample } from '../roads/roads';
import type { Trail } from '../vegetation/trail';
import { fieldAt } from './fields';

export interface PlowDustPoint {
  x: number;
  y: number;
  z: number;
  active: boolean;
  speed: number;
}

export interface TractorSmokePoint {
  x: number;
  y: number;
  z: number;
  active: boolean;
}

export interface TractorCollider {
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  yaw: number;
}

export type StructureClearanceFn = (wx: number, wz: number, radius: number) => boolean;
export type VortexSampler = (sx: number, sz: number, out: VortexSample) => VortexSample;

type TractorState = 'plowing' | 'working_pause' | 'headland_turn' | 'tornado_caught' | 'wrecked';

interface MergedPart {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  castShadow: boolean;
  key: 'bodyPaint' | 'chassisTrim' | 'grille' | 'smv' | 'glass' | 'lights' | 'beaconDome' | 'generic';
}

interface TractorTemplate {
  bodyParts: MergedPart[];
  beaconPivotPos: THREE.Vector3;
  beaconReflectorPos: THREE.Vector3;
  beaconReflectorParts: MergedPart[];
  plowPivotPos: THREE.Vector3;
  plowParts: MergedPart[];
  wheelFLSteerPos: THREE.Vector3;
  wheelFLFenderParts: MergedPart[];
  wheelFLSpinParts: MergedPart[];
  wheelFRSteerPos: THREE.Vector3;
  wheelFRFenderParts: MergedPart[];
  wheelFRSpinParts: MergedPart[];
  wheelRLPos: THREE.Vector3;
  wheelRLSpinParts: MergedPart[];
  wheelRRPos: THREE.Vector3;
  wheelRRSpinParts: MergedPart[];
}

interface TractorRig {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  plowPivot: THREE.Group;
  beaconReflector: THREE.Group;
  wheelFLSteer: THREE.Group;
  wheelFLSpin: THREE.Group;
  wheelFRSteer: THREE.Group;
  wheelFRSpin: THREE.Group;
  wheelRLSpin: THREE.Group;
  wheelRRSpin: THREE.Group;
  bodyPaintMat: THREE.MeshStandardMaterial;
  beaconDomeMat: THREE.MeshStandardMaterial;
  shadowMeshes: THREE.Mesh[];
}

interface TractorUnit {
  slot: number;
  active: boolean;
  rig: TractorRig | null;

  // World position & orientation (authoritative floating-origin invariant coordinates)
  wx: number;
  y: number;
  wz: number;
  yaw: number;
  pitch: number;
  roll: number;

  // Driving & animation kinematics
  state: TractorState;
  speed: number;
  cruiseSpeed: number;
  steerAngle: number;
  frontSpin: number;
  rearSpin: number;
  plowAngle: number;
  beaconAngle: number;
  idlePhase: number;
  stateTimer: number;
  pauseCooldown: number;
  pauseAfterRow: boolean;

  // Field work plot definition
  plotX: number;
  plotZ: number;
  dirX: number;
  dirZ: number;
  perpX: number;
  perpZ: number;
  rowCount: number;
  rowLength: number;
  rowSpacing: number;
  rowIndex: number;
  rowSweepDir: number;
  passDir: number;
  rowProgress: number;

  // Headland U-turn cubic Bezier state
  turnLiftTimer: number;
  turnT: number;
  turnP0x: number;
  turnP0z: number;
  turnP1x: number;
  turnP1z: number;
  turnP2x: number;
  turnP2z: number;
  turnP3x: number;
  turnP3z: number;
  nextRowIndex: number;
  nextPassDir: number;

  // Furrow stamping throttle + lazy pre-plowed backfill when entering player's trail window
  lastStampWx: number;
  lastStampWz: number;
  backfillRow: number;
  backfillProg: number;

  // Paint livery & tornado damage/physics state
  liveryIdx: number;
  baseRoughness: number;
  damage: number;
  vx: number;
  vy: number;
  vz: number;
  angVelX: number;
  angVelY: number;
  angVelZ: number;
  rockPitch: number;
  rockRoll: number;
  bentPlowX: number;
  bentPlowZ: number;
  beaconFlickerPhase: number;
}

const MAX_TRACTORS = 4;
const FRONT_WHEEL_RADIUS = 0.57;
const REAR_WHEEL_RADIUS = 0.89;
const WHEELBASE = 2.7; // 2.02 - (-0.68)
const PLOW_REAR_OFFSET = 3.6;
const MIN_SPAWN_DIST = 68;
const MAX_SPAWN_DIST = 285;
const RECYCLE_DIST = 360;
const RECYCLE_DIST_SQ = RECYCLE_DIST * RECYCLE_DIST;
const MIN_TRACTOR_SEP_SQ = 76 * 76;
const WIND_RESIST_THRESHOLD = 28.0; // Heavy ~6.5t tractor resists wind up to ~28 m/s

// Authentic classic agricultural paint liveries (linear RGB converted via THREE.Color hex)
const LIVERIES = [
  { name: 'John Deere Green', color: 0x226b20, roughBoost: 0.04 },
  { name: 'Case IH Crimson', color: 0xa41c16, roughBoost: 0.07 },
  { name: 'New Holland Blue', color: 0x16529c, roughBoost: 0.06 },
  { name: 'Vintage Burnt Orange', color: 0xc24f14, roughBoost: 0.11 },
] as const;

const DAMAGE_MUD_COLOR = new THREE.Color(0x2d241c);
const TMP_BASE_COLOR = new THREE.Color();

function targetCountForQuality(level: number): number {
  if (level <= 1) return 2; // Low: 2, Medium: 2
  if (level === 2) return 3; // High: 3
  return 4; // Ultra: 4, Cinematic: 4
}

function wrapAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

/**
 * Normalizes a mesh geometry into a target coordinate space for safe zero-error `mergeGeometries`.
 * - Converts to non-indexed, applies `matrix`, flips triangle winding if `det(matrix) < 0`
 * - Ensures `normal` & `uv` exist, strips extraneous attributes
 * - Optionally bakes a uniform linear color (multiplying any existing vertex color) into `color`
 */
function prepareGeoForMerge(
  src: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  bakeLinearColor?: THREE.Color,
): THREE.BufferGeometry {
  const g = src.index ? src.toNonIndexed() : src.clone();
  g.applyMatrix4(matrix);

  // Flip triangle winding if negative-scale mirror transform was applied
  if (matrix.determinant() < 0) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    const norm = g.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const uv = g.getAttribute('uv') as THREE.BufferAttribute | undefined;
    const col = g.getAttribute('color') as THREE.BufferAttribute | undefined;
    const count = pos.count;
    for (let i = 0; i + 2 < count; i += 3) {
      const a = i + 1;
      const b = i + 2;
      const px = pos.getX(a), py = pos.getY(a), pz = pos.getZ(a);
      pos.setXYZ(a, pos.getX(b), pos.getY(b), pos.getZ(b));
      pos.setXYZ(b, px, py, pz);
      if (norm) {
        const nx = norm.getX(a), ny = norm.getY(a), nz = norm.getZ(a);
        norm.setXYZ(a, norm.getX(b), norm.getY(b), norm.getZ(b));
        norm.setXYZ(b, nx, ny, nz);
      }
      if (uv) {
        const ux = uv.getX(a), uy = uv.getY(a);
        uv.setXY(a, uv.getX(b), uv.getY(b));
        uv.setXY(b, ux, uy);
      }
      if (col) {
        const cx = col.getX(a), cy = col.getY(a), cz = col.getZ(a);
        col.setXYZ(a, col.getX(b), col.getY(b), col.getZ(b));
        col.setXYZ(b, cx, cy, cz);
      }
    }
  }

  if (!g.getAttribute('normal')) g.computeVertexNormals();
  const vertCount = g.getAttribute('position').count;
  if (!g.getAttribute('uv')) {
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(vertCount * 2), 2));
  }

  if (bakeLinearColor) {
    const prevCol = g.getAttribute('color') as THREE.BufferAttribute | undefined;
    const arr = new Float32Array(vertCount * 3);
    const cr = bakeLinearColor.r;
    const cg = bakeLinearColor.g;
    const cb = bakeLinearColor.b;
    if (prevCol) {
      for (let i = 0; i < vertCount; i++) {
        arr[i * 3] = prevCol.getX(i) * cr;
        arr[i * 3 + 1] = prevCol.getY(i) * cg;
        arr[i * 3 + 2] = prevCol.getZ(i) * cb;
      }
    } else {
      for (let i = 0; i < vertCount; i++) {
        arr[i * 3] = cr;
        arr[i * 3 + 1] = cg;
        arr[i * 3 + 2] = cb;
      }
    }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  }

  const keep =
    bakeLinearColor || g.getAttribute('color')
      ? new Set(['position', 'normal', 'uv', 'color'])
      : new Set(['position', 'normal', 'uv']);
  for (const attrName of Object.keys(g.attributes)) {
    if (!keep.has(attrName)) g.deleteAttribute(attrName);
  }
  return g;
}

/**
 * Autonomous Agricultural Farm Tractor & 4-Furrow Plowing System.
 * - Loads `assets/models/vehicles/farm_tractor.glb` once asynchronously, strips KHR_materials_transmission & punctual lights,
 *   and consolidates 172 meshes into ~18–20 draw calls per tractor while preserving animated steering,
 *   spinning wheels, raising/lowering 4-furrow plow, and rotating amber roof beacon.
 * - Runs a realistic agricultural work-plot state machine (`plowing`, `working_pause`, `headland_turn`)
 *   stamping persistent 4-furrow earth grooves via `trail.stampFurrow()` and emitting plow soil-dust points.
 * - Simulates heavy-machinery tornado wind resistance, 3D airborne tumbling, damage & wreckage recycling.
 */
export class TractorSystem {
  private readonly scene: THREE.Scene;
  private readonly group = new THREE.Group();
  private readonly seed: number;
  private readonly roads: ReturnType<typeof createRoads>;
  private readonly weather: Weather;

  private template: TractorTemplate | null = null;
  private sharedLightsMat: THREE.MeshStandardMaterial | null = null;
  private sharedBrakeMat: THREE.MeshStandardMaterial | null = null;
  private readonly sharedDisposables: { geometries: THREE.BufferGeometry[]; materials: THREE.Material[] } = {
    geometries: [],
    materials: [],
  };

  private readonly units: TractorUnit[] = [];
  private targetCount = 3;
  private shadowsEnabled = true;
  private shadowDistanceSq = 68 * 68;
  private spawnCounter = 0;

  // Zero-allocation reusable outputs & temporaries
  private readonly plowDustPoints: PlowDustPoint[] = [];
  private readonly smokePoints: TractorSmokePoint[] = [];
  private readonly colliderPool: TractorCollider[] = [];
  private readonly activeColliders: TractorCollider[] = [];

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
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpFwd = new THREE.Vector3();
  private readonly tmpVec = new THREE.Vector3();

  constructor(
    scene: THREE.Scene,
    seed: number,
    roads: ReturnType<typeof createRoads>,
    weather: Weather,
  ) {
    this.scene = scene;
    this.seed = seed;
    this.roads = roads;
    this.weather = weather;
    this.group.name = 'TractorSystem';
    this.scene.add(this.group);

    for (let i = 0; i < MAX_TRACTORS; i++) {
      this.units.push(this.createEmptyUnit(i));
      this.plowDustPoints.push({ x: 0, y: 0, z: 0, active: false, speed: 0 });
      this.smokePoints.push({ x: 0, y: 0, z: 0, active: false });
      // 2 OBB colliders per tractor: main chassis + rear 4-furrow plow
      this.colliderPool.push({ x: 0, y: 0, z: 0, hx: 1.2, hy: 1.55, hz: 2.4, yaw: 0 });
      this.colliderPool.push({ x: 0, y: 0, z: 0, hx: 0.95, hy: 0.65, hz: 1.85, yaw: 0 });
    }
  }

  private modelsStarted = false;

  /** Streams farm tractor GLB in background after initial boot so startup stays fast & smooth. */
  public startBackgroundModels(): void {
    if (this.modelsStarted) return;
    this.modelsStarted = true;
    void this.loadTemplate();
  }

  private createEmptyUnit(slot: number): TractorUnit {
    return {
      slot,
      active: false,
      rig: null,
      wx: 0,
      y: 0,
      wz: 0,
      yaw: 0,
      pitch: 0,
      roll: 0,
      state: 'plowing',
      speed: 0,
      cruiseSpeed: 4.2,
      steerAngle: 0,
      frontSpin: 0,
      rearSpin: 0,
      plowAngle: 0,
      beaconAngle: slot * 1.7,
      idlePhase: slot * 2.3,
      stateTimer: 0,
      pauseCooldown: 24,
      pauseAfterRow: false,
      plotX: 0,
      plotZ: 0,
      dirX: 0,
      dirZ: 1,
      perpX: 1,
      perpZ: 0,
      rowCount: 8,
      rowLength: 70,
      rowSpacing: 2.6,
      rowIndex: 0,
      rowSweepDir: 1,
      passDir: 1,
      rowProgress: 0,
      turnLiftTimer: 0,
      turnT: 0,
      turnP0x: 0,
      turnP0z: 0,
      turnP1x: 0,
      turnP1z: 0,
      turnP2x: 0,
      turnP2z: 0,
      turnP3x: 0,
      turnP3z: 0,
      nextRowIndex: 1,
      nextPassDir: -1,
      lastStampWx: Number.NaN,
      lastStampWz: Number.NaN,
      backfillRow: 0,
      backfillProg: 0,
      liveryIdx: slot % LIVERIES.length,
      baseRoughness: 0.32,
      damage: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      angVelX: 0,
      angVelY: 0,
      angVelZ: 0,
      rockPitch: 0,
      rockRoll: 0,
      bentPlowX: 0,
      bentPlowZ: 0,
      beaconFlickerPhase: slot * 3.1,
    };
  }

  private wrapFogMaterial(mat: THREE.MeshStandardMaterial): THREE.MeshStandardMaterial {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.fogColor = this.weather.env.fogColor;
      shader.uniforms.fogDensity = this.weather.env.fogDensity;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vPropWorld;')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvPropWorld = worldPosition.xyz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 fogColor;\nuniform float fogDensity;\nvarying vec3 vPropWorld;')
        .replace(
          '#include <fog_fragment>',
          `float fDist = length(cameraPosition - vPropWorld);
           float fAmt = 1.0 - exp(-pow(fDist * fogDensity, 1.55));
           gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, clamp(fAmt, 0.0, 1.0));`,
        );
    };
    mat.customProgramCacheKey = () => 'steppa-prop-fog';
    return mat;
  }

  private sanitizeStandardMaterial(src: THREE.Material): THREE.MeshStandardMaterial {
    const cloned = src.clone() as THREE.MeshStandardMaterial;
    // CRITICAL: strip KHR_materials_transmission so Three.js NEVER runs a hidden 2x renderTransmissionPass!
    const phys = cloned as unknown as THREE.MeshPhysicalMaterial;
    if (phys.isMeshPhysicalMaterial && phys.transmission > 0) {
      phys.transmission = 0;
      phys.transparent = true;
      phys.opacity = Math.max(0.42, Math.min(0.65, phys.opacity || 0.48));
      phys.depthWrite = false;
    }
    if (cloned.isMeshStandardMaterial) {
      cloned.envMapIntensity = cloned.transparent ? 1.05 : 0.85;
      if (cloned.map) {
        cloned.map.colorSpace = THREE.SRGBColorSpace;
        registerManagedTexture(cloned.map, 'diff');
      }
      if (cloned.normalMap) registerManagedTexture(cloned.normalMap, 'detail');
      if (cloned.roughnessMap) registerManagedTexture(cloned.roughnessMap, 'detail');
      if (cloned.metalnessMap) registerManagedTexture(cloned.metalnessMap, 'detail');
      if (cloned.aoMap) registerManagedTexture(cloned.aoMap, 'detail');
      this.wrapFogMaterial(cloned);
    }
    this.sharedDisposables.materials.push(cloned);
    return cloned;
  }

  private async loadTemplate(): Promise<void> {
    const gltf = await loadGLTFModel(`${import.meta.env.BASE_URL}assets/models/vehicles/farm_tractor.glb`);
    if (!gltf) return;

    const root = gltf.scene;
    // CRITICAL: Strip ALL embedded KHR_lights_punctual lights from GLB root so tractors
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

    const findObj = (name: string): THREE.Object3D | null => root.getObjectByName(name) ?? null;

    const bodyNode = findObj('Body_Suspension') ?? root;
    const plowNode = findObj('Plow_Hitch_Pivot');
    const beaconNode = findObj('Rotating_Beacon');
    const wheelFLSteerNode = findObj('Wheel_FL_Steer');
    const wheelFLSpinNode = findObj('Wheel_FL_Spin');
    const wheelFRSteerNode = findObj('Wheel_FR_Steer');
    const wheelFRSpinNode = findObj('Wheel_FR_Spin');
    const wheelRLSteerNode = findObj('Wheel_RL_Steer');
    const wheelRLSpinNode = findObj('Wheel_RL_Spin');
    const wheelRRSteerNode = findObj('Wheel_RR_Steer');
    const wheelRRSpinNode = findObj('Wheel_RR_Spin');

    // Locate the inner rotating reflector child inside Rotating_Beacon (node with mesh=81 / offset y~0.23)
    let beaconReflectorNode: THREE.Object3D | null = null;
    if (beaconNode) {
      for (let i = 0; i < beaconNode.children.length; i++) {
        const ch = beaconNode.children[i]!;
        if (!(ch as THREE.Mesh).isMesh && ch.children.length > 0) {
          beaconReflectorNode = ch;
          break;
        }
      }
    }

    const tmpWorldPos = new THREE.Vector3();
    const invParent = new THREE.Matrix4();
    const relMat = new THREE.Matrix4();

    const getWorldPos = (obj: THREE.Object3D | null, fallbackX: number, fallbackY: number, fallbackZ: number) => {
      if (!obj) return new THREE.Vector3(fallbackX, fallbackY, fallbackZ);
      obj.getWorldPosition(tmpWorldPos);
      return tmpWorldPos.clone();
    };

    const isDescendantOfAny = (obj: THREE.Object3D, ancestors: Set<THREE.Object3D>): boolean => {
      let cur: THREE.Object3D | null = obj;
      while (cur) {
        if (ancestors.has(cur)) return true;
        cur = cur.parent;
      }
      return false;
    };

    // Shared consolidated vertex-colored materials (cuts 172 meshes -> ~20 draw calls!)
    const chassisTrimMat = this.wrapFogMaterial(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 0.52,
        metalness: 0.42,
        vertexColors: true,
        envMapIntensity: 0.85,
      }),
    );
    const glassMat = this.wrapFogMaterial(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 0.06,
        metalness: 0.08,
        transparent: true,
        opacity: 0.46,
        depthWrite: false,
        vertexColors: true,
        envMapIntensity: 1.15,
      }),
    );
    const lightsMat = this.wrapFogMaterial(
      new THREE.MeshStandardMaterial({
        color: 0xfff4d6,
        emissive: 0xffe4b0,
        emissiveIntensity: 0.45,
        roughness: 0.12,
        metalness: 0.05,
        vertexColors: true,
        envMapIntensity: 0.9,
      }),
    );
    const brakeMat = this.wrapFogMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x8f0c08,
        emissive: 0xff160a,
        emissiveIntensity: 0.55,
        roughness: 0.18,
        metalness: 0.05,
        envMapIntensity: 0.85,
      }),
    );
    this.sharedLightsMat = lightsMat;
    this.sharedBrakeMat = brakeMat;

    const plowFrameMat = this.wrapFogMaterial(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 0.44,
        metalness: 0.36,
        vertexColors: true,
        envMapIntensity: 0.85,
      }),
    );
    const wheelRimTreadMat = this.wrapFogMaterial(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 0.72,
        metalness: 0.18,
        vertexColors: true,
        envMapIntensity: 0.75,
      }),
    );
    const fenderMat = this.wrapFogMaterial(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 0.52,
        metalness: 0.25,
        vertexColors: true,
        envMapIntensity: 0.8,
      }),
    );
    this.sharedDisposables.materials.push(chassisTrimMat, glassMat, lightsMat, brakeMat, plowFrameMat, wheelRimTreadMat, fenderMat);

    const sanitizedCache = new Map<THREE.Material, THREE.MeshStandardMaterial>();
    const getSanitized = (raw: THREE.Material) => {
      let s = sanitizedCache.get(raw);
      if (!s) {
        s = this.sanitizeStandardMaterial(raw);
        sanitizedCache.set(raw, s);
      }
      return s;
    };

    const mergeInto = (
      geos: THREE.BufferGeometry[],
      mat: THREE.MeshStandardMaterial,
      castShadow: boolean,
      key: MergedPart['key'],
      out: MergedPart[],
    ) => {
      if (geos.length === 0) return;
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
      if (!merged) return;
      merged.computeBoundingSphere();
      this.sharedDisposables.geometries.push(merged);
      out.push({ geometry: merged, material: mat, castShadow, key });
    };

    // 1. STATIC BODY PARTS (excluding Plow_Hitch_Pivot, Rotating_Beacon reflector, and Wheels)
    const bodyExclude = new Set<THREE.Object3D>();
    if (plowNode) bodyExclude.add(plowNode);
    if (beaconReflectorNode) bodyExclude.add(beaconReflectorNode);
    if (wheelFLSteerNode) bodyExclude.add(wheelFLSteerNode);
    if (wheelFRSteerNode) bodyExclude.add(wheelFRSteerNode);
    if (wheelRLSteerNode) bodyExclude.add(wheelRLSteerNode);
    if (wheelRRSteerNode) bodyExclude.add(wheelRRSteerNode);

    const bodyParts: MergedPart[] = [];
    {
      invParent.copy(bodyNode.matrixWorld).invert();
      const bodyPaintGeos: THREE.BufferGeometry[] = [];
      let bodyPaintRawMat: THREE.Material | null = null;
      const chassisGeos: THREE.BufferGeometry[] = [];
      const glassGeos: THREE.BufferGeometry[] = [];
      const lightsGeos: THREE.BufferGeometry[] = [];
      const brakeGeos: THREE.BufferGeometry[] = [];
      const beaconDomeGeos: THREE.BufferGeometry[] = [];
      let beaconDomeRawMat: THREE.Material | null = null;
      const texturedGroups = new Map<
        THREE.Material,
        { mat: THREE.MeshStandardMaterial; geos: THREE.BufferGeometry[]; key: MergedPart['key']; shadow: boolean }
      >();

      bodyNode.traverse((obj) => {
        if (!(obj as THREE.Mesh).isMesh) return;
        if (isDescendantOfAny(obj, bodyExclude)) return;
        const mesh = obj as THREE.Mesh;
        const raw = Array.isArray(mesh.material) ? mesh.material[0]! : mesh.material;
        const std = raw as THREE.MeshStandardMaterial;
        const matName = raw.name || '';
        relMat.multiplyMatrices(invParent, mesh.matrixWorld);

        if (matName === 'Tractor_Body_Paint') {
          bodyPaintRawMat = raw;
          bodyPaintGeos.push(prepareGeoForMerge(mesh.geometry, relMat));
        } else if (matName === 'Rotating_Beacon_Amber') {
          beaconDomeRawMat = raw;
          beaconDomeGeos.push(prepareGeoForMerge(mesh.geometry, relMat));
        } else if (matName === 'Cab_Panoramic_Glass' || matName === 'Light_Clear_Lens') {
          glassGeos.push(prepareGeoForMerge(mesh.geometry, relMat, std.color ?? new THREE.Color(0x9ec5db)));
        } else if (matName === 'Tractor_Headlight_Mat' || matName === 'Cab_WorkLight_Mat') {
          lightsGeos.push(prepareGeoForMerge(mesh.geometry, relMat, std.color ?? new THREE.Color(0xfff4d6)));
        } else if (matName === 'Brake_LED_Mat') {
          brakeGeos.push(prepareGeoForMerge(mesh.geometry, relMat));
        } else if (std.map) {
          let entry = texturedGroups.get(raw);
          if (!entry) {
            const key: MergedPart['key'] =
              matName === 'Tractor_Perforated_Grille'
                ? 'grille'
                : matName === 'SMV_Safety_Triangle'
                ? 'smv'
                : 'generic';
            entry = { mat: getSanitized(raw), geos: [], key, shadow: key !== 'smv' };
            texturedGroups.set(raw, entry);
          }
          entry.geos.push(prepareGeoForMerge(mesh.geometry, relMat));
        } else {
          chassisGeos.push(prepareGeoForMerge(mesh.geometry, relMat, std.color ?? new THREE.Color(0x22252a)));
        }
      });

      if (bodyPaintRawMat) {
        mergeInto(bodyPaintGeos, getSanitized(bodyPaintRawMat), true, 'bodyPaint', bodyParts);
      } else {
        for (const g of bodyPaintGeos) g.dispose();
      }
      mergeInto(chassisGeos, chassisTrimMat, true, 'chassisTrim', bodyParts);
      for (const entry of texturedGroups.values()) {
        mergeInto(entry.geos, entry.mat, entry.shadow, entry.key, bodyParts);
      }
      mergeInto(glassGeos, glassMat, false, 'glass', bodyParts);
      mergeInto(lightsGeos, lightsMat, false, 'lights', bodyParts);
      mergeInto(brakeGeos, brakeMat, false, 'generic', bodyParts);
      if (beaconDomeRawMat) {
        const domeMat = getSanitized(beaconDomeRawMat);
        domeMat.transparent = true;
        domeMat.opacity = 0.88;
        domeMat.depthWrite = false;
        mergeInto(beaconDomeGeos, domeMat, false, 'beaconDome', bodyParts);
      } else {
        for (const g of beaconDomeGeos) g.dispose();
      }
    }

    // 2. ROTATING BEACON INNER REFLECTOR (spins around Y inside amber dome)
    const beaconPivotPos = getWorldPos(beaconNode, 0.64, 2.98, -0.92);
    const beaconReflectorPos = getWorldPos(beaconReflectorNode, 0.64, 3.21, -0.92);
    const beaconReflectorParts: MergedPart[] = [];
    if (beaconReflectorNode) {
      invParent.copy(beaconReflectorNode.matrixWorld).invert();
      const reflGeos: THREE.BufferGeometry[] = [];
      let reflMat: THREE.MeshStandardMaterial | null = null;
      beaconReflectorNode.traverse((obj) => {
        if (!(obj as THREE.Mesh).isMesh) return;
        const mesh = obj as THREE.Mesh;
        const raw = Array.isArray(mesh.material) ? mesh.material[0]! : mesh.material;
        if (!reflMat) reflMat = getSanitized(raw);
        relMat.multiplyMatrices(invParent, mesh.matrixWorld);
        reflGeos.push(prepareGeoForMerge(mesh.geometry, relMat));
      });
      if (reflMat) mergeInto(reflGeos, reflMat, false, 'generic', beaconReflectorParts);
      else for (const g of reflGeos) g.dispose();
    }

    // 3. PLOW HITCH PIVOT + FOUR-FURROW PLOW (2 draw calls: enamel/iron frame + textured moldboard steel)
    const plowPivotPos = getWorldPos(plowNode, 0, 0.62, -1.22);
    const plowParts: MergedPart[] = [];
    if (plowNode) {
      // Remove the tiny -0.015 rad rest pitch in the GLB by baking relative to an unrotated pivot at plowPivotPos
      invParent.makeTranslation(-plowPivotPos.x, -plowPivotPos.y, -plowPivotPos.z);
      const frameGeos: THREE.BufferGeometry[] = [];
      const steelGroups = new Map<THREE.Material, { mat: THREE.MeshStandardMaterial; geos: THREE.BufferGeometry[] }>();

      plowNode.traverse((obj) => {
        if (!(obj as THREE.Mesh).isMesh) return;
        const mesh = obj as THREE.Mesh;
        const raw = Array.isArray(mesh.material) ? mesh.material[0]! : mesh.material;
        const std = raw as THREE.MeshStandardMaterial;
        relMat.multiplyMatrices(invParent, mesh.matrixWorld);
        if (std.map) {
          let entry = steelGroups.get(raw);
          if (!entry) {
            entry = { mat: getSanitized(raw), geos: [] };
            steelGroups.set(raw, entry);
          }
          entry.geos.push(prepareGeoForMerge(mesh.geometry, relMat));
        } else {
          frameGeos.push(prepareGeoForMerge(mesh.geometry, relMat, std.color ?? new THREE.Color(0x1f3d7a)));
        }
      });

      mergeInto(frameGeos, plowFrameMat, true, 'generic', plowParts);
      for (const entry of steelGroups.values()) {
        mergeInto(entry.geos, entry.mat, true, 'generic', plowParts);
      }
    }

    // Helper for wheel steer fenders & spinning wheel assemblies
    const buildWheelFender = (steerNode: THREE.Object3D | null, spinNode: THREE.Object3D | null): MergedPart[] => {
      const out: MergedPart[] = [];
      if (!steerNode) return out;
      const ex = new Set<THREE.Object3D>();
      if (spinNode) ex.add(spinNode);
      invParent.copy(steerNode.matrixWorld).invert();
      const geos: THREE.BufferGeometry[] = [];
      steerNode.traverse((obj) => {
        if (!(obj as THREE.Mesh).isMesh) return;
        if (isDescendantOfAny(obj, ex)) return;
        const mesh = obj as THREE.Mesh;
        const raw = Array.isArray(mesh.material) ? mesh.material[0]! : mesh.material;
        const std = raw as THREE.MeshStandardMaterial;
        relMat.multiplyMatrices(invParent, mesh.matrixWorld);
        geos.push(prepareGeoForMerge(mesh.geometry, relMat, std.color ?? new THREE.Color(0x16181c)));
      });
      mergeInto(geos, fenderMat, true, 'generic', out);
      return out;
    };

    const buildWheelSpin = (spinNode: THREE.Object3D | null): MergedPart[] => {
      const out: MergedPart[] = [];
      if (!spinNode) return out;
      invParent.copy(spinNode.matrixWorld).invert();
      const untexGeos: THREE.BufferGeometry[] = [];
      const texGroups = new Map<THREE.Material, { mat: THREE.MeshStandardMaterial; geos: THREE.BufferGeometry[] }>();
      spinNode.traverse((obj) => {
        if (!(obj as THREE.Mesh).isMesh) return;
        const mesh = obj as THREE.Mesh;
        const raw = Array.isArray(mesh.material) ? mesh.material[0]! : mesh.material;
        const std = raw as THREE.MeshStandardMaterial;
        relMat.multiplyMatrices(invParent, mesh.matrixWorld);
        if (std.map) {
          let entry = texGroups.get(raw);
          if (!entry) {
            entry = { mat: getSanitized(raw), geos: [] };
            texGroups.set(raw, entry);
          }
          entry.geos.push(prepareGeoForMerge(mesh.geometry, relMat));
        } else {
          untexGeos.push(prepareGeoForMerge(mesh.geometry, relMat, std.color ?? new THREE.Color(0x1b1d20)));
        }
      });
      mergeInto(untexGeos, wheelRimTreadMat, true, 'generic', out);
      for (const entry of texGroups.values()) {
        mergeInto(entry.geos, entry.mat, true, 'generic', out);
      }
      return out;
    };

    this.template = {
      bodyParts,
      beaconPivotPos,
      beaconReflectorPos,
      beaconReflectorParts,
      plowPivotPos,
      plowParts,
      wheelFLSteerPos: getWorldPos(wheelFLSteerNode, 0.88, 0.56, 2.02),
      wheelFLFenderParts: buildWheelFender(wheelFLSteerNode, wheelFLSpinNode),
      wheelFLSpinParts: buildWheelSpin(wheelFLSpinNode),
      wheelFRSteerPos: getWorldPos(wheelFRSteerNode, -0.88, 0.56, 2.02),
      wheelFRFenderParts: buildWheelFender(wheelFRSteerNode, wheelFRSpinNode),
      wheelFRSpinParts: buildWheelSpin(wheelFRSpinNode),
      wheelRLPos: getWorldPos(wheelRLSteerNode, 0.94, 0.88, -0.68),
      wheelRLSpinParts: buildWheelSpin(wheelRLSpinNode),
      wheelRRPos: getWorldPos(wheelRRSteerNode, -0.94, 0.88, -0.68),
      wheelRRSpinParts: buildWheelSpin(wheelRRSpinNode),
    };

    // Instantiate rigs for all slots once the shared template is ready
    for (let i = 0; i < MAX_TRACTORS; i++) {
      const unit = this.units[i]!;
      unit.rig = this.buildRig(unit.liveryIdx);
      unit.rig.root.visible = unit.active;
      this.group.add(unit.rig.root);
      this.applyLiveryAndDamage(unit);
    }
  }

  private buildRig(liveryIdx: number): TractorRig {
    const tpl = this.template!;
    const root = new THREE.Group();
    const bodyGroup = new THREE.Group();
    root.add(bodyGroup);

    const shadowMeshes: THREE.Mesh[] = [];
    let bodyPaintMat: THREE.MeshStandardMaterial | null = null;
    let beaconDomeMat: THREE.MeshStandardMaterial | null = null;

    const addParts = (parent: THREE.Object3D, parts: MergedPart[]) => {
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i]!;
        let mat = p.material;
        if (p.key === 'bodyPaint') {
          mat = this.wrapFogMaterial(p.material.clone());
          bodyPaintMat = mat;
        } else if (p.key === 'beaconDome') {
          mat = this.wrapFogMaterial(p.material.clone());
          beaconDomeMat = mat;
        }
        const mesh = new THREE.Mesh(p.geometry, mat);
        mesh.castShadow = p.castShadow && this.shadowsEnabled;
        mesh.receiveShadow = true;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        if (p.castShadow) shadowMeshes.push(mesh);
        parent.add(mesh);
      }
    };

    addParts(bodyGroup, tpl.bodyParts);

    // Fallback materials if GLB lacked named slots
    if (!bodyPaintMat) {
      bodyPaintMat = this.wrapFogMaterial(new THREE.MeshStandardMaterial({ color: LIVERIES[liveryIdx]!.color }));
    }
    if (!beaconDomeMat) {
      beaconDomeMat = this.wrapFogMaterial(
        new THREE.MeshStandardMaterial({ color: 0xff7a00, emissive: 0xff5500, emissiveIntensity: 1.5 }),
      );
    }

    const beaconReflector = new THREE.Group();
    beaconReflector.position.copy(tpl.beaconReflectorPos);
    addParts(beaconReflector, tpl.beaconReflectorParts);
    bodyGroup.add(beaconReflector);

    const plowPivot = new THREE.Group();
    plowPivot.position.copy(tpl.plowPivotPos);
    addParts(plowPivot, tpl.plowParts);
    bodyGroup.add(plowPivot);

    const wheelFLSteer = new THREE.Group();
    wheelFLSteer.position.copy(tpl.wheelFLSteerPos);
    addParts(wheelFLSteer, tpl.wheelFLFenderParts);
    const wheelFLSpin = new THREE.Group();
    addParts(wheelFLSpin, tpl.wheelFLSpinParts);
    wheelFLSteer.add(wheelFLSpin);
    root.add(wheelFLSteer);

    const wheelFRSteer = new THREE.Group();
    wheelFRSteer.position.copy(tpl.wheelFRSteerPos);
    addParts(wheelFRSteer, tpl.wheelFRFenderParts);
    const wheelFRSpin = new THREE.Group();
    addParts(wheelFRSpin, tpl.wheelFRSpinParts);
    wheelFRSteer.add(wheelFRSpin);
    root.add(wheelFRSteer);

    const wheelRLSpin = new THREE.Group();
    wheelRLSpin.position.copy(tpl.wheelRLPos);
    addParts(wheelRLSpin, tpl.wheelRLSpinParts);
    root.add(wheelRLSpin);

    const wheelRRSpin = new THREE.Group();
    wheelRRSpin.position.copy(tpl.wheelRRPos);
    addParts(wheelRRSpin, tpl.wheelRRSpinParts);
    root.add(wheelRRSpin);

    return {
      root,
      bodyGroup,
      plowPivot,
      beaconReflector,
      wheelFLSteer,
      wheelFLSpin,
      wheelFRSteer,
      wheelFRSpin,
      wheelRLSpin,
      wheelRRSpin,
      bodyPaintMat,
      beaconDomeMat,
      shadowMeshes,
    };
  }

  private applyLiveryAndDamage(unit: TractorUnit): void {
    const rig = unit.rig;
    if (!rig) return;
    const liv = LIVERIES[unit.liveryIdx % LIVERIES.length]!;
    TMP_BASE_COLOR.setHex(liv.color);
    const dmg = unit.damage;
    if (dmg > 0.001) {
      TMP_BASE_COLOR.lerp(DAMAGE_MUD_COLOR, Math.min(0.86, dmg * 0.92));
    }
    rig.bodyPaintMat.color.copy(TMP_BASE_COLOR);
    rig.bodyPaintMat.roughness = Math.min(0.92, unit.baseRoughness + dmg * 0.56);
    rig.bodyPaintMat.metalness = Math.max(0.05, 0.34 * (1 - dmg * 0.78));
  }

  /**
   * Attempts to spawn a tractor on a clean, verified agricultural work plot within [68m, 285m] of the player.
   * Strictly checks every waypoint & headland turn zone against asphalt (>18m), dirt (>14m), and structures (>14m).
   */
  private trySpawnUnit(
    unit: TractorUnit,
    playerWx: number,
    playerWz: number,
    isClearOfStructures?: StructureClearanceFn,
    maxAttempts = 4,
  ): boolean {
    const s = this.seed;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const n = ++this.spawnCounter;
      const r1 = hash(s, n, unit.slot, 901);
      const r2 = hash(s, n, unit.slot, 902);
      const r3 = hash(s, n, unit.slot, 903);
      const r4 = hash(s, n, unit.slot, 904);
      const r5 = hash(s, n, unit.slot, 905);

      const ang = r1 * Math.PI * 2;
      const dist = MIN_SPAWN_DIST + r2 * (MAX_SPAWN_DIST - MIN_SPAWN_DIST);
      const cx = playerWx + Math.cos(ang) * dist;
      const cz = playerWz + Math.sin(ang) * dist;

      // Ensure ample separation from other active tractors so work plots never overlap
      let tooClose = false;
      for (let j = 0; j < MAX_TRACTORS; j++) {
        const other = this.units[j]!;
        if (!other.active || other.slot === unit.slot) continue;
        const dx = cx - other.wx;
        const dz = cz - other.wz;
        if (dx * dx + dz * dz < MIN_TRACTOR_SEP_SQ) {
          tooClose = true;
          break;
        }
      }
      if (tooClose) continue;

      // Prefer active wheat/crop/stubble fields (0, 1, 2; allow 3 plowed occasionally, avoid sunflowers unless fallback)
      const fType = fieldAt(s, cx, cz);
      if (fType !== 0 && fType !== 1 && fType !== 2 && !(fType === 3 && r3 < 0.35)) continue;

      // Align rectangular work plot with field grid axes + slight organic field-edge angle
      const alongX = r3 < 0.5;
      const baseYaw = (alongX ? Math.PI * 0.5 : 0) + (r4 - 0.5) * 0.24;
      const dirX = Math.sin(baseYaw);
      const dirZ = Math.cos(baseYaw);
      const perpX = dirZ;
      const perpZ = -dirX;

      const rowCount = 6 + Math.floor(r4 * 5); // 6..10 parallel furrow rows
      const rowLength = 52 + r5 * 43; // 52..95m furrow length
      const rowSpacing = 2.6;
      const halfWidth = (rowCount - 1) * rowSpacing * 0.5;
      const halfLen = rowLength * 0.5;

      const plotX = cx - dirX * halfLen - perpX * halfWidth;
      const plotZ = cz - dirZ * halfLen - perpZ * halfWidth;

      // Strictly verify EVERY waypoint + 13m headland turn clearance (<= 9.5m step spacing)
      // across outer & interior rows so neither tractor nor 5m rear plow EVER clips a road or building!
      let clear = true;
      const rowStep = Math.max(1, Math.floor((rowCount - 1) / 3));
      const startAlong = -13;
      const endAlong = rowLength + 13;
      const alongSteps = Math.max(8, Math.ceil((endAlong - startAlong) / 9.5));
      const alongStepSize = (endAlong - startAlong) / alongSteps;

      for (let rIdx = 0; rIdx < rowCount && clear; rIdx += rowStep) {
        const rOff = rIdx * rowSpacing;
        for (let ai = 0; ai <= alongSteps; ai++) {
          const along = startAlong + ai * alongStepSize;
          const px = plotX + perpX * rOff + dirX * along;
          const pz = plotZ + perpZ * rOff + dirZ * along;
          this.roads.sample(px, pz, this.tmpSample);
          if (this.tmpSample.asphalt <= 18 || this.tmpSample.dirt <= 14) {
            clear = false;
            break;
          }
          if (isClearOfStructures && !isClearOfStructures(px, pz, 14)) {
            clear = false;
            break;
          }
          // Keep core rows inside valid agricultural crop/stubble/plowed fields
          if (along >= 0 && along <= rowLength) {
            const ft = fieldAt(s, px, pz);
            if (ft === 4) {
              clear = false;
              break;
            }
          }
        }
        // Always include the outermost final row (rowCount - 1)
        if (clear && rIdx < rowCount - 1 && rIdx + rowStep >= rowCount) {
          rIdx = rowCount - 1 - rowStep;
        }
      }
      if (!clear) continue;

      // Valid work plot found! Initialize tractor actively mid-job on an interior furrow row
      const startRow = Math.min(rowCount - 2, Math.max(1, Math.floor(1 + r1 * (rowCount - 2))));
      const startPassDir = startRow % 2 === 0 ? 1 : -1;
      const startProg = rowLength * (0.18 + r2 * 0.58);

      unit.active = true;
      unit.plotX = plotX;
      unit.plotZ = plotZ;
      unit.dirX = dirX;
      unit.dirZ = dirZ;
      unit.perpX = perpX;
      unit.perpZ = perpZ;
      unit.rowCount = rowCount;
      unit.rowLength = rowLength;
      unit.rowSpacing = rowSpacing;
      unit.rowIndex = startRow;
      unit.rowSweepDir = 1;
      unit.passDir = startPassDir;
      unit.rowProgress = startProg;

      const along = startPassDir === 1 ? startProg : rowLength - startProg;
      unit.wx = plotX + perpX * (startRow * rowSpacing) + dirX * along;
      unit.wz = plotZ + perpZ * (startRow * rowSpacing) + dirZ * along;
      unit.y = this.roads.sample(unit.wx, unit.wz, this.tmpSample).height;
      unit.yaw = Math.atan2(dirX * startPassDir, dirZ * startPassDir);
      unit.pitch = 0;
      unit.roll = 0;

      unit.state = 'plowing';
      unit.cruiseSpeed = 3.8 + r5 * 1.0; // 3.8..4.8 m/s
      unit.speed = unit.cruiseSpeed * 0.85;
      unit.steerAngle = 0;
      unit.plowAngle = 0;
      unit.stateTimer = 0;
      unit.pauseCooldown = 16 + r3 * 22;
      unit.pauseAfterRow = false;
      unit.lastStampWx = Number.NaN;
      unit.lastStampWz = Number.NaN;
      unit.backfillRow = 0;
      unit.backfillProg = 0;

      // Reset damage & tornado physics, assign livery variation
      unit.liveryIdx = (unit.slot + (n % LIVERIES.length)) % LIVERIES.length;
      const liv = LIVERIES[unit.liveryIdx]!;
      unit.baseRoughness = 0.28 + liv.roughBoost + (r4 - 0.5) * 0.04;
      unit.damage = 0;
      unit.vx = unit.vy = unit.vz = 0;
      unit.angVelX = unit.angVelY = unit.angVelZ = 0;
      unit.rockPitch = unit.rockRoll = 0;
      unit.bentPlowX = unit.bentPlowZ = 0;

      this.applyLiveryAndDamage(unit);
      if (unit.rig) unit.rig.root.visible = true;
      return true;
    }
    return false;
  }

  private deactivateUnit(unit: TractorUnit): void {
    unit.active = false;
    if (unit.rig) unit.rig.root.visible = false;
    const dust = this.plowDustPoints[unit.slot]!;
    dust.active = false;
    dust.speed = 0;
    this.smokePoints[unit.slot]!.active = false;
  }

  private beginHeadlandTurn(unit: TractorUnit): void {
    let nextRow = unit.rowIndex + unit.rowSweepDir;
    if (nextRow >= unit.rowCount) {
      unit.rowSweepDir = -1;
      nextRow = Math.max(0, unit.rowCount - 2);
    } else if (nextRow < 0) {
      unit.rowSweepDir = 1;
      nextRow = Math.min(unit.rowCount - 1, 1);
    }
    const nextPassDir = -unit.passDir;
    const travelX = unit.dirX * unit.passDir;
    const travelZ = unit.dirZ * unit.passDir;

    // Exact exit point at row end & entry point at next parallel row
    const endAlong = unit.passDir === 1 ? unit.rowLength : 0;
    const p0x = unit.wx;
    const p0z = unit.wz;
    const p3x = unit.plotX + unit.perpX * (nextRow * unit.rowSpacing) + unit.dirX * endAlong;
    const p3z = unit.plotZ + unit.perpZ * (nextRow * unit.rowSpacing) + unit.dirZ * endAlong;

    // Smooth cubic Bezier headland U-turn: tangent at t=0 is +travel, at t=1 is -travel (zero snap!)
    // 6.4m reach keeps apex (4.8m) + 5m rear plow strictly inside the verified 13m headland buffer!
    const headlandReach = 6.4;
    unit.turnP0x = p0x;
    unit.turnP0z = p0z;
    unit.turnP1x = p0x + travelX * headlandReach;
    unit.turnP1z = p0z + travelZ * headlandReach;
    unit.turnP2x = p3x + travelX * headlandReach;
    unit.turnP2z = p3z + travelZ * headlandReach;
    unit.turnP3x = p3x;
    unit.turnP3z = p3z;
    unit.nextRowIndex = nextRow;
    unit.nextPassDir = nextPassDir;
    unit.turnLiftTimer = 0.35; // brief pause while hydraulics raise plow clear of soil
    unit.turnT = 0;
    unit.state = 'headland_turn';
  }

  private alignTerrainOrientation(unit: TractorUnit, dt: number): void {
    const fwdX = Math.sin(unit.yaw);
    const fwdZ = Math.cos(unit.yaw);
    // +X local = Left = (cos(yaw), -sin(yaw)) in world XZ when +Z = (sin(yaw), cos(yaw))
    const leftX = fwdZ;
    const leftZ = -fwdX;

    const hCenter = this.roads.sample(unit.wx, unit.wz, this.tmpSample).height;
    const hFront = this.roads.sample(unit.wx + fwdX * 2.0, unit.wz + fwdZ * 2.0, this.tmpSample).height;
    const hRear = this.roads.sample(unit.wx - fwdX * 1.6, unit.wz - fwdZ * 1.6, this.tmpSample).height;
    const hLeft = this.roads.sample(unit.wx + leftX * 1.0, unit.wz + leftZ * 1.0, this.tmpSample).height;
    const hRight = this.roads.sample(unit.wx - leftX * 1.0, unit.wz - leftZ * 1.0, this.tmpSample).height;

    // Positive X rotation pitches +Z down -> when hFront > hRear, targetPitch < 0 lifts nose up
    const targetPitch = Math.atan2(hRear - hFront, 3.6);
    // Positive Z rotation lifts +X (left) up -> when hLeft > hRight, targetRoll > 0
    const targetRoll = Math.atan2(hLeft - hRight, 2.0);

    const k = dt > 0 ? 1 - Math.exp(-dt * 6.5) : 1;
    unit.y = hCenter;
    unit.pitch += (targetPitch - unit.pitch) * k;
    unit.roll += (targetRoll - unit.roll) * k;
  }

  /**
   * Computes the exact lowest local vertical extent of [x:-1.18..1.18, y:0..2.98, z:-1.7..2.45]
   * under Euler(pitch, yaw, roll) so upright, tipped, nose-dived, and upside-down tractors rest flush on terrain.
   */
  private computeGroundClearance(pitch: number, yaw: number, roll: number): number {
    this.tmpEuler.set(pitch, yaw, roll, 'YXZ');
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.tmpUp.set(0, 1, 0).applyQuaternion(this.tmpQuat);
    this.tmpRight.set(1, 0, 0).applyQuaternion(this.tmpQuat);
    this.tmpFwd.set(0, 0, 1).applyQuaternion(this.tmpQuat);
    const minLocalY =
      Math.min(0, this.tmpUp.y * 2.98) -
      Math.abs(this.tmpRight.y) * 1.18 +
      Math.min(this.tmpFwd.y * 2.45, -this.tmpFwd.y * 1.7);
    return Math.max(0, -minLocalY);
  }

  private updateTornadoCaught(
    unit: TractorUnit,
    dt: number,
    windX: number,
    windZ: number,
    windSpeed: number,
    vortex: VortexSample,
    origin: { x: number; z: number },
  ): void {
    if (
      !Number.isFinite(unit.wx) ||
      !Number.isFinite(unit.y) ||
      !Number.isFinite(unit.wz) ||
      !Number.isFinite(unit.vx) ||
      !Number.isFinite(unit.vy) ||
      !Number.isFinite(unit.vz)
    ) {
      this.deactivateUnit(unit);
      return;
    }
    const groundY = this.roads.sample(unit.wx, unit.wz, this.tmpSample).height;

    // Aerodynamic drag + Rankine vortex suction/updraft acting on ~6.5t farm tractor
    const excessWind = Math.max(0, windSpeed - 20);
    const dragGain = Math.min(2.4, 0.032 * excessWind);
    const targetVx = windX * 0.62;
    const targetVz = windZ * 0.62;

    if (windSpeed > 24 && vortex.active) {
      unit.vx += (targetVx - unit.vx) * Math.min(1, dragGain * dt);
      unit.vz += (targetVz - unit.vz) * Math.min(1, dragGain * dt);

      // Inward radial pull near vortex wall
      const sx = unit.wx - origin.x;
      const sz = unit.wz - origin.z;
      const toCx = vortex.cx - sx;
      const toCz = vortex.cz - sz;
      const dist = Math.max(2, Math.hypot(toCx, toCz));
      if (dist < vortex.radius * 2.6) {
        const pull = Math.min(18, (windSpeed - 24) * 0.32 * vortex.strength);
        unit.vx += (toCx / dist) * pull * dt;
        unit.vz += (toCz / dist) * pull * dt;
      }

      // Strong updraft lift above ~32 m/s (capped altitude so tractor tumbles dramatically in the debris cloud)
      const agl = Math.max(0, unit.y - groundY);
      const liftFactor = Math.max(0, (windSpeed - 31) / 28) * Math.max(0.35, vortex.strength);
      const heightFade = Math.max(0, 1 - agl / 24);
      const updraftAccel = liftFactor * 22.5 * heightFade;
      unit.vy += (updraftAccel - 9.81) * dt;

      // Heavy tumbling torque
      const spinDrive = Math.min(1.6, (windSpeed - 26) * 0.035);
      unit.angVelX += (Math.sin(unit.idlePhase * 1.9) * spinDrive - unit.angVelX * 0.4) * dt * 2.2;
      unit.angVelY += (spinDrive * 1.35 - unit.angVelY * 0.35) * dt * 2.0;
      unit.angVelZ += (Math.cos(unit.idlePhase * 1.5) * spinDrive * 1.2 - unit.angVelZ * 0.4) * dt * 2.2;

      // Progressive visible damage in extreme wind
      unit.damage = Math.min(1, unit.damage + dt * (0.14 + liftFactor * 0.22));
      unit.bentPlowX += (0.42 - unit.bentPlowX) * Math.min(1, dt * 1.8);
      unit.bentPlowZ += (((unit.slot & 1) ? 0.38 : -0.38) - unit.bentPlowZ) * Math.min(1, dt * 1.6);
    } else {
      // Gravity & air drag as vortex moves away
      unit.vy -= 9.81 * dt;
      const airDrag = Math.exp(-dt * 0.35);
      unit.vx *= airDrag;
      unit.vz *= airDrag;
    }

    // Clamp extreme velocities for numerical stability
    const hSpd = Math.hypot(unit.vx, unit.vz);
    if (hSpd > 38) {
      const s = 38 / hSpd;
      unit.vx *= s;
      unit.vz *= s;
    }
    if (unit.vy > 22) unit.vy = 22;
    if (unit.vy < -28) unit.vy = -28;

    unit.wx += unit.vx * dt;
    unit.wz += unit.vz * dt;
    unit.y += unit.vy * dt;

    unit.pitch += unit.angVelX * dt;
    unit.yaw = wrapAngle(unit.yaw + unit.angVelY * dt);
    unit.roll += unit.angVelZ * dt;

    // Ground impact & bounce (exact rotated bounding-box lowest extent -> zero underground clipping!)
    const groundClearance = this.computeGroundClearance(unit.pitch, unit.yaw, unit.roll);
    if (unit.y <= groundY + groundClearance) {
      unit.y = groundY + groundClearance;
      if (unit.vy < -2.6) {
        // Hard crash impact bounce + structural damage
        unit.damage = Math.min(1, unit.damage + Math.min(0.55, Math.abs(unit.vy) * 0.065));
        unit.vy = -unit.vy * 0.26;
        unit.vx *= 0.62;
        unit.vz *= 0.62;
        unit.angVelX *= 0.55;
        unit.angVelY *= 0.55;
        unit.angVelZ *= 0.55;
      } else {
        unit.vy = 0;
        const gFriction = Math.exp(-dt * 3.8);
        unit.vx *= gFriction;
        unit.vz *= gFriction;
        unit.angVelX *= gFriction;
        unit.angVelY *= gFriction;
        unit.angVelZ *= gFriction;
      }

      // Settle into disabled wrecked state once storm wind subsides and velocity decays
      if (windSpeed < 22 && hSpd < 0.9 && Math.abs(unit.vy) < 0.3) {
        unit.state = 'wrecked';
        unit.vx = unit.vy = unit.vz = 0;
        unit.angVelX = unit.angVelY = unit.angVelZ = 0;
        unit.speed = 0;
        unit.damage = Math.max(0.75, unit.damage);
        // Settle roll/pitch realistically (either tipped on side or slumped upright) with exact ground contact
        const absRoll = Math.abs(wrapAngle(unit.roll));
        if (absRoll > 1.05) {
          unit.roll = (wrapAngle(unit.roll) >= 0 ? 1 : -1) * 1.48;
          unit.pitch = Math.max(-0.22, Math.min(0.22, wrapAngle(unit.pitch) * 0.35));
        } else {
          unit.roll = wrapAngle(unit.roll) * 0.45;
          unit.pitch = Math.max(-0.28, Math.min(0.28, wrapAngle(unit.pitch) * 0.5));
        }
        unit.y = groundY + this.computeGroundClearance(unit.pitch, unit.yaw, unit.roll);
      }
    }

    this.applyLiveryAndDamage(unit);
  }

  public update(
    dt: number,
    origin: { x: number; z: number },
    playerPos: THREE.Vector3,
    weather: Weather,
    sampleVortex: VortexSampler | null | undefined,
    trail: Trail | null | undefined,
    isClearOfStructures?: StructureClearanceFn,
  ): void {
    const playerWx = origin.x + playerPos.x;
    const playerWz = origin.z + playerPos.z;
    const clampedDt = dt > 0.05 ? 0.05 : dt < 0 ? 0 : dt;

    // Update shared emissive tractor headlights / cab worklights & tail lamps for dusk, storm darkness & night
    if (this.sharedLightsMat) {
      const darkBoost = weather.night * 2.1 + weather.env.dark.value * 0.85;
      this.sharedLightsMat.emissiveIntensity = 0.35 + darkBoost;
    }
    if (this.sharedBrakeMat) {
      this.sharedBrakeMat.emissiveIntensity = 0.45 + weather.night * 1.1 + weather.env.dark.value * 0.4;
    }

    let spawnedThisFrame = 0;
    let stampedAnyFurrow = false;
    this.activeColliders.length = 0;
    let colIdx = 0;

    for (let i = 0; i < MAX_TRACTORS; i++) {
      const unit = this.units[i]!;
      const dust = this.plowDustPoints[i]!;
      const smoke = this.smokePoints[i]!;
      dust.active = false;
      dust.speed = 0;
      smoke.active = false;

      // Enforce quality tier tractor budget
      if (i >= this.targetCount) {
        if (unit.active) this.deactivateUnit(unit);
        continue;
      }

      // Recycle distant working or wrecked tractors (> 360m from player)
      if (unit.active) {
        const dxP = unit.wx - playerWx;
        const dzP = unit.wz - playerWz;
        if (dxP * dxP + dzP * dzP > RECYCLE_DIST_SQ) {
          this.deactivateUnit(unit);
        }
      }

      // Spawn inactive slots (amortized max 1 spawn search per frame once warm, or 2 at startup)
      if (!unit.active) {
        if (spawnedThisFrame < 2) {
          if (this.trySpawnUnit(unit, playerWx, playerWz, isClearOfStructures, 5)) {
            spawnedThisFrame++;
          }
        }
        if (!unit.active) continue;
      }

      const sx = unit.wx - origin.x;
      const sz = unit.wz - origin.z;

      // Sample tornado vortex wind at tractor's scene coordinates
      let windSpeed = 0;
      let windX = 0;
      let windZ = 0;
      if (sampleVortex) {
        sampleVortex(sx, sz, this.tmpVortex);
        if (this.tmpVortex.active) {
          windSpeed = this.tmpVortex.windSpeed;
          windX = this.tmpVortex.windX;
          windZ = this.tmpVortex.windZ;
        }
      }

      if (clampedDt > 0) {
        unit.idlePhase += clampedDt;

        // Heavy tractor resists winds up to ~28 m/s (swaying/rocking), then gets caught & tumbled!
        if (unit.state !== 'tornado_caught' && windSpeed > WIND_RESIST_THRESHOLD) {
          unit.state = 'tornado_caught';
          unit.vx = Math.sin(unit.yaw) * unit.speed + windX * 0.18;
          unit.vz = Math.cos(unit.yaw) * unit.speed + windZ * 0.18;
          unit.vy = Math.max(0.8, (windSpeed - WIND_RESIST_THRESHOLD) * 0.16);
          unit.rockPitch = 0;
          unit.rockRoll = 0;
          unit.damage = Math.max(unit.damage, 0.18);
        }

        if (unit.state === 'tornado_caught') {
          this.updateTornadoCaught(unit, clampedDt, windX, windZ, windSpeed, this.tmpVortex, origin);
        } else if (unit.state === 'wrecked') {
          // Stay wrecked & emit hood smoke until > 360m recycle (can be re-lifted by another violent vortex!)
          unit.beaconFlickerPhase += clampedDt * 13.0;
        } else {
          // Normal autonomous agricultural state machine
          if (unit.state === 'plowing') {
            // Smooth acceleration to cruise speed
            unit.speed += (unit.cruiseSpeed - unit.speed) * Math.min(1, clampedDt * 2.2);
            // Smoothly lower plow into earth
            unit.plowAngle += (0 - unit.plowAngle) * Math.min(1, clampedDt * 3.0);

            const travelX = unit.dirX * unit.passDir;
            const travelZ = unit.dirZ * unit.passDir;
            const targetYaw = Math.atan2(travelX, travelZ);
            const yawErr = wrapAngle(targetYaw - unit.yaw);
            const steerTarget = Math.max(-0.35, Math.min(0.35, yawErr * 1.4));
            unit.steerAngle += (steerTarget - unit.steerAngle) * Math.min(1, clampedDt * 6.0);
            unit.yaw = wrapAngle(unit.yaw + yawErr * Math.min(1, clampedDt * 4.5));

            const step = unit.speed * clampedDt;
            unit.rowProgress += step;
            const along = unit.passDir === 1 ? unit.rowProgress : unit.rowLength - unit.rowProgress;
            const rowLat = unit.rowIndex * unit.rowSpacing;
            unit.wx = unit.plotX + unit.perpX * rowLat + unit.dirX * along;
            unit.wz = unit.plotZ + unit.perpZ * rowLat + unit.dirZ * along;

            // Periodic mid-pass working pause (farmer checking plow/hydraulics)
            unit.pauseCooldown -= clampedDt;
            if (unit.rowProgress >= unit.rowLength) {
              unit.rowProgress = unit.rowLength;
              const endRoll = hash(this.seed, this.spawnCounter + unit.rowIndex, unit.slot, 941);
              if (endRoll < 0.36) {
                unit.state = 'working_pause';
                unit.stateTimer = 2.5 + endRoll * 6.0; // 2.5..4.7s headland pause
                unit.pauseAfterRow = true;
              } else {
                this.beginHeadlandTurn(unit);
              }
            } else if (unit.pauseCooldown <= 0 && unit.rowProgress > 12 && unit.rowProgress < unit.rowLength - 14) {
              unit.state = 'working_pause';
              const pRand = hash(this.seed, Math.floor(unit.wx), Math.floor(unit.wz), 947);
              unit.stateTimer = 2.5 + pRand * 3.0; // 2.5..5.5s working pause
              unit.pauseCooldown = 22 + pRand * 22;
              unit.pauseAfterRow = false;
            }
          } else if (unit.state === 'working_pause') {
            unit.speed += (0 - unit.speed) * Math.min(1, clampedDt * 4.5);
            if (unit.speed < 0.04) unit.speed = 0;
            unit.steerAngle += (0 - unit.steerAngle) * Math.min(1, clampedDt * 4.0);
            unit.stateTimer -= clampedDt;
            if (unit.stateTimer <= 0) {
              if (unit.pauseAfterRow) {
                unit.pauseAfterRow = false;
                this.beginHeadlandTurn(unit);
              } else {
                unit.state = 'plowing';
              }
            }
          } else if (unit.state === 'headland_turn') {
            // Smoothly raise 4-furrow plow while turning, then smoothly lower right before row re-entry
            const targetPlow = unit.turnT > 0.88 ? 0.0 : 0.28;
            unit.plowAngle += (targetPlow - unit.plowAngle) * Math.min(1, clampedDt * 3.6);

            if (unit.turnLiftTimer > 0) {
              unit.turnLiftTimer -= clampedDt;
              unit.speed += (0.8 - unit.speed) * Math.min(1, clampedDt * 4.0);
            } else {
              // Modulate speed down gently near turn apex (t=0.5) like a heavy tractor pivoting with rear brake
              const apexFactor = 0.58 + 0.42 * Math.abs(2 * unit.turnT - 1);
              const turnSpeed = 2.85 * apexFactor;
              unit.speed += (turnSpeed - unit.speed) * Math.min(1, clampedDt * 3.5);

              const t = unit.turnT;
              const u = 1 - t;
              // Analytical first derivative of cubic Bezier B'(t)
              const d1x =
                3 * u * u * (unit.turnP1x - unit.turnP0x) +
                6 * u * t * (unit.turnP2x - unit.turnP1x) +
                3 * t * t * (unit.turnP3x - unit.turnP2x);
              const d1z =
                3 * u * u * (unit.turnP1z - unit.turnP0z) +
                6 * u * t * (unit.turnP2z - unit.turnP1z) +
                3 * t * t * (unit.turnP3z - unit.turnP2z);
              const d1Len = Math.max(2.0, Math.hypot(d1x, d1z));

              unit.turnT = Math.min(1, t + (unit.speed * clampedDt) / d1Len);
              const nt = unit.turnT;
              const nu = 1 - nt;
              const nu2 = nu * nu;
              const nt2 = nt * nt;

              // Exact cubic Bezier position B(nt)
              unit.wx =
                nu2 * nu * unit.turnP0x +
                3 * nu2 * nt * unit.turnP1x +
                3 * nu * nt2 * unit.turnP2x +
                nt2 * nt * unit.turnP3x;
              unit.wz =
                nu2 * nu * unit.turnP0z +
                3 * nu2 * nt * unit.turnP1z +
                3 * nu * nt2 * unit.turnP2z +
                nt2 * nt * unit.turnP3z;

              // Analytical first & second derivatives at nt for exact heading & Ackermann front-wheel steer!
              const dx =
                3 * nu2 * (unit.turnP1x - unit.turnP0x) +
                6 * nu * nt * (unit.turnP2x - unit.turnP1x) +
                3 * nt2 * (unit.turnP3x - unit.turnP2x);
              const dz =
                3 * nu2 * (unit.turnP1z - unit.turnP0z) +
                6 * nu * nt * (unit.turnP2z - unit.turnP1z) +
                3 * nt2 * (unit.turnP3z - unit.turnP2z);
              const ddx =
                6 * nu * (unit.turnP2x - 2 * unit.turnP1x + unit.turnP0x) +
                6 * nt * (unit.turnP3x - 2 * unit.turnP2x + unit.turnP1x);
              const ddz =
                6 * nu * (unit.turnP2z - 2 * unit.turnP1z + unit.turnP0z) +
                6 * nt * (unit.turnP3z - 2 * unit.turnP2z + unit.turnP1z);

              const spdSq = dx * dx + dz * dz;
              if (spdSq > 1e-4) {
                unit.yaw = Math.atan2(dx, dz);
                const signedCurvature = (dz * ddx - dx * ddz) / Math.pow(spdSq, 1.5);
                const ackermannSteer = Math.max(-0.52, Math.min(0.52, Math.atan(WHEELBASE * signedCurvature)));
                unit.steerAngle += (ackermannSteer - unit.steerAngle) * Math.min(1, clampedDt * 8.0);
              }

              if (unit.turnT >= 1) {
                unit.rowIndex = unit.nextRowIndex;
                unit.passDir = unit.nextPassDir;
                unit.rowProgress = 0;
                unit.lastStampWx = Number.NaN;
                unit.lastStampWz = Number.NaN;
                unit.state = 'plowing';
              }
            }
          }

          // Spin front & rear wheels at exact physical angular velocity (v / r)
          unit.frontSpin += (unit.speed / FRONT_WHEEL_RADIUS) * clampedDt;
          if (unit.frontSpin > 6283.185) unit.frontSpin -= 6283.185;
          unit.rearSpin += (unit.speed / REAR_WHEEL_RADIUS) * clampedDt;
          if (unit.rearSpin > 6283.185) unit.rearSpin -= 6283.185;

          // Spin amber roof beacon continuously while operating
          unit.beaconAngle += 9.5 * clampedDt;
          if (unit.beaconAngle > 6283.185) unit.beaconAngle -= 6283.185;

          // Align chassis smoothly to terrain slope
          this.alignTerrainOrientation(unit, clampedDt);

          // Subtle heavy-wind rocking when tornado inflow gusts approach (< 28 m/s)
          const rockAmt = windSpeed > 10 ? Math.min(1, (windSpeed - 10) / 18) : 0;
          const targetRockRoll = rockAmt * Math.sin(unit.idlePhase * 7.5 + i) * 0.065;
          const targetRockPitch = rockAmt * Math.cos(unit.idlePhase * 6.1 + i) * 0.035;
          unit.rockRoll += (targetRockRoll - unit.rockRoll) * Math.min(1, clampedDt * 6.0);
          unit.rockPitch += (targetRockPitch - unit.rockPitch) * Math.min(1, clampedDt * 6.0);

          // Stamp persistent 4-furrow plowed earth & emit soil-dust coordinates while actively plowing
          if (unit.state === 'plowing' && unit.plowAngle < 0.08 && unit.speed > 0.4) {
            const fwdX = Math.sin(unit.yaw);
            const fwdZ = Math.cos(unit.yaw);
            const plowWx = unit.wx - fwdX * PLOW_REAR_OFFSET;
            const plowWz = unit.wz - fwdZ * PLOW_REAR_OFFSET;

            dust.x = plowWx - origin.x;
            dust.y = unit.y + 0.34;
            dust.z = plowWz - origin.z;
            dust.active = true;
            dust.speed = unit.speed;

            if (trail) {
              const dSx = plowWx - unit.lastStampWx;
              const dSz = plowWz - unit.lastStampWz;
              if (Number.isNaN(dSx) || dSx * dSx + dSz * dSz >= 0.1225) {
                unit.lastStampWx = plowWx;
                unit.lastStampWz = plowWz;
                trail.stampFurrow(plowWx, plowWz, fwdX, fwdZ, 0.95);
                stampedAnyFurrow = true;
              }

              // Lazily backfill previously completed furrow rows once inside the player's 118m trail window
              // so approaching a working tractor reveals an authentically partially-plowed field!
              const dxP = unit.wx - playerWx;
              const dzP = unit.wz - playerWz;
              const distPSq = dxP * dxP + dzP * dzP;
              if (distPSq > 145 * 145 && unit.backfillRow > 0) {
                // Re-arm backfill if the toroidal trail window scrolled off and the player returns later
                unit.backfillRow = 0;
                unit.backfillProg = 0;
              } else if (distPSq < 118 * 118 && unit.backfillRow <= unit.rowIndex) {
                for (let step = 0; step < 5 && unit.backfillRow <= unit.rowIndex; step++) {
                  const maxProg =
                    unit.backfillRow < unit.rowIndex
                      ? unit.rowLength
                      : Math.max(0, unit.rowProgress - PLOW_REAR_OFFSET);
                  if (unit.backfillProg > maxProg) {
                    unit.backfillRow++;
                    unit.backfillProg = 0;
                    continue;
                  }
                  const bPassDir =
                    unit.backfillRow === unit.rowIndex ? unit.passDir : unit.backfillRow % 2 === 0 ? 1 : -1;
                  const bAlong = bPassDir === 1 ? unit.backfillProg : unit.rowLength - unit.backfillProg;
                  const bWx = unit.plotX + unit.perpX * (unit.backfillRow * unit.rowSpacing) + unit.dirX * bAlong;
                  const bWz = unit.plotZ + unit.perpZ * (unit.backfillRow * unit.rowSpacing) + unit.dirZ * bAlong;
                  trail.stampFurrow(bWx, bWz, unit.dirX * bPassDir, unit.dirZ * bPassDir, 0.95);
                  stampedAnyFurrow = true;
                  unit.backfillProg += 0.55;
                }
              }
            }
          }
        }
      }

      // Compute authoritative chassis orientation quaternion once for rig, smoke & rotated colliders
      const finalSx = unit.wx - origin.x;
      const finalSz = unit.wz - origin.z;
      this.tmpEuler.set(unit.pitch + unit.rockPitch, unit.yaw, unit.roll + unit.rockRoll, 'YXZ');
      this.tmpQuat.setFromEuler(this.tmpEuler);

      // Apply visual transforms & animations to the 3D rig
      const rig = unit.rig;
      if (rig) {
        rig.root.visible = true;
        rig.root.position.set(finalSx, unit.y, finalSz);
        rig.root.quaternion.copy(this.tmpQuat);

        // Subtle diesel engine idle/working chassis vibration
        const isRunning = unit.state !== 'wrecked' && unit.state !== 'tornado_caught';
        if (isRunning) {
          const vibAmp = unit.state === 'working_pause' ? 0.0045 : 0.003;
          rig.bodyGroup.position.y = Math.sin(unit.idlePhase * 28.0) * vibAmp;
          rig.bodyGroup.rotation.z = Math.sin(unit.idlePhase * 21.0) * 0.0022;
        } else {
          rig.bodyGroup.position.y = 0;
          rig.bodyGroup.rotation.z = 0;
        }

        // Animated front wheel steering + exact physical front & rear wheel spin
        rig.wheelFLSteer.rotation.y = unit.steerAngle;
        rig.wheelFRSteer.rotation.y = unit.steerAngle;
        rig.wheelFLSpin.rotation.x = unit.frontSpin;
        rig.wheelFRSpin.rotation.x = unit.frontSpin;
        rig.wheelRLSpin.rotation.x = unit.rearSpin;
        rig.wheelRRSpin.rotation.x = unit.rearSpin;

        // Animated rear 4-furrow plow hitch (+ bent/dangling twist when tornado-damaged)
        rig.plowPivot.rotation.x = unit.plowAngle + unit.bentPlowX;
        rig.plowPivot.rotation.z = unit.bentPlowZ;

        // Rotating amber cab roof warning beacon (stops/flickers when damaged or wrecked)
        rig.beaconReflector.rotation.y = unit.beaconAngle;
        if (unit.state === 'wrecked') {
          const flicker = unit.damage < 0.92 && Math.sin(unit.beaconFlickerPhase) > 0.82 ? 1.1 : 0.0;
          rig.beaconDomeMat.emissiveIntensity = flicker;
        } else if (unit.state === 'tornado_caught') {
          const flicker = Math.sin(unit.idlePhase * 27.0) > 0.2 ? 1.8 : 0.15;
          rig.beaconDomeMat.emissiveIntensity = flicker;
        } else {
          const strobe = 0.55 + 0.45 * Math.sin(unit.beaconAngle);
          const nightBoost = 1.0 + weather.night * 1.1 + weather.env.dark.value * 0.5;
          rig.beaconDomeMat.emissiveIntensity = (0.7 + strobe * 1.65) * nightBoost;
        }

        // Distance-gated shadow casting saves shadow-map draw calls for distant tractors
        const dxCam = finalSx - playerPos.x;
        const dzCam = finalSz - playerPos.z;
        const castNow = this.shadowsEnabled && dxCam * dxCam + dzCam * dzCam <= this.shadowDistanceSq;
        const sm = rig.shadowMeshes;
        if (sm.length > 0 && sm[0]!.castShadow !== castNow) {
          for (let m = 0; m < sm.length; m++) sm[m]!.castShadow = castNow;
        }
      }

      // Emit orientation-accurate engine hood smoke for wrecked or heavily damaged tractors
      if (unit.state === 'wrecked' || (unit.state === 'tornado_caught' && unit.damage > 0.45)) {
        this.tmpVec.set(0, 1.5, 1.4).applyQuaternion(this.tmpQuat);
        smoke.x = finalSx + this.tmpVec.x;
        smoke.y = unit.y + this.tmpVec.y;
        smoke.z = finalSz + this.tmpVec.z;
        smoke.active = true;
      }

      // Emit zero-alloc dynamic scene-space colliders (main chassis + rear 4-furrow plow, rotation-accurate!)
      const bodyCol = this.colliderPool[colIdx++]!;
      this.tmpVec.set(0, 1.55, 0.52).applyQuaternion(this.tmpQuat);
      bodyCol.x = finalSx + this.tmpVec.x;
      bodyCol.y = unit.y + this.tmpVec.y;
      bodyCol.z = finalSz + this.tmpVec.z;
      bodyCol.hx = 1.22;
      bodyCol.hy = 1.55;
      bodyCol.hz = 2.4;
      bodyCol.yaw = unit.yaw;
      this.activeColliders.push(bodyCol);

      const plowCol = this.colliderPool[colIdx++]!;
      this.tmpVec.set(0, 0.72 + unit.plowAngle * 0.85, -3.7).applyQuaternion(this.tmpQuat);
      plowCol.x = finalSx + this.tmpVec.x;
      plowCol.y = unit.y + this.tmpVec.y;
      plowCol.z = finalSz + this.tmpVec.z;
      plowCol.hx = 0.95;
      plowCol.hy = 0.62;
      plowCol.hz = 1.85;
      plowCol.yaw = unit.yaw;
      this.activeColliders.push(plowCol);
    }

    // Ensure freshly plowed furrows upload even when the player truck is stationary
    if (stampedAnyFurrow && trail) {
      trail.flush();
    }
  }

  public shift(dx: number, dz: number): void {
    for (let i = 0; i < MAX_TRACTORS; i++) {
      const unit = this.units[i]!;
      if (unit.rig) {
        unit.rig.root.position.x -= dx;
        unit.rig.root.position.z -= dz;
      }
      const dust = this.plowDustPoints[i]!;
      dust.x -= dx;
      dust.z -= dz;
      const smoke = this.smokePoints[i]!;
      smoke.x -= dx;
      smoke.z -= dz;
    }
    for (let i = 0; i < this.activeColliders.length; i++) {
      const c = this.activeColliders[i]!;
      c.x -= dx;
      c.z -= dz;
    }
  }

  public applyQuality(profile: QualityProfile): void {
    this.targetCount = targetCountForQuality(profile.level);
    this.shadowsEnabled = profile.shadowsEnabled;
    const sd = profile.shadowDistance + 12;
    this.shadowDistanceSq = sd * sd;

    for (let i = this.targetCount; i < MAX_TRACTORS; i++) {
      if (this.units[i]!.active) this.deactivateUnit(this.units[i]!);
    }
    for (let i = 0; i < MAX_TRACTORS; i++) {
      const rig = this.units[i]!.rig;
      if (!rig) continue;
      if (!this.shadowsEnabled) {
        for (let m = 0; m < rig.shadowMeshes.length; m++) {
          rig.shadowMeshes[m]!.castShadow = false;
        }
      }
    }
  }

  public getPlowDustPoints(): readonly PlowDustPoint[] {
    return this.plowDustPoints;
  }

  public getSmokePoints(): readonly TractorSmokePoint[] {
    return this.smokePoints;
  }

  public getColliders(): readonly TractorCollider[] {
    return this.activeColliders;
  }

  public dispose(): void {
    this.scene.remove(this.group);
    for (let i = 0; i < this.units.length; i++) {
      const rig = this.units[i]!.rig;
      if (!rig) continue;
      rig.bodyPaintMat.dispose();
      rig.beaconDomeMat.dispose();
    }
    for (const g of this.sharedDisposables.geometries) g.dispose();
    for (const m of this.sharedDisposables.materials) m.dispose();
  }
}
