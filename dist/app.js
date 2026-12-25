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
  let editingDotAccountId = null;
  let refreshTimer = null;
  const notifiedDotResets = new Set();

  const PROVIDERS = [
    { id: "chatgpt-codex", name: "ChatGPT", defaultTier: "Plus", icon: "chatgpt" },
    { id: "gemini", name: "Gemini", defaultTier: "Google AI Pro", icon: "gemini" },
    { id: "antigravity", name: "Antigravity", defaultTier: "Shared family", icon: "antigravity" },
    { id: "claude-free", name: "Claude", defaultTier: "Free", icon: "claude" }
  ];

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

  const CHEVRON_SVG = `<svg class="provider-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 6 8 10 12 6"/></svg>`;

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

  function toLocalInputValue(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function stateLabel(state) {
    switch (state) {
      case "connected": return "Connected";
      case "disconnected": return "Disconnected";
      case "awaiting_first_observation": return "Awaiting observation";
      case "exhausted": return "Exhausted";
      case "stale": return "Stale";
      case "unsupported": return "Unsupported";
      case "auth_expired": return "Auth expired";
      case "temporarily_unavailable": return "Unavailable";
      case "reset_only": return "Reset info only";
      default: return state || "Unknown";
    }
  }

  function stateDotClass(state) {
    if (state === "connected") return "connected";
    if (state === "stale" || state === "awaiting_first_observation") return "stale";
    if (state === "exhausted" || state === "auth_expired" || state === "temporarily_unavailable") return "error";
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

  function renderDotBlock(acct, dot) {
    if (!dot) return "";
    const isEditing = editingDotAccountId === acct.id;
    const hasPct = dot.remaining_fraction != null;
    const hasReset = Boolean(dot.reset_at);
    const resetMs = hasReset ? new Date(dot.reset_at).getTime() : null;
    const resetActive = resetMs !== null && resetMs > Date.now();
    const labelSuffix = dot.is_manual ? "Manual reset" : stateLabel(dot.state);

    let bodyHtml = "";
    if (hasPct) {
      const pct = roundPct(dot.remaining_fraction);
      const sev = pct <= 10 ? "bad" : pct <= 30 ? "warn" : "";
      bodyHtml = `<div class="quota-top" style="margin-top:4px" title="${esc(formatExactTime(dot.reset_at))}">
        <span class="quota-pct ${sev}">${pct}%</span>
        <span class="quota-reset">${esc(formatCountdown(dot.reset_at))}</span>
      </div>
      <div class="track"><div class="fill ${sev}" style="width:${pct}%"></div></div>`;
    } else if (hasReset) {
      // Reset-only display: countdown without a fabricated percentage bar
      bodyHtml = `<div class="dot-countdown ${dot.exhausted ? "exhausted" : ""}" title="${esc(formatExactTime(dot.reset_at))}">
        ${resetActive ? `Resets in ${esc(formatCountdown(dot.reset_at))}` : "Available again (reset elapsed)"}
      </div>`;
    } else {
      bodyHtml = `<div class="connect-status" style="margin-top:2px" title="${esc(dot.detail)}">${esc(dot.detail)}</div>`;
    }

    const formHtml = isEditing ? `<div class="dot-manual-form">
      <input type="datetime-local" id="dot-reset-input" value="${esc(toLocalInputValue(acct.dot_manual_reset_at || dot.reset_at))}">
      <button class="btn btn-xs btn-primary" data-dot-save="${esc(acct.id)}">Save</button>
      <button class="btn btn-xs" data-dot-clear="${esc(acct.id)}">Clear</button>
      <button class="btn btn-xs" data-dot-cancel>Cancel</button>
    </div>` : "";

    return `<div class="dot-subrow">
      <div class="dot-head">
        <span class="dot-title">Dot · Daily allowance</span>
        <div class="dot-meta">
          <span class="status-pill"><span class="status-dot ${stateDotClass(dot.state)}"></span>${esc(labelSuffix)}</span>
          <button class="btn btn-xs" data-dot-edit="${esc(acct.id)}" title="Set or clear manual Dot reset time">Reset</button>
          <button class="btn btn-xs" data-connect="chatgpt-dot" data-ext="dots" title="Open chatgpt.com/dots in Zen">Open</button>
        </div>
      </div>
      ${bodyHtml}
      ${formHtml}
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

  function aggregateProviderState(statuses) {
    if (!statuses.length) return "disconnected";
    if (statuses.some((s) => s.state === "connected")) return "connected";
    if (statuses.some((s) => s.state === "exhausted")) return "exhausted";
    if (statuses.some((s) => s.state === "stale")) return "stale";
    if (statuses.some((s) => s.state === "awaiting_first_observation")) return "awaiting_first_observation";
    if (statuses.some((s) => s.state === "reset_only")) return "reset_only";
    return statuses[0].state || "disconnected";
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
    const dotStatuses = currentSnapshot.dot_statuses || [];
    const accounts = (currentSettings?.accounts || []).filter((a) => a.enabled);
    const collapsed = new Set(currentSettings?.collapsed_providers || []);

    let html = renderBanner();

    for (const prov of PROVIDERS) {
      const provAccounts = accounts
        .filter((a) => a.provider === prov.id)
        .sort((a, b) => (a.order || 0) - (b.order || 0));
      const provStatuses = statuses.filter((s) => s.provider === prov.id);
      if (provAccounts.length === 0 && provStatuses.length === 0) continue;

      const overallState = aggregateProviderState(provStatuses);
      const tier = provStatuses.find((s) => s.subscription_tier)?.subscription_tier || prov.defaultTier;
      const tierLabel = tier ? tier.charAt(0).toUpperCase() + tier.slice(1) : "";
      const isCollapsed = collapsed.has(prov.id);

      html += `<section class="provider ${isCollapsed ? "collapsed" : ""}" data-provider="${prov.id}">
        <div class="provider-header">
          <div class="provider-title-wrap" data-toggle-collapse="${prov.id}">
            ${CHEVRON_SVG}
            <span class="provider-icon">${ICONS[prov.icon]}</span>
            <span class="provider-name">${esc(prov.name)}</span>
            ${tierLabel ? `<span class="provider-tier">— ${esc(tierLabel)}</span>` : ""}
          </div>
          <div class="provider-right">
            <span class="status-pill">
              <span class="status-dot ${stateDotClass(overallState)}"></span>${esc(stateLabel(overallState))}
            </span>
            ${!isTrayMode ? `<button class="provider-manage-btn" data-manage-provider="${prov.id}" title="Manage ${esc(prov.name)} accounts">+</button>` : ""}
          </div>
        </div>
        <div class="provider-body">`;

      if (prov.id === "antigravity") {
        // Deduplicated shared pools grouped by pool/model group
        const rows = obs.filter((o) => o.provider === "antigravity");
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
        if (groups.size > 0) {
          for (const g of groups.values()) {
            const modelsText = g.models.length ? g.models.join(", ") : "";
            html += `<div class="subrow">
              <div class="subrow-head">
                <span class="subrow-name" title="${esc(modelsText)}">${esc(g.name)}</span>
                ${modelsText ? `<span class="subrow-note" title="${esc(modelsText)}">${g.models.length} models</span>` : ""}
              </div>
              <div class="quota-grid">${renderQuotaCell(g.five)}${renderQuotaCell(g.weekly)}</div>
            </div>`;
          }
        } else {
          const st = provStatuses[0];
          html += `<div class="subrow"><div class="connect-status">${esc(st?.detail || "agy usage unavailable")}</div></div>`;
        }
      } else {
        // Dynamic per-account rows for ChatGPT, Gemini, Claude
        for (const acct of provAccounts) {
          const st = provStatuses.find((s) => s.account_id === acct.id);
          const acctObs = obs.filter((o) => o.provider === prov.id && o.account_id === acct.id);
          const emailNote = acct.show_email && (st?.email_hint || acct.email_hint)
            ? (st?.email_hint || acct.email_hint)
            : "";

          if (acctObs.length > 0) {
            const primary = acctObs.filter((r) => !r.shared_pool_id || r.shared_pool_id !== "chatgpt-codex:code-review");
            const five = primary.find((r) => r.window === "5h");
            const weekly = primary.find((r) => r.window === "weekly");
            const rightNote = prov.id === "chatgpt-codex"
              ? (emailNote ? `${emailNote} · Instant unlimited` : "Instant unlimited")
              : (emailNote ? `${emailNote} · ${formatRelativeTime(st?.last_observed_at)}` : formatRelativeTime(st?.last_observed_at));

            html += `<div class="subrow">
              <div class="subrow-head">
                <span class="subrow-name">${esc(acct.label)}</span>
                <span class="subrow-note" title="${esc(st?.detail || "")}">${esc(rightNote)}</span>
              </div>
              <div class="quota-grid">${renderQuotaCell(five)}${renderQuotaCell(weekly)}</div>
              ${prov.id === "chatgpt-codex" && acct.dot_enabled
                ? renderDotBlock(acct, dotStatuses.find((d) => d.account_id === acct.id))
                : ""}
            </div>`;
          } else {
            const needsConnect = st?.state === "disconnected" || st?.state === "auth_expired";
            const metaText = emailNote ? `${acct.label} (${emailNote})` : acct.label;
            html += `<div class="subrow">
              <div class="connect-row">
                <div class="connect-info">
                  <div class="subrow-name">${esc(metaText)}</div>
                  <div class="connect-status" title="${esc(st?.detail || "")}">${esc(st?.detail || stateLabel(st?.state))}</div>
                </div>
                ${needsConnect ? `<button class="btn" data-connect="${esc(prov.id)}" data-ext="${esc(acct.external_id || "")}">Connect</button>` : ""}
              </div>
              ${prov.id === "chatgpt-codex" && acct.dot_enabled
                ? renderDotBlock(acct, dotStatuses.find((d) => d.account_id === acct.id))
                : ""}
            </div>`;
          }
        }
      }

      html += `</div></section>`;
    }

    main.innerHTML = html;
    bindDashboardEvents();
  }

  function renderSettings(focusProvider = null) {
    const main = document.getElementById("main");
    document.getElementById("col-headers").style.display = "none";
    const s = currentSettings;
    const c = currentSnapshot?.companion || {};

    const renderProviderAccounts = (prov) => {
      const list = (s.accounts || [])
        .map((a, globalIdx) => ({ a, globalIdx }))
        .filter((x) => x.a.provider === prov.id)
        .sort((x, y) => (x.a.order || 0) - (y.a.order || 0));

      return `<div class="settings-group" id="sec-${prov.id}">
        <div class="field-row" style="margin-bottom:6px">
          <div class="settings-title" style="margin:0">${esc(prov.name)} accounts (${list.length})</div>
          <button class="btn btn-xs" data-add-acct="${prov.id}">+ Add account</button>
        </div>
        ${list.length === 0 ? `<div class="field-sub">No accounts configured.</div>` : list.map(({ a, globalIdx }, pos) => `
          <div class="acct-card" data-gidx="${globalIdx}">
            <div class="acct-card-top">
              <input type="text" data-acct-field="label" value="${esc(a.label)}" placeholder="Account name" maxlength="32">
              <button class="btn btn-xs" data-move-acct="${globalIdx}" data-dir="-1" ${pos === 0 ? "disabled" : ""} title="Move up">↑</button>
              <button class="btn btn-xs" data-move-acct="${globalIdx}" data-dir="1" ${pos === list.length - 1 ? "disabled" : ""} title="Move down">↓</button>
              <button class="btn btn-xs" data-reconnect-acct="${globalIdx}" title="Reconnect">Link</button>
              <button class="btn btn-xs" data-remove-acct="${globalIdx}" title="Remove account">×</button>
            </div>
            <div class="acct-card-meta">
              <label><input type="checkbox" data-acct-field="enabled" ${a.enabled ? "checked" : ""}> Monitor</label>
              <label><input type="checkbox" data-acct-field="show_email" ${a.show_email ? "checked" : ""}> Show email</label>
              ${prov.id === "gemini" ? `<label>Index <input type="text" class="acct-ext-input" data-acct-field="external_id" value="${esc(a.external_id || "u/0")}" placeholder="u/0"></label>` : ""}
              ${prov.id === "claude-free" ? `<label>Key <input type="text" class="acct-ext-input" data-acct-field="external_id" value="${esc(a.external_id || "")}" placeholder="auto"></label>` : ""}
              ${prov.id === "antigravity" ? `<label>Pool <input type="text" class="acct-ext-input" data-acct-field="shared_pool_group" value="${esc(a.shared_pool_group || "family-default")}" placeholder="family-1"></label>` : ""}
              ${prov.id === "chatgpt-codex" ? `<label><input type="checkbox" data-acct-field="dot_enabled" ${a.dot_enabled ? "checked" : ""}> Track Dot</label><label><input type="checkbox" data-acct-field="dot_notify_on_reset" ${a.dot_notify_on_reset ? "checked" : ""}> Dot alert</label>` : ""}
            </div>
          </div>
        `).join("")}
      </div>`;
    };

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
            <div class="field-sub">Launch minimized to the system tray on sign-in</div>
          </div>
          <input type="checkbox" id="set-startup" ${s.launch_at_startup ? "checked" : ""}>
        </div>
      </div>

      ${PROVIDERS.map(renderProviderAccounts).join("")}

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
            <div class="field-sub">${esc(c.native_host_registered ? "Registered permanently" : "Not registered yet")}</div>
          </div>
          <button class="btn" id="btn-install-host">${c.native_host_registered ? "Re-register" : "Register"}</button>
        </div>
        <div class="field-row">
          <div>
            <div class="field-label">Companion status</div>
            <div class="field-sub">${c.companion_connected ? `Last heartbeat ${formatRelativeTime(c.last_heartbeat_at)}` : "Install signed XPI or load browser-companion/zen"}</div>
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

    bindSettingsEvents();
    if (focusProvider) {
      const target = document.getElementById(`sec-${focusProvider}`);
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function readSettingsFormIntoState() {
    const next = structuredClone(currentSettings);
    next.theme = document.getElementById("set-theme").value;
    next.refresh_interval_secs = Number(document.getElementById("set-interval").value);
    next.launch_at_startup = document.getElementById("set-startup").checked;

    document.querySelectorAll(".acct-card").forEach((card) => {
      const idx = Number(card.dataset.gidx);
      const acct = next.accounts[idx];
      if (!acct) return;
      card.querySelectorAll("[data-acct-field]").forEach((el) => {
        const field = el.dataset.acctField;
        if (el.type === "checkbox") {
          acct[field] = el.checked;
        } else {
          const val = el.value.trim();
          if (field === "label") {
            acct.label = val || acct.label;
          } else {
            acct[field] = val || null;
          }
        }
      });
    });
    return next;
  }

  function bindSettingsEvents() {
    document.getElementById("btn-cancel-settings").onclick = () => {
      activeView = "dashboard";
      document.getElementById("btn-settings").classList.remove("active");
      renderDashboard();
    };

    document.getElementById("btn-save-settings").onclick = async () => {
      try {
        const next = readSettingsFormIntoState();
        currentSettings = await invoke("save_settings", { settings: next });
        applyTheme(currentSettings.theme);
        scheduleRefresh();
        activeView = "dashboard";
        document.getElementById("btn-settings").classList.remove("active");
        await refresh();
      } catch (e) {
        document.getElementById("settings-msg").textContent = String(e);
      }
    };

    document.querySelectorAll("[data-add-acct]").forEach((btn) => {
      btn.onclick = () => {
        currentSettings = readSettingsFormIntoState();
        const provId = btn.dataset.addAcct;
        const existing = currentSettings.accounts.filter((a) => a.provider === provId);
        const nextNum = existing.length + 1;
        const uid = `${provId}:${Date.now().toString(36)}`;
        currentSettings.accounts.push({
          id: uid,
          provider: provId,
          label: `Account ${nextNum}`,
          enabled: true,
          show_email: provId !== "antigravity",
          email_hint: null,
          external_id: provId === "gemini" ? `u/${existing.length}` : null,
          shared_pool_group: provId === "antigravity" ? `family-${nextNum}` : null,
          subscription_tier: null,
          order: existing.length,
          dot_enabled: provId === "chatgpt-codex",
          dot_manual_reset_at: null,
          dot_notify_on_reset: provId === "chatgpt-codex"
        });
        renderSettings(provId);
      };
    });

    document.querySelectorAll("[data-remove-acct]").forEach((btn) => {
      btn.onclick = () => {
        currentSettings = readSettingsFormIntoState();
        const idx = Number(btn.dataset.removeAcct);
        currentSettings.accounts.splice(idx, 1);
        renderSettings();
      };
    });

    document.querySelectorAll("[data-move-acct]").forEach((btn) => {
      btn.onclick = () => {
        currentSettings = readSettingsFormIntoState();
        const idx = Number(btn.dataset.moveAcct);
        const dir = Number(btn.dataset.dir);
        const acct = currentSettings.accounts[idx];
        if (!acct) return;
        const siblings = currentSettings.accounts
          .filter((a) => a.provider === acct.provider)
          .sort((a, b) => (a.order || 0) - (b.order || 0));
        const pos = siblings.indexOf(acct);
        const swapPos = pos + dir;
        if (swapPos < 0 || swapPos >= siblings.length) return;
        siblings.splice(pos, 1);
        siblings.splice(swapPos, 0, acct);
        siblings.forEach((a, i) => { a.order = i; });
        renderSettings(acct.provider);
      };
    });

    document.querySelectorAll("[data-reconnect-acct]").forEach((btn) => {
      btn.onclick = async () => {
        currentSettings = readSettingsFormIntoState();
        const acct = currentSettings.accounts[Number(btn.dataset.reconnectAcct)];
        if (!acct) return;
        try {
          const res = await invoke("connect_provider", {
            provider: acct.provider,
            externalId: acct.external_id || null
          });
          document.getElementById("settings-msg").textContent = res.message;
        } catch (e) {
          document.getElementById("settings-msg").textContent = String(e);
        }
      };
    });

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
      const token = currentSnapshot?.companion?.pairing_token;
      if (token) {
        await navigator.clipboard.writeText(token).catch(() => {});
        document.getElementById("settings-msg").textContent = "Pairing token copied.";
      }
    };
  }

  function bindDashboardEvents() {
    document.querySelectorAll("[data-toggle-collapse]").forEach((el) => {
      el.onclick = async () => {
        const provId = el.dataset.toggleCollapse;
        if (!currentSettings) return;
        const set = new Set(currentSettings.collapsed_providers || []);
        if (set.has(provId)) set.delete(provId);
        else set.add(provId);
        currentSettings.collapsed_providers = Array.from(set);
        renderDashboard();
        await invoke("save_settings", { settings: currentSettings }).catch(() => {});
      };
    });

    document.querySelectorAll("[data-manage-provider]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        activeView = "settings";
        document.getElementById("btn-settings").classList.add("active");
        renderSettings(btn.dataset.manageProvider);
      };
    });

    document.querySelectorAll("[data-connect]").forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        const provider = btn.dataset.connect;
        const externalId = btn.dataset.ext || null;
        try {
          const res = await invoke("connect_provider", { provider, externalId });
          activeBanner = {
            title: provider === "chatgpt-dot" ? "OpenAI Dot" : `Connect ${provider}`,
            message: res.message,
            pairing_token: res.pairing_token
          };
          renderDashboard();
        } catch (e) {
          activeBanner = { title: "Connection error", message: String(e), pairing_token: null };
          renderDashboard();
        }
      };
    });

    document.querySelectorAll("[data-dot-edit]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.dotEdit;
        editingDotAccountId = editingDotAccountId === id ? null : id;
        renderDashboard();
      };
    });

    document.querySelectorAll("[data-dot-save]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.dotSave;
        const inp = document.getElementById("dot-reset-input");
        const val = inp && inp.value ? new Date(inp.value).toISOString() : null;
        try {
          currentSettings = await invoke("set_dot_manual_reset", { accountId: id, resetAtIso: val });
          editingDotAccountId = null;
          await refresh();
        } catch (e) {
          activeBanner = { title: "Dot reset error", message: String(e), pairing_token: null };
          renderDashboard();
        }
      };
    });

    document.querySelectorAll("[data-dot-clear]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.dotClear;
        currentSettings = await invoke("set_dot_manual_reset", { accountId: id, resetAtIso: null });
        editingDotAccountId = null;
        await refresh();
      };
    });

    document.querySelectorAll("[data-dot-cancel]").forEach((btn) => {
      btn.onclick = () => {
        editingDotAccountId = null;
        renderDashboard();
      };
    });

    const dismiss = document.getElementById("btn-dismiss-banner");
    if (dismiss) dismiss.onclick = () => { activeBanner = null; renderDashboard(); };

    const copyBtn = document.getElementById("btn-copy-token");
    if (copyBtn && activeBanner?.pairing_token) {
      copyBtn.onclick = async () => {
        await navigator.clipboard.writeText(activeBanner.pairing_token).catch(() => {});
        copyBtn.textContent = "Copied";
      };
    }

    const openExt = document.getElementById("btn-open-ext");
    if (openExt) openExt.onclick = () => invoke("open_companion_folder").catch(() => {});
  }

  function checkDotNotifications() {
    if (!currentSnapshot || !currentSettings) return;
    const now = Date.now();
    for (const dot of currentSnapshot.dot_statuses || []) {
      if (!dot.reset_at) continue;
      const acct = (currentSettings.accounts || []).find((a) => a.id === dot.account_id);
      if (!acct || !acct.dot_notify_on_reset) continue;
      const resetMs = new Date(dot.reset_at).getTime();
      const key = `${dot.account_id}:${dot.reset_at}`;
      // Fire once when a previously-tracked reset timestamp has just elapsed (within 15 min window)
      if (!Number.isNaN(resetMs) && resetMs <= now && now - resetMs < 15 * 60 * 1000 && !notifiedDotResets.has(key)) {
        notifiedDotResets.add(key);
        invoke("notify_dot_available", { accountLabel: acct.label }).catch(() => {});
      }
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
      checkDotNotifications();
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
