# lowercase quotum provider status

This matrix distinguishes verified behavior from implementation status. It contains no credentials or personal usage data.

| Provider | Verified local capability | Integration status |
|---|---|---|
| Antigravity | `agy usage --json` is installed and authenticated in this environment. Provider JSON exposes shared model groups, remaining fractions, 5-hour/weekly buckets and reset timestamps. | Working CLI and desktop provider |
| ChatGPT Plus / Codex | Codex is installed as a Microsoft Store/AppX application and has WindowsApps command runners. A conventional `codex` executable is not on `PATH`; the desktop's internal command protocol has not yet been authorized or mapped to a supported usage interface. | Not connected |
| Gemini web/mobile | Public reference implementations document `BardFrontendService.CheckGeminiQuota`/`qpEbW` usage RPCs. An authenticated Firefox/Google browser flow has not been authorized or tested here. | Not connected |
| Claude Free | The current Claude Monitor reference explains that Free usage may be derived from authenticated chat replies when the usage endpoint is empty. No authorized Firefox companion or reply-derived test has been performed here. | Not connected |

Unverified providers are shown as "Not connected" in the desktop and must not be treated as unavailable or zero usage.
