use super::local_ops::local_commit_entries;
use super::model::{is_permission_error, join_remote, SpeedTracker};
use super::remote_ops::{
    cleanup_remote_path_maybe_sudo, prepare_sudo_staged_path, probe_remote_dir_writable,
    remote_commit_staged_entries, spawn_channel_drain, spawn_cleanup_remote_path_maybe_sudo,
    wrap_low_priority_cmd, CANCEL_CLEANUP_TIMEOUT,
};
use super::tar_codec::{
    append_local_to_tar, unpack_tar_safely, AsyncBridgeWriter, SyncChannelReader, TarStreamChunk,
};
use super::TransferManager;
use crate::error::{AppError, AppResult};
use crate::ssh::{shell_quote, SshConnection};
use flate2::write::GzEncoder;
use flate2::Compression;
use russh::ChannelMsg;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc as tokio_mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

impl TransferManager {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn upload_tar_stream_atomic(
        &self,
        job_id: &str,
        local_srcs: Vec<PathBuf>,
        conn: &Arc<SshConnection>,
        remote_dst_dir: &str,
        device_pw: Option<&str>,
        use_gzip: bool,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let tok = Uuid::new_v4().simple().to_string();
        let dir_writable = probe_remote_dir_writable(conn, remote_dst_dir).await;
        let use_sudo = !dir_writable;
        let same_fs_stage = join_remote(remote_dst_dir, &format!(".edge-tools-stage-{tok}"));
        let stage_dir = if use_sudo {
            match prepare_sudo_staged_path(conn, device_pw, remote_dst_dir, &same_fs_stage, true)
                .await
            {
                Ok(()) => same_fs_stage,
                Err(AppError::PermissionDenied(e)) => return Err(AppError::PermissionDenied(e)),
                Err(_) => format!("/tmp/edge-tools-stage-{tok}"),
            }
        } else {
            same_fs_stage
        };

        let top_names: Vec<String> = local_srcs
            .iter()
            .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .collect();
        if top_names.is_empty() {
            return Err(AppError::InvalidInput("未找到有效源路径".into()));
        }

        let raw_extract_cmd = if use_gzip {
            format!(
                "mkdir -p -- {sd} && gzip -dc | LC_ALL=C tar -xpf - -C {sd}",
                sd = shell_quote(&stage_dir)
            )
        } else {
            format!(
                "mkdir -p -- {sd} && LC_ALL=C tar -xpf - -C {sd}",
                sd = shell_quote(&stage_dir)
            )
        };
        let extract_cmd = wrap_low_priority_cmd(&raw_extract_cmd);

        let channel = conn.open_exec_channel(&extract_cmd).await?;
        let (read_half, write_half) = channel.split();
        let drain = spawn_channel_drain(read_half, cancel.clone());
        let (tx, mut rx) = tokio_mpsc::channel::<TarStreamChunk>(4);
        let raw_read_bytes = Arc::new(AtomicU64::new(0));
        let raw_read_for_pack = Arc::clone(&raw_read_bytes);
        let pack_cancel = cancel.child_token();
        let cancel_for_pack = pack_cancel.clone();

        let pack_handle = tokio::task::spawn_blocking(move || -> AppResult<()> {
            let chan_writer = AsyncBridgeWriter::new(
                tx,
                Arc::clone(&raw_read_for_pack),
                cancel_for_pack.clone(),
            );
            if use_gzip {
                let gz = GzEncoder::new(chan_writer, Compression::fast());
                let mut builder = tar::Builder::new(gz);
                builder.follow_symlinks(false);
                for src in &local_srcs {
                    append_local_to_tar(&mut builder, src, &raw_read_for_pack, &cancel_for_pack)?;
                }
                let gz = builder
                    .into_inner()
                    .map_err(|e| AppError::Io(format!("打包 tar 失败: {e}")))?;
                let mut cw = gz
                    .finish()
                    .map_err(|e| AppError::Io(format!("压缩 gzip 失败: {e}")))?;
                cw.flush()?;
            } else {
                let mut builder = tar::Builder::new(chan_writer);
                builder.follow_symlinks(false);
                for src in &local_srcs {
                    append_local_to_tar(&mut builder, src, &raw_read_for_pack, &cancel_for_pack)?;
                }
                let mut cw = builder
                    .into_inner()
                    .map_err(|e| AppError::Io(format!("打包 tar 失败: {e}")))?;
                cw.flush()?;
            }
            Ok(())
        });

        let mut speed = SpeedTracker::new();
        let mut last_emit = Instant::now();
        let mut sent_raw_bytes = 0u64;
        let stream_res: AppResult<()> = async {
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
                    item = rx.recv() => item,
                };
                let Some(chunk) = next else {
                    break;
                };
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
                    w = write_half.data_bytes(chunk.data) => {
                        if let Err(e) = w {
                            write_err = Some(e.to_string());
                            break;
                        }
                    }
                }
                sent_raw_bytes = sent_raw_bytes.max(chunk.raw_bytes_so_far);
                if last_emit.elapsed() >= Duration::from_millis(120) {
                    self.emit_progress(job_id, sent_raw_bytes, speed.sample(sent_raw_bytes));
                    last_emit = Instant::now();
                }
            }

            if cancelled {
                pack_cancel.cancel();
                drop(rx);
                let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, write_half.close()).await;
                let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, pack_handle).await;
                let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, drain.handle).await;
                return Err(AppError::Cancelled("传输已取消".into()));
            }
            if transport_closed {
                pack_cancel.cancel();
                drop(rx);
                let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, pack_handle).await;
                let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, drain.handle).await;
                return Err(AppError::Offline("SSH 连接已断开".into()));
            }
            if early_remote_exit || write_err.is_some() {
                pack_cancel.cancel();
                drop(rx);
                let _ = write_half.close().await;
                let _ = pack_handle.await;
                let outcome = drain
                    .handle
                    .await
                    .map_err(|e| AppError::Internal(format!("远端通道读取任务异常: {e}")))??;
                if outcome.exit_code != 0 {
                    let err_msg = outcome.stderr.trim();
                    return Err(AppError::Io(if err_msg.is_empty() {
                        format!("远端解包失败 (exit {})", outcome.exit_code)
                    } else {
                        format!("远端解包失败: {err_msg}")
                    }));
                }
                if let Some(e) = write_err {
                    return Err(AppError::Io(format!("tar 流发送失败: {e}")));
                }
                return Err(AppError::Io("远端解包进程提前退出".into()));
            }

            let _ = write_half.eof().await;
            let outcome = drain
                .handle
                .await
                .map_err(|e| AppError::Internal(format!("远端通道读取任务异常: {e}")))??;
            let _ = write_half.close().await;
            let pack_res = pack_handle
                .await
                .map_err(|e| AppError::Internal(format!("打包线程异常: {e}")))?;
            pack_res?;
            if outcome.exit_code != 0 {
                let err_msg = outcome.stderr.trim();
                return Err(AppError::Io(if err_msg.is_empty() {
                    format!("远端解包失败 (exit {})", outcome.exit_code)
                } else {
                    format!("远端解包失败: {err_msg}")
                }));
            }
            Ok(())
        }
        .await;

        if let Err(err) = stream_res {
            if matches!(err, AppError::Cancelled(_)) {
                spawn_cleanup_remote_path_maybe_sudo(conn, &stage_dir, device_pw, use_sudo);
            } else {
                cleanup_remote_path_maybe_sudo(conn, &stage_dir, device_pw, use_sudo).await;
            }
            return Err(err);
        }

        if let Err(err) = remote_commit_staged_entries(
            conn,
            device_pw,
            &stage_dir,
            remote_dst_dir,
            &top_names,
            use_sudo,
        )
        .await
        {
            cleanup_remote_path_maybe_sudo(conn, &stage_dir, device_pw, use_sudo).await;
            return Err(err);
        }

        Ok(raw_read_bytes.load(Ordering::Relaxed))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn download_tar_stream_atomic(
        &self,
        job_id: &str,
        conn: &Arc<SshConnection>,
        device_pw: Option<&str>,
        remote_parent: &str,
        names: &[String],
        local_dst_dir: &Path,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let quoted_names: Vec<String> = names.iter().map(|n| shell_quote(n)).collect();
        let normal_cmd = wrap_low_priority_cmd(&format!(
            "LC_ALL=C tar -cf - -C {} -- {}",
            shell_quote(remote_parent),
            quoted_names.join(" ")
        ));

        let attempt = self
            .run_remote_tar_to_local(job_id, conn, &normal_cmd, None, names, local_dst_dir, cancel)
            .await;

        match attempt {
            Ok(bytes) => Ok(bytes),
            Err(AppError::Cancelled(msg)) => Err(AppError::Cancelled(msg)),
            Err(err) if is_permission_error(&err.to_string()) => {
                let sudo_cmd = if device_pw.is_some() {
                    format!(
                        "sudo -S -p '' -- tar -cf - -C {} -- {}",
                        shell_quote(remote_parent),
                        quoted_names.join(" ")
                    )
                } else {
                    format!(
                        "sudo -n -- tar -cf - -C {} -- {}",
                        shell_quote(remote_parent),
                        quoted_names.join(" ")
                    )
                };
                self.run_remote_tar_to_local(
                    job_id,
                    conn,
                    &sudo_cmd,
                    device_pw,
                    names,
                    local_dst_dir,
                    cancel,
                )
                .await
            }
            Err(err) => Err(err),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_remote_tar_to_local(
        &self,
        job_id: &str,
        conn: &Arc<SshConnection>,
        cmd: &str,
        stdin_pw: Option<&str>,
        top_names: &[String],
        local_dst_dir: &Path,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let tok = Uuid::new_v4().simple().to_string();
        let stage_dir = local_dst_dir.join(format!(".edge-tools-stage-{tok}"));
        tokio::fs::create_dir_all(&stage_dir).await?;

        let mut channel = match conn.open_exec_channel(cmd).await {
            Ok(c) => c,
            Err(e) => {
                let _ = tokio::fs::remove_dir_all(&stage_dir).await;
                return Err(e);
            }
        };
        if let Some(pw) = stdin_pw {
            let line = format!("{pw}\n");
            let _ = channel.data(line.as_bytes()).await;
            let _ = channel.eof().await;
        }

        let (tx, rx) = tokio_mpsc::channel::<Vec<u8>>(32);
        let stage_for_unpack = stage_dir.clone();
        let cancel_for_unpack = cancel.clone();

        let unpack_handle = tokio::task::spawn_blocking(move || -> AppResult<()> {
            let reader = SyncChannelReader::new(rx, cancel_for_unpack.clone());
            unpack_tar_safely(reader, &stage_for_unpack, &cancel_for_unpack)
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
                            res = tx.send(vec) => {
                                res.map_err(|_| AppError::Io("本机解包线程提前退出".into()))?;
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
            drop(tx);
            let _ = channel.close().await;
            let unpack_res = unpack_handle
                .await
                .map_err(|e| AppError::Internal(format!("解包线程异常: {e}")))?;
            unpack_res?;
            if exit_code != 0 {
                let err_msg = String::from_utf8_lossy(&stderr).trim().to_string();
                return Err(AppError::Io(if err_msg.is_empty() {
                    format!("远端打包流失败 (exit {exit_code})")
                } else {
                    err_msg
                }));
            }
            Ok(())
        }
        .await;

        if let Err(err) = pump_res {
            let _ = tokio::fs::remove_dir_all(&stage_dir).await;
            return Err(err);
        }

        if let Err(err) = local_commit_entries(&stage_dir, local_dst_dir, top_names) {
            let _ = tokio::fs::remove_dir_all(&stage_dir).await;
            return Err(err);
        }
        let _ = tokio::fs::remove_dir_all(&stage_dir).await;
        Ok(done)
    }
}
