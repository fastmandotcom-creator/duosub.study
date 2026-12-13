//! Loopback HTTP API: auth, health, session control, and the SSE transcript stream.
//!
//! Transport-only: all pipeline/state logic lives in `session.rs`, so this file is just axum
//! plumbing over the bridge's wire contract.

use std::sync::atomic::AtomicU64;
use std::sync::Mutex;
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::Body;
use axum::extract::Query;
use base64::Engine as _;
use axum::extract::State;
use axum::http::header;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::routing::get;
use axum::routing::post;
use axum::serve as axum_serve;
use axum::Router;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::json;

use crate::bus::EventBus;
use crate::config::BridgeConfig;
use crate::contract::{
    BridgeEvent, ClaimRequest, EventBody, HealthResponse, OwnerIdRequest, OwnerResponse,
    OwnerStatus, PollResponse, SegmentPayload, StartRequest,
};
use crate::session::{
    health as build_health, poll_response, request_system_audio_permission, start_session,
    stop_session, AsrModel, LiveSession,
};

/// Shared server state. The bridge serves exactly one live session at a time (documented
/// limitation of a local single-user tool); the slot is process-global so any handler sees it.
#[derive(Clone)]
pub struct AppState {
    pub cfg: BridgeConfig,
    pub bus: EventBus,
    pub model: std::sync::Arc<std::sync::RwLock<AsrModel>>,
}

/// The process-wide session slot. `session` is the running pipeline; `starting` is set while the
/// (slow, blocking) engine build + audio open is in flight so that a concurrent start sees 409 and
/// a concurrent health/stop can answer from state WITHOUT waiting on the busy lock.
static SESSION: OnceLock<Mutex<SlotState>> = OnceLock::new();

#[derive(Default)]
struct SlotState {
    session: Option<LiveSession>,
    /// A session start is in flight (engine build / audio open).
    starting: bool,
    /// Owner id of THIS session, when the client claimed a lease. Lets the reaper stop a session
    /// whose controller disappeared without a graceful /sessions/stop.
    owner: Option<String>,
}

fn session_slot() -> &'static Mutex<SlotState> {
    SESSION.get_or_init(|| Mutex::new(SlotState::default()))
}

// ---------------------------------------------------------------------------
// Controller lease (advisory) — who is driving the single capture session
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Lease {
    id: String,
    kind: String,
    last_seen_ms: i64,
}

static OWNER: OnceLock<Mutex<Option<Lease>>> = OnceLock::new();
const LEASE_TTL_MS: i64 = 30_000;

fn owner_slot() -> &'static Mutex<Option<Lease>> {
    OWNER.get_or_init(|| Mutex::new(None))
}

fn lease_stale(last_seen_ms: i64, now_ms: i64) -> bool {
    now_ms.saturating_sub(last_seen_ms) >= LEASE_TTL_MS
}

fn prune_lease(slot: &mut Option<Lease>, now_ms: i64) {
    if slot
        .as_ref()
        .is_some_and(|lease| lease_stale(lease.last_seen_ms, now_ms))
    {
        *slot = None;
    }
}

fn owner_response() -> OwnerResponse {
    let now = now_ms_i64();
    let mut slot = owner_slot().lock().unwrap();
    prune_lease(&mut slot, now);
    let owner = slot.as_ref().map(|lease| OwnerStatus {
        id: lease.id.clone(),
        kind: lease.kind.clone(),
        age_ms: now.saturating_sub(lease.last_seen_ms).max(0) as u64,
    });
    let session_active = session_slot().lock().unwrap().session.is_some();
    OwnerResponse {
        owner,
        session_active,
    }
}

/// Claim the lease, or refresh it when the same controller calls again. A different, still-fresh
/// controller gets a 409 that names the current owner.
fn claim_lease(id: &str, kind: &str) -> Result<(), String> {
    let id = id.trim();
    if id.is_empty() {
        return Err("lease id is required".to_owned());
    }
    let now = now_ms_i64();
    let mut slot = owner_slot().lock().unwrap();
    prune_lease(&mut slot, now);
    match slot.as_ref() {
        Some(lease) if lease.id != id => Err(format!(
            "capture is controlled by '{}' ({}) — release it or wait for its heartbeat to expire",
            lease.id, lease.kind
        )),
        _ => {
            *slot = Some(Lease {
                id: id.to_owned(),
                kind: kind.to_owned(),
                last_seen_ms: now,
            });
            Ok(())
        }
    }
}

// ---------------------------------------------------------------------------
// Orphan reaper - a session with nobody listening must not keep the machine busy
// ---------------------------------------------------------------------------
//
// The bridge holds ONE session slot and, while it is held, it keeps capturing system
// audio + the microphone and runs the ASR engine on every utterance. If the client
// disappears (browser closed, tab crashed, the lid slept), nothing called
// `/sessions/stop` and the session ran on forever: measured 6.7 CPU cores + 7.2 GB RSS
// while health reported an idle session - exactly the "may rat lag" report.
//
// The extension stops the session when its Live Caption viewer closes, but a
// bridge-side backstop is the only thing that covers a client that vanishes without a
// graceful shutdown. Rule: a session with NO live SSE subscriber AND no `/events`
// request for the whole window is an orphan - stop it and release the engine. A live
// subscriber (a meeting in progress) is never reaped, however long the silence.

/// Live `/events` SSE connections. Held by a guard dropped with the response body.
static SSE_SUBSCRIBERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
/// Wall-clock ms of the most recent `/events` request (SSE connect or poll), 0 = never.
static LAST_EVENTS_REQUEST_MS: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

/// Default orphan window: generous enough to ride out an SSE blip or a sleeping lid
/// (the extension reconnects within seconds), short enough that an abandoned session
/// stops burning cores almost immediately.
const DEFAULT_IDLE_REAP_MS: i64 = 180_000;
const IDLE_REAP_ENV: &str = "DUOSUB_SESSION_IDLE_REAP_MS";

fn idle_reap_window_ms() -> i64 {
    std::env::var(IDLE_REAP_ENV)
        .ok()
        .and_then(|raw| raw.trim().parse::<i64>().ok())
        .filter(|ms| *ms > 0)
        .unwrap_or(DEFAULT_IDLE_REAP_MS)
}

fn now_ms_i64() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Drops the live-subscriber count with the SSE response body, so a client that dies
/// mid-stream is accounted for without waiting for a timeout.
struct SseSubscriberGuard;

impl Drop for SseSubscriberGuard {
    fn drop(&mut self) {
        SSE_SUBSCRIBERS.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Stop a session whose owning controller stopped heartbeating. This is the hard guarantee that
/// no microphone/system capture survives a crashed or killed app, independent of exit handlers.
fn reap_dead_owner_session(bus: &EventBus) -> Option<String> {
    let now = now_ms_i64();
    let mut slot = session_slot().lock().ok()?;
    let owner = slot.owner.clone()?;
    let missing = {
        let leases = owner_slot().lock().ok()?;
        match leases.as_ref() {
            Some(lease) if lease.id == owner => lease_stale(lease.last_seen_ms, now),
            _ => true, // owner lease was released or replaced by another controller
        }
    };
    if !missing {
        return None;
    }
    let mut session = slot.session.take()?;
    let id = session.id.clone();
    stop_session(bus, &mut session);
    slot.owner = None;
    eprintln!("duosub-bridge: session {id} stopped - owner '{owner}' heartbeat expired");
    Some(id)
}

/// Reap an orphaned session: no SSE subscriber and no `/events` traffic for the whole
/// window. Returns the reaped session id when it acted.
fn reap_orphaned_session(bus: &EventBus) -> Option<String> {
    use std::sync::atomic::Ordering;

    let window = idle_reap_window_ms();
    let subscribers = SSE_SUBSCRIBERS.load(Ordering::SeqCst);
    if subscribers > 0 {
        return None;
    }
    let last_seen = LAST_EVENTS_REQUEST_MS.load(Ordering::SeqCst);
    let now = now_ms_i64();
    // Guard with `saturating_sub` so a clock that reads as "never" simply compares as very old;
    // `spawn_idle_reaper` seeds the baseline so a fresh process always serves the full window
    // before its first reap (no false kill while a client is still mid-subscribe).
    if now.saturating_sub(last_seen) < window {
        return None;
    }

    let mut slot = session_slot().lock().ok()?;
    let mut session = slot.session.take()?;
    let id = session.id.clone();
    stop_session(bus, &mut session);
    slot.owner = None;
    eprintln!(
        "duosub-bridge: session {id} reaped - no live caption viewer for {}s (nobody listening; \
         capture + ASR engine released)",
        window / 1000
    );
    Some(id)
}

/// Spawns the periodic orphan check. Cheap: atomic reads per tick unless a session runs.
fn spawn_idle_reaper(state: &AppState) {
    let bus = state.bus.clone();
    // Seed the liveness baseline: a freshly booted bridge serves the whole window before its
    // first reap decision, so a client that starts a session and subscribes a beat later is
    // never killed as a false orphan.
    LAST_EVENTS_REQUEST_MS.store(now_ms_i64(), std::sync::atomic::Ordering::SeqCst);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(15));
        loop {
            tick.tick().await;
            reap_dead_owner_session(&bus);
            reap_orphaned_session(&bus);
        }
    });
}

/// Token check shared by every route (Authorization header or `?token=` query fallback —
/// the query form exists so the user can also check with a bare browser URL).
/// An EMPTY expected token means auth is OFF (the loopback bind is the boundary; a
/// personal on-device tool does not need a per-startup token). Opt-in auth = set
/// `DUOSUB_TOKEN` (or keep a non-empty token file).
fn authorized(headers: &axum::http::HeaderMap, query_token: Option<&str>, expected: &str) -> bool {
    let expected = expected.trim();
    if expected.is_empty() {
        return true;
    }
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(|v| v.trim());
    bearer == Some(expected) || query_token.map(|t| t.trim()) == Some(expected)
}

async fn unauthenticated() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        json!({ "error": "missing or invalid token" }).to_string(),
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/// `GET /health` — bridge liveness + what a session start would use.
async fn health(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    // Read the slot briefly; the starting flag lets us report "session not up yet" without blocking
    // on the in-flight engine build (which holds the model read lock, not the slot, so /health stays
    // responsive even while a whisper session is being built).
    let status = {
        let slot = session_slot().lock().unwrap();
        slot.session.as_ref().map(|s| s.status())
    };
    let model = state.model.read().unwrap();
    let body: HealthResponse = build_health(&model, status, state.bus.latest_seq());
    json_ok(serde_json::to_value(&body).unwrap_or_default())
}

#[derive(Deserialize)]
struct HealthQuery {
    token: Option<String>,
}

/// `POST /sessions/start` — `{language, sources?}` → one live session.
async fn sessions_start(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<StartQuery>,
    axum::Json(body): axum::Json<StartRequest>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    // A controller that names itself claims the advisory lease. Legacy clients omit `owner`,
    // so this stays fully backward compatible with the LiveCode extension.
    if !body.owner.trim().is_empty() {
        if let Err(message) = claim_lease(&body.owner, "controller") {
            return json_error(StatusCode::CONFLICT, &message);
        }
    }

    // A session start IS proof that a client is present: reset the orphan window so a freshly
    // started session always gets its full grace period before the reaper can judge it. Without
    // this, a long-lived bridge could reap a session in the sliver between `/sessions/start`
    // returning and the client's `/events` subscribe landing.
    LAST_EVENTS_REQUEST_MS.store(now_ms_i64(), std::sync::atomic::Ordering::SeqCst);

    // Reserve the slot atomically, then release it: the engine build + audio open is slow and
    // blocking, so it must NOT hold the slot lock (a held lock would wedge /health and /stop,
    // which is exactly the P0 observed — a whisper start stalls every other endpoint).
    {
        let mut slot = session_slot().lock().unwrap();
        if slot.session.is_some() || slot.starting {
            return json_error(
                StatusCode::CONFLICT,
                "a session is already running or starting; stop it first (POST /sessions/stop)",
            );
        }
        slot.starting = true;
    }

    // Run the blocking engine build + stream open on the blocking pool so it can't stall the async
    // HTTP runtime. The model read lock is taken INSIDE the task (a std RwLock on the blocking pool
    // is fine) — a /models/select racing the build simply means the session starts on whichever
    // model is active at build time, which is the app's existing behavior.
    let cfg = state.cfg.clone();
    let bus = state.bus.clone();
    let model = state.model.clone();
    let request = body.clone();
    let owner = request.owner.clone();
    let build = tokio::task::spawn_blocking(move || {
        if request.mode == "capture" {
            // Raw PCM forwarding: no ASR engine, no model file read (the model lock is never
            // taken — a capture session must start even while a model download is in flight).
            return crate::session::start_capture_session(&cfg, &bus, &request);
        }
        let guard = model.read().unwrap();
        start_session(&cfg, &bus, &guard, &request)
    });
    let outcome = build.await;

    match outcome {
        Ok(Ok(session)) => {
            let id = session.id.clone();
            let warnings = session.warnings.clone();
            let mut slot = session_slot().lock().unwrap();
            slot.session = Some(session);
            slot.starting = false;
            slot.owner = if owner.trim().is_empty() {
                None
            } else {
                Some(owner)
            };
            json_created(json!({ "started": true, "sessionId": id, "warnings": warnings }))
        }
        Ok(Err(e)) => {
            session_slot().lock().unwrap().starting = false;
            crate::session::publish_error(&state.bus, &format!("session start failed: {e:?}"));
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                &format!("session start failed: {e:?}"),
            )
        }
        Err(join) => {
            session_slot().lock().unwrap().starting = false;
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                &format!("session start task failed: {join:?}"),
            )
        }
    }
}

#[derive(Deserialize)]
struct StartQuery {
    token: Option<String>,
}

/// `POST /sessions/stop` — stop the live session and join its pipeline threads.
async fn sessions_stop(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<StartQuery>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }

    // Take the session out of the slot under the lock, then stop it on the blocking pool OUTSIDE
    // the lock: a stuck SCK pipeline join (e.g. the monitor slept mid-session) must not hold the
    // slot lock — a held lock would wedge /health and /sessions/start (the P0 observed).
    let taken = {
        let mut slot = session_slot().lock().unwrap();
        slot.starting = false; // a stop during an in-flight start clears the reservation.
        slot.owner = None;
        slot.session.take()
    };
    match taken {
        Some(mut session) => {
            let bus = state.bus.clone();
            let join = tokio::task::spawn_blocking(move || stop_session(&bus, &mut session)).await;
            match join {
                Ok(()) => json_ok(json!({ "stopped": true })),
                Err(e) => json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &format!("session stop task failed: {e:?}"),
                ),
            }
        }
        None => json_error(StatusCode::CONFLICT, "no active session"),
    }
}

#[derive(Deserialize)]
struct ModelSelectRequest {
    /// "auto" | "sense-voice" | "whisper-medium" (DUOSUB_FAMILY values; "auto" = sense-voice).
    family: String,
}

/// `POST /models/select` — `{family}` → resolve (and auto-download) that family's model and make
/// it the ACTIVE model for all subsequent sessions. This is how the UI switches between the
/// fast 5-language SenseVoice and the multilingual (incl. Vietnamese) Whisper-medium.
/// A live session is NOT interrupted: the switch takes effect on the next session start.
async fn models_select(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<StartQuery>,
    axum::Json(body): axum::Json<ModelSelectRequest>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    let family = body.family.trim().to_owned();
    // Resolve (and auto-download, a potentially multi-minute blocking I/O path) on the blocking
    // pool so a 900MB fetch can't stall the async HTTP runtime — the same P0 class as a session
    // build wedging /health. The model write-lock is taken only for the final swap, never across
    // the download, so /health's read-lock stays responsive the whole time.
    let cfg = state.cfg.clone();
    let model = state.model.clone();
    let family_task = family.clone();
    let task = tokio::task::spawn_blocking(move || AsrModel::resolve_family(&cfg, &family_task));
    match task.await {
        Ok(Ok(new_model)) => {
            let model_id = new_model.id_str().to_owned();
            let supported: Vec<String> = new_model
                .supported_languages()
                .iter()
                .map(|s| s.to_string())
                .collect();
            // Swap under the write lock so in-flight session starts observe a coherent model.
            let mut guard = model.write().unwrap();
            *guard = new_model;
            drop(guard);
            eprintln!("duosub-bridge: active model switched to {model_id}");
            json_ok(json!({
                "selected": true,
                "family": family,
                "model_id": model_id,
                "supported_languages": supported,
            }))
        }
        Ok(Err(e)) => json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            &format!("model select failed ({family}): {e:?} — the model may not be downloadable"),
        ),
        Err(join) => json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            &format!("model select task failed: {join:?}"),
        ),
    }
}

/// `GET /events` — SSE when `Accept: text/event-stream`, else the poll fallback.
/// `Last-Event-ID` (SSE) or `?since=` (poll) resumes after the given seq.
async fn events(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<EventsQuery>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }

    let wants_sse = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("text/event-stream"));

    // `since=latest` means "subscribe to new events only" — no replay of the ring. Fresh clients
    // (extension panel just opened, desktop app just started) must use it to avoid a caption flood.
    let since_raw = q.since.or_else(|| {
        headers
            .get("last-event-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    });
    let since = match since_raw.as_deref() {
        Some(crate::bus::SINCE_LATEST) => Some(state.bus.latest_seq()),
        Some(raw) => raw.trim().parse::<u64>().ok(),
        None => None,
    };

    // Any `/events` request is proof that a client is here: a poll refreshes the
    // reaper's liveness timestamp, an SSE connection also holds a subscriber slot for
    // as long as its body lives.
    LAST_EVENTS_REQUEST_MS.store(now_ms_i64(), std::sync::atomic::Ordering::SeqCst);

    if wants_sse {
        let bus = state.bus.clone();
        let since = since.unwrap_or(0);
        SSE_SUBSCRIBERS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let guard = SseSubscriberGuard;
        // The guard is moved INTO the stream closure, so it is dropped exactly when the
        // response body is dropped (client disconnect / server shutdown).
        let mut inner = Box::pin(event_stream(bus, since));
        let stream = futures_util::stream::poll_fn(move |cx| {
            // `_guard` is captured by the closure, so the subscriber slot is released
            // exactly when this stream (the response body) is dropped.
            let _guard = &guard;
            inner.as_mut().poll_next_unpin(cx)
        });
        axum::response::sse::Sse::new(stream)
            .keep_alive(axum::response::sse::KeepAlive::default().interval(Duration::from_secs(15)))
            .into_response()
    } else {
        let since = since.unwrap_or(0);
        let body: PollResponse = poll_response(&state.bus, since);
        json_ok(serde_json::to_value(&body).unwrap_or_default())
    }
}

#[derive(Deserialize)]
struct EventsQuery {
    /// Last seq received, or the literal `latest` to skip all replay.
    since: Option<String>,
    token: Option<String>,
}

/// Merged stream: ring replay from `since`, then the live broadcast. The live half is driven by
/// `unfold` over `Receiver::recv`, so it needs no `Stream` impl on the receiver.
fn event_stream(
    bus: EventBus,
    since: u64,
) -> impl futures_core::Stream<
    Item = std::result::Result<axum::response::sse::Event, std::convert::Infallible>,
> {
    type Item = std::result::Result<axum::response::sse::Event, std::convert::Infallible>;
    let replay = futures_util::stream::iter(
        bus.replay_after(since)
            .into_iter()
            .map(|ev| Ok(to_sse_event(&ev)) as Item),
    );
    let live = futures_util::stream::unfold(bus.subscribe(), move |mut rx| async move {
        match rx.recv().await {
            // A live event: forward it. `recv` never returns a stream error here.
            Ok(ev) => Some((Ok(to_sse_event(&ev)) as Item, rx)),
            // Lag or shutdown: end the stream; the client re-subscribes with its last event id.
            Err(_) => None,
        }
    });
    replay.chain(live).boxed()
}

/// One wire event → an SSE frame (typed event name + JSON data + resume id).
fn to_sse_event(ev: &BridgeEvent) -> axum::response::sse::Event {
    use crate::contract::EventBody;
    let data = serde_json::to_string(ev).unwrap_or_default();
    let event_name = match &ev.body {
        EventBody::Segment(_) => "segment",
        EventBody::SessionStarted(_) | EventBody::SessionStopped { .. } => "session",
        EventBody::PcmFrame(_) => "pcm_frame",
        EventBody::Error { .. } => "error",
    };
    axum::response::sse::Event::default()
        .id(ev.seq.to_string())
        .event(event_name)
        .data(data)
}

// ---------------------------------------------------------------------------
// Router + server
// ---------------------------------------------------------------------------

/// `GET /sessions/owner` — who holds the advisory lease, and whether a session is active.
async fn sessions_owner(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    json_ok(serde_json::to_value(owner_response()).unwrap_or_default())
}

/// `POST /sessions/claim` — `{id, kind?}` → take or refresh the lease.
async fn sessions_claim(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
    axum::Json(body): axum::Json<ClaimRequest>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    match claim_lease(&body.id, &body.kind) {
        Ok(()) => json_ok(json!({ "claimed": true, "id": body.id })),
        Err(message) => json_error(StatusCode::CONFLICT, &message),
    }
}

/// `POST /sessions/heartbeat` — `{id}` → keep a fresh lease alive.
async fn sessions_heartbeat(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
    axum::Json(body): axum::Json<OwnerIdRequest>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    match claim_lease(&body.id, "controller") {
        Ok(()) => json_ok(json!({ "alive": true })),
        Err(message) => json_error(StatusCode::CONFLICT, &message),
    }
}

/// `POST /sessions/release` — `{id}` → give up the lease (no-op for another id).
async fn sessions_release(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
    axum::Json(body): axum::Json<OwnerIdRequest>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    let mut slot = owner_slot().lock().unwrap();
    let matches = slot.as_ref().is_some_and(|lease| lease.id == body.id);
    if matches {
        *slot = None;
    }
    json_ok(json!({ "released": matches }))
}

/// `POST /permissions/open-settings` — requests the user's Screen Recording grant and opens the
/// macOS pane. Chrome cannot open `x-apple:` URLs directly, so the extension routes its button here.
async fn permissions_open_settings(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    let (granted, opened) = request_system_audio_permission();
    if opened {
        json_ok(json!({ "opened": true, "granted": granted }))
    } else {
        json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "could not open System Settings",
        )
    }
}

/// `POST /permissions/open-live-captions` — opens the macOS Live Captions pane (Accessibility)
/// so the end user can toggle it on/off and pick a language. No automation beyond opening the
/// pane: Apple exposes no API to toggle Live Captions from a third-party app, so this endpoint
/// is intentionally "open the pane only" and always reports `opened` (true/false), never a
/// granted/unsupported state.
async fn permissions_open_live_captions(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    let opened = crate::session::open_live_caption_settings();
    if opened {
        json_ok(json!({ "opened": true }))
    } else {
        json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "could not open Live Captions settings",
        )
    }
}

// ---------------------------------------------------------------------------
// External caption ingest - phones, OCR readers, any producer that is not local capture
// ---------------------------------------------------------------------------

/// Segment ids for ingested captions start far above the capture pipeline's per-session ids so
/// the two producers can never collide in a consumer's upsert key.
static INGEST_SEGMENT_ID: AtomicU64 = AtomicU64::new(1_000_000);

/// The mobile producer page, served by the bridge itself so it shares the origin (no CORS) and
/// `fetch('/ingest')` works over `adb reverse` without any LAN exposure.
const PHONE_PAGE: &str = include_str!("../assets/phone.html");
const PAIR_PAGE: &str = include_str!("../assets/pair.html");

/// `POST /ingest` request body. Every field except `text` is optional so any producer can push
/// a caption with one line of code; unknown fields are ignored (forward compatible).
#[derive(Debug, Clone, Deserialize)]
struct IngestRequest {
    text: String,
    #[serde(default)]
    language: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    session_id: String,
    #[serde(default = "default_final", rename = "final")]
    is_final: bool,
}

fn default_final() -> bool {
    true
}

/// Maps an external producer's origin to the wire `source` vocabulary. Anything unknown is
/// reported as `phone`: the first external producer is the phone and the field is documented as
/// an open string on the TS side.
fn ingest_source(raw: &str) -> &'static str {
    match raw.trim() {
        "system" => "system",
        "microphone" => "microphone",
        "file" => "file",
        _ => "phone",
    }
}

/// Pure builder for an ingested segment event (`seq` is stamped by the bus on publish).
fn ingest_event(body: &IngestRequest, segment_id: u64, ts: u64) -> BridgeEvent {
    let language = match body.language.trim() {
        "" => "auto".to_owned(),
        value => value.to_owned(),
    };
    let session_id = match body.session_id.trim() {
        "" => "phone".to_owned(),
        value => value.to_owned(),
    };
    BridgeEvent {
        seq: 0,
        ts,
        body: EventBody::Segment(SegmentPayload {
            session_id,
            segment_id,
            text: body.text.trim().to_owned(),
            is_final: body.is_final,
            speaker: None,
            source: ingest_source(&body.source),
            origin: Some(ingest_source(&body.source).to_owned()),
            confidence: None,
            language,
            t0_ms: 0,
            t1_ms: 0,
        }),
    }
}

/// `POST /ingest` - publish a caption from an external producer into the same event bus the
/// capture pipeline uses. No capture session is needed: every consumer subscribed to `/events`
/// (desktop caption window included) receives it exactly like a locally recognised segment.
async fn ingest(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
    axum::Json(body): axum::Json<IngestRequest>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    if body.text.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "text is required");
    }
    let segment_id = INGEST_SEGMENT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let event = ingest_event(&body, segment_id, now_ms_i64().max(0) as u64);
    let seq = state.bus.publish(&event);
    json_ok(json!({ "ingested": true, "seq": seq, "segment_id": segment_id }))
}

/// `POST /ingest/audio` request body: mono PCM16 little-endian, base64.
#[derive(Debug, Clone, Deserialize)]
struct AudioIngestRequest {
    audio_base64: String,
    /// Defaults to the phone rate; any other rate is rejected instead of silently pitched.
    #[serde(default)]
    sample_rate: u32,
    /// `playback` (what apps play) or `mic` (the phone's microphone). Old clients omit it.
    #[serde(default)]
    signal: Option<String>,
}

/// PCM16 little-endian → f32 samples in `[-1.0, 1.0]`. Pure, pinned by a test.
fn pcm16le_to_f32(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]) as f32 / 32_768.0)
        .collect()
}

/// `POST /ingest/audio` - feed phone PCM into the running phone audio source. The bridge keeps
/// doing the ASR on the Mac; the phone only captures.
async fn ingest_audio(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
    axum::Json(body): axum::Json<AudioIngestRequest>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    let rate = if body.sample_rate == 0 {
        crate::session::PHONE_SAMPLE_RATE
    } else {
        body.sample_rate
    };
    if rate != crate::session::PHONE_SAMPLE_RATE {
        return json_error(
            StatusCode::BAD_REQUEST,
            "sample_rate must be 16000 (mono PCM16)",
        );
    }
    let bytes = match base64::engine::general_purpose::STANDARD.decode(body.audio_base64.trim()) {
        Ok(bytes) => bytes,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "audio_base64 is not valid base64"),
    };
    if bytes.len() < 2 || bytes.len() % 2 != 0 {
        return json_error(
            StatusCode::BAD_REQUEST,
            "audio_base64 must contain an even number of PCM16 bytes",
        );
    }
    let samples = pcm16le_to_f32(&bytes);
    let sample_count = samples.len();
    let signal = match body.signal.as_deref() {
        Some("mic") => crate::session::PhoneSignal::Mic,
        Some(other) if other != "playback" => {
            return json_error(
                StatusCode::BAD_REQUEST,
                "signal must be \"playback\" or \"mic\"",
            )
        }
        _ => crate::session::PhoneSignal::Playback,
    };
    match crate::session::push_phone_pcm(samples, signal) {
        Ok(()) => json_ok(json!({ "accepted": true, "samples": sample_count })),
        Err(message) => json_error(StatusCode::CONFLICT, &message),
    }
}

/// `GET /mic/level` - live peak of the microphone the bridge is capturing, for the desktop's
/// "recording" indicator. `active` is false when no fresh frames arrive (silent/closed mic).
async fn mic_level(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    let (device, level, active) = crate::session::mic_state();
    json_ok(json!({ "device": device, "level": level, "active": active }))
}

/// `GET /mic/devices` - input devices the bridge can open, for the desktop's picker.
async fn mic_devices(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Query(q): Query<HealthQuery>,
) -> Response {
    if !authorized(&headers, q.token.as_deref(), &state.cfg.token) {
        return unauthenticated().await;
    }
    let devices = wisp_audio::list_input_devices();
    json_ok(json!({ "devices": devices }))
}

/// `GET /phone` - the mobile producer page (microphone → `/ingest`).
async fn phone_page() -> Response {
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        PHONE_PAGE,
    )
        .into_response()
}

/// `GET /pair` - the page the desktop QR opens: shows this bridge's LAN URL and a
/// `duosub://pair` button, so a plain camera can scan the code.
async fn pair_page() -> Response {
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        PAIR_PAGE,
    )
        .into_response()
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/sessions/start", post(sessions_start))
        .route("/sessions/stop", post(sessions_stop))
        .route("/sessions/owner", get(sessions_owner))
        .route("/sessions/claim", post(sessions_claim))
        .route("/sessions/heartbeat", post(sessions_heartbeat))
        .route("/sessions/release", post(sessions_release))
        .route("/models/select", post(models_select))
        .route("/events", get(events))
        .route("/ingest", post(ingest))
        .route("/ingest/audio", post(ingest_audio))
        .route("/mic/level", get(mic_level))
        .route("/mic/devices", get(mic_devices))
        .route("/phone", get(phone_page))
        .route("/pair", get(pair_page))
        .route(
            "/permissions/open-settings",
            post(permissions_open_settings),
        )
        .route(
            "/permissions/open-live-captions",
            post(permissions_open_live_captions),
        )
        .layer(axum::middleware::from_fn(
            |req: axum::extract::Request, next: axum::middleware::Next| async move {
                let mut res = next.run(req).await;
                res.headers_mut().insert(
                    header::ACCESS_CONTROL_ALLOW_ORIGIN,
                    axum::http::HeaderValue::from_static("*"),
                );
                res.headers_mut().insert(
                    header::ACCESS_CONTROL_ALLOW_HEADERS,
                    axum::http::HeaderValue::from_static("authorization, content-type, accept"),
                );
                res
            },
        ))
        .with_state(state)
}

/// Starts the loopback listener and serves until the process ends. Binds the configured
/// host (default `127.0.0.1`); anything non-loopback is an operator's explicit choice.
pub async fn serve(state: AppState) -> std::io::Result<()> {
    let host = state
        .cfg
        .host
        .parse::<std::net::IpAddr>()
        .unwrap_or(std::net::Ipv4Addr::new(127, 0, 0, 1).into());
    let addr = std::net::SocketAddr::from((host, state.cfg.port));
    let listener = tokio::net::TcpListener::bind(addr).await.map_err(|e| {
        // A busy port means TWO bridge instances (a GUI-launched copy vs the LaunchAgent, or a
        // stale install). Say exactly what to do — a bare OSError just crash-loops the agent.
        std::io::Error::new(
            e.kind(),
            format!(
                "cannot bind {addr} ({e}). Another DuoSub Bridge instance is already holding the port. \
                 Fix: launchctl kickstart -k gui/$(id -u)/com.duosub.bridge  (or re-run install.sh, which stops the old one)"
            ),
        )
    })?;
    spawn_idle_reaper(&state);
    let auth = if state.cfg.token.is_empty() {
        "no auth (loopback only)"
    } else {
        "token required"
    };
    eprintln!(
        "duosub-bridge: listening on http://{addr} · {auth} · models under {}",
        state.cfg.models_dir.display()
    );
    axum_serve(listener, router(state)).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn json_ok(value: serde_json::Value) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(value.to_string()))
        .unwrap()
}

fn json_created(value: serde_json::Value) -> Response {
    Response::builder()
        .status(StatusCode::CREATED)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(value.to_string()))
        .unwrap()
}

fn json_error(status: StatusCode, message: &str) -> Response {
    use crate::contract::ErrorResponse;
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::to_string(&ErrorResponse {
                error: message.to_owned(),
            })
            .unwrap_or_default(),
        ))
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lease_expires_after_the_heartbeat_window() {
        assert!(!lease_stale(1_000, 1_000 + LEASE_TTL_MS - 1));
        assert!(lease_stale(1_000, 1_000 + LEASE_TTL_MS));
        // A clock that moved backwards never silently kills a fresh lease.
        assert!(!lease_stale(10_000, 1_000));
    }

    #[test]
    fn ingested_caption_is_a_final_phone_segment() {
        let request = IngestRequest {
            text: "  xin chào các bạn  ".to_owned(),
            language: String::new(),
            source: String::new(),
            session_id: String::new(),
            is_final: true,
        };
        let event = ingest_event(&request, 42, 1_700_000_000_000);
        assert_eq!(
            event.seq, 0,
            "seq is stamped by the bus, never by the producer"
        );
        match event.body {
            EventBody::Segment(payload) => {
                assert_eq!(payload.text, "xin chào các bạn");
                assert_eq!(payload.source, "phone");
                assert_eq!(payload.origin.as_deref(), Some("phone"));
                assert_eq!(payload.language, "auto");
                assert_eq!(payload.session_id, "phone");
                assert_eq!(payload.segment_id, 42);
                assert!(payload.is_final);
                assert!(payload.speaker.is_none());
            }
            other => panic!("expected a segment, got {other:?}"),
        }
    }

    #[test]
    fn ingest_source_keeps_known_origins_and_defaults_to_phone() {
        assert_eq!(ingest_source("system"), "system");
        assert_eq!(ingest_source("microphone"), "microphone");
        assert_eq!(ingest_source("file"), "file");
        assert_eq!(ingest_source(""), "phone");
        assert_eq!(ingest_source("extension"), "phone");
    }

    #[test]
    fn pcm16le_decodes_to_normalized_samples() {
        // 0, i16::MAX, i16::MIN
        let bytes = [0x00, 0x00, 0xFF, 0x7F, 0x00, 0x80];
        let samples = pcm16le_to_f32(&bytes);
        assert_eq!(samples.len(), 3);
        assert!(samples[0].abs() < f32::EPSILON);
        assert!((samples[1] - 1.0).abs() < 0.001);
        assert!((samples[2] + 1.0).abs() < f32::EPSILON);
        // A dangling odd byte is ignored, never misread.
        assert_eq!(pcm16le_to_f32(&[0x00, 0x00, 0x7F]).len(), 1);
    }

    #[test]
    fn ingested_caption_reaches_the_event_bus() {
        let bus = EventBus::new();
        let request = IngestRequest {
            text: "hello from the phone".to_owned(),
            language: "en-US".to_owned(),
            source: "phone".to_owned(),
            session_id: "phone".to_owned(),
            is_final: true,
        };
        let seq = bus.publish(&ingest_event(&request, 7, 0));
        assert_eq!(seq, 1);
        let replay = bus.replay_after(0);
        assert_eq!(replay.len(), 1);
        assert_eq!(replay[0].seq, 1);
    }

    #[test]
    fn prune_drops_only_stale_leases() {
        let mut slot = Some(Lease {
            id: "desktop".to_owned(),
            kind: "controller".to_owned(),
            last_seen_ms: 1_000,
        });
        prune_lease(&mut slot, 2_000);
        assert!(slot.is_some());
        prune_lease(&mut slot, 1_000 + LEASE_TTL_MS);
        assert!(slot.is_none());
    }
}
