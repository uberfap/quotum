#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use chrono::{DateTime, Local, Utc};
use eframe::egui;
use egui::{Color32, Context, CornerRadius, Rect, RichText, Sense, Vec2};
use quotum_core::QuotaObservation;
use std::sync::{Arc, Mutex, mpsc};

#[derive(Clone, Copy, PartialEq)]
enum Theme {
    System,
    Light,
    Dark,
}

fn icon() -> tray_icon::Icon {
    let mut rgba = vec![0u8; 16 * 16 * 4];
    for (i, pixel) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        let x = i % 16;
        let y = i / 16;
        let active = (3..=12).contains(&x) && (3..=12).contains(&y);
        *pixel = if active {
            [42, 42, 42, 255]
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
        .with_tooltip("quotum")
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
                while TrayIconEvent::receiver().try_recv().is_ok() {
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
    last_refresh: DateTime<Utc>,
    theme: Theme,
}

impl App {
    fn refresh(
        observations: Arc<Mutex<Vec<QuotaObservation>>>,
        error: Arc<Mutex<Option<String>>>,
        refreshing: Arc<Mutex<bool>>,
    ) {
        *refreshing.lock().unwrap() = true;
        let mut combined = Vec::new();
        let mut errors = Vec::new();
        if let Ok(rows) = quotum_providers::antigravity_usage() {
            combined.extend(rows);
        } else {
            errors.push("Antigravity unavailable");
        }
        if let Ok(rows) = quotum_providers::codex_usage() {
            combined.extend(rows);
        } else {
            errors.push("ChatGPT/Codex unavailable");
        }
        *observations.lock().unwrap() = combined;
        *error.lock().unwrap() = (!errors.is_empty()).then(|| errors.join("; "));
        *refreshing.lock().unwrap() = false;
    }
}

fn apply_theme(ctx: &Context, theme: Theme) {
    let dark = match theme {
        Theme::Dark => true,
        Theme::Light => false,
        Theme::System => ctx.system_theme() == Some(egui::Theme::Dark),
    };
    ctx.set_visuals(if dark {
        egui::Visuals::dark()
    } else {
        egui::Visuals::light()
    });
}

fn icon_button(ui: &mut egui::Ui, label: &str, size: f32) -> bool {
    let (rect, response) = ui.allocate_exact_size(Vec2::splat(size), Sense::click());
    let painter = ui.painter();
    painter.rect_filled(
        rect,
        CornerRadius::same(7),
        if response.hovered() {
            ui.visuals().widgets.hovered.bg_fill
        } else {
            Color32::TRANSPARENT
        },
    );
    painter.text(
        rect.center(),
        egui::Align2::CENTER_CENTER,
        label,
        egui::FontId::proportional(14.0),
        ui.visuals().text_color(),
    );
    response.clicked()
}

fn text_button(ui: &mut egui::Ui, label: &str, width: f32) -> bool {
    let (rect, response) = ui.allocate_exact_size(Vec2::new(width, 24.0), Sense::click());
    ui.painter().rect_filled(
        rect,
        CornerRadius::same(6),
        if response.hovered() {
            ui.visuals().widgets.hovered.bg_fill
        } else {
            ui.visuals().widgets.inactive.bg_fill
        },
    );
    ui.painter().text(
        rect.center(),
        egui::Align2::CENTER_CENTER,
        label,
        egui::FontId::proportional(11.0),
        ui.visuals().text_color(),
    );
    response.clicked()
}

fn provider_mark(ui: &mut egui::Ui, text: &str) {
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(30.0), Sense::hover());
    ui.painter().rect_filled(
        rect,
        CornerRadius::same(8),
        ui.visuals().widgets.inactive.bg_fill,
    );
    ui.painter().text(
        rect.center(),
        egui::Align2::CENTER_CENTER,
        text,
        egui::FontId::proportional(12.0),
        ui.visuals().text_color(),
    );
}

fn quota_bar(ui: &mut egui::Ui, title: &str, row: Option<&QuotaObservation>, now: DateTime<Utc>) {
    let remaining = row.and_then(|r| r.remaining_fraction);
    let reset = row.and_then(|r| r.reset_at);
    ui.vertical(|ui| {
        ui.label(
            RichText::new(title)
                .size(11.0)
                .color(ui.visuals().weak_text_color()),
        );
        if let Some(value) = remaining {
            let percent = (value * 100.0).round() as i32;
            ui.label(RichText::new(format!("{percent}%")).size(28.0).strong());
            let (rect, _) =
                ui.allocate_exact_size(Vec2::new(ui.available_width(), 5.0), Sense::hover());
            ui.painter().rect_filled(
                rect,
                CornerRadius::same(3),
                ui.visuals().widgets.inactive.bg_fill,
            );
            let status = if percent <= 10 {
                Color32::from_rgb(210, 70, 70)
            } else if percent <= 30 {
                Color32::from_rgb(210, 155, 55)
            } else {
                ui.visuals().text_color()
            };
            ui.painter().rect_filled(
                Rect::from_min_size(
                    rect.min,
                    Vec2::new(rect.width() * (value as f32).clamp(0.0, 1.0), rect.height()),
                )
                .expand(0.0),
                CornerRadius::same(3),
                status,
            );
        } else {
            ui.label(RichText::new("Unavailable").size(20.0));
        }
        if let Some(reset) = reset {
            let countdown = row
                .and_then(|r| r.countdown(now))
                .unwrap_or_else(|| "Reset unavailable".into());
            let response = ui.label(RichText::new(countdown).size(11.0));
            response.on_hover_text(
                reset
                    .with_timezone(&Local)
                    .format("%Y-%m-%d %H:%M %Z")
                    .to_string(),
            );
        } else {
            ui.label(
                RichText::new("Reset unavailable")
                    .size(11.0)
                    .color(ui.visuals().weak_text_color()),
            );
        }
    });
}

fn antigravity_rows(
    rows: &[QuotaObservation],
) -> Vec<(String, Option<&QuotaObservation>, Option<&QuotaObservation>)> {
    let mut output = Vec::new();
    for pool in ["Gemini Models", "Claude and GPT models"] {
        let five = rows.iter().find(|r| {
            r.shared_pool_id.as_deref() == Some(&format!("antigravity:{pool}"))
                && r.window.as_deref() == Some("5h")
        });
        let weekly = rows.iter().find(|r| {
            r.shared_pool_id.as_deref() == Some(&format!("antigravity:{pool}"))
                && r.window.as_deref() == Some("weekly")
        });
        if five.is_some() || weekly.is_some() {
            output.push((pool.to_string(), five, weekly));
        }
    }
    output
}

fn codex_rows(rows: &[QuotaObservation]) -> (Option<&QuotaObservation>, Option<&QuotaObservation>) {
    (
        rows.iter()
            .find(|r| r.provider == "chatgpt-codex" && r.window.as_deref() == Some("5h")),
        rows.iter()
            .find(|r| r.provider == "chatgpt-codex" && r.window.as_deref() == Some("weekly")),
    )
}

impl eframe::App for App {
    fn update(&mut self, ctx: &Context, _frame: &mut eframe::Frame) {
        apply_theme(ctx, self.theme);
        while self.show_rx.try_recv().is_ok() {
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(true));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
        }
        if ctx.input(|i| i.key_pressed(egui::Key::Escape)) {
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
        }

        egui::CentralPanel::default()
            .frame(egui::Frame::central_panel(&ctx.style()).fill(ctx.style().visuals.panel_fill))
            .show(ctx, |ui| {
                ui.set_min_width(390.0);
                ui.horizontal(|ui| {
                    ui.label(RichText::new("quotum").size(18.0).strong());
                    ui.add_space((ui.available_width() - 112.0).max(0.0));
                    if icon_button(ui, "↻", 28.0) && !*self.refreshing.lock().unwrap() {
                        let observations = self.observations.clone();
                        let error = self.last_error.clone();
                        let refreshing = self.refreshing.clone();
                        std::thread::spawn(move || App::refresh(observations, error, refreshing));
                    }
                    let theme_icon = match self.theme {
                        Theme::System => "◐",
                        Theme::Light => "☀",
                        Theme::Dark => "◑",
                    };
                    if icon_button(ui, theme_icon, 28.0) {
                        self.theme = match self.theme {
                            Theme::System => Theme::Light,
                            Theme::Light => Theme::Dark,
                            Theme::Dark => Theme::System,
                        };
                    }
                    icon_button(ui, "⚙", 28.0);
                    if icon_button(ui, "×", 28.0) {
                        ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
                    }
                });
                ui.add_space(8.0);
                let rows = self.observations.lock().unwrap().clone();
                if rows.is_empty() {
                    ui.label(
                        RichText::new("Antigravity unavailable")
                            .color(ui.visuals().weak_text_color()),
                    );
                } else {
                    ui.horizontal(|ui| {
                        provider_mark(ui, "AG");
                        ui.label(RichText::new("Antigravity").strong());
                        ui.label(
                            RichText::new("Shared")
                                .size(11.0)
                                .color(ui.visuals().weak_text_color()),
                        );
                    });
                    ui.add_space(8.0);
                    for (pool, five, weekly) in antigravity_rows(&rows) {
                        ui.label(RichText::new(pool).size(12.0).strong());
                        ui.columns(2, |columns| {
                            quota_bar(&mut columns[0], "5 hour", five, Utc::now());
                            quota_bar(&mut columns[1], "Weekly", weekly, Utc::now());
                        });
                        ui.add_space(10.0);
                    }
                }
                ui.separator();
                let (codex_five, codex_weekly) = codex_rows(&rows);
                if codex_five.is_some() || codex_weekly.is_some() {
                    ui.horizontal(|ui| {
                        provider_mark(ui, "C");
                        ui.label(RichText::new("ChatGPT").strong());
                    });
                    ui.columns(2, |columns| {
                        quota_bar(&mut columns[0], "5 hour", codex_five, Utc::now());
                        quota_bar(&mut columns[1], "Weekly", codex_weekly, Utc::now());
                    });
                    ui.add_space(8.0);
                }
                let disconnected = if codex_five.is_none() && codex_weekly.is_none() {
                    vec![
                        ("C", "ChatGPT"),
                        ("G", "Gemini"),
                        ("G", "Gemini"),
                        ("C", "Claude"),
                    ]
                } else {
                    vec![("G", "Gemini"), ("G", "Gemini"), ("C", "Claude")]
                };
                for (mark, name) in disconnected {
                    ui.horizontal(|ui| {
                        provider_mark(ui, mark);
                        ui.label(name);
                        ui.add_space((ui.available_width() - 58.0).max(0.0));
                        if text_button(ui, "Connect", 58.0) {}
                    });
                    ui.add_space(5.0);
                }
                if let Some(error) = self.last_error.lock().unwrap().as_ref() {
                    ui.label(
                        RichText::new(error)
                            .size(11.0)
                            .color(Color32::from_rgb(210, 70, 70)),
                    );
                }
                ui.add_space(5.0);
                ui.label(
                    RichText::new(format!(
                        "Refreshed {}",
                        self.last_refresh.with_timezone(&Local).format("%H:%M")
                    ))
                    .size(10.0)
                    .color(ui.visuals().weak_text_color()),
                );
            });
    }
}

fn main() -> eframe::Result<()> {
    let mut observations = quotum_providers::antigravity_usage().unwrap_or_default();
    if let Ok(rows) = quotum_providers::codex_usage() {
        observations.extend(rows);
    }
    let observations = Arc::new(Mutex::new(observations));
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
            .with_inner_size([420.0, 620.0])
            .with_decorations(false)
            .with_always_on_top()
            .with_title("quotum"),
        ..Default::default()
    };
    eframe::run_native(
        "quotum",
        options,
        Box::new(|_| {
            Ok(Box::new(App {
                observations,
                show_rx,
                last_error,
                refreshing,
                last_refresh: Utc::now(),
                theme: Theme::System,
            }))
        }),
    )
}
