use super::{require_main, AppCoreState};
use crate::error::{AppError, AppResult};
use crate::files::{
    DirListing, DirSizeInfo, FileEndpoint, FileFingerprint, FileSha256Info, FileStatInfo,
    TextFileContent, TransferJob,
};
use serde::Deserialize;
use tauri::{AppHandle, State, Webview};
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
pub async fn files_list_dir(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<DirListing> {
    require_main(&caller)?;
    state.files.list_dir(&endpoint, &path).await
}

#[tauri::command]
pub async fn files_read_text(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<TextFileContent> {
    require_main(&caller)?;
    state.files.read_text(&endpoint, &path).await
}

#[tauri::command]
pub async fn files_save_text(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
    content: String,
    use_sudo: Option<bool>,
    sudo_password: Option<String>,
) -> AppResult<TextFileContent> {
    require_main(&caller)?;
    state
        .files
        .save_text(
            &endpoint,
            &path,
            &content,
            use_sudo.unwrap_or(false),
            sudo_password.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn files_create_file(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.files.create_file(&endpoint, &path).await
}

#[tauri::command]
pub async fn files_duplicate(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<String> {
    require_main(&caller)?;
    state.files.duplicate_path(&endpoint, &path).await
}

#[tauri::command]
pub async fn files_reveal_local(
    app: AppHandle,
    caller: Webview,
    path: String,
) -> AppResult<()> {
    require_main(&caller)?;
    let resolved = crate::files::service::resolve_local(&path);
    if !resolved.exists() {
        return Err(AppError::NotFound(format!(
            "本机路径不存在: {}",
            resolved.to_string_lossy()
        )));
    }
    app.opener()
        .reveal_item_in_dir(&resolved)
        .map_err(|e| AppError::Io(format!("无法在系统文件管理器中显示: {e}")))
}

#[tauri::command]
pub async fn files_stat(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<FileStatInfo> {
    require_main(&caller)?;
    state.files.stat_path(&endpoint, &path).await
}

#[tauri::command]
pub async fn files_chmod(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
    mode: u32,
    recursive: Option<bool>,
) -> AppResult<u32> {
    require_main(&caller)?;
    state
        .files
        .chmod_path(&endpoint, &path, mode, recursive.unwrap_or(false))
        .await
}

#[tauri::command]
pub async fn files_dir_size(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<DirSizeInfo> {
    require_main(&caller)?;
    state.files.dir_size(&endpoint, &path).await
}

#[tauri::command]
pub async fn files_sha256(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<FileSha256Info> {
    require_main(&caller)?;
    state.files.sha256_file(&endpoint, &path).await
}

#[tauri::command]
pub async fn files_copy_or_move(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    src_paths: Vec<String>,
    dst_dir: String,
    is_move: bool,
    overwrite: Option<bool>,
) -> AppResult<Vec<String>> {
    require_main(&caller)?;
    state
        .files
        .copy_or_move_same_endpoint(
            &endpoint,
            &src_paths,
            &dst_dir,
            is_move,
            overwrite.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn files_compress(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    paths: Vec<String>,
    archive_name: String,
    format: String,
) -> AppResult<String> {
    require_main(&caller)?;
    state
        .files
        .compress_paths(&endpoint, &paths, &archive_name, &format)
        .await
}

#[tauri::command]
pub async fn files_mkdir(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    path: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.files.mkdir(&endpoint, &path).await
}

#[tauri::command]
pub async fn files_rename(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    old_path: String,
    new_path: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.files.rename(&endpoint, &old_path, &new_path).await
}

#[tauri::command]
pub async fn files_delete(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    paths: Vec<String>,
) -> AppResult<usize> {
    require_main(&caller)?;
    state.files.delete_paths(&endpoint, &paths).await
}

#[tauri::command]
pub async fn files_fingerprint(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    paths: Vec<String>,
) -> AppResult<Vec<FileFingerprint>> {
    require_main(&caller)?;
    state.files.fingerprint_files(&endpoint, &paths).await
}

#[tauri::command]
pub async fn files_extract(
    caller: Webview,
    state: State<'_, AppCoreState>,
    endpoint: FileEndpoint,
    archive_path: String,
    target_dir: Option<String>,
    endpoint_label: Option<String>,
) -> AppResult<TransferJob> {
    require_main(&caller)?;
    let label = endpoint_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| match &endpoint {
            FileEndpoint::Local => "本机".into(),
            FileEndpoint::Device { device_id } => state
                .storage
                .get_device(device_id)
                .ok()
                .map(|d| d.name)
                .unwrap_or_else(|| "远端设备".into()),
        });
    state
        .transfers
        .start_extract(endpoint, archive_path, target_dir, label)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartTransferRequest {
    pub src: FileEndpoint,
    pub src_paths: Vec<String>,
    pub dst: FileEndpoint,
    pub dst_dir: String,
    pub src_label: String,
    pub dst_label: String,
}

#[tauri::command]
pub async fn transfer_start(
    caller: Webview,
    state: State<'_, AppCoreState>,
    req: StartTransferRequest,
) -> AppResult<Vec<TransferJob>> {
    require_main(&caller)?;
    Ok(state.transfers.start_transfer_batch(
        req.src,
        req.src_paths,
        req.dst,
        req.dst_dir,
        req.src_label,
        req.dst_label,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BroadcastTarget {
    pub device_id: String,
    pub device_name: String,
    pub dst_dir: String,
}

#[tauri::command]
pub async fn transfer_broadcast(
    caller: Webview,
    state: State<'_, AppCoreState>,
    src: FileEndpoint,
    src_paths: Vec<String>,
    targets: Vec<BroadcastTarget>,
    src_label: String,
) -> AppResult<Vec<TransferJob>> {
    require_main(&caller)?;
    let mapped = targets
        .into_iter()
        .map(|t| (t.device_id, t.device_name, t.dst_dir))
        .collect();
    Ok(state
        .transfers
        .broadcast_files(src, src_paths, mapped, src_label))
}

#[tauri::command]
pub async fn transfer_cancel(
    caller: Webview,
    state: State<'_, AppCoreState>,
    job_id: String,
) -> AppResult<bool> {
    require_main(&caller)?;
    Ok(state.transfers.cancel_job(&job_id))
}

#[tauri::command]
pub async fn transfer_dismiss(
    caller: Webview,
    state: State<'_, AppCoreState>,
    job_id: String,
) -> AppResult<bool> {
    require_main(&caller)?;
    Ok(state.transfers.dismiss_job(&job_id))
}

#[tauri::command]
pub async fn transfer_clear_finished(
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<()> {
    require_main(&caller)?;
    state.transfers.clear_finished();
    Ok(())
}
