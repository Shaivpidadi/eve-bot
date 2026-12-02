import { describe, expect, it } from "vitest";

import { isConflict, type Kv } from "../agent/lib/store/kv";

/** By name as well: a driver loaded after `vi.resetModules()` throws its own copy of the class. */
const conflicted = (error: unknown) => isConflict(error) || (error as Error | null)?.name === "KvConflictError";

/**
 * Every promise `agent/lib/store/kv.ts` makes, as one suite each driver runs
 * (plan S1). `make` returns an empty store; it is called once per test.
 *
 * Versions are opaque: the suite never compares them with anything but other
 * versions, and only promises that a different value gets a different one.
 */
export function kvContract(name: string, make: () => Promise<Kv> | Kv): void {
  const conflict = async (write: Promise<unknown>) => {
    const error = await write.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error, "expected a conflict").not.toBeNull();
    expect(conflicted(error), String(error)).toBe(true);
  };

  describe(`Kv contract: ${name}`, () => {
    it("reads nothing for a missing key", async () => {
      const kv = await make();
      expect(await kv.get("nope/missing.json")).toBeNull();
      expect(await kv.getBytes("nope/missing.bin")).toBeNull();
    });

    it("creates only when absent (expectedVersion null)", async () => {
      const kv = await make();
      const version = await kv.put("a/doc.json", '{"n":1}', { expectedVersion: null });
      expect(await kv.get("a/doc.json")).toEqual({ value: '{"n":1}', version });
      await conflict(kv.put("a/doc.json", '{"n":2}', { expectedVersion: null }));
      expect((await kv.get("a/doc.json"))?.value).toBe('{"n":1}');
    });

    it("writes over a matching version and refuses a stale one", async () => {
      const kv = await make();
      const v1 = await kv.put("a/doc.json", '{"n":1}');
      const v2 = await kv.put("a/doc.json", '{"n":2}', { expectedVersion: v1 });
      expect(v2).not.toBe(v1);
      await conflict(kv.put("a/doc.json", '{"n":3}', { expectedVersion: v1 }));
      expect(await kv.get("a/doc.json")).toEqual({ value: '{"n":2}', version: v2 });
    });

    it("refuses a version for a key that does not exist", async () => {
      const kv = await make();
      const v1 = await kv.put("a/doc.json", "{}");
      await kv.delete("a/doc.json");
      await conflict(kv.put("a/doc.json", "{}", { expectedVersion: v1 }));
    });

    it("overwrites unconditionally without a version", async () => {
      const kv = await make();
      await kv.put("a/doc.json", '{"n":1}');
      await kv.put("a/doc.json", '{"n":2}');
      expect((await kv.get("a/doc.json"))?.value).toBe('{"n":2}');
    });

    it("deletes documents and binary objects, and a missing key quietly", async () => {
      const kv = await make();
      await kv.put("a/doc.json", "{}");
      await kv.putBytes("a/blob.bin", new Uint8Array([1, 2, 3]));
      await kv.delete("a/doc.json");
      await kv.delete("a/blob.bin");
      await kv.delete("a/never.json");
      expect(await kv.get("a/doc.json")).toBeNull();
      expect(await kv.getBytes("a/blob.bin")).toBeNull();
      expect(await kv.list("a/")).toEqual([]);
    });

    it("lists by plain prefix, sorted, documents and binary objects together", async () => {
      const kv = await make();
      for (const key of ["jobs/b.json", "jobs/a.json", "jobs_x/c.json", "job/d.json", "other/e.json"]) await kv.put(key, "{}");
      await kv.putBytes("jobs/z.bin", new Uint8Array([0]));
      expect(await kv.list("jobs/")).toEqual(["jobs/a.json", "jobs/b.json", "jobs/z.bin"]);
      expect(await kv.list("job")).toEqual(["job/d.json", "jobs/a.json", "jobs/b.json", "jobs/z.bin", "jobs_x/c.json"]);
    });

    it("treats % and _ in keys and prefixes as plain characters", async () => {
      const kv = await make();
      for (const key of ["p/a_b.json", "p/axb.json", "p/100%.json", "p/100x.json"]) await kv.put(key, "{}");
      expect(await kv.list("p/a_")).toEqual(["p/a_b.json"]);
      expect(await kv.list("p/100%")).toEqual(["p/100%.json"]);
    });

    it("keeps binary objects byte for byte", async () => {
      const kv = await make();
      const bytes = new Uint8Array(70_000).map((_, i) => (i * 31) % 256);
      await kv.putBytes("backups/one.tgz", bytes);
      expect(await kv.getBytes("backups/one.tgz")).toEqual(bytes);
    });

    it("reads a document back as its UTF-8 bytes (what export relies on)", async () => {
      const kv = await make();
      const value = JSON.stringify({ name: "Zoë", note: "日本語 ✓" });
      await kv.put("a/doc.json", value);
      expect(new TextDecoder().decode((await kv.getBytes("a/doc.json")) ?? new Uint8Array())).toBe(value);
    });

    it("keeps unicode and a 1 MB value exactly", async () => {
      const kv = await make();
      const big = JSON.stringify({ text: "é".repeat(500_000) });
      await kv.put("a/big.json", big);
      expect((await kv.get("a/big.json"))?.value).toBe(big);
    });
  });
}
