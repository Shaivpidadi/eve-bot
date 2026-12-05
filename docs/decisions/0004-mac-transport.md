# 0004 — Mac hands: a call queue the companion polls, not an MCP connector

- Status: accepted for a hub on the same machine or network (Dec 5, 2026),
  after M0.1 and M0.2 reported and an end-to-end run on a real Mac; M0.3's
  cost on Vercel Hobby is still to be measured before it is used there.
- Scope: how eve-bot reaches a paired Mac (plan track M). The shared team
  computer is unchanged.

## Context

The update plan has a Mac companion that "connects out to eve-bot as an MCP
connector". A connector is something the hub calls. On Vercel the hub is
serverless: it cannot reach a Mac behind NAT, and cannot hold a socket open
to it between requests. A standalone hub could, but one code base serves
both homes.

## Decision (proposed)

1. **Transport**: the hub writes each call as a document
   (`mac/calls/<workspace>/<id>.json`, `agent/lib/mac/calls.ts`); the
   companion polls for calls, claims one (single claim, by compare-and-set),
   runs it, and posts the result. A call has a deadline; an expired call never
   runs and a late result is dropped.
2. **Tool shape**: tools keep MCP's form (names, JSON schemas, results as
   agent-desktop's MCP mode reports them), so a true MCP connection can
   replace the transport later without changing the Bots' tools.
3. **Safety**: the companion's root-owned allowlist is the boundary
   (`agent/lib/mac/allowlist.ts`); its `hello` advertises the ruleset so the
   hub refuses an unlisted action before asking anyone to approve it. A change
   on the Mac is queued only with an approved action (`mac.action` in the
   ledger). The companion authenticates with short-lived API tokens (track T,
   scope `hands:mac`).
4. **Kind**: `mac-companion` (`agent/lib/hands/kinds.ts`): screen and
   browser, no takeover, allowlisted shell; a second computer beside the
   team's.

## To settle before it is accepted

- **M0.3 cost**: an idle companion must not hold a Vercel function open all
  day. Measure 24 h idle and 1 h busy on Hobby for a 25 s held poll against
  adaptive polling (a short request every 10 s while idle, held polls only
  while a call is pending); one small pending-index document per workspace,
  never a `list`, per poll. Keep busy latency under 2 s.
- **M0.2 user session**: whether a separate macOS user's GUI can be driven
  while the owner is logged in. Expect WindowServer and Screen Recording to
  refuse a background session; the fallbacks are a macOS VM (Tart, on
  Virtualization.framework) signed in as the Bot user, or a dedicated Mac.
- **M0.1 tools**: which agent-desktop MCP tools are reads and which are
  changes, and whether its MCP mode covers what the companion needs.

## What the spikes found (Dec 5, 2026)

- **M0.1**: agent-desktop 1.4.0's `mcp` mode serves every CLI command as a
  tool (`desktop_snapshot`, `desktop_click`, …) with **no annotations**: none
  is marked read-only. So the companion decides, not the server: `look`
  (a snapshot) is a read; launching, quitting, clicking, typing and
  pressing keys are changes. The companion runs the CLI per call, in its
  own `--session`, so a ref can only come from a look it took; an MCP
  connection can replace that without changing the Bots' tools.
- **M0.2**: not run. The companion runs as the owner's own user, which is
  what "do it on my Mac" needs (their repositories, their apps). The
  boundary is the allowlist file owned by root, plus an approval for every
  change. A separate user, or a VM, stays the stronger option for a Mac
  that is not the owner's own.
- **M0.3**, locally: a call is picked up within one poll (2 to 5 s idle,
  0.3 s while busy); in the end-to-end run an approved `git commit` ran
  2 s after the approval. One small index document per Mac, never a list.

## Consequences

- Works the same with the hub on Vercel or on the same machine.
- Each call costs at least one store write and a few reads, and one poll
  interval of latency when idle: the reason M0.3 must measure before routes
  ship.
