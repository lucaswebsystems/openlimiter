//! Six tools save their sign in on this computer. Read only the active login.
//!
//! Every file is read only, bounded and never through a link (`fsx`). Nothing
//! here writes it, refreshes it or runs the tool: Hermes rotates its refresh
//! token on every refresh, so a refresh from here would sign Hermes itself
//! out, and the same caution holds for the others. A token that expired is
//! reported, and the person opens the tool so it renews its own sign in.
//!
//! The field names come from each tool's own source, recorded beside every
//! reader below and in its provider spec.

use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value};
use zeroize::Zeroizing;

use crate::provider_detection::DetectedProviderId;

/// The largest token accepted, the same bound the detection scan uses.
const MAX_TOKEN_BYTES: usize = 4_096;

/// The one Nous Portal whose sign in the constant account address accepts.
/// Hermes keeps another portal only for development; that token is never sent.
const NOUS_PORTAL: &str = "https://portal.nousresearch.com";

/// The one `apps.json` entry read: the GitHub Copilot OAuth app on github.com
/// (Crush `oauth/copilot/disk.go`; the client id CodexBar's device flow uses).
/// An entry for any other host or app, an enterprise one included, is not.
const COPILOT_APP_KEY: &str = "github.com:Iv1.b507a08c87ecfe98";

/// Amp's secret key for its API key on the public server: `${name}@${url}`
/// with the URL normalized to `https://ampcode.com/` (the Amp CLI bundle).
const AMP_API_KEY: &str = "apiKey@https://ampcode.com/";

const AMP_ACCOUNT_MARK: &str = "#cli-account=";

/// The Kiro CLI's token and profile rows (CodexBar `KiroUsageLimitsAPI.swift`).
const KIRO_TOKEN_KEY: &str = "kirocli:odic:token";
const KIRO_SOCIAL_KEY: &str = "kirocli:social:token";
const BUILDER_PROFILE: &str = "arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX";
const KIRO_PROFILE_KEY: &str = "api.codewhisperer.profile";

/// The largest value read from the Kiro state database.
const MAX_KIRO_VALUE_BYTES: i64 = 65_536;

// Deliberately neither Debug nor Serialize: credentials never enter diagnostics.
pub(crate) struct ToolLogin {
    pub token: Zeroizing<String>,
    /// Command Code and named Amp keys state an id. Copilot supplies a label only.
    pub account: Option<String>,
    pub expires_at_ms: Option<u64>,
    /// The one non secret value a request needs beside the token: Kiro's
    /// profile ARN, which `net.rs` validates before it writes the body.
    pub provider_account_id: Option<String>,
}

fn token(value: Option<&Value>) -> Option<Zeroizing<String>> {
    token_text(value?.as_str()?)
}

fn token_text(text: &str) -> Option<Zeroizing<String>> {
    let text = text.trim();
    (!text.is_empty() && text.len() <= MAX_TOKEN_BYTES && text.bytes().all(|byte| byte.is_ascii_graphic()))
        .then(|| Zeroizing::new(text.to_string()))
}

fn short_text(object: &Map<String, Value>, name: &str) -> Option<String> {
    object
        .get(name)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty() && text.len() <= 256 && !text.chars().any(char::is_control))
        .map(str::to_string)
}

fn object<'a>(value: Option<&'a Value>) -> Option<&'a Map<String, Value>> {
    value?.as_object()
}

/// An expiry stated as an RFC3339 instant, or as epoch milliseconds above zero.
fn expiry(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::String(text) => crate::native_snapshot::epoch_ms_from_rfc3339(text),
        Value::Number(number) => number.as_u64().filter(|ms| *ms > 0),
        _ => None,
    }
}

/// Hermes (`hermes_cli/auth.py`): `{"providers": {"nous": {"access_token",
/// "expires_at", "portal_base_url", ...}}}`. Only the `nous` login is read;
/// a second Nous login in the pool would make the account ambiguous.
fn hermes(root: &Map<String, Value>) -> Option<ToolLogin> {
    let nous = object(object(root.get("providers"))?.get("nous"))?;
    if nous.get("auth_method").and_then(Value::as_str) == Some("anonymous") {
        return None;
    }
    // Hermes mirrors the active login in the pool under device_code.
    if let Some(pool) = root.get("credential_pool").and_then(|pool| pool.get("nous")) {
        if pool.as_array()?.iter().any(|entry| entry.get("source").and_then(Value::as_str) != Some("device_code")) {
            return None;
        }
    }
    if let Some(portal) = nous.get("portal_base_url") {
        let portal = portal.as_str()?;
        let portal = portal.trim().trim_end_matches('/');
        if !portal.is_empty() && portal != NOUS_PORTAL {
            return None;
        }
    }
    Some(ToolLogin {
        token: token(nous.get("access_token"))?,
        account: None,
        expires_at_ms: expiry(nous.get("expires_at")),
        provider_account_id: None,
    })
}

/// Command Code (`readCommandAuthFile` in the command-code bundle):
/// `{"apiKey", "userId", "userName", "keyName", "authenticatedAt"}`.
fn commandcode(root: &Map<String, Value>) -> Option<ToolLogin> {
    Some(ToolLogin {
        token: token(root.get("apiKey"))?,
        account: short_text(root, "userId"),
        expires_at_ms: None,
        provider_account_id: None,
    })
}

/// Only the public Copilot app in the older JSON file is eligible.
fn copilot(root: &Map<String, Value>) -> Option<ToolLogin> {
    let app = object(root.get(COPILOT_APP_KEY))?;
    Some(ToolLogin {
        token: token(app.get("oauth_token"))?,
        account: short_text(app, "user"),
        expires_at_ms: None,
        provider_account_id: None,
    })
}

/// One public key, with or without the account suffix. A second makes the login ambiguous.
fn amp(root: &Map<String, Value>) -> Option<ToolLogin> {
    let mut keys = root.iter().filter(|(name, _)| {
        name.strip_prefix(AMP_API_KEY).is_some_and(|suffix| suffix.is_empty() ||
            suffix.strip_prefix(AMP_ACCOUNT_MARK).is_some_and(|account| !account.is_empty()))
    });
    let (name, key) = keys.next()?;
    if keys.next().is_some() {
        return None;
    }
    Some(ToolLogin {
        token: token(Some(key))?,
        account: name.strip_prefix(AMP_API_KEY)?.strip_prefix(AMP_ACCOUNT_MARK).map(str::to_owned),
        expires_at_ms: None,
        provider_account_id: None,
    })
}

/// Crush's `crush.json`: the Hyper provider's OAuth token with its expiry in
/// epoch seconds when Crush signed in, else the key a person set
/// (`internal/config`, `ResolveHyperAPIKey`, `oauth.Token`). A key that names
/// an environment variable (`$NAME`) is not a key and is not read.
fn crush(root: &Map<String, Value>) -> Option<ToolLogin> {
    let hyper = object(object(root.get("providers"))?.get("hyper"))?;
    if let Some(base) = hyper.get("base_url") {
        let base = base.as_str()?.trim_end_matches('/');
        if !matches!(base, "https://hyper.charm.land" | "https://hyper.charm.land/v1") {
            return None;
        }
    }
    if let Some(oauth) = hyper.get("oauth") {
        let oauth = oauth.as_object()?;
        if hyper.contains_key("api_key") && hyper.get("api_key") != oauth.get("access_token") {
            return None;
        }
        let seconds = oauth.get("expires_at").and_then(Value::as_u64).filter(|value| *value > 0);
        return Some(ToolLogin {
            token: token(oauth.get("access_token"))?,
            account: None,
            expires_at_ms: seconds.and_then(|value| value.checked_mul(1_000)),
            provider_account_id: None,
        });
    }
    let key = token(hyper.get("api_key"))?;
    (!key.starts_with('$')).then_some(ToolLogin {
        token: key,
        account: None,
        expires_at_ms: None,
        provider_account_id: None,
    })
}

/// Bound the returned bytes without hiding a second row for the same key.
fn kiro_value(db: &Connection, sql: &str, key: &str) -> Option<Option<Zeroizing<String>>> {
    let mut statement = db.prepare(sql).ok()?;
    let mut rows = statement.query(rusqlite::params![key, MAX_KIRO_VALUE_BYTES]).ok()?;
    let Some(row) = rows.next().ok()? else { return Some(None) };
    let value = Zeroizing::new(row.get::<_, String>(0).ok()?);
    rows.next().ok()?.is_none().then_some(Some(value))
}

fn login_database(path: &Path) -> Option<Connection> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return None;
    }
    // READ_ONLY reads the active WAL. Never use immutable, checkpoint, backup or copy.
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    db.busy_timeout(Duration::from_millis(250)).ok()?;
    Some(db)
}

/// Only schema zero stores a plain token. Count other rows before accepting it.
fn copilot_database(path: &Path) -> Option<ToolLogin> {
    let db = login_database(path)?;
    // A display name is optional and never identifies the account.
    let label = if db.prepare("SELECT username FROM oauth_tokens LIMIT 0").is_ok() {
        "CASE WHEN length(CAST(username AS BLOB)) <= 256 THEN username END"
    } else {
        "NULL"
    };
    let mut statement = db.prepare(&format!(
        "SELECT CASE WHEN token_schema_version = 0 AND length(CAST(token AS BLOB)) <= ?1
                     THEN CAST(token AS TEXT) END, {label}
         FROM oauth_tokens WHERE auth_authority = 'github.com' LIMIT 2"
    )).ok()?;
    let mut rows = statement.query([MAX_TOKEN_BYTES as i64]).ok()?;
    let row = rows.next().ok()??;
    let access = token_text(row.get_ref(0).ok()?.as_str().ok()?)?;
    let account = row.get::<_, Option<String>>(1).ok()?;
    rows.next().ok()?.is_none().then_some(ToolLogin {
        token: access,
        account,
        expires_at_ms: None,
        provider_account_id: None,
    })
}

/// The token and the profile from one committed state of the database. Both
/// are read inside one read transaction (as `cursor_reader.rs` does), so a
/// sign in the Kiro CLI writes between the two reads can never pair one
/// account's token with another account's profile. `between` runs between the
/// two reads; only a test gives it anything to do. The transaction is never
/// committed: dropping the connection ends it.
fn kiro_login(db: &Connection, between: impl FnOnce()) -> Option<ToolLogin> {
    db.execute_batch("BEGIN").ok()?;
    const TOKEN_SQL: &str =
        "SELECT CASE WHEN length(CAST(value AS BLOB)) <= ?2 THEN value END FROM auth_kv WHERE key = ?1";
    // A damaged or duplicated primary row must not select another login.
    let (token_text, social) = match kiro_value(db, TOKEN_SQL, KIRO_TOKEN_KEY)? {
        Some(value) => (value, false),
        None => (kiro_value(db, TOKEN_SQL, KIRO_SOCIAL_KEY)??, true),
    };
    between();
    let saved = serde_json::from_str::<crate::strict_json::StrictValue>(&token_text).ok()?.0;
    let saved = saved.as_object()?;
    let arn = if social {
        short_text(saved, "profile_arn")?
    } else if let Some(profile_text) = kiro_value(
        db,
        "SELECT CASE WHEN length(CAST(value AS BLOB)) <= ?2 THEN value END FROM state WHERE key = ?1",
        KIRO_PROFILE_KEY,
    )? {
        let profile = serde_json::from_str::<crate::strict_json::StrictValue>(&profile_text).ok()?.0;
        short_text(profile.as_object()?, "arn")?
    } else {
        if let Some(start) = saved.get("start_url").filter(|value| !value.is_null()) {
            if !matches!(start.as_str()?, "" | "https://view.awsapps.com/start" | "https://view.awsapps.com/start/") {
                return None;
            }
        }
        BUILDER_PROFILE.to_string()
    };
    Some(ToolLogin {
        token: token(saved.get("access_token"))?,
        account: None,
        expires_at_ms: expiry(saved.get("expires_at")),
        provider_account_id: Some(arn),
    })
}

/// The login in one of these tools' files, or None for every other provider,
/// a missing or malformed file, or a login this build will not send anywhere.
pub(crate) fn read(provider: DetectedProviderId, path: &Path) -> Option<ToolLogin> {
    let parse: fn(&Map<String, Value>) -> Option<ToolLogin> = match provider {
        DetectedProviderId::Hermes => hermes,
        DetectedProviderId::Commandcode => commandcode,
        DetectedProviderId::Copilot => {
            // A present database supersedes apps.json even if it cannot be read.
            let database = path.with_file_name("auth.db");
            match std::fs::symlink_metadata(&database) {
                Ok(_) => return copilot_database(&database),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => copilot,
                Err(_) => return None,
            }
        }
        DetectedProviderId::Amp => amp,
        DetectedProviderId::Crush => crush,
        DetectedProviderId::Kiro => return kiro_login(&login_database(path)?, || ()),
        DetectedProviderId::Claude
        | DetectedProviderId::Codex
        | DetectedProviderId::Antigravity
        | DetectedProviderId::GeminiCli
        | DetectedProviderId::Opencode
        | DetectedProviderId::Openrouter
        | DetectedProviderId::Grok
        | DetectedProviderId::Kimi
        | DetectedProviderId::Cursor => return None,
    };
    let raw = Zeroizing::new(crate::fsx::bounded_read(path)?);
    let root: Value = serde_json::from_str::<crate::strict_json::StrictValue>(&raw).ok()?.0;
    parse(root.as_object()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    fn login(provider: DetectedProviderId, text: &str) -> Option<ToolLogin> {
        let dir = TempDir::new();
        let path = dir.path().join("login.json");
        std::fs::write(&path, text).unwrap();
        read(provider, &path)
    }

    #[test]
    fn hermes_guests_and_manual_pool_entries_are_not_a_single_login() {
        for source in ["manual", "manual:device_code"] {
            let root = serde_json::json!({
                "providers":{"nous":{"access_token":"first"}},
                "credential_pool":{"nous":[{"source":"device_code"},{"source":source}]}
            });
            assert!(login(DetectedProviderId::Hermes, &root.to_string()).is_none());
        }
        assert!(login(DetectedProviderId::Hermes,
            r#"{"providers":{"nous":{"auth_method":"anonymous","access_token":"guest"}}}"#).is_none());
    }

    #[test]
    fn crush_only_reads_the_hyper_address() {
        for url in ["https://hyper.charm.land.invalid", "", "https://elsewhere.invalid"] {
            let root = serde_json::json!({"providers":{"hyper":{"api_key":"synthetic","base_url":url}}});
            assert!(login(DetectedProviderId::Crush, &root.to_string()).is_none(), "{url}");
        }
        assert!(login(DetectedProviderId::Crush,
            r#"{"providers":{"hyper":{"api_key":"synthetic","base_url":"https://hyper.charm.land/v1"}}}"#).is_some());
    }

    #[test]
    fn amp_reads_one_named_account() {
        assert!(login(DetectedProviderId::Amp,
            r#"{"apiKey@https://ampcode.com/#cli-account=a":"first","apiKey@https://ampcode.com/#cli-account=b":"second"}"#).is_none());
        let saved = login(DetectedProviderId::Amp, r#"{"apiKey@https://ampcode.com/#cli-account=a":"one"}"#);
        assert_eq!(saved.unwrap().token.as_str(), "one");
    }

    #[test]
    fn ambiguous_logins_do_not_choose_an_account() {
        for (provider, text) in [
            (DetectedProviderId::Hermes, r#"{"providers":{"nous":{"access_token":"first"}},"credential_pool":{"nous":[{"access_token":"second"}]}}"#),
            (DetectedProviderId::Crush, r#"{"providers":{"hyper":{"oauth":{"access_token":"first"},"api_key":"second"}}}"#),
            (DetectedProviderId::Commandcode, r#"{"apiKey":"first","apiKey":"second"}"#),
        ] {
            assert!(login(provider, text).is_none(), "{provider:?} chose one login");
        }
    }

    #[test]
    fn hermes_reads_only_the_nous_login_of_the_public_portal() {
        let found = login(
            DetectedProviderId::Hermes,
            r#"{"version":1,"active_provider":"nous","providers":{"nous":{"access_token":"hermes-token","refresh_token":"never-read","expires_at":"2026-08-07T13:00:00+00:00","portal_base_url":"https://portal.nousresearch.com/"},"openai":{"access_token":"other"}},"credential_pool":{"nous":[{"source":"device_code","access_token":"hermes-token","expires_at":"2026-08-07T13:00:00+00:00"}]}}"#,
        )
        .expect("nous login");
        assert_eq!(found.token.as_str(), "hermes-token");
        assert_eq!(found.expires_at_ms, Some(1_786_107_600_000));
        for refused in [
            r#"{"providers":{"nous":{"access_token":"t","portal_base_url":"http://localhost:3000"}}}"#,
            r#"{"providers":{"openai":{"access_token":"t"}}}"#,
            r#"{"providers":{"nous":{"access_token":""}}}"#,
            r#"{"providers":{"nous":{"access_token":12}}}"#,
            r#"{"providers":"nous"}"#,
            "{not json",
            "[]",
        ] {
            assert!(login(DetectedProviderId::Hermes, refused).is_none(), "{refused}");
        }
    }

    #[test]
    fn command_code_reads_its_key_and_user() {
        let found = login(
            DetectedProviderId::Commandcode,
            r#"{"apiKey":"cc-key","userId":"user-1","userName":"someone","keyName":"laptop","authenticatedAt":"2026-08-01T00:00:00Z"}"#,
        )
        .expect("key");
        assert_eq!(found.token.as_str(), "cc-key");
        assert_eq!(found.account.as_deref(), Some("user-1"));
        assert_eq!(found.expires_at_ms, None);
        assert!(login(DetectedProviderId::Commandcode, r#"{"userId":"user-1"}"#).is_none());
    }

    #[test]
    fn copilot_does_not_need_a_name_to_read_a_single_login() {
        let dir = TempDir::new();
        let db = Connection::open(dir.path().join("auth.db")).unwrap();
        db.execute_batch("CREATE TABLE oauth_tokens(auth_authority TEXT, token_schema_version INTEGER, token BLOB);
            INSERT INTO oauth_tokens VALUES ('github.com',0,CAST('current' AS BLOB));").unwrap();
        let found = read(DetectedProviderId::Copilot, &dir.path().join("apps.json")).expect("one login");
        assert_eq!(found.token.as_str(), "current");
        assert!(found.account.is_none());
    }

    #[test]
    fn copilot_reads_only_the_github_com_copilot_app() {
        let found = login(
            DetectedProviderId::Copilot,
            r#"{"github.com:Iv1.b507a08c87ecfe98":{"user":"octo","oauth_token":"gho_copilot","githubAppId":"Iv1.b507a08c87ecfe98"},"ghe.example.com:Iv1.b507a08c87ecfe98":{"user":"other","oauth_token":"enterprise"}}"#,
        )
        .expect("github.com login");
        assert_eq!(found.token.as_str(), "gho_copilot");
        assert_eq!(found.account.as_deref(), Some("octo"));
        for refused in [
            r#"{"ghe.example.com:Iv1.b507a08c87ecfe98":{"user":"other","oauth_token":"enterprise"}}"#,
            r#"{"github.com:Iv1.other":{"user":"octo","oauth_token":"other-app"}}"#,
            r#"{"github.com:Iv1.b507a08c87ecfe98":{"user":"octo"}}"#,
            "[]",
        ] {
            assert!(login(DetectedProviderId::Copilot, refused).is_none(), "{refused}");
        }
    }

    #[test]
    fn amp_reads_the_public_server_key_and_never_a_multi_account_file() {
        let found = login(
            DetectedProviderId::Amp,
            r#"{"apiKey@https://ampcode.com/":"amp-key","apiKey@https://amp.example.com/":"self-hosted"}"#,
        )
        .expect("key");
        assert_eq!(found.token.as_str(), "amp-key");
        assert_eq!(found.account, None);
        for refused in [
            r#"{"apiKey@https://amp.example.com/":"self-hosted"}"#,
            r#"{"apiKey@https://ampcode.com/":"amp-key","apiKey@https://ampcode.com/#cli-account=user-2":"other"}"#,
            r#"{"apiKey@https://ampcode.com/":""}"#,
        ] {
            assert!(login(DetectedProviderId::Amp, refused).is_none(), "{refused}");
        }
    }

    #[test]
    fn crush_prefers_the_oauth_token_with_its_expiry_and_never_reads_a_variable() {
        let oauth = login(
            DetectedProviderId::Crush,
            r#"{"providers":{"hyper":{"api_key":"hyper-token","oauth":{"access_token":"hyper-token","refresh_token":"never-read","expires_in":3600,"expires_at":1786107600}},"openai":{"api_key":"other"}}}"#,
        )
        .expect("oauth");
        assert_eq!(oauth.token.as_str(), "hyper-token");
        assert_eq!(oauth.expires_at_ms, Some(1_786_107_600_000));
        let key = login(DetectedProviderId::Crush, r#"{"providers":{"hyper":{"api_key":"hyper-key"}}}"#)
            .expect("key");
        assert_eq!((key.token.as_str(), key.expires_at_ms), ("hyper-key", None));
        for refused in [
            r#"{"providers":{"hyper":{"api_key":"$HYPER_API_KEY"}}}"#,
            r#"{"providers":{"openai":{"api_key":"other"}}}"#,
            r#"{"providers":{"hyper":{"oauth":{"refresh_token":"x"},"api_key":"ignored-beside-oauth"}}}"#,
        ] {
            assert!(login(DetectedProviderId::Crush, refused).is_none(), "{refused}");
        }
    }

    fn kiro_database(path: &Path, token: Option<&str>, profile: Option<&str>) {
        let db = Connection::open(path).unwrap();
        db.execute_batch(
            "CREATE TABLE auth_kv(key TEXT PRIMARY KEY, value TEXT); \
             CREATE TABLE state(key TEXT PRIMARY KEY, value TEXT);",
        )
        .unwrap();
        if let Some(token) = token {
            db.execute("INSERT INTO auth_kv VALUES ('kirocli:odic:token', ?1)", [token]).unwrap();
        }
        if let Some(profile) = profile {
            db.execute("INSERT INTO state VALUES ('api.codewhisperer.profile', ?1)", [profile]).unwrap();
        }
    }

    #[test]
    fn kiro_rejects_a_second_login_even_if_the_second_value_is_oversize() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE auth_kv(key TEXT, value TEXT);
             CREATE TABLE state(key TEXT, value TEXT);
             INSERT INTO auth_kv VALUES ('kirocli:odic:token', '{\"access_token\":\"fixture\"}');
             INSERT INTO state VALUES ('api.codewhisperer.profile', '{\"arn\":\"fixture\"}');",
        ).unwrap();
        db.execute("INSERT INTO auth_kv VALUES ('kirocli:odic:token', zeroblob(?1))",
            [MAX_KIRO_VALUE_BYTES + 1]).unwrap();
        assert!(kiro_login(&db, || ()).is_none());
    }

    #[test]
    fn kiro_social_requires_its_own_profile() {
        let dir = TempDir::new();
        let path = dir.path().join("data.sqlite3");
        kiro_database(&path, None, Some(r#"{"arn":"unrelated"}"#));
        let db = Connection::open(&path).unwrap();
        db.execute("INSERT INTO auth_kv VALUES ('kirocli:social:token', ?1)", [r#"{"access_token":"social"}"#]).unwrap();
        assert!(read(DetectedProviderId::Kiro, &path).is_none());
        let arn = "arn:aws:codewhisperer:us-east-1:123456789012:profile/SOCIAL";
        let saved = serde_json::json!({"access_token":"social","profile_arn":arn});
        db.execute("UPDATE auth_kv SET value = ?1", [saved.to_string()]).unwrap();
        let found = read(DetectedProviderId::Kiro, &path).expect("social login");
        assert_eq!(found.provider_account_id.as_deref(), Some(arn));
        db.execute("INSERT INTO auth_kv VALUES ('kirocli:odic:token', 'broken')", []).unwrap();
        assert!(read(DetectedProviderId::Kiro, &path).is_none());
    }

    #[test]
    fn kiro_only_defaults_a_public_builder_profile() {
        for start in ["", "https://view.awsapps.com/start", "https://private.invalid/start", "///"] {
            let dir = TempDir::new();
            let path = dir.path().join("data.sqlite3");
            let saved = serde_json::json!({"access_token":"builder","start_url":start});
            kiro_database(&path, Some(&saved.to_string()), None);
            let found = read(DetectedProviderId::Kiro, &path);
            if start.contains("private") || start == "///" {
                assert!(found.is_none());
            } else {
                assert_eq!(found.expect("Builder ID").provider_account_id.as_deref(),
                    Some("arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX"));
            }
        }
    }

    #[test]
    fn kiro_reads_its_token_and_profile_read_only() {
        let dir = TempDir::new();
        let path = dir.path().join("data.sqlite3");
        let arn = "arn:aws:codewhisperer:us-east-1:123456789012:profile/PROFILE1";
        kiro_database(
            &path,
            Some(r#"{"access_token":"kiro-token","refresh_token":"never-read","expires_at":"2026-08-07T13:00:00Z","region":"us-east-1"}"#),
            Some(&format!(r#"{{"arn":"{arn}","profile_name":"Kiro"}}"#)),
        );
        let found = read(DetectedProviderId::Kiro, &path).expect("login");
        assert_eq!(found.token.as_str(), "kiro-token");
        assert_eq!(found.expires_at_ms, Some(1_786_107_600_000));
        assert_eq!(found.provider_account_id.as_deref(), Some(arn));
        assert_eq!(found.account, None);
        let missing = dir.path().join("no-profile.sqlite3");
        kiro_database(&missing, Some(r#"{"access_token":"kiro-token"}"#), None);
        assert!(read(DetectedProviderId::Kiro, &missing).is_some());
        let not_a_database = dir.path().join("plain.sqlite3");
        std::fs::write(&not_a_database, "not sqlite").unwrap();
        assert!(read(DetectedProviderId::Kiro, &not_a_database).is_none());
    }

    #[test]
    fn a_kiro_account_switch_between_the_two_reads_never_mixes_two_accounts() {
        /* The Kiro CLI signs another account in while the token was read and
        the profile was not yet: the read still yields one account's pair. */
        let dir = TempDir::new();
        let path = dir.path().join("data.sqlite3");
        let arn = |person: &str| format!("arn:aws:codewhisperer:us-east-1:123456789012:profile/{person}");
        let saved = |token: &str| format!(r#"{{"access_token":"{token}","expires_at":"2099-01-01T00:00:00Z"}}"#);
        let profile = |person: &str| format!(r#"{{"arn":"{}"}}"#, arn(person));
        kiro_database(&path, Some(saved("token-a").as_str()), Some(profile("A").as_str()));
        let writer = Connection::open(&path).unwrap();
        writer.query_row("PRAGMA journal_mode=WAL", [], |_| Ok(())).unwrap();
        let reader = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap();
        let found = kiro_login(&reader, || {
            writer
                .execute("UPDATE auth_kv SET value = ?1 WHERE key = 'kirocli:odic:token'", [saved("token-b")])
                .unwrap();
            writer
                .execute("UPDATE state SET value = ?1 WHERE key = 'api.codewhisperer.profile'", [profile("B")])
                .unwrap();
        })
        .expect("one account's login");
        assert_eq!(found.token.as_str(), "token-a");
        assert_eq!(found.provider_account_id.as_deref(), Some(arn("A").as_str()));
        drop(reader);
        /* The next read sees the switched account whole. */
        let switched = read(DetectedProviderId::Kiro, &path).expect("the new account");
        assert_eq!(switched.token.as_str(), "token-b");
        assert_eq!(switched.provider_account_id.as_deref(), Some(arn("B").as_str()));
    }

    #[test]
    fn a_missing_file_and_other_providers_read_nothing() {
        let dir = TempDir::new();
        for provider in DetectedProviderId::ALL {
            assert!(read(provider, &dir.path().join("absent.json")).is_none());
        }
        assert!(login(DetectedProviderId::Opencode, r#"{"apiKey":"x"}"#).is_none());
    }
}
