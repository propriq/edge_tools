use super::{is_software_renderer, require_trusted_window, AppCoreState};
use crate::error::{AppError, AppResult};
use crate::mqtt::transport::{MqttBrokerTestInput, MqttBrokerTestResult};
use crate::mqtt::{
    MqttBufferPolicy, MqttDeviceSummary, MqttExportResult, MqttMessagesPage,
    MqttPeriodicDeviceState, MqttPeriodicStartInput, MqttSubtopicTarget,
};
use crate::storage::{
    AppPreferences, DeviceGroup, DeviceMqttProfile, DeviceRecord, MqttBrokerRecord,
    MqttSubscriptionRecord, UpsertMqttBrokerInput, UpsertMqttSubscriptionInput,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, Webview, WebviewUrl, WebviewWindowBuilder};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttBootstrapPayload {
    pub devices: Vec<DeviceRecord>,
    pub groups: Vec<DeviceGroup>,
    pub preferences: AppPreferences,
    pub brokers: Vec<MqttBrokerRecord>,
    pub active_device_ids: Vec<String>,
    pub summaries: Vec<MqttDeviceSummary>,
    pub main_device_id: Option<String>,
    pub software_renderer: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttDeviceStatePayload {
    pub profile: DeviceMqttProfile,
    pub subscriptions: Vec<MqttSubscriptionRecord>,
    pub summary: MqttDeviceSummary,
    pub periodic_state: MqttPeriodicDeviceState,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttFocusEvent {
    pub device_id: Option<String>,
    pub prefill_topic: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttSubUpsertResult {
    pub subscription: MqttSubscriptionRecord,
    pub summary: MqttDeviceSummary,
}

#[tauri::command]
pub async fn mqtt_open_window(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: Option<String>,
    prefill_topic: Option<String>,
) -> AppResult<()> {
    require_trusted_window(&caller)?;

    if let Some(existing) = app.get_webview_window("mqtt") {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        let _ = app.emit_to(
            "mqtt",
            "mqtt:focus-device",
            MqttFocusEvent {
                device_id,
                prefill_topic,
            },
        );
        return Ok(());
    }

    let mut qs = vec!["view=mqtt".to_string()];
    if let Some(did) = device_id.as_deref().filter(|s| !s.trim().is_empty()) {
        qs.push(format!("deviceId={}", encode_query_component(did)));
    }
    if let Some(topic) = prefill_topic.as_deref().filter(|s| !s.trim().is_empty()) {
        qs.push(format!("prefillTopic={}", encode_query_component(topic)));
    }
    let rel_url = format!("index.html?{}", qs.join("&"));

    let win = WebviewWindowBuilder::new(&app, "mqtt", WebviewUrl::App(rel_url.into()))
        .title("Edge Tools · MQTT 调试台")
        .inner_size(1280.0, 840.0)
        .min_inner_size(860.0, 560.0)
        .center()
        .build()
        .map_err(|e| AppError::Internal(format!("创建 MQTT 独立窗口失败: {e}")))?;

    let mqtt_svc = state.mqtt.clone();
    let shutdown = state.shutdown.clone();
    let app_handle = app.clone();
    let win_handle = win.clone();
    win.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            // Keep connected MQTT devices receiving in background ONLY while the main window
            // is still open and the application is not shutting down.
            let main_alive = app_handle.get_webview_window("main").is_some();
            if main_alive
                && !shutdown.is_cancelled()
                && !mqtt_svc.list_active_device_ids().is_empty()
            {
                api.prevent_close();
                let _ = win_handle.hide();
            }
        }
    });

    Ok(())
}

fn encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 2);
    for b in raw.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                use std::fmt::Write;
                let _ = write!(&mut out, "%{b:02X}");
            }
        }
    }
    out
}

#[tauri::command]
pub async fn mqtt_bootstrap(
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<MqttBootstrapPayload> {
    require_trusted_window(&caller)?;
    let devices = state.storage.list_devices()?;
    let groups = state.storage.list_groups()?;
    let preferences = state.storage.get_preferences()?;
    let brokers = state.storage.list_mqtt_brokers()?;
    let active_device_ids = state.mqtt.list_active_device_ids();
    let summaries = state.mqtt.list_summaries();
    let main_device_id = state.main_device_id.lock().unwrap().clone();
    Ok(MqttBootstrapPayload {
        devices,
        groups,
        preferences,
        brokers,
        active_device_ids,
        summaries,
        main_device_id,
        software_renderer: is_software_renderer(),
    })
}

#[tauri::command]
pub async fn mqtt_device_state(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
) -> AppResult<MqttDeviceStatePayload> {
    require_trusted_window(&caller)?;
    state.mqtt.set_focused_device(Some(&device_id));
    let profile = state.storage.get_device_mqtt_profile(&device_id)?;
    let subscriptions = state.storage.list_device_mqtt_subscriptions(&device_id)?;
    let summary = state.mqtt.get_summary(&device_id)?;
    let periodic_state = state.mqtt.list_periodic_tasks(&device_id);
    Ok(MqttDeviceStatePayload {
        profile,
        subscriptions,
        summary,
        periodic_state,
    })
}

#[tauri::command]
pub async fn mqtt_broker_upsert(
    caller: Webview,
    state: State<'_, AppCoreState>,
    input: UpsertMqttBrokerInput,
) -> AppResult<MqttBrokerRecord> {
    require_trusted_window(&caller)?;
    state.storage.upsert_mqtt_broker(input)
}

#[tauri::command]
pub async fn mqtt_broker_set_default(
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
) -> AppResult<Vec<MqttBrokerRecord>> {
    require_trusted_window(&caller)?;
    state.storage.set_default_mqtt_broker(&id)
}

#[tauri::command]
pub async fn mqtt_broker_delete(
    caller: Webview,
    state: State<'_, AppCoreState>,
    id: String,
) -> AppResult<()> {
    require_trusted_window(&caller)?;
    state.mqtt.disconnect_by_broker(&id).await;
    state.storage.delete_mqtt_broker(&id)
}

#[tauri::command]
pub async fn mqtt_test_broker(
    caller: Webview,
    state: State<'_, AppCoreState>,
    input: MqttBrokerTestInput,
) -> AppResult<MqttBrokerTestResult> {
    require_trusted_window(&caller)?;
    Ok(state.mqtt.test_broker(input).await)
}

#[tauri::command]
pub async fn mqtt_profile_save(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    broker_id: Option<String>,
    client_id: Option<String>,
) -> AppResult<DeviceMqttProfile> {
    require_trusted_window(&caller)?;
    state
        .storage
        .save_device_mqtt_profile(&device_id, broker_id, client_id)
}

#[tauri::command]
pub async fn mqtt_sub_upsert(
    caller: Webview,
    state: State<'_, AppCoreState>,
    input: UpsertMqttSubscriptionInput,
) -> AppResult<MqttSubUpsertResult> {
    require_trusted_window(&caller)?;
    let device_id = input.device_id.clone();
    let subscription = state.storage.upsert_mqtt_subscription(input)?;
    let summary = state.mqtt.sync_subscriptions(&device_id).await?;
    Ok(MqttSubUpsertResult {
        subscription,
        summary,
    })
}

#[tauri::command]
pub async fn mqtt_sub_delete(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    sub_id: String,
) -> AppResult<MqttDeviceSummary> {
    require_trusted_window(&caller)?;
    state.storage.delete_mqtt_subscription(&device_id, &sub_id)?;
    state.mqtt.sync_subscriptions(&device_id).await
}

#[tauri::command]
pub async fn mqtt_connect(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    broker_id: Option<String>,
) -> AppResult<MqttDeviceSummary> {
    require_trusted_window(&caller)?;
    state.mqtt.connect(&device_id, broker_id).await
}

#[tauri::command]
pub async fn mqtt_disconnect(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
) -> AppResult<MqttDeviceSummary> {
    require_trusted_window(&caller)?;
    state.mqtt.disconnect(&device_id).await
}

#[tauri::command]
pub async fn mqtt_disconnect_all(
    app: AppHandle,
    caller: Webview,
    state: State<'_, AppCoreState>,
) -> AppResult<()> {
    require_trusted_window(&caller)?;
    state.mqtt.disconnect_all().await;
    // If the standalone MQTT window was kept hidden for background capture, release it now.
    if let Some(win) = app.get_webview_window("mqtt") {
        if !win.is_visible().unwrap_or(true) {
            let _ = win.close();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn mqtt_get_message_payload(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    seq: u64,
) -> AppResult<Option<String>> {
    require_trusted_window(&caller)?;
    state.mqtt.get_message_payload(&device_id, seq)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mqtt_get_messages(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    group_id: String,
    subtopic: Option<String>,
    muted_subtopics: Option<Vec<String>>,
    after_seq: Option<u64>,
    limit: Option<usize>,
) -> AppResult<MqttMessagesPage> {
    require_trusted_window(&caller)?;
    state.mqtt.get_messages(
        &device_id,
        &group_id,
        subtopic.as_deref(),
        muted_subtopics.unwrap_or_default(),
        after_seq.unwrap_or(0),
        limit.unwrap_or(300),
    )
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mqtt_get_stream_messages(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    group_ids: Vec<String>,
    subtopic: Option<String>,
    muted_keys: Option<Vec<String>>,
    after_seq: Option<u64>,
    limit: Option<usize>,
) -> AppResult<MqttMessagesPage> {
    require_trusted_window(&caller)?;
    state.mqtt.get_stream_messages(
        &device_id,
        group_ids,
        subtopic.as_deref(),
        muted_keys.unwrap_or_default(),
        after_seq.unwrap_or(0),
        limit.unwrap_or(400),
    )
}

#[tauri::command]
pub async fn mqtt_clear_messages(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    group_id: Option<String>,
    subtopic: Option<String>,
) -> AppResult<MqttDeviceSummary> {
    require_trusted_window(&caller)?;
    state
        .mqtt
        .clear_messages(&device_id, group_id.as_deref(), subtopic.as_deref())
}

#[tauri::command]
pub async fn mqtt_clear_subtopics(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    targets: Vec<MqttSubtopicTarget>,
) -> AppResult<MqttDeviceSummary> {
    require_trusted_window(&caller)?;
    state.mqtt.clear_subtopics(&device_id, targets)
}

#[tauri::command]
pub async fn mqtt_update_buffer_policy(
    caller: Webview,
    state: State<'_, AppCoreState>,
    policy: MqttBufferPolicy,
) -> AppResult<MqttBufferPolicy> {
    require_trusted_window(&caller)?;
    Ok(state.mqtt.update_buffer_policy(policy))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mqtt_export_messages(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    device_name: Option<String>,
    group_ids: Option<Vec<String>>,
    subtopic: Option<String>,
    targets: Option<Vec<MqttSubtopicTarget>>,
    format: Option<String>,
    dest_path: String,
) -> AppResult<MqttExportResult> {
    require_trusted_window(&caller)?;
    state.mqtt.export_messages(
        &device_id,
        device_name.as_deref(),
        group_ids.unwrap_or_default(),
        subtopic.as_deref(),
        targets.unwrap_or_default(),
        format.as_deref().unwrap_or("jsonl"),
        &dest_path,
    )
}

#[tauri::command]
pub async fn mqtt_publish(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    topic: String,
    payload: String,
    qos: Option<u8>,
    retain: Option<bool>,
) -> AppResult<()> {
    require_trusted_window(&caller)?;
    state
        .mqtt
        .publish(
            &device_id,
            &topic,
            &payload,
            qos.unwrap_or(0),
            retain.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn mqtt_periodic_list(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
) -> AppResult<MqttPeriodicDeviceState> {
    require_trusted_window(&caller)?;
    Ok(state.mqtt.list_periodic_tasks(&device_id))
}

#[tauri::command]
pub async fn mqtt_periodic_start(
    caller: Webview,
    state: State<'_, AppCoreState>,
    input: MqttPeriodicStartInput,
) -> AppResult<MqttPeriodicDeviceState> {
    require_trusted_window(&caller)?;
    state.mqtt.start_periodic_task(input)
}

#[tauri::command]
pub async fn mqtt_periodic_toggle(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    task_id: String,
    running: bool,
) -> AppResult<MqttPeriodicDeviceState> {
    require_trusted_window(&caller)?;
    state.mqtt.toggle_periodic_task(&device_id, &task_id, running)
}

#[tauri::command]
pub async fn mqtt_periodic_delete(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
    task_id: String,
) -> AppResult<MqttPeriodicDeviceState> {
    require_trusted_window(&caller)?;
    state.mqtt.delete_periodic_task(&device_id, &task_id)
}

#[tauri::command]
pub async fn mqtt_periodic_stop_all(
    caller: Webview,
    state: State<'_, AppCoreState>,
    device_id: String,
) -> AppResult<MqttPeriodicDeviceState> {
    require_trusted_window(&caller)?;
    Ok(state.mqtt.stop_periodic_for_device(&device_id, None))
}
