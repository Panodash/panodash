import type { IncomingMessage } from 'node:http';

/** How to find the client address when the bridge runs behind reverse
 * proxies. A number is the count of trusted proxies in front of the bridge:
 * the client is that entry counted from the right of `X-Forwarded-For`
 * (entries further left are client-supplied and spoofable). `{ header }`
 * names a single-valued header that a trusted edge always overwrites. */
export type TrustProxy = number | { header: string };

const RATE_WINDOW_MS = 60 * 1000;

/** Exported for operators who put their own limiter in front of the bridge
 * and need the same answer the built-in one uses. */
export function clientAddress(req: IncomingMessage, trustProxy?: TrustProxy): string {
  const socketAddress = req.socket.remoteAddress ?? 'unknown';
  if (!trustProxy) return socketAddress;
  if (typeof trustProxy === 'object') {
    const value = req.headers[trustProxy.header.toLowerCase()];
    const first = Array.isArray(value) ? value[0] : value;
    return first?.trim() || socketAddress;
  }
  const forwarded = req.headers['x-forwarded-for'];
  const entries = (Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? ''))
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return socketAddress;
  return entries[Math.max(0, entries.length - trustProxy)];
}

/** Fixed-window limiter. Returns 0 when allowed, otherwise the number of
 * seconds until the caller's window resets. */
export function createRateLimiter(limit: number): (key: string) => number {
  const hits = new Map<string, { count: number; resetAt: number }>();
  let nextSweepAt = 0;
  return (key) => {
    const now = Date.now();
    if (now >= nextSweepAt) {
      for (const [seen, entry] of hits) {
        if (now > entry.resetAt) hits.delete(seen);
      }
      nextSweepAt = now + RATE_WINDOW_MS;
    }
    const entry = hits.get(key);
    if (!entry || now > entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
      return 0;
    }
    entry.count += 1;
    return entry.count > limit ? Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) : 0;
  };
}
