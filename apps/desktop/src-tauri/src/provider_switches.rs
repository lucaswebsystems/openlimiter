use std::{collections::BTreeSet, path::PathBuf, sync::Mutex};

use crate::provider_detection::DetectedProviderId;

const EXTRA_SWITCHES: &str = "provider-switches-extra.json";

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
            let mut disabled = BTreeSet::new();
            for file in [path.clone(), path.with_file_name(EXTRA_SWITCHES)] {
                let names = match crate::fsx::bounded_read_result(&file, crate::fsx::MAX_STATE_FILE_BYTES) {
                    Err(crate::fsx::ReadFailure::Missing) => continue,
                    result => result.ok().and_then(|text| serde_json::from_str::<BTreeSet<String>>(&text).ok()),
                };
                let Some(names) = names else { return DetectedProviderId::ALL.into_iter().collect() };
                for name in names {
                    if let Some(id) = DetectedProviderId::from_saved(&name) {
                        disabled.insert(id);
                    } else {
                        unknown.insert(name);
                    }
                }
            }
            disabled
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
        let (legacy, extra): (Vec<_>, Vec<_>) = next.iter().copied().partition(|id| id.legacy());
        let main = serde_json::to_string(&legacy).map_err(|_| error())?;
        let mut names = serde_json::to_value(extra).map_err(|_| error())?;
        names.as_array_mut().ok_or_else(error)?.extend(self.unknown.iter().cloned().map(serde_json::Value::String));
        crate::cli_config::with_lock(path.parent().ok_or_else(error)?, |held| {
            if !held.owned() {
                return Err(error());
            }
            crate::fsx::atomic_write_guarded(&path.with_file_name(EXTRA_SWITCHES), &names.to_string(), &|| held.owned())
                .map_err(|_| error())?;
            crate::fsx::atomic_write_guarded(path, &main, &|| held.owned()).map_err(|_| error())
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
    fn released_switches_can_enable_codex_without_enabling_amp() {
        use crate::test_support::ReleasedProvider;
        let dir = crate::test_support::TempDir::new();
        let path = dir.path().join("provider-switches.json");
        let switches = ProviderSwitches::at(Some(dir.path().into()));
        switches.set(DetectedProviderId::Codex, false).unwrap();
        switches.set(DetectedProviderId::Amp, false).unwrap();
        let mut old = crate::fsx::bounded_read(&path)
            .and_then(|text| serde_json::from_str::<BTreeSet<ReleasedProvider>>(&text).ok())
            .expect("2.1.14 would disable every provider");
        assert!(old.remove(&ReleasedProvider::Codex));
        std::fs::write(path, serde_json::to_string(&old).unwrap()).unwrap();
        assert_eq!(ProviderSwitches::at(Some(dir.path().into())).disabled(), [DetectedProviderId::Amp]);
        std::fs::write(dir.path().join("provider-switches-extra.json"), "{").unwrap();
        assert_eq!(ProviderSwitches::at(Some(dir.path().into())).disabled(), DetectedProviderId::ALL);
    }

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
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "[]");
        assert_eq!(std::fs::read_to_string(dir.path().join(EXTRA_SWITCHES)).unwrap(), r#"["a_newer_tool"]"#);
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
