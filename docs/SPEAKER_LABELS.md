# Speaker labels & turns

DuoSub labels **who spoke** on meeting/system audio and groups consecutive
sentences by that voice. Everything runs on this machine.

## What the labels mean

- `Speaker 1`, `Speaker 2`, … are **anonymous, per-session** clusters from a voice
  embedding model (sherpa-onnx `embedding.onnx`). They are stable within one
  session, reset on the next, and are **not** identities: nothing recognises a
  person by name, and two similar voices can share a number.
- The **microphone is never clustered**: it is one known person, shown as
  “You” / “Bạn”. Feeding it into the meeting clusters would steal a speaker id
  (especially when the mic also hears the speakers without headphones).
- With no diarizer, or with the Apple Speech family (it streams text without
  utterance audio), the extension falls back to `You` (mic) / `Them` (system)
  and the desktop shows no speaker chip. `/health` reports `diarization: false`
  so the UI never promises labels it cannot deliver.

## Two units: utterance vs turn

| Unit | Owner | Meaning |
|---|---|---|
| utterance (`segment_id`) | ASR + VAD | one final line, emitted **immediately** |
| turn (`turn`) | bridge `TurnTracker` | consecutive utterances by the same voice |

A turn continues while speaker and source stay the same, the silence gap is
≤ **1.5 s**, and the turn is ≤ **45 s**. A turn id is additive on the wire
(`SegmentPayload.turn`): clients that ignore it behave exactly as before, and
nothing waits for a turn to close before a caption is shown. The desktop shows
the speaker chip once per turn; the extension carries `turn` in queue metadata
while keeping one translated row per utterance.

Apple Speech gets **no turns**: its utterance ranges are a cursor over the fed
stream (the next `t0` equals the previous `t1`, and the trailing padding is
endpoint latency, not silence), so a gap-based rule would merge a whole meeting
into one block. Its rows stay single, which is honest. Segment times still come
from Apple's own word-level timings (the last word's end), so the clock is not
the endpoint latency. Apple also does its own endpointing: the Silero VAD is not
in that path, and `/health` reports `vad: "apple-speech"` while it runs.

## What is on by default

- **Silero VAD**: embedded in the bridge binary, materialized once at
  `~/.duosub/models/silero_vad.onnx`. On the batch engines (SenseVoice,
  Whisper, …) it closes an utterance after 0.4 s of silence
  (`WISP_VAD_MIN_SILENCE_SECS`, clamped 0.2–2.0), ignores blips < 0.25 s and
  force-splits at 20 s. Measured on meeting-like speech, 0.4 s keeps one
  segment per sentence; 0.6 s merges adjacent sentences, 0.8 s merges more.
- **Diarization**: on when `~/.duosub/models/diarization/embedding.onnx`
  exists (the model pack the app downloads for speaker ID). 1.5 s of speech is
  needed before a *new* speaker may be created; shorter lines attach to the
  nearest voice instead of spawning one.

### Opting out / tuning

| Variable | Effect |
|---|---|
| `DUOSUB_DIARIZE=off` | no speaker labels (a path enables it) |
| `DUOSUB_SILERO=off` | energy gate instead of Silero |
| `WISP_LIVE_DIARIZE_SIMILARITY` | cluster threshold (default 0.5; higher splits more) |
| `WISP_LIVE_DIARIZE_MIN_NEW_SPEAKER_SECS` | min speech to mint a speaker (default 1.5) |
| `WISP_VAD_MIN_SILENCE_SECS` | silence that closes an utterance (default 0.4) |

## Measured latency (English, this Mac, system audio)

Measured through the real bridge with a 16 s English conversation, Silero VAD,
delay counted from the end of the spoken utterance to the committed final line:

| ASR family | final after speech | partial cadence | speaker labels |
|---|---|---|---|
| SenseVoice, no diarization | median 0.78–0.89 s | ~0.2–0.3 s | no |
| SenseVoice + diarization | median 1.2–1.4 s (p90 1.7 s) | ~0.2–0.3 s | yes |
| Apple Speech | ~0.5–1.25 s | ~1 s chunks | no (engine limitation) |
| Whisper medium + diarization | ~8 s, 5.4 s session start | ~6–7 s | yes |

So speaker recognition costs roughly **0.3–0.5 s on the final line only**;
partials (what the reader follows while someone speaks) are unchanged.
Whisper medium is not viable for live English on this hardware; SenseVoice is
the fast labelled option and Apple Speech the fastest unlabelled one.

## Honest limits

- Overlapping speech is not separated: one utterance gets one label.
- Short back-channels (“ok”, “vâng”) attach to the nearest voice.
- Two people with very similar voices may merge; one person changing tone or
  distance may split.
- Vietnamese accuracy of the embedding model is **not yet measured** against a
  labelled multi-speaker recording; treat labels as a reading aid, not evidence.
- Using mic + system audio in the same room duplicates audio (echo). Prefer
  headphones or one source in that case.
