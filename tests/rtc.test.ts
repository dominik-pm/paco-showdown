import { describe, expect, it } from 'vitest';
import { announcedCandidate, createRtcConnector, type DataChannelLike, type PeerConnectionLike } from '../server/rtc.ts';
import { parseRtcSignal, type RtcSignal } from '../src/net/rtcSignal.ts';

const HOST_CANDIDATE = 'candidate:1 1 UDP 2122317823 172.17.0.2 50000 typ host';

class FakeChannel implements DataChannelLike {
  sent: string[] = [];
  buffered = 0;
  message: (msg: unknown) => void = () => {};
  closed: () => void = () => {};
  private readonly label: string;
  constructor(label: string) {
    this.label = label;
  }
  getLabel = () => this.label;
  isOpen = () => true;
  bufferedAmount = () => this.buffered;
  sendMessage = (m: string) => !!this.sent.push(m);
  onMessage = (cb: (msg: unknown) => void) => void (this.message = cb);
  onClosed = (cb: () => void) => void (this.closed = cb);
}

function setup(announce?: string[]) {
  const signals: RtcSignal[] = [];
  const messages: string[] = [];
  const calls: string[] = [];
  let lost = 0;
  let config: Record<string, unknown> = {};
  let candidate: (c: string, mid: string) => void = () => {};
  let channel: (dc: DataChannelLike) => void = () => {};
  class FakePeer implements PeerConnectionLike {
    constructor(_name: string, c: Record<string, unknown>) {
      config = c;
    }
    setRemoteDescription = (sdp: string) => void calls.push(`offer ${sdp}`);
    addRemoteCandidate = (c: string) => void calls.push(c);
    onLocalDescription = (cb: (sdp: string, type: string) => void) => cb('ANSWER', 'answer');
    onLocalCandidate = (cb: typeof candidate) => void (candidate = cb);
    onDataChannel = (cb: typeof channel) => void (channel = cb);
    close = () => void calls.push('close');
  }
  const session = createRtcConnector(FakePeer, { port: 50000, announce })('test', {
    signal: (m) => signals.push(m),
    message: (t) => messages.push(t),
    lost: () => lost++,
  });
  const ctl = new FakeChannel('ctl');
  const fast = new FakeChannel('fast');
  channel(ctl);
  channel(fast);
  return { session, signals, messages, calls, ctl, fast, config, lost: () => lost, candidate: (c: string) => candidate(c, '0') };
}

describe('server WebRTC session', () => {
  it('shares one UDP port and announces the public address on it', async () => {
    const t = setup(['203.0.113.7']);
    expect(t.config).toMatchObject({ enableIceUdpMux: true, portRangeBegin: 50000, portRangeEnd: 50000 });
    t.candidate(HOST_CANDIDATE);
    t.candidate(HOST_CANDIDATE);
    await new Promise((r) => setTimeout(r, 50));
    const sent = t.signals.flatMap((m) => ('candidate' in m ? [m.candidate] : []));
    expect(sent.filter((c) => c.includes('203.0.113.7 50000 typ srflx'))).toHaveLength(1);
    expect(sent).toContain(HOST_CANDIDATE);
    expect(announcedCandidate(HOST_CANDIDATE, '2001:db8::1')).toBeNull(); // other address family
    expect(announcedCandidate(HOST_CANDIDATE.replace('UDP', 'TCP'), '203.0.113.7')).toBeNull();
  });

  it('keeps snapshots and control messages on separate channels', () => {
    const t = setup();
    t.session.send('a');
    t.session.sendFast('b');
    t.fast.buffered = 1e6; // congested: skip snapshots, never control messages
    t.session.send('c');
    t.session.sendFast('d');
    expect(t.ctl.sent).toEqual(['a', 'c']);
    expect(t.fast.sent).toEqual(['b']);
    t.ctl.message('x');
    t.ctl.message(new Uint8Array(3));
    expect(t.messages).toEqual(['x']);
  });

  it('takes one offer, then candidates, and reports a lost channel once open', () => {
    const t = setup();
    t.session.signal({ t: 'rtc', candidate: 'early', mid: '0' });
    t.session.signal({ t: 'rtc', sdp: 'OFFER' });
    t.session.signal({ t: 'rtc', sdp: 'AGAIN' });
    t.session.signal({ t: 'rtc', candidate: 'candidate:1 1 UDP 1 abc.local 9 typ host', mid: '0' });
    t.session.signal({ t: 'rtc', candidate: 'ok', mid: '0' });
    expect(t.calls).toEqual(['offer OFFER', 'ok']);
    t.fast.closed();
    expect(t.lost()).toBe(1);
    t.session.close();
    t.ctl.closed();
    expect(t.lost()).toBe(1);
  });

  it('validates handshake messages', () => {
    expect(parseRtcSignal({ t: 'rtc', sdp: 'x'.repeat(9000) })).toBeNull();
    expect(parseRtcSignal({ t: 'rtc', candidate: 'c' })).toBeNull();
    expect(parseRtcSignal({ t: 'hello' })).toBeNull();
    expect(parseRtcSignal({ t: 'rtc', off: true })).toEqual({ t: 'rtc', off: true });
  });
});
