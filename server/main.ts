/** Starts the game server. Run: `npm run server` (PORT=8788). */
import { startGameServer } from './gameServer.ts';

const server = await startGameServer({ port: Number(process.env.PORT ?? 8788) });
console.log(`Paco Showdown game server listening on :${server.port} (WebSocket + GET /status)`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void server.close().then(() => process.exit(0)));
