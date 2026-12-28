import { ACTIONS, bound, saveSettings, settings } from '../core/settings';
import { QUALITY_PROFILES } from '../graphics/GraphicsQualityManager';

const label = (code: string) =>
  code
    .replace(/^Key|^Digit/, '')
    .replace('Space', 'Spazio')
    .replace('Enter', 'Invio')
    .replace('ShiftLeft', 'Shift')
    .replace('ShiftRight', 'Shift')
    .replace('ControlLeft', 'Ctrl')
    .replace('ControlRight', 'Ctrl');

interface KeyDef {
  code: string;
  text: string;
  u?: number;
}

const QWERTY_ROWS: KeyDef[][] = [
  [
    { code: 'Tab', text: 'Tab', u: 1.55 },
    { code: 'KeyQ', text: 'Q' },
    { code: 'KeyW', text: 'W' },
    { code: 'KeyE', text: 'E' },
    { code: 'KeyR', text: 'R' },
    { code: 'KeyT', text: 'T' },
    { code: 'KeyY', text: 'Y' },
    { code: 'KeyU', text: 'U' },
    { code: 'KeyI', text: 'I' },
    { code: 'KeyO', text: 'O' },
    { code: 'KeyP', text: 'P' },
  ],
  [
    { code: 'CapsLock', text: 'Caps', u: 1.85 },
    { code: 'KeyA', text: 'A' },
    { code: 'KeyS', text: 'S' },
    { code: 'KeyD', text: 'D' },
    { code: 'KeyF', text: 'F' },
    { code: 'KeyG', text: 'G' },
    { code: 'KeyH', text: 'H' },
    { code: 'KeyJ', text: 'J' },
    { code: 'KeyK', text: 'K' },
    { code: 'KeyL', text: 'L' },
    { code: 'Enter', text: 'Invio', u: 1.95 },
  ],
  [
    { code: 'ShiftLeft', text: 'Shift', u: 2.35 },
    { code: 'KeyZ', text: 'Z' },
    { code: 'KeyX', text: 'X' },
    { code: 'KeyC', text: 'C' },
    { code: 'KeyV', text: 'V' },
    { code: 'KeyB', text: 'B' },
    { code: 'KeyN', text: 'N' },
    { code: 'KeyM', text: 'M' },
    { code: 'ShiftRight', text: 'Shift', u: 2.45 },
  ],
  [
    { code: 'ControlLeft', text: 'Ctrl', u: 1.5 },
    { code: 'AltLeft', text: 'Alt', u: 1.3 },
    { code: 'Space', text: 'Spazio', u: 6.4 },
    { code: 'AltRight', text: 'Alt', u: 1.3 },
    { code: 'ControlRight', text: 'Ctrl', u: 1.5 },
  ],
];

export function createMenu(
  play: () => void,
  gallery: () => void,
  onQuality: (q: number, auto: boolean) => void,
  startHidden = false,
) {
  const root = document.createElement('nav');
  root.id = 'menu';
  root.hidden = startHidden;
  document.body.appendChild(root);
  let started = false;
  let activeResizeCleanup: (() => void) | null = null;

  function clearResize(): void {
    if (activeResizeCleanup) {
      activeResizeCleanup();
      activeResizeCleanup = null;
    }
  }

  function button(text: string, action: () => void, parent: HTMLElement = root): HTMLButtonElement {
    const b = document.createElement('button');
    b.textContent = text;
    b.onclick = action;
    parent.appendChild(b);
    return b;
  }

  function screen(title: string): HTMLElement {
    clearResize();
    root.innerHTML = `<h1>${title}</h1><section></section>`;
    button('‹', home).className = 'back';
    return root.querySelector('section')!;
  }

  function home(): void {
    clearResize();
    root.innerHTML = '<h1>STEPPA</h1>';
    button(started ? 'Continua' : 'Gioca', () => {
      started = true;
      root.hidden = true;
      play();
    });
    button('Galleria', gallery);
    button('Comandi', controls);
    button('Impostazioni', options);
  }

  function row(parent: HTMLElement, name: string): HTMLElement {
    const r = document.createElement('label');
    r.textContent = name;
    parent.appendChild(r);
    return r;
  }

  function controls(): void {
    const section = screen('Comandi');
    section.className = 'kb-wrap';

    const board = document.createElement('div');
    board.className = 'kb-board';

    const topCallouts = document.createElement('div');
    topCallouts.className = 'kb-callouts top';

    const keysBox = document.createElement('div');
    keysBox.className = 'kb-keys';

    const botCallouts = document.createElement('div');
    botCallouts.className = 'kb-callouts bot';

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'kb-svg');

    board.append(topCallouts, keysBox, botCallouts, svg);
    section.appendChild(board);

    const hint = document.createElement('p');
    hint.className = 'kb-hint';
    hint.textContent = 'Clicca un tasto evidenziato o la sua etichetta per riassegnarlo.';
    section.appendChild(hint);

    // Map currently bound code -> [actionKey, actionName]
    const boundByCode = new Map<string, [string, string]>();
    for (const [action, name] of ACTIONS) {
      boundByCode.set(bound(action), [action, name]);
    }

    const keyEls = new Map<string, HTMLButtonElement>();
    const keyRowOf = new Map<string, number>();

    const startRebind = (action: string, keyEl: HTMLElement | undefined, tagEl: HTMLElement) => {
      keyEl?.classList.add('wait');
      tagEl.classList.add('wait');
      hint.textContent = 'Premi il nuovo tasto (Esc per annullare)…';
      document.body.dataset.binding = '1';
      addEventListener(
        'keydown',
        (e) => {
          e.preventDefault();
          e.stopImmediatePropagation();
          delete document.body.dataset.binding;
          if (e.code !== 'Escape') {
            const other = ACTIONS.find(([a]) => bound(a) === e.code)?.[0];
            if (other) settings.keys[other] = bound(action);
            settings.keys[action] = e.code;
            saveSettings();
          }
          controls();
        },
        { once: true, capture: true },
      );
    };

    // Build minimal QWERTY key rows
    for (let rIdx = 0; rIdx < QWERTY_ROWS.length; rIdx++) {
      const rEl = document.createElement('div');
      rEl.className = 'kb-row';
      for (const k of QWERTY_ROWS[rIdx]!) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'kb-key';
        b.textContent = k.text;
        b.style.setProperty('--u', String(k.u ?? 1));
        keyEls.set(k.code, b);
        keyRowOf.set(k.code, rIdx);
        if (boundByCode.has(k.code)) b.classList.add('bound');
        rEl.appendChild(b);
      }
      keysBox.appendChild(rEl);
    }

    // Split bound actions cleanly between Top band (row 0 + upper right keys) and Bottom band (rows 1..3)
    const entries: { action: string; name: string; code: string; top: boolean; orderX: number }[] = [];
    for (const [action, name] of ACTIONS) {
      const code = bound(action);
      const rIdx = keyRowOf.get(code) ?? 1;
      const isUpperRight = rIdx === 1 && (code === 'KeyL' || code === 'Enter');
      const isTop = rIdx === 0 || isUpperRight;
      const rowArr = QWERTY_ROWS[rIdx];
      let acc = 0;
      if (rowArr) {
        for (const k of rowArr) {
          const w = k.u ?? 1;
          if (k.code === code) {
            acc += w * 0.5;
            break;
          }
          acc += w;
        }
      }
      entries.push({ action, name, code, top: isTop, orderX: acc });
    }

    const topItems = entries.filter((e) => e.top).sort((a, b) => a.orderX - b.orderX);
    const botItems = entries.filter((e) => !e.top).sort((a, b) => a.orderX - b.orderX);

    const pairs: { code: string; top: boolean; keyEl: HTMLButtonElement | undefined; tagEl: HTMLButtonElement; line?: SVGPathElement; dot?: SVGCircleElement }[] = [];

    const mountBand = (items: typeof topItems, container: HTMLElement, isTop: boolean) => {
      for (const item of items) {
        const tag = document.createElement('button');
        tag.type = 'button';
        tag.className = 'kb-tag';
        tag.innerHTML = `<b>${label(item.code)}</b><span>${item.name}</span>`;
        container.appendChild(tag);

        const kEl = keyEls.get(item.code);
        const pair = { code: item.code, top: isTop, keyEl: kEl, tagEl: tag } as (typeof pairs)[number];
        pairs.push(pair);

        const setHi = (on: boolean) => {
          kEl?.classList.toggle('hi', on);
          tag.classList.toggle('hi', on);
          pair.line?.classList.toggle('hi', on);
          pair.dot?.classList.toggle('hi', on);
        };
        tag.onmouseenter = () => setHi(true);
        tag.onmouseleave = () => setHi(false);
        tag.onclick = () => startRebind(item.action, kEl, tag);
        if (kEl) {
          kEl.onmouseenter = () => setHi(true);
          kEl.onmouseleave = () => setHi(false);
          kEl.onclick = () => startRebind(item.action, kEl, tag);
        }
      }
    };

    mountBand(topItems, topCallouts, true);
    mountBand(botItems, botCallouts, false);

    // Draw crisp minimal orthogonal SVG leader lines from each bound key to its text callout
    const drawLines = () => {
      svg.innerHTML = '';
      const bRect = board.getBoundingClientRect();
      if (bRect.width < 10) return;

      const topPairs = pairs.filter((p) => p.top && p.keyEl);
      const botPairs = pairs.filter((p) => !p.top && p.keyEl);

      const renderGroup = (group: typeof pairs, isTop: boolean) => {
        const keysRect = keysBox.getBoundingClientRect();
        const bandTopY = keysRect.top - bRect.top;
        const bandBotY = keysRect.bottom - bRect.top;

        group.forEach((p, idx) => {
          const kr = p.keyEl!.getBoundingClientRect();
          const tr = p.tagEl.getBoundingClientRect();
          const lx = tr.left + tr.width * 0.5 - bRect.left;
          const ly = isTop ? tr.bottom - bRect.top + 1 : tr.top - bRect.top - 1;
          // For wide keys (Spacebar), anchor near the label's X clamped within the key so lines stay vertical & clean
          const kxRaw = kr.left + kr.width * 0.5 - bRect.left;
          const kx = kr.width > 120 ? Math.max(kr.left - bRect.left + 16, Math.min(kr.right - bRect.left - 16, lx)) : kxRaw;
          const ky = isTop ? kr.top - bRect.top : kr.bottom - bRect.top;

          // Stagger channel height softly across the gap between keyboard edge and callout band to avoid line overlaps
          const frac = (idx + 1) / (group.length + 1);
          const channelY = isTop
            ? bandTopY - 6 - frac * 26
            : bandBotY + 6 + frac * 26;

          const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          path.setAttribute('d', `M ${kx.toFixed(1)} ${ky.toFixed(1)} L ${kx.toFixed(1)} ${channelY.toFixed(1)} L ${lx.toFixed(1)} ${channelY.toFixed(1)} L ${lx.toFixed(1)} ${ly.toFixed(1)}`);
          svg.appendChild(path);

          const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
          dot.setAttribute('cx', kx.toFixed(1));
          dot.setAttribute('cy', ky.toFixed(1));
          dot.setAttribute('r', '2.5');
          svg.appendChild(dot);

          p.line = path;
          p.dot = dot;
        });
      };

      renderGroup(topPairs, true);
      renderGroup(botPairs, false);
    };

    requestAnimationFrame(drawLines);
    const onResize = () => requestAnimationFrame(drawLines);
    addEventListener('resize', onResize);
    activeResizeCleanup = () => removeEventListener('resize', onResize);
  }

  function options(): void {
    const list = screen('Impostazioni');
    const slider = (name: string, key: 'volume' | 'ambientVolume' | 'sensitivity', min: number, max: number) => {
      const i = Object.assign(document.createElement('input'), {
        type: 'range',
        min: String(min),
        max: String(max),
        step: '0.05',
      });
      i.value = String(settings[key]);
      i.oninput = () => {
        settings[key] = Number(i.value);
        saveSettings();
      };
      row(list, name).appendChild(i);
    };

    slider('Volume generale', 'volume', 0, 1);
    slider('Volume ambientale', 'ambientVolume', 0, 1);
    slider('Sensibilità', 'sensitivity', 0.3, 2.5);

    const clampedQ = Math.max(0, Math.min(QUALITY_PROFILES.length - 1, settings.quality));
    button(
      QUALITY_PROFILES[clampedQ]!.name,
      () => {
        settings.quality = (clampedQ + 1) % QUALITY_PROFILES.length;
        settings.autoQuality = false;
        onQuality(settings.quality, false);
        saveSettings();
        options();
      },
      row(list, 'Qualità Grafica'),
    );

    button(
      settings.autoQuality ? 'Attiva' : 'Manuale',
      () => {
        settings.autoQuality = !settings.autoQuality;
        onQuality(settings.quality, settings.autoQuality);
        saveSettings();
        options();
      },
      row(list, 'Qualità Automatica'),
    );

    button(
      settings.mph ? 'mph' : 'km/h',
      () => {
        settings.mph = !settings.mph;
        saveSettings();
        options();
      },
      row(list, 'Unità'),
    );

    button('Mappa Tastiera ›', controls, row(list, 'Comandi'));
  }

  home();
  return {
    open: () => {
      home();
      root.hidden = false;
      document.exitPointerLock();
    },
    get visible() {
      return !root.hidden;
    },
  };
}
