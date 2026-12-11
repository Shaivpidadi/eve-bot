import { describe, expect, it } from "vitest";

import { OTA_PATH, dnsName, funnelOff, funnelOn, mounts } from "../scripts/funnel";

/** npm run funnel: only the charm's boot check and socket go public, each proven through the public name. */
describe("charm funnel", () => {
  it("makes public only the boot check and the socket, each with what a caller without credentials gets there", () => {
    const [ota, socket] = mounts(3000);
    expect(mounts(3000)).toHaveLength(2);
    expect(ota).toEqual({ path: OTA_PATH, targets: ["http://127.0.0.1:3000/bot/v1/charm/ota", "http://127.0.0.1:3000"], expect: 400 });
    expect(socket).toEqual({ path: "/charm/v1/ws", targets: ["http://127.0.0.1:4275/charm/v1/ws", "http://127.0.0.1:4275"], expect: 401 });
    expect(mounts(3100, 4300)[1]!.targets[0]).toBe("http://127.0.0.1:4300/charm/v1/ws");
  });

  it("asks Tailscale for one path on 443 in the background, and takes the same one down", () => {
    expect(funnelOn("/charm/v1/ws", "http://127.0.0.1:4275")).toEqual(["funnel", "--bg", "--https=443", "--set-path=/charm/v1/ws", "http://127.0.0.1:4275"]);
    expect(funnelOff("/charm/v1/ws", "http://127.0.0.1:4275")).toEqual(["funnel", "--https=443", "--set-path=/charm/v1/ws", "http://127.0.0.1:4275", "off"]);
  });

  it("reads this Mac's public name, and nothing when Tailscale is signed out", () => {
    expect(dnsName(JSON.stringify({ Self: { DNSName: "studio.tail1234.ts.net." } }))).toBe("studio.tail1234.ts.net");
    expect(dnsName(JSON.stringify({ Self: { DNSName: "" } }))).toBeNull();
    expect(dnsName(JSON.stringify({ BackendState: "NeedsLogin" }))).toBeNull();
    expect(dnsName("not json")).toBeNull();
  });
});
