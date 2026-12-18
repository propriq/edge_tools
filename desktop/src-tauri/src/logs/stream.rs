use super::service::{
    read_local_delta, read_remote_delta, ActiveStreamHandle, LogChunkEvent, LogEventSink,
    LogService, LogStreamMode, LogStreamState, LogStreamStatusEvent, DEFAULT_TAIL_BYTES,
    MAX_BACKFILL_BYTES, STREAM_CHUNK_MAX,
};
use crate::error::AppError;
use crate::runtime::{DeviceLifecyclePhase, DeviceRuntimeManager, DeviceTransport};
use crate::ssh::{shell_quote, SshConnection};
use russh::ChannelMsg;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

/// Coalesce burst stdout frames over a short 35ms window while emitting the first complete line
/// after an idle gap immediately (0ms extra delay).
const PUSH_COALESCE_WINDOW: Duration = Duration::from_millis(35);
const PUSH_CLOSE_TIMEOUT: Duration = Duration::from_millis(300);
const ACTIVE_POLL_WINDOW: Duration = Duration::from_secs(3);
const LOCAL_POLL_ACTIVE: Duration = Duration::from_millis(80);
const LOCAL_POLL_IDLE: Duration = Duration::from_millis(220);
const LOCAL_CATCHUP_PACE: Duration = Duration::from_millis(25);
const REMOTE_POLL_ACTIVE: Duration = Duration::from_millis(150);
const REMOTE_POLL_IDLE: Duration = Duration::from_millis(300);
const REMOTE_CATCHUP_PACE: Duration = Duration::from_millis(35);
const ERROR_RETRY_INTERVAL: Duration = Duration::from_millis(1500);
const CTRL_PREFIX: &str = "__ET_CTRL__ ";
const ERR_PREFIX: &str = "__ET_ERR__ ";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum PushCtrlHeader {
    Ok { start: u64 },
    Reset { start: u64 },
    Skip { start: u64, skipped: u64 },
}

pub(super) fn quote_remote_path_expr(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed == "~" {
        "\"$HOME\"".to_string()
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        format!("\"$HOME/\"{}", shell_quote(rest))
    } else {
        shell_quote(trimmed)
    }
}

pub(super) fn build_remote_tail_cmd(path: &str, offset: u64) -> String {
    let p_expr = quote_remote_path_expr(path);
    format!(
        "trap 'exit 0' HUP TERM PIPE; \
         p={p_expr}; \
         parent=$(dirname -- \"$p\"); \
         if [ ! -e \"$p\" ] && [ ! -x \"$parent\" ]; then printf '{ERR_PREFIX}无权限访问日志目录\\n' >&2; exit 42; fi; \
         if [ ! -f \"$p\" ] && [ ! -p \"$p\" ]; then printf '{ERR_PREFIX}日志文件不存在或已被移除\\n' >&2; exit 41; fi; \
         if [ ! -r \"$p\" ]; then printf '{ERR_PREFIX}无权限读取日志文件\\n' >&2; exit 42; fi; \
         sz=$(stat -L -c %s -- \"$p\" 2>/dev/null || stat -L -f %z -- \"$p\" 2>/dev/null || wc -c < \"$p\" 2>/dev/null); \
         sz=$(printf '%s' \"$sz\" | tr -dc '0-9'); \
         [ -n \"$sz\" ] || sz=0; \
         off={offset}; \
         start=\"$off\"; \
         mode=OK; \
         skipped=0; \
         if [ \"$sz\" -lt \"$off\" ]; then \
           mode=RESET; \
           if [ \"$sz\" -gt {tail} ]; then start=$((sz - {tail})); else start=0; fi; \
         elif [ $((sz - off)) -gt {max_bf} ]; then \
           mode=SKIP; \
           if [ \"$sz\" -gt {tail} ]; then start=$((sz - {tail})); else start=0; fi; \
           skipped=$((start - off)); \
         fi; \
         start1=$((start + 1)); \
         printf '{CTRL_PREFIX}%s %s %s\\n' \"$mode\" \"$start\" \"$skipped\"; \
         if tail --version >/dev/null 2>&1; then \
           exec tail -c \"+$start1\" -F -q -- \"$p\"; \
         else \
           exec tail -c \"+$start1\" -f -- \"$p\"; \
         fi",
        tail = DEFAULT_TAIL_BYTES,
        max_bf = MAX_BACKFILL_BYTES,
    )
}

pub(super) fn parse_ctrl_header(line: &str) -> Option<PushCtrlHeader> {
    let rest = line.trim_end_matches('\r').strip_prefix(CTRL_PREFIX)?;
    let mut parts = rest.split_whitespace();
    let mode = parts.next()?;
    let start: u64 = parts.next()?.parse().ok()?;
    let skipped: u64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    match mode {
        "OK" => Some(PushCtrlHeader::Ok { start }),
        "RESET" => Some(PushCtrlHeader::Reset { start }),
        "SKIP" => Some(PushCtrlHeader::Skip { start, skipped }),
        _ => None,
    }
}

struct StatusEmitter {
    sink: Arc<dyn LogEventSink>,
    stream_id: String,
    device_id: String,
    path: String,
    last: Option<(u64, LogStreamState, Option<LogStreamMode>, Option<String>)>,
}

impl StatusEmitter {
    fn new(sink: Arc<dyn LogEventSink>, stream_id: String, device_id: String, path: String) -> Self {
        Self {
            sink,
            stream_id,
            device_id,
            path,
            last: None,
        }
    }

    fn emit(
        &mut self,
        conn_epoch: u64,
        state: LogStreamState,
        mode: Option<LogStreamMode>,
        error: Option<String>,
    ) {
        let key = (conn_epoch, state, mode, error.clone());
        if self.last.as_ref() == Some(&key) {
            return;
        }
        self.last = Some(key);
        self.sink.emit_stream_status(LogStreamStatusEvent {
            stream_id: self.stream_id.clone(),
            device_id: self.device_id.clone(),
            path: self.path.clone(),
            conn_epoch,
            state,
            mode,
            error,
            updated_at: chrono::Utc::now().to_rfc3339(),
        });
    }
}

enum PushExit {
    Cancelled,
    LifecycleChanged,
    TransportClosed(String),
    PermissionDenied,
    FileError(String),
    FallbackToPoll,
}

#[allow(clippy::too_many_arguments)]
fn emit_parsed_bytes(
    sink: &Arc<dyn LogEventSink>,
    stream_id: &str,
    device_id: &str,
    path: &str,
    epoch: u64,
    bytes: &[u8],
    new_offset: u64,
    reset: bool,
    skipped_bytes: u64,
    backfilled: bool,
    partial_carry: &mut String,
) -> bool {
    if reset || skipped_bytes > 0 {
        partial_carry.clear();
    }
    if bytes.is_empty() && !reset && skipped_bytes == 0 {
        return false;
    }

    let chunk_text = String::from_utf8_lossy(bytes);
    let mut combined = String::with_capacity(partial_carry.len() + chunk_text.len());
    combined.push_str(partial_carry);
    combined.push_str(&chunk_text);

    let ends_with_nl = combined.ends_with('\n');
    let mut parts: Vec<String> = combined
        .split('\n')
        .map(|s| s.trim_end_matches('\r').to_string())
        .collect();

    if skipped_bytes > 0 && !parts.is_empty() {
        let skipped_mb = (skipped_bytes as f64) / (1024.0 * 1024.0);
        parts[0] = format!(
            "--- [后台期间新增约 {skipped_mb:.1} MB 日志，已跳过积压并从最新末尾继续实时跟踪] ---"
        );
    }

    if ends_with_nl {
        parts.pop();
        partial_carry.clear();
    } else if let Some(tail) = parts.pop() {
        *partial_carry = tail;
    }

    if !parts.is_empty() || reset {
        sink.emit_chunk(LogChunkEvent {
            stream_id: stream_id.to_string(),
            device_id: device_id.to_string(),
            path: path.to_string(),
            conn_epoch: epoch,
            lines: parts,
            byte_offset: new_offset,
            total_bytes: new_offset,
            reset,
            backfilled,
        });
        true
    } else {
        false
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_ssh_push_stream(
    runtime: &DeviceRuntimeManager,
    sink: &Arc<dyn LogEventSink>,
    status: &mut StatusEmitter,
    rx: &mut broadcast::Receiver<crate::runtime::DeviceRuntimeSnapshot>,
    cancel: &CancellationToken,
    conn: &Arc<SshConnection>,
    stream_id: &str,
    device_id: &str,
    path: &str,
    epoch: u64,
    offset: &mut u64,
    was_paused_or_offline: &mut bool,
    partial_carry: &mut String,
    use_sudo: bool,
) -> PushExit {
    let raw_script = build_remote_tail_cmd(path, *offset);
    let device_pw = if use_sudo {
        runtime.device_password(device_id).filter(|p| !p.is_empty())
    } else {
        None
    };
    let cmd = if use_sudo {
        let prefix = if device_pw.is_some() {
            "sudo -S -p '' --"
        } else {
            "sudo -n --"
        };
        format!("{prefix} sh -c {}", shell_quote(&raw_script))
    } else {
        raw_script
    };
    let mut channel = match tokio::select! {
        _ = cancel.cancelled() => return PushExit::Cancelled,
        _ = conn.wait_closed() => return PushExit::TransportClosed("SSH 连接已断开".into()),
        res = conn.open_exec_channel(&cmd) => res,
    } {
        Ok(ch) => ch,
        Err(err) => {
            if conn.is_closed() {
                return PushExit::TransportClosed(err.to_string());
            }
            return PushExit::FallbackToPoll;
        }
    };
    if use_sudo {
        if let Some(pw) = device_pw {
            let line = format!("{pw}\n");
            let _ = channel.data(line.as_bytes()).await;
        }
        let _ = channel.eof().await;
    }

    let mut header_parsed = false;
    let mut header_buf = Vec::<u8>::new();
    let mut pending_bytes = Vec::<u8>::new();
    let mut pending_reset = false;
    let mut pending_skipped = 0u64;
    let mut last_emit_at: Option<Instant> = None;
    let mut flush_deadline: Option<tokio::time::Instant> = None;
    let mut stderr_line_buf = String::new();
    let mut explicit_err: Option<String> = None;
    let mut exit_code: Option<i32> = None;

    let flush_pending = |pending_bytes: &mut Vec<u8>,
                         pending_reset: &mut bool,
                         pending_skipped: &mut u64,
                         offset: &mut u64,
                         was_paused_or_offline: &mut bool,
                         partial_carry: &mut String,
                         last_emit_at: &mut Option<Instant>,
                         flush_deadline: &mut Option<tokio::time::Instant>| {
        if pending_bytes.is_empty() && !*pending_reset && *pending_skipped == 0 {
            *flush_deadline = None;
            return;
        }
        let chunk = std::mem::take(pending_bytes);
        *offset = offset.saturating_add(chunk.len() as u64);
        let reset = std::mem::take(pending_reset);
        let skipped = std::mem::take(pending_skipped);
        let backfilled = *was_paused_or_offline || runtime.snapshot(device_id).catching_up;
        *was_paused_or_offline = false;
        emit_parsed_bytes(
            sink,
            stream_id,
            device_id,
            path,
            epoch,
            &chunk,
            *offset,
            reset,
            skipped,
            backfilled,
            partial_carry,
        );
        *last_emit_at = Some(Instant::now());
        *flush_deadline = None;
    };

    let result = loop {
        let msg = if let Some(deadline) = flush_deadline {
            tokio::select! {
                _ = cancel.cancelled() => break PushExit::Cancelled,
                _ = conn.wait_closed() => break PushExit::TransportClosed("SSH 连接已断开".into()),
                _ = tokio::time::sleep_until(deadline) => {
                    flush_pending(
                        &mut pending_bytes,
                        &mut pending_reset,
                        &mut pending_skipped,
                        offset,
                        was_paused_or_offline,
                        partial_carry,
                        &mut last_emit_at,
                        &mut flush_deadline,
                    );
                    continue;
                }
                ev = rx.recv() => {
                    match ev {
                        Ok(next_snap) => {
                            if next_snap.device_id == device_id
                                && (next_snap.conn_epoch != epoch
                                    || !matches!(next_snap.phase, DeviceLifecyclePhase::Active { .. }))
                            {
                                break PushExit::LifecycleChanged;
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break PushExit::LifecycleChanged,
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            let cur = runtime.snapshot(device_id);
                            if cur.conn_epoch != epoch
                                || !matches!(cur.phase, DeviceLifecyclePhase::Active { .. })
                            {
                                break PushExit::LifecycleChanged;
                            }
                        }
                    }
                    continue;
                }
                m = channel.wait() => m,
            }
        } else {
            tokio::select! {
                _ = cancel.cancelled() => break PushExit::Cancelled,
                _ = conn.wait_closed() => break PushExit::TransportClosed("SSH 连接已断开".into()),
                ev = rx.recv() => {
                    match ev {
                        Ok(next_snap) => {
                            if next_snap.device_id == device_id
                                && (next_snap.conn_epoch != epoch
                                    || !matches!(next_snap.phase, DeviceLifecyclePhase::Active { .. }))
                            {
                                break PushExit::LifecycleChanged;
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break PushExit::LifecycleChanged,
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            let cur = runtime.snapshot(device_id);
                            if cur.conn_epoch != epoch
                                || !matches!(cur.phase, DeviceLifecyclePhase::Active { .. })
                            {
                                break PushExit::LifecycleChanged;
                            }
                        }
                    }
                    continue;
                }
                m = channel.wait() => m,
            }
        };

        let Some(msg) = msg else {
            break if conn.is_closed() {
                PushExit::TransportClosed("SSH 连接已断开".into())
            } else if let Some(err) = explicit_err.take() {
                PushExit::FileError(err)
            } else if matches!(exit_code, Some(41) | Some(42)) {
                PushExit::FileError("日志文件不可访问".into())
            } else if !header_parsed {
                PushExit::FallbackToPoll
            } else {
                // Tail exited unexpectedly after starting; retry push (or let outer loop re-evaluate)
                PushExit::FileError("远端日志推流意外中断，正在重新接管".into())
            };
        };

        match msg {
            ChannelMsg::Data { data } => {
                let mut payload: &[u8] = &data;
                if !header_parsed {
                    header_buf.extend_from_slice(payload);
                    if let Some(nl) = header_buf.iter().position(|&b| b == b'\n') {
                        let header_line = String::from_utf8_lossy(&header_buf[..nl]).into_owned();
                        let Some(ctrl) = parse_ctrl_header(&header_line) else {
                            break PushExit::FallbackToPoll;
                        };
                        match ctrl {
                            PushCtrlHeader::Ok { start } => {
                                *offset = start;
                            }
                            PushCtrlHeader::Reset { start } => {
                                *offset = start;
                                partial_carry.clear();
                                pending_reset = true;
                            }
                            PushCtrlHeader::Skip { start, skipped } => {
                                *offset = start;
                                partial_carry.clear();
                                pending_skipped = skipped;
                            }
                        }
                        header_parsed = true;
                        runtime.mark_synced(device_id, epoch);
                        status.emit(epoch, LogStreamState::Live, Some(LogStreamMode::Push), None);

                        let remainder = header_buf.split_off(nl + 1);
                        header_buf.clear();
                        if !remainder.is_empty() {
                            pending_bytes.extend_from_slice(&remainder);
                        }
                        payload = &[];
                    } else if header_buf.len() > 512 {
                        break PushExit::FallbackToPoll;
                    } else {
                        continue;
                    }
                } else {
                    status.emit(epoch, LogStreamState::Live, Some(LogStreamMode::Push), None);
                }

                if !payload.is_empty() {
                    pending_bytes.extend_from_slice(payload);
                }

                // Flush in bounded <= STREAM_CHUNK_MAX slices so bursts never blast huge JSON frames
                while pending_bytes.len() >= STREAM_CHUNK_MAX {
                    let tail = pending_bytes.split_off(STREAM_CHUNK_MAX);
                    flush_pending(
                        &mut pending_bytes,
                        &mut pending_reset,
                        &mut pending_skipped,
                        offset,
                        was_paused_or_offline,
                        partial_carry,
                        &mut last_emit_at,
                        &mut flush_deadline,
                    );
                    pending_bytes = tail;
                }

                let idle_since_last = last_emit_at
                    .is_none_or(|t| t.elapsed() >= PUSH_COALESCE_WINDOW);
                let has_complete_line = pending_bytes.contains(&b'\n');

                if !pending_bytes.is_empty() && idle_since_last && has_complete_line {
                    flush_pending(
                        &mut pending_bytes,
                        &mut pending_reset,
                        &mut pending_skipped,
                        offset,
                        was_paused_or_offline,
                        partial_carry,
                        &mut last_emit_at,
                        &mut flush_deadline,
                    );
                } else if (!pending_bytes.is_empty() || pending_reset || pending_skipped > 0)
                    && flush_deadline.is_none()
                {
                    flush_deadline = Some(tokio::time::Instant::now() + PUSH_COALESCE_WINDOW);
                }
            }
            ChannelMsg::ExtendedData { data, ext: 1 } => {
                stderr_line_buf.push_str(&String::from_utf8_lossy(&data));
                if stderr_line_buf.len() > 8192 {
                    let keep_from = stderr_line_buf.len() - 4096;
                    stderr_line_buf.drain(..keep_from);
                }
                while let Some(nl) = stderr_line_buf.find('\n') {
                    let line = stderr_line_buf[..nl].trim().to_string();
                    stderr_line_buf.drain(..=nl);
                    if line.is_empty() {
                        continue;
                    }
                    if let Some(msg) = line.strip_prefix(ERR_PREFIX) {
                        explicit_err = Some(msg.trim().to_string());
                        continue;
                    }
                    let lower = line.to_ascii_lowercase();
                    if lower.contains("file truncated") || lower.contains("has been replaced") {
                        // Log rotated/truncated under GNU `tail -F`: reset frontend buffer cleanly
                        flush_pending(
                            &mut pending_bytes,
                            &mut pending_reset,
                            &mut pending_skipped,
                            offset,
                            was_paused_or_offline,
                            partial_carry,
                            &mut last_emit_at,
                            &mut flush_deadline,
                        );
                        partial_carry.clear();
                        *offset = 0;
                        pending_reset = true;
                        flush_deadline =
                            Some(tokio::time::Instant::now() + PUSH_COALESCE_WINDOW);
                        status.emit(epoch, LogStreamState::Live, Some(LogStreamMode::Push), None);
                    } else if lower.contains("has appeared") {
                        status.emit(epoch, LogStreamState::Live, Some(LogStreamMode::Push), None);
                    } else if lower.contains("inaccessible")
                        || lower.contains("no such file")
                        || lower.contains("permission denied")
                        || lower.contains("cannot open")
                    {
                        status.emit(
                            epoch,
                            LogStreamState::Error,
                            Some(LogStreamMode::Push),
                            Some(line),
                        );
                    }
                }
            }
            ChannelMsg::ExitStatus { exit_status } => {
                exit_code = Some(exit_status as i32);
            }
            ChannelMsg::Close => {
                break if conn.is_closed() {
                    PushExit::TransportClosed("SSH 连接已断开".into())
                } else if exit_code == Some(42) && !use_sudo {
                    PushExit::PermissionDenied
                } else if let Some(err) = explicit_err.take() {
                    PushExit::FileError(err)
                } else if matches!(exit_code, Some(41) | Some(42)) {
                    PushExit::FileError("日志文件不可访问".into())
                } else if !header_parsed {
                    PushExit::FallbackToPoll
                } else {
                    PushExit::FileError("远端日志推流已结束，正在重新连接".into())
                };
            }
            _ => {}
        }
    };

    if header_parsed {
        flush_pending(
            &mut pending_bytes,
            &mut pending_reset,
            &mut pending_skipped,
            offset,
            was_paused_or_offline,
            partial_carry,
            &mut last_emit_at,
            &mut flush_deadline,
        );
    }

    let _ = tokio::time::timeout(PUSH_CLOSE_TIMEOUT, channel.close()).await;
    result
}

impl LogService {
    /// Start an offset-based live log stream tied strictly to `DeviceRuntimeManager`:
    /// - Streams only while device is `Active`.
    /// - Pauses immediately with ZERO I/O when device enters `WarmIdle` / `Cool` / `Reconnecting` / `Offline`.
    /// - Uses real-time SSH `tail -F` push streaming (sub-50ms latency, zero SFTP lock contention)
    ///   with automatic fallback to adaptive SFTP polling for restricted SFTP-only servers.
    /// - Emits truthful `LogStreamStatusEvent` transitions (`Syncing` / `Live` / `Paused` / `Error`).
    pub fn start_stream(
        &self,
        stream_id: String,
        device_id: String,
        path: String,
        initial_offset: u64,
    ) {
        self.stop_stream(&stream_id);
        let cancel = CancellationToken::new();
        {
            let mut guard = self.streams.lock().unwrap();
            guard.insert(
                stream_id.clone(),
                ActiveStreamHandle {
                    device_id: device_id.clone(),
                    cancel: cancel.clone(),
                },
            );
        }

        let runtime = self.runtime.clone();
        let sink = Arc::clone(&self.sink);
        let is_gz = path.to_ascii_lowercase().ends_with(".gz");
        if is_gz {
            return; // Archived .gz logs are immutable; no live tail needed
        }

        tokio::spawn(async move {
            let mut rx = runtime.subscribe();
            let mut offset = initial_offset;
            let mut was_paused_or_offline = false;
            let mut partial_carry = String::new();
            let mut cached_resolved_path: Option<(u64, String)> = None;
            let mut push_unsupported_epoch: Option<u64> = None;
            let mut push_sudo_epoch: Option<u64> = None;
            let mut last_data_at: Option<Instant> = None;
            let mut status =
                StatusEmitter::new(Arc::clone(&sink), stream_id.clone(), device_id.clone(), path.clone());

            loop {
                if cancel.is_cancelled() {
                    break;
                }

                let snap = runtime.snapshot(&device_id);
                let is_active = matches!(snap.phase, DeviceLifecyclePhase::Active { .. });

                if !is_active {
                    // Device is WarmIdle / Cool / Reconnecting / Offline -> ZERO polling I/O!
                    was_paused_or_offline = true;
                    status.emit(snap.conn_epoch, LogStreamState::Paused, None, None);
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        res = rx.recv() => {
                            if res.is_err() {
                                tokio::time::sleep(Duration::from_millis(100)).await;
                            }
                            continue;
                        }
                    }
                }

                let Some((transport, epoch)) = runtime.try_get_transport_now(&device_id) else {
                    status.emit(snap.conn_epoch, LogStreamState::Syncing, None, None);
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };

                // Fast path: real-time SSH exec `tail -F` push streaming (0 RTT per line!)
                if let DeviceTransport::Ssh(ref conn) = transport {
                    if push_unsupported_epoch != Some(epoch) {
                        let use_sudo = push_sudo_epoch == Some(epoch);
                        status.emit(epoch, LogStreamState::Syncing, Some(LogStreamMode::Push), None);
                        match run_ssh_push_stream(
                            &runtime,
                            &sink,
                            &mut status,
                            &mut rx,
                            &cancel,
                            conn,
                            &stream_id,
                            &device_id,
                            &path,
                            epoch,
                            &mut offset,
                            &mut was_paused_or_offline,
                            &mut partial_carry,
                            use_sudo,
                        )
                        .await
                        {
                            PushExit::Cancelled => break,
                            PushExit::LifecycleChanged => continue,
                            PushExit::TransportClosed(reason) => {
                                runtime.report_transport_drop(&device_id, epoch, reason);
                                continue;
                            }
                            PushExit::PermissionDenied => {
                                push_sudo_epoch = Some(epoch);
                                continue;
                            }
                            PushExit::FileError(err_msg) => {
                                let cur = runtime.snapshot(&device_id);
                                if matches!(cur.phase, DeviceLifecyclePhase::Active { .. }) {
                                    runtime.mark_synced(&device_id, epoch);
                                }
                                status.emit(
                                    epoch,
                                    LogStreamState::Error,
                                    Some(LogStreamMode::Push),
                                    Some(err_msg),
                                );
                                tokio::select! {
                                    _ = cancel.cancelled() => break,
                                    _ = tokio::time::sleep(ERROR_RETRY_INTERVAL) => {}
                                    _ = rx.recv() => {}
                                }
                                continue;
                            }
                            PushExit::FallbackToPoll => {
                                push_unsupported_epoch = Some(epoch);
                                // Fall through immediately to adaptive SFTP polling for this epoch
                            }
                        }
                    }
                }

                // Local file OR SFTP-only fallback adaptive polling
                let is_local = matches!(transport, DeviceTransport::Local);
                let poll_res = match transport {
                    DeviceTransport::Local => read_local_delta(Path::new(&path), offset),
                    DeviceTransport::Ssh(conn) => {
                        let resolved_hint = cached_resolved_path
                            .as_ref()
                            .filter(|(ep, _)| *ep == epoch)
                            .map(|(_, p)| p.as_str());
                        let device_pw = runtime.device_password(&device_id);
                        match read_remote_delta(
                            &conn,
                            &path,
                            resolved_hint,
                            offset,
                            device_pw.as_deref(),
                        )
                        .await
                        {
                            Ok((bytes, new_offset, reset, skipped, has_more, resolved)) => {
                                if cached_resolved_path.as_ref().is_none_or(|(ep, _)| *ep != epoch) {
                                    cached_resolved_path = Some((epoch, resolved));
                                }
                                Ok((bytes, new_offset, reset, skipped, has_more))
                            }
                            Err(err) => {
                                cached_resolved_path = None;
                                conn.maybe_reset_sftp_on_error(&err).await;
                                if conn.is_closed() {
                                    runtime.report_transport_drop(&device_id, epoch, err.to_string());
                                } else if matches!(err, AppError::Timeout(_))
                                    && conn.probe_rtt(Duration::from_secs(2)).await.is_none()
                                {
                                    runtime.report_transport_drop(
                                        &device_id,
                                        epoch,
                                        format!("日志流读取超时且心跳无响应: {err}"),
                                    );
                                }
                                Err(err)
                            }
                        }
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok((Vec::new(), offset, false, 0, false)),
                };

                let mut read_more_immediately = false;
                let mut had_error = false;
                match poll_res {
                    Ok((bytes, new_offset, reset, skipped_bytes, has_more)) => {
                        read_more_immediately = has_more;
                        if !bytes.is_empty() || reset || skipped_bytes > 0 {
                            offset = new_offset;
                            last_data_at = Some(Instant::now());
                            let backfilled = was_paused_or_offline || snap.catching_up;
                            was_paused_or_offline = false;
                            if !has_more {
                                runtime.mark_synced(&device_id, epoch);
                            }
                            emit_parsed_bytes(
                                &sink,
                                &stream_id,
                                &device_id,
                                &path,
                                epoch,
                                &bytes,
                                offset,
                                reset,
                                skipped_bytes,
                                backfilled,
                                &mut partial_carry,
                            );
                        } else if was_paused_or_offline || snap.catching_up {
                            was_paused_or_offline = false;
                            runtime.mark_synced(&device_id, epoch);
                        }
                        status.emit(
                            epoch,
                            if has_more {
                                LogStreamState::Syncing
                            } else {
                                LogStreamState::Live
                            },
                            Some(LogStreamMode::Poll),
                            None,
                        );
                    }
                    Err(err) => {
                        had_error = true;
                        let cur_snap = runtime.snapshot(&device_id);
                        if matches!(cur_snap.phase, DeviceLifecyclePhase::Active { .. }) {
                            if snap.catching_up {
                                runtime.mark_synced(&device_id, epoch);
                            }
                            status.emit(
                                epoch,
                                LogStreamState::Error,
                                Some(LogStreamMode::Poll),
                                Some(err.to_string()),
                            );
                        }
                    }
                }

                if read_more_immediately {
                    let pace = if is_local {
                        LOCAL_CATCHUP_PACE
                    } else {
                        REMOTE_CATCHUP_PACE
                    };
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = tokio::time::sleep(pace) => {}
                    }
                    continue;
                }

                let recently_active = last_data_at.is_some_and(|t| t.elapsed() < ACTIVE_POLL_WINDOW);
                let poll_delay = if had_error {
                    ERROR_RETRY_INTERVAL
                } else if is_local {
                    if recently_active {
                        LOCAL_POLL_ACTIVE
                    } else {
                        LOCAL_POLL_IDLE
                    }
                } else if recently_active {
                    REMOTE_POLL_ACTIVE
                } else {
                    REMOTE_POLL_IDLE
                };

                let sleep = tokio::time::sleep(poll_delay);
                tokio::pin!(sleep);
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = &mut sleep => break,
                        ev = rx.recv() => {
                            match ev {
                                Ok(next_snap) => {
                                    if next_snap.device_id == device_id
                                        && (next_snap.conn_epoch != epoch
                                            || !matches!(next_snap.phase, DeviceLifecyclePhase::Active { .. }))
                                    {
                                        break;
                                    }
                                }
                                Err(broadcast::error::RecvError::Closed) => break,
                                Err(broadcast::error::RecvError::Lagged(_)) => {}
                            }
                        }
                    }
                }
                if cancel.is_cancelled() {
                    break;
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::NoopEventSink;
    use crate::storage::{CreateDeviceInput, Storage};
    use std::sync::Mutex;
    use tempfile::tempdir;

    #[derive(Default)]
    struct CaptureLogSink {
        chunks: Mutex<Vec<LogChunkEvent>>,
        statuses: Mutex<Vec<LogStreamStatusEvent>>,
    }

    impl LogEventSink for CaptureLogSink {
        fn emit_chunk(&self, chunk: LogChunkEvent) {
            self.chunks.lock().unwrap().push(chunk);
        }

        fn emit_stream_status(&self, status: LogStreamStatusEvent) {
            self.statuses.lock().unwrap().push(status);
        }
    }

    #[test]
    fn parse_ctrl_header_and_remote_path_quoting() {
        assert_eq!(
            parse_ctrl_header("__ET_CTRL__ OK 4096 0"),
            Some(PushCtrlHeader::Ok { start: 4096 })
        );
        assert_eq!(
            parse_ctrl_header("__ET_CTRL__ RESET 0 0\r"),
            Some(PushCtrlHeader::Reset { start: 0 })
        );
        assert_eq!(
            parse_ctrl_header("__ET_CTRL__ SKIP 1024 65536"),
            Some(PushCtrlHeader::Skip {
                start: 1024,
                skipped: 65536
            })
        );
        assert_eq!(parse_ctrl_header("random banner line"), None);

        assert_eq!(quote_remote_path_expr("~"), "\"$HOME\"");
        assert_eq!(
            quote_remote_path_expr("~/logs/app.log"),
            "\"$HOME/\"'logs/app.log'"
        );
        assert_eq!(
            quote_remote_path_expr("/var/log/a b.log"),
            "'/var/log/a b.log'"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_tail_shell_script_streams_incremental_and_reports_missing_file() {
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::process::Command;

        let dir = tempdir().unwrap();
        let missing = dir.path().join("does-not-exist.log");
        let missing_cmd = build_remote_tail_cmd(&missing.to_string_lossy(), 0);
        let out = Command::new("sh")
            .arg("-c")
            .arg(&missing_cmd)
            .output()
            .await
            .unwrap();
        assert_eq!(out.status.code(), Some(41));
        assert!(String::from_utf8_lossy(&out.stderr).contains("__ET_ERR__"));

        let log_path = dir.path().join("robot.log");
        std::fs::write(&log_path, "first\nsecond\n").unwrap();
        let initial_len = std::fs::metadata(&log_path).unwrap().len();

        let tail_cmd = build_remote_tail_cmd(&log_path.to_string_lossy(), initial_len);
        let mut child = Command::new("sh")
            .arg("-c")
            .arg(&tail_cmd)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();

        let ctrl_line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            parse_ctrl_header(&ctrl_line),
            Some(PushCtrlHeader::Ok { start: initial_len })
        );

        // Append a new line; `tail -f` must push it immediately
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&log_path)
                .unwrap();
            writeln!(f, "third-live-line").unwrap();
            f.flush().unwrap();
        }
        let pushed = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(pushed, "third-live-line");
        let _ = child.kill().await;

        // Truncated file (`size < offset`) must emit RESET control header
        std::fs::write(&log_path, "fresh\n").unwrap();
        let reset_cmd = build_remote_tail_cmd(&log_path.to_string_lossy(), 9999);
        let mut child2 = Command::new("sh")
            .arg("-c")
            .arg(&reset_cmd)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines2 = BufReader::new(child2.stdout.take().unwrap()).lines();
        let reset_ctrl = tokio::time::timeout(Duration::from_secs(2), lines2.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            parse_ctrl_header(&reset_ctrl),
            Some(PushCtrlHeader::Reset { start: 0 })
        );
        let fresh_line = tokio::time::timeout(Duration::from_secs(2), lines2.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(fresh_line, "fresh");
        let _ = child2.kill().await;
    }

    #[tokio::test]
    async fn local_stream_emits_live_chunks_and_honest_error_status() {
        let dir = tempdir().unwrap();
        let log_root = dir.path().join("logs");
        std::fs::create_dir_all(&log_root).unwrap();
        let log_path = log_root.join("live.log");
        std::fs::write(&log_path, "seed\n").unwrap();
        let init_off = std::fs::metadata(&log_path).unwrap().len();

        let storage = Storage::open(&dir.path().join("db")).unwrap();
        let dev = storage
            .create_device(CreateDeviceInput {
                name: "local-stream-dev".into(),
                short_code: None,
                kind: Some("local".into()),
                group_id: None,
                favorite: None,
                host: "localhost".into(),
                port: None,
                username: None,
                auth_type: None,
                key_path: None,
                password: None,
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: None,
                is_jump_host: None,
                host_device_id: None,
                board_role: None,
                log_root: Some(log_root.to_string_lossy().into_owned()),
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        let rt = DeviceRuntimeManager::new(storage.clone(), Arc::new(NoopEventSink));
        rt.focus_device(&dev.id).await.unwrap();
        let sink = Arc::new(CaptureLogSink::default());
        let svc = LogService::new(storage, rt, sink.clone());

        let sid = "test-live-stream".to_string();
        svc.start_stream(
            sid.clone(),
            dev.id.clone(),
            log_path.to_string_lossy().into_owned(),
            init_off,
        );

        // Append a line and expect both Live status and chunk quickly
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&log_path)
                .unwrap();
            writeln!(f, "fast-line-1").unwrap();
            f.flush().unwrap();
        }

        let mut saw_live = false;
        let mut saw_line = false;
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(30)).await;
            saw_live = sink
                .statuses
                .lock()
                .unwrap()
                .iter()
                .any(|s| s.stream_id == sid && s.state == LogStreamState::Live);
            saw_line = sink
                .chunks
                .lock()
                .unwrap()
                .iter()
                .any(|c| c.stream_id == sid && c.lines.iter().any(|l| l == "fast-line-1"));
            if saw_live && saw_line {
                break;
            }
        }
        assert!(saw_live, "expected Live stream status");
        assert!(saw_line, "expected appended line chunk");

        // Removing the file must surface an honest Error stream status
        std::fs::remove_file(&log_path).unwrap();
        let mut saw_error = false;
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(40)).await;
            saw_error = sink
                .statuses
                .lock()
                .unwrap()
                .iter()
                .any(|s| s.stream_id == sid && s.state == LogStreamState::Error && s.error.is_some());
            if saw_error {
                break;
            }
        }
        assert!(saw_error, "expected Error status after log file removal");

        svc.stop_stream(&sid);
    }
}
