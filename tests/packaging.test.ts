import { describe, expect, it } from "vitest";

import { externalDependencies } from "../agent/lib/packaging";
import { sqlConfig } from "../agent/lib/store/sql";

describe("what the agent's build keeps external", () => {
  it("keeps PGlite external off Vercel, where it loads its WASM from beside its module", () => {
    expect(externalDependencies({}, false)).toEqual(["@electric-sql/pglite", "opusscript", "opusscript*"]);
    expect(externalDependencies({}, true)).toEqual(["durable-harness", "@electric-sql/pglite", "opusscript", "opusscript*"]);
  });

  it("leaves PGlite out on Vercel, which never runs it", () => {
    expect(externalDependencies({ VERCEL: "1" }, false)).toEqual(["opusscript", "opusscript*"]);
    expect(externalDependencies({ VERCEL: "1" }, true)).toEqual(["durable-harness", "opusscript", "opusscript*"]);
  });

  it("refuses PGlite on Vercel in plain words", () => {
    expect(() => sqlConfig({ VERCEL: "1" })).toThrow("On Vercel, BOT_STORE=postgres needs BOT_POSTGRES_URL");
    expect(sqlConfig({ VERCEL: "1", BOT_POSTGRES_URL: "postgres://neon/db" })).toMatchObject({ driver: "postgres" });
  });
});
