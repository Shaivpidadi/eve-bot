import { describe, expect, it } from "vitest";

import { openSql, sqlConfig } from "../agent/lib/store/sql";

describe("where the Postgres store lives", () => {
  it("is a Postgres server when BOT_POSTGRES_URL is set, migrating over the unpooled URL when given", () => {
    expect(sqlConfig({ BOT_POSTGRES_URL: "postgres://pooled/db" })).toEqual({ driver: "postgres", url: "postgres://pooled/db", migrateUrl: "postgres://pooled/db" });
    expect(sqlConfig({ BOT_POSTGRES_URL: " postgres://pooled/db ", BOT_POSTGRES_URL_UNPOOLED: "postgres://direct/db" })).toEqual({
      driver: "postgres",
      url: "postgres://pooled/db",
      migrateUrl: "postgres://direct/db",
    });
  });

  it("is PGlite otherwise: a named directory, memory, or pglite/ under the data directory", () => {
    expect(sqlConfig({ BOT_PGLITE_DIR: "/srv/bot/db" })).toEqual({ driver: "pglite", dir: "/srv/bot/db" });
    expect(sqlConfig({ BOT_PGLITE_DIR: "memory://" })).toEqual({ driver: "pglite", dir: null });
    expect(sqlConfig({ BOT_DATA_DIR: "/app/.data" })).toEqual({ driver: "pglite", dir: "/app/.data/pglite" });
    expect(sqlConfig({})).toEqual({ driver: "pglite", dir: ".data/pglite" });
  });

  it("treats an empty variable as unset", () => {
    expect(sqlConfig({ BOT_POSTGRES_URL: "", BOT_PGLITE_DIR: " " })).toEqual({ driver: "pglite", dir: ".data/pglite" });
  });
});

describe("a PGlite connection", () => {
  it("runs parameterised queries and commits or rolls back transactions", async () => {
    const sql = await openSql({ driver: "pglite", dir: null });
    try {
      await sql.query("create table t (n int)");
      await sql.transaction(async (tx) => {
        await tx.query("insert into t values ($1)", [1]);
      });
      await expect(
        sql.transaction(async (tx) => {
          await tx.query("insert into t values ($1)", [2]);
          throw new Error("abandon");
        }),
      ).rejects.toThrow("abandon");
      expect(await sql.query<{ n: number }>("select n from t order by n")).toEqual([{ n: 1 }]);
      await expect(sql.transaction(async (tx) => tx.transaction(async () => 1))).rejects.toThrow("do not nest");
    } finally {
      await sql.close();
    }
  });
});
