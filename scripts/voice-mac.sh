#!/usr/bin/env bash
# Local voice on a Mac, natively: Speaches (it hears and speaks) without Docker.
#
# Docker on a Mac runs Linux in a VM, and the Speaches image's ONNX Runtime is
# old: speaking a 52-letter sentence took about 2 s there, and 0.26 s natively
# with a current ONNX Runtime on an M4 Max; hearing went from 1.6 s to 0.55 s.
#
#   scripts/voice-mac.sh install    # once: Speaches and its two models, in $DIR
#   scripts/voice-mac.sh run        # serves http://127.0.0.1:$PORT/v1 (Ctrl-C stops)
#
# Then Settings → Voice → Local, address http://127.0.0.1:8000/v1 (docs/charm.md).
# DIR defaults to ~/.local/share/eve-bot/speaches; PORT to 8000. Needs uv
# (https://docs.astral.sh/uv/).
set -euo pipefail

DIR="${DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/eve-bot/speaches}"
PORT="${PORT:-8000}"
# The Speaches commit this was measured on; a newer one may need these fixes no longer.
COMMIT="993994f"
STT_MODEL="Systran/faster-whisper-small"
TTS_MODEL="speaches-ai/Kokoro-82M-v1.0-ONNX-int8"

[ "$(uname -s)" = "Darwin" ] || { echo "This is for a Mac; elsewhere run the Speaches image (docs/charm.md)."; exit 1; }
command -v uv >/dev/null || { echo "Needs uv: https://docs.astral.sh/uv/"; exit 1; }

serve() {
  cd "$DIR/src"
  # CPU over CoreML: CoreML takes only part of this int8 model and was slower. Models stay in $DIR.
  UNSTABLE_ORT_OPTS__EXCLUDE_PROVIDERS='["CoreMLExecutionProvider","TensorrtExecutionProvider","AzureExecutionProvider"]' \
    HF_HOME="$DIR/models" exec .venv/bin/uvicorn --factory --host 127.0.0.1 --port "$PORT" speaches.main:create_app
}

case "${1:-}" in
  install)
    mkdir -p "$DIR"
    if [ ! -d "$DIR/src/.git" ]; then
      git clone --quiet https://github.com/speaches-ai/speaches.git "$DIR/src"
    fi
    git -C "$DIR/src" fetch --quiet --depth 1 origin "$COMMIT" 2>/dev/null || true
    git -C "$DIR/src" checkout --quiet "$COMMIT"
    (cd "$DIR/src" && uv python install 3.12 >/dev/null && uv sync --quiet)
    # The pinned kokoro-onnx cannot find espeak's data on macOS, and the pinned ONNX Runtime
    # is about six times slower here: newer ones of both, in this venv only.
    uv pip install --quiet --python "$DIR/src/.venv/bin/python" --upgrade "kokoro-onnx>=0.6.1" "onnxruntime>=1.32"
    # The two models, fetched through Speaches itself while it runs once on the side.
    (serve >"$DIR/install.log" 2>&1 &)
    for _ in $(seq 1 60); do curl -s -o /dev/null -m 2 "http://127.0.0.1:$PORT/health" && break; sleep 2; done
    for model in "$STT_MODEL" "$TTS_MODEL"; do
      curl -s -f -X POST "http://127.0.0.1:$PORT/v1/models/$model" -o /dev/null && echo "model ready: $model"
    done
    pkill -f "uvicorn --factory --host 127.0.0.1 --port $PORT speaches.main:create_app" || true
    echo "Installed in $DIR. Start it with: scripts/voice-mac.sh run"
    ;;
  run)
    [ -x "$DIR/src/.venv/bin/uvicorn" ] || { echo "Not installed: scripts/voice-mac.sh install"; exit 1; }
    serve
    ;;
  *)
    echo "Usage: scripts/voice-mac.sh install | run"
    exit 1
    ;;
esac
