use crate::provider_detection::program;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use regex::Regex;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::fsx;

/// Pinned to this build, because a bare or unpinned `openlimiter` resolves to
/// whatever older global install the machine already has.
pub const CLAUDE_INSTALL_COMMAND: &str = concat!(
    "npx -y openlimiter@",
    env!("CARGO_PKG_VERSION"),
    " terminal install claude"
);
const CLI_CONFIG_ENV: &str = "OPENLIMITER_CLI_PATH";
const STATUSLINE_WRAPPER_FLAG: &str = "OPENLIMITER_CLAUDE_STATUSLINE_WRAPPER";
const CLI_PROBE_TIMEOUT_SECONDS: u64 = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaudePreflightKind {
    Ready,
    WrappableStatusLine,
    CliMissing,
    CliNotWorking,
    SettingsUnknown,
    GuidedManual,
}

fn statusline_wrapper_enabled() -> bool {
    std::env::var(STATUSLINE_WRAPPER_FLAG)
        .ok()
        .is_some_and(|value| value == "1" || value.eq_ignore_ascii_case("true"))
}

/// Typed facts only. No settings value is ever copied into this IPC shape.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ClaudePreflightVerdict {
    pub kind: ClaudePreflightKind,
    pub cli_found: bool,
    pub cli_working: bool,
    pub settings_present: bool,
    pub settings_shape_known: bool,
    pub foreign_status_line: bool,
    pub foreign_user_prompt_submit_hooks: bool,
    pub cli_path: Option<String>,
    pub install_command: &'static str,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClaudeConnectInput {
    #[serde(default)]
    pub configured_cli_path: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaudeConnectError {
    SettingsUnreadable,
}

impl fmt::Display for ClaudeConnectError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let sentence = match self {
            ClaudeConnectError::SettingsUnreadable => {
                "Claude Code settings are not readable in a supported shape."
            }
        };
        formatter.write_str(sentence)
    }
}

trait CliRuntime {
    fn resolve(&self, configured: Option<&str>) -> Option<PathBuf>;
    fn probe(&self, path: &Path) -> bool;
    /// Whether the pinned installer's private terminal runtime is in place,
    /// which is what its status line runs, with no global command at all.
    fn terminal_runtime_installed(&self) -> bool;
}

struct SystemCliRuntime;

/// Drop the Windows verbatim prefix that canonicalization adds.
///
/// `std::fs::canonicalize` answers on Windows with an extended length path,
/// `\\?\C:\...`, and the command interpreter cannot run one: it reports that
/// the path does not exist. That matters twice over, because this same string
/// is both what the probe executes and what gets written into the Claude Code
/// settings file, so a verbatim path means the check can never pass and the
/// entry we wrote could never run either. The prefix is removed rather than
/// canonicalization being dropped, because canonicalization is what proves the
/// path is real and resolves every link before anything is written down. The
/// cost is the old length limit, which a command line tool inside the user
/// profile is nowhere near.
fn without_verbatim_prefix(path: PathBuf) -> PathBuf {
    let Some(text) = path.to_str() else {
        return path;
    };
    if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{share}"));
    }
    match text.strip_prefix(r"\\?\") {
        /* Only a plain drive letter is unwrapped. Anything else keeps the
        prefix, because a device path without it names something different. */
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => path,
    }
}

/// Hand one already quoted line to the command interpreter, unescaped.
///
/// The interpreter wants a single argument that it parses itself, quotes and
/// all. The ordinary argument path escapes an embedded quote as a backslash
/// quote pair, which the interpreter does not understand: it reads the
/// backslash literally and then cannot find the program. So the line is passed
/// through verbatim on Windows, which is the only platform that reaches here.
#[cfg(windows)]
fn push_interpreter_line(command: &mut Command, line: String) {
    use std::os::windows::process::CommandExt as _;
    command.raw_arg(line);
}

#[cfg(not(windows))]
fn push_interpreter_line(command: &mut Command, line: String) {
    command.arg(line);
}

#[cfg(windows)]
fn suppress_probe_window(command: &mut Command) {
    use std::os::windows::process::CommandExt as _;
    // Windows preflight probes must never flash a console window.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn suppress_probe_window(_command: &mut Command) {}

fn regular_absolute(candidate: &Path) -> Option<PathBuf> {
    let usable = without_verbatim_prefix(program::executable(candidate)?);
    if !usable.is_absolute() {
        return None;
    }
    usable.to_str()?;
    Some(usable)
}

fn executable_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["openlimiter.cmd", "openlimiter.exe"]
    } else {
        &["openlimiter"]
    }
}

impl CliRuntime for SystemCliRuntime {
    fn resolve(&self, configured: Option<&str>) -> Option<PathBuf> {
        if let Some(configured) = configured {
            let candidate = PathBuf::from(configured);
            if !candidate.is_absolute() {
                return None;
            }
            return regular_absolute(&candidate);
        }
        if let Some(configured) = std::env::var_os(CLI_CONFIG_ENV) {
            let candidate = PathBuf::from(configured);
            if candidate.is_absolute() {
                if let Some(path) = regular_absolute(&candidate) {
                    return Some(path);
                }
            }
        }
        let started_in = std::env::current_dir().and_then(std::fs::canonicalize).ok();
        let mut folders: Vec<_> = program::person_path()
            .iter()
            .flat_map(std::env::split_paths)
            .filter(|folder| std::fs::canonicalize(folder).ok() != started_in)
            .collect();
        if cfg!(windows) {
            if let Some(app_data) = std::env::var_os("APPDATA") {
                folders.push(PathBuf::from(app_data).join("npm"));
            }
        } else {
            folders.extend(["/usr/local/bin", "/opt/homebrew/bin"].map(PathBuf::from));
            if let Some(home) = crate::state::home() {
                folders.push(home.join(".npm-global").join("bin"));
            }
        }
        folders.iter().find_map(|folder| {
            executable_names().iter().find_map(|name| regular_absolute(&folder.join(name)))
        })
    }

    fn probe(&self, path: &Path) -> bool {
        let Some(path) = regular_absolute(path) else { return false };
        let mut command = if cfg!(windows)
            && matches!(
                path.extension().and_then(|value| value.to_str()),
                Some("cmd" | "bat")
            ) {
            let Some(text) = path.to_str() else {
                return false;
            };
            // No Windows file name holds one of these.
            if text.chars().any(|character| {
                character.is_control() || matches!(character, '"' | '|' | '<' | '>')
            }) {
                return false;
            }
            let mut command = Command::new(crate::windows_system_tool::tool(&["cmd.exe"]));
            // `/s` removes the outer pair of quotes, so the path keeps its own
            // and `& ^ ( )` inside it stay text. Quotes do not protect a
            // percent sign: the empty `%cd:~,%` after it leaves no variable
            // name to expand. The CLI's own runner quotes the same way.
            command.args(["/d", "/e:on", "/v:off", "/s", "/c"]);
            let text = text.replace('%', "%%cd:~,%");
            push_interpreter_line(&mut command, format!("\"\"{text}\" statusline --probe\""));
            command
        } else {
            let mut command = Command::new(path);
            command.arg("statusline").arg("--probe");
            command
        };
        command
            .env("PATH", program::search_path(program::person_path()))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        command.current_dir(crate::windows_system_tool::system_directory());
        suppress_probe_window(&mut command);
        let Ok(mut child) = command.spawn() else {
            return false;
        };
        let deadline = Instant::now() + Duration::from_secs(CLI_PROBE_TIMEOUT_SECONDS);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return status.success(),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Ok(None) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                Err(_) => return false,
            }
        }
    }

    fn terminal_runtime_installed(&self) -> bool {
        crate::cli_config::runtime_home()
            .is_some_and(|home| crate::cli_config::terminal_runtime_installed(&home))
    }
}

struct SettingsRead {
    text: Zeroizing<String>,
    present: bool,
}

/// The folder Claude Code reads its settings from, decided the way the CLI
/// decides it: an absolute, nonempty `CLAUDE_CONFIG_DIR` with its links
/// followed, else `.claude` under the home.
fn claude_directory(configured: Option<PathBuf>, home: Option<PathBuf>) -> Option<PathBuf> {
    match configured {
        Some(folder) => folder
            .is_absolute()
            .then(|| std::fs::canonicalize(&folder).unwrap_or(folder)),
        None => home.map(|home| home.join(".claude")),
    }
}

fn settings_in(directory: &Path) -> Result<SettingsRead, ClaudeConnectError> {
    let file = directory.join("settings.json");
    fsx::reject_symlink(directory).map_err(|_| ClaudeConnectError::SettingsUnreadable)?;
    match std::fs::symlink_metadata(&file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(SettingsRead {
            text: Zeroizing::new("{}".to_string()),
            present: false,
        }),
        Err(_) => Err(ClaudeConnectError::SettingsUnreadable),
        Ok(_) => fsx::bounded_read(&file)
            .map(|text| SettingsRead {
                text: Zeroizing::new(text),
                present: true,
            })
            .ok_or(ClaudeConnectError::SettingsUnreadable),
    }
}

fn quoted_command(path: &Path, verb: &str) -> Option<String> {
    let text = path.to_str()?;
    if text.chars().any(char::is_control) {
        return None;
    }
    let escaped = if cfg!(windows) {
        if text.contains('"') {
            return None;
        }
        text.to_string()
    } else {
        text.replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('$', "\\$")
            .replace('`', "\\`")
    };
    Some(format!("\"{escaped}\" {verb}"))
}

fn current_wrapper_command(command: &str, cli_path: &Path) -> bool {
    let Some(prefix) = quoted_command(cli_path, "statusline --wrap ") else {
        return false;
    };
    let Some(encoded) = command.strip_prefix(&prefix) else {
        return false;
    };
    !encoded.is_empty()
        && encoded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn legacy_owned_command(command: &str, verb: &str) -> bool {
    let words: Vec<&str> = command.split_whitespace().collect();
    matches!(words.as_slice(), ["openlimiter", found] if *found == verb)
        || matches!(words.as_slice(), ["node", path, found] if path.contains("openlimiter") && *found == verb)
}

fn owned_command(command: &str, verb: &str, cli_path: &Path) -> bool {
    quoted_command(cli_path, verb).as_deref() == Some(command)
        || legacy_owned_command(command, verb)
}

fn exact_command_object(value: &serde_json::Value, verb: &str, cli_path: &Path) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if object.len() != 2
        || object.get("type").and_then(serde_json::Value::as_str) != Some("command")
    {
        return false;
    }
    object
        .get("command")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|command| owned_command(command, verb, cli_path))
}

/// The status line `openlimiter terminal install claude` writes: a launcher
/// named openlimiter run with `statusline --host`. Read by the same two
/// patterns the installer uses to tell its own line from one it replaces.
static INSTALLER_STATUS_LINE: LazyLock<[Regex; 2]> = LazyLock::new(|| {
    [
        r#"(?i)(?:^|[\\/"'\s])openlimiter(?:\.cjs|\.cmd|\.exe|\.sh|\.ps1)?(?:$|[\\/"'\s])"#,
        r"(?i)\bstatusline\s+--host\s+[A-Za-z0-9_-]+\b",
    ]
    .map(|pattern| Regex::new(pattern).expect("constant status line pattern"))
});

fn installer_status_line(value: &serde_json::Value) -> bool {
    value
        .get("command")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|command| INSTALLER_STATUS_LINE.iter().all(|pattern| pattern.is_match(command)))
}

fn exact_hook_entry(value: &serde_json::Value, cli_path: &Path) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if object.len() != 1 {
        return false;
    }
    let Some(hooks) = object.get("hooks").and_then(serde_json::Value::as_array) else {
        return false;
    };
    hooks.len() == 1 && exact_command_object(&hooks[0], "hook", cli_path)
}

struct SettingsAnalysis {
    shape_known: bool,
    foreign_status_line: bool,
    foreign_user_prompt_submit_hooks: bool,
    wrappable_status_line_command: Option<Zeroizing<String>>,
}

fn wrappable_status_line_command(
    value: &serde_json::Value,
    cli_path: &Path,
) -> Option<Zeroizing<String>> {
    let object = value.as_object()?;
    if object.get("type").and_then(serde_json::Value::as_str) != Some("command") {
        return None;
    }
    let command = object.get("command").and_then(serde_json::Value::as_str)?;
    if command.is_empty()
        || command.contains('\0')
        || owned_command(command, "statusline", cli_path)
        || current_wrapper_command(command, cli_path)
    {
        return None;
    }
    Some(Zeroizing::new(command.to_string()))
}

fn analyze_settings(text: &str, cli_path: &Path) -> SettingsAnalysis {
    let Ok(settings) = serde_json::from_str::<serde_json::Value>(text) else {
        return SettingsAnalysis {
            shape_known: false,
            foreign_status_line: false,
            foreign_user_prompt_submit_hooks: false,
            wrappable_status_line_command: None,
        };
    };
    let Some(root) = settings.as_object() else {
        return SettingsAnalysis {
            shape_known: false,
            foreign_status_line: false,
            foreign_user_prompt_submit_hooks: false,
            wrappable_status_line_command: None,
        };
    };
    let foreign_status_line = root.get("statusLine").is_some_and(|value| {
        !exact_command_object(value, "statusline", cli_path) && !installer_status_line(value)
    });
    let wrappable_status_line_command = root
        .get("statusLine")
        .and_then(|value| wrappable_status_line_command(value, cli_path));
    let Some(hooks) = root.get("hooks") else {
        return SettingsAnalysis {
            shape_known: true,
            foreign_status_line,
            foreign_user_prompt_submit_hooks: false,
            wrappable_status_line_command,
        };
    };
    let Some(hooks) = hooks.as_object() else {
        return SettingsAnalysis {
            shape_known: false,
            foreign_status_line,
            foreign_user_prompt_submit_hooks: false,
            wrappable_status_line_command,
        };
    };
    let Some(entries) = hooks.get("UserPromptSubmit") else {
        return SettingsAnalysis {
            shape_known: true,
            foreign_status_line,
            foreign_user_prompt_submit_hooks: false,
            wrappable_status_line_command,
        };
    };
    let Some(entries) = entries.as_array() else {
        return SettingsAnalysis {
            shape_known: false,
            foreign_status_line,
            foreign_user_prompt_submit_hooks: false,
            wrappable_status_line_command,
        };
    };
    SettingsAnalysis {
        shape_known: true,
        foreign_status_line,
        foreign_user_prompt_submit_hooks: entries
            .iter()
            .any(|entry| !exact_hook_entry(entry, cli_path)),
        wrappable_status_line_command,
    }
}

fn prepare_preflight(
    claude: Option<&Path>,
    configured: Option<&str>,
    runtime: &impl CliRuntime,
    wrapper_feature_enabled: bool,
) -> ClaudePreflightVerdict {
    let cli_path = runtime.resolve(configured);
    let cli_working = cli_path.as_deref().is_some_and(|path| runtime.probe(path));
    let fallback_path = if cfg!(windows) {
        Path::new("C:\\openlimiter-missing.exe")
    } else {
        Path::new("/openlimiter-missing")
    };
    let analysis_path = cli_path.as_deref().unwrap_or(fallback_path);
    let settings = claude.and_then(|directory| settings_in(directory).ok());
    let settings_present = settings.as_ref().is_some_and(|value| value.present);
    let analysis = settings
        .as_ref()
        .map(|value| analyze_settings(&value.text, analysis_path))
        .unwrap_or(SettingsAnalysis {
            shape_known: false,
            foreign_status_line: false,
            foreign_user_prompt_submit_hooks: false,
            wrappable_status_line_command: None,
        });
    let kind = if !cli_working && !runtime.terminal_runtime_installed() {
        if cli_path.is_none() {
            ClaudePreflightKind::CliMissing
        } else {
            ClaudePreflightKind::CliNotWorking
        }
    } else if !analysis.shape_known {
        ClaudePreflightKind::SettingsUnknown
    } else if analysis.foreign_user_prompt_submit_hooks {
        ClaudePreflightKind::GuidedManual
    } else if analysis.foreign_status_line {
        if wrapper_feature_enabled && analysis.wrappable_status_line_command.is_some() {
            ClaudePreflightKind::WrappableStatusLine
        } else {
            ClaudePreflightKind::GuidedManual
        }
    } else {
        ClaudePreflightKind::Ready
    };
    let wire_path = cli_path
        .as_ref()
        .and_then(|path| path.to_str())
        .map(str::to_string);
    ClaudePreflightVerdict {
        kind,
        cli_found: cli_path.is_some(),
        cli_working,
        settings_present,
        settings_shape_known: analysis.shape_known,
        foreign_status_line: analysis.foreign_status_line,
        foreign_user_prompt_submit_hooks: analysis.foreign_user_prompt_submit_hooks,
        cli_path: wire_path,
        install_command: CLAUDE_INSTALL_COMMAND,
    }
}

pub(crate) fn configured_directory() -> Option<PathBuf> {
    claude_directory(
        crate::state::non_empty("CLAUDE_CONFIG_DIR"),
        crate::state::home(),
    )
}

pub fn preflight(input: ClaudeConnectInput) -> ClaudePreflightVerdict {
    prepare_preflight(
        configured_directory().as_deref(),
        input.configured_cli_path.as_deref(),
        &SystemCliRuntime,
        statusline_wrapper_enabled(),
    )
}

pub fn unavailable_preflight() -> ClaudePreflightVerdict {
    ClaudePreflightVerdict {
        kind: ClaudePreflightKind::SettingsUnknown,
        cli_found: false,
        cli_working: false,
        settings_present: false,
        settings_shape_known: false,
        foreign_status_line: false,
        foreign_user_prompt_submit_hooks: false,
        cli_path: None,
        install_command: CLAUDE_INSTALL_COMMAND,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    const SETTINGS_CANARY: &str = "settings-secret-canary-never-export-123456";

    struct FakeRuntime {
        path: Option<PathBuf>,
        works: bool,
        terminal_runtime: bool,
    }

    impl FakeRuntime {
        fn working(path: PathBuf) -> Self {
            Self {
                path: Some(path),
                works: true,
                terminal_runtime: false,
            }
        }
    }

    impl CliRuntime for FakeRuntime {
        fn resolve(&self, _configured: Option<&str>) -> Option<PathBuf> {
            self.path.clone()
        }

        fn probe(&self, path: &Path) -> bool {
            self.works && self.path.as_deref() == Some(path)
        }

        fn terminal_runtime_installed(&self) -> bool {
            self.terminal_runtime
        }
    }

    fn absolute_cli(dir: &TempDir) -> PathBuf {
        dir.path().join(if cfg!(windows) {
            "npm/openlimiter.cmd"
        } else {
            "npm/bin/openlimiter"
        })
    }

    fn write_settings(dir: &TempDir, text: &str) -> PathBuf {
        let claude = dir.path().join(".claude");
        std::fs::create_dir_all(&claude).expect("directory");
        let file = claude.join("settings.json");
        std::fs::write(&file, text).expect("settings");
        file
    }

    #[test]
    fn a_resolved_path_never_keeps_the_verbatim_prefix() {
        /* The command interpreter refuses a verbatim path outright, so a
        resolved tool carrying one would fail its own probe and would also be
        written into the settings file as an entry that can never run. */
        assert_eq!(
            without_verbatim_prefix(PathBuf::from(r"\\?\C:\tools\openlimiter.cmd")),
            PathBuf::from(r"C:\tools\openlimiter.cmd")
        );
        assert_eq!(
            without_verbatim_prefix(PathBuf::from(r"\\?\UNC\server\share\openlimiter.cmd")),
            PathBuf::from(r"\\server\share\openlimiter.cmd")
        );
        /* A path that never had the prefix is returned exactly as it came. */
        assert_eq!(
            without_verbatim_prefix(PathBuf::from("/usr/local/bin/openlimiter")),
            PathBuf::from("/usr/local/bin/openlimiter")
        );
    }

    #[test]
    #[cfg(windows)]
    fn a_real_resolved_tool_is_runnable_by_the_command_interpreter() {
        /* The regression this closes: a canonicalized path that the probe
        cannot execute made every Windows machine report the tool as broken. */
        let dir = TempDir::new();
        let bin = dir.path().join("npm");
        std::fs::create_dir_all(&bin).expect("directory");
        let file = bin.join("openlimiter.cmd");
        std::fs::write(&file, "@echo off\r\nexit /b 0\r\n").expect("tool");
        let resolved = regular_absolute(&file).expect("resolved");
        assert!(
            !resolved.to_str().expect("text").starts_with(r"\\?\"),
            "a resolved tool path must not carry the verbatim prefix"
        );
        assert!(
            SystemCliRuntime.probe(&resolved),
            "the probe refused a runnable tool at {}",
            resolved.display()
        );
    }

    /// The real interpreter and a real `.cmd`: the tool runs, it receives
    /// exactly the probe's two words, and no part of its path is read as a
    /// second command or a variable.
    #[test]
    #[cfg(windows)]
    fn the_probe_runs_a_tool_whose_path_holds_every_character_cmd_reads() {
        for folder in [
            "with spaces",
            "a&b",
            "a b & c",
            "%PATH%",
            "100% real",
            "^caret^",
            "!PATH!",
            "(x) 'y'",
            "é ü 日本",
            "a b & c %PATH% 100% ^d !e! (f) é 日本 'g'",
        ] {
            let dir = TempDir::new();
            let bin = dir.path().join(folder);
            std::fs::create_dir_all(&bin).expect("directory");
            let file = bin.join("openlimiter.cmd");
            std::fs::write(&file, "@echo %*> \"%~dp0arguments.txt\"\r\n@exit /b 0\r\n").expect("tool");
            assert!(SystemCliRuntime.probe(&file), "the probe refused a tool in {folder}");
            let received = std::fs::read_to_string(bin.join("arguments.txt")).expect("the tool ran");
            assert_eq!(received.trim_end(), "statusline --probe", "{folder}");
            assert_eq!(std::fs::read_dir(&bin).expect("listing").count(), 2, "{folder}");
            std::fs::write(&file, "@exit /b 3\r\n").expect("tool");
            assert!(!SystemCliRuntime.probe(&file), "a failing tool passed in {folder}");
        }
    }

    #[test]
    #[cfg(windows)]
    fn path_search_never_selects_a_tool_from_the_current_directory() {
        use std::sync::Mutex;

        static ENVIRONMENT_LOCK: Mutex<()> = Mutex::new(());
        let _guard = ENVIRONMENT_LOCK.lock().expect("environment lock");
        let dir = TempDir::new();
        let planted = dir.path().join("openlimiter.cmd");
        std::fs::write(&planted, "@echo off\r\nexit /b 0\r\n").expect("planted tool");

        let original_directory = std::env::current_dir().expect("current directory");
        let original_path = std::env::var_os("PATH");
        let original_app_data = std::env::var_os("APPDATA");
        let original_configured = std::env::var_os(CLI_CONFIG_ENV);
        std::env::set_current_dir(dir.path()).expect("fixture current directory");
        std::env::set_var("PATH", format!(".;{};", dir.path().display()));
        std::env::set_var("APPDATA", dir.path().join("empty-app-data"));
        std::env::remove_var(CLI_CONFIG_ENV);

        let resolved = SystemCliRuntime.resolve(None);

        std::env::set_current_dir(original_directory).expect("restore current directory");
        match original_path {
            Some(value) => std::env::set_var("PATH", value),
            None => std::env::remove_var("PATH"),
        }
        match original_app_data {
            Some(value) => std::env::set_var("APPDATA", value),
            None => std::env::remove_var("APPDATA"),
        }
        match original_configured {
            Some(value) => std::env::set_var(CLI_CONFIG_ENV, value),
            None => std::env::remove_var(CLI_CONFIG_ENV),
        }

        assert_eq!(
            resolved, None,
            "PATH selected the planted current directory tool"
        );
    }

    #[test]
    fn preflight_reads_the_profile_claude_code_is_told_to_use() {
        let dir = TempDir::new();
        let home = dir.path().join("home");
        let work = dir.path().join("work profile");
        std::fs::create_dir_all(&work).expect("directory");
        std::fs::write(
            work.join("settings.json"),
            r#"{"statusLine":{"type":"command","command":"other meter"}}"#,
        )
        .expect("settings");
        let runtime = FakeRuntime::working(absolute_cli(&dir));
        let foreign = |configured: Option<PathBuf>| {
            let claude = claude_directory(configured, Some(home.clone()));
            prepare_preflight(claude.as_deref(), None, &runtime, false).foreign_status_line
        };
        assert!(foreign(Some(work.clone())));
        assert!(!foreign(None));
        assert_eq!(claude_directory(None, Some(home.clone())), Some(home.join(".claude")));
        assert_eq!(claude_directory(Some(PathBuf::from("relative")), Some(home)), None);
    }

    #[test]
    fn preflight_refuses_a_foreign_status_line() {
        let dir = TempDir::new();
        write_settings(
            &dir,
            r#"{"statusLine":{"type":"command","command":"other meter"}}"#,
        );
        let runtime = FakeRuntime::working(absolute_cli(&dir));
        let verdict = prepare_preflight(Some(&dir.path().join(".claude")), None, &runtime, false);
        assert_eq!(verdict.kind, ClaudePreflightKind::GuidedManual);
        assert!(verdict.cli_found);
        assert!(verdict.cli_working);
        assert!(verdict.settings_shape_known);
        assert!(verdict.foreign_status_line);
        assert!(!verdict.foreign_user_prompt_submit_hooks);
    }

    #[test]
    fn enabled_flag_offers_a_readable_foreign_status_line_wrapper() {
        let dir = TempDir::new();
        write_settings(
            &dir,
            r#"{"statusLine":{"type":"command","command":"other meter"}}"#,
        );
        let runtime = FakeRuntime::working(absolute_cli(&dir));
        let verdict = prepare_preflight(Some(&dir.path().join(".claude")), None, &runtime, true);
        assert_eq!(verdict.kind, ClaudePreflightKind::WrappableStatusLine);
        assert!(verdict.foreign_status_line);
        assert!(!verdict.foreign_user_prompt_submit_hooks);
    }

    #[test]
    fn enabled_flag_still_refuses_a_foreign_prompt_hook() {
        let dir = TempDir::new();
        write_settings(
            &dir,
            concat!(
                r#"{"statusLine":{"type":"command","command":"other meter"},"#,
                r#""hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"other hook"}]}]}}"#,
            ),
        );
        let runtime = FakeRuntime::working(absolute_cli(&dir));
        let verdict = prepare_preflight(Some(&dir.path().join(".claude")), None, &runtime, true);
        assert_eq!(verdict.kind, ClaudePreflightKind::GuidedManual);
        assert!(verdict.foreign_status_line);
        assert!(verdict.foreign_user_prompt_submit_hooks);
    }

    #[test]
    fn enabled_flag_refuses_an_unreadable_status_line_command() {
        let dir = TempDir::new();
        write_settings(&dir, r#"{"statusLine":{"type":"command","command":42}}"#);
        let runtime = FakeRuntime::working(absolute_cli(&dir));
        let verdict = prepare_preflight(Some(&dir.path().join(".claude")), None, &runtime, true);
        assert_eq!(verdict.kind, ClaudePreflightKind::GuidedManual);
        assert!(verdict.foreign_status_line);
    }

    #[test]
    fn enabled_flag_never_wraps_an_existing_wrapper_again() {
        let dir = TempDir::new();
        let cli = absolute_cli(&dir);
        let wrapper = quoted_command(&cli, "statusline --wrap Zm9yZWlnbiBzdGF0dXM").expect("wrapper");
        let settings = serde_json::to_string(&serde_json::json!({
            "statusLine": {
                "type": "command",
                "command": wrapper
            }
        }))
        .expect("settings");
        write_settings(&dir, &settings);
        let runtime = FakeRuntime::working(cli);
        let verdict = prepare_preflight(Some(&dir.path().join(".claude")), None, &runtime, true);
        assert_eq!(verdict.kind, ClaudePreflightKind::GuidedManual);
        assert!(verdict.foreign_status_line);
    }

    #[test]
    fn preflight_refuses_a_foreign_user_prompt_submit_hook() {
        let dir = TempDir::new();
        write_settings(
            &dir,
            r#"{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"other hook"}]}]}}"#,
        );
        let runtime = FakeRuntime::working(absolute_cli(&dir));
        let verdict = prepare_preflight(Some(&dir.path().join(".claude")), None, &runtime, false);
        assert_eq!(verdict.kind, ClaudePreflightKind::GuidedManual);
        assert!(!verdict.foreign_status_line);
        assert!(verdict.foreign_user_prompt_submit_hooks);
    }

    #[test]
    fn cli_missing_has_the_one_copyable_install_command() {
        let dir = TempDir::new();
        write_settings(&dir, "{}");
        let runtime = FakeRuntime {
            path: None,
            works: false,
            terminal_runtime: false,
        };
        let verdict = prepare_preflight(Some(&dir.path().join(".claude")), None, &runtime, false);
        assert_eq!(verdict.kind, ClaudePreflightKind::CliMissing);
        assert!(!verdict.cli_found);
        assert!(!verdict.cli_working);
        assert_eq!(
            verdict.install_command,
            format!("npx -y openlimiter@{} terminal install claude", env!("CARGO_PKG_VERSION"))
        );
    }

    #[test]
    fn an_installed_terminal_runtime_is_installed_without_a_global_command() {
        let dir = TempDir::new();
        write_settings(&dir, "{}");
        // The pinned installer leaves no global command, or an old one that no longer answers.
        for path in [None, Some(absolute_cli(&dir))] {
            let runtime = FakeRuntime {
                path,
                works: false,
                terminal_runtime: true,
            };
            let verdict = prepare_preflight(Some(&dir.path().join(".claude")), None, &runtime, false);
            assert_eq!(verdict.kind, ClaudePreflightKind::Ready);
        }
    }

    #[test]
    fn only_a_status_line_the_installer_did_not_write_is_foreign() {
        let dir = TempDir::new();
        let runtime = FakeRuntime {
            path: None,
            works: false,
            terminal_runtime: true,
        };
        for (command, foreign) in [
            (
                r#""C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\Users\Person\.openlimiter\terminal-launchers\abc\openlimiter.ps1" statusline --host claude"#,
                false,
            ),
            (
                "C:/Users/Person/.openlimiter/terminal-runtime/node.exe C:/Users/Person/.openlimiter/terminal-runtime/openlimiter.cjs statusline --host claude",
                false,
            ),
            (
                "/bin/sh '/home/person/.openlimiter/terminal-launchers/abc/openlimiter.sh' statusline --host claude",
                false,
            ),
            ("/home/person/bin/my-meter --compact", true),
        ] {
            // The installer keeps the keys of the line it replaced, padding included.
            let settings = serde_json::json!({
                "statusLine": { "type": "command", "command": command, "padding": 0 }
            });
            write_settings(&dir, &settings.to_string());
            let verdict = prepare_preflight(Some(&dir.path().join(".claude")), None, &runtime, false);
            assert_eq!(verdict.foreign_status_line, foreign, "{command}");
        }
    }

    #[test]
    fn native_claude_setup_only_checks_settings() {
        for verb in ["apply", "disconnect"] {
            assert!(!include_str!("claude_connect.rs").contains(&format!("pub fn {verb}(")),
                "native installer still exports {verb}");
        }
    }

    #[test]
    fn settings_canary_never_reaches_an_ipc_error_or_debug_payload() {
        let dir = TempDir::new();
        write_settings(
            &dir,
            &format!(r#"{{"unrelatedSecret":"{SETTINGS_CANARY}"}}"#),
        );
        let runtime = FakeRuntime::working(absolute_cli(&dir));
        let prepared = prepare_preflight(Some(&dir.path().join(".claude")), None, &runtime, false);
        let payload = serde_json::to_string(&prepared).expect("wire");
        let error = ClaudeConnectError::SettingsUnreadable;
        for exported in [payload, format!("{error:?}"), error.to_string()] {
            assert!(!exported.contains(SETTINGS_CANARY));
        }
        let source = include_str!("claude_connect.rs");
        for forbidden in [["print", "ln!"], ["eprint", "ln!"]] {
            assert!(!source.contains(&forbidden.concat()));
        }
    }
}
