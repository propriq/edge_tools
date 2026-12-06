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

pub fn run() {
    #[cfg(target_os = "macos")]
    disable_macos_press_and_hold();

    let _ = rustls::crypto::ring::default_provider().install_default();

    let builder = tauri::Builder::default();

    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(
        |app, _args, _working_directory| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        },
    ));

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            commands::app_bootstrap,
            commands::clipboard_read_text,
            commands::clipboard_write_text,
            commands::open_data_directory,
            commands::open_log_directory,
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
            commands::files_mkdir,
            commands::files_rename,
            commands::files_delete,
            commands::files_fingerprint,
            commands::files_extract,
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
            commands::team_bundle_export,
            commands::team_bundle_import,
            commands::legacy_import_from_file,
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
                webkit_disable_dmabuf = ?std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").ok(),
                webkit_force_shm = ?std::env::var("WEBKIT_DMABUF_RENDERER_FORCE_SHM").ok(),
                data_dir = %data_dir.display(),
                log_dir = %log_dir.display(),
                "Edge Tools v2 started"
            );

            let storage = Storage::open(&data_dir)
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error>)?;
            let legacy_import = import_legacy_if_present(&storage, &data_dir).ok();

            let bridge = TauriEventBridge::new(app.handle().clone());
            let runtime = DeviceRuntimeManager::new(storage.clone(), bridge.clone());
            let shutdown = CancellationToken::new();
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
            let transfers = TransferManager::new(runtime.clone(), bridge.clone());
            let tunnels = PortForwardService::new(runtime.clone());
            let mqtt = MqttService::new(storage.clone(), tunnels.clone(), bridge);

            app.manage(AppCoreState {
                storage,
                runtime,
                logs,
                terminal,
                files,
                transfers,
                tunnels,
                devweb_windows: std::sync::Arc::new(std::sync::Mutex::new(
                    std::collections::HashMap::new(),
                )),
                mqtt,
                main_device_id: std::sync::Arc::new(std::sync::Mutex::new(None)),
                shutdown,
                data_dir,
                log_dir,
                legacy_import,
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Edge Tools");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            if let Some(state) = app_handle.try_state::<AppCoreState>() {
                let core = state.inner().clone();
                tauri::async_runtime::block_on(async move {
                    core.shutdown().await;
                });
            }
        }
    });
}
