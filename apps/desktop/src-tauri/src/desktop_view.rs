//! One writer for the desktop surfaces. Readers never wait on disk, the
//! credential store, a system notification or the native menu.
use crate::{
    cache_write, connections, data_rules, native_snapshot, native_time, notifications, pro,
    provider_detection, provider_order, state, tray, updates,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{mpsc, Arc, Mutex, OnceLock},
    time::{Duration, SystemTime},
};
use tauri::{AppHandle, Emitter, Listener, Manager, Runtime};

const CHANGED: &str = "desktop-view-changed";
const TICK_MS: u64 = 1_000;

pub(crate) struct DesktopView {
    root: Option<std::path::PathBuf>,
    writer: Mutex<Writer>,
    current: Mutex<Option<Arc<Published>>>,
    ready: OnceLock<()>,
    wake: state::ViewWake,
    spend_changed: std::sync::atomic::AtomicBool,
}

impl Default for DesktopView {
    fn default() -> Self {
        Self {
            root: state::state_directory(),
            writer: Mutex::default(),
            current: Mutex::default(),
            ready: OnceLock::new(),
            wake: state::ViewWake::default(),
            spend_changed: Default::default(),
        }
    }
}

pub(crate) struct Published {
    pub projection: data_rules::Projection,
    pub payload: Result<String, String>,
    revision: u64,
    tray: tray::View,
    order_revision: u64,
    poll_on: bool,
    // Expiring a quieter sibling changes the screen even if the icon and
    // the serialized timestamps stay the same.
    stale: Vec<bool>,
}

#[derive(Default)]
struct Writer {
    checked_at: u64,
    due: u64,
    files: Option<Files>,
    samples: Vec<notifications::NotificationSample>,
    trial_offered: bool,
    plan_due: u64,
}

type Stamp = Result<(u64, SystemTime, std::fs::FileType), std::io::ErrorKind>;

#[derive(PartialEq)]
struct Files {
    cache: [Stamp; 6],
    plan: Stamp,
}

fn stamps(root: &Path) -> Files {
    let stamp = |name: &str| {
        std::fs::symlink_metadata(root.join(name))
            .and_then(|info| Ok((info.len(), info.modified()?, info.file_type())))
            .map_err(|error| error.kind())
    };
    Files {
        cache: [
            cache_write::CACHE_FILE_NAME,
            cache_write::PROVIDER_CACHE_FILE_NAME,
            cache_write::AUTHORITATIVE_CACHE_FILE_NAME,
            cache_write::REMOVED_ACCOUNTS_FILE_NAME,
            state::CLAUDE_POLL_FILE_NAME,
            state::MANUAL_FILE_NAME,
        ]
        .map(stamp),
        // The file only signals a change. Only pro_status validates the plan.
        plan: stamp("openlimiter-pro-entitlement.json"),
    }
}

pub(crate) fn current<R: Runtime>(app: &AppHandle<R>) -> Result<Arc<Published>, String> {
    app.state::<DesktopView>()
        .current
        .lock()
        .ok()
        .and_then(|held| held.clone())
        .ok_or_else(|| "cache_unreadable".into())
}

/// The first view may be waiting for the person to unlock their credential
/// store, so only a worker thread may ask for it, never the window's own.
pub(crate) fn first<R: Runtime>(app: &AppHandle<R>) -> Result<Arc<Published>, String> {
    app.state::<DesktopView>().ready.wait();
    current(app)
}

pub(crate) fn wake<R: Runtime>(app: &AppHandle<R>) {
    if let Some(view) = app.try_state::<DesktopView>() {
        view.wake.notify();
    }
}

// The window reads spending separately, so the cache payload may be identical.
pub(crate) fn spend_changed<R: Runtime>(app: &AppHandle<R>) {
    let view = app.state::<DesktopView>();
    view.spend_changed.store(true, std::sync::atomic::Ordering::Release);
    view.wake.notify();
}

/// Mirror parseManualPayload. The edit time comes from the bounded open
/// file. A malformed meter cannot hide a sibling.
fn merge_manual(rows: &mut Vec<Value>, document: &Value, now: u64) {
    let Some(meters) = document["meters"].as_array() else {
        return;
    };
    let Some(at) = document["observedAt"]
        .as_str()
        .and_then(native_time::epoch_ms_from_rfc3339)
    else {
        return;
    };
    let observed = cache_write::policy_iso(at.min(now));
    for meter in meters.iter().take(10) {
        let Some(reset) = meter["reset_at"]
            .as_str()
            .and_then(|text| native_time::future_rfc3339(text, now, u64::MAX))
        else {
            continue;
        };
        let row = json!({
            "provider":"MANUAL", "meter":meter["name"], "unit":"PERCENT",
            "value":meter["used_percent"], "window":{"kind":"fixed"}, "resetAt":reset,
            "source":"manual_entry", "precision":"manual", "observedAt":observed,
            "expiresAt":observed, "labels":{"credentialOrigin":"user-entered",
            "dataInterfaceStatus":"manual","automationRisk":"low","verification":"UNVERIFIED"}
        });
        if serde_json::from_value(row.clone())
            .ok()
            .and_then(native_snapshot::normalize_snapshot)
            .is_none()
        {
            continue;
        }
        // Older clients could stamp the refresh instead of the edit.
        let existing = rows.iter_mut().find(|old| {
            old["provider"] == "MANUAL"
                && old["meter"] == row["meter"]
                && old["accountId"].is_null()
        });
        match existing {
            Some(old)
                if old["provenance"]["sourceKind"] == "manual_document"
                    || old["observedAt"]
                        .as_str()
                        .is_none_or(|at| at <= observed.as_str()) =>
            {
                *old = row
            }
            Some(_) => {}
            None => rows.push(row),
        }
    }
}

fn read<R: Runtime>(
    app: &AppHandle<R>,
    root: Option<&Path>,
    previous: Option<&Published>,
    now: u64,
    poll_on: bool,
) -> (data_rules::Projection, Option<String>, bool, u64) {
    let raw = root
        .ok_or_else(|| "cache_unreadable".to_owned())
        .and_then(state::read_cache_at);
    let mut document: Value = raw
        .as_ref()
        .ok()
        .and_then(|text| text.as_deref())
        .and_then(|text| serde_json::from_str(text).ok())
        .unwrap_or_else(|| json!({"version":3,"snapshots":[]}));
    let error = raw
        .err()
        .or_else(|| document["cacheError"].as_str().map(str::to_owned));
    let manual = root
        .and_then(state::read_manual)
        .map(|text| serde_json::from_str::<Value>(&text));
    let rows = document["snapshots"]
        .as_array_mut()
        .expect("validated cache");
    if error.is_some() {
        // Reapply the current account, switch, suppression and age rules to
        // held rows. Never reintroduce a source the Claude switch left.
        if let Some(previous) = previous {
            let removed = root.and_then(|dir| cache_write::removed_accounts(dir).ok()).unwrap_or_default();
            for row in &previous.projection.snapshots {
                if !state::claude_row_counts(row, poll_on)
                    || cache_write::removed(&removed, &row.provider, row.account_id.as_deref(), Some(&row.observed_at))
                    || rows.iter().any(|new| {
                        new["provider"] == row.provider
                            && new["meter"] == row.meter
                            && new["accountId"].as_str() == row.account_id.as_deref()
                    })
                {
                    continue;
                }
                rows.push(json!(row));
            }
        }
    }
    if let Some(Ok(manual)) = &manual {
        merge_manual(rows, manual, now);
    }
    // After a backwards clock change a future observation is absent from
    // the projection. Wake when the wall clock reaches it again.
    let future = rows
        .iter()
        .filter_map(|row| {
            row["observedAt"]
                .as_str()
                .and_then(native_time::epoch_ms_from_rfc3339)
        })
        .filter(|at| *at > now)
        .min()
        .unwrap_or(u64::MAX);
    match data_rules::for_app(app, Some(&document.to_string()), now as i64) {
        Ok(projection) => (projection, error, matches!(manual, Some(Err(_))), future),
        // Without account policy no row can be vouched for.
        Err(reason) => (
            data_rules::Projection::default(),
            Some(reason),
            false,
            future,
        ),
    }
}

fn next_change(rows: &[native_snapshot::Snapshot], now: u64) -> u64 {
    rows.iter()
        .flat_map(|row| {
            [
                native_time::epoch_ms_from_rfc3339(&row.expires_at),
                row.reset_at
                    .as_deref()
                    .and_then(native_time::epoch_ms_from_rfc3339),
                native_time::epoch_ms_from_rfc3339(&row.observed_at)
                    .map(|at| at + data_rules::RETENTION_MS + 1),
            ]
        })
        .flatten()
        .filter(|at| *at > now)
        .min()
        .unwrap_or(u64::MAX)
}

fn publish<R: Runtime>(
    app: &AppHandle<R>,
    now: u64,
    wake: bool,
    plan: impl FnOnce() -> Option<pro::ProStatus>,
    show: impl FnMut(String, String) -> bool,
) -> Duration {
    let view = app.state::<DesktopView>();
    let mut writer = view.writer.lock().unwrap_or_else(|e| e.into_inner());
    let root = view.root.as_deref();
    let files = root.map(stamps);
    let backwards = now < writer.checked_at;
    writer.checked_at = now;
    let wait = |due: u64| Duration::from_millis(due.saturating_sub(now).min(TICK_MS));
    if !wake && !backwards && files == writer.files && now < writer.due {
        return wait(writer.due);
    }
    let last = current(app).ok();
    if backwards
        || now >= writer.plan_due
        || files.as_ref().map(|f| &f.plan) != writer.files.as_ref().map(|f| &f.plan)
    {
        // It decides one line of the tray menu, so the first bars do not wait
        // for it: the look right after them asks.
        let status = last.is_some().then(plan).flatten();
        writer.trial_offered = status.as_ref().is_none_or(|s| s.features.is_empty());
        writer.plan_due = status
            .and_then(|s| s.grace_until)
            .and_then(|end| u64::try_from(end).ok())
            .map(|end| end.saturating_mul(1_000))
            .filter(|end| *end > now)
            .unwrap_or(if last.is_some() { u64::MAX } else { now });
    }
    writer.files = files;
    let poll_on = state::read_claude_poll(root) == Ok(Some(true));
    let (projection, error, manual_error, future) = read(app, root, last.as_deref(), now, poll_on);
    writer.due = next_change(&projection.snapshots, now)
        .min(writer.plan_due)
        .min(future);
    if error.as_deref() == Some("cache_unreadable") {
        // A sharing violation can clear without changing file metadata.
        writer.due = writer.due.min(now + 5_000);
    }
    let order = app
        .try_state::<provider_order::OrderStore>()
        .map(|store| store.read())
        .unwrap_or_default();
    let samples = notifications::alert_samples(&projection.snapshots, now);
    let mut values = BTreeMap::<String, f64>::new();
    let mut stale_readings = false;
    let mut stale = Vec::new();
    for row in &projection.snapshots {
        let old = row.availability.is_none() && data_rules::reason(row, now as i64) == Some("stale");
        stale.push(old);
        if !data_rules::percentage(row) {
            continue;
        }
        if old {
            stale_readings = true;
        } else {
            values
                .entry(row.provider.clone())
                .and_modify(|v| *v = v.max(row.value))
                .or_insert(row.value);
        }
    }
    let statuses = values
        .into_iter()
        .map(|(provider, value)| tray::ProviderStatus {
            provider,
            usage_percent: Some(value),
        })
        .collect();
    let mut tray = tray::view_with_trial(statuses, writer.trial_offered, stale_readings, &order)
        .expect("projected percentages have validated providers and bounds");
    tray.update = app
        .try_state::<updates::PendingUpdate>()
        .and_then(|pending| pending.version());
    // Compare at the old revision so the revision itself never triggers a publish.
    let payload = |revision: u64| match &error {
        // Send an empty view when the previous rows were withdrawn. An error
        // alone asks the window to hold whatever it last drew.
        Some(reason) if projection.snapshots.is_empty() && projection.flags.is_empty()
            && last.as_ref().is_none_or(|held| held.projection.snapshots.is_empty()) => {
            Err(reason.clone())
        }
        _ => Ok(json!({
            "version":2, "revision":revision, "order":order,
            "snapshots":projection.snapshots, "flags":projection.flags,
            "cacheError":error, "manualError":manual_error,
        })
        .to_string()),
    };
    let tray_changed = last.as_ref().is_none_or(|old| old.tray != tray);
    if view.spend_changed.swap(false, std::sync::atomic::Ordering::AcqRel)
        || tray_changed
        || last.as_ref().is_none_or(|old| {
            old.payload != payload(old.revision)
                || old.stale != stale
                || old.order_revision != order.revision
                || old.poll_on != poll_on
        })
    {
        let revision = last.as_ref().map_or(1, |old| old.revision + 1);
        let payload = payload(revision);
        let published = Arc::new(Published {
            projection,
            payload,
            revision,
            tray,
            order_revision: order.revision,
            poll_on,
            stale,
        });
        *view.current.lock().unwrap_or_else(|e| e.into_inner()) = Some(published.clone());
        let _ = view.ready.set(());
        let _ = app.emit(CHANGED, revision);
        // Last, because the menu waits for the main thread, which is still
        // opening the window when the first bars are ready.
        if tray_changed {
            let _ = tray::update(app, &published.tray);
        }
    }
    // The bars are on screen before the system is asked to show a popup.
    let alerts = app.try_state::<notifications::NotificationState>();
    let waiting = || alerts.as_ref().is_some_and(|state| state.waiting());
    if samples != writer.samples || waiting() {
        let mut incoming = if samples == writer.samples { Vec::new() } else { samples.clone() };
        if let (Some(_), Some(previous)) = (&error, &last) {
            // Only the rows carried over from a failed part are silent.
            // A healthy part may have a new crossing in the same read.
            let held = notifications::alert_samples(&previous.projection.snapshots, now);
            incoming.retain(|sample| !held.contains(sample));
        }
        if incoming.is_empty() && !waiting() {
            writer.samples = samples;
        } else if let Some(state) = &alerts {
            match notifications::evaluate(state, incoming, (now / 1000) as i64, show) {
                Ok(()) => writer.samples = samples,
                Err(reason) => {
                    eprintln!("Alerts could not be evaluated ({reason})");
                    writer.due = writer.due.min(now + 5_000);
                }
            }
        }
        if waiting() {
            // Nothing else may change for hours, so the next try is set here.
            writer.due = writer.due.min(now + 60_000);
        }
    }
    wait(writer.due)
}

pub(crate) fn start(app: AppHandle) {
    let (sender, receiver) = mpsc::sync_channel(1);
    app.state::<DesktopView>().wake.listen(&sender);
    app.state::<connections::ConnectionsStore>()
        .changed
        .listen(&sender);
    app.state::<provider_detection::DetectionStore>()
        .switches
        .changed
        .listen(&sender);
    for event in [
        crate::collector_runtime::COLLECTOR_UPDATED_EVENT,
        provider_order::ORDER_CHANGED_EVENT,
    ] {
        let sender = sender.clone();
        app.listen(event, move |_| {
            let _ = sender.try_send(());
        });
    }
    let tick = move |wake| {
        publish(
            &app,
            connections::now_epoch_ms(),
            wake,
            || tauri::async_runtime::block_on(pro::pro_status(app.clone())).ok(),
            |title, body| crate::notice::show(&app, &title, &body, false),
        )
    };
    std::thread::spawn(move || {
        let mut wait = tick(true);
        loop {
            match receiver.recv_timeout(wait) {
                Ok(()) => wait = tick(true),
                Err(mpsc::RecvTimeoutError::Timeout) => wait = tick(false),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    });
}

#[cfg(test)]
pub(crate) fn test_cache<R: Runtime>(app: &AppHandle<R>) -> Result<String, String> {
    test_cache_at(app, connections::now_epoch_ms())
}

#[cfg(test)]
pub(crate) fn test_cache_at<R: Runtime>(app: &AppHandle<R>, now: u64) -> Result<String, String> {
    if app.try_state::<DesktopView>().is_none() {
        app.manage(DesktopView::default());
    }
    publish(
        app,
        now,
        true,
        || None,
        |_, _| false,
    );
    current(app)?.payload.clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tauri::{test::MockRuntime, App, Manager};

    fn app() -> App<MockRuntime> {
        tauri::test::mock_builder()
            .manage(DesktopView::default())
            .manage(AtomicUsize::new(0))
            .manage(notifications::NotificationState::default())
            .manage(provider_detection::DetectionStore::scan())
            .build(tauri::generate_context!(test = true))
            .unwrap()
    }

    fn cache() -> std::path::PathBuf {
        state::state_directory()
            .unwrap()
            .join(cache_write::CACHE_FILE_NAME)
    }

    fn write(at: u64, value: u32) {
        let row = json!({
            "provider":"ANTIGRAVITY", "meter":"MONTHLY", "accountId":"local", "value":value,
            "unit":"PERCENT", "window":{"kind":"fixed"}, "source":"native_payload",
            "precision":"exact", "observedAt":cache_write::policy_iso(at),
            "expiresAt":cache_write::policy_iso(at + 60_000),
            "resetAt": cache_write::policy_iso(at + 3_600_000),
            "provenance":{"sourceKind":"statusline_payload","observedVia":"antigravity_cli_statusline"},
            "labels":{"credentialOrigin":"official-local-tool","dataInterfaceStatus":"native-statusline-payload",
                "automationRisk":"low","verification":"UNVERIFIED"}
        });
        fs::write(cache(), json!({"version":3, "snapshots":[row]}).to_string()).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(cache())
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_millis(at))
            .unwrap();
    }

    fn tick(app: &App<MockRuntime>, now: u64) -> Value {
        publish(
            app.handle(),
            now,
            false,
            || None,
            |_, _| {
                app.state::<AtomicUsize>().fetch_add(1, Ordering::Relaxed);
                true
            },
        );
        let view = current(app.handle()).unwrap();
        serde_json::from_str(view.payload.as_ref().expect("last good rows stay visible")).unwrap()
    }

    fn events(app: &App<MockRuntime>) -> Value {
        serde_json::to_value(notifications::events_for_test(app.state())).unwrap()
    }

    fn icon(app: &App<MockRuntime>, value: Option<f64>, stale: bool) {
        let statuses = value
            .into_iter()
            .map(|value| tray::ProviderStatus {
                provider: "ANTIGRAVITY".into(),
                usage_percent: Some(value),
            })
            .collect();
        let expected = tray::view_with_trial(statuses, true, stale, &Default::default()).unwrap();
        assert_eq!(current(app.handle()).unwrap().tray, expected);
    }

    #[test]
    fn the_first_bars_carry_their_order_and_publication_revision() {
        let desktop = app();
        let store = provider_order::OrderStore::at_state_directory();
        let order = store
            .write(provider_order::OrderInput {
                revision: 0,
                mode: provider_order::Mode::Custom,
                providers: vec!["KIMI".into(), "ANTIGRAVITY".into()],
            })
            .unwrap();
        desktop.manage(store);
        let now = connections::now_epoch_ms();
        write(now, 42);
        let first = tick(&desktop, now);
        assert_eq!(first["order"], json!(order));
        assert_eq!(first["revision"], 1);
        assert_eq!(tick(&desktop, now)["revision"], 1);
        write(now + 1, 43);
        assert_eq!(tick(&desktop, now + 1)["revision"], 2);
    }

    #[test]
    fn a_window_that_asks_before_the_first_view_gets_it() {
        let desktop = app();
        let now = connections::now_epoch_ms();
        write(now, 42);
        let handle = desktop.handle().clone();
        let asked = std::thread::spawn(move || first(&handle).unwrap().payload.clone().unwrap());
        std::thread::sleep(Duration::from_millis(50));
        assert!(!asked.is_finished());
        tick(&desktop, now);
        assert!(asked.join().unwrap().contains("ANTIGRAVITY"));
    }

    #[test]
    fn the_bars_wait_for_neither_the_plan_nor_a_notice() {
        let desktop = app();
        let now = connections::now_epoch_ms();
        write(now - 5_000, 76);
        let wait = publish(desktop.handle(), now, true, || panic!("plan read before the bars"), |_, _| true);
        icon(&desktop, Some(76.0), false);
        assert_eq!(wait, Duration::ZERO, "the plan is asked for right after the bars");
        let mut asked = false;
        publish(desktop.handle(), now, false, || { asked = true; None }, |_, _| true);
        assert!(asked);
        write(now, 82);
        let mut shown = false;
        publish(desktop.handle(), now + 1, true, || None, |_, _| {
            icon(&desktop, Some(82.0), false);
            shown = true;
            true
        });
        assert!(shown);
    }

    #[test]
    fn a_refused_notice_is_offered_again_and_only_a_shown_one_is_complete() {
        let desktop = app();
        let now = connections::now_epoch_ms();
        write(now - 5_000, 76);
        tick(&desktop, now);
        let asked = AtomicUsize::new(0);
        let pass = |at: u64, answer: bool| {
            let wait = publish(desktop.handle(), at, true, || None, |_, _| {
                asked.fetch_add(1, Ordering::Relaxed);
                answer
            });
            (asked.load(Ordering::Relaxed), events(&desktop)[0]["status"].clone(), wait)
        };
        write(now, 82);
        assert_eq!(pass(now, false).1, "queued", "nothing was shown, so nothing is complete");
        assert_eq!(pass(now + 1, false).0, 2, "the next pass offers it again");
        assert_eq!(pass(now + 2, true).1, "complete");
        assert_eq!(pass(now + 3, true).0, 3, "a shown one is never offered again");
        write(now + 5_000, 91);
        for step in 0..20 {
            pass(now + 5_000 + step, false);
        }
        let (count, status, _) = pass(now + 5_100, false);
        assert_eq!(count, 3 + usize::from(crate::notice::TRIES));
        assert_eq!(status, "suppressed");
    }

    #[test]
    fn concurrent_publishes_consume_a_crossing_once() {
        let desktop = app();
        let now = connections::now_epoch_ms();
        write(now - 5_000, 76);
        tick(&desktop, now);
        write(now, 82);
        std::thread::scope(|scope| {
            for _ in 0..2 {
                let handle = desktop.handle().clone();
                scope.spawn(move || {
                    publish(
                        &handle,
                        now,
                        true,
                        || None,
                        |_, _| {
                            handle
                                .state::<AtomicUsize>()
                                .fetch_add(1, Ordering::Relaxed);
                            true
                        },
                    );
                });
            }
        });
        assert_eq!(desktop.state::<AtomicUsize>().load(Ordering::Relaxed), 1);
        assert_eq!(current(desktop.handle()).unwrap().revision, 2);
        assert_eq!(events(&desktop).as_array().unwrap().len(), 1);
    }

    #[test]
    fn snooze_changes_apply_before_the_next_read_without_a_window() {
        let desktop = app();
        let now = connections::now_epoch_ms();
        write(now, 72);
        tick(&desktop, now);
        let mut settings = notifications::notification_settings(desktop.state());
        for (delay, value, until, status) in [
            (
                5_000,
                82,
                Some(cache_write::policy_iso(now + 60_000)),
                "suppressed",
            ),
            (10_000, 91, None, "complete"),
        ] {
            settings.snoozed_until = until;
            let input = serde_json::from_value(json!(settings)).unwrap();
            settings = notifications::set_notification_settings(input, desktop.state()).unwrap();
            write(now + delay, value);
            tick(&desktop, now + delay);
            assert_eq!(events(&desktop)[0]["status"], status);
        }
        assert_eq!(desktop.state::<AtomicUsize>().load(Ordering::Relaxed), 1);
    }

    #[test]
    fn automatic_spend_writes_wake_and_publish_once_per_round() {
        let desktop = app();
        desktop.manage(crate::api_spend::ApiSpendState::default());
        let (sender, receiver) = mpsc::sync_channel(4);
        desktop.state::<DesktopView>().wake.listen(&sender);
        let now = connections::now_epoch_ms();
        let file = state::state_directory().unwrap().join("api-spend-v1.json");
        let mut fixture: Value = serde_json::from_str(include_str!("../tests/fixtures/api-spend-v1-2.0.2.json")).unwrap();
        for source in fixture["sources"].as_array_mut().unwrap() {
            source["lastObservedAt"] = Value::Null;
            source["nextAllowedAt"] = 0.into();
        }
        fs::write(&file, fixture.to_string()).unwrap();
        tick(&desktop, now);
        // Missing test keys save failures without contacting a provider.
        let keys = crate::test_support::InMemorySecrets::new();
        let poll = || tauri::async_runtime::block_on(
            crate::api_spend::refresh_due_sources(desktop.handle(), &keys));
        poll();
        let document: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        let sources = document["sources"].as_array().unwrap();
        assert_eq!(sources.iter().filter(|s| s["consecutiveFailures"] == 1).count(), 3);
        assert_eq!(receiver.try_iter().count(), 1, "saved spending did not wake the view once");
        publish(desktop.handle(), now, true, || None, |_, _| false);
        assert_eq!(current(desktop.handle()).unwrap().revision, 2);
        fs::remove_file(file).unwrap();
        poll();
        assert_eq!(receiver.try_iter().count(), 0);
        publish(desktop.handle(), now, true, || None, |_, _| false);
        assert_eq!(current(desktop.handle()).unwrap().revision, 2);
    }

    #[test]
    fn idle_metadata_checks_keep_the_same_publication() {
        let desktop = app();
        let now = connections::now_epoch_ms();
        tick(&desktop, now);
        tick(&desktop, now);
        let first = current(desktop.handle()).unwrap();
        for second in 1..=600 {
            let delay = publish(
                desktop.handle(),
                now + second * 1000,
                false,
                || panic!("idle plan read"),
                |_, _| panic!("idle alert"),
            );
            assert_eq!(delay, Duration::from_millis(TICK_MS));
        }
        assert!(Arc::ptr_eq(&first, &current(desktop.handle()).unwrap()));
    }

    #[test]
    fn an_unavailable_balance_is_visible_but_never_a_tray_or_alert_value() {
        let desktop = tauri::test::mock_builder()
            .manage(DesktopView::default())
            .manage(notifications::NotificationState::default())
            .build(tauri::generate_context!(test = true)).unwrap();
        let now = connections::now_epoch_ms();
        write(now, 0);
        let mut doc: Value = serde_json::from_str(&fs::read_to_string(cache()).unwrap()).unwrap();
        let row = &mut doc["snapshots"][0];
        row["provider"] = json!("OPENROUTER");
        row["meter"] = json!("ACCOUNT_BALANCE");
        row["availability"] = json!("missing_credentials");
        fs::write(cache(), doc.to_string()).unwrap();
        let rows = tick(&desktop, now);
        assert_eq!(rows["snapshots"][0]["availability"], "missing_credentials");
        icon(&desktop, None, false);
        let snapshots = serde_json::from_value::<Vec<native_snapshot::Snapshot>>(rows["snapshots"].clone()).unwrap();
        assert!(notifications::alert_samples(&snapshots, now).is_empty());
    }

    #[test]
    fn idle_ticks_expiry_and_clock_changes_follow_the_reading() {
        let desktop = app();
        let now = crate::connections::now_epoch_ms();
        write(now, 91);
        let reading = tick(&desktop, now);
        icon(&desktop, Some(91.0), false);
        let expiry = native_time::epoch_ms_from_rfc3339(
            reading["snapshots"][0]["expiresAt"].as_str().unwrap(),
        )
        .unwrap();
        let first = current(desktop.handle()).unwrap();
        tick(&desktop, expiry - 1);
        assert!(Arc::ptr_eq(&first, &current(desktop.handle()).unwrap()));
        tick(&desktop, expiry);
        icon(&desktop, None, true);
        assert_eq!(current(desktop.handle()).unwrap().revision, 2);
        let started_stale = app();
        tick(&started_stale, expiry);
        icon(&started_stale, None, true);
        tick(&desktop, now - 1_000);
        icon(&desktop, None, false);
        tick(&desktop, now);
        icon(&desktop, Some(91.0), false);
        tick(&desktop, now + 3_600_000);
        icon(&desktop, None, false);
        assert_eq!(events(&desktop), json!([]));
    }

    #[test]
    fn a_removal_also_withdraws_held_rows_while_the_cache_is_unreadable() {
        let desktop = app();
        let now = crate::connections::now_epoch_ms();
        write(now, 87);
        tick(&desktop, now);
        icon(&desktop, Some(87.0), false);
        fs::remove_file(cache()).unwrap();
        fs::create_dir(cache()).unwrap();
        fs::write(state::state_directory().unwrap().join("removed-accounts.json"),
            json!({"ANTIGRAVITY":{"local":now}}).to_string()).unwrap();
        assert_eq!(tick(&desktop, now + 1)["snapshots"], json!([]));
        icon(&desktop, None, false);
    }

    #[test]
    fn unreadable_removals_hold_the_view_until_the_next_read() {
        let desktop = app();
        let now = crate::connections::now_epoch_ms();
        let file = state::state_directory().unwrap().join("removed-accounts.json");
        write(now, 87);
        tick(&desktop, now);
        fs::create_dir(&file).unwrap();
        write(now + 1, 32);
        assert_eq!(tick(&desktop, now + 2)["snapshots"][0]["value"], 87.0);
        fs::remove_dir(&file).unwrap();
        fs::write(&file, json!({"ANTIGRAVITY":{"local":now}}).to_string()).unwrap();
        assert_eq!(tick(&desktop, now + 3)["snapshots"][0]["value"], 32.0);
    }

    #[test]
    fn disabling_a_provider_wakes_the_view_and_removes_it_even_during_a_failed_read() {
        let desktop = app();
        let now = crate::connections::now_epoch_ms();
        let detection = desktop.state::<provider_detection::DetectionStore>();
        let (sender, receiver) = mpsc::sync_channel(1);
        detection.switches.changed.listen(&sender);
        write(now, 87);
        tick(&desktop, now);
        fs::write(cache(), "{").unwrap();
        tick(&desktop, now + 1);
        icon(&desktop, Some(87.0), false);
        detection
            .switches
            .set(provider_detection::DetectedProviderId::Antigravity, false)
            .unwrap();
        receiver.try_recv().unwrap();
        publish(
            desktop.handle(),
            now + 2,
            true,
            || None,
            |_, _| panic!("unexpected popup"),
        );
        icon(&desktop, None, false);
        assert_eq!(tick(&desktop, now + 3)["snapshots"], json!([]));
        write(now + 5_000, 98);
        tick(&desktop, now + 5_000);
        icon(&desktop, None, false);
        assert_eq!(events(&desktop), json!([]));
    }

    #[test]
    fn external_crossing_with_no_window_is_published_once_even_across_restart() {
        let desktop = app();
        let revisions = Arc::new(Mutex::new(Vec::new()));
        let sent = revisions.clone();
        desktop.listen(CHANGED, move |event| {
            sent.lock().unwrap().push(event.payload().to_owned())
        });
        let now = crate::connections::now_epoch_ms();
        write(now - 5_000, 79);
        assert_eq!(tick(&desktop, now)["snapshots"][0]["value"], 79.0);
        write(now, 81);
        assert_eq!(tick(&desktop, now)["snapshots"][0]["value"], 81.0);
        icon(&desktop, Some(81.0), false);
        assert_eq!(events(&desktop)[0]["kind"], "threshold_80");
        publish(
            desktop.handle(),
            now,
            true,
            || None,
            |_, _| panic!("duplicate popup"),
        );
        tick(&desktop, now + 1);
        assert_eq!(*revisions.lock().unwrap(), ["1", "2"]);
        assert_eq!(desktop.state::<AtomicUsize>().load(Ordering::Relaxed), 1);
        assert_eq!(events(&desktop).as_array().unwrap().len(), 1);
        let restarted = app();
        tick(&restarted, now + 2);
        assert_eq!(events(&restarted), events(&desktop));
        assert_eq!(restarted.state::<AtomicUsize>().load(Ordering::Relaxed), 0);
    }

    #[test]
    fn sleep_coalesces_the_crossings_and_keeps_both_in_the_bell() {
        let desktop = app();
        let now = crate::connections::now_epoch_ms();
        write(now - 10_000, 75);
        tick(&desktop, now - 10_000);
        write(now - 5_000, 81);
        write(now, 94);
        tick(&desktop, now);
        assert_eq!(events(&desktop)[0]["kind"], "threshold_90");
        assert_eq!(events(&desktop)[1]["status"], "coalesced");
        assert_eq!(desktop.state::<AtomicUsize>().load(Ordering::Relaxed), 1);
        icon(&desktop, Some(94.0), false);
    }

    #[test]
    fn a_failed_cache_part_does_not_silence_a_new_reading_in_another() {
        let desktop = app();
        let now = connections::now_epoch_ms();
        write(now - 5_000, 79);
        tick(&desktop, now - 5_000);
        let extra = state::state_directory()
            .unwrap()
            .join(cache_write::PROVIDER_CACHE_FILE_NAME);
        fs::write(&extra, "{").unwrap();
        write(now, 81);
        let partial = tick(&desktop, now);
        assert_eq!(partial["cacheError"], "cache_invalid");
        assert_eq!(events(&desktop)[0]["kind"], "threshold_80");
        fs::remove_file(extra).unwrap();
        tick(&desktop, now + 1);
        assert_eq!(desktop.state::<AtomicUsize>().load(Ordering::Relaxed), 1);
    }

    #[test]
    fn broken_reads_hold_the_row_until_reset_and_heal() {
        let desktop = app();
        let now = crate::connections::now_epoch_ms();
        write(now, 84);
        tick(&desktop, now);
        fs::remove_file(cache()).unwrap();
        fs::create_dir(cache()).unwrap();
        let held = tick(&desktop, now + 1);
        assert_eq!(held["cacheError"], "cache_unreadable");
        assert_eq!(held["snapshots"][0]["value"], 84.0);
        icon(&desktop, Some(84.0), false);
        fs::remove_dir(cache()).unwrap();
        fs::write(cache(), "{").unwrap();
        assert_eq!(tick(&desktop, now + 2)["cacheError"], "cache_invalid");
        tick(&desktop, now + 3_590_000);
        icon(&desktop, None, true);
        assert_eq!(tick(&desktop, now + 3_600_000)["snapshots"], json!([]));
        assert_eq!(events(&desktop), json!([]));
        write(now + 3_600_000, 3);
        assert!(tick(&desktop, now + 3_600_000)["cacheError"].is_null());
    }

    #[test]
    fn a_manual_edit_reaches_the_same_view_without_a_collector() {
        let desktop = app();
        let now = crate::connections::now_epoch_ms();
        tick(&desktop, now);
        fs::write(state::state_directory().unwrap().join("manual.json"), json!({"version":1,"meters":[
            {"name":"BAD", "used_percent":101},
            {"name":"MONTHLY","used_percent":81,"reset_at":cache_write::policy_iso(now + 60_000)}
        ]}).to_string()).unwrap();
        let rows = tick(&desktop, now + 1_000);
        assert_eq!(rows["snapshots"][0]["provider"], "MANUAL");
        assert_eq!(rows["snapshots"].as_array().unwrap().len(), 1);
    }
}
