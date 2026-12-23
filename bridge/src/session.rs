//! Live session control: build the pipeline session and run it off the HTTP thread.
//!
//! The bridge owns exactly one live session at a time. Every transcript event produced by the
//! pipeline is forwarded into the [`EventBus`] as the bridge's own wire contract — `wisp_core`
//! types never cross the HTTP boundary.

use base64::Engine as _;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    mpsc, Arc, Mutex, OnceLock,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use wisp_core::audio::{AudioFrame, AudioSource, AudioSourceInfo};
use wisp_core::engine::{AsrEngine, StreamingAsrEngine};
use wisp_core::error::{Result, WispError};
use wisp_core::model::ModelFamily;
use wisp_core::model::ModelId;
use wisp_core::transcript::{AudioSourceKind, TranscriptEvent};
use wisp_engine_sherpa::{
    ParaformerEngine, SenseVoiceEngine, SherpaLiveDiarizer, SileroSegmenter, WhisperEngine,
};
use wisp_models::download::{DownloadConfig, HttpDownloader};
use wisp_models::{builtin_catalog, FsModelStore};
use wisp_pipeline::pipeline::DEFAULT_SILENCE_HANGOVER;
use wisp_pipeline::{EnergySegmenter, EnergyVad, LiveStream, Segmenter, Session, Transcriber, Vad};

use crate::bus::EventBus;
use crate::config::BridgeConfig;
use crate::contract::{
    segment_payload, BridgeEvent, EventBody, HealthResponse, PcmFramePayload, PollResponse,
    SegmentPayload, SessionMeta, SessionStatus, StartRequest, WARNING_DIARIZATION_UNAVAILABLE,
    WARNING_MICROPHONE_UNAVAILABLE,
};
use crate::turn::TurnTracker;

/// A resolved ASR model: its on-disk directory plus the catalog family the engine dispatches on.
pub struct AsrModel {
    dir: PathBuf,
    family: ModelFamily,
    /// The catalog model id (e.g. "sense-voice" / "whisper-medium").
    id: String,
    /// Exact on-disk file names declared by the catalog descriptor (e.g. "medium-tokens.txt").
    /// Whisper ships PREFIXED names, so hardcoding "tokens.txt" fails the sherpa recognizer —
    /// the descriptor is the single source of truth for what is on disk.
    files: Vec<String>,
}

impl AsrModel {
    /// Resolves the model files for the configured family, downloading when `auto_download` is on.
    /// The download is the bridge's one slow startup path — a missing model with auto-download off
    /// is a loud startup error, never a silent no-ASR session.
    pub fn resolve(cfg: &BridgeConfig) -> Result<Self> {
        Self::resolve_family(cfg, &cfg.family)
    }

    /// Resolves the model files for an explicit family string (the runtime model-switch path:
    /// `POST /models/select`). Downloads when `auto_download` is on; fails loud otherwise.
    pub fn resolve_family(cfg: &BridgeConfig, family: &str) -> Result<Self> {
        let id_str = crate::config::model_id_for_family(family);
        let id = ModelId(id_str.to_owned());
        let catalog = builtin_catalog();
        // Resolve the family + the exact on-disk file names up front (Copy out of the catalog) so
        // the catalog can then move into the store.
        let descriptor = catalog
            .iter()
            .find(|d| d.id == id)
            .ok_or_else(|| WispError::Model(format!("unknown model {id_str}")))?;
        let family = descriptor.family;
        let files: Vec<String> = descriptor.files.iter().map(|f| f.name.clone()).collect();

        if family == ModelFamily::AppleSpeech {
            #[cfg(target_os = "macos")]
            {
                if !wisp_applespeech::is_available() {
                    return Err(WispError::Engine(
                        "Apple on-device speech needs macOS 26 or newer".to_owned(),
                    ));
                }
                return Ok(Self {
                    dir: cfg.models_dir.join(&id_str),
                    family,
                    id: id_str.to_owned(),
                    files,
                });
            }
            #[cfg(not(target_os = "macos"))]
            {
                return Err(WispError::Engine(
                    "Apple on-device speech is only available on macOS 26 or newer".to_owned(),
                ));
            }
        }

        let downloader = HttpDownloader::with_config(DownloadConfig::default())
            .map_err(|e| WispError::Model(format!("download config: {e}")))?;
        let store = FsModelStore::new(&cfg.models_dir, catalog, Box::new(downloader));

        // ensure_with_progress is idempotent: a fully-installed model returns immediately (the
        // ~µs "ready" path), only a genuinely missing/partial install downloads.
        let dir = if let Some(local) = store.local_path(&id) {
            local
        } else if cfg.auto_download {
            let started = SystemTime::now();
            let path = store.ensure_with_progress(&id, &mut |downloaded, total| {
                // Log roughly every 20% so a multi-GB fetch doesn't spam stderr.
                if total > 0 && downloaded >= total / 5 {
                    eprintln!(
                        "duosub-bridge: downloading model {id_str}: {} MiB / {} MiB",
                        downloaded / 1_048_576,
                        total / 1_048_576
                    );
                }
            })?;
            eprintln!(
                "duosub-bridge: model {id_str} ready at {path:?} in {:?}",
                started.elapsed().unwrap_or_default()
            );
            path
        } else {
            store.local_path(&id).ok_or_else(|| {
                WispError::Model(format!(
                    "model {id_str} not installed under {} and auto-download is off \
                 (set DUOSUB_AUTODOWNLOAD=1 to allow the bridge to fetch it)",
                    cfg.models_dir.display()
                ))
            })?
        };

        Ok(Self {
            dir,
            family,
            id: id_str.to_owned(),
            files,
        })
    }

    /// Resolve one engine file by role from the catalog's declared names, falling back to the
    /// legacy substring scan. Fails loud with the directory listing so a missing asset is
    /// diagnosable instead of surfacing as an opaque sherpa "tokens does not exist" abort.
    fn engine_file(&self, role: &str) -> Result<PathBuf> {
        let matches = |name: &str| -> bool {
            let lower = name.to_lowercase();
            match role {
                "tokens" => lower.ends_with("tokens.txt"),
                "encoder" => lower.contains("encoder"),
                "decoder" => lower.contains("decoder"),
                _ => lower.ends_with(".onnx"),
            }
        };
        if let Some(name) = self.files.iter().find(|n| matches(n)) {
            let path = self.dir.join(name);
            if path.is_file() {
                return Ok(path);
            }
        }
        if let Ok(entries) = std::fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if matches(&name) && entry.path().is_file() {
                    return Ok(entry.path());
                }
            }
        }
        let present: Vec<String> = std::fs::read_dir(&self.dir)
            .map(|rd| {
                rd.flatten()
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .collect()
            })
            .unwrap_or_default();
        Err(WispError::Model(format!(
            "model {} has no {role} file in {} (present: {present:?})",
            self.id,
            self.dir.display()
        )))
    }

    /// The catalog model id this instance serves (e.g. "sense-voice").
    pub fn id_str(&self) -> &str {
        &self.id
    }

    /// The languages this model can actually transcribe, plus "auto". Per-family verified set
    /// (NOT the catalog descriptor's `languages`, which is a HIGHLIGHTED subset — whisper declares
    /// only 4 languages though it is the 99-language multilingual model; descriptor-driven gating
    /// would wrongly reject Vietnamese, which is live-verified to transcribe on whisper medium).
    /// This is the bridge's capability contract — the extension validates a picked language against
    /// it and fails loud instead of serving garbled text.
    pub fn supported_languages(&self) -> &'static [&'static str] {
        match self.family {
            ModelFamily::SenseVoice => &["auto", "zh", "en", "ja", "ko", "yue"],
            ModelFamily::AppleSpeech => &["auto", "en", "zh", "ja", "ko", "yue"],
            ModelFamily::Whisper => &[
                "auto", "vi", "en", "zh", "ja", "ko", "yue", "es", "fr", "de", "ru",
            ],
            _ => &["auto"],
        }
    }

    /// Builds the ASR engine for this model directory, dispatched on the catalog family.
    /// Mirrors the app's per-family file discovery (encoder/decoder/model .onnx + tokens.txt).
    pub fn build_engine(&self, language: &str) -> Result<Box<dyn AsrEngine>> {
        let dir = &self.dir;

        match self.family {
            ModelFamily::SenseVoice => {
                // SenseVoice's model file is the only .onnx that is not encoder/decoder.
                let model_file = self.engine_file("model")?;
                let tokens = self.engine_file("tokens")?;
                Ok(Box::new(SenseVoiceEngine::new(
                    &model_file,
                    &tokens,
                    language,
                )?))
            }
            ModelFamily::Whisper => {
                let encoder = self.engine_file("encoder")?;
                let decoder = self.engine_file("decoder")?;
                let tokens = self.engine_file("tokens")?;
                // Cantonese tokens exist only in Whisper large-v3; smaller sizes fall back to zh
                // (same policy as the app).
                let language = if language == "yue" && !dir.to_string_lossy().contains("large-v3") {
                    "zh"
                } else {
                    language
                };
                // "auto" is OUR vocabulary, not Whisper's. Whisper/sherpa spell auto-detect as the
                // EMPTY string; handing it the literal "auto" makes it an unknown language token,
                // so detection collapses to a wrong language — measured on Vietnamese audio it
                // emitted Chinese/Korean gibberish ("ho nine 종da学u and.") where a pinned "vi"
                // produced the correct sentence. Translate our token at the boundary.
                Ok(Box::new(WhisperEngine::new(
                    &encoder,
                    &decoder,
                    &tokens,
                    whisper_language_token(language),
                )?))
            }
            ModelFamily::Paraformer => {
                let model_file = self.engine_file("model")?;
                let tokens = self.engine_file("tokens")?;
                Ok(Box::new(ParaformerEngine::new(&model_file, &tokens)?))
            }
            ModelFamily::AppleSpeech => Err(WispError::Engine(
                "Apple on-device speech is streaming and must use the streaming session path"
                    .to_owned(),
            )),
            other => Err(WispError::Engine(format!(
                "bridge does not serve model family {other:?} yet"
            ))),
        }
    }

    /// Builds Apple's native streaming engine. Its OS-owned language asset is managed by Speech;
    /// no Wisp model directory or download is required.
    fn build_streaming_engine(&self, language: &str) -> Result<Box<dyn StreamingAsrEngine>> {
        if self.family != ModelFamily::AppleSpeech {
            return Err(WispError::Engine(format!(
                "model family {:?} is not a streaming bridge engine",
                self.family
            )));
        }

        if language != "auto" && !self.supported_languages().contains(&language) {
            return Err(WispError::Engine(format!(
                "Apple on-device speech does not support language {language:?}; supported: {:?}",
                self.supported_languages()
            )));
        }

        #[cfg(target_os = "macos")]
        {
            let locale = wisp_applespeech::locale_for_language(language);
            Ok(Box::new(wisp_applespeech::AppleSpeechEngine::new(&locale)?))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = language;
            Err(WispError::Engine(
                "Apple on-device speech is only available on macOS 26 or newer".to_owned(),
            ))
        }
    }
}

/// Did the caller explicitly ask for this source (as opposed to "whatever you can open")?
fn explicitly_requested(requested: &[String], source: &str) -> bool {
    requested.iter().any(|s| s == source)
}

/// Opened audio streams plus the warning codes for sources that degraded (never silent).
type OpenedStreams = (Vec<(Box<dyn AudioSource>, AudioSourceKind)>, Vec<String>);

/// Open streams → the names clients see in `session_started` and the start reply.
fn stream_name(kind: &AudioSourceKind, source_name: &str) -> String {
    match kind {
        AudioSourceKind::Microphone => "microphone".to_owned(),
        // The phone has its own kind now; older builds reported it as a System stream.
        AudioSourceKind::Phone if source_name == "phone-mic" => "phone-mic".to_owned(),
        AudioSourceKind::Phone => "phone".to_owned(),
        AudioSourceKind::System if source_name == "phone" => "phone".to_owned(),
        AudioSourceKind::System => "system".to_owned(),
        _ => "other".to_owned(),
    }
}

/// Per-stream audio sources the bridge knows how to open, tagged with their source kind.
/// Both streams share one engine (the session's shared transcriber), so mic + system get a single
/// coherent language and rolling context — the app's dual-stream design.
fn open_streams(requested: &[String], mic_device: Option<&str>) -> Result<OpenedStreams> {
    let want_mic = requested.is_empty() || requested.iter().any(|s| s == "microphone");
    let want_system = requested.is_empty() || requested.iter().any(|s| s == "system");
    // The phone is an explicit-only source: it has no audio until the companion app pushes
    // some, so it must never be opened by a default "everything available" request. Its app
    // audio and its microphone are separate signals, like the Mac's.
    let want_phone = requested.iter().any(|s| s == "phone");
    let want_phone_mic = requested.iter().any(|s| s == "phone-mic");

    let mut streams: Vec<(Box<dyn AudioSource>, AudioSourceKind)> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    if want_phone {
        streams.push((Box::new(open_phone_source(PhoneSignal::Playback)), AudioSourceKind::Phone));
    }
    if want_phone_mic {
        streams.push((Box::new(open_phone_source(PhoneSignal::Mic)), AudioSourceKind::Phone));
    }

    // An EXPLICITLY requested source must either open or fail the session. Silently degrading
    // (system audio denied → quietly record the microphone) is what made the UI claim it was
    // "listening" while capturing the wrong thing entirely.
    // System audio is the PRODUCT PLEDGE of this bridge (meeting captions from system audio).
    // Open it FIRST, and if it was explicitly requested and fails, fail the whole session with
    // the permission fix immediately — do NOT let a secondary microphone error (coreaudio-rs,
    // default input config) mask the actionable system-audio error. Both sources can fail; the
    // end user always needs to be told about the one whose fix is a System Settings toggle.
    let mut system_open_err: Option<String> = None;
    if want_system {
        match open_system_source() {
            Ok(src) => {
                SYSTEM_CAPTURE_OPEN.store(true, std::sync::atomic::Ordering::SeqCst);
                streams.push((Box::new(src), AudioSourceKind::System));
            }
            Err(e) => {
                let msg = format!("duosub-bridge: system audio capture unavailable: {e:?}");
                eprintln!("{msg}");
                if explicitly_requested(requested, "system") {
                    system_open_err = Some(
                        "system audio capture failed — turn on “DuoSub Bridge” in System Settings → \
                         Privacy & Security → Screen & System Audio Recording, then retry. \
                         (This toggle is a separate macOS grant from Microphone; it is the one that \
                         actually captures meeting/system audio for captions.)".into(),
                    );
                }
            }
        }
    }
    if want_mic {
        let opened = match mic_device.filter(|name| !name.is_empty()) {
            Some(name) => wisp_audio::MicSource::from_device(name),
            None => wisp_audio::MicSource::from_default(),
        };
        match opened {
            Ok(src) => {
                if let Ok(mut slot) = MIC_DEVICE.lock() {
                    *slot = Some(src.info().name);
                }
                streams.push((
                    Box::new(MeteringSource { inner: src }),
                    AudioSourceKind::Microphone,
                ))
            }
            Err(e) => {
                eprintln!("duosub-bridge: microphone capture unavailable: {e:?}");
                // The microphone only ADDS the user's own voice on top of system audio. When
                // system audio is already open, a mic failure degrades to system-only (logged
                // above) instead of killing the meeting captions. A mic-only request, or no
                // other open stream, still fails loudly.
                let system_stream_open = !streams.is_empty();
                if system_stream_open {
                    warnings.push(WARNING_MICROPHONE_UNAVAILABLE.to_owned());
                }
                if explicitly_requested(requested, "microphone")
                    && system_open_err.is_none()
                    && !system_stream_open
                {
                    system_open_err = Some(format!(
                        "microphone capture failed: {e:?} — allow microphone access for this app \
                         in System Settings → Privacy & Security → Microphone (or stop selecting \
                         'microphone' as a source)"
                    ));
                }
            }
        }
    }

    if let Some(msg) = system_open_err {
        return Err(WispError::Audio(msg));
    }
    if streams.is_empty() {
        return Err(WispError::Audio(
            "no audio source available (neither microphone nor system audio could open)".to_owned(),
        ));
    }
    Ok((streams, warnings))
}

/// System/meeting audio capture — ScreenCaptureKit (macOS), WASAPI loopback (Windows),
/// PulseAudio/PipeWire monitor (Linux).
/// The source is built lazily at session start; the health check reports only what the host
/// supports (compile-time), so probing permission state is the caller's problem, not ours.
#[cfg(target_os = "macos")]
fn open_system_source() -> std::result::Result<wisp_screencapture::ScreenCaptureSource, WispError> {
    wisp_screencapture::ScreenCaptureSource::new()
}

#[cfg(target_os = "windows")]
fn open_system_source() -> std::result::Result<wisp_loopback::WasapiLoopbackSource, WispError> {
    wisp_loopback::WasapiLoopbackSource::new()
}

#[cfg(target_os = "linux")]
fn open_system_source() -> std::result::Result<wisp_pulseloopback::PulseLoopbackSource, WispError> {
    wisp_pulseloopback::PulseLoopbackSource::new()
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn open_system_source() -> std::result::Result<(), WispError> {
    Err(WispError::Audio(
        "system audio capture requires macOS (ScreenCaptureKit), Windows (WASAPI) or Linux (PulseAudio monitor)"
            .to_owned(),
    ))
}

// ---------------------------------------------------------------------------
// Phone audio ingest - PCM pushed by the Android companion over POST /ingest/audio
// ---------------------------------------------------------------------------

/// The phone streams 16 kHz mono PCM16 - the rate every ASR engine here expects.
pub const PHONE_SAMPLE_RATE: u32 = 16_000;
/// 100 ms frames keep the VAD cadence identical to the local capture sources.
const PHONE_FRAME_SAMPLES: usize = 1_600;

/// Which of the phone's two signals a chunk carries: what apps play, or the phone's mic.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PhoneSignal {
    Playback,
    Mic,
}

impl PhoneSignal {
    /// Stable stream name clients see (`phone` / `phone-mic`).
    pub fn stream_name(self) -> &'static str {
        match self {
            PhoneSignal::Playback => "phone",
            PhoneSignal::Mic => "phone-mic",
        }
    }
}

#[derive(Default)]
struct PhoneHub {
    /// Present while a session owns that phone signal; dropped on stop to end the stream.
    playback: Option<mpsc::Sender<Vec<f32>>>,
    mic: Option<mpsc::Sender<Vec<f32>>>,
}

impl PhoneHub {
    fn slot(&mut self, signal: PhoneSignal) -> &mut Option<mpsc::Sender<Vec<f32>>> {
        match signal {
            PhoneSignal::Playback => &mut self.playback,
            PhoneSignal::Mic => &mut self.mic,
        }
    }
}

static PHONE_HUB: OnceLock<Mutex<PhoneHub>> = OnceLock::new();

fn phone_hub() -> &'static Mutex<PhoneHub> {
    PHONE_HUB.get_or_init(|| Mutex::new(PhoneHub::default()))
}

/// Push PCM samples (f32, mono, 16 kHz) into the running phone source for that signal.
pub fn push_phone_pcm(samples: Vec<f32>, signal: PhoneSignal) -> std::result::Result<(), String> {
    let mut hub = phone_hub().lock().unwrap();
    match hub.slot(signal) {
        Some(tx) => tx
            .send(samples)
            .map_err(|_| "phone audio session is not running".to_owned()),
        None => Err(format!(
            "the phone's {} is not being listened to - start a session with sources [\"{}\"]",
            if signal == PhoneSignal::Mic { "microphone" } else { "app audio" },
            signal.stream_name()
        )),
    }
}

/// [`AudioSource`] backed by the ingest channel: the phone pushes, the pipeline pulls.
struct PhoneAudioSource {
    rx: mpsc::Receiver<Vec<f32>>,
    pending: Vec<f32>,
    timestamp: Duration,
    signal: PhoneSignal,
}

impl AudioSource for PhoneAudioSource {
    fn info(&self) -> AudioSourceInfo {
        AudioSourceInfo {
            kind: AudioSourceKind::Phone,
            name: self.signal.stream_name().to_owned(),
        }
    }

    fn next_frame(&mut self) -> Result<Option<AudioFrame>> {
        loop {
            if self.pending.len() >= PHONE_FRAME_SAMPLES {
                let samples: Vec<f32> = self.pending.drain(..PHONE_FRAME_SAMPLES).collect();
                let frame = AudioFrame::new(samples, PHONE_SAMPLE_RATE, 1, self.timestamp);
                self.timestamp += frame.duration();
                return Ok(Some(frame));
            }
            match self.rx.recv() {
                Ok(chunk) => self.pending.extend(chunk),
                Err(_) => {
                    // The sender was dropped by stop_session (or replaced by a newer
                    // session): flush the tail, then end so the pipeline can join.
                    if self.pending.is_empty() {
                        return Ok(None);
                    }
                    let samples = std::mem::take(&mut self.pending);
                    let frame = AudioFrame::new(samples, PHONE_SAMPLE_RATE, 1, self.timestamp);
                    self.timestamp += frame.duration();
                    return Ok(Some(frame));
                }
            }
        }
    }
}

/// Register a fresh channel for this session and return its source.
fn open_phone_source(signal: PhoneSignal) -> PhoneAudioSource {
    let (tx, rx) = mpsc::channel();
    *phone_hub().lock().unwrap().slot(signal) = Some(tx);
    PhoneAudioSource {
        rx,
        pending: Vec::new(),
        timestamp: Duration::ZERO,
        signal,
    }
}

/// Drop the ingest senders so a blocked source ends instead of hanging the stop/join path.
fn close_phone_source() {
    let mut hub = phone_hub().lock().unwrap();
    hub.playback = None;
    hub.mic = None;
}

/// A started live session and its pipeline handle.
pub struct LiveSession {
    pub id: String,
    pub language: String,
    pub segment_count: Arc<AtomicU64>,
    /// Stable warning codes from session start (degraded sources), surfaced via status + start reply.
    pub warnings: Vec<String>,
    /// Audio streams this session opened (`system`, `phone`, `microphone`): clients use it to
    /// tell "connected" from "actually being heard".
    pub sources: Vec<String>,
    session: Option<PipelineSessions>,
    /// Raw-PCM capture threads (capture-only mode); joined on stop.
    capture_handles: Vec<std::thread::JoinHandle<()>>,
}

/// One logical bridge session may own one streaming pipeline per source (Apple Speech) or a single
/// multi-source pipeline (the existing batch engines). Keeping the wrapper preserves the bridge's
/// one-session stop/reap lifecycle.
#[derive(Default)]
struct PipelineSessions {
    sessions: Vec<Session>,
}

impl PipelineSessions {
    fn single(session: Session) -> Self {
        Self {
            sessions: vec![session],
        }
    }

    fn push(&mut self, session: Session) {
        self.sessions.push(session);
    }

    fn stop(self) -> Result<()> {
        for session in &self.sessions {
            session.signal_stop();
        }
        let mut first_error = None;
        for session in self.sessions {
            if let Err(error) = session.stop() {
                first_error.get_or_insert(error);
            }
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

impl LiveSession {
    pub fn status(&self) -> SessionStatus {
        SessionStatus {
            active: true,
            session_id: Some(self.id.clone()),
            language: Some(self.language.clone()),
            segment_count: self.segment_count.load(Ordering::Relaxed),
            warnings: self.warnings.clone(),
            sources: self.sources.clone(),
        }
    }
}

/// Starts a live transcription session, wiring the requested audio streams through the engine.
pub fn start_session(
    cfg: &BridgeConfig,
    bus: &EventBus,
    model: &AsrModel,
    req: &StartRequest,
) -> Result<LiveSession> {
    let language = if req.language.trim().is_empty() {
        "auto".to_owned()
    } else {
        req.language.trim().to_owned()
    };

    let apple_streaming = model.family == ModelFamily::AppleSpeech;
    let mut transcriber = if apple_streaming {
        None
    } else {
        Some(Transcriber::new(
            model.build_engine(&language)?,
            AudioSourceKind::System,
        ))
    };

    // A diarizer that cannot load must be VISIBLE, not a silent eprintln: the sidecar's stderr is
    // discarded, so the session carries the stable warning code instead.
    let mut diarization_warning: Option<&'static str> = None;
    if apple_streaming {
        if cfg.diarize.is_some() {
            eprintln!(
                "duosub-bridge: Apple Speech streaming does not provide speaker diarization; speaker labels are unavailable"
            );
        }
    } else {
        if let Some(dir) = &cfg.diarize {
            match SherpaLiveDiarizer::new(&dir.join("embedding.onnx")) {
                Ok(diarizer) => {
                    transcriber = transcriber.map(|t| t.with_diarizer(Box::new(diarizer)))
                }
                Err(e) => {
                    eprintln!(
                        "duosub-bridge: live diarizer load failed ({e:?}); skipping speaker labels"
                    );
                    diarization_warning = Some(WARNING_DIARIZATION_UNAVAILABLE);
                }
            }
        }
    }

    let (streams, mut warnings) = open_streams(&req.sources, req.mic_device.as_deref())?;
    if let Some(code) = diarization_warning {
        warnings.push(code.to_owned());
    }
    let stream_names: Vec<String> = streams
        .iter()
        .map(|(source, kind)| stream_name(kind, &source.info().name))
        .collect();

    let session_id = uuid::Uuid::now_v7().to_string();
    let counter = Arc::new(AtomicU64::new(0));
    // One turn sequence per session, shared by every stream's sink so ids never collide.
    let turns = Arc::new(Mutex::new(TurnTracker::new()));
    let session = if apple_streaming {
        // Apple Speech consumes one audio timeline per engine. Build all engines before spawning
        // any capture thread, so a failed engine initialization cannot leave a partial session up.
        let engines_result: Result<Vec<Box<dyn StreamingAsrEngine>>> = streams
            .iter()
            .map(|_| model.build_streaming_engine(&language))
            .collect();
        let engines = match engines_result {
            Ok(engines) => engines,
            Err(error) => {
                SYSTEM_CAPTURE_OPEN.store(false, Ordering::SeqCst);
                return Err(error);
            }
        };
        let next_segment_id = Arc::new(AtomicU64::new(0));
        let mut sessions = PipelineSessions::default();
        for ((source, kind), engine) in streams.into_iter().zip(engines) {
            let sink = streaming_event_sink(
                bus.clone(),
                session_id.clone(),
                language.clone(),
                Arc::clone(&counter),
                Arc::clone(&next_segment_id),
            );
            sessions.push(Session::spawn_streaming(engine, source, sink, None, kind));
        }
        sessions
    } else {
        let live_streams: Vec<LiveStream> = streams
            .into_iter()
            .map(|(source, kind)| LiveStream {
                segmenter: build_segmenter(cfg, kind),
                source,
                denoiser: None,
                kind,
            })
            .collect();
        let transcriber = transcriber.ok_or_else(|| {
            WispError::Engine("non-streaming bridge model was not initialized".to_owned())
        })?;
        let sink = batch_event_sink(
            bus.clone(),
            session_id.clone(),
            language.clone(),
            Arc::clone(&counter),
            Arc::clone(&turns),
        );
        PipelineSessions::single(Session::spawn_live_multi(live_streams, transcriber, sink))
    };

    bus.publish(&BridgeEvent {
        seq: 0,
        ts: now_ms(),
        body: EventBody::SessionStarted(SessionMeta {
            session_id: session_id.clone(),
            language: language.clone(),
            sources: stream_names.clone(),
        }),
    });

    eprintln!(
        "duosub-bridge: session {session_id} started (language={language}, sources={stream_names:?})"
    );

    Ok(LiveSession {
        id: session_id,
        language,
        segment_count: counter,
        warnings,
        sources: stream_names,
        session: Some(session),
        capture_handles: Vec::new(),
    })
}

/// Starts a capture-only session: raw audio streams are opened and forwarded to the event bus as
/// `PcmFrame` events (base64 PCM16 mono). No ASR engine is built — the model file is never
/// touched — so this path stays fast and is what `cloud-live` STT consumes.
pub fn start_capture_session(
    _cfg: &BridgeConfig,
    bus: &EventBus,
    req: &StartRequest,
) -> Result<LiveSession> {
    let (streams, warnings) = open_streams(&req.sources, req.mic_device.as_deref())?;
    let stream_names: Vec<String> = streams
        .iter()
        .map(|(source, kind)| stream_name(kind, &source.info().name))
        .collect();

    let session_id = uuid::Uuid::now_v7().to_string();
    let counter = Arc::new(AtomicU64::new(0));
    let counter_sink = Arc::clone(&counter);
    let bus_sink = bus.clone();
    let id_sink = session_id.clone();

    let mut handles: Vec<std::thread::JoinHandle<()>> = Vec::new();
    for mut source in streams.into_iter().map(|(s, _)| s) {
        let id = id_sink.clone();
        let counter = counter_sink.clone();
        let bus = bus_sink.clone();
        let handle = std::thread::spawn(move || {
            while let Ok(Some(frame)) = source.next_frame() {
                if frame.is_empty() {
                    continue;
                }
                // Convert interleaved f32 samples to mono PCM16 LE, resampled to nothing (the
                // vendor re-resamples on its side; we ship the capture rate honestly).
                let mono = downmix_mono(&frame.samples, frame.channels);
                let pcm: Vec<u16> = mono
                    .iter()
                    .map(|s| {
                        let clamped = s.clamp(-1.0_f32, 1.0_f32);
                        (clamped * 32767.0_f32) as i16 as u16
                    })
                    .collect();
                let bytes: Vec<u8> = pcm.iter().flat_map(|v| v.to_le_bytes()).collect();
                counter.fetch_add(1, Ordering::Relaxed);
                bus.publish(&BridgeEvent {
                    seq: 0,
                    ts: now_ms(),
                    body: EventBody::PcmFrame(PcmFramePayload {
                        session_id: id.clone(),
                        audio_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
                        sample_rate: frame.sample_rate,
                        byte_count: bytes.len() as u32,
                    }),
                });
            }
        });
        handles.push(handle);
    }

    bus.publish(&BridgeEvent {
        seq: 0,
        ts: now_ms(),
        body: EventBody::SessionStarted(SessionMeta {
            session_id: session_id.clone(),
            language: "capture".to_owned(),
            sources: stream_names.clone(),
        }),
    });
    eprintln!("duosub-bridge: capture session {session_id} started (sources={stream_names:?})");

    // The handles live on the session so `stop_session` can join them.
    Ok(LiveSession {
        id: session_id,
        language: "capture".to_owned(),
        segment_count: counter,
        warnings,
        sources: stream_names,
        session: None,
        capture_handles: handles,
    })
}

/// f32 interleaved → mono: average the channels.
fn downmix_mono(samples: &[f32], channels: u16) -> Vec<f32> {
    let ch = channels.max(1) as usize;
    let frames = samples.len() / ch;
    (0..frames)
        .map(|i| {
            let start = i * ch;
            let sum: f32 = samples[start..start + ch].iter().sum();
            sum / ch as f32
        })
        .collect()
}
pub fn stop_session(bus: &EventBus, session: &mut LiveSession) {
    SYSTEM_CAPTURE_OPEN.store(false, std::sync::atomic::Ordering::SeqCst);
    // Unblock a phone source waiting on the ingest channel so the pipeline can join.
    close_phone_source();
    if let Some(wisp_session) = session.session.take() {
        if let Err(e) = wisp_session.stop() {
            eprintln!("duosub-bridge: session stop reported: {e:?}");
        }
    }
    // Join raw-PCM capture threads (capture-only mode); closing the AudioSources stops them.
    session.capture_handles.drain(..).for_each(|h| {
        let _ = h.join();
    });
    bus.publish(&BridgeEvent {
        seq: 0,
        ts: now_ms(),
        body: EventBody::SessionStopped {
            session_id: session.id.clone(),
            segment_count: session.segment_count.load(Ordering::Relaxed),
        },
    });
    eprintln!("duosub-bridge: session {} stopped", session.id);
}

/// Groups a FINAL segment into its speaker turn (see [`TurnTracker`]). Partials are never
/// grouped: their speaker is unknown until the utterance closes.
fn assign_turn(turns: &Mutex<TurnTracker>, payload: &mut SegmentPayload) {
    if !payload.is_final {
        return;
    }
    // Same voice = same speaker id; without diarization the source is the honest key.
    let key = match payload.speaker {
        Some(speaker) => format!("{}:spk{speaker}", payload.source),
        None => format!("{}:single", payload.source),
    };
    let mut tracker = turns.lock().unwrap_or_else(|poison| poison.into_inner());
    payload.turn = Some(tracker.observe(&key, payload.t0_ms, payload.t1_ms));
}

fn batch_event_sink(
    bus: EventBus,
    session_id: String,
    language: String,
    segment_count: Arc<AtomicU64>,
    turns: Arc<Mutex<TurnTracker>>,
) -> wisp_pipeline::EventSink {
    Box::new(move |event| {
        if let TranscriptEvent::Segment(segment) = event {
            segment_count.fetch_add(1, Ordering::Relaxed);
            let mut payload = segment_payload(&session_id, &segment, &language);
            assign_turn(&turns, &mut payload);
            bus.publish(&BridgeEvent {
                seq: 0,
                ts: now_ms(),
                body: EventBody::Segment(payload),
            });
        }
    })
}

/// Sink for the Apple Speech streaming path. No turn ids here on purpose: Apple's utterance
/// ranges are a cursor over the fed audio (the next utterance starts where the previous one
/// ended), and the trailing padding is endpoint latency, not silence. Measured on synthesized
/// meeting audio: real pauses of 0.5/0.85/1.8 s surfaced as gaps of 0.06/0.0/0.0 s, so a
/// gap-based turn rule would merge a whole meeting into one block. The pipeline still stamps
/// each segment with Apple's own word end, so timestamps are honest even though turns are not
/// derivable.
fn streaming_event_sink(
    bus: EventBus,
    session_id: String,
    language: String,
    segment_count: Arc<AtomicU64>,
    next_segment_id: Arc<AtomicU64>,
) -> wisp_pipeline::EventSink {
    let mut active_segment: Option<(u64, u64)> = None;
    Box::new(move |event| {
        if let TranscriptEvent::Segment(mut segment) = event {
            let wire_id = match active_segment {
                Some((engine_id, wire_id)) if engine_id == segment.id => wire_id,
                _ => {
                    let wire_id = next_segment_id.fetch_add(1, Ordering::Relaxed);
                    active_segment = Some((segment.id, wire_id));
                    wire_id
                }
            };
            segment.id = wire_id;
            if segment.status == wisp_core::transcript::SegmentStatus::Final {
                active_segment = None;
            }
            segment_count.fetch_add(1, Ordering::Relaxed);
            bus.publish(&BridgeEvent {
                seq: 0,
                ts: now_ms(),
                body: EventBody::Segment(segment_payload(&session_id, &segment, &language)),
            });
        }
    })
}

/// Publishes an operational error to live subscribers so a degraded state is visible, not silent.
pub fn publish_error(bus: &EventBus, message: &str) {
    bus.publish(&BridgeEvent {
        seq: 0,
        ts: now_ms(),
        body: EventBody::Error {
            message: message.to_owned(),
        },
    });
}

/// Silero VAD when configured and loadable, otherwise the dependency-free energy gate — the same
/// fallback the app uses so capture keeps working with no VAD asset.
fn build_segmenter(cfg: &BridgeConfig, kind: AudioSourceKind) -> Box<dyn Segmenter> {
    if let Some(path) = &cfg.silero {
        if let Ok(seg) = SileroSegmenter::new(path) {
            return Box::new(seg);
        }
        eprintln!("duosub-bridge: Silero VAD load failed ({path:?}); using energy gate");
    }
    let vad: Box<dyn Vad> = match kind {
        // The app uses a slightly louder floor for the mic than for the mixed stream.
        AudioSourceKind::Microphone => Box::new(EnergyVad::new(0.012)),
        // 0.01 missed real playback that was clearly audible (minutes of video, zero segments)
        // while a loud `say` still closed. 0.004 hears normal media without treating digital silence as speech.
        _ => Box::new(EnergyVad::new(0.004)),
    };
    Box::new(EnergySegmenter::new(vad, DEFAULT_SILENCE_HANGOVER))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Builds the poll-fallback response for a `since` marker, with the ring window so a client can
/// detect when its marker has aged out (gap → resync).
pub fn poll_response(bus: &EventBus, since: u64) -> PollResponse {
    PollResponse {
        since,
        events: bus.replay_after(since),
        oldest_in_ring: bus.oldest_seq(),
        latest_seq: bus.latest_seq(),
    }
}

/// `GET /health` body — built per request so the active session stays current.
pub fn health(
    model: &AsrModel,
    active: Option<SessionStatus>,
    latest_seq: u64,
    cfg: &BridgeConfig,
) -> HealthResponse {
    let host = crate::platform::platform_info();
    HealthResponse {
        ok: true,
        version: env!("CARGO_PKG_VERSION"),
        family: model.id_str().to_owned(),
        model_id: model.id_str().to_owned(),
        // Model files installed on disk (no download needed).
        model_ready: true,
        sources: available_sources(),
        supported_languages: model
            .supported_languages()
            .iter()
            .map(|s| s.to_string())
            .collect(),
        // A live capture outranks the preflight: it is observed fact, not a prediction.
        system_audio: if SYSTEM_CAPTURE_OPEN.load(std::sync::atomic::Ordering::SeqCst) {
            "granted"
        } else {
            system_audio_authorization()
        },
        apple_speech_available: apple_speech_available(),
        // Honest capability, not a promise: Apple Speech streams text without utterance audio
        // for the diarizer, and no embedding model means no labels at all.
        diarization: cfg.diarize.is_some() && model.family != ModelFamily::AppleSpeech,
        // The Apple streaming engine does its own endpointing: the Silero VAD is not in that path,
        // so reporting "silero" while it runs would describe a pipeline that is not executing.
        vad: if model.family == ModelFamily::AppleSpeech {
            "apple-speech"
        } else if cfg.silero.is_some() {
            "silero"
        } else {
            "energy"
        },
        latest_seq,
        platform: host.os.to_owned(),
        arch: host.arch.to_owned(),
        capture_backend: host.capture_backend.to_owned(),
        system_audio_supported: host.system_audio_supported,
        session: active,
    }
}

/// Apple on-device speech needs macOS 26+; every other host reports `false`.
#[cfg(target_os = "macos")]
fn apple_speech_available() -> bool {
    wisp_applespeech::is_available()
}

#[cfg(not(target_os = "macos"))]
fn apple_speech_available() -> bool {
    false
}

/// Whether a system-audio capture stream is CURRENTLY open. A running capture is hard proof that
/// the TCC grant works, which the preflight call alone cannot guarantee: measured on macOS 27 the
/// preflight kept reporting "denied" while system audio streamed correctly into captions. Health
/// must never tell a user their permission is missing while their captions flow.
static SYSTEM_CAPTURE_OPEN: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Peak level of the newest microphone frame plus when it arrived, for the desktop's live
/// "recording" indicator (`GET /mic/level`). A short freshness window makes a silent or closed
/// mic read as inactive instead of showing a frozen level.
static MIC_LEVEL: std::sync::Mutex<Option<(f32, std::time::Instant)>> =
    std::sync::Mutex::new(None);

/// Name of the input device the microphone source opened, for the desktop's picker.
static MIC_DEVICE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// `(device name, level, active)` for the desktop's mic indicator.
pub fn mic_state() -> (Option<String>, f32, bool) {
    let device = MIC_DEVICE.lock().ok().and_then(|slot| slot.clone());
    let (level, active) = mic_level();
    (device, level, active)
}

fn note_mic_peak(samples: &[f32]) {
    let peak = samples.iter().fold(0.0_f32, |max, s| max.max(s.abs()));
    if let Ok(mut slot) = MIC_LEVEL.lock() {
        *slot = Some((peak, std::time::Instant::now()));
    }
}

/// `(level, active)`: active only while frames keep arriving.
pub fn mic_level() -> (f32, bool) {
    match MIC_LEVEL.lock().ok().and_then(|slot| *slot) {
        Some((level, at)) if at.elapsed() < Duration::from_millis(400) => (level, true),
        _ => (0.0, false),
    }
}

/// Wraps a source and records its peak level for the UI (currently the microphone).
struct MeteringSource<S> {
    inner: S,
}

impl<S: AudioSource> AudioSource for MeteringSource<S> {
    fn info(&self) -> AudioSourceInfo {
        self.inner.info()
    }

    fn next_frame(&mut self) -> Result<Option<AudioFrame>> {
        let frame = self.inner.next_frame()?;
        if let Some(frame) = &frame {
            note_mic_peak(&frame.samples);
        }
        Ok(frame)
    }
}

/// Whisper language token for a product language code: `auto` (our vocabulary) becomes the empty
/// string Whisper/sherpa uses for auto-detect. Everything else passes through untouched.
#[cfg(target_os = "macos")]
fn whisper_language_token(language: &str) -> &str {
    if language == "auto" {
        ""
    } else {
        language
    }
}

/// Runtime OS authorization for system-audio capture. On macOS the ScreenCaptureKit capture is
/// gated by the TCC "Screen & System Audio Recording" permission, which the UI must be able to
/// explain before a session starts (a denied permission is invisible in every other field).
#[cfg(target_os = "macos")]
pub fn system_audio_authorization() -> &'static str {
    // Cheap, non-blocking, never prompts: exactly what a health poll may call.
    if core_graphics::access::ScreenCaptureAccess::default().preflight() {
        "granted"
    } else {
        "denied"
    }
}

#[cfg(not(target_os = "macos"))]
pub fn system_audio_authorization() -> &'static str {
    "not-required"
}

/// How long to wait before macOS may be asked for screen capture AGAIN. The prompt is a modal
/// system dialog: asking on every failed session start (the extension retries a denied session
/// every few seconds) spammed the user with an un-closable popup. One ask, then quiet.
const PERMISSION_ASK_COOLDOWN_MS: u64 = 15 * 60 * 1000;

/// Wall-clock ms of the last permission ask (0 = never asked in this process).
static PERMISSION_ASKED_AT_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn now_mono_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The pane that holds the Screen & System Audio Recording toggle on macOS 13+.
/// Chrome cannot open `x-apple:` (`tabs.create` fails silently) — only `open` from this process can.
pub const CAPTURE_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture";

/// Opens System Settings on the capture-permission toggle. Not throttled: a button click is the
/// user asking, and swallowing that ask is how the previous UI looked broken.
#[cfg(target_os = "macos")]
pub fn open_capture_settings() -> bool {
    let ok = std::process::Command::new("open")
        .arg(CAPTURE_SETTINGS_URL)
        .status()
        .is_ok_and(|status| status.success());
    eprintln!(
        "duosub-bridge: open Screen Recording settings ({}) — turn on \"DuoSub Bridge\"",
        if ok { "opened" } else { "FAILED" }
    );
    ok
}

#[cfg(not(target_os = "macos"))]
pub fn open_capture_settings() -> bool {
    false
}

/// Explicit permission flow, called only after the user presses the permission button. Session
/// retries never call this, so a denied grant cannot repeatedly pop up a system dialog.
#[cfg(target_os = "macos")]
pub fn request_system_audio_permission() -> (bool, bool) {
    use std::sync::atomic::Ordering;

    let already = system_audio_authorization() == "granted";
    let requested_grant = if already {
        true
    } else {
        let now = now_mono_ms();
        let last = PERMISSION_ASKED_AT_MS.load(Ordering::SeqCst);
        if last != 0 && now.saturating_sub(last) < PERMISSION_ASK_COOLDOWN_MS {
            eprintln!(
                "duosub-bridge: system audio still denied; not re-prompting (asked {}s ago, cooldown {}s)",
                now.saturating_sub(last) / 1000,
                PERMISSION_ASK_COOLDOWN_MS / 1000
            );
            false
        } else {
            PERMISSION_ASKED_AT_MS.store(now, Ordering::SeqCst);
            core_graphics::access::ScreenCaptureAccess::default().request()
        }
    };
    let settings_opened = open_capture_settings();
    let granted = requested_grant || system_audio_authorization() == "granted";
    eprintln!(
        "duosub-bridge: Screen Recording grant flow (granted={granted}, settings_opened={settings_opened}) — enable \"DuoSub Bridge\" in the Settings window (asked at most once per {}s)",
        PERMISSION_ASK_COOLDOWN_MS / 1000
    );
    (granted, settings_opened)
}

#[cfg(not(target_os = "macos"))]
pub fn request_system_audio_permission() -> (bool, bool) {
    (false, false)
}

/// Sources this host can open, by COMPILE-TIME capability. Deliberately never probes the real
/// audio stack here: first `cpal`/`ScreenCaptureKit` use triggers OS permission prompts and can
/// wedge for seconds, which would stall a cheap `/health` poll. Runtime open success/failure is
/// surfaced per-session by `start_session` (an explicitly requested source that cannot open fails
/// the session with an actionable error, and
/// zero streams is a loud 503), so the health report stays prompt-free and instant.
pub fn available_sources() -> Vec<String> {
    let mut out = vec!["microphone".to_owned()];
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    out.push("system".to_owned());
    out
}

#[cfg(test)]
mod auto_language_tests {
    use super::*;
    use std::time::Duration;

    fn test_config(models_dir: PathBuf) -> BridgeConfig {
        BridgeConfig {
            host: "127.0.0.1".to_owned(),
            port: 4499,
            token_file: PathBuf::new(),
            token: String::new(),
            models_dir,
            family: "apple-speech".to_owned(),
            silero: None,
            diarize: None,
            auto_download: false,
        }
    }

    #[test]
    fn capture_settings_url_lands_on_the_screen_recording_pane() {
        assert!(CAPTURE_SETTINGS_URL.starts_with("x-apple.systempreferences:"));
        assert!(CAPTURE_SETTINGS_URL.contains("Privacy_ScreenCapture"));
    }

    /// Whisper spells auto-detect as the EMPTY string. "auto" is our own vocabulary token and is
    /// meaningless to Whisper — passing it through silently degrades Vietnamese audio to
    /// Chinese/Korean gibberish, so the boundary MUST translate it.
    #[test]
    fn whisper_auto_maps_to_empty_language_token() {
        assert_eq!(whisper_language_token("auto"), "");
    }

    #[test]
    fn whisper_pinned_language_passes_through() {
        assert_eq!(whisper_language_token("vi"), "vi");
        assert_eq!(whisper_language_token("zh"), "zh");
    }

    #[test]
    fn streaming_source_ids_are_unique_and_stable_across_partial_and_final_events() {
        let bus = EventBus::new();
        let counter = Arc::new(AtomicU64::new(0));
        let next_id = Arc::new(AtomicU64::new(0));
        let mut system_sink = streaming_event_sink(
            bus.clone(),
            "session".to_owned(),
            "en".to_owned(),
            Arc::clone(&counter),
            Arc::clone(&next_id),
        );
        let mut microphone_sink = streaming_event_sink(
            bus.clone(),
            "session".to_owned(),
            "en".to_owned(),
            Arc::clone(&counter),
            Arc::clone(&next_id),
        );

        let segment = |id, source, status| {
            let mut segment = wisp_core::transcript::TranscriptSegment::new(
                id,
                "hello",
                Duration::ZERO..Duration::from_millis(100),
                source,
            );
            segment.status = status;
            TranscriptEvent::Segment(segment)
        };
        system_sink(segment(
            0,
            AudioSourceKind::System,
            wisp_core::transcript::SegmentStatus::Partial,
        ));
        microphone_sink(segment(
            0,
            AudioSourceKind::Microphone,
            wisp_core::transcript::SegmentStatus::Partial,
        ));
        system_sink(segment(
            0,
            AudioSourceKind::System,
            wisp_core::transcript::SegmentStatus::Final,
        ));
        microphone_sink(segment(
            0,
            AudioSourceKind::Microphone,
            wisp_core::transcript::SegmentStatus::Final,
        ));

        let events: Vec<(u64, Option<u64>)> = bus
            .replay_after(0)
            .into_iter()
            .map(|event| match event.body {
                EventBody::Segment(payload) => (payload.segment_id, payload.turn),
                _ => panic!("expected a segment event"),
            })
            .collect();
        // Apple's utterance ranges are a cursor over the fed audio (measured: real pauses of
        // 0.5/0.85/1.8 s surfaced as gaps of 0.06/0.0/0.0 s), so this path deliberately emits no
        // turns; a gap-based grouping would merge unrelated speakers. Wire ids stay stable across
        // a partial → final of one utterance.
        assert_eq!(events, vec![(0, None), (1, None), (0, None), (1, None)]);
        assert_eq!(counter.load(Ordering::Relaxed), 4);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn apple_speech_resolution_needs_no_wisp_model_files() {
        if !wisp_applespeech::is_available() {
            return;
        }
        let models_dir =
            std::env::temp_dir().join(format!("duosub-model-test-{}", uuid::Uuid::now_v7()));
        let model = AsrModel::resolve_family(&test_config(models_dir.clone()), "apple-speech")
            .expect("Apple Speech resolves on supported macOS");
        assert_eq!(model.family, ModelFamily::AppleSpeech);
        assert_eq!(model.id_str(), "apple-speech");
        assert!(model.files.is_empty());
        assert!(
            !model.dir.exists(),
            "selection must not create a fake model cache"
        );
        assert_eq!(
            model.supported_languages(),
            &["auto", "en", "zh", "ja", "ko", "yue"]
        );
        // The Apple streaming path runs no Wisp VAD: /health must not claim one.
        assert_eq!(
            health(&model, None, 0, &test_config(models_dir)).vad,
            "apple-speech"
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn apple_speech_resolution_fails_loudly_off_macos() {
        let models_dir =
            std::env::temp_dir().join(format!("duosub-model-test-{}", uuid::Uuid::now_v7()));
        let error = match AsrModel::resolve_family(&test_config(models_dir), "apple-speech") {
            Ok(_) => panic!("Apple Speech unexpectedly resolved off macOS"),
            Err(error) => error,
        };
        assert!(format!("{error}").contains("only available on macOS 26"));
    }
}

#[cfg(test)]
mod phone_source_tests {
    use super::*;

    /// The phone ingest hub is process-global, so tests that open/push/close it must never
    /// interleave: `cargo test` runs them in parallel threads and they used to steal each
    /// other's frames (2 flaky failures). One lock, every test in this module.
    static PHONE_HUB_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn serial() -> std::sync::MutexGuard<'static, ()> {
        PHONE_HUB_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[test]
    fn phone_source_emits_16k_frames_from_ingest() {
        let _serial = serial();
        let mut source = open_phone_source(PhoneSignal::Playback);
        push_phone_pcm(vec![0.25; 2_000], PhoneSignal::Playback).expect("hub is open");
        let first = source.next_frame().expect("frame").expect("some audio");
        assert_eq!(first.samples.len(), PHONE_FRAME_SAMPLES);
        assert_eq!(first.sample_rate, PHONE_SAMPLE_RATE);
        assert_eq!(first.channels, 1);
        close_phone_source();
        let tail = source.next_frame().expect("tail").expect("remaining audio");
        assert_eq!(tail.samples.len(), 400);
        assert!(source.next_frame().expect("end of stream").is_none());
    }

    #[test]
    fn phone_app_audio_and_mic_are_separate_signals() {
        let _serial = serial();
        // Both signals can be open at once, and each gets its own stream name.
        assert_eq!(PhoneSignal::Playback.stream_name(), "phone");
        assert_eq!(PhoneSignal::Mic.stream_name(), "phone-mic");
        let mut playback = open_phone_source(PhoneSignal::Playback);
        let mut mic = open_phone_source(PhoneSignal::Mic);
        push_phone_pcm(vec![0.25; 2_000], PhoneSignal::Playback).expect("playback open");
        push_phone_pcm(vec![0.5; 2_000], PhoneSignal::Mic).expect("mic open");
        let from_playback = playback.next_frame().expect("frame").expect("audio");
        let from_mic = mic.next_frame().expect("frame").expect("audio");
        assert!(from_playback.samples.iter().all(|s| (*s - 0.25).abs() < 1e-6));
        assert!(from_mic.samples.iter().all(|s| (*s - 0.5).abs() < 1e-6));
        close_phone_source();
    }

    #[test]
    fn phone_stream_is_named_phone_not_other() {
        let _serial = serial();
        assert_eq!(stream_name(&AudioSourceKind::Phone, "phone"), "phone");
        // Pre-Phone builds reported the phone as a System stream; keep that mapping working.
        assert_eq!(stream_name(&AudioSourceKind::System, "phone"), "phone");
        assert_eq!(stream_name(&AudioSourceKind::System, "system"), "system");
        assert_eq!(stream_name(&AudioSourceKind::Microphone, "microphone"), "microphone");
    }

    #[test]
    fn mic_peak_is_reported_as_active() {
        let _serial = serial();
        note_mic_peak(&[0.0, -0.5, 0.25]);
        let (level, active) = mic_level();
        assert!(active);
        assert!((level - 0.5).abs() < 1e-6);
    }
}
