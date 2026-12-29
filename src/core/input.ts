import { ACTIONS, bound, settings } from './settings';

// Remaps keys, scales the mouse and turns gamepad input into the same events. Import before any other listener.
export const pad = { throttle: 0, steer: 0 };

for (const type of ['keydown', 'keyup'] as const)
  addEventListener(type, (e) => {
    if (!e.isTrusted || document.body.dataset.binding) return;
    // Never let browser native Tab focus-cycling steal keyboard focus into Chrome's address bar / toolbar!
    if (e.code === 'Tab') e.preventDefault();
    const action = ACTIONS.find(([a]) => bound(a) === e.code)?.[0];
    if (action === e.code) return;
    if (!action && !ACTIONS.some(([a]) => a === e.code)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (action) dispatchEvent(new KeyboardEvent(type, { code: action, repeat: e.repeat }));
  }, true);

addEventListener('mousemove', (e) => {
  if (!e.isTrusted || settings.sensitivity === 1 || !document.pointerLockElement) return;
  e.stopImmediatePropagation();
  dispatchEvent(new MouseEvent('mousemove', { movementX: e.movementX * settings.sensitivity, movementY: e.movementY * settings.sensitivity }));
}, true);

const BUTTONS: Record<number, string> = { 0: 'Space', 1: 'KeyB', 2: 'KeyC', 3: 'KeyV', 4: 'KeyR', 5: 'Enter', 8: 'Tab', 9: 'KeyP' };
const held = new Set<number>();
const dead = (v = 0) => (Math.abs(v) < 0.15 ? 0 : v);

export function pollGamepad(dt: number): void {
  const g = navigator.getGamepads().find((p) => p);
  if (!g) { pad.throttle = pad.steer = 0; return; }
  pad.steer = -dead(g.axes[0]);
  pad.throttle = (g.buttons[7]?.value ?? 0) - (g.buttons[6]?.value ?? 0);
  const x = dead(g.axes[2]), y = dead(g.axes[3]);
  if (x || y) dispatchEvent(new MouseEvent('mousemove', { movementX: x * dt * 900, movementY: y * dt * 700 }));
  g.buttons.forEach((b, i) => {
    if (b.pressed === held.has(i)) return;
    if (b.pressed) held.add(i); else held.delete(i);
    if (BUTTONS[i]) dispatchEvent(new KeyboardEvent(b.pressed ? 'keydown' : 'keyup', { code: BUTTONS[i] }));
    if (b.pressed && (i === 12 || i === 13)) dispatchEvent(new WheelEvent('wheel', { deltaY: i === 12 ? -100 : 100 }));
  });
}
