/**
 * WebRTC between a player and the game server. The WebSocket carries the handshake below;
 * then two data channels take over, so a lost snapshot never holds up anything else:
 *   ctl   reliable and ordered: hello, lobby, start, results
 *   fast  unordered, never resent: snapshots, inputs, pings
 */
export const CTL_CHANNEL = 'ctl';
export const FAST_CHANNEL = 'fast';

export type RtcSignal =
  /** Player: SDP offer. Server: SDP answer. */
  | { t: 'rtc'; sdp: string }
  | { t: 'rtc'; candidate: string; mid: string }
  /** Server: no WebRTC here, stay on the WebSocket. */
  | { t: 'rtc'; off: true };

const MAX_SDP = 8 * 1024;
const MAX_CANDIDATE = 512;

export function parseRtcSignal(raw: unknown): RtcSignal | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (m.t !== 'rtc') return null;
  if (m.off === true) return { t: 'rtc', off: true };
  if (typeof m.sdp === 'string') return m.sdp.length <= MAX_SDP ? { t: 'rtc', sdp: m.sdp } : null;
  if (typeof m.candidate === 'string' && typeof m.mid === 'string' && m.candidate.length <= MAX_CANDIDATE && m.mid.length <= 16)
    return { t: 'rtc', candidate: m.candidate, mid: m.mid };
  return null;
}
