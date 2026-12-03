#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

cargo build -p ka-wasm --target wasm32-unknown-unknown --release

WASM_BINDGEN="$(command -v wasm-bindgen || true)"
if [ -z "$WASM_BINDGEN" ]; then
  WASM_BINDGEN="$(find "$HOME/.cache/worker-build" -maxdepth 2 -name wasm-bindgen -type f 2>/dev/null | head -n1 || true)"
fi
if [ -z "$WASM_BINDGEN" ]; then
  echo "error: wasm-bindgen binary not found (install wasm-bindgen-cli or check ~/.cache/worker-build)" >&2
  exit 1
fi

OUT_DIR="$ROOT/ui/src/wasm"
mkdir -p "$OUT_DIR"
"$WASM_BINDGEN" --target web --out-dir "$OUT_DIR" "$ROOT/target/wasm32-unknown-unknown/release/ka_wasm.wasm"

WASM_OPT="$(command -v wasm-opt || true)"
if [ -z "$WASM_OPT" ]; then
  WASM_OPT="$(find "$HOME/.cache/worker-build" -maxdepth 3 -name wasm-opt -type f 2>/dev/null | head -n1 || true)"
fi
if [ -n "$WASM_OPT" ]; then
  "$WASM_OPT" -Oz -o "$OUT_DIR/ka_wasm_bg.wasm.opt" "$OUT_DIR/ka_wasm_bg.wasm"
  mv "$OUT_DIR/ka_wasm_bg.wasm.opt" "$OUT_DIR/ka_wasm_bg.wasm"
fi

ls -lh "$OUT_DIR"
gzip -c "$OUT_DIR/ka_wasm_bg.wasm" | wc -c | awk '{printf "ka_wasm_bg.wasm gzip bytes: %d (%.1f KiB)\n", $1, $1/1024}'
