use super::{describe_render_mode, is_software_renderer, require_main, AppCoreState};
use crate::error::{AppError, AppResult};
use crate::files::TransferJob;
use crate::runtime::{DeviceRuntimeSnapshot, RuntimePoolStats};
use crate::storage::{
    AppPreferences, Bookmark, DeviceGroup, DeviceRecord, HighlightRule, LegacyImportReport,
    TerminalSnippet, WebShortcutRecord,
};
use serde::Serialize;
use tauri::{AppHandle, State, Webview};
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapPayload {
    pub groups: Vec<DeviceGroup>,
    pub devices: Vec<DeviceRecord>,
    pub bookmarks: Vec<Bookmark>,
    pub web_shortcuts: Vec<WebShortcutRecord>,
    pub snippets: Vec<TerminalSnippet>,
    pub highlight_rules: Vec<HighlightRule>,
    pub preferences: AppPreferences,
    pub runtimes: Vec<DeviceRuntimeSnapshot>,
    pub pool_stats: RuntimePoolStats,
    pub transfers: Vec<TransferJob>,
    pub legacy_import: Option<LegacyImportReport>,
    pub app_version: String,
    pub platform: String,
    pub data_dir: String,
    pub log_dir: String,
    pub render_mode: String,
    pub software_renderer: bool,
}

#[tauri::command]
pub async fn app_bootstrap(
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<BootstrapPayload> {
    require_main(&caller)?;
    Ok(BootstrapPayload {
        groups: state.storage.list_groups()?,
        devices: state.storage.list_devices()?,
        bookmarks: state.storage.list_bookmarks()?,
        web_shortcuts: state.storage.list_web_shortcuts()?,
        snippets: state.storage.list_snippets()?,
        highlight_rules: state.storage.list_highlight_rules()?,
        preferences: state.storage.get_preferences()?,
        runtimes: state.runtime.all_snapshots(),
        pool_stats: state.runtime.pool_stats(),
        transfers: state.transfers.list_jobs(),
        legacy_import: state.legacy_import.clone(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        data_dir: state.data_dir.to_string_lossy().into_owned(),
        log_dir: state.log_dir.to_string_lossy().into_owned(),
        render_mode: describe_render_mode(),
        software_renderer: is_software_renderer(),
    })
}

#[tauri::command]
pub async fn open_data_directory(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<()> {
    require_main(&caller)?;
    app.opener()
        .open_path(state.data_dir.to_string_lossy().into_owned(), None::<String>)
        .map_err(|e| AppError::Io(e.to_string()))
}

#[tauri::command]
pub async fn open_log_directory(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<()> {
    require_main(&caller)?;
    let _ = std::fs::create_dir_all(&state.log_dir);
    app.opener()
        .open_path(state.log_dir.to_string_lossy().into_owned(), None::<String>)
        .map_err(|e| AppError::Io(e.to_string()))
}
