# DuoSub Mobile (Android companion)

Reads caption text that is already visible on the phone (Live Caption, meeting apps, video
players) through an AccessibilityService and posts it to the bridge's `POST /ingest`. The Mac
remains the caption hub; the phone is just another producer.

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

One JSON caption per distinct text, deduplicated for 20s and throttled to ~3/s:

```json
{"text": "...", "source": "phone", "session_id": "phone", "language": "auto", "final": true}
```

The optional package filter limits which apps are read (empty = every app).
