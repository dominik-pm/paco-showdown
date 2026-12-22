import { NETCODE, SIM_HZ } from '../config.ts';

const TICK_MS = 1000 / SIM_HZ;
/** Snapshots considered when estimating the clock (about 2 s). */
const CLOCK_SAMPLES = 60;
const RTT_SAMPLES = 9;
const FIRST_RTT_MS = 80;

/** Estimates how the server's simulation ticks relate to local time (ms). */
export class ServerClock {
  /** tick * TICK_MS - arrival time; the largest one had the shortest way here. */
  private offsets: number[] = [];
  private rtts: number[] = [];

  onSnapshot(tick: number, now: number): void {
    this.offsets.push(tick * TICK_MS - now);
    if (this.offsets.length > CLOCK_SAMPLES) this.offsets.shift();
  }

  onRtt(ms: number): void {
    this.rtts.push(Math.max(0, ms));
    if (this.rtts.length > RTT_SAMPLES) this.rtts.shift();
  }

  /** Typical round trip (ms). */
  get rtt(): number {
    if (!this.rtts.length) return FIRST_RTT_MS;
    return [...this.rtts].sort((a, b) => a - b)[this.rtts.length >> 1]!;
  }

  /** The tick a snapshot arriving right now, without extra delay, would have. */
  arriving(now: number): number {
    return (now + Math.max(...this.offsets)) / TICK_MS;
  }

  /** The tick an input sent now can safely be scheduled for. */
  inputTick(now: number): number {
    return this.arriving(now) + this.rtt / TICK_MS + NETCODE.inputMargin;
  }
}

/** A tick counter that runs at real speed and drifts gently towards its target. */
export class SmoothTicker {
  value = 0;
  private started = false;

  advance(ms: number, target: number): void {
    const err = target - (this.value + ms / TICK_MS);
    // Far off (start, long stall): jump. Otherwise run at most 10 % faster or slower.
    if (!this.started || Math.abs(err) > 15) this.value = target;
    else {
      const max = (ms / TICK_MS) * 0.1;
      this.value += ms / TICK_MS + Math.max(-max, Math.min(max, err));
    }
    this.started = true;
  }
}
