import { syncStaticDomLanguage, t } from '../core/i18n';

export interface LoaderController {
  setTarget(pct: number, message: string): void;
  tick(dt: number): void;
  finish(): void;
  readonly active: boolean;
  readonly displayed: number;
}

/**
 * Minimal atmospheric loading screen matching the DOPPLER pause menu aesthetic.
 * Covers localStorage/IndexedDB transfer, Rapier3D WASM init, PBR/glTF asset loading,
 * terrain chunk generation, vegetation worker sync, and initial WebGL2 shader warm-up.
 */
export function createLoader(): LoaderController {
  syncStaticDomLanguage();
  const root = document.getElementById('loader');
  const fill = document.getElementById('ld-fill');
  const msg = document.getElementById('ld-msg');
  const pctEl = document.getElementById('ld-pct');

  let target = 4;
  let shown = 0;
  let active = Boolean(root);
  let finishing = false;
  let holdUntil = 0;
  let lastTickMs = performance.now();
  let currentMsg = t('loadInit');
  let lastWidthQ = -1;
  let lastPctInt = -1;
  let lastPaintedMsg = '';

  const paint = () => {
    if (!root) return;
    const clamped = Math.max(0, Math.min(100, shown));
    const widthQ = Math.round(clamped * 10);
    if (fill && widthQ !== lastWidthQ) {
      lastWidthQ = widthQ;
      fill.style.width = `${(widthQ / 10).toFixed(1)}%`;
    }
    const pctInt = Math.round(clamped);
    if (pctEl && pctInt !== lastPctInt) {
      lastPctInt = pctInt;
      pctEl.textContent = `${pctInt}%`;
    }
    if (msg && currentMsg !== lastPaintedMsg) {
      lastPaintedMsg = currentMsg;
      msg.textContent = currentMsg;
    }
  };

  paint();

  function setTarget(pct: number, message: string): void {
    if (!active || finishing) return;
    let changed = false;
    if (pct > target) {
      target = Math.min(99, pct);
      changed = true;
    }
    if (message && message !== currentMsg) {
      currentMsg = message;
      changed = true;
    }
    if (changed) paint();
  }

  function finish(): void {
    if (!active || finishing) return;
    finishing = true;
    target = 100;
    currentMsg = t('loadReady');
    paint();
  }

  function tick(_dt: number): void {
    if (!active) return;
    const now = performance.now();
    // Use real wall-clock delta (capped cleanly) so UI easing stays responsive even across shader-compile frames
    const step = Math.min(Math.max((now - lastTickMs) / 1000, 0.016), 0.25);
    lastTickMs = now;
    const speed = finishing ? 14 : 7.5;
    shown += (target - shown) * (1 - Math.exp(-step * speed));
    if (Math.abs(target - shown) < 0.4) shown = target;
    paint();

    if (finishing && shown >= 99.5) {
      shown = 100;
      paint();
      if (holdUntil === 0) holdUntil = now + 180;
      if (now >= holdUntil) {
        active = false;
        if (root) {
          root.classList.add('done');
          window.setTimeout(() => {
            root.hidden = true;
          }, 580);
        }
      }
    }
  }

  return {
    setTarget,
    tick,
    finish,
    get active() {
      return active;
    },
    get displayed() {
      return shown;
    },
  };
}
