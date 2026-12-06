use crate::ssh::SshConnection;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub(super) const STREAM_BUF_SIZE: usize = 512 * 1024;
pub(super) const TAR_CHUNK_SIZE: usize = 256 * 1024;
pub(super) const SMALL_FILE_BYTES: u64 = 256 * 1024;
pub(super) const TAR_GZIP_MIN_FILES: usize = 8;
/// Max concurrent active transfer/extract jobs touching the same endpoint (device or local).
/// Additional jobs wait cleanly in `Queued` state instead of thrashing embedded disk/CPU/link.
pub(super) const MAX_CONCURRENT_PER_ENDPOINT: usize = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransferJobKind {
    #[default]
    Transfer,
    Extract,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransferState {
    Queued,
    Running,
    Done,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferJob {
    pub id: String,
    #[serde(default)]
    pub job_kind: TransferJobKind,
    pub label: String,
    pub src_label: String,
    pub dst_label: String,
    #[serde(default)]
    pub dst_endpoint_key: String,
    #[serde(default)]
    pub dst_dir: String,
    #[serde(default)]
    pub item_names: Vec<String>,
    #[serde(default)]
    pub transport_mode: Option<String>,
    pub state: TransferState,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub speed_bps: u64,
    pub error: Option<String>,
    pub created_at: String,
}

pub trait TransferEventSink: Send + Sync + 'static {
    fn emit_job(&self, job: TransferJob);
}

#[derive(Default)]
pub struct NoopTransferSink;

impl TransferEventSink for NoopTransferSink {
    fn emit_job(&self, _job: TransferJob) {}
}

pub(super) struct JobEntry {
    pub(super) job: TransferJob,
    pub(super) cancel: CancellationToken,
}

pub(super) enum ResolvedEndpoint {
    Local,
    Ssh {
        device_id: String,
        conn: Arc<SshConnection>,
    },
}

pub(super) fn is_permission_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("permission denied")
        || lower.contains("operation not permitted")
        || lower.contains("read-only file system")
        || lower.contains("cannot create")
        || lower.contains("access is denied")
        || lower.contains("eacces")
        || lower.contains("eperm")
}

/// Sliding-window (~2s) + EWMA real-time throughput estimator.
/// Unlike cumulative `done / total_elapsed`, immediately reflects stalls or link slowdowns
/// during multi-gigabyte (e.g. 100 GB) transfers.
pub(super) struct SpeedTracker {
    samples: VecDeque<(Instant, u64)>,
    ewma_bps: f64,
    initialized: bool,
}

impl SpeedTracker {
    const WINDOW: Duration = Duration::from_secs(2);

    pub(super) fn new() -> Self {
        let mut samples = VecDeque::with_capacity(24);
        samples.push_back((Instant::now(), 0));
        Self {
            samples,
            ewma_bps: 0.0,
            initialized: false,
        }
    }

    pub(super) fn sample(&mut self, bytes_done: u64) -> u64 {
        self.sample_at(Instant::now(), bytes_done)
    }

    pub(super) fn sample_at(&mut self, now: Instant, bytes_done: u64) -> u64 {
        while self.samples.len() > 1 {
            if let Some((oldest_t, _)) = self.samples.front() {
                if now.saturating_duration_since(*oldest_t) > Self::WINDOW {
                    self.samples.pop_front();
                    continue;
                }
            }
            break;
        }
        let (base_t, base_bytes) = self.samples.front().copied().unwrap_or((now, 0));
        let dt = now.saturating_duration_since(base_t).as_secs_f64();
        let delta = bytes_done.saturating_sub(base_bytes);
        let inst_bps = if dt >= 0.05 {
            delta as f64 / dt
        } else {
            self.ewma_bps
        };

        if !self.initialized {
            self.ewma_bps = inst_bps;
            self.initialized = dt >= 0.05;
        } else if delta == 0 && dt >= 1.8 {
            self.ewma_bps = 0.0;
        } else {
            // Smooth visual jitter while reacting within ~1s to real speed drops
            self.ewma_bps = 0.35 * inst_bps + 0.65 * self.ewma_bps;
        }

        self.samples.push_back((now, bytes_done));
        self.ewma_bps.max(0.0).round() as u64
    }
}

#[allow(dead_code)]
pub(super) fn compute_speed(done: u64, started: Instant) -> u64 {
    let elapsed = started.elapsed().as_secs_f64().max(0.05);
    (done as f64 / elapsed) as u64
}

pub(super) fn join_remote(dir: &str, name: &str) -> String {
    let clean = dir.trim_end_matches('/');
    if clean.is_empty() {
        format!("/{name}")
    } else {
        format!("{clean}/{name}")
    }
}

pub(super) fn extract_basename(raw: &str) -> String {
    let trimmed = raw.trim_end_matches(['/', '\\']);
    if let Some(idx) = trimmed.rfind(['/', '\\']) {
        let tail = &trimmed[idx + 1..];
        if !tail.is_empty() {
            return tail.to_string();
        }
    }
    if trimmed.is_empty() {
        "file".into()
    } else {
        trimmed.to_string()
    }
}

pub(super) fn paths_share_parent(paths: &[String]) -> bool {
    let mut parent: Option<&str> = None;
    for p in paths {
        let trimmed = p.trim_end_matches(['/', '\\']);
        let cur = match trimmed.rfind(['/', '\\']) {
            Some(0) => "/",
            Some(i) => &trimmed[..i],
            None => "",
        };
        match parent {
            None => parent = Some(cur),
            Some(prev) if prev != cur => return false,
            _ => {}
        }
    }
    true
}

pub(super) fn split_remote_common_parent(paths: &[String]) -> Option<(String, Vec<String>)> {
    if paths.is_empty() {
        return None;
    }
    let mut common_parent: Option<String> = None;
    let mut names = Vec::with_capacity(paths.len());
    for p in paths {
        let trimmed = p.trim_end_matches('/');
        let (par, name) = match trimmed.rfind('/') {
            Some(0) => ("/".to_string(), trimmed[1..].to_string()),
            Some(i) => (trimmed[..i].to_string(), trimmed[i + 1..].to_string()),
            None => return None,
        };
        if name.is_empty() || name == "." || name == ".." {
            return None;
        }
        match &common_parent {
            None => common_parent = Some(par),
            Some(prev) if prev != &par => return None,
            _ => {}
        }
        names.push(name);
    }
    Some((common_parent?, names))
}
