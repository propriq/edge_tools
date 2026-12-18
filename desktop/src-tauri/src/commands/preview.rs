use super::{require_main, AppCoreState};
use crate::error::{AppError, AppResult};
use crate::files::{
    ArchiveListResult, FileEndpoint, PointCloudPrepareResult, PreviewInspectResult,
    PreviewOpenExternalResult, PreviewStreamStats,
};
use tauri::{AppHandle, State, Webview};
use tauri_plugin_opener::OpenerExt;

/// Lightweight Quick Look inspection (`stat` + <= 4 KiB header probe + local loopback stream URL).
#[tauri::command]
pub async fn preview_inspect(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<PreviewInspectResult> {
    require_main(&caller)?;
    state.preview.inspect(&endpoint, &path).await
}

/// Lists archive entries without extracting or downloading the full archive.
#[tauri::command]
pub async fn preview_list_archive(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<ArchiveListResult> {
    require_main(&caller)?;
    state.preview.list_archive(&endpoint, &path).await
}

/// Extracts a single archive member into the managed local preview cache (zero remote disk writes)
/// and returns a standard Quick Look inspect payload for seamless in-modal drill-down preview.
#[tauri::command]
pub async fn preview_inspect_archive_member(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    archive_path: String,
    member_path: String,
) -> AppResult<PreviewInspectResult> {
    require_main(&caller)?;
    state
        .preview
        .inspect_archive_member(&endpoint, &archive_path, &member_path)
        .await
}

/// Parses & decimates a point cloud (`.pcd` / `.ply` / `.xyz` / `.pts`) into a compact GPU-ready
/// `EPC1` binary served over the loopback preview server.
#[tauri::command]
pub async fn preview_prepare_pointcloud(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
    session_id: Option<String>,
) -> AppResult<PointCloudPrepareResult> {
    require_main(&caller)?;
    state
        .preview
        .prepare_pointcloud(&endpoint, &path, session_id.as_deref())
        .await
}

/// Immediately cancels any in-flight SFTP preview stream when switching or closing Quick Look.
#[tauri::command]
pub async fn preview_cancel(
    caller: Webview,
    state: State<'_, AppCoreState>,
    session_id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.preview.cancel_session(&session_id);
    Ok(())
}

/// Returns transparent transferred-byte telemetry for the current preview session.
#[tauri::command]
pub async fn preview_stats(
    caller: Webview,
    state: State<'_, AppCoreState>,
    session_id: String,
) -> AppResult<PreviewStreamStats> {
    require_main(&caller)?;
    Ok(state.preview.session_stats(&session_id))
}

/// Downloads a remote file (if not cached) to the managed LRU temp cache and opens it with the OS
/// default application across macOS / Windows / Linux without cluttering user directories.
#[tauri::command]
pub async fn preview_open_external(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<PreviewOpenExternalResult> {
    require_main(&caller)?;
    let prepared = state.preview.prepare_external_open(&endpoint, &path).await?;
    app.opener()
        .open_path(prepared.local_path.clone(), None::<String>)
        .map_err(|e| AppError::Io(format!("调用本机默认应用打开失败: {e}")))?;
    Ok(prepared)
}
