#!/usr/bin/env bash
# duosub.study — one-command installer for the DuoSub Bridge (on-device system-audio → live captions).
#
#   curl -fsSL https://github.com/fastmandotcom-creator/duosub.study/releases/download/bridge-latest/install.sh | bash
#
# What it does (no prompts, no account, no token):
#   1. Downloads the prebuilt bridge for your OS/arch from GitHub Releases into ~/.duosub.
#   2. macOS: installs DuoSub Bridge.app and stops there - DuoSub Desktop bundles and
#      supervises the bridge. Set DUOSUB_HEADLESS=1 to register the login LaunchAgent
#      instead (extension-only / no-desktop setups) and wait for /health.
#   3. Headless only: starts it and waits until http://127.0.0.1:4499/health answers.
#
# Uninstall:  bash <(curl -fsSL $SELF_URL) --uninstall
# Status:      bash <(curl -fsSL $SELF_URL) --status
set -euo pipefail

REPO="fastmandotcom-creator/duosub.study"
# Rolling install channel: a dedicated release that ALWAYS carries install.sh + the bridge DMGs.
# `releases/latest` is not stable for this: desktop and mobile releases also become "latest"
# and do not ship install.sh, so the one-command install 404'd for end users.
# The bridge release workflow mirrors new assets here on every tag.
CHANNEL="${DUOSUB_CHANNEL:-bridge-latest}"
BASE_URL="https://github.com/$REPO/releases/download/$CHANNEL"
APP_NAME="DuoSub Bridge.app"
PORT="${DUOSUB_PORT:-4499}"
HOME_DIR="$HOME/.duosub"
MODELS_DIR="$HOME_DIR/models"
LABEL="com.duosub.bridge"
SELF_URL="$BASE_URL/install.sh"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/Library/Logs"
LOG_FILE="$LOG_DIR/duosub-bridge.log"
# The standard install location (overwritten per-run below when the install dir differs).
# uninstall/--status run BEFORE that point, so they rely on this default.
BIN="/Applications/$APP_NAME/Contents/MacOS/duosub-bridge"

say()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
die()  { warn "$*"; exit 1; }

uninstall() {
  say "Stopping and removing the DuoSub Bridge…"
  # Legacy labels from the pre-.app era (bare CLI binary) — never run two bridges on one port.
  for legacy in com.duosub.wisp-bridge; do
    launchctl bootout "gui/$(id -u)/$legacy" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/$legacy.plist"
  done
  pkill -f "$HOME/.duosub/duosub-bridge" 2>/dev/null || true
  if [ -f "$PLIST" ]; then
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null || true
    rm -f "$PLIST"
  fi
  pkill -f "$BIN" 2>/dev/null || true
  say "Uninstalled. In the extension, Live Caption will offer you to switch back to Web CC (no source is ever swapped silently)."
}

status() {
  if curl -fsS "http://127.0.0.1:$PORT/health" 2>/dev/null; then
    echo
    say "Bridge is running at http://127.0.0.1:$PORT"
  else
    warn "Bridge is not responding. Start it with: $BIN"
  fi
}

case "${1:-}" in
  --uninstall) uninstall; exit 0 ;;
  --status)    status;    exit 0 ;;
  --update|"") ;;
  --help|-h)   sed -n '2,14p' "$0"; exit 0 ;;
esac

# --- 1. Platform ------------------------------------------------------------
os="$(uname -s)"; arch="$(uname -m)"
case "$arch" in
  arm64|aarch64) rust_arch="arm64" ;;
  x86_64|amd64)  rust_arch="x64" ;;
  *) die "Unsupported CPU architecture: $arch" ;;
esac
if [ "$os" != "Darwin" ]; then
  warn "The DuoSub Bridge currently supports macOS only (system-audio capture). $os is not supported yet."
  exit 1
fi
# The .dmg is the single user-facing artifact (the same file a double-click user drags from).
# install.sh attaches it with hdiutil and copies the .app out — same provenance, no fork.
asset="DuoSub-Bridge-${rust_arch}.dmg"

# --- 2. Download + extract (dmg is the source of truth) ---------------------
mkdir -p "$HOME_DIR"
url="$BASE_URL/$asset"
say "Downloading ${asset}…"
tmp="$(mktemp -d)"
attach_point="$(mktemp -d)"
cleanup() {
  # Detach the volume (ignore errors — it may already be detached) and drop the temp dirs.
  hdiutil detach "$attach_point" -quiet 2>/dev/null || true
  rm -rf "$tmp" "$attach_point"
}
trap cleanup EXIT
if ! curl -fL --progress-bar "$url" -o "$tmp/$asset"; then
  die "No release build for $os/$rust_arch yet ($url).
     Build from source instead:  git clone --recurse-submodules https://github.com/$REPO && cd $REPO/bridge && cargo build --release"
fi
# Attach read-only. -nobrowse skips the /Volumes/<name> mount point (temp dir is fine).
hdiutil attach -readonly -nobrowse -mountpoint "$attach_point" "$tmp/$asset" >/dev/null
# The bridge ships as a real .app: macOS attributes ScreenCaptureKit (system audio) to the BUNDLE
# identity and gates it behind TCC. A bare CLI binary can never get that grant.
# Drop the pre-rename lowercase bundle if it lingers (same signing id, but one app only).
for stale in "/Applications/duosub-bridge.app" "$HOME/Applications/duosub-bridge.app"; do
  [ -d "$stale" ] && rm -rf "$stale" || true
done
APP_SRC="$attach_point/$APP_NAME"
[ -d "$APP_SRC" ] || die "Release dmg is malformed (no $APP_NAME inside the volume)."
APP_DIR=""
for dir in "/Applications" "$HOME/Applications"; do
  if [ -d "$dir" ] && [ -w "$dir" ]; then APP_DIR="$dir"; break; fi
  [ -d "$dir" ] || mkdir -p "$dir" 2>/dev/null && [ -w "$dir" ] && { APP_DIR="$dir"; break; }
done
[ -n "$APP_DIR" ] || APP_DIR="$HOME/Applications" && mkdir -p "$APP_DIR"
rm -rf "$APP_DIR/$APP_NAME"
cp -R "$APP_SRC" "$APP_DIR/$APP_NAME"
BIN="$APP_DIR/$APP_NAME/Contents/MacOS/duosub-bridge"
say "Installed to $APP_DIR/$APP_NAME"
# A release signed ad-hoc is a new app on every update. Refuse it so users are not
# asked for Screen Recording again after each GitHub release.
if codesign -dv "$APP_DIR/$APP_NAME" 2>&1 | grep -q "Signature=adhoc"; then
  die "This build is ad-hoc signed. macOS will forget Screen Recording on the next update. Install a release signed with the stable DuoSub identity."
fi

# --- 3. Auto-start at login (headless only) ---------------------------------
# DuoSub Desktop now ships the bridge as a sidecar and owns its lifetime, so a
# login agent would only create a second, hidden instance. Opt in explicitly.
# Who supervises the bridge? If DuoSub Desktop is on this Mac, it owns the bridge's lifetime and
# a login agent would only create a second hidden instance. On a machine that only has the
# browser extension, nobody else would ever start it: register the agent so the command the
# extension shows actually ends with a running bridge. DUOSUB_HEADLESS forces the agent.
DESKTOP_APP="/Applications/DuoSub Desktop.app"
if [ "$os" = "Darwin" ] && [ "${DUOSUB_HEADLESS:-0}" != "1" ] && [ -d "$DESKTOP_APP" ]; then
  say "Installed. DuoSub Desktop is on this Mac and supervises the bridge: open it (one app, one toggle)."
  say "For a headless bridge (browser extension only), rerun with: DUOSUB_HEADLESS=1 bash install.sh"
  exit 0
fi
if [ "$os" = "Darwin" ]; then
  mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$BIN</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>DUOSUB_PORT</key><string>$PORT</string>
    <key>DYLD_FALLBACK_LIBRARY_PATH</key><string>/usr/lib/swift</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>$LOG_DIR/duosub-bridge.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/duosub-bridge.log</string>
</dict>
</plist>
EOF
  # 1) Nudge TCC registration FIRST (opens System Settings at the right pane), then stop the
  #    extra instance it starts. This MUST happen before the service is registered: killing it
  #    afterwards would also kill the LaunchAgent's own instance and leave two bridges racing
  #    for :4499 (the "Address already in use" crash-loop).
  open -g -a "$APP_DIR/$APP_NAME" 2>/dev/null || true
  sleep 1
  pkill -f "$BIN" 2>/dev/null || true
  sleep 1

  # 2) Robust service registration: bootout any stale job first (a half-dead job makes
  #    `launchctl bootstrap` fail with "Load failed: 5"), then bootstrap, then fall back to load.
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  sleep 1
  if launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; then
    say "Auto-start registered via launchctl bootstrap."
  elif launchctl load -w "$PLIST" 2>/dev/null; then
    say "Auto-start registered via launchctl load."
  else
    warn "Could not register the auto-start service. Starting it directly for this session;"
    warn "to fix auto-start later, re-run this installer (log: $LOG_FILE)."
    nohup "$BIN" >"$LOG_FILE" 2>&1 &
  fi
fi

# --- 4. A stale bridge from a previous layout may still hold the port even after bootout ---
# Stop any listener on our port that is NOT the freshly installed bundle binary.
for _ in $(seq 1 8); do
  holder="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1 || true)"
  [ -n "$holder" ] || break
  say "Stopping a bridge still holding port $PORT (pid $holder)…"
  kill "$holder" 2>/dev/null || true
  sleep 1
  # Escalate if it ignores SIGTERM (it may be a GUI-managed instance of the same app).
  if [ -n "$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1 || true)" ]; then
    kill -9 "$holder" 2>/dev/null || true
  fi
  sleep 1
done

# --- 5. Wait until it answers -----------------------------------------------
say "Starting the bridge (first run downloads the speech model, ~250 MB)…"
for _ in $(seq 1 150); do
  if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    curl -fsS "http://127.0.0.1:$PORT/health"; echo
    if curl -fsS "http://127.0.0.1:$PORT/health" | grep -q '"system_audio":"denied"'; then
      # Nudge the bridge to fire the OS permission request: macOS opens System Settings at the
      # Screen Recording page with "DuoSub Bridge" pre-listed — the user flips ONE toggle.
      curl -sS -X POST "http://127.0.0.1:$PORT/sessions/start" -H 'Content-Type: application/json' \
        -d '{"language":"auto","sources":["system"]}' >/dev/null 2>&1 || true
      curl -sS -X POST "http://127.0.0.1:$PORT/sessions/stop" >/dev/null 2>&1 || true
      warn "ONE TOGGLE LEFT — System Settings just opened at Screen & System Audio Recording:"
      warn "  turn ON \"DuoSub Bridge\", then re-run:  bash <(curl -fsSL $SELF_URL) --status"
      warn "  (nothing else to find or type — the app is already listed on that page)"
      exit 0
    fi
    say "DONE. In the LiveCode extension: Settings → Live Caption (ASR) → Caption source → \"DuoSub (on-device)\"."
    say "No token, no account, no cloud — audio never leaves this machine."
    exit 0
  fi
  sleep 2
done
warn "The bridge did not answer within 5 minutes. Diagnosis:"
warn "  service: $(launchctl list | grep "$LABEL" || echo 'not loaded — run: bash <(curl -fsSL $SELF_URL)')"
warn "  last log lines:"
tail -n 12 "$LOG_FILE" 2>/dev/null | sed 's/^/    /' >&2
exit 1
