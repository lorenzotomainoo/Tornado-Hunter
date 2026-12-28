export interface TouchActions {
  onPause: () => void;
  onCycleView: () => void;
  onToggleLights: () => boolean;
  onResetTruck: () => void;
  onTogglePhoto: () => void;
  onToggleVideo: () => void;
  onCapture: () => void;
  onZoomStep: (dir: number) => void;
  onNextMount: () => void;
  onWipeLens: () => void;
  onUserInteract?: () => void;
}

export interface TouchSyncState {
  visible: boolean;
  finderOpen: boolean;
  finderMode: 'photo' | 'video';
  recording: boolean;
  lightsOn: boolean;
}

export interface TouchController {
  readonly enabled: boolean;
  readonly throttle: number;
  readonly steer: number;
  readonly handbrake: boolean;
  readonly lookX: number;
  readonly lookY: number;
  sync(state: TouchSyncState): void;
  resetInputs(): void;
}

/** Detects phones / touch-first mobile browsers (plus optional ?mobile=1 query override for testing). */
export function detectMobileBrowser(): boolean {
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(location.search);
  const forced = params.get('mobile');
  if (forced === '1' || forced === 'true') return true;
  if (forced === '0' || forced === 'false') return false;

  const ua = navigator.userAgent || '';
  const uaMobile =
    /Android|webOS|iPhone|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(ua) ||
    Boolean((navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData?.mobile);
  if (uaMobile) return true;

  const hasTouch = navigator.maxTouchPoints > 0 || 'ontouchstart' in window;
  const coarsePrimary = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const shortEdge = Math.min(window.innerWidth, window.innerHeight);
  if (hasTouch && coarsePrimary && shortEdge <= 1024) return true;
  return false;
}

const ICONS = {
  menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  view: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.8-6 10-6 10 6 10 6-3.8 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.8"/></svg>',
  lights: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 6h-2a6 6 0 0 0 0 12h2zM16 8l4-1.5M16 12h4.5M16 16l4 1.5"/></svg>',
  photo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l1.6-2h6.8L17 8h3a1.5 1.5 0 0 1 1.5 1.5v8.5A1.5 1.5 0 0 1 20 19.5H4A1.5 1.5 0 0 1 2.5 18V9.5A1.5 1.5 0 0 1 4 8z"/><circle cx="12" cy="13.5" r="3.2"/></svg>',
  video: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="7" width="13" height="10" rx="2"/><path d="M16 10.5l5-2.5v8l-5-2.5z"/></svg>',
  reset: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.3-5.6L4 8.5M4 4v4.5h4.5"/></svg>',
  mount: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v10M7 20l5-6 5 6M9 14h6"/></svg>',
  wipe: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 18a10 10 0 0 1 16 0M12 18l5-8"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
} as const;

interface StickBinding {
  reset(): void;
}

function bindJoystick(
  zone: HTMLElement,
  knob: HTMLElement,
  onMove: (nx: number, ny: number) => void,
  onInteract?: () => void,
  curvePow = 1.2,
): StickBinding {
  let pointerId: number | null = null;
  let cx = 0;
  let cy = 0;
  let radius = 44;

  const update = (clientX: number, clientY: number) => {
    const dx = clientX - cx;
    const dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    const clamped = Math.min(dist, radius);
    const angle = dist > 0.001 ? Math.atan2(dy, dx) : 0;
    const kx = Math.cos(angle) * clamped;
    const ky = Math.sin(angle) * clamped;
    knob.style.transform = `translate3d(${kx.toFixed(1)}px, ${ky.toFixed(1)}px, 0)`;

    const norm = clamped / Math.max(radius, 1);
    const dead = 0.1;
    if (norm <= dead) {
      onMove(0, 0);
      return;
    }
    const scaled = Math.pow((norm - dead) / (1 - dead), curvePow);
    onMove(Math.cos(angle) * scaled, Math.sin(angle) * scaled);
  };

  const release = () => {
    pointerId = null;
    zone.classList.remove('active');
    knob.style.transform = 'translate3d(0, 0, 0)';
    onMove(0, 0);
  };

  zone.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onInteract?.();
    if (pointerId !== null) return;
    pointerId = e.pointerId;
    try {
      zone.setPointerCapture(e.pointerId);
    } catch {
      /* ignore synthetic pointer */
    }
    const r = zone.getBoundingClientRect();
    cx = r.left + r.width * 0.5;
    cy = r.top + r.height * 0.5;
    radius = Math.max(28, r.width * 0.37);
    zone.classList.add('active');
    update(e.clientX, e.clientY);
  });

  zone.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pointerId) return;
    e.preventDefault();
    e.stopPropagation();
    update(e.clientX, e.clientY);
  });

  const end = (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    release();
  };
  zone.addEventListener('pointerup', end);
  zone.addEventListener('pointercancel', end);
  zone.addEventListener('lostpointercapture', end);

  return { reset: release };
}

/** Best-effort landscape orientation lock on browsers that support it (Android Chrome / PWA). */
function tryLockLandscape(): void {
  try {
    const orient = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
    if (typeof orient?.lock === 'function') {
      void orient.lock('landscape').catch(() => {});
    }
  } catch {
    /* iOS Safari / non-fullscreen browsers fall back to the rotate overlay */
  }
}

export function createTouchControls(actions: TouchActions): TouchController {
  let enabled = detectMobileBrowser();
  let isPortrait = false;
  document.body.classList.toggle('is-mobile', enabled);

  let throttle = 0;
  let steer = 0;
  let lookX = 0;
  let lookY = 0;

  let root: HTMLDivElement | null = null;
  let leftStick: StickBinding | null = null;
  let rightStick: StickBinding | null = null;
  let btnLights: HTMLElement | null = null;
  let btnPhoto: HTMLElement | null = null;
  let btnVideo: HTMLElement | null = null;
  let btnCapture: HTMLElement | null = null;
  let btnCloseFinder: HTMLElement | null = null;
  let driveBar: HTMLElement | null = null;
  let finderBar: HTMLElement | null = null;

  let lastVisible: boolean | null = null;
  let lastFinderOpen: boolean | null = null;
  let lastFinderMode: 'photo' | 'video' | '' = '';
  let lastRecording: boolean | null = null;
  let lastLights: boolean | null = null;

  function resetInputs(): void {
    leftStick?.reset();
    rightStick?.reset();
    throttle = 0;
    steer = 0;
    lookX = 0;
    lookY = 0;
  }

  function syncOrientation(): void {
    const nextPortrait = enabled && window.innerHeight > window.innerWidth;
    if (nextPortrait !== isPortrait) {
      isPortrait = nextPortrait;
      document.body.classList.toggle('is-portrait', isPortrait);
      if (isPortrait) resetInputs();
    }
  }

  function onAnyInteract(): void {
    tryLockLandscape();
    actions.onUserInteract?.();
  }

  function mountDom(): void {
    if (root) return;
    root = document.createElement('div');
    root.id = 'touch-ui';
    root.hidden = true;
    root.innerHTML = `
      <button type="button" class="tc-btn tc-hamburger" data-act="pause" aria-label="Apri opzioni" title="Opzioni">${ICONS.menu}</button>

      <div class="tc-top">
        <div class="tc-bar tc-drive-bar">
          <button type="button" class="tc-btn" data-act="view" aria-label="Cambia visuale" title="Visuale">${ICONS.view}</button>
          <button type="button" class="tc-btn" data-act="lights" aria-label="Fari" title="Fari">${ICONS.lights}</button>
          <button type="button" class="tc-btn" data-act="photo" aria-label="Foto" title="Foto">${ICONS.photo}</button>
          <button type="button" class="tc-btn" data-act="video" aria-label="Video" title="Video">${ICONS.video}</button>
          <button type="button" class="tc-btn" data-act="reset" aria-label="Raddrizza veicolo" title="Raddrizza">${ICONS.reset}</button>
        </div>
        <div class="tc-bar tc-finder-bar" hidden>
          <button type="button" class="tc-pill" data-act="zoom-out" aria-label="Zoom indietro">−</button>
          <button type="button" class="tc-pill" data-act="zoom-in" aria-label="Zoom avanti">+</button>
          <button type="button" class="tc-btn" data-act="mount" aria-label="Cambia supporto" title="Supporto">${ICONS.mount}</button>
          <button type="button" class="tc-btn" data-act="wipe" aria-label="Pulisci lente" title="Pulisci">${ICONS.wipe}</button>
          <button type="button" class="tc-btn tc-close" data-act="close-finder" aria-label="Chiudi fotocamera" title="Chiudi">${ICONS.close}</button>
        </div>
      </div>

      <div class="tc-joy tc-joy-left" aria-label="Joystick guida">
        <div class="tc-joy-ring"></div>
        <div class="tc-joy-knob"></div>
      </div>

      <div class="tc-right-pad">
        <button type="button" class="tc-capture" aria-label="Scatta o registra" hidden><i></i></button>
        <div class="tc-joy tc-joy-right" aria-label="Joystick visuale">
          <div class="tc-joy-ring"></div>
          <div class="tc-joy-knob"></div>
        </div>
      </div>
    `;
    document.body.appendChild(root);

    driveBar = root.querySelector('.tc-drive-bar');
    finderBar = root.querySelector('.tc-finder-bar');
    btnLights = root.querySelector('[data-act="lights"]');
    btnPhoto = root.querySelector('[data-act="photo"]');
    btnVideo = root.querySelector('[data-act="video"]');
    btnCloseFinder = root.querySelector('[data-act="close-finder"]');
    btnCapture = root.querySelector('.tc-capture');

    const leftZone = root.querySelector<HTMLElement>('.tc-joy-left')!;
    const leftKnob = leftZone.querySelector<HTMLElement>('.tc-joy-knob')!;
    const rightZone = root.querySelector<HTMLElement>('.tc-joy-right')!;
    const rightKnob = rightZone.querySelector<HTMLElement>('.tc-joy-knob')!;

    // Left Analog Joystick: smooth vehicle throttle (-ny) and steering (-nx: left = +1, right = -1)
    leftStick = bindJoystick(
      leftZone,
      leftKnob,
      (nx, ny) => {
        throttle = -ny;
        steer = -nx;
      },
      onAnyInteract,
      1.15,
    );

    // Right Analog Joystick: smooth 360° camera look (chase, cab, viewfinder)
    rightStick = bindJoystick(
      rightZone,
      rightKnob,
      (nx, ny) => {
        lookX = nx;
        lookY = ny;
      },
      onAnyInteract,
      1.35,
    );

    // Viewfinder capture (shutter / record)
    btnCapture?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onAnyInteract();
      actions.onCapture();
    });

    // Top bar & hamburger quick actions (fully isolated from joysticks with stopPropagation)
    const bindTap = (sel: string, fn: () => void) => {
      const el = root!.querySelector<HTMLElement>(sel);
      if (!el) return;
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onAnyInteract();
        fn();
      });
    };
    bindTap('[data-act="pause"]', () => {
      resetInputs();
      if (root) root.hidden = true;
      lastVisible = false;
      actions.onPause();
    });
    bindTap('[data-act="view"]', actions.onCycleView);
    bindTap('[data-act="lights"]', () => {
      const on = actions.onToggleLights();
      btnLights?.classList.toggle('on', on);
      lastLights = on;
    });
    bindTap('[data-act="photo"]', actions.onTogglePhoto);
    bindTap('[data-act="video"]', actions.onToggleVideo);
    bindTap('[data-act="reset"]', actions.onResetTruck);
    bindTap('[data-act="zoom-in"]', () => actions.onZoomStep(-1));
    bindTap('[data-act="zoom-out"]', () => actions.onZoomStep(1));
    bindTap('[data-act="mount"]', actions.onNextMount);
    bindTap('[data-act="wipe"]', actions.onWipeLens);
    bindTap('[data-act="close-finder"]', () => {
      if (lastFinderMode === 'video') actions.onToggleVideo();
      else actions.onTogglePhoto();
    });
  }

  function setEnabled(next: boolean): void {
    if (next === enabled && (!next || root)) {
      syncOrientation();
      return;
    }
    enabled = next;
    document.body.classList.toggle('is-mobile', enabled);
    if (enabled) {
      mountDom();
    } else {
      resetInputs();
      if (root) root.hidden = true;
      lastVisible = false;
    }
    syncOrientation();
  }

  if (enabled) mountDom();
  syncOrientation();

  const recheck = () => setEnabled(detectMobileBrowser());
  addEventListener('resize', recheck, { passive: true });
  addEventListener('orientationchange', recheck, { passive: true });
  addEventListener(
    'touchstart',
    () => {
      if (enabled) {
        tryLockLandscape();
        return;
      }
      const params = new URLSearchParams(location.search);
      if (params.get('mobile') === '0' || params.get('mobile') === 'false') return;
      const coarse = window.matchMedia?.('(any-pointer: coarse)').matches ?? false;
      if (coarse && Math.min(window.innerWidth, window.innerHeight) <= 1024) {
        setEnabled(true);
        tryLockLandscape();
      }
    },
    { passive: true },
  );
  addEventListener('blur', resetInputs);

  function sync(state: TouchSyncState): void {
    if (!enabled || !root) return;
    const shouldShow = state.visible && !isPortrait;
    if (shouldShow !== lastVisible) {
      lastVisible = shouldShow;
      root.hidden = !shouldShow;
      if (!shouldShow) resetInputs();
    }
    if (!shouldShow) return;

    if (state.finderOpen !== lastFinderOpen) {
      lastFinderOpen = state.finderOpen;
      if (driveBar) driveBar.hidden = state.finderOpen;
      if (finderBar) finderBar.hidden = !state.finderOpen;
      if (btnCapture) btnCapture.hidden = !state.finderOpen;
      if (btnCloseFinder) btnCloseFinder.hidden = !state.finderOpen;
      root.classList.toggle('finder-open', state.finderOpen);
    }

    if (state.finderMode !== lastFinderMode || state.recording !== lastRecording) {
      lastFinderMode = state.finderMode;
      lastRecording = state.recording;
      btnPhoto?.classList.toggle('on', state.finderOpen && state.finderMode === 'photo');
      btnVideo?.classList.toggle('on', state.finderOpen && state.finderMode === 'video');
      btnCapture?.classList.toggle('video', state.finderMode === 'video');
      btnCapture?.classList.toggle('rec', state.finderMode === 'video' && state.recording);
    }

    if (state.lightsOn !== lastLights) {
      lastLights = state.lightsOn;
      btnLights?.classList.toggle('on', state.lightsOn);
    }
  }

  return {
    get enabled() {
      return enabled;
    },
    get throttle() {
      return enabled && !isPortrait ? throttle : 0;
    },
    get steer() {
      return enabled && !isPortrait ? steer : 0;
    },
    get handbrake() {
      return false;
    },
    get lookX() {
      return enabled && !isPortrait ? lookX : 0;
    },
    get lookY() {
      return enabled && !isPortrait ? lookY : 0;
    },
    sync,
    resetInputs,
  };
}
