import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { staleDependencies } from "../scripts/deps-lock.mjs";

function fixture(installed: Record<string, string>, locked: Record<string, string>, optional: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "deps-lock-"));
  const deps = Object.fromEntries(Object.keys(locked).filter((name) => !optional.includes(name)).map((name) => [name, "*"]));
  const optionalDependencies = Object.fromEntries(optional.map((name) => [name, "*"]));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: deps, optionalDependencies }));
  const packages = Object.fromEntries(Object.entries(locked).map(([name, version]) => [`node_modules/${name}`, { version }]));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages }));
  for (const [name, version] of Object.entries(installed)) {
    mkdirSync(join(dir, "node_modules", name), { recursive: true });
    writeFileSync(join(dir, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
  }
  return dir;
}

describe("installed packages", () => {
  it("match package-lock.json in this working copy (if not: run npm ci)", () => {
    const stale = staleDependencies(join(import.meta.dirname, ".."));
    expect(stale, `node_modules is out of date; run npm ci.\n${stale.join("\n")}`).toEqual([]);
  });

  it("names a package installed at another version than the lock", () => {
    const dir = fixture({ eve: "0.82.0", "@scope/pkg": "1.0.0" }, { eve: "0.86.0", "@scope/pkg": "1.0.0" });
    expect(staleDependencies(dir)).toEqual(["eve: installed 0.82.0, lock 0.86.0"]);
  });

  it("names a missing package, but not a missing optional one", () => {
    const dir = fixture({}, { next: "16.3.4", "@workflow/world-postgres": "1.0.0" }, ["@workflow/world-postgres"]);
    expect(staleDependencies(dir)).toEqual(["next: not installed (lock: 16.3.4)"]);
  });
});
