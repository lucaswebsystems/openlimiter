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
mod desktop_view;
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
mod tool_login_oauth;
mod strict_json;
mod tool_logins;
mod native_readers;
mod native_snapshot;
mod native_time;
mod net;
mod notice;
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
use tauri::{AppHandle, Emitter, Manager, Runtime, WindowEvent};

/// Every window reads the same revision, including while a writer is busy.
#[tauri::command(async)]
async fn read_cache(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || desktop_view::first(&app)?.payload.clone())
        .await.map_err(|e| e.to_string())?
}

#[tauri::command(async)]
async fn connection_flags(app: AppHandle) -> Result<Vec<data_rules::ConnectionFlag>, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(desktop_view::first(&app)?.projection.flags.clone()))
        .await.map_err(|e| e.to_string())?
}

/// Where the cache is looked for, so the window can say so plainly.
#[tauri::command]
fn state_directory() -> Option<String> {
    state::state_directory().map(|path| path.to_string_lossy().into_owned())
}

/// Open the trial page, or say in the window that no browser took it. The
/// address is a constant in `tray.rs`, so a menu click can never carry one in
/// from anywhere else.
fn open_trial<R: Runtime, E>(app: &AppHandle<R>, open: impl FnOnce(&str) -> Result<(), E>) {
    if open(tray::TRIAL_URL).is_err() {
        show_window(app);
        let _ = app.emit("trial-page-refused", ());
    }
}

/// The code a phone scans is drawn in the window. The pairing page is for the
/// phone's own browser, so opening it on this computer pairs nothing.
fn open_phone_panel<R: Runtime>(app: &AppHandle<R>) {
    show_window(app);
    let _ = app.emit("open-phone-panel", ());
}

fn show_window<R: Runtime>(app: &AppHandle<R>) {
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
    /* First, because the scan for installed tools waits for its answer. */
    #[cfg(all(target_os = "macos", not(test)))]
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
        .manage(request_policy::RequestPolicy::at_state_directory())
        .manage(desktop_view::DesktopView::default())
        .manage(updates::PendingUpdate::default())
        .manage(notifications::NotificationState::default())
        .manage(pairing::PairingRuntime::default())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(activity::init())
        .plugin(rail::init())
        .plugin(providers_plugin::init())
        .invoke_handler(tauri::generate_handler![
            read_cache,
            connection_flags,
            state_directory,
            cli_config::terminal_captions,
            cli_config::set_terminal_captions,
            cli_config::terminal_runtime_status,
            terminal_setup::run_terminal_setup,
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
            account::account_email_code,
            account::account_cancel_login,
            account::account_email_verify,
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
            let updated = after_update.is_some();
            app.state::<updates::PendingUpdate>().set_failed(after_update);
            /* Start at sign in (2.1.6): the OS entry starts the tray only. */
            let start = autostart::Autostart::new(directory, autostart::os_login_item());
            let _ = start.at_launch();
            app.manage(start);
            let args: Vec<String> = std::env::args_os()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect();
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
                            // The failure is on the Update button in the window.
                            if updates::install_pending(&app).await.is_err() {
                                show_window(&app);
                            }
                        });
                    }
                    "refresh" => {
                        collector_runtime::refresh_all(app.clone());
                    }
                    "trial" => open_trial(app, |url| {
                        use tauri_plugin_opener::OpenerExt as _;
                        app.opener().open_url(url, None::<&str>)
                    }),
                    "phone" => open_phone_panel(app),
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
            desktop_view::start(app.handle().clone());
            let kept = app.state::<autostart::SecondLaunch>().open();
            if kept || autostart::starts_visible(&args, updated) {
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
                    let _ = worker.emit(collector_runtime::COLLECTOR_UPDATED_EVENT, ());
                    startup_cleanup::run(&worker);
                })
                .await;
                collector_runtime::spawn_collector(startup.clone());
                updates::spawn_periodic_checks(startup.clone());
                provider_detection::spawn_rescans(startup);
            });
            api_spend::spawn_polling(app.handle().clone());
            account::spawn_sync(app.handle().clone());
            pro::spawn_silent_refresh();
            #[cfg(windows)]
            cli_config::spawn_runtime_sweep();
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

/// What a press in the tray menu leaves for the window.
#[cfg(test)]
mod tray_item_tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn the_phone_item_opens_the_panel_here_and_a_refused_browser_is_said() {
        let app = tauri::test::mock_builder()
            .build(tauri::generate_context!(test = true))
            .unwrap();
        let heard = Arc::new(Mutex::new(Vec::new()));
        for name in ["open-phone-panel", "trial-page-refused"] {
            let heard = heard.clone();
            tauri::Listener::listen_any(&app, name, move |_| heard.lock().unwrap().push(name));
        }
        open_phone_panel(app.handle());
        assert_eq!(*heard.lock().unwrap(), ["open-phone-panel"]);
        let mut opened = Vec::new();
        open_trial(app.handle(), |url| { opened.push(url.to_string()); Ok::<(), ()>(()) });
        assert_eq!(heard.lock().unwrap().len(), 1, "an open that worked says nothing");
        open_trial(app.handle(), |url| { opened.push(url.to_string()); Err(()) });
        assert_eq!(*heard.lock().unwrap(), ["open-phone-panel", "trial-page-refused"]);
        assert_eq!(opened, [tray::TRIAL_URL, tray::TRIAL_URL]);
    }
}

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
