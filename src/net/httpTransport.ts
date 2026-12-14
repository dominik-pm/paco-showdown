import { Listeners, type ClientTransport, type HostTransport, type NetFactory } from './transport.ts';
import { relayStatusUrl, relayUrl } from './wsTransport.ts';

/**
 * HTTP long-polling transport to the same relay as wsTransport (server/relay.ts, POST /http).
 * Used where WebSockets to the relay are not allowed: inside a Dynatrace app the page may only
 * talk to its own origin, so requests go to the app function `/api/relay`, which forwards them.
 * Speaks the WebSocket relay protocol, so HTTP and WebSocket players can share a room.
 *
 * Endpoint: ?relayHttp=URL, VITE_RELAY_HTTP_URL, `/api/relay` inside Dynatrace, else `${relay}/http`.
 */

/** True when the page runs as a Dynatrace app (the platform adds these to the app frame URL). */
export const IN_DYNATRACE = typeof location !== 'undefined' && /[?&#]DT_APP_ID=|[#&]_dt_appId=/.test(location.href);

export function relayHttpUrl(): string {
  const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('relayHttp') : null;
  if (q) return q;
  const env = import.meta.env?.VITE_RELAY_HTTP_URL as string | undefined;
  if (env) return env;
  if (IN_DYNATRACE) return '/api/relay';
  return relayStatusUrl(relayUrl()).replace(/\/status$/, '/http');
}

/** How long a poll is held open on the relay. Below the app function's time limit. */
const POLL_MS = 8_000;
/** How long we keep retrying the first request: a sleeping free-tier server needs up to ~1 min to wake. */
const WAKE_TIMEOUT_MS = 75_000;
/** Consecutive failed polls before the connection counts as lost. */
const MAX_POLL_ERRORS = 4;

type RelayIn =
  | { op: 'hosted'; code: string }
  | { op: 'joined'; id: string }
  | { op: 'error'; reason: string }
  | { op: 'peerJoin'; id: string }
  | { op: 'peerLeave'; id: string }
  | { op: 'msg'; from?: string; data: unknown }
  | { op: 'closed'; reason: string };

interface Reply {
  sid: string;
  msgs: RelayIn[];
}

type Call = (body: { sid?: string; ops?: unknown[]; poll?: number }) => Promise<Reply>;

function httpCall(url: () => string): Call {
  return async (body) => {
    const res = await fetch(url(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`Game server HTTP ${res.status}`);
    const r = (await res.json()) as Partial<Reply> & { op?: string; reason?: string };
    if (r.op === 'error') throw new Error(r.reason ?? 'Game server error');
    if (typeof r.sid !== 'string' || !Array.isArray(r.msgs)) throw new Error('Bad reply from game server');
    return r as Reply;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One relay session: a long-poll loop for incoming messages plus batched sends. */
class Link {
  sid = '';
  private outbox: unknown[] = [];
  private sending = false;
  private stopped = false;
  /** Messages that arrived with the handshake reply, delivered once start() is called. */
  private pending: RelayIn[] = [];
  onMsg: (m: RelayIn) => void = () => {};
  onLost: (reason: string) => void = () => {};

  constructor(private call: Call) {}

  /** First request: applies `op` and returns the relay's first reply, retrying while the server wakes. */
  async open(op: unknown, timeoutMs: number, onWaiting?: () => void): Promise<RelayIn> {
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.call({ ops: [op], poll: POLL_MS });
        this.sid = r.sid;
        const [first, ...rest] = r.msgs;
        if (!first) throw new Error('No reply from game server');
        this.pending = rest;
        return first;
      } catch (e) {
        if (Date.now() >= deadline) throw e instanceof Error ? e : new Error('Cannot reach game server');
        if (attempt === 0) onWaiting?.();
        await sleep(Math.min(1000 * 2 ** attempt, 5000));
      }
    }
  }

  /** Starts the receive loop (after the handshake). */
  start(): void {
    for (const m of this.pending.splice(0)) this.onMsg(m);
    void this.pollLoop();
  }

  private async pollLoop(): Promise<void> {
    let errors = 0;
    while (!this.stopped) {
      try {
        const r = await this.call({ sid: this.sid, poll: POLL_MS });
        errors = 0;
        for (const m of r.msgs) if (!this.stopped) this.onMsg(m);
      } catch {
        if (++errors >= MAX_POLL_ERRORS) return this.lost('Connection to relay lost');
        await sleep(500 * errors);
      }
    }
  }

  send(op: unknown): void {
    if (this.stopped) return;
    this.outbox.push(op);
    void this.flush();
  }

  /** Sends everything queued in one request; while one is in flight, the next batch waits for it. */
  private async flush(): Promise<void> {
    if (this.sending || !this.outbox.length) return;
    this.sending = true;
    const ops = this.outbox.splice(0);
    try {
      await this.call({ sid: this.sid, ops });
    } catch {
      // One lost batch only drops snapshots/inputs; the poll loop decides when the link is dead.
    } finally {
      this.sending = false;
      if (this.outbox.length && !this.stopped) void this.flush();
    }
  }

  private lost(reason: string): void {
    if (this.stopped) return;
    this.stopped = true;
    this.onLost(reason);
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    void this.call({ sid: this.sid, ops: [{ op: 'leave' }] }).catch(() => {});
  }
}

class HttpHost implements HostTransport {
  private joins = new Listeners<[string]>();
  private leaves = new Listeners<[string]>();
  private msgs = new Listeners<[string, unknown]>();
  constructor(
    readonly code: string,
    private link: Link,
  ) {
    link.onMsg = (m) => {
      if (m.op === 'peerJoin') this.joins.fire(m.id);
      else if (m.op === 'peerLeave') this.leaves.fire(m.id);
      else if (m.op === 'msg' && m.from) this.msgs.fire(m.from, m.data);
    };
    link.start();
  }
  send(peerId: string, msg: unknown) {
    this.link.send({ op: 'send', to: peerId, data: msg });
  }
  broadcast(msg: unknown) {
    this.link.send({ op: 'send', data: msg });
  }
  kick(peerId: string) {
    this.link.send({ op: 'kick', id: peerId });
  }
  onPeerJoin(cb: (p: string) => void) {
    this.joins.add(cb);
  }
  onPeerLeave(cb: (p: string) => void) {
    this.leaves.add(cb);
  }
  onMessage(cb: (p: string, m: unknown) => void) {
    this.msgs.add(cb);
  }
  close() {
    this.link.close();
  }
}

class HttpClient implements ClientTransport {
  private msgs = new Listeners<[unknown]>();
  private closes = new Listeners<[string]>();
  private done = false;
  constructor(private link: Link) {
    link.onMsg = (m) => {
      if (m.op === 'msg') this.msgs.fire(m.data);
      else if (m.op === 'closed') this.finish(m.reason);
    };
    link.onLost = (r) => this.finish(r);
    link.start();
  }
  private finish(r: string) {
    if (this.done) return;
    this.done = true;
    this.link.close();
    this.closes.fire(r);
  }
  send(msg: unknown) {
    this.link.send({ op: 'send', data: msg });
  }
  onMessage(cb: (m: unknown) => void) {
    this.msgs.add(cb);
  }
  onClose(cb: (r: string) => void) {
    this.closes.add(cb);
  }
  close() {
    this.finish('Left room');
  }
}

export interface HttpFactoryOptions {
  /** Custom request function (tests). Defaults to fetch on relayHttpUrl(). */
  call?: Call;
  /** Retry window while the server wakes up (ms). */
  timeoutMs?: number;
  /** Called once if the first request fails (server probably asleep). */
  onWaiting?: () => void;
}

export function createHttpFactory(url: () => string = relayHttpUrl, opts: HttpFactoryOptions = {}): NetFactory {
  const call = opts.call ?? httpCall(url);
  const timeout = opts.timeoutMs ?? WAKE_TIMEOUT_MS;
  return {
    kind: 'http',
    async host() {
      const link = new Link(call);
      const m = await link.open({ op: 'host' }, timeout, opts.onWaiting);
      if (m.op !== 'hosted') {
        link.close();
        throw new Error(m.op === 'error' ? m.reason : 'Relay refused');
      }
      return new HttpHost(m.code, link);
    },
    async join(code: string) {
      const link = new Link(call);
      const m = await link.open({ op: 'join', code }, timeout, opts.onWaiting);
      if (m.op !== 'joined') {
        link.close();
        throw new Error(m.op === 'error' ? m.reason : 'Relay refused');
      }
      return new HttpClient(link);
    },
  };
}

export const httpFactory = createHttpFactory();
