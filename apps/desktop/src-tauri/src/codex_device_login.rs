//! The one sign in this product spawns, and the reasons it is the only one.
//!
//! # What this is
//!
//! `codex login --device-auth` prints a short user code and an address, then
//! waits. Somebody opens the address on any device, types the code, and the
//! Codex client writes its own `auth.json` and exits. This module runs that
//! command with `CODEX_HOME` pointed at a folder OpenLimiter owns, shows the
//! code and the address inside our own window, and watches that folder for the
//! file the client writes.
//!
//! # Why Codex and nothing else
//!
//! Decision D5 of 2026-09-07. The vendor's binary signing somebody in is the
//! vendor's own flow; what is not licensed is reusing the credential it wrote,
//! and Anthropic says so in writing, so Claude gets no spawn here at any
//! price. Google runs no headless login at all. Grok and Kimi would qualify
//! and neither client is installed on the machine this was written on, so
//! their rows say `Verified on install` instead of offering an action nobody
//! has been able to try. That leaves Codex, whose client is Apache licensed
//! and whose device flow is a documented subcommand.
//!
//! # The four things that keep it honest
//!
//! No console window: the code and the address are read from the child's own
//! output and drawn in our window, so nobody is handed a terminal and left to
//! work out what to do with it. A visible cancel that really kills the child.
//! A hard deadline, because a login nobody finished must not leave a process
//! waiting forever. And a version floor, because the subcommand does not exist
//! in older clients and offering an action that cannot work is worse than not
//! offering it.
//!
//! Nothing here ever reads, copies, moves or rewrites a credential file. The
//! only thing this module looks for is whether one appeared.

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;

use crate::cache_write::CacheWriter;
use crate::codex_oauth::CodexOauthRuntime;
use crate::net::ReqwestTransport;
use crate::provider_detection::DetectionStore;
use crate::request_policy::RequestPolicy;

/// We support device login from 0.100.0. The same option and prompt
/// already existed in 0.80.0.
pub const MINIMUM_CODEX_VERSION: (u64, u64, u64) = (0, 100, 0);

/// Codex gives the person fifteen minutes to enter the code and sign in.
pub const LOGIN_TIMEOUT_SECONDS: u64 = 15 * 60;

/// A silent client must give up its startup worker much sooner.
pub const START_TIMEOUT_SECONDS: u64 = 20;

/// The one page Codex sends a person to, the same in its source from 0.80.0
/// to 0.177.4. The child's text is untrusted and must not choose a browser
/// destination, so nothing but this exact address is taken from it.
const CODEX_DEVICE_LOGIN_URL: &str = "https://auth.openai.com/codex/device";

/// The file the client writes when the login succeeded.
const CREDENTIAL_FILE: &str = "auth.json";

/// The most output lines read while waiting for the code and the address.
///
/// The child's output is another product's, so it is read in bounded amounts
/// and only two things are ever taken out of it.
const MAX_SCANNED_LINES: usize = 64;

/// The most bytes of one output line kept.
const MAX_LINE_BYTES: usize = 512;

/// What went wrong, in closed kinds a window can render.
///
/// No variant carries a path, a command line or a line of the child's output.
/// A person who cannot sign in needs to know which of these things
/// happened, and nothing from inside another product's stderr helps them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceLoginFailure {
    /// No Codex client was found on this machine.
    NotInstalled,
    /// The installed client is older than the one that has this subcommand.
    TooOld,
    /// Neither package metadata nor the executable gave a version.
    VersionUnreadable,
    /// The managed folder could not be created.
    Storage,
    /// The client could not be started.
    Spawn,
    /// The client started and never printed a code.
    NoCode,
    /// The client printed a URL outside Codex's device login destination.
    UntrustedUrl,
}

/// The result of the first quota read after a device login.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DeviceLoginQuotaState {
    Ready,
    Pending { reason: String },
    Failed { reason: String },
}

/// How a login ended.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DeviceLoginState {
    /// Still waiting for somebody to finish at the address.
    Pending,
    /// The client wrote its credential into the managed folder.
    Complete {
        #[serde(skip_serializing_if = "Option::is_none")]
        quota: Option<DeviceLoginQuotaState>,
    },
    /// Somebody pressed cancel.
    Cancelled,
    /// Nobody finished inside the deadline.
    TimedOut,
    /// The client stopped without writing anything.
    Failed { reason: DeviceLoginFailure },
}

/// What the window draws while a login is open.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLoginStart {
    /// The short code somebody types at the address.
    pub user_code: String,
    /// Where they type it.
    pub verification_url: String,
    /// How long is left, so the window can count down rather than guess.
    pub expires_in_seconds: u64,
}

fn version_numbers(value: &str) -> Option<(u64, u64, u64)> {
    let value = value.strip_prefix('v').unwrap_or(value);
    if !value.bytes().all(|b| b.is_ascii_digit() || b == b'.') { return None; }
    let mut parts = value.split('.');
    let version = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    parts.next().is_none().then_some(version)
}

/// The user code and the address, taken out of the client's own output.
///
/// Both are bounded and validated: the code is short and alphanumeric with
/// hyphens, and the address must be the one page above. A line that carries
/// neither is passed over. Codex prints the address first, so a word before
/// it is never the code: a warning on its error stream can start with one.
pub fn scan_line(line: &str, code: &mut Option<String>, url: &mut Option<String>) {
    let mut untrusted_url = false;
    scan_line_with_url_guard(line, code, url, &mut untrusted_url);
}

fn scan_line_with_url_guard(
    line: &str,
    code: &mut Option<String>,
    url: &mut Option<String>,
    untrusted_url: &mut bool,
) {
    if line.len() > MAX_LINE_BYTES { return; }
    let line = without_colours(line);
    if code.is_none() && url.is_some() && is_user_code(line.trim()) {
        *code = Some(line.trim().to_string());
        return;
    }
    for token in line.split_whitespace() {
        let token = token.trim_matches(|character: char| {
            matches!(character, '"' | '\'' | ',' | '.' | ')' | '(' | ':')
        });
        if url.is_none() && token.starts_with("https://") && token.len() <= 256 {
            if token == CODEX_DEVICE_LOGIN_URL {
                *url = Some(token.to_string());
            } else {
                *untrusted_url = true;
            }
            continue;
        }
    }
}

/// Codex colours the address and the code even when its output is a pipe:
/// `ESC [ 94 m` in front of each and `ESC [ 0 m` behind.
fn without_colours(line: &str) -> String {
    let mut parts = line.split('\u{1b}');
    let mut plain = parts.next().unwrap_or_default().to_string();
    for part in parts {
        plain.push_str(part.split_once('m').map_or("", |(_, text)| text));
    }
    plain
}

/// A warning on the other stream can arrive between the address and code.
fn is_user_code(line: &str) -> bool {
    let Some((left, right)) = line.split_once('-') else { return false };
    left.len() == 4 && matches!(right.len(), 4 | 5)
        && left.bytes().chain(right.bytes()).all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        && line.bytes().any(|b| b.is_ascii_uppercase())
}

/// Where one managed login keeps the client's own configuration.
///
/// Under the product's own state directory, one folder per login, so a login
/// made here can never write into the folder the person's own Codex uses. The
/// identifier is minted by this process and is not accepted from a caller.
pub fn managed_home(session_id: &str) -> Option<PathBuf> {
    if session_id.is_empty()
        || session_id.len() > 64
        || !session_id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    {
        return None;
    }
    Some(accounts_root()?.join(session_id))
}

/// Whether the client has written its credential into this folder yet.
fn credential_written(home: &Path) -> bool {
    crate::fsx::bounded_read(&home.join(CREDENTIAL_FILE))
        .is_some_and(|content| !content.trim().is_empty())
}

/// Where every managed login lives, and the boundary none may leave.
fn accounts_root() -> Option<PathBuf> {
    Some(
        crate::state::state_directory()?
            .join("accounts")
            .join("codex"),
    )
}

/// Whether this path is a reparse point on Windows.
///
/// A junction is not a symbolic link and `is_symlink` has not always reported
/// one, so the attribute itself is read. A folder that redirects somewhere
/// else is refused whichever kind of redirection it is.
#[cfg(windows)]
fn is_reparse_point(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt as _;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    std::fs::symlink_metadata(path)
        .is_ok_and(|metadata| metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

#[cfg(not(windows))]
fn is_reparse_point(_path: &Path) -> bool {
    false
}

/// Create the folder this login owns, or refuse to.
///
/// The client is about to be told to write a credential here, so the one
/// question worth asking is whether "here" is really here. A folder that
/// already exists as a link, a junction or anything else that redirects is
/// refused rather than followed: somebody who can plant one of those at this
/// path can have the vendor's own client write its credential wherever they
/// like. The real path is resolved after creation and required to sit inside
/// the accounts root. The resolved state directory is trusted; only its
/// descendants are checked, since OS ancestors such as macOS /var are links.
fn validate_directory_components(state: &Path, path: &Path) -> Result<PathBuf, DeviceLoginFailure> {
    let relative = managed_relative_path(state, path)?;
    let mut current = state.to_path_buf();
    for component in relative.components() {
        current.push(component.as_os_str());
        if matches!(component, std::path::Component::Normal(_)) {
            let metadata =
                std::fs::symlink_metadata(&current).map_err(|_| DeviceLoginFailure::Storage)?;
            if metadata.file_type().is_symlink() || is_reparse_point(&current) || !metadata.is_dir()
            {
                return Err(DeviceLoginFailure::Storage);
            }
        }
    }
    let resolved = std::fs::canonicalize(path).map_err(|_| DeviceLoginFailure::Storage)?;
    if is_reparse_point(&resolved) || !std::fs::metadata(&resolved).is_ok_and(|m| m.is_dir()) {
        return Err(DeviceLoginFailure::Storage);
    }
    Ok(resolved)
}

fn managed_relative_path<'a>(state: &Path, path: &'a Path) -> Result<&'a Path, DeviceLoginFailure> {
    if state
        .components()
        .chain(path.components())
        .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err(DeviceLoginFailure::Storage);
    }
    path.strip_prefix(state)
        .map_err(|_| DeviceLoginFailure::Storage)
}

fn validate_existing_directory_prefix(state: &Path, path: &Path) -> Result<(), DeviceLoginFailure> {
    // Reject traversal before stopping at a missing component.
    let relative = managed_relative_path(state, path)?;
    let mut current = state.to_path_buf();
    for component in relative.components() {
        current.push(component.as_os_str());
        if !matches!(component, std::path::Component::Normal(_)) {
            continue;
        }
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink()
                    || is_reparse_point(&current)
                    || !metadata.is_dir()
                {
                    return Err(DeviceLoginFailure::Storage);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(DeviceLoginFailure::Storage),
        }
    }
    Ok(())
}

fn prepare_managed_home(home: &Path) -> Result<PathBuf, DeviceLoginFailure> {
    let state = crate::state::state_directory().ok_or(DeviceLoginFailure::Storage)?;
    prepare_managed_home_at(&state, home)
}

fn prepare_managed_home_at(state: &Path, home: &Path) -> Result<PathBuf, DeviceLoginFailure> {
    managed_relative_path(state, home)?;
    let root = state.join("accounts").join("codex");
    if home.parent() != Some(root.as_path()) {
        return Err(DeviceLoginFailure::Storage);
    }
    // Resolve the app's own state directory before inspecting managed children.
    // It may itself be reached through an OS or user configured directory link.
    std::fs::create_dir_all(state).map_err(|_| DeviceLoginFailure::Storage)?;
    let state = std::fs::canonicalize(state).map_err(|_| DeviceLoginFailure::Storage)?;
    crate::fsx::ensure_private_dir(&state).map_err(|_| DeviceLoginFailure::Storage)?;
    let root = state.join("accounts").join("codex");
    validate_existing_directory_prefix(&state, &root)?;
    crate::fsx::ensure_private_dir(&root).map_err(|_| DeviceLoginFailure::Storage)?;
    let resolved_root = validate_directory_components(&state, &root)?;
    let home_name = home.file_name().ok_or(DeviceLoginFailure::Storage)?;
    let canonical_home = resolved_root.join(home_name);
    validate_existing_directory_prefix(&state, &canonical_home)?;
    crate::fsx::ensure_private_dir(&canonical_home).map_err(|_| DeviceLoginFailure::Storage)?;
    let resolved = validate_directory_components(&state, &canonical_home)?;
    if !resolved.starts_with(&resolved_root) {
        return Err(DeviceLoginFailure::Storage);
    }
    /* Open the directory once after validation. All later paths are derived
    from the canonical location returned here, never from the caller's
    original path string. */
    std::fs::read_dir(&resolved)
        .map_err(|_| DeviceLoginFailure::Storage)
        .map(|_| resolved)
}

/// How the child process is started, behind a trait so no test spawns one.
pub trait DeviceLoginRunner: Send + Sync + 'static {
    /// Start the client's device login with this configuration folder.
    fn start(&self, home: &Path) -> Result<Box<dyn DeviceLoginChild>, DeviceLoginFailure>;
}

/// A running login, from the caller's side.
pub trait DeviceLoginChild: Send {
    /// The next line the client printed, or nothing once the deadline passes
    /// or it stops printing.
    ///
    /// The deadline is the whole reason this takes an argument. A client that
    /// starts and then says nothing is not a client that will say something
    /// later, and waiting on it forever blocks the command that started it.
    fn next_line(&mut self, deadline: Instant) -> Option<String>;
    /// Whether the child has exited.
    fn finished(&mut self) -> bool;
    /// Stop it, whatever it is doing.
    fn stop(&mut self);
}

/// One login in progress.
pub struct DeviceLoginSession {
    home: PathBuf,
    child: Mutex<Box<dyn DeviceLoginChild>>,
    deadline: Instant,
    outcome: Mutex<DeviceLoginState>,
}

impl Drop for DeviceLoginSession {
    fn drop(&mut self) {
        self.stop_child();
        crate::startup_cleanup::remove_login_home(&self.home, None);
    }
}

impl DeviceLoginSession {
    /// Start a login and read the code and the address out of its output.
    ///
    /// A client that starts and never prints a code is stopped rather than
    /// left running: it is not going to become useful later, and a process
    /// waiting on a login nobody can complete is a process nobody knows about.
    pub fn start<R: DeviceLoginRunner>(
        runner: &R,
        session_id: &str,
        now: Instant,
    ) -> Result<(Arc<Self>, DeviceLoginStart), DeviceLoginFailure> {
        Self::start_with_timeout(
            runner,
            session_id,
            now,
            Duration::from_secs(LOGIN_TIMEOUT_SECONDS),
        )
    }

    /// `start`, with the deadline itself an argument.
    ///
    /// Tests shrink it to observe, in milliseconds, the backend timer that
    /// enforces it; the public `start` above uses the full login deadline.
    fn start_with_timeout<R: DeviceLoginRunner>(
        runner: &R,
        session_id: &str,
        now: Instant,
        timeout: Duration,
    ) -> Result<(Arc<Self>, DeviceLoginStart), DeviceLoginFailure> {
        Self::start_with_timeouts(
            runner,
            session_id,
            now,
            timeout,
            Duration::from_secs(START_TIMEOUT_SECONDS),
        )
    }

    fn start_with_timeouts<R: DeviceLoginRunner>(
        runner: &R,
        session_id: &str,
        now: Instant,
        timeout: Duration,
        startup_timeout: Duration,
    ) -> Result<(Arc<Self>, DeviceLoginStart), DeviceLoginFailure> {
        let requested_home = managed_home(session_id).ok_or(DeviceLoginFailure::Storage)?;
        let home = prepare_managed_home(&requested_home)?;
        // Other app instances must not classify a live login's empty home as a leftover.
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(home.join(crate::provider_detection::PENDING_LOGIN_MARKER))
            .map_err(|_| DeviceLoginFailure::Storage)?;
        let mut child = runner.start(&home).inspect_err(|_| {
            crate::startup_cleanup::remove_login_home(&home, None);
        })?;
        /* A separate, much shorter deadline than the login's own. The client
        prints its code within a second of starting, so twenty is generous, and
        the alternative is the command that started it waiting on a child that
        will never speak. */
        let startup = Instant::now() + startup_timeout;
        let mut code = None;
        let mut url = None;
        let mut untrusted_url = false;
        for _ in 0..MAX_SCANNED_LINES {
            let Some(line) = child.next_line(startup) else {
                break;
            };
            scan_line_with_url_guard(&line, &mut code, &mut url, &mut untrusted_url);
            if code.is_some() && url.is_some() {
                break;
            }
        }
        /* Every way out of that loop that is not both values kills the child:
        a startup timeout, a stream that closed, output this build could not
        read, and output that ran past the line bound. A client left running
        with nothing watching it is a process nobody knows about. */
        let (Some(user_code), Some(verification_url)) = (code, url) else {
            child.stop();
            crate::startup_cleanup::remove_login_home(&home, None);
            return Err(if untrusted_url {
                DeviceLoginFailure::UntrustedUrl
            } else {
                DeviceLoginFailure::NoCode
            });
        };
        let deadline = now + timeout;
        let session = Arc::new(Self {
            home,
            child: Mutex::new(child),
            deadline,
            outcome: Mutex::new(DeviceLoginState::Pending),
        });
        // Startup uses part of the same deadline the window counts down.
        let left = deadline.saturating_duration_since(Instant::now());
        arm_deadline_timer(&session);
        Ok((
            session,
            DeviceLoginStart {
                user_code,
                verification_url,
                expires_in_seconds: left.as_millis().div_ceil(1000) as u64,
            },
        ))
    }

    /// Where this login is asked how it is going.
    ///
    /// Success is one thing only: the credential file appeared in the folder
    /// this login owns. Not an exit code, which another product is free to
    /// change, and not a line of output, which is another product's prose.
    pub fn state(&self, now: Instant) -> DeviceLoginState {
        if let Ok(outcome) = self.outcome.lock() {
            if *outcome != DeviceLoginState::Pending {
                return outcome.clone();
            }
        }
        if credential_written(&self.home) {
            self.stop_child();
            return DeviceLoginState::Complete { quota: None };
        }
        if now >= self.deadline {
            self.cancel();
            return DeviceLoginState::TimedOut;
        }
        let finished = self
            .child
            .lock()
            .map(|mut child| child.finished())
            .unwrap_or(true);
        if finished {
            /* The client stopped and wrote nothing. Checked once more first,
            because it writes the file and exits in that order and this can
            land between the two. */
            if credential_written(&self.home) {
                self.stop_child();
                return DeviceLoginState::Complete { quota: None };
            }
            crate::startup_cleanup::remove_login_home(&self.home, None);
            return DeviceLoginState::Failed {
                reason: DeviceLoginFailure::NoCode,
            };
        }
        DeviceLoginState::Pending
    }

    // Registration and cancellation decide the outcome before the quota read.
    fn register(&self, detection: &DetectionStore) -> Result<Option<String>, DeviceLoginFailure> {
        let mut outcome = self.outcome.lock().map_err(|_| DeviceLoginFailure::Storage)?;
        if *outcome == DeviceLoginState::Cancelled {
            return Ok(None);
        }
        let id = detection.register_managed_account(self.home()).ok_or(DeviceLoginFailure::Storage)?;
        *outcome = DeviceLoginState::Complete { quota: None };
        Ok(Some(id))
    }

    pub fn cancel(&self) -> DeviceLoginState {
        let mut outcome = self.outcome.lock().unwrap_or_else(|e| e.into_inner());
        if *outcome != DeviceLoginState::Pending {
            return outcome.clone();
        }
        *outcome = DeviceLoginState::Cancelled;
        self.stop_child();
        // Nobody else knows this login, so a cancelled one leaves nothing to sign in with.
        let _ = std::fs::remove_file(self.home.join(CREDENTIAL_FILE));
        crate::startup_cleanup::remove_login_home(&self.home, None);
        DeviceLoginState::Cancelled
    }

    /// Stop the client without marking this login as somebody's own
    /// cancellation.
    ///
    /// Called the moment the credential file is seen, because the client's
    /// own job is done at that point and a process nobody is watching for
    /// its own exit is a process that outlives its usefulness. `cancel`
    /// above is a different ending: it also flips the flag a later poll reads
    /// before it ever checks the credential file, and a completed login must
    /// keep answering Complete on every poll after this one, not Cancelled.
    fn stop_child(&self) {
        if let Ok(mut child) = self.child.lock() {
            child.stop();
        }
    }

    /// The folder to register before reading this login.
    pub fn home(&self) -> &Path {
        &self.home
    }
}

async fn start_on_blocking_thread<R: DeviceLoginRunner>(
    runner: R,
    session_id: String,
    now: Instant,
    timeout: Duration,
    startup_timeout: Duration,
) -> Result<(Arc<DeviceLoginSession>, DeviceLoginStart), DeviceLoginFailure> {
    tauri::async_runtime::spawn_blocking(move || {
        DeviceLoginSession::start_with_timeouts(&runner, &session_id, now, timeout, startup_timeout)
    })
    .await
    .map_err(|_| DeviceLoginFailure::Spawn)?
}

fn quota_state(outcome: &crate::codex_oauth::CodexOutcome) -> DeviceLoginQuotaState {
    use crate::codex_oauth::{CodexFailure, CodexOutcome};
    match outcome {
        CodexOutcome::CacheCommitted { .. } => DeviceLoginQuotaState::Ready,
        CodexOutcome::Cached { .. } => DeviceLoginQuotaState::Pending {
            reason: "Quota collection is pending. OpenLimiter will try again soon.".to_string(),
        },
        CodexOutcome::MissingExecutable { .. } => DeviceLoginQuotaState::Failed {
            reason: "Codex CLI not found. Put it on PATH, then check again.".to_string(),
        },
        CodexOutcome::ReopenCli { .. } | CodexOutcome::MissingCredential { .. } => DeviceLoginQuotaState::Failed {
            reason: "Reopen Codex before quota can be collected.".to_string(),
        },
        CodexOutcome::Fallback { reason, .. } | CodexOutcome::Failed { reason, .. } => {
            if matches!(*reason, CodexFailure::RateLimited) {
                DeviceLoginQuotaState::Pending {
                    reason: "Quota collection is pending because Codex asked OpenLimiter to wait."
                        .to_string(),
                }
            } else {
                DeviceLoginQuotaState::Failed {
                    reason: "Quota collection failed. OpenLimiter will try again soon.".to_string(),
                }
            }
        }
    }
}

/// Enforce the deadline even if the window stops polling. Sleep on the
/// runtime clock so each attempt does not park a thread for fifteen minutes.
/// Only the final file and process check needs a blocking worker.
fn arm_deadline_timer(session: &Arc<DeviceLoginSession>) -> tauri::async_runtime::JoinHandle<()> {
    let deadline = session.deadline;
    let session = Arc::downgrade(session);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep_until(deadline.into()).await;
        if let Some(session) = session.upgrade() {
            let _ = tauri::async_runtime::spawn_blocking(move || session.state(Instant::now())).await;
        }
    })
}

/// The real runner.
pub struct SystemDeviceLoginRunner {
    executable: PathBuf,
    version: Option<String>,
}

/// Send one stream's lines until it ends or nobody is listening.
///
/// Overlong lines still count towards the scan limit.
fn forward_lines<R: std::io::Read>(stream: R, sender: &std::sync::mpsc::Sender<String>) {
    for mut line in BufReader::new(stream).lines().map_while(Result::ok) {
        // A partial line cannot establish either the full URL or the code.
        if line.len() > MAX_LINE_BYTES { line = String::new(); }
        if sender.send(line).is_err() {
            return;
        }
    }
}

struct SystemChild {
    child: Child,
    lines: std::sync::mpsc::Receiver<String>,
}

impl Drop for SystemChild {
    /// `std::process::Child`'s own drop forgets the handle and nothing else:
    /// it does not kill the process, which is exactly backwards for a child
    /// this product spawned and nobody outside this file can reach. Every
    /// path that ends a login already calls `stop`, but a session dropped
    /// some other way, a panic unwinding through it included, must not leave
    /// the client running in the background either.
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl DeviceLoginChild for SystemChild {
    fn next_line(&mut self, deadline: Instant) -> Option<String> {
        let remaining = deadline.checked_duration_since(Instant::now())?;
        self.lines.recv_timeout(remaining).ok()
    }

    fn finished(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(Some(_)) | Err(_))
    }

    fn stop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl DeviceLoginRunner for SystemDeviceLoginRunner {
    fn start(&self, home: &Path) -> Result<Box<dyn DeviceLoginChild>, DeviceLoginFailure> {
        // Discovery already maps package manager shims to the vendor binary.
        let executable = crate::provider_detection::program::executable(&self.executable)
            .ok_or(DeviceLoginFailure::Spawn)?;
        check_version(self.version.as_deref(), || probe_version(&executable))?;
        let mut command = Command::new(executable);
        command
            .args(["login", "--device-auth"])
            .env("PATH", crate::provider_detection::program::search_path(crate::provider_detection::program::person_path()))
            /* The client's own configuration variable, pointed at a folder
            this product owns. The person's own Codex home is never named and
            never touched. */
            .env("CODEX_HOME", home)
            .current_dir(home)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        suppress_window(&mut command);
        let mut child = command.spawn().map_err(|_| DeviceLoginFailure::Spawn)?;
        /*
         * Both streams, read at the same time.
         *
         * A client is free to print its instructions to either and this build
         * does not get to decide which. These used to be chained, one after
         * the other, which reads as "try stdout, then stderr" and behaves as
         * "block on stdout until it closes". A client that prints its code to
         * stderr and holds stdout open while it waits, which is what waiting
         * for a login looks like, would never have its code read: the command
         * that started it would sit there, and the login deadline would
         * never get a chance to fire, because nothing was checking it.
         *
         * One thread per stream, one channel, whoever speaks first is heard.
         * Both threads end on their own when their stream closes, and killing
         * the child closes both.
         */
        let (sender, lines) = std::sync::mpsc::channel();
        if let Some(out) = child.stdout.take() {
            let sender = sender.clone();
            std::thread::spawn(move || forward_lines(out, &sender));
        }
        if let Some(err) = child.stderr.take() {
            let sender = sender.clone();
            std::thread::spawn(move || forward_lines(err, &sender));
        }
        /* The original is dropped so the channel really does end once both
        streams have, rather than staying open on a sender nobody holds. */
        drop(sender);
        Ok(Box::new(SystemChild { child, lines }))
    }
}

#[cfg(windows)]
fn suppress_window(command: &mut Command) {
    use std::os::windows::process::CommandExt as _;
    /* The code and the address are drawn in our own window, so the client
    itself never needs a console and must never flash one. */
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn suppress_window(_command: &mut Command) {}

/// The one login this process holds at a time.
///
/// One, because a second concurrent device login would leave two children
/// waiting on two codes and no way for a person to tell which window belongs
/// to which. Starting a second one ends the first.
#[derive(Default)]
pub struct OpenDeviceLogin {
    open: Mutex<Option<(String, Arc<DeviceLoginSession>)>>,
}

impl OpenDeviceLogin {
    pub(crate) fn referenced_paths(&self) -> Vec<PathBuf> {
        self.open
            .lock()
            .map(|held| {
                held.as_ref()
                    .map(|(_, session)| vec![session.home.clone()])
                    .unwrap_or_default()
            })
            .unwrap_or_default()
    }
    /// Stop whatever login this process is holding, regardless of its id.
    ///
    /// Called from the application's own exit path (`RunEvent::ExitRequested`
    /// in `lib.rs`), where there is no particular session id in scope, only
    /// the fact that the app is going away and a spawned client must not
    /// outlive it.
    pub fn cancel_open(&self) {
        if let Ok(mut held) = self.open.lock() {
            if let Some((_, session)) = held.take() {
                // Signed in, and the app closes before it took the login over:
                // the next start finishes it. The client stops first, or it
                // could still sign in between the look and the clean up.
                session.stop_child();
                if !credential_written(session.home()) {
                    session.cancel();
                }
            }
        }
    }
}

// Only an explicit sign in may run the validated native client. The first run
// after an update can take seconds while the system scans a large executable.
fn probe_version(executable: &Path) -> Option<String> {
    let (reader, writer) = std::io::pipe().ok()?;
    let mut command = Command::new(executable);
    suppress_window(&mut command);
    let mut child = command.arg("--version").stdin(Stdio::null())
        .stdout(writer.try_clone().ok()?).stderr(writer).spawn().ok()?;
    drop(command);
    let deadline = Instant::now() + Duration::from_secs(10);
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut output = String::new();
        let _ = send.send(reader.take(4097).read_to_string(&mut output)
            .ok().filter(|size| *size <= 4096).map(|_| output));
    });
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return receive.recv_timeout(
                deadline.saturating_duration_since(Instant::now())).ok().flatten(),
            Ok(Some(_)) => return None,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn check_version(
    stated: Option<&str>,
    probe: impl FnOnce() -> Option<String>,
) -> Result<(), DeviceLoginFailure> {
    let version = stated
        .and_then(|value| value.trim().split(['-', '+', ' ']).next())
        .and_then(version_numbers)
        .or_else(|| probe()?.split_whitespace().find_map(version_numbers))
        .ok_or(DeviceLoginFailure::VersionUnreadable)?;
    if version < MINIMUM_CODEX_VERSION { return Err(DeviceLoginFailure::TooOld); }
    Ok(())
}

/// Start a Codex device login and hand the window the code and the address.
#[tauri::command]
pub async fn codex_device_login_start(
    detection: tauri::State<'_, crate::provider_detection::DetectionStore>,
    open: tauri::State<'_, OpenDeviceLogin>,
) -> Result<serde_json::Value, DeviceLoginFailure> {
    use crate::provider_detection::DetectedProviderId;
    let executable = detection
        .client_executable(DetectedProviderId::Codex)
        .ok_or(DeviceLoginFailure::NotInstalled)?;
    let session_id = uuid::Uuid::new_v4().simple().to_string();
    let runner = SystemDeviceLoginRunner {
        executable,
        version: detection.client_version(DetectedProviderId::Codex),
    };
    let (session, start) = start_on_blocking_thread(
        runner,
        session_id.clone(),
        Instant::now(),
        Duration::from_secs(LOGIN_TIMEOUT_SECONDS),
        Duration::from_secs(START_TIMEOUT_SECONDS),
    )
    .await?;
    if let Ok(mut held) = open.open.lock() {
        if let Some((_, previous)) = held.take() {
            previous.cancel();
        }
        *held = Some((session_id.clone(), session));
    }
    let mut payload = serde_json::to_value(&start).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(object) = payload.as_object_mut() {
        object.insert("sessionId".to_string(), serde_json::Value::from(session_id));
    }
    Ok(payload)
}

/// How the open login is going.
#[tauri::command]
pub async fn codex_device_login_status(
    app: tauri::AppHandle,
    session_id: String,
    detection: State<'_, DetectionStore>,
    open: State<'_, OpenDeviceLogin>,
    runtime: State<'_, CodexOauthRuntime>,
    policy: State<'_, RequestPolicy>,
    transport: State<'_, ReqwestTransport>,
    writer: State<'_, Arc<CacheWriter>>,
) -> Result<DeviceLoginState, DeviceLoginFailure> {
    let held = open
        .open
        .lock()
        .ok()
        .and_then(|held| held.as_ref().filter(|(id, _)| *id == session_id).cloned());
    match held {
        Some((_, session)) => {
            let state = session.state(Instant::now());
            if matches!(&state, DeviceLoginState::Complete { .. }) {
                let Some(account_id) = tauri::async_runtime::spawn_blocking(move || {
                    use tauri::Manager;
                    session.register(app.state::<DetectionStore>().inner())
                })
                .await
                .map_err(|_| DeviceLoginFailure::Storage)?? else {
                    return Ok(DeviceLoginState::Cancelled);
                };
                let (outcome, _) = crate::codex_oauth::collect_account_guarded(
                    &detection,
                    &runtime,
                    &policy,
                    &*transport,
                    Arc::clone(&writer),
                    account_id,
                    crate::connections::now_epoch_ms(),
                )
                .await;
                return Ok(DeviceLoginState::Complete {
                    quota: Some(quota_state(&outcome)),
                });
            }
            Ok(state)
        }
        /* A login this process is not holding is one that already ended. */
        None => Ok(DeviceLoginState::Cancelled),
    }
}

/// Stop the open login.
#[tauri::command(async)]
pub fn codex_device_login_cancel(session_id: String, open: tauri::State<'_, OpenDeviceLogin>) -> DeviceLoginState {
    let mut held = open.open.lock().unwrap_or_else(|e| e.into_inner());
    let Some((_, session)) = held.as_ref().filter(|(id, _)| *id == session_id) else {
        return DeviceLoginState::Cancelled;
    };
    let outcome = session.cancel();
    if outcome == DeviceLoginState::Cancelled {
        held.take();
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct StubRunner {
        lines: Vec<String>,
        writes_credential: bool,
        /// A client that starts and then says nothing, ever.
        silent: bool,
        stopped: Arc<AtomicBool>,
    }

    struct StubChild {
        lines: std::vec::IntoIter<String>,
        home: PathBuf,
        writes_credential: bool,
        silent: bool,
        stopped: Arc<AtomicBool>,
        exhausted: bool,
    }

    impl DeviceLoginChild for StubChild {
        fn next_line(&mut self, deadline: Instant) -> Option<String> {
            /* The silent client is the whole point of the deadline: it is
            running, it is not going to speak, and the caller must not wait on
            it. Nothing here sleeps, so the suite stays fast. */
            if self.silent || Instant::now() >= deadline {
                return None;
            }
            let next = self.lines.next();
            if next.is_none() {
                self.exhausted = true;
                if self.writes_credential {
                    std::fs::write(self.home.join(CREDENTIAL_FILE), "{\"stub\":true}")
                        .expect("stub credential");
                }
            }
            next
        }

        fn finished(&mut self) -> bool {
            self.exhausted
        }

        fn stop(&mut self) {
            self.stopped.store(true, Ordering::SeqCst);
        }
    }

    impl DeviceLoginRunner for StubRunner {
        fn start(&self, home: &Path) -> Result<Box<dyn DeviceLoginChild>, DeviceLoginFailure> {
            Ok(Box::new(StubChild {
                lines: self.lines.clone().into_iter(),
                home: home.to_path_buf(),
                writes_credential: self.writes_credential,
                silent: self.silent,
                stopped: Arc::clone(&self.stopped),
                exhausted: false,
            }))
        }
    }

    fn runner(lines: &[&str], writes_credential: bool) -> StubRunner {
        StubRunner {
            lines: lines.iter().map(|line| line.to_string()).collect(),
            writes_credential,
            silent: false,
            stopped: Arc::new(AtomicBool::new(false)),
        }
    }

    fn silent_runner() -> StubRunner {
        StubRunner {
            lines: Vec::new(),
            writes_credential: false,
            silent: true,
            stopped: Arc::new(AtomicBool::new(false)),
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_silent_child_does_not_block_a_second_command() {
        struct NeverWritesChild {
            stopped: Arc<AtomicBool>,
        }

        impl DeviceLoginChild for NeverWritesChild {
            fn next_line(&mut self, deadline: Instant) -> Option<String> {
                while Instant::now() < deadline && !self.stopped.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(2));
                }
                None
            }

            fn finished(&mut self) -> bool {
                false
            }

            fn stop(&mut self) {
                self.stopped.store(true, Ordering::SeqCst);
            }
        }

        struct NeverWritesRunner {
            stopped: Arc<AtomicBool>,
        }

        impl DeviceLoginRunner for NeverWritesRunner {
            fn start(&self, _home: &Path) -> Result<Box<dyn DeviceLoginChild>, DeviceLoginFailure> {
                Ok(Box::new(NeverWritesChild {
                    stopped: Arc::clone(&self.stopped),
                }))
            }
        }

        let silent = NeverWritesRunner {
            stopped: Arc::new(AtomicBool::new(false)),
        };
        let login = start_on_blocking_thread(
            silent,
            session_id(),
            Instant::now(),
            Duration::from_secs(1),
            Duration::from_millis(2_500),
        );
        let second = start_on_blocking_thread(
            runner(&started_lines(), false),
            session_id(),
            Instant::now(),
            Duration::from_secs(1),
            Duration::from_secs(1),
        );
        tokio::pin!(login);
        tokio::pin!(second);
        // Poll the silent login first so the other command runs alongside it.
        let second_result = tokio::select! {
            biased;
            _ = &mut login => panic!("the silent client ended before the second command"),
            result = tokio::time::timeout(Duration::from_secs(2), &mut second) => result,
        }
        .expect("the second command was not blocked");
        assert!(second_result.is_ok());
        assert_eq!(login.await.err(), Some(DeviceLoginFailure::NoCode));
    }

    fn started_lines() -> [&'static str; 2] {
        [
            "Open https://auth.openai.com/codex/device",
            "BDXK-9QTZ",
        ]
    }

    fn session_id() -> String {
        uuid::Uuid::new_v4().simple().to_string()
    }

    #[test]
    fn repair_version_without_metadata_asks_the_client() {
        assert_eq!(check_version(None, || Some("codex-cli 0.177.4\n".into())), Ok(()));
        assert_eq!(check_version(Some("0.99.9"), || panic!()), Err(DeviceLoginFailure::TooOld));
        for answer in [None, Some("unknown".to_string()), Some("0.177.4-failed".to_string())] {
            let failure = check_version(None, || answer).unwrap_err();
            assert_eq!(serde_json::to_value(failure).unwrap(), "version_unreadable");
        }
    }

    #[test]
    fn repair_only_a_code_line_after_the_address_counts() {
        let (mut code, mut url) = (None, None);
        scan_line(CODEX_DEVICE_LOGIN_URL, &mut code, &mut url);
        for line in ["WARNING: proceeding", "Your code is BDXK-9QTZ", "WARNING", "1234-5678",
                     "-ABCDE", "ABCDE-", "AB-CD-EF", "abcd-1234"] {
            scan_line(line, &mut code, &mut url);
            assert_eq!(code, None, "{line}");
        }
        scan_line("  \u{1b}[94mBDXK-9QTZR\u{1b}[0m", &mut code, &mut url);
        assert_eq!(code.as_deref(), Some("BDXK-9QTZR"));
    }

    #[test]
    fn repair_a_split_character_cannot_extend_the_line() {
        let line = format!("{}é {CODEX_DEVICE_LOGIN_URL}", " ".repeat(MAX_LINE_BYTES - 1));
        let (tx, rx) = std::sync::mpsc::channel();
        forward_lines(line.as_bytes(), &tx);
        assert!(rx.recv().unwrap().len() <= MAX_LINE_BYTES);
        let mut url = None;
        scan_line(&line, &mut None, &mut url);
        assert_eq!(url, None);
    }

    #[test]
    fn repair_an_unsuccessful_attempt_leaves_no_home() {
        let id = session_id();
        assert_eq!(DeviceLoginSession::start(&silent_runner(), &id, Instant::now()).err(),
            Some(DeviceLoginFailure::NoCode));
        assert!(!managed_home(&id).unwrap().exists(), "no code");
        let (session, _) = DeviceLoginSession::start(&runner(&started_lines(), false), &id, Instant::now()).unwrap();
        drop(session);
        assert!(!managed_home(&id).unwrap().exists(), "dropped attempt");
        for cancel in [true, false] {
            let (session, _) = DeviceLoginSession::start(
                &runner(&[CODEX_DEVICE_LOGIN_URL, "BDXK-9QTZR"], false), &session_id(), Instant::now()
            ).unwrap();
            if cancel {
                session.cancel();
            } else {
                assert_eq!(session.state(session.deadline), DeviceLoginState::TimedOut);
            }
            assert!(!session.home().exists());
        }
    }

    #[test]
    fn only_a_client_new_enough_to_have_the_subcommand_is_offered_it() {
        for supported in ["0.100.0", "v0.100.0", "0.152.9", "0.153.3", "1.0.0"] {
            assert!(check_version(Some(supported), || None).is_ok(), "{supported} was refused");
        }
        for refused in [
            "0.99.99",
            "0.80.0",
            "0.1.0",
            "",
            "0.153",
            "not a version",
            "0.153.3.1",
        ] {
            assert!(check_version(Some(refused), || None).is_err(), "{refused} was accepted");
        }
    }

    #[test]
    fn the_code_and_the_address_are_the_only_things_taken_from_the_output() {
        let mut code = None;
        let mut url = None;
        scan_line(
            "Open https://auth.openai.com/codex/device and enter",
            &mut code,
            &mut url,
        );
        scan_line("BDXK-9QTZ", &mut code, &mut url);
        assert_eq!(url.as_deref(), Some("https://auth.openai.com/codex/device"));
        assert_eq!(code.as_deref(), Some("BDXK-9QTZ"));
    }

    /// What `codex login --device-auth` 0.177.4 really wrote on 2026-12-24,
    /// with the code replaced and the warning first, as its streams arrive.
    #[test]
    fn the_real_codex_prompt_gives_its_address_and_its_code() {
        let (_, start) = DeviceLoginSession::start(
            &runner(
                &[
                    "WARNING: proceeding, even though we could not create PATH aliases",
                    "",
                    "Welcome to Codex [v\u{1b}[90m0.177.4\u{1b}[0m]",
                    "\u{1b}[90mOpenAI's command-line coding agent\u{1b}[0m",
                    "",
                    "Follow these steps to sign in with ChatGPT using device code authorization:",
                    "",
                    "1. Open this link in your browser and sign in to your account",
                    "   \u{1b}[94mhttps://auth.openai.com/codex/device\u{1b}[0m",
                    "",
                    "2. Enter this one-time code \u{1b}[90m(expires in 15 minutes)\u{1b}[0m",
                    "   \u{1b}[94mBDXK-9QTZR\u{1b}[0m",
                    "",
                    "\u{1b}[90mContinue only if you started this login in Codex.\u{1b}[0m",
                ],
                false,
            ),
            &session_id(),
            Instant::now(),
        )
        .unwrap();
        assert_eq!(start.verification_url, "https://auth.openai.com/codex/device");
        assert_eq!(start.user_code, "BDXK-9QTZR");
    }

    /// A code typed into an unencrypted page is a code somebody else can read,
    /// and a version number is not a code.
    #[test]
    fn plain_http_and_lookalikes_are_refused() {
        let mut code = None;
        let mut url = None;
        scan_line("Open http://auth.openai.com/codex/device", &mut code, &mut url);
        scan_line("codex 0.153.3 starting", &mut code, &mut url);
        scan_line("listening on 127.0.0.1:1455", &mut code, &mut url);
        assert_eq!(url, None);
        assert_eq!(code, None);
    }

    #[test]
    fn a_foreign_https_device_url_is_refused() {
        let mut code = None;
        let mut url = None;
        scan_line(
            "Open https://example.com/device and enter BDXK-9QTZ",
            &mut code,
            &mut url,
        );
        assert_eq!(url, None);
        assert_eq!(code, None);

        let stub = runner(
            &["Open https://example.com/device", "BDXK-9QTZ"],
            false,
        );
        assert_eq!(
            DeviceLoginSession::start(&stub, &session_id(), Instant::now()).err(),
            Some(DeviceLoginFailure::UntrustedUrl)
        );
    }

    #[test]
    fn quota_collection_state_is_returned_instead_of_discarded() {
        use crate::codex_oauth::{CodexFailure, CodexOutcome};

        assert_eq!(
            quota_state(&CodexOutcome::CacheCommitted {
                account_id: "account".to_string(),
            }),
            DeviceLoginQuotaState::Ready
        );
        assert!(matches!(
            quota_state(&CodexOutcome::Cached {
                account_id: "account".to_string(),
                retry_at: "later".to_string(),
            }),
            DeviceLoginQuotaState::Pending { .. }
        ));
        assert!(matches!(
            quota_state(&CodexOutcome::Failed {
                account_id: "account".to_string(),
                reason: CodexFailure::Connect,
            }),
            DeviceLoginQuotaState::Failed { .. }
        ));
    }

    #[test]
    fn a_managed_home_is_never_the_persons_own_codex_folder() {
        let id = session_id();
        let home = managed_home(&id).expect("a managed home");
        assert!(home.ends_with(Path::new("accounts").join("codex").join(&id)));
        /* An identifier this process did not mint never becomes a path. */
        for hostile in ["", "..", "../codex", "A", "with space", &"a".repeat(65)] {
            assert_eq!(managed_home(hostile), None, "{hostile} became a path");
        }
    }

    /// A client that starts and says nothing must not hold the caller.
    ///
    /// The startup deadline is separate from the login deadline,
    /// and it exists because the command that starts a login delegates its
    /// blocking child work to a worker: waiting on a silent child must not
    /// hold the window dispatcher, and the deadline must still end the child.
    #[test]
    fn a_client_that_never_speaks_is_given_up_on_and_killed() {
        let stub = silent_runner();
        let stopped = Arc::clone(&stub.stopped);
        let error = DeviceLoginSession::start(&stub, &session_id(), Instant::now())
            .err()
            .expect("a silent client is a failure");
        assert_eq!(error, DeviceLoginFailure::NoCode);
        assert!(stopped.load(Ordering::SeqCst));
        /* Twenty seconds for the client, fifteen minutes for the person. */
        assert_eq!(START_TIMEOUT_SECONDS, 20);
        assert_eq!(LOGIN_TIMEOUT_SECONDS, 900);
    }

    /// Spawning a child can be slow; the 20 second startup timer starts after
    /// the child process has spawned, not before, so a slow spawn does not
    /// eat into the client's startup budget.
    #[test]
    fn a_slow_spawn_starts_the_startup_timer_after_the_child_has_spawned() {
        struct SlowRunner {
            inner: StubRunner,
            observed_deadline: Arc<Mutex<Option<Instant>>>,
            spawned_at: Arc<Mutex<Option<Instant>>>,
        }
        struct SlowChild {
            inner: Box<dyn DeviceLoginChild>,
            observed_deadline: Arc<Mutex<Option<Instant>>>,
        }
        impl DeviceLoginChild for SlowChild {
            fn next_line(&mut self, deadline: Instant) -> Option<String> {
                if let Ok(mut slot) = self.observed_deadline.lock() {
                    *slot = Some(deadline);
                }
                self.inner.next_line(deadline)
            }
            fn finished(&mut self) -> bool {
                self.inner.finished()
            }
            fn stop(&mut self) {
                self.inner.stop();
            }
        }
        impl DeviceLoginRunner for SlowRunner {
            fn start(&self, home: &Path) -> Result<Box<dyn DeviceLoginChild>, DeviceLoginFailure> {
                std::thread::sleep(Duration::from_millis(20));
                if let Ok(mut slot) = self.spawned_at.lock() {
                    *slot = Some(Instant::now());
                }
                let child = self.inner.start(home)?;
                Ok(Box::new(SlowChild {
                    inner: child,
                    observed_deadline: Arc::clone(&self.observed_deadline),
                }))
            }
        }

        let observed_deadline = Arc::new(Mutex::new(None));
        let spawned_at = Arc::new(Mutex::new(None));
        let stub = SlowRunner {
            inner: runner(&started_lines(), false),
            observed_deadline: Arc::clone(&observed_deadline),
            spawned_at: Arc::clone(&spawned_at),
        };
        let before_spawn = Instant::now() - Duration::from_secs(START_TIMEOUT_SECONDS + 5);
        let (_session, start) = DeviceLoginSession::start(&stub, &session_id(), before_spawn)
            .expect("a started login even when pre-spawn instant is old");
        assert_eq!(start.user_code, "BDXK-9QTZ");
        let spawned = spawned_at.lock().unwrap().expect("spawned time");
        let deadline = observed_deadline
            .lock()
            .unwrap()
            .expect("observed deadline");
        assert!(deadline >= spawned + Duration::from_secs(START_TIMEOUT_SECONDS));
    }

    /// Output this build cannot read is output it stops for.
    #[test]
    fn output_that_carries_neither_value_kills_the_client() {
        let stub = runner(
            &[
                "codex 0.153.3 starting",
                "Open http://auth.openai.com/codex/device",
                "listening on 127.0.0.1:1455",
            ],
            false,
        );
        let stopped = Arc::clone(&stub.stopped);
        let error = DeviceLoginSession::start(&stub, &session_id(), Instant::now())
            .err()
            .expect("unreadable output is a failure");
        assert_eq!(error, DeviceLoginFailure::NoCode);
        assert!(stopped.load(Ordering::SeqCst));
    }

    /// A folder that redirects somewhere else is refused, not followed.
    ///
    /// Somebody who can plant a link or a junction at this path can have the
    /// vendor's own client write its credential wherever they like, so the
    /// path is checked before the client is ever started.
    #[test]
    fn a_managed_home_that_redirects_is_refused() {
        let dir = TempDir::new();
        let elsewhere = dir.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).expect("a target");
        let id = session_id();
        let home = managed_home(&id).expect("a managed home");
        std::fs::create_dir_all(home.parent().expect("the accounts root")).expect("the root");

        let linked = link_dir(&elsewhere, &home);
        if !linked {
            /* This machine does not let this process create one, which is
            itself a machine on which the attack does not exist. The path
            checks are still exercised by the tests above and below. */
            return;
        }
        assert_eq!(is_reparse_point(&home), cfg!(windows));
        #[cfg(unix)]
        assert!(std::fs::symlink_metadata(&home)
            .expect("linked home metadata")
            .file_type()
            .is_symlink());
        assert_eq!(
            prepare_managed_home(&home).err(),
            Some(DeviceLoginFailure::Storage)
        );
        let stub = runner(&started_lines(), false);
        assert_eq!(
            DeviceLoginSession::start(&stub, &id, Instant::now()).err(),
            Some(DeviceLoginFailure::Storage),
            "a redirected home still started the client"
        );
        assert!(
            !stub.stopped.load(Ordering::SeqCst),
            "the client was started before the path was checked"
        );
        #[cfg(windows)]
        std::fs::remove_dir(&home).expect("remove directory link");
        #[cfg(unix)]
        std::fs::remove_file(&home).expect("remove directory link");
    }

    #[test]
    fn a_managed_home_with_a_redirected_parent_is_refused() {
        let dir = TempDir::new();
        let target = dir.path().join("target");
        let parent = dir.path().join("accounts");
        let requested = parent.join("codex").join("session");
        std::fs::create_dir_all(target.join("codex").join("session")).expect("target tree");
        if !link_dir(&target, &parent) {
            return;
        }
        assert_eq!(
            validate_directory_components(dir.path(), &requested).err(),
            Some(DeviceLoginFailure::Storage)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_state_root_below_a_linked_ancestor_accepts_only_real_managed_children() {
        use std::os::unix::fs::symlink;

        let dir = TempDir::new();
        let ancestor = dir.path().join("real");
        let alias = dir.path().join("alias");
        std::fs::create_dir(&ancestor).unwrap();
        symlink(&ancestor, &alias).unwrap();
        let state = alias.join("state");
        let root = state.join("accounts/codex");
        let home = root.join("session");
        let resolved = prepare_managed_home_at(&state, &home).expect("OS ancestor is trusted");
        assert_eq!(resolved, std::fs::canonicalize(&home).unwrap());
        assert!(resolved.starts_with(std::fs::canonicalize(&root).unwrap()));

        // Even a link into the same accounts root must be refused.
        let planted = root.join("planted");
        symlink(&resolved, &planted).unwrap();
        assert_eq!(
            prepare_managed_home_at(&state, &planted).err(),
            Some(DeviceLoginFailure::Storage)
        );
    }

    #[test]
    fn managed_parents_cannot_redirect_even_with_missing_descendants() {
        for relative in ["accounts", "accounts/codex"] {
            let state = TempDir::new();
            let target = TempDir::new();
            let link = state.path().join(relative);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            if !link_dir(target.path(), &link) {
                continue;
            }
            let home = state.path().join("accounts/codex/session");
            assert_eq!(
                prepare_managed_home_at(state.path(), &home).err(),
                Some(DeviceLoginFailure::Storage)
            );
            assert_eq!(std::fs::read_dir(target.path()).unwrap().count(), 0);
            #[cfg(windows)]
            std::fs::remove_dir(&link).unwrap();
            #[cfg(unix)]
            std::fs::remove_file(&link).unwrap();
        }
    }

    #[test]
    fn traversal_is_refused_before_a_missing_component_can_end_validation() {
        let state = TempDir::new();
        let path = state.path().join("missing/../accounts/codex/session");
        assert_eq!(
            validate_existing_directory_prefix(state.path(), &path).err(),
            Some(DeviceLoginFailure::Storage)
        );
        assert_eq!(
            prepare_managed_home_at(state.path(), &path).err(),
            Some(DeviceLoginFailure::Storage)
        );
    }

    /// Create a directory link, and say whether this machine allowed it.
    #[cfg(windows)]
    fn link_dir(target: &Path, link: &Path) -> bool {
        std::os::windows::fs::symlink_dir(target, link).is_ok()
            || std::process::Command::new(crate::windows_system_tool::tool(&["cmd.exe"]))
                .args(["/d", "/s", "/c", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .current_dir(crate::windows_system_tool::system_directory())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
    }

    #[cfg(not(windows))]
    fn link_dir(target: &Path, link: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).is_ok()
    }

    /// A prepared home is private, and inside the accounts root.
    #[test]
    fn a_prepared_home_is_owner_only_and_inside_the_accounts_root() {
        let id = session_id();
        let home = managed_home(&id).expect("a managed home");
        prepare_managed_home(&home).expect("a preparable home");
        assert!(home.is_dir());
        let root = accounts_root().expect("an accounts root");
        assert!(std::fs::canonicalize(&home)
            .expect("a real path")
            .starts_with(std::fs::canonicalize(&root).expect("a real root")));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&home)
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_login_that_prints_no_code_is_stopped_rather_than_left_running() {
        let stub = runner(&["starting", "please wait"], false);
        let stopped = Arc::clone(&stub.stopped);
        let error = DeviceLoginSession::start(&stub, &session_id(), Instant::now())
            .err()
            .expect("no code is a failure");
        assert_eq!(error, DeviceLoginFailure::NoCode);
        assert!(stopped.load(Ordering::SeqCst));
    }

    #[test]
    fn cancelling_before_registration_keeps_a_written_login_out_of_scans() {
        let (session, _) = DeviceLoginSession::start(
            &runner(&started_lines(), true), &session_id(), Instant::now()).unwrap();
        std::fs::write(session.home().join(CREDENTIAL_FILE),
            r#"{"tokens":{"access_token":"test-access","account_id":"test-account"}}"#).unwrap();
        assert!(matches!(session.state(Instant::now()), DeviceLoginState::Complete { .. }));
        session.cancel();
        assert!(!session.home().exists(), "a cancelled login left its credential");
        let store = DetectionStore::for_test_home(&crate::state::state_directory().unwrap(), 1_800_000_000_000);
        assert_eq!(session.register(&store).unwrap(), None);
        assert!(store.account_ids(crate::provider_detection::DetectedProviderId::Codex).is_empty(),
            "cancelled login was discovered");
    }

    #[test]
    fn cancelling_after_registration_reports_the_connection() {
        let (session, _) = DeviceLoginSession::start(
            &runner(&started_lines(), true), &session_id(), Instant::now()).unwrap();
        std::fs::write(session.home().join(CREDENTIAL_FILE),
            r#"{"tokens":{"access_token":"test-access","account_id":"test-account"}}"#).unwrap();
        let home = crate::state::state_directory().unwrap();
        let store = DetectionStore::for_test_home(&home, 1_800_000_000_000);
        let codex = crate::provider_detection::DetectedProviderId::Codex;
        assert!(store.account_ids(codex).is_empty());
        assert!(matches!(session.state(Instant::now()), DeviceLoginState::Complete { .. }));
        let id = session.register(&store).unwrap().unwrap();
        assert_eq!(session.cancel(), DeviceLoginState::Complete { quota: None });
        assert_eq!(DetectionStore::for_test_home(&home, 1_800_000_000_000).account_ids(codex), [id]);
    }

    #[test]
    fn success_is_the_credential_appearing_and_nothing_else() {
        let stub = runner(
            &[
                "Open https://auth.openai.com/codex/device",
                "BDXK-9QTZ",
            ],
            true,
        );
        let stopped = Arc::clone(&stub.stopped);
        let (session, start) = DeviceLoginSession::start(&stub, &session_id(), Instant::now())
            .expect("a started login");
        assert_eq!(start.user_code, "BDXK-9QTZ");
        assert_eq!(start.verification_url, "https://auth.openai.com/codex/device");
        assert_eq!(start.expires_in_seconds, LOGIN_TIMEOUT_SECONDS);
        /* Nothing has been written yet, so it is still waiting. */
        assert_eq!(session.state(Instant::now()), DeviceLoginState::Pending);
        std::fs::write(session.home().join(CREDENTIAL_FILE), "{\"stub\":true}")
            .expect("stub credential");
        assert!(matches!(
            session.state(Instant::now()),
            DeviceLoginState::Complete { .. }
        ));
        /* Complete stops the client on its own: nobody had to cancel it for
        that to happen. */
        assert!(stopped.load(Ordering::SeqCst));
        /* And a completed login stays completed on a later poll, rather than
        reading as the person's own cancellation because stopping the client
        happens to share code with `cancel`. */
        assert!(matches!(
            session.state(Instant::now()),
            DeviceLoginState::Complete { .. }
        ));
    }

    /// The window counts down from what is actually left. The deadline began
    /// before the client printed its code, so the start reports the remainder
    /// rather than the whole fifteen minutes.
    #[test]
    fn the_start_reports_the_lifetime_that_is_left_not_the_whole_timeout() {
        let stub = runner(
            &[
                "Open https://auth.openai.com/codex/device",
                "BDXK-9QTZ",
            ],
            false,
        );
        let began = Instant::now()
            .checked_sub(Duration::from_secs(25))
            .expect("an instant twenty five seconds ago");
        let (session, start) = DeviceLoginSession::start(&stub, &session_id(), began)
            .expect("a started login");
        assert!(
            (874..=875).contains(&start.expires_in_seconds),
            "reported {} seconds left",
            start.expires_in_seconds
        );
        session.cancel();
    }

    #[test]
    fn cancel_stops_the_client_and_the_state_says_so() {
        let stub = runner(
            &[
                "Open https://auth.openai.com/codex/device",
                "BDXK-9QTZ",
            ],
            false,
        );
        let stopped = Arc::clone(&stub.stopped);
        let (session, _) = DeviceLoginSession::start(&stub, &session_id(), Instant::now())
            .expect("a started login");
        session.cancel();
        assert!(stopped.load(Ordering::SeqCst));
        assert_eq!(session.state(Instant::now()), DeviceLoginState::Cancelled);
    }

    /// A login nobody finished must not leave a process waiting forever.
    #[test]
    fn the_deadline_ends_it_and_takes_the_client_with_it() {
        let stub = runner(
            &[
                "Open https://auth.openai.com/codex/device",
                "BDXK-9QTZ",
            ],
            false,
        );
        let stopped = Arc::clone(&stub.stopped);
        let started = Instant::now();
        let (session, _) =
            DeviceLoginSession::start(&stub, &session_id(), started).expect("a started login");
        let waiting = started + Duration::from_secs(899);
        assert_eq!(session.state(waiting), DeviceLoginState::Pending);
        assert!(!stopped.load(Ordering::SeqCst));
        assert!(session.child.try_lock().is_ok());
        assert!(session.outcome.try_lock().is_ok());
        let after = started + Duration::from_secs(LOGIN_TIMEOUT_SECONDS + 1);
        assert_eq!(session.state(after), DeviceLoginState::TimedOut);
        assert!(stopped.load(Ordering::SeqCst));
        assert_eq!(LOGIN_TIMEOUT_SECONDS, 900);
    }

    /// A credential that arrives right on the deadline still counts. The
    /// alternative is telling somebody who just finished that they did not.
    #[test]
    fn a_credential_written_at_the_deadline_still_counts() {
        let stub = runner(
            &[
                "Open https://auth.openai.com/codex/device",
                "BDXK-9QTZ",
            ],
            false,
        );
        let started = Instant::now();
        let (session, _) =
            DeviceLoginSession::start(&stub, &session_id(), started).expect("a started login");
        std::fs::write(session.home().join(CREDENTIAL_FILE), "{\"stub\":true}")
            .expect("stub credential");
        let after = started + Duration::from_secs(LOGIN_TIMEOUT_SECONDS + 1);
        assert!(matches!(
            session.state(after),
            DeviceLoginState::Complete { .. }
        ));
    }

    /// The whole point of the backend timer: a login nobody polls again must
    /// still end on its own, because closing the window is not a poll.
    #[test]
    fn the_backend_timer_ends_a_login_nobody_polls_again() {
        let stub = runner(
            &[
                "Open https://auth.openai.com/codex/device",
                "BDXK-9QTZ",
            ],
            false,
        );
        let stopped = Arc::clone(&stub.stopped);
        let (session, _) = DeviceLoginSession::start_with_timeout(
            &stub,
            &session_id(),
            Instant::now(),
            Duration::from_millis(20),
        )
        .expect("a started login");
        /* Nothing here ever calls session.state() again: the timer is the
        only thing watching the clock from here on. */
        let limit = Instant::now() + Duration::from_secs(10);
        while !stopped.load(Ordering::SeqCst) && Instant::now() < limit {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(stopped.load(Ordering::SeqCst));
        drop(session);
    }

    /// A credential that beat the timer to it is still a success: the timer
    /// calls the same `state` a poll would, and `state` checks the file
    /// before it ever checks the clock.
    #[tokio::test]
    async fn the_backend_timer_leaves_a_completed_login_completed() {
        let dir = TempDir::new();
        let stub = runner(
            &[
                "Open https://auth.openai.com/codex/device",
                "BDXK-9QTZ",
            ],
            false,
        );
        let session = Arc::new(DeviceLoginSession {
            home: dir.path().to_path_buf(),
            child: Mutex::new(stub.start(dir.path()).expect("a started client")),
            deadline: Instant::now(),
            outcome: Mutex::new(DeviceLoginState::Pending),
        });
        // Establish completion before arming the timer. Writing a fixture
        // after starting a 20 ms timer races the filesystem and scheduler.
        std::fs::write(session.home().join(CREDENTIAL_FILE), "{\"stub\":true}")
            .expect("stub credential");
        assert!(matches!(
            session.state(Instant::now()),
            DeviceLoginState::Complete { .. }
        ));
        arm_deadline_timer(&session)
            .await
            .expect("the backend timer completed");
        assert!(matches!(
            session.state(Instant::now()),
            DeviceLoginState::Complete { .. }
        ));
    }

    #[test]
    fn cancel_open_stops_whatever_is_open_with_no_session_id_in_hand() {
        let stub = runner(
            &[
                "Open https://auth.openai.com/codex/device",
                "BDXK-9QTZ",
            ],
            false,
        );
        let stopped = Arc::clone(&stub.stopped);
        let (session, _) = DeviceLoginSession::start(&stub, &session_id(), Instant::now())
            .expect("a started login");
        let open = OpenDeviceLogin {
            open: Mutex::new(Some(("whatever-id".to_string(), session))),
        };
        /* The app's own exit path, which has no session id to pass, exactly
        the case codex_device_login_cancel cannot serve on its own. */
        open.cancel_open();
        assert!(stopped.load(Ordering::SeqCst));
        assert!(open.open.lock().unwrap().is_none());
    }

    #[test]
    fn closing_the_app_right_after_signing_in_keeps_the_login_for_the_next_start() {
        let stub = runner(&["Open https://auth.openai.com/codex/device", "BDXK-9QTZ"], true);
        let stopped = Arc::clone(&stub.stopped);
        let (session, _) = DeviceLoginSession::start(&stub, &session_id(), Instant::now())
            .expect("a started login");
        let home = session.home().to_path_buf();
        std::fs::write(home.join(CREDENTIAL_FILE), "{}").unwrap();
        let open = OpenDeviceLogin {
            open: Mutex::new(Some(("whatever-id".to_string(), session))),
        };
        open.cancel_open();
        assert!(stopped.load(Ordering::SeqCst));
        assert!(credential_written(&home), "the finished login was deleted");
    }

    #[test]
    fn a_client_that_signs_in_while_the_app_closes_keeps_its_login() {
        struct Finishing(PathBuf, std::vec::IntoIter<&'static str>);
        impl DeviceLoginChild for Finishing {
            fn next_line(&mut self, _: Instant) -> Option<String> { self.1.next().map(str::to_string) }
            fn finished(&mut self) -> bool { false }
            fn stop(&mut self) { std::fs::write(self.0.join(CREDENTIAL_FILE), "{}").unwrap(); }
        }
        struct Runner;
        impl DeviceLoginRunner for Runner {
            fn start(&self, home: &Path) -> Result<Box<dyn DeviceLoginChild>, DeviceLoginFailure> {
                let lines = vec!["Open https://auth.openai.com/codex/device", "BDXK-9QTZ"];
                Ok(Box::new(Finishing(home.to_path_buf(), lines.into_iter())))
            }
        }
        let (session, _) = DeviceLoginSession::start(&Runner, &session_id(), Instant::now()).expect("a started login");
        let home = session.home().to_path_buf();
        OpenDeviceLogin { open: Mutex::new(Some(("whatever-id".to_string(), session))) }.cancel_open();
        assert!(credential_written(&home), "the login written while closing was deleted");
    }

    #[test]
    fn every_failure_kind_crosses_the_boundary_closed_and_payload_free() {
        let _ = TempDir::new();
        for failure in [
            DeviceLoginFailure::NotInstalled,
            DeviceLoginFailure::TooOld,
            DeviceLoginFailure::VersionUnreadable,
            DeviceLoginFailure::Storage,
            DeviceLoginFailure::Spawn,
            DeviceLoginFailure::NoCode,
            DeviceLoginFailure::UntrustedUrl,
        ] {
            let rendered = serde_json::to_string(&failure).expect("a closed kind");
            assert!(!rendered.contains('/'), "{rendered} carries a path");
            assert!(!rendered.contains('\\'), "{rendered} carries a path");
        }
        assert_eq!(
            serde_json::to_value(DeviceLoginState::Failed {
                reason: DeviceLoginFailure::TooOld
            })
            .expect("a closed state"),
            serde_json::json!({ "kind": "failed", "reason": "too_old" })
        );
    }
}
