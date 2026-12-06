use super::model::{
    extract_basename, JobEntry, ResolvedEndpoint, TransferJob, TransferJobKind, TransferState,
};
use super::{endpoint_key, TransferManager};
use crate::error::{AppError, AppResult};
use crate::files::service::FileEndpoint;
use crate::runtime::{DeviceTransport, LeaseKind};
use std::time::Duration;
use tokio::sync::OwnedSemaphorePermit;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

impl TransferManager {
    pub(super) fn enqueue_job(
        &self,
        src: FileEndpoint,
        src_paths: Vec<String>,
        dst: FileEndpoint,
        dst_dir: String,
        src_label: String,
        dst_label: String,
    ) -> TransferJob {
        let first_name = extract_basename(&src_paths[0]);
        let item_names: Vec<String> = src_paths.iter().map(|p| extract_basename(p)).collect();
        let label = if src_paths.len() > 1 {
            format!("{} 等 {} 项", first_name, src_paths.len())
        } else {
            first_name
        };
        let dst_endpoint_key = match &dst {
            FileEndpoint::Local => "local".to_string(),
            FileEndpoint::Device { device_id } => device_id.clone(),
        };

        let job_id = format!("tx-{}", Uuid::new_v4().simple());
        let cancel = CancellationToken::new();
        let job = TransferJob {
            id: job_id.clone(),
            job_kind: TransferJobKind::Transfer,
            label,
            src_label,
            dst_label,
            dst_endpoint_key,
            dst_dir: dst_dir.clone(),
            item_names,
            transport_mode: None,
            state: TransferState::Queued,
            bytes_done: 0,
            bytes_total: 0,
            speed_bps: 0,
            error: None,
            created_at: chrono::Utc::now().to_rfc3339(),
        };

        self.jobs.lock().unwrap().insert(
            job_id.clone(),
            JobEntry {
                job: job.clone(),
                cancel: cancel.clone(),
            },
        );
        self.sink.emit_job(job.clone());

        let mgr = self.clone();
        tokio::spawn(async move {
            mgr.run_job(job_id, src, src_paths, dst, dst_dir, cancel)
                .await;
        });

        job
    }

    pub(super) async fn acquire_endpoint_permits(
        &self,
        endpoints: &[&FileEndpoint],
        cancel: &CancellationToken,
    ) -> AppResult<Vec<OwnedSemaphorePermit>> {
        // Deduplicate & sort keys deterministically so A->B and B->A jobs never deadlock.
        let mut keys: Vec<String> = endpoints.iter().map(|e| endpoint_key(e)).collect();
        keys.sort();
        keys.dedup();

        let mut permits = Vec::with_capacity(keys.len());
        for key in keys {
            let sem = self.endpoint_semaphore(&key);
            let permit = tokio::select! {
                _ = cancel.cancelled() => {
                    return Err(AppError::Cancelled("传输已取消".into()));
                }
                p = sem.acquire_owned() => {
                    p.map_err(|_| AppError::Cancelled("传输队列已关闭".into()))?
                }
            };
            permits.push(permit);
        }
        Ok(permits)
    }

    async fn run_job(
        &self,
        job_id: String,
        src: FileEndpoint,
        src_paths: Vec<String>,
        dst: FileEndpoint,
        dst_dir: String,
        cancel: CancellationToken,
    ) {
        // Wait in `Queued` state until endpoint concurrency slots are available
        let _permits = match self.acquire_endpoint_permits(&[&src, &dst], &cancel).await {
            Ok(p) => p,
            Err(_) => {
                self.update_job(&job_id, |j| {
                    j.state = TransferState::Cancelled;
                    j.speed_bps = 0;
                });
                return;
            }
        };

        let lease = LeaseKind::ActiveTransfer(job_id.clone());
        let mut leased_devices: Vec<String> = Vec::new();

        for ep in [&src, &dst] {
            if let FileEndpoint::Device { device_id } = ep {
                if !leased_devices.contains(device_id)
                    && self
                        .runtime
                        .acquire_lease(device_id, lease.clone())
                        .await
                        .is_ok()
                {
                    leased_devices.push(device_id.clone());
                }
            }
        }

        self.update_job(&job_id, |j| j.state = TransferState::Running);

        let res = self
            .execute_job(&job_id, &src, &src_paths, &dst, &dst_dir, &cancel)
            .await;

        match res {
            Ok(total) => {
                self.update_job(&job_id, |j| {
                    j.state = TransferState::Done;
                    j.bytes_done = total;
                    if j.bytes_total < total || j.bytes_total == 0 {
                        j.bytes_total = total;
                    }
                    j.speed_bps = 0;
                });
            }
            Err(AppError::Cancelled(_)) => {
                self.update_job(&job_id, |j| {
                    j.state = TransferState::Cancelled;
                    j.speed_bps = 0;
                });
            }
            Err(err) => {
                self.update_job(&job_id, |j| {
                    j.state = TransferState::Failed;
                    j.error = Some(err.to_string());
                    j.speed_bps = 0;
                });
            }
        }

        for dev_id in leased_devices {
            self.runtime.touch_transfer_transport(&dev_id);
            self.runtime.release_lease(&dev_id, &lease).await;
        }
    }

    pub(super) async fn resolve_endpoint(
        &self,
        ep: &FileEndpoint,
        cancel: &CancellationToken,
    ) -> AppResult<ResolvedEndpoint> {
        match ep {
            FileEndpoint::Local => Ok(ResolvedEndpoint::Local),
            FileEndpoint::Device { device_id } => {
                let (t, _) = self
                    .runtime
                    .get_transfer_transport(device_id, Duration::from_secs(20), cancel)
                    .await?;
                match t {
                    DeviceTransport::Local => Ok(ResolvedEndpoint::Local),
                    DeviceTransport::Ssh(conn) => Ok(ResolvedEndpoint::Ssh {
                        device_id: device_id.clone(),
                        conn,
                    }),
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Err(AppError::Io("mock transport".into())),
                }
            }
        }
    }

    async fn execute_job(
        &self,
        job_id: &str,
        src: &FileEndpoint,
        src_paths: &[String],
        dst: &FileEndpoint,
        dst_dir: &str,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let src_ep = self.resolve_endpoint(src, cancel).await?;
        let dst_ep = self.resolve_endpoint(dst, cancel).await?;

        match (src_ep, dst_ep) {
            (ResolvedEndpoint::Local, ResolvedEndpoint::Local) => {
                self.transfer_local_to_local(job_id, src_paths, dst_dir, cancel)
                    .await
            }
            (
                ResolvedEndpoint::Local,
                ResolvedEndpoint::Ssh {
                    device_id: dst_dev_id,
                    conn: dst_conn,
                },
            ) => {
                self.transfer_local_to_remote(
                    job_id,
                    src_paths,
                    &dst_dev_id,
                    &dst_conn,
                    dst_dir,
                    cancel,
                )
                .await
            }
            (
                ResolvedEndpoint::Ssh {
                    device_id: src_dev_id,
                    conn: src_conn,
                },
                ResolvedEndpoint::Local,
            ) => {
                self.transfer_remote_to_local(
                    job_id,
                    &src_dev_id,
                    &src_conn,
                    src_paths,
                    dst_dir,
                    cancel,
                )
                .await
            }
            (
                ResolvedEndpoint::Ssh {
                    device_id: src_dev_id,
                    conn: src_conn,
                },
                ResolvedEndpoint::Ssh {
                    device_id: dst_dev_id,
                    conn: dst_conn,
                },
            ) => {
                self.transfer_remote_to_remote(
                    job_id,
                    &src_dev_id,
                    &src_conn,
                    src_paths,
                    &dst_dev_id,
                    &dst_conn,
                    dst_dir,
                    cancel,
                )
                .await
            }
        }
    }

    pub(super) fn emit_progress(&self, job_id: &str, bytes_done: u64, speed_bps: u64) {
        self.update_job(job_id, |j| {
            j.bytes_done = bytes_done;
            j.speed_bps = speed_bps;
        });
    }

    pub(super) fn update_job(&self, job_id: &str, f: impl FnOnce(&mut TransferJob)) {
        let maybe_job = {
            let mut guard = self.jobs.lock().unwrap();
            if let Some(entry) = guard.get_mut(job_id) {
                f(&mut entry.job);
                Some(entry.job.clone())
            } else {
                None
            }
        };
        if let Some(job) = maybe_job {
            self.sink.emit_job(job);
        }
    }
}
