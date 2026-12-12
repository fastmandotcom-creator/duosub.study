#!/usr/bin/env bash
# Build, sign and install DuoSub Bridge locally from this repo (macOS).
#
# Usage: scripts/install-bridge-local.sh ["/Applications/DuoSub Bridge.app"]
#
# Why this exists: a plain `cargo build --release` is not enough to run the
# bridge from the installed .app:
#   1. the binary must find the bundled onnxruntime/sherpa dylibs next to itself
#      (@loader_path rpath), else dyld aborts with "Library not loaded";
#   2. macOS Screen Recording (TCC) is bound to the code requirement, so the new
#      binary must be signed with the SAME identity as the installed app.
# Do NOT export DYLD_LIBRARY_PATH for the Swift 5.5 compatibility dylibs here: it
# makes sherpa-rs-sys's build script crash (SIGSEGV) in the release profile.
# That path is only needed to RUN `cargo test`.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="${1:-/Applications/DuoSub Bridge.app}"
BIN="$APP/Contents/MacOS/duosub-bridge"

[ -d "$APP" ] || { echo "not installed: $APP" >&2; exit 1; }
[ -x "$BIN" ] || { echo "missing bridge binary: $BIN" >&2; exit 1; }

echo "building release…"
(cd "$ROOT/bridge" && LIBRARY_PATH="$APP/Contents/MacOS" cargo build --release)

cp "$BIN" /tmp/duosub-bridge.previous
cp "$ROOT/bridge/target/release/duosub-bridge" "$BIN"

# Idempotent: install_name_tool refuses a duplicate rpath, so ignore that error.
install_name_tool -add_rpath @loader_path "$BIN" 2>/dev/null || true
install_name_tool -add_rpath /usr/lib/swift "$BIN" 2>/dev/null || true

DUOSUB_SIGN_IDENTITY="${DUOSUB_SIGN_IDENTITY:-DuoSub Bridge Signing}" \
  bash "$ROOT/scripts/sign-bridge.sh" "$APP"

if launchctl print "gui/$(id -u)/com.duosub.bridge" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/$(id -u)/com.duosub.bridge"
else
  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.duosub.bridge.plist"
fi
sleep 3

if curl -fsS http://127.0.0.1:4499/health >/dev/null; then
  echo "bridge healthy on :4499 (previous binary kept at /tmp/duosub-bridge.previous)"
else
  echo "bridge did not answer /health; roll back with:" >&2
  echo "  cp /tmp/duosub-bridge.previous \"$BIN\" && scripts/install-bridge-local.sh" >&2
  exit 1
fi
