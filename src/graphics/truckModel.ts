import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

const URL = `${import.meta.env.BASE_URL}assets/models/vehicles/pickup_truck.glb`;
const MODEL_WHEEL_RADIUS = 0.425;

export interface TruckModelRig {
  body: THREE.Group;
  procedural: THREE.Object3D[];
  wheels: { mount: THREE.Group; spin: THREE.Group; spec: { isLeft: boolean; isFront: boolean } }[];
  yOffset: number;
  radius: number;
  /** Game materials that replace the model's ones, by model material name. */
  swap: Record<string, THREE.Material>;
  windshield: THREE.Material;
  paint: THREE.MeshPhysicalMaterial;
}

/** Road dust fading up the lower body: a clean car is what looks most fake. */
function addRoadDust(paint: THREE.MeshPhysicalMaterial, ground: number): void {
  paint.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vDustPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvDustPos = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vDustPos;')
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float dustN = sin(vDustPos.z * 9.0 + sin(vDustPos.x * 7.0)) * sin(vDustPos.z * 3.1 + vDustPos.y * 13.0);
        float dust = (1.0 - smoothstep(0.45, 1.05, vDustPos.y - (${ground.toFixed(3)}) + dustN * 0.07)) * 0.55;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.16, 0.12, 0.075), dust);
        roughnessFactor = mix(roughnessFactor, 0.92, dust);`,
      );
  };
  paint.customProgramCacheKey = () => 'truck-dust';
  paint.needsUpdate = true;
}

/** Smooth hood with two mirrored grooves; replaces the lumpy one of the model. */
function buildHood(paint: THREE.Material, yOffset: number): THREE.Mesh {
  const NX = 48;
  const NZ = 40;
  const pos: number[] = [];
  const uv: number[] = [];
  const index: number[] = [];
  for (let k = 0; k <= NZ; k++) {
    const v = k / NZ;
    for (let i = 0; i <= NX; i++) {
      const u = (i / NX) * 2 - 1;
      const fade = THREE.MathUtils.smoothstep(v, 0.02, 0.2) * (1 - THREE.MathUtils.smoothstep(v, 0.72, 0.93));
      const groove = 0.028 * Math.exp(-(((Math.abs(u) - 0.6) / 0.07) ** 2)) * fade;
      // Gentle crown, edges and nose rolled down to meet the fenders and grille
      const y = 1.405 - 0.055 * v * v - 0.012 * u * u - 0.07 * Math.abs(u) ** 14 - 0.06 * v ** 14 - groove;
      // Never dip below the headlights, and stop short of them at the corners
      const x = u * (0.93 - 0.03 * v ** 4);
      pos.push(x, Math.max(y, 1.238) + yOffset, 0.93 + (1.66 - 0.11 * Math.abs(u) ** 4) * v);
      uv.push(i / NX, v);
    }
  }
  for (let k = 0; k < NZ; k++) {
    for (let i = 0; i < NX; i++) {
      const a = k * (NX + 1) + i;
      const b = a + NX + 1;
      index.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(index);
  g.computeVertexNormals();
  const mesh = new THREE.Mesh(g, paint);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  return mesh;
}

/** The game's own badge: "Steppa" in chrome script inside a slim shield. */
function buildBadges(yOffset: number): THREE.Mesh[] {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const c = canvas.getContext('2d')!;
  c.scale(2, 2);
  c.beginPath();
  c.moveTo(24, 40);
  c.quadraticCurveTo(256, 4, 488, 40);
  c.quadraticCurveTo(470, 190, 256, 246);
  c.quadraticCurveTo(42, 190, 24, 40);
  c.closePath();
  const face = c.createRadialGradient(256, 70, 10, 256, 110, 260);
  face.addColorStop(0, '#2a303a');
  face.addColorStop(1, '#05070a');
  c.fillStyle = face;
  c.fill();
  const chrome = c.createLinearGradient(0, 55, 0, 190);
  chrome.addColorStop(0, '#ffffff');
  chrome.addColorStop(0.45, '#e8edf3');
  chrome.addColorStop(0.55, '#7d8794');
  chrome.addColorStop(1, '#f4f7fa');
  c.strokeStyle = chrome;
  c.lineWidth = 6;
  c.stroke();
  c.font = 'italic 700 128px "Segoe Script", "Brush Script MT", cursive';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  // Drop shadow, dark edge and chrome fill give the lettering depth
  c.fillStyle = 'rgba(0,0,0,0.85)';
  c.fillText('Doppler', 260, 120, 400);
  c.lineJoin = 'round';
  c.lineWidth = 5;
  c.strokeStyle = '#1b2028';
  c.strokeText('Doppler', 256, 114, 400);
  c.fillStyle = chrome;
  c.fillText('Doppler', 256, 114, 400);
  // Tapered swoosh under the name
  c.beginPath();
  c.moveTo(96, 190);
  c.quadraticCurveTo(270, 168, 430, 172);
  c.quadraticCurveTo(270, 180, 96, 190);
  c.fill();

  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  const mat = new THREE.MeshPhysicalMaterial({
    map,
    bumpMap: map,
    bumpScale: 1.5,
    metalness: 0.75,
    roughness: 0.22,
    clearcoat: 1,
    clearcoatRoughness: 0.05,
    alphaTest: 0.5,
  });
  // Solid chrome backing with the same outline, so the badge has real thickness
  const outline = new THREE.Shape();
  const p = (x: number, y: number) => [x / 512 - 0.5, (128 - y) / 512] as const;
  outline.moveTo(...p(24, 40));
  outline.quadraticCurveTo(...p(256, 4), ...p(488, 40));
  outline.quadraticCurveTo(...p(470, 190), ...p(256, 246));
  outline.quadraticCurveTo(...p(42, 190), ...p(24, 40));
  const rimGeo = new THREE.ExtrudeGeometry(outline, {
    depth: 0.02,
    bevelEnabled: true,
    bevelSize: 0.012,
    bevelThickness: 0.008,
    bevelSegments: 3,
  });
  const rimMat = new THREE.MeshStandardMaterial({ color: 0xdfe5ec, metalness: 1, roughness: 0.14 });
  const make = (width: number, y: number, z: number, turn: number) => {
    const badge = new THREE.Mesh(new THREE.PlaneGeometry(width, width / 2), mat);
    const rim = new THREE.Mesh(rimGeo, rimMat);
    rim.scale.set(width, width, width * 1.6);
    rim.position.z = -width * 0.055; // front face of the rim sits just behind the lettering
    rim.matrixAutoUpdate = false;
    rim.updateMatrix();
    badge.add(rim);
    badge.position.set(0, y + yOffset, z);
    badge.rotation.y = turn;
    badge.matrixAutoUpdate = false;
    badge.updateMatrix();
    return badge;
  };
  return [make(0.54, 1.02, 2.685, 0), make(0.25, 1.02, -2.658, Math.PI)];
}

/** Depth for the flat rear end: spoiler lip, tailgate panel, plate, hitch, hooks and sport bar. */
function buildRear(rig: TruckModelRig): THREE.Object3D[] {
  const paint = rig.paint;
  const trim = rig.swap.PianoBlack_Trim!;
  const led = rig.swap.Brake_LED_Mat!;
  const chrome = new THREE.MeshStandardMaterial({ color: 0xcfd5dc, metalness: 1, roughness: 0.2 });
  const red = new THREE.MeshStandardMaterial({ color: 0xb01218, metalness: 0.5, roughness: 0.3 });
  const batches = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const add = (mat: THREE.Material, geo: THREE.BufferGeometry, x = 0, y = 0, z = 0) => {
    const g = geo.index ? geo.toNonIndexed() : geo;
    if (g !== geo) geo.dispose();
    g.translate(x, y + rig.yOffset, z);
    const list = batches.get(mat);
    if (list) list.push(g);
    else batches.set(mat, [g]);
  };
  const box = (mat: THREE.Material, w: number, h: number, d: number, x: number, y: number, z: number) =>
    add(mat, new RoundedBoxGeometry(w, h, d, 2, Math.min(w, h, d) * 0.4), x, y, z);
  const tube = (pts: number[][], radius: number) =>
    add(trim, new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...(p as [number, number, number]))), false, 'catmullrom', 0.15), 48, radius, 10));

  // Tailgate: spoiler lip, recessed panel with ribs and two chrome strips
  box(paint, 1.54, 0.065, 0.11, 0, 1.355, -2.64);
  box(trim, 1.42, 0.26, 0.03, 0, 0.99, -2.632);
  for (const y of [0.835, 1.145]) box(chrome, 1.44, 0.018, 0.022, 0, y, -2.636);
  for (const side of [-1, 1]) {
    for (let i = 0; i < 4; i++) box(paint, 0.035, 0.18, 0.022, side * (0.36 + i * 0.09), 0.99, -2.652);
    // Bumper step treads, red tow hooks, exhaust sleeves
    for (let i = 0; i < 6; i++) box(chrome, 0.03, 0.012, 0.13, side * (0.5 + i * 0.075), 0.692, -2.68);
    add(red, new THREE.TorusGeometry(0.048, 0.015, 8, 20), side * 0.46, 0.44, -2.775);
    // Sport bar with rear braces behind the cab
    tube([[side * 0.82, 1.73, -1.14], [side * 0.9, 1.37, -1.62]], 0.032);
  }
  tube([[-0.9, 1.34, -1.04], [-0.8, 1.79, -1.11], [0, 1.83, -1.11], [0.8, 1.79, -1.11], [0.9, 1.34, -1.04]], 0.048);
  box(led, 0.3, 0.028, 0.03, 0, 1.83, -1.165);

  // Tow hitch with chrome ball, plate frame and plate lamps
  box(trim, 0.15, 0.11, 0.18, 0, 0.42, -2.76);
  add(chrome, new THREE.SphereGeometry(0.042, 16, 12), 0, 0.5, -2.85);
  box(chrome, 0.46, 0.175, 0.012, 0, 0.578, -2.77);
  for (const x of [-0.13, 0.13]) box(chrome, 0.05, 0.02, 0.03, x, 0.678, -2.775);

  const out: THREE.Object3D[] = [...batches].map(([mat, geos]) => {
    const mesh = new THREE.Mesh(mergeGeometries(geos, false), mat);
    geos.forEach((g) => g.dispose());
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    return mesh;
  });

  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 180;
  const c = canvas.getContext('2d')!;
  c.fillStyle = '#eceae2';
  c.fillRect(0, 0, 512, 180);
  c.fillStyle = '#1c4fa3';
  c.fillRect(0, 0, 46, 180);
  c.fillStyle = '#14161b';
  c.font = '700 104px system-ui, sans-serif';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText('DOPPLER', 280, 96, 420);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.42, 0.148), new THREE.MeshStandardMaterial({ map, roughness: 0.35 }));
  plate.position.set(0, 0.578 + rig.yOffset, -2.779);
  plate.rotation.y = Math.PI;
  plate.matrixAutoUpdate = false;
  plate.updateMatrix();
  out.push(plate);
  return out;
}

/** Bakes every mesh under `node` into `space`, one merged mesh per material. */
function bake(node: THREE.Object3D, space: THREE.Matrix4, rig: TruckModelRig, scale: number, yShift: number): THREE.Mesh[] {
  const batches = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const inv = space.clone().invert();
  const relMat = new THREE.Matrix4();
  const box = new THREE.Box3();
  node.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const src = mesh.material as THREE.Material;
    const g = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
    for (const key of Object.keys(g.attributes)) {
      if (key !== 'position' && key !== 'normal' && key !== 'uv') g.deleteAttribute(key);
    }
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    if (!g.getAttribute('uv')) {
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.getAttribute('position').count * 2), 2));
    }
    relMat.multiplyMatrices(inv, mesh.matrixWorld);
    g.applyMatrix4(relMat);
    g.scale(scale, scale, scale);
    g.translate(0, yShift, 0);

    let mat = rig.swap[src.name] ?? src;
    // The windshield must stay clear for the cab view
    if (src.name === 'Tinted_Auto_Glass') {
      g.computeBoundingBox();
      if (g.boundingBox!.getCenter(box.min).z > 0.5) mat = rig.windshield;
    }
    const list = batches.get(mat);
    if (list) list.push(g);
    else batches.set(mat, [g]);
  });

  return [...batches].map(([mat, geos]) => {
    // Eliminate KHR_materials_transmission on automotive side glass: transmission > 0 forces Three.js
    // to render the ENTIRE 3D opaque world TWICE every frame into a full-res transmissionRenderTarget!
    const phys = mat as THREE.MeshPhysicalMaterial;
    if (phys.isMeshPhysicalMaterial && phys.transmission > 0) {
      phys.transmission = 0;
      phys.transparent = true;
      phys.opacity = 0.72;
      phys.roughness = 0.06;
      phys.depthWrite = false;
      phys.needsUpdate = true;
    }
    // Draw both faces of solid parts so no panel can vanish from any angle
    if (!mat.transparent) {
      mat.side = THREE.DoubleSide;
      mat.shadowSide = THREE.BackSide;
      mat.needsUpdate = true;
    }
    // Lift the bed liner off pure black, otherwise the bed reads as a hole onto the asphalt
    if (mat.name === 'Spray_Bedliner') (mat as THREE.MeshStandardMaterial).color.set(0x2b2e33);
    const mesh = new THREE.Mesh(mergeGeometries(geos, false), mat);
    geos.forEach((g) => g.dispose());
    mesh.castShadow = !mat.transparent;
    mesh.receiveShadow = !mat.transparent;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    const std = mat as THREE.MeshStandardMaterial;
    for (const tex of [std.map, std.normalMap, std.roughnessMap]) if (tex) tex.anisotropy = 8;
    return mesh;
  });
}

export function loadTruckModel(rig: TruckModelRig): void {
  new GLTFLoader().load(
    URL,
    (gltf) => {
      const root = gltf.scene;
      root.updateMatrixWorld(true);
      const body = root.getObjectByName('Body_Suspension');
      if (!body) return;
      const wheelNames = ['FL', 'FR', 'RL', 'RR'];
      if (wheelNames.some((n) => !root.getObjectByName(`Wheel_${n}_Steer`))) return;

      addRoadDust(rig.paint, rig.yOffset);

      // Remove & dispose fallback procedural geometries cleanly once the GLB replaces them
      const fallbackGeos = new Set<THREE.BufferGeometry>();
      for (let i = 0; i < rig.procedural.length; i++) {
        const obj = rig.procedural[i]!;
        obj.visible = false;
        obj.removeFromParent();
        obj.traverse((c) => {
          const m = c as THREE.Mesh;
          if (m.isMesh && m.geometry) fallbackGeos.add(m.geometry);
        });
      }

      const removedHood = root.getObjectByName('Sculpted_Single_Hood');
      removedHood?.removeFromParent();
      const identityMat = new THREE.Matrix4();
      const bakedBody = bake(body, identityMat, rig, 1, rig.yOffset);
      rig.body.add(buildHood(rig.paint, rig.yOffset), ...buildBadges(rig.yOffset), ...buildRear(rig), ...bakedBody);

      const usedMaterials = new Set<THREE.Material>();
      for (const m of bakedBody) usedMaterials.add(m.material as THREE.Material);

      const scale = rig.radius / MODEL_WHEEL_RADIUS;
      rig.wheels.forEach((wheel, i) => {
        const steer = root.getObjectByName(`Wheel_${wheelNames[i]}_Steer`)!;
        const spin = root.getObjectByName(`Wheel_${wheelNames[i]}_Spin`)!;
        for (let ci = wheel.mount.children.length - 1; ci >= 0; ci--) {
          const c = wheel.mount.children[ci]!;
          if (c !== wheel.spin) {
            c.visible = false;
            c.removeFromParent();
            const m = c as THREE.Mesh;
            if (m.isMesh && m.geometry) fallbackGeos.add(m.geometry);
          }
        }
        for (let ci = wheel.spin.children.length - 1; ci >= 0; ci--) {
          const c = wheel.spin.children[ci]!;
          c.visible = false;
          c.removeFromParent();
          const m = c as THREE.Mesh;
          if (m.isMesh && m.geometry) fallbackGeos.add(m.geometry);
        }
        wheel.mount.position.x = wheel.spec.isLeft ? 0.93 : -0.93; // sit inside the model's arches
        const bakedSpin = bake(spin, steer.matrixWorld, rig, scale, 0);
        for (const m of bakedSpin) usedMaterials.add(m.material as THREE.Material);
        wheel.spin.add(...bakedSpin);
        const caliper = steer.children.find((c) => c !== spin);
        if (caliper) {
          const bakedCal = bake(caliper, steer.matrixWorld, rig, scale, 0);
          for (const m of bakedCal) usedMaterials.add(m.material as THREE.Material);
          wheel.mount.add(...bakedCal);
        }
      });

      // Dispose all temporary source GLB geometries & swapped-out GLB materials + procedural fallback geometries
      const disposeGltfNode = (node: THREE.Object3D | undefined | null) => {
        if (!node) return;
        node.traverse((o) => {
          const m = o as THREE.Mesh;
          if (!m.isMesh) return;
          m.geometry?.dispose();
          const mats = Array.isArray(m.material) ? m.material : [m.material];
          for (let mi = 0; mi < mats.length; mi++) {
            const mat = mats[mi];
            if (mat && !usedMaterials.has(mat)) mat.dispose();
          }
        });
      };
      disposeGltfNode(root);
      disposeGltfNode(removedHood);
      for (const g of fallbackGeos) g.dispose();
    },
    undefined,
    (err) => console.warn('Modello pickup non caricato, uso quello procedurale:', err),
  );
}
