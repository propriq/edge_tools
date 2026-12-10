mod direct;
mod download;
mod extract;
mod local_ops;
mod model;
mod queue;
mod relay;
mod remote_ops;
mod tar_codec;
mod tar_stream;
mod upload;

#[cfg(test)]
mod tests;

pub use model::{NoopTransferSink, TransferEventSink, TransferJob, TransferJobKind, TransferState};

use crate::files::service::FileEndpoint;
use crate::runtime::DeviceRuntimeManager;
use model::{extract_basename, paths_share_parent, JobEntry, MAX_CONCURRENT_PER_ENDPOINT};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::sync::Semaphore;

fn normalize_dst_dir(dir: &str) -> String {
    let unified = dir.trim().replace('\\', "/");
    if unified == "/" {
        return "/".to_string();
    }
    unified.trim_end_matches('/').to_string()
}

fn endpoint_key(ep: &FileEndpoint) -> String {
    match ep {
        FileEndpoint::Local => "local".to_string(),
        FileEndpoint::Device { device_id } => device_id.clone(),
    }
}

#[derive(Clone)]
pub struct TransferManager {
    runtime: DeviceRuntimeManager,
    sink: Arc<dyn TransferEventSink>,
    jobs: Arc<Mutex<HashMap<String, JobEntry>>>,
    endpoint_slots: Arc<Mutex<HashMap<String, Arc<Semaphore>>>>,
}

impl TransferManager {
    pub fn new(runtime: DeviceRuntimeManager, sink: Arc<dyn TransferEventSink>) -> Self {
        Self {
            runtime,
            sink,
            jobs: Arc::new(Mutex::new(HashMap::new())),
            endpoint_slots: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub(super) fn endpoint_semaphore(&self, key: &str) -> Arc<Semaphore> {
        let mut guard = self.endpoint_slots.lock().unwrap();
        Arc::clone(
            guard
                .entry(key.to_string())
                .or_insert_with(|| Arc::new(Semaphore::new(MAX_CONCURRENT_PER_ENDPOINT))),
        )
    }

    pub fn list_jobs(&self) -> Vec<TransferJob> {
        let guard = self.jobs.lock().unwrap();
        let mut list: Vec<_> = guard.values().map(|e| e.job.clone()).collect();
        list.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        list
    }

    pub fn cancel_job(&self, job_id: &str) -> bool {
        let mut guard = self.jobs.lock().unwrap();
        if let Some(entry) = guard.get_mut(job_id) {
            entry.cancel.cancel();
            if matches!(
                entry.job.state,
                TransferState::Queued | TransferState::Running
            ) {
                entry.job.state = TransferState::Cancelled;
                self.sink.emit_job(entry.job.clone());
            }
            return true;
        }
        false
    }

    pub fn cancel_all(&self) {
        let mut guard = self.jobs.lock().unwrap();
        for entry in guard.values_mut() {
            entry.cancel.cancel();
            if matches!(
                entry.job.state,
                TransferState::Queued | TransferState::Running
            ) {
                entry.job.state = TransferState::Cancelled;
            }
        }
    }

    pub fn dismiss_job(&self, job_id: &str) -> bool {
        let mut guard = self.jobs.lock().unwrap();
        let can_remove = guard
            .get(job_id)
            .map(|e| {
                !matches!(
                    e.job.state,
                    TransferState::Queued | TransferState::Running
                )
            })
            .unwrap_or(false);
        if can_remove {
            guard.remove(job_id);
            return true;
        }
        false
    }

    pub fn clear_finished(&self) {
        let mut guard = self.jobs.lock().unwrap();
        guard.retain(|_, e| {
            matches!(
                e.job.state,
                TransferState::Queued | TransferState::Running
            )
        });
    }

    /// Smart batch entry point:
    /// - 1 item -> single job (auto-detects regular file vs recursive directory)
    /// - `>=3` items (or multi-item selection sharing a parent dir) -> 1 unified streaming tar batch job
    ///   so dozens/hundreds of small files fly over a single SSH stream instead of per-file RTTs.
    /// - Automatically skips items already queued/running to the exact same `(dst_endpoint, dst_dir, name)`
    ///   so accidental double-drops never split bandwidth or race on the same destination file.
    pub fn start_transfer_batch(
        &self,
        src: FileEndpoint,
        src_paths: Vec<String>,
        dst: FileEndpoint,
        dst_dir: String,
        src_label: String,
        dst_label: String,
    ) -> Vec<TransferJob> {
        let dst_ep = endpoint_key(&dst);
        let norm_dst = normalize_dst_dir(&dst_dir);
        let active_names: HashSet<String> = {
            let guard = self.jobs.lock().unwrap();
            guard
                .values()
                .filter(|e| {
                    matches!(e.job.state, TransferState::Queued | TransferState::Running)
                        && e.job.dst_endpoint_key == dst_ep
                        && normalize_dst_dir(&e.job.dst_dir) == norm_dst
                })
                .flat_map(|e| e.job.item_names.iter().cloned())
                .collect()
        };

        let mut seen_batch = HashSet::new();
        let clean: Vec<String> = src_paths
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .filter(|s| {
                let name = extract_basename(s);
                !active_names.contains(&name) && seen_batch.insert(name)
            })
            .collect();
        if clean.is_empty() {
            return Vec::new();
        }
        if clean.len() == 1 {
            return vec![self.enqueue_job(src, clean, dst, dst_dir, src_label, dst_label)];
        }
        // Group multi-item selections into one fast streaming batch when they share a parent directory
        if clean.len() >= 3 || paths_share_parent(&clean) {
            return vec![self.enqueue_job(src, clean, dst, dst_dir, src_label, dst_label)];
        }
        clean
            .into_iter()
            .map(|p| {
                self.enqueue_job(
                    src.clone(),
                    vec![p],
                    dst.clone(),
                    dst_dir.clone(),
                    src_label.clone(),
                    dst_label.clone(),
                )
            })
            .collect()
    }

    /// Enqueue a single-path transfer (supports both regular files and recursive directories).
    pub fn start_transfer(
        &self,
        src: FileEndpoint,
        src_path: String,
        dst: FileEndpoint,
        dst_dir: String,
        src_label: String,
        dst_label: String,
    ) -> TransferJob {
        self.enqueue_job(src, vec![src_path], dst, dst_dir, src_label, dst_label)
    }

    /// Parallel multi-device file/directory broadcast (files ONLY — never executes arbitrary user scripts).
    pub fn broadcast_files(
        &self,
        src: FileEndpoint,
        src_paths: Vec<String>,
        targets: Vec<(String, String, String)>, // (device_id, device_name, dst_dir)
        src_label: String,
    ) -> Vec<TransferJob> {
        let mut jobs = Vec::new();
        for (dev_id, dev_name, dst_dir) in targets {
            let batch = self.start_transfer_batch(
                src.clone(),
                src_paths.clone(),
                FileEndpoint::Device {
                    device_id: dev_id.clone(),
                },
                dst_dir,
                src_label.clone(),
                dev_name,
            );
            jobs.extend(batch);
        }
        jobs
    }
}
