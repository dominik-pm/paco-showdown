import { afterEach, describe, expect, it } from 'vitest';
import { startGameServer, type GameServerHandle } from '../server/gameServer.ts';
import { connectGame, type GameLink } from '../src/net/gameLink.ts';
import { sanitizeProfile } from '../src/net/protocol.ts';
import { OnlineRoom } from '../src/session/onlineRoom.ts';

const until = async (pred: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
};

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

async function serve(): Promise<{ server: GameServerHandle; links: GameLink[]; enter: (nick: string, code?: string, token?: string) => Promise<OnlineRoom> }> {
  const server = await startGameServer({ port: 0, host: '127.0.0.1' });
  cleanups.push(() => server.close());
  const links: GameLink[] = [];
  const connect = async () => {
    const link = await connectGame(`ws://127.0.0.1:${server.port}`);
    links.push(link);
    return link;
  };
  return {
    server,
    links,
    enter: async (nick, code, token) => {
      const room = await OnlineRoom.enter(connect, sanitizeProfile({ nick }), code, token);
      cleanups.push(() => room.dispose());
      return room;
    },
  };
}

describe('multiplayer on the game server', () => {
  it('lobby → match → results → lobby again', async () => {
    const { server, enter } = await serve();
    const ana = await enter('ANA');
    const bob = await enter('BOB', ana.code);
    await until(() => ana.players.length === 2);
    expect(ana.isOwner).toBe(true);
    expect(bob.isOwner).toBe(false);
    bob.updateProfile(sanitizeProfile({ nick: 'BOBBY', ghostSkin: 'wisp' }));
    await until(() => ana.players[1]!.nick === 'BOBBY');

    ana.start(0);
    await until(() => !!ana.view() && !!bob.view());
    expect(bob.view()!.players.find((p) => p.id === bob.myId)).toMatchObject({ role: 'ghost', nick: 'BOBBY' });
    const tick = bob.view()!.tick;
    await until(() => bob.view()!.tick > tick + 20);

    const match = server.rooms.get(ana.code)!.match! as unknown as { phase: string; phaseLeft: number };
    match.phase = 'gameOver';
    match.phaseLeft = 0.001;
    await until(() => ana.over && bob.over);
    let resets = 0;
    bob.onReset = () => resets++;
    ana.backToLobby();
    await until(() => resets === 1);
    expect(bob.view()).toBeNull();
    ana.start(0);
    await until(() => bob.view()?.phase === 'roleReveal');
  });

  it('hands the room to the next player when the owner leaves mid-match', async () => {
    const { server, enter } = await serve();
    const ana = await enter('ANA');
    const bob = await enter('BOB', ana.code);
    ana.start(0);
    await until(() => !!bob.view());
    ana.dispose();
    await until(() => bob.isOwner);
    await until(() => bob.view()!.paco.playerId === bob.myId);
    expect(bob.closed).toBe(false);
    bob.dispose();
    await until(() => server.rooms.size === 0);
  });

  it('gets back into a running match after the connection breaks', async () => {
    const { server, links, enter } = await serve();
    const ana = await enter('ANA');
    const bob = await enter('BOB', ana.code);
    ana.start(0);
    await until(() => !!bob.view());
    const events: string[] = [];
    bob.onReconnecting = () => events.push('lost');
    bob.onReconnected = () => events.push('back');
    bob.onStart = () => events.push('start');
    bob.setInput('left');
    bob.update();
    // Cut the connection the hard way, as if the network was gone.
    links[1]!.close();
    links[1]!.onLost();
    await until(() => events.includes('back'));
    expect(events).toEqual(['lost', 'back']); // same match, no restart
    const tick = bob.view()!.tick;
    await until(() => {
      bob.setInput('up');
      bob.update();
      return bob.view()!.tick > tick + 10;
    });
    const match = server.rooms.get(ana.code)!.match! as unknown as { inputs: Map<string, string>; players: { connected: boolean }[] };
    await until(() => (bob.update(), match.inputs.get(bob.myId) === 'up'));
    expect(match.players.every((p) => p.connected)).toBe(true);
  });

  it('a reloaded page takes its place again', async () => {
    const { enter } = await serve();
    const ana = await enter('ANA');
    const bob = await enter('BOB', ana.code);
    ana.start(0);
    await until(() => !!bob.view());
    let reason = '';
    bob.onClosed = (r) => (reason = r);
    const again = await enter('BOB', ana.code, bob.token);
    await until(() => !!again.view());
    expect(again.myId).toBe(bob.myId);
    await until(() => bob.closed);
    expect(reason).toContain('another window');
    await expect(enter('CY', ana.code, 'wrong')).rejects.toThrow('Game already started');
  });

  it('gives up when the room no longer exists', async () => {
    const { server, links, enter } = await serve();
    const ana = await enter('ANA');
    let reason = '';
    ana.onClosed = (r) => (reason = r);
    (server.rooms as Map<string, unknown>).clear();
    links[0]!.close();
    links[0]!.onLost();
    await until(() => ana.closed);
    expect(reason).toBe('Room not found');
  });

  it('refuses unknown rooms and unreachable servers with readable errors', async () => {
    const { enter } = await serve();
    await expect(enter('ANA', 'ZZZZZ')).rejects.toThrow('Room not found');
    await expect(connectGame('ws://127.0.0.1:1')).rejects.toThrow('Cannot reach game server');
  });

  it('reports its status over HTTP', async () => {
    const { server, enter } = await serve();
    await enter('ANA');
    const res = await fetch(`http://127.0.0.1:${server.port}/status`);
    expect(await res.json()).toMatchObject({ ok: true, service: 'paco-showdown-game', rooms: 1, players: 1, matches: 0 });
  });
});
