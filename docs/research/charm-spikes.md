# Charm spikes C0.1 to C0.3 (Dec 2, 2026)

For [../plan/charm.md](../plan/charm.md). What was read or run, and what each
spike decided.

## C0.1 WebSockets in both homes

**Read:** `@vercel/functions` 3.10.2, `websocket/index.js`.

- `upgradeWebSocket` takes `{ req, socket, head }` from
  `getContext().upgradeWebSocket()`. That is the request context only
  Vercel's runtime installs (`Symbol.for("@vercel/request-context")`).
  Anywhere else it throws "not available in the current runtime
  environment".
- It hands the handler a plain `ws` `WebSocket`. Its default `maxPayload` is
  256 KiB, and a handler that throws closes the socket with 1011.

**Decided:**

- **Vercel:** a Next.js route handler at `/charm/v1/ws` calls
  `upgradeWebSocket`.
- **Local:** a small `ws` server of our own. `next start` cannot upgrade,
  and wrapping Next.js in a custom server would replace `next start` for
  every local user.
  - It runs from TypeScript through `tsx`, which is already a dependency
    (`npm run export` uses it). `scripts/start.mjs` starts it, and dev starts
    it with `npm run charm`.
  - It listens on the agent's port plus one (4275 by default), so there is no
    new environment variable.
  - The device never needs to know: check-version hands it the full socket
    URL.
- **The core sees the same object in both homes,** a `ws` `WebSocket`. Its
  tests use a fake with the same `send`, `close`, `on` and `ping`.
- **The gateway never opens the store.** The console, eve and the socket
  server are separate processes locally, and PGlite allows one process per
  directory.
  - Everything goes through eve's HTTP API: the device's session, turns,
    approvals, the outbox.
  - The device token unlocks `/bot/v1/charm/session`, which returns a
    short-lived API token for the rest.

**Not run:** a production deploy (no pushes or deploys for now). Still open:
the 300 s cap, ping through Vercel's proxy, and Deployment Protection on
previews (`VERCEL_AUTOMATION_BYPASS_SECRET` if a preview must take the
device).

## C0.2 Opus with the real providers

**Fixture:** macOS `say`, then ffmpeg `libopus`, 16 kHz mono, 60 ms, voip,
24 kb/s. That gives 2.3 s of Ogg Opus, as the device would send it once
wrapped.

**Transcription of that Ogg Opus:**

| Provider | Result |
|---|---|
| ElevenLabs Scribe (`scribe_v1`, the account's Creator plan) | "What is on my calendar tomorrow morning?" exactly |
| whisper.cpp `whisper-server`, base.en, no `--convert` | "Invalid request": it cannot read Ogg Opus |
| whisper.cpp with `--convert` (ffmpeg) | Exact transcript |

**Speech in Opus:**

| Provider | Result |
|---|---|
| ElevenLabs | `output_format` `opus_48000_{32..192}` only; 24 and 16 kHz are rejected. Ogg, OpusHead input rate 48000, pre-skip 312, 20 ms packets (TOC config 15, one frame each), 42 to 102 bytes. |
| OpenAI `/audio/speech` `opus` | Not measured: there is no OpenAI key here. |

**Decided:**

- **Uplink:** packets are wrapped in Ogg and sent as `audio/ogg`. ElevenLabs
  and whisper.cpp with `--convert` both read it, so no WASM decoder is needed
  for version 1. The local how-to says to run whisper-server with
  `--convert`.
- **Downlink:** the server `hello` declares `"sample_rate": 24000`,
  `"frame_duration": 20`.
  - An Opus decoder plays any packet at the rate it was opened with, so
    48 kHz-coded 20 ms packets play on a 24 kHz decoder.
  - Pacing is 20 ms per packet, after three buffered.
  - To confirm on the board (C0.4): the firmware sizes its decode buffer from
    our `frame_duration`.
- **ElevenLabs** joins the speech module as an adapter of its own,
  `BOT_VOICE=elevenlabs`.
  - It reuses `BOT_VOICE_KEY`; the voice id goes in `BOT_VOICE_NAME`.
  - Models: `scribe_v1` to listen, `eleven_flash_v2_5` to speak.
  - `speak` gains a format option: MP3 for the console, Opus for the charm.

## C0.3 Activation (xiaozhi `ota.cc`, `docs/ota.md`)

- **The activation request.**
  - URL: `<ota_url>` plus `activate`, with a slash added when missing.
  - `POST`, with the check-version headers and **no `Authorization`**.
  - A board with a printable serial in eFuse `USER_DATA` sends
    `{"algorithm":"hmac-sha256","serial_number","challenge","hmac"}`, using
    the `HMAC_KEY0` slot.
  - Every other board (expected for a hobby board) sends `{}` with
    `Activation-Version: 1`. **It proves nothing**, and it still enters
    activation only if the check-version answer had a `challenge`.
- **Polling.**
  - 202 means pending, and it retries in 3 s.
  - Any other failure retries in 10 s.
  - 200 means done, and the device runs check-version again.
  - There is no overall timeout. A button press cancels.
- **The token.**
  - The device stores every key of `"websocket"` in NVS.
  - But it **only uses WebSocket if the current check-version answer had
    `"websocket"`**. Otherwise it falls back to MQTT.
  - It never sends the token back to check-version.

**Decided (the plan's C2, confirmed):**

- Check-version answers a paired device with `"websocket"` on every boot.
  The token is sealed, not hashed, and returned only when both `Device-Id`
  and `Client-Id` match the record.
- An unpaired device gets `"activation": {"code", "message", "challenge"}`.
  The challenge is random and only used to enter the flow; we do not check
  an HMAC, because our board cannot make one.
- `/activate` answers 202 until the owner enters the code in Settings →
  Devices, then 200.
- If the hub is unreachable at boot, the device cannot talk (MQTT fallback)
  until the next boot. The how-to says so.
