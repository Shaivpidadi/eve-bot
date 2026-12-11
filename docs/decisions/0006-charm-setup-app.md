# 0006 — Setting up a charm from the Mac app, over Bluetooth

- Status: accepted (Dec 9, 2026), after two rounds with Antigravity and Codex.
- Scope: how a new charm gets the home Wi-Fi, the hub's address and its pairing.

## Context

Today the owner joins the charm's own hotspot from a phone, picks the home
Wi-Fi on the page that opens, types the hub's OTA address into an advanced
field, then types the six-digit code the charm shows into the console. The
owner asked for the reverse: something that pops up and asks for the Wi-Fi,
like the apps that set up glasses or speakers, ideally inside an eve Mac app
that also holds the hub.

## Decision

1. **Transport: Bluetooth, protocomm with Security 2.** In setup mode the
   charm runs ESP-IDF's `protocomm` over BLE with Security 2 (SRP6a, then
   AES-GCM), all in IDF's core. Not xiaozhi's BluFi: its key exchange is
   unauthenticated, it logs the password, has no custom data, and AES-CTR with
   a CRC has no integrity. Not a home-made key exchange: SRP6a is a reviewed
   PAKE.
2. **The code on the screen is the password.** Entering setup mode, the charm
   draws a random six-digit code, makes the SRP salt and verifier for user
   `wifiprov` off the display task, and shows the code. A wrong code costs one
   online try; after three a new code is drawn and nothing is accepted for 30
   s; setup mode ends after 10 minutes. Seeing the screen is the proof of
   presence, so nobody nearby can push their own hub.
3. **Endpoints: our own, small, JSON inside the session.** `proto-ver`,
   `prov-session` (Security 2), and three of ours: `eve-scan` (networks the
   charm sees), `eve-hub` (`{v:1, ota}` in, validated and stored at NVS
   `wifi`/`ota_url`, the key the hotspot page writes; `{deviceId, clientId,
   stored}` out) and `eve-wifi` (`{ssid, password}` staged, then `apply`, then
   `status` until it reports joined *that* network, or failed and why). The
   handlers drive xiaozhi's own `SsidManager` and `WifiManager`. Espressif's
   phone app cannot set the hub's address, so it is not a goal; phones keep
   the hotspot. Order: hub stored and acknowledged, then Wi-Fi applied, then
   the app reads the final status, and only then does Bluetooth stop.
4. **Pairing without typing a code.** The app is signed in to the hub as the
   owner: the console's "Connect the Mac app" makes an API client with a new
   `devices` scope and hands it to the app by an `eve://` link; its secret
   goes to the Keychain. After the charm joins Wi-Fi and asks the hub, the app
   calls `POST /bot/v1/charm/devices/board {deviceId, clientId, name}`: the
   hub pairs the board waiting with exactly that identity (an unexpired
   pending record matching both), or answers with the device already paired
   to this workspace (setting up again). Pairing is made idempotent and safe
   against a crash between its two writes, for typed codes too. "Ready" in the
   app means the charm reached the hub after set-up began (`connectedAt`): its
   check at boot, since its socket opens only when someone talks to it.
5. **Hotspot stays, as a fallback, never at the same time.** Setup mode is
   Bluetooth by default; a button on the screen switches to the hotspot and
   QR for people without the app. Bluetooth is fully deinitialised whenever
   setup mode ends (joined, Back, timeout, failure), so normal use pays no RAM.
6. **The Mac app** is a SwiftUI menu bar app with one window, built from the
   repo by a script (SwiftPM, no Xcode project). First slice: Connect to the
   hub, Add a charm. Next: start and stop the hub as a LaunchAgent from the
   checkout (absolute node, `WorkingDirectory`, logs, throttling), the charm
   list, then the companion's status. (Dec 11, 2026: the charm list and the
   companion's status are in; the companion's own menu bar item is gone.)

## Testing without a person

The Swift client (SRP6a over a small, tested big-integer type; minimal
protobuf for the session messages) has two transports: BLE (CoreBluetooth) and the charm's
serial QA console, which forwards the same protocomm frames. Everything but
the thin BLE layer is tested end to end over USB against the real board, and
against Espressif's `esp_prov` as a reference. The BLE run needs macOS's
Bluetooth permission, which only the owner can grant, once; setup is not
called done until that run, including leaving and entering setup again,
passes on the real board. Firmware changes live in
`firmware/charm/xiaozhi-charm.patch`, never only in the ignored `out/`.

## Not solved here

A local hub speaks plain HTTP and `ws://` on the LAN, so the device token can
be read off the network, as it can today. TLS for a local hub is its own task.

## Risks

- Internal RAM: the board dips to ~8 KB free at boot. Measured on the board
  (Dec 9, NimBLE with host memory in PSRAM, protocomm + Security 2): 88 KB
  internal free with the charm idle, 49 KB (largest block 42 KB) while
  Bluetooth set-up runs, back to 88 KB when it stops, unchanged over three
  starts and stops. The hotspot costs about 12 KB.
- xiaozhi's station connects to saved networks by itself and owns the scan;
  the adapter serialises scans and checks the joined SSID is the one sent.
