(() => {
  "use strict";

  const invoke = (cmd, args = {}) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const isTrayMode = new URLSearchParams(location.search).get("mode") === "tray";
  if (isTrayMode) {
    document.body.classList.add("tray-mode");
    document.getElementById("btn-open-main").style.display = "inline-flex";
    document.getElementById("btn-settings").style.display = "none";
  }

  let currentSnapshot = null;
  let currentSettings = null;
  let activeView = "dashboard"; // "dashboard" | "settings"
  let activeBanner = null;
  let refreshTimer = null;

  // Monochrome provider icons (clean geometric SVGs)
  const ICONS = {
    chatgpt: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 3a4.5 4.5 0 0 1 3.9 2.25 4.5 4.5 0 0 1 2.2 6.15 4.5 4.5 0 0 1-2.2 6.15A4.5 4.5 0 0 1 12 21a4.5 4.5 0 0 1-3.9-2.25 4.5 4.5 0 0 1-2.2-6.15 4.5 4.5 0 0 1 2.2-6.15A4.5 4.5 0 0 1 12 3z"/>
      <circle cx="12" cy="12" r="2.2"/>
    </svg>`,
    gemini: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round">
      <path d="M12 2.5C13.2 8.2 15.8 10.8 21.5 12c-5.7 1.2-8.3 3.8-9.5 9.5-1.2-5.7-3.8-8.3-9.5-9.5 5.7-1.2 8.3-3.8 9.5-9.5z"/>
    </svg>`,
    antigravity: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M5 18.5L12 4.5l7 14"/>
      <path d="M7.5 14.5c2.8-1.8 6.2-1.8 9 0"/>
    </svg>`,
    claude: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
      <line x1="12" y1="3" x2="12" y2="21"/>
      <line x1="4.2" y1="7.5" x2="19.8" y2="16.5"/>
      <line x1="19.8" y1="7.5" x2="4.2" y2="16.5"/>
    </svg>`
  };

  const THEME_ICONS = {
    system: `<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>`,
    light: `<circle cx="12" cy="12" r="4.5"/><path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>`,
    dark: `<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>`
  };

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function roundPct(fraction) {
    return Math.round(Math.max(0, Math.min(1, fraction)) * 100);
  }

  function formatCountdown(iso) {
    if (!iso) return "Reset unavailable";
    const target = new Date(iso);
    const diffMs = target - new Date();
    if (Number.isNaN(diffMs)) return "Reset unavailable";
    if (diffMs <= 0) return "Reset due";
    const mins = Math.floor(diffMs / 60000);
    const hrs = Math.floor(mins / 60);
    const days = Math.floor(hrs / 24);
    if (days > 0) return `${days}d ${hrs % 24}h`;
    if (hrs > 0) return `${hrs}h ${mins % 60}m`;
    return `${Math.max(1, mins)}m`;
  }

  function formatExactTime(iso) {
    if (!iso) return "Exact reset timestamp unavailable";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "Exact reset timestamp unavailable";
    return `Resets ${d.toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    })}`;
  }

  function formatRelativeTime(iso) {
    if (!iso) return "never";
    const d = new Date(iso);
    const secs = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (secs < 10) return "just now";
    if (secs < 60) return `${secs}s ago`;
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins}m ago`;
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  function stateLabel(state) {
    switch (state) {
      case "connected": return "Connected";
      case "disconnected": return "Disconnected";
      case "awaiting_first_observation": return "Awaiting observation";
      case "stale": return "Stale";
      case "unsupported": return "Unsupported";
      case "auth_expired": return "Auth expired";
      case "temporarily_unavailable": return "Unavailable";
      default: return state || "Unknown";
    }
  }

  function stateDotClass(state) {
    if (state === "connected") return "connected";
    if (state === "stale" || state === "awaiting_first_observation") return "stale";
    if (state === "auth_expired" || state === "temporarily_unavailable") return "error";
    return "";
  }

  function applyTheme(theme) {
    const t = theme === "light" || theme === "dark" ? theme : "system";
    if (t === "system") {
      document.documentElement.removeAttribute("data-theme");
    } else {
      document.documentElement.setAttribute("data-theme", t);
    }
    const btn = document.getElementById("btn-theme");
    const icon = document.getElementById("theme-icon");
    if (btn && icon) {
      const label = t.charAt(0).toUpperCase() + t.slice(1);
      btn.title = `Theme: ${label} (click to switch)`;
      icon.innerHTML = THEME_ICONS[t];
    }
  }

  function renderQuotaCell(obs) {
    if (!obs || obs.remaining_fraction == null) {
      return `<div class="quota-cell">
        <div class="quota-top">
          <span class="quota-pct unavailable">—</span>
          <span class="quota-reset">Unavailable</span>
        </div>
        <div class="track"><div class="fill" style="width:0%"></div></div>
      </div>`;
    }
    const pct = roundPct(obs.remaining_fraction);
    const sev = pct <= 10 ? "bad" : pct <= 30 ? "warn" : "";
    const exact = formatExactTime(obs.reset_at);
    const staleTag = obs.freshness === "stale" ? " (stale)" : "";
    const tooltip = `${pct}% remaining · ${exact}${staleTag}\nSource: ${obs.source}`;
    return `<div class="quota-cell" title="${esc(tooltip)}">
      <div class="quota-top">
        <span class="quota-pct ${sev}">${pct}%</span>
        <span class="quota-reset">${esc(formatCountdown(obs.reset_at))}</span>
      </div>
      <div class="track"><div class="fill ${sev}" style="width:${pct}%"></div></div>
    </div>`;
  }

  function renderBanner() {
    if (!activeBanner) return "";
    return `<div class="banner">
      <div class="banner-head">
        <span>${esc(activeBanner.title)}</span>
        <button class="btn" id="btn-dismiss-banner">Dismiss</button>
      </div>
      <div class="banner-body">${esc(activeBanner.message)}</div>
      ${activeBanner.pairing_token ? `<div class="token-row">
        <span class="field-sub">Pairing token:</span>
        <code class="token-code">${esc(activeBanner.pairing_token)}</code>
        <button class="btn" id="btn-copy-token">Copy token</button>
        <button class="btn" id="btn-open-ext">Extension folder</button>
      </div>` : ""}
    </div>`;
  }

  function renderDashboard() {
    const main = document.getElementById("main");
    document.getElementById("col-headers").style.display = "grid";

    if (!currentSnapshot) {
      main.innerHTML = `<div class="provider"><div class="connect-status">Loading quotas…</div></div>`;
      return;
    }

    const obs = currentSnapshot.observations || [];
    const statuses = currentSnapshot.statuses || [];
    const byProvider = (p) => obs.filter((o) => o.provider === p);
    const statusFor = (p, acctId = null) =>
      statuses.find((s) => s.provider === p && (acctId == null || s.account_id === acctId));

    let html = renderBanner();

    // 1. ChatGPT — Plus
    {
      const rows = byProvider("chatgpt-codex");
      const st = statusFor("chatgpt-codex");
      const shared = rows.filter((r) => !r.shared_pool_id || r.shared_pool_id === "chatgpt-codex:shared");
      const tier = shared[0]?.subscription_tier
        ? shared[0].subscription_tier.charAt(0).toUpperCase() + shared[0].subscription_tier.slice(1)
        : "Plus";
      const five = shared.find((r) => r.window === "5h");
      const weekly = shared.find((r) => r.window === "weekly");
      const review = rows.filter((r) => r.shared_pool_id === "chatgpt-codex:code-review");

      html += `<section class="provider">
        <div class="provider-header">
          <div class="provider-title-wrap">
            <span class="provider-icon">${ICONS.chatgpt}</span>
            <span class="provider-name">ChatGPT</span>
            <span class="provider-tier">— ${esc(tier)}</span>
          </div>
          <span class="status-pill" title="${esc(st?.detail || "")}">
            <span class="status-dot ${stateDotClass(st?.state)}"></span>${esc(stateLabel(st?.state))}
          </span>
        </div>`;

      if (shared.length > 0) {
        html += `<div class="subrow">
          <div class="subrow-head">
            <span class="subrow-name">Shared ChatGPT / Codex</span>
            <span class="subrow-note" title="ChatGPT Instant is unlimited; reasoning and Codex share metered limits">Instant unlimited</span>
          </div>
          <div class="quota-grid">${renderQuotaCell(five)}${renderQuotaCell(weekly)}</div>
        </div>`;
      } else {
        html += `<div class="connect-row">
          <span class="connect-status">${esc(st?.detail || "Codex authentication unavailable")}</span>
        </div>`;
      }

      if (review.length > 0) {
        html += `<div class="subrow">
          <div class="subrow-head"><span class="subrow-name">Codex code review</span></div>
          <div class="quota-grid">
            ${renderQuotaCell(review.find((r) => r.window === "5h"))}
            ${renderQuotaCell(review.find((r) => r.window === "weekly"))}
          </div>
        </div>`;
      }
      html += `</section>`;
    }

    // 2. Gemini — Google AI Pro (Multi-account)
    {
      const geminiAccounts = currentSettings?.gemini_accounts || [
        { auth_index: 0, label: "Account 1" },
        { auth_index: 1, label: "Account 2" }
      ];
      const geminiStatuses = statuses.filter((s) => s.provider === "gemini");
      const anyConnected = geminiStatuses.some((s) => s.state === "connected");
      const anyStale = geminiStatuses.some((s) => s.state === "stale");
      const overallState = anyConnected ? "connected" : anyStale ? "stale" : (geminiStatuses[0]?.state || "disconnected");

      html += `<section class="provider">
        <div class="provider-header">
          <div class="provider-title-wrap">
            <span class="provider-icon">${ICONS.gemini}</span>
            <span class="provider-name">Gemini</span>
            <span class="provider-tier">— Google AI Pro</span>
          </div>
          <span class="status-pill">
            <span class="status-dot ${stateDotClass(overallState)}"></span>${esc(stateLabel(overallState))}
          </span>
        </div>`;

      for (const acct of geminiAccounts) {
        const acctId = `google:u/${acct.auth_index}`;
        const acctRows = obs.filter((o) => o.provider === "gemini" && o.account_id === acctId);
        const st = statusFor("gemini", acctId);
        const hint = acctRows[0]?.notes || acct.account_hint || `/u/${acct.auth_index}`;

        if (acctRows.length > 0) {
          const five = acctRows.find((r) => r.window === "5h");
          const weekly = acctRows.find((r) => r.window === "weekly");
          html += `<div class="subrow">
            <div class="subrow-head">
              <span class="subrow-name">${esc(acct.label)}</span>
              <span class="subrow-note" title="${esc(st?.detail || "")}">${esc(hint)} · ${esc(formatRelativeTime(st?.last_observed_at))}</span>
            </div>
            <div class="quota-grid">${renderQuotaCell(five)}${renderQuotaCell(weekly)}</div>
          </div>`;
        } else {
          html += `<div class="subrow">
            <div class="connect-row">
              <div class="connect-info">
                <div class="subrow-name">${esc(acct.label)} <span class="subrow-note">(/u/${acct.auth_index})</span></div>
                <div class="connect-status" title="${esc(st?.detail || "")}">${esc(st?.detail || "Not connected")}</div>
              </div>
              <button class="btn" data-connect="gemini" data-account="${acct.auth_index}">Connect</button>
            </div>
          </div>`;
        }
      }
      html += `</section>`;
    }

    // 3. Antigravity — Shared family allowance (ONE heading, nested model groups!)
    {
      const rows = byProvider("antigravity");
      const st = statusFor("antigravity");
      const groups = new Map();
      for (const r of rows) {
        const key = r.shared_pool_id || "antigravity:Default";
        if (!groups.has(key)) {
          groups.set(key, {
            name: key.replace(/^antigravity:/, ""),
            models: r.applicable_models || [],
            five: null,
            weekly: null
          });
        }
        const g = groups.get(key);
        if (r.window === "5h") g.five = r;
        if (r.window === "weekly") g.weekly = r;
      }

      html += `<section class="provider">
        <div class="provider-header">
          <div class="provider-title-wrap">
            <span class="provider-icon">${ICONS.antigravity}</span>
            <span class="provider-name">Antigravity</span>
            <span class="provider-tier">— Shared family allowance</span>
          </div>
          <span class="status-pill" title="${esc(st?.detail || "")}">
            <span class="status-dot ${stateDotClass(st?.state)}"></span>${esc(stateLabel(st?.state))}
          </span>
        </div>`;

      if (groups.size > 0) {
        for (const g of groups.values()) {
          const modelsText = g.models.length ? g.models.join(", ") : "";
          html += `<div class="subrow">
            <div class="subrow-head">
              <span class="subrow-name" title="${esc(modelsText)}">${esc(g.name)}</span>
              ${modelsText ? `<span class="subrow-note" title="${esc(modelsText)}">${esc(g.models.length)} models</span>` : ""}
            </div>
            <div class="quota-grid">${renderQuotaCell(g.five)}${renderQuotaCell(g.weekly)}</div>
          </div>`;
        }
      } else {
        html += `<div class="connect-row">
          <span class="connect-status">${esc(st?.detail || "agy usage unavailable")}</span>
        </div>`;
      }
      html += `</section>`;
    }

    // 4. Claude — Free
    {
      const rows = byProvider("claude-free");
      const st = statusFor("claude-free");
      html += `<section class="provider">
        <div class="provider-header">
          <div class="provider-title-wrap">
            <span class="provider-icon">${ICONS.claude}</span>
            <span class="provider-name">Claude</span>
            <span class="provider-tier">— Free</span>
          </div>
          <span class="status-pill" title="${esc(st?.detail || "")}">
            <span class="status-dot ${stateDotClass(st?.state)}"></span>${esc(stateLabel(st?.state))}
          </span>
        </div>`;

      if (rows.length > 0) {
        const five = rows.find((r) => r.window === "5h");
        const weekly = rows.find((r) => r.window === "weekly");
        html += `<div class="subrow">
          <div class="subrow-head">
            <span class="subrow-name">Native chat allowance</span>
            <span class="subrow-note">Observed ${esc(formatRelativeTime(st?.last_observed_at))}</span>
          </div>
          <div class="quota-grid">${renderQuotaCell(five)}${renderQuotaCell(weekly)}</div>
        </div>`;
      } else {
        const showConnect = st?.state !== "awaiting_first_observation";
        html += `<div class="subrow">
          <div class="connect-row">
            <div class="connect-info">
              <div class="connect-status" title="${esc(st?.detail || "")}">${esc(st?.detail || "Not connected")}</div>
            </div>
            ${showConnect ? `<button class="btn" data-connect="claude" data-account="0">Connect</button>` : ""}
          </div>
        </div>`;
      }
      html += `</section>`;
    }

    main.innerHTML = html;
    bindDashboardEvents();
  }

  function renderSettings() {
    const main = document.getElementById("main");
    document.getElementById("col-headers").style.display = "none";
    const s = currentSettings || {
      theme: "system",
      refresh_interval_secs: 300,
      launch_at_startup: false,
      stale_after_minutes: 30,
      gemini_accounts: [
        { auth_index: 0, label: "Account 1" },
        { auth_index: 1, label: "Account 2" }
      ]
    };
    const c = currentSnapshot?.companion || {};

    main.innerHTML = `<div class="settings-view">
      <div class="settings-group">
        <div class="settings-title">General</div>
        <div class="field-row">
          <div>
            <div class="field-label">Appearance</div>
            <div class="field-sub">Follow Windows or force monochrome light/dark</div>
          </div>
          <select id="set-theme">
            <option value="system" ${s.theme === "system" ? "selected" : ""}>System</option>
            <option value="light" ${s.theme === "light" ? "selected" : ""}>Light</option>
            <option value="dark" ${s.theme === "dark" ? "selected" : ""}>Dark</option>
          </select>
        </div>
        <div class="field-row">
          <div>
            <div class="field-label">Refresh interval</div>
            <div class="field-sub">Automatic background polling cadence</div>
          </div>
          <select id="set-interval">
            <option value="60" ${s.refresh_interval_secs === 60 ? "selected" : ""}>Every 1 min</option>
            <option value="300" ${s.refresh_interval_secs === 300 ? "selected" : ""}>Every 5 min</option>
            <option value="900" ${s.refresh_interval_secs === 900 ? "selected" : ""}>Every 15 min</option>
            <option value="1800" ${s.refresh_interval_secs === 1800 ? "selected" : ""}>Every 30 min</option>
            <option value="0" ${s.refresh_interval_secs === 0 ? "selected" : ""}>Manual only</option>
          </select>
        </div>
        <div class="field-row">
          <div>
            <div class="field-label">Start with Windows</div>
            <div class="field-sub">Launch quotum automatically when you sign in</div>
          </div>
          <input type="checkbox" id="set-startup" ${s.launch_at_startup ? "checked" : ""}>
        </div>
      </div>

      <div class="settings-group">
        <div class="settings-title">Gemini Accounts (Google AI Pro)</div>
        ${(s.gemini_accounts || []).map((a, i) => `
          <div class="field-row">
            <span class="field-label">Google /u/${a.auth_index}</span>
            <input type="text" data-acct-idx="${i}" value="${esc(a.label)}" maxlength="32">
          </div>
        `).join("")}
      </div>

      <div class="settings-group">
        <div class="settings-title">Zen Browser Companion</div>
        <div class="field-row">
          <div>
            <div class="field-label">Zen Browser</div>
            <div class="field-sub">${esc(c.zen_path || "Not detected")}${c.zen_profile ? ` · ${esc(c.zen_profile)}` : ""}</div>
          </div>
          <span class="status-pill"><span class="status-dot ${c.zen_detected ? "connected" : ""}"></span>${c.zen_detected ? "Detected" : "Missing"}</span>
        </div>
        <div class="field-row">
          <div>
            <div class="field-label">Native messaging host</div>
            <div class="field-sub">${esc(c.native_host_registered ? "Registered in HKCU\\Software\\Mozilla\\NativeMessagingHosts" : "Not registered yet")}</div>
          </div>
          <button class="btn" id="btn-install-host">${c.native_host_registered ? "Re-register" : "Register"}</button>
        </div>
        <div class="field-row">
          <div>
            <div class="field-label">Companion status</div>
            <div class="field-sub">${c.companion_connected ? `Last heartbeat ${formatRelativeTime(c.last_heartbeat_at)}` : "Load browser-companion/zen in Zen about:debugging"}</div>
          </div>
          <button class="btn" id="btn-open-ext-settings">Open folder</button>
        </div>
        <div class="field-row">
          <div>
            <div class="field-label">Pairing token</div>
            <div class="field-sub">Paste into the quotum companion popup in Zen</div>
          </div>
          <div class="token-row">
            <code class="token-code">${esc(c.pairing_token || "—")}</code>
            <button class="btn" id="btn-copy-token-settings">Copy</button>
          </div>
        </div>
      </div>

      <div class="field-row" style="margin-top:12px">
        <span class="field-sub" id="settings-msg"></span>
        <div style="display:flex;gap:6px">
          <button class="btn" id="btn-cancel-settings">Back</button>
          <button class="btn btn-primary" id="btn-save-settings">Save</button>
        </div>
      </div>
    </div>`;

    document.getElementById("btn-cancel-settings").onclick = () => {
      activeView = "dashboard";
      document.getElementById("btn-settings").classList.remove("active");
      renderDashboard();
    };

    document.getElementById("btn-save-settings").onclick = async () => {
      const next = structuredClone(s);
      next.theme = document.getElementById("set-theme").value;
      next.refresh_interval_secs = Number(document.getElementById("set-interval").value);
      next.launch_at_startup = document.getElementById("set-startup").checked;
      document.querySelectorAll("[data-acct-idx]").forEach((inp) => {
        const idx = Number(inp.dataset.acctIdx);
        if (next.gemini_accounts[idx]) {
          next.gemini_accounts[idx].label = inp.value.trim() || `Account ${idx + 1}`;
        }
      });
      try {
        currentSettings = await invoke("save_settings", { settings: next });
        applyTheme(currentSettings.theme);
        scheduleRefresh();
        activeView = "dashboard";
        document.getElementById("btn-settings").classList.remove("active");
        renderDashboard();
      } catch (e) {
        document.getElementById("settings-msg").textContent = String(e);
      }
    };

    document.getElementById("btn-install-host").onclick = async () => {
      try {
        const msg = await invoke("install_native_host");
        document.getElementById("settings-msg").textContent = msg;
        await refresh();
        if (activeView === "settings") renderSettings();
      } catch (e) {
        document.getElementById("settings-msg").textContent = String(e);
      }
    };

    document.getElementById("btn-open-ext-settings").onclick = () => {
      invoke("open_companion_folder").catch(() => {});
    };

    document.getElementById("btn-copy-token-settings").onclick = async () => {
      if (c.pairing_token) {
        await navigator.clipboard.writeText(c.pairing_token).catch(() => {});
        document.getElementById("settings-msg").textContent = "Pairing token copied.";
      }
    };
  }

  function bindDashboardEvents() {
    document.querySelectorAll("[data-connect]").forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        const provider = btn.dataset.connect;
        const accountIndex = Number(btn.dataset.account || "0");
        try {
          const res = await invoke("connect_provider", {
            provider,
            accountIndex
          });
          activeBanner = {
            title: provider === "gemini" ? `Connect Gemini Account ${accountIndex + 1}` : "Connect Claude Free",
            message: res.message,
            pairing_token: res.pairing_token
          };
          renderDashboard();
        } catch (e) {
          activeBanner = {
            title: "Connection error",
            message: String(e),
            pairing_token: null
          };
          renderDashboard();
        }
      };
    });

    const dismiss = document.getElementById("btn-dismiss-banner");
    if (dismiss) {
      dismiss.onclick = () => {
        activeBanner = null;
        renderDashboard();
      };
    }

    const copyBtn = document.getElementById("btn-copy-token");
    if (copyBtn && activeBanner?.pairing_token) {
      copyBtn.onclick = async () => {
        await navigator.clipboard.writeText(activeBanner.pairing_token).catch(() => {});
        copyBtn.textContent = "Copied";
      };
    }

    const openExt = document.getElementById("btn-open-ext");
    if (openExt) {
      openExt.onclick = () => invoke("open_companion_folder").catch(() => {});
    }
  }

  function updateFooter() {
    const upd = document.getElementById("footer-updated");
    const right = document.getElementById("footer-right");
    const meta = document.getElementById("header-meta");
    if (!currentSnapshot) return;

    const refreshed = new Date(currentSnapshot.refreshed_at);
    const timeStr = refreshed.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const hasStale = (currentSnapshot.observations || []).some((o) => o.freshness === "stale");

    upd.innerHTML = hasStale
      ? `Updated ${esc(timeStr)} · <span class="footer-stale">Stale data present</span>`
      : `Updated ${esc(timeStr)}`;

    const interval = currentSettings?.refresh_interval_secs ?? 300;
    right.textContent = interval > 0 ? `Auto ${Math.round(interval / 60)}m` : "Manual";
    if (meta) {
      meta.textContent = currentSnapshot.companion?.companion_connected ? "· Zen linked" : "";
    }
  }

  async function refresh() {
    const btn = document.getElementById("btn-refresh");
    btn.classList.add("spinning");
    try {
      currentSnapshot = await invoke("get_snapshot");
      updateFooter();
      if (activeView === "dashboard") {
        renderDashboard();
      }
    } catch (e) {
      document.getElementById("footer-updated").textContent = `Refresh error: ${e}`;
    } finally {
      btn.classList.remove("spinning");
    }
  }

  function scheduleRefresh() {
    if (refreshTimer) clearInterval(refreshTimer);
    const secs = currentSettings?.refresh_interval_secs ?? 300;
    if (secs > 0) {
      refreshTimer = setInterval(refresh, secs * 1000);
    }
  }

  // Toolbar button wiring
  document.getElementById("btn-refresh").onclick = refresh;

  document.getElementById("btn-theme").onclick = async () => {
    const order = ["system", "light", "dark"];
    const cur = currentSettings?.theme || "system";
    const next = order[(order.indexOf(cur) + 1) % order.length];
    applyTheme(next);
    if (currentSettings) {
      currentSettings.theme = next;
      await invoke("save_settings", { settings: currentSettings }).catch(() => {});
    }
  };

  document.getElementById("btn-settings").onclick = () => {
    const btn = document.getElementById("btn-settings");
    if (activeView === "settings") {
      activeView = "dashboard";
      btn.classList.remove("active");
      renderDashboard();
    } else {
      activeView = "settings";
      btn.classList.add("active");
      renderSettings();
    }
  };

  document.getElementById("btn-open-main").onclick = () => {
    invoke("open_main_window").catch(() => {});
  };

  // Initial load
  (async () => {
    try {
      currentSettings = await invoke("get_settings");
      applyTheme(currentSettings.theme);
      scheduleRefresh();
    } catch (_) {
      applyTheme("system");
    }
    await refresh();
  })();
})();
