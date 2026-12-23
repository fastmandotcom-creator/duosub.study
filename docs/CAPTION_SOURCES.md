# Caption sources (multi-source architecture)

DuoSub is a **caption hub**, not a single-capture app. The bridge is the hub; every producer
(local audio, the browser extension, a cloud ASR, an external text producer) feeds the same event
stream, and every consumer (desktop caption window, extension) reads it through the same contract.

Speaker labels and turn grouping are described in
[SPEAKER_LABELS.md](SPEAKER_LABELS.md).

```
producers                                         bridge                 consumers
┌──────────────────────────┐                  ┌────────────────┐    ┌─────────────────────┐
│ macOS system audio       │──┐               │                │    │ Desktop caption win │
│ Microphone               │──┤               │  normalise     │───►│ Settings / history  │
│ Extension tab audio      │──┼── audio/text ►│  sessions      │SSE │ Chrome extension    │
│ Cloud ASR (opt-in)       │──┤               │  lease + ring  │    │ (same contract)     │
│ External text producer   │──┘               │                │    └─────────────────────┘
└──────────────────────────┘                  └────────────────┘
```

## Source policy

| Source | Where the ASR runs | When to use |
| --- | --- | --- |
| macOS system audio | Bridge (on-device ASR: Apple Speech / SenseVoice / Whisper) | Meetings on this Mac |
| Microphone | Bridge (on-device ASR) | In-person / opt-in mic |
| Extension tab | Extension (cloud) or bridge | Browser meetings |
| Cloud ASR | Vendor | Opt-in only; text-only translation stays separate |
| External text producer | Its own side, posted to `/ingest` | Reader scripts and other clients that already have text |

## External text ingest

`POST /ingest` publishes a caption into the same event bus as local ASR, so every `/events`
consumer (desktop caption window included) displays it exactly like a recognised segment:

```json
{ "text": "hello", "language": "en", "source": "extension", "origin": "extension", "session_id": "tab-1", "final": true }
```

Every field except `text` is optional. `source` is an open string (`system`, `microphone`,
`file`, and `external` for anything unknown); `origin` names the producer and defaults to the
source. No capture session is needed.

## Retired: phone companion

The product is computer-only. The Android companion app, the phone audio source, the bridge's
phone/pair pages and the phone capture scripts were removed; they stay in git history up to tag
`mobile-v0.3.6`. A phone can still act as a plain external text producer through `/ingest`, but
nothing in this repository captures or forwards phone audio anymore.

## Security

- The bridge binds loopback by default; a non-loopback bind is an explicit operator choice.
- Token auth (`DUOSUB_TOKEN`) can be set alongside it.
- Audio never leaves the Mac; only recognised text can reach a cloud translator, and only when
  the user enables it.
