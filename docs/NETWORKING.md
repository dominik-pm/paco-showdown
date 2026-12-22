# Networking

There are two ways to play together:

| Button | `?net=` | Who runs the match | Carried by |
|---|---|---|---|
| **WEBRTC (SERVER)** (default) | `online` | the **game server** (`server/main.ts`) | WebRTC, WebSocket as fallback |
| **SERVER** | `ws`, `http` | the host's browser | WebSocket or HTTP relay (`server/relay.ts`) |
| – | `local` | the host's browser | BroadcastChannel (tabs of one browser, tests) |

# Online: the authoritative game server

The server runs `Match` at 60 Hz and decides everything. All players are equal clients, the host
included. "Host" only means *owner of the room*: they press START and BACK TO ROOM. If the owner
leaves, the next player becomes the owner and the match goes on.

```
Player ── direction + tick (fast) ──▶ Game server: GameRoom → Match, 60 Hz
Player ◀── snapshot, 30 Hz (fast) ─── 
Player ◀─▶ lobby, start, results (ctl)
```

| File | Job |
|---|---|
| `server/gameServer.ts` | connections, rooms by code, main loop, limits, `GET /status` |
| `server/gameRoom.ts` | one room: lobby, owner, `Match`, input queues, lost players |
| `server/rtc.ts` | WebRTC on the server (node-datachannel) |
| `src/net/gameLink.ts` | the player's connection: WebSocket, then WebRTC |
| `src/net/gameProtocol.ts` | messages and their validation |
| `src/session/onlineRoom.ts` | the room as one player sees it; reconnecting |
| `src/session/matchView.ts` | netcode: prediction, corrections, snapshot buffer |
| `src/session/serverClock.ts` | estimates the server's clock and the round trip |
| `src/game/predict.ts` | runs the own character ahead with the server's movement code |

## Connection
The WebSocket opens first and carries the WebRTC handshake (`net/rtcSignal.ts`). Then two data
channels take over: `ctl` is reliable and ordered (lobby, start, results), `fast` is unordered and
never resends (snapshots, inputs, pings), so a lost packet never holds up newer ones. If WebRTC
isn't up within 4 s, the same messages stay on the WebSocket and the lobby says so. No STUN, TURN
or third-party broker is involved. The WebSocket stays open to notice vanished players quickly.

## Netcode
* **Prediction**: the own character reacts to input at once. It runs a little ahead of the server
  (round trip + `inputMargin`), and every snapshot carries its exact server state (`you`), from
  which the browser replays the ticks since. If they disagree, the correction fades out.
* **Timed inputs**: each direction change names the tick it applies on and arrives just before
  it, so the server repeats the same movement. Changes repeat every 33 ms until confirmed (`ack`).
* **Snapshot buffer**: everybody else is drawn `interpDelay` (4 ticks, 67 ms) behind.
* **Never predicted**: catches, points, deaths, and other players. So the own character is shown
  slightly ahead of the ghosts around it: about 130 ms on a fast connection, 180 ms at 60 ms ping.
* The final snapshot of a match goes over `ctl`. Sound events repeat for ~1.5 s in every snapshot.

Tunables are in `NETCODE` in `src/config.ts`. `tests/netcode.test.ts` plays matches over a
simulated bad network and compares each predicted position with the server's.

## Reconnecting
`welcome` contains a secret token. When the connection breaks, the browser retries for 30 s and
sends the token to get its place back; a reloaded page does the same (`sessionStorage`). In a
match, the character keeps going for 3 s, then an AI takes over (or the next player becomes Paco).
A returning player gets an AI ghost and is back in the Paco rotation. A match with nobody
connected is paused. Lobby places and abandoned rooms are dropped after 2 minutes.

## Hosting the game server
It needs one TCP port behind a TLS proxy and **one UDP port forwarded directly** to the machine
(a normal reverse proxy can't carry WebRTC).

1. Start it: `RTC_ANNOUNCE="paco.example.com,192.168.1.20" docker compose -f server/docker-compose.yml up -d --build`
2. Reverse proxy (e.g. Nginx Proxy Manager): `https://paco.example.com` → `http://<server>:8788`,
   with **WebSocket support on**. TLS is required, because the game page is served over https.
3. Router: forward **UDP 50000** to the server, same port outside and inside.
4. Tell the page: set the GitHub Actions repository variable `GAME_SERVER_URL` to
   `wss://paco.example.com` and redeploy. For a quick test, open the game with
   `?server=wss://paco.example.com`.
5. Check `https://paco.example.com/status` (`"webrtc": true`), then open a room. The lobby must
   say `NETWORK: WEBRTC`, not `WEBRTC BLOCKED, USING WEBSOCKET`.

`RTC_ANNOUNCE` lists the addresses players reach the UDP port on: the public host name or IP, plus
the LAN IP for players at home. Host names are resolved again every minute, so dynamic DNS works.
If your own DNS answers with the LAN address for the public name, use the public IP instead. The
connection must have a public IPv4 address of its own (no carrier-grade NAT).

Locally: `npm run server` and `npm run dev`, then use WEBRTC (SERVER) as usual (the page picks
`ws://localhost:8788` by itself). `npm run smoke:online` tests it all with two real browsers.

## Protocol (`net/gameProtocol.ts`, version 1)
Player → server: `hello{v, profile, code?, token?}`, `profile`, `input{m, changes[]}`, `ping{at}`,
`start{highScore}` and `toLobby` (owner only), `leave`.
Server → player: `welcome{id, code, token, m}`, `lobby{players}`, `start{m}`,
`snap{m, ack, you, s}`, `reset{m}`, `pong{at}`, `end{reason}`. `m` numbers the matches of a room, so
late packets of an old match are ignored.

# Browser-hosted: relay and local tabs

The host's browser runs `Match` at 60 Hz and broadcasts a full `Snapshot` (~2 KB JSON) at 30 Hz.
Clients send only their desired direction when it changes, and render by interpolating between the
last two snapshots. If the host leaves, the match ends. `session/hostRoom.ts` and
`session/clientRoom.ts` hold the game protocol; `net/transport.ts` defines the transports.

### WebSocket relay (`server/relay.ts`)
Players choose the network on the multiplayer screen: **WEBRTC (SERVER)** (game server, default) or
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
  `main` when `server/relay.ts` changes. If Render assigns a different URL, update `RELAY_URL`.
* Local: `npm run relay` (port 8787), then open `?net=ws&relay=ws://localhost:8787`.

The relay only routes messages; the match runs in the host's browser.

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

### Protocol (`net/protocol.ts`, version 4)
Client → host: `hello{v, profile}`, `profile{profile}` (lobby only), `input{dir}`, `ping{at}`.
Host → client: `welcome{id, code}`, `reject{reason}`, `lobby{players}`, `start`, `reset`,
`snap{s: Snapshot}`, `end{reason}`, `pong{at}`.
`reset` is sent when the host presses BACK TO ROOM after a finished match: the match is dropped,
players who left during it are removed, and the room is a lobby again (same code, new players may
join). The final snapshot of a match is always broadcast immediately, outside the 30 Hz cadence.
The host validates every inbound message: it sanitises nicknames and checks skins against the
catalog.
