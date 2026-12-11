# Charm firmware: your own character on the AMOLED 1.8

Optional. Stock xiaozhi firmware works as a charm ([docs/charm.md](../../docs/charm.md));
this build changes how the Waveshare ESP32-S3-Touch-AMOLED-1.8 (v2: CO5300
panel, AXP2101) looks, and shows a character you bring in place of emoji.

- **Corners:** the panel's corners are rounded, and stock firmware puts the
  Wi-Fi and battery icons in them. The status bar comes down 22 px and in 12%.
- **Your character:** no character ships with this repository. Put yours in
  `character/` (ignored by git), or pass any folder to `build.sh`.
- **A face like Muse's:** the screen follows Meta's Muse Charm
  ([muse-gadget-sdk](https://github.com/facebookincubator/muse-gadget-sdk),
  `muse_ui.c`, `muse_mic_ring.h`, `muse_turn_dot.h`):

| Moment | Screen |
|---|---|
| Idle | The character, full size, centred; "Ready" at the top. It blinks every 2-5 s, and every 20-45 s walks off one side and back in from the other. Asleep (power save) it stays put |
| Listening | A red ring (#E53935) along the screen's edge; no text |
| Your words heard | Ring off; the character paces while it thinks; a purple dot (#E07BFF) breathing every 1.6 s at the top |
| Answering | The character runs back to the middle; a green dot (#6FF0BF) breathing every 0.96 s |
| Done | It waits again |
| News (an alert) | A card, as Muse's heads-ups: the alert's title as a label at the top (green good news, amber a warning, purple anything else), its words large under it, the character small below. A touch, the button below, or a conversation puts it away; it goes by itself after 2 minutes, and it lights a dark screen |
| Notes (a meeting) | The whole screen yellow, as Muse's: a mic and the character at the top, LIVE (or PAUSED) and the time recorded, Pause and Stop under them. The button above (PWR) pauses and resumes, so does laying it face down and picking it up; the button below (BOOT) stops it |
| Checking in | Nothing: idle, it visits the hub quietly every 5 minutes (15 on battery), the screen left as it was. News or an approval waiting comes back as a card; with none, it hangs up after 8 s |
| An approval | The character eases up and shrinks; the question on a card, Approve and Deny under it |
| Wi-Fi set-up | A QR code: a phone's camera joins the charm's hotspot and opens its set-up page |
| Off its network | "No Wi-Fi" where "Ready" (or the clock) was, as soon as it drops, and "Ready" again when it is back |
| Just plugged in | The character smiles for 3 s and "Charging, 54%" shows at the top |
| Battery low | At 15% and again at 5%: a sad face and "Battery low, 9%" for 6 s, on a lit screen; again only after charging or 20% |
| HQ working | Over the thinking dot, a few words on what it is doing ("Using your Mac..."), sent by the hub as a `caption` |
| Turned face down | While it listens or talks, it stops, as the button below would (the QMI8658 motion sensor; only a turn over counts, not a charm already lying face down) |

The conversation is not written on the face: swipe down for the chat, which
keeps it and fills in as it talks. The charm's own notes (an alert, set-up
hints) still show. The QA console's `swipe up|down|left|right` drags a finger
through LVGL's own gestures, so swipes are tested as a hand makes them.

**Smoothness: 60 fps, not 120.** The CO5300 panel refreshes itself at about
60 Hz. This board does not wire its TE (tearing) line to the chip, so the rate
cannot be measured or synced from here, and nothing in its start-up commands
picks another one. The bus is QSPI at 40 MHz, as Waveshare sets it: 4 bits a
clock, 20 MB/s. A whole 368×448 frame (330 KB in RGB565) takes 16.5 ms to send,
so the bus alone allows about 60 full frames a second. 120 would need twice
that, and the panel would not show them anyway. So the target is 60 fps, for
every animation, drawn as partial updates:

- **The loop:** a 1 ms FreeRTOS tick (it was 10 ms) and LVGL's clock read from
  the microsecond timer (it advanced in 5 ms steps). Together those had held
  every frame to 20 ms, or 50 fps. Refresh period 14 ms: the LVGL port adds 1 ms
  a pass, so frames come every 15-16 ms.
- **Two draw buffers:** the next strip is drawn while the bus sends the last.
- **The character:** a transparent PNG is too slow to blend every frame, so
  each one is flattened once onto the background, at full size and at the
  answering size, and frames are plain copies (about 10 ms). All 21 are made
  soon after start, so none stops the screen to decode later. During the
  300 ms move between the sizes, each frame is a nearest-neighbour copy at that
  frame's size (at most 5 ms), never LVGL's own scaling (25-40 ms a frame).
  The move starts one frame after the words that cause it. A walk moves it in
  whole pixels, and its steps are flattened copies too, so it costs what a
  move does.
- **The listening ring** is four windows along the edges onto one rounded
  border, so showing it redraws 50K pixels, not the whole screen (26 ms).
- **Approve and Deny** come in after the character has moved up, and the
  question moves above them one frame later, so the three never share a frame.

**Swipes and the button.** As on Muse, sheets come over the face. They wipe
in from an edge rather than slide: a sliding sheet redraws the whole screen
each frame, 25-50 ms on this chip, while a wipe draws only the strip its edge
passed over, 2-4 ms, so it keeps up with the screen.

| Do | Get |
|---|---|
| Swipe down on the face | Chat: the last 20 lines, yours on the right, the replies on the left; swipe down to read back, up to close |
| Swipe up on the face | Apps: Chat, Settings, Wi-Fi, About; swipe down to close |
| Swipe right in an app, or tap its arrow | Back to Apps |
| Press the button below the screen (PWR) | Back: out of an app, then the sheet; with nothing open, it cancels the conversation |
| Tap Approve or Deny | Answers an approval waiting on the hub (status "Approve?"), as saying "approve" or "deny" would; it reconnects if it must |

Settings has the volume and the brightness, **Silent** (alerts such as news,
an approval or an error show without their sound; answers are still spoken)
and when the screen goes dark, all kept across restarts. Wi-Fi shows the network, its signal and the address; **Join a
network** opens the charm's own hotspot: join it from a phone and pick a
network on the page it shows. Changed your mind? The button below (or a
swipe right or down) closes the hotspot and it joins the network it knew. About has the version, battery, address, free
memory and MAC, and Restart. When the charm listens, thinks or answers, the face comes back.
Stock firmware sent that button's press to Waveshare's launcher partition,
which this build does not have.

## The character folder

One PNG per emotion, named for it, with a **transparent background** so the
screen shows through around the character. `neutral.png` is required; any
emotion without a file falls back to it. About 160 px across suits the
368×448 screen.

**Poses (optional),** the same size as the emotions: `blink` (neutral, eyes
shut), and `walk-r1` to `walk-r4`, `walk-l1` to `walk-l4`: four frames each
way, looking where it goes, as contact, passing, contact, passing. On a
passing frame the firmware lifts the character by one of its own pixels:
pixel art drawn in clean square blocks is measured for its block size;
anything else is lifted a thirty-second of its height. Draw the standing leg
that much longer there and the foot stays on the ground. Frames follow the distance walked (one every 12 px,
22 px running), so the feet never slide. Without them the character slides when it
walks and does not blink. The QA console's `blink` and `wander` start either
now.

The names the hub and firmware use:

```
neutral happy laughing funny sad angry crying loving embarrassed surprised
shocked thinking winking cool relaxed delicious kissy confident sleepy silly
confused
```

## Build and flash

```sh
./build.sh [folder]   # xiaozhi v2.6.0 + xiaozhi-charm.patch, in espressif/idf:release-v6.1
./flash.sh [port]     # app at 0x20000, assets with your character at 0x800000
```

`flash.sh` leaves NVS alone, so Wi-Fi, the OTA URL, pairing and theme stay.
Back up the flash once before the first time
(`esptool read-flash 0 0x1000000 backup.bin`).

**Power.** On battery the screen dims after a minute idle and goes dark
after five (Settings → "Dark after": 2 min, 5 min, or never); a touch or a
button wakes it. Black is off on an AMOLED, so a dark screen is most of what
a waiting charm can save; the radio stays up, so it still answers at once.
Stock firmware powered the charm off after five minutes, after which only PWR
could start it again; this build stays on.

**Stuck?** Holding PWR 4 s powers it off at any time, set-up included: the
power chip does it, not the firmware. In set-up, PWR (or a swipe right) goes
back to the network it knew; a new charm's set-up times out on its own.

**QA over USB.** With the board on its USB cable, `qa.py` drives a small
console in the firmware: it opens any sheet or app, sets the face's state,
and saves the screen as a PNG, so a change to the screen can be checked
without a finger on it:

```sh
python3 qa.py /dev/cu.usbmodem101 "status speaking" "chat assistant Hello." "snap:reply"
```

`perf` measures smoothness: `qa.py PORT perf "show apps" wait:0.6 perf` lists
each frame of the slide, and `fps` (LVGL's passes a second while anything
animates, so a frame that never came counts), the passes slower than 60 fps
and when they came. `fps.py PORT` runs every transition and prints a table.
Measured on the board, Dec 6 2026 (before these changes, 25-55 fps):

| Transition | fps | Passes over 16.7 ms |
|---|---|---|
| Idle: walks off and back | 65.9 | 3 of 475 (worst 17 ms) |
| Idle: a blink | 65.8 | 3 of 69 (worst 17 ms) |
| Listening ring | once | drawn in 16 ms |
| Words heard: it paces | 66.1 | 5 of 147 (worst 26 ms) |
| Answering: runs back | 66.3 | 2 of 126 (worst 17 ms) |
| Done: back to waiting | 69.4 | 0 of 14 |
| Emotion change | once | drawn in 8 ms |
| Apps sheet in | 65.2 | 1 of 33 (25 ms) |
| An app opens (a tap) | 63.2 | 1 of 20 (22 ms) |
| Back to the face | 65.8 | 0 of 80 |
| Chat sheet in | 65.7 | 1 of 33 (20 ms) |
| Chat sheet out | 65.0 | 1 of 79 (24 ms) |
| Approve and Deny | 65.5 | 3 of 92 (worst 22 ms) |

Every transition averages above 60 fps. A few single passes still run long.
Most are 17-20 ms, from other tasks on the chip. The worst, 31 ms, is the
first frame of a reply, while the words heard are laid out. `fps.py` fails
only when an average drops below 60.

## Never stuck speaking

If the board is speaking with nothing left to play and no audio has come for
90 s (longer than the server ever waits on a voice), it closes the
connection and goes idle on its own, so the wake word works again. The serial
log says `Speaking with nothing to play for 90 s: going idle`.

## Fixed upstream crashes

On this board, stock xiaozhi 2.6.0 aborts when the AXP2101 power chip does
not answer an I2C read or write in time: while polling the power button (in
testing, about one wake in six) and when clearing its interrupt bits at boot
(after a USB reset it could reboot in a loop). The patch retries those and
goes on instead, and every I2C read and write gets three tries before it
gives up.

## Credits and licenses

- **[xiaozhi-esp32](https://github.com/78/xiaozhi-esp32)** (MIT License,
  Copyright (c) 2025 Shenzhen Xinzhi Future Technology Co., Ltd.): the
  firmware this builds. `build.sh` downloads v2.6.0 unchanged and applies
  `xiaozhi-charm.patch`, which modifies its files and adds the `muse_*.h`
  files; the patched code stays under its MIT License.
- **[muse-gadget-sdk](https://github.com/facebookincubator/muse-gadget-sdk)**
  (Apache License 2.0, Meta): the face, mic ring, turn dot, sheets and chat
  follow its UI (`muse_ui.c`, `muse_mic_ring.h`, `muse_turn_dot.h`),
  rewritten here for xiaozhi's LVGL display. The changes are this patch's:
  the layout is fitted to this round-cornered AMOLED, and the turn states
  come from eve.
- **Your character** is yours: none ships with this repository.
