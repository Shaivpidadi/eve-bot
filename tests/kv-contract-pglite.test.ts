import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { fileKv } from "../agent/lib/store/fs";
import { migrate } from "../agent/lib/store/migrations";
import { likePrefix, postgresKv } from "../agent/lib/store/postgres";
import { openSql, type Sql } from "../agent/lib/store/sql";
import { kvContract } from "./kv-contract";

const opened: Sql[] = [];
afterAll(() => Promise.all(opened.map((sql) => sql.close())));

async function make() {
  const sql = await openSql({ driver: "pglite", dir: null });
  opened.push(sql);
  await migrate(sql);
  return postgresKv(sql, fileKv(mkdtempSync(join(tmpdir(), "kv-pg-bytes-"))), "pglite");
}

kvContract("postgres (PGlite), bytes on disk", make);

describe("Postgres store specifics", () => {
  it("escapes like wildcards and the escape character", () => {
    expect(likePrefix("a_b%c\\d/")).toBe("a\\_b\\%c\\\\d/%");
  });

  it("never reuses a version for a re-created document", async () => {
    const kv = await make();
    const first = await kv.put("a/doc.json", "{}", { expectedVersion: null });
    await kv.delete("a/doc.json");
    await kv.put("a/doc.json", "{}", { expectedVersion: null });
    await expect(kv.put("a/doc.json", '{"stale":true}', { expectedVersion: first })).rejects.toThrow(/Concurrent write/);
  });

  it("refuses a version from another driver instead of failing on it", async () => {
    const kv = await make();
    await kv.put("a/doc.json", "{}");
    await expect(kv.put("a/doc.json", "{}", { expectedVersion: '"etag-from-blob"' })).rejects.toThrow(/Concurrent write/);
  });
});
