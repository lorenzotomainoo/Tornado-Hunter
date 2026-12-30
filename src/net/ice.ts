import type { PeerOptions } from 'peerjs';

declare global {
  interface Window {
    __DOPPLER_ICE__?: RTCIceServer[];
  }
}

const DEFAULT_STUN_SERVERS: readonly RTCIceServer[] = [
  { urls: 'stun:stun.relay.metered.ca:80' },
  { urls: 'stun:stun.l.google.com:19302' },
];

// Matches Metered's official RTCIceServer snippet (UDP + TCP:80 + TLS:443, <=5 total ICE servers for Firefox)
const DEFAULT_TURN_SERVERS: readonly RTCIceServer[] = [];

const ICE_STORAGE_KEY = 'doppler_ice_servers';

function isValidIceServer(entry: unknown): entry is RTCIceServer {
  if (!entry || typeof entry !== 'object') return false;
  const candidate = entry as Record<string, unknown>;
  const { urls } = candidate;
  if (typeof urls === 'string') return urls.trim().length > 0;
  if (Array.isArray(urls)) {
    return urls.length > 0 && urls.every((u) => typeof u === 'string' && u.trim().length > 0);
  }
  return false;
}

function normalizeIceServer(entry: RTCIceServer): RTCIceServer {
  const out: RTCIceServer = {
    urls: Array.isArray(entry.urls)
      ? entry.urls.map((u) => u.trim()).filter(Boolean)
      : entry.urls.trim(),
  };
  if (typeof entry.username === 'string' && entry.username.length > 0) {
    out.username = entry.username;
  }
  if (typeof entry.credential === 'string' && entry.credential.length > 0) {
    out.credential = entry.credential;
  }
  return out;
}

const PLACEHOLDER_TURN_USERNAMES = new Set(['e83a1b9c4d7f2a10bc89d412', 'your_username', 'username']);
const PLACEHOLDER_TURN_CREDENTIALS = new Set(['kL9pQ2xM8vN4zR7w', 'your_password', 'your_credential', 'password']);

function readEnvTurnServer(): RTCIceServer | null {
  const env = (import.meta.env ?? {}) as Record<string, string | undefined>;
  const rawUrls = (env.VITE_TURN_URL ?? '').trim();
  if (!rawUrls) return null;
  const urls = rawUrls
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  if (urls.length === 0) return null;

  const username = (env.VITE_TURN_USERNAME ?? '').trim();
  const credential = (env.VITE_TURN_CREDENTIAL ?? '').trim();

  // Guard against example placeholder credentials accidentally left in .env.local or GitHub Secrets
  if (
    (username && PLACEHOLDER_TURN_USERNAMES.has(username)) ||
    (credential && PLACEHOLDER_TURN_CREDENTIALS.has(credential))
  ) {
    return null;
  }

  const server: RTCIceServer = {
    urls: urls.length === 1 ? urls[0]! : urls,
  };
  if (username) server.username = username;
  if (credential) server.credential = credential;
  return server;
}

function readRuntimeIceServers(): RTCIceServer[] {
  const out: RTCIceServer[] = [];

  if (typeof window !== 'undefined' && Array.isArray(window.__DOPPLER_ICE__)) {
    for (const item of window.__DOPPLER_ICE__) {
      if (isValidIceServer(item)) out.push(normalizeIceServer(item));
    }
  }

  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(ICE_STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (isValidIceServer(item)) out.push(normalizeIceServer(item));
          }
        }
      }
    } catch {
      // Ignore malformed localStorage JSON
    }
  }

  return out;
}

export function getIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = DEFAULT_STUN_SERVERS.map((s) => ({ ...s }));
  const envTurn = readEnvTurnServer();
  const runtimeIce = readRuntimeIceServers();

  if (envTurn) {
    servers.push(envTurn);
  } else if (runtimeIce.length === 0) {
    for (const turn of DEFAULT_TURN_SERVERS) {
      servers.push(normalizeIceServer(turn));
    }
  }

  for (const custom of runtimeIce) {
    servers.push(custom);
  }
  return servers;
}

export function hasTurnConfigured(): boolean {
  const servers = getIceServers();
  for (const server of servers) {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    for (const u of urls) {
      const lower = u.trim().toLowerCase();
      if (lower.startsWith('turn:') || lower.startsWith('turns:')) {
        return true;
      }
    }
  }
  return false;
}

function parseBoolParam(val: string | null | undefined): boolean | undefined {
  if (!val) return undefined;
  const lower = val.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  return undefined;
}

export function getPeerOptions(stunOnly = false): PeerOptions {
  const env = (import.meta.env ?? {}) as Record<string, string | undefined>;
  const params =
    typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();

  const host = (params.get('peerHost') ?? env.VITE_PEER_HOST ?? '').trim();
  const portRaw = (params.get('peerPort') ?? env.VITE_PEER_PORT ?? '').trim();
  const path = (params.get('peerPath') ?? env.VITE_PEER_PATH ?? '').trim();
  const secure = parseBoolParam(params.get('peerSecure') ?? env.VITE_PEER_SECURE);

  // Note: Omit `iceCandidatePoolSize` (Firefox WebRTC has a known ICE failure bug with non-zero pool + TURN).
  const options: PeerOptions = {
    debug: 0,
    config: {
      iceServers: stunOnly
        ? DEFAULT_STUN_SERVERS.map((s) => ({ ...s }))
        : getIceServers(),
    },
  };

  if (host) {
    options.host = host;
    if (portRaw) {
      const parsedPort = Number(portRaw);
      if (Number.isFinite(parsedPort) && parsedPort > 0) {
        options.port = Math.round(parsedPort);
      }
    }
    if (path) {
      options.path = path;
    }
    if (typeof secure === 'boolean') {
      options.secure = secure;
    }
  }

  return options;
}
