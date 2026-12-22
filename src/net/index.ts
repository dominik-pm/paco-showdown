import type { HostedNetKind, NetFactory } from './transport.ts';
import { wsFactory } from './wsTransport.ts';
import { localFactory } from './localTransport.ts';
import { IN_DYNATRACE, httpFactory } from './httpTransport.ts';

const FACTORIES: Record<HostedNetKind, NetFactory> = { ws: wsFactory, http: httpFactory, local: localFactory };

/**
 * Transport for matches that run in the host's browser. (The default network, `online`, runs
 * them on the game server instead and doesn't use a NetFactory: see gameLink.ts.)
 * Inside a Dynatrace app the page cannot open WebSockets to the relay, so the relay is
 * reached over HTTP polling through the app function instead (same relay, same rooms).
 */
export function getNetFactory(kind: HostedNetKind): NetFactory {
  return FACTORIES[kind === 'ws' && IN_DYNATRACE ? 'http' : kind];
}

export type { NetFactory, NetKind, HostedNetKind, HostTransport, ClientTransport } from './transport.ts';
