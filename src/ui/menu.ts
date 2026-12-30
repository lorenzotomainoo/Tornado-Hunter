import { ACTIONS, bound, saveSettings, settings } from '../core/settings';
import { getLang, onLangChange, setLang, t, translateAction, translateQuality } from '../core/i18n';
import { QUALITY_PROFILES } from '../graphics/GraphicsQualityManager';
import { hasTurnConfigured } from '../net/ice';
import {
  MAX_PLAYER_NAME,
  MAX_ROOM_PLAYERS,
  MIN_ROOM_PLAYERS,
  ROOM_ALPHABET,
  ROOM_CODE_LENGTH,
  type MultiplayerController,
  type NetErrorCode,
  type RoomSnapshot,
  type VehicleModelId,
} from '../net/types';

const NAME_STORAGE_KEY = 'doppler_mp_name';

const label = (code: string) =>
  code
    .replace(/^Key|^Digit/, '')
    .replace(/^Arrow/, '')
    .replace('Space', t('keySpace'))
    .replace('Enter', t('keyEnter'))
    .replace('ShiftLeft', 'Shift')
    .replace('ShiftRight', 'Shift')
    .replace('ControlLeft', 'Ctrl')
    .replace('ControlRight', 'Ctrl')
    .replace('AltLeft', 'Alt')
    .replace('AltRight', 'Alt');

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

const BACK_ICON_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H6M12 6l-6 6 6 6"/></svg>';

const COPY_ICON_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

type MenuView = 'home' | 'options' | 'controls' | 'mp_setup' | 'mp_lobby';

export interface MenuCallbacks {
  onPlaySolo: (fromEscape?: boolean) => void;
  onResume: (fromEscape?: boolean) => void;
  onGallery: () => void;
  onQuality: (q: number, auto: boolean) => void;
  multiplayer: MultiplayerController;
  worldSeed: number;
  onLeaveMultiplayer?: () => void;
}

function readStoredName(): string {
  try {
    return (localStorage.getItem(NAME_STORAGE_KEY) ?? '').trim().slice(0, MAX_PLAYER_NAME);
  } catch {
    return '';
  }
}

function saveStoredName(name: string): void {
  try {
    localStorage.setItem(NAME_STORAGE_KEY, name);
  } catch {
    // Ignore storage errors
  }
}

function filterRoomCode(raw: string): string {
  const up = raw.toUpperCase();
  let out = '';
  for (let i = 0; i < up.length && out.length < ROOM_CODE_LENGTH; i++) {
    const ch = up[i]!;
    if (ROOM_ALPHABET.includes(ch)) out += ch;
  }
  return out;
}

function vehicleLabel(model: VehicleModelId): string {
  if (model === 'wagon') return t('mpVehicleWagon');
  if (model === 'coupe') return t('mpVehicleCoupe');
  return t('mpVehiclePickup');
}

function mapNetError(code: NetErrorCode, detail?: string): string {
  switch (code) {
    case 'invalid_name':
      return t('mpErrInvalidName');
    case 'wrong_code':
      return t('mpErrWrongCode');
    case 'room_full':
      return t('mpErrRoomFull');
    case 'host_disconnected':
      return t('mpErrHostDisconnected');
    case 'timeout':
      return t('mpErrTimeout');
    case 'peer_error':
    default:
      return detail && detail.length > 0 && detail.length < 70
        ? `${t('mpErrPeer')} (${detail})`
        : t('mpErrPeer');
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function isolateInputKeys(input: HTMLInputElement, onEnter?: () => void): void {
  input.addEventListener('keydown', (e) => {
    if (e.code === 'Escape') return;
    e.stopPropagation();
    if (e.code === 'Enter' && onEnter) {
      e.preventDefault();
      onEnter();
    }
  });
  input.addEventListener('keyup', (e) => {
    if (e.code === 'Escape') return;
    e.stopPropagation();
  });
}

export function createMenu(cb: MenuCallbacks, startHidden = false) {
  const root = document.createElement('nav');
  root.id = 'menu';
  root.hidden = startHidden;
  root.addEventListener('click', (e) => {
    // On mobile, tapping the slightly darkened backdrop outside the centered menu column resumes/goes back
    if (e.target === root && started && document.body.classList.contains('is-mobile')) {
      goBack();
    }
  });
  document.body.appendChild(root);

  let started = false;
  let mpPlaying = false;
  let activeResizeCleanup: (() => void) | null = null;
  let activeRebindCleanup: (() => void) | null = null;
  let copyFeedbackTimer: number | null = null;
  let viewStack: MenuView[] = ['home'];

  let draftName = readStoredName();
  let draftCode = '';
  let mpErrorCode: NetErrorCode | null = null;
  let mpErrorDetail = '';
  let mpBusy = false;

  function clearCopyTimer(): void {
    if (copyFeedbackTimer !== null) {
      window.clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
  }

  function cancelRebind(): void {
    if (activeRebindCleanup) {
      activeRebindCleanup();
      activeRebindCleanup = null;
    }
    delete document.body.dataset.binding;
  }

  function clearResize(): void {
    cancelRebind();
    clearCopyTimer();
    if (activeResizeCleanup) {
      activeResizeCleanup();
      activeResizeCleanup = null;
    }
  }

  function closeMenu(): void {
    clearResize();
    root.hidden = true;
    viewStack = ['home'];
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  }

  function startSolo(fromEscape = false): void {
    mpPlaying = false;
    started = true;
    closeMenu();
    cb.onPlaySolo(fromEscape);
  }

  function resumeGame(fromEscape = false): void {
    started = true;
    closeMenu();
    cb.onResume(fromEscape);
  }

  function leaveMultiplayerAndGo(targetView: 'home' | 'mp_setup'): void {
    mpBusy = false;
    mpPlaying = false;
    started = false;
    cb.multiplayer.leaveRoom();
    cb.onLeaveMultiplayer?.();
    if (targetView === 'home') {
      viewStack = ['home'];
      renderHome();
    } else {
      viewStack = ['home', 'mp_setup'];
      renderMpSetup();
    }
  }

  function button(text: string, action: () => void, parent: HTMLElement = root): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.onclick = action;
    parent.appendChild(b);
    return b;
  }

  function renderView(view: MenuView): void {
    if (view === 'options') renderOptions();
    else if (view === 'controls') renderControls();
    else if (view === 'mp_setup') renderMpSetup();
    else if (view === 'mp_lobby') renderMpLobby();
    else renderHome();
  }

  function goBack(fromEscape = false): void {
    const cur = viewStack[viewStack.length - 1] ?? 'home';
    if (cur === 'mp_lobby') {
      mpErrorCode = null;
      mpErrorDetail = '';
      leaveMultiplayerAndGo('mp_setup');
      return;
    }
    if (viewStack.length > 1) {
      viewStack.pop();
      renderView(viewStack[viewStack.length - 1]!);
    } else if (started) {
      resumeGame(fromEscape);
    }
  }

  function navigateTo(view: MenuView): void {
    if (view === 'home') {
      viewStack = ['home'];
    } else if (viewStack[viewStack.length - 1] !== view) {
      viewStack.push(view);
    }
    renderView(view);
  }

  function screen(title: string): HTMLElement {
    clearResize();
    root.innerHTML = `<div class="screen-head"><button type="button" class="back" aria-label="${t('back')}" title="${t('backTitle')}">${BACK_ICON_SVG}</button><h1>${title}</h1></div><section></section>`;
    root.querySelector<HTMLButtonElement>('.back')!.onclick = () => goBack(false);
    return root.querySelector('section')!;
  }

  function attachCopyAction(btn: HTMLButtonElement, code: string, idleLabel: string): void {
    btn.onclick = () => {
      void copyTextToClipboard(code).then((ok) => {
        if (!ok) return;
        clearCopyTimer();
        btn.classList.add('copied');
        const span = btn.querySelector('span');
        if (span) span.textContent = t('mpCopied');
        copyFeedbackTimer = window.setTimeout(() => {
          copyFeedbackTimer = null;
          btn.classList.remove('copied');
          if (span) span.textContent = idleLabel;
        }, 1600);
      });
    };
  }

  function renderHome(): void {
    clearResize();
    viewStack = ['home'];
    root.innerHTML = '<h1>DOPPLER</h1>';

    const inMp = mpPlaying || cb.multiplayer.isPlaying;
    if (!started) {
      button(t('playSolo'), () => startSolo(false));
      button(t('playFriends'), () => {
        mpErrorCode = null;
        mpErrorDetail = '';
        navigateTo('mp_setup');
      });
      button(t('gallery'), cb.onGallery);
      button(t('controls'), () => navigateTo('controls'));
      button(t('options'), () => navigateTo('options'));
      return;
    }

    button(t('resume'), () => resumeGame(false));

    if (inMp && cb.multiplayer.snapshot.code) {
      const code = cb.multiplayer.snapshot.code;
      const pill = document.createElement('div');
      pill.className = 'mp-pause-room';

      const info = document.createElement('span');
      info.className = 'mp-pause-label';
      info.textContent = `${t('mpRoomPill')} `;

      const strong = document.createElement('b');
      strong.textContent = code;
      info.appendChild(strong);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'mp-copy-btn compact';
      copyBtn.innerHTML = `${COPY_ICON_SVG}<span>${t('mpCopyCode')}</span>`;
      attachCopyAction(copyBtn, code, t('mpCopyCode'));

      pill.append(info, copyBtn);
      root.appendChild(pill);
    }

    button(t('gallery'), cb.onGallery);
    button(t('controls'), () => navigateTo('controls'));
    button(t('options'), () => navigateTo('options'));

    if (inMp) {
      const leaveBtn = button(t('mpLeaveRoom'), () => {
        mpErrorCode = null;
        mpErrorDetail = '';
        leaveMultiplayerAndGo('home');
      });
      leaveBtn.classList.add('mp-leave-menu');
    }
  }

  function renderMpSetup(): void {
    const section = screen(t('mpTitle'));
    section.className = 'mp-box';

    const snap = cb.multiplayer.snapshot;
    const connecting = mpBusy || snap.status === 'connecting';

    const nameField = document.createElement('div');
    nameField.className = 'mp-field';

    const nameLabel = document.createElement('label');
    nameLabel.className = 'mp-label';
    nameLabel.htmlFor = 'mp-name-input';
    nameLabel.textContent = t('mpNameLabel');

    const nameInput = document.createElement('input');
    nameInput.id = 'mp-name-input';
    nameInput.type = 'text';
    nameInput.className = 'mp-input';
    nameInput.maxLength = MAX_PLAYER_NAME;
    nameInput.setAttribute('autocomplete', 'nickname');
    nameInput.placeholder = t('mpNamePlaceholder');
    nameInput.value = draftName;
    nameInput.disabled = connecting;
    nameInput.oninput = () => {
      draftName = nameInput.value.slice(0, MAX_PLAYER_NAME);
      saveStoredName(draftName.trim());
      if (mpErrorCode === 'invalid_name') {
        mpErrorCode = null;
        mpErrorDetail = '';
        errBox.hidden = true;
      }
    };

    nameField.append(nameLabel, nameInput);
    section.appendChild(nameField);

    const errBox = document.createElement('div');
    errBox.className = 'mp-err';
    errBox.setAttribute('role', 'alert');
    if (mpErrorCode) {
      errBox.textContent = mapNetError(mpErrorCode, mpErrorDetail);
      errBox.hidden = false;
    } else {
      errBox.hidden = true;
    }

    const validateName = (): string | null => {
      const clean = nameInput.value.trim().replace(/\s+/g, ' ');
      draftName = clean;
      if (clean.length < 1 || clean.length > MAX_PLAYER_NAME) {
        mpErrorCode = 'invalid_name';
        mpErrorDetail = '';
        errBox.textContent = mapNetError('invalid_name');
        errBox.hidden = false;
        nameInput.focus();
        return null;
      }
      saveStoredName(clean);
      return clean;
    };

    const doCreate = async () => {
      if (connecting) return;
      const cleanName = validateName();
      if (!cleanName) return;
      mpErrorCode = null;
      mpErrorDetail = '';
      mpBusy = true;
      renderMpSetup();
      await cb.multiplayer.createRoom(cleanName, cb.worldSeed);
      mpBusy = false;
      const s = cb.multiplayer.snapshot;
      if (s.status === 'lobby') {
        navigateTo('mp_lobby');
      } else if (s.status === 'error' && s.errorCode) {
        mpErrorCode = s.errorCode;
        mpErrorDetail = s.errorDetail;
        if ((viewStack[viewStack.length - 1] ?? 'home') === 'mp_setup') renderMpSetup();
      }
    };

    const doJoin = async () => {
      if (connecting) return;
      const cleanName = validateName();
      if (!cleanName) return;
      const cleanCode = filterRoomCode(codeInput.value);
      draftCode = cleanCode;
      codeInput.value = cleanCode;
      if (cleanCode.length !== ROOM_CODE_LENGTH) {
        mpErrorCode = 'wrong_code';
        mpErrorDetail = '';
        errBox.textContent = mapNetError('wrong_code');
        errBox.hidden = false;
        codeInput.focus();
        return;
      }
      mpErrorCode = null;
      mpErrorDetail = '';
      mpBusy = true;
      renderMpSetup();
      await cb.multiplayer.joinRoom(cleanCode, cleanName);
      mpBusy = false;
      const s = cb.multiplayer.snapshot;
      if (s.status === 'lobby') {
        navigateTo('mp_lobby');
      } else if (s.status === 'playing') {
        mpPlaying = true;
        started = true;
        closeMenu();
      } else if (s.status === 'error' && s.errorCode) {
        mpErrorCode = s.errorCode;
        mpErrorDetail = s.errorDetail;
        if ((viewStack[viewStack.length - 1] ?? 'home') === 'mp_setup') renderMpSetup();
      }
    };

    isolateInputKeys(nameInput, () => {
      if (draftCode.length === ROOM_CODE_LENGTH) void doJoin();
      else void doCreate();
    });

    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'mp-btn-primary';
    createBtn.textContent = connecting ? t('mpConnecting') : t('mpCreateRoom');
    createBtn.disabled = connecting;
    createBtn.onclick = () => void doCreate();
    section.appendChild(createBtn);

    const divider = document.createElement('div');
    divider.className = 'mp-divider';
    section.appendChild(divider);

    const joinField = document.createElement('div');
    joinField.className = 'mp-field';

    const joinLabel = document.createElement('label');
    joinLabel.className = 'mp-label';
    joinLabel.htmlFor = 'mp-code-input';
    joinLabel.textContent = t('mpJoinRoom');

    const joinRow = document.createElement('div');
    joinRow.className = 'mp-join-row';

    const codeInput = document.createElement('input');
    codeInput.id = 'mp-code-input';
    codeInput.type = 'text';
    codeInput.className = 'mp-input mp-code-input';
    codeInput.maxLength = ROOM_CODE_LENGTH;
    codeInput.autocomplete = 'off';
    codeInput.spellcheck = false;
    codeInput.placeholder = t('mpCodePlaceholder');
    codeInput.value = draftCode;
    codeInput.disabled = connecting;
    codeInput.oninput = () => {
      const filtered = filterRoomCode(codeInput.value);
      if (codeInput.value !== filtered) codeInput.value = filtered;
      draftCode = filtered;
      if (mpErrorCode === 'wrong_code') {
        mpErrorCode = null;
        mpErrorDetail = '';
        errBox.hidden = true;
      }
    };
    isolateInputKeys(codeInput, () => void doJoin());

    const joinBtn = document.createElement('button');
    joinBtn.type = 'button';
    joinBtn.className = 'mp-btn';
    joinBtn.textContent = t('mpJoinBtn');
    joinBtn.disabled = connecting;
    joinBtn.onclick = () => void doJoin();

    joinRow.append(codeInput, joinBtn);
    joinField.append(joinLabel, joinRow);
    section.appendChild(joinField);

    section.appendChild(errBox);

    if (!hasTurnConfigured()) {
      const turnNote = document.createElement('p');
      turnNote.className = 'mp-turn-hint';
      turnNote.textContent = t('mpTurnHint');
      section.appendChild(turnNote);
    }
  }

  function renderMpLobby(): void {
    const snap = cb.multiplayer.snapshot;
    const section = screen(t('mpLobbyTitle'));
    section.className = 'mp-box mp-lobby';

    const codeWrap = document.createElement('div');
    codeWrap.className = 'mp-code-row';

    const codeMeta = document.createElement('div');
    codeMeta.className = 'mp-code-meta';

    const codeLabel = document.createElement('span');
    codeLabel.className = 'mp-label';
    codeLabel.textContent = t('mpRoomCode');

    const codeVal = document.createElement('div');
    codeVal.className = 'mp-code';
    codeVal.textContent = snap.code || '----';

    codeMeta.append(codeLabel, codeVal);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mp-copy-btn';
    copyBtn.innerHTML = `${COPY_ICON_SVG}<span>${t('mpCopyCode')}</span>`;
    copyBtn.disabled = !snap.code;
    if (snap.code) {
      attachCopyAction(copyBtn, snap.code, t('mpCopyCode'));
    }

    codeWrap.append(codeMeta, copyBtn);
    section.appendChild(codeWrap);

    const connectedPlayers = snap.players.filter((p) => p.connected);
    const connectedCount = connectedPlayers.length;

    const rosterHead = document.createElement('div');
    rosterHead.className = 'mp-roster-head';
    rosterHead.innerHTML = `<span>${t('mpPlayers')}</span><b>${connectedCount} / ${MAX_ROOM_PLAYERS}</b>`;
    section.appendChild(rosterHead);

    const roster = document.createElement('ul');
    roster.className = 'mp-roster';

    for (const p of connectedPlayers) {
      const li = document.createElement('li');
      li.className = 'mp-player';
      if (p.id === snap.selfId) li.classList.add('self');

      const dot = document.createElement('i');
      dot.className = 'mp-dot';
      dot.style.background = p.colorCss;

      const nameWrap = document.createElement('span');
      nameWrap.className = 'mp-pname';
      nameWrap.textContent = p.name;

      const badges = document.createElement('span');
      badges.className = 'mp-badges';
      if (p.isHost) {
        const b = document.createElement('span');
        b.className = 'mp-badge host';
        b.textContent = t('mpHostTag');
        badges.appendChild(b);
      }
      if (p.id === snap.selfId) {
        const b = document.createElement('span');
        b.className = 'mp-badge self';
        b.textContent = t('mpYou');
        badges.appendChild(b);
      }

      const modelTag = document.createElement('span');
      modelTag.className = 'mp-model';
      modelTag.textContent = vehicleLabel(p.model);

      li.append(dot, nameWrap, badges, modelTag);
      roster.appendChild(li);
    }
    section.appendChild(roster);

    const actions = document.createElement('div');
    actions.className = 'mp-lobby-actions';

    if (snap.role === 'host') {
      const canStart = connectedCount >= MIN_ROOM_PLAYERS;
      const startBtn = document.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'mp-btn-primary';
      startBtn.textContent = t('mpStartMatch');
      startBtn.disabled = !canStart;
      startBtn.onclick = () => cb.multiplayer.startMatch();
      actions.appendChild(startBtn);

      if (!canStart) {
        const hint = document.createElement('p');
        hint.className = 'mp-hint';
        hint.textContent = t('mpWaitingMin');
        actions.appendChild(hint);
      }
    } else {
      const wait = document.createElement('div');
      wait.className = 'mp-wait';
      wait.innerHTML = `<i class="mp-pulse"></i><span>${t('mpWaitingHost')}</span>`;
      actions.appendChild(wait);
    }

    if (mpErrorCode) {
      const errBox = document.createElement('div');
      errBox.className = 'mp-err';
      errBox.setAttribute('role', 'alert');
      errBox.textContent = mapNetError(mpErrorCode, mpErrorDetail);
      actions.appendChild(errBox);
    }

    const leaveBtn = document.createElement('button');
    leaveBtn.type = 'button';
    leaveBtn.className = 'mp-btn-danger';
    leaveBtn.textContent = t('mpLeaveRoom');
    leaveBtn.onclick = () => {
      mpErrorCode = null;
      mpErrorDetail = '';
      leaveMultiplayerAndGo('mp_setup');
    };
    actions.appendChild(leaveBtn);

    section.appendChild(actions);
  }

  function row(parent: HTMLElement, name: string): HTMLElement {
    const r = document.createElement('div');
    r.className = 'opt-row';
    const title = document.createElement('span');
    title.className = 'opt-name';
    title.textContent = name;
    r.appendChild(title);
    parent.appendChild(r);
    return r;
  }

  function renderControls(): void {
    const section = screen(t('controls'));
    if (document.body.classList.contains('is-mobile')) {
      section.className = 'opt-list touch-help';
      const items: [string, string][] = [
        [t('touchLeftTitle'), t('touchLeftDesc')],
        [t('touchRightTitle'), t('touchRightDesc')],
        [t('touchMenuTitle'), t('touchMenuDesc')],
        [t('touchBarTitle'), t('touchBarDesc')],
      ];
      for (const [k, desc] of items) {
        const p = document.createElement('div');
        p.className = 'th-row';
        p.innerHTML = `<b>${k}</b><span>${desc}</span>`;
        section.appendChild(p);
      }
      return;
    }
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
    hint.textContent = t('rebindHint');
    section.appendChild(hint);

    // Map currently bound code -> [actionKey, actionName]
    const boundByCode = new Map<string, [string, string]>();
    for (const [action, name] of ACTIONS) {
      boundByCode.set(bound(action), [action, translateAction(action, name)]);
    }

    const keyEls = new Map<string, HTMLButtonElement>();
    const keyRowOf = new Map<string, number>();

    const startRebind = (action: string, keyEl: HTMLElement | undefined, tagEl: HTMLElement) => {
      cancelRebind();
      keyEl?.classList.add('wait');
      tagEl.classList.add('wait');
      hint.textContent = t('rebindWait');
      document.body.dataset.binding = '1';
      const onKey = (e: KeyboardEvent) => {
        if (!e.code) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        cancelRebind();
        if (e.code !== 'Escape') {
          const other = ACTIONS.find(([a]) => bound(a) === e.code)?.[0];
          if (other) settings.keys[other] = bound(action);
          settings.keys[action] = e.code;
          saveSettings();
        }
        renderControls();
      };
      addEventListener('keydown', onKey, true);
      activeRebindCleanup = () => {
        removeEventListener('keydown', onKey, true);
        keyEl?.classList.remove('wait');
        tagEl.classList.remove('wait');
      };
    };

    // Build minimal QWERTY key rows
    for (let rIdx = 0; rIdx < QWERTY_ROWS.length; rIdx++) {
      const rEl = document.createElement('div');
      rEl.className = 'kb-row';
      for (const k of QWERTY_ROWS[rIdx]!) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'kb-key';
        b.textContent = k.code === 'Space' ? t('keySpace') : k.code === 'Enter' ? t('keyEnter') : k.text;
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
      entries.push({ action, name: translateAction(action, name), code, top: isTop, orderX: acc });
    }

    const topItems = entries.filter((e) => e.top).sort((a, b) => a.orderX - b.orderX);
    const botItems = entries.filter((e) => !e.top).sort((a, b) => a.orderX - b.orderX);

    const pairs: {
      code: string;
      top: boolean;
      keyEl: HTMLButtonElement | undefined;
      tagEl: HTMLButtonElement;
      line?: SVGPathElement;
      dot?: SVGCircleElement;
    }[] = [];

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
          const kxRaw = kr.left + kr.width * 0.5 - bRect.left;
          const kx =
            kr.width > 120
              ? Math.max(kr.left - bRect.left + 16, Math.min(kr.right - bRect.left - 16, lx))
              : kxRaw;
          const ky = isTop ? kr.top - bRect.top : kr.bottom - bRect.top;

          const frac = (idx + 1) / (group.length + 1);
          const channelY = isTop ? bandTopY - 6 - frac * 26 : bandBotY + 6 + frac * 26;

          const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          path.setAttribute(
            'd',
            `M ${kx.toFixed(1)} ${ky.toFixed(1)} L ${kx.toFixed(1)} ${channelY.toFixed(1)} L ${lx.toFixed(1)} ${channelY.toFixed(1)} L ${lx.toFixed(1)} ${ly.toFixed(1)}`,
          );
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

    let drawRaf = requestAnimationFrame(() => {
      drawRaf = 0;
      drawLines();
    });
    const onResize = () => {
      if (drawRaf) return;
      drawRaf = requestAnimationFrame(() => {
        drawRaf = 0;
        drawLines();
      });
    };
    addEventListener('resize', onResize);
    activeResizeCleanup = () => {
      removeEventListener('resize', onResize);
      if (drawRaf) {
        cancelAnimationFrame(drawRaf);
        drawRaf = 0;
      }
    };
  }

  function renderOptions(): void {
    const list = screen(t('options'));
    list.className = 'opt-list';
    const slider = (
      name: string,
      key: 'volume' | 'ambientVolume' | 'sensitivity' | 'traffic',
      min: number,
      max: number,
      fmt: (v: number) => string,
    ) => {
      const wrap = document.createElement('span');
      wrap.className = 'opt-slider';
      const i = Object.assign(document.createElement('input'), {
        type: 'range',
        min: String(min),
        max: String(max),
        step: '0.05',
      });
      const val = document.createElement('b');
      val.className = 'opt-val';
      i.value = String(settings[key]);
      val.textContent = fmt(settings[key]);
      i.oninput = () => {
        settings[key] = Number(i.value);
        val.textContent = fmt(settings[key]);
        saveSettings();
      };
      wrap.append(i, val);
      row(list, name).appendChild(wrap);
    };

    const pct = (v: number) => `${Math.round(v * 100)}%`;
    slider(t('masterVolume'), 'volume', 0, 1, pct);
    slider(t('ambientVolume'), 'ambientVolume', 0, 1, pct);
    slider(t('sensitivity'), 'sensitivity', 0.3, 2.5, (v) => `${v.toFixed(2)}×`);
    slider(t('traffic'), 'traffic', 0, 1, pct);

    const rawQ = Number.isFinite(settings.quality) ? Math.round(settings.quality) : 2;
    const clampedQ = Math.max(0, Math.min(QUALITY_PROFILES.length - 1, rawQ));
    button(
      translateQuality(QUALITY_PROFILES[clampedQ]!.name),
      () => {
        settings.quality = (clampedQ + 1) % QUALITY_PROFILES.length;
        settings.autoQuality = false;
        cb.onQuality(settings.quality, false);
        saveSettings();
        renderOptions();
      },
      row(list, t('graphicsQuality')),
    );

    button(
      settings.autoQuality ? t('autoOn') : t('autoManual'),
      () => {
        settings.autoQuality = !settings.autoQuality;
        cb.onQuality(settings.quality, settings.autoQuality);
        saveSettings();
        renderOptions();
      },
      row(list, t('autoQuality')),
    );

    button(
      settings.mph ? 'mph' : 'km/h',
      () => {
        settings.mph = !settings.mph;
        saveSettings();
        renderOptions();
      },
      row(list, t('units')),
    );

    button(
      t('languageValue'),
      () => {
        setLang(getLang() === 'it' ? 'en' : 'it');
      },
      row(list, t('language')),
    );
  }

  function handleMpSnapshot(snap: RoomSnapshot): void {
    const cur = viewStack[viewStack.length - 1] ?? 'home';
    if (snap.status === 'playing') {
      if (!mpPlaying) {
        mpPlaying = true;
        started = true;
        closeMenu();
      }
      return;
    }

    if (snap.status === 'lobby' && cur === 'mp_lobby') {
      renderMpLobby();
      return;
    }

    if (snap.status === 'error' && snap.errorCode) {
      mpBusy = false;
      mpErrorCode = snap.errorCode;
      mpErrorDetail = snap.errorDetail;
      if (cur === 'mp_lobby') {
        mpPlaying = false;
        started = false;
        viewStack = ['home', 'mp_setup'];
        renderMpSetup();
      } else if (cur === 'mp_setup') {
        renderMpSetup();
      }
    }
  }

  cb.multiplayer.subscribe(handleMpSnapshot);

  onLangChange(() => {
    renderView(viewStack[viewStack.length - 1] ?? 'home');
  });

  renderHome();
  return {
    open: () => {
      if (cb.multiplayer.snapshot.status === 'lobby' && !started) {
        viewStack = ['home', 'mp_lobby'];
        renderMpLobby();
      } else {
        renderHome();
      }
      root.hidden = false;
      if (document.pointerLockElement && typeof document.exitPointerLock === 'function') {
        document.exitPointerLock();
      }
    },
    close: () => {
      closeMenu();
    },
    handleEscape: () => {
      if (document.body.dataset.binding === '1') return;
      goBack(true);
    },
    openMultiplayerError: (code: NetErrorCode, detail?: string) => {
      mpBusy = false;
      mpPlaying = false;
      started = false;
      mpErrorCode = code;
      mpErrorDetail = detail ?? '';
      viewStack = ['home', 'mp_setup'];
      renderMpSetup();
      root.hidden = false;
      if (document.pointerLockElement && typeof document.exitPointerLock === 'function') {
        document.exitPointerLock();
      }
    },
    setMultiplayerStarted: (playing: boolean) => {
      mpPlaying = playing;
      if (playing) started = true;
    },
    get visible() {
      return !root.hidden;
    },
    get currentView() {
      return viewStack[viewStack.length - 1] ?? 'home';
    },
  };
}
