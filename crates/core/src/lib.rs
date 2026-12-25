use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Freshness {
    Fresh,
    Stale,
    Unavailable,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Precision {
    Exact,
    Estimated,
    Unavailable,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    Connected,
    Disconnected,
    AwaitingFirstObservation,
    Stale,
    Unsupported,
    AuthExpired,
    TemporarilyUnavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaObservation {
    pub provider: String,
    pub account_id: Option<String>,
    pub shared_pool_id: Option<String>,
    pub subscription_tier: Option<String>,
    pub applicable_models: Vec<String>,
    pub category: String,
    pub window: Option<String>,
    #[serde(default)]
    pub window_seconds: Option<u64>,
    pub used_fraction: Option<f64>,
    pub remaining_fraction: Option<f64>,
    pub reset_at: Option<DateTime<Utc>>,
    pub replenishment: Option<String>,
    pub observed_at: DateTime<Utc>,
    pub source: String,
    pub freshness: Freshness,
    pub reset_precision: Precision,
    #[serde(default)]
    pub credit_balance: Option<f64>,
    #[serde(default)]
    pub notes: Option<String>,
}

/// Consistent rounding method for displayed percentages and progress bars.
pub fn round_percent(fraction: f64) -> u8 {
    (fraction.clamp(0.0, 1.0) * 100.0).round() as u8
}

/// Evaluate observation freshness against a staleness threshold.
pub fn compute_freshness(
    observed_at: DateTime<Utc>,
    now: DateTime<Utc>,
    stale_after_minutes: u64,
) -> Freshness {
    let age = now.signed_duration_since(observed_at);
    if age > Duration::minutes(stale_after_minutes as i64) {
        Freshness::Stale
    } else {
        Freshness::Fresh
    }
}

impl QuotaObservation {
    pub fn remaining_percent(&self) -> Option<u8> {
        self.remaining_fraction.map(round_percent)
    }

    pub fn used_percent(&self) -> Option<u8> {
        self.used_fraction.map(round_percent)
    }

    pub fn with_freshness(mut self, now: DateTime<Utc>, stale_after_minutes: u64) -> Self {
        if self.remaining_fraction.is_none() && self.used_fraction.is_none() {
            self.freshness = Freshness::Unavailable;
        } else {
            self.freshness = compute_freshness(self.observed_at, now, stale_after_minutes);
        }
        self
    }

    pub fn countdown(&self, now: DateTime<Utc>) -> Option<String> {
        let reset = self.reset_at?;
        if reset <= now {
            return Some("refresh window elapsed".into());
        }
        let duration = reset.signed_duration_since(now);
        let days = duration.num_days();
        let hours = duration.num_hours() - days * 24;
        let minutes = duration.num_minutes() - duration.num_hours() * 60;
        Some(if days > 0 {
            format!("{days}d {hours}h {minutes}m")
        } else {
            format!("{hours}h {minutes}m")
        })
    }

    pub fn antigravity_group(
        group: String,
        bucket: &str,
        window: Option<String>,
        remaining: Option<f64>,
        reset_at: Option<DateTime<Utc>>,
        models: Vec<String>,
        observed_at: DateTime<Utc>,
    ) -> Self {
        let window_seconds = match window.as_deref() {
            Some("5h") => Some(5 * 3600),
            Some("weekly") => Some(7 * 86400),
            _ => None,
        };
        Self {
            provider: "antigravity".into(),
            account_id: None,
            shared_pool_id: Some(format!("antigravity:{group}")),
            subscription_tier: Some("Shared family allowance".into()),
            applicable_models: models,
            category: bucket.to_string(),
            window,
            window_seconds,
            used_fraction: remaining.map(|r| (1.0 - r).clamp(0.0, 1.0)),
            remaining_fraction: remaining.map(|r| r.clamp(0.0, 1.0)),
            reset_at,
            replenishment: Some("rolling".into()),
            observed_at,
            source: "agy usage --json".into(),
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
            credit_balance: None,
            notes: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderStatus {
    pub provider: String,
    pub account_id: Option<String>,
    pub label: String,
    pub state: ConnectionState,
    pub detail: String,
    pub last_observed_at: Option<DateTime<Utc>>,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DashboardSnapshot {
    pub observations: Vec<QuotaObservation>,
    pub statuses: Vec<ProviderStatus>,
    pub refreshed_at: DateTime<Utc>,
    pub companion: CompanionHealth,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanionHealth {
    pub zen_detected: bool,
    pub zen_path: Option<String>,
    pub zen_profile: Option<String>,
    pub native_host_registered: bool,
    pub native_host_path: Option<String>,
    pub pairing_token: String,
    pub companion_connected: bool,
    pub last_heartbeat_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeminiAccountConfig {
    pub auth_index: u32,
    pub label: String,
    pub account_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    pub theme: String,
    pub refresh_interval_secs: u64,
    pub launch_at_startup: bool,
    pub stale_after_minutes: u64,
    pub gemini_accounts: Vec<GeminiAccountConfig>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: "system".into(),
            refresh_interval_secs: 300,
            launch_at_startup: false,
            stale_after_minutes: 30,
            gemini_accounts: vec![
                GeminiAccountConfig {
                    auth_index: 0,
                    label: "Account 1".into(),
                    account_hint: None,
                },
                GeminiAccountConfig {
                    auth_index: 1,
                    label: "Account 2".into(),
                    account_hint: None,
                },
            ],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanionWindowPayload {
    pub window: String,
    pub category: String,
    pub used_fraction: Option<f64>,
    pub remaining_fraction: Option<f64>,
    pub reset_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompanionObservationPayload {
    pub provider: String,
    #[serde(default)]
    pub account_index: u32,
    #[serde(default)]
    pub account_hint: Option<String>,
    #[serde(default)]
    pub subscription_tier: Option<String>,
    pub observed_at: DateTime<Utc>,
    pub source: String,
    #[serde(default)]
    pub stream_miss: bool,
    #[serde(default)]
    pub windows: Vec<CompanionWindowPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CompanionStore {
    pub last_heartbeat_at: Option<DateTime<Utc>>,
    pub extension_version: Option<String>,
    pub observations: Vec<QuotaObservation>,
    pub claude_stream_miss: bool,
    pub claude_last_stream_miss_at: Option<DateTime<Utc>>,
    pub gemini_account_hints: std::collections::BTreeMap<u32, String>,
}

/// Resolve `%APPDATA%\quotum` (Roaming) for persistent user data that survives
/// per-user installer upgrades/uninstalls in `%LOCALAPPDATA%`.
/// Automatically migrates legacy `%LOCALAPPDATA%\quotum\*.json` files on first access.
pub fn data_dir() -> Option<PathBuf> {
    if let Some(roaming) = std::env::var_os("APPDATA") {
        let dir = PathBuf::from(roaming).join("quotum");
        migrate_legacy_localappdata(&dir);
        return Some(dir);
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        return Some(PathBuf::from(local).join("quotum"));
    }
    if let Some(home) = std::env::var_os("HOME") {
        return Some(PathBuf::from(home).join(".local/share/quotum"));
    }
    None
}

fn migrate_legacy_localappdata(target: &Path) {
    let Some(local) = std::env::var_os("LOCALAPPDATA") else {
        return;
    };
    let legacy = PathBuf::from(local).join("quotum");
    if legacy == target || !legacy.exists() {
        return;
    }
    let files = [
        "settings.json",
        "window.json",
        "companion-observations.json",
        "companion-auth.json",
    ];
    for name in files {
        let src = legacy.join(name);
        let dst = target.join(name);
        if src.exists() && !dst.exists() {
            let _ = std::fs::create_dir_all(target);
            let _ = std::fs::copy(&src, &dst);
        }
    }
}

pub fn settings_path() -> Option<PathBuf> {
    data_dir().map(|d| d.join("settings.json"))
}

pub fn companion_store_path() -> Option<PathBuf> {
    data_dir().map(|d| d.join("companion-observations.json"))
}

pub fn pairing_token_path() -> Option<PathBuf> {
    data_dir().map(|d| d.join("companion-auth.json"))
}

pub fn load_settings() -> AppSettings {
    let Some(path) = settings_path() else {
        return AppSettings::default();
    };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_settings(settings: &AppSettings) -> Result<(), String> {
    let path = settings_path().ok_or("could not resolve local data directory")?;
    write_json_atomic(&path, settings)
}

pub fn load_companion_store() -> CompanionStore {
    let Some(path) = companion_store_path() else {
        return CompanionStore::default();
    };
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_companion_store(store: &CompanionStore) -> Result<(), String> {
    let path = companion_store_path().ok_or("could not resolve local data directory")?;
    write_json_atomic(&path, store)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PairingFile {
    token: String,
    created_at: DateTime<Utc>,
}

/// Load or generate a local pairing token for authenticating the Zen browser companion.
pub fn get_or_create_pairing_token() -> Result<String, String> {
    let path = pairing_token_path().ok_or("could not resolve local data directory")?;
    if let Ok(contents) = std::fs::read_to_string(&path)
        && let Ok(parsed) = serde_json::from_str::<PairingFile>(&contents)
        && !parsed.token.is_empty()
    {
        return Ok(parsed.token);
    }
    let token = generate_local_token();
    let file = PairingFile {
        token: token.clone(),
        created_at: Utc::now(),
    };
    write_json_atomic(&path, &file)?;
    Ok(token)
}

fn generate_local_token() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut bytes = [0u8; 16];
    let now_nanos = Utc::now().timestamp_nanos_opt().unwrap_or_default() as u64;
    let pid = std::process::id() as u64;
    for chunk in bytes.chunks_mut(8) {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(now_nanos);
        h.write_u64(pid);
        let v = h.finish().to_le_bytes();
        chunk.copy_from_slice(&v[..chunk.len()]);
    }
    let mut hex = String::with_capacity(32);
    for b in bytes {
        hex.push_str(&format!("{b:02x}"));
    }
    format!("qtm-{hex}")
}

pub fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("could not create directory {}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension("json.tmp");
    let data =
        serde_json::to_vec_pretty(value).map_err(|e| format!("could not serialize JSON: {e}"))?;
    std::fs::write(&tmp, data).map_err(|e| format!("could not write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path)
        .or_else(|_| {
            // Windows rename may fail if target exists on some filesystems; fall back safely
            let _ = std::fs::remove_file(path);
            std::fs::rename(&tmp, path)
        })
        .map_err(|e| format!("could not persist {}: {e}", path.display()))
}

/// Convert an incoming companion payload into normalized QuotaObservations and merge into store.
pub fn ingest_companion_payload(
    store: &mut CompanionStore,
    payload: CompanionObservationPayload,
) -> usize {
    store.last_heartbeat_at = Some(Utc::now());
    let provider = payload.provider.to_lowercase();

    if provider == "gemini" {
        let acct_id = format!("google:u/{}", payload.account_index);
        if let Some(hint) = payload.account_hint.as_deref()
            && !hint.trim().is_empty()
        {
            store
                .gemini_account_hints
                .insert(payload.account_index, hint.trim().to_string());
        }
        // Replace previous observations for this specific Gemini account
        store
            .observations
            .retain(|o| !(o.provider == "gemini" && o.account_id.as_deref() == Some(&acct_id)));

        let mut added = 0;
        for w in payload.windows {
            let used = w.used_fraction.map(|v| v.clamp(0.0, 1.0));
            let remaining = w
                .remaining_fraction
                .map(|v| v.clamp(0.0, 1.0))
                .or_else(|| used.map(|u| (1.0 - u).clamp(0.0, 1.0)));
            let window_seconds = match w.window.as_str() {
                "5h" => Some(5 * 3600),
                "weekly" => Some(7 * 86400),
                _ => None,
            };
            store.observations.push(QuotaObservation {
                provider: "gemini".into(),
                account_id: Some(acct_id.clone()),
                shared_pool_id: None,
                subscription_tier: payload
                    .subscription_tier
                    .clone()
                    .or_else(|| Some("Google AI Pro".into())),
                applicable_models: vec!["Gemini web/mobile".into()],
                category: w.category,
                window: Some(w.window),
                window_seconds,
                used_fraction: used,
                remaining_fraction: remaining,
                reset_at: w.reset_at,
                replenishment: Some("rolling".into()),
                observed_at: payload.observed_at,
                source: payload.source.clone(),
                freshness: if remaining.is_some() {
                    Freshness::Fresh
                } else {
                    Freshness::Unavailable
                },
                reset_precision: if w.reset_at.is_some() {
                    Precision::Exact
                } else {
                    Precision::Unavailable
                },
                credit_balance: None,
                notes: payload.account_hint.clone(),
            });
            added += 1;
        }
        return added;
    }

    if provider == "claude" {
        if payload.stream_miss && payload.windows.is_empty() {
            store.claude_stream_miss = true;
            store.claude_last_stream_miss_at = Some(payload.observed_at);
            return 0;
        }
        store.claude_stream_miss = false;
        store.observations.retain(|o| o.provider != "claude-free");

        let mut added = 0;
        for w in payload.windows {
            let used = w.used_fraction.map(|v| v.clamp(0.0, 1.0));
            let remaining = w
                .remaining_fraction
                .map(|v| v.clamp(0.0, 1.0))
                .or_else(|| used.map(|u| (1.0 - u).clamp(0.0, 1.0)));
            let window_seconds = match w.window.as_str() {
                "5h" => Some(5 * 3600),
                "weekly" | "7d" => Some(7 * 86400),
                _ => None,
            };
            let norm_window = if w.window == "7d" {
                "weekly".to_string()
            } else {
                w.window
            };
            store.observations.push(QuotaObservation {
                provider: "claude-free".into(),
                account_id: Some("claude:native".into()),
                shared_pool_id: None,
                subscription_tier: payload
                    .subscription_tier
                    .clone()
                    .or_else(|| Some("Free".into())),
                applicable_models: vec!["Claude".into()],
                category: w.category,
                window: Some(norm_window),
                window_seconds,
                used_fraction: used,
                remaining_fraction: remaining,
                reset_at: w.reset_at,
                replenishment: Some("rolling".into()),
                observed_at: payload.observed_at,
                source: payload.source.clone(),
                freshness: if remaining.is_some() {
                    Freshness::Fresh
                } else {
                    Freshness::Unavailable
                },
                reset_precision: if w.reset_at.is_some() {
                    Precision::Exact
                } else {
                    Precision::Unavailable
                },
                credit_balance: None,
                notes: Some("Observed from Claude chat response metadata".into()),
            });
            added += 1;
        }
        return added;
    }

    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn countdown_reports_elapsed_windows() {
        let now = Utc::now();
        let mut observation = QuotaObservation::antigravity_group(
            "test".into(),
            "bucket",
            Some("5h".into()),
            Some(0.5),
            Some(now - Duration::minutes(1)),
            vec![],
            now,
        );
        assert_eq!(
            observation.countdown(now).as_deref(),
            Some("refresh window elapsed")
        );
        observation.reset_at = Some(now + Duration::hours(2) + Duration::minutes(5));
        assert_eq!(observation.countdown(now).as_deref(), Some("2h 5m"));
    }

    #[test]
    fn rounding_is_consistent_and_clamped() {
        assert_eq!(round_percent(0.964), 96);
        assert_eq!(round_percent(0.965), 97);
        assert_eq!(round_percent(-0.2), 0);
        assert_eq!(round_percent(1.4), 100);
    }

    #[test]
    fn missing_remaining_is_never_zero() {
        let now = Utc::now();
        let obs = QuotaObservation::antigravity_group(
            "test".into(),
            "bucket",
            Some("5h".into()),
            None,
            None,
            vec![],
            now,
        );
        assert_eq!(obs.remaining_fraction, None);
        assert_eq!(obs.remaining_percent(), None);
        assert_eq!(obs.freshness, Freshness::Unavailable);
    }

    #[test]
    fn multi_account_gemini_ingest_keeps_accounts_independent() {
        let mut store = CompanionStore::default();
        let now = Utc::now();
        let p0 = CompanionObservationPayload {
            provider: "gemini".into(),
            account_index: 0,
            account_hint: Some("acct1@example.com".into()),
            subscription_tier: Some("Pro".into()),
            observed_at: now,
            source: "zen-companion:qpEbW".into(),
            stream_miss: false,
            windows: vec![
                CompanionWindowPayload {
                    window: "5h".into(),
                    category: "Current".into(),
                    used_fraction: Some(0.0),
                    remaining_fraction: Some(1.0),
                    reset_at: Some(now + Duration::hours(3)),
                },
                CompanionWindowPayload {
                    window: "weekly".into(),
                    category: "Weekly".into(),
                    used_fraction: Some(0.04),
                    remaining_fraction: Some(0.96),
                    reset_at: Some(now + Duration::days(1)),
                },
            ],
        };
        let p1 = CompanionObservationPayload {
            provider: "gemini".into(),
            account_index: 1,
            account_hint: Some("acct2@example.com".into()),
            subscription_tier: Some("Pro".into()),
            observed_at: now,
            source: "zen-companion:qpEbW".into(),
            stream_miss: false,
            windows: vec![CompanionWindowPayload {
                window: "5h".into(),
                category: "Current".into(),
                used_fraction: Some(0.25),
                remaining_fraction: Some(0.75),
                reset_at: Some(now + Duration::hours(4)),
            }],
        };
        assert_eq!(ingest_companion_payload(&mut store, p0), 2);
        assert_eq!(ingest_companion_payload(&mut store, p1), 1);
        assert_eq!(store.observations.len(), 3);
        let acct0: Vec<_> = store
            .observations
            .iter()
            .filter(|o| o.account_id.as_deref() == Some("google:u/0"))
            .collect();
        let acct1: Vec<_> = store
            .observations
            .iter()
            .filter(|o| o.account_id.as_deref() == Some("google:u/1"))
            .collect();
        assert_eq!(acct0.len(), 2);
        assert_eq!(acct1.len(), 1);
        assert_eq!(acct1[0].remaining_percent(), Some(75));
    }

    #[test]
    fn claude_stream_miss_sets_flag_without_fabricating_zero() {
        let mut store = CompanionStore::default();
        let now = Utc::now();
        let p = CompanionObservationPayload {
            provider: "claude".into(),
            account_index: 0,
            account_hint: None,
            subscription_tier: Some("Free".into()),
            observed_at: now,
            source: "zen-companion:stream-limit".into(),
            stream_miss: true,
            windows: vec![],
        };
        assert_eq!(ingest_companion_payload(&mut store, p), 0);
        assert!(store.claude_stream_miss);
        assert!(store.observations.is_empty());
    }
}
