use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Freshness {
    Fresh,
    Stale,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Precision {
    Exact,
    Estimated,
    Unavailable,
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
    pub used_fraction: Option<f64>,
    pub remaining_fraction: Option<f64>,
    pub reset_at: Option<DateTime<Utc>>,
    pub replenishment: Option<String>,
    pub observed_at: DateTime<Utc>,
    pub source: String,
    pub freshness: Freshness,
    pub reset_precision: Precision,
}

impl QuotaObservation {
    pub fn antigravity_group(
        group: String,
        bucket: &str,
        window: Option<String>,
        remaining: Option<f64>,
        reset_at: Option<DateTime<Utc>>,
        models: Vec<String>,
        observed_at: DateTime<Utc>,
    ) -> Self {
        Self {
            provider: "antigravity".into(),
            account_id: None,
            shared_pool_id: Some(format!("antigravity:{group}")),
            subscription_tier: None,
            applicable_models: models,
            category: bucket.to_string(),
            window,
            used_fraction: remaining.map(|r| (1.0 - r).clamp(0.0, 1.0)),
            remaining_fraction: remaining,
            reset_at,
            replenishment: None,
            observed_at,
            source: "agy usage --json".into(),
            freshness: Freshness::Fresh,
            reset_precision: if reset_at.is_some() {
                Precision::Exact
            } else {
                Precision::Unavailable
            },
        }
    }
}
