# CLAUDE.md – Paco Showdown

An original multiplayer maze-chase game (Pac-Man genre) for the browser, written in TypeScript with
no game framework. You can play single player (Paco against AI ghosts) or multiplayer, where one
player is Paco and the others are ghosts, over WebRTC on an authoritative game server. The full spec is in `docs/PLAN.md` and
`docs/GAME_RULES.md`.

## Commands
| Task | Command |
|---|---|
| Dev server (http://localhost:5173) | `npm run dev` |
| Type check | `npm run typecheck` |
| Unit tests (Vitest) | `npm test` |
| Production build → `dist/` | `npm run build` |
| E2E smoke (headless Chromium, writes `screenshots/`) | `npm run build && npm run smoke` |
| Everything CI runs | `npm run check` |
| Game server (local) | `npm run server` (TCP 8788, UDP 50000, `GET /status`) |
| E2E online play (two browsers + game server) | `npm run build && npm run smoke:online` |
| WebSocket relay (local) | `npm run relay` (port 8787, `GET /status`) |

Run `npm run check` before every commit. After any visual or UI change, also run `npm run smoke`
and look at the PNGs in `screenshots/`.

**Dev options**: main menu → DEV OPTIONS lets you pick any map and level, and toggle mechanics
(Paco-Monster now, power at start, invincible, infinite lives, no ghosts, dots
left, skip intro). They're implemented as `DevOptions` in `src/game/match.ts` and tested in
`tests/dev.test.ts`. When you add a new mechanic, add a dev switch for it too (Match option +
checkbox in `index.html` `#screen-dev` + `App.DEV_FLAGS`).

Multiplayer network is picked on the multiplayer setup screen: WEBRTC (SERVER) = our game server (URL from
`VITE_GAME_SERVER`), SERVER = the relay (`RELAY_URL` in `src/net/wsTransport.ts`), where the match
runs in the host's browser.

Useful URL params: `?server=wss://host` (game server), `?net=local` (multiplayer between tabs, no network), `?net=ws&relay=ws://host:8787`,
and `?level=N` (start single player at level N).

## Release workflow (standing rule)
Every finished feature or fix is **merged to `main` automatically, without asking**, so it gets
published to GitHub Pages (the `CI & Deploy` workflow deploys on every push to `main` once
`npm run check` and the smoke test pass). Steps:
1. `npm run check` (plus `npm run smoke` for visual/UI changes) must pass first.
2. Commit, then merge/fast-forward into `main` and `git push origin main`. Also keep the
   designated working branch in sync if the session specifies one.
3. Do not open a PR unless asked. Never merge work that fails checks.

## Architecture (read before changing things)
```
src/config.ts       ALL tunables (speeds, timers, scores). Never hard-code numbers elsewhere.
src/game/           PURE simulation. No DOM, no audio, no Date/Math.random (seeded rng only).
  maze.ts           ASCII map parsing + validation + walkability + wall smashing
  maps/*.ts         one map per file; order in maps/index.ts
  movement.ts       centre-to-centre grid stepping (decisions happen exactly on tile centres)
  ghostAi.ts        targets per ghost slot + intersection choice
  level.ts          one maze in play: Paco, ghosts, dots, power streaks, Paco-Monster
  match.ts          lives, levels, phases, multiplayer roles → snapshot()
  snapshot.ts       serialisable Snapshot type (what renderer/audio/network consume)
  predict.ts        runs one player's own character ahead of the server
src/session/        LocalSession (single), OnlineRoom + MatchView (game server: prediction, snapshot buffer, reconnect),
                    HostRoom + ClientRoom (match in the host's browser: relay, local tabs)
src/net/            gameLink.ts + gameProtocol.ts + rtcSignal.ts (game server); transport.ts interfaces, ws/http (relay),
                    local (BroadcastChannel), protocol.ts (browser-hosted)
src/render/         Canvas2D renderer, sprites from ASCII pixel maps, maze outline via distance transform, fog of war
src/audio/          WebAudio synth, original jingles + looping MENU_THEME (songs.ts), GameAudio maps snapshot → sounds
src/ui/             HTML/CSS screens + App (main loop); carousel.ts = ◀ ▶ character picker (setup + lobby). src/skins/catalog.ts = skin data.
server/main.ts      Authoritative game server: gameServer.ts (connections), gameRoom.ts (lobby + Match), rtc.ts (WebRTC)
server/relay.ts     Node WebSocket relay (only routes messages) + REST GET /status; deployed to Render via render.yaml
```
Data flow: `input → session.setInput → Match.step (60 Hz fixed) → Snapshot → Renderer + GameAudio`.
In multiplayer the game server runs the `Match` and sends snapshots at 30 Hz; players only send
inputs. Read `docs/NETWORKING.md` before touching the netcode.

## Invariants / conventions
- `src/game/**` must stay framework- and DOM-free so it runs in Vitest and on the game server. Randomness
  must come from the seeded `createRng`.
- Every gameplay rule change needs a test in `tests/level.test.ts` or `tests/match.test.ts`.
- One-shot sounds are `GameEvent`s (`seq` is played once). Looping sounds are derived from
  snapshot state in `audio/audio.ts`. Never play sounds from the simulation.
- Everything the server imports (`server/`, `src/game`, `src/net/gameProtocol.ts`, ...) runs in Node
  with plain type stripping: no enums, no constructor parameter properties, no DOM.
- `Level.predictStep` must move a character exactly like `Level.step` (`tests/predict.test.ts`).
- When you add a network message, add its type in `net/protocol.ts` **and** its validation in
  `parseClientMsg`/`parseHostMsg` (game server: `net/gameProtocol.ts`, `parsePlayerMsg`/`parseServerMsg`).
  Bump the protocol version on breaking changes.
- New browser-hosted transports implement `NetFactory` (`net/transport.ts`) and register in `net/index.ts`.
  Nothing else should know which transport is in use.
- Maps must pass `validateMapDef`. The test suite checks for exactly 4 power balls, no dead ends,
  full reachability, no 2×2 open areas, and the house door on top.
- Art and sound are original. Do not copy assets, maze layouts, or music from the original arcade
  games.
- Style: strict TS, ES modules with explicit `.ts` import extensions, 2-space indent, single quotes.

## Project skills (`.claude/skills/`)
- `add-map`: design, validate, and register a new maze.
- `add-skin`: add a Paco or ghost skin (catalog + pixel accessory).
- `verify-game`: full verification, including the headless smoke run and a screenshot review.
- `tune-gameplay`: change balance numbers safely.

## Docs
`docs/PLAN.md` (design and research), `docs/GAME_RULES.md`, `docs/MAP_FORMAT.md`,
`docs/NETWORKING.md`, `docs/ARCHITECTURE.md`.
