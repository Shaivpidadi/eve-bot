# 0005: The charm, a xiaozhi device on one gateway for Vercel and local

- Status: proposed (Dec 2026). Becomes accepted once spikes C0.1 to C0.3 in
  [../plan/charm-plan.md](../plan/charm-plan.md) report.
- Scope: the charm, a pocket xiaozhi-esp32 device, as a channel into the hub.
  Also how the hub pushes to the charm and to the Mac companion (0004).

## Facts this rests on

From xiaozhi-esp32 `main` (`docs/websocket.md`, `ota.cc`, `application.cc`,
`websocket_protocol.cc`, `docs/mcp-usage.md`), read Dec 2, 2026:

- **Pointing the device at a server.** At boot the device POSTs to its
  check-version URL. That is `ota_url` in NVS, or `CONFIG_OTA_URL` at build
  time. It sends `Device-Id` (MAC) and `Client-Id` (UUID) headers.
  - The response's `"websocket": {"url", "token", "version"}` is saved and
    used for every conversation.
  - `"activation": {"code", "message", "challenge", "timeout_ms"}` shows a
    code on screen and polls `<ota_url>/activate` (202 means pending, 200
    means done).
  - If both `mqtt` and `websocket` are present, MQTT wins, so we never send
    `mqtt`.
- **The socket.** It opens on demand (wake word or button), not at boot. It
  stays open after a conversation until the server closes it or the network
  drops. It never reconnects by itself: the next wake opens it again. It
  answers pings.
  - Headers: `Authorization: Bearer <token>`, `Protocol-Version`,
    `Device-Id` and `Client-Id`.
  - The first message is `hello`. The server's `hello` must arrive within
    about 10 s.
- **Audio.** Binary frames carry raw Opus packets with no container in
  protocol v1. Uplink is mono 16 kHz in 60 ms frames. The downlink rate is
  set by the server's `hello` (16 or 24 kHz).
- **What the server can send.**
  - `stt` (shown as the user's words), `tts` `start` / `sentence_start` with
    `text` (subtitle) / `stop`, `llm` (emotion), `alert` (title, message,
    emotion, with a buzz), `system` `reboot`.
  - `mcp` JSON-RPC calls to the device's tools: volume, brightness, theme,
    status.
  - No message puts arbitrary text on screen, other than subtitles and
    alerts.
- **Vercel** (docs, Dec 2026): Functions accept WebSockets on all plans,
  through `upgradeWebSocket` from `@vercel/functions` (3.10.2 is already in
  the tree).
  - A connection lasts at most the function's `maxDuration`: 300 s on Hobby,
    up to 800 s on Pro.
  - It is pinned to one instance, with no fan-out between instances.
  - Idle sockets cost memory but no CPU.
  - Locally the Next.js API runs under `vc dev`, not `next dev`.

## Decision (proposed)

1. **One gateway, two adapters.** The charm protocol lives in a
   transport-free core (`agent/lib/charm/`): frames in, frames and hub calls
   out. It is tested with a fake socket. Two thin adapters feed it.
   - On Vercel: a Next.js route handler using `upgradeWebSocket`.
   - Locally: the same route if C0.1 shows it works under `next start`;
     otherwise a `ws` server that `scripts/start.mjs` starts beside the
     console.
   - Both are reached at `/charm/v1/ws`, so the device never knows which
     home it talks to.
2. **The gateway is a client of the hub, not part of it.** It runs a turn
   the way the console does: `POST /bot/v1/rooms/:room/messages`, then it
   follows `/rooms/:room/stream`. It answers approvals through the same
   route, with an API token (track T) minted for the device.
   - Nothing in eve or the job system changes.
   - Pinning does not matter: the turn's events come from eve's durable
     session, not from the instance holding the socket.
3. **The hub's own check-version endpoint points the device at us.**
   - `POST /charm/v1/ota` answers with `websocket` (URL and device token) and
     `server_time`.
   - For an unpaired device it answers with `activation` instead: a six-digit
     code shown on the charm, which the owner enters in Settings → Devices.
     That is xiaozhi's own pairing flow, so stock firmware pairs.
   - The device token is long-lived and revocable, stored as a hash under the
     workspace (`auth/devices/<ws>/<id>.json`), like an API client. The
     firmware only re-reads it at boot, so a 15-minute JWT cannot work here.
   - `Device-Id` is a MAC address and proves nothing: the token decides.
4. **Opus without a native codec.**
   - Uplink packets are wrapped in an Ogg container (CRC and page headers,
     pure JS) and sent to the speech service as `audio/ogg`.
   - Downlink asks the speech service for `opus`, splits its Ogg pages back
     into packets, and sends one binary frame per packet. The server
     `hello` names the packet duration and rate.
   - A WASM encoder is the fallback, only for a provider that cannot return
     Opus (C0.2).
5. **Sockets are short; news waits in an outbox.**
   - The hub closes a charm socket after 45 s without a turn. This saves
     memory on Vercel, lets the device sleep, and stays under the 300 s cap.
   - Anything for the charm while it is offline goes to a per-device outbox
     document: a job done, an approval waiting. It is delivered as an `alert`
     on the next wake.
   - Urgent news also goes to Telegram or web push, which already exist.
6. **Pushing while a socket is open.** A socket handler watches its device's
   outbox, and the Mac companion's call queue (0004):
   - on Postgres with `LISTEN`/`NOTIFY` over the unpooled URL;
   - on Blob or disk by reading the document every 2 s.
   - The same watcher lets the Mac companion hold a WebSocket instead of
     polling over HTTP. This replaces 0004's adaptive polling, while the call
     documents and single claim stay as they are.
7. **Approving by voice is opt-in per kind of action.**
   - The charm reads out what will happen and accepts a spoken "approve"
     only for kinds the owner allowed in Settings (default: messages to
     known people).
   - Deletes, purchases and any change on the Mac need the console or
     Telegram. Anyone near the device can speak.
8. **Who is answering.**
   - Stock firmware has no field for it. The first subtitle of each reply
     names the engine ("Claude ·"), and `llm` sets the face.
   - A firmware change for a proper badge and an on-screen approve control
     is a separate, later track.

## Consequences

- Same code and URL shape in both homes. What differs:

  | | Vercel | Local |
  |---|---|---|
  | Socket length | 300 s or 800 s cap | No cap |
  | Push to an open socket | `NOTIFY` or polling | In-process |
  | Reachable from outside | Production URL only; previews sit behind Deployment Protection | Tailscale, never a public port |

- Hands-free wake word in `auto` mode may need voice-activity detection on
  the hub, which needs Opus decoding. Version 1 uses the button (`manual`
  mode). C0.5 checks what the board does.
- The charm is a channel, not a new computer: it shares the team's computer
  and logins like Telegram does.
