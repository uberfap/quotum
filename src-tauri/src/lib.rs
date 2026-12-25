use tauri::Manager;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;

#[tauri::command]
fn status() -> Result<Vec<quotum_core::QuotaObservation>, String> {
    let mut rows = quotum_providers::antigravity_usage().unwrap_or_default();
    if let Ok(codex) = quotum_providers::codex_usage() {
        rows.extend(codex);
    }
    Ok(rows)
}

#[tauri::command]
fn minimize(app: tauri::AppHandle) -> Result<(), String> {
    app.get_webview_window("main")
        .ok_or("main window unavailable")?
        .minimize()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn close(app: tauri::AppHandle) -> Result<(), String> {
    app.get_webview_window("main")
        .ok_or("main window unavailable")?
        .hide()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn connect(provider: String) -> Result<String, String> {
    let zen = r"C:\Program Files\Zen Browser\zen.exe";
    let url = if provider.eq_ignore_ascii_case("gemini") {
        "https://gemini.google.com/usage"
    } else {
        "https://claude.ai/settings/usage"
    };
    std::process::Command::new(zen)
        .arg(url)
        .spawn()
        .map_err(|e| format!("could not launch Zen Browser: {e}"))?;
    Ok(format!(
        "Zen Browser opened for {provider}. Complete sign-in in the browser, then return to quotum."
    ))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![status, minimize, close, connect])
        .setup(|app| {
            let show = MenuItem::with_id(app, "show", "Show quotum", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            let tray = TrayIconBuilder::with_id("quotum-tray")
                .tooltip("quotum")
                .menu(&menu)
                .on_menu_event(|app, event| {
                    if event.id.as_ref() == "quit" {
                        app.exit(0);
                    }
                    if event.id.as_ref() == "show"
                        && let Some(window) = app.get_webview_window("main")
                    {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                });
            tray.build(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building Tauri application");
}
