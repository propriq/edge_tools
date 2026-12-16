use super::local_ops::{apply_local_mode, apply_local_mtime, local_commit_file};
use super::model::{
    extract_basename, is_permission_error, split_remote_common_parent, SpeedTracker,
    STREAM_BUF_SIZE,
};
use super::remote_ops::{
    estimate_remote_bytes, remote_has_cmd, wrap_low_priority_cmd, CANCEL_CLEANUP_TIMEOUT,
};
use super::TransferManager;
use crate::error::{AppError, AppResult};
use crate::files::service::{resolve_local, resolve_remote};
use crate::ssh::{shell_quote, SshConnection};
use russh::ChannelMsg;
use russh_sftp::protocol::OpenFlags;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// ==================================================================
// 3. Remote -> Local (Fast SSH cat / tar stream + Atomic local commit + Auto-Sudo read)
// ==================================================================

impl TransferManager {
    pub(super) async fn transfer_remote_to_local(
        &self,
        job_id: &str,
        src_dev_id: &str,
        src_conn: &Arc<SshConnection>,
        src_paths: &[String],
        dst_dir: &str,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let sftp = src_conn.sftp().await?;
        let mut resolved_srcs = Vec::with_capacity(src_paths.len());
        for sp in src_paths {
            resolved_srcs.push(resolve_remote(&sftp, sp).await?);
        }
        let target_dir = resolve_local(dst_dir);
        tokio::fs::create_dir_all(&target_dir).await?;
        let src_pw = self.runtime.device_password(src_dev_id);

        if resolved_srcs.len() == 1 {
            let meta = sftp.metadata(&resolved_srcs[0]).await.ok();
            let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
            if !is_dir {
                let size = meta.as_ref().and_then(|m| m.size).unwrap_or(0);
                let mode = meta
                    .as_ref()
                    .and_then(|m| m.permissions)
                    .map(|p| p & 0o7777)
                    .unwrap_or(0o644);
                let mtime = meta.as_ref().and_then(|m| m.mtime).map(i64::from);
                self.update_job(job_id, |j| j.bytes_total = size);
                return self
                    .download_single_file_atomic(
                        job_id,
                        src_conn,
                        src_pw.as_deref(),
                        &resolved_srcs[0],
                        mode,
                        mtime,
                        &target_dir,
                        cancel,
                    )
                    .await;
            }
        }

        // Directory or multi-item batch via remote `tar -cf -`:
        // Estimate total size asynchronously in the background so large directories start
        // streaming at t=0ms instead of blocking behind `du -sb`.
        {
            let mgr_est = self.clone();
            let job_est = job_id.to_string();
            let conn_est = Arc::clone(src_conn);
            let srcs_est = resolved_srcs.clone();
            tokio::spawn(async move {
                let est = estimate_remote_bytes(&conn_est, &srcs_est).await;
                if est > 0 {
                    mgr_est.update_job(&job_est, |j| {
                        if j.bytes_total == 0 {
                            j.bytes_total = est;
                        }
                    });
                }
            });
        }

        if remote_has_cmd(src_conn, "tar").await {
            if let Some((parent, names)) = split_remote_common_parent(&resolved_srcs) {
                return self
                    .download_tar_stream_atomic(
                        job_id,
                        src_conn,
                        src_pw.as_deref(),
                        &parent,
                        &names,
                        &target_dir,
                        cancel,
                    )
                    .await;
            }
        }

        // Fallback: download each file individually via atomic single-file path
        let mut done = 0u64;
        for rp in &resolved_srcs {
            done += self
                .download_single_file_atomic(
                    job_id,
                    src_conn,
                    src_pw.as_deref(),
                    rp,
                    0o644,
                    None,
                    &target_dir,
                    cancel,
                )
                .await?;
        }
        Ok(done)
    }

    #[allow(clippy::too_many_arguments)]
    async fn download_single_file_atomic(
        &self,
        job_id: &str,
        conn: &Arc<SshConnection>,
        device_pw: Option<&str>,
        remote_src: &str,
        mode: u32,
        mtime_secs: Option<i64>,
        local_dst_dir: &Path,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let name = extract_basename(remote_src);
        let target = local_dst_dir.join(&name);
        let tok = Uuid::new_v4().simple().to_string();
        let staged = local_dst_dir.join(format!(".{name}.edge-tools-part-{tok}"));

        // Fast SSH exec `cat -- <src>` stream (with auto-sudo read if permission denied!)
        let cmd = wrap_low_priority_cmd(&format!("cat -- {}", shell_quote(remote_src)));
        let fast_res = self
            .stream_remote_cmd_to_local_file(job_id, conn, &cmd, None, &staged, cancel)
            .await;

        let done = match fast_res {
            Ok(bytes) => bytes,
            Err(AppError::Cancelled(msg)) => {
                let _ = tokio::fs::remove_file(&staged).await;
                return Err(AppError::Cancelled(msg));
            }
            Err(err) if is_permission_error(&err.to_string()) => {
                let _ = tokio::fs::remove_file(&staged).await;
                let sudo_cmd = if device_pw.is_some() {
                    format!("sudo -S -p '' -- cat -- {}", shell_quote(remote_src))
                } else {
                    format!("sudo -n -- cat -- {}", shell_quote(remote_src))
                };
                match self
                    .stream_remote_cmd_to_local_file(
                        job_id, conn, &sudo_cmd, device_pw, &staged, cancel,
                    )
                    .await
                {
                    Ok(bytes) => bytes,
                    Err(e) => {
                        let _ = tokio::fs::remove_file(&staged).await;
                        return Err(e);
                    }
                }
            }
            Err(_) => {
                // Fallback to SFTP reader into atomic staged file
                let _ = tokio::fs::remove_file(&staged).await;
                self.download_file_via_sftp_staged(job_id, conn, remote_src, &staged, cancel)
                    .await?
            }
        };

        apply_local_mode(&staged, mode);
        if let Some(ts) = mtime_secs {
            apply_local_mtime(&staged, ts);
        }
        if let Err(err) = local_commit_file(&staged, &target) {
            let _ = tokio::fs::remove_file(&staged).await;
            return Err(err);
        }
        Ok(done)
    }

    async fn stream_remote_cmd_to_local_file(
        &self,
        job_id: &str,
        conn: &Arc<SshConnection>,
        cmd: &str,
        stdin_pw: Option<&str>,
        staged: &Path,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let mut channel = conn.open_exec_channel(cmd).await?;
        if let Some(pw) = stdin_pw {
            let line = format!("{pw}\n");
            let _ = channel.data(line.as_bytes()).await;
            let _ = channel.eof().await;
        }
        let file = tokio::fs::File::create(staged).await?;
        let (write_tx, mut write_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(32);
        let cancel_writer = cancel.clone();
        let writer_task = tokio::spawn(async move {
            let mut writer = BufWriter::with_capacity(STREAM_BUF_SIZE, file);
            while let Some(chunk) = write_rx.recv().await {
                if cancel_writer.is_cancelled() {
                    return Err(AppError::Cancelled("传输已取消".into()));
                }
                writer.write_all(&chunk).await?;
            }
            writer.flush().await?;
            Ok::<(), AppError>(())
        });

        let mut done = 0u64;
        let mut stderr = Vec::new();
        let mut exit_code = 0i32;
        let mut saw_exit_status = false;
        let mut speed = SpeedTracker::new();
        let mut last_emit = Instant::now();

        let pump_res: AppResult<()> = async {
            loop {
                let msg = if saw_exit_status {
                    tokio::select! {
                        _ = cancel.cancelled() => {
                            let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, channel.close()).await;
                            return Err(AppError::Cancelled("传输已取消".into()));
                        }
                        _ = conn.wait_closed() => {
                            return Err(AppError::Offline("SSH 连接已断开".into()));
                        }
                        _ = tokio::time::sleep(Duration::from_millis(500)) => break,
                        m = channel.wait() => m,
                    }
                } else {
                    tokio::select! {
                        _ = cancel.cancelled() => {
                            let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, channel.close()).await;
                            return Err(AppError::Cancelled("传输已取消".into()));
                        }
                        _ = conn.wait_closed() => {
                            return Err(AppError::Offline("SSH 连接已断开".into()));
                        }
                        m = channel.wait() => m,
                    }
                };
                let Some(msg) = msg else {
                    break;
                };
                match msg {
                    ChannelMsg::Data { data } => {
                        let len = data.len() as u64;
                        let vec = data.to_vec();
                        tokio::select! {
                            _ = cancel.cancelled() => {
                                let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, channel.close()).await;
                                return Err(AppError::Cancelled("传输已取消".into()));
                            }
                            _ = conn.wait_closed() => {
                                return Err(AppError::Offline("SSH 连接已断开".into()));
                            }
                            res = write_tx.send(vec) => {
                                res.map_err(|_| AppError::Io("本机落盘写入线程提前退出".into()))?;
                            }
                        }
                        done += len;
                        if last_emit.elapsed() >= Duration::from_millis(120) {
                            self.emit_progress(job_id, done, speed.sample(done));
                            last_emit = Instant::now();
                        }
                    }
                    ChannelMsg::ExtendedData { data, ext: 1 } => {
                        if stderr.len() < 4096 {
                            stderr.extend_from_slice(&data);
                        }
                    }
                    ChannelMsg::ExitStatus { exit_status } => {
                        exit_code = exit_status as i32;
                        saw_exit_status = true;
                    }
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            Ok(())
        }
        .await;

        drop(write_tx);
        let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, channel.close()).await;
        let write_res = writer_task
            .await
            .map_err(|e| AppError::Internal(format!("写入任务异常: {e}")))?;
        pump_res?;
        write_res?;

        if exit_code != 0 {
            let err_text = String::from_utf8_lossy(&stderr).trim().to_string();
            return Err(AppError::Io(if err_text.is_empty() {
                format!("远端读取失败 (exit {exit_code})")
            } else {
                err_text
            }));
        }
        Ok(done)
    }

    async fn download_file_via_sftp_staged(
        &self,
        job_id: &str,
        conn: &Arc<SshConnection>,
        remote_src: &str,
        staged: &Path,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let sftp = conn.sftp().await?;
        let mut reader = sftp
            .open_with_flags(remote_src, OpenFlags::READ)
            .await
            .map_err(|e| AppError::Io(format!("打开远端源文件失败: {e}")))?;
        let file = tokio::fs::File::create(staged).await?;
        let mut writer = BufWriter::with_capacity(STREAM_BUF_SIZE, file);

        let mut buf = vec![0u8; STREAM_BUF_SIZE];
        let mut done = 0u64;
        let mut speed = SpeedTracker::new();
        let mut last_emit = Instant::now();

        let res: AppResult<u64> = async {
            loop {
                if cancel.is_cancelled() {
                    return Err(AppError::Cancelled("传输已取消".into()));
                }
                let n = tokio::select! {
                    _ = cancel.cancelled() => return Err(AppError::Cancelled("传输已取消".into())),
                    _ = conn.wait_closed() => return Err(AppError::Offline("SSH 连接已断开".into())),
                    r = reader.read(&mut buf) => r?,
                };
                if n == 0 {
                    break;
                }
                writer.write_all(&buf[..n]).await?;
                done += n as u64;
                if last_emit.elapsed() >= Duration::from_millis(120) {
                    self.emit_progress(job_id, done, speed.sample(done));
                    last_emit = Instant::now();
                }
            }
            writer.flush().await?;
            let inner = writer.into_inner();
            let _ = inner.sync_all().await;
            Ok(done)
        }
        .await;

        if res.is_err() {
            let _ = tokio::fs::remove_file(staged).await;
        }
        res
    }
}
