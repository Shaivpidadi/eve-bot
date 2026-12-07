import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * eve's dev runtime loads the store module afresh for each request. Every copy
 * must reach the one PGlite this process opened for a directory: a second
 * instance on the same files misses the first one's writes (found live: jobs
 * created by one request were "not in this workspace" for the next).
 */
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function freshCopy(dir: string) {
  vi.resetModules();
  const { lazyPostgresKv } = await import("../agent/lib/store/postgres");
  const { inMemoryKv } = await import("../agent/lib/store/memory");
  return lazyPostgresKv({ driver: "pglite", dir }, inMemoryKv());
}

describe("one database per process", () => {
  it("copies of the module loaded per request see each other's writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bot-pglite-"));
    dirs.push(dir);
    const first = await freshCopy(dir);
    await first.put("jobs/acme/job_1.json", '{"id":"job_1"}');
    const second = await freshCopy(dir);
    expect((await second.get("jobs/acme/job_1.json"))?.value).toBe('{"id":"job_1"}');
    await second.put("jobs/acme/job_2.json", '{"id":"job_2"}');
    expect((await first.list("jobs/acme/")).sort()).toEqual(["jobs/acme/job_1.json", "jobs/acme/job_2.json"]);
  });

  it("never shares in-memory databases: each store is its own", async () => {
    vi.resetModules();
    const { lazyPostgresKv } = await import("../agent/lib/store/postgres");
    const { inMemoryKv } = await import("../agent/lib/store/memory");
    const a = lazyPostgresKv({ driver: "pglite", dir: null }, inMemoryKv());
    const b = lazyPostgresKv({ driver: "pglite", dir: null }, inMemoryKv());
    await a.put("k.json", "{}");
    expect(await b.get("k.json")).toBeNull();
  }, 20_000);   // two PGlite databases boot one after the other: over 5 s on a busy CI runner
});
