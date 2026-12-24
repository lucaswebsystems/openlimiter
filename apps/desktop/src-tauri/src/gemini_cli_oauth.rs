use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::cache_write::CacheWriter;
use crate::native_snapshot::{
    future_rfc3339, iso_from_epoch_ms, write_report, CacheReport, ConnectorLabels, Snapshot,
    SnapshotWindow,
};
use crate::net::{
    fetch_gemini_cli_load, fetch_gemini_cli_quota, GeminiProjectId, NetError, ReqwestTransport,
    Transport,
};
use crate::provider_detection::{
    DetectedCredentialError, DetectedProviderId, DetectedSecret, DetectionStore,
};
use crate::request_policy::{GateRejection, RequestPolicy};

fn refresh_seconds() -> u64 {
    crate::reader_registry::desktop_seconds("GEMINI_CLI", "")
}
const BLOCKED_BACKOFF_SECONDS: u64 = 86_400;
const MAX_RESET_HORIZON_SECONDS: u64 = 2_678_400 + 3_600;
const MAX_THROTTLE_ENTRIES: usize = 128;
const MAX_MODEL_ID_BYTES: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GeminiCliFailure {
    Timeout,
    Connect,
    Tls,
    TooLarge,
    Protocol,
    ProviderResponse,
    RateLimited,
    ProviderBlocked,
    QuotaUnavailable,
    Drift,
    Cache,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GeminiCliOutcome {
    CacheCommitted {
        account_id: String,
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
        reason: GeminiCliFailure,
        #[serde(skip_serializing_if = "Option::is_none")]
        retry_after_seconds: Option<u64>,
    },
    Failed {
        account_id: String,
        reason: GeminiCliFailure,
    },
}

impl GeminiCliOutcome {
    fn reopen(account_id: &str) -> Self {
        Self::ReopenCli {
            account_id: account_id.to_string(),
            message: "Reopen Gemini CLI to refresh this login.".to_string(),
        }
    }

    fn fallback(account_id: &str, reason: GeminiCliFailure) -> Self {
        Self::Fallback {
            account_id: account_id.to_string(),
            reason,
            retry_after_seconds: None,
        }
    }

    fn rate_limited(account_id: &str, retry_after_seconds: Option<u64>) -> Self {
        Self::Fallback {
            account_id: account_id.to_string(),
            reason: GeminiCliFailure::RateLimited,
            retry_after_seconds,
        }
    }
}

#[derive(Default)]
struct RuntimeInner {
    next_allowed: BTreeMap<String, u64>,
    projects: BTreeMap<String, CachedProject>,
}

#[derive(Clone)]
struct CachedProject {
    credential_revision: String,
    project: GeminiProjectId,
}

#[derive(Default)]
pub struct GeminiCliOauthRuntime {
    inner: Mutex<RuntimeInner>,
}

impl GeminiCliOauthRuntime {
    fn begin(
        &self,
        account_id: &str,
        revision: &str,
        now_ms: u64,
    ) -> Result<Option<GeminiProjectId>, u64> {
        let mut inner = self.inner.lock().map_err(|_| now_ms)?;
        if let Some(next) = inner.next_allowed.get(account_id).copied() {
            if now_ms < next {
                return Err(next);
            }
        }
        if inner.next_allowed.len() >= MAX_THROTTLE_ENTRIES {
            let expired: Vec<String> = inner
                .next_allowed
                .iter()
                .filter(|(_, next)| **next <= now_ms)
                .map(|(entry, _)| entry.clone())
                .collect();
            for entry in expired {
                inner.next_allowed.remove(&entry);
                inner.projects.remove(&entry);
            }
        }
        if inner.next_allowed.len() >= MAX_THROTTLE_ENTRIES {
            if let Some(first) = inner.next_allowed.keys().next().cloned() {
                inner.next_allowed.remove(&first);
                inner.projects.remove(&first);
            }
        }
        inner.next_allowed.insert(
            account_id.to_string(),
            now_ms.saturating_add(refresh_seconds().saturating_mul(1_000)),
        );
        Ok(inner
            .projects
            .get(account_id)
            .filter(|cached| cached.credential_revision == revision)
            .map(|cached| cached.project.clone()))
    }

    fn remember_project(&self, account_id: &str, revision: &str, project: GeminiProjectId) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.projects.insert(
                account_id.to_string(),
                CachedProject {
                    credential_revision: revision.to_string(),
                    project,
                },
            );
        }
    }

    fn postpone(&self, account_id: &str, now_ms: u64, seconds: u64) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.next_allowed.insert(
                account_id.to_string(),
                now_ms.saturating_add(seconds.saturating_mul(1_000)),
            );
        }
    }
}

fn net_failure(error: NetError) -> GeminiCliFailure {
    match error {
        NetError::Timeout => GeminiCliFailure::Timeout,
        NetError::Connect => GeminiCliFailure::Connect,
        NetError::Tls => GeminiCliFailure::Tls,
        NetError::TooLarge => GeminiCliFailure::TooLarge,
        NetError::Protocol => GeminiCliFailure::Protocol,
    }
}

fn project_from_load(body: &str) -> Option<GeminiProjectId> {
    let root: Value = serde_json::from_str(body).ok()?;
    let project = root.get("cloudaicompanionProject")?.as_str()?;
    GeminiProjectId::parse(project)
}

fn retired_consumer_tier(body: &str) -> bool {
    let Ok(root) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    let paid_id = root
        .get("paidTier")
        .and_then(Value::as_object)
        .and_then(|tier| tier.get("id"))
        .and_then(Value::as_str);
    let current_id = root
        .get("currentTier")
        .and_then(Value::as_object)
        .and_then(|tier| tier.get("id"))
        .and_then(Value::as_str);
    matches!(
        paid_id.or(current_id),
        Some("free-tier" | "g1-pro-tier" | "g1-ultra-tier")
    )
}

fn meter_from_model(value: &str) -> Option<String> {
    if value.is_empty() || value.len() > MAX_MODEL_ID_BYTES || !value.is_ascii() {
        return None;
    }
    let mut meter = String::with_capacity(value.len());
    let mut separator = false;
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() {
            meter.push(char::from(byte.to_ascii_uppercase()));
            separator = false;
        } else if matches!(byte, b'-' | b'_' | b'.') && !separator && !meter.is_empty() {
            meter.push('_');
            separator = true;
        } else if !matches!(byte, b'-' | b'_' | b'.') {
            return None;
        }
    }
    while meter.ends_with('_') {
        meter.pop();
    }
    let valid = !meter.is_empty()
        && meter.len() <= 32
        && meter
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_uppercase())
        && meter
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_');
    valid.then_some(meter)
}

fn quota_snapshots(body: &str, now_ms: u64, account_id: &str) -> Option<Vec<Snapshot>> {
    let root: Value = serde_json::from_str(body).ok()?;
    let buckets = root.get("buckets")?.as_array()?;
    let observed_at = iso_from_epoch_ms(now_ms)?;
    let mut seen = BTreeSet::new();
    let mut snapshots = Vec::new();
    for entry in buckets {
        let bucket = entry.as_object()?;
        let model = bucket.get("modelId")?.as_str()?;
        let meter = meter_from_model(model)?;
        if !seen.insert(meter.clone()) {
            return None;
        }
        if let Some(token_type) = bucket.get("tokenType") {
            let token_type = token_type.as_str()?;
            if token_type.is_empty()
                || token_type.len() > 32
                || !token_type
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte == b'_')
            {
                return None;
            }
        }
        let remaining = bucket.get("remainingFraction")?.as_f64()?;
        if !remaining.is_finite() || !(0.0..=1.0).contains(&remaining) {
            return None;
        }
        let reset_at = future_rfc3339(
            bucket.get("resetTime")?.as_str()?,
            now_ms,
            MAX_RESET_HORIZON_SECONDS,
        )?;
        let value = ((1.0 - remaining).clamp(0.0, 1.0) * 1_000.0).round() / 10.0;
        let ttl = crate::reader_registry::freshness_seconds("GEMINI_CLI", &meter, "desktop", "internal_payload");
        snapshots.push(Snapshot {
            provider: "GEMINI_CLI".to_string(),
            meter,
            value,
            unit: "PERCENT".to_string(),
            window: SnapshotWindow {
                kind: "fixed".to_string(),
                duration_seconds: None,
            },
            reset_at: Some(reset_at),
            source: "internal_payload".to_string(),
            precision: "estimated".to_string(),
            observed_at: observed_at.clone(),
            expires_at: iso_from_epoch_ms(now_ms.saturating_add(ttl * 1_000))?,
            labels: ConnectorLabels {
                credential_origin: "official-local-tool".to_string(),
                data_interface_status: "internal-endpoint".to_string(),
                automation_risk: "high".to_string(),
                verification: "UNVERIFIED".to_string(),
                verification_evidence: None,
            },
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
        });
    }
    (!snapshots.is_empty()).then_some(snapshots)
}

async fn commit_report(writer: Arc<CacheWriter>, account_id: String, report: CacheReport) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        write_report(&writer, "GEMINI_CLI", Some(&account_id), report)
    })
    .await
    .is_ok_and(|result| result.is_ok())
}

async fn fallback_report(writer: Arc<CacheWriter>, account_id: &str, drift: bool, now_ms: u64) {
    let report = if drift {
        CacheReport::Drift {
            observed_at: iso_from_epoch_ms(now_ms)
                .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string()),
        }
    } else {
        CacheReport::Unavailable
    };
    let _ = commit_report(writer, account_id.to_string(), report).await;
}

async fn retired_consumer_report(writer: Arc<CacheWriter>, account_id: &str, now_ms: u64) {
    fallback_report(Arc::clone(&writer), account_id, false, now_ms).await;
    let _ = writer.record_availability(
        "GEMINI_CLI",
        Some(account_id),
        "quota_unavailable",
        None,
        now_ms,
    );
}

async fn status_outcome(
    runtime: &GeminiCliOauthRuntime,
    writer: Arc<CacheWriter>,
    account_id: &str,
    now_ms: u64,
    status: u16,
    retry_after_seconds: Option<u64>,
) -> GeminiCliOutcome {
    match status {
        401 => {
            runtime.postpone(account_id, now_ms, BLOCKED_BACKOFF_SECONDS);
            fallback_report(writer, account_id, false, now_ms).await;
            GeminiCliOutcome::reopen(account_id)
        }
        403 | 404 | 410 => {
            runtime.postpone(account_id, now_ms, BLOCKED_BACKOFF_SECONDS);
            fallback_report(writer, account_id, false, now_ms).await;
            GeminiCliOutcome::fallback(account_id, GeminiCliFailure::ProviderBlocked)
        }
        429 | 503 if status == 429 || retry_after_seconds.is_some() => {
            runtime.postpone(account_id, now_ms, 0);
            fallback_report(writer, account_id, false, now_ms).await;
            GeminiCliOutcome::rate_limited(account_id, retry_after_seconds)
        }
        _ => GeminiCliOutcome::Failed {
            account_id: account_id.to_string(),
            reason: GeminiCliFailure::ProviderResponse,
        },
    }
}

async fn collect_with_secret<T: Transport>(
    runtime: &GeminiCliOauthRuntime,
    transport: &T,
    writer: Arc<CacheWriter>,
    account_id: &str,
    secret: &DetectedSecret,
    now_ms: u64,
) -> GeminiCliOutcome {
    let cached_project = match runtime.begin(account_id, &secret.credential_revision, now_ms) {
        Ok(project) => project,
        Err(retry_ms) => {
            return GeminiCliOutcome::Cached {
                account_id: account_id.to_string(),
                retry_at: iso_from_epoch_ms(retry_ms)
                    .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string()),
            }
        }
    };
    let project = if let Some(project) = cached_project {
        project
    } else {
        let response = match fetch_gemini_cli_load(transport, &secret.access_token).await {
            Ok(response) => response,
            Err(error) => {
                return GeminiCliOutcome::Failed {
                    account_id: account_id.to_string(),
                    reason: net_failure(error),
                }
            }
        };
        if !(200..=299).contains(&response.status) {
            return status_outcome(
                runtime,
                writer,
                account_id,
                now_ms,
                response.status,
                response.retry_after_seconds,
            )
            .await;
        }
        if response.body.as_deref().is_some_and(retired_consumer_tier) {
            retired_consumer_report(Arc::clone(&writer), account_id, now_ms).await;
            return GeminiCliOutcome::fallback(account_id, GeminiCliFailure::QuotaUnavailable);
        }
        let Some(project) = response.body.as_deref().and_then(project_from_load) else {
            fallback_report(writer, account_id, true, now_ms).await;
            return GeminiCliOutcome::fallback(account_id, GeminiCliFailure::Drift);
        };
        runtime.remember_project(account_id, &secret.credential_revision, project.clone());
        project
    };

    let response = match fetch_gemini_cli_quota(transport, &secret.access_token, &project).await {
        Ok(response) => response,
        Err(error) => {
            return GeminiCliOutcome::Failed {
                account_id: account_id.to_string(),
                reason: net_failure(error),
            }
        }
    };
    if !(200..=299).contains(&response.status) {
        return status_outcome(
            runtime,
            writer,
            account_id,
            now_ms,
            response.status,
            response.retry_after_seconds,
        )
        .await;
    }
    let snapshots = response
        .body
        .as_deref()
        .and_then(|body| quota_snapshots(body, now_ms, account_id));
    let Some(snapshots) = snapshots else {
        fallback_report(writer, account_id, true, now_ms).await;
        return GeminiCliOutcome::fallback(account_id, GeminiCliFailure::Drift);
    };
    if commit_report(
        writer,
        account_id.to_string(),
        CacheReport::Success(snapshots),
    )
    .await
    {
        GeminiCliOutcome::CacheCommitted {
            account_id: account_id.to_string(),
        }
    } else {
        GeminiCliOutcome::Failed {
            account_id: account_id.to_string(),
            reason: GeminiCliFailure::Cache,
        }
    }
}

fn credential_failure(account_id: &str, _error: DetectedCredentialError) -> GeminiCliOutcome {
    GeminiCliOutcome::reopen(account_id)
}

pub async fn collect_account<T: Transport>(
    detection: &DetectionStore,
    runtime: &GeminiCliOauthRuntime,
    transport: &T,
    writer: Arc<CacheWriter>,
    account_id: String,
    now_ms: u64,
) -> GeminiCliOutcome {
    let secret = match detection.read_credential(DetectedProviderId::GeminiCli, &account_id) {
        Ok(secret) => secret,
        Err(error) => {
            detection.mark_stale(DetectedProviderId::GeminiCli, &account_id);
            return credential_failure(&account_id, error);
        }
    };
    let outcome =
        collect_with_secret(runtime, transport, writer, &account_id, &secret, now_ms).await;
    match &outcome {
        GeminiCliOutcome::CacheCommitted { .. } => {
            detection.mark_ready(DetectedProviderId::GeminiCli, &account_id)
        }
        GeminiCliOutcome::ReopenCli { .. } => {
            detection.mark_stale(DetectedProviderId::GeminiCli, &account_id)
        }
        GeminiCliOutcome::Fallback { .. } => {
            detection.mark_fallback(DetectedProviderId::GeminiCli, &account_id)
        }
        GeminiCliOutcome::Cached { .. } | GeminiCliOutcome::Failed { .. } => {}
    }
    outcome
}

async fn collect_account_guarded<T: Transport>(
    detection: &DetectionStore,
    runtime: &GeminiCliOauthRuntime,
    policy: &RequestPolicy,
    transport: &T,
    writer: Arc<CacheWriter>,
    account_id: String,
    now_ms: u64,
) -> (GeminiCliOutcome, bool) {
    let revision = detection
        .read_credential(DetectedProviderId::GeminiCli, &account_id)
        .map(|secret| secret.credential_revision)
        .unwrap_or_else(|_| "unavailable".to_string());
    let _lease = match policy.begin_with_revision(
        DetectedProviderId::GeminiCli,
        &account_id,
        now_ms,
        Some(&revision),
    ) {
        Ok(lease) => lease,
        Err(GateRejection::Deferred { retry_at }) => {
            return (
                GeminiCliOutcome::Cached {
                    account_id,
                    retry_at: iso_from_epoch_ms(retry_at)
                        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string()),
                },
                false,
            )
        }
        Err(GateRejection::Busy | GateRejection::Unavailable) => {
            return (
                GeminiCliOutcome::Failed {
                    account_id,
                    reason: GeminiCliFailure::Protocol,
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
    outcome: &GeminiCliOutcome,
) -> bool {
    match outcome {
        GeminiCliOutcome::Cached { .. } => false,
        GeminiCliOutcome::Failed { .. } => {
            policy.retry_account(
                DetectedProviderId::GeminiCli,
                &account_id,
                now_ms,
                None,
                false,
            );
            false
        }
        GeminiCliOutcome::Fallback {
            reason: GeminiCliFailure::ProviderBlocked,
            ..
        } => {
            policy.refuse_account(DetectedProviderId::GeminiCli, &account_id, now_ms, true);
            true
        }
        GeminiCliOutcome::Fallback {
            reason: GeminiCliFailure::QuotaUnavailable,
            ..
        } => {
            policy.complete_after(
                DetectedProviderId::GeminiCli,
                &account_id,
                now_ms,
                refresh_seconds(),
            );
            false
        }
        GeminiCliOutcome::Fallback {
            reason: GeminiCliFailure::RateLimited,
            retry_after_seconds,
            ..
        } => {
            policy.rate_limit_account(
                DetectedProviderId::GeminiCli,
                &account_id,
                now_ms,
                *retry_after_seconds,
            );
            true
        }
        GeminiCliOutcome::ReopenCli { .. } => {
            policy.refuse_account(DetectedProviderId::GeminiCli, &account_id, now_ms, false);
            false
        }
        _ => {
            policy.complete_after(
                DetectedProviderId::GeminiCli,
                &account_id,
                now_ms,
                refresh_seconds(),
            );
            false
        }
    }
}

fn pass_read_succeeded(outcome: &GeminiCliOutcome) -> bool {
    matches!(
        outcome,
        GeminiCliOutcome::CacheCommitted { .. } | GeminiCliOutcome::Cached { .. }
    )
}

pub async fn run_pass(app: &AppHandle, automatic_account_limit: usize) -> bool {
    let mut account_ids = app
        .state::<DetectionStore>()
        .account_ids(DetectedProviderId::GeminiCli);
    account_ids.truncate(automatic_account_limit);
    let mut succeeded = true;
    for account_id in account_ids {
        let detection = app.state::<DetectionStore>();
        let runtime = app.state::<GeminiCliOauthRuntime>();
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
    fn home_refresh_reports_a_committed_read_and_a_login_failure() {
        assert!(pass_read_succeeded(&GeminiCliOutcome::CacheCommitted {
            account_id: "fixture".into()
        }));
        assert!(pass_read_succeeded(&GeminiCliOutcome::Cached {
            account_id: "fixture".into(),
            retry_at: "2026-09-08T12:00:00Z".into()
        }));
        assert!(!pass_read_succeeded(&GeminiCliOutcome::ReopenCli {
            account_id: "fixture".into(),
            message: "Open the CLI once.".into()
        }));
    }

    #[test]
    fn bootstrap_tier_classes_only_retire_consumer_plans() {
        for (body, retired) in [
            (r#"{"currentTier":{"id":"standard-tier"},"paidTier":{"id":"g1-pro-tier"}}"#, true),
            (r#"{"currentTier":null,"paidTier":{"id":"free-tier"}}"#, true),
            (r#"{"currentTier":{"id":"free-tier"}}"#, true),
            (r#"{"currentTier":{"id":"standard-tier"}}"#, false),
            (r#"{"currentTier":{"id":"enterprise-tier"}}"#, false),
            (r#"{"currentTier":{"id":"unknown-tier"}}"#, false),
        ] {
            assert_eq!(retired_consumer_tier(body), retired, "body {body}");
        }
    }

    use std::collections::VecDeque;
    use std::fs;
    use std::future::Future;
    use std::path::Path;

    use crate::cache_write::CACHE_FILE_NAME;
    use crate::net::{
        EndpointRequest, HttpMethod, TransportFailure, TransportReply, GEMINI_CLI_LOAD_BODY,
        GEMINI_CLI_LOAD_URL, GEMINI_CLI_QUOTA_URL,
    };
    use crate::provider_detection::{DetectedCollectionState, ProviderPresence};
    use crate::reader_registry::AuthApplication;
    use crate::test_support::{RecordingTransport, TempDir};
    use zeroize::Zeroizing;

    const NOW: u64 = 1_787_136_000_000;
    const TOKEN: &str = "gemini-access-token-for-tests-only";

    struct ScriptedTransport {
        replies: Mutex<VecDeque<TransportReply>>,
        urls: Mutex<Vec<String>>,
        methods: Mutex<Vec<HttpMethod>>,
        auths: Mutex<Vec<AuthApplication>>,
        bodies: Mutex<Vec<Option<String>>>,
    }

    impl ScriptedTransport {
        fn new(replies: Vec<(u16, Vec<u8>, Option<u64>)>) -> Self {
            Self {
                replies: Mutex::new(
                    replies
                        .into_iter()
                        .map(|(status, body, retry_after_seconds)| TransportReply {
                            status,
                            body,
                            retry_after_seconds,
                        })
                        .collect(),
                ),
                urls: Mutex::new(Vec::new()),
                methods: Mutex::new(Vec::new()),
                auths: Mutex::new(Vec::new()),
                bodies: Mutex::new(Vec::new()),
            }
        }

        fn urls(&self) -> Vec<String> {
            self.urls.lock().expect("urls").clone()
        }

        fn bodies(&self) -> Vec<Option<String>> {
            self.bodies.lock().expect("bodies").clone()
        }
    }

    impl Transport for ScriptedTransport {
        fn send(
            &self,
            request: &EndpointRequest<'_>,
            _secret: &str,
        ) -> impl Future<Output = Result<TransportReply, TransportFailure>> + Send {
            self.urls
                .lock()
                .expect("urls")
                .push(request.url.to_string());
            self.methods.lock().expect("methods").push(request.method);
            self.auths.lock().expect("auths").push(request.auth);
            self.bodies
                .lock()
                .expect("bodies")
                .push(request.body.map(str::to_string));
            let result = self
                .replies
                .lock()
                .map_err(|_| TransportFailure::Protocol)
                .and_then(|mut replies| replies.pop_front().ok_or(TransportFailure::Protocol));
            async move { result }
        }
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().expect("parent")).expect("directory");
        fs::write(path, text).expect("fixture");
    }

    fn detection(dir: &TempDir) -> DetectionStore {
        // Synthetic, unsigned (alg "none") JWT fixture: header and payload are plain
        // base64url JSON with no real signature, and the payload itself declares it is
        // a synthetic test fixture. Neither this file's tests nor DetectionStore decode
        // id_token's claims, so only its presence as a well formed JWT string matters.
        let id_token =
            "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0LWZpeHR1cmUtbm90LWEtcmVhbC1hY2NvdW50IiwiZW1haWwiOiJzeW50aGV0aWMtand0LWZpeHR1cmVAZXhhbXBsZS5pbnZhbGlkIiwibm90ZSI6Im5vdCBhIHJlYWwgY3JlZGVudGlhbCwgZ2VuZXJhdGVkIGZvciBnZW1pbmlfY2xpX29hdXRoIHRlc3RzIn0.signature"; // nosemgrep: generic.secrets.security.detected-jwt-token.detected-jwt-token
        write(
            &dir.path().join(".gemini").join("oauth_creds.json"),
            &format!(
                r#"{{"access_token":"{TOKEN}","id_token":"{id_token}","expiry_date":1900000000000}}"#
            ),
        );
        DetectionStore::for_test_home(dir.path(), NOW)
    }

    fn writer(dir: &TempDir) -> Arc<CacheWriter> {
        Arc::new(CacheWriter::at(Some(dir.path().to_path_buf())))
    }

    fn load_body() -> Vec<u8> {
        br#"{"cloudaicompanionProject":"managed-project-123","currentTier":{"id":"standard-tier"}}"#
            .to_vec()
    }

    fn quota_body() -> Vec<u8> {
        br#"{
            "buckets":[
                {"remainingFraction":0.75,"resetTime":"2026-08-20T12:00:00Z","tokenType":"REQUESTS","modelId":"gemini-3.1-pro-preview"},
                {"remainingFraction":1,"resetTime":"2026-08-20T12:00:00Z","tokenType":"REQUESTS","modelId":"gemini-3-flash-preview"}
            ]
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

    #[tokio::test]
    async fn fixture_proves_discovery_collection_caching_and_every_window() {
        let dir = TempDir::new();
        let detection = detection(&dir);
        let account_ids = detection.account_ids(DetectedProviderId::GeminiCli);
        assert_eq!(account_ids.len(), 1);
        let body = String::from_utf8(quota_body()).unwrap();
        for row in quota_snapshots(&body, NOW, &account_ids[0]).unwrap() {
            let ttl = crate::reader_registry::freshness_seconds(&row.provider, &row.meter, "desktop", &row.source);
            assert_eq!(row.expires_at, iso_from_epoch_ms(NOW + ttl * 1_000).unwrap());
        }
        let runtime = GeminiCliOauthRuntime::default();
        let transport = ScriptedTransport::new(vec![
            (200, load_body(), None),
            (200, quota_body(), None),
            (200, quota_body(), None),
        ]);
        let cache_writer = writer(&dir);

        let first = collect_account(
            &detection,
            &runtime,
            &transport,
            Arc::clone(&cache_writer),
            account_ids[0].clone(),
            NOW,
        )
        .await;
        assert!(matches!(first, GeminiCliOutcome::CacheCommitted { .. }));
        let duplicate = collect_account(
            &detection,
            &runtime,
            &transport,
            Arc::clone(&cache_writer),
            account_ids[0].clone(),
            NOW + 1_000,
        )
        .await;
        assert!(matches!(duplicate, GeminiCliOutcome::Cached { .. }));
        let due = collect_account(
            &detection,
            &runtime,
            &transport,
            Arc::clone(&cache_writer),
            account_ids[0].clone(),
            NOW + refresh_seconds() * 1_000,
        )
        .await;
        assert!(matches!(due, GeminiCliOutcome::CacheCommitted { .. }));

        assert_eq!(
            transport.urls(),
            vec![
                GEMINI_CLI_LOAD_URL.to_string(),
                GEMINI_CLI_QUOTA_URL.to_string(),
                GEMINI_CLI_QUOTA_URL.to_string(),
            ]
        );
        let bodies = transport.bodies();
        assert_eq!(bodies[0].as_deref(), Some(GEMINI_CLI_LOAD_BODY));
        assert!(bodies[1]
            .as_deref()
            .is_some_and(|body| body.contains("managed-project-123")));
        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).expect("cache");
        assert!(cache.contains("GEMINI_CLI"));
        assert!(cache.contains("GEMINI_3_1_PRO_PREVIEW"));
        assert!(cache.contains("GEMINI_3_FLASH_PREVIEW"));
        assert!(cache.contains("25.0"));
        assert!(cache.contains("0.0"));
        assert!(!cache.contains(TOKEN));
        let report = detection.report();
        let gemini = report
            .providers
            .iter()
            .find(|provider| provider.provider_id == DetectedProviderId::GeminiCli)
            .expect("Gemini row");
        assert_eq!(gemini.state, ProviderPresence::Present);
        assert_eq!(
            gemini.accounts[0].collection_state,
            DetectedCollectionState::Ready
        );
    }

    #[tokio::test]
    async fn retired_consumer_tier_skips_quota_and_records_unavailable_state() {
        for tier in ["free-tier", "g1-pro-tier", "g1-ultra-tier"] {
            let dir = TempDir::new();
            let body = format!(
                r#"{{"cloudaicompanionProject":"managed-project-123","currentTier":{{"id":"standard-tier"}},"paidTier":{{"id":"{tier}"}}}}"#
            );
            let transport = ScriptedTransport::new(vec![(200, body.into_bytes(), None)]);
            let account = format!("gemini-retired-{tier}");
            let outcome = collect_with_secret(
                &GeminiCliOauthRuntime::default(),
                &transport,
                writer(&dir),
                &account,
                &secret(tier),
                NOW,
            )
            .await;
            assert!(matches!(
                outcome,
                GeminiCliOutcome::Fallback {
                    reason: GeminiCliFailure::QuotaUnavailable,
                    ..
                }
            ));
            assert_eq!(transport.urls(), vec![GEMINI_CLI_LOAD_URL.to_string()]);
            let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).expect("cache");
            assert!(cache.contains("quota_unavailable"));
            assert!(!cache.contains(GEMINI_CLI_QUOTA_URL));
        }
    }

    #[tokio::test]
    async fn guarded_retirement_preserves_quota_unavailable_and_continues() {
        let dir = TempDir::new();
        let detection = detection(&dir);
        let account = detection
            .account_ids(DetectedProviderId::GeminiCli)
            .pop()
            .expect("Gemini account");
        let policy = RequestPolicy::at(Some(dir.path().to_path_buf()));
        let transport = ScriptedTransport::new(vec![
            (
                200,
                br#"{"cloudaicompanionProject":"managed-project-123","currentTier":{"id":"standard-tier"},"paidTier":{"id":"g1-pro-tier"}}"#.to_vec(),
                None,
            ),
        ]);
        let (outcome, abort_provider) = collect_account_guarded(
            &detection,
            &GeminiCliOauthRuntime::default(),
            &policy,
            &transport,
            writer(&dir),
            account,
            NOW,
        )
        .await;
        assert!(matches!(
            outcome,
            GeminiCliOutcome::Fallback {
                reason: GeminiCliFailure::QuotaUnavailable,
                ..
            }
        ));
        assert!(!abort_provider);
        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).expect("cache");
        assert!(cache.contains("quota_unavailable"));
        assert!(!cache.contains("access_denied"));
    }

    #[test]
    fn cadence_is_per_account_across_credential_revisions() {
        let runtime = GeminiCliOauthRuntime::default();
        assert!(runtime.begin("account-a", "revision-one", NOW).is_ok());
        assert!(runtime.begin("account-a", "revision-one", NOW + 1).is_err());
        assert!(runtime.begin("account-b", "revision-one", NOW + 1).is_ok());
        assert!(runtime.begin("account-a", "revision-two", NOW + 1).is_err());
    }

    #[tokio::test]
    async fn quota_drift_is_visible_and_never_becomes_zero() {
        let dir = TempDir::new();
        let detection = detection(&dir);
        let account_id = detection
            .account_ids(DetectedProviderId::GeminiCli)
            .into_iter()
            .next()
            .expect("Gemini account");
        let runtime = GeminiCliOauthRuntime::default();
        let transport = ScriptedTransport::new(vec![
            (200, load_body(), None),
            (200, br#"{"buckets":[]}"#.to_vec(), None),
        ]);
        let outcome = collect_account(
            &detection,
            &runtime,
            &transport,
            writer(&dir),
            account_id,
            NOW,
        )
        .await;
        assert!(matches!(
            outcome,
            GeminiCliOutcome::Fallback {
                reason: GeminiCliFailure::Drift,
                ..
            }
        ));
        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).expect("cache");
        assert!(cache.contains("suppressions"));
        assert!(cache.contains("drift"));
        assert!(!cache.contains("\"value\":0"));
        let report = detection.report();
        let gemini = report
            .providers
            .iter()
            .find(|provider| provider.provider_id == DetectedProviderId::GeminiCli)
            .expect("Gemini row");
        assert_eq!(
            gemini.accounts[0].collection_state,
            DetectedCollectionState::Fallback
        );
    }

    #[tokio::test]
    async fn provider_block_preserves_other_provider_rows() {
        let dir = TempDir::new();
        let cache_writer = writer(&dir);
        let other = Snapshot {
            provider: "CODEX".to_string(),
            meter: "PRIMARY".to_string(),
            value: 40.0,
            unit: "PERCENT".to_string(),
            window: SnapshotWindow {
                kind: "rolling".to_string(),
                duration_seconds: Some(18_000),
            },
            reset_at: Some("2026-08-19T15:00:00.000Z".to_string()),
            source: "internal_payload".to_string(),
            precision: "estimated".to_string(),
            observed_at: crate::native_snapshot::iso_from_epoch_ms(
                crate::connections::now_epoch_ms(),
            )
            .unwrap(),
            expires_at: crate::native_snapshot::iso_from_epoch_ms(
                crate::connections::now_epoch_ms() + 1_200_000,
            )
            .unwrap(),
            labels: ConnectorLabels {
                credential_origin: "official-local-tool".to_string(),
                data_interface_status: "internal-endpoint".to_string(),
                automation_risk: "high".to_string(),
                verification: "UNVERIFIED".to_string(),
                verification_evidence: None,
            },
            used_amount: None,
            limit_amount: None,
            currency: None,
            account_id: Some("codex-other-account".to_string()),
            account_label: None,
            writer: None,
            kind: None,
            availability: None,
            retry_at: None,
            provenance: None,
        };
        write_report(
            &cache_writer,
            "CODEX",
            Some("codex-other-account"),
            CacheReport::Success(vec![other]),
        )
        .expect("seed");
        let transport = ScriptedTransport::new(vec![(403, b"blocked".to_vec(), None)]);
        let outcome = collect_with_secret(
            &GeminiCliOauthRuntime::default(),
            &transport,
            Arc::clone(&cache_writer),
            "gemini-blocked-account",
            &secret("blocked"),
            NOW,
        )
        .await;
        assert!(matches!(
            outcome,
            GeminiCliOutcome::Fallback {
                reason: GeminiCliFailure::ProviderBlocked,
                ..
            }
        ));
        let cache = fs::read_to_string(dir.path().join(CACHE_FILE_NAME)).expect("cache");
        assert!(cache.contains("CODEX"));
        assert!(cache.contains("codex-other-account"));
        assert!(!cache.contains("gemini-blocked-account"));
    }

    #[tokio::test]
    async fn guarded_acquisitions_follow_shared_exponential_retry() {
        let dir = TempDir::new();
        let path = dir.path().join(".gemini/oauth_creds.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            r#"{"access_token":"synthetic-test-token","account_id":"synthetic-account"}"#,
        )
        .unwrap();
        let detection = DetectionStore::for_test_home(dir.path(), NOW);
        let account = detection
            .account_ids(DetectedProviderId::GeminiCli)
            .pop()
            .expect("synthetic account");
        let runtime = GeminiCliOauthRuntime::default();
        let transport = RecordingTransport::replying(429, Vec::new(), None);
        let mut at = NOW;
        for (index, seconds) in [60, 120, 240, 480, 900, 900].into_iter().enumerate() {
            // Reopen the policy to prove attempts survive a process restart.
            let policy = RequestPolicy::at(Some(dir.path().to_path_buf()));
            let (outcome, _) = collect_account_guarded(
                &detection,
                &runtime,
                &policy,
                &transport,
                writer(&dir),
                account.clone(),
                at,
            )
            .await;
            assert!(
                matches!(outcome, GeminiCliOutcome::Fallback { .. }),
                "{outcome:?}"
            );
            assert_eq!(transport.recorded_urls().len(), index + 1);
            let next = at + seconds * 1000;
            let (early, _) = collect_account_guarded(
                &detection,
                &runtime,
                &policy,
                &transport,
                writer(&dir),
                account.clone(),
                next - 1,
            )
            .await;
            assert!(
                matches!(early, GeminiCliOutcome::Cached { .. }),
                "{early:?}"
            );
            assert_eq!(transport.recorded_urls().len(), index + 1);
            at = next;
        }
    }

    #[test]
    fn cached_outcome_preserves_shared_failures() {
        let dir = TempDir::new();
        let policy = RequestPolicy::at(Some(dir.path().to_path_buf()));
        let account = "synthetic-account";
        let lease = policy
            .begin(DetectedProviderId::GeminiCli, account, NOW)
            .unwrap();
        policy.rate_limit_account(DetectedProviderId::GeminiCli, account, NOW, None);
        drop(lease);
        let at = NOW + 60_000;
        let _lease = policy
            .begin(DetectedProviderId::GeminiCli, account, at)
            .unwrap();
        complete_outcome(
            &policy,
            account,
            at,
            &GeminiCliOutcome::Cached {
                account_id: account.into(),
                retry_at: iso_from_epoch_ms(at + 1).unwrap(),
            },
        );
        policy.rate_limit_account(DetectedProviderId::GeminiCli, account, at, None);
        let document: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(
                dir.path()
                    .join(crate::request_policy::REQUEST_POLICY_FILE_NAME),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(document["providers"]["gemini_cli"]["attempts"][account], 2);
    }

    #[tokio::test]
    async fn both_gemini_hops_carry_service_retry_after() {
        for replies in [
            vec![(503, Vec::new(), Some(7_200))],
            vec![(200, load_body(), None), (503, Vec::new(), Some(7_200))],
        ] {
            let dir = TempDir::new();
            let transport = ScriptedTransport::new(replies);
            let outcome = collect_with_secret(
                &GeminiCliOauthRuntime::default(),
                &transport,
                writer(&dir),
                "gemini-service-account",
                &secret("service-backoff"),
                NOW,
            )
            .await;
            assert!(matches!(
                outcome,
                GeminiCliOutcome::Fallback {
                    reason: GeminiCliFailure::RateLimited,
                    retry_after_seconds: Some(7_200),
                    ..
                }
            ));
        }
    }
}
