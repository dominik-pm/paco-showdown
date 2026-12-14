import type { NetFactory, NetKind } from './transport.ts';
import { peerFactory } from './peerTransport.ts';
import { wsFactory } from './wsTransport.ts';
import { localFactory } from './localTransport.ts';
import { IN_DYNATRACE, httpFactory } from './httpTransport.ts';

const FACTORIES: Record<NetKind, NetFactory> = { peer: peerFactory, ws: wsFactory, http: httpFactory, local: localFactory };

/**
 * Picks the transport: ?net=peer|ws|http|local, else VITE_NET, else WebRTC (peer).
 * Inside a Dynatrace app the page cannot open WebSockets to the relay, so the game server
 * is reached over HTTP polling through the app function instead (same relay, same rooms).
 */
export function getNetFactory(kind?: NetKind): NetFactory {
  const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('net') : null;
  let k = (kind ?? q ?? import.meta.env?.VITE_NET ?? 'peer') as NetKind;
  if (k === 'ws' && IN_DYNATRACE) k = 'http';
  return FACTORIES[k] ?? peerFactory;
}

export type { NetFactory, NetKind, HostTransport, ClientTransport } from './transport.ts';
