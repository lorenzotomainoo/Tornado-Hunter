import { getLang, onLangChange, t } from '../core/i18n';

export type CameraMode = 'photo' | 'video';

export function createViewfinder() {
  const root = document.createElement('div');
  root.id = 'finder';
  root.hidden = true;
  root.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none">
    <path class="grid" d="M33.3 8V92M66.6 8V92M4 33.3H96M4 66.6H96"/>
    <path d="M3 12V5H9M91 5H97V12M97 88V95H91M9 95H3V88"/></svg>
    <div id="shutter-flash"></div>
    <div id="level"></div><div id="rec">FOTO</div><div id="code"></div><div id="zoom"></div>
    <div id="battery"><i></i></div><div id="af">AF</div><div id="points"></div>
    <div id="rec-timer">00:00:00</div><div id="mount"></div>`;
  document.body.appendChild(root);

  const el = (id: string) => root.querySelector<HTMLElement>(`#${id}`)!;
  const rec = el('rec');
  const code = el('code');
  const zoom = el('zoom');
  const level = el('level');
  const af = el('af');
  const points = el('points');
  const recTimer = el('rec-timer');
  const mount = el('mount');
  const shutterEl = el('shutter-flash');
  const charge = root.querySelector<HTMLElement>('#battery i')!;
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);

  let flashTimer = 0;
  let lastShown = false;
  let lastMode: CameraMode | '' = '';
  let lastRec: boolean | null = null;
  let lastSec = -1;
  let lastZoomQ = -1;
  let lastBatPct = -1;
  let lastRollQ = Number.NaN;
  let lastFlat: boolean | null = null;
  let lastHunt: boolean | null = null;
  let lastPts = -1;
  let lastMount = '';
  let lastLang = getLang();
  let lastIsMob: boolean | null = null;

  onLangChange(() => {
    lastLang = '' as typeof lastLang;
  });

  return {
    show(on: boolean) {
      if (lastShown === on) return;
      lastShown = on;
      root.hidden = !on;
      if (!on) {
        clearTimeout(flashTimer);
        shutterEl.classList.remove('flash');
      }
    },
    flashShutter() {
      shutterEl.classList.add('flash');
      clearTimeout(flashTimer);
      flashTimer = window.setTimeout(() => shutterEl.classList.remove('flash'), 55);
    },
    update(s: {
      mode: CameraMode;
      recording: boolean;
      seconds: number;
      zoom: number;
      battery: number;
      hunting: boolean;
      roll: number;
      points: number;
      mount: string;
    }) {
      const modeChanged = s.mode !== lastMode;
      const recOn = s.mode === 'video' && s.recording;
      const recChanged = recOn !== lastRec;
      const curLang = getLang();
      const langChanged = curLang !== lastLang;
      const isMob = document.body.classList.contains('is-mobile');
      const mobChanged = isMob !== lastIsMob;

      if (modeChanged || recChanged || langChanged || mobChanged) {
        if (modeChanged) {
          root.classList.toggle('photo', s.mode === 'photo');
          root.classList.toggle('video', s.mode === 'video');
          lastMode = s.mode;
        }
        if (recChanged) {
          root.classList.toggle('on', recOn);
          lastRec = recOn;
        }
        lastLang = curLang;
        lastIsMob = isMob;
        if (s.mode === 'photo') {
          rec.textContent = t('photoTag');
          code.textContent = isMob ? t('vfTapSnap') : t('vfClickSnap');
        } else {
          rec.textContent = recOn ? 'REC' : t('videoTag');
          code.textContent = isMob ? (recOn ? t('vfRecording') : t('vfTapRec')) : recOn ? t('vfStopClick') : t('vfStartClick');
        }
      }

      if (s.mode === 'video') {
        const secInt = Math.floor(s.seconds);
        if (secInt !== lastSec) {
          lastSec = secInt;
          const hrs = Math.floor(secInt / 3600);
          const mins = Math.floor((secInt % 3600) / 60);
          const secs = secInt % 60;
          recTimer.textContent = `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
        }
      }

      const zoomQ = Math.round(s.zoom * 10);
      if (zoomQ !== lastZoomQ) {
        lastZoomQ = zoomQ;
        zoom.textContent = `${(zoomQ / 10).toFixed(1)}×`;
      }

      const batPct = Math.round(s.battery);
      if (batPct !== lastBatPct) {
        lastBatPct = batPct;
        charge.style.width = `${batPct}%`;
      }

      const rollQ = Math.round(s.roll * 500);
      if (rollQ !== lastRollQ) {
        lastRollQ = rollQ;
        level.style.transform = `translate3d(-50%,0,0) rotate(${(rollQ / 500).toFixed(3)}rad)`;
      }

      const isFlat = Math.abs(s.roll) < 0.02;
      if (isFlat !== lastFlat) {
        lastFlat = isFlat;
        level.classList.toggle('flat', isFlat);
      }

      if (s.hunting !== lastHunt) {
        lastHunt = s.hunting;
        af.classList.toggle('hunt', s.hunting);
      }

      const pts = recOn ? Math.round(s.points) : -2;
      if (pts !== lastPts) {
        lastPts = pts;
        points.textContent = pts >= 0 ? String(pts) : '';
      }

      if (s.mount !== lastMount) {
        lastMount = s.mount;
        mount.textContent = s.mount;
      }
    },
  };
}
