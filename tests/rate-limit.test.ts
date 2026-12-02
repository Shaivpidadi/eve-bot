import { describe, expect, it } from "vitest";

import { callerAddress, rateLimiter } from "../agent/lib/rate-limit";

describe("rate limiter", () => {
  it("allows max per window per key, then refuses until the window turns", () => {
    const allow = rateLimiter(2, 1_000);
    expect([allow("a", 0), allow("a", 10), allow("a", 20), allow("b", 20)]).toEqual([true, true, false, true]);
    expect(allow("a", 1_000)).toBe(true);
  });

  it("reads the caller's address from the nearest proxy", () => {
    expect(callerAddress(new Request("http://x", { headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" } }))).toBe("203.0.113.9");
    expect(callerAddress(new Request("http://x"))).toBe("unknown");
  });
});
