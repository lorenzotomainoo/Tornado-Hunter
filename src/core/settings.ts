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

export type Lang = 'it' | 'en';

export const settings = {
  language: 'it' as Lang,
  volume: 0.8,
  ambientVolume: 0.85,
  sensitivity: 1,
  traffic: 0.6,
  mph: false,
  quality: 2, // 0 Low .. 4 Cinematic
  autoQuality: false,
  keys: {} as Record<string, string>,
};

const VALID_ACTIONS = new Set(ACTIONS.map(([a]) => a));

export function loadSettings(): void {
  let hasSavedQuality = false;
  try {
    const raw = localStorage.getItem('steppa');
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (obj.language === 'it' || obj.language === 'en') settings.language = obj.language;
        if (typeof obj.volume === 'number' && Number.isFinite(obj.volume)) settings.volume = obj.volume;
        if (typeof obj.ambientVolume === 'number' && Number.isFinite(obj.ambientVolume)) settings.ambientVolume = obj.ambientVolume;
        if (typeof obj.sensitivity === 'number' && Number.isFinite(obj.sensitivity)) settings.sensitivity = obj.sensitivity;
        if (typeof obj.traffic === 'number' && Number.isFinite(obj.traffic)) settings.traffic = obj.traffic;
        if (typeof obj.mph === 'boolean') settings.mph = obj.mph;
        if (typeof obj.quality === 'number' && Number.isFinite(obj.quality)) {
          hasSavedQuality = true;
          settings.quality = obj.quality;
        }
        if (typeof obj.autoQuality === 'boolean') settings.autoQuality = obj.autoQuality;
        if (obj.keys && typeof obj.keys === 'object' && !Array.isArray(obj.keys)) {
          const cleanKeys: Record<string, string> = {};
          for (const [k, v] of Object.entries(obj.keys as Record<string, unknown>)) {
            if (VALID_ACTIONS.has(k) && typeof v === 'string' && v.length > 0 && v.length <= 32) {
              cleanKeys[k] = v;
            }
          }
          settings.keys = cleanKeys;
        }
      }
    }
  } catch {
    /* defaults */
  }
  if (!hasSavedQuality && typeof navigator !== 'undefined') {
    const isPhone =
      /Android|webOS|iPhone|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(navigator.userAgent || '') ||
      (window.matchMedia?.('(pointer: coarse)').matches && Math.min(window.innerWidth, window.innerHeight) <= 1024);
    if (isPhone) {
      settings.quality = 0;
      settings.autoQuality = true;
    }
  }
  if (settings.language !== 'it' && settings.language !== 'en') settings.language = 'it';
  if (typeof settings.volume !== 'number' || !Number.isFinite(settings.volume)) settings.volume = 0.8;
  else settings.volume = Math.max(0, Math.min(1, settings.volume));
  if (typeof settings.ambientVolume !== 'number' || !Number.isFinite(settings.ambientVolume)) settings.ambientVolume = 0.85;
  else settings.ambientVolume = Math.max(0, Math.min(1, settings.ambientVolume));
  if (typeof settings.sensitivity !== 'number' || !Number.isFinite(settings.sensitivity)) settings.sensitivity = 1;
  else settings.sensitivity = Math.max(0.3, Math.min(2.5, settings.sensitivity));
  if (typeof settings.traffic !== 'number' || !Number.isFinite(settings.traffic)) settings.traffic = 0.6;
  else settings.traffic = Math.max(0, Math.min(1, settings.traffic));
  if (typeof settings.quality !== 'number' || !Number.isFinite(settings.quality)) settings.quality = 2;
  else settings.quality = Math.max(0, Math.min(4, Math.round(settings.quality)));
  settings.mph = settings.mph === true;
  settings.autoQuality = settings.autoQuality === true;
  if (!settings.keys || typeof settings.keys !== 'object' || Array.isArray(settings.keys)) {
    settings.keys = {};
  }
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
