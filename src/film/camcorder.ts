import * as THREE from 'three';
import { audio, playShutterSound } from '../audio/audio';
import { t } from '../core/i18n';
import { bound, settings } from '../core/settings';
import type { CaptureReport } from '../net/types';
import type { createTornado } from '../tornado/tornado';
import type { Weather } from '../weather/state';
import { createGallery } from './gallery';
import { createViewfinder, type CameraMode } from './viewfinder';

const MOUNT_KEYS = ['mountHand', 'mountDash', 'mountFoot'] as const;
const SAMPLE_HEIGHTS = [20, 130, 260, 400] as const;
const VIDEO_STARS = [15, 35, 60, 100] as const;
const PHOTO_STARS = [40, 110, 210, 340] as const;
const TAN_HALF_FOV = Math.tan(THREE.MathUtils.degToRad(30));
const RAD_TO_DEG = 180 / Math.PI;
const clamp = THREE.MathUtils.clamp;

function countStars(value: number, thresholds: readonly number[]): number {
  let stars = 1;
  for (let i = 0; i < thresholds.length; i++) {
    if (value >= thresholds[i]!) stars++;
  }
  return stars;
}

export function createCamcorder(
  renderer: THREE.WebGLRenderer,
  weather: Weather,
  tornado: ReturnType<typeof createTornado>,
  onNotify?: (message: string, durationMs?: number) => void,
  onGalleryToggle?: (open: boolean, fromEscape?: boolean) => void,
  onCaptureScore?: (report: CaptureReport) => void,
) {
  const gallery = createGallery(onGalleryToggle);
  const finder = createViewfinder();
  let up = false;
  let mode: CameraMode = 'photo';
  let mount = 0;
  let zoom = 1;
  let yaw = 0;
  let pitch = 0;
  let battery = 100;
  let dirt = 0;
  let time = 0;
  let focus = 0;
  let speed = 0;
  let touched = false;
  let seenContact = false;
  let recorder: MediaRecorder | null = null;
  let seconds = 0;
  let score = 0;
  let pendingPhoto = false;
  let lastPhotoScore = 0;
  let lastPhotoDist = 0;
  let lastPhotoEf = 0;
  let lastPhotoFraming = 0;
  let lastPhotoLabel = '';
  let minVideoDist = Infinity;
  let maxVideoEf = 0;
  let bestVideoFraming = 0;
  let bestVideoLabel = '';
  let lastAppliedZoom = -1;
  let targetFov = 60;

  const walker = new THREE.Vector3();
  const previous = new THREE.Quaternion();
  const target = new THREE.Quaternion();
  const euler = new THREE.Euler(0, 0, 0, 'YXZ');
  const v = new THREE.Vector3();
  const flip = new THREE.Quaternion(0, 1, 0, 0);

  // Lazy FramebufferTexture: allocated ONLY while viewfinder is open and disposed on close to save 14-33MB VRAM!
  let frame: THREE.FramebufferTexture | null = null;
  let frameW = 0;
  let frameH = 0;

  const uniforms = {
    map: { value: null as THREE.FramebufferTexture | null },
    texel: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    blur: { value: 0 },
    dirt: { value: 0 },
    time: { value: 0 },
  };
  const scene = new THREE.Scene();
  scene.matrixWorldAutoUpdate = false;
  const flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.ShaderMaterial({
      uniforms,
      depthTest: false,
      depthWrite: false,
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: /* glsl */ `
          uniform sampler2D map;
          uniform vec2 texel;
          uniform float blur, dirt, time;
          varying vec2 vUv;
          const vec2 RING[8] = vec2[8](
            vec2(1.0, 0.0), vec2(0.707107, 0.707107), vec2(0.0, 1.0), vec2(-0.707107, 0.707107),
            vec2(-1.0, 0.0), vec2(-0.707107, -0.707107), vec2(0.0, -1.0), vec2(0.707107, -0.707107)
          );
          void main() {
            vec3 center = texture2D(map, vUv).rgb;
            vec3 c;
            if (blur < 0.02) {
              // Ultra-clean optical micro-sharpening (preserves 100% native clarity for HD photos & videos!)
              vec3 n = texture2D(map, vUv + vec2(0.0, texel.y)).rgb;
              vec3 s = texture2D(map, vUv - vec2(0.0, texel.y)).rgb;
              vec3 e = texture2D(map, vUv + vec2(texel.x, 0.0)).rgb;
              vec3 w = texture2D(map, vUv - vec2(texel.x, 0.0)).rgb;
              vec3 avg = (n + s + e + w) * 0.25;
              c = clamp(center + (center - avg) * 0.16, 0.0, 1.0);
            } else {
              // Brief ultra-subtle autofocus transition (max 1.8px radius, never smeared!)
              c = center * 0.44;
              vec2 spread = texel * (blur * 1.8);
              for (int i = 0; i < 8; i++) {
                c += texture2D(map, vUv + RING[i] * spread).rgb * 0.07;
              }
            }
            float d = length(vUv - 0.5);
            // Very delicate lens edge vignette only (NO muddy gray wash, NO extra coarse grain!)
            float vig = max(0.0, d - 0.28) * 1.15;
            c *= 1.0 - 0.09 * vig * vig;
            gl_FragColor = vec4(c, 1.0);
          }
        `,
    }),
  );
  quad.matrixAutoUpdate = false;
  quad.frustumCulled = false;
  scene.add(quad);

  function releaseFrameTexture(): void {
    if (frame) {
      frame.dispose();
      frame = null;
      frameW = 0;
      frameH = 0;
      uniforms.map.value = null;
    }
  }

  function stop(): void {
    if (!recorder) return;
    const rec = recorder;
    recorder = null;
    if (rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        /* ignore invalid state */
      }
    }
  }

  function record(): void {
    if (recorder) return stop();
    if (battery <= 0) return;
    if (typeof MediaRecorder === 'undefined' || typeof renderer.domElement.captureStream !== 'function') return;
    // Prefer crisp high-bitrate hardware/fast H.264/VP8 over slow blurry software VP9!
    const type = [
      'video/mp4;codecs=avc1.640028,mp4a.40.2',
      'video/webm;codecs=h264,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9,opus',
      'video/webm',
    ].find((mime) => MediaRecorder.isTypeSupported(mime));
    let stream: MediaStream;
    try {
      stream = renderer.domElement.captureStream(60);
    } catch {
      return;
    }
    const stopVideoTracks = () => {
      // Stop canvas video capture tracks immediately so captureStream(60) doesn't keep encoding in background!
      // (Leave audio tracks untouched since they belong to the shared audio().tape MediaStream.)
      stream.getVideoTracks().forEach((tr) => tr.stop());
    };
    const aud = audio();
    if (aud.ctx.state !== 'running') void aud.ctx.resume().catch(() => {});
    aud.tape.stream.getAudioTracks().forEach((tr) => stream.addTrack(tr));
    const recOpts: MediaRecorderOptions = {
      videoBitsPerSecond: 20_000_000,
      audioBitsPerSecond: 192_000,
    };
    if (type) recOpts.mimeType = type;
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, recOpts);
    } catch {
      stopVideoTracks();
      return;
    }
    const chunks: Blob[] = [];
    seconds = 0;
    score = 0;
    seenContact = false;
    minVideoDist = Infinity;
    maxVideoEf = 0;
    bestVideoFraming = 0;
    bestVideoLabel = '';
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    rec.onerror = () => {
      stopVideoTracks();
      if (recorder === rec) recorder = null;
    };
    rec.onstop = () => {
      stopVideoTracks();
      if (recorder === rec) recorder = null;
      if (chunks.length === 0) return;
      const rate = score / Math.max(seconds, 3);
      const stars = countStars(rate, VIDEO_STARS);
      const savedSeconds = Math.max(1, Math.round(seconds));
      const savedScore = Math.round(score);
      const savedLabel = tornado.label;
      if (savedScore > 0) {
        onCaptureScore?.({
          kind: 'video',
          rawScore: savedScore,
          distance: Number.isFinite(minVideoDist) ? minVideoDist : 0,
          ef: maxVideoEf,
          framing: bestVideoFraming,
          durationSec: Math.round(seconds),
          tornadoLabel: bestVideoLabel || savedLabel,
        });
      }
      const outMime = type?.startsWith('video/mp4') ? 'video/mp4' : 'video/webm';
      void gallery
        .save({
          id: Date.now(),
          kind: 'video',
          score: savedScore,
          stars,
          seconds: savedSeconds,
          label: savedLabel,
          blob: new Blob(chunks, { type: outMime }),
        })
        .then(() => onNotify?.(t('videoSaved'), 2000))
        .catch(() => {});
    };
    // 250ms timeslice prevents bitrate starvation & keyframe blurring on short clips
    try {
      rec.start(250);
      recorder = rec;
    } catch {
      stopVideoTracks();
    }
  }

  function takePhoto(): void {
    if (!up || mode !== 'photo' || pendingPhoto) return;
    playShutterSound();
    finder.flashShutter();
    pendingPhoto = true;
  }

  function openWithMode(camera: THREE.PerspectiveCamera, nextMode: CameraMode): void {
    if (!up) {
      up = true;
      mode = nextMode;
      seconds = 0;
      finder.show(true);
      euler.setFromQuaternion(camera.quaternion);
      yaw = euler.y;
      pitch = euler.x;
      zoom = 1;
      lastAppliedZoom = -1;
      mount = 0;
      focus = 0;
      previous.copy(camera.quaternion);
      return;
    }

    if (mode === nextMode) {
      // Pressing C again in photo mode, or Enter again in video mode, stops & closes camera cleanly
      stop();
      up = false;
      pendingPhoto = false;
      finder.show(false);
      releaseFrameTexture();
    } else {
      // Switching cleanly between Photo (C) and Video (Enter) mode while keeping viewfinder open
      stop();
      mode = nextMode;
      seconds = 0;
    }
  }

  function nextMount(truck: THREE.Object3D): void {
    mount = (mount + 1) % MOUNT_KEYS.length;
    if (mount === 1) {
      yaw = 0;
      pitch = 0;
    } else {
      v.set(0, 0, 1).applyQuaternion(truck.quaternion);
      yaw = Math.atan2(-v.x, -v.z);
    }
    if (mount === 2) walker.set(2.2, 0, 0).applyQuaternion(truck.quaternion).add(truck.position);
  }

  function look(dx: number, dy: number): void {
    if (!up) return;
    const sens = (0.0025 * settings.sensitivity) / zoom;
    yaw -= dx * sens;
    pitch = clamp(pitch - dy * sens, -1.2, 1.2);
  }

  function zoomStep(dir: number): void {
    if (!up) return;
    zoom = clamp(zoom * (dir < 0 ? 1.15 : 1 / 1.15), 1, 10);
    // Tiny, super-fast autofocus lock nudge when zooming (~120ms lock)
    focus = Math.max(focus, 0.25);
  }

  addEventListener(
    'mousemove',
    (e) => {
      if (!up || gallery.open || (e.isTrusted && !document.pointerLockElement)) return;
      look(e.movementX, e.movementY);
    },
    { passive: true },
  );
  addEventListener(
    'wheel',
    (e) => {
      if (!up || gallery.open || (e.isTrusted && !document.pointerLockElement)) return;
      zoomStep(e.deltaY);
    },
    { passive: true },
  );
  addEventListener('mousedown', (e) => {
    if (!up || gallery.open || e.button !== 0) return;
    if (e.isTrusted && !document.pointerLockElement) return;
    if (mode === 'photo') takePhoto();
    else record();
  });

  const finderState = {
    mode: 'photo' as CameraMode,
    recording: false,
    seconds: 0,
    zoom: 1,
    battery: 100,
    hunting: false,
    roll: 0,
    points: 0,
    mount: t(MOUNT_KEYS[0]) as string,
  };

  function computeFrameQuality(camera: THREE.PerspectiveCamera): number {
    const info = tornado.info;
    if (!info) return 0;
    let seen = 0;
    let x = 0;
    for (let i = 0; i < SAMPLE_HEIGHTS.length; i++) {
      v.set(info.x, SAMPLE_HEIGHTS[i]!, info.z).project(camera);
      if (v.z < 1 && Math.abs(v.x) < 1 && Math.abs(v.y) < 1) {
        seen += 0.25;
        x += v.x * 0.25;
      }
    }
    if (!seen) return 0;
    const distance = Math.hypot(info.x - camera.position.x, info.z - camera.position.z) - info.radius;
    const near = distance < 150 ? 1.2 : clamp(1.2 - (distance - 150) / 1200, 0.15, 1.2);
    const thirds = 1 - 0.5 * clamp(Math.abs(Math.abs(x / seen) - 0.33) / 0.6, 0, 1);
    const steady = 1 / (1 + speed * zoom * 1.2);
    return seen * near * thirds * steady * (1 - focus * 0.4) * (1 - dirt * 0.25) * info.strength;
  }

  function rate(camera: THREE.PerspectiveCamera, dt: number): void {
    const info = tornado.info;
    if (!info) return;
    const quality = computeFrameQuality(camera);
    if (quality <= 0) return;
    const dist = Math.max(0, Math.hypot(info.x - camera.position.x, info.z - camera.position.z) - info.radius);
    if (dist < minVideoDist) minVideoDist = dist;
    if (info.ef > maxVideoEf) maxVideoEf = info.ef;
    if (quality > bestVideoFraming) bestVideoFraming = quality;
    bestVideoLabel = tornado.label;
    score += 60 * quality * (1 + info.ef * 0.4) * (info.twins ? 1.5 : 1) * dt;
    if (weather.env.flash.value > 0.5) score += 300 * quality * dt;
    if (info.contact && !seenContact) {
      seenContact = true;
      if (!touched) score += 500;
    }
    touched = info.contact;
  }

  function update(
    camera: THREE.PerspectiveCamera,
    truck: THREE.Object3D,
    keys: Set<string>,
    dt: number,
    groundAt: (x: number, z: number) => number,
    touchMove?: { throttle: number; steer: number },
  ): void {
    time += dt;
    dirt = clamp(dirt + (weather.rain * dt) / 140, 0, 0.6);
    battery = clamp(battery + (up ? -dt / 10 : dt / 2), 0, 100);
    if (battery <= 0) stop();
    if (!up) return;

    // Fast, crisp modern mirrorless autofocus (almost always locked razor-sharp!)
    if (Math.random() < dt * (0.005 + weather.rain * 0.02)) focus = Math.max(focus, 0.22);
    if (focus > 0) {
      focus *= Math.exp(-dt * 12.0);
      if (focus < 0.01) focus = 0;
    }

    const hand = mount !== 1;
    const shake = (hand ? 0.0028 : 0.0008) + weather.storm * 0.0016;
    euler.set(pitch + Math.sin(time * 8.1) * shake, yaw + Math.sin(time * 5.3) * shake, 0);
    target.setFromEuler(euler);
    if (mount === 2) {
      const fwd = clamp(
        (keys.has(bound('KeyW')) || keys.has('ArrowUp') ? 1 : 0) -
          (keys.has(bound('KeyS')) || keys.has('ArrowDown') ? 1 : 0) +
          (touchMove?.throttle ?? 0),
        -1,
        1,
      );
      const strafe = clamp(
        (keys.has(bound('KeyD')) || keys.has('ArrowRight') ? 1 : 0) -
          (keys.has(bound('KeyA')) || keys.has('ArrowLeft') ? 1 : 0) -
          (touchMove?.steer ?? 0),
        -1,
        1,
      );
      if (fwd !== 0 || strafe !== 0) {
        const step = fwd * 3 * dt;
        const side = strafe * 3 * dt;
        const sy = Math.sin(yaw);
        const cy = Math.cos(yaw);
        walker.x += -sy * step + cy * side;
        walker.z += -cy * step - sy * side;
      }
      camera.position.set(walker.x, groundAt(walker.x, walker.z) + 1.7, walker.z);
    } else {
      camera.position
        .set(mount === 1 ? 0 : 1.18, mount === 1 ? 0.77 : 0.84, mount === 1 ? 0.56 : 0.28)
        .applyQuaternion(truck.quaternion)
        .add(truck.position);
      if (mount === 1) target.premultiply(flip).premultiply(truck.quaternion);
    }

    camera.quaternion.copy(previous).slerp(target, 1 - Math.exp(-dt * (hand ? 16 : 32)));
    speed += (camera.quaternion.angleTo(previous) / Math.max(dt, 0.001) - speed) * Math.min(1, dt * 5);
    previous.copy(camera.quaternion);
    if (zoom !== lastAppliedZoom) {
      lastAppliedZoom = zoom;
      targetFov = 2 * Math.atan(TAN_HALF_FOV / zoom) * RAD_TO_DEG;
    }
    if (Math.abs(camera.fov - targetFov) > 0.01) {
      camera.fov = targetFov;
      camera.updateProjectionMatrix();
    }
    camera.updateMatrixWorld();

    if (recorder) {
      seconds += dt;
      rate(camera, dt);
    } else if (pendingPhoto) {
      const info = tornado.info;
      const q = computeFrameQuality(camera);
      if (info && q > 0) {
        lastPhotoScore = Math.round(q * 280 * (1 + info.ef * 0.45) * (info.twins ? 1.4 : 1));
        lastPhotoDist = Math.max(0, Math.hypot(info.x - camera.position.x, info.z - camera.position.z) - info.radius);
        lastPhotoEf = info.ef;
        lastPhotoFraming = q;
        lastPhotoLabel = tornado.label;
      } else {
        lastPhotoScore = 0;
        lastPhotoDist = 0;
        lastPhotoEf = 0;
        lastPhotoFraming = 0;
        lastPhotoLabel = tornado.label;
      }
    }

    euler.setFromQuaternion(camera.quaternion, 'YXZ');
    finderState.mode = mode;
    finderState.recording = !!recorder;
    finderState.seconds = seconds;
    finderState.zoom = zoom;
    finderState.battery = battery;
    finderState.hunting = focus > 0.14;
    finderState.roll = euler.z;
    finderState.points = score;
    finderState.mount = t(MOUNT_KEYS[mount]!);
    finder.update(finderState);
  }

  const size = new THREE.Vector2();
  function render(): void {
    if (!up) return;
    renderer.getDrawingBufferSize(size);
    if (size.x <= 0 || size.y <= 0) return;
    if (!frame || frameW !== size.x || frameH !== size.y) {
      frame?.dispose();
      frame = new THREE.FramebufferTexture(size.x, size.y);
      frame.minFilter = THREE.LinearFilter;
      frame.magFilter = THREE.LinearFilter;
      frame.generateMipmaps = false;
      frameW = size.x;
      frameH = size.y;
      uniforms.map.value = frame;
      uniforms.texel.value.set(1 / size.x, 1 / size.y);
    }
    renderer.copyFramebufferToTexture(frame);
    uniforms.blur.value = focus;
    uniforms.dirt.value = dirt;
    uniforms.time.value = time;
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(scene, flat);
    renderer.autoClear = prevAutoClear;

    // Capture 100% lossless full-resolution PNG synchronously before WebGL swaps backbuffer!
    if (pendingPhoto) {
      pendingPhoto = false;
      const cw = renderer.domElement.width;
      const ch = renderer.domElement.height;
      if (cw > 0 && ch > 0) {
        const savedScore = lastPhotoScore;
        const savedLabel = lastPhotoLabel || tornado.label;
        if (savedScore > 0) {
          onCaptureScore?.({
            kind: 'photo',
            rawScore: Math.round(savedScore),
            distance: lastPhotoDist,
            ef: lastPhotoEf,
            framing: lastPhotoFraming,
            durationSec: 0,
            tornadoLabel: savedLabel,
          });
        }
        const stars = countStars(savedScore, PHOTO_STARS);
        const snap = document.createElement('canvas');
        snap.width = cw;
        snap.height = ch;
        const sCtx = snap.getContext('2d');
        if (sCtx) {
          sCtx.drawImage(renderer.domElement, 0, 0);
          snap.toBlob(
            (blob) => {
              snap.width = 0;
              snap.height = 0;
              if (!blob) return;
              void gallery
                .save({
                  id: Date.now(),
                  kind: 'photo',
                  score: savedScore,
                  stars,
                  seconds: 0,
                  label: savedLabel,
                  blob,
                })
                .then(() => onNotify?.(t('photoSaved'), 2000))
                .catch(() => {});
            },
            'image/png',
          );
        } else {
          snap.width = 0;
          snap.height = 0;
        }
      }
    }
  }

  function shift(dx: number, dz: number): void {
    walker.x -= dx;
    walker.z -= dz;
  }

  return {
    update,
    render,
    shift,
    look,
    zoomStep,
    openPhoto: (camera: THREE.PerspectiveCamera) => openWithMode(camera, 'photo'),
    openVideo: (camera: THREE.PerspectiveCamera) => openWithMode(camera, 'video'),
    takePhoto,
    nextMount,
    record,
    gallery,
    wipe: () => (dirt = 0),
    get up() {
      return up;
    },
    get mode() {
      return mode;
    },
    get recording() {
      return !!recorder;
    },
    get view() {
      return mount === 1 ? 'cab' : 'hand';
    },
    get holdsTruck() {
      return up && mount !== 1;
    },
  };
}
