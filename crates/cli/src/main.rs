use clap::{Parser, Subcommand};
use quotum_core::{load_settings, round_percent};
use quotum_providers::{
    antigravity_usage, codex_usage, collect_dashboard_snapshot, detect_zen_browser,
    install_native_host, is_native_host_registered, resolve_native_host_exe,
};

#[derive(Parser)]
#[command(
    name = "quotum",
    about = "quotum — unified AI subscription usage monitor"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Display current normalized quota observations
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Refresh all connected providers
    Refresh,
    /// Diagnose provider, CLI, and Zen companion connectivity
    Doctor,
    /// List configured accounts and connection states
    Accounts,
    /// Manage the Zen Browser native messaging companion
    Companion {
        #[command(subcommand)]
        action: CompanionAction,
    },
}

#[derive(Subcommand)]
enum CompanionAction {
    /// Register the local native messaging host for Zen Browser
    Install,
    /// Print companion health and pairing token
    Status,
}

fn main() {
    let cli = Cli::parse();
    let settings = load_settings();

    match cli.command {
        Commands::Status { json } => {
            let snapshot = collect_dashboard_snapshot(&settings);
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&snapshot.observations).unwrap()
                );
            } else if snapshot.observations.is_empty() {
                println!("No verified quota observations available.");
            } else {
                for row in &snapshot.observations {
                    let label = row
                        .account_id
                        .as_deref()
                        .or(row.shared_pool_id.as_deref())
                        .unwrap_or(&row.provider);
                    let remaining = row
                        .remaining_fraction
                        .map(|v| format!("{}% remaining", round_percent(v)))
                        .unwrap_or_else(|| "unavailable".into());
                    let window = row.window.as_deref().unwrap_or(&row.category);
                    let reset = row
                        .countdown(snapshot.refreshed_at)
                        .map(|c| format!(" (resets in {c})"))
                        .unwrap_or_default();
                    println!("{label} [{window}]: {remaining}{reset}");
                }
            }
        }
        Commands::Refresh => {
            let mut count = 0usize;
            match antigravity_usage() {
                Ok(rows) => count += rows.len(),
                Err(e) => eprintln!("quotum: Antigravity refresh failed: {e}"),
            }
            match codex_usage() {
                Ok(rows) => count += rows.len(),
                Err(e) => eprintln!("quotum: ChatGPT/Codex refresh failed: {e}"),
            }
            let snapshot = collect_dashboard_snapshot(&settings);
            let companion_count = snapshot
                .observations
                .iter()
                .filter(|o| o.provider == "gemini" || o.provider == "claude-free")
                .count();
            println!(
                "refreshed {count} direct observations (+ {companion_count} cached companion observations)"
            );
        }
        Commands::Doctor => doctor(&settings),
        Commands::Accounts => {
            let snapshot = collect_dashboard_snapshot(&settings);
            for status in snapshot.statuses {
                println!(
                    "{} ({}) — {:?}: {}",
                    status.label,
                    status.account_id.as_deref().unwrap_or(&status.provider),
                    status.state,
                    status.detail
                );
            }
        }
        Commands::Companion { action } => match action {
            CompanionAction::Install => {
                let host_exe = resolve_native_host_exe().unwrap_or_else(|| {
                    std::env::current_exe()
                        .ok()
                        .and_then(|p| p.parent().map(|d| d.join("quotum-host.exe")))
                        .unwrap_or_else(|| std::path::PathBuf::from("quotum-host.exe"))
                });
                match install_native_host(&host_exe) {
                    Ok(manifest) => {
                        let token = quotum_core::get_or_create_pairing_token().unwrap_or_default();
                        println!("Native messaging host registered.");
                        println!("  Manifest: {}", manifest.display());
                        println!("  Host exe: {}", host_exe.display());
                        println!("  Pairing token: {token}");
                    }
                    Err(e) => {
                        eprintln!("quotum: failed to install native host: {e}");
                        std::process::exit(1);
                    }
                }
            }
            CompanionAction::Status => {
                let snapshot = collect_dashboard_snapshot(&settings);
                let c = snapshot.companion;
                println!(
                    "Zen Browser: {}",
                    c.zen_path.as_deref().unwrap_or("not detected")
                );
                if let Some(p) = c.zen_profile {
                    println!("Zen profile: {p}");
                }
                println!(
                    "Native host: {}",
                    if c.native_host_registered {
                        c.native_host_path.as_deref().unwrap_or("registered")
                    } else {
                        "not registered (run `quotum companion install`)"
                    }
                );
                println!(
                    "Companion: {}",
                    if c.companion_connected {
                        "connected"
                    } else {
                        "waiting for heartbeat"
                    }
                );
                println!("Pairing token: {}", c.pairing_token);
            }
        },
    }
}

fn doctor(settings: &quotum_core::AppSettings) {
    let agy_exe = quotum_providers::resolve_agy_exe();
    match std::process::Command::new(&agy_exe).arg("--help").output() {
        Ok(o) if o.status.success() => println!("agy: available ({})", agy_exe.display()),
        Ok(o) => println!("agy: returned {}", o.status),
        Err(e) => println!("agy: unavailable ({e})"),
    }
    match codex_usage() {
        Ok(rows) => println!("Codex: authenticated; {} quota observations", rows.len()),
        Err(e) => println!("Codex: unavailable ({e})"),
    }
    let (zen, profile) = detect_zen_browser();
    println!(
        "Zen Browser: {} (profile: {})",
        zen.as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "not found".into()),
        profile.as_deref().unwrap_or("unknown")
    );
    let (reg, path) = is_native_host_registered();
    println!(
        "Native messaging host: {} ({})",
        if reg { "registered" } else { "not registered" },
        path.as_deref().unwrap_or("none")
    );
    let snapshot = collect_dashboard_snapshot(settings);
    for status in snapshot
        .statuses
        .iter()
        .filter(|s| s.provider == "gemini" || s.provider == "claude-free")
    {
        println!(
            "{} [{}]: {:?} — {}",
            status.label,
            status.account_id.as_deref().unwrap_or(&status.provider),
            status.state,
            status.detail
        );
    }
}
