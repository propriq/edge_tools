pub mod socks5;
pub mod webrtc_relay;

pub use socks5::{
    build_proxied_target_url, DeviceProxyInfo, DeviceProxyService, REMOTE_LOOPBACK_HOST,
};
pub use webrtc_relay::{build_webrtc_init_script, WebRtcRelayService, WebRtcSessionHandle};

use crate::error::{AppError, AppResult};
use crate::runtime::{DeviceRuntimeManager, DeviceTransport, LeaseKind};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

/// High-level purpose of a local-to-remote TCP port forward.
/// Separates tunnel namespaces so subsystems (e.g. Device Web vs MQTT over SSH)
/// never collide even when targeting the same `(device_id, remote_host, remote_port)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ForwardPurpose {
    BrowserWeb,
    Mqtt,
    Custom,
}

impl ForwardPurpose {
    pub fn key_prefix(self) -> &'static str {
        match self {
            Self::BrowserWeb => "br",
            Self::Mqtt => "mqtt",
            Self::Custom => "pf",
        }
    }
}

/// Generic TCP port-forward descriptor managed by [`PortForwardService`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortForwardInfo {
    pub forward_id: String,
    pub device_id: String,
    pub purpose: ForwardPurpose,
    pub remote_host: String,
    pub remote_port: u16,
    pub local_host: String,
    pub local_port: u16,
    pub is_direct_local: bool,
}

/// Backward-compatible IPC DTO for device-web browser tunnel commands
/// (`browser_open_device_web`, `browser_list_tunnels`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTunnelInfo {
    pub tunnel_id: String,
    pub device_id: String,
    pub remote_host: String,
    pub remote_port: u16,
    pub local_port: u16,
    pub scheme: String,
    pub local_url: String,
    /// `"proxy"` for full per-window SOCKS5 + WebRTC relay mode, `"forward"` for classic single-port TCP forward.
    pub mode: String,
    /// `true` when an embedded `devweb-*` window is currently open for this tunnel.
    #[serde(default)]
    pub has_window: bool,
}

/// Metadata & live navigation state for a standalone Multi-Webview device browser window.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevWebWindowState {
    pub tunnel_id: String,
    pub win_label: String,
    pub bar_label: String,
    pub page_label: String,
    pub device_id: String,
    pub device_name: String,
    pub mode: String,
    pub is_direct_local: bool,
    pub current_url: String,
    pub display_url: String,
    pub remote_host: String,
    pub remote_port: u16,
    pub scheme: String,
    pub path: String,
    pub loading: bool,
    pub zoom: f64,
}

/// Format a clean user-facing URL (mapping internal `device.edge-local` back to `127.0.0.1`
/// and omitting default ports `:80` / `:443`).
pub fn format_devweb_display_url(scheme: &str, host: &str, port: u16, path: &str) -> String {
    let clean_scheme = normalize_web_scheme(Some(scheme));
    let clean_host = if host.trim().eq_ignore_ascii_case(REMOTE_LOOPBACK_HOST)
        || host.trim().eq_ignore_ascii_case("localhost.edge-local")
        || host.trim().is_empty()
    {
        "127.0.0.1"
    } else {
        host.trim()
    };
    let host_part = if clean_host.contains(':') && !clean_host.starts_with('[') {
        format!("[{clean_host}]")
    } else {
        clean_host.to_string()
    };
    let clean_path = normalize_web_path(Some(path));
    let omit_port = (clean_scheme == "http" && port == 80)
        || (clean_scheme == "https" && port == 443);
    let suffix = if clean_path == "/" {
        ""
    } else {
        clean_path.as_str()
    };
    if omit_port {
        format!("{clean_scheme}://{host_part}{suffix}")
    } else {
        format!("{clean_scheme}://{host_part}:{port}{suffix}")
    }
}

impl BrowserTunnelInfo {
    pub fn from_forward(info: &PortForwardInfo, scheme: Option<&str>, path: Option<&str>) -> Self {
        let clean_scheme = normalize_web_scheme(scheme);
        let clean_path = normalize_web_path(path);
        let local_url = format!(
            "{}://{}:{}{}",
            clean_scheme, info.local_host, info.local_port, clean_path
        );
        Self {
            tunnel_id: info.forward_id.clone(),
            device_id: info.device_id.clone(),
            remote_host: info.remote_host.clone(),
            remote_port: info.remote_port,
            local_port: info.local_port,
            scheme: clean_scheme,
            local_url,
            mode: "forward".to_string(),
            has_window: false,
        }
    }
}

pub fn normalize_web_scheme(scheme: Option<&str>) -> String {
    if matches!(scheme.map(str::trim), Some(s) if s.eq_ignore_ascii_case("https")) {
        "https".to_string()
    } else {
        "http".to_string()
    }
}

pub fn normalize_web_path(path: Option<&str>) -> String {
    path.map(|p| {
        let t = p.trim();
        if t.is_empty() {
            "/".to_string()
        } else if t.starts_with('/') {
            t.to_string()
        } else {
            format!("/{t}")
        }
    })
    .unwrap_or_else(|| "/".to_string())
}

struct ActiveForward {
    instance_id: u64,
    info: PortForwardInfo,
    web_scheme: Option<String>,
    web_path: Option<String>,
    cancel: CancellationToken,
}

#[derive(Debug, Clone)]
pub struct ProxiedWebEntry {
    pub tunnel_id: String,
    pub win_label: String,
    pub info: BrowserTunnelInfo,
    pub webrtc_token: Option<String>,
    pub has_proxy_ref: bool,
}

/// Cross-platform generic local loopback TCP port-forwarding service backed by
/// `DeviceRuntimeManager`'s multiplexed SSH `direct-tcpip` channels.
///
/// Shared by Device Browser web tunnels (both single-port TCP forward and full
/// per-window SOCKS5 + WebRTC relay), MQTT-over-SSH broker forwarding, and future
/// general-purpose port-forwarding tools without coupling those domains together.
#[derive(Clone)]
pub struct PortForwardService {
    runtime: DeviceRuntimeManager,
    forwards: Arc<Mutex<HashMap<String, ActiveForward>>>,
    proxied_webs: Arc<Mutex<HashMap<String, ProxiedWebEntry>>>,
    proxies: DeviceProxyService,
    webrtc_relays: WebRtcRelayService,
    next_instance_id: Arc<AtomicU64>,
}

impl PortForwardService {
    pub fn new(runtime: DeviceRuntimeManager) -> Self {
        let proxies = DeviceProxyService::new(runtime.clone());
        let webrtc_relays = WebRtcRelayService::new(runtime.clone());
        Self {
            runtime,
            forwards: Arc::new(Mutex::new(HashMap::new())),
            proxied_webs: Arc::new(Mutex::new(HashMap::new())),
            proxies,
            webrtc_relays,
            next_instance_id: Arc::new(AtomicU64::new(1)),
        }
    }

    pub async fn acquire_device_proxy(&self, device_id: &str) -> AppResult<DeviceProxyInfo> {
        self.proxies.acquire_proxy(device_id).await
    }

    pub async fn release_device_proxy(&self, device_id: &str) {
        self.proxies.release_proxy(device_id).await;
    }

    pub async fn create_webrtc_session(&self, device_id: &str) -> AppResult<WebRtcSessionHandle> {
        self.webrtc_relays.create_session(device_id).await
    }

    pub fn close_webrtc_session(&self, token: &str) {
        self.webrtc_relays.close_session(token);
    }

    pub fn register_proxied_web(&self, entry: ProxiedWebEntry) {
        self.proxied_webs
            .lock()
            .unwrap()
            .insert(entry.tunnel_id.clone(), entry);
    }

    /// Atomically remove a proxied device-web session once, tearing down its WebRTC relay
    /// and releasing its SOCKS5 proxy refcount. Returns its window label if found.
    pub async fn close_proxied_web(&self, tunnel_id: &str) -> Option<String> {
        let removed = self.proxied_webs.lock().unwrap().remove(tunnel_id);
        if let Some(entry) = removed {
            if let Some(token) = entry.webrtc_token.as_deref() {
                self.webrtc_relays.close_session(token);
            }
            if entry.has_proxy_ref {
                self.proxies.release_proxy(&entry.info.device_id).await;
            }
            Some(entry.win_label)
        } else {
            None
        }
    }

    pub async fn ensure_forward(
        &self,
        device_id: &str,
        purpose: ForwardPurpose,
        remote_host: Option<&str>,
        remote_port: u16,
    ) -> AppResult<PortForwardInfo> {
        let host = remote_host
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .unwrap_or("127.0.0.1")
            .to_string();
        let forward_id = format!(
            "{}-{device_id}-{host}-{remote_port}",
            purpose.key_prefix()
        );

        // Reuse existing active forward for this (purpose, device, host, port)
        if let Some(existing) = self.forwards.lock().unwrap().get(&forward_id) {
            return Ok(existing.info.clone());
        }

        let lease = LeaseKind::PortForward(forward_id.clone());
        self.runtime.acquire_lease(device_id, lease.clone()).await?;

        let (transport, _) = match self
            .runtime
            .get_transport(device_id, Duration::from_secs(8))
            .await
        {
            Ok(pair) => pair,
            Err(err) => {
                self.runtime.release_lease(device_id, &lease).await;
                return Err(err);
            }
        };

        // Local device needs no SSH tunnel — connect directly and release the unneeded lease.
        if matches!(transport, DeviceTransport::Local) {
            self.runtime.release_lease(device_id, &lease).await;
            return Ok(PortForwardInfo {
                forward_id,
                device_id: device_id.to_string(),
                purpose,
                remote_host: host.clone(),
                remote_port,
                local_host: host,
                local_port: remote_port,
                is_direct_local: true,
            });
        }

        let listener = match TcpListener::bind(("127.0.0.1", 0)).await {
            Ok(l) => l,
            Err(e) => {
                self.runtime.release_lease(device_id, &lease).await;
                return Err(AppError::Io(format!("绑定本地代理端口失败: {e}")));
            }
        };
        let local_port = match listener.local_addr() {
            Ok(addr) => addr.port(),
            Err(e) => {
                self.runtime.release_lease(device_id, &lease).await;
                return Err(AppError::Io(format!("获取本地代理端口失败: {e}")));
            }
        };
        let cancel = CancellationToken::new();

        let info = PortForwardInfo {
            forward_id: forward_id.clone(),
            device_id: device_id.to_string(),
            purpose,
            remote_host: host.clone(),
            remote_port,
            local_host: "127.0.0.1".to_string(),
            local_port,
            is_direct_local: false,
        };

        let instance_id = self.next_instance_id.fetch_add(1, Ordering::Relaxed);
        {
            let mut guard = self.forwards.lock().unwrap();
            if let Some(existing) = guard.get(&forward_id) {
                return Ok(existing.info.clone());
            }
            guard.insert(
                forward_id.clone(),
                ActiveForward {
                    instance_id,
                    info: info.clone(),
                    web_scheme: None,
                    web_path: None,
                    cancel: cancel.clone(),
                },
            );
        }

        let runtime = self.runtime.clone();
        let dev_id = device_id.to_string();
        let forwards = Arc::clone(&self.forwards);
        let fid = forward_id.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut tcp_stream, _)) = accepted else {
                            break;
                        };
                        let _ = tcp_stream.set_nodelay(true);
                        let rt = runtime.clone();
                        let d_id = dev_id.clone();
                        let r_host = host.clone();
                        tokio::spawn(async move {
                            let Ok((DeviceTransport::Ssh(conn), epoch)) =
                                rt.get_transport(&d_id, Duration::from_secs(6)).await
                            else {
                                return;
                            };
                            match conn.open_direct_tcpip(&r_host, remote_port).await {
                                Ok(channel) => {
                                    let mut ssh_stream = channel.into_stream();
                                    let _ = tokio::io::copy_bidirectional_with_sizes(
                                        &mut tcp_stream,
                                        &mut ssh_stream,
                                        64 * 1024,
                                        64 * 1024,
                                    )
                                    .await;
                                }
                                Err(err) => {
                                    if conn.is_closed() {
                                        rt.report_transport_drop(&d_id, epoch, err.to_string());
                                    }
                                }
                            }
                        });
                    }
                }
            }
            // Only remove and release lease if this task's own forward instance is still active.
            // Prevents an exiting cancelled task from deleting/releasing a newly reopened forward.
            let removed_self = {
                let mut guard = forwards.lock().unwrap();
                if guard
                    .get(&fid)
                    .is_some_and(|active| active.instance_id == instance_id)
                {
                    guard.remove(&fid);
                    true
                } else {
                    false
                }
            };
            if removed_self {
                runtime
                    .release_lease(&dev_id, &LeaseKind::PortForward(fid))
                    .await;
            }
        });

        Ok(info)
    }

    /// Update optional HTTP(S) presentation metadata for an active device-web forward.
    pub fn update_web_hint(&self, forward_id: &str, scheme: &str, path: &str) {
        if let Some(active) = self.forwards.lock().unwrap().get_mut(forward_id) {
            active.web_scheme = Some(normalize_web_scheme(Some(scheme)));
            active.web_path = Some(normalize_web_path(Some(path)));
        }
    }

    pub async fn close_forward(&self, forward_id: &str) {
        let removed = self.forwards.lock().unwrap().remove(forward_id);
        if let Some(active) = removed {
            active.cancel.cancel();
            self.runtime
                .release_lease(
                    &active.info.device_id,
                    &LeaseKind::PortForward(forward_id.to_string()),
                )
                .await;
        }
    }

    pub async fn close_all(&self) {
        let drained: Vec<(String, ActiveForward)> =
            self.forwards.lock().unwrap().drain().collect();
        for (fid, active) in drained {
            active.cancel.cancel();
            self.runtime
                .release_lease(&active.info.device_id, &LeaseKind::PortForward(fid))
                .await;
        }
        self.proxied_webs.lock().unwrap().clear();
        self.webrtc_relays.close_all().await;
        self.proxies.close_all().await;
    }

    pub fn list_forwards(&self) -> Vec<PortForwardInfo> {
        let mut list: Vec<PortForwardInfo> = self
            .forwards
            .lock()
            .unwrap()
            .values()
            .map(|f| f.info.clone())
            .collect();
        list.sort_by(|a, b| {
            a.device_id
                .cmp(&b.device_id)
                .then_with(|| a.remote_port.cmp(&b.remote_port))
                .then_with(|| a.forward_id.cmp(&b.forward_id))
        });
        list
    }

    pub fn list_forwards_by_purpose(&self, purpose: ForwardPurpose) -> Vec<PortForwardInfo> {
        self.list_forwards()
            .into_iter()
            .filter(|f| f.purpose == purpose)
            .collect()
    }

    /// List active device-web tunnels (both proxied windows and classic single-port forwards).
    pub fn list_browser_tunnels(&self) -> Vec<BrowserTunnelInfo> {
        let mut list: Vec<BrowserTunnelInfo> = self
            .forwards
            .lock()
            .unwrap()
            .values()
            .filter(|f| f.info.purpose == ForwardPurpose::BrowserWeb)
            .map(|f| {
                BrowserTunnelInfo::from_forward(
                    &f.info,
                    f.web_scheme.as_deref(),
                    f.web_path.as_deref(),
                )
            })
            .collect();
        list.extend(
            self.proxied_webs
                .lock()
                .unwrap()
                .values()
                .map(|p| p.info.clone()),
        );
        list.sort_by(|a, b| {
            a.device_id
                .cmp(&b.device_id)
                .then_with(|| a.remote_port.cmp(&b.remote_port))
                .then_with(|| a.tunnel_id.cmp(&b.tunnel_id))
        });
        list
    }

    pub fn update_proxied_web_info(&self, tunnel_id: &str, info: BrowserTunnelInfo) {
        if let Some(entry) = self.proxied_webs.lock().unwrap().get_mut(tunnel_id) {
            entry.info = info;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::NoopEventSink;
    use crate::storage::{CreateDeviceInput, Storage};
    use tempfile::TempDir;

    #[test]
    fn browser_tunnel_info_preserves_legacy_json_field_names() {
        let fwd = PortForwardInfo {
            forward_id: "br-dev1-127.0.0.1-8080".into(),
            device_id: "dev1".into(),
            purpose: ForwardPurpose::BrowserWeb,
            remote_host: "127.0.0.1".into(),
            remote_port: 8080,
            local_host: "127.0.0.1".into(),
            local_port: 54321,
            is_direct_local: false,
        };
        let dto = BrowserTunnelInfo::from_forward(&fwd, Some("HTTPS"), Some("dashboard"));
        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["tunnelId"], "br-dev1-127.0.0.1-8080");
        assert_eq!(json["deviceId"], "dev1");
        assert_eq!(json["remoteHost"], "127.0.0.1");
        assert_eq!(json["remotePort"], 8080);
        assert_eq!(json["localPort"], 54321);
        assert_eq!(json["scheme"], "https");
        assert_eq!(json["localUrl"], "https://127.0.0.1:54321/dashboard");
    }

    #[test]
    fn purpose_prefixes_prevent_namespace_collisions() {
        assert_ne!(
            ForwardPurpose::BrowserWeb.key_prefix(),
            ForwardPurpose::Mqtt.key_prefix()
        );
        assert_ne!(
            ForwardPurpose::Mqtt.key_prefix(),
            ForwardPurpose::Custom.key_prefix()
        );
        assert_eq!(ForwardPurpose::BrowserWeb.key_prefix(), "br");
        assert_eq!(ForwardPurpose::Mqtt.key_prefix(), "mqtt");
    }

    #[tokio::test]
    async fn local_device_forward_is_direct_and_does_not_leak_lease() {
        let dir = TempDir::new().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let dev = storage
            .create_device(CreateDeviceInput {
                name: "local-box".into(),
                short_code: None,
                kind: Some("local".into()),
                group_id: None,
                favorite: None,
                host: "127.0.0.1".into(),
                port: Some(22),
                username: None,
                auth_type: Some("none".into()),
                key_path: None,
                password: None,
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
            .unwrap();

        let runtime = DeviceRuntimeManager::new(storage, Arc::new(NoopEventSink));
        let svc = PortForwardService::new(runtime.clone());

        let fwd = svc
            .ensure_forward(&dev.id, ForwardPurpose::Mqtt, Some("127.0.0.1"), 1883)
            .await
            .unwrap();
        assert!(fwd.is_direct_local);
        assert_eq!(fwd.local_host, "127.0.0.1");
        assert_eq!(fwd.local_port, 1883);
        assert!(svc.list_forwards().is_empty());
        assert!(svc.list_browser_tunnels().is_empty());

        let snap = runtime.snapshot(&dev.id);
        assert!(
            !snap
                .leases
                .iter()
                .any(|l| matches!(l, LeaseKind::PortForward(_))),
            "direct local forward should not leave a dangling PortForward lease"
        );
    }
}
