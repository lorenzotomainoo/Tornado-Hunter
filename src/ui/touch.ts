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
  // Touch tablets & phones with coarse primary pointer
  if (hasTouch && coarsePrimary && shortEdge <= 1024) return true;
  return false;
}

const ICONS = {
  up: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6l-6 7h12z"/></svg>',
  down: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 18l-6-7h12z"/></svg>',
  left: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12l7-6v12z"/></svg>',
  right: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 12l-7-6v12z"/></svg>',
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

export function createTouchControls(actions: TouchActions): TouchController {
  let enabled = detectMobileBrowser();
  document.body.classList.toggle('is-mobile', enabled);

  let throttle = 0;
  let steer = 0;
  let handbrake = false;
  let lookX = 0;
  let lookY = 0;

  let root: HTMLDivElement | null = null;
  let btnUp: HTMLElement | null = null;
  let btnDown: HTMLElement | null = null;
  let btnLeft: HTMLElement | null = null;
  let btnRight: HTMLElement | null = null;
  let btnBrake: HTMLElement | null = null;
  let btnLights: HTMLElement | null = null;
  let btnPhoto: HTMLElement | null = null;
  let btnVideo: HTMLElement | null = null;
  let btnCapture: HTMLElement | null = null;
  let btnCloseFinder: HTMLElement | null = null;
  let driveBar: HTMLElement | null = null;
  let finderBar: HTMLElement | null = null;
  let joyZone: HTMLElement | null = null;
  let joyKnob: HTMLElement | null = null;

  let lastVisible: boolean | null = null;
  let lastFinderOpen: boolean | null = null;
  let lastFinderMode: 'photo' | 'video' | '' = '';
  let lastRecording: boolean | null = null;
  let lastLights: boolean | null = null;

  let dpadPointerId: number | null = null;
  let joyPointerId: number | null = null;
  let brakePointerId: number | null = null;
  let joyCenterX = 0;
  let joyCenterY = 0;
  let joyRadius = 46;

  function setDpadState(up: boolean, down: boolean, left: boolean, right: boolean): void {
    throttle = (up ? 1 : 0) - (down ? 1 : 0);
    steer = (left ? 1 : 0) - (right ? 1 : 0);
    btnUp?.classList.toggle('active', up);
    btnDown?.classList.toggle('active', down);
    btnLeft?.classList.toggle('active', left);
    btnRight?.classList.toggle('active', right);
  }

  function updateDpadFromPoint(clientX: number, clientY: number, padEl: HTMLElement): void {
    const r = padEl.getBoundingClientRect();
    const cx = r.left + r.width * 0.5;
    const cy = r.top + r.height * 0.5;
    const nx = (clientX - cx) / (r.width * 0.5);
    const ny = (clientY - cy) / (r.height * 0.5);
    const mag = Math.hypot(nx, ny);
    if (mag < 0.18) {
      setDpadState(false, false, false, false);
      return;
    }
    // Generous diagonal sectors so holding Up + sliding Left/Right steers smoothly while accelerating!
    const up = ny < -0.26;
    const down = ny > 0.26;
    const left = nx < -0.26;
    const right = nx > 0.26;
    setDpadState(up, down, left, right);
  }

  function updateJoystickFromPoint(clientX: number, clientY: number): void {
    const dx = clientX - joyCenterX;
    const dy = clientY - joyCenterY;
    const dist = Math.hypot(dx, dy);
    const clamped = Math.min(dist, joyRadius);
    const angle = dist > 0.001 ? Math.atan2(dy, dx) : 0;
    const kx = Math.cos(angle) * clamped;
    const ky = Math.sin(angle) * clamped;

    if (joyKnob) {
      joyKnob.style.transform = `translate3d(${kx.toFixed(1)}px, ${ky.toFixed(1)}px, 0)`;
    }

    const normDist = clamped / Math.max(joyRadius, 1);
    const deadzone = 0.1;
    if (normDist <= deadzone) {
      lookX = 0;
      lookY = 0;
      return;
    }
    const scaled = (normDist - deadzone) / (1 - deadzone);
    // Slight nonlinear precision curve: gentle micro-aiming near center, responsive sweep at full tilt
    const curved = Math.pow(scaled, 1.35);
    lookX = Math.cos(angle) * curved;
    lookY = Math.sin(angle) * curved;
  }

  function releaseJoystick(): void {
    joyPointerId = null;
    lookX = 0;
    lookY = 0;
    joyZone?.classList.remove('active');
    if (joyKnob) joyKnob.style.transform = 'translate3d(0, 0, 0)';
  }

  function resetInputs(): void {
    dpadPointerId = null;
    brakePointerId = null;
    handbrake = false;
    btnBrake?.classList.remove('active');
    setDpadState(false, false, false, false);
    releaseJoystick();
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

      <div class="tc-dpad" aria-label="Frecce direzionali">
        <span class="tc-arrow tc-up" data-dir="up">${ICONS.up}</span>
        <span class="tc-arrow tc-down" data-dir="down">${ICONS.down}</span>
        <span class="tc-arrow tc-left" data-dir="left">${ICONS.left}</span>
        <span class="tc-arrow tc-right" data-dir="right">${ICONS.right}</span>
        <span class="tc-dpad-core"></span>
      </div>

      <div class="tc-right-pad">
        <button type="button" class="tc-brake" aria-label="Freno a mano">FRENO</button>
        <button type="button" class="tc-capture" aria-label="Scatta o registra" hidden><i></i></button>
        <div class="tc-joy" aria-label="Joystick visuale">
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
    btnBrake = root.querySelector('.tc-brake');
    btnCapture = root.querySelector('.tc-capture');

    const dpad = root.querySelector<HTMLElement>('.tc-dpad')!;
    btnUp = dpad.querySelector('.tc-up');
    btnDown = dpad.querySelector('.tc-down');
    btnLeft = dpad.querySelector('.tc-left');
    btnRight = dpad.querySelector('.tc-right');

    joyZone = root.querySelector<HTMLElement>('.tc-joy')!;
    joyKnob = root.querySelector<HTMLElement>('.tc-joy-knob')!;

    // Left D-Pad: supports single tap on any arrow OR sliding thumb smoothly across diagonals
    dpad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      actions.onUserInteract?.();
      if (dpadPointerId !== null) return;
      dpadPointerId = e.pointerId;
      try {
        dpad.setPointerCapture(e.pointerId);
      } catch {
        /* ignore synthetic pointer */
      }
      updateDpadFromPoint(e.clientX, e.clientY, dpad);
    });
    dpad.addEventListener('pointermove', (e) => {
      if (e.pointerId !== dpadPointerId) return;
      e.preventDefault();
      updateDpadFromPoint(e.clientX, e.clientY, dpad);
    });
    const endDpad = (e: PointerEvent) => {
      if (e.pointerId !== dpadPointerId) return;
      dpadPointerId = null;
      setDpadState(false, false, false, false);
    };
    dpad.addEventListener('pointerup', endDpad);
    dpad.addEventListener('pointercancel', endDpad);
    dpad.addEventListener('lostpointercapture', endDpad);

    // Right Analog Joystick: smooth 360° camera look (chase, cab, viewfinder)
    joyZone.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      actions.onUserInteract?.();
      if (joyPointerId !== null) return;
      joyPointerId = e.pointerId;
      try {
        joyZone!.setPointerCapture(e.pointerId);
      } catch {
        /* ignore synthetic pointer */
      }
      const r = joyZone!.getBoundingClientRect();
      joyCenterX = r.left + r.width * 0.5;
      joyCenterY = r.top + r.height * 0.5;
      joyRadius = Math.max(28, r.width * 0.37);
      joyZone!.classList.add('active');
      updateJoystickFromPoint(e.clientX, e.clientY);
    });
    joyZone.addEventListener('pointermove', (e) => {
      if (e.pointerId !== joyPointerId) return;
      e.preventDefault();
      updateJoystickFromPoint(e.clientX, e.clientY);
    });
    const endJoy = (e: PointerEvent) => {
      if (e.pointerId !== joyPointerId) return;
      releaseJoystick();
    };
    joyZone.addEventListener('pointerup', endJoy);
    joyZone.addEventListener('pointercancel', endJoy);
    joyZone.addEventListener('lostpointercapture', endJoy);

    // Handbrake hold button
    btnBrake?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      actions.onUserInteract?.();
      brakePointerId = e.pointerId;
      handbrake = true;
      btnBrake?.classList.add('active');
      try {
        btnBrake?.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    });
    const endBrake = (e: PointerEvent) => {
      if (e.pointerId !== brakePointerId) return;
      brakePointerId = null;
      handbrake = false;
      btnBrake?.classList.remove('active');
    };
    btnBrake?.addEventListener('pointerup', endBrake);
    btnBrake?.addEventListener('pointercancel', endBrake);
    btnBrake?.addEventListener('lostpointercapture', endBrake);

    // Viewfinder capture (shutter / record)
    btnCapture?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      actions.onUserInteract?.();
      actions.onCapture();
    });

    // Top bar quick actions
    const bindTap = (sel: string, fn: () => void) => {
      const el = root!.querySelector<HTMLElement>(sel);
      if (!el) return;
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        actions.onUserInteract?.();
        fn();
      });
    };
    bindTap('[data-act="pause"]', () => {
      resetInputs();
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
    if (next === enabled && (!next || root)) return;
    enabled = next;
    document.body.classList.toggle('is-mobile', enabled);
    if (enabled) {
      mountDom();
    } else {
      resetInputs();
      if (root) root.hidden = true;
      lastVisible = false;
    }
  }

  if (enabled) mountDom();

  // Dynamic detection: if a phone user switches orientation, resizes DevTools to mobile, or taps on a coarse touch screen
  const recheck = () => setEnabled(detectMobileBrowser());
  addEventListener('resize', recheck, { passive: true });
  addEventListener('orientationchange', recheck, { passive: true });
  addEventListener(
    'touchstart',
    () => {
      if (enabled) return;
      const params = new URLSearchParams(location.search);
      if (params.get('mobile') === '0' || params.get('mobile') === 'false') return;
      const coarse = window.matchMedia?.('(any-pointer: coarse)').matches ?? false;
      if (coarse && Math.min(window.innerWidth, window.innerHeight) <= 1024) {
        setEnabled(true);
      }
    },
    { passive: true },
  );
  addEventListener('blur', resetInputs);

  function sync(state: TouchSyncState): void {
    if (!enabled || !root) return;
    if (state.visible !== lastVisible) {
      lastVisible = state.visible;
      root.hidden = !state.visible;
      if (!state.visible) resetInputs();
    }
    if (!state.visible) return;

    if (state.finderOpen !== lastFinderOpen) {
      lastFinderOpen = state.finderOpen;
      if (driveBar) driveBar.hidden = state.finderOpen;
      if (finderBar) finderBar.hidden = !state.finderOpen;
      if (btnBrake) btnBrake.hidden = state.finderOpen;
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
      return enabled ? throttle : 0;
    },
    get steer() {
      return enabled ? steer : 0;
    },
    get handbrake() {
      return enabled ? handbrake : false;
    },
    get lookX() {
      return enabled ? lookX : 0;
    },
    get lookY() {
      return enabled ? lookY : 0;
    },
    sync,
    resetInputs,
  };
}
