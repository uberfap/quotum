# quotum companion for Zen Browser

Unified Firefox/Zen WebExtension (Manifest V2, Gecko ID `quotum-companion@uberfap`) that observes Gemini (multi-account `/u/0`, `/u/1`, ...) and Claude Free quota metadata and forwards normalized observations to the local `quotum` native messaging host (`com.uberfap.quotum`).

## Privacy & Scope

- **Minimal permissions**: `nativeMessaging`, `storage`, `alarms`, `https://gemini.google.com/*`, and `https://claude.ai/*`.
- **No chat content**: Claude reply streams skip compressed Connect/protobuf frames unread and only scan uncompressed metadata frames or `message_limit` SSE events for `5h` / `7d` usage windows.
- **No artificial prompts**: The extension never sends prompts to Claude. Host-initiated `refresh_request` messages only refresh open Gemini tabs.
- **No cookie export**: Gemini quota checks run inside the authenticated Gemini tab using `BardFrontendService.CheckGeminiQuota` (`qpEbW`) with `credentials: "include"` and optional `/usage` DOM fallback.

## Temporary Installation (Development / Testing)

1. Open Zen Browser and navigate to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...**.
3. Select `browser-companion/zen/manifest.json`.
4. Open the **quotum** toolbar popup to verify native host connection status and complete the pairing handshake if required.

> Temporary add-ons are unloaded when Zen Browser restarts.

## Permanent Installation in Zen Browser (AMO Unlisted Signing)

Standard Zen Browser release builds require extensions to be signed by Mozilla (`xpinstall.signatures.required = true`). You can sign this extension privately via Mozilla Add-ons (AMO) **unlisted self-distribution** without publishing it to the public store:

1. Create or sign in to a Mozilla Add-ons developer account at `https://addons.mozilla.org/developers/` and generate an API key (`JWT issuer`) and API secret (`JWT secret`) under **Tools -> Manage API Keys**.
2. Install `web-ext`:
   ```bash
   npm install --global web-ext
   ```
3. From `browser-companion/zen/`, sign the extension as an unlisted package:
   ```bash
   web-ext sign \
     --channel=unlisted \
     --api-key="$AMO_JWT_ISSUER" \
     --api-secret="$AMO_JWT_SECRET" \
     --artifacts-dir=./web-ext-artifacts
   ```
4. Once AMO signs the package (typically 1–5 minutes), `web-ext` downloads the signed `.xpi` into `./web-ext-artifacts/`.
5. Install the signed `.xpi` permanently in Zen Browser:
   - Open `about:addons` -> click the gear icon -> **Install Add-on From File...** -> select the signed `.xpi` (or drag-and-drop the `.xpi` onto a Zen window).

> Keep `browser_specific_settings.gecko.id` (`quotum-companion@uberfap`) unchanged and bump `version` in `manifest.json` before each new `web-ext sign` release.
