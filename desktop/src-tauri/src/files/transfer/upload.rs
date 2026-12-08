use super::local_ops::{
    probe_local_sources_fast, read_local_mode, read_local_mtime, scan_local_sources,
};
use super::model::{join_remote, SpeedTracker, STREAM_BUF_SIZE, TAR_GZIP_MIN_FILES};
use super::remote_ops::{
    check_remote_free_space, cleanup_remote_path_maybe_sudo, prepare_sudo_staged_path,
    probe_remote_dir_writable, remote_commit_staged_file, remote_has_cmd, spawn_channel_drain,
    spawn_cleanup_remote_path_maybe_sudo, wrap_low_priority_cmd, CANCEL_CLEANUP_TIMEOUT,
};
use super::TransferManager;
use crate::error::{AppError, AppResult};
use crate::files::service::{resolve_local, resolve_remote};
use crate::ssh::{shell_quote, SshConnection};
use russh_sftp::protocol::OpenFlags;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// ==================================================================
// 2. Local -> Remote (Fast SSH raw stream / tar+gzip stream + Atomic + Auto-Sudo)
// ==================================================================

impl TransferManager {
    pub(super) async fn transfer_local_to_remote(
        &self,
        job_id: &str,
        src_paths: &[String],
        dst_dev_id: &str,
        dst_conn: &Arc<SshConnection>,
        dst_dir: &str,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let resolved_srcs: Vec<PathBuf> = src_paths.iter().map(|p| resolve_local(p)).collect();
        let probe = probe_local_sources_fast(&resolved_srcs).await?;
        if probe.complete {
            self.update_job(job_id, |j| j.bytes_total = probe.total_bytes);
        }

        let remote_dst_dir = {
            let trimmed = dst_dir.trim();
            if !trimmed.is_empty() && trimmed != "~" && !trimmed.starts_with("~/") {
                trimmed.to_string()
            } else {
                let sftp = dst_conn.sftp().await?;
                resolve_remote(&sftp, trimmed).await?
            }
        };
        if probe.complete && probe.total_bytes > 0 {
            check_remote_free_space(dst_conn, &remote_dst_dir, probe.total_bytes).await?;
        }
        let device_pw = self.runtime.device_password(dst_dev_id);

        // Single regular file: fast SSH raw stream (or SFTP fallback) + atomic rename + auto-sudo
        if resolved_srcs.len() == 1 && !probe.has_dir {
            let src_file = &resolved_srcs[0];
            let name = src_file
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "file".into());
            let mode = read_local_mode(src_file);
            let mtime = read_local_mtime(src_file);
            return self
                .upload_single_file_atomic(
                    job_id,
                    src_file,
                    &name,
                    mode,
                    mtime,
                    dst_conn,
                    &remote_dst_dir,
                    device_pw.as_deref(),
                    cancel,
                )
                .await;
        }

        // For large directory trees (e.g. 100k+ small files), scan exact total bytes asynchronously
        // in the background so tar streaming starts at t=0ms and remains immediately cancellable.
        if !probe.complete {
            let mgr_est = self.clone();
            let job_est = job_id.to_string();
            let srcs_est = resolved_srcs.clone();
            let cancel_est = cancel.clone();
            tokio::spawn(async move {
                if let Ok(full) = scan_local_sources(srcs_est, cancel_est).await {
                    if full.total_bytes > 0 {
                        mgr_est.update_job(&job_est, |j| {
                            if j.bytes_total == 0 {
                                j.bytes_total = full.total_bytes;
                            }
                        });
                    }
                }
            });
        }

        // Directory or multi-file batch: streaming tar (auto-gzip only on higher-latency/multi-hop links;
        // on fast direct LAN raw tar avoids bottlenecking on robot ARM single-core `gzip -dc`)
        if remote_has_cmd(dst_conn, "tar").await {
            let is_fast_direct_lan =
                !dst_conn.is_multihop() && dst_conn.latency_ms() > 0 && dst_conn.latency_ms() <= 10;
            let use_gzip = !is_fast_direct_lan
                && probe.file_count >= TAR_GZIP_MIN_FILES
                && probe.small_file_count * 2 >= probe.file_count
                && remote_has_cmd(dst_conn, "gzip").await;
            return self
                .upload_tar_stream_atomic(
                    job_id,
                    resolved_srcs,
                    dst_conn,
                    &remote_dst_dir,
                    device_pw.as_deref(),
                    use_gzip,
                    cancel,
                )
                .await;
        }

        // Fallback when target lacks `tar`: recursive per-file atomic upload
        let mut done = 0u64;
        for src_path in &resolved_srcs {
            done += self
                .upload_tree_fallback(
                    job_id,
                    src_path,
                    dst_conn,
                    &remote_dst_dir,
                    device_pw.as_deref(),
                    cancel,
                )
                .await?;
        }
        Ok(done)
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_single_file_atomic(
        &self,
        job_id: &str,
        local_src: &Path,
        file_name: &str,
        mode: u32,
        mtime_secs: Option<i64>,
        conn: &Arc<SshConnection>,
        remote_dst_dir: &str,
        device_pw: Option<&str>,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let tok = Uuid::new_v4().simple().to_string();
        let target = join_remote(remote_dst_dir, file_name);
        let dir_writable = probe_remote_dir_writable(conn, remote_dst_dir).await;
        let use_sudo = !dir_writable;
        let same_fs_staged = join_remote(
            remote_dst_dir,
            &format!(".{file_name}.edge-tools-part-{tok}"),
        );
        let staged = if use_sudo {
            // Stage on the SAME filesystem via sudo pre-creation so 100 GB uploads never blow up
            // a small `/tmp` tmpfs or pay a 100 GB cross-partition copy during commit.
            match prepare_sudo_staged_path(conn, device_pw, remote_dst_dir, &same_fs_staged, false)
                .await
            {
                Ok(()) => same_fs_staged,
                Err(AppError::PermissionDenied(e)) => return Err(AppError::PermissionDenied(e)),
                Err(_) => format!("/tmp/edge-tools-sudo-{tok}"),
            }
        } else {
            same_fs_staged
        };

        // Try fast SSH `exec` raw stream with pipelined disk read-ahead and zero-copy 32KB `data_bytes`!
        // When destination is directly writable, fold `cat > staged && chmod && mv -f` into ONE exec
        // channel to save an extra round-trip channel open after upload completes.
        let mode_str = format!("{:04o}", mode & 0o7777);
        let inline_commit = !use_sudo;
        let touch_part = mtime_secs
            .filter(|&t| t > 0)
            .map(|t| format!(" && (touch -d @{} -- {} 2>/dev/null || true)", t, shell_quote(&staged)))
            .unwrap_or_default();
        let inner_cmd = if inline_commit {
            format!(
                "cat > {st} && chmod {m} -- {st}{tp} && mv -f -- {st} {dst}",
                st = shell_quote(&staged),
                m = shell_quote(&mode_str),
                tp = touch_part,
                dst = shell_quote(&target),
            )
        } else {
            format!("cat > {}", shell_quote(&staged))
        };
        let cmd = wrap_low_priority_cmd(&inner_cmd);
        let mut committed_inline = false;
        let stream_res = match conn.open_exec_channel(&cmd).await {
            Ok(channel) => {
                let (read_half, write_half) = channel.split();
                let drain = spawn_channel_drain(read_half, cancel.clone());
                let mut f = tokio::fs::File::open(local_src).await?;
                let (read_tx, mut read_rx) =
                    tokio::sync::mpsc::channel::<AppResult<Vec<u8>>>(4);
                let reader_cancel = cancel.child_token();
                let cancel_reader = reader_cancel.clone();
                let reader_task = tokio::spawn(async move {
                    const PIPELINE_CHUNK: usize = 256 * 1024;
                    loop {
                        if cancel_reader.is_cancelled() {
                            break;
                        }
                        let mut buf = vec![0u8; PIPELINE_CHUNK];
                        let n = tokio::select! {
                            _ = cancel_reader.cancelled() => break,
                            r = f.read(&mut buf) => match r {
                                Ok(n) => n,
                                Err(e) => {
                                    let _ = read_tx.send(Err(e.into())).await;
                                    break;
                                }
                            }
                        };
                        if n == 0 {
                            break;
                        }
                        buf.truncate(n);
                        if read_tx.send(Ok(buf)).await.is_err() {
                            break;
                        }
                    }
                });

                let mut done = 0u64;
                let mut speed = SpeedTracker::new();
                let mut last_emit = Instant::now();

                let pump: AppResult<u64> = async {
                    let mut cancelled = false;
                    let mut transport_closed = false;
                    let mut early_remote_exit = false;
                    let mut write_err: Option<String> = None;

                    loop {
                        let next = tokio::select! {
                            _ = cancel.cancelled() => {
                                cancelled = true;
                                break;
                            }
                            _ = conn.wait_closed() => {
                                transport_closed = true;
                                break;
                            }
                            _ = drain.remote_closed.cancelled() => {
                                early_remote_exit = true;
                                break;
                            }
                            item = read_rx.recv() => item,
                        };
                        let Some(item) = next else {
                            break;
                        };
                        let chunk = match item {
                            Ok(c) => c,
                            Err(e) => {
                                reader_cancel.cancel();
                                drop(read_rx);
                                let _ = write_half.close().await;
                                let _ = reader_task.await;
                                let _ = drain.handle.await;
                                return Err(e);
                            }
                        };
                        let chunk_len = chunk.len() as u64;
                        tokio::select! {
                            _ = cancel.cancelled() => {
                                cancelled = true;
                                break;
                            }
                            _ = conn.wait_closed() => {
                                transport_closed = true;
                                break;
                            }
                            _ = drain.remote_closed.cancelled() => {
                                early_remote_exit = true;
                                break;
                            }
                            w = write_half.data_bytes(chunk) => {
                                if let Err(e) = w {
                                    write_err = Some(e.to_string());
                                    break;
                                }
                            }
                        }
                        done += chunk_len;
                        if last_emit.elapsed() >= Duration::from_millis(120) {
                            let bps = speed.sample(done);
                            self.emit_progress(job_id, done, bps);
                            last_emit = Instant::now();
                        }
                    }

                    if cancelled {
                        reader_cancel.cancel();
                        drop(read_rx);
                        let _ =
                            tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, write_half.close()).await;
                        let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, reader_task).await;
                        let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, drain.handle).await;
                        return Err(AppError::Cancelled("传输已取消".into()));
                    }
                    if transport_closed {
                        reader_cancel.cancel();
                        drop(read_rx);
                        let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, reader_task).await;
                        let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, drain.handle).await;
                        return Err(AppError::Offline("SSH 连接已断开".into()));
                    }
                    if early_remote_exit || write_err.is_some() {
                        reader_cancel.cancel();
                        drop(read_rx);
                        let _ = write_half.close().await;
                        let _ = reader_task.await;
                        let outcome = drain
                            .handle
                            .await
                            .map_err(|e| AppError::Internal(format!("远端通道读取任务异常: {e}")))??;
                        if outcome.exit_code != 0 {
                            let err_msg = outcome.stderr.trim();
                            return Err(AppError::Io(if err_msg.is_empty() {
                                format!("写入远端临时文件失败 (exit {})", outcome.exit_code)
                            } else {
                                format!("写入远端临时文件失败: {err_msg}")
                            }));
                        }
                        if let Some(e) = write_err {
                            return Err(AppError::Io(format!("SSH 流写入失败: {e}")));
                        }
                        return Err(AppError::Io("远端写入进程提前退出".into()));
                    }

                    let _ = reader_task.await;
                    let _ = write_half.eof().await;
                    let outcome = drain
                        .handle
                        .await
                        .map_err(|e| AppError::Internal(format!("远端通道读取任务异常: {e}")))??;
                    let _ = write_half.close().await;
                    if outcome.exit_code != 0 {
                        let err_msg = outcome.stderr.trim();
                        return Err(AppError::Io(if err_msg.is_empty() {
                            format!("写入远端临时文件失败 (exit {})", outcome.exit_code)
                        } else {
                            format!("写入远端临时文件失败: {err_msg}")
                        }));
                    }
                    Ok(done)
                }
                .await;

                match pump {
                    Ok(bytes) => {
                        committed_inline = inline_commit;
                        Ok(bytes)
                    }
                    Err(err) => {
                        if matches!(err, AppError::Cancelled(_)) {
                            spawn_cleanup_remote_path_maybe_sudo(conn, &staged, device_pw, use_sudo);
                        } else {
                            cleanup_remote_path_maybe_sudo(conn, &staged, device_pw, use_sudo).await;
                        }
                        Err(err)
                    }
                }
            }
            Err(_) => {
                // Restricted SFTP-only server fallback
                self.upload_file_via_sftp_staged(job_id, local_src, conn, &staged, cancel)
                    .await
            }
        };

        let done = stream_res?;

        if !committed_inline {
            // Atomically commit staged file -> target + restore mode (auto-sudo if needed!)
            if let Err(err) = remote_commit_staged_file(
                conn,
                device_pw,
                &staged,
                remote_dst_dir,
                &target,
                mode,
                mtime_secs,
                use_sudo,
            )
            .await
            {
                cleanup_remote_path_maybe_sudo(conn, &staged, device_pw, use_sudo).await;
                return Err(err);
            }
        }

        Ok(done)
    }

    async fn upload_file_via_sftp_staged(
        &self,
        job_id: &str,
        local_src: &Path,
        conn: &Arc<SshConnection>,
        staged: &str,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let sftp = conn.sftp().await?;
        let mut reader = tokio::fs::File::open(local_src).await?;
        let mut writer = sftp
            .open_with_flags(
                staged,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await
            .map_err(|e| AppError::Io(format!("创建远端临时文件失败: {e}")))?;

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
                tokio::select! {
                    _ = cancel.cancelled() => return Err(AppError::Cancelled("传输已取消".into())),
                    _ = conn.wait_closed() => return Err(AppError::Offline("SSH 连接已断开".into())),
                    w = writer.write_all(&buf[..n]) => w?,
                }
                done += n as u64;
                if last_emit.elapsed() >= Duration::from_millis(120) {
                    self.emit_progress(job_id, done, speed.sample(done));
                    last_emit = Instant::now();
                }
            }
            tokio::select! {
                _ = cancel.cancelled() => return Err(AppError::Cancelled("传输已取消".into())),
                _ = conn.wait_closed() => return Err(AppError::Offline("SSH 连接已断开".into())),
                f = writer.flush() => f?,
            }
            tokio::select! {
                _ = cancel.cancelled() => return Err(AppError::Cancelled("传输已取消".into())),
                _ = conn.wait_closed() => return Err(AppError::Offline("SSH 连接已断开".into())),
                s = writer.shutdown() => s?,
            }
            Ok(done)
        }
        .await;

        if res.is_err() {
            let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, sftp.remove_file(staged)).await;
        }
        res
    }

    async fn upload_tree_fallback(
        &self,
        job_id: &str,
        local_src: &Path,
        conn: &Arc<SshConnection>,
        remote_dst_dir: &str,
        device_pw: Option<&str>,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let mut stack = vec![(local_src.to_path_buf(), remote_dst_dir.to_string())];
        let mut total = 0u64;
        while let Some((cur, dst_parent)) = stack.pop() {
            if cancel.is_cancelled() {
                return Err(AppError::Cancelled("传输已取消".into()));
            }
            let meta = tokio::fs::metadata(&cur).await?;
            let name = cur
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "item".into());
            if meta.is_dir() {
                let next_dst = join_remote(&dst_parent, &name);
                let _ = conn
                    .exec(
                        &format!("mkdir -p -- {}", shell_quote(&next_dst)),
                        Duration::from_secs(10),
                    )
                    .await;
                let mut rd = tokio::fs::read_dir(&cur).await?;
                while let Some(ent) = rd.next_entry().await? {
                    stack.push((ent.path(), next_dst.clone()));
                }
            } else {
                let mode = read_local_mode(&cur);
                let mtime = read_local_mtime(&cur);
                total += self
                    .upload_single_file_atomic(
                        job_id,
                        &cur,
                        &name,
                        mode,
                        mtime,
                        conn,
                        &dst_parent,
                        device_pw,
                        cancel,
                    )
                    .await?;
            }
        }
        Ok(total)
    }
}
