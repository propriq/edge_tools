use super::{require_main, AppCoreState};
use crate::error::AppResult;
use crate::logs::{LogEarlierChunk, LogSnapshot, LogTreeResponse};
use tauri::{State, Webview};

#[tauri::command]
pub async fn logs_list_dates(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    override_root: Option<String>,
) -> AppResult<LogTreeResponse> {
    require_main(&caller)?;
    state
        .logs
        .list_log_dates(&device_id, override_root.as_deref())
        .await
}

#[tauri::command]
pub async fn logs_read_tail(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    path: String,
    tail_bytes: Option<u64>,
) -> AppResult<LogSnapshot> {
    require_main(&caller)?;
    state.logs.read_log_tail(&device_id, &path, tail_bytes).await
}

#[tauri::command]
pub async fn logs_read_before(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    path: String,
    before_offset: u64,
    chunk_bytes: Option<u64>,
) -> AppResult<LogEarlierChunk> {
    require_main(&caller)?;
    state
        .logs
        .read_log_before(&device_id, &path, before_offset, chunk_bytes)
        .await
}

#[tauri::command]
pub async fn logs_start_stream(
    caller: Webview,
    state: State<'_, AppCoreState>,
    stream_id: String,
    device_id: String,
    path: String,
    initial_offset: u64,
) -> AppResult<()> {
    require_main(&caller)?;
    state
        .logs
        .start_stream(stream_id, device_id, path, initial_offset);
    Ok(())
}

#[tauri::command]
pub async fn logs_stop_stream(
    caller: Webview,
    state: State<'_, AppCoreState>,
    stream_id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.logs.stop_stream(&stream_id);
    Ok(())
}

#[tauri::command]
pub async fn logs_download_file(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    remote_path: String,
    local_dest: String,
) -> AppResult<u64> {
    require_main(&caller)?;
    state
        .logs
        .download_log_file(&device_id, &remote_path, std::path::Path::new(&local_dest))
        .await
}

#[tauri::command]
pub async fn logs_download_day_zip(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    remote_paths: Vec<String>,
    local_zip_dest: String,
) -> AppResult<u64> {
    require_main(&caller)?;
    state
        .logs
        .download_day_zip(
            &device_id,
            &remote_paths,
            std::path::Path::new(&local_zip_dest),
        )
        .await
}
