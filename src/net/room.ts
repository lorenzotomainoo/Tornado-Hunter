// Traffic goes through a WebSocket relay (relay.ts): direct WebRTC failed on ICE/TURN
import { RelayPeer as Peer, type RelayConn as DataConnection } from './relay';
import { getPeerOptions } from './ice';
import {
  MAX_PLAYER_NAME,
  MAX_ROOM_PLAYERS,
  MIN_ROOM_PLAYERS,
  PEER_ID_PREFIX,
  PLAYER_COLORS,
  ROOM_ALPHABET,
  ROOM_CODE_LENGTH,
  VEHICLE_MODELS,
  VEHICLE_SYNC_HZ,
  type CaptureReport,
  type MultiplayerController,
  type NetErrorCode,
  type PlayerColorPreset,
  type PlayerInfo,
  type RoomSnapshot,
  type ScoreAwardNotice,
  type TornadoSyncState,
  type VehicleModelId,
  type VehicleSnapshot,
  type WeatherSyncState,
  type WorldSyncPacket,
} from './types';

const TOKEN_STORAGE_KEY = 'doppler_mp_token';
const PEER_OPEN_TIMEOUT_MS = 12_000;
const JOIN_HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_HOST_CODE_RETRIES = 5;
const WORLD_SYNC_INTERVAL_MS = 500; // ~2 Hz
const VEHICLE_SYNC_INTERVAL_MS = Math.max(40, Math.round(1000 / VEHICLE_SYNC_HZ));
const PHOTO_COOLDOWN_MS = 1500;
const VIDEO_COOLDOWN_MS = 2000;
const TORNADO_CAPTURE_GRACE_MS = 8000;

interface InternalPlayerRecord {
  id: string;
  token: string;
  normName: string;
  name: string;
  colorHex: number;
  colorCss: string;
  model: VehicleModelId;
  score: number;
  isHost: boolean;
  connected: boolean;
  lastPhotoMs: number;
  lastVideoMs: number;
}

type ClientToHostPacket =
  | { type: 'join'; name: string; token: string }
  | { type: 'veh'; snap: VehicleSnapshot }
  | { type: 'capture'; report: CaptureReport }
  | { type: 'leave' };

type HostToClientPacket =
  | {
      type: 'welcome';
      selfId: string;
      code: string;
      seed: number;
      started: boolean;
      players: PlayerInfo[];
      world: WorldSyncPacket | null;
    }
  | { type: 'reject'; code: NetErrorCode; detail?: string }
  | { type: 'roster'; players: PlayerInfo[]; started: boolean; seed: number }
  | { type: 'start'; seed: number; players: PlayerInfo[]; world: WorldSyncPacket | null }
  | { type: 'veh_batch'; vehicles: VehicleSnapshot[] }
  | { type: 'world'; packet: WorldSyncPacket }
  | { type: 'score_award'; notice: ScoreAwardNotice; players: PlayerInfo[] }
  | { type: 'host_bye' };

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return v < min ? min : v > max ? max : v;
}

function randomInt(maxExclusive: number): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0]! % maxExclusive;
  }
  return Math.floor(Math.random() * maxExclusive);
}

function generateRoomCode(): string {
  let out = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    out += ROOM_ALPHABET[randomInt(ROOM_ALPHABET.length)]!;
  }
  return out;
}

function sanitizeRoomCode(raw: string): string {
  const upper = raw.trim().toUpperCase();
  let out = '';
  for (let i = 0; i < upper.length; i++) {
    const ch = upper[i]!;
    if (ROOM_ALPHABET.includes(ch)) out += ch;
  }
  return out;
}

function sanitizeName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

function getClientToken(): string {
  // Use sessionStorage so multiple tabs in the SAME browser get distinct player tokens
  // while still preserving the exact token across page reloads / seed-sync rejoins!
  if (typeof sessionStorage !== 'undefined') {
    try {
      const existing = sessionStorage.getItem(TOKEN_STORAGE_KEY);
      if (existing && existing.length >= 8) return existing;
      const fresh = generateRandomId('tok');
      sessionStorage.setItem(TOKEN_STORAGE_KEY, fresh);
      return fresh;
    } catch {
      // Fallback to per-session token if storage is blocked
    }
  }
  return generateRandomId('tok');
}

function generateRandomId(prefix: string): string {
  const partA = randomInt(0x7fffffff).toString(36);
  const partB = Date.now().toString(36);
  return `${prefix}-${partA}-${partB}`;
}

function toPlayerInfo(rec: InternalPlayerRecord): PlayerInfo {
  return {
    id: rec.id,
    name: rec.name,
    colorHex: rec.colorHex,
    colorCss: rec.colorCss,
    model: rec.model,
    score: rec.score,
    isHost: rec.isHost,
    connected: rec.connected,
  };
}

function isFiniteVehicleSnap(v: unknown): v is VehicleSnapshot {
  if (!v || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  return (
    typeof s.wx === 'number' &&
    Number.isFinite(s.wx) &&
    typeof s.wy === 'number' &&
    Number.isFinite(s.wy) &&
    typeof s.wz === 'number' &&
    Number.isFinite(s.wz) &&
    typeof s.qx === 'number' &&
    Number.isFinite(s.qx) &&
    typeof s.qy === 'number' &&
    Number.isFinite(s.qy) &&
    typeof s.qz === 'number' &&
    Number.isFinite(s.qz) &&
    typeof s.qw === 'number' &&
    Number.isFinite(s.qw) &&
    typeof s.vx === 'number' &&
    Number.isFinite(s.vx) &&
    typeof s.vy === 'number' &&
    Number.isFinite(s.vy) &&
    typeof s.vz === 'number' &&
    Number.isFinite(s.vz) &&
    typeof s.steer === 'number' &&
    Number.isFinite(s.steer) &&
    typeof s.lights === 'boolean' &&
    typeof s.braking === 'boolean'
  );
}

function isCaptureReport(v: unknown): v is CaptureReport {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    (r.kind === 'photo' || r.kind === 'video') &&
    typeof r.rawScore === 'number' &&
    typeof r.distance === 'number' &&
    typeof r.ef === 'number' &&
    typeof r.framing === 'number' &&
    typeof r.durationSec === 'number' &&
    typeof r.tornadoLabel === 'string'
  );
}

function makeIdleSnapshot(): RoomSnapshot {
  return {
    active: false,
    role: 'none',
    status: 'idle',
    code: '',
    seed: 0,
    selfId: '',
    players: [],
    errorCode: null,
    errorDetail: '',
  };
}

export function createMultiplayerRoom(): MultiplayerController {
  const clientToken = getClientToken();

  let snap: RoomSnapshot = makeIdleSnapshot();
  let peer: Peer | null = null;
  let hostConn: DataConnection | null = null;
  let sessionGeneration = 0;

  // Host-only state
  let started = false;
  let roomSeed = 0;
  let roomCode = '';
  const playerRecords = new Map<string, InternalPlayerRecord>();
  const connToPlayerId = new Map<DataConnection, string>();
  const playerIdToConn = new Map<string, DataConnection>();
  const latestVehicles = new Map<string, VehicleSnapshot>();
  let relayTimer: number | null = null;
  let hadRemoteVehicles = false;

  // World sync tracking (host)
  let lastWorldPacket: WorldSyncPacket | null = null;
  let lastWorldBroadcastMs = 0;
  let lastWorldWeatherIdx = -1;
  let lastWorldHour = -1;
  let lastWorldTornadoKind = -2;
  let lastTornadoActiveMs = 0;
  let lastTornadoEf = 0;
  let hasObservedWorld = false;

  // Client send throttle
  let lastClientVehSendMs = 0;

  // Event listeners
  const snapListeners = new Set<(s: RoomSnapshot) => void>();
  const vehicleListeners = new Set<(vehicles: readonly VehicleSnapshot[]) => void>();
  const worldListeners = new Set<(state: WorldSyncPacket) => void>();
  const startListeners = new Set<(seed: number) => void>();
  const scoreListeners = new Set<(notice: ScoreAwardNotice) => void>();
  const disconnectListeners = new Set<(code: NetErrorCode, detail?: string) => void>();

  function emitSnapshot(next: RoomSnapshot): void {
    snap = next;
    snapListeners.forEach((cb) => cb(snap));
  }

  function updateSnapshot(patch: Partial<RoomSnapshot>): void {
    emitSnapshot({ ...snap, ...patch });
  }

  function emitRemoteVehicles(list: readonly VehicleSnapshot[]): void {
    if (list.length === 0 && !hadRemoteVehicles) return;
    hadRemoteVehicles = list.length > 0;
    vehicleListeners.forEach((cb) => cb(list));
  }

  function emitWorldSync(packet: WorldSyncPacket): void {
    worldListeners.forEach((cb) => cb(packet));
  }

  function emitMatchStart(seed: number): void {
    startListeners.forEach((cb) => cb(seed));
  }

  function emitScoreAward(notice: ScoreAwardNotice): void {
    scoreListeners.forEach((cb) => cb(notice));
  }

  function emitDisconnect(code: NetErrorCode, detail?: string): void {
    disconnectListeners.forEach((cb) => cb(code, detail));
  }

  function getRosterArray(): PlayerInfo[] {
    const arr: PlayerInfo[] = [];
    playerRecords.forEach((rec) => arr.push(toPlayerInfo(rec)));
    return arr;
  }

  function countConnectedPlayers(excludeId?: string): number {
    let count = 0;
    playerRecords.forEach((rec) => {
      if (rec.connected && rec.id !== excludeId) count++;
    });
    return count;
  }

  function pickColorPreset(): PlayerColorPreset {
    const usedAll = new Set<number>();
    const usedConnected = new Set<number>();
    playerRecords.forEach((rec) => {
      usedAll.add(rec.colorHex);
      if (rec.connected) usedConnected.add(rec.colorHex);
    });

    const unusedAll = PLAYER_COLORS.filter((c) => !usedAll.has(c.hex));
    if (unusedAll.length > 0) {
      return unusedAll[randomInt(unusedAll.length)]!;
    }
    const unusedConnected = PLAYER_COLORS.filter((c) => !usedConnected.has(c.hex));
    if (unusedConnected.length > 0) {
      return unusedConnected[randomInt(unusedConnected.length)]!;
    }
    return PLAYER_COLORS[randomInt(PLAYER_COLORS.length)]!;
  }

  function pickVehicleModel(): VehicleModelId {
    const counts = new Map<VehicleModelId, number>();
    for (const m of VEHICLE_MODELS) counts.set(m, 0);
    playerRecords.forEach((rec) => {
      if (rec.connected) {
        counts.set(rec.model, (counts.get(rec.model) ?? 0) + 1);
      }
    });

    let minCount = Infinity;
    counts.forEach((c) => {
      if (c < minCount) minCount = c;
    });
    const candidates = VEHICLE_MODELS.filter((m) => (counts.get(m) ?? 0) === minCount);
    return candidates[randomInt(candidates.length)]!;
  }

  function safeSend(conn: DataConnection | null, payload: HostToClientPacket | ClientToHostPacket): void {
    if (!conn) return;
    const doSend = () => {
      try {
        conn.send(payload);
      } catch {
        // Ignore send errors on closing channels
      }
    };
    if (conn.open) {
      doSend();
    } else {
      // Firefox/PeerJS can deliver initial `data` 1 tick before `conn.open` flips true
      conn.once('open', doSend);
    }
  }

  function broadcastToClients(payload: HostToClientPacket): void {
    playerIdToConn.forEach((conn) => safeSend(conn, payload));
  }

  function broadcastRoster(): void {
    const players = getRosterArray();
    updateSnapshot({ players });
    broadcastToClients({
      type: 'roster',
      players,
      started,
      seed: roomSeed,
    });
  }

  function startHostRelayLoop(): void {
    stopHostRelayLoop();
    relayTimer = window.setInterval(() => {
      if (snap.role !== 'host' || !snap.active) return;
      const batch: VehicleSnapshot[] = [];
      const remoteOnly: VehicleSnapshot[] = [];

      latestVehicles.forEach((v, id) => {
        const rec = playerRecords.get(id);
        if (!rec || !rec.connected) return;
        batch.push(v);
        if (id !== snap.selfId) remoteOnly.push(v);
      });

      if (batch.length > 0 && playerIdToConn.size > 0) {
        broadcastToClients({ type: 'veh_batch', vehicles: batch });
      }
      emitRemoteVehicles(remoteOnly);
    }, VEHICLE_SYNC_INTERVAL_MS);
  }

  function stopHostRelayLoop(): void {
    if (relayTimer !== null) {
      window.clearInterval(relayTimer);
      relayTimer = null;
    }
  }

  function resetInternalState(sendBye: boolean): void {
    sessionGeneration++;
    stopHostRelayLoop();

    if (sendBye) {
      if (snap.role === 'host') {
        broadcastToClients({ type: 'host_bye' });
      } else if (snap.role === 'client' && hostConn) {
        safeSend(hostConn, { type: 'leave' });
      }
    }

    playerIdToConn.forEach((conn) => {
      try {
        conn.close();
      } catch {
        // Ignore close errors
      }
    });
    playerIdToConn.clear();
    connToPlayerId.clear();
    playerRecords.clear();
    latestVehicles.clear();

    if (hostConn) {
      try {
        hostConn.close();
      } catch {
        // Ignore
      }
      hostConn = null;
    }

    if (peer) {
      try {
        peer.destroy();
      } catch {
        // Ignore
      }
      peer = null;
    }

    started = false;
    roomSeed = 0;
    roomCode = '';
    lastWorldPacket = null;
    lastWorldBroadcastMs = 0;
    lastWorldWeatherIdx = -1;
    lastWorldHour = -1;
    lastWorldTornadoKind = -2;
    lastTornadoActiveMs = 0;
    lastTornadoEf = 0;
    hasObservedWorld = false;
    lastClientVehSendMs = 0;

    emitRemoteVehicles([]);
  }

  function hostProcessCapture(playerId: string, report: CaptureReport): void {
    if (snap.role !== 'host' || !started) return;
    const rec = playerRecords.get(playerId);
    if (!rec || !rec.connected) return;

    const now = Date.now();
    if (report.kind === 'photo') {
      if (now - rec.lastPhotoMs < PHOTO_COOLDOWN_MS) return;
    } else {
      if (now - rec.lastVideoMs < VIDEO_COOLDOWN_MS) return;
    }

    // Validate tornado presence against host's authoritative world state
    if (hasObservedWorld && now - lastTornadoActiveMs > TORNADO_CAPTURE_GRACE_MS) {
      return;
    }

    const framing = clamp(report.framing, 0, 1);
    const rawScore = clamp(report.rawScore, 0, 1000);
    if (framing < 0.04 && rawScore <= 0) return;

    const distance = clamp(report.distance, 15, 2500);
    const reportedEf = Math.round(clamp(report.ef, 0, 5));
    const ef =
      hasObservedWorld && lastTornadoActiveMs > 0
        ? Math.min(reportedEf, Math.max(0, Math.min(5, Math.round(lastTornadoEf))))
        : reportedEf;
    const durationSec = clamp(report.durationSec, 0, 120);

    const distFactor = 0.45 + clamp((900 - distance) / 900, 0, 1) * 1.35;
    const efFactor = 1 + ef * 0.28;
    const frameFactor = 0.35 + framing * 0.95;

    let points = 0;
    if (report.kind === 'photo') {
      const base = clamp(rawScore > 0 ? rawScore * 0.55 + 45 : 95, 40, 260);
      points = Math.round(clamp(base * distFactor * efFactor * frameFactor, 15, 950));
      rec.lastPhotoMs = now;
    } else {
      const durFactor = 0.75 + Math.min(durationSec, 45) * 0.055;
      const base = clamp(rawScore > 0 ? rawScore * 0.6 + 60 : 120, 55, 300);
      points = Math.round(clamp(base * distFactor * efFactor * frameFactor * durFactor, 25, 1600));
      rec.lastVideoMs = now;
    }

    if (points <= 0) return;

    rec.score += points;
    const players = getRosterArray();
    const notice: ScoreAwardNotice = {
      playerId: rec.id,
      playerName: rec.name,
      delta: points,
      total: rec.score,
      kind: report.kind,
    };

    updateSnapshot({ players });
    emitScoreAward(notice);
    broadcastToClients({ type: 'score_award', notice, players });
  }

  function handleHostIncomingConnection(conn: DataConnection, gen: number): void {
    let joinedPlayerId: string | null = null;
    let joinTimeoutId: number | null = window.setTimeout(() => {
      if (gen !== sessionGeneration || joinedPlayerId) return;
      try {
        conn.close();
      } catch {
        // Ignore
      }
    }, JOIN_HANDSHAKE_TIMEOUT_MS);

    const clearJoinTimeout = () => {
      if (joinTimeoutId !== null) {
        window.clearTimeout(joinTimeoutId);
        joinTimeoutId = null;
      }
    };

    const disconnectClient = () => {
      clearJoinTimeout();
      if (gen !== sessionGeneration) return;
      const pid = connToPlayerId.get(conn);
      connToPlayerId.delete(conn);
      if (!pid) return;
      // Only mark disconnected if this connection is still the active one for that player
      if (playerIdToConn.get(pid) === conn) {
        playerIdToConn.delete(pid);
        latestVehicles.delete(pid);
        const rec = playerRecords.get(pid);
        if (rec) {
          rec.connected = false;
        }
        broadcastRoster();
      }
    };

    conn.on('data', (raw: unknown) => {
      if (gen !== sessionGeneration) return;
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as ClientToHostPacket;

      if (msg.type === 'join') {
        clearJoinTimeout();
        if (joinedPlayerId) return;

        const cleanName = sanitizeName(typeof msg.name === 'string' ? msg.name : '');
        if (cleanName.length < 1 || cleanName.length > MAX_PLAYER_NAME) {
          safeSend(conn, { type: 'reject', code: 'invalid_name' });
          window.setTimeout(() => {
            try {
              conn.close();
            } catch {
              // Ignore
            }
          }, 80);
          return;
        }

        const normName = cleanName.toLowerCase();
        const reqToken = typeof msg.token === 'string' && msg.token.length >= 6 ? msg.token : '';

        // Attempt to restore returning player by persistent token or matching disconnected name
        let restored: InternalPlayerRecord | undefined;
        if (reqToken) {
          playerRecords.forEach((rec) => {
            if (!rec.isHost && rec.token === reqToken) restored = rec;
          });
        }
        if (!restored) {
          playerRecords.forEach((rec) => {
            if (!rec.isHost && !rec.connected && rec.normName === normName) restored = rec;
          });
        }

        const activeCount = countConnectedPlayers(restored?.id);
        if (activeCount >= MAX_ROOM_PLAYERS) {
          safeSend(conn, { type: 'reject', code: 'room_full' });
          window.setTimeout(() => {
            try {
              conn.close();
            } catch {
              // Ignore
            }
          }, 80);
          return;
        }

        let record: InternalPlayerRecord;
        if (restored) {
          // If old socket for same token was still lingering, replace it cleanly
          const prevConn = playerIdToConn.get(restored.id);
          if (prevConn && prevConn !== conn) {
            connToPlayerId.delete(prevConn);
            try {
              prevConn.close();
            } catch {
              // Ignore
            }
          }
          restored.name = cleanName;
          restored.normName = normName;
          if (reqToken) restored.token = reqToken;
          restored.connected = true;
          record = restored;
        } else {
          const color = pickColorPreset();
          const model = pickVehicleModel();
          record = {
            id: generateRandomId('p'),
            token: reqToken || generateRandomId('tok'),
            normName,
            name: cleanName,
            colorHex: color.hex,
            colorCss: color.css,
            model,
            score: 0,
            isHost: false,
            connected: true,
            lastPhotoMs: 0,
            lastVideoMs: 0,
          };
          playerRecords.set(record.id, record);
        }

        joinedPlayerId = record.id;
        connToPlayerId.set(conn, record.id);
        playerIdToConn.set(record.id, conn);

        const players = getRosterArray();
        safeSend(conn, {
          type: 'welcome',
          selfId: record.id,
          code: roomCode,
          seed: roomSeed,
          started,
          players,
          world: lastWorldPacket,
        });
        broadcastRoster();
        return;
      }

      const pid = connToPlayerId.get(conn);
      if (!pid) return;

      if (msg.type === 'veh') {
        if (!isFiniteVehicleSnap(msg.snap)) return;
        latestVehicles.set(pid, {
          id: pid,
          wx: msg.snap.wx,
          wy: msg.snap.wy,
          wz: msg.snap.wz,
          qx: msg.snap.qx,
          qy: msg.snap.qy,
          qz: msg.snap.qz,
          qw: msg.snap.qw,
          vx: msg.snap.vx,
          vy: msg.snap.vy,
          vz: msg.snap.vz,
          steer: clamp(msg.snap.steer, -1, 1),
          lights: msg.snap.lights,
          braking: msg.snap.braking,
          t: Date.now(),
        });
      } else if (msg.type === 'capture') {
        if (!isCaptureReport(msg.report)) return;
        hostProcessCapture(pid, msg.report);
      } else if (msg.type === 'leave') {
        disconnectClient();
        try {
          conn.close();
        } catch {
          // Ignore
        }
      }
    });

    conn.on('close', disconnectClient);
    conn.on('error', disconnectClient);
  }

  async function openHostPeerWithRetry(gen: number): Promise<{ peer: Peer; code: string; peerId: string }> {
    let lastError = 'Unable to open host peer';

    for (let attempt = 0; attempt < MAX_HOST_CODE_RETRIES; attempt++) {
      if (gen !== sessionGeneration) throw new Error('cancelled');
      const code = generateRoomCode();
      const peerId = `${PEER_ID_PREFIX}${code}`;

      try {
        const openedPeer = await new Promise<Peer>((resolve, reject) => {
          const p = new Peer(peerId, getPeerOptions());
          let settled = false;
          const timer = window.setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              p.destroy();
            } catch {
              // Ignore
            }
            reject(Object.assign(new Error('timeout'), { netCode: 'timeout' as NetErrorCode }));
          }, PEER_OPEN_TIMEOUT_MS);

          p.once('open', () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            resolve(p);
          });

          p.once('error', (err) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            try {
              p.destroy();
            } catch {
              // Ignore
            }
            reject(err);
          });
        });

        return { peer: openedPeer, code, peerId };
      } catch (err: unknown) {
        const errObj = err as { type?: string; netCode?: NetErrorCode; message?: string };
        if (errObj?.type === 'unavailable-id') {
          lastError = 'Room code collision';
          continue;
        }
        throw err;
      }
    }

    throw Object.assign(new Error(lastError), { netCode: 'peer_error' as NetErrorCode });
  }

  function mapPeerErrorToCode(err: unknown, context: 'host' | 'join'): { code: NetErrorCode; detail: string } {
    const e = err as { type?: string; netCode?: NetErrorCode; message?: string };
    if (e?.netCode) {
      return { code: e.netCode, detail: e.message ?? '' };
    }
    const peerType = e?.type ?? '';
    if (peerType === 'peer-unavailable' || (context === 'join' && peerType === 'invalid-id')) {
      return { code: 'wrong_code', detail: e?.message ?? '' };
    }
    if (peerType === 'network' || peerType === 'server-error' || peerType === 'socket-error' || peerType === 'socket-closed') {
      return { code: 'peer_error', detail: e?.message ?? peerType };
    }
    return { code: 'peer_error', detail: e?.message ?? peerType };
  }

  async function createRoom(playerName: string, worldSeed: number): Promise<void> {
    const cleanName = sanitizeName(playerName);
    if (cleanName.length < 1 || cleanName.length > MAX_PLAYER_NAME) {
      emitSnapshot({
        ...makeIdleSnapshot(),
        status: 'error',
        errorCode: 'invalid_name',
      });
      return;
    }

    resetInternalState(false);
    const gen = sessionGeneration;
    roomSeed = Number.isFinite(worldSeed) ? worldSeed | 0 : 1987;

    emitSnapshot({
      active: true,
      role: 'host',
      status: 'connecting',
      code: '',
      seed: roomSeed,
      selfId: '',
      players: [],
      errorCode: null,
      errorDetail: '',
    });

    try {
      const opened = await openHostPeerWithRetry(gen);
      if (gen !== sessionGeneration) {
        opened.peer.destroy();
        return;
      }

      peer = opened.peer;
      roomCode = opened.code;
      const hostId = generateRandomId('host');
      const color = pickColorPreset();
      const model = pickVehicleModel();

      const hostRecord: InternalPlayerRecord = {
        id: hostId,
        token: clientToken,
        normName: cleanName.toLowerCase(),
        name: cleanName,
        colorHex: color.hex,
        colorCss: color.css,
        model,
        score: 0,
        isHost: true,
        connected: true,
        lastPhotoMs: 0,
        lastVideoMs: 0,
      };
      playerRecords.set(hostId, hostRecord);

      peer.on('connection', (conn) => {
        if (gen !== sessionGeneration) {
          try {
            conn.close();
          } catch {
            // Ignore
          }
          return;
        }
        handleHostIncomingConnection(conn, gen);
      });

      peer.on('disconnected', () => {
        if (gen !== sessionGeneration || !peer || peer.destroyed) return;
        // Attempt silent signaling reconnect while keeping existing P2P data channels alive
        try {
          peer.reconnect();
        } catch {
          // Ignore
        }
      });

      peer.on('error', (err) => {
        if (gen !== sessionGeneration) return;
        // Non-fatal transient peer errors while active are ignored if host peer isn't destroyed
        if (peer && !peer.destroyed && err.type !== 'server-error' && err.type !== 'browser-incompatible') {
          return;
        }
        const mapped = mapPeerErrorToCode(err, 'host');
        resetInternalState(false);
        emitSnapshot({
          ...makeIdleSnapshot(),
          status: 'error',
          errorCode: mapped.code,
          errorDetail: mapped.detail,
        });
        emitDisconnect(mapped.code, mapped.detail);
      });

      startHostRelayLoop();

      emitSnapshot({
        active: true,
        role: 'host',
        status: 'lobby',
        code: roomCode,
        seed: roomSeed,
        selfId: hostId,
        players: getRosterArray(),
        errorCode: null,
        errorDetail: '',
      });
    } catch (err: unknown) {
      if (gen !== sessionGeneration) return;
      const mapped = mapPeerErrorToCode(err, 'host');
      resetInternalState(false);
      emitSnapshot({
        ...makeIdleSnapshot(),
        status: 'error',
        errorCode: mapped.code,
        errorDetail: mapped.detail,
      });
    }
  }

  async function joinRoom(code: string, playerName: string): Promise<void> {
    const cleanName = sanitizeName(playerName);
    if (cleanName.length < 1 || cleanName.length > MAX_PLAYER_NAME) {
      emitSnapshot({
        ...makeIdleSnapshot(),
        status: 'error',
        errorCode: 'invalid_name',
      });
      return;
    }

    const cleanCode = sanitizeRoomCode(code);
    if (cleanCode.length !== ROOM_CODE_LENGTH) {
      emitSnapshot({
        ...makeIdleSnapshot(),
        status: 'error',
        errorCode: 'wrong_code',
      });
      return;
    }

    resetInternalState(false);
    const gen = sessionGeneration;
    roomCode = cleanCode;

    emitSnapshot({
      active: true,
      role: 'client',
      status: 'connecting',
      code: cleanCode,
      seed: 0,
      selfId: '',
      players: [],
      errorCode: null,
      errorDetail: '',
    });

    const attemptJoin = async (stunOnly: boolean): Promise<void> => {
      const clientPeer = await new Promise<Peer>((resolve, reject) => {
        const p = new Peer(getPeerOptions(stunOnly));
        let settled = false;
        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            p.destroy();
          } catch {
            // Ignore
          }
          reject(Object.assign(new Error('timeout'), { netCode: 'timeout' as NetErrorCode }));
        }, PEER_OPEN_TIMEOUT_MS);

        p.once('open', () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve(p);
        });

        p.once('error', (err) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          try {
            p.destroy();
          } catch {
            // Ignore
          }
          reject(err);
        });
      });

      if (gen !== sessionGeneration) {
        clientPeer.destroy();
        return;
      }
      peer = clientPeer;

      const targetPeerId = `${PEER_ID_PREFIX}${cleanCode}`;
      // Use native UTF-8 'json' serialization instead of PeerJS BinaryPack ('binary'),
      // which has known DataChannel crash/close bugs in Firefox & Safari!
      const conn = clientPeer.connect(targetPeerId, { reliable: true, serialization: 'json' });
      hostConn = conn;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let welcomed = false;

        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(Object.assign(new Error('timeout'), { netCode: 'timeout' as NetErrorCode }));
        }, JOIN_HANDSHAKE_TIMEOUT_MS);

        const finishResolve = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve();
        };

        const finishReject = (err: unknown) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          reject(err);
        };

        const handleHostLost = (codeToEmit: NetErrorCode = 'host_disconnected', detail = '') => {
          if (gen !== sessionGeneration) return;
          if (!welcomed) {
            finishReject(Object.assign(new Error(detail || codeToEmit), { netCode: codeToEmit }));
            return;
          }
          resetInternalState(false);
          emitSnapshot({
            ...makeIdleSnapshot(),
            status: 'error',
            errorCode: codeToEmit,
            errorDetail: detail,
          });
          emitDisconnect(codeToEmit, detail);
        };

        clientPeer.on('error', (err) => {
          if (gen !== sessionGeneration) return;
          if (!welcomed) {
            finishReject(err);
          } else if (err.type === 'peer-unavailable' || err.type === 'webrtc') {
            handleHostLost('host_disconnected', err.message);
          }
        });

        conn.on('open', () => {
          if (gen !== sessionGeneration) return;
          safeSend(conn, { type: 'join', name: cleanName, token: clientToken });
        });

        conn.on('data', (raw: unknown) => {
          if (gen !== sessionGeneration) return;
          if (!raw || typeof raw !== 'object') return;
          const msg = raw as HostToClientPacket;

          if (msg.type === 'reject') {
            finishReject(Object.assign(new Error(msg.detail ?? msg.code), { netCode: msg.code }));
            return;
          }

          if (msg.type === 'welcome') {
            welcomed = true;
            started = msg.started;
            roomSeed = msg.seed;
            roomCode = msg.code;
            emitSnapshot({
              active: true,
              role: 'client',
              status: msg.started ? 'playing' : 'lobby',
              code: msg.code,
              seed: msg.seed,
              selfId: msg.selfId,
              players: msg.players,
              errorCode: null,
              errorDetail: '',
            });
            finishResolve();

            if (msg.world) {
              emitWorldSync(msg.world);
            }
            if (msg.started) {
              emitMatchStart(msg.seed);
            }
            return;
          }

          if (!welcomed) return;

          if (msg.type === 'roster') {
            started = msg.started;
            roomSeed = msg.seed;
            updateSnapshot({
              players: msg.players,
              seed: msg.seed,
              status: msg.started ? 'playing' : 'lobby',
            });
          } else if (msg.type === 'start') {
            const wasStarted = started;
            started = true;
            roomSeed = msg.seed;
            updateSnapshot({
              status: 'playing',
              seed: msg.seed,
              players: msg.players,
            });
            if (msg.world) {
              emitWorldSync(msg.world);
            }
            if (!wasStarted) {
              emitMatchStart(msg.seed);
            }
          } else if (msg.type === 'veh_batch') {
            if (!Array.isArray(msg.vehicles)) return;
            const filtered = msg.vehicles.filter((v) => v && v.id !== snap.selfId);
            emitRemoteVehicles(filtered);
          } else if (msg.type === 'world') {
            if (msg.packet) {
              emitWorldSync(msg.packet);
            }
          } else if (msg.type === 'score_award') {
            if (Array.isArray(msg.players)) {
              updateSnapshot({ players: msg.players });
            }
            if (msg.notice) {
              emitScoreAward(msg.notice);
            }
          } else if (msg.type === 'host_bye') {
            handleHostLost('host_disconnected');
          }
        });

        conn.on('close', () => {
          if (!welcomed) {
            window.setTimeout(() => {
              if (!settled && !welcomed) handleHostLost('peer_error', 'WebRTC channel closed during handshake');
            }, 150);
          } else {
            handleHostLost('host_disconnected');
          }
        });
        conn.on('error', (err) =>
          handleHostLost(welcomed ? 'host_disconnected' : 'peer_error', err?.message ?? ''),
        );
      });
    };

    try {
      await attemptJoin(false);
    } catch (firstErr: unknown) {
      if (gen !== sessionGeneration) return;
      const firstMapped = mapPeerErrorToCode(firstErr, 'join');
      // If TURN/ICE failed (not wrong_code/room_full/invalid_name), automatically retry once with STUN-only!
      const canFallbackStun = firstMapped.code === 'peer_error' || firstMapped.code === 'timeout';
      if (canFallbackStun) {
        try {
          if (hostConn) {
            try { hostConn.close(); } catch { /* ignore */ }
            hostConn = null;
          }
          if (peer) {
            try { peer.destroy(); } catch { /* ignore */ }
            peer = null;
          }
          await attemptJoin(true);
          return;
        } catch (secondErr: unknown) {
          if (gen !== sessionGeneration) return;
          const mapped = mapPeerErrorToCode(secondErr, 'join');
          resetInternalState(false);
          emitSnapshot({
            ...makeIdleSnapshot(),
            status: 'error',
            errorCode: mapped.code,
            errorDetail: mapped.detail,
          });
          return;
        }
      }
      resetInternalState(false);
      emitSnapshot({
        ...makeIdleSnapshot(),
        status: 'error',
        errorCode: firstMapped.code,
        errorDetail: firstMapped.detail,
      });
    }
  }

  function startMatch(): void {
    if (snap.role !== 'host' || !snap.active || started) return;
    if (countConnectedPlayers() < MIN_ROOM_PLAYERS) return;

    started = true;
    const players = getRosterArray();
    updateSnapshot({ status: 'playing', players });

    broadcastToClients({
      type: 'start',
      seed: roomSeed,
      players,
      world: lastWorldPacket,
    });
    emitMatchStart(roomSeed);
  }

  function leaveRoom(): void {
    resetInternalState(true);
    emitSnapshot(makeIdleSnapshot());
  }

  function sendLocalVehicle(localSnap: Omit<VehicleSnapshot, 'id' | 't'>): void {
    if (!snap.active || snap.status !== 'playing' || !snap.selfId) return;
    const now = Date.now();
    const fullSnap: VehicleSnapshot = {
      ...localSnap,
      id: snap.selfId,
      t: now,
    };

    if (snap.role === 'host') {
      latestVehicles.set(snap.selfId, fullSnap);
    } else if (snap.role === 'client' && hostConn && hostConn.open) {
      if (now - lastClientVehSendMs < VEHICLE_SYNC_INTERVAL_MS) return;
      lastClientVehSendMs = now;
      safeSend(hostConn, { type: 'veh', snap: fullSnap });
    }
  }

  function broadcastWorldState(weather: WeatherSyncState, tornado: TornadoSyncState): void {
    if (snap.role !== 'host' || !snap.active) return;

    const now = Date.now();
    hasObservedWorld = true;
    if (tornado.kind >= 0) {
      lastTornadoActiveMs = now;
      lastTornadoEf = tornado.ef;
    }

    const packet: WorldSyncPacket = {
      seed: roomSeed,
      started,
      weather,
      tornado,
      serverTime: now,
    };
    lastWorldPacket = packet;

    const criticalChange =
      weather.index !== lastWorldWeatherIdx ||
      weather.hour !== lastWorldHour ||
      tornado.kind !== lastWorldTornadoKind;

    if (!criticalChange && now - lastWorldBroadcastMs < WORLD_SYNC_INTERVAL_MS) {
      return;
    }

    lastWorldBroadcastMs = now;
    lastWorldWeatherIdx = weather.index;
    lastWorldHour = weather.hour;
    lastWorldTornadoKind = tornado.kind;

    if (playerIdToConn.size > 0) {
      broadcastToClients({ type: 'world', packet });
    }
  }

  function reportCapture(report: CaptureReport): void {
    if (!snap.active || snap.status !== 'playing' || !snap.selfId) return;
    if (snap.role === 'host') {
      hostProcessCapture(snap.selfId, report);
    } else if (snap.role === 'client' && hostConn && hostConn.open) {
      safeSend(hostConn, { type: 'capture', report });
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => {
      if (!snap.active) return;
      if (snap.role === 'host') {
        broadcastToClients({ type: 'host_bye' });
      } else if (snap.role === 'client' && hostConn) {
        safeSend(hostConn, { type: 'leave' });
      }
    });
  }

  return {
    get snapshot() {
      return snap;
    },
    get isMultiplayer() {
      return snap.active && snap.role !== 'none';
    },
    get isHost() {
      return snap.active && snap.role === 'host';
    },
    get isPlaying() {
      return snap.active && snap.status === 'playing';
    },
    get selfPlayer() {
      if (!snap.selfId) return null;
      return snap.players.find((p) => p.id === snap.selfId) ?? null;
    },
    subscribe(cb) {
      snapListeners.add(cb);
      return () => {
        snapListeners.delete(cb);
      };
    },
    createRoom,
    joinRoom,
    startMatch,
    leaveRoom,
    sendLocalVehicle,
    broadcastWorldState,
    reportCapture,
    onRemoteVehicles(cb) {
      vehicleListeners.add(cb);
      return () => {
        vehicleListeners.delete(cb);
      };
    },
    onWorldSync(cb) {
      worldListeners.add(cb);
      return () => {
        worldListeners.delete(cb);
      };
    },
    onMatchStart(cb) {
      startListeners.add(cb);
      return () => {
        startListeners.delete(cb);
      };
    },
    onScoreAward(cb) {
      scoreListeners.add(cb);
      return () => {
        scoreListeners.delete(cb);
      };
    },
    onDisconnect(cb) {
      disconnectListeners.add(cb);
      return () => {
        disconnectListeners.delete(cb);
      };
    },
  };
}
