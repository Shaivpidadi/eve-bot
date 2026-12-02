# Charm plan: a pocket device for eve-bot

Dec 2, 2026. The architecture is [0005](../decisions/0005-charm-gateway.md);
the Mac transport is [0004](../decisions/0004-mac-transport.md). Commits are
local only, under 200 lines each, and pass `npm run gate`.

## Where the build plan already stands

| Build plan item | State |
|---|---|
| Phase 1: review, Postgres, short-lived tokens | Done (merged #30). Postgres is opt-in; C6.1 makes it the default for new setups. |
| Phase 2: speech in, speech out, chosen in Settings | `transcribe` and `speak` exist. Spoken replies are new (C2). |
| Phase 2: push-to-talk page | The composer has one. C3 adds a page that speaks the charm protocol. |
| Phase 4: Mac groundwork | Call queue, allowlist, kind. The Tauri app is on the unmerged `feat/tauri-mac` branch. |
| Phase 5: Gemini engine | Done (`gemini-local`). |

## C0. Spikes (first; each ends in a short report in `docs/research/`)

- **C0.1 WebSockets in both homes.** Run `upgradeWebSocket` in a Next.js
  route under `next start`, `vc dev`, and a Hobby preview.
  - Record: binary frames, what happens at 300 s, the close code, and ping.
  - If `next start` cannot upgrade, the local adapter is a `ws` server in
    `scripts/start.mjs`.
  - Done when one echo route works in all three, or the fallback is chosen.
- **C0.2 Opus round trip.**
  - Mux 60 ms Opus packets into Ogg and get a transcript back from the hosted
    and the local speech service.
  - Request `opus` from text-to-speech, split it into packets, and record
    the packet length and rate.
  - The packets come from a browser (WebCodecs `AudioEncoder`, codec
    `opus`, 16 kHz, 60 ms), which produces the device's format.
- **C0.3 Activation.** Read `docs/ota.md` and `ota.cc` for the challenge's
  HMAC, and whether `/activate` needs it on stock firmware. Done when the
  flow in C4 is confirmed against the source.
- **C0.4 Board** (when it arrives).
  - Flash stock firmware.
  - Set `ota_url` (in NVS or at build time).
  - Confirm the mic, speaker and screen, and whether it boots in `auto` or
    `manual` listening.
- **C0.5 Listening mode.**
  - If the board wants `auto`, measure whether voice-activity detection on
    the hub (a WASM Opus decoder plus an energy threshold) is needed, or
    whether `manual` with the button is enough for version 1.

## C1. The protocol core (`agent/lib/charm/`, no sockets)

- **C1.1 Frames.**
  - Parse and build every JSON type in 0005.
  - Parse and build the binary headers for v1, v2 and v3.
  - Tests: every message in `docs/websocket.md` round-trips, and an unknown
    type is ignored, not fatal.
- **C1.2 Ogg.**
  - `oggFromPackets` (pages and CRC32) and `packetsFromOgg`.
  - Tests: the CRC against known vectors; a file from C0.2 splits into the
    same packets it was built from.
- **C1.3 Session state machine.**
  - States: `hello` → `idle` → `listening` → `thinking` → `speaking` →
    `idle`, plus `abort` from any of them.
  - Timers: hello within 10 s, and close after 45 s idle.
  - Tests with a fake clock: every transition, and an abort mid-speech that
    stops the frames.
- **C1.4 Hub client.**
  - Send the words to a room.
  - Follow the stream to the reply, splitting the text into sentences as it
    arrives.
  - Answer an approval.
  - The hub is behind an interface. Tests use a stub hub that streams events
    as eve records them.

## C2. Speaking (hub side)

- **C2.1** `speakOpus(text)`: speech to Opus packets through C1.2, with the
  WASM fallback only if C0.2 calls for it. Tests run against a stand-in
  speech server like `qa/checks/voice.mjs`.
- **C2.2 First sentence first.**
  - Each sentence is spoken as soon as it completes (`sentence_start` plus
    its packets) while the model keeps writing.
  - The first subtitle names the engine.
  - Done when the time from the end of speech to the first audio is logged,
    and under 2.5 s on the hosted path.
- **C2.3 Voice style for the room.** A `charm` room whose HQ instruction asks
  for one or two spoken sentences and sends longer work to a job. Tests: the
  room's instruction is in place, and a long request becomes a job.

## C3. The gateway in both homes

- **C3.1 Adapters.** The `/charm/v1/ws` route over the core, on Vercel and
  locally, as C0.1 decided.
  - Device tokens are checked before the upgrade.
  - Tests: an invalid token gets no socket; the core sees the same frames
    through each adapter.
- **C3.2 Simulator.** `/bot/charm` in the console: a page that is the device.
  - It uses WebCodecs for Opus both ways, a hold-to-talk button, subtitles
    and alerts, on a phone.
  - QA: `qa/checks/charm.mjs` drives the protocol with recorded packets, with
    no model calls by default.
- **C3.3 Run in both homes.**
  - Simulator to `npm start` on a laptop.
  - Simulator to a Hobby preview: a turn, an abort, an idle close, and the
    300 s cap.

## C4. Pairing and device tokens

- **C4.1** `POST /charm/v1/ota`:
  - unknown device: an `activation` code;
  - paired device: `websocket` with URL, token and `version: 1`, plus
    `server_time`.
  - Never `mqtt`.
  - Rate limited per `Device-Id` and per IP.
- **C4.2** `/charm/v1/ota/activate`: answers 202 until the code is entered,
  then 200. The code lives 10 minutes and allows 5 tries.
- **C4.3** Devices: records `auth/devices/<ws>/<id>.json` (hash only), a new
  `charm` scope, and Settings → Devices (enter a code, rename, revoke).
  - Export includes devices, under the `secrets` rule.
  - Tests: revoking closes an open socket within 30 s (the same watcher as
    the room-stream fix), and a revoked device's next check gets
    `activation`.

## C5. Push and approvals

- **C5.1 Watcher.** `watchDoc(key)`:
  - on Postgres, `LISTEN`/`NOTIFY` over the unpooled URL (a pooled Neon URL
    cannot `LISTEN`);
  - otherwise a 2 s read.
  - Tests: a write wakes the watcher on PGlite, on a real server
    (`BOT_TEST_PG_URL`) and on disk.
- **C5.2 Outbox.** Job done, approval waiting and failures for a device go to
  `charm/outbox/<ws>/<device>.json`. They are delivered as `alert` on the
  next hello, or right away if a socket is open.
- **C5.3 Voice approvals.**
  - Settings lists which kinds of action the charm may approve (default:
    messages to known people).
  - The charm reads out who, what and where, and accepts "approve" or
    "reject", recorded in the action ledger with `via: "charm"`.
  - Tests: a kind not on the list is refused with "approve it in the
    console", and a misheard answer asks again rather than approving.

## C6. Storage default and the Mac companion over a socket

- **C6.1** New setups (`npm run setup`, the Deploy button) default to
  Postgres: Neon on Vercel, PGlite locally. Existing deployments are
  untouched; `npm run export` and `npm run import` move them. Decision 0003
  is amended.
- **C6.2** 0004 is amended so the companion holds `/mac/v1/ws`, with calls
  pushed by C5.1 instead of held polls. The tool shapes, the allowlist, the
  single claim and `hands:mac` stay.
- **C6.3** The companion on `feat/tauri-mac`: agent-desktop (`mcp`, stdio)
  and agent-browser (`--auto-connect` to the real Chrome), reached through
  the socket.
  - Every change waits for an approved `mac.action`.
  - Tests: Mail, Finder and Chrome on the M0 macOS user.

## C7. Board (after C0.4)

- **C7.1** Point stock firmware at `/charm/v1/ota`, pair, and talk:
  hosted speech and the local hub, then the Vercel hub over a hotspot.
- **C7.2** Note battery life with a socket open versus closed, and tune the
  idle close.
- **C7.3** Firmware fork (optional): an engine badge and an approve button.

## Order and checks

C0.1–C0.3, then C1, C2 and C3, which reach a working simulator in both homes
with no hardware. Then C4 and C5, then C6. C7 starts when the board arrives.

After each step, run the gate, plus the live run on disk, PGlite and Postgres
for anything that touches the hub. Model calls use OpenRouter through the
existing `BOT_MODEL_*` settings; Haiku is the default.

## Open questions for the owner

- Which kinds of action may be approved by voice? (default above)
- The engine for the charm room: HQ's default, or a fixed one (Claude Code
  on the subscription)?
- Speech: hosted for the demo, with local (Speaches or whisper.cpp) as the
  fallback?
