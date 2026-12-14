# Networking

## Model
The **host is authoritative**. The host's browser runs `Match` at 60 Hz and broadcasts a full
`Snapshot` (~2 KB JSON) at 30 Hz. Clients send only their desired direction when it changes, and
they render by interpolating between the last two snapshots. Sound events carry sequence numbers,
and every snapshot repeats the last ~1.5 s of events, so dropped or merged snapshots don't lose
sounds.

## Layers
```
session/hostRoom.ts, session/clientRoom.ts   ← game protocol (net/protocol.ts), transport-agnostic
net/transport.ts                             ← HostTransport / ClientTransport / NetFactory
net/peerTransport.ts   WebRTC via PeerJS (default)
net/wsTransport.ts     WebSocket via server/relay.ts (hosted on Render)
net/localTransport.ts  BroadcastChannel (same-browser tabs, tests)
```
Pick the transport at runtime with `?net=peer|ws|local`, or at build time with `VITE_NET`.

### WebRTC (PeerJS)
* Room code `ABCDE` maps to PeerJS id `paco-showdown-v1-ABCDE`. Signalling uses the public PeerJS
  cloud broker by default. To self-host it (`npx peerjs --port 9000`), set `VITE_PEER_HOST`,
  `VITE_PEER_PORT`, `VITE_PEER_PATH`, and `VITE_PEER_SECURE`.
* Data channels are reliable and use JSON serialisation.
* **Mobile networks**: the host keeps retrying the signalling connection (backoff, plus on
  `online`/tab-visible events) so the room stays registered; joiners retry "peer-unavailable" for
  ~7 s before showing "Room not found". PeerJS's default STUN/TURN servers are used. For strict
  carrier NATs set `VITE_TURN_URL`, `VITE_TURN_USER`, `VITE_TURN_PASS` at build time to add your own
  TURN relay.

### WebSocket game server (`server/relay.ts`)
Players choose the network on the multiplayer screen: **WEBRTC** (peer-to-peer, default) or
**SERVER** (WebSocket relay). The choice is saved in localStorage; `?net=` overrides it, and
COPY LINK adds `net=ws` so friends land on the same network. Host and joiners must use the same
network, because room codes live in separate namespaces.

* The server URL is hard-coded in `src/net/wsTransport.ts` (`RELAY_URL`,
  `wss://paco-showdown-relay.onrender.com`). Override with `?relay=wss://…` or `VITE_RELAY_URL`.
* REST: `GET /status` (also `/health`, `/api/status`) returns JSON
  `{ok, service, version, uptimeSec, rooms, players, connections, time}` with CORS `*`.
  Render uses it as the health check.
* The server pings every socket every 25 s so proxies keep idle connections open, and it drops
  dead ones.
* Render's free plan sleeps after ~15 min idle. The client retries the connection for up to 75 s,
  hitting `/status` to wake the server, and the UI shows "WAKING UP GAME SERVER...".
* Deploy: `render.yaml` is a Render Blueprint (New → Blueprint → this repo). It runs
  `node server/relay.ts` on Node 22.23 (native TypeScript type stripping) and auto-deploys from
  `main` when server files change. If Render assigns a different URL, update `RELAY_URL`.
* Local: `npm run relay` (port 8787), then open `?net=ws&relay=ws://localhost:8787`.

The relay only routes messages. To make the server authoritative instead, run `Match` in Node,
since `src/game` has no DOM dependencies, and send the same `HostMsg` messages.

### HTTP polling (`net/httpTransport.ts`, relay `POST /http`)
For pages that cannot open a WebSocket to the relay. Inside a Dynatrace app the page may only
talk to its own origin, so the SERVER option switches to this transport automatically and posts to
the app function `/api/relay`, which forwards to `https://paco-showdown-relay.onrender.com/http`.
Same relay protocol as the WebSocket (`{op:'host'|'join'|'send'|'kick'}`), so HTTP and WebSocket
players can share a room.
- Request `{sid?, ops?, poll?}`: no `sid` starts a session; `ops` are applied in order
  (`{op:'leave'}` ends it); with `poll` the reply carries queued messages, held up to `poll` ms
  (max 10 s) until one arrives. Reply `{sid, msgs}`.
- The client keeps one long poll open and sends outgoing messages in batches (one request in
  flight). A session that has not polled for 20 s is dropped like a closed socket.
- Force it anywhere with `?net=http` (endpoint: `?relayHttp=URL` or `VITE_RELAY_HTTP_URL`).

## Protocol (`net/protocol.ts`, version 4)
Client → host: `hello{v, profile}`, `profile{profile}` (lobby only), `input{dir}`, `ping{at}`.
Host → client: `welcome{id, code}`, `reject{reason}`, `lobby{players}`, `start`, `reset`,
`snap{s: Snapshot}`, `end{reason}`, `pong{at}`.
`reset` is sent when the host presses BACK TO ROOM after a finished match: the match is dropped,
players who left during it are removed, and the room is a lobby again (same code, new players may
join). The final snapshot of a match is always broadcast immediately, outside the 30 Hz cadence.
The host validates every inbound message: it sanitises nicknames and checks skins against the
catalog.
