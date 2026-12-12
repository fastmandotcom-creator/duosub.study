use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};

use tauri::{AppHandle, Manager};

use crate::platform;

/// The bridge child this app spawned, if any. Only a bridge we own is killed on exit: an
/// already-running bridge (headless LaunchAgent, another client) is attached to, never killed.
static OWNED_BRIDGE: OnceLock<Mutex<Option<Child>>> = OnceLock::new();

fn owned_bridge() -> &'static Mutex<Option<Child>> {
    OWNED_BRIDGE.get_or_init(|| Mutex::new(None))
}

fn bridge_url() -> String {
    std::env::var("DUOSUB_BRIDGE_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:4499".to_owned())
}

/// Any HTTP answer (even 401 with auth on) proves a bridge already owns the port.
fn bridge_is_listening() -> bool {
    let url = format!("{}/health", bridge_url().trim_end_matches('/'));
    reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_millis(700))
        .build()
        .ok()
        .and_then(|client| client.get(&url).send().ok())
        .is_some()
}

/// The bridge bundled next to the desktop executable by Tauri (`externalBin`).
fn bundled_sidecar() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let candidate = exe.parent()?.join("duosub-bridge");
    candidate.is_file().then_some(candidate)
}

fn stop_owned_bridge() {
    let mut owned = owned_bridge().lock().unwrap();
    if let Some(mut child) = owned.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Stop the live bridge session synchronously before the app exits, then stop the bridge itself
/// when this app started it. Without this the bridge keeps capturing after the app is gone.
pub fn stop_session_before_exit() {
    let url = format!("{}/sessions/stop", bridge_url().trim_end_matches('/'));
    // A tiny reqwest client keeps this call independent of the webview (which may already be
    // tearing down). Cap it at 3s so quitting never feels hung.
    if let Ok(client) = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()
    {
        if let Ok(response) = client.post(&url).send() {
            let status = response.status();
            eprintln!("duosub-desktop: stop session on exit → HTTP {status}");
        }
    }
    stop_owned_bridge();
}

/// Start the bridge for this app: reuse one that is already listening, otherwise spawn the
/// bundled sidecar (or a local install) and remember it so it dies with the app.
#[tauri::command]
pub fn start_bridge(app: AppHandle, host: Option<String>) -> Result<String, String> {
    start_bridge_with_host(&app, host.as_deref())
}

/// Restart the bridge this app owns so it can bind a new host (0.0.0.0 for phone pairing).
#[tauri::command]
pub fn restart_bridge(app: AppHandle, host: Option<String>) -> Result<String, String> {
    {
        let mut owned = owned_bridge().lock().unwrap();
        match owned.take() {
            Some(mut child) => {
                let _ = child.kill();
                let _ = child.wait();
            }
            None if bridge_is_listening() => {
                return Err(
                    "bridge đang chạy độc lập (không do app này quản lý) — thoát nó rồi mở lại app"
                        .into(),
                )
            }
            None => {}
        }
    }
    // Give the OS a moment to release the port before the new child binds it.
    for _ in 0..20 {
        if !bridge_is_listening() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    start_bridge_with_host(&app, host.as_deref())
}

fn start_bridge_with_host(app: &AppHandle, host: Option<&str>) -> Result<String, String> {
    let mut owned = owned_bridge().lock().unwrap();
    if let Some(child) = owned.as_mut() {
        if child.try_wait().ok().flatten().is_none() {
            return Ok("bridge already owned by this app".to_owned());
        }
        *owned = None; // it exited; drop the stale handle
    }
    if bridge_is_listening() {
        return Ok("attached to an already running bridge".to_owned());
    }

    let sidecar = bundled_sidecar();
    let mut candidates: Vec<PathBuf> = sidecar.iter().cloned().collect();
    candidates.extend(platform::bridge_candidates(app));

    for path in candidates {
        if !path.is_file() {
            continue;
        }
        let mut command = Command::new(&path);
        // The bridge exits by itself if this app disappears without a graceful quit
        // (crash, force kill), so it can never linger as a hidden background process.
        command
            .env("DUOSUB_PARENT_PID", std::process::id().to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(host) = host.filter(|h| !h.trim().is_empty()) {
            // Phone pairing over Wi-Fi needs the bridge on the LAN interface, not loopback.
            command.env("DUOSUB_HOST", host.trim());
        }
        if sidecar.as_deref() == Some(path.as_path()) {
            // ASR dylibs ship as bundle resources next to the sidecar.
            if let Ok(resources) = app.path().resource_dir() {
                command.env("DYLD_FALLBACK_LIBRARY_PATH", resources);
            }
        }
        let child = command
            .spawn()
            .map_err(|error| format!("cannot start {}: {error}", path.display()))?;
        *owned = Some(child);
        return Ok(format!("started bridge at {}", path.display()));
    }
    Err("Không tìm thấy file thực thi bridge. Cài bằng install.sh hoặc đặt DUOSUB_BRIDGE_BINARY.".into())
}
