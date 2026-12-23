# DuoSub Desktop

A macOS menubar app that shows live captions captured on this machine. The app is deliberately
small: one caption source, one start/stop button, and honest status. Cloud translation is opt-in.

```
┌──────────────────────────────────────────────┐
│ DuoSub Desktop (Tauri 2 + React/TS)          │  Start/Stop · captions · overlay
└───────────┬──────────────────────────────────┘
            │ HTTP control + SSE (caption contract)
┌───────────▼──────────────────────────────────┐
│ duosub-bridge (Rust, separate LaunchAgent)   │  capture · on-device ASR · model download
└──────────────────────────────────────────────┘
```

The bridge is a **separate product**, installed by the release `.dmg` / `install.sh`. The app talks
to it on `http://127.0.0.1:4499`. Audio is captured on-device; translation is off by default and
only sends recognised text to Gemini/OpenAI when the user supplies an API key.

## Run locally

```bash
npm install
npx tauri dev          # requires a bridge on :4499 (real or mock)
```

The app starts in the menu bar (icon **D**) with no main window. Click the icon (or press **⌥⇧O**)
to show the caption window, then press **Bắt đầu phụ đề / Start captions** (**⌥⇧C**) and captions
stream in. **Cài đặt / Settings** opens on demand from the tray menu. Press **Stop** when done:
there is no auto-start and no auto-restart of a capture session — the button is the single source
of truth.

## Lifecycle rules (load-bearing)

1. **Only the user starts a session.** No launch warm-up, no self-heal, no profile switching.
2. **`/health.session.active` is the only status source.** The UI never infers "live" from a local
   flag or a replayed caption list.
3. **Loopback HTTP goes through Rust.** WKWebView intermittently rejects `fetch` to 127.0.0.1 with
   `TypeError: Load failed`; the `bridge_request` command uses reqwest instead. SSE stays in the
   webview (EventSource works).
4. **No capture survives the client.** The app calls `POST /sessions/stop` on exit (tray + Tauri
   `ExitRequested` + SIGTERM handler). As a hard backstop, the bridge stops any session whose owner
   heartbeat expires (30s TTL, checked every 15s). E2E verified: no heartbeat → session `None`.
5. **Translation is opt-in.** Default provider `none`; a persisted cloud provider without an API
   key is downgraded to `none`. Disabled translation never shows a "Lỗi" row.
6. **The app owns the bridge it starts.** It attaches to an already-running bridge instead of
   spawning a second one, and kills only the child it spawned (graceful quit and SIGTERM). The
   child also watches the parent pid, so a crash or `kill -9` cannot leave a hidden bridge behind.
   A LaunchAgent bridge is attached to, never killed.

## Quality gates

```bash
npm test            # unit tests incl. wire contract, caption upsert, translation policy
npm run typecheck
npm run build
(cd ../../bridge && cargo test)        # 17 tests incl. golden wire bytes + lease
(cd src-tauri && cargo check)
```

## One app for the user (build hygiene)

- `/Applications/DuoSub Desktop.app` is the **only** user-facing install. Everything under
  `desktop/src-tauri/target/` is build output — never launch it from there.
- The bundle under `target/release/bundle/` is disposable: **remove it after installing**
  (`rm -rf desktop/src-tauri/target/release/bundle/macos`), otherwise Spotlight/Launchpad lists
  it as a second, identical "DuoSub Desktop" next to the installed one. A
  `.metadata_never_index` marker does not remove an entry that was already indexed.
- Dev runs through `npx tauri dev` (no bundle is produced). `tauri build` is release-only; if a
  second install ever has to coexist, give it a distinct `productName`, identifier and icon
  (`DuoSub Desktop Dev`, `com.duosub.desktop.dev`) so the two are never confusable.
- **Sign local builds with a stable identity** (`APPLE_SIGNING_IDENTITY="DuoSub Bridge Signing"
  npm run tauri build`): an ad-hoc signature changes on every rebuild, and macOS then treats
  each build as a different app and drops its Screen & System Audio Recording grant.
- Mount the DMG only to install, then eject it: a mounted volume is another visible copy.

## Deliberate non-goals

- No per-app profiles (added complexity across three OSes for little value).
- No reading of macOS Live Captions via Accessibility (permission is a dead end on this machine).
- No bundled NLLB translation (too heavy for sub-second drafts).
- No auto-start / auto-restart of a capture session (was unreliable in `tauri dev`; removed on purpose).
