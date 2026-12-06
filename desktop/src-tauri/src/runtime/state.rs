use serde::{Deserialize, Serialize};

/// Authoritative lifecycle state of a device runtime — single source of truth shared
/// across Device Sidebar, File Explorer, Log Canvas, Terminal, File Studio, and Browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DeviceLifecyclePhase {
    /// Never connected or explicitly disconnected; zero sockets or background tasks.
    Cold,
    /// Establishing TCP / jump-host chain / SSH handshake (strictly non-blocking & cancelable).
    Connecting { attempt: u32 },
    /// Active foreground (or compare-leased) connection: full-rate log tailing, PTY, SFTP.
    Active {
        latency_ms: u64,
        connected_at: String,
    },
    /// Backgrounded device in LRU Warm Pool: log tailing & dir polling PAUSED immediately,
    /// lightweight multiplexed SSH transport kept alive for <50ms warm switch-back.
    WarmIdle {
        since: String,
        latency_ms: u64,
    },
    /// Evicted from Warm Pool (LRU cap or idle timeout): SSH socket cleanly closed to free RAM/FDs,
    /// while cached log snapshots remain readable and instant-rendered on switch-back.
    Cool { cooled_at: String },
    /// Network drop detected while active/leased; running cancelable exponential backoff reconnect.
    Reconnecting {
        attempt: u32,
        next_retry_ms: u64,
        reason: String,
    },
    /// Unreachable, auth error, or retries exhausted; cached data stays readable and searchable.
    Offline { reason: String },
}

/// Truthful freshness indicator derived strictly from lifecycle phase + sync status.
/// Guarantees the UI NEVER presents stale cached state as live data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DataFreshness {
    /// Actively receiving fresh bytes right now.
    Live,
    /// Reconnected or connecting with prior cache; catching up delta since last_synced_at.
    Syncing,
    /// Background WarmIdle standby; paused at last_synced_at, resumes in <50ms on focus.
    WarmPaused,
    /// Cool / Reconnecting / Offline with cached data — UI must clearly mark cached timestamp.
    CachedStale,
    /// Cold or Offline with no prior cached data.
    Empty,
}

/// Resource lease kinds held by subsystems against a device runtime.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "camelCase")]
pub enum LeaseKind {
    /// Currently focused device in the main workspace.
    Foreground,
    /// Secondary device pinned inside side-by-side log comparison.
    ComparePane(String),
    /// Device participating in an active file upload/download/broadcast transfer.
    ActiveTransfer(String),
    /// Device with an open interactive terminal session (soft lease — higher retention priority).
    ActiveTerminal(String),
    /// Device with an active local-to-remote TCP port forward (device web, MQTT over SSH, etc.).
    PortForward(String),
}

impl LeaseKind {
    /// Hard leases protect a device from Warm Pool eviction under all circumstances.
    pub fn is_hard(&self) -> bool {
        matches!(
            self,
            Self::Foreground
                | Self::ComparePane(_)
                | Self::ActiveTransfer(_)
                | Self::PortForward(_)
        )
    }

    /// Leases that require live log streaming (Active state).
    pub fn requires_live_stream(&self) -> bool {
        matches!(self, Self::Foreground | Self::ComparePane(_))
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Foreground => "前台",
            Self::ComparePane(_) => "对比",
            Self::ActiveTransfer(_) => "传输中",
            Self::ActiveTerminal(_) => "终端",
            Self::PortForward(id) if id.starts_with("mqtt-") => "MQTT 隧道",
            Self::PortForward(id) if id.starts_with("proxy-") => "网页代理",
            Self::PortForward(id) if id.starts_with("br-") => "网页",
            Self::PortForward(_) => "端口转发",
        }
    }
}

/// Unified serializable snapshot broadcast to the frontend on every state transition.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRuntimeSnapshot {
    pub device_id: String,
    /// Monotonically increasing epoch per device — stale async payloads with older epochs are dropped.
    pub conn_epoch: u64,
    pub phase: DeviceLifecyclePhase,
    pub freshness: DataFreshness,
    /// True during brief post-reconnect log catch-up before switching freshness to `Live`.
    pub catching_up: bool,
    pub last_synced_at: Option<String>,
    pub active_route_label: String,
    pub leases: Vec<LeaseKind>,
    pub has_transport: bool,
    pub updated_at: String,
}

impl DeviceRuntimeSnapshot {
    pub fn compute_freshness(
        phase: &DeviceLifecyclePhase,
        catching_up: bool,
        has_synced_before: bool,
    ) -> DataFreshness {
        match phase {
            DeviceLifecyclePhase::Active { .. } => {
                if catching_up {
                    DataFreshness::Syncing
                } else {
                    DataFreshness::Live
                }
            }
            DeviceLifecyclePhase::WarmIdle { .. } => DataFreshness::WarmPaused,
            DeviceLifecyclePhase::Connecting { .. } => {
                if has_synced_before {
                    DataFreshness::Syncing
                } else {
                    DataFreshness::Empty
                }
            }
            DeviceLifecyclePhase::Cool { .. }
            | DeviceLifecyclePhase::Reconnecting { .. }
            | DeviceLifecyclePhase::Offline { .. } => {
                if has_synced_before {
                    DataFreshness::CachedStale
                } else {
                    DataFreshness::Empty
                }
            }
            DeviceLifecyclePhase::Cold => {
                if has_synced_before {
                    DataFreshness::CachedStale
                } else {
                    DataFreshness::Empty
                }
            }
        }
    }
}

/// Summary of Warm Pool usage for Settings / Diagnostics transparency.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimePoolStats {
    pub active_count: usize,
    pub warm_count: usize,
    pub max_warm_devices: usize,
    pub cool_count: usize,
    pub reconnecting_count: usize,
    pub offline_count: usize,
}
