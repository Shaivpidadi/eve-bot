import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which store a deployment gets (plan S4.1). Postgres only when asked for by
 * name: a database URL in the environment, for something else, must not move
 * an existing deployment off Blob or disk.
 */
const VARS = ["BOT_STORE", "VERCEL", "BLOB_READ_WRITE_TOKEN", "BLOB_STORE_ID", "BOT_POSTGRES_URL", "DATABASE_URL", "POSTGRES_URL", "BOT_PGLITE_DIR", "BOT_DATA_DIR"];

beforeEach(() => {
  vi.resetModules();
  for (const name of VARS) vi.stubEnv(name, "");
  vi.stubEnv("BOT_DATA_DIR", mkdtempSync(join(tmpdir(), "store-select-")));
});

const picked = async (env: Record<string, string>) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return (await import("../agent/lib/store/index")).store().name;
};

describe("store selection", () => {
  it.each([
    ["nothing set", {}, /^fs\(/],
    ["on Vercel", { VERCEL: "1" }, /^vercel-blob$/],
    ["Blob credentials", { BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_x_y" }, /^vercel-blob$/],
    ["a database URL alone, off Vercel", { DATABASE_URL: "postgres://x/db", POSTGRES_URL: "postgres://x/db" }, /^fs\(/],
    ["a database URL alone, on Vercel", { VERCEL: "1", DATABASE_URL: "postgres://x/db", BOT_POSTGRES_URL: "postgres://x/db" }, /^vercel-blob$/],
    ["BOT_STORE=postgres with a URL", { BOT_STORE: "postgres", BOT_POSTGRES_URL: "postgres://x/db" }, /^postgres$/],
    ["BOT_STORE=postgres without one", { BOT_STORE: "postgres" }, /^pglite$/],
    ["BOT_STORE=fs on Vercel", { BOT_STORE: "fs", VERCEL: "1" }, /^fs\(/],
    ["BOT_STORE=memory", { BOT_STORE: "memory" }, /^memory$/],
  ])("%s", async (_case, env, expected) => {
    expect(await picked(env)).toMatch(expected);
  });

  it("works end to end on PGlite: updateDoc, readDoc, transaction()", async () => {
    vi.stubEnv("BOT_STORE", "postgres");
    vi.stubEnv("BOT_PGLITE_DIR", "memory://");
    const store = await import("../agent/lib/store/index");
    await Promise.all(Array.from({ length: 10 }, () => store.updateDoc<number>("count/a.json", (n) => (n ?? 0) + 1)));
    expect((await store.readDoc<number>("count/a.json"))?.value).toBe(10);
    await store.transaction(async (tx) => {
      await tx.writeDoc("t/a.json", { a: 1 }, null);
      await tx.writeDoc("t/b.json", { b: 2 });
    });
    expect(await store.listDocs("t/")).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("keeps binary objects on disk beside the database", async () => {
    vi.stubEnv("BOT_STORE", "postgres");
    vi.stubEnv("BOT_PGLITE_DIR", "memory://");
    const store = await import("../agent/lib/store/index");
    await store.writeBytes("backups/a.tgz", new Uint8Array([1, 2, 3]));
    const { readFile } = await import("node:fs/promises");
    expect([...(await readFile(join(process.env.BOT_DATA_DIR!, "backups", "a.tgz")))]).toEqual([1, 2, 3]);
  });
});

describe("store probe", () => {
  it("is ok for a working store, and says why not within the timeout otherwise", async () => {
    vi.stubEnv("BOT_STORE", "postgres");
    vi.stubEnv("BOT_PGLITE_DIR", "memory://");
    expect(await (await import("../agent/lib/store/index")).probeStore()).toMatchObject({ ok: true });

    vi.resetModules();
    // Nothing listens on port 1: the connection is refused (or times out), never hangs the setup page.
    vi.stubEnv("BOT_POSTGRES_URL", "postgres://nobody@127.0.0.1:1/none");
    const down = await (await import("../agent/lib/store/index")).probeStore(2_000);
    expect(down.ok).toBe(false);
    expect(down.ms).toBeLessThan(2_500);
    expect(down.error).toBeTruthy();
  });
});
