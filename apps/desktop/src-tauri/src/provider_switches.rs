use std::{collections::BTreeSet, path::PathBuf, sync::Mutex};

use crate::provider_detection::DetectedProviderId;

/// User removals are independent of detection and collection state.
pub struct ProviderSwitches {
    file: Option<PathBuf>,
    disabled: Mutex<BTreeSet<DetectedProviderId>>,
    pub(crate) changed: crate::state::ViewWake,
    /// Switched off in a newer version. Kept, so it is still off after the next update.
    unknown: BTreeSet<String>,
}

impl ProviderSwitches {
    pub fn at(directory: Option<PathBuf>) -> Self {
        let file = directory.map(|dir| dir.join("provider-switches.json"));
        let mut unknown = BTreeSet::new();
        let disabled = file.as_ref().map_or_else(BTreeSet::new, |path| {
            match crate::fsx::bounded_read_result(path, crate::fsx::MAX_STATE_FILE_BYTES) {
                Err(crate::fsx::ReadFailure::Missing) => BTreeSet::new(),
                result => result.ok()
                    .and_then(|text| serde_json::from_str::<BTreeSet<String>>(&text).ok())
                    .map(|names| {
                        let known = |name: &String| DetectedProviderId::from_saved(name);
                        unknown = names.iter().filter(|name| known(name).is_none()).cloned().collect();
                        names.iter().filter_map(known).collect()
                    })
                    .unwrap_or_else(|| DetectedProviderId::ALL.into_iter().collect()),
            }
        });
        Self {
            file,
            disabled: Mutex::new(disabled),
            changed: Default::default(),
            unknown,
        }
    }

    pub fn disabled(&self) -> Vec<DetectedProviderId> {
        self.disabled
            .lock()
            .map(|held| held.iter().copied().collect())
            .unwrap_or_else(|_| DetectedProviderId::ALL.to_vec())
    }

    pub fn enabled(&self, provider: DetectedProviderId) -> bool {
        self.disabled
            .lock()
            .map(|held| !held.contains(&provider))
            .unwrap_or(false)
    }

    pub fn set(&self, provider: DetectedProviderId, enabled: bool) -> Result<(), String> {
        let error = || "Provider settings could not be saved. Try again.".to_string();
        let mut held = self.disabled.lock().map_err(|_| error())?;
        let mut next = held.clone();
        if enabled {
            next.remove(&provider);
        } else {
            next.insert(provider);
        }
        let path = self.file.as_ref().ok_or_else(error)?;
        let known = serde_json::to_value(&next).map_err(|_| error())?;
        let mut names: Vec<_> = known.as_array().ok_or_else(error)?.iter().filter_map(|name| name.as_str()).collect();
        names.extend(self.unknown.iter().map(String::as_str));
        let text = serde_json::to_string(&names).map_err(|_| error())?;
        crate::cli_config::with_lock(path.parent().ok_or_else(error)?, |held| {
            if !held.owned() {
                return Err(error());
            }
            crate::fsx::atomic_write_guarded(path, &text, &|| held.owned()).map_err(|_| error())
        }).map_err(|_| error())??;
        *held = next;
        self.changed.notify();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switches_default_on_and_remember_each_provider_across_restarts() {
        let dir = crate::test_support::TempDir::new();
        let switches = ProviderSwitches::at(Some(dir.path().into()));
        for provider in DetectedProviderId::ALL {
            assert!(switches.enabled(provider));
            switches.set(provider, false).unwrap();
            assert!(!ProviderSwitches::at(Some(dir.path().into())).enabled(provider));
            switches.set(provider, true).unwrap();
            assert!(ProviderSwitches::at(Some(dir.path().into())).enabled(provider));
        }
    }

    #[test]
    fn a_tool_only_a_newer_version_knows_switches_nothing_else_off_and_stays_off() {
        let dir = crate::test_support::TempDir::new();
        let file = dir.path().join("provider-switches.json");
        std::fs::write(&file, r#"["codex","a_newer_tool"]"#).unwrap();
        let switches = ProviderSwitches::at(Some(dir.path().into()));
        assert_eq!(switches.disabled(), [DetectedProviderId::Codex]);
        switches.set(DetectedProviderId::Codex, true).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"["a_newer_tool"]"#);
    }

    #[test]
    fn failed_write_keeps_the_previous_state_and_unreadable_state_stops_reads() {
        let switches = ProviderSwitches::at(None);
        assert!(switches.set(DetectedProviderId::Codex, false).is_err());
        assert!(switches.enabled(DetectedProviderId::Codex));
        let dir = crate::test_support::TempDir::new();
        std::fs::write(dir.path().join("provider-switches.json"), "invalid").unwrap();
        assert_eq!(
            ProviderSwitches::at(Some(dir.path().into()))
                .disabled()
                .len(),
            DetectedProviderId::ALL.len()
        );
    }
}
