use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::fsx;
use crate::native_snapshot::{epoch_ms_from_rfc3339, iso_from_epoch_ms};

#[path = "provider_detection/program.rs"]
pub(crate) mod program;

const MAX_PROFILE_DIRECTORIES: usize = 32;
/// How far a walk over the application's own folders goes. The start up clean up shares it.
pub(crate) const MAX_DIRECTORY_ENTRIES: usize = 4096;
const MAX_MANAGED_CODEX_ACCOUNTS: usize = 32;
// Older desktop and terminal logins keep their original marker after success.
pub(crate) const PENDING_LOGIN_MARKER: &str = ".openlimiter-pending";
const MAX_ACCOUNTS_PER_FILE: usize = 16;
const MAX_TOKEN_BYTES: usize = 4_096;
const MAX_IDENTITY_BYTES: usize = 512;

/* Windows: the only user install locations accepted for these command line
clients. The roots stay although the CLI itself walks PATH: the desktop runs
what it resolves, so an arbitrary PATH directory must never supply that code.
Each documented layout is named by where it really keeps its files: npm's
default prefix, pnpm's home (shims and its default global folder), Volta's
tree (shims and package images), nvm windows' version folders, fnm's
installed versions (its per shell link resolves into them), scoop's app and
persisted folders, and winget's packages (its Links entries resolve into
them). A prefix or global folder configured in `.npmrc` is added at run time,
see `configured_install_roots`. */
const CODEX_INSTALL_ROOTS_WINDOWS: &[&str] = &[
    "home/bin",
    "home/Applications",
    "roaming/npm",
    "local/Programs",
    "local/pnpm",
    "local/Volta",
    "roaming/nvm",
    "roaming/fnm/node-versions",
    "home/scoop/apps",
    "home/scoop/persist",
    "local/Microsoft/WinGet/Packages",
];
const CLAUDE_INSTALL_ROOTS_WINDOWS: &[&str] = CODEX_INSTALL_ROOTS_WINDOWS;
const GEMINI_INSTALL_ROOTS_WINDOWS: &[&str] = CODEX_INSTALL_ROOTS_WINDOWS;
const GROK_INSTALL_ROOTS_WINDOWS: &[&str] = CODEX_INSTALL_ROOTS_WINDOWS;
const KIMI_INSTALL_ROOTS_WINDOWS: &[&str] = &[
    "home/bin",
    "home/Applications",
    "roaming/npm",
    "local/Programs",
    "home/kimi-code",
    "home/kimi_code",
    "home/kimicode",
    "home/kimi-cli",
];

/* macOS: npm and standalone installs under the home, and the package managers
a Mac installs these clients with (2.1.7): Homebrew's prefix on Apple silicon
and on Intel, whose bin links point into its kegs, casks and global npm
packages, and Volta, Bun and pnpm, each of which keeps its shims and its
packages in one folder of the home. */
const CODEX_INSTALL_ROOTS_MACOS: &[&str] = &[
    "home/Applications",
    "home/bin",
    "home/.local",
    "home/.nvm",
    "home/.volta",
    "home/.bun",
    "home/Library/pnpm",
    "system/opt/homebrew",
    "system/usr/local",
];
const CLAUDE_INSTALL_ROOTS_MACOS: &[&str] = CODEX_INSTALL_ROOTS_MACOS;
const GEMINI_INSTALL_ROOTS_MACOS: &[&str] = CODEX_INSTALL_ROOTS_MACOS;
const GROK_INSTALL_ROOTS_MACOS: &[&str] = CODEX_INSTALL_ROOTS_MACOS;
const KIMI_INSTALL_ROOTS_MACOS: &[&str] = &[
    "home/Applications",
    "home/bin",
    "home/.local",
    "home/.nvm",
    "home/.volta",
    "home/.bun",
    "home/Library/pnpm",
    "system/opt/homebrew",
    "system/usr/local",
    "home/kimi-code",
    "home/kimi_code",
    "home/kimicode",
    "home/kimi-cli",
];

/* macOS: where those package managers put the commands they install. An app
opened from Finder starts with launchd's PATH, which names none of them, so
they are searched after PATH even when the login shell's PATH could not be
imported (`host.rs`). */
const MACOS_COMMAND_FOLDERS: &[&str] = &[
    "system/opt/homebrew/bin",
    "system/usr/local/bin",
    "home/.volta/bin",
    "home/.bun/bin",
    "home/Library/pnpm",
];

/* Homebrew's prefixes, whose `bin` links point into the kegs (`Cellar`) and
casks (`Caskroom`) of the packages they belong to. */
const HOMEBREW_PREFIXES: &[&str] = &["system/opt/homebrew", "system/usr/local"];

/* Linux: the probe's local bin, home bin, application and package manager
roots are shared, with named Kimi install folders added explicitly. */
const CODEX_INSTALL_ROOTS_LINUX: &[&str] = &[
    "home/.local/bin",
    "home/bin",
    "home/Applications",
    "home/.local",
    "home/.nvm",
];
const CLAUDE_INSTALL_ROOTS_LINUX: &[&str] = CODEX_INSTALL_ROOTS_LINUX;
const GEMINI_INSTALL_ROOTS_LINUX: &[&str] = CODEX_INSTALL_ROOTS_LINUX;
const GROK_INSTALL_ROOTS_LINUX: &[&str] = CODEX_INSTALL_ROOTS_LINUX;
const KIMI_INSTALL_ROOTS_LINUX: &[&str] = &[
    "home/.local/bin",
    "home/bin",
    "home/Applications",
    "home/.local",
    "home/.nvm",
    "home/kimi-code",
    "home/kimi_code",
    "home/kimicode",
    "home/kimi-cli",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DetectedProviderId {
    Claude,
    Codex,
    Antigravity,
    GeminiCli,
    Opencode,
    Openrouter,
    Grok,
    Kimi,
    Cursor,
    Hermes,
    Commandcode,
    Copilot,
    Amp,
    Kiro,
    Crush,
}

impl DetectedProviderId {
    pub const ALL: [Self; 15] = [
        Self::Claude,
        Self::Codex,
        Self::Antigravity,
        Self::GeminiCli,
        Self::Opencode,
        Self::Openrouter,
        Self::Grok,
        Self::Kimi,
        Self::Cursor,
        Self::Hermes,
        Self::Commandcode,
        Self::Copilot,
        Self::Amp,
        Self::Kiro,
        Self::Crush,
    ];

    /// The name in a saved document. None is a tool only a newer version knows.
    pub(crate) fn from_saved(name: &str) -> Option<Self> {
        serde_json::from_value(name.into()).ok()
    }

    pub(crate) fn legacy(self) -> bool {
        crate::cache_write::legacy(&provider_code(self))
    }

    pub(crate) const fn slug(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::GeminiCli => "gemini-cli",
            Self::Opencode => "opencode",
            Self::Openrouter => "openrouter",
            Self::Grok => "grok",
            Self::Kimi => "kimi",
            Self::Cursor => "cursor",
            Self::Hermes => "hermes",
            Self::Commandcode => "commandcode",
            Self::Copilot => "copilot",
            Self::Amp => "amp",
            Self::Kiro => "kiro",
            Self::Crush => "crush",
        }
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Codex => "Codex",
            Self::Antigravity => "Antigravity",
            Self::GeminiCli => "Gemini CLI",
            Self::Opencode => "OpenCode",
            Self::Openrouter => "OpenRouter",
            Self::Grok => "Grok",
            Self::Kimi => "Kimi",
            Self::Cursor => "Cursor",
            Self::Hermes | Self::Commandcode | Self::Copilot
            | Self::Amp | Self::Kiro | Self::Crush =>
                crate::reader_registry::login_tool_name(&provider_code(self)).expect("login tool spec"),
        }
    }

    const fn supports_automatic_collection(self) -> bool {
        matches!(
            self,
            Self::Claude
                | Self::Codex
                | Self::GeminiCli
                | Self::Grok
                | Self::Kimi
                | Self::Opencode
                | Self::Cursor
                | Self::Hermes
                | Self::Commandcode
                | Self::Copilot
                | Self::Amp
                | Self::Kiro
                | Self::Crush
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderPresence {
    Present,
    InstalledLoggedOut,
    Absent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DetectedAuthState {
    Ready,
    ExpiryUnknown,
    Stale,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DetectedCollectionState {
    Waiting,
    Ready,
    Fallback,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IdentityQuality {
    ProviderAccount,
    JwtSubject,
    CredentialDigest,
    ProviderSingleton,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryAction {
    ReopenCli,
    SignInToCli,
    InstallCli,
    ConnectApiKey,
    ManualEntry,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionMode {
    Automatic,
    ApiKey,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DetectedAccount {
    pub account_id: String,
    pub label: String,
    pub auth_state: DetectedAuthState,
    pub collection_state: DetectedCollectionState,
    pub identity_quality: IdentityQuality,
    pub automatic_collection: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery: Option<RecoveryAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ProviderDetection {
    pub provider_id: DetectedProviderId,
    pub state: ProviderPresence,
    pub accounts: Vec<DetectedAccount>,
    pub connection_mode: ConnectionMode,
    pub manual_entry_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statusline_configured: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statusline_state: Option<AntigravityStatuslineState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery: Option<RecoveryAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AntigravityStatuslineState {
    Configured,
    Legacy,
    Disabled,
}

/// What a person reads when a tool's saved sign in expired or was refused. The
/// tools read by `tool_login_oauth` name their own way back; the rest keep the
/// sentence they always had.
pub(crate) fn reopen_message(provider: DetectedProviderId) -> String {
    match provider {
        DetectedProviderId::Hermes | DetectedProviderId::Commandcode
        | DetectedProviderId::Copilot | DetectedProviderId::Amp
        | DetectedProviderId::Kiro | DetectedProviderId::Crush =>
            format!("Open {} once so it renews its sign in.", provider.display_name()),
        DetectedProviderId::Claude
        | DetectedProviderId::Codex
        | DetectedProviderId::Antigravity
        | DetectedProviderId::GeminiCli
        | DetectedProviderId::Opencode
        | DetectedProviderId::Openrouter
        | DetectedProviderId::Grok
        | DetectedProviderId::Kimi
        | DetectedProviderId::Cursor => {
            format!("Reopen {} to refresh this login.", provider.display_name())
        }
    }
}

fn connection_mode(provider: DetectedProviderId) -> ConnectionMode {
    match provider {
        DetectedProviderId::Claude
        | DetectedProviderId::Codex
        | DetectedProviderId::Antigravity
        | DetectedProviderId::GeminiCli
        | DetectedProviderId::Grok
        | DetectedProviderId::Kimi
        | DetectedProviderId::Opencode
        | DetectedProviderId::Cursor
        | DetectedProviderId::Hermes
        | DetectedProviderId::Commandcode
        | DetectedProviderId::Copilot
        | DetectedProviderId::Amp
        | DetectedProviderId::Kiro
        | DetectedProviderId::Crush => ConnectionMode::Automatic,
        DetectedProviderId::Openrouter => ConnectionMode::ApiKey,
    }
}

fn provider_recovery(
    provider: DetectedProviderId,
    state: ProviderPresence,
) -> Option<RecoveryAction> {
    if state == ProviderPresence::Present {
        return None;
    }
    match provider {
        DetectedProviderId::Openrouter => Some(RecoveryAction::ConnectApiKey),
        DetectedProviderId::Opencode
        | DetectedProviderId::Claude
        | DetectedProviderId::Codex
        | DetectedProviderId::Antigravity
        | DetectedProviderId::GeminiCli
        | DetectedProviderId::Grok
        | DetectedProviderId::Kimi
        | DetectedProviderId::Cursor
        | DetectedProviderId::Hermes
        | DetectedProviderId::Commandcode
        | DetectedProviderId::Copilot
        | DetectedProviderId::Amp
        | DetectedProviderId::Kiro
        | DetectedProviderId::Crush => match state {
            ProviderPresence::InstalledLoggedOut => Some(RecoveryAction::SignInToCli),
            ProviderPresence::Absent => Some(RecoveryAction::ManualEntry),
            ProviderPresence::Present => None,
        },
    }
}

fn provider_message(provider: DetectedProviderId, state: ProviderPresence) -> Option<String> {
    match provider {
        DetectedProviderId::Openrouter => Some(if state == ProviderPresence::Present {
            "OpenRouter collection uses a user provided API key.".to_string()
        } else {
            "Connect an OpenRouter API key to collect its documented credits.".to_string()
        }),
        _ => match state {
            ProviderPresence::Present => None,
            ProviderPresence::InstalledLoggedOut => Some(format!(
                "Sign in with {} to connect this account.",
                provider.display_name()
            )),
            ProviderPresence::Absent => Some("Manual entry remains available.".to_string()),
        },
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DetectionReport {
    pub version: u8,
    pub scanned_at: String,
    pub providers: Vec<ProviderDetection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub antigravity_running: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DiscoveryPlatform {
    Windows,
    Macos,
    Linux,
}

impl DiscoveryPlatform {
    fn current() -> Self {
        if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::Macos
        } else {
            Self::Linux
        }
    }
}

#[derive(Clone)]
struct DiscoveryContext {
    platform: DiscoveryPlatform,
    read_native_credentials: bool,
    home: Option<PathBuf>,
    roaming: Option<PathBuf>,
    local: Option<PathBuf>,
    application_support: Option<PathBuf>,
    xdg_config: Option<PathBuf>,
    xdg_config_explicit: bool,
    xdg_data: Option<PathBuf>,
    claude_config_dir: Option<PathBuf>,
    codex_home: Option<PathBuf>,
    managed_codex_root: Option<PathBuf>,
    completed_codex_home: Option<PathBuf>,
    grok_home: Option<PathBuf>,
    kimi_code_home: Option<PathBuf>,
    /// OpenCode's own database override, `OPENCODE_DB`: absolute, or under its data folder.
    opencode_db: Option<PathBuf>,
    kimi_share_dir: Option<PathBuf>,
    program_files: Vec<PathBuf>,
    path_entries: Vec<PathBuf>,
    /// The file system root on macOS and Linux, where Homebrew's prefixes
    /// live; a test stands a folder in for it.
    system_root: Option<PathBuf>,
}

fn non_empty_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

impl DiscoveryContext {
    #[cfg(test)]
    fn current() -> Self {
        let home = crate::state::state_directory().unwrap();
        Self {
            platform: DiscoveryPlatform::current(),
            read_native_credentials: false,
            home: Some(home.clone()),
            roaming: Some(home.join("roaming")),
            local: Some(home.join("local")),
            application_support: Some(home.join("support")),
            xdg_config: Some(home.join("config")),
            xdg_config_explicit: true,
            xdg_data: Some(home.join("data")),
            claude_config_dir: None,
            codex_home: None,
            managed_codex_root: Some(home.join("accounts/codex")),
            completed_codex_home: None,
            grok_home: None,
            kimi_code_home: None,
            opencode_db: None,
            kimi_share_dir: None,
            program_files: Vec::new(),
            path_entries: Vec::new(),
            system_root: None,
        }
    }

    #[cfg(not(test))]
    fn current() -> Self {
        let platform = DiscoveryPlatform::current();
        let home = crate::state::home();
        let roaming = non_empty_path("APPDATA");
        let local = non_empty_path("LOCALAPPDATA");
        let application_support = home
            .as_ref()
            .map(|value| value.join("Library").join("Application Support"));
        let explicit_config = non_empty_path("XDG_CONFIG_HOME");
        let xdg_config_explicit = explicit_config.is_some();
        let xdg_config = explicit_config.or_else(|| home.as_ref().map(|value| value.join(".config")));
        let xdg_data = non_empty_path("XDG_DATA_HOME").or_else(|| {
            home.as_ref()
                .map(|value| value.join(".local").join("share"))
        });
        let program_files = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
            .into_iter()
            .filter_map(non_empty_path)
            .collect();
        let managed_codex_root =
            crate::state::state_directory().map(|value| value.join("accounts").join("codex"));
        let mut context = Self {
            platform,
            read_native_credentials: !cfg!(test),
            home,
            roaming,
            local,
            application_support,
            xdg_config,
            xdg_config_explicit,
            xdg_data,
            claude_config_dir: non_empty_path("CLAUDE_CONFIG_DIR"),
            codex_home: non_empty_path("CODEX_HOME"),
            managed_codex_root,
            completed_codex_home: None,
            grok_home: non_empty_path("GROK_HOME"),
            kimi_code_home: non_empty_path("KIMI_CODE_HOME"),
            opencode_db: non_empty_path("OPENCODE_DB"),
            kimi_share_dir: non_empty_path("KIMI_SHARE_DIR"),
            program_files,
            path_entries: Vec::new(),
            system_root: cfg!(unix).then(|| PathBuf::from("/")),
        };
        context.path_entries = search_directories(&context, program::person_path());
        context
    }
}

/// The folders searched for a provider's command line client: PATH, in its
/// own order, then on macOS each package manager's command folder that PATH
/// did not already name. Every caller of detection reads this one list.
fn search_directories(context: &DiscoveryContext, path: Option<std::ffi::OsString>) -> Vec<PathBuf> {
    let mut folders: Vec<PathBuf> = path
        .map(|value| env::split_paths(&value).collect())
        .unwrap_or_default();
    if context.platform == DiscoveryPlatform::Macos {
        for folder in MACOS_COMMAND_FOLDERS
            .iter()
            .filter_map(|spec| spec_path(context, spec))
        {
            if !folders.contains(&folder) {
                folders.push(folder);
            }
        }
    }
    folders
}

/// The folder a spec's first word names: the home, the roaming or local
/// application data, or the file system root.
fn spec_base<'a>(context: &'a DiscoveryContext, base: &str) -> Option<&'a Path> {
    match base {
        "home" => context.home.as_deref(),
        "roaming" => context.roaming.as_deref(),
        "local" => context.local.as_deref(),
        "system" => context.system_root.as_deref(),
        _ => None,
    }
}

/// A spec such as `home/.volta/bin` as a path, taken as written.
fn spec_path(context: &DiscoveryContext, spec: &str) -> Option<PathBuf> {
    let (base, relative) = spec.split_once('/').unwrap_or((spec, ""));
    let mut path = spec_base(context, base)?.to_path_buf();
    for component in Path::new(relative).components() {
        if let Component::Normal(value) = component {
            path.push(value);
        }
    }
    Some(path)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CandidateKind {
    Credential,
    Marker,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct CandidatePath {
    path: PathBuf,
    kind: CandidateKind,
}

fn push_candidate(
    paths: &mut Vec<CandidatePath>,
    base: Option<&Path>,
    relative: &[&str],
    kind: CandidateKind,
) {
    let Some(mut path) = base.map(Path::to_path_buf) else {
        return;
    };
    for part in relative {
        path.push(part);
    }
    paths.push(CandidatePath { path, kind });
}

fn candidate_paths(provider: DetectedProviderId, context: &DiscoveryContext) -> Vec<CandidatePath> {
    use CandidateKind::{Credential, Marker};
    let mut paths = Vec::new();
    let home = context.home.as_deref();
    if provider == DetectedProviderId::Cursor {
        let base = match context.platform {
            DiscoveryPlatform::Windows => context.roaming.as_deref(),
            DiscoveryPlatform::Macos => context.application_support.as_deref(),
            DiscoveryPlatform::Linux => context.xdg_config.as_deref(),
        };
        push_candidate(
            &mut paths,
            base,
            &["Cursor", "User", "globalStorage", "state.vscdb"],
            Credential,
        );
        push_candidate(&mut paths, base, &["Cursor", "User"], Marker);
        return paths;
    }
    match provider {
        DetectedProviderId::Cursor => unreachable!(),
        DetectedProviderId::Claude => {
            /* The directory a person named on purpose wins, as it does in the
            TypeScript reader and in Claude Code itself. */
            push_candidate(
                &mut paths,
                context.claude_config_dir.as_deref(),
                &[".credentials.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                home,
                &[".claude", ".credentials.json"],
                Credential,
            );
            push_candidate(&mut paths, home, &[".claude", "settings.json"], Marker);
            push_candidate(
                &mut paths,
                context.xdg_config.as_deref(),
                &["claude", ".credentials.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                context.xdg_config.as_deref(),
                &["claude-code", ".credentials.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                context.xdg_data.as_deref(),
                &["claude-code", ".credentials.json"],
                Credential,
            );
        }
        DetectedProviderId::Codex => {
            // A fresh device login takes precedence among live credentials.
            push_candidate(&mut paths, context.completed_codex_home.as_deref(), &["auth.json"], Credential);
            push_candidate(
                &mut paths,
                context.codex_home.as_deref(),
                &["auth.json"],
                Credential,
            );
            push_candidate(&mut paths, home, &[".codex", "auth.json"], Credential);
            push_candidate(&mut paths, home, &[".codex", "config.toml"], Marker);
            push_candidate(
                &mut paths,
                context.xdg_config.as_deref(),
                &["codex", "auth.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                context.xdg_data.as_deref(),
                &["codex", "auth.json"],
                Credential,
            );
            paths.extend(managed_codex_candidates(
                context.managed_codex_root.as_deref(), context.completed_codex_home.as_deref(),
            ));
        }
        DetectedProviderId::Antigravity => {
            push_candidate(
                &mut paths,
                home,
                &[".gemini", "antigravity-cli", "settings.json"],
                Marker,
            );
        }
        DetectedProviderId::GeminiCli => {
            push_candidate(
                &mut paths,
                home,
                &[".gemini", "oauth_creds.json"],
                Credential,
            );
            push_candidate(&mut paths, home, &[".gemini", "settings.json"], Marker);
        }
        DetectedProviderId::Opencode => {
            /* OpenCode reads only the database `OPENCODE_DB` names when it is
            set, so this does too: no default login competes with it. */
            if let Some(chosen) = context.opencode_db.as_deref() {
                let path = if chosen.is_absolute() {
                    Some(chosen.to_path_buf())
                } else {
                    context.xdg_data.as_deref().map(|data| data.join("opencode").join(chosen))
                };
                if let Some(path) = path {
                    paths.push(CandidatePath { path, kind: Credential });
                    return paths;
                }
            }
            push_candidate(
                &mut paths,
                context.xdg_data.as_deref(),
                &["opencode", "opencode.db"],
                Credential,
            );
            push_candidate(
                &mut paths,
                context.xdg_data.as_deref(),
                &["opencode", "auth.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                context.xdg_config.as_deref(),
                &["opencode", "auth.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                context.xdg_config.as_deref(),
                &["opencode", "opencode.json"],
                Marker,
            );
        }
        DetectedProviderId::Openrouter => {
            push_candidate(
                &mut paths,
                home,
                &[".openrouter", "config.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                context.xdg_config.as_deref(),
                &["openrouter", "config.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                context.xdg_data.as_deref(),
                &["openrouter", "config.json"],
                Credential,
            );
        }
        DetectedProviderId::Grok => {
            push_candidate(
                &mut paths,
                context.grok_home.as_deref(),
                &["auth.json"],
                Credential,
            );
            push_candidate(&mut paths, home, &[".grok", "auth.json"], Credential);
        }
        DetectedProviderId::Hermes => {
            /* Hermes keeps its home under local application data on Windows
            and in `~/.hermes` elsewhere (`hermes_constants.py`). */
            let (base, folder) = if context.platform == DiscoveryPlatform::Windows {
                (context.local.as_deref(), "hermes")
            } else {
                (home, ".hermes")
            };
            push_candidate(&mut paths, base, &[folder, "auth.json"], Credential);
            push_candidate(&mut paths, base, &[folder], Marker);
        }
        DetectedProviderId::Commandcode => {
            push_candidate(&mut paths, home, &[".commandcode", "auth.json"], Credential);
            push_candidate(&mut paths, home, &[".commandcode"], Marker);
        }
        DetectedProviderId::Copilot => {
            let base = if context.platform == DiscoveryPlatform::Windows && !context.xdg_config_explicit {
                &context.local
            } else {
                &context.xdg_config
            };
            // The reader checks for auth.db beside this path on every read.
            push_candidate(&mut paths, base.as_deref(), &["github-copilot", "apps.json"], Credential);
            push_candidate(&mut paths, base.as_deref(), &["github-copilot"], Marker);
        }
        DetectedProviderId::Amp => {
            /* Amp keeps its data in `~/.local/share/amp` on Windows and macOS
            and under the XDG data folder on Linux (the Amp CLI bundle). */
            let base = if context.platform == DiscoveryPlatform::Linux {
                context.xdg_data.clone()
            } else {
                home.map(|value| value.join(".local").join("share"))
            };
            push_candidate(&mut paths, base.as_deref(), &["amp", "secrets.json"], Credential);
            push_candidate(&mut paths, base.as_deref(), &["amp"], Marker);
        }
        DetectedProviderId::Kiro => {
            /* The Kiro CLI's state database: Application Support on macOS, the
            XDG data folder on Linux (CodexBar `KiroUsageLimitsAPI.swift`). Its
            Windows folder is not confirmed in any source, so none is read. */
            let base = match context.platform {
                DiscoveryPlatform::Macos => context.application_support.as_deref(),
                DiscoveryPlatform::Linux => context.xdg_data.as_deref(),
                DiscoveryPlatform::Windows => None,
            };
            push_candidate(&mut paths, base, &["kiro-cli", "data.sqlite3"], Credential);
            push_candidate(&mut paths, base, &["kiro-cli"], Marker);
        }
        DetectedProviderId::Crush => {
            /* Crush's global data file: local application data on Windows, the
            XDG data folder elsewhere (`internal/config/load.go`, `GlobalConfigData`). */
            let base = if context.platform == DiscoveryPlatform::Windows {
                context.local.as_deref()
            } else {
                context.xdg_data.as_deref()
            };
            push_candidate(&mut paths, base, &["crush", "crush.json"], Credential);
            push_candidate(&mut paths, base, &["crush"], Marker);
        }
        DetectedProviderId::Kimi => {
            push_candidate(
                &mut paths,
                context.kimi_code_home.as_deref(),
                &["credentials", "kimi-code.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                home,
                &[".kimi-code", "credentials", "kimi-code.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                context.kimi_share_dir.as_deref(),
                &["credentials", "kimi-code.json"],
                Credential,
            );
            push_candidate(
                &mut paths,
                home,
                &[".kimi", "credentials", "kimi-code.json"],
                Credential,
            );
        }
    }

    match context.platform {
        DiscoveryPlatform::Windows => {
            let roaming = context.roaming.as_deref();
            let local = context.local.as_deref();
            match provider {
                DetectedProviderId::Claude => {
                    for base in [roaming, local] {
                        push_candidate(
                            &mut paths,
                            base,
                            &["Claude", ".credentials.json"],
                            Credential,
                        );
                        push_candidate(
                            &mut paths,
                            base,
                            &["Claude", "claude-code", ".credentials.json"],
                            Credential,
                        );
                    }
                }
                DetectedProviderId::Codex => {
                    for base in [roaming, local] {
                        push_candidate(
                            &mut paths,
                            base,
                            &["OpenAI", "Codex", "auth.json"],
                            Credential,
                        );
                        push_candidate(&mut paths, base, &["Codex", "auth.json"], Credential);
                    }
                }
                DetectedProviderId::Antigravity => {
                    push_candidate(
                        &mut paths,
                        roaming,
                        &["Antigravity", "User", "globalStorage"],
                        Marker,
                    );
                }
                DetectedProviderId::GeminiCli => {}
                DetectedProviderId::Opencode => {
                    for base in [roaming, local] {
                        push_candidate(&mut paths, base, &["opencode", "auth.json"], Credential);
                        push_candidate(&mut paths, base, &["opencode"], Marker);
                    }
                }
                DetectedProviderId::Openrouter => {
                    for base in [roaming, local] {
                        push_candidate(
                            &mut paths,
                            base,
                            &["OpenRouter", "config.json"],
                            Credential,
                        );
                    }
                }
                DetectedProviderId::Grok
                | DetectedProviderId::Kimi
                | DetectedProviderId::Cursor
                | DetectedProviderId::Hermes
                | DetectedProviderId::Commandcode
                | DetectedProviderId::Copilot
                | DetectedProviderId::Amp
                | DetectedProviderId::Kiro
                | DetectedProviderId::Crush => {}
            }
        }
        DiscoveryPlatform::Macos => {
            let support = context.application_support.as_deref();
            match provider {
                DetectedProviderId::Antigravity => push_candidate(
                    &mut paths,
                    support,
                    &["Antigravity", "User", "globalStorage"],
                    Marker,
                ),
                DetectedProviderId::GeminiCli
                | DetectedProviderId::Grok
                | DetectedProviderId::Kimi
                | DetectedProviderId::Cursor
                | DetectedProviderId::Hermes
                | DetectedProviderId::Commandcode
                | DetectedProviderId::Copilot
                | DetectedProviderId::Amp
                | DetectedProviderId::Kiro
                | DetectedProviderId::Crush => {}
                DetectedProviderId::Claude
                | DetectedProviderId::Codex
                | DetectedProviderId::Opencode
                | DetectedProviderId::Openrouter => {
                    let directory = match provider {
                        DetectedProviderId::Claude => "Claude Code",
                        DetectedProviderId::Codex => "Codex",
                        DetectedProviderId::Opencode => "opencode",
                        DetectedProviderId::Openrouter => "OpenRouter",
                        DetectedProviderId::Antigravity
                        | DetectedProviderId::GeminiCli
                        | DetectedProviderId::Grok
                        | DetectedProviderId::Kimi
                        | DetectedProviderId::Cursor
                        | DetectedProviderId::Hermes
                        | DetectedProviderId::Commandcode
                        | DetectedProviderId::Copilot
                        | DetectedProviderId::Amp
                        | DetectedProviderId::Kiro
                        | DetectedProviderId::Crush => {
                            unreachable!()
                        }
                    };
                    let file = match provider {
                        DetectedProviderId::Claude => ".credentials.json",
                        DetectedProviderId::Codex | DetectedProviderId::Opencode => "auth.json",
                        DetectedProviderId::Openrouter => "config.json",
                        DetectedProviderId::Antigravity
                        | DetectedProviderId::GeminiCli
                        | DetectedProviderId::Grok
                        | DetectedProviderId::Kimi
                        | DetectedProviderId::Cursor
                        | DetectedProviderId::Hermes
                        | DetectedProviderId::Commandcode
                        | DetectedProviderId::Copilot
                        | DetectedProviderId::Amp
                        | DetectedProviderId::Kiro
                        | DetectedProviderId::Crush => {
                            unreachable!()
                        }
                    };
                    push_candidate(&mut paths, support, &[directory, file], Credential);
                    if provider == DetectedProviderId::Claude {
                        push_candidate(
                            &mut paths,
                            support,
                            &["Claude", ".credentials.json"],
                            Credential,
                        );
                    }
                }
            }
        }
        DiscoveryPlatform::Linux => {
            if !matches!(
                provider,
                DetectedProviderId::Antigravity
                    | DetectedProviderId::GeminiCli
                    | DetectedProviderId::Grok
                    | DetectedProviderId::Kimi
                    | DetectedProviderId::Hermes
                    | DetectedProviderId::Commandcode
                    | DetectedProviderId::Copilot
                    | DetectedProviderId::Amp
                    | DetectedProviderId::Kiro
                    | DetectedProviderId::Crush
            ) {
                let directory = provider.slug();
                let file = match provider {
                    DetectedProviderId::Claude => "credentials.json",
                    DetectedProviderId::Codex | DetectedProviderId::Opencode => "auth.json",
                    DetectedProviderId::Antigravity | DetectedProviderId::GeminiCli => {
                        unreachable!()
                    }
                    DetectedProviderId::Openrouter => "config.json",
                    DetectedProviderId::Grok
                    | DetectedProviderId::Kimi
                    | DetectedProviderId::Cursor
                    | DetectedProviderId::Hermes
                    | DetectedProviderId::Commandcode
                    | DetectedProviderId::Copilot
                    | DetectedProviderId::Amp
                    | DetectedProviderId::Kiro
                    | DetectedProviderId::Crush => unreachable!(),
                };
                push_candidate(
                    &mut paths,
                    context.xdg_config.as_deref(),
                    &[directory, file],
                    Credential,
                );
                push_candidate(
                    &mut paths,
                    context.xdg_data.as_deref(),
                    &[directory, file],
                    Credential,
                );
            }
        }
    }

    let mut seen = BTreeSet::new();
    paths.retain(|entry| seen.insert(entry.path.clone()));
    paths
}

/// Managed device logins use `CODEX_HOME` itself as the configuration folder,
/// so their credential is directly under `accounts/codex/<session>`. Keep the
/// registration bounded and accept only a real child directory of the managed
/// root. A package or a symlink planted beside it must not become an account.
fn managed_codex_candidates(root: Option<&Path>, completed: Option<&Path>) -> Vec<CandidatePath> {
    let Some(root) = root else {
        return Vec::new();
    };
    let Ok(resolved_root) = fs::canonicalize(root) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    let limit = MAX_MANAGED_CODEX_ACCOUNTS - usize::from(completed.is_some());
    // Empty attempts cost no account places. Bound the directory walk as at
    // startup and keep the existing cap on paths resolved for registration.
    let mut remaining = MAX_MANAGED_CODEX_ACCOUNTS * 2;
    for entry in entries.take(MAX_DIRECTORY_ENTRIES).flatten() {
        if found.len() >= limit || remaining == 0 {
            break;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.is_empty()
            || name.len() > 64
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.file_type().is_symlink() || is_reparse_point(&path) || !metadata.is_dir() {
            continue;
        }
        let auth = path.join("auth.json");
        if !fs::symlink_metadata(path.join(PENDING_LOGIN_MARKER))
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        {
            continue;
        }
        if !fs::symlink_metadata(&auth).is_ok_and(|m| m.is_file() && m.len() > 0) || is_reparse_point(&auth) {
            continue;
        }
        remaining -= 1;
        let Ok(resolved) = fs::canonicalize(&path) else {
            continue;
        };
        if resolved.parent() != Some(resolved_root.as_path()) || Some(resolved.as_path()) == completed {
            continue;
        }
        found.push(CandidatePath {
            path: auth,
            kind: CandidateKind::Credential,
        });
    }
    found.sort_by(|left, right| left.path.cmp(&right.path));
    found
}

fn profile_prefix(provider: DetectedProviderId) -> Option<(&'static str, &'static str)> {
    match provider {
        DetectedProviderId::Claude => Some((".claude", ".credentials.json")),
        DetectedProviderId::Codex => Some((".codex", "auth.json")),
        DetectedProviderId::Antigravity
        | DetectedProviderId::GeminiCli
        | DetectedProviderId::Opencode
        | DetectedProviderId::Openrouter
        | DetectedProviderId::Grok
        | DetectedProviderId::Kimi
        | DetectedProviderId::Cursor
        | DetectedProviderId::Hermes
        | DetectedProviderId::Commandcode
        | DetectedProviderId::Copilot
        | DetectedProviderId::Amp
        | DetectedProviderId::Kiro
        | DetectedProviderId::Crush => None,
    }
}

fn profile_candidates(provider: DetectedProviderId, home: Option<&Path>) -> Vec<CandidatePath> {
    let Some((prefix, file)) = profile_prefix(provider) else {
        return Vec::new();
    };
    let Some(home) = home else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(home) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.flatten().take(MAX_PROFILE_DIRECTORIES * 4) {
        if found.len() >= MAX_PROFILE_DIRECTORIES {
            break;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let is_profile = name == prefix
            || name
                .strip_prefix(prefix)
                .is_some_and(|suffix| suffix.starts_with('-') || suffix.starts_with('_'));
        if !is_profile {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            continue;
        }
        found.push(CandidatePath {
            path: path.join(file),
            kind: CandidateKind::Credential,
        });
    }
    found.sort_by(|left, right| left.path.cmp(&right.path));
    found
}

fn safe_path_present(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| !metadata.file_type().is_symlink())
}

fn install_root_specs(
    provider: DetectedProviderId,
    platform: DiscoveryPlatform,
) -> &'static [&'static str] {
    match provider {
        DetectedProviderId::Codex => match platform {
            DiscoveryPlatform::Windows => CODEX_INSTALL_ROOTS_WINDOWS,
            DiscoveryPlatform::Macos => CODEX_INSTALL_ROOTS_MACOS,
            DiscoveryPlatform::Linux => CODEX_INSTALL_ROOTS_LINUX,
        },
        DetectedProviderId::Claude => match platform {
            DiscoveryPlatform::Windows => CLAUDE_INSTALL_ROOTS_WINDOWS,
            DiscoveryPlatform::Macos => CLAUDE_INSTALL_ROOTS_MACOS,
            DiscoveryPlatform::Linux => CLAUDE_INSTALL_ROOTS_LINUX,
        },
        DetectedProviderId::GeminiCli => match platform {
            DiscoveryPlatform::Windows => GEMINI_INSTALL_ROOTS_WINDOWS,
            DiscoveryPlatform::Macos => GEMINI_INSTALL_ROOTS_MACOS,
            DiscoveryPlatform::Linux => GEMINI_INSTALL_ROOTS_LINUX,
        },
        DetectedProviderId::Grok => match platform {
            DiscoveryPlatform::Windows => GROK_INSTALL_ROOTS_WINDOWS,
            DiscoveryPlatform::Macos => GROK_INSTALL_ROOTS_MACOS,
            DiscoveryPlatform::Linux => GROK_INSTALL_ROOTS_LINUX,
        },
        DetectedProviderId::Kimi => match platform {
            DiscoveryPlatform::Windows => KIMI_INSTALL_ROOTS_WINDOWS,
            DiscoveryPlatform::Macos => KIMI_INSTALL_ROOTS_MACOS,
            DiscoveryPlatform::Linux => KIMI_INSTALL_ROOTS_LINUX,
        },
        DetectedProviderId::Antigravity
        | DetectedProviderId::Opencode
        | DetectedProviderId::Openrouter
        | DetectedProviderId::Cursor
        | DetectedProviderId::Hermes
        | DetectedProviderId::Commandcode
        | DetectedProviderId::Copilot
        | DetectedProviderId::Amp
        | DetectedProviderId::Kiro
        | DetectedProviderId::Crush => &[],
    }
}

fn antigravity_roots(context: &DiscoveryContext) -> Vec<PathBuf> {
    let _ = context;
    Vec::new()
}

fn provider_install_roots(
    provider: DetectedProviderId,
    context: &DiscoveryContext,
) -> Vec<PathBuf> {
    let mut roots = antigravity_roots(context);
    for spec in install_root_specs(provider, context.platform) {
        let (base, relative) = spec.split_once('/').unwrap_or((spec, ""));
        let Some(base_path) = spec_base(context, base) else {
            continue;
        };
        /* The base is the system's own folder, taken where it really is; the
        layout folders below it are checked as written, so a link among them
        never carries the trust elsewhere (`validated_executable_in_roots`). */
        let Some(mut root) = canonical_existing_path(base_path) else {
            continue;
        };
        for component in Path::new(relative).components() {
            if let Component::Normal(value) = component {
                root.push(value);
            }
        }
        roots.push(root);
    }
    roots.extend(configured_install_roots(context));
    roots
}

/// Largest npm style config file read for a prefix or a global folder.
const MAX_NPM_CONFIG_BYTES: u64 = 65_536;

/// The folders a person configured for npm and pnpm on Windows: the npm
/// `prefix` and the pnpm `global-dir`. A configured folder holds the shims
/// and the package tree a layout uses, so it is accepted like a default one.
/// Only a configured folder is added: pnpm's default global folder sits in
/// pnpm's home, whose own root already covers it.
fn configured_install_roots(context: &DiscoveryContext) -> Vec<PathBuf> {
    if context.platform != DiscoveryPlatform::Windows {
        return Vec::new();
    }
    let npmrc = context.home.as_deref().map(|home| home.join(".npmrc"));
    npmrc
        .as_deref()
        .and_then(|file| configured_directory(file, "prefix"))
        .into_iter()
        .chain(configured_pnpm_global_dir(context))
        .collect()
}

/// One folder an npm style config file names (`key=value`, the last one
/// winning), read bounded and never through a link. Only an absolute path is
/// taken; a relative or variable value is not resolved.
fn configured_directory(file: &Path, key: &str) -> Option<PathBuf> {
    let text = fsx::bounded_read_up_to(file, MAX_NPM_CONFIG_BYTES)?;
    text.lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(name, _)| name.trim() == key)
        .map(|(_, value)| PathBuf::from(value.trim().trim_matches('"')))
        .last()
        .filter(|path| path.is_absolute())
}

/// pnpm's `global-dir` as a person configured it: in `.npmrc`, else in
/// pnpm's own config file.
fn configured_pnpm_global_dir(context: &DiscoveryContext) -> Option<PathBuf> {
    let pnpm = context.local.as_deref()?.join("pnpm");
    context
        .home
        .as_deref()
        .and_then(|home| configured_directory(&home.join(".npmrc"), "global-dir"))
        .or_else(|| configured_directory(&pnpm.join("config").join("rc"), "global-dir"))
}

/// pnpm's global folder: the configured one, else `global` under pnpm's home.
fn pnpm_global_dir(context: &DiscoveryContext) -> Option<PathBuf> {
    configured_pnpm_global_dir(context).or_else(|| Some(pnpm_home(context)?.join("global")))
}

/// Volta's home, whose `bin` holds its shims and `tools/image` the packages
/// they name: under the local application data on Windows, `~/.volta` on
/// macOS.
fn volta_home(context: &DiscoveryContext) -> Option<PathBuf> {
    match context.platform {
        DiscoveryPlatform::Windows => windows_folder(context, &["Volta"]),
        DiscoveryPlatform::Macos => context.home.as_deref().map(|home| home.join(".volta")),
        DiscoveryPlatform::Linux => None,
    }
}

/// pnpm's home, which holds its shims and its default global folder: under
/// the local application data on Windows, `~/Library/pnpm` on macOS.
fn pnpm_home(context: &DiscoveryContext) -> Option<PathBuf> {
    match context.platform {
        DiscoveryPlatform::Windows => windows_folder(context, &["pnpm"]),
        DiscoveryPlatform::Macos => context
            .home
            .as_deref()
            .map(|home| home.join("Library").join("pnpm")),
        DiscoveryPlatform::Linux => None,
    }
}

/// Homebrew's own link for Codex on macOS: `<prefix>/bin/codex` pointing into
/// that prefix's keg or cask of the package named codex, which stands for the
/// package as npm's official launcher does.
fn homebrew_codex_link(context: &DiscoveryContext, directory: &Path, resolved: &Path) -> bool {
    context.platform == DiscoveryPlatform::Macos
        && HOMEBREW_PREFIXES
            .iter()
            .filter_map(|prefix| spec_path(context, prefix))
            .any(|prefix| {
                same_directory(directory, &prefix.join("bin"))
                    && canonical_existing_path(&prefix).is_some_and(|prefix| {
                        ["Cellar", "Caskroom"]
                            .iter()
                            .any(|kegs| resolved.starts_with(prefix.join(kegs).join("codex")))
                    })
            })
}

/// Whether `directory` is `expected`, compared by their real paths.
fn same_directory(directory: &Path, expected: &Path) -> bool {
    canonical_existing_path(expected)
        .is_some_and(|expected| canonical_existing_path(directory) == Some(expected))
}

/// A folder under the local application data, Windows only: where Volta,
/// pnpm and winget keep the shims and links that point at their packages.
fn windows_folder(context: &DiscoveryContext, parts: &[&str]) -> Option<PathBuf> {
    if context.platform != DiscoveryPlatform::Windows {
        return None;
    }
    let mut folder = context.local.as_deref()?.to_path_buf();
    folder.extend(parts);
    Some(folder)
}

/// winget keeps one symbolic link per command in its Links folder. The link
/// is never run: its target is, and only once validated like any other file.
fn winget_link_target(context: &DiscoveryContext, path: &Path) -> Option<PathBuf> {
    if !fs::symlink_metadata(path).ok()?.file_type().is_symlink() {
        return None;
    }
    let links = windows_folder(context, &["Microsoft", "WinGet", "Links"])?;
    same_directory(path.parent()?, &links)
        .then(|| canonical_existing_path(path))
        .flatten()
}

#[cfg(windows)]
fn is_reparse_point(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt as _;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    fs::symlink_metadata(path)
        .is_ok_and(|metadata| metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

#[cfg(not(windows))]
fn is_reparse_point(_path: &Path) -> bool {
    false
}

fn path_components_are_real_directory(path: &Path) -> bool {
    let mut current = PathBuf::new();
    for component in path.components() {
        if matches!(component, Component::ParentDir) {
            return false;
        }
        current.push(component.as_os_str());
        if matches!(component, Component::Normal(_)) {
            let Ok(metadata) = fs::symlink_metadata(&current) else {
                return false;
            };
            if metadata.file_type().is_symlink() || is_reparse_point(&current) || !metadata.is_dir()
            {
                return false;
            }
        }
    }
    true
}

fn normalize_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let path = path.to_string_lossy();
        if let Some(path) = path.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{path}"));
        }
        if let Some(path) = path.strip_prefix(r"\\?\") {
            return PathBuf::from(path);
        }
    }
    path
}

fn canonical_existing_path(path: &Path) -> Option<PathBuf> {
    fs::canonicalize(path).ok().map(normalize_verbatim_prefix)
}

/// Resolve an executable and prove that its real file remains inside one of
/// the caller's trusted install directories. The caller owns the directory
/// list because each vendor has a different canonical installation contract.
pub(crate) fn validated_executable_in_roots(path: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    if !(path.is_absolute() || path.has_root())
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return None;
    }
    let metadata = fs::symlink_metadata(path).ok()?;
    if is_reparse_point(path) {
        return None;
    }
    if !metadata.is_file() && !metadata.file_type().is_symlink() {
        return None;
    }
    let resolved = canonical_existing_path(path)?;
    if !fs::metadata(&resolved).is_ok_and(|metadata| metadata.is_file()) {
        return None;
    }
    /* Each root is checked as written, before it is resolved: resolving
    first would follow a link standing in for a root and trust wherever it
    points. */
    roots
        .iter()
        .filter(|root| path_components_are_real_directory(root))
        .filter_map(|root| canonical_existing_path(root))
        .any(|root| resolved.starts_with(root))
        .then_some(resolved)
}

/// Resolve an executable launcher before accepting it. POSIX package managers
/// conventionally put a symbolic link in `bin/`; its target is accepted only
/// when canonicalization keeps it inside a trusted vendor install root. The
/// canonical target is returned, so a later process start does not follow the
/// launcher path again. A launcher outside those roots is never run and never
/// used for metadata.
fn validated_launcher(
    provider: DetectedProviderId,
    context: &DiscoveryContext,
    path: &Path,
) -> Option<PathBuf> {
    let target = winget_link_target(context, path);
    let path = target.as_deref().unwrap_or(path);
    // Most PATH entries hold nothing by this name: no roots to work out then.
    fs::symlink_metadata(path).ok()?;
    validated_executable_in_roots(path, &provider_install_roots(provider, context))
}

fn executable_names(provider: DetectedProviderId, platform: DiscoveryPlatform) -> Vec<String> {
    let base = match provider {
        DetectedProviderId::Claude => "claude",
        DetectedProviderId::Codex => "codex",
        DetectedProviderId::Antigravity => "antigravity",
        DetectedProviderId::GeminiCli => "gemini",
        DetectedProviderId::Opencode => "opencode",
        DetectedProviderId::Openrouter => "openrouter",
        DetectedProviderId::Grok => "grok",
        DetectedProviderId::Kimi => "kimi",
        DetectedProviderId::Cursor => "cursor",
        DetectedProviderId::Hermes | DetectedProviderId::Commandcode
        | DetectedProviderId::Copilot | DetectedProviderId::Amp
        | DetectedProviderId::Kiro | DetectedProviderId::Crush => return Vec::new(),
    };
    if platform == DiscoveryPlatform::Windows {
        [".exe", ".cmd", ".bat"]
            .into_iter()
            .map(|suffix| format!("{base}{suffix}"))
            .collect()
    } else {
        vec![base.to_string()]
    }
}

/// The directory names a Kimi Code installation is unpacked under.
///
/// The npm package, the standalone install and the shim all put the binary
/// inside a directory that carries the product's own name, which is what
/// separates it from another product that named its binary `kimi`.
///
/// `kimi-cli` is here because a `uv tool install` names the tool directory
/// after the distribution rather than the product, and `kimi code` because an
/// installer that unpacks into a folder a human named writes the words with a
/// space. The comparison is lower cased, so the capitalisation does not matter.
const KIMI_CODE_DIRECTORY_NAMES: [&str; 5] = [
    "kimi-code",
    "kimi_code",
    "kimicode",
    "kimi-cli",
    "kimi code",
];

/// Whether this directory sits inside a Kimi Code installation.
fn inside_kimi_code_installation(directory: &Path) -> bool {
    directory.components().any(|component| {
        let name = component.as_os_str().to_string_lossy().to_ascii_lowercase();
        KIMI_CODE_DIRECTORY_NAMES.contains(&name.as_str())
    })
}

/// Whether Kimi Code has written its own profile on this machine.
///
/// The profile is written on first run, before any sign in, so it corroborates
/// an installed but logged out CLI as well as a signed in one. `~/.kimi` is
/// deliberately NOT here: it is the legacy directory, its name is the one
/// another product can share, and the legacy credential file inside it is
/// already a candidate path in its own right.
fn kimi_code_profile_present(context: &DiscoveryContext) -> bool {
    [
        context.kimi_code_home.clone(),
        context.kimi_share_dir.clone(),
        context.home.as_deref().map(|home| home.join(".kimi-code")),
    ]
    .into_iter()
    .flatten()
    .any(|path| safe_path_present(&path))
}

/// Whether this provider's own command line client is on the PATH.
///
/// FINDING F-205. A name is not an identity. Every provider here was accepted
/// on the NAME of a binary in a PATH directory, and `kimi` on this machine is
/// Hermes Agent, an unrelated product that happens to share the word. Kimi
/// Code was therefore reported installed, with a sign in offered for a CLI
/// that had never been there, and the account list said the login was the
/// missing part rather than the product.
///
/// So the name of the Kimi binary now has to be corroborated: it either sits
/// inside an installation named after the product, or the product's own
/// profile exists on this machine. Nothing is executed and no version is
/// asked for, because running a stranger's binary to find out whose it is
/// costs more than the question is worth. Every other provider keeps the name
/// rule, which their own names have not collided under.
fn executable_present(provider: DetectedProviderId, context: &DiscoveryContext) -> bool {
    let names = executable_names(provider, context.platform);
    let corroborated = provider != DetectedProviderId::Kimi || kimi_code_profile_present(context);
    context.path_entries.iter().any(|directory| {
        names
            .iter()
            .any(|name| validated_launcher(provider, context, &directory.join(name)).is_some())
            && (corroborated || inside_kimi_code_installation(directory))
    })
}

/// Where a client's own package metadata sits, relative to the directory its
/// executable was found in.
///
/// A shim in `bin/` with the manifest one level up is the npm layout, and a
/// manifest beside the binary is the flat one. Nothing deeper is walked: this
/// is a lookup for a version a client already published about itself, not a
/// search of the filesystem.
const CLIENT_MANIFEST_PATHS: [&[&str]; 2] = [&["package.json"], &["..", "package.json"]];

/// Longest version string accepted, matching `valid_client_version` in
/// `net.rs`, which is the boundary that decides whether one may be sent.
const MAX_CLIENT_VERSION_BYTES: usize = 32;

/// The version of a provider's installed client, when the installation states
/// one, and nothing when it does not.
///
/// Read from the package metadata the client ships beside its own executable,
/// never by RUNNING it: the same rule finding F-205 settled, since executing
/// a binary to ask whose it is costs more than the question is worth. Absent,
/// unreadable, or malformed metadata is `None`, and a caller that wanted to
/// state a version omits the claim instead of inventing one.
fn installed_client_version(
    provider: DetectedProviderId,
    context: &DiscoveryContext,
) -> Option<String> {
    let names = executable_names(provider, context.platform);
    for directory in &context.path_entries {
        let launcher = names
            .iter()
            .find_map(|name| validated_launcher(provider, context, &directory.join(name)));
        let Some(launcher) = launcher else {
            continue;
        };
        for manifest in client_manifest_candidates(provider, directory, &launcher) {
            if let Some(version) = manifest_version(provider, &manifest) {
                return Some(version);
            }
        }
    }
    None
}

/// Where a provider's installed client actually is, when it is installed.
///
/// The first entry on the search path that holds one. A symbolic launcher is
/// returned as its canonical regular target, which is the same rule every
/// other read in this module applies. A caller never supplies a path: an
/// executable this product runs is one it found itself.
fn installed_executable(
    provider: DetectedProviderId,
    context: &DiscoveryContext,
) -> Option<PathBuf> {
    let names = executable_names(provider, context.platform);
    for directory in &context.path_entries {
        for name in &names {
            let candidate = directory.join(name);
            if program::executable(&candidate).is_none() {
                continue;
            }
            // A winget link stands for its target from here on.
            let candidate = winget_link_target(context, &candidate).unwrap_or(candidate);
            if let Some(resolved) = validated_launcher(provider, context, &candidate) {
                if provider == DetectedProviderId::Codex {
                    let executable_is_link = fs::symlink_metadata(&candidate)
                        .is_ok_and(|metadata| metadata.file_type().is_symlink());
                    let extension = resolved
                        .extension()
                        .map(|extension| extension.to_string_lossy().to_ascii_lowercase());
                    let is_npm_launcher = executable_is_link && is_official_codex_launcher(&resolved);
                    /* A shim only names a package, so it is mapped to that
                    package's native binary and never run itself: npm's `.cmd`
                    and `.bat` on Windows, Volta's shims, and pnpm's script on
                    macOS. */
                    let is_shim = matches!(extension.as_deref(), Some("cmd" | "bat"))
                        || volta_home(context)
                            .is_some_and(|volta| same_directory(directory, &volta.join("bin")))
                        || (context.platform == DiscoveryPlatform::Macos
                            && pnpm_home(context)
                                .is_some_and(|pnpm| same_directory(directory, &pnpm)));
                    let is_homebrew_link =
                        executable_is_link && homebrew_codex_link(context, directory, &resolved);
                    if executable_is_link && !is_npm_launcher && !is_shim && !is_homebrew_link {
                        continue;
                    }
                    if is_npm_launcher || is_shim {
                        if let Some(native) = codex_native_executable(directory, &resolved, context)
                        {
                            return Some(native);
                        }
                    }
                    if (executable_is_link && !is_homebrew_link)
                        || is_shim
                        || matches!(extension.as_deref(), Some("js"))
                    {
                        continue;
                    }
                }
                return Some(resolved);
            }
        }
    }
    None
}

fn codex_native_executable(
    path_directory: &Path,
    launcher: &Path,
    context: &DiscoveryContext,
) -> Option<PathBuf> {
    let (platform, arch, triple, executable_name) = codex_native_layout(context.platform);
    let package = format!("codex-{platform}-{arch}");
    let roots = provider_install_roots(DetectedProviderId::Codex, context);
    for package_root in codex_package_roots(path_directory, launcher, context) {
        /* pnpm links the package out of its store, and the platform package
        sits beside the real folder there, never beside the link. */
        let Some(package_root) = canonical_existing_path(&package_root) else {
            continue;
        };
        let Some(package_parent) = package_root.parent() else {
            continue;
        };
        for vendor in [
            package_root.join("vendor").join(triple),
            package_root
                .join("node_modules")
                .join("@openai")
                .join(&package)
                .join("vendor")
                .join(triple),
            package_parent.join(&package).join("vendor").join(triple),
        ] {
            for binary_directory in ["codex", "bin"] {
                let candidate = vendor.join(binary_directory).join(executable_name);
                if let Some(native) = validated_executable_in_roots(&candidate, &roots)
                    .filter(|file| program::executable(file).is_some())
                {
                    return Some(native);
                }
            }
        }
    }
    None
}

/// npm's official Codex launcher, `node_modules/@openai/codex/bin/codex.js`,
/// matched by whole path components so no lookalike folder passes.
fn is_official_codex_launcher(path: &Path) -> bool {
    path.ends_with(
        Path::new("node_modules")
            .join("@openai")
            .join("codex")
            .join("bin")
            .join("codex.js"),
    )
}

/// Where the `@openai/codex` package a launcher starts really lives, by
/// layout: the package of npm's official launcher; Volta's package image for a
/// Volta shim; pnpm's global folders for a pnpm shim; and the shim's own
/// prefix for npm, nvm windows, fnm and scoop, whose prefix holds shims and
/// packages. A script that is not the official launcher names nothing: a shim
/// pointing at one resolves only through its manager's tree (Astra 2.1.7,
/// finding 1).
fn codex_package_roots(
    path_directory: &Path,
    launcher: &Path,
    context: &DiscoveryContext,
) -> Vec<PathBuf> {
    let package = |prefix: &Path| prefix.join("node_modules").join("@openai").join("codex");
    if is_official_codex_launcher(launcher) {
        return launcher
            .parent()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .into_iter()
            .collect();
    }
    if let Some(volta) = volta_home(context) {
        if same_directory(path_directory, &volta.join("bin")) {
            let mut image = volta;
            image.extend(["tools", "image", "packages", "@openai", "codex"]);
            // An npm prefix on macOS keeps its packages under `lib`.
            if context.platform == DiscoveryPlatform::Macos {
                image.push("lib");
            }
            return vec![package(&image)];
        }
    }
    if let Some(pnpm) = pnpm_home(context) {
        if same_directory(path_directory, &pnpm) {
            return pnpm_global_dir(context)
                .and_then(|global| fs::read_dir(global).ok())
                .into_iter()
                .flatten()
                .flatten()
                .map(|entry| package(&entry.path()))
                .collect();
        }
    }
    vec![package(path_directory)]
}

fn codex_native_layout(
    platform: DiscoveryPlatform,
) -> (&'static str, &'static str, &'static str, &'static str) {
    let arm = std::env::consts::ARCH == "aarch64";
    match platform {
        DiscoveryPlatform::Windows => (
            "win32",
            if arm { "arm64" } else { "x64" },
            if arm {
                "aarch64-pc-windows-msvc"
            } else {
                "x86_64-pc-windows-msvc"
            },
            "codex.exe",
        ),
        DiscoveryPlatform::Macos => (
            "darwin",
            if arm { "arm64" } else { "x64" },
            if arm {
                "aarch64-apple-darwin"
            } else {
                "x86_64-apple-darwin"
            },
            "codex",
        ),
        DiscoveryPlatform::Linux => (
            "linux",
            if arm { "arm64" } else { "x64" },
            if arm {
                "aarch64-unknown-linux-musl"
            } else {
                "x86_64-unknown-linux-musl"
            },
            "codex",
        ),
    }
}

fn package_name(provider: DetectedProviderId) -> Option<&'static str> {
    match provider {
        DetectedProviderId::Claude => Some("@anthropic-ai/claude-code"),
        DetectedProviderId::Codex => Some("@openai/codex"),
        DetectedProviderId::GeminiCli => Some("@google/gemini-cli"),
        DetectedProviderId::Opencode => Some("opencode-ai"),
        DetectedProviderId::Grok => Some("@xai-official/grok"),
        DetectedProviderId::Kimi => Some("@moonshot-ai/kimi-code"),
        DetectedProviderId::Antigravity
        | DetectedProviderId::Openrouter
        | DetectedProviderId::Cursor
        | DetectedProviderId::Hermes
        | DetectedProviderId::Commandcode
        | DetectedProviderId::Copilot
        | DetectedProviderId::Amp
        | DetectedProviderId::Kiro
        | DetectedProviderId::Crush => None,
    }
}

/// Find the package manifest for both common npm layouts. The resolved POSIX
/// target lets the search walk up from a package's `bin` directory, while the
/// explicit `node_modules` candidates cover Windows command shims whose text
/// launcher does not expose a filesystem target to Rust.
fn client_manifest_candidates(
    provider: DetectedProviderId,
    directory: &Path,
    launcher: &Path,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    for relative in CLIENT_MANIFEST_PATHS {
        let mut manifest = directory.to_path_buf();
        for part in relative {
            manifest.push(part);
        }
        candidates.push(manifest);
    }

    let mut roots = vec![directory.to_path_buf()];
    if let Some(parent) = launcher.parent() {
        if !roots.iter().any(|root| root == parent) {
            roots.push(parent.to_path_buf());
        }
    }
    if let Some(parent) = launcher
        .canonicalize()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
    {
        if !roots.iter().any(|root| root == &parent) {
            roots.push(parent);
        }
    }

    let package = package_name(provider);
    for mut root in roots {
        for _ in 0..=6 {
            if let Some(package) = package {
                candidates.push(root.join("node_modules").join(package).join("package.json"));
            }
            candidates.push(root.join("package.json"));
            let Some(parent) = root.parent() else {
                break;
            };
            if parent == root {
                break;
            }
            root = parent.to_path_buf();
        }
    }

    let mut unique = BTreeSet::new();
    candidates.retain(|path| unique.insert(path.clone()));
    candidates
}

fn manifest_version(provider: DetectedProviderId, path: &Path) -> Option<String> {
    let raw = fsx::bounded_read(path)?;
    let manifest = serde_json::from_str::<Value>(&raw).ok()?;
    let package = package_name(provider)?;
    if manifest.get("name")?.as_str()? != package {
        return None;
    }
    let version = manifest.get("version")?.as_str()?.trim().to_string();
    let shaped = !version.is_empty()
        && version.len() <= MAX_CLIENT_VERSION_BYTES
        && version
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && version
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_' | b'+'));
    shaped.then_some(version)
}

fn valid_secret(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= MAX_TOKEN_BYTES
        && !value.chars().any(char::is_control)
}

fn valid_identity(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= MAX_IDENTITY_BYTES
        && !value.chars().any(char::is_control)
}

fn string_field<'a>(object: &'a Map<String, Value>, names: &[&str]) -> Option<&'a str> {
    names
        .iter()
        .find_map(|name| object.get(*name).and_then(Value::as_str))
        .filter(|value| valid_identity(value))
}

fn nested_object<'a>(
    object: &'a Map<String, Value>,
    names: &[&str],
) -> Option<&'a Map<String, Value>> {
    names
        .iter()
        .find_map(|name| object.get(*name).and_then(Value::as_object))
}

fn epoch_milliseconds(value: &Value) -> Option<u64> {
    if let Some(text) = value.as_str() {
        return epoch_ms_from_rfc3339(text);
    }
    let number = match value.as_u64() {
        Some(number) => number,
        None => {
            let number = value.as_f64()?;
            if !number.is_finite() || number < 0.0 || number.fract() != 0.0 {
                return None;
            }
            number as u64
        }
    };
    let milliseconds = if number < 10_000_000_000 {
        number.checked_mul(1_000)?
    } else {
        number
    };
    (milliseconds <= 4_102_444_800_000).then_some(milliseconds)
}

fn expiry_field(object: &Map<String, Value>) -> Option<u64> {
    [
        "expiresAt",
        "expires_at",
        "expiry_date",
        "expires",
        "expiration",
    ]
    .iter()
    .find_map(|name| object.get(*name).and_then(epoch_milliseconds))
}

fn base64url_value(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

fn decode_base64url(input: &str) -> Option<Vec<u8>> {
    if input.is_empty() || input.len() > 32_768 {
        return None;
    }
    let mut output = Vec::with_capacity(input.len() * 3 / 4);
    let mut accumulator = 0u32;
    let mut bits = 0u8;
    for byte in input.bytes().take_while(|byte| *byte != b'=') {
        accumulator = (accumulator << 6) | u32::from(base64url_value(byte)?);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            output.push(((accumulator >> bits) & 0xff) as u8);
        }
    }
    Some(output)
}

fn jwt_claims(token: &str) -> Option<Map<String, Value>> {
    let mut segments = token.split('.');
    let _header = segments.next()?;
    let payload = segments.next()?;
    let _signature = segments.next()?;
    if segments.next().is_some() {
        return None;
    }
    let decoded = decode_base64url(payload)?;
    serde_json::from_slice::<Value>(&decoded)
        .ok()?
        .as_object()
        .cloned()
}

#[derive(Clone)]
struct IdentityHint {
    value: String,
    email: Option<String>,
}

/// Largest `.claude.json` read for its account block. Claude Code keeps
/// project history in the same file, so it outgrows the state bound on a
/// working machine. TypeScript twin: `CLAUDE_METADATA_MAX_BYTES`.
const CLAUDE_METADATA_MAX_BYTES: u64 = 16 * 1_048_576;
const ANTIGRAVITY_SETTINGS_MAX_BYTES: u64 = 65_536;

fn antigravity_statusline_state(context: &DiscoveryContext) -> Option<AntigravityStatuslineState> {
    let Some(home) = context.home.as_deref() else {
        return None;
    };
    let path = home.join(".gemini").join("antigravity-cli").join("settings.json");
    let Some(raw) = fsx::bounded_read_up_to(&path, ANTIGRAVITY_SETTINGS_MAX_BYTES) else {
        return None;
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return None;
    };
    let value = root.get("statusLine")?;
    let command = value
        .as_str()
        .or_else(|| value.as_object()?.get("command")?.as_str())?;
    let owned = {
        let normalized = command.to_ascii_lowercase();
        normalized.contains("openlimiter")
            && normalized.contains("statusline")
            && normalized.contains("antigravity")
    };
    if !owned {
        return None;
    }
    let Some(object) = value.as_object() else {
        return Some(AntigravityStatuslineState::Legacy);
    };
    if object.get("type").and_then(Value::as_str) != Some("command") {
        return Some(AntigravityStatuslineState::Legacy);
    }
    if object.get("enabled").and_then(Value::as_bool) == Some(false) {
        return Some(AntigravityStatuslineState::Disabled);
    }
    Some(AntigravityStatuslineState::Configured)
}

/// The account a Claude config directory is signed in to.
///
/// Claude Code writes `.claude.json` INSIDE the directory a session names in
/// CLAUDE_CONFIG_DIR, and beside `~/.claude` otherwise. The first file that
/// exists decides, so a config never borrows a neighbour's account.
/// TypeScript twin: `claudeMetadataIdentity` in `credentials.ts`.
fn claude_identity_hint(credential_path: &Path) -> Option<IdentityHint> {
    let directory = credential_path.parent()?;
    let mut files = vec![directory.join(".claude.json")];
    if let Some(name) = directory
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| name.starts_with(".claude"))
    {
        files.extend(directory.parent().map(|parent| parent.join(format!("{name}.json"))));
    }
    let metadata_path = files
        .into_iter()
        .find(|file| fs::symlink_metadata(file).is_ok())?;
    let raw = Zeroizing::new(fsx::bounded_read_up_to(
        &metadata_path,
        CLAUDE_METADATA_MAX_BYTES,
    )?);
    let root: Value = serde_json::from_str(&raw).ok()?;
    let account = root.get("oauthAccount")?.as_object()?;
    let value = string_field(
        account,
        &[
            "accountUuid",
            "account_id",
            "accountId",
            "user_id",
            "userId",
        ],
    )?;
    let email = string_field(account, &["emailAddress", "email"]).map(str::to_string);
    Some(IdentityHint {
        value: value.to_string(),
        email,
    })
}

struct ParsedCredential {
    token: Zeroizing<String>,
    provider_account_id: Option<String>,
    identity_material: String,
    label_hint: Option<String>,
    expires_at_ms: Option<u64>,
    identity_quality: IdentityQuality,
}

fn account_objects(
    provider: DetectedProviderId,
    root: &Map<String, Value>,
) -> Vec<&Map<String, Value>> {
    let mut objects = Vec::new();
    if provider == DetectedProviderId::Grok {
        objects.extend(
            root.values()
                .take(MAX_ACCOUNTS_PER_FILE)
                .filter_map(Value::as_object),
        );
    }
    if let Some(entries) = root.get("accounts").and_then(Value::as_array) {
        objects.extend(
            entries
                .iter()
                .take(MAX_ACCOUNTS_PER_FILE)
                .filter_map(Value::as_object),
        );
    }
    if let Some(entries) = root.get("profiles").and_then(Value::as_object) {
        objects.extend(
            entries
                .values()
                .take(MAX_ACCOUNTS_PER_FILE.saturating_sub(objects.len()))
                .filter_map(Value::as_object),
        );
    }
    if objects.is_empty() {
        objects.push(root);
    }
    objects
}

fn token_object<'a>(
    provider: DetectedProviderId,
    account: &'a Map<String, Value>,
) -> &'a Map<String, Value> {
    let names: &[&str] = match provider {
        DetectedProviderId::Claude => &["claudeAiOauth", "oauth", "credentials"],
        DetectedProviderId::Codex => &["tokens", "oauth", "credentials"],
        DetectedProviderId::Antigravity => &["oauth", "token", "tokens", "credentials"],
        DetectedProviderId::GeminiCli => &["oauth", "tokens", "credentials"],
        DetectedProviderId::Opencode => &[],
        DetectedProviderId::Openrouter => &["openrouter", "credentials"],
        DetectedProviderId::Grok => &["auth", "credentials"],
        DetectedProviderId::Kimi => &["oauth", "credentials"],
        DetectedProviderId::Cursor
        | DetectedProviderId::Hermes
        | DetectedProviderId::Commandcode
        | DetectedProviderId::Copilot
        | DetectedProviderId::Amp
        | DetectedProviderId::Kiro
        | DetectedProviderId::Crush => &[],
    };
    nested_object(account, names).unwrap_or(account)
}

fn access_token<'a>(
    provider: DetectedProviderId,
    object: &'a Map<String, Value>,
) -> Option<&'a str> {
    let names: &[&str] = match provider {
        DetectedProviderId::Claude => &["accessToken", "access_token", "token"],
        DetectedProviderId::Codex => &["access_token", "accessToken"],
        DetectedProviderId::Antigravity => &["access_token", "accessToken", "token"],
        DetectedProviderId::GeminiCli => &["access_token", "accessToken"],
        DetectedProviderId::Opencode => &[],
        DetectedProviderId::Openrouter => &["api_key", "apiKey", "key", "OPENROUTER_API_KEY"],
        DetectedProviderId::Grok => &["key", "access_token", "accessToken"],
        DetectedProviderId::Kimi => &["access_token", "accessToken"],
        DetectedProviderId::Cursor
        | DetectedProviderId::Hermes
        | DetectedProviderId::Commandcode
        | DetectedProviderId::Copilot
        | DetectedProviderId::Amp
        | DetectedProviderId::Kiro
        | DetectedProviderId::Crush => &[],
    };
    names
        .iter()
        .find_map(|name| object.get(*name).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| valid_secret(value))
}

fn claim_identity(claims: &Map<String, Value>) -> Option<(&str, IdentityQuality)> {
    let provider = string_field(
        claims,
        &[
            "chatgpt_account_id",
            "account_id",
            "accountId",
            "organization_id",
            "organizationId",
        ],
    );
    if let Some(value) = provider {
        return Some((value, IdentityQuality::ProviderAccount));
    }
    string_field(claims, &["sub", "user_id", "userId"])
        .map(|value| (value, IdentityQuality::JwtSubject))
}

fn tool_identity(login: &crate::tool_logins::ToolLogin, claims: Option<&Map<String, Value>>) -> (String, IdentityQuality) {
    // A public handle or organization cannot identify a person.
    if let Some(claims) = claims {
        if let Some(subject) = string_field(claims, &["sub", "user_id", "userId"]) {
            return (subject.to_owned(), IdentityQuality::JwtSubject);
        }
        if let Some(id) = string_field(claims, &["account_id", "accountId"]) {
            return (id.to_owned(), IdentityQuality::ProviderAccount);
        }
    }
    if let Some(profile) = &login.provider_account_id {
        return (profile.clone(), IdentityQuality::ProviderAccount);
    }
    // A token that expires is replaced by the tool itself, often every hour, so
    // its digest would make a new account each time and fill the account limit.
    if login.expires_at_ms.is_some() || claims.is_some_and(|claims| claims.contains_key("exp")) {
        return (PROVIDER_SINGLETON_MATERIAL.to_owned(), IdentityQuality::ProviderSingleton);
    }
    (token_digest(&login.token), IdentityQuality::CredentialDigest)
}

fn token_digest(token: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(token.as_bytes());
    format!("{:x}", digest.finalize())
}

pub(crate) fn resolved_credential_account_id(
    provider: DetectedProviderId,
    credential: &str,
) -> Option<String> {
    let claims = jwt_claims(credential);
    if crate::reader_registry::login_tool_name(&provider_code(provider)).is_some() {
        let login = crate::tool_logins::ToolLogin {
            token: Zeroizing::new(credential.to_owned()),
            account: None,
            expires_at_ms: None,
            provider_account_id: None,
        };
        return Some(opaque_account_id(provider, &tool_identity(&login, claims.as_ref()).0));
    }
    Some(opaque_account_id(provider, claim_identity(claims.as_ref()?)?.0))
}

const PROVIDER_SINGLETON_MATERIAL: &str = "one-active-account-without-stable-identity";

pub(crate) fn provider_singleton_account_id(provider: DetectedProviderId) -> String {
    opaque_account_id(provider, PROVIDER_SINGLETON_MATERIAL)
}

fn parse_credential_file(provider: DetectedProviderId, path: &Path) -> Vec<ParsedCredential> {
    if provider == DetectedProviderId::Antigravity {
        return Vec::new();
    }
    if provider == DetectedProviderId::Opencode {
        /* One login per profile: the Console sign in when there is one, else
        the newest key. A key has no account of its own, so it is the profile's
        single OpenCode account. */
        return crate::opencode_login::at(path)
            .map(|login| {
                let (identity_material, identity_quality) = match login.account {
                    Some(account) => (account, IdentityQuality::ProviderAccount),
                    None => (PROVIDER_SINGLETON_MATERIAL.to_string(), IdentityQuality::ProviderSingleton),
                };
                ParsedCredential {
                    token: login.token,
                    provider_account_id: None,
                    identity_material,
                    label_hint: login.email,
                    expires_at_ms: login.expires_at_ms,
                    identity_quality,
                }
            })
            .into_iter()
            .collect();
    }
    if crate::reader_registry::login_tool_name(&provider_code(provider)).is_some() {
        return crate::tool_logins::read(provider, path)
            .map(|login| {
                let claims = jwt_claims(&login.token);
                let (identity_material, identity_quality) = match login.account.as_deref() {
                    Some(id) if matches!(provider, DetectedProviderId::Commandcode | DetectedProviderId::Amp)
                        && valid_identity(id) => (id.to_owned(), IdentityQuality::ProviderAccount),
                    _ => tool_identity(&login, claims.as_ref()),
                };
                let token_expiry = claims.as_ref()
                    .and_then(|value| value.get("exp"))
                    .and_then(epoch_milliseconds);
                let expires_at_ms = login.expires_at_ms.into_iter().chain(token_expiry).min();
                ParsedCredential {
                    token: login.token,
                    provider_account_id: login.provider_account_id,
                    identity_material,
                    label_hint: login.account.filter(|_| provider != DetectedProviderId::Amp),
                    expires_at_ms,
                    identity_quality,
                }
            })
            .into_iter()
            .collect();
    }
    if provider == DetectedProviderId::Cursor {
        let Ok(session) = crate::native_readers::cursor::session(path) else {
            return Vec::new();
        };
        let expires_at_ms = jwt_claims(&session.access_token)
            .and_then(|claims| claims.get("exp").and_then(Value::as_u64))
            .and_then(|seconds| seconds.checked_mul(1_000));
        return vec![ParsedCredential {
            token: Zeroizing::new(session.access_token),
            provider_account_id: Some(session.auth_id.clone()),
            identity_material: session.auth_id,
            label_hint: None,
            expires_at_ms,
            identity_quality: IdentityQuality::ProviderAccount,
        }];
    }
    let Some(raw) = fsx::bounded_read(path) else {
        return Vec::new();
    };
    let raw = Zeroizing::new(raw);
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(root) = root.as_object() else {
        return Vec::new();
    };
    let claude_hint = (provider == DetectedProviderId::Claude)
        .then(|| claude_identity_hint(path))
        .flatten();
    let mut parsed = Vec::new();
    for account in account_objects(provider, root) {
        let object = token_object(provider, account);
        let Some(token) = access_token(provider, object) else {
            continue;
        };
        let claims = jwt_claims(token);
        let id_token_claims = string_field(object, &["id_token", "idToken"]).and_then(jwt_claims);
        let explicit_id = string_field(
            object,
            &[
                "account_id",
                "accountId",
                "accountUuid",
                "workspace_id",
                "workspaceId",
                "user_id",
                "userId",
            ],
        )
        .or_else(|| {
            string_field(
                account,
                &[
                    "account_id",
                    "accountId",
                    "accountUuid",
                    "workspace_id",
                    "workspaceId",
                    "user_id",
                    "userId",
                ],
            )
        });
        let claim = claims
            .as_ref()
            .and_then(claim_identity)
            .or_else(|| id_token_claims.as_ref().and_then(claim_identity));
        let hinted = claude_hint.as_ref().map(|hint| hint.value.as_str());
        if provider == DetectedProviderId::GeminiCli
            && explicit_id.or(hinted).is_none()
            && claim.is_none()
        {
            /* A refreshed access token is not an account identity. Refusing a
            Gemini login whose ID token has no stable subject prevents one
            account from becoming a new poll target after every refresh. */
            continue;
        }
        let (identity_material, identity_quality) = if let Some(value) = explicit_id.or(hinted) {
            (value.to_string(), IdentityQuality::ProviderAccount)
        } else if let Some((value, quality)) = claim {
            (value.to_string(), quality)
        } else {
            (
                PROVIDER_SINGLETON_MATERIAL.to_string(),
                IdentityQuality::ProviderSingleton,
            )
        };
        let provider_account_id = match provider {
            DetectedProviderId::Codex => explicit_id.or_else(|| {
                claims
                    .as_ref()
                    .and_then(|value| string_field(value, &["chatgpt_account_id", "account_id"]))
            }),
            DetectedProviderId::Grok => explicit_id.or_else(|| {
                claims
                    .as_ref()
                    .and_then(|value| string_field(value, &["user_id", "userId", "sub"]))
            }),
            _ => explicit_id,
        }
        .map(str::to_string);
        let email = string_field(object, &["email", "emailAddress"])
            .or_else(|| string_field(account, &["email", "emailAddress"]))
            .or_else(|| {
                claims
                    .as_ref()
                    .and_then(|value| string_field(value, &["email"]))
            })
            .or_else(|| {
                id_token_claims
                    .as_ref()
                    .and_then(|value| string_field(value, &["email"]))
            })
            .map(str::to_string)
            .or_else(|| claude_hint.as_ref().and_then(|hint| hint.email.clone()));
        let expires_at_ms = expiry_field(object)
            .or_else(|| expiry_field(account))
            .or_else(|| {
                claims
                    .as_ref()
                    .and_then(|value| value.get("exp"))
                    .and_then(epoch_milliseconds)
            });
        parsed.push(ParsedCredential {
            token: Zeroizing::new(token.to_string()),
            provider_account_id,
            identity_material,
            label_hint: email,
            expires_at_ms,
            identity_quality,
        });
    }
    parsed
}

pub(crate) fn opaque_account_id(provider: DetectedProviderId, material: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(provider.slug().as_bytes());
    digest.update([0]);
    digest.update(material.as_bytes());
    let hash = format!("{:x}", digest.finalize());
    format!("{}-{}", provider.slug(), &hash[..24])
}

fn masked_email(value: &str) -> Option<String> {
    let (local, domain) = value.split_once('@')?;
    let first = local.chars().next()?;
    if domain.is_empty()
        || domain.len() > 253
        || !domain
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
    {
        return None;
    }
    Some(format!("{first}***@{domain}"))
}

/// A GitHub login masked like an email: its first character and stars.
fn masked_github_user(value: &str) -> Option<String> {
    let first = value.chars().next()?;
    (value.len() <= 39 && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'))
        .then(|| format!("GitHub user {first}***"))
}

fn account_label(provider: DetectedProviderId, parsed: &ParsedCredential, account_id: &str) -> String {
    let hint = parsed.label_hint.as_deref().unwrap_or_default();
    let label = if provider == DetectedProviderId::Copilot {
        masked_github_user(hint)
    } else {
        masked_email(hint)
    };
    label.unwrap_or_else(|| {
        let suffix = account_id.rsplit('-').next().unwrap_or(account_id);
        let visible = suffix.get(..6).unwrap_or(suffix);
        format!("{} account {visible}", provider.display_name())
    })
}

#[derive(Clone)]
enum CredentialSource {
    File(PathBuf),
}

fn parse_credential_source(
    provider: DetectedProviderId,
    source: &CredentialSource,
) -> Vec<ParsedCredential> {
    match source {
        CredentialSource::File(path) => parse_credential_file(provider, path),
    }
}

#[derive(Clone)]
struct CredentialReference {
    provider: DetectedProviderId,
    account_id: String,
    source: CredentialSource,
    revision: String,
}

struct Inventory {
    report: DetectionReport,
    credentials: BTreeMap<(DetectedProviderId, String), CredentialReference>,
    statusline_accounts: BTreeSet<String>,
}

#[cfg(test)]
fn scan_inventory(context: &DiscoveryContext, now_ms: u64) -> Inventory {
    scan_enabled_inventory(
        context,
        now_ms,
        &crate::provider_switches::ProviderSwitches::at(None),
    )
}

fn scan_enabled_inventory(
    context: &DiscoveryContext,
    now_ms: u64,
    switches: &crate::provider_switches::ProviderSwitches,
) -> Inventory {
    let scanned_at =
        iso_from_epoch_ms(now_ms).unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string());
    let mut providers = Vec::new();
    let mut credentials = BTreeMap::new();
    let mut unparsed_claude_configs = Vec::new();
    for provider in DetectedProviderId::ALL {
        if !switches.enabled(provider) {
            continue;
        }
        let statusline_state = (provider == DetectedProviderId::Antigravity)
            .then(|| antigravity_statusline_state(context))
            .flatten();
        let statusline_configured = (provider == DetectedProviderId::Antigravity)
            .then_some(statusline_state == Some(AntigravityStatuslineState::Configured));
        let mut candidates = candidate_paths(provider, context);
        candidates.extend(profile_candidates(provider, context.home.as_deref()));
        let mut seen = BTreeSet::new();
        candidates.retain(|entry| seen.insert(entry.path.clone()));
        // These tools have one fixed login under one marker directory. An
        // absent directory needs no PATH search, file open or database probe.
        let file_only = crate::reader_registry::login_tool_name(&provider_code(provider)).is_some();
        let mut installed = if file_only {
            candidates.iter().any(|entry| entry.kind == CandidateKind::Marker && safe_path_present(&entry.path))
        } else {
            executable_present(provider, context)
        };
        let mut accounts = BTreeMap::<String, DetectedAccount>::new();
        let mut sources = Vec::new();
        for candidate in candidates {
            if file_only && (!installed || candidate.kind == CandidateKind::Marker) {
                continue;
            }
            if !file_only && safe_path_present(&candidate.path) {
                installed = true;
            }
            if candidate.kind == CandidateKind::Credential {
                sources.push(CredentialSource::File(candidate.path));
            }
        }
        for source in sources {
            let parsed_credentials = parse_credential_source(provider, &source);
            if let (DetectedProviderId::Claude, CredentialSource::File(path)) = (provider, &source) {
                if parsed_credentials.is_empty() {
                    unparsed_claude_configs.push(path.clone());
                }
            }
            for parsed in parsed_credentials {
                let account_id = opaque_account_id(provider, &parsed.identity_material);
                let stale = parsed.expires_at_ms.is_some_and(|expiry| expiry <= now_ms);
                let auth_state = if stale {
                    DetectedAuthState::Stale
                } else if parsed.expires_at_ms.is_some() {
                    DetectedAuthState::Ready
                } else {
                    DetectedAuthState::ExpiryUnknown
                };
                let public = DetectedAccount {
                    account_id: account_id.clone(),
                    label: account_label(provider, &parsed, &account_id),
                    auth_state,
                    collection_state: DetectedCollectionState::Waiting,
                    identity_quality: parsed.identity_quality,
                    automatic_collection: provider.supports_automatic_collection(),
                    expires_at: parsed.expires_at_ms.and_then(iso_from_epoch_ms),
                    recovery: stale.then_some(RecoveryAction::ReopenCli),
                    message: stale.then(|| reopen_message(provider)),
                };
                let key = (provider, account_id.clone());
                if accounts.get(&account_id).is_none_or(|old| {
                    old.auth_state == DetectedAuthState::Stale && !stale
                }) {
                    accounts.insert(account_id.clone(), public);
                    credentials.insert(
                        key,
                        CredentialReference {
                            provider,
                            account_id,
                            source: source.clone(),
                            revision: token_digest(&parsed.token),
                        },
                    );
                }
                drop(parsed.token);
            }
        }
        let accounts: Vec<DetectedAccount> = accounts.into_values().collect();
        let state = if !accounts.is_empty() || statusline_configured == Some(true) {
            ProviderPresence::Present
        } else if installed {
            ProviderPresence::InstalledLoggedOut
        } else {
            ProviderPresence::Absent
        };
        providers.push(ProviderDetection {
            provider_id: provider,
            state,
            accounts,
            connection_mode: connection_mode(provider),
            manual_entry_available: true,
            statusline_configured,
            statusline_state,
            recovery: provider_recovery(provider, state),
            message: provider_message(provider, state),
        });
    }
    /* A status line needs each config's own metadata identity even when that
    config keeps its secret in a keychain. Decided per config directory: one
    file login elsewhere must not hide a second config's account. */
    let statusline_accounts = unparsed_claude_configs
        .iter()
        .filter_map(|path| claude_identity_hint(path))
        .map(|hint| opaque_account_id(DetectedProviderId::Claude, &hint.value))
        .collect();
    Inventory {
        report: DetectionReport {
            antigravity_running: None,
            version: 1,
            scanned_at,
            providers,
        },
        credentials,
        statusline_accounts,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DetectedCredentialError {
    NotFound,
    Stale,
    Unreadable,
}

pub struct DetectedSecret {
    pub access_token: Zeroizing<String>,
    #[cfg_attr(not(test), allow(dead_code))]
    pub provider_account_id: Option<String>,
    pub credential_revision: String,
}

const PROVISIONAL_POLICY_FILE_NAME: &str = "detection-policy.json";
/// A scan older than this no longer speaks for this machine's logins.
const PROVISIONAL_POLICY_MAX_AGE_MS: u64 = 7 * 86_400_000;
const MAX_PROVISIONAL_POLICY_BYTES: u64 = 65_536;
const MAX_PROVISIONAL_ACCOUNTS: usize = 128;

fn provider_code(provider: DetectedProviderId) -> String {
    provider.slug().to_uppercase().replace('-', "_")
}

/// The accounts the last scan vouched for, per provider code, kept so the
/// first projection after a start is not an empty policy. Opaque account ids
/// and the scan time only: nothing secret.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProvisionalPolicy {
    pub scanned_at: u64,
    pub accounts: BTreeMap<String, BTreeSet<String>>,
}

impl ProvisionalPolicy {
    /// The policy saved in `directory`, only when it is recent, names every
    /// provider and stays in bounds. Anything else reads as no policy: a
    /// partial one would lift the restriction for every provider it omits.
    pub(crate) fn load(directory: &Path, now_ms: u64) -> Option<Self> {
        let text = fsx::bounded_read_up_to(
            &directory.join(PROVISIONAL_POLICY_FILE_NAME),
            MAX_PROVISIONAL_POLICY_BYTES,
        )?;
        let policy: Self = serde_json::from_str(&text).ok()?;
        // A scan stamped in the future (a clock set back) is no evidence either.
        let age = now_ms.checked_sub(policy.scanned_at)?;
        let complete = policy.accounts.len() == DetectedProviderId::ALL.len()
            && DetectedProviderId::ALL.into_iter().all(|provider| {
                policy.accounts.get(&provider_code(provider)).is_some_and(|ids| {
                    ids.len() <= MAX_PROVISIONAL_ACCOUNTS
                        && ids.iter().all(|id| {
                            !id.is_empty()
                                && id.len() <= MAX_IDENTITY_BYTES
                                && !id.chars().any(char::is_control)
                        })
                })
            });
        (age < PROVISIONAL_POLICY_MAX_AGE_MS && complete).then_some(policy)
    }

    fn save(&self, directory: &Path) -> Result<(), fsx::FsFailure> {
        let text = serde_json::to_string(self).map_err(|_| fsx::FsFailure::Io)?;
        fsx::ensure_private_dir(directory)?;
        fsx::atomic_write(&directory.join(PROVISIONAL_POLICY_FILE_NAME), &text)
    }
}

pub struct DetectionStore {
    pub switches: crate::provider_switches::ProviderSwitches,
    /// Made by the first scan, off the window's thread: it needs the PATH.
    context: LazyLock<DiscoveryContext, Box<dyn FnOnce() -> DiscoveryContext + Send>>,
    inventory: RwLock<Inventory>,
    scan_gate: Mutex<Option<Instant>>,
    /// The previous run's saved policy, consulted only until this run scans.
    provisional_policy: Option<ProvisionalPolicy>,
}

/// What the window listens to. It lives here because this file is also
/// compiled without the collector.
pub const COLLECTOR_UPDATED_EVENT: &str = "collector-updated";

// A new login can leave the published meters unchanged. Tell the window
// when detection changes so it can request the first reading immediately.
fn rescan_and_notify<R: tauri::Runtime>(app: &tauri::AppHandle<R>, minimum: Duration) {
    use tauri::{Emitter, Manager};
    let store = app.state::<DetectionStore>();
    let previous = store.report();
    if store.rescan_due(false, minimum).providers != previous.providers {
        let _ = app.emit(COLLECTOR_UPDATED_EVENT, ());
    }
}

pub fn spawn_rescans(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut timer = tokio::time::interval(Duration::from_secs(300));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            timer.tick().await;
            let app = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                rescan_and_notify(&app, Duration::from_secs(300));
            })
            .await;
        }
    });
}

pub fn request_focus_scan(app: tauri::AppHandle) {
    // try_lock in rescan_due drops overlapping triggers, the time gate coalesces focus bursts.
    tauri::async_runtime::spawn_blocking(move || {
        rescan_and_notify(&app, Duration::from_secs(30));
    });
}

impl DetectionStore {
    pub fn scan() -> Self {
        let context = LazyLock::new(Box::new(DiscoveryContext::current) as Box<_>);
        let switches =
            crate::provider_switches::ProviderSwitches::at(crate::state::state_directory());
        let inventory = Inventory {
            report: DetectionReport {
                version: 1,
                scanned_at: String::new(),
                providers: Vec::new(),
                antigravity_running: None,
            },
            credentials: BTreeMap::new(),
            statusline_accounts: BTreeSet::new(),
        };
        let provisional_policy = crate::state::state_directory().and_then(|directory| {
            ProvisionalPolicy::load(&directory, crate::connections::now_epoch_ms())
        });
        Self {
            switches,
            context,
            inventory: RwLock::new(inventory),
            scan_gate: Mutex::new(None),
            provisional_policy,
        }
    }

    /// Before this run's first scan, the accounts the previous run's last
    /// scan vouched for; after it, nothing, because the scan itself rules.
    pub(crate) fn provisional_policy(&self) -> Option<&ProvisionalPolicy> {
        let scanned = self
            .inventory
            .read()
            .map(|inventory| !inventory.report.scanned_at.is_empty())
            .unwrap_or(true);
        self.provisional_policy.as_ref().filter(|_| !scanned)
    }

    pub fn report(&self) -> DetectionReport {
        self.inventory
            .read()
            .map(|inventory| inventory.report.clone())
            .unwrap_or_else(|poisoned| poisoned.into_inner().report.clone())
    }

    pub fn rescan(&self) -> DetectionReport {
        self.rescan_due(true, Duration::ZERO)
    }

    pub fn rescan_due(&self, explicit: bool, minimum: Duration) -> DetectionReport {
        let Ok(mut gate) = self.scan_gate.try_lock() else {
            return self.report();
        };
        if !explicit && gate.is_some_and(|at| at.elapsed() < minimum) {
            return self.report();
        }
        let next = scan_enabled_inventory(
            &self.context,
            crate::connections::now_epoch_ms(),
            &self.switches,
        );
        let report = self.merge_inventory(next);
        self.persist_provisional_policy();
        self.switches.changed.notify();
        *gate = Some(Instant::now());
        report
    }

    /// Save what this scan vouched for, for the next run's first projection.
    fn persist_provisional_policy(&self) {
        let policy = ProvisionalPolicy {
            scanned_at: crate::connections::now_epoch_ms(),
            accounts: DetectedProviderId::ALL
                .into_iter()
                .map(|provider| {
                    let accounts = self.display_account_ids(provider).into_iter().collect();
                    (provider_code(provider), accounts)
                })
                .collect(),
        };
        if let Some(directory) = crate::state::state_directory() {
            let _ = policy.save(&directory);
        }
    }

    fn merge_inventory(&self, mut next: Inventory) -> DetectionReport {
        let mut inventory = self
            .inventory
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for provider in &mut next.report.providers {
            for account in &mut provider.accounts {
                let key = (provider.provider_id, account.account_id.clone());
                if next
                    .credentials
                    .get(&key)
                    .zip(inventory.credentials.get(&key))
                    .is_some_and(|(new, old)| new.revision == old.revision)
                {
                    if let Some(old) = inventory
                        .report
                        .providers
                        .iter()
                        .find(|old| old.provider_id == provider.provider_id)
                        .and_then(|old| {
                            old.accounts
                                .iter()
                                .find(|old| old.account_id == account.account_id)
                        })
                    {
                        // Expiry still advances with the clock. A known refusal must survive rescans.
                        if account.auth_state != DetectedAuthState::Stale {
                            account.auth_state = old.auth_state;
                            account.collection_state = old.collection_state;
                            account.recovery = old.recovery;
                            account.message = old.message.clone();
                        } else if old.auth_state == DetectedAuthState::Stale {
                            account.collection_state = old.collection_state;
                        }
                    }
                }
            }
        }
        let report = next.report.clone();
        *inventory = next;
        report
    }

    pub(crate) fn referenced_paths(&self) -> Vec<PathBuf> {
        self.inventory
            .read()
            .map(|inventory| {
                inventory
                    .credentials
                    .values()
                    .map(|reference| match &reference.source {
                        CredentialSource::File(path) => path.clone(),
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Validate one device login home, rescan the owned account root, and
    /// return the opaque account id that the automatic Codex collector uses.
    /// The home must be a direct child of the state directory this process
    /// owns, and the vendor file must contain exactly one readable account.
    pub fn register_managed_account(&self, home: &Path) -> Option<String> {
        let mut gate = self.scan_gate.lock().ok()?;
        let root = self.context.managed_codex_root.as_deref()?;
        if fs::symlink_metadata(home).ok()?.file_type().is_symlink() || is_reparse_point(home) {
            return None;
        }
        let resolved_root = fs::canonicalize(root).ok()?;
        let resolved_home = fs::canonicalize(home).ok()?;
        if !path_components_are_real_directory(&resolved_root)
            || !path_components_are_real_directory(&resolved_home)
        {
            return None;
        }
        if resolved_home.parent() != Some(resolved_root.as_path()) {
            return None;
        }
        let _opened_home = fs::read_dir(&resolved_home).ok()?;
        let name = resolved_home.file_name()?.to_string_lossy();
        if name.is_empty()
            || name.len() > 64
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        {
            return None;
        }
        let mut parsed =
            parse_credential_file(DetectedProviderId::Codex, &resolved_home.join("auth.json"));
        if parsed.len() != 1 {
            return None;
        }
        let account_id = opaque_account_id(DetectedProviderId::Codex, &parsed[0].identity_material);
        drop(parsed.pop());
        /* Keep the whole registration pass on the canonical root captured
        above. A later scan through the original path could observe a
        parent replacement and read a different account tree. */
        let mut context = self.context.clone();
        context.managed_codex_root = Some(resolved_root);
        let marker = resolved_home.join(PENDING_LOGIN_MARKER);
        context.completed_codex_home = Some(resolved_home);
        let next =
            scan_enabled_inventory(&context, crate::connections::now_epoch_ms(), &self.switches);
        if !next.credentials.contains_key(&(DetectedProviderId::Codex, account_id.clone())) {
            return None;
        }
        match fs::symlink_metadata(&marker) {
            Ok(meta) if meta.is_file() && meta.len() == 0 && !is_reparse_point(&marker) => fs::remove_file(marker).ok()?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return None,
        }
        self.merge_inventory(next);
        *gate = Some(Instant::now());
        Some(account_id)
    }

    /// The version of this provider's installed client, when the installation
    /// states one on disk.
    ///
    /// This used to answer "which build am I standing in for", for a request
    /// that copied another client's contract. Decision D5 ended that: no
    /// request states a client version any more. What it answers now is
    /// whether an action may be offered at all, because a subcommand that
    /// arrived in a particular release cannot be offered to an older one.
    /// Detection itself never executes a client.
    pub fn client_version(&self, provider: DetectedProviderId) -> Option<String> {
        installed_client_version(provider, &self.context)
    }

    /// Where this provider's installed client is, when it is installed.
    pub fn client_executable(&self, provider: DetectedProviderId) -> Option<PathBuf> {
        installed_executable(provider, &self.context)
    }

    /// The home containing the exact Codex credential selected for this account.
    pub fn codex_home(&self, account_id: &str) -> Option<PathBuf> {
        self.inventory
            .read()
            .ok()?
            .credentials
            .get(&(DetectedProviderId::Codex, account_id.to_string()))
            .and_then(|reference| match &reference.source {
                CredentialSource::File(path) => path.parent().map(Path::to_path_buf),
            })
    }

    pub fn account_ids(&self, provider: DetectedProviderId) -> Vec<String> {
        if !self.switches.enabled(provider) {
            return Vec::new();
        }
        self.inventory
            .read()
            .map(|inventory| {
                let Some(found) = inventory.report.providers.iter().find(|p| p.provider_id == provider) else {
                    return Vec::new();
                };
                // Collectors apply their account cap after skipping covered accounts.
                let mut accounts: Vec<_> = found.accounts.iter().collect();
                accounts.sort_by_key(|account| account.auth_state == DetectedAuthState::Stale);
                accounts.into_iter().map(|account| account.account_id.clone()).collect()
            })
            .unwrap_or_default()
    }

    pub(crate) fn display_account_ids(&self, provider: DetectedProviderId) -> Vec<String> {
        let mut accounts = self.account_ids(provider);
        if provider == DetectedProviderId::Claude && self.switches.enabled(provider) {
            if let Ok(inventory) = self.inventory.read() {
                accounts.extend(inventory.statusline_accounts.iter().cloned());
            }
        }
        accounts
    }

    pub fn read_credential(
        &self,
        provider: DetectedProviderId,
        account_id: &str,
    ) -> Result<DetectedSecret, DetectedCredentialError> {
        if !self.switches.enabled(provider) {
            return Err(DetectedCredentialError::NotFound);
        }
        let reference = self
            .inventory
            .read()
            .map_err(|_| DetectedCredentialError::Unreadable)?
            .credentials
            .get(&(provider, account_id.to_string()))
            .cloned()
            .ok_or(DetectedCredentialError::NotFound)?;
        if reference.provider != provider || reference.account_id != account_id {
            return Err(DetectedCredentialError::NotFound);
        }
        let mut failure = DetectedCredentialError::Unreadable;
        for parsed in parse_credential_source(provider, &reference.source) {
            if opaque_account_id(provider, &parsed.identity_material) != account_id {
                continue;
            }
            if parsed
                .expires_at_ms
                .is_some_and(|expiry| expiry <= crate::connections::now_epoch_ms())
            {
                failure = DetectedCredentialError::Stale;
                continue;
            }
            return Ok(DetectedSecret {
                credential_revision: token_digest(&parsed.token),
                access_token: parsed.token,
                provider_account_id: parsed.provider_account_id,
            });
        }
        Err(failure)
    }

    pub fn mark_stale(&self, provider: DetectedProviderId, account_id: &str) {
        let Ok(mut inventory) = self.inventory.write() else {
            return;
        };
        let Some(found) = inventory
            .report
            .providers
            .iter_mut()
            .find(|entry| entry.provider_id == provider)
        else {
            return;
        };
        let Some(account) = found
            .accounts
            .iter_mut()
            .find(|entry| entry.account_id == account_id)
        else {
            return;
        };
        account.auth_state = DetectedAuthState::Stale;
        account.collection_state = DetectedCollectionState::Fallback;
        account.recovery = Some(RecoveryAction::ReopenCli);
        account.message = Some(reopen_message(provider));
    }

    pub fn mark_ready(&self, provider: DetectedProviderId, account_id: &str) {
        self.update_collection(
            provider,
            account_id,
            DetectedCollectionState::Ready,
            None,
            None,
        );
    }

    pub fn mark_fallback(&self, provider: DetectedProviderId, account_id: &str) {
        self.update_collection(
            provider,
            account_id,
            DetectedCollectionState::Fallback,
            Some(RecoveryAction::ManualEntry),
            Some("Automatic usage is unavailable. Statusline and manual entry remain available."),
        );
    }

    /// Explain why there is no automatic bar for this login.
    pub fn mark_unsupported(&self, provider: DetectedProviderId, account_id: &str, message: &str) {
        self.update_collection(
            provider,
            account_id,
            DetectedCollectionState::Fallback,
            None,
            Some(message),
        );
    }

    pub fn mark_cli_missing(&self, provider: DetectedProviderId, account_id: &str) {
        self.update_collection(
            provider,
            account_id,
            DetectedCollectionState::Fallback,
            Some(RecoveryAction::InstallCli),
            Some(&format!(
                "{} CLI not found. Put it on PATH, then check again.",
                provider.display_name()
            )),
        );
    }

    fn update_collection(
        &self,
        provider: DetectedProviderId,
        account_id: &str,
        state: DetectedCollectionState,
        recovery: Option<RecoveryAction>,
        message: Option<&str>,
    ) {
        let Ok(mut inventory) = self.inventory.write() else {
            return;
        };
        let Some(account) = inventory
            .report
            .providers
            .iter_mut()
            .find(|entry| entry.provider_id == provider)
            .and_then(|entry| {
                entry
                    .accounts
                    .iter_mut()
                    .find(|account| account.account_id == account_id)
            })
        else {
            return;
        };
        account.collection_state = state;
        account.recovery = recovery;
        account.message = message.map(str::to_string);
    }

    #[cfg(test)]
    pub(crate) fn for_test_home(home: &Path, now_ms: u64) -> Self {
        let context = DiscoveryContext {
            platform: DiscoveryPlatform::Linux,
            read_native_credentials: false,
            home: Some(home.to_path_buf()),
            roaming: None,
            local: None,
            application_support: None,
            xdg_config: Some(home.join(".config")),
            xdg_config_explicit: true,
            xdg_data: Some(home.join(".local").join("share")),
            claude_config_dir: None,
            codex_home: None,
            managed_codex_root: Some(home.join("accounts").join("codex")),
            completed_codex_home: None,
            grok_home: None,
            kimi_code_home: None,
            opencode_db: None,
            kimi_share_dir: None,
            program_files: Vec::new(),
            path_entries: vec![home.join("bin")],
            system_root: None,
        };
        let inventory = scan_inventory(&context, now_ms);
        Self {
            switches: crate::provider_switches::ProviderSwitches::at(Some(home.to_path_buf())),
            context: context.into(),
            inventory: RwLock::new(inventory),
            scan_gate: Mutex::new(None),
            provisional_policy: None,
        }
    }

    /// A store as the app holds it between start and its first scan.
    #[cfg(test)]
    pub(crate) fn unscanned_for_test_home(
        home: &Path,
        provisional_policy: Option<ProvisionalPolicy>,
    ) -> Self {
        let store = Self::for_test_home(home, 1_800_000_000_000);
        if let Ok(mut inventory) = store.inventory.write() {
            inventory.report.scanned_at.clear();
            inventory.report.providers.clear();
            inventory.credentials.clear();
            inventory.statusline_accounts.clear();
        }
        Self {
            provisional_policy,
            ..store
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CodexRuntimeOutcome {
    Found(PathBuf, PathBuf),
    MissingExecutable,
    NoMatchingLogin,
}

fn codex_runtime_in_context(
    provider_account_id: &str,
    context: &DiscoveryContext,
) -> CodexRuntimeOutcome {
    let executable = match installed_executable(DetectedProviderId::Codex, context) {
        Some(exe) => exe,
        None => return CodexRuntimeOutcome::MissingExecutable,
    };
    let mut candidates = candidate_paths(DetectedProviderId::Codex, context);
    candidates.extend(profile_candidates(
        DetectedProviderId::Codex,
        context.home.as_deref(),
    ));
    for candidate in candidates {
        if candidate.kind != CandidateKind::Credential {
            continue;
        }
        let matches = parse_credential_file(DetectedProviderId::Codex, &candidate.path)
            .into_iter()
            .any(|credential| credential.provider_account_id.as_deref() == Some(provider_account_id));
        if matches {
            return candidate
                .path
                .parent()
                .map(|home| CodexRuntimeOutcome::Found(executable.clone(), home.to_path_buf()))
                .unwrap_or(CodexRuntimeOutcome::NoMatchingLogin);
        }
    }
    CodexRuntimeOutcome::NoMatchingLogin
}

pub(crate) fn current_codex_runtime(provider_account_id: &str) -> CodexRuntimeOutcome {
    codex_runtime_in_context(provider_account_id, &DiscoveryContext::current())
}

#[cfg(test)]
pub(crate) fn codex_runtime_for_test_home(
    provider_account_id: &str,
    home: &Path,
) -> CodexRuntimeOutcome {
    let store = DetectionStore::for_test_home(home, 1_800_000_000_000);
    codex_runtime_in_context(provider_account_id, &store.context)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::test_support::TempDir;

    #[test]
    fn all_provider_identity_hashes_match_typescript_vectors() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../../packages/core/src/contracts/identity-vectors.json"
        ))
        .unwrap();
        for provider in DetectedProviderId::ALL {
            let code = provider.slug().to_uppercase().replace('-', "_");
            let cases: Vec<_> = vectors
                .as_array()
                .unwrap()
                .iter()
                .filter(|row| row["provider"] == code)
                .collect();
            assert_eq!(cases.len(), 4);
            for case in cases {
                assert_eq!(
                    opaque_account_id(provider, case["material"].as_str().unwrap()),
                    case["expected"].as_str().unwrap()
                );
            }
        }
    }

    #[test]
    fn statusline_metadata_tracks_account_switch_without_reading_keychain() {
        let root = TempDir::new();
        let metadata = root.path().join(".claude.json");
        write(&metadata, r#"{"oauthAccount":{"accountUuid":"fixture-a"}}"#);
        let store = DetectionStore::for_test_home(root.path(), 1_800_000_000_000);
        assert!(store.account_ids(DetectedProviderId::Claude).is_empty());
        assert_eq!(
            store.display_account_ids(DetectedProviderId::Claude),
            vec![opaque_account_id(DetectedProviderId::Claude, "fixture-a")]
        );
        write(&metadata, r#"{"oauthAccount":{"accountUuid":"fixture-b"}}"#);
        store.rescan();
        assert_eq!(
            store.display_account_ids(DetectedProviderId::Claude),
            vec![opaque_account_id(DetectedProviderId::Claude, "fixture-b")]
        );
    }

    /// Claude Code keeps project history in `.claude.json`, so on a working
    /// machine it outgrows the state file bound. The account must still be
    /// the one the status line stamps, never the provider singleton.
    #[test]
    fn a_claude_account_file_past_the_state_bound_still_names_the_account() {
        let root = TempDir::new();
        write(
            &root.path().join(".claude").join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"fixture-token","expiresAt":1900000000000}}"#,
        );
        write(
            &root.path().join(".claude.json"),
            &format!(
                r#"{{"projects":{{"history":"{}"}},"oauthAccount":{{"accountUuid":"fixture-a"}}}}"#,
                "x".repeat(2 * 1_048_576)
            ),
        );
        let store = DetectionStore::for_test_home(root.path(), 1_800_000_000_000);
        assert_eq!(
            store.display_account_ids(DetectedProviderId::Claude),
            vec![opaque_account_id(DetectedProviderId::Claude, "fixture-a")]
        );
    }

    /// CLAUDE_CONFIG_DIR is honoured as the TypeScript reader honours it, with
    /// the account file Claude Code writes inside that directory.
    #[test]
    fn claude_config_dir_is_read_with_the_account_file_inside_it() {
        let dir = TempDir::new();
        let work = dir.path().join("work-a");
        let mut context = context(DiscoveryPlatform::Windows, dir.path());
        context.claude_config_dir = Some(work.clone());
        write(
            &work.join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"fixture-token-a","expiresAt":1}}"#,
        );
        write(
            &work.join(".claude.json"),
            r#"{"oauthAccount":{"accountUuid":"fixture-a"}}"#,
        );
        write(
            &dir.path().join(".claude").join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"fixture-token-b","expiresAt":1900000000000}}"#,
        );
        write(
            &dir.path().join(".claude.json"),
            r#"{"oauthAccount":{"accountUuid":"fixture-b"}}"#,
        );
        let inventory = scan_inventory(&context, 1_800_000_000_000);
        let claude: BTreeSet<String> = inventory
            .credentials
            .keys()
            .filter(|(provider, _)| *provider == DetectedProviderId::Claude)
            .map(|(_, account)| account.clone())
            .collect();
        assert_eq!(
            claude,
            BTreeSet::from([
                opaque_account_id(DetectedProviderId::Claude, "fixture-a"),
                opaque_account_id(DetectedProviderId::Claude, "fixture-b"),
            ])
        );
    }

    /// Two Claude configs on one machine: the default one with its login in a
    /// file, and a second profile whose token lives in a keychain, so only its
    /// account file (inside the profile, where Claude Code writes it when the
    /// session names the directory in CLAUDE_CONFIG_DIR) is on disk.
    #[test]
    fn a_keychain_profile_beside_a_file_login_keeps_its_status_line_account() {
        let root = TempDir::new();
        write(
            &root.path().join(".claude").join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"fixture-token","expiresAt":1900000000000}}"#,
        );
        write(
            &root.path().join(".claude.json"),
            r#"{"oauthAccount":{"accountUuid":"fixture-a"}}"#,
        );
        write(
            &root.path().join(".claude-b").join(".claude.json"),
            r#"{"oauthAccount":{"accountUuid":"fixture-b"}}"#,
        );
        let store = DetectionStore::for_test_home(root.path(), 1_800_000_000_000);
        let accounts: BTreeSet<String> = store
            .display_account_ids(DetectedProviderId::Claude)
            .into_iter()
            .collect();
        assert_eq!(
            accounts,
            BTreeSet::from([
                opaque_account_id(DetectedProviderId::Claude, "fixture-a"),
                opaque_account_id(DetectedProviderId::Claude, "fixture-b"),
            ])
        );
    }

    #[test]
    fn a_tool_login_expiring_between_scans_keeps_its_recovery_message() {
        let root = TempDir::new();
        let file = root.path().join(".hermes/auth.json");
        write(&file, r#"{"providers":{"nous":{"access_token":"fixture","expires_at":"2026-08-07T12:00:00Z"}}}"#);
        let store = DetectionStore::for_test_home(root.path(), 1_786_104_000_000 - 1);
        let id = DetectedProviderId::Hermes;
        let next = scan_enabled_inventory(&store.context, 1_786_104_000_000 + 1, &store.switches);
        let report = store.merge_inventory(next);
        let row = &provider(&report, id).accounts[0];
        assert_eq!(row.auth_state, DetectedAuthState::Stale);
        assert_eq!(row.message, Some(reopen_message(id)));
    }

    #[test]
    fn a_token_that_only_says_when_it_ends_keeps_one_account_across_renewals() {
        let ids: Vec<_> = [1_800_000_000, 1_800_003_600].map(|exp| {
            resolved_credential_account_id(DetectedProviderId::Hermes, &jwt(&serde_json::json!({ "exp": exp }).to_string()))
        }).into();
        assert!(ids[0].is_some());
        assert_eq!(ids[0], ids[1]);
    }

    #[test]
    fn rescan_preserves_refusal_until_vendor_rotates_credentials() {
        let root = TempDir::new();
        let file = root.path().join(".codex/auth.json");
        write(
            &file,
            r#"{"tokens":{"access_token":"fixture-a","account_id":"fixture"}}"#,
        );
        let store = DetectionStore::for_test_home(root.path(), 1_800_000_000_000);
        let id = store.account_ids(DetectedProviderId::Codex).pop().unwrap();
        store.mark_stale(DetectedProviderId::Codex, &id);
        let report = store.rescan();
        assert_eq!(
            provider(&report, DetectedProviderId::Codex).accounts[0].auth_state,
            DetectedAuthState::Stale
        );
        write(
            &file,
            r#"{"tokens":{"access_token":"fixture-b","account_id":"fixture"}}"#,
        );
        let report = store.rescan();
        assert_eq!(
            provider(&report, DetectedProviderId::Codex).accounts[0].auth_state,
            DetectedAuthState::ExpiryUnknown
        );
        assert_eq!(store.account_ids(DetectedProviderId::Codex), vec![id]);
    }

    #[test]
    fn changed_detection_wakes_the_window_once_without_a_reading() {
        use tauri::Listener;
        let root = TempDir::new();
        let app = tauri::test::mock_builder()
            .manage(DetectionStore::for_test_home(root.path(), 1_800_000_000_000))
            .build(tauri::generate_context!(test = true))
            .unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        app.listen(COLLECTOR_UPDATED_EVENT, move |event| {
            sender.send(event.payload().to_owned()).unwrap();
        });
        write(
            &root.path().join(".gemini/antigravity-cli/settings.json"),
            r#"{"statusLine":{"type":"command","command":"openlimiter statusline antigravity"}}"#,
        );
        rescan_and_notify(app.handle(), Duration::ZERO);
        rescan_and_notify(app.handle(), Duration::ZERO);
        assert_eq!(receiver.try_iter().collect::<Vec<_>>(), ["null"]);
    }

    #[test]
    fn focus_bursts_and_overlapping_scans_are_coalesced() {
        let root = TempDir::new();
        let store = DetectionStore::for_test_home(root.path(), 1_800_000_000_000);
        let before = store.rescan().scanned_at;
        assert_eq!(
            store.rescan_due(false, Duration::from_secs(300)).scanned_at,
            before
        );
        let _gate = store.scan_gate.lock().unwrap();
        assert_eq!(store.rescan().scanned_at, before);
    }

    pub(crate) fn cursor_home(home: &Path, now_ms: u64) -> rusqlite::Connection {
        cursor_database(&DetectionStore::for_test_home(home, now_ms).context)
    }

    fn cursor_database(context: &DiscoveryContext) -> rusqlite::Connection {
        let path = candidate_paths(DetectedProviderId::Cursor, context)
            .remove(0)
            .path;
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let db = rusqlite::Connection::open(path).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT);").unwrap();
        for (key, value) in [
            ("cursorAuth/accessToken", "synthetic-token"),
            ("cursorAuth/stripeMembershipAuthId", "synthetic-auth"),
        ] {
            db.execute("INSERT INTO ItemTable VALUES (?1, ?2)", [key, value])
                .unwrap();
        }
        db
    }

    #[test]
    fn cursor_discovers_each_platform_and_keeps_identity_stable_on_rotation() {
        for platform in [
            DiscoveryPlatform::Windows,
            DiscoveryPlatform::Macos,
            DiscoveryPlatform::Linux,
        ] {
            let dir = TempDir::new();
            let context = context(platform, dir.path());
            let db = cursor_database(&context);
            let inventory = scan_inventory(&context, 1_790_596_800_000);
            let found = provider(&inventory.report, DetectedProviderId::Cursor);
            assert_eq!(found.state, ProviderPresence::Present);
            assert_eq!(found.connection_mode, ConnectionMode::Automatic);
            assert_eq!(found.accounts.len(), 1);
            let id = found.accounts[0].account_id.clone();
            let wire = serde_json::to_string(&inventory.report).unwrap();
            assert!(!wire.contains("synthetic-auth") && !wire.contains("synthetic-token"));
            db.execute(
                "UPDATE ItemTable SET value = ?1 WHERE key = 'cursorAuth/accessToken'",
                ["rotated-token"],
            )
            .unwrap();
            let rotated = scan_inventory(&context, 1_790_596_800_000);
            assert_eq!(
                provider(&rotated.report, DetectedProviderId::Cursor).accounts[0].account_id,
                id
            );
            db.execute(
                "UPDATE ItemTable SET value = ?1 WHERE key = 'cursorAuth/accessToken'",
                [jwt(r#"{"exp":1}"#)],
            )
            .unwrap();
            let expired = scan_inventory(&context, 1_790_596_800_000);
            assert_eq!(
                provider(&expired.report, DetectedProviderId::Cursor).accounts[0].auth_state,
                DetectedAuthState::Stale
            );
        }
    }

    #[tokio::test]
    async fn cursor_discovery_to_cache_obeys_durable_refusals_and_retry_after() {
        use crate::native_readers::cursor::collect_account;
        use crate::request_policy::{GateRejection, RequestPolicy};
        use crate::test_support::RecordingTransport;
        use std::sync::Arc;
        let now = epoch_ms_from_rfc3339("2026-08-07T12:00:00.000Z").unwrap();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../packages/connectors/fixtures/cases/cursor/normal.json"
        ))
        .unwrap();
        for (status, drift) in [
            (200, false),
            (200, true),
            (401, false),
            (403, false),
            (429, false),
            (500, false),
        ] {
            let dir = TempDir::new();
            let context = context(DiscoveryPlatform::Windows, dir.path());
            let _db = cursor_database(&context);
            let inventory = scan_inventory(&context, now);
            let account = provider(&inventory.report, DetectedProviderId::Cursor).accounts[0]
                .account_id
                .clone();
            let detection = DetectionStore {
                scan_gate: Mutex::new(None),
                context: context.into(),
                switches: crate::provider_switches::ProviderSwitches::at(None),
                inventory: RwLock::new(inventory),
                provisional_policy: None,
            };
            let state = dir.path().join("state");
            let policy = RequestPolicy::at(Some(state.clone()));
            let writer = Arc::new(crate::cache_write::CacheWriter::at(Some(state.clone())));
            let original = crate::native_readers::cursor::parse(
                &fixture["body"].to_string(),
                now - 1_000,
                &account,
            )
            .unwrap();
            crate::native_snapshot::write_report(
                &writer,
                "CURSOR",
                Some(&account),
                crate::native_snapshot::CacheReport::Success(original),
            )
            .unwrap();
            let body = if drift {
                b"{}".to_vec()
            } else {
                serde_json::to_vec(&fixture["body"]).unwrap()
            };
            let transport = RecordingTransport::replying(status, body, Some(7_200));
            let result = collect_account(
                &detection,
                &policy,
                &transport,
                Arc::clone(&writer),
                &account,
                now,
            )
            .await;
            assert_eq!(result.0, status == 200 && !drift);
            assert_eq!(
                transport.recorded_urls(),
                vec![crate::net::CURSOR_USAGE_URL]
            );
            assert_eq!(
                transport.recorded_auths(),
                vec![crate::reader_registry::AuthApplication::CursorSessionCookie]
            );
            assert_eq!(
                transport.recorded_provider_account_ids(),
                vec![Some("synthetic-auth".to_string())]
            );
            let restored = RequestPolicy::at(Some(state.clone()));
            assert!(matches!(
                restored.begin(DetectedProviderId::Cursor, &account, now),
                Err(GateRejection::Deferred { .. })
            ));
            if status == 429 {
                assert!(matches!(
                    restored.begin(DetectedProviderId::Cursor, &account, now + 7_199_000),
                    Err(GateRejection::Deferred { .. })
                ));
            }
            let cache =
                fs::read_to_string(state.join(crate::cache_write::CACHE_FILE_NAME)).unwrap();
            assert!(cache.contains("CURSOR") && cache.contains("VERIFIED_FIXTURES"));
            assert!(!cache.contains("synthetic-token") && !cache.contains("synthetic-auth"));
            let cached: Value = serde_json::from_str(&cache).unwrap();
            assert_eq!(cached["snapshots"].as_array().unwrap().len(), 2);
            let observed = if status == 200 && !drift {
                now
            } else {
                now - 1_000
            };
            assert_eq!(
                cached["snapshots"][0]["observedAt"],
                iso_from_epoch_ms(observed).unwrap()
            );
            if drift {
                assert_eq!(cached["snapshots"][0]["availability"], "schema_drift");
            }
            collect_account(&detection, &restored, &transport, writer, &account, now).await;
            assert_eq!(transport.recorded_urls().len(), 1);
        }
    }

    fn context(platform: DiscoveryPlatform, home: &Path) -> DiscoveryContext {
        DiscoveryContext {
            platform,
            read_native_credentials: false,
            home: Some(home.to_path_buf()),
            roaming: Some(home.join("roaming")),
            local: Some(home.join("local")),
            application_support: Some(home.join("Library").join("Application Support")),
            xdg_config: Some(home.join("config")),
            xdg_config_explicit: true,
            xdg_data: Some(home.join("data")),
            claude_config_dir: None,
            codex_home: Some(home.join("codex-home")),
            managed_codex_root: Some(home.join("managed-codex")),
            completed_codex_home: None,
            grok_home: Some(home.join("grok-home")),
            kimi_code_home: Some(home.join("kimi-code-home")),
            opencode_db: None,
            kimi_share_dir: Some(home.join("kimi-share")),
            program_files: Vec::new(),
            path_entries: vec![home.join("bin")],
            system_root: Some(home.join("system")),
        }
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().expect("parent")).expect("directory");
        fs::write(path, text).expect("write");
    }

    fn provider<'a>(report: &'a DetectionReport, id: DetectedProviderId) -> &'a ProviderDetection {
        report
            .providers
            .iter()
            .find(|entry| entry.provider_id == id)
            .expect("provider")
    }

    fn base64url(input: &[u8]) -> String {
        const ALPHABET: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut output = String::new();
        for chunk in input.chunks(3) {
            let first = u32::from(chunk[0]);
            let second = chunk.get(1).copied().map(u32::from).unwrap_or(0);
            let third = chunk.get(2).copied().map(u32::from).unwrap_or(0);
            let value = (first << 16) | (second << 8) | third;
            output.push(ALPHABET[((value >> 18) & 63) as usize] as char);
            output.push(ALPHABET[((value >> 12) & 63) as usize] as char);
            if chunk.len() > 1 {
                output.push(ALPHABET[((value >> 6) & 63) as usize] as char);
            }
            if chunk.len() > 2 {
                output.push(ALPHABET[(value & 63) as usize] as char);
            }
        }
        output
    }

    fn jwt(payload: &str) -> String {
        format!(
            "{}.{}.signature",
            base64url(br#"{"alg":"none"}"#),
            base64url(payload.as_bytes())
        )
    }

    #[cfg(unix)]
    #[test]
    fn program_search_skips_a_shared_bin_before_a_private_install() {
        let dir = TempDir::new();
        let shared = dir.path().join("bin");
        let private = dir.path().join(".nvm").join("bin");
        write(&shared.join("codex"), "shared");
        write(&private.join("codex"), "private");
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o777)).unwrap();
        let mut discovery = context(DiscoveryPlatform::Linux, dir.path());
        discovery.path_entries = vec![PathBuf::from("bin"), shared, private.clone()];
        assert_eq!(
            installed_executable(DetectedProviderId::Codex, &discovery),
            canonical_existing_path(&private.join("codex"))
        );
    }

    #[test]
    fn executable_validation_returns_canonical_vendor_files_only() {
        let dir = TempDir::new();
        let root = dir.path().join("vendor");
        let executable = root.join("agy.exe");
        let outside = dir.path().join("outside").join("agy.exe");
        write(&executable, "fixture executable");
        write(&outside, "outside fixture");
        let roots = vec![root.clone()];
        assert_eq!(
            validated_executable_in_roots(&executable, &roots),
            Some(normalize_verbatim_prefix(
                fs::canonicalize(&executable).unwrap()
            ))
        );
        for refused in [
            outside,
            root.clone(),
            root.join("missing.exe"),
            root.join("..").join("vendor").join("agy.exe"),
            PathBuf::from("agy.exe"),
        ] {
            assert_eq!(validated_executable_in_roots(&refused, &roots), None);
        }
        // The temp path can be an 8.3 short name (RUNNER~1 on CI), so compare
        // with the canonical long path the validator returns.
        #[cfg(windows)]
        assert_eq!(
            validated_executable_in_roots(&fs::canonicalize(&executable).unwrap(), &roots),
            Some(normalize_verbatim_prefix(
                fs::canonicalize(&executable).unwrap()
            ))
        );
    }

    /// A Codex npm package under `prefix`, its platform package hoisted
    /// beside it: the npm layout every Windows package manager here reuses.
    fn windows_codex_package(prefix: &Path) -> PathBuf {
        let (platform, arch, triple, executable) = codex_native_layout(DiscoveryPlatform::Windows);
        let scope = prefix.join("node_modules").join("@openai");
        write(&scope.join("codex").join("bin").join("codex.js"), "launcher");
        let native = scope
            .join(format!("codex-{platform}-{arch}"))
            .join("vendor")
            .join(triple)
            .join("codex")
            .join(executable);
        write(&native, "native codex");
        canonical_existing_path(&native).expect("native codex")
    }

    fn resolve_windows_codex(home: &Path, path_entries: &[&Path]) -> Option<PathBuf> {
        let mut discovery = context(DiscoveryPlatform::Windows, home);
        discovery.path_entries = path_entries.iter().map(|entry| entry.to_path_buf()).collect();
        installed_executable(DetectedProviderId::Codex, &discovery)
    }

    #[test]
    fn each_windows_layout_resolves_codex_from_its_own_package_tree() {
        let dir = TempDir::new();
        let home = canonical_existing_path(dir.path()).expect("canonical home");
        let (roaming, local) = (home.join("roaming"), home.join("local"));
        let resolve = |entry: &Path| resolve_windows_codex(&home, &[entry]);
        let shim = |prefix: &Path| write(&prefix.join("codex.cmd"), "@echo off");

        // npm, its default prefix: the shim and the package share it.
        let npm = roaming.join("npm");
        shim(&npm);
        let native = windows_codex_package(&npm);
        assert_eq!(resolve(&npm), Some(native));

        // npm, a prefix named in .npmrc, and only while it is named there.
        let prefix = home.join("npm-prefix");
        shim(&prefix);
        let native = windows_codex_package(&prefix);
        assert_eq!(resolve(&prefix), None, "an unnamed folder is outside every root");
        write(&home.join(".npmrc"), &format!("prefix={}\n", prefix.display()));
        assert_eq!(resolve(&prefix), Some(native));

        // pnpm: the shim in its home, the package in its global folder, never
        // in an npm tree that happens to sit beside the shim.
        let pnpm = local.join("pnpm");
        shim(&pnpm);
        windows_codex_package(&pnpm);
        assert_eq!(resolve(&pnpm), None, "an adjacent npm tree is not the pnpm package");
        let native = windows_codex_package(&pnpm.join("global").join("5"));
        assert_eq!(resolve(&pnpm), Some(native));
        // Its default global folder is covered by pnpm's home, never a root of its own.
        assert_eq!(
            configured_install_roots(&context(DiscoveryPlatform::Windows, &home)),
            vec![prefix.clone()]
        );
        // A `global-dir` in .npmrc is where pnpm keeps it instead.
        let global = home.join("pnpm-global");
        write(&home.join(".npmrc"), &format!("global-dir={}\n", global.display()));
        let native = windows_codex_package(&global.join("5"));
        assert_eq!(resolve(&pnpm), Some(native));

        // Volta: its shim is an executable that is never run itself.
        let volta = local.join("Volta");
        write(&volta.join("bin").join("codex.exe"), "volta shim");
        assert_eq!(resolve(&volta.join("bin")), None, "a shim without its package image");
        let mut image = volta.clone();
        image.extend(["tools", "image", "packages", "@openai", "codex"]);
        let native = windows_codex_package(&image);
        assert_eq!(resolve(&volta.join("bin")), Some(native));

        // nvm windows: a version folder is the prefix.
        let nvm = roaming.join("nvm").join("v22.11.0");
        shim(&nvm);
        let native = windows_codex_package(&nvm);
        assert_eq!(resolve(&nvm), Some(native));

        // scoop: the persisted prefix, and an app's current folder.
        let scoop = home.join("scoop");
        for prefix in [
            scoop.join("persist").join("nodejs").join("bin"),
            scoop.join("apps").join("nodejs-lts").join("current"),
        ] {
            shim(&prefix);
            let native = windows_codex_package(&prefix);
            assert_eq!(resolve(&prefix), Some(native));
        }
    }

    #[test]
    fn a_path_entry_outside_the_roots_never_shadows_an_installed_codex() {
        let dir = TempDir::new();
        let home = canonical_existing_path(dir.path()).expect("canonical home");
        let outside = home.join("outside");
        let npm = home.join("roaming").join("npm");
        let nvm = home.join("roaming").join("nvm").join("v22.11.0");
        for prefix in [&outside, &npm, &nvm] {
            write(&prefix.join("codex.cmd"), "@echo off");
        }
        windows_codex_package(&outside);
        let npm_native = windows_codex_package(&npm);
        let nvm_native = windows_codex_package(&nvm);
        // First on PATH, but outside every root: passed over, never run.
        assert_eq!(resolve_windows_codex(&home, &[&outside, &npm]), Some(npm_native.clone()));
        // Between two accepted layouts, PATH order decides, as in a shell.
        assert_eq!(resolve_windows_codex(&home, &[&nvm, &npm]), Some(nvm_native.clone()));
        assert_eq!(resolve_windows_codex(&home, &[&npm, &nvm]), Some(npm_native));
        // A shim stands only for its own layout's package: an npm shim whose
        // package is gone is never answered by pnpm's store off PATH.
        fs::remove_dir_all(npm.join("node_modules")).expect("npm package removed");
        windows_codex_package(&home.join("local").join("pnpm").join("global").join("5"));
        assert_eq!(resolve_windows_codex(&home, &[&npm, &nvm]), Some(nvm_native));
    }

    /// A Codex npm package under `prefix`, its macOS platform package hoisted
    /// beside it, as npm, Bun, Volta and pnpm lay it out on a Mac.
    fn mac_codex_package(prefix: &Path) -> PathBuf {
        let (platform, arch, triple, executable) = codex_native_layout(DiscoveryPlatform::Macos);
        let scope = prefix.join("node_modules").join("@openai");
        write(&scope.join("codex").join("bin").join("codex.js"), "launcher");
        let native = scope
            .join(format!("codex-{platform}-{arch}"))
            .join("vendor")
            .join(triple)
            .join("codex")
            .join(executable);
        write(&native, "native codex");
        canonical_existing_path(&native).expect("native codex")
    }

    /// A Mac's discovery as an app opened from Finder sees it: launchd's short
    /// PATH, and whatever detection adds to it.
    fn finder_context(home: &Path) -> DiscoveryContext {
        let mut mac = context(DiscoveryPlatform::Macos, home);
        let system = mac.system_root.clone().expect("system root");
        let launchd =
            env::join_paths([system.join("usr").join("bin"), system.join("bin")]).expect("PATH");
        mac.path_entries = search_directories(&mac, Some(launchd));
        mac
    }

    fn resolve_mac_codex(mac: &DiscoveryContext, entry: &Path) -> Option<PathBuf> {
        let mut only = mac.clone();
        only.path_entries = vec![entry.to_path_buf()];
        installed_executable(DetectedProviderId::Codex, &only)
    }

    #[test]
    fn a_finder_search_path_reaches_the_mac_package_managers() {
        let dir = TempDir::new();
        let home = canonical_existing_path(dir.path()).expect("canonical home");
        let mac = finder_context(&home);
        let system = mac.system_root.clone().expect("system root");
        let folders = vec![
            system.join("opt").join("homebrew").join("bin"),
            system.join("usr").join("local").join("bin"),
            home.join(".volta").join("bin"),
            home.join(".bun").join("bin"),
            home.join("Library").join("pnpm"),
        ];
        // PATH first, in its own order, then each package manager's folder.
        assert_eq!(
            mac.path_entries[..2],
            [system.join("usr").join("bin"), system.join("bin")]
        );
        assert_eq!(mac.path_entries[2..], folders[..]);
        // A folder the login shell already put on PATH keeps its place, once.
        let imported =
            env::join_paths([folders[0].clone(), system.join("usr").join("bin")]).expect("PATH");
        let again = search_directories(&mac, Some(imported));
        assert_eq!(again[0], folders[0]);
        assert_eq!(again.iter().filter(|entry| **entry == folders[0]).count(), 1);
        // Windows and Linux search PATH alone.
        for platform in [DiscoveryPlatform::Windows, DiscoveryPlatform::Linux] {
            let path = env::join_paths([home.join("bin")]).expect("PATH");
            assert_eq!(
                search_directories(&context(platform, &home), Some(path)),
                vec![home.join("bin")]
            );
        }
    }

    #[test]
    fn every_mac_package_manager_install_is_detected_from_finder() {
        for (folder, name, id) in [
            (&["system", "opt", "homebrew", "bin"][..], "gemini", DetectedProviderId::GeminiCli),
            (&["system", "usr", "local", "bin"][..], "grok", DetectedProviderId::Grok),
            (&[".volta", "bin"][..], "claude", DetectedProviderId::Claude),
            (&[".bun", "bin"][..], "codex", DetectedProviderId::Codex),
            (&["Library", "pnpm"][..], "claude", DetectedProviderId::Claude),
        ] {
            let dir = TempDir::new();
            let home = canonical_existing_path(dir.path()).expect("canonical home");
            let mut bin = home.clone();
            bin.extend(folder);
            write(&bin.join(name), "installed client");
            let report = scan_inventory(&finder_context(&home), 1_800_000_000_000).report;
            assert_eq!(
                provider(&report, id).state,
                ProviderPresence::InstalledLoggedOut,
                "{}",
                bin.display()
            );
        }
    }

    #[test]
    fn each_mac_layout_resolves_codex_to_a_binary_it_may_run() {
        let dir = TempDir::new();
        let home = canonical_existing_path(dir.path()).expect("canonical home");
        let mac = finder_context(&home);
        let system = mac.system_root.clone().expect("system root");

        // A plain native binary in either Homebrew prefix's folder or in Bun's.
        for bin in [
            system.join("opt").join("homebrew").join("bin"),
            system.join("usr").join("local").join("bin"),
            home.join(".bun").join("bin"),
        ] {
            write(&bin.join("codex"), "native codex");
            assert_eq!(
                resolve_mac_codex(&mac, &bin),
                canonical_existing_path(&bin.join("codex")),
                "{}",
                bin.display()
            );
        }

        // Volta: its shim only names a package, so it is mapped, never run.
        let volta = home.join(".volta");
        write(&volta.join("bin").join("codex"), "volta shim");
        assert_eq!(resolve_mac_codex(&mac, &volta.join("bin")), None, "a shim without its image");
        let mut image = volta.clone();
        image.extend(["tools", "image", "packages", "@openai", "codex", "lib"]);
        let native = mac_codex_package(&image);
        assert_eq!(resolve_mac_codex(&mac, &volta.join("bin")), Some(native));

        // pnpm: the shim in its home, the package in its global folder.
        let pnpm = home.join("Library").join("pnpm");
        write(&pnpm.join("codex"), "#!/bin/sh");
        assert_eq!(resolve_mac_codex(&mac, &pnpm), None, "a shim without its package");
        let native = mac_codex_package(&pnpm.join("global").join("5"));
        assert_eq!(resolve_mac_codex(&mac, &pnpm), Some(native));
    }

    /// Astra 2.1.7, finding 1: a manager's shim never names its package by
    /// pointing at a script. Only npm's official launcher layout derives a
    /// package from a script; a shim resolves through its manager's own tree.
    #[test]
    fn a_shim_pointing_at_any_other_script_never_names_its_package() {
        let dir = TempDir::new();
        let home = canonical_existing_path(dir.path()).expect("canonical home");
        let mac = finder_context(&home);
        let (_, _, triple, executable) = codex_native_layout(DiscoveryPlatform::Macos);
        // A script inside an accepted root, a binary planted where a package keeps one.
        let planted = home.join(".volta").join("planted");
        let script = planted.join("bin").join("anything.js");
        write(&script, "not the official launcher");
        write(&planted.join("vendor").join(triple).join("codex").join(executable), "planted binary");
        let volta_bin = home.join(".volta").join("bin");
        fs::create_dir_all(&volta_bin).expect("volta bin");
        assert_eq!(codex_native_executable(&volta_bin, &script, &mac), None);
        let mut image = home.join(".volta");
        image.extend(["tools", "image", "packages", "@openai", "codex", "lib"]);
        let native = mac_codex_package(&image);
        assert_eq!(codex_native_executable(&volta_bin, &script, &mac), Some(native));

        // The same for pnpm's home.
        let pnpm = home.join("Library").join("pnpm");
        let script = pnpm.join("planted").join("bin").join("anything.js");
        write(&script, "not the official launcher");
        write(
            &pnpm.join("planted").join("vendor").join(triple).join("codex").join(executable),
            "planted binary",
        );
        assert_eq!(codex_native_executable(&pnpm, &script, &mac), None);
        let native = mac_codex_package(&pnpm.join("global").join("5"));
        assert_eq!(codex_native_executable(&pnpm, &script, &mac), Some(native));
    }

    /// The same bypass end to end, through a real shim link; it needs the
    /// symbolic link privilege, so it runs on CI's Linux and macOS runners.
    #[test]
    fn a_volta_shim_link_to_any_other_script_is_never_run_or_followed() {
        let dir = TempDir::new();
        let home = canonical_existing_path(dir.path()).expect("canonical home");
        let mac = finder_context(&home);
        let (_, _, triple, executable) = codex_native_layout(DiscoveryPlatform::Macos);
        let planted = home.join(".volta").join("planted");
        let script = planted.join("bin").join("anything.js");
        write(&script, "not the official launcher");
        write(&planted.join("vendor").join(triple).join("codex").join(executable), "planted binary");
        let volta_bin = home.join(".volta").join("bin");
        fs::create_dir_all(&volta_bin).expect("volta bin");
        if !file_link(&script, &volta_bin.join("codex")) {
            eprintln!("skipped: this Windows account may not create symbolic links");
            return;
        }
        assert_eq!(resolve_mac_codex(&mac, &volta_bin), None);
    }

    #[test]
    #[cfg_attr(
        windows,
        ignore = "the Homebrew rule runs only on macOS; on Windows the simulated root resolves through verbatim paths, and Linux and macOS CI run this test"
    )]
    fn a_homebrew_link_runs_codex_only_from_its_own_keg_or_launcher() {
        let dir = TempDir::new();
        let home = canonical_existing_path(dir.path()).expect("canonical home");
        let mac = finder_context(&home);
        let system = mac.system_root.clone().expect("system root");
        let brew = system.join("opt").join("homebrew");
        let bin = brew.join("bin");
        fs::create_dir_all(&bin).expect("bin");
        let formula = brew.join("Cellar").join("codex").join("0.47.0").join("bin").join("codex");
        let cask = brew
            .join("Caskroom")
            .join("codex")
            .join("0.47.0")
            .join("codex-aarch64-apple-darwin");
        let stranger = brew.join("Cellar").join("other").join("1.0").join("bin").join("codex");
        for file in [&formula, &cask, &stranger] {
            write(file, "native binary");
        }
        let link = bin.join("codex");
        if !file_link(&formula, &link) {
            eprintln!("skipped: this Windows account may not create symbolic links");
            return;
        }
        // Homebrew's formula and its cask: a link into the codex keg.
        assert_eq!(resolve_mac_codex(&mac, &bin), canonical_existing_path(&formula));
        let relink = |target: &Path| {
            fs::remove_file(&link).expect("unlink");
            assert!(file_link(target, &link));
        };
        relink(&cask);
        assert_eq!(resolve_mac_codex(&mac, &bin), canonical_existing_path(&cask));
        // A link into another package's keg is not Codex.
        relink(&stranger);
        assert_eq!(resolve_mac_codex(&mac, &bin), None);
        // npm on Homebrew's node, and Bun: the official launcher, mapped.
        let native = mac_codex_package(&brew.join("lib"));
        relink(&brew.join("lib").join("node_modules").join("@openai").join("codex").join("bin").join("codex.js"));
        assert_eq!(resolve_mac_codex(&mac, &bin), Some(native));
        let global = home.join(".bun").join("install").join("global");
        let native = mac_codex_package(&global);
        let bun = home.join(".bun").join("bin");
        fs::create_dir_all(&bun).expect("bun bin");
        let launcher = global.join("node_modules").join("@openai").join("codex").join("bin").join("codex.js");
        assert!(file_link(&launcher, &bun.join("codex")));
        assert_eq!(resolve_mac_codex(&mac, &bun), Some(native));
    }

    /// A file symbolic link, which the test needs: any failure fails the test,
    /// except Windows refusing an account without the symbolic link privilege
    /// (no developer mode, not elevated), the one refusal a test cannot work
    /// around. POSIX always allows the link, so CI covers it on every run.
    fn file_link(target: &Path, link: &Path) -> bool {
        #[cfg(windows)]
        let created = std::os::windows::fs::symlink_file(target, link);
        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(target, link);
        match created {
            Ok(()) => true,
            #[cfg(windows)]
            Err(error) if error.raw_os_error() == Some(1314) => false,
            Err(error) => panic!("the link this test needs was refused: {error}"),
        }
    }

    #[test]
    fn a_winget_link_runs_its_target_only_inside_winget_packages() {
        let dir = TempDir::new();
        let home = canonical_existing_path(dir.path()).expect("canonical home");
        let winget = home.join("local").join("Microsoft").join("WinGet");
        let package = winget
            .join("Packages")
            .join("OpenAI.Codex_Microsoft.Winget.Source_8wekyb3d8bbwe")
            .join("codex.exe");
        let outside = home.join("outside").join("codex.exe");
        write(&package, "winget codex");
        write(&outside, "outside codex");
        // Where winget may not make links, it puts the package folder on PATH.
        let folder = package.parent().expect("package folder");
        assert_eq!(resolve_windows_codex(&home, &[folder]), canonical_existing_path(&package));
        let links = winget.join("Links");
        // A plain file there is no link: the Links folder is not a root.
        write(&links.join("codex.exe"), "copied codex");
        assert_eq!(resolve_windows_codex(&home, &[&links]), None);
        fs::remove_file(links.join("codex.exe")).expect("unlink");
        if !file_link(&package, &links.join("codex.exe")) {
            eprintln!("skipped the link half: this Windows account may not create symbolic links");
            return;
        }
        assert_eq!(
            resolve_windows_codex(&home, &[&links]),
            canonical_existing_path(&package)
        );
        fs::remove_file(links.join("codex.exe")).expect("unlink");
        assert!(file_link(&outside, &links.join("codex.exe")));
        assert_eq!(resolve_windows_codex(&home, &[&links]), None);
    }

    /// A directory junction, which needs no privilege: every one this test
    /// asks for must exist, so the test never passes without its links.
    #[cfg(windows)]
    fn junction(link: &Path, target: &Path) -> bool {
        std::process::Command::new(crate::windows_system_tool::tool(&["cmd.exe"]))
            .args(["/d", "/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .is_ok_and(|output| output.status.success())
    }

    #[cfg(windows)]
    #[test]
    fn junctions_resolve_into_their_layout_and_never_out_of_it() {
        let dir = TempDir::new();
        let home = canonical_existing_path(dir.path()).expect("canonical home");
        let shim = |prefix: &Path| write(&prefix.join("codex.cmd"), "@echo off");

        // fnm: the per shell folder is a link into an installed version.
        let installation = home
            .join("roaming")
            .join("fnm")
            .join("node-versions")
            .join("v22.11.0")
            .join("installation");
        shim(&installation);
        let native = windows_codex_package(&installation);
        let multishells = home.join("local").join("fnm_multishells");
        fs::create_dir_all(&multishells).expect("multishells");
        let shell = multishells.join("1234_1700000000000");
        assert!(junction(&shell, &installation), "the fnm shell link");
        assert_eq!(resolve_windows_codex(&home, &[&shell]), Some(native));

        // nvm windows: its link folder sits outside every root and resolves into one.
        let version = home.join("roaming").join("nvm").join("v22.11.0");
        shim(&version);
        let native = windows_codex_package(&version);
        let nodejs = home.join("nodejs");
        assert!(junction(&nodejs, &version));
        assert_eq!(resolve_windows_codex(&home, &[&nodejs]), Some(native));

        // A link out of a layout is refused: a per shell folder pointing elsewhere,
        let elsewhere = home.join("elsewhere");
        shim(&elsewhere);
        windows_codex_package(&elsewhere);
        let stray = multishells.join("5678_1700000000000");
        assert!(junction(&stray, &elsewhere));
        assert_eq!(resolve_windows_codex(&home, &[&stray]), None);

        // and a pnpm global folder linked out of every root: one of its
        // numbered folders,
        let pnpm = home.join("local").join("pnpm");
        shim(&pnpm);
        fs::create_dir_all(pnpm.join("global")).expect("pnpm global");
        let foreign = home.join("foreign-store");
        windows_codex_package(&foreign);
        assert!(junction(&pnpm.join("global").join("5"), &foreign));
        assert_eq!(resolve_windows_codex(&home, &[&pnpm]), None);
        // the default global folder itself,
        fs::remove_dir_all(pnpm.join("global")).expect("pnpm global removed");
        let store = home.join("foreign-global");
        windows_codex_package(&store.join("5"));
        assert!(junction(&pnpm.join("global"), &store));
        assert_eq!(resolve_windows_codex(&home, &[&pnpm]), None, "a link at global itself");
        // and a configured global folder that is a link.
        let configured = home.join("configured-global");
        assert!(junction(&configured, &store));
        write(&home.join(".npmrc"), &format!("global-dir={}\n", configured.display()));
        assert_eq!(resolve_windows_codex(&home, &[&pnpm]), None, "a configured link");
    }

    #[test]
    fn the_provisional_policy_loads_only_when_recent_complete_and_bounded() {
        let dir = TempDir::new();
        let now = 1_800_000_000_000;
        let mut accounts: BTreeMap<String, BTreeSet<String>> = DetectedProviderId::ALL
            .into_iter()
            .map(|provider| (provider_code(provider), BTreeSet::new()))
            .collect();
        accounts.insert(
            "CODEX".into(),
            BTreeSet::from([opaque_account_id(DetectedProviderId::Codex, "provider-account")]),
        );
        let saved = ProvisionalPolicy {
            scanned_at: now - 60_000,
            accounts,
        };
        saved.save(dir.path()).expect("saved");
        assert_eq!(ProvisionalPolicy::load(dir.path(), now), Some(saved.clone()));
        assert_eq!(
            fs::read_dir(dir.path()).expect("state").count(),
            1,
            "the write left no temporary file behind"
        );
        let expiry = saved.scanned_at + PROVISIONAL_POLICY_MAX_AGE_MS;
        assert_eq!(ProvisionalPolicy::load(dir.path(), expiry), None, "too old");
        assert_eq!(
            ProvisionalPolicy::load(dir.path(), saved.scanned_at - 1),
            None,
            "stamped in the future"
        );
        let partial = ProvisionalPolicy {
            accounts: saved.accounts.clone().into_iter().skip(1).collect(),
            ..saved.clone()
        };
        for text in [
            r#"{"scanned_at":1799999940000,"accounts":{}}"#.to_string(),
            serde_json::to_string(&partial).expect("partial"),
            r#"{"scanned_at":1799999940000,"accounts":{},"more":true}"#.to_string(),
            "x".repeat(MAX_PROVISIONAL_POLICY_BYTES as usize + 1),
            "{".to_string(),
        ] {
            fs::write(dir.path().join(PROVISIONAL_POLICY_FILE_NAME), &text).expect("fixture");
            assert_eq!(ProvisionalPolicy::load(dir.path(), now), None, "{text:.48}");
        }
    }

    #[test]
    fn switched_off_provider_cannot_supply_credentials_or_return_during_detection() {
        let dir = TempDir::new();
        write(
            &dir.path().join(".codex").join("auth.json"),
            r#"{"tokens":{"access_token":"fixture","account_id":"fixture"}}"#,
        );
        let store = DetectionStore::for_test_home(dir.path(), 1_800_000_000_000);
        let account = store.account_ids(DetectedProviderId::Codex).pop().unwrap();
        store
            .switches
            .set(DetectedProviderId::Codex, false)
            .unwrap();
        assert!(store.account_ids(DetectedProviderId::Codex).is_empty());
        assert!(matches!(
            store.read_credential(DetectedProviderId::Codex, &account),
            Err(DetectedCredentialError::NotFound)
        ));
        for _ in 0..3 {
            let report = store.rescan();
            assert!(!report
                .providers
                .iter()
                .any(|entry| entry.provider_id == DetectedProviderId::Codex));
        }
        store.switches.set(DetectedProviderId::Codex, true).unwrap();
        store.rescan();
        assert!(!store.account_ids(DetectedProviderId::Codex).is_empty());
    }

    #[test]
    fn copilot_follows_xdg_before_the_platform_default() {
        let dir = TempDir::new();
        for platform in [DiscoveryPlatform::Windows, DiscoveryPlatform::Linux, DiscoveryPlatform::Macos] {
            let paths = candidate_paths(DetectedProviderId::Copilot, &context(platform, dir.path()));
            assert!(paths[0].path.starts_with(dir.path().join("config/github-copilot")));
        }
    }

    #[test]
    fn file_candidates_are_unique_and_antigravity_uses_the_native_vault() {
        let dir = TempDir::new();
        for platform in [
            DiscoveryPlatform::Windows,
            DiscoveryPlatform::Macos,
            DiscoveryPlatform::Linux,
        ] {
            let context = context(platform, dir.path());
            for provider in DetectedProviderId::ALL {
                let candidates = candidate_paths(provider, &context);
                if provider == DetectedProviderId::Antigravity {
                    assert!(candidates
                        .iter()
                        .all(|entry| entry.kind != CandidateKind::Credential));
                } else if provider == DetectedProviderId::Kiro && platform == DiscoveryPlatform::Windows {
                    /* No source confirms the Kiro CLI's Windows folder, so
                    nothing there is looked at. */
                    assert!(candidates.is_empty());
                } else {
                    assert!(candidates
                        .iter()
                        .any(|entry| entry.kind == CandidateKind::Credential));
                }
                let unique: BTreeSet<_> = candidates.iter().map(|entry| &entry.path).collect();
                assert_eq!(unique.len(), candidates.len());
            }
        }
    }

    #[test]
    fn only_wired_zero_setup_readers_claim_automatic_collection() {
        for provider in [
            DetectedProviderId::Claude,
            DetectedProviderId::Codex,
            DetectedProviderId::Grok,
            DetectedProviderId::Kimi,
            DetectedProviderId::GeminiCli,
            DetectedProviderId::Opencode,
        ] {
            assert!(provider.supports_automatic_collection());
        }
        for provider in [
            DetectedProviderId::Antigravity,
            DetectedProviderId::Openrouter,
        ] {
            assert!(!provider.supports_automatic_collection());
        }
    }

    #[test]
    fn opencode_connects_from_its_own_key_while_openrouter_still_needs_one() {
        let dir = TempDir::new();
        write(
            &dir.path().join("data").join("opencode").join("auth.json"),
            r#"{"opencode-go":{"type":"api","key":"fixture-opencode-api-key"}}"#,
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );

        let opencode = provider(&inventory.report, DetectedProviderId::Opencode);
        assert_eq!(opencode.state, ProviderPresence::Present);
        assert_eq!(opencode.accounts.len(), 1);
        assert!(opencode.accounts[0].automatic_collection);
        assert_eq!(opencode.connection_mode, ConnectionMode::Automatic);
        assert_eq!(opencode.recovery, None);

        let openrouter = provider(&inventory.report, DetectedProviderId::Openrouter);
        assert_eq!(openrouter.state, ProviderPresence::Absent);
        assert_eq!(openrouter.connection_mode, ConnectionMode::ApiKey);
        assert_eq!(openrouter.recovery, Some(RecoveryAction::ConnectApiKey));
        assert!(openrouter
            .message
            .as_deref()
            .is_some_and(|message| message.contains("OpenRouter API key")));

        let wire = serde_json::to_string(&inventory.report).expect("wire");
        assert!(wire.contains(r#""connection_mode":"api_key""#));
        assert!(!wire.contains("fixture-opencode-api-key"));
    }

    #[test]
    fn opencode_two_reads_its_database_sign_in_and_ignores_the_old_key_file() {
        let dir = TempDir::new();
        let folder = dir.path().join("data").join("opencode");
        write(&folder.join("auth.json"), r#"{"opencode-go":{"type":"api","key":"expired-legacy-key"}}"#);
        let db = rusqlite::Connection::open(folder.join("opencode.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL,              value text NOT NULL, connector_id text, method_id text, active integer,              time_created integer NOT NULL, time_updated integer NOT NULL);              INSERT INTO credential VALUES ('c1', 'opencode', 'Personal',              '{\"type\":\"oauth\",\"access\":\"console-token\",\"refresh\":\"r\",\"expires\":1900000000000,\"metadata\":{\"server\":\"https://opencode.ai/console\",\"accountID\":\"acc_1\",\"email\":\"person@example.com\",\"orgID\":\"org_1\"}}',              NULL, NULL, 1, 0, 0);",
        )
        .unwrap();
        drop(db);
        let inventory = scan_inventory(&context(DiscoveryPlatform::Linux, dir.path()), 1_800_000_000_000);
        let opencode = provider(&inventory.report, DetectedProviderId::Opencode);
        assert_eq!(opencode.accounts.len(), 1, "one account, not one per stored login");
        assert_eq!(opencode.accounts[0].label, "p***@example.com");
        assert_eq!(opencode.accounts[0].auth_state, DetectedAuthState::Ready);
        let wire = serde_json::to_string(&inventory.report).expect("wire");
        assert!(!wire.contains("console-token") && !wire.contains("expired-legacy-key"));
    }

    #[test]
    fn antigravity_statusline_configuration_is_present_without_oauth_credentials() {
        let dir = TempDir::new();
        let retired_oauth = dir.path().join("retired-antigravity-oauth.json");
        write(&retired_oauth, r#"{"access_token":"must-not-be-read"}"#);
        write(
            &dir.path().join(".gemini").join("antigravity-cli").join("settings.json"),
            r#"{"statusLine":{"type":"command","command":"openlimiter statusline --host antigravity","padding":2,"enabled":true,"stack_with_default":false}}"#,
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        let detected = provider(&inventory.report, DetectedProviderId::Antigravity);
        assert_eq!(detected.statusline_configured, Some(true));
        assert_eq!(detected.statusline_state, Some(AntigravityStatuslineState::Configured));
        assert_eq!(detected.state, ProviderPresence::Present);
        assert!(detected.accounts.is_empty());
        assert!(!DetectedProviderId::Antigravity.supports_automatic_collection());
        assert!(parse_credential_file(DetectedProviderId::Antigravity, &retired_oauth).is_empty());
    }

    #[test]
    fn antigravity_statusline_distinguishes_legacy_disabled_and_wrong_type() {
        for (status_line, expected) in [
            (
                serde_json::json!("openlimiter statusline --host antigravity"),
                AntigravityStatuslineState::Legacy,
            ),
            (
                serde_json::json!({"type":"command","command":"openlimiter statusline --host antigravity","enabled":false}),
                AntigravityStatuslineState::Disabled,
            ),
            (
                serde_json::json!({"type":"not-command","command":"openlimiter statusline --host antigravity","enabled":true}),
                AntigravityStatuslineState::Legacy,
            ),
        ] {
            let dir = TempDir::new();
            write(
                &dir.path().join(".gemini").join("antigravity-cli").join("settings.json"),
                &serde_json::json!({"statusLine": status_line}).to_string(),
            );
            let inventory = scan_inventory(
                &context(DiscoveryPlatform::Linux, dir.path()),
                1_800_000_000_000,
            );
            let detected = provider(&inventory.report, DetectedProviderId::Antigravity);
            assert_eq!(detected.statusline_state, Some(expected));
            assert_eq!(detected.statusline_configured, Some(false));
            assert_ne!(detected.state, ProviderPresence::Present);
        }
    }

    #[test]
    fn an_empty_home_is_absent_on_every_platform() {
        for platform in [
            DiscoveryPlatform::Windows,
            DiscoveryPlatform::Macos,
            DiscoveryPlatform::Linux,
        ] {
            let dir = TempDir::new();
            let inventory = scan_inventory(&context(platform, dir.path()), 1_800_000_000_000);
            assert!(
                inventory
                    .report
                    .providers
                    .iter()
                    .all(|entry| entry.state == ProviderPresence::Absent),
                "an empty home reported a provider on {platform:?}"
            );
        }
    }

    #[test]
    fn an_executable_without_a_login_is_installed_logged_out() {
        let dir = TempDir::new();
        let executable = dir.path().join("bin").join("claude");
        write(&executable, "binary marker");
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        let claude = provider(&inventory.report, DetectedProviderId::Claude);
        assert_eq!(claude.state, ProviderPresence::InstalledLoggedOut);
        assert_eq!(claude.recovery, Some(RecoveryAction::SignInToCli));
    }

    #[test]
    fn gemini_has_distinct_absent_and_installed_logged_out_states() {
        let dir = TempDir::new();
        let empty = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        assert_eq!(
            provider(&empty.report, DetectedProviderId::GeminiCli).state,
            ProviderPresence::Absent
        );

        write(&dir.path().join("bin").join("gemini"), "binary marker");
        let installed = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        let gemini = provider(&installed.report, DetectedProviderId::GeminiCli);
        assert_eq!(gemini.state, ProviderPresence::InstalledLoggedOut);
        assert_eq!(gemini.recovery, Some(RecoveryAction::SignInToCli));
        assert!(gemini.accounts.is_empty());
    }

    #[test]
    fn claude_uses_account_metadata_and_never_serializes_a_token_or_path() {
        let dir = TempDir::new();
        let token = "claude-secret-value-that-must-never-cross-ipc";
        write(
            &dir.path().join(".claude").join(".credentials.json"),
            &format!(
                r#"{{"claudeAiOauth":{{"accessToken":"{token}","expiresAt":1900000000000}}}}"#
            ),
        );
        write(
            &dir.path().join(".claude.json"),
            r#"{"oauthAccount":{"accountUuid":"account-one","emailAddress":"person@example.com"}}"#,
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Windows, dir.path()),
            1_800_000_000_000,
        );
        let claude = provider(&inventory.report, DetectedProviderId::Claude);
        assert_eq!(claude.state, ProviderPresence::Present);
        assert_eq!(claude.accounts.len(), 1);
        assert_eq!(claude.accounts[0].auth_state, DetectedAuthState::Ready);
        assert_eq!(
            claude.accounts[0].identity_quality,
            IdentityQuality::ProviderAccount
        );
        assert_eq!(claude.accounts[0].label, "p***@example.com");
        let wire = serde_json::to_string(&inventory.report).expect("wire");
        assert!(!wire.contains(token));
        assert!(!wire.contains(".credentials.json"));
        assert!(!wire.contains("account-one"));
    }

    #[test]
    fn two_codex_profiles_are_two_accounts() {
        let dir = TempDir::new();
        let first = jwt(r#"{"sub":"user-one","exp":1900000000}"#);
        let second = jwt(r#"{"sub":"user-two","exp":1900000000}"#);
        write(
            &dir.path().join(".codex").join("auth.json"),
            &format!(r#"{{"tokens":{{"access_token":"{first}"}}}}"#),
        );
        write(
            &dir.path().join(".codex-work").join("auth.json"),
            &format!(r#"{{"tokens":{{"access_token":"{second}"}}}}"#),
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        let codex = provider(&inventory.report, DetectedProviderId::Codex);
        assert_eq!(codex.state, ProviderPresence::Present);
        assert_eq!(codex.accounts.len(), 2);
        assert_ne!(codex.accounts[0].account_id, codex.accounts[1].account_id);
        assert!(codex
            .accounts
            .iter()
            .all(|entry| entry.identity_quality == IdentityQuality::JwtSubject));
    }

    #[test]
    fn a_live_codex_profile_replaces_an_expired_duplicate() {
        let dir = TempDir::new();
        for (profile, exp) in [(".codex", 1), (".codex-work", 4_000_000_000u64)] {
            let token = jwt(&format!(r#"{{"sub":"same","exp":{exp}}}"#));
            write(&dir.path().join(profile).join("auth.json"),
                &format!(r#"{{"tokens":{{"access_token":"{token}"}}}}"#));
        }
        let store = DetectionStore::for_test_home(dir.path(), 1_800_000_000_000);
        let codex = DetectedProviderId::Codex;
        let ids = store.account_ids(codex);
        assert_eq!(ids.len(), 1);
        assert_eq!(provider(&store.report(), codex).accounts[0].auth_state, DetectedAuthState::Ready);
        assert!(store.read_credential(codex, &ids[0]).is_ok());
    }

    #[test]
    fn a_live_codex_profile_in_the_same_file_is_read() {
        let dir = TempDir::new();
        let account = |expiry: u64| serde_json::json!({
            "tokens": {"account_id":"same", "access_token":jwt(&format!(r#"{{"exp":{expiry}}}"#))}
        });
        write(&dir.path().join(".codex/auth.json"),
            &serde_json::json!({"accounts": [account(1), account(4_000_000_000)]}).to_string());
        let store = DetectionStore::for_test_home(dir.path(), 1_800_000_000_000);
        let codex = DetectedProviderId::Codex;
        assert!(store.read_credential(codex, &opaque_account_id(codex, "same")).is_ok());
    }

    #[test]
    fn codex_free_slot_prefers_live_profiles_in_stable_order() {
        let dir = TempDir::new();
        let codex = DetectedProviderId::Codex;
        let mut users = ["one", "two", "three"];
        users.sort_by_key(|user| opaque_account_id(codex, user));
        for (i, user) in users.iter().enumerate() {
            let exp = if i == 0 { 1 } else { 4_000_000_000u64 };
            let token = jwt(&format!(r#"{{"sub":"{user}","exp":{exp}}}"#));
            write(&dir.path().join(format!(".codex-{i}")).join("auth.json"),
                &format!(r#"{{"tokens":{{"access_token":"{token}"}}}}"#));
        }
        let store = DetectionStore::for_test_home(dir.path(), 1_800_000_000_000);
        let [expired, first, second] = users.map(|user| opaque_account_id(codex, user));
        assert_eq!(store.account_ids(codex), [first, second, expired]);
    }

    #[test]
    fn the_same_codex_account_in_two_profile_paths_is_one_account() {
        let dir = TempDir::new();
        write(
            &dir.path().join(".codex").join("auth.json"),
            r#"{"tokens":{"access_token":"first-codex-token","account_id":"same-provider-account"}}"#,
        );
        write(
            &dir.path().join(".codex-work").join("auth.json"),
            r#"{"tokens":{"access_token":"rotated-codex-token","account_id":"same-provider-account"}}"#,
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        let codex = provider(&inventory.report, DetectedProviderId::Codex);

        assert_eq!(codex.accounts.len(), 1);
        assert_eq!(
            codex.accounts[0].identity_quality,
            IdentityQuality::ProviderAccount
        );
        assert_eq!(
            inventory
                .credentials
                .keys()
                .filter(|(provider, _)| *provider == DetectedProviderId::Codex)
                .count(),
            1
        );
    }

    #[test]
    fn grok_scope_entries_resolve_and_dedupe_by_user_identity() {
        let dir = TempDir::new();
        let first = jwt(r#"{"sub":"grok-user-one","exp":1900000000}"#);
        let second = jwt(r#"{"sub":"grok-user-one","exp":1900000000}"#);
        write(
            &dir.path().join(".grok").join("auth.json"),
            &format!(
                r#"{{"user:read":{{"key":"{first}","user_id":"grok-user-one","expires_at":1900000000}}}}"#
            ),
        );
        write(
            &dir.path().join("grok-home").join("auth.json"),
            &format!(
                r#"{{"user:read":{{"key":"{second}","user_id":"grok-user-one","expires_at":1900000000}}}}"#
            ),
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Windows, dir.path()),
            1_800_000_000_000,
        );
        let grok = provider(&inventory.report, DetectedProviderId::Grok);
        assert_eq!(grok.state, ProviderPresence::Present);
        assert_eq!(grok.accounts.len(), 1);
        assert_eq!(
            grok.accounts[0].identity_quality,
            IdentityQuality::ProviderAccount
        );
        assert!(grok.accounts[0].automatic_collection);
    }

    #[test]
    fn current_and_legacy_kimi_paths_dedupe_by_jwt_user_identity() {
        let dir = TempDir::new();
        let token = jwt(r#"{"user_id":"kimi-user-one","exp":1900000000}"#);
        let body = format!(
            r#"{{"access_token":"{token}","refresh_token":"stable-refresh","expires_at":1900000000.0}}"#
        );
        write(
            &dir.path()
                .join(".kimi-code")
                .join("credentials")
                .join("kimi-code.json"),
            &body,
        );
        write(
            &dir.path()
                .join(".kimi")
                .join("credentials")
                .join("kimi-code.json"),
            &body,
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        let kimi = provider(&inventory.report, DetectedProviderId::Kimi);
        assert_eq!(kimi.state, ProviderPresence::Present);
        assert_eq!(kimi.accounts.len(), 1);
        assert_eq!(
            kimi.accounts[0].identity_quality,
            IdentityQuality::JwtSubject
        );
        assert!(kimi.accounts[0].automatic_collection);
    }

    /// Grok is still found by its name alone. Kimi is not, and the three tests
    /// below say why.
    #[test]
    fn new_provider_executables_without_credentials_are_logged_out() {
        let dir = TempDir::new();
        write(&dir.path().join("bin").join("grok"), "binary marker");
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        let found = provider(&inventory.report, DetectedProviderId::Grok);
        assert_eq!(found.state, ProviderPresence::InstalledLoggedOut);
        assert_eq!(found.recovery, Some(RecoveryAction::SignInToCli));
    }

    /// Finding F-205: a name is not an identity.
    ///
    /// `kimi` on this machine's PATH is Hermes Agent, an unrelated product
    /// that happens to share the word, and it was enough to report Kimi Code
    /// installed and to offer a sign in for a CLI that was never there. The
    /// executable now has to be corroborated by the installation it sits in or
    /// by the profile Kimi Code writes.
    #[test]
    fn an_executable_named_kimi_is_not_kimi_code_on_its_own() {
        let dir = TempDir::new();
        write(
            &dir.path().join("bin").join("kimi"),
            "an unrelated agent that shares the name",
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        let kimi = provider(&inventory.report, DetectedProviderId::Kimi);
        assert_eq!(kimi.state, ProviderPresence::Absent);
        assert_eq!(kimi.recovery, Some(RecoveryAction::ManualEntry));
    }

    #[test]
    fn kimi_code_installed_under_its_own_directory_is_found() {
        let dir = TempDir::new();
        let installed = dir.path().join("kimi-code").join("bin");
        write(&installed.join("kimi"), "binary marker");
        let mut discovery = context(DiscoveryPlatform::Linux, dir.path());
        discovery.path_entries = vec![installed];
        let inventory = scan_inventory(&discovery, 1_800_000_000_000);
        let kimi = provider(&inventory.report, DetectedProviderId::Kimi);
        assert_eq!(kimi.state, ProviderPresence::InstalledLoggedOut);
        assert_eq!(kimi.recovery, Some(RecoveryAction::SignInToCli));
    }

    #[test]
    fn kimi_code_with_its_own_profile_is_found_wherever_it_sits_on_path() {
        let dir = TempDir::new();
        write(&dir.path().join("bin").join("kimi"), "binary marker");
        write(
            &dir.path().join(".kimi-code").join("settings.json"),
            "{\"theme\":\"dark\"}",
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        let kimi = provider(&inventory.report, DetectedProviderId::Kimi);
        assert_eq!(kimi.state, ProviderPresence::InstalledLoggedOut);
        assert_eq!(kimi.recovery, Some(RecoveryAction::SignInToCli));
    }

    /// A `uv tool install` names the tool directory after the distribution,
    /// `kimi-cli`, rather than after the product, so an installation that is
    /// unmistakably Kimi Code sits in a directory the first version of this
    /// rule did not recognise.
    #[test]
    fn kimi_code_installed_by_uv_tool_is_found() {
        let dir = TempDir::new();
        let installed = dir
            .path()
            .join(".local")
            .join("share")
            .join("uv")
            .join("tools")
            .join("kimi-cli")
            .join("bin");
        write(&installed.join("kimi"), "binary marker");
        let mut discovery = context(DiscoveryPlatform::Linux, dir.path());
        discovery.path_entries = vec![installed];
        let inventory = scan_inventory(&discovery, 1_800_000_000_000);
        let kimi = provider(&inventory.report, DetectedProviderId::Kimi);
        assert_eq!(kimi.state, ProviderPresence::InstalledLoggedOut);
        assert_eq!(kimi.recovery, Some(RecoveryAction::SignInToCli));
    }

    #[test]
    fn a_managed_codex_device_login_is_discovered_from_its_owned_home() {
        let dir = TempDir::new();
        let root = dir.path().join("managed-codex");
        let session = root.join("abc123");
        let token = jwt(r#"{"account_id":"managed-account","exp":1900000000}"#);
        write(
            &session.join("auth.json"),
            &format!(r#"{{"tokens":{{"access_token":"{token}"}}}}"#),
        );
        let mut discovery = context(DiscoveryPlatform::Linux, dir.path());
        discovery.managed_codex_root = Some(root);
        let inventory = scan_inventory(&discovery, 1_800_000_000_000);
        let codex = provider(&inventory.report, DetectedProviderId::Codex);
        assert_eq!(codex.state, ProviderPresence::Present);
        assert_eq!(codex.accounts.len(), 1);
        assert!(inventory.credentials.contains_key(&(
            DetectedProviderId::Codex,
            codex.accounts[0].account_id.clone()
        )));
    }

    #[test]
    fn repair_empty_attempts_do_not_take_account_places() {
        let dir = TempDir::new();
        let root = dir.path().join("accounts/codex");
        for index in 0..80 {
            fs::create_dir_all(root.join(format!("attempt{index}"))).unwrap();
        }
        let last = fs::read_dir(&root).unwrap().last().unwrap().unwrap().path().join("auth.json");
        write(&last, "{}");
        let candidates = managed_codex_candidates(Some(&root), None);
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].path, last);
    }

    #[test]
    fn repair_registration_reads_the_completed_home_even_after_the_limit() {
        let dir = TempDir::new();
        let detection = DetectionStore::for_test_home(dir.path(), 1_800_000_000_000);
        let root = dir.path().join("accounts/codex");
        for index in 0..=MAX_MANAGED_CODEX_ACCOUNTS {
            let token = jwt(&format!(r#"{{"account_id":"account{index}","exp":1900000000}}"#));
            write(&root.join(format!("login{index}/auth.json")),
                &format!(r#"{{"tokens":{{"access_token":"{token}"}}}}"#));
        }
        let last = fs::read_dir(&root).unwrap().last().unwrap().unwrap().path();
        let id = detection.register_managed_account(&last).expect("completed login");
        assert_eq!(detection.codex_home(&id), fs::canonicalize(last).ok());
    }

    #[test]
    fn registering_a_managed_home_validates_then_rescans_it() {
        let dir = TempDir::new();
        let detection = DetectionStore::for_test_home(dir.path(), 1_800_000_000_000);
        let session = dir.path().join("accounts").join("codex").join("abc123");
        let token = jwt(r#"{"account_id":"managed-account","exp":1900000000}"#);
        write(
            &session.join("auth.json"),
            &format!(r#"{{"tokens":{{"access_token":"{token}"}}}}"#),
        );
        let account_id = detection
            .register_managed_account(&session)
            .expect("managed account");
        assert!(detection
            .account_ids(DetectedProviderId::Codex)
            .contains(&account_id));
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let alias_dir = TempDir::new();
            let alias = alias_dir.path().join("home");
            symlink(dir.path(), &alias).expect("home alias");
            let aliased_detection = DetectionStore::for_test_home(&alias, 1_800_000_000_000);
            assert_eq!(
                aliased_detection.register_managed_account(&alias.join("accounts/codex/abc123")),
                Some(account_id)
            );
            let escape = alias.join("accounts/codex/escape");
            symlink(alias_dir.path(), &escape).expect("escaping account");
            assert_eq!(aliased_detection.register_managed_account(&escape), None);
        }
    }

    #[cfg(unix)]
    #[test]
    fn aliased_ancestors_accept_vendor_files_but_refuse_escapes() {
        use std::os::unix::fs::symlink;

        let dir = TempDir::new();
        let real_home = dir.path().join("real");
        let home = dir.path().join("alias");
        let outside = dir.path().join("outside");
        write(&real_home.join("bin").join("grok"), "binary marker");
        write(&outside.join("grok"), "outside marker");
        symlink(&real_home, &home).expect("home alias");
        let discovery = context(DiscoveryPlatform::Linux, &home);
        assert_eq!(
            validated_launcher(DetectedProviderId::Grok, &discovery, &home.join("bin/grok")),
            Some(fs::canonicalize(real_home.join("bin/grok")).expect("real launcher"))
        );
        fs::remove_file(real_home.join("bin/grok")).expect("remove launcher");
        symlink(outside.join("grok"), real_home.join("bin/grok")).expect("escaping launcher");
        assert_eq!(
            validated_launcher(DetectedProviderId::Grok, &discovery, &home.join("bin/grok")),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_posix_package_launcher_symlink_is_resolved_and_accepted() {
        use std::os::unix::fs::symlink;

        let dir = TempDir::new();
        // Use a real home root even when the OS temp directory is an alias,
        // as /var is on macOS. The launcher itself is the link under test.
        let home = fs::canonicalize(dir.path()).expect("canonical home");
        let bin = home.join("bin");
        let package_bin = home
            .join(".nvm")
            .join("node_modules")
            .join("grok")
            .join("bin");
        write(&package_bin.join("grok.js"), "javascript marker");
        fs::create_dir_all(&bin).expect("bin directory");
        symlink(package_bin.join("grok.js"), bin.join("grok")).expect("launcher symlink");
        let mut discovery = context(DiscoveryPlatform::Linux, &home);
        discovery.path_entries = vec![bin.clone()];
        assert_eq!(
            installed_executable(DetectedProviderId::Grok, &discovery),
            Some(fs::canonicalize(package_bin.join("grok.js")).expect("canonical target"))
        );
        assert_eq!(
            provider(
                &scan_inventory(&discovery, 1_800_000_000_000).report,
                DetectedProviderId::Grok
            )
            .state,
            ProviderPresence::InstalledLoggedOut
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_posix_codex_npm_launcher_resolves_to_the_native_vendor_binary() {
        use std::os::unix::fs::symlink;

        let dir = TempDir::new();
        let home = fs::canonicalize(dir.path()).expect("canonical home");
        let bin = home.join("bin");
        let package_root = home
            .join(".nvm")
            .join("node_modules")
            .join("@openai")
            .join("codex");
        let launcher = package_root.join("bin").join("codex.js");
        let arm = std::env::consts::ARCH == "aarch64";
        let triple = if arm {
            "aarch64-unknown-linux-musl"
        } else {
            "x86_64-unknown-linux-musl"
        };
        let package = if arm { "codex-linux-arm64" } else { "codex-linux-x64" };
        let native = package_root
            .join("node_modules")
            .join("@openai")
            .join(package)
            .join("vendor")
            .join(triple)
            .join("codex")
            .join("codex");
        write(&launcher, "javascript launcher");
        write(&native, "native codex");
        fs::create_dir_all(&bin).expect("bin directory");
        symlink(&launcher, bin.join("codex")).expect("launcher symlink");
        let mut discovery = context(DiscoveryPlatform::Linux, &home);
        discovery.path_entries = vec![bin];
        assert_eq!(
            installed_executable(DetectedProviderId::Codex, &discovery),
            Some(fs::canonicalize(native).expect("canonical native binary"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_plain_native_codex_binary_is_accepted() {
        let dir = TempDir::new();
        let home = fs::canonicalize(dir.path()).expect("canonical home");
        let native = home.join("bin").join("codex");
        write(&native, "native codex");
        let mut discovery = context(DiscoveryPlatform::Linux, &home);
        discovery.path_entries = vec![home.join("bin")];
        assert_eq!(
            installed_executable(DetectedProviderId::Codex, &discovery),
            Some(fs::canonicalize(native).expect("canonical native binary"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_codex_link_to_anything_other_than_the_official_npm_launcher_is_refused() {
        use std::os::unix::fs::symlink;

        let dir = TempDir::new();
        let home = fs::canonicalize(dir.path()).expect("canonical home");
        let bin = home.join("bin");
        let unrelated = home.join(".nvm").join("unrelated-codex");
        write(&unrelated, "unrelated executable");
        fs::create_dir_all(&bin).expect("bin directory");
        symlink(&unrelated, bin.join("codex")).expect("launcher symlink");
        let mut discovery = context(DiscoveryPlatform::Linux, &home);
        discovery.path_entries = vec![bin];
        assert_eq!(
            installed_executable(DetectedProviderId::Codex, &discovery),
            None
        );
    }

    #[test]
    fn a_plain_codex_executable_wins_over_a_nearby_npm_tree() {
        let dir = TempDir::new();
        let home = fs::canonicalize(dir.path()).expect("canonical home");
        let bin = home.join("bin");
        let plain = bin.join("codex");
        write(&plain, "plain native executable");
        let (_, _, arch, _) = codex_native_layout(DiscoveryPlatform::Linux);
        let npm_native = bin
            .join("node_modules")
            .join("@openai")
            .join("codex")
            .join("vendor")
            .join(arch)
            .join("bin")
            .join("codex");
        write(&npm_native, "npm vendor executable");
        let mut discovery = context(DiscoveryPlatform::Linux, &home);
        discovery.path_entries = vec![bin];

        assert_eq!(
            installed_executable(DetectedProviderId::Codex, &discovery),
            canonical_existing_path(&plain)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_launcher_linked_outside_the_vendor_root_is_refused() {
        use std::os::unix::fs::symlink;

        let dir = TempDir::new();
        let outside = TempDir::new();
        let home = fs::canonicalize(dir.path()).expect("canonical home");
        let bin = home.join("bin");
        write(&outside.path().join("grok"), "untrusted binary");
        fs::create_dir_all(&bin).expect("bin directory");
        symlink(outside.path().join("grok"), bin.join("grok")).expect("launcher symlink");
        let mut discovery = context(DiscoveryPlatform::Linux, &home);
        discovery.path_entries = vec![bin];
        assert_eq!(
            installed_executable(DetectedProviderId::Grok, &discovery),
            None
        );
        assert_eq!(
            provider(
                &scan_inventory(&discovery, 1_800_000_000_000).report,
                DetectedProviderId::Grok
            )
            .state,
            ProviderPresence::Absent
        );
    }

    /// A reader that borrows another client's request contract may state that
    /// client's version, and only a version the installation published itself.
    #[test]
    fn a_client_version_comes_from_the_installation_or_not_at_all() {
        let dir = TempDir::new();
        let home = canonical_existing_path(dir.path()).expect("canonical temporary home");
        let bin = home.join("bin");
        write(&bin.join("grok"), "binary marker");
        let mut discovery = context(DiscoveryPlatform::Linux, &home);
        discovery.path_entries = vec![bin.clone()];

        /* An installation that publishes nothing about itself yields nothing,
        which is what keeps the request silent rather than inventive. */
        assert_eq!(
            installed_client_version(DetectedProviderId::Grok, &discovery),
            None
        );

        /* A Windows npm shim lives beside the prefix, while its scoped
        package manifest lives below the prefix's node_modules directory. */
        let npm_bin = home.join("bin");
        write(&npm_bin.join("codex.cmd"), "@echo off");
        let (_, _, windows_triple, _) = codex_native_layout(DiscoveryPlatform::Windows);
        let native_codex = npm_bin
            .join("node_modules")
            .join("@openai")
            .join("codex")
            .join("vendor")
            .join(windows_triple)
            .join("bin")
            .join("codex.exe");
        write(&native_codex, "native binary marker");
        write(
            &npm_bin
                .join("node_modules")
                .join("@openai")
                .join("codex")
                .join("package.json"),
            r#"{"name":"@openai/codex","version":"0.153.3"}"#,
        );
        let mut windows = context(DiscoveryPlatform::Windows, &home);
        windows.path_entries = vec![npm_bin];
        assert_eq!(
            installed_client_version(DetectedProviderId::Codex, &windows),
            Some("0.153.3".to_string())
        );
        assert_eq!(
            installed_executable(DetectedProviderId::Codex, &windows),
            Some(canonical_existing_path(&native_codex).expect("canonical native Codex"))
        );

        /* The npm layout: a shim in bin/, the manifest one level up. */
        /* A manifest for another package is not evidence about this binary,
        even when it carries a well shaped version. */
        write(
            &home.join("package.json"),
            r#"{"name":"grok-build","version":"1.4.2"}"#,
        );
        assert_eq!(
            installed_client_version(DetectedProviderId::Grok, &discovery),
            None
        );
        write(
            &home.join("package.json"),
            r#"{"name":"@xai-official/grok","version":"1.4.2"}"#,
        );
        assert_eq!(
            installed_client_version(DetectedProviderId::Grok, &discovery),
            Some("1.4.2".to_string())
        );
    }

    #[test]
    fn stale_credentials_name_the_cli_recovery() {
        let dir = TempDir::new();
        write(
            &dir.path().join(".claude").join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"stale-claude-token-value","expiresAt":1700000000000}}"#,
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Windows, dir.path()),
            1_800_000_000_000,
        );
        let account = &provider(&inventory.report, DetectedProviderId::Claude).accounts[0];
        assert_eq!(account.auth_state, DetectedAuthState::Stale);
        assert_eq!(account.recovery, Some(RecoveryAction::ReopenCli));
    }

    #[test]
    fn a_detected_secret_is_read_again_from_its_own_file() {
        let dir = TempDir::new();
        let token = "codex-access-token-for-one-profile";
        write(
            &dir.path().join(".codex").join("auth.json"),
            &format!(
                r#"{{"tokens":{{"access_token":"{token}","account_id":"provider-account"}}}}"#
            ),
        );
        let context = context(DiscoveryPlatform::Windows, dir.path());
        let inventory = scan_inventory(&context, 1_800_000_000_000);
        let account_id = provider(&inventory.report, DetectedProviderId::Codex).accounts[0]
            .account_id
            .clone();
        let store = DetectionStore {
            switches: crate::provider_switches::ProviderSwitches::at(None),
            context: context.into(),
            inventory: RwLock::new(inventory),
            scan_gate: Mutex::new(None),
            provisional_policy: None,
        };
        let secret = store
            .read_credential(DetectedProviderId::Codex, &account_id)
            .expect("credential");
        assert_eq!(secret.access_token.as_str(), token);
        assert_eq!(
            secret.provider_account_id.as_deref(),
            Some("provider-account")
        );
    }

    #[test]
    fn malformed_credentials_are_not_present() {
        let dir = TempDir::new();
        write(&dir.path().join(".codex").join("auth.json"), "not json");
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Windows, dir.path()),
            1_800_000_000_000,
        );
        let codex = provider(&inventory.report, DetectedProviderId::Codex);
        assert_eq!(codex.state, ProviderPresence::InstalledLoggedOut);
        assert!(codex.accounts.is_empty());
    }

    #[test]
    fn gemini_uses_the_id_token_subject_and_millisecond_expiry() {
        let dir = TempDir::new();
        let id_token = jwt(r#"{"sub":"google-user-one","email":"person@example.com"}"#);
        write(
            &dir.path().join(".gemini").join("oauth_creds.json"),
            &format!(
                r#"{{"access_token":"gemini-access-token-for-tests","id_token":"{id_token}","expiry_date":1900000000000}}"#
            ),
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Windows, dir.path()),
            1_800_000_000_000,
        );
        let gemini = provider(&inventory.report, DetectedProviderId::GeminiCli);
        assert_eq!(gemini.state, ProviderPresence::Present);
        assert_eq!(gemini.accounts.len(), 1);
        assert_eq!(gemini.accounts[0].auth_state, DetectedAuthState::Ready);
        assert_eq!(
            gemini.accounts[0].identity_quality,
            IdentityQuality::JwtSubject
        );
        assert_eq!(gemini.accounts[0].label, "p***@example.com");
        assert!(gemini.accounts[0].automatic_collection);
    }

    #[test]
    fn gemini_identity_deduplicates_across_credential_paths() {
        let dir = TempDir::new();
        let id_token = jwt(r#"{"sub":"same-google-user"}"#);
        let first = dir.path().join("first.json");
        let second = dir.path().join("nested").join("second.json");
        write(
            &first,
            &format!(r#"{{"access_token":"first-gemini-token","id_token":"{id_token}"}}"#),
        );
        write(
            &second,
            &format!(r#"{{"access_token":"second-gemini-token","id_token":"{id_token}"}}"#),
        );
        let first = parse_credential_file(DetectedProviderId::GeminiCli, &first);
        let second = parse_credential_file(DetectedProviderId::GeminiCli, &second);
        assert_eq!(first.len(), 1);
        assert_eq!(second.len(), 1);
        assert_eq!(
            opaque_account_id(DetectedProviderId::GeminiCli, &first[0].identity_material),
            opaque_account_id(DetectedProviderId::GeminiCli, &second[0].identity_material)
        );
    }

    #[test]
    fn gemini_refuses_an_access_token_as_an_account_identity() {
        let dir = TempDir::new();
        write(
            &dir.path().join(".gemini").join("oauth_creds.json"),
            r#"{"access_token":"rotating-token-with-no-id-token"}"#,
        );
        let inventory = scan_inventory(
            &context(DiscoveryPlatform::Linux, dir.path()),
            1_800_000_000_000,
        );
        let gemini = provider(&inventory.report, DetectedProviderId::GeminiCli);
        assert_eq!(gemini.state, ProviderPresence::InstalledLoggedOut);
        assert!(gemini.accounts.is_empty());
    }
}
