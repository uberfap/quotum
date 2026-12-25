use quotum_core::{
    AppSettings, DashboardSnapshot, data_dir, get_or_create_pairing_token, load_settings,
    parse_google_auth_index, save_settings as persist_settings,
};
use quotum_providers::{
    collect_dashboard_snapshot, detect_zen_browser, install_native_host as register_native_host,
    is_native_host_registered, is_windows_autostart_enabled, native_host_target_exe,
    resolve_native_host_exe, set_windows_autostart,
};
use serde::Serialize;
use std::path::PathBuf;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

fn window_state_path() -> Option<PathBuf> {
    data_dir().map(|root| root.join("window.json"))
}

fn find_companion_dir() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join("resources").join("browser-companion").join("zen");
            if bundled.exists() {
                return bundled;
            }
        }
        for ancestor in exe.ancestors() {
            let candidate = ancestor.join("browser-companion").join("zen");
            if candidate.exists() {
                return candidate;
            }
        }
    }
    PathBuf::from("browser-companion").join("zen")
}

fn find_host_exe() -> Option<PathBuf> {
    if let Some(p) = resolve_native_host_exe() {
        return Some(p);
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            let release = ancestor
                .join("target")
                .join("release")
                .join("quotum-host.exe");
            if release.exists() {
                return Some(release);
            }
            let debug = ancestor
                .join("target")
                .join("debug")
                .join("quotum-host.exe");
            if debug.exists() {
                return Some(debug);
            }
        }
    }
    None
}

#[derive(Debug, Serialize)]
struct ConnectResult {
    provider: String,
    account_index: u32,
    native_host_registered: bool,
    pairing_token: String,
    companion_dir: String,
    zen_launched: bool,
    message: String,
}

#[tauri::command]
async fn get_snapshot() -> Result<DashboardSnapshot, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut settings = load_settings();
        settings.launch_at_startup = is_windows_autostart_enabled();
        collect_dashboard_snapshot(&settings)
    })
    .await
    .map_err(|e| format!("failed to collect quota snapshot: {e}"))
}

#[tauri::command]
fn get_settings() -> Result<AppSettings, String> {
    let mut settings = load_settings();
    settings.launch_at_startup = is_windows_autostart_enabled();
    Ok(settings)
}

#[tauri::command]
fn save_settings(settings: AppSettings) -> Result<AppSettings, String> {
    if let Ok(exe) = std::env::current_exe() {
        let _ = set_windows_autostart(settings.launch_at_startup, &exe);
    }
    persist_settings(&settings)?;
    Ok(settings)
}

#[tauri::command]
fn install_native_host() -> Result<String, String> {
    let host_exe = find_host_exe()
        .ok_or("quotum-host.exe not found — build the workspace (`cargo build --workspace --release`) first")?;
    let manifest = register_native_host(&host_exe)?;
    let _ = get_or_create_pairing_token();
    Ok(format!(
        "Registered native messaging host at {}",
        manifest.display()
    ))
}

#[tauri::command]
fn connect_provider(
    provider: String,
    account_index: Option<u32>,
    external_id: Option<String>,
) -> Result<ConnectResult, String> {
    let idx = external_id
        .as_deref()
        .and_then(parse_google_auth_index)
        .or(account_index)
        .unwrap_or(0);
    let pairing_token = get_or_create_pairing_token()?;
    let (mut registered, _) = is_native_host_registered();
    if !registered && let Some(host_exe) = find_host_exe() {
        registered = register_native_host(&host_exe).is_ok();
    }

    let (zen_path, _) = detect_zen_browser();
    let url = if provider.eq_ignore_ascii_case("gemini") {
        format!("https://gemini.google.com/u/{idx}/usage")
    } else if provider.eq_ignore_ascii_case("chatgpt-dot") {
        "https://chatgpt.com/dots".to_string()
    } else if provider.eq_ignore_ascii_case("chatgpt-codex") {
        "https://chatgpt.com/".to_string()
    } else {
        // Free plan has no /settings/usage page; open normal Claude chat so companion observes reply metadata
        "https://claude.ai/".to_string()
    };

    let zen_launched = if let Some(zen) = zen_path {
        std::process::Command::new(zen).arg(&url).spawn().is_ok()
    } else {
        false
    };

    let companion_dir = find_companion_dir().to_string_lossy().into_owned();
    let message = if provider.eq_ignore_ascii_case("gemini") {
        if zen_launched {
            format!(
                "Opened Gemini (/u/{idx}) in Zen Browser. Ensure the quotum companion is paired and reload the usage page."
            )
        } else {
            format!(
                "Zen Browser was not auto-detected. Open {url} in Zen with the quotum companion paired."
            )
        }
    } else if provider.eq_ignore_ascii_case("chatgpt-dot") {
        if zen_launched {
            "Opened chatgpt.com/dots in Zen Browser. quotum passively watches for Dot usage or resting reset notices, or you can set a manual reset time below.".into()
        } else {
            "Open https://chatgpt.com/dots in Zen Browser with the quotum companion paired, or set a manual reset time.".into()
        }
    } else if zen_launched {
        "Opened Claude in Zen Browser. For multiple Claude accounts, sign into each account in a separate Zen Container; quotum passively reads quota metadata from normal chat replies.".into()
    } else {
        "Zen Browser was not auto-detected. Open https://claude.ai/ in Zen with the quotum companion paired.".into()
    };

    Ok(ConnectResult {
        provider,
        account_index: idx,
        native_host_registered: registered,
        pairing_token,
        companion_dir,
        zen_launched,
        message,
    })
}

#[tauri::command]
fn set_dot_manual_reset(
    account_id: String,
    reset_at_iso: Option<String>,
) -> Result<AppSettings, String> {
    let mut settings = load_settings();
    let parsed = match reset_at_iso
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(iso) => Some(
            chrono::DateTime::parse_from_rfc3339(iso)
                .map_err(|e| format!("invalid reset timestamp: {e}"))?
                .with_timezone(&chrono::Utc),
        ),
        None => None,
    };
    let acct = settings
        .accounts
        .iter_mut()
        .find(|a| a.id == account_id)
        .ok_or_else(|| format!("account not found: {account_id}"))?;
    acct.dot_manual_reset_at = parsed;
    persist_settings(&settings)?;
    Ok(settings)
}

#[tauri::command]
fn notify_dot_available(account_label: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let safe_label = account_label.replace('\'', "");
        let script = format!(
            "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; \
             $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); \
             $nodes = $xml.GetElementsByTagName('text'); \
             $nodes.Item(0).AppendChild($xml.CreateTextNode('quotum — Dot available')) | Out-Null; \
             $nodes.Item(1).AppendChild($xml.CreateTextNode('{safe_label}: Dot daily allowance has reset.')) | Out-Null; \
             $toast = [Windows.UI.Notifications.ToastNotification]::new($xml); \
             [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('com.uberfap.quotum').Show($toast)"
        );
        let _ = std::process::Command::new("powershell")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = account_label;
    }
    Ok(())
}

#[tauri::command]
fn open_companion_folder() -> Result<(), String> {
    let dir = find_companion_dir();
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("could not open folder {}: {e}", dir.display()))?;
    }
    Ok(())
}

#[tauri::command]
fn open_main_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(tray_win) = app.get_webview_window("tray") {
        let _ = tray_win.hide();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.unminimize();
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    Ok(())
}

fn toggle_tray_popup(app: &tauri::AppHandle, anchor: Option<PhysicalPosition<f64>>) {
    if let Some(existing) = app.get_webview_window("tray") {
        if existing.is_visible().unwrap_or(false) {
            let _ = existing.hide();
            return;
        }
        position_tray_window(&existing, anchor);
        let _ = existing.show();
        let _ = existing.set_focus();
        let _ = existing.emit("quotum://refresh", ());
        return;
    }

    if let Ok(win) =
        WebviewWindowBuilder::new(app, "tray", WebviewUrl::App("index.html?mode=tray".into()))
            .title("quotum")
            .inner_size(360.0, 440.0)
            .resizable(false)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible(false)
            .build()
    {
        position_tray_window(&win, anchor);
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn position_tray_window(win: &tauri::WebviewWindow, anchor: Option<PhysicalPosition<f64>>) {
    let scale = win.scale_factor().unwrap_or(1.0);
    let win_w = (360.0 * scale) as i32;
    let win_h = (440.0 * scale) as i32;

    if let Some(pos) = anchor {
        let mut x = (pos.x as i32) - win_w / 2;
        let mut y = (pos.y as i32) - win_h - (12.0 * scale) as i32;

        if let Ok(Some(monitor)) = win.current_monitor() {
            let area = monitor.work_area();
            let min_x = area.position.x + 8;
            let max_x = area.position.x + area.size.width as i32 - win_w - 8;
            let min_y = area.position.y + 8;
            let max_y = area.position.y + area.size.height as i32 - win_h - 8;
            x = x.clamp(min_x, max_x.max(min_x));
            y = y.clamp(min_y, max_y.max(min_y));
        }
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
}

fn restore_window_geometry(window: &tauri::WebviewWindow) {
    let Some(path) = window_state_path() else {
        return;
    };
    let Ok(contents) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(state) = serde_json::from_str::<serde_json::Value>(&contents) else {
        return;
    };
    let (Some(x), Some(y), Some(width), Some(height)) = (
        state["x"].as_i64(),
        state["y"].as_i64(),
        state["width"].as_i64(),
        state["height"].as_i64(),
    ) else {
        return;
    };

    // Guard against minimized Windows coordinates (-32000) or off-screen positions
    if x < -10_000 || y < -10_000 || width < 380 || height < 420 {
        return;
    }

    let valid_on_monitor = window
        .available_monitors()
        .ok()
        .map(|monitors| {
            monitors.iter().any(|m| {
                let pos = m.position();
                let sz = m.size();
                let right = pos.x + sz.width as i32;
                let bottom = pos.y + sz.height as i32;
                (x as i32) < right - 80
                    && (x as i32) + (width as i32) > pos.x + 80
                    && (y as i32) < bottom - 80
                    && (y as i32) + (height as i32) > pos.y
            })
        })
        .unwrap_or(true);

    if valid_on_monitor {
        let _ = window.set_size(PhysicalSize::new(
            width.clamp(380, 1600) as u32,
            height.clamp(420, 1400) as u32,
        ));
        let _ = window.set_position(PhysicalPosition::new(x as i32, y as i32));
    }
}

fn persist_window_geometry(window: &tauri::Window) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let (Ok(position), Ok(size), Some(path)) = (
        window.outer_position(),
        window.outer_size(),
        window_state_path(),
    ) else {
        return;
    };
    if position.x < -10_000 || position.y < -10_000 || size.width < 380 || size.height < 420 {
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let state = serde_json::json!({
        "x": position.x,
        "y": position.y,
        "width": size.width,
        "height": size.height
    });
    let _ = std::fs::write(path, state.to_string());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let start_minimized = std::env::args().any(|a| a == "--minimized");

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .invoke_handler(tauri::generate_handler![
            get_snapshot,
            get_settings,
            save_settings,
            install_native_host,
            connect_provider,
            set_dot_manual_reset,
            notify_dot_available,
            open_companion_folder,
            open_main_window
        ])
        .setup(move |app| {
            // Auto-register or update native messaging host to point to this executable's host binary
            if let Some(host_exe) = find_host_exe() {
                let needs_register = match native_host_target_exe() {
                    Some(current) => current != host_exe || !current.exists(),
                    None => true,
                };
                if needs_register {
                    let _ = register_native_host(&host_exe);
                }
            }
            let _ = get_or_create_pairing_token();

            if let Some(window) = app.get_webview_window("main") {
                restore_window_geometry(&window);
                if !start_minimized {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }

            let open_item = MenuItem::with_id(app, "open", "Open quotum", true, None::<&str>)?;
            let tray_item =
                MenuItem::with_id(app, "tray_view", "Compact tray view", true, None::<&str>)?;
            let refresh_item =
                MenuItem::with_id(app, "refresh", "Refresh now", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &tray_item, &refresh_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("quotum-tray")
                .tooltip("quotum — AI subscription usage")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        position,
                        ..
                    } = event
                    {
                        toggle_tray_popup(tray.app_handle(), Some(position));
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => app.exit(0),
                    "open" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.unminimize();
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "tray_view" => toggle_tray_popup(app, None),
                    "refresh" => {
                        let _ = app.emit("quotum://refresh", ());
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            let label = window.label();
            if label == "main" {
                match event {
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                        persist_window_geometry(window);
                    }
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        // Hide to system tray so quotum stays resident; use tray Quit to exit
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    _ => {}
                }
            } else if label == "tray"
                && let tauri::WindowEvent::Focused(false) = event
            {
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running quotum desktop application");
}
