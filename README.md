# quotum

Unified AI subscription usage monitor for Windows.

`quotum` is a local-only Windows desktop, system tray, and CLI utility written in Rust and Tauri 2. It aggregates remaining capacity, reset countdowns, and quota pool states across multiple AI providers, arbitrary accounts, and shared family allowances in a compact monochrome interface—without opening multiple websites, exporting credentials, or sending artificial usage-generating prompts.

![quotum desktop interface](docs/quotum-v2-desktop.png)

## Features

- **Generalized multi-account support** — Add, rename, reorder, enable/disable, and reconnect arbitrary accounts for every supported provider, with stable account identifiers persisted across restarts and updates.
- **Shared quota pool deduplication** — Represents independent per-account allowances alongside shared family or organization pools (such as Google AI Pro family Antigravity allowances) without duplicating shared limits.
- **OpenAI Dot daily allowance tracking** — Tracks Dot's standalone daily work allowance underneath its associated ChatGPT account via passive observation on `chatgpt.com/dots`, manual reset-time fallback without fabricated percentages, and optional Windows toast notifications on reset.
- **Native Windows desktop & system tray** — Native movable/resizable window, DPI-aware scaling, compact left-click tray popup, single-instance enforcement, remembered monitor-safe geometry, light/dark/system theme toggle, and optional minimized startup with Windows.
- **Unified Zen Browser companion (`browser-companion/zen`)** — Firefox/Gecko-compatible WebExtension communicating over local Windows Native Messaging (`quotum-host.exe`) with explicit token pairing, multi-account container isolation, zero cookie export, and zero conversation retention.
- **Local-only privacy** — No telemetry, no external backend, no paid developer APIs, and no artificial prompts.

## Supported Providers

| Provider | Data Source | Quota Model |
|---|---|---|
| **ChatGPT — Plus / Codex** | Local Codex OAuth (`~/.codex/auth.json` → `wham/usage`) | Shared 5-hour & weekly metered allowances (Instant unlimited), optional code-review & credit fields |
| **OpenAI Dot** | Passive Zen companion on `chatgpt.com/dots` + manual reset fallback | Independent daily work allowance & reset countdown nested under its ChatGPT account |
| **Gemini — Google AI Pro** | Zen companion (`CheckGeminiQuota` / `UsagePageQuery` / `/usage` fallback) | Independent 5-hour & weekly web/mobile allowances per Google account (`/u/0`, `/u/1`, ...) |
| **Antigravity** | `agy usage --json` | Deduplicated shared family model groups (`Gemini Models`, `Claude and GPT models`, and discovered groups) |
| **Claude — Free** | Passive Zen companion (`message_limit` SSE & `StreamTimeline` frames) | Independent 5-hour & weekly native chat allowances across multiple accounts/containers |

## Architecture

- `crates/core` — Normalized quota model (`QuotaObservation`, `AccountConfig`, `ConnectionState`, `DotStatus`), consistent percentage rounding, freshness evaluation, and atomic local persistence (`%APPDATA%\quotum\`).
- `crates/providers` — Provider adapters (`antigravity`, `chatgpt-codex`, companion aggregation), Zen Browser detection, and Windows native messaging / startup registration.
- `crates/cli` — `quotum` CLI (`status`, `refresh`, `doctor`, `accounts`, `companion`) and `quotum-host` native messaging stdio host.
- `src-tauri` + `dist/` — Tauri 2 desktop application, system tray popup, single-instance guard, and monochrome HTML/CSS/JS frontend.
- `browser-companion/zen` — Unified Manifest V2 WebExtension for Zen Browser / Firefox (`quotum-companion@uberfap`).

## Building & Installation

### Prerequisites

- Windows 10/11 (x64)
- Rust toolchain (`1.92+`, edition `2024`)
- Node.js (`20+`) for `@tauri-apps/cli`

### CLI Usage

```powershell
cargo run -p quotum -- status
cargo run -p quotum -- status --json
cargo run -p quotum -- refresh
cargo run -p quotum -- doctor
cargo run -p quotum -- accounts
cargo run -p quotum -- companion install
cargo run -p quotum -- companion status
```

### Build Windows Installer (NSIS, per-user)

```powershell
.\scripts\build-installer.ps1
```

This packages the Zen Browser companion `.xpi`, builds `quotum-host.exe` and `quotum-desktop.exe`, and produces the per-user Windows installer at:

```text
target\release\bundle\nsis\quotum_0.1.0_x64-setup.exe
```

### Zen Browser Companion

See [`browser-companion/zen/README.md`](browser-companion/zen/README.md) for temporary loading (`about:debugging`) and permanent Mozilla AMO unlisted signing (`web-ext sign --channel unlisted`) instructions.

## Validation

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --workspace --release
```

## License

MIT — see [`LICENSE`](LICENSE).
