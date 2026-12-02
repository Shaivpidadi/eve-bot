# eve-bot: end-to-end implementation and test plan

Dec 1, 2026. Expands the six-track update plan (R, S, T, V, M, G; source:
"eve-bot Update Plan.md", Dec 1, 2026) into tracks, milestones, tasks and
commits, each with the test that proves it. It builds on the backlog
([backlog.md](backlog.md)): the `Hands` interface (D3.1), computer kinds
(D3.2), export and import (D2.1), and decisions
[0001](../decisions/0001-state-store.md) and
[0002](../decisions/0002-workflow-world.md).

## 0. How work lands

### 0.1 Task IDs, four levels deep

```
Track      S                       Postgres state store
Milestone  S2                      the adapter
Task       S2.3                    put() with expectedVersion
Commit     S2.3.a, S2.3.b          ≤ 200 changed lines each, own test, green gate
```

A commit ID goes in the commit body (`Plan: S2.3.a`) so `git log --grep`
finds it. A task is done when all its commits are on `main`; a milestone
when its exit test passes on a deployment; a track when its E2E row in §9
passes in every home it claims.

### 0.2 Branches and pull requests

- One branch per milestone: `feat/s2-postgres-adapter`, `fix/r2-…`, `docs/…`.
  Never commit to `main`.
- One pull request per milestone; it lands only after the PR gate (0.4).
- No `Co-Authored-By` or other attribution trailers in commits or PRs.
- Conventional Commits subjects (`feat(store): …`, `test(auth): …`), as
  [../development.md](../development.md) already asks.

### 0.3 The commit gate (every commit, before the next one starts)

| Step | Command | Must show |
|---|---|---|
| Size | `git diff --cached --numstat` summed | under 200 added + removed lines; `package-lock.json` excluded but named in the body |
| Install matches lock | `npm ci` when `package-lock.json` changed or a test fails oddly | see 0.5 |
| Targeted tests | `npx vitest run tests/<area>*.test.ts` | the new test fails before the change, passes after |
| Full unit suite | `npm test` | 100% of files pass (baseline: 100 files, 841 passed, 1 skipped) |
| Types | `npm run typecheck` | no errors |
| Build | `BOT_SKIP_SANDBOX_PREWARM=1 npm run build` | when the commit touches `next.config.ts`, routes, `agent/agent.ts`, or a dependency |

A commit that cannot be tested on its own (a type, a constant) is folded into
the commit that first uses it. Test-first where the behaviour is new: the
test lands in the same commit as the code, never after.

A change too big for 200 lines is split along seams that each stay green:
interface, then implementation behind a flag that is off, then the switch.
Pure functions land first with their tests; wiring into a large module
(`agent/channels/ops.ts`) lands after, as a small diff. Recorded fixtures
(audio clips, Telegram updates, CLI event streams) go in their own commit
before the test that reads them. The cap stays at 200 and counts tests: a
commit that cannot meet it with a real test is split, not given a thinner
test.

### 0.4 The PR gate (before merging a milestone)

1. Every commit in the branch passed 0.3 (CI re-runs tests, types and build).
2. `npm run qa` against a local dev server, plus the track's new QA checks
   (`QA_ONLY=<track>`).
3. When the milestone touches a home it claims (Vercel, standalone), the same
   QA run against a preview deployment of that home. Unattended Vercel spend
   stays under the $15 testing cap.
4. A short PR body: what changed, the commit IDs, the QA output, and anything
   skipped and why.
5. Rebase on `main`, re-run 0.3 on the tip, merge. Never move to the next
   milestone of a track with the previous one unmerged.

### 0.5 Baseline found during this review

- `main` at `d6da34c` (0.8.0) passes 100/100 test files and `typecheck`
  after `npm ci`.
- Before that, the working copy failed 49 files (236 tests) and `typecheck`:
  `node_modules` held eve 0.82.0 while the lock pins 0.86.0 (`"./events" is
  not exported`). Nothing told the developer. R2.1 adds that check.

## 1. Order and dependencies

```
R  review ──► seeds fix items into every track below
0  gate tooling (lands first, inside R1)
S  Postgres store ──► S5 Postgres Workflow world (eve upgrade E is done: unblocked)
T  service auth ──────────────┐
V  voice (independent)        │
M  Mac companion ◄────────────┘ pairs and calls in with T's tokens; changes go through approvals
G  engines (independent, small)
```

| Track | Depends on | Can run in parallel with | Size |
|---|---|---|---|
| R | none | none (first week) | 1 week |
| S | R1 | T, V, G | 2–3 weeks |
| T | R1 | S, V, G | 1 week |
| V | R1 | S, T, G | 1–2 weeks |
| M | T3 (tokens), S optional | V, G | 3–4 weeks |
| G | R1 | everything | 3–4 days |

The update plan's note that S5 waits for "the eve upgrade (track E)" is
already satisfied: track E landed 14 Oct 2026 and `eve` is at 0.86.0.

## 2. Track R: architecture review

Goal: know what was built in a hurry before building on it, and make the
gate in 0.3 one command.

### R1. Gate tooling (lands first; every later commit uses it)

- **R1.1 `npm run gate`** (`scripts/gate.mjs`, new)
  - R1.1.a Count staged lines (lockfile excluded), fail at 200; unit test
    for the counter in `tests/gate.test.ts` with fixture numstat output.
  - R1.1.b Run related vitest files, then `npm test`, then `typecheck`;
    `--build` adds the build. Exit non-zero on the first failure.
- **R1.2 Install-matches-lock check**
  - R1.2.a `tests/deps-lock.test.ts`: for every direct dependency and
    devDependency in `package.json`, compare `node_modules/<pkg>/package.json`
    with `package-lock.json`'s `packages["node_modules/<pkg>"].version`; fail
    listing every stale package and "run npm ci". Optional dependencies that
    are absent are skipped. Proof: the test fails with eve 0.82.0 installed
    and passes after `npm ci`.

Exit: `npm run gate` on a clean tree prints all green; on a 250-line staged
diff it refuses.

### R2. The walk (one doc commit per area, findings only)

Write `docs/research/architecture-review.md` (new), one section per area,
each with: how it works today (file:line), what breaks under load or
failure, and a test that would prove it.

| Task | Area | Start from | Questions to answer |
|---|---|---|---|
| R2.1 | HQ | `agent/agent.ts`, `agent/instructions.md` | What HQ owns vs what it delegates; what happens if HQ's turn dies mid-dispatch |
| R2.2 | Job queue | `agent/lib/jobs.ts` (1,108 lines), `agent/lib/worker.ts` | Claim, lease, fence; every unconditional `writeDoc` on shared records |
| R2.3 | Dispatch | `agent/lib/dispatch.ts`, `agent/lib/routing.ts` | Double dispatch on overlapping ticks; what the watchdog trusts |
| R2.4 | Engines | `agent/lib/engines/` | Per-engine cancel, spend and crash paths; what a new engine must implement (feeds G) |
| R2.5 | Team computer | `agent/lib/hands/`, `agent/lib/computer/runtime.ts` | Which callers bypass `Hands`; what a non-Linux kind breaks (feeds M) |
| R2.6 | Connectors | `agent/lib/connectors.ts`, `agent/lib/connector-gate.ts` | Secret handling, OAuth refresh races, read vs write classification |
| R2.7 | Approvals | `agent/lib/actions.ts` | Every transition has a test; `delivery_unknown` is reachable and visible |
| R2.8 | Console API | `agent/channels/ops.ts` (1,948 lines), `agent/lib/access.ts` | Route-by-route auth check; tokens are read once at module load (feeds T) |
| R2.9 | Store | `agent/lib/store/` | Measure `updateDoc` retries and conflicts under load (0001's third trigger; feeds S7) |

Each R2 task is one docs commit plus, where the question needs a number,
one test or script commit (for R2.9: a conflict counter in `updateDoc`
behind `BOT_STORE_STATS=1`, and `tests/store-stats.test.ts`).

Already seen while writing this plan, to verify in R2:

1. A stale install fails 236 tests with no hint (R1.2).
2. `agent/channels/ops.ts` is one 1,948-line module for every console route.
3. Console tokens are long-lived env secrets mapped once at start; rotating
   one needs a redeploy (T).
4. `store()` picks Blob whenever `VERCEL=1`; a new driver must not change
   what an existing deployment picks without an explicit opt-in (S4).
5. `HandsKindId` is only `"linux"`, and `Capabilities.shell` is all or
   nothing; a Mac needs an allowlisted shell (M3).
6. Telegram handles text only (V3).

### R3. Rank and file

- **R3.1** Score each finding: severity (data loss, security, wrong answer,
  annoyance) × likelihood × cost. One table in the review doc.
- **R3.2** The top items become backlog entries (`docs/plan/backlog.md`,
  new section "R. Review fixes") with size and done-criteria in the
  backlog's own style; anything that blocks S, T, V, M or G is linked from
  that track's first milestone here.

Exit: the review doc is merged, the backlog has the ranked items, and every
fix that blocks a track is scheduled before that track starts.

## 3. Track S: state store on Postgres

Goal: one schema and one set of migrations on Vercel (Neon or Supabase) and
standalone (Docker Postgres or PGlite), behind the existing `Kv` /
`updateDoc` surface (`agent/lib/store/kv.ts`, `agent/lib/store/index.ts`),
plus `transaction()`.

### S1. One contract test for every driver (before any new driver)

- **S1.1** `tests/kv-contract.ts` (new): `kvContract(name, makeKv)` with
  every promise `kv.ts` makes: create-only (`expectedVersion: null`),
  matching and stale versions, unconditional put, delete, prefix `list`
  (including `%` and `_` in keys), `putBytes` / `getBytes`, unicode, 1 MB
  values, and `getBytes` on a **document** key returning its JSON as UTF-8:
  `exportTo` (`agent/lib/store/transfer.ts:95`) reads every key that way,
  so a driver that answers `null` there drops every document from an
  export without an error.
  - S1.1.a The suite plus `tests/kv-contract-memory.test.ts`.
  - S1.1.b Run it for fs and the Blob fake (`tests/blob-fake.ts`); fix or
    document any driver difference it finds.
- **S1.2** `updateDoc` contract: 20 concurrent increments on one key end at
  20; `mutate` returning `null` writes nothing; retries exhaust with a
  throw, never a silent success.

### S2. The adapter (`agent/lib/store/postgres.ts`, new; off unless chosen)

Postgres holds **documents only**. Binary objects stay where they are
today: full computer backups (`agent/lib/computer-backup.ts:346`) and
rewind generations (`agent/lib/generations.ts:76`) are archives of tens to
hundreds of MB, which Blob uploads in 50 MB parts (`agent/lib/store/blob.ts:40`)
and which do not belong in Neon rows or in PGlite's WASM heap. The Postgres
`Kv` is a composite: `get/put/delete/list` on documents go to Postgres;
`putBytes/getBytes` go to a bytes backend (Blob on Vercel, `BOT_DATA_DIR` on
disk standalone); `getBytes` on a document key returns the document's UTF-8;
`list` merges both, sorted and de-duplicated, so export sees every key.

Schema (migration 001):

```sql
create table kv (
  key        text primary key,
  value      text not null,   -- JSON documents
  version    bigint not null, -- opaque to callers, returned as text
  updated_at timestamptz not null default now()
);
create index kv_key_prefix on kv (key text_pattern_ops);
create table schema_migrations (id int primary key, applied_at timestamptz not null default now());
```

- **S2.1 Connection** (`postgres` driver for a URL; `@electric-sql/pglite`
  for a directory or memory). Both behind one `Sql` function type so the
  adapter is written once.
  - S2.1.a Driver choice from `BOT_POSTGRES_URL` / `BOT_PGLITE_DIR`; unit test
    on the parser.
  - S2.1.b Pooled URLs (Neon's default goes through PgBouncer in
    transaction mode): the `postgres` client is created with
    `prepare: false`, and nothing relies on session state between queries.
  - S2.1.c Bundling: `agent/lib/store/index.ts` imports every driver
    statically today. The Postgres and PGlite drivers are loaded with
    `await import()` only when selected, and PGlite (WASM and data files) is
    kept out of the Vercel build (`externalDependencies`, as
    `agent/agent.ts:83` does for durable-harness). Check: `npm run build`
    output size with the store off is unchanged (±1%).
- **S2.2 Migrations**: embedded as a TypeScript array (eve loads every
  module under `agent/`, so no loose `.sql` files there). Each run is one
  transaction that takes `pg_advisory_xact_lock` (released at commit, so it
  survives transaction pooling), against the unpooled URL when one is set
  (`BOT_POSTGRES_URL_UNPOOLED`, from Neon's `DATABASE_URL_UNPOOLED`).
  - S2.2.a Runner + test: applying twice is a no-op; two runners at once
    apply each migration once.
- **S2.3 `get` / `put`**
  - S2.3.a `put` with `undefined` → upsert, version + 1.
  - S2.3.b `null` → `insert … on conflict do nothing`, zero rows →
    `KvConflictError`; a version → `update … where version = $v`, zero rows
    → `KvConflictError`.
- **S2.4 `delete`, `list(prefix)`** with `like $1 escape '\'` and the prefix
  escaped; the composite bytes path and the merged `list`.
- **S2.5** Run `kvContract` against PGlite in-process (no Docker in
  `npm test`, as `vitest.config.ts` promises). A Docker Postgres run of the
  same suite sits behind `BOT_TEST_PG_URL` and runs in CI as a service
  container (S6.3).

### S3. `transaction()` and `updateDoc` on Postgres

- **S3.1** `transaction(fn)` in `agent/lib/store/index.ts`: on Postgres one
  SQL transaction with a transaction-bound `Kv`; on other drivers it throws
  "needs the Postgres store", so no caller quietly loses atomicity.
- **S3.2** `updateDoc` on Postgres: one transaction that first takes
  `pg_advisory_xact_lock(hashtext(key))`, then reads and writes. `select …
  for update` alone is not enough: it locks nothing when the row does not
  exist yet, so two first writers race on the insert. Same signature, same
  `null` semantics.
  - S3.2.a Test: 50 concurrent `updateDoc` across two `Kv` instances (two
    "processes" on one PGlite) lose no increments and retry zero times, both
    on an existing key and on a key that does not exist yet.
- **S3.3** First real caller: action + job journal in one transaction
  (0001 rule 5 becomes atomic on Postgres; ordered writes stay as the
  fallback elsewhere). Test: a thrown error after the first write leaves
  neither.

### S4. Choosing it, safely

- **S4.1** `BOT_STORE=postgres` selects it. Nothing else does in this
  release: a Vercel project that already has `DATABASE_URL` for something
  else must keep Blob. Test in `tests/store.test.ts` for every combination
  of `BOT_STORE`, `VERCEL`, Blob and Postgres variables.
- **S4.2** Settings entry in `agent/lib/settings/registry.ts` (area
  "Storage", scope deployment, sensitive URL), and `npm run setup` asks.
- **S4.3** Health: `agent/lib/health.ts` reports the driver, migration
  level and round-trip time; the console shows it.

### S5. Both homes

- **S5.1 Vercel**: Neon from the Marketplace; pooled URL; document in
  `docs/configuration.md`. Exit test: QA suite on a preview with
  `BOT_STORE=postgres`.
- **S5.2 Standalone**: `postgres` profile in `docker-compose.yml`
  (`postgres:17`, volume, healthcheck). The `bot` service sets `BOT_STORE: fs`
  in `environment:`, which beats `.env`; change it to `${BOT_STORE:-fs}`
  first, with a test that the rendered config (`docker compose config`)
  honours `.env`. Then `BOT_STORE=postgres` +
  `BOT_POSTGRES_URL=postgres://…@postgres:5432/bot`. PGlite as the no-Docker
  default for `npm run dev` (open question 1, recommendation in §8).
- **S5.3 Postgres Workflow world** (decision 0002, now unblocked):
  `@workflow/world-postgres` as an `optionalDependencies` entry pinned to
  eve's `@workflow/*` line; the same compose profile; `npm run setup` and
  `npm run reset` support. Test: the shared-world hop from
  `docs/research/shared-world.md` as a QA check (`qa/checks/world.mjs`, new).

### S6. Moving existing workspaces

- **S6.1** `npm run export` from Blob or fs, `npm run import` into Postgres
  (`agent/lib/store/transfer.ts` is driver-agnostic; verify). Test:
  round-trip fs → PGlite → fs gives byte-identical documents and bytes.
- **S6.2** Rehearsal on a copy: export a real workspace, import into a
  scratch database, run `npm run qa`, compare job/bot/memory counts.
- **S6.3** CI: a `postgres` service container job running the contract
  suite with `BOT_TEST_PG_URL`.

### S7. Decision 0003

- **S7.1** `docs/decisions/0003-postgres-state.md`: which 0001 triggers it
  answers (multiple workers on one self-hosted store; atomic multi-record
  writes through `transaction()`), with R2.9's retry numbers as evidence, and
  when Postgres becomes the default (after one release with no store bugs).
  It does **not** answer the indexed-queries trigger: one `kv` table gives
  prefix scans and transactions, not indexes on job, audit or budget fields.
  The decision names that as the follow-up (S8).

### S8. Indexed queries (follow-up, not in this plan's release)

- Generated columns or JSONB expression indexes on `kv` for the board (job
  state, Bot, updated time), audit (action state, time) and budgets, or
  relational tables for those three; scoped once S has run on real
  deployments and R2.9 shows which listings are slow.

Exit for S: §9 rows S-1 to S-6 pass on Vercel + Neon and on Docker
standalone; Blob and fs deployments that did not opt in behave as before.

## 4. Track T: service auth

Goal: a client of the HTTP API (`docs/http.md`) holds a token that reaches
one workspace and dies in minutes; the signing key rotates without signing
out the console. The console's own sign-in (`bot_console` cookie in
`agent/lib/access.ts`) is untouched by this track.

### T1. Clients and their secrets

- **T1.1** A client record per workspace: `auth/clients/<workspaceId>/<id>.json`
  (the workspace as a path segment, so `inWorkspace` in
  `agent/lib/store/transfer.ts:57` carries clients with a one-workspace
  export) with a
  name, the scopes it may ask for, a hashed secret (sha256, compared in
  constant time as `tokenMatch` already does), created and last-used
  times, and `disabled`.
  - T1.1.a Record type + create/disable functions in `agent/lib/service-auth.ts`
    (new), tests in `tests/service-auth.test.ts` (new).
  - T1.1.b `isSecretKey` (`agent/lib/store/transfer.ts:54`) gains `^auth/`,
    so an export with `secrets: false` carries neither signing keys nor
    client secret hashes. Test in `tests/transfer.test.ts`.
- **T1.2** Owner-only routes in `agent/channels/ops.ts`:
  `POST /bot/v1/auth/clients` (returns the secret once),
  `GET` (no secrets), `DELETE /bot/v1/auth/clients/:id`.
  - T1.2.a Routes + tests: a tenant token gets 403; the secret never appears
    in `GET` or in logs.
- **T1.3** Console: Settings → API clients (list, create with copy-once
  secret, disable).

### T2. Signing keys

- **T2.1** Keys in the store at `auth/keys.json`: `{ kid, secret (sealed with
  agent/lib/seal.ts), createdAt, state: active | verifying | retired }`. One
  `active`; previous ones stay `verifying` for the longest token lifetime +
  skew, then `retired`.
  - T2.1.a First key made on first use (`createDoc`, so two instances agree).
- **T2.3 Threat model**: `agent/lib/seal.ts` derives its AES key from
  `computerKey()`, which lives in the same store; anyone who can read the
  store can unseal `auth/keys.json` and mint tokens (true of connector
  secrets today). Optional `BOT_AUTH_SECRET`: when set, signing keys are
  sealed with a key derived from it instead, under their own label only
  (connectors keep their current sealing; nothing existing needs
  re-sealing). Documented in T4.1 either way.
  - T2.3.a Tests: with the variable, a store copy alone cannot verify or
    mint; without it, behaviour is as above.
- **T2.2 Rotate**: `POST /bot/v1/auth/keys/rotate` (owner) makes a new
  `active`, demotes the old to `verifying`; an `updateDoc` with the guard
  "exactly one active".
  - T2.2.a Test: tokens signed before rotation verify until they expire;
    after `retired` they fail; the console cookie keeps working throughout.

### T3. Tokens

- **T3.1 Exchange**: `POST /bot/v1/auth/token` with client id + secret →
  JWT (HS256 via `jose`, already a dependency): `iss` deployment, `aud`
  `bot/v1`, `sub` client id, `ws` workspace, `scope`, `iat`, `exp` (default
  5 min, max 15), `jti`, header `kid`. The response also carries
  `expires_in` (seconds): clients refresh from that, never from comparing
  `exp` with their own clock, since only the hub mints and verifies.
  - T3.1.a Mint + verify functions, pure, with fixed clocks in tests.
  - T3.1.b The route. Rate limiting never writes the store for a caller
    that has not proved anything: an in-memory per-IP and per-client-id
    limiter first (per instance; good enough to stop spam), then the client
    record is read, and a store counter (10 tokens/min) is touched only for
    a client that exists. Test: 1,000 requests with unknown ids cause zero
    store writes.
- **T3.2 Gate**: `agent/lib/access.ts` accepts `Bearer <jwt>` next to console
  tokens. A verified token yields `Access { workspaceId: ws, owner: false }`
  and its scopes; anything else is 401 with no hint which part failed.
  - T3.2.a Fix first, as its own commit: today `authenticate()`
    (`agent/lib/access.ts:184`) falls through to Vercel Authentication and
    then to open access when a presented token does not match, so a forged
    or expired Bearer would pass on a protected host or a local dev server.
    An `Authorization: Bearer` header that is present and invalid now
    answers 401 at once. The cookie keeps today's behaviour (a stale
    `bot_console` cookie on a Vercel-protected host still goes through
    Vercel Authentication). Tests for both, on all three homes' settings.
  - T3.2.b Tests: expired, wrong `aud`, wrong `kid`, `alg: none`, tampered
    payload, a `ws` that is not the client's, a disabled client (checked on
    each request; cached at most 30 s), 30 s skew between hub instances.
- **T3.3 Scopes**: `rooms:write`, `rooms:read`, `jobs:write`, `team:read`,
  `connectors:write`, `hands:mac` (for M). The table lives in its own module
  (`agent/lib/route-scopes.ts`, new: method + path pattern → scope) and is
  enforced in one place where `ops.ts` authenticates, so `ops.ts` (1,948
  lines) changes by a few lines, not per route. A test walks every route
  `ops.ts` registers and fails if one has no scope; the table can land in
  several commits by route group, each with its slice of the test.

### T4. Docs and QA

- **T4.1** `docs/http.md`: getting a token, refreshing from `expires_in`,
  rotating, revoking. `docs/safety.md`: what a leaked token reaches, and
  that store read access equals minting power unless `BOT_AUTH_SECRET` is
  set (T2.3).
- **T4.2** `qa/checks/auth.mjs` (new): create client → token → call →
  rotate → old token still works → disable client → 401; and a token for
  workspace `qa` cannot read `default`.

Exit for T: §9 rows T-1 to T-4 pass on a Vercel preview and on standalone.

## 5. Track V: voice

Goal: speech to text and text to speech behind one interface, local or
hosted, chosen in Settings; voice notes in Telegram; push-to-talk in the
console.

### V1. The interface (`agent/lib/speech/`, new)

```ts
interface Speech {
  readonly name: string;
  transcribe(audio: Uint8Array, mime: string, opts?: { language?: string }): Promise<{ text: string; seconds: number }>;
  speak(text: string, opts?: { voice?: string; format?: "ogg" | "mp3" }): Promise<{ audio: Uint8Array; mime: string }>;
}
```

- **V1.1** Types, limits (2 min of audio, 10 MB, 4,000 characters to speak)
  and a fake provider for tests.
- **V1.2** One OpenAI-compatible adapter (`/audio/transcriptions`,
  `/audio/speech`) with a base URL and key: hosted (OpenAI) and local (any
  server that speaks the same API, such as a whisper.cpp or Speaches
  container) are the same code. Check the AI SDK's current transcription
  and speech helpers first and use them if they cover both.
  - V1.2.a Request building + response parsing, tested against recorded
    fixtures with `fetch` stubbed.
  - V1.2.b Errors: 401, 413, 429, timeout → plain sentences, no retries on 4xx.
- **V1.3** Settings (`agent/lib/settings/registry.ts`, area "Voice"):
  provider off / hosted / local, base URL, key (sensitive), voice name,
  "answer voice with voice". Off by default.
- **V1.4** Spend: each call recorded in the usage ledger
  (`agent/lib/usage.ts`) and counted against the budget
  (`agent/lib/budget.ts`), which is what `agent/lib/usage-report.ts` and the
  Bot's panel read. Not `agent/lib/pricing.ts`: that is model middleware for
  language-model tokens only.

### V2. Console push-to-talk

- **V2.1** Route `POST /bot/v1/rooms/:room/voice` (scope `rooms:write`):
  audio in (`audio/webm`, `audio/mp4`, `audio/ogg`), transcript out, then
  the same path as a typed message.
  - V2.1.a Tests: too long, an unlisted type, voice off → 400 with a
    sentence; each listed type accepted.
- **V2.2** Button in the composer (`MediaRecorder`). Pick the format with
  `MediaRecorder.isTypeSupported`: webm/opus where offered, `audio/mp4` on
  Safari, which does not record webm reliably. Manual pass on Chrome and
  Safari (desktop and iOS) in V-1. Hold to
  talk, release to send, shows the transcript before it goes; hidden when
  voice is off or the browser has no microphone permission.
- **V2.3** Optional playback of the reply (`speak`) with a stop control.

### V3. Telegram voice notes

Telegram is eve's `telegramChannel()` (`agent/channels/telegram.ts`);
polling (`agent/lib/telegram-poll.ts`) feeds updates into that same handler,
so voice is handled once, in the channel. Its `uploadPolicy` admits images,
PDFs and text today, not audio.

- **V3.0 Spike** (doc only): does `eve/channels/telegram` hand `onMessage` a
  voice note (and with `audio/ogg` added to `uploadPolicy`, its bytes)? Can
  `onMessage` replace the message text with a transcript for HQ? Can the
  outbound reply be intercepted to send it with `sendVoice`? Each "no"
  becomes either an upstream eve request or a narrower V3 (for example,
  transcripts in, text out).
- **V3.1** In the channel only: a `voice` message → its bytes (through eve,
  or `getFile` if the spike says so) → `transcribe` → handled as the text it
  says, with "🎙 transcript" shown back once.
  - V3.1.a Tests with a recorded Telegram update and the fake provider; a
    voice note from an unpaired chat is refused before any download.
- **V3.2** If V3.0 allows it: reply with `sendVoice` when the message came
  in as voice and the setting is on; text otherwise. Long answers stay text.

### V4. Docs and QA

- **V4.1** `docs/configuration.md` Voice section: hosted vs local, what
  audio leaves the machine in each.
- **V4.2** `qa/checks/voice.mjs` (new): a 3-second fixture clip through the
  console route returns non-empty text; skipped when voice is off.

Exit for V: §9 rows V-1 to V-3 pass with a hosted and with a local provider.

## 6. Track M: Mac hands (un-parks D3.3 and D3.4)

Goal: a small Mac companion runs agent-desktop and agent-browser natively,
connects **out** to eve-bot, and appears as a second computer kind. Every
change it makes on the Mac goes through the approval ledger. The shared team
computer stays as it is.

**Divergence from the update plan, on purpose.** The update plan has the
companion "connect out to eve-bot as an MCP connector". A connector is
something the hub calls, and a serverless hub on Vercel cannot reach a Mac
behind NAT or hold a socket to it. So the transport here is a store-backed
call queue the companion polls (M1); the tools keep MCP's shape (names, JSON
schemas, results as agent-desktop's MCP mode reports them), so a true MCP
connection can replace the transport later without changing the Bots'
tools. M1.0 records this as decision 0004.

### M0. Spikes (answer the open questions before code; one doc each)

- **M0.1** agent-desktop's MCP mode: list its tools; mark each read
  (screenshot, accessibility tree, window list) or change (click, type,
  launch, write file). If its MCP mode lacks a tool the companion needs,
  the companion wraps its CLI instead.
- **M0.2** A separate macOS user: can that user's GUI session be driven
  while the owner is logged in (fast user switching), and what TCC grants
  (Accessibility, Screen Recording) it needs. Expect WindowServer and Screen
  Recording to refuse a session that is not the active console session, so
  the spike tries the fallback in the same week: a macOS VM (Tart, on
  Virtualization.framework) signed in as the Bot user, or a dedicated Mac
  left on that user's session. The spike ends with one of the three chosen.
- **M0.3** Transport cost and latency on Hobby: an idle companion polling
  all day must not cost a day of function time. Measure, over 24 h idle and
  1 h busy: function GB-hours, invocations, store reads, and call latency,
  for (a) a 25 s held long-poll and (b) adaptive polling: a short request
  every 10 s while idle, held polls only while a call is pending or a Bot
  used the Mac in the last 2 minutes. Also the hub's read per poll: one
  small `mac/pending/<workspace>` index doc, never a `list`. Pick the
  cheaper design that keeps busy latency under 2 s; the numbers go in 0004.

### M1. Transport: calls through the store, companion polls

- **M1.0** `docs/decisions/0004-mac-transport.md`: why a polled call queue
  instead of an MCP connector, M0.3's numbers, and when to revisit.

```
Bot tool ─► hub writes mac/calls/<id> (createDoc) ─► companion long-polls
          ◄─ hub waits on the doc (timeout) ◄── companion posts result (updateDoc)
```

- **M1.1** Call record: `{ id, tool, args, state: queued | claimed | done |
  failed | expired, actionId?, result?, claimedAt, deadline }`, with
  single-claim by CAS (same shape as a job claim).
  - M1.1.a Record + transitions, `tests/mac-calls.test.ts` (new): double claim
    refused; an expired call is never run; a result after expiry is dropped.
- **M1.2** Routes (scope `hands:mac`, T3 tokens only): `GET
  /bot/v1/hands/mac/poll` (held or short, per M0.3), `POST
  /bot/v1/hands/mac/calls/:id/result`, `POST /bot/v1/hands/mac/hello`
  (advertises tools, version, and the **full allowlist ruleset** with its
  hash, so the hub can refuse an unlisted action before it asks anyone to
  approve it; see M3.1).
- **M1.3** Hub side waits with backoff reads; on Postgres it can use
  `listen/notify` later, not now.

### M2. The companion (`companion/`, new, outside `agent/` and `src/`)

- **M2.1** Start headless: a Node CLI run by a LaunchAgent of the separate
  user; menu-bar UI later (open question 4, §8).
  - M2.1.a Pairing: owner makes a one-time code in the console; the
    companion trades it for client credentials (T1) and keeps them in the
    macOS Keychain of the companion user.
  - M2.1.b Poll loop with jittered backoff, refresh tokens before expiry,
    stop cleanly on SIGTERM.
- **M2.2** Executors: agent-desktop (MCP client to its local server) and
  agent-browser (the Mac's own Chrome profile for that user).
- **M2.3** Allowlist: `/Library/Application Support/eve-bot/allowlist.json`,
  owned by root, read-only to the companion user: allowed apps, URL hosts,
  shell commands as exact argv prefixes, folders it may write. The
  companion refuses anything outside it **before** asking for approval.
  - M2.3.a Matcher + tests: path traversal, `sh -c`, symlinked folders,
    `open -a` of an unlisted app, case tricks on APFS.
- **M2.4** Kill switch: "Stop" in the companion and "Disconnect Mac" in the
  console (disables the client; the next poll gets 401).
- **M2.5** Tests: `companion/` has its own vitest config; root `npm test`
  runs it too. Executors are faked; one manual script exercises the real
  ones on a Mac.

### M3. Approvals and kind

- **M3.1** `ActionKind` gains `"mac.action"` in `agent/lib/actions.ts`. A
  change call is first checked against the ruleset from the last `hello`;
  outside it, the Bot gets a plain refusal and no approval card is made.
  Inside it, the call creates the action (`proposed`), the console shows an
  approval card with a screenshot taken before, and only `approved →
  executing` lets the hub queue the call. The companion checks its own
  root-owned file again before running anything: that file is the security
  boundary, the hub's copy only spares the owner pointless cards. A `hello`
  whose ruleset changed marks the Mac "allowlist changed" in the console
  until the owner looks. Reads skip approval but are logged.
  - M3.1.0 Tests: an unlisted change makes no action record; a call the
    hub let through but the companion's file refuses fails as refused, never
    runs.
  - M3.1.a Tests: a change call without an approved action is never queued;
    a replayed step reads the ledger instead of acting twice.
- **M3.2** A second computer, not a second team computer. Today
  `agent/lib/hands/types.ts` has `HandsKindId = "linux"` (the machine family
  a `Hands` drives) and `agent/lib/hands/kinds.ts` has `HandsKindName` (where
  it runs) with one `currentKind()`. Keep `currentKind()` meaning the shared
  team computer, unchanged. Add:
  - M3.2.a `HandsKindId` gains `"mac"`; `KINDS` gains `mac-companion`:
    screen yes (capture only), browser yes, handover no, shell allowlisted.
    Widen `Capabilities.shell` to `"none" | "allowlist" | "full"`;
    `lacking()` and `describeKind()` updated, tests in `tests/kinds.test.ts`.
  - M3.2.b Paired computers: `computers/<workspaceId>/<id>.json` records and
    `pairedComputers(workspaceId)` listing them with kind, online state and
    last poll. A Bot's tools and brief list the team computer plus paired
    ones; nothing that uses `currentKind()` changes.
- **M3.3** Console: the Mac in the computer list with online/offline, last
  poll, allowlist summary, and the kill switch.
- **M3.4** Bot tools: `mac_*` tools exposed only when a Mac is paired and
  online; the brief says which computer is which.

### M4. Docs, safety and QA

- **M4.1** `docs/safety.md`: what the Mac user can reach, the allowlist,
  approvals; why D3.3 was parked and which conditions now hold.
- **M4.2** `qa/checks/mac.mjs` (new) with a fake companion (a script that
  polls and answers): pairing, read call, change call blocked until approved,
  disconnect → 401, expired call never runs.
- **M4.3** Manual run-book on a real Mac: the risk table's fallbacks
  (keychain unreachable, an app with poor accessibility data driven through
  its web version instead).

Exit for M: §9 rows M-1 to M-6 pass with the fake companion on Vercel and
standalone, and the run-book passes once on a real Mac.

## 7. Track G: engines

- **G1 Gemini on the owner's plan** (`gemini-local`, the Gemini CLI on the
  team computer, as `claude-code-local` and `codex-local` run today)
  - G1.1 Add to `ENGINES`, `LOCAL_ENGINES`, labels and names in
    `agent/lib/engines/index.ts`; pin the CLI in `CLI_PACKAGES`
    (`agent/lib/engines/local.ts`). Tests: `tests/engines.test.ts`,
    `tests/engine-choice.test.ts` cover the new name everywhere.
  - G1.2 Start flags and the MCP config that points the CLI at
    `/bot/v1/engine/mcp` with the run's secret; parse its JSON event stream
    into the Bot's thread. Recorded-stream fixture test in
    `tests/local-engines.test.ts`.
  - G1.3 Settings → Engines: sign-in (API key, or the CLI's own login
    saved as for Codex). Cancel and crash recovery reuse the process-group
    path; one test each.
  - G1.4 QA with `QA_JOBS=1`: one small job on `gemini-local` closes with a
    verified result.
- **G2 Grok, only on demand**: open when two or more owners ask (issue
  label `engine:grok`). Same steps as G1; no work before that.

## 8. Open questions: recommendations to confirm

| Question | Recommendation | Why | Decided in |
|---|---|---|---|
| Locally: Docker Postgres or PGlite as the default? | PGlite for `npm run dev` and tests; Docker Postgres for the compose standalone server | No Docker for a developer; a real server for several workers (0001's trigger) | S5.2 |
| Speech providers first? | One OpenAI-compatible adapter: OpenAI hosted, and a local OpenAI-compatible server | One code path; local and hosted differ by URL | V1.2 |
| agent-desktop's MCP mode enough? | Spike first; wrap its CLI only for what is missing | Avoids a second server unless needed | M0.1 |
| Separate macOS user workable? | Assume not until M0.2 proves it; keep a Tart VM or a dedicated Mac ready | Background sessions are usually refused screen capture and input | M0.2 |
| Electron shell or menu-bar app? | Neither at first: a headless LaunchAgent, menu-bar later | Smallest thing that can be tested; UI is not on the critical path | M2.1 |

## 9. End-to-end test matrix

Homes: **L** local dev (PGlite), **D** Docker standalone (Postgres
profile), **V** Vercel preview (Neon). Each row is a QA check or a script;
the track is not done until its rows pass in every home marked.

| ID | Flow | L | D | V | How |
|---|---|---|---|---|---|
| X-1 | Existing suite still passes (roster, memory, connectors, jobs, stranded, resume, rewind, access) | ✓ | ✓ | ✓ | `npm run qa`, `QA_JOBS=1` once per track |
| S-1 | Hire a Bot, run a job, approve an email, cancel a job, all on Postgres | ✓ | ✓ | ✓ | `qa/checks/jobs.mjs` with `BOT_STORE=postgres` |
| S-2 | Two server processes claim the same job: one wins | | ✓ | ✓ | new check, two workers |
| S-3 | Crash mid-job, resume from the journal | ✓ | ✓ | ✓ | `qa/checks/resume.mjs` (`BOT_QA=1`) |
| S-4 | Export from Blob/fs, import to Postgres, export again: every document and binary object is in both files | ✓ | ✓ | ✓ | S6.1 script |
| S-5 | Restart and rebuild: a conversation survives (Postgres world) | | ✓ | | `qa/checks/world.mjs` |
| S-6 | Deployment without `BOT_STORE=postgres` still uses Blob/fs | ✓ | ✓ | ✓ | `/bot/v1/health` driver field |
| T-1 | Client → token → call → expiry → 401 | ✓ | ✓ | ✓ | `qa/checks/auth.mjs` |
| T-2 | Rotate key: old tokens valid until expiry, console stays signed in | ✓ | ✓ | ✓ | same |
| T-3 | Token for one workspace cannot reach another | ✓ | ✓ | ✓ | same |
| T-4 | Disabled client is refused within 30 s | ✓ | | ✓ | same |
| T-5 | A forged or expired Bearer gets 401, even on an open dev server or a Vercel-protected host | ✓ | ✓ | ✓ | same |
| V-1 | Console push-to-talk: transcript, then reply | ✓ | ✓ | ✓ | `qa/checks/voice.mjs` + manual browser pass |
| V-2 | Telegram voice note in, voice reply out | ✓ | | ✓ | manual with a test bot, recorded |
| V-3 | Voice off: no button, route answers 400 | ✓ | ✓ | ✓ | `qa/checks/voice.mjs` |
| M-1 | Pair a companion, it shows online | ✓ | ✓ | ✓ | `qa/checks/mac.mjs` (fake) |
| M-2 | Read call (screenshot) runs without approval and is logged | ✓ | ✓ | ✓ | same |
| M-3 | Change call waits for approval, runs once after it | ✓ | ✓ | ✓ | same |
| M-4 | Outside the allowlist: refused before approval is asked | ✓ | ✓ | ✓ | same |
| M-5 | Disconnect: next poll 401, queued calls expire unrun | ✓ | ✓ | ✓ | same |
| M-6 | Real Mac run-book | ✓ | | ✓ | M4.3, manual |
| G-1 | A job on `gemini-local` finishes with a verified result | | ✓ | | `QA_JOBS=1` |
| G-2 | Cancel and crash recovery on `gemini-local` | | ✓ | | same |

Load and failure checks (run once per milestone that touches them):

- 50 concurrent `updateDoc` on one key (store), 100 token verifications/s
  (auth), 20 queued Mac calls with the companion offline then online.
- Kill the database mid-job (D): the job is retried, never closed as done.
- Companion clock off by ±10 minutes: it still refreshes on time, because
  it schedules from `expires_in`, not from `exp` (T3.1).
- Mac companion idle for 24 h on Vercel Hobby: function time and store
  reads within what M0.3 measured.

## 10. Definition of done (whole plan)

1. Every task above is ticked here with its commit IDs.
2. §9 is green in every marked home, with the output saved in the PR.
3. `docs/configuration.md`, `docs/http.md`, `docs/safety.md`,
   `docs/updating.md` and the README describe what shipped; decision 0003
   is merged.
4. Releases in three steps, so the riskiest track holds nothing else back,
   each cut after one week on a real deployment with no store or auth bugs
   in what it ships:
   - **0.9.0**: R, S, T.
   - **0.10.0**: V, G.
   - **0.11.0**: M (and any S8 indexes by then).
   Each release has a changelog entry per track it ships.

## 11. Progress (Dec 2, 2026)

46 commits on stacked local branches (not pushed, not merged), each under
200 lines and through `npm run gate` (size, tests, types; `--build` when it
touched the build or the console). Suite: 125 files, 982 tests, plus the
Postgres ones with `BOT_TEST_PG_URL`.

| Track | Done | Verified beyond unit tests | Still open |
|---|---|---|---|
| R | R1 (gate, lock check), R2 (`docs/research/architecture-review.md`), R2.9 stats, R3, fixes F1, F6, F7, F10 | QA suite on a dev server | R-2, R-3 in the backlog |
| S | S1, S2 (with S2.1.c bundling fix), S3.1–S3.2, S4.1–S4.3, S5.2, S5.3, S6.1–S6.3, S7 | whole app and QA on a Postgres server and on PGlite (`npm start`); CLI move from disk into Postgres; the two-connection race on a real server; a conversation surviving a restart on the Postgres world | S3.3 (no caller needs atomicity yet), S5.1 (Vercel + Neon: needs provisioning), compose run (needs Docker), S8 |
| T | T1–T4, with T3.2.a (review F3) first | QA `auth` checks on a dev server as tenant and as owner | Vercel preview run |
| V | V1.1–V1.3, V2.1–V2.2, V3.0 spike, V3.1, V4 | route and QA `voice` check against a local stand-in for the audio API | V1.4 (voice spend: the audio API reports no cost), V-2 with a real Telegram bot, V3.2 deferred, mic recording in a browser |
| M | M1.0 (0004 proposed), M1.1, M2.3, M3.2.a | none: pure logic and store transitions | M0 spikes (a second macOS user, agent-desktop), M1.2 routes, M2 companion, M3.1, M3.3–M3.4, M4 |
| G | G1.1–G1.3 | flags, settings keys and stream events read from the pinned CLI | G-1, G-2 need a Gemini API key; G2 waits for demand |

Changes to the plan found while doing it:

- S4.2: the store is chosen in the environment and `npm run setup`, not in
  Settings: Settings are kept in the store.
- S6.2: the rehearsal found plain-text documents moving as binary objects;
  fixed in `transfer.ts`.
- S5.3: npm 11.6 will not place `@workflow/world-postgres` as an optional
  dependency; it stays a pinned manual install (0002 update).
- T1.2: a workspace's own console session manages its clients (not only the
  owner); rotating the signing key stays the owner's.
- V2.1: the route is `/bot/v1/voice/transcribe`; the console sends the words
  as a normal message, so a person sees them first.
