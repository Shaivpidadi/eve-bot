"""The charm's QA console over its USB cable (muse_console.h in the patch).

    python3 qa.py /dev/cu.usbmodem101 "show settings" "wait:0.8" "snap:settings"

Each argument is a command: "snap:NAME" saves the screen to NAME.png,
"qr:NAME" reads the QR code in NAME.png as a phone would (needs
opencv-python), "wait:S" sleeps S seconds, and anything else goes to the
board as a line: state (the device's state, and whether the screen still
answers), wifiqr on|off (the Wi-Fi set-up code, staying on the network),
wipes on|off (off: sheets drawn whole, to tell a wipe's fault from the panel's),
wifisetup (as Apps > Wi-Fi > Join a network), back (as the button below),
caption <text> (as the hub's caption), alert <emotion>|<label>|<words> (as the hub's alert, a card), notes start|pause|resume|stop (as Notes' tile and buttons), imu <g>|real (a tilt read instead of the motion sensor's: -1 face down, 1 face up), level <0..100>|real (how loud the room is for Notes' bars), approve <tag\\nquestion\\nreason> (as the hub's approval, with its card and keys), plug <level> (as a battery just plugged in), press pwr|boot (the buttons above and below), wifi drop (lose the network; it reconnects), swipe up|down|left|right [slow], show face|chat|apps|settings|wifi|about, show app <n> (a tap on the open
Apps sheet), status idle|listening|speaking, chat user|assistant <text>,
emotion <name>, tap approve|deny, and perf: frame timing since the last
perf (each frame as interval/render ms/thousand pixels redrawn), free PSRAM
and how many faces are ready. Needs pyserial. Opening the
port leaves the board running: it does not touch DTR or RTS, which reset it.
"""
import base64, struct, sys, time, zlib
import serial

port = sys.argv[1]
p = serial.Serial(port, 115200, timeout=0.2)

def read_until(pred, seconds):
    end = time.time() + seconds; buf = b""; lines = []
    while time.time() < end:
        buf += p.read(8192)
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            text = line.decode("utf-8", "replace").strip()
            lines.append(text)
            if pred(text):
                return lines
    return lines

for cmd in sys.argv[2:]:
    if cmd.startswith("wait:"):
        time.sleep(float(cmd[5:])); continue
    if cmd.startswith("qr:"):
        import cv2
        text = cv2.QRCodeDetector().detectAndDecode(cv2.imread(cmd[3:] + ".png"))[0]
        print(cmd, "->", repr(text) if text else "NOT READ"); continue
    if cmd.startswith("snap:"):
        p.reset_input_buffer(); p.write(b"snap\n")
        lines = read_until(lambda t: t.startswith("SNAP END") or t == "SNAP FAIL", 60)
        chunks = [l[5:] for l in lines if l.startswith("SNAP ") and not l.startswith(("SNAP END", "SNAP SIZE"))]
        data = b"".join(base64.b64decode(c) for c in chunks)
        end = [l for l in lines if l.startswith("SNAP END")]
        ok = end and int(end[0].split()[2]) == len(data)
        size = [l for l in lines if l.startswith("SNAP SIZE")]
        if size and ok:
            w, h = map(int, size[0].split()[2:4])
            px = bytearray()
            for run, colour in struct.iter_unpack("<HH", data):
                px += struct.pack("<H", colour) * run
            data = bytes(px)
            rows = []
            for y in range(h):
                row = bytearray(b"\0")
                for (c,) in struct.iter_unpack("<H", data[y * w * 2:(y + 1) * w * 2]):
                    row += bytes(((c >> 11) * 255 // 31, ((c >> 5) & 63) * 255 // 63, (c & 31) * 255 // 31))
                rows.append(bytes(row))
            chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
            png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b"")
            open(cmd[5:] + ".png", "wb").write(png)
        print(cmd, "ok" if ok else "BAD", len(data)); continue
    p.reset_input_buffer(); p.write((cmd + "\n").encode())
    lines = read_until(lambda t: t.startswith("QA "), 5)
    print(cmd, "->", next((l for l in lines if l.startswith("QA ")), "no answer"))
