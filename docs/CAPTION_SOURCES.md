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
| macOS system audio | Bridge (Apple Speech) | Meetings on this Mac, and **phone audio forwarded to the Mac** |
| Microphone | Bridge (Apple Speech) | In-person / opt-in mic |
| Android phone | **Bridge on the Mac** | The phone is weak; the Mac has Live Captions-quality ASR |
| Extension tab | Extension (cloud) or bridge | Browser meetings |
| Cloud ASR | Vendor | Opt-in only; text-only translation stays separate |

The phone is a **producer**, never the ASR target: the Mac is stronger and audio stays on the Mac.

## Phone path, phased

### Phase 1 — reuse scrcpy (no phone app, works today)

`scrcpy` forwards Android audio to the Mac over USB or Wi-Fi (Android 11+). The bridge already
captures macOS system audio, so forwarded phone audio is transcribed like any meeting audio.

```bash
brew install scrcpy           # already installed here (5.0.1)
adb devices                   # phone must be listed as "device" (not "unauthorized")
scrcpy --no-video --no-window --audio-source=output
```

Then start captions in DuoSub Desktop. Notes:

- `--audio-source=output` forwards all phone playback and mutes the phone speaker.
- `--audio-source=voice-performance` is better for calls if the ROM supports it.
- Wi-Fi: `adb connect <phone-ip>:<port>` (wireless debugging) then the same scrcpy command.
- USB needs **USB debugging** and the RSA "Allow" prompt; macOS must see the phone as an adb
  device. `ioreg -p IOUSB` showing the phone is not enough.

### Phase 2 — DuoSub Mobile companion (best practice)

A small Android app owned by this project:

1. `MediaProjection` captures meeting playback audio (and optionally the mic).
2. 16 kHz mono PCM (or Opus) is streamed to the bridge over WebSocket.
3. Transport:
   - **USB:** `adb reverse tcp:4499 tcp:4499` → the app posts to `127.0.0.1:4499`.
   - **Wi-Fi:** QR pairing (LAN IP + one-time token) → no adb, no open port.
4. The bridge tags events with `origin: "phone"` and runs the same VAD/ASR pipeline.

Why our own app instead of gluing OSS tools: no existing OSS reliably extracts caption text or
streams meeting audio into an arbitrary local hub; scrcpy is a debug tool, not a product transport.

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

- Ingest binds loopback only; USB uses `adb reverse`, never a LAN port.
- Wi-Fi ingest requires a per-install token (QR) and mDNS discovery of the Mac.
- Audio never leaves the Mac; only recognised text can reach a cloud translator, and only when
  the user enables it.
