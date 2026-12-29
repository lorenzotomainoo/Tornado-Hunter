import { pad, pollGamepad } from './core/input';
import { bound, hydrateSettings, saveSettings, settings } from './core/settings';
import { createSound, getAudioOutputRms, preloadStormAudio, resumeAudio } from './audio/audio';
import { createHud, type TornadoAlertData } from './ui/hud';
import { createLoader } from './ui/loader';
import { createMenu } from './ui/menu';
import { createTouchControls } from './ui/touch';
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { getAssetLoadProgress, setAssetAnisotropy, setAssetTextureBudget } from './graphics/AssetManager';
import { createSky } from './graphics/CloudRenderer';
import { EnvironmentProps } from './graphics/EnvironmentProps';
import { GraphicsQualityManager } from './graphics/GraphicsQualityManager';
import { LightingSystem } from './graphics/LightingSystem';
import { LightningSystem } from './graphics/LightningSystem';
import { ParticleSystem } from './graphics/ParticleSystem';
import { PostProcessingPipeline } from './graphics/PostProcessingPipeline';
import { RainSystem } from './graphics/RainSystem';
import { createTornado } from './graphics/TornadoRenderer';
import { createWheat } from './graphics/VegetationRenderer';
import { createTruck } from './graphics/VehicleRenderer';
import { createWeather } from './graphics/WeatherSystem';
import { WindSystem } from './graphics/WindSystem';
import { createWorldLife } from './graphics/WorldLife';
import { createGlass } from './weather/glass';
import { createCamcorder } from './film/camcorder';
import { warmGalleryStorage } from './film/gallery';
import { createRig, type CameraMotionContext } from './camera/rig';
import { createPhysics } from './vehicle/physics';
import { createRoads } from './roads/roads';
import { fieldAt } from './world/fields';
import { createWorld } from './world/world';

const seed = Number(new URLSearchParams(location.search).get('seed') ?? 1987) | 0;

const renderer = new THREE.WebGLRenderer({
  antialias: false, // PostProcessingPipeline handles SMAA cleanly without wasting 149MB MSAA backbuffer
  powerPreference: 'high-performance',
});
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(65, 1, 0.12, 2800);

const RADIO_DIRS = ['nord', 'nord est', 'est', 'sud est', 'sud', 'sud ovest', 'ovest', 'nord ovest'] as const;

let postProcess: PostProcessingPipeline | null = null;
let activeQualityManager: GraphicsQualityManager | null = null;
let lastWinW = 0;
let lastWinH = 0;
let lastWinDpr = 0;
const resize = () => {
  const w = innerWidth;
  const h = innerHeight;
  if (w <= 0 || h <= 0) return;
  const dpr = activeQualityManager ? activeQualityManager.syncPixelRatio(w, h) : renderer.getPixelRatio();
  if (w !== lastWinW || h !== lastWinH || Math.abs(dpr - lastWinDpr) > 0.01) {
    lastWinW = w;
    lastWinH = h;
    lastWinDpr = dpr;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  postProcess?.resize(w, h);
};
addEventListener('resize', resize);
resize();

const keys = new Set<string>();
const dbg = document.getElementById('dbg')!;
let dbgVisible = !dbg.hidden;
const down = (a: string, b: string) => (keys.has(a) || keys.has(b) ? 1 : 0);

const yieldFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

async function start(): Promise<void> {
  const loader = createLoader();
  const loadStartMs = performance.now();

  // Phase 1: Transfer & verify localStorage settings, IndexedDB gallery storage & preload storm audio
  loader.setTarget(12, 'Caricamento dati locali e audio…');
  loader.tick(0.05);
  await Promise.all([hydrateSettings(), warmGalleryStorage(), preloadStormAudio()]);
  loader.setTarget(20, 'Inizializzazione motore fisico…');
  loader.tick(0.05);
  await yieldFrame();

  // Phase 2: Initialize Rapier3D WASM & apply quality VRAM budget
  await RAPIER.init();
  const qualityManager = new GraphicsQualityManager(renderer, settings.quality, settings.autoQuality);
  activeQualityManager = qualityManager;
  {
    const initProf = qualityManager.profile;
    setAssetTextureBudget(initProf.maxTextureSize, initProf.maxDetailTextureSize);
    setAssetAnisotropy(initProf.anisotropy);
  }
  loader.setTarget(30, 'Costruzione mondo e veicoli…');
  loader.tick(0.05);
  await yieldFrame();

  // Phase 3: Build core world, weather, vehicle, procedural landmarks & post-processing (yielding frames so loader stays smooth)
  const roads = createRoads(seed);
  const weather = createWeather();
  const wind = new WindSystem();
  const lighting = new LightingSystem(renderer, scene);
  const tornado = createTornado(scene, weather.env, wind);
  loader.setTarget(34, 'Preparazione vegetazione e terreno…');
  loader.tick(0.05);
  await yieldFrame();

  const wheat = createWheat(scene, seed, weather.env, tornado.shared, wind);
  const world = createWorld(scene, seed, {
    ...weather.env,
    ...tornado.shared,
    trail: { value: wheat.trail.texture },
  });
  const sky = createSky(renderer, weather);
  scene.background = sky.texture;
  loader.setTarget(40, 'Configurazione meteo e ambiente…');
  loader.tick(0.05);
  await yieldFrame();

  const rainSystem = new RainSystem(scene, weather, wind);
  const lightning = new LightningSystem(scene);
  const particles = new ParticleSystem(scene, weather);
  const props = new EnvironmentProps(scene, seed, roads, weather, wind);
  const life = createWorldLife(scene);
  loader.setTarget(44, 'Pipeline grafica e post-processing…');
  loader.tick(0.05);
  await yieldFrame();

  postProcess = new PostProcessingPipeline(renderer, scene, camera);
  resize();
  loader.setTarget(48, 'Assemblaggio veicolo…');
  loader.tick(0.05);
  await yieldFrame();

  const toast = document.getElementById('toast')!;
  let timer = 0;
  const say = (text: string, durationMs = 1800) => {
    toast.textContent = text;
    toast.style.opacity = '1';
    clearTimeout(timer);
    timer = window.setTimeout(() => (toast.style.opacity = '0'), durationMs);
  };

  const physics = createPhysics(roads, world.origin, weather.env.wet, tornado.sampleVortex);
  const truck = createTruck(scene);
  loader.setTarget(54, 'Preparazione strumenti e fotocamera…');
  loader.tick(0.05);
  await yieldFrame();
  let suppressPointerLockPauseUntil = 0;
  let menuRef: { readonly visible: boolean } | null = null;
  let touchEnabled = () => false;
  renderer.domElement.tabIndex = -1;
  const film = createCamcorder(renderer, weather, tornado, say, (open, fromEscape) => {
    suppressPointerLockPauseUntil = performance.now() + 600;
    if (!open && !menuRef?.visible) {
      renderer.domElement.focus({ preventScroll: true });
      if (!fromEscape && !touchEnabled() && typeof renderer.domElement.requestPointerLock === 'function') {
        Promise.resolve(renderer.domElement.requestPointerLock()).catch(() => {});
      }
    }
  });
  const glass = createGlass(weather);

  // Wire GraphicsQualityManager to EVERY graphical subsystem (deferred on switches so UI responds instantaneously!)
  let initialQualityApplied = false;
  let pendingQualityRaf = 0;
  const applyQualityNow = (profile: typeof qualityManager.profile) => {
    setAssetTextureBudget(profile.maxTextureSize, profile.maxDetailTextureSize);
    setAssetAnisotropy(profile.anisotropy);
    world.applyQuality(profile);
    lighting.applyQuality(profile);
    sky.applyQuality(profile);
    tornado.applyQuality(profile);
    wheat.applyQuality(profile);
    rainSystem.applyQuality(profile);
    particles.applyQuality(profile);
    props.applyQuality(profile);
    truck.applyQuality(profile);
    postProcess?.applyQuality(profile);
    resize();
  };
  qualityManager.subscribe((profile) => {
    if (!initialQualityApplied) {
      initialQualityApplied = true;
      applyQualityNow(profile);
      return;
    }
    if (pendingQualityRaf) cancelAnimationFrame(pendingQualityRaf);
    pendingQualityRaf = requestAnimationFrame(() => {
      pendingQualityRaf = 0;
      applyQualityNow(profile);
    });
  });

  const point = new THREE.Vector3();
  const fwdTmp = new THREE.Vector3();
  const gustTmp = { x: 0, z: 0 };
  const inputBuf = { throttle: 0, steer: 0, handbrake: false };
  const motionCtx: CameraMotionContext = { speed: 0, surface: 'field', windSpeed: 0, tornadoProximity: 0 };
  const blipsBuf: { bearing: number; distance: number; strong: boolean }[] = [];
  const blipItem = { bearing: 0, distance: 0, strong: false };
  const twisterSoundBuf = { distance: 0, pan: 0 };
  const groundSample = { height: 0, asphalt: 40, dirt: 40 };
  const groundAt = (cx: number, cz: number) => roads.sample(cx + world.origin.x, cz + world.origin.z, groundSample).height;
  const soundSceneBuf = {
    paused: false,
    speed: 0,
    throttle: 0,
    grounded: true,
    cab: false,
    wind: 0,
    rain: 0,
    hail: 0,
    storm: 0,
    cover: 0,
    twister: null as { distance: number; pan: number } | null,
  };
  const WHEEL_OFF_Z = [-1.7, -0.6, 0.6, 1.7] as const;
  const WHEEL_OFF_X = [-0.7, 0.7] as const;

  const rig = createRig(camera, renderer.domElement);
  const x0 = roads.line(0, 0, 0);
  physics.place(x0, 0, Math.atan(roads.line(0, 0, 1) - x0));

  if (new URLSearchParams(location.search).has('debug')) {
    (window as unknown as Record<string, unknown>).__steppaDebug = {
      getPos: () => ({
        wx: world.origin.x + physics.position.x,
        wy: physics.position.y,
        wz: world.origin.z + physics.position.z,
        speed: physics.state.speed,
        activeColliders: physics.activePropColliderCount,
        totalColliders: props.colliders.length,
        loaderActive: loader.active,
        stormAudioLoaded: !!sound?.stormLoaded,
        windAudioLoaded: !!sound?.windLoaded,
        carAudioLoaded: !!sound?.carLoaded,
        engineTelemetry: sound?.engineTelemetry ?? null,
        audioOutput: getAudioOutputRms(),
        angvel: physics.angvelMag,
        weatherName: weather.name,
        tornado: tornado.active
          ? { wx: tornado.position.x, wz: tornado.position.y, label: tornado.label, radius: tornado.info?.radius ?? 20 }
          : null,
      }),
      placeWorld: (wx: number, wz: number, yaw: number) => {
        physics.place(wx - world.origin.x, wz - world.origin.z, yaw);
      },
      getColliders: () => props.colliders,
      findField: (targetType: number, startX: number, startZ: number) => {
        for (let r = 20; r <= 700; r += 16) {
          for (let a = 0; a < 24; a++) {
            const ang = (a / 24) * Math.PI * 2;
            const tx = startX + Math.cos(ang) * r;
            const tz = startZ + Math.sin(ang) * r;
            if (fieldAt(seed, tx, tz) !== targetType) continue;
            const s = roads.sample(tx, tz, groundSample);
            if (s.asphalt > 14 && s.dirt > 14) return { wx: tx, wz: tz };
          }
        }
        return null;
      },
    };
  }

  const twister = () => {
    const f = camera.getWorldDirection(fwdTmp);
    weather.supercell();
    say(tornado.spawn(world.origin.x + camera.position.x, world.origin.z + camera.position.z, Math.atan2(f.x, f.z), true));
  };

  // Randomize initial tornado creation delay once storm clouds roll in
  let calm = 14 + Math.random() * 26;
  const hud = createHud();
  const alertBuf: TornadoAlertData = { active: false, warning: false, label: '', ef: 0, distance: 0, bearing: 0, peakWind: 0 };
  let sound: ReturnType<typeof createSound> | undefined;
  let warning = 0;
  let bearing = 0;

  const touch = createTouchControls({
    onPause: () => pause(),
    onCycleView: () => {
      if (!film.up) rig.cycleView();
    },
    onToggleLights: () => {
      const on = truck.toggleHeadlights();
      say(on ? 'Fari accesi' : 'Fari spenti');
      return on;
    },
    onResetTruck: () => {
      fwdTmp.set(0, 0, 1).applyQuaternion(physics.rotation);
      physics.place(physics.position.x, physics.position.z, Math.atan2(fwdTmp.x, fwdTmp.z));
    },
    onTogglePhoto: () => {
      film.openPhoto(camera);
      rig.suspend(film.up);
    },
    onToggleVideo: () => {
      film.openVideo(camera);
      rig.suspend(film.up);
    },
    onCapture: () => {
      if (film.mode === 'photo') film.takePhoto();
      else film.record();
    },
    onZoomStep: (dir) => film.zoomStep(dir),
    onNextMount: () => {
      if (film.up) film.nextMount(truck.root);
    },
    onWipeLens: () => film.wipe(),
    onUserInteract: () => {
      sound ??= createSound();
      resumeAudio();
    },
  });
  const touchSyncBuf = {
    visible: false,
    finderOpen: false,
    finderMode: 'photo' as 'photo' | 'video',
    recording: false,
    lightsOn: false,
  };
  const touchMoveBuf = { throttle: 0, steer: 0 };

  // Keep menu hidden behind the loading screen until the world & assets finish loading
  touchEnabled = () => touch.enabled;
  const menu = createMenu(
    (fromEscape = false) => {
      sound ??= createSound();
      resumeAudio();
      if (fromEscape) {
        // Never call requestPointerLock() inside an Escape keydown (Chrome aborts lock on Esc & bounces back to pause!)
        suppressPointerLockPauseUntil = performance.now() + 600;
        return;
      }
      if (!touch.enabled && typeof renderer.domElement.requestPointerLock === 'function') {
        Promise.resolve(renderer.domElement.requestPointerLock()).catch(() => {});
      }
    },
    () => film.gallery.toggle(),
    (q, auto) => {
      qualityManager.setAuto(auto);
      qualityManager.setLevel(q, !auto);
    },
    true,
  );
  menuRef = menu;

  // Clicking the canvas re-locks Pointer Lock cleanly whenever no UI modal is open (even while viewfinder film.up is open!)
  renderer.domElement.addEventListener('click', () => {
    if (
      !loader.active &&
      !menu.visible &&
      !film.gallery.open &&
      !touch.enabled &&
      !document.pointerLockElement &&
      typeof renderer.domElement.requestPointerLock === 'function'
    ) {
      Promise.resolve(renderer.domElement.requestPointerLock()).catch(() => {});
    }
  });

  // Start with clear open skies ("Sereno"); clouds gradually approach and storms/tornadoes develop randomly!
  weather.update(0);

  const pause = () => {
    if (!loader.active && !menu.visible && !film.gallery.open) {
      keys.clear();
      menu.open();
    }
  };
  document.addEventListener('pointerlockchange', () => {
    if (!document.pointerLockElement && performance.now() >= suppressPointerLockPauseUntil) {
      pause();
    }
  });

  addEventListener('keydown', (e) => {
    if (loader.active) return;
    const code = e.code;
    const tabCode = bound('Tab');
    if (code === 'Escape') {
      const lb = document.getElementById('lightbox');
      if (lb) {
        e.preventDefault();
        lb.remove();
        return;
      }
      if (film.gallery.open) {
        e.preventDefault();
        film.gallery.toggle(true);
        return;
      }
      if (menu.visible) {
        e.preventDefault();
        if (!e.repeat) menu.handleEscape();
        return;
      }
    }
    if (menu.visible) {
      if ((code === tabCode || code === 'Tab') && film.gallery.open) {
        e.preventDefault();
        film.gallery.toggle();
      }
      return;
    }
    if (code === bound('KeyP') || code === 'Escape') {
      e.preventDefault();
      if (!e.repeat) pause();
      return;
    }
    if (code === tabCode) {
      e.preventDefault();
      if (!e.repeat) {
        keys.clear();
        film.gallery.toggle();
      }
      return;
    }
    if (film.gallery.open) return;

    const spaceCode = bound('Space');
    if (code === spaceCode || code === 'Space') e.preventDefault();

    let handled = false;
    if (code === bound('KeyC')) {
      if (!e.repeat) {
        film.openPhoto(camera);
        rig.suspend(film.up);
      }
      handled = true;
    } else if (code === bound('KeyB')) {
      if (!e.repeat && film.up) film.nextMount(truck.root);
      handled = true;
    } else if (code === bound('Enter')) {
      if (!e.repeat) {
        film.openVideo(camera);
        rig.suspend(film.up);
      }
      handled = true;
    } else if (code === bound('KeyX')) {
      film.wipe();
      handled = true;
    } else if (code === bound('KeyV')) {
      if (!e.repeat && !film.up) rig.cycleView();
      handled = true;
    } else if (code === bound('KeyL')) {
      if (!e.repeat) {
        const on = truck.toggleHeadlights();
        say(on ? 'Fari accesi' : 'Fari spenti');
      }
      handled = true;
    } else if (code === bound('KeyR')) {
      if (!e.repeat) {
        fwdTmp.set(0, 0, 1).applyQuaternion(physics.rotation);
        physics.place(physics.position.x, physics.position.z, Math.atan2(fwdTmp.x, fwdTmp.z));
      }
      handled = true;
    } else if (
      code === bound('KeyW') ||
      code === bound('KeyS') ||
      code === bound('KeyA') ||
      code === bound('KeyD') ||
      code === spaceCode
    ) {
      handled = true;
    } else if (code === 'F3') {
      e.preventDefault();
      dbgVisible = !dbgVisible;
      dbg.hidden = !dbgVisible;
      frames = 0;
      since = performance.now();
      handled = true;
    }

    // Dev/weather shortcuts only fire if not overridden by a custom bound action
    if (!handled && !e.repeat) {
      if (code === 'KeyG') twister();
      else if (code === 'KeyJ') tornado.advance();
      else if (code === 'KeyQ') {
        const prof = qualityManager.cycle();
        settings.quality = prof.level;
        settings.autoQuality = false;
        saveSettings();
        say(`Qualità: ${prof.name}`);
      } else if (code === 'KeyN') {
        weather.next();
        say(weather.name);
      } else if (code === 'KeyT') {
        weather.nextHour();
        weather.update(0);
        say(weather.hourName);
      }
    }
    keys.add(code);
  });
  addEventListener('keyup', (e) => keys.delete(e.code));
  addEventListener('blur', () => keys.clear());

  let last = performance.now();
  let frames = 0;
  let since = last;
  let warmupFrames = 0;
  let menuRevealed = false;
  let lastTrailX = Number.NaN;
  let lastTrailZ = Number.NaN;
  const local = new THREE.Vector3();

  // Kick off initial terrain & props streaming gently across yielded frames so the loader stays buttery-smooth
  world.update(x0, 0, 2);
  await yieldFrame();
  props.update(0, x0, 0, world.origin);
  physics.syncPropColliders(props.colliders, props.collidersVersion);
  await yieldFrame();

  // Smart 75 FPS cap:
  // - On <= 78 Hz monitors (including 60Hz & 75Hz), run 100% natively at hardware VSync with ZERO skipped frames!
  // - Only engage phase-accumulating 75 FPS throttling on high-refresh monitors (> 78 Hz, e.g. 90/120/144/165Hz).
  const MAX_FPS = 75;
  const MIN_FRAME_MS = 1000 / MAX_FPS;
  let nextRenderMs = 0;
  let lastRafNow = 0;
  let rafEmaMs = 13.33;
  let rafSamples = 0;

  renderer.setAnimationLoop((now) => {
    if (lastRafNow > 0) {
      const rawGap = now - lastRafNow;
      if (rawGap > 2.5 && rawGap < 40) {
        rafEmaMs = rafSamples < 6 ? rawGap : rafEmaMs + (rawGap - rafEmaMs) * 0.08;
        rafSamples++;
      }
    }
    lastRafNow = now;

    const nativeHz = rafEmaMs > 0.5 ? 1000 / rafEmaMs : 75;
    if (rafSamples >= 8 && nativeHz > MAX_FPS + 3) {
      if (nextRenderMs === 0) {
        nextRenderMs = now + MIN_FRAME_MS;
      } else {
        if (now + 0.6 < nextRenderMs) return;
        nextRenderMs += MIN_FRAME_MS;
        if (nextRenderMs < now - MIN_FRAME_MS) nextRenderMs = now + MIN_FRAME_MS;
      }
    } else {
      nextRenderMs = 0;
    }

    const real = Math.min(Math.max((now - last) / 1000, 0), 0.05);
    last = now;
    pollGamepad(real);
    if (!loader.active) qualityManager.sampleFrame(real);

    const uiSuspended = loader.active || menu.visible || film.gallery.open;
    rig.suspend(uiSuspended || film.up);

    const uiBlocksInput = uiSuspended || film.holdsTruck;
    const dt = menu.visible && sound ? 0 : real; // paused while title stays alive
    const keyW = bound('KeyW');
    inputBuf.throttle = uiBlocksInput
      ? 0
      : THREE.MathUtils.clamp(down(keyW, 'ArrowUp') - down(bound('KeyS'), 'ArrowDown') + pad.throttle + touch.throttle, -1, 1);
    inputBuf.steer = uiBlocksInput
      ? 0
      : THREE.MathUtils.clamp(down(bound('KeyA'), 'ArrowLeft') - down(bound('KeyD'), 'ArrowRight') + pad.steer + touch.steer, -1, 1);
    inputBuf.handbrake = uiBlocksInput || keys.has(bound('Space')) || touch.handbrake;

    // Right virtual joystick smoothly rotates chase/cab camera or camcorder viewfinder
    if (!uiSuspended && (touch.lookX !== 0 || touch.lookY !== 0)) {
      const lookDx = touch.lookX * real * 780;
      const lookDy = touch.lookY * real * 580;
      if (film.up) film.look(lookDx, lookDy);
      else rig.look(lookDx, lookDy);
    }

    physics.update(dt, inputBuf);
    local.copy(physics.position);
    world.rebase(local);
    if (local.x !== physics.position.x || local.z !== physics.position.z) {
      const shiftX = physics.position.x - local.x;
      const shiftZ = physics.position.z - local.z;
      physics.shift(shiftX, shiftZ);
      rig.shift(shiftX, shiftZ);
      film.shift(shiftX, shiftZ);
      particles.shift(shiftX, shiftZ);
    }

    const wx = world.origin.x + physics.position.x;
    const wz = world.origin.z + physics.position.z;

    // Update weather & wind field before rendering systems
    weather.update(dt);
    wind.update(dt, weather.storm, weather.rain, weather.hail);

    // Autonomous random tornado spawning once approaching clouds develop into a storm/supercell
    if (!loader.active && !menu.visible && !tornado.active && weather.storm > 0.32 && (calm -= dt) < 0) {
      if (warning <= 0) {
        bearing = Math.random() * Math.PI * 2;
        warning = 12 + Math.random() * 14;
        calm = warning;
        sound?.radio(`Attenzione, cella in rotazione a ${RADIO_DIRS[Math.round(bearing / (Math.PI / 4)) % 8]}.`);
      } else {
        say(tornado.spawn(wx, wz, -bearing));
        warning = 0;
        calm = 35 + Math.random() * 55;
      }
    }

    tornado.update(dt, world.origin, wx, wz);

    // Compute tornado proximity for atmospheric gloom, visibility reduction & camera rumble
    let tornadoProx = 0;
    if (tornado.active) {
      sky.follow(tornado.position.x, tornado.position.y);
      const distT = Math.hypot(tornado.position.x - wx, tornado.position.y - wz);
      const tInfo = tornado.info;
      const coreR = tInfo ? tInfo.radius : 40;
      tornadoProx = THREE.MathUtils.clamp(1 - (distT - coreR) / 420, 0, 1);
    }
    weather.setTornadoProximity(tornadoProx);

    // Update vehicle, headlights, wipers, dashboard speedometer (cab-only GPU upload!), camera rig & camcorder
    const cab = film.up ? film.view === 'cab' : rig.view === 'cab';
    truck.update(physics, dt, weather, wind, inputBuf, sound?.engineTelemetry ?? null, cab);
    const gust = tornado.wind(physics.position.x, physics.position.z, gustTmp);
    const windSpeed = Math.hypot(gust.x, gust.z) + wind.ambientSpeed;

    motionCtx.speed = physics.state.speed;
    motionCtx.surface = physics.state.surface;
    motionCtx.windSpeed = windSpeed;
    motionCtx.tornadoProximity = tornadoProx;

    // Skip chase/cab rig update while camcorder viewfinder owns the camera (fixes optical zoom drift & saves groundAt + projection matrix!)
    if (!film.up) {
      rig.update(truck.root, dt, groundAt, motionCtx);
    }
    touchMoveBuf.throttle = uiSuspended ? 0 : touch.throttle;
    touchMoveBuf.steer = uiSuspended ? 0 : touch.steer;
    film.update(camera, truck.root, keys, dt, groundAt, touchMoveBuf);
    life.update(dt, camera, world.origin, physics.position.y, weather.night, weather.rain);

    // Stream terrain chunks gently (2/frame during loading so compositor wind stays fluid!), props & Rapier3D colliders
    world.update(wx, wz, loader.active ? 2 : 1);
    props.update(dt, wx, wz, world.origin);
    physics.syncPropColliders(props.colliders, props.collidersVersion);

    // Stamp tire tracks / flattened wheat & sunflowers only when grounded and moved >= 30 cm (< 0.6 texel -> identical continuous track, 2x less CPU!)
    const trailDx = wx - lastTrailX;
    const trailDz = wz - lastTrailZ;
    if (Number.isNaN(trailDx) || trailDx * trailDx + trailDz * trailDz >= 0.09) {
      lastTrailX = wx;
      lastTrailZ = wz;
      wheat.trail.recentre(wx, wz);
      if (physics.state.grounded) {
        for (let zi = 0; zi < WHEEL_OFF_Z.length; zi++) {
          for (let xi = 0; xi < WHEEL_OFF_X.length; xi++) {
            point.set(WHEEL_OFF_X[xi]!, 0, WHEEL_OFF_Z[zi]!).applyQuaternion(physics.rotation);
            wheat.trail.stamp(wx + point.x, wz + point.z, 0.72);
          }
        }
      }
      wheat.trail.flush();
    }

    // Feed truck headlight cone to wheat, sunflowers & rain shaders
    const hl = truck.telemetry;
    wheat.setHeadlights(hl.headlightPos, hl.headlightDir, hl.headlightPower);
    rainSystem.setHeadlights(hl.headlightPos, hl.headlightDir, hl.headlightPower);
    wheat.update(camera, world.origin);

    // Check loader readiness before heavy WebGL rendering so GPU compositor keeps loading animations 100% fluid!
    const loadAssets = loader.active ? getAssetLoadProgress() : null;
    const loadTerrain = loader.active ? world.getLoadProgress() : null;
    const loadWorldReady = Boolean(loader.active && loadAssets!.ratio >= 0.99 && loadTerrain!.coreReady && wheat.ready);

    // Atmospheric weather effects, lightning, particles & dynamic lighting/IBL/shadows
    if (!loader.active || loadWorldReady) {
      lightning.update(dt, camera, sky.cell, weather);
      rainSystem.update(weather, dt);
      particles.update(dt, physics.position, physics.state.speed, physics.state.surface, hl, weather, wind, groundAt);
      lighting.update(dt, weather, physics.position);
      sky.render(camera, world.origin, dt);
    }

    // Compass, radar blips, spatial sound & HUD
    const facing = camera.getWorldDirection(point);
    const heading = Math.atan2(-facing.x, facing.z);
    let twisterSound: { distance: number; pan: number } | null = null;
    blipsBuf.length = 0;
    alertBuf.active = false;
    alertBuf.warning = false;
    if (tornado.active) {
      const dx = tornado.position.x - wx;
      const dz = tornado.position.y - wz;
      const b = Math.atan2(-dx, dz);
      const distance = Math.hypot(dx, dz);
      blipItem.bearing = b;
      blipItem.distance = distance;
      blipItem.strong = true;
      blipsBuf.push(blipItem);
      twisterSoundBuf.distance = distance;
      twisterSoundBuf.pan = Math.sin(b - heading);
      twisterSound = twisterSoundBuf;

      const tInfo = tornado.info;
      alertBuf.active = true;
      alertBuf.label = tInfo ? tInfo.kindName : tornado.label;
      alertBuf.ef = tInfo ? tInfo.ef : 0;
      alertBuf.distance = distance;
      alertBuf.bearing = b;
      alertBuf.peakWind = tInfo ? tInfo.peakWind : 0;
    } else if (warning > 0) {
      blipItem.bearing = bearing;
      blipItem.distance = 1350;
      blipItem.strong = false;
      blipsBuf.push(blipItem);

      alertBuf.warning = true;
      alertBuf.distance = 1350;
      alertBuf.bearing = bearing;
    }

    if (sound) {
      const spd = physics.state.speed;
      const rawTh = inputBuf.throttle;
      const isBraking = physics.state.grounded && rawTh * spd < -1.0;
      soundSceneBuf.paused = menu.visible;
      soundSceneBuf.speed = spd;
      soundSceneBuf.throttle = isBraking ? 0 : Math.min(1, Math.abs(rawTh));
      soundSceneBuf.grounded = physics.state.grounded;
      soundSceneBuf.cab = cab;
      soundSceneBuf.wind = windSpeed;
      soundSceneBuf.rain = weather.rain;
      soundSceneBuf.hail = weather.hail;
      soundSceneBuf.storm = weather.storm;
      soundSceneBuf.cover = weather.env.cover.value;
      soundSceneBuf.twister = twisterSound;
      sound.update(real, soundSceneBuf);
    }
    hud.update(
      dt,
      !loader.active && !menu.visible && !film.up,
      cab,
      heading,
      physics.state.speed,
      windSpeed,
      blipsBuf,
      alertBuf,
      sound?.engineTelemetry ?? null,
    );
    touchSyncBuf.visible = !uiSuspended;
    touchSyncBuf.finderOpen = film.up;
    touchSyncBuf.finderMode = film.mode;
    touchSyncBuf.recording = film.recording;
    touchSyncBuf.lightsOn = hl.headlightPower > 0.2;
    touch.sync(touchSyncBuf);

    // Main HDR render + Post-Processing + Windshield Glass + Camcorder Viewfinder
    if (!loader.active || loadWorldReady) {
      postProcess!.render(weather);
      glass.render(renderer, film.up ? film.view : rig.view, camera.aspect, truck.telemetry);
      film.render();
    }

    // Track real world, asset, vegetation & shader warm-up readiness behind the minimal loading screen
    if (loader.active) {
      const assets = loadAssets!;
      const terrain = loadTerrain!;
      const vegRatio = wheat.ready ? 1 : 0;
      if (loadWorldReady) warmupFrames++;
      const warmRatio = Math.min(1, warmupFrames / 3);

      const pct = 54 + assets.ratio * 16 + terrain.ratio * 18 + vegRatio * 6 + warmRatio * 6;
      const phaseMsg =
        assets.ratio < 0.99
          ? 'Caricamento texture e modelli…'
          : !terrain.coreReady
          ? 'Generazione terreno…'
          : !wheat.ready
          ? 'Preparazione campi e vegetazione…'
          : 'Compilazione atmosfera e shader…';
      loader.setTarget(pct, phaseMsg);

      const timedOut = now - loadStartMs > 10000;
      if ((loadWorldReady && warmupFrames >= 3) || timedOut) {
        loader.finish();
      }
      loader.tick(real);

      // Reveal minimal title menu cleanly as soon as the loading screen starts its fade-out
      if (!loader.active && !menuRevealed) {
        menuRevealed = true;
        menu.open();
      }
    }

    if (dbgVisible) {
      frames++;
      if (now - since > 500) {
        const prof = qualityManager.profile;
        const fps = Math.round((frames * 1000) / (now - since));
        const hz = Math.round(nativeHz);
        dbg.textContent =
          `FPS ${fps} / ${hz}Hz (${qualityManager.frameTimeMs.toFixed(1)} ms)\n` +
          `Draw call ${postProcess!.sceneCalls} | Tris ${Math.round(postProcess!.sceneTriangles / 1000)}k\n` +
          `Qualità ${prof.name}${qualityManager.auto ? ' (Auto)' : ''}\n` +
          `Particelle ${particles.count}\n` +
          `${weather.name}, ${weather.hourName}\n` +
          `Vento ${Math.round(windSpeed * 3.6)} km/h | Fondo ${physics.state.surface}\n` +
          `Posizione ${wx.toFixed(0)}, ${wz.toFixed(0)} | Seed ${seed}`;
        frames = 0;
        since = now;
      }
    }
  });
}

void start();
