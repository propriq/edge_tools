use crate::error::{AppError, AppResult};
use crate::runtime::lease::LeaseSet;
use crate::runtime::pool::{reconnect_backoff_ms, select_evictions, WarmCandidate, WarmPoolPolicy};
#[cfg(test)]
use crate::runtime::state::DataFreshness;
use crate::runtime::state::{
    DeviceLifecyclePhase, DeviceRuntimeSnapshot, LeaseKind, RuntimePoolStats,
};
use crate::ssh::{
    connect_ssh_chain, connect_ssh_chain_with_profile, is_local_device, resolve_hop_chain,
    SshConnection, SshTransportProfile, RTT_PROBE_TIMEOUT,
};
use crate::storage::Storage;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

const MAX_AUTO_RECONNECT_ATTEMPTS: u32 = 8;
const TRANSFER_IDLE_TIMEOUT: Duration = Duration::from_secs(45);

/// Abstract runtime event sink (Tauri emitter in production, Vec recorder in tests).
pub trait RuntimeEventSink: Send + Sync + 'static {
    fn emit_snapshot(&self, snapshot: DeviceRuntimeSnapshot);
}

#[derive(Default)]
pub struct NoopEventSink;

impl RuntimeEventSink for NoopEventSink {
    fn emit_snapshot(&self, _snapshot: DeviceRuntimeSnapshot) {}
}

#[derive(Clone)]
pub enum DeviceTransport {
    Local,
    Ssh(Arc<SshConnection>),
    #[cfg(test)]
    Mock {
        id: String,
        closed: Arc<std::sync::atomic::AtomicBool>,
        latency_ms: Arc<std::sync::atomic::AtomicU64>,
        probe_next_ms: Arc<Mutex<Option<u64>>>,
        probe_calls: Arc<std::sync::atomic::AtomicUsize>,
    },
}

impl DeviceTransport {
    pub fn is_closed(&self) -> bool {
        match self {
            Self::Local => false,
            Self::Ssh(conn) => conn.is_closed(),
            #[cfg(test)]
            Self::Mock { closed, .. } => closed.load(std::sync::atomic::Ordering::SeqCst),
        }
    }

    pub fn latency_ms(&self) -> u64 {
        match self {
            Self::Local => 0,
            Self::Ssh(conn) => conn.latency_ms(),
            #[cfg(test)]
            Self::Mock { latency_ms, .. } => latency_ms.load(std::sync::atomic::Ordering::Relaxed),
        }
    }

    pub fn supports_rtt_probe(&self) -> bool {
        !matches!(self, Self::Local)
    }

    pub async fn probe_rtt(&self) -> Option<u64> {
        match self {
            Self::Local => None,
            Self::Ssh(conn) => conn.probe_rtt(RTT_PROBE_TIMEOUT).await,
            #[cfg(test)]
            Self::Mock {
                closed,
                latency_ms,
                probe_next_ms,
                probe_calls,
                ..
            } => {
                if closed.load(std::sync::atomic::Ordering::SeqCst) {
                    return None;
                }
                probe_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let next = *probe_next_ms.lock().unwrap();
                if let Some(ms) = next {
                    let v = ms.max(1);
                    latency_ms.store(v, std::sync::atomic::Ordering::Relaxed);
                    Some(v)
                } else {
                    None
                }
            }
        }
    }

    pub fn route_label(&self) -> String {
        match self {
            Self::Local => "本机".into(),
            Self::Ssh(conn) => conn.route_label.clone(),
            #[cfg(test)]
            Self::Mock { .. } => "直连".into(),
        }
    }

    pub async fn disconnect(&self) {
        match self {
            Self::Local => {}
            Self::Ssh(conn) => conn.disconnect().await,
            #[cfg(test)]
            Self::Mock { closed, .. } => {
                closed.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }

    pub fn as_ssh(&self) -> Option<&Arc<SshConnection>> {
        match self {
            Self::Ssh(c) => Some(c),
            _ => None,
        }
    }
}

pub type DisconnectCallback = Box<dyn FnOnce(String) + Send + 'static>;
pub type ConnectFuture =
    Pin<Box<dyn Future<Output = AppResult<DeviceTransport>> + Send + 'static>>;

/// Pluggable connector so real SSH and deterministic mock tests share the exact same manager.
pub trait TransportConnector: Send + Sync + 'static {
    fn connect(
        &self,
        storage: Storage,
        device_id: String,
        keepalive_secs: u64,
        cancel: CancellationToken,
        on_disconnect: DisconnectCallback,
    ) -> ConnectFuture;
}

pub struct RusshConnector;

impl TransportConnector for RusshConnector {
    fn connect(
        &self,
        storage: Storage,
        device_id: String,
        keepalive_secs: u64,
        cancel: CancellationToken,
        on_disconnect: DisconnectCallback,
    ) -> ConnectFuture {
        Box::pin(async move {
            let dev = storage.get_device(&device_id)?;
            if is_local_device(&dev) {
                return Ok(DeviceTransport::Local);
            }
            let (hops, route_label) = resolve_hop_chain(&storage, &device_id)?;
            let conn = connect_ssh_chain(
                &hops,
                route_label,
                keepalive_secs,
                cancel,
                on_disconnect,
            )
            .await?;
            Ok(DeviceTransport::Ssh(conn))
        })
    }
}

struct DeviceEntry {
    device_id: String,
    conn_epoch: u64,
    phase: DeviceLifecyclePhase,
    catching_up: bool,
    last_synced_at: Option<String>,
    active_route_label: String,
    leases: LeaseSet,
    transport: Option<DeviceTransport>,
    /// Dedicated bulk-transfer SSH connection (isolated from interactive terminals & logs).
    transfer_transport: Option<Arc<SshConnection>>,
    transfer_last_used: Option<Instant>,
    warm_since: Option<Instant>,
    last_used: Instant,
    task_cancel: Option<CancellationToken>,
}

impl DeviceEntry {
    fn new(device_id: String) -> Self {
        Self {
            device_id,
            conn_epoch: 0,
            phase: DeviceLifecyclePhase::Cold,
            catching_up: false,
            last_synced_at: None,
            active_route_label: "直连".into(),
            leases: LeaseSet::default(),
            transport: None,
            transfer_transport: None,
            transfer_last_used: None,
            warm_since: None,
            last_used: Instant::now(),
            task_cancel: None,
        }
    }

    fn snapshot(&self) -> DeviceRuntimeSnapshot {
        let freshness = DeviceRuntimeSnapshot::compute_freshness(
            &self.phase,
            self.catching_up,
            self.last_synced_at.is_some(),
        );
        DeviceRuntimeSnapshot {
            device_id: self.device_id.clone(),
            conn_epoch: self.conn_epoch,
            phase: self.phase.clone(),
            freshness,
            catching_up: self.catching_up,
            last_synced_at: self.last_synced_at.clone(),
            active_route_label: self.active_route_label.clone(),
            leases: self.leases.snapshot(),
            has_transport: self.transport.as_ref().is_some_and(|t| !t.is_closed()),
            updated_at: chrono::Utc::now().to_rfc3339(),
        }
    }
}

struct ManagerInner {
    entries: HashMap<String, DeviceEntry>,
    foreground_device_id: Option<String>,
    policy: WarmPoolPolicy,
    auto_reconnect: bool,
    keepalive_secs: u64,
}

/// Central, single-source-of-truth lifecycle & resource coordinator for all devices.
#[derive(Clone)]
pub struct DeviceRuntimeManager {
    storage: Storage,
    inner: Arc<Mutex<ManagerInner>>,
    connector: Arc<dyn TransportConnector>,
    event_sink: Arc<dyn RuntimeEventSink>,
    state_tx: broadcast::Sender<DeviceRuntimeSnapshot>,
}

impl DeviceRuntimeManager {
    pub fn new(
        storage: Storage,
        event_sink: Arc<dyn RuntimeEventSink>,
    ) -> Self {
        Self::with_connector(storage, Arc::new(RusshConnector), event_sink)
    }

    pub fn with_connector(
        storage: Storage,
        connector: Arc<dyn TransportConnector>,
        event_sink: Arc<dyn RuntimeEventSink>,
    ) -> Self {
        let prefs = storage.get_preferences().unwrap_or_default();
        let policy = WarmPoolPolicy {
            max_warm_devices: prefs.max_warm_devices,
            warm_idle_timeout: Duration::from_secs(prefs.warm_idle_timeout_secs),
            terminal_idle_timeout: if prefs.terminal_idle_timeout_secs == 0 {
                None
            } else {
                Some(Duration::from_secs(prefs.terminal_idle_timeout_secs))
            },
        };
        let (state_tx, _) = broadcast::channel(256);

        Self {
            storage,
            inner: Arc::new(Mutex::new(ManagerInner {
                entries: HashMap::new(),
                foreground_device_id: None,
                policy,
                auto_reconnect: prefs.auto_reconnect,
                keepalive_secs: prefs.keepalive_interval_secs,
            })),
            connector,
            event_sink,
            state_tx,
        }
    }

    /// Subscribe to internal runtime state broadcasts (used by log watchers & terminal services).
    pub fn subscribe(&self) -> broadcast::Receiver<DeviceRuntimeSnapshot> {
        self.state_tx.subscribe()
    }

    /// Retrieve the saved login password for a device (used internally for auto-sudo elevation).
    pub fn device_password(&self, device_id: &str) -> Option<String> {
        self.storage
            .get_device_secret(device_id, "password")
            .ok()
            .flatten()
            .filter(|pw| !pw.is_empty())
    }

    pub fn device_host(&self, device_id: &str) -> Option<String> {
        self.storage
            .get_device(device_id)
            .ok()
            .map(|d| d.host.trim().to_string())
            .filter(|h| !h.is_empty())
    }

    /// Start background Warm Pool idle sweeper + active SSH RTT refresher (ticks every 15s).
    pub fn start_sweeper(&self, shutdown: CancellationToken) {
        let manager = self.clone();
        spawn_bg(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(15));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Skip the immediate startup tick so we don't fire before devices connect.
            interval.tick().await;
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = interval.tick() => {
                        manager.sweep_warm_pool().await;
                        manager.probe_active_latencies().await;
                    }
                }
            }
        });
    }

    pub fn reload_policy_from_storage(&self) {
        if let Ok(prefs) = self.storage.get_preferences() {
            if let Ok(mut inner) = self.inner.lock() {
                inner.policy = WarmPoolPolicy {
                    max_warm_devices: prefs.max_warm_devices,
                    warm_idle_timeout: Duration::from_secs(prefs.warm_idle_timeout_secs),
                    terminal_idle_timeout: if prefs.terminal_idle_timeout_secs == 0 {
                        None
                    } else {
                        Some(Duration::from_secs(prefs.terminal_idle_timeout_secs))
                    },
                };
                inner.auto_reconnect = prefs.auto_reconnect;
                inner.keepalive_secs = prefs.keepalive_interval_secs;
            }
        }
    }

    /// Switch the foreground device cleanly and non-blockingly:
    /// 1. Previous foreground device releases `Foreground` lease -> drops immediately to `WarmIdle`
    ///    (pausing background log streaming) and triggers LRU Warm Pool eviction if over cap.
    /// 2. New foreground device:
    ///    - If already `WarmIdle` with healthy transport -> INSTANT `WarmIdle -> Active` (<1ms, zero re-handshake!).
    ///    - Otherwise -> begins non-blocking connect with fresh `conn_epoch`.
    pub async fn focus_device(&self, device_id: &str) -> AppResult<DeviceRuntimeSnapshot> {
        // Verify device exists in storage before allocating runtime state
        let _dev = self.storage.get_device(device_id)?;

        let mut snapshots_to_emit = Vec::new();
        let mut to_disconnect: Vec<DeviceTransport> = Vec::new();
        let mut spawn_connect: Option<(u64, CancellationToken, u64)> = None;
        let mut refresh_rtt: Option<(u64, DeviceTransport)> = None;

        let target_snapshot = {
            let mut inner = self.inner.lock().unwrap();
            let now = Instant::now();
            let prev_id = inner.foreground_device_id.clone();

            // Step 1: Demote previous foreground device if switching
            if let Some(prev) = prev_id {
                if prev != device_id {
                    if let Some(prev_entry) = inner.entries.get_mut(&prev) {
                        prev_entry.leases.release(&LeaseKind::Foreground);
                        if !prev_entry.leases.requires_live_stream() {
                            match &prev_entry.phase {
                                DeviceLifecyclePhase::Active { latency_ms, .. } => {
                                    let lat = *latency_ms;
                                    prev_entry.phase = DeviceLifecyclePhase::WarmIdle {
                                        since: chrono::Utc::now().to_rfc3339(),
                                        latency_ms: lat,
                                    };
                                    prev_entry.catching_up = false;
                                    prev_entry.warm_since = Some(now);
                                    prev_entry.last_used = now;
                                    snapshots_to_emit.push(prev_entry.snapshot());
                                }
                                DeviceLifecyclePhase::Connecting { .. }
                                | DeviceLifecyclePhase::Reconnecting { .. }
                                    if !prev_entry.leases.has_hard_lease() =>
                                {
                                    // Stop retrying a backgrounded device that nobody else needs
                                    if let Some(tok) = prev_entry.task_cancel.take() {
                                        tok.cancel();
                                    }
                                    prev_entry.phase = if prev_entry.last_synced_at.is_some() {
                                        DeviceLifecyclePhase::Cool {
                                            cooled_at: chrono::Utc::now().to_rfc3339(),
                                        }
                                    } else {
                                        DeviceLifecyclePhase::Cold
                                    };
                                    snapshots_to_emit.push(prev_entry.snapshot());
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }

            inner.foreground_device_id = Some(device_id.to_string());
            let keepalive_secs = inner.keepalive_secs;

            // Step 2: Promote target device to foreground
            let entry = inner
                .entries
                .entry(device_id.to_string())
                .or_insert_with(|| DeviceEntry::new(device_id.to_string()));
            entry.leases.acquire(LeaseKind::Foreground);
            entry.last_used = now;
            entry.warm_since = None;

            let warm_transport_healthy = matches!(entry.phase, DeviceLifecyclePhase::WarmIdle { .. })
                && entry.transport.as_ref().is_some_and(|t| !t.is_closed());

            if warm_transport_healthy {
                // Instant warm wake-up! Same conn_epoch, zero SSH handshake, silent background catch-up!
                let lat = entry.transport.as_ref().map_or(0, DeviceTransport::latency_ms);
                if let Some(t) = entry.transport.as_ref() {
                    if t.supports_rtt_probe() {
                        refresh_rtt = Some((entry.conn_epoch, t.clone()));
                    }
                }
                entry.phase = DeviceLifecyclePhase::Active {
                    latency_ms: lat,
                    connected_at: chrono::Utc::now().to_rfc3339(),
                };
                entry.catching_up = false;
                let snap = entry.snapshot();
                snapshots_to_emit.push(snap.clone());
                snap
            } else if matches!(entry.phase, DeviceLifecyclePhase::Active { .. })
                && entry.transport.as_ref().is_some_and(|t| !t.is_closed())
            {
                entry.catching_up = false;
                entry.snapshot()
            } else if matches!(entry.phase, DeviceLifecyclePhase::Connecting { .. }) {
                entry.snapshot()
            } else {
                // Cold, Cool, Offline, dead WarmIdle, or Reconnecting -> connect immediately
                if let Some(tok) = entry.task_cancel.take() {
                    tok.cancel();
                }
                if let Some(old_t) = entry.transport.take() {
                    to_disconnect.push(old_t);
                }
                if let Some(old_tx) = entry.transfer_transport.take() {
                    to_disconnect.push(DeviceTransport::Ssh(old_tx));
                }
                entry.transfer_last_used = None;
                entry.conn_epoch += 1;
                entry.phase = DeviceLifecyclePhase::Connecting { attempt: 1 };
                entry.catching_up = false;
                let cancel = CancellationToken::new();
                entry.task_cancel = Some(cancel.clone());
                spawn_connect = Some((entry.conn_epoch, cancel, keepalive_secs));
                let snap = entry.snapshot();
                snapshots_to_emit.push(snap.clone());
                snap
            }
        };

        // Run LRU warm pool eviction after promoting new foreground
        self.evict_warm_pool_with_extra(to_disconnect, snapshots_to_emit)
            .await;

        if let Some((epoch, cancel, keepalive_secs)) = spawn_connect {
            self.spawn_connect_task(device_id.to_string(), epoch, 1, keepalive_secs, cancel);
        } else if let Some((epoch, transport)) = refresh_rtt {
            self.spawn_latency_probe(device_id.to_string(), epoch, transport);
        }

        Ok(target_snapshot)
    }

    /// Acquire a subsystem lease (`ComparePane`, `ActiveTransfer`, `ActiveTerminal`, `PortForward`).
    /// If the device is Cold/Cool/Offline, kicks off connection automatically.
    pub async fn acquire_lease(
        &self,
        device_id: &str,
        lease: LeaseKind,
    ) -> AppResult<DeviceRuntimeSnapshot> {
        let _dev = self.storage.get_device(device_id)?;
        let mut spawn_connect: Option<(u64, CancellationToken, u64)> = None;
        let mut refresh_rtt: Option<(u64, DeviceTransport)> = None;
        let mut to_disconnect: Vec<DeviceTransport> = Vec::new();
        let snap = {
            let mut inner = self.inner.lock().unwrap();
            let keepalive = inner.keepalive_secs;
            let entry = inner
                .entries
                .entry(device_id.to_string())
                .or_insert_with(|| DeviceEntry::new(device_id.to_string()));
            entry.leases.acquire(lease.clone());
            entry.last_used = Instant::now();

            let has_healthy = entry.transport.as_ref().is_some_and(|t| !t.is_closed());
            if lease.requires_live_stream()
                && matches!(entry.phase, DeviceLifecyclePhase::WarmIdle { .. })
                && has_healthy
            {
                let lat = entry.transport.as_ref().map_or(0, DeviceTransport::latency_ms);
                if let Some(t) = entry.transport.as_ref() {
                    if t.supports_rtt_probe() {
                        refresh_rtt = Some((entry.conn_epoch, t.clone()));
                    }
                }
                entry.phase = DeviceLifecyclePhase::Active {
                    latency_ms: lat,
                    connected_at: chrono::Utc::now().to_rfc3339(),
                };
                entry.warm_since = None;
                entry.catching_up = false;
            } else if !has_healthy
                && !matches!(entry.phase, DeviceLifecyclePhase::Connecting { .. })
            {
                if let Some(tok) = entry.task_cancel.take() {
                    tok.cancel();
                }
                if let Some(old_t) = entry.transport.take() {
                    to_disconnect.push(old_t);
                }
                if let Some(old_tx) = entry.transfer_transport.take() {
                    to_disconnect.push(DeviceTransport::Ssh(old_tx));
                }
                entry.transfer_last_used = None;
                entry.conn_epoch += 1;
                entry.phase = DeviceLifecyclePhase::Connecting { attempt: 1 };
                let cancel = CancellationToken::new();
                entry.task_cancel = Some(cancel.clone());
                spawn_connect = Some((entry.conn_epoch, cancel, keepalive));
            }
            entry.snapshot()
        };

        for old in to_disconnect {
            old.disconnect().await;
        }
        self.emit(snap.clone());
        if let Some((epoch, cancel, keepalive)) = spawn_connect {
            self.spawn_connect_task(device_id.to_string(), epoch, 1, keepalive, cancel);
        } else if let Some((epoch, transport)) = refresh_rtt {
            self.spawn_latency_probe(device_id.to_string(), epoch, transport);
        }
        Ok(snap)
    }

    /// Release a subsystem lease. May downgrade `Active -> WarmIdle` and trigger Warm Pool eviction.
    pub async fn release_lease(&self, device_id: &str, lease: &LeaseKind) {
        let mut emit_list = Vec::new();
        {
            let mut inner = self.inner.lock().unwrap();
            if let Some(entry) = inner.entries.get_mut(device_id) {
                entry.leases.release(lease);
                if !entry.leases.requires_live_stream() {
                    if let DeviceLifecyclePhase::Active { latency_ms, .. } = entry.phase {
                        entry.phase = DeviceLifecyclePhase::WarmIdle {
                            since: chrono::Utc::now().to_rfc3339(),
                            latency_ms,
                        };
                        entry.catching_up = false;
                        entry.warm_since = Some(Instant::now());
                        entry.last_used = Instant::now();
                    }
                }
                emit_list.push(entry.snapshot());
            }
        }
        self.evict_warm_pool_with_extra(Vec::new(), emit_list).await;
    }

    /// Mark that live sync / catch-up has received fresh data for `(device_id, epoch)`.
    /// Rejects stale epochs automatically!
    pub fn mark_synced(&self, device_id: &str, epoch: u64) -> bool {
        let maybe_snap = {
            let mut inner = self.inner.lock().unwrap();
            let Some(entry) = inner.entries.get_mut(device_id) else {
                return false;
            };
            if entry.conn_epoch != epoch {
                return false;
            }
            let was_catching = entry.catching_up;
            entry.catching_up = false;
            entry.last_synced_at = Some(chrono::Utc::now().to_rfc3339());
            if was_catching {
                Some(entry.snapshot())
            } else {
                None
            }
        };
        if let Some(snap) = maybe_snap {
            self.emit(snap);
        }
        true
    }

    /// Retrieve a healthy transport handle + current `conn_epoch` for executing SFTP/PTY/Log I/O.
    /// Waits up to `wait_timeout` if the device is currently `Connecting`, without holding any lock!
    /// Atomically starts a single connect attempt when Cold/Cool/Offline so concurrent callers
    /// never cancel each other's in-flight SSH handshake.
    pub async fn get_transport(
        &self,
        device_id: &str,
        wait_timeout: Duration,
    ) -> AppResult<(DeviceTransport, u64)> {
        self.get_transport_inner(device_id, wait_timeout, None).await
    }

    /// Like `get_transport`, but aborts immediately if `cancel` is triggered while waiting
    /// for a device connection to become ready.
    pub async fn get_transport_cancellable(
        &self,
        device_id: &str,
        wait_timeout: Duration,
        cancel: &CancellationToken,
    ) -> AppResult<(DeviceTransport, u64)> {
        self.get_transport_inner(device_id, wait_timeout, Some(cancel))
            .await
    }

    async fn get_transport_inner(
        &self,
        device_id: &str,
        wait_timeout: Duration,
        cancel: Option<&CancellationToken>,
    ) -> AppResult<(DeviceTransport, u64)> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(AppError::Cancelled("传输已取消".into()));
        }
        if let Some(pair) = self.try_get_transport_now(device_id) {
            return Ok(pair);
        }

        // Subscribe BEFORE ensuring connection so we never miss a fast completion event.
        let mut rx = self.subscribe();
        self.ensure_connecting_if_idle(device_id).await?;

        let deadline = tokio::time::Instant::now() + wait_timeout;
        let mut last_retry_reason: Option<String> = None;
        loop {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(AppError::Cancelled("传输已取消".into()));
            }
            if let Some(pair) = self.try_get_transport_now(device_id) {
                return Ok(pair);
            }
            // Check if already failed into Offline or captured a Reconnecting failure reason
            {
                let inner = self.inner.lock().unwrap();
                if let Some(e) = inner.entries.get(device_id) {
                    match &e.phase {
                        DeviceLifecyclePhase::Offline { reason } => {
                            return Err(AppError::Offline(reason.clone()));
                        }
                        DeviceLifecyclePhase::Reconnecting { reason, .. } if !reason.is_empty() => {
                            last_retry_reason = Some(reason.clone());
                        }
                        _ => {}
                    }
                }
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                if let Some(reason) = last_retry_reason {
                    return Err(AppError::Connection(reason));
                }
                return Err(AppError::Timeout("等待设备连接就绪超时".into()));
            }
            let recv_res = if let Some(tok) = cancel {
                tokio::select! {
                    _ = tok.cancelled() => {
                        return Err(AppError::Cancelled("传输已取消".into()));
                    }
                    r = tokio::time::timeout(remaining, rx.recv()) => r,
                }
            } else {
                tokio::time::timeout(remaining, rx.recv()).await
            };
            match recv_res {
                Ok(Ok(snap)) if snap.device_id == device_id => continue,
                Ok(Ok(_)) => continue,
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                Ok(Err(broadcast::error::RecvError::Closed)) => {
                    return Err(AppError::Internal("运行时事件总线已关闭".into()));
                }
                Err(_) => {
                    if let Some(reason) = last_retry_reason {
                        return Err(AppError::Connection(reason));
                    }
                    return Err(AppError::Timeout("等待设备连接就绪超时".into()));
                }
            }
        }
    }

    /// Atomically initiate connection ONLY if the device is currently Cold / Cool / Offline
    /// (or has a dead transport without an active connect/reconnect task).
    async fn ensure_connecting_if_idle(&self, device_id: &str) -> AppResult<()> {
        let _dev = self.storage.get_device(device_id)?;
        let action = {
            let mut inner = self.inner.lock().unwrap();
            let keepalive = inner.keepalive_secs;
            let entry = inner
                .entries
                .entry(device_id.to_string())
                .or_insert_with(|| DeviceEntry::new(device_id.to_string()));
            let has_healthy = entry.transport.as_ref().is_some_and(|t| !t.is_closed());
            if has_healthy
                || matches!(
                    entry.phase,
                    DeviceLifecyclePhase::Connecting { .. }
                        | DeviceLifecyclePhase::Reconnecting { .. }
                )
            {
                None
            } else {
                if let Some(tok) = entry.task_cancel.take() {
                    tok.cancel();
                }
                let old = entry.transport.take();
                let old_tx = entry.transfer_transport.take();
                entry.transfer_last_used = None;
                entry.conn_epoch += 1;
                entry.phase = DeviceLifecyclePhase::Connecting { attempt: 1 };
                entry.catching_up = false;
                let cancel = CancellationToken::new();
                entry.task_cancel = Some(cancel.clone());
                Some((entry.conn_epoch, cancel, keepalive, old, old_tx, entry.snapshot()))
            }
        };

        if let Some((epoch, cancel, keepalive, old, old_tx, snap)) = action {
            if let Some(t) = old {
                t.disconnect().await;
            }
            if let Some(tx) = old_tx {
                tx.disconnect().await;
            }
            self.emit(snap);
            self.spawn_connect_task(device_id.to_string(), epoch, 1, keepalive, cancel);
        }
        Ok(())
    }

    /// Retrieve a dedicated high-throughput SSH transport for bulk file transfers so heavy
    /// uploads/downloads NEVER cause TCP head-of-line blocking on interactive terminals or logs.
    /// Managed & epoch-fenced by `DeviceRuntimeManager` (falls back cleanly to primary transport
    /// if a restricted server refuses a second SSH connection).
    pub async fn get_transfer_transport(
        &self,
        device_id: &str,
        wait_timeout: Duration,
        cancel: &CancellationToken,
    ) -> AppResult<(DeviceTransport, u64)> {
        let (primary, epoch) = self
            .get_transport_cancellable(device_id, wait_timeout, cancel)
            .await?;
        let DeviceTransport::Ssh(_) = primary else {
            return Ok((primary, epoch));
        };

        // Fast path: reuse an already-open healthy bulk transfer connection for this epoch
        let keepalive_secs = {
            let mut inner = self.inner.lock().unwrap();
            let keepalive = inner.keepalive_secs;
            if let Some(entry) = inner.entries.get_mut(device_id) {
                if entry.conn_epoch == epoch {
                    if let Some(ref existing) = entry.transfer_transport {
                        if !existing.is_closed() {
                            entry.transfer_last_used = Some(Instant::now());
                            return Ok((DeviceTransport::Ssh(Arc::clone(existing)), epoch));
                        }
                    }
                    entry.transfer_transport = None;
                }
            }
            keepalive
        };

        // Open a dedicated BulkTransfer connection (RTT-adaptive window, CS1 QoS, AES-GCM preferred)
        let Ok((hops, route_label)) = resolve_hop_chain(&self.storage, device_id) else {
            return Ok((primary, epoch));
        };
        let primary_rtt = match &primary {
            DeviceTransport::Ssh(s) => s.latency_ms(),
            _ => 0,
        };
        let bulk_profile = SshTransportProfile::bulk_for_link(primary_rtt, hops.len() > 1);

        let mut dedicated = connect_ssh_chain_with_profile(
            &hops,
            route_label.clone(),
            keepalive_secs,
            bulk_profile,
            cancel.clone(),
            |_| {},
        )
        .await;

        // One quick retry on transient handshake/connect blips so we don't needlessly fall back
        // onto the interactive primary connection.
        if let Err(ref err) = dedicated {
            if !matches!(err, AppError::Cancelled(_) | AppError::Auth(_)) && !cancel.is_cancelled() {
                tracing::warn!(
                    device_id = %device_id,
                    "dedicated BulkTransfer SSH connect failed ({err}), retrying once"
                );
                tokio::select! {
                    _ = cancel.cancelled() => return Err(AppError::Cancelled("传输已取消".into())),
                    _ = tokio::time::sleep(Duration::from_millis(300)) => {}
                }
                dedicated = connect_ssh_chain_with_profile(
                    &hops,
                    route_label,
                    keepalive_secs,
                    bulk_profile,
                    cancel.clone(),
                    |_| {},
                )
                .await;
            }
        }

        match dedicated {
            Ok(conn) => {
                if let DeviceTransport::Ssh(ref primary_ssh) = primary {
                    let rtt = primary_ssh.latency_ms();
                    if rtt > 0 {
                        conn.set_latency_ms(rtt);
                    }
                }
                let mut stale_to_close = None;
                let chosen = {
                    let mut inner = self.inner.lock().unwrap();
                    if let Some(entry) = inner.entries.get_mut(device_id) {
                        if entry.conn_epoch == epoch {
                            if let Some(ref existing) = entry.transfer_transport {
                                if !existing.is_closed() {
                                    stale_to_close = Some(Arc::clone(&conn));
                                    entry.transfer_last_used = Some(Instant::now());
                                    Arc::clone(existing)
                                } else {
                                    entry.transfer_transport = Some(Arc::clone(&conn));
                                    entry.transfer_last_used = Some(Instant::now());
                                    conn
                                }
                            } else {
                                entry.transfer_transport = Some(Arc::clone(&conn));
                                entry.transfer_last_used = Some(Instant::now());
                                conn
                            }
                        } else {
                            stale_to_close = Some(Arc::clone(&conn));
                            conn
                        }
                    } else {
                        stale_to_close = Some(Arc::clone(&conn));
                        conn
                    }
                };
                if let Some(s) = stale_to_close {
                    s.disconnect().await;
                }
                Ok((DeviceTransport::Ssh(chosen), epoch))
            }
            Err(AppError::Cancelled(msg)) => Err(AppError::Cancelled(msg)),
            Err(err) => {
                tracing::warn!(
                    device_id = %device_id,
                    "dedicated BulkTransfer transport unavailable ({err}); falling back to primary transport"
                );
                // Graceful fallback to primary transport if server caps concurrent SSH sessions
                Ok((primary, epoch))
            }
        }
    }

    pub fn has_active_transfer(&self, device_id: &str) -> bool {
        self.inner
            .lock()
            .ok()
            .and_then(|inner| inner.entries.get(device_id).map(|e| e.leases.has_transfer_lease()))
            .unwrap_or(false)
    }

    pub fn touch_transfer_transport(&self, device_id: &str) {
        if let Ok(mut inner) = self.inner.lock() {
            if let Some(entry) = inner.entries.get_mut(device_id) {
                if entry.transfer_transport.is_some() {
                    entry.transfer_last_used = Some(Instant::now());
                }
            }
        }
    }

    pub fn try_get_transport_now(&self, device_id: &str) -> Option<(DeviceTransport, u64)> {
        let inner = self.inner.lock().unwrap();
        let entry = inner.entries.get(device_id)?;
        let transport = entry.transport.as_ref()?;
        if transport.is_closed() {
            return None;
        }
        Some((transport.clone(), entry.conn_epoch))
    }

    /// Trigger an immediate connect or manual retry (cancels any backoff wait).
    pub async fn connect_or_retry_now(&self, device_id: &str) -> AppResult<DeviceRuntimeSnapshot> {
        let _dev = self.storage.get_device(device_id)?;
        let (epoch, cancel, keepalive, old_transport, old_transfer, snap) = {
            let mut inner = self.inner.lock().unwrap();
            let keepalive = inner.keepalive_secs;
            let entry = inner
                .entries
                .entry(device_id.to_string())
                .or_insert_with(|| DeviceEntry::new(device_id.to_string()));
            if let Some(tok) = entry.task_cancel.take() {
                tok.cancel();
            }
            let old = entry.transport.take();
            let old_tx = entry.transfer_transport.take();
            entry.transfer_last_used = None;
            entry.conn_epoch += 1;
            entry.phase = DeviceLifecyclePhase::Connecting { attempt: 1 };
            entry.catching_up = false;
            let cancel = CancellationToken::new();
            entry.task_cancel = Some(cancel.clone());
            (entry.conn_epoch, cancel, keepalive, old, old_tx, entry.snapshot())
        };

        if let Some(t) = old_transport {
            t.disconnect().await;
        }
        if let Some(tx) = old_transfer {
            tx.disconnect().await;
        }
        self.emit(snap.clone());
        self.spawn_connect_task(device_id.to_string(), epoch, 1, keepalive, cancel);
        Ok(snap)
    }

    /// Explicitly disconnect a device and release its transport immediately (`-> Cold` or `Cool`).
    pub async fn disconnect_device(&self, device_id: &str) -> DeviceRuntimeSnapshot {
        let (old_transport, old_transfer, snap) = {
            let mut inner = self.inner.lock().unwrap();
            let entry = inner
                .entries
                .entry(device_id.to_string())
                .or_insert_with(|| DeviceEntry::new(device_id.to_string()));
            if let Some(tok) = entry.task_cancel.take() {
                tok.cancel();
            }
            let old = entry.transport.take();
            let old_tx = entry.transfer_transport.take();
            entry.transfer_last_used = None;
            entry.conn_epoch += 1;
            entry.catching_up = false;
            entry.warm_since = None;
            entry.phase = if entry.last_synced_at.is_some() {
                DeviceLifecyclePhase::Cool {
                    cooled_at: chrono::Utc::now().to_rfc3339(),
                }
            } else {
                DeviceLifecyclePhase::Cold
            };
            (old, old_tx, entry.snapshot())
        };
        if let Some(t) = old_transport {
            t.disconnect().await;
        }
        if let Some(tx) = old_transfer {
            tx.disconnect().await;
        }
        self.emit(snap.clone());
        snap
    }

    /// Called after IP edit or route switch: fences old epoch, drops old socket, reconnects if active/leased.
    pub async fn invalidate_and_reconnect(&self, device_id: &str) -> AppResult<DeviceRuntimeSnapshot> {
        let should_reconnect = {
            let inner = self.inner.lock().unwrap();
            inner
                .entries
                .get(device_id)
                .is_some_and(|e| e.leases.has_any_lease())
        };
        if should_reconnect {
            self.connect_or_retry_now(device_id).await
        } else {
            Ok(self.disconnect_device(device_id).await)
        }
    }

    /// Report a transport drop / IO error detected by keepalive or any subsystem (Logs/SFTP/PTY).
    /// Strictly epoch-fenced so stale errors from previous connections are ignored.
    pub fn report_transport_drop(&self, device_id: &str, epoch: u64, reason: String) {
        let next_action = {
            let mut inner = self.inner.lock().unwrap();
            let auto_reconnect = inner.auto_reconnect;
            let keepalive = inner.keepalive_secs;
            let Some(entry) = inner.entries.get_mut(device_id) else {
                return;
            };
            if entry.conn_epoch != epoch {
                return; // Stale epoch! Ignore safely.
            }
            // Already handling reconnect or offline
            if matches!(
                entry.phase,
                DeviceLifecyclePhase::Reconnecting { .. }
                    | DeviceLifecyclePhase::Offline { .. }
                    | DeviceLifecyclePhase::Cold
                    | DeviceLifecyclePhase::Cool { .. }
            ) {
                return;
            }

            let old_primary = entry.transport.take();
            let old_transfer = entry.transfer_transport.take();
            entry.transfer_last_used = None;
            entry.catching_up = false;
            if let Some(tok) = entry.task_cancel.take() {
                tok.cancel();
            }

            let needs_active_recovery = entry.leases.has_hard_lease();

            let outcome = if !needs_active_recovery {
                // Background WarmIdle device dropped -> cool down quietly without wasting reconnect traffic!
                entry.warm_since = None;
                entry.phase = if entry.last_synced_at.is_some() {
                    DeviceLifecyclePhase::Cool {
                        cooled_at: chrono::Utc::now().to_rfc3339(),
                    }
                } else {
                    DeviceLifecyclePhase::Cold
                };
                (entry.snapshot(), None)
            } else if auto_reconnect {
                let attempt = 1;
                let delay_ms = reconnect_backoff_ms(attempt);
                entry.phase = DeviceLifecyclePhase::Reconnecting {
                    attempt,
                    next_retry_ms: delay_ms,
                    reason: reason.clone(),
                };
                let cancel = CancellationToken::new();
                entry.task_cancel = Some(cancel.clone());
                let new_epoch = entry.conn_epoch;
                (
                    entry.snapshot(),
                    Some((new_epoch, attempt, delay_ms, keepalive, cancel)),
                )
            } else {
                entry.phase = DeviceLifecyclePhase::Offline { reason };
                (entry.snapshot(), None)
            };
            (outcome.0, outcome.1, old_primary, old_transfer)
        };

        if next_action.2.is_some() || next_action.3.is_some() {
            let old_p = next_action.2;
            let old_tx = next_action.3;
            spawn_bg(async move {
                if let Some(t) = old_p {
                    t.disconnect().await;
                }
                if let Some(tx) = old_tx {
                    tx.disconnect().await;
                }
            });
        }

        self.emit(next_action.0);
        if let Some((epoch, attempt, delay_ms, keepalive, cancel)) = next_action.1 {
            self.spawn_delayed_reconnect(
                device_id.to_string(),
                epoch,
                attempt,
                delay_ms,
                keepalive,
                cancel,
            );
        }
    }

    pub fn snapshot(&self, device_id: &str) -> DeviceRuntimeSnapshot {
        let inner = self.inner.lock().unwrap();
        inner
            .entries
            .get(device_id)
            .map(DeviceEntry::snapshot)
            .unwrap_or_else(|| DeviceEntry::new(device_id.to_string()).snapshot())
    }

    pub fn all_snapshots(&self) -> Vec<DeviceRuntimeSnapshot> {
        let inner = self.inner.lock().unwrap();
        let mut out: Vec<_> = inner.entries.values().map(DeviceEntry::snapshot).collect();
        out.sort_by(|a, b| a.device_id.cmp(&b.device_id));
        out
    }

    pub fn pool_stats(&self) -> RuntimePoolStats {
        let inner = self.inner.lock().unwrap();
        let mut stats = RuntimePoolStats {
            active_count: 0,
            warm_count: 0,
            max_warm_devices: inner.policy.max_warm_devices,
            cool_count: 0,
            reconnecting_count: 0,
            offline_count: 0,
        };
        for e in inner.entries.values() {
            match e.phase {
                DeviceLifecyclePhase::Active { .. } | DeviceLifecyclePhase::Connecting { .. } => {
                    stats.active_count += 1;
                }
                DeviceLifecyclePhase::WarmIdle { .. } => stats.warm_count += 1,
                DeviceLifecyclePhase::Cool { .. } => stats.cool_count += 1,
                DeviceLifecyclePhase::Reconnecting { .. } => stats.reconnecting_count += 1,
                DeviceLifecyclePhase::Offline { .. } => stats.offline_count += 1,
                DeviceLifecyclePhase::Cold => {}
            }
        }
        stats
    }

    pub async fn sweep_warm_pool(&self) {
        let idle_transfers: Vec<Arc<SshConnection>> = {
            let now = Instant::now();
            let mut inner = self.inner.lock().unwrap();
            let mut list = Vec::new();
            for entry in inner.entries.values_mut() {
                if entry.leases.has_transfer_lease() {
                    continue;
                }
                let expired = entry.transfer_transport.as_ref().is_some_and(|c| {
                    c.is_closed()
                        || entry
                            .transfer_last_used
                            .is_none_or(|t| now.saturating_duration_since(t) >= TRANSFER_IDLE_TIMEOUT)
                });
                if expired {
                    if let Some(tx) = entry.transfer_transport.take() {
                        list.push(tx);
                    }
                    entry.transfer_last_used = None;
                }
            }
            list
        };
        for tx in idle_transfers {
            tx.disconnect().await;
        }
        self.evict_warm_pool_with_extra(Vec::new(), Vec::new()).await;
    }

    /// Refresh true SSH round-trip latency for all currently `Active` non-local devices.
    /// Background `WarmIdle` devices are intentionally skipped to keep background traffic zero.
    pub async fn probe_active_latencies(&self) {
        let targets: Vec<(String, u64, DeviceTransport)> = {
            let inner = self.inner.lock().unwrap();
            inner
                .entries
                .values()
                .filter_map(|e| {
                    if !matches!(e.phase, DeviceLifecyclePhase::Active { .. }) {
                        return None;
                    }
                    let t = e.transport.as_ref()?;
                    if t.is_closed() || !t.supports_rtt_probe() {
                        return None;
                    }
                    Some((e.device_id.clone(), e.conn_epoch, t.clone()))
                })
                .collect()
        };

        if targets.is_empty() {
            return;
        }

        let mut handles = Vec::with_capacity(targets.len());
        for (device_id, epoch, transport) in targets {
            let manager = self.clone();
            handles.push(tokio::spawn(async move {
                manager
                    .probe_device_latency(&device_id, epoch, &transport)
                    .await;
            }));
        }
        for handle in handles {
            let _ = handle.await;
        }
    }

    fn spawn_latency_probe(&self, device_id: String, epoch: u64, transport: DeviceTransport) {
        let manager = self.clone();
        spawn_bg(async move {
            manager
                .probe_device_latency(&device_id, epoch, &transport)
                .await;
        });
    }

    async fn probe_device_latency(
        &self,
        device_id: &str,
        epoch: u64,
        transport: &DeviceTransport,
    ) {
        let rtt_ms = match transport.probe_rtt().await {
            Some(ms) => ms,
            None => {
                // Fast double-check: if a live transport fails two consecutive RTT probes,
                // escalate immediately instead of waiting for long TCP/keepalive timeouts.
                if transport.is_closed() {
                    self.report_transport_drop(device_id, epoch, "连接已中断".into());
                    return;
                }
                match transport.probe_rtt().await {
                    Some(ms) => ms,
                    None => {
                        self.report_transport_drop(
                            device_id,
                            epoch,
                            "心跳探测连续超时 (网络无响应)".into(),
                        );
                        return;
                    }
                }
            }
        };
        let maybe_snap = {
            let mut inner = self.inner.lock().unwrap();
            let Some(entry) = inner.entries.get_mut(device_id) else {
                return;
            };
            if entry.conn_epoch != epoch {
                return; // Epoch fence: ignore stale probe results after reconnect/disconnect.
            }
            let changed = match &mut entry.phase {
                DeviceLifecyclePhase::Active { latency_ms, .. }
                | DeviceLifecyclePhase::WarmIdle { latency_ms, .. }
                    if *latency_ms != rtt_ms =>
                {
                    *latency_ms = rtt_ms;
                    true
                }
                _ => false,
            };
            if changed {
                Some(entry.snapshot())
            } else {
                None
            }
        };
        if let Some(snap) = maybe_snap {
            self.emit(snap);
        }
    }

    pub async fn shutdown_all(&self) {
        let transports: Vec<DeviceTransport> = {
            let mut inner = self.inner.lock().unwrap();
            let mut list = Vec::new();
            for entry in inner.entries.values_mut() {
                if let Some(tok) = entry.task_cancel.take() {
                    tok.cancel();
                }
                if let Some(t) = entry.transport.take() {
                    list.push(t);
                }
                if let Some(tx) = entry.transfer_transport.take() {
                    list.push(DeviceTransport::Ssh(tx));
                }
                entry.transfer_last_used = None;
                entry.leases.clear_all();
                entry.phase = DeviceLifecyclePhase::Cold;
            }
            list
        };
        let mut set = tokio::task::JoinSet::new();
        for t in transports {
            set.spawn(async move {
                t.disconnect().await;
            });
        }
        let _ = tokio::time::timeout(Duration::from_millis(1200), async {
            while set.join_next().await.is_some() {}
        })
        .await;
    }

    // ------------------------------------------------------------------
    // Internal task spawning & Warm Pool eviction
    // ------------------------------------------------------------------

    fn spawn_delayed_reconnect(
        &self,
        device_id: String,
        epoch: u64,
        attempt: u32,
        delay_ms: u64,
        keepalive_secs: u64,
        cancel: CancellationToken,
    ) {
        let manager = self.clone();
        spawn_bg(async move {
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
            }
            if cancel.is_cancelled() {
                return;
            }
            // Bump epoch for the fresh connect attempt
            let (fresh_epoch, snap) = {
                let mut inner = manager.inner.lock().unwrap();
                let Some(entry) = inner.entries.get_mut(&device_id) else {
                    return;
                };
                if entry.conn_epoch != epoch {
                    return;
                }
                entry.conn_epoch += 1;
                entry.phase = DeviceLifecyclePhase::Connecting { attempt };
                entry.catching_up = false;
                (entry.conn_epoch, entry.snapshot())
            };
            manager.emit(snap);
            manager.spawn_connect_task(device_id, fresh_epoch, attempt, keepalive_secs, cancel);
        });
    }

    fn spawn_connect_task(
        &self,
        device_id: String,
        epoch: u64,
        attempt: u32,
        keepalive_secs: u64,
        cancel: CancellationToken,
    ) {
        let manager = self.clone();
        let storage = self.storage.clone();
        let connector = Arc::clone(&self.connector);

        spawn_bg(async move {
            let mgr_disc = manager.clone();
            let dev_disc = device_id.clone();
            let on_disconnect: DisconnectCallback = Box::new(move |reason| {
                mgr_disc.report_transport_drop(&dev_disc, epoch, reason);
            });

            let result = connector
                .connect(
                    storage,
                    device_id.clone(),
                    keepalive_secs,
                    cancel.clone(),
                    on_disconnect,
                )
                .await;

            if cancel.is_cancelled() {
                if let Ok(t) = result {
                    t.disconnect().await;
                }
                return;
            }

            match result {
                Ok(transport) => {
                    let mut stale_to_close = None;
                    let mut post_connect_probe: Option<DeviceTransport> = None;
                    let maybe_snap = {
                        let mut inner = manager.inner.lock().unwrap();
                        if let Some(entry) = inner.entries.get_mut(&device_id) {
                            if entry.conn_epoch != epoch {
                                stale_to_close = Some(transport);
                                None
                            } else {
                                let lat = transport.latency_ms();
                                if transport.supports_rtt_probe() && lat == 0 {
                                    post_connect_probe = Some(transport.clone());
                                }
                                entry.active_route_label = transport.route_label();
                                entry.transport = Some(transport);
                                entry.task_cancel = None;
                                let now_iso = chrono::Utc::now().to_rfc3339();
                                if entry.leases.requires_live_stream() {
                                    entry.phase = DeviceLifecyclePhase::Active {
                                        latency_ms: lat,
                                        connected_at: now_iso.clone(),
                                    };
                                    entry.warm_since = None;
                                } else {
                                    entry.phase = DeviceLifecyclePhase::WarmIdle {
                                        since: now_iso.clone(),
                                        latency_ms: lat,
                                    };
                                    entry.warm_since = Some(Instant::now());
                                }
                                entry.last_synced_at = Some(now_iso);
                                entry.catching_up = false;
                                Some(entry.snapshot())
                            }
                        } else {
                            stale_to_close = Some(transport);
                            None
                        }
                    };
                    if let Some(t) = stale_to_close {
                        t.disconnect().await;
                    }
                    if let Some(snap) = maybe_snap {
                        manager.emit(snap);
                    }
                    if let Some(probe_t) = post_connect_probe {
                        manager.spawn_latency_probe(device_id, epoch, probe_t);
                    }
                }
                Err(err) => {
                    let reason = err.to_string();
                    let next_retry = {
                        let mut inner = manager.inner.lock().unwrap();
                        let auto_reconnect = inner.auto_reconnect;
                        let Some(entry) = inner.entries.get_mut(&device_id) else {
                            return;
                        };
                        if entry.conn_epoch != epoch {
                            return;
                        }
                        entry.task_cancel = None;
                        entry.catching_up = false;

                        let should_retry = auto_reconnect
                            && err.retryable()
                            && entry.leases.has_hard_lease()
                            && attempt < MAX_AUTO_RECONNECT_ATTEMPTS;

                        if should_retry {
                            let next_attempt = attempt + 1;
                            let delay_ms = reconnect_backoff_ms(next_attempt);
                            entry.phase = DeviceLifecyclePhase::Reconnecting {
                                attempt: next_attempt,
                                next_retry_ms: delay_ms,
                                reason,
                            };
                            let next_cancel = CancellationToken::new();
                            entry.task_cancel = Some(next_cancel.clone());
                            (
                                entry.snapshot(),
                                Some((epoch, next_attempt, delay_ms, keepalive_secs, next_cancel)),
                            )
                        } else {
                            entry.phase = DeviceLifecyclePhase::Offline { reason };
                            (entry.snapshot(), None)
                        }
                    };
                    manager.emit(next_retry.0);
                    if let Some((ep, next_att, delay_ms, ka, next_cancel)) = next_retry.1 {
                        manager.spawn_delayed_reconnect(
                            device_id, ep, next_att, delay_ms, ka, next_cancel,
                        );
                    }
                }
            }
        });
    }

    async fn evict_warm_pool_with_extra(
        &self,
        mut transports_to_close: Vec<DeviceTransport>,
        mut emit_list: Vec<DeviceRuntimeSnapshot>,
    ) {
        let now = Instant::now();
        {
            let mut inner = self.inner.lock().unwrap();
            let candidates: Vec<WarmCandidate> = inner
                .entries
                .values()
                .filter_map(|e| {
                    if matches!(e.phase, DeviceLifecyclePhase::WarmIdle { .. }) {
                        Some(WarmCandidate {
                            device_id: e.device_id.clone(),
                            warm_since: e.warm_since.unwrap_or(now),
                            last_used: e.last_used,
                            has_hard_lease: e.leases.has_hard_lease(),
                            has_terminal_lease: e.leases.has_terminal_lease(),
                        })
                    } else {
                        None
                    }
                })
                .collect();

            let evictions = select_evictions(&candidates, &inner.policy, now);
            for dev_id in evictions {
                if let Some(entry) = inner.entries.get_mut(&dev_id) {
                    if let Some(t) = entry.transport.take() {
                        transports_to_close.push(t);
                    }
                    if let Some(tx) = entry.transfer_transport.take() {
                        transports_to_close.push(DeviceTransport::Ssh(tx));
                    }
                    entry.transfer_last_used = None;
                    entry.warm_since = None;
                    entry.catching_up = false;
                    entry.phase = DeviceLifecyclePhase::Cool {
                        cooled_at: chrono::Utc::now().to_rfc3339(),
                    };
                    emit_list.push(entry.snapshot());
                }
            }
        }

        for snap in emit_list {
            self.emit(snap);
        }
        for transport in transports_to_close {
            transport.disconnect().await;
        }
    }

    fn emit(&self, snap: DeviceRuntimeSnapshot) {
        let _ = self.state_tx.send(snap.clone());
        self.event_sink.emit_snapshot(snap);
    }
}

fn spawn_bg<F>(fut: F)
where
    F: Future<Output = ()> + Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(fut);
    } else {
        tauri::async_runtime::spawn(fut);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::CreateDeviceInput;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
    use tempfile::tempdir;

    struct RecordingSink {
        events: Mutex<Vec<DeviceRuntimeSnapshot>>,
    }

    impl RecordingSink {
        fn new() -> Self {
            Self {
                events: Mutex::new(Vec::new()),
            }
        }
    }

    impl RuntimeEventSink for RecordingSink {
        fn emit_snapshot(&self, snapshot: DeviceRuntimeSnapshot) {
            self.events.lock().unwrap().push(snapshot);
        }
    }

    struct MockConnector {
        connect_calls: AtomicUsize,
        fail_device: Mutex<Option<String>>,
        hang_device: Mutex<Option<String>>,
        disconnect_hooks: Mutex<HashMap<String, DisconnectCallback>>,
        probe_next_by_device: Mutex<HashMap<String, Arc<Mutex<Option<u64>>>>>,
        probe_calls_by_device: Mutex<HashMap<String, Arc<AtomicUsize>>>,
    }

    impl MockConnector {
        fn new() -> Self {
            Self {
                connect_calls: AtomicUsize::new(0),
                fail_device: Mutex::new(None),
                hang_device: Mutex::new(None),
                disconnect_hooks: Mutex::new(HashMap::new()),
                probe_next_by_device: Mutex::new(HashMap::new()),
                probe_calls_by_device: Mutex::new(HashMap::new()),
            }
        }

        fn trigger_drop(&self, device_id: &str, reason: &str) {
            if let Some(cb) = self.disconnect_hooks.lock().unwrap().remove(device_id) {
                cb(reason.to_string());
            }
        }

        fn set_next_probe_rtt(&self, device_id: &str, rtt_ms: Option<u64>) {
            let slot = self
                .probe_next_by_device
                .lock()
                .unwrap()
                .entry(device_id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(None)))
                .clone();
            *slot.lock().unwrap() = rtt_ms;
        }

        fn probe_calls(&self, device_id: &str) -> usize {
            self.probe_calls_by_device
                .lock()
                .unwrap()
                .get(device_id)
                .map_or(0, |c| c.load(Ordering::SeqCst))
        }
    }

    impl TransportConnector for MockConnector {
        fn connect(
            &self,
            _storage: Storage,
            device_id: String,
            _keepalive_secs: u64,
            cancel: CancellationToken,
            on_disconnect: DisconnectCallback,
        ) -> ConnectFuture {
            let calls = self.connect_calls.fetch_add(1, Ordering::SeqCst);
            let should_fail = self.fail_device.lock().unwrap().as_deref() == Some(&device_id);
            let should_hang = self.hang_device.lock().unwrap().as_deref() == Some(&device_id);
            let probe_next = self
                .probe_next_by_device
                .lock()
                .unwrap()
                .entry(device_id.clone())
                .or_insert_with(|| Arc::new(Mutex::new(Some(12))))
                .clone();
            let probe_calls = self
                .probe_calls_by_device
                .lock()
                .unwrap()
                .entry(device_id.clone())
                .or_insert_with(|| Arc::new(AtomicUsize::new(0)))
                .clone();
            if !should_fail && !should_hang {
                self.disconnect_hooks
                    .lock()
                    .unwrap()
                    .insert(device_id.clone(), on_disconnect);
            }
            Box::pin(async move {
                if should_hang {
                    cancel.cancelled().await;
                    return Err(AppError::Cancelled("cancelled".into()));
                }
                if should_fail {
                    return Err(AppError::Connection("host unreachable".into()));
                }
                Ok(DeviceTransport::Mock {
                    id: format!("{device_id}-{calls}"),
                    closed: Arc::new(AtomicBool::new(false)),
                    latency_ms: Arc::new(AtomicU64::new(12)),
                    probe_next_ms: probe_next,
                    probe_calls,
                })
            })
        }
    }

    fn seed_device(storage: &Storage, name: &str, host: &str) -> String {
        storage
            .create_device(CreateDeviceInput {
                name: name.into(),
                short_code: None,
                kind: Some("edge".into()),
                group_id: None,
                favorite: None,
                host: host.into(),
                port: Some(22),
                username: Some("robot".into()),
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
            .unwrap()
            .id
    }

    #[tokio::test]
    async fn warm_switch_back_reuses_transport_without_reconnecting() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let d1 = seed_device(&storage, "robot-1", "10.0.0.1");
        let d2 = seed_device(&storage, "robot-2", "10.0.0.2");

        let connector = Arc::new(MockConnector::new());
        let sink = Arc::new(RecordingSink::new());
        let mgr = DeviceRuntimeManager::with_connector(storage, connector.clone(), sink);

        // Focus d1 -> Active
        mgr.focus_device(&d1).await.unwrap();
        let (_, ep1) = mgr.get_transport(&d1, Duration::from_secs(1)).await.unwrap();
        assert_eq!(connector.connect_calls.load(Ordering::SeqCst), 1);

        // Switch to d2 -> d1 moves to WarmIdle (log stream paused), d2 connects
        mgr.focus_device(&d2).await.unwrap();
        let _ = mgr.get_transport(&d2, Duration::from_secs(1)).await.unwrap();
        assert!(matches!(
            mgr.snapshot(&d1).phase,
            DeviceLifecyclePhase::WarmIdle { .. }
        ));
        assert_eq!(mgr.snapshot(&d1).freshness, DataFreshness::WarmPaused);
        assert_eq!(connector.connect_calls.load(Ordering::SeqCst), 2);

        // Switch back to d1 -> INSTANT warm wake-up, same epoch, ZERO new connect!
        let snap1 = mgr.focus_device(&d1).await.unwrap();
        assert!(matches!(snap1.phase, DeviceLifecyclePhase::Active { .. }));
        assert_eq!(snap1.conn_epoch, ep1);
        assert_eq!(connector.connect_calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn lru_warm_pool_evicts_oldest_unleased_but_protects_transfer_lease() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let mut prefs = storage.get_preferences().unwrap();
        prefs.max_warm_devices = 1; // Keep only 1 background warm device
        storage.save_preferences(&prefs).unwrap();

        let d1 = seed_device(&storage, "robot-1", "10.0.0.1");
        let d2 = seed_device(&storage, "robot-2", "10.0.0.2");
        let d3 = seed_device(&storage, "robot-3", "10.0.0.3");

        let connector = Arc::new(MockConnector::new());
        let mgr = DeviceRuntimeManager::with_connector(
            storage,
            connector,
            Arc::new(NoopEventSink),
        );

        // Connect d1 and hold an active transfer lease on d1
        mgr.focus_device(&d1).await.unwrap();
        let _ = mgr.get_transport(&d1, Duration::from_secs(1)).await.unwrap();
        mgr.acquire_lease(&d1, LeaseKind::ActiveTransfer("job-1".into()))
            .await
            .unwrap();

        // Focus d2 -> d1 becomes WarmIdle (protected by transfer lease)
        mgr.focus_device(&d2).await.unwrap();
        let _ = mgr.get_transport(&d2, Duration::from_secs(1)).await.unwrap();

        // Focus d3 -> warm pool has [d1 (hard-leased), d2 (unleased)] with cap=1 -> d2 MUST be evicted to Cool, d1 MUST stay WarmIdle!
        mgr.focus_device(&d3).await.unwrap();
        let _ = mgr.get_transport(&d3, Duration::from_secs(1)).await.unwrap();

        assert!(matches!(
            mgr.snapshot(&d1).phase,
            DeviceLifecyclePhase::WarmIdle { .. }
        ));
        assert!(matches!(
            mgr.snapshot(&d2).phase,
            DeviceLifecyclePhase::Cool { .. }
        ));
        assert!(!mgr.snapshot(&d2).has_transport);
        assert_eq!(mgr.snapshot(&d2).freshness, DataFreshness::CachedStale);
    }

    #[tokio::test]
    async fn disconnect_marks_cached_stale_and_triggers_reconnecting_without_blocking_other_devices() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let d1 = seed_device(&storage, "robot-hang", "10.0.0.10");
        let d2 = seed_device(&storage, "robot-ok", "10.0.0.11");

        let connector = Arc::new(MockConnector::new());
        let mgr = DeviceRuntimeManager::with_connector(
            storage,
            connector.clone(),
            Arc::new(NoopEventSink),
        );

        // Connect d1 cleanly first
        mgr.focus_device(&d1).await.unwrap();
        let (_, ep1) = mgr.get_transport(&d1, Duration::from_secs(1)).await.unwrap();
        assert_eq!(mgr.snapshot(&d1).freshness, DataFreshness::Live);

        // Simulate sudden network drop on d1!
        connector.trigger_drop(&d1, "Wi-Fi 断开");
        let s1 = mgr.snapshot(&d1);
        assert!(matches!(s1.phase, DeviceLifecyclePhase::Reconnecting { .. }));
        assert_eq!(s1.freshness, DataFreshness::CachedStale);
        assert!(s1.last_synced_at.is_some());

        // Stale epoch mark_synced MUST be rejected if epoch changes; switching to d2 MUST succeed immediately!
        *connector.hang_device.lock().unwrap() = Some(d1.clone());
        mgr.focus_device(&d2).await.unwrap();
        let (_, _ep2) = mgr.get_transport(&d2, Duration::from_secs(1)).await.unwrap();
        assert_eq!(mgr.snapshot(&d2).freshness, DataFreshness::Live);
        // And backgrounded d1 stopped wasting reconnect retries and cooled down!
        assert!(matches!(
            mgr.snapshot(&d1).phase,
            DeviceLifecyclePhase::Cool { .. }
        ));
        // Stale epoch sync ignored after disconnect/cool
        mgr.disconnect_device(&d1).await;
        assert!(!mgr.mark_synced(&d1, ep1));
    }

    #[tokio::test]
    async fn probe_active_latencies_updates_active_only_and_respects_epoch_fence() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let d1 = seed_device(&storage, "robot-active", "10.72.0.10");
        let d2 = seed_device(&storage, "robot-warm", "10.72.0.11");

        let connector = Arc::new(MockConnector::new());
        let sink = Arc::new(RecordingSink::new());
        let mgr = DeviceRuntimeManager::with_connector(storage, connector.clone(), sink.clone());

        // Connect d2 then switch focus to d1 -> d2 is WarmIdle, d1 is Active.
        mgr.focus_device(&d2).await.unwrap();
        let _ = mgr.get_transport(&d2, Duration::from_secs(1)).await.unwrap();
        mgr.focus_device(&d1).await.unwrap();
        let (t1, ep1) = mgr.get_transport(&d1, Duration::from_secs(1)).await.unwrap();

        // Update mock RTT to 4ms and probe active latencies.
        connector.set_next_probe_rtt(&d1, Some(4));
        connector.set_next_probe_rtt(&d2, Some(88));
        let before_events = sink.events.lock().unwrap().len();

        mgr.probe_active_latencies().await;

        assert_eq!(connector.probe_calls(&d1), 1);
        assert_eq!(connector.probe_calls(&d2), 0); // WarmIdle must not be polled!
        match mgr.snapshot(&d1).phase {
            DeviceLifecyclePhase::Active { latency_ms, .. } => assert_eq!(latency_ms, 4),
            other => panic!("expected Active phase, got {other:?}"),
        }
        assert!(sink.events.lock().unwrap().len() > before_events);

        // Probing again with identical RTT should not emit redundant snapshots.
        let after_first = sink.events.lock().unwrap().len();
        mgr.probe_active_latencies().await;
        assert_eq!(sink.events.lock().unwrap().len(), after_first);

        // Epoch fence: probing a stale epoch after reconnect must not overwrite the new epoch's RTT.
        mgr.connect_or_retry_now(&d1).await.unwrap();
        let (_, ep2) = mgr.get_transport(&d1, Duration::from_secs(1)).await.unwrap();
        assert_ne!(ep1, ep2);
        connector.set_next_probe_rtt(&d1, Some(999));
        mgr.probe_device_latency(&d1, ep1, &t1).await;
        match mgr.snapshot(&d1).phase {
            DeviceLifecyclePhase::Active { latency_ms, .. } => assert_eq!(latency_ms, 12),
            other => panic!("expected Active phase, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn warm_wakeup_refreshes_latency_asynchronously_without_reconnecting() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let d1 = seed_device(&storage, "robot-1", "10.72.0.20");
        let d2 = seed_device(&storage, "robot-2", "10.72.0.21");

        let connector = Arc::new(MockConnector::new());
        let mgr = DeviceRuntimeManager::with_connector(
            storage,
            connector.clone(),
            Arc::new(NoopEventSink),
        );

        mgr.focus_device(&d1).await.unwrap();
        let (_, ep1) = mgr.get_transport(&d1, Duration::from_secs(1)).await.unwrap();
        mgr.focus_device(&d2).await.unwrap();
        let _ = mgr.get_transport(&d2, Duration::from_secs(1)).await.unwrap();

        // When waking d1 from WarmIdle, new RTT should be refreshed asynchronously with zero reconnects.
        connector.set_next_probe_rtt(&d1, Some(3));
        let snap = mgr.focus_device(&d1).await.unwrap();
        assert_eq!(snap.conn_epoch, ep1);
        assert_eq!(connector.connect_calls.load(Ordering::SeqCst), 2);

        tokio::time::sleep(Duration::from_millis(50)).await;
        match mgr.snapshot(&d1).phase {
            DeviceLifecyclePhase::Active { latency_ms, .. } => assert_eq!(latency_ms, 3),
            other => panic!("expected Active phase with refreshed RTT, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn concurrent_get_transport_starts_single_connect_without_cancelling() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let d1 = seed_device(&storage, "robot-concurrent", "10.72.0.30");

        let connector = Arc::new(MockConnector::new());
        let mgr = DeviceRuntimeManager::with_connector(
            storage,
            connector.clone(),
            Arc::new(NoopEventSink),
        );

        let (r1, r2, r3) = tokio::join!(
            mgr.get_transport(&d1, Duration::from_secs(2)),
            mgr.get_transport(&d1, Duration::from_secs(2)),
            mgr.get_transport(&d1, Duration::from_secs(2)),
        );
        let (_, ep1) = r1.unwrap();
        let (_, ep2) = r2.unwrap();
        let (_, ep3) = r3.unwrap();
        assert_eq!(ep1, ep2);
        assert_eq!(ep2, ep3);
        assert_eq!(
            connector.connect_calls.load(Ordering::SeqCst),
            1,
            "concurrent get_transport calls must share a single handshake"
        );
    }

    #[tokio::test]
    async fn shutdown_all_disconnects_all_transports_and_resets_phases_to_cold() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let d1 = seed_device(&storage, "robot-sd-1", "10.72.0.40");
        let d2 = seed_device(&storage, "robot-sd-2", "10.72.0.41");

        let connector = Arc::new(MockConnector::new());
        let mgr = DeviceRuntimeManager::with_connector(
            storage,
            connector.clone(),
            Arc::new(NoopEventSink),
        );

        mgr.focus_device(&d1).await.unwrap();
        let (t1, _) = mgr.get_transport(&d1, Duration::from_secs(1)).await.unwrap();
        mgr.focus_device(&d2).await.unwrap();
        let (t2, _) = mgr.get_transport(&d2, Duration::from_secs(1)).await.unwrap();

        assert!(!t1.is_closed());
        assert!(!t2.is_closed());

        mgr.shutdown_all().await;

        assert!(t1.is_closed());
        assert!(t2.is_closed());
        assert!(matches!(mgr.snapshot(&d1).phase, DeviceLifecyclePhase::Cold));
        assert!(matches!(mgr.snapshot(&d2).phase, DeviceLifecyclePhase::Cold));
    }
}
