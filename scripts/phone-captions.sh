#!/usr/bin/env bash
# phone-captions.sh — forward Android phone audio to this Mac over USB or Wi-Fi (scrcpy),
# so DuoSub Bridge can transcribe it exactly like any other system audio.
#
# Usage:  scripts/phone-captions.sh
#         DUOSUB_PHONE_AUDIO_SOURCE=voice-performance scripts/phone-captions.sh
# Then:   start captions in DuoSub Desktop (or press ⌥⇧C).
set -euo pipefail

command -v adb >/dev/null || { echo "adb missing: brew install android-platform-tools" >&2; exit 1; }
command -v scrcpy >/dev/null || { echo "scrcpy missing: brew install scrcpy" >&2; exit 1; }

state="$(adb devices | awk 'NR>1 && NF {print $2; exit}')"
if [ -z "${state:-}" ]; then
  echo "No Android device visible to adb." >&2
  echo "Checklist: USB debugging on · phone unlocked · accept the RSA 'Allow' prompt · adb devices" >&2
  exit 2
fi
if [ "$state" != "device" ]; then
  echo "Phone is '$state' (not authorized). Accept the RSA prompt on the phone, then retry." >&2
  exit 2
fi

echo "Forwarding phone audio to the Mac (Ctrl-C to stop)…"
exec scrcpy --no-video --no-window --audio-source="${DUOSUB_PHONE_AUDIO_SOURCE:-output}"
