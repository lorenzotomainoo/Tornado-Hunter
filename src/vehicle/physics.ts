import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { ImpactMaterial } from '../audio/audio';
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
  const chassisCollider = world.createCollider(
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
  let contactFound = false;
  let contactPropLabel: string | undefined;

  const onContactManifold = (manifold: RAPIER.TempContactManifold) => {
    if (manifold.numSolverContacts() > 0 || manifold.numContacts() > 0) {
      contactFound = true;
    }
  };

  const onChassisContact = (other: RAPIER.Collider) => {
    if (contactPropLabel !== undefined) return;
    const idx = colliderHandleToIndex.get(other.handle);
    if (idx === undefined) return;
    const spec = lastPropSpecs[idx];
    if (!spec) return;
    contactFound = false;
    world.contactPair(chassisCollider, other, onContactManifold);
    if (contactFound) {
      contactPropLabel = spec.label ?? 'structure';
    }
  };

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
  let pendingImpactIntensity = 0;
  let pendingImpactMaterial: ImpactMaterial = 'structure';
  let postPlaceGraceSteps = 0;
  const state = { speed: 0, surface: 'field' as 'asphalt' | 'dirt' | 'field', steer: 0, grounded: true };

  function classifyPropMaterial(label?: string): ImpactMaterial {
    if (!label) return 'structure';
    if (label === 'hay_round' || label === 'hay_rect' || label === 'elevator_sacks') return 'soft';
    if (
      label === 'oak' ||
      label === 'meadow' ||
      label === 'poplar' ||
      label === 'pole' ||
      label === 'fence' ||
      label === 'crate'
    ) {
      return 'wood';
    }
    if (
      label === 'sign' ||
      label === 'barrel' ||
      label === 'gas_station_island' ||
      label === 'gas_station_totem' ||
      label === 'gas_station_air' ||
      label === 'farm_silo' ||
      label === 'elevator_bins'
    ) {
      return 'metal';
    }
    return 'structure';
  }

  function recordImpact(intensity: number, material: ImpactMaterial): void {
    if (intensity > pendingImpactIntensity) {
      pendingImpactIntensity = intensity;
      pendingImpactMaterial = material;
    }
  }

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
    pendingImpactIntensity = 0;
    postPlaceGraceSteps = 45; // ignore initial drop-to-ground settle after spawn/teleport/reset
    state.steer = 0;
    state.speed = 0;
    read();
    prevPos.copy(curPos); prevRot.copy(curRot);
    position.copy(curPos); rotation.copy(curRot);
    updateGround();
  }

  function step(input: Input): void {
    const v = body.linvel();
    const vx0 = Number.isFinite(v.x) ? v.x : 0;
    const vy0 = Number.isFinite(v.y) ? v.y : 0;
    const vz0 = Number.isFinite(v.z) ? v.z : 0;
    if (vx0 !== v.x || vy0 !== v.y || vz0 !== v.z) {
      tmpVec3.x = vx0; tmpVec3.y = vy0; tmpVec3.z = vz0;
      body.setLinvel(tmpVec3, true);
    }
    tmpForward.set(0, 0, 1).applyQuaternion(curRot);
    tmpLinvel.set(vx0, vy0, vz0);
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
    const avx0 = Number.isFinite(av.x) ? av.x : 0;
    const avy0 = Number.isFinite(av.y) ? av.y : 0;
    const avz0 = Number.isFinite(av.z) ? av.z : 0;
    if (avx0 !== av.x || avy0 !== av.y || avz0 !== av.z) {
      tmpVec3.x = avx0; tmpVec3.y = avy0; tmpVec3.z = avz0;
      body.setAngvel(tmpVec3, true);
    }
    tmpAngvel.set(avx0, avy0, avz0);
    const agl = curPos.y - s.height;
    let capture = 0;
    let appliedForceX = 0;
    let appliedForceY = 0;
    let appliedForceZ = 0;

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
          tmpForce.x = MASS * (desVx - vx0) * gainXZ;
          tmpForce.z = MASS * (desVz - vz0) * gainXZ;
          // Smooth upward lift balancing gravity + vertical spring-damper toward target altitude
          const liftAccel = 9.81 * Math.min(1.0, capture * 1.45) + (targetY - curPos.y) * 2.2 * capture - vy0 * 1.55 * capture;
          tmpForce.y = MASS * THREE.MathUtils.clamp(liftAccel, -16, 36);
          appliedForceX += tmpForce.x;
          appliedForceY += tmpForce.y;
          appliedForceZ += tmpForce.z;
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
            appliedForceX += tmpForce.x;
            appliedForceZ += tmpForce.z;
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
          tmpForce.x = -vx0 * MASS * 0.22;
          tmpForce.y = 0;
          tmpForce.z = -vz0 * MASS * 0.22;
          appliedForceX += tmpForce.x;
          appliedForceZ += tmpForce.z;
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
        } else if (spinMag < 0.6) {
          inVortex = false;
        }
      }
    }

    vehicle.updateVehicle(STEP);
    updateGround();
    const preLv = body.linvel();
    const preVx = Number.isFinite(preLv.x) ? preLv.x : 0;
    const preVy = Number.isFinite(preLv.y) ? preLv.y : 0;
    const preVz = Number.isFinite(preLv.z) ? preLv.z : 0;
    world.step();
    prevPos.copy(curPos); prevRot.copy(curRot);
    read();

    // NaN / extreme-velocity stability guard so violent tornado or pinch contacts never corrupt rigid body state
    if (
      !Number.isFinite(curPos.x) ||
      !Number.isFinite(curPos.y) ||
      !Number.isFinite(curPos.z) ||
      !Number.isFinite(curRot.x) ||
      !Number.isFinite(curRot.y) ||
      !Number.isFinite(curRot.z) ||
      !Number.isFinite(curRot.w)
    ) {
      curPos.copy(prevPos);
      curRot.copy(prevRot);
      body.setTranslation(curPos, true);
      body.setRotation(curRot, true);
      body.setLinvel(ZERO_VEC3, true);
      body.setAngvel(ZERO_VEC3, true);
      return;
    }

    const postLv = body.linvel();
    let postVx = Number.isFinite(postLv.x) ? postLv.x : 0;
    let postVy = Number.isFinite(postLv.y) ? postLv.y : 0;
    let postVz = Number.isFinite(postLv.z) ? postLv.z : 0;
    let velClamped = postVx !== postLv.x || postVy !== postLv.y || postVz !== postLv.z;
    const postHoriz = Math.hypot(postVx, postVz);
    if (postHoriz > 52) {
      const k = 52 / postHoriz;
      postVx *= k;
      postVz *= k;
      velClamped = true;
    }
    if (postVy > 38) {
      postVy = 38;
      velClamped = true;
    } else if (postVy < -36) {
      postVy = -36;
      velClamped = true;
    }
    if (velClamped) {
      tmpVec3.x = postVx; tmpVec3.y = postVy; tmpVec3.z = postVz;
      body.setLinvel(tmpVec3, true);
    }

    if (postPlaceGraceSteps > 0) {
      postPlaceGraceSteps--;
    } else if (capture <= 0.05) {
      // Subtract known external forces & gravity so dv reflects PURE collision impulse (zero false wind/slope triggers)
      const invMassStep = STEP / MASS;
      const expVx = preVx + appliedForceX * invMassStep;
      const expVy = preVy + (appliedForceY * invMassStep - 9.81 * STEP);
      const expVz = preVz + appliedForceZ * invMassStep;
      const dvHoriz = Math.hypot(postVx - expVx, postVz - expVz);
      const dvUp = postVy - expVy;

      if (dvHoriz >= 1.35) {
        // 1. O(1) exact narrowphase contact check against active prop colliders (ignores ground trimesh!)
        contactPropLabel = undefined;
        world.contactPairsWith(chassisCollider, onChassisContact);
        let hitLabel: string | undefined = contactPropLabel;

        // 2. Tight 2D OBB/cylinder proximity fallback (handles single-step high-speed bounce off thin poles/fences)
        if (hitLabel === undefined) {
          let bestDist = 2.85;
          const wxNow = curPos.x + origin.x;
          const wzNow = curPos.z + origin.z;
          const wyNow = curPos.y;
          for (let i = 0; i < activeIndices.length; i++) {
            const spec = lastPropSpecs[activeIndices[i]!];
            if (!spec) continue;
            if (Math.abs(wyNow - spec.wy) > spec.hy + 1.25) continue;
            const dx = wxNow - spec.wx;
            const dz = wzNow - spec.wz;
            let distToSurf: number;
            if (spec.kind === 'cylinder') {
              distToSurf = Math.hypot(dx, dz) - spec.hx;
            } else {
              const cosY = Math.cos(spec.yaw);
              const sinY = Math.sin(spec.yaw);
              const lx = dx * cosY - dz * sinY;
              const lz = dx * sinY + dz * cosY;
              const ox = Math.max(0, Math.abs(lx) - spec.hx);
              const oz = Math.max(0, Math.abs(lz) - spec.hz);
              distToSurf = Math.hypot(ox, oz);
            }
            if (distToSurf < bestDist) {
              bestDist = distToSurf;
              hitLabel = spec.label ?? 'structure';
            }
          }
        }

        if (hitLabel !== undefined) {
          const intensity = THREE.MathUtils.clamp((dvHoriz - 1.05) / 13.5, 0.14, 1.0);
          recordImpact(intensity, classifyPropMaterial(hitLabel));
        } else if (dvHoriz >= 5.8) {
          // Pure terrain/embankment crash (no hills/curbs/bumps false positives!)
          const intensity = THREE.MathUtils.clamp((dvHoriz - 4.8) / 12.0, 0.2, 0.92);
          recordImpact(intensity, 'structure');
        }
      } else if (dvUp >= 6.8) {
        // Heavy vertical landing slam (e.g. after drop/jump or tornado release)
        const intensity = THREE.MathUtils.clamp((dvUp - 5.5) / 12.0, 0.18, 0.92);
        recordImpact(intensity, 'structure');
      }
    }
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
  const colliderHandleToIndex = new Map<number, number>();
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
    colliderHandleToIndex.clear();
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
          if (col) {
            colliderHandleToIndex.delete(col.handle);
            world.removeCollider(col, false);
          }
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
          const col = createPropCollider(s, ox, oz);
          activeColliders.set(idx, col);
          colliderHandleToIndex.set(col.handle, idx);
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
    postPlaceGraceSteps = Math.max(postPlaceGraceSteps, 3); // prevent false-positive impacts from trimesh/collider rebase
    centreX = Infinity;
    updateGround();
    // Flush colliders (scene-space coordinates shifted) & re-populate from already-built world-space propGrid
    clearAllPropColliders();
    lastPropWX = Infinity;
    if (lastPropSpecs.length > 0) syncPropColliders(lastPropSpecs, lastPropVer);
  }

  function consumeImpact(out: { intensity: number; material: ImpactMaterial }): boolean {
    if (pendingImpactIntensity <= 0.01) return false;
    out.intensity = pendingImpactIntensity;
    out.material = pendingImpactMaterial;
    pendingImpactIntensity = 0;
    return true;
  }

  return {
    position,
    rotation,
    state,
    update,
    place,
    shift,
    syncPropColliders,
    consumeImpact,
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
