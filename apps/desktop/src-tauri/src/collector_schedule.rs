use crate::commands::{CommandFailure, STATUS_ERROR};
use crate::connections::{
    now_epoch_ms, ConnectionRecord, ConnectionsStore, MAX_CONSECUTIVE_FAILURES,
};
use crate::reader_registry::{CollectionSource, SchedulePolicy};

const BACKOFF_CEILING_SECONDS: u64 = 900;
const RETRY_AFTER_CEILING_SECONDS: u64 = 86_400;
const JITTER_RATIO: f64 = 0.2;

fn usable_random(random: f64) -> f64 {
    if random.is_finite() {
        random.clamp(0.0, 1.0)
    } else {
        0.5
    }
}

pub(crate) fn refresh_delay_seconds(
    base_seconds: u64,
    failures: u32,
    retry_after_seconds: Option<u64>,
    random: f64,
) -> u64 {
    if failures == 0 && retry_after_seconds.is_none() {
        return base_seconds;
    }
    let attempt = failures.saturating_sub(1);
    let base = (60u64 << attempt.min(4)).min(BACKOFF_CEILING_SECONDS);
    let jitter = (base as f64 * usable_random(random) * JITTER_RATIO).round() as u64;
    crate::request_policy::retry_decision(
        attempt,
        retry_after_seconds.map(|s| s.saturating_mul(1000)),
        0,
        jitter,
        RETRY_AFTER_CEILING_SECONDS,
    )
    .next_allowed_at
        / 1000
}

pub(crate) fn scheduled_at(
    source: CollectionSource,
    now_ms: u64,
    failures: u32,
    retry_after_seconds: Option<u64>,
    random: f64,
) -> Option<u64> {
    let SchedulePolicy::Interval { base_seconds } = source.schedule_policy() else {
        return None;
    };
    let delay = refresh_delay_seconds(base_seconds, failures, retry_after_seconds, random);
    Some(now_ms.saturating_add(delay.saturating_mul(1_000)))
}

fn random_unit() -> f64 {
    (now_epoch_ms() % 1_001) as f64 / 1_000.0
}

pub(crate) fn schedule_after(
    connections: &ConnectionsStore,
    id: &str,
    succeeded: bool,
    count_downstream_failure: bool,
    retry_after_seconds: Option<u64>,
) -> Result<(), CommandFailure> {
    let now = now_epoch_ms();
    connections.update(id, |record| {
        if count_downstream_failure {
            record.consecutive_failures = record
                .consecutive_failures
                .saturating_add(1)
                .min(MAX_CONSECUTIVE_FAILURES);
            record.status = STATUS_ERROR.to_string();
        }
        let failures = if succeeded {
            0
        } else {
            record.consecutive_failures.max(1)
        };
        record.next_refresh_at = scheduled_at(
            CollectionSource::Reader(record.reader_id),
            now,
            failures,
            retry_after_seconds,
            random_unit(),
        );
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connections::ConnectionRecord;
    use crate::credentials::MASK_DOTS;
    use crate::reader_registry::{
        CollectionSource, CredentialKind, ProviderId, ReaderId, SchedulePolicy,
    };
    use crate::test_support::TempDir;

    const NOW: u64 = 1_787_000_000_000;

    fn record(id: &str, reader_id: ReaderId, next_refresh_at: Option<u64>) -> ConnectionRecord {
        let (provider_id, credential_kind) = match reader_id {
            ReaderId::OpenrouterKey => (
                ProviderId::Openrouter,
                CredentialKind::OpenrouterInferenceKey,
            ),
            ReaderId::OpenrouterCredits => (
                ProviderId::Openrouter,
                CredentialKind::OpenrouterManagementKey,
            ),
            ReaderId::CodexUsage => (ProviderId::Codex, CredentialKind::CodexSession),
            ReaderId::AntigravityQuota => {
                (ProviderId::Antigravity, CredentialKind::AntigravitySession)
            }
            ReaderId::OpencodeUsage => {
                (ProviderId::Opencode, CredentialKind::OpencodeApiKey)
            }
            ReaderId::GrokUsage => (ProviderId::Grok, CredentialKind::GrokSession),
            ReaderId::KimiUsage => (ProviderId::Kimi, CredentialKind::KimiSession),
            ReaderId::CursorUsage => (ProviderId::Cursor, CredentialKind::CursorSession),
            ReaderId::HermesAccount => (ProviderId::Hermes, CredentialKind::HermesSession),
            ReaderId::CommandcodeCredits => {
                (ProviderId::Commandcode, CredentialKind::CommandcodeApiKey)
            }
            ReaderId::ClineUsage => (ProviderId::Cline, CredentialKind::ClineSession),
            ReaderId::KilocodeBalance => (ProviderId::Kilocode, CredentialKind::KilocodeSession),
            ReaderId::CopilotUser => (ProviderId::Copilot, CredentialKind::CopilotSession),
            ReaderId::AmpBalance => (ProviderId::Amp, CredentialKind::AmpApiKey),
            ReaderId::CodebuffUsage => (ProviderId::Codebuff, CredentialKind::CodebuffSession),
            ReaderId::KiroUsageLimits => (ProviderId::Kiro, CredentialKind::KiroSession),
            ReaderId::CrushCredits => (ProviderId::Crush, CredentialKind::CrushSession),
        };
        ConnectionRecord {
            id: id.to_string(),
            provider_id,
            reader_id,
            credential_kind,
            account_alias: "test".to_string(),
            resolved_account_id: None,
            codex_account_id: (provider_id == ProviderId::Codex)
                .then(|| "account-for-schedule-test".to_string()),
            masked_label: MASK_DOTS.to_string(),
            created_at: NOW,
            base_seconds: reader_id.base_seconds(),
            next_refresh_at,
            last_attempt_at: None,
            last_success_at: None,
            attempt_generation: 0,
            body_delivered_generation: None,
            last_completion_at: None,
            ever_connected: true,
            consecutive_failures: 0,
            status: "CONNECTED".to_string(),
            legacy_grandfathered: false,
            pause_reason: None,
        }
    }

    #[test]
    fn schedule_honours_every_reader_cadence() {
        let cases = [
            (ReaderId::OpenrouterKey, Some(300)),
            (ReaderId::OpenrouterCredits, Some(900)),
            (ReaderId::CodexUsage, Some(300)),
            (ReaderId::AntigravityQuota, Some(600)),
            (ReaderId::OpencodeUsage, Some(300)),
            (ReaderId::GrokUsage, Some(300)),
            (ReaderId::KimiUsage, Some(300)),
            (ReaderId::CursorUsage, Some(300)),
            (ReaderId::HermesAccount, Some(300)),
            (ReaderId::CommandcodeCredits, Some(300)),
            (ReaderId::ClineUsage, Some(300)),
            (ReaderId::KilocodeBalance, Some(300)),
            (ReaderId::CopilotUser, Some(300)),
            (ReaderId::AmpBalance, Some(300)),
            (ReaderId::CodebuffUsage, Some(300)),
            (ReaderId::KiroUsageLimits, Some(300)),
            (ReaderId::CrushCredits, Some(300)),
        ];
        for (reader, expected_seconds) in cases {
            let next = scheduled_at(CollectionSource::Reader(reader), NOW, 0, None, 0.5);
            assert_eq!(
                next.map(|instant| (instant - NOW) / 1_000),
                expected_seconds
            );
        }
    }

    #[test]
    fn plan_rule_exponential_retries_honor_server_waits_up_to_the_collector_ceiling() {
        assert_eq!(refresh_delay_seconds(300, 0, None, 0.5), 300);
        assert_eq!(refresh_delay_seconds(300, 0, None, 0.0), 300);
        assert_eq!(refresh_delay_seconds(300, 1, None, 0.0), 60);
        assert_eq!(refresh_delay_seconds(300, 2, None, 0.0), 120);
        assert_eq!(refresh_delay_seconds(300, 32, None, 0.0), 900);
        assert_eq!(refresh_delay_seconds(300, 32, None, 0.5), 990);
        assert_eq!(refresh_delay_seconds(300, 1, Some(10_000), 0.5), 10_000);
        assert_eq!(refresh_delay_seconds(300, 1, Some(999_999), 0.0), 86_400);
    }

    #[test]
    fn event_driven_claude_never_receives_a_poll() {
        let policy = CollectionSource::ClaudeStatusline.schedule_policy();
        assert_eq!(policy, SchedulePolicy::EventDriven);
        assert_eq!(policy.interval_seconds(), None);
        assert_eq!(
            scheduled_at(CollectionSource::ClaudeStatusline, NOW, 0, None, 0.5),
            None
        );
    }

    #[test]
    fn durable_schedule_survives_a_simulated_webview_reload() {
        let dir = TempDir::new();
        let next = NOW + 300_000;
        {
            let store = ConnectionsStore::at(Some(dir.path().to_path_buf()));
            store
                .insert(record("reload-safe", ReaderId::OpenrouterKey, Some(next)))
                .expect("stored schedule");
        }
        let after_reload = ConnectionsStore::at(Some(dir.path().to_path_buf()));
        assert!(due_records(&after_reload, NOW)
            .expect("before due")
            .is_empty());
        let due = due_records(&after_reload, next).expect("at due");
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].next_refresh_at, Some(next));
    }
}

pub(crate) fn scheduled(record: &ConnectionRecord) -> bool {
    matches!(
        record.status.as_str(),
        "READY_TO_ENABLE" | "CONNECTING" | "CONNECTED" | "DEGRADED" | "STALE" | "ERROR"
    ) && CollectionSource::Reader(record.reader_id)
        .schedule_policy()
        .interval_seconds()
        .is_some()
}

pub(crate) fn eligible(record: &ConnectionRecord, now_ms: u64) -> bool {
    scheduled(record) && record.next_refresh_at.is_none_or(|next| now_ms >= next)
}

pub(crate) fn due_records(
    connections: &ConnectionsStore,
    now_ms: u64,
) -> Result<Vec<ConnectionRecord>, CommandFailure> {
    Ok(connections
        .list()?
        .into_iter()
        .filter(|record| eligible(record, now_ms))
        .collect())
}
