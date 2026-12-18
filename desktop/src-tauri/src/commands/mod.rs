pub mod app;
pub mod clipboard;
pub mod devices;
mod devweb_auth;
pub mod files;
pub mod logs;
pub mod mqtt;
pub mod preview;
pub mod runtime;
pub mod settings;
pub mod terminal;
pub mod tunnel;
pub mod updater;

pub use app::*;
pub use clipboard::*;
pub use devices::*;
pub use files::*;
pub use logs::*;
pub use mqtt::*;
pub use preview::*;
pub use runtime::*;
pub use settings::*;
pub use terminal::*;
pub use tunnel::*;
pub use updater::*;

use crate::error::{AppError, AppResult};
use crate::files::{FileService, PreviewService, TransferEventSink, TransferJob, TransferManager};
use crate::logs::{LogChunkEvent, LogEventSink, LogService, LogStreamStatusEvent};
use crate::mqtt::{
    MqttDeviceSummary, MqttEventSink, MqttPeriodicDeviceEvent, MqttService,
};
use crate::runtime::{DeviceRuntimeManager, DeviceRuntimeSnapshot, RuntimeEventSink};
use crate::storage::{LegacyImportReport, Storage};
use crate::terminal::{TerminalDataEvent, TerminalEventSink, TerminalExitEvent, TerminalService};
use crate::tunnel::{DevWebWindowState, PortForwardService};
use crate::updater::{UpdateEventSink, UpdateProgressEvent, UpdateService};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Webview};
use tokio_util::sync::CancellationToken;

/// Returns `true` when the WebView presents frames via Wayland/X11 SHM buffers
/// (either full software mode or `WEBKIT_DMABUF_RENDERER_FORCE_SHM=1`), where
/// full-viewport `opacity + scale()` compositing layer promotions cause visible
/// open/close flashes. Enables instant zero-flicker overlay mount/unmount while
/// keeping multi-threaded Skia + ThreadedCompositor scrolling intact.
pub(crate) fn is_software_renderer() -> bool {
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some_and(|v| v != "0")
            || std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_some_and(|v| v != "0")
            || std::env::var_os("WEBKIT_DMABUF_RENDERER_FORCE_SHM").is_some_and(|v| v != "0")
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

pub(crate) fn describe_render_mode() -> String {
    #[cfg(target_os = "linux")]
    {
        let disabled_dmabuf =
            std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some_and(|v| v != "0")
                || std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_some_and(|v| v != "0");
        if disabled_dmabuf {
            return "CPU 软件渲染 (WEBKIT_DISABLE_DMABUF_RENDERER=1)".to_string();
        }
        if std::env::var_os("WEBKIT_DMABUF_RENDERER_FORCE_SHM").is_some_and(|v| v != "0") {
            return "GPU 硬件合成 · SHM 安全呈现 (ThreadedCompositor + 多线程 Skia · 零闪屏浮层)"
                .to_string();
        }
        "GPU 原生 DMA-BUF 加速".to_string()
    }
    #[cfg(target_os = "macos")]
    {
        "WKWebView Metal 硬件加速".to_string()
    }
    #[cfg(target_os = "windows")]
    {
        "WebView2 GPU 硬件加速".to_string()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        "原生 WebView".to_string()
    }
}

#[derive(Clone)]
pub struct AppCoreState {
    pub storage: Storage,
    pub runtime: DeviceRuntimeManager,
    pub logs: LogService,
    pub terminal: TerminalService,
    pub files: FileService,
    pub preview: PreviewService,
    pub transfers: TransferManager,
    pub tunnels: PortForwardService,
    pub devweb_windows: Arc<Mutex<HashMap<String, DevWebWindowState>>>,
    pub mqtt: MqttService,
    pub updater: UpdateService,
    pub main_device_id: Arc<Mutex<Option<String>>>,
    pub shutdown: CancellationToken,
    pub shutdown_started: Arc<AtomicBool>,
    pub data_dir: PathBuf,
    pub log_dir: PathBuf,
    pub legacy_import: Option<LegacyImportReport>,
}

impl AppCoreState {
    /// Atomically claim the one-shot shutdown sequence so `ExitRequested` / `Exit`
    /// never execute teardown twice.
    pub fn claim_shutdown(&self) -> bool {
        self.shutdown.cancel();
        !self.shutdown_started.swap(true, Ordering::SeqCst)
    }

    pub async fn shutdown(&self) {
        self.shutdown.cancel();
        self.logs.stop_all();
        self.transfers.cancel_all();
        self.preview.shutdown();
        tokio::join!(
            self.terminal.close_all(),
            self.mqtt.disconnect_all(),
            self.tunnels.close_all(),
        );
        self.runtime.shutdown_all().await;
    }
}

pub struct TauriEventBridge {
    app: AppHandle,
    shutdown: CancellationToken,
}

impl TauriEventBridge {
    pub fn new(app: AppHandle, shutdown: CancellationToken) -> Arc<Self> {
        Arc::new(Self { app, shutdown })
    }
}

impl RuntimeEventSink for TauriEventBridge {
    fn emit_snapshot(&self, snapshot: DeviceRuntimeSnapshot) {
        if self.shutdown.is_cancelled() {
            return;
        }
        let _ = self.app.emit_to("main", "runtime:state", snapshot);
    }
}

impl LogEventSink for TauriEventBridge {
    fn emit_chunk(&self, chunk: LogChunkEvent) {
        if self.shutdown.is_cancelled() {
            return;
        }
        let _ = self.app.emit_to("main", "log:chunk", chunk);
    }

    fn emit_stream_status(&self, status: LogStreamStatusEvent) {
        if self.shutdown.is_cancelled() {
            return;
        }
        let _ = self.app.emit_to("main", "log:stream-status", status);
    }
}

impl TerminalEventSink for TauriEventBridge {
    fn emit_data(&self, ev: TerminalDataEvent) {
        if self.shutdown.is_cancelled() {
            return;
        }
        let _ = self.app.emit_to("main", "terminal:data", ev);
    }

    fn emit_exit(&self, ev: TerminalExitEvent) {
        if self.shutdown.is_cancelled() {
            return;
        }
        let _ = self.app.emit_to("main", "terminal:exit", ev);
    }
}

impl TransferEventSink for TauriEventBridge {
    fn emit_job(&self, job: TransferJob) {
        if self.shutdown.is_cancelled() {
            return;
        }
        let _ = self.app.emit_to("main", "transfer:update", job);
    }
}

impl MqttEventSink for TauriEventBridge {
    fn emit_summary(&self, summary: MqttDeviceSummary) {
        if self.shutdown.is_cancelled() {
            return;
        }
        // Skip JSON serialization & IPC dispatch whenever the standalone MQTT window is closed or hidden.
        let Some(win) = tauri::Manager::get_webview_window(&self.app, "mqtt") else {
            return;
        };
        if !win.is_visible().unwrap_or(false) {
            return;
        }
        let _ = self.app.emit_to("mqtt", "mqtt:summary", summary);
    }

    fn emit_active_devices(&self, active_device_ids: Vec<String>) {
        if self.shutdown.is_cancelled() {
            return;
        }
        let _ = self
            .app
            .emit_to("main", "mqtt:active-devices", active_device_ids);
    }

    fn accepts_mqtt_events(&self) -> bool {
        if self.shutdown.is_cancelled() {
            return false;
        }
        tauri::Manager::get_webview_window(&self.app, "mqtt")
            .and_then(|win| win.is_visible().ok())
            .unwrap_or(false)
    }

    fn emit_periodic_tasks(&self, event: MqttPeriodicDeviceEvent) {
        if !self.accepts_mqtt_events() {
            return;
        }
        let _ = self.app.emit_to("mqtt", "mqtt:periodic-tasks", event);
    }
}

impl UpdateEventSink for TauriEventBridge {
    fn emit_update_progress(&self, ev: UpdateProgressEvent) {
        if self.shutdown.is_cancelled() {
            return;
        }
        let _ = self.app.emit_to("main", "update:progress", ev);
    }
}

pub(crate) fn require_main(caller: &Webview) -> AppResult<()> {
    if caller.label() != "main" {
        return Err(AppError::PermissionDenied(
            "设备网页窗口无权调用应用命令".into(),
        ));
    }
    Ok(())
}

pub(crate) fn require_trusted_window(caller: &Webview) -> AppResult<()> {
    if caller.label() != "main" && caller.label() != "mqtt" {
        return Err(AppError::PermissionDenied(
            "外部设备网页窗口无权调用应用命令".into(),
        ));
    }
    Ok(())
}

/// Strictly validates that the caller is one of our own trusted `devweb-bar-*`
/// chrome toolbars. External `devweb-page-*` webviews are never permitted.
pub(crate) fn require_devweb_bar(caller: &Webview) -> AppResult<String> {
    let label = caller.label();
    if !label.starts_with("devweb-bar-") {
        return Err(AppError::PermissionDenied(
            "仅设备网页顶栏可调用窗口导航命令".into(),
        ));
    }
    Ok(label.to_string())
}
