import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { getPBRSet, loadGLTFModel, registerManagedTexture } from './AssetManager';
import type { QualityProfile } from './GraphicsQualityManager';
import {
  buildFarmsteadAssets,
  buildFenceAssets,
  buildHayBaleAssets,
  buildOakTreeAssets,
  buildOutpostAssets,
  type SolidColliderTemplate,
} from './ProceduralModels';
import type { Weather } from './WeatherSystem';
import type { WindSystem } from './WindSystem';
import { hash } from '../core/noise';
import type { createRoads } from '../roads/roads';
import type { SolidColliderSpec } from '../vehicle/physics';
import { fieldAt } from '../world/fields';

const CELL_SIZE = 128;

/**
 * Instanced, High-Detail & Tangible Rural Steppe Environment System:
 * Integrates ALL sculpted procedural models from prototypes/models/ plus Poly Haven CC0 glTF props,
 * and exports exact world-space Rapier3D SolidColliderSpecs for EVERY solid object in the world
 * (only wheat & sunflowers remain non-solid and trampled!):
 * - American Farmstead (MODELLO_FATTORIA.html): Red Gambrel Barn, Lean-To Shed, Galvanized Grain Silo,
 *   Cupola, Animated 18-Blade Lattice Windmill & Water Trough — compound tangible colliders!
 * - Sculpted Oak & Meadow Broadleaf Trees (MODELLO_QUERCIA.html): Fluted root-flare bark trunks,
 *   inner canopy volume & wind-swaying 3D lobed-oak leaf clusters — tangible trunk colliders!
 * - Sculpted Wooden Ranch Fences (MODELLO_STACCIONATA.html): 2.50m bays with pyramid post caps,
 *   drip grooves, 3 bowed rails & 3D carriage bolts — tangible per-bay cuboid colliders!
 * - Sculpted Round & Rectangular Hay Bales (MODELLO_BALLA_FIENO.html): Spiral caps, twine loops
 *   & protruding 3D straw tufts — tangible colliders!
 * - Utility poles with catenary power lines, highway warning signs, field boulders, CC0 barrels & crates — ALL tangible!
 */
export class EnvironmentProps {
  private readonly group = new THREE.Group();
  private readonly seed: number;
  private readonly roads: ReturnType<typeof createRoads>;
  private readonly wind: WindSystem;

  // Exposed world-space solid physics colliders consumed by Rapier3D physics.syncPropColliders()
  public readonly colliders: SolidColliderSpec[] = [];
  public collidersVersion = 0;

  // American Farmstead (MODELLO_FATTORIA.html)
  private readonly farmParts: THREE.InstancedMesh[] = [];
  private readonly farmPartShadowFlags: boolean[] = [];
  private readonly farmRotors: THREE.InstancedMesh;
  private readonly farmRotorOffset: THREE.Vector3;
  private readonly farmRotorYaw: number;
  private readonly farmColliderTemplates: SolidColliderTemplate[];

  // Rare Roadside Emporium & Wooden Water Tower (MODELLO_EMPORIO_E_TORRE_ACQUA.html)
  private readonly outpostParts: THREE.InstancedMesh[] = [];
  private readonly outpostPartShadowFlags: boolean[] = [];
  private readonly outpostColliderTemplates: SolidColliderTemplate[];

  // Sculpted Deciduous Trees (MODELLO_QUERCIA.html — Quercia + Meadow variants, NO core balls!)
  // Split into Near (inside shadow frustum, castShadow=true) and Far (outside shadow frustum, castShadow=false)
  private readonly oakWoodNear: THREE.InstancedMesh;
  private readonly oakWoodFar: THREE.InstancedMesh;
  private readonly oakFoliageNear: THREE.InstancedMesh;
  private readonly oakFoliageFar: THREE.InstancedMesh;
  private readonly oakTrunkR: number;
  private readonly meadowWoodNear: THREE.InstancedMesh;
  private readonly meadowWoodFar: THREE.InstancedMesh;
  private readonly meadowFoliageNear: THREE.InstancedMesh;
  private readonly meadowFoliageFar: THREE.InstancedMesh;
  private readonly meadowTrunkR: number;

  // Lombardy Poplar Trees (assets/models/nature/lombardy_poplar.glb — LOD bark + curved 4-tri/2-tri leaf cards + 60-tri shadow proxy!)
  private poplarBarkNear: THREE.InstancedMesh | null = null;
  private poplarBarkFar: THREE.InstancedMesh | null = null;
  private poplarLeafNear: THREE.InstancedMesh | null = null;
  private poplarLeafFar: THREE.InstancedMesh | null = null;
  private readonly poplarShadowProxy: THREE.InstancedMesh;
  // Rural Grain Elevator Landmark (assets/models/structures/grain_elevator.glb — material-batched with shadow-range split & close-detail LOD!)
  private readonly elevatorEntries: {
    nearMesh: THREE.InstancedMesh | null;
    farMesh: THREE.InstancedMesh;
    maxDist2: number;
  }[] = [];
  // Rural Roadside Gas Station Landmark (assets/models/structures/gas_station.glb — material-batched with shadow-range split & interior/detail LOD!)
  private readonly gasStationEntries: {
    nearMesh: THREE.InstancedMesh | null;
    farMesh: THREE.InstancedMesh;
    maxDist2: number;
  }[] = [];
  private readonly wrapFogMat: (m: THREE.MeshStandardMaterial) => THREE.MeshStandardMaterial;
  private readonly wrapWindMat: (m: THREE.MeshStandardMaterial) => THREE.MeshStandardMaterial;

  // Sculpted Ranch Fence Bays (MODELLO_STACCIONATA.html — 2.50m modular bays, shadow-range split)
  private readonly fenceSpan: number;
  private readonly fenceWoodNear: THREE.InstancedMesh;
  private readonly fenceWoodFar: THREE.InstancedMesh;
  private readonly fenceSteel: THREE.InstancedMesh;

  // Sculpted Round & Rectangular Hay Bales (MODELLO_BALLA_FIENO.html — shadow-range split + close micro-details)
  private readonly roundHayCoreNear: THREE.InstancedMesh;
  private readonly roundHayCoreFar: THREE.InstancedMesh;
  private readonly roundHayTwine: THREE.InstancedMesh;
  private readonly roundHayTufts: THREE.InstancedMesh;
  private readonly rectHayCoreNear: THREE.InstancedMesh;
  private readonly rectHayCoreFar: THREE.InstancedMesh;
  private readonly rectHayTwine: THREE.InstancedMesh;
  private readonly rectHayTufts: THREE.InstancedMesh;

  // Highway & Prairie Props + Poly Haven CC0 glTF Barrels & Crates
  private readonly polesNear: THREE.InstancedMesh;
  private readonly polesFar: THREE.InstancedMesh;
  private readonly boulders: THREE.InstancedMesh;
  private readonly diamondSignPosts: THREE.InstancedMesh;
  private readonly diamondSignFaces: THREE.InstancedMesh;
  private readonly diamondSignIdxAttr: THREE.InstancedBufferAttribute;
  private readonly rectSignPosts: THREE.InstancedMesh;
  private readonly rectSignFaces: THREE.InstancedMesh;
  private readonly rectSignIdxAttr: THREE.InstancedBufferAttribute;
  private barrelNear: THREE.InstancedMesh | null = null;
  private barrelFar: THREE.InstancedMesh | null = null;
  private crateNear: THREE.InstancedMesh | null = null;
  private crateFar: THREE.InstancedMesh | null = null;

  // Sagging catenary power lines
  private readonly powerLineGeo: THREE.BufferGeometry;
  private readonly powerLinePos: Float32Array;
  private readonly powerLines: THREE.LineSegments;

  // Cached world-space instance transforms for O(1)-amortized shadow-range & LOD partitioning
  private readonly rotorOrigins: { lx: number; ly: number; lz: number; cosY: number; sinY: number; scale: number; phase: number }[] = [];
  private readonly farmCenters: { wx: number; wz: number }[] = [];
  private readonly outpostCenters: { wx: number; wz: number }[] = [];
  private readonly oakTransforms: { wx: number; wy: number; wz: number; yaw: number; sx: number; sy: number; r: number; g: number; b: number }[] = [];
  private readonly meadowTransforms: { wx: number; wy: number; wz: number; yaw: number; sx: number; sy: number; r: number; g: number; b: number }[] = [];
  private readonly fenceTransforms: { wx: number; wy: number; wz: number; yaw: number }[] = [];
  private readonly roundHayTransforms: { wx: number; wy: number; wz: number; yaw: number; sc: number }[] = [];
  private readonly rectHayTransforms: { wx: number; wy: number; wz: number; yaw: number; sc: number }[] = [];
  private readonly poleTransforms: { wx: number; wy: number; wz: number; yaw: number }[] = [];
  private barrelTransforms: { wx: number; wy: number; wz: number; yaw: number; scale: number }[] = [];
  private crateTransforms: { wx: number; wy: number; wz: number; yaw: number; scale: number }[] = [];
  private poplarTransforms: { wx: number; wy: number; wz: number; yaw: number; sx: number; sy: number; sz: number; r: number; g: number; b: number }[] = [];
  private elevatorTransforms: { wx: number; wy: number; wz: number; yaw: number; scale: number }[] = [];
  private gasStationTransforms: { wx: number; wy: number; wz: number; yaw: number; scale: number }[] = [];
  private readonly footprints: { wx: number; wz: number; r: number }[] = [];
  private readonly structureCenters: { wx: number; wz: number }[] = [];
  private readonly buildingBounds: { wx: number; wz: number; cosY: number; sinY: number; hx: number; hz: number }[] = [];
  private readonly signInstances: {
    key: string;
    kind: 'diamond' | 'rect';
    idx: number;
    wx: number;
    wy: number;
    wz: number;
    faceYaw: number;
    knocked: boolean;
    settled: boolean;
    fallDirX: number;
    fallDirZ: number;
    pitch: number;
    pitchVel: number;
    restPitch: number;
    slideX: number;
    slideZ: number;
    slideVx: number;
    slideVz: number;
    saved: {
      fallDirX: number;
      fallDirZ: number;
      pitch: number;
      pitchVel: number;
      restPitch: number;
      slideX: number;
      slideZ: number;
      slideVx: number;
      slideVz: number;
      settled: boolean;
    } | null;
  }[] = [];
  private static readonly MAX_KNOCKED_SIGNS = 512;
  private readonly knockedSigns = new Map<
    string,
    {
      fallDirX: number;
      fallDirZ: number;
      pitch: number;
      pitchVel: number;
      restPitch: number;
      slideX: number;
      slideZ: number;
      slideVx: number;
      slideVz: number;
      settled: boolean;
    }
  >();
  private activeFallingSigns = 0;
  private signScanX = Infinity;
  private signScanZ = Infinity;
  private signSafeRadius = 0;
  private rotorsDirty = true;
  private readonly tmpSignQuat = new THREE.Quaternion();
  private readonly tmpFallQuat = new THREE.Quaternion();
  private readonly tmpYawQuat = new THREE.Quaternion();
  private readonly tmpAxis = new THREE.Vector3();
  private readonly tmpUpAxis = new THREE.Vector3(0, 1, 0);
  private readonly tmpPos3 = new THREE.Vector3();
  private readonly tmpScale1 = new THREE.Vector3(1, 1, 1);

  private lastCellX = Infinity;
  private lastCellZ = Infinity;
  private lastBucketX = Infinity;
  private lastBucketZ = Infinity;
  private lastPlayerX = 0;
  private lastPlayerZ = 0;
  private bucketsDirty = true;
  private builtOriginX = 0;
  private builtOriginZ = 0;
  private propRadius = 3;
  private propDensity = 0.85;
  private qualityLevel = 2;
  private shadowDistance = 72;
  private shadowsEnabled = true;
  private rotorAngle = 0;

  private readonly dummy = new THREE.Object3D();
  private readonly tmpMat4 = new THREE.Matrix4();
  private readonly tmpCol = new THREE.Color();
  private readonly tmpSample = { height: 0, asphalt: 40, dirt: 40 };
  private readonly tmpSample2 = { height: 0, asphalt: 40, dirt: 40 };
  private readonly tmpPose = { wx: 0, wz: 0, yaw: 0 };

  constructor(scene: THREE.Scene, seed: number, roads: ReturnType<typeof createRoads>, weather: Weather, wind: WindSystem) {
    this.seed = seed;
    this.roads = roads;
    this.wind = wind;
    scene.add(this.group);

    const woodPbr = getPBRSet('wood');
    const soilPbr = getPBRSet('soil');

    const wrapFog = (mat: THREE.MeshStandardMaterial) => {
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.fogColor = weather.env.fogColor;
        shader.uniforms.fogDensity = weather.env.fogDensity;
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
      // Share compiled WebGLPrograms across all wrapFog materials (Three.js already keys by material defines!)
      mat.customProgramCacheKey = () => 'steppa-prop-fog';
      return mat;
    };

    const wrapWindCanopy = (mat: THREE.MeshStandardMaterial) => {
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.windVec = wind.uniforms.windVec;
        shader.uniforms.windPhase = wind.uniforms.windPhase;
        shader.uniforms.vortex0 = wind.uniforms.vortex0;
        shader.uniforms.fogColor = weather.env.fogColor;
        shader.uniforms.fogDensity = weather.env.fogDensity;
        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            /* glsl */ `
            #include <common>
            uniform vec4 windVec, vortex0;
            uniform float windPhase;
            varying vec3 vPropWorld;
            `,
          )
          .replace(
            '#include <begin_vertex>',
            /* glsl */ `
            #include <begin_vertex>
            #ifdef USE_INSTANCING
              vec3 instBase = (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz;
            #else
              vec3 instBase = modelMatrix[3].xyz;
            #endif
            float hFlex = clamp((transformed.y - 2.1) / 8.5, 0.0, 1.0);
            float wLen = length(windVec.xy);
            vec2 wDir = wLen > 0.01 ? windVec.xy / wLen : vec2(1.0, 0.0);
            float sway = sin(windPhase * 1.45 + instBase.x * 0.11 + instBase.z * 0.09 + transformed.y * 0.55) * (0.12 + wLen * 0.022);
            transformed.xz += wDir * hFlex * (wLen * 0.032 + sway);
            if (vortex0.w > 1.0) {
              vec2 away = instBase.xz - vortex0.xy;
              float r = max(length(away), 1.0);
              float pull = clamp((vortex0.w / 60.0) * ((vortex0.z + 10.0) / max(r, vortex0.z + 10.0)), 0.0, 1.3);
              vec2 sw = normalize(vec2(away.y, -away.x) - away * 0.5);
              transformed.xz += sw * hFlex * pull * 2.2;
            }
            `,
          )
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
      // Share compiled WebGLPrograms across all wrapWindCanopy materials (Three.js already keys by material defines!)
      mat.customProgramCacheKey = () => 'steppa-oak-wind';
      return mat;
    };
    this.wrapFogMat = wrapFog;
    this.wrapWindMat = wrapWindCanopy;

    const makeInst = (
      geo: THREE.BufferGeometry,
      mat: THREE.Material | THREE.Material[],
      max: number,
      castShadow = true,
      receiveShadow = true,
    ) => {
      const m = new THREE.InstancedMesh(geo, mat, max);
      m.count = 0;
      m.visible = false;
      m.castShadow = castShadow;
      m.receiveShadow = receiveShadow;
      m.frustumCulled = false;
      this.group.add(m);
      return m;
    };

    // 1. Complete American Farmstead (MODELLO_FATTORIA.html)
    const farm = buildFarmsteadAssets(wrapFog);
    this.farmRotorOffset = farm.rotorOffset;
    this.farmRotorYaw = farm.rotorYaw;
    this.farmColliderTemplates = farm.colliders;
    for (const part of farm.parts) {
      this.farmParts.push(makeInst(part.geo, part.mat, 40, part.castShadow, true));
      this.farmPartShadowFlags.push(part.castShadow);
    }
    this.farmRotors = makeInst(farm.rotorGeo, farm.rotorMat, 40, true, true);
    this.farmRotors.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    // 1B. Roadside Steppe Emporium & Wooden Water Tower (MODELLO_EMPORIO_E_TORRE_ACQUA.html)
    const outpost = buildOutpostAssets(wrapFog);
    this.outpostColliderTemplates = outpost.colliders;
    for (const part of outpost.parts) {
      this.outpostParts.push(makeInst(part.geo, part.mat, 20, part.castShadow, true));
      this.outpostPartShadowFlags.push(part.castShadow);
    }

    // 2. Monumental Oak & Meadow Broadleaf Trees (MODELLO_QUERCIA.html — dense natural foliage, zero inner balls!)
    // Pre-allocate instanceColor at max capacity so VAO bindings never reallocate dynamically!
    const oakAssets = buildOakTreeAssets(wrapFog, wrapWindCanopy);
    this.oakTrunkR = oakAssets.quercia.trunkRadius;
    this.meadowTrunkR = oakAssets.meadow.trunkRadius;
    this.oakWoodNear = makeInst(oakAssets.quercia.woodGeo, oakAssets.barkMat, 72, true, true);
    this.oakWoodFar = makeInst(oakAssets.quercia.woodGeo, oakAssets.barkMat, 180, false, true);
    this.oakFoliageNear = makeInst(oakAssets.quercia.foliageGeo, oakAssets.foliageMat, 72, true, true);
    this.oakFoliageFar = makeInst(oakAssets.quercia.foliageGeo, oakAssets.foliageMat, 180, false, true);
    this.meadowWoodNear = makeInst(oakAssets.meadow.woodGeo, oakAssets.barkMat, 72, true, true);
    this.meadowWoodFar = makeInst(oakAssets.meadow.woodGeo, oakAssets.barkMat, 180, false, true);
    this.meadowFoliageNear = makeInst(oakAssets.meadow.foliageGeo, oakAssets.foliageMat, 72, true, true);
    this.meadowFoliageFar = makeInst(oakAssets.meadow.foliageGeo, oakAssets.foliageMat, 180, false, true);
    this.tmpCol.setRGB(1, 1, 1);
    this.oakFoliageNear.setColorAt(0, this.tmpCol);
    this.oakFoliageFar.setColorAt(0, this.tmpCol);
    this.meadowFoliageNear.setColorAt(0, this.tmpCol);
    this.meadowFoliageFar.setColorAt(0, this.tmpCol);

    // 2B. Ultra-lean 60-tri shadow-only proxy for Lombardy Poplars (replaces 9,302-tri high-poly bark shadow pass!)
    // Main pass clips immediately in vertex shader (0 pixels drawn); shadow pass uses Three.js default MeshDepthMaterial!
    const shadowOnlyMat = new THREE.ShaderMaterial({
      name: 'steppa-shadow-only',
      colorWrite: false,
      depthWrite: false,
      depthTest: false,
      vertexShader: 'void main() { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }',
      fragmentShader: 'void main() { discard; }',
    });
    this.poplarShadowProxy = makeInst(this.buildPoplarShadowProxyGeo(), shadowOnlyMat, 48, true, false);

    // 3. Sculpted Wooden Ranch Fences (MODELLO_STACCIONATA.html)
    const fenceAssets = buildFenceAssets(wrapFog);
    this.fenceSpan = fenceAssets.span;
    this.fenceWoodNear = makeInst(fenceAssets.woodGeo, fenceAssets.oakMat, 360, true, true);
    this.fenceWoodFar = makeInst(fenceAssets.woodGeo, fenceAssets.oakMat, 1400, false, true);
    this.fenceSteel = makeInst(fenceAssets.steelGeo, fenceAssets.steelMat, 320, false, true);

    // 4. Sculpted Round & Rectangular Hay Bales (MODELLO_BALLA_FIENO.html)
    const hayAssets = buildHayBaleAssets(wrapFog);
    this.roundHayCoreNear = makeInst(hayAssets.roundCoreGeo, hayAssets.roundCoreMats, 80, true, true);
    this.roundHayCoreFar = makeInst(hayAssets.roundCoreGeo, hayAssets.roundCoreMats, 220, false, true);
    this.roundHayTwine = makeInst(hayAssets.roundTwineGeo, hayAssets.twineMat, 80, false, true);
    this.roundHayTufts = makeInst(hayAssets.roundTuftGeo, hayAssets.tuftMat, 80, false, true);
    this.rectHayCoreNear = makeInst(hayAssets.rectCoreGeo, hayAssets.rectCoreMat, 80, true, true);
    this.rectHayCoreFar = makeInst(hayAssets.rectCoreGeo, hayAssets.rectCoreMat, 200, false, true);
    this.rectHayTwine = makeInst(hayAssets.rectTwineGeo, hayAssets.twineMat, 80, false, true);
    this.rectHayTufts = makeInst(hayAssets.rectTuftGeo, hayAssets.tuftMat, 80, false, true);

    // 5. Highway Utility Poles, Warning Signs & Prairie Boulders
    const poleWoodMat = wrapFog(
      new THREE.MeshStandardMaterial({
        name: 'poleWood',
        map: woodPbr.diff,
        normalMap: woodPbr.nor,
        roughnessMap: woodPbr.arm,
        aoMap: woodPbr.arm,
        roughness: 0.9,
        metalness: 0.02,
      }),
    );
    const rockMat = wrapFog(
      new THREE.MeshStandardMaterial({
        name: 'rock',
        color: 0x827d75,
        map: soilPbr.diff,
        normalMap: soilPbr.nor,
        roughnessMap: soilPbr.arm,
        roughness: 0.92,
        metalness: 0.04,
      }),
    );
    const signMetalMat = wrapFog(
      new THREE.MeshStandardMaterial({
        name: 'signGalvanizedMetal',
        color: 0x8e959c,
        roughness: 0.44,
        metalness: 0.78,
      }),
    );

    const makeAtlasSignMat = (tex: THREE.CanvasTexture, cols: number, rows: number, key: string) => {
      const mat = wrapFog(
        new THREE.MeshStandardMaterial({
          name: key,
          map: tex,
          roughness: 0.34,
          metalness: 0.12,
        }),
      );
      const prevCompile = mat.onBeforeCompile;
      mat.onBeforeCompile = (shader, renderer) => {
        prevCompile?.(shader, renderer);
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nattribute float aSignIdx;')
          .replace(
            '#include <uv_vertex>',
            `#include <uv_vertex>
            #ifdef USE_MAP
              float sCol = mod(aSignIdx, ${cols.toFixed(1)});
              float sRow = floor(aSignIdx / ${cols.toFixed(1)});
              vMapUv = vec2((vMapUv.x + sCol) / ${cols.toFixed(1)}, (vMapUv.y + (${(rows - 1).toFixed(1)} - sRow)) / ${rows.toFixed(1)});
            #endif`,
          );
      };
      mat.customProgramCacheKey = () => key;
      return mat;
    };

    const diamondAtlas = this.buildDiamondSignAtlas();
    const rectAtlas = this.buildRectSignAtlas();
    const diamondFaceMat = makeAtlasSignMat(diamondAtlas, 3, 2, 'steppa-sign-diamond-atlas');
    const rectFaceMat = makeAtlasSignMat(rectAtlas, 2, 2, 'steppa-sign-rect-atlas');

    // Small low boulders & thin 4cm sign posts skip shadow-map pass; utility poles split into Near (shadow) + Far
    const poleGeo = this.buildUtilityPoleGeo();
    this.polesNear = makeInst(poleGeo, poleWoodMat, 96, true, true);
    this.polesFar = makeInst(poleGeo, poleWoodMat, 320, false, true);
    this.boulders = makeInst(this.buildBoulderGeo(), rockMat, 340, false, true);

    const diamondBuilt = this.buildDiamondSignGeos();
    this.diamondSignIdxAttr = new THREE.InstancedBufferAttribute(new Float32Array(180), 1);
    diamondBuilt.faceGeo.setAttribute('aSignIdx', this.diamondSignIdxAttr);
    this.diamondSignPosts = makeInst(diamondBuilt.postGeo, signMetalMat, 180, false, true);
    this.diamondSignFaces = makeInst(diamondBuilt.faceGeo, diamondFaceMat, 180, false, true);

    const rectBuilt = this.buildRectSignGeos();
    this.rectSignIdxAttr = new THREE.InstancedBufferAttribute(new Float32Array(100), 1);
    rectBuilt.faceGeo.setAttribute('aSignIdx', this.rectSignIdxAttr);
    this.rectSignPosts = makeInst(rectBuilt.postGeo, signMetalMat, 100, false, true);
    this.rectSignFaces = makeInst(rectBuilt.faceGeo, rectFaceMat, 100, false, true);

    // Sagging catenary power lines (single draw call) with atmospheric fog & physical sub-pixel distance fade
    // (thin 2cm cables dissolve naturally into mist & distance instead of leaving floating black lines on the horizon!)
    const maxLineVerts = 320 * 2 * 10;
    this.powerLinePos = new Float32Array(maxLineVerts * 3);
    this.powerLineGeo = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(this.powerLinePos, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    this.powerLineGeo.setAttribute('position', posAttr);
    this.powerLineGeo.setDrawRange(0, 0);
    const powerLineMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        fogColor: weather.env.fogColor,
        fogDensity: weather.env.fogDensity,
        uColor: { value: new THREE.Color(0x1a1c1f) },
      },
      vertexShader: /* glsl */ `
        varying vec3 vWorldPos;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 fogColor, uColor;
        uniform float fogDensity;
        varying vec3 vWorldPos;
        void main() {
          float dist = length(cameraPosition - vWorldPos);
          // Sub-pixel distance attenuation: crisp near poles (0..75m), dissolves completely by 185m
          float distFade = 1.0 - smoothstep(68.0, 185.0, dist);
          if (distFade < 0.01) discard;
          float fAmt = 1.0 - exp(-pow(dist * fogDensity, 1.55));
          vec3 col = mix(uColor, fogColor, clamp(fAmt, 0.0, 1.0));
          float alpha = 0.78 * distFade * (1.0 - clamp(fAmt, 0.0, 1.0) * 0.88);
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });
    this.powerLines = new THREE.LineSegments(this.powerLineGeo, powerLineMat);
    this.powerLines.frustumCulled = false;
    this.group.add(this.powerLines);
  }

  private externalModelsStarted = false;

  /** Streams heavy external GLB/glTF props in the background AFTER startup so initial boot stays instant! */
  public startBackgroundModels(): void {
    if (this.externalModelsStarted) return;
    this.externalModelsStarted = true;
    void this.loadExternalCC0Props();
  }

  private async loadExternalCC0Props(): Promise<void> {
    const extractMerged = (gltfScene: THREE.Group, targetScale: number) => {
      const geos: THREE.BufferGeometry[] = [];
      let material: THREE.Material | null = null;
      gltfScene.updateMatrixWorld(true);
      gltfScene.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) {
          const m = o as THREE.Mesh;
          const g = m.geometry.clone();
          g.applyMatrix4(m.matrixWorld);
          if (targetScale !== 1) g.scale(targetScale, targetScale, targetScale);
          const keep = new Set(['position', 'normal', 'uv']);
          for (const k of Object.keys(g.attributes)) {
            if (!keep.has(k)) g.deleteAttribute(k);
          }
          const clean = g.index ? g.toNonIndexed() : g;
          if (clean !== g) g.dispose();
          if (!clean.getAttribute('normal')) clean.computeVertexNormals();
          if (!clean.getAttribute('uv')) {
            clean.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(clean.getAttribute('position').count * 2), 2));
          }
          geos.push(clean);
          if (!material) {
            const raw = Array.isArray(m.material) ? m.material[0]! : m.material;
            material = raw.clone();
            (material as THREE.MeshStandardMaterial).side = THREE.FrontSide;
          }
        }
      });
      if (!geos.length || !material) return null;
      const merged = mergeGeometries(geos, false);
      geos.forEach((g) => g.dispose());
      if (!merged) return null;
      return { geometry: merged, material };
    };

    const [barrelGltf, crateGltf, poplarGltf, elevatorGltf, gasStationGltf] = await Promise.all([
      loadGLTFModel(`${import.meta.env.BASE_URL}assets/models/props/barrel/barrel.gltf`),
      loadGLTFModel(`${import.meta.env.BASE_URL}assets/models/props/wooden_crate/wooden_crate.gltf`),
      loadGLTFModel(`${import.meta.env.BASE_URL}assets/models/nature/lombardy_poplar.glb`),
      loadGLTFModel(`${import.meta.env.BASE_URL}assets/models/structures/grain_elevator.glb`),
      loadGLTFModel(`${import.meta.env.BASE_URL}assets/models/structures/gas_station.glb`),
    ]);

    const regMatTex = (m: THREE.MeshStandardMaterial) => {
      if (m.map) registerManagedTexture(m.map, 'diff');
      if (m.emissiveMap && m.emissiveMap !== m.map) registerManagedTexture(m.emissiveMap, 'diff');
      if (m.normalMap) registerManagedTexture(m.normalMap, 'detail');
      if (m.roughnessMap) registerManagedTexture(m.roughnessMap, 'detail');
      if (m.metalnessMap && m.metalnessMap !== m.roughnessMap) registerManagedTexture(m.metalnessMap, 'detail');
      if (m.aoMap && m.aoMap !== m.roughnessMap) registerManagedTexture(m.aoMap, 'detail');
    };
    const makeExtInst = (
      geo: THREE.BufferGeometry,
      mat: THREE.Material,
      max: number,
      castShadow: boolean,
      receiveShadow = true,
    ) => {
      const im = new THREE.InstancedMesh(geo, mat, max);
      im.count = 0;
      im.visible = false;
      im.castShadow = castShadow;
      im.receiveShadow = receiveShadow;
      im.frustumCulled = false;
      this.group.add(im);
      return im;
    };

    if (barrelGltf) {
      const built = extractMerged(barrelGltf.scene, 1.15);
      if (built) {
        if ((built.material as THREE.MeshStandardMaterial).isMeshStandardMaterial) {
          const std = built.material as THREE.MeshStandardMaterial;
          regMatTex(std);
          this.wrapFogMat(std);
        }
        this.barrelNear = makeExtInst(built.geometry, built.material, 48, true, true);
        this.barrelFar = makeExtInst(built.geometry, built.material, 120, false, true);
        this.bucketsDirty = true;
      }
    }
    if (crateGltf) {
      const built = extractMerged(crateGltf.scene, 1.15);
      if (built) {
        if ((built.material as THREE.MeshStandardMaterial).isMeshStandardMaterial) {
          const std = built.material as THREE.MeshStandardMaterial;
          regMatTex(std);
          this.wrapFogMat(std);
        }
        this.crateNear = makeExtInst(built.geometry, built.material, 40, true, true);
        this.crateFar = makeExtInst(built.geometry, built.material, 100, false, true);
        this.bucketsDirty = true;
      }
    }
    if (poplarGltf) {
      const barkGeos: THREE.BufferGeometry[] = [];
      const leafGeos: THREE.BufferGeometry[] = [];
      let barkMat: THREE.MeshStandardMaterial | null = null;
      let leafMat: THREE.MeshStandardMaterial | null = null;
      // Preserve vertex 'color' (COLOR_0) since GLTFLoader enables vertexColors=true on both poplar materials!
      const keep = new Set(['position', 'normal', 'uv', 'color']);

      poplarGltf.scene.updateMatrixWorld(true);
      poplarGltf.scene.traverse((o) => {
        if (!(o as THREE.Mesh).isMesh) return;
        const m = o as THREE.Mesh;
        const raw = (Array.isArray(m.material) ? m.material[0]! : m.material) as THREE.MeshStandardMaterial;
        const isLeaves =
          raw.alphaTest > 0 ||
          raw.transparent ||
          /leaf|leaves|foliage|chioma|fogl/i.test(raw.name || m.name || '');

        const g = m.geometry.clone();
        g.applyMatrix4(m.matrixWorld);
        for (const k of Object.keys(g.attributes)) {
          if (!keep.has(k)) g.deleteAttribute(k);
        }
        const clean = g.index ? g.toNonIndexed() : g;
        if (clean !== g) g.dispose();
        if (!clean.getAttribute('normal')) clean.computeVertexNormals();
        if (!clean.getAttribute('uv')) {
          clean.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(clean.getAttribute('position').count * 2), 2));
        }

        if (isLeaves) {
          // Blend flat leaf-card normals softly outward from the columnar crown axis
          // for lush volumetric daylight shading & soft sky fill
          const posAttr = clean.getAttribute('position');
          const normAttr = clean.getAttribute('normal');
          if (posAttr && normAttr) {
            const vp = new THREE.Vector3();
            const vn = new THREE.Vector3();
            const vs = new THREE.Vector3();
            for (let vi = 0; vi < posAttr.count; vi++) {
              vp.fromBufferAttribute(posAttr, vi);
              vn.fromBufferAttribute(normAttr, vi);
              vs.set(vp.x, (vp.y - 7.2) * 0.28 + 0.55, vp.z);
              if (vs.lengthSq() < 1e-4) vs.set(0, 1, 0);
              vs.normalize().lerp(vn, 0.25).normalize();
              normAttr.setXYZ(vi, vs.x, vs.y, vs.z);
            }
            normAttr.needsUpdate = true;
          }
          leafGeos.push(clean);
          if (!leafMat) {
            leafMat = raw.clone();
            leafMat.alphaTest = Math.max(0.4, leafMat.alphaTest || 0.4);
            leafMat.transparent = false;
            leafMat.side = THREE.DoubleSide;
            // Clear glossy/metallic packed ARM map (which had low G roughness + high B metallic causing mirror-blue sky reflection)
            leafMat.roughnessMap = null;
            leafMat.metalnessMap = null;
            leafMat.normalMap = null;
            leafMat.roughness = 0.68;
            leafMat.metalness = 0.0;
            leafMat.envMapIntensity = 0.65;
            leafMat.color.setRGB(1.08, 1.12, 1.0);
            if (leafMat.map) leafMat.map.colorSpace = THREE.SRGBColorSpace;
            regMatTex(leafMat);
            this.wrapWindMat(leafMat);
          }
        } else {
          barkGeos.push(clean);
          if (!barkMat) {
            barkMat = raw.clone();
            barkMat.side = THREE.FrontSide;
            barkMat.roughnessMap = null;
            barkMat.metalnessMap = null;
            barkMat.roughness = 0.9;
            barkMat.metalness = 0.0;
            barkMat.envMapIntensity = 0.55;
            barkMat.color.setRGB(1.05, 1.04, 1.02);
            if (barkMat.normalScale) barkMat.normalScale.set(0.85, 0.85);
            if (barkMat.map) barkMat.map.colorSpace = THREE.SRGBColorSpace;
            regMatTex(barkMat);
            this.wrapFogMat(barkMat);
          }
        }
      });

      const normalizeColors = (geos: THREE.BufferGeometry[]) => {
        if (!geos.some((g) => !!g.getAttribute('color'))) return;
        for (let i = 0; i < geos.length; i++) {
          const g = geos[i]!;
          if (!g.getAttribute('color')) {
            const white = new Float32Array(g.getAttribute('position').count * 3);
            white.fill(1);
            g.setAttribute('color', new THREE.BufferAttribute(white, 3));
          }
        }
      };

      const MAX_POPLARS = 96;
      const MAX_POPLARS_NEAR = 48;
      if (barkGeos.length && barkMat) {
        normalizeColors(barkGeos);
        const mergedBark = mergeGeometries(barkGeos, false);
        barkGeos.forEach((g) => g.dispose());
        if (mergedBark) {
          // Near poplars use full GLB bark (castShadow=false — 60-tri poplarShadowProxy casts crisp columnar shadows!)
          // Far poplars (>115m) use a 24-tri tapered trunk matching GLB COLOR_0 (194x fewer bark tris!)
          this.poplarBarkNear = makeExtInst(mergedBark, barkMat, MAX_POPLARS_NEAR, false, true);
          this.poplarBarkFar = makeExtInst(this.buildPoplarFarBarkGeo(), barkMat, MAX_POPLARS, false, true);
        }
      }
      if (leafGeos.length && leafMat) {
        normalizeColors(leafGeos);
        const mergedLeaf = mergeGeometries(leafGeos, false);
        leafGeos.forEach((g) => g.dispose());
        if (mergedLeaf) {
          // Collapse each 12-tri 2x3 leaf card into a 4-tri curved cup (Near: 2,928 tris, 3x less)
          // and every-2nd 2-tri slightly expanded quad (Far: 732 tris, 12x less), preserving COLOR_0 & spherical normals!
          const nearLeafGeo = this.buildPoplarLeafLOD(mergedLeaf, 'near');
          const farLeafGeo = this.buildPoplarLeafLOD(mergedLeaf, 'far');
          if (nearLeafGeo !== mergedLeaf) mergedLeaf.dispose();
          this.poplarLeafNear = makeExtInst(nearLeafGeo, leafMat, MAX_POPLARS_NEAR, false, true);
          this.poplarLeafFar = makeExtInst(farLeafGeo, leafMat, MAX_POPLARS, false, true);
          this.tmpCol.setRGB(1, 1, 1);
          this.poplarLeafNear.setColorAt(0, this.tmpCol);
          this.poplarLeafFar.setColorAt(0, this.tmpCol);
        }
      }
      this.bucketsDirty = true;
    }

    // Downgrade MeshPhysicalMaterial -> lean MeshStandardMaterial so KHR_materials_transmission / clearcoat / volume
    // NEVER triggers Three.js double-scene renderTransmissionPass or extra physical shader programs!
    const toLeanStandardMat = (raw: THREE.Material, glassOpacityFloor: number): THREE.MeshStandardMaterial => {
      const src = raw as THREE.MeshStandardMaterial;
      const phys = raw as unknown as THREE.MeshPhysicalMaterial;
      const hadTrans = !!(phys.isMeshPhysicalMaterial && phys.transmission > 0);
      const std = phys.isMeshPhysicalMaterial
        ? new THREE.MeshStandardMaterial({
            name: src.name,
            color: src.color ? src.color.clone() : new THREE.Color(0xffffff),
            map: src.map ?? null,
            normalMap: src.normalMap ?? null,
            normalScale: src.normalScale ? src.normalScale.clone() : new THREE.Vector2(1, 1),
            roughnessMap: src.roughnessMap ?? null,
            metalnessMap: src.metalnessMap ?? null,
            aoMap: src.aoMap ?? null,
            aoMapIntensity: src.aoMapIntensity ?? 1,
            emissive: src.emissive ? src.emissive.clone() : new THREE.Color(0x000000),
            emissiveMap: src.emissiveMap ?? null,
            emissiveIntensity: src.emissiveIntensity ?? 1,
            roughness: src.roughness ?? 0.65,
            metalness: src.metalness ?? 0.0,
            transparent: hadTrans || src.transparent,
            opacity: hadTrans ? Math.max(glassOpacityFloor, src.opacity || glassOpacityFloor) : src.opacity,
            alphaTest: src.alphaTest ?? 0,
            depthWrite: hadTrans ? false : src.depthWrite,
            side: src.side,
            vertexColors: src.vertexColors,
          })
        : (raw.clone() as THREE.MeshStandardMaterial);
      if (std.isMeshStandardMaterial) {
        std.envMapIntensity = std.transparent ? 0.92 : 0.72;
        if (std.map) std.map.colorSpace = THREE.SRGBColorSpace;
        if (std.emissiveMap) std.emissiveMap.colorSpace = THREE.SRGBColorSpace;
        regMatTex(std);
        this.wrapFogMat(std);
      }
      return std;
    };

    if (elevatorGltf) {
      // Collapse 270 meshes by material -> material-batched InstancedMeshes with selective shadow casting & detail LOD!
      // Only the 5 large architectural bodies cast shadows (16k tris instead of 56k, ONLY when elevator is within shadow range!).
      const STRUCTURAL_SHADOW_MATS = new Set([
        'Elevator_Corrugated_Steel',
        'Hopper_Bin_Galvanized',
        'Elevator_Roof_Metal',
        'Poured_Concrete_Mat',
        'Vintage_Green_Timber',
      ]);
      const CLOSE_DETAIL_MATS = new Set(['Burlap_Grain_Sack', 'WorkLight_Bulb_Mat']);
      const MID_DETAIL_MATS = new Set([
        'Structural_Dark_Steel',
        'Weathered_Cream_Trim',
        'Safety_Yellow_Paint',
        'Weathered_Rusted_Iron',
      ]);

      const groups = new Map<THREE.Material, { name: string; mat: THREE.MeshStandardMaterial; geos: THREE.BufferGeometry[] }>();
      const keep = new Set(['position', 'normal', 'uv']);

      elevatorGltf.scene.updateMatrixWorld(true);
      elevatorGltf.scene.traverse((o) => {
        if (!(o as THREE.Mesh).isMesh) return;
        const m = o as THREE.Mesh;
        const raw = Array.isArray(m.material) ? m.material[0]! : m.material;
        const g = m.geometry.clone();
        g.applyMatrix4(m.matrixWorld);
        for (const k of Object.keys(g.attributes)) {
          if (!keep.has(k)) g.deleteAttribute(k);
        }
        const clean = g.index ? g.toNonIndexed() : g;
        if (clean !== g) g.dispose();
        if (!clean.getAttribute('normal')) clean.computeVertexNormals();
        if (!clean.getAttribute('uv')) {
          clean.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(clean.getAttribute('position').count * 2), 2));
        }
        if (!clean.getAttribute('uv')) {
          clean.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(clean.getAttribute('position').count * 2), 2));
        }

        let entry = groups.get(raw);
        if (!entry) {
          const cloned = toLeanStandardMat(raw, 0.62);
          entry = { name: raw.name || '', mat: cloned, geos: [] };
          groups.set(raw, entry);
        }
        entry.geos.push(clean);
      });

      const MAX_ELEVATORS = 12;
      for (const { name, mat, geos } of groups.values()) {
        if (!geos.length) continue;
        const merged = mergeGeometries(geos, false);
        geos.forEach((g) => g.dispose());
        if (!merged) continue;
        const isShadowStruct = !mat.transparent && STRUCTURAL_SHADOW_MATS.has(name);
        const nearMesh = isShadowStruct ? makeExtInst(merged, mat, 6, true, true) : null;
        const farMesh = makeExtInst(merged, mat, MAX_ELEVATORS, false, true);
        const maxDist2 = CLOSE_DETAIL_MATS.has(name)
          ? 145 * 145
          : MID_DETAIL_MATS.has(name)
          ? 240 * 240
          : Infinity;
        this.elevatorEntries.push({ nearMesh, farMesh, maxDist2 });
      }
      this.bucketsDirty = true;
    }

    if (gasStationGltf) {
      // Collapse 222 meshes by (material, tier) -> lean material-batched InstancedMeshes:
      // - Embedded KHR_lights_punctual (4 PointLights) are ignored (scene is never attached; only meshes are extracted!)
      // - Downgrade MeshPhysicalMaterial (transmission/clearcoat/volume) -> lean MeshStandardMaterial (zero renderTransmissionPass!)
      // - Merge all 5 untextured unnamed interior shelf-item materials (27,440 tris) into 1 vertex-colored batch (-4 draw calls!)
      // - Selective castShadow ONLY on primary exterior structural materials (building walls, roof, canopy fascia, columns, totem)
      // - Distance-cull Minimarket/Service Bay interiors at 78m (~38k tris & 10 draw calls saved from 78m..130m!) and exterior trim at 135m
      const STRUCTURAL_SHADOW_MATS = new Set([
        'Station_Stucco_Wall',
        'Station_Brick_Wainscot',
        'Flat_Roof_Membrane',
        'Vintage_Station_Green',
        'Station_Cream_Trim',
      ]);
      const INTERIOR_ONLY_MATS = new Set([
        'Warm_Oak_Counter',
        'Interior_Plaster_Wall',
        'Minimarket_Checker_Tile',
        'Garage_OilStained_Concrete',
      ]);
      const CLOSE_EXTERIOR_MATS = new Set([
        'Hydraulic_Lift_Blue',
        'Fuel_Hose_Rubber',
        'Brushed_Chrome_Steel',
        'Fuel_Pump_Display_Mat',
        'Safety_Yellow_Steel',
      ]);
      const MID_DETAIL_MATS = new Set([
        'Dark_Structural_Steel',
        'Storefront_Clear_Glass',
      ]);

      const isInsideInterior = (obj: THREE.Object3D): boolean => {
        let p: THREE.Object3D | null = obj.parent;
        while (p) {
          if (p.name === 'Minimarket_Interior' || p.name === 'Service_Bay_Interior') return true;
          p = p.parent;
        }
        return false;
      };

      const clonedMats = new Map<THREE.Material, THREE.MeshStandardMaterial>();
      let mergedShelfMat: THREE.MeshStandardMaterial | null = null;
      const groups = new Map<
        string,
        { name: string; tier: 'interior' | 'close' | 'mid' | 'far'; mat: THREE.MeshStandardMaterial; geos: THREE.BufferGeometry[]; hasColor: boolean }
      >();
      let nextRawMatId = 0;
      const rawMatIds = new Map<THREE.Material, number>();
      const keep = new Set(['position', 'normal', 'uv', 'color']);

      gasStationGltf.scene.updateMatrixWorld(true);
      gasStationGltf.scene.traverse((o) => {
        if (!(o as THREE.Mesh).isMesh) return;
        const m = o as THREE.Mesh;
        const raw = Array.isArray(m.material) ? m.material[0]! : m.material;
        const g = m.geometry.clone();
        g.applyMatrix4(m.matrixWorld);
        for (const k of Object.keys(g.attributes)) {
          if (!keep.has(k)) g.deleteAttribute(k);
        }
        const clean = g.index ? g.toNonIndexed() : g;
        if (clean !== g) g.dispose();
        if (!clean.getAttribute('normal')) clean.computeVertexNormals();
        if (!clean.getAttribute('uv')) {
          clean.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(clean.getAttribute('position').count * 2), 2));
        }
        if (!clean.getAttribute('uv')) {
          clean.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(clean.getAttribute('position').count * 2), 2));
        }

        const rawStd = raw as THREE.MeshStandardMaterial;
        const matName = raw.name || '';
        const isUnnamedSolid =
          matName === '' &&
          !rawStd.map &&
          !rawStd.normalMap &&
          !rawStd.roughnessMap &&
          !rawStd.emissiveMap &&
          !rawStd.transparent;

        if (isUnnamedSolid) {
          // Bake flat baseColorFactor into vertex colors so all 5 minimarket shelf-item materials share 1 draw call
          const cnt = clean.getAttribute('position').count;
          const vCol = new Float32Array(cnt * 3);
          const cr = rawStd.color ? rawStd.color.r : 1;
          const cg = rawStd.color ? rawStd.color.g : 1;
          const cb = rawStd.color ? rawStd.color.b : 1;
          for (let vi = 0; vi < cnt; vi++) {
            vCol[vi * 3] = cr;
            vCol[vi * 3 + 1] = cg;
            vCol[vi * 3 + 2] = cb;
          }
          clean.setAttribute('color', new THREE.BufferAttribute(vCol, 3));
          if (!mergedShelfMat) {
            mergedShelfMat = this.wrapFogMat(
              new THREE.MeshStandardMaterial({
                name: 'GasStation_ShelfItems_Batched',
                color: 0xffffff,
                roughness: rawStd.roughness ?? 0.25,
                metalness: rawStd.metalness ?? 0.1,
                vertexColors: true,
                envMapIntensity: 0.72,
              }),
            );
          }
          let entry = groups.get('shelf_batched');
          if (!entry) {
            entry = { name: 'GasStation_ShelfItems_Batched', tier: 'interior', mat: mergedShelfMat, geos: [], hasColor: true };
            groups.set('shelf_batched', entry);
          }
          entry.geos.push(clean);
          return;
        }

        let cloned = clonedMats.get(raw);
        if (!cloned) {
          cloned = toLeanStandardMat(raw, 0.42);
          clonedMats.set(raw, cloned);
        }

        let matId = rawMatIds.get(raw);
        if (matId === undefined) {
          matId = nextRawMatId++;
          rawMatIds.set(raw, matId);
        }
        const tier: 'interior' | 'close' | 'mid' | 'far' =
          isInsideInterior(m) || INTERIOR_ONLY_MATS.has(matName)
            ? 'interior'
            : CLOSE_EXTERIOR_MATS.has(matName)
            ? 'close'
            : MID_DETAIL_MATS.has(matName)
            ? 'mid'
            : 'far';
        const key = `${matId}_${tier}`;

        let entry = groups.get(key);
        if (!entry) {
          entry = { name: matName, tier, mat: cloned, geos: [], hasColor: false };
          groups.set(key, entry);
        }
        if (clean.getAttribute('color')) entry.hasColor = true;
        entry.geos.push(clean);
      });

      const MAX_GAS_STATIONS = 8;
      for (const { name, tier, mat, geos, hasColor } of groups.values()) {
        if (!geos.length) continue;
        // Preserve COLOR_0 safely when present on any mesh in the batch
        if (hasColor) {
          for (let i = 0; i < geos.length; i++) {
            const g = geos[i]!;
            if (!g.getAttribute('color')) {
              const cnt = g.getAttribute('position').count;
              const white = new Float32Array(cnt * 3);
              white.fill(1);
              g.setAttribute('color', new THREE.BufferAttribute(white, 3));
            }
          }
        }
        const merged = mergeGeometries(geos, false);
        geos.forEach((g) => g.dispose());
        if (!merged) continue;
        const isShadowStruct = tier === 'far' && !mat.transparent && STRUCTURAL_SHADOW_MATS.has(name);
        const nearMesh = isShadowStruct ? makeExtInst(merged, mat, 4, true, true) : null;
        const farMesh = makeExtInst(merged, mat, MAX_GAS_STATIONS, false, true);
        const maxDist2 =
          tier === 'interior'
            ? 78 * 78
            : tier === 'close'
            ? 135 * 135
            : tier === 'mid'
            ? 245 * 245
            : Infinity;
        this.gasStationEntries.push({ nearMesh, farMesh, maxDist2 });
      }
      this.bucketsDirty = true;
    }

    if (this.lastCellX !== Infinity) {
      this.refreshDistanceBuckets(this.lastPlayerX, this.lastPlayerZ);
    }
  }

  /** Slender 60-tri trunk + inner columnar crown proxy for Lombardy Poplar shadow pass (0 main-pass pixels!). */
  private buildPoplarShadowProxyGeo(): THREE.BufferGeometry {
    const pts = [
      new THREE.Vector2(0.46, -0.15),
      new THREE.Vector2(0.30, 2.2),
      new THREE.Vector2(0.76, 4.2),
      new THREE.Vector2(0.90, 7.6),
      new THREE.Vector2(0.60, 10.8),
      new THREE.Vector2(0.14, 13.0),
      new THREE.Vector2(0.0, 13.3),
    ];
    const g = new THREE.LatheGeometry(pts, 6);
    const ni = g.toNonIndexed();
    g.dispose();
    ni.computeVertexNormals();
    return ni;
  }

  /** Ultra-lean 24-tri tapered trunk for distant (>115m) Lombardy Poplars, matching GLB bark COLOR_0 calibration. */
  private buildPoplarFarBarkGeo(): THREE.BufferGeometry {
    const g = new THREE.CylinderGeometry(0.10, 0.46, 11.4, 6, 2, true);
    g.translate(0, 5.6, 0);
    const ni = g.toNonIndexed();
    g.dispose();
    const count = ni.getAttribute('position').count;
    const cols = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      cols[i * 3] = 0.42;
      cols[i * 3 + 1] = 0.41;
      cols[i * 3 + 2] = 0.38;
    }
    ni.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    return ni;
  }

  /**
   * Decimates Lombardy Poplar 2x3 leaf cards (36 verts / 12 tris per card) into:
   * - 'near': 4-tri curved cup per card (2,928 tris total, 3x fewer tris, preserves full 3D bow, spherical normals & COLOR_0!)
   * - 'far': every 2nd card as a 2-tri quad expanded 1.16x around centroid (732 tris total, 12x fewer tris!)
   */
  private buildPoplarLeafLOD(src: THREE.BufferGeometry, mode: 'near' | 'far'): THREE.BufferGeometry {
    const pos = src.getAttribute('position');
    const norm = src.getAttribute('normal');
    const uv = src.getAttribute('uv');
    const col = src.getAttribute('color');
    const cards = Math.floor(pos.count / 36);
    if (
      cards <= 0 ||
      pos.count !== cards * 36 ||
      !norm ||
      !uv ||
      uv.getX(0) > 0.05 || uv.getY(0) > 0.05 ||
      uv.getX(8) < 0.95 || uv.getY(8) > 0.05 ||
      uv.getX(25) > 0.05 || uv.getY(25) < 0.95 ||
      uv.getX(34) < 0.95 || uv.getY(34) < 0.95
    ) {
      return src;
    }

    const step = mode === 'near' ? 1 : 2;
    const outCards = Math.ceil(cards / step);
    const vertsPerCard = mode === 'near' ? 12 : 6;
    const totalVerts = outCards * vertsPerCard;

    const outPos = new Float32Array(totalVerts * 3);
    const outNorm = new Float32Array(totalVerts * 3);
    const outUv = new Float32Array(totalVerts * 2);
    const outCol = col ? new Float32Array(totalVerts * 3) : null;

    let w = 0;
    const writeIdx = (srcIdx: number, px: number, py: number, pz: number) => {
      outPos[w * 3] = px;
      outPos[w * 3 + 1] = py;
      outPos[w * 3 + 2] = pz;
      outNorm[w * 3] = norm.getX(srcIdx);
      outNorm[w * 3 + 1] = norm.getY(srcIdx);
      outNorm[w * 3 + 2] = norm.getZ(srcIdx);
      outUv[w * 2] = uv.getX(srcIdx);
      outUv[w * 2 + 1] = uv.getY(srcIdx);
      if (outCol && col) {
        outCol[w * 3] = col.getX(srcIdx);
        outCol[w * 3 + 1] = col.getY(srcIdx);
        outCol[w * 3 + 2] = col.getZ(srcIdx);
      }
      w++;
    };
    const writeMid = (
      px: number, py: number, pz: number,
      nx: number, ny: number, nz: number,
      cr: number, cg: number, cb: number,
    ) => {
      outPos[w * 3] = px;
      outPos[w * 3 + 1] = py;
      outPos[w * 3 + 2] = pz;
      outNorm[w * 3] = nx;
      outNorm[w * 3 + 1] = ny;
      outNorm[w * 3 + 2] = nz;
      outUv[w * 2] = 0.5;
      outUv[w * 2 + 1] = 0.5;
      if (outCol) {
        outCol[w * 3] = cr;
        outCol[w * 3 + 1] = cg;
        outCol[w * 3 + 2] = cb;
      }
      w++;
    };

    for (let c = 0; c < cards; c += step) {
      const b = c * 36;
      const i00 = b + 0;
      const i10 = b + 8;
      const i01 = b + 25;
      const i11 = b + 34;

      const x00 = pos.getX(i00), y00 = pos.getY(i00), z00 = pos.getZ(i00);
      const x10 = pos.getX(i10), y10 = pos.getY(i10), z10 = pos.getZ(i10);
      const x01 = pos.getX(i01), y01 = pos.getY(i01), z01 = pos.getZ(i01);
      const x11 = pos.getX(i11), y11 = pos.getY(i11), z11 = pos.getZ(i11);

      if (mode === 'near') {
        const iML = b + 4;
        const iMH = b + 16;
        const mx = (pos.getX(iML) + pos.getX(iMH)) * 0.5;
        const my = (pos.getY(iML) + pos.getY(iMH)) * 0.5;
        const mz = (pos.getZ(iML) + pos.getZ(iMH)) * 0.5;
        let nx = norm.getX(iML) + norm.getX(iMH);
        let ny = norm.getY(iML) + norm.getY(iMH);
        let nz = norm.getZ(iML) + norm.getZ(iMH);
        const nl = Math.hypot(nx, ny, nz);
        if (nl > 1e-5) { nx /= nl; ny /= nl; nz /= nl; } else { nx = 0; ny = 1; nz = 0; }
        const cr = col ? (col.getX(iML) + col.getX(iMH)) * 0.5 : 1;
        const cg = col ? (col.getY(iML) + col.getY(iMH)) * 0.5 : 1;
        const cb = col ? (col.getZ(iML) + col.getZ(iMH)) * 0.5 : 1;

        // 4 curved triangles matching exact original (+V x +U) winding
        writeIdx(i00, x00, y00, z00); writeMid(mx, my, mz, nx, ny, nz, cr, cg, cb); writeIdx(i10, x10, y10, z10);
        writeIdx(i10, x10, y10, z10); writeMid(mx, my, mz, nx, ny, nz, cr, cg, cb); writeIdx(i11, x11, y11, z11);
        writeIdx(i11, x11, y11, z11); writeMid(mx, my, mz, nx, ny, nz, cr, cg, cb); writeIdx(i01, x01, y01, z01);
        writeIdx(i01, x01, y01, z01); writeMid(mx, my, mz, nx, ny, nz, cr, cg, cb); writeIdx(i00, x00, y00, z00);
      } else {
        // Expand remaining cards 1.16x around centroid so far poplar crowns stay 100% lush & columnar
        const cx = (x00 + x10 + x01 + x11) * 0.25;
        const cy = (y00 + y10 + y01 + y11) * 0.25;
        const cz = (z00 + z10 + z01 + z11) * 0.25;
        const ex = 1.16;
        const ax00 = cx + (x00 - cx) * ex, ay00 = cy + (y00 - cy) * ex, az00 = cz + (z00 - cz) * ex;
        const ax10 = cx + (x10 - cx) * ex, ay10 = cy + (y10 - cy) * ex, az10 = cz + (z10 - cz) * ex;
        const ax01 = cx + (x01 - cx) * ex, ay01 = cy + (y01 - cy) * ex, az01 = cz + (z01 - cz) * ex;
        const ax11 = cx + (x11 - cx) * ex, ay11 = cy + (y11 - cy) * ex, az11 = cz + (z11 - cz) * ex;

        writeIdx(i00, ax00, ay00, az00); writeIdx(i01, ax01, ay01, az01); writeIdx(i10, ax10, ay10, az10);
        writeIdx(i01, ax01, ay01, az01); writeIdx(i11, ax11, ay11, az11); writeIdx(i10, ax10, ay10, az10);
      }
    }

    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.BufferAttribute(outPos, 3));
    out.setAttribute('normal', new THREE.BufferAttribute(outNorm, 3));
    out.setAttribute('uv', new THREE.BufferAttribute(outUv, 2));
    if (outCol) out.setAttribute('color', new THREE.BufferAttribute(outCol, 3));
    return out;
  }

  /** Fast Y-rotation + scale matrix composer into tmpMat4 (skips Euler->Quaternion->TRS overhead in rebuild!). */
  private setYMatrix(x: number, y: number, z: number, yaw: number, sx = 1, sy = sx, sz = sx): THREE.Matrix4 {
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const e = this.tmpMat4.elements;
    e[0] = c * sx; e[1] = 0;  e[2] = -s * sx; e[3] = 0;
    e[4] = 0;      e[5] = sy; e[6] = 0;       e[7] = 0;
    e[8] = s * sz; e[9] = 0;  e[10] = c * sz; e[11] = 0;
    e[12] = x;     e[13] = y; e[14] = z;      e[15] = 1;
    return this.tmpMat4;
  }

  /**
   * Partitions cached prop transforms into Near (shadow-casting / high-LOD) vs Far (non-shadow / low-LOD)
   * buckets around the truck position. Runs only on cell rebuild, quality change, or >=14m truck movement (~2 Hz while driving, 0 Hz parked!).
   */
  private refreshDistanceBuckets(worldX: number, worldZ: number): void {
    this.lastBucketX = worldX;
    this.lastBucketZ = worldZ;
    this.bucketsDirty = false;

    const ox = this.builtOriginX;
    const oz = this.builtOriginZ;
    const showMicro = this.qualityLevel >= 1;
    const shOn = this.shadowsEnabled;
    const leafShadows = shOn && this.qualityLevel >= 1;

    // Tight, frustration-free shadow-range buckets:
    // - Tall trees & poles: +22m margin covers 14m bucket hysteresis + 8m low-sun shadow reach (~23% fewer shadow instances vs +34m!)
    // - Low props (1.36m fences, 0.5-1.5m hay bales): +16m margin (~35-40% fewer fence/bale shadow instances!)
    // - Small high-poly CC0 props (2.7k-tri barrels, 6.6k-tri crates): capped shadow radius + 155m visual cull!
    const shadowR = Math.min(84, this.shadowDistance) + 22;
    const shadowR2 = shOn ? shadowR * shadowR : -1;
    const lowPropShadowR = Math.min(72, this.shadowDistance) + 16;
    const lowPropShadowR2 = shOn ? lowPropShadowR * lowPropShadowR : -1;
    const smallPropShadowR = Math.min(54, this.shadowDistance) + 12;
    const smallPropShadowR2 = shOn ? smallPropShadowR * smallPropShadowR : -1;
    const structShadowR = shadowR + 20;
    const structShadowR2 = shOn ? structShadowR * structShadowR : -1;
    const poplarBarkNearR2 = 115 * 115;
    const poplarLeafNearR2 = 145 * 145;
    const fenceBoltR2 = 78 * 78;
    const hayTwineR2 = 82 * 82;
    const hayTuftR2 = 72 * 72;
    const smallPropMaxR2 = 155 * 155;

    const commit = (m: THREE.InstancedMesh, count: number, allowVisible = true) => {
      m.count = count;
      m.visible = allowVisible && count > 0;
      if (count > 0) {
        m.instanceMatrix.needsUpdate = true;
        if (m.instanceColor) m.instanceColor.needsUpdate = true;
      }
    };

    // 1. Dynamic shadow toggle on Farmsteads & Outposts (0 shadow draw calls when none are within shadow frustum!)
    let hasNearFarm = false;
    for (let i = 0; i < this.farmCenters.length; i++) {
      const f = this.farmCenters[i]!;
      const dx = f.wx - worldX, dz = f.wz - worldZ;
      if (dx * dx + dz * dz <= structShadowR2) { hasNearFarm = true; break; }
    }
    for (let p = 0; p < this.farmParts.length; p++) {
      this.farmParts[p]!.castShadow = shOn && hasNearFarm && this.farmPartShadowFlags[p]!;
    }
    this.farmRotors.castShadow = shOn && hasNearFarm;

    let hasNearOutpost = false;
    for (let i = 0; i < this.outpostCenters.length; i++) {
      const o = this.outpostCenters[i]!;
      const dx = o.wx - worldX, dz = o.wz - worldZ;
      if (dx * dx + dz * dz <= structShadowR2) { hasNearOutpost = true; break; }
    }
    for (let p = 0; p < this.outpostParts.length; p++) {
      this.outpostParts[p]!.castShadow = shOn && hasNearOutpost && this.outpostPartShadowFlags[p]!;
    }

    // 2. Sculpted Oaks (Near = crisp dappled shadows, Far = zero shadow-pass cost!)
    this.oakWoodNear.castShadow = shOn;
    this.oakFoliageNear.castShadow = leafShadows;
    let nOakNear = 0, nOakFar = 0;
    const maxOakNear = this.oakWoodNear.instanceMatrix.count;
    const maxOakFar = this.oakWoodFar.instanceMatrix.count;
    for (let i = 0; i < this.oakTransforms.length; i++) {
      const t = this.oakTransforms[i]!;
      const dx = t.wx - worldX, dz = t.wz - worldZ;
      const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw, t.sx, t.sy, t.sx);
      this.tmpCol.setRGB(t.r, t.g, t.b);
      if (dx * dx + dz * dz <= shadowR2 && nOakNear < maxOakNear) {
        this.oakWoodNear.setMatrixAt(nOakNear, m);
        this.oakFoliageNear.setMatrixAt(nOakNear, m);
        this.oakFoliageNear.setColorAt(nOakNear, this.tmpCol);
        nOakNear++;
      } else if (nOakFar < maxOakFar) {
        this.oakWoodFar.setMatrixAt(nOakFar, m);
        this.oakFoliageFar.setMatrixAt(nOakFar, m);
        this.oakFoliageFar.setColorAt(nOakFar, this.tmpCol);
        nOakFar++;
      }
    }
    commit(this.oakWoodNear, nOakNear);
    commit(this.oakFoliageNear, nOakNear);
    commit(this.oakWoodFar, nOakFar);
    commit(this.oakFoliageFar, nOakFar);

    // 3. Sculpted Meadow Trees (Near = crisp dappled shadows, Far = zero shadow-pass cost!)
    this.meadowWoodNear.castShadow = shOn;
    this.meadowFoliageNear.castShadow = leafShadows;
    let nMdNear = 0, nMdFar = 0;
    const maxMdNear = this.meadowWoodNear.instanceMatrix.count;
    const maxMdFar = this.meadowWoodFar.instanceMatrix.count;
    for (let i = 0; i < this.meadowTransforms.length; i++) {
      const t = this.meadowTransforms[i]!;
      const dx = t.wx - worldX, dz = t.wz - worldZ;
      const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw, t.sx, t.sy, t.sx);
      this.tmpCol.setRGB(t.r, t.g, t.b);
      if (dx * dx + dz * dz <= shadowR2 && nMdNear < maxMdNear) {
        this.meadowWoodNear.setMatrixAt(nMdNear, m);
        this.meadowFoliageNear.setMatrixAt(nMdNear, m);
        this.meadowFoliageNear.setColorAt(nMdNear, this.tmpCol);
        nMdNear++;
      } else if (nMdFar < maxMdFar) {
        this.meadowWoodFar.setMatrixAt(nMdFar, m);
        this.meadowFoliageFar.setMatrixAt(nMdFar, m);
        this.meadowFoliageFar.setColorAt(nMdFar, this.tmpCol);
        nMdFar++;
      }
    }
    commit(this.meadowWoodNear, nMdNear);
    commit(this.meadowFoliageNear, nMdNear);
    commit(this.meadowWoodFar, nMdFar);
    commit(this.meadowFoliageFar, nMdFar);

    // 4. Lombardy Poplars (60-tri shadow proxy within shadowR + Near/Far bark & leaf LODs!)
    let nPopSh = 0, nPopBarkNear = 0, nPopBarkFar = 0, nPopLeafNear = 0, nPopLeafFar = 0;
    const maxPopSh = this.poplarShadowProxy.instanceMatrix.count;
    const maxPopBN = this.poplarBarkNear?.instanceMatrix.count ?? 0;
    const maxPopBF = this.poplarBarkFar?.instanceMatrix.count ?? 0;
    const maxPopLN = this.poplarLeafNear?.instanceMatrix.count ?? 0;
    const maxPopLF = this.poplarLeafFar?.instanceMatrix.count ?? 0;
    for (let i = 0; i < this.poplarTransforms.length; i++) {
      const t = this.poplarTransforms[i]!;
      const dx = t.wx - worldX, dz = t.wz - worldZ;
      const d2 = dx * dx + dz * dz;
      const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw, t.sx, t.sy, t.sz);
      if (shOn && d2 <= shadowR2 && nPopSh < maxPopSh) {
        this.poplarShadowProxy.setMatrixAt(nPopSh++, m);
      }
      if (this.poplarBarkNear && this.poplarBarkFar) {
        if (d2 <= poplarBarkNearR2 && nPopBarkNear < maxPopBN) {
          this.poplarBarkNear.setMatrixAt(nPopBarkNear++, m);
        } else if (nPopBarkFar < maxPopBF) {
          this.poplarBarkFar.setMatrixAt(nPopBarkFar++, m);
        }
      }
      if (this.poplarLeafNear && this.poplarLeafFar) {
        this.tmpCol.setRGB(t.r, t.g, t.b);
        if (d2 <= poplarLeafNearR2 && nPopLeafNear < maxPopLN) {
          this.poplarLeafNear.setMatrixAt(nPopLeafNear, m);
          this.poplarLeafNear.setColorAt(nPopLeafNear, this.tmpCol);
          nPopLeafNear++;
        } else if (nPopLeafFar < maxPopLF) {
          this.poplarLeafFar.setMatrixAt(nPopLeafFar, m);
          this.poplarLeafFar.setColorAt(nPopLeafFar, this.tmpCol);
          nPopLeafFar++;
        }
      }
    }
    commit(this.poplarShadowProxy, nPopSh, shOn);
    if (this.poplarBarkNear) commit(this.poplarBarkNear, nPopBarkNear);
    if (this.poplarBarkFar) commit(this.poplarBarkFar, nPopBarkFar);
    if (this.poplarLeafNear) commit(this.poplarLeafNear, nPopLeafNear);
    if (this.poplarLeafFar) commit(this.poplarLeafFar, nPopLeafFar);

    // 5. Grain Elevators (5 structural materials split Near/Far for shadows + close/mid detail distance culling!)
    if (this.elevatorEntries.length > 0) {
      const eCount = this.elevatorTransforms.length;
      for (let ei = 0; ei < this.elevatorEntries.length; ei++) {
        const entry = this.elevatorEntries[ei]!;
        let nNear = 0, nFar = 0;
        const maxNear = entry.nearMesh ? entry.nearMesh.instanceMatrix.count : 0;
        const maxFar = entry.farMesh.instanceMatrix.count;
        if (entry.nearMesh) entry.nearMesh.castShadow = shOn;
        for (let i = 0; i < eCount; i++) {
          const t = this.elevatorTransforms[i]!;
          const dx = t.wx - worldX, dz = t.wz - worldZ;
          const d2 = dx * dx + dz * dz;
          if (d2 > entry.maxDist2) continue;
          const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw, t.scale);
          if (entry.nearMesh && d2 <= structShadowR2 && nNear < maxNear) {
            entry.nearMesh.setMatrixAt(nNear++, m);
          } else if (nFar < maxFar) {
            entry.farMesh.setMatrixAt(nFar++, m);
          }
        }
        if (entry.nearMesh) commit(entry.nearMesh, nNear);
        commit(entry.farMesh, nFar);
      }
    }

    // 5B. Gas Stations (5 primary exterior structural materials split Near/Far for shadows + interior/detail culling at 130m!)
    if (this.gasStationEntries.length > 0) {
      const gCount = this.gasStationTransforms.length;
      for (let gi = 0; gi < this.gasStationEntries.length; gi++) {
        const entry = this.gasStationEntries[gi]!;
        let nNear = 0, nFar = 0;
        const maxNear = entry.nearMesh ? entry.nearMesh.instanceMatrix.count : 0;
        const maxFar = entry.farMesh.instanceMatrix.count;
        if (entry.nearMesh) entry.nearMesh.castShadow = shOn;
        for (let i = 0; i < gCount; i++) {
          const t = this.gasStationTransforms[i]!;
          const dx = t.wx - worldX, dz = t.wz - worldZ;
          const d2 = dx * dx + dz * dz;
          if (d2 > entry.maxDist2) continue;
          const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw, t.scale);
          if (entry.nearMesh && d2 <= structShadowR2 && nNear < maxNear) {
            entry.nearMesh.setMatrixAt(nNear++, m);
          } else if (nFar < maxFar) {
            entry.farMesh.setMatrixAt(nFar++, m);
          }
        }
        if (entry.nearMesh) commit(entry.nearMesh, nNear);
        commit(entry.farMesh, nFar);
      }
    }

    // 6. Ranch Fences (Near shadow-casting wood + Far non-shadow wood + close-range carriage bolts!)
    this.fenceWoodNear.castShadow = shOn;
    let nFN = 0, nFF = 0, nFS = 0;
    const maxFN = this.fenceWoodNear.instanceMatrix.count;
    const maxFF = this.fenceWoodFar.instanceMatrix.count;
    const maxFS = this.fenceSteel.instanceMatrix.count;
    for (let i = 0; i < this.fenceTransforms.length; i++) {
      const t = this.fenceTransforms[i]!;
      const dx = t.wx - worldX, dz = t.wz - worldZ;
      const d2 = dx * dx + dz * dz;
      const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw);
      if (d2 <= lowPropShadowR2 && nFN < maxFN) {
        this.fenceWoodNear.setMatrixAt(nFN++, m);
      } else if (nFF < maxFF) {
        this.fenceWoodFar.setMatrixAt(nFF++, m);
      }
      if (showMicro && d2 <= fenceBoltR2 && nFS < maxFS) {
        this.fenceSteel.setMatrixAt(nFS++, m);
      }
    }
    commit(this.fenceWoodNear, nFN);
    commit(this.fenceWoodFar, nFF);
    commit(this.fenceSteel, nFS, showMicro);

    // 7. Round & Rectangular Hay Bales (shadow-range split + close-range twine & straw tufts!)
    this.roundHayCoreNear.castShadow = shOn;
    let nRHN = 0, nRHF = 0, nRHTw = 0, nRHTu = 0;
    const maxRHN = this.roundHayCoreNear.instanceMatrix.count;
    const maxRHF = this.roundHayCoreFar.instanceMatrix.count;
    const maxRHTw = this.roundHayTwine.instanceMatrix.count;
    const maxRHTu = this.roundHayTufts.instanceMatrix.count;
    for (let i = 0; i < this.roundHayTransforms.length; i++) {
      const t = this.roundHayTransforms[i]!;
      const dx = t.wx - worldX, dz = t.wz - worldZ;
      const d2 = dx * dx + dz * dz;
      const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw, t.sc);
      if (d2 <= lowPropShadowR2 && nRHN < maxRHN) {
        this.roundHayCoreNear.setMatrixAt(nRHN++, m);
      } else if (nRHF < maxRHF) {
        this.roundHayCoreFar.setMatrixAt(nRHF++, m);
      }
      if (d2 <= hayTwineR2 && nRHTw < maxRHTw) {
        this.roundHayTwine.setMatrixAt(nRHTw++, m);
      }
      if (showMicro && d2 <= hayTuftR2 && nRHTu < maxRHTu) {
        this.roundHayTufts.setMatrixAt(nRHTu++, m);
      }
    }
    commit(this.roundHayCoreNear, nRHN);
    commit(this.roundHayCoreFar, nRHF);
    commit(this.roundHayTwine, nRHTw);
    commit(this.roundHayTufts, nRHTu, showMicro);

    this.rectHayCoreNear.castShadow = shOn;
    let nQHN = 0, nQHF = 0, nQHTw = 0, nQHTu = 0;
    const maxQHN = this.rectHayCoreNear.instanceMatrix.count;
    const maxQHF = this.rectHayCoreFar.instanceMatrix.count;
    const maxQHTw = this.rectHayTwine.instanceMatrix.count;
    const maxQHTu = this.rectHayTufts.instanceMatrix.count;
    for (let i = 0; i < this.rectHayTransforms.length; i++) {
      const t = this.rectHayTransforms[i]!;
      const dx = t.wx - worldX, dz = t.wz - worldZ;
      const d2 = dx * dx + dz * dz;
      const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw, t.sc);
      if (d2 <= lowPropShadowR2 && nQHN < maxQHN) {
        this.rectHayCoreNear.setMatrixAt(nQHN++, m);
      } else if (nQHF < maxQHF) {
        this.rectHayCoreFar.setMatrixAt(nQHF++, m);
      }
      if (d2 <= hayTwineR2 && nQHTw < maxQHTw) {
        this.rectHayTwine.setMatrixAt(nQHTw++, m);
      }
      if (showMicro && d2 <= hayTuftR2 && nQHTu < maxQHTu) {
        this.rectHayTufts.setMatrixAt(nQHTu++, m);
      }
    }
    commit(this.rectHayCoreNear, nQHN);
    commit(this.rectHayCoreFar, nQHF);
    commit(this.rectHayTwine, nQHTw);
    commit(this.rectHayTufts, nQHTu, showMicro);

    // 8. Utility Poles (shadow-range split)
    this.polesNear.castShadow = shOn;
    let nPN = 0, nPF = 0;
    const maxPN = this.polesNear.instanceMatrix.count;
    const maxPF = this.polesFar.instanceMatrix.count;
    for (let i = 0; i < this.poleTransforms.length; i++) {
      const t = this.poleTransforms[i]!;
      const dx = t.wx - worldX, dz = t.wz - worldZ;
      const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw);
      if (dx * dx + dz * dz <= shadowR2 && nPN < maxPN) {
        this.polesNear.setMatrixAt(nPN++, m);
      } else if (nPF < maxPF) {
        this.polesFar.setMatrixAt(nPF++, m);
      }
    }
    commit(this.polesNear, nPN);
    commit(this.polesFar, nPF);

    // 9. Poly Haven High-Poly 1m Barrels (2,682 tris) & Crates (6,576 tris):
    // Shadow-casting only within smallPropShadowR, visually culled past 155m (Rapier3D colliders remain 100% active!)
    if (this.barrelNear && this.barrelFar) {
      this.barrelNear.castShadow = shOn;
      let nBN = 0, nBF = 0;
      const maxBN = this.barrelNear.instanceMatrix.count;
      const maxBF = this.barrelFar.instanceMatrix.count;
      for (let i = 0; i < this.barrelTransforms.length; i++) {
        const t = this.barrelTransforms[i]!;
        const dx = t.wx - worldX, dz = t.wz - worldZ;
        const d2 = dx * dx + dz * dz;
        if (d2 > smallPropMaxR2) continue;
        const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw, t.scale);
        if (d2 <= smallPropShadowR2 && nBN < maxBN) {
          this.barrelNear.setMatrixAt(nBN++, m);
        } else if (nBF < maxBF) {
          this.barrelFar.setMatrixAt(nBF++, m);
        }
      }
      commit(this.barrelNear, nBN);
      commit(this.barrelFar, nBF);
    }
    if (this.crateNear && this.crateFar) {
      this.crateNear.castShadow = shOn;
      let nCN = 0, nCF = 0;
      const maxCN = this.crateNear.instanceMatrix.count;
      const maxCF = this.crateFar.instanceMatrix.count;
      for (let i = 0; i < this.crateTransforms.length; i++) {
        const t = this.crateTransforms[i]!;
        const dx = t.wx - worldX, dz = t.wz - worldZ;
        const d2 = dx * dx + dz * dz;
        if (d2 > smallPropMaxR2) continue;
        const m = this.setYMatrix(t.wx - ox, t.wy, t.wz - oz, t.yaw, t.scale);
        if (d2 <= smallPropShadowR2 && nCN < maxCN) {
          this.crateNear.setMatrixAt(nCN++, m);
        } else if (nCF < maxCF) {
          this.crateFar.setMatrixAt(nCF++, m);
        }
      }
      commit(this.crateNear, nCN);
      commit(this.crateFar, nCF);
    }
  }

  private mergeClean(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
    const clean = parts.map((p) => (p.index ? p.toNonIndexed() : p));
    const merged = mergeGeometries(clean, false)!;
    for (let i = 0; i < parts.length; i++) {
      if (clean[i] !== parts[i]) clean[i]!.dispose();
      parts[i]!.dispose();
    }
    return merged;
  }

  private buildUtilityPoleGeo(): THREE.BufferGeometry {
    const pole = new THREE.CylinderGeometry(0.14, 0.22, 10.2, 6);
    pole.translate(0, 5.0, 0);
    const arm = new THREE.BoxGeometry(2.6, 0.18, 0.18);
    arm.translate(0, 9.3, 0);
    const braceL = new THREE.BoxGeometry(0.95, 0.06, 0.06);
    braceL.rotateZ(0.72);
    braceL.translate(-0.55, 8.9, 0);
    const braceR = new THREE.BoxGeometry(0.95, 0.06, 0.06);
    braceR.rotateZ(-0.72);
    braceR.translate(0.55, 8.9, 0);
    return this.mergeClean([pole, arm, braceL, braceR]);
  }

  private buildBoulderGeo(): THREE.BufferGeometry {
    const g = new THREE.IcosahedronGeometry(0.75, 1);
    const pos = g.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const n = 0.78 + 0.36 * Math.sin(x * 4.2 + z * 3.1) * Math.cos(y * 5.0);
      pos.setXYZ(i, x * n * 1.15, y * n * 0.68, z * n);
    }
    g.computeVertexNormals();
    g.translate(0, 0.28, 0);
    return g;
  }

  /**
   * 3x2 High-Resolution US Rural Highway Warning Diamond Atlas (1536x1024):
   * 0: Right Curve, 1: Winding S-Curve, 2: Crossroads (+), 3: Tornado / Wind Alley, 4: Deer Crossing, 5: Road Bumps.
   * ZERO blank signs — every tile has crisp black border, subtle reflective weathering & bold unmistakable pictogram!
   */
  private buildDiamondSignAtlas(): THREE.CanvasTexture {
    const W = 1536, H = 1024;
    const cw = W / 3, ch = H / 2;
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const g = c.getContext('2d')!;

    for (let idx = 0; idx < 6; idx++) {
      const col = idx % 3;
      const row = Math.floor(idx / 3);
      const ox = col * cw;
      const oy = row * ch;

      g.save();
      g.translate(ox, oy);

      const bg = g.createLinearGradient(0, 0, cw, ch);
      bg.addColorStop(0, '#f4ba2a');
      bg.addColorStop(1, '#e19d16');
      g.fillStyle = bg;
      g.fillRect(0, 0, cw, ch);

      g.strokeStyle = '#141517';
      g.lineWidth = 22;
      g.lineJoin = 'round';
      g.strokeRect(34, 34, cw - 68, ch - 68);

      // Rotate +45° clockwise so the pictogram stands 100% UPRIGHT when the diamond mesh is rotated +45° CCW around Z!
      g.translate(cw * 0.5, ch * 0.5);
      g.rotate(Math.PI / 4);
      g.fillStyle = '#141517';
      g.strokeStyle = '#141517';
      g.lineCap = 'round';
      g.lineJoin = 'round';

      if (idx === 0) {
        // 0: Sharp Right Curve Arrow
        g.lineWidth = 34;
        g.beginPath();
        g.moveTo(-26, 118);
        g.lineTo(-26, 20);
        g.quadraticCurveTo(-26, -42, 46, -68);
        g.stroke();
        g.beginPath();
        g.moveTo(96, -86);
        g.lineTo(14, -108);
        g.lineTo(38, -28);
        g.closePath();
        g.fill();
      } else if (idx === 1) {
        // 1: Winding S-Curve Road Arrow
        g.lineWidth = 30;
        g.beginPath();
        g.moveTo(-22, 126);
        g.lineTo(-22, 72);
        g.bezierCurveTo(-22, 34, 48, 30, 48, -8);
        g.bezierCurveTo(48, -42, -32, -38, -32, -78);
        g.stroke();
        g.beginPath();
        g.moveTo(-32, -124);
        g.lineTo(-76, -62);
        g.lineTo(12, -62);
        g.closePath();
        g.fill();
      } else if (idx === 2) {
        // 2: Crossroads (+)
        g.fillRect(-20, -112, 40, 224);
        g.fillRect(-112, -20, 224, 40);
      } else if (idx === 3) {
        // 3: Tornado / High Wind Warning Funnel Icon (signature STEPPA sign!)
        const bars = [
          [-92, -88, 184, 22],
          [-70, -48, 146, 22],
          [-44, -8, 102, 22],
          [-32, 32, 68, 20],
          [-16, 70, 42, 18],
          [-6, 104, 22, 16],
        ] as const;
        for (const [bx, by, bw, bh] of bars) {
          g.beginPath();
          g.roundRect(bx, by, bw, bh, 10);
          g.fill();
        }
      } else if (idx === 4) {
        // 4: Leaping Deer / Wildlife Crossing Silhouette
        g.beginPath();
        g.moveTo(-82, 26);
        g.quadraticCurveTo(-20, -18, 42, -16);
        g.lineTo(66, -66);
        g.lineTo(92, -60);
        g.lineTo(74, -40);
        g.lineTo(54, 14);
        g.lineTo(78, 72);
        g.lineTo(62, 78);
        g.lineTo(36, 24);
        g.lineTo(44, 86);
        g.lineTo(28, 88);
        g.lineTo(16, 22);
        g.lineTo(-42, 34);
        g.lineTo(-54, 92);
        g.lineTo(-70, 90);
        g.lineTo(-64, 44);
        g.lineTo(-98, 74);
        g.lineTo(-108, 60);
        g.closePath();
        g.fill();
        g.lineWidth = 10;
        g.beginPath();
        g.moveTo(64, -66);
        g.lineTo(52, -110);
        g.moveTo(58, -86);
        g.lineTo(34, -98);
        g.moveTo(64, -66);
        g.lineTo(84, -104);
        g.stroke();
      } else {
        // 5: Rough Road / Double Bump Warning
        g.beginPath();
        g.moveTo(-116, 48);
        g.quadraticCurveTo(-58, -46, 0, 26);
        g.quadraticCurveTo(58, -46, 116, 48);
        g.lineTo(116, 68);
        g.lineTo(-116, 68);
        g.closePath();
        g.fill();
        g.fillRect(-10, -104, 20, 44);
        g.beginPath();
        g.arc(0, -44, 11, 0, Math.PI * 2);
        g.fill();
      }

      g.fillStyle = '#555b62';
      g.beginPath();
      g.arc(0, -168, 7, 0, Math.PI * 2);
      g.arc(0, 168, 7, 0, Math.PI * 2);
      g.fill();

      g.restore();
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
   * 2x2 High-Resolution Rectangular US Highway Regulatory & Storm Alley Sign Atlas (1024x1024):
   * 0: SPEED LIMIT 55, 1: SPEED LIMIT 65, 2: TORNADO ALLEY STORM WATCH, 3: HIGH WIND AREA.
   */
  private buildRectSignAtlas(): THREE.CanvasTexture {
    const W = 1024, H = 1024;
    const cw = W / 2, ch = H / 2;
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const g = c.getContext('2d')!;

    for (let idx = 0; idx < 4; idx++) {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      g.save();
      g.translate(col * cw, row * ch);

      const isAmber = idx === 2;
      g.fillStyle = isAmber ? '#f0b323' : '#ecebe6';
      g.fillRect(0, 0, cw, ch);

      g.strokeStyle = '#15171a';
      g.lineWidth = 18;
      g.strokeRect(26, 26, cw - 52, ch - 52);

      g.fillStyle = '#15171a';
      g.textAlign = 'center';
      g.textBaseline = 'middle';

      if (idx === 0 || idx === 1) {
        g.font = '800 58px system-ui, sans-serif';
        g.fillText('SPEED', cw * 0.5, 122);
        g.fillText('LIMIT', cw * 0.5, 192);
        g.font = '900 185px system-ui, sans-serif';
        g.fillText(idx === 0 ? '55' : '65', cw * 0.5, 355);
      } else if (idx === 2) {
        g.fillStyle = '#15171a';
        g.fillRect(36, 42, cw - 72, 108);
        g.fillStyle = '#f0b323';
        g.font = '900 62px system-ui, sans-serif';
        g.fillText('TORNADO', cw * 0.5, 98);
        g.fillStyle = '#15171a';
        g.font = '800 64px system-ui, sans-serif';
        g.fillText('ALLEY', cw * 0.5, 224);
        g.font = '700 44px system-ui, sans-serif';
        g.fillText('STORM WATCH', cw * 0.5, 326);
        g.font = '700 40px system-ui, sans-serif';
        g.fillText('ROUTE 04', cw * 0.5, 408);
      } else {
        g.font = '900 72px system-ui, sans-serif';
        g.fillText('HIGH', cw * 0.5, 138);
        g.fillText('WIND', cw * 0.5, 224);
        g.fillText('AREA', cw * 0.5, 310);
        g.lineWidth = 14;
        g.lineCap = 'round';
        g.strokeStyle = '#15171a';
        g.beginPath();
        g.moveTo(118, 392);
        g.lineTo(366, 392);
        g.moveTo(154, 426);
        g.lineTo(392, 426);
        g.stroke();
      }

      g.fillStyle = '#6c737c';
      g.beginPath();
      g.arc(cw * 0.5, 56, 7, 0, Math.PI * 2);
      g.arc(cw * 0.5, ch - 56, 7, 0, Math.PI * 2);
      g.fill();

      g.restore();
    }

    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    registerManagedTexture(t, 'diff');
    return t;
  }

  private buildDiamondSignGeos(): { postGeo: THREE.BufferGeometry; faceGeo: THREE.BufferGeometry } {
    const post = new THREE.BoxGeometry(0.062, 2.75, 0.048);
    post.translate(0, 1.375, -0.025);
    const back = new THREE.BoxGeometry(0.84, 0.84, 0.018);
    back.rotateZ(Math.PI / 4);
    back.translate(0, 2.52, 0.008);
    const postGeo = this.mergeClean([post, back]);

    const faceGeo = new THREE.PlaneGeometry(0.84, 0.84);
    faceGeo.rotateZ(Math.PI / 4);
    faceGeo.translate(0, 2.52, 0.020);
    return { postGeo, faceGeo };
  }

  private buildRectSignGeos(): { postGeo: THREE.BufferGeometry; faceGeo: THREE.BufferGeometry } {
    const post = new THREE.BoxGeometry(0.065, 2.85, 0.048);
    post.translate(0, 1.425, -0.025);
    const back = new THREE.BoxGeometry(0.76, 0.96, 0.018);
    back.translate(0, 2.48, 0.008);
    const postGeo = this.mergeClean([post, back]);

    const faceGeo = new THREE.PlaneGeometry(0.76, 0.96);
    faceGeo.translate(0, 2.48, 0.020);
    return { postGeo, faceGeo };
  }

  applyQuality(profile: QualityProfile): void {
    const nextRadius = Math.max(1, Math.min(3, Math.ceil(profile.propDrawDistance / CELL_SIZE)));
    const changedGrid = nextRadius !== this.propRadius || Math.abs(profile.propDensity - this.propDensity) > 0.01;
    this.propRadius = nextRadius;
    this.propDensity = profile.propDensity;
    this.qualityLevel = profile.level;
    this.shadowDistance = profile.shadowDistance;
    this.shadowsEnabled = profile.shadowsEnabled;
    this.bucketsDirty = true;
    if (changedGrid) this.lastCellX = Infinity;
  }

  /** Read-only rotated OBB footprints of all active structures (used to clear wheat, sunflowers & grass cleanly underneath!). */
  public get structureBounds(): readonly { wx: number; wz: number; cosY: number; sinY: number; hx: number; hz: number }[] {
    return this.buildingBounds;
  }

  /**
   * Lightweight zero-allocation OBB clearance check against all active structures
   * (Farmsteads, Emporios, Gas Stations, Grain Elevators & their aprons/drive-through lanes).
   */
  public isClearOfStructures(wx: number, wz: number, margin = 2.0): boolean {
    const bounds = this.buildingBounds;
    for (let i = 0; i < bounds.length; i++) {
      const b = bounds[i]!;
      const dx = wx - b.wx;
      const dz = wz - b.wz;
      // Transform world delta into building local XZ frame (inverse of Ry(yaw))
      const lx = dx * b.cosY - dz * b.sinY;
      const lz = dx * b.sinY + dz * b.cosY;
      if (Math.abs(lx) < b.hx + margin && Math.abs(lz) < b.hz + margin) return false;
    }
    return true;
  }

  private rebuild(centerX: number, centerZ: number, originX: number, originZ: number): void {
    let nFarm = 0, nOutpost = 0, nRock = 0, nDiamondSign = 0, nRectSign = 0;
    let lineVert = 0;
    this.rotorOrigins.length = 0;
    this.farmCenters.length = 0;
    this.outpostCenters.length = 0;
    this.oakTransforms.length = 0;
    this.meadowTransforms.length = 0;
    this.fenceTransforms.length = 0;
    this.roundHayTransforms.length = 0;
    this.rectHayTransforms.length = 0;
    this.poleTransforms.length = 0;
    this.barrelTransforms.length = 0;
    this.crateTransforms.length = 0;
    this.poplarTransforms.length = 0;
    this.elevatorTransforms.length = 0;
    this.gasStationTransforms.length = 0;
    this.footprints.length = 0;
    this.structureCenters.length = 0;
    this.buildingBounds.length = 0;
    this.signInstances.length = 0;
    this.activeFallingSigns = 0;
    this.signSafeRadius = 0;
    this.rotorsDirty = true;
    this.colliders.length = 0;
    this.builtOriginX = originX;
    this.builtOriginZ = originZ;
    this.group.position.set(0, 0, 0);

    const r = this.propRadius;
    const dens = this.propDensity;
    const maxPoplars = Math.min(96, Math.round(34 + dens * 62));
    const maxOaks = this.oakWoodFar.instanceMatrix.count;
    const maxMeadows = this.meadowWoodFar.instanceMatrix.count;
    const maxFences = this.fenceWoodFar.instanceMatrix.count;
    const maxRoundHay = this.roundHayCoreFar.instanceMatrix.count;
    const maxRectHay = this.rectHayCoreFar.instanceMatrix.count;
    const maxPoles = this.polesFar.instanceMatrix.count;
    const maxBarrels = 120;
    const maxCrates = 100;
    const maxOutposts = this.outpostParts[0]?.instanceMatrix.count ?? 0;

    // Spatial anti-overlap guard: keeps buildings, trees, fences, bales & poles naturally separated (zero clipping!)
    const isClear = (wx: number, wz: number, pad: number): boolean => {
      for (let i = 0; i < this.footprints.length; i++) {
        const f = this.footprints[i]!;
        const d = f.r + pad;
        const dx = wx - f.wx;
        const dz = wz - f.wz;
        if (dx * dx + dz * dz < d * d) return false;
      }
      return true;
    };
    const isClearOfFences = (wx: number, wz: number, minGap: number): boolean => {
      const g2 = minGap * minGap;
      for (let i = 0; i < this.fenceTransforms.length; i++) {
        const f = this.fenceTransforms[i]!;
        const dx = wx - f.wx;
        const dz = wz - f.wz;
        if (dx * dx + dz * dz < g2) return false;
      }
      return true;
    };
    const isListClear = (list: { wx: number; wz: number }[], wx: number, wz: number, minGap: number): boolean => {
      const g2 = minGap * minGap;
      for (let i = 0; i < list.length; i++) {
        const s = list[i]!;
        const dx = wx - s.wx;
        const dz = wz - s.wz;
        if (dx * dx + dz * dz < g2) return false;
      }
      return true;
    };
    const isStructureClear = (wx: number, wz: number, minGap: number): boolean =>
      isListClear(this.structureCenters, wx, wz, minGap);
    const markFootprint = (wx: number, wz: number, rad: number) => {
      this.footprints.push({ wx, wz, r: rad });
    };
    // Exact rotated OBB guard for EVERY building part (barns, silos, windmills, outposts, gas stations, grain elevators & aprons!)
    const markBuildingBox = (wx: number, wz: number, yaw: number, hx: number, hz: number) => {
      this.buildingBounds.push({ wx, wz, cosY: Math.cos(yaw), sinY: Math.sin(yaw), hx, hz });
    };
    const isClearOfBuildings = (wx: number, wz: number, margin: number): boolean =>
      this.isClearOfStructures(wx, wz, margin);

    // Intersection clearance guard: ensures landmarks stay strictly clear of ALL asphalt & dirt road crossings
    const isClearOfCrossings = (axis: number, c0: number, u: number, minGap: number): boolean => {
      const otherAxis = 1 - axis;
      const jMid = Math.round(u / 768);
      for (let dj = -1; dj <= 1; dj++) {
        const crossU = this.roads.line(otherAxis, jMid + dj, c0);
        if (Math.abs(u - crossU) < minGap) return false;
      }
      return true;
    };

    // Exact perpendicular roadside offset + yaw facing +Z cleanly toward the curved road
    const setRoadsidePose = (
      axis: number,
      c0: number,
      slope: number,
      invLen: number,
      u: number,
      side: number,
      offDist: number,
    ) => {
      const nx = axis === 0 ? side * invLen : -side * slope * invLen;
      const nz = axis === 0 ? -side * slope * invLen : side * invLen;
      this.tmpPose.wx = (axis === 0 ? c0 : u) + nx * offDist;
      this.tmpPose.wz = (axis === 0 ? u : c0) + nz * offDist;
      this.tmpPose.yaw = Math.atan2(-nx, -nz);
      return this.tmpPose;
    };

    const tryPlacePoplar = (
      wx: number,
      wz: number,
      seedA: number,
      seedB: number,
      minRoad = 9.5,
      pad = 2.6,
    ): boolean => {
      if (this.poplarTransforms.length >= maxPoplars) return false;
      const s = this.roads.sample(wx, wz, this.tmpSample);
      if (s.asphalt < minRoad || s.dirt < minRoad - 1.5) return false;
      // HARD GUARANTEE: never inside or touching ANY structure OBB (4.0m trunk + crown clearance), ranch fence, or any pole/tree!
      if (!isClearOfBuildings(wx, wz, 4.0)) return false;
      if (!isClearOfFences(wx, wz, 2.8)) return false;
      if (!isClear(wx, wz, pad)) return false;

      const sc = 0.78 + hash(this.seed, seedA, seedB, 901) * 0.42;
      const sy = sc * (0.92 + hash(this.seed, seedA, seedB, 902) * 0.24);
      const yaw = hash(this.seed, seedA, seedB, 903) * Math.PI * 2;
      const hue = hash(this.seed, seedA, seedB, 904);
      this.poplarTransforms.push({
        wx,
        wy: s.height - 0.14,
        wz,
        yaw,
        sx: sc,
        sy,
        sz: sc,
        r: 0.88 + hue * 0.20,
        g: 0.92 + (1 - hue) * 0.14,
        b: 0.82 + hue * 0.10,
      });
      markFootprint(wx, wz, 2.4 * sc);
      this.colliders.push({
        kind: 'cylinder',
        wx,
        wy: s.height + 2.8 * sy,
        wz,
        yaw: 0,
        hx: Math.max(0.36, 0.44 * sc),
        hy: 3.0 * sy,
        hz: Math.max(0.36, 0.44 * sc),
        label: 'poplar',
      });
      return true;
    };

    const tryPlaceOakOrMeadow = (
      wx: number,
      wz: number,
      isOak: boolean,
      seedA: number,
      seedB: number,
      minRoad = 10.0,
      pad = 4.6,
    ): boolean => {
      const s = this.roads.sample(wx, wz, this.tmpSample);
      if (s.asphalt < minRoad || s.dirt < minRoad - 1.5) return false;
      // HARD GUARANTEE: never inside or overhanging ANY structure OBB (5.6m full broadleaf canopy clearance), ranch fence, or any pole/tree!
      if (!isClearOfBuildings(wx, wz, 5.6)) return false;
      if (!isClearOfFences(wx, wz, 3.0)) return false;
      if (!isClear(wx, wz, pad)) return false;

      const sc = 0.78 + hash(this.seed, seedA, seedB, 260) * 0.52;
      const sy = sc * (0.92 + hash(this.seed, seedA, seedB, 290) * 0.22);
      const yaw = hash(this.seed, seedA, seedB, 280) * Math.PI * 2;
      const hueShift = hash(this.seed, seedA, seedB, 295);
      const cr = 0.86 + hueShift * 0.24;
      const cg = 0.90 + (1 - hueShift) * 0.16;
      const cb = 0.78;

      if (isOak && this.oakTransforms.length < maxOaks) {
        this.oakTransforms.push({ wx, wy: s.height - 0.18, wz, yaw, sx: sc, sy, r: cr, g: cg, b: cb });
        markFootprint(wx, wz, 4.4 * sc);
        this.colliders.push({
          kind: 'cylinder',
          wx,
          wy: s.height + 2.3 * sy,
          wz,
          yaw: 0,
          hx: Math.max(0.36, this.oakTrunkR * sc),
          hy: 2.5 * sy,
          hz: Math.max(0.36, this.oakTrunkR * sc),
          label: 'oak',
        });
        return true;
      } else if (!isOak && this.meadowTransforms.length < maxMeadows) {
        this.meadowTransforms.push({ wx, wy: s.height - 0.18, wz, yaw, sx: sc, sy, r: cr, g: cg, b: cb });
        markFootprint(wx, wz, 4.0 * sc);
        this.colliders.push({
          kind: 'cylinder',
          wx,
          wy: s.height + 2.2 * sy,
          wz,
          yaw: 0,
          hx: Math.max(0.32, this.meadowTrunkR * sc),
          hy: 2.4 * sy,
          hz: Math.max(0.32, this.meadowTrunkR * sc),
          label: 'meadow',
        });
        return true;
      }
      return false;
    };

    const tryPlaceFenceBay = (
      px: number,
      pz: number,
      yaw: number,
      minAsphalt = 7.2,
      minDirt = 5.8,
    ): boolean => {
      if (this.fenceTransforms.length >= maxFences) return false;
      const s = this.roads.sample(px, pz, this.tmpSample);
      if (s.asphalt < minAsphalt || s.dirt < minDirt) return false;
      if (!isClearOfBuildings(px, pz, 2.8)) return false;
      if (!isClearOfFences(px, pz, 2.0)) return false;
      if (!isClear(px, pz, 1.35)) return false;
      this.fenceTransforms.push({ wx: px, wy: s.height - 0.05, wz: pz, yaw });
      this.colliders.push({
        kind: 'box',
        wx: px,
        wy: s.height + 0.66,
        wz: pz,
        yaw,
        hx: this.fenceSpan * 0.5 + 0.04,
        hy: 0.72,
        hz: 0.16,
        label: 'fence',
      });
      return true;
    };

    const placeOutpost = (oWx: number, oWz: number, oYaw: number, groundY: number, seedA: number, seedB: number) => {
      const cs = Math.cos(oYaw), sn = Math.sin(oYaw);
      const mat = this.setYMatrix(oWx - originX, groundY, oWz - originZ, oYaw);
      for (let p = 0; p < this.outpostParts.length; p++) {
        this.outpostParts[p]!.setMatrixAt(nOutpost, mat);
      }
      nOutpost++;
      this.outpostCenters.push({ wx: oWx, wz: oWz });
      this.structureCenters.push({ wx: oWx, wz: oWz });

      for (let ci = 0; ci < this.outpostColliderTemplates.length; ci++) {
        const c = this.outpostColliderTemplates[ci]!;
        const cwx = oWx + (c.lx * cs + c.lz * sn);
        const cwz = oWz + (-c.lx * sn + c.lz * cs);
        const cyaw = oYaw + c.ry;
        markBuildingBox(cwx, cwz, cyaw, c.hx, c.hz);
        this.colliders.push({
          kind: c.kind,
          wx: cwx,
          wy: groundY + c.ly,
          wz: cwz,
          yaw: cyaw,
          hx: c.hx,
          hy: c.hy,
          hz: c.hz,
          label: ci === 0 ? 'outpost_main' : ci === 3 ? 'outpost_tower' : 'outpost_part',
        });
      }
      // Keep entire Emporio building, veranda, wooden water tower base & front road apron 100% clear of wheat/grass/trees!
      markBuildingBox(oWx + (1.0 * cs + 2.8 * sn), oWz + (-1.0 * sn + 2.8 * cs), oYaw, 11.8, 7.6);
      markBuildingBox(oWx + 5.6 * sn, oWz + 5.6 * cs, oYaw, 11.4, 5.8);

      // Flanking Lombardy Poplars behind the wooden water tower (OBB + pole/tree verified!)
      for (let pt = 0; pt < 3; pt++) {
        const lx = -9.5 + pt * 6.2;
        const lz = -14.2 - (pt % 2) * 1.4;
        const twx = oWx + (lx * cs + lz * sn);
        const twz = oWz + (-lx * sn + lz * cs);
        tryPlacePoplar(twx, twz, seedA + pt, seedB, 10.5, 2.2);
      }
      markFootprint(oWx, oWz, 18.5);
      for (let p = 0; p < 2; p++) {
        if (this.barrelTransforms.length >= maxBarrels) break;
        const lx = 7.4 + p * 1.05, lz = 2.8 - p * 0.7;
        const bx = oWx + (lx * cs + lz * sn);
        const bz = oWz + (-lx * sn + lz * cs);
        const bs = this.roads.sample(bx, bz, this.tmpSample);
        const bsc = 0.96 + p * 0.08;
        this.barrelTransforms.push({ wx: bx, wy: bs.height, wz: bz, yaw: oYaw + p * 1.4, scale: bsc });
        this.colliders.push({
          kind: 'cylinder',
          wx: bx,
          wy: bs.height + 0.52 * bsc,
          wz: bz,
          yaw: 0,
          hx: 0.36 * bsc,
          hy: 0.54 * bsc,
          hz: 0.36 * bsc,
          label: 'barrel',
        });
      }
      for (let p = 0; p < 2; p++) {
        if (this.crateTransforms.length >= maxCrates) break;
        const lx = -7.2 - p * 1.25, lz = 3.2 + p * 0.4;
        const kx = oWx + (lx * cs + lz * sn);
        const kz = oWz + (-lx * sn + lz * cs);
        const ks = this.roads.sample(kx, kz, this.tmpSample);
        const ksc = 0.94 + p * 0.1;
        const kyaw = oYaw + p * 0.55;
        this.crateTransforms.push({ wx: kx, wy: ks.height, wz: kz, yaw: kyaw, scale: ksc });
        this.colliders.push({
          kind: 'box',
          wx: kx,
          wy: ks.height + 0.52 * ksc,
          wz: kz,
          yaw: kyaw,
          hx: 0.54 * ksc,
          hy: 0.54 * ksc,
          hz: 0.54 * ksc,
          label: 'crate',
        });
      }
    };

    const placeGasStation = (gWx: number, gWz: number, gYaw: number, groundY: number, seedA: number, seedB: number) => {
      const cs = Math.cos(gYaw), sn = Math.sin(gYaw);
      this.gasStationTransforms.push({ wx: gWx, wy: groundY, wz: gWz, yaw: gYaw, scale: 1.0 });
      this.structureCenters.push({ wx: gWx, wz: gWz });

      // Register full Gas Station OBB footprint (x:[-7.35,7.48], z:[-8.32,7.45] + apron buffer) in buildingBounds
      // so ZERO trees, poles, fences, hay bales, signs, or boulders EVER overlap the station or its fuel lanes!
      markBuildingBox(gWx + (0.06 * cs - 0.44 * sn), gWz + (-0.06 * sn - 0.44 * cs), gYaw, 8.8, 9.2);
      // Front highway driveway apron clearance (keeps fences, boulders & signs cleanly clear of angled entry/exit lanes!)
      markBuildingBox(gWx + 8.0 * sn, gWz + 8.0 * cs, gYaw, 10.6, 3.2);

      // Exact tangible Rapier3D colliders — leaving forecourt fuel lanes z:[-0.88, 2.91] & z:[4.39, 7.45] 100% OPEN & DRIVABLE!
      const gasBoxes: [number, number, number, number, number, number, string][] = [
        [-0.04, 2.36, -4.60, 6.00, 2.40, 3.72, 'gas_station_building'], // Station_Main_Building: x[-6.04,5.96], y[-0.08,4.71], z[-8.32,-0.88]
        [-1.65, 2.47,  3.65, 3.83, 2.47, 0.74, 'gas_station_island'],   // Fuel_Pump_Island + pumps + columns: x[-5.48,2.18], y[0,4.94], z[2.91,4.39]
        [ 6.55, 3.08,  4.65, 0.93, 3.08, 0.36, 'gas_station_totem'],    // Roadside_Price_Totem: x[5.62,7.48], y[0,6.15], z[4.29,5.01]
        [ 6.25, 0.71, -1.25, 0.27, 0.71, 0.27, 'gas_station_air'],      // Air_Water_Station: x[5.98,6.52], y[0,1.42], z[-1.52,-0.98]
      ];
      for (let ci = 0; ci < gasBoxes.length; ci++) {
        const [lx, ly, lz, hx, hy, hz, lbl] = gasBoxes[ci]!;
        const cwx = gWx + (lx * cs + lz * sn);
        const cwz = gWz + (-lx * sn + lz * cs);
        this.colliders.push({
          kind: 'box',
          wx: cwx,
          wy: groundY + ly,
          wz: cwz,
          yaw: gYaw,
          hx,
          hy,
          hz,
          label: lbl,
        });
      }

      // Scenic backdrop of 3 Lombardy Poplars cleanly behind the station building (strictly OBB-verified!)
      for (let pt = 0; pt < 3; pt++) {
        const lx = -6.2 + pt * 6.0;
        const lz = -14.8 - (pt % 2) * 1.3;
        tryPlacePoplar(gWx + (lx * cs + lz * sn), gWz + (-lx * sn + lz * cs), seedA + pt, seedB, 11.5, 2.2);
      }
      markFootprint(gWx, gWz, 19.0);
    };

    const placeGrainElevator = (eWx: number, eWz: number, eYaw: number, groundY: number, seedA: number, seedB: number) => {
      const cs = Math.cos(eYaw), sn = Math.sin(eYaw);
      const sc = 1.0;

      this.elevatorTransforms.push({ wx: eWx, wy: groundY, wz: eWz, yaw: eYaw, scale: sc });
      this.structureCenters.push({ wx: eWx, wz: eWz });

      // Compound TANGIBLE Rapier3D colliders (leaving the x:+2.0..+4.75 weighbridge lane drivable!)
      const elevBoxes: [number, number, number, number, number, number, string][] = [
        [-1.15, 6.5, 0.0, 2.62, 6.5, 2.48, 'elevator_tower'],
        [-5.88, 6.0, 0.05, 2.12, 6.0, 2.45, 'elevator_bins'],
        [6.08, 2.3, 0.0, 1.25, 2.3, 3.2, 'elevator_office'],
        [0.0, 0.55, 3.22, 0.65, 0.55, 0.62, 'elevator_sacks'],
      ];
      for (let ci = 0; ci < elevBoxes.length; ci++) {
        const [lx, ly, lz, hx, hy, hz, lbl] = elevBoxes[ci]!;
        const cwx = eWx + (lx * cs + lz * sn) * sc;
        const cwz = eWz + (-lx * sn + lz * cs) * sc;
        markBuildingBox(cwx, cwz, eYaw, hx * sc, hz * sc);
        this.colliders.push({
          kind: 'box',
          wx: cwx,
          wy: groundY + ly * sc,
          wz: cwz,
          yaw: eYaw,
          hx: hx * sc,
          hy: hy * sc,
          hz: hz * sc,
          label: lbl,
        });
      }
      // Keep the entire grain elevator compound (bins apron, grain sacks, office, barrels/crates & weighbridge lane) clear of crops/trees/fences!
      markBuildingBox(eWx + (0.8 * cs + 1.5 * sn) * sc, eWz + (-0.8 * sn + 1.5 * cs) * sc, eYaw, 9.8 * sc, 6.2 * sc);
      markBuildingBox(eWx + (3.35 * cs + 2.5 * sn) * sc, eWz + (-3.35 * sn + 2.5 * cs) * sc, eYaw, 2.8 * sc, 7.2 * sc);

      // 3 Lombardy Poplars behind the hopper bins (OBB + pole/tree verified!)
      for (let pt = 0; pt < 3; pt++) {
        const lx = -8.5 + pt * 5.8;
        const lz = -9.8 - (pt % 2) * 1.4;
        tryPlacePoplar(eWx + (lx * cs + lz * sn), eWz + (-lx * sn + lz * cs), seedA + pt, seedB, 11.5, 2.2);
      }
      markFootprint(eWx, eWz, 19.5);
      for (let p = 0; p < 2; p++) {
        if (this.barrelTransforms.length >= maxBarrels) break;
        const lx = 8.4 + p * 0.95, lz = 1.6 - p * 0.7;
        const bx = eWx + (lx * cs + lz * sn);
        const bz = eWz + (-lx * sn + lz * cs);
        const bs = this.roads.sample(bx, bz, this.tmpSample);
        const bsc = 0.96 + p * 0.08;
        this.barrelTransforms.push({ wx: bx, wy: bs.height, wz: bz, yaw: eYaw + p * 1.3, scale: bsc });
        this.colliders.push({
          kind: 'cylinder',
          wx: bx,
          wy: bs.height + 0.52 * bsc,
          wz: bz,
          yaw: 0,
          hx: 0.36 * bsc,
          hy: 0.54 * bsc,
          hz: 0.36 * bsc,
          label: 'barrel',
        });
      }
      for (let p = 0; p < 2; p++) {
        if (this.crateTransforms.length >= maxCrates) break;
        const lx = 8.6 + p * 1.2, lz = -1.6 - p * 0.4;
        const kx = eWx + (lx * cs + lz * sn);
        const kz = eWz + (-lx * sn + lz * cs);
        const ks = this.roads.sample(kx, kz, this.tmpSample);
        const ksc = 0.95 + p * 0.08;
        const kyaw = eYaw + p * 0.4;
        this.crateTransforms.push({ wx: kx, wy: ks.height, wz: kz, yaw: kyaw, scale: ksc });
        this.colliders.push({
          kind: 'box',
          wx: kx,
          wy: ks.height + 0.52 * ksc,
          wz: kz,
          yaw: kyaw,
          hx: 0.54 * ksc,
          hy: 0.54 * ksc,
          hz: 0.54 * ksc,
          label: 'crate',
        });
      }
    };

    const poleSpacing = 76;
    const minWX = (centerX - r) * CELL_SIZE;
    const maxWX = (centerX + r + 1) * CELL_SIZE;
    const minWZ = (centerZ - r) * CELL_SIZE;
    const maxWZ = (centerZ + r + 1) * CELL_SIZE;

    const pushLine = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
      const segs = 5;
      for (let s = 0; s < segs; s++) {
        if (lineVert + 2 >= this.powerLinePos.length / 3) return;
        const t0 = s / segs;
        const t1 = (s + 1) / segs;
        const sag0 = 1.15 * 4 * t0 * (1 - t0);
        const sag1 = 1.15 * 4 * t1 * (1 - t1);
        const o = lineVert * 3;
        this.powerLinePos[o] = ax + (bx - ax) * t0;
        this.powerLinePos[o + 1] = ay + (by - ay) * t0 - sag0;
        this.powerLinePos[o + 2] = az + (bz - az) * t0;
        this.powerLinePos[o + 3] = ax + (bx - ax) * t1;
        this.powerLinePos[o + 4] = ay + (by - ay) * t1 - sag1;
        this.powerLinePos[o + 5] = az + (bz - az) * t1;
        lineVert += 2;
      }
    };

    // 0. Pass 0 — Flagship Roadside Landmarks (Gas Stations, Emporios & Grain Elevators) FIRST
    // Placed at mid-spans u = (k + 0.5) * 76 (38m clear of utility poles & signs on both sides!)
    // so poles, highway signs, ranch fences & trees NEVER overlap or block landmark driveways!
    const GAS_BLOCK = 13;         // 988m macro-block with 0..2 slot jitter -> >=836m along same highway + strict >=780m global check
    const EMPORIO_BLOCK = 8;      // 608m macro-block on asphalt -> >=532m along same highway + strict >=500m global check
    const DIRT_EMPORIO_BLOCK = 10;// 760m macro-block on dirt roads -> scenic rural crossroads Emporios!
    const ELEV_BLOCK = 9;         // 684m macro-block on asphalt -> >=608m along same highway + strict >=580m global check

    for (let axis = 0; axis < 2; axis++) {
      const minA = axis === 0 ? minWX : minWZ;
      const maxA = axis === 0 ? maxWX : maxWZ;
      const minAlong = axis === 0 ? minWZ : minWX;
      const maxAlong = axis === 0 ? maxWZ : maxWX;
      const iMin = Math.floor(minA / 768) - 1;
      const iMax = Math.ceil(maxA / 768) + 1;

      for (let i = iMin; i <= iMax; i++) {
        const isAsphaltRoad = ((i % 3) + 3) % 3 === 0;
        const kStart = Math.floor(minAlong / poleSpacing);
        const kEnd = Math.ceil(maxAlong / poleSpacing);

        for (let k = kStart; k <= kEnd; k++) {
          const u = (k + 0.5) * poleSpacing;
          if (!this.roads.segmentExists(axis as 0 | 1, i, u)) continue;

          if (isAsphaltRoad) {
            // 0A. Roadside Gas Station (gas_station.glb — front +Z facing highway, strict >=780m min spacing, >=32m from crossings!)
            const gBlock = Math.floor(k / GAS_BLOCK);
            const gInBlock = ((k % GAS_BLOCK) + GAS_BLOCK) % GAS_BLOCK;
            const gTarget = Math.floor(hash(this.seed, axis * 59 + i, gBlock, 811) * 3);
            if (gInBlock === gTarget && this.gasStationTransforms.length < 8) {
              const rndG = hash(this.seed, axis * 61 + i, gBlock, 812);
              if (rndG < 0.62) {
                const c0 = this.roads.line(axis, i, u);
                if (isClearOfCrossings(axis, c0, u, 44)) {
                  const slope = this.roads.line(axis, i, u + 1) - c0;
                  const invLen = 1 / Math.hypot(1, slope);
                  const prefSide = hash(this.seed, axis * 67 + i, gBlock, 813) > 0.5 ? 1 : -1;
                  for (let attempt = 0; attempt < 2; attempt++) {
                    const side = attempt === 0 ? prefSide : -prefSide;
                    const pose = setRoadsidePose(axis, c0, slope, invLen, u, side, 17.5);
                    const gWx = pose.wx, gWz = pose.wz, gYaw = pose.yaw;
                    const gs = this.roads.sample(gWx, gWz, this.tmpSample);
                    if (gs.asphalt < 10.5 || gs.dirt < 15.0) continue;
                    // Verify front apron/canopy (+7.2m local +Z) stays strictly clear of asphalt & dirt roads
                    const fSn = Math.sin(gYaw), fCs = Math.cos(gYaw);
                    const fs = this.roads.sample(gWx + 7.2 * fSn, gWz + 7.2 * fCs, this.tmpSample2);
                    if (fs.asphalt < 3.2 || fs.dirt < 8.5) continue;
                    if (!isListClear(this.gasStationTransforms, gWx, gWz, 780)) continue;
                    if (!isStructureClear(gWx, gWz, 165) || !isClearOfBuildings(gWx, gWz, 12) || !isClear(gWx, gWz, 18)) continue;
                    const groundY = Math.min(gs.height, fs.height + 0.14) - 0.05;
                    placeGasStation(gWx, gWz, gYaw, groundY, axis * 101 + i * 13, k);
                    break;
                  }
                }
              }
            }

            // 0B. Roadside Steppe Emporium & Water Tower (3x-4x more frequent & reliable, strict >=500m min spacing!)
            const oBlock = Math.floor(k / EMPORIO_BLOCK);
            const oInBlock = ((k % EMPORIO_BLOCK) + EMPORIO_BLOCK) % EMPORIO_BLOCK;
            const oTarget = Math.floor(hash(this.seed, axis * 31 + i, oBlock, 715) * 2);
            if (oInBlock === oTarget && nOutpost < maxOutposts) {
              const rndO = hash(this.seed, axis * 31 + i, oBlock, 717);
              if (rndO < 0.72) {
                const c0 = this.roads.line(axis, i, u);
                if (isClearOfCrossings(axis, c0, u, 36)) {
                  const slope = this.roads.line(axis, i, u + 1) - c0;
                  const invLen = 1 / Math.hypot(1, slope);
                  const prefSide = hash(this.seed, axis * 19 + i, oBlock, 718) > 0.5 ? 1 : -1;
                  for (let attempt = 0; attempt < 2; attempt++) {
                    const side = attempt === 0 ? prefSide : -prefSide;
                    const pose = setRoadsidePose(axis, c0, slope, invLen, u, side, 18.2);
                    const oWx = pose.wx, oWz = pose.wz, oYaw = pose.yaw;
                    const os = this.roads.sample(oWx, oWz, this.tmpSample);
                    if (os.asphalt < 11.0 || os.dirt < 13.0) continue;
                    if (!isListClear(this.outpostCenters, oWx, oWz, 500)) continue;
                    if (!isStructureClear(oWx, oWz, 150) || !isClearOfBuildings(oWx, oWz, 12) || !isClear(oWx, oWz, 16)) continue;
                    placeOutpost(oWx, oWz, oYaw, os.height - 0.22, axis * 91 + i * 7, k);
                    break;
                  }
                }
              }
            }

            // 0C. Iconic Roadside Great Plains Grain Elevator (open drive-through weighbridge + solid tower/bins/office!)
            const eBlock = Math.floor(k / ELEV_BLOCK);
            const eInBlock = ((k % ELEV_BLOCK) + ELEV_BLOCK) % ELEV_BLOCK;
            const eTarget = Math.floor(hash(this.seed, axis * 37 + i, eBlock, 729) * 2);
            if (eInBlock === eTarget && this.elevatorTransforms.length < 12) {
              const rndE = hash(this.seed, axis * 37 + i, eBlock, 731);
              if (rndE < 0.54) {
                const c0 = this.roads.line(axis, i, u);
                if (isClearOfCrossings(axis, c0, u, 38)) {
                  const slope = this.roads.line(axis, i, u + 1) - c0;
                  const invLen = 1 / Math.hypot(1, slope);
                  const prefSide = hash(this.seed, axis * 23 + i, eBlock, 732) > 0.5 ? 1 : -1;
                  for (let attempt = 0; attempt < 2; attempt++) {
                    const side = attempt === 0 ? prefSide : -prefSide;
                    const pose = setRoadsidePose(axis, c0, slope, invLen, u, side, 19.5);
                    const eWx = pose.wx, eWz = pose.wz, eYaw = pose.yaw;
                    const es = this.roads.sample(eWx, eWz, this.tmpSample);
                    if (es.asphalt < 11.5 || es.dirt < 13.5) continue;
                    if (!isListClear(this.elevatorTransforms, eWx, eWz, 580)) continue;
                    if (!isStructureClear(eWx, eWz, 160) || !isClearOfBuildings(eWx, eWz, 14) || !isClear(eWx, eWz, 18)) continue;
                    placeGrainElevator(eWx, eWz, eYaw, es.height - 0.14, axis * 83 + i * 11, k);
                    break;
                  }
                }
              }
            }
          } else {
            // 0D. Rural Dirt-Road Emporios (discoverable off the main highways too, keeping strict >=500m min spacing!)
            const dBlock = Math.floor(k / DIRT_EMPORIO_BLOCK);
            const dInBlock = ((k % DIRT_EMPORIO_BLOCK) + DIRT_EMPORIO_BLOCK) % DIRT_EMPORIO_BLOCK;
            const dTarget = Math.floor(hash(this.seed, axis * 47 + i, dBlock, 721) * 2);
            if (dInBlock === dTarget && nOutpost < maxOutposts) {
              const rndOD = hash(this.seed, axis * 47 + i, dBlock, 722);
              if (rndOD < 0.34) {
                const c0 = this.roads.line(axis, i, u);
                const roadCenterS = this.roads.sample(axis === 0 ? c0 : u, axis === 0 ? u : c0, this.tmpSample);
                if (roadCenterS.dirt < 1.0 && isClearOfCrossings(axis, c0, u, 34)) {
                  const slope = this.roads.line(axis, i, u + 1) - c0;
                  const invLen = 1 / Math.hypot(1, slope);
                  const prefSide = hash(this.seed, axis * 53 + i, dBlock, 723) > 0.5 ? 1 : -1;
                  for (let attempt = 0; attempt < 2; attempt++) {
                    const side = attempt === 0 ? prefSide : -prefSide;
                    const pose = setRoadsidePose(axis, c0, slope, invLen, u, side, 16.5);
                    const oWx = pose.wx, oWz = pose.wz, oYaw = pose.yaw;
                    const os = this.roads.sample(oWx, oWz, this.tmpSample);
                    if (os.dirt < 10.5 || os.asphalt < 16.0) continue;
                    if (!isListClear(this.outpostCenters, oWx, oWz, 500)) continue;
                    if (!isStructureClear(oWx, oWz, 150) || !isClearOfBuildings(oWx, oWz, 12) || !isClear(oWx, oWz, 16)) continue;
                    placeOutpost(oWx, oWz, oYaw, os.height - 0.22, axis * 97 + i * 7, k);
                    break;
                  }
                }
              }
            }
          }
        }
      }
    }

    // 1. Roadside Utility Poles, Power Lines, Road Warning Signs & Highway Ranch Fences (ALL TANGIBLE!)
    for (let axis = 0; axis < 2; axis++) {
      const minA = axis === 0 ? minWX : minWZ;
      const maxA = axis === 0 ? maxWX : maxWZ;
      const minAlong = axis === 0 ? minWZ : minWX;
      const maxAlong = axis === 0 ? maxWZ : maxWX;
      const iMin = Math.floor(minA / 768) - 1;
      const iMax = Math.ceil(maxA / 768) + 1;

      for (let i = iMin; i <= iMax; i++) {
        if (((i % 3) + 3) % 3 !== 0) continue; // asphalt highways only
        const kStart = Math.floor(minAlong / poleSpacing);
        const kEnd = Math.ceil(maxAlong / poleSpacing);
        let prevX = 0, prevY = 0, prevZ = 0, prevPerpX = 0, prevPerpZ = 0, hasPrev = false;

        for (let k = kStart; k <= kEnd; k++) {
          const u = k * poleSpacing;
          if (!this.roads.segmentExists(axis as 0 | 1, i, u)) {
            hasPrev = false;
            continue;
          }
          const c0 = this.roads.line(axis, i, u);
          const slope = this.roads.line(axis, i, u + 1) - c0;
          const invLen = 1 / Math.hypot(1, slope);
          const offset = 8.4;
          const wx = axis === 0 ? c0 + offset * invLen : u;
          const wz = axis === 0 ? u : c0 + offset * invLen;
          const smp = this.roads.sample(wx, wz, this.tmpSample);
          if (smp.asphalt < 2.2 || smp.dirt < 2.2 || !isClearOfBuildings(wx, wz, 1.5)) {
            hasPrev = false;
            continue;
          }
          // Exact highway-aligned yaw: local +Z runs along highway tangent, local +X (crossarm) is strictly perpendicular!
          const yaw = axis === 0 ? Math.atan(slope) : Math.PI / 2 - Math.atan(slope);
          const sx = wx - originX;
          const sz = wz - originZ;
          if (this.poleTransforms.length < maxPoles) {
            this.poleTransforms.push({ wx, wy: smp.height - 0.15, wz, yaw });
            markFootprint(wx, wz, 3.6);
            this.colliders.push({
              kind: 'cylinder',
              wx,
              wy: smp.height + 4.8,
              wz,
              yaw: 0,
              hx: 0.25,
              hy: 5.0,
              hz: 0.25,
              label: 'pole',
            });

            const px = Math.cos(yaw) * 1.1;
            const pz = -Math.sin(yaw) * 1.1;
            const armY = smp.height + 9.15;
            if (hasPrev) {
              pushLine(prevX - prevPerpX, prevY, prevZ - prevPerpZ, sx - px, armY, sz - pz);
              pushLine(prevX + prevPerpX, prevY, prevZ + prevPerpZ, sx + px, armY, sz + pz);
            }
            prevX = sx;
            prevY = armY;
            prevZ = sz;
            prevPerpX = px;
            prevPerpZ = pz;
            hasPrev = true;
          } else {
            hasPrev = false;
          }

          // Highway warning & regulatory signs on both verges facing oncoming traffic (NEVER blank, KNOCKABLE on impact!)
          if (k % 3 === 0) {
            const onRight = (k & 1) === 0;
            const sideSign = onRight ? -1 : 1;
            const signWx = axis === 0 ? c0 + sideSign * 6.4 * invLen : u;
            const signWz = axis === 0 ? u : c0 + sideSign * 6.4 * invLen;
            const ss = this.roads.sample(signWx, signWz, this.tmpSample);
            if (ss.asphalt > 1.5 && ss.dirt > 1.5 && isClearOfBuildings(signWx, signWz, 3.5)) {
              const flipFront = axis === 0 ? sideSign < 0 : sideSign > 0;
              const faceYaw = flipFront ? yaw + Math.PI : yaw;
              const isRect = hash(this.seed, axis * 53 + i, k, 611) < 0.36;
              const signKey = `${axis}:${i}:${k}`;
              const prevFall = this.knockedSigns.get(signKey);
              let wy = ss.height - 0.1;
              if (prevFall) {
                wy = this.roads.sample(signWx + prevFall.slideX, signWz + prevFall.slideZ, this.tmpSample2).height - 0.1;
              }
              if (isRect && nRectSign < this.rectSignPosts.instanceMatrix.count) {
                const variant = Math.floor(hash(this.seed, axis * 71 + i, k, 613) * 4) % 4;
                const instIdx = nRectSign++;
                const state = {
                  key: signKey,
                  kind: 'rect' as const,
                  idx: instIdx,
                  wx: signWx,
                  wy,
                  wz: signWz,
                  faceYaw,
                  knocked: !!prevFall,
                  settled: prevFall ? prevFall.settled : false,
                  fallDirX: prevFall?.fallDirX ?? 0,
                  fallDirZ: prevFall?.fallDirZ ?? 1,
                  pitch: prevFall?.pitch ?? 0,
                  pitchVel: prevFall?.pitchVel ?? 0,
                  restPitch: prevFall?.restPitch ?? 1.51,
                  slideX: prevFall?.slideX ?? 0,
                  slideZ: prevFall?.slideZ ?? 0,
                  slideVx: prevFall?.slideVx ?? 0,
                  slideVz: prevFall?.slideVz ?? 0,
                  saved: prevFall ?? null,
                };
                if (state.knocked && !state.settled) this.activeFallingSigns++;
                this.signInstances.push(state);
                const mat = prevFall
                  ? this.composeSignMatrix(state, originX, originZ)
                  : this.setYMatrix(signWx - originX, wy, signWz - originZ, faceYaw);
                this.rectSignPosts.setMatrixAt(instIdx, mat);
                this.rectSignFaces.setMatrixAt(instIdx, mat);
                this.rectSignIdxAttr.setX(instIdx, variant);
                markFootprint(signWx, signWz, 2.2);
              } else if (nDiamondSign < this.diamondSignPosts.instanceMatrix.count) {
                const variant = Math.floor(hash(this.seed, axis * 71 + i, k, 612) * 6) % 6;
                const instIdx = nDiamondSign++;
                const state = {
                  key: signKey,
                  kind: 'diamond' as const,
                  idx: instIdx,
                  wx: signWx,
                  wy,
                  wz: signWz,
                  faceYaw,
                  knocked: !!prevFall,
                  settled: prevFall ? prevFall.settled : false,
                  fallDirX: prevFall?.fallDirX ?? 0,
                  fallDirZ: prevFall?.fallDirZ ?? 1,
                  pitch: prevFall?.pitch ?? 0,
                  pitchVel: prevFall?.pitchVel ?? 0,
                  restPitch: prevFall?.restPitch ?? 1.51,
                  slideX: prevFall?.slideX ?? 0,
                  slideZ: prevFall?.slideZ ?? 0,
                  slideVx: prevFall?.slideVx ?? 0,
                  slideVz: prevFall?.slideVz ?? 0,
                  saved: prevFall ?? null,
                };
                if (state.knocked && !state.settled) this.activeFallingSigns++;
                this.signInstances.push(state);
                const mat = prevFall
                  ? this.composeSignMatrix(state, originX, originZ)
                  : this.setYMatrix(signWx - originX, wy, signWz - originZ, faceYaw);
                this.diamondSignPosts.setMatrixAt(instIdx, mat);
                this.diamondSignFaces.setMatrixAt(instIdx, mat);
                this.diamondSignIdxAttr.setX(instIdx, variant);
                markFootprint(signWx, signWz, 2.2);
              }
            }
          }

          // Neat Highway-Aligned Ranch Fence Runs (parallel to highway verge, cleanly clear of intersections, gas stations & outposts!)
          if (hash(this.seed, axis * 41 + i, k, 741) < 0.36 * dens) {
            const side = hash(this.seed, axis * 43 + i, k, 742) > 0.5 ? -1 : 1;
            const fenceOff = side * (side > 0 ? 12.6 : 10.8);
            const bays = 7 + Math.floor(hash(this.seed, axis * 47 + i, k, 743) * 6);
            const startU = u + 10;
            for (let b = 0; b < bays; b++) {
              const bu = startU + b * this.fenceSpan;
              if (!this.roads.segmentExists(axis as 0 | 1, i, bu)) break;
              const bc = this.roads.line(axis, i, bu);
              const bSlope = this.roads.line(axis, i, bu + 1) - bc;
              const bInv = 1 / Math.hypot(1, bSlope);
              const fx = axis === 0 ? bc + fenceOff * bInv : bu;
              const fz = axis === 0 ? bu : bc + fenceOff * bInv;
              const fYaw = axis === 0 ? Math.atan(bSlope) + Math.PI / 2 : -Math.atan(bSlope);
              tryPlaceFenceBay(fx, fz, fYaw, 9.2, 7.5);
            }
          }
        }
      }
    }

    // Helper: orient farmsteads cleanly toward the nearest road instead of spinning randomly!
    const roadFacingYaw = (wx: number, wz: number, jitter: number): number => {
      const sXp = this.roads.sample(wx + 24, wz, this.tmpSample);
      const dXp = Math.min(sXp.asphalt, sXp.dirt);
      const sXm = this.roads.sample(wx - 24, wz, this.tmpSample);
      const dXm = Math.min(sXm.asphalt, sXm.dirt);
      const sZp = this.roads.sample(wx, wz + 24, this.tmpSample);
      const dZp = Math.min(sZp.asphalt, sZp.dirt);
      const sZm = this.roads.sample(wx, wz - 24, this.tmpSample);
      const dZm = Math.min(sZm.asphalt, sZm.dirt);
      const gx = dXm - dXp;
      const gz = dZm - dZp;
      if (gx * gx + gz * gz < 4) return jitter * Math.PI * 2;
      return Math.atan2(gx, gz) + (jitter - 0.5) * 0.35;
    };

    // Helper: transform farmstead local (lx, ly, lz) -> world (wx, wy, wz) matching Object3D.rotation.y = yaw
    const placeFarmstead = (hx: number, hz: number, yaw: number, sc: number, phase: number, cx: number, cz: number) => {
      if (nFarm >= this.farmRotors.instanceMatrix.count) return;
      const s = this.roads.sample(hx, hz, this.tmpSample);
      if (s.asphalt < 26 || s.dirt < 20) return;
      if (!isStructureClear(hx, hz, 165) || !isClearOfBuildings(hx, hz, 18) || !isClear(hx, hz, 20)) return;
      const groundY = s.height - 0.28;
      const cs = Math.cos(yaw), sn = Math.sin(yaw);

      const farmMat = this.setYMatrix(hx - originX, groundY, hz - originZ, yaw, sc);
      for (let p = 0; p < this.farmParts.length; p++) {
        this.farmParts[p]!.setMatrixAt(nFarm, farmMat);
      }
      nFarm++;
      this.farmCenters.push({ wx: hx, wz: hz });
      this.structureCenters.push({ wx: hx, wz: hz });

      // Spinning 18-blade Windmill Rotor position (precompute local coords & yaw sin/cos for O(1) per-frame update!)
      const rwx = hx + (this.farmRotorOffset.x * cs + this.farmRotorOffset.z * sn) * sc;
      const rwy = groundY + this.farmRotorOffset.y * sc;
      const rwz = hz + (-this.farmRotorOffset.x * sn + this.farmRotorOffset.z * cs) * sc;
      const rYaw = yaw + this.farmRotorYaw;
      this.rotorOrigins.push({
        lx: rwx - originX,
        ly: rwy,
        lz: rwz - originZ,
        cosY: Math.cos(rYaw),
        sinY: Math.sin(rYaw),
        scale: sc,
        phase,
      });

      // Compound TANGIBLE Rapier3D colliders for Barn, Lean-To Shed, Connector, Silo, Windmill & Water Trough!
      for (let ci = 0; ci < this.farmColliderTemplates.length; ci++) {
        const c = this.farmColliderTemplates[ci]!;
        const cwx = hx + (c.lx * cs + c.lz * sn) * sc;
        const cwz = hz + (-c.lx * sn + c.lz * cs) * sc;
        const cyaw = yaw + c.ry;
        markBuildingBox(cwx, cwz, cyaw, c.hx * sc, c.hz * sc);
        this.colliders.push({
          kind: c.kind,
          wx: cwx,
          wy: groundY + c.ly * sc,
          wz: cwz,
          yaw: cyaw,
          hx: c.hx * sc,
          hy: c.hy * sc,
          hz: c.hz * sc,
          label: ci === 0 ? 'farm_barn' : ci === 3 ? 'farm_silo' : 'farm_part',
        });
      }
      // Clean cleared farmyard courtyard (keeps wheat/grass/sunflowers completely off barn doorway, silo apron & barrels!)
      markBuildingBox(hx + (0.6 * cs + 2.2 * sn) * sc, hz + (-0.6 * sn + 2.2 * cs) * sc, yaw, 10.6 * sc, 9.6 * sc);

      // Authentic Great Plains Windbreak Row of Lombardy Poplars (OBB + pole/tree verified!)
      const wbCount = 3 + Math.floor(hash(this.seed, cx, cz, 115) * 3); // 3..5 tall poplars
      const wbStep = 5.8;
      const wbStart = -((wbCount - 1) * wbStep) * 0.5;
      for (let pt = 0; pt < wbCount; pt++) {
        const lx = wbStart + pt * wbStep + (hash(this.seed, cx, cz, 120 + pt) - 0.5) * 1.1;
        const lz = -16.8 * sc + (hash(this.seed, cx, cz, 130 + pt) - 0.5) * 1.4;
        const twx = hx + (lx * cs + lz * sn);
        const twz = hz + (-lx * sn + lz * cs);
        tryPlacePoplar(twx, twz, cx * 19 + pt, cz * 23 + pt, 10.5, 2.2);
      }

      // Shade Oak near the farmyard side (strictly OBB + pole/tree verified!)
      const oakLx = 18.5 * sc, oakLz = 8.0 * sc;
      tryPlaceOakOrMeadow(hx + (oakLx * cs + oakLz * sn), hz + (-oakLx * sn + oakLz * cs), true, cx * 31, cz * 17, 11.0, 3.8);

      // Neat Farmyard Ranch Fence framing one side of the courtyard (OBB-verified!)
      const fSide = hash(this.seed, cx, cz, 141) > 0.5 ? 1 : -1;
      for (let k = 0; k < 5; k++) {
        const lx = fSide * 14.5 * sc;
        const lz = (-4.5 + k * this.fenceSpan) * sc;
        const fx = hx + (lx * cs + lz * sn);
        const fz = hz + (-lx * sn + lz * cs);
        tryPlaceFenceBay(fx, fz, yaw + Math.PI / 2, 10.0, 8.0);
      }
      markFootprint(hx, hz, 21.5 * sc);

      // Farmyard Rectangular Hay Bale stack + Poly Haven CC0 Barrels & Wooden Crates (ALL TANGIBLE!)
      const farmRectOffsets: [number, number, number][] = [
        [-7.2, 6.4, 0.2],
        [-5.8, 6.6, -0.15],
        [-6.5, 7.3, 0.45],
      ];
      for (let b = 0; b < farmRectOffsets.length; b++) {
        if (this.rectHayTransforms.length >= maxRectHay) break;
        const [lx, lz, lry] = farmRectOffsets[b]!;
        const bwx = hx + (lx * cs + lz * sn) * sc;
        const bwz = hz + (-lx * sn + lz * cs) * sc;
        const bs = this.roads.sample(bwx, bwz, this.tmpSample);
        if (bs.asphalt < 8 || bs.dirt < 6) continue;
        const byaw = yaw + lry;
        const bsc = 1.05;
        this.rectHayTransforms.push({ wx: bwx, wy: bs.height - 0.02, wz: bwz, yaw: byaw, sc: bsc });
        this.colliders.push({
          kind: 'box',
          wx: bwx,
          wy: bs.height + 0.27 * bsc,
          wz: bwz,
          yaw: byaw,
          hx: 0.56 * bsc,
          hy: 0.28 * bsc,
          hz: 0.25 * bsc,
          label: 'hay_rect',
        });
      }

      for (let p = 0; p < 3; p++) {
        if (this.barrelTransforms.length >= maxBarrels) break;
        const lx = 5.4 + p * 0.95, lz = 5.6 - p * 0.55;
        const bx = hx + (lx * cs + lz * sn) * sc;
        const bz = hz + (-lx * sn + lz * cs) * sc;
        const bs = this.roads.sample(bx, bz, this.tmpSample);
        const bsc = 0.95 + p * 0.07;
        this.barrelTransforms.push({ wx: bx, wy: bs.height, wz: bz, yaw: p * 1.3 + yaw, scale: bsc });
        this.colliders.push({
          kind: 'cylinder',
          wx: bx,
          wy: bs.height + 0.52 * bsc,
          wz: bz,
          yaw: 0,
          hx: 0.36 * bsc,
          hy: 0.54 * bsc,
          hz: 0.36 * bsc,
          label: 'barrel',
        });
      }
      for (let p = 0; p < 2; p++) {
        if (this.crateTransforms.length >= maxCrates) break;
        const lx = -6.8 - p * 1.35, lz = 3.85 + p * 0.9;
        const kx = hx + (lx * cs + lz * sn) * sc;
        const kz = hz + (-lx * sn + lz * cs) * sc;
        const ks = this.roads.sample(kx, kz, this.tmpSample);
        const ksc = 0.92 + p * 0.12;
        const kyaw = yaw + p * 0.65;
        this.crateTransforms.push({ wx: kx, wy: ks.height, wz: kz, yaw: kyaw, scale: ksc });
        this.colliders.push({
          kind: 'box',
          wx: kx,
          wy: ks.height + 0.52 * ksc,
          wz: kz,
          yaw: kyaw,
          hx: 0.54 * ksc,
          hy: 0.54 * ksc,
          hz: 0.54 * ksc,
          label: 'crate',
        });
      }
    };

    // 2A. Pass 1 — Place ALL Farmsteads first so trees, fences, bales & rocks cleanly respect farmyard footprints!
    for (let cz = centerZ - r; cz <= centerZ + r; cz++) {
      for (let cx = centerX - r; cx <= centerX + r; cx++) {
        const baseX = cx * CELL_SIZE;
        const baseZ = cz * CELL_SIZE;
        const cellRnd = hash(this.seed, cx, cz, 101);
        if (cellRnd > 0.76 && nFarm < this.farmRotors.instanceMatrix.count) {
          const hx = baseX + 28 + hash(this.seed, cx, cz, 102) * 72;
          const hz = baseZ + 28 + hash(this.seed, cx, cz, 103) * 72;
          const yaw = roadFacingYaw(hx, hz, hash(this.seed, cx, cz, 104));
          const sc = 0.94 + hash(this.seed, cx, cz, 105) * 0.14;
          const phase = hash(this.seed, cx, cz, 106) * 6.28;
          placeFarmstead(hx, hz, yaw, sc, phase, cx, cz);
        }
      }
    }

    // 2B. Pass 2 — Natural Lombardy Poplar Windbreaks, Oak Groves, Field Fences, Grouped Hay Bales & Boulder Clusters
    for (let cz = centerZ - r; cz <= centerZ + r; cz++) {
      for (let cx = centerX - r; cx <= centerX + r; cx++) {
        const baseX = cx * CELL_SIZE;
        const baseZ = cz * CELL_SIZE;

        // Lombardy Poplar Windbreak Rows (lombardy_poplar.glb) along field borders & road edges
        if (hash(this.seed, cx, cz, 205) < 0.42 * dens && this.poplarTransforms.length < maxPoplars) {
          const wx0 = baseX + 22 + hash(this.seed, cx, cz, 206) * (CELL_SIZE - 44);
          const wz0 = baseZ + 22 + hash(this.seed, cx, cz, 207) * (CELL_SIZE - 44);
          const s0 = this.roads.sample(wx0, wz0, this.tmpSample);
          const near = Math.min(s0.asphalt, s0.dirt);
          if (near >= 11.5 && near <= 52) {
            const alongX = hash(this.seed, cx, cz, 208) > 0.5;
            const rowCount = 3 + Math.floor(hash(this.seed, cx, cz, 209) * 3); // 3..5 tall poplars in a windbreak
            const step = 5.4 + hash(this.seed, cx, cz, 210) * 1.6;
            for (let p = 0; p < rowCount; p++) {
              const jitterN = (hash(this.seed, cx, cz, 211 + p) - 0.5) * 1.3;
              const px = alongX ? wx0 + p * step : wx0 + jitterN;
              const pz = alongX ? wz0 + jitterN : wz0 + p * step;
              tryPlacePoplar(px, pz, cx * 29 + p, cz * 31 + p, 10.5, 2.8);
            }
          }
        }

        // Natural Oak & Meadow Groves (clusters of 2-3 varied broadleaf trees + occasional lone landmark oaks)
        const groveSlots = Math.round(3 * dens);
        for (let t = 0; t < groveSlots; t++) {
          const rndT = hash(this.seed, cx, cz, 220 + t);
          if (rndT > 0.58) continue;
          const tx = baseX + 12 + hash(this.seed, cx, cz, 230 + t) * (CELL_SIZE - 24);
          const tz = baseZ + 12 + hash(this.seed, cx, cz, 240 + t) * (CELL_SIZE - 24);
          const s = this.roads.sample(tx, tz, this.tmpSample);
          const nearBorder = Math.min(s.asphalt, s.dirt);
          if (nearBorder < 10.5 || (nearBorder > 48 && rndT > 0.28)) continue;

          const isOak = hash(this.seed, cx, cz, 250 + t) > 0.44;
          const placedMain = tryPlaceOakOrMeadow(tx, tz, isOak, cx * 17 + t, cz * 13 + t, 10.5, 4.8);
          if (placedMain && hash(this.seed, cx, cz, 255 + t) < 0.55) {
            // Companion tree 7..11.5m away to form a natural small copse/grove
            const cAng = hash(this.seed, cx, cz, 265 + t) * Math.PI * 2;
            const cDist = 7.2 + hash(this.seed, cx, cz, 275 + t) * 4.2;
            const compOak = hash(this.seed, cx, cz, 285 + t) > 0.5;
            tryPlaceOakOrMeadow(
              tx + Math.cos(cAng) * cDist,
              tz + Math.sin(cAng) * cDist,
              compOak,
              cx * 41 + t,
              cz * 37 + t,
              10.0,
              4.4,
            );
          }
        }

        // Field-Border Ranch Fences (aligned cleanly along field perimeters, never overlapping barns/trees!)
        if (hash(this.seed, cx, cz, 300) < 0.32 * dens) {
          const fx = baseX + 16 + hash(this.seed, cx, cz, 301) * (CELL_SIZE - 44);
          const fz = baseZ + 16 + hash(this.seed, cx, cz, 302) * (CELL_SIZE - 44);
          const alongX = hash(this.seed, cx, cz, 303) > 0.5;
          const bayCount = 5 + Math.floor(hash(this.seed, cx, cz, 304) * 6);
          const yaw = alongX ? 0 : Math.PI / 2;
          for (let k = 0; k < bayCount; k++) {
            const px = alongX ? fx + k * this.fenceSpan : fx;
            const pz = alongX ? fz : fz + k * this.fenceSpan;
            tryPlaceFenceBay(px, pz, yaw, 9.0, 7.2);
          }
        }

        // Sculpted Round & Rectangular Hay Bales in Harvested Stubble Fields (natural pairs/triplets, ALL TANGIBLE!)
        const baleClusters = Math.round(3.5 * dens);
        for (let b = 0; b < baleClusters; b++) {
          const bx0 = baseX + 10 + hash(this.seed, cx, cz, 400 + b) * (CELL_SIZE - 20);
          const bz0 = baseZ + 10 + hash(this.seed, cx, cz, 420 + b) * (CELL_SIZE - 20);
          if (fieldAt(this.seed, bx0, bz0) !== 2) continue;

          const isRound = hash(this.seed, cx, cz, 430 + b) > 0.32;
          const groupN = 1 + Math.floor(hash(this.seed, cx, cz, 435 + b) * 3); // 1..3 bales grouped cleanly
          const lineAng = hash(this.seed, cx, cz, 455 + b) * Math.PI;

          for (let g = 0; g < groupN; g++) {
            const offD = g === 0 ? 0 : (isRound ? 2.6 + g * 1.9 : 1.5 + g * 1.2);
            const jitter = (hash(this.seed, cx, cz, 470 + b * 4 + g) - 0.5) * 1.1;
            const bx = bx0 + Math.cos(lineAng) * offD - Math.sin(lineAng) * jitter;
            const bz = bz0 + Math.sin(lineAng) * offD + Math.cos(lineAng) * jitter;
            if (fieldAt(this.seed, bx, bz) !== 2) continue;
            const s = this.roads.sample(bx, bz, this.tmpSample);
            if (s.asphalt < 9.0 || s.dirt < 8.0) continue;
            if (!isClearOfBuildings(bx, bz, 2.4) || !isClearOfFences(bx, bz, 2.2) || !isClear(bx, bz, 1.5)) continue;

            const byaw = lineAng + (hash(this.seed, cx, cz, 460 + b * 4 + g) - 0.5) * 0.5;
            if (isRound && this.roundHayTransforms.length < maxRoundHay) {
              const sc = 0.92 + hash(this.seed, cx, cz, 440 + b * 4 + g) * 0.22;
              this.roundHayTransforms.push({ wx: bx, wy: s.height - 0.04, wz: bz, yaw: byaw, sc });
              markFootprint(bx, bz, 1.15 * sc);
              this.colliders.push({
                kind: 'box',
                wx: bx,
                wy: s.height + 0.72 * sc,
                wz: bz,
                yaw: byaw,
                hx: 0.64 * sc,
                hy: 0.72 * sc,
                hz: 0.72 * sc,
                label: 'hay_round',
              });
            } else if (!isRound && this.rectHayTransforms.length < maxRectHay) {
              const sc = 0.96 + hash(this.seed, cx, cz, 445 + b * 4 + g) * 0.20;
              this.rectHayTransforms.push({ wx: bx, wy: s.height - 0.02, wz: bz, yaw: byaw, sc });
              markFootprint(bx, bz, 0.9 * sc);
              this.colliders.push({
                kind: 'box',
                wx: bx,
                wy: s.height + 0.27 * sc,
                wz: bz,
                yaw: byaw,
                hx: 0.56 * sc,
                hy: 0.28 * sc,
                hz: 0.25 * sc,
                label: 'hay_rect',
              });
            }
          }
        }

        // Natural Roadside & Field-Edge Boulder Clusters (never on roads or inside structures, ALL TANGIBLE!)
        const rockClusters = Math.round(2.5 * dens);
        for (let k = 0; k < rockClusters; k++) {
          if (nRock >= this.boulders.instanceMatrix.count) break;
          const rx0 = baseX + hash(this.seed, cx, cz, 500 + k) * CELL_SIZE;
          const rz0 = baseZ + hash(this.seed, cx, cz, 520 + k) * CELL_SIZE;
          const s0 = this.roads.sample(rx0, rz0, this.tmpSample);
          const near = Math.min(s0.asphalt, s0.dirt);
          if (near < 6.0 || near > 26) continue;
          const rockN = 1 + Math.floor(hash(this.seed, cx, cz, 535 + k) * 2.4);
          for (let rg = 0; rg < rockN; rg++) {
            if (nRock >= this.boulders.instanceMatrix.count) break;
            const ang = hash(this.seed, cx, cz, 545 + k * 4 + rg) * Math.PI * 2;
            const dist = rg === 0 ? 0 : 1.0 + hash(this.seed, cx, cz, 555 + k * 4 + rg) * 1.8;
            const rx = rx0 + Math.cos(ang) * dist;
            const rz = rz0 + Math.sin(ang) * dist;
            const s = this.roads.sample(rx, rz, this.tmpSample);
            if (Math.min(s.asphalt, s.dirt) < 5.5 || !isClearOfBuildings(rx, rz, 2.5) || !isClearOfFences(rx, rz, 2.0) || !isClear(rx, rz, 1.4)) continue;
            const sc = (rg === 0 ? 0.55 : 0.34) + hash(this.seed, cx, cz, 540 + k * 4 + rg) * 0.65;
            this.dummy.position.set(rx - originX, s.height - 0.12, rz - originZ);
            this.dummy.rotation.set(
              hash(this.seed, cx, cz, 560 + k * 4 + rg) * 0.4,
              hash(this.seed, cx, cz, 580 + k * 4 + rg) * 6.28,
              hash(this.seed, cx, cz, 590 + k * 4 + rg) * 0.4,
            );
            this.dummy.scale.set(sc * 1.2, sc * 0.72, sc);
            this.dummy.updateMatrix();
            this.boulders.setMatrixAt(nRock++, this.dummy.matrix);
            this.colliders.push({
              kind: 'cylinder',
              wx: rx,
              wy: s.height + 0.32 * sc,
              wz: rz,
              yaw: 0,
              hx: 0.68 * sc,
              hy: 0.46 * sc,
              hz: 0.68 * sc,
              label: 'boulder',
            });
          }
        }
      }
    }

    const commit = (m: THREE.InstancedMesh, count: number, allowVisible = true) => {
      m.count = count;
      m.visible = allowVisible && count > 0;
      if (count > 0) {
        m.instanceMatrix.needsUpdate = true;
        if (m.instanceColor) m.instanceColor.needsUpdate = true;
      }
    };

    for (let p = 0; p < this.farmParts.length; p++) commit(this.farmParts[p]!, nFarm);
    for (let p = 0; p < this.outpostParts.length; p++) commit(this.outpostParts[p]!, nOutpost);
    this.farmRotors.count = this.rotorOrigins.length;
    this.farmRotors.visible = this.rotorOrigins.length > 0;
    commit(this.boulders, nRock);
    commit(this.diamondSignPosts, nDiamondSign);
    commit(this.diamondSignFaces, nDiamondSign);
    if (nDiamondSign > 0) this.diamondSignIdxAttr.needsUpdate = true;
    commit(this.rectSignPosts, nRectSign);
    commit(this.rectSignFaces, nRectSign);
    if (nRectSign > 0) this.rectSignIdxAttr.needsUpdate = true;

    this.powerLines.visible = lineVert > 0;
    if (lineVert > 0) {
      (this.powerLineGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    }
    this.powerLineGeo.setDrawRange(0, lineVert);

    this.refreshDistanceBuckets(this.lastPlayerX, this.lastPlayerZ);
    this.collidersVersion++;
  }

  update(dt: number, worldX: number, worldZ: number, origin: { x: number; z: number }): void {
    this.lastPlayerX = worldX;
    this.lastPlayerZ = worldZ;
    const cx = Math.floor(worldX / CELL_SIZE);
    const cz = Math.floor(worldZ / CELL_SIZE);
    if (cx !== this.lastCellX || cz !== this.lastCellZ) {
      this.lastCellX = cx;
      this.lastCellZ = cz;
      this.rebuild(cx, cz, origin.x, origin.z);
    } else {
      // O(1) floating-origin shift via parent group translation (avoids full 49-cell rebuild & Rapier collider churn!)
      const ox = this.builtOriginX - origin.x;
      const oz = this.builtOriginZ - origin.z;
      if (this.group.position.x !== ox || this.group.position.z !== oz) {
        this.group.position.set(ox, 0, oz);
      }
      // Refresh shadow-range & LOD buckets only on quality switch, async GLTF load, or >=14m travel (~0.02ms)
      const bdx = worldX - this.lastBucketX;
      const bdz = worldZ - this.lastBucketZ;
      if (this.bucketsDirty || bdx * bdx + bdz * bdz >= 196) {
        this.refreshDistanceBuckets(worldX, worldZ);
      }
    }

    // Spin farmstead 18-blade lattice windmill rotors dynamically with WindSystem speed (direct mat4 write, zero Euler/Quat alloc!)
    const rotorCount = this.rotorOrigins.length;
    if (rotorCount > 0 && (dt > 0 || this.rotorsDirty)) {
      this.rotorsDirty = false;
      this.rotorAngle += dt * (0.9 + this.wind.ambientSpeed * 0.25);
      const arr = this.farmRotors.instanceMatrix.array as Float32Array;
      for (let i = 0; i < rotorCount; i++) {
        const b = this.rotorOrigins[i]!;
        const spin = -(this.rotorAngle + b.phase);
        const czS = Math.cos(spin);
        const szS = Math.sin(spin);
        const s = b.scale;
        const o = i * 16;
        // Exact YXZ rotation (rx=0, ry=yaw, rz=spin) * uniform scale s: Ry(yaw) * Rz(spin) * S(s)
        arr[o]      =  b.cosY * czS * s;
        arr[o + 1]  =  szS * s;
        arr[o + 2]  = -b.sinY * czS * s;
        arr[o + 3]  =  0;
        arr[o + 4]  = -b.cosY * szS * s;
        arr[o + 5]  =  czS * s;
        arr[o + 6]  =  b.sinY * szS * s;
        arr[o + 7]  =  0;
        arr[o + 8]  =  b.sinY * s;
        arr[o + 9]  =  0;
        arr[o + 10] =  b.cosY * s;
        arr[o + 11] =  0;
        arr[o + 12] =  b.lx;
        arr[o + 13] =  b.ly;
        arr[o + 14] =  b.lz;
        arr[o + 15] =  1;
      }
      this.farmRotors.instanceMatrix.needsUpdate = true;
    }
  }

  private sampleSignTerrainRest(
    s: { wx: number; wy: number; wz: number; fallDirX: number; fallDirZ: number; restPitch: number; slideX: number; slideZ: number },
  ): void {
    const bx = s.wx + s.slideX;
    const bz = s.wz + s.slideZ;
    const baseY = this.roads.sample(bx, bz, this.tmpSample).height;
    const tipY = this.roads.sample(bx + s.fallDirX * 2.4, bz + s.fallDirZ * 2.4, this.tmpSample2).height;
    const slopeAngle = THREE.MathUtils.clamp(Math.atan2(tipY - baseY, 2.4), -0.38, 0.38);
    s.wy = baseY - 0.1;
    // Match exact ground slope along the fall direction so fallen signs never float on downslopes or sink into upslopes!
    s.restPitch = THREE.MathUtils.clamp(Math.PI * 0.5 - 0.05 - slopeAngle, 1.15, 1.88);
  }

  private syncKnockedSignRecord(s: (typeof this.signInstances)[number]): void {
    let rec = s.saved;
    if (!rec) {
      rec = this.knockedSigns.get(s.key) ?? null;
      if (!rec) {
        // Bound knockedSigns cache to 512 entries (O(1) FIFO eviction of oldest entries for infinite-session safety)
        if (this.knockedSigns.size >= EnvironmentProps.MAX_KNOCKED_SIGNS) {
          const oldest = this.knockedSigns.keys().next().value;
          if (oldest !== undefined) this.knockedSigns.delete(oldest);
        }
        rec = {
          fallDirX: s.fallDirX,
          fallDirZ: s.fallDirZ,
          pitch: s.pitch,
          pitchVel: s.pitchVel,
          restPitch: s.restPitch,
          slideX: s.slideX,
          slideZ: s.slideZ,
          slideVx: s.slideVx,
          slideVz: s.slideVz,
          settled: s.settled,
        };
        this.knockedSigns.set(s.key, rec);
      }
      s.saved = rec;
    }
    rec.fallDirX = s.fallDirX;
    rec.fallDirZ = s.fallDirZ;
    rec.pitch = s.pitch;
    rec.pitchVel = s.pitchVel;
    rec.restPitch = s.restPitch;
    rec.slideX = s.slideX;
    rec.slideZ = s.slideZ;
    rec.slideVx = s.slideVx;
    rec.slideVz = s.slideVz;
    rec.settled = s.settled;
  }

  private composeSignMatrix(
    s: {
      wx: number;
      wy: number;
      wz: number;
      faceYaw: number;
      fallDirX: number;
      fallDirZ: number;
      pitch: number;
      slideX: number;
      slideZ: number;
    },
    originX: number,
    originZ: number,
  ): THREE.Matrix4 {
    // Rotate sign smoothly around horizontal hinge axis perpendicular to fallDir: axis = (fallDirZ, 0, -fallDirX)
    // Right-hand rule: rotating +Y by +pitch around (dz, 0, -dx) tilts the post top directly toward +(dx, 0, dz)!
    this.tmpAxis.set(s.fallDirZ, 0, -s.fallDirX);
    if (this.tmpAxis.lengthSq() < 1e-4) this.tmpAxis.set(1, 0, 0);
    else this.tmpAxis.normalize();
    this.tmpFallQuat.setFromAxisAngle(this.tmpAxis, s.pitch);
    this.tmpYawQuat.setFromAxisAngle(this.tmpUpAxis, s.faceYaw);
    this.tmpSignQuat.copy(this.tmpFallQuat).multiply(this.tmpYawQuat);
    // Lift base smoothly from embedded -0.10m upright to +0.05m above soil when flat so post & plate never z-fight or sink!
    const liftY = 0.15 * Math.sin(Math.min(Math.PI * 0.5, s.pitch));
    this.tmpPos3.set(s.wx + s.slideX - originX, s.wy + liftY, s.wz + s.slideZ - originZ);
    return this.tmpMat4.compose(this.tmpPos3, this.tmpSignQuat, this.tmpScale1);
  }

  /**
   * Detects pickup impacts against roadside signs and simulates realistic knock-down physics
   * (toppling away from bumper, brief skid & metallic bounce, settling flush on sloped terrain).
   */
  updateSignImpacts(
    dt: number,
    truckWx: number,
    truckWz: number,
    truckYaw: number,
    vx: number,
    vz: number,
    onSignHit?: (intensity: number) => void,
  ): void {
    const signs = this.signInstances;
    if (signs.length === 0) return;

    // Exact O(1) zero-allocation fast-path: if no sign is actively falling and the truck has not moved
    // close enough to reach the nearest upright sign (by triangle inequality), skip the loop completely!
    if (this.activeFallingSigns === 0 && this.signSafeRadius > 0) {
      const mdx = truckWx - this.signScanX;
      const mdz = truckWz - this.signScanZ;
      if (mdx * mdx + mdz * mdz < this.signSafeRadius * this.signSafeRadius) return;
    }

    const speed = Math.hypot(vx, vz);
    const cosT = Math.cos(truckYaw);
    const sinT = Math.sin(truckYaw);
    let diamondDirty = false;
    let rectDirty = false;
    let minUprightDistSq = Infinity;

    for (let i = 0; i < signs.length; i++) {
      const s = signs[i]!;
      let justKnocked = false;
      if (!s.knocked) {
        const dx = s.wx - truckWx;
        const dz = s.wz - truckWz;
        const d2 = dx * dx + dz * dz;
        if (d2 < minUprightDistSq) minUprightDistSq = d2;
        if (d2 < 16.0) {
          // Exact truck OBB check (pickup half-extents: 1.05m wide x 2.55m long + 0.16m post radius)
          const lx = dx * cosT - dz * sinT;
          const lz = dx * sinT + dz * cosT;
          if (Math.abs(lx) < 1.22 && Math.abs(lz) < 2.72) {
            s.knocked = true;
            s.settled = false;
            justKnocked = true;
            this.activeFallingSigns++;
            // Fall away along vehicle velocity (or outward from truck center if nudged very slowly)
            let dirX = speed > 1.2 ? vx / speed : dx;
            let dirZ = speed > 1.2 ? vz / speed : dz;
            const dLen = Math.hypot(dirX, dirZ);
            if (dLen > 1e-3) {
              dirX /= dLen;
              dirZ /= dLen;
            } else {
              dirX = sinT;
              dirZ = cosT;
            }
            s.fallDirX = dirX;
            s.fallDirZ = dirZ;
            s.pitch = 0.08;
            s.pitchVel = Math.min(11.5, 2.8 + speed * 0.46);
            // High-speed hits also shear & skid the detached sign slightly forward along the shoulder
            const skid = Math.max(0, speed - 5.5) * 0.34;
            s.slideVx = dirX * Math.min(6.5, skid);
            s.slideVz = dirZ * Math.min(6.5, skid);
            this.sampleSignTerrainRest(s);
            this.syncKnockedSignRecord(s);

            const intensity = THREE.MathUtils.clamp(0.22 + speed / 22.0, 0.22, 0.88);
            onSignHit?.(intensity);
          }
        }
      }

      if (s.knocked && !s.settled && (dt > 0 || justKnocked)) {
        if (dt > 0) {
          // Gravity torque accelerates toppling around the ground hinge onto the local terrain slope
          s.pitchVel += (6.5 + 14.5 * Math.sin(s.pitch)) * dt;
          s.pitch += s.pitchVel * dt;

          // Ground-slide friction on sheared signs (re-samples terrain height & slope as sign slides!)
          if (Math.abs(s.slideVx) > 0.02 || Math.abs(s.slideVz) > 0.02) {
            s.slideX += s.slideVx * dt;
            s.slideZ += s.slideVz * dt;
            const drag = Math.exp(-dt * 4.8);
            s.slideVx *= drag;
            s.slideVz *= drag;
            this.sampleSignTerrainRest(s);
          } else {
            s.slideVx = 0;
            s.slideVz = 0;
          }

          if (s.pitch >= s.restPitch) {
            s.pitch = s.restPitch;
            if (s.pitchVel > 2.2) {
              // One realistic small metallic rebound off the dirt shoulder
              s.pitchVel = -s.pitchVel * 0.22;
            } else {
              s.pitchVel = 0;
              if (Math.abs(s.slideVx) < 0.05 && Math.abs(s.slideVz) < 0.05) {
                s.settled = true;
                this.activeFallingSigns = Math.max(0, this.activeFallingSigns - 1);
              }
            }
          }

          // Update persisted fallen state in-place (zero allocation, survives cell rebuilds & floating-origin rebases!)
          this.syncKnockedSignRecord(s);
        }

        const mat = this.composeSignMatrix(s, this.builtOriginX, this.builtOriginZ);
        if (s.kind === 'rect') {
          this.rectSignPosts.setMatrixAt(s.idx, mat);
          this.rectSignFaces.setMatrixAt(s.idx, mat);
          rectDirty = true;
        } else {
          this.diamondSignPosts.setMatrixAt(s.idx, mat);
          this.diamondSignFaces.setMatrixAt(s.idx, mat);
          diamondDirty = true;
        }
      }
    }

    if (this.activeFallingSigns === 0) {
      this.signScanX = truckWx;
      this.signScanZ = truckWz;
      this.signSafeRadius = minUprightDistSq < Infinity ? Math.max(0, Math.sqrt(minUprightDistSq) - 4.5) : 1e6;
    } else {
      this.signSafeRadius = 0;
    }

    if (diamondDirty) {
      this.diamondSignPosts.instanceMatrix.needsUpdate = true;
      this.diamondSignFaces.instanceMatrix.needsUpdate = true;
    }
    if (rectDirty) {
      this.rectSignPosts.instanceMatrix.needsUpdate = true;
      this.rectSignFaces.instanceMatrix.needsUpdate = true;
    }
  }

  /** Debug/QA helper: lists active road signs and whether they have been knocked down. */
  public getSignStates(): readonly { wx: number; wz: number; knocked: boolean; pitch: number; kind: string }[] {
    return this.signInstances;
  }
}
