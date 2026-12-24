use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};
use uuid::Uuid;

const CONFIG_FILE_NAME: &str = "openlimiter-config.json";
const LOCK_DIR_NAME: &str = "openlimiter.lock";
const MAX_LOCK_AGE: Duration = Duration::from_secs(60);

fn config_path(directory: &Path) -> PathBuf { directory.join(CONFIG_FILE_NAME) }
fn lock_path(directory: &Path) -> PathBuf { directory.join(LOCK_DIR_NAME) }

fn skeleton() -> Value {
    serde_json::json!({
        "version": 1,
        "connectors": [],
        "statusline": { "order": [], "meters": "worst", "width": 140, "rows": 1, "bars": true, "color": "auto", "style": "bar", "captions": "short", "show": [], "hosts": {} },
        "providers": { "claude": { "poll": false, "recorded": false } }
    })
}

fn canonical(value: &Value) -> Value {
    match value {
        Value::Object(object) => Value::Object(object.iter().map(|(key, value)| (key.clone(), canonical(value))).collect::<BTreeMap<_, _>>().into_iter().collect()),
        Value::Array(values) => Value::Array(values.iter().map(canonical).collect()),
        value => value.clone(),
    }
}

fn canonical_json(value: &Value) -> Result<String, String> {
    serde_json::to_string(&canonical(value)).map_err(|_| "config_write_failed".to_string())
}

fn private_directory(directory: &Path) -> Result<(), String> {
    crate::fsx::ensure_private_dir(directory).map_err(|_| "config_write_failed".to_string())
}

fn read_document(directory: &Path) -> Result<Value, String> {
    let path = config_path(directory);
    match crate::fsx::bounded_read_result(&path, crate::fsx::MAX_STATE_FILE_BYTES) {
        Err(crate::fsx::ReadFailure::Missing) => Ok(skeleton()),
        Err(_) => Err("config_refused".to_string()),
        Ok(text) => {
            let value: Value = serde_json::from_str(&text).map_err(|_| "config_refused".to_string())?;
            if value.get("version") != Some(&Value::from(1)) || !value.is_object() {
                return Err("config_refused".to_string());
            }
            Ok(value)
        }
    }
}

fn owner_stamp(token: &str) -> Value {
    let started_at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    serde_json::json!({ "pid": std::process::id(), "startedAt": started_at, "token": token })
}

/// Another writer can make its lock after `now` was read here. A time a moment
/// ahead is a new lock, never an abandoned one.
fn past_lock_age(modified: SystemTime, now: SystemTime) -> bool {
    now.duration_since(modified).unwrap_or_else(|ahead| ahead.duration()) > MAX_LOCK_AGE
}

fn stale_lock(path: &Path) -> bool {
    let owner = read_owner(path);
    let now = SystemTime::now();
    let stale_by_age = owner
        .as_ref()
        .map(|(_, started, _)| {
            let current = now.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
            current.saturating_sub(*started) >= MAX_LOCK_AGE.as_millis() as u64
        })
        .unwrap_or_else(|| {
            fs::metadata(path)
                .and_then(|metadata| metadata.modified())
                .is_ok_and(|modified| past_lock_age(modified, now))
        });
    stale_by_age || owner.as_ref().map(|(pid, _, _)| !pid_alive(*pid)).unwrap_or(false)
}

fn read_owner(path: &Path) -> Option<(u64, u64, String)> {
    fs::read_to_string(path.join("owner.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| Some((
            value.get("pid").and_then(Value::as_u64)?,
            value.get("startedAt").or_else(|| value.get("started_at")).and_then(Value::as_u64)?,
            value.get("token").and_then(Value::as_str)?.to_string(),
        )))
}

fn pid_alive(pid: u64) -> bool {
    if pid == 0 { return false; }
    #[cfg(unix)]
    {
        let Ok(pid) = libc::pid_t::try_from(pid) else { return true };
        let result = unsafe { libc::kill(pid, 0) };
        return result == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH);
    }
    #[cfg(windows)]
    {
        // A failed query cannot prove the owner exited. The native probe also
        // keeps a stalled tasklist process from blocking the lock deadline.
        use crate::activity::process::{probe, Probe};
        return !matches!(probe(pid), Probe::Missing);
    }
    #[allow(unreachable_code)]
    true
}

pub(crate) struct ConfigLock { path: PathBuf, token: String }

impl ConfigLock {
    /// Whether the lock still names this holder. One held past MAX_LOCK_AGE
    /// is reclaimed even from a live owner.
    pub(crate) fn owned(&self) -> bool {
        read_owner(&self.path).is_some_and(|(_, _, token)| token == self.token)
    }
}

impl Drop for ConfigLock {
    fn drop(&mut self) {
        release(&self.path, &self.token);
    }
}

/// Nobody reclaims a young lock from a live owner, so it is deleted in place.
/// Moving it aside first would fail on Windows for as long as a waiter or a
/// virus scanner has the stamp open, and leave the lock behind.
/// TypeScript twin: cache.ts releaseLock.
pub(crate) fn release(path: &Path, token: &str) {
    let Some((_, started, observed)) = read_owner(path) else { return };
    if observed != token { return; }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    if now.saturating_sub(started) >= MAX_LOCK_AGE.as_millis() as u64 / 2 {
        reclaim(path, Some(token));
        return;
    }
    for attempt in 0..10 {
        match fs::remove_dir_all(path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => thread::sleep(crate::fsx::backoff_delay(attempt)),
            _ => return,
        }
    }
}

/// A second reclaimer may already have taken the lock. Only remove the
/// directory we observed. Give a displaced owner its name back if still free.
pub(crate) fn reclaim(path: &Path, observed_token: Option<&str>) -> bool {
    let displaced = path.with_file_name(format!("{LOCK_DIR_NAME}.reclaim.{}", Uuid::new_v4()));
    if crate::fsx::rename_with_retry(path, &displaced, &|| true).is_err() { return false; }
    let same = match observed_token {
        Some(token) => read_owner(&displaced).is_some_and(|(_, _, observed)| observed == token),
        None => fs::symlink_metadata(displaced.join("owner.json"))
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound),
    };
    if same {
        let _ = fs::remove_dir_all(displaced);
    } else if fs::symlink_metadata(path).is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound) {
        let _ = fs::rename(displaced, path);
    }
    same
}

fn lock(directory: &Path) -> Result<ConfigLock, String> {
    lock_until(directory, Instant::now() + MAX_LOCK_AGE * 2)
}

fn lock_until(directory: &Path, deadline: Instant) -> Result<ConfigLock, String> {
    private_directory(directory)?;
    let path = lock_path(directory);
    crate::fsx::reject_symlink(&path).map_err(|_| "config_refused".to_string())?;
    let token = Uuid::new_v4().to_string();
    while Instant::now() < deadline {
        match fs::create_dir(&path) {
            Ok(()) => {
                let stamp = canonical_json(&owner_stamp(&token))?;
                if crate::fsx::atomic_write(&path.join("owner.json"), &stamp).is_err() {
                    let _ = fs::remove_dir(&path);
                    return Err("config_write_failed".to_string());
                }
                return Ok(ConfigLock { path, token });
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let observed_owner = read_owner(&path);
                if stale_lock(&path) {
                    reclaim(&path, observed_owner.as_ref().map(|(_, _, token)| token.as_str()));
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return Err("config_write_failed".to_string()),
        }
    }
    Err("config_write_failed".to_string())
}

fn write_document(directory: &Path, value: &Value, held: &ConfigLock) -> Result<(), String> {
    crate::fsx::atomic_write_guarded(&config_path(directory), &canonical_json(value)?, &|| held.owned()).map_err(|_| "config_write_failed".to_string())
}

pub fn write_captions(directory: &Path, captions: &str) -> Result<(), String> {
    if captions != "short" && captions != "tagged" { return Err("invalid_input".to_string()); }
    let held = lock(directory)?;
    let mut document = read_document(directory)?;
    let object = document.as_object_mut().ok_or_else(|| "config_refused".to_string())?;
    let statusline = object.entry("statusline").or_insert_with(|| Value::Object(Map::new()));
    let statusline = statusline.as_object_mut().ok_or_else(|| "config_refused".to_string())?;
    statusline.insert("captions".to_string(), Value::String(captions.to_string()));
    write_document(directory, &document, &held)
}

/// Run `action` holding the state lock every OpenLimiter writer shares, the
/// command line tool's included. It is handed the lock, to check before a
/// write that the lock is still its own.
pub(crate) fn with_lock<R>(directory: &Path, action: impl FnOnce(&ConfigLock) -> R) -> Result<R, String> {
    let held = lock(directory)?;
    Ok(action(&held))
}

/// Mirror the Claude request switch into the legacy `providers.claude` keys a
/// 2.1.5 runtime reads, leaving the rest of the document as it is. No
/// document is left alone: it already reads as no choice, which a 2.1.5
/// runtime treats as off. The caller holds the lock. TypeScript twin:
/// config.ts setClaudePoll.
pub(crate) fn mirror_claude_poll(directory: &Path, enabled: bool, held: &ConfigLock) -> Result<(), String> {
    if matches!(
        crate::fsx::bounded_read_result(&config_path(directory), crate::fsx::MAX_STATE_FILE_BYTES),
        Err(crate::fsx::ReadFailure::Missing)
    ) {
        return Ok(());
    }
    let mut document = read_document(directory)?;
    let object = document.as_object_mut().ok_or_else(|| "config_refused".to_string())?;
    let providers = object.entry("providers").or_insert_with(|| Value::Object(Map::new()));
    let providers = providers.as_object_mut().ok_or_else(|| "config_refused".to_string())?;
    providers.insert("claude".to_string(), serde_json::json!({ "poll": enabled, "recorded": true }));
    write_document(directory, &document, held)
}

/// Whether the legacy keys record the Claude request on: `poll` true, and
/// `recorded` true or absent, since a 2.0.3 boolean predates the marker.
/// TypeScript twin: config.ts normalizeProviders.
pub(crate) fn legacy_claude_poll(directory: &Path) -> bool {
    let Ok(text) = crate::fsx::bounded_read_result(&config_path(directory), crate::fsx::MAX_STATE_FILE_BYTES) else {
        return false;
    };
    let Ok(document) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    let claude = &document["providers"]["claude"];
    document.get("version") == Some(&Value::from(1))
        && claude.get("poll") == Some(&Value::Bool(true))
        && claude.get("recorded").is_none_or(|marker| marker == &Value::Bool(true))
}

fn read_captions(directory: &Path) -> Result<String, String> {
    let document = read_document(directory)?;
    Ok(document.get("statusline").and_then(Value::as_object).and_then(|statusline| statusline.get("captions")).and_then(Value::as_str).filter(|value| *value == "short" || *value == "tagged").unwrap_or("short").to_string())
}

#[tauri::command]
pub fn terminal_captions() -> Result<Value, String> {
    let directory = crate::state::state_directory().ok_or_else(|| "config_refused".to_string())?;
    Ok(serde_json::json!({ "captions": read_captions(&directory)? }))
}

/// Terminal captions are free on every plan; write_captions refuses anything
/// but the two modes, so no entitlement is read here.
#[tauri::command(async)]
pub fn set_terminal_captions(captions: String) -> Result<Value, String> {
    let directory = crate::state::state_directory().ok_or_else(|| "config_refused".to_string())?;
    write_captions(&directory, &captions)?;
    Ok(serde_json::json!({ "captions": captions }))
}

#[tauri::command]
pub fn terminal_runtime_status() -> Result<Value, String> {
    let home = runtime_home().ok_or_else(|| "config_refused".to_string())?;
    terminal_runtime_status_in(&home, env!("CARGO_PKG_VERSION"))
}

/// The profile the terminal runtime is installed under: Node's home directory.
pub(crate) fn runtime_home() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        crate::state::non_empty("USERPROFILE").or_else(|| crate::state::non_empty("HOME"))
    } else { crate::state::home() }
}

/// Whether the pinned installer left a readable runtime stamp in this profile.
pub(crate) fn terminal_runtime_installed(home: &Path) -> bool {
    terminal_runtime_status_in(home, env!("CARGO_PKG_VERSION")).is_ok_and(|status| status["version"].is_string())
}

fn terminal_runtime_status_in(home: &Path, app_version: &str) -> Result<Value, String> {
    let stamp = home.join(".openlimiter").join("terminal-runtime").join(".openlimiter-runtime.json");
    let version = match crate::fsx::bounded_read_result(&stamp, crate::fsx::MAX_STATE_FILE_BYTES) {
        Err(crate::fsx::ReadFailure::Missing) => None,
        Err(_) => return Err("config_refused".to_string()),
        Ok(text) => {
            let value: Value = serde_json::from_str(&text).map_err(|_| "config_refused".to_string())?;
            value.get("version").and_then(Value::as_str).map(str::to_owned)
        }
    };
    Ok(serde_json::json!({ "version": version, "app_version": app_version }))
}

/// The terminal runtime's node only draws status lines (milliseconds) and
/// runs detached refreshes (a few minutes at the slowest), so one older than
/// this, with room to spare for a slow but healthy refresh, is stuck.
#[cfg(any(windows, test))]
const STUCK_RUNTIME_AGE: Duration = Duration::from_secs(15 * 60);

/// Whether a process is this profile's terminal runtime node and has outlived
/// any real work. Only the exact image path counts, so a reused pid, which
/// belongs to another image, never matches.
#[cfg(any(windows, test))]
fn stuck_runtime_node(image: &str, home: &Path, age: Duration) -> bool {
    let normal = |path: &str| path.strip_prefix(r"\\?\").unwrap_or(path).replace('/', r"\").to_lowercase();
    let runtime = home.join(".openlimiter").join("terminal-runtime").join("node.exe");
    age > STUCK_RUNTIME_AGE && normal(image) == normal(&runtime.to_string_lossy())
}

/// End stuck terminal runtime nodes at startup and every ten minutes.
#[cfg(windows)]
pub fn spawn_runtime_sweep() {
    thread::spawn(|| loop {
        let ended = end_stuck_runtime_nodes();
        if ended > 0 {
            eprintln!("OpenLimiter ended {ended} stuck terminal runtime processes");
        }
        thread::sleep(Duration::from_secs(10 * 60));
    });
}

/// Each process is judged and ended through the one handle that read its
/// image path and start time, so the process ended is the process judged.
#[cfg(windows)]
fn end_stuck_runtime_nodes() -> usize {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
                PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
            },
        },
    };
    let Some(home) = crate::state::non_empty("USERPROFILE") else { return 0 };
    let mut ended = 0;
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return 0;
        }
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut more = Process32FirstW(snapshot, &mut entry);
        while more != 0 {
            let name = &entry.szExeFile[..entry.szExeFile.iter().position(|&unit| unit == 0).unwrap_or(entry.szExeFile.len())];
            // Nothing but a node.exe is ever opened.
            let process = if String::from_utf16_lossy(name).eq_ignore_ascii_case("node.exe") {
                OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, 0, entry.th32ProcessID)
            } else {
                std::ptr::null_mut()
            };
            if !process.is_null() {
                let mut image = [0u16; 1024];
                let mut length = image.len() as u32;
                let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
                if QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, image.as_mut_ptr(), &mut length) != 0
                    && GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) != 0
                {
                    let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
                    let started_ms = (ticks / 10_000).saturating_sub(11_644_473_600_000);
                    let age = Duration::from_millis(crate::connections::now_epoch_ms().saturating_sub(started_ms));
                    let image = String::from_utf16_lossy(&image[..length as usize]);
                    if stuck_runtime_node(&image, &home, age) && TerminateProcess(process, 1) != 0 {
                        ended += 1;
                    }
                }
                CloseHandle(process);
            }
            more = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
    }
    ended
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    #[test]
    fn missing_config_gets_a_version_one_skeleton_and_round_trips() {
        let dir = TempDir::new();
        write_captions(dir.path(), "short").unwrap();
        assert_eq!(read_captions(dir.path()).unwrap(), "short");
        let value: Value = serde_json::from_str(&fs::read_to_string(config_path(dir.path())).unwrap()).unwrap();
        assert_eq!(value["version"], 1);
        assert_eq!(value["statusline"]["captions"], "short");
    }

    #[test]
    fn corrupt_and_wrong_version_documents_are_refused_without_replacement() {
        let dir = TempDir::new();
        fs::write(config_path(dir.path()), "not json").unwrap();
        assert_eq!(write_captions(dir.path(), "short"), Err("config_refused".to_string()));
        fs::write(config_path(dir.path()), r#"{"version":2}"#).unwrap();
        assert_eq!(write_captions(dir.path(), "short"), Err("config_refused".to_string()));
    }

    #[test]
    fn concurrent_caption_writes_preserve_claude_poll_consent() {
        let dir = TempDir::new();
        private_directory(dir.path()).unwrap();
        let mut document = skeleton();
        document["providers"]["claude"]["poll"] = Value::Bool(true);
        fs::write(config_path(dir.path()), canonical_json(&document).unwrap()).unwrap();
        let path = dir.path().to_path_buf();
        let first = path.clone();
        let left = std::thread::spawn(move || write_captions(&first, "short"));
        let second = path.clone();
        let right = std::thread::spawn(move || write_captions(&second, "tagged"));
        assert!(left.join().unwrap().is_ok());
        assert!(right.join().unwrap().is_ok());
        let saved: Value = serde_json::from_str(&fs::read_to_string(config_path(dir.path())).unwrap()).unwrap();
        assert_eq!(saved["providers"]["claude"]["poll"], true);
        assert!(saved["statusline"]["captions"] == "short" || saved["statusline"]["captions"] == "tagged");
    }

    #[test]
    fn terminal_runtime_status_reads_the_profile_runtime_stamp() {
        let home = TempDir::new();
        let runtime = home.path().join(".openlimiter").join("terminal-runtime");
        assert!(!terminal_runtime_installed(home.path()));
        fs::create_dir_all(&runtime).unwrap();
        fs::write(runtime.join(".openlimiter-runtime.json"), "not a stamp").unwrap();
        assert!(!terminal_runtime_installed(home.path()));
        fs::write(runtime.join(".openlimiter-runtime.json"), r#"{"version":"2.0.3","files":{}}"#).unwrap();
        assert!(terminal_runtime_installed(home.path()));
        assert_eq!(
            terminal_runtime_status_in(home.path(), "2.1.1").unwrap(),
            serde_json::json!({"version":"2.0.3","app_version":"2.1.1"})
        );
    }

    #[test]
    fn only_this_profiles_runtime_node_past_fifteen_minutes_is_stuck() {
        let home = Path::new(r"C:\Users\Person");
        let old = Duration::from_secs(15 * 60 + 1);
        assert!(stuck_runtime_node(r"C:\Users\Person\.openlimiter\terminal-runtime\node.exe", home, old));
        assert!(stuck_runtime_node(r"\\?\c:/users/PERSON/.OpenLimiter/Terminal-Runtime/NODE.EXE", home, old));
        // A render or a refresh still inside its time is never touched, and a
        // slow but healthy refresh of ten minutes is still inside it.
        for young in [Duration::from_secs(10 * 60), STUCK_RUNTIME_AGE] {
            assert!(!stuck_runtime_node(r"C:\Users\Person\.openlimiter\terminal-runtime\node.exe", home, young));
        }
        // A reused pid runs another image, which never matches.
        for other in [
            r"C:\Program Files\nodejs\node.exe",
            r"C:\Users\Other\.openlimiter\terminal-runtime\node.exe",
            r"C:\Users\Person\.openlimiter\terminal-runtime\sub\node.exe",
            r"C:\Users\Person\.openlimiter\terminal-runtime\node.exe.old",
            r"D:\Users\Person\.openlimiter\terminal-runtime\node.exe",
            "",
        ] {
            assert!(!stuck_runtime_node(other, home, old), "{other}");
        }
    }

    #[test]
    fn both_caption_modes_are_free_and_nothing_else_is_written() {
        let dir = TempDir::new();
        for captions in ["tagged", "short"] {
            write_captions(dir.path(), captions).unwrap();
            assert_eq!(read_captions(dir.path()).unwrap(), captions);
        }
        assert_eq!(write_captions(dir.path(), "other"), Err("invalid_input".to_string()));
        assert_eq!(read_captions(dir.path()).unwrap(), "short");
    }

    #[test]
    fn repair_a_late_reclaimer_restores_the_live_lock() {
        let dir = TempDir::new();
        let held = lock(dir.path()).unwrap();
        reclaim(&held.path, Some("previous"));
        assert!(held.owned(), "live owner was displaced");
    }

    #[test]
    fn a_waiter_reading_the_stamp_does_not_keep_the_lock_in_place() {
        let dir = TempDir::new();
        let held = lock(dir.path()).unwrap();
        let reader = fs::File::open(held.path.join("owner.json")).unwrap();
        drop(held);
        assert!(!lock_path(dir.path()).exists());
        drop(reader);
    }

    #[test]
    fn repair_a_displaced_writer_cannot_replace_the_config() {
        let dir = TempDir::new();
        let held = lock(dir.path()).unwrap();
        fs::write(held.path.join("owner.json"), owner_stamp("successor").to_string()).unwrap();
        fs::write(config_path(dir.path()), r#"{"version":1}"#).unwrap();
        assert_eq!(write_document(dir.path(), &skeleton(), &held), Err("config_write_failed".into()));
        assert_eq!(mirror_claude_poll(dir.path(), true, &held), Err("config_write_failed".into()));
        assert_eq!(fs::read_to_string(config_path(dir.path())).unwrap(), r#"{"version":1}"#);
    }

    #[cfg(windows)]
    #[test]
    fn repair_unknown_process_status_is_alive() {
        assert!(pid_alive(u64::MAX), "a failed process query must not evict a live owner");
        assert!(pid_alive(u64::from(std::process::id())));
        assert!(!pid_alive(0));
    }

    #[test]
    fn repair_expired_lock_wait_refuses_a_save() {
        let dir = TempDir::new();
        let held = lock(dir.path()).unwrap();
        let deadline = Instant::now();
        let release = thread::spawn(move || {
            thread::sleep(Duration::from_millis(100));
            drop(held);
        });
        let result = lock_until(dir.path(), deadline);
        release.join().unwrap();
        assert_eq!(result.err().as_deref(), Some("config_write_failed"));
    }

    #[test]
    fn lock_is_reclaimed_after_the_owner_is_dead_or_old() {
        let dir = TempDir::new();
        private_directory(dir.path()).unwrap();
        let path = lock_path(dir.path());
        fs::create_dir(&path).unwrap();
        fs::write(path.join("owner.json"), r#"{"pid":0,"startedAt":0,"token":"stale"}"#).unwrap();
        write_captions(dir.path(), "short").unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn a_lock_made_a_moment_ago_is_never_taken_from_its_owner() {
        let now = SystemTime::now();
        assert!(!past_lock_age(now + Duration::from_millis(1), now));
        assert!(!past_lock_age(now - MAX_LOCK_AGE, now));
        assert!(past_lock_age(now - MAX_LOCK_AGE - Duration::from_millis(1), now));
        /* The clock was set back: a lock from far ahead was left behind. */
        assert!(past_lock_age(now + MAX_LOCK_AGE * 2, now));
        /* A lock its owner has just removed is not there to take. */
        assert!(!stale_lock(&TempDir::new().path().join(LOCK_DIR_NAME)));
    }

    #[test]
    fn lock_owner_stamp_uses_the_shared_protocol_fields() {
        let dir = TempDir::new();
        let held = lock(dir.path()).unwrap();
        let stamp: Value = serde_json::from_str(&fs::read_to_string(held.path.join("owner.json")).unwrap()).unwrap();
        assert!(stamp["pid"].as_u64().unwrap() > 0);
        assert!(stamp["startedAt"].as_u64().unwrap() > 0);
        assert!(stamp["token"].as_str().unwrap().len() > 0);
        assert!(stamp.get("started_at").is_none());
    }

    #[test]
    fn symlink_is_refused() {
        let dir = TempDir::new();
        let target = TempDir::new();
        fs::write(config_path(target.path()), r#"{"version":1}"#).unwrap();
        #[cfg(unix)] std::os::unix::fs::symlink(config_path(target.path()), config_path(dir.path())).unwrap();
        #[cfg(windows)] if std::os::windows::fs::symlink_file(config_path(target.path()), config_path(dir.path())).is_err() { return; }
        assert_eq!(write_captions(dir.path(), "short"), Err("config_refused".to_string()));
    }
}
