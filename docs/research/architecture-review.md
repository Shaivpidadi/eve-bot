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
