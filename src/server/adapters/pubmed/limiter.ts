import { setTimeout } from "node:timers/promises";

export interface ThrottleClock {
  now(): number;
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>;
}

const clock: ThrottleClock = {
  now: () => performance.now(),
  sleep: (milliseconds, signal) => setTimeout(milliseconds, undefined, { signal }),
};

export class RollingRequestLimiter {
  private readonly starts: number[] = [];

  constructor(private readonly limit: number, private readonly time = clock) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Invalid PubMed request limit.");
  }

  async run<Result>(start: () => Result | Promise<Result>, signal?: AbortSignal): Promise<Result> {
    while (true) {
      signal?.throwIfAborted();
      const now = this.time.now();
      while (this.starts[0] !== undefined && now - this.starts[0] >= 1000) this.starts.shift();
      if (this.starts.length < this.limit) {
        this.starts.push(now);
        return start();
      }
      await this.time.sleep(Math.max(1, this.starts[0] + 1000 - now), signal);
    }
  }
}

const limits = new Map<string, RollingRequestLimiter>();
export function sharedPubMedLimiter(apiKey?: string): RollingRequestLimiter {
  const identity = apiKey ?? "";
  let limiter = limits.get(identity);
  if (!limiter) {
    limiter = new RollingRequestLimiter(apiKey ? 10 : 3);
    limits.set(identity, limiter);
  }
  return limiter;
}
