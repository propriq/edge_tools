use super::scrollback::ScrollbackState;
use crate::error::{AppError, AppResult};
use crate::runtime::{DeviceRuntimeManager, DeviceTransport, LeaseKind};
use crate::ssh::{expand_remote_tilde, shell_quote, SshConnection, SshPtySession};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// True 60fps batch window (was 8ms / 125Hz, unnecessarily doubling WKWebView IPC wakes).
const BATCH_INTERVAL: Duration = Duration::from_millis(16);
const BATCH_MAX_BYTES: usize = 64 * 1024;
const PROMPT_READY_IDLE: Duration = Duration::from_millis(180);
const PROMPT_READY_MAX_WAIT: Duration = Duration::from_millis(1400);
const INIT_STEP_PACING: Duration = Duration::from_millis(35);
const MIN_WAIT_DIRECTIVE_MS: u64 = 50;
const MAX_WAIT_DIRECTIVE_MS: u64 = 15_000;

#[derive(Debug, Clone, PartialEq, Eq)]
enum InitStep {
    Write(String),
    Wait(Duration),
}

/// Prompt-ready startup injector: waits until the shell emits its initial MOTD/prompt burst
/// and goes idle for `PROMPT_READY_IDLE` (capped at `PROMPT_READY_MAX_WAIT` from session start)
/// before sequentially dispatching startup steps into `cmd_tx`.
/// Cancellable on user input preemption (`Ctrl+C` / manual typing) or session shutdown.
struct StartupGate {
    steps: Option<Vec<InitStep>>,
    cmd_tx: Option<mpsc::UnboundedSender<PtyCommand>>,
    cancel: CancellationToken,
    max_deadline: Instant,
    deadline: Option<Instant>,
}

impl StartupGate {
    fn new(
        steps: Vec<InitStep>,
        cmd_tx: mpsc::UnboundedSender<PtyCommand>,
        cancel: CancellationToken,
    ) -> Self {
        let now = Instant::now();
        let max_deadline = now + PROMPT_READY_MAX_WAIT;
        if steps.is_empty() {
            Self {
                steps: None,
                cmd_tx: None,
                cancel,
                max_deadline,
                deadline: None,
            }
        } else {
            Self {
                steps: Some(steps),
                cmd_tx: Some(cmd_tx),
                cancel,
                max_deadline,
                deadline: Some(max_deadline),
            }
        }
    }

    fn deadline(&self) -> Option<Instant> {
        self.deadline
    }

    fn on_output(&mut self) {
        if self.steps.is_none() || self.cancel.is_cancelled() {
            return;
        }
        let settled = Instant::now() + PROMPT_READY_IDLE;
        self.deadline = Some(settled.min(self.max_deadline));
    }

    fn cancel(&mut self) {
        self.deadline = None;
        self.steps = None;
        self.cmd_tx = None;
        self.cancel.cancel();
    }

    fn fire(&mut self) {
        self.deadline = None;
        if self.cancel.is_cancelled() {
            self.steps = None;
            self.cmd_tx = None;
            return;
        }
        let (Some(steps), Some(cmd_tx)) = (self.steps.take(), self.cmd_tx.take()) else {
            return;
        };
        let cancel = self.cancel.clone();
        tokio::spawn(async move {
            let len = steps.len();
            for (idx, step) in steps.iter().enumerate() {
                if cancel.is_cancelled() {
                    break;
                }
                match step {
                    InitStep::Write(line) => {
                        if cmd_tx
                            .send(PtyCommand::InitWrite(line.as_bytes().to_vec()))
                            .is_err()
                        {
                            break;
                        }
                        if matches!(steps.get(idx + 1), Some(InitStep::Write(_))) && idx + 1 < len {
                            tokio::select! {
                                _ = cancel.cancelled() => break,
                                _ = tokio::time::sleep(INIT_STEP_PACING) => {}
                            }
                        }
                    }
                    InitStep::Wait(dur) => {
                        tokio::select! {
                            _ = cancel.cancelled() => break,
                            _ = tokio::time::sleep(*dur) => {}
                        }
                    }
                }
            }
        });
    }
}

fn parse_wait_directive(trimmed: &str) -> Option<Duration> {
    let lower = trimmed.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("#wait")
        .or_else(|| lower.strip_prefix("#sleep"))?;
    let rest = rest.trim();
    if rest.is_empty() {
        return None;
    }
    let num_str = rest.strip_suffix("ms").unwrap_or(rest).trim();
    let ms = num_str.parse::<u64>().ok()?;
    Some(Duration::from_millis(
        ms.clamp(MIN_WAIT_DIRECTIVE_MS, MAX_WAIT_DIRECTIVE_MS),
    ))
}

fn parse_init_steps_with_eol(script: &str, eol: &str) -> Vec<InitStep> {
    let mut steps = Vec::new();
    for raw in script.replace("\r\n", "\n").split('\n') {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(dur) = parse_wait_directive(trimmed) {
            steps.push(InitStep::Wait(dur));
        } else {
            steps.push(InitStep::Write(format!("{raw}{eol}")));
        }
    }
    steps
}

fn format_remote_cd_target(dir: &str) -> String {
    let expanded = expand_remote_tilde(dir);
    if expanded == "$HOME" {
        "\"$HOME\"".to_string()
    } else if let Some(rest) = expanded.strip_prefix("$HOME/") {
        format!("\"$HOME\"/{}", shell_quote(rest))
    } else {
        shell_quote(&expanded)
    }
}

fn build_startup_steps(cwd: Option<&str>, init_cmd: Option<&str>, is_local: bool) -> Vec<InitStep> {
    let eol = if is_local && cfg!(windows) { "\r" } else { "\n" };
    let init_steps = init_cmd
        .map(|s| parse_init_steps_with_eol(s, eol))
        .unwrap_or_default();
    if is_local {
        return init_steps;
    }

    let mut steps = Vec::new();
    if let Some(dir) = cwd.map(str::trim).filter(|d| !d.is_empty()) {
        let cd_target = format_remote_cd_target(dir);
        if init_steps.is_empty() {
            steps.push(InitStep::Write(format!(
                " cd {cd_target} 2>/dev/null; clear\n"
            )));
        } else {
            steps.push(InitStep::Write(format!(" cd {cd_target} 2>/dev/null\n")));
            steps.push(InitStep::Wait(Duration::from_millis(60)));
        }
    }
    steps.extend(init_steps);
    steps
}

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
    #[serde(default)]
    pub in_alt_screen: bool,
    #[serde(default)]
    pub alt_truncated: bool,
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
    InitWrite(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Close,
}

struct TerminalEntry {
    device_id: String,
    cmd_tx: mpsc::UnboundedSender<PtyCommand>,
    init_cancel: CancellationToken,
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
        init_cmd: Option<&str>,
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
                let has_prev = {
                    let mut guard = sb.lock().unwrap();
                    guard.reset_for_session_boundary();
                    guard.has_history()
                };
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
        let cmd_tx_init = cmd_tx.clone();
        let init_cancel = CancellationToken::new();

        // Register session BEFORE spawning reader/writer tasks so fast-exiting PTYs
        // cannot outrace `insert()` and permanently leak a dead TerminalEntry.
        self.sessions.lock().unwrap().insert(
            session_id.clone(),
            TerminalEntry {
                device_id: device_id.to_string(),
                cmd_tx,
                init_cancel: init_cancel.clone(),
                scrollback: Arc::clone(&scrollback),
            },
        );

        let result = match opened {
            OpenedTransport::Ssh(conn, pty) => {
                let startup_steps = build_startup_steps(cwd, init_cmd, false);
                self.spawn_ssh_pty(
                    session_id.clone(),
                    device_id.to_string(),
                    epoch,
                    conn,
                    pty,
                    startup_steps,
                    init_cancel,
                    cmd_tx_init,
                    cmd_rx,
                    Arc::clone(&scrollback),
                );
                Ok(())
            }
            OpenedTransport::Local => {
                let startup_steps = build_startup_steps(cwd, init_cmd, true);
                self.spawn_local_pty(
                    session_id.clone(),
                    device_id.to_string(),
                    cols.max(20),
                    rows.max(5),
                    cwd.map(str::to_string),
                    startup_steps,
                    init_cancel,
                    cmd_tx_init,
                    cmd_rx,
                    Arc::clone(&scrollback),
                )
            }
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
        entry.init_cancel.cancel();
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
                entry.init_cancel.cancel();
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
                        in_alt_screen: false,
                        alt_truncated: false,
                    });
                }
            }
        } else {
            return Err(AppError::NotFound("终端会话不存在".into()));
        };
        let snap = scrollback.lock().unwrap().snapshot();
        Ok(TerminalScrollback {
            data_b64: STANDARD.encode(&snap.bytes),
            seq: snap.seq,
            in_alt_screen: snap.in_alt_screen,
            alt_truncated: snap.alt_truncated,
        })
    }

    /// Clears a pane's preserved scrollback history (triggered by user's explicit "Clear terminal").
    pub fn clear_scrollback(&self, pane_id: &str) {
        if let Some(sb) = self.pane_scrollbacks.lock().unwrap().get(pane_id).cloned() {
            sb.lock().unwrap().clear();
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
                e.init_cancel.cancel();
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
            e.init_cancel.cancel();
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
        startup_steps: Vec<InitStep>,
        init_cancel: CancellationToken,
        cmd_tx_init: mpsc::UnboundedSender<PtyCommand>,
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

            let mut startup_gate = StartupGate::new(startup_steps, cmd_tx_init, init_cancel);
            let mut batcher = OutputBatcher::new();
            let mut transport_failed = false;
            let mut recoverable = false;
            let mut received_exit_status = false;
            let exit_reason: String;

            loop {
                let flush_deadline = batcher.deadline();
                let init_deadline = startup_gate.deadline();
                tokio::select! {
                    msg = pty.channel.wait() => {
                        match msg {
                            Some(ChannelMsg::Data { data }) => {
                                startup_gate.on_output();
                                if let Some(batch) = batcher.push(&data) {
                                    emit_batch(&scrollback, &sink, &session_id, &device_id, &batch);
                                }
                            }
                            Some(ChannelMsg::ExtendedData { data, .. }) => {
                                startup_gate.on_output();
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
                        match init_deadline {
                            Some(d) => tokio::time::sleep_until(d).await,
                            None => std::future::pending::<()>().await,
                        }
                    } => {
                        startup_gate.fire();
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
                                startup_gate.cancel();
                                if pty.channel.data(bytes.as_slice()).await.is_err() {
                                    transport_failed = true;
                                    recoverable = true;
                                    exit_reason = "终端写入失败，连接已中断".into();
                                    break;
                                }
                            }
                            Some(PtyCommand::InitWrite(bytes)) => {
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
                                startup_gate.cancel();
                                let _ = pty.channel.eof().await;
                                let _ = pty.channel.close().await;
                                exit_reason = "用户关闭".into();
                                break;
                            }
                        }
                    }
                }
            }

            startup_gate.cancel();

            if let Some(batch) = batcher.flush() {
                emit_batch(&scrollback, &sink, &session_id, &device_id, &batch);
            }
            if exit_reason != "用户关闭" {
                scrollback.lock().unwrap().reset_for_session_boundary();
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
        startup_steps: Vec<InitStep>,
        init_cancel: CancellationToken,
        cmd_tx_init: mpsc::UnboundedSender<PtyCommand>,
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

        let init_cancel_writer = init_cancel.clone();
        tokio::spawn(async move {
            let mut startup_gate = StartupGate::new(startup_steps, cmd_tx_init, init_cancel);
            let mut batcher = OutputBatcher::new();
            loop {
                let flush_deadline = batcher.deadline();
                let init_deadline = startup_gate.deadline();
                tokio::select! {
                    chunk = out_rx.recv() => {
                        match chunk {
                            Some(bytes) => {
                                startup_gate.on_output();
                                if let Some(batch) = batcher.push(&bytes) {
                                    emit_batch(&sb_r, &sink_r, &sid_r, &dev_r, &batch);
                                }
                            }
                            None => break,
                        }
                    }
                    _ = async {
                        match init_deadline {
                            Some(d) => tokio::time::sleep_until(d).await,
                            None => std::future::pending::<()>().await,
                        }
                    } => {
                        startup_gate.fire();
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

            startup_gate.cancel();

            if let Some(batch) = batcher.flush() {
                emit_batch(&sb_r, &sink_r, &sid_r, &dev_r, &batch);
            }
            sb_r.lock().unwrap().reset_for_session_boundary();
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
                        init_cancel_writer.cancel();
                        if writer.write_all(&bytes).is_err() {
                            break;
                        }
                        let _ = writer.flush();
                    }
                    PtyCommand::InitWrite(bytes) => {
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
                        init_cancel_writer.cancel();
                        let _ = killer.kill();
                        break;
                    }
                }
            }
            init_cancel_writer.cancel();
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
    buf.lock().unwrap().append(data)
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

                ..Default::default()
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
            .open_session(&dev.id, 80, 24, None, Some("pane-1"), None)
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
            // Simulate a full-screen TUI (`htop`) active right when the connection dropped
            append_scrollback(&sb, b"\x1b[?1049h\x1b[2;1H  1 [||||| 42.0%]");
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

        // 3. Reconnect on the same pane -> drops stale alt-screen TUI, inherits normal history
        let s2 = svc
            .open_session(&dev.id, 80, 24, None, Some("pane-1"), None)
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
        assert!(!combined.in_alt_screen);
        let combined_text =
            String::from_utf8(STANDARD.decode(&combined.data_b64).unwrap()).unwrap();
        assert!(combined_text.contains("prev-cmd-output"));
        assert!(!combined_text.contains("42.0%"));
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

    #[test]
    fn parse_init_steps_handles_multiline_and_wait_directives() {
        let script = "source /opt/ros/humble/setup.bash\r\n\n  #wait 500ms  \ndocker exec -it core bash\n#SLEEP 25000\nros2 topic list";
        let steps = parse_init_steps_with_eol(script, "\n");
        assert_eq!(
            steps,
            vec![
                InitStep::Write("source /opt/ros/humble/setup.bash\n".into()),
                InitStep::Wait(Duration::from_millis(500)),
                InitStep::Write("docker exec -it core bash\n".into()),
                InitStep::Wait(Duration::from_millis(MAX_WAIT_DIRECTIVE_MS)),
                InitStep::Write("ros2 topic list\n".into()),
            ]
        );
        let win_steps = parse_init_steps_with_eol("Get-Location\n#wait 100\ndir", "\r");
        assert_eq!(
            win_steps,
            vec![
                InitStep::Write("Get-Location\r".into()),
                InitStep::Wait(Duration::from_millis(100)),
                InitStep::Write("dir\r".into()),
            ]
        );
    }

    #[test]
    fn build_startup_steps_combines_remote_cwd_and_init_cmd_cleanly() {
        let cwd_only = build_startup_steps(Some("~/my ws"), None, false);
        assert_eq!(
            cwd_only,
            vec![InitStep::Write(" cd \"$HOME\"/'my ws' 2>/dev/null; clear\n".into())]
        );

        let with_init = build_startup_steps(Some("/opt/robot"), Some("echo ready"), false);
        assert_eq!(
            with_init,
            vec![
                InitStep::Write(" cd '/opt/robot' 2>/dev/null\n".into()),
                InitStep::Wait(Duration::from_millis(60)),
                InitStep::Write("echo ready\n".into()),
            ]
        );

        let local_steps = build_startup_steps(Some("/tmp"), Some("echo hi"), true);
        let expected_eol = if cfg!(windows) { "\r" } else { "\n" };
        assert_eq!(
            local_steps,
            vec![InitStep::Write(format!("echo hi{expected_eol}"))]
        );
    }

    #[tokio::test]
    async fn startup_gate_fires_steps_in_order_and_respects_cancellation() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let steps = vec![
            InitStep::Write("echo one\n".into()),
            InitStep::Wait(Duration::from_millis(50)),
            InitStep::Write("echo two\n".into()),
        ];
        let mut gate = StartupGate::new(steps, tx, cancel.clone());
        assert!(gate.deadline().is_some());
        gate.on_output();
        assert!(gate.deadline().is_some());
        gate.fire();
        assert!(gate.deadline().is_none());

        let first = tokio::time::timeout(Duration::from_millis(200), rx.recv())
            .await
            .expect("first timeout")
            .expect("first write");
        let second = tokio::time::timeout(Duration::from_millis(300), rx.recv())
            .await
            .expect("second timeout")
            .expect("second write");
        match (first, second) {
            (PtyCommand::InitWrite(a), PtyCommand::InitWrite(b)) => {
                assert_eq!(a, b"echo one\n");
                assert_eq!(b, b"echo two\n");
            }
            _ => panic!("expected PtyCommand::InitWrite items"),
        }

        // User preemption cancels remaining #wait steps cleanly
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let cancel2 = CancellationToken::new();
        let mut gate2 = StartupGate::new(
            vec![
                InitStep::Write("docker exec -it core bash\n".into()),
                InitStep::Wait(Duration::from_millis(500)),
                InitStep::Write("should-not-run\n".into()),
            ],
            tx2,
            cancel2.clone(),
        );
        gate2.fire();
        let _ = tokio::time::timeout(Duration::from_millis(200), rx2.recv())
            .await
            .expect("first step");
        cancel2.cancel();
        let none_after = tokio::time::timeout(Duration::from_millis(120), rx2.recv()).await;
        assert!(none_after.is_err() || none_after.unwrap().is_none());
    }
}
