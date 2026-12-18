use super::{require_main, AppCoreState};
use crate::error::AppResult;
use crate::terminal::{TerminalScrollback, TerminalSessionInfo};
use tauri::{State, Webview};

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn terminal_open(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    cols: u32,
    rows: u32,
    cwd: Option<String>,
    pane_id: Option<String>,
    init_cmd: Option<String>,
) -> AppResult<TerminalSessionInfo> {
    require_main(&caller)?;
    state
        .terminal
        .open_session(
            &device_id,
            cols,
            rows,
            cwd.as_deref(),
            pane_id.as_deref(),
            init_cmd.as_deref(),
        )
        .await
}

#[tauri::command]
pub fn terminal_write(
    caller: Webview,
    state: State<'_, AppCoreState>,
    session_id: String,
    data: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.terminal.write(&session_id, data.as_bytes())
}

#[tauri::command]
pub fn terminal_broadcast(
    caller: Webview,
    state: State<'_, AppCoreState>,
    session_ids: Vec<String>,
    data: String,
) -> AppResult<usize> {
    require_main(&caller)?;
    Ok(state.terminal.broadcast(&session_ids, data.as_bytes()))
}

#[tauri::command]
pub fn terminal_resize(
    caller: Webview,
    state: State<'_, AppCoreState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> AppResult<()> {
    require_main(&caller)?;
    state.terminal.resize(&session_id, cols, rows)
}

#[tauri::command]
pub async fn terminal_scrollback(
    caller: Webview,
    state: State<'_, AppCoreState>,
    session_id: Option<String>,
    pane_id: Option<String>,
) -> AppResult<TerminalScrollback> {
    require_main(&caller)?;
    state
        .terminal
        .get_scrollback(session_id.as_deref(), pane_id.as_deref())
}

#[tauri::command]
pub fn terminal_clear_scrollback(
    caller: Webview,
    state: State<'_, AppCoreState>,
    pane_id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state.terminal.clear_scrollback(&pane_id);
    Ok(())
}

#[tauri::command]
pub async fn terminal_close(
    caller: Webview,
    state: State<'_, AppCoreState>,
    session_id: Option<String>,
    pane_id: Option<String>,
    discard_scrollback: Option<bool>,
) -> AppResult<()> {
    require_main(&caller)?;
    state
        .terminal
        .close_session(
            session_id.as_deref(),
            pane_id.as_deref(),
            discard_scrollback.unwrap_or(false),
        )
        .await;
    Ok(())
}
