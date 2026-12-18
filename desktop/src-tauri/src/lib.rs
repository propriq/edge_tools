pub mod commands;
pub mod error;
pub mod files;
pub mod logs;
pub mod mqtt;
pub mod runtime;
pub mod ssh;
pub mod storage;
pub mod terminal;
pub mod tunnel;
pub mod updater;

use commands::{AppCoreState, TauriEventBridge};
use files::{FileService, TransferManager};
use logs::LogService;
use mqtt::MqttService;
use runtime::DeviceRuntimeManager;
use storage::{import_legacy_if_present, Storage};
use tauri::{Manager, RunEvent};
use terminal::TerminalService;
use tokio_util::sync::CancellationToken;
use tunnel::PortForwardService;
use updater::UpdateService;

#[cfg(target_os = "macos")]
fn disable_macos_press_and_hold() {
    use std::ffi::{c_char, c_void};

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFPreferencesCurrentApplication: *const c_void;
        static kCFBooleanFalse: *const c_void;
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            c_str: *const c_char,
            encoding: u32,
        ) -> *const c_void;
        fn CFPreferencesSetAppValue(
            key: *const c_void,
            value: *const c_void,
            application_id: *const c_void,
        );
        fn CFPreferencesAppSynchronize(application_id: *const c_void) -> u8;
        fn CFRelease(cf: *const c_void);
    }

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    // Disable macOS accent press-and-hold popover for this app so holding letter keys
    // (e.g. Shell/Vim a/e/i/o/u/s/l) repeats continuously just like native macOS terminals.
    unsafe {
        let key = CFStringCreateWithCString(
            std::ptr::null(),
            c"ApplePressAndHoldEnabled".as_ptr(),
            K_CF_STRING_ENCODING_UTF8,
        );
        if !key.is_null() {
            CFPreferencesSetAppValue(key, kCFBooleanFalse, kCFPreferencesCurrentApplication);
            CFPreferencesAppSynchronize(kCFPreferencesCurrentApplication);
            CFRelease(key);
        }
    }
}

const APP_LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Clone)]
struct RotatingLogWriter {
    log_path: std::path::PathBuf,
    backup_path: std::path::PathBuf,
    lock: std::sync::Arc<std::sync::Mutex<()>>,
}

struct RotatingLogGuard {
    writer: RotatingLogWriter,
}

impl std::io::Write for RotatingLogGuard {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let _guard = self.writer.lock.lock().unwrap();
        let _ = std::io::Write::write_all(&mut std::io::stderr(), buf);
        if let Ok(meta) = std::fs::metadata(&self.writer.log_path) {
            if meta.len() >= APP_LOG_MAX_BYTES {
                let _ = std::fs::remove_file(&self.writer.backup_path);
                let _ = std::fs::rename(&self.writer.log_path, &self.writer.backup_path);
            }
        }
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.writer.log_path)
        {
            let _ = std::io::Write::write_all(&mut f, buf);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        let _ = std::io::Write::flush(&mut std::io::stderr());
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for RotatingLogWriter {
    type Writer = RotatingLogGuard;

    fn make_writer(&'a self) -> Self::Writer {
        RotatingLogGuard {
            writer: self.clone(),
        }
    }
}

fn init_app_logging(log_dir: &std::path::Path) {
    let _ = std::fs::create_dir_all(log_dir);
    let writer = RotatingLogWriter {
        log_path: log_dir.join("edge-tools.log"),
        backup_path: log_dir.join("edge-tools.log.1"),
        lock: std::sync::Arc::new(std::sync::Mutex::new(())),
    };
    let _ = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(writer)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "edge_tools_desktop_lib=info,warn".into()),
        )
        .try_init();
}

const SHUTDOWN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

#[cfg(any(not(debug_assertions), target_os = "macos"))]
fn focus_or_restore_main_window(app: &tauri::AppHandle) {
    if app
        .try_state::<AppCoreState>()
        .is_some_and(|s| s.shutdown.is_cancelled())
    {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    // Defensive fallback: if the main window was somehow destroyed while the process remained alive,
    // recreate it on an async worker thread (never synchronously on the UI thread inside WM_COPYDATA).
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(cfg) = app_clone
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == "main")
            .cloned()
        {
            if let Ok(win) = tauri::WebviewWindowBuilder::from_config(&app_clone, &cfg)
                .and_then(|b| b.build())
            {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }
    });
}

fn destroy_auxiliary_windows(app: &tauri::AppHandle) {
    for (label, win) in app.windows() {
        if label != "main" {
            let _ = win.destroy();
        }
    }
}

pub fn run() {
    #[cfg(target_os = "macos")]
    disable_macos_press_and_hold();

    let _ = rustls::crypto::ring::default_provider().install_default();

    let builder = tauri::Builder::default();

    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(
        |app, _args, _working_directory| {
            focus_or_restore_main_window(app);
        },
    ));

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            commands::app_bootstrap,
            commands::clipboard_read_text,
            commands::clipboard_write_text,
            commands::open_data_directory,
            commands::open_log_directory,
            commands::open_external_url,
            commands::group_list,
            commands::group_create,
            commands::group_rename,
            commands::group_delete,
            commands::device_list,
            commands::device_create,
            commands::device_update,
            commands::device_delete,
            commands::device_reorder,
            commands::device_upsert_route,
            commands::device_activate_route,
            commands::device_delete_route,
            commands::runtime_focus_device,
            commands::runtime_retry_device,
            commands::runtime_disconnect_device,
            commands::runtime_acquire_compare_lease,
            commands::runtime_release_compare_lease,
            commands::runtime_pool_stats,
            commands::logs_list_dates,
            commands::logs_read_tail,
            commands::logs_read_before,
            commands::logs_start_stream,
            commands::logs_stop_stream,
            commands::logs_download_file,
            commands::logs_download_day_zip,
            commands::terminal_open,
            commands::terminal_write,
            commands::terminal_broadcast,
            commands::terminal_resize,
            commands::terminal_scrollback,
            commands::terminal_clear_scrollback,
            commands::terminal_close,
            commands::files_list_dir,
            commands::files_read_text,
            commands::files_save_text,
            commands::files_create_file,
            commands::files_duplicate,
            commands::files_reveal_local,
            commands::files_stat,
            commands::files_chmod,
            commands::files_dir_size,
            commands::files_sha256,
            commands::files_copy_or_move,
            commands::files_compress,
            commands::files_mkdir,
            commands::files_rename,
            commands::files_delete,
            commands::files_fingerprint,
            commands::files_extract,
            commands::preview_inspect,
            commands::preview_list_archive,
            commands::preview_inspect_archive_member,
            commands::preview_prepare_pointcloud,
            commands::preview_cancel,
            commands::preview_stats,
            commands::preview_open_external,
            commands::transfer_start,
            commands::transfer_broadcast,
            commands::transfer_cancel,
            commands::transfer_dismiss,
            commands::transfer_clear_finished,
            commands::browser_open_device_web,
            commands::browser_list_tunnels,
            commands::browser_focus_tunnel,
            commands::browser_close_tunnel,
            commands::devweb_bar_bootstrap,
            commands::devweb_bar_action,
            commands::mqtt_open_window,
            commands::mqtt_bootstrap,
            commands::mqtt_device_state,
            commands::mqtt_broker_upsert,
            commands::mqtt_broker_set_default,
            commands::mqtt_broker_delete,
            commands::mqtt_test_broker,
            commands::mqtt_profile_save,
            commands::mqtt_sub_upsert,
            commands::mqtt_sub_delete,
            commands::mqtt_connect,
            commands::mqtt_disconnect,
            commands::mqtt_disconnect_all,
            commands::mqtt_get_messages,
            commands::mqtt_get_stream_messages,
            commands::mqtt_get_message_payload,
            commands::mqtt_clear_messages,
            commands::mqtt_clear_subtopics,
            commands::mqtt_update_buffer_policy,
            commands::mqtt_export_messages,
            commands::mqtt_publish,
            commands::mqtt_periodic_list,
            commands::mqtt_periodic_start,
            commands::mqtt_periodic_toggle,
            commands::mqtt_periodic_delete,
            commands::mqtt_periodic_stop_all,
            commands::prefs_save,
            commands::bookmark_upsert,
            commands::bookmark_delete,
            commands::web_shortcut_upsert,
            commands::web_shortcut_delete,
            commands::snippet_upsert,
            commands::snippet_delete,
            commands::highlight_rule_upsert,
            commands::highlight_rule_delete,
            commands::highlight_rules_reset_defaults,
            commands::board_preset_upsert,
            commands::board_preset_delete,
            commands::board_presets_reorder,
            commands::board_presets_reset_defaults,
            commands::team_bundle_export,
            commands::team_bundle_import,
            commands::legacy_import_from_file,
            commands::update_check,
            commands::update_download_and_install,
            commands::update_cancel,
            commands::update_open_downloaded,
            commands::update_restart_app,
        ])
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let log_dir = app.path().app_log_dir()?;
            let _ = std::fs::create_dir_all(&data_dir);
            let _ = std::fs::create_dir_all(&log_dir);
            init_app_logging(&log_dir);

            tracing::info!(
                version = env!("CARGO_PKG_VERSION"),
                os = std::env::consts::OS,
                arch = std::env::consts::ARCH,
                render_mode = %commands::describe_render_mode(),
                software_renderer = commands::is_software_renderer(),
                session_type = ?std::env::var("XDG_SESSION_TYPE").ok(),
                gdk_backend = ?std::env::var("GDK_BACKEND").ok(),
                appimage_lib_mode = ?std::env::var("EDGE_TOOLS_APPIMAGE_LIB_MODE").ok(),
                webkit_disable_dmabuf = ?std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").ok(),
                webkit_force_shm = ?std::env::var("WEBKIT_DMABUF_RENDERER_FORCE_SHM").ok(),
                data_dir = %data_dir.display(),
                log_dir = %log_dir.display(),
                "Edge Tools v2 started"
            );

            let storage = Storage::open(&data_dir)
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error>)?;
            let legacy_import = import_legacy_if_present(&storage, &data_dir).ok();

            let shutdown = CancellationToken::new();
            let bridge = TauriEventBridge::new(app.handle().clone(), shutdown.clone());
            let runtime = DeviceRuntimeManager::new(storage.clone(), bridge.clone());
            {
                let rt_sweeper = runtime.clone();
                let sd_sweeper = shutdown.clone();
                tauri::async_runtime::spawn(async move {
                    rt_sweeper.start_sweeper(sd_sweeper);
                });
            }

            let logs = LogService::new(storage.clone(), runtime.clone(), bridge.clone());
            let terminal = TerminalService::new(runtime.clone(), bridge.clone());
            let files = FileService::new(runtime.clone());
            let preview = crate::files::PreviewService::new(
                runtime.clone(),
                data_dir.clone(),
                shutdown.clone(),
            )
            .map_err(|e| Box::new(e) as Box<dyn std::error::Error>)?;
            let transfers = TransferManager::new(runtime.clone(), bridge.clone());
            let tunnels = PortForwardService::new(runtime.clone());
            let mqtt = MqttService::new(storage.clone(), tunnels.clone(), bridge.clone());
            let configured_pubkey = app
                .config()
                .plugins
                .0
                .get("updater")
                .and_then(|v| v.get("pubkey"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let updater = UpdateService::new(bridge, configured_pubkey);

            app.manage(AppCoreState {
                storage,
                runtime,
                logs,
                terminal,
                files,
                preview,
                transfers,
                tunnels,
                devweb_windows: std::sync::Arc::new(std::sync::Mutex::new(
                    std::collections::HashMap::new(),
                )),
                mqtt,
                updater,
                main_device_id: std::sync::Arc::new(std::sync::Mutex::new(None)),
                shutdown,
                shutdown_started: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                data_dir,
                log_dir,
                legacy_import,
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Edge Tools");

    app.run(|app_handle, event| match event {
        // Clicking the Dock icon on macOS must always unminimize & raise the primary workbench
        // window even when a secondary MQTT / devweb window is open (otherwise AppKit sees
        // `hasVisibleWindows == true` and only surfaces the auxiliary window).
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            focus_or_restore_main_window(app_handle);
            // Re-assert on the next runloop turn after `applicationShouldHandleReopen:` returns
            // so AppKit's default reopen activation does not put `"mqtt"` back above `"main"`.
            let app_next = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let app_ui = app_next.clone();
                let _ = app_next.run_on_main_thread(move || {
                    focus_or_restore_main_window(&app_ui);
                });
            });
        }
        // Closing the primary workbench window must tear down any hidden MQTT or devweb child
        // windows and exit the process cleanly so single-instance never leaves a ghost process.
        RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed,
            ..
        } if label == "main" => {
            if let Some(state) = app_handle.try_state::<AppCoreState>() {
                state.shutdown.cancel();
            }
            destroy_auxiliary_windows(app_handle);
            app_handle.exit(0);
        }
        RunEvent::ExitRequested { .. } => {
            if let Some(state) = app_handle.try_state::<AppCoreState>() {
                state.shutdown.cancel();
            }
            destroy_auxiliary_windows(app_handle);
        }
        // Run bounded teardown ONLY on `RunEvent::Exit`, AFTER `tauri_plugin_single_instance`
        // has already released its mutex/HWND in plugin `on_event`, so relaunching immediately
        // after close is never swallowed by an exiting process.
        RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<AppCoreState>() {
                if state.claim_shutdown() {
                    let core = state.inner().clone();
                    tauri::async_runtime::block_on(async move {
                        if tokio::time::timeout(SHUTDOWN_TIMEOUT, core.shutdown())
                            .await
                            .is_err()
                        {
                            tracing::warn!(
                                timeout_ms = SHUTDOWN_TIMEOUT.as_millis() as u64,
                                "App shutdown timed out; forcing exit"
                            );
                        }
                    });
                }
            }
        }
        _ => {}
    });
}
