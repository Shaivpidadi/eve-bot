import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { buildCompanion } from "../companion/bundle";

describe("the companion's bundle", () => {
  const dir = mkdtempSync(join(tmpdir(), "eve-companion-bundle-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("starts: every module it bundles loads, CommonJS ones included", async () => {
    const out = join(dir, "companion.mjs");
    await buildCompanion(join(process.cwd(), "companion", "mac-companion.ts"), out);
    // An unknown command loads everything, then prints its usage and exits 64.
    const ran = spawnSync(process.execPath, [out, "no-such-command"], { encoding: "utf8", timeout: 20_000 });
    expect(ran.stderr).not.toMatch(/Dynamic require/);
    expect(ran.stderr).toMatch(/usage: mac-companion/);
    expect(ran.status).toBe(64);
  }, 30_000);
});
