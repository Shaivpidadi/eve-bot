#!/usr/bin/env bash
# Builds xiaozhi 2.6.0 for the Waveshare ESP32-S3-Touch-AMOLED-1.8 (v2) with
# the charm's patch and your character: a folder of <emotion>.png files with
# transparent backgrounds (README.md). Needs git and Docker; writes into ./out.
# Usage: ./build.sh [character folder, default ./character]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
character="$(cd "${1:-$here/character}" 2>/dev/null && pwd)" || { echo "No character folder: ${1:-$here/character}"; exit 1; }
ls "$character"/neutral.png >/dev/null 2>&1 || { echo "$character needs at least neutral.png"; exit 1; }
if ls "$character" | grep -viq '\.png$'; then echo "$character: PNG files only (transparent backgrounds)"; exit 1; fi
src="$here/out/xiaozhi"
board="waveshare/esp32-s3-touch-amoled-1.8-v2"
idf="espressif/idf:release-v6.1"

if [ ! -d "$src" ]; then
  git clone --depth 1 --branch v2.6.0 https://github.com/78/xiaozhi-esp32.git "$src"
  git -C "$src" apply "$here/xiaozhi-charm.patch"
fi
rm -rf "$src/character" && cp -R "$character" "$src/character"

docker run --rm -v "$src:/project" -w /project "$idf" bash -lc "python scripts/build.py $board"
docker run --rm -v "$src:/project" -w /project "$idf" bash -lc '
  python scripts/build_default_assets.py --sdkconfig sdkconfig \
    --output build/assets.bin \
    --builtin_text_font font_noto_sans_basic_30_4 \
    --emoji_collection /project/character \
    --esp_sr_model_path managed_components/espressif__esp-sr/model \
    --noto_fonts_path managed_components/78__xiaozhi-fonts \
    --max_size 0x800000'

echo "Built: $src/build/xiaozhi.bin and $src/build/assets.bin. Next: ./flash.sh"
