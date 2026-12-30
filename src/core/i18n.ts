import { saveSettings, settings, type Lang } from './settings';

export type { Lang };

const STRINGS = {
  it: {
    play: 'Gioca',
    resume: 'Continua',
    gallery: 'Galleria',
    controls: 'Comandi',
    options: 'Impostazioni',
    back: 'Indietro',
    backTitle: 'Indietro (Esc)',
    language: 'Lingua',
    languageValue: 'Italiano',
    masterVolume: 'Volume generale',
    ambientVolume: 'Volume ambientale',
    sensitivity: 'Sensibilità',
    traffic: 'Traffico',
    graphicsQuality: 'Qualità Grafica',
    autoQuality: 'Qualità Automatica',
    autoOn: 'Attiva',
    autoManual: 'Manuale',
    units: 'Unità',
    rebindHint: 'Clicca un tasto evidenziato o la sua etichetta per riassegnarlo.',
    rebindWait: 'Premi il nuovo tasto (Esc per annullare)…',
    keySpace: 'Spazio',
    keyEnter: 'Invio',
    touchLeftTitle: 'Joystick sinistra',
    touchLeftDesc: 'Muovi e sterza il pickup (o cammina a piedi)',
    touchRightTitle: 'Joystick destra',
    touchRightDesc: 'Ruota la telecamera o mira con fotocamera e video',
    touchMenuTitle: '☰ In alto a sinistra',
    touchMenuDesc: 'Apre le opzioni al centro dello schermo',
    touchBarTitle: 'Barra in alto a destra',
    touchBarDesc: 'Visuale, fari, foto, video e raddrizza veicolo',
    exportBtn: 'Esporta',
    deleteBtn: 'Elimina',
    photoTag: 'FOTO',
    videoTag: 'VIDEO',
    clickToEnlarge: 'Clicca per ingrandire',
    photoAlt: 'Foto',
    photoSaved: 'Foto salvata in galleria',
    videoSaved: 'Video salvato in galleria',
    vfTapSnap: 'TOCCA SCATTO',
    vfClickSnap: 'SCATTO [SX]',
    vfRecording: 'IN REGISTRAZIONE',
    vfTapRec: 'PREMI REC',
    vfStopClick: 'STOP [SX]',
    vfStartClick: 'AVVIA [SX]',
    mountHand: 'Mano',
    mountDash: 'Cruscotto',
    mountFoot: 'A piedi',
    lightsOn: 'Fari accesi',
    lightsOff: 'Fari spenti',
    qualityToast: 'Qualità',
    tornadoWarning: 'Allerta Tornado',
    rotationPrefix: 'Rotazione',
    radioAlert: 'Attenzione, cella in rotazione a',
    speedometerAria: 'Tachimetro',
    rotateTitle: 'Ruota il telefono',
    rotateDesc: 'Gira lo schermo in orizzontale per guidare al meglio.',
    rotateAria: 'Ruota il telefono in orizzontale',
    loaderSub: 'Stazione meteo · 1004 hPa · Pianure centrali',
    loadInit: 'Caricamento dati locali…',
    loadAudio: 'Caricamento dati locali e audio…',
    loadPhysics: 'Inizializzazione motore fisico…',
    loadWorld: 'Costruzione mondo e veicoli…',
    loadVeg: 'Preparazione vegetazione e terreno…',
    loadWeather: 'Configurazione meteo e ambiente…',
    loadPipeline: 'Pipeline grafica e post-processing…',
    loadTruck: 'Assemblaggio veicolo…',
    loadCam: 'Preparazione strumenti e fotocamera…',
    loadAssets: 'Caricamento texture e modelli…',
    loadTerrain: 'Generazione terreno…',
    loadFields: 'Preparazione campi e vegetazione…',
    loadShaders: 'Compilazione atmosfera e shader…',
    loadReady: 'Pronto',
    dbgQuality: 'Qualità',
    dbgAuto: 'Auto',
    dbgParticles: 'Particelle',
    dbgWind: 'Vento',
    dbgSurface: 'Fondo',
    dbgPos: 'Posizione',
    tcOptions: 'Apri opzioni',
    tcOptionsShort: 'Opzioni',
    tcView: 'Cambia visuale',
    tcViewShort: 'Visuale',
    tcLights: 'Fari',
    tcPhoto: 'Foto',
    tcVideo: 'Video',
    tcReset: 'Raddrizza veicolo',
    tcResetShort: 'Raddrizza',
    tcZoomOut: 'Zoom indietro',
    tcZoomIn: 'Zoom avanti',
    tcMount: 'Cambia supporto',
    tcMountShort: 'Supporto',
    tcWipe: 'Pulisci lente',
    tcWipeShort: 'Pulisci',
    tcClose: 'Chiudi fotocamera',
    tcCloseShort: 'Chiudi',
    tcJoyDrive: 'Joystick guida',
    tcCapture: 'Scatta o registra',
    tcJoyLook: 'Joystick visuale',
    playSolo: 'Gioca da solo',
    playFriends: 'Gioca con amici',
    mpTitle: 'Gioca con amici',
    mpNameLabel: 'Nome giocatore',
    mpNamePlaceholder: 'Il tuo nome (max 14)',
    mpCreateRoom: 'Crea stanza',
    mpJoinRoom: 'Entra con codice',
    mpCodePlaceholder: 'ABCD',
    mpJoinBtn: 'Entra',
    mpLobbyTitle: 'Stanza',
    mpRoomCode: 'Codice stanza',
    mpCopyCode: 'Copia codice',
    mpCopied: 'Copiato',
    mpPlayers: 'Giocatori',
    mpYou: 'Tu',
    mpHostTag: 'Host',
    mpStartMatch: 'Avvia partita',
    mpWaitingMin: 'Servono almeno 2 giocatori per iniziare',
    mpWaitingHost: 'In attesa che l’host avvii la partita…',
    mpConnecting: 'Connessione alla stanza…',
    mpLeaveRoom: 'Esci dalla stanza',
    mpRoomPill: 'Stanza',
    mpLeaderboard: 'Classifica',
    mpVehiclePickup: 'Pickup',
    mpVehicleWagon: 'Wagon',
    mpVehicleCoupe: 'Coupé',
    mpErrInvalidName: 'Inserisci un nome valido (1–14 caratteri).',
    mpErrWrongCode: 'Codice stanza non trovato o non valido.',
    mpErrRoomFull: 'La stanza è piena (massimo 6 giocatori).',
    mpErrHostDisconnected: 'L’host si è disconnesso. Partita terminata.',
    mpErrTimeout: 'Tempo scaduto durante la connessione alla stanza.',
    mpErrPeer: 'Errore di rete WebRTC. Riprova tra qualche secondo.',
    mpScoreToast: 'punti',
    mpJoinedToast: 'è entrato nella stanza',
    mpLeftToast: 'ha lasciato la stanza',
    mpTurnHint: 'Connessione P2P tramite STUN; su reti restrittive configura un server TURN.',
  },
  en: {
    play: 'Play',
    resume: 'Resume',
    gallery: 'Gallery',
    controls: 'Controls',
    options: 'Settings',
    back: 'Back',
    backTitle: 'Back (Esc)',
    language: 'Language',
    languageValue: 'English',
    masterVolume: 'Master volume',
    ambientVolume: 'Ambient volume',
    sensitivity: 'Sensitivity',
    traffic: 'Traffic',
    graphicsQuality: 'Graphics Quality',
    autoQuality: 'Auto Quality',
    autoOn: 'On',
    autoManual: 'Manual',
    units: 'Units',
    rebindHint: 'Click a highlighted key or its label to rebind it.',
    rebindWait: 'Press the new key (Esc to cancel)…',
    keySpace: 'Space',
    keyEnter: 'Enter',
    touchLeftTitle: 'Left joystick',
    touchLeftDesc: 'Drive and steer the pickup (or walk on foot)',
    touchRightTitle: 'Right joystick',
    touchRightDesc: 'Rotate camera or aim in photo & video mode',
    touchMenuTitle: '☰ Top left',
    touchMenuDesc: 'Opens options centered on screen',
    touchBarTitle: 'Top right bar',
    touchBarDesc: 'Camera view, headlights, photo, video & reset truck',
    exportBtn: 'Export',
    deleteBtn: 'Delete',
    photoTag: 'PHOTO',
    videoTag: 'VIDEO',
    clickToEnlarge: 'Click to enlarge',
    photoAlt: 'Photo',
    photoSaved: 'Photo saved to gallery',
    videoSaved: 'Video saved to gallery',
    vfTapSnap: 'TAP SNAP',
    vfClickSnap: 'SNAP [LMB]',
    vfRecording: 'RECORDING',
    vfTapRec: 'TAP REC',
    vfStopClick: 'STOP [LMB]',
    vfStartClick: 'REC [LMB]',
    mountHand: 'Handheld',
    mountDash: 'Dash',
    mountFoot: 'On Foot',
    lightsOn: 'Headlights on',
    lightsOff: 'Headlights off',
    qualityToast: 'Quality',
    tornadoWarning: 'Tornado Warning',
    rotationPrefix: 'Rotation',
    radioAlert: 'Warning, rotating cell to the',
    speedometerAria: 'Speedometer',
    rotateTitle: 'Rotate your phone',
    rotateDesc: 'Turn your screen horizontally for the best driving experience.',
    rotateAria: 'Rotate your phone horizontally',
    loaderSub: 'Weather station · 1004 hPa · Central Plains',
    loadInit: 'Loading local data…',
    loadAudio: 'Loading local data & audio…',
    loadPhysics: 'Initializing physics engine…',
    loadWorld: 'Building world & vehicles…',
    loadVeg: 'Preparing vegetation & terrain…',
    loadWeather: 'Configuring weather & atmosphere…',
    loadPipeline: 'Graphics pipeline & post-processing…',
    loadTruck: 'Assembling pickup truck…',
    loadCam: 'Preparing instruments & camera…',
    loadAssets: 'Loading textures & models…',
    loadTerrain: 'Generating terrain…',
    loadFields: 'Preparing fields & vegetation…',
    loadShaders: 'Compiling atmosphere & shaders…',
    loadReady: 'Ready',
    dbgQuality: 'Quality',
    dbgAuto: 'Auto',
    dbgParticles: 'Particles',
    dbgWind: 'Wind',
    dbgSurface: 'Surface',
    dbgPos: 'Position',
    tcOptions: 'Open options',
    tcOptionsShort: 'Options',
    tcView: 'Cycle camera view',
    tcViewShort: 'View',
    tcLights: 'Headlights',
    tcPhoto: 'Photo',
    tcVideo: 'Video',
    tcReset: 'Reset vehicle',
    tcResetShort: 'Reset',
    tcZoomOut: 'Zoom out',
    tcZoomIn: 'Zoom in',
    tcMount: 'Switch mount',
    tcMountShort: 'Mount',
    tcWipe: 'Wipe lens',
    tcWipeShort: 'Wipe',
    tcClose: 'Close camera',
    tcCloseShort: 'Close',
    tcJoyDrive: 'Drive joystick',
    tcCapture: 'Snap or record',
    tcJoyLook: 'Look joystick',
    playSolo: 'Play solo',
    playFriends: 'Play with friends',
    mpTitle: 'Play with friends',
    mpNameLabel: 'Player name',
    mpNamePlaceholder: 'Your name (max 14)',
    mpCreateRoom: 'Create room',
    mpJoinRoom: 'Join with code',
    mpCodePlaceholder: 'ABCD',
    mpJoinBtn: 'Join',
    mpLobbyTitle: 'Room',
    mpRoomCode: 'Room code',
    mpCopyCode: 'Copy code',
    mpCopied: 'Copied',
    mpPlayers: 'Players',
    mpYou: 'You',
    mpHostTag: 'Host',
    mpStartMatch: 'Start match',
    mpWaitingMin: 'At least 2 players required to start',
    mpWaitingHost: 'Waiting for the host to start the match…',
    mpConnecting: 'Connecting to room…',
    mpLeaveRoom: 'Leave room',
    mpRoomPill: 'Room',
    mpLeaderboard: 'Leaderboard',
    mpVehiclePickup: 'Pickup',
    mpVehicleWagon: 'Wagon',
    mpVehicleCoupe: 'Coupé',
    mpErrInvalidName: 'Enter a valid name (1–14 characters).',
    mpErrWrongCode: 'Room code not found or invalid.',
    mpErrRoomFull: 'Room is full (maximum 6 players).',
    mpErrHostDisconnected: 'Host disconnected. Match ended.',
    mpErrTimeout: 'Connection to the room timed out.',
    mpErrPeer: 'WebRTC network error. Please try again.',
    mpScoreToast: 'pts',
    mpJoinedToast: 'joined the room',
    mpLeftToast: 'left the room',
    mpTurnHint: 'P2P via STUN; configure a TURN server for restrictive networks.',
  },
} as const;

export type I18nKey = keyof typeof STRINGS.it;

const ACTION_EN: Record<string, string> = {
  KeyW: 'Forward',
  KeyS: 'Reverse',
  KeyA: 'Left',
  KeyD: 'Right',
  Space: 'Brake',
  KeyR: 'Reset',
  KeyL: 'Lights',
  KeyV: 'View',
  KeyC: 'Photo',
  KeyB: 'Mount',
  Enter: 'Video',
  KeyX: 'Wipe',
  Tab: 'Gallery',
  KeyP: 'Pause',
};

const QUALITY_EN: Record<string, string> = {
  Basso: 'Low',
  Medio: 'Medium',
  Alto: 'High',
  Ultra: 'Ultra',
  Cinematografico: 'Cinematic',
};

const WEATHER_EN: Record<string, string> = {
  Sereno: 'Clear',
  Velato: 'Partly Cloudy',
  Coperto: 'Overcast',
  Pioggerellina: 'Drizzle',
  Pioggia: 'Rain',
  Supercella: 'Supercell',
  Temporale: 'Thunderstorm',
  Grandine: 'Hail',
  Schiarita: 'Clearing',
};

const HOUR_EN: Record<string, string> = {
  Mattina: 'Morning',
  Pomeriggio: 'Afternoon',
  Tramonto: 'Sunset',
  Notte: 'Night',
};

const TORNADO_KIND_EN: Record<string, string> = {
  Corda: 'Rope',
  Cono: 'Cone',
  Cuneo: 'Wedge',
  Multivortice: 'Multi-vortex',
  Gemelli: 'Twins',
  Cielo: 'Sky',
};

export const COMPASS_POINTS: Record<Lang, readonly string[]> = {
  it: ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'],
  en: ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'],
};

export const RADIO_DIRECTIONS: Record<Lang, readonly string[]> = {
  it: ['nord', 'nord est', 'est', 'sud est', 'sud', 'sud ovest', 'ovest', 'nord ovest'],
  en: ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'],
};

const listeners = new Set<(lang: Lang) => void>();

export function getLang(): Lang {
  return settings.language === 'en' ? 'en' : 'it';
}

export function t(key: I18nKey): string {
  return STRINGS[getLang()][key];
}

export function translateAction(code: string, fallbackIt: string): string {
  return getLang() === 'en' ? ACTION_EN[code] ?? fallbackIt : fallbackIt;
}

export function translateQuality(nameIt: string): string {
  return getLang() === 'en' ? QUALITY_EN[nameIt] ?? nameIt : nameIt;
}

export function translateWeather(nameIt: string): string {
  return getLang() === 'en' ? WEATHER_EN[nameIt] ?? nameIt : nameIt;
}

export function translateHour(nameIt: string): string {
  return getLang() === 'en' ? HOUR_EN[nameIt] ?? nameIt : nameIt;
}

export function translateTornadoKind(kindIt: string): string {
  return getLang() === 'en' ? TORNADO_KIND_EN[kindIt] ?? kindIt : kindIt;
}

export function translateTornadoLabel(labelIt: string): string {
  if (getLang() !== 'en') return labelIt;
  if (labelIt === 'Cielo') return 'Sky';
  const spaceIdx = labelIt.indexOf(' ');
  if (spaceIdx > 0) {
    const kind = labelIt.slice(0, spaceIdx);
    const rest = labelIt.slice(spaceIdx);
    return `${TORNADO_KIND_EN[kind] ?? kind}${rest}`;
  }
  return TORNADO_KIND_EN[labelIt] ?? labelIt;
}

export function syncStaticDomLanguage(): void {
  if (typeof document === 'undefined') return;
  const lang = getLang();
  document.documentElement.lang = lang;
  const ldSub = document.querySelector<HTMLElement>('#loader .ld-sub span');
  if (ldSub) ldSub.textContent = t('loaderSub');
  const ro = document.getElementById('rotate-overlay');
  if (ro) {
    ro.setAttribute('aria-label', t('rotateAria'));
    const h2 = ro.querySelector('h2');
    const p = ro.querySelector('p');
    if (h2) h2.textContent = t('rotateTitle');
    if (p) p.textContent = t('rotateDesc');
  }
}

export function setLang(lang: Lang): void {
  const next: Lang = lang === 'en' ? 'en' : 'it';
  if (settings.language === next) return;
  settings.language = next;
  saveSettings();
  syncStaticDomLanguage();
  listeners.forEach((cb) => cb(next));
}

export function onLangChange(cb: (lang: Lang) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
