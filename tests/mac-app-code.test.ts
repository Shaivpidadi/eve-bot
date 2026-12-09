import { describe, expect, it } from "vitest";

import { macAppCode } from "../src/console/mac-app-code";

/** The code the console hands eve's Mac app, in the shape HubLink.parse reads (mac/Sources/EveSetupKit/Hub.swift). */
describe("the Mac app's code", () => {
  it("carries the hub's address and a client, in base64 JSON after eve-hub:", () => {
    const code = macAppCode("https://eve.example.app", "default.cli_k3f9x2", "bsk_secret");
    expect(code.startsWith("eve-hub:")).toBe(true);
    expect(JSON.parse(Buffer.from(code.slice(8), "base64").toString())).toEqual({ url: "https://eve.example.app", id: "default.cli_k3f9x2", secret: "bsk_secret" });
  });
});
