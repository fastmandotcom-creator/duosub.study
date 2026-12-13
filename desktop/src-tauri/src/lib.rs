mod bridge;
mod commands;
mod hotkeys;
mod phone_audio;
mod platform;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::ShortcutState;

pub fn run() {
    // SIGTERM/SIGINT (dock force-quit, launchctl bootout, OS logout) do not produce Tauri's
    // RunEvent::ExitRequested. Stop the bridge session from the signal path too.
    let _ = ctrlc::set_handler(|| {
        bridge::stop_session_before_exit();
        std::process::exit(0);
    });

    let shortcut_plugin = tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, pressed, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            for (shortcut, name) in hotkeys::shortcuts() {
                if *pressed == shortcut {
                    let _ = app.emit(name, ());
                    return;
                }
            }
        })
        .build();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(shortcut_plugin)
        .setup(|app| {
            let handle = app.handle().clone();
            app.manage(phone_audio::PhoneAudio::default());

            let show_item = MenuItem::with_id(app, "show", "Cài đặt", true, None::<&str>)?;
            let start_item = MenuItem::with_id(app, "start_stop", "Bật / tắt phụ đề", true, None::<&str>)?;
            let overlay_item = MenuItem::with_id(app, "overlay", "Bật / tắt cửa sổ phụ đề", true, None::<&str>)?;
            let copy_item = MenuItem::with_id(app, "copy", "Copy transcript", true, None::<&str>)?;
            let separator = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Thoát", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&show_item, &start_item, &overlay_item, &copy_item, &separator, &quit_item],
            )?;

            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        let _ = commands::open_settings_window(app.clone());
                    }
                    "start_stop" => {
                        let _ = app.emit("duosub:start-stop", ());
                    }
                    "overlay" => {
                        let _ = commands::toggle_caption_window(app.clone());
                    }
                    "copy" => {
                        let _ = app.emit("duosub:copy-transcript", ());
                    }
                    "quit" => {
                        bridge::stop_session_before_exit();
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        let _ = commands::toggle_caption_window(app.clone());
                    }
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                tray = tray.icon(icon);
            }
            let _tray = tray.build(app)?;

            hotkeys::register_all(&handle)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::host_info,
            commands::lan_ip,
            commands::show_overlay,
            commands::toggle_caption_window,
            commands::open_settings_window,
            commands::set_autostart,
            commands::set_hotkeys,
            commands::check_updates,
            bridge::start_bridge,
            commands::app_version,
            bridge::restart_bridge,
            commands::bridge_request,
            commands::http_text,
            commands::mic_volume,
            commands::set_mic_volume,
            phone_audio::start_phone_audio,
            phone_audio::stop_phone_audio,
            phone_audio::phone_audio_running,
            phone_audio::phone_usb_device,
        ])
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    // The tray "Cài đặt" item reopens this window: closing it must hide, never
                    // destroy it (a destroyed window cannot be reopened without restarting the app).
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building DuoSub Desktop");

    // Handle quit from every path (tray Quit, Cmd+Q, dock Quit, OS logout). Stop the bridge
    // session BEFORE the process ends so no microphone/system capture survives the app.
    app.run(|app, event| {
        if let tauri::RunEvent::ExitRequested { .. } = event {
            bridge::stop_session_before_exit();
            phone_audio::stop_on_exit(app);
        }
    });
}
