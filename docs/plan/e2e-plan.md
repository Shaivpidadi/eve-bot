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
  - R1.2.a `tests/deps-lock.test.ts`: for `eve`, `ai`, `next`,
    `@agent-browser/eve`, `durable-harness`, compare `node_modules/<pkg>/package.json`
    with `package-lock.json`; fail with "run npm ci". Proof: the test fails
    with eve 0.82.0 installed and passes after `npm ci`.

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
