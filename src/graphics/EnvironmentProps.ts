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
 * Integrates ALL sculpted procedural models from modelli/ plus Poly Haven CC0 glTF props,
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
  private readonly farmRotors: THREE.InstancedMesh;
  private readonly farmRotorOffset: THREE.Vector3;
  private readonly farmRotorYaw: number;
  private readonly farmColliderTemplates: SolidColliderTemplate[];

  // Rare Roadside Emporium & Wooden Water Tower (MODELLO_EMPORIO_E_TORRE_ACQUA.html)
  private readonly outpostParts: THREE.InstancedMesh[] = [];
  private readonly outpostColliderTemplates: SolidColliderTemplate[];

  // Sculpted Deciduous Trees (MODELLO_QUERCIA.html — Quercia + Meadow variants)
  private readonly oakWood: THREE.InstancedMesh;
  private readonly oakCore: THREE.InstancedMesh;
  private readonly oakFoliage: THREE.InstancedMesh;
  private readonly oakTrunkR: number;
  private readonly meadowWood: THREE.InstancedMesh;
  private readonly meadowCore: THREE.InstancedMesh;
  private readonly meadowFoliage: THREE.InstancedMesh;
  private readonly meadowTrunkR: number;

  // Sculpted Ranch Fence Bays (MODELLO_STACCIONATA.html — 2.50m modular bays)
  private readonly fenceSpan: number;
  private readonly fenceWood: THREE.InstancedMesh;
  private readonly fenceSteel: THREE.InstancedMesh;

  // Sculpted Round & Rectangular Hay Bales (MODELLO_BALLA_FIENO.html)
  private readonly roundHayCore: THREE.InstancedMesh;
  private readonly roundHayTwine: THREE.InstancedMesh;
  private readonly roundHayTufts: THREE.InstancedMesh;
  private readonly rectHayCore: THREE.InstancedMesh;
  private readonly rectHayTwine: THREE.InstancedMesh;
  private readonly rectHayTufts: THREE.InstancedMesh;

  // Highway & Prairie Props + Poly Haven CC0 glTF Barrels & Crates
  private readonly poles: THREE.InstancedMesh;
  private readonly boulders: THREE.InstancedMesh;
  private readonly diamondSignPosts: THREE.InstancedMesh;
  private readonly diamondSignFaces: THREE.InstancedMesh;
  private readonly diamondSignIdxAttr: THREE.InstancedBufferAttribute;
  private readonly rectSignPosts: THREE.InstancedMesh;
  private readonly rectSignFaces: THREE.InstancedMesh;
  private readonly rectSignIdxAttr: THREE.InstancedBufferAttribute;
  private barrelMesh: THREE.InstancedMesh | null = null;
  private crateMesh: THREE.InstancedMesh | null = null;

  // Sagging catenary power lines
  private readonly powerLineGeo: THREE.BufferGeometry;
  private readonly powerLinePos: Float32Array;
  private readonly powerLines: THREE.LineSegments;

  // Dynamic windmill rotor transforms & external glTF transforms
  private readonly rotorOrigins: { lx: number; ly: number; lz: number; cosY: number; sinY: number; scale: number; phase: number }[] = [];
  private barrelTransforms: { wx: number; wy: number; wz: number; yaw: number; scale: number }[] = [];
  private crateTransforms: { wx: number; wy: number; wz: number; yaw: number; scale: number }[] = [];

  private lastCellX = Infinity;
  private lastCellZ = Infinity;
  private builtOriginX = 0;
  private builtOriginZ = 0;
  private propRadius = 3;
  private propDensity = 0.85;
  private qualityLevel = 2;
  private rotorAngle = 0;

  private readonly dummy = new THREE.Object3D();
  private readonly tmpMat4 = new THREE.Matrix4();
  private readonly tmpCol = new THREE.Color();
  private readonly tmpSample = { height: 0, asphalt: 40, dirt: 40 };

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
            float hFlex = clamp((transformed.y - 2.1) / 6.5, 0.0, 1.0);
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
    }
    this.farmRotors = makeInst(farm.rotorGeo, farm.rotorMat, 40, true, true);
    this.farmRotors.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    // 1B. Rare Roadside Steppe Emporium & Wooden Water Tower (MODELLO_EMPORIO_E_TORRE_ACQUA.html)
    const outpost = buildOutpostAssets(wrapFog);
    this.outpostColliderTemplates = outpost.colliders;
    for (const part of outpost.parts) {
      this.outpostParts.push(makeInst(part.geo, part.mat, 16, part.castShadow, true));
    }

    // 2. Monumental Oak & Meadow Broadleaf Trees (MODELLO_QUERCIA.html)
    const oakAssets = buildOakTreeAssets(wrapFog, wrapWindCanopy);
    this.oakTrunkR = oakAssets.quercia.trunkRadius;
    this.meadowTrunkR = oakAssets.meadow.trunkRadius;
    this.oakWood = makeInst(oakAssets.quercia.woodGeo, oakAssets.barkMat, 180, true, true);
    this.oakCore = makeInst(oakAssets.quercia.coreGeo, oakAssets.innerCanopyMat, 180, true, true);
    this.oakFoliage = makeInst(oakAssets.quercia.foliageGeo, oakAssets.foliageMat, 180, false, true);
    this.meadowWood = makeInst(oakAssets.meadow.woodGeo, oakAssets.barkMat, 180, true, true);
    this.meadowCore = makeInst(oakAssets.meadow.coreGeo, oakAssets.innerCanopyMat, 180, true, true);
    this.meadowFoliage = makeInst(oakAssets.meadow.foliageGeo, oakAssets.foliageMat, 180, false, true);

    // 3. Sculpted Wooden Ranch Fences (MODELLO_STACCIONATA.html)
    const fenceAssets = buildFenceAssets(wrapFog);
    this.fenceSpan = fenceAssets.span;
    this.fenceWood = makeInst(fenceAssets.woodGeo, fenceAssets.oakMat, 1400, true, true);
    this.fenceSteel = makeInst(fenceAssets.steelGeo, fenceAssets.steelMat, 1400, false, true);

    // 4. Sculpted Round & Rectangular Hay Bales (MODELLO_BALLA_FIENO.html)
    const hayAssets = buildHayBaleAssets(wrapFog);
    this.roundHayCore = makeInst(hayAssets.roundCoreGeo, hayAssets.roundCoreMats, 220, true, true);
    this.roundHayTwine = makeInst(hayAssets.roundTwineGeo, hayAssets.twineMat, 220, false, true);
    this.roundHayTufts = makeInst(hayAssets.roundTuftGeo, hayAssets.tuftMat, 220, false, true);
    this.rectHayCore = makeInst(hayAssets.rectCoreGeo, hayAssets.rectCoreMat, 200, true, true);
    this.rectHayTwine = makeInst(hayAssets.rectTwineGeo, hayAssets.twineMat, 200, false, true);
    this.rectHayTufts = makeInst(hayAssets.rectTuftGeo, hayAssets.tuftMat, 200, false, true);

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

    // Small low boulders & thin 4cm sign posts skip shadow-map pass (saves shadow draw calls!)
    this.poles = makeInst(this.buildUtilityPoleGeo(), poleWoodMat, 320, true, true);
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

    // Async load Poly Haven CC0 glTF 3D props (Barrel_01 & wooden_crate_01)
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
          if (g.index) {
            geos.push(g.toNonIndexed());
            g.dispose();
          } else {
            geos.push(g);
          }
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

    const [barrelGltf, crateGltf] = await Promise.all([
      loadGLTFModel(`${import.meta.env.BASE_URL}assets/models/barrel/Barrel_01_1k.gltf`),
      loadGLTFModel(`${import.meta.env.BASE_URL}assets/models/crate/wooden_crate_01_1k.gltf`),
    ]);

    if (barrelGltf) {
      const built = extractMerged(barrelGltf.scene, 1.15);
      if (built) {
        this.barrelMesh = new THREE.InstancedMesh(built.geometry, built.material, 140);
        this.barrelMesh.castShadow = true;
        this.barrelMesh.receiveShadow = true;
        this.barrelMesh.frustumCulled = false;
        this.group.add(this.barrelMesh);
        this.applyExternalTransforms(this.builtOriginX, this.builtOriginZ);
      }
    }
    if (crateGltf) {
      const built = extractMerged(crateGltf.scene, 1.15);
      if (built) {
        this.crateMesh = new THREE.InstancedMesh(built.geometry, built.material, 100);
        this.crateMesh.castShadow = true;
        this.crateMesh.receiveShadow = true;
        this.crateMesh.frustumCulled = false;
        this.group.add(this.crateMesh);
        this.applyExternalTransforms(this.builtOriginX, this.builtOriginZ);
      }
    }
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

  private applyExternalTransforms(originX: number, originZ: number): void {
    if (this.barrelMesh) {
      let c = 0;
      for (const t of this.barrelTransforms) {
        if (c >= this.barrelMesh.instanceMatrix.count) break;
        this.barrelMesh.setMatrixAt(c++, this.setYMatrix(t.wx - originX, t.wy, t.wz - originZ, t.yaw, t.scale));
      }
      this.barrelMesh.count = c;
      this.barrelMesh.visible = c > 0;
      this.barrelMesh.instanceMatrix.needsUpdate = true;
    }
    if (this.crateMesh) {
      let c = 0;
      for (const t of this.crateTransforms) {
        if (c >= this.crateMesh.instanceMatrix.count) break;
        this.crateMesh.setMatrixAt(c++, this.setYMatrix(t.wx - originX, t.wy, t.wz - originZ, t.yaw, t.scale));
      }
      this.crateMesh.count = c;
      this.crateMesh.visible = c > 0;
      this.crateMesh.instanceMatrix.needsUpdate = true;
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
    // Scale micro-detail visibility cleanly per quality tier without touching gameplay/colliders or recompiling shadows
    this.fenceSteel.visible = profile.level >= 1 && this.fenceSteel.count > 0;
    this.roundHayTufts.visible = profile.level >= 1 && this.roundHayTufts.count > 0;
    this.rectHayTufts.visible = profile.level >= 1 && this.rectHayTufts.count > 0;
    // Keep oakWood + oakCore casting crisp canopy shadows across ALL tiers (avoids alpha-cutout shadow recompile & hitch!)
    if (changedGrid) this.lastCellX = Infinity;
  }

  private rebuild(centerX: number, centerZ: number, originX: number, originZ: number): void {
    let nFarm = 0, nOutpost = 0, nOak = 0, nMeadow = 0, nFence = 0, nFenceSteel = 0;
    let nPole = 0, nRoundHay = 0, nRoundHayDetail = 0, nRectHay = 0, nRectHayDetail = 0, nRock = 0, nDiamondSign = 0, nRectSign = 0;
    let lineVert = 0;
    this.rotorOrigins.length = 0;
    this.barrelTransforms.length = 0;
    this.crateTransforms.length = 0;
    this.colliders.length = 0;
    this.builtOriginX = originX;
    this.builtOriginZ = originZ;
    this.group.position.set(0, 0, 0);

    const r = this.propRadius;
    const dens = this.propDensity;
    // Micro-detail radius around cell center: 165m covers >=74m around the player anywhere inside the 128m cell
    // while eliminating ~75-85% of sub-pixel 1cm bolts, 6mm twine & 4mm straw tufts at 165-450m!
    const centerWX = (centerX + 0.5) * CELL_SIZE;
    const centerWZ = (centerZ + 0.5) * CELL_SIZE;
    const microDetailR2 = 165 * 165;

    // 1. Roadside Utility Poles, Power Lines & Road Warning Signs (ALL TANGIBLE!)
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
          const c0 = this.roads.line(axis, i, u);
          const slope = this.roads.line(axis, i, u + 1) - c0;
          const invLen = 1 / Math.hypot(1, slope);
          const offset = 8.4;
          const wx = axis === 0 ? c0 + offset * invLen : u;
          const wz = axis === 0 ? u : c0 + offset * invLen;
          const smp = this.roads.sample(wx, wz, this.tmpSample);
          if (smp.asphalt < 2.2 || smp.dirt < 2.2) {
            hasPrev = false;
            continue;
          }
          const yaw = axis === 0 ? Math.atan(slope) : Math.atan(slope) + Math.PI / 2;
          const sx = wx - originX;
          const sz = wz - originZ;
          if (nPole < this.poles.instanceMatrix.count) {
            this.poles.setMatrixAt(nPole++, this.setYMatrix(sx, smp.height - 0.15, sz, yaw));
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
          }

          const px = Math.cos(yaw) * 1.1;
          const pz = -Math.sin(yaw) * 1.1;
          if (hasPrev) {
            pushLine(prevX - prevPerpX, prevY, prevZ - prevPerpZ, sx - px, smp.height + 9.2, sz - pz);
            pushLine(prevX + prevPerpX, prevY, prevZ + prevPerpZ, sx + px, smp.height + 9.2, sz + pz);
          }
          prevX = sx;
          prevY = smp.height + 9.2;
          prevZ = sz;
          prevPerpX = px;
          prevPerpZ = pz;
          hasPrev = true;

          // Highway warning & regulatory signs on both verges facing oncoming traffic (NEVER blank, ALL TANGIBLE!)
          if (k % 3 === 0) {
            const onRight = (k & 1) === 0;
            const sideSign = onRight ? -1 : 1;
            const signWx = axis === 0 ? c0 + sideSign * 6.4 * invLen : u;
            const signWz = axis === 0 ? u : c0 + sideSign * 6.4 * invLen;
            const ss = this.roads.sample(signWx, signWz, this.tmpSample);
            if (ss.asphalt > 1.5 && ss.dirt > 1.5) {
              // Orient +Z front graphic plate cleanly toward oncoming drivers on both N-S and E-W highways!
              const flipFront = axis === 0 ? sideSign < 0 : sideSign > 0;
              const faceYaw = flipFront ? yaw + Math.PI : yaw;
              const isRect = hash(this.seed, axis * 53 + i, k, 611) < 0.36;
              const mat = this.setYMatrix(signWx - originX, ss.height - 0.1, signWz - originZ, faceYaw);
              if (isRect && nRectSign < this.rectSignPosts.instanceMatrix.count) {
                const variant = Math.floor(hash(this.seed, axis * 71 + i, k, 613) * 4) % 4;
                this.rectSignPosts.setMatrixAt(nRectSign, mat);
                this.rectSignFaces.setMatrixAt(nRectSign, mat);
                this.rectSignIdxAttr.setX(nRectSign, variant);
                nRectSign++;
                this.colliders.push({
                  kind: 'cylinder',
                  wx: signWx,
                  wy: ss.height + 1.35,
                  wz: signWz,
                  yaw: 0,
                  hx: 0.18,
                  hy: 1.45,
                  hz: 0.18,
                  label: 'sign',
                });
              } else if (nDiamondSign < this.diamondSignPosts.instanceMatrix.count) {
                const variant = Math.floor(hash(this.seed, axis * 71 + i, k, 612) * 6) % 6;
                this.diamondSignPosts.setMatrixAt(nDiamondSign, mat);
                this.diamondSignFaces.setMatrixAt(nDiamondSign, mat);
                this.diamondSignIdxAttr.setX(nDiamondSign, variant);
                nDiamondSign++;
                this.colliders.push({
                  kind: 'cylinder',
                  wx: signWx,
                  wy: ss.height + 1.35,
                  wz: signWz,
                  yaw: 0,
                  hx: 0.18,
                  hy: 1.45,
                  hz: 0.18,
                  label: 'sign',
                });
              }
            }
          }

          // Rare Roadside Steppe Emporium & Water Tower (ONLY along asphalt road edges, uncommon ~every 1.5-2.5km!)
          if (k % 9 === 3 && nOutpost < (this.outpostParts[0]?.instanceMatrix.count ?? 0)) {
            const rndO = hash(this.seed, axis * 31 + i, k, 717);
            if (rndO < 0.34) {
              const side = hash(this.seed, axis * 19 + i, k, 718) > 0.5 ? 1 : -1;
              const offRoad = side * 17.5;
              const oWx = axis === 0 ? c0 + offRoad * invLen : u;
              const oWz = axis === 0 ? u : c0 + offRoad * invLen;
              const os = this.roads.sample(oWx, oWz, this.tmpSample);
              // Strictly clear of highway pavement & intersecting dirt roads
              if (os.asphalt > 10.5 && os.dirt > 13.0) {
                // Orient local +Z (front veranda & "OUTPOST 04" sign) cleanly facing the highway!
                const roadDirX = axis === 0 ? -side * invLen : 0;
                const roadDirZ = axis === 0 ? 0 : -side * invLen;
                const oYaw = Math.atan2(roadDirX, roadDirZ);
                const groundY = os.height - 0.22;
                const cs = Math.cos(oYaw), sn = Math.sin(oYaw);

                const mat = this.setYMatrix(oWx - originX, groundY, oWz - originZ, oYaw);
                for (let p = 0; p < this.outpostParts.length; p++) {
                  this.outpostParts[p]!.setMatrixAt(nOutpost, mat);
                }
                nOutpost++;

                for (let ci = 0; ci < this.outpostColliderTemplates.length; ci++) {
                  const c = this.outpostColliderTemplates[ci]!;
                  this.colliders.push({
                    kind: c.kind,
                    wx: oWx + (c.lx * cs + c.lz * sn),
                    wy: groundY + c.ly,
                    wz: oWz + (-c.lx * sn + c.lz * cs),
                    yaw: oYaw + c.ry,
                    hx: c.hx,
                    hy: c.hy,
                    hz: c.hz,
                    label: ci === 0 ? 'outpost_main' : ci === 3 ? 'outpost_tower' : 'outpost_part',
                  });
                }
              }
            }
          }
        }
      }
    }

    // Helper: transform farmstead local (lx, ly, lz) -> world (wx, wy, wz) matching Object3D.rotation.y = yaw
    const placeFarmstead = (hx: number, hz: number, yaw: number, sc: number, phase: number) => {
      if (nFarm >= this.farmRotors.instanceMatrix.count) return;
      const s = this.roads.sample(hx, hz, this.tmpSample);
      if (s.asphalt < 21 || s.dirt < 17) return;
      const groundY = s.height - 0.28;
      const cs = Math.cos(yaw), sn = Math.sin(yaw);

      const farmMat = this.setYMatrix(hx - originX, groundY, hz - originZ, yaw, sc);
      for (let p = 0; p < this.farmParts.length; p++) {
        this.farmParts[p]!.setMatrixAt(nFarm, farmMat);
      }
      nFarm++;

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
        this.colliders.push({
          kind: c.kind,
          wx: hx + (c.lx * cs + c.lz * sn) * sc,
          wy: groundY + c.ly * sc,
          wz: hz + (-c.lx * sn + c.lz * cs) * sc,
          yaw: yaw + c.ry,
          hx: c.hx * sc,
          hy: c.hy * sc,
          hz: c.hz * sc,
          label: ci === 0 ? 'farm_barn' : ci === 3 ? 'farm_silo' : 'farm_part',
        });
      }

      // Farmyard Rectangular Hay Bale stack + Poly Haven CC0 Barrels & Wooden Crates (ALL TANGIBLE!)
      const farmRectOffsets: [number, number, number][] = [
        [-7.2, 6.4, 0.2],
        [-5.8, 6.6, -0.15],
        [-6.5, 7.3, 0.45],
      ];
      for (let b = 0; b < farmRectOffsets.length; b++) {
        if (nRectHay >= this.rectHayCore.instanceMatrix.count) break;
        const [lx, lz, lry] = farmRectOffsets[b]!;
        const bwx = hx + (lx * cs + lz * sn) * sc;
        const bwz = hz + (-lx * sn + lz * cs) * sc;
        const bs = this.roads.sample(bwx, bwz, this.tmpSample);
        if (bs.asphalt < 8 || bs.dirt < 6) continue;
        const byaw = yaw + lry;
        const bsc = 1.05;
        const bMat = this.setYMatrix(bwx - originX, bs.height - 0.02, bwz - originZ, byaw, bsc);
        this.rectHayCore.setMatrixAt(nRectHay, bMat);
        nRectHay++;
        const dxB = bwx - centerWX, dzB = bwz - centerWZ;
        if (dxB * dxB + dzB * dzB <= microDetailR2 && nRectHayDetail < this.rectHayTwine.instanceMatrix.count) {
          this.rectHayTwine.setMatrixAt(nRectHayDetail, bMat);
          this.rectHayTufts.setMatrixAt(nRectHayDetail, bMat);
          nRectHayDetail++;
        }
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
        const lx = -6.8 - p * 1.35, lz = 3.2 + p * 0.9;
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

    // 2. Deterministic Per-Cell Rural Landmarks, Sculpted Oaks, Ranch Fences, Round & Rect Hay Bales & Boulders
    for (let cz = centerZ - r; cz <= centerZ + r; cz++) {
      for (let cx = centerX - r; cx <= centerX + r; cx++) {
        const baseX = cx * CELL_SIZE;
        const baseZ = cz * CELL_SIZE;
        const cellRnd = hash(this.seed, cx, cz, 101);

        // Complete American Farmstead (MODELLO_FATTORIA.html)
        if (cellRnd > 0.81 && nFarm < this.farmRotors.instanceMatrix.count) {
          const hx = baseX + 26 + hash(this.seed, cx, cz, 102) * 76;
          const hz = baseZ + 26 + hash(this.seed, cx, cz, 103) * 76;
          const yaw = hash(this.seed, cx, cz, 104) * Math.PI * 2;
          const sc = 0.95 + hash(this.seed, cx, cz, 105) * 0.14;
          const phase = hash(this.seed, cx, cz, 106) * 6.28;
          placeFarmstead(hx, hz, yaw, sc, phase);
        }

        // Sculpted Deciduous Oak & Meadow Trees (MODELLO_QUERCIA.html — TANGIBLE trunks!)
        const treeSlots = Math.round(4 * dens);
        for (let t = 0; t < treeSlots; t++) {
          const rndT = hash(this.seed, cx, cz, 200 + t);
          if (rndT > 0.58) continue;
          const tx = baseX + hash(this.seed, cx, cz, 220 + t) * CELL_SIZE;
          const tz = baseZ + hash(this.seed, cx, cz, 240 + t) * CELL_SIZE;
          const s = this.roads.sample(tx, tz, this.tmpSample);
          const nearBorder = Math.min(s.asphalt, s.dirt);
          if (nearBorder < 9.5 || (nearBorder > 42 && rndT > 0.24)) continue;

          const isOak = hash(this.seed, cx, cz, 250 + t) > 0.45;
          const sc = 0.78 + hash(this.seed, cx, cz, 260 + t) * 0.56;
          const sy = sc * (0.92 + hash(this.seed, cx, cz, 290 + t) * 0.22);
          const yaw = hash(this.seed, cx, cz, 280 + t) * Math.PI * 2;

          const treeMat = this.setYMatrix(tx - originX, s.height - 0.18, tz - originZ, yaw, sc, sy, sc);

          const hueShift = hash(this.seed, cx, cz, 295 + t);
          this.tmpCol.setRGB(0.86 + hueShift * 0.24, 0.90 + (1 - hueShift) * 0.16, 0.78);

          if (isOak && nOak < this.oakWood.instanceMatrix.count) {
            this.oakWood.setMatrixAt(nOak, treeMat);
            this.oakCore.setMatrixAt(nOak, treeMat);
            this.oakFoliage.setMatrixAt(nOak, treeMat);
            this.oakFoliage.setColorAt(nOak, this.tmpCol);
            nOak++;
            this.colliders.push({
              kind: 'cylinder',
              wx: tx,
              wy: s.height + 2.3 * sy,
              wz: tz,
              yaw: 0,
              hx: Math.max(0.36, this.oakTrunkR * sc),
              hy: 2.5 * sy,
              hz: Math.max(0.36, this.oakTrunkR * sc),
              label: 'oak',
            });
          } else if (!isOak && nMeadow < this.meadowWood.instanceMatrix.count) {
            this.meadowWood.setMatrixAt(nMeadow, treeMat);
            this.meadowCore.setMatrixAt(nMeadow, treeMat);
            this.meadowFoliage.setMatrixAt(nMeadow, treeMat);
            this.meadowFoliage.setColorAt(nMeadow, this.tmpCol);
            nMeadow++;
            this.colliders.push({
              kind: 'cylinder',
              wx: tx,
              wy: s.height + 2.2 * sy,
              wz: tz,
              yaw: 0,
              hx: Math.max(0.32, this.meadowTrunkR * sc),
              hy: 2.4 * sy,
              hz: Math.max(0.32, this.meadowTrunkR * sc),
              label: 'meadow',
            });
          }
        }

        // Sculpted Wooden Ranch Fence Runs (MODELLO_STACCIONATA.html — 2.50m bays, ALL TANGIBLE!)
        if (hash(this.seed, cx, cz, 300) < 0.56 * dens) {
          const fx = baseX + hash(this.seed, cx, cz, 301) * (CELL_SIZE - 36);
          const fz = baseZ + hash(this.seed, cx, cz, 302) * (CELL_SIZE - 36);
          const alongX = hash(this.seed, cx, cz, 303) > 0.5;
          const bayCount = 6 + Math.floor(hash(this.seed, cx, cz, 304) * 7); // 15m..30m ranch fence lines
          const yaw = alongX ? 0 : Math.PI / 2;

          const fMat = this.setYMatrix(0, 0, 0, yaw);
          const fElems = fMat.elements;
          for (let k = 0; k < bayCount; k++) {
            if (nFence >= this.fenceWood.instanceMatrix.count) break;
            const px = alongX ? fx + k * this.fenceSpan : fx;
            const pz = alongX ? fz : fz + k * this.fenceSpan;
            const s = this.roads.sample(px, pz, this.tmpSample);
            if (s.asphalt < 6.5 || s.dirt < 5.2) continue;

            fElems[12] = px - originX;
            fElems[13] = s.height - 0.05;
            fElems[14] = pz - originZ;
            this.fenceWood.setMatrixAt(nFence, fMat);
            nFence++;
            const dxF = px - centerWX, dzF = pz - centerWZ;
            if (dxF * dxF + dzF * dzF <= microDetailR2 && nFenceSteel < this.fenceSteel.instanceMatrix.count) {
              this.fenceSteel.setMatrixAt(nFenceSteel++, fMat);
            }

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
          }
        }

        // Sculpted Round & Rectangular Hay Bales in Stubble Fields (MODELLO_BALLA_FIENO.html — ALL TANGIBLE!)
        const baleSlots = Math.round(5 * dens);
        for (let b = 0; b < baleSlots; b++) {
          const bx = baseX + hash(this.seed, cx, cz, 400 + b) * CELL_SIZE;
          const bz = baseZ + hash(this.seed, cx, cz, 420 + b) * CELL_SIZE;
          if (fieldAt(this.seed, bx, bz) !== 2) continue;
          const s = this.roads.sample(bx, bz, this.tmpSample);
          if (s.asphalt < 8.5 || s.dirt < 7.5) continue;

          const isRound = hash(this.seed, cx, cz, 430 + b) > 0.34;
          const byaw = hash(this.seed, cx, cz, 460 + b) * Math.PI;

          if (isRound && nRoundHay < this.roundHayCore.instanceMatrix.count) {
            const sc = 0.92 + hash(this.seed, cx, cz, 440 + b) * 0.24;
            const rMat = this.setYMatrix(bx - originX, s.height - 0.04, bz - originZ, byaw, sc);
            this.roundHayCore.setMatrixAt(nRoundHay, rMat);
            nRoundHay++;
            const dxH = bx - centerWX, dzH = bz - centerWZ;
            if (dxH * dxH + dzH * dzH <= microDetailR2 && nRoundHayDetail < this.roundHayTwine.instanceMatrix.count) {
              this.roundHayTwine.setMatrixAt(nRoundHayDetail, rMat);
              this.roundHayTufts.setMatrixAt(nRoundHayDetail, rMat);
              nRoundHayDetail++;
            }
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
          } else if (!isRound && nRectHay < this.rectHayCore.instanceMatrix.count) {
            const sc = 0.96 + hash(this.seed, cx, cz, 445 + b) * 0.20;
            const rMat = this.setYMatrix(bx - originX, s.height - 0.02, bz - originZ, byaw, sc);
            this.rectHayCore.setMatrixAt(nRectHay, rMat);
            nRectHay++;
            const dxH = bx - centerWX, dzH = bz - centerWZ;
            if (dxH * dxH + dzH * dzH <= microDetailR2 && nRectHayDetail < this.rectHayTwine.instanceMatrix.count) {
              this.rectHayTwine.setMatrixAt(nRectHayDetail, rMat);
              this.rectHayTufts.setMatrixAt(nRectHayDetail, rMat);
              nRectHayDetail++;
            }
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

        // Scattered Roadside & Field Edge Boulders (TANGIBLE!)
        const rockSlots = Math.round(5 * dens);
        for (let k = 0; k < rockSlots; k++) {
          if (nRock >= this.boulders.instanceMatrix.count) break;
          const rx = baseX + hash(this.seed, cx, cz, 500 + k) * CELL_SIZE;
          const rz = baseZ + hash(this.seed, cx, cz, 520 + k) * CELL_SIZE;
          const s = this.roads.sample(rx, rz, this.tmpSample);
          const near = Math.min(s.asphalt, s.dirt);
          if (near < 3.8 || near > 22) continue;
          const sc = 0.42 + hash(this.seed, cx, cz, 540 + k) * 0.92;
          this.dummy.position.set(rx - originX, s.height - 0.12, rz - originZ);
          this.dummy.rotation.set(
            hash(this.seed, cx, cz, 560 + k) * 0.4,
            hash(this.seed, cx, cz, 580 + k) * 6.28,
            hash(this.seed, cx, cz, 590 + k) * 0.4,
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

    const commit = (m: THREE.InstancedMesh, count: number, allowVisible = true) => {
      m.count = count;
      m.visible = allowVisible && count > 0;
      if (count > 0) {
        m.instanceMatrix.needsUpdate = true;
        if (m.instanceColor) m.instanceColor.needsUpdate = true;
      }
    };

    const showMicro = this.qualityLevel >= 1;
    for (let p = 0; p < this.farmParts.length; p++) commit(this.farmParts[p]!, nFarm);
    for (let p = 0; p < this.outpostParts.length; p++) commit(this.outpostParts[p]!, nOutpost);
    this.farmRotors.count = this.rotorOrigins.length;
    this.farmRotors.visible = this.rotorOrigins.length > 0;
    commit(this.oakWood, nOak);
    commit(this.oakCore, nOak);
    commit(this.oakFoliage, nOak);
    commit(this.meadowWood, nMeadow);
    commit(this.meadowCore, nMeadow);
    commit(this.meadowFoliage, nMeadow);
    commit(this.fenceWood, nFence);
    commit(this.fenceSteel, nFenceSteel, showMicro);
    commit(this.roundHayCore, nRoundHay);
    commit(this.roundHayTwine, nRoundHayDetail);
    commit(this.roundHayTufts, nRoundHayDetail, showMicro);
    commit(this.rectHayCore, nRectHay);
    commit(this.rectHayTwine, nRectHayDetail);
    commit(this.rectHayTufts, nRectHayDetail, showMicro);
    commit(this.poles, nPole);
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

    this.applyExternalTransforms(originX, originZ);
    this.collidersVersion++;
  }

  update(dt: number, worldX: number, worldZ: number, origin: { x: number; z: number }): void {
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
    }

    // Spin farmstead 18-blade lattice windmill rotors dynamically with WindSystem speed (direct mat4 write, zero Euler/Quat alloc!)
    const rotorCount = this.rotorOrigins.length;
    if (rotorCount > 0) {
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
}
