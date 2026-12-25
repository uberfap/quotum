use chrono::{DateTime, Utc};
use quotum_core::QuotaObservation;
use serde::Deserialize;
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
