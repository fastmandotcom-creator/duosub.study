//! The bridge's OWN wire contract (SSE + poll + health + session payloads).
//!
//! These types are the single source of truth between Wisp and the Live-Code extension's Mode B
//! (`wispLocalCaptionProducer`). They deliberately re-export nothing from `wisp_core` — a field
//! rename in Wisp upstream must not change the bridge wire format; the golden test below pins the
//! bytes.

use serde::Serialize;

use wisp_core::transcript::TranscriptSegment;

/// One SSE frame / poll element. `seq` is monotonic per bridge process; `ts` is epoch millis.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct BridgeEvent {
    pub seq: u64,
    pub ts: u64,
    #[serde(flatten)]
    pub body: EventBody,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EventBody {
    /// A live ASR segment, still revising (`final=false`) or committed (`final=true`).
    Segment(SegmentPayload),
    /// A capture-only raw PCM frame (no ASR): `audio_base64` = PCM16 LE mono at
    /// `sample_rate`. Sent so a cloud streaming vendor can run STT remotely.
    PcmFrame(PcmFramePayload),
    /// A session was started on the bridge.
    SessionStarted(SessionMeta),
    /// A session was stopped.
    SessionStopped {
        session_id: String,
        /// Segments emitted during the session.
        segment_count: u64,
    },
    /// Operational error surfaced to clients.
    Error { message: String },
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SessionMeta {
    pub session_id: String,
    pub language: String,
    pub sources: Vec<String>,
}

/// One transcript segment — the row a consumer upserts per utterance.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SegmentPayload {
    pub session_id: String,
    /// Stable per-utterance id (partial and final share it — consumers update one row in place).
    pub segment_id: u64,
    pub text: String,
    /// Committed (true) or still revising (false). JSON key stays `final` for consumers.
    #[serde(rename = "final")]
    pub is_final: bool,
    /// Diarized speaker index, `null` when diarization is off/unfinished.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<u32>,
    /// Speaker turn this FINAL segment belongs to (1-based, per session). Consecutive finals by
    /// the same voice share it, so a consumer can render one block per turn. Absent on partials
    /// and on producers that do not group.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<u64>,
    /// Which stream produced the segment.
    pub source: &'static str,
    /// Where the caption entered the hub when that differs from `source` (`phone`, `extension`,
    /// `cloud`). Absent for local capture, where `source` already names the origin.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// Engine confidence in `[0.0, 1.0]` when the engine reports one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f32>,
    /// Session-started ASR language (`"auto"` or a code) — context, not a per-utterance LID.
    pub language: String,
    /// Start offset in ms from session start.
    pub t0_ms: u64,
    /// End offset in ms from session start.
    pub t1_ms: u64,
}

/// Maps one core segment to the wire payload. Pure — the golden test pins its bytes.
pub fn segment_payload(
    session_id: &str,
    segment: &TranscriptSegment,
    language: &str,
) -> SegmentPayload {
    SegmentPayload {
        session_id: session_id.to_owned(),
        segment_id: segment.id,
        text: segment.text.clone(),
        is_final: matches!(segment.status, wisp_core::transcript::SegmentStatus::Final),
        speaker: segment.speaker.map(|s| s.0),
        // Turns are assigned by the session's tracker, not here: this mapping stays pure.
        turn: None,
        source: match segment.source {
            wisp_core::transcript::AudioSourceKind::Microphone => "microphone",
            wisp_core::transcript::AudioSourceKind::System => "system",
            wisp_core::transcript::AudioSourceKind::File => "file",
            wisp_core::transcript::AudioSourceKind::Phone => "phone",
            // #[non_exhaustive]: an unknown kind is an honest "other", never a dropped event.
            _ => "other",
        },
        origin: matches!(segment.source, wisp_core::transcript::AudioSourceKind::Phone)
            .then(|| "phone".to_owned()),
        confidence: segment.confidence,
        language: language.to_owned(),
        t0_ms: segment.start.as_millis() as u64,
        t1_ms: segment.end.as_millis() as u64,
    }
}

/// `GET /health` response.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct HealthResponse {
    pub ok: bool,
    pub version: &'static str,
    pub family: String,
    pub model_id: String,
    /// Model files installed on disk (no download needed).
    pub model_ready: bool,
    /// Audio sources actually constructed for the last/next session.
    pub sources: Vec<String>,
    /// Languages the ACTIVE model can transcribe (incl. "auto"). The UI validates a picked
    /// language against this closed set and fails loud when it is not achievable.
    pub supported_languages: Vec<String>,
    /// Runtime OS authorization for system-audio capture: "granted" | "denied" | "not-required".
    /// The UI reads this to tell the user exactly which permission to grant (macOS Screen
    /// Recording), instead of waiting for a session failure.
    pub system_audio: &'static str,
    /// On-device Apple Speech can run on this host (macOS 26+). Lets the UI explain an
    /// unsupported pick up front instead of failing at session start.
    pub apple_speech_available: bool,
    /// Live speaker labels are actually produced: a speaker-embedding model is configured AND
    /// the active ASR family can run it (Apple Speech cannot). The UI must not promise
    /// "Speaker 1/2/3" when this is false.
    pub diarization: bool,
    /// Segmentation backend in use: `"silero"` (neural VAD), `"energy"` (fallback gate), or
    /// `"apple-speech"` (the Apple streaming engine's own endpointing; no Wisp VAD in that path).
    pub vad: &'static str,
    /// Last event seq — clients pass it as `?since=` to subscribe live without replaying history.
    pub latest_seq: u64,
    /// Host platform description. Clients use it to show honest capability copy, not OS guesses.
    pub platform: String,
    pub arch: String,
    pub capture_backend: String,
    pub system_audio_supported: bool,
    pub session: Option<SessionStatus>,
}

/// Stable warning code: the microphone could not open, so the session runs on system audio only.
pub const WARNING_MICROPHONE_UNAVAILABLE: &str = "microphone-unavailable";
/// Stable warning code: the speaker-embedding model was configured but could not load, so this
/// session has no speaker labels (the captions themselves still run).
pub const WARNING_DIARIZATION_UNAVAILABLE: &str = "diarization-unavailable";

/// Live session status inside the health payload.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SessionStatus {
    pub active: bool,
    pub session_id: Option<String>,
    pub language: Option<String>,
    pub segment_count: u64,
    /// Stable warning codes for degraded-but-running sessions (e.g. `microphone-unavailable`).
    pub warnings: Vec<String>,
    /// Audio streams the session is listening to (`system`, `phone`, `microphone`).
    #[serde(default)]
    pub sources: Vec<String>,
}

/// `GET /events?since=<seq>` response (poll fallback). `oldest_in_ring`/`latest_seq` let a
/// client detect when its `since` has aged out of the replay window (gap → resync via health).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PollResponse {
    pub since: u64,
    pub events: Vec<BridgeEvent>,
    /// Oldest seq still replayable, or `None` when the ring is empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oldest_in_ring: Option<u64>,
    pub latest_seq: u64,
}

/// `POST /sessions/start` request body.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct StartRequest {
    /// ASR language: `"auto"` (engine auto-detect) or a pinned code.
    #[serde(default = "default_language")]
    pub language: String,
    /// Mic/system streams to open. Empty = open everything available.
    #[serde(default)]
    pub sources: Vec<String>,
    /// `capture` = raw PCM forwarding only, no ASR engine (cloud-live STT path).
    /// Default (absent) keeps the existing ASR session behavior.
    #[serde(default = "default_mode")]
    pub mode: String,
    /// Optional controller id for the multi-client lease. Old clients omit it and keep working.
    #[serde(default)]
    pub owner: String,
    /// Input device name for the microphone source. Empty/absent = the system default.
    #[serde(default)]
    pub mic_device: Option<String>,
}

fn default_mode() -> String {
    "asr".to_owned()
}

/// One raw audio frame forwarded to the client in capture-only mode.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PcmFramePayload {
    pub session_id: String,
    /// PCM16 little-endian mono, base64-encoded.
    pub audio_base64: String,
    pub sample_rate: u32,
    /// Bytes in the frame before encoding.
    pub byte_count: u32,
}

fn default_language() -> String {
    "auto".to_owned()
}

/// A controller holding the (advisory) capture lease. The hard guard remains the single session
/// slot — the lease merely lets a second GUI client say *who* owns that slot and show a useful
/// message instead of a bare 409. It expires automatically after a heartbeat timeout.
#[derive(Debug, Clone, Serialize)]
pub struct OwnerStatus {
    pub id: String,
    pub kind: String,
    pub age_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct OwnerResponse {
    pub owner: Option<OwnerStatus>,
    pub session_active: bool,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct ClaimRequest {
    pub id: String,
    #[serde(default)]
    pub kind: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct OwnerIdRequest {
    pub id: String,
}

/// Error envelope for all non-2xx responses.
#[derive(Debug, Clone, Serialize)]
pub struct ErrorResponse {
    pub error: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use wisp_core::transcript::{AudioSourceKind, SegmentStatus, TranscriptSegment};

    /// Golden wire bytes for one final segment — the extension's producer is written against these
    /// exact JSON bytes, so any accidental rename/shape change fails here first. The enum is
    /// internally tagged (`"kind":"segment"` inlines the payload fields).
    const GOLDEN_FINAL_SEGMENT: &str = r#"{"seq":42,"ts":1734567890123,"kind":"segment","session_id":"s1","segment_id":7,"text":"hello world","final":true,"speaker":2,"source":"system","confidence":0.91,"language":"en","t0_ms":1000,"t1_ms":3500}"#;

    fn final_segment() -> TranscriptSegment {
        let mut s = TranscriptSegment::new(
            7,
            "hello world",
            Duration::from_millis(1000)..Duration::from_millis(3500),
            AudioSourceKind::System,
        );
        s.status = SegmentStatus::Final;
        s.speaker = Some(wisp_core::transcript::SpeakerId(2));
        s.confidence = Some(0.91);
        s
    }

    #[test]
    fn golden_final_segment_bytes() {
        let event = BridgeEvent {
            seq: 42,
            ts: 1_734_567_890_123,
            body: EventBody::Segment(segment_payload("s1", &final_segment(), "en")),
        };
        let json = serde_json::to_string(&event).expect("serialize");
        assert_eq!(json, GOLDEN_FINAL_SEGMENT);
    }

    #[test]
    fn turn_is_serialized_when_present_and_omitted_when_absent() {
        let mut payload = segment_payload("s1", &final_segment(), "en");
        assert!(payload.turn.is_none());
        let json = serde_json::to_value(&payload).expect("serialize");
        assert!(
            json.get("turn").is_none(),
            "no turn → no key (old clients unaffected)"
        );

        payload.turn = Some(3);
        let json = serde_json::to_value(&payload).expect("serialize");
        assert_eq!(json["turn"], 3);
        // Additive field: nothing else on the wire changed.
        assert_eq!(json["segment_id"], 7);
        assert_eq!(json["speaker"], 2);
    }

    #[test]
    fn partial_segment_serializes_final_false_and_omits_null_fields() {
        let s = TranscriptSegment::new(
            3,
            "hi",
            Duration::from_millis(10)..Duration::from_millis(90),
            AudioSourceKind::Microphone,
        );
        let json = serde_json::to_string(&segment_payload("s9", &s, "auto")).expect("serialize");
        let v: serde_json::Value = serde_json::from_str(&json).expect("parse");
        assert_eq!(v["final"], false);
        assert_eq!(v["source"], "microphone");
        assert!(v.get("speaker").is_none(), "null speaker must be omitted");
        assert!(
            v.get("confidence").is_none(),
            "null confidence must be omitted"
        );
        assert_eq!(v["language"], "auto");
    }

    /// The phone is a first-class source: companion-app audio must not look like system audio
    /// in the transcript, and clients key on origin=phone for the phone indicator.
    #[test]
    fn phone_segments_map_to_source_and_origin_phone() {
        let s = TranscriptSegment::new(
            5,
            "xin chào",
            Duration::from_millis(0)..Duration::from_millis(800),
            AudioSourceKind::Phone,
        );
        let payload = segment_payload("p1", &s, "vi");
        assert_eq!(payload.source, "phone");
        assert_eq!(payload.origin.as_deref(), Some("phone"));
        let json = serde_json::to_value(&payload).expect("serialize");
        assert_eq!(json["source"], "phone");
        assert_eq!(json["origin"], "phone");
    }

    /// Golden wire bytes for a capture-only PCM frame — the cloud-live producer parses these
    /// exact fields; a rename fails here first.
    #[test]
    fn golden_pcm_frame_bytes() {
        let event = BridgeEvent {
            seq: 7,
            ts: 1_734_567_890_123,
            body: EventBody::PcmFrame(PcmFramePayload {
                session_id: "cap-1".to_owned(),
                audio_base64: "AQID".to_owned(),
                sample_rate: 48000,
                byte_count: 3,
            }),
        };
        let json = serde_json::to_string(&event).expect("serialize");
        assert!(json.contains(r#""kind":"pcm_frame""#), "wire tag: {json}");
        assert!(json.contains(r#""sample_rate":48000"#), "wire tag: {json}");
        // A capture session must NOT leak an ASR segment's golden shape.
        let v: serde_json::Value = serde_json::from_str(&json).expect("parse");
        assert_eq!(v["kind"], "pcm_frame");
        assert!(v.get("segment_id").is_none());
    }

    #[test]
    fn start_request_defaults_to_asr_mode() {
        let req: StartRequest = serde_json::from_str(r#"{"language":"vi"}"#).expect("parse");
        assert_eq!(req.mode, "asr");
        let cap: StartRequest =
            serde_json::from_str(r#"{"language":"auto","mode":"capture","sources":["system"]}"#)
                .expect("parse");
        assert_eq!(cap.mode, "capture");
        assert_eq!(cap.sources, vec!["system"]);
    }
}
