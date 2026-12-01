import type { ReadingDay } from './reading-statistics.ts';

export const READING_IDLE_MS = 60_000;

export function localDay(ms = Date.now()): string {
  const d = new Date(ms);
  return [String(d.getFullYear()).padStart(4, '0'), String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0')].join('-');
}

export interface ReadingTime { elapsed: number; wall: number }

/** A single reader. Elapsed time uses a monotonic clock, wall time supplies the local date. */
export class ReadingClock {
  private readonly days = new Map<string, number>();
  private foreground = false;
  private deadline = 0;
  private last: ReadingTime | undefined;
  readonly sessionId: string;
  private readonly thresholdMs: number;

  constructor(sessionId: string, thresholdMs: number) {
    this.sessionId = sessionId;
    this.thresholdMs = thresholdMs;
  }

  setForeground(foreground: boolean, now: ReadingTime): void {
    if (this.foreground === foreground) return;
    this.advance(now);
    this.foreground = foreground;
    this.deadline = foreground ? now.elapsed + this.thresholdMs : now.elapsed;
  }

  activity(now: ReadingTime): void {
    if (!this.foreground) return;
    this.advance(now);
    this.deadline = now.elapsed + this.thresholdMs;
  }

  snapshot(now: ReadingTime): ReadingDay[] {
    this.advance(now);
    return [...this.days].map(([day, durationMs]) => ({ day, durationMs, sessionId: this.sessionId }));
  }

  private advance(now: ReadingTime): void {
    const last = this.last;
    this.last = now;
    if (!last || !this.foreground) return;
    let remaining = Math.floor(Math.min(now.elapsed, this.deadline)) - Math.floor(last.elapsed);
    let wall = last.wall;
    while (remaining > 0) {
      const midnight = new Date(wall);
      midnight.setHours(24, 0, 0, 0);
      const amount = Math.min(remaining, +midnight - wall);
      const day = localDay(wall);
      this.days.set(day, (this.days.get(day) ?? 0) + amount);
      remaining -= amount;
      wall += amount;
    }
  }
}
