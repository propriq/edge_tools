use crate::error::{AppError, AppResult};
use crate::runtime::{DeviceRuntimeManager, DeviceTransport, LeaseKind};
use crate::ssh::{expand_remote_tilde, shell_quote, SshConnection, SshPtySession};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::Instant;
use uuid::Uuid;

const MAX_SCROLLBACK_BYTES: usize = 256 * 1024;
/// True 60fps batch window (was 8ms / 125Hz, unnecessarily doubling WKWebView IPC wakes).
const BATCH_INTERVAL: Duration = Duration::from_millis(16);
const BATCH_MAX_BYTES: usize = 64 * 1024;
const HEAD_LINE_TRIM_LIMIT: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub session_id: String,
    pub device_id: String,
    pub cols: u32,
    pub rows: u32,
    pub conn_epoch: u64,
    /// True when this session appended onto preserved scrollback history of the same pane.
    #[serde(default)]
    pub inherited_history: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalDataEvent {
    pub session_id: String,
    pub device_id: String,
    pub data_b64: String,
    pub seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalScrollback {
    pub data_b64: String,
    pub seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExitEvent {
    pub session_id: String,
    pub device_id: String,
    pub reason: String,
    /// True when the session exited due to SSH transport disconnect/error rather than
    /// an intentional shell exit (`exit` / Ctrl+D), user close, or local PTY exit.
    #[serde(default)]
    pub recoverable: bool,
}

pub trait TerminalEventSink: Send + Sync + 'static {
    fn emit_data(&self, ev: TerminalDataEvent);
    fn emit_exit(&self, ev: TerminalExitEvent);
}

#[derive(Default)]
pub struct NoopTerminalSink;

impl TerminalEventSink for NoopTerminalSink {
    fn emit_data(&self, _ev: TerminalDataEvent) {}
    fn emit_exit(&self, _ev: TerminalExitEvent) {}
}

enum PtyCommand {
    Write(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Close,
}

struct ScrollbackState {
    bytes: VecDeque<u8>,
    truncated: bool,
    seq: u64,
}

impl ScrollbackState {
    fn new() -> Self {
        Self {
            bytes: VecDeque::with_capacity(8192),
            truncated: false,
            seq: 0,
        }
    }
}

struct TerminalEntry {
    device_id: String,
    cmd_tx: mpsc::UnboundedSender<PtyCommand>,
    scrollback: Arc<Mutex<ScrollbackState>>,
}

/// Adaptive output coalescer:
/// - Flushes immediately (0ms latency) when idle (>= 16ms since last flush), so interactive
///   typing and Vim navigation feel instant.
/// - Coalesces rapid output bursts into <= 32KB / 16ms batches (60fps cadence), preventing
///   IPC floods and WebView UI stalls during heavy stdout (`cat`, builds, ROS logs).
struct OutputBatcher {
    pending: Vec<u8>,
    last_flush: Instant,
    deadline: Option<Instant>,
}

impl OutputBatcher {
    fn new() -> Self {
        let now = Instant::now();
        Self {
            pending: Vec::new(),
            last_flush: now.checked_sub(BATCH_INTERVAL).unwrap_or(now),
            deadline: None,
        }
    }

    fn deadline(&self) -> Option<Instant> {
        self.deadline
    }

    fn push(&mut self, data: &[u8]) -> Option<Vec<u8>> {
        if data.is_empty() {
            return None;
        }
        self.pending.extend_from_slice(data);
        if self.pending.len() >= BATCH_MAX_BYTES || self.last_flush.elapsed() >= BATCH_INTERVAL {
            self.flush()
        } else {
            if self.deadline.is_none() {
                self.deadline = Some(self.last_flush + BATCH_INTERVAL);
            }
            None
        }
    }

    fn flush(&mut self) -> Option<Vec<u8>> {
        self.deadline = None;
        if self.pending.is_empty() {
            return None;
        }
        self.last_flush = Instant::now();
        Some(std::mem::take(&mut self.pending))
    }
}

#[derive(Clone)]
pub struct TerminalService {
    runtime: DeviceRuntimeManager,
    sink: Arc<dyn TerminalEventSink>,
    sessions: Arc<Mutex<HashMap<String, TerminalEntry>>>,
    /// Per-pane scrollback history retained across disconnects / reconnects until explicitly closed or cleared.
    pane_scrollbacks: Arc<Mutex<HashMap<String, Arc<Mutex<ScrollbackState>>>>>,
}

impl TerminalService {
    pub fn new(runtime: DeviceRuntimeManager, sink: Arc<dyn TerminalEventSink>) -> Self {
        Self {
            runtime,
            sink,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            pane_scrollbacks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn open_session(
        &self,
        device_id: &str,
        cols: u32,
        rows: u32,
        cwd: Option<&str>,
        pane_id: Option<&str>,
    ) -> AppResult<TerminalSessionInfo> {
        let session_id = format!("term-{}", Uuid::new_v4().simple());
        let lease = LeaseKind::ActiveTerminal(session_id.clone());
        self.runtime.acquire_lease(device_id, lease.clone()).await?;

        let (transport, epoch) = match self
            .runtime
            .get_transport(device_id, Duration::from_secs(20))
            .await
        {
            Ok(pair) => pair,
            Err(err) => {
                self.runtime.release_lease(device_id, &lease).await;
                return Err(err);
            }
        };

        // Open remote PTY channel BEFORE touching pane scrollback so failed reconnect attempts
        // never pollute preserved history with spurious reconnect dividers.
        enum OpenedTransport {
            Ssh(Arc<SshConnection>, SshPtySession),
            Local,
            #[cfg(test)]
            Mock,
        }

        let transfer_busy = self.runtime.has_active_transfer(device_id);
        let opened = match transport {
            DeviceTransport::Ssh(conn) => match conn
                .open_pty_with_hint(cols.max(20), rows.max(5), transfer_busy)
                .await
            {
                Ok(pty) => OpenedTransport::Ssh(conn, pty),
                Err(err) => {
                    if conn.is_closed() {
                        self.runtime.report_transport_drop(
                            device_id,
                            epoch,
                            err.to_string(),
                        );
                    }
                    self.runtime.release_lease(device_id, &lease).await;
                    return Err(err);
                }
            },
            DeviceTransport::Local => OpenedTransport::Local,
            #[cfg(test)]
            DeviceTransport::Mock { .. } => OpenedTransport::Mock,
        };

        let (scrollback, inherited_history) =
            if let Some(pid) = pane_id.filter(|s| !s.trim().is_empty()) {
                let sb = {
                    let mut map = self.pane_scrollbacks.lock().unwrap();
                    Arc::clone(
                        map.entry(pid.to_string())
                            .or_insert_with(|| Arc::new(Mutex::new(ScrollbackState::new()))),
                    )
                };
                let has_prev = !sb.lock().unwrap().bytes.is_empty();
                if has_prev {
                    append_scrollback(
                        &sb,
                        "\r\n\x1b[90m──── 已重新连接 ────\x1b[0m\r\n".as_bytes(),
                    );
                }
                (sb, has_prev)
            } else {
                (Arc::new(Mutex::new(ScrollbackState::new())), false)
            };

        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();

        // Register session BEFORE spawning reader/writer tasks so fast-exiting PTYs
        // cannot outrace `insert()` and permanently leak a dead TerminalEntry.
        self.sessions.lock().unwrap().insert(
            session_id.clone(),
            TerminalEntry {
                device_id: device_id.to_string(),
                cmd_tx,
                scrollback: Arc::clone(&scrollback),
            },
        );

        let result = match opened {
            OpenedTransport::Ssh(conn, pty) => {
                self.spawn_ssh_pty(
                    session_id.clone(),
                    device_id.to_string(),
                    epoch,
                    conn,
                    pty,
                    cwd.map(str::to_string),
                    cmd_rx,
                    Arc::clone(&scrollback),
                );
                Ok(())
            }
            OpenedTransport::Local => self.spawn_local_pty(
                session_id.clone(),
                device_id.to_string(),
                cols.max(20),
                rows.max(5),
                cwd.map(str::to_string),
                cmd_rx,
                Arc::clone(&scrollback),
            ),
            #[cfg(test)]
            OpenedTransport::Mock => Ok(()),
        };

        if let Err(err) = result {
            self.sessions.lock().unwrap().remove(&session_id);
            self.runtime.release_lease(device_id, &lease).await;
            return Err(err);
        }

        Ok(TerminalSessionInfo {
            session_id,
            device_id: device_id.to_string(),
            cols,
            rows,
            conn_epoch: epoch,
            inherited_history,
        })
    }

    pub fn write(&self, session_id: &str, data: &[u8]) -> AppResult<()> {
        let guard = self.sessions.lock().unwrap();
        let entry = guard
            .get(session_id)
            .ok_or_else(|| AppError::NotFound("终端会话已关闭".into()))?;
        entry
            .cmd_tx
            .send(PtyCommand::Write(data.to_vec()))
            .map_err(|_| AppError::Offline("终端通道已断开".into()))
    }

    /// Broadcast identical bytes to multiple split panes (e.g. multi-device parallel terminal input).
    pub fn broadcast(&self, session_ids: &[String], data: &[u8]) -> usize {
        let guard = self.sessions.lock().unwrap();
        let mut sent = 0usize;
        for sid in session_ids {
            if let Some(entry) = guard.get(sid) {
                if entry.cmd_tx.send(PtyCommand::Write(data.to_vec())).is_ok() {
                    sent += 1;
                }
            }
        }
        sent
    }

    pub fn resize(&self, session_id: &str, cols: u32, rows: u32) -> AppResult<()> {
        let guard = self.sessions.lock().unwrap();
        let entry = guard
            .get(session_id)
            .ok_or_else(|| AppError::NotFound("终端会话不存在".into()))?;
        let _ = entry.cmd_tx.send(PtyCommand::Resize {
            cols: cols.max(10),
            rows: rows.max(4),
        });
        Ok(())
    }

    /// Returns base64 scrollback buffer + monotonic sequence cursor for lossless, UTF-8/ANSI-safe
    /// replay when switching tabs, splitting panes, returning to a warm device, or viewing an
    /// offline pane's preserved history.
    pub fn get_scrollback(
        &self,
        session_id: Option<&str>,
        pane_id: Option<&str>,
    ) -> AppResult<TerminalScrollback> {
        // Release global map lock immediately and perform sanitize + Base64 encoding outside all locks.
        let scrollback = if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
            let guard = self.sessions.lock().unwrap();
            let entry = guard
                .get(sid)
                .ok_or_else(|| AppError::NotFound("终端会话不存在".into()))?;
            Arc::clone(&entry.scrollback)
        } else if let Some(pid) = pane_id.filter(|s| !s.trim().is_empty()) {
            let guard = self.pane_scrollbacks.lock().unwrap();
            match guard.get(pid) {
                Some(sb) => Arc::clone(sb),
                None => {
                    return Ok(TerminalScrollback {
                        data_b64: String::new(),
                        seq: 0,
                    });
                }
            }
        } else {
            return Err(AppError::NotFound("终端会话不存在".into()));
        };
        let (raw, truncated, seq) = {
            let sb = scrollback.lock().unwrap();
            let raw: Vec<u8> = sb.bytes.iter().copied().collect();
            (raw, sb.truncated, sb.seq)
        };
        let clean = sanitize_scrollback_head(&raw, truncated);
        Ok(TerminalScrollback {
            data_b64: STANDARD.encode(clean),
            seq,
        })
    }

    /// Clears a pane's preserved scrollback history (triggered by user's explicit "Clear terminal").
    pub fn clear_scrollback(&self, pane_id: &str) {
        if let Some(sb) = self.pane_scrollbacks.lock().unwrap().get(pane_id).cloned() {
            let mut guard = sb.lock().unwrap();
            guard.bytes.clear();
            guard.truncated = false;
        }
    }

    pub async fn close_session(
        &self,
        session_id: Option<&str>,
        pane_id: Option<&str>,
        discard_scrollback: bool,
    ) {
        if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
            let entry = self.sessions.lock().unwrap().remove(sid);
            if let Some(e) = entry {
                let _ = e.cmd_tx.send(PtyCommand::Close);
                self.runtime
                    .release_lease(&e.device_id, &LeaseKind::ActiveTerminal(sid.to_string()))
                    .await;
            }
        }
        if discard_scrollback {
            if let Some(pid) = pane_id.filter(|s| !s.trim().is_empty()) {
                self.pane_scrollbacks.lock().unwrap().remove(pid);
            }
        }
    }

    pub async fn close_all(&self) {
        let drained: Vec<(String, TerminalEntry)> =
            self.sessions.lock().unwrap().drain().collect();
        self.pane_scrollbacks.lock().unwrap().clear();
        for (sid, e) in drained {
            let _ = e.cmd_tx.send(PtyCommand::Close);
            self.runtime
                .release_lease(&e.device_id, &LeaseKind::ActiveTerminal(sid))
                .await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_ssh_pty(
        &self,
        session_id: String,
        device_id: String,
        epoch: u64,
        conn: Arc<SshConnection>,
        mut pty: SshPtySession,
        cwd: Option<String>,
        mut cmd_rx: mpsc::UnboundedReceiver<PtyCommand>,
        scrollback: Arc<Mutex<ScrollbackState>>,
    ) {
        let sink = Arc::clone(&self.sink);
        let sessions = Arc::clone(&self.sessions);
        let runtime = self.runtime.clone();

        tokio::spawn(async move {
            if let Some(banner) = pty.auth_banner.take() {
                let normalized = normalize_banner_for_terminal(&banner);
                if !normalized.is_empty() {
                    emit_batch(
                        &scrollback,
                        &sink,
                        &session_id,
                        &device_id,
                        normalized.as_bytes(),
                    );
                }
            }

            if let Some(dir) = cwd.filter(|d| !d.trim().is_empty()) {
                let expanded = expand_remote_tilde(dir.trim());
                let cd_cmd = if expanded.starts_with("$HOME") {
                    format!(" cd {expanded} 2>/dev/null; clear\n")
                } else {
                    format!(" cd {} 2>/dev/null; clear\n", shell_quote(&expanded))
                };
                let _ = pty.channel.data(cd_cmd.as_bytes()).await;
            }

            let mut batcher = OutputBatcher::new();
            let mut transport_failed = false;
            let mut recoverable = false;
            let mut received_exit_status = false;
            let exit_reason: String;

            loop {
                let flush_deadline = batcher.deadline();
                tokio::select! {
                    msg = pty.channel.wait() => {
                        match msg {
                            Some(ChannelMsg::Data { data }) => {
                                if let Some(batch) = batcher.push(&data) {
                                    emit_batch(&scrollback, &sink, &session_id, &device_id, &batch);
                                }
                            }
                            Some(ChannelMsg::ExtendedData { data, .. }) => {
                                if let Some(batch) = batcher.push(&data) {
                                    emit_batch(&scrollback, &sink, &session_id, &device_id, &batch);
                                }
                            }
                            Some(ChannelMsg::ExitStatus { .. }) => {
                                received_exit_status = true;
                            }
                            Some(ChannelMsg::Eof | ChannelMsg::Close) | None => {
                                let dropped = classify_ssh_channel_drop(
                                    pty.is_transport_closed(&conn),
                                    msg.is_none(),
                                    received_exit_status,
                                );
                                transport_failed = dropped;
                                recoverable = dropped;
                                exit_reason = if dropped {
                                    "SSH 连接已中断".into()
                                } else {
                                    "远端终端会话已结束".into()
                                };
                                break;
                            }
                            _ => {}
                        }
                    }
                    _ = conn.wait_closed() => {
                        transport_failed = true;
                        recoverable = true;
                        exit_reason = "SSH 连接已中断".into();
                        break;
                    }
                    _ = async {
                        match flush_deadline {
                            Some(d) => tokio::time::sleep_until(d).await,
                            None => std::future::pending::<()>().await,
                        }
                    } => {
                        if let Some(batch) = batcher.flush() {
                            emit_batch(&scrollback, &sink, &session_id, &device_id, &batch);
                        }
                    }
                    cmd = cmd_rx.recv() => {
                        match cmd {
                            Some(PtyCommand::Write(bytes)) => {
                                if pty.channel.data(bytes.as_slice()).await.is_err() {
                                    transport_failed = true;
                                    recoverable = true;
                                    exit_reason = "终端写入失败，连接已中断".into();
                                    break;
                                }
                            }
                            Some(PtyCommand::Resize { cols, rows }) => {
                                let _ = pty.channel.window_change(cols, rows, 0, 0).await;
                            }
                            Some(PtyCommand::Close) | None => {
                                let _ = pty.channel.eof().await;
                                let _ = pty.channel.close().await;
                                exit_reason = "用户关闭".into();
                                break;
                            }
                        }
                    }
                }
            }

            if let Some(batch) = batcher.flush() {
                emit_batch(&scrollback, &sink, &session_id, &device_id, &batch);
            }
            if exit_reason != "用户关闭" {
                append_scrollback(
                    &scrollback,
                    format!("\r\n\x1b[90m[{}]\x1b[0m\r\n", exit_reason).as_bytes(),
                );
            }

            pty.disconnect_dedicated().await;

            sessions.lock().unwrap().remove(&session_id);
            runtime
                .release_lease(&device_id, &LeaseKind::ActiveTerminal(session_id.clone()))
                .await;
            if transport_failed && conn.is_closed() {
                runtime.report_transport_drop(&device_id, epoch, exit_reason.clone());
            }
            sink.emit_exit(TerminalExitEvent {
                session_id,
                device_id,
                reason: exit_reason,
                recoverable,
            });
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_local_pty(
        &self,
        session_id: String,
        device_id: String,
        cols: u32,
        rows: u32,
        cwd: Option<String>,
        cmd_rx: mpsc::UnboundedReceiver<PtyCommand>,
        scrollback: Arc<Mutex<ScrollbackState>>,
    ) -> AppResult<()> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows as u16,
                cols: cols as u16,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| AppError::Io(format!("创建本机终端失败: {e}")))?;

        let shell = if cfg!(windows) {
            // Never read Unix `$SHELL` on Windows (Git Bash/MSYS sets POSIX paths that fail CreateProcess)
            "powershell.exe".to_string()
        } else {
            std::env::var("SHELL")
                .ok()
                .filter(|s| !s.trim().is_empty() && std::path::Path::new(s).exists())
                .unwrap_or_else(|| {
                    if cfg!(target_os = "macos") {
                        "/bin/zsh".into()
                    } else if std::path::Path::new("/bin/bash").exists() {
                        "/bin/bash".into()
                    } else {
                        "/bin/sh".into()
                    }
                })
        };
        let mut cmd = CommandBuilder::new(&shell);
        if !cfg!(windows) {
            // Desktop `.app` launches from Finder/Launcher lack TERM, which breaks Vim/colors
            cmd.env("TERM", "xterm-256color");
            cmd.env("COLORTERM", "truecolor");
        }
        let mut set_cwd = false;
        if let Some(dir) = cwd.filter(|d| !d.trim().is_empty()) {
            let expanded = if dir == "~" {
                dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from(&dir))
            } else if let Some(rest) = dir.strip_prefix("~/") {
                dirs::home_dir()
                    .map(|h| h.join(rest))
                    .unwrap_or_else(|| std::path::PathBuf::from(&dir))
            } else {
                std::path::PathBuf::from(&dir)
            };
            if expanded.exists() {
                cmd.cwd(expanded);
                set_cwd = true;
            }
        }
        // Always default to user home directory (prevents Windows ConPTY failing when app is launched from a UNC share)
        if !set_cwd {
            if let Some(home) = dirs::home_dir() {
                if home.exists() {
                    cmd.cwd(home);
                }
            }
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .or_else(|first_err| {
                if cfg!(windows) {
                    let mut fallback = CommandBuilder::new("cmd.exe");
                    if let Some(home) = dirs::home_dir() {
                        if home.exists() {
                            fallback.cwd(home);
                        }
                    }
                    pair.slave.spawn_command(fallback).map_err(|_| first_err)
                } else {
                    Err(first_err)
                }
            })
            .map_err(|e| AppError::Io(format!("启动本机 Shell 失败: {e}")))?;
        let mut killer = child.clone_killer();
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| AppError::Io(format!("读取本机 PTY 失败: {e}")))?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|e| AppError::Io(format!("写入本机 PTY 失败: {e}")))?;
        let master: Box<dyn MasterPty + Send> = pair.master;

        // Bounded channel bridges blocking PTY reader into adaptive async coalescer
        let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(64);

        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if out_tx.blocking_send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
            drop(out_tx);
            let _ = child.wait();
        });

        let sink_r = Arc::clone(&self.sink);
        let sb_r = Arc::clone(&scrollback);
        let sid_r = session_id.clone();
        let dev_r = device_id.clone();
        let sessions_r = Arc::clone(&self.sessions);
        let runtime_r = self.runtime.clone();

        tokio::spawn(async move {
            let mut batcher = OutputBatcher::new();
            loop {
                let flush_deadline = batcher.deadline();
                tokio::select! {
                    chunk = out_rx.recv() => {
                        match chunk {
                            Some(bytes) => {
                                if let Some(batch) = batcher.push(&bytes) {
                                    emit_batch(&sb_r, &sink_r, &sid_r, &dev_r, &batch);
                                }
                            }
                            None => break,
                        }
                    }
                    _ = async {
                        match flush_deadline {
                            Some(d) => tokio::time::sleep_until(d).await,
                            None => std::future::pending::<()>().await,
                        }
                    } => {
                        if let Some(batch) = batcher.flush() {
                            emit_batch(&sb_r, &sink_r, &sid_r, &dev_r, &batch);
                        }
                    }
                }
            }

            if let Some(batch) = batcher.flush() {
                emit_batch(&sb_r, &sink_r, &sid_r, &dev_r, &batch);
            }
            append_scrollback(&sb_r, "\r\n\x1b[90m[本机终端已退出]\x1b[0m\r\n".as_bytes());
            sessions_r.lock().unwrap().remove(&sid_r);
            runtime_r
                .release_lease(&dev_r, &LeaseKind::ActiveTerminal(sid_r.clone()))
                .await;
            sink_r.emit_exit(TerminalExitEvent {
                session_id: sid_r,
                device_id: dev_r,
                reason: "本机终端已退出".into(),
                recoverable: false,
            });
        });

        // Writer + resize + clean process teardown on a dedicated OS thread
        // so blocking `std::io::Write` / PTY ioctls never stall Tokio async worker threads.
        std::thread::spawn(move || {
            let mut cmd_rx = cmd_rx;
            while let Some(cmd) = cmd_rx.blocking_recv() {
                match cmd {
                    PtyCommand::Write(bytes) => {
                        if writer.write_all(&bytes).is_err() {
                            break;
                        }
                        let _ = writer.flush();
                    }
                    PtyCommand::Resize { cols, rows } => {
                        let _ = master.resize(PtySize {
                            rows: rows as u16,
                            cols: cols as u16,
                            pixel_width: 0,
                            pixel_height: 0,
                        });
                    }
                    PtyCommand::Close => {
                        let _ = killer.kill();
                        break;
                    }
                }
            }
        });

        Ok(())
    }
}

fn emit_batch(
    scrollback: &Mutex<ScrollbackState>,
    sink: &Arc<dyn TerminalEventSink>,
    session_id: &str,
    device_id: &str,
    data: &[u8],
) {
    let seq = append_scrollback(scrollback, data);
    sink.emit_data(TerminalDataEvent {
        session_id: session_id.to_string(),
        device_id: device_id.to_string(),
        data_b64: STANDARD.encode(data),
        seq,
    });
}

fn append_scrollback(buf: &Mutex<ScrollbackState>, data: &[u8]) -> u64 {
    let mut guard = buf.lock().unwrap();
    guard.seq = guard.seq.saturating_add(1);
    if data.len() >= MAX_SCROLLBACK_BYTES {
        guard.bytes.clear();
        guard.bytes.extend(&data[data.len() - MAX_SCROLLBACK_BYTES..]);
        guard.truncated = true;
        return guard.seq;
    }
    let overflow = (guard.bytes.len() + data.len()).saturating_sub(MAX_SCROLLBACK_BYTES);
    if overflow > 0 {
        guard.truncated = true;
        guard.bytes.drain(..overflow);
    }
    guard.bytes.extend(data);
    guard.seq
}

/// When the ring buffer has wrapped, trimming up to the first newline (within a short cap) or
/// UTF-8 codepoint start prevents replaying a chopped multi-byte char or mid-ANSI escape tail.
fn sanitize_scrollback_head(raw: &[u8], truncated: bool) -> &[u8] {
    if !truncated || raw.is_empty() {
        return raw;
    }
    let search_cap = raw.len().min(HEAD_LINE_TRIM_LIMIT);
    if let Some(nl_pos) = raw[..search_cap].iter().position(|&b| b == b'\n') {
        if nl_pos + 1 < raw.len() {
            return &raw[nl_pos + 1..];
        }
    }
    let mut start = 0usize;
    while start < raw.len() && (raw[start] & 0b1100_0000) == 0b1000_0000 {
        start += 1;
    }
    &raw[start..]
}

/// Normalizes bare `\n` line endings from `SSH_MSG_USERAUTH_BANNER` into `\r\n` so xterm.js
/// renders pre-auth banners without staircase indentation.
fn normalize_banner_for_terminal(banner: &str) -> String {
    let mut out = String::with_capacity(banner.len() + 16);
    let mut prev_cr = false;
    for ch in banner.chars() {
        if ch == '\n' && !prev_cr {
            out.push('\r');
        }
        out.push(ch);
        prev_cr = ch == '\r';
    }
    out
}

/// Distinguishes an unexpected SSH transport drop from an intentional shell exit (`exit` / Ctrl+D).
fn classify_ssh_channel_drop(
    conn_closed: bool,
    channel_stream_ended_abruptly: bool,
    received_exit_status: bool,
) -> bool {
    conn_closed || (channel_stream_ended_abruptly && !received_exit_status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_banner_converts_bare_lf_without_doubling_crlf() {
        assert_eq!(normalize_banner_for_terminal(""), "");
        assert_eq!(
            normalize_banner_for_terminal("hello\nworld\n"),
            "hello\r\nworld\r\n"
        );
        assert_eq!(
            normalize_banner_for_terminal("hello\r\nworld\r\n"),
            "hello\r\nworld\r\n"
        );
        assert_eq!(
            normalize_banner_for_terminal("a\r\nb\nc"),
            "a\r\nb\r\nc"
        );
    }

    #[test]
    fn ssh_channel_drop_distinguishes_transport_loss_from_shell_exit() {
        // Intentional `exit` / Ctrl+D on a healthy SSH connection
        assert!(!classify_ssh_channel_drop(false, false, true));
        assert!(!classify_ssh_channel_drop(false, true, true));
        assert!(!classify_ssh_channel_drop(false, false, false));

        // Transport closed or channel dropped abruptly without exit status
        assert!(classify_ssh_channel_drop(true, false, false));
        assert!(classify_ssh_channel_drop(true, true, true));
        assert!(classify_ssh_channel_drop(false, true, false));
    }

    #[test]
    fn scrollback_tracks_seq_and_truncation() {
        let sb = Mutex::new(ScrollbackState::new());
        let s1 = append_scrollback(&sb, b"hello\n");
        let s2 = append_scrollback(&sb, b"world\n");
        assert_eq!(s1, 1);
        assert_eq!(s2, 2);
        {
            let g = sb.lock().unwrap();
            assert!(!g.truncated);
            let collected: Vec<u8> = g.bytes.iter().copied().collect();
            assert_eq!(collected, b"hello\nworld\n");
        }

        let big = vec![b'a'; MAX_SCROLLBACK_BYTES + 100];
        let s3 = append_scrollback(&sb, &big);
        assert_eq!(s3, 3);
        let g = sb.lock().unwrap();
        assert!(g.truncated);
        assert_eq!(g.bytes.len(), MAX_SCROLLBACK_BYTES);
    }

    #[test]
    fn sanitize_scrollback_drops_chopped_ansi_and_utf8_prefix() {
        let untrimmed = b"38;5;196mhello\nsecond line\n";
        assert_eq!(sanitize_scrollback_head(untrimmed, false), untrimmed);
        assert_eq!(
            sanitize_scrollback_head(untrimmed, true),
            b"second line\n"
        );

        // Split UTF-8 '中' (E4 B8 AD) with no newline
        let split_utf8 = &[0xB8, 0xAD, b'o', b'k'];
        assert_eq!(sanitize_scrollback_head(split_utf8, true), b"ok");
    }

    #[test]
    fn output_batcher_flushes_immediately_when_idle_and_coalesces_bursts() {
        let mut batcher = OutputBatcher::new();
        // Idle first push flushes immediately (0ms interactive echo)
        let first = batcher.push(b"a");
        assert_eq!(first, Some(b"a".to_vec()));
        assert!(batcher.deadline().is_none());

        // Immediate follow-up burst within 16ms is coalesced
        assert!(batcher.push(b"b").is_none());
        assert!(batcher.push(b"c").is_none());
        assert!(batcher.deadline().is_some());

        // Reaching BATCH_MAX_BYTES forces immediate flush
        let big = vec![b'x'; BATCH_MAX_BYTES];
        let flushed = batcher.push(&big).expect("should flush on size limit");
        assert_eq!(flushed.len(), BATCH_MAX_BYTES + 2);
        assert!(batcher.deadline().is_none());
    }

    #[tokio::test]
    async fn pane_scrollback_survives_reconnect_and_discards_on_explicit_close() {
        use crate::runtime::manager::{DisconnectCallback, TransportConnector};
        use crate::runtime::NoopEventSink;
        use crate::storage::{CreateDeviceInput, Storage};
        use std::future::Future;
        use std::pin::Pin;
        use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize};
        use tokio_util::sync::CancellationToken;

        struct MockConnector;
        impl TransportConnector for MockConnector {
            fn connect(
                &self,
                _storage: Storage,
                device_id: String,
                _keepalive_secs: u64,
                _cancel: CancellationToken,
                _on_disconnect: DisconnectCallback,
            ) -> Pin<Box<dyn Future<Output = AppResult<DeviceTransport>> + Send>> {
                Box::pin(async move {
                    Ok(DeviceTransport::Mock {
                        id: device_id,
                        closed: Arc::new(AtomicBool::new(false)),
                        latency_ms: Arc::new(AtomicU64::new(1)),
                        probe_next_ms: Arc::new(Mutex::new(Some(1))),
                        probe_calls: Arc::new(AtomicUsize::new(0)),
                    })
                })
            }
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let storage = Storage::open(dir.path()).expect("temp db");
        let dev = storage
            .create_device(CreateDeviceInput {
                name: "TestBot".into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: "10.0.0.2".into(),
                port: Some(22),
                username: Some("root".into()),
                auth_type: Some("password".into()),
                key_path: None,
                password: Some("pw".into()),
                passphrase: None,
                copy_secret_from_device_id: None,
                jump_device_id: None,
                is_jump_host: None,
                host_device_id: None,
                board_role: None,
                log_root: None,
                default_dir: None,
                web_port: None,
                notes: None,
            })
            .expect("insert dev");
        let mgr = DeviceRuntimeManager::with_connector(
            storage,
            Arc::new(MockConnector),
            Arc::new(NoopEventSink),
        );
        let svc = TerminalService::new(mgr, Arc::new(NoopTerminalSink));

        // 1. Open first session for pane-1 and write output into its scrollback
        let s1 = svc
            .open_session(&dev.id, 80, 24, None, Some("pane-1"))
            .await
            .expect("open s1");
        assert!(!s1.inherited_history);
        {
            let sb = svc
                .sessions
                .lock()
                .unwrap()
                .get(&s1.session_id)
                .unwrap()
                .scrollback
                .clone();
            append_scrollback(&sb, b"prev-cmd-output\r\n");
        }

        // 2. Simulate disconnect (close session WITHOUT discarding pane scrollback)
        svc.close_session(Some(&s1.session_id), Some("pane-1"), false)
            .await;
        assert!(svc.get_scrollback(Some(&s1.session_id), None).is_err());

        // Offline archive read still returns previous output
        let archived = svc
            .get_scrollback(None, Some("pane-1"))
            .expect("archived scrollback");
        let archived_text =
            String::from_utf8(STANDARD.decode(&archived.data_b64).unwrap()).unwrap();
        assert!(archived_text.contains("prev-cmd-output"));

        // 3. Reconnect on the same pane -> inherits history + appends reconnect divider
        let s2 = svc
            .open_session(&dev.id, 80, 24, None, Some("pane-1"))
            .await
            .expect("open s2");
        assert!(s2.inherited_history);
        {
            let sb = svc
                .sessions
                .lock()
                .unwrap()
                .get(&s2.session_id)
                .unwrap()
                .scrollback
                .clone();
            append_scrollback(&sb, b"after-reconnect-prompt\r\n");
        }
        let combined = svc
            .get_scrollback(Some(&s2.session_id), None)
            .expect("combined scrollback");
        let combined_text =
            String::from_utf8(STANDARD.decode(&combined.data_b64).unwrap()).unwrap();
        assert!(combined_text.contains("prev-cmd-output"));
        assert!(combined_text.contains("已重新连接"));
        assert!(combined_text.contains("after-reconnect-prompt"));

        // 4. Explicit clear empties scrollback
        svc.clear_scrollback("pane-1");
        let cleared = svc
            .get_scrollback(Some(&s2.session_id), None)
            .expect("cleared");
        assert!(cleared.data_b64.is_empty());

        // 5. Explicit close with discard frees pane entry
        svc.close_session(Some(&s2.session_id), Some("pane-1"), true)
            .await;
        assert!(!svc.pane_scrollbacks.lock().unwrap().contains_key("pane-1"));
    }
}
