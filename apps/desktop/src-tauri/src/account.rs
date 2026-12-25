use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use reqwest::header::{ACCEPT, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;
use url::Url;
use zeroize::Zeroizing;

use crate::credentials::{CredentialError, KeyringStore, SecretStore};
use crate::net::OPENLIMITER_USER_AGENT;

const ACCOUNT_CREDENTIAL_ID: &str = "openlimiter-account-session";
const SYNC_SETTING_CREDENTIAL_ID: &str = "openlimiter-sync-enabled";
const SYNC_CONSENT_FILE: &str = "sync-consent.json";
const CLI_CURSOR_FILE: &str = "openlimiter-sync-cursor.json";
const LEGACY_CLI_SESSION_FILE: &str = "openlimiter-session.json";
const SYNC_DEVICE_CREDENTIAL_ID: &str = "openlimiter-sync-device-id";
const SYNC_CURSOR_CREDENTIAL_ID: &str = "openlimiter-sync-cursor";
const CONFIGURED_PROVIDERS_CREDENTIAL_ID: &str = "openlimiter-configured-providers";
const LOOPBACK_CALLBACK: &str = "http://127.0.0.1:17391/auth/callback";
/// `LOOPBACK_CALLBACK`'s own path, the one address `oauth_request` ever
/// answers as a real callback. Named apart from the constant above so the two
/// cannot drift without the mismatch being visible at the call site.
const LOOPBACK_CALLBACK_PATH: &str = "/auth/callback";
/** The live page the browser is sent to once the loopback has the code. */
const SIGNED_IN_PAGE: &str = "https://openlimiter.com/app/desktop";
const MAX_RESPONSE_BYTES: usize = 131_072;
const MAX_REQUEST_BYTES: usize = 8_192;
const NETWORK_TIMEOUT_SECONDS: u64 = 15;
const OAUTH_TIMEOUT_SECONDS: u64 = 180;
const OAUTH_CONNECTION_TIMEOUT_SECONDS: u64 = 3;
const AUTH_DIAGNOSTICS_FILE: &str = "auth-diagnostics.log";
const AUTH_DIAGNOSTICS_LINES: usize = 50;
/// The Supabase Auth error codes a diagnostics line or a sentence may name.
/// Any other code is `other`, and no server text is ever kept at all.
const NAMED_AUTH_ERROR_CODES: [&str; 15] = [
    "flow_state_not_found",
    "flow_state_expired",
    "bad_code_verifier",
    "user_banned",
    "signup_disabled",
    "provider_disabled",
    "validation_failed",
    "otp_expired",
    "otp_disabled",
    "email_provider_disabled",
    "email_address_invalid",
    "email_address_not_authorized",
    "over_email_send_rate_limit",
    "over_request_rate_limit",
    "unexpected_failure",
];

/// The contract version the hosted sync surface accepts, and nothing else.
const SYNC_SCHEMA_VERSION: u8 = 2;

/// The largest envelope the hosted surface reads before refusing the request.
const SYNC_MAX_REQUEST_BYTES: usize = 131_072;

/// The most rows one envelope may carry, counting usage and spend together.
const SYNC_MAX_ROWS: usize = 128;

/// The shape of the cursor record kept beside the session.
const SYNC_CURSOR_VERSION: u8 = 1;

/// How long an upload in flight may still be retried as itself. The server
/// refuses an envelope observed more than twenty four hours ago, so this
/// stops an hour short of the refusal.
const SYNC_RESUME_WINDOW_HOURS: i64 = 23;

/// The longest entitlement token this window will put on the wire.
const MAX_ENTITLEMENT_BYTES: usize = 8_192;

/* Trimmed: a build variable saved with a trailing newline must not turn into
an invalid apikey header. */
fn configured_url() -> &'static str {
    option_env!("OPENLIMITER_SUPABASE_URL").unwrap_or("").trim()
}

fn configured_key() -> &'static str {
    option_env!("OPENLIMITER_SUPABASE_ANON_KEY").unwrap_or("").trim()
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AccountFailure {
    Unconfigured,
    InvalidInput,
    Authentication {
        #[serde(skip_serializing_if = "Option::is_none")]
        error_code: Option<&'static str>,
    },
    Network,
    Storage,
    LegacySession,
    OauthBusy,
    OauthTimeout,
    OauthRejected,
    OauthFlowExpired,
    LoginReplaced,
    UserBanned,
    SignupDisabled,
    /// The service has not switched this provider on. Answered before a
    /// browser tab is opened, so the window can say so in its own words.
    ProviderDisabled,
    /// The service has not switched email sign in on.
    EmailDisabled,
    /// The mail could not be sent, for its own limit or any other reason.
    EmailNotSent,
    /// Asked again too soon. The last email is still good, so the window keeps
    /// its code field and says how long to wait.
    EmailTooSoon {
        seconds: u32,
    },
    /// A wrong and an expired code get one answer from the service.
    CodeRefused,
    TooManyTries,
    /// The account already holds as many devices as it may. The upload was
    /// refused for that reason alone, so the window says which reason it was
    /// instead of showing a sync that quietly never happens.
    DeviceCapReached,
}

impl AccountFailure {
    pub(crate) fn authentication() -> Self {
        Self::Authentication { error_code: None }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredSession {
    version: u8,
    #[serde(default)]
    account_id: String,
    email: String,
    access_token: String,
    refresh_token: String,
    expires_at: i64,
}

#[derive(Debug, Deserialize)]
struct AuthUser {
    id: Option<String>,
    email: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AuthResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    user: Option<AuthUser>,
}

#[derive(Debug)]
struct AuthPostFailure {
    failure: AccountFailure,
    status: Option<u16>,
    error_code: Option<&'static str>,
    wait_seconds: Option<u32>,
}

impl AuthPostFailure {
    fn plain(failure: AccountFailure) -> Self {
        Self {
            failure,
            status: None,
            error_code: None,
            wait_seconds: None,
        }
    }
}

#[derive(Debug)]
struct SaveSessionFailure {
    failure: AccountFailure,
    refused_field: Option<&'static str>,
}

impl SaveSessionFailure {
    fn refused(field: &'static str) -> Self {
        Self {
            failure: AccountFailure::authentication(),
            refused_field: Some(field),
        }
    }

    fn plain(failure: AccountFailure) -> Self {
        Self {
            failure,
            refused_field: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EmailAddressInput {
    pub email: String,
}

/// No `Debug`: nothing may print the address or the code.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EmailCodeInput {
    pub email: String,
    pub code: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OauthAccountInput {
    pub provider: OauthProvider,
}

/// The sign in providers the service has switched on.
///
/// These are wire values, not labels. `azure` is what the authentication
/// service calls the Microsoft identity platform, and it is the string that
/// has to travel, while every surface a person reads says Microsoft. The two
/// disagreeing is not a mistake to tidy up: renaming the wire value would ask
/// the service for a provider it does not have.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OauthProvider {
    Google,
    Github,
    Azure,
}

impl OauthProvider {
    fn as_str(self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::Github => "github",
            Self::Azure => "azure",
        }
    }

    /// Extra authorization scopes this provider needs beyond the default.
    ///
    /// Microsoft returns no address unless one is asked for, and an account
    /// with no email is an account that cannot receive an alert or be
    /// recovered, so the scope is not optional.
    fn scopes(self) -> Option<&'static str> {
        match self {
            Self::Google | Self::Github => None,
            Self::Azure => Some("email"),
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub const ALL: [Self; 3] = [Self::Google, Self::Github, Self::Azure];
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    pub configured: bool,
    pub signed_in: bool,
    pub email: Option<String>,
    pub sync_enabled: bool,
    pub sync_unreadable: bool,
    pub legacy_sync_warning: bool,
    pub backend_reachable: bool,
}

fn now_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn valid_email(value: &str) -> bool {
    let trimmed = value.trim();
    trimmed.len() <= 320 && trimmed.contains('@') && !trimmed.chars().any(char::is_control)
}

/// The window turns what was typed or pasted into plain digits first.
fn valid_code(value: &str) -> bool {
    value.len() == 6 && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn configured() -> bool {
    Url::parse(configured_url())
        .ok()
        .is_some_and(|url| url.scheme() == "https" && url.path() == "/")
        && configured_key().starts_with("sb_publishable_")
}

/// Supabase's error code from an error body of either shape it sends,
/// `{"error_code": ...}` or `{"error": ...}`, as a named code or `other`.
/// Message text (`msg`, `error_description`) is never read here.
fn auth_error_code(body: &[u8]) -> Option<&'static str> {
    let value = serde_json::from_slice::<serde_json::Value>(body).ok()?;
    let code = ["error_code", "error"]
        .into_iter()
        .find_map(|key| value.get(key).and_then(serde_json::Value::as_str))?;
    Some(
        NAMED_AUTH_ERROR_CODES
            .into_iter()
            .find(|named| *named == code)
            .unwrap_or("other"),
    )
}

/// How long the service asks to wait, which it says in its sentence and
/// nowhere else ("... you can only request this after 42 seconds."). This is
/// the one place that sentence is read, and only its number leaves here.
fn wait_seconds(body: &[u8]) -> Option<u32> {
    let value = serde_json::from_slice::<serde_json::Value>(body).ok()?;
    let (_, rest) = value.get("msg")?.as_str()?.split_once(" after ")?;
    let (seconds, unit) = rest.split_once(' ')?;
    let seconds = seconds.parse::<u32>().ok()?;
    unit.starts_with("second").then(|| seconds.clamp(1, 3_600))
}

fn auth_failure_from_code(error_code: Option<&'static str>) -> AccountFailure {
    match error_code {
        Some("flow_state_not_found" | "flow_state_expired") => AccountFailure::OauthFlowExpired,
        Some("bad_code_verifier") => AccountFailure::OauthRejected,
        Some("user_banned") => AccountFailure::UserBanned,
        Some("signup_disabled") => AccountFailure::SignupDisabled,
        Some("other") | None => AccountFailure::authentication(),
        Some(error_code) => AccountFailure::Authentication {
            error_code: Some(error_code),
        },
    }
}

/// Why an email with a code did not go out. Whatever is not named here is the
/// mail itself failing, and the window points at the ways in that need none.
fn email_request_failure(mut error: AuthPostFailure) -> AuthPostFailure {
    error.failure = match (error.error_code, error.wait_seconds) {
        (_, Some(seconds)) => AccountFailure::EmailTooSoon { seconds },
        (Some("email_provider_disabled" | "otp_disabled"), _) => AccountFailure::EmailDisabled,
        (Some("validation_failed" | "email_address_invalid"), _) => AccountFailure::InvalidInput,
        (Some("over_request_rate_limit"), _) => AccountFailure::TooManyTries,
        _ if matches!(error.failure, AccountFailure::Authentication { .. }) => {
            AccountFailure::EmailNotSent
        }
        _ => error.failure,
    };
    error
}

/// Why a code did not sign anybody in.
fn email_code_failure(mut error: AuthPostFailure) -> AuthPostFailure {
    match (error.error_code, error.status) {
        (Some("otp_expired"), _) => error.failure = AccountFailure::CodeRefused,
        (Some("over_request_rate_limit"), _) | (_, Some(429)) => {
            error.failure = AccountFailure::TooManyTries
        }
        _ => {}
    }
    error
}

fn auth_diagnostic_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

/// One line per failed sign in step, made of fixed words only: the UTC time,
/// provider, stage, HTTP status, a named error code or `other`, and the field
/// `save_session` refused. Nothing the server or the person sent is written.
fn write_auth_diagnostic(
    directory: &Path,
    provider: &'static str,
    stage: &'static str,
    status: Option<u16>,
    error_code: Option<&'static str>,
    refused_field: Option<&'static str>,
) -> Result<(), ()> {
    crate::fsx::ensure_private_dir(directory).map_err(|_| ())?;
    let path = directory.join(AUTH_DIAGNOSTICS_FILE);
    let existing = match crate::fsx::bounded_read_result(&path, crate::fsx::MAX_STATE_FILE_BYTES) {
        Ok(text) => text,
        Err(crate::fsx::ReadFailure::Missing) => String::new(),
        Err(_) => return Err(()),
    };
    let timestamp = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|_| ())?;
    let mut entry = serde_json::json!({
        "time": timestamp,
        "provider": provider,
        "stage": stage,
    });
    let fields = entry.as_object_mut().ok_or(())?;
    if let Some(status) = status {
        fields.insert("http_status".to_string(), serde_json::json!(status));
    }
    if let Some(error_code) = error_code {
        fields.insert("error_code".to_string(), serde_json::json!(error_code));
    }
    if let Some(refused_field) = refused_field {
        fields.insert("refused_field".to_string(), serde_json::json!(refused_field));
    }
    let line = serde_json::to_string(&entry).map_err(|_| ())?;
    let mut lines = existing
        .lines()
        .rev()
        .take(AUTH_DIAGNOSTICS_LINES - 1)
        .collect::<Vec<_>>();
    lines.reverse();
    lines.push(&line);
    let contents = lines.join("\n") + "\n";
    crate::fsx::atomic_write(&path, &contents).map_err(|_| ())
}

fn record_auth_diagnostic(
    provider: &'static str,
    stage: &'static str,
    status: Option<u16>,
    error_code: Option<&'static str>,
    refused_field: Option<&'static str>,
) {
    let Some(directory) = crate::state::state_directory() else {
        return;
    };
    let Ok(_held) = auth_diagnostic_lock().lock() else {
        return;
    };
    let _ = write_auth_diagnostic(&directory, provider, stage, status, error_code, refused_field);
}

fn record_auth_post_failure(
    provider: &'static str,
    stage: &'static str,
    error: AuthPostFailure,
) -> AccountFailure {
    record_auth_diagnostic(provider, stage, error.status, error.error_code, None);
    error.failure
}

fn record_save_failure(
    provider: &'static str,
    stage: &'static str,
    error: SaveSessionFailure,
) -> AccountFailure {
    record_auth_diagnostic(provider, stage, None, None, error.refused_field);
    error.failure
}

fn record_plain_failure(
    provider: &'static str,
    stage: &'static str,
    failure: AccountFailure,
) -> AccountFailure {
    record_auth_diagnostic(provider, stage, None, None, None);
    failure
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SyncConsent {
    version: u8,
    enabled: bool,
    #[serde(default)]
    reset_desktop: bool,
}

fn read_consent(directory: &Path) -> Result<Option<SyncConsent>, AccountFailure> {
    match crate::fsx::bounded_read_result(&directory.join(SYNC_CONSENT_FILE), 1024) {
        Err(crate::fsx::ReadFailure::Missing) => Ok(None),
        Ok(text) => match serde_json::from_str::<SyncConsent>(&text) {
            Ok(choice) if choice.version == 1 => Ok(Some(choice)),
            _ => Err(AccountFailure::Storage),
        },
        Err(_) => Err(AccountFailure::Storage),
    }
}

pub(crate) fn discard_desktop_pending(store: &dyn SecretStore) -> Result<(), AccountFailure> {
    let raw = match store.read_secret(SYNC_CURSOR_CREDENTIAL_ID) {
        Err(CredentialError::NotFound) => return Ok(()),
        Err(CredentialError::Store) => return Err(AccountFailure::Storage),
        Ok(raw) => raw,
    };
    let cursor = match serde_json::from_str::<SyncCursor>(&raw) {
        Ok(cursor) if cursor.version == SYNC_CURSOR_VERSION && cursor.sequence < u64::MAX => cursor,
        _ => return store.delete_secret(SYNC_CURSOR_CREDENTIAL_ID).map_err(|_| AccountFailure::Storage),
    };
    let settled = cursor.settled(cursor.sequence);
    if cursor != settled {
        save_cursor(store, &settled)?;
    }
    Ok(())
}

// The terminal may be closed. Keep the accepted sequence for its next upload.
fn check_terminal_cursor(directory: &Path, discard_pending: bool, held: &crate::cli_config::ConfigLock) -> Result<(), AccountFailure> {
    let path = directory.join(CLI_CURSOR_FILE);
    match std::fs::symlink_metadata(&path) {
        Ok(info) if info.is_file() => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        _ => return Err(AccountFailure::Storage),
    }
    let text = match crate::fsx::bounded_read_result(&path, crate::fsx::MAX_STATE_FILE_BYTES) {
        Err(crate::fsx::ReadFailure::Missing) => return Ok(()),
        Err(crate::fsx::ReadFailure::TooLarge | crate::fsx::ReadFailure::InvalidText) => String::new(),
        Err(_) => return Err(AccountFailure::Storage),
        Ok(text) => text,
    };
    let mut cursor: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
    if cursor["version"] != 1 || !cursor["deviceId"].is_string()
        || !cursor["sequence"].as_u64().is_some_and(|value| value <= 9_007_199_254_740_991)
    {
        // A missing cursor starts at zero and adopts the server's sequence.
        if !held.owned() { return Err(AccountFailure::Storage); }
        return std::fs::remove_file(path).map_err(|_| AccountFailure::Storage);
    }
    if !discard_pending {
        return Ok(());
    }
    let fields = cursor.as_object_mut().ok_or(AccountFailure::Storage)?;
    fields.retain(|key, _| !matches!(key.as_str(),
        "pendingEventId" | "pendingSequence" | "pendingObservedAt" | "pendingDigest"));
    crate::fsx::atomic_write_guarded(&path, &cursor.to_string(), &|| held.owned()).map_err(|_| AccountFailure::Storage)
}

// Older terminals read this name without checking consent. Remove the entry
// itself, without reading the credentials or following a link.
fn retire_legacy_session(directory: &Path) -> Result<(), AccountFailure> {
    crate::fsx::reject_symlink(directory).map_err(|_| AccountFailure::LegacySession)?;
    match std::fs::remove_file(directory.join(LEGACY_CLI_SESSION_FILE)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(AccountFailure::LegacySession),
    }
}

// Only a missing file can inherit a keyring value. A failed migration leaves
// an explicit unknown choice, so even a terminal without a keyring stops.
fn sync_choice(store: &dyn SecretStore, requested: Option<bool>) -> Result<bool, AccountFailure> {
    let directory = crate::state::state_directory().ok_or(AccountFailure::Storage)?;
    if requested.is_none() {
        if let Some(choice) = read_consent(&directory)? {
            if !choice.reset_desktop {
                if !choice.enabled {
                    retire_legacy_session(&directory)?;
                }
                return Ok(choice.enabled);
            }
        }
    }
    crate::cli_config::with_lock(&directory, |held| {
        let previous = read_consent(&directory);
        let (enabled, reset) = if let Some(enabled) = requested {
            let reset = !enabled || !matches!(previous, Ok(Some(SyncConsent {
                enabled: true, reset_desktop: false, ..
            })));
            (Some(enabled), reset)
        } else {
            match previous? {
                Some(choice) if !choice.reset_desktop => {
                    if !choice.enabled {
                        retire_legacy_session(&directory)?;
                    }
                    return Ok(choice.enabled);
                }
                Some(choice) => (Some(choice.enabled), true),
                None => {
                    let legacy = match store.read_secret(SYNC_SETTING_CREDENTIAL_ID) {
                        Err(CredentialError::NotFound) => Some(true),
                        Ok(value) if value.as_str() == "true" => Some(true),
                        Ok(value) if value.as_str() == "false" => Some(false),
                        _ => None,
                    };
                    (legacy, legacy == Some(false))
                }
            }
        };
        let write = |pending: bool| {
            if !held.owned() {
                return Err(AccountFailure::Storage);
            }
            let value = serde_json::json!({"version":1, "enabled":enabled, "resetDesktop":pending});
            crate::fsx::atomic_write_guarded(&directory.join(SYNC_CONSENT_FILE), &value.to_string(), &|| held.owned())
                .map_err(|_| AccountFailure::Storage)
        };
        // Block both writers before cleanup. A terminal that already turned
        // sync on again may have a new pending event of its own.
        if enabled == Some(true) && requested.is_some() {
            check_terminal_cursor(&directory, reset, held)?;
        }
        write(reset)?;
        let enabled = enabled.ok_or(AccountFailure::Storage)?;
        let retired = if enabled { Ok(()) } else { retire_legacy_session(&directory) };
        // The only copy 2.1.14 reads. Until it is written the reset stays
        // open, so the next pass writes it again.
        let copied = store.store_secret(SYNC_SETTING_CREDENTIAL_ID, if enabled { "true" } else { "false" }).is_ok();
        if !enabled {
            retired.and(check_terminal_cursor(&directory, true, held))?;
        }
        if reset && copied && discard_desktop_pending(store).is_ok() {
            write(false)?;
        }
        Ok(enabled)
    }).map_err(|_| AccountFailure::Storage)?
}

/// A settled choice and its 2.1.14 copy always agree, whoever made it. When
/// they do not, the person went back to that version and changed it there:
/// then sync is off until they say otherwise here. False means that a locked
/// store hid the copy, so the question is still open.
pub(crate) fn migrate_sync_settings(store: &dyn SecretStore) -> bool {
    let settled = crate::state::state_directory()
        .and_then(|directory| read_consent(&directory).ok().flatten())
        .filter(|choice| !choice.reset_desktop);
    let copy = store.read_secret(SYNC_SETTING_CREDENTIAL_ID);
    let changed = settled.is_some_and(|choice| {
        let other = if choice.enabled { "false" } else { "true" };
        copy.as_ref().is_ok_and(|copy| copy.as_str() == other)
    });
    let _ = sync_choice(store, changed.then_some(false));
    !matches!(copy, Err(CredentialError::Store))
}

/// Once per start, and before anything is sent or shown: the window can ask
/// for an upload while the work at start still runs.
pub(crate) fn settle_sync_choice(store: &dyn SecretStore) {
    static SETTLED: std::sync::Mutex<bool> = std::sync::Mutex::new(false);
    let mut settled = SETTLED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if !*settled {
        *settled = migrate_sync_settings(store);
    }
}

fn normalize_configured_providers(values: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .map(|value| value.to_ascii_uppercase().replace('-', "_"))
        .filter(|value| {
            let registered = crate::reader_registry::ProviderId::SYNC_ELIGIBLE
                .iter()
                .any(|provider| provider.code() == value);
            (registered || matches!(value.as_str(), "CLAUDE" | "GEMINI_CLI"))
                && seen.insert(value.clone())
        })
        .collect()
}

fn save_configured_providers(
    store: &dyn SecretStore,
    values: Vec<String>,
) -> Result<(), AccountFailure> {
    let directory = crate::state::state_directory().ok_or(AccountFailure::Storage)?;
    let providers = normalize_configured_providers(values);
    let encoded = serde_json::to_string(&providers).map_err(|_| AccountFailure::Storage)?;
    crate::cli_config::with_lock(&directory, |held| {
        if !held.owned() {
            return Err(AccountFailure::Storage);
        }
        store
            .store_secret(CONFIGURED_PROVIDERS_CREDENTIAL_ID, &encoded)
            .map_err(|_| AccountFailure::Storage)
    }).map_err(|_| AccountFailure::Storage)?
}

fn configured_providers_from(store: &dyn SecretStore) -> Option<HashSet<String>> {
    let directory = crate::state::state_directory()?;
    let text = store.read_secret(CONFIGURED_PROVIDERS_CREDENTIAL_ID).ok()?;
    let values = serde_json::from_str(&text).ok()?;
    let mut providers: HashSet<_> = normalize_configured_providers(values).into_iter().collect();
    let switches = crate::provider_switches::ProviderSwitches::at(Some(directory));
    for provider in switches.disabled() {
        providers.remove(&provider.slug().to_uppercase().replace('-', "_"));
    }
    Some(providers)
}

fn jwt_subject(access_token: &str) -> Option<String> {
    let payload = access_token.split('.').nth(1)?;
    if payload.len() > 16_384 {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    value
        .get("sub")
        .and_then(serde_json::Value::as_str)
        .filter(|value| uuid::Uuid::parse_str(value).is_ok())
        .map(str::to_string)
}

pub(crate) fn is_valid_account_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn stored_session(store: &dyn SecretStore) -> Result<StoredSession, AccountFailure> {
    let raw = store
        .read_secret(ACCOUNT_CREDENTIAL_ID)
        .map_err(|error| match error {
            CredentialError::NotFound => AccountFailure::authentication(),
            CredentialError::Store => AccountFailure::Storage,
        })?;
    let mut session: StoredSession =
        serde_json::from_str(&raw).map_err(|_| AccountFailure::Storage)?;
    if session.account_id.is_empty() {
        session.account_id = jwt_subject(&session.access_token).ok_or(AccountFailure::Storage)?;
        session.version = 2;
        /* The migration only rewrites a record that is already valid, so a
        credential store that refuses the write must not cost the person their
        session. The session in hand is used as it is, the stored record is
        left exactly as it was, and the rewrite is tried again on the next
        read. Failing here signed people out over a transient keyring fault. */
        let _ = persist_session(store, &session);
    }
    if session.version != 2
        || !is_valid_account_id(&session.account_id)
        || !valid_email(&session.email)
        || session.access_token.len() < 20
        || session.access_token.len() > 32_768
        || session.refresh_token.len() < 12
        || session.refresh_token.len() > 32_768
    {
        return Err(AccountFailure::Storage);
    }
    Ok(session)
}

fn persist_session(store: &dyn SecretStore, session: &StoredSession) -> Result<(), AccountFailure> {
    let encoded =
        Zeroizing::new(serde_json::to_string(session).map_err(|_| AccountFailure::Storage)?);
    store
        .store_secret(ACCOUNT_CREDENTIAL_ID, &encoded)
        .map_err(|_| AccountFailure::Storage)
}

fn save_session(
    store: &dyn SecretStore,
    response: AuthResponse,
    previous: Option<&StoredSession>,
) -> Result<StoredSession, SaveSessionFailure> {
    let access_token = response
        .access_token
        .ok_or_else(|| SaveSessionFailure::refused("access_token"))?;
    let refresh_token = response
        .refresh_token
        .or_else(|| previous.map(|value| value.refresh_token.clone()))
        .ok_or_else(|| SaveSessionFailure::refused("refresh_token"))?;
    let account_id = response
        .user
        .as_ref()
        .and_then(|user| user.id.clone())
        .or_else(|| jwt_subject(&access_token))
        .or_else(|| previous.map(|value| value.account_id.clone()))
        .filter(|value| uuid::Uuid::parse_str(value).is_ok())
        .ok_or_else(|| SaveSessionFailure::refused("account_id"))?;
    let email = response
        .user
        .and_then(|user| user.email)
        .or_else(|| previous.map(|value| value.email.clone()))
        .filter(|value| valid_email(value))
        .ok_or_else(|| SaveSessionFailure::refused("email"))?;
    if access_token.len() < 20
        || access_token.len() > 32_768
        || refresh_token.len() < 12
        || refresh_token.len() > 32_768
    {
        return Err(SaveSessionFailure::refused("token_length"));
    }
    let session = StoredSession {
        version: 2,
        account_id,
        email,
        access_token,
        refresh_token,
        expires_at: now_seconds() + response.expires_in.unwrap_or(3_600).clamp(60, 86_400),
    };
    if previous.is_some_and(|value| value.account_id != session.account_id) {
        crate::pro::clear_local_authorization(store)
            .map_err(|_| SaveSessionFailure::plain(AccountFailure::Storage))?;
    }
    persist_session(store, &session).map_err(SaveSessionFailure::plain)?;
    Ok(session)
}

fn client() -> Result<reqwest::Client, AccountFailure> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(NETWORK_TIMEOUT_SECONDS))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(OPENLIMITER_USER_AGENT)
        .build()
        .map_err(|_| AccountFailure::Network)
}

async fn auth_post(path: &str, body: serde_json::Value) -> Result<AuthResponse, AuthPostFailure> {
    if !configured() {
        return Err(AuthPostFailure::plain(AccountFailure::Unconfigured));
    }
    auth_post_to(configured_url(), path, body).await
}

async fn auth_post_to(
    base: &str,
    path: &str,
    body: serde_json::Value,
) -> Result<AuthResponse, AuthPostFailure> {
    let endpoint = format!("{}{}", base.trim_end_matches('/'), path);
    let payload = serde_json::to_vec(&body)
        .map_err(|_| AuthPostFailure::plain(AccountFailure::InvalidInput))?;
    let mut response = client()
        .map_err(AuthPostFailure::plain)?
        .post(endpoint)
        .header("apikey", configured_key())
        .header(ACCEPT, "application/json")
        .header(CONTENT_TYPE, "application/json")
        .body(payload)
        .send()
        .await
        .map_err(|_| AuthPostFailure::plain(AccountFailure::Network))?;
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| AuthPostFailure {
            status: Some(status.as_u16()),
            ..AuthPostFailure::plain(AccountFailure::Network)
        })?
    {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(AuthPostFailure {
                status: Some(status.as_u16()),
                ..AuthPostFailure::plain(AccountFailure::authentication())
            });
        }
        bytes.extend_from_slice(&chunk);
    }
    if !status.is_success() {
        let error_code = auth_error_code(&bytes);
        return Err(AuthPostFailure {
            failure: auth_failure_from_code(error_code),
            status: Some(status.as_u16()),
            error_code,
            wait_seconds: wait_seconds(&bytes).filter(|_| status.as_u16() == 429),
        });
    }
    serde_json::from_slice(&bytes).map_err(|_| AuthPostFailure {
        status: Some(status.as_u16()),
        ..AuthPostFailure::plain(AccountFailure::authentication())
    })
}

async fn refresh_session(session: &StoredSession) -> Result<AuthResponse, AuthPostFailure> {
    auth_post(
        "/auth/v1/token?grant_type=refresh_token",
        serde_json::json!({ "refresh_token": session.refresh_token }),
    )
    .await
}

// A browser link and the right to save a session belong to the same attempt.
#[derive(Default)]
struct LoginState {
    generation: u64,
    authorize: Option<String>,
}

static SESSION: tokio::sync::Mutex<LoginState> =
    tokio::sync::Mutex::const_new(LoginState { generation: 0, authorize: None });

impl LoginState {
    fn advance(&mut self) -> u64 {
        self.authorize = None;
        self.generation += 1;
        self.generation
    }

    fn set_link(&mut self, attempt: u64, url: Option<String>) -> Result<(), AccountFailure> {
        self.ensure_current(attempt)?;
        self.authorize = url;
        Ok(())
    }

    fn ensure_current(&self, attempt: u64) -> Result<(), AccountFailure> {
        if self.generation != attempt {
            return Err(AccountFailure::LoginReplaced);
        }
        Ok(())
    }
}

async fn save_login(
    session: &tokio::sync::Mutex<LoginState>,
    attempt: u64,
    store: &dyn SecretStore,
    provider: &'static str,
    response: Result<AuthResponse, AccountFailure>,
) -> Result<AccountStatus, AccountFailure> {
    let held = session.lock().await;
    held.ensure_current(attempt)?;
    let response = response?;
    let previous = stored_session(store).ok();
    save_session(store, response, previous.as_ref())
        .map_err(|error| record_save_failure(provider, "save", error))?;
    Ok(status_for(store, true))
}

pub(crate) async fn current_access_token(
    store: &dyn SecretStore,
) -> Result<Zeroizing<String>, AccountFailure> {
    let _held = SESSION.lock().await;
    let mut session = stored_session(store)?;
    if session.expires_at <= now_seconds() + 120 {
        let response = refresh_session(&session)
            .await
            .map_err(|error| record_auth_post_failure("account", "refresh", error))?;
        session = save_session(store, response, Some(&session))
            .map_err(|error| record_save_failure("account", "refresh", error))?;
    }
    Ok(Zeroizing::new(session.access_token))
}

pub(crate) fn active_account_id(store: &dyn SecretStore) -> Result<String, AccountFailure> {
    stored_session(store).map(|session| session.account_id)
}

/// One usage row, named exactly as the hosted contract names it.
///
/// `meter` is the window's own code (`FIVE_HOUR`, `SEVEN_DAY_FABLE`), because
/// the current row on the server is unique per account, provider and meter: a
/// model scoped window that shared a meter with the plain weekly one would
/// overwrite it, and a person paying for Claude would see one bar where they
/// have three. `window_id` names the same window in the shape the web hub
/// reads back, so a row survives the round trip under the name it left with.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct UsageSample {
    pub account_id: String,
    pub provider: String,
    pub meter: String,
    pub window_id: String,
    pub usage_percent: Option<f64>,
    pub reset_at: Option<String>,
    pub observed_at: String,
    pub stale: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amount: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
}

/// The forecast the spend meter derived, or nothing at all. Every field is
/// bounded by the server, so nothing free form travels inside it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct ForecastInput {
    pub first_observed_at: String,
    pub last_observed_at: String,
    pub sample_count: u32,
    pub burn_usd_per_day: f64,
}

/// One API spend row. The hosted contract compares this key set exactly, so
/// every field is present on every row, including the ones that are null.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct ApiSpendSample {
    pub source_id: String,
    pub account_id: String,
    pub provider: String,
    pub key_label: String,
    pub month: String,
    pub spend_usd: f64,
    pub budget_usd: Option<f64>,
    pub source_period: [String; 2],
    pub currency_source: String,
    pub raw_unit_scale: f64,
    pub forecast_date: Option<String>,
    pub forecast_input: Option<ForecastInput>,
    pub period_complete: bool,
}

/// The whole upload: nine keys, no more and no fewer.
///
/// The server compares the key set exactly, so an extra field is not ignored,
/// it is a rejected upload. `api_balance_observations` is the one key the
/// contract allows to be absent, and it is absent here rather than null,
/// because a null is a present key and would fail the same comparison.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct SyncEnvelope {
    pub event_id: String,
    pub device_id: String,
    pub previous_sequence: u64,
    pub sequence: u64,
    pub observed_at: String,
    pub client_version: String,
    pub schema_version: u8,
    pub usage_samples: Vec<UsageSample>,
    pub api_spend_samples: Vec<ApiSpendSample>,
}

/// Everything about one upload that is not a reading.
pub(crate) struct EnvelopeIdentity<'a> {
    pub device_id: &'a str,
    pub event_id: &'a str,
    pub previous_sequence: u64,
    pub observed_at: &'a str,
    pub client_version: &'a str,
}

/// What this build calls itself on the wire. One string, from the crate.
pub(crate) fn client_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

fn instant(value: &str) -> Option<time::OffsetDateTime> {
    if value.len() > 64 {
        return None;
    }
    time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339).ok()
}

fn now_rfc3339() -> Result<String, AccountFailure> {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|_| AccountFailure::Storage)
}

/// One envelope from one set of readings.
///
/// A reading observed after the envelope itself is refused by the server, and
/// a clock that stepped backwards between the cache write and this call is the
/// ordinary way that happens, so a row later than the envelope is pulled back
/// to it rather than dropped.
pub(crate) fn build_envelope(
    identity: EnvelopeIdentity<'_>,
    usage_samples: Vec<UsageSample>,
    api_spend_samples: Vec<ApiSpendSample>,
) -> SyncEnvelope {
    let ceiling = instant(identity.observed_at);
    let usage_samples = usage_samples
        .into_iter()
        .map(|mut row| {
            let later = match (instant(&row.observed_at), ceiling) {
                (Some(observed), Some(limit)) => observed > limit,
                _ => true,
            };
            if later {
                row.observed_at = identity.observed_at.to_string();
            }
            row
        })
        .collect();
    SyncEnvelope {
        event_id: identity.event_id.to_string(),
        device_id: identity.device_id.to_string(),
        previous_sequence: identity.previous_sequence,
        sequence: identity.previous_sequence + 1,
        observed_at: identity.observed_at.to_string(),
        client_version: identity.client_version.to_string(),
        schema_version: SYNC_SCHEMA_VERSION,
        usage_samples,
        api_spend_samples,
    }
}

/// What this device has had accepted, and what it has in flight.
///
/// The record names the device it belongs to, which is what makes a device
/// identifier change safe: a cursor written under another identifier is not
/// inherited, it is replaced by a fresh one at zero, so the server's own
/// cursor for the new device and this one start from the same place.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct SyncCursor {
    version: u8,
    device_id: String,
    sequence: u64,
    #[serde(default)]
    pending_event_id: Option<String>,
    #[serde(default)]
    pending_sequence: Option<u64>,
    #[serde(default)]
    pending_observed_at: Option<String>,
    #[serde(default)]
    pending_digest: Option<String>,
}

impl SyncCursor {
    fn new(device_id: &str) -> Self {
        Self {
            version: SYNC_CURSOR_VERSION,
            device_id: device_id.to_string(),
            sequence: 0,
            pending_event_id: None,
            pending_sequence: None,
            pending_observed_at: None,
            pending_digest: None,
        }
    }

    fn awaiting(&self, envelope: &SyncEnvelope) -> Self {
        Self {
            pending_event_id: Some(envelope.event_id.clone()),
            pending_sequence: Some(envelope.sequence),
            pending_observed_at: Some(envelope.observed_at.clone()),
            pending_digest: Some(envelope_digest(envelope)),
            ..self.clone()
        }
    }

    fn settled(&self, sequence: u64) -> Self {
        Self {
            sequence,
            pending_event_id: None,
            pending_sequence: None,
            pending_observed_at: None,
            pending_digest: None,
            ..self.clone()
        }
    }
}

/// What this device thinks it sent, so it can tell whether the upload in
/// flight and the upload it would build now are the same upload.
fn envelope_digest(envelope: &SyncEnvelope) -> String {
    let bytes = serde_json::to_vec(envelope).unwrap_or_default();
    Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The upload still in flight, when nothing has changed since it was built.
///
/// An upload whose reply never came may or may not have landed, so the retry
/// has to be the same upload: the same event identifier, the same sequence
/// and the same bytes, which is what the server deduplicates on. It keys an
/// event by its own digest and refuses the same identifier carrying anything
/// else, so a cycle whose readings have moved on cannot reuse the identifier
/// and mints a new one instead, leaving the cursor answer to close the gap.
fn resumable_upload(
    cursor: &SyncCursor,
    usage_samples: &[UsageSample],
    api_spend_samples: &[ApiSpendSample],
    client_version: &str,
    now: time::OffsetDateTime,
) -> Option<SyncEnvelope> {
    let event_id = cursor.pending_event_id.as_deref()?;
    let observed_at = cursor.pending_observed_at.as_deref()?;
    let digest = cursor.pending_digest.as_deref()?;
    if cursor.pending_sequence? != cursor.sequence + 1 {
        return None;
    }
    /* The server refuses an envelope observed more than a day ago, so an
    upload older than that is abandoned rather than sent to be rejected. */
    if now - instant(observed_at)? >= time::Duration::hours(SYNC_RESUME_WINDOW_HOURS) {
        return None;
    }
    let envelope = build_envelope(
        EnvelopeIdentity {
            device_id: &cursor.device_id,
            event_id,
            previous_sequence: cursor.sequence,
            observed_at,
            client_version,
        },
        usage_samples.to_vec(),
        api_spend_samples.to_vec(),
    );
    (envelope_digest(&envelope) == digest).then_some(envelope)
}

/// Whether the dollar totals may travel with this upload.
///
/// Free accounts sync current figures, spend included, and the surface takes
/// them with the account bearer alone. An entitled device is held to the
/// feature list its token carries: an upload that names a feature the account
/// does not hold is refused whole, which would take the percentages down with
/// it, so the totals are left out rather than risking the rest.
fn spend_samples_allowed(entitled: bool, api_spend_sync_enabled: bool) -> bool {
    !entitled || api_spend_sync_enabled
}

/// What the hosted surface answered, in the only five shapes it answers in.
#[derive(Clone, Copy, Debug, PartialEq)]
enum SyncOutcome {
    /// Stored. The sequence is the one the server now holds.
    Accepted(u64),
    /// Refused for pace. The event identifier is spent; the cursor is not.
    RateLimited,
    /// The server's cursor is elsewhere. Its number is the truth.
    Reconcile(u64),
    /// A conflict the server did not put a number on: nothing to adopt.
    Conflict,
    /// The account already holds as many devices as it may.
    DeviceCapReached,
    /// Anything else, including a refusal this device cannot answer.
    Unavailable,
}

fn sync_outcome(status: u16, body: &serde_json::Value, sent_sequence: u64) -> SyncOutcome {
    let error = body.get("error").and_then(serde_json::Value::as_str);
    if error == Some("rate_limited") {
        return SyncOutcome::RateLimited;
    }
    match status {
        200 if body.get("accepted").and_then(serde_json::Value::as_bool) == Some(true) => {
            SyncOutcome::Accepted(
                body.get("sequence")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(sent_sequence),
            )
        }
        409 if error == Some("device cap reached") => SyncOutcome::DeviceCapReached,
        409 => match body
            .get("current_sequence")
            .and_then(serde_json::Value::as_u64)
        {
            Some(sequence) => SyncOutcome::Reconcile(sequence),
            None => SyncOutcome::Conflict,
        },
        _ => SyncOutcome::Unavailable,
    }
}

/// Whether an accepted upload left any row on the server. An acceptance also
/// ends an upload whose rows were all left out, and `skipped` then says why.
/// A count the answer does not have is an older server, which kept every row.
fn kept_rows(body: &serde_json::Value) -> bool {
    ["usage_rows", "api_spend_rows"]
        .iter()
        .any(|part| body.get(part).and_then(serde_json::Value::as_u64) != Some(0))
}

/// Where the cursor stands after one answer.
///
/// Only an acceptance advances it, and only an answer that reached us clears
/// what is in flight: a request that never got a reply keeps its event
/// identifier and its sequence, so the retry is the same upload rather than a
/// second one.
fn cursor_after(cursor: &SyncCursor, outcome: SyncOutcome) -> SyncCursor {
    match outcome {
        SyncOutcome::Accepted(sequence) => cursor.settled(sequence),
        SyncOutcome::Reconcile(sequence) => cursor.settled(sequence),
        SyncOutcome::RateLimited | SyncOutcome::Conflict | SyncOutcome::DeviceCapReached => {
            cursor.settled(cursor.sequence)
        }
        SyncOutcome::Unavailable => cursor.clone(),
    }
}

fn is_sync_device_id(value: &str) -> bool {
    value.len() == 36
        && value.chars().all(|character| {
            character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
        })
        && uuid::Uuid::parse_str(value).is_ok()
}

/// The identifier this device syncs under when it has no account device of
/// its own yet.
///
/// Version 2 of the contract takes a UUID and nothing else. The identifier
/// this window used to mint was `device_` and thirty two hex characters, which
/// no version of that column ever accepted, so an install carrying one is
/// migrated once, here. The old identifier is retired rather than translated:
/// it is overwritten, never sent again, and the cursor record above starts the
/// new identifier at zero.
fn local_sync_device_id(store: &dyn SecretStore) -> Result<String, AccountFailure> {
    match store.read_secret(SYNC_DEVICE_CREDENTIAL_ID) {
        Ok(value) if is_sync_device_id(&value) => Ok(value.to_string()),
        Ok(_) | Err(CredentialError::NotFound) => {
            let value = uuid::Uuid::new_v4().to_string();
            store
                .store_secret(SYNC_DEVICE_CREDENTIAL_ID, &value)
                .map_err(|_| AccountFailure::Storage)?;
            Ok(value)
        }
        Err(CredentialError::Store) => Err(AccountFailure::Storage),
    }
}

/// Who this device is inside the account, and whether it may say it is
/// entitled.
///
/// The account already knows this machine by a UUID once it has paired, and
/// the hosted surface checks that the entitlement token names the same device
/// as the envelope. So the paired identifier is the sync identifier, and the
/// entitlement header goes on only when a token is actually held. A free
/// account syncs its current percentages with the account bearer alone.
async fn sync_identity(
    store: &dyn SecretStore,
) -> Result<(String, Option<String>), AccountFailure> {
    match crate::pro::desktop_device_id(store) {
        Ok(device_id) if is_sync_device_id(&device_id) => {
            let known = store
                .read_secret(SYNC_DEVICE_CREDENTIAL_ID)
                .map(|value| value.as_str() == device_id);
            if known != Ok(true) {
                store
                    .store_secret(SYNC_DEVICE_CREDENTIAL_ID, &device_id)
                    .map_err(|_| AccountFailure::Storage)?;
            }
            let entitlement = crate::pro::current_device_token(store)
                .await
                .ok()
                .filter(|token| valid_sync_token(token));
            Ok((device_id, entitlement))
        }
        _ => Ok((local_sync_device_id(store)?, None)),
    }
}

fn valid_sync_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= MAX_ENTITLEMENT_BYTES
        && token.chars().all(|character| character.is_ascii_graphic())
}

fn load_cursor(store: &dyn SecretStore, device_id: &str) -> SyncCursor {
    store
        .read_secret(SYNC_CURSOR_CREDENTIAL_ID)
        .ok()
        .and_then(|raw| serde_json::from_str::<SyncCursor>(&raw).ok())
        .filter(|cursor| cursor.version == SYNC_CURSOR_VERSION && cursor.device_id == device_id)
        .unwrap_or_else(|| SyncCursor::new(device_id))
}

fn save_cursor(store: &dyn SecretStore, cursor: &SyncCursor) -> Result<(), AccountFailure> {
    let encoded = serde_json::to_string(cursor).map_err(|_| AccountFailure::Storage)?;
    store
        .store_secret(SYNC_CURSOR_CREDENTIAL_ID, &encoded)
        .map_err(|_| AccountFailure::Storage)
}

/// The rows this device would upload, from the cache document it already
/// writes for the tray and the terminal.
///
/// Nothing is invented here. A reading that fails a bound is dropped rather
/// than repaired, and the highest reading of a window wins when two readers
/// saw the same window, because a percentage that went down inside a window
/// is a reader that lost track rather than usage that was returned.
fn usage_samples_from_cache(
    document: &serde_json::Value,
    configured_providers: &HashSet<String>,
    envelope_observed_at: &str,
    now: time::OffsetDateTime,
) -> Result<Vec<UsageSample>, AccountFailure> {
    let snapshots = document
        .get("snapshots")
        .and_then(serde_json::Value::as_array)
        .ok_or(AccountFailure::Storage)?;
    if snapshots.len() > 512 {
        return Err(AccountFailure::Storage);
    }
    let valid_code = |value: &str, max: usize| {
        (2..=max).contains(&value.len())
            && value.chars().all(|character| {
                character.is_ascii_uppercase() || character.is_ascii_digit() || character == '_'
            })
    };
    let valid_account = |value: &str| {
        !value.is_empty()
            && value.len() <= 64
            && value.chars().enumerate().all(|(index, character)| {
                character.is_ascii_lowercase()
                    || character.is_ascii_digit()
                    || (index > 0 && character == '-')
            })
    };
    let mut selected: HashMap<(String, String, String), UsageSample> = HashMap::new();
    for snapshot in snapshots {
        let Some(provider) = snapshot.get("provider").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let Some(window) = snapshot.get("meter").and_then(serde_json::Value::as_str) else {
            continue;
        };
        if provider == "OPENROUTER" && window == "CREDITS" {
            continue;
        }
        if provider == "CLAUDE" && window.starts_with("SEVEN_DAY") {
            let family = ["FABLE", "OPUS", "SONNET", "HAIKU"]
                .iter()
                .any(|name| {
                    window
                        .strip_prefix(&format!("SEVEN_DAY_{name}"))
                        .is_some_and(|suffix| suffix.is_empty() || suffix.starts_with('_'))
                });
            let fixed = window == "SEVEN_DAY" || window == "SEVEN_DAY_OAUTH_APPS";
            let payload = snapshot
                .get("provenance")
                .and_then(|value| value.get("sourceKind"))
                .and_then(serde_json::Value::as_str)
                == Some("statusline_payload");
            let duration = snapshot
                .get("window")
                .and_then(|value| value.get("durationSeconds"))
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(604_800);
            if (!family && !fixed) || payload || duration != 604_800 {
                continue;
            }
        }
        // A balance without a total is money only where the tool states a currency.
        let login_unit = crate::reader_registry::login_meter_unit(provider, window);
        let stated_balance = matches!(login_unit, Some("currency" | "credits_or_currency"))
            && snapshot.get("kind").and_then(serde_json::Value::as_str)
            == Some("money_balance")
            && snapshot.get("unit").and_then(serde_json::Value::as_str) == Some("CREDITS")
            && snapshot.get("usedAmount").is_none_or(serde_json::Value::is_null)
            && snapshot.get("limitAmount").is_none_or(serde_json::Value::is_null);
        if crate::reader_registry::login_tool_name(provider).is_some() {
            let observed = snapshot.get("observedAt").and_then(serde_json::Value::as_str).and_then(instant);
            if (!stated_balance && login_unit != Some("percent_used"))
                || observed.is_none() || observed > instant(envelope_observed_at)
            {
                continue;
            }
        }
        let account_balance =
            (provider == "OPENROUTER" && window == "ACCOUNT_BALANCE") || stated_balance;
        if !account_balance
            && snapshot.get("unit").and_then(serde_json::Value::as_str) != Some("PERCENT")
        {
            continue;
        }
        if snapshot.get("kind").and_then(serde_json::Value::as_str) == Some("runtime_info") {
            continue;
        }
        // A row carrying availability could not be read, so it is never a number.
        if snapshot.get("availability").is_some_and(|value| !value.is_null()) {
            continue;
        }
        if !configured_providers.contains(provider) {
            continue;
        }
        /* Absent is "default", the ordinary single account case; the web app
        hides it once the same provider has an identified account. */
        let account_id = snapshot
            .get("accountId")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("default");
        let usage_percent = (!account_balance)
            .then(|| snapshot.get("value").and_then(serde_json::Value::as_f64))
            .flatten();
        if !valid_code(provider, 32)
            || !valid_code(window, 48)
            || matches!(window, "ACQUISITION" | "API_BUDGET_PERCENT")
            || provider == "MOONSHOT"
            || !valid_account(account_id)
            || (!account_balance
                && !usage_percent.is_some_and(|value| value.is_finite() && (0.0..=100.0).contains(&value)))
        {
            continue;
        }
        let balance_money = if stated_balance {
            let amount = snapshot.get("value").and_then(serde_json::Value::as_f64);
            let currency = snapshot.get("currency").and_then(serde_json::Value::as_str);
            match (amount, currency) {
                (Some(amount), Some(currency @ ("USD" | "CNY")))
                    if amount.is_finite() && (0.0..=1_000_000.0).contains(&amount) =>
                {
                    Some((amount, currency.to_string()))
                }
                _ => None,
            }
        } else if account_balance {
            let used = snapshot.get("usedAmount").and_then(serde_json::Value::as_f64);
            let limit = snapshot.get("limitAmount").and_then(serde_json::Value::as_f64);
            let currency = snapshot.get("currency").and_then(serde_json::Value::as_str);
            match (used, limit, currency) {
                (Some(used), Some(limit), Some(currency @ ("USD" | "CNY")))
                    if used.is_finite() && limit.is_finite() && used >= 0.0 && limit >= 0.0
                        && used <= 1_000_000.0 && limit <= 1_000_000.0 => {
                    let amount = ((limit - used).max(0.0) * 1_000_000_000_000.0).round()
                        / 1_000_000_000_000.0;
                    Some((amount, currency.to_string()))
                }
                _ => None,
            }
        } else {
            None
        };
        if account_balance && balance_money.is_none() {
            continue;
        }
        let reset_at = match snapshot.get("resetAt") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(value)) if instant(value).is_some() => {
                Some(value.clone())
            }
            _ => continue,
        };
        let observed_at = match snapshot
            .get("observedAt")
            .and_then(serde_json::Value::as_str)
        {
            Some(value) if instant(value).is_some() => value.to_string(),
            _ => envelope_observed_at.to_string(),
        };
        /* A reading past its own freshness window travels with that fact
        attached, so the hub can treat it as old instead of drawing a number
        nobody has confirmed for hours. */
        let stale = snapshot
            .get("expiresAt")
            .and_then(serde_json::Value::as_str)
            .and_then(instant)
            .is_none_or(|expires| expires <= now);
        let sample = UsageSample {
            account_id: account_id.to_string(),
            provider: provider.to_string(),
            meter: window.to_string(),
            window_id: window.to_string(),
            usage_percent,
            reset_at,
            observed_at,
            stale,
            amount: balance_money.as_ref().map(|(amount, _)| *amount),
            currency: balance_money.as_ref().map(|(_, currency)| currency.clone()),
        };
        let key = (
            provider.to_string(),
            account_id.to_string(),
            window.to_string(),
        );
        match selected.get(&key) {
            Some(current) if instant(&current.observed_at) >= instant(&sample.observed_at) => {}
            _ => {
                selected.insert(key, sample);
            }
        }
    }
    if selected.len() > SYNC_MAX_ROWS {
        return Err(AccountFailure::Storage);
    }
    let mut rows = selected.into_iter().collect::<Vec<_>>();
    rows.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(rows.into_iter().map(|(_, sample)| sample).collect())
}

fn usage_samples_from_cache_text(
    store: &dyn SecretStore,
    raw: &str,
    configured_providers: &HashSet<String>,
    envelope_observed_at: &str,
    now: time::OffsetDateTime,
) -> Result<Vec<UsageSample>, AccountFailure> {
    let document = serde_json::from_str::<serde_json::Value>(raw).map_err(|_| AccountFailure::Storage)?;
    if document.get("cacheError").is_some() {
        return Err(AccountFailure::Storage);
    }
    // Use the same account witnesses and hidden meters as the window. A
    // removed connection can still have readings in either cache.
    let directory = crate::state::state_directory().ok_or(AccountFailure::Storage)?;
    let now_ms = (now.unix_timestamp_nanos() / 1_000_000) as u64;
    let mut active = crate::provider_detection::ProvisionalPolicy::load(&directory, now_ms)
        .map(|policy| policy.accounts).unwrap_or_default();
    for provider in configured_providers {
        active.entry(provider.clone()).or_default();
    }
    let records = crate::connections::ConnectionsStore::at_state_directory()
        .list().map_err(|_| AccountFailure::Storage)?;
    let aliases = crate::data_rules::saved_policy(&records, store, &mut active);
    let snapshots = crate::native_snapshot::surface_snapshots(Some(raw), &aliases)
        .map_err(|_| AccountFailure::Storage)?;
    let snapshots = crate::data_rules::project(snapshots, now_ms as i64, &active, &Default::default()).snapshots;
    usage_samples_from_cache(
        &serde_json::json!({ "snapshots": snapshots }),
        configured_providers,
        envelope_observed_at,
        now,
    )
}

fn sync_rows(
    store: &dyn SecretStore,
    observed_at: &str,
    include_spend: bool,
) -> Result<(Vec<UsageSample>, Vec<ApiSpendSample>), AccountFailure> {
    let Some(configured) = configured_providers_from(store) else {
        return Ok((Vec::new(), Vec::new()));
    };
    let mut usage = Vec::new();
    if !configured.is_empty() {
        if let Some(raw) = crate::state::read_cache_document().map_err(|_| AccountFailure::Storage)? {
            usage = usage_samples_from_cache_text(
                store, &raw, &configured, observed_at, time::OffsetDateTime::now_utc(),
            )?;
        }
    }
    let mut spend = Vec::new();
    if include_spend {
        spend = crate::api_spend::synced_spend_samples(SYNC_MAX_ROWS.saturating_sub(usage.len()));
        // OpenRouter has both a tool switch and a spend source.
        spend.retain(|row| row.provider != "OPENROUTER" || configured.contains(&row.provider));
    }
    Ok((usage, spend))
}

/// One upload request, built and not yet sent.
///
/// The account bearer is always there, because the surface answers nothing
/// without it. The entitlement header is there only when this device holds a
/// token, because a free account syncs its current percentages too and a
/// header it cannot honour would be a refusal instead of an upload.
fn sync_request(
    http: &reqwest::Client,
    endpoint: &str,
    access_token: &str,
    entitlement: Option<&str>,
    payload: Vec<u8>,
) -> Result<reqwest::Request, AccountFailure> {
    if payload.len() > SYNC_MAX_REQUEST_BYTES {
        return Err(AccountFailure::Storage);
    }
    let mut builder = http
        .post(endpoint)
        .header("apikey", configured_key())
        .bearer_auth(access_token)
        .header(ACCEPT, "application/json")
        .header(CONTENT_TYPE, "application/json");
    if let Some(token) = entitlement {
        builder = builder.header("x-openlimiter-entitlement", token);
    }
    builder
        .body(payload)
        .build()
        .map_err(|_| AccountFailure::Network)
}

// Removal waits for a spend request still opening its connection, but
// never for token renewal or a later retry.
pub(crate) static SPEND_SEND: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn post_envelope<S>(
    app: &AppHandle<impl tauri::Runtime>,
    store: &dyn SecretStore,
    device_id: &str,
    entitled: bool,
    retry: bool,
    send: impl FnOnce(SyncCursor, u64, Vec<u8>) -> S,
) -> Result<Option<(S, Option<tokio::sync::MutexGuard<'static, ()>>)>, AccountFailure> {
    let directory = crate::state::state_directory().ok_or(AccountFailure::Storage)?;
    // Release the shared settings lock before waiting for the network.
    crate::cli_config::with_lock(&directory, |held| {
        let spend_allowed = spend_samples_allowed(entitled, crate::pro::api_spend_sync_enabled(store));
        let Some((cursor, envelope)) = prepare_upload(app, store, device_id, spend_allowed, retry)? else {
            return Ok(None);
        };
        let payload = serde_json::to_vec(&envelope).map_err(|_| AccountFailure::Storage)?;
        let pending = cursor.awaiting(&envelope);
        save_cursor(store, &pending)?;
        let choice = read_consent(&directory);
        let mut sending = None;
        let sources_current = envelope.api_spend_samples.is_empty() || {
            sending = SPEND_SEND.try_lock().ok();
            let current = crate::api_spend::synced_spend_samples(SYNC_MAX_ROWS);
            sending.is_some() && envelope.api_spend_samples.iter().all(|row| current.contains(row))
        };
        if !matches!(choice, Ok(Some(SyncConsent {
            enabled: true, reset_desktop: false, ..
        }))) || !sources_current || !held.owned() {
            if load_cursor(store, device_id) == pending {
                save_cursor(store, &cursor.settled(cursor.sequence))?;
            }
            choice?;
            return Ok(None);
        }
        Ok(Some((send(cursor, envelope.sequence, payload), sending)))
    }).map_err(|_| AccountFailure::Storage)?
}

async fn sync_reply(mut response: reqwest::Response) -> Result<(u16, serde_json::Value), AccountFailure> {
    let status = response.status().as_u16();
    if status == 401 {
        // Losing the body of an explicit refusal must not retry the same token.
        return Ok((status, serde_json::Value::Null));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| AccountFailure::Network)?
    {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            break;
        }
        bytes.extend_from_slice(&chunk);
    }
    let body = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    Ok((status, body))
}

/// The usage accounts this machine uploads, each once, in order.
pub(crate) fn uploaded_usage_accounts(store: &dyn SecretStore) -> Vec<String> {
    if !matches!(sync_choice(store, None), Ok(true)) {
        return Vec::new();
    }
    now_rfc3339()
        .and_then(|observed_at| sync_rows(store, &observed_at, false))
        .map(|(usage, _)| usage_accounts(&usage))
        .unwrap_or_default()
}

fn usage_accounts(rows: &[UsageSample]) -> Vec<String> {
    rows.iter()
        .map(|row| row.account_id.clone())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect()
}

// Only publish the rows the window saw. Recheck the current cache and permissions
// before every send, since a withdrawal can precede the next view update.
fn published_sync_rows(
    app: &AppHandle<impl tauri::Runtime>,
    store: &dyn SecretStore,
    observed_at: &str,
    include_spend: bool,
) -> Result<(Vec<UsageSample>, Vec<ApiSpendSample>), AccountFailure> {
    let (authorized, spend) = sync_rows(store, observed_at, include_spend)?;
    if authorized.is_empty() {
        return Ok((authorized, spend));
    }
    let view = crate::desktop_view::current(app).map_err(|_| AccountFailure::Storage)?;
    let providers = authorized.iter().map(|row| row.provider.clone()).collect();
    let mut usage = usage_samples_from_cache(
        &serde_json::json!({ "snapshots": view.projection.snapshots }),
        &providers,
        observed_at,
        time::OffsetDateTime::now_utc(),
    )?;
    usage.retain(|row| authorized.contains(row));
    Ok((usage, spend))
}

// Rebuild after renewal and before each retry. Only a still authorized,
// byte identical pending event may be retried after a lost reply.
fn prepare_upload(
    app: &AppHandle<impl tauri::Runtime>,
    store: &dyn SecretStore,
    device_id: &str,
    spend_allowed: bool,
    retry: bool,
) -> Result<Option<(SyncCursor, SyncEnvelope)>, AccountFailure> {
    let observed_at = now_rfc3339()?;
    let (usage, spend) = published_sync_rows(app, store, &observed_at, spend_allowed)?;
    if usage.is_empty() && spend.is_empty() {
        return Ok(None);
    }
    let cursor = load_cursor(store, device_id);
    let resumed = resumable_upload(
        &cursor, &usage, &spend, client_version(), time::OffsetDateTime::now_utc(),
    );
    if retry && resumed.is_none() {
        return Ok(None);
    }
    let envelope = resumed.unwrap_or_else(|| {
        build_envelope(
            EnvelopeIdentity {
                device_id,
                event_id: &uuid::Uuid::new_v4().to_string(),
                previous_sequence: cursor.sequence,
                observed_at: &observed_at,
                client_version: client_version(),
            },
            usage,
            spend,
        )
    });
    Ok(Some((cursor, envelope)))
}

/// Whether this upload left rows on the server.
pub(crate) async fn sync_snapshot(
    app: &AppHandle<impl tauri::Runtime>,
    store: &dyn SecretStore,
) -> Result<bool, AccountFailure> {
    static UPLOAD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _upload = UPLOAD.lock().await;
    settle_sync_choice(store);
    if !sync_choice(store, None)? {
        return Ok(false);
    }
    let (usage, spend) = published_sync_rows(app, store, &now_rfc3339()?, true)?;
    if usage.is_empty() && spend.is_empty() {
        return Ok(false);
    }
    let access_token = current_access_token(store).await?;
    if !sync_choice(store, None)? {
        return Ok(false);
    }
    let (device_id, entitlement) = sync_identity(store).await?;
    let endpoint = format!(
        "{}/functions/v1/sync-snapshots",
        configured_url().trim_end_matches('/')
    );
    let http = client()?;
    upload_snapshot(
        app, store, &device_id, entitlement,
        |token, payload| {
            let response = sync_request(&http, &endpoint, &access_token, token, payload)
                .map(|request| http.execute(request));
            async move {
                sync_reply(response?.await.map_err(|_| AccountFailure::Network)?).await
            }
        },
        || async {
            crate::pro::renew_device_token(store, None)
                .await
                .ok()
                .filter(|token| valid_sync_token(token))
                .ok_or(AccountFailure::Network)
        },
    ).await
}

async fn upload_snapshot<S, R>(
    app: &AppHandle<impl tauri::Runtime>,
    store: &dyn SecretStore,
    device_id: &str,
    mut entitlement: Option<String>,
    mut send: impl FnMut(Option<&str>, Vec<u8>) -> S,
    renew: impl FnOnce() -> R,
) -> Result<bool, AccountFailure>
where
    S: std::future::Future<Output = Result<(u16, serde_json::Value), AccountFailure>>,
    R: std::future::Future<Output = Result<String, AccountFailure>>,
{
    enum Stop {
        Skipped,
        Refused,
        Failed(AccountFailure),
    }
    let mut reconciled = false;
    let mut can_retry = true;
    let mut renew = Some(renew);
    let mut sent = None;
    loop {
        let answer = crate::pro::with_device_renewal(
            &mut entitlement,
            |token| {
                // Both a lost reply and a repeat after 401 need the same pending event.
                let started = post_envelope(
                    app, store, device_id, token.is_some(), sent.is_some(),
                    |cursor, sequence, payload| {
                        sent = Some((cursor, sequence));
                        send(token.as_deref(), payload)
                    },
                );
                async move {
                    let (response, _sending) = started.map_err(Stop::Failed)?.ok_or(Stop::Skipped)?;
                    response.await.map_err(Stop::Failed)
                }
            },
            || async {
                let renew = renew.take().ok_or(Stop::Refused)?;
                renew().await.map_err(|_| Stop::Refused)
            },
        ).await;
        let (status, body) = match answer {
            Err(Stop::Failed(AccountFailure::Network)) if can_retry && renew.is_some() => {
                can_retry = false;
                continue;
            }
            Err(Stop::Failed(error)) => return Err(error),
            Err(Stop::Skipped) => return Ok(false),
            Err(Stop::Refused) | Ok((401, _)) => {
                discard_desktop_pending(store)?;
                return Err(AccountFailure::Network);
            }
            Ok(answer) => answer,
        };
        let (cursor, sequence) = sent.take().ok_or(AccountFailure::Storage)?;
        let outcome = sync_outcome(status, &body, sequence);
        // Off may have cleared the pending event while this request ran.
        if outcome != SyncOutcome::Unavailable {
            save_cursor(store, &cursor_after(&cursor, outcome))?;
        }
        match outcome {
            SyncOutcome::Accepted(_) => return Ok(kept_rows(&body)),
            SyncOutcome::Reconcile(_) if !reconciled => reconciled = true,
            SyncOutcome::DeviceCapReached => return Err(AccountFailure::DeviceCapReached),
            SyncOutcome::Unavailable => return Err(AccountFailure::Network),
            _ => return Ok(false),
        }
    }
}

fn status_for(store: &dyn SecretStore, backend_reachable: bool) -> AccountStatus {
    let session = stored_session(store).ok();
    settle_sync_choice(store);
    let choice = sync_choice(store, None);
    AccountStatus {
        configured: configured(),
        signed_in: session.is_some(),
        email: session.map(|value| value.email),
        sync_unreadable: choice.is_err(),
        legacy_sync_warning: matches!(choice, Err(AccountFailure::LegacySession)),
        sync_enabled: choice.unwrap_or(false),
        backend_reachable,
    }
}

#[tauri::command]
pub async fn account_status(
    store: State<'_, KeyringStore>,
) -> Result<AccountStatus, AccountFailure> {
    let Ok(_session) = stored_session(store.inner()) else {
        return Ok(status_for(store.inner(), configured()));
    };
    Ok(match current_access_token(store.inner()).await {
        Ok(_) => status_for(store.inner(), true),
        Err(_) => status_for(store.inner(), false),
    })
}

/// A PKCE verifier and its challenge.
fn pkce_pair() -> (String, String) {
    let verifier = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

/// What a request for a code names as its way back, as the site does
/// (`CODE_EMAIL` in apps/web/lib/sign-in.ts). Both email templates know it.
const CODE_EMAIL: &str = "https://openlimiter.com/app?email=code";

/// Send the email that carries the code. The first one makes the account, as
/// it does on the site.
#[tauri::command]
pub async fn account_email_code(input: EmailAddressInput) -> Result<(), AccountFailure> {
    if !configured() {
        return Err(AccountFailure::Unconfigured);
    }
    SESSION.lock().await.advance();
    request_email_code(configured_url(), &input.email).await
}

async fn request_email_code(base: &str, email: &str) -> Result<(), AccountFailure> {
    let email = email.trim().to_lowercase();
    if !valid_email(&email) {
        return Err(AccountFailure::InvalidInput);
    }
    /* The email templates leave the link out for this address, because a link
    cannot sign in a window. The verifier is dropped on purpose as well: should
    a link ever be sent, it leaves a code that nobody can exchange instead of a
    session in a browser's address bar, and the six digits work as ever. */
    let (_, challenge) = pkce_pair();
    let way_back = url::form_urlencoded::byte_serialize(CODE_EMAIL.as_bytes())
        .collect::<String>();
    auth_post_to(
        base,
        &format!("/auth/v1/otp?redirect_to={way_back}"),
        serde_json::json!({
            "email": email,
            "create_user": true,
            "code_challenge": challenge,
            "code_challenge_method": "s256",
        }),
    )
    .await
    .map(|_| ())
    .map_err(|error| record_auth_post_failure("email", "request", email_request_failure(error)))
}

/// Trade the six digits from the email for a session.
#[tauri::command]
pub async fn account_email_verify(
    input: EmailCodeInput,
    store: State<'_, KeyringStore>,
) -> Result<AccountStatus, AccountFailure> {
    if !configured() {
        return Err(AccountFailure::Unconfigured);
    }
    verify_email_code(configured_url(), store.inner(), input, &SESSION).await
}

async fn verify_email_code(
    base: &str,
    store: &dyn SecretStore,
    input: EmailCodeInput,
    session: &tokio::sync::Mutex<LoginState>,
) -> Result<AccountStatus, AccountFailure> {
    let attempt = session.lock().await.advance();
    let email = input.email.trim().to_lowercase();
    if !valid_email(&email) || !valid_code(&input.code) {
        return Err(AccountFailure::InvalidInput);
    }
    let response = auth_post_to(
        base,
        "/auth/v1/verify",
        serde_json::json!({ "type": "email", "email": email, "token": input.code }),
    )
    .await
    .map_err(|error| record_auth_post_failure("email", "exchange", email_code_failure(error)));
    save_login(session, attempt, store, "email", response).await
}

fn request_head(stream: &mut std::net::TcpStream, deadline: std::time::Instant) -> Option<String> {
    let mut request = Vec::with_capacity(1_024);
    let mut buffer = [0_u8; 1_024];
    loop {
        if request.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
        let remaining = deadline.checked_duration_since(std::time::Instant::now())?;
        stream.set_read_timeout(Some(remaining)).ok()?;
        let count = match stream.read(&mut buffer) {
            Ok(0) => return None,
            Ok(count) => count,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) =>
            {
                return None
            }
            Err(_) => return None,
        };
        if request.len().saturating_add(count) > MAX_REQUEST_BYTES {
            return None;
        }
        request.extend_from_slice(&buffer[..count]);
    }
    let end = request
        .windows(4)
        .position(|window| window == b"\r\n\r\n")?
        .saturating_add(4);
    std::str::from_utf8(&request[..end])
        .ok()
        .map(str::to_string)
}

/// The browser's own connection, still waiting for its page, then the code
/// and the state it brought.
type OauthCallback = (std::net::TcpStream, String, String);

/// The page the browser tab ends on. It is sent once the sign in is over,
/// because the page on the site says this device is signed in.
fn answer_browser(mut browser: std::net::TcpStream, signed_in: bool) {
    let (head, body) = if signed_in {
        /* The browser leaves the loopback address at once and lands on the
        live site, so nobody is left looking at a 127.0.0.1 page. */
        (format!("303 See Other\r\nLocation: {SIGNED_IN_PAGE}"), "OpenLimiter is signed in. You can close this tab.")
    } else {
        ("502 Bad Gateway".to_string(), "Sign in did not finish. Return to OpenLimiter and try again.")
    };
    let _ = browser.set_write_timeout(Some(Duration::from_secs(OAUTH_CONNECTION_TIMEOUT_SECONDS)));
    let _ = browser.write_all(
        format!(
            "HTTP/1.1 {head}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .as_bytes(),
    );
}

fn oauth_request_with_timeout(
    listener: &TcpListener,
    timeout: Duration,
    replaced: impl Fn() -> bool,
) -> Result<OauthCallback, AccountFailure> {
    oauth_request_with_connection_timeout(
        listener,
        timeout,
        replaced,
        Duration::from_secs(OAUTH_CONNECTION_TIMEOUT_SECONDS),
    )
}

fn oauth_request_with_connection_timeout(
    listener: &TcpListener,
    timeout: Duration,
    replaced: impl Fn() -> bool,
    connection_timeout: Duration,
) -> Result<OauthCallback, AccountFailure> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if std::time::Instant::now() >= deadline {
            return Err(AccountFailure::OauthTimeout);
        }
        // A closed attempt gives the port back, or the next one finds it busy.
        if replaced() {
            return Err(AccountFailure::LoginReplaced);
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                if stream.set_nonblocking(false).is_err() {
                    continue;
                }
                let connection_deadline =
                    std::cmp::min(deadline, std::time::Instant::now() + connection_timeout);
                let Some(head) = request_head(&mut stream, connection_deadline) else {
                    continue;
                };
                let Some(target) = head
                    .lines()
                    .next()
                    .and_then(|line| line.strip_prefix("GET "))
                    .and_then(|line| line.split_once(' ').map(|pair| pair.0))
                else {
                    continue;
                };
                let Ok(url) = Url::parse(&format!("http://127.0.0.1{target}")) else {
                    continue;
                };
                /* Only the address this device actually told the provider to
                come back to is ever treated as the callback. This loopback
                port has no other reason to exist, so anything else that
                reaches it, a stray probe, a browser tab's own background
                request, another program guessing at the port, is answered
                and ignored rather than read as this sign in's own code and
                state: a request nobody here asked for is not proof of who
                sent it. */
                if url.path() != LOOPBACK_CALLBACK_PATH {
                    let _ =
                        stream.write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
                    continue;
                }
                let Some(code) = url
                    .query_pairs()
                    .find(|(key, _)| key == "code")
                    .map(|(_, value)| value.into_owned())
                else {
                    /* A sign in cancelled at the provider comes back without a
                    code. The wait goes on: any program here could send this. */
                    answer_browser(stream, false);
                    continue;
                };
                let state = url
                    .query_pairs()
                    .find(|(key, _)| key == "state")
                    .map(|(_, value)| value.into_owned())
                    .unwrap_or_default();
                return Ok((stream, code, state));
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if std::time::Instant::now() >= deadline {
                    return Err(AccountFailure::OauthTimeout);
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return Err(AccountFailure::OauthRejected),
        }
    }
}

fn oauth_request(
    listener: &TcpListener,
    replaced: impl Fn() -> bool,
) -> Result<OauthCallback, AccountFailure> {
    oauth_request_with_timeout(listener, Duration::from_secs(OAUTH_TIMEOUT_SECONDS), replaced)
}

/// Whether an authorize answer is the service refusing a provider it has not
/// switched on. Only that exact refusal counts: a 400 with the provider named
/// as not enabled. Any other status, and any other 400, is not a claim about
/// the provider and is left for the browser to meet as it always has.
fn provider_refused(status: reqwest::StatusCode, body: &[u8]) -> bool {
    if status != reqwest::StatusCode::BAD_REQUEST {
        return false;
    }
    let text = String::from_utf8_lossy(body).to_ascii_lowercase();
    text.contains("not enabled") || text.contains("unsupported provider")
}

/// Ask the service whether the provider is switched on before a browser tab
/// is opened for it.
///
/// A provider the project has not enabled does not fail when the tab opens.
/// The service answers the authorize address with a 400 and a JSON body, the
/// person is left looking at that JSON in place of the product, and this
/// window waits three minutes for a callback that can never come before it
/// reports a timeout. So the address is asked once first, with redirects left
/// unfollowed: a switched on provider answers with a redirect to itself, a
/// switched off one answers with the refusal. Anything short of that exact
/// refusal, including a probe that could not be made at all, lets the sign
/// in proceed, so this can only ever fall back to the old behaviour and
/// never invent a refusal of its own.
async fn provider_switched_on(authorize: &Url) -> Result<(), AccountFailure> {
    let Ok(mut response) = client()?
        .get(authorize.clone())
        .header("apikey", configured_key())
        .header(ACCEPT, "application/json")
        .send()
        .await
    else {
        return Ok(());
    };
    let status = response.status();
    if status != reqwest::StatusCode::BAD_REQUEST {
        return Ok(());
    }
    let mut bytes = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            break;
        }
        bytes.extend_from_slice(&chunk);
    }
    if provider_refused(status, &bytes) {
        return Err(AccountFailure::ProviderDisabled);
    }
    Ok(())
}

/// A sign in that was replaced gives its port back within one look, 50 ms, or
/// once the browser connection it is reading has had its time.
async fn sign_in_port(address: &str) -> Result<TcpListener, AccountFailure> {
    for _ in 0..(OAUTH_CONNECTION_TIMEOUT_SECONDS + 1) * 20 {
        if let Ok(listener) = TcpListener::bind(address) {
            return Ok(listener);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err(AccountFailure::OauthBusy)
}

#[tauri::command]
pub async fn account_oauth(
    input: OauthAccountInput,
    app: AppHandle,
    store: State<'_, KeyringStore>,
) -> Result<AccountStatus, AccountFailure> {
    if !configured() {
        return Err(AccountFailure::Unconfigured);
    }
    let attempt = SESSION.lock().await.advance();
    let (verifier, challenge) = pkce_pair();
    let mut authorize = Url::parse(&format!(
        "{}/auth/v1/authorize",
        configured_url().trim_end_matches('/')
    ))
    .map_err(|_| AccountFailure::Unconfigured)?;
    authorize
        .query_pairs_mut()
        .append_pair("provider", input.provider.as_str())
        .append_pair("redirect_to", LOOPBACK_CALLBACK)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "s256");
    /* Asked for only where the provider needs asking. A scope parameter sent
    to a provider that already returns the address is one more thing on a
    consent screen for nothing. */
    if let Some(scopes) = input.provider.scopes() {
        authorize.query_pairs_mut().append_pair("scopes", scopes);
    }
    /* No state of our own. The service forwards whatever state it is given
    straight to the provider, and then cannot resolve it on the way back:
    every sign in died with "OAuth state not found or expired" (2026-09-06).
    Left alone, the service mints its own state and resolves it, and the
    proof of custody stays the PKCE verifier, which never leaves here. */
    provider_switched_on(&authorize).await?;
    let listener = sign_in_port("127.0.0.1:17391").await?;
    listener
        .set_nonblocking(true)
        .map_err(|_| AccountFailure::OauthBusy)?;
    /* The address is kept for the length of this one attempt, so the window
    can open the browser to it again, and cleared however the attempt ends. */
    SESSION.lock().await.set_link(attempt, Some(authorize.to_string()))?;
    let outcome = complete_oauth(
        &app,
        store.inner(),
        attempt,
        input.provider,
        authorize,
        listener,
        verifier,
    )
    .await;
    SESSION.lock().await.set_link(attempt, None)?;
    outcome
}

async fn complete_oauth(
    app: &AppHandle,
    store: &KeyringStore,
    attempt: u64,
    provider: OauthProvider,
    authorize: Url,
    listener: TcpListener,
    verifier: String,
) -> Result<AccountStatus, AccountFailure> {
    app.opener()
        .open_url(authorize.as_str(), None::<&str>)
        .map_err(|_| {
            record_plain_failure(
                provider.as_str(),
                "callback",
                AccountFailure::OauthRejected,
            )
        })?;
    /* The listener closes with this wait, so a slow exchange below holds one
    browser tab and nothing else. */
    let replaced = move || SESSION.try_lock().is_ok_and(|held| held.generation != attempt);
    let (browser, code, _state) = tauri::async_runtime::spawn_blocking(move || oauth_request(&listener, replaced))
        .await
        .map_err(|_| {
            record_plain_failure(
                provider.as_str(),
                "callback",
                AccountFailure::OauthRejected,
            )
        })?
        .map_err(|failure| record_plain_failure(provider.as_str(), "callback", failure))?;
    let saved = save_oauth_session(store, attempt, provider, code, verifier).await;
    answer_browser(browser, saved.is_ok());
    saved
}

async fn save_oauth_session(
    store: &KeyringStore,
    attempt: u64,
    provider: OauthProvider,
    code: String,
    verifier: String,
) -> Result<AccountStatus, AccountFailure> {
    let response = auth_post(
        "/auth/v1/token?grant_type=pkce",
        serde_json::json!({ "auth_code": code, "code_verifier": verifier }),
    )
    .await
    .map_err(|error| record_auth_post_failure(provider.as_str(), "exchange", error));
    save_login(&SESSION, attempt, store, provider.as_str(), response).await
}

#[tauri::command]
pub async fn account_cancel_login() {
    SESSION.lock().await.advance();
}

/// Open the browser to the sign in already in flight, once more. Nothing in
/// flight is an input error rather than a new attempt: a new attempt is what
/// the provider buttons are for.
#[tauri::command]
pub async fn account_oauth_reopen(app: AppHandle) -> Result<(), AccountFailure> {
    let Some(url) = SESSION.lock().await.authorize.clone() else {
        return Err(AccountFailure::InvalidInput);
    };
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| AccountFailure::OauthRejected)
}

#[tauri::command(async)]
pub fn account_set_sync(
    enabled: bool,
    store: State<'_, KeyringStore>,
) -> Result<AccountStatus, AccountFailure> {
    sync_choice(store.inner(), Some(enabled))?;
    Ok(status_for(store.inner(), true))
}

fn logout_requests(
    http: &reqwest::Client,
    base: &str,
    bearer: &str,
    device: Option<&str>,
) -> impl Iterator<Item = reqwest::RequestBuilder> {
    let post = |path: &str| {
        http.post(format!("{}{path}", base.trim_end_matches('/')))
            .timeout(Duration::from_secs(2))
            .header("apikey", configured_key())
            .bearer_auth(bearer)
    };
    let grant = device.map(|id| {
        post("/functions/v1/cli-login")
            .header(CONTENT_TYPE, "application/json")
            .body(serde_json::json!({ "action": "desktop_logout", "device_id": id }).to_string())
    });
    grant.into_iter().chain([post("/auth/v1/logout?scope=local")])
}

#[tauri::command]
pub async fn account_logout(store: State<'_, KeyringStore>) -> Result<(), AccountFailure> {
    // A refresh already in flight must finish before we forget the session.
    let (session, device, account_cleared) = {
        let mut held = SESSION.lock().await;
        held.advance();
        let session = stored_session(store.inner()).ok();
        let cleared = matches!(
            store.delete_secret(ACCOUNT_CREDENTIAL_ID),
            Ok(()) | Err(CredentialError::NotFound)
        );
        let device = crate::pro::clear_authorization_for_logout(
            store.inner(),
            session.as_ref().map(|s| s.account_id.as_str()),
        );
        (session, device, cleared)
    };
    if let Some(session) = session.filter(|_| configured()) {
        // Refresh only in memory. Never recreate a local session after logout.
        let refreshed = if session.expires_at <= now_seconds() + 5 {
            tokio::time::timeout(Duration::from_secs(2), refresh_session(&session))
                .await
                .ok()
                .and_then(Result::ok)
                .and_then(|response| response.access_token)
        } else {
            None
        };
        let bearer = Zeroizing::new(refreshed.unwrap_or(session.access_token));
        if let Ok(http) = client() {
            let id = device.as_ref().ok().and_then(|id| id.as_deref());
            // Older servers refuse the new action. Always finish local Auth logout.
            for request in logout_requests(&http, configured_url(), &bearer, id) {
                let _ = request.send().await;
            }
        }
    }
    if account_cleared && device.is_ok() {
        Ok(())
    } else {
        Err(AccountFailure::Storage)
    }
}

#[tauri::command]
pub async fn account_sync_configured_snapshot(
    app: AppHandle,
    configured_providers: Vec<String>,
    store: State<'_, KeyringStore>,
) -> Result<bool, AccountFailure> {
    save_configured_providers(store.inner(), configured_providers)?;
    sync_snapshot(&app, store.inner()).await
}

async fn sync_timer(view: AppHandle<impl tauri::Runtime>) -> tokio::time::Interval {
    // An upload sends only what the window shows. Without a view the first
    // one would fail and the next is five minutes away.
    let _ = tauri::async_runtime::spawn_blocking(move || crate::desktop_view::first(&view).is_ok()).await;
    tokio::time::interval(Duration::from_secs(5 * 60))
}

pub fn spawn_sync(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut interval = sync_timer(app.clone()).await;
        let store = KeyringStore;
        loop {
            interval.tick().await;
            let _ = sync_snapshot(&app, &store).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::InMemorySecrets;

    #[test]
    fn logout_only_ends_this_session_and_its_desktop_grant() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = client().unwrap();
        let base = "https://project.example.test/";
        for device in [None, Some("this-device")] {
            let mut requests = logout_requests(&http, base, "session", device).map(|r| r.build().unwrap());
            if let Some(id) = device {
                let grant = requests.next().unwrap();
                assert_eq!(grant.url().path(), "/functions/v1/cli-login");
                assert_eq!(grant.headers()["authorization"], "Bearer session");
                assert_eq!(
                    serde_json::from_slice::<serde_json::Value>(grant.body().unwrap().as_bytes().unwrap()).unwrap(),
                    serde_json::json!({ "action": "desktop_logout", "device_id": id })
                );
            }
            let auth = requests.next().unwrap();
            assert_eq!(auth.url().as_str(), "https://project.example.test/auth/v1/logout?scope=local");
            assert_eq!(auth.headers()["authorization"], "Bearer session");
            assert!(requests.next().is_none());
        }
    }

    #[tokio::test]
    async fn a_new_sign_in_waits_for_the_port_of_the_one_it_replaces() {
        let old = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = old.local_addr().unwrap().to_string();
        let closing = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            drop(old);
        });
        assert!(sign_in_port(&address).await.is_ok());
        closing.await.unwrap();
    }

    #[test]
    fn account_failure_crosses_ipc_without_payload() {
        assert_eq!(
            serde_json::to_value(AccountFailure::Network).expect("failure"),
            serde_json::json!({ "kind": "network" })
        );
    }

    #[test]
    fn supabase_error_bodies_yield_only_named_codes() {
        assert_eq!(
            auth_error_code(br#"{"code":404,"error_code":"flow_state_not_found","msg":"invalid flow state"}"#),
            Some("flow_state_not_found")
        );
        assert_eq!(
            auth_error_code(br#"{"error":"bad_code_verifier","error_description":"The verifier was refused."}"#),
            Some("bad_code_verifier")
        );
        assert_eq!(
            auth_error_code(br#"{"error":"invalid_grant","error_description":"Invalid Refresh Token"}"#),
            Some("other")
        );
        assert_eq!(auth_error_code(br#"{"msg":"no code at all"}"#), None);
        assert_eq!(auth_error_code(b"not json"), None);
    }

    #[test]
    fn a_diagnostics_line_carries_no_server_text() {
        let secrets = [
            "123456",
            "abcd1234",
            "quoted0token0value",
            "verifier0value0abcdef",
            "person@example.com",
            "\u{e9}l\u{e8}ve@exemple.fr",
        ];
        let body = serde_json::json!({
            "code": 400,
            "error_code": "abcd1234",
            "msg": "Invalid auth code 123456 for \u{e9}l\u{e8}ve@exemple.fr",
            "error_description": "\"access_token\":\"quoted0token0value\" code_verifier=verifier0value0abcdef person@example.com",
        })
        .to_string();
        let error_code = auth_error_code(body.as_bytes());
        assert_eq!(error_code, Some("other"));
        let directory = crate::test_support::TempDir::new();
        write_auth_diagnostic(directory.path(), "google", "exchange", Some(400), error_code, None)
            .expect("diagnostic line");
        let text = std::fs::read_to_string(directory.path().join(AUTH_DIAGNOSTICS_FILE))
            .expect("diagnostics");
        for secret in secrets {
            assert!(!text.contains(secret), "{secret} reached the log");
        }
        let line: serde_json::Value = serde_json::from_str(text.trim()).expect("one line");
        let mut keys = line.as_object().expect("object").keys().cloned().collect::<Vec<_>>();
        keys.sort();
        assert_eq!(keys, ["error_code", "http_status", "provider", "stage", "time"]);
        assert_eq!(line["error_code"], "other");
    }

    #[test]
    fn supabase_error_codes_map_to_closed_account_failures() {
        let failure = |error_code: &'static str| auth_failure_from_code(Some(error_code));
        assert_eq!(
            serde_json::to_value(failure("other")).expect("unnamed failure"),
            serde_json::json!({ "kind": "authentication" })
        );
        for code in ["flow_state_not_found", "flow_state_expired"] {
            assert_eq!(
                serde_json::to_value(failure(code)).expect("flow failure"),
                serde_json::json!({ "kind": "oauth_flow_expired" })
            );
        }
        assert_eq!(
            serde_json::to_value(failure("bad_code_verifier")).expect("verifier failure"),
            serde_json::json!({ "kind": "oauth_rejected" })
        );
        assert_eq!(
            serde_json::to_value(failure("user_banned")).expect("banned failure"),
            serde_json::json!({ "kind": "user_banned" })
        );
        assert_eq!(
            serde_json::to_value(failure("signup_disabled")).expect("signup failure"),
            serde_json::json!({ "kind": "signup_disabled" })
        );
        assert_eq!(
            serde_json::to_value(failure("unexpected_failure")).expect("coded failure"),
            serde_json::json!({
                "kind": "authentication",
                "error_code": "unexpected_failure",
            })
        );
    }

    #[test]
    fn auth_diagnostics_are_private_bounded_and_contain_only_safe_fields() {
        let directory = crate::test_support::TempDir::new();
        for index in 0..=AUTH_DIAGNOSTICS_LINES {
            write_auth_diagnostic(
                directory.path(),
                "google",
                "exchange",
                Some(400 + index as u16),
                Some("unexpected_failure"),
                None,
            )
            .expect("diagnostic line");
        }
        let path = directory.path().join(AUTH_DIAGNOSTICS_FILE);
        let text = std::fs::read_to_string(&path).expect("diagnostics");
        let lines = text.lines().collect::<Vec<_>>();
        assert_eq!(lines.len(), AUTH_DIAGNOSTICS_LINES);
        let first: serde_json::Value = serde_json::from_str(lines[0]).expect("first line");
        let last: serde_json::Value = serde_json::from_str(lines[49]).expect("last line");
        assert_eq!(first["http_status"], 401);
        assert_eq!(last["http_status"], 450);
        assert_eq!(last["error_code"], "unexpected_failure");
        assert_eq!(last["provider"], "google");
        assert_eq!(last["stage"], "exchange");
        assert!(last.get("auth_code").is_none());
        assert!(last.get("code_verifier").is_none());
        assert!(last.get("access_token").is_none());
        assert!(last.get("refresh_token").is_none());
        assert!(last.get("email").is_none());
        assert!(last.get("account_id").is_none());

        let save_directory = crate::test_support::TempDir::new();
        write_auth_diagnostic(save_directory.path(), "github", "save", None, None, Some("refresh_token"))
            .expect("save diagnostic");
        let saved = std::fs::read_to_string(save_directory.path().join(AUTH_DIAGNOSTICS_FILE))
            .expect("saved diagnostic");
        let saved: serde_json::Value = serde_json::from_str(saved.trim()).expect("saved line");
        assert_eq!(saved["provider"], "github");
        assert_eq!(saved["stage"], "save");
        assert_eq!(saved["refused_field"], "refresh_token");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path)
                    .expect("diagnostic metadata")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }

    #[tokio::test]
    async fn account_requests_use_the_openlimiter_user_agent() {
        /* The client sets its User-Agent as a default header, which reqwest
        applies when the request is sent, so the assertion reads the bytes
        a local listener receives rather than an unsent request. */
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let port = listener.local_addr().expect("address").port();
        let captured = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut stream, _) = listener.accept().expect("connection");
            let mut received = Vec::new();
            let mut chunk = [0u8; 1024];
            while !received.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = stream.read(&mut chunk).expect("read");
                if read == 0 {
                    break;
                }
                received.extend_from_slice(&chunk[..read]);
            }
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .expect("response");
            String::from_utf8_lossy(&received).to_ascii_lowercase()
        });
        let response = client()
            .expect("account client")
            .get(format!("http://127.0.0.1:{port}/"))
            .send()
            .await
            .expect("response");
        assert_eq!(response.status(), 200);
        let request = captured.join().expect("captured request");
        assert!(
            request.contains(&format!(
                "user-agent: {}",
                OPENLIMITER_USER_AGENT.to_ascii_lowercase()
            )),
            "request carried no OpenLimiter User-Agent"
        );
    }

    #[test]
    fn account_status_never_contains_tokens() {
        let value = serde_json::to_string(&AccountStatus {
            configured: true,
            signed_in: true,
            email: Some("person@example.com".to_string()),
            sync_enabled: true,
            sync_unreadable: false,
            legacy_sync_warning: false,
            backend_reachable: false,
        })
        .expect("status");
        assert!(!value.contains("token"));
        assert!(!value.contains("secret"));
    }

    #[test]
    fn oauth_request_only_answers_the_configured_callback_path() {
        use std::net::TcpStream;

        let listener = TcpListener::bind("127.0.0.1:0").expect("the loopback port");
        let address = listener.local_addr().expect("the listener address");
        listener.set_nonblocking(true).expect("nonblocking");
        let handle = std::thread::spawn(move || oauth_request(&listener, || false));

        /* A path this device never told the provider to use: answered and
        ignored, never read as this sign in's own code and state. */
        {
            let mut probe = TcpStream::connect(address).expect("connect");
            probe
                .write_all(b"GET /not-the-callback?code=stolen&state=x HTTP/1.1\r\nHost: x\r\n\r\n")
                .expect("write");
            let mut buffer = [0_u8; 256];
            let count = probe.read(&mut buffer).expect("read");
            assert!(String::from_utf8_lossy(&buffer[..count]).starts_with("HTTP/1.1 404"));
        }

        /* A complete but malformed request is unrelated too, and must not
        end the listener before the real callback arrives. */
        {
            let mut malformed = TcpStream::connect(address).expect("connect");
            malformed
                .write_all(b"not an HTTP request\r\n\r\n")
                .expect("write");
        }

        /* The address this device actually asked for: the one answered as a
        real, signed in callback. */
        {
            let mut real = TcpStream::connect(address).expect("connect");
            real.write_all(
                b"GET /auth/callback?code=real-code&state=real-state HTTP/1.1\r\nHost: x\r\n\r\n",
            )
            .expect("write");
            let (browser, code, state) = handle
                .join()
                .expect("thread joined")
                .expect("oauth_request");
            assert_eq!(code, "real-code");
            assert_eq!(state, "real-state");
            answer_browser(browser, true);
            assert_signed_in_page(real);
        }
    }

    fn assert_signed_in_page(mut tab: std::net::TcpStream) {
        let mut page = String::new();
        tab.read_to_string(&mut page).expect("the page");
        assert!(page.starts_with("HTTP/1.1 303"), "{page}");
        assert!(page.contains("Location: https://openlimiter.com/app/desktop\r\n"), "{page}");
    }

    /// The page on the site says this device is signed in, so the tab waits
    /// until that is true, and is told when it did not become true.
    #[test]
    fn the_browser_hears_nothing_until_the_sign_in_is_over() {
        use std::net::TcpStream;

        for signed_in in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").expect("the loopback port");
            let address = listener.local_addr().expect("the listener address");
            listener.set_nonblocking(true).expect("nonblocking");
            let handle = std::thread::spawn(move || oauth_request(&listener, || false));
            // Cancelled at the provider: said at once, and the wait goes on.
            let mut cancelled = TcpStream::connect(address).expect("connect");
            cancelled
                .write_all(b"GET /auth/callback?error=access_denied HTTP/1.1\r\nHost: x\r\n\r\n")
                .expect("write");
            let mut page = String::new();
            cancelled.read_to_string(&mut page).expect("the page");
            assert!(page.ends_with("Sign in did not finish. Return to OpenLimiter and try again."), "{page}");

            let mut tab = TcpStream::connect(address).expect("connect");
            tab.write_all(b"GET /auth/callback?code=c&state=s HTTP/1.1\r\nHost: x\r\n\r\n")
                .expect("write");
            let (browser, _, _) = handle.join().expect("thread joined").expect("oauth_request");
            tab.set_read_timeout(Some(Duration::from_millis(100))).expect("bounded read");
            assert!(tab.read(&mut [0_u8; 1]).is_err(), "a page was sent before the session was saved");
            tab.set_read_timeout(None).expect("read");
            answer_browser(browser, signed_in);
            if signed_in {
                assert_signed_in_page(tab);
            } else {
                let mut page = String::new();
                tab.read_to_string(&mut page).expect("the page");
                assert!(!page.contains("Location"), "{page}");
                assert!(page.ends_with("Sign in did not finish. Return to OpenLimiter and try again."), "{page}");
            }
        }
    }

    #[test]
    fn oauth_request_abandons_a_silent_connection_at_the_absolute_deadline() {
        use std::net::TcpStream;

        let listener = TcpListener::bind("127.0.0.1:0").expect("the loopback port");
        let address = listener.local_addr().expect("the listener address");
        listener.set_nonblocking(true).expect("nonblocking");
        let handle = std::thread::spawn(move || {
            oauth_request_with_timeout(&listener, Duration::from_millis(120), || false)
        });
        let silent = TcpStream::connect(address).expect("connect");
        let answer = handle.join().expect("thread joined");
        assert!(matches!(answer, Err(AccountFailure::OauthTimeout)));
        drop(silent);
    }

    #[test]
    fn a_closed_browser_login_gives_its_port_back() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("the loopback port");
        listener.set_nonblocking(true).expect("nonblocking");
        let started = std::time::Instant::now();
        let answer = oauth_request(&listener, || true);
        assert!(matches!(answer, Err(AccountFailure::LoginReplaced)));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn oauth_request_accepts_a_callback_after_an_idle_connection_expires() {
        use std::net::TcpStream;

        assert_eq!(OAUTH_CONNECTION_TIMEOUT_SECONDS, 3);
        let listener = TcpListener::bind("127.0.0.1:0").expect("the loopback port");
        let address = listener.local_addr().expect("the listener address");
        listener.set_nonblocking(true).expect("nonblocking");
        let idle = TcpStream::connect(address).expect("idle connection");
        let handle = std::thread::spawn(move || {
            oauth_request_with_timeout(
                &listener,
                Duration::from_secs(OAUTH_CONNECTION_TIMEOUT_SECONDS + 3),
                || false,
            )
        });

        let mut callback = TcpStream::connect(address).expect("callback connection");
        callback
            .set_read_timeout(Some(Duration::from_secs(
                OAUTH_CONNECTION_TIMEOUT_SECONDS + 2,
            )))
            .expect("bounded callback wait");
        callback
            .write_all(b"GET /auth/callback?code=queued-code&state=queued-state HTTP/1.1\r\nHost: x\r\n\r\n")
            .expect("callback");
        let (browser, code, state) = handle.join().expect("thread joined").expect("callback");
        assert_eq!((code.as_str(), state.as_str()), ("queued-code", "queued-state"));
        answer_browser(browser, true);
        assert_signed_in_page(callback);
        drop(idle);
    }

    #[test]
    fn oauth_request_buffers_a_fragmented_callback_until_the_headers_finish() {
        use std::net::TcpStream;

        let listener = TcpListener::bind("127.0.0.1:0").expect("the loopback port");
        let address = listener.local_addr().expect("the listener address");
        listener.set_nonblocking(true).expect("nonblocking");
        let handle = std::thread::spawn(move || {
            oauth_request_with_timeout(&listener, Duration::from_secs(1), || false)
        });
        let mut callback = TcpStream::connect(address).expect("connect");
        callback
            .write_all(b"GET /auth/callback?code=fragmented-code")
            .expect("first fragment");
        std::thread::sleep(Duration::from_millis(10));
        callback
            .write_all(b"&state=fragmented-state HTTP/1.1\r\nHost: x\r\n\r\n")
            .expect("second fragment");
        let (browser, code, state) = handle.join().expect("thread joined").expect("callback");
        answer_browser(browser, true);
        assert_signed_in_page(callback);
        assert_eq!(code, "fragmented-code");
        assert_eq!(state, "fragmented-state");
    }

    #[test]
    fn both_emails_leave_the_link_out_when_a_code_is_asked_for() {
        for template in [
            include_str!("../../../../docs/email-templates/magic-link.html"),
            include_str!("../../../../docs/email-templates/confirm-signup.html"),
        ] {
            let (before, rest) = template
                .split_once(&format!("{{{{ if ne .RedirectTo \"{CODE_EMAIL}\" }}}}"))
                .expect("the condition names this address");
            let (older, rest) = rest.split_once("{{ else }}").expect("the words without a link");
            assert!(before.contains("{{ .Token }}") && older.contains("{{ .ConfirmationURL }}"));
            assert!(!before.contains("ConfirmationURL") && !rest.contains("ConfirmationURL"));
        }
    }

    #[test]
    fn email_and_code_validation_is_strict() {
        assert!(valid_email("person@example.com"));
        assert!(!valid_email("missing-at.example.com"));
        assert!(valid_code("012345"));
        for code in [
            "",
            "12345",
            "1234567",
            "12 456",
            "12345a",
            "-12345",
            "\u{ff11}\u{ff12}\u{ff13}\u{ff14}\u{ff15}\u{ff16}",
            "\u{661}\u{662}\u{663}",
        ] {
            assert!(!valid_code(code), "{code}");
        }
        let address = |value| serde_json::from_value::<EmailAddressInput>(value).is_ok();
        assert!(address(
            serde_json::json!({ "email": "person@example.com" })
        ));
        assert!(!address(
            serde_json::json!({ "email": "person@example.com", "password": "eight888" })
        ));
        let code = |value| serde_json::from_value::<EmailCodeInput>(value).is_ok();
        assert!(code(
            serde_json::json!({ "email": "person@example.com", "code": "012345" })
        ));
        assert!(!code(serde_json::json!({ "email": "person@example.com" })));
        assert!(!code(
            serde_json::json!({ "email": "person@example.com", "code": "012345", "create": true })
        ));
    }

    /// A service on this machine that gives each request the next answer, and
    /// hands back the head and the body of everything it was sent.
    fn stub_service(
        answers: Vec<(u16, String)>,
    ) -> (
        String,
        std::thread::JoinHandle<Vec<(String, serde_json::Value)>>,
    ) {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let base = format!("http://{}/", listener.local_addr().expect("address"));
        let served = std::thread::spawn(move || {
            answers
                .into_iter()
                .map(|(status, answer)| {
                    let (mut stream, _) = listener.accept().expect("connection");
                    let mut received = Vec::new();
                    let mut chunk = [0_u8; 1024];
                    let (head, body) = loop {
                        let count = stream.read(&mut chunk).expect("read");
                        assert!(count > 0, "the request ended early");
                        received.extend_from_slice(&chunk[..count]);
                        let text = String::from_utf8(received.clone()).expect("text");
                        let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                        let length = head
                            .lines()
                            .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length: ").map(str::to_string))
                            .and_then(|length| length.parse::<usize>().ok())
                            .expect("a length");
                        if body.len() == length {
                            break (head.to_string(), serde_json::from_str(body).expect("json"));
                        }
                    };
                    stream
                        .write_all(
                            format!(
                                "HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                                answer.len()
                            )
                            .as_bytes(),
                        )
                        .expect("answer");
                    (head, body)
                })
                .collect()
        });
        (base, served)
    }

    fn typed_code(code: &str) -> EmailCodeInput {
        EmailCodeInput {
            email: " Person@Example.com ".to_string(),
            code: code.to_string(),
        }
    }

    fn auth_diagnostics() -> String {
        let path = crate::state::state_directory()
            .expect("a test directory")
            .join(AUTH_DIAGNOSTICS_FILE);
        std::fs::read_to_string(path).unwrap_or_default()
    }

    #[tokio::test]
    async fn an_address_alone_asks_for_a_code_and_the_link_can_never_carry_a_session() {
        let (base, served) = stub_service(vec![(200, "{}".to_string()), (200, "{}".to_string())]);
        for _ in 0..2 {
            request_email_code(&base, " Person@Example.com ")
                .await
                .expect("the email went out");
        }
        let requests = served.join().expect("requests");
        for (head, body) in &requests {
            assert!(
                head.starts_with("POST /auth/v1/otp?redirect_to=https%3A%2F%2Fopenlimiter.com%2Fapp%3Femail%3Dcode HTTP/1.1\r\n"),
                "{head}"
            );
            assert!(head.to_ascii_lowercase().contains("\r\napikey:"));
            let challenge = body["code_challenge"].as_str().expect("a challenge");
            assert_eq!(
                URL_SAFE_NO_PAD.decode(challenge).expect("base64url").len(),
                32
            );
            /* The whole request: no password, and nothing that says who holds the verifier. */
            assert_eq!(
                *body,
                serde_json::json!({
                    "email": "person@example.com",
                    "create_user": true,
                    "code_challenge": challenge,
                    "code_challenge_method": "s256",
                })
            );
        }
        assert_ne!(
            requests[0].1["code_challenge"],
            requests[1].1["code_challenge"]
        );
        assert_eq!(auth_diagnostics(), "");
    }

    #[test]
    fn a_challenge_belongs_to_its_verifier() {
        let (verifier, challenge) = pkce_pair();
        assert_eq!(verifier.len(), 64);
        assert_eq!(
            challenge,
            URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
        );
        assert_ne!(verifier, pkce_pair().0);
    }

    #[tokio::test]
    async fn only_the_newer_login_can_finish() {
        let store = InMemorySecrets::new();
        let reply = |id: &str| serde_json::json!({
            "access_token": "a".repeat(32), "refresh_token": "r".repeat(12),
            "user": { "id": id, "email": typed_code("").email.trim() }
        }).to_string();
        let newer = uuid::Uuid::new_v4().to_string();
        let (first, served_first) = stub_service(vec![(200, reply(&uuid::Uuid::new_v4().to_string()))]);
        let (second, served_second) = stub_service(vec![(200, reply(&newer))]);
        let session = tokio::sync::Mutex::default();
        let (old, new) = tokio::join!(biased;
            verify_email_code(&first, &store, typed_code("123456"), &session),
            verify_email_code(&second, &store, typed_code("654321"), &session)
        );
        served_first.join().unwrap();
        served_second.join().unwrap();
        assert!(old.is_err(), "superseded login was saved");
        assert_eq!(serde_json::to_value(old.unwrap_err()).unwrap()["kind"], "login_replaced");
        assert!(new.unwrap().signed_in);
        assert_eq!(active_account_id(&store).unwrap(), newer);
    }

    #[tokio::test]
    async fn six_digits_end_in_the_session_every_other_way_in_saves() {
        let store = InMemorySecrets::new();
        persist_session(
            &store,
            &StoredSession {
                version: 2,
                account_id: "00000000-0000-4000-8000-000000000001".to_string(),
                email: "before@example.com".to_string(),
                access_token: "b".repeat(32),
                refresh_token: "b".repeat(12),
                expires_at: now_seconds() + 3_600,
            },
        )
        .expect("an earlier session");
        let (base, served) = stub_service(vec![(
            200,
            serde_json::json!({
                "access_token": "a".repeat(32),
                "refresh_token": "r".repeat(12),
                "expires_in": 3_600,
                "user": { "id": "00000000-0000-4000-8000-000000000002", "email": "person@example.com" },
            })
            .to_string(),
        )]);
        let status = verify_email_code(&base, &store, typed_code("012345"), &Default::default())
            .await
            .expect("signed in");
        assert!(status.signed_in);
        assert_eq!(status.email.as_deref(), Some("person@example.com"));
        let saved = stored_session(&store).expect("the new session");
        assert_eq!(saved.account_id, "00000000-0000-4000-8000-000000000002");
        assert_eq!(saved.refresh_token, "r".repeat(12));
        let (head, body) = served.join().expect("request").remove(0);
        assert!(
            head.starts_with("POST /auth/v1/verify HTTP/1.1\r\n"),
            "{head}"
        );
        assert_eq!(
            body,
            serde_json::json!({ "type": "email", "email": "person@example.com", "token": "012345" })
        );
    }

    #[tokio::test]
    async fn a_code_that_is_not_six_digits_never_leaves_this_machine() {
        let store = InMemorySecrets::new();
        /* Nothing listens here, so a request would answer as a network failure. */
        let failure = verify_email_code("http://127.0.0.1:1/", &store, typed_code("12 345"), &Default::default()).await;
        assert!(matches!(failure, Err(AccountFailure::InvalidInput)));
        let failure = request_email_code("http://127.0.0.1:1/", "nobody").await;
        assert!(matches!(failure, Err(AccountFailure::InvalidInput)));
    }

    #[tokio::test]
    async fn every_refusal_of_the_two_email_steps_has_its_own_closed_kind() {
        let refusal = |status: u16, code: &str, msg: &str| {
            (
                status,
                serde_json::json!({ "code": status, "error_code": code, "msg": msg }).to_string(),
            )
        };
        let too_soon = "For security purposes, you can only request this after 42 seconds.";
        let request = [
            (
                refusal(429, "over_email_send_rate_limit", too_soon),
                serde_json::json!({ "kind": "email_too_soon", "seconds": 42 }),
            ),
            (
                refusal(
                    429,
                    "over_email_send_rate_limit",
                    "For security purposes, you can only request this after 0 seconds.",
                ),
                serde_json::json!({ "kind": "email_too_soon", "seconds": 1 }),
            ),
            (
                refusal(
                    429,
                    "over_email_send_rate_limit",
                    "email rate limit exceeded",
                ),
                serde_json::json!({ "kind": "email_not_sent" }),
            ),
            (
                refusal(429, "over_request_rate_limit", "Request rate limit reached"),
                serde_json::json!({ "kind": "too_many_tries" }),
            ),
            (
                refusal(500, "unexpected_failure", "Error sending magic link email"),
                serde_json::json!({ "kind": "email_not_sent" }),
            ),
            (
                refusal(
                    400,
                    "email_address_not_authorized",
                    "Email address cannot be used",
                ),
                serde_json::json!({ "kind": "email_not_sent" }),
            ),
            (
                (502, "<html>bad gateway</html>".to_string()),
                serde_json::json!({ "kind": "email_not_sent" }),
            ),
            (
                refusal(422, "email_provider_disabled", "Email logins are disabled"),
                serde_json::json!({ "kind": "email_disabled" }),
            ),
            (
                refusal(422, "otp_disabled", "Signups not allowed for otp"),
                serde_json::json!({ "kind": "email_disabled" }),
            ),
            (
                refusal(
                    422,
                    "signup_disabled",
                    "Signups not allowed for this instance",
                ),
                serde_json::json!({ "kind": "signup_disabled" }),
            ),
            (
                refusal(
                    400,
                    "email_address_invalid",
                    "Email address person@example.com is invalid",
                ),
                serde_json::json!({ "kind": "invalid_input" }),
            ),
            (
                refusal(400, "validation_failed", "Unable to validate email address"),
                serde_json::json!({ "kind": "invalid_input" }),
            ),
        ];
        let (answers, kinds): (Vec<_>, Vec<_>) = request.into_iter().unzip();
        let (base, served) = stub_service(answers);
        for kind in kinds {
            let failure = request_email_code(&base, "person@example.com")
                .await
                .expect_err("refused");
            assert_eq!(serde_json::to_value(failure).expect("failure"), kind);
        }
        served.join().expect("requests");

        let store = InMemorySecrets::new();
        let verify = [
            (
                refusal(403, "otp_expired", "Token has expired or is invalid"),
                serde_json::json!({ "kind": "code_refused" }),
            ),
            (
                refusal(429, "over_request_rate_limit", "Request rate limit reached"),
                serde_json::json!({ "kind": "too_many_tries" }),
            ),
            (
                (429, "slow down".to_string()),
                serde_json::json!({ "kind": "too_many_tries" }),
            ),
            (
                refusal(403, "user_banned", "User is banned"),
                serde_json::json!({ "kind": "user_banned" }),
            ),
            (
                refusal(500, "unexpected_failure", "Database error finding user"),
                serde_json::json!({ "kind": "authentication", "error_code": "unexpected_failure" }),
            ),
            (
                (200, "{}".to_string()),
                serde_json::json!({ "kind": "authentication" }),
            ),
        ];
        let (answers, kinds): (Vec<_>, Vec<_>) = verify.into_iter().unzip();
        let (base, served) = stub_service(answers);
        for kind in kinds {
            let failure = verify_email_code(&base, &store, typed_code("012345"), &Default::default())
                .await
                .expect_err("refused");
            assert_eq!(serde_json::to_value(failure).expect("failure"), kind);
        }
        served.join().expect("requests");
        assert_eq!(store.stored_count(), 0);

        for failure in [
            request_email_code("http://127.0.0.1:1/", "person@example.com")
                .await
                .expect_err("nobody listens"),
            verify_email_code("http://127.0.0.1:1/", &store, typed_code("012345"), &Default::default())
                .await
                .expect_err("nobody listens"),
        ] {
            assert!(matches!(failure, AccountFailure::Network));
        }

        /* The log names the step and the code of the refusal, never who asked,
        what they typed or what the service said. */
        let log = auth_diagnostics();
        assert_eq!(log.lines().count(), 20);
        for expected in [
            "\"stage\":\"request\"",
            "\"stage\":\"exchange\"",
            "over_email_send_rate_limit",
            "otp_expired",
        ] {
            assert!(log.contains(expected), "{expected}");
        }
        for private in [
            "person",
            "example.com",
            "012345",
            "seconds",
            "42 ",
            "Token",
            "html",
        ] {
            assert!(!log.contains(private), "{private} reached the log");
        }
    }

    #[test]
    fn configured_provider_list_is_bounded_and_excludes_manual() {
        assert_eq!(
            normalize_configured_providers(vec![
                "codex".to_string(),
                "CODEX".to_string(),
                "gemini-cli".to_string(),
                "MANUAL".to_string(),
                "OTHER".to_string(),
            ]),
            vec!["CODEX".to_string(), "GEMINI_CLI".to_string()]
        );
        assert_eq!(
            normalize_configured_providers(vec!["antigravity".to_string()]),
            vec!["ANTIGRAVITY".to_string()]
        );
    }

    #[test]
    fn desktop_sync_retires_v2_antigravity_and_uploads_statusline_rows() {
        let now = time::OffsetDateTime::parse(
            "2026-09-07T12:00:00Z",
            &time::format_description::well_known::Rfc3339,
        )
        .expect("a clock");
        let configured = ["ANTIGRAVITY".to_string()]
            .into_iter()
            .collect::<HashSet<_>>();
        let snapshot = serde_json::json!({
            "provider": "ANTIGRAVITY", "meter": "FIVE_HOUR", "unit": "PERCENT",
            "kind": "quota_percent", "value": 27.0, "accountId": "antigravity-personal",
            "window": { "kind": "rolling", "durationSeconds": 18000 }, "resetAt": null,
            "source": "native_payload", "precision": "exact",
            "observedAt": "2026-09-07T11:59:30.000Z", "expiresAt": "2026-09-07T12:00:30.000Z",
            "provenance": { "sourceKind": "statusline_payload", "observedVia": "antigravity_cli_statusline" },
            "labels": { "credentialOrigin": "official-local-tool", "dataInterfaceStatus": "native-statusline-payload", "automationRisk": "low", "verification": "UNVERIFIED" }
        });
        let old = serde_json::json!({ "version": 2, "snapshots": [snapshot.clone()] }).to_string();
        let current = serde_json::json!({ "version": 3, "snapshots": [snapshot] }).to_string();
        assert!(
            usage_samples_from_cache_text(&InMemorySecrets::new(), &old, &configured, "2026-09-07T12:00:00.000Z", now)
                .expect("old cache migrates")
                .is_empty()
        );
        let rows =
            usage_samples_from_cache_text(&InMemorySecrets::new(), &current, &configured, "2026-09-07T12:00:00.000Z", now)
                .expect("current cache migrates");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].provider, "ANTIGRAVITY");
    }

    #[test]
    fn a_cursor_only_upload_envelope_contains_cursor() {
        let now = time::OffsetDateTime::parse(
            "2026-09-07T12:00:00Z",
            &time::format_description::well_known::Rfc3339,
        )
        .expect("a clock");
        let document = serde_json::json!({ "snapshots": [{
            "provider": "CURSOR", "meter": "MONTHLY", "unit": "PERCENT", "value": 31.0,
            "accountId": "cursor-personal", "resetAt": "2026-10-01T00:00:00.000Z",
            "observedAt": "2026-09-07T11:59:30.000Z", "expiresAt": "2026-09-07T12:14:30.000Z"
        }]});
        let configured = normalize_configured_providers(vec!["cursor".to_string()])
            .into_iter()
            .collect::<HashSet<_>>();
        let rows =
            usage_samples_from_cache(&document, &configured, "2026-09-07T12:00:00.000Z", now)
                .expect("Cursor rows");
        let envelope = build_envelope(
            EnvelopeIdentity {
                device_id: "9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46",
                event_id: "3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72",
                previous_sequence: 0,
                observed_at: "2026-09-07T12:00:00.000Z",
                client_version: "2.0.3",
            },
            rows,
            Vec::new(),
        );

        assert_eq!(envelope.usage_samples.len(), 1);
        assert_eq!(envelope.usage_samples[0].provider, "CURSOR");
    }

    #[test]
    fn sync_consent_refused_by_the_store_stays_unreadable_after_restart() {
        struct Locked;
        impl SecretStore for Locked {
            fn read_secret(&self, _: &str) -> Result<Zeroizing<String>, CredentialError> {
                Err(CredentialError::Store)
            }
            fn store_secret(&self, _: &str, _: &str) -> Result<(), CredentialError> {
                Err(CredentialError::Store)
            }
            fn delete_secret(&self, _: &str) -> Result<(), CredentialError> {
                panic!("migration must not remove the old choice")
            }
        }
        assert!(!migrate_sync_settings(&Locked), "a locked store counted as settled");
        assert!(!status_for(&Locked, true).sync_enabled, "locked store enabled sync");
        let restarted = status_for(&InMemorySecrets::new(), true);
        assert!(!restarted.sync_enabled);
        assert_eq!(serde_json::to_value(restarted).unwrap()["syncUnreadable"], true);
    }

    #[test]
    fn sync_consent_unknown_legacy_and_shared_values_never_enable_sync() {
        let store = InMemorySecrets::new();
        store.store_secret(SYNC_SETTING_CREDENTIAL_ID, "unknown").unwrap();
        assert!(!status_for(&store, true).sync_enabled, "unknown legacy choice enabled sync");
        store.store_secret(SYNC_SETTING_CREDENTIAL_ID, "true").unwrap();
        let path = crate::state::state_directory().unwrap().join("sync-consent.json");
        for raw in ["{", r#"{"version":1,"enabled":"false"}"#, r#"{"version":2,"enabled":true}"#] {
            std::fs::write(&path, raw).unwrap();
            let status = status_for(&store, true);
            assert!(!status.sync_enabled);
            assert_eq!(serde_json::to_value(status).unwrap()["syncUnreadable"], true);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
        }
        for enabled in [false, true] {
            std::fs::write(&path, "{").unwrap();
            assert_eq!(sync_choice(&store, Some(enabled)).unwrap(), enabled);
            assert_eq!(sync_choice(&store, None).unwrap(), enabled);
            assert_eq!(store.read_secret(SYNC_SETTING_CREDENTIAL_ID).unwrap().as_str(), enabled.to_string());
        }
    }

    fn cache_sync_reading(store: &dyn SecretStore) {
        let dir = crate::state::state_directory().unwrap();
        let at = crate::cache_write::policy_iso(crate::connections::now_epoch_ms());
        let row = serde_json::json!({
            "provider": "ANTIGRAVITY", "meter": "FIVE_HOUR", "unit": "PERCENT",
            "kind": "quota_percent", "value": 27.0, "accountId": "antigravity-personal",
            "window": { "kind": "rolling", "durationSeconds": 18000 }, "resetAt": null,
            "source": "native_payload", "precision": "exact",
            "observedAt": at, "expiresAt": at,
            "provenance": { "sourceKind": "statusline_payload", "observedVia": "antigravity_cli_statusline" },
            "labels": { "credentialOrigin": "official-local-tool", "dataInterfaceStatus": "native-statusline-payload", "automationRisk": "low", "verification": "UNVERIFIED" }
        });
        std::fs::write(dir.join("openlimiter-cache.json"),
            serde_json::json!({"version":3, "snapshots":[row]}).to_string()).unwrap();
        save_configured_providers(store, vec!["antigravity".into()]).unwrap();
    }

    fn publish_for_sync() -> tauri::App<tauri::test::MockRuntime> {
        let app = tauri::test::mock_builder()
            .build(tauri::generate_context!(test = true)).unwrap();
        crate::desktop_view::test_cache(app.handle()).unwrap();
        app
    }

    #[tokio::test]
    async fn first_upload_waits_for_the_first_published_view() {
        let app = tauri::test::mock_builder()
            .manage(crate::desktop_view::DesktopView::default())
            .build(tauri::generate_context!(test = true)).unwrap();
        let store = InMemorySecrets::new();
        cache_sync_reading(&store);
        let mut first = Box::pin(sync_timer(app.handle().clone()));
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut first).await.is_err());
        crate::desktop_view::test_cache(app.handle()).unwrap();
        let mut timer = first.await;
        tokio::time::timeout(Duration::from_secs(1), timer.tick()).await.unwrap();
        let upload = prepare_upload(app.handle(), &store, "device", false, false).unwrap().unwrap();
        assert_eq!(upload.1.usage_samples.len(), 1);
    }

    #[test]
    fn the_upload_cannot_get_ahead_of_the_published_window() {
        let store = InMemorySecrets::new();
        let app = publish_for_sync();
        cache_sync_reading(&store);
        let prepare = || prepare_upload(app.handle(), &store, "device", false, false).unwrap();
        assert!(prepare().is_none(), "unpublished reading reached sync");
        crate::desktop_view::test_cache(app.handle()).unwrap();
        assert_eq!(prepare().unwrap().1.usage_samples.len(), 1);
        std::fs::remove_file(crate::state::state_directory().unwrap().join("openlimiter-cache.json")).unwrap();
        assert!(prepare().is_none(), "withdrawn reading reached sync");
    }

    #[test]
    fn sync_consent_keeps_the_configured_list_in_the_store_and_respects_switches_after_a_cache_write() {
        let store = InMemorySecrets::new();
        cache_sync_reading(&store);
        let dir = crate::state::state_directory().unwrap();
        let at = now_rfc3339().unwrap();
        assert_eq!(sync_rows(&store, &at, true).unwrap().0.len(), 1);
        let switches = crate::provider_switches::ProviderSwitches::at(Some(dir.clone()));
        switches.set(crate::provider_detection::DetectedProviderId::Antigravity, false).unwrap();
        assert!(sync_rows(&store, &at, true).unwrap().0.is_empty(), "disabled provider escaped");
        assert!(uploaded_usage_accounts(&store).is_empty());
        assert_eq!(store.read_secret(CONFIGURED_PROVIDERS_CREDENTIAL_ID).unwrap().as_str(), r#"["ANTIGRAVITY"]"#);
    }

    #[test]
    fn sync_selects_the_latest_observation_even_when_usage_decreased() {
        let now = time::OffsetDateTime::now_utc();
        let mut row = serde_json::json!({
            "provider": "CODEX", "meter": "FIVE_HOUR", "accountId": "login",
            "unit": "PERCENT", "value": 88, "observedAt": "2026-09-07T11:58:00.000Z"
        });
        let older = row.clone();
        row["value"] = 9.into();
        row["observedAt"] = "2026-09-07T11:59:00.000Z".into();
        let samples = usage_samples_from_cache(&serde_json::json!({"snapshots":[row, older]}),
            &HashSet::from(["CODEX".to_owned()]), "2026-09-07T12:00:00.000Z", now).unwrap();
        assert_eq!(samples.len(), 1);
        assert_eq!(samples[0].usage_percent, Some(9.0));
    }

    #[test]
    fn sync_consent_uploads_legacy_and_current_readings_under_one_resolved_id() {
        use crate::connections::{ConnectionRecord, ConnectionsStore};
        let store = InMemorySecrets::new();
        cache_sync_reading(&store);
        let dir = crate::state::state_directory().unwrap();
        let cache = dir.join("openlimiter-cache.json");
        let account = crate::provider_detection::provider_singleton_account_id(
            crate::provider_detection::DetectedProviderId::Grok);
        let mut document: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&cache).unwrap()).unwrap();
        let mut stored = document["snapshots"][0].clone();
        let row = &mut stored;
        row["provider"] = "GROK".into();
        row["meter"] = "WEEKLY".into();
        row["window"]["durationSeconds"] = 604800.into();
        row["accountId"] = account.clone().into();
        row["provenance"] = serde_json::json!({ "sourceKind": "provider_api", "observedVia": "grok_billing" });
        let mut collected = stored.clone();
        collected["accountId"] = "grok-connection".into();
        document["snapshots"] = serde_json::json!([stored, collected]);
        std::fs::write(&cache, document.to_string()).unwrap();
        save_configured_providers(&store, vec!["grok".into()]).unwrap();
        assert!(uploaded_usage_accounts(&store).is_empty(), "nothing vouches for this account yet");

        let connections = ConnectionsStore::at(Some(dir));
        let record: ConnectionRecord = serde_json::from_value(serde_json::json!({
            "id": "grok-connection", "provider_id": "grok", "reader_id": "grok_usage",
            "credential_kind": "grok_session", "account_alias": "Mine", "masked_label": "sk-········cdef", "created_at": 1_770_000_000_000_u64,
            "base_seconds": crate::reader_registry::ReaderId::GrokUsage.base_seconds(), "status": "READY_TO_ENABLE", "legacy_grandfathered": false
        })).unwrap();
        connections.insert(record).unwrap();
        assert_eq!(uploaded_usage_accounts(&store), [account.clone()]);
        document["snapshots"].as_array_mut().unwrap().remove(0);
        std::fs::write(&cache, document.to_string()).unwrap();
        assert_eq!(uploaded_usage_accounts(&store), [account.clone()]);
        document["suppressions"] = serde_json::json!([{
            "provider": "GROK", "accountId": account, "reason": "drift",
            "suppressedAt": document["snapshots"][0]["observedAt"]
        }]);
        std::fs::write(&cache, document.to_string()).unwrap();
        assert!(uploaded_usage_accounts(&store).is_empty(), "drift under the resolved id must hide the old row");
        let aliases = crate::data_rules::saved_policy(&connections.list().unwrap(), &store, &mut Default::default());
        let writer = crate::cache_write::CacheWriter::at_state_directory();
        crate::native_snapshot::prune_cache(&writer, crate::connections::now_epoch_ms(), &aliases).unwrap();
        let migrated = std::fs::read_to_string(&cache).unwrap();
        assert!(!migrated.contains("grok-connection"));
        assert!(migrated.contains(&account));
        assert!(uploaded_usage_accounts(&store).is_empty());
        document["suppressions"] = serde_json::json!([]);
        std::fs::write(&cache, document.to_string()).unwrap();
        connections.set_user_paused("grok-connection", true, true).unwrap();
        assert!(uploaded_usage_accounts(&store).is_empty(), "a paused account was uploaded");

        let mut sibling = connections.set_user_paused("grok-connection", false, true).unwrap();
        sibling.id = "keeper".into();
        connections.insert(sibling).unwrap();
        let records = connections.apply_plan(false, &["keeper".into()]).unwrap();
        assert_eq!(records[0].pause_reason, Some(crate::connections::PauseReason::PausedByPlan));
        let mut active = Default::default();
        let aliases = crate::data_rules::saved_policy(&records, &store, &mut active);
        let rows = crate::native_snapshot::surface_snapshots(Some(&document.to_string()), &aliases).unwrap();
        let shown = crate::data_rules::project(rows, crate::connections::now_epoch_ms() as i64, &active, &Default::default());
        assert_eq!(shown.snapshots.len(), 1, "the plan pause hid the active sibling");
        assert_eq!(uploaded_usage_accounts(&store), [account.clone()]);
        connections.remove("keeper").unwrap();
        assert!(uploaded_usage_accounts(&store).is_empty(), "the plan pause had no witness");
        crate::data_rules::saved_policy(&connections.list().unwrap(), &store, &mut active);
        assert!(active["GROK"].contains(&account), "the plan pause erased detection");
    }

    #[test]
    fn sync_refuses_an_invalid_cache_instead_of_uploading_an_empty_account() {
        let store = InMemorySecrets::new();
        cache_sync_reading(&store);
        std::fs::write(crate::state::state_directory().unwrap().join("openlimiter-cache.json"), "{").unwrap();
        assert!(matches!(sync_rows(&store, &now_rfc3339().unwrap(), false), Err(AccountFailure::Storage)));
    }

    #[test]
    fn sync_consent_an_unreadable_configured_list_cannot_authorize_cached_rows() {
        let store = InMemorySecrets::new();
        cache_sync_reading(&store);
        assert_eq!(uploaded_usage_accounts(&store), ["antigravity-personal"]);
        store.store_secret(CONFIGURED_PROVIDERS_CREDENTIAL_ID, "{").unwrap();
        assert!(uploaded_usage_accounts(&store).is_empty(), "unreadable list authorized a cached row");
        store.delete_secret(CONFIGURED_PROVIDERS_CREDENTIAL_ID).unwrap();
        assert!(uploaded_usage_accounts(&store).is_empty());
    }

    #[tokio::test]
    async fn sync_consent_off_during_device_renewal_stops_the_repeat() {
        let store = InMemorySecrets::new();
        cache_sync_reading(&store);
        assert!(sync_choice(&store, None).unwrap());
        let mut sent = 0;
        let mut renewed = false;
        let app = publish_for_sync();
        let result = upload_snapshot(
            app.handle(), &store, "device", Some("old".into()),
            |_, _| {
                sent += 1;
                std::future::ready(Ok((401, serde_json::Value::Null)))
            },
            || {
                renewed = true;
                assert!(!sync_choice(&store, Some(false)).unwrap());
                std::future::ready(Ok("fresh".into()))
            },
        ).await;
        assert!(renewed, "401 did not renew the device token");
        assert_eq!(sent, 1, "sent after sync was turned off");
        assert!(!result.unwrap());
        assert_eq!(load_cursor(&store, "device"), SyncCursor::new("device"));
    }

    #[tokio::test]
    async fn sync_consent_distinguishes_a_device_refusal_from_a_lost_reply() {
        for (first, renewed, second, expected_sends, pending) in [
            (401, false, None, 1, false),
            (401, true, Some(401), 2, false),
            (401, true, None, 2, true),
            (200, false, None, 1, false),
        ] {
            let store = InMemorySecrets::new();
            cache_sync_reading(&store);
            assert!(sync_choice(&store, None).unwrap());
            let mut sent = 0;
            let mut renewals = 0;
            let app = publish_for_sync();
            let result = upload_snapshot(
                app.handle(), &store, "device", Some("old".into()),
                |_, _| {
                    sent += 1;
                    let status = if sent == 1 { Some(first) } else { second };
                    std::future::ready(match status {
                        Some(200) => Ok((200, serde_json::json!({"accepted":true,"entitlement":"expired"}))),
                        Some(status) => Ok((status, serde_json::Value::Null)),
                        None => Err(AccountFailure::Network),
                    })
                },
                || {
                    renewals += 1;
                    std::future::ready(if renewed { Ok("fresh".into()) } else { Err(AccountFailure::Network) })
                },
            ).await;
            assert_eq!((sent, renewals), (expected_sends, 1));
            assert_eq!(matches!(result, Ok(true)), first == 200);
            let cursor = load_cursor(&store, "device");
            assert_eq!(cursor.sequence, u64::from(first == 200));
            assert_eq!(cursor.pending_event_id.is_some(), pending, "wrong pending state after device renewal");
        }
    }

    #[tokio::test]
    async fn an_upload_whose_rows_were_all_left_out_is_settled_but_not_sent() {
        for (counts, sent) in [
            (serde_json::json!({}), true),
            (serde_json::json!({"usage_rows":1}), true),
            (serde_json::json!({"usage_rows":1,"api_spend_rows":0,"skipped":{"api_spend_feature_required":2}}), true),
            (serde_json::json!({"usage_rows":0,"api_spend_rows":1}), true),
            (serde_json::json!({"usage_rows":0,"api_spend_rows":0,"skipped":{"duplicate_spend":1}}), false),
        ] {
            let store = InMemorySecrets::new();
            cache_sync_reading(&store);
            assert!(sync_choice(&store, None).unwrap());
            let mut body = counts.clone();
            body["accepted"] = true.into();
            let app = publish_for_sync();
            let result = upload_snapshot(
                app.handle(), &store, "device", None,
                |_, _| std::future::ready(Ok((200, body.clone()))),
                || std::future::ready(Err(AccountFailure::Network)),
            ).await;
            assert_eq!(result.unwrap(), sent, "{counts}");
            assert_eq!(load_cursor(&store, "device").sequence, 1, "the server took the sequence");
        }
    }

    #[tokio::test]
    async fn sync_consent_retries_identical_bytes_then_renews_and_reconciles() {
        let store = InMemorySecrets::new();
        cache_sync_reading(&store);
        assert!(sync_choice(&store, None).unwrap());
        let mut sent = Vec::new();
        let app = publish_for_sync();
        let result = upload_snapshot(
            app.handle(), &store, "device", Some("old".into()),
            |token, payload| {
                sent.push((token.unwrap().to_string(), payload));
                std::future::ready(match sent.len() {
                    1 => Err(AccountFailure::Network),
                    2 => Ok((401, serde_json::Value::Null)),
                    3 => Ok((409, serde_json::json!({"current_sequence":4}))),
                    4 => Ok((200, serde_json::json!({"accepted":true}))),
                    _ => panic!("unexpected repeat"),
                })
            },
            || std::future::ready(Ok("fresh".into())),
        ).await;
        assert_eq!(sent.len(), 4, "expected a retry, a renewal and a reconciliation");
        assert!(result.unwrap());
        assert_eq!(sent[0], sent[1]);
        assert_eq!(sent[1].1, sent[2].1);
        assert_eq!(sent[0].0, "old");
        assert_eq!(sent[2].0, "fresh");
        assert_eq!(sent[3].0, "fresh");
        let last: serde_json::Value = serde_json::from_slice(&sent[3].1).unwrap();
        assert_eq!(last["previous_sequence"], 4);
        assert_eq!(load_cursor(&store, "device").sequence, 5);
    }

    #[tokio::test]
    async fn sync_consent_off_drops_pending_and_recovers_a_lost_acceptance() {
        let store = InMemorySecrets::new();
        cache_sync_reading(&store);
        let cursor = SyncCursor::new("9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46").settled(3);
        save_cursor(&store, &cursor).unwrap();
        let app = publish_for_sync();
        let prepare = |retry| prepare_upload(app.handle(), &store, &cursor.device_id, false, retry).unwrap();
        let (_, pending) = prepare(false).unwrap();
        save_cursor(&store, &cursor.awaiting(&pending)).unwrap();
        assert_eq!(prepare(true).unwrap().1, pending);
        let terminal = crate::state::state_directory().unwrap().join(CLI_CURSOR_FILE);
        std::fs::write(&terminal, serde_json::json!({
            "version":1, "deviceId":"terminal", "sequence":2, "pendingSequence":3,
            "pendingEventId":"event", "pendingObservedAt":pending.observed_at, "pendingDigest":"digest"
        }).to_string()).unwrap();
        store.store_secret(SYNC_SETTING_CREDENTIAL_ID, "false").unwrap();
        assert!(!sync_snapshot(app.handle(), &store).await.unwrap());
        let cleared = load_cursor(&store, &cursor.device_id);
        assert_eq!(cleared, cursor, "off kept a pending desktop event");
        assert_eq!(serde_json::from_str::<serde_json::Value>(&std::fs::read_to_string(terminal).unwrap()).unwrap(),
            serde_json::json!({"version":1, "deviceId":"terminal", "sequence":2}));
        assert!(sync_choice(&store, Some(true)).unwrap());
        assert!(prepare(true).is_none());
        let (_, fresh) = prepare(false).unwrap();
        assert_ne!(fresh.event_id, pending.event_id);
        assert_eq!(fresh.previous_sequence, 3);
        let recovered = cursor_after(&cleared,
            sync_outcome(409, &serde_json::json!({"current_sequence":4}), fresh.sequence));
        save_cursor(&store, &recovered).unwrap();
        let (_, next) = prepare(false).unwrap();
        assert_eq!((next.previous_sequence, next.sequence), (4, 5));
        assert_ne!(next.event_id, pending.event_id);
        assert_eq!(cursor_after(&recovered, sync_outcome(200, &serde_json::json!({"accepted":true}), next.sequence)).sequence, 5);
    }

    #[test]
    fn sync_consent_off_retires_legacy_terminal_sessions_even_on_restart() {
        let store = InMemorySecrets::new();
        let directory = crate::state::state_directory().unwrap();
        let old = directory.join("openlimiter-session.json");
        let current = directory.join("openlimiter-cli-session.json");
        std::fs::write(&current, "current").unwrap();
        std::fs::write(&old, "{").unwrap();
        assert!(!sync_choice(&store, Some(false)).unwrap());
        assert!(!old.exists());
        std::fs::write(&old, "{").unwrap();
        migrate_sync_settings(&store);
        assert!(!old.exists());
        assert_eq!(std::fs::read_to_string(current).unwrap(), "current");
        std::fs::create_dir(&old).unwrap();
        migrate_sync_settings(&store);
        let status = serde_json::to_value(status_for(&store, true)).unwrap();
        assert_eq!(status["legacySyncWarning"], true);
        assert_eq!(status["syncEnabled"], false);
    }

    #[test]
    fn sync_consent_resets_torn_cursors_but_refuses_a_directory() {
        let store = InMemorySecrets::new();
        let file = crate::state::state_directory().unwrap().join(CLI_CURSOR_FILE);
        for enabled in [false, true] {
            std::fs::write(&file, "{").unwrap();
            store.store_secret(SYNC_CURSOR_CREDENTIAL_ID, "{").unwrap();
            assert_eq!(sync_choice(&store, Some(enabled)).unwrap(), enabled);
            assert_eq!(load_cursor(&store, "device").sequence, 0);
            assert!(!read_consent(file.parent().unwrap()).unwrap().unwrap().reset_desktop);
        }
        if file.exists() {
            std::fs::remove_file(&file).unwrap();
        }
        std::fs::create_dir(&file).unwrap();
        assert!(sync_choice(&store, Some(true)).is_err());
        assert!(sync_choice(&store, Some(false)).is_err());
        assert!(sync_choice(&store, Some(true)).is_err());
    }

    #[test]
    fn removal_during_cursor_save_stops_the_spend_upload() {
        struct Removing(InMemorySecrets);
        impl SecretStore for Removing {
            fn read_secret(&self, id: &str) -> Result<Zeroizing<String>, CredentialError> {
                self.0.read_secret(id)
            }
            fn store_secret(&self, id: &str, text: &str) -> Result<(), CredentialError> {
                self.0.store_secret(id, text)?;
                if id == SYNC_CURSOR_CREDENTIAL_ID && serde_json::from_str::<SyncCursor>(text).unwrap().pending_event_id.is_some() {
                    let path = crate::state::state_directory().unwrap().join("api-spend-v1.json");
                    let mut doc: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                    doc["sources"].as_array_mut().unwrap().remove(0);
                    std::fs::write(path, doc.to_string()).unwrap();
                }
                Ok(())
            }
            fn delete_secret(&self, id: &str) -> Result<(), CredentialError> {
                self.0.delete_secret(id)
            }
        }
        let store = Removing(InMemorySecrets::new());
        let path = crate::state::state_directory().unwrap().join("api-spend-v1.json");
        std::fs::write(&path, include_str!("../tests/fixtures/api-spend-v1-2.0.2.json")).unwrap();
        save_configured_providers(&store, vec!["openrouter".into()]).unwrap();
        assert!(sync_choice(&store, Some(true)).unwrap());
        let device = uuid::Uuid::new_v4().to_string();
        let app = publish_for_sync();
        let before = crate::api_spend::synced_spend_samples(8);
        let sent = post_envelope(app.handle(), &store, &device, false, false, |_, _, _| ()).unwrap();
        let after = crate::api_spend::synced_spend_samples(8);
        assert!(!after.is_empty());
        assert_eq!(before.len(), after.len() + 1, "no pending spend upload");
        assert!(sent.is_none(), "request started after source removal");
        assert!(load_cursor(&store, &device).pending_event_id.is_none());

        let started = post_envelope(app.handle(), &store.0, &device, false, false, |_, _, _| ()).unwrap();
        assert!(started.is_some());
        assert!(SPEND_SEND.try_lock().is_err(), "removal could pass a queued send");
        drop(started);
        assert!(SPEND_SEND.try_lock().is_ok());
    }

    #[test]
    fn sync_consent_rechecks_after_saving_the_pending_cursor() {
        struct Interrupted(InMemorySecrets);
        impl SecretStore for Interrupted {
            fn read_secret(&self, id: &str) -> Result<Zeroizing<String>, CredentialError> {
                self.0.read_secret(id)
            }
            fn store_secret(&self, id: &str, text: &str) -> Result<(), CredentialError> {
                self.0.store_secret(id, text)?;
                if id == SYNC_CURSOR_CREDENTIAL_ID && serde_json::from_str::<SyncCursor>(text).unwrap().pending_event_id.is_some() {
                    let dir = crate::state::state_directory().unwrap();
                    std::fs::remove_dir_all(dir.join("openlimiter.lock")).unwrap();
                    std::fs::write(dir.join(SYNC_CONSENT_FILE), r#"{"version":1,"enabled":false}"#).unwrap();
                }
                Ok(())
            }
            fn delete_secret(&self, id: &str) -> Result<(), CredentialError> {
                self.0.delete_secret(id)
            }
        }
        let store = Interrupted(InMemorySecrets::new());
        cache_sync_reading(&store);
        assert!(sync_choice(&store, Some(true)).unwrap());
        let device = "9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46";
        let app = publish_for_sync();
        let sent = post_envelope(app.handle(), &store, device, false, false, |_, _, _| ()).unwrap();
        assert!(sent.is_none(), "request started after Off");
        assert!(load_cursor(&store, device).pending_event_id.is_none());
    }

    #[test]
    fn sync_consent_terminal_off_then_on_while_closed_cancels_the_desktop_retry() {
        let store = InMemorySecrets::new();
        cache_sync_reading(&store);
        let id = "9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46";
        let app = publish_for_sync();
        let (cursor, pending) = prepare_upload(app.handle(), &store, id, false, false).unwrap().unwrap();
        save_cursor(&store, &cursor.awaiting(&pending)).unwrap();
        let file = crate::state::state_directory().unwrap().join(SYNC_CONSENT_FILE);
        std::fs::write(&file, r#"{"version":1,"enabled":true,"resetDesktop":true}"#).unwrap();
        migrate_sync_settings(&store);
        assert_eq!(load_cursor(&store, id), cursor);
        assert!(sync_choice(&store, None).unwrap());
        assert!(prepare_upload(app.handle(), &store, id, false, true).unwrap().is_none());
        assert!(!read_consent(file.parent().unwrap()).unwrap().unwrap().reset_desktop);
    }

    #[test]
    fn sync_consent_startup_migrates_in_the_background() {
        let setup = include_str!("lib.rs").split_once(".setup(|app|").unwrap().1;
        let (before, worker) = setup.split_once("spawn_blocking(move || {").unwrap();
        assert!(!before.contains("account::settle_sync_choice"), "migration blocks window setup");
        assert!(worker.split_once("})").unwrap().0.contains("account::settle_sync_choice"));
    }

    #[test]
    fn sync_consent_startup_mirrors_a_terminal_choice_for_downgrade() {
        let store = InMemorySecrets::new();
        store.store_secret(SYNC_SETTING_CREDENTIAL_ID, "false").unwrap();
        let file = crate::state::state_directory().unwrap().join(SYNC_CONSENT_FILE);
        std::fs::write(file, r#"{"version":1,"enabled":true,"resetDesktop":true}"#).unwrap();
        migrate_sync_settings(&store);
        assert_eq!(store.read_secret(SYNC_SETTING_CREDENTIAL_ID).unwrap().as_str(), "true",
            "downgrade kept the old choice");
    }

    #[test]
    fn sync_consent_off_chosen_in_an_older_version_stays_off_after_the_update() {
        let store = InMemorySecrets::new();
        assert!(sync_choice(&store, Some(true)).unwrap());
        migrate_sync_settings(&store);
        assert!(sync_choice(&store, None).unwrap(), "an agreed On was undone");
        // 2.1.14 writes only its own copy.
        store.store_secret(SYNC_SETTING_CREDENTIAL_ID, "false").unwrap();
        migrate_sync_settings(&store);
        assert!(!sync_choice(&store, None).unwrap(), "an update turned sync back on");
        // Off here is never undone by a copy that says On.
        store.store_secret(SYNC_SETTING_CREDENTIAL_ID, "true").unwrap();
        migrate_sync_settings(&store);
        assert!(!sync_choice(&store, None).unwrap());
        assert_eq!(store.read_secret(SYNC_SETTING_CREDENTIAL_ID).unwrap().as_str(), "false");
    }

    #[test]
    fn sync_consent_waits_for_its_copy_before_it_is_settled() {
        struct Refusing(InMemorySecrets);
        impl SecretStore for Refusing {
            fn read_secret(&self, id: &str) -> Result<zeroize::Zeroizing<String>, CredentialError> { self.0.read_secret(id) }
            fn store_secret(&self, _: &str, _: &str) -> Result<(), CredentialError> { Err(CredentialError::Store) }
            fn delete_secret(&self, id: &str) -> Result<(), CredentialError> { self.0.delete_secret(id) }
        }
        let store = Refusing(InMemorySecrets::new());
        store.0.store_secret(SYNC_SETTING_CREDENTIAL_ID, "false").unwrap();
        assert!(sync_choice(&store, Some(true)).unwrap());
        // The copy still says Off, but nobody chose that, so On holds.
        migrate_sync_settings(&store);
        assert!(sync_choice(&store, None).unwrap());
        migrate_sync_settings(&store.0);
        assert!(sync_choice(&store.0, None).unwrap());
        assert_eq!(store.0.read_secret(SYNC_SETTING_CREDENTIAL_ID).unwrap().as_str(), "true");
    }

    #[test]
    fn sync_consent_legacy_off_wins_once_then_the_file_wins() {
        let store = InMemorySecrets::new();
        store.store_secret(SYNC_SETTING_CREDENTIAL_ID, "false").unwrap();
        assert!(!status_for(&store, true).sync_enabled);
        store.store_secret(SYNC_SETTING_CREDENTIAL_ID, "true").unwrap();
        assert!(!status_for(&store, true).sync_enabled, "legacy value overrode the file");
        let path = crate::state::state_directory().unwrap().join("sync-consent.json");
        std::fs::write(path, r#"{"version":1,"enabled":true}"#).unwrap();
        assert!(status_for(&store, true).sync_enabled);
    }

    #[test]
    fn sync_defaults_on_and_a_person_can_turn_it_off() {
        let store = InMemorySecrets::new();
        assert!(sync_choice(&store, None).unwrap());
        assert!(!sync_choice(&store, Some(false)).unwrap());
        assert!(!sync_choice(&store, None).unwrap());
        assert_eq!(store.read_secret(SYNC_SETTING_CREDENTIAL_ID).unwrap().as_str(), "false");
    }

    #[test]
    fn cached_session_remains_signed_in_when_the_backend_is_unreachable() {
        let store = InMemorySecrets::new();
        let session = StoredSession {
            version: 2,
            account_id: "00000000-0000-4000-8000-000000000001".to_string(),
            email: "person@example.com".to_string(),
            access_token: "a".repeat(32),
            refresh_token: "r".repeat(32),
            expires_at: now_seconds() + 3_600,
        };
        store
            .store_secret(
                ACCOUNT_CREDENTIAL_ID,
                &serde_json::to_string(&session).expect("session"),
            )
            .expect("cached session");

        let status = status_for(&store, false);
        assert!(status.signed_in);
        assert!(!status.backend_reachable);
        assert_eq!(status.email.as_deref(), Some("person@example.com"));
    }

    /// Microsoft travels as `azure` and asks for the one scope it needs.
    ///
    /// The wire value and the label disagreeing is deliberate: the service
    /// calls the Microsoft identity platform `azure`, and asking it for a
    /// provider called `microsoft` is asking for one it does not have. The
    /// scope is not optional either, because Microsoft returns no address
    /// without it and an account with no address cannot be alerted or
    /// recovered.
    #[test]
    fn microsoft_travels_as_azure_and_asks_for_an_address() {
        assert_eq!(OauthProvider::Azure.as_str(), "azure");
        assert_eq!(OauthProvider::Azure.scopes(), Some("email"));
        assert_eq!(OauthProvider::Google.scopes(), None);
        assert_eq!(OauthProvider::Github.scopes(), None);
        /* Every provider is a distinct wire value, and every one of them is
        the lowercase name the service publishes. */
        let mut wire: Vec<&str> = OauthProvider::ALL
            .iter()
            .map(|provider| provider.as_str())
            .collect();
        wire.sort_unstable();
        assert_eq!(wire, vec!["azure", "github", "google"]);
        assert_eq!(
            serde_json::from_str::<OauthProvider>("\"azure\"").expect("a wire value"),
            OauthProvider::Azure
        );
    }

    #[test]
    fn a_switched_off_provider_has_a_closed_failure_kind() {
        assert_eq!(
            serde_json::to_value(AccountFailure::ProviderDisabled)
                .expect("provider disabled failure"),
            serde_json::json!({ "kind": "provider_disabled" })
        );
    }

    #[test]
    fn the_pending_link_is_kept_for_one_attempt_and_cleared_with_it() {
        let mut login = LoginState::default();
        let first = login.advance();
        let url = "https://auth.example/authorize?provider=github";
        login.set_link(first, Some(url.into())).unwrap();
        assert_eq!(login.authorize.as_deref(), Some(url));
        let next = login.advance();
        assert_eq!(login.authorize, None);
        login.set_link(next, Some(url.into())).unwrap();
        assert!(matches!(login.set_link(first, None), Err(AccountFailure::LoginReplaced)));
        assert_eq!(login.authorize.as_deref(), Some(url));
        login.set_link(next, None).unwrap();
        assert_eq!(login.authorize, None);
    }

    #[test]
    fn only_the_service_refusal_reads_as_a_switched_off_provider() {
        assert!(provider_refused(
            reqwest::StatusCode::BAD_REQUEST,
            br#"{"code":400,"error_code":"validation_failed","msg":"Unsupported provider: provider is not enabled"}"#
        ));
        assert!(!provider_refused(
            reqwest::StatusCode::BAD_REQUEST,
            br#"{"code":400,"msg":"Bad redirect"}"#
        ));
        assert!(!provider_refused(reqwest::StatusCode::FOUND, b""));
        assert!(!provider_refused(
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            b"provider is not enabled"
        ));
    }

    #[test]
    fn an_account_switch_clears_the_previous_device_grant_before_save() {
        let store = InMemorySecrets::new();
        let previous = StoredSession {
            version: 2,
            account_id: "00000000-0000-4000-8000-000000000001".to_string(),
            email: "first@example.com".to_string(),
            access_token: "first-access-token-at-least-twenty".to_string(),
            refresh_token: "first-refresh-token-at-least-twenty".to_string(),
            expires_at: now_seconds() + 3_600,
        };
        persist_session(&store, &previous).expect("previous session");
        store
            .store_secret("openlimiter-pro-trust", "old-device-grant")
            .expect("old grant");

        let saved = save_session(
            &store,
            AuthResponse {
                access_token: Some("second-access-token-at-least-twenty".to_string()),
                refresh_token: Some("second-refresh-token-at-least-twenty".to_string()),
                expires_in: Some(3_600),
                user: Some(AuthUser {
                    id: Some("00000000-0000-4000-8000-000000000002".to_string()),
                    email: Some("second@example.com".to_string()),
                }),
            },
            Some(&previous),
        )
        .expect("switched session");
        assert_eq!(saved.account_id, "00000000-0000-4000-8000-000000000002");
        assert_eq!(
            store.read_secret("openlimiter-pro-trust"),
            Err(CredentialError::NotFound)
        );
        assert_eq!(store.stored_count(), 1);
    }

    #[test]
    fn the_refresh_token_lives_in_the_credential_store_and_nowhere_else() {
        /* The refresh token is the one value that can mint a new session, so
        it goes to the operating system credential store and to no file this
        window writes. One record holds the whole session; there is no second
        copy anywhere for a backup tool to pick up. */
        let store = InMemorySecrets::new();
        let saved = save_session(
            &store,
            AuthResponse {
                access_token: Some("an-access-token-at-least-twenty".to_string()),
                refresh_token: Some("a-refresh-token-at-least-twenty".to_string()),
                expires_in: Some(3_600),
                user: Some(AuthUser {
                    id: Some("00000000-0000-4000-8000-000000000001".to_string()),
                    email: Some("person@example.com".to_string()),
                }),
            },
            None,
        )
        .expect("a stored session");
        assert_eq!(saved.refresh_token, "a-refresh-token-at-least-twenty");
        assert_eq!(store.stored_count(), 1);

        let read_back = stored_session(&store).expect("the session survives a read back");
        assert_eq!(read_back.refresh_token, saved.refresh_token);
        assert_eq!(read_back.account_id, saved.account_id);

        /* And what the window is allowed to see carries neither token. */
        let visible = serde_json::to_string(&status_for(&store, true)).expect("the status");
        assert!(!visible.contains("a-refresh-token-at-least-twenty"));
        assert!(!visible.contains("an-access-token-at-least-twenty"));
    }

    #[test]
    fn a_supabase_v1_refresh_token_saves_and_loads() {
        let store = InMemorySecrets::new();
        let account_id = "00000000-0000-4000-8000-000000000001";
        let claims = URL_SAFE_NO_PAD.encode(format!("{{\"sub\":\"{account_id}\"}}"));
        let access_token = format!("header.{claims}.signature");
        let refresh_token = "A1b2C3d4E5f6";
        let saved = save_session(
            &store,
            AuthResponse {
                access_token: Some(access_token.clone()),
                refresh_token: Some(refresh_token.to_string()),
                expires_in: Some(3_600),
                user: Some(AuthUser {
                    id: Some(account_id.to_string()),
                    email: Some("person@example.com".to_string()),
                }),
            },
            None,
        )
        .expect("Supabase session");
        assert_eq!(saved.access_token, access_token);
        assert_eq!(saved.refresh_token, refresh_token);
        assert_eq!(stored_session(&store).expect("stored session").refresh_token, refresh_token);
    }

    #[test]
    fn stored_refresh_tokens_shorter_than_supabase_v1_are_refused() {
        let store = InMemorySecrets::new();
        let session = StoredSession {
            version: 2,
            account_id: "00000000-0000-4000-8000-000000000001".to_string(),
            email: "person@example.com".to_string(),
            access_token: "an-access-token-at-least-twenty".to_string(),
            refresh_token: "A1b2C3d4E5f".to_string(),
            expires_at: now_seconds() + 3_600,
        };
        store
            .store_secret(
                ACCOUNT_CREDENTIAL_ID,
                &serde_json::to_string(&session).expect("session"),
            )
            .expect("stored record");
        assert!(matches!(stored_session(&store), Err(AccountFailure::Storage)));
    }

    #[test]
    fn a_renewal_keeps_the_refresh_token_the_service_did_not_reissue() {
        /* Supabase rotates a refresh token on some renewals and not others.
        Dropping the previous one when none came back would end the session at
        the next renewal, which is a silent sign out an hour later. */
        let store = InMemorySecrets::new();
        let previous = StoredSession {
            version: 2,
            account_id: "00000000-0000-4000-8000-000000000001".to_string(),
            email: "person@example.com".to_string(),
            access_token: "the-old-access-token-at-least-twenty".to_string(),
            refresh_token: "the-kept-refresh-token-at-least-twenty".to_string(),
            expires_at: now_seconds() + 60,
        };
        persist_session(&store, &previous).expect("the previous session");

        let renewed = save_session(
            &store,
            AuthResponse {
                access_token: Some("the-new-access-token-at-least-twenty".to_string()),
                refresh_token: None,
                expires_in: Some(3_600),
                user: None,
            },
            Some(&previous),
        )
        .expect("the renewed session");
        assert_eq!(renewed.refresh_token, previous.refresh_token);
        assert_eq!(renewed.account_id, previous.account_id);
        assert_eq!(renewed.email, previous.email);
        assert!(renewed.expires_at > previous.expires_at);
    }

    #[test]
    fn a_session_shorter_than_the_bound_is_refused_rather_than_stored() {
        let store = InMemorySecrets::new();
        let outcome = save_session(
            &store,
            AuthResponse {
                access_token: Some("short".to_string()),
                refresh_token: Some("a-refresh-token-at-least-twenty".to_string()),
                expires_in: Some(3_600),
                user: Some(AuthUser {
                    id: Some("00000000-0000-4000-8000-000000000001".to_string()),
                    email: Some("person@example.com".to_string()),
                }),
            },
            None,
        );
        assert!(matches!(
            outcome,
            Err(SaveSessionFailure {
                failure: AccountFailure::Authentication { .. },
                refused_field: Some("token_length"),
            })
        ));
        assert_eq!(store.stored_count(), 0);
    }

    /// The shared envelope both this window and the server test against.
    const SYNC_FIXTURE: &str =
        include_str!("../../../../packages/core/fixtures/sync-envelope-v2.json");

    /// The same document with every value replaced by the name of its type,
    /// which is what "the same shape" means when one side writes 98 and the
    /// other writes 98.0 for the same reading.
    fn shape_of(value: &serde_json::Value) -> serde_json::Value {
        match value {
            serde_json::Value::Object(fields) => serde_json::Value::Object(
                fields
                    .iter()
                    .map(|(name, field)| (name.clone(), shape_of(field)))
                    .collect(),
            ),
            serde_json::Value::Array(items) => {
                serde_json::Value::Array(items.iter().map(shape_of).collect())
            }
            serde_json::Value::Null => serde_json::Value::String("null".to_string()),
            serde_json::Value::Bool(_) => serde_json::Value::String("boolean".to_string()),
            serde_json::Value::Number(_) => serde_json::Value::String("number".to_string()),
            serde_json::Value::String(_) => serde_json::Value::String("string".to_string()),
        }
    }

    fn fixture_envelope() -> SyncEnvelope {
        build_envelope(
            EnvelopeIdentity {
                device_id: "9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46",
                event_id: "3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72",
                previous_sequence: 41,
                observed_at: "2026-09-07T12:00:00.000Z",
                client_version: "1.3.1",
            },
            vec![
                UsageSample {
                    account_id: "claude-personal".to_string(),
                    provider: "CLAUDE".to_string(),
                    meter: "FIVE_HOUR".to_string(),
                    window_id: "FIVE_HOUR".to_string(),
                    usage_percent: Some(27.5),
                    reset_at: Some("2026-09-07T14:00:00.000Z".to_string()),
                    observed_at: "2026-09-07T11:59:30.000Z".to_string(),
                    stale: false,
                    amount: None,
                    currency: None,
                },
                UsageSample {
                    account_id: "claude-personal".to_string(),
                    provider: "CLAUDE".to_string(),
                    meter: "SEVEN_DAY_FABLE".to_string(),
                    window_id: "SEVEN_DAY_FABLE".to_string(),
                    usage_percent: Some(62.5),
                    reset_at: Some("2026-09-11T09:00:00.000Z".to_string()),
                    observed_at: "2026-09-07T11:59:30.000Z".to_string(),
                    stale: false,
                    amount: None,
                    currency: None,
                },
                UsageSample {
                    account_id: "codex-personal".to_string(),
                    provider: "CODEX".to_string(),
                    meter: "PRIMARY_WINDOW".to_string(),
                    window_id: "PRIMARY_WINDOW".to_string(),
                    usage_percent: Some(98.0),
                    reset_at: Some("2026-09-12T03:00:00.000Z".to_string()),
                    observed_at: "2026-09-07T11:58:00.000Z".to_string(),
                    stale: true,
                    amount: None,
                    currency: None,
                },
            ],
            vec![ApiSpendSample {
                source_id: "b28c9d51-7f0a-4c3e-9d64-5a1b8e2f7c03".to_string(),
                account_id: "openrouter-key".to_string(),
                provider: "OPENROUTER".to_string(),
                key_label: "OpenRouter key".to_string(),
                month: "2026-09-01".to_string(),
                spend_usd: 40.9,
                budget_usd: Some(100.0),
                source_period: [
                    "2026-09-01T00:00:00.000Z".to_string(),
                    "2026-09-07T12:00:00.000Z".to_string(),
                ],
                currency_source: "PROVIDER_USD".to_string(),
                raw_unit_scale: 1.0,
                forecast_date: None,
                forecast_input: None,
                period_complete: false,
            }],
        )
    }

    /// A credential store that reads but refuses every write, which is what a
    /// locked or momentarily unavailable operating system vault looks like.
    struct ReadOnlySecrets {
        record: String,
    }

    impl SecretStore for ReadOnlySecrets {
        fn store_secret(&self, _connection_id: &str, _secret: &str) -> Result<(), CredentialError> {
            Err(CredentialError::Store)
        }

        fn read_secret(&self, connection_id: &str) -> Result<Zeroizing<String>, CredentialError> {
            if connection_id == ACCOUNT_CREDENTIAL_ID {
                Ok(Zeroizing::new(self.record.clone()))
            } else {
                Err(CredentialError::NotFound)
            }
        }

        fn delete_secret(&self, _connection_id: &str) -> Result<(), CredentialError> {
            Err(CredentialError::Store)
        }
    }

    #[test]
    fn a_refused_write_does_not_sign_the_person_out_during_the_migration() {
        /* The account identifier was added to the stored session later, so an
        older record has it empty and is filled in on the next read. That
        rewrite is a convenience: a vault that refuses it must leave the person
        signed in with the record they already have, and the rewrite is tried
        again next time. Failing the read instead reported a signed out
        account over a transient fault. */
        let subject = "00000000-0000-4000-8000-000000000001";
        let claims = URL_SAFE_NO_PAD.encode(format!("{{\"sub\":\"{subject}\"}}"));
        let record = serde_json::json!({
            "version": 1,
            "account_id": "",
            "email": "person@example.com",
            "access_token": format!("header.{claims}.signature"),
            "refresh_token": "r".repeat(32),
            "expires_at": now_seconds() + 3_600,
        })
        .to_string();
        let store = ReadOnlySecrets { record };

        let session = stored_session(&store).expect("the session survives a refused rewrite");
        assert_eq!(session.account_id, subject);
        assert_eq!(session.version, 2);
        assert!(status_for(&store, true).signed_in);
    }

    #[test]
    fn the_envelope_matches_the_shared_fixture_field_for_field() {
        /* The server keeps a byte identical copy of this file and asserts its
        own parser accepts it. One fixture, two repositories, so a field
        renamed on either side fails a test here instead of failing every
        upload in the field. */
        let built = fixture_envelope();
        let fixture: SyncEnvelope =
            serde_json::from_str(SYNC_FIXTURE).expect("the fixture is this contract");
        assert_eq!(built, fixture);

        let produced = serde_json::to_value(&built).expect("the built envelope");
        let expected: serde_json::Value =
            serde_json::from_str(SYNC_FIXTURE).expect("the shared fixture");
        assert_eq!(shape_of(&produced), shape_of(&expected));

        /* Nine keys, and the tenth absent rather than null: the server
        compares the key set exactly and a null is a present key. */
        let keys = produced
            .as_object()
            .expect("an object")
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        assert_eq!(
            keys,
            vec![
                "api_spend_samples",
                "client_version",
                "device_id",
                "event_id",
                "observed_at",
                "previous_sequence",
                "schema_version",
                "sequence",
                "usage_samples",
            ]
        );
        assert!(produced.get("api_balance_observations").is_none());
        assert_eq!(built.schema_version, 2);
        assert_eq!((built.previous_sequence, built.sequence), (41, 42));
        assert_eq!(built.usage_samples[1].window_id, "SEVEN_DAY_FABLE");

        /* Percentages and dollars sync. Credentials never do. */
        let text = SYNC_FIXTURE.to_ascii_lowercase();
        for forbidden in ["token", "secret", "password", "bearer", "cookie"] {
            assert!(!text.contains(forbidden));
        }
    }

    #[test]
    fn the_client_version_of_an_upload_is_this_build() {
        let envelope = build_envelope(
            EnvelopeIdentity {
                device_id: "9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46",
                event_id: "3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72",
                previous_sequence: 0,
                observed_at: "2026-09-07T12:00:00.000Z",
                client_version: client_version(),
            },
            fixture_envelope().usage_samples,
            Vec::new(),
        );
        assert_eq!(envelope.client_version, env!("CARGO_PKG_VERSION"));
        assert_eq!(envelope.sequence, 1);
    }

    #[test]
    fn a_reading_later_than_its_own_envelope_is_pulled_back_to_it() {
        /* The server refuses a row observed after the envelope, and a clock
        that stepped between the cache write and this call is the ordinary way
        that happens. The reading is still worth uploading. */
        let mut sample = fixture_envelope().usage_samples[0].clone();
        sample.observed_at = "2026-09-07T12:00:01.000Z".to_string();
        let envelope = build_envelope(
            EnvelopeIdentity {
                device_id: "9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46",
                event_id: "3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72",
                previous_sequence: 0,
                observed_at: "2026-09-07T12:00:00.000Z",
                client_version: client_version(),
            },
            vec![sample],
            Vec::new(),
        );
        assert_eq!(envelope.usage_samples[0].observed_at, envelope.observed_at);
    }

    #[test]
    fn the_old_device_identifier_is_retired_for_a_uuid_and_the_cursor_starts_fresh() {
        /* The contract takes a UUID and nothing else, and this window used to
        mint `device_` and thirty two hex characters, so every upload an
        existing install ever made was refused before it was read. */
        let store = InMemorySecrets::new();
        let legacy = format!("device_{}", uuid::Uuid::new_v4().simple());
        store
            .store_secret(SYNC_DEVICE_CREDENTIAL_ID, &legacy)
            .expect("the identifier of an existing install");
        save_cursor(
            &store,
            &SyncCursor {
                version: SYNC_CURSOR_VERSION,
                device_id: legacy.clone(),
                sequence: 9,
                pending_event_id: None,
                pending_sequence: None,
                pending_observed_at: None,
                pending_digest: None,
            },
        )
        .expect("a cursor under the old identifier");

        let migrated = local_sync_device_id(&store).expect("a migrated identifier");
        assert!(is_sync_device_id(&migrated));
        assert!(!migrated.starts_with("device_"));
        /* Once, and then it is stable. */
        assert_eq!(
            local_sync_device_id(&store).expect("a stable identifier"),
            migrated
        );
        assert_eq!(
            store
                .read_secret(SYNC_DEVICE_CREDENTIAL_ID)
                .expect("the stored identifier")
                .as_str(),
            migrated
        );
        /* The old identifier is retired, not translated, so nothing it
        counted is inherited: the new device starts where the server's own
        cursor for it starts. */
        assert_eq!(load_cursor(&store, &migrated).sequence, 0);
        assert_eq!(load_cursor(&store, &legacy).sequence, 9);
    }

    /// The upload a cursor would have in flight, built the way sync builds it.
    fn pending_envelope(cursor: &SyncCursor, event_id: &str, observed_at: &str) -> SyncEnvelope {
        build_envelope(
            EnvelopeIdentity {
                device_id: &cursor.device_id,
                event_id,
                previous_sequence: cursor.sequence,
                observed_at,
                client_version: client_version(),
            },
            fixture_envelope().usage_samples,
            Vec::new(),
        )
    }

    #[test]
    fn the_sequence_advances_only_on_an_upload_the_server_accepted() {
        let cursor = SyncCursor::new("9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46");
        let waiting = cursor.awaiting(&pending_envelope(
            &cursor,
            "3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72",
            "2026-09-07T12:00:00.000Z",
        ));
        assert_eq!(waiting.sequence, 0);

        let accepted = cursor_after(
            &waiting,
            sync_outcome(
                200,
                &serde_json::json!({ "accepted": true, "sequence": 1 }),
                1,
            ),
        );
        assert_eq!(accepted.sequence, 1);
        assert_eq!(accepted.pending_event_id, None);
        assert_eq!(accepted.pending_sequence, None);

        /* Refused for pace: the event identifier is spent, so the next cycle
        mints a new one, but nothing was stored and the cursor stays put. */
        let paced = cursor_after(
            &waiting,
            sync_outcome(
                429,
                &serde_json::json!({ "accepted": false, "error": "rate_limited" }),
                1,
            ),
        );
        assert_eq!(paced.sequence, 0);
        assert_eq!(paced.pending_event_id, None);
    }

    #[test]
    fn a_cursor_mismatch_adopts_the_sequence_the_server_reports() {
        let cursor = SyncCursor {
            version: SYNC_CURSOR_VERSION,
            device_id: "9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46".to_string(),
            sequence: 3,
            pending_event_id: Some("3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72".to_string()),
            pending_sequence: Some(4),
            pending_observed_at: Some("2026-09-07T12:00:00.000Z".to_string()),
            pending_digest: Some("a".repeat(64)),
        };
        let outcome = sync_outcome(
            409,
            &serde_json::json!({ "error": "snapshot conflict", "current_sequence": 12 }),
            4,
        );
        assert_eq!(outcome, SyncOutcome::Reconcile(12));

        let reconciled = cursor_after(&cursor, outcome);
        assert_eq!(reconciled.sequence, 12);
        assert_eq!(reconciled.pending_event_id, None);

        let next = build_envelope(
            EnvelopeIdentity {
                device_id: &reconciled.device_id,
                event_id: "6d0b7c94-1a52-4e38-b9d7-2f4c8e17a05b",
                previous_sequence: reconciled.sequence,
                observed_at: "2026-09-07T12:00:00.000Z",
                client_version: client_version(),
            },
            fixture_envelope().usage_samples,
            Vec::new(),
        );
        assert_eq!((next.previous_sequence, next.sequence), (12, 13));

        /* A conflict the server put no number on leaves the cursor alone
        rather than guessing at one. */
        assert_eq!(
            sync_outcome(409, &serde_json::json!({ "error": "event conflict" }), 4),
            SyncOutcome::Conflict
        );
        assert_eq!(
            cursor_after(&cursor, SyncOutcome::Conflict).sequence,
            cursor.sequence
        );
    }

    #[test]
    fn a_lost_reply_keeps_the_event_identifier_and_the_sequence_for_the_retry() {
        /* An upload with no reply may or may not have landed, so the retry is
        the same upload: same event identifier, same sequence, same bytes. The
        server stores an event once and answers the second copy with the first
        answer. */
        let store = InMemorySecrets::new();
        let device_id = local_sync_device_id(&store).expect("an identifier");
        let base = load_cursor(&store, &device_id);
        let envelope = pending_envelope(
            &base,
            "3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72",
            "2026-09-07T12:00:00.000Z",
        );
        let cursor = base.awaiting(&envelope);
        save_cursor(&store, &cursor).expect("the record of an upload in flight");

        let kept = cursor_after(&cursor, SyncOutcome::Unavailable);
        assert_eq!(kept, cursor);
        save_cursor(&store, &kept).expect("the record survives");
        let reloaded = load_cursor(&store, &device_id);
        assert_eq!(
            reloaded.pending_event_id.as_deref(),
            Some("3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72")
        );
        assert_eq!(reloaded.pending_sequence, Some(1));
        assert_eq!(reloaded.sequence, 0);
        assert_eq!(
            sync_outcome(503, &serde_json::Value::Null, 1),
            SyncOutcome::Unavailable
        );

        /* The next cycle sends that same upload again, under the same event
        identifier, because the server deduplicates on it and answers the
        second copy with the answer it gave the first. */
        let now = instant("2026-09-07T12:04:00.000Z").expect("a clock");
        let resumed = resumable_upload(
            &reloaded,
            &fixture_envelope().usage_samples,
            &[],
            client_version(),
            now,
        )
        .expect("the same upload");
        assert_eq!(resumed, envelope);
        assert_eq!(resumed.event_id, "3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72");
        assert_eq!(resumed.sequence, 1);
        assert_eq!(resumed.observed_at, "2026-09-07T12:00:00.000Z");
    }

    #[test]
    fn an_upload_whose_readings_moved_on_is_a_new_upload_rather_than_a_retry() {
        /* Reusing the identifier with different readings is refused by the
        server, which keys an event by its own digest, so the retry stops
        being a retry the moment the readings change and the cursor answer
        closes any gap instead. */
        let base = SyncCursor::new("9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46");
        let envelope = pending_envelope(
            &base,
            "3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72",
            "2026-09-07T12:00:00.000Z",
        );
        let cursor = base.awaiting(&envelope);
        let now = instant("2026-09-07T12:04:00.000Z").expect("a clock");

        let mut moved = fixture_envelope().usage_samples;
        moved[0].usage_percent = Some(31.0);
        assert_eq!(
            resumable_upload(&cursor, &moved, &[], client_version(), now),
            None
        );

        /* And an upload the server would refuse for age is abandoned rather
        than sent. */
        let stale_clock = instant("2026-09-08T11:30:00.000Z").expect("a clock");
        assert_eq!(
            resumable_upload(
                &cursor,
                &fixture_envelope().usage_samples,
                &[],
                client_version(),
                stale_clock
            ),
            None
        );
        /* So is one the cursor has already moved past. */
        let advanced = SyncCursor {
            sequence: 4,
            ..cursor.clone()
        };
        assert_eq!(
            resumable_upload(
                &advanced,
                &fixture_envelope().usage_samples,
                &[],
                client_version(),
                now
            ),
            None
        );
    }

    #[test]
    fn a_full_account_is_named_rather_than_a_sync_that_silently_never_happens() {
        let cursor = SyncCursor {
            version: SYNC_CURSOR_VERSION,
            device_id: "9c1d4f60-2e83-4b17-8a5c-71e0d3f95b46".to_string(),
            sequence: 3,
            pending_event_id: Some("3f7a2b18-5c94-4a6d-9f21-6b0d5c8e4a72".to_string()),
            pending_sequence: Some(4),
            pending_observed_at: Some("2026-09-07T12:00:00.000Z".to_string()),
            pending_digest: Some("a".repeat(64)),
        };
        let outcome = sync_outcome(
            409,
            &serde_json::json!({ "error": "device cap reached", "device_cap": 5 }),
            4,
        );
        assert_eq!(outcome, SyncOutcome::DeviceCapReached);
        /* Nothing was stored, so nothing advances, and the upload in flight
        is over rather than left to be retried forever. */
        let after = cursor_after(&cursor, outcome);
        assert_eq!(after.sequence, 3);
        assert_eq!(after.pending_event_id, None);
        assert_eq!(
            serde_json::to_value(AccountFailure::DeviceCapReached).expect("device cap failure"),
            serde_json::json!({ "kind": "device_cap_reached" })
        );
    }

    #[test]
    fn dollar_totals_travel_on_free_and_feature_enabled_pro_accounts_only() {
        /* A free upload carries the account bearer alone and the surface
        takes the totals with it. An entitled upload is checked against the
        feature list its token carries, and one naming a feature the account
        does not hold is refused whole, percentages included. */
        assert!(spend_samples_allowed(false, false));
        assert!(spend_samples_allowed(false, true));
        assert!(!spend_samples_allowed(true, false));
        assert!(spend_samples_allowed(true, true));
    }

    #[test]
    fn hosted_context_is_asked_for_each_usage_account_the_machine_uploads() {
        let now = time::OffsetDateTime::parse(
            "2026-09-07T12:00:00Z",
            &time::format_description::well_known::Rfc3339,
        )
        .expect("a clock");
        let reading = |provider: &str, meter: &str, account: Option<&str>| {
            let mut snapshot = serde_json::json!({
                "provider": provider, "meter": meter, "unit": "PERCENT", "value": 70.0,
                "resetAt": null, "observedAt": "2026-09-07T11:59:30.000Z",
                "expiresAt": "2026-09-07T12:14:30.000Z"
            });
            if let Some(account) = account {
                snapshot["accountId"] = serde_json::json!(account);
            }
            snapshot
        };
        let document = serde_json::json!({ "snapshots": [
            reading("CLAUDE", "FIVE_HOUR", Some("claude-personal")),
            reading("CLAUDE", "SEVEN_DAY", Some("claude-personal")),
            reading("CODEX", "FIVE_HOUR", None),
            reading("GROK", "SEVEN_DAY", Some("grok-personal")),
        ]});
        let configured = ["CLAUDE".to_string(), "CODEX".to_string()]
            .into_iter()
            .collect::<HashSet<String>>();
        let rows =
            usage_samples_from_cache(&document, &configured, "2026-09-07T12:00:00.000Z", now)
                .expect("rows");
        assert_eq!(usage_accounts(&rows), ["claude-personal", "default"]);
    }

    #[test]
    fn runtime_information_never_becomes_a_synced_quota_row() {
        let now = time::OffsetDateTime::parse(
            "2026-09-07T12:00:00Z",
            &time::format_description::well_known::Rfc3339,
        )
        .expect("a clock");
        let document = serde_json::json!({ "snapshots": [{
            "provider": "CLAUDE", "meter": "DIAGNOSTIC", "kind": "runtime_info",
            "unit": "PERCENT", "value": 70.0, "resetAt": null,
            "observedAt": "2026-09-07T11:59:30.000Z",
            "expiresAt": "2026-09-07T12:14:30.000Z"
        }, {
            // Unreadable, so never a number, whatever value it carries.
            "provider": "CLAUDE", "meter": "SEVEN_DAY", "availability": "expired_credentials",
            "unit": "PERCENT", "value": 62.35, "resetAt": null,
            "observedAt": "2026-09-07T11:59:30.000Z",
            "expiresAt": "2026-09-07T12:14:30.000Z"
        }]});
        let configured = ["CLAUDE".to_string()].into_iter().collect::<HashSet<String>>();

        let rows = usage_samples_from_cache(
            &document,
            &configured,
            "2026-09-07T12:00:00.000Z",
            now,
        )
        .expect("rows");

        assert!(rows.is_empty());
    }

    #[test]
    fn openrouter_sync_retires_ambiguous_credits_and_preserves_account_balance_money() {
        let now = time::OffsetDateTime::parse(
            "2026-09-07T12:00:00Z",
            &time::format_description::well_known::Rfc3339,
        )
        .expect("a clock");
        let document = serde_json::json!({ "version": 2, "snapshots": [{
            "provider": "OPENROUTER", "meter": "CREDITS", "unit": "PERCENT", "value": 38.3,
            "accountId": "openrouter-personal", "resetAt": null,
            "observedAt": "2026-09-07T11:59:30.000Z", "expiresAt": "2026-09-07T12:14:30.000Z"
        }, {
            "provider": "OPENROUTER", "meter": "ACCOUNT_BALANCE", "unit": "PERCENT", "value": 38.3,
            "usedAmount": 7.66, "limitAmount": 20.0, "currency": "USD", "kind": "money_balance",
            "accountId": "openrouter-personal", "resetAt": null,
            "observedAt": "2026-09-07T11:59:30.000Z", "expiresAt": "2026-09-07T12:14:30.000Z"
        }]});
        let configured = ["OPENROUTER".to_string()].into_iter().collect::<HashSet<String>>();
        let rows = usage_samples_from_cache(
            &document,
            &configured,
            "2026-09-07T12:00:00.000Z",
            now,
        )
        .expect("rows");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].meter, "ACCOUNT_BALANCE");
        assert_eq!(rows[0].usage_percent, None);
        assert_eq!(rows[0].amount, Some(12.34));
        assert_eq!(rows[0].currency.as_deref(), Some("USD"));
    }

    #[test]
    fn a_balance_a_tool_states_in_money_syncs_its_amount_and_currency() {
        let now = time::OffsetDateTime::parse(
            "2026-09-07T12:00:00Z",
            &time::format_description::well_known::Rfc3339,
        )
        .expect("a clock");
        let balance = |provider: &str, value: f64| serde_json::json!({
            "provider": provider, "meter": "BALANCE", "unit": "CREDITS", "value": value,
            "kind": "money_balance", "currency": "USD",
            "accountId": format!("{}-personal", provider.to_ascii_lowercase()), "resetAt": null,
            "observedAt": "2026-09-07T11:59:30.000Z", "expiresAt": "2026-09-07T12:04:30.000Z"
        });
        let document = serde_json::json!({ "version": 2, "snapshots": [
            balance("COPILOT", 8.0),
            { "provider": "AMP", "meter": "OTHER", "unit": "PERCENT", "value": 3.0 },
            { "provider": "AMP", "meter": "FREE", "unit": "PERCENT", "value": 3.0,
              "observedAt": "2026-09-07T12:01:00.000Z" },
            balance("HERMES", 0.0),
            balance("COMMANDCODE", 15.0),
            balance("CRUSH", 18.25),
            {
                "provider": "HERMES", "meter": "MONTHLY", "unit": "PERCENT", "value": 30.0,
                "accountId": "hermes-personal", "resetAt": "2026-09-30T00:00:00.000Z",
                "observedAt": "2026-09-07T11:59:30.000Z", "expiresAt": "2026-09-07T12:04:30.000Z"
            },
            /* Credits that are not money, and a balance with no currency, stay out. */
            {
                "provider": "CODEX", "meter": "CREDITS", "unit": "CREDITS", "value": 40.0,
                "accountId": "codex-personal", "resetAt": null,
                "observedAt": "2026-09-07T11:59:30.000Z", "expiresAt": "2026-09-07T12:04:30.000Z"
            },
            {
                "provider": "CRUSH", "meter": "OTHER", "unit": "CREDITS", "value": 3.0,
                "kind": "money_balance", "accountId": "crush-personal", "resetAt": null,
                "observedAt": "2026-09-07T11:59:30.000Z", "expiresAt": "2026-09-07T12:04:30.000Z"
            }
        ]});
        let configured = ["HERMES", "COMMANDCODE", "CRUSH", "CODEX", "AMP", "COPILOT"]
            .into_iter()
            .map(str::to_string)
            .collect::<HashSet<String>>();
        let rows = usage_samples_from_cache(&document, &configured, "2026-09-07T12:00:00.000Z", now)
            .expect("rows");
        let shown = rows
            .iter()
            .map(|row| (row.provider.as_str(), row.meter.as_str(), row.usage_percent, row.amount, row.currency.as_deref()))
            .collect::<Vec<_>>();
        assert_eq!(
            shown,
            vec![
                ("COMMANDCODE", "BALANCE", None, Some(15.0), Some("USD")),
                ("CRUSH", "BALANCE", None, Some(18.25), Some("USD")),
                ("HERMES", "BALANCE", None, Some(0.0), Some("USD")),
                ("HERMES", "MONTHLY", Some(30.0), None, None),
            ]
        );
    }

    #[test]
    fn the_cache_becomes_contract_rows_and_a_model_scoped_window_keeps_its_own() {
        let now = time::OffsetDateTime::parse(
            "2026-09-07T12:00:00Z",
            &time::format_description::well_known::Rfc3339,
        )
        .expect("a clock");
        let document = serde_json::json!({ "snapshots": [
            {
                "provider": "CLAUDE", "meter": "FIVE_HOUR", "unit": "PERCENT", "value": 27.5,
                "accountId": "claude-personal", "resetAt": "2026-09-07T14:00:00.000Z",
                "observedAt": "2026-09-07T11:59:30.000Z", "expiresAt": "2026-09-07T12:14:30.000Z"
            },
            {
                "provider": "CLAUDE", "meter": "FIVE_HOUR", "unit": "PERCENT", "value": 4.0,
                "accountId": "claude-personal", "resetAt": "2026-09-07T14:00:00.000Z",
                "observedAt": "2026-09-07T11:40:00.000Z", "expiresAt": "2026-09-07T11:55:00.000Z"
            },
            {
                "provider": "CLAUDE", "meter": "SEVEN_DAY_FABLE", "unit": "PERCENT", "value": 62.5,
                "accountId": "claude-personal", "resetAt": "2026-09-11T09:00:00.000Z",
                "observedAt": "2026-09-07T09:00:00.000Z", "expiresAt": "2026-09-07T09:15:00.000Z"
            },
            {
                "provider": "CLAUDE", "meter": "ACQUISITION", "unit": "PERCENT", "value": 0.0,
                "accountId": "claude-personal", "resetAt": null,
                "observedAt": "2026-09-07T11:59:00.000Z", "expiresAt": "2026-09-07T12:14:00.000Z"
            },
            {
                "provider": "GROK", "meter": "SEVEN_DAY", "unit": "PERCENT", "value": 12.0,
                "accountId": "grok-personal", "resetAt": null,
                "observedAt": "2026-09-07T11:59:00.000Z", "expiresAt": "2026-09-07T12:14:00.000Z"
            },
            {
                "provider": "OPENROUTER", "meter": "ACCOUNT_BALANCE", "unit": "USD", "value": 40.9,
                "accountId": "openrouter-personal", "resetAt": null,
                "observedAt": "2026-09-07T11:59:00.000Z", "expiresAt": "2026-09-07T12:14:00.000Z"
            }
        ]});
        let configured = ["CLAUDE".to_string(), "OPENROUTER".to_string()]
            .into_iter()
            .collect::<HashSet<String>>();

        let rows =
            usage_samples_from_cache(&document, &configured, "2026-09-07T12:00:00.000Z", now)
                .expect("the rows of this cache");

        /* The model scoped window is a row of its own, because the current
        row on the server is unique per account, provider and meter: a window
        that shared a meter with the plain weekly one would overwrite it. */
        assert_eq!(
            rows.iter()
                .map(|row| row.meter.as_str())
                .collect::<Vec<_>>(),
            vec!["FIVE_HOUR", "SEVEN_DAY_FABLE"]
        );
        assert!(rows.iter().all(|row| row.window_id == row.meter));
        assert_eq!(rows[0].usage_percent, Some(27.5));
        assert_eq!(rows[0].account_id, "claude-personal");
        assert!(!rows[0].stale);
        /* Read three hours ago, past its own freshness window: it travels
        with the fact attached rather than as a fresh number. */
        assert!(rows[1].stale);
        /* A provider nobody configured, and a reading that is money rather
        than a percentage, are both absent. */
        assert!(rows.iter().all(|row| row.provider == "CLAUDE"));
    }

    #[test]
    fn the_entitlement_header_travels_only_when_this_device_holds_a_token() {
        /* Two authorities, two headers. The account bearer says who is
        asking and is always there, because a free account syncs its current
        percentages too. The entitlement header says which device inside that
        account, and a device that holds none says nothing rather than
        claiming one. */
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = client().expect("a client");
        let endpoint = "https://project.example.test/functions/v1/sync-snapshots";
        let payload = serde_json::to_vec(&fixture_envelope()).expect("an envelope");

        let free = sync_request(&http, endpoint, "account-bearer", None, payload.clone())
            .expect("the free request");
        assert_eq!(
            free.headers()[reqwest::header::AUTHORIZATION],
            "Bearer account-bearer"
        );
        assert!(free.headers().get("x-openlimiter-entitlement").is_none());

        let entitled = sync_request(
            &http,
            endpoint,
            "account-bearer",
            Some("device.entitlement.value"),
            payload,
        )
        .expect("the entitled request");
        assert_eq!(
            entitled.headers()[reqwest::header::AUTHORIZATION],
            "Bearer account-bearer"
        );
        assert_eq!(
            entitled.headers()["x-openlimiter-entitlement"],
            "device.entitlement.value"
        );

        /* An envelope larger than the surface reads is refused here rather
        than sent and rejected there. */
        assert!(matches!(
            sync_request(
                &http,
                endpoint,
                "account-bearer",
                None,
                vec![b'x'; SYNC_MAX_REQUEST_BYTES + 1]
            ),
            Err(AccountFailure::Storage)
        ));
    }

    #[test]
    fn pro_has_no_mirrored_supabase_session_record() {
        let legacy_key = concat!("openlimiter-pro-", "session");
        let account_source = include_str!("account.rs");
        let pro_source = include_str!("pro.rs");
        assert!(!account_source.contains(legacy_key));
        assert!(!pro_source.contains(legacy_key));
        let pro_implementation = pro_source
            .split("#[cfg(test)]")
            .next()
            .expect("production implementation");
        assert!(!pro_implementation.contains("refresh_token"));
    }
}
