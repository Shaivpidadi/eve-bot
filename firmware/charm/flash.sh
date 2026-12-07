#!/usr/bin/env bash
# Writes the app (0x20000) and the assets with your character (0x800000) only, so the board keeps
# its Wi-Fi, OTA URL, pairing and theme (all in NVS). Needs esptool
# (pip install esptool). Usage: ./flash.sh [port]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
build="$here/out/xiaozhi/build"
port="${1:-$(ls /dev/cu.usbmodem* /dev/ttyACM* 2>/dev/null | head -1 || true)}"
if [ -z "$port" ]; then
  echo "Board not found on USB. Use a data cable, plug it into the computer directly,"
  echo "or hold BOOT while pressing reset to force download mode."
  exit 1
fi
esptool --port "$port" -b 921600 write-flash \
  0x20000 "$build/xiaozhi.bin" \
  0x800000 "$build/assets.bin"
