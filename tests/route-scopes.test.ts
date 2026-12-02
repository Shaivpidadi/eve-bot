import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CONSOLE_ROUTES, ROUTE_ACCESS, scopeFor } from "../agent/lib/route-scopes";

/** The routes ops.ts registers, with its path constants resolved. */
function registered(): string[] {
  const source = readFileSync(join(import.meta.dirname, "..", "agent", "channels", "ops.ts"), "utf8");
  const constants: Record<string, string> = { PROBE_PATH: "/bot/v1/setup/probe", TRIGGER_PATH: "/bot/v1/hooks/connect", OAUTH_CALLBACK_PATH: "/bot/v1/oauth/callback" };
  return [...source.matchAll(/^\s+(GET|POST|PUT|PATCH|DELETE)\(("([^"]+)"|([A-Z_]+))/gm)].map((m) => `${m[1]} ${m[3] ?? constants[m[4]!] ?? `UNKNOWN ${m[4]}`}`);
}

describe("route access", () => {
  it("classifies every route ops.ts registers, and nothing else", () => {
    const routes = registered();
    expect(routes.length).toBeGreaterThan(80);
    const classified = [...Object.keys(ROUTE_ACCESS), ...CONSOLE_ROUTES];
    expect(routes.filter((route) => !classified.includes(route)), "add these to agent/lib/route-scopes.ts").toEqual([]);
    expect(classified.filter((route) => !routes.includes(route)), "no longer in ops.ts").toEqual([]);
    expect(new Set(classified).size).toBe(classified.length);
  });

  it("names the scope a token needs, preferring a literal path over a pattern", () => {
    expect(scopeFor("POST", "/bot/v1/rooms/desk/messages")).toBe("rooms:write");
    expect(scopeFor("GET", "/bot/v1/rooms/bot-1/stream")).toBe("rooms:read");
    expect(scopeFor("POST", "/bot/v1/bots/propose")).toBe("team:write");
    expect(scopeFor("DELETE", "/bot/v1/jobs/job_1")).toBe("jobs:write");
    expect(scopeFor("GET", "/bot/v1/state/")).toBe("team:read");
  });

  it("lets no token reach console-only, public, or unknown routes", () => {
    for (const [method, path] of [["PUT", "/bot/v1/settings"], ["GET", "/bot/v1/computer/files"], ["POST", "/bot/v1/session"], ["GET", "/bot/v1/nope"], ["GET", "/bot/v1/rooms/desk/messages"]] as const) {
      expect(scopeFor(method, path), `${method} ${path}`).toBeNull();
    }
  });
});
