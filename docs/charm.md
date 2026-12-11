# The charm: setting one up

A charm is a small xiaozhi-esp32 board (built and tested for the Waveshare
ESP32-S3-Touch-AMOLED-1.8) that you hold a button on to talk to HQ. It runs
**stock xiaozhi firmware**: no build, no fork. The design is in
[plan/charm.md](plan/charm.md) and [decisions/0005](decisions/0005-charm-gateway.md).

## 1. Turn voice on (once)

Settings → Voice, as the owner:

| Setting | Value |
|---|---|
| Speech | ElevenLabs (or Hosted for OpenAI, or Local) |
| Speech API key | your ElevenLabs key |
| Voice | an ElevenLabs voice id (blank: a stock voice) |

Local works too, and costs nothing: run Speaches (it both hears and speaks)
and choose Local with its address, for example

| Setting | Value |
|---|---|
| Speech server address | `http://127.0.0.1:8000/v1` |
| Transcription model | `Systran/faster-whisper-small` |
| Speech model | `speaches-ai/Kokoro-82M-v1.0-ONNX-int8` |
| Voice | `af_heart` |

On a Mac, run it natively: `scripts/voice-mac.sh install` once, then
`scripts/voice-mac.sh run`. It is several times faster than Docker there
(measured on an M4 Max: a 52-letter sentence spoken in 0.26 s instead of
about 2 s, a short request heard in 0.55 s instead of 1.6 s), which is most
of the wait before the charm answers. Elsewhere, Docker:
`docker run -p 127.0.0.1:8000:8000 ghcr.io/speaches-ai/speaches:latest-cpu`,
then `curl -X POST localhost:8000/v1/models/<model>` once for each model.
Speaches cannot send Opus, so the hub asks it for WAV and encodes Opus
itself. whisper.cpp's server can hear for the charm if started **with
`--convert`** (it needs ffmpeg to read Ogg Opus), but it cannot speak.

## 2. Run the hub where the charm can reach it

**On your Mac:** run `npm start`. It runs the console on :3000 and the
charm's socket server on :4275; the charm needs to reach both.

- On the same Wi-Fi, use the Mac's address, for example `192.168.1.20`.
- Away from home, the charm needs an address it can reach from any network.
  The board cannot join a tailnet, but Tailscale Funnel gives this Mac a
  public `https://<name>.<tailnet>.ts.net`: install Tailscale, sign in, allow
  Funnel for the Mac in Tailscale's admin console, then run `npm run funnel`.
  It makes public only the charm's boot check and its socket (the console
  and everything else stay on this Mac), checks both through the public
  name, and prints the hub address to give the charm. While it is on, the
  Mac app gives a charm it sets up that address by itself. The Mac has to stay
  awake. `npm run funnel -- off` closes them. Never forward ports to the
  internet.
- macOS may ask whether Node can accept connections; say yes.
- With `npm run dev` instead, also run `npm run charm -- --hub http://127.0.0.1:3000`.

**On Vercel:** nothing extra. The socket is `/charm/v1/ws` on the same
deployment, on its production address (previews sit behind Deployment
Protection). A connection lasts at most 300 s on Hobby; the charm reconnects
on its next press.

## 3. Flash and point the charm

**With eve's build ([firmware/charm](../firmware/charm/README.md)) and a Mac,
use the eve app** ([mac/](../mac/README.md)); nobody joins the charm's Wi-Fi:

1. In the console, Settings → API clients → **Connect the Mac app**, and paste
   the code into eve on your Mac (once).
2. A new charm starts in set-up and shows "Set up with eve" and six digits;
   to set one up again, open Apps → Wi-Fi → Join a network on it.
3. In eve, **Add a charm**: choose it, type the six digits, choose its Wi-Fi
   (the charm lists what it hears, and says if a password is wrong), and
   name it. The charm restarts onto the network, reaches the hub and is
   paired: no code to type in the console. About ten seconds.

The app tells the charm the hub's address itself: a hub on the Mac at the
Mac's address on the network, a deployment at its own. **Use phone
instead** on the charm's screen turns Bluetooth off and opens the hotspot
below; Back returns to the network it knew. The code is the Bluetooth
link's password: three wrong tries and the charm shows a new one after
30 s; set-up ends by itself after ten minutes.

**Otherwise, with a phone and the charm's hotspot:**

1. Flash stock xiaozhi firmware for "Waveshare ESP32-S3-Touch-AMOLED-1.8"
   with the flasher in xiaozhi's guide (docs.xiaozhi.me, Firmware → Flashing).
   Building it yourself: ESP-IDF 6, board folder
   `main/boards/waveshare/esp32-s3-touch-amoled-1.8`.
2. On first start it opens a Wi-Fi network named `eve-XXXX`. Join it
   from your phone; the setup page opens at `http://192.168.4.1`. (The build
   in [firmware/charm](../firmware/charm/README.md) shows a QR code for it:
   scan it with the phone's camera and the page opens by itself. To add a
   network later, such as your phone's hotspot, open Apps → Wi-Fi → Join a
   network; the charm keeps several and joins whichever is in range. The
   button below the screen backs out of it to the network it knew.)
3. Choose your Wi-Fi. Under the advanced **OTA** settings, set **Custom OTA
   URL** to:
   - Mac: `http://<your Mac's address>:3000/bot/v1/charm/ota`
   - Vercel: `https://<your deployment>/bot/v1/charm/ota`
4. The charm restarts, asks the hub, and shows a six-digit code.

For the AMOLED 1.8 v2 there is an optional build with your own character and
the status bar clear of the rounded corners: [firmware/charm](../firmware/charm/README.md).

(Building your own firmware instead: `idf.py menuconfig` → Xiaozhi Assistant
→ Default OTA URL, `CONFIG_OTA_URL`. The setup page's value wins.)

## 4. Pair it

(Set up with the eve app, it is already paired.) Settings → Devices: type
the code (spaces are fine) and a name, then Pair.
Within a few seconds the charm is ready. If it is not, restart it.

Each time its socket opens, the hub asks the charm how it is
(`self.get_device_status`) and keeps its battery; the eve app shows it on the
charm's card, with a bolt while it charges.

## 5. Talk

Hold the button and let go when you are done; or tap it (or say the wake
word) and just talk: the hub hears when you stop (about 0.8 s of quiet), and
after 8 s of silence the charm goes back to sleep. After an answer it listens
10 s for a follow-up (no press needed), then sleeps.

- **What you hear:** HQ answers in a sentence or two, and the screen shows
  your words and the answer, starting with which model answered ("Claude ·").
- **Longer work:** it becomes a job; HQ says what it started.
- **While HQ works:** a few words at the top say what on ("Using your
  Mac...", "Starting a job...", "Searching..."), by the tool it called
  (firmware in this repo; stock firmware ignores them).
- **First time:** a charm's very first conversation opens with a hello, so
  you know set-up worked.
- **Questions:** when HQ needs you to choose ("Which calendar? Say Work or
  Home."), press and say the choice, or "never mind".
- **Approvals:** what waits for your OK (a change on your Mac, an email) is
  said and shown with Approve and Deny: say "approve" or "deny", or tap. Anyone
  near the charm can do that, as anyone holding it can. A Mac action that
  cannot be undone is always asked, and the charm says so; what can be undone
  runs without asking ([mac.md](mac.md)). A budget, or anything without
  choices, stays in the console. A question asked while an earlier turn waits
  on one hears that approval first: it runs once the approval is answered.
- **Meeting notes:** say "take notes" (or open Notes in Apps) and the charm
  records the meeting, up to an hour, on a yellow LIVE screen with a timer.
  The hub transcribes it in 30 s pieces as it goes; at Stop, HQ writes it up
  (summary, decisions, action items), saves it under `shared/notes/`, and says the
  main point. A recording cut off by Wi-Fi is still written up, as news.
- **Long turns:** while HQ works, the hub re-sends the thinking face every 30 s,
  so the board (which hangs up after 120 s of silence) stays on the line.

The charm's conversation is the `charm` thread in the console.

## When something is off

| What you see | Why, and what to do |
|---|---|
| The code never appears | The charm cannot reach the OTA URL. Check the address and port from a phone on the same Wi-Fi. |
| A code, but pairing does nothing | Check the hub log. The code lives 10 minutes; restart the charm for a new one. |
| Paired, but it never connects | The socket address it was given is not reachable: port 4275 locally, Funnel off or the Mac asleep, or Deployment Protection on Vercel. |
| Your words, then "Sorry, something went wrong" | The hub logs `[charm] <session>: <reason>`: voice off, a refused key, or a failed turn. |
| Silence after a long question | Turns over 240 s are handed off: "I'll tell you when it's done." |
| The hub was down when it started | Stock firmware then falls back to MQTT and cannot talk until it restarts. |

Revoking a charm in Settings → Devices stops it at once; it shows a new code
the next time it starts.

## Checking it without the board

`npm run qa` with `QA_JOBS=1` includes a stand-in board that pairs, asks
"What is the capital of Japan?" as real Opus packets, and checks the answer
and the audio pacing (`qa/checks/charm.mjs`).
