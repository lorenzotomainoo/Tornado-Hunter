import { pad, pollGamepad } from './core/input';
import {
  getLang,
  RADIO_DIRECTIONS,
  t,
  translateHour,
  translateQuality,
  translateTornadoLabel,
  translateWeather,
} from './core/i18n';
import { bound, hydrateSettings, saveSettings, settings } from './core/settings';
import {
  createSound,
  getAudioOutputRms,
  installGlobalUiClickAudio,
  playImpact,
  preloadStormAudio,
  resumeAudio,
  type ImpactMaterial,
} from './audio/audio';
import { createHud, type TornadoAlertData } from './ui/hud';
import { createLeaderboard } from './ui/leaderboard';
import { createLoader } from './ui/loader';
import { createMenu } from './ui/menu';
import { createTouchControls } from './ui/touch';
import { createRemoteVehicles } from './net/remoteVehicles';
import { createMultiplayerRoom } from './net/room';
import { VEHICLE_SYNC_HZ } from './net/types';
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { getAssetLoadProgress, setAssetAnisotropy, setAssetTextureBudget } from './graphics/AssetManager';
import { createSky } from './graphics/CloudRenderer';
import { EnvironmentProps } from './graphics/EnvironmentProps';
import { GraphicsQualityManager } from './graphics/GraphicsQualityManager';
import { LightingSystem } from './graphics/LightingSystem';
import { LightningSystem } from './graphics/LightningSystem';
import { ParticleSystem, type ParticleSmokeEmitter } from './graphics/ParticleSystem';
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
import { TrafficSystem } from './traffic/TrafficSystem';
import { TractorSystem } from './world/TractorSystem';
import { fieldAt } from './world/fields';
import { createWorld } from './world/world';

const urlParams = new URLSearchParams(location.search);
const seed = Number(urlParams.get('seed') ?? 1987) | 0;
const joinCodeParam = urlParams.get('join');
const joinNameParam = urlParams.get('name');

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
  installGlobalUiClickAudio();

  // Phase 1: Hydrate settings, IndexedDB & Rapier WASM in parallel (heavy audio & background GLBs stream AFTER initial reveal!)
  loader.setTarget(14, t('loadPhysics'));
  loader.tick(0.05);
  await Promise.all([hydrateSettings(), warmGalleryStorage(), RAPIER.init()]);

  const qualityManager = new GraphicsQualityManager(renderer, settings.quality, settings.autoQuality);
  activeQualityManager = qualityManager;
  {
    const initProf = qualityManager.profile;
    setAssetTextureBudget(initProf.maxTextureSize, initProf.maxDetailTextureSize);
    setAssetAnisotropy(initProf.anisotropy);
  }
  loader.setTarget(28, t('loadWorld'));
  loader.tick(0.05);

  // Phase 2: Spawn terrain & wheat Web Workers IMMEDIATELY so multi-core chunk building runs in parallel with main-thread setup!
  const roads = createRoads(seed);
  const fixedSpawn = urlParams.has('fixedspawn');
  const spawnPose = fixedSpawn
    ? (() => {
        const yaw = Math.atan2(roads.line(0, 0, 2) - roads.line(0, 0, -2), 4);
        const laneOffset = 2.15;
        return {
          x: roads.line(0, 0, 0) - Math.cos(yaw) * laneOffset,
          z: Math.sin(yaw) * laneOffset,
          yaw,
        };
      })()
    : roads.pickRandomSpawn();

  const weather = createWeather();
  const wind = new WindSystem();
  const lighting = new LightingSystem(renderer, scene);
  const tornado = createTornado(scene, weather.env, wind);
  const wheat = createWheat(scene, seed, weather.env, tornado.shared, wind);
  const world = createWorld(scene, seed, {
    ...weather.env,
    ...tornado.shared,
    trail: { value: wheat.trail.texture },
  });
  // Rebase floating origin & kick off terrain + wheat workers BEFORE constructing heavy props/models/pipeline!
  world.origin.x = Math.round(spawnPose.x / 512) * 512;
  world.origin.z = Math.round(spawnPose.z / 512) * 512;
  world.update(spawnPose.x, spawnPose.z, 4);
  camera.position.set(spawnPose.x - world.origin.x, 4, spawnPose.z - world.origin.z);
  wheat.trail.recentre(spawnPose.x, spawnPose.z);
  wheat.update(camera, world.origin);
  loader.setTarget(38, t('loadWeather'));
  loader.tick(0.05);
  await yieldFrame();

  const sky = createSky(renderer, weather);
  scene.background = sky.texture;
  const rainSystem = new RainSystem(scene, weather, wind);
  const lightning = new LightningSystem(scene);
  const particles = new ParticleSystem(scene, weather);
  const truck = createTruck(scene);
  const mp = createMultiplayerRoom();
  const remoteVehicles = createRemoteVehicles(scene, weather);
  const leaderboard = createLeaderboard();
  const props = new EnvironmentProps(scene, seed, roads, weather, wind);
  const traffic = new TrafficSystem(scene, roads, seed);
  const tractors = new TractorSystem(scene, seed, roads, weather);
  const life = createWorldLife(scene);
  loader.setTarget(48, t('loadPipeline'));
  loader.tick(0.05);
  await yieldFrame();

  postProcess = new PostProcessingPipeline(renderer, scene, camera);
  resize();

  const toast = document.getElementById('toast')!;
  let timer = 0;
  const say = (text: string, durationMs = 1800) => {
    toast.textContent = text;
    toast.style.opacity = '1';
    clearTimeout(timer);
    timer = window.setTimeout(() => (toast.style.opacity = '0'), durationMs);
  };

  const physics = createPhysics(roads, world.origin, weather.env.wet, tornado.sampleVortex);
  loader.setTarget(54, t('loadCam'));
  loader.tick(0.05);
  let suppressPointerLockPauseUntil = 0;
  let menuRef: { readonly visible: boolean } | null = null;
  let touchEnabled = () => false;
  renderer.domElement.tabIndex = -1;
  const film = createCamcorder(
    renderer,
    weather,
    tornado,
    say,
    (open, fromEscape) => {
      suppressPointerLockPauseUntil = performance.now() + 600;
      if (!open && !menuRef?.visible) {
        renderer.domElement.focus({ preventScroll: true });
        if (!fromEscape && !touchEnabled() && typeof renderer.domElement.requestPointerLock === 'function') {
          Promise.resolve(renderer.domElement.requestPointerLock()).catch(() => {});
        }
      }
    },
    (report) => {
      if (mp.isMultiplayer && mp.isPlaying) {
        mp.reportCapture(report);
      }
    },
  );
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
    traffic.applyQuality(profile);
    tractors.applyQuality(profile);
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
  const playerVelBuf = new THREE.Vector3();
  const posCheckBuf = new THREE.Vector3();
  const trafficImpBuf = new THREE.Vector3();
  const trafficSepBuf = new THREE.Vector3();
  const velOutBuf = { x: 0, y: 0, z: 0 };
  const posOutBuf = { x: 0, y: 0, z: 0 };
  const angOutBuf = { x: 0, y: 0, z: 0 };
  const impactOutBuf: { intensity: number; material: ImpactMaterial } = { intensity: 0, material: 'structure' };
  const smokePointsBuf: ParticleSmokeEmitter[] = [];
  const tractorSmokePool: { x: number; y: number; z: number; intensity: number }[] = [];
  const tractorClearFn = (tx: number, tz: number, margin?: number) => props.isClearOfStructures(tx, tz, margin);
  const extraEmittersBuf = {
    plowPoints: tractors.getPlowDustPoints(),
    smokePoints: smokePointsBuf as readonly ParticleSmokeEmitter[],
  };
  const gustTmp = { x: 0, z: 0 };
  const inputBuf = { throttle: 0, steer: 0, handbrake: false };
  const motionCtx: CameraMotionContext = { speed: 0, surface: 'field', windSpeed: 0, tornadoProximity: 0 };
  const blipsBuf: { bearing: number; distance: number; strong: boolean }[] = [];
  const blipItem = { bearing: 0, distance: 0, strong: false };
  const twisterSoundBuf = { distance: 0, pan: 0, kind: '' };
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
  physics.place(spawnPose.x - world.origin.x, spawnPose.z - world.origin.z, spawnPose.yaw);

  if (urlParams.has('debug')) {
    (window as unknown as Record<string, unknown>).__steppaDebug = {
      net: mp,
      getPos: () => ({
        wx: world.origin.x + physics.position.x,
        wy: physics.position.y,
        wz: world.origin.z + physics.position.z,
        speed: physics.state.speed,
        activeColliders: physics.activePropColliderCount,
        totalColliders: props.colliders.length,
        trafficCount: traffic.activeCount,
        remoteVehicleCount: remoteVehicles.activeCount,
        tractorCount: tractors.getColliders().length >> 1,
        loaderActive: loader.active,
        stormAudioLoaded: !!sound?.stormLoaded,
        windAudioLoaded: !!sound?.windLoaded,
        carAudioLoaded: !!sound?.carLoaded,
        impactAudioLoaded: !!sound?.impactAudioLoaded,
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
      getSigns: () => props.getSignStates().map((s) => ({ wx: s.wx, wz: s.wz, knocked: s.knocked, pitch: Number(s.pitch.toFixed(2)), kind: s.kind })),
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
    if (mp.isMultiplayer && !mp.isHost) return;
    const f = camera.getWorldDirection(fwdTmp);
    weather.supercell();
    say(translateTornadoLabel(tornado.spawn(world.origin.x + camera.position.x, world.origin.z + camera.position.z, Math.atan2(f.x, f.z), true)));
    if (mp.isMultiplayer && mp.isHost) {
      mp.broadcastWorldState(weather.getSyncState(), tornado.getSyncState());
    }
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
      say(on ? t('lightsOn') : t('lightsOff'));
      return on;
    },
    onResetTruck: () => {
      fwdTmp.set(0, 0, 1).applyQuaternion(physics.rotation);
      const rx = Number.isFinite(physics.position.x) ? physics.position.x : 0;
      const rz = Number.isFinite(physics.position.z) ? physics.position.z : 0;
      physics.place(rx, rz, Math.atan2(fwdTmp.x, fwdTmp.z));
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
  const activateGameplay = (fromEscape = false) => {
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
  };

  let seedReloadScheduled = false;
  const ensureMatchingSeed = (hostSeed: number) => {
    if (seedReloadScheduled || !mp.isMultiplayer || mp.isHost) return;
    const targetSeed = hostSeed | 0;
    if (targetSeed === seed) return;
    const roomCode = mp.snapshot.code;
    const playerName = mp.selfPlayer?.name || joinNameParam || '';
    if (!roomCode || !playerName) return;
    seedReloadScheduled = true;
    const nextParams = new URLSearchParams(location.search);
    nextParams.set('seed', String(targetSeed));
    nextParams.set('join', roomCode);
    nextParams.set('name', playerName);
    mp.leaveRoom();
    location.search = `?${nextParams.toString()}`;
  };

  const cleanupMultiplayerSession = () => {
    remoteVehicles.clear();
    truck.setPaintColor(null);
    weather.setRemoteControlled(false);
    tornado.setRemoteControlled(false);
    leaderboard.sync(false, [], '', '');
  };

  const menu = createMenu(
    {
      onPlaySolo: (fromEscape = false) => {
        if (mp.isMultiplayer) {
          mp.leaveRoom();
          cleanupMultiplayerSession();
          menu.setMultiplayerStarted(false);
        }
        activateGameplay(fromEscape);
      },
      onResume: (fromEscape = false) => {
        activateGameplay(fromEscape);
      },
      onGallery: () => film.gallery.toggle(),
      onQuality: (q, auto) => {
        qualityManager.setAuto(auto);
        qualityManager.setLevel(q, !auto);
      },
      multiplayer: mp,
      worldSeed: seed,
      onLeaveMultiplayer: () => {
        mp.leaveRoom();
        cleanupMultiplayerSession();
        menu.setMultiplayerStarted(false);
      },
    },
    true,
  );
  menuRef = menu;

  mp.subscribe((snap) => {
    remoteVehicles.syncPlayers(snap.players, snap.selfId);
    const selfP = mp.selfPlayer;
    truck.setPaintColor(snap.active && selfP ? selfP.colorHex : null);
    const isClient = snap.active && snap.role === 'client';
    weather.setRemoteControlled(isClient);
    tornado.setRemoteControlled(isClient);
    if (isClient && snap.seed) {
      ensureMatchingSeed(snap.seed);
    }
    if (!snap.active) {
      remoteVehicles.clear();
      leaderboard.sync(false, [], '', '');
      menu.setMultiplayerStarted(false);
    }
  });

  mp.onRemoteVehicles((snapshots) => {
    remoteVehicles.pushSnapshots(snapshots);
  });

  mp.onWorldSync((pkt) => {
    ensureMatchingSeed(pkt.seed);
    if (mp.isMultiplayer && !mp.isHost) {
      weather.applyRemoteState(pkt.weather);
      tornado.applyRemoteState(pkt.tornado);
    }
  });

  mp.onMatchStart((hostSeed) => {
    ensureMatchingSeed(hostSeed);
    if (seedReloadScheduled) return;
    menu.setMultiplayerStarted(true);
    menu.close();
    activateGameplay(false);
    if (mp.isHost) {
      mp.broadcastWorldState(weather.getSyncState(), tornado.getSyncState());
    }
  });

  mp.onScoreAward((notice) => {
    say(`${notice.playerName} +${notice.delta} pt`, 2400);
  });

  mp.onDisconnect((code, detail) => {
    cleanupMultiplayerSession();
    menu.setMultiplayerStarted(false);
    menu.openMultiplayerError(code, detail);
  });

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
        if (!e.repeat) film.gallery.toggle();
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
        say(on ? t('lightsOn') : t('lightsOff'));
      }
      handled = true;
    } else if (code === bound('KeyR')) {
      if (!e.repeat) {
        fwdTmp.set(0, 0, 1).applyQuaternion(physics.rotation);
        const rx = Number.isFinite(physics.position.x) ? physics.position.x : 0;
        const rz = Number.isFinite(physics.position.z) ? physics.position.z : 0;
        physics.place(rx, rz, Math.atan2(fwdTmp.x, fwdTmp.z));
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
      if (!e.repeat) {
        dbgVisible = !dbgVisible;
        dbg.hidden = !dbgVisible;
        frames = 0;
        since = performance.now();
      }
      handled = true;
    }

    // Dev/weather shortcuts only fire if not overridden by a custom bound action
    // Clients in multiplayer cannot override host-authoritative weather or tornadoes
    if (!handled && !e.repeat) {
      const canControlWorld = !mp.isMultiplayer || mp.isHost;
      if (code === 'KeyG' && canControlWorld) twister();
      else if (code === 'KeyJ' && canControlWorld) {
        tornado.advance();
        if (mp.isMultiplayer && mp.isHost) {
          mp.broadcastWorldState(weather.getSyncState(), tornado.getSyncState());
        }
      } else if (code === 'KeyQ') {
        const prof = qualityManager.cycle();
        settings.quality = prof.level;
        settings.autoQuality = false;
        saveSettings();
        say(`${t('qualityToast')}: ${translateQuality(prof.name)}`);
      } else if (code === 'KeyN' && canControlWorld) {
        weather.next();
        say(translateWeather(weather.name));
        if (mp.isMultiplayer && mp.isHost) {
          mp.broadcastWorldState(weather.getSyncState(), tornado.getSyncState());
        }
      } else if (code === 'KeyT' && canControlWorld) {
        weather.nextHour();
        weather.update(0);
        say(translateHour(weather.hourName));
        if (mp.isMultiplayer && mp.isHost) {
          mp.broadcastWorldState(weather.getSyncState(), tornado.getSyncState());
        }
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
  let shaderCompileStarted = false;
  let shaderCompileDone = false;
  let menuRevealed = false;

  // Kick off parallel WebGL2 shader compilation (KHR_parallel_shader_compile) right away while terrain & pickup load!
  const runParallelCompile = () => {
    if (shaderCompileStarted) return;
    shaderCompileStarted = true;
    const asyncFn = (renderer as THREE.WebGLRenderer & {
      compileAsync?: (s: THREE.Object3D, c: THREE.Camera) => Promise<THREE.Object3D>;
    }).compileAsync;
    if (typeof asyncFn === 'function') {
      void asyncFn
        .call(renderer, scene, camera)
        .catch(() => {})
        .finally(() => {
          shaderCompileDone = true;
        });
    } else {
      shaderCompileDone = true;
    }
  };
  runParallelCompile();
  let lastTrailX = Number.NaN;
  let lastTrailZ = Number.NaN;
  const local = new THREE.Vector3();

  // Install any terrain chunks already finished by workers + build initial props & colliders
  world.update(spawnPose.x, spawnPose.z, 4);
  props.update(0, spawnPose.x, spawnPose.z, world.origin);
  physics.syncPropColliders(props.colliders, props.collidersVersion);

  // Smart 75 FPS cap:
  // - On <= 78 Hz monitors (including 60Hz & 75Hz), run 100% natively at hardware VSync with ZERO skipped frames!
  // - Only engage phase-accumulating 75 FPS throttling on high-refresh monitors (> 78 Hz, e.g. 90/120/144/165/240/360Hz).
  const MAX_FPS = 75;
  const MIN_FRAME_MS = 1000 / MAX_FPS;
  let nextRenderMs = 0;
  let lastRafNow = 0;
  let rafEmaMs = 13.33;
  let rafSamples = 0;
  let curVx = 0;
  let curVy = 0;
  let curVz = 0;
  const VEHICLE_SYNC_INTERVAL = 1 / VEHICLE_SYNC_HZ;
  const WORLD_SYNC_INTERVAL = 0.5;
  let vehicleSyncAccum = 0;
  let worldSyncAccum = 0;
  const localVehicleBuf = {
    wx: 0,
    wy: 0,
    wz: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    vx: 0,
    vy: 0,
    vz: 0,
    steer: 0,
    lights: false,
    braking: false,
  };
  const onSignImpact = (intensity: number) => {
    playImpact(intensity, 'sign');
    // Subtle 4% momentum bleed when shearing a thin steel sign post (realistic feel, never stops the truck!)
    curVx *= 0.96;
    curVz *= 0.96;
    velOutBuf.x = curVx;
    velOutBuf.y = curVy;
    velOutBuf.z = curVz;
    physics.vehicle.chassis().setLinvel(velOutBuf, true);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      keys.clear();
      nextRenderMs = 0;
      lastRafNow = 0;
    }
  });

  renderer.setAnimationLoop((now) => {
    if (lastRafNow > 0) {
      const rawGap = now - lastRafNow;
      if (rawGap > 1.0 && rawGap < 40 && (rafSamples < 8 || rawGap <= rafEmaMs * 1.45)) {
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
    const isMpPlaying = mp.isMultiplayer && mp.isPlaying;
    // In multiplayer, opening the pause menu NEVER stops simulation, weather, tornado, or networking
    const dt = isMpPlaying ? real : menu.visible && sound ? 0 : real; // paused in solo while title stays alive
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
      traffic.shift(shiftX, shiftZ);
      tractors.shift(shiftX, shiftZ);
    }

    let wx = world.origin.x + physics.position.x;
    let wz = world.origin.z + physics.position.z;

    // Update weather & wind field before rendering systems
    weather.update(dt);
    wind.update(dt, weather.storm, weather.rain, weather.hail);

    // Autonomous random tornado spawning once approaching clouds develop into a storm/supercell
    // In multiplayer, only the host spawns tornadoes and broadcasts world state to all peers
    if (
      (!mp.isMultiplayer || mp.isHost) &&
      !loader.active &&
      (!menu.visible || isMpPlaying) &&
      !tornado.active &&
      weather.storm > 0.32 &&
      (calm -= dt) < 0
    ) {
      if (warning <= 0) {
        bearing = Math.random() * Math.PI * 2;
        warning = 12 + Math.random() * 14;
        calm = warning;
        const dirs = RADIO_DIRECTIONS[getLang()];
        sound?.radio(`${t('radioAlert')} ${dirs[Math.round(bearing / (Math.PI / 4)) % 8]}.`);
      } else {
        say(translateTornadoLabel(tornado.spawn(wx, wz, -bearing)));
        warning = 0;
        calm = 35 + Math.random() * 55;
        if (mp.isMultiplayer && mp.isHost) {
          mp.broadcastWorldState(weather.getSyncState(), tornado.getSyncState());
        }
      }
    }

    tornado.update(dt, world.origin, wx, wz);

    // Host broadcasts authoritative weather & tornado state at 2 Hz
    if (mp.isMultiplayer && mp.isHost && (isMpPlaying || mp.snapshot.status === 'lobby')) {
      worldSyncAccum += real;
      if (worldSyncAccum >= WORLD_SYNC_INTERVAL) {
        worldSyncAccum = 0;
        mp.broadcastWorldState(weather.getSyncState(), tornado.getSyncState());
      }
    }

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

    // Stream terrain chunks briskly (4/frame during loading, 1/frame in gameplay), props & Rapier3D colliders
    world.update(wx, wz, loader.active ? 4 : 1);
    props.update(dt, wx, wz, world.origin);
    physics.syncPropColliders(props.colliders, props.collidersVersion);

    // Check loader readiness before heavy simulation/WebGL rendering so GPU compositor keeps loading animations 100% fluid!
    const loadAssets = loader.active ? getAssetLoadProgress() : null;
    const loadTerrain = loader.active ? world.getLoadProgress() : null;
    const loadWorldReady = Boolean(loader.active && loadAssets!.ratio >= 0.99 && loadTerrain!.coreReady && wheat.ready);

    // Run traffic, farm tractors, vehicle collisions & sign impacts BEFORE vehicle/camera rendering (ZERO 1-frame collision lag!)
    const trailDxPre = wx - lastTrailX;
    const trailDzPre = wz - lastTrailZ;
    const trailNeedsStamp = Number.isNaN(trailDxPre) || trailDxPre * trailDxPre + trailDzPre * trailDzPre >= 0.09;
    if (trailNeedsStamp) wheat.trail.recentre(wx, wz);

    if (!loader.active || loadWorldReady) {
      const chassis = physics.vehicle.chassis();
      const lv = chassis.linvel();
      curVx = Number.isFinite(lv.x) ? lv.x : 0;
      curVy = Number.isFinite(lv.y) ? lv.y : 0;
      curVz = Number.isFinite(lv.z) ? lv.z : 0;
      playerVelBuf.set(curVx, curVy, curVz);

      traffic.update(dt, world.origin, physics.position, playerVelBuf, weather, tornado.sampleVortex, camera.position);
      if (dt > 0) {
        const trT = chassis.translation();
        posCheckBuf.set(trT.x, trT.y, trT.z);
        fwdTmp.set(0, 0, 1).applyQuaternion(physics.rotation);
        const playerYaw = Math.atan2(fwdTmp.x, fwdTmp.z);
        trafficImpBuf.set(0, 0, 0);
        trafficSepBuf.set(0, 0, 0);
        let speedMutated = false;

        if (traffic.resolvePlayerCollision(posCheckBuf, playerYaw, playerVelBuf, trafficImpBuf, trafficSepBuf)) {
          // 1. Clean clamped positional separation (prevents overlap/sticking without artificial bounce)
          let sepX = Number.isFinite(trafficSepBuf.x) ? trafficSepBuf.x : 0;
          let sepZ = Number.isFinite(trafficSepBuf.z) ? trafficSepBuf.z : 0;
          const sepMag = Math.hypot(sepX, sepZ);
          if (sepMag > 1e-4) {
            if (sepMag > 0.45) {
              const s = 0.45 / sepMag;
              sepX *= s;
              sepZ *= s;
            }
            posOutBuf.x = trT.x + sepX;
            posOutBuf.y = trT.y;
            posOutBuf.z = trT.z + sepZ;
            chassis.setTranslation(posOutBuf, true);
            physics.position.x += sepX;
            physics.position.z += sepZ;
          }

          // 2. Realistic inelastic momentum exchange (no rubber-ball bounce, never launches upward)
          let impX = Number.isFinite(trafficImpBuf.x) ? trafficImpBuf.x : 0;
          let impY = Number.isFinite(trafficImpBuf.y) ? THREE.MathUtils.clamp(trafficImpBuf.y, -1.5, 2.0) : 0;
          let impZ = Number.isFinite(trafficImpBuf.z) ? trafficImpBuf.z : 0;
          const impHoriz = Math.hypot(impX, impZ);
          if (impHoriz > 18) {
            const s = 18 / impHoriz;
            impX *= s;
            impZ *= s;
          }
          curVx += impX;
          curVy += impY;
          curVz += impZ;
          const totalHoriz = Math.hypot(curVx, curVz);
          if (totalHoriz > 44) {
            const s = 44 / totalHoriz;
            curVx *= s;
            curVz *= s;
          }
          velOutBuf.x = curVx;
          velOutBuf.y = curVy;
          velOutBuf.z = curVz;
          chassis.setLinvel(velOutBuf, true);
          speedMutated = true;

          // 3. Gentle, controllable yaw deflection from off-axis lateral impact component
          if (impHoriz > 1.5) {
            const preFwdSpeed = playerVelBuf.x * fwdTmp.x + playerVelBuf.z * fwdTmp.z;
            const leverSign = preFwdSpeed < -0.8 ? -1 : 1;
            const yawTorque = leverSign * (fwdTmp.z * impX - fwdTmp.x * impZ);
            const yawKick = THREE.MathUtils.clamp(yawTorque * 0.032, -0.42, 0.42);
            const av = chassis.angvel();
            angOutBuf.x = Number.isFinite(av.x) ? av.x : 0;
            angOutBuf.y = THREE.MathUtils.clamp((Number.isFinite(av.y) ? av.y : 0) + yawKick, -1.8, 1.8);
            angOutBuf.z = Number.isFinite(av.z) ? av.z : 0;
            chassis.setAngvel(angOutBuf, true);
          }

          // 4. Vehicle-to-vehicle crash sound scaled by physical impact impulse
          if (impHoriz > 1.05) {
            playImpact(THREE.MathUtils.clamp((impHoriz - 0.8) / 11.0, 0.16, 1.0), 'vehicle');
          }
        }

        tractors.update(dt, world.origin, physics.position, weather, tornado.sampleVortex, wheat.trail, tractorClearFn);

        // Lightweight tangible OBB collision + clean MTV separation & inelastic thud against farm tractors & rear plows
        const tCols = tractors.getColliders();
        const tr = chassis.translation();
        let curPx = tr.x;
        const curPy = tr.y;
        let curPz = tr.z;
        let totalPushX = 0;
        let totalPushZ = 0;
        let velChanged = false;
        let maxTractorImpact = 0;
        for (let ci = 0; ci < tCols.length; ci++) {
          const c = tCols[ci]!;
          if (Math.abs(curPy - c.y) > c.hy + 1.1) continue;
          const dx = curPx - c.x;
          const dz = curPz - c.z;
          const cosY = Math.cos(c.yaw);
          const sinY = Math.sin(c.yaw);
          // Inverse Ry(yaw) world->local: local +X=(cosY,0,-sinY), local +Z=(sinY,0,cosY)
          const lx = dx * cosY - dz * sinY;
          const lz = dx * sinY + dz * cosY;
          const rx = c.hx + 1.15;
          const rz = c.hz + 1.15;
          if (Math.abs(lx) < rx && Math.abs(lz) < rz) {
            const penX = rx - Math.abs(lx);
            const penZ = rz - Math.abs(lz);
            let nx = 0;
            let nz = 0;
            let pen = 0;
            if (penX < penZ) {
              const s = lx >= 0 ? 1 : -1;
              nx = s * cosY;
              nz = -s * sinY;
              pen = penX;
            } else {
              const s = lz >= 0 ? 1 : -1;
              nx = s * sinY;
              nz = s * cosY;
              pen = penZ;
            }
            const push = Math.min(pen * 0.9, 0.45);
            curPx += nx * push;
            curPz += nz * push;
            totalPushX += nx * push;
            totalPushZ += nz * push;

            const vn = curVx * nx + curVz * nz;
            if (vn < 0) {
              const bounce = Math.min(18, -vn * 1.08);
              curVx += nx * bounce;
              curVz += nz * bounce;
              if (bounce > maxTractorImpact) maxTractorImpact = bounce;
              velChanged = true;
            }
          }
        }
        const pushMag = Math.hypot(totalPushX, totalPushZ);
        if (pushMag > 1e-4 && Number.isFinite(pushMag)) {
          if (pushMag > 0.55) {
            const k = 0.55 / pushMag;
            totalPushX *= k;
            totalPushZ *= k;
          }
          posOutBuf.x = tr.x + totalPushX;
          posOutBuf.y = tr.y;
          posOutBuf.z = tr.z + totalPushZ;
          chassis.setTranslation(posOutBuf, true);
          physics.position.x += totalPushX;
          physics.position.z += totalPushZ;
        }
        if (velChanged && Number.isFinite(curVx) && Number.isFinite(curVz)) {
          const totalHoriz = Math.hypot(curVx, curVz);
          if (totalHoriz > 44) {
            const s = 44 / totalHoriz;
            curVx *= s;
            curVz *= s;
          }
          velOutBuf.x = curVx;
          velOutBuf.y = curVy;
          velOutBuf.z = curVz;
          chassis.setLinvel(velOutBuf, true);
          speedMutated = true;
          if (maxTractorImpact > 1.05) {
            playImpact(THREE.MathUtils.clamp((maxTractorImpact - 0.8) / 11.0, 0.16, 1.0), 'vehicle');
          }
        }

        // Static structures, poles, trees, fences, barrels, crates, hay bales & heavy landings
        if (physics.consumeImpact(impactOutBuf)) {
          playImpact(impactOutBuf.intensity, impactOutBuf.material);
        }

        // Refresh world coords post-separation before sign impacts, tire tracks & rendering
        wx = world.origin.x + physics.position.x;
        wz = world.origin.z + physics.position.z;

        // Knockable roadside signs: bend/snap cleanly away from the pickup with the real sign-hit audio!
        props.updateSignImpacts(dt, wx, wz, playerYaw, curVx, curVz, onSignImpact);
        if (speedMutated) {
          physics.state.speed = curVx * fwdTmp.x + curVz * fwdTmp.z;
        }
      } else {
        tractors.update(0, world.origin, physics.position, weather, tornado.sampleVortex, wheat.trail, tractorClearFn);
      }
    }

    // Stamp tire tracks / flattened wheat & sunflowers only when grounded and moved >= 30 cm (< 0.6 texel -> identical continuous track, 2x less CPU!)
    if (trailNeedsStamp) {
      lastTrailX = wx;
      lastTrailZ = wz;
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

    // Update vehicle, headlights, wipers, dashboard speedometer (cab-only GPU upload!), camera rig & camcorder
    // Runs AFTER all collision separation so truck mesh, headlights & camera have ZERO 1-frame clipping lag!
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
    life.update(dt, camera, world.origin, physics.position.y, weather.night, weather.rain, wind);

    // Feed truck headlight cone to wheat, sunflowers & rain shaders
    const hl = truck.telemetry;

    // 18 Hz local vehicle sync + smooth remote player interpolation & live leaderboard
    if (isMpPlaying) {
      vehicleSyncAccum += real;
      if (vehicleSyncAccum >= VEHICLE_SYNC_INTERVAL) {
        vehicleSyncAccum = Math.min(vehicleSyncAccum - VEHICLE_SYNC_INTERVAL, VEHICLE_SYNC_INTERVAL);
        localVehicleBuf.wx = wx;
        localVehicleBuf.wy = physics.position.y;
        localVehicleBuf.wz = wz;
        localVehicleBuf.qx = physics.rotation.x;
        localVehicleBuf.qy = physics.rotation.y;
        localVehicleBuf.qz = physics.rotation.z;
        localVehicleBuf.qw = physics.rotation.w;
        localVehicleBuf.vx = curVx;
        localVehicleBuf.vy = curVy;
        localVehicleBuf.vz = curVz;
        localVehicleBuf.steer = physics.state.steer;
        localVehicleBuf.lights = hl.headlightPower > 0.2;
        localVehicleBuf.braking = hl.braking;
        mp.sendLocalVehicle(localVehicleBuf);
      }
    }
    if (mp.isMultiplayer) {
      remoteVehicles.update(real, camera, world.origin);
      leaderboard.sync(
        !loader.active && !menu.visible && !film.gallery.open && isMpPlaying,
        mp.snapshot.players,
        mp.snapshot.selfId,
        mp.snapshot.code,
      );
    }

    wheat.setHeadlights(hl.headlightPos, hl.headlightDir, hl.headlightPower);
    rainSystem.setHeadlights(hl.headlightPos, hl.headlightDir, hl.headlightPower);
    wheat.update(camera, world.origin, props.structureBounds);

    // Atmospheric weather effects, lightning, particles & dynamic lighting/IBL/shadows
    if (!loader.active || loadWorldReady) {
      smokePointsBuf.length = 0;
      const tSmoke = traffic.damagedSmokePoints;
      for (let si = 0; si < tSmoke.length; si++) smokePointsBuf.push(tSmoke[si]!);
      const trSmoke = tractors.getSmokePoints();
      let poolIdx = 0;
      for (let si = 0; si < trSmoke.length; si++) {
        const s = trSmoke[si]!;
        if (!s.active) continue;
        let slot = tractorSmokePool[poolIdx];
        if (!slot) {
          slot = { x: 0, y: 0, z: 0, intensity: 0.9 };
          tractorSmokePool.push(slot);
        }
        slot.x = s.x;
        slot.y = s.y;
        slot.z = s.z;
        slot.intensity = 0.9;
        smokePointsBuf.push(slot);
        poolIdx++;
      }
      extraEmittersBuf.plowPoints = tractors.getPlowDustPoints();

      lightning.update(dt, camera, sky.cell, weather);
      rainSystem.update(weather, dt);
      particles.update(
        dt,
        physics.position,
        physics.state.speed,
        physics.state.surface,
        hl,
        weather,
        wind,
        groundAt,
        extraEmittersBuf,
      );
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
      twisterSoundBuf.kind = tornado.info?.kindName ?? 'Cono';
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
      soundSceneBuf.paused = !isMpPlaying && menu.visible;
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
    // Wait until async parallel shader compile finishes before the warm-up frame so the loader never stalls!
    const readyToWarmRender = !loader.active || (loadWorldReady && shaderCompileDone);
    if (readyToWarmRender) {
      postProcess!.render(weather);
      glass.render(renderer, film.up ? film.view : rig.view, camera.aspect, truck.telemetry);
      film.render();
    }

    // Track real world, asset, vegetation & shader warm-up readiness behind the minimal loading screen
    if (loader.active) {
      const assets = loadAssets!;
      const terrain = loadTerrain!;
      const vegRatio = wheat.ready ? 1 : 0;
      if (loadWorldReady && shaderCompileDone) warmupFrames++;
      const warmRatio = shaderCompileDone ? Math.min(1, 0.5 + warmupFrames * 0.5) : loadWorldReady ? 0.25 : 0;

      const pct = 54 + assets.ratio * 16 + terrain.ratio * 18 + vegRatio * 6 + warmRatio * 6;
      const phaseMsg =
        assets.ratio < 0.99
          ? t('loadAssets')
          : !terrain.coreReady
          ? t('loadTerrain')
          : !wheat.ready
          ? t('loadFields')
          : t('loadShaders');
      loader.setTarget(pct, phaseMsg);

      const timedOut = now - loadStartMs > 10000;
      if ((loadWorldReady && shaderCompileDone && warmupFrames >= 1) || timedOut) {
        loader.finish();
      }
      loader.tick(real);

      // Reveal minimal title menu cleanly as soon as the loading screen starts its fade-out,
      // then stagger heavy background models (structures, poplars, traffic, tractors) & storm audio seamlessly!
      if (!loader.active && !menuRevealed) {
        menuRevealed = true;
        menu.open();
        if (joinCodeParam && joinNameParam) {
          const cleanParams = new URLSearchParams(location.search);
          cleanParams.delete('join');
          cleanParams.delete('name');
          const qs = cleanParams.toString();
          history.replaceState(
            null,
            '',
            qs ? `${location.pathname}?${qs}${location.hash}` : `${location.pathname}${location.hash}`,
          );
          void mp.joinRoom(joinCodeParam, joinNameParam);
        }
        void preloadStormAudio();
        props.startBackgroundModels();
        window.setTimeout(() => traffic.startBackgroundModels(), 250);
        window.setTimeout(() => tractors.startBackgroundModels(), 600);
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
          `${t('dbgQuality')} ${translateQuality(prof.name)}${qualityManager.auto ? ` (${t('dbgAuto')})` : ''}\n` +
          `${t('dbgParticles')} ${particles.count}\n` +
          `${translateWeather(weather.name)}, ${translateHour(weather.hourName)}\n` +
          `${t('dbgWind')} ${Math.round(windSpeed * 3.6)} km/h | ${t('dbgSurface')} ${physics.state.surface}\n` +
          `${t('dbgPos')} ${wx.toFixed(0)}, ${wz.toFixed(0)} | Seed ${seed}`;
        frames = 0;
        since = now;
      }
    }
  });
}

void start();
