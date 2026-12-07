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
     Telegram. (Superseded Dec 5 by C7.3: Mac changes are approved on the
     charm, and what cannot be undone only by saying it.)
   - A misheard answer asks again. The ledger records `via: "charm"`.

| | Vercel | Local |
|---|---|---|
| Socket length | 300 s on Hobby, 800 s on Pro | No cap |
| Reached by the device at | The production URL. Previews only through the simulator with the bypass header. | Tailscale, never a public port |
| `/charm/v1/ws` served by | A Next.js route (`upgradeWebSocket`) | The `start.mjs` wrapper (or `next start`) |

## Tasks

Each task ends with its tests passing and the gate green. Anything that
touches the hub also gets the live run on disk, PGlite and Postgres. Model
calls in tests go through OpenRouter, using the existing `BOT_MODEL_*`
settings, with Haiku by default.

### C0. Spikes (each ends in a short report in `docs/research/`)

- **C0.1 WebSockets in both homes.** An echo route with `upgradeWebSocket`
  under `next start`, the `start.mjs` wrapper, dev, and production on
  Hobby. Previews are reached with the bypass header.
  - Record: binary frames, ping, what happens at 300 s, and the close code.
  - Record: eve's internal address and how a Vercel route reaches it.
  - Done when every home has a working echo, and the adapter for each is
    chosen.
- **C0.2 Opus with the real providers.**
  - Make 16 kHz, 60 ms Opus fixtures with ffmpeg.
  - Mux them into Ogg and transcribe them with the hosted service and a
    local one (Speaches; whisper.cpp with and without ffmpeg).
  - Request `opus` speech from each, and record its rate and packet length
    for the provider table.
- **C0.3 Activation.** From `ota.cc` and `docs/ota.md`:
  - the `challenge` HMAC, and whether stock firmware without an eFuse
    serial can prove anything;
  - whether the token persists in NVS between boots.
  - Done when the pairing in C2 is confirmed against the source.
- **C0.4 Board** (when it arrives).
  - Flash stock firmware and set `ota_url`.
  - Check the mic, speaker and screen.
  - Find out which listening mode it boots in (`auto` or `manual`).
- **C0.5 Listening.** If the board needs `auto`, decide whether the hub must
  detect the end of speech (WASM decode plus energy), or whether the button
  (`manual`) is enough for version 1.

### C1. Protocol core (`agent/lib/charm/`, no sockets)

- **C1.1 Frames.** Parse and build the protocol v1 JSON types and binary
  frames. Tests: every message in `docs/websocket.md` round-trips, and an
  unknown type is ignored.
- **C1.2 Ogg.**
  - `oggFromPackets`: `OpusHead`, `OpusTags`, lacing, 48 kHz granules, CRC32.
  - `packetsFromOgg`.
  - Tests: CRC vectors; the C0.2 fixtures round-trip packet for packet;
    ffmpeg reads what we write.
- **C1.3 Spoken text.**
  - Strip markdown and code, and split sentences.
  - Tests: abbreviations, decimals, URLs, lists, a code block in the middle
    of an answer.
- **C1.4 Session state machine.**
  - States: `hello` → `idle` → `listening` → `thinking` → `speaking`, with
    `abort` from any of them.
  - Timers: hello within 10 s; close at 45 s idle; the 240 s hand-off to
    the outbox.
  - Paced downlink: buffer 3 packets, then one per packet length.
  - Tests with a fake clock: every transition, pacing intervals, and an
    abort that stops frames at once.
- **C1.5 Hub client.**
  - Over HTTP to eve's internal address: send a turn, follow the NDJSON
    stream as sentences, answer one approval by id.
  - Tests use a stub hub that replays recorded eve events.

### C2. Devices and pairing (before the gateway checks tokens)

- **C2.1 Device records.**
  - `auth/devices/<ws>/<id>.json` holds `Device-Id`, `Client-Id`, the sealed
    token, the name and a revoked flag. There is a new `charm` scope.
  - Export includes devices, under the `secrets` rule.
  - Tests: sealing round-trips, a revoked device is refused, and a
    mismatched `Client-Id` is refused.
- **C2.2 Check-version and activation.**
  - `POST /charm/v1/ota`: `activation` for an unknown or mismatched device;
    `websocket` (URL, token, `version: 1`) and `server_time` for a paired
    one. Never `mqtt`.
  - `/charm/v1/ota/activate`: 202 until the code is entered, then 200. A
    code lives 10 minutes and allows 5 tries.
  - Rate limited per device and per IP.
- **C2.3 Settings → Devices.** Enter a code, rename, revoke. Tests: the
  route scopes cover the new routes (the route-scope test fails otherwise).

### C3. Speaking

- **C3.1** `speakOpus(text)` through the provider table and C1.2, with the
  WASM fallback only where C0.2 found it necessary. Tests run against a
  stand-in speech server.
- **C3.2 First sentence first.**
  - Each sentence is spoken as it completes, while the model keeps writing.
  - The first subtitle names the engine.
  - The time from the end of speech to the first audio is logged. The
    target is under 2.5 s on the hosted path.
- **C3.3 Voice style for the `charm` room.**
  - One or two spoken sentences; longer work becomes a job.
  - Tests: the instruction is in place, and a long request becomes a job.

### C4. The gateway in both homes

- **C4.1 Vercel adapter.** The `/charm/v1/ws` route. The device token is
  checked before the upgrade.
- **C4.2 Local adapter.** The `start.mjs` wrapper (or `next start`, per
  C0.1), and the dev path.
- **C4.3 QA.** `qa/checks/charm.mjs` drives the protocol with the C0.2
  fixtures. It costs no model calls unless `QA_JOBS=1`, and covers:
  - a turn, an abort, a bad token, an idle close, and the 240 s hand-off.
- **C4.4 Simulator.** `/bot/charm` in the console, for desktop Chrome first:
  - an Opus encode and decode module (WebCodecs);
  - the page: hold to talk, subtitles, alerts;
  - its QA check.
  - Three commits.
- **C4.5 Both homes, live.**
  - The simulator to `npm start` locally.
  - The simulator to a Hobby preview, then to production.

### C5. Outbox and voice approvals

- **C5.1 Outbox.** `charm/outbox/<ws>/<device>.json`, filled by job
  results, approvals and failures. Drained after `hello` and after each
  turn. Tests: delivered once, in order, and kept while the device is away.
- **C5.2 Voice approvals.**
  - The allowed kinds live in Settings.
  - The session reads out one pending approval and binds yes or no to its
    id. The ledger records `via: "charm"`.
  - Tests: a kind not allowed is sent to the console; a misheard answer asks
    again; two pending approvals are answered one at a time.

### C6. The board

- **C6.1** Point stock firmware at `/charm/v1/ota`, pair it, and talk:
  - to the local hub;
  - then to the Vercel hub over a phone hotspot.
- **C6.2** Measure battery life with the socket open versus closed, and tune
  the idle close.
- **C6.3** (optional) A firmware fork: an engine badge and an approve button.

### C7. Storage default and the Mac companion

- **C7.1** New setups default to Postgres: Neon on Vercel, PGlite locally.
  - Existing deployments are untouched and move with export and import.
  - 0003 is amended.
- **C7.2** Mac companion, after M0.1 to M0.3 report (0004):
  - the Tauri shell polls for calls with a `hands:mac` token;
  - agent-desktop's `mcp` over stdio;
  - agent-browser `--auto-connect` to the real Chrome;
  - approvals through `mac.action`;
  - Mail, Finder and Chrome on the test user.
  - Four commits or more.
- **C7.3** Three kinds of Mac action (docs/mac.md):
  - safe runs at once; confirm takes one tap or a yes; destructive only a
    spoken yes that names the action, never a tap or a bare yes; sudo never;
  - classified on the hub before the card and again by the companion, which
    alone reads what a click presses and whether a write overwrites; unknown
    or unclear is stricter;
  - `buckets` in the allowlist places commands, never below built-in floors;
  - the bucket on the charm's card and in the menu bar's log;
  - tests for each bucket, the fallback, the spoken rule and the tap.
- **C7.4** What it would do, checked first (docs/mac.md):
  - the companion probes, only reading, before the card: a push's commits,
    a checkout's uncommitted changes, whether a write, `rm`, `mv` or `cp`
    loses content, what a click presses and where;
  - the card and the charm say why; a probe that fails, is late or cannot
    tell is destructive; static floors where no probe is possible;
  - probed again right before running: riskier or changed is refused and
    asked again;
  - tests on real repositories, each case both ways.
- **C6.4** Smoothness on the AMOLED 1.8 (firmware/charm/README.md):
  - 60 fps for every transition, measured with an fps counter (`fps.py`);
  - 120 is out of reach: the panel refreshes at about 60 Hz and a full frame
    takes 16.5 ms over the 40 MHz QSPI bus.

## Order

C0.1 to C0.3, then C1, C2, C3 and C4. That gives a working simulator in both
homes before the board arrives. Then C5. C6 starts when the board arrives,
and C7 runs alongside, after the M0 spikes.

## Progress (Dec 2, 2026)

All local commits on `feat/charm`, each under 200 lines and through the
gate. Spikes: [../research/charm-spikes.md](../research/charm-spikes.md).
Setup: [../charm.md](../charm.md).

| Task | State | Checked live |
|---|---|---|
| C0.1–C0.3 | Done | `upgradeWebSocket` read; Opus with ElevenLabs and whisper.cpp; activation read from `ota.cc` |
| C0.5 | Done early | SILK voice flags end a turn in auto mode, so no audio decoder is needed |
| C1 | Done: frames, Ogg both ways, spoken text, speaker with pacing, reply, session, hub client | A turn streamed from a dev server; first words after 1.1 s |
| C2 | Done: devices with sealed tokens, pairing codes, boot check, routes, Settings → Devices | Full pairing over HTTP and in a browser |
| C3 | Done: Opus speech (`/voice/speak`), ElevenLabs adapter, spoken style for the `charm` room | 204 characters of plain speech against 1,089 elsewhere |
| C4 | Done: local socket server (`npm run charm`, `npm start`), Vercel route, QA stand-in board | A stand-in board end to end on dev and `npm start`: first audio 1.7 to 2.1 s; the Vercel route through a real upgrade in a test, not deployed |
| C5 | Done: news on wake; questions and approvals by voice, approvals also by a tap (the owner's choice, Dec 5) | News delivered once on the next wake; an approval still open is offered first |
| C4.4 simulator | Not started | The QA stand-in board covers the protocol |
| C6 | Done on the AMOLED 1.8 (firmware/charm): your own character, Muse's face, sheets and apps, the QA console | Screens checked from the board's own screenshots |
| C7.1 | Not started: Postgres as default for new setups | |
| C7.2 | Done (docs/mac.md): a headless Node companion run by a LaunchAgent (no menu-bar app); agent-desktop for apps, agent-browser for the web in its own Chrome profile; approvals on the charm by voice or a tap | End to end on a real Mac: git, Calculator, a web page, approvals by voice and by tap |
| C7.3 | Done (docs/mac.md, "Three kinds of action"): safe, confirm, destructive; the hub's response policy rejects a destructive approval without matching spoken words; the companion refuses a call riskier than approved | Unit and session tests only; not yet run on the board or a real Mac |
| C7.4 | Done (docs/mac.md, "What it would do, checked first"): probes for push, checkout, writes, `rm`, `mv`, `cp` and clicks; the reason on the card and the charm; failure is destructive; probed again before running | Unit tests, with real git repositories and files for the probes; not yet run on a real Mac with the board |
| C6.4 | Done: every transition averages 63-67 fps (was 25-55): 1 ms ticks, a 14 ms refresh, double buffers, a resampled ease, a ring drawn as four edges, the approval staged | Measured on the board with `fps.py`, Dec 6; a few single passes still take 18-31 ms |

Known: one QA run in five, right after a reset with a job still running,
heard the question and got no reply for 60 s; not reproduced since. The
240 s hand-off bounds it, and failures are now logged as `[charm] <session>`.

## Open questions for the owner

- ~~Which kinds of action may be approved by voice?~~ Decided Dec 5: every
  approval with Approve and Deny, on the charm, by voice or a tap.
- The engine for the charm room: HQ's choice, or fixed to Claude Code on the
  subscription?
- Speech: hosted for the demo, with local as the fallback?
