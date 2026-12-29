import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

const URL = `${import.meta.env.BASE_URL}assets/models/pickup_nero_opaco_1.glb`;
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
  c.fillText('Steppa', 260, 120, 400);
  c.lineJoin = 'round';
  c.lineWidth = 5;
  c.strokeStyle = '#1b2028';
  c.strokeText('Steppa', 256, 114, 400);
  c.fillStyle = chrome;
  c.fillText('Steppa', 256, 114, 400);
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
    badge.add(rim);
    badge.position.set(0, y + yOffset, z);
    badge.rotation.y = turn;
    return badge;
  };
  return [make(0.54, 1.02, 2.685, 0), make(0.25, 1.02, -2.658, Math.PI)];
}

/** Bakes every mesh under `node` into `space`, one merged mesh per material. */
function bake(node: THREE.Object3D, space: THREE.Matrix4, rig: TruckModelRig, scale: number, yShift: number): THREE.Mesh[] {
  const batches = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const inv = space.clone().invert();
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
    g.applyMatrix4(inv.clone().multiply(mesh.matrixWorld));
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
      rig.procedural.forEach((o) => (o.visible = false));
      root.getObjectByName('Sculpted_Single_Hood')?.removeFromParent();
      rig.body.add(buildHood(rig.paint, rig.yOffset), ...buildBadges(rig.yOffset));
      rig.body.add(...bake(body, new THREE.Matrix4(), rig, 1, rig.yOffset));

      const scale = rig.radius / MODEL_WHEEL_RADIUS;
      rig.wheels.forEach((wheel, i) => {
        const steer = root.getObjectByName(`Wheel_${wheelNames[i]}_Steer`)!;
        const spin = root.getObjectByName(`Wheel_${wheelNames[i]}_Spin`)!;
        wheel.mount.children.forEach((c) => c !== wheel.spin && (c.visible = false));
        wheel.spin.children.forEach((c) => (c.visible = false));
        wheel.mount.position.x = wheel.spec.isLeft ? 0.93 : -0.93; // sit inside the model's arches
        wheel.spin.add(...bake(spin, steer.matrixWorld, rig, scale, 0));
        const caliper = steer.children.find((c) => c !== spin);
        if (caliper) wheel.mount.add(...bake(caliper, steer.matrixWorld, rig, scale, 0));
      });
    },
    undefined,
    (err) => console.warn('Modello pickup non caricato, uso quello procedurale:', err),
  );
}
