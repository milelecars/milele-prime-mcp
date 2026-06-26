// Tiny in-memory sliding-window rate limiter. Used to throttle the credential
// check on POST /connect/initiate so the mock (and later Brokeret) can't be
// brute-forced. Keyed by caller IP. Process-local on purpose — it's a
// brute-force speed bump, not a distributed quota; a fleet just gets one window
// per instance, which is still a meaningful slowdown.
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(private max: number, private windowMs: number) {}

  // Records an attempt for `key` and returns true if it is allowed, false if the
  // key has already used its budget within the current window. `now` is injectable
  // so the behaviour is deterministically testable without real time.
  check(key: string, now: number = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent); // keep the window; do NOT count the blocked hit
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}
