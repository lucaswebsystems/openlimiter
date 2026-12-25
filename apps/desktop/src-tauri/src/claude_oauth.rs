use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};

use crate::cache_write::CacheWriter;
use crate::native_snapshot::{
    future_rfc3339, iso_from_epoch_ms, write_report_with, CacheReport, ConnectorLabels, Snapshot,
    SnapshotWindow,
};
use crate::net::{fetch_endpoint, NetError, ProviderEndpoint, ReqwestTransport, Transport};
use crate::provider_detection::{
    DetectedCredentialError, DetectedProviderId, DetectedSecret, DetectionStore,
};
use crate::reader_registry::AuthApplication;
use crate::request_policy::{GateRejection, RequestPolicy};

/// How often Claude is read after a success: five minutes, Claude only.
/// TypeScript twin: `CLAUDE_ACQUISITION_INTERVAL_SECONDS` in cadence.ts.
fn refresh_seconds() -> u64 {
    crate::reader_registry::desktop_seconds("CLAUDE", "")
}
/// A shape this build does not read waits the ordinary fifteen minutes, the
/// failure backoff it always had. TypeScript twin: `backoffSecondsFor("drift")`.
const DRIFT_BACKOFF_SECONDS: u64 = 900;
pub const RATE_LIMIT_BACKOFF_SECONDS: u64 = 60;
pub const BLOCKED_BACKOFF_SECONDS: u64 = 86_400;
const MAX_THROTTLE_ENTRIES: usize = 128;
const CLOCK_SKEW_SECONDS: u64 = 3_600;

/// When the read after a success is due: five minutes on, or the next reset
/// still ahead of this read when it comes first, so a window that turns over
/// is read as it turns over. TypeScript twin: `nextSuccessInstant`, and both
/// read `claude-poll-vectors.json`.
pub(crate) fn success_deadline_ms(now_ms: u64, resets: impl IntoIterator<Item = u64>) -> u64 {
    resets
        .into_iter()
        .filter(|reset| *reset > now_ms)
        .fold(now_ms.saturating_add(refresh_seconds().saturating_mul(1_000)), u64::min)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaudeOauthFailure {
    Timeout,
    Connect,
    Tls,
    TooLarge,
    Protocol,
    ProviderResponse,
    RateLimited,
    ProviderBlocked,
    Drift,
    Cache,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaudeFallback {
    Statusline,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ClaudeOauthOutcome {
    CacheCommitted {
        account_id: String,
        /// When the next read is due, by `success_deadline_ms`.
        #[serde(skip)]
        next_read_at: u64,
    },
    Cached {
        account_id: String,
        retry_at: String,
    },
    ReopenCli {
        account_id: String,
        message: String,
    },
    Fallback {
        account_id: String,
        reason: ClaudeOauthFailure,
        fallback: ClaudeFallback,
        retry_at: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        retry_after_seconds: Option<u64>,
        message: String,
    },
    Failed {
        account_id: String,
        reason: ClaudeOauthFailure,
    },
}

impl ClaudeOauthOutcome {
    fn fallback(account_id: &str, reason: ClaudeOauthFailure, retry_at: Option<String>) -> Self {
        Self::Fallback {
            account_id: account_id.to_string(),
            reason,
            fallback: ClaudeFallback::Statusline,
            retry_at,
            retry_after_seconds: None,
            message: "Claude usage could not be read. The last reading stays until the next read."
                .to_string(),
        }
    }

    fn rate_limited(
        account_id: &str,
        retry_at: Option<String>,
        retry_after_seconds: Option<u64>,
    ) -> Self {
        Self::Fallback {
            account_id: account_id.to_string(),
            reason: ClaudeOauthFailure::RateLimited,
            fallback: ClaudeFallback::Statusline,
            retry_at,
            retry_after_seconds,
            message: "Claude usage could not be read. The last reading stays until the next read."
                .to_string(),
        }
    }

    fn reopen(account_id: &str) -> Self {
        Self::ReopenCli {
            account_id: account_id.to_string(),
            message: "Reopen Claude Code to refresh this login.".to_string(),
        }
    }
}

#[derive(Default)]
pub struct ClaudeOauthRuntime {
    next_allowed: Mutex<BTreeMap<String, u64>>,
    attempts: Mutex<BTreeMap<String, u32>>,
    refusal_revisions: Mutex<BTreeMap<String, String>>,
}

impl ClaudeOauthRuntime {
    fn observe_revision(&self, account_id: &str, revision: &str) {
        if let Ok(mut refusals) = self.refusal_revisions.lock() {
            if refusals
                .get(account_id)
                .is_some_and(|previous| previous != revision)
            {
                refusals.remove(account_id);
                if let Ok(mut entries) = self.next_allowed.lock() {
                    entries.remove(account_id);
                }
                if let Ok(mut attempts) = self.attempts.lock() {
                    attempts.remove(account_id);
                }
            }
        }
    }

    fn refuse(&self, account_id: &str, revision: &str, now_ms: u64) -> u64 {
        if let Ok(mut refusals) = self.refusal_revisions.lock() {
            if let Ok(entries) = self.next_allowed.lock() {
                refusals
                    .retain(|account, _| entries.get(account).is_some_and(|next| *next > now_ms));
            }
            refusals.insert(account_id.to_string(), revision.to_string());
        }
        self.postpone(account_id, now_ms, BLOCKED_BACKOFF_SECONDS)
    }

    fn retry(&self, account_id: &str, now_ms: u64, server: Option<u64>) -> u64 {
        let attempt = self
            .attempts
            .lock()
            .ok()
            .map(|mut attempts| {
                let entry = attempts.entry(account_id.to_string()).or_default();
                let attempt = *entry;
                *entry = entry.saturating_add(1);
                attempt
            })
            .unwrap_or(0);
        let decision = crate::request_policy::retry_decision(
            attempt,
            server.map(|seconds| now_ms.saturating_add(seconds.saturating_mul(1000))),
            now_ms,
            0,
            7 * 86_400,
        );
        self.postpone(
            account_id,
            now_ms,
            (decision.next_allowed_at - now_ms) / 1000,
        )
    }
    fn begin(&self, account_id: &str, now_ms: u64) -> Result<(), u64> {
        let mut entries = self.next_allowed.lock().map_err(|_| now_ms)?;
        if let Some(next) = entries.get(account_id).copied() {
            if now_ms < next {
                return Err(next);
            }
        }
        if entries.len() >= MAX_THROTTLE_ENTRIES {
            entries.retain(|_, next| *next > now_ms);
        }
        if entries.len() >= MAX_THROTTLE_ENTRIES {
            let first = entries.keys().next().cloned();
            if let Some(first) = first {
                entries.remove(&first);
            }
        }
        entries.insert(
            account_id.to_string(),
            now_ms.saturating_add(refresh_seconds().saturating_mul(1_000)),
        );
        Ok(())
    }

    fn postpone(&self, account_id: &str, now_ms: u64, seconds: u64) -> u64 {
        let next = now_ms.saturating_add(seconds.saturating_mul(1_000));
        if let Ok(mut entries) = self.next_allowed.lock() {
            entries.insert(account_id.to_string(), next);
        }
        next
    }
}

fn labels() -> ConnectorLabels {
    ConnectorLabels {
        credential_origin: "official-local-tool".to_string(),
        data_interface_status: "internal-endpoint".to_string(),
        automation_risk: "high".to_string(),
        verification: "UNVERIFIED".to_string(),
        verification_evidence: None,
    }
}

/// The length of the session window, in seconds.
const FIVE_HOUR_SECONDS: u64 = 18_000;

/// The length of every weekly window, in seconds.
const SEVEN_DAY_SECONDS: u64 = 604_800;

/// Every root window this build names, with the meter code it keeps.
///
/// This list is an ORDER as much as a vocabulary. The meters leave this parse
/// in the order written here, then the root buckets this build does not name,
/// then the model scoped entries of `limits`, then extra usage. A stable order
/// is what stops a redraw reshuffling the rows under somebody's pointer, and a
/// second parse of one payload has to name the same meters in the same places.
const ROOT_WINDOWS: [(&str, &str, u64); 5] = [
    ("five_hour", "FIVE_HOUR", FIVE_HOUR_SECONDS),
    ("seven_day", "SEVEN_DAY", SEVEN_DAY_SECONDS),
    ("seven_day_opus", "SEVEN_DAY_OPUS", SEVEN_DAY_SECONDS),
    ("seven_day_sonnet", "SEVEN_DAY_SONNET", SEVEN_DAY_SECONDS),
    (
        "seven_day_oauth_apps",
        "SEVEN_DAY_OAUTH_APPS",
        SEVEN_DAY_SECONDS,
    ),
];

/// The prefix a weekly root key carries before the model it is scoped to.
const WEEKLY_KEY_PREFIX: &str = "seven_day_";

/// The prefix a model scoped meter code carries.
const WEEKLY_METER_PREFIX: &str = "SEVEN_DAY_";
const CLAUDE_WEEKLY_FAMILIES: [&str; 4] = ["FABLE", "OPUS", "SONNET", "HAIKU"];

/// The `limits` kind that states one model's own weekly allowance.
const WEEKLY_SCOPED_KIND: &str = "weekly_scoped";

/// The two root keys that are not windows.
const LIMITS_KEY: &str = "limits";
const EXTRA_USAGE_KEY: &str = "extra_usage";

/// The meter the paid overflow allowance is reported as.
const EXTRA_USAGE_METER: &str = "EXTRA_USAGE";

/// Longest meter code the cache accepts, mirroring `safe_identifier` in
/// `native_snapshot.rs`.
const MAX_METER_BYTES: usize = 32;
const MAX_METER_SOURCE_BYTES: usize = 64;

/// Largest amount the cache accepts on a row, mirroring `MAX_AMOUNT` there.
const MAX_EXTRA_USAGE_AMOUNT: f64 = 1_000_000.0;

/// The only currency the cache keeps amounts in.
const CACHE_CURRENCY: &str = "USD";

/// How far ahead a bucket of unstated length may reset: a year, the same bound
/// `scripts/sanitize-capture.mjs` holds every countdown it keeps to.
const UNKNOWN_WINDOW_MAX_AHEAD_SECONDS: u64 = 31_536_000;

/// The shape of one bucket's window, and how far ahead its reset may fall.
#[derive(Clone, Copy)]
struct BucketWindow {
    kind: &'static str,
    duration_seconds: Option<u64>,
}

impl BucketWindow {
    /// A window whose length the endpoint states.
    const fn rolling(duration_seconds: u64) -> Self {
        Self {
            kind: "rolling",
            duration_seconds: Some(duration_seconds),
        }
    }

    /// The paid overflow allowance: a budget with a billing period, and the
    /// endpoint states neither its length nor when it turns over.
    const BILLING_PERIOD: Self = Self {
        kind: "unknown",
        duration_seconds: None,
    };

    fn maximum_ahead(self) -> u64 {
        match self.duration_seconds {
            Some(seconds) if seconds == SEVEN_DAY_SECONDS => {
                seconds.saturating_add(CLOCK_SKEW_SECONDS)
            }
            Some(seconds) => seconds.saturating_mul(2).saturating_add(CLOCK_SKEW_SECONDS),
            None => UNKNOWN_WINDOW_MAX_AHEAD_SECONDS,
        }
    }
}

/// Name a dropped bucket in a development build, and nothing in a shipped one.
///
/// One bucket that does not hold together is dropped ALONE now rather than
/// taking the whole read with it, which is the right behaviour and is also
/// silent, so a development build says which bucket went. Only this file's own
/// vocabulary reaches the stream: `stage` is a literal from the call sites
/// below and `meter` is a code this parse already validated, so nothing a
/// provider wrote can be printed by this.
fn dropped(stage: &str, meter: &str) {
    #[cfg(debug_assertions)]
    eprintln!("openlimiter: claude usage dropped a {stage} bucket ({meter})");
    #[cfg(not(debug_assertions))]
    let _ = (stage, meter);
}

fn percentage(value: Option<&Value>) -> Option<f64> {
    let value = value?.as_f64()?;
    (value.is_finite() && (0.0..=100.0).contains(&value)).then_some(value)
}

fn amount(value: Option<&Value>) -> Option<f64> {
    let value = value?.as_f64()?;
    (value.is_finite() && (0.0..=MAX_EXTRA_USAGE_AMOUNT).contains(&value)).then_some(value)
}

/// Fold a provider's own name for a bucket into one upper snake token.
///
/// Anything that is not a letter or a digit becomes a separator, so
/// `cinder_cove` becomes `CINDER_COVE` and a display name like `Claude Opus
/// 4.5` becomes `CLAUDE_OPUS_4_5`. A name with nothing alphanumeric in it
/// yields nothing rather than an empty code.
fn upper_snake(name: &str) -> Option<String> {
    let mut token = String::with_capacity(name.len());
    let mut separated = false;
    for character in name.chars() {
        if character.is_ascii_alphanumeric() {
            if separated && !token.is_empty() {
                token.push('_');
            }
            separated = false;
            token.push(character.to_ascii_uppercase());
        } else {
            separated = true;
        }
    }
    (!token.is_empty()).then_some(token)
}

/// Turn a bucket's name into a meter code the cache will accept, or nothing.
///
/// The cache's identifier rule is narrow on purpose: uppercase letters, digits
/// and underscores, a letter first, thirty two bytes at most. A name that
/// cannot survive that is refused rather than trimmed, because a trimmed code
/// no longer names the bucket it came from.
fn meter_code(prefix: &str, name: &str) -> Option<String> {
    if name.is_empty()
        || name.len() > MAX_METER_SOURCE_BYTES
        || !name.bytes().all(|byte| (0x20..=0x7e).contains(&byte))
    {
        return None;
    }
    let code = format!("{prefix}{}", upper_snake(name)?);
    let mut bytes = code.bytes();
    let starts_with_letter = bytes.next().is_some_and(|byte| byte.is_ascii_uppercase());
    (starts_with_letter
        && code.len() <= MAX_METER_BYTES
        && bytes.all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_'))
    .then_some(code)
}

fn weekly_root_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    if matches!(key.as_str(), "seven_day" | "seven_day_oauth_apps") {
        return true;
    }
    let Some(rest) = key.strip_prefix("seven_day_") else {
        return false;
    };
    CLAUDE_WEEKLY_FAMILIES.iter().any(|family| {
        let family = family.to_ascii_lowercase();
        if rest == family { return true; }
        let Some(suffix) = rest.strip_prefix(&(family.clone() + "_"))
            .or_else(|| rest.strip_prefix(&(family + "-"))) else { return false; };
        !suffix.is_empty() && suffix.split(['_', '-']).all(|part| {
            !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
    })
}

fn weekly_family_code(display_name: &str) -> Option<String> {
    let code = upper_snake(display_name)?;
    CLAUDE_WEEKLY_FAMILIES
        .iter()
        .any(|family| code == *family || code.starts_with(&format!("{family}_")))
        .then_some(code)
}

/// One cache row, built from a reading that already passed its own bounds.
fn snapshot(
    meter: &str,
    value: f64,
    window: BucketWindow,
    reset_at: Option<String>,
    now_ms: u64,
    account_id: &str,
) -> Option<Snapshot> {
    let ttl = crate::reader_registry::freshness_seconds("CLAUDE", meter, "desktop", "internal_payload");
    Some(Snapshot {
        provider: "CLAUDE".to_string(),
        meter: meter.to_string(),
        value,
        unit: "PERCENT".to_string(),
        window: SnapshotWindow {
            kind: window.kind.to_string(),
            duration_seconds: window.duration_seconds,
        },
        reset_at,
        source: "internal_payload".to_string(),
        precision: "exact".to_string(),
        observed_at: iso_from_epoch_ms(now_ms)?,
        /* The status line reads this stored expiry as is, so it carries the
        Claude horizon the shared data rules apply everywhere else. */
        expires_at: iso_from_epoch_ms(now_ms.saturating_add(ttl * 1_000))?,
        labels: labels(),
        used_amount: None,
        limit_amount: None,
        currency: None,
        account_id: Some(account_id.to_string()),
        account_label: None,
        writer: None,
        kind: None,
        availability: None,
        retry_at: None,
        provenance: Some(serde_json::json!({
            "observedVia": "remote_http",
            "sourceKind": "remote_api"
        })),
    })
}

/// Read one bucket: a percentage under `percent_key`, and a reset that is
/// ahead of this clock but not further ahead than its own window allows.
///
/// The root windows spell the percentage `utilization` and the scoped entries
/// of `limits` spell it `percent`; nothing else about them differs, so one
/// function reads both.
fn parse_reading(
    bucket: &Map<String, Value>,
    percent_key: &str,
    meter: &str,
    window: BucketWindow,
    now_ms: u64,
    account_id: &str,
) -> Option<Snapshot> {
    let value = percentage(bucket.get(percent_key))?;
    let reset_at = future_rfc3339(
        bucket.get("resets_at")?.as_str()?,
        now_ms,
        window.maximum_ahead(),
    )?;
    snapshot(meter, value, window, Some(reset_at), now_ms, account_id)
}

/// How full the paid overflow allowance is, capped at full.
///
/// Extra usage is the ONE meter here that can honestly read past its own
/// limit. The allowance is a budget a working session can overrun between two
/// polls, and the endpoint keeps counting once it does, so an overspend is a
/// real reading rather than a malformed one. It is reported full, which is the
/// truthful end of the bar, and the exact dollars ride along beside it. A root
/// window claiming more than a hundred percent is a different thing entirely,
/// a percentage that cannot be one, and still costs its own bucket.
fn extra_usage_percent(
    extra: &Map<String, Value>,
    used: Option<f64>,
    limit: Option<f64>,
) -> Option<f64> {
    for field in ["used_percentage", "utilization", "percent"] {
        if let Some(stated) = percentage(extra.get(field)) {
            return Some(stated);
        }
    }
    let (used, limit) = (used?, limit?);
    if limit <= 0.0 {
        return None;
    }
    let percent = used / limit * 100.0;
    percent.is_finite().then(|| percent.min(100.0))
}

/// The paid overflow allowance, as a percentage carrying its own dollars.
///
/// The row is a percentage like every other meter, which is what the bands and
/// the bars read, and the dollars ride along in the amount fields the cache
/// already has. They are attached in the currency the cache keeps amounts in,
/// and both are attached or neither, because that is the only shape
/// `normalize_snapshot` accepts. It applies its own rule to them on the way to
/// disk and drops an amount pair it cannot vouch for, which is its business:
/// what this parse owes the caller is the figures the endpoint stated.
fn parse_extra_usage(
    extra: &Map<String, Value>,
    now_ms: u64,
    account_id: &str,
) -> Option<Snapshot> {
    let used = amount(
        ["used_amount", "used_credits", "used"]
            .iter()
            .find_map(|field| extra.get(*field)),
    );
    let limit = amount(
        [
            "limit_amount",
            "limit_credits",
            "monthly_limit",
            "limit",
            "cap",
        ]
        .iter()
        .find_map(|field| extra.get(*field)),
    );
    let value = extra_usage_percent(extra, used, limit)?;
    let currency = match extra.get("currency") {
        None => Some(CACHE_CURRENCY.to_string()),
        Some(value) => value
            .as_str()
            .map(str::to_ascii_uppercase)
            .filter(|currency| currency == CACHE_CURRENCY),
    };
    let reset_at = extra.get("resets_at").and_then(|value| {
        let horizon = 2_678_400 * 2 + CLOCK_SKEW_SECONDS;
        if let Some(seconds) = value.as_f64() {
            return crate::native_snapshot::future_epoch_seconds(seconds, now_ms, Some(horizon));
        }
        let text = value.as_str()?.trim();
        if (9..=13).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit()) {
            let seconds = text.parse::<f64>().ok()? / if text.len() == 13 { 1_000.0 } else { 1.0 };
            return crate::native_snapshot::future_epoch_seconds(seconds, now_ms, Some(horizon));
        }
        future_rfc3339(text, now_ms, horizon)
    });
    let mut row = snapshot(
        EXTRA_USAGE_METER,
        value,
        BucketWindow::BILLING_PERIOD,
        reset_at,
        now_ms,
        account_id,
    )?;
    if let (Some(used), Some(limit), Some(currency)) = (used, limit, currency) {
        row.used_amount = Some(used);
        row.limit_amount = Some(limit);
        row.currency = Some(currency);
    }
    Some(row)
}

/// The account's usage, one meter per bucket the endpoint states.
///
/// WHY EVERY BUCKET IS READ INDEPENDENTLY. This used to demand `five_hour` and
/// `seven_day`, loop a literal list of two model windows, and abandon the
/// whole read through `?` the moment any one of them did not parse. An account
/// whose plan reports its weekly allowance per model, and no session window,
/// therefore showed NOTHING at all, and one malformed optional bucket erased
/// every good bucket beside it. So there are no required buckets left: each
/// one is read on its own, a bucket that does not hold together is dropped
/// alone, and the read fails only when nothing survived to report.
///
/// Four sources, in one fixed order:
///
///   the root windows this build names, keeping their own meter codes
///   every other root object carrying a `utilization` and a `resets_at`,
///     which keeps a bucket the endpoint adds next month readable today
///   the model scoped entries of `limits`, which is where a weekly allowance
///     for one model arrives with a display name rather than a fixed key
///   `extra_usage`, when the account has the paid overflow enabled
///
/// A model stated twice, once as a root key and once in `limits`, is reported
/// once. The root bucket wins because its meter code is one this build names
/// and the UI already labels, and a display name that renames the same model
/// would otherwise open a second bar for the same allowance.
pub fn parse_usage(body: &str, now_ms: u64, account_id: &str) -> Option<Vec<Snapshot>> {
    read_usage(body, now_ms, account_id).rows
}

/// One read of a usage document: its rows, and whether it stated its whole
/// weekly set. Not complete when nothing was read, or when a weekly bucket it
/// names (a weekly root key, or a weekly_scoped entry for a family this build
/// knows) was there and failed validation; a null bucket, and anything
/// outside the allowlist, does not count. Only a complete read may replace
/// the stored weekly set (hotfix 2.1.5 fix 4). TypeScript twin: claude.ts
/// claudeWeeklySetComplete.
pub(crate) struct UsageRead {
    pub(crate) rows: Option<Vec<Snapshot>>,
    pub(crate) weekly_complete: bool,
}

pub(crate) fn read_usage(body: &str, now_ms: u64, account_id: &str) -> UsageRead {
    let mut complete = true;
    let rows = parse_document(body, now_ms, account_id, &mut complete);
    UsageRead { weekly_complete: complete && rows.is_some(), rows }
}

fn parse_document(
    body: &str,
    now_ms: u64,
    account_id: &str,
    complete: &mut bool,
) -> Option<Vec<Snapshot>> {
    let root: Value = serde_json::from_str(body).ok()?;
    let root = root.as_object()?;
    let mut rows: Vec<Snapshot> = Vec::new();
    let mut taken: BTreeSet<String> = BTreeSet::new();
    let mut root_models: BTreeSet<String> = BTreeSet::new();

    for (key, meter, duration_seconds) in ROOT_WINDOWS {
        let Some(bucket) = root
            .iter()
            .find(|(candidate, value)| candidate.eq_ignore_ascii_case(key) && !value.is_null())
            .map(|(_, value)| value)
        else {
            continue;
        };
        let parsed = bucket.as_object().and_then(|bucket| {
            parse_reading(
                bucket,
                "utilization",
                meter,
                BucketWindow::rolling(duration_seconds),
                now_ms,
                account_id,
            )
        });
        let Some(row) = parsed else {
            dropped("root window", meter);
            *complete &= !meter.starts_with("SEVEN_DAY");
            continue;
        };
        if taken.insert(meter.to_string()) {
            if let Some(model) = key.strip_prefix(WEEKLY_KEY_PREFIX) {
                root_models.insert(model.to_ascii_lowercase());
            }
            rows.push(row);
        }
    }

    for (key, value) in root {
        let named = ROOT_WINDOWS
            .iter()
            .any(|(root_key, _, _)| root_key.eq_ignore_ascii_case(key));
        if named || key == LIMITS_KEY || key == EXTRA_USAGE_KEY {
            continue;
        }
        let normalized_key = key.to_ascii_lowercase();
        if !weekly_root_key(&normalized_key) && normalized_key != "five_hour" {
            continue;
        }
        /* A weekly bucket that is there and does not hold together makes the
        weekly set incomplete; a null one is simply absent. */
        let weekly = weekly_root_key(&normalized_key);
        let Some(bucket) = value.as_object() else {
            *complete &= !weekly || value.is_null();
            continue;
        };
        if !bucket.contains_key("utilization") || !bucket.contains_key("resets_at") {
            *complete &= !weekly;
            continue;
        }
        let Some(meter) = (if normalized_key == "five_hour" {
            Some("FIVE_HOUR".to_string())
        } else {
            normalized_key.strip_prefix(WEEKLY_KEY_PREFIX)
                .and_then(|family| meter_code(WEEKLY_METER_PREFIX, family))
        }) else {
            dropped("unnamed root window", "unnamed");
            continue;
        };
        let window = if weekly_root_key(&normalized_key) {
            BucketWindow::rolling(604_800)
        } else if normalized_key == "five_hour" {
            BucketWindow::rolling(18_000)
        } else {
            continue;
        };
        let Some(row) = parse_reading(bucket, "utilization", &meter, window, now_ms, account_id)
        else {
            dropped("unnamed root window", &meter);
            *complete &= !weekly;
            continue;
        };
        if taken.insert(meter) {
            rows.push(row);
        }
    }

    for entry in root
        .get(LIMITS_KEY)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        if entry.get("kind").and_then(Value::as_str) != Some(WEEKLY_SCOPED_KIND) {
            continue;
        }
        let Some(display_name) = entry
            .get("scope")
            .and_then(Value::as_object)
            .and_then(|scope| scope.get("model"))
            .and_then(Value::as_object)
            .and_then(|model| model.get("display_name"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let Some(model) = weekly_family_code(display_name) else {
            dropped("model scoped", "unnamed");
            continue;
        };
        let Some(meter) = meter_code(WEEKLY_METER_PREFIX, &model) else {
            dropped("model scoped", "unnamed");
            continue;
        };
        if root_models.contains(&model.to_ascii_lowercase()) || taken.contains(&meter) {
            continue;
        }
        let Some(row) = parse_reading(
            entry,
            "percent",
            &meter,
            BucketWindow::rolling(SEVEN_DAY_SECONDS),
            now_ms,
            account_id,
        ) else {
            dropped("model scoped", &meter);
            *complete = false;
            continue;
        };
        taken.insert(meter);
        rows.push(row);
    }

    if let Some(extra) = root.get(EXTRA_USAGE_KEY).and_then(Value::as_object) {
        if extra.get("is_enabled").and_then(Value::as_bool) != Some(false) {
            match parse_extra_usage(extra, now_ms, account_id) {
                Some(row) if taken.insert(EXTRA_USAGE_METER.to_string()) => rows.push(row),
                Some(_) => {}
                None => dropped("extra usage", EXTRA_USAGE_METER),
            }
        }
    }

    (!rows.is_empty()).then_some(rows)
}

fn net_failure(error: NetError) -> ClaudeOauthFailure {
    match error {
        NetError::Timeout => ClaudeOauthFailure::Timeout,
        NetError::Connect => ClaudeOauthFailure::Connect,
        NetError::Tls => ClaudeOauthFailure::Tls,
        NetError::TooLarge => ClaudeOauthFailure::TooLarge,
        NetError::Protocol => ClaudeOauthFailure::Protocol,
    }
}

async fn commit_report(
    writer: Arc<CacheWriter>,
    account_id: String,
    report: CacheReport,
    weekly_complete: bool,
) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        write_report_with(&writer, "CLAUDE", Some(&account_id), report, weekly_complete)
    })
    .await
    .is_ok_and(|result| result.is_ok())
}

#[cfg(test)]
async fn collect_with_secret<T: Transport>(
    runtime: &ClaudeOauthRuntime,
    transport: &T,
    writer: Arc<CacheWriter>,
    account_id: &str,
    secret: &DetectedSecret,
    now_ms: u64,
) -> ClaudeOauthOutcome {
    collect_with_reread(
        runtime,
        &RequestPolicy::at(None),
        transport,
        writer,
        account_id,
        secret,
        now_ms,
        || None,
    )
    .await
}

/// One read with `secret`. `reread` reads Claude Code's store again, for the
/// one moment a 401 needs it. `policy` is told which login every request
/// carries, so a refusal is recorded against the one actually refused.
async fn collect_with_reread<T: Transport>(
    runtime: &ClaudeOauthRuntime,
    policy: &RequestPolicy,
    transport: &T,
    writer: Arc<CacheWriter>,
    account_id: &str,
    secret: &DetectedSecret,
    now_ms: u64,
    reread: impl Fn() -> Option<DetectedSecret>,
) -> ClaudeOauthOutcome {
    runtime.observe_revision(account_id, &secret.credential_revision);
    if crate::poll_identity::credential_expired(&secret.access_token, now_ms) {
        let _ = writer.record_availability(
            "CLAUDE",
            Some(account_id),
            "expired_credentials",
            None,
            now_ms,
        );
        return ClaudeOauthOutcome::reopen(account_id);
    }
    if let Err(retry_ms) = runtime.begin(account_id, now_ms) {
        return ClaudeOauthOutcome::Cached {
            account_id: account_id.to_string(),
            retry_at: iso_from_epoch_ms(retry_ms)
                .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string()),
        };
    }
    let mut rotated: Option<DetectedSecret> = None;
    let response = loop {
        let current = rotated.as_ref().unwrap_or(secret);
        policy.carrying_revision(&current.credential_revision);
        let fetched = fetch_endpoint(
            transport,
            ProviderEndpoint::ClaudeOauthUsage,
            AuthApplication::ClaudeOauthBearer,
            &current.access_token,
            None,
        )
        .await;
        /* A response that comes back after another process took the shared
        lease is that process's read now. Losing ownership is a cancellation,
        never a failure: whatever came back is not classified, written or
        scheduled, and the lease and deadline the other process holds are left
        alone (hotfix 2.1.5 fix 5 and round 2 fix 2). TypeScript twin:
        runner.ts attempt and the lease loop. */
        if !policy.still_owns_shared() {
            return ClaudeOauthOutcome::Cached {
                account_id: account_id.to_string(),
                retry_at: iso_from_epoch_ms(now_ms)
                    .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string()),
            };
        }
        let response = match fetched {
            Ok(response) => response,
            Err(error) => {
                runtime.retry(account_id, now_ms, None);
                return ClaudeOauthOutcome::Failed {
                    account_id: account_id.to_string(),
                    reason: net_failure(error),
                };
            }
        };
        /* A 401 can race Claude Code refreshing its own login: the token sent
        lapsed a moment before the new one reached the store. When the store
        now holds a different credential, it is asked once, before anything is
        recorded against the old one. */
        if response.status == 401 && rotated.is_none() {
            rotated = reread().filter(|fresh| {
                fresh.credential_revision != secret.credential_revision
                    && !crate::poll_identity::credential_expired(&fresh.access_token, now_ms)
            });
            if rotated.is_some() {
                continue;
            }
        }
        break response;
    };
    let secret = rotated.as_ref().unwrap_or(secret);
    match response.status {
        200..=299 => {
            if let Ok(mut attempts) = runtime.attempts.lock() {
                attempts.remove(account_id);
            }
            /* An answer this build cannot read is a flag like any other
            failure: the readings stay and age, and no suppression withdraws
            them (2.1.7). TypeScript twin: runner.ts readOne. */
            let read = response.body.as_deref().map(|body| read_usage(body, now_ms, account_id));
            let Some((snapshots, weekly_complete)) =
                read.and_then(|read| read.rows.map(|rows| (rows, read.weekly_complete)))
            else {
                let _ = writer.record_availability("CLAUDE", Some(account_id), "schema_drift", None, now_ms);
                return ClaudeOauthOutcome::fallback(account_id, ClaudeOauthFailure::Drift, None);
            };
            let next_read_at = success_deadline_ms(
                now_ms,
                snapshots.iter().filter_map(|row| {
                    row.reset_at
                        .as_deref()
                        .and_then(crate::native_time::epoch_ms_from_rfc3339)
                }),
            );
            if commit_report(
                writer,
                account_id.to_string(),
                CacheReport::Success(snapshots),
                weekly_complete,
            )
            .await
            {
                ClaudeOauthOutcome::CacheCommitted {
                    account_id: account_id.to_string(),
                    next_read_at,
                }
            } else {
                ClaudeOauthOutcome::Failed {
                    account_id: account_id.to_string(),
                    reason: ClaudeOauthFailure::Cache,
                }
            }
        }
        401 => {
            runtime.refuse(account_id, &secret.credential_revision, now_ms);
            let _ = writer.record_availability(
                "CLAUDE",
                Some(account_id),
                "expired_credentials",
                None,
                now_ms,
            );
            ClaudeOauthOutcome::reopen(account_id)
        }
        403 | 404 | 410 => {
            let retry_ms = runtime.refuse(account_id, &secret.credential_revision, now_ms);
            let _ = writer.record_availability(
                "CLAUDE",
                Some(account_id),
                "access_denied",
                None,
                now_ms,
            );
            ClaudeOauthOutcome::fallback(
                account_id,
                ClaudeOauthFailure::ProviderBlocked,
                iso_from_epoch_ms(retry_ms),
            )
        }
        429 | 503 if response.status == 429 || response.retry_after_seconds.is_some() => {
            let retry_after_seconds = response.retry_after_seconds;
            let retry_ms = runtime.retry(account_id, now_ms, retry_after_seconds);
            let _ = writer.record_availability(
                "CLAUDE",
                Some(account_id),
                "rate_limited",
                Some(retry_ms),
                now_ms,
            );
            ClaudeOauthOutcome::rate_limited(
                account_id,
                iso_from_epoch_ms(retry_ms),
                retry_after_seconds,
            )
        }
        _ => {
            runtime.retry(account_id, now_ms, None);
            ClaudeOauthOutcome::Failed {
                account_id: account_id.to_string(),
                reason: ClaudeOauthFailure::ProviderResponse,
            }
        }
    }
}

fn credential_failure(account_id: &str, error: DetectedCredentialError) -> ClaudeOauthOutcome {
    match error {
        DetectedCredentialError::Stale
        | DetectedCredentialError::NotFound
        | DetectedCredentialError::Unreadable => ClaudeOauthOutcome::reopen(account_id),
    }
}

pub async fn collect_account<T: Transport>(
    detection: &DetectionStore,
    runtime: &ClaudeOauthRuntime,
    policy: &RequestPolicy,
    transport: &T,
    writer: Arc<CacheWriter>,
    account_id: String,
    now_ms: u64,
) -> ClaudeOauthOutcome {
    /* The expiry is checked against the store as it is now, never against the
    last scan: a scan up to five minutes old still holds the expiry of a token
    Claude Code has since replaced, and refusing on it recorded a day long
    refusal against the new token. */
    let secret = match detection.read_credential(DetectedProviderId::Claude, &account_id) {
        Ok(secret) => secret,
        Err(error) => {
            if matches!(error, DetectedCredentialError::Stale) {
                let _ = writer.record_availability(
                    "CLAUDE",
                    Some(&account_id),
                    "expired_credentials",
                    None,
                    now_ms,
                );
            }
            // A login file caught while it is rewritten is not an expired login.
            if error != DetectedCredentialError::Unreadable {
                detection.mark_stale(DetectedProviderId::Claude, &account_id);
            }
            return credential_failure(&account_id, error);
        }
    };
    let outcome = collect_with_reread(
        runtime,
        policy,
        transport,
        writer,
        &account_id,
        &secret,
        now_ms,
        || {
            detection
                .read_credential(DetectedProviderId::Claude, &account_id)
                .ok()
        },
    )
    .await;
    match &outcome {
        ClaudeOauthOutcome::CacheCommitted { .. } => {
            detection.mark_ready(DetectedProviderId::Claude, &account_id)
        }
        ClaudeOauthOutcome::ReopenCli { .. } => {
            detection.mark_stale(DetectedProviderId::Claude, &account_id)
        }
        ClaudeOauthOutcome::Fallback { .. } => {
            detection.mark_fallback(DetectedProviderId::Claude, &account_id)
        }
        ClaudeOauthOutcome::Cached { .. } | ClaudeOauthOutcome::Failed { .. } => {}
    }
    outcome
}

pub async fn collect_account_guarded<T: Transport>(
    detection: &DetectionStore,
    runtime: &ClaudeOauthRuntime,
    policy: &RequestPolicy,
    transport: &T,
    writer: Arc<CacheWriter>,
    account_id: String,
    now_ms: u64,
) -> (ClaudeOauthOutcome, bool) {
    let revision = detection
        .read_credential(DetectedProviderId::Claude, &account_id)
        .map(|secret| secret.credential_revision)
        .unwrap_or_else(|_| "unavailable".to_string());
    let _lease = match policy.begin_with_revision(
        DetectedProviderId::Claude,
        &account_id,
        now_ms,
        Some(&revision),
    ) {
        Ok(lease) => lease,
        Err(GateRejection::Deferred { retry_at }) => {
            return (
                ClaudeOauthOutcome::Cached {
                    account_id,
                    retry_at: iso_from_epoch_ms(retry_at)
                        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string()),
                },
                false,
            )
        }
        Err(GateRejection::Busy | GateRejection::Unavailable) => {
            return (
                ClaudeOauthOutcome::Failed {
                    account_id,
                    reason: ClaudeOauthFailure::Protocol,
                },
                false,
            )
        }
    };
    // The durable gate owns retry timing, including after a process restart.
    runtime.postpone(&account_id, now_ms, 0);
    let outcome = collect_account(
        detection,
        runtime,
        policy,
        transport,
        writer,
        account_id.clone(),
        now_ms,
    )
    .await;
    let abort_provider = complete_outcome(policy, &account_id, now_ms, &outcome);
    (outcome, abort_provider)
}

fn complete_outcome(
    policy: &RequestPolicy,
    account_id: &str,
    now_ms: u64,
    outcome: &ClaudeOauthOutcome,
) -> bool {
    match outcome {
        ClaudeOauthOutcome::Cached { .. } => false,
        ClaudeOauthOutcome::Fallback {
            reason: ClaudeOauthFailure::ProviderBlocked,
            ..
        } => {
            policy.refuse_account(DetectedProviderId::Claude, &account_id, now_ms, true);
            true
        }
        ClaudeOauthOutcome::Fallback {
            reason: ClaudeOauthFailure::RateLimited,
            retry_after_seconds,
            ..
        } => {
            policy.rate_limit_account(
                DetectedProviderId::Claude,
                &account_id,
                now_ms,
                *retry_after_seconds,
            );
            true
        }
        ClaudeOauthOutcome::ReopenCli { .. } => {
            policy.refuse_account(DetectedProviderId::Claude, &account_id, now_ms, false);
            false
        }
        ClaudeOauthOutcome::Failed { .. } => {
            policy.retry_account(DetectedProviderId::Claude, &account_id, now_ms, None, false);
            false
        }
        ClaudeOauthOutcome::CacheCommitted { next_read_at, .. } => {
            policy.complete_after(
                DetectedProviderId::Claude,
                &account_id,
                now_ms,
                next_read_at.saturating_sub(now_ms).div_ceil(1_000),
            );
            false
        }
        _ => {
            policy.complete_after(
                DetectedProviderId::Claude,
                &account_id,
                now_ms,
                DRIFT_BACKOFF_SECONDS,
            );
            false
        }
    }
}

fn pass_read_succeeded(outcome: &ClaudeOauthOutcome) -> bool {
    matches!(
        outcome,
        ClaudeOauthOutcome::CacheCommitted { .. } | ClaudeOauthOutcome::Cached { .. }
    )
}

pub async fn run_pass(app: &AppHandle, automatic_account_limit: usize) -> bool {
    /* The status line is Claude's primary source and it needs no permission
    from anybody. This is the other path: a request to Anthropic carrying the
    person's own token, for the hours Claude Code is closed. It is the one read
    in this product whose standing is genuinely unsettled, so it happens only
    where somebody switched it on, and an absent or unreadable setting means
    off. See `claude_poll_setting.rs`. */
    if !app
        .state::<crate::claude_poll_setting::ClaudePollSetting>()
        .enabled()
    {
        return true;
    }
    let mut account_ids = app
        .state::<DetectionStore>()
        .account_ids(DetectedProviderId::Claude);
    account_ids.truncate(automatic_account_limit);
    let mut succeeded = true;
    for account_id in account_ids {
        let detection = app.state::<DetectionStore>();
        let runtime = app.state::<ClaudeOauthRuntime>();
        let policy = app.state::<RequestPolicy>();
        let transport = app.state::<ReqwestTransport>();
        let writer = app.state::<Arc<CacheWriter>>();
        let (outcome, abort_provider) = collect_account_guarded(
            &detection,
            &runtime,
            &policy,
            &*transport,
            Arc::clone(&writer),
            account_id,
            crate::connections::now_epoch_ms(),
        )
        .await;
        succeeded &= pass_read_succeeded(&outcome);
        if abort_provider {
            break;
        }
    }
    succeeded
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weekly_root_key_accepts_the_shared_case_and_separator_grammar() {
        for key in ["seven_day_Haiku_4_5", "seven_day_haiku_4-5"] {
            assert!(weekly_root_key(key), "accepted key: {key}");
        }
        assert!(!weekly_root_key("seven_day_gemini_4"));
    }

    #[test]
    fn complete_parser_normalizes_weekly_root_names_and_durations() {
        let body = r#"{
            "SEVEN_DAY_HAIKU_4_5":{"utilization":31,"resets_at":"2026-08-21T12:00:00Z"},
            "SEVEN_DAY_OAUTH_APPS":{"utilization":3,"resets_at":"2026-08-21T12:00:00Z"}
        }"#;
        let rows = parse_usage(body, 1_786_713_600_000, "fixture").expect("usage");
        assert_eq!(rows.iter().map(|row| row.meter.as_str()).collect::<Vec<_>>(), [
            "SEVEN_DAY_OAUTH_APPS",
            "SEVEN_DAY_HAIKU_4_5"
        ]);
        assert!(rows.iter().all(|row| row.window.duration_seconds == Some(604_800)));
    }

    #[test]
    fn home_refresh_reports_a_committed_read_and_a_login_failure() {
        assert!(pass_read_succeeded(&ClaudeOauthOutcome::CacheCommitted {
            account_id: "fixture".into(),
            next_read_at: 0
        }));
        assert!(pass_read_succeeded(&ClaudeOauthOutcome::Cached {
            account_id: "fixture".into(),
            retry_at: "2026-09-08T12:00:00Z".into()
        }));
        assert!(!pass_read_succeeded(&ClaudeOauthOutcome::ReopenCli {
            account_id: "fixture".into(),
            message: "Open the CLI once.".into()
        }));
    }

    use std::fs;

    use crate::cache_write::CACHE_FILE_NAME;
    use crate::test_support::{RecordingTransport, TempDir};
    use zeroize::Zeroizing;

    const NOW: u64 = 1_787_136_000_000;
    const ACCOUNT: &str = "claude-test-account";
    const TOKEN: &str = "claude-oauth-token-for-tests-only";

    fn valid_body() -> Vec<u8> {
        br#"{
            "five_hour":{"utilization":23.5,"resets_at":"2026-08-19T15:00:00Z"},
            "seven_day":{"utilization":41.2,"resets_at":"2026-08-24T12:00:00Z"},
            "seven_day_opus":null,
            "extra_usage":{"is_enabled":false}
        }"#
        .to_vec()
    }

    fn secret(revision: &str) -> DetectedSecret {
        DetectedSecret {
            access_token: Zeroizing::new(TOKEN.to_string()),
            provider_account_id: None,
            credential_revision: revision.to_string(),
        }
    }

    fn writer(dir: &TempDir) -> Arc<CacheWriter> {
        Arc::new(CacheWriter::at(Some(dir.path().to_path_buf())))
    }

    #[test]
    fn the_oauth_contract_returns_the_session_and_weekly_windows() {
        let rows = parse_usage(
            std::str::from_utf8(&valid_body()).expect("fixture"),
            NOW,
            ACCOUNT,
        )
        .expect("usage");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].meter, "FIVE_HOUR");
        assert_eq!(rows[0].value, 23.5);
        assert_eq!(rows[0].window.duration_seconds, Some(18_000));
        assert_eq!(rows[1].meter, "SEVEN_DAY");
        assert_eq!(rows[1].value, 41.2);
        assert_eq!(rows[1].window.duration_seconds, Some(604_800));
        assert!(rows
            .iter()
            .all(|row| row.account_id.as_deref() == Some(ACCOUNT)));
    }

    #[test]
    fn parsed_extra_usage_survives_the_native_projection() {
        let rows = parse_usage(&full_contract_body(), NOW, ACCOUNT).expect("usage");
        let active = std::collections::BTreeMap::from([(
            "CLAUDE".to_string(),
            std::collections::BTreeSet::from([ACCOUNT.to_string()]),
        )]);
        let projected = crate::data_rules::project(
            rows,
            NOW as i64,
            &active,
            &std::collections::BTreeSet::new(),
        );
        let extra = projected
            .snapshots
            .iter()
            .find(|row| row.meter == EXTRA_USAGE_METER)
            .expect("extra usage survives");

        assert_eq!(extra.window.kind, "unknown");
        assert_eq!(extra.used_amount, Some(12.5));
        assert_eq!(extra.limit_amount, Some(100.0));
    }

    #[test]
    fn optional_model_family_windows_are_emitted_when_the_endpoint_states_them() {
        let rows = parse_usage(
            r#"{
                "five_hour":{"utilization":23.5,"resets_at":"2026-08-19T15:00:00Z"},
                "seven_day":{"utilization":41.2,"resets_at":"2026-08-24T12:00:00Z"},
                "seven_day_opus":{"utilization":37.0,"resets_at":"2026-08-24T12:00:00Z"},
                "seven_day_sonnet":{"utilization":19.0,"resets_at":"2026-08-24T12:00:00Z"}
            }"#,
            NOW,
            ACCOUNT,
        )
        .expect("usage");

        assert_eq!(rows.len(), 4);
        assert!(rows
            .iter()
            .any(|row| row.meter == "SEVEN_DAY_OPUS" && row.value == 37.0));
        assert!(rows
            .iter()
            .any(|row| row.meter == "SEVEN_DAY_SONNET" && row.value == 19.0));
    }

    /// The four payloads that used to make the whole read unknown.
    ///
    /// Each one still carries a bucket that does not hold together, and each
    /// one now costs exactly that bucket. Only the first reports nothing, and
    /// only because nothing else was in it.
    #[test]
    fn a_drifted_bucket_no_longer_takes_the_whole_contract_with_it() {
        let weekly = r#""seven_day":{"utilization":30,"resets_at":"2026-08-24T12:00:00Z"}"#;
        for (drifted, surviving) in [
            (
                r#""five_hour":{"utilization":20,"resets_at":"2026-08-19T23:00:00Z"}"#,
                Vec::new(),
            ),
            (
                r#""five_hour":{"utilization":"20","resets_at":"2026-08-19T15:00:00Z"}"#,
                vec!["SEVEN_DAY"],
            ),
            (
                r#""five_hour":{"utilization":20,"resets_at":"2020-01-01T00:00:00Z"}"#,
                vec!["SEVEN_DAY"],
            ),
            (
                r#""five_hour":{"utilization":101,"resets_at":"2026-08-19T15:00:00Z"}"#,
                vec!["SEVEN_DAY"],
            ),
        ] {
            let body = if surviving.is_empty() {
                format!("{{{drifted}}}")
            } else {
                format!("{{{drifted},{weekly}}}")
            };
            match parse_usage(&body, NOW, ACCOUNT) {
                Some(rows) => assert_eq!(meters(&rows), surviving),
                None => assert!(surviving.is_empty()),
            }
        }
    }

    #[tokio::test]
    async fn one_success_is_cached_and_the_next_call_never_reaches_the_provider() {
        let dir = TempDir::new();
        let runtime = ClaudeOauthRuntime::default();
        let transport = RecordingTransport::replying(200, valid_body(), None);
        let credential = secret("revision-one");
        let first = collect_with_secret(
            &runtime,
            &transport,
            writer(&dir),
            ACCOUNT,
            &credential,
            NOW,
        )
        .await;
        assert!(matches!(first, ClaudeOauthOutcome::CacheCommitted { .. }));
        let second = collect_with_secret(
            &runtime,
            &transport,
            writer(&dir),
            ACCOUNT,
            &credential,
            NOW + 1_000,
        )
        .await;
        assert!(matches!(second, ClaudeOauthOutcome::Cached { .. }));
        assert_eq!(transport.recorded_urls().len(), 1);
        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).expect("cache");
        let authoritative = fs::read_to_string(dir.path().join("openlimiter-authoritative.json")).unwrap_or_default();
        /* 2.1.7: the session row joins its weeklies, where a legacy status
        line payload cannot overwrite it. */
        assert!(authoritative.contains("FIVE_HOUR") && authoritative.contains("SEVEN_DAY"));
        assert!(!cache.contains("FIVE_HOUR") && !cache.contains("SEVEN_DAY"));
        assert!(!cache.contains(TOKEN) && !authoritative.contains(TOKEN));
    }

    #[tokio::test]
    async fn a_new_cli_token_revision_keeps_the_account_throttle() {
        let dir = TempDir::new();
        let runtime = ClaudeOauthRuntime::default();
        let transport = RecordingTransport::replying(200, valid_body(), None);
        let _ = collect_with_secret(
            &runtime,
            &transport,
            writer(&dir),
            ACCOUNT,
            &secret("old"),
            NOW,
        )
        .await;
        let second = collect_with_secret(
            &runtime,
            &transport,
            writer(&dir),
            ACCOUNT,
            &secret("new"),
            NOW + 1_000,
        )
        .await;
        assert!(matches!(second, ClaudeOauthOutcome::Cached { .. }));
        assert_eq!(transport.recorded_urls().len(), 1);
    }

    #[tokio::test]
    async fn plan_rule_rate_limit_zero_starts_at_sixty_seconds() {
        let dir = TempDir::new();
        let runtime = ClaudeOauthRuntime::default();
        let transport = RecordingTransport::replying(429, Vec::new(), Some(0));
        let credential = secret("rate-limit");
        let first = collect_with_secret(
            &runtime,
            &transport,
            writer(&dir),
            ACCOUNT,
            &credential,
            NOW,
        )
        .await;
        let ClaudeOauthOutcome::Fallback {
            reason,
            retry_at: Some(retry_at),
            ..
        } = first
        else {
            panic!("rate limit fallback");
        };
        assert_eq!(reason, ClaudeOauthFailure::RateLimited);
        assert_eq!(retry_at, iso_from_epoch_ms(NOW + 60_000).unwrap());
        let second = collect_with_secret(
            &runtime,
            &transport,
            writer(&dir),
            ACCOUNT,
            &credential,
            NOW + 59_999,
        )
        .await;
        assert!(matches!(second, ClaudeOauthOutcome::Cached { .. }));
        assert_eq!(transport.recorded_urls().len(), 1);
    }

    #[tokio::test]
    async fn an_expired_claude_token_never_reaches_the_provider() {
        use base64::Engine;

        let dir = TempDir::new();
        let transport = RecordingTransport::replying(429, Vec::new(), Some(3600));
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(serde_json::json!({"exp": NOW / 1000}).to_string());
        let mut credential = secret("expired");
        credential.access_token = Zeroizing::new(format!("header.{payload}.signature"));
        let outcome = collect_with_secret(
            &ClaudeOauthRuntime::default(),
            &transport,
            writer(&dir),
            ACCOUNT,
            &credential,
            NOW,
        )
        .await;
        assert!(matches!(outcome, ClaudeOauthOutcome::ReopenCli { .. }));
        assert!(transport.recorded_urls().is_empty());
        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).unwrap();
        let document: serde_json::Value = serde_json::from_str(&cache).unwrap();
        assert_eq!(
            document["snapshots"][0]["availability"],
            "expired_credentials"
        );
        assert!(document["snapshots"][0].get("retryAt").is_none());
    }

    #[tokio::test]
    async fn an_authentication_refusal_flags_the_account_and_waits_a_day_despite_retry_after() {
        let dir = TempDir::new();
        let runtime = ClaudeOauthRuntime::default();
        let seeded = collect_with_secret(
            &runtime,
            &RecordingTransport::replying(200, valid_body(), None),
            writer(&dir),
            ACCOUNT,
            &secret("seed"),
            NOW,
        )
        .await;
        assert!(matches!(seeded, ClaudeOauthOutcome::CacheCommitted { .. }));
        let transport = RecordingTransport::replying(401, Vec::new(), Some(999999));
        let refused_at = NOW + refresh_seconds() * 1000;
        for elapsed in [0, 86_399_999, 86_400_000] {
            let outcome = collect_with_secret(
                &runtime,
                &transport,
                writer(&dir),
                ACCOUNT,
                &secret("refused"),
                refused_at + elapsed,
            )
            .await;
            if elapsed == 86_399_999 {
                assert!(matches!(outcome, ClaudeOauthOutcome::Cached { .. }));
                assert_eq!(transport.recorded_urls().len(), 1);
            } else {
                assert!(matches!(outcome, ClaudeOauthOutcome::ReopenCli { .. }));
            }
        }
        assert_eq!(transport.recorded_urls().len(), 2);
        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).unwrap();
        assert!(!cache.contains("FIVE_HOUR"));
        assert!(!cache.contains("SEVEN_DAY"));
        // The readings stay in their own file to age; the flag says why.
        let authoritative =
            fs::read_to_string(dir.path().join(crate::cache_write::AUTHORITATIVE_CACHE_FILE_NAME)).unwrap();
        assert!(authoritative.contains("FIVE_HOUR") && authoritative.contains("SEVEN_DAY"));
        let document: serde_json::Value = serde_json::from_str(&cache).unwrap();
        assert_eq!(
            document["snapshots"][0]["availability"],
            "expired_credentials"
        );
        assert!(document["snapshots"][0].get("retryAt").is_none());
    }

    #[tokio::test]
    async fn a_provider_block_falls_back_visibly_and_pauses_for_one_day() {
        let dir = TempDir::new();
        let runtime = ClaudeOauthRuntime::default();
        let seed_transport = RecordingTransport::replying(200, valid_body(), None);
        let seeded = collect_with_secret(
            &runtime,
            &seed_transport,
            writer(&dir),
            ACCOUNT,
            &secret("seed"),
            NOW,
        )
        .await;
        assert!(matches!(seeded, ClaudeOauthOutcome::CacheCommitted { .. }));

        let transport = RecordingTransport::replying(403, Vec::new(), None);
        let credential = secret("provider-blocked");
        let blocked_at = NOW + refresh_seconds() * 1_000;
        let first = collect_with_secret(
            &runtime,
            &transport,
            writer(&dir),
            ACCOUNT,
            &credential,
            blocked_at,
        )
        .await;
        let ClaudeOauthOutcome::Fallback {
            reason,
            fallback,
            retry_at: Some(retry_at),
            message,
            ..
        } = first
        else {
            panic!("provider block fallback");
        };
        assert_eq!(reason, ClaudeOauthFailure::ProviderBlocked);
        assert_eq!(fallback, ClaudeFallback::Statusline);
        assert_eq!(
            retry_at,
            iso_from_epoch_ms(blocked_at + 86_400_000).unwrap()
        );
        assert!(message.contains("The last reading stays until the next read."));

        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).expect("cache");
        let authoritative = fs::read_to_string(dir.path().join("openlimiter-authoritative.json")).unwrap_or_default();
        assert!(!cache.contains("FIVE_HOUR"));
        assert!(!cache.contains("SEVEN_DAY"));
        // 2.1.7: the readings stay to age, never withdrawn; the flag says why.
        assert!(authoritative.contains("FIVE_HOUR") && authoritative.contains("SEVEN_DAY"));
        let document: serde_json::Value = serde_json::from_str(&cache).unwrap();
        let rows = document["snapshots"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["meter"], "ACQUISITION");
        assert_eq!(rows[0]["accountId"], ACCOUNT);
        assert_eq!(rows[0]["availability"], "access_denied");
        assert!(rows[0].get("retryAt").is_none());

        let second = collect_with_secret(
            &runtime,
            &transport,
            writer(&dir),
            ACCOUNT,
            &credential,
            blocked_at + 3_600_000,
        )
        .await;
        assert!(matches!(second, ClaudeOauthOutcome::Cached { .. }));
        assert_eq!(transport.recorded_urls().len(), 1);
    }

    #[tokio::test]
    async fn an_unexpected_success_shape_flags_drift_without_a_suppression() {
        let dir = TempDir::new();
        let runtime = ClaudeOauthRuntime::default();
        let transport = RecordingTransport::replying(200, br#"{"usage":40}"#.to_vec(), None);
        let outcome = collect_with_secret(
            &runtime,
            &transport,
            writer(&dir),
            ACCOUNT,
            &secret("drift"),
            NOW,
        )
        .await;
        assert!(matches!(
            outcome,
            ClaudeOauthOutcome::Fallback {
                reason: ClaudeOauthFailure::Drift,
                ..
            }
        ));
        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).expect("cache")
            + &fs::read_to_string(dir.path().join("openlimiter-authoritative.json")).unwrap_or_default();
        assert!(!cache.contains("suppressions"));
        assert!(cache.contains("\"availability\":\"schema_drift\""));
        assert!(!cache.contains("\"value\":40"));
    }

    /// 2.1.7: a failed read never withdraws the request's readings. A 429, a
    /// 401 and a response this build cannot read each leave the last readings
    /// to age by the shared rules, and say what happened on the ACQUISITION
    /// row alone, with nothing suppressed. TypeScript twin:
    /// acquisition-policy.test.ts, "a failed Claude read leaves the poll's
    /// readings aging with a flag".
    #[tokio::test]
    async fn a_429_a_401_and_a_malformed_response_each_leave_rows_aging_with_a_flag() {
        for (status, body, flag) in [
            (429, Vec::new(), "rate_limited"),
            (401, Vec::new(), "expired_credentials"),
            (200, br#"{"usage":40}"#.to_vec(), "schema_drift"),
        ] {
            let dir = TempDir::new();
            let runtime = ClaudeOauthRuntime::default();
            let seeded = collect_with_secret(
                &runtime,
                &RecordingTransport::replying(200, valid_body(), None),
                writer(&dir),
                ACCOUNT,
                &secret("seed"),
                NOW,
            )
            .await;
            assert!(matches!(seeded, ClaudeOauthOutcome::CacheCommitted { .. }));
            let _ = collect_with_secret(
                &runtime,
                &RecordingTransport::replying(status, body, None),
                writer(&dir),
                ACCOUNT,
                &secret("seed"),
                NOW + refresh_seconds() * 1_000,
            )
            .await;
            let read = |name: &str| -> Value {
                serde_json::from_str(&fs::read_to_string(dir.path().join(name)).expect("document")).expect("json")
            };
            let main = read(CACHE_FILE_NAME);
            let stored = read(crate::cache_write::AUTHORITATIVE_CACHE_FILE_NAME);
            let mut readings: Vec<String> = stored["snapshots"]
                .as_array()
                .expect("rows")
                .iter()
                .map(|row| {
                    assert!(row.get("availability").is_none(), "{status}: {row}");
                    format!("{} {}", row["meter"].as_str().unwrap(), row["value"])
                })
                .collect();
            readings.sort();
            assert_eq!(readings, ["FIVE_HOUR 23.5", "SEVEN_DAY 41.2"], "{status}");
            let flagged: Vec<&Value> = main["snapshots"]
                .as_array()
                .expect("rows")
                .iter()
                .filter(|row| row.get("availability").is_some())
                .collect();
            assert_eq!(flagged.len(), 1, "{status}");
            assert_eq!(flagged[0]["meter"], "ACQUISITION", "{status}");
            assert_eq!(flagged[0]["availability"], flag, "{status}");
            assert!(main.get("suppressions").is_none(), "{status}");
        }
    }

    #[tokio::test]
    async fn a_stale_server_response_names_the_only_recovery() {
        let dir = TempDir::new();
        let runtime = ClaudeOauthRuntime::default();
        let transport = RecordingTransport::replying(401, Vec::new(), None);
        let outcome = collect_with_secret(
            &runtime,
            &transport,
            writer(&dir),
            ACCOUNT,
            &secret("stale"),
            NOW,
        )
        .await;
        let wire = serde_json::to_string(&outcome).expect("wire");
        assert!(wire.contains("reopen_cli"));
        assert!(wire.contains("Reopen Claude Code to refresh this login."));
        assert!(!wire.contains(TOKEN));
    }

    #[tokio::test]
    async fn service_retry_after_reaches_the_shared_policy_boundary() {
        let dir = TempDir::new();
        let outcome = collect_with_secret(
            &ClaudeOauthRuntime::default(),
            &RecordingTransport::replying(503, Vec::new(), Some(7_200)),
            writer(&dir),
            ACCOUNT,
            &secret("service-backoff"),
            NOW,
        )
        .await;
        assert!(matches!(
            outcome,
            ClaudeOauthOutcome::Fallback {
                reason: ClaudeOauthFailure::RateLimited,
                retry_after_seconds: Some(7_200),
                ..
            }
        ));
    }

    #[tokio::test]
    async fn runtime_refusal_clears_only_when_the_credential_revision_changes() {
        for status in [401, 403] {
            let dir = TempDir::new();
            let runtime = ClaudeOauthRuntime::default();
            let transport = RecordingTransport::scripted(vec![
                (status, Vec::new(), None),
                (200, valid_body(), None),
            ]);
            collect_with_secret(
                &runtime,
                &transport,
                writer(&dir),
                ACCOUNT,
                &secret("revision-one"),
                NOW,
            )
            .await;
            let same = collect_with_secret(
                &runtime,
                &transport,
                writer(&dir),
                ACCOUNT,
                &secret("revision-one"),
                NOW + 60_000,
            )
            .await;
            assert!(matches!(same, ClaudeOauthOutcome::Cached { .. }));
            assert_eq!(transport.recorded_urls().len(), 1);
            let changed = collect_with_secret(
                &runtime,
                &transport,
                writer(&dir),
                ACCOUNT,
                &secret("revision-two"),
                NOW + 60_001,
            )
            .await;
            assert!(matches!(changed, ClaudeOauthOutcome::CacheCommitted { .. }));
            assert_eq!(transport.recorded_urls().len(), 2);
        }
    }

    #[tokio::test]
    async fn guarded_refusal_clears_on_vendor_credential_change() {
        for status in [401, 403] {
            let dir = TempDir::new();
            let path = dir.path().join(".claude/.credentials.json");
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let credential = |token: &str| {
                serde_json::json!({"claudeAiOauth": {"accessToken": token, "accountId": "synthetic-account"}}).to_string()
            };
            fs::write(&path, credential("synthetic-old-token")).unwrap();
            let detection = DetectionStore::for_test_home(dir.path(), NOW);
            let account = detection
                .account_ids(DetectedProviderId::Claude)
                .pop()
                .unwrap();
            let runtime = ClaudeOauthRuntime::default();
            let policy = RequestPolicy::at(Some(dir.path().to_path_buf()));
            let transport = RecordingTransport::scripted(vec![
                (status, Vec::new(), None),
                (200, valid_body(), None),
            ]);
            collect_account_guarded(
                &detection,
                &runtime,
                &policy,
                &transport,
                writer(&dir),
                account.clone(),
                NOW,
            )
            .await;
            let (same, _) = collect_account_guarded(
                &detection,
                &runtime,
                &policy,
                &transport,
                writer(&dir),
                account.clone(),
                NOW + 60_000,
            )
            .await;
            assert!(matches!(same, ClaudeOauthOutcome::Cached { .. }));
            assert_eq!(transport.recorded_urls().len(), 1);
            fs::write(&path, credential("synthetic-new-token")).unwrap();
            let restarted = RequestPolicy::at(Some(dir.path().to_path_buf()));
            let (changed, _) = collect_account_guarded(
                &detection,
                &runtime,
                &restarted,
                &transport,
                writer(&dir),
                account,
                NOW + 60_001,
            )
            .await;
            assert!(
                matches!(changed, ClaudeOauthOutcome::CacheCommitted { .. }),
                "{changed:?}"
            );
            assert_eq!(transport.recorded_urls().len(), 2);
        }
    }

    /// An expiry far enough ahead for the real clock `read_credential` uses.
    const LATER: u64 = 4_000_000_000_000;

    /// Claude Code's store, written the way Claude Code writes it.
    fn claude_store(dir: &TempDir, token: &str, expires_at: u64) -> String {
        let path = dir.path().join(".claude/.credentials.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let text = serde_json::json!({"claudeAiOauth": {
            "accessToken": token, "expiresAt": expires_at, "accountId": "synthetic-account"
        }})
        .to_string();
        fs::write(path, &text).unwrap();
        text
    }

    async fn guarded(
        dir: &TempDir,
        detection: &DetectionStore,
        runtime: &ClaudeOauthRuntime,
        transport: &impl Transport,
        now: u64,
    ) -> ClaudeOauthOutcome {
        let policy = RequestPolicy::at(Some(dir.path().to_path_buf()));
        let account = detection
            .account_ids(DetectedProviderId::Claude)
            .pop()
            .unwrap();
        collect_account_guarded(
            detection,
            runtime,
            &policy,
            transport,
            writer(dir),
            account,
            now,
        )
        .await
        .0
    }

    /// The founder's morning: the old token was refused by the endpoint, or had
    /// already lapsed in the store, and Claude Code then wrote a new one while
    /// the last scan still held the old expiry. The new login is asked a minute
    /// later, with no day long wait; the provider spacing still holds.
    #[tokio::test]
    async fn a_refusal_ends_the_moment_claude_code_rotates_its_login() {
        for (old_expiry, script, refused_requests) in [
            (
                LATER,
                vec![(401, Vec::new(), None), (200, valid_body(), None)],
                1,
            ),
            (NOW - 60_000, vec![(200, valid_body(), None)], 0),
        ] {
            let dir = TempDir::new();
            claude_store(&dir, "synthetic-old-token", old_expiry);
            let detection = DetectionStore::for_test_home(dir.path(), NOW);
            let runtime = ClaudeOauthRuntime::default();
            let transport = RecordingTransport::scripted(script);
            let refused = guarded(&dir, &detection, &runtime, &transport, NOW).await;
            assert!(
                matches!(refused, ClaudeOauthOutcome::ReopenCli { .. }),
                "{refused:?}"
            );
            assert_eq!(transport.recorded_urls().len(), refused_requests);

            claude_store(&dir, "synthetic-new-token", LATER);
            let rotated = guarded(&dir, &detection, &runtime, &transport, NOW + 60_000).await;
            assert!(
                matches!(rotated, ClaudeOauthOutcome::CacheCommitted { .. }),
                "{rotated:?}"
            );
            assert_eq!(
                transport.recorded_secrets().last().map(String::as_str),
                Some("synthetic-new-token")
            );
        }
    }

    #[tokio::test]
    async fn a_refusal_with_the_same_credential_keeps_its_day() {
        let dir = TempDir::new();
        claude_store(&dir, "synthetic-token", LATER);
        let detection = DetectionStore::for_test_home(dir.path(), NOW);
        let runtime = ClaudeOauthRuntime::default();
        let transport = RecordingTransport::replying(401, Vec::new(), None);
        let refused = guarded(&dir, &detection, &runtime, &transport, NOW).await;
        assert!(
            matches!(refused, ClaudeOauthOutcome::ReopenCli { .. }),
            "{refused:?}"
        );
        for at in [NOW + 1_000, NOW + 3_600_000, NOW + 86_399_999] {
            let outcome = guarded(&dir, &detection, &runtime, &transport, at).await;
            assert!(
                matches!(outcome, ClaudeOauthOutcome::Cached { .. }),
                "{outcome:?}"
            );
        }
        assert_eq!(transport.recorded_urls().len(), 1);
    }

    /// The command line taking the shared lease over while this request is in
    /// flight (a suspended machine, a stalled request).
    struct TakeoverTransport {
        inner: RecordingTransport,
        lease: std::path::PathBuf,
    }

    impl Transport for TakeoverTransport {
        async fn send(
            &self,
            request: &crate::net::EndpointRequest<'_>,
            secret: &str,
        ) -> Result<crate::net::TransportReply, crate::net::TransportFailure> {
            let mut state: Value = serde_json::from_str(&fs::read_to_string(&self.lease).unwrap()).unwrap();
            state["owner"] = "cli".into();
            state["token"] = "cli-took-over".into();
            state["expiresAt"] = (NOW + 120_000).into();
            state["nextAllowedAt"] = (NOW + 300_000).into();
            fs::write(&self.lease, state.to_string()).unwrap();
            self.inner.send(request, secret).await
        }
    }

    /// Hotfix 2.1.5 fix 5. A response that comes back after the shared lease
    /// was taken over is dropped unwritten, and the new owner's lease is left
    /// as it wrote it. TypeScript twin: acquisition-policy.test.ts, "drops a
    /// response that arrives after another process took the lease".
    #[tokio::test]
    async fn a_late_response_after_a_takeover_writes_nothing() {
        let dir = TempDir::new();
        claude_store(&dir, "synthetic-token", LATER);
        let detection = DetectionStore::for_test_home(dir.path(), NOW);
        let lease = dir.path().join("acquisition-claude.json");
        let transport = TakeoverTransport {
            inner: RecordingTransport::replying(200, valid_body(), None),
            lease: lease.clone(),
        };
        let outcome = guarded(&dir, &detection, &ClaudeOauthRuntime::default(), &transport, NOW).await;
        assert!(!matches!(outcome, ClaudeOauthOutcome::CacheCommitted { .. }), "{outcome:?}");
        assert_eq!(transport.inner.recorded_urls().len(), 1);
        assert!(!dir.path().join(crate::cache_write::AUTHORITATIVE_CACHE_FILE_NAME).exists());
        let state: Value = serde_json::from_str(&fs::read_to_string(&lease).unwrap()).unwrap();
        assert_eq!(state["owner"], "cli");
        assert_eq!(state["token"], "cli-took-over");
        assert_eq!(state["nextAllowedAt"], NOW + 300_000);
    }

    /// Hotfix 2.1.5 round 2 fix 2. A takeover during a request cancels the
    /// read whatever the endpoint answers: nothing is classified, written or
    /// scheduled, the policy stays open, the successor's deadline stays, and
    /// the next collection polls at it. TypeScript twin:
    /// acquisition-policy.test.ts, "polls at the successor's deadline after a
    /// takeover, with no backoff of its own".
    #[tokio::test]
    async fn a_takeover_cancels_the_read_and_the_next_one_polls_at_the_successor_deadline() {
        for status in [200, 401, 429, 500] {
            let dir = TempDir::new();
            claude_store(&dir, "synthetic-token", LATER);
            let detection = DetectionStore::for_test_home(dir.path(), NOW);
            let account = detection.account_ids(DetectedProviderId::Claude).pop().unwrap();
            let runtime = ClaudeOauthRuntime::default();
            let policy = RequestPolicy::at(Some(dir.path().to_path_buf()));
            let lease = dir.path().join("acquisition-claude.json");
            let takeover = TakeoverTransport {
                inner: RecordingTransport::replying(status, valid_body(), None),
                lease: lease.clone(),
            };
            let (first, _) =
                collect_account_guarded(&detection, &runtime, &policy, &takeover, writer(&dir), account.clone(), NOW).await;
            assert!(matches!(first, ClaudeOauthOutcome::Cached { .. }), "{status}: {first:?}");
            assert!(!dir.path().join(crate::cache_write::AUTHORITATIVE_CACHE_FILE_NAME).exists(), "{status}");
            let state: Value = serde_json::from_str(&fs::read_to_string(&lease).unwrap()).unwrap();
            assert_eq!(state["token"], "cli-took-over", "{status}");
            assert_eq!(state["nextAllowedAt"], NOW + 300_000, "{status}");
            let next = RecordingTransport::replying(200, valid_body(), None);
            let (second, _) =
                collect_account_guarded(&detection, &runtime, &policy, &next, writer(&dir), account, NOW + 300_000).await;
            assert!(matches!(second, ClaudeOauthOutcome::CacheCommitted { .. }), "{status}: {second:?}");
            assert_eq!(next.recorded_urls().len(), 1, "{status}");
        }
    }

    /// Claude Code refreshing its login while a request is in flight: the
    /// endpoint answers 401, and by then the store holds the new token.
    struct RotatingTransport {
        inner: RecordingTransport,
        store: std::path::PathBuf,
        rotated: String,
    }

    impl Transport for RotatingTransport {
        async fn send(
            &self,
            request: &crate::net::EndpointRequest<'_>,
            secret: &str,
        ) -> Result<crate::net::TransportReply, crate::net::TransportFailure> {
            let reply = self.inner.send(request, secret).await;
            if reply.as_ref().is_ok_and(|reply| reply.status == 401) {
                fs::write(&self.store, &self.rotated).unwrap();
            }
            reply
        }
    }

    #[tokio::test]
    async fn a_401_that_races_a_rotation_reads_once_more_and_records_no_refusal() {
        let dir = TempDir::new();
        claude_store(&dir, "synthetic-old-token", LATER);
        let detection = DetectionStore::for_test_home(dir.path(), NOW);
        let rotated = {
            let scratch = TempDir::new();
            claude_store(&scratch, "synthetic-new-token", LATER)
        };
        let transport = RotatingTransport {
            inner: RecordingTransport::scripted(vec![
                (401, Vec::new(), None),
                (200, valid_body(), None),
            ]),
            store: dir.path().join(".claude/.credentials.json"),
            rotated,
        };
        let outcome = guarded(
            &dir,
            &detection,
            &ClaudeOauthRuntime::default(),
            &transport,
            NOW,
        )
        .await;

        assert!(
            matches!(outcome, ClaudeOauthOutcome::CacheCommitted { .. }),
            "{outcome:?}"
        );
        assert_eq!(
            transport.inner.recorded_secrets(),
            ["synthetic-old-token", "synthetic-new-token"]
        );
        let policy: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(
                dir.path()
                    .join(crate::request_policy::REQUEST_POLICY_FILE_NAME),
            )
            .unwrap(),
        )
        .unwrap();
        assert!(policy["providers"]["claude"]["refusal_revisions"]
            .as_object()
            .is_none_or(|refusals| refusals.is_empty()));
        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).unwrap();
        let authoritative =
            fs::read_to_string(dir.path().join(crate::cache_write::AUTHORITATIVE_CACHE_FILE_NAME)).unwrap();
        assert!(authoritative.contains("FIVE_HOUR"));
        assert!(!cache.contains("expired_credentials"));
    }

    /// The retry with the rotated login is refused too. The durable refusal
    /// names the login that retry carried, so neither the next poll nor a
    /// restart mistakes the unchanged refused login for another rotation.
    #[tokio::test]
    async fn a_refused_retry_records_the_rotated_login_and_keeps_its_day() {
        for retry_status in [401, 403] {
            let dir = TempDir::new();
            claude_store(&dir, "synthetic-old-token", LATER);
            let detection = DetectionStore::for_test_home(dir.path(), NOW);
            let rotated = {
                let scratch = TempDir::new();
                claude_store(&scratch, "synthetic-new-token", LATER)
            };
            let transport = RotatingTransport {
                inner: RecordingTransport::scripted(vec![
                    (401, Vec::new(), None),
                    (retry_status, Vec::new(), None),
                ]),
                store: dir.path().join(".claude/.credentials.json"),
                rotated,
            };
            let runtime = ClaudeOauthRuntime::default();
            let refused = guarded(&dir, &detection, &runtime, &transport, NOW).await;
            assert!(
                matches!(
                    refused,
                    ClaudeOauthOutcome::ReopenCli { .. }
                        | ClaudeOauthOutcome::Fallback {
                            reason: ClaudeOauthFailure::ProviderBlocked,
                            ..
                        }
                ),
                "{refused:?}"
            );
            assert_eq!(
                transport.inner.recorded_secrets(),
                ["synthetic-old-token", "synthetic-new-token"]
            );
            let account = detection
                .account_ids(DetectedProviderId::Claude)
                .pop()
                .unwrap();
            let sent = detection
                .read_credential(DetectedProviderId::Claude, &account)
                .unwrap()
                .credential_revision;
            let policy: serde_json::Value = serde_json::from_str(
                &fs::read_to_string(
                    dir.path()
                        .join(crate::request_policy::REQUEST_POLICY_FILE_NAME),
                )
                .unwrap(),
            )
            .unwrap();
            assert_eq!(
                policy["providers"]["claude"]["refusal_revisions"][&account],
                sent.as_str()
            );
            let restarted = ClaudeOauthRuntime::default();
            for (at, runtime) in [(NOW + 60_000, &runtime), (NOW + 120_000, &restarted)] {
                let outcome = guarded(&dir, &detection, runtime, &transport, at).await;
                assert!(
                    matches!(outcome, ClaudeOauthOutcome::Cached { .. }),
                    "{outcome:?}"
                );
            }
            assert_eq!(transport.inner.recorded_urls().len(), 2);
        }
    }

    /// The refusal revisions both languages share, from one vectors file.
    fn shared_revisions() -> Vec<(String, String)> {
        let document: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/core/src/contracts/claude-poll-vectors.json"
        ))
        .unwrap();
        document["revision"]["vectors"]
            .as_array()
            .unwrap()
            .iter()
            .map(|vector| {
                (
                    vector["token"].as_str().unwrap().to_string(),
                    vector["expected"].as_str().unwrap().to_string(),
                )
            })
            .collect()
    }

    /// Hotfix 2.1.5, change B: the desktop names a Claude login exactly the
    /// way the command line tool does, so either releases the other.
    #[test]
    fn the_claude_login_revision_is_the_shared_digest() {
        for (token, expected) in shared_revisions() {
            let dir = TempDir::new();
            claude_store(&dir, &token, LATER);
            let detection = DetectionStore::for_test_home(dir.path(), NOW);
            let account = detection
                .account_ids(DetectedProviderId::Claude)
                .pop()
                .unwrap();
            let secret = detection
                .read_credential(DetectedProviderId::Claude, &account)
                .unwrap();
            assert_eq!(secret.credential_revision, expected);
        }
    }

    /// A refusal the command line tool recorded in the shared lease holds the
    /// desktop off the same login, and ends the moment Claude Code rotates it.
    #[tokio::test]
    async fn a_refusal_the_cli_recorded_ends_the_moment_the_login_rotates() {
        let revisions = shared_revisions();
        let old = &revisions
            .iter()
            .find(|(token, _)| token == "synthetic-old-token")
            .unwrap()
            .1;
        let dir = TempDir::new();
        claude_store(&dir, "synthetic-old-token", LATER);
        fs::write(
            dir.path().join("acquisition-claude.json"),
            serde_json::json!({"lastAccount": null, "owner": null, "expiresAt": 0, "token": "",
                "nextAllowedAt": NOW + 86_400_000, "attempts": 1, "refusalRevision": old})
            .to_string(),
        )
        .unwrap();
        let detection = DetectionStore::for_test_home(dir.path(), NOW);
        let runtime = ClaudeOauthRuntime::default();
        let transport = RecordingTransport::replying(200, valid_body(), None);
        let held = guarded(&dir, &detection, &runtime, &transport, NOW + 60_000).await;
        assert!(matches!(held, ClaudeOauthOutcome::Cached { .. }), "{held:?}");
        assert!(transport.recorded_urls().is_empty());
        claude_store(&dir, "synthetic-new-token", LATER);
        let rotated = guarded(&dir, &detection, &runtime, &transport, NOW + 120_000).await;
        assert!(
            matches!(rotated, ClaudeOauthOutcome::CacheCommitted { .. }),
            "{rotated:?}"
        );
        assert_eq!(transport.recorded_secrets(), ["synthetic-new-token"]);
    }

    /// Hotfix 2.1.5, change C: the success schedule both languages read from
    /// one vectors file. Claude is next read after five minutes, or at the
    /// next reset still ahead when it comes first.
    #[test]
    fn every_shared_claude_success_vector() {
        let document: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/core/src/contracts/claude-poll-vectors.json"
        ))
        .unwrap();
        let millis = |value: &serde_json::Value| {
            crate::native_time::epoch_ms_from_rfc3339(value.as_str().unwrap()).unwrap()
        };
        for vector in document["schedule"]["success"].as_array().unwrap() {
            let resets = vector["resetAts"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|value| !value.is_null())
                .map(millis);
            assert_eq!(
                success_deadline_ms(millis(&vector["now"]), resets),
                millis(&vector["expected"]),
                "{}",
                vector["id"]
            );
        }
        assert_eq!(refresh_seconds(), 300);
    }

    /// A read two minutes before the session window resets is next due at the
    /// reset, durably, with only the desktop's small jitter after it; a read
    /// with no reset near is next due after five minutes.
    #[tokio::test]
    async fn a_read_just_before_a_reset_is_next_due_at_the_reset() {
        let reset = iso_from_epoch_ms(NOW + 120_000).unwrap();
        for (body, due) in [
            (
                format!(r#"{{"five_hour":{{"utilization":40,"resets_at":"{reset}"}},"seven_day":{{"utilization":41.2,"resets_at":"2026-08-24T12:00:00Z"}}}}"#),
                NOW + 120_000,
            ),
            (String::from_utf8(valid_body()).unwrap(), NOW + 300_000),
        ] {
            let dir = TempDir::new();
            claude_store(&dir, "synthetic-token", LATER);
            let detection = DetectionStore::for_test_home(dir.path(), NOW);
            let transport = RecordingTransport::replying(200, body.into_bytes(), None);
            let runtime = ClaudeOauthRuntime::default();
            let outcome = guarded(&dir, &detection, &runtime, &transport, NOW).await;
            assert!(
                matches!(outcome, ClaudeOauthOutcome::CacheCommitted { .. }),
                "{outcome:?}"
            );
            let account = detection
                .account_ids(DetectedProviderId::Claude)
                .pop()
                .unwrap();
            let policy: serde_json::Value = serde_json::from_str(
                &fs::read_to_string(
                    dir.path()
                        .join(crate::request_policy::REQUEST_POLICY_FILE_NAME),
                )
                .unwrap(),
            )
            .unwrap();
            let next = policy["providers"]["claude"]["accounts"][&account]
                .as_u64()
                .unwrap();
            let delay = (due - NOW) / 1_000;
            assert!(
                next >= due && next <= due + (delay / 5 + 1) * 1_000,
                "next {next} due {due}"
            );
            let restarted = guarded(&dir, &detection, &runtime, &transport, due - 1).await;
            assert!(
                matches!(restarted, ClaudeOauthOutcome::Cached { .. }),
                "{restarted:?}"
            );
            assert_eq!(transport.recorded_urls().len(), 1);
        }
    }

    /// Hotfix 2.1.5, change E. A successful Claude poll replaces that
    /// account's complete weekly set in the authoritative store: a weekly the
    /// poll no longer reports leaves, while another account and a newer
    /// observation stay. TypeScript twin: cache.test.ts, "a successful poll
    /// replaces the account weekly set". It lives here, beside `parse_usage`,
    /// because the integration test crates compile native_snapshot.rs alone.
    #[test]
    fn a_successful_claude_poll_replaces_the_accounts_weekly_set() {
        let dir = crate::test_support::TempDir::new();
        let writer = CacheWriter::at(Some(dir.path().to_path_buf()));
        let now = crate::native_time::epoch_ms_from_rfc3339("2026-08-19T10:40:00.000Z").expect("fixture clock");
        let poll = |account: &str, at: u64, weekly: u32, fable: Option<u32>| {
            let fable = fable.map_or(String::new(), |value| {
                format!(r#","seven_day_fable":{{"utilization":{value},"resets_at":"2026-08-24T12:00:00Z"}}"#)
            });
            let body = format!(r#"{{"seven_day":{{"utilization":{weekly},"resets_at":"2026-08-24T12:00:00Z"}}{fable}}}"#);
            let read = read_usage(&body, at, account);
            assert!(read.weekly_complete, "{body}");
            write_report_with(
                &writer,
                "CLAUDE",
                Some(account),
                CacheReport::Success(read.rows.expect("usage")),
                read.weekly_complete,
            )
            .expect("committed");
        };
        let stored = || {
            let text = std::fs::read_to_string(dir.path().join(crate::cache_write::AUTHORITATIVE_CACHE_FILE_NAME))
                .expect("authoritative store");
            let document: Value = serde_json::from_str(&text).expect("document");
            let mut rows: Vec<String> = document["snapshots"]
                .as_array()
                .expect("rows")
                .iter()
                .map(|row| format!("{} {} {}", row["meter"].as_str().unwrap(), row["accountId"].as_str().unwrap(), row["value"]))
                .collect();
            rows.sort();
            rows
        };
        poll("account-a", now, 41, Some(77));
        poll("account-b", now, 12, Some(30));
        poll("account-a", now + 300_000, 44, None);
        assert_eq!(
            stored(),
            ["SEVEN_DAY account-a 44.0", "SEVEN_DAY account-b 12.0", "SEVEN_DAY_FABLE account-b 30.0"]
        );
        /* The other process read Fable again at ten minutes; a response this
        process sent at nine and wrote late cannot remove or overwrite it. */
        poll("account-a", now + 600_000, 50, Some(80));
        poll("account-a", now + 540_000, 46, None);
        assert_eq!(
            stored(),
            [
                "SEVEN_DAY account-a 50.0",
                "SEVEN_DAY account-b 12.0",
                "SEVEN_DAY_FABLE account-a 80.0",
                "SEVEN_DAY_FABLE account-b 30.0"
            ]
        );
    }

    /// Hotfix 2.1.5 fix 4. A poll whose document dropped a weekly bucket as
    /// malformed adds the rows it read and deletes nothing; the document is the
    /// shared corpus case weekly-fable-malformed. TypeScript twin:
    /// refresh.test.ts, "keeps the stored Fable when the next poll states a
    /// malformed Fable bucket".
    #[tokio::test]
    async fn a_partial_claude_poll_deletes_no_weekly() {
        let case: Value = serde_json::from_str(include_str!(
            "../../../../packages/connectors/fixtures/cases/claude/weekly-fable-malformed.json"
        ))
        .unwrap();
        let now = crate::native_time::epoch_ms_from_rfc3339(case["now"].as_str().unwrap()).unwrap();
        let complete = r#"{"seven_day":{"utilization":12,"resets_at":"2026-08-11T12:00:00.000Z"},"seven_day_fable":{"utilization":33,"resets_at":"2026-08-11T12:00:00.000Z"}}"#;
        let dir = TempDir::new();
        for (body, at) in [(complete.to_string(), now - 360_000), (case["body"].to_string(), now)] {
            let outcome = collect_with_secret(
                &ClaudeOauthRuntime::default(),
                &RecordingTransport::replying(200, body.into_bytes(), None),
                writer(&dir),
                ACCOUNT,
                &secret("partial"),
                at,
            )
            .await;
            assert!(matches!(outcome, ClaudeOauthOutcome::CacheCommitted { .. }), "{outcome:?}");
        }
        let stored: Value = serde_json::from_str(
            &fs::read_to_string(dir.path().join(crate::cache_write::AUTHORITATIVE_CACHE_FILE_NAME)).unwrap(),
        )
        .unwrap();
        let mut rows: Vec<String> = stored["snapshots"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["meter"].as_str().unwrap().starts_with("SEVEN_DAY"))
            .map(|row| format!("{} {}", row["meter"].as_str().unwrap(), row["value"]))
            .collect();
        rows.sort();
        assert_eq!(rows, ["SEVEN_DAY 18.0", "SEVEN_DAY_FABLE 33.0"]);
    }

    /// Hotfix 2.1.5 round 2 fix 1. The worst healthy desktop schedule, walked
    /// with the real parts: the reading is stamped when its request starts,
    /// that request takes the whole network timeout, the next deadline is set
    /// from completion with the widest jitter the real rule gives, the
    /// collector tick that would have caught it passed just before, and the
    /// next request takes the whole timeout again. The old reading is still
    /// fresh, with its margin, when the new one is written.
    #[test]
    fn a_healthy_reading_is_still_fresh_when_the_next_one_is_written() {
        let jitter = |account: &String| {
            crate::request_policy::jittered_account_delay(DetectedProviderId::Claude, account, refresh_seconds())
        };
        let account = (0..2_000).map(|index| format!("claude-jitter-{index}")).max_by_key(jitter).unwrap();
        let timeout = crate::net::NETWORK_TIMEOUT_SECONDS * 1_000;
        let observed = NOW;
        let body = String::from_utf8(valid_body()).unwrap();
        let old = parse_usage(&body, observed, &account).expect("usage");
        let completed = observed + timeout;
        let dir = TempDir::new();
        let policy = RequestPolicy::at(Some(dir.path().to_path_buf()));
        let lease = policy
            .begin_with_revision(DetectedProviderId::Claude, &account, observed, Some("revision"))
            .expect("lease");
        // Production reads completion from its clock; here it is the argument.
        policy.complete_after(DetectedProviderId::Claude, &account, completed, refresh_seconds());
        drop(lease);
        let shared: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join("acquisition-claude.json")).unwrap()).unwrap();
        let deadline = shared["nextAllowedAt"].as_u64().unwrap();
        assert_eq!(deadline, completed + jitter(&account) * 1_000);
        let next_request = deadline + crate::collector_runtime::COLLECTOR_INTERVAL_SECONDS * 1_000;
        let written = next_request + timeout;
        for row in &old {
            let expires = crate::native_time::epoch_ms_from_rfc3339(&row.expires_at).unwrap();
            assert!(expires >= written + 15_000, "{} expires at {expires}, written at {written}", row.meter);
        }
        let (_, _, availability) =
            crate::data_rules::freshness_for("CLAUDE", "", "desktop", "internal_payload", observed as i64, written as i64);
        assert_eq!(availability, "fresh");
    }

    /// Hotfix 2.1.5 fix 2: the horizon is built from this reader's own parts,
    /// and a weekly the desktop stores carries it, so the status line, which
    /// reads the stored expiry, greys a reading the desktop could not refresh.
    #[tokio::test]
    async fn a_stored_claude_reading_expires_on_the_claude_horizon() {
        assert_eq!(
            crate::reader_registry::freshness_seconds("CLAUDE", "", "desktop", "internal_payload"),
            refresh_seconds()
                + refresh_seconds() / 5
                + crate::collector_runtime::COLLECTOR_INTERVAL_SECONDS
                + 2 * crate::net::NETWORK_TIMEOUT_SECONDS
                + 15
        );
        let dir = TempDir::new();
        let outcome = collect_with_secret(
            &ClaudeOauthRuntime::default(),
            &RecordingTransport::replying(200, valid_body(), None),
            writer(&dir),
            ACCOUNT,
            &secret("horizon"),
            NOW,
        )
        .await;
        assert!(matches!(outcome, ClaudeOauthOutcome::CacheCommitted { .. }), "{outcome:?}");
        let stored: Value = serde_json::from_str(
            &fs::read_to_string(dir.path().join(crate::cache_write::AUTHORITATIVE_CACHE_FILE_NAME)).unwrap(),
        )
        .unwrap();
        let weekly = stored["snapshots"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["meter"] == "SEVEN_DAY")
            .expect("the weekly");
        assert_eq!(
            weekly["expiresAt"].as_str(),
            iso_from_epoch_ms(NOW + crate::reader_registry::freshness_seconds("CLAUDE", "", "desktop", "internal_payload") * 1_000).as_deref()
        );
    }

    /* --------------------------------------------------- every bucket sent */

    /// One capture of the Claude Code 2.1.261 `api/oauth/usage` response.
    ///
    /// Every shape this reader has to survive is here at once: the five root
    /// windows the endpoint names, a root bucket this build has never heard
    /// of, the extra usage block, and the `limits` array, whose model scoped
    /// entries carry a display name rather than a fixed key. The percentages
    /// and the instants are this file's own; no account's readings are here.
    fn full_contract_body() -> String {
        r#"{
            "five_hour":{"utilization":23.5,"resets_at":"2026-08-19T15:00:00Z","overage_status":"none"},
            "seven_day":{"utilization":41.2,"resets_at":"2026-08-24T12:00:00Z"},
            "seven_day_oauth_apps":{"utilization":3.0,"resets_at":"2026-08-24T12:00:00Z"},
            "seven_day_opus":{"utilization":37.0,"resets_at":"2026-08-24T12:00:00Z"},
            "seven_day_sonnet":{"utilization":19.0,"resets_at":"2026-08-24T12:00:00Z"},
            "cinder_cove":{"utilization":8.5,"resets_at":"2026-08-24T12:00:00Z"},
            "extra_usage":{"is_enabled":true,"monthly_limit":100.0,"used_credits":12.5,
                "utilization":12.5,"currency":"USD","disabled_reason":null},
            "limits":[
                {"kind":"weekly_scoped","group":"model","percent":62.5,
                 "resets_at":"2026-08-24T12:00:00Z","scope":{"model":{"display_name":"Fable"}}},
                {"kind":"weekly_scoped","group":"model","percent":91.0,
                 "resets_at":"2026-08-24T12:00:00Z","scope":{"model":{"display_name":"Opus"}}},
                {"kind":"five_hour","group":"account","percent":23.5,
                 "resets_at":"2026-08-19T15:00:00Z","scope":{}}
            ]
        }"#
        .to_string()
    }

    fn meters(rows: &[Snapshot]) -> Vec<String> {
        rows.iter().map(|row| row.meter.clone()).collect()
    }

    fn meter<'a>(rows: &'a [Snapshot], code: &str) -> &'a Snapshot {
        rows.iter()
            .find(|row| row.meter == code)
            .unwrap_or_else(|| panic!("{code} is missing"))
    }

    #[test]
    fn every_bucket_the_endpoint_states_becomes_its_own_meter() {
        let rows = parse_usage(&full_contract_body(), NOW, ACCOUNT).expect("usage");

        assert_eq!(
            meters(&rows),
            [
                "FIVE_HOUR",
                "SEVEN_DAY",
                "SEVEN_DAY_OPUS",
                "SEVEN_DAY_SONNET",
                "SEVEN_DAY_OAUTH_APPS",
                "SEVEN_DAY_FABLE",
                "EXTRA_USAGE"
            ]
        );
        let fable = meter(&rows, "SEVEN_DAY_FABLE");
        assert_eq!(fable.value, 62.5);
        assert_eq!(fable.unit, "PERCENT");
        assert_eq!(fable.window.duration_seconds, Some(604_800));
        assert_eq!(fable.reset_at.as_deref(), Some("2026-08-24T12:00:00.000Z"));
        let extra = meter(&rows, "EXTRA_USAGE");
        assert_eq!(extra.value, 12.5);
        assert_eq!(extra.used_amount, Some(12.5));
        assert_eq!(extra.limit_amount, Some(100.0));
        assert_eq!(extra.currency.as_deref(), Some("USD"));
        assert!(rows
            .iter()
            .all(|row| row.account_id.as_deref() == Some(ACCOUNT)));
    }

    #[test]
    fn a_payload_with_no_session_window_still_reports_its_model_buckets() {
        let rows = parse_usage(
            r#"{
                "five_hour":null,
                "seven_day_opus":{"utilization":37.0,"resets_at":"2026-08-24T12:00:00Z"},
                "limits":[{"kind":"weekly_scoped","group":"model","percent":62.5,
                    "resets_at":"2026-08-24T12:00:00Z",
                    "scope":{"model":{"display_name":"Fable"}}}]
            }"#,
            NOW,
            ACCOUNT,
        )
        .expect("usage");

        assert_eq!(meters(&rows), ["SEVEN_DAY_OPUS", "SEVEN_DAY_FABLE"]);
        assert_eq!(meter(&rows, "SEVEN_DAY_FABLE").value, 62.5);
    }

    #[test]
    fn one_malformed_bucket_is_dropped_without_taking_the_others() {
        let rows = parse_usage(
            r#"{
                "five_hour":{"utilization":23.5,"resets_at":"2026-08-19T15:00:00Z"},
                "seven_day":{"utilization":41.2,"resets_at":"2026-08-24T12:00:00Z"},
                "seven_day_sonnet":{"utilization":"nineteen","resets_at":"2026-08-24T12:00:00Z"},
                "seven_day_opus":{"utilization":37.0,"resets_at":"2020-01-01T00:00:00Z"},
                "limits":[{"kind":"weekly_scoped","group":"model","percent":140.0,
                    "resets_at":"2026-08-24T12:00:00Z",
                    "scope":{"model":{"display_name":"Fable"}}}]
            }"#,
            NOW,
            ACCOUNT,
        )
        .expect("usage");

        assert_eq!(meters(&rows), ["FIVE_HOUR", "SEVEN_DAY"]);
    }

    #[test]
    fn a_model_stated_twice_is_reported_once_from_its_root_bucket() {
        let rows = parse_usage(
            r#"{
                "seven_day":{"utilization":41.2,"resets_at":"2026-08-24T12:00:00Z"},
                "seven_day_opus":{"utilization":37.0,"resets_at":"2026-08-24T12:00:00Z"},
                "limits":[
                    {"kind":"weekly_scoped","group":"model","percent":91.0,
                     "resets_at":"2026-08-24T12:00:00Z",
                     "scope":{"model":{"display_name":"Opus"}}},
                    {"kind":"weekly_scoped","group":"model","percent":11.0,
                     "resets_at":"2026-08-24T12:00:00Z",
                     "scope":{"model":{"display_name":"opus"}}}
                ]
            }"#,
            NOW,
            ACCOUNT,
        )
        .expect("usage");

        assert_eq!(meters(&rows), ["SEVEN_DAY", "SEVEN_DAY_OPUS"]);
        assert_eq!(meter(&rows, "SEVEN_DAY_OPUS").value, 37.0);
    }

    #[test]
    fn the_same_payload_names_the_same_meters_in_the_same_order_every_time() {
        let body = full_contract_body();
        let first = parse_usage(&body, NOW, ACCOUNT).expect("usage");
        let second = parse_usage(&body, NOW, ACCOUNT).expect("usage");

        assert_eq!(meters(&first), meters(&second));
        assert_eq!(
            serde_json::to_string(&first).expect("wire"),
            serde_json::to_string(&second).expect("wire")
        );
    }

    #[test]
    fn extra_usage_keeps_its_dollars_only_in_the_currency_the_cache_states() {
        let rows = parse_usage(
            r#"{
                "seven_day":{"utilization":41.2,"resets_at":"2026-08-24T12:00:00Z"},
                "extra_usage":{"is_enabled":true,"monthly_limit":80.0,"used_credits":20.0,
                    "utilization":25.0,"currency":"EUR","disabled_reason":null}
            }"#,
            NOW,
            ACCOUNT,
        )
        .expect("usage");

        let extra = meter(&rows, "EXTRA_USAGE");
        assert_eq!(extra.value, 25.0);
        assert_eq!(extra.used_amount, None);
        assert_eq!(extra.limit_amount, None);
        assert_eq!(extra.currency, None);
    }

    #[test]
    fn the_contract_is_unknown_only_when_no_bucket_survives() {
        for body in [
            r#"{}"#,
            r#"{"usage":40}"#,
            r#"{"five_hour":{"utilization":"20","resets_at":"2026-08-19T15:00:00Z"}}"#,
            r#"{"five_hour":{"utilization":20,"resets_at":"2020-01-01T00:00:00Z"}}"#,
            r#"{"five_hour":{"utilization":101,"resets_at":"2026-08-19T15:00:00Z"}}"#,
            r#"{"extra_usage":{"is_enabled":false,"monthly_limit":100,"used_credits":4}}"#,
        ] {
            assert!(parse_usage(body, NOW, ACCOUNT).is_none());
        }
        assert!(parse_usage(
            r#"{"five_hour":{"utilization":20,"resets_at":"2026-08-19T15:00:00Z"}}"#,
            NOW,
            ACCOUNT
        )
        .is_some());
    }

    /// The bug was that the desktop showed nothing, so parsing is only half of
    /// it: every new meter has to survive the cache's own validator too, which
    /// drops a row it does not accept without saying so.
    #[tokio::test]
    async fn every_new_meter_survives_the_write_and_reaches_the_cache() {
        let dir = TempDir::new();
        let transport = RecordingTransport::replying(200, full_contract_body().into_bytes(), None);
        let outcome = collect_with_secret(
            &ClaudeOauthRuntime::default(),
            &transport,
            writer(&dir),
            ACCOUNT,
            &secret("every-bucket"),
            NOW,
        )
        .await;

        assert!(matches!(outcome, ClaudeOauthOutcome::CacheCommitted { .. }));
        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).expect("cache")
            + &fs::read_to_string(dir.path().join("openlimiter-authoritative.json")).unwrap_or_default();
        for meter in [
            "FIVE_HOUR",
            "SEVEN_DAY",
            "SEVEN_DAY_OPUS",
            "SEVEN_DAY_SONNET",
            "SEVEN_DAY_OAUTH_APPS",
            "SEVEN_DAY_FABLE",
            "EXTRA_USAGE",
        ] {
            assert!(cache.contains(meter), "{meter} never reached the cache");
        }
        assert!(cache.contains("\"usedAmount\":12.5"));
        assert!(cache.contains("\"limitAmount\":100.0"));
        assert!(!cache.contains(TOKEN));
    }

    /// A display name is the provider's prose, so its capitalisation is not a
    /// promise. The same model arriving as a root key and as a display name
    /// that differs only in case is still one allowance and one bar.
    #[test]
    fn a_model_named_in_a_different_case_still_dedupes_to_one_meter() {
        let rows = parse_usage(
            r#"{
                "seven_day_opus":{"utilization":37.0,"resets_at":"2026-08-24T12:00:00Z"},
                "limits":[{"kind":"weekly_scoped","group":"model","percent":91.0,
                    "resets_at":"2026-08-24T12:00:00Z",
                    "scope":{"model":{"display_name":"OPUS"}}}]
            }"#,
            NOW,
            ACCOUNT,
        )
        .expect("usage");

        assert_eq!(meters(&rows), ["SEVEN_DAY_OPUS"]);
        assert_eq!(meter(&rows, "SEVEN_DAY_OPUS").value, 37.0);
    }

    /// Extra usage is the one meter that can honestly read past its own limit.
    ///
    /// The allowance is a budget a working session can overrun between two
    /// polls, and the endpoint keeps counting once it does. Dropping the
    /// bucket there would hide the overspend exactly when it matters most, so
    /// the reading is kept, the bar reads full, and both dollar figures stay
    /// as the endpoint stated them. A root window above 100 is a different
    /// thing, a percentage that cannot be one, and still drops alone.
    #[test]
    fn an_overspent_extra_usage_allowance_reads_full_rather_than_vanishing() {
        let stated = parse_usage(
            r#"{
                "seven_day":{"utilization":41.2,"resets_at":"2026-08-24T12:00:00Z"},
                "extra_usage":{"is_enabled":true,"monthly_limit":50.0,"used_credits":62.5,
                    "utilization":125.0,"currency":"USD","disabled_reason":null}
            }"#,
            NOW,
            ACCOUNT,
        )
        .expect("usage");

        let extra = meter(&stated, "EXTRA_USAGE");
        assert_eq!(extra.value, 100.0);
        assert_eq!(extra.used_amount, Some(62.5));
        assert_eq!(extra.limit_amount, Some(50.0));
        assert_eq!(extra.currency.as_deref(), Some("USD"));

        /* The same overspend with no utilization stated, derived from the two
        amounts, reads the same. */
        let derived = parse_usage(
            r#"{
                "extra_usage":{"is_enabled":true,"monthly_limit":50.0,"used_credits":62.5,
                    "currency":"USD","disabled_reason":null}
            }"#,
            NOW,
            ACCOUNT,
        )
        .expect("usage");
        assert_eq!(meter(&derived, "EXTRA_USAGE").value, 100.0);
        assert_eq!(meter(&derived, "EXTRA_USAGE").limit_amount, Some(50.0));

        /* And the root windows keep the rule they had: a utilization that
        cannot be a percentage is malformed, and costs only its own bucket. */
        let root = parse_usage(
            r#"{
                "five_hour":{"utilization":101,"resets_at":"2026-08-19T15:00:00Z"},
                "seven_day":{"utilization":41.2,"resets_at":"2026-08-24T12:00:00Z"}
            }"#,
            NOW,
            ACCOUNT,
        )
        .expect("usage");
        assert_eq!(meters(&root), ["SEVEN_DAY"]);
    }
}
