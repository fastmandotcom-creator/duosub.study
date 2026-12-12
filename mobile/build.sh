#!/usr/bin/env bash
# Build and install the DuoSub Mobile companion APK without Gradle.
# Requires: Android SDK (cmdline-tools + build-tools + a platform), JDK, adb.
# Usage: mobile/build.sh [install]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
BT="$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1)"
PLATFORM_JAR="$(ls -d "$SDK"/platforms/*/android.jar 2>/dev/null | sort -V | tail -1)"
[ -n "$BT" ] && [ -n "$PLATFORM_JAR" ] || { echo "Android SDK not found under $SDK" >&2; exit 1; }

OUT="$ROOT/build"
APK="$OUT/duosub-mobile.apk"
rm -rf "$OUT"
mkdir -p "$OUT/classes" "$OUT/dex" "$OUT/gen"

echo "1/6 resources"
"$BT/aapt2" compile --dir "$ROOT/res" -o "$OUT/res.zip"
"$BT/aapt2" link -o "$OUT/app.apk" -I "$PLATFORM_JAR" \
  --manifest "$ROOT/AndroidManifest.xml" --java "$OUT/gen" \
  --min-sdk-version 26 --target-sdk-version 36 \
  "$OUT/res.zip"

echo "2/6 javac"
find "$ROOT/src" "$OUT/gen" -name '*.java' > "$OUT/sources.txt"
# --release (not -bootclasspath) because javac >= 9 rejects a boot class path for
# targets >= 9; android.jar on the classpath still supplies android.* while java.*
# comes from the JDK's 11 API set, which is a subset of what Android 26+ provides.
javac --release 11 -classpath "$PLATFORM_JAR" -d "$OUT/classes" @"$OUT/sources.txt"

echo "3/6 d8"
find "$OUT/classes" -name '*.class' > "$OUT/classes.txt"
"$BT/d8" --release --min-api 26 --lib "$PLATFORM_JAR" --output "$OUT/dex" @"$OUT/classes.txt"

echo "4/6 package"
(cd "$OUT/dex" && zip -q "$OUT/app.apk" classes.dex)
"$BT/zipalign" -f 4 "$OUT/app.apk" "$OUT/app-aligned.apk"

echo "5/6 sign"
KEYSTORE="$HOME/.android/debug.keystore"
if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android \
    -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Android Debug,O=Android,C=US" >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android \
  --out "$APK" "$OUT/app-aligned.apk"

echo "6/6 done: $APK"
if [ "${1:-}" = "install" ]; then
  adb install -r "$APK"
fi
