/**
 * Minimal PeerJS-like transport over an MQTT WebSocket relay.
 * No WebRTC, ICE, STUN or TURN: if a browser can open a secure WebSocket, it can play.
 */
import mqtt, { type MqttClient } from 'mqtt';

const RELAY_URL: string =
  (import.meta.env?.VITE_RELAY_URL as string | undefined) ?? 'wss://broker.emqx.io:8084/mqtt';
const ROOT = 'doppler-steppa/v1/';
const PING_MS = 3000;
const DEAD_MS = 20000;
const ANSWER_MS = 7000;

type Handler = (arg?: any) => void;
interface Packet {
  k: 'open' | 'ack' | 'data' | 'ping' | 'close';
  from: string;
  cid: string;
  d?: unknown;
}

const randomId = () => Math.random().toString(36).slice(2, 12);

class Emitter {
  private handlers = new Map<string, Handler[]>();
  on(event: string, cb: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb]);
  }
  once(event: string, cb: Handler): void {
    const wrap: Handler = (arg) => {
      this.handlers.set(event, (this.handlers.get(event) ?? []).filter((h) => h !== wrap));
      cb(arg);
    };
    this.on(event, wrap);
  }
  emit(event: string, arg?: unknown): void {
    for (const h of this.handlers.get(event) ?? []) h(arg);
  }
}

export class RelayConn extends Emitter {
  open = false;
  closed = false;
  lastSeen = Date.now();

  constructor(
    private owner: RelayPeer,
    readonly remote: string,
    readonly cid: string,
  ) {
    super();
  }

  send(data: unknown): void {
    if (!this.closed) this.owner.post(this.remote, 'data', this.cid, data);
  }

  close(): void {
    if (this.closed) return;
    this.owner.post(this.remote, 'close', this.cid);
    this.drop();
  }

  drop(): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.owner.conns.delete(this.cid);
    this.emit('close');
  }
}

export class RelayPeer extends Emitter {
  destroyed = false;
  readonly id: string;
  readonly conns = new Map<string, RelayConn>();
  private client: MqttClient;
  private timer: number;
  private opened = false;

  constructor(idOrOptions?: unknown, _options?: unknown) {
    super();
    this.id = typeof idOrOptions === 'string' ? idOrOptions : `guest-${randomId()}`;
    this.client = mqtt.connect(RELAY_URL, { clientId: `dp-${randomId()}`, reconnectPeriod: 2000 });
    this.client.on('connect', () => {
      this.client.subscribe(ROOT + this.id, (err) => {
        if (err || this.opened || this.destroyed) return;
        this.opened = true;
        this.emit('open', this.id);
      });
    });
    this.client.on('error', (err) => this.emit('error', { type: 'network', message: err.message }));
    this.client.on('message', (_topic, payload) => {
      try {
        this.receive(JSON.parse(payload.toString()) as Packet);
      } catch (err) {
        console.warn('Pacchetto di rete ignorato', err);
      }
    });
    this.timer = window.setInterval(() => {
      for (const c of [...this.conns.values()]) {
        if (!c.open) continue;
        if (Date.now() - c.lastSeen > DEAD_MS) c.close();
        else this.post(c.remote, 'ping', c.cid);
      }
    }, PING_MS);
  }

  post(to: string, k: Packet['k'], cid: string, d?: unknown): void {
    if (this.destroyed) return;
    this.client.publish(ROOT + to, JSON.stringify({ k, from: this.id, cid, d }));
  }

  private receive(p: Packet): void {
    if (p.k === 'open') {
      const conn = new RelayConn(this, p.from, p.cid);
      conn.open = true;
      this.conns.set(p.cid, conn);
      this.emit('connection', conn);
      this.post(p.from, 'ack', p.cid);
      return;
    }
    const conn = this.conns.get(p.cid);
    if (!conn) return;
    conn.lastSeen = Date.now();
    if (p.k === 'ack') {
      conn.open = true;
      conn.emit('open');
    } else if (p.k === 'data') conn.emit('data', p.d);
    else if (p.k === 'close') conn.drop();
  }

  connect(target: string, _options?: unknown): RelayConn {
    const conn = new RelayConn(this, target, randomId());
    this.conns.set(conn.cid, conn);
    this.post(target, 'open', conn.cid);
    window.setTimeout(() => {
      if (!conn.open && !conn.closed) {
        this.emit('error', { type: 'peer-unavailable', message: 'Nessuna stanza con questo codice' });
      }
    }, ANSWER_MS);
    return conn;
  }

  reconnect(): void {
    this.client.reconnect();
  }

  destroy(): void {
    if (this.destroyed) return;
    for (const c of [...this.conns.values()]) c.close();
    this.destroyed = true;
    window.clearInterval(this.timer);
    this.client.end();
  }
}
