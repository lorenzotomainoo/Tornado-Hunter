import * as THREE from 'three';
import { settings } from '../core/settings';

type View = 'chase' | 'cab' | 'hand';
const VIEWS: readonly View[] = ['chase', 'cab', 'hand'];
const clamp = THREE.MathUtils.clamp;

export interface CameraMotionContext {
  speed: number;
  surface: 'asphalt' | 'dirt' | 'field';
  windSpeed: number;
  tornadoProximity: number; // 0..1
}

export function createRig(camera: THREE.PerspectiveCamera, element: HTMLElement) {
  let suspended = false;
  let viewIndex = 0;
  let view: View = 'chase';
  let yaw = 0;
  let pitch = 0;
  let targetYaw = 0;
  let targetPitch = 0;
  let distance = 9;
  let fov = 45;
  let time = 0;
  let smoothHeading = 0;
  let headingInit = false;
  let smoothPosInit = false;

  const reset = () => {
    yaw = 0;
    pitch = 0;
    targetYaw = 0;
    targetPitch = 0;
  };

  function cycleView(): void {
    if (suspended) return;
    viewIndex = (viewIndex + 1) % VIEWS.length;
    view = VIEWS[viewIndex]!;
    smoothPosInit = false;
    reset();
  }

  element.addEventListener('mousedown', (e) => {
    if (e.button === 1) {
      e.preventDefault();
      reset();
    }
  });
  function look(dx: number, dy: number): void {
    if (suspended) return;
    const k = (view === 'hand' ? 0.0025 * (fov / 70) : 0.0025) * settings.sensitivity;
    targetYaw -= dx * k;
    targetPitch = clamp(targetPitch - dy * k, -1.2, 1.2);
    if (view !== 'chase') targetYaw = clamp(targetYaw, -2.7, 2.7);
  }
  addEventListener(
    'mousemove',
    (e) => {
      if (suspended || (e.isTrusted && document.pointerLockElement !== element)) return;
      // Clamp pointer-lock acquisition / DPI warp spikes so camera never whips 180deg in one frame
      look(clamp(e.movementX, -140, 140), clamp(e.movementY, -140, 140));
    },
    { passive: true },
  );
  addEventListener(
    'wheel',
    (e) => {
      if (suspended) return;
      if (view === 'chase') distance = clamp(distance + Math.sign(e.deltaY), 5, 20);
      if (view === 'hand') fov = clamp(fov + Math.sign(e.deltaY) * 4, 12, 60);
    },
    { passive: true },
  );

  const offset = new THREE.Vector3();
  const desiredPos = new THREE.Vector3();
  const smoothPos = new THREE.Vector3();
  const lookTarget = new THREE.Vector3();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');
  const lookQuat = new THREE.Quaternion();
  const flip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);

  function shift(dx: number, dz: number): void {
    smoothPos.x -= dx;
    smoothPos.z -= dz;
    camera.position.x -= dx;
    camera.position.z -= dz;
  }

  function update(
    truck: THREE.Object3D,
    dt: number,
    groundAt: (x: number, z: number) => number,
    motion?: CameraMotionContext,
  ): void {
    time += dt;
    const rawSpeed = motion?.speed ?? 0;
    const speed = Number.isFinite(rawSpeed) ? Math.abs(rawSpeed) : 0;
    const rawWind = motion?.windSpeed ?? 0;
    const windSpeed = Number.isFinite(rawWind) ? rawWind : 0;
    const rawProx = motion?.tornadoProximity ?? 0;
    const prox = Number.isFinite(rawProx) ? clamp(rawProx, 0, 1) : 0;
    const roughSurface = motion?.surface === 'asphalt' ? 0.25 : motion?.surface === 'dirt' ? 0.72 : 1.0;

    // Silky crisp mouse-look smoothing (freezes cleanly on dt === 0 pause)
    if (dt > 0) {
      const lookAlpha = 1 - Math.exp(-dt * 34);
      yaw += (targetYaw - yaw) * lookAlpha;
      pitch += (targetPitch - pitch) * lookAlpha;
    }

    // Subtle speed FOV sense of momentum without ever warping readability (freeze on pause once initialized)
    const speedFovBoost = view === 'chase' ? clamp(speed * 0.22, 0, 7) : 0;
    const wantedFov = (view === 'chase' ? 64 : view === 'cab' ? 74 : fov) + speedFovBoost;
    const fovDiff = wantedFov - camera.fov;
    if (Math.abs(fovDiff) > 0.05 && (dt > 0 || !smoothPosInit)) {
      if (!smoothPosInit) {
        camera.fov = wantedFov;
      } else {
        camera.fov += fovDiff * (1 - Math.exp(-dt * 10));
        if (Math.abs(wantedFov - camera.fov) <= 0.05) camera.fov = wantedFov;
      }
      camera.updateProjectionMatrix();
    }

    // Controlled tactile vibration: rough terrain bumps + violent storm gusts + deep tornado rumble
    const terrainVib = clamp(speed / 26, 0, 1) * roughSurface * 0.022;
    const windVib = clamp((windSpeed - 14) / 38, 0, 1) * 0.028 + prox * prox * 0.065;
    const shakeAmp = clamp((terrainVib + windVib) * (view === 'chase' ? 1.0 : 0.45), 0, 0.12);
    const sx = shakeAmp > 1e-5 ? (Math.sin(time * 23.7) * 0.6 + Math.sin(time * 41.3) * 0.4) * shakeAmp : 0;
    const sy = shakeAmp > 1e-5 ? (Math.cos(time * 27.1) * 0.6 + Math.sin(time * 53.9) * 0.4) * shakeAmp : 0;

    if (view === 'chase') {
      // Smoothly lag chase camera heading slightly behind truck turns; hold steady when near-vertical in tornado
      offset.set(0, 0, 1).applyQuaternion(truck.quaternion);
      if (offset.x * offset.x + offset.z * offset.z > 0.04) {
        const rawHeading = Math.atan2(offset.x, offset.z);
        if (!headingInit) {
          smoothHeading = rawHeading;
          headingInit = true;
        } else if (dt > 0) {
          const diff = Math.atan2(Math.sin(rawHeading - smoothHeading), Math.cos(rawHeading - smoothHeading));
          smoothHeading += diff * (1 - Math.exp(-dt * 7.5));
        }
      }

      const a = smoothHeading + yaw;
      const p = clamp(0.24 - pitch, -0.08, 1.28);
      const cp = Math.cos(p);
      desiredPos
        .set(-Math.sin(a) * cp, Math.sin(p), -Math.cos(a) * cp)
        .multiplyScalar(distance)
        .add(truck.position);
      desiredPos.y = Math.max(desiredPos.y + 1.1, groundAt(desiredPos.x, desiredPos.z) + 0.55);

      if (!smoothPosInit || smoothPos.distanceToSquared(desiredPos) > 400) {
        smoothPos.copy(desiredPos);
        smoothPosInit = true;
      } else if (dt > 0) {
        smoothPos.lerp(desiredPos, 1 - Math.exp(-dt * 12));
      }

      camera.position.set(smoothPos.x + sx, smoothPos.y + sy, smoothPos.z);
      lookTarget.set(truck.position.x + sx * 0.3, truck.position.y + 0.85 + sy * 0.3, truck.position.z);
      camera.lookAt(lookTarget);
      return;
    }

    const hand = view === 'hand';
    smoothPosInit = true;
    // Aligned to the matte-black Crew Cab Pickup interior (driver eye & driver window!)
    offset.set(hand ? 0.96 : 0.4, hand ? 0.82 : 0.79, hand ? 0.34 : 0.22).applyQuaternion(truck.quaternion);
    camera.position.copy(truck.position).add(offset);
    // Prevent clipping under terrain when the pickup rolls upside-down
    const minY = groundAt(camera.position.x, camera.position.z) + 0.28;
    if (camera.position.y < minY) camera.position.y = minY;
    const handShake = (hand ? 0.005 : 0.0012) + shakeAmp * 0.16;
    euler.set(
      pitch + Math.sin(time * 7.3) * handShake + sy * 0.22,
      yaw + Math.sin(time * 4.1) * handShake + sx * 0.22,
      sx * 0.12,
    );
    camera.quaternion.copy(truck.quaternion).multiply(flip).multiply(lookQuat.setFromEuler(euler));
  }

  return {
    update,
    shift,
    cycleView,
    look,
    get view() {
      return view;
    },
    suspend: (v: boolean) => (suspended = v),
  };
}
