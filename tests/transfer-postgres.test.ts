import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { gunzipSync } from "node:zlib";

import { afterAll, describe, expect, it } from "vitest";

import { fileKv } from "../agent/lib/store/fs";
import type { Kv } from "../agent/lib/store/kv";
import { migrate } from "../agent/lib/store/migrations";
import { postgresKv } from "../agent/lib/store/postgres";
import { openSql, type Sql } from "../agent/lib/store/sql";
import { exportTo, importFrom } from "../agent/lib/store/transfer";

/**
 * Moving a workspace from disk onto Postgres and back (plan S6.1): every
 * document and binary object arrives, and nothing changes on the way.
 */
const opened: Sql[] = [];
afterAll(() => Promise.all(opened.map((sql) => sql.close())));
const dir = (name: string) => mkdtempSync(join(tmpdir(), `transfer-${name}-`));

async function pg(): Promise<Kv> {
  const sql = await openSql({ driver: "pglite", dir: null });
  opened.push(sql);
  await migrate(sql);
  return postgresKv(sql, fileKv(dir("pg-bytes")));
}

async function archive(kv: Kv): Promise<Buffer> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on("data", (chunk: Buffer) => chunks.push(chunk));
  await exportTo(kv, out, { version: "test" });
  return Buffer.concat(chunks);
}

/** The export's lines without the manifest (which carries the time). */
const body = (gz: Buffer) => gunzipSync(gz).toString("utf8").trim().split("\n").slice(1);

describe("a workspace moved onto Postgres", () => {
  it("keeps every document and binary object, byte for byte, both ways", async () => {
    const source = fileKv(dir("source"));
    await source.put("jobs/default/job_done.json", JSON.stringify({ id: "job_done", status: "done", lease: null }));
    await source.put("memory/v2/default/profile.json", JSON.stringify({ entries: [{ id: "m1", text: "Zoë prefers ✓ short notes" }] }));
    await source.put("odd/key with spaces%2F.json", JSON.stringify({ ok: true }));
    await source.put("a_b/100%.json", JSON.stringify({ wild: "cards" }));
    await source.putBytes("computer/bot-computer/archives/1.tgz", new Uint8Array([0x1f, 0x8b, 0, 255, 254, 7]));

    const first = await archive(source);
    const onPostgres = await pg();
    const imported = await importFrom(onPostgres, Readable.from(first));
    expect(imported.written).toBe(5);
    expect(await onPostgres.list("")).toEqual(await source.list(""));

    const second = await archive(onPostgres);
    expect(body(second)).toEqual(body(first));

    const back = fileKv(dir("back"));
    await importFrom(back, Readable.from(second));
    expect(body(await archive(back))).toEqual(body(first));
    expect(await back.getBytes("computer/bot-computer/archives/1.tgz")).toEqual(new Uint8Array([0x1f, 0x8b, 0, 255, 254, 7]));
  });

  it("keeps a plain-text document a document, where get() can find it", async () => {
    const source = fileKv(dir("text-source"));
    await source.put("index/open.built", "2026-12-02T03:32:04.233Z");
    const onPostgres = await pg();
    await importFrom(onPostgres, Readable.from(await archive(source)));
    expect((await onPostgres.get("index/open.built"))?.value).toBe("2026-12-02T03:32:04.233Z");
  });
});
