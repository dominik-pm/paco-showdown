/**
 * Server side of the WebRTC connection (handshake: src/net/rtcSignal.ts), on top of
 * node-datachannel. All players share one UDP port, so a home router needs exactly one
 * port forwarding rule.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { CTL_CHANNEL, FAST_CHANNEL, type RtcSignal } from '../src/net/rtcSignal.ts';

/** The parts of node-datachannel we use (declared here so tests can stand in for it). */
export interface DataChannelLike {
  getLabel(): string;
  sendMessage(msg: string): boolean;
  isOpen(): boolean;
  bufferedAmount(): number;
  onMessage(cb: (msg: unknown) => void): void;
  onClosed(cb: () => void): void;
}
export interface PeerConnectionLike {
  setRemoteDescription(sdp: string, type: 'offer'): void;
  addRemoteCandidate(candidate: string, mid: string): void;
  onLocalDescription(cb: (sdp: string, type: string) => void): void;
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void;
  onDataChannel(cb: (dc: DataChannelLike) => void): void;
  close(): void;
}
export type PeerConnectionClass = new (name: string, config: Record<string, unknown>) => PeerConnectionLike;

export interface RtcOptions {
  /** UDP port shared by all players. */
  port: number;
  /**
   * Addresses players can reach that port on: the public IP or host name of the router,
   * and/or the LAN address. Needed behind NAT or inside a container.
   */
  announce?: string[];
}

export interface RtcEvents {
  signal(msg: RtcSignal): void;
  message(text: string): void;
  /** A data channel closed: the connection is dead. */
  lost(): void;
}

export interface RtcSession {
  signal(msg: RtcSignal): void;
  send(json: string): void;
  sendFast(json: string): void;
  close(): void;
}

export type RtcConnector = (name: string, events: RtcEvents) => RtcSession;

/** Snapshots are skipped while this much is still unsent: old ones are useless anyway. */
const MAX_BUFFERED_BYTES = 16 * 1024;
const DNS_CACHE_MS = 60_000;

/** Loads node-datachannel, or returns null (with a warning) when it isn't installed. */
export async function loadPeerConnection(): Promise<PeerConnectionClass | null> {
  // The indirection keeps the type check independent of the native package.
  const pkg: string = 'node-datachannel';
  try {
    const mod = (await import(pkg)) as { PeerConnection: PeerConnectionClass };
    return mod.PeerConnection;
  } catch (e) {
    console.warn(`WebRTC is off, players fall back to WebSocket: ${(e as Error).message}`);
    return null;
  }
}

/** The candidate for `address`, reachable on the same port as local host candidate `candidate`. */
export function announcedCandidate(candidate: string, address: string): string | null {
  const f = candidate.split(' ');
  if (f.length < 8 || f[2]!.toUpperCase() !== 'UDP' || f[7] !== 'host') return null;
  if (isIP(f[4]!) !== isIP(address)) return null;
  // The priority is that of a "server reflexive" address: tried right after direct ones.
  return `candidate:announced 1 UDP 1694498815 ${address} ${f[5]} typ srflx raddr 0.0.0.0 rport 0`;
}

export function createRtcConnector(PeerConnection: PeerConnectionClass, opts: RtcOptions): RtcConnector {
  const hosts = opts.announce ?? [];
  let addresses: Promise<string[]> = Promise.resolve([]);
  let resolvedAt = -Infinity;
  /** Host names are looked up again now and then: home connections change their IP. */
  const announced = () => {
    if (hosts.length && performance.now() - resolvedAt > DNS_CACHE_MS) {
      resolvedAt = performance.now();
      addresses = Promise.all(
        hosts.map((h) =>
          lookup(h).then(
            (r) => r.address,
            (e: Error) => {
              console.warn(`Cannot resolve announced address ${h}: ${e.message}`);
              return '';
            },
          ),
        ),
      ).then((list) => list.filter(Boolean));
    }
    return addresses;
  };

  return (name, events) => {
    let ctl: DataChannelLike | null = null;
    let fast: DataChannelLike | null = null;
    let closed = false;
    let offered = false;
    const announcedKeys = new Set<string>();
    const pc = new PeerConnection(name, {
      iceServers: [],
      enableIceUdpMux: true,
      portRangeBegin: opts.port,
      portRangeEnd: opts.port,
    });

    pc.onLocalDescription((sdp, type) => {
      if (type === 'answer') events.signal({ t: 'rtc', sdp });
    });
    pc.onLocalCandidate((candidate, mid) => {
      events.signal({ t: 'rtc', candidate, mid });
      void announced().then((list) => {
        for (const address of list) {
          const c = announcedCandidate(candidate, address);
          if (!c || closed || announcedKeys.has(c)) continue;
          announcedKeys.add(c);
          events.signal({ t: 'rtc', candidate: c, mid });
        }
      });
    });
    pc.onDataChannel((dc) => {
      const label = dc.getLabel();
      if (label === CTL_CHANNEL && !ctl) ctl = dc;
      else if (label === FAST_CHANNEL && !fast) fast = dc;
      else return;
      dc.onMessage((msg) => {
        if (!closed && typeof msg === 'string') events.message(msg);
      });
      dc.onClosed(() => {
        if (!closed) events.lost();
      });
    });

    const post = (dc: DataChannelLike | null, json: string) => {
      try {
        if (!closed && dc?.isOpen()) dc.sendMessage(json);
      } catch {
        // Closing right now; onClosed reports it.
      }
    };

    return {
      signal(msg) {
        if (closed) return;
        try {
          if ('sdp' in msg) {
            if (offered) return;
            offered = true;
            pc.setRemoteDescription(msg.sdp, 'offer');
          } else if ('candidate' in msg && offered && msg.candidate && !msg.candidate.includes('.local')) {
            // Browsers hide LAN addresses behind mDNS ".local" names; we learn those from their pings.
            pc.addRemoteCandidate(msg.candidate, msg.mid);
          }
        } catch (e) {
          console.warn(`WebRTC handshake with ${name} failed: ${(e as Error).message}`);
        }
      },
      send: (json) => post(ctl, json),
      sendFast: (json) => {
        if (fast && fast.bufferedAmount() < MAX_BUFFERED_BYTES) post(fast, json);
      },
      close() {
        if (closed) return;
        closed = true;
        pc.close();
      },
    };
  };
}
