use chrono::{DateTime, Utc};
use quotum_core::QuotaObservation;
use serde::Deserialize;
use std::path::PathBuf;
use std::process::Command;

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

pub fn antigravity_usage() -> Result<Vec<QuotaObservation>, String> {
    let output = Command::new("agy")
        .args(["usage", "--json"])
        .output()
        .map_err(|e| format!("could not execute agy: {e}"))?;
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
}
#[derive(Debug, Deserialize)]
struct CodexRateLimit {
    primary_window: Option<CodexWindow>,
    secondary_window: Option<CodexWindow>,
}
#[derive(Debug, Deserialize)]
struct CodexWindow {
    used_percent: Option<f64>,
    reset_at: Option<i64>,
}

pub fn codex_usage() -> Result<Vec<QuotaObservation>, String> {
    let codex_home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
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
    let usage: CodexUsage = response
        .json()
        .map_err(|e| format!("invalid Codex usage response: {e}"))?;
    let observed_at = Utc::now();
    let mut output = Vec::new();
    if let Some(limits) = usage.rate_limit {
        if let Some(window) = limits.primary_window {
            output.push(codex_observation(
                "Five-hour",
                "5h",
                window,
                usage.plan_type.as_deref(),
                observed_at,
            ));
        }
        if let Some(window) = limits.secondary_window {
            output.push(codex_observation(
                "Weekly",
                "weekly",
                window,
                usage.plan_type.as_deref(),
                observed_at,
            ));
        }
    }
    Ok(output)
}

fn codex_observation(
    category: &str,
    window: &str,
    limit: CodexWindow,
    tier: Option<&str>,
    observed_at: chrono::DateTime<Utc>,
) -> QuotaObservation {
    let used = limit.used_percent.map(|v| (v / 100.0).clamp(0.0, 1.0));
    let remaining = used.map(|v| 1.0 - v);
    let reset_at = limit
        .reset_at
        .and_then(|timestamp| chrono::DateTime::from_timestamp(timestamp, 0));
    QuotaObservation {
        provider: "chatgpt-codex".into(),
        account_id: None,
        shared_pool_id: Some("chatgpt-codex:shared".into()),
        subscription_tier: tier.map(str::to_string),
        applicable_models: vec!["Codex".into()],
        category: category.into(),
        window: Some(window.into()),
        used_fraction: used,
        remaining_fraction: remaining,
        reset_at,
        replenishment: None,
        observed_at,
        source: "Codex local OAuth / wham/usage".into(),
        freshness: quotum_core::Freshness::Fresh,
        reset_precision: if reset_at.is_some() {
            quotum_core::Precision::Exact
        } else {
            quotum_core::Precision::Unavailable
        },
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

#[cfg(test)]
mod tests {
    use super::{parse_antigravity_json, parse_models};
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
    fn malformed_json_is_rejected() {
        assert!(parse_antigravity_json(br#"{"status":"SUCCESS","command":"broken"}"#).is_err());
    }

    #[test]
    fn unsuccessful_status_is_rejected() {
        let fixture = br#"{"status":"FAILED","command":{"data":{"groups":[]}}}"#;
        assert!(parse_antigravity_json(fixture).is_err());
    }
}
