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

fn has_connection_fields_changed(
    before: Option<&DeviceRecord>,
    after: &DeviceRecord,
    secret_changed: bool,
) -> bool {
    if secret_changed {
        return true;
    }
    let Some(prev) = before else {
        return true;
    };
    prev.kind != after.kind
        || prev.host != after.host
        || prev.port != after.port
        || prev.username != after.username
        || prev.auth_type != after.auth_type
        || prev.key_path != after.key_path
        || prev.jump_device_id != after.jump_device_id
        || prev.host_device_id != after.host_device_id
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
    let before = state.storage.get_device(&id).ok();
    let secret_changed = input.password.as_deref().is_some_and(|s| !s.is_empty())
        || input.passphrase.as_deref().is_some_and(|s| !s.is_empty())
        || input.clear_secret.unwrap_or(false);

    let updated = state.storage.update_device(&id, input)?;
    let conn_changed = has_connection_fields_changed(before.as_ref(), &updated, secret_changed);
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
    state.mqtt.purge_device(&id).await;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_device() -> DeviceRecord {
        DeviceRecord {
            id: "dev-1".into(),
            name: "Robot-01".into(),
            short_code: "R1".into(),
            kind: "edge".into(),
            group_id: "ungrouped".into(),
            favorite: false,
            host: "192.168.10.21".into(),
            port: 22,
            username: "erc".into(),
            auth_type: "password".into(),
            key_path: String::new(),
            jump_device_id: None,
            is_jump_host: false,
            host_device_id: None,
            board_role: String::new(),
            log_root: "~/workspace/logs".into(),
            default_dir: "~/workspace".into(),
            term_init_cmd: String::new(),
            term_auto_cd_default: false,
            term_reinit_on_reconnect: true,
            web_port: None,
            notes: String::new(),
            sort_order: 0,
            has_secret: true,
            routes: Vec::new(),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn non_connection_edits_do_not_trigger_reconnect() {
        let before = sample_device();
        let mut after = before.clone();
        after.name = "Robot-01 Renamed".into();
        after.term_init_cmd = "source /opt/ros/humble/setup.bash".into();
        after.term_auto_cd_default = true;
        after.term_reinit_on_reconnect = false;
        after.default_dir = "/opt/robot".into();
        after.log_root = "/var/log/robot".into();
        after.web_port = Some(8080);
        after.notes = "updated notes".into();
        assert!(!has_connection_fields_changed(Some(&before), &after, false));
    }

    #[test]
    fn connection_or_secret_edits_trigger_reconnect() {
        let before = sample_device();

        let mut host_changed = before.clone();
        host_changed.host = "192.168.10.99".into();
        assert!(has_connection_fields_changed(Some(&before), &host_changed, false));

        let mut jump_changed = before.clone();
        jump_changed.jump_device_id = Some("jump-1".into());
        assert!(has_connection_fields_changed(Some(&before), &jump_changed, false));

        assert!(has_connection_fields_changed(Some(&before), &before, true));
    }
}
