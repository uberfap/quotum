# lowercase quotum

lowercase quotum is a Windows-first, local-only AI subscription usage monitor.

The 0.1 provider engine and CLI currently support the authenticated Antigravity CLI.

## CLI

```powershell
cargo run -p quotum -- status
cargo run -p quotum -- status --json
cargo run -p quotum -- refresh
cargo run -p quotum -- doctor
```

`agy usage --json` is the verified Antigravity source. Observations preserve provider-reported model groups and do not invent missing categories or reset times.

ChatGPT/Codex, Gemini web/mobile, native Claude, secure persistence and the desktop application are implemented incrementally as authenticated provider interfaces are verified.
