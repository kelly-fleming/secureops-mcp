import { performance } from 'node:perf_hooks';

export const httpRateLimit = 120;
export const httpRateWindowMs = 60_000;
export const httpRatePeerLimit = 1024;

/** Bounded, process-local fixed window. Caller supplies only the socket peer address. */
export function createHttpRateLimiter(now: () => number = () => performance.now()) {
  let started = now();
  const counts = new Map<string, number>();

  // Undefined admits a request; a positive integer is Retry-After in seconds.
  return (peer: string): number | undefined => {
    const current = now();
    if (current - started >= httpRateWindowMs) {
      counts.clear();
      started = current;
    }
    const count = counts.get(peer);
    if (
      (count === undefined && counts.size >= httpRatePeerLimit) ||
      (count !== undefined && count >= httpRateLimit)
    ) {
      return Math.max(1, Math.ceil((httpRateWindowMs - (current - started)) / 1000));
    }
    counts.set(peer, (count ?? 0) + 1);
    return undefined;
  };
}
