use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::State;
use zeroize::Zeroizing;

use crate::cache_write::{CacheWriteBegin, CacheWriteError, CacheWriter, MAX_JSON_FILE_BYTES};
use crate::codex_app_server::{read_rate_limits_for_home, AppServerFailure};
use crate::claude_connect::{self, ClaudeConnectInput, ClaudePreflightVerdict};
use crate::claude_detect::{self, LocalToolDetection};
use crate::connections::{
    now_epoch_ms, valid_alias, validate_record, ConnectionRecord, ConnectionsStore, StoreError,
    MAX_ATTEMPT_GENERATION, MAX_CONSECUTIVE_FAILURES, MAX_ID_CHARS,
};
use crate::credentials::{
    mask_label, parse_codex_session_v1, read_codex_cli_secret_in, valid_codex_account_id,
    valid_codex_token, CodexCredentialError, CredentialError, KeyringStore, SecretStore, MASK_DOTS,
};
use crate::native_readers::parse_body;
use crate::net::{fetch_endpoint, NetError, ReqwestTransport, Transport};
use crate::poll_identity::{resolve_connection, resolve_with_secret, PollIdentity};
use crate::provider_detection::{DetectionReport, DetectionStore};
use crate::reader_registry::{reader_route, CredentialKind, ProviderId, ReaderId, RouteError};

#[cfg(test)]
static CODEX_APP_SERVER_TEST_RESPONSES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::BTreeMap<String, Result<String, AppServerFailure>>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::BTreeMap::new()));

#[cfg(test)]
enum TestCodexRuntime {
    Resolved(crate::provider_detection::CodexRuntimeOutcome),
    StoredHome(std::path::PathBuf),
}

#[cfg(test)]
static CODEX_RUNTIME_TEST_RESPONSES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::BTreeMap<String, TestCodexRuntime>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::BTreeMap::new()));

/// Every login home a test's app server read was started on, by record.
#[cfg(test)]
static CODEX_APP_SERVER_TEST_HOMES: std::sync::LazyLock<
    std::sync::Mutex<Vec<(String, PathBuf)>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(Vec::new()));

/// The connection command surface: one Tauri command per verb, serde structs
/// in and out, and one closed failure enum whose `Display` is a fixed
/// sentence per variant, so nothing dynamic can ride an error into the
/// webview or a log.
///
/// A secret is accepted only by `connect_provider` and
/// `replace_connection_secret`, and is zeroized after it lands in the
/// operating system credential store. No command returns a secret, so no
/// readback path exists.
///
/// Scheduling and cache policy live in the native collector. These commands
/// keep the IPC boundary small, stamp facts, and enforce bounds.
/// Every way a connection command can fail, closed and payload free. The
/// serialized form is `{"kind":"..."}` so the webview can match on it, and
/// the `Display` sentence is a constant per variant.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CommandFailure {
    InvalidInput,
    NotFound,
    Full,
    Corrupt,
    Storage,
    CredentialStore,
    Timeout,
    Connect,
    Protocol,
    TooLarge,
    Busy,
    StaleGeneration,
    /// The attempt being completed never delivered a body to the webview, so
    /// there is nothing it could have parsed and nothing to complete.
    NoDeliveredBody,
    /// Completions are arriving faster than the floor allows.
    TooSoon,
    NotJson,
    /// The stored credential does not belong to the stored provider, so no
    /// address exists for it. Unreachable through the connect path, which
    /// refuses the pairing before anything is stored; reachable only by a
    /// tampered file, and even then nothing is fetched.
    RouteRefused,
    /// The Codex CLI login file is missing, unsafe, or incomplete.
    CodexLoginRequired,
    /// The Codex CLI executable is missing.
    CodexCliNotFound,
    /// The live Codex login belongs to another account than the record.
    CodexOtherAccount,
    PlanCap,
    Paused,
    /// The provider refused a candidate credential before any local state was
    /// changed.
    Authentication,
    /// A replacement step failed and at least one compensating write also
    /// failed. The record is left in an error state for visible recovery.
    CompensationFailed,
}

impl CommandFailure {
    /// Every variant, for the redaction test that formats them all. The
    /// product itself never needs the list.
    #[cfg(test)]
    pub const ALL: [CommandFailure; 23] = [
        CommandFailure::InvalidInput,
        CommandFailure::NotFound,
        CommandFailure::Full,
        CommandFailure::Corrupt,
        CommandFailure::Storage,
        CommandFailure::CredentialStore,
        CommandFailure::Timeout,
        CommandFailure::Connect,
        CommandFailure::Protocol,
        CommandFailure::TooLarge,
        CommandFailure::Busy,
        CommandFailure::StaleGeneration,
        CommandFailure::NoDeliveredBody,
        CommandFailure::TooSoon,
        CommandFailure::NotJson,
        CommandFailure::RouteRefused,
        CommandFailure::CodexLoginRequired,
        CommandFailure::CodexCliNotFound,
        CommandFailure::CodexOtherAccount,
        CommandFailure::PlanCap,
        CommandFailure::Paused,
        CommandFailure::Authentication,
        CommandFailure::CompensationFailed,
    ];
}

impl fmt::Display for CommandFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let sentence = match self {
            CommandFailure::InvalidInput => "the request is missing or over a bound",
            CommandFailure::NotFound => "no connection carries this id",
            CommandFailure::Full => "the connections file is at its bound",
            CommandFailure::Corrupt => "a state file is not readable as written",
            CommandFailure::Storage => "a state file could not be read or written",
            CommandFailure::CredentialStore => "the system credential store refused the operation",
            CommandFailure::Timeout => "the provider did not answer within the time allowed",
            CommandFailure::Connect => "the provider could not be reached",
            CommandFailure::Protocol => {
                "the provider answered in a way this application does not speak"
            }
            CommandFailure::TooLarge => "a document is over the bound every reader enforces",
            CommandFailure::Busy => "the cache lock stayed busy through every attempt",
            CommandFailure::StaleGeneration => {
                "this write session is no longer current and was refused"
            }
            CommandFailure::NoDeliveredBody => {
                "this attempt never received a provider body, so it cannot be completed"
            }
            CommandFailure::TooSoon => "completions are arriving faster than allowed",
            CommandFailure::NotJson => "the cache text is not a JSON document",
            CommandFailure::RouteRefused => {
                "this connection pairs a credential with a provider it does not belong to"
            }
            CommandFailure::CodexLoginRequired => "Codex needs a current login. Run codex login.",
            CommandFailure::CodexCliNotFound => {
                "Codex CLI not found. Put it on PATH, then check again."
            }
            CommandFailure::CodexOtherAccount => "This Codex login belongs to another account.",
            CommandFailure::PlanCap => {
                "Pro unlocks more accounts. Free reads one account per provider reader pair"
            }
            CommandFailure::Paused => "the connection is paused and cannot perform work",
            CommandFailure::Authentication => "the provider refused this credential",
            CommandFailure::CompensationFailed => {
                "the replacement failed and could not be restored. Reconnect this account."
            }
        };
        formatter.write_str(sentence)
    }
}

impl From<NetError> for CommandFailure {
    fn from(error: NetError) -> Self {
        match error {
            NetError::Timeout => CommandFailure::Timeout,
            NetError::Connect | NetError::Tls => CommandFailure::Connect,
            NetError::Protocol => CommandFailure::Protocol,
            NetError::TooLarge => CommandFailure::TooLarge,
        }
    }
}

impl From<RouteError> for CommandFailure {
    fn from(error: RouteError) -> Self {
        match error {
            RouteError::CredentialProviderMismatch => CommandFailure::RouteRefused,
        }
    }
}

impl From<CredentialError> for CommandFailure {
    fn from(error: CredentialError) -> Self {
        match error {
            CredentialError::NotFound => CommandFailure::NotFound,
            CredentialError::Store => CommandFailure::CredentialStore,
        }
    }
}

impl From<CodexCredentialError> for CommandFailure {
    fn from(error: CodexCredentialError) -> Self {
        match error {
            CodexCredentialError::LoginRequired => CommandFailure::CodexLoginRequired,
            CodexCredentialError::InvalidEnvelope => CommandFailure::Protocol,
        }
    }
}

impl From<StoreError> for CommandFailure {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::NoStateDirectory | StoreError::Io => CommandFailure::Storage,
            StoreError::NotFound => CommandFailure::NotFound,
            StoreError::Corrupt => CommandFailure::Corrupt,
            StoreError::Full => CommandFailure::Full,
            StoreError::InvalidField => CommandFailure::InvalidInput,
            StoreError::PlanCap => CommandFailure::PlanCap,
            StoreError::Paused => CommandFailure::Paused,
            StoreError::Changed => CommandFailure::StaleGeneration,
        }
    }
}

impl From<CacheWriteError> for CommandFailure {
    fn from(error: CacheWriteError) -> Self {
        match error {
            CacheWriteError::NoStateDirectory | CacheWriteError::Io => CommandFailure::Storage,
            CacheWriteError::Busy => CommandFailure::Busy,
            CacheWriteError::StaleGeneration => CommandFailure::StaleGeneration,
            CacheWriteError::TooLarge => CommandFailure::TooLarge,
            CacheWriteError::NotJson => CommandFailure::NotJson,
        }
    }
}

/* How large a secret may be is no longer one number. The bound belongs to the
credential KIND and lives beside the kinds themselves, in
`CredentialKind::max_secret_bytes`: a key and a whole Cookie header are not the
same shape of thing, and one bound for both either refuses real sessions or
gives keys slack they have no use for. */

/// Why explicit caps sit at the top of every core function although Tauri
/// carries the request first: Tauri's IPC deserializes the whole payload
/// before a command body ever runs, and its transport ceiling is large,
/// version dependent, and not a contract. So the first allocation is the
/// framework's and beyond reach; what these caps bound is everything AFTER
/// the boundary. Nothing oversized is cloned, masked, written to a state
/// file, handed to the credential store, or allowed near the cache lock.
fn capped_connection_id(connection_id: &str) -> Result<(), CommandFailure> {
    if connection_id.chars().count() > MAX_ID_CHARS {
        return Err(CommandFailure::InvalidInput);
    }
    Ok(())
}

/// The status a connection is in the moment its secret lands in the operating
/// system credential store.
///
/// Derived here rather than accepted from the caller. The webview used to state
/// it, which meant a window could declare a connection CONNECTED before
/// anything had ever been read. A stored credential proves exactly one thing:
/// the connection is ready to be turned on.
pub const STATUS_AFTER_CREDENTIAL_STORED: &str = "READY_TO_ENABLE";

/// The status of a connection with an attempt open.
pub const STATUS_ATTEMPT_OPEN: &str = "CONNECTING";
/// The status of a connection whose read completed all the way through.
pub const STATUS_COMPLETED: &str = "CONNECTED";
/// The status of a connection whose credential the provider rejected.
pub const STATUS_AUTH_EXPIRED: &str = "AUTH_EXPIRED";
/// Codex authentication is repaired by the vendor login command.
pub const STATUS_NEEDS_AUTH: &str = "NEEDS_AUTH";
/// The status of a connection that failed in a way retrying may fix.
pub const STATUS_DEGRADED: &str = "DEGRADED";
/// The status of a connection that failed in a way retrying will not fix.
pub const STATUS_ERROR: &str = "ERROR";

/// Shortest gap between two accepted completions on one connection.
///
/// A completion already costs a real network round trip, because it is refused
/// unless Rust watched that exact attempt return a body. This floor is the
/// second bound: it stops a webview looping probe and complete as fast as the
/// provider will answer, churning the connections file and the success stamp.
/// Short enough that a person pressing Test and then Refresh never notices.
pub const MIN_COMPLETION_INTERVAL_MS: u64 = 250;

/// How many consecutive failures turn a degraded connection into a broken one,
/// mirroring `NETWORK_FAILURE_ERROR_THRESHOLD` in
/// `packages/core/src/connection-state.ts`. One timeout is a bad moment.
pub const FAILURE_ERROR_THRESHOLD: u32 = 3;

/// What `connect_provider` accepts.
///
/// The secret enters Rust here and nowhere else. The caller names a provider
/// and a kind of credential, both from closed vocabularies, and nothing else:
/// no endpoint, no URL, no header, and no starting status. Which address that
/// pairing reaches is decided by `reader_route`, and the starting status is
/// derived from the fact that a credential was stored. Anything else in the
/// payload is refused, not ignored.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectProviderInput {
    pub provider_id: ProviderId,
    pub credential_kind: CredentialKind,
    pub account_alias: String,
    pub secret: String,
}

/// Replace the secret behind one existing record. The record selects the
/// provider, credential kind, endpoint and plan slot. None can be supplied by
/// the window or changed by this operation.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplaceConnectionSecretInput {
    pub connection_id: String,
    pub secret: String,
}

/// What a probe accepts: one connection, and nothing about where to go.
///
/// This is the shape the audit's confused deputy finding turned on. The old
/// input carried an `endpoint`, so a webview could pair any stored secret with
/// any address in the allowlist.
///
/// There is no such field now, and `deny_unknown_fields` means a payload that
/// carries one is REFUSED rather than quietly ignored. Ignoring it was safe in
/// the narrow sense, since nothing read it, but a caller sending an endpoint is
/// a caller that believes it can choose one, and the honest answer to that
/// belief is an error rather than silent success. It also keeps the acceptance
/// requirement literally true: IPC rejects endpoint, URL, header and caller
/// supplied status fields.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProbeInput {
    pub connection_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DisconnectInput {
    pub connection_id: String,
}

/// What `update_connection` accepts: the account alias, and only that.
///
/// The status input is gone, and a payload still carrying one is refused rather
/// than ignored. A connection's state is a consequence of what a read achieved,
/// which Rust observes and stamps, so a window that could write it could claim
/// a connection was working while nothing had been read.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateConnectionInput {
    pub connection_id: String,
    #[serde(default)]
    pub account_alias: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectionPlanInput {
    #[serde(default)]
    pub keeper_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PauseConnectionInput {
    pub connection_id: String,
    pub paused: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CacheCommitInput {
    pub text: String,
    pub generation: u64,
}

/// Why a transport never reached the provider. Closed, payload free, and
/// distinct from a status, because "no answer" and "an answer we did not like"
/// are different facts about a connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeFailure {
    Timeout,
    Connect,
    Tls,
    Oversize,
    InvalidUtf8,
}

/// What one probe reports.
///
/// A tagged union, so the webview matches on `kind` and can never read a body
/// out of a failure or a failure out of a response. Every arm carries the
/// connection, the reader that was used, and the attempt generation, so the
/// completion that follows is bound to this exact attempt: a completion
/// presenting any other generation is refused.
///
/// `reader_id` is how the TypeScript side selects a parser. It comes from the
/// stored record through `reader_route`, never from the caller, so a body can
/// only ever be handed to the parser written for the reader that fetched it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProbeOutcome {
    Response {
        connection_id: String,
        #[serde(skip)]
        account_id: String,
        reader_id: ReaderId,
        attempt_generation: u64,
        status: u16,
        /// Present only for a status in the 200 range. Every other body is
        /// dropped by the transport without being read.
        body: Option<String>,
        retry_after_seconds: Option<u64>,
    },
    TransportFailure {
        connection_id: String,
        reader_id: ReaderId,
        attempt_generation: u64,
        failure: ProbeFailure,
    },
}

/// How an attempt ended, in the TypeScript side's own terms.
///
/// A `2xx` is not a success. These three are the only ways an attempt may be
/// closed, and each one has exactly one consequence for the record:
///
///   `cache_committed` the parsed rows reached the cache under the lock.
///   `drift`           the body was well formed and no longer means what it
///                     meant. The provider changed; nothing is believed.
///   `cache_failure`   parsing worked and the write did not, so no refresh
///                     completed and no success may be claimed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptDisposition {
    CacheCommitted,
    Drift,
    CacheFailure,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompleteAttemptInput {
    pub connection_id: String,
    pub attempt_generation: u64,
    pub disposition: AttemptDisposition,
}

pub(crate) fn connect_core(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    input: ConnectProviderInput,
) -> Result<ConnectionRecord, CommandFailure> {
    connect_core_for_plan(connections, secrets, input, false)
}

fn connect_core_for_plan(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    input: ConnectProviderInput,
    multi_account: bool,
) -> Result<ConnectionRecord, CommandFailure> {
    let ConnectProviderInput {
        provider_id,
        credential_kind,
        account_alias,
        secret,
    } = input;
    /* The secret is moved into a zeroizing wrapper before anything can fail,
    so every return path below scrubs it, including the rejections. */
    let secret = Zeroizing::new(secret);
    if credential_kind == CredentialKind::CodexSession {
        let session = parse_codex_session_v1(&secret)?;
        return connect_with_secret(
            connections,
            secrets,
            provider_id,
            credential_kind,
            account_alias,
            session.access_token,
            Some(session.account_id),
            multi_account,
        );
    }
    connect_with_secret(
        connections,
        secrets,
        provider_id,
        credential_kind,
        account_alias,
        &secret,
        None,
        multi_account,
    )
}

fn connect_with_secret(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    provider_id: ProviderId,
    credential_kind: CredentialKind,
    account_alias: String,
    secret: &str,
    codex_account_id: Option<&str>,
    multi_account: bool,
) -> Result<ConnectionRecord, CommandFailure> {
    let route = reader_route(provider_id, credential_kind)?;
    /* Caps first, before anything is cloned, masked, or stored: see the
    boundary note at `capped_connection_id`. */
    /* The bound belongs to the credential KIND, so a cookie is not held to a
    key's size and a key is not given a cookie's slack. Over the bound is
    refused whole; nothing is ever truncated, because half a credential fails
    authentication in a way nobody can debug. */
    validate_secret_shape(credential_kind, secret, codex_account_id)?;
    let trimmed = secret.trim();
    let mut record = ConnectionRecord {
        id: uuid::Uuid::new_v4().to_string(),
        provider_id,
        reader_id: route.reader_id,
        credential_kind,
        account_alias,
        codex_account_id: codex_account_id.map(str::to_string),
        resolved_account_id: None,
        /* Codex tokens stay fully masked so no token edge enters the record. */
        masked_label: if credential_kind == CredentialKind::CodexSession {
            MASK_DOTS.to_string()
        } else {
            mask_label(trimmed)
        },
        created_at: now_epoch_ms(),
        base_seconds: route.reader_id.base_seconds(),
        next_refresh_at: None,
        last_attempt_at: None,
        last_success_at: None,
        attempt_generation: 0,
        body_delivered_generation: None,
        last_completion_at: None,
        ever_connected: false,
        consecutive_failures: 0,
        /* Derived, never accepted. A stored credential means ready to enable
        and nothing more: no read has happened yet. */
        status: STATUS_AFTER_CREDENTIAL_STORED.to_string(),
        legacy_grandfathered: false,
        pause_reason: None,
    };
    if provider_id != ProviderId::Openrouter {
        record.resolved_account_id = Some(resolve_with_secret(&record, Some(trimmed)).account_id().into());
    }
    /* The whole record is validated BEFORE the secret touches the credential
    store, so a request with a foreign provider, an unknown kind, an unknown
    status, or an oversized alias stores nothing anywhere. */
    validate_record(&record)?;
    secrets.store_secret(&record.id, trimmed)?;
    match connections.insert_for_plan(record.clone(), multi_account) {
        Ok(stored) => Ok(stored),
        Err(error) => {
            /* The record never landed, so the stored secret would be an orphan
            nothing can ever reach. Best effort removal, then the real error. */
            let _ = secrets.delete_secret(&record.id);
            Err(error.into())
        }
    }
}

fn validate_secret_shape(
    credential_kind: CredentialKind,
    secret: &str,
    codex_account_id: Option<&str>,
) -> Result<(), CommandFailure> {
    // A detected login may never become a pasted or stored credential.
    if crate::reader_registry::login_tool_name(credential_kind.provider().code()).is_some() {
        return Err(CommandFailure::InvalidInput);
    }
    if secret.len() > credential_kind.max_secret_bytes() || secret.trim().is_empty() {
        return Err(CommandFailure::InvalidInput);
    }
    if credential_kind == CredentialKind::CodexSession {
        if !valid_codex_token(secret.trim())
            || !codex_account_id.is_some_and(valid_codex_account_id)
        {
            return Err(CommandFailure::Protocol);
        }
    } else if codex_account_id.is_some() {
        return Err(CommandFailure::InvalidInput);
    }
    Ok(())
}

/// Validate first, then replace the credential and reset only the state that
/// belongs to the old credential. The record identity, plan slot, alias,
/// creation time and successful history remain on the same record.
pub(crate) async fn replace_connection_secret_core<T: Transport>(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    transport: &T,
    writer: &CacheWriter,
    input: ReplaceConnectionSecretInput,
) -> Result<ConnectionRecord, CommandFailure> {
    capped_connection_id(&input.connection_id)?;
    let candidate = Zeroizing::new(input.secret);
    let before = connections.get(&input.connection_id)?;
    if !before.is_active() {
        return Err(CommandFailure::Paused);
    }
    validate_secret_shape(
        before.credential_kind,
        &candidate,
        before.codex_account_id.as_deref(),
    )?;
    let candidate = candidate.trim();
    let route = reader_route(before.provider_id, before.credential_kind)?;
    let endpoint = route.endpoint.ok_or(CommandFailure::Protocol)?;
    let response = fetch_endpoint(
        transport,
        endpoint,
        route.auth,
        candidate,
        before.codex_account_id.as_deref(),
    )
    .await?;
    if matches!(response.status, 401 | 403) {
        return Err(CommandFailure::Authentication);
    }
    if !(200..=299).contains(&response.status) {
        return Err(CommandFailure::Protocol);
    }
    let body = response
        .body
        .filter(|body| !body.is_empty())
        .ok_or(CommandFailure::Protocol)?;
    let now = now_epoch_ms();
    let identity = resolve_with_secret(&before, Some(candidate));
    let rows = parse_body(route.reader_id, &body, now, identity.account_id())
        .ok_or(CommandFailure::Protocol)?;

    let mut after = before.clone();
    if after.provider_id != ProviderId::Openrouter {
        after.resolved_account_id = Some(identity.account_id().into());
    }
    after.masked_label = if after.credential_kind == CredentialKind::CodexSession {
        MASK_DOTS.to_string()
    } else {
        mask_label(candidate)
    };
    after.next_refresh_at = Some(now + after.reader_id.base_seconds() * 1_000);
    after.attempt_generation = after
        .attempt_generation
        .saturating_add(1)
        .min(MAX_ATTEMPT_GENERATION);
    after.body_delivered_generation = None;
    after.last_attempt_at = Some(now);
    after.last_completion_at = Some(now);
    after.last_success_at = Some(now);
    after.ever_connected = true;
    after.consecutive_failures = 0;
    after.status = STATUS_COMPLETED.to_string();
    validate_record(&after)?;

    connections.with_locked_connection(&before.id, |transaction| {
        if transaction.current() != &before {
            return Err(CommandFailure::StaleGeneration);
        }
        let old_secret = secrets.read_secret(&before.id)?;
        let old = resolve_with_secret(&before, Some(&old_secret));
        let retire = old != identity && !active_sibling(transaction.records(), secrets, &before, &old);
        let mut attention = before.clone();
        attention.status = STATUS_ERROR.to_string();
        attention.next_refresh_at = None;
        transaction.save(attention.clone())?;

        if let Err(error) = secrets.store_secret(&before.id, candidate) {
            /* A credential store may report failure after accepting the
            candidate. The durable error record is written first, so a failed
            rollback is visible instead of being mistaken for the old state. */
            if secrets.store_secret(&before.id, &old_secret).is_err() {
                return Err(CommandFailure::CompensationFailed);
            }
            if transaction.save(before.clone()).is_err() {
                return Err(CommandFailure::CompensationFailed);
            }
            return Err(error.into());
        }

        let mut pending = before.clone();
        pending.resolved_account_id = after.resolved_account_id.clone();
        pending.masked_label = after.masked_label.clone();
        pending.attempt_generation = after.attempt_generation;
        pending.body_delivered_generation = None;
        pending.next_refresh_at = None;
        pending.status = STATUS_ERROR.to_string();
        if let Err(error) = transaction.save(pending) {
            if secrets.store_secret(&before.id, &old_secret).is_err() {
                return Err(CommandFailure::CompensationFailed);
            }
            if transaction.save(before.clone()).is_err() {
                return Err(CommandFailure::CompensationFailed);
            }
            return Err(error.into());
        }

        if let Err(error) = crate::native_snapshot::write_saved_report(
            writer,
            transaction,
            secrets,
            identity.account_id(),
            crate::native_snapshot::CacheReport::Success(rows),
            retire.then_some(old.account_id()),
        ) {
            /* The pending record is already a visible recovery marker. If
            either external or record restoration fails, it stays visible and
            the caller receives the distinct failure. */
            if secrets.store_secret(&before.id, &old_secret).is_err() {
                return Err(CommandFailure::CompensationFailed);
            }
            if transaction.save(before.clone()).is_err() {
                return Err(CommandFailure::CompensationFailed);
            }
            return Err(error.into());
        }
        match transaction.save(after) {
            Ok(stored) => Ok(stored),
            Err(error) => {
                if secrets.store_secret(&before.id, &old_secret).is_err() {
                    return Err(CommandFailure::CompensationFailed);
                }
                if transaction.save(before.clone()).is_err() {
                    return Err(CommandFailure::CompensationFailed);
                }
                Err(error.into())
            }
        }
    })
}

/// The Codex CLI's own directory, decided the way the CLI decides it: a
/// nonempty `CODEX_HOME`, else `.codex` under the home.
fn codex_directory(codex_home: Option<PathBuf>, home: Option<PathBuf>) -> Option<PathBuf> {
    codex_home.or_else(|| home.map(|home| home.join(".codex")))
}

/// That directory on this machine, for the connect and repair boundaries.
fn codex_login_directory() -> Option<PathBuf> {
    codex_directory(crate::state::non_empty("CODEX_HOME"), crate::state::home())
}

/// The real connect boundary. Codex ignores any webview supplied secret and
/// imports both fields from the bounded vendor login file in the CLI's own
/// directory instead, then sends each field to its own persistent store.
pub(crate) fn connect_from_home_core(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    input: ConnectProviderInput,
    codex_directory: Option<&Path>,
) -> Result<ConnectionRecord, CommandFailure> {
    connect_from_home_core_for_plan(connections, secrets, input, codex_directory, false)
}

/// Repair a refused Codex record in place from the live login, proven before
/// anything is committed. The login in the CLI's directory must name this
/// record's account, and the app server started on that very directory must
/// read it for that account. Only then does its token replace the stored
/// copy under the same record (id, alias, plan slot and grandfathered status
/// kept: never a remove and add again, which would purge the record's rows
/// and could spend legacy rights), and its reading fills the cache. Any
/// failure before that leaves the prior credential and the record as they
/// were. File and keyring work runs off the async runtime.
///
/// The proof is a read the person asked for, like a replacement key's own
/// validation, so it does not wait on the collector's request gate: after
/// the detected path reads the same live login, that gate holds the account
/// for minutes, and a repair waiting on it would refuse a working login.
pub(crate) async fn repair_codex_core<R: tauri::Runtime, S: SecretStore + 'static>(
    app: &tauri::AppHandle<R>,
    connection_id: String,
    codex_directory: Option<PathBuf>,
) -> Result<crate::collector::CollectionOutcome, CommandFailure> {
    use tauri::Manager;
    let handle = app.clone();
    let staged = tauri::async_runtime::spawn_blocking(move || {
        let codex = crate::provider_detection::DetectedProviderId::Codex;
        if !handle.state::<DetectionStore>().switches.enabled(codex) {
            return Err(CommandFailure::Paused);
        }
        stage_codex_repair(
            &handle.state::<ConnectionsStore>(),
            &connection_id,
            codex_directory.as_deref(),
        )
    })
    .await
    .map_err(|_| CommandFailure::Storage)??;
    let snapshots = verify_staged_codex_login(&staged).await?;
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        commit_codex_repair(
            &handle.state::<ConnectionsStore>(),
            &*handle.state::<S>(),
            &handle.state::<Arc<CacheWriter>>(),
            staged,
            snapshots,
        )
    })
    .await
    .map_err(|_| CommandFailure::Storage)?
}

/// A Codex repair between reading the live login and committing it: the
/// record as it stood, that login, the directory it came from, and the
/// executable that will read it.
struct StagedCodexRepair {
    before: ConnectionRecord,
    login: crate::credentials::CodexCliSession,
    directory: PathBuf,
    executable: PathBuf,
}

fn codex_account(provider_account_id: &str) -> String {
    crate::provider_detection::opaque_account_id(
        crate::provider_detection::DetectedProviderId::Codex,
        provider_account_id,
    )
}

/// The first step, file reads only: an active Codex record, the live login
/// in the CLI's directory naming the record's account, and a Codex CLI.
fn stage_codex_repair(
    connections: &ConnectionsStore,
    connection_id: &str,
    codex_directory: Option<&Path>,
) -> Result<StagedCodexRepair, CommandFailure> {
    capped_connection_id(connection_id)?;
    let before = connections.get(connection_id)?;
    if before.provider_id != ProviderId::Codex
        || before.credential_kind != CredentialKind::CodexSession
    {
        return Err(CommandFailure::InvalidInput);
    }
    if !before.is_active() {
        return Err(CommandFailure::Paused);
    }
    let account_id = before
        .codex_account_id
        .as_deref()
        .ok_or(CommandFailure::Protocol)?;
    let directory = codex_directory.ok_or(CommandFailure::CodexLoginRequired)?;
    let login = read_codex_cli_secret_in(directory)?;
    validate_secret_shape(
        CredentialKind::CodexSession,
        &login.access_token,
        Some(login.account_id.as_str()),
    )?;
    if codex_account(&login.account_id) != codex_account(account_id) {
        return Err(CommandFailure::CodexOtherAccount);
    }
    let executable = match codex_runtime(&before.id, account_id) {
        crate::provider_detection::CodexRuntimeOutcome::Found(executable, _) => executable,
        crate::provider_detection::CodexRuntimeOutcome::MissingExecutable => {
            return Err(CommandFailure::CodexCliNotFound)
        }
        crate::provider_detection::CodexRuntimeOutcome::NoMatchingLogin => {
            return Err(CommandFailure::CodexLoginRequired)
        }
    };
    Ok(StagedCodexRepair {
        before,
        login,
        directory: directory.to_path_buf(),
        executable,
    })
}

/// The proof: one app server read of exactly the staged login, started on
/// the directory its token came from, answering for the record's account
/// with a reading the Codex reader accepts. Nothing local changes here.
async fn verify_staged_codex_login(
    staged: &StagedCodexRepair,
) -> Result<Vec<crate::native_snapshot::Snapshot>, CommandFailure> {
    let payload = codex_app_server_read(
        &staged.before.id,
        staged.executable.clone(),
        staged.directory.clone(),
        &staged.login.account_id,
    )
    .await?
    .map_err(|failure| match failure {
        AppServerFailure::NeedsSignIn => CommandFailure::CodexLoginRequired,
        AppServerFailure::IdentityMismatch => CommandFailure::CodexOtherAccount,
        AppServerFailure::MissingExecutable => CommandFailure::CodexCliNotFound,
        AppServerFailure::RateLimited(_) => CommandFailure::TooSoon,
        AppServerFailure::Timeout => CommandFailure::Timeout,
        AppServerFailure::Unavailable => CommandFailure::Connect,
        AppServerFailure::Protocol => CommandFailure::Protocol,
    })?;
    parse_body(
        ReaderId::CodexUsage,
        &payload.body,
        now_epoch_ms(),
        &codex_account(&staged.login.account_id),
    )
    .ok_or(CommandFailure::Protocol)
}

/// The commit, file and keyring work only, under the record's lock and only
/// while the record is still the one staged. The verified reading goes to
/// the cache first, so a refusal there changes nothing else; then the
/// verified token replaces the stored copy and the record resumes as
/// connected. A failed write puts the prior token back.
fn commit_codex_repair(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    writer: &CacheWriter,
    staged: StagedCodexRepair,
    snapshots: Vec<crate::native_snapshot::Snapshot>,
) -> Result<crate::collector::CollectionOutcome, CommandFailure> {
    use crate::collector::{CollectionOutcome, CollectorFailure};
    let StagedCodexRepair { before, login, .. } = staged;
    let id = before.id.clone();
    let now = now_epoch_ms();
    let mut after = before.clone();
    after.resolved_account_id = Some(codex_account(&login.account_id));
    after.attempt_generation = after
        .attempt_generation
        .saturating_add(1)
        .min(MAX_ATTEMPT_GENERATION);
    after.last_attempt_at = Some(now);
    after.body_delivered_generation = None;
    after.last_completion_at = Some(now);
    after.last_success_at = Some(now);
    after.ever_connected = true;
    after.consecutive_failures = 0;
    after.next_refresh_at = Some(now + after.reader_id.base_seconds() * 1_000);
    after.status = STATUS_COMPLETED.to_string();
    let outcome = connections.with_locked_connection(&id, |transaction| {
        if transaction.current() != &before {
            return Err(CommandFailure::StaleGeneration);
        }
        if crate::native_snapshot::write_saved_report(
            writer,
            transaction,
            secrets,
            &codex_account(&login.account_id),
            crate::native_snapshot::CacheReport::Success(snapshots),
            None,
        )
        .is_err()
        {
            return Ok(CollectionOutcome::Failed {
                connection_id: id.clone(),
                reason: CollectorFailure::Cache,
                status: None,
                retry_after_seconds: None,
            });
        }
        let prior = match secrets.read_secret(&id) {
            Ok(prior) => Some(prior),
            Err(CredentialError::NotFound) => None,
            Err(error) => return Err(error.into()),
        };
        let restore = |error: CommandFailure| {
            let restored = match &prior {
                Some(prior) => secrets.store_secret(&id, prior).is_ok(),
                None => !matches!(secrets.delete_secret(&id), Err(CredentialError::Store)),
            };
            if restored {
                error
            } else {
                CommandFailure::CompensationFailed
            }
        };
        secrets
            .store_secret(&id, &login.access_token)
            .map_err(|error| restore(error.into()))?;
        transaction
            .save(after)
            .map_err(|error| restore(error.into()))?;
        Ok(CollectionOutcome::CacheCommitted {
            connection_id: id.clone(),
        })
    })?;
    Ok(outcome)
}

fn connect_from_home_core_for_plan(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    input: ConnectProviderInput,
    codex_directory: Option<&Path>,
    multi_account: bool,
) -> Result<ConnectionRecord, CommandFailure> {
    if input.provider_id != ProviderId::Codex
        || input.credential_kind != CredentialKind::CodexSession
    {
        return connect_core_for_plan(connections, secrets, input, multi_account);
    }
    let ConnectProviderInput {
        provider_id,
        credential_kind,
        account_alias,
        secret,
    } = input;
    let _discarded_webview_secret = Zeroizing::new(secret);
    let directory = codex_directory.ok_or(CommandFailure::CodexLoginRequired)?;
    let imported = read_codex_cli_secret_in(directory)?;
    connect_with_secret(
        connections,
        secrets,
        provider_id,
        credential_kind,
        account_alias,
        &imported.access_token,
        Some(&imported.account_id),
        multi_account,
    )
}

/// The status a non `2xx` answer puts a connection in, and whether it counts
/// as a consecutive failure.
///
/// Rust owns this because none of it needs a parser: an authentication status
/// is an authentication status whatever the body said. The strategy's rule is
/// that Rust handles transport failures, authentication statuses, rate limiting
/// and server errors without waiting for TypeScript, and this is that table.
fn status_verdict(status: u16, failures_after: u32, reader_id: ReaderId) -> (&'static str, bool) {
    match status {
        200..=299 => (STATUS_ATTEMPT_OPEN, false),
        /* The provider says the credential is no longer good. Retrying cannot
        fix it, so it never becomes a failure count: it needs a person. */
        401 | 403 if reader_id == ReaderId::CodexUsage => (STATUS_NEEDS_AUTH, false),
        401 | 403 => (STATUS_AUTH_EXPIRED, false),
        /* Rate limited and server side faults are both worth retrying, so they
        degrade and escalate on repetition like any other failure. */
        _ => (escalated(failures_after), true),
    }
}

/// Degraded until the failures pile up, then broken.
fn escalated(failures_after: u32) -> &'static str {
    if failures_after >= FAILURE_ERROR_THRESHOLD {
        STATUS_ERROR
    } else {
        STATUS_DEGRADED
    }
}

/// Split a legacy v1 Codex envelope exactly once. The connection update lands
/// first; if the smaller token write fails, the new field is rolled back so
/// the old envelope remains a complete retryable source.
fn migrate_codex_credential_if_needed(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    record: &mut ConnectionRecord,
    stored: &str,
) -> Result<Option<Zeroizing<String>>, CommandFailure> {
    if record.credential_kind != CredentialKind::CodexSession {
        return Ok(None);
    }
    let Ok(legacy) = parse_codex_session_v1(stored) else {
        if valid_codex_token(stored)
            && record
                .codex_account_id
                .as_deref()
                .is_some_and(valid_codex_account_id)
        {
            return Ok(None);
        }
        return Err(CommandFailure::Protocol);
    };
    if record
        .codex_account_id
        .as_deref()
        .is_some_and(|account_id| account_id != legacy.account_id)
    {
        return Err(CommandFailure::Protocol);
    }
    let token = Zeroizing::new(legacy.access_token.to_string());
    let account_id = legacy.account_id.to_string();
    let added_account_id = record.codex_account_id.is_none();
    if added_account_id {
        *record = connections.update(&record.id, |it| {
            it.codex_account_id = Some(account_id.clone());
        })?;
    }
    if let Err(error) = secrets.store_secret(&record.id, &token) {
        if added_account_id {
            let _ = connections.update(&record.id, |it| it.codex_account_id = None);
            record.codex_account_id = None;
        }
        return Err(error.into());
    }
    Ok(Some(token))
}

/// Open one attempt: bump the generation, stamp the attempt time, and hand back
/// the record as it now stands.
///
/// The bump happens BEFORE the request, which is what makes a completion
/// verifiable: the webview learns the generation from the outcome, and a
/// completion carrying any other generation belonged to an attempt that has
/// already been superseded and is refused.
fn open_attempt(
    connections: &ConnectionsStore,
    record: &ConnectionRecord,
    account_id: &str,
) -> Result<ConnectionRecord, CommandFailure> {
    let at = now_epoch_ms();
    connections.compare_and_mutate(&record.id, |it| {
        if it.attempt_generation != record.attempt_generation || !it.is_active() {
            return Err(CommandFailure::StaleGeneration);
        }
        if it.provider_id != ProviderId::Openrouter {
            it.resolved_account_id = Some(account_id.into());
        }
        it.attempt_generation = it
            .attempt_generation
            .saturating_add(1)
            .min(MAX_ATTEMPT_GENERATION);
        it.last_attempt_at = Some(at);
        it.status = STATUS_ATTEMPT_OPEN.to_string();
        Ok(())
    })
}

/// Record what a finished request did to the connection, without deciding
/// anything a parser has to decide.
fn settle_request(
    connections: &ConnectionsStore,
    id: &str,
    status: Option<u16>,
    delivered_body: bool,
    generation: u64,
) -> Result<(), CommandFailure> {
    connections.update(id, |it| {
        let failures_after = it
            .consecutive_failures
            .saturating_add(1)
            .min(MAX_CONSECUTIVE_FAILURES);
        /* The witness. Set only when THIS process watched this attempt come
        back in the 200 range carrying a body, and cleared otherwise, so a
        witness can never outlive the attempt that earned it. Everything the
        completion path is allowed to believe rests on this line. */
        it.body_delivered_generation = if delivered_body {
            Some(generation)
        } else {
            None
        };
        match status {
            Some(status) => {
                let (next, counted) = status_verdict(status, failures_after, it.reader_id);
                if counted {
                    it.consecutive_failures = failures_after;
                }
                it.status = next.to_string();
            }
            /* Nothing reached the provider, which is the plainest failure
            there is. */
            None => {
                it.consecutive_failures = failures_after;
                it.status = escalated(failures_after).to_string();
            }
        }
    })?;
    Ok(())
}

/// Where a Codex read starts: the executable, and the login home detection
/// finds for this account. A test puts its own in their place.
fn codex_runtime(
    record_id: &str,
    provider_account_id: &str,
) -> crate::provider_detection::CodexRuntimeOutcome {
    #[cfg(test)]
    let runtime = CODEX_RUNTIME_TEST_RESPONSES
        .lock()
        .ok()
        .and_then(|mut responses| responses.remove(record_id))
        .map(|runtime| match runtime {
            TestCodexRuntime::Resolved(runtime) => runtime,
            TestCodexRuntime::StoredHome(home) => {
                crate::provider_detection::codex_runtime_for_test_home(provider_account_id, &home)
            }
        })
        .unwrap_or(crate::provider_detection::CodexRuntimeOutcome::MissingExecutable);
    #[cfg(not(test))]
    let runtime = {
        let _ = record_id;
        crate::provider_detection::current_codex_runtime(provider_account_id)
    };
    runtime
}

/// One app server read of a Codex login home, answering for the expected
/// account. A test scripts the answer and sees which home was asked.
async fn codex_app_server_read(
    record_id: &str,
    executable: PathBuf,
    codex_home: PathBuf,
    provider_account_id: &str,
) -> Result<Result<crate::codex_app_server::RateLimitsPayload, AppServerFailure>, CommandFailure> {
    #[cfg(test)]
    let injected = {
        if let Ok(mut homes) = CODEX_APP_SERVER_TEST_HOMES.lock() {
            homes.push((record_id.to_string(), codex_home.clone()));
        }
        CODEX_APP_SERVER_TEST_RESPONSES
            .lock()
            .ok()
            .and_then(|mut responses| responses.remove(record_id))
    };
    #[cfg(not(test))]
    let injected: Option<Result<String, AppServerFailure>> = {
        let _ = record_id;
        None
    };
    if let Some(injected) = injected {
        return Ok(injected.map(|body| crate::codex_app_server::RateLimitsPayload { body }));
    }
    let expected_account_id = crate::provider_detection::opaque_account_id(
        crate::provider_detection::DetectedProviderId::Codex,
        provider_account_id,
    );
    tauri::async_runtime::spawn_blocking(move || {
        read_rate_limits_for_home(&executable, &codex_home, &expected_account_id)
    })
    .await
    .map_err(|_| CommandFailure::Storage)
}

pub(crate) async fn probe_core<T: Transport>(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    transport: &T,
    input: ProbeInput,
) -> Result<ProbeOutcome, CommandFailure> {
    capped_connection_id(&input.connection_id)?;
    let mut record = connections.get(&input.connection_id)?;
    if !record.is_active() {
        return Err(CommandFailure::Paused);
    }
    /* The address comes from the record's own provider and credential kind,
    through the one routing function, and from nowhere else. A tampered record
    whose pairing has no route is refused here, before the secret is read. */
    let route = reader_route(record.provider_id, record.credential_kind)?;
    /* The secret is read inside this privileged call, used for one request,
    and dropped. It is never part of the return value. */
    let secret = secrets.read_secret(&record.id)?;
    let migrated = migrate_codex_credential_if_needed(connections, secrets, &mut record, &secret)?;
    let request_secret = migrated.as_deref().unwrap_or(&secret);
    // Bind the reading to the login actually sent, even if the credential changes in flight.
    let account_id = resolve_with_secret(&record, Some(request_secret)).account_id().to_owned();
    let opened = open_attempt(connections, &record, &account_id)?;
    let attempt_generation = opened.attempt_generation;
    if record.provider_id == ProviderId::Codex {
        let provider_account_id = record
            .codex_account_id
            .as_deref()
            .ok_or(CommandFailure::Protocol)?;
        let (executable, codex_home) = match codex_runtime(&record.id, provider_account_id) {
            crate::provider_detection::CodexRuntimeOutcome::Found(exe, home) => (exe, home),
            crate::provider_detection::CodexRuntimeOutcome::MissingExecutable => {
                settle_request(connections, &record.id, None, false, attempt_generation)?;
                return Err(CommandFailure::CodexCliNotFound);
            }
            crate::provider_detection::CodexRuntimeOutcome::NoMatchingLogin => {
                settle_request(connections, &record.id, None, false, attempt_generation)?;
                return Err(CommandFailure::CodexLoginRequired);
            }
        };
        let response =
            codex_app_server_read(&record.id, executable, codex_home, provider_account_id).await?;
        return match response {
            Ok(payload) => {
                settle_request(
                    connections,
                    &record.id,
                    Some(200),
                    !payload.body.is_empty(),
                    attempt_generation,
                )?;
                Ok(ProbeOutcome::Response {
                    account_id,
                    connection_id: record.id,
                    reader_id: route.reader_id,
                    attempt_generation,
                    status: 200,
                    body: Some(payload.body),
                    retry_after_seconds: None,
                })
            }
            Err(AppServerFailure::NeedsSignIn) => {
                settle_request(
                    connections,
                    &record.id,
                    Some(401),
                    false,
                    attempt_generation,
                )?;
                Ok(ProbeOutcome::Response {
                    account_id,
                    connection_id: record.id,
                    reader_id: route.reader_id,
                    attempt_generation,
                    status: 401,
                    body: None,
                    retry_after_seconds: None,
                })
            }
            Err(AppServerFailure::IdentityMismatch) => {
                settle_request(
                    connections,
                    &record.id,
                    Some(403),
                    false,
                    attempt_generation,
                )?;
                Ok(ProbeOutcome::Response {
                    account_id,
                    connection_id: record.id,
                    reader_id: route.reader_id,
                    attempt_generation,
                    status: 403,
                    body: None,
                    retry_after_seconds: None,
                })
            }
            Err(AppServerFailure::MissingExecutable) => {
                settle_request(connections, &record.id, None, false, attempt_generation)?;
                Err(CommandFailure::CodexCliNotFound)
            }
            Err(AppServerFailure::RateLimited(retry_after_seconds)) => {
                settle_request(
                    connections,
                    &record.id,
                    Some(429),
                    false,
                    attempt_generation,
                )?;
                Ok(ProbeOutcome::Response {
                    account_id,
                    connection_id: record.id,
                    reader_id: route.reader_id,
                    attempt_generation,
                    status: 429,
                    body: None,
                    retry_after_seconds,
                })
            }
            Err(failure) => {
                settle_request(connections, &record.id, None, false, attempt_generation)?;
                Ok(ProbeOutcome::TransportFailure {
                    connection_id: record.id,
                    reader_id: route.reader_id,
                    attempt_generation,
                    failure: match failure {
                        AppServerFailure::Timeout => ProbeFailure::Timeout,
                        AppServerFailure::Unavailable => ProbeFailure::Connect,
                        AppServerFailure::Protocol => ProbeFailure::InvalidUtf8,
                        AppServerFailure::NeedsSignIn
                        | AppServerFailure::IdentityMismatch
                        | AppServerFailure::MissingExecutable
                        | AppServerFailure::RateLimited(_) => unreachable!(),
                    },
                })
            }
        };
    }
    let endpoint = route.endpoint.ok_or(CommandFailure::Protocol)?;
    let fetched = fetch_endpoint(
        transport,
        endpoint,
        route.auth,
        request_secret,
        record.codex_account_id.as_deref(),
    )
    .await;
    match fetched {
        Ok(outcome) => {
            /* A 2xx with no body is not a delivered body, and neither is a 2xx
            with an EMPTY one: no parser in the product can read a meter out of
            zero bytes, so allowing it would leave a forgery surface for nothing
            in return. The transport drops every non 2xx body unread, so this is
            exactly "the webview received something it could have parsed". */
            let delivered = (200..=299).contains(&outcome.status)
                && outcome.body.as_deref().is_some_and(|body| !body.is_empty());
            settle_request(
                connections,
                &record.id,
                Some(outcome.status),
                delivered,
                attempt_generation,
            )?;
            Ok(ProbeOutcome::Response {
                account_id,
                connection_id: record.id,
                reader_id: route.reader_id,
                attempt_generation,
                status: outcome.status,
                body: outcome.body,
                retry_after_seconds: outcome.retry_after_seconds,
            })
        }
        Err(error) => {
            settle_request(connections, &record.id, None, false, attempt_generation)?;
            Ok(ProbeOutcome::TransportFailure {
                connection_id: record.id,
                reader_id: route.reader_id,
                attempt_generation,
                failure: match error {
                    NetError::Timeout => ProbeFailure::Timeout,
                    NetError::Connect => ProbeFailure::Connect,
                    NetError::Tls => ProbeFailure::Tls,
                    NetError::TooLarge => ProbeFailure::Oversize,
                    NetError::Protocol => ProbeFailure::InvalidUtf8,
                },
            })
        }
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) async fn test_core<T: Transport>(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    transport: &T,
    input: ProbeInput,
) -> Result<ProbeOutcome, CommandFailure> {
    probe_core(connections, secrets, transport, input).await
}

/// Close one attempt, and stamp success only if one actually happened.
///
/// The generation check is the whole point: a completion is a claim about one
/// specific request, and a claim about a request that has been superseded is
/// refused rather than applied to the newer one.
///
/// All of it happens inside ONE locked compare and mutate. It used to read the
/// record, decide, and then write in a second locked operation, and the window
/// between the two was wide enough to lose the whole guarantee: two concurrent
/// completions could both read an unspent witness and both pass, so one real
/// provider response would stamp two successes, and a probe arriving in that
/// window could move the generation so a completion was applied to an attempt
/// it had already been superseded by. A check that is not held together with
/// the write it authorises is not a check.
pub(crate) fn complete_attempt_core(
    connections: &ConnectionsStore,
    input: CompleteAttemptInput,
) -> Result<ConnectionRecord, CommandFailure> {
    capped_connection_id(&input.connection_id)?;
    let at = now_epoch_ms();
    connections.compare_and_mutate(&input.connection_id, |record| {
        if record.attempt_generation != input.attempt_generation {
            return Err(CommandFailure::StaleGeneration);
        }
        /*
         * The invariant that makes CONNECTED mean something.
         *
         * A generation on its own is only a number the webview was told.
         * Checking nothing else, a webview could learn it from an attempt that
         * came back 401, or 500, or that never reached the provider at all, and
         * then close that attempt as parsed and be marked CONNECTED with a
         * success timestamp. That is a claim about a read that never happened.
         *
         * So the completion is refused unless RUST watched this exact attempt
         * return a body. Every disposition needs it, not just the successful
         * ones: drift claims a body failed to parse and cache_failure claims
         * one parsed, and neither is possible without a body. When no body
         * arrived there is nothing to complete, and Rust has already settled
         * the status itself.
         */
        if record.body_delivered_generation != Some(input.attempt_generation) {
            return Err(CommandFailure::NoDeliveredBody);
        }
        /* The second bound: a completion already costs a real round trip, and
        this stops a loop of them churning the record. Compared with saturating
        arithmetic so a clock that moved backwards cannot open a window. */
        if let Some(previous) = record.last_completion_at {
            if at.saturating_sub(previous) < MIN_COMPLETION_INTERVAL_MS {
                return Err(CommandFailure::TooSoon);
            }
        }

        /*
         * The invariant that makes CONNECTED mean something.
         *
         * A generation on its own is only a number the webview was told.
         * Checking nothing else, a webview could learn it from an attempt that
         * came back 401, or 500, or that never reached the provider at all, and
         * then close that attempt as parsed and be marked CONNECTED with a
         * success timestamp. That is a claim about a read that never happened.
         *
         * So the completion is refused unless RUST watched this exact attempt
         * return a body. Every disposition needs it, not just the successful
         * ones: drift claims a body failed to parse and cache_failure claims
         * one parsed, and neither is possible without a body. When no body
         * arrived there is nothing to complete, and Rust has already settled
         * the status itself.
         */

        /* The second bound: a completion already costs a real round trip, and
        this stops a loop of them churning the record. Compared with saturating
        arithmetic so a clock that moved backwards cannot open a window. */

        record.last_completion_at = Some(at);
        /* The witness is spent, in the same locked operation that just checked
        it. One attempt, one completion: a second caller that read the same
        witness a moment earlier cannot exist, because there was no moment
        earlier to read it in. */
        record.body_delivered_generation = None;
        match input.disposition {
            // Tests and refreshes only succeed once their rows reach the cache.
            AttemptDisposition::CacheCommitted => {
                record.last_success_at = Some(at);
                record.ever_connected = true;
                record.consecutive_failures = 0;
                record.status = STATUS_COMPLETED.to_string();
            }
            /* The provider answered well and no longer means what it meant. The
            connection is in error and the success stamp does not move, so
            nothing downstream can read this as a working refresh. */
            AttemptDisposition::Drift | AttemptDisposition::CacheFailure => {
                record.status = STATUS_ERROR.to_string();
            }
        }
        Ok(())
    })
}

fn active_sibling(
    records: &[ConnectionRecord],
    secrets: &impl SecretStore,
    record: &ConnectionRecord,
    identity: &PollIdentity,
) -> bool {
    records.iter().any(|other| other.id != record.id && other.is_active()
        && other.provider_id == record.provider_id && resolve_connection(other, secrets) == *identity)
}

fn inactive_ids<'a>(
    records: &[ConnectionRecord],
    secrets: &impl SecretStore,
    record: &'a ConnectionRecord,
    identity: &'a PollIdentity,
) -> Vec<&'a str> {
    let mut ids = vec![record.id.as_str()];
    if identity.account_id() != record.id && !active_sibling(records, secrets, record, identity) {
        ids.push(identity.account_id());
    }
    ids
}

pub(crate) fn disconnect_core(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    writer: &CacheWriter,
    input: DisconnectInput,
) -> Result<(), CommandFailure> {
    capped_connection_id(&input.connection_id)?;
    connections.with_locked_connection(&input.connection_id, |transaction| {
        let record = transaction.current();
        let provider = record.provider_id.code();
        let identity = resolve_connection(record, secrets);
        let ids = inactive_ids(transaction.records(), secrets, record, &identity);
        // An orphan secret would be unreachable. A missing one is harmless.
        match secrets.delete_secret(&record.id) {
            Ok(()) | Err(CredentialError::NotFound) => {}
            Err(error) => return Err(error.into()),
        }
        // A late saved report must not undo the removal. Publish both ids
        // and remove the record before attempting the fallible purge.
        writer.record_removal(provider, &ids)?;
        let ids: Vec<_> = ids.into_iter().map(str::to_owned).collect();
        transaction.remove()?;
        writer.purge(|row| row["provider"] == provider && ids.iter().any(|id| row["accountId"] == *id))?;
        Ok(())
    })
}

pub(crate) fn reconcile_plan_core(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    writer: &CacheWriter,
    multi_account: bool,
    keeper_ids: &[String],
) -> Result<Vec<ConnectionRecord>, CommandFailure> {
    let records = connections.apply_plan(multi_account, keeper_ids)?;
    for record in records.iter().filter(|record| !record.is_active()) {
        let identity = resolve_connection(record, secrets);
        for id in inactive_ids(&records, secrets, record, &identity) {
            crate::native_snapshot::purge_connection_rows(writer, record.provider_id.code(), id)?;
        }
    }
    Ok(records)
}

pub(crate) fn set_connection_paused_core(
    connections: &ConnectionsStore,
    secrets: &impl SecretStore,
    writer: &CacheWriter,
    input: PauseConnectionInput,
    multi_account: bool,
) -> Result<ConnectionRecord, CommandFailure> {
    capped_connection_id(&input.connection_id)?;
    connections.list_resolved(secrets)?;
    let record = connections.set_user_paused(&input.connection_id, input.paused, multi_account)?;
    if !record.is_active() {
        let identity = resolve_connection(&record, secrets);
        for id in inactive_ids(&connections.list()?, secrets, &record, &identity) {
            crate::native_snapshot::purge_connection_rows(writer, record.provider_id.code(), id)?;
        }
    }
    Ok(record)
}

pub(crate) fn update_core(
    connections: &ConnectionsStore,
    input: UpdateConnectionInput,
) -> Result<ConnectionRecord, CommandFailure> {
    /* Caps and vocabulary first, before the store is even opened: see the
    boundary note at `capped_connection_id`. */
    capped_connection_id(&input.connection_id)?;
    if let Some(account_alias) = &input.account_alias {
        if !valid_alias(account_alias) {
            return Err(CommandFailure::InvalidInput);
        }
    }
    let updated = connections.update(&input.connection_id, |it| {
        if let Some(account_alias) = input.account_alias {
            it.account_alias = account_alias;
        }
    })?;
    Ok(updated)
}

#[tauri::command]
pub async fn connect_provider(
    connections: State<'_, ConnectionsStore>,
    secrets: State<'_, KeyringStore>,
    input: ConnectProviderInput,
) -> Result<ConnectionRecord, CommandFailure> {
    let codex_directory = codex_login_directory();
    let multi_account = crate::pro::multi_account_enabled(&*secrets);
    connect_from_home_core_for_plan(
        &connections,
        &*secrets,
        input,
        codex_directory.as_deref(),
        multi_account,
    )
}

/// Connect for a Codex record the provider refused: repaired in place from
/// the live login, which one read proves before anything changes
/// (`repair_codex_core`). The window sends `{ input: { connection_id } }`.
#[tauri::command]
pub async fn repair_codex_connection<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    input: ProbeInput,
) -> Result<crate::collector::CollectionOutcome, CommandFailure> {
    use tauri::Manager;
    let outcome =
        repair_codex_core::<R, KeyringStore>(&app, input.connection_id, codex_login_directory())
            .await?;
    app.state::<crate::collector_runtime::CollectorRuntime>()
        .record_pass(outcome.failure(), true);
    Ok(outcome)
}

#[tauri::command]
pub async fn replace_connection_secret(
    connections: State<'_, ConnectionsStore>,
    secrets: State<'_, KeyringStore>,
    transport: State<'_, ReqwestTransport>,
    writer: State<'_, Arc<CacheWriter>>,
    runtime: State<'_, crate::collector_runtime::CollectorRuntime>,
    input: ReplaceConnectionSecretInput,
) -> Result<ConnectionRecord, CommandFailure> {
    let replaced = replace_connection_secret_core(
        &connections,
        &*secrets,
        &*transport,
        writer.inner().as_ref(),
        input,
    )
    .await?;
    runtime.record_pass(None, true);
    Ok(replaced)
}

#[tauri::command]
pub async fn test_provider(
    connections: State<'_, ConnectionsStore>,
    secrets: State<'_, KeyringStore>,
    transport: State<'_, ReqwestTransport>,
    writer: State<'_, Arc<CacheWriter>>,
    runtime: State<'_, crate::collector_runtime::CollectorRuntime>,
    policy: State<'_, crate::request_policy::RequestPolicy>,
    detection: State<'_, DetectionStore>,
    input: ProbeInput,
) -> Result<crate::collector::CollectionOutcome, CommandFailure> {
    let outcome = crate::collector_runtime::run_guarded(
        &runtime,
        &detection.switches,
        &policy,
        &connections,
        &*secrets,
        &*transport,
        Arc::clone(&writer),
        input.connection_id,
        crate::collector::CollectionMode::Test,
    )
    .await?;
    runtime.record_pass(outcome.failure(), true);
    Ok(outcome)
}

#[tauri::command]
pub async fn refresh_provider(
    connections: State<'_, ConnectionsStore>,
    secrets: State<'_, KeyringStore>,
    transport: State<'_, ReqwestTransport>,
    writer: State<'_, Arc<CacheWriter>>,
    runtime: State<'_, crate::collector_runtime::CollectorRuntime>,
    policy: State<'_, crate::request_policy::RequestPolicy>,
    detection: State<'_, DetectionStore>,
    input: ProbeInput,
) -> Result<crate::collector::CollectionOutcome, CommandFailure> {
    let outcome = crate::collector_runtime::run_guarded(
        &runtime,
        &detection.switches,
        &policy,
        &connections,
        &*secrets,
        &*transport,
        Arc::clone(&writer),
        input.connection_id,
        crate::collector::CollectionMode::Refresh,
    )
    .await?;
    runtime.record_pass(outcome.failure(), true);
    Ok(outcome)
}

#[tauri::command]
pub fn disabled_providers(
    detection: State<'_, DetectionStore>,
) -> Vec<crate::provider_detection::DetectedProviderId> {
    detection.switches.disabled()
}

#[tauri::command]
pub async fn set_provider_enabled(
    app: tauri::AppHandle,
    provider: crate::provider_detection::DetectedProviderId,
    enabled: bool,
) -> Result<(), String> {
    use tauri::Manager;
    app.state::<DetectionStore>()
        .switches
        .set(provider, enabled)?;
    if enabled {
        rescan_detected_providers(app).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn refresh_home(
    app: tauri::AppHandle,
    providers: Vec<crate::provider_detection::DetectedProviderId>,
) -> crate::collector_runtime::HomeRefreshOutcome {
    crate::collector_runtime::run_pass(&app, Some(&providers)).await
}

#[tauri::command]
pub fn collector_status(
    runtime: State<'_, crate::collector_runtime::CollectorRuntime>,
) -> crate::collector_runtime::CollectorStatus {
    runtime.status()
}

#[tauri::command]
pub async fn disconnect_provider(
    connections: State<'_, ConnectionsStore>,
    secrets: State<'_, KeyringStore>,
    writer: State<'_, Arc<CacheWriter>>,
    input: DisconnectInput,
) -> Result<(), CommandFailure> {
    disconnect_core(&connections, &*secrets, writer.inner().as_ref(), input)
}

#[tauri::command]
pub async fn list_connections(
    connections: State<'_, ConnectionsStore>,
) -> Result<Vec<ConnectionRecord>, CommandFailure> {
    Ok(connections.list()?)
}

/// Legacy completion declaration retained for its boundary tests. It is not
/// registered with Tauri now that native collection owns the transaction.
#[tauri::command]
pub async fn complete_attempt(
    connections: State<'_, ConnectionsStore>,
    input: CompleteAttemptInput,
) -> Result<ConnectionRecord, CommandFailure> {
    complete_attempt_core(&connections, input)
}

#[tauri::command]
pub async fn update_connection(
    connections: State<'_, ConnectionsStore>,
    input: UpdateConnectionInput,
) -> Result<ConnectionRecord, CommandFailure> {
    update_core(&connections, input)
}

#[tauri::command]
pub fn reconcile_connection_plan(
    input: ConnectionPlanInput,
    connections: State<'_, ConnectionsStore>,
    secrets: State<'_, KeyringStore>,
    writer: State<'_, Arc<CacheWriter>>,
) -> Result<Vec<ConnectionRecord>, CommandFailure> {
    reconcile_plan_core(
        &connections,
        &*secrets,
        writer.inner().as_ref(),
        crate::pro::multi_account_enabled(&*secrets),
        &input.keeper_ids,
    )
}

#[tauri::command]
pub fn set_connection_paused(
    input: PauseConnectionInput,
    connections: State<'_, ConnectionsStore>,
    secrets: State<'_, KeyringStore>,
    writer: State<'_, Arc<CacheWriter>>,
) -> Result<ConnectionRecord, CommandFailure> {
    set_connection_paused_core(
        &connections,
        &*secrets,
        writer.inner().as_ref(),
        input,
        crate::pro::multi_account_enabled(&*secrets),
    )
}

#[tauri::command(async)]
pub async fn detect_local_tools() -> Result<LocalToolDetection, String> {
    tauri::async_runtime::spawn_blocking(claude_detect::detect)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_detected_providers(app: tauri::AppHandle) -> DetectionReport {
  use tauri::Manager;
    app.state::<DetectionStore>().report()
}

#[tauri::command]
pub async fn rescan_detected_providers(app: tauri::AppHandle) -> Result<DetectionReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        app.state::<DetectionStore>().rescan()
    })
    .await
    .map_err(|_| "Provider scan unavailable".to_string())
}

#[tauri::command]
pub async fn claude_connect_preflight(input: ClaudeConnectInput) -> ClaudePreflightVerdict {
    tauri::async_runtime::spawn_blocking(move || claude_connect::preflight(input))
        .await
        .unwrap_or_else(|_| claude_connect::unavailable_preflight())
}

/// Legacy cache handshake declaration retained for its boundary tests. It is
/// not registered with Tauri now that native collection owns cache writes.
#[tauri::command]
pub async fn cache_begin_write(
    writer: State<'_, Arc<CacheWriter>>,
) -> Result<CacheWriteBegin, CommandFailure> {
    let writer = Arc::clone(&writer);
    let begun = tauri::async_runtime::spawn_blocking(move || writer.begin())
        .await
        .map_err(|_| CommandFailure::Storage)??;
    Ok(begun)
}

/// The commit with its boundary cap in front, testable without a runtime.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn cache_commit_core(
    writer: &CacheWriter,
    text: &str,
    generation: u64,
) -> Result<(), CommandFailure> {
    /* Cap before the handshake: an oversized text is refused before any lock
    work, session lookup, or disk write. See the boundary note at
    `capped_connection_id` for why this exists although Tauri has already
    carried the payload once. */
    if text.len() as u64 > MAX_JSON_FILE_BYTES {
        return Err(CommandFailure::TooLarge);
    }
    writer.commit(text, generation)?;
    Ok(())
}

/// Legacy cache handshake declaration retained for its boundary tests. It is
/// not registered with Tauri now that native collection owns cache writes.
#[tauri::command]
pub async fn cache_commit_write(
    writer: State<'_, Arc<CacheWriter>>,
    input: CacheCommitInput,
) -> Result<(), CommandFailure> {
    let writer = Arc::clone(&writer);
    let CacheCommitInput { text, generation } = input;
    tauri::async_runtime::spawn_blocking(move || cache_commit_core(&writer, &text, generation))
        .await
        .map_err(|_| CommandFailure::Storage)??;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::encode_codex_session_v1;
    use crate::net::{ProviderEndpoint, TransportFailure};
    use crate::reader_registry::MAX_KEY_SECRET_BYTES;
    use crate::test_support::{FailingTransport, InMemorySecrets, RecordingTransport, TempDir};
    use std::fs;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    };

    const SECRET_MARKER: &str = "SECRET-MARKER-4f9a-do-not-echo-1234";
    const HEADER_MARKER: &str = "Bearer SECRET-MARKER-4f9a-do-not-echo-1234";
    const BODY_MARKER: &str = "BODY-MARKER-not-for-errors";
    const URL_MARKER: &str = "https://openrouter.ai/api/v1/key";

    fn stores(dir: &TempDir) -> (ConnectionsStore, InMemorySecrets) {
        (
            ConnectionsStore::at(Some(dir.path().to_path_buf())),
            InMemorySecrets::new(),
        )
    }

    fn seed_connection_cache(dir: &TempDir, first: &str, second: &str) -> serde_json::Value {
        let suppression = serde_json::json!({
            "provider": "OPENROUTER",
            "accountId": "drift-account",
            "reason": "drift",
            "suppressedAt": "2026-09-07T12:27:00.000Z"
        });
        let document = serde_json::json!({
            "version": 2,
            "snapshots": [
                { "provider": "OPENROUTER", "accountId": first, "marker": "first" },
                { "provider": "OPENROUTER", "accountId": second, "marker": "second" },
                { "provider": "CODEX", "accountId": "other-account", "marker": "other" }
            ],
            "suppressions": [suppression]
        });
        std::fs::write(
            dir.path().join(crate::cache_write::CACHE_FILE_NAME),
            document.to_string(),
        )
        .expect("seed cache");
        document
    }

    fn cached_document(dir: &TempDir) -> serde_json::Value {
        let text = std::fs::read_to_string(dir.path().join(crate::cache_write::CACHE_FILE_NAME))
            .expect("cache");
        serde_json::from_str(&text).expect("cache document")
    }

    /// Models Windows Credential Manager's 2560 byte UTF 16 blob ceiling.
    struct WindowsCeilingSecrets {
        inner: InMemorySecrets,
    }

    impl WindowsCeilingSecrets {
        fn new() -> Self {
            Self {
                inner: InMemorySecrets::new(),
            }
        }
    }

    impl SecretStore for WindowsCeilingSecrets {
        fn store_secret(&self, connection_id: &str, secret: &str) -> Result<(), CredentialError> {
            if secret.encode_utf16().count() * 2 > 2_560 {
                return Err(CredentialError::Store);
            }
            self.inner.store_secret(connection_id, secret)
        }

        fn read_secret(&self, connection_id: &str) -> Result<Zeroizing<String>, CredentialError> {
            self.inner.read_secret(connection_id)
        }

        fn delete_secret(&self, connection_id: &str) -> Result<(), CredentialError> {
            self.inner.delete_secret(connection_id)
        }
    }

    struct FailNextWriteSecrets {
        inner: InMemorySecrets,
        fail_next: Mutex<bool>,
    }

    impl FailNextWriteSecrets {
        fn new() -> Self {
            Self {
                inner: InMemorySecrets::new(),
                fail_next: Mutex::new(false),
            }
        }

        fn fail_next_write(&self) {
            *self.fail_next.lock().expect("failure flag") = true;
        }
    }

    impl SecretStore for FailNextWriteSecrets {
        fn store_secret(&self, connection_id: &str, secret: &str) -> Result<(), CredentialError> {
            let fail =
                std::mem::take(&mut *self.fail_next.lock().map_err(|_| CredentialError::Store)?);
            self.inner.store_secret(connection_id, secret)?;
            if fail {
                Err(CredentialError::Store)
            } else {
                Ok(())
            }
        }

        fn read_secret(&self, connection_id: &str) -> Result<Zeroizing<String>, CredentialError> {
            self.inner.read_secret(connection_id)
        }

        fn delete_secret(&self, connection_id: &str) -> Result<(), CredentialError> {
            self.inner.delete_secret(connection_id)
        }
    }

    struct SnapshotReadSecrets {
        inner: InMemorySecrets,
        original: Mutex<Option<String>>,
        snapshot_reads: AtomicUsize,
    }

    impl SnapshotReadSecrets {
        fn new() -> Self {
            Self {
                inner: InMemorySecrets::new(),
                original: Mutex::new(None),
                snapshot_reads: AtomicUsize::new(0),
            }
        }

        fn arm_two_original_reads(&self, connection_id: &str) {
            let original = self
                .inner
                .read_secret(connection_id)
                .expect("original secret");
            *self.original.lock().expect("original slot") = Some(original.to_string());
            self.snapshot_reads.store(2, Ordering::SeqCst);
        }

        fn finish_race(&self) {
            self.snapshot_reads.store(0, Ordering::SeqCst);
        }

        fn stored_count(&self) -> usize {
            self.inner.stored_count()
        }
    }

    impl SecretStore for SnapshotReadSecrets {
        fn store_secret(&self, connection_id: &str, secret: &str) -> Result<(), CredentialError> {
            self.inner.store_secret(connection_id, secret)
        }

        fn read_secret(&self, connection_id: &str) -> Result<Zeroizing<String>, CredentialError> {
            if self
                .snapshot_reads
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |remaining| {
                    remaining.checked_sub(1)
                })
                .is_ok()
            {
                return self
                    .original
                    .lock()
                    .map_err(|_| CredentialError::Store)?
                    .clone()
                    .map(Zeroizing::new)
                    .ok_or(CredentialError::NotFound);
            }
            self.inner.read_secret(connection_id)
        }

        fn delete_secret(&self, connection_id: &str) -> Result<(), CredentialError> {
            self.inner.delete_secret(connection_id)
        }
    }

    struct FailedWriteAndRollbackSecrets {
        inner: InMemorySecrets,
        failures_left: AtomicUsize,
    }

    impl FailedWriteAndRollbackSecrets {
        fn new() -> Self {
            Self {
                inner: InMemorySecrets::new(),
                failures_left: AtomicUsize::new(0),
            }
        }

        fn fail_write_and_rollback(&self) {
            self.failures_left.store(2, Ordering::SeqCst);
        }
    }

    impl SecretStore for FailedWriteAndRollbackSecrets {
        fn store_secret(&self, connection_id: &str, secret: &str) -> Result<(), CredentialError> {
            self.inner.store_secret(connection_id, secret)?;
            if self
                .failures_left
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |remaining| {
                    remaining.checked_sub(1)
                })
                .is_ok()
            {
                Err(CredentialError::Store)
            } else {
                Ok(())
            }
        }

        fn read_secret(&self, connection_id: &str) -> Result<Zeroizing<String>, CredentialError> {
            self.inner.read_secret(connection_id)
        }

        fn delete_secret(&self, connection_id: &str) -> Result<(), CredentialError> {
            self.inner.delete_secret(connection_id)
        }
    }

    struct ValidationBarrierTransport {
        barrier: tokio::sync::Barrier,
    }

    impl Transport for ValidationBarrierTransport {
        async fn send(
            &self,
            _request: &crate::net::EndpointRequest<'_>,
            _secret: &str,
        ) -> Result<crate::net::TransportReply, TransportFailure> {
            self.barrier.wait().await;
            Ok(crate::net::TransportReply {
                status: 200,
                body: br#"{"data":{"limit":20,"limit_remaining":7.53,"usage":12.47,"is_free_tier":false}}"#.to_vec(),
                retry_after_seconds: None,
            })
        }
    }

    fn connect_input() -> ConnectProviderInput {
        ConnectProviderInput {
            provider_id: ProviderId::Openrouter,
            credential_kind: CredentialKind::OpenrouterInferenceKey,
            account_alias: "personal".to_string(),
            secret: format!("  {SECRET_MARKER}  "),
        }
    }

    fn codex_test_secret() -> String {
        encode_codex_session_v1("codex-access-token-for-tests", "codex-account-for-tests")
            .expect("fixture envelope")
            .to_string()
    }

    fn codex_app_server_reply(connection_id: &str, response: Result<&str, AppServerFailure>) {
        CODEX_RUNTIME_TEST_RESPONSES
            .lock()
            .expect("test runtime registry")
            .insert(
                connection_id.to_string(),
                TestCodexRuntime::Resolved(crate::provider_detection::CodexRuntimeOutcome::Found(
                    "synthetic-codex".into(),
                    "synthetic-codex-home".into(),
                )),
            );
        CODEX_APP_SERVER_TEST_RESPONSES
            .lock()
            .expect("test response registry")
            .insert(connection_id.to_string(), response.map(str::to_string));
    }

    fn probe(connection_id: &str) -> ProbeInput {
        ProbeInput {
            connection_id: connection_id.to_string(),
        }
    }

    /// The generation an outcome carries, whichever arm it is.
    fn generation_of(outcome: &ProbeOutcome) -> u64 {
        match outcome {
            ProbeOutcome::Response {
                attempt_generation, ..
            }
            | ProbeOutcome::TransportFailure {
                attempt_generation, ..
            } => *attempt_generation,
        }
    }

    fn reader_of(outcome: &ProbeOutcome) -> ReaderId {
        match outcome {
            ProbeOutcome::Response { reader_id, .. }
            | ProbeOutcome::TransportFailure { reader_id, .. } => *reader_id,
        }
    }

    /* ------------------------------------------------------------ bounds */

    #[test]
    fn oversized_secret_is_rejected_before_storage() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let mut input = connect_input();
        input.secret = "x".repeat(MAX_KEY_SECRET_BYTES + 1);
        assert_eq!(
            connect_core(&connections, &secrets, input).map(|_| ()),
            Err(CommandFailure::InvalidInput)
        );
        assert_eq!(secrets.stored_count(), 0, "nothing reached the store");
        assert_eq!(connections.list().expect("list").len(), 0);
    }

    #[test]
    fn an_opencode_key_connects_and_the_retired_cookie_kind_is_refused() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let key = ConnectProviderInput {
            provider_id: ProviderId::Opencode,
            credential_kind: CredentialKind::OpencodeApiKey,
            account_alias: "personal".to_string(),
            secret: "opencode-key-for-tests".to_string(),
        };
        let record = connect_core(&connections, &secrets, key).expect("connect");
        assert_eq!(record.credential_kind, CredentialKind::OpencodeApiKey);
        assert_eq!(record.reader_id.base_seconds(), 300);
        let cookie = ConnectProviderInput {
            provider_id: ProviderId::Opencode,
            credential_kind: CredentialKind::OpencodeBrowserSession,
            account_alias: "other".to_string(),
            secret: "auth=retired-cookie".to_string(),
        };
        assert!(connect_core(&connections, &secrets, cookie).is_err());
        assert_eq!(secrets.stored_count(), 1, "the retired kind stored nothing");
        let oversized = ConnectProviderInput {
            provider_id: ProviderId::Opencode,
            credential_kind: CredentialKind::OpencodeApiKey,
            account_alias: "third".to_string(),
            secret: "k".repeat(MAX_KEY_SECRET_BYTES + 1),
        };
        assert_eq!(
            connect_core(&connections, &secrets, oversized).map(|_| ()),
            Err(CommandFailure::InvalidInput)
        );
    }

    #[test]
    fn oversized_alias_is_rejected_before_storage() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let mut input = connect_input();
        input.account_alias = "a".repeat(crate::connections::MAX_ALIAS_CHARS + 1);
        assert_eq!(
            connect_core(&connections, &secrets, input).map(|_| ()),
            Err(CommandFailure::InvalidInput)
        );
        assert_eq!(secrets.stored_count(), 0, "nothing reached the store");
    }

    #[tokio::test]
    async fn oversized_connection_id_is_rejected_before_lookup() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
        let outcome = test_core(
            &connections,
            &secrets,
            &transport,
            probe(&"a".repeat(crate::connections::MAX_ID_CHARS + 1)),
        )
        .await;
        assert_eq!(outcome.map(|_| ()), Err(CommandFailure::InvalidInput));
        assert_eq!(transport.recorded_urls().len(), 0, "nothing was fetched");
    }

    #[test]
    fn oversized_cache_text_is_rejected_at_the_boundary() {
        let dir = TempDir::new();
        let writer = CacheWriter::at(Some(dir.path().to_path_buf()));
        let oversized = "x".repeat((MAX_JSON_FILE_BYTES + 1) as usize);
        /* TooLarge rather than StaleGeneration, although no session exists:
        the proof that the cap runs before any session or lock logic. */
        assert_eq!(
            cache_commit_core(&writer, &oversized, 1),
            Err(CommandFailure::TooLarge)
        );
    }

    /* ----------------------------------------------------------- connect */

    #[test]
    fn connect_stores_the_secret_and_returns_only_a_mask() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        /* The stored secret is the trimmed paste. */
        assert_eq!(
            secrets.read_secret(&record.id).expect("stored").as_str(),
            SECRET_MARKER
        );
        /* The record carries a mask and never the secret. */
        assert!(!record.masked_label.contains(SECRET_MARKER));
        assert_eq!(record.masked_label, mask_label(SECRET_MARKER));
        /* The file on disk never carries the secret either. */
        let text =
            std::fs::read_to_string(dir.path().join(crate::connections::CONNECTIONS_FILE_NAME))
                .expect("read");
        assert!(!text.contains(SECRET_MARKER));
    }

    #[test]
    fn codex_connect_imports_both_fields_and_ignores_the_webview_secret() {
        const TOKEN: &str = "codex-token-import-canary-123456789";
        const ACCOUNT: &str = "codex-account-import-canary-987654321";
        const WEBVIEW: &str = "webview-secret-must-be-ignored";
        let dir = TempDir::new();
        let codex = dir.path().join(".codex");
        std::fs::create_dir_all(&codex).expect("directory");
        std::fs::write(
            codex.join("auth.json"),
            format!(r#"{{"tokens":{{"access_token":"{TOKEN}","account_id":"{ACCOUNT}"}}}}"#),
        )
        .expect("fixture");
        let (connections, secrets) = stores(&dir);
        let input = ConnectProviderInput {
            provider_id: ProviderId::Codex,
            credential_kind: CredentialKind::CodexSession,
            account_alias: "personal".to_string(),
            secret: WEBVIEW.to_string(),
        };
        let record = connect_from_home_core(&connections, &secrets, input, Some(&codex))
            .expect("connect");
        let stored = secrets.read_secret(&record.id).expect("stored token");
        assert_eq!(stored.as_str(), TOKEN);
        assert_eq!(record.codex_account_id.as_deref(), Some(ACCOUNT));
        assert!(!stored.contains(WEBVIEW));
        let wire = serde_json::to_string(&record).expect("record wire");
        for canary in [TOKEN, WEBVIEW] {
            assert!(!wire.contains(canary));
        }
        assert!(wire.contains(ACCOUNT));
        assert!(!format!("{record:?}").contains(ACCOUNT));
        let file =
            std::fs::read_to_string(dir.path().join(crate::connections::CONNECTIONS_FILE_NAME))
                .expect("connections file");
        assert!(file.contains(ACCOUNT));
        assert!(!file.contains(TOKEN));
        assert_eq!(record.masked_label, MASK_DOTS);
    }

    #[test]
    fn realistic_codex_token_fits_the_windows_credential_ceiling() {
        let token = format!("eyJ.{}", "t".repeat(1_196));
        let account_id = format!("acct-{}", "a".repeat(75));
        let legacy = encode_codex_session_v1(&token, &account_id).expect("legacy envelope");
        assert!(legacy.encode_utf16().count() * 2 > 2_560);
        assert!(token.encode_utf16().count() * 2 <= 2_560);

        let dir = TempDir::new();
        let codex = dir.path().join(".codex");
        std::fs::create_dir_all(&codex).expect("directory");
        std::fs::write(
            codex.join("auth.json"),
            format!(r#"{{"tokens":{{"access_token":"{token}","account_id":"{account_id}"}}}}"#),
        )
        .expect("fixture");
        let connections = ConnectionsStore::at(Some(dir.path().to_path_buf()));
        let secrets = WindowsCeilingSecrets::new();
        let input = ConnectProviderInput {
            provider_id: ProviderId::Codex,
            credential_kind: CredentialKind::CodexSession,
            account_alias: "personal".to_string(),
            secret: "ignored".to_string(),
        };
        let record = connect_from_home_core(&connections, &secrets, input, Some(&codex))
            .expect("the token only write fits");
        assert_eq!(
            secrets.read_secret(&record.id).expect("stored").as_str(),
            token
        );
        assert_eq!(
            record.codex_account_id.as_deref(),
            Some(account_id.as_str())
        );
    }

    #[test]
    fn missing_codex_login_names_the_vendor_login_command_without_leaking_input() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let input = ConnectProviderInput {
            provider_id: ProviderId::Codex,
            credential_kind: CredentialKind::CodexSession,
            account_alias: "personal".to_string(),
            secret: SECRET_MARKER.to_string(),
        };
        let codex = dir.path().join(".codex");
        let failure = connect_from_home_core(&connections, &secrets, input, Some(&codex))
            .expect_err("login absent");
        assert_eq!(failure, CommandFailure::CodexLoginRequired);
        assert_eq!(
            failure.to_string(),
            "Codex needs a current login. Run codex login."
        );
        assert!(!failure.to_string().contains(SECRET_MARKER));
        assert_eq!(secrets.stored_count(), 0);
    }

    fn codex_login(directory: &Path, token: &str, account: &str) {
        fs::create_dir_all(directory).expect("Codex directory");
        fs::write(
            directory.join("auth.json"),
            format!(r#"{{"tokens":{{"access_token":"{token}","account_id":"{account}"}}}}"#),
        )
        .expect("Codex login");
    }

    fn codex_connect_input() -> ConnectProviderInput {
        ConnectProviderInput {
            provider_id: ProviderId::Codex,
            credential_kind: CredentialKind::CodexSession,
            account_alias: "personal".to_string(),
            secret: "imported from the codex login file".to_string(),
        }
    }

    #[test]
    fn the_codex_directory_is_codex_home_when_set_else_dot_codex_under_the_home() {
        let home = PathBuf::from("home");
        let custom = PathBuf::from("custom-codex-home");
        assert_eq!(codex_directory(Some(custom.clone()), Some(home.clone())), Some(custom));
        assert_eq!(codex_directory(None, Some(home.clone())), Some(home.join(".codex")));
        assert_eq!(codex_directory(None, None), None);
    }

    #[test]
    fn a_codex_login_kept_only_under_codex_home_connects() {
        const TOKEN: &str = "codex-home-token-canary-123456789";
        const ACCOUNT: &str = "codex-home-account-canary-987654321";
        let dir = TempDir::new();
        let custom = dir.path().join("custom-codex-home");
        codex_login(&custom, TOKEN, ACCOUNT);
        let (connections, secrets) = stores(&dir);
        let home = Some(dir.path().to_path_buf());
        // Without CODEX_HOME this machine has no login under ~/.codex to import.
        let fallback = codex_directory(None, home.clone());
        assert_eq!(
            connect_from_home_core(&connections, &secrets, codex_connect_input(), fallback.as_deref())
                .map(|_| ()),
            Err(CommandFailure::CodexLoginRequired)
        );
        let directory = codex_directory(Some(custom), home);
        let record =
            connect_from_home_core(&connections, &secrets, codex_connect_input(), directory.as_deref())
                .expect("connect from CODEX_HOME");
        assert_eq!(secrets.read_secret(&record.id).expect("stored").as_str(), TOKEN);
        assert_eq!(record.codex_account_id.as_deref(), Some(ACCOUNT));
    }

    const REPAIR_ACCOUNT: &str = "codex-account-repair";
    const TOKEN_BEFORE_REPAIR: &str = "codex-token-before-repair";
    const TOKEN_AFTER_REPAIR: &str = "codex-token-after-repair";

    /// What the app server answers for a working Codex login.
    fn codex_reading() -> String {
        let resets = now_epoch_ms() / 1_000 + 3_600;
        serde_json::json!({ "rateLimits": {
            "limitId": "codex",
            "primary": { "usedPercent": 23.5, "windowDurationMins": 300, "resetsAt": resets },
            "secondary": { "usedPercent": 41.2, "windowDurationMins": 10_080, "resetsAt": resets }
        } })
        .to_string()
    }

    #[tokio::test]
    async fn every_saved_reader_reaches_the_window_before_the_first_pass() {
        use crate::collector::{CollectionMode, CollectionOutcome};
        use crate::collector_runtime::{run_guarded, CollectorRuntime};
        use crate::request_policy::RequestPolicy;
        use serde_json::json;
        use tauri::Manager;

        let app = tauri::test::mock_builder()
            .manage(ConnectionsStore::at_state_directory())
            .manage(InMemorySecrets::new())
            .manage(DetectionStore::scan())
            .build(tauri::generate_context!(test = true))
            .unwrap();
        let connections = app.state::<ConnectionsStore>();
        let secrets = app.state::<InMemorySecrets>();
        let detection = app.state::<DetectionStore>();
        let writer = Arc::new(CacheWriter::at_state_directory());
        let now = now_epoch_ms();
        let login = TempDir::new();
        codex_login(login.path(), TOKEN_AFTER_REPAIR, REPAIR_ACCOUNT);
        let reset = crate::native_snapshot::iso_from_epoch_ms(now + 3_600_000).unwrap();
        let window = json!({"status":"ok", "percent":25});
        let mut tested = Vec::new();
        for provider in ProviderId::ALL {
            for credential in CredentialKind::ALL {
                let Ok(route) = reader_route(provider, credential) else { continue };
                let body = match route.reader_id {
                    ReaderId::OpenrouterKey => json!({"data":{"limit":20,"limit_remaining":15,"usage":5}}),
                    ReaderId::OpenrouterCredits => json!({"data":{"total_credits":20,"total_usage":5}}),
                    ReaderId::CodexUsage => serde_json::from_str(&codex_reading()).unwrap(),
                    ReaderId::OpencodeUsage => json!({"usage":{"rolling":window,"weekly":window}}),
                    ReaderId::KimiUsage => json!({"usage":{"used":5,"limit":20,"resetTime":reset}}),
                    // These two require a second credential from local detection.
                    ReaderId::GrokUsage | ReaderId::CursorUsage => continue,
                    ReaderId::HermesAccount | ReaderId::CommandcodeCredits | ReaderId::ClineUsage
                    | ReaderId::KilocodeBalance | ReaderId::CopilotUser | ReaderId::AmpBalance
                    | ReaderId::CodebuffUsage | ReaderId::KiroUsageLimits | ReaderId::CrushCredits => {
                        assert!(validate_secret_shape(credential, "pasted", None).is_err(),
                            "{provider:?} must only read an existing login");
                        continue;
                    }
                    ReaderId::AntigravityQuota => unreachable!("status line only"),
                }.to_string();
                let record = connect_from_home_core(&connections, &*secrets, ConnectProviderInput {
                    provider_id: provider,
                    credential_kind: credential,
                    account_alias: "fixture".into(),
                    secret: "header.eyJzdWIiOiJhY2NvdW50In0.signature".into(),
                }, Some(login.path())).unwrap();
                if provider == ProviderId::Codex {
                    codex_app_server_reply(&record.id, Ok(&body));
                }
                let transport = RecordingTransport::replying(200, body.into_bytes(), None);
                let gate = TempDir::new();
                let outcome = run_guarded(
                    &CollectorRuntime::default(), &detection.switches, &RequestPolicy::at(Some(gate.path().into())),
                    &connections, &*secrets, &transport, writer.clone(), record.id.clone(), CollectionMode::Test,
                ).await.unwrap();
                assert!(matches!(outcome, CollectionOutcome::Tested { .. }), "{provider:?}: {outcome:?}");
                let payload: serde_json::Value = serde_json::from_str(&crate::desktop_view::test_cache(app.handle()).unwrap()).unwrap();
                let identity = crate::poll_identity::resolve_connection(&record, &*secrets);
                assert!(payload["snapshots"].as_array().unwrap().iter().any(|row|
                    row["provider"] == provider.code() && row["accountId"] == identity.account_id()
                        && row["value"].as_f64().is_some_and(|value| value > 0.0)
                ), "{:?} missing from window: {payload}", route.reader_id);
                assert!(payload["flags"].as_array().unwrap().is_empty(), "{payload}");
                assert_eq!(transport.recorded_urls().len(), usize::from(provider != ProviderId::Codex));
                tested.push(route.reader_id);
            }
        }
        assert_eq!(tested, [ReaderId::OpenrouterKey, ReaderId::OpenrouterCredits, ReaderId::CodexUsage,
            ReaderId::OpencodeUsage, ReaderId::KimiUsage]);
    }

    #[tokio::test]
    async fn detected_logins_reach_the_window_without_a_pass() {
        use crate::provider_detection::DetectedProviderId;
        use tauri::Manager;
        let write = |path: &std::path::Path, text: &str| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        let home = TempDir::new();
        let now = crate::connections::now_epoch_ms();
        let _db = crate::provider_detection::tests::cursor_home(home.path(), now);
        write(&home.path().join(".grok/auth.json"),
            r#"{"access_token":"synthetic-test-token","account_id":"synthetic-account"}"#);
        write(&home.path().join(".claude/.credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"fixture-token","expiresAt":1900000000000}}"#);
        write(&crate::state::state_directory().unwrap().join(crate::state::CLAUDE_POLL_FILE_NAME),
            r#"{"version":1,"enabled":true}"#);
        write(&home.path().join(".gemini/oauth_creds.json"),
            r#"{"access_token":"fixture-token","id_token":"header.eyJzdWIiOiJhY2NvdW50In0.signature","expiry_date":1900000000000}"#);
        let app = tauri::test::mock_builder()
            .manage(DetectionStore::for_test_home(home.path(), now))
            .build(tauri::generate_context!(test = true)).unwrap();
        let detection = app.state::<DetectionStore>();
        let writer = Arc::new(crate::cache_write::CacheWriter::at_state_directory());
        let grok = detection.account_ids(DetectedProviderId::Grok).pop().unwrap();
        let cursor = detection.account_ids(DetectedProviderId::Cursor).pop().unwrap();
        let claude = detection.account_ids(DetectedProviderId::Claude).pop().unwrap();
        let gemini = detection.account_ids(DetectedProviderId::GeminiCli).pop().unwrap();
        let reset = crate::cache_write::policy_iso(now + 3_600_000);
        let body = serde_json::json!({"five_hour":{"utilization":25,"resets_at":reset}});
        let result = crate::claude_oauth::collect_account(
            &detection, &crate::claude_oauth::ClaudeOauthRuntime::default(),
            &crate::request_policy::RequestPolicy::at_state_directory(),
            &RecordingTransport::replying(200, body.to_string().into_bytes(), None),
            writer.clone(), claude.clone(), now,
        ).await;
        assert!(matches!(result, crate::claude_oauth::ClaudeOauthOutcome::CacheCommitted { .. }));
        let project = serde_json::json!({"cloudaicompanionProject":"fixture-project","currentTier":{"id":"standard-tier"}});
        let quota = serde_json::json!({"buckets":[{"remainingFraction":0.75,"resetTime":reset,
            "tokenType":"REQUESTS","modelId":"gemini-3.1-pro-preview"}]});
        let result = crate::gemini_cli_oauth::collect_account(
            &detection, &crate::gemini_cli_oauth::GeminiCliOauthRuntime::default(),
            &RecordingTransport::scripted(vec![
                (200, project.to_string().into_bytes(), None),
                (200, quota.to_string().into_bytes(), None),
            ]), writer.clone(), gemini.clone(), now,
        ).await;
        assert!(matches!(result, crate::gemini_cli_oauth::GeminiCliOutcome::CacheCommitted { .. }));
        let body = br#"{"config":{"monthlyLimit":{"val":20},"used":{"val":5}}}"#;
        let result = crate::grok_oauth::collect_account(
            &detection, &crate::grok_oauth::GrokOauthRuntime::default(),
            &RecordingTransport::replying(200, body.to_vec(), None), writer.clone(), grok.clone(), now
        ).await;
        assert!(matches!(result, crate::grok_oauth::GrokOutcome::CacheCommitted { .. }));
        let body = serde_json::json!({
            "billingCycleStart": crate::cache_write::policy_iso(now - 3_600_000),
            "billingCycleEnd": crate::cache_write::policy_iso(now + 3_600_000),
            "individualUsage":{"plan":{"autoPercentUsed":25}}
        });
        assert!(crate::native_readers::cursor::collect_account(
            &detection, &crate::request_policy::RequestPolicy::at_state_directory(),
            &RecordingTransport::replying(200, body.to_string().into_bytes(), None),
            writer, &cursor, now,
        ).await.0);
        let payload: serde_json::Value = serde_json::from_str(&crate::desktop_view::test_cache(app.handle()).unwrap()).unwrap();
        for account in [cursor, grok, claude, gemini] {
            assert!(payload["snapshots"].as_array().unwrap().iter().any(|row|
                row["accountId"] == account && row["value"] == 25.0
            ), "{payload}");
        }
    }

    #[test]
    fn the_window_tells_no_cache_from_a_broken_one() {
        let app = tauri::test::mock_builder().build(tauri::generate_context!(test = true)).unwrap();
        let empty: serde_json::Value = serde_json::from_str(&crate::desktop_view::test_cache(app.handle()).unwrap()).unwrap();
        assert_eq!(empty["snapshots"], serde_json::json!([]));
        assert!(empty["cacheError"].is_null());
        let cache = crate::state::state_directory().unwrap().join(crate::cache_write::CACHE_FILE_NAME);
        std::fs::write(&cache, "{").unwrap();
        assert_eq!(crate::desktop_view::test_cache(app.handle()).unwrap_err(), "cache_invalid");
        std::fs::remove_file(&cache).unwrap();
        std::fs::create_dir(&cache).unwrap();
        assert_eq!(crate::desktop_view::test_cache(app.handle()).unwrap_err(), "cache_unreadable");
    }

    #[tokio::test]
    async fn saved_refresh_replaces_legacy_rows_and_preserves_an_active_sibling() {
        use crate::collector::{collect_core, CollectionMode};
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let writer = Arc::new(CacheWriter::at(Some(dir.path().to_path_buf())));
        let connect = || connect_core_for_plan(&connections, &secrets, ConnectProviderInput {
            provider_id: ProviderId::Opencode, credential_kind: CredentialKind::OpencodeApiKey,
            account_alias: "fixture".into(), secret: "fixture".into(),
        }, true).unwrap();
        let first = connect();
        let second = connect();
        let identity = crate::poll_identity::resolve_connection(&first, &secrets);
        let body = r#"{"usage":{"rolling":{"status":"ok","percent":25},"weekly":{"status":"ok","percent":11}}}"#;
        for record in [&first, &second] {
            let old = parse_body(record.reader_id, body, now_epoch_ms(), &record.id).unwrap();
            crate::native_snapshot::write_report(&writer, "OPENCODE", Some(&record.id),
                crate::native_snapshot::CacheReport::Success(old)).unwrap();
        }
        let result = collect_core(&connections, &secrets, &RecordingTransport::replying(200, body.into(), None),
            writer.clone(), first.id.clone(), CollectionMode::Refresh).await.unwrap();
        assert_eq!(result.failure(), None);
        let rows = || cached_document(&dir)["snapshots"].as_array().unwrap().clone();
        assert_eq!(rows().len(), 2);
        assert!(rows().iter().all(|row| row["accountId"] == identity.account_id()), "a connection id survived");
        set_connection_paused_core(&connections, &secrets, &writer, PauseConnectionInput {
            connection_id: first.id.clone(), paused: true,
        }, true).unwrap();
        assert_eq!(rows().len(), 2, "still connected through the second record");
        disconnect_core(&connections, &secrets, &writer, DisconnectInput { connection_id: first.id }).unwrap();
        assert_eq!(rows().len(), 2);
        disconnect_core(&connections, &secrets, &writer, DisconnectInput { connection_id: second.id }).unwrap();
        assert!(rows().is_empty());
    }

    /// An app holding the stores a repair reaches for, `secrets` standing in
    /// for the system credential store, with the repair command registered.
    fn repair_app<S: SecretStore + 'static>(
        dir: &TempDir,
        secrets: S,
    ) -> tauri::App<tauri::test::MockRuntime> {
        let state = Some(dir.path().to_path_buf());
        tauri::test::mock_builder()
            .manage(ConnectionsStore::at(state.clone()))
            .manage(secrets)
            .manage(Arc::new(CacheWriter::at(state)))
            .manage(DetectionStore::for_test_home(dir.path(), now_epoch_ms()))
            .manage(crate::collector_runtime::CollectorRuntime::default())
            .invoke_handler(tauri::generate_handler![repair_codex_connection])
            .build(tauri::generate_context!(test = true))
            .expect("mock app")
    }

    /// A Codex record the provider refused, connected from the login in
    /// `login`, which still holds the token the record was connected with.
    async fn refused_codex_record<S: SecretStore + 'static>(
        app: &tauri::App<tauri::test::MockRuntime>,
        login: &Path,
    ) -> ConnectionRecord {
        use tauri::Manager;
        codex_login(login, TOKEN_BEFORE_REPAIR, REPAIR_ACCOUNT);
        let connections = app.state::<ConnectionsStore>();
        let secrets = app.state::<S>();
        let record =
            connect_from_home_core(&connections, &*secrets, codex_connect_input(), Some(login))
                .expect("connect");
        codex_app_server_reply(&record.id, Err(AppServerFailure::NeedsSignIn));
        test_core(
            &connections,
            &*secrets,
            &RecordingTransport::replying(401, Vec::new(), None),
            probe(&record.id),
        )
        .await
        .expect("refused probe");
        let refused = connections.get(&record.id).expect("refused record");
        assert_eq!(refused.status, STATUS_NEEDS_AUTH);
        refused
    }

    /// The login homes this record's app server reads were started on.
    fn read_homes(record_id: &str) -> Vec<PathBuf> {
        CODEX_APP_SERVER_TEST_HOMES
            .lock()
            .expect("test home record")
            .iter()
            .filter(|(id, _)| id == record_id)
            .map(|(_, home)| home.clone())
            .collect()
    }

    #[tokio::test]
    async fn repair_proves_the_live_login_and_then_takes_it_into_the_refused_record() {
        use tauri::Manager;
        let dir = TempDir::new();
        let app = repair_app(&dir, InMemorySecrets::new());
        let login = dir.path().join("codex-home");
        let refused = refused_codex_record::<InMemorySecrets>(&app, &login).await;
        // The same account signed in again.
        codex_login(&login, TOKEN_AFTER_REPAIR, REPAIR_ACCOUNT);
        codex_app_server_reply(&refused.id, Ok(&codex_reading()));
        let outcome = repair_codex_core::<_, InMemorySecrets>(
            app.handle(),
            refused.id.clone(),
            Some(login.clone()),
        )
        .await
        .expect("repaired");
        assert_eq!(
            outcome,
            crate::collector::CollectionOutcome::CacheCommitted {
                connection_id: refused.id.clone()
            }
        );
        // The proof read that very login, not a home detection picked.
        assert_eq!(read_homes(&refused.id).last(), Some(&login));
        assert_eq!(
            app.state::<InMemorySecrets>()
                .read_secret(&refused.id)
                .expect("replaced")
                .as_str(),
            TOKEN_AFTER_REPAIR
        );
        let records = app.state::<ConnectionsStore>().list().expect("records");
        assert_eq!(records.len(), 1, "never removed and added again");
        let repaired = &records[0];
        assert_eq!(repaired.status, STATUS_COMPLETED);
        assert_eq!(
            (
                &repaired.id,
                &repaired.account_alias,
                repaired.created_at,
                repaired.legacy_grandfathered,
                &repaired.codex_account_id
            ),
            (
                &refused.id,
                &refused.account_alias,
                refused.created_at,
                refused.legacy_grandfathered,
                &refused.codex_account_id
            )
        );
        let cache = cached_document(&dir).to_string();
        assert!(cache.contains(&codex_account(REPAIR_ACCOUNT)), "repair must use the login identity");
        assert!(!cache.contains(&refused.id));
        assert!(!cache.contains("codex-token"), "no token reaches the cache");
    }

    #[tokio::test]
    async fn a_repair_that_cannot_prove_the_live_login_keeps_the_prior_credential_and_record() {
        use tauri::Manager;
        let dir = TempDir::new();
        let app = repair_app(&dir, InMemorySecrets::new());
        let login = dir.path().join("codex-home");
        let refused = refused_codex_record::<InMemorySecrets>(&app, &login).await;
        let repair = || {
            repair_codex_core::<_, InMemorySecrets>(
                app.handle(),
                refused.id.clone(),
                Some(login.clone()),
            )
        };
        let unchanged = |case: &str| {
            assert_eq!(
                app.state::<InMemorySecrets>()
                    .read_secret(&refused.id)
                    .expect("kept")
                    .as_str(),
                TOKEN_BEFORE_REPAIR,
                "{case}"
            );
            let record = app.state::<ConnectionsStore>().get(&refused.id).expect("kept");
            assert!(record == refused, "{case}");
            assert!(
                !dir.path().join(crate::cache_write::CACHE_FILE_NAME).exists(),
                "{case}"
            );
        };
        codex_login(&login, TOKEN_AFTER_REPAIR, REPAIR_ACCOUNT);
        for (read, expected) in [
            (Err(AppServerFailure::NeedsSignIn), CommandFailure::CodexLoginRequired),
            (Err(AppServerFailure::IdentityMismatch), CommandFailure::CodexOtherAccount),
            (Err(AppServerFailure::MissingExecutable), CommandFailure::CodexCliNotFound),
            (Err(AppServerFailure::RateLimited(Some(60))), CommandFailure::TooSoon),
            (Err(AppServerFailure::Timeout), CommandFailure::Timeout),
            (Err(AppServerFailure::Unavailable), CommandFailure::Connect),
            (Ok("{}"), CommandFailure::Protocol),
        ] {
            codex_app_server_reply(&refused.id, read);
            assert_eq!(repair().await, Err(expected));
            unchanged(&format!("{expected:?}"));
        }
        // No Codex CLI on this machine: nothing is read at all.
        let reads = read_homes(&refused.id).len();
        CODEX_RUNTIME_TEST_RESPONSES
            .lock()
            .expect("test runtime registry")
            .insert(
                refused.id.clone(),
                TestCodexRuntime::Resolved(
                    crate::provider_detection::CodexRuntimeOutcome::MissingExecutable,
                ),
            );
        assert_eq!(repair().await, Err(CommandFailure::CodexCliNotFound));
        // A login for another account is refused before it is read.
        codex_login(&login, "codex-token-other-account", "codex-account-other");
        assert_eq!(repair().await, Err(CommandFailure::CodexOtherAccount));
        assert_eq!(read_homes(&refused.id).len(), reads, "nothing was read");
        unchanged("no CLI, then another account");
    }

    #[tokio::test]
    async fn a_repair_whose_commit_fails_puts_the_prior_credential_back() {
        use tauri::Manager;
        let dir = TempDir::new();
        let app = repair_app(&dir, FailNextWriteSecrets::new());
        let login = dir.path().join("codex-home");
        let refused = refused_codex_record::<FailNextWriteSecrets>(&app, &login).await;
        codex_login(&login, TOKEN_AFTER_REPAIR, REPAIR_ACCOUNT);
        let kept = |case: &str| {
            assert_eq!(
                app.state::<FailNextWriteSecrets>()
                    .read_secret(&refused.id)
                    .expect("kept")
                    .as_str(),
                TOKEN_BEFORE_REPAIR,
                "{case}"
            );
        };

        // The record moved while its login was read: refused before any write.
        codex_app_server_reply(&refused.id, Ok(&codex_reading()));
        let connections = app.state::<ConnectionsStore>();
        let staged =
            stage_codex_repair(&connections, &refused.id, Some(&login)).expect("staged");
        let snapshots = verify_staged_codex_login(&staged).await.expect("proven");
        let moved = connections
            .update(&refused.id, |record| {
                record.account_alias = "renamed meanwhile".to_string();
            })
            .expect("moved");
        assert_eq!(
            commit_codex_repair(
                &connections,
                &*app.state::<FailNextWriteSecrets>(),
                &app.state::<Arc<CacheWriter>>(),
                staged,
                snapshots,
            ),
            Err(CommandFailure::StaleGeneration)
        );
        kept("the record moved");
        assert!(connections.get(&refused.id).expect("record") == moved);

        // The credential store takes the new token, then reports a failure.
        app.state::<FailNextWriteSecrets>().fail_next_write();
        codex_app_server_reply(&refused.id, Ok(&codex_reading()));
        assert_eq!(
            repair_codex_core::<_, FailNextWriteSecrets>(
                app.handle(),
                refused.id.clone(),
                Some(login.clone()),
            )
            .await,
            Err(CommandFailure::CredentialStore)
        );
        kept("the store failed");
        assert!(connections.get(&refused.id).expect("record") == moved);
    }

    #[test]
    fn the_repair_command_is_registered_and_takes_exactly_what_the_window_sends() {
        use tauri::{
            ipc::{CallbackFn, InvokeBody},
            test::{get_ipc_response, INVOKE_KEY},
            webview::InvokeRequest,
            Manager, WebviewWindowBuilder,
        };
        assert!(
            include_str!("lib.rs").contains("commands::repair_codex_connection,"),
            "lib.rs hands the command to Tauri"
        );
        let dir = TempDir::new();
        let app = repair_app(&dir, KeyringStore);
        // A paused Codex record: the command finds it and stops before any
        // login file or credential store is touched.
        let record = {
            let connections = app.state::<ConnectionsStore>();
            let login = dir.path().join("codex-home");
            codex_login(&login, TOKEN_BEFORE_REPAIR, REPAIR_ACCOUNT);
            let record = connect_from_home_core(
                &connections,
                &InMemorySecrets::new(),
                codex_connect_input(),
                Some(&login),
            )
            .expect("connect");
            connections
                .set_user_paused(&record.id, true, false)
                .expect("paused")
        };
        let window = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("window");
        let invoke = |body: serde_json::Value| {
            get_ipc_response(
                &window,
                InvokeRequest {
                    cmd: "repair_codex_connection".into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: if cfg!(any(windows, target_os = "android")) {
                        "http://tauri.localhost"
                    } else {
                        "tauri://localhost"
                    }
                    .parse()
                    .expect("origin"),
                    body: InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.into(),
                },
            )
            .map(|response| response.deserialize::<serde_json::Value>().expect("JSON"))
        };
        // The shape backend.js sends (connections-route.test.mjs pins it).
        assert_eq!(
            invoke(serde_json::json!({ "input": { "connection_id": record.id } })),
            Err(serde_json::json!({ "kind": "paused" }))
        );
        assert_eq!(
            invoke(serde_json::json!({ "input": { "connection_id": "no-such-record" } })),
            Err(serde_json::json!({ "kind": "not_found" }))
        );
        // Any other shape never reaches the command.
        for body in [
            serde_json::json!({ "input": { "connectionId": record.id } }),
            serde_json::json!({ "connection_id": record.id }),
        ] {
            let refused = invoke(body).expect_err("refused at the boundary");
            assert!(refused.is_string(), "{refused}");
        }
        // The success the window reads back, as connections-route.test.mjs answers it.
        assert_eq!(
            serde_json::to_value(crate::collector::CollectionOutcome::CacheCommitted {
                connection_id: "cx-1".to_string()
            })
            .expect("serializable"),
            serde_json::json!({ "kind": "cache_committed", "connection_id": "cx-1" })
        );
    }

    #[test]
    fn connect_derives_the_status_and_the_reader_rather_than_accepting_them() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let mut input = connect_input();
        input.credential_kind = CredentialKind::OpenrouterManagementKey;
        let record = connect_core(&connections, &secrets, input).expect("connect");
        assert_eq!(record.status, STATUS_AFTER_CREDENTIAL_STORED);
        assert_eq!(record.status, "READY_TO_ENABLE");
        /* The reader came from the routing function, not from the caller. */
        assert_eq!(record.reader_id, ReaderId::OpenrouterCredits);
        assert_eq!(record.attempt_generation, 0);
        assert!(!record.ever_connected);
        assert_eq!(record.last_success_at, None);
        assert_eq!(record.last_attempt_at, None);
    }

    #[test]
    fn connect_input_carries_no_endpoint_status_url_or_header_field() {
        /* The IPC surface, checked against the source: a payload naming an
        endpoint, a URL, a header or a starting status must have nowhere to
        land. Serde ignores unknown fields, so the proof is that no such field
        is declared at all. */
        let source = include_str!("commands.rs");
        let declaration = source
            .split("pub struct ConnectProviderInput {")
            .nth(1)
            .and_then(|rest| rest.split('}').next())
            .expect("the input struct is declared");
        for forbidden in ["endpoint", "url", "header", "status", "reader_id"] {
            assert!(
                !declaration.contains(forbidden),
                "the connect input must not name {forbidden}"
            );
        }
        let probe_declaration = source
            .split("pub struct ProbeInput {")
            .nth(1)
            .and_then(|rest| rest.split('}').next())
            .expect("the probe input is declared");
        for forbidden in ["endpoint", "url", "header", "status"] {
            assert!(
                !probe_declaration.contains(forbidden),
                "the probe input must not name {forbidden}"
            );
        }
        let update_declaration = source
            .split("pub struct UpdateConnectionInput {")
            .nth(1)
            .and_then(|rest| rest.split('}').next())
            .expect("the update input is declared");
        assert!(
            !update_declaration.contains("status"),
            "the update input must not carry a status"
        );
    }

    #[test]
    fn a_forbidden_field_on_the_wire_is_refused_rather_than_ignored() {
        /* The acceptance requirement is that IPC REJECTS endpoint, URL, header
        and caller supplied status fields. Ignoring them was safe in the narrow
        sense, because nothing read them, but a caller sending an endpoint is a
        caller that believes it can choose one, and silence tells it that it
        can. Every input denies unknown fields, so the belief gets an error. */
        let refused = [
            r#"{"connection_id":"abc-123","endpoint":"openrouter_credits"}"#,
            r#"{"connection_id":"abc-123","url":"https://evil.test/"}"#,
            r#"{"connection_id":"abc-123","headers":{"Authorization":"Bearer x"}}"#,
            r#"{"connection_id":"abc-123","method":"POST"}"#,
            r#"{"connection_id":"abc-123","status":"CONNECTED"}"#,
        ];
        for payload in refused {
            assert!(
                serde_json::from_str::<ProbeInput>(payload).is_err(),
                "a probe payload carrying a forbidden field was accepted"
            );
        }
        /* And the clean shape still parses, so the denial is not simply
        breaking the command. */
        let clean: ProbeInput =
            serde_json::from_str(r#"{"connection_id":"abc-123"}"#).expect("parses");
        assert_eq!(clean.connection_id, "abc-123");
    }

    #[test]
    fn connect_refuses_a_payload_that_states_a_status_or_an_endpoint() {
        let base = concat!(
            r#""provider_id":"openrouter","credential_kind":"openrouter_inference_key","#,
            r#""account_alias":"personal","secret":"x""#
        );
        for extra in [
            r#""status":"CONNECTED""#,
            r#""endpoint":"openrouter_credits""#,
            r#""reader_id":"openrouter_credits""#,
            r#""url":"https://evil.test/""#,
            r#""key_kind":"inference""#,
        ] {
            let payload = format!("{{{base},{extra}}}");
            assert!(
                serde_json::from_str::<ConnectProviderInput>(&payload).is_err(),
                "a connect payload carried a forbidden field and was accepted"
            );
        }
        let clean = format!("{{{base}}}");
        assert_eq!(
            serde_json::from_str::<ConnectProviderInput>(&clean)
                .expect("parses")
                .provider_id,
            ProviderId::Openrouter
        );
    }

    #[test]
    fn connect_refuses_a_credential_that_belongs_to_another_provider() {
        /* Every wrong provider and credential pairing, refused before the
        secret can reach the operating system credential store. */
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let mut accepted = 0usize;
        for provider in ProviderId::ALL {
            for credential in CredentialKind::ALL {
                let mut input = connect_input();
                input.provider_id = provider;
                input.credential_kind = credential;
                if credential == CredentialKind::CodexSession {
                    input.secret = codex_test_secret();
                }
                /* On a plan that allows more than one account, so the thing
                under test is the route table and not the Free cap. */
                let outcome = connect_core_for_plan(&connections, &secrets, input, true);
                if reader_route(provider, credential).is_ok() {
                    if crate::reader_registry::login_tool_name(provider.code()).is_some() {
                        assert_eq!(outcome.map(|_| ()), Err(CommandFailure::InvalidInput));
                        continue;
                    }
                    assert!(outcome.is_ok());
                    accepted += 1;
                } else {
                    assert_eq!(
                        outcome.map(|_| ()),
                        Err(CommandFailure::RouteRefused),
                        "a foreign credential must be refused"
                    );
                }
            }
        }
        assert_eq!(accepted + crate::tool_login_oauth::LoginProvider::ALL.len(), crate::reader_registry::ReaderId::ALL.len());
        assert_eq!(
            secrets.stored_count(),
            accepted,
            "only the real pairings ever stored a secret"
        );
    }

    #[test]
    fn connect_refuses_an_empty_secret() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let mut input = connect_input();
        input.secret = "   ".to_string();
        assert_eq!(
            connect_core(&connections, &secrets, input).map(|_| ()),
            Err(CommandFailure::InvalidInput)
        );
        assert_eq!(connections.list().expect("list").len(), 0);
    }

    #[test]
    fn connect_rollback_removes_the_orphan_secret() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        /* A corrupt connections file blocks the insert after the secret has
        already been stored; the rollback must remove it again. */
        std::fs::write(
            dir.path().join(crate::connections::CONNECTIONS_FILE_NAME),
            "not json",
        )
        .expect("corrupt");
        assert_eq!(
            connect_core(&connections, &secrets, connect_input()).map(|_| ()),
            Err(CommandFailure::Corrupt)
        );
        assert_eq!(secrets.stored_count(), 0);
    }

    /* ------------------------------------------------------------- probe */

    #[tokio::test]
    async fn a_legacy_codex_envelope_is_split_and_rewritten_once() {
        const TOKEN: &str = "codex-migration-token-never-log";
        const ACCOUNT: &str = "codex-migration-account-never-log";
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let legacy = encode_codex_session_v1(TOKEN, ACCOUNT)
            .expect("legacy")
            .to_string();
        let input = ConnectProviderInput {
            provider_id: ProviderId::Codex,
            credential_kind: CredentialKind::CodexSession,
            account_alias: "personal".to_string(),
            secret: legacy.clone(),
        };
        let record = connect_core(&connections, &secrets, input).expect("initial record");
        connections
            .update(&record.id, |it| it.codex_account_id = None)
            .expect("legacy record shape");
        secrets
            .store_secret(&record.id, &legacy)
            .expect("legacy credential shape");

        let codex_home = dir.path().join(".codex");
        fs::create_dir_all(dir.path().join("bin")).expect("bin");
        fs::write(dir.path().join("bin").join("codex"), "native executable")
            .expect("native executable");
        fs::create_dir_all(&codex_home).expect("Codex home");
        fs::write(codex_home.join("auth.json"), &legacy).expect("stored Codex credential");
        let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
        CODEX_RUNTIME_TEST_RESPONSES
            .lock()
            .expect("test runtime registry")
            .insert(
                record.id.clone(),
                TestCodexRuntime::StoredHome(dir.path().to_path_buf()),
            );
        CODEX_APP_SERVER_TEST_RESPONSES
            .lock()
            .expect("test response registry")
            .insert(record.id.clone(), Ok("{}".to_string()));
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("migrated probe");
        assert_eq!(
            secrets.read_secret(&record.id).expect("rewritten").as_str(),
            TOKEN
        );
        let migrated = connections.get(&record.id).expect("migrated record");
        assert_eq!(migrated.codex_account_id.as_deref(), Some(ACCOUNT));
        assert!(transport.recorded_secrets().is_empty());
        assert!(transport.recorded_codex_account_ids().is_empty());
        for rendered in [
            format!("{outcome:?}"),
            format!("{migrated:?}"),
            CommandFailure::Protocol.to_string(),
        ] {
            assert!(!rendered.contains(TOKEN));
            assert!(!rendered.contains(ACCOUNT));
        }
    }

    #[tokio::test]
    async fn a_probe_routes_from_the_record_and_never_from_the_caller() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let mut input = connect_input();
        input.credential_kind = CredentialKind::OpenrouterManagementKey;
        let record = connect_core(&connections, &secrets, input).expect("connect");
        let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        assert_eq!(reader_of(&outcome), ReaderId::OpenrouterCredits);
        /* The management key reached the credits endpoint and could not have
        reached any other, because nothing but the record decided it. */
        assert_eq!(
            transport.recorded_urls(),
            vec![crate::net::OPENROUTER_CREDITS_URL]
        );
        assert_eq!(
            transport.recorded_secrets(),
            vec![SECRET_MARKER.to_string()]
        );
    }

    #[tokio::test]
    async fn every_provider_reaches_only_its_own_address() {
        /* The endpoint confusion matrix, end to end: each of the five real
        pairings is connected and probed, and each one must touch exactly one
        address, its own. */
        let expected = [
            (
                ProviderId::Openrouter,
                CredentialKind::OpenrouterInferenceKey,
                ProviderEndpoint::OpenrouterKey,
            ),
            (
                ProviderId::Openrouter,
                CredentialKind::OpenrouterManagementKey,
                ProviderEndpoint::OpenrouterCredits,
            ),
            (
                ProviderId::Opencode,
                CredentialKind::OpencodeApiKey,
                ProviderEndpoint::OpencodeUsage,
            ),
        ];
        for (provider, credential, endpoint) in expected {
            let dir = TempDir::new();
            let (connections, secrets) = stores(&dir);
            let mut input = connect_input();
            input.provider_id = provider;
            input.credential_kind = credential;
            let record = connect_core(&connections, &secrets, input).expect("connect");
            let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
            test_core(&connections, &secrets, &transport, probe(&record.id))
                .await
                .expect("probe");
            assert_eq!(
                transport.recorded_urls(),
                vec![endpoint.url().to_string()],
                "a provider reached an address that is not its own"
            );
        }
    }

    #[tokio::test]
    async fn a_probe_opens_a_generation_before_the_request() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        assert_eq!(record.attempt_generation, 0);
        let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
        let first = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        assert_eq!(generation_of(&first), 1);
        let second = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        assert_eq!(generation_of(&second), 2);
        assert_eq!(
            connections.get(&record.id).expect("get").attempt_generation,
            2
        );
    }

    #[tokio::test]
    async fn a_two_hundred_stamps_an_attempt_and_never_a_success() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
        test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        let after = connections.get(&record.id).expect("get");
        assert!(after.last_attempt_at.is_some());
        assert_eq!(
            after.last_success_at, None,
            "a 2xx is not a success until something parsed it"
        );
        assert!(!after.ever_connected);
        assert_eq!(after.status, STATUS_ATTEMPT_OPEN);
    }

    #[tokio::test]
    async fn a_failed_probe_drops_the_body_and_stamps_no_success() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(401, BODY_MARKER.as_bytes().to_vec(), None);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe completes with a status");
        match &outcome {
            ProbeOutcome::Response { status, body, .. } => {
                assert_eq!(*status, 401);
                assert_eq!(body.as_deref(), None, "a failed body is dropped");
            }
            other => panic!("expected a response, got {other:?}"),
        }
        let serialized = serde_json::to_string(&outcome).expect("serializable");
        assert!(!serialized.contains(BODY_MARKER));
        let after = connections.get(&record.id).expect("get");
        assert_eq!(after.last_success_at, None);
        assert_eq!(after.status, STATUS_AUTH_EXPIRED);
    }

    #[tokio::test]
    async fn codex_auth_failure_becomes_needs_auth_for_codex_login() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let input = ConnectProviderInput {
            provider_id: ProviderId::Codex,
            credential_kind: CredentialKind::CodexSession,
            account_alias: "personal".to_string(),
            secret: codex_test_secret(),
        };
        let record = connect_core(&connections, &secrets, input).expect("connect");
        let transport = RecordingTransport::replying(401, Vec::new(), None);
        codex_app_server_reply(&record.id, Err(AppServerFailure::NeedsSignIn));
        test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        assert_eq!(
            connections.get(&record.id).expect("record").status,
            STATUS_NEEDS_AUTH
        );
        assert_eq!(
            CommandFailure::CodexLoginRequired.to_string(),
            "Codex needs a current login. Run codex login."
        );
    }

    #[tokio::test]
    async fn rust_answers_every_authentication_rate_limit_and_server_status_alone() {
        /* No parser is consulted for any of these: the status alone decides. */
        let cases = [
            (401, STATUS_AUTH_EXPIRED, 0u32),
            (403, STATUS_AUTH_EXPIRED, 0),
            (429, STATUS_DEGRADED, 1),
            (500, STATUS_DEGRADED, 1),
            (503, STATUS_DEGRADED, 1),
        ];
        for (status, expected, failures) in cases {
            let dir = TempDir::new();
            let (connections, secrets) = stores(&dir);
            let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
            let transport = RecordingTransport::replying(status, Vec::new(), None);
            test_core(&connections, &secrets, &transport, probe(&record.id))
                .await
                .expect("probe");
            let after = connections.get(&record.id).expect("get");
            assert_eq!(after.status, expected, "status {status} settled wrongly");
            assert_eq!(after.consecutive_failures, failures);
            assert_eq!(after.last_success_at, None);
        }
    }

    #[tokio::test]
    async fn repeated_failures_escalate_from_degraded_to_error() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(500, Vec::new(), None);
        for expected in [STATUS_DEGRADED, STATUS_DEGRADED, STATUS_ERROR] {
            test_core(&connections, &secrets, &transport, probe(&record.id))
                .await
                .expect("probe");
            assert_eq!(connections.get(&record.id).expect("get").status, expected);
        }
        assert_eq!(
            connections
                .get(&record.id)
                .expect("get")
                .consecutive_failures,
            FAILURE_ERROR_THRESHOLD
        );
    }

    #[tokio::test]
    async fn a_transport_failure_is_its_own_arm_with_no_body_and_no_status() {
        let cases = [
            (TransportFailure::Timeout, ProbeFailure::Timeout),
            (TransportFailure::Connect, ProbeFailure::Connect),
            (TransportFailure::Tls, ProbeFailure::Tls),
            (TransportFailure::TooLarge, ProbeFailure::Oversize),
        ];
        for (transport_failure, expected) in cases {
            let dir = TempDir::new();
            let (connections, secrets) = stores(&dir);
            let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
            let transport = FailingTransport::with(transport_failure);
            let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
                .await
                .expect("probe");
            match outcome {
                ProbeOutcome::TransportFailure { failure, .. } => assert_eq!(failure, expected),
                other => panic!("expected a transport failure, got {other:?}"),
            }
            let after = connections.get(&record.id).expect("get");
            assert_eq!(after.consecutive_failures, 1);
            assert_eq!(after.last_success_at, None);
        }
    }

    #[tokio::test]
    async fn a_non_utf8_body_is_reported_as_invalid_utf8() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(200, vec![0xff, 0xfe, 0x00], None);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        match outcome {
            ProbeOutcome::TransportFailure { failure, .. } => {
                assert_eq!(failure, ProbeFailure::InvalidUtf8)
            }
            other => panic!("expected a transport failure, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn probe_for_a_missing_connection_is_not_found() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
        let outcome = test_core(&connections, &secrets, &transport, probe("missing")).await;
        assert_eq!(outcome.map(|_| ()), Err(CommandFailure::NotFound));
        assert_eq!(transport.recorded_urls().len(), 0, "nothing was fetched");
    }

    /* ------------------------------------------------------- completion */

    #[tokio::test]
    async fn a_committed_read_completes_the_attempt_and_stamps_success() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        let completed = complete_attempt_core(
            &connections,
            CompleteAttemptInput {
                connection_id: record.id.clone(),
                attempt_generation: generation_of(&outcome),
                disposition: AttemptDisposition::CacheCommitted,
            },
        )
        .expect("complete");
        assert_eq!(completed.status, STATUS_COMPLETED);
        assert!(completed.last_success_at.is_some());
        assert!(completed.ever_connected);
        assert_eq!(completed.consecutive_failures, 0);
    }

    #[tokio::test]
    async fn a_cache_failure_after_a_two_hundred_never_stamps_success() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        let completed = complete_attempt_core(
            &connections,
            CompleteAttemptInput {
                connection_id: record.id.clone(),
                attempt_generation: generation_of(&outcome),
                disposition: AttemptDisposition::CacheFailure,
            },
        )
        .expect("complete");
        assert_eq!(completed.status, STATUS_ERROR);
        assert_eq!(
            completed.last_success_at, None,
            "a 2xx followed by a cache failure is not a refresh"
        );
        assert!(!completed.ever_connected);
    }

    #[tokio::test]
    async fn drift_puts_the_connection_in_error_and_stamps_no_success() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        let completed = complete_attempt_core(
            &connections,
            CompleteAttemptInput {
                connection_id: record.id.clone(),
                attempt_generation: generation_of(&outcome),
                disposition: AttemptDisposition::Drift,
            },
        )
        .expect("complete");
        assert_eq!(completed.status, STATUS_ERROR);
        assert_eq!(completed.last_success_at, None);
    }

    #[tokio::test]
    async fn a_completion_with_a_stale_generation_is_refused() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(200, b"{}".to_vec(), None);
        let first = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        /* A second probe supersedes the first, so the first completion is a
        claim about a request that no longer matters. */
        test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        let outcome = complete_attempt_core(
            &connections,
            CompleteAttemptInput {
                connection_id: record.id.clone(),
                attempt_generation: generation_of(&first),
                disposition: AttemptDisposition::CacheCommitted,
            },
        );
        assert_eq!(outcome.map(|_| ()), Err(CommandFailure::StaleGeneration));
        assert_eq!(
            connections.get(&record.id).expect("get").last_success_at,
            None
        );
    }

    /* --------------------------------------------- the forgery, closed */

    /// Complete an attempt whose outcome came back however the case needs, and
    /// report what the backend said.
    async fn complete_after(
        status: u16,
        body: Vec<u8>,
        disposition: AttemptDisposition,
    ) -> (Result<ConnectionRecord, CommandFailure>, ConnectionRecord) {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(status, body, None);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        let attempted = connections.get(&record.id).expect("get");
        let completed = complete_attempt_core(
            &connections,
            CompleteAttemptInput {
                connection_id: record.id.clone(),
                attempt_generation: generation_of(&outcome),
                disposition,
            },
        );
        let after = connections.get(&record.id).expect("get");
        let _ = attempted;
        (completed, after)
    }

    #[tokio::test]
    async fn an_attempt_the_provider_refused_cannot_be_completed_as_a_success() {
        /* THE FORGERY. The webview learns the generation from every outcome,
        including a refusal, so generation equality alone let it close a 401 as
        a parsed success and be marked CONNECTED with a success timestamp: a
        claim about a network read that never happened. */
        for status in [401u16, 403, 429, 500, 503] {
            let (outcome, after) =
                complete_after(status, b"denied".to_vec(), AttemptDisposition::CacheCommitted).await;
            assert_eq!(
                outcome.map(|_| ()),
                Err(CommandFailure::NoDeliveredBody),
                "status {status} was completable as a success"
            );
            assert_ne!(after.status, STATUS_COMPLETED);
            assert_eq!(after.last_success_at, None);
            assert!(!after.ever_connected);
        }
    }

    #[tokio::test]
    async fn no_disposition_at_all_survives_a_missing_body() {
        /* Every disposition needs the witness, not only the successful ones:
        drift claims a body failed to parse and cache_failure claims one parsed,
        and neither is possible without a body. */
        for disposition in [
            AttemptDisposition::CacheCommitted,
            AttemptDisposition::Drift,
            AttemptDisposition::CacheFailure,
        ] {
            let (outcome, _) = complete_after(401, b"denied".to_vec(), disposition).await;
            assert_eq!(outcome.map(|_| ()), Err(CommandFailure::NoDeliveredBody));
        }
    }

    #[tokio::test]
    async fn a_transport_failure_cannot_be_completed_at_all() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = FailingTransport::with(TransportFailure::Timeout);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        let completed = complete_attempt_core(
            &connections,
            CompleteAttemptInput {
                connection_id: record.id.clone(),
                attempt_generation: generation_of(&outcome),
                disposition: AttemptDisposition::CacheCommitted,
            },
        );
        assert_eq!(completed.map(|_| ()), Err(CommandFailure::NoDeliveredBody));
        assert_eq!(
            connections.get(&record.id).expect("get").last_success_at,
            None
        );
    }

    #[tokio::test]
    async fn an_empty_two_hundred_body_is_not_something_to_have_parsed() {
        /* No parser in the product reads a meter out of zero bytes, so allowing
        this would leave a forgery surface and buy nothing. */
        let (outcome, after) =
            complete_after(200, Vec::new(), AttemptDisposition::CacheCommitted).await;
        assert_eq!(outcome.map(|_| ()), Err(CommandFailure::NoDeliveredBody));
        assert_eq!(after.last_success_at, None);
    }

    #[tokio::test]
    async fn a_completion_cannot_be_replayed_against_its_own_generation() {
        /* One attempt, one completion. The witness is spent when it is used, so
        a replay of the same generation finds nothing to stand on and cannot
        keep refreshing the success stamp off one real read. */
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(200, b"{\"ok\":true}".to_vec(), None);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        let input = || CompleteAttemptInput {
            connection_id: record.id.clone(),
            attempt_generation: generation_of(&outcome),
            disposition: AttemptDisposition::CacheCommitted,
        };
        complete_attempt_core(&connections, input()).expect("the first completion stands");
        assert_eq!(
            complete_attempt_core(&connections, input()).map(|_| ()),
            Err(CommandFailure::NoDeliveredBody)
        );
    }

    #[tokio::test]
    async fn completions_are_rated_even_when_every_one_is_witnessed() {
        /* The second bound. Each completion here is backed by a real attempt
        that really delivered a body, so the witness cannot refuse them; the
        floor is what stops a webview looping probe and complete as fast as a
        provider will answer. */
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(200, b"{\"ok\":true}".to_vec(), None);
        let complete = |outcome: &ProbeOutcome| CompleteAttemptInput {
            connection_id: record.id.clone(),
            attempt_generation: generation_of(outcome),
            disposition: AttemptDisposition::CacheCommitted,
        };

        let first = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        complete_attempt_core(&connections, complete(&first)).expect("the first stands");
        let stamped = connections.get(&record.id).expect("get").last_success_at;
        assert!(stamped.is_some());

        let second = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        connections
            .update(&record.id, |current| {
                current.last_completion_at =
                    Some(now_epoch_ms().saturating_add(MIN_COMPLETION_INTERVAL_MS));
            })
            .expect("hold the test inside the completion floor");
        assert_eq!(
            complete_attempt_core(&connections, complete(&second)).map(|_| ()),
            Err(CommandFailure::TooSoon),
            "a second completion inside the floor must be refused"
        );
        /* Refused, and the earlier stamp is left exactly as it was. */
        assert_eq!(
            connections.get(&record.id).expect("get").last_success_at,
            stamped
        );
    }

    #[tokio::test]
    async fn the_witness_does_not_outlive_the_attempt_that_earned_it() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let good = RecordingTransport::replying(200, b"{\"ok\":true}".to_vec(), None);
        let first = test_core(&connections, &secrets, &good, probe(&record.id))
            .await
            .expect("probe");
        assert_eq!(
            connections
                .get(&record.id)
                .expect("get")
                .body_delivered_generation,
            Some(generation_of(&first))
        );
        /* A later attempt that delivers nothing clears it, so the earlier
        witness cannot be spent late. */
        let bad = RecordingTransport::replying(401, b"denied".to_vec(), None);
        test_core(&connections, &secrets, &bad, probe(&record.id))
            .await
            .expect("probe");
        assert_eq!(
            connections
                .get(&record.id)
                .expect("get")
                .body_delivered_generation,
            None
        );
    }

    #[test]
    fn a_witness_ahead_of_its_own_attempt_is_a_tampered_document() {
        /* The only way to forge a witness is to edit the file, and a witness for
        a generation that has not happened is refused on the way in. */
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let outcome = connections.update(&record.id, |it| {
            it.body_delivered_generation = Some(it.attempt_generation + 1);
        });
        assert_eq!(outcome.map(|_| ()), Err(StoreError::InvalidField));
    }

    /* ------------------------------- the completion is one operation */

    /// A connected connection with an unspent witness, and its generation.
    ///
    /// Returned as an `Arc` so several threads can drive the same store, which
    /// is the only way to exercise a lock window.
    async fn witnessed(
        dir: &TempDir,
    ) -> (
        std::sync::Arc<ConnectionsStore>,
        InMemorySecrets,
        String,
        u64,
    ) {
        let connections = std::sync::Arc::new(ConnectionsStore::at(Some(dir.path().to_path_buf())));
        let secrets = InMemorySecrets::new();
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(200, b"{\"ok\":true}".to_vec(), None);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        let generation = generation_of(&outcome);
        (connections, secrets, record.id, generation)
    }

    #[tokio::test]
    async fn two_concurrent_completions_cannot_share_one_witness() {
        /*
         * THE RACE. The completion used to read and validate the record under
         * one lock, then write under another. Two callers arriving together both
         * read an unspent witness, both passed every check, and both wrote: one
         * real provider response stamping two successes.
         *
         * The barrier is what makes this a test rather than a hope. Spawning
         * threads one after another lets the early ones finish before the late
         * ones start, which is why an earlier version of this test caught the
         * bug about one run in five. Released together, every thread reaches the
         * read before any of them reaches the write, which is precisely the
         * window the finding describes.
         */
        const RACERS: usize = 12;
        for round in 0..24 {
            let dir = TempDir::new();
            let (connections, _secrets, id, generation) = witnessed(&dir).await;
            let gate = std::sync::Arc::new(std::sync::Barrier::new(RACERS));
            let mut threads = Vec::new();
            for racer in 0..RACERS {
                let store = std::sync::Arc::clone(&connections);
                let start = std::sync::Arc::clone(&gate);
                let connection_id = id.clone();
                threads.push(std::thread::spawn(move || {
                    start.wait();
                    /* Staggered by microseconds across the racers and swept
                    across the rounds. Released at exactly the same instant they
                    pile onto the lock and hand off one at a time, which is the
                    one arrangement that does NOT land in the window; offset by a
                    hair, they overlap it. Under the fixed code every offset is
                    safe, so the sweep costs nothing and it is what makes the
                    unfixed code fail. */
                    std::thread::sleep(std::time::Duration::from_micros(
                        (racer as u64) * (round as u64 % 6),
                    ));
                    complete_attempt_core(
                        &store,
                        CompleteAttemptInput {
                            connection_id,
                            attempt_generation: generation,
                            disposition: AttemptDisposition::CacheCommitted,
                        },
                    )
                }));
            }
            let outcomes: Vec<_> = threads
                .into_iter()
                .map(|thread| thread.join().expect("the thread did not panic"))
                .collect();
            let accepted = outcomes.iter().filter(|outcome| outcome.is_ok()).count();
            assert_eq!(
                accepted, 1,
                "round {round}: one witness accepted {accepted} completions"
            );
            /* And every refusal is a typed one, not a storage accident. */
            for outcome in &outcomes {
                if let Err(failure) = outcome {
                    assert!(
                        matches!(
                            failure,
                            CommandFailure::NoDeliveredBody
                                | CommandFailure::TooSoon
                                | CommandFailure::StaleGeneration
                        ),
                        "an unexpected failure came out of the race: {failure:?}"
                    );
                }
            }
            let after = connections.get(&id).expect("get");
            assert_eq!(
                after.body_delivered_generation, None,
                "the witness survived"
            );
            assert!(after.last_completion_at.is_some());
        }
    }

    #[tokio::test]
    async fn a_completion_is_never_applied_to_a_generation_it_did_not_check() {
        /*
         * THE INTERLEAVING. A probe arriving between the check and the write
         * moved the generation, so the completion was applied to an attempt it
         * had already been superseded by.
         *
         * The assertion is exact rather than statistical: a completion returns
         * the record AS MUTATED under the lock, so its generation must equal the
         * one the caller presented. If a probe slipped in between, the returned
         * record carries the newer generation and this fails outright.
         *
         * A barrier releases both sides together, and the probe side is delayed
         * by a sweep of small amounts across rounds, because the window sits a
         * few microseconds after the read and one fixed delay would either
         * always miss it or always land before it. Under the fixed code every
         * one of these timings is safe, so the sweep costs nothing and it is
         * what makes the unfixed code fail.
         */
        for round in 0..40u64 {
            let dir = TempDir::new();
            let (connections, secrets, id, generation) = witnessed(&dir).await;
            let secrets = std::sync::Arc::new(secrets);
            let gate = std::sync::Arc::new(std::sync::Barrier::new(2));

            let completing = {
                let store = std::sync::Arc::clone(&connections);
                let start = std::sync::Arc::clone(&gate);
                let connection_id = id.clone();
                std::thread::spawn(move || {
                    start.wait();
                    complete_attempt_core(
                        &store,
                        CompleteAttemptInput {
                            connection_id,
                            attempt_generation: generation,
                            disposition: AttemptDisposition::CacheCommitted,
                        },
                    )
                })
            };
            let probing = {
                let store = std::sync::Arc::clone(&connections);
                let store_secrets = std::sync::Arc::clone(&secrets);
                let start = std::sync::Arc::clone(&gate);
                let connection_id = id.clone();
                std::thread::spawn(move || {
                    start.wait();
                    std::thread::sleep(std::time::Duration::from_micros(round * 25));
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .build()
                        .expect("a runtime for the probe");
                    let transport =
                        RecordingTransport::replying(200, b"{\"ok\":true}".to_vec(), None);
                    runtime.block_on(test_core(
                        &store,
                        &*store_secrets,
                        &transport,
                        ProbeInput { connection_id },
                    ))
                })
            };

            let completed = completing.join().expect("the completion did not panic");
            probing
                .join()
                .expect("the probe did not panic")
                .expect("the probe itself must succeed");

            match completed {
                Ok(updated) => assert_eq!(
                    updated.attempt_generation, generation,
                    "round {round}: a completion for generation {generation} was applied to a \
                     record already at {}",
                    updated.attempt_generation
                ),
                /* Losing the race is correct: the probe got there first, so the
                completion is about a superseded attempt. */
                Err(failure) => assert!(
                    matches!(
                        failure,
                        CommandFailure::StaleGeneration | CommandFailure::NoDeliveredBody
                    ),
                    "round {round}: an unexpected failure: {failure:?}"
                ),
            }
        }
    }

    #[test]
    fn the_completion_reads_and_writes_under_one_lock() {
        /*
         * The structural half, so the property survives an edit that the
         * scheduler happens not to catch. A `get` inside this function would be
         * a read under a lock the write does not hold.
         */
        let source = include_str!("commands.rs");
        let body = source
            .split("pub(crate) fn complete_attempt_core(")
            .nth(1)
            .and_then(|rest| rest.split("\npub(crate) fn ").next())
            .expect("the completion is declared here");
        assert!(
            body.contains("compare_and_mutate"),
            "the completion must decide and write inside one locked operation"
        );
        assert!(
            !body.contains("connections.get("),
            "the completion must not read the record under a separate lock"
        );
        assert!(
            !body.contains("connections.update("),
            "the completion must not write under a lock that did not make the decision"
        );
    }

    /* -------------------------------------------------- remaining verbs */

    #[test]
    fn saved_login_survives_a_locked_store_and_overrides_detection_when_paused() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, ConnectProviderInput {
            provider_id: ProviderId::Grok,
            credential_kind: CredentialKind::GrokSession,
            account_alias: "fixture".into(),
            secret: "header.eyJzdWIiOiJhY2NvdW50In0.signature".into(),
        }).unwrap();
        let login = crate::provider_detection::opaque_account_id(
            crate::provider_detection::DetectedProviderId::Grok, "account");
        let disk: serde_json::Value = serde_json::from_str(&fs::read_to_string(
            dir.path().join(crate::connections::CONNECTIONS_FILE_NAME)).unwrap()).unwrap();
        assert_eq!(disk["connections"][0]["resolved_account_id"], login);
        // A released desktop writes only the fields it knows.
        let mut old = disk;
        old["connections"][0].as_object_mut().unwrap().remove("resolved_account_id");
        fs::write(dir.path().join(crate::connections::CONNECTIONS_FILE_NAME), old.to_string()).unwrap();
        assert_eq!(connections.list_resolved(&secrets).unwrap(), [record.clone()]);
        let writer = CacheWriter::at(Some(dir.path().into()));
        let locked = InMemorySecrets::new();
        set_connection_paused_core(&connections, &locked, &writer, PauseConnectionInput {
            connection_id: record.id.clone(), paused: true,
        }, true).unwrap();
        let mut active = crate::data_rules::ActiveAccounts::from([("GROK".into(),
            [login.clone(), record.id.clone(), "different".into()].into_iter().collect())]);
        let aliases = crate::data_rules::saved_policy(&connections.list().unwrap(), &locked, &mut active);
        assert_eq!(aliases[&record.id].account_id(), login);
        assert_eq!(active["GROK"], ["different".into()].into_iter().collect());
        let mut sibling = record.clone();
        sibling.id = "second".into();
        let mut records = connections.list().unwrap();
        records.push(sibling);
        crate::data_rules::saved_policy(&records, &locked, &mut active);
        assert!(!active["GROK"].contains(&login), "another record undid the person's pause");
    }

    #[test]
    fn removal_withdraws_old_readings_but_allows_later_detection() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, ConnectProviderInput {
            provider_id: ProviderId::Codex, credential_kind: CredentialKind::CodexSession,
            account_alias: "fixture".into(), secret: codex_test_secret(),
        }).unwrap();
        let login = codex_account("codex-account-for-tests");
        let path = dir.path().join(crate::cache_write::CACHE_FILE_NAME);
        let original = serde_json::json!({"version":3,"snapshots":[
            {"provider":"CODEX","accountId":record.id},
            {"provider":"CODEX","accountId":login},
            {"provider":"CODEX","accountId":"other"},
            {"provider":"GROK","accountId":login}
        ]}).to_string();
        fs::create_dir(&path).unwrap();
        let writer = CacheWriter::at(Some(dir.path().into()));
        assert_eq!(disconnect_core(&connections, &secrets, &writer,
            DisconnectInput { connection_id: record.id.clone() }), Err(CommandFailure::Storage));
        assert!(connections.list().unwrap().is_empty());
        fs::remove_dir(&path).unwrap();
        fs::write(&path, &original).unwrap();
        let restarted = CacheWriter::at(Some(dir.path().into()));
        let visible = crate::state::read_cache_at(dir.path()).unwrap().unwrap();
        let read: serde_json::Value = serde_json::from_str(&visible).unwrap();
        assert_eq!(read["snapshots"].as_array().unwrap().len(), 2);
        assert_eq!(read["snapshots"][0]["accountId"], "other");
        assert_eq!(read["snapshots"][1]["provider"], "GROK");
        crate::native_snapshot::prune_cache(&restarted, now_epoch_ms(), &Default::default()).unwrap();
        assert_eq!(cached_document(&dir), read);
        let generation = restarted.begin().unwrap().generation;
        restarted.commit(&original, generation).unwrap();
        assert_eq!(cached_document(&dir), read);

        let later = now_epoch_ms() + 1;
        let rows = parse_body(record.reader_id, &codex_reading(), later, &login).unwrap();
        crate::native_snapshot::write_report(&restarted, "CODEX", Some(&login),
            crate::native_snapshot::CacheReport::Success(rows)).unwrap();
        crate::native_snapshot::prune_cache(&restarted, later, &Default::default()).unwrap();
        let visible = crate::state::read_cache_at(dir.path()).unwrap().unwrap();
        let rows: serde_json::Value = serde_json::from_str(&visible).unwrap();
        assert!(rows["snapshots"].as_array().unwrap().iter().any(|row|
            row["provider"] == "CODEX" && row["accountId"] == login), "fresh detection was hidden");
    }

    #[test]
    fn disconnect_advances_the_cutoff_trims_history_and_purges_even_future_rows() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).unwrap();
        let now = now_epoch_ms();
        let file = dir.path().join("removed-accounts.json");
        fs::write(&file, serde_json::json!({
            "OPENROUTER":{(record.id.clone()):now - 1000, "recent":now - 500},
            "GROK":{"old":now - crate::data_rules::RETENTION_MS - 1}
        }).to_string()).unwrap();
        let cache = dir.path().join(crate::cache_write::CACHE_FILE_NAME);
        fs::write(cache, serde_json::json!({"version":3, "snapshots":[{
            "provider":"OPENROUTER", "accountId":record.id, "observedAt":crate::cache_write::policy_iso(now + 60_000)
        }]}).to_string()).unwrap();
        let writer = CacheWriter::at(Some(dir.path().into()));
        disconnect_core(&connections, &secrets, &writer, DisconnectInput { connection_id: record.id.clone() }).unwrap();
        let saved: serde_json::Value = serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap();
        assert!(saved["OPENROUTER"][&record.id].as_u64().unwrap() >= now);
        assert_eq!(saved["OPENROUTER"]["recent"], now - 500);
        assert!(saved.get("GROK").is_none());
        assert_eq!(cached_document(&dir)["snapshots"], serde_json::json!([]));
    }

    #[test]
    fn malformed_removals_do_not_disable_the_cache_or_the_next_disconnect() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).unwrap();
        let writer = CacheWriter::at(Some(dir.path().into()));
        let file = dir.path().join("removed-accounts.json");
        let original = seed_connection_cache(&dir, "keep", &record.id);
        for broken in ["{", r#"{"GROK":{"id":false}}"#] {
            fs::write(&file, broken).unwrap();
            assert!(crate::state::read_cache_at(dir.path()).is_ok());
            let generation = writer.begin().unwrap().generation;
            writer.commit(&original.to_string(), generation).unwrap();
        }
        disconnect_core(&connections, &secrets, &writer, DisconnectInput { connection_id: record.id.clone() }).unwrap();
        let saved: serde_json::Value = serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap();
        assert!(saved["OPENROUTER"][&record.id].is_u64());
    }

    #[cfg(windows)]
    #[test]
    fn disconnect_hides_locked_rows_and_the_next_writer_finishes_the_purge() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).unwrap();
        let before = seed_connection_cache(&dir, "keep", &record.id);
        let writer = CacheWriter::at(Some(dir.path().into()));
        let held = fs::OpenOptions::new().read(true).share_mode(0)
            .open(dir.path().join(crate::cache_write::CACHE_FILE_NAME)).unwrap();
        assert_eq!(disconnect_core(&connections, &secrets, &writer, DisconnectInput {
            connection_id: record.id.clone(),
        }), Err(CommandFailure::Storage));
        assert!(connections.list().unwrap().is_empty());
        assert_eq!(secrets.stored_count(), 0);
        drop(held);
        assert_eq!(cached_document(&dir), before);
        let visible = crate::state::read_cache_at(dir.path()).unwrap().unwrap();
        assert!(!visible.contains(&record.id));
        assert!(visible.contains("keep"));
        let restarted = CacheWriter::at(Some(dir.path().into()));
        let begun = restarted.begin().unwrap();
        restarted.commit(&begun.text.unwrap(), begun.generation).unwrap();
        let after = cached_document(&dir);
        assert_eq!(after["snapshots"].as_array().unwrap().len(), 2);
        assert!(!after.to_string().contains(&record.id));
        assert_eq!(after["suppressions"], before["suppressions"]);
    }

    #[test]
    fn disconnect_removes_only_that_accounts_cache_rows_record_and_secret() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let first = connect_core_for_plan(&connections, &secrets, connect_input(), true)
            .expect("first connection");
        let mut second_input = connect_input();
        second_input.account_alias = "second".to_string();
        let second = connect_core_for_plan(&connections, &secrets, second_input, true)
            .expect("second connection");
        let before = seed_connection_cache(&dir, &first.id, &second.id);
        let writer = CacheWriter::at(Some(dir.path().to_path_buf()));
        disconnect_core(
            &connections,
            &secrets,
            &writer,
            DisconnectInput {
                connection_id: second.id.clone(),
            },
        )
        .expect("disconnect");
        assert_eq!(connections.list().expect("list"), vec![first.clone()]);
        assert_eq!(secrets.stored_count(), 1);
        assert_eq!(
            secrets.read_secret(&second.id).map(|_| ()),
            Err(CredentialError::NotFound)
        );
        let after = cached_document(&dir);
        assert_eq!(
            after["snapshots"],
            serde_json::json!([
                { "provider": "OPENROUTER", "accountId": first.id, "marker": "first" },
                { "provider": "CODEX", "accountId": "other-account", "marker": "other" }
            ])
        );
        assert_eq!(after["suppressions"], before["suppressions"]);
    }

    #[test]
    fn free_plan_pause_removes_only_that_accounts_cache_rows() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let first = connect_core_for_plan(&connections, &secrets, connect_input(), true)
            .expect("first connection");
        let mut second_input = connect_input();
        second_input.account_alias = "second".to_string();
        let second = connect_core_for_plan(&connections, &secrets, second_input, true)
            .expect("second connection");
        let before = seed_connection_cache(&dir, &first.id, &second.id);
        let writer = CacheWriter::at(Some(dir.path().to_path_buf()));

        let records = reconcile_plan_core(
            &connections,
            &secrets,
            &writer,
            false,
            std::slice::from_ref(&first.id),
        )
        .expect("free plan reconciliation");

        assert!(records
            .iter()
            .find(|record| record.id == first.id)
            .unwrap()
            .is_active());
        assert!(!records
            .iter()
            .find(|record| record.id == second.id)
            .unwrap()
            .is_active());
        let after = cached_document(&dir);
        assert_eq!(
            after["snapshots"],
            serde_json::json!([
                { "provider": "OPENROUTER", "accountId": first.id, "marker": "first" },
                { "provider": "CODEX", "accountId": "other-account", "marker": "other" }
            ])
        );
        assert_eq!(after["suppressions"], before["suppressions"]);
    }

    #[test]
    fn update_changes_the_alias_and_nothing_else() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let updated = update_core(
            &connections,
            UpdateConnectionInput {
                connection_id: record.id.clone(),
                account_alias: Some("work".to_string()),
            },
        )
        .expect("update");
        assert_eq!(updated.account_alias, "work");
        /* The status is untouched, because no caller can write it. */
        assert_eq!(updated.status, record.status);
        assert_eq!(updated.masked_label, record.masked_label);
        assert_eq!(updated.created_at, record.created_at);
        assert_eq!(updated.reader_id, record.reader_id);
    }

    #[tokio::test]
    async fn rejected_replacement_changes_nothing() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let before = connections
            .update(&record.id, |held| {
                held.status = "AUTH_EXPIRED".to_string();
                held.consecutive_failures = 4;
                held.last_success_at = Some(1234);
            })
            .expect("refused state");
        let old_secret = secrets.read_secret(&record.id).expect("old secret");
        seed_connection_cache(&dir, &record.id, "other-account");
        let before_cache = cached_document(&dir);
        let writer = CacheWriter::at(Some(dir.path().to_path_buf()));

        let result = replace_connection_secret_core(
            &connections,
            &secrets,
            &RecordingTransport::replying(401, Vec::new(), None),
            &writer,
            ReplaceConnectionSecretInput {
                connection_id: record.id.clone(),
                secret: "sk-or-bad-replacement".to_string(),
            },
        )
        .await;

        assert_eq!(result.map(|_| ()), Err(CommandFailure::Authentication));
        assert_eq!(connections.get(&record.id).expect("same record"), before);
        assert_eq!(
            &*secrets.read_secret(&record.id).expect("same secret"),
            &*old_secret
        );
        assert_eq!(cached_document(&dir), before_cache);
    }

    #[tokio::test]
    async fn free_replacement_keeps_the_record_id_slot_label_and_history() {
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let before = connections
            .update(&record.id, |held| {
                held.status = "AUTH_EXPIRED".to_string();
                held.consecutive_failures = 4;
                held.last_success_at = Some(1234);
                held.ever_connected = true;
            })
            .expect("refused state");
        seed_connection_cache(&dir, &record.id, "other-account");
        let writer = CacheWriter::at(Some(dir.path().to_path_buf()));
        let replacement = "sk-or-good-replacement";

        let replaced = replace_connection_secret_core(
            &connections,
            &secrets,
            &RecordingTransport::replying(
                200,
                br#"{"data":{"limit":20,"limit_remaining":7.53,"usage":12.47,"is_free_tier":false}}"#.to_vec(),
                None,
            ),
            &writer,
            ReplaceConnectionSecretInput {
                connection_id: record.id.clone(),
                secret: replacement.to_string(),
            },
        )
        .await
        .expect("replacement");

        assert_eq!(connections.list().expect("one slot").len(), 1);
        assert_eq!(replaced.id, before.id);
        assert_eq!(replaced.account_alias, before.account_alias);
        assert_eq!(replaced.created_at, before.created_at);
        assert!(replaced.last_success_at > before.last_success_at);
        assert!(replaced.ever_connected);
        assert_eq!(replaced.status, STATUS_COMPLETED);
        assert_eq!(replaced.consecutive_failures, 0);
        assert_eq!(
            &*secrets.read_secret(&record.id).expect("new secret"),
            replacement
        );
        assert!(cached_document(&dir)["snapshots"]
            .as_array()
            .expect("rows")
            .iter()
            .any(|row| row["accountId"] == record.id && row["meter"] == "KEY_LIMIT"
                && row["usedAmount"] == 12.47));
        assert_eq!(
            connect_core(&connections, &secrets, connect_input()).map(|_| ()),
            Err(CommandFailure::PlanCap),
            "replacement did not consume or free another plan slot"
        );
    }

    #[tokio::test]
    async fn replacement_keyring_failure_rolls_back_the_secret_and_record() {
        let dir = TempDir::new();
        let connections = ConnectionsStore::at(Some(dir.path().to_path_buf()));
        let secrets = FailNextWriteSecrets::new();
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let before = connections.get(&record.id).expect("record before");
        let old_secret = secrets.read_secret(&record.id).expect("secret before");
        let writer = CacheWriter::at(Some(dir.path().to_path_buf()));
        secrets.fail_next_write();

        let result = replace_connection_secret_core(
            &connections,
            &secrets,
            &RecordingTransport::replying(
                200,
                br#"{"data":{"limit":20,"limit_remaining":7.53,"usage":12.47,"is_free_tier":false}}"#.to_vec(),
                None,
            ),
            &writer,
            ReplaceConnectionSecretInput {
                connection_id: record.id.clone(),
                secret: "sk-or-write-failure".to_string(),
            },
        )
        .await;

        assert_eq!(result.map(|_| ()), Err(CommandFailure::CredentialStore));
        assert_eq!(connections.get(&record.id).expect("same record"), before);
        assert_eq!(
            &*secrets.read_secret(&record.id).expect("rolled back secret"),
            &*old_secret
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_replacements_store_one_candidate_and_a_matching_record() {
        let dir = TempDir::new();
        let connections = Arc::new(ConnectionsStore::at(Some(dir.path().to_path_buf())));
        let secrets = Arc::new(SnapshotReadSecrets::new());
        let record =
            connect_core(&connections, secrets.as_ref(), connect_input()).expect("connect");
        let writer = Arc::new(CacheWriter::at(Some(dir.path().to_path_buf())));
        seed_connection_cache(&dir, &record.id, "other-account");
        secrets.arm_two_original_reads(&record.id);
        let transport = Arc::new(ValidationBarrierTransport {
            barrier: tokio::sync::Barrier::new(2),
        });

        let replace = |candidate: &'static str| {
            let connections = Arc::clone(&connections);
            let secrets = Arc::clone(&secrets);
            let transport = Arc::clone(&transport);
            let writer = Arc::clone(&writer);
            let connection_id = record.id.clone();
            tokio::spawn(async move {
                replace_connection_secret_core(
                    connections.as_ref(),
                    secrets.as_ref(),
                    transport.as_ref(),
                    writer.as_ref(),
                    ReplaceConnectionSecretInput {
                        connection_id,
                        secret: candidate.to_string(),
                    },
                )
                .await
            })
        };
        let alpha = "sk-or-concurrent-alpha";
        let beta = "sk-or-concurrent-beta";
        let (alpha_result, beta_result) = tokio::join!(replace(alpha), replace(beta));
        let results = [
            alpha_result.expect("alpha task"),
            beta_result.expect("beta task"),
        ];
        secrets.finish_race();

        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert_eq!(
            results
                .iter()
                .filter(|result| matches!(result, Err(CommandFailure::StaleGeneration)))
                .count(),
            1
        );
        let final_record = connections.get(&record.id).expect("final record");
        let final_secret = secrets.read_secret(&record.id).expect("final secret");
        assert_eq!(secrets.stored_count(), 1);
        assert!(matches!(&*final_secret, value if value == alpha || value == beta));
        assert_eq!(final_record.masked_label, mask_label(&final_secret));
    }

    #[tokio::test]
    async fn failed_keyring_write_and_failed_rollback_surface_and_mark_attention() {
        let dir = TempDir::new();
        let connections = ConnectionsStore::at(Some(dir.path().to_path_buf()));
        let secrets = FailedWriteAndRollbackSecrets::new();
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let writer = CacheWriter::at(Some(dir.path().to_path_buf()));
        secrets.fail_write_and_rollback();

        let result = replace_connection_secret_core(
            &connections,
            &secrets,
            &RecordingTransport::replying(
                200,
                br#"{"data":{"limit":20,"limit_remaining":7.53,"usage":12.47,"is_free_tier":false}}"#.to_vec(),
                None,
            ),
            &writer,
            ReplaceConnectionSecretInput {
                connection_id: record.id.clone(),
                secret: "sk-or-ambiguous-write".to_string(),
            },
        )
        .await;

        assert_eq!(result.map(|_| ()), Err(CommandFailure::CompensationFailed));
        assert_eq!(
            connections
                .get(&record.id)
                .expect("attention record")
                .status,
            STATUS_ERROR
        );
    }

    #[test]
    fn an_update_payload_that_states_a_status_is_refused() {
        assert!(
            serde_json::from_str::<UpdateConnectionInput>(
                r#"{"connection_id":"abc-123","status":"CONNECTED"}"#
            )
            .is_err(),
            "a caller supplied status was accepted"
        );
        let parsed: UpdateConnectionInput =
            serde_json::from_str(r#"{"connection_id":"abc-123","account_alias":"work"}"#)
                .expect("parses");
        assert_eq!(parsed.connection_id, "abc-123");
        assert_eq!(parsed.account_alias.as_deref(), Some("work"));
    }

    #[test]
    fn every_command_input_denies_unknown_fields() {
        /* Stated against the source, so an input added later cannot quietly
        skip the attribute. */
        let marker = "#[derive(".to_string() + "Deserialize)]";
        let source = include_str!("commands.rs");
        let head = source
            .split("mod tests")
            .next()
            .expect("the module has a body before its tests");
        let inputs: Vec<&str> = head.split(marker.as_str()).skip(1).collect();
        assert!(
            inputs.len() >= 6,
            "the command inputs are still declared here"
        );
        for block in inputs {
            let declaration = block.split('{').next().unwrap_or("");
            assert!(
                declaration.contains("deny_unknown_fields"),
                "an input does not deny unknown fields"
            );
        }
    }

    #[test]
    fn production_exposes_no_claude_settings_mutation_command() {
        let commands = include_str!("commands.rs")
            .split("mod tests")
            .next()
            .expect("production commands precede tests");
        let sources = [
            commands,
            include_str!("lib.rs"),
            include_str!("../../ui/backend.js"),
            include_str!("../../ui/connections.js"),
        ];
        for source in sources {
            for forbidden in ["claude_connect_apply", "claude_disconnect"] {
                assert!(
                    !source.contains(forbidden),
                    "production still exposes {forbidden}"
                );
            }
        }
    }

    /* -------------------------------------------------------- redaction */

    #[test]
    fn every_failure_sentence_is_fixed_and_redacted() {
        /* The variants carry no payload, so this holds by construction; the
        test states it against the exact markers a leak would carry. */
        for failure in CommandFailure::ALL {
            let sentence = failure.to_string();
            assert!(!sentence.is_empty());
            for marker in [SECRET_MARKER, HEADER_MARKER, BODY_MARKER, URL_MARKER] {
                assert!(
                    !sentence.contains(marker),
                    "a failure sentence carried a marker"
                );
            }
            let serialized = serde_json::to_string(&failure).expect("serializable");
            for marker in [SECRET_MARKER, HEADER_MARKER, BODY_MARKER, URL_MARKER] {
                assert!(!serialized.contains(marker));
            }
        }
    }

    #[tokio::test]
    async fn a_sentinel_secret_appears_nowhere_outside_the_secret_store() {
        /* One planted secret, followed everywhere it could surface: the
        record, the outcome, the completed record, the connections file, and
        every debug rendering along the way. */
        let dir = TempDir::new();
        let (connections, secrets) = stores(&dir);
        let record = connect_core(&connections, &secrets, connect_input()).expect("connect");
        let transport = RecordingTransport::replying(200, b"{\"ok\":true}".to_vec(), None);
        let outcome = test_core(&connections, &secrets, &transport, probe(&record.id))
            .await
            .expect("probe");
        let completed = complete_attempt_core(
            &connections,
            CompleteAttemptInput {
                connection_id: record.id.clone(),
                attempt_generation: generation_of(&outcome),
                disposition: AttemptDisposition::CacheCommitted,
            },
        )
        .expect("complete");
        let listed = connections.list().expect("list");
        let haystacks = [
            serde_json::to_string(&record).expect("record"),
            serde_json::to_string(&outcome).expect("outcome"),
            serde_json::to_string(&completed).expect("completed"),
            serde_json::to_string(&listed).expect("listed"),
            std::fs::read_to_string(dir.path().join(crate::connections::CONNECTIONS_FILE_NAME))
                .expect("file"),
            format!("{record:?}{outcome:?}{completed:?}"),
        ];
        for haystack in haystacks {
            assert!(
                !haystack.contains(SECRET_MARKER),
                "the sentinel secret escaped the credential store"
            );
        }
        /* And it is still exactly where it belongs. */
        assert_eq!(
            secrets.read_secret(&record.id).expect("stored").as_str(),
            SECRET_MARKER
        );
    }

    #[test]
    fn net_and_credential_and_store_errors_stay_redacted_through_conversion() {
        let converted: Vec<CommandFailure> = vec![
            NetError::Timeout.into(),
            NetError::Connect.into(),
            NetError::Tls.into(),
            NetError::Protocol.into(),
            NetError::TooLarge.into(),
            CredentialError::NotFound.into(),
            CredentialError::Store.into(),
            StoreError::NoStateDirectory.into(),
            StoreError::NotFound.into(),
            StoreError::Corrupt.into(),
            StoreError::Full.into(),
            StoreError::InvalidField.into(),
            StoreError::Io.into(),
            RouteError::CredentialProviderMismatch.into(),
            CacheWriteError::NoStateDirectory.into(),
            CacheWriteError::Busy.into(),
            CacheWriteError::StaleGeneration.into(),
            CacheWriteError::TooLarge.into(),
            CacheWriteError::NotJson.into(),
            CacheWriteError::Io.into(),
        ];
        for failure in converted {
            let sentence = failure.to_string();
            for marker in [SECRET_MARKER, HEADER_MARKER, BODY_MARKER, URL_MARKER] {
                assert!(!sentence.contains(marker));
            }
        }
    }

    #[test]
    fn source_defines_no_secret_readback_command() {
        /* The redaction claim "no readback path exists by construction" is
        checked against the source itself: no Tauri command in this module
        returns a secret type, and the only commands accepting one are the
        create and in place replace commands. */
        /* The attribute is assembled at runtime so this test's own text can
        never match it, and each block is cut at its body brace so only the
        signatures are judged. */
        let marker = format!("#[tauri::{}]", "command");
        let source = include_str!("commands.rs");
        let signatures: Vec<&str> = source
            .split(marker.as_str())
            .skip(1)
            .map(|block| block.split('{').next().unwrap_or(""))
            .collect();
        assert!(signatures.len() >= 15, "the reviewed command surface");
        for signature in &signatures {
            assert!(
                !signature.contains("Zeroizing") && !signature.contains("-> String"),
                "a command signature must never return secret material"
            );
        }
        let accepting_secret: Vec<&&str> = signatures
            .iter()
            .filter(|signature| {
                signature.contains("ConnectProviderInput")
                    || signature.contains("ReplaceConnectionSecretInput")
            })
            .collect();
        assert_eq!(accepting_secret.len(), 2);
        assert!(accepting_secret
            .iter()
            .any(|signature| signature.contains("fn connect_provider")));
        assert!(accepting_secret
            .iter()
            .any(|signature| signature.contains("fn replace_connection_secret")));
    }
}
