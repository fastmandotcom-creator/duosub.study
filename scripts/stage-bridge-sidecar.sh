#!/usr/bin/env bash
# Stage the bridge binary + ASR dylibs as inputs of the desktop bundle, so one
# DuoSub Desktop.app can run the bridge itself (Tauri externalBin + resources).
#
# Usage: scripts/stage-bridge-sidecar.sh
# Source binary: $DUOSUB_BRIDGE_BINARY, else /Applications/DuoSub Bridge.app, else
# bridge/target/release/duosub-bridge. Dylibs come from next to it or the sherpa cache.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="${DUOSUB_BRIDGE_APP:-/Applications/DuoSub Bridge.app}"
TRIPLE="$(rustc -vV | awk '/^host:/{print $2}')"
BIN_DIR="$ROOT/desktop/src-tauri/binaries"
RES_DIR="$ROOT/desktop/src-tauri/resources"

SRC_BIN="${DUOSUB_BRIDGE_BINARY:-$APP/Contents/MacOS/duosub-bridge}"
[ -x "$SRC_BIN" ] || SRC_BIN="$ROOT/bridge/target/release/duosub-bridge"
[ -x "$SRC_BIN" ] || {
  echo "bridge binary not found ($SRC_BIN). Build it or install DuoSub Bridge first." >&2
  exit 1
}

mkdir -p "$BIN_DIR" "$RES_DIR"
SIDECAR="$BIN_DIR/duosub-bridge-$TRIPLE"
cp "$SRC_BIN" "$SIDECAR"
# The sidecar must find the dylibs we ship in Contents/Resources. An explicit
# rpath is what dyld actually follows for @rpath install names; the
# DYLD_FALLBACK_LIBRARY_PATH the desktop sets at spawn time is not consulted
# for them (verified: without this rpath the app's bridge dies with
# "Library not loaded: @rpath/libonnxruntime…" even with the env set).
install_name_tool -add_rpath @loader_path "$SIDECAR" 2>/dev/null || true
install_name_tool -add_rpath @loader_path/../Resources "$SIDECAR" 2>/dev/null || true
# The bridge links Swift ASR libs; the macOS Swift runtime lives in /usr/lib/swift and is not
# on @loader_path. Without this rpath the bundled sidecar dies with "Library not loaded".
install_name_tool -add_rpath /usr/lib/swift "$SIDECAR" 2>/dev/null || true

for name in libonnxruntime.1.17.1.dylib libsherpa-onnx-c-api.dylib; do
  src="$(dirname "$SRC_BIN")/$name"
  if [ ! -e "$src" ]; then
    src="$(find "$HOME/Library/Caches/sherpa-rs" -name "$name" 2>/dev/null | head -1)"
  fi
  if [ -n "$src" ] && [ -e "$src" ]; then
    cp "$src" "$RES_DIR/$name"
  else
    echo "warning: $name not found; the sidecar may fail to load" >&2
  fi
done

echo "staged sidecar: $SIDECAR"
ls -la "$RES_DIR"
