import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { fileKv } from "../agent/lib/store/fs";
import { lockedUpdate } from "../agent/lib/store/index";
import { migrate } from "../agent/lib/store/migrations";
import { postgresKv } from "../agent/lib/store/postgres";
import { openSql, type Sql, type SqlConfig } from "../agent/lib/store/sql";
import { kvContract } from "./kv-contract";

/**
 * updateDoc and transaction() on the Postgres store (plan S3). PGlite always;
 * a real server too when BOT_TEST_PG_URL is set (CI runs one, S6.3), where two
 * connections stand for two server processes racing for real.
 */
const opened: Sql[] = [];
afterAll(() => Promise.all(opened.map((sql) => sql.close())));
const bytes = () => fileKv(mkdtempSync(join(tmpdir(), "kv-tx-bytes-")));

async function connect(config: SqlConfig): Promise<Sql> {
  const sql = await openSql(config);
  opened.push(sql);
  await migrate(sql);
  return sql;
}

const PG_URL = process.env.BOT_TEST_PG_URL?.trim() || null;
const homes: [string, () => Promise<[Sql, Sql]>][] = [
  [
    "PGlite",
    async () => {
      const sql = await connect({ driver: "pglite", dir: null });
      return [sql, sql];
    },
  ],
];
if (PG_URL !== null) {
  const config: SqlConfig = { driver: "postgres", url: PG_URL, migrateUrl: PG_URL };
  homes.push([
    "Postgres",
    async () => {
      const [a, b] = [await connect(config), await connect(config)];
      await a.query("truncate kv");
      return [a, b];
    },
  ]);
  kvContract("postgres (server)", async () => {
    const [sql] = await homes[1]![1]();
    return postgresKv(sql, bytes());
  });
}

describe.each(homes)("transactions on %s", (_name, pair) => {
  it("lose no increments across two stores, on a new key and an existing one", async () => {
    const [a, b] = await pair();
    const stores = [postgresKv(a, bytes()), postgresKv(b, bytes())];
    const bump = (n: number | null) => (n ?? 0) + 1;
    await Promise.all(Array.from({ length: 50 }, (_, i) => lockedUpdate<number>(stores[i % 2]!, "count/new.json", bump)));
    expect(JSON.parse((await stores[0]!.get("count/new.json"))!.value)).toBe(50);
    await Promise.all(Array.from({ length: 50 }, (_, i) => lockedUpdate<number>(stores[i % 2]!, "count/new.json", bump)));
    expect(JSON.parse((await stores[1]!.get("count/new.json"))!.value)).toBe(100);
  });

  it("writes nothing when mutate abandons", async () => {
    const [a] = await pair();
    const kv = postgresKv(a, bytes());
    expect(await lockedUpdate<number>(kv, "count/none.json", () => null)).toBeNull();
    expect(await kv.get("count/none.json")).toBeNull();
  });

  it("commits every write together, or none when the work throws", async () => {
    const [a] = await pair();
    const kv = postgresKv(a, bytes());
    await kv.transaction(async (tx) => {
      await tx.put("t/one.json", "1");
      await tx.put("t/two.json", "2");
    });
    await expect(
      kv.transaction(async (tx) => {
        await tx.put("t/one.json", "10");
        throw new Error("crash after the first write");
      }),
    ).rejects.toThrow("crash");
    expect((await kv.get("t/one.json"))?.value).toBe("1");
    expect((await kv.get("t/two.json"))?.value).toBe("2");
  });
});

describe("transaction() on other stores", () => {
  it("refuses, rather than run without atomicity", async () => {
    vi.resetModules();
    vi.stubEnv("BOT_STORE", "memory");
    const { transaction } = await import("../agent/lib/store/index");
    await expect(transaction(async () => 1)).rejects.toThrow("needs the Postgres store; this one is memory");
  });
});
