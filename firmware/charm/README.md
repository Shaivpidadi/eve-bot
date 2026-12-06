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
| Idle | The character, full size, centred; "Ready" at the top |
| Listening | A red ring (#E53935) along the screen's edge; no text |
| Your words heard | Ring off; the character eases up and shrinks; your words under it, in grey; a purple dot (#E07BFF) breathing every 1.6 s at the top |
| Answering | The character stays up (it eases there in 300 ms); the reply under it (#D8D2FF), in 20 px text as Muse's small captions; a green dot (#6FF0BF) breathing every 0.96 s |
| Done | The character eases back; the text clears |

**Smoothness.** LVGL draws up to 60 fps (the panel's rate; its 40 MHz QSPI
bus allows no more). A transparent PNG is too slow to blend every frame on
this chip, so each one is flattened once onto the screen's background, at
full size and at the answering size, and frames become plain copies (about
10 ms). Motion is whole pixels, so the idle breath is a 16 px rise and fall
over 2.8 s, and LVGL scales only during the 300 ms move.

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

Settings has the volume, the brightness (both kept across restarts) and a
restart. Wi-Fi shows the network, its signal and the address; **Join a
network** opens the charm's own hotspot: join it from a phone and pick a
network on the page it shows. About has the version, battery, address, free
memory and MAC. When the charm listens, thinks or answers, the face comes back.
Stock firmware sent that button's press to Waveshare's launcher partition,
which this build does not have.

## The character folder

One PNG per emotion, named for it, with a **transparent background** so the
screen shows through around the character. `neutral.png` is required; any
emotion without a file falls back to it. About 160 px across suits the
368×448 screen.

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

**Power.** On battery the screen dims after a minute idle, and a touch or a
button wakes it. Stock firmware also powered the charm off after five
minutes, after which only PWR could start it again; this build stays on. Hold
PWR 4 s to power it off.

**QA over USB.** With the board on its USB cable, `qa.py` drives a small
console in the firmware: it opens any sheet or app, sets the face's state,
and saves the screen as a PNG, so a change to the screen can be checked
without a finger on it:

```sh
python3 qa.py /dev/cu.usbmodem101 "status speaking" "chat assistant Hello." "snap:reply"
```

`perf` measures smoothness: `qa.py PORT perf "show apps" wait:0.6 perf` lists
each frame of the slide. Slides and emotion changes run at about 20 ms a
frame; the character easing up or down as a reply starts is the slowest
(about 40 ms a frame), because it is scaled while it moves.

## Fixed upstream crashes

On this board, stock xiaozhi 2.6.0 aborts when the AXP2101 power chip does
not answer an I2C read or write in time: while polling the power button (in
testing, about one wake in six) and when clearing its interrupt bits at boot
(after a USB reset it could reboot in a loop). The patch retries those and
goes on instead, and every I2C read and write gets three tries before it
gives up.
