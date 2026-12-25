#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use chrono::{Local, Utc};
use eframe::egui;
use egui::{Color32, ProgressBar, RichText};
use quotum_core::{Freshness, QuotaObservation};
use std::sync::{Arc, Mutex, mpsc};

fn icon() -> tray_icon::Icon {
    let mut rgba = vec![0u8; 16 * 16 * 4];
    for (i, pixel) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        let x = i % 16;
        let y = i / 16;
        let active = (3..=12).contains(&x) && (3..=12).contains(&y);
        *pixel = if active {
            [48, 86, 135, 255]
        } else {
            [0, 0, 0, 0]
        };
    }
    tray_icon::Icon::from_rgba(rgba, 16, 16).expect("valid tray icon")
}

#[allow(deprecated)]
fn start_tray(show_tx: mpsc::Sender<()>) -> Result<(), String> {
    use tray_icon::TrayIconEvent;
    use tray_icon::menu::{Menu, MenuItem};
    use winit::event_loop::{ControlFlow, EventLoop};

    let event_loop = EventLoop::new().map_err(|e| e.to_string())?;
    let menu = Menu::new();
    let show = MenuItem::new("Show quotum", true, None);
    let quit = MenuItem::new("Quit", true, None);
    menu.append(&show).map_err(|e| e.to_string())?;
    menu.append(&quit).map_err(|e| e.to_string())?;
    let _tray = tray_icon::TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_tooltip("lowercase quotum")
        .with_icon(icon())
        .build()
        .map_err(|e| e.to_string())?;
    let menu_rx = tray_icon::menu::MenuEvent::receiver();
    event_loop
        .run(move |event, elwt| {
            elwt.set_control_flow(ControlFlow::Poll);
            if let winit::event::Event::AboutToWait = event {
                while let Ok(menu_event) = menu_rx.try_recv() {
                    if menu_event.id == show.id() {
                        let _ = show_tx.send(());
                    }
                    if menu_event.id == quit.id() {
                        elwt.exit();
                    }
                }
                while let Ok(_event) = TrayIconEvent::receiver().try_recv() {
                    let _ = show_tx.send(());
                }
            }
        })
        .map_err(|e| e.to_string())
}

struct App {
    observations: Arc<Mutex<Vec<QuotaObservation>>>,
    show_rx: mpsc::Receiver<()>,
    last_error: Arc<Mutex<Option<String>>>,
    refreshing: Arc<Mutex<bool>>,
    last_refresh: chrono::DateTime<Utc>,
}

impl App {
    fn refresh(
        observations: Arc<Mutex<Vec<QuotaObservation>>>,
        error: Arc<Mutex<Option<String>>>,
        refreshing: Arc<Mutex<bool>>,
    ) {
        *refreshing.lock().unwrap() = true;
        match quotum_providers::antigravity_usage() {
            Ok(rows) => *observations.lock().unwrap() = rows,
            Err(e) => *error.lock().unwrap() = Some(e),
        }
        *refreshing.lock().unwrap() = false;
    }
}

impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        while self.show_rx.try_recv().is_ok() {
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(true));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
        }
        egui::CentralPanel::default().show(ctx, |ui| {
            ui.heading(RichText::new("lowercase quotum").strong());
            ui.label("Windows AI subscription usage");
            ui.separator();
            let rows = self.observations.lock().unwrap().clone();
            if rows.is_empty() {
                ui.label(
                    RichText::new("Antigravity: no observations")
                        .color(Color32::from_rgb(170, 120, 40)),
                );
                if let Some(error) = self.last_error.lock().unwrap().as_ref() {
                    ui.label(RichText::new(error).color(Color32::from_rgb(180, 55, 55)));
                }
            } else {
                ui.label(RichText::new("Antigravity — Shared family allowance").strong());
                let mut group = String::new();
                for row in &rows {
                    let name = row
                        .shared_pool_id
                        .as_deref()
                        .unwrap_or("Antigravity")
                        .replace("antigravity:", "");
                    if name != group {
                        group = name.clone();
                        ui.add_space(8.0);
                        ui.label(RichText::new(&group).strong());
                    }
                    let remaining = row.remaining_fraction;
                    let used = row.used_fraction;
                    ui.horizontal(|ui| {
                        ui.label(&row.category);
                        if let Some(reset) = row.reset_at {
                            let countdown = row
                                .countdown(Utc::now())
                                .unwrap_or_else(|| "unavailable".into());
                            ui.label(format!(
                                "{} · {}",
                                reset.with_timezone(&Local).format("%Y-%m-%d %H:%M %Z"),
                                countdown
                            ));
                        } else {
                            ui.label("reset unavailable");
                        }
                    });
                    if let (Some(remaining), Some(used)) = (remaining, used) {
                        ui.label(format!(
                            "remaining {:.0}%  /  used {:.0}%  /  {}",
                            remaining * 100.0,
                            used * 100.0,
                            row.window.as_deref().unwrap_or("window unavailable")
                        ));
                        ui.add(ProgressBar::new(remaining as f32).show_percentage());
                    } else {
                        ui.label("usage unavailable");
                    }
                    ui.separator();
                }
            }
            ui.label(RichText::new("ChatGPT Plus / Codex").strong());
            ui.label("Not connected");
            ui.label(RichText::new("Gemini — Account 1").strong());
            ui.label("Not connected");
            ui.label(RichText::new("Gemini — Account 2").strong());
            ui.label("Not connected");
            ui.label(RichText::new("Claude Free").strong());
            ui.label("Not connected");
            ui.separator();
            ui.horizontal(|ui| {
                if ui.button("Refresh").clicked() && !*self.refreshing.lock().unwrap() {
                    let observations = self.observations.clone();
                    let error = self.last_error.clone();
                    let refreshing = self.refreshing.clone();
                    std::thread::spawn(move || App::refresh(observations, error, refreshing));
                }
                if *self.refreshing.lock().unwrap() {
                    ui.label("Refreshing...");
                }
            });
            ui.label(format!(
                "Last successful provider observation: {}",
                self.last_refresh
                    .with_timezone(&Local)
                    .format("%Y-%m-%d %H:%M:%S %Z")
            ));
            if matches!(
                rows.first().map(|r| r.freshness.clone()),
                Some(Freshness::Stale) | Some(Freshness::Unavailable)
            ) {
                ui.label(RichText::new("Data stale or unavailable").color(Color32::RED));
            }
        });
    }
}

fn main() -> eframe::Result<()> {
    let observations = Arc::new(Mutex::new(
        quotum_providers::antigravity_usage().unwrap_or_default(),
    ));
    let last_error = Arc::new(Mutex::new(None));
    let refreshing = Arc::new(Mutex::new(false));
    let (show_tx, show_rx) = mpsc::channel();
    std::thread::spawn(move || {
        if let Err(e) = start_tray(show_tx) {
            eprintln!("quotum tray: {e}");
        }
    });
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([520.0, 650.0])
            .with_title("lowercase quotum"),
        ..Default::default()
    };
    eframe::run_native(
        "lowercase quotum",
        options,
        Box::new(|_| {
            Ok(Box::new(App {
                observations,
                show_rx,
                last_error,
                refreshing,
                last_refresh: Utc::now(),
            }))
        }),
    )
}
