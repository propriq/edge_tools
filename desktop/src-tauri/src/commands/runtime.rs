use super::{require_main, AppCoreState};
use crate::error::AppResult;
use crate::runtime::{DeviceRuntimeSnapshot, LeaseKind, RuntimePoolStats};
use tauri::{AppHandle, Emitter, State, Webview};

#[tauri::command]
pub async fn runtime_focus_device(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
) -> AppResult<DeviceRuntimeSnapshot> {
    require_main(&caller)?;
    {
        let mut guard = state.main_device_id.lock().unwrap();
        if guard.as_deref() != Some(device_id.as_str()) {
            *guard = Some(device_id.clone());
            let _ = app.emit_to("mqtt", "mqtt:main-device-changed", device_id.clone());
        }
    }
    state.runtime.focus_device(&device_id).await
}

#[tauri::command]
pub async fn runtime_retry_device(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
) -> AppResult<DeviceRuntimeSnapshot> {
    require_main(&caller)?;
    state.runtime.connect_or_retry_now(&device_id).await
}

#[tauri::command]
pub async fn runtime_disconnect_device(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
) -> AppResult<DeviceRuntimeSnapshot> {
    require_main(&caller)?;
    state.logs.stop_streams_for_device(&device_id);
    Ok(state.runtime.disconnect_device(&device_id).await)
}

#[tauri::command]
pub async fn runtime_acquire_compare_lease(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    pane_id: String,
) -> AppResult<DeviceRuntimeSnapshot> {
    require_main(&caller)?;
    state
        .runtime
        .acquire_lease(&device_id, LeaseKind::ComparePane(pane_id))
        .await
}

#[tauri::command]
pub async fn runtime_release_compare_lease(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    pane_id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    state
        .runtime
        .release_lease(&device_id, &LeaseKind::ComparePane(pane_id))
        .await;
    Ok(())
}

#[tauri::command]
pub async fn runtime_pool_stats(
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<RuntimePoolStats> {
    require_main(&caller)?;
    Ok(state.runtime.pool_stats())
}
