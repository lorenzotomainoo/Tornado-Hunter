import { bound } from './settings';

// Guards Tab focus escape and turns gamepad input into the same keyboard/mouse events.
// Note: key bindings (bound(action)) and mouse sensitivity (settings.sensitivity) are applied directly
// by main.ts, rig.ts, and camcorder.ts so we never double-remap keys or square mouse sensitivity.
export const pad = { throttle: 0, steer: 0 };

addEventListener(
  'keydown',
  (e) => {
    if (!e.isTrusted || document.body.dataset.binding) return;
    // Never let browser native Tab focus-cycling steal keyboard focus into Chrome's address bar / toolbar!
    if (e.code === 'Tab') e.preventDefault();
  },
  true,
);

const BUTTONS: Record<number, string> = {
  0: 'Space',
  1: 'KeyB',
  2: 'KeyC',
  3: 'KeyV',
  4: 'KeyR',
  5: 'Enter',
  8: 'Tab',
  9: 'KeyP',
};
const held = new Map<number, string>();
const dead = (v = 0) => (Math.abs(v) < 0.15 ? 0 : v);

function releaseGamepad(): void {
  pad.throttle = 0;
  pad.steer = 0;
  if (held.size > 0) {
    held.forEach((code) => {
      if (code) dispatchEvent(new KeyboardEvent('keyup', { code }));
    });
    held.clear();
  }
}

addEventListener('blur', releaseGamepad);

export function pollGamepad(dt: number): void {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return;
  let pads: (Gamepad | null)[];
  try {
    pads = navigator.getGamepads();
  } catch {
    releaseGamepad();
    return;
  }
  let g: Gamepad | null = null;
  for (let i = 0; i < pads.length; i++) {
    const p = pads[i];
    if (p && p.connected) {
      g = p;
      break;
    }
  }
  if (!g) {
    releaseGamepad();
    return;
  }
  pad.steer = -dead(g.axes[0]);
  pad.throttle = (g.buttons[7]?.value ?? 0) - (g.buttons[6]?.value ?? 0);
  const x = dead(g.axes[2]);
  const y = dead(g.axes[3]);
  if (x || y) {
    dispatchEvent(new MouseEvent('mousemove', { movementX: x * dt * 900, movementY: y * dt * 700 }));
  }
  const btns = g.buttons;
  for (let i = 0; i < btns.length; i++) {
    const pressed = btns[i]!.pressed;
    const wasHeld = held.has(i);
    if (pressed === wasHeld) continue;
    const action = BUTTONS[i];
    if (pressed) {
      const mapped = action ? bound(action) : '';
      held.set(i, mapped);
      if (mapped) dispatchEvent(new KeyboardEvent('keydown', { code: mapped }));
      if (i === 12 || i === 13) dispatchEvent(new WheelEvent('wheel', { deltaY: i === 12 ? -100 : 100 }));
    } else {
      const mapped = held.get(i) ?? '';
      held.delete(i);
      if (mapped) dispatchEvent(new KeyboardEvent('keyup', { code: mapped }));
    }
  }
}
