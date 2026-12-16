pub mod periodic;
pub mod transport;

pub use periodic::{
    render_publish_template, MqttPeriodicDeviceEvent, MqttPeriodicDeviceState,
    MqttPeriodicStartInput, MqttPeriodicTaskSnapshot, MqttPeriodicTaskStats,
};

use crate::error::{AppError, AppResult};
use crate::storage::{
    normalize_mqtt_protocol, normalize_mqtt_transport, normalize_mqtt_ws_path, MqttBrokerRecord,
    MqttSubscriptionRecord, Storage,
};
use crate::tunnel::{ForwardPurpose, PortForwardService};
use serde::{Deserialize, Serialize};
use std::collections::{BinaryHeap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use transport::{
    create_client_and_driver, run_connection_test, MqttBrokerTestInput, MqttBrokerTestResult,
    MqttClientHandle, MqttPollEvent,
};

const PER_SUBTOPIC_CAP: usize = 500;
const MIN_PER_SUBTOPIC_CAP: usize = 100;
const MAX_PER_SUBTOPIC_CAP: usize = 10_000;
/// Low-frequency critical subtopics are protected down to this floor during device-wide eviction.
const MIN_PROTECTED_PER_SUBTOPIC: usize = 20;
/// Hard per-device memory & retained-message ceiling so 200k–1M+ uncleaned messages never OOM.
const DEVICE_MAX_RETAINED_MSGS: usize = 30_000;
const DEVICE_MAX_BUFFER_BYTES: usize = 32 * 1024 * 1024;
const MIN_DEVICE_BUFFER_BYTES: usize = 8 * 1024 * 1024;
const MAX_DEVICE_BUFFER_BYTES: usize = 256 * 1024 * 1024;
/// Global memory ceiling across all concurrently connected devices (sized for ~10 devices).
const GLOBAL_MAX_BUFFER_BYTES: usize = 256 * 1024 * 1024;
const MAX_SUBTOPICS_PER_GROUP: usize = 2000;
const STREAM_QUERY_FLOOR_CAP: usize = 1200;
const MAX_PAYLOAD_DISPLAY_BYTES: usize = 512 * 1024;
/// Messages larger than this threshold are compacted into structural previews for list streaming
/// (full original payload stays in Rust ring buffer and is fetched on demand by `seq`).
const STREAM_INLINE_PAYLOAD_LIMIT: usize = 12 * 1024;
const STREAM_TEXT_PREVIEW_BYTES: usize = 4 * 1024;
const SUMMARY_TICK_MS: u64 = 150;
/// Background (non-focused) devices emit coalesced summary ticks 10x slower (1.5s).
const BG_SUMMARY_TICK_DIVIDER: u32 = 10;
const RATE_WINDOW_MS: i64 = 5_000;
const RATE_TS_CAP: usize = 2048;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttBufferPolicy {
    pub per_subtopic_cap: usize,
    pub max_buffer_bytes: usize,
    #[serde(default)]
    pub clear_on_reconnect: bool,
}

impl Default for MqttBufferPolicy {
    fn default() -> Self {
        Self {
            per_subtopic_cap: PER_SUBTOPIC_CAP,
            max_buffer_bytes: DEVICE_MAX_BUFFER_BYTES,
            clear_on_reconnect: false,
        }
    }
}

impl MqttBufferPolicy {
    pub fn normalized(self) -> Self {
        Self {
            per_subtopic_cap: self
                .per_subtopic_cap
                .clamp(MIN_PER_SUBTOPIC_CAP, MAX_PER_SUBTOPIC_CAP),
            max_buffer_bytes: self
                .max_buffer_bytes
                .clamp(MIN_DEVICE_BUFFER_BYTES, MAX_DEVICE_BUFFER_BYTES),
            clear_on_reconnect: self.clear_on_reconnect,
        }
    }

    #[inline]
    fn max_retained_msgs(&self) -> usize {
        self.per_subtopic_cap
            .saturating_mul(60)
            .clamp(DEVICE_MAX_RETAINED_MSGS, 120_000)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttSubtopicTarget {
    pub group_id: String,
    pub subtopic: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttExportResult {
    pub path: String,
    pub count: usize,
    pub bytes: usize,
}

#[inline]
fn record_approx_bytes(rec: &MqttMessageRecord) -> usize {
    rec.payload.len() + rec.topic.len() + rec.subtopic.len() + 192
}

static NEXT_MQTT_CONN_GEN: AtomicU64 = AtomicU64::new(1);

pub trait MqttEventSink: Send + Sync {
    fn emit_summary(&self, summary: MqttDeviceSummary);
    fn emit_active_devices(&self, _active_device_ids: Vec<String>) {}
    fn emit_periodic_tasks(&self, _event: MqttPeriodicDeviceEvent) {}
    fn accepts_mqtt_events(&self) -> bool {
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttSubtopicSummary {
    pub subtopic: String,
    pub full_topic_sample: String,
    pub total_count: u64,
    pub buffered_count: usize,
    pub retained_bytes: usize,
    pub first_ts_ms: i64,
    pub last_seq: u64,
    pub last_ts_ms: i64,
    pub last_size_bytes: usize,
    pub msg_per_sec: f32,
    pub last_payload_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttGroupSummary {
    pub group_id: String,
    pub total_count: u64,
    pub buffered_count: usize,
    pub last_seq: u64,
    pub subtopics: Vec<MqttSubtopicSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttDeviceSummary {
    pub device_id: String,
    pub broker_id: Option<String>,
    pub broker_label: String,
    pub active_client_id: Option<String>,
    /// "disconnected" | "connecting" | "connected" | "reconnecting" | "error"
    pub state: String,
    pub error: Option<String>,
    pub connected_since_ms: Option<i64>,
    pub total_received: u64,
    pub retained_msgs: usize,
    pub retained_bytes: usize,
    pub per_subtopic_cap: usize,
    pub max_buffer_bytes: usize,
    pub groups: Vec<MqttGroupSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttMessageRecord {
    pub seq: u64,
    pub group_id: String,
    pub direction: String,
    pub subtopic: String,
    pub topic: String,
    pub payload: String,
    pub is_binary: bool,
    pub is_json: bool,
    pub qos: u8,
    pub retain: bool,
    pub size_bytes: usize,
    pub timestamp_ms: i64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub payload_truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MqttMessagesPage {
    pub messages: Vec<MqttMessageRecord>,
    pub latest_seq: u64,
    pub total_count: u64,
    pub buffered_count: usize,
    pub truncated: bool,
}

#[derive(Default)]
struct SubtopicBuffer {
    subtopic: String,
    full_topic_sample: String,
    total_count: u64,
    last_seq: u64,
    last_ts_ms: i64,
    last_size_bytes: usize,
    last_payload_preview: String,
    recent_ts_ms: VecDeque<i64>,
    retained_bytes: usize,
    messages: VecDeque<Arc<MqttMessageRecord>>,
}

#[derive(Default)]
struct GroupBuffer {
    total_count: u64,
    last_seq: u64,
    subtopic_order: Vec<String>,
    subtopics: HashMap<String, SubtopicBuffer>,
}

struct SessionBuffers {
    seq_counter: u64,
    total_received: u64,
    retained_msgs: usize,
    retained_bytes: usize,
    policy: MqttBufferPolicy,
    broker_id: Option<String>,
    broker_label: String,
    active_client_id: Option<String>,
    state: String,
    error: Option<String>,
    connected_since_ms: Option<i64>,
    subs: Vec<MqttSubscriptionRecord>,
    filter_snapshot: HashMap<String, String>,
    groups: HashMap<String, GroupBuffer>,
}

impl SessionBuffers {
    #[cfg(test)]
    fn new(subs: Vec<MqttSubscriptionRecord>) -> Self {
        Self::new_with_policy(subs, MqttBufferPolicy::default())
    }

    fn new_with_policy(subs: Vec<MqttSubscriptionRecord>, policy: MqttBufferPolicy) -> Self {
        let filter_snapshot = subs
            .iter()
            .map(|s| (s.id.clone(), s.topic_filter.clone()))
            .collect();
        Self {
            seq_counter: 0,
            total_received: 0,
            retained_msgs: 0,
            retained_bytes: 0,
            policy: policy.normalized(),
            broker_id: None,
            broker_label: String::new(),
            active_client_id: None,
            state: "disconnected".into(),
            error: None,
            connected_since_ms: None,
            subs,
            filter_snapshot,
            groups: HashMap::new(),
        }
    }

    fn apply_policy(&mut self, policy: MqttBufferPolicy) {
        self.policy = policy.normalized();
        let cap = self.policy.per_subtopic_cap;
        for gbuf in self.groups.values_mut() {
            for sbuf in gbuf.subtopics.values_mut() {
                while sbuf.messages.len() > cap {
                    if let Some(evicted) = sbuf.messages.pop_front() {
                        let ev_bytes = record_approx_bytes(&evicted);
                        sbuf.retained_bytes = sbuf.retained_bytes.saturating_sub(ev_bytes);
                        self.retained_bytes = self.retained_bytes.saturating_sub(ev_bytes);
                        self.retained_msgs = self.retained_msgs.saturating_sub(1);
                    }
                }
            }
        }
        if self.retained_msgs > self.policy.max_retained_msgs()
            || self.retained_bytes > self.policy.max_buffer_bytes
        {
            self.enforce_device_budget();
        }
    }

    #[cfg(test)]
    fn ingest(&mut self, topic: &str, payload: &[u8], qos: u8, retain: bool, now_ms: i64) -> bool {
        let (text_payload, is_binary, is_json) = decode_payload(payload);
        let preview = build_payload_preview(&text_payload);
        self.ingest_decoded(
            topic,
            payload.len(),
            text_payload,
            is_binary,
            is_json,
            preview,
            qos,
            retain,
            now_ms,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn ingest_decoded(
        &mut self,
        topic: &str,
        size_bytes: usize,
        text_payload: String,
        is_binary: bool,
        is_json: bool,
        preview: String,
        qos: u8,
        retain: bool,
        now_ms: i64,
    ) -> bool {
        let matched: Vec<(String, String, String)> = self
            .subs
            .iter()
            .filter(|s| s.enabled && mqtt_topic_matches(&s.topic_filter, topic))
            .map(|s| {
                (
                    s.id.clone(),
                    s.direction.clone(),
                    extract_subtopic_name(&s.topic_filter, topic),
                )
            })
            .collect();

        if matched.is_empty() {
            return false;
        }

        self.total_received = self.total_received.saturating_add(1);

        for (group_id, direction, raw_subtopic) in matched {
            self.seq_counter = self.seq_counter.saturating_add(1);
            let seq = self.seq_counter;
            let gbuf = self.groups.entry(group_id.clone()).or_default();
            // Cap distinct subtopics per group so dynamic UUID/request topics cannot leak RAM unboundedly
            let subtopic = if !gbuf.subtopics.contains_key(&raw_subtopic)
                && gbuf.subtopics.len() >= MAX_SUBTOPICS_PER_GROUP
            {
                "(other)".to_string()
            } else {
                raw_subtopic
            };

            let rec = Arc::new(MqttMessageRecord {
                seq,
                group_id,
                direction,
                subtopic: subtopic.clone(),
                topic: topic.to_string(),
                payload: text_payload.clone(),
                is_binary,
                is_json,
                qos,
                retain,
                size_bytes,
                timestamp_ms: now_ms,
                payload_truncated: false,
            });

            gbuf.total_count = gbuf.total_count.saturating_add(1);
            gbuf.last_seq = seq;

            let sbuf = if let Some(existing) = gbuf.subtopics.get_mut(&subtopic) {
                existing
            } else {
                gbuf.subtopic_order.push(subtopic.clone());
                gbuf.subtopics.entry(subtopic.clone()).or_insert_with(|| SubtopicBuffer {
                    subtopic: subtopic.clone(),
                    full_topic_sample: topic.to_string(),
                    ..Default::default()
                })
            };
            sbuf.total_count = sbuf.total_count.saturating_add(1);
            sbuf.last_seq = seq;
            sbuf.last_ts_ms = now_ms;
            sbuf.last_size_bytes = size_bytes;
            sbuf.last_payload_preview = preview.clone();
            if sbuf.recent_ts_ms.len() >= RATE_TS_CAP {
                sbuf.recent_ts_ms.pop_front();
            }
            sbuf.recent_ts_ms.push_back(now_ms);
            let cutoff = now_ms.saturating_sub(RATE_WINDOW_MS);
            while sbuf.recent_ts_ms.front().is_some_and(|ts| *ts < cutoff) {
                sbuf.recent_ts_ms.pop_front();
            }
            if sbuf.messages.len() >= self.policy.per_subtopic_cap {
                if let Some(evicted) = sbuf.messages.pop_front() {
                    let ev_bytes = record_approx_bytes(&evicted);
                    sbuf.retained_bytes = sbuf.retained_bytes.saturating_sub(ev_bytes);
                    self.retained_bytes = self.retained_bytes.saturating_sub(ev_bytes);
                    self.retained_msgs = self.retained_msgs.saturating_sub(1);
                }
            }
            let rec_bytes = record_approx_bytes(&rec);
            sbuf.retained_bytes = sbuf.retained_bytes.saturating_add(rec_bytes);
            self.retained_bytes = self.retained_bytes.saturating_add(rec_bytes);
            self.retained_msgs = self.retained_msgs.saturating_add(1);
            sbuf.messages.push_back(rec);
        }

        if self.retained_msgs > self.policy.max_retained_msgs()
            || self.retained_bytes > self.policy.max_buffer_bytes
        {
            self.enforce_device_budget();
        }

        true
    }

    /// Enforce per-device hard memory & retained-message ceilings while protecting low-frequency
    /// critical subtopics (never shrinking them below `MIN_PROTECTED_PER_SUBTOPIC` unless extreme
    /// byte pressure requires falling back to keeping the latest 1 message per subtopic).
    fn enforce_device_budget(&mut self) {
        let max_msgs = self.policy.max_retained_msgs();
        let max_bytes = self.policy.max_buffer_bytes;
        let target_msgs = (max_msgs * 9) / 10;
        let target_bytes = (max_bytes * 9) / 10;

        for floor in [MIN_PROTECTED_PER_SUBTOPIC, 1usize] {
            while self.retained_msgs > target_msgs || self.retained_bytes > target_bytes {
                let over_bytes = self.retained_bytes > target_bytes;
                let mut victim: Option<(String, String, usize)> = None;
                for (gid, gbuf) in &self.groups {
                    for (st, sbuf) in &gbuf.subtopics {
                        if sbuf.messages.len() <= floor {
                            continue;
                        }
                        let score = if over_bytes {
                            sbuf.retained_bytes
                        } else {
                            sbuf.messages.len()
                        };
                        if victim.as_ref().is_none_or(|(_, _, best)| score > *best) {
                            victim = Some((gid.clone(), st.clone(), score));
                        }
                    }
                }
                let Some((gid, st, _)) = victim else {
                    break;
                };
                if let Some(sbuf) = self.groups.get_mut(&gid).and_then(|g| g.subtopics.get_mut(&st)) {
                    let excess = sbuf.messages.len().saturating_sub(floor);
                    let to_drop = (excess / 2).max(16).min(excess);
                    for _ in 0..to_drop {
                        if let Some(evicted) = sbuf.messages.pop_front() {
                            let ev_bytes = record_approx_bytes(&evicted);
                            sbuf.retained_bytes = sbuf.retained_bytes.saturating_sub(ev_bytes);
                            self.retained_bytes = self.retained_bytes.saturating_sub(ev_bytes);
                            self.retained_msgs = self.retained_msgs.saturating_sub(1);
                        }
                    }
                }
            }
            if self.retained_bytes <= max_bytes && self.retained_msgs <= max_msgs {
                break;
            }
        }
    }

    fn build_summary(&self, device_id: &str) -> MqttDeviceSummary {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let cutoff = now_ms.saturating_sub(RATE_WINDOW_MS);
        let mut groups = Vec::with_capacity(self.subs.len());
        for sub in &self.subs {
            if let Some(gbuf) = self.groups.get(&sub.id) {
                let mut subtopics = Vec::with_capacity(gbuf.subtopic_order.len());
                for key in &gbuf.subtopic_order {
                    if let Some(sb) = gbuf.subtopics.get(key) {
                        let recent_count = sb.recent_ts_ms.iter().filter(|ts| **ts >= cutoff).count();
                        let msg_per_sec = if recent_count == 0 {
                            0.0
                        } else {
                            ((recent_count as f32) / (RATE_WINDOW_MS as f32 / 1000.0) * 10.0).round() / 10.0
                        };
                        let first_ts_ms = sb.messages.front().map(|m| m.timestamp_ms).unwrap_or(0);
                        subtopics.push(MqttSubtopicSummary {
                            subtopic: sb.subtopic.clone(),
                            full_topic_sample: sb.full_topic_sample.clone(),
                            total_count: sb.total_count,
                            buffered_count: sb.messages.len(),
                            retained_bytes: sb.retained_bytes,
                            first_ts_ms,
                            last_seq: sb.last_seq,
                            last_ts_ms: sb.last_ts_ms,
                            last_size_bytes: sb.last_size_bytes,
                            msg_per_sec,
                            last_payload_preview: sb.last_payload_preview.clone(),
                        });
                    }
                }
                let group_buffered: usize = gbuf
                    .subtopics
                    .values()
                    .map(|sb| sb.messages.len())
                    .sum();
                groups.push(MqttGroupSummary {
                    group_id: sub.id.clone(),
                    total_count: gbuf.total_count,
                    buffered_count: group_buffered,
                    last_seq: gbuf.last_seq,
                    subtopics,
                });
            } else {
                groups.push(MqttGroupSummary {
                    group_id: sub.id.clone(),
                    total_count: 0,
                    buffered_count: 0,
                    last_seq: 0,
                    subtopics: Vec::new(),
                });
            }
        }

        MqttDeviceSummary {
            device_id: device_id.to_string(),
            broker_id: self.broker_id.clone(),
            broker_label: self.broker_label.clone(),
            active_client_id: self.active_client_id.clone(),
            state: self.state.clone(),
            error: self.error.clone(),
            connected_since_ms: self.connected_since_ms,
            total_received: self.total_received,
            retained_msgs: self.retained_msgs,
            retained_bytes: self.retained_bytes,
            per_subtopic_cap: self.policy.per_subtopic_cap,
            max_buffer_bytes: self.policy.max_buffer_bytes,
            groups,
        }
    }

    #[cfg(test)]
    fn query_messages(
        &self,
        group_id: &str,
        subtopic: Option<&str>,
        muted_subtopics: &HashSet<String>,
        after_seq: u64,
        limit: usize,
    ) -> MqttMessagesPage {
        let ids = [group_id.to_string()];
        let (arcs, latest_seq, total_count, buffered_count, truncated) =
            self.query_stream_arcs(&ids, subtopic, muted_subtopics, after_seq, limit);
        MqttMessagesPage {
            messages: arcs.iter().map(|m| (**m).clone()).collect(),
            latest_seq,
            total_count,
            buffered_count,
            truncated,
        }
    }

    #[cfg(test)]
    fn query_stream_messages(
        &self,
        group_ids: &[String],
        subtopic: Option<&str>,
        muted_keys: &HashSet<String>,
        after_seq: u64,
        limit: usize,
    ) -> MqttMessagesPage {
        let (arcs, latest_seq, total_count, buffered_count, truncated) =
            self.query_stream_arcs(group_ids, subtopic, muted_keys, after_seq, limit);
        MqttMessagesPage {
            messages: arcs.iter().map(|m| (**m).clone()).collect(),
            latest_seq,
            total_count,
            buffered_count,
            truncated,
        }
    }

    /// K-way BinaryHeap merge across independent per-subtopic ring buffers in O((K + limit) log K).
    /// Returns cheap `Arc` handles so deep payload cloning happens OUTSIDE `sess.buffers` mutex.
    fn query_stream_arcs(
        &self,
        group_ids: &[String],
        subtopic: Option<&str>,
        muted_keys: &HashSet<String>,
        after_seq: u64,
        limit: usize,
    ) -> (Vec<Arc<MqttMessageRecord>>, u64, u64, usize, bool) {
        let max_cap = self.policy.per_subtopic_cap.max(STREAM_QUERY_FLOOR_CAP);
        let cap = limit.clamp(1, max_cap);
        if group_ids.is_empty() {
            return (Vec::new(), 0, 0, 0, false);
        }

        // Fast path: exact single (group, subtopic)
        if let (Some(gid), Some(st)) = (
            if group_ids.len() == 1 {
                Some(group_ids[0].as_str())
            } else {
                None
            },
            subtopic,
        ) {
            let Some(sbuf) = self.groups.get(gid).and_then(|g| g.subtopics.get(st)) else {
                return (Vec::new(), 0, 0, 0, false);
            };
            return slice_deque_arcs(&sbuf.messages, sbuf.total_count, sbuf.last_seq, after_seq, cap);
        }

        let mut total_count: u64 = 0;
        let mut buffered_count: usize = 0;
        let mut latest_seq: u64 = 0;
        let mut any_evicted = false;
        let mut deqs: Vec<&VecDeque<Arc<MqttMessageRecord>>> = Vec::new();

        for gid in group_ids {
            let Some(gbuf) = self.groups.get(gid) else {
                continue;
            };
            for (st_name, sbuf) in &gbuf.subtopics {
                if let Some(exact_st) = subtopic {
                    if st_name != exact_st {
                        continue;
                    }
                } else if is_subtopic_muted(gid, st_name, muted_keys) {
                    continue;
                }

                total_count = total_count.saturating_add(sbuf.total_count);
                buffered_count = buffered_count.saturating_add(sbuf.messages.len());
                if sbuf.last_seq > latest_seq {
                    latest_seq = sbuf.last_seq;
                }
                if after_seq > 0 {
                    if let Some(oldest) = sbuf.messages.front() {
                        if oldest.seq > after_seq.saturating_add(1) {
                            any_evicted = true;
                        }
                    }
                }
                if !sbuf.messages.is_empty() {
                    deqs.push(&sbuf.messages);
                }
            }
        }

        if deqs.is_empty() {
            return (Vec::new(), latest_seq, total_count, buffered_count, false);
        }

        // Max-heap of (seq, deq_index, elem_index) starting at the newest tail of each matching subtopic
        let stop_seq = if any_evicted { 0 } else { after_seq };
        let mut heap: BinaryHeap<(u64, usize, usize)> = BinaryHeap::with_capacity(deqs.len());
        for (bi, deq) in deqs.iter().enumerate() {
            let last_idx = deq.len() - 1;
            let seq = deq[last_idx].seq;
            if stop_seq == 0 || seq > stop_seq {
                heap.push((seq, bi, last_idx));
            }
        }

        let mut picked: Vec<Arc<MqttMessageRecord>> = Vec::with_capacity(cap.min(buffered_count));
        while picked.len() < cap {
            let Some((_seq, bi, idx)) = heap.pop() else {
                break;
            };
            picked.push(Arc::clone(&deqs[bi][idx]));
            if idx > 0 {
                let prev_idx = idx - 1;
                let prev_seq = deqs[bi][prev_idx].seq;
                if stop_seq == 0 || prev_seq > stop_seq {
                    heap.push((prev_seq, bi, prev_idx));
                }
            }
        }

        let truncated = after_seq > 0 && (any_evicted || !heap.is_empty());
        picked.reverse();
        (picked, latest_seq, total_count, buffered_count, truncated)
    }

    fn clear(&mut self, group_id: Option<&str>, subtopic: Option<&str>) {
        match (group_id, subtopic) {
            (Some(gid), Some(st)) => {
                if let Some(gbuf) = self.groups.get_mut(gid) {
                    if let Some(removed) = gbuf.subtopics.remove(st) {
                        gbuf.total_count = gbuf.total_count.saturating_sub(removed.total_count);
                        self.retained_msgs = self.retained_msgs.saturating_sub(removed.messages.len());
                        self.retained_bytes = self.retained_bytes.saturating_sub(removed.retained_bytes);
                    }
                    gbuf.subtopic_order.retain(|s| s != st);
                }
            }
            (Some(gid), None) => {
                if let Some(removed_group) = self.groups.remove(gid) {
                    for sbuf in removed_group.subtopics.values() {
                        self.retained_msgs = self.retained_msgs.saturating_sub(sbuf.messages.len());
                        self.retained_bytes = self.retained_bytes.saturating_sub(sbuf.retained_bytes);
                    }
                }
            }
            (None, _) => {
                self.groups.clear();
                self.total_received = 0;
                self.retained_msgs = 0;
                self.retained_bytes = 0;
            }
        }
    }

    fn clear_batch(&mut self, targets: &[MqttSubtopicTarget]) {
        for t in targets {
            self.clear(Some(&t.group_id), Some(&t.subtopic));
        }
    }

    fn collect_export_arcs(
        &self,
        group_ids: &[String],
        subtopic: Option<&str>,
        targets: &[MqttSubtopicTarget],
    ) -> Vec<Arc<MqttMessageRecord>> {
        let mut out: Vec<Arc<MqttMessageRecord>> = Vec::new();
        if !targets.is_empty() {
            for t in targets {
                if let Some(sbuf) = self
                    .groups
                    .get(&t.group_id)
                    .and_then(|g| g.subtopics.get(&t.subtopic))
                {
                    out.extend(sbuf.messages.iter().map(Arc::clone));
                }
            }
        } else if group_ids.is_empty() {
            for gbuf in self.groups.values() {
                for sbuf in gbuf.subtopics.values() {
                    out.extend(sbuf.messages.iter().map(Arc::clone));
                }
            }
        } else {
            for gid in group_ids {
                let Some(gbuf) = self.groups.get(gid) else {
                    continue;
                };
                if let Some(exact_st) = subtopic {
                    if let Some(sbuf) = gbuf.subtopics.get(exact_st) {
                        out.extend(sbuf.messages.iter().map(Arc::clone));
                    }
                } else {
                    for sbuf in gbuf.subtopics.values() {
                        out.extend(sbuf.messages.iter().map(Arc::clone));
                    }
                }
            }
        }
        out.sort_by_key(|m| m.seq);
        out
    }

    fn find_payload_by_seq(&self, seq: u64) -> Option<String> {
        for gbuf in self.groups.values() {
            for sbuf in gbuf.subtopics.values() {
                if let Ok(idx) = sbuf.messages.binary_search_by_key(&seq, |m| m.seq) {
                    return Some(sbuf.messages[idx].payload.clone());
                }
            }
        }
        None
    }

    fn recompute_retained_totals(&mut self) {
        let mut msgs = 0usize;
        let mut bytes = 0usize;
        for gbuf in self.groups.values() {
            for sbuf in gbuf.subtopics.values() {
                msgs = msgs.saturating_add(sbuf.messages.len());
                bytes = bytes.saturating_add(sbuf.retained_bytes);
            }
        }
        self.retained_msgs = msgs;
        self.retained_bytes = bytes;
    }

    /// Evict oldest messages from the heaviest subtopic(s) to free at least `bytes_to_free`
    /// under global multi-device memory pressure.
    fn trim_for_global_budget(&mut self, bytes_to_free: usize) -> usize {
        let mut freed = 0usize;
        for floor in [MIN_PROTECTED_PER_SUBTOPIC, 1usize] {
            while freed < bytes_to_free {
                let mut victim: Option<(String, String, usize)> = None;
                for (gid, gbuf) in &self.groups {
                    for (st, sbuf) in &gbuf.subtopics {
                        if sbuf.messages.len() <= floor || sbuf.retained_bytes == 0 {
                            continue;
                        }
                        if victim
                            .as_ref()
                            .is_none_or(|(_, _, best)| sbuf.retained_bytes > *best)
                        {
                            victim = Some((gid.clone(), st.clone(), sbuf.retained_bytes));
                        }
                    }
                }
                let Some((gid, st, _)) = victim else {
                    break;
                };
                if let Some(sbuf) = self.groups.get_mut(&gid).and_then(|g| g.subtopics.get_mut(&st)) {
                    let excess = sbuf.messages.len().saturating_sub(floor);
                    let to_drop = (excess / 2).max(8).min(excess);
                    for _ in 0..to_drop {
                        if let Some(evicted) = sbuf.messages.pop_front() {
                            let ev_bytes = record_approx_bytes(&evicted);
                            sbuf.retained_bytes = sbuf.retained_bytes.saturating_sub(ev_bytes);
                            self.retained_bytes = self.retained_bytes.saturating_sub(ev_bytes);
                            self.retained_msgs = self.retained_msgs.saturating_sub(1);
                            freed = freed.saturating_add(ev_bytes);
                        }
                    }
                }
            }
            if freed >= bytes_to_free {
                break;
            }
        }
        freed
    }
}

fn is_subtopic_muted(group_id: &str, subtopic: &str, muted_keys: &HashSet<String>) -> bool {
    if muted_keys.is_empty() {
        return false;
    }
    if muted_keys.contains(subtopic) {
        return true;
    }
    let composite = format!("{group_id}\0{subtopic}");
    muted_keys.contains(&composite)
}

fn build_payload_preview(text: &str) -> String {
    // Keep periodic summary previews compact (~80 bytes) so 100+ subtopics don't bloat 150ms IPC frames.
    let mut out = String::with_capacity(text.len().min(88));
    let mut prev_ws = false;
    for ch in text.chars() {
        if out.len() >= 80 {
            out.push('…');
            break;
        }
        if ch.is_whitespace() {
            if !prev_ws && !out.is_empty() {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out
}

fn slice_deque_arcs(
    deque: &VecDeque<Arc<MqttMessageRecord>>,
    total_count: u64,
    latest_seq: u64,
    after_seq: u64,
    limit: usize,
) -> (Vec<Arc<MqttMessageRecord>>, u64, u64, usize, bool) {
    let buffered_count = deque.len();
    if buffered_count == 0 {
        return (Vec::new(), latest_seq, total_count, 0, false);
    }

    if after_seq == 0 {
        let mut out: Vec<Arc<MqttMessageRecord>> =
            deque.iter().rev().take(limit).map(Arc::clone).collect();
        out.reverse();
        return (out, latest_seq, total_count, buffered_count, false);
    }

    let oldest_seq = deque.front().map(|m| m.seq).unwrap_or(0);
    let evicted = oldest_seq > after_seq.saturating_add(1);
    if evicted {
        let mut out: Vec<Arc<MqttMessageRecord>> =
            deque.iter().rev().take(limit).map(Arc::clone).collect();
        out.reverse();
        return (out, latest_seq, total_count, buffered_count, true);
    }

    let mut out: Vec<Arc<MqttMessageRecord>> = Vec::new();
    let mut more_available = false;
    for m in deque.iter().rev() {
        if m.seq <= after_seq {
            break;
        }
        if out.len() >= limit {
            more_available = true;
            break;
        }
        out.push(Arc::clone(m));
    }
    out.reverse();
    (out, latest_seq, total_count, buffered_count, more_available)
}

pub(super) struct ActiveConnection {
    pub(super) conn_gen: u64,
    client: MqttClientHandle,
    cancel: CancellationToken,
    subscribed_filters: Mutex<HashMap<String, u8>>,
    forward_id: Option<String>,
}

struct DeviceMqttSession {
    device_id: String,
    buffers: Mutex<SessionBuffers>,
    dirty: AtomicBool,
    conn: Mutex<Option<Arc<ActiveConnection>>>,
}

impl DeviceMqttSession {
    fn new(
        device_id: String,
        subs: Vec<MqttSubscriptionRecord>,
        policy: MqttBufferPolicy,
    ) -> Self {
        Self {
            device_id,
            buffers: Mutex::new(SessionBuffers::new_with_policy(subs, policy)),
            dirty: AtomicBool::new(false),
            conn: Mutex::new(None),
        }
    }

    fn summary(&self) -> MqttDeviceSummary {
        self.buffers.lock().unwrap().build_summary(&self.device_id)
    }
}

#[derive(Clone)]
pub struct MqttService {
    storage: Storage,
    tunnels: PortForwardService,
    sink: Arc<dyn MqttEventSink>,
    sessions: Arc<Mutex<HashMap<String, Arc<DeviceMqttSession>>>>,
    policy: Arc<Mutex<MqttBufferPolicy>>,
    focused_device_id: Arc<Mutex<Option<String>>>,
    periodic: Arc<Mutex<periodic::PeriodicRegistry>>,
    single_publish_seq: Arc<Mutex<HashMap<String, u64>>>,
}

impl MqttService {
    pub fn new(
        storage: Storage,
        tunnels: PortForwardService,
        sink: Arc<dyn MqttEventSink>,
    ) -> Self {
        Self {
            storage,
            tunnels,
            sink,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            policy: Arc::new(Mutex::new(MqttBufferPolicy::default())),
            focused_device_id: Arc::new(Mutex::new(None)),
            periodic: Arc::new(Mutex::new(periodic::PeriodicRegistry::default())),
            single_publish_seq: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn set_focused_device(&self, device_id: Option<&str>) {
        *self.focused_device_id.lock().unwrap() = device_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
    }

    fn is_focused_device(&self, device_id: &str) -> bool {
        let guard = self.focused_device_id.lock().unwrap();
        match guard.as_deref() {
            Some(fid) => fid == device_id,
            None => true,
        }
    }

    fn enforce_global_budget(&self, current_device_id: &str) {
        let sessions: Vec<Arc<DeviceMqttSession>> =
            self.sessions.lock().unwrap().values().cloned().collect();
        if sessions.len() <= 1 {
            return;
        }
        let focused = self.focused_device_id.lock().unwrap().clone();
        let mut total_bytes = 0usize;
        let mut candidates: Vec<(Arc<DeviceMqttSession>, bool, usize)> =
            Vec::with_capacity(sessions.len());
        for s in sessions {
            let bytes = s.buffers.lock().unwrap().retained_bytes;
            total_bytes = total_bytes.saturating_add(bytes);
            let is_priority = focused.as_deref() == Some(s.device_id.as_str())
                || s.device_id == current_device_id;
            candidates.push((s, is_priority, bytes));
        }
        if total_bytes <= GLOBAL_MAX_BUFFER_BYTES {
            return;
        }
        let mut excess = total_bytes.saturating_sub((GLOBAL_MAX_BUFFER_BYTES * 9) / 10);
        // Trim non-focused background sessions first, largest memory footprint first
        candidates.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| b.2.cmp(&a.2)));
        for (sess, _is_priority, bytes) in candidates {
            if excess == 0 || bytes == 0 {
                continue;
            }
            let target_free = excess.min(bytes / 2).max(1024 * 1024);
            let freed = sess
                .buffers
                .lock()
                .unwrap()
                .trim_for_global_budget(target_free);
            excess = excess.saturating_sub(freed);
        }
    }

    pub fn get_buffer_policy(&self) -> MqttBufferPolicy {
        self.policy.lock().unwrap().clone()
    }

    pub fn update_buffer_policy(&self, policy: MqttBufferPolicy) -> MqttBufferPolicy {
        let normalized = policy.normalized();
        *self.policy.lock().unwrap() = normalized.clone();
        let sessions: Vec<Arc<DeviceMqttSession>> =
            self.sessions.lock().unwrap().values().cloned().collect();
        for s in sessions {
            let summary = {
                let mut bufs = s.buffers.lock().unwrap();
                bufs.apply_policy(normalized.clone());
                bufs.build_summary(&s.device_id)
            };
            self.sink.emit_summary(summary);
        }
        normalized
    }

    fn get_or_create_session(&self, device_id: &str) -> AppResult<Arc<DeviceMqttSession>> {
        if let Some(existing) = self.sessions.lock().unwrap().get(device_id).cloned() {
            return Ok(existing);
        }
        let subs = self.storage.list_device_mqtt_subscriptions(device_id)?;
        let policy = self.get_buffer_policy();
        let session = Arc::new(DeviceMqttSession::new(device_id.to_string(), subs, policy));
        let mut map = self.sessions.lock().unwrap();
        let entry = map
            .entry(device_id.to_string())
            .or_insert_with(|| Arc::clone(&session));
        Ok(Arc::clone(entry))
    }

    pub fn get_summary(&self, device_id: &str) -> AppResult<MqttDeviceSummary> {
        let session = self.get_or_create_session(device_id)?;
        let subs = self.storage.list_device_mqtt_subscriptions(device_id)?;
        {
            let mut bufs = session.buffers.lock().unwrap();
            bufs.subs = subs;
        }
        Ok(session.summary())
    }

    pub fn list_active_device_ids(&self) -> Vec<String> {
        let sessions: Vec<Arc<DeviceMqttSession>> =
            self.sessions.lock().unwrap().values().cloned().collect();
        let mut out = Vec::new();
        for s in sessions {
            let state = s.buffers.lock().unwrap().state.clone();
            if matches!(state.as_str(), "connected" | "connecting" | "reconnecting") {
                out.push(s.device_id.clone());
            }
        }
        out
    }

    pub fn list_summaries(&self) -> Vec<MqttDeviceSummary> {
        let sessions: Vec<Arc<DeviceMqttSession>> =
            self.sessions.lock().unwrap().values().cloned().collect();
        sessions.into_iter().map(|s| s.summary()).collect()
    }

    pub fn get_messages(
        &self,
        device_id: &str,
        group_id: &str,
        subtopic: Option<&str>,
        muted_subtopics: Vec<String>,
        after_seq: u64,
        limit: usize,
    ) -> AppResult<MqttMessagesPage> {
        let session = self.get_or_create_session(device_id)?;
        let muted: HashSet<String> = muted_subtopics.into_iter().collect();
        let ids = [group_id.to_string()];
        let (arcs, latest_seq, total_count, buffered_count, truncated) = session
            .buffers
            .lock()
            .unwrap()
            .query_stream_arcs(&ids, subtopic, &muted, after_seq, limit);
        // Compact large payloads OUTSIDE the session mutex so list streaming never stalls WKWebView
        let messages = arcs.iter().map(|m| to_stream_record(m)).collect();
        Ok(MqttMessagesPage {
            messages,
            latest_seq,
            total_count,
            buffered_count,
            truncated,
        })
    }

    pub fn get_stream_messages(
        &self,
        device_id: &str,
        group_ids: Vec<String>,
        subtopic: Option<&str>,
        muted_keys: Vec<String>,
        after_seq: u64,
        limit: usize,
    ) -> AppResult<MqttMessagesPage> {
        let session = self.get_or_create_session(device_id)?;
        let muted: HashSet<String> = muted_keys.into_iter().collect();
        let (arcs, latest_seq, total_count, buffered_count, truncated) = session
            .buffers
            .lock()
            .unwrap()
            .query_stream_arcs(&group_ids, subtopic, &muted, after_seq, limit);
        let messages = arcs.iter().map(|m| to_stream_record(m)).collect();
        Ok(MqttMessagesPage {
            messages,
            latest_seq,
            total_count,
            buffered_count,
            truncated,
        })
    }

    /// Fetch the full uncompacted payload of a single buffered message by `seq` on explicit user demand.
    pub fn get_message_payload(&self, device_id: &str, seq: u64) -> AppResult<Option<String>> {
        let session = self.get_or_create_session(device_id)?;
        let found = session.buffers.lock().unwrap().find_payload_by_seq(seq);
        Ok(found)
    }

    fn notify_active_devices(&self) {
        self.sink.emit_active_devices(self.list_active_device_ids());
    }

    pub fn clear_messages(
        &self,
        device_id: &str,
        group_id: Option<&str>,
        subtopic: Option<&str>,
    ) -> AppResult<MqttDeviceSummary> {
        let session = self.get_or_create_session(device_id)?;
        let summary = {
            let mut bufs = session.buffers.lock().unwrap();
            bufs.clear(group_id, subtopic);
            bufs.build_summary(device_id)
        };
        self.sink.emit_summary(summary.clone());
        Ok(summary)
    }

    pub fn clear_subtopics(
        &self,
        device_id: &str,
        targets: Vec<MqttSubtopicTarget>,
    ) -> AppResult<MqttDeviceSummary> {
        let session = self.get_or_create_session(device_id)?;
        let summary = {
            let mut bufs = session.buffers.lock().unwrap();
            bufs.clear_batch(&targets);
            bufs.build_summary(device_id)
        };
        self.sink.emit_summary(summary.clone());
        Ok(summary)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn export_messages(
        &self,
        device_id: &str,
        device_name: Option<&str>,
        group_ids: Vec<String>,
        subtopic: Option<&str>,
        targets: Vec<MqttSubtopicTarget>,
        format: &str,
        dest_path: &str,
    ) -> AppResult<MqttExportResult> {
        let trimmed = dest_path.trim();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput("导出路径不能为空".into()));
        }
        let session = self.get_or_create_session(device_id)?;
        let (arcs, broker_label, state_str, total_received) = {
            let bufs = session.buffers.lock().unwrap();
            (
                bufs.collect_export_arcs(&group_ids, subtopic, &targets),
                bufs.broker_label.clone(),
                bufs.state.clone(),
                bufs.total_received,
            )
        };

        let is_log = format.eq_ignore_ascii_case("log") || format.eq_ignore_ascii_case("txt");
        let text = format_export_content(
            &arcs,
            is_log,
            device_name.unwrap_or(device_id),
            &broker_label,
            &state_str,
            total_received,
        );
        let bytes = text.len();
        if let Some(parent) = std::path::Path::new(trimmed).parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    AppError::Internal(format!("创建导出目录失败: {e}"))
                })?;
            }
        }
        std::fs::write(trimmed, text.as_bytes())
            .map_err(|e| AppError::Internal(format!("写入导出文件失败: {e}")))?;

        Ok(MqttExportResult {
            path: trimmed.to_string(),
            count: arcs.len(),
            bytes,
        })
    }

    pub async fn connect(
        &self,
        device_id: &str,
        broker_id: Option<String>,
    ) -> AppResult<MqttDeviceSummary> {
        let profile = self.storage.get_device_mqtt_profile(device_id)?;
        let resolved_broker_id = match broker_id
            .filter(|s| !s.trim().is_empty())
            .or(profile.broker_id.clone())
        {
            Some(id) => id,
            None => self
                .storage
                .get_default_mqtt_broker_id()?
                .ok_or_else(|| AppError::InvalidInput("请先选择或新建一个 MQTT Broker".into()))?,
        };

        // Persist device -> broker link
        self.storage.save_device_mqtt_profile(
            device_id,
            Some(resolved_broker_id.clone()),
            Some(profile.client_id.clone()),
        )?;

        let broker = self.storage.get_mqtt_broker(&resolved_broker_id)?;
        let password = self
            .storage
            .get_mqtt_broker_password(&resolved_broker_id)?;
        let subs = self.storage.list_device_mqtt_subscriptions(device_id)?;

        // Disconnect any previous live socket for this device without wiping buffered messages
        self.disconnect_socket_only(device_id).await;

        let session = self.get_or_create_session(device_id)?;
        let clear_old = self.get_buffer_policy().clear_on_reconnect;
        let broker_label = format!("{} ({}:{})", broker.name, broker.host, broker.port);
        {
            let mut bufs = session.buffers.lock().unwrap();
            if clear_old {
                bufs.clear(None, None);
            }
            bufs.subs = subs.clone();
            bufs.broker_id = Some(broker.id.clone());
            bufs.broker_label = broker_label.clone();
            bufs.state = "connecting".into();
            bufs.error = None;
            bufs.connected_since_ms = None;
        }
        self.sink.emit_summary(session.summary());
        self.notify_active_devices();

        // Optional SSH tunnel when Broker is only reachable behind this device
        let (target_host, target_port, forward_id) = if broker.via_device_ssh {
            match self
                .tunnels
                .ensure_forward(
                    device_id,
                    ForwardPurpose::Mqtt,
                    Some(&broker.host),
                    broker.port,
                )
                .await
            {
                Ok(fwd) => {
                    let fid = if fwd.is_direct_local {
                        None
                    } else {
                        Some(fwd.forward_id)
                    };
                    (fwd.local_host, fwd.local_port, fid)
                }
                Err(err) => {
                    let mut bufs = session.buffers.lock().unwrap();
                    bufs.state = "error".into();
                    bufs.error = Some(format!("SSH 隧道建立失败: {err}"));
                    let summary = bufs.build_summary(device_id);
                    drop(bufs);
                    self.sink.emit_summary(summary);
                    self.notify_active_devices();
                    return Err(err);
                }
            }
        } else {
            (broker.host.clone(), broker.port, None)
        };

        let client_id = if !profile.client_id.trim().is_empty() {
            profile.client_id.trim().to_string()
        } else if !broker.client_id.trim().is_empty() {
            broker.client_id.trim().to_string()
        } else {
            let suffix: u32 = rand::random::<u32>() % 1_000_000;
            let short: String = device_id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(8)
                .collect();
            format!("edgetools-{short}-{suffix:06}")
        };

        // Prevent Edge Tools self-kick: if another device session in this app is holding
        // the exact same (broker_id, client_id), cleanly hand off before opening a new socket.
        self.disconnect_conflicting_client_id(device_id, &broker.id, &client_id)
            .await;

        let (client, mut driver) = match create_client_and_driver(
            &broker,
            password,
            &client_id,
            &target_host,
            target_port,
        ) {
            Ok(pair) => pair,
            Err(err) => {
                if let Some(fid) = forward_id.as_deref() {
                    self.tunnels.close_forward(fid).await;
                }
                let mut bufs = session.buffers.lock().unwrap();
                bufs.state = "error".into();
                bufs.error = Some(err.to_string());
                bufs.active_client_id = Some(client_id);
                let summary = bufs.build_summary(device_id);
                drop(bufs);
                self.sink.emit_summary(summary);
                self.notify_active_devices();
                return Err(err);
            }
        };

        {
            let mut bufs = session.buffers.lock().unwrap();
            bufs.active_client_id = Some(client_id.clone());
        }
        let cancel = CancellationToken::new();

        let active = Arc::new(ActiveConnection {
            conn_gen: NEXT_MQTT_CONN_GEN.fetch_add(1, Ordering::Relaxed),
            client: client.clone(),
            cancel: cancel.clone(),
            subscribed_filters: Mutex::new(HashMap::new()),
            forward_id: forward_id.clone(),
        });

        *session.conn.lock().unwrap() = Some(Arc::clone(&active));

        // Coalesced summary broadcaster task: 150ms for focused device, 1.5s for background devices
        {
            let sess = Arc::clone(&session);
            let sink = Arc::clone(&self.sink);
            let svc_tick = self.clone();
            let dev_tick = device_id.to_string();
            let tok = cancel.clone();
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(Duration::from_millis(SUMMARY_TICK_MS));
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                let mut bg_ticks: u32 = 0;
                loop {
                    tokio::select! {
                        _ = tok.cancelled() => break,
                        _ = tick.tick() => {
                            let focused = svc_tick.is_focused_device(&dev_tick);
                            if !focused {
                                bg_ticks = bg_ticks.wrapping_add(1);
                                if !bg_ticks.is_multiple_of(BG_SUMMARY_TICK_DIVIDER) {
                                    continue;
                                }
                            } else {
                                bg_ticks = 0;
                            }
                            if sess.dirty.swap(false, Ordering::AcqRel) {
                                sink.emit_summary(sess.summary());
                            }
                        }
                    }
                }
            });
        }

        // Main MQTT async event loop (supports both 3.1.1 & 5.0) with auto-reconnect & auto-resubscribe
        {
            let sess = Arc::clone(&session);
            let sink = Arc::clone(&self.sink);
            let svc_clone = self.clone();
            let conn_ref = Arc::clone(&active);
            let tok = cancel.clone();
            let dev_id = device_id.to_string();
            let tunnels = self.tunnels.clone();

            tokio::spawn(async move {
                let mut backoff_secs: u64 = 1;
                let mut last_connack: Option<std::time::Instant> = None;
                let mut rapid_drops: u32 = 0;
                const STABLE_CONN_SECS: u64 = 5;
                const MAX_RAPID_DROPS: u32 = 3;

                loop {
                    let polled = tokio::select! {
                        _ = tok.cancelled() => break,
                        res = driver.poll() => res,
                    };

                    match polled {
                        Ok(MqttPollEvent::ConnAck) => {
                            last_connack = Some(std::time::Instant::now());
                            let now_ms = chrono::Utc::now().timestamp_millis();
                            let enabled_subs: Vec<(String, u8)> = {
                                let mut bufs = sess.buffers.lock().unwrap();
                                bufs.state = "connected".into();
                                bufs.error = None;
                                bufs.connected_since_ms = Some(now_ms);
                                bufs.subs
                                    .iter()
                                    .filter(|s| s.enabled)
                                    .map(|s| (s.topic_filter.clone(), s.qos))
                                    .collect()
                            };
                            sink.emit_summary(sess.summary());
                            svc_clone.notify_active_devices();

                            let mut sub_map = HashMap::new();
                            for (filter, qos_u8) in enabled_subs {
                                if conn_ref.client.subscribe(&filter, qos_u8).await.is_ok() {
                                    sub_map.insert(filter, qos_u8);
                                }
                            }
                            *conn_ref.subscribed_filters.lock().unwrap() = sub_map;
                        }
                        Ok(MqttPollEvent::Publish {
                            topic,
                            payload,
                            qos,
                            retain,
                        }) => {
                            if last_connack.is_some_and(|t| t.elapsed().as_secs() >= STABLE_CONN_SECS) {
                                backoff_secs = 1;
                                rapid_drops = 0;
                            }
                            let now_ms = chrono::Utc::now().timestamp_millis();
                            let size_bytes = payload.len();
                            let (text_payload, is_binary, is_json) = decode_payload(&payload);
                            let preview = build_payload_preview(&text_payload);
                            let ingested = sess.buffers.lock().unwrap().ingest_decoded(
                                &topic,
                                size_bytes,
                                text_payload,
                                is_binary,
                                is_json,
                                preview,
                                qos,
                                retain,
                                now_ms,
                            );
                            if ingested {
                                sess.dirty.store(true, Ordering::Release);
                                if size_bytes >= STREAM_INLINE_PAYLOAD_LIMIT {
                                    svc_clone.enforce_global_budget(&dev_id);
                                }
                            }
                        }
                        Ok(MqttPollEvent::Other) => {
                            if last_connack.is_some_and(|t| t.elapsed().as_secs() >= STABLE_CONN_SECS) {
                                backoff_secs = 1;
                                rapid_drops = 0;
                            }
                        }
                        Err(err) => {
                            if tok.is_cancelled() {
                                break;
                            }
                            let was_stable =
                                last_connack.is_some_and(|t| t.elapsed().as_secs() >= STABLE_CONN_SECS);
                            if was_stable {
                                backoff_secs = 1;
                                rapid_drops = 0;
                            } else {
                                rapid_drops = rapid_drops.saturating_add(1);
                            }
                            last_connack = None;

                            let kicked_loop = !err.fatal && rapid_drops >= MAX_RAPID_DROPS;
                            let stop_now = err.fatal || kicked_loop;
                            let final_msg = if kicked_loop {
                                format!(
                                    "连接建立后被 Broker 连续断开（已停止自动重试）。常见原因：Client ID 与在线设备冲突互踢、传输方式（TCP/TLS/WS）与端口不匹配，或账号权限受限。原始错误：{}",
                                    err.message
                                )
                            } else {
                                err.message
                            };

                            {
                                let mut bufs = sess.buffers.lock().unwrap();
                                bufs.state = if stop_now {
                                    "error".into()
                                } else {
                                    "reconnecting".into()
                                };
                                bufs.error = Some(final_msg);
                                bufs.connected_since_ms = None;
                            }
                            sink.emit_summary(sess.summary());
                            svc_clone.stop_periodic_for_device(
                                &dev_id,
                                Some("Broker 连接中断，循环任务已自动停止"),
                            );
                            if stop_now {
                                svc_clone.notify_active_devices();
                                break;
                            }
                            tokio::select! {
                                _ = tok.cancelled() => break,
                                _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                            }
                            backoff_secs = (backoff_secs * 2).min(8);
                        }
                    }
                }

                // Clean up connection handle if still pointing to us
                let still_mine = {
                    let mut guard = sess.conn.lock().unwrap();
                    if guard
                        .as_ref()
                        .is_some_and(|cur| Arc::ptr_eq(cur, &conn_ref))
                    {
                        *guard = None;
                        true
                    } else {
                        false
                    }
                };
                if still_mine {
                    let mut bufs = sess.buffers.lock().unwrap();
                    if bufs.state != "error" {
                        bufs.state = "disconnected".into();
                        bufs.error = None;
                    }
                    bufs.connected_since_ms = None;
                    let summary = bufs.build_summary(&dev_id);
                    drop(bufs);
                    sink.emit_summary(summary);
                    svc_clone.stop_periodic_for_device(
                        &dev_id,
                        Some("MQTT 连接已断开，循环任务已自动停止"),
                    );
                    svc_clone.notify_active_devices();
                }
                if let Some(fid) = conn_ref.forward_id.as_deref() {
                    tunnels.close_forward(fid).await;
                }
            });
        }

        Ok(session.summary())
    }

    async fn disconnect_socket_only(&self, device_id: &str) {
        let session = self.sessions.lock().unwrap().get(device_id).cloned();
        let active = session
            .as_ref()
            .and_then(|sess| sess.conn.lock().unwrap().take());
        // Invalidate the active connection FIRST so no concurrent periodic task can bind to it,
        // then cancel any periodic runners already bound to the old connection.
        self.stop_periodic_for_device(device_id, Some("MQTT 连接已断开，循环任务已自动停止"));
        if let Some(conn) = active {
            conn.cancel.cancel();
            let _ = tokio::time::timeout(
                Duration::from_millis(300),
                conn.client.disconnect(),
            )
            .await;
            if let Some(fid) = conn.forward_id.as_deref() {
                self.tunnels.close_forward(fid).await;
            }
        }
    }

    /// Fully purge all in-memory MQTT state for a deleted device (connection, buffers,
    /// periodic publish tasks, and single-publish sequence counters).
    pub async fn purge_device(&self, device_id: &str) {
        self.disconnect_socket_only(device_id).await;
        self.sessions.lock().unwrap().remove(device_id);
        self.periodic.lock().unwrap().purge_device(device_id);
        self.single_publish_seq.lock().unwrap().remove(device_id);
        self.notify_active_devices();
    }

    pub async fn disconnect(&self, device_id: &str) -> AppResult<MqttDeviceSummary> {
        self.disconnect_socket_only(device_id).await;
        let session = self.get_or_create_session(device_id)?;
        let summary = {
            let mut bufs = session.buffers.lock().unwrap();
            bufs.state = "disconnected".into();
            bufs.error = None;
            bufs.connected_since_ms = None;
            bufs.build_summary(device_id)
        };
        self.sink.emit_summary(summary.clone());
        self.notify_active_devices();
        Ok(summary)
    }

    pub async fn disconnect_by_broker(&self, broker_id: &str) {
        let targets: Vec<String> = {
            let sessions = self.sessions.lock().unwrap();
            sessions
                .iter()
                .filter_map(|(dev_id, sess)| {
                    let bufs = sess.buffers.lock().unwrap();
                    if bufs.broker_id.as_deref() == Some(broker_id) {
                        Some(dev_id.clone())
                    } else {
                        None
                    }
                })
                .collect()
        };
        for dev_id in targets {
            let _ = self.disconnect(&dev_id).await;
        }
    }

    async fn disconnect_conflicting_client_id(
        &self,
        current_device_id: &str,
        broker_id: &str,
        client_id: &str,
    ) {
        let conflicts: Vec<String> = {
            let sessions = self.sessions.lock().unwrap();
            sessions
                .iter()
                .filter_map(|(dev_id, sess)| {
                    if dev_id == current_device_id {
                        return None;
                    }
                    let bufs = sess.buffers.lock().unwrap();
                    let active_state = matches!(
                        bufs.state.as_str(),
                        "connected" | "connecting" | "reconnecting"
                    );
                    if active_state
                        && bufs.broker_id.as_deref() == Some(broker_id)
                        && bufs.active_client_id.as_deref() == Some(client_id)
                    {
                        Some(dev_id.clone())
                    } else {
                        None
                    }
                })
                .collect()
        };
        for dev_id in conflicts {
            let _ = self.disconnect(&dev_id).await;
        }
    }

    pub async fn disconnect_all(&self) {
        self.stop_all_periodic_tasks(None);
        let device_ids: Vec<String> = self.sessions.lock().unwrap().keys().cloned().collect();
        let mut set = tokio::task::JoinSet::new();
        for did in device_ids {
            let svc = self.clone();
            set.spawn(async move {
                let _ = svc.disconnect(&did).await;
            });
        }
        while set.join_next().await.is_some() {}
    }

    /// Synchronize live MQTT subscriptions after any add / edit / toggle / delete on a device.
    pub async fn sync_subscriptions(&self, device_id: &str) -> AppResult<MqttDeviceSummary> {
        let subs = self.storage.list_device_mqtt_subscriptions(device_id)?;
        let session = self.get_or_create_session(device_id)?;

        let desired: HashMap<String, u8> = subs
            .iter()
            .filter(|s| s.enabled)
            .map(|s| (s.topic_filter.clone(), s.qos))
            .collect();

        {
            let mut bufs = session.buffers.lock().unwrap();
            let valid_ids: HashSet<&str> = subs.iter().map(|s| s.id.as_str()).collect();
            bufs.groups.retain(|gid, _| valid_ids.contains(gid.as_str()));

            // Reset buffered messages for any group whose topic_filter changed so stale topics never mix in
            for sub in &subs {
                if let Some(prev_filter) = bufs.filter_snapshot.get(&sub.id) {
                    if prev_filter != &sub.topic_filter {
                        bufs.groups.remove(&sub.id);
                    }
                }
            }
            // Refresh direction tag on buffered messages when user flips up <-> down without changing filter
            for sub in &subs {
                if let Some(gbuf) = bufs.groups.get_mut(&sub.id) {
                    for sbuf in gbuf.subtopics.values_mut() {
                        for msg in &mut sbuf.messages {
                            if msg.direction != sub.direction {
                                let mut cloned = (**msg).clone();
                                cloned.direction = sub.direction.clone();
                                *msg = Arc::new(cloned);
                            }
                        }
                    }
                }
            }
            bufs.recompute_retained_totals();

            bufs.filter_snapshot = subs
                .iter()
                .map(|s| (s.id.clone(), s.topic_filter.clone()))
                .collect();
            bufs.subs = subs;
        }

        let active_conn = session.conn.lock().unwrap().clone();
        if let Some(conn) = active_conn {
            let current = conn.subscribed_filters.lock().unwrap().clone();
            for old_filter in current.keys() {
                if !desired.contains_key(old_filter) {
                    let _ = conn.client.unsubscribe(old_filter).await;
                }
            }
            for (new_filter, qos_u8) in &desired {
                if current.get(new_filter) != Some(qos_u8) {
                    let _ = conn.client.subscribe(new_filter, *qos_u8).await;
                }
            }
            *conn.subscribed_filters.lock().unwrap() = desired;
        }

        let summary = session.summary();
        self.sink.emit_summary(summary.clone());
        Ok(summary)
    }

    pub async fn test_broker(&self, input: MqttBrokerTestInput) -> MqttBrokerTestResult {
        let host = input.host.trim().to_string();
        let transport_kind =
            normalize_mqtt_transport(input.transport.as_deref(), input.use_tls.unwrap_or(false));
        let protocol_version = normalize_mqtt_protocol(input.protocol_version.as_deref());
        let ws_path = normalize_mqtt_ws_path(input.ws_path.as_deref());

        let client_id = input
            .client_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| {
                let suffix: u32 = rand::random::<u32>() % 1_000_000;
                format!("edgetools-probe-{suffix:06}")
            });

        if host.is_empty() || input.port == 0 {
            return MqttBrokerTestResult {
                ok: false,
                latency_ms: 0,
                protocol_version,
                transport: transport_kind,
                resolved_client_id: client_id,
                message: "请先填写有效的主机地址和端口".into(),
            };
        }

        let password = if input.clear_password.unwrap_or(false) {
            None
        } else if let Some(pw) = input.password.filter(|s| !s.is_empty()) {
            Some(pw)
        } else if let Some(bid) = input.broker_id.as_deref().filter(|s| !s.trim().is_empty()) {
            self.storage.get_mqtt_broker_password(bid).ok().flatten()
        } else {
            None
        };

        let via_ssh = input.via_device_ssh.unwrap_or(false);
        let (target_host, target_port, temp_fwd_id) = if via_ssh {
            let Some(dev_id) = input.device_id.as_deref().filter(|s| !s.trim().is_empty()) else {
                return MqttBrokerTestResult {
                    ok: false,
                    latency_ms: 0,
                    protocol_version,
                    transport: transport_kind,
                    resolved_client_id: client_id,
                    message: "开启 SSH 隧道转发时需要先在顶部选中一台目标设备".into(),
                };
            };
            match self
                .tunnels
                .ensure_forward(dev_id, ForwardPurpose::Mqtt, Some(&host), input.port)
                .await
            {
                Ok(fwd) => {
                    let fid = if fwd.is_direct_local {
                        None
                    } else {
                        Some(fwd.forward_id)
                    };
                    (fwd.local_host, fwd.local_port, fid)
                }
                Err(err) => {
                    return MqttBrokerTestResult {
                        ok: false,
                        latency_ms: 0,
                        protocol_version,
                        transport: transport_kind,
                        resolved_client_id: client_id,
                        message: format!("SSH 隧道建立失败: {err}"),
                    };
                }
            }
        } else {
            (host.clone(), input.port, None)
        };

        let synthetic = MqttBrokerRecord {
            id: input.broker_id.unwrap_or_default(),
            name: "probe".into(),
            host,
            port: input.port,
            client_id: client_id.clone(),
            protocol_version,
            transport: transport_kind.clone(),
            ws_path,
            username: input.username.unwrap_or_default().trim().to_string(),
            has_password: password.is_some(),
            use_tls: transport_kind == "tls" || transport_kind == "wss",
            tls_insecure: input.tls_insecure.unwrap_or(false),
            ca_cert_path: input.ca_cert_path.unwrap_or_default().trim().to_string(),
            client_cert_path: input.client_cert_path.unwrap_or_default().trim().to_string(),
            client_key_path: input.client_key_path.unwrap_or_default().trim().to_string(),
            via_device_ssh: via_ssh,
            keep_alive_secs: input.keep_alive_secs.unwrap_or(15).clamp(5, 3600),
            clean_session: input.clean_session.unwrap_or(true),
            is_default: false,
            created_at: String::new(),
            updated_at: String::new(),
        };

        let result = run_connection_test(&synthetic, password, client_id, &target_host, target_port).await;
        if let Some(fid) = temp_fwd_id.as_deref() {
            self.tunnels.close_forward(fid).await;
        }
        result
    }

    pub(super) fn get_connected_handle(&self, device_id: &str) -> AppResult<Arc<ActiveConnection>> {
        let session = self.sessions.lock().unwrap().get(device_id).cloned();
        let Some(sess) = session else {
            return Err(AppError::Offline("当前设备尚未连接 MQTT Broker".into()));
        };
        let conn = {
            let bufs = sess.buffers.lock().unwrap();
            if bufs.state != "connected" {
                None
            } else {
                sess.conn.lock().unwrap().clone()
            }
        };
        conn.ok_or_else(|| AppError::Offline("当前设备尚未连接 MQTT Broker".into()))
    }

    pub(super) fn is_conn_gen_live(&self, device_id: &str, expected_conn_gen: u64) -> bool {
        self.get_connected_handle(device_id)
            .is_ok_and(|c| c.conn_gen == expected_conn_gen)
    }

    pub(super) fn get_bound_connected_handle(
        &self,
        device_id: &str,
        expected_conn_gen: u64,
    ) -> AppResult<Arc<ActiveConnection>> {
        let conn = self.get_connected_handle(device_id)?;
        if conn.conn_gen != expected_conn_gen {
            return Err(AppError::Offline(
                "MQTT 连接已切换或重连，旧循环任务已自动停止".into(),
            ));
        }
        Ok(conn)
    }

    pub(super) async fn publish_on_conn(
        conn: &ActiveConnection,
        clean_topic: &str,
        rendered_payload: &str,
        qos: u8,
        retain: bool,
    ) -> AppResult<()> {
        conn.client
            .publish(clean_topic, qos.min(2), retain, rendered_payload.as_bytes())
            .await
            .map_err(|e| AppError::Io(format!("发布 MQTT 消息失败: {e}")))?;
        Ok(())
    }

    pub async fn publish(
        &self,
        device_id: &str,
        topic: &str,
        payload: &str,
        qos: u8,
        retain: bool,
    ) -> AppResult<()> {
        let clean_topic = periodic::validate_publish_topic(topic)?;
        let conn = self.get_connected_handle(device_id)?;
        let next_seq = {
            let mut map = self.single_publish_seq.lock().unwrap();
            let entry = map.entry(device_id.to_string()).or_insert(0);
            *entry = entry.saturating_add(1);
            *entry
        };
        let rendered = render_publish_template(payload, next_seq);
        Self::publish_on_conn(&conn, clean_topic, &rendered, qos, retain).await
    }

    pub fn format_broker_label(broker: &MqttBrokerRecord) -> String {
        format!("{} ({}:{})", broker.name, broker.host, broker.port)
    }
}

fn floor_char_boundary_utf8(bytes: &[u8], max_len: usize) -> &[u8] {
    let end = bytes.len().min(max_len);
    for back in 0..=3usize {
        if end < back {
            break;
        }
        let slice = &bytes[..end - back];
        if std::str::from_utf8(slice).is_ok() {
            return slice;
        }
    }
    &bytes[..end]
}

fn truncate_utf8_str(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn compact_json_value(val: serde_json::Value, depth: usize) -> serde_json::Value {
    const MAX_ARRAY_PREVIEW_ITEMS: usize = 2;
    const ARRAY_FOLD_THRESHOLD: usize = 8;
    const MAX_OBJECT_KEYS: usize = 32;
    const MAX_STRING_BYTES: usize = 384;
    const MAX_DEPTH: usize = 5;

    match val {
        serde_json::Value::String(s) => {
            if s.len() > MAX_STRING_BYTES {
                let head = truncate_utf8_str(&s, 180);
                serde_json::Value::String(format!("{head}… [已省略 {} 字节]", s.len()))
            } else {
                serde_json::Value::String(s)
            }
        }
        serde_json::Value::Array(items) => {
            let total = items.len();
            if total > ARRAY_FOLD_THRESHOLD {
                if depth >= MAX_DEPTH {
                    return serde_json::Value::String(format!("[已折叠数组 · 共 {total} 项]"));
                }
                let mut out = Vec::with_capacity(MAX_ARRAY_PREVIEW_ITEMS + 1);
                for item in items.into_iter().take(MAX_ARRAY_PREVIEW_ITEMS) {
                    out.push(compact_json_value(item, depth + 1));
                }
                out.push(serde_json::Value::String(format!(
                    "… 其余 {} 项已折叠（共 {} 项）",
                    total.saturating_sub(MAX_ARRAY_PREVIEW_ITEMS),
                    total
                )));
                serde_json::Value::Array(out)
            } else if depth >= MAX_DEPTH {
                serde_json::Value::String(format!("[数组 · {total} 项]"))
            } else {
                serde_json::Value::Array(
                    items
                        .into_iter()
                        .map(|item| compact_json_value(item, depth + 1))
                        .collect(),
                )
            }
        }
        serde_json::Value::Object(map) => {
            if depth >= MAX_DEPTH {
                return serde_json::Value::String(format!("{{对象 · {} 个字段}}", map.len()));
            }
            let total_keys = map.len();
            let mut out = serde_json::Map::with_capacity(total_keys.min(MAX_OBJECT_KEYS + 1));
            for (k, v) in map.into_iter().take(MAX_OBJECT_KEYS) {
                out.insert(k, compact_json_value(v, depth + 1));
            }
            if total_keys > MAX_OBJECT_KEYS {
                out.insert(
                    "…".into(),
                    serde_json::Value::String(format!(
                        "其余 {} 个字段已折叠",
                        total_keys - MAX_OBJECT_KEYS
                    )),
                );
            }
            serde_json::Value::Object(out)
        }
        other => other,
    }
}

fn build_compact_json_preview(raw: &str) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    let compacted = compact_json_value(parsed, 0);
    let encoded = serde_json::to_string(&compacted).ok()?;
    if encoded.len() <= STREAM_INLINE_PAYLOAD_LIMIT {
        Some(encoded)
    } else {
        None
    }
}

/// Produce a lightweight stream record for list rendering.
/// Normal messages (`<= 12KB`) pass through untouched; huge payloads (e.g. LiDAR point clouds)
/// are compacted into structural JSON previews with `payload_truncated = true` while the full
/// original payload remains in Rust's ring buffer for on-demand fetch / copy / export.
fn to_stream_record(rec: &MqttMessageRecord) -> MqttMessageRecord {
    if rec.payload.len() <= STREAM_INLINE_PAYLOAD_LIMIT {
        return rec.clone();
    }
    let mut out = rec.clone();
    out.payload_truncated = true;
    if !rec.is_binary && rec.is_json {
        if let Some(compact) = build_compact_json_preview(&rec.payload) {
            out.payload = compact;
            return out;
        }
    }
    let head = truncate_utf8_str(&rec.payload, STREAM_TEXT_PREVIEW_BYTES);
    out.payload = format!(
        "{head}\n… [大数据已折叠，原始大小 {} 字节 · 点击复制或展开完整内容]",
        rec.size_bytes
    );
    out.is_json = false;
    out
}

fn decode_payload(bytes: &[u8]) -> (String, bool, bool) {
    if bytes.is_empty() {
        return (String::new(), false, false);
    }
    if bytes.len() > MAX_PAYLOAD_DISPLAY_BYTES {
        let truncated = floor_char_boundary_utf8(bytes, MAX_PAYLOAD_DISPLAY_BYTES);
        match std::str::from_utf8(truncated) {
            Ok(s) => {
                return (
                    format!(
                        "{s}\n... [已截断，原始大小 {} 字节]",
                        bytes.len()
                    ),
                    false,
                    false,
                );
            }
            Err(_) => {
                return (
                    format!(
                        "{} ... [二进制数据，共 {} 字节]",
                        to_hex_preview(&bytes[..bytes.len().min(2048)]),
                        bytes.len()
                    ),
                    true,
                    false,
                );
            }
        }
    }

    match std::str::from_utf8(bytes) {
        Ok(s) => {
            let trimmed = s.trim();
            let looks_json = (trimmed.starts_with('{') && trimmed.ends_with('}'))
                || (trimmed.starts_with('[') && trimmed.ends_with(']'));
            // Fast path for huge payloads (>64KB): skip full-tree validation on every ingest packet;
            // `to_stream_record` validates & compacts lazily only when streamed to the UI.
            let is_json = if !looks_json {
                false
            } else if trimmed.len() > 64 * 1024 {
                true
            } else {
                serde_json::from_str::<serde::de::IgnoredAny>(trimmed).is_ok()
            };
            (s.to_string(), false, is_json)
        }
        Err(_) => (to_hex_preview(bytes), true, false),
    }
}

fn to_hex_preview(bytes: &[u8]) -> String {
    let cap = bytes.len().min(4096);
    let mut out = String::with_capacity(cap * 3);
    for (idx, b) in bytes[..cap].iter().enumerate() {
        if idx > 0 {
            out.push(if idx % 16 == 0 { '\n' } else { ' ' });
        }
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02X}");
    }
    if bytes.len() > cap {
        out.push_str(&format!("\n... (+{} bytes)", bytes.len() - cap));
    }
    out
}

/// MQTT 3.1.1 §4.7 compliant zero-allocation topic matcher (`+` single-level, `#` multi-level).
pub fn mqtt_topic_matches(filter: &str, topic: &str) -> bool {
    if filter.is_empty() || topic.is_empty() {
        return false;
    }
    // §4.7.2: Topics starting with `$` must NOT match root wildcards `#` or `+`
    if topic.starts_with('$') && (filter.starts_with('#') || filter.starts_with('+')) {
        return false;
    }

    let mut f_iter = filter.split('/');
    let mut t_iter = topic.split('/');

    while let Some(fp) = f_iter.next() {
        if fp == "#" {
            // `#` must be the final segment in a valid MQTT filter
            return f_iter.next().is_none();
        }
        let Some(tp) = t_iter.next() else {
            return false;
        };
        if fp != "+" && fp != tp {
            return false;
        }
    }

    t_iter.next().is_none()
}

/// Extract a crisp relative sub-topic name beneath a subscription group filter.
/// Example:
/// - filter: `/device/acme/robot-v1/SN000001/#`
/// - topic:  `/device/acme/robot-v1/SN000001/heartbeat`
///
/// Result: `"heartbeat"`
pub fn extract_subtopic_name(filter: &str, topic: &str) -> String {
    if filter == "#" {
        return topic.trim_start_matches('/').to_string();
    }
    if let Some(prefix) = filter.strip_suffix("/#") {
        if let Some(rest) = topic.strip_prefix(prefix) {
            let trimmed = rest.trim_start_matches('/');
            return if trimmed.is_empty() {
                "(root)".to_string()
            } else {
                trimmed.to_string()
            };
        }
    }
    if filter.contains('+') {
        let f_parts: Vec<&str> = filter.split('/').collect();
        let t_parts: Vec<&str> = topic.split('/').collect();
        let mut wildcards = Vec::new();
        for (i, fp) in f_parts.iter().enumerate() {
            if *fp == "+" {
                if let Some(tp) = t_parts.get(i) {
                    wildcards.push(*tp);
                }
            } else if *fp == "#" {
                if i < t_parts.len() {
                    wildcards.extend_from_slice(&t_parts[i..]);
                }
                break;
            }
        }
        if !wildcards.is_empty() {
            return wildcards.join("/");
        }
    }
    topic
        .rsplit('/')
        .find(|s| !s.is_empty())
        .unwrap_or(topic)
        .to_string()
}

fn format_ts_local_ms(ts_ms: i64) -> String {
    use chrono::{Local, TimeZone};
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%Y-%m-%d %H:%M:%S%.3f").to_string())
        .unwrap_or_else(|| ts_ms.to_string())
}

fn format_export_content(
    arcs: &[Arc<MqttMessageRecord>],
    is_log: bool,
    device_name: &str,
    broker_label: &str,
    state_str: &str,
    total_received: u64,
) -> String {
    use std::fmt::Write;

    if is_log {
        let mut out = String::with_capacity(arcs.len().saturating_mul(256) + 256);
        let now_str = format_ts_local_ms(chrono::Utc::now().timestamp_millis());
        let _ = writeln!(&mut out, "# Edge Tools MQTT History Export");
        let _ = writeln!(&mut out, "# Exported At : {now_str}");
        let _ = writeln!(&mut out, "# Device      : {device_name}");
        if !broker_label.is_empty() {
            let _ = writeln!(&mut out, "# Broker      : {broker_label}");
        }
        let _ = writeln!(
            &mut out,
            "# State       : {state_str} | Exported: {} msgs (Session Total: {total_received})",
            arcs.len()
        );
        if let (Some(first), Some(last)) = (arcs.first(), arcs.last()) {
            let _ = writeln!(
                &mut out,
                "# Time Range  : {} ~ {}",
                format_ts_local_ms(first.timestamp_ms),
                format_ts_local_ms(last.timestamp_ms)
            );
        }
        let _ = writeln!(&mut out, "# ------------------------------------------------------------\n");

        for m in arcs {
            let lane = if m.direction == "down" { "A" } else { "B" };
            let time = format_ts_local_ms(m.timestamp_ms);
            let retain_tag = if m.retain { ", retain" } else { "" };
            let _ = writeln!(
                &mut out,
                "[{time}] [{lane}] {} (QoS {}{retain_tag}, {}B)",
                m.topic, m.qos, m.size_bytes
            );
            if m.is_json && !m.is_binary {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&m.payload) {
                    if let Ok(pretty) = serde_json::to_string_pretty(&val) {
                        out.push_str(&pretty);
                        out.push_str("\n\n");
                        continue;
                    }
                }
            }
            out.push_str(&m.payload);
            out.push_str("\n\n");
        }
        return out;
    }

    let mut out = String::with_capacity(arcs.len().saturating_mul(200));
    for m in arcs {
        let payload_val: serde_json::Value = if m.is_json && !m.is_binary {
            serde_json::from_str(&m.payload)
                .unwrap_or_else(|_| serde_json::Value::String(m.payload.clone()))
        } else {
            serde_json::Value::String(m.payload.clone())
        };
        let row = serde_json::json!({
            "seq": m.seq,
            "timestampMs": m.timestamp_ms,
            "timestamp": format_ts_local_ms(m.timestamp_ms),
            "channel": if m.direction == "down" { "A" } else { "B" },
            "topic": m.topic,
            "subtopic": m.subtopic,
            "qos": m.qos,
            "retain": m.retain,
            "sizeBytes": m.size_bytes,
            "payload": payload_val,
        });
        if let Ok(line) = serde_json::to_string(&row) {
            out.push_str(&line);
            out.push('\n');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mqtt_wildcard_matching_and_subtopic_extraction() {
        let filter = "/device/acme/robot-v1/SN000001/#";
        assert!(mqtt_topic_matches(
            filter,
            "/device/acme/robot-v1/SN000001/heartbeat"
        ));
        assert!(mqtt_topic_matches(
            filter,
            "/device/acme/robot-v1/SN000001/mappingLocation/status"
        ));
        assert!(!mqtt_topic_matches(
            filter,
            "/device/acme/robot-v1/OTHER_SN/heartbeat"
        ));
        assert!(mqtt_topic_matches("/acme/+/inspection", "/acme/sn01/inspection"));
        assert!(!mqtt_topic_matches("#", "$SYS/broker/uptime"));

        assert_eq!(
            extract_subtopic_name(
                filter,
                "/device/acme/robot-v1/SN000001/heartbeat"
            ),
            "heartbeat"
        );
        assert_eq!(
            extract_subtopic_name(
                filter,
                "/device/acme/robot-v1/SN000001/mappingLocation/status"
            ),
            "mappingLocation/status"
        );
        assert_eq!(
            extract_subtopic_name("/acme/+/vehicle_video", "/acme/G1/vehicle_video"),
            "G1"
        );
    }

    #[test]
    fn per_subtopic_ring_buffer_preserves_rare_topics_under_heartbeat_flood() {
        let sub = MqttSubscriptionRecord {
            id: "sub-1".into(),
            device_id: "dev-1".into(),
            alias: "主设备".into(),
            topic_filter: "/device/acme/robot/#".into(),
            direction: "up".into(),
            qos: 0,
            color: "#11847b".into(),
            enabled: true,
            sort_order: 0,
            created_at: String::new(),
        };
        let mut bufs = SessionBuffers::new(vec![sub]);

        // Rare algorithm message arrives first
        bufs.ingest(
            "/device/acme/robot/algorithm",
            br#"{"code":0,"algo":"slam"}"#,
            0,
            false,
            1000,
        );

        // Flood 1500 high-frequency heartbeat messages (> GROUP_TIMELINE_CAP = 1200!)
        for i in 0..1500_i64 {
            bufs.ingest(
                "/device/acme/robot/heartbeat",
                format!(r#"{{"seq":{i}}}"#).as_bytes(),
                0,
                false,
                2000 + i,
            );
        }

        let summary = bufs.build_summary("dev-1");
        assert_eq!(summary.total_received, 1501);
        assert_eq!(summary.groups[0].subtopics.len(), 2);
        assert_eq!(summary.groups[0].subtopics[0].subtopic, "algorithm");
        assert_eq!(summary.groups[0].subtopics[0].total_count, 1);
        assert_eq!(summary.groups[0].subtopics[0].buffered_count, 1);
        assert_eq!(summary.groups[0].subtopics[1].subtopic, "heartbeat");
        assert_eq!(summary.groups[0].subtopics[1].total_count, 1500);
        assert_eq!(summary.groups[0].subtopics[1].buffered_count, PER_SUBTOPIC_CAP);

        // Rare algorithm message is still 100% intact!
        let algo_page = bufs.query_messages("sub-1", Some("algorithm"), &HashSet::new(), 0, 50);
        assert_eq!(algo_page.messages.len(), 1);
        assert!(algo_page.messages[0].is_json);
        assert_eq!(algo_page.messages[0].direction, "up");
        assert!(algo_page.messages[0].payload.contains("slam"));

        // Even after 1500 heartbeats overflow GROUP_TIMELINE_CAP, muting heartbeat STILL surfaces algorithm!
        let mut muted = HashSet::new();
        muted.insert("heartbeat".to_string());
        let group_page = bufs.query_messages("sub-1", None, &muted, 0, 50);
        assert_eq!(group_page.messages.len(), 1);
        assert_eq!(group_page.messages[0].subtopic, "algorithm");
    }

    #[test]
    fn merged_bidirectional_stream_orders_down_and_up_by_seq_and_supports_composite_mute() {
        let sub_down = MqttSubscriptionRecord {
            id: "sub-down".into(),
            device_id: "dev-1".into(),
            alias: "平台下发".into(),
            topic_filter: "/platform/GO2/#".into(),
            direction: "down".into(),
            qos: 0,
            color: "#3b6ff0".into(),
            enabled: true,
            sort_order: 0,
            created_at: String::new(),
        };
        let sub_up = MqttSubscriptionRecord {
            id: "sub-up".into(),
            device_id: "dev-1".into(),
            alias: "设备上报".into(),
            topic_filter: "/device/GO2/#".into(),
            direction: "up".into(),
            qos: 0,
            color: "#11847b".into(),
            enabled: true,
            sort_order: 1,
            created_at: String::new(),
        };
        let mut bufs = SessionBuffers::new(vec![sub_down, sub_up]);

        bufs.ingest("/platform/GO2/cmd", br#"{"reqId":"1"}"#, 0, false, 1000);
        bufs.ingest("/device/GO2/heartbeat", br#"{"seq":1}"#, 0, false, 1050);
        bufs.ingest("/device/GO2/ack", br#"{"reqId":"1","ok":true}"#, 0, false, 1100);

        let all_ids = vec!["sub-down".to_string(), "sub-up".to_string()];
        let mut muted = HashSet::new();
        muted.insert("sub-up\0heartbeat".to_string());

        let page = bufs.query_stream_messages(&all_ids, None, &muted, 0, 50);
        assert_eq!(page.messages.len(), 2);
        assert_eq!(page.messages[0].direction, "down");
        assert_eq!(page.messages[0].subtopic, "cmd");
        assert_eq!(page.messages[1].direction, "up");
        assert_eq!(page.messages[1].subtopic, "ack");
        assert!(page.messages[0].seq < page.messages[1].seq);
    }

    #[test]
    fn device_budget_caps_memory_and_preserves_rare_topics_under_flood() {
        let sub = MqttSubscriptionRecord {
            id: "sub-all".into(),
            device_id: "dev-1".into(),
            alias: "all".into(),
            topic_filter: "robot/#".into(),
            direction: "up".into(),
            qos: 0,
            color: "#11847b".into(),
            enabled: true,
            sort_order: 0,
            created_at: String::new(),
        };
        let mut bufs = SessionBuffers::new(vec![sub]);

        // 1 rare critical message first
        bufs.ingest("robot/critical/fault", br#"{"fault":"E42"}"#, 0, false, 100);

        // Flood 80 heavy subtopics with 8KB payloads (~40MB+ raw) to trigger device byte cap
        let big = format!("{{\"pad\":\"{}\"}}", "a".repeat(8000));
        for i in 0..8000usize {
            let topic = format!("robot/heavy/ch{:02}", i % 80);
            bufs.ingest(&topic, big.as_bytes(), 0, false, 200 + i as i64);
        }

        assert!(bufs.retained_bytes <= DEVICE_MAX_BUFFER_BYTES);
        assert!(bufs.retained_msgs <= DEVICE_MAX_RETAINED_MSGS);
        let crit = bufs.query_messages("sub-all", Some("critical/fault"), &HashSet::new(), 0, 10);
        assert_eq!(crit.messages.len(), 1);
        assert!(crit.messages[0].payload.contains("E42"));
    }

    #[test]
    fn policy_update_trims_buffers_and_batch_clear_isolates_subtopics() {
        let sub = MqttSubscriptionRecord {
            id: "sub-1".into(),
            device_id: "dev-1".into(),
            alias: "robot".into(),
            topic_filter: "robot/#".into(),
            direction: "up".into(),
            qos: 0,
            color: "#11847b".into(),
            enabled: true,
            sort_order: 0,
            created_at: String::new(),
        };
        let mut bufs = SessionBuffers::new(vec![sub]);
        for i in 0..300 {
            bufs.ingest("robot/heartbeat", format!(r#"{{"i":{i}}}"#).as_bytes(), 0, false, 1000 + i);
            bufs.ingest("robot/state", format!(r#"{{"s":{i}}}"#).as_bytes(), 0, false, 1000 + i);
        }

        // Exact subtopic query strictly isolates to that subtopic
        let state_page = bufs.query_stream_messages(
            &["sub-1".to_string()],
            Some("state"),
            &HashSet::new(),
            0,
            500,
        );
        assert_eq!(state_page.messages.len(), 300);
        assert!(state_page.messages.iter().all(|m| m.subtopic == "state"));

        // Lowering per_subtopic_cap trims existing buffers immediately
        bufs.apply_policy(MqttBufferPolicy {
            per_subtopic_cap: 120,
            max_buffer_bytes: 16 * 1024 * 1024,
            clear_on_reconnect: true,
        });
        let summary = bufs.build_summary("dev-1");
        assert_eq!(summary.per_subtopic_cap, 120);
        assert_eq!(summary.retained_msgs, 240);
        assert!(summary.retained_bytes > 0);

        // Export content formats cleanly for both jsonl & log
        let arcs = bufs.collect_export_arcs(
            &[],
            None,
            &[MqttSubtopicTarget {
                group_id: "sub-1".into(),
                subtopic: "state".into(),
            }],
        );
        assert_eq!(arcs.len(), 120);
        let jsonl = format_export_content(&arcs, false, "Go2-01", "broker:1883", "connected", 600);
        assert_eq!(jsonl.lines().count(), 120);
        let log_txt = format_export_content(&arcs, true, "Go2-01", "broker:1883", "connected", 600);
        assert!(log_txt.contains("# Device      : Go2-01"));
        assert!(log_txt.contains("robot/state"));

        // Batch clear removes only selected subtopic
        bufs.clear_batch(&[MqttSubtopicTarget {
            group_id: "sub-1".into(),
            subtopic: "heartbeat".into(),
        }]);
        let after = bufs.build_summary("dev-1");
        assert_eq!(after.groups[0].subtopics.len(), 1);
        assert_eq!(after.groups[0].subtopics[0].subtopic, "state");
    }

    #[test]
    fn compacts_large_pointcloud_json_for_stream_while_preserving_full_payload_lookup() {
        let sub = MqttSubscriptionRecord {
            id: "sub-pc".into(),
            device_id: "dev-1".into(),
            topic_filter: "robot/#".into(),
            direction: "up".into(),
            alias: "Device".into(),
            color: "#11847b".into(),
            qos: 0,
            enabled: true,
            sort_order: 0,
            created_at: String::new(),
        };
        let mut bufs = SessionBuffers::new(vec![sub]);
        let points: Vec<[f64; 3]> = (0..1500).map(|i| [i as f64 * 0.1, 1.25, -0.5]).collect();
        let raw_json = serde_json::json!({
            "timestamp": 1733200000123i64,
            "status": "ok",
            "pose": { "x": 1.2, "y": 3.4, "yaw": 0.5 },
            "points": points
        })
        .to_string();
        assert!(raw_json.len() > STREAM_INLINE_PAYLOAD_LIMIT);

        assert!(bufs.ingest("robot/mappinglocation", raw_json.as_bytes(), 0, false, 5_000));
        let (arcs, _, _, _, _) = bufs.query_stream_arcs(
            &["sub-pc".into()],
            Some("mappinglocation"),
            &HashSet::new(),
            0,
            50,
        );
        assert_eq!(arcs.len(), 1);
        let streamed = to_stream_record(&arcs[0]);
        assert!(streamed.payload_truncated);
        assert!(streamed.is_json);
        assert!(streamed.payload.len() <= STREAM_INLINE_PAYLOAD_LIMIT);
        assert!(streamed.payload.contains("\"status\":\"ok\""));
        assert!(streamed.payload.contains("已折叠"));

        // Full uncompacted payload remains retrievable by seq
        let full = bufs.find_payload_by_seq(arcs[0].seq).expect("full payload");
        assert_eq!(full.len(), raw_json.len());
    }
}
