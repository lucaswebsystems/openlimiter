use std::env;
use std::path::PathBuf;

/// Where OpenLimiter keeps its state, and how to read the snapshot cache.
///
/// Every surface sees the same view of both provider files and the Claude poll.
///
/// The path convention below mirrors `resolveStateDirectory` in
/// `packages/core/src/cache.ts`. If that ever changes, this changes with it.
#[cfg(test)]
use crate::cache_write::{AUTHORITATIVE_CACHE_FILE_NAME, CACHE_FILE_NAME, PROVIDER_CACHE_FILE_NAME};

/// The manual quota document, from `packages/connectors/src/manual.ts`.
pub(crate) const MANUAL_FILE_NAME: &str = "manual.json";

/// Stores can wake the view after a durable write without waiting for it
/// or holding an application handle. Multiple writes need just one wake.
#[derive(Default)]
pub(crate) struct ViewWake(std::sync::OnceLock<std::sync::mpsc::SyncSender<()>>);

impl ViewWake {
    pub(crate) fn listen(&self, sender: &std::sync::mpsc::SyncSender<()>) {
        let _ = self.0.set(sender.clone());
    }

    pub(crate) fn notify(&self) {
        if let Some(sender) = self.0.get() {
            let _ = sender.try_send(());
        }
    }
}

/// The direct Claude usage request's one store of truth, beside the cache.
pub(crate) const CLAUDE_POLL_FILE_NAME: &str = "claude-poll.json";

/// The request's switch, read fresh at every call: `Ok(None)` when no choice
/// was recorded, `Ok(Some(enabled))` for a version 1 document, and `Err` for
/// anything else, which every caller reads as off. TypeScript twin: cache.ts
/// readClaudePoll.
pub(crate) fn read_claude_poll(directory: Option<&std::path::Path>) -> Result<Option<bool>, ()> {
    #[derive(serde::Deserialize)]
    struct Document {
        version: u32,
        enabled: bool,
    }
    let path = directory.ok_or(())?.join(CLAUDE_POLL_FILE_NAME);
    match crate::fsx::bounded_read_result(&path, crate::fsx::MAX_STATE_FILE_BYTES) {
        Err(crate::fsx::ReadFailure::Missing) => Ok(None),
        Err(_) => Err(()),
        Ok(text) => match serde_json::from_str::<Document>(&text) {
            Ok(document) if document.version == 1 => Ok(Some(document.enabled)),
            _ => Err(()),
        },
    }
}

#[cfg(not(test))]
pub(crate) fn home() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

#[cfg(test)]
pub(crate) fn home() -> Option<PathBuf> {
    state_directory()
}

pub(crate) fn non_empty(name: &str) -> Option<PathBuf> {
    match env::var_os(name) {
        Some(value) if !value.is_empty() => Some(PathBuf::from(value)),
        _ => None,
    }
}

// The state directory for this operating system.
#[cfg(test)]
thread_local! {
    // Every test thread gets an owned root even when a legacy test forgot injection.
    static TEST_ROOT: crate::test_support::TempDir = crate::test_support::TempDir::new();
}

#[cfg(test)]
pub fn state_directory() -> Option<PathBuf> {
    Some(TEST_ROOT.with(|root| root.path().to_path_buf()))
}

#[cfg(not(test))]
pub fn state_directory() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        let base = non_empty("LOCALAPPDATA").or_else(home)?;
        return Some(base.join("openlimiter"));
    }
    if cfg!(target_os = "macos") {
        return Some(
            home()?
                .join("Library")
                .join("Application Support")
                .join("openlimiter"),
        );
    }
    let base = non_empty("XDG_STATE_HOME")
        .or_else(|| home().map(|path| path.join(".local").join("state")))?;
    Some(base.join("openlimiter"))
}

/// Whether a row may reach a surface, by provenance and never by the file it
/// sits in. With the Claude request on, a Claude row counts only when the
/// request read it, plus the ACQUISITION row that carries the request's
/// availability; with it off, every Claude row except the request's counts,
/// with no weekly. Other providers always count. TypeScript twin: cache.ts
/// claudeRowCounts; both prove claude-poll-vectors.json `source`.
pub(crate) fn claude_row_counts(row: &crate::native_snapshot::Snapshot, poll_on: bool) -> bool {
    if row.provider != "CLAUDE" {
        return true;
    }
    if row.meter == "ACQUISITION" {
        return poll_on;
    }
    let remote = row
        .provenance
        .as_ref()
        .and_then(|value| value.get("sourceKind"))
        .and_then(serde_json::Value::as_str)
        == Some("remote_api");
    if poll_on {
        remote
    } else {
        !remote && !row.meter.starts_with("SEVEN_DAY")
    }
}

/// Absence is ordinary. A failed part stays visible as a warning if another
/// part still has readings, and rejects the read if there is nothing to show.
pub fn read_cache_document() -> Result<Option<String>, String> {
    read_cache_at(&state_directory().ok_or("cache_unreadable")?)
}

pub(crate) fn read_cache_at(directory: &std::path::Path) -> Result<Option<String>, String> {
    use serde_json::Value;
    let crate::cache_write::SharedCache { main, authoritative, failure } =
        crate::cache_write::read_shared_cache(directory);
    if main.is_none() && authoritative.is_none() {
        return failure.map_or(Ok(None), |reason| Err(reason.into()));
    }
    let poll_on = read_claude_poll(Some(directory)) == Ok(Some(true));
    let mut document = match &main {
        Some(text) => serde_json::from_str::<Value>(text).map_err(|_| "cache_invalid")?,
        None => serde_json::json!({"version": 3, "snapshots": []}),
    };
    let original = document.clone();
    document.as_object_mut().ok_or("cache_invalid")?.remove("cacheError");
    let normalized = |value: &Value| {
        serde_json::from_value::<crate::native_snapshot::Snapshot>(value.clone())
            .ok()
            .and_then(crate::native_snapshot::normalize_snapshot)
    };
    let Some(target) = document.get_mut("snapshots").and_then(Value::as_array_mut) else {
        return Err("cache_invalid".into());
    };
    // A row that fails validation is left for the surface reader to drop.
    target.retain(|value| normalized(value).is_none_or(|row| claude_row_counts(&row, poll_on)));
    let source = authoritative
        .and_then(|value| value.get("snapshots").and_then(Value::as_array).cloned())
        .unwrap_or_default();
    let identity = |value: &Value| {
        ["provider", "meter", "accountId"].map(|key| value.get(key).and_then(Value::as_str).map(str::to_owned))
    };
    let observed = |value: &Value| {
        value
            .get("observedAt")
            .and_then(Value::as_str)
            .and_then(crate::native_snapshot::epoch_ms_from_rfc3339)
            .unwrap_or(0)
    };
    for row in source {
        if !normalized(&row).is_some_and(|snapshot| claude_row_counts(&snapshot, poll_on)) {
            continue;
        }
        // Newest observation wins, a tie going to the authoritative row.
        match target.iter_mut().find(|candidate| identity(candidate) == identity(&row)) {
            Some(existing) if observed(&row) >= observed(existing) => *existing = row,
            Some(_) => {}
            None => target.push(row),
        }
    }
    let removed = crate::cache_write::removed_accounts(directory).map_err(|_| "cache_unreadable")?;
    target.retain(|row| crate::cache_write::keep_row(&removed, row));
    if let Some(entries) = document.get_mut("suppressions").and_then(Value::as_array_mut) {
        entries.retain(|entry| entry.get("provider").and_then(Value::as_str) != Some("CLAUDE"));
    }
    if let Some(reason) = failure {
        if document["snapshots"].as_array().is_none_or(Vec::is_empty) {
            return Err(reason.into());
        }
        document["cacheError"] = Value::from(reason);
    }
    if main.is_some() && document == original {
        return Ok(main);
    }
    serde_json::to_string(&document).map(Some).map_err(|_| "cache_invalid".into())
}

/// Read the manual quota document as text, or nothing at all.
///
/// Only the open file can tell the parser when the person edited it.
pub(crate) fn read_manual(directory: &std::path::Path) -> Option<String> {
    let file = directory.join(MANUAL_FILE_NAME);
    let (text, metadata) = crate::fsx::bounded_read_with_metadata(&file, 65_536).ok()?;
    let Ok(mut document) = serde_json::from_str::<serde_json::Value>(&text) else {
        return Some(text);
    };
    let modified = metadata.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    let at = crate::native_time::iso_from_epoch_ms(modified.as_millis().try_into().ok()?)?;
    document.as_object_mut()?.insert("observedAt".into(), at.into());
    Some(document.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn purge_refuses_each_unreadable_part_and_preserves_the_other_files() {
        use crate::cache_write::*;
        for name in [CACHE_FILE_NAME, PROVIDER_CACHE_FILE_NAME, AUTHORITATIVE_CACHE_FILE_NAME] {
            let dir = crate::test_support::TempDir::new();
            let writer = CacheWriter::at(Some(dir.path().into()));
            let file = dir.path().join(name);
            std::fs::create_dir(&file).unwrap();
            assert_eq!(crate::native_snapshot::purge_connection_rows(&writer, "GROK", "a"),
                Err(CacheWriteError::Io), "{name}");
            assert!(!dir.path().join(CACHE_LOCK_NAME).exists());
            std::fs::remove_dir(&file).unwrap();
            std::fs::write(&file, "{").unwrap();
            assert_eq!(crate::native_snapshot::purge_connection_rows(&writer, "GROK", "a"),
                Err(CacheWriteError::NotJson), "{name}");
            assert_eq!(std::fs::read_to_string(file).unwrap(), "{");
        }
    }

    const DOCUMENT: &str = r#"{"version":2,"snapshots":[]}"#;

    #[test]
    fn every_new_tool_survives_a_legacy_cache_replacement() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/core/fixtures/cache-providers.json"
        )).unwrap();
        let root = super::state_directory().unwrap();
        let writer = crate::cache_write::CacheWriter::at_state_directory();
        let mut rows = Vec::new();
        for &code in crate::native_snapshot::PROVIDER_CODES {
            if crate::cache_write::legacy(code) {
                continue;
            }
            let mut row = fixture["row"].clone();
            row["provider"] = serde_json::json!(code);
            rows.push(row);
        }
        assert_eq!(rows.len(), 9);
        let session = writer.begin().unwrap();
        let document = serde_json::json!({"version":3, "snapshots":rows});
        writer.commit(&document.to_string(), session.generation).unwrap();
        let extra = root.join(super::PROVIDER_CACHE_FILE_NAME);
        let before = std::fs::read(&extra).unwrap();
        std::fs::write(root.join(super::CACHE_FILE_NAME), DOCUMENT).unwrap();
        let text = super::read_cache_document().unwrap().unwrap();
        assert_eq!(crate::native_snapshot::display_snapshots(Some(&text)).len(), 9);
        assert_eq!(std::fs::read(extra).unwrap(), before);
    }

    #[test]
    fn provider_cache_keeps_unknown_rows_and_suppressions_private() {
        use crate::native_snapshot::{display_snapshots, prune_cache, purge_connection_rows};
        use serde_json::{json, Value};
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../packages/core/fixtures/cache-providers.json"
        )).unwrap();
        let directory = super::state_directory().unwrap();
        assert_eq!(fixture["legacy"], json!(crate::cache_write::LEGACY_PROVIDER_CODES));
        assert_eq!(fixture["extra"], super::PROVIDER_CACHE_FILE_NAME);
        let writer = crate::cache_write::CacheWriter::at_state_directory();
        let main = directory.join(super::CACHE_FILE_NAME);
        let extra = directory.join(fixture["extra"].as_str().unwrap());
        let row = &fixture["row"];
        let opaque = &fixture["opaque"];
        let hidden = &fixture["hidden"];
        let mut legacy = row.clone();
        legacy["provider"] = json!("CODEX");
        let document = json!({
            "version": 3, "snapshots": [legacy, row, opaque], "suppressions": [hidden]
        });
        let session = writer.begin().unwrap();
        writer.commit(&document.to_string(), session.generation).unwrap();
        let read = |file: &std::path::Path| -> Value {
            serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
        };
        assert_eq!(read(&main)["snapshots"].as_array().unwrap().len(), 1);
        assert_eq!(read(&extra)["suppressions"], json!([hidden]));
        // A stop after the first replacement leaves the old main document in place.
        std::fs::write(&main, document.to_string()).unwrap();
        let retry = writer.begin().unwrap();
        writer.commit(&retry.text.unwrap(), retry.generation).unwrap();
        assert_eq!(read(&extra)["suppressions"], json!([hidden]));
        assert_eq!(read(&extra)["snapshots"].as_array().unwrap().len(), 2);
        let text = super::read_cache_document().unwrap().unwrap();
        assert!(!text.contains("FUTURE_CLI"));
        assert!(display_snapshots(Some(&text)).iter().any(|s| s.provider == "CODEX"));
        assert_eq!(purge_connection_rows(&writer, "HERMES", "a").unwrap(), 1);
        assert_eq!(read(&extra)["snapshots"], json!([opaque]));
        let at = crate::native_time::epoch_ms_from_rfc3339(row["observedAt"].as_str().unwrap()).unwrap();
        writer.record_availability("CODEX", Some("a"), "access_denied", None, at).unwrap();
        assert_eq!(read(&extra)["snapshots"], json!([opaque]));
        std::fs::write(&main, "{").unwrap();
        assert_eq!(super::read_cache_document().unwrap_err(), "cache_invalid");
        assert_eq!(prune_cache(&writer, at + 8 * 86400000, &Default::default()).unwrap(), 1);
        assert_eq!(read(&extra)["snapshots"], json!([]));
        assert_eq!(read(&extra)["suppressions"], json!([hidden]));
        // A torn document holds nothing worth keeping, so the next writer repairs it.
        assert_eq!(read(&main)["snapshots"], json!([]));
    }

    #[test]
    fn provider_cache_manual_time_comes_from_the_open_document() {
        let path = super::state_directory().unwrap().join(super::MANUAL_FILE_NAME);
        std::fs::write(&path, r#"{"version":1,"meters":[]}"#).unwrap();
        let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        let edit = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_767_225_600);
        file.set_modified(edit).unwrap();
        let document: serde_json::Value = serde_json::from_str(
            &super::read_manual(&super::state_directory().unwrap()).unwrap()
        ).unwrap();
        assert_eq!(document["observedAt"], "2026-01-01T00:00:00.000Z");
    }

    #[test]
    fn provider_cache_failure_leaves_the_other_file_usable() {
        use crate::native_snapshot::display_snapshots;
        let directory = super::state_directory().unwrap();
        let writer = crate::cache_write::CacheWriter::at_state_directory();
        let extra = directory.join(super::PROVIDER_CACHE_FILE_NAME);
        let main = directory.join(super::CACHE_FILE_NAME);
        let now = 1_767_225_600_000;
        std::fs::write(&extra, "{").unwrap();
        writer.record_availability("CODEX", None, "access_denied", None, now).unwrap();
        assert_eq!(display_snapshots(super::read_cache_document().unwrap().as_deref()).len(), 1);
        assert!(!extra.exists(), "a torn second file with nothing to hold is removed");
        std::fs::create_dir(&extra).unwrap();
        let unchanged = std::fs::read(&main).unwrap();
        let session = writer.begin().unwrap();
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/core/fixtures/cache-providers.json"
        )).unwrap();
        let document = serde_json::json!({"version": 3, "snapshots": [fixture["row"]]});
        assert!(writer.commit(&document.to_string(), session.generation).is_err());
        assert_eq!(std::fs::read(&main).unwrap(), unchanged);
        assert_eq!(display_snapshots(super::read_cache_document().unwrap().as_deref()).len(), 1);
    }

    #[test]
    fn one_good_file_cannot_mask_an_invalid_or_unreadable_cache_part() {
        let dir = super::state_directory().unwrap();
        for file in [super::PROVIDER_CACHE_FILE_NAME, super::AUTHORITATIVE_CACHE_FILE_NAME, super::CACHE_FILE_NAME] {
            let other = if file == super::CACHE_FILE_NAME { super::PROVIDER_CACHE_FILE_NAME } else { super::CACHE_FILE_NAME };
            std::fs::write(dir.join(other), DOCUMENT).unwrap();
            let path = dir.join(file);
            for broken in ["{", "{}", r#"{"version":99,"snapshots":[]}"#] {
                std::fs::write(&path, broken).unwrap();
                assert_eq!(super::read_cache_document().unwrap_err(), "cache_invalid", "{file}");
            }
            std::fs::remove_file(&path).unwrap();
            std::fs::create_dir(&path).unwrap();
            assert_eq!(super::read_cache_document().unwrap_err(), "cache_unreadable", "{file}");
            std::fs::remove_dir(&path).unwrap();
            std::fs::remove_file(dir.join(other)).unwrap();
            assert_eq!(super::read_cache_document(), Ok(None));
        }
    }

    #[test]
    fn an_absent_cache_reads_as_empty_and_an_unusable_one_as_an_error() {
        let cache = super::state_directory().unwrap().join(super::CACHE_FILE_NAME);
        assert_eq!(super::read_cache_document(), Ok(None), "nothing written yet");
        std::fs::write(&cache, DOCUMENT).unwrap();
        assert_eq!(super::read_cache_document(), Ok(Some(DOCUMENT.to_string())));
        // Caught half written: there, but not a document.
        std::fs::write(&cache, &DOCUMENT[..12]).unwrap();
        assert!(super::read_cache_document().is_err());
        // Something that is not a file where the cache belongs.
        std::fs::remove_file(&cache).unwrap();
        std::fs::create_dir(&cache).unwrap();
        assert!(super::read_cache_document().is_err());
        std::fs::remove_dir(&cache).unwrap();
        assert_eq!(super::read_cache_document(), Ok(None));
    }

    /// What a reader meets while another process replaces the cache on
    /// Windows: the file is there and opening it is a sharing violation.
    #[cfg(windows)]
    #[test]
    fn a_cache_another_process_holds_is_an_error_until_it_lets_go() {
        use std::os::windows::fs::OpenOptionsExt;
        let cache = super::state_directory().unwrap().join(super::CACHE_FILE_NAME);
        std::fs::write(&cache, DOCUMENT).unwrap();
        let held = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&cache)
            .unwrap();
        assert!(super::read_cache_document().is_err());
        drop(held);
        assert_eq!(super::read_cache_document(), Ok(Some(DOCUMENT.to_string())));
        std::fs::remove_file(&cache).unwrap();
    }

    /// One row of the shared Claude vectors (claude-poll-vectors.json), the
    /// section's row defaults filled in. TypeScript twin: cache.test.ts expand.
    fn vector_row(
        defaults: &serde_json::Map<String, serde_json::Value>,
        row: &serde_json::Value,
    ) -> serde_json::Value {
        let mut spec = defaults.clone();
        spec.extend(row.as_object().expect("row").clone());
        let meter = spec["meter"].as_str().expect("meter").to_string();
        let observed = spec["observedAt"].as_str().expect("observed").to_string();
        let observed_ms = crate::native_time::epoch_ms_from_rfc3339(&observed).expect("instant");
        let acquisition = meter == "ACQUISITION";
        let kind = spec["sourceKind"].as_str().map(str::to_string);
        let mut value = serde_json::json!({
            "provider": spec["provider"], "meter": meter, "value": spec["value"], "unit": "PERCENT",
            "window": if acquisition { serde_json::json!({"kind": "unknown"}) } else {
                serde_json::json!({"kind": "rolling", "durationSeconds": if meter.starts_with("SEVEN_DAY") { 604_800 } else { 18_000 }})
            },
            "resetAt": if acquisition { serde_json::Value::Null } else { spec["resetAt"].clone() },
            "source": match kind.as_deref() { Some("remote_api") => "internal_payload", Some("manual_document") => "manual_entry", _ => "native_payload" },
            "precision": "exact", "observedAt": observed,
            "expiresAt": crate::native_time::iso_from_epoch_ms(observed_ms + 465_000).expect("instant"),
            "labels": {"credentialOrigin": "official-local-tool", "dataInterfaceStatus": "internal-endpoint", "automationRisk": "high", "verification": "UNVERIFIED"},
        });
        if let Some(account) = spec["accountId"].as_str() {
            value["accountId"] = serde_json::json!(account);
        }
        if let Some(kind) = kind {
            let via = match kind.as_str() {
                "statusline_payload" => "claude_code_statusline",
                "remote_api" => "remote_http",
                "manual_document" => "manual_json",
                _ => "ingest_command",
            };
            value["provenance"] = serde_json::json!({"sourceKind": kind, "observedVia": via});
        }
        if acquisition {
            value["kind"] = serde_json::json!("runtime_info");
        }
        for field in ["availability", "retryAt", "writer"] {
            if let Some(text) = spec.get(field).and_then(serde_json::Value::as_str) {
                value[field] = serde_json::json!(text);
            }
        }
        value
    }

    /// 2.1.7: one source per Claude bar, chosen by the switch and each row's
    /// provenance, never by the file a row sits in. TypeScript twin:
    /// cache.test.ts, "shared Claude source vectors"; both read the same cases.
    #[test]
    fn every_shared_claude_source_vector() {
        use serde_json::{json, Value};
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../packages/core/src/contracts/claude-poll-vectors.json"
        ))
        .expect("vectors");
        let source = &contract["source"];
        let defaults = source["rowDefaults"].as_object().expect("defaults").clone();
        let expand = |row: &Value| vector_row(&defaults, row);
        let key = |row: &Value| format!("{} {} {}", row["provider"].as_str().unwrap_or(""), row["meter"].as_str().unwrap_or(""), row["value"].as_f64().unwrap_or(-1.0));
        let directory = super::state_directory().unwrap();
        for case in source["cases"].as_array().expect("cases") {
            let id = case["id"].as_str().expect("id");
            let rows = case["rows"].as_array().expect("rows");
            let stored = |store: &str| rows.iter().filter(|row| row["store"] == store).map(&expand).collect::<Vec<_>>();
            for name in [super::CACHE_FILE_NAME, super::AUTHORITATIVE_CACHE_FILE_NAME, "claude-poll.json"] {
                let _ = std::fs::remove_file(directory.join(name));
            }
            if !stored("main").is_empty() || case.get("suppressions").is_some() {
                let mut document = json!({"version": 3, "snapshots": stored("main")});
                if let Some(suppressions) = case["suppressions"].as_array() {
                    document["suppressions"] = Value::Array(suppressions.iter().map(|entry| {
                        let mut entry = entry.clone();
                        entry["reason"] = json!("drift");
                        entry
                    }).collect());
                }
                std::fs::write(directory.join(super::CACHE_FILE_NAME), document.to_string()).unwrap();
            }
            if !stored("authoritative").is_empty() {
                std::fs::write(
                    directory.join(super::AUTHORITATIVE_CACHE_FILE_NAME),
                    json!({"version": 3, "snapshots": stored("authoritative")}).to_string(),
                )
                .unwrap();
            }
            let switch = match case["switch"].as_str().expect("switch") {
                "on" => Some(r#"{"version":1,"enabled":true}"#),
                "off" => Some(r#"{"version":1,"enabled":false}"#),
                "invalid" => Some(r#"{"version":2,"enabled":true}"#),
                _ => None,
            };
            if let Some(text) = switch {
                std::fs::write(directory.join("claude-poll.json"), text).unwrap();
            }
            let shown = crate::native_snapshot::display_snapshots(super::read_cache_document().unwrap().as_deref());
            let mut shown = shown
                .iter()
                .map(|row| serde_json::to_value(row).expect("row"))
                .map(|row| key(&row))
                .collect::<Vec<_>>();
            shown.sort();
            let visible = case["visible"].as_array().expect("visible");
            let mut expected = rows
                .iter()
                .filter(|row| visible.contains(&row["ref"]))
                .map(|row| key(&expand(row)))
                .collect::<Vec<_>>();
            expected.sort();
            assert_eq!(shown, expected, "{id}");
        }
        for name in [super::CACHE_FILE_NAME, super::AUTHORITATIVE_CACHE_FILE_NAME, "claude-poll.json"] {
            let _ = std::fs::remove_file(directory.join(name));
        }
    }

    /// Astra fix round, finding 2: committing a poll read keeps every row
    /// another source wrote, a status line payload that arrived while the read
    /// was in flight included, and clears only the account's flag recorded no
    /// later than the read. TypeScript twin: cache.test.ts, "committing a poll
    /// read"; both read the same cases.
    #[test]
    fn every_shared_claude_poll_commit_vector() {
        use serde_json::{json, Value};
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../packages/core/src/contracts/claude-poll-vectors.json"
        ))
        .expect("vectors");
        let defaults = contract["source"]["rowDefaults"].as_object().expect("defaults").clone();
        let commit = &contract["commit"];
        let observed = commit["observedAt"].as_str().expect("observed");
        let account = defaults["accountId"].as_str().expect("account").to_string();
        let identity = |row: &Value| {
            format!(
                "{} {} {} {}",
                row["provider"].as_str().unwrap_or(""),
                row["meter"].as_str().unwrap_or(""),
                row["accountId"].as_str().unwrap_or(""),
                row["value"].as_f64().unwrap_or(-1.0)
            )
        };
        for case in commit["cases"].as_array().expect("cases") {
            let id = case["id"].as_str().expect("id");
            let directory = crate::test_support::TempDir::new();
            let main = case["main"].as_array().expect("main");
            std::fs::write(
                directory.path().join(super::CACHE_FILE_NAME),
                json!({"version": 3, "snapshots": main.iter().map(|row| vector_row(&defaults, row)).collect::<Vec<_>>()}).to_string(),
            )
            .unwrap();
            let poll = commit["poll"]
                .as_array()
                .expect("poll")
                .iter()
                .map(|row| {
                    let mut row = row.clone();
                    row["observedAt"] = json!(observed);
                    serde_json::from_value(vector_row(&defaults, &row)).expect("snapshot")
                })
                .collect::<Vec<crate::native_snapshot::Snapshot>>();
            let writer = crate::cache_write::CacheWriter::at(Some(directory.path().to_path_buf()));
            crate::native_snapshot::write_report_with(
                &writer,
                "CLAUDE",
                Some(&account),
                crate::native_snapshot::CacheReport::Success(poll),
                true,
            )
            .expect(id);
            let text = std::fs::read_to_string(directory.path().join(super::CACHE_FILE_NAME)).expect("main");
            let document: Value = serde_json::from_str(&text).expect("document");
            let left = document["snapshots"].as_array().expect("rows").iter().map(identity).collect::<Vec<_>>();
            let named = |refs: &Value| {
                main.iter()
                    .filter(|row| refs.as_array().expect("refs").contains(&row["ref"]))
                    .map(|row| identity(&vector_row(&defaults, row)))
                    .collect::<Vec<_>>()
            };
            for kept in named(&case["kept"]) {
                assert!(left.contains(&kept), "{id}: {kept} stays, left {left:?}");
            }
            for gone in named(&case["gone"]) {
                assert!(!left.contains(&gone), "{id}: {gone} leaves, left {left:?}");
            }
        }
    }

    #[test]
    fn real_state_directory_is_never_resolved_by_tests() {
        let state = super::state_directory().unwrap();
        assert!(state
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("openlimiter-desktop-test-"));
        let account = state.join("accounts/codex/guardfixture");
        assert!(account.starts_with(&state));
        assert_eq!(std::fs::read_dir(&state).unwrap().count(), 0);
        assert_ne!(
            Some(state),
            super::home().map(|home| home.join(".local/state/openlimiter"))
        );
    }
}
