export const ACTIONS: [string, string][] = [
  ['KeyW', 'Avanti'],
  ['KeyS', 'Indietro'],
  ['KeyA', 'Sinistra'],
  ['KeyD', 'Destra'],
  ['Space', 'Freno'],
  ['KeyR', 'Raddrizza'],
  ['KeyL', 'Fari'],
  ['KeyV', 'Visuale'],
  ['KeyC', 'Foto'],
  ['KeyB', 'Supporto'],
  ['Enter', 'Video'],
  ['KeyX', 'Pulisci'],
  ['Tab', 'Galleria'],
  ['KeyP', 'Pausa'],
];

export const settings = {
  volume: 0.8,
  ambientVolume: 0.85,
  sensitivity: 1,
  mph: false,
  quality: 2, // 0 Low .. 4 Cinematic
  autoQuality: false,
  keys: {} as Record<string, string>,
};

export function loadSettings(): void {
  try {
    const raw = localStorage.getItem('steppa');
    if (raw) Object.assign(settings, JSON.parse(raw));
  } catch {
    /* defaults */
  }
  if (typeof settings.volume !== 'number' || !Number.isFinite(settings.volume)) settings.volume = 0.8;
  if (typeof settings.ambientVolume !== 'number' || !Number.isFinite(settings.ambientVolume)) settings.ambientVolume = 0.85;
}

loadSettings();

export async function hydrateSettings(): Promise<void> {
  loadSettings();
  // Yield one microtask/frame tick so the loading UI paints cleanly before heavy init starts
  await new Promise<void>((r) => requestAnimationFrame(() => r()));
}

export function saveSettings(): void {
  try {
    localStorage.setItem('steppa', JSON.stringify(settings));
  } catch {
    /* private mode */
  }
}

export const bound = (action: string) => settings.keys[action] ?? action;
