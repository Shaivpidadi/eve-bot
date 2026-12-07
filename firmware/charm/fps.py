"""Frame rate of every transition on the charm, over its USB cable (the QA console's "perf").

    python3 fps.py /dev/cu.usbmodem101

For each transition it resets the counters, starts it, waits for it to end and
reads them back: fps is LVGL's refresh passes per second while anything
animated (a frame that never came counts against it; a change drawn once,
such as a blink, shows "once" and must render within two frames), late is how many passes
came more than 16.7 ms after the last (that frame below 60 fps), worst is the
longest gap, and render the slowest frame from the first pixel drawn to the
last sent. Exits 1 when any transition averages below 60 fps; single late
passes are listed, not failed: on this board a few remain (see README.md).
Needs pyserial. Opening the port leaves the board running.
"""
import re, sys, time
import serial

FLOOR_FPS = 60.0
p = serial.Serial(sys.argv[1], 115200, timeout=0.2)


def send(line):
    p.reset_input_buffer()
    p.write((line + "\n").encode())
    end, buf = time.time() + 5, b""
    while time.time() < end:
        buf += p.read(8192)
        for raw in buf.split(b"\n"):
            text = raw.decode("utf-8", "replace").strip()
            if text.startswith("QA "):
                return text[3:]
    return ""


# name, set-up commands (not measured), the command that starts it, seconds to let it run
TRANSITIONS = [
    ("idle: walks off and back", ["show face", "status idle", "emotion neutral"], "wander", 7.0),
    ("idle: a blink", ["emotion neutral"], "blink", 1.0),
    ("listening ring", ["status idle"], "status listening", 1.0),
    ("words heard: it paces", ["status idle"], "chat user What is on today?", 2.0),
    ("answering: runs back", [], "status speaking", 1.5),
    ("done: back to waiting", [], "status idle", 0.8),
    ("emotion change", ["status idle"], "emotion happy", 1.0),
    ("apps sheet in", ["show face"], "show apps", 1.0),
    ("an app opens (a tap)", [], "show app 1", 1.0),
    ("back to the face", [], "show face", 1.0),
    ("chat sheet in", [], "show chat", 1.0),
    ("chat sheet out", [], "show face", 1.0),
    ("approval buttons", ["status idle"], "status Approve?", 1.0),
]

bad = 0
print(f"{'transition':26} {'fps':>6} {'late':>8} {'worst':>6} {'render':>7}  frames")
for name, setup, start, seconds in TRANSITIONS:
    for line in setup:
        send(line)
    time.sleep(0.8)
    send("perf")
    send(start)
    time.sleep(seconds)
    out = send("perf")
    m = re.search(r"frames (\d+).*slowest-render (\d+)ms.*fps (\d+\.\d)\s+loop-late (\d+)/(\d+)\s+loop-worst (\d+)ms", out)
    if m is None:
        print(f"{name:26} no answer: {out[:120]}")
        bad += 1
        continue
    frames, render, fps, late, passes, worst = int(m[1]), int(m[2]), float(m[3]), int(m[4]), int(m[5]), int(m[6])
    # A change drawn once (a blink, the ring) animates nothing: its render time is what counts.
    once = passes == 0 and frames <= 2
    ok = fps >= FLOOR_FPS or (once and render <= 1000 / FLOOR_FPS * 2)
    bad += 0 if ok else 1
    print(f"{name:26} {'once' if once else f'{fps:.1f}':>6} {late:>3}/{passes:<4} {worst:4}ms {render:5}ms  {frames}{'' if ok else '  BELOW 60'}")
send("chat user .")   # words heard take the approval's buttons down, as an answer by voice would
send("status idle")
send("emotion neutral")
mem = re.search(r"psram-free (\d+)K.*internal-free (\d+)K", send("perf"))
if mem:
    print(f"free: PSRAM {mem[1]}K, internal {mem[2]}K")
sys.exit(1 if bad else 0)
