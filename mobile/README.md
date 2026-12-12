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

## Enable the service (one time)

Either open the app and tap **Mở Accessibility settings**, or from a computer with adb:

```bash
adb shell settings put secure enabled_accessibility_services study.duosub.mobile/study.duosub.mobile.CaptionService
adb shell settings put secure accessibility_enabled 1
```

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
