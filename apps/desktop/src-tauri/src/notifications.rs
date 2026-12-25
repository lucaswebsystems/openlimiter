use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::Mutex;

use chrono::{DateTime, Local, NaiveTime, TimeZone, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{data_rules, native_snapshot::Snapshot, native_time::epoch_ms_from_rfc3339};

const NOTIFICATIONS_FILE_NAME: &str = "notifications-v2.json";
const EXTRA_HISTORY: &str = "notifications-v2-extra.json";
const DOCUMENT_VERSION: u8 = 2;
// Persisted local channel name. Keep it stable so existing dedupe keys survive upgrades.
// These events never enter the remote push or email delivery path.
const CHANNEL: &str = "push";
const THRESHOLDS: [u32; 3] = [60, 80, 90];
const MAX_EVENTS: usize = 40;
const MAX_RECORDS: usize = 512;
const MAX_SAMPLES: usize = 256;
const MAX_METERS: usize = MAX_SAMPLES * 4;
const LOW_RESET_PERCENT: f64 = 10.0;
const RESET_DROP_PERCENT: f64 = 40.0;
const RESET_HIGH_PERCENT: f64 = 60.0;
/// The smallest forward move of a window end that counts as a new window:
/// above the seconds two writers of one window disagree by, below the five
/// minutes of the shortest real window (Kimi).
const MIN_WINDOW_ADVANCE_SECONDS: i64 = 60;
const RESET_CONFIRM_SECONDS: i64 = 5 * 60;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationMeter {
    ProviderUsagePercent,
    ApiBudgetPercent,
}

impl NotificationMeter {
    fn maximum(self) -> f64 {
        match self {
            Self::ProviderUsagePercent => 100.0,
            Self::ApiBudgetPercent => 100_000.0,
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::ProviderUsagePercent => "provider_usage_percent",
            Self::ApiBudgetPercent => "api_budget_percent",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct NotificationSample {
    account_id: String,
    provider: String,
    meter: NotificationMeter,
    window_name: String,
    window_id: String,
    window_is_authoritative: bool,
    value: f64,
    observed_at: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationSettings {
    pub enabled: bool,
    pub threshold_60: bool,
    pub threshold_80: bool,
    pub threshold_90: bool,
    pub reset: bool,
    pub time_zone: String,
    pub follow_system_time_zone: bool,
    pub quiet_start: String,
    pub quiet_end: String,
    pub snoozed_until: Option<String>,
    pub channel_epoch: u64,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            threshold_60: true,
            threshold_80: true,
            threshold_90: true,
            reset: true,
            time_zone: "UTC".to_string(),
            follow_system_time_zone: true,
            quiet_start: "00:00".to_string(),
            quiet_end: "00:00".to_string(),
            snoozed_until: None,
            channel_epoch: 1,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationSettingsInput {
    pub enabled: bool,
    pub threshold_60: bool,
    pub threshold_80: bool,
    pub threshold_90: bool,
    pub reset: bool,
    pub time_zone: String,
    pub follow_system_time_zone: bool,
    pub quiet_start: String,
    pub quiet_end: String,
    pub snoozed_until: Option<String>,
    // Settings sends the last response back; the native writer owns the next epoch.
    #[serde(default, rename = "channelEpoch")]
    _channel_epoch: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LowCandidate {
    observed_at: i64,
    value: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MeterState {
    account_id: String,
    provider: String,
    meter: NotificationMeter,
    window_name: String,
    window_id: String,
    window_is_authoritative: bool,
    reset_id: u64,
    last_observed_at: i64,
    last_value: f64,
    peak_value: f64,
    low_candidate: Option<LowCandidate>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AlertRecord {
    uniqueness_key: String,
    event_id: String,
    account_id: String,
    provider: String,
    meter: NotificationMeter,
    window_id: String,
    reset_id: u64,
    threshold: String,
    channel: String,
    status: String,
    observed_at: i64,
    value: f64,
    channel_epoch: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationEvent {
    id: String,
    account_id: String,
    provider: String,
    meter: NotificationMeter,
    window_name: String,
    window_id: String,
    reset_id: u64,
    kind: String,
    channel: String,
    status: String,
    value: f64,
    observed_at: i64,
    created_at: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NotificationDocument {
    version: u8,
    settings: NotificationSettings,
    meters: BTreeMap<String, MeterState>,
    records: Vec<AlertRecord>,
    events: VecDeque<NotificationEvent>,
}

impl Default for NotificationDocument {
    fn default() -> Self {
        Self {
            version: DOCUMENT_VERSION,
            settings: NotificationSettings::default(),
            meters: BTreeMap::new(),
            records: Vec::new(),
            events: VecDeque::new(),
        }
    }
}

#[derive(Clone)]
struct Popup {
    event_id: String,
    provider: String,
    threshold: String,
}

struct Evaluation {
    #[cfg(test)]
    created: Vec<NotificationEvent>,
    popups: Vec<Popup>,
    /// One short code per sample left out, in batch order.
    skipped: Vec<&'static str>,
}

pub struct NotificationState {
    file: Option<PathBuf>,
    document: Mutex<Option<NotificationDocument>>,
    refused: crate::notice::Refused<Popup>,
}

impl Default for NotificationState {
    fn default() -> Self {
        Self::at(crate::state::state_directory())
    }
}

impl NotificationState {
    #[cfg_attr(not(test), allow(dead_code))]
    fn at(directory: Option<PathBuf>) -> Self {
        let file = directory.map(|value| value.join(NOTIFICATIONS_FILE_NAME));
        let document = file.as_ref().map_or_else(|| Some(NotificationDocument::default()), |path| {
            let mut main = NotificationDocument::default();
            for (file, extra) in [(path.clone(), false), (path.with_file_name(EXTRA_HISTORY), true)] {
                let text = match crate::fsx::bounded_read_result(&file, crate::fsx::MAX_STATE_FILE_BYTES) {
                    Err(crate::fsx::ReadFailure::Missing) => continue,
                    result => result.ok()?,
                };
                if !extra {
                    main = serde_json::from_str(&text).ok().filter(valid_document)?;
                    continue;
                }
                // Only the first file owns the settings, including edits made by 2.1.14.
                let mut value = serde_json::from_str::<crate::strict_json::StrictValue>(&text).ok()?.0;
                let fields = value.as_object_mut()?;
                if fields.contains_key("settings") { return None; }
                fields.insert("settings".into(), serde_json::to_value(&main.settings).ok()?);
                let other = serde_json::from_value(value).ok().filter(valid_document)?;
                main.meters.extend(other.meters);
                main.records.extend(other.records);
                main.records.sort_by_key(|record| record.observed_at);
                main.records.drain(..main.records.len().saturating_sub(MAX_RECORDS));
                main.events.extend(other.events);
                main.events.make_contiguous().sort_by_key(|event| std::cmp::Reverse(event.created_at));
                main.events.truncate(MAX_EVENTS);
            }
            Some(main)
        });
        Self {
            file,
            document: Mutex::new(document),
            refused: Default::default(),
        }
    }

    /// Whether the desktop refused a popup that is still to be offered again.
    pub(crate) fn waiting(&self) -> bool {
        !self.refused.is_empty()
    }

    fn persist(&self, document: &NotificationDocument) -> Result<(), String> {
        let path = self.file.as_ref().ok_or_else(storage_error)?;
        let parent = path.parent().ok_or_else(storage_error)?;
        crate::fsx::ensure_private_dir(parent).map_err(|_| storage_error())?;
        for (file, legacy) in [(path.with_file_name(EXTRA_HISTORY), false), (path.clone(), true)] {
            let belongs = |provider: &str| crate::cache_write::legacy(provider) == legacy;
            let mut part = document.clone();
            part.meters.retain(|_, state| belongs(&state.provider));
            part.records.retain(|record| belongs(&record.provider));
            part.events.retain(|event| belongs(&event.provider));
            let mut value = serde_json::to_value(part).map_err(|_| storage_error())?;
            if !legacy {
                value.as_object_mut().ok_or_else(storage_error)?.remove("settings");
            }
            let encoded = value.to_string();
            if encoded.len() as u64 > crate::fsx::MAX_STATE_FILE_BYTES {
                return Err(storage_error());
            }
            crate::fsx::atomic_write(&file, &encoded).map_err(|_| storage_error())?;
        }
        Ok(())
    }
}

fn storage_error() -> String {
    "notification_state_unavailable".to_string()
}

fn valid_document(document: &NotificationDocument) -> bool {
    document.version == DOCUMENT_VERSION
        && document.meters.len() <= MAX_METERS
        && document.records.len() <= MAX_RECORDS
        && document.events.len() <= MAX_EVENTS
        && valid_settings(&document.settings)
        && document.meters.values().all(|state| {
            valid_account(&state.account_id)
                && valid_provider(&state.provider)
                && valid_text(&state.window_name, 96)
                && valid_text(&state.window_id, 128)
                && state.last_value.is_finite()
                && (0.0..=state.meter.maximum()).contains(&state.last_value)
                && state.peak_value.is_finite()
                && state.peak_value >= state.last_value
        })
}

fn valid_text(value: &str, maximum: usize) -> bool {
    !value.is_empty() && value.chars().count() <= maximum && !value.chars().any(char::is_control)
}

fn valid_account(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_lowercase() || first.is_ascii_digit())
        && value.chars().count() <= 64
        && chars.all(|character| {
            character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
        })
}

/// Exactly the providers a row can name. A hand list here once left out
/// CURSOR, and every Cursor reading then refused the whole batch (2.1.8).
fn valid_provider(value: &str) -> bool {
    crate::native_snapshot::PROVIDER_CODES.contains(&value)
}

/// The instant a sample was observed, or the short code saying why the
/// sample cannot be used. A bad sample is skipped, never the whole batch.
fn checked_sample(sample: &NotificationSample) -> Result<i64, &'static str> {
    let observed_at = parse_observed_at(&sample.observed_at).ok_or("invalid_observed_at")?;
    if !valid_account(&sample.account_id) {
        Err("invalid_account")
    } else if !valid_provider(&sample.provider) {
        Err("unknown_provider")
    } else if !valid_text(&sample.window_name, 96) || !valid_text(&sample.window_id, 128) {
        Err("invalid_window")
    } else if !sample.value.is_finite() || !(0.0..=sample.meter.maximum()).contains(&sample.value) {
        Err("invalid_value")
    } else {
        Ok(observed_at)
    }
}

/// Projection sets each row's expiry from its own source and meter.
pub(crate) fn alert_samples(rows: &[Snapshot], now: u64) -> Vec<NotificationSample> {
    rows.iter()
        .filter(|row| {
            data_rules::percentage(row)
                && epoch_ms_from_rfc3339(&row.observed_at).is_some_and(|at| at <= now)
                && epoch_ms_from_rfc3339(&row.expires_at).is_some_and(|at| now < at)
                && !data_rules::reset_passed(row, now as i64)
        })
        .map(|row| NotificationSample {
            account_id: row.account_id.clone().unwrap_or_else(|| "default".into()),
            provider: row.provider.clone(),
            meter: NotificationMeter::ProviderUsagePercent,
            window_name: row.meter.clone(),
            window_id: row.reset_at.clone().unwrap_or_else(|| format!("meter:{}", row.meter)),
            window_is_authoritative: row.reset_at.is_some(),
            value: row.value,
            observed_at: row.observed_at.clone(),
        })
        .collect()
}

fn parse_observed_at(value: &str) -> Option<i64> {
    if value.len() > 64 {
        return None;
    }
    time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|value| value.unix_timestamp())
}

fn parse_clock(value: &str) -> Option<NaiveTime> {
    let (hour, minute) = value.split_once(':')?;
    if hour.len() != 2 || minute.len() != 2 {
        return None;
    }
    NaiveTime::from_hms_opt(hour.parse().ok()?, minute.parse().ok()?, 0)
}

fn parse_snooze(value: Option<&str>) -> Option<Option<i64>> {
    match value {
        None => Some(None),
        Some(value) if value.len() <= 64 => {
            let parsed =
                time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
                    .ok()?;
            (parsed.offset() == time::UtcOffset::UTC).then_some(Some(parsed.unix_timestamp()))
        }
        Some(_) => None,
    }
}

fn valid_settings(settings: &NotificationSettings) -> bool {
    settings.time_zone.parse::<Tz>().is_ok()
        && parse_clock(&settings.quiet_start).is_some()
        && parse_clock(&settings.quiet_end).is_some()
        && parse_snooze(settings.snoozed_until.as_deref()).is_some()
        && settings.channel_epoch > 0
}

fn in_quiet_hours(settings: &NotificationSettings, now: i64) -> bool {
    let Ok(zone) = settings.time_zone.parse::<Tz>() else {
        return true;
    };
    let (Some(start), Some(end)) = (
        parse_clock(&settings.quiet_start),
        parse_clock(&settings.quiet_end),
    ) else {
        return true;
    };
    if start == end {
        return false;
    }
    let Some(utc) = DateTime::<Utc>::from_timestamp(now, 0) else {
        return true;
    };
    // Ask the OS for this instant's local clock, including daylight saving.
    // If it cannot resolve the instant, keep the saved zone (initially UTC).
    let current = if settings.follow_system_time_zone {
        Local.timestamp_opt(now, 0).single().map(|local| local.time())
    } else {
        None
    }.unwrap_or_else(|| utc.with_timezone(&zone).time());
    if start < end {
        current >= start && current < end
    } else {
        current >= start || current < end
    }
}

fn is_snoozed(settings: &NotificationSettings, now: i64) -> bool {
    parse_snooze(settings.snoozed_until.as_deref())
        .flatten()
        .is_some_and(|until| now < until)
}

fn threshold_enabled(settings: &NotificationSettings, threshold: u32) -> bool {
    match threshold {
        60 => settings.threshold_60,
        80 => settings.threshold_80,
        90 => settings.threshold_90,
        _ => false,
    }
}

/// Local desktop popups are free, including without an OpenLimiter login.
/// Entitlement and trial expiry cannot override local notification preferences.
fn popup_allowed(settings: &NotificationSettings, kind: &str, now: i64) -> bool {
    let kind_enabled = match kind {
        "reset" => settings.reset,
        "60" => settings.threshold_60,
        "80" => settings.threshold_80,
        "90" => settings.threshold_90,
        _ => false,
    };
    settings.enabled && kind_enabled && !in_quiet_hours(settings, now) && !is_snoozed(settings, now)
}

fn identity(sample: &NotificationSample) -> String {
    serde_json::to_string(&(
        &sample.account_id,
        &sample.provider,
        sample.meter.code(),
        &sample.window_name,
    ))
    .unwrap_or_default()
}

fn uniqueness_key(
    sample: &NotificationSample,
    window_id: &str,
    reset_id: u64,
    threshold: &str,
) -> String {
    /* The window name keeps sibling meters of one account apart: every row
    carries the same meter code, and two windows can share an end. */
    serde_json::to_string(&(
        &sample.account_id,
        &sample.provider,
        sample.meter.code(),
        &sample.window_name,
        window_id,
        reset_id,
        threshold,
        CHANNEL,
        if threshold == "reset" {
            "reset"
        } else {
            "threshold"
        },
    ))
    .unwrap_or_default()
}

fn authoritative_window_advanced(
    previous: &MeterState,
    sample: &NotificationSample,
    observed_at: i64,
) -> bool {
    if !previous.window_is_authoritative
        || !sample.window_is_authoritative
        || previous.window_id == sample.window_id
    {
        return false;
    }
    /* A real reset moves the window end forward by about its duration (five
    hours, a week). Two writers of the same window can disagree by seconds
    (the status line rounds, the usage poll does not) or a host can slide the
    end by a second per render; neither may count as a new window, or every
    render raises a reset alert (2026-10-08, one toast per second).
    The jump must also be larger than what was left of the old window. An idle
    rolling window reported as "now plus five hours" (OpenCode) slides minutes
    per poll while hours remain, and is the same window (2026-11-18, one toast
    per poll). A rollover after the end, or one announced minutes early, jumps
    further than what was left, so it still counts.
    ponytail: a correction larger than the time left, made just before the
    end, counts as one reset; telling it apart needs the window's duration,
    which samples do not carry. */
    match (
        parse_observed_at(&previous.window_id),
        parse_observed_at(&sample.window_id),
    ) {
        (Some(old), Some(new)) => {
            new - old >= MIN_WINDOW_ADVANCE_SECONDS && old - observed_at < new - old
        }
        _ => false,
    }
}

fn hysteresis_reset(
    previous: &mut MeterState,
    sample: &NotificationSample,
    observed_at: i64,
) -> bool {
    if sample.window_is_authoritative {
        previous.low_candidate = None;
        return false;
    }
    if sample.value > LOW_RESET_PERCENT || previous.peak_value < RESET_HIGH_PERCENT {
        previous.low_candidate = None;
        return false;
    }
    let drop = previous.last_value - sample.value;
    match &previous.low_candidate {
        None if drop >= RESET_DROP_PERCENT => {
            previous.low_candidate = Some(LowCandidate {
                observed_at,
                value: sample.value,
            });
            false
        }
        Some(first)
            if observed_at > first.observed_at
                && observed_at - first.observed_at >= RESET_CONFIRM_SECONDS
                && first.value <= LOW_RESET_PERCENT =>
        {
            true
        }
        _ => false,
    }
}

fn record_event(
    document: &mut NotificationDocument,
    sample: &NotificationSample,
    reset_id: u64,
    threshold: &str,
    status: &str,
    observed_at: i64,
    now: i64,
) -> Option<NotificationEvent> {
    let key = uniqueness_key(sample, &sample.window_id, reset_id, threshold);
    if document
        .records
        .iter()
        .any(|record| record.uniqueness_key == key)
    {
        return None;
    }
    let event_id = uuid::Uuid::new_v4().to_string();
    document.records.push(AlertRecord {
        uniqueness_key: key,
        event_id: event_id.clone(),
        account_id: sample.account_id.clone(),
        provider: sample.provider.clone(),
        meter: sample.meter,
        window_id: sample.window_id.clone(),
        reset_id,
        threshold: threshold.to_string(),
        channel: CHANNEL.to_string(),
        status: status.to_string(),
        observed_at,
        value: sample.value,
        channel_epoch: document.settings.channel_epoch,
    });
    if document.records.len() > MAX_RECORDS {
        let remove = document.records.len() - MAX_RECORDS;
        document.records.drain(0..remove);
    }
    let event = NotificationEvent {
        id: event_id,
        account_id: sample.account_id.clone(),
        provider: sample.provider.clone(),
        meter: sample.meter,
        window_name: sample.window_name.clone(),
        window_id: sample.window_id.clone(),
        reset_id,
        kind: if threshold == "reset" {
            "reset".to_string()
        } else {
            format!("threshold_{threshold}")
        },
        channel: CHANNEL.to_string(),
        status: status.to_string(),
        value: sample.value,
        observed_at,
        created_at: now,
    };
    document.events.push_front(event.clone());
    document.events.truncate(MAX_EVENTS);
    Some(event)
}

/// Evaluate local crossings without consulting an account or subscription.
/// Remote push and email use their own Pro gated delivery path.
fn evaluate_document(
    document: &mut NotificationDocument,
    samples: Vec<NotificationSample>,
    now: i64,
) -> Result<Evaluation, String> {
    if samples.len() > MAX_SAMPLES {
        return Err("invalid_input".to_string());
    }
    #[cfg(test)]
    let mut created = Vec::new();
    let mut popups = Vec::new();
    let mut skipped = Vec::new();
    let mut current = std::collections::BTreeSet::new();
    for sample in samples {
        let observed_at = match checked_sample(&sample) {
            Ok(observed_at) => observed_at,
            Err(reason) => {
                skipped.push(reason);
                continue;
            }
        };
        let key = identity(&sample);
        current.insert(key.clone());
        let Some(mut previous) = document.meters.remove(&key) else {
            document.meters.insert(
                key,
                MeterState {
                    account_id: sample.account_id,
                    provider: sample.provider,
                    meter: sample.meter,
                    window_name: sample.window_name,
                    window_id: sample.window_id,
                    window_is_authoritative: sample.window_is_authoritative,
                    reset_id: 0,
                    last_observed_at: observed_at,
                    last_value: sample.value,
                    peak_value: sample.value,
                    low_candidate: None,
                },
            );
            continue;
        };
        if observed_at <= previous.last_observed_at {
            document.meters.insert(key, previous);
            continue;
        }

        let authoritative_reset = authoritative_window_advanced(&previous, &sample, observed_at);
        let inferred_reset = hysteresis_reset(&mut previous, &sample, observed_at);
        if authoritative_reset || inferred_reset {
            /* A window nobody used turning over is not news: the reset still
            re-arms the thresholds, but raises no alert (2026-11-18). */
            let was_used = previous.peak_value > 0.0;
            previous.reset_id = previous.reset_id.saturating_add(1);
            previous.low_candidate = None;
            previous.peak_value = sample.value;
            /* The new window's first reading is checked for crossings from zero. */
            previous.last_value = 0.0;
            let status = if popup_allowed(&document.settings, "reset", now) {
                "queued"
            } else {
                "suppressed"
            };
            let event = if was_used {
                record_event(document, &sample, previous.reset_id, "reset", status, observed_at, now)
            } else {
                None
            };
            if let Some(event) = event {
                if status == "queued" {
                    popups.push(Popup {
                        event_id: event.id.clone(),
                        provider: event.provider.clone(),
                        threshold: "reset".to_string(),
                    });
                }
                #[cfg(test)]
                created.push(event);
            }
        }
        let crossed = THRESHOLDS
            .into_iter()
            .filter(|threshold| {
                previous.last_value < f64::from(*threshold)
                    && sample.value >= f64::from(*threshold)
            })
            .collect::<Vec<_>>();
        let highest = crossed
            .iter()
            .rev()
            .copied()
            .find(|threshold| threshold_enabled(&document.settings, *threshold));
        for threshold in crossed
            .iter()
            .copied()
            .filter(|value| Some(*value) != highest)
        {
            let status = if threshold_enabled(&document.settings, threshold) {
                "coalesced"
            } else {
                "suppressed"
            };
            let _ = record_event(
                document,
                &sample,
                previous.reset_id,
                &threshold.to_string(),
                status,
                observed_at,
                now,
            );
        }
        if let Some(highest) = highest {
            let highest_text = highest.to_string();
            let status = if popup_allowed(&document.settings, &highest_text, now) {
                "queued"
            } else {
                "suppressed"
            };
            if let Some(event) = record_event(
                document,
                &sample,
                previous.reset_id,
                &highest_text,
                status,
                observed_at,
                now,
            ) {
                if status == "queued" {
                    popups.push(Popup {
                        event_id: event.id.clone(),
                        provider: event.provider.clone(),
                        threshold: highest_text,
                    });
                }
                #[cfg(test)]
                created.push(event);
            }
        }
        previous.peak_value = previous.peak_value.max(sample.value);
        previous.window_name = sample.window_name;
        /* An authoritative window end only moves forward. A second writer
        still reporting an earlier end (a stale source, the window before) is
        ignored, so ends that alternate can never raise a reset each time. */
        let moves_back = previous.window_is_authoritative
            && sample.window_is_authoritative
            && matches!(
                (parse_observed_at(&previous.window_id), parse_observed_at(&sample.window_id)),
                (Some(old), Some(new)) if new < old
            );
        /* A reading without an end (Codex may omit `resetsAt`) never erases
        the last authoritative end, or ends alternating around it would raise
        resets again. */
        let drops_end = previous.window_is_authoritative && !sample.window_is_authoritative;
        if !moves_back && !drops_end {
            previous.window_id = sample.window_id;
        }
        let sample_is_authoritative = sample.window_is_authoritative;
        previous.window_is_authoritative = sample_is_authoritative || previous.window_is_authoritative;
        previous.last_observed_at = observed_at;
        previous.last_value = sample.value;
        document.meters.insert(key, previous);
    }
    // Even a repeated observation protects its meter. Long window names can
    // reach the file size bound before the meter count reaches its limit.
    let mut bytes = serde_json::to_vec(&document).map_err(|_| storage_error())?.len();
    // A queued popup can still become suppressed in both lists after this save.
    let queued = document.records.iter().filter(|r| r.status == "queued").count()
        + document.events.iter().filter(|e| e.status == "queued").count();
    let limit = crate::fsx::MAX_STATE_FILE_BYTES as usize - 4 * queued;
    if document.meters.len() > MAX_METERS || bytes > limit {
        let mut inactive: Vec<_> = document.meters.iter()
            .filter(|(key, _)| !current.contains(*key))
            .map(|(key, state)| (state.last_observed_at, key.clone()))
            .collect();
        inactive.sort_unstable();
        for (_, key) in inactive {
            if document.meters.len() <= MAX_METERS && bytes <= limit {
                break;
            }
            if let Some(state) = document.meters.remove(&key) {
                // The pair's brackets replace the object's colon and comma.
                bytes -= serde_json::to_vec(&(key, state)).map_err(|_| storage_error())?.len() - 1;
            }
        }
        // A full batch of crossings can fill the file even with only live meters.
        let mut remove = 0;
        for record in &document.records {
            if bytes <= limit { break; }
            bytes -= serde_json::to_vec(record).map_err(|_| storage_error())?.len() + 1;
            remove += 1;
        }
        document.records.drain(..remove);
    }
    Ok(Evaluation {
        #[cfg(test)]
        created,
        popups,
        skipped,
    })
}

fn mark_popup(document: &mut NotificationDocument, event_id: &str, delivered: bool) {
    let status = if delivered { "complete" } else { "suppressed" };
    if let Some(record) = document
        .records
        .iter_mut()
        .find(|record| record.event_id == event_id)
    {
        record.status = status.to_string();
    }
    if let Some(event) = document
        .events
        .iter_mut()
        .find(|event| event.id == event_id)
    {
        event.status = status.to_string();
    }
}

pub(crate) fn evaluate(
    state: &NotificationState,
    samples: Vec<NotificationSample>,
    now: i64,
    mut show: impl FnMut(String, String) -> bool,
) -> Result<(), String> {
    let mut held = state.document.lock().map_err(|_| storage_error())?;
    let current = held.as_ref().ok_or_else(storage_error)?;
    let mut next = current.clone();
    let evaluation = evaluate_document(&mut next, samples, now)?;
    if !evaluation.skipped.is_empty() {
        eprintln!("Alerts skipped {} samples ({})", evaluation.skipped.len(), evaluation.skipped.join(", "));
    }
    // Save the crossing before delivery so a restart cannot repeat it.
    state.persist(&next)?;
    *held = Some(next);
    drop(held);

    let mut marked = Ok(());
    state.refused.pass(evaluation.popups, |popup, last| {
        deliver(state, popup, last, now, &mut show).unwrap_or_else(|reason| {
            marked = Err(reason);
            true
        })
    });
    marked
}

/// Whether one popup is done with: shown, given up, or no longer wanted.
fn deliver(
    state: &NotificationState,
    popup: &Popup,
    last: bool,
    now: i64,
    show: &mut impl FnMut(String, String) -> bool,
) -> Result<bool, String> {
    // A popup that waited obeys a snooze or a quiet hour that began meanwhile.
    let wanted = {
        let held = state.document.lock().map_err(|_| storage_error())?;
        popup_allowed(&held.as_ref().ok_or_else(storage_error)?.settings, &popup.threshold, now)
    };
    let (title, body) = popup_text(&popup.provider, &popup.threshold);
    let shown = wanted && show(title, body);
    if wanted && !shown && !last {
        return Ok(false);
    }
    let mut held = state.document.lock().map_err(|_| storage_error())?;
    let document = held.as_mut().ok_or_else(storage_error)?;
    mark_popup(document, &popup.event_id, shown);
    state.persist(document)?;
    Ok(true)
}

#[cfg(test)]
pub(crate) fn events_for_test(state: State<'_, NotificationState>) -> Vec<NotificationEvent> {
    state.document.lock().unwrap().as_ref().unwrap().events.iter().cloned().collect()
}

#[tauri::command]
pub fn notification_settings(state: State<'_, NotificationState>) -> NotificationSettings {
    state
        .document
        .lock()
        .ok()
        .and_then(|document| document.as_ref().map(|value| value.settings.clone()))
        .unwrap_or_default()
}

#[tauri::command]
pub fn set_notification_settings(
    settings: NotificationSettingsInput,
    state: State<'_, NotificationState>,
) -> Result<NotificationSettings, String> {
    let mut held = state.document.lock().map_err(|_| storage_error())?;
    let current = held.as_ref().ok_or_else(storage_error)?;
    let mut next = current.clone();
    let candidate = NotificationSettings {
        enabled: settings.enabled,
        threshold_60: settings.threshold_60,
        threshold_80: settings.threshold_80,
        threshold_90: settings.threshold_90,
        reset: settings.reset,
        time_zone: settings.time_zone,
        follow_system_time_zone: settings.follow_system_time_zone,
        quiet_start: settings.quiet_start,
        quiet_end: settings.quiet_end,
        snoozed_until: settings.snoozed_until,
        channel_epoch: next.settings.channel_epoch.saturating_add(1),
    };
    if !valid_settings(&candidate) {
        return Err("invalid_input".to_string());
    }
    next.settings = candidate.clone();
    state.persist(&next)?;
    *held = Some(next);
    Ok(candidate)
}

/// A desktop alert's title and body. The provider is named the way every
/// other surface names it (the registry display name), never by its code.
fn popup_text(provider: &str, threshold: &str) -> (String, String) {
    let name = crate::rail::provider_display_name(provider).unwrap_or("A provider");
    if threshold == "reset" {
        (format!("{name} reset"), "A usage window reset.".to_string())
    } else {
        (
            format!("{name} usage"),
            if provider == "KIMI" {
                format!("{threshold} percent used.")
            } else {
                format!("Usage reached {threshold} percent.")
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    #[test]
    fn alerts_name_providers_like_the_window_and_never_by_code() {
        assert_eq!(popup_text("CODEX", "80").0, "Codex usage");
        assert_eq!(popup_text("CLAUDE", "reset").0, "Claude Code reset");
        assert_eq!(popup_text("GROK", "90").0, "Grok (xAI) usage");
        assert_eq!(popup_text("KIMI", "80").1, "80 percent used.");
        assert_eq!(popup_text("SOMETHING_NEW", "90").0, "A provider usage");
        for (title, body) in [popup_text("CODEX", "80"), popup_text("KIMI", "reset")] {
            assert!(!title.contains("CODEX") && !title.contains("KIMI"));
            assert!(!format!("{title}{body}").contains(['-', '\u{2013}', '\u{2014}']));
        }
    }

    fn sample(value: f64, observed_at: &str) -> NotificationSample {
        NotificationSample {
            account_id: "account-one".to_string(),
            provider: "CODEX".to_string(),
            meter: NotificationMeter::ProviderUsagePercent,
            window_name: "WEEKLY".to_string(),
            window_id: "2026-09-08T00:00:00Z".to_string(),
            window_is_authoritative: true,
            value,
            observed_at: observed_at.to_string(),
        }
    }

    fn reading(provider: &str, value: f64, observed_at: &str) -> NotificationSample {
        NotificationSample {
            provider: provider.to_string(),
            ..sample(value, observed_at)
        }
    }

    #[test]
    fn released_alerts_can_change_settings_without_losing_new_history() {
        let dir = TempDir::new();
        let state = || NotificationState::at(Some(dir.path().into()));
        let path = dir.path().join(NOTIFICATIONS_FILE_NAME);
        let batch = |value, at| vec![sample(value, at), reading("AMP", value, at)];
        evaluate(&state(), batch(50.0, "2026-09-01T10:00:00Z"), 0, |_, _| true).unwrap();
        evaluate(&state(), batch(65.0, "2026-09-01T10:01:00Z"), 60, |_, _| true).unwrap();
        let codes = ["CLAUDE", "OPENROUTER", "CODEX", "ANTIGRAVITY", "GEMINI_CLI",
            "OPENCODE", "GROK", "KIMI", "CURSOR", "MANUAL"];
        let mut old = crate::fsx::bounded_read(&path)
            .and_then(|text| serde_json::from_str::<NotificationDocument>(&text).ok())
            .filter(valid_document)
            .filter(|doc| doc.meters.values().all(|m| codes.contains(&m.provider.as_str())))
            .expect("2.1.14 rejected notification history");
        assert_eq!((old.meters.len(), old.records.len(), old.events.len()), (1, 1, 1));
        assert_eq!(old.records[0].provider, "CODEX");
        assert_eq!(old.events[0].provider, "CODEX");
        let extra: serde_json::Value = serde_json::from_str(
            &crate::fsx::bounded_read(&dir.path().join(EXTRA_HISTORY)).unwrap()).unwrap();
        assert!(extra.get("settings").is_none());
        old.settings.enabled = false;
        std::fs::write(path, serde_json::to_string(&old).unwrap()).unwrap();
        let merged = state().document.into_inner().unwrap().unwrap();
        assert!(!merged.settings.enabled);
        assert_eq!((merged.meters.len(), merged.records.len(), merged.events.len()), (2, 2, 2));
        std::fs::write(dir.path().join(EXTRA_HISTORY), "{").unwrap();
        assert!(state().document.into_inner().unwrap().is_none());
    }

    #[test]
    fn long_meter_names_fit_the_file_even_before_the_count_limit() {
        let dir = TempDir::new();
        let state = NotificationState::at(Some(dir.path().into()));
        let meter = |index| NotificationSample {
            account_id: format!("user-{index}"),
            window_name: "\u{1f4ca}".repeat(96),
            window_id: "\u{1f4ca}".repeat(128),
            ..sample(10.0, &rfc(1_788_278_400 + index as i64))
        };
        for i in 0..3 {
            evaluate(&state, (i * MAX_SAMPLES..(i + 1) * MAX_SAMPLES).map(meter).collect(), 0, |_, _| true).unwrap();
        }
        let saved = NotificationState::at(Some(dir.path().into())).document.into_inner().unwrap().unwrap();
        assert!(!saved.meters.contains_key(&identity(&meter(0))));
        assert!(saved.meters.contains_key(&identity(&meter(2 * MAX_SAMPLES))));

        // Even a full batch of crossings must leave room for every live meter.
        let mut doc = NotificationDocument::default();
        let batch: Vec<_> = (0..MAX_SAMPLES).map(meter).collect();
        evaluate_document(&mut doc, batch.clone(), 0).unwrap();
        let crossed = batch.into_iter().map(|row| NotificationSample {
            value: 95.0, observed_at: rfc(1_788_280_000), ..row
        }).collect();
        evaluate_document(&mut doc, crossed, 1).unwrap();
        state.persist(&doc).expect("record history displaced current meters");
        assert_eq!(doc.meters.len(), MAX_SAMPLES);
    }

    #[test]
    fn alert_history_evicts_the_oldest_inactive_meter_before_restart() {
        let dir = TempDir::new();
        let state = NotificationState::at(Some(dir.path().into()));
        let meter = |index| NotificationSample {
            account_id: format!("user-{index}"),
            ..sample(10.0, &rfc(1_788_278_400 + index as i64))
        };
        for i in 0..4 {
            evaluate(&state, (i * MAX_SAMPLES..(i + 1) * MAX_SAMPLES).map(meter).collect(), 0, |_, _| true).unwrap();
        }
        evaluate(&state, vec![meter(0), meter(4 * MAX_SAMPLES)], 0, |_, _| true).unwrap();
        let saved = NotificationState::at(Some(dir.path().into())).document.into_inner().unwrap()
            .expect("history exceeded the reader limit");
        assert_eq!(saved.meters.len(), 4 * MAX_SAMPLES);
        assert!(saved.meters.contains_key(&identity(&meter(0))));
        assert!(!saved.meters.contains_key(&identity(&meter(1))));
    }

    /* 2.1.8: a Cursor reading failed validation and took the whole batch
    with it, so while Cursor was connected no provider raised any alert. */
    #[test]
    fn a_cursor_sample_beside_a_claude_sample_records_both_alerts() {
        let mut document = NotificationDocument::default();
        let pair = |value: f64, observed: &str| vec![reading("CURSOR", value, observed), reading("CLAUDE", value, observed)];
        evaluate_document(&mut document, pair(50.0, "2026-09-01T10:00:00Z"), 1_788_278_400).unwrap();
        let result = evaluate_document(&mut document, pair(85.0, "2026-09-01T10:01:00Z"), 1_788_278_460).unwrap();
        let mut alerted = result.created.iter().map(|event| (event.provider.as_str(), event.kind.as_str())).collect::<Vec<_>>();
        alerted.sort_unstable();
        assert_eq!(alerted, [("CLAUDE", "threshold_80"), ("CURSOR", "threshold_80")]);
        assert_eq!(result.popups.len(), 2);
        assert!(result.skipped.is_empty());
    }

    #[test]
    fn a_bad_sample_is_skipped_and_never_rejects_the_batch() {
        let mut document = NotificationDocument::default();
        evaluate_document(&mut document, vec![reading("CLAUDE", 50.0, "2026-09-01T10:00:00Z")], 1_788_278_400).unwrap();
        let batch = vec![
            reading("UNRECOGNIZED", 85.0, "2026-09-01T10:01:00Z"),
            reading("CODEX", 85.0, "yesterday"),
            reading("CODEX", 140.0, "2026-09-01T10:01:00Z"),
            reading("CLAUDE", 85.0, "2026-09-01T10:01:00Z"),
        ];
        let result = evaluate_document(&mut document, batch, 1_788_278_460).expect("a bad sample never rejects the batch");
        assert_eq!(result.created.iter().map(|event| (event.provider.as_str(), event.kind.as_str())).collect::<Vec<_>>(), [("CLAUDE", "threshold_80")]);
        assert_eq!(result.skipped, ["unknown_provider", "invalid_observed_at", "invalid_value"]);
        assert_eq!(document.meters.len(), 1, "a skipped sample leaves no meter behind");
    }

    #[test]
    fn samples_keep_their_own_window_and_only_fresh_percentages() {
        let now = 1_788_278_400_000;
        let row = |provider, meter, unit, expiry, reset: Option<u64>| -> Snapshot {
            serde_json::from_value(serde_json::json!({
                "provider":provider, "meter":meter, "unit":unit, "value":85.0,
                "observedAt":crate::cache_write::policy_iso(now - 1_000),
                "expiresAt":crate::cache_write::policy_iso(expiry),
                "resetAt":reset.map(crate::cache_write::policy_iso),
                "window":{"kind":"fixed"}, "source":"internal_payload", "precision":"exact",
                "labels":{"credentialOrigin":"official-local-tool","dataInterfaceStatus":"internal-endpoint",
                    "automationRisk":"high","verification":"UNVERIFIED"}
            })).unwrap()
        };
        let rows = [
            row("CURSOR", "MONTHLY", "PERCENT", now + 1, None),
            row("CLAUDE", "FIVE_HOUR", "PERCENT", now + 1, Some(now + 1)),
            row("CODEX", "WEEKLY", "PERCENT", now, None),
            row("CODEX", "PRIMARY", "PERCENT", now + 1, Some(now)),
            row("OPENROUTER", "BALANCE", "CREDITS", now + 1, None),
        ];
        let samples = alert_samples(&rows, now);
        assert_eq!(samples.len(), 2);
        assert_eq!(samples[0].provider, "CURSOR");
        assert_eq!(samples[0].account_id, "default");
        assert_eq!(samples[0].window_id, "meter:MONTHLY");
        assert!(!samples[0].window_is_authoritative);
        assert_eq!(samples[1].provider, "CLAUDE");
        assert_eq!(samples[1].window_name, "FIVE_HOUR");
        assert_eq!(samples[1].window_id, crate::cache_write::policy_iso(now + 1));
        assert!(samples[1].window_is_authoritative);
        assert!(alert_samples(&rows, now - 2_000).is_empty());
        assert!(evaluate_document(&mut NotificationDocument::default(),
            vec![samples[0].clone(); MAX_SAMPLES + 1], 0).is_err());
    }

    #[test]
    fn quiet_hours_follow_the_local_clock_at_the_crossing() {
        let now = 1_788_278_400;
        let local = Local.timestamp_opt(now, 0).single().unwrap();
        let settings = NotificationSettings {
            quiet_start: local.format("%H:%M").to_string(),
            quiet_end: (local + chrono::Duration::minutes(1)).format("%H:%M").to_string(),
            ..Default::default()
        };
        assert!(in_quiet_hours(&settings, now));
        assert!(!in_quiet_hours(&settings, now + 60));
    }

    /* Contract: every provider code the TypeScript engine can put on a row
    reaches the alert rules. A code added on one side only fails here. */
    #[test]
    fn every_provider_code_the_engine_emits_is_accepted_for_alerts() {
        let types = include_str!("../../../../packages/core/src/types.ts");
        let list = types
            .split("export const PROVIDER_CODES = [")
            .nth(1)
            .and_then(|rest| rest.split("] as const").next())
            .expect("the engine's provider vocabulary");
        let engine = list.split('"').skip(1).step_by(2).collect::<Vec<_>>();
        assert!(engine.contains(&"CURSOR") && engine.contains(&"MANUAL"), "{engine:?}");
        for code in &engine {
            assert!(valid_provider(code), "{code} is refused by the alert rules");
        }
        assert!(!valid_provider("UNRECOGNIZED"));
        /* And the Rust list the alert rules read is the engine's, code for
        code, so neither side can carry a provider the other has not got. */
        let mut engine = engine;
        let mut native = crate::native_snapshot::PROVIDER_CODES.to_vec();
        engine.sort_unstable();
        native.sort_unstable();
        assert_eq!(native, engine);
    }

    #[test]
    fn a_window_end_that_drifts_by_seconds_never_raises_a_reset() {
        let mut document = NotificationDocument::default();
        let at = |value: f64, window: &str, observed: &str| NotificationSample {
            window_id: window.to_string(),
            ..sample(value, observed)
        };
        evaluate_document(&mut document, vec![at(40.0, "2026-10-08T13:00:00Z", "2026-10-08T10:00:00Z")], 1_791_453_600).unwrap();
        let mut created = 0;
        for (index, window) in ["2026-10-08T13:00:01Z", "2026-10-08T13:00:00Z", "2026-10-08T13:00:02Z", "2026-10-08T13:00:03Z"].iter().enumerate() {
            let observed = format!("2026-10-08T10:00:{:02}Z", index + 1);
            created += evaluate_document(&mut document, vec![at(40.0, window, &observed)], 1_791_453_601 + index as i64).unwrap().created.len();
        }
        assert_eq!(created, 0, "seconds of drift are the same window");
        let next = evaluate_document(&mut document, vec![at(2.0, "2026-10-08T18:00:00Z", "2026-10-08T13:00:10Z")], 1_791_471_610).unwrap();
        assert_eq!(next.created.iter().filter(|event| event.kind == "reset").count(), 1, "a five hour advance is one reset");
        let mut flips = 0;
        for (index, window) in ["2026-10-08T13:00:00Z", "2026-10-08T18:00:00Z", "2026-10-08T13:00:00Z", "2026-10-08T18:00:00Z"].iter().enumerate() {
            let observed = format!("2026-10-08T13:01:{:02}Z", index);
            flips += evaluate_document(&mut document, vec![at(2.0, window, &observed)], 1_791_471_670 + index as i64).unwrap().created.len();
        }
        assert_eq!(flips, 0, "a writer reporting the earlier window never raises another reset");
        let kimi = evaluate_document(&mut document, vec![at(1.0, "2026-10-08T18:05:00Z", "2026-10-08T18:00:30Z")], 1_791_489_630).unwrap();
        assert_eq!(kimi.created.iter().filter(|event| event.kind == "reset").count(), 1, "a five minute window advance still counts");
    }

    #[test]
    fn a_reading_without_an_end_never_reopens_an_older_window() {
        let mut document = NotificationDocument::default();
        let at = |window: Option<&str>, observed: &str| NotificationSample {
            window_id: window.unwrap_or("meter:WEEKLY").to_string(),
            window_is_authoritative: window.is_some(),
            ..sample(5.0, observed)
        };
        let mut resets = 0;
        let sequence = [Some("2026-10-08T13:00:00Z"), Some("2026-10-08T18:00:00Z"), None, Some("2026-10-08T13:00:00Z"), Some("2026-10-08T18:00:00Z"), None, Some("2026-10-08T13:00:00Z")];
        for (index, window) in sequence.iter().enumerate() {
            let observed = format!("2026-10-08T12:{:02}:00Z", index);
            resets += evaluate_document(&mut document, vec![at(*window, &observed)], 1_791_460_800 + index as i64 * 60).unwrap().created.iter().filter(|event| event.kind == "reset").count();
        }
        assert_eq!(resets, 1, "only the one real advance from 13:00 to 18:00");
    }

    #[test]
    fn thresholds_are_60_80_and_90_and_a_jump_coalesces() {
        let mut document = NotificationDocument::default();
        evaluate_document(
            &mut document,
            vec![sample(50.0, "2026-09-01T10:00:00Z")],
            1_788_278_400,
        )
        .unwrap();
        let result = evaluate_document(
            &mut document,
            vec![sample(95.0, "2026-09-01T10:01:00Z")],
            1_788_278_460,
        )
        .unwrap();
        assert_eq!(result.created.len(), 1);
        assert_eq!(result.created[0].kind, "threshold_90");
        assert_eq!(result.created[0].channel, "push");
        assert_eq!(
            document
                .records
                .iter()
                .filter(|record| record.status == "coalesced")
                .map(|record| record.threshold.as_str())
                .collect::<Vec<_>>(),
            vec!["60", "80"]
        );
    }

    #[test]
    fn a_free_machine_without_a_login_gets_an_80_percent_popup() {
        let mut document = NotificationDocument::default();
        let baseline = evaluate_document(
            &mut document,
            vec![sample(50.0, "2026-09-01T10:00:00Z")],
            1_788_278_400,
        )
        .unwrap();
        assert!(baseline.popups.is_empty());
        let result = evaluate_document(
            &mut document,
            vec![sample(80.0, "2026-09-01T10:01:00Z")],
            1_788_278_460,
        )
        .unwrap();
        assert_eq!(result.popups.len(), 1);
        assert_eq!(result.popups[0].threshold, "80");
        assert_eq!(result.created[0].status, "queued");
    }

    #[test]
    fn a_free_machine_gets_a_reset_popup() {
        let mut document = NotificationDocument::default();
        for (value, observed, now, expected) in [
            (80.0, "2026-09-01T10:00:00Z", 1_788_278_400, 0),
            (5.0, "2026-09-01T10:01:00Z", 1_788_278_460, 0),
            (4.0, "2026-09-01T10:06:00Z", 1_788_278_760, 1),
        ] {
            let mut reading = sample(value, observed);
            reading.window_is_authoritative = false;
            reading.window_id = "weekly".to_string();
            let result = evaluate_document(&mut document, vec![reading], now).unwrap();
            assert_eq!(result.popups.len(), expected);
        }
        assert!(document
            .records
            .iter()
            .any(|record| { record.threshold == "reset" && record.status == "queued" }));
    }

    #[test]
    fn all_local_bands_ship_enabled() {
        let settings = NotificationSettings::default();
        assert!(settings.reset);
        assert!(settings.threshold_60);
        assert!(settings.threshold_80);
        assert!(settings.threshold_90);
    }

    #[test]
    fn switching_accounts_baselines_the_new_account_without_a_popup() {
        let mut document = NotificationDocument::default();
        evaluate_document(
            &mut document,
            vec![sample(50.0, "2026-09-01T10:00:00Z")],
            1_788_278_400,
        )
        .unwrap();
        let mut other = sample(95.0, "2026-09-01T10:01:00Z");
        other.account_id = "account-two".to_string();
        let result = evaluate_document(&mut document, vec![other], 1_788_278_460).unwrap();
        assert!(result.created.is_empty());
        assert!(result.popups.is_empty());
        assert_eq!(document.meters.len(), 2);
    }

    #[test]
    fn snoozed_crossings_are_not_replayed_after_snooze_ends() {
        let mut document = NotificationDocument::default();
        document.settings.snoozed_until = Some("2026-09-01T10:02:00Z".into());
        evaluate_document(
            &mut document,
            vec![sample(50.0, "2026-09-01T10:00:00Z")],
            parse_observed_at("2026-09-01T10:00:00Z").unwrap(),
        )
        .unwrap();
        let held = evaluate_document(
            &mut document,
            vec![sample(80.0, "2026-09-01T10:01:00Z")],
            parse_observed_at("2026-09-01T10:01:00Z").unwrap(),
        )
        .unwrap();
        assert!(held.popups.is_empty());
        assert_eq!(held.created[0].status, "suppressed");
        let resumed = evaluate_document(
            &mut document,
            vec![sample(81.0, "2026-09-01T10:03:00Z")],
            parse_observed_at("2026-09-01T10:03:00Z").unwrap(),
        )
        .unwrap();
        assert!(resumed.popups.is_empty());
    }

    #[test]
    fn a_refused_popup_obeys_a_snooze_that_began_while_it_waited() {
        let dir = TempDir::new();
        let state = NotificationState::at(Some(dir.path().to_path_buf()));
        let mut asked = 0;
        for (value, observed, now) in [
            (50.0, "2026-09-01T10:00:00Z", 1_788_278_400),
            (80.0, "2026-09-01T10:01:00Z", 1_788_278_460),
        ] {
            evaluate(&state, vec![sample(value, observed)], now, |_, _| { asked += 1; false }).unwrap();
        }
        assert!(state.waiting());
        state.document.lock().unwrap().as_mut().unwrap().settings.snoozed_until =
            Some("2026-09-02T00:00:00Z".into());
        evaluate(&state, vec![], 1_788_278_520, |_, _| { asked += 1; true }).unwrap();
        assert_eq!(asked, 1, "a snoozed popup is not offered");
        assert!(!state.waiting());
        assert_eq!(state.document.lock().unwrap().as_ref().unwrap().events[0].status, "suppressed");
    }

    #[test]
    fn a_disabled_high_band_coalesces_to_the_highest_enabled_band() {
        let mut document = NotificationDocument::default();
        document.settings.threshold_90 = false;
        evaluate_document(
            &mut document,
            vec![sample(50.0, "2026-09-01T10:00:00Z")],
            1_788_278_400,
        )
        .unwrap();
        let result = evaluate_document(
            &mut document,
            vec![sample(95.0, "2026-09-01T10:01:00Z")],
            1_788_278_460,
        )
        .unwrap();
        assert_eq!(result.created.len(), 1);
        assert_eq!(result.created[0].kind, "threshold_80");
        assert!(document
            .records
            .iter()
            .any(|record| { record.threshold == "90" && record.status == "suppressed" }));
    }

    #[test]
    fn out_of_order_samples_cannot_change_state() {
        let mut document = NotificationDocument::default();
        evaluate_document(
            &mut document,
            vec![sample(50.0, "2026-09-01T10:00:00Z")],
            1_788_278_400,
        )
        .unwrap();
        let result = evaluate_document(
            &mut document,
            vec![sample(95.0, "2026-09-01T09:59:59Z")],
            1_788_278_460,
        )
        .unwrap();
        assert!(result.created.is_empty());
        assert_eq!(document.meters.values().next().unwrap().last_value, 50.0);
    }

    #[test]
    fn persisted_delivery_survives_restart_without_duplicates() {
        let dir = TempDir::new();
        let state = NotificationState::at(Some(dir.path().to_path_buf()));
        let mut document = state.document.lock().unwrap().clone().unwrap();
        evaluate_document(
            &mut document,
            vec![sample(50.0, "2026-09-01T10:00:00Z")],
            1_788_278_400,
        )
        .unwrap();
        evaluate_document(
            &mut document,
            vec![sample(95.0, "2026-09-01T10:01:00Z")],
            1_788_278_460,
        )
        .unwrap();
        state.persist(&document).unwrap();
        let restarted = NotificationState::at(Some(dir.path().to_path_buf()));
        let mut loaded = restarted.document.lock().unwrap().clone().unwrap();
        let result = evaluate_document(
            &mut loaded,
            vec![sample(96.0, "2026-09-01T10:02:00Z")],
            1_788_278_520,
        )
        .unwrap();
        assert!(result.created.is_empty());
    }

    #[test]
    fn reset_without_window_identity_requires_two_low_samples() {
        let mut document = NotificationDocument::default();
        let mut high = sample(80.0, "2026-09-01T10:00:00Z");
        high.window_is_authoritative = false;
        high.window_id = "weekly".to_string();
        evaluate_document(&mut document, vec![high], 1_788_278_400).unwrap();
        let mut first = sample(5.0, "2026-09-01T10:01:00Z");
        first.window_is_authoritative = false;
        first.window_id = "weekly".to_string();
        assert!(
            evaluate_document(&mut document, vec![first], 1_788_278_460)
                .unwrap()
                .created
                .is_empty()
        );
        let mut second = sample(4.0, "2026-09-01T10:06:00Z");
        second.window_is_authoritative = false;
        second.window_id = "weekly".to_string();
        let result = evaluate_document(&mut document, vec![second], 1_788_278_760).unwrap();
        assert_eq!(result.created.len(), 1);
        assert_eq!(result.created[0].kind, "reset");
    }

    #[test]
    fn quiet_hours_and_snooze_are_terminal_suppression() {
        let mut document = NotificationDocument::default();
        document.settings.time_zone = "America/Sao_Paulo".to_string();
        document.settings.follow_system_time_zone = false;
        document.settings.quiet_start = "22:00".to_string();
        document.settings.quiet_end = "07:00".to_string();
        evaluate_document(
            &mut document,
            vec![sample(50.0, "2026-09-02T01:00:00Z")],
            1_788_332_400,
        )
        .unwrap();
        let result = evaluate_document(
            &mut document,
            vec![sample(80.0, "2026-09-02T01:01:00Z")],
            1_788_332_460,
        )
        .unwrap();
        assert_eq!(result.created[0].status, "suppressed");
        assert!(result.popups.is_empty());
    }

    #[test]
    fn snooze_requires_an_explicit_utc_instant() {
        let mut settings = NotificationSettings::default();
        settings.snoozed_until = Some("2026-09-02T04:00:00Z".to_string());
        assert!(valid_settings(&settings));
        settings.snoozed_until = Some("2026-09-02T01:00:00-03:00".to_string());
        assert!(!valid_settings(&settings));
    }

    #[test]
    fn settings_accept_the_returned_epoch_when_saving_snooze() {
        let settings = NotificationSettings::default();
        let mut input = serde_json::to_value(&settings).unwrap();
        input["channelEpoch"] = serde_json::json!(999);
        input["snoozedUntil"] = serde_json::json!("2026-09-01T11:00:00Z");
        let parsed: NotificationSettingsInput = serde_json::from_value(input).unwrap();
        assert_eq!(
            parsed.snoozed_until.as_deref(),
            Some("2026-09-01T11:00:00Z")
        );
    }

    /* 2026-11-18, the second reset storm: OpenCode reports an idle rolling
    window's end as "now plus five hours", so every six minute poll moved the
    end six minutes and raised "OpenCode reset" (1,656 toasts in four days). */
    fn rfc(seconds: i64) -> String {
        time::OffsetDateTime::from_unix_timestamp(seconds)
            .unwrap()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap()
    }

    fn window_reading(value: f64, end: i64, observed: i64) -> NotificationSample {
        NotificationSample {
            provider: "OPENCODE".to_string(),
            window_name: "FIVE_HOUR".to_string(),
            window_id: rfc(end),
            ..sample(value, &rfc(observed))
        }
    }

    fn feed(document: &mut NotificationDocument, reading: NotificationSample) -> Evaluation {
        let now = parse_observed_at(&reading.observed_at).unwrap();
        evaluate_document(document, vec![reading], now).unwrap()
    }

    const FIVE_HOURS: i64 = 5 * 3600;

    #[test]
    fn an_idle_rolling_window_that_slides_never_raises_a_reset() {
        /* At 65 percent too, so the timing rule is under test and not only
        the unused window rule. */
        for value in [0.0, 65.0] {
            let mut document = NotificationDocument::default();
            let mut alerts = 0;
            let mut observed = 1_795_000_000;
            for _ in 0..50 {
                let result = feed(&mut document, window_reading(value, observed + FIVE_HOURS + 31, observed));
                alerts += result.created.len() + result.popups.len();
                observed += 6 * 60;
            }
            assert_eq!(alerts, 0, "a sliding estimate at {value} percent is one window");
            let meter = document.meters.values().next().unwrap();
            assert_eq!(meter.reset_id, 0, "a slide never turns the window over, even silently");
            assert_eq!(meter.window_id, rfc(observed - 6 * 60 + FIVE_HOURS + 31), "the later estimate is still adopted");
            /* Use begins: the end stops sliding, a few minutes past the last estimate. */
            let fixed = observed + FIVE_HOURS - 3 * 60;
            for _ in 0..5 {
                let result = feed(&mut document, window_reading(value + 2.0, fixed, observed));
                alerts += result.created.len() + result.popups.len();
                observed += 6 * 60;
            }
            assert_eq!(alerts, 0, "use starting on a sliding estimate is the same window");
            let after = fixed + 120;
            let result = feed(&mut document, window_reading(0.0, after + FIVE_HOURS + 31, after));
            assert_eq!(result.created.iter().filter(|event| event.kind == "reset").count(), 1, "the window that ended is one reset");
            assert_eq!(result.popups.len(), 1);
        }
    }

    #[test]
    fn an_early_replacement_of_the_window_end_still_raises_one_reset() {
        let mut document = NotificationDocument::default();
        let end = 1_795_000_000;
        feed(&mut document, window_reading(40.0, end, end - 3600));
        let early = feed(&mut document, window_reading(1.0, end + FIVE_HOURS, end - 120));
        assert_eq!(early.created.iter().filter(|event| event.kind == "reset").count(), 1, "two minutes left, five hours ahead");
        for observed in [end + 240, end + 600] {
            assert!(feed(&mut document, window_reading(1.0, end + FIVE_HOURS, observed)).created.is_empty());
        }
    }

    #[test]
    fn an_unused_window_that_ends_raises_no_alert_but_rearms_thresholds() {
        for (first_value, expected) in [(0.0, Vec::<&str>::new()), (85.0, vec!["threshold_80"])] {
            let mut document = NotificationDocument::default();
            let end = 1_795_000_000;
            feed(&mut document, window_reading(0.0, end, end - 3600));
            /* The laptop slept through the end; the new window is first read two hours in. */
            let result = feed(&mut document, window_reading(first_value, end + 7 * 3600, end + 2 * 3600));
            let kinds = result.created.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>();
            assert_eq!(kinds, expected, "first reading {first_value}");
            assert_eq!(result.popups.len(), expected.len());
            assert_eq!(document.meters.values().next().unwrap().reset_id, 1, "the window still turned over");
        }
    }

    #[test]
    fn a_used_window_that_rolls_into_a_busy_one_raises_the_reset_and_the_threshold_once() {
        let mut document = NotificationDocument::default();
        let end = 1_795_000_000;
        feed(&mut document, window_reading(50.0, end, end - 3600));
        assert_eq!(feed(&mut document, window_reading(85.0, end, end - 1800)).created[0].kind, "threshold_80");
        /* The new window is first read at 85 too: without counting from zero
        it would look like no crossing at all. */
        let result = feed(&mut document, window_reading(85.0, end + FIVE_HOURS, end + 600));
        let mut kinds = result.created.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>();
        kinds.sort_unstable();
        assert_eq!(kinds, ["reset", "threshold_80"], "60 is recorded as coalesced, not created");
        let mut popups = result.popups.iter().map(|popup| popup.threshold.as_str()).collect::<Vec<_>>();
        popups.sort_unstable();
        assert_eq!(popups, ["80", "reset"], "60 coalesces into 80");
        assert!(feed(&mut document, window_reading(86.0, end + FIVE_HOURS, end + 960)).created.is_empty());
    }

    #[test]
    fn sibling_meters_sharing_a_window_end_alert_separately() {
        let mut document = NotificationDocument::default();
        let end = 1_795_000_000;
        let named = |name: &str, value: f64, observed: i64| NotificationSample {
            window_name: name.to_string(),
            ..window_reading(value, end, observed)
        };
        feed(&mut document, named("FIVE_HOUR", 50.0, end - 3600));
        feed(&mut document, named("THIRD_PARTY_SESSION", 50.0, end - 3600));
        let first = feed(&mut document, named("FIVE_HOUR", 85.0, end - 1800));
        let second = feed(&mut document, named("THIRD_PARTY_SESSION", 85.0, end - 1800));
        assert_eq!(first.popups.len() + second.popups.len(), 2, "one 80 percent alert per meter");
    }
}
