//! Programs are started by their full path, never by a bare name.
//!
//! A relative folder on PATH means wherever the app happened to start, and on
//! Unix a folder everyone may write to can hold anyone's program. Everything
//! else on PATH is what the person's own shell would run, group writable
//! Homebrew and `~/.local/bin` folders included.
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};

#[cfg(unix)]
fn shared(info: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    info.mode() & 0o002 != 0
}

#[cfg(not(unix))]
fn shared(_info: &fs::Metadata) -> bool {
    false
}

fn safe_directory(directory: &Path) -> bool {
    directory.is_absolute()
        && fs::metadata(directory).is_ok_and(|info| info.is_dir() && !shared(&info))
}

/// The real file behind a launcher. A package manager may link the two, so
/// both folders are checked.
pub(crate) fn executable(candidate: &Path) -> Option<PathBuf> {
    let target = fs::canonicalize(candidate).ok()?;
    let info = fs::metadata(&target).ok()?;
    (info.is_file()
        && !shared(&info)
        && safe_directory(candidate.parent()?)
        && safe_directory(target.parent()?))
    .then_some(target)
}

/// On macOS the login shell's PATH, filled in the background from the first
/// moment (`host::import_login_path`), because an app started from the Dock
/// is given almost none of it.
#[cfg(all(target_os = "macos", not(test)))]
pub(crate) static LOGIN_PATH: std::sync::OnceLock<Option<OsString>> = std::sync::OnceLock::new();

/// The PATH the person's own shell would search. On macOS it can wait for
/// that shell to start, so only a worker thread may ask, never the window's.
pub(crate) fn person_path() -> Option<OsString> {
    #[cfg(all(target_os = "macos", not(test)))]
    if let Some(path) = LOGIN_PATH.wait() {
        return Some(path.clone());
    }
    env::var_os("PATH")
}

/// The PATH a child gets: a script can still start node through its shebang
/// or a Windows shim.
pub(crate) fn search_path(path: Option<OsString>) -> OsString {
    let folders = path.iter().flat_map(env::split_paths).filter(|dir| safe_directory(dir));
    let filtered = env::join_paths(folders).unwrap_or_default();
    // An empty PATH is a search of the current directory on Unix.
    if cfg!(unix) && filtered.is_empty() {
        OsString::from("/dev/null")
    } else {
        filtered
    }
}

pub(crate) fn find(path: &OsStr, names: &[&str]) -> Option<PathBuf> {
    env::split_paths(path).find_map(|directory| {
        names.iter().find_map(|name| {
            let candidate = directory.join(name);
            executable(&candidate)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if candidate.metadata().ok()?.permissions().mode() & 0o111 == 0 {
                    return None;
                }
            }
            // A shim such as Volta dispatches by its invoked name.
            Some(candidate)
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    fn folder(dir: &TempDir, name: &str, mode: u32) -> PathBuf {
        let folder = dir.path().join(name);
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("tool"), "not run").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(folder.join("tool"), fs::Permissions::from_mode(0o775)).unwrap();
            fs::set_permissions(&folder, fs::Permissions::from_mode(mode)).unwrap();
        }
        let _ = mode;
        folder
    }

    #[test]
    fn a_search_skips_relative_and_everyones_folders_but_not_a_homebrew_one() {
        let dir = TempDir::new();
        let everyones = folder(&dir, "everyones", 0o777);
        let homebrew = folder(&dir, "homebrew", 0o775);
        let path = env::join_paths([Path::new(""), Path::new("."), Path::new("bin"), &everyones, &homebrew]).unwrap();
        let kept: Vec<_> = env::split_paths(&search_path(Some(path.clone()))).collect();
        let expected = if cfg!(unix) { vec![homebrew] } else { vec![everyones, homebrew] };
        assert_eq!(kept, expected);
        assert_eq!(find(&path, &["tool"]), Some(expected[0].join("tool")));
        assert!(executable(Path::new("tool")).is_none());
    }
}
