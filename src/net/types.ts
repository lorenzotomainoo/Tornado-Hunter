/**
 * Shared multiplayer protocol, room state, ICE config, and vehicle sync types for DOPPLER.
 * Used by both Agent 1 (networking/UI/world sync) and Agent 2 (remote vehicles/main integration).
 */

export const ROOM_CODE_LENGTH = 4;
export const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Excludes O, 0, I, 1 to prevent typos
export const MAX_ROOM_PLAYERS = 6;
export const MIN_ROOM_PLAYERS = 2;
export const MAX_PLAYER_NAME = 14;
export const VEHICLE_SYNC_HZ = 18; // 15-20 Hz world-space vehicle state sync
export const PEER_ID_PREFIX = 'doppler-room-';

export type VehicleModelId = 'pickup' | 'wagon' | 'coupe';

export const VEHICLE_MODELS: readonly VehicleModelId[] = ['pickup', 'wagon', 'coupe'] as const;

export interface PlayerColorPreset {
  readonly hex: number;
  readonly css: string;
  readonly name: string;
}

export const PLAYER_COLORS: readonly PlayerColorPreset[] = [
  { hex: 0xc92a2a, css: '#d93838', name: 'crimson' },
  { hex: 0x2563eb, css: '#3b82f6', name: 'cobalt' },
  { hex: 0xd97706, css: '#f59e0b', name: 'amber' },
  { hex: 0x16a34a, css: '#22c55e', name: 'emerald' },
  { hex: 0xe2e8f0, css: '#e2e8f0', name: 'pearl' },
  { hex: 0x9333ea, css: '#a855f7', name: 'violet' },
  { hex: 0x0d9488, css: '#14b8a6', name: 'teal' },
  { hex: 0x334155, css: '#64748b', name: 'slate' },
] as const;

export type NetErrorCode =
  | 'invalid_name'
  | 'wrong_code'
  | 'room_full'
  | 'host_disconnected'
  | 'timeout'
  | 'peer_error';

export interface PlayerInfo {
  readonly id: string;
  readonly name: string;
  readonly colorHex: number;
  readonly colorCss: string;
  readonly model: VehicleModelId;
  readonly score: number;
  readonly isHost: boolean;
  readonly connected: boolean;
}

export interface VehicleSnapshot {
  readonly id: string;
  readonly wx: number;
  readonly wy: number;
  readonly wz: number;
  readonly qx: number;
  readonly qy: number;
  readonly qz: number;
  readonly qw: number;
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
  readonly steer: number;
  readonly lights: boolean;
  readonly braking: boolean;
  readonly t: number;
}

export interface WeatherSyncState {
  readonly index: number;
  readonly now: readonly number[];
  readonly hour: number;
  readonly age: number;
  readonly duration: number;
}

export interface TornadoSyncState {
  readonly kind: number;
  readonly ef: number;
  readonly x: number;
  readonly z: number;
  readonly radius: number;
  readonly flareMul: number;
  readonly bendMul: number;
  readonly age: number;
  readonly duration: number;
  readonly heading: number;
  readonly speed: number;
  readonly seek: number;
}

export interface WorldSyncPacket {
  readonly seed: number;
  readonly started: boolean;
  readonly weather: WeatherSyncState;
  readonly tornado: TornadoSyncState;
  readonly serverTime: number;
}

export interface CaptureReport {
  readonly kind: 'photo' | 'video';
  readonly rawScore: number;
  readonly distance: number;
  readonly ef: number;
  readonly framing: number;
  readonly durationSec: number;
  readonly tornadoLabel: string;
}

export interface ScoreAwardNotice {
  readonly playerId: string;
  readonly playerName: string;
  readonly delta: number;
  readonly total: number;
  readonly kind: 'photo' | 'video';
}

export interface RoomSnapshot {
  readonly active: boolean;
  readonly role: 'none' | 'host' | 'client';
  readonly status: 'idle' | 'connecting' | 'lobby' | 'playing' | 'error';
  readonly code: string;
  readonly seed: number;
  readonly selfId: string;
  readonly players: readonly PlayerInfo[];
  readonly errorCode: NetErrorCode | null;
  readonly errorDetail: string;
}

export interface MultiplayerController {
  readonly snapshot: RoomSnapshot;
  readonly isMultiplayer: boolean;
  readonly isHost: boolean;
  readonly isPlaying: boolean;
  readonly selfPlayer: PlayerInfo | null;
  subscribe(cb: (snap: RoomSnapshot) => void): () => void;
  createRoom(playerName: string, worldSeed: number): Promise<void>;
  joinRoom(code: string, playerName: string): Promise<void>;
  startMatch(): void;
  leaveRoom(): void;
  sendLocalVehicle(snap: Omit<VehicleSnapshot, 'id' | 't'>): void;
  broadcastWorldState(weather: WeatherSyncState, tornado: TornadoSyncState): void;
  reportCapture(report: CaptureReport): void;
  onRemoteVehicles(cb: (vehicles: readonly VehicleSnapshot[]) => void): () => void;
  onWorldSync(cb: (state: WorldSyncPacket) => void): () => void;
  onMatchStart(cb: (seed: number) => void): () => void;
  onScoreAward(cb: (notice: ScoreAwardNotice) => void): () => void;
  onDisconnect(cb: (code: NetErrorCode, detail?: string) => void): () => void;
}
