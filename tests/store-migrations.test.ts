import { afterEach, describe, expect, it } from "vitest";

import { migrate, MIGRATIONS } from "../agent/lib/store/migrations";
import { openSql, type Sql } from "../agent/lib/store/sql";

let open: Sql[] = [];
const fresh = async () => {
  const sql = await openSql({ driver: "pglite", dir: null });
  open.push(sql);
  return sql;
};
afterEach(async () => {
  await Promise.all(open.map((sql) => sql.close()));
  open = [];
});

describe("Postgres store migrations", () => {
  it("apply once; a second run is a no-op", async () => {
    const sql = await fresh();
    expect(await migrate(sql)).toEqual(MIGRATIONS.map((m) => m.id));
    expect(await migrate(sql)).toEqual([]);
    expect(await sql.query<{ id: number }>("select id from schema_migrations order by id")).toEqual(MIGRATIONS.map((m) => ({ id: m.id })));
  });

  it("apply each migration once when two runners start together", async () => {
    const sql = await fresh();
    const [a, b] = await Promise.all([migrate(sql), migrate(sql)]);
    expect([...a, ...b].sort()).toEqual(MIGRATIONS.map((m) => m.id));
  });

  it("apply only the new ones, in order, and roll back a failing one whole", async () => {
    const sql = await fresh();
    await migrate(sql);
    const later = [...MIGRATIONS, { id: 1001, statements: ["create table c (n int)"] }, { id: 1000, statements: ["create table b (n int)"] }];
    expect(await migrate(sql, later)).toEqual([1000, 1001]);
    const broken = [...later, { id: 1002, statements: ["create table d (n int)", "this is not sql"] }];
    await expect(migrate(sql, broken)).rejects.toThrow();
    expect(await sql.query("select 1 from information_schema.tables where table_name = 'd'")).toEqual([]);
    expect(await migrate(sql, later)).toEqual([]);
  });

  it("create the kv table the store writes", async () => {
    const sql = await fresh();
    await migrate(sql);
    await sql.query("insert into kv (key, value, version) values ($1, $2, nextval('kv_version'))", ["a/b.json", "{}"]);
    expect(await sql.query("select key, value, version::text as version from kv")).toEqual([{ key: "a/b.json", value: "{}", version: "1" }]);
  });
});
