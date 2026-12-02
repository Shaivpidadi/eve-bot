/**
 * A fixed-window counter in this process's memory, for refusing floods before
 * they cost anything (a store read or write, a hash). Per instance only: good
 * enough to stop spam, not a quota.
 */
export function rateLimiter(max: number, windowMs: number) {
  const windows = new Map<string, { start: number; count: number }>();
  return function allow(key: string, now = Date.now()): boolean {
    const current = windows.get(key);
    if (current === undefined || now - current.start >= windowMs) {
      if (windows.size > 10_000) windows.clear();
      windows.set(key, { start: now, count: 1 });
      return true;
    }
    current.count += 1;
    return current.count <= max;
  };
}

/** The caller's address as the nearest proxy saw it, for rate limiting only. */
export const callerAddress = (request: Request): string => request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
