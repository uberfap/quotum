use clap::{Parser, Subcommand};
use quotum_providers::{antigravity_usage, codex_usage};

#[derive(Parser)]
#[command(
    name = "quotum",
    about = "lowercase quotum - unified AI subscription usage monitor"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    Status {
        #[arg(long)]
        json: bool,
    },
    Refresh,
    Doctor,
    Accounts,
}

fn main() {
    let cli = Cli::parse();
    match cli.command {
        Commands::Status { json } => {
            let mut rows = match antigravity_usage() {
                Ok(rows) => rows,
                Err(e) => {
                    eprintln!("quotum: Antigravity: {e}");
                    Vec::new()
                }
            };
            match codex_usage() {
                Ok(mut codex) => rows.append(&mut codex),
                Err(e) => eprintln!("quotum: ChatGPT/Codex: {e}"),
            }
            if json {
                println!("{}", serde_json::to_string_pretty(&rows).unwrap());
            } else {
                for row in rows {
                    let provider = &row.provider;
                    let remaining = row
                        .remaining_fraction
                        .map(|v| format!("{:.0}%", v * 100.0))
                        .unwrap_or_else(|| "unavailable".into());
                    println!(
                        "{provider} / {} / {}: {remaining}",
                        row.category,
                        row.window.as_deref().unwrap_or("window unavailable")
                    );
                }
            }
        }
        Commands::Refresh => {
            let antigravity = antigravity_usage();
            let codex = codex_usage();
            let mut count = 0;
            if let Ok(rows) = antigravity {
                count += rows.len();
            } else {
                eprintln!("quotum: Antigravity refresh failed");
            }
            if let Ok(rows) = codex {
                count += rows.len();
            } else {
                eprintln!("quotum: ChatGPT/Codex refresh failed");
            }
            println!("refreshed {count} quota observations");
        }
        /*
        Commands::Status { json } => match antigravity_usage() {
            Ok(rows) => {
                if json {
                    println!("{}", serde_json::to_string_pretty(&rows).unwrap());
                } else {
                    println!("Antigravity shared family allowances:");
                    for row in rows {
                        let remaining = row
                            .remaining_fraction
                            .map(|v| format!("{:.0}%", v * 100.0))
                            .unwrap_or_else(|| "unavailable".into());
                        println!(
                            "  {} / {}: {} remaining{}",
                            row.shared_pool_id.unwrap_or_default(),
                            row.category,
                            remaining,
                            row.reset_at
                                .map(|v| format!(", reset {}", v))
                                .unwrap_or_default()
                        );
                    }
                }
            }
            Err(e) => {
                eprintln!("quotum: {e}");
                std::process::exit(1);
            }
        },
        */
        Commands::Doctor => doctor(),
        Commands::Accounts => println!("Account management is not yet configured."),
    }
}

fn doctor() {
    match std::process::Command::new("agy").arg("--help").output() {
        Ok(o) if o.status.success() => println!("agy: available"),
        Ok(o) => println!("agy: returned {}", o.status),
        Err(e) => println!("agy: unavailable ({e})"),
    }
    match codex_usage() {
        Ok(rows) => println!("Codex: authenticated; {} quota observations", rows.len()),
        Err(e) => println!("Codex: unavailable ({e})"),
    }
    println!("Gemini web/mobile: not connected");
    println!("Claude Free: not connected");
}
