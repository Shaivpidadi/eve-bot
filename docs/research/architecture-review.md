# Architecture review (R2), Dec 2026

What the system does today, area by area, what breaks under load or failure,
and the test that would prove it. Written against `main` at 0.8.0
(`d6da34c`). Plan: [../plan/e2e-plan.md](../plan/e2e-plan.md) §2. Findings
are numbered `F<n>` and ranked in §R3 at the end.

## R2.1 HQ

`agent/agent.ts` is HQ: it talks to the owner, hires Bots and hands work to
them as jobs; it does not run jobs itself. A message to HQ that asks for work
becomes a job record through the job tools, and the watchdog (below) starts
the run. If HQ's turn dies after the job is created and before it answers,
the job still exists and runs; the person sees no confirmation until they
look at the board. No finding beyond that (acceptable, the board is the
truth).

## R2.2 Job queue

`agent/lib/jobs.ts` (1,108 lines) keeps one document per job. `claimJob`
(`jobs.ts:288`) is an `updateDoc` that returns `null` unless the job is
claimable, so a claim is single (0001, I2). Leases and fences live on the
job; run-scoped writes check the fence (0001, rule 1).

Unconditional `writeDoc` on records more than one writer touches (found by
`grep "writeDoc(" agent | grep -v "null)"`):

| Where | Record | Risk |
|---|---|---|
| `agent/lib/connectors.ts:259` | a new connector | create path; the id is fresh, so `createDoc` fits (F6) |
| `agent/lib/telegram.ts:193` | the Telegram link | a reconnect overwrites a pairing or offset that landed in between (F7) |
| `agent/lib/model-settings.ts:219`, `agent/lib/recipes.ts:103`, `agent/lib/push-prefs.ts:51` | owner config | last edit wins; acceptable for one owner |
| `agent/lib/worker.ts:100`, `agent/lib/machine.ts:30`, `agent/lib/self.ts:38` | heartbeats and markers | last write wins by design |
| `agent/subagents/teammate/lib/gate.ts:587`, `:753` | browser-gate proposals | keyed by a fresh id; fine |

## R2.3 Dispatch

`agent/lib/dispatch.ts` lists due jobs and starts runs; `agent/lib/worker.ts`
calls it every 30 s from the project's daemon or the standalone server
(`POST /bot/v1/internal/tick`). Two overlapping ticks both see a job as due,
and both try `claimJob`; only one wins. The watchdog trusts the job document
alone. No new finding; the double-tick case is worth a QA check under S
(row S-2 in the plan).

## R2.4 Engines

`agent/lib/engines/index.ts` lists engines as constants; adding one means
editing `ENGINES`, `ENGINE_LABELS`, `ENGINE_NAMES`, and, for a CLI on the
team's computer, `CLI_PACKAGES` and the flags in `agent/lib/engines/local.ts`.
The local engines run Linux shell commands through the raw `ComputerIo`
(`local.ts` imports it from `computer/runtime`), with Linux paths
(`/workspace/.engines`), not through `Hands`. Fine while every kind is Linux;
a Mac kind must refuse them by capability, not by crashing (F5).

## R2.5 Team computer

`Hands` (`agent/lib/hands/types.ts`) is the interface; seven modules use
`handsFor`. Four modules still reach `computer/runtime` directly:
`agent/lib/computer-drive.ts`, `agent/lib/computer-backup.ts`,
`agent/lib/computer-config.ts` and `agent/lib/engines/local.ts`. Backups
already refuse a manifest from another kind (`computer-backup.ts:180`).
`HandsKindId` is only `"linux"` and `Capabilities.shell` is a boolean (F5).

## R2.6 Connectors

OAuth tokens are refreshed in `connectorToken` (`agent/lib/connectors.ts:553`)
when within five minutes of expiry. Two problems when two calls arrive
together (two Bots, or a Bot and HQ):

- Both refresh with the same refresh token. A provider that rotates refresh
  tokens accepts the first and refuses (or, by OAuth 2.1 reuse detection,
  revokes the whole grant on) the second.
- The save is an `updateDoc` that does not check that the stored tokens are
  still the ones it refreshed from, so a slower refresh can overwrite a newer
  token set with an older one.

Test that proves it: two concurrent `connectorToken` calls with a fake token
endpoint that rotates refresh tokens and refuses reuse; today the endpoint
sees two refreshes and the stored refresh token can end up the refused one
(F1).

## R2.7 Approvals

`agent/lib/actions.ts` is the ledger: one document per action, created
create-if-absent, each transition a guarded `updateDoc`; `transition()` is
pure and `tests/actions.test.ts` covers it (19 cases, `delivery_unknown` in
8). `delivery_unknown` is reachable (a timeout or a 5xx while sending,
`agent/lib/email-send.ts:125`) and the Bot is told not to resend
(`email-send.ts:216`). But nothing lets a person settle it: no route lists
or changes actions (`listActions` is used only by `agent/lib/rewind.ts`), so
an email in that state stays "possibly sent" for every retry of the job
(F2).

## R2.8 Console API

`agent/channels/ops.ts` (1,948 lines) registers 85 routes. 76 call
`authenticate()`. The other nine each have their own guard: the session
routes (they are the sign-in), the health probe, `/bot/v1/setup` (yes-or-no
answers only, by design), `internal/flush` and `internal/tick`
(`isInternal`, `isProjectWorker`), `engine/mcp` (a running run's secret),
the Connect trigger (`verifiedTrigger`), and the OAuth callback (a pending
`state`). No unguarded route.

`authenticate()` (`agent/lib/access.ts:184`) tries a presented token, then
Vercel Authentication, then open access. A Bearer header that matches no
token is ignored rather than refused (F3): harmless today, because tokens
set means 401 unless Vercel has already authenticated the request, but it
must answer 401 once tokens are minted by the app (plan T3.2.a). Console
tokens are read from the environment once per process (`TOKENS`,
`access.ts:51`): rotating one is a redeploy (F4, plan T). One doc comment in
`ops.ts` describes the worker's pass above the `engine/mcp` route, not
above `internal/tick` (F10).

## R2.9 Store

`updateDoc` retries 8 times (40 ms doubling to 1.6 s, with jitter) and then
throws. Retries were not counted anywhere; `BOT_STORE_STATS=1` now logs
them per kind of document on every worker pass
(`agent/lib/store/stats.ts`). The numbers to collect before decision 0003:
a day of a busy workspace on Blob, the `budget`, `jobs` and `actions`
groups, retries per call and any `exhausted`.

## R3. Ranked

Score = severity (4 data loss or security, 3 wrong answer, 2 stuck work,
1 annoyance) × likelihood (3 likely, 2 sometimes, 1 rare).

| # | Finding | Sev | Lik | Score | Where it goes |
|---|---|---|---|---|---|
| F1 | OAuth refresh race: double refresh, older tokens can overwrite newer | 4 | 2 | 8 | fix now (R-fix 1) |
| F3 | Invalid Bearer ignored instead of refused | 4 | 1 | 4 (8 once T ships) | T3.2.a, before any JWT |
| F2 | `delivery_unknown` cannot be settled by a person | 2 | 2 | 4 | backlog R-2 |
| F7 | Telegram reconnect can overwrite a pairing that landed in between | 2 | 1 | 2 | fix now (R-fix 2) |
| F4 | Console tokens fixed at start; rotating is a redeploy | 2 | 1 | 2 | track T |
| F5 | Local engines and backups use Linux commands outside `Hands`; shell is all-or-nothing | 2 | 1 | 2 (3 once M ships) | M3.2 |
| F6 | New connector written unconditionally (fresh id, so only a theoretical clash) | 1 | 1 | 1 | fix now (R-fix 2) |
| F8 | `ops.ts` is one 1,948-line module | 1 | 3 | 3 | backlog R-3, after T3.3 |
| F9 | A stale install fails hundreds of tests with no hint | 1 | 3 | 3 | fixed (R1.2) |
| F10 | Misplaced doc comment in `ops.ts` | 1 | 1 | 1 | fix now (R-fix 2) |
| F11 | Telegram handles text only | 1 | 2 | 2 | track V |
