use super::{require_main, AppCoreState};
use crate::error::AppResult;
use crate::storage::{
    CreateDeviceInput, DeviceGroup, DeviceOrderItem, DeviceRecord, UpdateDeviceInput,
    UpsertRouteInput,
};
use std::collections::{HashSet, VecDeque};
use tauri::{AppHandle, Emitter, State, Webview};

fn notify_mqtt_devices_updated(app: &AppHandle) {
    let _ = app.emit_to("mqtt", "mqtt:devices-updated", ());
}

/// Collect all downstream devices routed through `root_id` (via `host_device_id` or `jump_device_id`).
fn collect_downstream_device_ids(state: &AppCoreState, root_id: &str) -> Vec<String> {
    let Ok(devices) = state.storage.list_devices() else {
        return Vec::new();
    };
    let mut visited = HashSet::new();
    visited.insert(root_id.to_string());
    let mut queue = VecDeque::new();
    queue.push_back(root_id.to_string());
    let mut result = Vec::new();

    while let Some(curr) = queue.pop_front() {
        for d in &devices {
            let depends = d.host_device_id.as_deref() == Some(curr.as_str())
                || d.jump_device_id.as_deref() == Some(curr.as_str());
            if depends && visited.insert(d.id.clone()) {
                result.push(d.id.clone());
                queue.push_back(d.id.clone());
            }
        }
    }
    result
}

async fn invalidate_downstream(state: &AppCoreState, root_id: &str) {
    for dep_id in collect_downstream_device_ids(state, root_id) {
        let _ = state.runtime.invalidate_and_reconnect(&dep_id).await;
    }
}

#[tauri::command]
pub async fn group_list(
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<Vec<DeviceGroup>> {
    require_main(&caller)?;
    state.storage.list_groups()
}

#[tauri::command]
pub async fn group_create(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    name: String,
) -> AppResult<DeviceGroup> {
    require_main(&caller)?;
    let res = state.storage.create_group(&name)?;
    notify_mqtt_devices_updated(&app);
    Ok(res)
}

#[tauri::command]
pub async fn group_rename(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
    name: String,
) -> AppResult<DeviceGroup> {
    require_main(&caller)?;
    let res = state.storage.rename_group(&id, &name)?;
    notify_mqtt_devices_updated(&app);
    Ok(res)
}

#[tauri::command]
pub async fn group_delete(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
) -> AppResult<usize> {
    require_main(&caller)?;
    let res = state.storage.delete_group(&id)?;
    notify_mqtt_devices_updated(&app);
    Ok(res)
}

#[tauri::command]
pub async fn device_list(
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<Vec<DeviceRecord>> {
    require_main(&caller)?;
    state.storage.list_devices()
}

#[tauri::command]
pub async fn device_create(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    input: CreateDeviceInput,
) -> AppResult<DeviceRecord> {
    require_main(&caller)?;
    let res = state.storage.create_device(input)?;
    notify_mqtt_devices_updated(&app);
    Ok(res)
}

#[tauri::command]
pub async fn device_update(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
    input: UpdateDeviceInput,
    reconnect_if_changed: Option<bool>,
) -> AppResult<DeviceRecord> {
    require_main(&caller)?;
    let conn_changed = input.host.is_some()
        || input.port.is_some()
        || input.username.is_some()
        || input.auth_type.is_some()
        || input.password.is_some()
        || input.passphrase.is_some()
        || input.clear_secret.is_some()
        || input.key_path.is_some()
        || input.jump_device_id.is_some()
        || input.host_device_id.is_some();

    let updated = state.storage.update_device(&id, input)?;
    if conn_changed && reconnect_if_changed.unwrap_or(true) {
        let _ = state.runtime.invalidate_and_reconnect(&id).await;
        invalidate_downstream(&state, &id).await;
    }
    notify_mqtt_devices_updated(&app);
    Ok(updated)
}

#[tauri::command]
pub async fn device_delete(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
) -> AppResult<()> {
    require_main(&caller)?;
    let downstream = collect_downstream_device_ids(&state, &id);
    state.logs.stop_streams_for_device(&id);
    let _ = state.mqtt.disconnect(&id).await;
    state.runtime.disconnect_device(&id).await;
    for dep_id in downstream {
        state.runtime.disconnect_device(&dep_id).await;
    }
    let res = state.storage.delete_device(&id);
    notify_mqtt_devices_updated(&app);
    res
}

#[tauri::command]
pub async fn device_reorder(
    caller: Webview,
    state: State<'_, AppCoreState>,
    items: Vec<DeviceOrderItem>,
) -> AppResult<Vec<DeviceRecord>> {
    require_main(&caller)?;
    state.storage.reorder_devices(&items)
}

#[tauri::command]
pub async fn device_upsert_route(
    caller: Webview,
    state: State<'_, AppCoreState>,
    input: UpsertRouteInput,
) -> AppResult<DeviceRecord> {
    require_main(&caller)?;
    let dev_id = input.device_id.clone();
    let active = input.is_active.unwrap_or(false);
    let updated = state.storage.upsert_route(input)?;
    if active {
        let _ = state.runtime.invalidate_and_reconnect(&dev_id).await;
        invalidate_downstream(&state, &dev_id).await;
    }
    Ok(updated)
}

#[tauri::command]
pub async fn device_activate_route(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    route_id: String,
) -> AppResult<DeviceRecord> {
    require_main(&caller)?;
    let updated = state.storage.activate_route(&device_id, &route_id)?;
    let _ = state.runtime.invalidate_and_reconnect(&device_id).await;
    invalidate_downstream(&state, &device_id).await;
    Ok(updated)
}

#[tauri::command]
pub async fn device_delete_route(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    route_id: String,
) -> AppResult<DeviceRecord> {
    require_main(&caller)?;
    let (updated, switched_active) = state.storage.delete_route(&device_id, &route_id)?;
    if switched_active {
        let _ = state.runtime.invalidate_and_reconnect(&device_id).await;
        invalidate_downstream(&state, &device_id).await;
    }
    Ok(updated)
}
