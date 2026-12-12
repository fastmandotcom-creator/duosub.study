//! Phone audio over USB (adb).
//!
//! Android apps like Brave/Chrome set `FLAG_NO_SYSTEM_CAPTURE`, so MediaProjection (the
//! companion app's path) can never hear them. The one OSS route that bypasses that policy is
//! `REMOTE_SUBMIX` run with shell privileges - exactly what scrcpy does for
//! `--audio-source=output`. We reuse scrcpy: it plays the phone's whole output on this Mac
//! (muting the phone speaker while it runs), and the normal system-audio session captions it.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use tauri::State;

/// The scrcpy child this app spawned, if any.
#[derive(Default)]
pub struct PhoneAudio(pub Mutex<Option<Child>>);

fn find_binary(name: &str) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path));
    }
    // A GUI-launched app inherits a minimal PATH, so look in the usual install dirs too.
    for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        candidates.push(PathBuf::from(dir));
    }
    for dir in candidates {
        let plain = dir.join(name);
        if plain.is_file() {
            return Some(plain);
        }
        if cfg!(windows) {
            let exe = dir.join(format!("{name}.exe"));
            if exe.is_file() {
                return Some(exe);
            }
        }
    }
    None
}

/// The model of the first phone adb reports as connected (`adb devices -l`), for the
/// pairing panel. `None` covers "no adb", "no device", unauthorized and offline alike.
#[tauri::command]
pub fn phone_usb_device() -> Option<String> {
    let adb = find_binary("adb")?;
    let output = Command::new(adb).args(["devices", "-l"]).output().ok()?;
    parse_adb_devices(&String::from_utf8_lossy(&output.stdout))
}

/// Only lines whose second token is exactly `device` count: `unauthorized`/`offline`
/// phones cannot stream audio. Tokenised with whitespace because adb versions differ on
/// whether the serial and the state are separated by a tab or spaces.
fn parse_adb_devices(output: &str) -> Option<String> {
    for line in output.lines() {
        let mut parts = line.split_whitespace();
        let _serial = parts.next()?;
        if parts.next() != Some("device") {
            continue;
        }
        if let Some(model) = parts.find_map(|part| part.strip_prefix("model:")) {
            return Some(model.replace('_', " "));
        }
        return Some("điện thoại".to_string());
    }
    None
}

fn running(child: &mut Option<Child>) -> bool {
    match child {
        Some(process) => matches!(process.try_wait(), Ok(None)),
        None => false,
    }
}

/// Starts scrcpy in audio-only mode; the phone's audio then plays on this Mac.
#[tauri::command]
pub fn start_phone_audio(state: State<'_, PhoneAudio>) -> Result<String, String> {
    let scrcpy = find_binary("scrcpy")
        .ok_or_else(|| "Chưa cài scrcpy trên máy này (brew install scrcpy).".to_string())?;
    let adb = find_binary("adb")
        .ok_or_else(|| "Chưa có adb trên máy này (brew install android-platform-tools).".to_string())?;
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if running(&mut guard) {
        return Ok("running".to_string());
    }
    // Fail fast with a readable reason instead of spawning scrcpy into the void.
    let devices = Command::new(&adb)
        .arg("devices")
        .output()
        .map_err(|e| format!("Không chạy được adb: {e}"))?;
    if parse_adb_devices(&String::from_utf8_lossy(&devices.stdout)).is_none() {
        return Err("Chưa có điện thoại nào kết nối qua adb: cắm cáp USB và bật USB debugging.".to_string());
    }
    // scrcpy shells out to adb, so make sure it can find it even from a GUI launch.
    let adb_dir = adb.parent().map(|p| p.display().to_string()).unwrap_or_default();
    let path = match std::env::var("PATH") {
        Ok(existing) if !existing.is_empty() => format!("{adb_dir}:{existing}"),
        _ => adb_dir,
    };
    let mut child = Command::new(&scrcpy)
        .args(["--no-video", "--audio-source=output"])
        .env("PATH", path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Không chạy được scrcpy: {e}"))?;
    std::thread::sleep(std::time::Duration::from_millis(600));
    if let Ok(Some(status)) = child.try_wait() {
        return Err(format!(
            "scrcpy dừng ngay khi khởi động ({status}). Kiểm tra cáp USB và USB debugging."
        ));
    }
    *guard = Some(child);
    Ok("started".to_string())
}

#[tauri::command]
pub fn stop_phone_audio(state: State<'_, PhoneAudio>) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    Ok(())
}

#[tauri::command]
pub fn phone_audio_running(state: State<'_, PhoneAudio>) -> bool {
    match state.0.lock() {
        Ok(mut guard) => running(&mut guard),
        Err(_) => false,
    }
}

/// Kills the scrcpy child on app exit so the phone speaker comes back.
pub fn stop_on_exit(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(state) = app.try_state::<PhoneAudio>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::parse_adb_devices;

    #[test]
    fn finds_a_connected_device_by_model() {
        let tab = "List of devices attached\n\
                   3Z01Z3369Y361201201\tdevice product:duosub model:Nokia_C32 device:x transport_id:1\n\n";
        assert_eq!(parse_adb_devices(tab).as_deref(), Some("Nokia C32"));
        // adb on this Mac separates the state with spaces, not a tab.
        let spaces = "List of devices attached\n\
                      3Z01Z3369Y361201201  device usb:1-1 product:duosub model:Nokia_C32 device:x transport_id:1\n\n";
        assert_eq!(parse_adb_devices(spaces).as_deref(), Some("Nokia C32"));
    }

    #[test]
    fn parses_live_adb_output() {
        let Some(adb) = super::find_binary("adb") else {
            return; // no adb on this machine
        };
        let Ok(output) = std::process::Command::new(adb).args(["devices", "-l"]).output() else {
            return;
        };
        let text = String::from_utf8_lossy(&output.stdout);
        let has_device = text
            .lines()
            .any(|line| line.split_whitespace().nth(1) == Some("device"));
        if has_device {
            assert!(
                super::parse_adb_devices(&text).is_some(),
                "a connected device must parse: {text}"
            );
        }
    }

    #[test]
    fn ignores_unauthorized_offline_and_empty_lists() {
        let output = "List of devices attached\nabc\tunauthorized\nxyz\toffline\n\n";
        assert_eq!(parse_adb_devices(output), None);
        assert_eq!(parse_adb_devices("List of devices attached\n\n"), None);
    }
}
