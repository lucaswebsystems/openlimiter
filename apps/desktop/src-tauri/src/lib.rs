mod account;
mod activity;
mod api_spend;
mod autostart;
mod cache_write;
mod claude_connect;
mod claude_detect;
mod claude_oauth;
mod claude_poll_setting;
mod codex_app_server;
mod codex_device_login;
mod codex_oauth;
mod collector;
mod collector_runtime;
mod collector_schedule;
mod commands;
mod connections;
mod cli_config;
mod credentials;
mod data_rules;
#[cfg(test)]
mod deps_smoke;
mod fsx;
mod gemini_cli_oauth;
mod grok_oauth;
#[cfg(any(target_os = "macos", target_os = "linux", test))]
mod host;
mod kimi_oauth;
mod opencode_login;
mod opencode_oauth;
mod native_readers;
mod native_snapshot;
mod native_time;
mod net;
mod notifications;
mod pairing;
mod poll_identity;
mod pro;
mod provider_detection;
mod provider_order;
mod provider_switches;
mod providers_plugin;
mod rail;
mod reader_registry;
mod request_policy;
mod startup_cleanup;
mod state;
mod terminal_setup;
#[cfg(test)]
mod test_support;
mod tray;
mod updates;
mod windows_system_tool;

#[cfg(all(test, windows))]
mod windows_system_tool_tests {
    use std::{ffi::OsStr, path::PathBuf};

    #[test]
    fn system_tools_are_absolute_under_the_given_windows_root() {
        let cmd = crate::windows_system_tool::from_system_root(
            Some(OsStr::new(r"D:\Windows")),
            &["cmd.exe"],
        );
        assert!(cmd.is_absolute());
        assert_eq!(cmd, PathBuf::from(r"D:\Windows\System32\cmd.exe"));
    }

    #[test]
    fn default_windows_root_is_absolute() {
        assert_eq!(
            crate::windows_system_tool::from_system_root(None, &["netstat.exe"]),
            PathBuf::from(r"C:\Windows\System32\netstat.exe")
        );
    }
}

use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WindowEvent};

/// OpenLimiter for the desktop.
///
/// A window and a tray icon around the engine that already exists. Rust does
/// only what the webview cannot: find the state directory, read and replace
/// state files, keep provider secrets in the operating system credential
/// store, speak HTTPS to a closed allowlist of provider endpoints, and run the
/// durable collector the operating system will not throttle. The webview
/// retains freshness, advice and rendering policy, while native readers close
/// remote collection before any result crosses IPC.
///
/// The webview itself gains nothing: its content security policy and its
/// capabilities are unchanged, every request leaves from this process, and a
/// secret that has entered `connect_provider` can never be read back across
/// the boundary.
/// The snapshot cache, projected, as text. A cache that is not there yet reads
/// as an empty one; a cache that is there but cannot be read or parsed right
/// now rejects, so the window keeps what it holds instead of drawing nothing.
#[tauri::command(async)]
async fn read_cache(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let text = state::read_cache_document()?;
        let rows = native_snapshot::display_snapshots(text.as_deref());
        let projection = data_rules::for_app(&app, rows, chrono::Utc::now().timestamp_millis());
        serde_json::to_string(&serde_json::json!({ "version": 2, "snapshots": projection.snapshots, "flags": projection.flags }))
            .map_err(|error| error.to_string())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command(async)]
async fn connection_flags(app: AppHandle) -> Result<Vec<data_rules::ConnectionFlag>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        data_rules::for_app(
            &app,
            native_snapshot::display_snapshots(state::read_cache().as_deref()),
            chrono::Utc::now().timestamp_millis(),
        )
        .flags
    }).await.map_err(|e| e.to_string())
}

/// The manual quota document as text, for the one connector that reads a file.
#[tauri::command(async)]
async fn read_manual() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        state::read_manual()
    }).await.map_err(|e| e.to_string())
}

/// Where the cache is looked for, so the window can say so plainly.
#[tauri::command]
fn state_directory() -> Option<String> {
    state::state_directory().map(|path| path.to_string_lossy().into_owned())
}

/// Put the current provider readings on the tray.
///
/// The window sends one normalized percentage per provider. Rust derives the
/// worst headroom, pressure icon, tooltip and native menu from that bounded
/// input, so every shell surface moves together.
///
/// `trial_offered` comes from the window too, because the entitlement lives on
/// the account and the window is the surface that already holds it. It
/// defaults to offering the trial only where nothing has been read yet, which
/// is the first paint, and an entitled account clears it on the first update.
#[tauri::command(async)]
async fn set_tray_status(
    app: AppHandle,
    providers: Vec<tray::ProviderStatus>,
    trial_offered: Option<bool>,
) -> Result<(), String> {
    let _ = providers;
    tauri::async_runtime::spawn_blocking(move || {
        let now = chrono::Utc::now().timestamp_millis();
        let projection = data_rules::for_app(
            &app,
            native_snapshot::display_snapshots(state::read_cache().as_deref()),
            now,
        );
        let mut values = std::collections::BTreeMap::<String, f64>::new();
        // A stale reading draws flat grey everywhere, so it never colours the
        // tray; it only keeps the tooltip from saying there is no reading.
        let mut stale_readings = false;
        for row in projection.snapshots.into_iter().filter(|row| row.unit == "PERCENT") {
            if data_rules::reason(&row, now) == Some("stale") {
                stale_readings = true;
                continue;
            }
            values
                .entry(row.provider)
                .and_modify(|value| *value = value.max(row.value))
                .or_insert(row.value);
        }
        tray::update(
            &app,
            values
                .into_iter()
                .map(|(provider, value)| tray::ProviderStatus {
                    provider,
                    usage_percent: Some(value),
                })
                .collect(),
            trial_offered.unwrap_or(true),
            stale_readings,
            // The menu lists providers in the order the window shows them.
            &app.state::<provider_order::OrderStore>().read(),
        )
    }).await.map_err(|e| e.to_string())?
}

/// Open one of the two hub destinations the tray menu names.
///
/// The addresses are constants in `tray.rs`, so a menu click can never carry
/// one in from anywhere else.
fn open_hub(app: &AppHandle, url: &str) {
    use tauri_plugin_opener::OpenerExt as _;
    let _ = app.opener().open_url(url, None::<&str>);
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub(crate) fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    /* Before anything reads PATH or starts a thread: detection scans while
    the builder below is assembled (2.1.7). */
    #[cfg(target_os = "macos")]
    host::import_login_path();
    tauri::Builder::default()
        /* One running copy (2.1.6), registered first, so a second launch
        hands its arguments over and exits before anything else starts. */
        /* Known limitation (2.1.6): on Windows the plugin lets a second copy
        through when it starts in the microseconds between the first copy's
        mutex and its message window. Two copies at worst, never a wrong
        number. */
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            autostart::on_second_launch(&args, || {
                if app.state::<autostart::SecondLaunch>().arrive() {
                    show_window(app);
                }
            });
        }))
        .manage(autostart::SecondLaunch::default())
        .manage(connections::ConnectionsStore::at_state_directory())
        .manage(claude_poll_setting::ClaudePollSetting::default())
        .manage(provider_order::OrderStore::at_state_directory())
        .manage(codex_device_login::OpenDeviceLogin::default())
        .manage(credentials::KeyringStore)
        .manage(credentials::ApiSpendKeyringStore)
        .manage(api_spend::ApiSpendState::default())
        .manage(std::sync::Arc::new(
            cache_write::CacheWriter::at_state_directory(),
        ))
        .manage(net::ReqwestTransport::new())
        .manage(provider_detection::DetectionStore::scan())
        .manage(claude_oauth::ClaudeOauthRuntime::default())
        .manage(codex_oauth::CodexOauthRuntime::default())
        .manage(grok_oauth::GrokOauthRuntime::default())
        .manage(kimi_oauth::KimiOauthRuntime::default())
        .manage(opencode_oauth::OpencodeOauthRuntime::default())
        .manage(gemini_cli_oauth::GeminiCliOauthRuntime::default())
        .manage(collector_runtime::CollectorRuntime::default())
        .manage(data_rules::ConnectionIdentities::default())
        .manage(request_policy::RequestPolicy::at_state_directory())
        .manage(updates::PendingUpdate::default())
        .manage(notifications::NotificationState::default())
        .manage(pairing::PairingRuntime::default())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(activity::init())
        .plugin(rail::init())
        .plugin(providers_plugin::init())
        .invoke_handler(tauri::generate_handler![
            read_cache,
            connection_flags,
            read_manual,
            state_directory,
            cli_config::terminal_captions,
            cli_config::set_terminal_captions,
            cli_config::terminal_runtime_status,
            terminal_setup::run_terminal_setup,
            set_tray_status,
            provider_order::provider_order,
            provider_order::set_provider_order,
            api_spend::api_spend_status,
            api_spend::api_spend_save_source,
            api_spend::api_spend_refresh,
            api_spend::api_spend_remove_source,
            api_spend::api_spend_set_budget,
            commands::connect_provider,
            commands::replace_connection_secret,
            commands::repair_codex_connection,
            commands::test_provider,
            commands::refresh_provider,
            commands::refresh_home,
            commands::disabled_providers,
            commands::set_provider_enabled,
            commands::collector_status,
            commands::disconnect_provider,
            commands::list_connections,
            commands::update_connection,
            commands::reconcile_connection_plan,
            commands::set_connection_paused,
            commands::detect_local_tools,
            commands::list_detected_providers,
            commands::rescan_detected_providers,
            commands::claude_connect_preflight,
            autostart::autostart_status,
            autostart::set_autostart,
            autostart::autostart_first_run_complete,
            claude_poll_setting::claude_poll_enabled,
            claude_poll_setting::set_claude_poll_enabled,
            codex_device_login::codex_device_login_start,
            codex_device_login::codex_device_login_status,
            codex_device_login::codex_device_login_cancel,
            account::account_status,
            account::account_email,
            account::account_oauth,
            account::account_oauth_reopen,
            account::account_set_sync,
            account::account_logout,
            account::account_sync_snapshot,
            account::account_sync_configured_snapshot,
            pro::pro_status,
            pro::pro_refresh,
            pro::pro_service,
            pro::pro_sync_agent_context,
            pro::pro_sync_hosted,
            pro::pro_disconnect,
            pro::pro_checkout_url,
            pro::pro_portal_url,
            pairing::pairing_start,
            pairing::pairing_status,
            pairing::pairing_approve,
            pairing::pairing_deny,
            pairing::pairing_cancel,
            pairing::devices_list,
            pairing::device_revoke,
            notifications::notification_gate,
            notifications::evaluate_notifications,
            notifications::notification_events,
            notifications::notification_settings,
            notifications::set_notification_settings,
            updates::check_for_update,
            updates::install_update,
            updates::open_download_page
        ])
        .setup(|app| {
            /* The main window starts hidden (tauri.conf.json) and is shown
            here unless the sign in entry started this process. An update the
            window installed relaunches with the old arguments and a mark
            that brings the window back. */
            let directory = state::state_directory();
            let after_update = autostart::take_update_mark(directory.as_deref());
            /* Start at sign in (2.1.6): the OS entry starts the tray only. */
            let start = autostart::Autostart::new(directory, autostart::os_login_item());
            let _ = start.at_launch();
            app.manage(start);
            let args: Vec<String> = std::env::args_os()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect();
            let kept = app.state::<autostart::SecondLaunch>().open();
            if kept || autostart::starts_visible(&args, after_update) {
                show_window(app.handle());
            }
            /* The full collector outlives every window. Its schedule, reads,
            parsing and cache commits never depend on a webview receiving an
            event or being allowed to run a timer. */
            let startup = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let worker = startup.clone();
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    account::migrate_sync_settings(worker.state::<credentials::KeyringStore>().inner());
                    let _ = worker
                        .state::<connections::ConnectionsStore>()
                        .cleanup_retired_credentials(
                            worker.state::<credentials::KeyringStore>().inner(),
                        );
                    worker
                        .state::<provider_detection::DetectionStore>()
                        .rescan_due(false, std::time::Duration::ZERO);
                    // The fresh scan applies the moment it lands, hidden panel included.
                    use tauri::Emitter;
                    let _ = worker.emit(collector_runtime::COLLECTOR_UPDATED_EVENT, ());
                    startup_cleanup::run(&worker);
                })
                .await;
                collector_runtime::spawn_collector(startup.clone());
                updates::spawn_periodic_checks(startup.clone());
                provider_detection::spawn_rescans(startup);
            });
            api_spend::spawn_polling(app.handle().clone());
            account::spawn_sync();
            pro::spawn_silent_refresh();
            #[cfg(windows)]
            cli_config::spawn_runtime_sweep();
            let initial = tray::view(Vec::new()).expect("an empty tray view is valid");
            let menu = tray::menu(app.handle(), &initial)?;
            let icon = tray::icon(&initial)?;

            TrayIconBuilder::with_id(tray::ID)
                .icon(icon)
                .icon_as_template(false)
                .menu(&menu)
                .tooltip("OpenLimiter")
                /* The left click opens the window. Only the right click opens
                the menu, which is what a tray icon does on Windows. */
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_window(app),
                    "install-update" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = updates::install_pending(&app).await;
                        });
                    }
                    "refresh" => {
                        collector_runtime::refresh_all(app.clone());
                    }
                    "trial" => open_hub(app, tray::TRIAL_URL),
                    "phone" => open_hub(app, tray::PAIR_URL),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_window(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            /* Closing the window hides it instead of ending the process. The
            native collector and tray continue independently. Quit is on the
            menu. */
            if matches!(event, WindowEvent::Focused(true)) {
                provider_detection::request_focus_scan(window.app_handle().clone());
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                /* Linux with no tray: a hidden window would leave the app
                running where nothing can bring it back, so closing quits
                there (2.1.7). The tray is asked off this thread. */
                #[cfg(target_os = "linux")]
                {
                    let hidden = window.clone();
                    let app = window.app_handle().clone();
                    host::close_without_waiting(
                        || api.prevent_close(),
                        host::tray_present,
                        move || {
                            let _ = hidden.hide();
                        },
                        move || app.exit(0),
                    );
                }
                #[cfg(not(target_os = "linux"))]
                {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(app_context())
        .expect("OpenLimiter could not start")
        .run(|app_handle, event| {
            /* The Dock icon on macOS: a reopen with no visible window shows
            the main window, the one a sign in start kept hidden. */
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { has_visible_windows, .. } = &event {
                if autostart::reopen_shows(*has_visible_windows) {
                    show_window(app_handle);
                }
            }
            /* A Codex device login this process spawned must not outlive the
            app it belongs to. Every ordinary ending already stops it (Drop on
            the child, a completed login, the login's own deadline timer), but
            an app quitting mid login is a fourth ending none of those cover
            on their own: the window is gone before the next poll could ever
            ask. */
            if let tauri::RunEvent::ExitRequested { .. } = event {
                if let Some(open) = app_handle.try_state::<codex_device_login::OpenDeviceLogin>() {
                    open.cancel_open();
                }
            }
        });
}
#[cfg(test)]
mod differential_tests;

/// What a press on a link in the window meets, through the real permission
/// files. An address outside the list is used, so no browser ever opens.
#[cfg(test)]
mod link_tests {
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, INVOKE_KEY},
        webview::InvokeRequest,
        WebviewWindowBuilder,
    };

    #[test]
    fn the_main_window_reaches_the_opener_and_its_list_of_addresses() {
        let app = mock_builder()
            .plugin(tauri_plugin_opener::init())
            .build(tauri::generate_context!(test = true))
            .unwrap();
        let press = |label: &str| {
            let window = WebviewWindowBuilder::new(&app, label, Default::default()).build().unwrap();
            get_ipc_response(
                &window,
                InvokeRequest {
                    cmd: "plugin:opener|open_url".into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" }.parse().unwrap(),
                    body: InvokeBody::Json(serde_json::json!({ "url": "https://example.com/" })),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.into(),
                },
            )
            .unwrap_err()
            .to_string()
        };
        let (main, panel) = (press("main"), press("rail-card"));
        assert!(main.contains("Not allowed to open url https://example.com/"), "{main}");
        assert!(!panel.contains("Not allowed to open url"), "{panel}");
    }
}
