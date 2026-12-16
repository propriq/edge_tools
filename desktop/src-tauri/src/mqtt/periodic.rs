use super::MqttService;
use crate::error::{AppError, AppResult};
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::MissedTickBehavior;
use tokio_util::sync::CancellationToken;

pub const MIN_PERIODIC_INTERVAL_MS: u64 = 50;
pub const MAX_PERIODIC_INTERVAL_MS: u64 = 3_600_000;
pub const MAX_PERIODIC_TASKS_PER_DEVICE: usize = 16;
const TICK_FLUSH_DELAY_MS: u64 = 250;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttPeriodicStartInput {
    pub device_id: String,
    pub name: Option<String>,
    pub topic: String,
    pub payload: String,
    #[serde(default)]
    pub qos: u8,
    #[serde(default)]
    pub retain: bool,
    pub interval_ms: u64,
    /// `None` or `Some(0)` runs indefinitely until stopped or disconnected.
    pub max_count: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttPeriodicTaskSnapshot {
    pub id: String,
    pub device_id: String,
    pub name: String,
    pub topic: String,
    pub payload: String,
    pub qos: u8,
    pub retain: bool,
    pub interval_ms: u64,
    pub max_count: Option<u64>,
    pub sent_count: u64,
    pub running: bool,
    pub last_sent_ms: Option<i64>,
    pub last_error: Option<String>,
    pub created_at_ms: i64,
}

/// Full per-device snapshot returned by structural commands & `mqtt_device_state`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttPeriodicDeviceState {
    pub device_id: String,
    pub revision: u64,
    pub tasks: Vec<MqttPeriodicTaskSnapshot>,
}

/// Lightweight per-task runtime stats emitted on high-frequency ticks (no payload cloning).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttPeriodicTaskStats {
    pub id: String,
    pub sent_count: u64,
    pub running: bool,
    pub last_sent_ms: Option<i64>,
    pub last_error: Option<String>,
}

/// Event emitted to the MQTT window (`mqtt:periodic-tasks`), carrying a monotonic `revision`
/// so out-of-order IPC responses never overwrite newer task state.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MqttPeriodicDeviceEvent {
    #[serde(rename_all = "camelCase")]
    Full {
        device_id: String,
        revision: u64,
        tasks: Vec<MqttPeriodicTaskSnapshot>,
    },
    #[serde(rename_all = "camelCase")]
    Stats {
        device_id: String,
        revision: u64,
        stats: Vec<MqttPeriodicTaskStats>,
    },
}

struct PeriodicTaskEntry {
    id: String,
    device_id: String,
    name: String,
    topic: String,
    payload: String,
    qos: u8,
    retain: bool,
    interval_ms: u64,
    max_count: Option<u64>,
    sent_count: u64,
    running: bool,
    last_sent_ms: Option<i64>,
    last_error: Option<String>,
    created_at_ms: i64,
    run_gen: u64,
    bound_conn_gen: u64,
    cancel: Option<CancellationToken>,
    /// Serializes in-flight publish + `sent_count` commit across pause/resume generations
    /// so resuming immediately after pausing can never duplicate `seq` or overrun `max_count`.
    publish_gate: Arc<AsyncMutex<()>>,
}

impl PeriodicTaskEntry {
    fn snapshot(&self) -> MqttPeriodicTaskSnapshot {
        MqttPeriodicTaskSnapshot {
            id: self.id.clone(),
            device_id: self.device_id.clone(),
            name: self.name.clone(),
            topic: self.topic.clone(),
            payload: self.payload.clone(),
            qos: self.qos,
            retain: self.retain,
            interval_ms: self.interval_ms,
            max_count: self.max_count,
            sent_count: self.sent_count,
            running: self.running,
            last_sent_ms: self.last_sent_ms,
            last_error: self.last_error.clone(),
            created_at_ms: self.created_at_ms,
        }
    }

    fn stats(&self) -> MqttPeriodicTaskStats {
        MqttPeriodicTaskStats {
            id: self.id.clone(),
            sent_count: self.sent_count,
            running: self.running,
            last_sent_ms: self.last_sent_ms,
            last_error: self.last_error.clone(),
        }
    }
}

#[derive(Default)]
struct DevicePeriodicBucket {
    revision: u64,
    tasks: Vec<PeriodicTaskEntry>,
    dirty_stats: bool,
    flush_scheduled: bool,
}

impl DevicePeriodicBucket {
    fn bump_revision(&mut self) -> u64 {
        self.revision = self.revision.saturating_add(1);
        self.revision
    }

    fn full_state(&self, device_id: &str) -> MqttPeriodicDeviceState {
        MqttPeriodicDeviceState {
            device_id: device_id.to_string(),
            revision: self.revision,
            tasks: self.tasks.iter().map(PeriodicTaskEntry::snapshot).collect(),
        }
    }

    fn stats_event(&self, device_id: &str) -> MqttPeriodicDeviceEvent {
        MqttPeriodicDeviceEvent::Stats {
            device_id: device_id.to_string(),
            revision: self.revision,
            stats: self.tasks.iter().map(PeriodicTaskEntry::stats).collect(),
        }
    }
}

#[derive(Default)]
pub(super) struct PeriodicRegistry {
    by_device: HashMap<String, DevicePeriodicBucket>,
}

impl PeriodicRegistry {
    pub(super) fn state(&self, device_id: &str) -> MqttPeriodicDeviceState {
        self.by_device
            .get(device_id)
            .map(|b| b.full_state(device_id))
            .unwrap_or_else(|| MqttPeriodicDeviceState {
                device_id: device_id.to_string(),
                revision: 0,
                tasks: Vec::new(),
            })
    }

    pub(super) fn purge_device(&mut self, device_id: &str) {
        if let Some(mut bucket) = self.by_device.remove(device_id) {
            for entry in bucket.tasks.iter_mut() {
                if let Some(tok) = entry.cancel.take() {
                    tok.cancel();
                }
            }
        }
    }
}

/// Render lightweight dynamic placeholders in a publish payload right before sending.
/// Supported tokens: `{{ts_ms}}`, `{{ts}}`, `{{seq}}`, `{{uuid}}`, `{{iso}}`.
pub fn render_publish_template(template: &str, seq: u64) -> String {
    if !template.contains("{{") {
        return template.to_string();
    }
    let now = Utc::now();
    render_publish_template_at(template, seq, now, || uuid::Uuid::new_v4().to_string())
}

fn render_publish_template_at<F>(
    template: &str,
    seq: u64,
    now: chrono::DateTime<Utc>,
    mut gen_uuid: F,
) -> String
where
    F: FnMut() -> String,
{
    let mut out = String::with_capacity(template.len() + 32);
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("}}") else {
            out.push_str(&rest[start..]);
            return out;
        };
        if let Some(inner_open) = after_open[..end].find("{{") {
            let cut = start + 2 + inner_open;
            out.push_str(&rest[start..cut]);
            rest = &rest[cut..];
            continue;
        }
        let key = after_open[..end].trim();
        match key {
            "ts_ms" => out.push_str(&now.timestamp_millis().to_string()),
            "ts" => out.push_str(&now.timestamp().to_string()),
            "seq" => out.push_str(&seq.to_string()),
            "uuid" => out.push_str(&gen_uuid()),
            "iso" => out.push_str(&now.to_rfc3339_opts(SecondsFormat::Millis, true)),
            _ => {
                out.push_str(&rest[start..start + 2 + end + 2]);
            }
        }
        rest = &after_open[end + 2..];
    }
    out.push_str(rest);
    out
}

fn derive_task_name(name: Option<&str>, topic: &str) -> String {
    if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
        return n.chars().take(40).collect();
    }
    let last_seg = topic
        .split('/')
        .rev()
        .find(|s| !s.trim().is_empty())
        .unwrap_or("循环任务");
    last_seg.chars().take(40).collect()
}

pub(super) fn validate_publish_topic(topic: &str) -> AppResult<&str> {
    let clean = topic.trim();
    if clean.is_empty() {
        return Err(AppError::InvalidInput("发布 Topic 不能为空".into()));
    }
    if clean.contains('#') || clean.contains('+') {
        return Err(AppError::InvalidInput(
            "发布 Topic 不能包含通配符 # 或 +".into(),
        ));
    }
    Ok(clean)
}

impl MqttService {
    pub fn list_periodic_tasks(&self, device_id: &str) -> MqttPeriodicDeviceState {
        self.periodic.lock().unwrap().state(device_id)
    }

    pub fn start_periodic_task(
        &self,
        input: MqttPeriodicStartInput,
    ) -> AppResult<MqttPeriodicDeviceState> {
        let clean_topic = validate_publish_topic(&input.topic)?.to_string();
        if input.interval_ms < MIN_PERIODIC_INTERVAL_MS
            || input.interval_ms > MAX_PERIODIC_INTERVAL_MS
        {
            return Err(AppError::InvalidInput(format!(
                "发送间隔需在 {MIN_PERIODIC_INTERVAL_MS}ms ~ {MAX_PERIODIC_INTERVAL_MS}ms 之间"
            )));
        }

        // Bind the task to the exact active connection generation so a broker switch
        // or disconnect can never leak packets onto a newly connected broker.
        let active_conn = self.get_connected_handle(&input.device_id)?;
        let bound_conn_gen = active_conn.conn_gen;

        let qos = input.qos.min(2);
        let max_count = input.max_count.filter(|&n| n > 0);
        let name = derive_task_name(input.name.as_deref(), &clean_topic);
        let id = format!("mp-{}", uuid::Uuid::new_v4().simple());
        let created_at_ms = Utc::now().timestamp_millis();
        let cancel = CancellationToken::new();
        let publish_gate = Arc::new(AsyncMutex::new(()));

        let (state, run_gen) = {
            let mut reg = self.periodic.lock().unwrap();
            // Re-verify the connection is still the exact same live generation under lock
            if !self.is_conn_gen_live(&input.device_id, bound_conn_gen) {
                return Err(AppError::Offline(
                    "当前设备 MQTT 连接已变更或断开，请重试".into(),
                ));
            }
            let bucket = reg.by_device.entry(input.device_id.clone()).or_default();
            if bucket.tasks.len() >= MAX_PERIODIC_TASKS_PER_DEVICE {
                return Err(AppError::InvalidInput(format!(
                    "单个设备最多保留 {MAX_PERIODIC_TASKS_PER_DEVICE} 条循环任务，请先删除闲置任务"
                )));
            }
            bucket.tasks.insert(
                0,
                PeriodicTaskEntry {
                    id: id.clone(),
                    device_id: input.device_id.clone(),
                    name,
                    topic: clean_topic,
                    payload: input.payload,
                    qos,
                    retain: input.retain,
                    interval_ms: input.interval_ms,
                    max_count,
                    sent_count: 0,
                    running: true,
                    last_sent_ms: None,
                    last_error: None,
                    created_at_ms,
                    run_gen: 1,
                    bound_conn_gen,
                    cancel: Some(cancel.clone()),
                    publish_gate: Arc::clone(&publish_gate),
                },
            );
            bucket.bump_revision();
            bucket.dirty_stats = false;
            (bucket.full_state(&input.device_id), 1u64)
        };

        if self.sink.accepts_mqtt_events() {
            self.sink.emit_periodic_tasks(MqttPeriodicDeviceEvent::Full {
                device_id: state.device_id.clone(),
                revision: state.revision,
                tasks: state.tasks.clone(),
            });
        }
        self.spawn_periodic_runner(
            input.device_id,
            id,
            run_gen,
            bound_conn_gen,
            cancel,
            publish_gate,
        );
        Ok(state)
    }

    pub fn toggle_periodic_task(
        &self,
        device_id: &str,
        task_id: &str,
        running: bool,
    ) -> AppResult<MqttPeriodicDeviceState> {
        let bound_conn_gen = if running {
            Some(self.get_connected_handle(device_id)?.conn_gen)
        } else {
            None
        };

        let mut spawn_info: Option<(String, u64, u64, CancellationToken, Arc<AsyncMutex<()>>)> =
            None;
        let (state, stats_ev) = {
            let mut reg = self.periodic.lock().unwrap();
            if let Some(cgen) = bound_conn_gen {
                if !self.is_conn_gen_live(device_id, cgen) {
                    return Err(AppError::Offline(
                        "当前设备 MQTT 连接已变更或断开，请先重新连接".into(),
                    ));
                }
            }
            let bucket = reg
                .by_device
                .get_mut(device_id)
                .ok_or_else(|| AppError::NotFound("未找到对应的循环任务".into()))?;
            let entry = bucket
                .tasks
                .iter_mut()
                .find(|t| t.id == task_id)
                .ok_or_else(|| AppError::NotFound("未找到对应的循环任务".into()))?;

            if running {
                if !entry.running {
                    let cgen = bound_conn_gen.unwrap();
                    if entry.max_count.is_some_and(|m| entry.sent_count >= m) {
                        entry.sent_count = 0;
                    }
                    entry.running = true;
                    entry.last_error = None;
                    entry.bound_conn_gen = cgen;
                    entry.run_gen = entry.run_gen.saturating_add(1);
                    let cancel = CancellationToken::new();
                    entry.cancel = Some(cancel.clone());
                    spawn_info = Some((
                        entry.id.clone(),
                        entry.run_gen,
                        cgen,
                        cancel,
                        Arc::clone(&entry.publish_gate),
                    ));
                }
            } else if entry.running {
                entry.running = false;
                if let Some(tok) = entry.cancel.take() {
                    tok.cancel();
                }
            }
            bucket.bump_revision();
            bucket.dirty_stats = false;
            (bucket.full_state(device_id), bucket.stats_event(device_id))
        };

        if self.sink.accepts_mqtt_events() {
            self.sink.emit_periodic_tasks(stats_ev);
        }
        if let Some((tid, run_gen, cgen, cancel, gate)) = spawn_info {
            self.spawn_periodic_runner(device_id.to_string(), tid, run_gen, cgen, cancel, gate);
        }
        Ok(state)
    }

    pub fn delete_periodic_task(
        &self,
        device_id: &str,
        task_id: &str,
    ) -> AppResult<MqttPeriodicDeviceState> {
        let state = {
            let mut reg = self.periodic.lock().unwrap();
            let bucket = reg.by_device.entry(device_id.to_string()).or_default();
            if let Some(pos) = bucket.tasks.iter().position(|t| t.id == task_id) {
                let removed = bucket.tasks.remove(pos);
                if let Some(tok) = removed.cancel {
                    tok.cancel();
                }
                bucket.bump_revision();
                bucket.dirty_stats = false;
            }
            bucket.full_state(device_id)
        };

        if self.sink.accepts_mqtt_events() {
            self.sink.emit_periodic_tasks(MqttPeriodicDeviceEvent::Full {
                device_id: state.device_id.clone(),
                revision: state.revision,
                tasks: state.tasks.clone(),
            });
        }
        Ok(state)
    }

    pub fn stop_periodic_for_device(
        &self,
        device_id: &str,
        reason: Option<&str>,
    ) -> MqttPeriodicDeviceState {
        let (changed, state, stats_ev) = {
            let mut reg = self.periodic.lock().unwrap();
            let mut changed = false;
            let Some(bucket) = reg.by_device.get_mut(device_id) else {
                return MqttPeriodicDeviceState {
                    device_id: device_id.to_string(),
                    revision: 0,
                    tasks: Vec::new(),
                };
            };
            for entry in bucket.tasks.iter_mut() {
                if entry.running {
                    entry.running = false;
                    if let Some(r) = reason {
                        entry.last_error = Some(r.to_string());
                    }
                    if let Some(tok) = entry.cancel.take() {
                        tok.cancel();
                    }
                    changed = true;
                }
            }
            if changed {
                bucket.bump_revision();
                bucket.dirty_stats = false;
            }
            (
                changed,
                bucket.full_state(device_id),
                bucket.stats_event(device_id),
            )
        };

        if changed && self.sink.accepts_mqtt_events() {
            self.sink.emit_periodic_tasks(stats_ev);
        }
        state
    }

    pub fn stop_all_periodic_tasks(&self, reason: Option<&str>) {
        let device_ids: Vec<String> = self
            .periodic
            .lock()
            .unwrap()
            .by_device
            .keys()
            .cloned()
            .collect();
        for did in device_ids {
            self.stop_periodic_for_device(&did, reason);
        }
    }

    /// Schedule a trailing-edge lightweight stats flush (250ms) so high-frequency ticks
    /// coalesce without ever swallowing the first tick of a long-interval task.
    fn schedule_stats_flush(&self, device_id: String) {
        let svc = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(TICK_FLUSH_DELAY_MS)).await;
            let ev = {
                let mut reg = svc.periodic.lock().unwrap();
                let Some(bucket) = reg.by_device.get_mut(&device_id) else {
                    return;
                };
                bucket.flush_scheduled = false;
                if !bucket.dirty_stats {
                    return;
                }
                bucket.dirty_stats = false;
                if !svc.sink.accepts_mqtt_events() {
                    return;
                }
                bucket.stats_event(&device_id)
            };
            svc.sink.emit_periodic_tasks(ev);
        });
    }

    fn spawn_periodic_runner(
        &self,
        device_id: String,
        task_id: String,
        run_gen: u64,
        bound_conn_gen: u64,
        cancel: CancellationToken,
        publish_gate: Arc<AsyncMutex<()>>,
    ) {
        let svc = self.clone();
        tokio::spawn(async move {
            let interval_ms = {
                let reg = svc.periodic.lock().unwrap();
                reg.by_device
                    .get(&device_id)
                    .and_then(|b| b.tasks.iter().find(|t| t.id == task_id && t.run_gen == run_gen))
                    .map(|t| t.interval_ms)
            };
            let Some(interval_ms) = interval_ms else {
                return;
            };

            let mut ticker = tokio::time::interval(Duration::from_millis(interval_ms));
            ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);

            loop {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break,
                    _ = ticker.tick() => {}
                }

                // Serialize publish + sent_count commit with any previous generation so
                // pause -> immediate resume never duplicates `seq` or exceeds `max_count`.
                let _gate = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break,
                    g = publish_gate.lock() => g,
                };

                if cancel.is_cancelled() {
                    break;
                }

                let next_job = {
                    let mut reg = svc.periodic.lock().unwrap();
                    let mut job = None;
                    let mut finish_ev = None;
                    if let Some(bucket) = reg.by_device.get_mut(&device_id) {
                        if let Some(t) = bucket.tasks.iter_mut().find(|t| {
                            t.id == task_id
                                && t.run_gen == run_gen
                                && t.running
                                && t.bound_conn_gen == bound_conn_gen
                        }) {
                            let next_seq = t.sent_count.saturating_add(1);
                            if t.max_count.is_some_and(|m| next_seq > m) {
                                t.running = false;
                                t.cancel = None;
                                bucket.bump_revision();
                                bucket.dirty_stats = false;
                                if svc.sink.accepts_mqtt_events() {
                                    finish_ev = Some(bucket.stats_event(&device_id));
                                }
                            } else {
                                job = Some((
                                    t.topic.clone(),
                                    t.payload.clone(),
                                    t.qos,
                                    t.retain,
                                    next_seq,
                                    t.max_count,
                                ));
                            }
                        }
                    }
                    (job, finish_ev)
                };
                if let Some(ev) = next_job.1 {
                    svc.sink.emit_periodic_tasks(ev);
                }
                let Some((topic, payload_tpl, qos, retain, next_seq, max_count)) = next_job.0
                else {
                    break;
                };

                // Acquire the exact bound connection handle before publishing
                let conn = match svc.get_bound_connected_handle(&device_id, bound_conn_gen) {
                    Ok(c) => c,
                    Err(err) => {
                        let immediate_ev = {
                            let mut reg = svc.periodic.lock().unwrap();
                            let mut ev = None;
                            if let Some(bucket) = reg.by_device.get_mut(&device_id) {
                                if let Some(entry) = bucket
                                    .tasks
                                    .iter_mut()
                                    .find(|t| t.id == task_id && t.run_gen == run_gen && t.running)
                                {
                                    entry.running = false;
                                    entry.last_error = Some(err.to_string());
                                    entry.cancel = None;
                                    bucket.bump_revision();
                                    bucket.dirty_stats = false;
                                    if svc.sink.accepts_mqtt_events() {
                                        ev = Some(bucket.stats_event(&device_id));
                                    }
                                }
                            }
                            ev
                        };
                        if let Some(ev) = immediate_ev {
                            svc.sink.emit_periodic_tasks(ev);
                        }
                        break;
                    }
                };

                let rendered = render_publish_template(&payload_tpl, next_seq);
                // Do NOT abort publish mid-await once handed to rumqttc: wait for enqueue
                // completion inside `_gate` so `sent_count` accurately reflects enqueued packets.
                let publish_res =
                    MqttService::publish_on_conn(&conn, &topic, &rendered, qos, retain).await;

                match publish_res {
                    Ok(()) => {
                        let now_ms = Utc::now().timestamp_millis();
                        let reached_limit = max_count.is_some_and(|m| next_seq >= m);
                        let (immediate_ev, should_schedule_flush, should_stop) = {
                            let mut reg = svc.periodic.lock().unwrap();
                            let mut immediate_ev = None;
                            let mut schedule_flush = false;
                            let mut stop_now = reached_limit;
                            if let Some(bucket) = reg.by_device.get_mut(&device_id) {
                                if let Some(entry) =
                                    bucket.tasks.iter_mut().find(|t| t.id == task_id)
                                {
                                    // Always commit `sent_count` while holding `publish_gate` even
                                    // if the user paused or paused+resumed mid-flight so the next
                                    // generation never repeats `next_seq` or exceeds `max_count`.
                                    entry.sent_count = entry.sent_count.max(next_seq);
                                    entry.last_sent_ms = Some(now_ms);
                                    let same_gen = entry.run_gen == run_gen;
                                    if same_gen && entry.running {
                                        entry.last_error = None;
                                    }
                                    if same_gen && reached_limit {
                                        entry.running = false;
                                        entry.cancel = None;
                                    }
                                    if !same_gen || !entry.running {
                                        stop_now = true;
                                    }
                                    bucket.bump_revision();
                                    if stop_now && same_gen {
                                        bucket.dirty_stats = false;
                                        if svc.sink.accepts_mqtt_events() {
                                            immediate_ev = Some(bucket.stats_event(&device_id));
                                        }
                                    } else {
                                        bucket.dirty_stats = true;
                                        if !bucket.flush_scheduled {
                                            bucket.flush_scheduled = true;
                                            schedule_flush = true;
                                        }
                                    }
                                } else {
                                    stop_now = true;
                                }
                            } else {
                                stop_now = true;
                            }
                            (immediate_ev, schedule_flush, stop_now)
                        };

                        if let Some(ev) = immediate_ev {
                            svc.sink.emit_periodic_tasks(ev);
                        } else if should_schedule_flush {
                            svc.schedule_stats_flush(device_id.clone());
                        }
                        if should_stop {
                            break;
                        }
                    }
                    Err(err) => {
                        let immediate_ev = {
                            let mut reg = svc.periodic.lock().unwrap();
                            let mut ev = None;
                            if let Some(bucket) = reg.by_device.get_mut(&device_id) {
                                if let Some(entry) = bucket
                                    .tasks
                                    .iter_mut()
                                    .find(|t| t.id == task_id && t.run_gen == run_gen && t.running)
                                {
                                    entry.running = false;
                                    entry.last_error = Some(err.to_string());
                                    entry.cancel = None;
                                    bucket.bump_revision();
                                    bucket.dirty_stats = false;
                                    if svc.sink.accepts_mqtt_events() {
                                        ev = Some(bucket.stats_event(&device_id));
                                    }
                                }
                            }
                            ev
                        };
                        if let Some(ev) = immediate_ev {
                            svc.sink.emit_periodic_tasks(ev);
                        }
                        break;
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn render_publish_template_replaces_known_tokens_and_preserves_unknown() {
        let fixed = Utc.timestamp_millis_opt(1_735_000_000_123).unwrap();
        let mut idx = 0u32;
        let out = render_publish_template_at(
            r#"{"seq":{{seq}},"ts":{{ts}},"ms":{{ts_ms}},"id":"{{uuid}}","id2":"{{ uuid }}","iso":"{{iso}}","keep":"{{unknown}}"}"#,
            42,
            fixed,
            || {
                idx += 1;
                format!("uuid-{idx}")
            },
        );
        assert_eq!(
            out,
            r#"{"seq":42,"ts":1735000000,"ms":1735000000123,"id":"uuid-1","id2":"uuid-2","iso":"2024-12-24T00:26:40.123Z","keep":"{{unknown}}"}"#
        );
    }

    #[test]
    fn render_publish_template_handles_unclosed_and_nested_braces_safely() {
        let fixed = Utc.timestamp_millis_opt(1_735_000_000_000).unwrap();
        let out = render_publish_template_at("hello {{seq}} and {{unclosed", 7, fixed, || {
            "u".into()
        });
        assert_eq!(out, "hello 7 and {{unclosed");

        let nested = render_publish_template_at(r#"{"lit":"{{","seq":{{seq}}}"#, 9, fixed, || {
            "u".into()
        });
        assert_eq!(nested, r#"{"lit":"{{","seq":9}"#);
    }

    #[test]
    fn validate_publish_topic_rejects_empty_and_wildcards() {
        assert!(validate_publish_topic("").is_err());
        assert!(validate_publish_topic("   ").is_err());
        assert!(validate_publish_topic("/robot/+/hb").is_err());
        assert!(validate_publish_topic("/robot/#").is_err());
        assert_eq!(
            validate_publish_topic(" /robot/go2/hb ").unwrap(),
            "/robot/go2/hb"
        );
    }

    #[test]
    fn derive_task_name_prefers_explicit_name_or_topic_tail() {
        assert_eq!(derive_task_name(Some("  心跳  "), "/a/b/c"), "心跳");
        assert_eq!(derive_task_name(None, "/robot/go2/heartbeat/"), "heartbeat");
        assert_eq!(derive_task_name(Some("  "), "///"), "循环任务");
    }

    #[test]
    fn periodic_registry_purge_removes_bucket_and_cancels_tokens() {
        let mut reg = PeriodicRegistry::default();
        let cancel = CancellationToken::new();
        let bucket = reg.by_device.entry("dev-1".into()).or_default();
        bucket.bump_revision();
        bucket.tasks.push(PeriodicTaskEntry {
            id: "mp-1".into(),
            device_id: "dev-1".into(),
            name: "hb".into(),
            topic: "/hb".into(),
            payload: "{}".into(),
            qos: 0,
            retain: false,
            interval_ms: 1000,
            max_count: None,
            sent_count: 3,
            running: true,
            last_sent_ms: None,
            last_error: None,
            created_at_ms: 0,
            run_gen: 1,
            bound_conn_gen: 1,
            cancel: Some(cancel.clone()),
            publish_gate: Arc::new(AsyncMutex::new(())),
        });

        reg.purge_device("dev-1");
        assert!(cancel.is_cancelled());
        let st = reg.state("dev-1");
        assert_eq!(st.revision, 0);
        assert!(st.tasks.is_empty());
    }
}
