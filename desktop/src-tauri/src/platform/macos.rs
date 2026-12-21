//! macOS-specific platform helpers.
//!
//! Deliberately nothing here reads macOS Live Captions: DuoSub captures audio itself
//! (ScreenCaptureKit in the bridge) and transcribes it on-device. The Accessibility
//! transcript reader that used to live here was dead code and implied a dependency on
//! Apple's Live Captions feature that does not exist.

pub fn frontmost_app() -> String {
    const SCRIPT: &str =
        "tell application \"System Events\" to get name of first application process whose frontmost is true";
    match std::process::Command::new("osascript").args(["-e", SCRIPT]).output() {
        Ok(output) if output.status.success() => String::from_utf8_lossy(&output.stdout).trim().to_string(),
        _ => String::new(),
    }
}
