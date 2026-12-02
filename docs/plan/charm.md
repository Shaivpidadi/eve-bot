# The charm: one plan

Dec 2, 2026. A pocket xiaozhi-esp32 device as a channel into eve-bot, from
the same code on Vercel and on a local Mac. This file holds both the design
and the tasks. Decision [0005](../decisions/0005-charm-gateway.md) records the
choices; the Mac transport stays [0004](../decisions/0004-mac-transport.md).
It was reviewed by a second agent (agy), and its corrections are folded in.
Commits are local only, under 200 lines each, and pass `npm run gate`.

## What exists already

| Owner's build plan | State |
|---|---|
| Review, Postgres, short-lived tokens (phase 1) | Done (merged #30). Postgres is opt-in; C7.1 makes it the default for new setups. |
| Speech in and out, chosen in Settings (phase 2) | `transcribe` and `speak` exist (`agent/lib/speech`). Opus output and spoken replies are new. |
| Gemini engine (phase 5) | Done (`gemini-local`). |
| Mac groundwork (phase 4) | Call queue, allowlist, kind; a Tauri app on the unmerged `feat/tauri-mac` branch. |

## Facts the design rests on

- **xiaozhi-esp32** (`main`, from `ota.cc`, `application.cc`,
  `websocket_protocol.cc` and `docs/websocket.md`):
  - **Boot.** The device POSTs to its check-version URL (NVS `ota_url`, or
    `CONFIG_OTA_URL`) with `Device-Id` (MAC) and `Client-Id` (a UUID kept in
    NVS).
  - **The response.**
    - `"websocket": {"url", "token", "version"}` is saved and used for every
      conversation.
    - `"activation": {"code", "message", "challenge", "timeout_ms"}` shows a
      code and polls `<ota_url>/activate` (202 means pending, 200 means
      done).
    - If `mqtt` is also present, it wins, so we never send it.
  - **The socket.** It opens on wake or button press and stays open after
    the conversation until the server closes it. It never reconnects by
    itself.
    - Headers: `Authorization: Bearer`, `Protocol-Version`, `Device-Id`,
      `Client-Id`.
    - The server's `hello` must arrive within about 10 s.
  - **Audio.** Protocol v1 carries raw Opus packets in binary frames:
    - uplink 16 kHz mono, 60 ms;
    - the downlink rate and frame length are fixed by the server's `hello`
      before any speech exists.
  - **Server to device.** `stt`, `tts` (`start`, `sentence_start` with a
    subtitle, `stop`), `llm` (emotion), `alert`, `system`, `mcp` (volume,
    brightness, theme). No other text reaches the screen.
- **Vercel Functions** (docs, Dec 2026):
  - WebSockets on all plans, through `upgradeWebSocket` from
    `@vercel/functions` (3.10.2 is in the tree).
  - A connection lasts at most `maxDuration`: 300 s on Hobby, 800 s on Pro.
  - It is pinned to one instance.
  - Open sockets bill memory, but not CPU.
  - Previews sit behind Deployment Protection.
- **eve** has no WebSocket upgrade in its channels, and runs as its own
  function on Vercel and its own process locally (port 4274). So anything
  holding a socket talks to eve over HTTP.

## Design

1. **One gateway core, two thin adapters.**
   - `agent/lib/charm/` holds the protocol with no socket in it: frames in,
     frames and hub calls out. Tests use a fake socket and a fake clock.
   - On Vercel, a Next.js route at `/charm/v1/ws` upgrades with
     `upgradeWebSocket`.
   - Locally, `scripts/start.mjs` runs Next.js inside its own `http` server
     and handles `upgrade` on the same path, so there is one port and one
     URL in both homes. If C0.1 shows `next start` can upgrade by itself,
     this wrapper is dropped.
   - Development uses the same wrapper (or `vc dev`, per C0.1).
2. **The gateway talks to eve over HTTP, at eve's internal address.**
   - A turn goes to `POST /bot/v1/rooms/:room/messages`, then follows the
     NDJSON stream (`/rooms/:room/stream`); approvals are answered the same
     way.
   - It uses eve's internal address with an API token minted for the device's
     workspace. The public URL never sits in between, so Deployment
     Protection does not either.
   - The turn's events come from eve's durable session, so it does not
     matter which instance holds the socket.
3. **Pairing is xiaozhi's own activation flow.**
   - `POST /charm/v1/ota` shows an unknown device a six-digit code. The
     owner enters it in Settings → Devices. The record binds `Device-Id` and
     `Client-Id` to the workspace.
   - The device token is **sealed** (encrypted, like connector secrets), not
     hashed, because the device asks for it again at every boot.
   - It is returned only when both `Device-Id` and `Client-Id` match. Any
     mismatch gets `activation` again.
   - `Client-Id` is a random value sent only over TLS, so it is a weak
     device secret. Revoking and re-pairing is the backstop. C0.3 checks
     whether the firmware's signed `challenge` gives something stronger.
   - Rate limited per device and per IP.
4. **Audio is protocol v1 only, in pure JS where possible.**
   - **Uplink.** Packets are wrapped in Ogg Opus: `OpusHead`, `OpusTags`,
     lacing for packets over 255 bytes, 48 kHz granule positions (2,880 per
     60 ms). Sent as `audio/ogg`. A provider that cannot read Ogg Opus (for
     example whisper.cpp without ffmpeg) gets WAV from a WASM decoder
     instead.
   - **Downlink.**
     - Speech is requested as `opus`, and its Ogg pages are split into
       packets.
     - The rate and packet length per provider are measured in C0.2 and
       kept in a table, so `hello` names them before speech exists.
     - **Pacing:** buffer three packets, then send one per packet length.
       An abort stops at once.
5. **Text is cleaned before it is spoken.**
   - Markdown, code blocks and links are removed.
   - Sentences are split without breaking on abbreviations, decimals or
     URLs.
   - The first subtitle names the engine ("Claude ·"), and `llm` sets the
     face.
6. **Sockets are short, and news waits in an outbox.**
   - The hub closes a socket after 45 s without a turn. That stays under
     every cap and lets the device sleep.
   - A turn still running at 240 s is told "I'll tell you when it's done",
     and its result goes to the outbox. That covers Hobby's 300 s cap.
   - The outbox is one document per device (a job done, an approval
     waiting). It is drained as `alert`s after `hello` and after each turn.
   - Urgent news also goes to Telegram or web push.
   - Nothing listens for database notifications. Neon can scale to zero, and
     disk, PGlite and Postgres behave the same.
   - Revocation is checked at `hello` and before each turn.
7. **The Mac companion stays on 0004's polling.** There is no socket for it,
   so there is no 300 s reconnect loop or all-day memory bill. It is built
   only after the M0 spikes (M0.2: Accessibility in a background macOS user).
8. **Voice approvals are bound to one approval, decided by state, never by
   the model.**
   - The session reads out one pending approval, with its id: who, what,
     where. A spoken "approve" or "reject" answers exactly that id.
   - Only kinds the owner allowed in Settings qualify (default: messages to
     known people).
   - Deletes, purchases and any change on the Mac need the console or
     Telegram.
   - A misheard answer asks again. The ledger records `via: "charm"`.

| | Vercel | Local |
|---|---|---|
| Socket length | 300 s on Hobby, 800 s on Pro | No cap |
| Reached by the device at | The production URL. Previews only through the simulator with the bypass header. | Tailscale, never a public port |
| `/charm/v1/ws` served by | A Next.js route (`upgradeWebSocket`) | The `start.mjs` wrapper (or `next start`) |
