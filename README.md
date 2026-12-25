# quotum

Unified AI subscription usage monitor for Windows.

`quotum` is a local-only desktop, system tray, and CLI utility that aggregates remaining capacity and reset windows across AI providers, accounts, and shared family quota pools without opening multiple websites.

## Supported providers

- **ChatGPT — Plus / Codex**: Direct local OAuth (`~/.codex/auth.json` → `wham/usage`) tracking shared 5-hour and weekly metered allowances.
- **Antigravity**: Direct CLI integration (`agy usage --json`) tracking shared family model groups (`Gemini Models`, `Claude and GPT models`, and any additionally discovered groups) without duplicating shared pools.
- **Gemini — Google AI Pro (multi-account)**: Independent per-account web/mobile quotas (`/u/0`, `/u/1`, ...) via the local Zen Browser companion (`browser-companion/zen`) and native messaging host (`quotum-host`).
- **Claude — Free**: Passive quota metadata observation during normal Claude chat replies via the Zen Browser companion (no artificial prompts, no conversation retention).

## CLI

```powershell
cargo run -p quotum -- status
cargo run -p quotum -- status --json
cargo run -p quotum -- refresh
cargo run -p quotum -- doctor
cargo run -p quotum -- accounts
cargo run -p quotum -- companion install
cargo run -p quotum -- companion status
```

## Desktop application

Built with Tauri 2 and the shared Rust backend (`src-tauri`, `dist/`):

```powershell
cargo build --workspace --release
.\target\release\quotum-desktop.exe
```

## Zen Browser companion

See [`browser-companion/zen/README.md`](browser-companion/zen/README.md) for temporary (`about:debugging`) and permanent signed installation instructions in Zen Browser.
