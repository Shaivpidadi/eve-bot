# 0003 — State store: add Postgres as an opt-in transactional store

- Status: accepted (Dec 2026, plan S7)
- Scope: the documents in `agent/lib/store` (team, jobs, memory, approvals,
  settings). Binary objects (computer backups, rewind archives) are out of
  scope and stay on Blob or disk. eve's Workflow state is
  [0002](0002-workflow-world.md).
- Answers: [0001](0001-state-store.md), "Triggers to adopt a transactional
  adapter".

## Context

0001 kept single-document compare-and-set on Blob and disk, and named when to
add a transactional adapter behind the same `Kv` / `updateDoc` surface plus a
`transaction()` helper. Two of its triggers now hold for the deployments the
update plan targets:

- **Several workers on one self-hosted store.** The disk store serialises
  writes per key inside one process only; two standalone server processes on
  one `.data/` lose that guarantee. A Postgres server gives every process the
  same locks.
- **Atomic multi-record writes.** Cross-record changes (action and job,
  delivery and outbox) are ordered writes with reconciliation today (0001,
  rule 5). Postgres can commit them together.

The third trigger, `updateDoc` exhausting its retries under normal load, is
not yet measured: `BOT_STORE_STATS=1` (R2.9) now counts conflicts per kind of
document, and a day of a busy Blob workspace should be read before Postgres
becomes anyone's default.

## Decision

1. `BOT_STORE=postgres` selects a Postgres store: a server
   (`BOT_POSTGRES_URL`; Neon, Supabase, or the compose `postgres` profile) or
   PGlite in the server process (default `.data/pglite`). Nothing else selects
   it: a database URL in the environment, there for another purpose, never
   moves a deployment off Blob or disk.
2. Documents only, in one `kv` table (key, value, version from one sequence).
   Binary objects stay on Blob (Vercel) or disk: archives of tens to hundreds
   of MB do not belong in rows, nor in PGlite's WASM heap. `list` and
   `getBytes` see one key space, so export and import move everything.
3. On Postgres, `updateDoc` is one transaction under
   `pg_advisory_xact_lock(hashtext(key))`: no retries, and the lock holds for
   a key that does not exist yet. `transaction()` commits several writes
   together, and throws on stores without transactions.
4. Pooled URLs work (no prepared statements); migrations use
   `BOT_POSTGRES_URL_UNPOOLED` when set, under a transaction-scoped advisory
   lock. PGlite is refused on Vercel and kept out of its build.
5. Blob and disk stay the defaults for this release. Revisit after one release
   with no store bugs and the R2.9 numbers in hand.

## Not answered

0001's fourth trigger, **indexed queries** (board, audit, budgets beyond
prefix listing), is not answered by this store: one `kv` table gives prefix
scans and transactions, not indexes on job, action or budget fields. That is
follow-up work (plan S8): JSONB expression indexes or relational tables for
those three, scoped from what turns out slow.

## Consequences

- A standalone server can run several processes on one store, and Postgres
  callers can use `transaction()`; callers that must also run on Blob or disk
  keep ordered writes.
- Moving a workspace is `npm run export`, `BOT_STORE=postgres`,
  `npm run import` (rehearsed from disk into Postgres; it found and fixed a
  plain-text document being moved as binary).
- CI runs the store's tests on PGlite and on a Postgres 17 service.
