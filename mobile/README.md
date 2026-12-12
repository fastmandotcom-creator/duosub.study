# DuoSub Mobile (Android companion)

Three producers, one bridge. The Mac remains the caption hub; the phone only captures.

| Mode | How | What the Mac runs |
| --- | --- | --- |
| Caption text | AccessibilityService reads visible captions → `POST /ingest` | nothing (text arrives ready) |
| Microphone PCM | `AudioRecord` 16 kHz mono → `POST /ingest/audio` | the ASR |
| App audio (MediaProjection) | playback capture in a foreground service → `POST /ingest/audio` | the ASR |

MediaProjection requires the system consent dialog and a foreground service. Apps may opt out
of playback capture (Chrome does); meeting apps that allow it work normally. The app also has a
**Phát audio test** button that plays a pushed mp3 from its own files dir, which is capturable
and therefore useful to verify the projection path offline.

## Build and install

```bash
mobile/build.sh install
```

No Gradle: the script drives `aapt2`, `javac`, `d8`, `zipalign` and `apksigner` from the
Android SDK directly (see `build.sh`).

## Distribution

There is no Play Store listing. The companion is distributed as a sideloaded APK:

1. Build with `mobile/build.sh` (artifact: `mobile/build/duosub-mobile.apk`).
2. `adb install -r mobile/build/duosub-mobile.apk` over USB, or copy the APK to the phone
   and allow "Install unknown apps" for the file manager.
3. Enable the accessibility service and `adb reverse tcp:4499 tcp:4499` (USB) or set the
   bridge LAN URL (Wi-Fi).

`build.sh` signs with the local debug keystore, which is fine for development and direct
installs (updates keep app data because the signature is stable). The CI artifact
(`mobile-ci.yml`) is signed with a fresh debug key on every run, so it cannot update an
existing install: uninstall first (`adb uninstall study.duosub.mobile`) or use the release
keystore below. A public build should be
signed with a private release keystore and attached to a GitHub release as an APK asset:

```bash
apksigner sign --ks ~/.duosub/mobile-release.keystore --out DuoSub-Mobile-<version>.apk mobile/build/app-aligned.apk
gh release create mobile-v<version> DuoSub-Mobile-<version>.apk --title "DuoSub Mobile <version>"
```

Requirements: Android 8+ (minSdk 26), the Accessibility permission for caption text, and
network reachability to the bridge. Uninstalling it loses its settings; `adb install -r`
keeps them.

### Release signing setup (one time, then tag)

The release keystore is a long-lived credential: keep a backup, losing it means you can never
update the app with the same identity.

```bash
KEYSTORE=~/.duosub/mobile-release.keystore
keytool -genkeypair -keystore "$KEYSTORE" -alias duosub -keyalg RSA -keysize 2048 -validity 10000
REPO=fastmandotcom-creator/duosub.study
base64 -i "$KEYSTORE" | gh secret set MOBILE_KEYSTORE_BASE64 --repo "$REPO"
gh secret set MOBILE_KEYSTORE_PASSWORD --repo "$REPO"
gh secret set MOBILE_KEY_ALIAS --body duosub --repo "$REPO"
gh secret set MOBILE_KEY_PASSWORD --repo "$REPO"
```

Then publish: `git tag -a mobile-v0.1.0 -m "DuoSub Mobile 0.1.0" && git push origin mobile-v0.1.0`.
`mobile-release.yml` signs the APK and attaches it to the GitHub release.

## Enable the service (one time)

Either open the app and tap **Mở Accessibility settings**, or from a computer with adb:

```bash
adb shell settings put secure enabled_accessibility_services study.duosub.mobile/study.duosub.mobile.CaptionService
adb shell settings put secure accessibility_enabled 1
```

## Bilingual caption overlay

While the AccessibilityService is enabled it draws a `TYPE_ACCESSIBILITY_OVERLAY` window (no
"display over other apps" permission needed) with two lines: the captured source text and its
Vietnamese translation. It auto-hides after 12s without a new caption.

Translation uses Google's public endpoints, with an in-memory LRU cache (200 entries) so the same
caption line is never translated twice:

1. `clients5.google.com/translate_a/t?client=dict-chrome-ex` (tried first: the gtx host is blocked
   on some networks with a Google "Sorry" page),
2. `translate.googleapis.com/translate_a/single?client=gtx` (fallback).

Both response shapes are parsed. On failure the second line shows `(không dịch được)`. The target
language is `TARGET_LANGUAGE` in `CaptionService` (default `vi`).

## Connect to the bridge

USB (no Wi-Fi, no open port):

```bash
adb reverse tcp:4499 tcp:4499
```

The app defaults to `http://127.0.0.1:4499`. On Wi-Fi, set the bridge URL to
`http://<mac-lan-ip>:4499` and bind the bridge to the LAN explicitly (`DUOSUB_HOST=0.0.0.0`) with
a token (`DUOSUB_TOKEN`).

## What it sends

Caption text (deduplicated for 20s, throttled to ~3/s):

```json
{"text": "...", "source": "phone", "session_id": "phone", "language": "auto", "final": true}
```

Audio (100 ms chunks, base64 PCM16):

```json
{"audio_base64": "...", "sample_rate": 16000}
```

The optional package filter limits which apps the AccessibilityService reads (empty = every
app), and the bottom-of-screen filter drops non-caption UI chrome.
