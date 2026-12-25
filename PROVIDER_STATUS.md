# quotum provider status

This matrix distinguishes verified behavior from implementation status. It contains no credentials or personal usage data.

| Provider | Verified local capability | Integration status |
|---|---|---|
| Antigravity | `agy usage --json` is installed and authenticated locally. Exposes shared family model groups, remaining fractions, 5-hour/weekly buckets, and exact reset timestamps. | Working CLI and desktop provider |
| ChatGPT Plus / Codex | Local `~/.codex/auth.json` OAuth credentials access `https://chatgpt.com/backend-api/wham/usage`. Decodes Plus tier, 5-hour and weekly windows, reset timestamps, and optional credit/code-review fields. | Working CLI and desktop provider |
| Gemini web/mobile | Zen Browser companion (`browser-companion/zen`) reads `BardFrontendService.CheckGeminiQuota` (`qpEbW`) per Google account (`/u/0`, `/u/1`) in the authorized browser context and forwards normalized observations via `quotum-host` native messaging. | Companion and native messaging bridge implemented; awaiting browser pairing |
| Claude Free | Native `/settings/usage` is unavailable on Free plans. The Zen Browser companion passively observes `message_limit` / `StreamTimeline` quota metadata during normal chat replies without storing conversation text or sending artificial prompts. | Companion and native messaging bridge implemented; awaiting browser pairing |

Unconnected or missing observations are never represented as zero remaining capacity.
