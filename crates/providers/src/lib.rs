use chrono::{DateTime, Utc};
use quotum_core::{
    AccountConfig, AppSettings, CompanionHealth, CompanionStore, ConnectionState,
    DashboardSnapshot, DotStatus, Freshness, Precision, ProviderStatus, QuotaObservation,
    compute_freshness, data_dir, get_or_create_pairing_token, load_companion_store,
    parse_google_auth_index,
};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn hidden_command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[derive(Debug, Deserialize)]
struct AgYUsageEnvelope {
    status: Option<String>,
    command: Option<AgYCommand>,
}
#[derive(Debug, Deserialize)]
struct AgYCommand {
    data: AgYData,
}
#[derive(Debug, Deserialize)]
struct AgYData {
    groups: Vec<AgYGroup>,
}
#[derive(Debug, Deserialize)]
struct AgYGroup {
    name: String,
    description: Option<String>,
    buckets: Vec<AgYBucket>,
}
#[derive(Debug, Deserialize)]
struct AgYBucket {
    name: String,
    window: Option<String>,
    remaining_fraction: Option<f64>,
    reset_time: Option<String>,
}

pub fn resolve_agy_exe() -> PathBuf {
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let candidate = PathBuf::from(local).join("agy").join("bin").join("agy.exe");
        if candidate.exists() {
            return candidate;
        }
    }
    if let Some(home) = dirs::home_dir() {
        let candidate = home.join(".local").join("bin").join("agy.exe");
        if candidate.exists() {
            return candidate;
        }
    }
    PathBuf::from("agy")
}

pub fn antigravity_usage() -> Result<Vec<QuotaObservation>, String> {
    let agy_exe = resolve_agy_exe();
    let output = hidden_command(&agy_exe.to_string_lossy())
        .args(["usage", "--json"])
        .output()
        .map_err(|e| format!("could not execute agy ({}): {e}", agy_exe.display()))?;
    if !output.status.success() {
        return Err(format!("agy exited with {}", output.status));
    }
    parse_antigravity_json(&output.stdout)
}

fn parse_antigravity_json(input: &[u8]) -> Result<Vec<QuotaObservation>, String> {
    let envelope: AgYUsageEnvelope =
        serde_json::from_slice(input).map_err(|e| format!("invalid agy JSON: {e}"))?;
    if envelope.status.as_deref() != Some("SUCCESS") {
        return Err("agy usage did not report SUCCESS".into());
    }
    let data = envelope
        .command
        .ok_or("agy response missing command data")?
        .data;
    let observed_at = Utc::now();
    let mut observations = Vec::new();
    for group in data.groups {
        let models = parse_models(group.description.as_deref());
        for bucket in group.buckets {
            let reset_at = bucket
                .reset_time
                .as_deref()
                .and_then(|v| DateTime::parse_from_rfc3339(v).ok())
                .map(|v| v.with_timezone(&Utc));
            observations.push(QuotaObservation::antigravity_group(
                group.name.clone(),
                &bucket.name,
                bucket.window,
                bucket.remaining_fraction,
                reset_at,
                models.clone(),
                observed_at,
            ));
        }
    }
    Ok(observations)
}

#[derive(Debug, Deserialize)]
struct CodexUsage {
    plan_type: Option<String>,
    rate_limit: Option<CodexRateLimit>,
    #[serde(default)]
    code_review_rate_limit: Option<CodexRateLimit>,
    #[serde(default)]
    credits: Option<CodexCredits>,
}
#[derive(Debug, Deserialize)]
struct CodexRateLimit {
    primary_window: Option<CodexWindow>,
    secondary_window: Option<CodexWindow>,
}
#[derive(Debug, Deserialize)]
struct CodexWindow {
    used_percent: Option<f64>,
    limit_window_seconds: Option<u64>,
    reset_at: Option<i64>,
}
#[derive(Debug, Deserialize)]
struct CodexCredits {
    has_credits: Option<bool>,
    balance: Option<String>,
}

pub fn codex_usage() -> Result<Vec<QuotaObservation>, String> {
    codex_usage_for_dir(None)
}

pub fn codex_usage_for_dir(custom_dir: Option<&str>) -> Result<Vec<QuotaObservation>, String> {
    let codex_home = custom_dir
        .filter(|s| !s.is_empty() && *s != "local-codex")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".codex"));
    let auth_path = codex_home.join("auth.json");
    let auth: serde_json::Value = serde_json::from_slice(
        &std::fs::read(auth_path)
            .map_err(|e| format!("could not read Codex authentication: {e}"))?,
    )
    .map_err(|e| format!("invalid Codex authentication JSON: {e}"))?;
    let tokens = auth
        .get("tokens")
        .ok_or("Codex authentication has no tokens")?;
    let access_token = tokens
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|v| !v.is_empty())
        .ok_or("Codex authentication has no access token")?;
    let account_id = tokens
        .get("account_id")
        .and_then(|v| v.as_str())
        .filter(|v| !v.is_empty());
    let mut request = reqwest::blocking::Client::new()
        .get("https://chatgpt.com/backend-api/wham/usage")
        .bearer_auth(access_token);
    if let Some(account_id) = account_id {
        request = request.header("ChatGPT-Account-Id", account_id);
    }
    let response = request
        .send()
        .map_err(|e| format!("Codex usage request failed: {e}"))?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED
        || response.status() == reqwest::StatusCode::FORBIDDEN
    {
        return Err("Codex authentication expired or is not authorized".into());
    }
    if !response.status().is_success() {
        return Err(format!(
            "Codex usage endpoint returned {}",
            response.status()
        ));
    }
    let body = response
        .bytes()
        .map_err(|e| format!("failed to read Codex usage response: {e}"))?;
    parse_codex_json(&body)
}

fn parse_codex_json(input: &[u8]) -> Result<Vec<QuotaObservation>, String> {
    let usage: CodexUsage =
        serde_json::from_slice(input).map_err(|e| format!("invalid Codex usage response: {e}"))?;
    let observed_at = Utc::now();
    let credit_balance = usage
        .credits
        .as_ref()
        .filter(|c| c.has_credits.unwrap_or(false))
        .and_then(|c| c.balance.as_deref())
        .and_then(|b| b.parse::<f64>().ok());

    let mut output = Vec::new();
    if let Some(limits) = usage.rate_limit {
        if let Some(window) = limits.primary_window {
            output.push(codex_observation(
                "Five-hour",
                "5h",
                "chatgpt-codex:shared",
                window,
                usage.plan_type.as_deref(),
                credit_balance,
                Some("Shared ChatGPT/Codex metered allowance (Instant is unlimited)".into()),
                observed_at,
            ));
        }
        if let Some(window) = limits.secondary_window {
            output.push(codex_observation(
                "Weekly",
                "weekly",
                "chatgpt-codex:shared",
                window,
                usage.plan_type.as_deref(),
                credit_balance,
                Some("Shared ChatGPT/Codex metered allowance (Instant is unlimited)".into()),
                observed_at,
            ));
        }
    }
    if let Some(review) = usage.code_review_rate_limit {
        if let Some(window) = review.primary_window {
            output.push(codex_observation(
                "Code review (5h)",
                "5h",
                "chatgpt-codex:code-review",
                window,
                usage.plan_type.as_deref(),
                None,
                Some("Codex code review limit".into()),
                observed_at,
            ));
        }
        if let Some(window) = review.secondary_window {
            output.push(codex_observation(
                "Code review (weekly)",
                "weekly",
                "chatgpt-codex:code-review",
                window,
                usage.plan_type.as_deref(),
                None,
                Some("Codex code review limit".into()),
                observed_at,
            ));
        }
    }
    Ok(output)
}

#[allow(clippy::too_many_arguments)]
fn codex_observation(
    category: &str,
    window: &str,
    pool_id: &str,
    limit: CodexWindow,
    tier: Option<&str>,
    credit_balance: Option<f64>,
    notes: Option<String>,
    observed_at: DateTime<Utc>,
) -> QuotaObservation {
    let used = limit.used_percent.map(|v| (v / 100.0).clamp(0.0, 1.0));
    let remaining = used.map(|v| (1.0 - v).clamp(0.0, 1.0));
    let reset_at = limit
        .reset_at
        .and_then(|timestamp| DateTime::from_timestamp(timestamp, 0));
    QuotaObservation {
        provider: "chatgpt-codex".into(),
        account_id: None,
        shared_pool_id: Some(pool_id.into()),
        subscription_tier: tier.map(str::to_string),
        applicable_models: vec!["ChatGPT Reasoning".into(), "Codex".into()],
        category: category.into(),
        window: Some(window.into()),
        window_seconds: limit.limit_window_seconds,
        used_fraction: used,
        remaining_fraction: remaining,
        reset_at,
        replenishment: Some("rolling".into()),
        observed_at,
        source: "Codex local OAuth / wham/usage".into(),
        freshness: if remaining.is_some() {
            Freshness::Fresh
        } else {
            Freshness::Unavailable
        },
        reset_precision: if reset_at.is_some() {
            Precision::Exact
        } else {
            Precision::Unavailable
        },
        credit_balance,
        notes,
    }
}

fn parse_models(description: Option<&str>) -> Vec<String> {
    let Some(description) = description else {
        return Vec::new();
    };
    let marker = "Models within this group:";
    let Some(models) = description
        .strip_prefix(marker)
        .or_else(|| description.split_once(marker).map(|(_, v)| v))
    else {
        return Vec::new();
    };
    models
        .trim()
        .trim_end_matches('.')
        .split(',')
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .collect()
}

// ---- Zen Browser & Native Messaging Host helpers ----------------------------

pub const NATIVE_HOST_NAME: &str = "com.uberfap.quotum";
pub const COMPANION_EXTENSION_ID: &str = "quotum-companion@uberfap";

pub fn detect_zen_browser() -> (Option<PathBuf>, Option<String>) {
    let mut candidates = Vec::new();
    if let Some(pf) = std::env::var_os("ProgramFiles") {
        candidates.push(PathBuf::from(pf).join("Zen Browser").join("zen.exe"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(
            PathBuf::from(local)
                .join("Programs")
                .join("Zen Browser")
                .join("zen.exe"),
        );
    }
    let zen_exe = candidates.into_iter().find(|p| p.exists());

    let profile = std::env::var_os("APPDATA").and_then(|appdata| {
        let ini = PathBuf::from(appdata).join("zen").join("profiles.ini");
        let text = std::fs::read_to_string(ini).ok()?;
        for line in text.lines() {
            let trimmed = line.trim();
            if let Some(val) = trimmed.strip_prefix("Default=Profiles/") {
                return Some(val.to_string());
            }
        }
        for line in text.lines() {
            let trimmed = line.trim();
            if let Some(val) = trimmed.strip_prefix("Path=Profiles/") {
                return Some(val.to_string());
            }
        }
        None
    });

    (zen_exe, profile)
}

pub fn native_host_manifest_path() -> Option<PathBuf> {
    data_dir().map(|d| d.join(format!("{NATIVE_HOST_NAME}.json")))
}

pub fn is_native_host_registered() -> (bool, Option<String>) {
    #[cfg(windows)]
    {
        let key = format!(r"HKCU\Software\Mozilla\NativeMessagingHosts\{NATIVE_HOST_NAME}");
        let output = hidden_command("reg").args(["query", &key, "/ve"]).output();
        if let Ok(out) = output
            && out.status.success()
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                if let Some((_, rest)) = line.split_once("REG_SZ") {
                    let path = rest.trim().to_string();
                    let exists = Path::new(&path).exists();
                    return (exists, Some(path));
                }
            }
        }
        (false, None)
    }
    #[cfg(not(windows))]
    {
        (false, None)
    }
}

/// Write the Firefox/Zen native messaging host manifest and register it in HKCU.
pub fn install_native_host(host_exe: &Path) -> Result<PathBuf, String> {
    let manifest_path =
        native_host_manifest_path().ok_or("could not resolve local data directory")?;
    if let Some(parent) = manifest_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("could not create {}: {e}", parent.display()))?;
    }
    let manifest = serde_json::json!({
        "name": NATIVE_HOST_NAME,
        "description": "quotum local native messaging host for Zen Browser",
        "path": host_exe.to_string_lossy(),
        "type": "stdio",
        "allowed_extensions": [COMPANION_EXTENSION_ID]
    });
    std::fs::write(
        &manifest_path,
        serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("could not write native host manifest: {e}"))?;

    #[cfg(windows)]
    {
        let key = format!(r"HKCU\Software\Mozilla\NativeMessagingHosts\{NATIVE_HOST_NAME}");
        let status = hidden_command("reg")
            .args([
                "add",
                &key,
                "/ve",
                "/t",
                "REG_SZ",
                "/d",
                &manifest_path.to_string_lossy(),
                "/f",
            ])
            .status()
            .map_err(|e| format!("failed to run reg.exe: {e}"))?;
        if !status.success() {
            return Err(format!("reg.exe exited with {status}"));
        }
    }
    Ok(manifest_path)
}

/// Check if the native messaging host is registered and return its target executable path.
pub fn native_host_target_exe() -> Option<PathBuf> {
    let (registered, manifest_path) = is_native_host_registered();
    if !registered {
        return None;
    }
    let text = std::fs::read_to_string(manifest_path?).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    json.get("path")?.as_str().map(PathBuf::from)
}

/// Find the `quotum-host.exe` executable adjacent to the running binary or in resources.
pub fn resolve_native_host_exe() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        for candidate in [
            dir.join("host").join("quotum-host.exe"),
            dir.join("resources").join("host").join("quotum-host.exe"),
            dir.join("resources").join("quotum-host.exe"),
            dir.join("quotum-host.exe"),
        ] {
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn is_windows_autostart_enabled() -> bool {
    #[cfg(windows)]
    {
        let output = hidden_command("reg")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "quotum",
            ])
            .output();
        matches!(output, Ok(out) if out.status.success())
    }
    #[cfg(not(windows))]
    {
        false
    }
}

pub fn set_windows_autostart(enabled: bool, exe_path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        if enabled {
            let value = format!("\"{}\" --minimized", exe_path.to_string_lossy());
            let status = hidden_command("reg")
                .args([
                    "add", key, "/v", "quotum", "/t", "REG_SZ", "/d", &value, "/f",
                ])
                .status()
                .map_err(|e| format!("failed to update startup registry: {e}"))?;
            if !status.success() {
                return Err(format!("reg add exited with {status}"));
            }
        } else {
            let _ = hidden_command("reg")
                .args(["delete", key, "/v", "quotum", "/f"])
                .status();
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (enabled, exe_path);
        Ok(())
    }
}

// ---- Unified Multi-Account Dashboard Snapshot -------------------------------

fn is_exhausted(rows: &[QuotaObservation]) -> bool {
    rows.iter()
        .any(|r| r.remaining_fraction.map(|v| v <= 0.001).unwrap_or(false))
}

fn collect_dot_status(
    acct: &AccountConfig,
    store: &CompanionStore,
    now: DateTime<Utc>,
    stale_after_minutes: u64,
) -> DotStatus {
    // Match observed Dot record by external_id, email_hint, or default single record
    let observed = store
        .dot_observations
        .values()
        .find(|rec| {
            if let Some(ext) = acct.external_id.as_deref()
                && rec.account_key == ext
            {
                return true;
            }
            if let (Some(eh), Some(rh)) = (acct.email_hint.as_deref(), rec.account_hint.as_deref())
                && eh.eq_ignore_ascii_case(rh)
            {
                return true;
            }
            false
        })
        .or_else(|| {
            if acct.external_id.as_deref() == Some("local-codex") {
                store.dot_observations.values().next()
            } else {
                None
            }
        });

    if let Some(rec) = observed {
        let freshness = compute_freshness(rec.observed_at, now, stale_after_minutes);
        let reset_active = rec.reset_at.map(|t| t > now).unwrap_or(false);
        let state = if rec.exhausted && reset_active {
            ConnectionState::Exhausted
        } else if rec.remaining_fraction.is_some() {
            if freshness == Freshness::Stale {
                ConnectionState::Stale
            } else {
                ConnectionState::Connected
            }
        } else if rec.reset_at.is_some() {
            ConnectionState::ResetOnly
        } else if freshness == Freshness::Stale {
            ConnectionState::Stale
        } else {
            ConnectionState::Connected
        };

        let detail = if state == ConnectionState::Exhausted {
            "Dot daily allowance exhausted — waiting for reset".into()
        } else if state == ConnectionState::ResetOnly {
            "Observed Dot reset time from chatgpt.com/dots".into()
        } else if rec.remaining_fraction.is_some() {
            "Observed from chatgpt.com/dots".into()
        } else {
            "Dot available — no active limit notice on chatgpt.com/dots".into()
        };

        return DotStatus {
            account_id: acct.id.clone(),
            state,
            remaining_fraction: rec.remaining_fraction,
            reset_at: rec.reset_at,
            is_manual: false,
            exhausted: rec.exhausted && reset_active,
            observed_at: Some(rec.observed_at),
            source: rec.source.clone(),
            detail,
        };
    }

    if let Some(manual_reset) = acct.dot_manual_reset_at {
        let reset_active = manual_reset > now;
        return DotStatus {
            account_id: acct.id.clone(),
            state: if reset_active {
                ConnectionState::ResetOnly
            } else {
                ConnectionState::Connected
            },
            remaining_fraction: None,
            reset_at: Some(manual_reset),
            is_manual: true,
            exhausted: reset_active,
            observed_at: None,
            source: "Manual reset timer".into(),
            detail: if reset_active {
                "Manual Dot reset countdown active".into()
            } else {
                "Dot reset window elapsed — available again".into()
            },
        };
    }

    DotStatus {
        account_id: acct.id.clone(),
        state: ConnectionState::AwaitingFirstObservation,
        remaining_fraction: None,
        reset_at: None,
        is_manual: false,
        exhausted: false,
        observed_at: None,
        source: "Zen companion / manual fallback".into(),
        detail: "Open chatgpt.com/dots in Zen or set a manual reset time".into(),
    }
}

pub fn collect_dashboard_snapshot(settings: &AppSettings) -> DashboardSnapshot {
    let now = Utc::now();
    let mut observations = Vec::new();
    let mut statuses = Vec::new();
    let mut dot_statuses = Vec::new();

    let store = load_companion_store();
    let (zen_path, zen_profile) = detect_zen_browser();
    let (native_host_registered, native_host_path) = is_native_host_registered();
    let pairing_token = get_or_create_pairing_token().unwrap_or_default();
    let companion_connected = store
        .last_heartbeat_at
        .map(|t| now.signed_duration_since(t).num_minutes() < 60)
        .unwrap_or(false);

    // Sort enabled accounts by provider order
    let mut enabled_accounts: Vec<&AccountConfig> =
        settings.accounts.iter().filter(|a| a.enabled).collect();
    enabled_accounts.sort_by_key(|a| a.order);

    // 1. ChatGPT / Codex accounts (independent per account + optional Dot daily allowance)
    for acct in enabled_accounts
        .iter()
        .filter(|a| a.provider == "chatgpt-codex")
    {
        match codex_usage_for_dir(acct.external_id.as_deref()) {
            Ok(mut rows) if !rows.is_empty() => {
                let last = rows.iter().map(|r| r.observed_at).max();
                let tier = rows
                    .first()
                    .and_then(|r| r.subscription_tier.clone())
                    .or_else(|| acct.subscription_tier.clone());
                let state = if is_exhausted(&rows) {
                    ConnectionState::Exhausted
                } else {
                    ConnectionState::Connected
                };
                for r in &mut rows {
                    r.account_id = Some(acct.id.clone());
                }
                statuses.push(ProviderStatus {
                    provider: "chatgpt-codex".into(),
                    account_id: Some(acct.id.clone()),
                    label: acct.label.clone(),
                    state,
                    detail: "Authenticated via local Codex OAuth".into(),
                    last_observed_at: last,
                    source: "Codex local OAuth / wham/usage".into(),
                    subscription_tier: tier,
                    email_hint: acct.email_hint.clone(),
                    show_email: acct.show_email,
                    shared_pool_group: acct.shared_pool_group.clone(),
                });
                observations.extend(rows);
            }
            Ok(_) => {
                statuses.push(ProviderStatus {
                    provider: "chatgpt-codex".into(),
                    account_id: Some(acct.id.clone()),
                    label: acct.label.clone(),
                    state: ConnectionState::TemporarilyUnavailable,
                    detail: "No rate limit windows returned".into(),
                    last_observed_at: None,
                    source: "Codex local OAuth / wham/usage".into(),
                    subscription_tier: acct.subscription_tier.clone(),
                    email_hint: acct.email_hint.clone(),
                    show_email: acct.show_email,
                    shared_pool_group: acct.shared_pool_group.clone(),
                });
            }
            Err(e) => {
                let state = if e.contains("expired") || e.contains("not authorized") {
                    ConnectionState::AuthExpired
                } else if e.contains("could not read Codex authentication") {
                    ConnectionState::Disconnected
                } else {
                    ConnectionState::TemporarilyUnavailable
                };
                statuses.push(ProviderStatus {
                    provider: "chatgpt-codex".into(),
                    account_id: Some(acct.id.clone()),
                    label: acct.label.clone(),
                    state,
                    detail: e,
                    last_observed_at: None,
                    source: "Codex local OAuth / wham/usage".into(),
                    subscription_tier: acct.subscription_tier.clone(),
                    email_hint: acct.email_hint.clone(),
                    show_email: acct.show_email,
                    shared_pool_group: acct.shared_pool_group.clone(),
                });
            }
        }

        if acct.dot_enabled {
            dot_statuses.push(collect_dot_status(
                acct,
                &store,
                now,
                settings.stale_after_minutes,
            ));
        }
    }

    // 2. Gemini accounts (independent per Google account / container)
    for acct in enabled_accounts.iter().filter(|a| a.provider == "gemini") {
        let ext = acct
            .external_id
            .clone()
            .unwrap_or_else(|| acct.id.trim_start_matches("gemini:").to_string());
        let expected_obs_id = format!("google:{ext}");
        let auth_idx = parse_google_auth_index(&ext);

        let mut acct_rows: Vec<QuotaObservation> = store
            .observations
            .iter()
            .filter(|o| {
                o.provider == "gemini"
                    && (o.account_id.as_deref() == Some(&expected_obs_id)
                        || auth_idx.is_some_and(|i| {
                            o.account_id.as_deref() == Some(&format!("google:u/{i}"))
                        }))
            })
            .cloned()
            .map(|mut o| {
                o.account_id = Some(acct.id.clone());
                o.with_freshness(now, settings.stale_after_minutes)
            })
            .collect();

        let hint = acct_rows
            .first()
            .and_then(|r| r.notes.clone())
            .or_else(|| store.account_hints.get(&ext).cloned())
            .or_else(|| auth_idx.and_then(|i| store.gemini_account_hints.get(&i).cloned()))
            .or_else(|| acct.email_hint.clone());

        if let Some(last) = acct_rows.iter().map(|r| r.observed_at).max() {
            let freshness = compute_freshness(last, now, settings.stale_after_minutes);
            let state = if freshness == Freshness::Stale {
                ConnectionState::Stale
            } else if is_exhausted(&acct_rows) {
                ConnectionState::Exhausted
            } else {
                ConnectionState::Connected
            };
            let tier = acct_rows
                .first()
                .and_then(|r| r.subscription_tier.clone())
                .or_else(|| acct.subscription_tier.clone());
            let detail = match state {
                ConnectionState::Stale => "Observation stale; open Gemini in Zen to refresh".into(),
                ConnectionState::Exhausted => "Quota exhausted — waiting for reset".into(),
                _ => "Synced via Zen companion".into(),
            };
            statuses.push(ProviderStatus {
                provider: "gemini".into(),
                account_id: Some(acct.id.clone()),
                label: acct.label.clone(),
                state,
                detail,
                last_observed_at: Some(last),
                source: "Zen browser companion".into(),
                subscription_tier: tier,
                email_hint: hint,
                show_email: acct.show_email,
                shared_pool_group: acct.shared_pool_group.clone(),
            });
            observations.append(&mut acct_rows);
        } else {
            let (state, detail) = if companion_connected {
                let u_hint = auth_idx.unwrap_or(0);
                (
                    ConnectionState::AwaitingFirstObservation,
                    format!("Companion connected — open gemini.google.com/u/{u_hint}/usage in Zen"),
                )
            } else if native_host_registered {
                (
                    ConnectionState::Disconnected,
                    "Native host ready — load Zen companion and open Gemini".into(),
                )
            } else {
                (
                    ConnectionState::Disconnected,
                    "Not connected — click Connect to pair Zen companion".into(),
                )
            };
            statuses.push(ProviderStatus {
                provider: "gemini".into(),
                account_id: Some(acct.id.clone()),
                label: acct.label.clone(),
                state,
                detail,
                last_observed_at: None,
                source: "Zen browser companion".into(),
                subscription_tier: acct.subscription_tier.clone(),
                email_hint: hint,
                show_email: acct.show_email,
                shared_pool_group: acct.shared_pool_group.clone(),
            });
        }
    }

    // 3. Antigravity shared family pools (deduplicated by shared_pool_group)
    let mut seen_agy_pools = std::collections::BTreeSet::new();
    for acct in enabled_accounts
        .iter()
        .filter(|a| a.provider == "antigravity")
    {
        let pool_key = acct
            .shared_pool_group
            .clone()
            .unwrap_or_else(|| acct.id.clone());
        if !seen_agy_pools.insert(pool_key) {
            // Shared family pool already represented — do not duplicate!
            continue;
        }
        match antigravity_usage() {
            Ok(mut rows) if !rows.is_empty() => {
                let last = rows.iter().map(|r| r.observed_at).max();
                let state = if is_exhausted(&rows) {
                    ConnectionState::Exhausted
                } else {
                    ConnectionState::Connected
                };
                for r in &mut rows {
                    r.account_id = Some(acct.id.clone());
                }
                statuses.push(ProviderStatus {
                    provider: "antigravity".into(),
                    account_id: Some(acct.id.clone()),
                    label: acct.label.clone(),
                    state,
                    detail: "Shared family allowance via agy CLI".into(),
                    last_observed_at: last,
                    source: "agy usage --json".into(),
                    subscription_tier: acct.subscription_tier.clone(),
                    email_hint: acct.email_hint.clone(),
                    show_email: acct.show_email,
                    shared_pool_group: acct.shared_pool_group.clone(),
                });
                observations.extend(rows);
            }
            Ok(_) => {
                statuses.push(ProviderStatus {
                    provider: "antigravity".into(),
                    account_id: Some(acct.id.clone()),
                    label: acct.label.clone(),
                    state: ConnectionState::TemporarilyUnavailable,
                    detail: "agy returned no model groups".into(),
                    last_observed_at: None,
                    source: "agy usage --json".into(),
                    subscription_tier: acct.subscription_tier.clone(),
                    email_hint: acct.email_hint.clone(),
                    show_email: acct.show_email,
                    shared_pool_group: acct.shared_pool_group.clone(),
                });
            }
            Err(e) => {
                let state = if e.contains("could not execute agy") {
                    ConnectionState::Disconnected
                } else {
                    ConnectionState::TemporarilyUnavailable
                };
                statuses.push(ProviderStatus {
                    provider: "antigravity".into(),
                    account_id: Some(acct.id.clone()),
                    label: acct.label.clone(),
                    state,
                    detail: e,
                    last_observed_at: None,
                    source: "agy usage --json".into(),
                    subscription_tier: acct.subscription_tier.clone(),
                    email_hint: acct.email_hint.clone(),
                    show_email: acct.show_email,
                    shared_pool_group: acct.shared_pool_group.clone(),
                });
            }
        }
    }

    // 4. Native Claude accounts (multi-account via org_id / Zen containers)
    let mut distinct_claude_obs_ids: Vec<String> = Vec::new();
    for o in store
        .observations
        .iter()
        .filter(|o| o.provider == "claude-free")
    {
        if let Some(id) = &o.account_id
            && !distinct_claude_obs_ids.contains(id)
        {
            distinct_claude_obs_ids.push(id.clone());
        }
    }
    let mut used_claude_obs_ids = std::collections::BTreeSet::new();

    for acct in enabled_accounts
        .iter()
        .filter(|a| a.provider == "claude-free")
    {
        // Match by explicit external_id first, or bind to the next unclaimed observed Claude account
        let matched_obs_id = acct
            .external_id
            .as_deref()
            .and_then(|ext| {
                let full = if ext.starts_with("claude:") {
                    ext.to_string()
                } else {
                    format!("claude:{ext}")
                };
                if distinct_claude_obs_ids.contains(&full) {
                    Some(full)
                } else {
                    None
                }
            })
            .or_else(|| {
                if acct.external_id.is_none() {
                    distinct_claude_obs_ids
                        .iter()
                        .find(|id| !used_claude_obs_ids.contains(*id))
                        .cloned()
                } else {
                    None
                }
            });

        if let Some(obs_id) = matched_obs_id {
            used_claude_obs_ids.insert(obs_id.clone());
            let mut acct_rows: Vec<QuotaObservation> = store
                .observations
                .iter()
                .filter(|o| o.provider == "claude-free" && o.account_id.as_deref() == Some(&obs_id))
                .cloned()
                .map(|mut o| {
                    o.account_id = Some(acct.id.clone());
                    o.with_freshness(now, settings.stale_after_minutes)
                })
                .collect();

            if let Some(last) = acct_rows.iter().map(|r| r.observed_at).max() {
                let freshness = compute_freshness(last, now, settings.stale_after_minutes);
                let state = if freshness == Freshness::Stale {
                    ConnectionState::Stale
                } else if is_exhausted(&acct_rows) {
                    ConnectionState::Exhausted
                } else {
                    ConnectionState::Connected
                };
                let key_short = obs_id.trim_start_matches("claude:");
                let hint = store
                    .account_hints
                    .get(key_short)
                    .cloned()
                    .or_else(|| acct.email_hint.clone())
                    .or_else(|| Some(key_short.to_string()));
                let tier = acct_rows
                    .first()
                    .and_then(|r| r.subscription_tier.clone())
                    .or_else(|| acct.subscription_tier.clone());
                statuses.push(ProviderStatus {
                    provider: "claude-free".into(),
                    account_id: Some(acct.id.clone()),
                    label: acct.label.clone(),
                    state,
                    detail: if state == ConnectionState::Stale {
                        "Observation stale; updates on next normal Claude reply".into()
                    } else if state == ConnectionState::Exhausted {
                        "Allowance exhausted — waiting for reset".into()
                    } else {
                        "Observed from Claude chat response metadata".into()
                    },
                    last_observed_at: Some(last),
                    source: "Zen browser companion".into(),
                    subscription_tier: tier,
                    email_hint: hint,
                    show_email: acct.show_email,
                    shared_pool_group: acct.shared_pool_group.clone(),
                });
                observations.append(&mut acct_rows);
                continue;
            }
        }

        // Check per-account stream miss or global awaiting/disconnected
        let miss_at = acct
            .external_id
            .as_deref()
            .and_then(|ext| {
                store
                    .claude_stream_misses
                    .get(&format!("claude:{ext}"))
                    .copied()
            })
            .or(if store.claude_stream_miss && acct.order == 0 {
                store.claude_last_stream_miss_at
            } else {
                None
            });

        if let Some(ts) = miss_at {
            statuses.push(ProviderStatus {
                provider: "claude-free".into(),
                account_id: Some(acct.id.clone()),
                label: acct.label.clone(),
                state: ConnectionState::Unsupported,
                detail: "Recent Claude chat response did not include quota metadata".into(),
                last_observed_at: Some(ts),
                source: "Zen browser companion".into(),
                subscription_tier: acct.subscription_tier.clone(),
                email_hint: acct.email_hint.clone(),
                show_email: acct.show_email,
                shared_pool_group: acct.shared_pool_group.clone(),
            });
        } else if companion_connected {
            statuses.push(ProviderStatus {
                provider: "claude-free".into(),
                account_id: Some(acct.id.clone()),
                label: acct.label.clone(),
                state: ConnectionState::AwaitingFirstObservation,
                detail: "Updates automatically after your next normal Claude chat reply (use separate Zen containers for multiple accounts)".into(),
                last_observed_at: None,
                source: "Zen browser companion".into(),
                subscription_tier: acct.subscription_tier.clone(),
                email_hint: acct.email_hint.clone(),
                show_email: acct.show_email,
                shared_pool_group: acct.shared_pool_group.clone(),
            });
        } else {
            statuses.push(ProviderStatus {
                provider: "claude-free".into(),
                account_id: Some(acct.id.clone()),
                label: acct.label.clone(),
                state: ConnectionState::Disconnected,
                detail:
                    "Not connected — Free plan reports limits via Zen companion during normal chat"
                        .into(),
                last_observed_at: None,
                source: "Zen browser companion".into(),
                subscription_tier: acct.subscription_tier.clone(),
                email_hint: acct.email_hint.clone(),
                show_email: acct.show_email,
                shared_pool_group: acct.shared_pool_group.clone(),
            });
        }
    }

    DashboardSnapshot {
        observations,
        statuses,
        dot_statuses,
        refreshed_at: now,
        companion: CompanionHealth {
            zen_detected: zen_path.is_some(),
            zen_path: zen_path.map(|p| p.to_string_lossy().into_owned()),
            zen_profile,
            native_host_registered,
            native_host_path,
            pairing_token,
            companion_connected,
            last_heartbeat_at: store.last_heartbeat_at,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_antigravity_json, parse_codex_json, parse_models};

    #[test]
    fn parses_model_description() {
        assert_eq!(
            parse_models(Some("Models within this group: Gemini Neon, Gemini Carbon")),
            vec!["Gemini Neon", "Gemini Carbon"]
        );
    }

    #[test]
    fn parses_sanitized_fixture() {
        let fixture = include_bytes!("../tests/fixtures/agy_usage.json");
        let observations = parse_antigravity_json(fixture).unwrap();
        assert_eq!(observations.len(), 1);
        assert_eq!(
            observations[0].shared_pool_id.as_deref(),
            Some("antigravity:Gemini Models")
        );
        assert_eq!(observations[0].remaining_fraction, Some(0.75));
    }

    #[test]
    fn parses_sanitized_codex_usage() {
        let json = br#"{
            "plan_type": "plus",
            "rate_limit": {
                "primary_window": { "used_percent": 15, "limit_window_seconds": 18000, "reset_at": 1798219392 },
                "secondary_window": { "used_percent": 97, "limit_window_seconds": 604800, "reset_at": 1798323023 }
            },
            "credits": { "has_credits": false, "balance": "0" }
        }"#;
        let obs = parse_codex_json(json).unwrap();
        assert_eq!(obs.len(), 2);
        assert_eq!(obs[0].window.as_deref(), Some("5h"));
        assert_eq!(obs[0].remaining_percent(), Some(85));
        assert_eq!(obs[0].window_seconds, Some(18000));
        assert_eq!(obs[1].window.as_deref(), Some("weekly"));
        assert_eq!(obs[1].remaining_percent(), Some(3));
        assert_eq!(obs[1].credit_balance, None);
    }

    #[test]
    fn malformed_json_is_rejected() {
        assert!(parse_antigravity_json(br#"{"status":"SUCCESS","command":"broken"}"#).is_err());
    }

    #[test]
    fn unsuccessful_status_is_rejected() {
        let fixture = br#"{"status":"FAILED","command":{"data":{"groups":[]}}}"#;
        assert!(parse_antigravity_json(fixture).is_err());
    }
}
