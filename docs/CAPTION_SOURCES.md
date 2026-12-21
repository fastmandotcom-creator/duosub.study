# Caption sources (multi-source architecture)

DuoSub is a **caption hub**, not a single-capture app. The bridge is the hub; every producer
(local audio, a phone, the browser extension, a cloud ASR) feeds the same event stream, and every
consumer (desktop caption window, extension) reads it through the same contract.

```
producers                                         bridge                 consumers
┌──────────────────────────┐                  ┌────────────────┐    ┌─────────────────────┐
│ macOS system audio       │──┐               │                │    │ Desktop caption win │
│ Microphone               │──┤               │  normalise     │───►│ Settings / history  │
│ Android phone (USB/WiFi) │──┼── audio/text ►│  sessions      │SSE │ Chrome extension    │
│ Extension tab audio      │──┤               │  lease + ring  │    │ (same contract)     │
│ Cloud ASR (opt-in)       │──┘               │                │    └─────────────────────┘
└──────────────────────────┘                  └────────────────┘
```

## Source policy

| Source | Where the ASR runs | When to use |
| --- | --- | --- |
| macOS system audio | Bridge (on-device ASR: Apple Speech / SenseVoice / Whisper) | Meetings on this Mac, and **phone audio forwarded to the Mac** |
| Microphone | Bridge (on-device ASR) | In-person / opt-in mic |
| Android phone | **Bridge on the Mac** | The phone is weak; the Mac has Live Captions-quality ASR |
| Extension tab | Extension (cloud) or bridge | Browser meetings |
| Cloud ASR | Vendor | Opt-in only; text-only translation stays separate |

The phone is a **producer**, never the ASR target: the Mac is stronger and audio stays on the Mac.

## Phone path, phased

### Phase 1 — mirror the screen and read it (verified on a Nokia C32 / Android 13)

Most apps do not let scrcpy capture their audio: Android's playback capture is opt-in per app,
and Chrome was verified to forward **silence** (BlackHole recorded -91 dB while the phone played).
So audio forwarding alone cannot be trusted as a caption source.

What works universally is reading the captions the phone already displays:

```bash
adb devices                              # must show "device", not "unauthorized"
scripts/phone-caption-ocr.py             # live loop: screencap → Apple Vision OCR → new lines
scripts/phone-caption-ocr.py --once --all # one frame, every line with its box
```

- The phone renders; the Mac recognises with Vision OCR (verified: caption read with confidence 1.00).
- Measured on a Nokia C32: screencap ~0.66s + accurate OCR ~0.23s → about 1s per caption update.
- Works for any app whose captions are visible: Android Live Caption, meeting apps, video players.
- `uiautomator dump` is not a substitute: for Chrome it exposes only the address bar, not web text.
- USB needs **USB debugging** and the RSA "Allow" prompt. `ioreg -p IOUSB` showing the phone is not enough.

### Phase 1b — bridge ingest + phone web producer (implemented)

The bridge now accepts external captions without a capture session:

- `POST /ingest` `{text, language?, source?, session_id?, final?}` publishes a segment into the
  same event bus as local ASR, so every `/events` consumer (desktop caption window included)
  displays it. Verified with `curl` and covered by Rust tests.
- `GET /phone` serves a microphone page from the bridge itself (same origin, no CORS). On the
  phone: `adb reverse tcp:4499 tcp:4499`, open `http://127.0.0.1:4499/phone`, tap start, allow
  the mic. Chrome's speech engine sends recognised text to `/ingest`.
- Verified end to end on a Nokia C32: spoken sentence → partial captions reached the bridge.
  The web engine is a stopgap producer; the companion app below is the offline/accurate path.

### Phase 2 — DuoSub Mobile companion (best practice)

A small Android app owned by this project:

1. `MediaProjection` captures meeting playback audio (and optionally the mic).
2. 16 kHz mono PCM (or Opus) is streamed to the bridge over WebSocket.
3. Transport:
   - **USB:** `adb reverse tcp:4499 tcp:4499` → the app posts to `127.0.0.1:4499`.
   - **Wi-Fi:** QR pairing (implemented in desktop 1.3.0 / mobile 0.3.0): the desktop shows a
     QR that opens the bridge's `/pair` page (Settings → Pair phone); the page shows
     `http://<lan-ip>:4499` and a `duosub://pair?url=...` button the phone app handles. The phone
     can reach the Mac only after the user opts into LAN binding, which restarts the bridge on
     `0.0.0.0`. Token auth stays available through the bridge's `DUOSUB_TOKEN`, but the QR does
     not provision a token yet.
4. The bridge tags events with `origin: "phone"` and runs the same VAD/ASR pipeline.

Why our own app instead of gluing OSS tools: no existing OSS reliably extracts caption text or
streams meeting audio into an arbitrary local hub; scrcpy is a debug tool, not a product transport.

Implemented so far: `mobile/` (built without Gradle) is **audio-only**. The phone sends app
audio to `POST /ingest/audio` (base64 mono PCM16 at 16 kHz) through MediaProjection, which feeds
a `phone` audio source through the normal VAD + ASR pipeline. The AccessibilityService no longer
reads other apps' screen text (`canRetrieveWindowContent="false"`): it only hosts the floating
overlay, which mirrors the bridge's `/events` SSE stream so the Mac's captions appear back on the
phone. Verified end to end: phone audio → USB (`adb reverse`) → Mac ASR → `/events` → overlay.

MediaProjection playback capture is implemented too (foreground service + consent). Verified
with a capturable app: captured PCM peaked at ~26000 and the Mac transcribed "The quick brown fox
jumps over the lazy dog." Apps that opt out of playback capture (Chrome was measured at peak 0 for
35s while playing) stay silent by Android policy; a meeting app that allows capture works the same
way.

Some apps go further and set `FLAG_NO_SYSTEM_CAPTURE` (Brave does): MediaProjection can never
hear them. The only open-source bypass is `REMOTE_SUBMIX` with shell privileges, which is what
scrcpy does for `--audio-source=output`. The pairing panel can spawn
`scrcpy --no-video --audio-source=output`: the phone's whole output plays on the Mac (the phone
speaker is muted while it runs) and the normal system-audio session captions it. Verified:
scrcpy recorded Brave's YouTube audio at max -10.7 dB while MediaProjection captured silence.

### Phase 3 — multi-source UI

- Contract gains an optional `origin` (`system`, `mic`, `phone`, `extension`, `cloud`) and `label`.
  Optional fields keep it backward compatible; golden tests in Rust and TS pin the bytes.
- Desktop shows the newest caption with a source chip; settings choose which sources are active.
- One owner lease per capture session; a dead producer cannot keep capture alive (30s TTL).

## Android USB debugging (one-time)

1. Settings → About phone → tap **Build number** 7 times.
2. Settings → System → Developer options → enable **USB debugging**.
3. Connect USB, unlock the phone, tap **Allow** on the RSA prompt ("Always allow").
4. `adb devices` must show `device`; if it shows `unauthorized`, revoke authorizations in
   Developer options and replug.
5. Some ROMs also need a data USB mode (notification → USB → File transfer) before the adb
   interface appears.

## Security

- Ingest binds loopback by default; USB uses `adb reverse`, never a LAN port.
- Wi-Fi pairing is opt-in (Settings → Pair phone). It binds the bridge to `0.0.0.0`, so enable it
  only on a trusted network; the bridge's token auth (`DUOSUB_TOKEN`) can be set alongside it.
- Audio never leaves the Mac; only recognised text can reach a cloud translator, and only when
  the user enables it.
