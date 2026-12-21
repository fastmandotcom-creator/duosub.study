//! Models the bridge ships inside its own binary.
//!
//! The Silero VAD is small (≈ 640 KB) and is the difference between honest speech
//! segmentation and a raw energy gate, so it is embedded instead of downloaded: a fresh
//! install works offline, and there is no asset to lose. It is materialized once into the
//! models directory (atomically, so a concurrent bridge never reads a half-written file)
//! and then loaded from disk like any operator-supplied model.

use std::path::{Path, PathBuf};

/// The Silero VAD model, compiled in from the vendored Wisp resources.
const SILERO_VAD: &[u8] =
    include_bytes!("../../vendor/wisp/app/src-tauri/resources/silero_vad.onnx");

/// File name inside the models directory.
pub const SILERO_VAD_FILE: &str = "silero_vad.onnx";

/// Returns a loadable Silero VAD path: an existing file in `models_dir`, otherwise the
/// embedded copy written there first. `None` when the directory is not writable (the caller
/// then falls back to the energy gate, which still works).
pub fn ensure_silero_vad(models_dir: &Path) -> Option<PathBuf> {
    let path = models_dir.join(SILERO_VAD_FILE);
    if path.is_file() {
        return Some(path);
    }
    std::fs::create_dir_all(models_dir).ok()?;
    // Per-process temp name + rename: rename is atomic, so two bridges starting together
    // can never expose a partially written model to the other.
    let tmp = models_dir.join(format!("{SILERO_VAD_FILE}.{}.tmp", std::process::id()));
    if std::fs::write(&tmp, SILERO_VAD).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return None;
    }
    match std::fs::rename(&tmp, &path) {
        Ok(()) => Some(path),
        Err(_) => {
            let _ = std::fs::remove_file(&tmp);
            // Another process may have won the race and written the final file.
            path.is_file().then_some(path)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_model_is_a_real_onnx_file() {
        assert!(
            SILERO_VAD.len() > 100_000,
            "embedded VAD must not be a stub"
        );
    }

    #[test]
    fn materializes_once_and_reuses_the_file() {
        let dir = std::env::temp_dir().join(format!("duosub-assets-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        let first = ensure_silero_vad(&dir).expect("writable temp dir");
        assert!(first.is_file());
        assert_eq!(first.file_name().unwrap(), SILERO_VAD_FILE);

        // Second call must reuse the existing file, not rewrite it.
        let modified = std::fs::metadata(&first).unwrap().modified().unwrap();
        let second = ensure_silero_vad(&dir).expect("existing file");
        assert_eq!(first, second);
        assert_eq!(
            modified,
            std::fs::metadata(&second).unwrap().modified().unwrap()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
