use super::direct::{DirectTransferOutcome, DirectTransferPayload};
use super::model::{
    extract_basename, is_permission_error, join_remote, split_remote_common_parent, SpeedTracker,
};
use super::remote_ops::{
    check_remote_free_space, cleanup_remote_path_maybe_sudo, estimate_remote_bytes,
    prepare_sudo_staged_path, probe_remote_dir_writable, remote_commit_staged_entries,
    remote_commit_staged_file, remote_has_cmd, spawn_channel_drain, wrap_low_priority_cmd,
    CANCEL_CLEANUP_TIMEOUT,
};
use super::TransferManager;
use crate::error::{AppError, AppResult};
use crate::files::service::resolve_remote;
use crate::ssh::{shell_quote, SshConnection};
use russh::ChannelMsg;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// ==================================================================
// 4. Remote A -> Remote B (Zero-disk RAM pipe + tar stream + Atomic + Auto-Sudo)
// ==================================================================

impl TransferManager {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn transfer_remote_to_remote(
        &self,
        job_id: &str,
        src_dev_id: &str,
        src_conn: &Arc<SshConnection>,
        src_paths: &[String],
        dst_dev_id: &str,
        dst_conn: &Arc<SshConnection>,
        dst_dir: &str,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let src_sftp = src_conn.sftp().await?;
        let dst_sftp = dst_conn.sftp().await?;
        let mut resolved_srcs = Vec::with_capacity(src_paths.len());
        for sp in src_paths {
            resolved_srcs.push(resolve_remote(&src_sftp, sp).await?);
        }
        let remote_dst_dir = resolve_remote(&dst_sftp, dst_dir).await?;
        let src_pw = self.runtime.device_password(src_dev_id);
        let dst_pw = self.runtime.device_password(dst_dev_id);

        // Single regular file: direct RAM pipe `src: cat` -> `dst: cat > staged` + atomic commit + auto-sudo
        if resolved_srcs.len() == 1 {
            let meta = src_sftp.metadata(&resolved_srcs[0]).await.ok();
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
                if size > 0 {
                    check_remote_free_space(dst_conn, &remote_dst_dir, size).await?;
                }
                return self
                    .pipe_remote_file_to_remote(
                        job_id,
                        src_dev_id,
                        src_conn,
                        src_pw.as_deref(),
                        &resolved_srcs[0],
                        mode,
                        mtime,
                        dst_dev_id,
                        dst_conn,
                        dst_pw.as_deref(),
                        &remote_dst_dir,
                        cancel,
                    )
                    .await;
            }
        }

        // Directory / multi-item batch: estimate bytes asynchronously so 100k-file trees start immediately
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

        if let Some((parent, names)) = split_remote_common_parent(&resolved_srcs) {
            if remote_has_cmd(src_conn, "tar").await && remote_has_cmd(dst_conn, "tar").await {
                let tok = Uuid::new_v4().simple().to_string();
                let dir_writable = probe_remote_dir_writable(dst_conn, &remote_dst_dir).await;
                let use_sudo = !dir_writable;
                let same_fs_stage =
                    join_remote(&remote_dst_dir, &format!(".edge-tools-stage-{tok}"));
                let stage_dir = if use_sudo {
                    match prepare_sudo_staged_path(
                        dst_conn,
                        dst_pw.as_deref(),
                        &remote_dst_dir,
                        &same_fs_stage,
                        true,
                    )
                    .await
                    {
                        Ok(()) => same_fs_stage,
                        Err(AppError::PermissionDenied(e)) => {
                            return Err(AppError::PermissionDenied(e))
                        }
                        Err(_) => format!("/tmp/edge-tools-stage-{tok}"),
                    }
                } else {
                    same_fs_stage
                };

                let direct_done = match self
                    .try_direct_remote_to_remote(
                        job_id,
                        src_dev_id,
                        src_conn,
                        dst_dev_id,
                        dst_conn,
                        DirectTransferPayload::Tar {
                            src_parent: &parent,
                            names: &names,
                            stage_dst_dir: &stage_dir,
                        },
                        cancel,
                    )
                    .await
                {
                    DirectTransferOutcome::Done(bytes) => Some(bytes),
                    DirectTransferOutcome::Fatal(err) => {
                        cleanup_remote_path_maybe_sudo(
                            dst_conn,
                            &stage_dir,
                            dst_pw.as_deref(),
                            use_sudo,
                        )
                        .await;
                        return Err(err);
                    }
                    DirectTransferOutcome::Fallback(_reason) => {
                        cleanup_remote_path_maybe_sudo(
                            dst_conn,
                            &stage_dir,
                            dst_pw.as_deref(),
                            use_sudo,
                        )
                        .await;
                        if use_sudo && stage_dir.contains(".edge-tools-stage-") {
                            let _ = prepare_sudo_staged_path(
                                dst_conn,
                                dst_pw.as_deref(),
                                &remote_dst_dir,
                                &stage_dir,
                                true,
                            )
                            .await;
                        }
                        self.update_job(job_id, |j| {
                            j.transport_mode = Some("relay".to_string());
                            j.bytes_done = 0;
                            j.speed_bps = 0;
                        });
                        None
                    }
                };

                let done = if let Some(bytes) = direct_done {
                    bytes
                } else {
                    let quoted_names: Vec<String> = names.iter().map(|n| shell_quote(n)).collect();
                    let src_cmd = wrap_low_priority_cmd(&format!(
                        "LC_ALL=C tar -cf - -C {} -- {}",
                        shell_quote(&parent),
                        quoted_names.join(" ")
                    ));
                    let dst_cmd = wrap_low_priority_cmd(&format!(
                        "mkdir -p -- {sd} && LC_ALL=C tar -xpf - -C {sd}",
                        sd = shell_quote(&stage_dir)
                    ));

                    match self
                        .pipe_ssh_exec_to_exec(
                            job_id, src_conn, &src_cmd, None, dst_conn, &dst_cmd, cancel,
                        )
                        .await
                    {
                        Ok(bytes) => bytes,
                        Err(err) => {
                            cleanup_remote_path_maybe_sudo(
                                dst_conn,
                                &stage_dir,
                                dst_pw.as_deref(),
                                use_sudo,
                            )
                            .await;
                            return Err(err);
                        }
                    }
                };

                if let Err(err) = remote_commit_staged_entries(
                    dst_conn,
                    dst_pw.as_deref(),
                    &stage_dir,
                    &remote_dst_dir,
                    &names,
                    use_sudo,
                )
                .await
                {
                    cleanup_remote_path_maybe_sudo(
                        dst_conn,
                        &stage_dir,
                        dst_pw.as_deref(),
                        use_sudo,
                    )
                    .await;
                    return Err(err);
                }
                return Ok(done);
            }
        }

        Err(AppError::Io(
            "跨设备目录直传需要两端设备均安装 tar 命令".into(),
        ))
    }

    #[allow(clippy::too_many_arguments)]
    async fn pipe_remote_file_to_remote(
        &self,
        job_id: &str,
        src_dev_id: &str,
        src_conn: &Arc<SshConnection>,
        src_pw: Option<&str>,
        remote_src: &str,
        mode: u32,
        mtime_secs: Option<i64>,
        dst_dev_id: &str,
        dst_conn: &Arc<SshConnection>,
        dst_pw: Option<&str>,
        remote_dst_dir: &str,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let name = extract_basename(remote_src);
        let target = join_remote(remote_dst_dir, &name);
        let tok = Uuid::new_v4().simple().to_string();
        let dir_writable = probe_remote_dir_writable(dst_conn, remote_dst_dir).await;
        let use_sudo = !dir_writable;
        let same_fs_staged = join_remote(
            remote_dst_dir,
            &format!(".{name}.edge-tools-part-{tok}"),
        );
        let staged = if use_sudo {
            match prepare_sudo_staged_path(
                dst_conn,
                dst_pw,
                remote_dst_dir,
                &same_fs_staged,
                false,
            )
            .await
            {
                Ok(()) => same_fs_staged,
                Err(AppError::PermissionDenied(e)) => return Err(AppError::PermissionDenied(e)),
                Err(_) => format!("/tmp/edge-tools-sudo-{tok}"),
            }
        } else {
            same_fs_staged
        };

        // Try direct device-to-device TCP pipe first; automatically fall back to local RAM relay
        let direct_done = match self
            .try_direct_remote_to_remote(
                job_id,
                src_dev_id,
                src_conn,
                dst_dev_id,
                dst_conn,
                DirectTransferPayload::File {
                    src_path: remote_src,
                    staged_dst_file: &staged,
                },
                cancel,
            )
            .await
        {
            DirectTransferOutcome::Done(bytes) => Some(bytes),
            DirectTransferOutcome::Fatal(err) => {
                cleanup_remote_path_maybe_sudo(dst_conn, &staged, dst_pw, use_sudo).await;
                return Err(err);
            }
            DirectTransferOutcome::Fallback(_reason) => {
                cleanup_remote_path_maybe_sudo(dst_conn, &staged, dst_pw, use_sudo).await;
                if use_sudo && staged.contains(".edge-tools-part-") {
                    let _ = prepare_sudo_staged_path(
                        dst_conn,
                        dst_pw,
                        remote_dst_dir,
                        &staged,
                        false,
                    )
                    .await;
                }
                self.update_job(job_id, |j| {
                    j.transport_mode = Some("relay".to_string());
                    j.bytes_done = 0;
                    j.speed_bps = 0;
                });
                None
            }
        };

        let done = if let Some(bytes) = direct_done {
            bytes
        } else {
            let src_cmd = wrap_low_priority_cmd(&format!("cat -- {}", shell_quote(remote_src)));
            let dst_cmd = wrap_low_priority_cmd(&format!("cat > {}", shell_quote(&staged)));

            match self
                .pipe_ssh_exec_to_exec(job_id, src_conn, &src_cmd, None, dst_conn, &dst_cmd, cancel)
                .await
            {
                Ok(bytes) => bytes,
                Err(AppError::Cancelled(msg)) => {
                    cleanup_remote_path_maybe_sudo(dst_conn, &staged, dst_pw, use_sudo).await;
                    return Err(AppError::Cancelled(msg));
                }
                Err(err) if is_permission_error(&err.to_string()) => {
                    cleanup_remote_path_maybe_sudo(dst_conn, &staged, dst_pw, use_sudo).await;
                    if use_sudo && staged.contains(".edge-tools-part-") {
                        let _ = prepare_sudo_staged_path(
                            dst_conn,
                            dst_pw,
                            remote_dst_dir,
                            &staged,
                            false,
                        )
                        .await;
                    }
                    let sudo_src = if src_pw.is_some() {
                        format!("sudo -S -p '' -- cat -- {}", shell_quote(remote_src))
                    } else {
                        format!("sudo -n -- cat -- {}", shell_quote(remote_src))
                    };
                    match self
                        .pipe_ssh_exec_to_exec(
                            job_id, src_conn, &sudo_src, src_pw, dst_conn, &dst_cmd, cancel,
                        )
                        .await
                    {
                        Ok(bytes) => bytes,
                        Err(e) => {
                            cleanup_remote_path_maybe_sudo(dst_conn, &staged, dst_pw, use_sudo)
                                .await;
                            return Err(e);
                        }
                    }
                }
                Err(err) => {
                    cleanup_remote_path_maybe_sudo(dst_conn, &staged, dst_pw, use_sudo).await;
                    return Err(err);
                }
            }
        };

        if let Err(err) = remote_commit_staged_file(
            dst_conn,
            dst_pw,
            &staged,
            remote_dst_dir,
            &target,
            mode,
            mtime_secs,
            use_sudo,
        )
        .await
        {
            cleanup_remote_path_maybe_sudo(dst_conn, &staged, dst_pw, use_sudo).await;
            return Err(err);
        }
        Ok(done)
    }

    #[allow(clippy::too_many_arguments)]
    async fn pipe_ssh_exec_to_exec(
        &self,
        job_id: &str,
        src_conn: &Arc<SshConnection>,
        src_cmd: &str,
        src_stdin_pw: Option<&str>,
        dst_conn: &Arc<SshConnection>,
        dst_cmd: &str,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let mut src_ch = src_conn.open_exec_channel(src_cmd).await?;
        let dst_ch = dst_conn.open_exec_channel(dst_cmd).await?;
        let (dst_read, dst_write) = dst_ch.split();
        let dst_drain = spawn_channel_drain(dst_read, cancel.clone());
        if let Some(pw) = src_stdin_pw {
            let line = format!("{pw}\n");
            let _ = src_ch.data(line.as_bytes()).await;
            let _ = src_ch.eof().await;
        }

        enum DstWriteStop {
            Finished(russh::ChannelWriteHalf<russh::client::Msg>),
            Cancelled(russh::ChannelWriteHalf<russh::client::Msg>),
            TransportClosed,
            RemoteExited(russh::ChannelWriteHalf<russh::client::Msg>),
            WriteErr(russh::ChannelWriteHalf<russh::client::Msg>, String),
        }

        let (pipe_tx, mut pipe_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
        let cancel_writer = cancel.clone();
        let dst_conn_writer = Arc::clone(dst_conn);
        let dst_remote_closed = dst_drain.remote_closed.clone();
        let writer_task = tokio::spawn(async move {
            loop {
                let next = tokio::select! {
                    _ = cancel_writer.cancelled() => return DstWriteStop::Cancelled(dst_write),
                    _ = dst_conn_writer.wait_closed() => return DstWriteStop::TransportClosed,
                    _ = dst_remote_closed.cancelled() => return DstWriteStop::RemoteExited(dst_write),
                    item = pipe_rx.recv() => item,
                };
                let Some(chunk) = next else {
                    return DstWriteStop::Finished(dst_write);
                };
                tokio::select! {
                    _ = cancel_writer.cancelled() => return DstWriteStop::Cancelled(dst_write),
                    _ = dst_conn_writer.wait_closed() => return DstWriteStop::TransportClosed,
                    _ = dst_remote_closed.cancelled() => return DstWriteStop::RemoteExited(dst_write),
                    w = dst_write.data_bytes(chunk) => {
                        if let Err(e) = w {
                            return DstWriteStop::WriteErr(dst_write, e.to_string());
                        }
                    }
                }
            }
        });

        let mut done = 0u64;
        let mut src_stderr = Vec::new();
        let mut src_exit = 0i32;
        let mut speed = SpeedTracker::new();
        let mut last_emit = Instant::now();

        let read_res: AppResult<()> = async {
            loop {
                let msg = tokio::select! {
                    _ = cancel.cancelled() => {
                        return Err(AppError::Cancelled("传输已取消".into()));
                    }
                    _ = src_conn.wait_closed() => {
                        return Err(AppError::Offline("源设备 SSH 连接已断开".into()));
                    }
                    _ = dst_drain.remote_closed.cancelled() => {
                        break;
                    }
                    m = src_ch.wait() => m,
                };
                let Some(msg) = msg else {
                    break;
                };
                match msg {
                    ChannelMsg::Data { data } => {
                        let len = data.len() as u64;
                        let vec = data.to_vec();
                        let send_ok = tokio::select! {
                            _ = cancel.cancelled() => return Err(AppError::Cancelled("传输已取消".into())),
                            _ = src_conn.wait_closed() => return Err(AppError::Offline("源设备 SSH 连接已断开".into())),
                            _ = dst_drain.remote_closed.cancelled() => false,
                            s = pipe_tx.send(vec) => s.is_ok(),
                        };
                        if !send_ok {
                            break;
                        }
                        done += len;
                        if last_emit.elapsed() >= Duration::from_millis(120) {
                            self.emit_progress(job_id, done, speed.sample(done));
                            last_emit = Instant::now();
                        }
                    }
                    ChannelMsg::ExtendedData { data, ext: 1 } => {
                        if src_stderr.len() < 4096 {
                            src_stderr.extend_from_slice(&data);
                        }
                    }
                    ChannelMsg::ExitStatus { exit_status } => src_exit = exit_status as i32,
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            Ok(())
        }
        .await;

        drop(pipe_tx);
        let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, src_ch.close()).await;
        let write_stop = writer_task
            .await
            .map_err(|e| AppError::Internal(format!("中转写入任务异常: {e}")))?;

        if let Err(err) = read_res {
            match write_stop {
                DstWriteStop::Finished(w)
                | DstWriteStop::Cancelled(w)
                | DstWriteStop::RemoteExited(w)
                | DstWriteStop::WriteErr(w, _) => {
                    let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, w.close()).await;
                }
                DstWriteStop::TransportClosed => {}
            }
            let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, dst_drain.handle).await;
            return Err(err);
        }

        let early_write_err: Option<String>;
        let early_dst_exit: bool;
        match write_stop {
            DstWriteStop::Finished(dst_write) => {
                let _ = dst_write.eof().await;
                let dst_outcome = dst_drain
                    .handle
                    .await
                    .map_err(|e| AppError::Internal(format!("目标通道读取任务异常: {e}")))??;
                let _ = dst_write.close().await;
                if src_exit != 0 {
                    let msg = String::from_utf8_lossy(&src_stderr).trim().to_string();
                    return Err(AppError::Io(if msg.is_empty() {
                        format!("源设备读取失败 (exit {src_exit})")
                    } else {
                        format!("源设备读取失败: {msg}")
                    }));
                }
                if dst_outcome.exit_code != 0 {
                    let msg = dst_outcome.stderr.trim();
                    return Err(AppError::Io(if msg.is_empty() {
                        format!("目标设备写入失败 (exit {})", dst_outcome.exit_code)
                    } else {
                        format!("目标设备写入失败: {msg}")
                    }));
                }
                return Ok(done);
            }
            DstWriteStop::Cancelled(dst_write) => {
                let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, dst_write.close()).await;
                let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, dst_drain.handle).await;
                return Err(AppError::Cancelled("传输已取消".into()));
            }
            DstWriteStop::TransportClosed => {
                let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, dst_drain.handle).await;
                return Err(AppError::Offline("目标设备 SSH 连接已断开".into()));
            }
            DstWriteStop::RemoteExited(dst_write) => {
                let _ = dst_write.close().await;
                early_write_err = None;
                early_dst_exit = true;
            }
            DstWriteStop::WriteErr(dst_write, e) => {
                let _ = dst_write.close().await;
                early_write_err = Some(e);
                early_dst_exit = true;
            }
        }

        let dst_outcome = dst_drain
            .handle
            .await
            .map_err(|e| AppError::Internal(format!("目标通道读取任务异常: {e}")))??;
        if dst_outcome.exit_code != 0 {
            let msg = dst_outcome.stderr.trim();
            return Err(AppError::Io(if msg.is_empty() {
                format!("目标设备写入失败 (exit {})", dst_outcome.exit_code)
            } else {
                format!("目标设备写入失败: {msg}")
            }));
        }
        if let Some(e) = early_write_err {
            return Err(AppError::Io(format!("目标设备写入流中断: {e}")));
        }
        if early_dst_exit {
            return Err(AppError::Io("目标设备写入进程提前退出".into()));
        }
        Ok(done)
    }
}
