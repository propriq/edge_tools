use super::{require_main, AppCoreState};
use crate::error::AppResult;
use crate::updater::{UpdateCheckResult, UpdateProgressEvent};
use std::time::Duration;
use tauri::{AppHandle, State, Webview};

#[tauri::command]
pub async fn update_check(
    caller: Webview,
    state: State<'_, AppCoreState>,
    source: Option<String>,
    custom_url: Option<String>,
) -> AppResult<UpdateCheckResult> {
    require_main(&caller)?;
    let prefs = state.storage.get_preferences()?;
    let effective_source = source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(prefs.update_source.as_str());
    let effective_custom = custom_url
        .as_deref()
        .map(str::trim)
        .unwrap_or(prefs.update_custom_url.as_str());
    state
        .updater
        .check_update(effective_source, effective_custom)
        .await
}

#[tauri::command]
pub async fn update_download_and_install(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<UpdateProgressEvent> {
    require_main(&caller)?;
    state.updater.download_and_install(&app).await
}

#[tauri::command]
pub fn update_cancel(caller: Webview, state: State<'_, AppCoreState>) -> AppResult<()> {
    require_main(&caller)?;
    state.updater.cancel_download();
    Ok(())
}

#[tauri::command]
pub fn update_open_downloaded(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    reveal_folder: Option<bool>,
) -> AppResult<()> {
    require_main(&caller)?;
    state
        .updater
        .open_downloaded(&app, reveal_folder.unwrap_or(false))
}

#[tauri::command]
pub async fn update_restart_app(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<()> {
    require_main(&caller)?;
    if state.claim_shutdown() {
        let _ = tokio::time::timeout(Duration::from_secs(2), state.shutdown()).await;
    }
    app.restart();
}
