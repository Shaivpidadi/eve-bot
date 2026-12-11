import { describe, expect, it } from "vitest";

import { charmAddress, funnelAddress } from "../agent/lib/charm/address";

/** What a charm is given at pairing to work from anywhere: this Mac's Funnel, only while it serves both paths. */
const status = (handlers: string[], allow = true, hostPort = "studio.tail1234.ts.net:443") => ({
  TCP: { "443": { HTTPS: true } },
  Web: { [hostPort]: { Handlers: Object.fromEntries(handlers.map((path) => [path, { Proxy: "http://127.0.0.1:3000" }])) } },
  AllowFunnel: { [hostPort]: allow },
});

describe("the charm's address from anywhere", () => {
  it("is the Funnel name's boot check while both the boot check and the socket are public", () => {
    expect(funnelAddress(status(["/bot/v1/charm/ota", "/charm/v1/ws"]))).toBe("https://studio.tail1234.ts.net/bot/v1/charm/ota");
  });

  it("is none when either path is missing, Funnel is not public, or it is not on 443", () => {
    expect(funnelAddress(status(["/bot/v1/charm/ota"]))).toBeNull();
    expect(funnelAddress(status(["/charm/v1/ws"]))).toBeNull();
    expect(funnelAddress(status(["/bot/v1/charm/ota", "/charm/v1/ws"], false))).toBeNull();
    expect(funnelAddress(status(["/bot/v1/charm/ota", "/charm/v1/ws"], true, "studio.tail1234.ts.net:8443"))).toBeNull();
    expect(funnelAddress({})).toBeNull();
    expect(funnelAddress(null)).toBeNull();
  });

  it("is never asked of Tailscale on Vercel, where the deployment's own address is the one", async () => {
    expect(await charmAddress({ VERCEL: "1" })).toBeNull();
  });
});
