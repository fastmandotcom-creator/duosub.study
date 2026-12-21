# Caption sources (multi-source architecture)

DuoSub is a **caption hub**, not a single-capture app. The bridge is the hub; every producer
(local audio, a phone, the browser extension, a cloud ASR) feeds the same event stream, and every
consumer (desktop caption window, extension) reads it through the same contract.

Speaker labels and turn grouping are described in
[SPEAKER_LABELS.md](SPEAKER_LABELS.md).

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

### Phase 2 — Android companion (retired)

The product is computer-only now, so the Android companion app was removed from this repository
(it stays in git history up to tag `mobile-v0.3.6`). Neither the bridge nor the desktop depends
on it.

Phone audio can still reach the bridge with no app at all:

- `GET /phone` serves a microphone page from the bridge itself (open it in the phone's browser:
  `adb reverse` over USB, or the LAN URL after opting into LAN binding).
- `POST /ingest/audio` accepts 16 kHz mono PCM16 from any producer.
- The bridge's `/pair` page shows the address to type on the phone.

The bridge tags ingested events with `origin: "phone"` and runs the same VAD/ASR pipeline.

Some apps set `FLAG_NO_SYSTEM_CAPTURE`, so playback capture can never hear them. The open-source
bypass is `REMOTE_SUBMIX` with shell privileges, which is what scrcpy does for
`--audio-source=output`. Run `scrcpy --no-video --audio-source=output` yourself: the phone's whole
output plays on the Mac (the phone speaker is muted while it runs) and the normal system-audio
session captions it. Verified: scrcpy recorded Brave's YouTube audio at max -10.7 dB.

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
