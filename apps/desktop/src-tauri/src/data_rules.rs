//! Display policy is independent of cache storage. TypeScript twin: data-rules.ts.
use crate::native_snapshot::Snapshot;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use tauri::Manager;

pub const RETENTION_MS: u64 = 7 * 86_400_000;
const CLAUDE_WEEK_SECONDS: u64 = 604_800;

pub(crate) fn display_eligible(row: &Snapshot) -> bool {
    if row.provider != "CLAUDE" {
        return true;
    }
    if row.meter == "ACQUISITION" {
        return true;
    }
    let weekly = row.meter == "SEVEN_DAY"
        || row.meter == "SEVEN_DAY_OAUTH_APPS"
        || ["FABLE", "OPUS", "SONNET", "HAIKU"]
            .iter()
            .any(|family| {
                row.meter
                    .strip_prefix(&format!("SEVEN_DAY_{family}"))
                    .is_some_and(|suffix| suffix.is_empty() || suffix.starts_with('_'))
            });
    if row.meter.starts_with("SEVEN_DAY") {
        return weekly
            && row
                .provenance
                .as_ref()
                .and_then(|value| value.get("sourceKind"))
                .and_then(serde_json::Value::as_str)
                != Some("statusline_payload")
            && row.window.duration_seconds.unwrap_or(CLAUDE_WEEK_SECONDS) == CLAUDE_WEEK_SECONDS;
    }
    row.meter == "FIVE_HOUR"
        || row.meter == "SESSION"
        || row.meter == "EXTRA_USAGE"
}

/// Whether the window a reading measured has already turned over.
/// TypeScript twin: `resetPassed`.
pub(crate) fn reset_passed(row: &Snapshot, now: i64) -> bool {
    row.reset_at
        .as_deref()
        .and_then(crate::native_time::epoch_ms_from_rfc3339)
        .is_some_and(|reset| now >= reset as i64)
}

pub(crate) fn retained(row: &Snapshot, now: u64) -> bool {
    current_manual_window(row, now) || crate::native_time::epoch_ms_from_rfc3339(&row.observed_at)
        .is_some_and(|at| at >= now.saturating_sub(RETENTION_MS))
}

fn current_manual_window(row: &Snapshot, now: u64) -> bool {
    row.provider == "MANUAL" && row.source == "manual_entry"
        && row.reset_at.as_deref().and_then(crate::native_time::epoch_ms_from_rfc3339)
            .is_some_and(|reset| now < reset)
}

pub(crate) fn freshness_policy(source: &str, observed: i64, now: i64) -> (u64, i64, &'static str) {
    freshness_for("", "", "", source, observed, now)
}

pub(crate) fn freshness_for(
    provider: &str,
    meter: &str,
    writer: &str,
    source: &str,
    observed: i64,
    now: i64,
) -> (u64, i64, &'static str) {
    let ttl = crate::reader_registry::freshness_seconds(provider, meter, writer, source) as i64;
    let expires = observed.saturating_add(ttl * 1000);
    (
        ttl as u64,
        expires,
        if now < observed {
            "unavailable"
        } else if now < expires {
            "fresh"
        } else {
            "stale"
        },
    )
}

fn row_freshness(row: &Snapshot, observed: i64, now: i64) -> (u64, i64, &'static str) {
    freshness_for(
        &row.provider,
        &row.meter,
        row.writer.as_deref().unwrap_or(""),
        &row.source,
        observed,
        now,
    )
}

pub(crate) fn percentage(row: &Snapshot) -> bool {
    row.availability.is_none() && row.unit == "PERCENT" && row.value.is_finite()
}

pub(crate) fn reason(row: &Snapshot, now: i64) -> Option<&str> {
    if let Some(reason) = row.availability.as_deref() {
        return Some(reason);
    }
    // Spend past its cap is still a real reading, so only the bounds are checked.
    let bounded_spend = row.used_amount.is_some_and(|used| used.is_finite() && used >= 0.0)
        && row.limit_amount.is_some_and(|limit| limit.is_finite() && limit > 0.0)
        && row.currency.as_deref() == Some("USD");
    let measured_quota = row.kind.as_deref() == Some("quota_percent") && row.unit == "PERCENT"
        && crate::reader_registry::login_meter_unit(&row.provider, &row.meter) == Some("percent_used");
    if row.window.kind == "unknown" && !bounded_spend && !measured_quota
        || row.kind.as_deref() == Some("runtime_info")
        || row.meter == "ACQUISITION"
    {
        return Some("placeholder");
    }
    if !row.value.is_finite() || row.value < 0.0 || (row.unit == "PERCENT" && row.value > 100.0) {
        return Some("quota_unavailable");
    }
    let Some(observed) = crate::native_time::epoch_ms_from_rfc3339(&row.observed_at) else {
        return Some("stale");
    };
    (row_freshness(row, observed as i64, now).2 != "fresh").then_some("stale")
}

/// A reading Claude Code handed its status line. TypeScript twin: `claudeStatusline`.
fn claude_statusline(row: &Snapshot) -> bool {
    let provenance = |key: &str| {
        row.provenance
            .as_ref()
            .and_then(|value| value.get(key))
            .and_then(serde_json::Value::as_str)
    };
    row.provider == "CLAUDE"
        && provenance("sourceKind") == Some("statusline_payload")
        && provenance("observedVia") == Some("claude_code_statusline")
}

fn hidden_legacy_meter(row: &Snapshot) -> bool {
    row.provider == "CURSOR" && ["AUTO", "API", "INCLUDED"].contains(&row.meter.as_str())
        && row.labels.verification == "UNVERIFIED"
}

fn display_availability(row: &Snapshot) -> bool {
    matches!(
        (row.provider.as_str(), row.meter.as_str()),
        ("OPENROUTER", "KEY_LIMIT")
            | ("OPENROUTER", "ACCOUNT_BALANCE")
            | ("CODEX", "CREDITS")
    )
}

/// Freshness is not visibility. TypeScript twin: `heldReason`.
///
/// A source that went quiet (Antigravity with its CLI closed, a Claude poll
/// that is waiting) keeps its last reading on screen, stale: flat grey, no
/// band, its age shown, for as long as the cache retains it (seven days after
/// it was observed). Claude status line rows keep their own rule: held until
/// their window resets, then the honest answer is waiting for Claude Code,
/// never a number nobody measured.
fn held_reason<'a>(row: &Snapshot, reason: Option<&'a str>, now: i64) -> Option<&'a str> {
    let Some(observed) = crate::native_time::epoch_ms_from_rfc3339(&row.observed_at)
        .map(|at| at as i64)
        .filter(|at| *at <= now)
    else {
        return reason;
    };
    if reason != Some("stale") {
        return reason;
    }
    if !claude_statusline(row) {
        if current_manual_window(row, now as u64) {
            return None;
        }
        return (now - observed > RETENTION_MS as i64).then_some("stale");
    }
    let reset = row
        .reset_at
        .as_deref()
        .and_then(crate::native_time::epoch_ms_from_rfc3339);
    if reset.is_some_and(|at| now < at as i64) {
        None
    } else {
        Some("awaiting_statusline")
    }
}

pub(crate) fn fix_kind(reason: &str) -> &'static str {
    match reason {
        "disabled" => "switch_on",
        "missing_credentials" | "account_unresolved" => "sign_in",
        "expired_credentials" | "stale" | "rate_limited" | "network_failure" | "not_measured"
        | "awaiting_statusline" => "open_app",
        "quota_unavailable" | "unlimited" | "placeholder" | "schema_drift" => "unsupported",
        _ => "reconnect",
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionFlag {
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub reason: String,
    pub fix_kind: &'static str,
}

#[derive(Clone, Default, Serialize)]
pub struct Projection {
    pub snapshots: Vec<Snapshot>,
    pub flags: Vec<ConnectionFlag>,
}

pub type ActiveAccounts = BTreeMap<String, BTreeSet<String>>;

/// Only the person's own pause overrides a working sibling or detection.
pub(crate) fn saved_policy(
    records: &[crate::connections::ConnectionRecord],
    secrets: &dyn crate::credentials::SecretStore,
    active: &mut ActiveAccounts,
) -> crate::native_snapshot::SavedAliases {
    let mut paused = ActiveAccounts::new();
    let mut aliases = BTreeMap::new();
    for record in records {
        let code = record.provider_id.code();
        let identity = crate::poll_identity::resolve_connection(record, secrets);
        let account = identity.account_id();
        let accounts = active.entry(code.into()).or_default();
        if record.is_active() {
            accounts.insert(account.into());
        } else if record.pause_reason == Some(crate::connections::PauseReason::PausedByUser) {
            let blocked = paused.entry(code.into()).or_default();
            blocked.insert(record.id.clone());
            blocked.insert(account.into());
        }
        // Older desktops can still write the record id. Translate it only
        // while the matching record exists, never authorize it as a login.
        if account != record.id {
            aliases.insert(record.id.clone(), identity);
        }
    }
    for (code, blocked) in paused {
        active.entry(code).or_default().retain(|id| !blocked.contains(id));
    }
    aliases
}

pub fn project(
    rows: Vec<Snapshot>,
    now: i64,
    active: &ActiveAccounts,
    disabled: &BTreeSet<String>,
) -> Projection {
    let mut active = active.clone();
    if !disabled.contains("ANTIGRAVITY") {
        for row in &rows {
            if row.provider == "ANTIGRAVITY"
                && row.provenance.as_ref().is_some_and(|value| {
                    value.get("sourceKind").and_then(|item| item.as_str()) == Some("statusline_payload")
                        && value.get("observedVia").and_then(|item| item.as_str())
                            == Some("antigravity_cli_statusline")
                })
            {
                if let Some(account_id) = row.account_id.as_ref() {
                    active.entry("ANTIGRAVITY".into()).or_default().insert(account_id.clone());
                }
            }
        }
    }
    let mut snapshots = Vec::new();
    let mut flags = BTreeMap::new();
    for mut row in rows {
        if !display_eligible(&row) {
            continue;
        }
        if hidden_legacy_meter(&row) {
            continue;
        }
        let rejected = if disabled.contains(&row.provider) {
            Some("disabled")
        } else if row.availability.is_some() && !display_availability(&row) {
            row.availability.as_deref()
        } else if active.get(&row.provider).is_some_and(|accounts| {
            row.account_id
                .as_ref()
                .is_none_or(|id| !accounts.contains(id))
        }) {
            /* An anonymous status line row cannot be attributed, so it is never
            shown; its fix is a fresh Claude sign in that writes the account down. */
            if row.account_id.is_none() && claude_statusline(&row) {
                Some("account_unresolved")
            } else {
                Some("account_not_connected")
            }
        } else if row.availability.is_some() && display_availability(&row) {
            None
        } else {
            held_reason(&row, reason(&row, now), now)
        };
        /* A reading from before its window reset describes no window on
        screen, fresh or stale, even when the next read failed. Nothing
        replaces it. TypeScript twin: `projectSnapshots`. */
        let rejected = match rejected {
            None if reset_passed(&row, now) => Some(if claude_statusline(&row) {
                "awaiting_statusline"
            } else {
                "stale"
            }),
            other => other,
        };
        if let Some(reason) = rejected {
            let flag = ConnectionFlag {
                provider: row.provider.clone(),
                account_id: row.account_id.clone(),
                reason: reason.into(),
                fix_kind: fix_kind(reason),
            };
            flags.insert(
                (
                    flag.provider.clone(),
                    flag.account_id.clone(),
                    flag.reason.clone(),
                ),
                flag,
            );
        } else {
            if let Some(observed) = crate::native_time::epoch_ms_from_rfc3339(&row.observed_at) {
                row.expires_at = crate::cache_write::policy_iso(
                    row_freshness(&row, observed as i64, now).1 as u64,
                );
            }
            snapshots.push(row);
        }
    }
    Projection {
        snapshots,
        flags: flags.into_values().collect(),
    }
}

/// The active accounts detection vouches for, and the providers switched off.
pub(crate) fn detected_policy(
    store: &crate::provider_detection::DetectionStore,
) -> (ActiveAccounts, BTreeSet<String>) {
    /* Every provider is restricted, always. Before this run's first scan the
    accounts come from the previous run's last scan, so a dormant, anonymous
    or signed out account never flashes in; without that record they are
    none until the startup scan lands. */
    let provisional = store.provisional_policy();
    let mut active = ActiveAccounts::new();
    let mut disabled = BTreeSet::new();
    for provider in crate::provider_detection::DetectedProviderId::ALL {
        let code = provider.slug().to_uppercase().replace('-', "_");
        let accounts = match provisional {
            Some(policy) => policy.accounts.get(&code).cloned().unwrap_or_default(),
            None => store.display_account_ids(provider).into_iter().collect(),
        };
        active.insert(code.clone(), accounts);
        if !store.switches.enabled(provider) {
            disabled.insert(code);
        }
    }
    (active, disabled)
}

/// Identities a reading may legitimately carry without a detected login.
///
/// Antigravity status line rows carry the account identity derived from the
/// documented payload. They are accepted only with that provenance.
pub fn for_app<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    cache: Option<&str>,
    now: i64,
) -> Result<Projection, String> {
    let (mut active, disabled) = app
        .try_state::<crate::provider_detection::DetectionStore>()
        .map(|store| detected_policy(&store))
        .unwrap_or_default();
    #[cfg(not(test))]
    use crate::credentials::KeyringStore as WindowSecrets;
    #[cfg(test)]
    use crate::test_support::InMemorySecrets as WindowSecrets;
    let aliases = if let (Some(store), Some(secrets)) = (
        app.try_state::<crate::connections::ConnectionsStore>(),
        app.try_state::<WindowSecrets>(),
    ) {
        let records = store.list_resolved(&*secrets).map_err(|_| "cache_unreadable")?;
        saved_policy(&records, &*secrets, &mut active)
    } else {
        BTreeMap::new()
    };
    let rows = crate::native_snapshot::surface_snapshots(cache, &aliases).map_err(|_| "cache_invalid")?;
    let mut result = project(rows, now, &active, &disabled);
    if let Some(store) = app.try_state::<crate::provider_detection::DetectionStore>() {
        for provider in store.report().providers {
            let code = provider.provider_id.slug().to_uppercase().replace('-', "_");
            if provider.state == crate::provider_detection::ProviderPresence::InstalledLoggedOut
                && !result.snapshots.iter().any(|row| row.provider == code)
            {
                result.flags.push(ConnectionFlag {
                    provider: code.clone(),
                    account_id: None,
                    reason: "missing_credentials".into(),
                    fix_kind: "sign_in",
                });
            }
            for account in provider.accounts {
                if result.snapshots.iter().any(|row| {
                    row.provider == code && row.account_id.as_deref() == Some(&account.account_id)
                }) || result.flags.iter().any(|flag| {
                    flag.provider == code && flag.account_id.as_deref() == Some(&account.account_id)
                }) {
                    continue;
                }
                let reason =
                    if account.auth_state == crate::provider_detection::DetectedAuthState::Stale {
                        "expired_credentials"
                    } else if !account.automatic_collection {
                        "quota_unavailable"
                    } else {
                        "not_measured"
                    };
                result.flags.push(ConnectionFlag {
                    provider: code.clone(),
                    account_id: Some(account.account_id),
                    reason: reason.into(),
                    fix_kind: fix_kind(reason),
                });
            }
        }
    }
    for provider in disabled {
        if !result
            .flags
            .iter()
            .any(|flag| flag.provider == provider && flag.reason == "disabled")
        {
            result.flags.push(ConnectionFlag {
                provider,
                account_id: None,
                reason: "disabled".into(),
                fix_kind: "switch_on",
            });
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn measured(account: Option<&str>) -> Snapshot {
        serde_json::from_value(serde_json::json!({
            "provider": "CLAUDE", "meter": "FIVE_HOUR", "accountId": account,
            "value": 0, "unit": "PERCENT", "kind": "quota_percent",
            "window": { "kind": "rolling", "durationSeconds": 18000 }, "resetAt": null,
            "source": "internal_payload", "precision": "exact",
            "observedAt": "2026-09-29T12:00:00.000Z", "expiresAt": "2026-09-29T12:20:00.000Z",
            "labels": { "credentialOrigin": "official-local-tool", "dataInterfaceStatus": "internal-endpoint", "automationRisk": "high", "verification": "UNVERIFIED" }
        })).unwrap()
    }

    #[test]
    fn extra_usage_past_its_cap_is_still_a_reading() {
        let now =
            crate::native_time::epoch_ms_from_rfc3339("2026-09-29T12:00:00.000Z").unwrap() as i64;
        let mut spend = measured(Some("fixture"));
        spend.meter = "EXTRA_USAGE".to_string();
        spend.window.kind = "unknown".to_string();
        spend.value = 100.0;
        spend.used_amount = Some(25.0);
        spend.limit_amount = Some(20.0);
        spend.currency = Some("USD".to_string());
        assert_eq!(reason(&spend, now), None);
    }

    #[test]
    fn before_the_first_scan_the_saved_policy_restricts_every_provider() {
        use crate::provider_detection::{DetectedProviderId, DetectionStore, ProvisionalPolicy};
        let home = crate::test_support::TempDir::new();
        let now =
            crate::native_time::epoch_ms_from_rfc3339("2026-09-29T12:00:00.000Z").unwrap() as i64;
        let row = |provider: &str, account: &str| {
            let mut row = measured(Some(account));
            row.provider = provider.into();
            row
        };
        let shown = |store: &DetectionStore| {
            let (active, disabled) = detected_policy(store);
            let rows = vec![
                row("CODEX", "codex-saved"),
                row("CODEX", "codex-dormant"),
                row("CLAUDE", "claude-signed-out"),
            ];
            project(rows, now, &active, &disabled)
                .snapshots
                .into_iter()
                .filter_map(|row| row.account_id)
                .collect::<Vec<_>>()
        };
        /* Loading refuses a record that omits a provider; the projection
        holds the line too, so an omitted provider is restricted to nothing. */
        let saved = ProvisionalPolicy {
            scanned_at: 0,
            accounts: BTreeMap::from([(
                "CODEX".to_string(),
                BTreeSet::from(["codex-saved".to_string()]),
            )]),
        };

        // The saved record vouches for one Codex account and nothing else.
        let store = DetectionStore::unscanned_for_test_home(home.path(), Some(saved));
        assert_eq!(detected_policy(&store).0.len(), DetectedProviderId::ALL.len());
        assert_eq!(shown(&store), vec!["codex-saved".to_string()]);
        // No record: nothing shows until the first scan, never everything.
        let bare = DetectionStore::unscanned_for_test_home(home.path(), None);
        assert!(shown(&bare).is_empty());
        // Once this run scans, the scan rules (this home holds no login).
        store.rescan();
        assert!(shown(&store).is_empty());
    }

    #[test]
    fn active_identity_is_not_inferred_from_recency_and_flags_name_specific_fixes() {
        let now =
            crate::native_time::epoch_ms_from_rfc3339("2026-09-29T12:00:00.000Z").unwrap() as i64;
        let a = measured(Some("fixture-a"));
        let b = measured(Some("fixture-b"));
        let anonymous = measured(None);
        let active = BTreeMap::from([(
            "CLAUDE".into(),
            BTreeSet::from(["fixture-a".into(), "fixture-b".into()]),
        )]);
        let projection = project(
            vec![a.clone(), b.clone(), anonymous],
            now,
            &active,
            &BTreeSet::new(),
        );
        assert_eq!(projection.snapshots.len(), 2);
        assert_eq!(projection.flags[0].reason, "account_not_connected");
        let switched = BTreeMap::from([("CLAUDE".into(), BTreeSet::from(["fixture-b".into()]))]);
        let mut delayed = a;
        delayed.observed_at = "2026-09-29T12:00:01.000Z".into();
        assert_eq!(
            project(
                vec![delayed, b.clone()],
                now + 1000,
                &switched,
                &BTreeSet::new()
            )
            .snapshots
            .len(),
            1
        );
        let mut expired = b;
        expired.availability = Some("expired_credentials".into());
        let projection = project(vec![expired], now, &switched, &BTreeSet::new());
        assert!(projection.snapshots.is_empty());
        assert_eq!(projection.flags[0].fix_kind, "open_app");
        assert_eq!(fix_kind("disabled"), "switch_on");
        assert_eq!(fix_kind("missing_credentials"), "sign_in");
        assert_eq!(fix_kind("placeholder"), "unsupported");
    }

    #[test]
    fn documented_antigravity_statusline_identity_accepts_account_switching_but_not_disable() {
        let now =
            crate::native_time::epoch_ms_from_rfc3339("2026-09-29T12:00:00.000Z").unwrap() as i64;
        let mut first = measured(Some("antigravity-first"));
        first.provider = "ANTIGRAVITY".into();
        first.provenance = Some(serde_json::json!({
            "sourceKind": "statusline_payload",
            "observedVia": "antigravity_cli_statusline"
        }));
        let mut second = first.clone();
        second.account_id = Some("antigravity-second".into());
        second.meter = "SEVEN_DAY".into();

        let projected = project(vec![first.clone(), second], now, &BTreeMap::new(), &BTreeSet::new());
        assert_eq!(projected.snapshots.len(), 2);
        assert!(projected.flags.is_empty());
        let disabled = project(
            vec![first],
            now,
            &BTreeMap::new(),
            &BTreeSet::from(["ANTIGRAVITY".into()]),
        );
        assert!(disabled.snapshots.is_empty());
        assert_eq!(disabled.flags[0].reason, "disabled");
    }

    #[test]
    fn serialized_antigravity_statusline_survives_cache_normalization_and_projection() {
        let now =
            crate::native_time::epoch_ms_from_rfc3339("2026-09-29T12:00:00.000Z").unwrap() as i64;
        let mut row = measured(Some("antigravity-first"));
        row.provider = "ANTIGRAVITY".into();
        row.provenance = Some(serde_json::json!({
            "sourceKind": "statusline_payload",
            "observedVia": "antigravity_cli_statusline"
        }));
        let document = serde_json::json!({ "version": 3, "snapshots": [row] }).to_string();
        let normalized = crate::native_snapshot::display_snapshots(Some(&document));
        let projected = project(normalized, now, &BTreeMap::new(), &BTreeSet::new());
        assert_eq!(projected.snapshots.len(), 1);
        assert!(projected.flags.is_empty());
    }
    /// The TypeScript twin of these cases is
    /// `packages/core/test/data-rules.test.ts`, "Claude status line rows".
    fn statusline(account: Option<&str>) -> Snapshot {
        serde_json::from_value(serde_json::json!({
            "provider": "CLAUDE", "meter": "FIVE_HOUR", "accountId": account,
            "value": 37, "unit": "PERCENT", "kind": "quota_percent",
            "window": { "kind": "rolling", "durationSeconds": 18000 },
            "resetAt": "2026-09-29T14:00:00.000Z",
            "source": "native_payload", "precision": "exact",
            "observedAt": "2026-09-29T12:00:00.000Z", "expiresAt": "2026-09-29T12:01:00.000Z",
            "provenance": { "sourceKind": "statusline_payload", "observedVia": "claude_code_statusline" },
            "labels": { "credentialOrigin": "official-local-tool", "dataInterfaceStatus": "native-statusline-payload", "automationRisk": "low", "verification": "UNVERIFIED" }
        }))
        .unwrap()
    }

    #[test]
    fn an_idle_claude_status_line_keeps_its_reading_until_reset_then_waits() {
        let observed =
            crate::native_time::epoch_ms_from_rfc3339("2026-09-29T12:00:00.000Z").unwrap() as i64;
        let minutes = |count: i64| observed + count * 60_000;
        let active = BTreeMap::from([("CLAUDE".into(), BTreeSet::from(["fixture-a".into()]))]);
        let held = project(
            vec![statusline(Some("fixture-a"))],
            minutes(45),
            &active,
            &BTreeSet::new(),
        );
        assert!(held.flags.is_empty());
        assert_eq!(held.snapshots.len(), 1);
        assert_eq!(held.snapshots[0].value, 37.0);
        assert_eq!(held.snapshots[0].expires_at, "2026-09-29T12:02:12.000Z");
        let waiting = project(
            vec![statusline(Some("fixture-a"))],
            minutes(121),
            &active,
            &BTreeSet::new(),
        );
        assert!(waiting.snapshots.is_empty());
        assert_eq!(waiting.flags[0].reason, "awaiting_statusline");
        assert_eq!(waiting.flags[0].fix_kind, "open_app");
        let mut unknown_reset = statusline(Some("fixture-a"));
        unknown_reset.reset_at = None;
        assert_eq!(
            project(vec![unknown_reset], minutes(5), &active, &BTreeSet::new()).flags[0].reason,
            "awaiting_statusline"
        );
        /* Every other source is held stale past its window, until the cache
        lets go of it seven days after it was observed. */
        let mut codex = statusline(None);
        codex.provider = "CODEX".into();
        let mut polled = statusline(Some("fixture-a"));
        polled.provenance = Some(serde_json::json!({ "sourceKind": "remote_api", "observedVia": "local_event" }));
        polled.source = "internal_payload".into();
        let mut antigravity = statusline(None);
        antigravity.provider = "ANTIGRAVITY".into();
        antigravity.provenance = Some(serde_json::json!({ "sourceKind": "statusline_payload", "observedVia": "local_command" }));
        /* Their windows reset later than these checks, so only freshness and
        retention are under test here (a reset that passed is its own rule). */
        let others: Vec<Snapshot> = vec![codex, polled, antigravity]
            .into_iter()
            .map(|mut row| {
                row.reset_at = Some("2026-10-29T12:00:00.000Z".into());
                row
            })
            .collect();
        let held = project(others.clone(), minutes(121), &active, &BTreeSet::new());
        assert!(held.flags.is_empty());
        assert_eq!(held.snapshots.len(), 3);
        assert!(held
            .snapshots
            .iter()
            .all(|row| reason(row, minutes(121)) == Some("stale")));
        let gone = project(
            others,
            observed + RETENTION_MS as i64 + 1,
            &active,
            &BTreeSet::new(),
        );
        assert!(gone.snapshots.is_empty());
        assert!(gone.flags.iter().all(|flag| flag.reason == "stale"));
        assert_eq!(gone.flags.len(), 3);
    }

    /// Hotfix 2.1.5, change D. A reading from before its window reset is never
    /// shown, fresh or stale, and nothing replaces it. TypeScript twin:
    /// data-rules.test.ts, "a reading from before its reset is never shown".
    #[test]
    fn a_reading_from_before_its_reset_is_never_shown() {
        let reset = "2026-09-29T14:00:00.000Z";
        let at = |iso: &str| crate::native_time::epoch_ms_from_rfc3339(iso).unwrap() as i64;
        let mut weekly = measured(Some("fixture-a"));
        weekly.meter = "SEVEN_DAY".into();
        weekly.value = 75.0;
        weekly.window.duration_seconds = Some(604_800);
        weekly.observed_at = "2026-09-29T13:59:00.000Z".into();
        weekly.reset_at = Some(reset.into());
        weekly.provenance = Some(serde_json::json!({ "sourceKind": "remote_api", "observedVia": "remote_http" }));
        let active = BTreeMap::from([("CLAUDE".into(), BTreeSet::from(["fixture-a".into()]))]);
        let shown = project(vec![weekly.clone()], at("2026-09-29T13:59:59.999Z"), &active, &BTreeSet::new());
        assert_eq!(shown.snapshots.len(), 1);
        assert!(!reset_passed(&weekly, at(reset) - 1));
        for now in [reset, "2026-09-29T14:00:00.001Z", "2026-10-02T00:00:00.000Z"] {
            assert!(reset_passed(&weekly, at(now)));
            let projected = project(vec![weekly.clone()], at(now), &active, &BTreeSet::new());
            assert!(projected.snapshots.is_empty(), "{now}");
            assert_eq!(projected.flags.len(), 1);
            assert_eq!(projected.flags[0].reason, "stale");
            assert_eq!(projected.flags[0].fix_kind, "open_app");
        }
        let mut unknown = weekly.clone();
        unknown.reset_at = None;
        assert!(!reset_passed(&unknown, at("2026-10-02T00:00:00.000Z")));
        /* A Claude status line reading past its reset waits for Claude Code,
        even while its own freshness has not run out. */
        let mut payload = statusline(Some("fixture-a"));
        payload.observed_at = "2026-09-29T13:59:30.000Z".into();
        payload.reset_at = Some(reset.into());
        assert_eq!(
            project(vec![payload.clone()], at("2026-09-29T13:59:59.000Z"), &active, &BTreeSet::new())
                .snapshots
                .len(),
            1
        );
        assert_eq!(
            project(vec![payload], at("2026-09-29T14:00:10.000Z"), &active, &BTreeSet::new()).flags[0]
                .reason,
            "awaiting_statusline"
        );
    }

    /// The founder's Antigravity card: its status line wrote yesterday and its
    /// CLI is closed. The card stays, stale, instead of vanishing, and leaves
    /// seven days after the reading.
    #[test]
    fn a_quiet_antigravity_card_stays_stale_for_seven_days_then_leaves() {
        let observed =
            crate::native_time::epoch_ms_from_rfc3339("2026-09-29T12:00:00.000Z").unwrap() as i64;
        let mut row = measured(Some("antigravity-account"));
        row.provider = "ANTIGRAVITY".into();
        row.provenance = Some(serde_json::json!({
            "sourceKind": "statusline_payload",
            "observedVia": "antigravity_cli_statusline"
        }));
        let day_later = observed + 86_400_000;
        let shown = project(
            vec![row.clone()],
            day_later,
            &BTreeMap::new(),
            &BTreeSet::new(),
        );
        assert!(shown.flags.is_empty());
        assert_eq!(shown.snapshots.len(), 1);
        assert_eq!(reason(&shown.snapshots[0], day_later), Some("stale"));
        let week_later = observed + RETENTION_MS as i64;
        assert_eq!(
            project(
                vec![row.clone()],
                week_later,
                &BTreeMap::new(),
                &BTreeSet::new()
            )
            .snapshots
            .len(),
            1
        );
        let gone = project(
            vec![row],
            week_later + 1,
            &BTreeMap::new(),
            &BTreeSet::new(),
        );
        assert!(gone.snapshots.is_empty());
        assert_eq!(gone.flags[0].reason, "stale");
    }

    #[test]
    fn an_anonymous_claude_status_line_row_asks_to_sign_in_again() {
        let now =
            crate::native_time::epoch_ms_from_rfc3339("2026-09-29T12:00:00.000Z").unwrap() as i64;
        let free = BTreeMap::from([("CLAUDE".into(), BTreeSet::from(["fixture-a".into()]))]);
        let rows = vec![
            statusline(Some("fixture-a")),
            statusline(Some("fixture-b")),
            statusline(None),
        ];
        let projection = project(rows.clone(), now, &free, &BTreeSet::new());
        assert_eq!(projection.snapshots.len(), 1);
        let reasons: Vec<_> = projection
            .flags
            .iter()
            .map(|flag| (flag.reason.as_str(), flag.fix_kind))
            .collect();
        assert!(reasons.contains(&("account_unresolved", "sign_in")));
        assert!(reasons.contains(&("account_not_connected", "reconnect")));
        let pro = BTreeMap::from([(
            "CLAUDE".into(),
            BTreeSet::from(["fixture-a".into(), "fixture-b".into()]),
        )]);
        let projection = project(rows, now, &pro, &BTreeSet::new());
        assert_eq!(projection.snapshots.len(), 2);
        assert_eq!(projection.flags.len(), 1);
        assert_eq!(projection.flags[0].reason, "account_unresolved");
    }

    #[test]
    fn legacy_cursor_bars_are_hidden_and_openrouter_scope_states_are_visible() {
        let now =
            crate::native_time::epoch_ms_from_rfc3339("2026-09-29T12:00:00.000Z").unwrap() as i64;
        let cursor = ["AUTO", "API", "INCLUDED"].map(|meter| {
            let mut row = statusline(None);
            row.provider = "CURSOR".into();
            row.meter = meter.into();
            row
        });
        let hidden = project(cursor.into(), now, &BTreeMap::new(), &BTreeSet::new());
        assert!(hidden.snapshots.is_empty() && hidden.flags.is_empty());

        let mut balance = statusline(None);
        balance.provider = "OPENROUTER".into();
        balance.meter = "ACCOUNT_BALANCE".into();
        balance.availability = Some("missing_credentials".into());
        let visible = project(vec![balance], now, &BTreeMap::new(), &BTreeSet::new());
        assert_eq!(visible.snapshots.len(), 1);
        assert_eq!(visible.snapshots[0].availability.as_deref(), Some("missing_credentials"));
    }

    /// Hotfix 2.1.5 fix 2: the Claude horizon both languages read from one
    /// vectors file. TypeScript twin: data-rules.test.ts, "the Claude
    /// freshness horizon shared with the desktop".
    #[test]
    fn every_shared_claude_freshness_vector() {
        let document: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/core/src/contracts/claude-poll-vectors.json"
        ))
        .unwrap();
        let millis = |value: &serde_json::Value| {
            crate::native_time::epoch_ms_from_rfc3339(value.as_str().unwrap()).unwrap() as i64
        };
        for vector in document["freshness"]["vectors"].as_array().unwrap() {
            let (ttl, expires, availability) = freshness_for(
                vector["provider"].as_str().unwrap(),
                "",
                vector["writer"].as_str().unwrap(),
                vector["sourceClass"].as_str().unwrap(),
                millis(&vector["observedAt"]),
                millis(&vector["now"]),
            );
            let expected = &vector["expected"];
            assert_eq!(ttl, expected["ttlSeconds"].as_u64().unwrap(), "{}", vector["id"]);
            assert_eq!(expires, millis(&expected["expiresAt"]), "{}", vector["id"]);
            assert_eq!(availability, expected["availability"].as_str().unwrap(), "{}", vector["id"]);
        }
    }

    #[test]
    fn a_healthy_poll_covers_jitter_a_late_tick_and_request_latency() {
        let schedules: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/core/src/contracts/meter-schedules.json"
        )).unwrap();
        for provider in crate::provider_detection::DetectedProviderId::ALL {
            let code = provider.slug().to_uppercase().replace('-', "_");
            assert!(schedules["providers"][&code]["meters"].as_object().is_some_and(|meters| !meters.is_empty()), "{code}");
        }
        for (provider, schedule) in schedules["providers"].as_object().unwrap() {
            for (meter, interval) in schedule["meters"].as_object().unwrap() {
                for (writer, seconds) in [("desktop", interval), ("cli", &schedule["cli"])] {
                    let seconds = seconds.as_u64().unwrap();
                    // One collector tick is sixty seconds, pinned in claude_oauth.rs.
                    let written = seconds + seconds / 5 + 60
                        + 2 * crate::net::NETWORK_TIMEOUT_SECONDS;
                    let policy = |now| freshness_for(provider, meter, writer, "internal_payload", 0, now);
                    let (ttl, expires, state) = policy(written as i64 * 1000);
                    assert_eq!(state, "fresh", "{provider}/{meter}/{writer}");
                    assert_eq!(ttl, written + 15, "{provider}/{meter}/{writer}");
                    assert_eq!(policy(expires - 1).2, "fresh");
                    assert_eq!(policy(expires).2, "stale");
                }
            }
        }
    }

    #[test]
    fn jitter_latency_sleep_failure_and_recovery() {
        for (source, interval) in [
            ("native_payload", 60),
            ("internal_payload", 900),
            ("documented_api", 900),
        ] {
            let jittered = interval * 120 / 100 * 1000;
            assert_eq!(freshness_policy(source, 0, jittered + 59_999).2, "fresh");
            assert_eq!(freshness_policy(source, 0, jittered + 60_000).2, "stale");
            assert_eq!(freshness_policy(source, 0, 86_400_000).2, "stale");
            assert_eq!(freshness_policy(source, 86_400_000, 86_400_001).2, "fresh");
        }
    }
}
