use std::collections::HashSet;

use serde::Deserialize;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::{AppHandle, Manager, Runtime};

use crate::provider_order::ProviderOrder;

pub const ID: &str = "openlimiter-tray";

/// The most providers one update may carry: every provider the registry's
/// directory lists, each at most once.
fn provider_limit() -> usize {
    crate::rail::directory_providers().len()
}

const ICON_UNKNOWN: &[u8] = include_bytes!("../icons/tray-unknown-32.png");
const ICON_OK: &[u8] = include_bytes!("../icons/tray-ok-32.png");
const ICON_WATCH: &[u8] = include_bytes!("../icons/tray-watch-32.png");
const ICON_HIGH: &[u8] = include_bytes!("../icons/tray-high-32.png");
const ICON_CRITICAL: &[u8] = include_bytes!("../icons/tray-critical-32.png");

/// One configured provider and its worst window reading, delivered by the webview.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ProviderStatus {
    pub provider: String,
    pub usage_percent: Option<f64>,
}

/// Where the trial entry sends somebody, and where the phone entry does.
///
/// Both open the hub in the browser rather than a window here, because both
/// end in a place only the hub can be: a trial is granted by the service, and
/// a phone is paired by a page the phone itself can open.
pub const TRIAL_URL: &str = "https://openlimiter.com/app?trial=1";
pub const PAIR_URL: &str = "https://openlimiter.com/app/pair";

/// The trial entry, offered only while no entitlement is active.
///
/// It disappears the moment there is something to lose by showing it. A menu
/// that keeps offering a trial to somebody already paying is a menu that reads
/// as an advertisement rather than as a control.
const TRIAL_LABEL: &str = "Start Pro free for 30 days (No credit card needed)";

/// The phone entry, always present, because pairing is what a person reaches
/// for when they are away from this machine and the tray is the fastest way in.
const PHONE_LABEL: &str = "Open on your phone";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Pressure {
    Unknown,
    Ok,
    Watch,
    High,
    Critical,
}

#[derive(Clone, Debug, PartialEq)]
struct ProviderLine {
    code: &'static str,
    name: &'static str,
    usage_percent: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct View {
    pressure: Pressure,
    title: String,
    tooltip: String,
    summary: String,
    providers: Vec<ProviderLine>,
    /// Whether the trial entry belongs in this menu.
    trial_offered: bool,
}

/// A provider the tray lists, by code, named the way the registry names it
/// everywhere else (the window reads the same directory label). Any provider
/// the registry's directory lists is accepted; nothing else is.
fn provider(code: &str) -> Option<(&'static str, &'static str)> {
    let code = code.to_ascii_uppercase();
    crate::rail::directory_providers()
        .iter()
        .find(|entry| entry.code == code)
        .map(|entry| (entry.code.as_str(), entry.label))
}

fn pressure_of(percent: Option<f64>) -> Pressure {
    match percent {
        None => Pressure::Unknown,
        Some(value) if value >= 90.0 => Pressure::Critical,
        Some(value) if value >= 80.0 => Pressure::High,
        Some(value) if value >= 60.0 => Pressure::Watch,
        Some(_) => Pressure::Ok,
    }
}

fn whole_percent(value: f64) -> u8 {
    value.round() as u8
}

fn reading(value: Option<f64>) -> String {
    value
        .map(|percent| format!("{}%", whole_percent(percent)))
        .unwrap_or_else(|| "no reading".to_string())
}

pub fn view(statuses: Vec<ProviderStatus>) -> Result<View, &'static str> {
    view_with_trial(statuses, true, false, &ProviderOrder::default())
}

/// The view, told whether the trial entry belongs in it and the order the
/// window lists providers in.
///
/// The entitlement is not something this module can read, so it is passed in
/// rather than guessed at. Offering a trial to somebody already paying for one
/// is the kind of small dishonesty that costs more trust than the click is
/// worth, so the default is only used where the entitlement is genuinely not
/// known yet, which is the first paint before any reading has arrived.
///
/// `stale_readings` says readings exist but none is fresh, so the tooltip
/// says they are out of date rather than that there is no reading at all.
pub fn view_with_trial(
    statuses: Vec<ProviderStatus>,
    trial_offered: bool,
    stale_readings: bool,
    order: &ProviderOrder,
) -> Result<View, &'static str> {
    if statuses.len() > provider_limit() {
        return Err("the tray provider list is over its bound");
    }

    let mut seen = HashSet::with_capacity(statuses.len());
    let mut providers = Vec::with_capacity(statuses.len());
    for status in statuses {
        let Some((code, name)) = provider(&status.provider) else {
            return Err("the tray provider id is not recognized");
        };
        if !seen.insert(code) {
            return Err("the tray provider list contains a duplicate");
        }
        if let Some(value) = status.usage_percent {
            if !value.is_finite() || !(0.0..=100.0).contains(&value) {
                return Err("the tray percentage is outside its bound");
            }
        }
        providers.push(ProviderLine {
            code,
            name,
            usage_percent: status.usage_percent,
        });
    }

    /* The order the window lists them in: most used first, ties by name, and
    in a person's own order their list first (stable, so providers it does
    not name yet stay most used first after it). The icon and tooltip below
    keep their own pressure rule whatever the order. */
    providers.sort_by(|left, right| {
        let used = |entry: &ProviderLine| entry.usage_percent.unwrap_or(-1.0);
        used(right)
            .total_cmp(&used(left))
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    providers.sort_by_key(|entry| order.position(entry.code).unwrap_or(usize::MAX));

    let worst = providers
        .iter()
        .filter_map(|entry| entry.usage_percent)
        .max_by(f64::total_cmp);

    let Some(worst_usage) = worst else {
        let summary = if stale_readings {
            "Readings are out of date"
        } else {
            "No reading yet"
        };
        return Ok(View {
            pressure: Pressure::Unknown,
            title: "OpenLimiter".to_string(),
            tooltip: format!("OpenLimiter: {}", summary.to_lowercase()),
            summary: summary.to_string(),
            providers,
            trial_offered,
        });
    };

    let headroom = 100_u8.saturating_sub(whole_percent(worst_usage));
    Ok(View {
        pressure: pressure_of(Some(worst_usage)),
        title: format!("{headroom}% left"),
        tooltip: format!("OpenLimiter: {headroom}% headroom"),
        summary: format!("{headroom}% headroom"),
        providers,
        trial_offered,
    })
}

pub fn icon(view: &View) -> tauri::Result<Image<'static>> {
    let bytes = match view.pressure {
        Pressure::Unknown => ICON_UNKNOWN,
        Pressure::Ok => ICON_OK,
        Pressure::Watch => ICON_WATCH,
        Pressure::High => ICON_HIGH,
        Pressure::Critical => ICON_CRITICAL,
    };
    Image::from_bytes(bytes)
}

pub fn menu<R: Runtime>(app: &AppHandle<R>, view: &View) -> tauri::Result<Menu<R>> {
    let menu = Menu::new(app)?;
    menu.append(&MenuItem::with_id(
        app,
        "summary",
        &view.summary,
        false,
        None::<&str>,
    )?)?;

    for entry in &view.providers {
        let id = format!("provider:{}", entry.code.to_ascii_lowercase());
        let text = format!("{}  {}", entry.name, reading(entry.usage_percent));
        menu.append(&MenuItem::with_id(app, id, text, false, None::<&str>)?)?;
    }

    menu.append(&PredefinedMenuItem::separator(app)?)?;
    /* An update a check found is one click away here too, window closed or not. */
    if let Some(version) = app
        .try_state::<crate::updates::PendingUpdate>()
        .and_then(|pending| pending.version())
    {
        menu.append(&MenuItem::with_id(
            app,
            "install-update",
            format!("Install update {version}"),
            true,
            None::<&str>,
        )?)?;
    }
    menu.append(&MenuItem::with_id(app, "open", "Open", true, None::<&str>)?)?;
    menu.append(&crate::rail::visibility_menu_item(app)?)?;
    menu.append(&MenuItem::with_id(
        app,
        "refresh",
        "Refresh",
        true,
        None::<&str>,
    )?)?;
    /* The two entries that lead somewhere this window cannot go. Both open the
    hub in the browser: a trial is granted by the service, and a phone is
    paired by a page the phone itself opens. */
    if view.trial_offered {
        menu.append(&MenuItem::with_id(
            app,
            "trial",
            TRIAL_LABEL,
            true,
            None::<&str>,
        )?)?;
    }
    menu.append(&MenuItem::with_id(
        app,
        "phone",
        PHONE_LABEL,
        true,
        None::<&str>,
    )?)?;
    menu.append(&MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?)?;
    Ok(menu)
}

pub fn update<R: Runtime>(
    app: &AppHandle<R>,
    statuses: Vec<ProviderStatus>,
    trial_offered: bool,
    stale_readings: bool,
    order: &ProviderOrder,
) -> Result<(), String> {
    let view =
        view_with_trial(statuses, trial_offered, stale_readings, order).map_err(str::to_string)?;
    let tray = app
        .tray_by_id(ID)
        .ok_or_else(|| "the tray is not available".to_string())?;
    let icon = icon(&view).map_err(|_| "the tray icon could not be decoded".to_string())?;
    let menu = menu(app, &view).map_err(|_| "the tray menu could not be built".to_string())?;
    tray.set_icon_with_as_template(Some(icon), false)
        .map_err(|_| "the tray icon could not be updated".to_string())?;
    #[cfg(not(target_os = "linux"))]
    tray.set_tooltip(Some(&view.tooltip))
        .map_err(|_| "the tray tooltip could not be updated".to_string())?;
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    tray.set_title(Some(&view.title))
        .map_err(|_| "the tray title could not be updated".to_string())?;
    tray.set_menu(Some(menu))
        .map_err(|_| "the tray menu could not be updated".to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(provider: &str, usage_percent: Option<f64>) -> ProviderStatus {
        ProviderStatus {
            provider: provider.to_string(),
            usage_percent,
        }
    }

    #[test]
    fn worst_provider_drives_headroom_and_pressure() {
        let rendered = view(vec![
            status("CODEX", Some(42.9)),
            status("CLAUDE", Some(91.7)),
        ])
        .expect("valid view");
        assert_eq!(rendered.pressure, Pressure::Critical);
        assert_eq!(rendered.title, "8% left");
        assert_eq!(rendered.tooltip, "OpenLimiter: 8% headroom");
        assert_eq!(rendered.summary, "8% headroom");
    }

    #[test]
    fn provider_rows_are_text_only_and_missing_readings_say_so_without_a_dash() {
        let rendered =
            view(vec![status("codex", None), status("claude", Some(12.4))]).expect("valid view");
        assert_eq!(rendered.providers[0].code, "CLAUDE");
        assert_eq!(rendered.providers[1].code, "CODEX");
        assert_eq!(reading(rendered.providers[0].usage_percent), "12%");
        assert_eq!(reading(rendered.providers[1].usage_percent), "no reading");
    }

    #[test]
    fn every_supported_provider_reaches_the_tray() {
        /* Every provider the registry's directory lists, in one update: the
        bound follows the registry, so a provider added there never makes
        the whole tray update fail. */
        let every = crate::rail::directory_providers()
            .iter()
            .map(|entry| status(&entry.code, Some(10.0)))
            .collect::<Vec<_>>();
        assert!(every.len() >= 13, "the registry lists every supported provider");
        let rendered = view(every.clone()).expect("every provider is valid");
        assert_eq!(rendered.providers.len(), provider_limit());
        let named = |code| rendered.providers.iter().find(|entry| entry.code == code).map(|entry| entry.name);
        assert_eq!(named("GROK"), Some("Grok (xAI)"));
        assert_eq!(named("KIMI"), Some("Kimi"));
        for (code, name) in [
            ("HERMES", "Hermes"),
            ("COMMANDCODE", "Command Code"),
            ("CLINE", "Cline"),
            ("KILOCODE", "Kilo Code"),
        ] {
            assert_eq!(named(code), Some(name));
        }
        /* Past the bound, or a provider twice, is still refused. */
        let mut over = every.clone();
        over.push(status("CLAUDE", None));
        assert!(view(over).is_err());
        assert!(view(vec![status("MANUAL", None)]).is_err());
    }

    /// The tray names providers exactly as the window does: the registry
    /// directory label, else its display name, and never a code or a dash.
    #[test]
    fn tray_names_are_the_registry_names_the_window_shows() {
        for (code, name) in [
            ("CLAUDE", "Claude Code"),
            ("OPENROUTER", "OpenRouter"),
            ("CODEX", "Codex"),
            ("ANTIGRAVITY", "Antigravity"),
            ("GEMINI_CLI", "Gemini CLI"),
            ("OPENCODE", "OpenCode"),
            ("GROK", "Grok (xAI)"),
            ("KIMI", "Kimi"),
            ("CURSOR", "Cursor"),
            ("HERMES", "Hermes"),
            ("COMMANDCODE", "Command Code"),
            ("CLINE", "Cline"),
            ("KILOCODE", "Kilo Code"),
        ] {
            assert_eq!(provider(code), Some((code, name)));
            assert_eq!(provider(&code.to_ascii_lowercase()), Some((code, name)));
            assert!(!name.contains(['-', '\u{2013}', '\u{2014}']));
        }
    }

    #[test]
    fn no_reading_stays_unknown() {
        let rendered = view(vec![status("CLAUDE", None)]).expect("valid view");
        assert_eq!(rendered.pressure, Pressure::Unknown);
        assert_eq!(rendered.title, "OpenLimiter");
        assert_eq!(rendered.tooltip, "OpenLimiter: no reading yet");
        assert_eq!(rendered.summary, "No reading yet");
    }

    /// Readings that exist but are all past their freshness are never called
    /// missing: the tooltip says they are out of date, in words only.
    #[test]
    fn old_readings_are_never_called_no_reading() {
        let usage = ProviderOrder::default();
        let rendered =
            view_with_trial(vec![status("CLAUDE", None)], true, true, &usage).expect("valid view");
        assert_eq!(rendered.pressure, Pressure::Unknown);
        assert_eq!(rendered.title, "OpenLimiter");
        assert_eq!(rendered.tooltip, "OpenLimiter: readings are out of date");
        assert_eq!(rendered.summary, "Readings are out of date");
        /* A fresh reading still leads with headroom, old ones beside it or not. */
        let fresh = view_with_trial(vec![status("CODEX", Some(42.0))], true, true, &usage)
            .expect("valid view");
        assert_eq!(fresh.tooltip, "OpenLimiter: 58% headroom");
    }

    /// The trial entry is offered only while there is nothing to lose by it.
    ///
    /// A menu that keeps offering a trial to somebody already paying reads as
    /// an advertisement rather than as a control, so the entitlement decides
    /// and this module never guesses.
    #[test]
    fn the_trial_entry_disappears_once_an_entitlement_is_active() {
        let usage = ProviderOrder::default();
        let offered = view_with_trial(vec![status("CODEX", Some(10.0))], true, false, &usage)
            .expect("a view");
        assert!(offered.trial_offered);
        let entitled = view_with_trial(vec![status("CODEX", Some(10.0))], false, false, &usage)
            .expect("a view");
        assert!(!entitled.trial_offered);
        /* The phone entry is not conditional: pairing is what somebody reaches
        for when they are away from this machine, entitled or not. */
        assert_eq!(PHONE_LABEL, "Open on your phone");
    }

    /// Both entries lead to the hub, and both addresses are constants here.
    #[test]
    fn the_menu_destinations_are_the_hub_and_carry_no_dashes_in_their_labels() {
        assert_eq!(
            TRIAL_LABEL,
            "Start Pro free for 30 days (No credit card needed)"
        );
        assert_eq!(TRIAL_URL, "https://openlimiter.com/app?trial=1");
        assert_eq!(PAIR_URL, "https://openlimiter.com/app/pair");
        for label in [TRIAL_LABEL, PHONE_LABEL] {
            assert!(!label.contains('-'), "{label} carries a dash");
            assert!(!label.contains('\u{2013}'));
            assert!(!label.contains('\u{2014}'));
        }
    }

    fn codes(rendered: &View) -> Vec<&'static str> {
        rendered.providers.iter().map(|entry| entry.code).collect()
    }

    /// Most used first, as the window lists them, ties by name.
    #[test]
    fn the_menu_lists_most_used_first_like_the_window() {
        let rendered = view(vec![
            status("CLAUDE", Some(12.0)),
            status("OPENROUTER", Some(40.0)),
            status("CODEX", Some(70.0)),
            status("KIMI", Some(40.0)),
        ])
        .expect("valid view");
        assert_eq!(codes(&rendered), ["CODEX", "KIMI", "OPENROUTER", "CLAUDE"]);
        assert_eq!(rendered.pressure, Pressure::Watch);
    }

    /// A person's own order drives the menu; providers it does not name yet
    /// follow, most used first. The icon and tooltip still speak for the
    /// provider under the most pressure, wherever it sits in the list.
    #[test]
    fn a_custom_order_drives_the_menu_and_the_icon_keeps_its_pressure() {
        let order = ProviderOrder {
            mode: crate::provider_order::Mode::Custom,
            providers: vec!["OPENROUTER".into(), "GROK".into(), "CLAUDE".into()],
            revision: 4,
        };
        let statuses = vec![
            status("CLAUDE", Some(95.0)),
            status("CODEX", Some(10.0)),
            status("OPENROUTER", Some(20.0)),
            status("KIMI", Some(30.0)),
        ];
        let rendered = view_with_trial(statuses.clone(), true, false, &order).expect("valid view");
        assert_eq!(codes(&rendered), ["OPENROUTER", "CLAUDE", "KIMI", "CODEX"]);
        assert_eq!(rendered.pressure, Pressure::Critical);
        assert_eq!(rendered.tooltip, "OpenLimiter: 5% headroom");
        // Most used first again keeps the list on disk but not on the menu.
        let usage = ProviderOrder {
            mode: crate::provider_order::Mode::Usage,
            ..order
        };
        let rendered = view_with_trial(statuses, true, false, &usage).expect("valid view");
        assert_eq!(codes(&rendered), ["CLAUDE", "KIMI", "OPENROUTER", "CODEX"]);
    }

    #[test]
    fn invalid_input_is_refused() {
        assert!(view(vec![status("OTHER", Some(10.0))]).is_err());
        assert!(view(vec![status("MANUAL", Some(10.0))]).is_err());
        assert!(view(vec![status("CODEX", Some(101.0))]).is_err());
        assert!(view(vec![status("CODEX", None), status("codex", None)]).is_err());
    }
}
