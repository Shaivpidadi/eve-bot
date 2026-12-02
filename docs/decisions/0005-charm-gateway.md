# 0005: The charm, a xiaozhi device on one gateway for Vercel and local

- **Status:** proposed (Dec 2026). It becomes accepted once spikes C0.1 to
  C0.3 report.
- **Where the detail lives:** the design, the facts it rests on and the tasks
  are in the one plan, [../plan/charm.md](../plan/charm.md).
- **Review:** a second agent (agy) reviewed it, and its corrections are in.

## Decision (proposed)

1. **One gateway core, two adapters.** The protocol core has no socket in
   it. A Next.js route serves `/charm/v1/ws` on Vercel through
   `upgradeWebSocket`, and the `start.mjs` wrapper serves the same path
   locally, on one port.
2. **The gateway talks to eve over HTTP.** eve has no WebSocket upgrade and
   runs as its own function or process. The gateway uses its internal address
   and the device workspace's API token: a turn, the NDJSON stream, and
   approvals.
3. **Pairing is xiaozhi's own activation.** The device token is sealed, not
   hashed, because the device asks for it again at every boot. It is
   returned only to the paired `Device-Id` and `Client-Id`. Revoking and
   re-pairing is the backstop.
4. **Audio is protocol v1 only.** Ogg Opus is built in pure JS, with a WASM
   decoder only for a provider that cannot read it. The provider's Opus rate
   and packet length come from a table, so `hello` can name them before
   speech exists. The downlink is paced.
5. **Short sockets and an outbox; no database notifications.**
   - The socket closes after 45 s idle.
   - At 240 s a turn is handed to the outbox, which is drained after `hello`
     and after each turn.
   - Neon can scale to zero.
6. **The Mac companion stays on 0004's polling.** It is built only after the
   M0 spikes.
7. **Voice approvals answer one approval id, and only for kinds the owner
   allowed.** Deletes, purchases and anything on the Mac need the console or
   Telegram.

## Rejected

- **Database notifications (`LISTEN`/`NOTIFY`), and a socket for the Mac
  companion.** They would hold a Neon connection open and pay Hobby memory
  all day, for sockets that are closed most of the time.
- **Hashed device tokens.** The firmware needs its token again at every
  boot, so the hub must be able to return it.
- **Running the hub in-process from the socket route.** eve's sessions live
  in eve's own runtime.
- **Binary protocol v2 and v3.** Not needed while the device uses v1.

## Consequences

- The same code and URL shape serve both homes. Socket length (300 s on
  Hobby) and reachability (production URL versus Tailscale) are the only
  differences.
- Hands-free listening may need end-of-speech detection on the hub, so
  version 1 uses the button (C0.5).
- The charm is a channel, not a computer. It shares the team's computer and
  logins, as Telegram does.
