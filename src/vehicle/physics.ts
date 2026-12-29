import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { VortexSample } from '../graphics/TornadoRenderer';
import type { createRoads, Sample } from '../roads/roads';

export const RADIUS = 0.48, REST = 0.45;
export const WHEELS = [[0.95, 0, 1.55], [-0.95, 0, 1.55], [0.95, 0, -1.5], [-0.95, 0, -1.5]] as const;
const CELL = 2, HALF_CELLS = 20, GROUND_N = HALF_CELLS * 2, STEP = 1 / 60;
const GROUND_REBUILD_CELLS = 10; // rebuild every 20m while maintaining >= 20m margin in all directions
const GRIP_BASE = { asphalt: 2.4, dirt: 1.5, field: 1.3 } as const;
const SIDE_BASE = { asphalt: 1, dirt: 0.7, field: 0.6 } as const;
const ZERO_VEC3 = { x: 0, y: 0, z: 0 };

// Fixed 256x256 direct-mapped ground height cache (512m x 512m collision-free sliding window, zero GC, never clears!)
const CACHE_SIDE = 256;
const CACHE_MASK = CACHE_SIDE - 1;
const CACHE_SIZE = CACHE_SIDE * CACHE_SIDE;
const CACHE_EMPTY = 0x7fffffff;

// Spatial hash cell size for fast local prop collider queries (96m ensures 3x3 covers >= 96m > 86m enter radius in all directions!)
const PROP_GRID_CELL = 96;
const PROP_ENTER_DIST_SQ = 86 * 86;
const PROP_EXIT_DIST_SQ = 92 * 92; // slight hysteresis prevents border collider churn
const PROP_MOVE_THRESH_SQ = 26 * 26;

// Static trimesh index buffer built once and reused across all ground collider updates
const GROUND_INDICES = (() => {
  const n = GROUND_N;
  const out = new Uint32Array(n * n * 6);
  let k = 0;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const v = j * (n + 1) + i;
      out[k++] = v;
      out[k++] = v + n + 1;
      out[k++] = v + 1;
      out[k++] = v + 1;
      out[k++] = v + n + 1;
      out[k++] = v + n + 2;
    }
  }
  return out;
})();

export interface Input { throttle: number; steer: number; handbrake: boolean }

export interface SolidColliderSpec {
  kind: 'box' | 'cylinder';
  wx: number;
  wy: number;
  wz: number;
  yaw: number;
  hx: number;
  hy: number;
  hz: number;
  label?: string;
}

export function createPhysics(
  roads: ReturnType<typeof createRoads>,
  origin: { x: number; z: number },
  wet = { value: 0 },
  sampleVortex?: (x: number, z: number, out: VortexSample) => VortexSample,
) {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = STEP;
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic()
    .setAdditionalMassProperties(1800, { x: 0, y: -0.35, z: 0 }, { x: 3900, y: 4300, z: 1300 }, { x: 0, y: 0, z: 0, w: 1 })
    .setAngularDamping(0.5).setLinearDamping(0.03).setCanSleep(false));
  // Chassis hull matched to the Raptor Crew Cab pickup bumpers & fenders (high clearance for hills)
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(1.0, 0.5, 2.55)
      .setTranslation(0, 0.25, 0)
      .setFriction(0.35)
      .setRestitution(0.12)
      .setDensity(0),
    body,
  );
  const vehicle = world.createVehicleController(body);
  WHEELS.forEach(([x, y, z], i) => {
    vehicle.addWheel({ x, y, z }, { x: 0, y: -1, z: 0 }, { x: -1, y: 0, z: 0 }, REST, RADIUS);
    vehicle.setWheelSuspensionStiffness(i, 30);
    vehicle.setWheelSuspensionCompression(i, 4.4);
    vehicle.setWheelSuspensionRelaxation(i, 5.5);
    vehicle.setWheelMaxSuspensionTravel(i, 0.35);
    vehicle.setWheelMaxSuspensionForce(i, 40000);
  });

  // Reusable temporaries for strictly zero-allocation 60 Hz physics loop
  const MASS = 1800;
  const tmpSample: Sample = { height: 0, asphalt: 40, dirt: 40 };
  const tmpForward = new THREE.Vector3();
  const tmpUp = new THREE.Vector3();
  const tmpLinvel = new THREE.Vector3();
  const tmpAngvel = new THREE.Vector3();
  const tmpRightAxis = new THREE.Vector3();
  const worldUp = new THREE.Vector3(0, 1, 0);
  const tmpVortex: VortexSample = {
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
  const tmpForce = { x: 0, y: 0, z: 0 };
  const tmpTorque = { x: 0, y: 0, z: 0 };
  const tmpVec3 = { x: 0, y: 0, z: 0 };
  const tmpQuat = { x: 0, y: 0, z: 0, w: 1 };
  const groundVerts = new Float32Array((GROUND_N + 1) * (GROUND_N + 1) * 3);
  let vortexTime = 0;
  let inVortex = false;

  // Direct-mapped 256x256 terrain height cache: O(1), zero GC, collision-free across 512m x 512m
  const cacheGX = new Int32Array(CACHE_SIZE);
  const cacheGZ = new Int32Array(CACHE_SIZE);
  const cacheH = new Float32Array(CACHE_SIZE);
  cacheGX.fill(CACHE_EMPTY);

  const height = (gx: number, gz: number) => {
    const slot = ((gx & CACHE_MASK) << 8) | (gz & CACHE_MASK);
    if (cacheGX[slot] === gx && cacheGZ[slot] === gz) {
      return cacheH[slot]!;
    }
    const h = roads.sample(gx * CELL, gz * CELL, tmpSample).height;
    cacheGX[slot] = gx;
    cacheGZ[slot] = gz;
    cacheH[slot] = h;
    return h;
  };

  const position = new THREE.Vector3(), rotation = new THREE.Quaternion();
  const prevPos = new THREE.Vector3(), prevRot = new THREE.Quaternion();
  const curPos = new THREE.Vector3(), curRot = new THREE.Quaternion();
  const read = () => { curPos.copy(body.translation()); curRot.copy(body.rotation() as THREE.Quaternion); };

  let ground: RAPIER.Collider | undefined, centreX = Infinity, centreZ = Infinity;
  function updateGround(): void {
    const gx = Math.round((curPos.x + origin.x) / CELL), gz = Math.round((curPos.z + origin.z) / CELL);
    if (ground && Math.abs(gx - centreX) < GROUND_REBUILD_CELLS && Math.abs(gz - centreZ) < GROUND_REBUILD_CELLS) return;
    centreX = gx; centreZ = gz;
    const n = GROUND_N;
    const ox = origin.x, oz = origin.z;
    let o = 0;
    for (let j = 0; j <= n; j++) {
      const z = gz + j - HALF_CELLS;
      const wz = z * CELL - oz;
      for (let i = 0; i <= n; i++) {
        const x = gx + i - HALF_CELLS;
        groundVerts[o++] = x * CELL - ox;
        groundVerts[o++] = height(x, z);
        groundVerts[o++] = wz;
      }
    }
    if (ground) world.removeCollider(ground, false);
    ground = world.createCollider(RAPIER.ColliderDesc.trimesh(groundVerts, GROUND_INDICES).setFriction(0.7));
  }

  let accumulator = 0, steer = 0;
  const state = { speed: 0, surface: 'field' as 'asphalt' | 'dirt' | 'field', steer: 0, grounded: true };

  function place(x: number, z: number, yaw: number): void {
    const h = roads.sample(x + origin.x, z + origin.z, tmpSample).height;
    tmpVec3.x = x; tmpVec3.y = h + 1.3; tmpVec3.z = z;
    body.setTranslation(tmpVec3, true);
    tmpQuat.x = 0; tmpQuat.y = Math.sin(yaw * 0.5); tmpQuat.z = 0; tmpQuat.w = Math.cos(yaw * 0.5);
    body.setRotation(tmpQuat, true);
    body.setLinvel(ZERO_VEC3, true);
    body.setAngvel(ZERO_VEC3, true);
    body.resetForces(true);
    body.resetTorques(true);
    inVortex = false;
    accumulator = 0;
    steer = 0;
    state.steer = 0;
    state.speed = 0;
    read();
    prevPos.copy(curPos); prevRot.copy(curRot);
    position.copy(curPos); rotation.copy(curRot);
    updateGround();
  }

  function step(input: Input): void {
    const v = body.linvel();
    tmpForward.set(0, 0, 1).applyQuaternion(curRot);
    tmpLinvel.set(v.x, v.y, v.z);
    let groundedWheels = 0;
    for (let i = 0; i < 4; i++) {
      if (vehicle.wheelIsInContact(i)) groundedWheels++;
    }
    state.grounded = groundedWheels > 0;
    state.speed = tmpForward.dot(tmpLinvel);
    const s = roads.sample(curPos.x + origin.x, curPos.z + origin.z, tmpSample);
    state.surface = s.asphalt < 0 ? 'asphalt' : s.dirt < 0 ? 'dirt' : 'field';
    const grip = GRIP_BASE[state.surface] * (1 - wet.value * (state.surface === 'dirt' ? 0.4 : 0.2));
    const side = SIDE_BASE[state.surface];
    const lock = 0.55 / (1 + Math.abs(state.speed) / 18);
    steer += (input.steer * lock - steer) * 0.12;
    state.steer = steer;
    const reversing = input.throttle < 0;
    const braking = state.grounded && input.throttle * state.speed < -1; // pedal against ground motion only
    const limit = reversing ? 8 : 38;
    const speedRatio = Math.abs(state.speed) / limit;
    const engine = !state.grounded || braking ? 0 : input.throttle * 2400 * Math.max(0, 1 - speedRatio * speedRatio);
    for (let i = 0; i < 4; i++) {
      const rear = i > 1;
      vehicle.setWheelSteering(i, rear ? 0 : steer);
      vehicle.setWheelEngineForce(i, engine);
      vehicle.setWheelBrake(i, braking ? 90 : input.handbrake && rear ? 120 : state.grounded && !input.throttle ? 6 : 0);
      vehicle.setWheelFrictionSlip(i, input.handbrake && rear ? grip * 0.5 : grip);
      vehicle.setWheelSideFrictionStiffness(i, input.handbrake && rear ? 0.35 : side);
    }
    // Realistic tornado vortex orbital lift, controlled heavy rotation & clean distant recovery
    vortexTime += STEP;
    body.resetForces(true);
    body.resetTorques(true);

    const av = body.angvel();
    tmpAngvel.set(av.x, av.y, av.z);
    const agl = curPos.y - s.height;
    let capture = 0;

    if (sampleVortex) {
      const vx = sampleVortex(curPos.x, curPos.z, tmpVortex);
      if (vx.active && vx.strength > 0.12) {
        const core = Math.max(14, vx.radius);
        const outerCapture = core * 2.15;
        if (vx.dist < outerCapture && vx.strength > 0.22) {
          const rFade = THREE.MathUtils.smoothstep(outerCapture - vx.dist, 0, core * 1.0);
          const sFade = THREE.MathUtils.smoothstep(vx.strength, 0.22, 0.45);
          capture = rFade * sFade;
        }

        if (capture > 0.05) {
          inVortex = true;
          // Radial outward vector (rx, rz) and orbital tangent (tx, tz) matching the funnel swirl
          const dx = curPos.x - vx.cx;
          const dz = curPos.z - vx.cz;
          const distSafe = Math.max(vx.dist, 0.5);
          const rx = dx / distSafe;
          const rz = dz / distSafe;
          const tx = rz;
          const tz = -rx;

          // Target orbit right inside the vortex wall + smooth altitude lift off the terrain
          const targetOrbitR = THREE.MathUtils.clamp(core * 0.85, 11, 46);
          const targetAgl = (15 + vx.ef * 6.5) * capture + Math.sin(vortexTime * 1.15) * 3.0;
          const targetY = s.height + targetAgl;

          const orbitSpeed = THREE.MathUtils.clamp(16 + vx.ef * 4.2 + core * 0.22, 17, 36) * capture;
          const radialSpeed = THREE.MathUtils.clamp((targetOrbitR - vx.dist) * 0.95, -18, 14);
          const desVx = tx * orbitSpeed + rx * radialSpeed;
          const desVz = tz * orbitSpeed + rz * radialSpeed;

          // Apply clean center-of-mass aerodynamic suction + orbital acceleration (NO manic lever-arm spin!)
          const gainXZ = 2.7 * capture;
          tmpForce.x = MASS * (desVx - v.x) * gainXZ;
          tmpForce.z = MASS * (desVz - v.z) * gainXZ;
          // Smooth upward lift balancing gravity + vertical spring-damper toward target altitude
          const liftAccel = 9.81 * Math.min(1.0, capture * 1.45) + (targetY - curPos.y) * 2.2 * capture - v.y * 1.55 * capture;
          tmpForce.y = MASS * THREE.MathUtils.clamp(liftAccel, -16, 36);
          body.addForce(tmpForce, true);

          // Realistic heavy suspended rotation: follows counter-clockwise orbit yaw gently with slow weighted banking
          const orbitOmega = orbitSpeed / Math.max(targetOrbitR, 8);
          const targetWx = Math.sin(vortexTime * 0.85) * 0.38 * capture;
          const targetWy = Math.min(1.35, orbitOmega * 1.15) * capture;
          const targetWz = Math.cos(vortexTime * 0.72) * 0.44 * capture;

          tmpTorque.x = (targetWx - tmpAngvel.x) * 3800;
          tmpTorque.y = (targetWy - tmpAngvel.y) * 4400;
          tmpTorque.z = (targetWz - tmpAngvel.z) * 2600;
          body.addTorque(tmpTorque, true);

          // Hard-clamp angular velocity inside vortex so the 2-ton pickup never spins crazily
          const maxSpinInVortex = 2.1;
          const spinMag = tmpAngvel.length();
          if (spinMag > maxSpinInVortex) {
            const k = maxSpinInVortex / spinMag;
            tmpVec3.x = tmpAngvel.x * k;
            tmpVec3.y = tmpAngvel.y * k;
            tmpVec3.z = tmpAngvel.z * k;
            body.setAngvel(tmpVec3, true);
          }
        } else {
          // Outer inflow wind zone (outside vortex capture): realistic center-of-mass lateral wind push only
          if (vx.windSpeed > 10) {
            const push = Math.min(1.0, (vx.windSpeed - 10) / 55);
            const dragFactor = MASS * 0.14 * push;
            tmpForce.x = vx.windX * dragFactor;
            tmpForce.y = 0;
            tmpForce.z = vx.windZ * dragFactor;
            body.addForce(tmpForce, true);
          }
        }
      }
    }

    // Outside the tornado capture zone: rapidly damp residual spin & gently level the truck back to normal!
    if (capture <= 0.05) {
      const spinMag = tmpAngvel.length();
      if (inVortex || agl > 1.8 || spinMag > 1.2) {
        // Strong aerodynamic spin decay so the pickup NEVER keeps spinning crazily after ejection
        const damp = Math.exp(-STEP * (agl > 1.6 ? 4.2 : 6.0));
        tmpAngvel.multiplyScalar(damp);
        const maxOutsideSpin = agl > 1.6 ? 1.6 : 2.2;
        if (tmpAngvel.length() > maxOutsideSpin) tmpAngvel.setLength(maxOutsideSpin);
        tmpVec3.x = tmpAngvel.x;
        tmpVec3.y = tmpAngvel.y;
        tmpVec3.z = tmpAngvel.z;
        body.setAngvel(tmpVec3, true);

        // Gentle self-righting aerodynamic torque + realistic air drag while airborne so it lands upright and drivable
        if (agl > 1.5) {
          tmpForce.x = -v.x * MASS * 0.22;
          tmpForce.y = 0;
          tmpForce.z = -v.z * MASS * 0.22;
          body.addForce(tmpForce, true);

          tmpUp.set(0, 1, 0).applyQuaternion(curRot);
          tmpRightAxis.crossVectors(tmpUp, worldUp);
          const tilt = tmpRightAxis.length();
          if (tilt > 0.02) {
            tmpTorque.x = tmpRightAxis.x * 6500 - tmpAngvel.x * 2800;
            tmpTorque.y = -tmpAngvel.y * 1800;
            tmpTorque.z = tmpRightAxis.z * 6500 - tmpAngvel.z * 2800;
            body.addTorque(tmpTorque, true);
          }
        } else if (spinMag < 0.25) {
          inVortex = false;
        }
      }
    }

    vehicle.updateVehicle(STEP);
    updateGround();
    world.step();
    prevPos.copy(curPos); prevRot.copy(curRot);
    read();
  }

  function update(dt: number, input: Input): void {
    if (dt <= 0) return;
    accumulator = Math.min(accumulator + dt, STEP * 4);
    while (accumulator >= STEP) { step(input); accumulator -= STEP; }
    const a = accumulator / STEP;
    position.lerpVectors(prevPos, curPos, a);
    rotation.slerpQuaternions(prevRot, curRot, a);
  }

  // Spatially indexed + incrementally diffed local pool of static Rapier3D solid prop colliders around the vehicle
  const activeColliders = new Map<number, RAPIER.Collider>();
  const activeIndices: number[] = [];
  const propGrid = new Map<number, number[]>();
  const propGridPool: number[][] = [];
  let lastPropSpecs: readonly SolidColliderSpec[] = [];
  let lastPropVer = -1;
  let lastPropWX = Infinity;
  let lastPropWZ = Infinity;

  const gridKey = (cx: number, cz: number) => (cx + 1048576) * 2097152 + (cz + 1048576);

  function clearAllPropColliders(): void {
    for (let i = 0; i < activeIndices.length; i++) {
      const col = activeColliders.get(activeIndices[i]!);
      if (col) world.removeCollider(col, false);
    }
    activeColliders.clear();
    activeIndices.length = 0;
  }

  function rebuildPropGrid(specs: readonly SolidColliderSpec[]): void {
    // Recycle existing bucket arrays into pool to avoid per-rebuild GC allocations
    for (const bucket of propGrid.values()) {
      bucket.length = 0;
      propGridPool.push(bucket);
    }
    propGrid.clear();

    const invCell = 1 / PROP_GRID_CELL;
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i]!;
      const k = gridKey(Math.floor(s.wx * invCell), Math.floor(s.wz * invCell));
      let bucket = propGrid.get(k);
      if (bucket === undefined) {
        bucket = propGridPool.pop() ?? [];
        propGrid.set(k, bucket);
      }
      bucket.push(i);
    }
  }

  function createPropCollider(s: SolidColliderSpec, ox: number, oz: number): RAPIER.Collider {
    const desc =
      s.kind === 'cylinder'
        ? RAPIER.ColliderDesc.cylinder(s.hy, s.hx)
        : RAPIER.ColliderDesc.cuboid(s.hx, s.hy, s.hz);
    const halfYaw = s.yaw * 0.5;
    tmpQuat.x = 0;
    tmpQuat.y = Math.sin(halfYaw);
    tmpQuat.z = 0;
    tmpQuat.w = Math.cos(halfYaw);
    desc
      .setTranslation(s.wx - ox, s.wy, s.wz - oz)
      .setRotation(tmpQuat)
      .setFriction(0.55)
      .setRestitution(0.14);
    return world.createCollider(desc);
  }

  function syncPropColliders(specs: readonly SolidColliderSpec[], version: number): void {
    lastPropSpecs = specs;
    const wx = curPos.x + origin.x;
    const wz = curPos.z + origin.z;
    const versionChanged = version !== lastPropVer;
    if (!versionChanged) {
      const mdx = wx - lastPropWX;
      const mdz = wz - lastPropWZ;
      if (mdx * mdx + mdz * mdz < PROP_MOVE_THRESH_SQ) return;
    }

    lastPropWX = wx;
    lastPropWZ = wz;

    if (versionChanged) {
      lastPropVer = version;
      clearAllPropColliders();
      rebuildPropGrid(specs);
    } else {
      // Incrementally evict only colliders that moved beyond exit hysteresis radius (keep nearby ones untouched!)
      let write = 0;
      for (let i = 0; i < activeIndices.length; i++) {
        const idx = activeIndices[i]!;
        const s = specs[idx]!;
        const dx = s.wx - wx;
        const dz = s.wz - wz;
        if (dx * dx + dz * dz > PROP_EXIT_DIST_SQ) {
          const col = activeColliders.get(idx);
          if (col) world.removeCollider(col, false);
          activeColliders.delete(idx);
        } else {
          activeIndices[write++] = idx;
        }
      }
      activeIndices.length = write;
    }

    // Query only the 3x3 = 9 local 96m grid cells around the vehicle (covers >= 96m in every direction, 100% enclosing 86m radius)
    const ox = origin.x;
    const oz = origin.z;
    const invCell = 1 / PROP_GRID_CELL;
    const ccx = Math.floor(wx * invCell);
    const ccz = Math.floor(wz * invCell);

    for (let dzCell = -1; dzCell <= 1; dzCell++) {
      for (let dxCell = -1; dxCell <= 1; dxCell++) {
        const bucket = propGrid.get(gridKey(ccx + dxCell, ccz + dzCell));
        if (!bucket) continue;
        for (let j = 0; j < bucket.length; j++) {
          const idx = bucket[j]!;
          if (activeColliders.has(idx)) continue;
          const s = specs[idx]!;
          const dx = s.wx - wx;
          const dz = s.wz - wz;
          if (dx * dx + dz * dz > PROP_ENTER_DIST_SQ) continue;
          activeColliders.set(idx, createPropCollider(s, ox, oz));
          activeIndices.push(idx);
        }
      }
    }
  }

  // Called after the floating origin moved by (dx, dz).
  function shift(dx: number, dz: number): void {
    curPos.x -= dx; curPos.z -= dz;
    prevPos.x -= dx; prevPos.z -= dz;
    position.x -= dx; position.z -= dz;
    body.setTranslation(curPos, true);
    centreX = Infinity;
    updateGround();
    // Flush colliders (scene-space coordinates shifted) & re-populate from already-built world-space propGrid
    clearAllPropColliders();
    lastPropWX = Infinity;
    if (lastPropSpecs.length > 0) syncPropColliders(lastPropSpecs, lastPropVer);
  }

  return {
    position,
    rotation,
    state,
    update,
    place,
    shift,
    syncPropColliders,
    get activePropColliderCount() {
      return activeColliders.size;
    },
    get angvelMag() {
      const av = body.angvel();
      return Math.sqrt(av.x * av.x + av.y * av.y + av.z * av.z);
    },
    vehicle,
  };
}
