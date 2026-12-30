import { COMPASS_POINTS, getLang, onLangChange, t, translateTornadoKind } from '../core/i18n';
import { settings } from '../core/settings';

const icon = (d: string) => `<svg viewBox="0 0 24 24"><path d="${d}"/></svg>`;
const RADAR_RINGS = [50, 100, 150] as const;
const TWO_PI = Math.PI * 2;
const QUARTER_PI = Math.PI / 4;

export interface TornadoAlertData {
  active: boolean;
  warning: boolean;
  label: string;
  ef: number;
  distance: number;
  bearing: number;
  peakWind: number;
}

export function createHud() {
  const root = document.createElement('div');
  root.id = 'hud';
  root.innerHTML = `<div id="tornado-alert" class="fade">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 3L2.5 19.5h19L12 3z"/>
        <path d="M8.5 11.2h7M9.7 13.8h4.6M10.9 16.4h2.2"/>
      </svg>
      <div class="ta-body">
        <span class="ta-title"></span>
        <span class="ta-data"></span>
      </div>
    </div>
    <div id="compass" class="fade">${'<span></span>'.repeat(8)}</div>
    <canvas id="radar" class="fade" width="320" height="320"></canvas>
    <div id="meters">
      <p id="gust" class="fade">${icon('M3 9h11a3 3 0 1 0-3-3M3 14h16a3 3 0 1 1-3 3M3 19h7')}<b></b></p>
      <div id="tacho" class="fade" aria-label="Tachimetro">
        <canvas id="tacho-cv" width="240" height="240"></canvas>
      </div>
    </div>`;
  document.body.appendChild(root);

  const alertEl = root.querySelector<HTMLElement>('#tornado-alert')!;
  const alertTitle = alertEl.querySelector<HTMLElement>('.ta-title')!;
  const alertData = alertEl.querySelector<HTMLElement>('.ta-data')!;
  const compassEl = root.querySelector<HTMLElement>('#compass')!;
  const tachoEl = root.querySelector<HTMLElement>('#tacho')!;
  const tachoCv = root.querySelector<HTMLCanvasElement>('#tacho-cv')!;
  const tg = tachoCv.getContext('2d')!;
  const gustEl = root.querySelector<HTMLElement>('#gust')!;
  const gustVal = gustEl.querySelector<HTMLElement>('b')!;
  const marks = Array.from(root.querySelectorAll<HTMLElement>('#compass span'));
  const markOpQ = new Int16Array(marks.length).fill(-1);
  const markXQ = new Int16Array(marks.length).fill(-32768);
  let lastCompassHalfW = -1;
  const syncCompassLabels = () => {
    const pts = COMPASS_POINTS[getLang()];
    marks.forEach((m, i) => {
      m.textContent = pts[i]!;
      m.style.left = '0';
    });
    tachoEl.setAttribute('aria-label', t('speedometerAria'));
  };
  syncCompassLabels();

  const radar = root.querySelector<HTMLCanvasElement>('#radar')!;
  const g = radar.getContext('2d')!;

  // Pre-render static radar rings & player heading arrow once into an offscreen canvas
  const radarBg = document.createElement('canvas');
  radarBg.width = 320;
  radarBg.height = 320;
  const bg = radarBg.getContext('2d')!;
  bg.strokeStyle = '#e6e1d630';
  bg.lineWidth = 2;
  for (let i = 0; i < RADAR_RINGS.length; i++) {
    bg.beginPath();
    bg.arc(160, 160, RADAR_RINGS[i]!, 0, TWO_PI);
    bg.stroke();
  }
  bg.fillStyle = '#e6e1d6';
  bg.beginPath();
  bg.moveTo(160, 148);
  bg.lineTo(169, 172);
  bg.lineTo(151, 172);
  bg.fill();

  let lastVisible: boolean | null = null;
  let lastHeading = 0;
  let lastRenderedHeading = Number.NaN;
  let turning = 0;
  let radarTimer = 0;
  let lastSpeedInt = -1;
  let lastRpmQ = -1;
  let lastGearStr = '';
  let lastGustInt = -1;
  let lastMph: boolean | null = null;
  let lastGustMph: boolean | null = null;
  let lastTachoMph: boolean | null = null;
  let lastAlertMph: boolean | null = null;
  let lastTachoOn: boolean | null = null;
  let lastGustOn: boolean | null = null;

  // Offscreen static dial face cache for the exterior HUD speedometer (rebuilt ONLY on km/h <-> mph change!)
  const tachoBg = document.createElement('canvas');
  tachoBg.width = 240;
  tachoBg.height = 240;
  const tbg = tachoBg.getContext('2d')!;
  let tachoBgMph: boolean | null = null;

  function rebuildTachoBg(mph: boolean): void {
    tachoBgMph = mph;
    const maxSpd = mph ? 100 : 160;
    const unitName = mph ? 'MPH' : 'KM/H';
    const cx = 120, cy = 124, r = 94;
    const startA = Math.PI * 0.75;
    const sweepA = Math.PI * 1.5;

    tbg.clearRect(0, 0, 240, 240);

    // Subtle dark glass dial ring
    tbg.fillStyle = 'rgba(23, 25, 27, 0.72)';
    tbg.beginPath();
    tbg.arc(cx, cy, 108, 0, TWO_PI);
    tbg.fill();
    tbg.strokeStyle = 'rgba(230, 225, 214, 0.14)';
    tbg.lineWidth = 2;
    tbg.stroke();

    // Background RPM track
    tbg.strokeStyle = 'rgba(230, 225, 214, 0.10)';
    tbg.lineWidth = 5;
    tbg.lineCap = 'round';
    tbg.beginPath();
    tbg.arc(cx, cy, r + 6, startA, startA + sweepA);
    tbg.stroke();

    // Speedometer ticks & crisp numerals (0..160 km/h or 0..100 mph)
    const majors = maxSpd / 20;
    tbg.font = '500 14px system-ui, sans-serif';
    tbg.textAlign = 'center';
    tbg.textBaseline = 'middle';
    for (let i = 0; i <= majors * 2; i++) {
      const f = i / (majors * 2);
      const a = startA + sweepA * f;
      const major = i % 2 === 0;
      const ca = Math.cos(a), sa = Math.sin(a);
      tbg.strokeStyle = major ? 'rgba(230, 225, 214, 0.85)' : 'rgba(230, 225, 214, 0.30)';
      tbg.lineWidth = major ? 2.4 : 1.4;
      tbg.beginPath();
      tbg.moveTo(cx + ca * (major ? r - 14 : r - 8), cy + sa * (major ? r - 14 : r - 8));
      tbg.lineTo(cx + ca * (r - 2), cy + sa * (r - 2));
      tbg.stroke();

      if (major) {
        tbg.fillStyle = 'rgba(230, 225, 214, 0.78)';
        tbg.fillText(String(Math.round(f * maxSpd)), cx + ca * (r - 28), cy + sa * (r - 28));
      }
    }

    tbg.fillStyle = 'rgba(230, 225, 214, 0.60)';
    tbg.font = '500 11px system-ui, sans-serif';
    tbg.fillText(unitName, cx, cy + 66);
  }

  function renderTacho(speedInt: number, mph: boolean, rpmNorm: number, gearStr: string): void {
    if (tachoBgMph !== mph) rebuildTachoBg(mph);
    const maxSpd = mph ? 100 : 160;
    const cx = 120, cy = 124, r = 94;
    const startA = Math.PI * 0.75;
    const sweepA = Math.PI * 1.5;

    tg.clearRect(0, 0, 240, 240);
    tg.drawImage(tachoBg, 0, 0);

    // Outer RPM accent bar (thin amber -> red arc)
    const rpmClamped = Math.max(0, Math.min(1, rpmNorm));
    if (rpmClamped > 0.01) {
      tg.strokeStyle = rpmClamped > 0.84 ? '#ef4444' : '#e8a33d';
      tg.lineWidth = 5;
      tg.lineCap = 'round';
      tg.beginPath();
      tg.arc(cx, cy, r + 6, startA, startA + sweepA * rpmClamped);
      tg.stroke();
    }

    // Sweeping amber-red needle
    const spdFrac = Math.max(0, Math.min(1, speedInt / maxSpd));
    const ang = startA + sweepA * spdFrac;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    tg.strokeStyle = '#ff453a';
    tg.lineWidth = 3.5;
    tg.lineCap = 'round';
    tg.beginPath();
    tg.moveTo(cx - ca * 14, cy - sa * 14);
    tg.lineTo(cx + ca * (r - 12), cy + sa * (r - 12));
    tg.stroke();

    tg.fillStyle = '#e6e1d6';
    tg.beginPath();
    tg.arc(cx, cy, 6, 0, TWO_PI);
    tg.fill();

    // Digital speed + live gear indicator
    tg.textAlign = 'center';
    tg.textBaseline = 'middle';
    tg.fillStyle = '#e6e1d6';
    tg.font = '600 30px ui-monospace, Consolas, system-ui, sans-serif';
    tg.fillText(String(speedInt), cx, cy + 44);

    tg.fillStyle = '#e8a33d';
    tg.font = '600 15px ui-monospace, Consolas, system-ui, sans-serif';
    tg.fillText(gearStr, cx, cy + 86);
  }
  let lastCompassOn: boolean | null = null;
  let lastRadarOn: boolean | null = null;
  let lastShowAlert: boolean | null = null;
  let lastAlertActive = false;
  let lastAlertEf = -1;
  let lastAlertLabel = '';
  let lastAlertDir = -1;
  let lastAlertDistQ = -1;
  let lastAlertWindQ = -1;
  let lastAlertLang = getLang();

  onLangChange(() => {
    syncCompassLabels();
    lastAlertLang = '' as typeof lastAlertLang;
  });

  function update(
    dt: number,
    visible: boolean,
    cab: boolean,
    heading: number,
    speed: number,
    wind: number,
    blips: { bearing: number; distance: number; strong: boolean }[],
    alert?: TornadoAlertData | null,
    engine?: { gear: number; rpm: number } | null,
  ): void {
    if (visible !== lastVisible) {
      lastVisible = visible;
      root.hidden = !visible;
    }
    if (!visible) return;

    const mph = settings.mph;
    const unit = mph ? 2.237 : 3.6;
    const name = mph ? 'mph' : 'km/h';
    const unitChanged = mph !== lastMph;

    // Top-left minimal Tornado Alert Banner (dirty-checked before formatting strings!)
    const showAlert = Boolean(alert && (alert.active || alert.warning));
    if (showAlert !== lastShowAlert) {
      lastShowAlert = showAlert;
      alertEl.classList.toggle('on', showAlert);
      alertEl.classList.toggle('warn', showAlert);
    }
    if (showAlert && alert) {
      const dirIdx = ((Math.round(alert.bearing / QUARTER_PI) % 8) + 8) % 8;
      const distQ = alert.distance >= 1000 ? Math.round(alert.distance / 100) * 100 : Math.round(alert.distance / 5) * 5;
      const windQ = Math.round(alert.peakWind * unit);
      const curLang = getLang();
      const langChanged = curLang !== lastAlertLang;

      if (alert.active !== lastAlertActive || alert.ef !== lastAlertEf || alert.label !== lastAlertLabel || langChanged) {
        lastAlertActive = alert.active;
        lastAlertEf = alert.ef;
        lastAlertLabel = alert.label;
        alertTitle.textContent = alert.active
          ? `EF${alert.ef} · ${translateTornadoKind(alert.label)}`
          : t('tornadoWarning');
        // Force data refresh on active/warning or language transition
        lastAlertDistQ = -1;
      }

      if (dirIdx !== lastAlertDir || distQ !== lastAlertDistQ || windQ !== lastAlertWindQ || mph !== lastAlertMph || langChanged) {
        lastAlertDir = dirIdx;
        lastAlertDistQ = distQ;
        lastAlertWindQ = windQ;
        lastAlertMph = mph;
        lastAlertLang = curLang;
        const distStr = distQ >= 1000 ? `${(distQ / 1000).toFixed(1)} km` : `${distQ} m`;
        const dirStr = COMPASS_POINTS[curLang][dirIdx]!;
        alertData.textContent = alert.active
          ? `${dirStr} · ${distStr} · ${windQ} ${name}`
          : `${t('rotationPrefix')} ${dirStr} · ~${distStr}`;
      }
    }

    const headingDelta = Math.abs(heading - lastHeading);
    turning = headingDelta > 0.004 ? 2 : Math.max(0, turning - dt);
    lastHeading = heading;

    const compassOn = turning > 0 || blips.length > 0;
    if (compassOn !== lastCompassOn) {
      lastCompassOn = compassOn;
      compassEl.classList.toggle('on', compassOn);
    }
    // GPU-composited translate3d compass (zero layout reflow!) — skipped entirely when heading is steady
    if (compassOn) {
      const isMobile = document.body.classList.contains('is-mobile');
      const halfW = isMobile ? 100 : 160;
      const scale = isMobile ? 84 : 128;
      if (halfW !== lastCompassHalfW) {
        lastCompassHalfW = halfW;
        lastRenderedHeading = Number.NaN;
        markXQ.fill(-32768);
      }
      if (Number.isNaN(lastRenderedHeading) || Math.abs(heading - lastRenderedHeading) > 0.0015) {
        lastRenderedHeading = heading;
        for (let i = 0; i < marks.length; i++) {
          const m = marks[i]!;
          const diff = i * QUARTER_PI - heading;
          const a = Math.atan2(Math.sin(diff), Math.cos(diff));
          const opQ = Math.max(0, Math.round((1 - Math.abs(a) / 1.2) * 50));
          const prevOpQ = markOpQ[i]!;
          if (opQ > 0) {
            const xQ = Math.round((halfW + a * scale) * 2);
            if (xQ !== markXQ[i]!) {
              markXQ[i] = xQ;
              m.style.transform = `translate3d(${(xQ * 0.5).toFixed(1)}px,0,0) translateX(-50%)`;
            }
          }
          if (opQ !== prevOpQ) {
            markOpQ[i] = opQ;
            m.style.opacity = (opQ * 0.02).toFixed(2);
          }
        }
      }
    }

    const absSpeed = Math.abs(speed);
    // Exterior analog+digital speedometer stays cleanly visible in chase view, hides inside cab (where real 3D dash cluster is!)
    const tachoOn = !cab;
    if (tachoOn !== lastTachoOn) {
      lastTachoOn = tachoOn;
      tachoEl.classList.toggle('on', tachoOn);
    }
    if (tachoOn) {
      const speedInt = Math.round(absSpeed * unit);
      const rpmNorm = engine ? engine.rpm : Math.min(0.95, 0.1 + (absSpeed % 10) * 0.08);
      const rpmQ = Math.round(rpmNorm * 50);
      const gearStr = speed < -0.5 ? 'R' : absSpeed < 0.35 ? 'P' : `D${engine?.gear ?? 1}`;
      if (speedInt !== lastSpeedInt || rpmQ !== lastRpmQ || gearStr !== lastGearStr || mph !== lastTachoMph) {
        lastSpeedInt = speedInt;
        lastRpmQ = rpmQ;
        lastGearStr = gearStr;
        lastTachoMph = mph;
        renderTacho(speedInt, mph, rpmNorm, gearStr);
      }
    }

    const gustOn = wind > 8;
    if (gustOn !== lastGustOn) {
      lastGustOn = gustOn;
      gustEl.classList.toggle('on', gustOn);
    }
    if (gustOn) {
      const gustInt = Math.round(wind * unit);
      if (gustInt !== lastGustInt || mph !== lastGustMph || unitChanged) {
        lastGustInt = gustInt;
        lastGustMph = mph;
        gustVal.textContent = `${gustInt} ${name}`;
      }
    }

    lastMph = mph;

    const radarOn = blips.length > 0;
    if (radarOn !== lastRadarOn) {
      lastRadarOn = radarOn;
      radar.classList.toggle('on', radarOn);
      if (radarOn) radarTimer = 1; // draw immediately on first frame radar appears
    }
    if (radarOn && (radarTimer += dt) >= 0.066) {
      radarTimer = 0;
      g.clearRect(0, 0, 320, 320);
      g.drawImage(radarBg, 0, 0);
      const pulse = 0.4 + 0.4 * Math.sin(performance.now() * 0.005556);
      g.fillStyle = '#e8a33d';
      for (let i = 0; i < blips.length; i++) {
        const b = blips[i]!;
        const a = b.bearing - heading;
        const r = Math.min(145, b.distance * 0.05);
        g.globalAlpha = b.strong ? 1 : pulse;
        g.beginPath();
        g.arc(160 + Math.sin(a) * r, 160 - Math.cos(a) * r, 11, 0, TWO_PI);
        g.fill();
      }
      g.globalAlpha = 1;
    }
  }

  return { update };
}
