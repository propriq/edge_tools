use crate::error::{AppError, AppResult};
use crate::runtime::{DeviceRuntimeManager, DeviceTransport, LeaseKind};
use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

/// Virtual hostname used so WebViews (macOS WKWebView / Windows WebView2) do not
/// implicitly bypass SOCKS5 proxy rules for `127.0.0.1` / `localhost`.
pub const REMOTE_LOOPBACK_HOST: &str = "device.edge-local";

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceProxyInfo {
    pub proxy_id: String,
    pub device_id: String,
    pub local_host: String,
    pub local_port: u16,
    pub is_direct_local: bool,
}

impl DeviceProxyInfo {
    pub fn socks5_url(&self) -> String {
        format!("socks5://{}:{}", self.local_host, self.local_port)
    }
}

pub fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim().trim_matches(['[', ']']);
    trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("localhost")
        || trimmed == "127.0.0.1"
        || trimmed == "::1"
        || trimmed == "0.0.0.0"
}

pub fn resolve_virtual_host(host: &str) -> String {
    let trimmed = host.trim();
    if trimmed.eq_ignore_ascii_case(REMOTE_LOOPBACK_HOST)
        || trimmed.eq_ignore_ascii_case("localhost.edge-local")
    {
        "127.0.0.1".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Build the target URL opened inside a proxied `devweb-*` WebView window.
/// - Remote loopback targets (`127.0.0.1` / `localhost`) are mapped to `device.edge-local`
///   so the WebView routes them through our per-window SOCKS5 proxy instead of bypassing it.
/// - Remote LAN IPs (e.g., an IPC camera on `192.168.x.x`) keep their real IP so page scripts
///   reading `window.location.host` work identically to opening the browser on the device itself.
pub fn build_proxied_target_url(
    scheme: &str,
    remote_host: &str,
    remote_port: u16,
    path: &str,
    is_direct_local: bool,
) -> String {
    let host_part = if !is_direct_local && is_loopback_host(remote_host) {
        REMOTE_LOOPBACK_HOST.to_string()
    } else {
        let trimmed = remote_host.trim();
        if trimmed.contains(':') && !trimmed.starts_with('[') {
            format!("[{trimmed}]")
        } else if trimmed.is_empty() {
            "127.0.0.1".to_string()
        } else {
            trimmed.to_string()
        }
    };

    let omit_port = (scheme == "http" && remote_port == 80)
        || (scheme == "https" && remote_port == 443);

    if omit_port {
        format!("{scheme}://{host_part}{path}")
    } else {
        format!("{scheme}://{host_part}:{remote_port}{path}")
    }
}

struct ActiveProxy {
    instance_id: u64,
    info: DeviceProxyInfo,
    ref_count: usize,
    cancel: CancellationToken,
}

/// Per-device local SOCKS5 proxy (`ssh -D` equivalent) backed by
/// `DeviceRuntimeManager`'s multiplexed SSH `direct-tcpip` channels.
///
/// Gives an isolated `devweb-*` WebView window transparent access to all TCP ports
/// and LAN targets reachable from the remote device (HTTP, HTTPS, WebSocket,
/// HTTP-FLV, HLS, MJPEG, multi-port APIs, companion cameras, etc.).
#[derive(Clone)]
pub struct DeviceProxyService {
    runtime: DeviceRuntimeManager,
    proxies: Arc<Mutex<HashMap<String, ActiveProxy>>>,
    next_instance_id: Arc<AtomicU64>,
}

impl DeviceProxyService {
    pub fn new(runtime: DeviceRuntimeManager) -> Self {
        Self {
            runtime,
            proxies: Arc::new(Mutex::new(HashMap::new())),
            next_instance_id: Arc::new(AtomicU64::new(1)),
        }
    }

    pub fn proxy_id_for(device_id: &str) -> String {
        format!("proxy-{device_id}")
    }

    /// Ensure a SOCKS5 proxy is running for `device_id` and increment its active window refcount.
    pub async fn acquire_proxy(&self, device_id: &str) -> AppResult<DeviceProxyInfo> {
        let proxy_id = Self::proxy_id_for(device_id);

        if let Some(existing) = self.proxies.lock().unwrap().get_mut(device_id) {
            existing.ref_count += 1;
            return Ok(existing.info.clone());
        }

        let lease = LeaseKind::PortForward(proxy_id.clone());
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

        if matches!(transport, DeviceTransport::Local) {
            self.runtime.release_lease(device_id, &lease).await;
            return Ok(DeviceProxyInfo {
                proxy_id,
                device_id: device_id.to_string(),
                local_host: "127.0.0.1".to_string(),
                local_port: 0,
                is_direct_local: true,
            });
        }

        let listener = match TcpListener::bind(("127.0.0.1", 0)).await {
            Ok(l) => l,
            Err(e) => {
                self.runtime.release_lease(device_id, &lease).await;
                return Err(AppError::Io(format!("绑定本地 SOCKS5 代理端口失败: {e}")));
            }
        };
        let local_port = match listener.local_addr() {
            Ok(addr) => addr.port(),
            Err(e) => {
                self.runtime.release_lease(device_id, &lease).await;
                return Err(AppError::Io(format!("获取本地 SOCKS5 代理端口失败: {e}")));
            }
        };

        let cancel = CancellationToken::new();
        let info = DeviceProxyInfo {
            proxy_id: proxy_id.clone(),
            device_id: device_id.to_string(),
            local_host: "127.0.0.1".to_string(),
            local_port,
            is_direct_local: false,
        };

        let instance_id = self.next_instance_id.fetch_add(1, Ordering::Relaxed);
        {
            let mut guard = self.proxies.lock().unwrap();
            if let Some(existing) = guard.get_mut(device_id) {
                existing.ref_count += 1;
                return Ok(existing.info.clone());
            }
            guard.insert(
                device_id.to_string(),
                ActiveProxy {
                    instance_id,
                    info: info.clone(),
                    ref_count: 1,
                    cancel: cancel.clone(),
                },
            );
        }

        let runtime = self.runtime.clone();
        let dev_id = device_id.to_string();
        let proxies = Arc::clone(&self.proxies);
        let pid = proxy_id;

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else {
                            break;
                        };
                        let _ = stream.set_nodelay(true);
                        let rt = runtime.clone();
                        let d_id = dev_id.clone();
                        tokio::spawn(async move {
                            handle_socks5_client(stream, rt, d_id).await;
                        });
                    }
                }
            }

            let removed_self = {
                let mut guard = proxies.lock().unwrap();
                if guard
                    .get(&dev_id)
                    .is_some_and(|active| active.instance_id == instance_id)
                {
                    guard.remove(&dev_id);
                    true
                } else {
                    false
                }
            };
            if removed_self {
                runtime
                    .release_lease(&dev_id, &LeaseKind::PortForward(pid))
                    .await;
            }
        });

        Ok(info)
    }

    /// Decrement refcount for `device_id`; shuts down proxy & releases lease when count hits 0.
    pub async fn release_proxy(&self, device_id: &str) {
        let to_close = {
            let mut guard = self.proxies.lock().unwrap();
            if let Some(active) = guard.get_mut(device_id) {
                if active.ref_count > 1 {
                    active.ref_count -= 1;
                    None
                } else {
                    guard.remove(device_id)
                }
            } else {
                None
            }
        };
        if let Some(active) = to_close {
            active.cancel.cancel();
            self.runtime
                .release_lease(
                    &active.info.device_id,
                    &LeaseKind::PortForward(active.info.proxy_id),
                )
                .await;
        }
    }

    /// Force-close the proxy for `device_id` immediately regardless of refcount.
    pub async fn force_close_proxy(&self, device_id: &str) {
        let removed = self.proxies.lock().unwrap().remove(device_id);
        if let Some(active) = removed {
            active.cancel.cancel();
            self.runtime
                .release_lease(
                    &active.info.device_id,
                    &LeaseKind::PortForward(active.info.proxy_id),
                )
                .await;
        }
    }

    pub async fn close_all(&self) {
        let drained: Vec<(String, ActiveProxy)> =
            self.proxies.lock().unwrap().drain().collect();
        for (_, active) in drained {
            active.cancel.cancel();
            self.runtime
                .release_lease(
                    &active.info.device_id,
                    &LeaseKind::PortForward(active.info.proxy_id),
                )
                .await;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Socks5Target {
    host: String,
    port: u16,
}

async fn read_socks5_target(stream: &mut TcpStream) -> Result<Socks5Target, u8> {
    // 1. Greeting: [VER=0x05, NMETHODS, METHODS...]
    let mut header = [0u8; 2];
    stream.read_exact(&mut header).await.map_err(|_| 0x01u8)?;
    if header[0] != 0x05 {
        return Err(0x01);
    }
    let nmethods = usize::from(header[1]);
    if nmethods > 0 {
        let mut methods = vec![0u8; nmethods];
        stream.read_exact(&mut methods).await.map_err(|_| 0x01u8)?;
    }
    // Reply: VER=5, METHOD=0 (NO AUTH)
    stream
        .write_all(&[0x05, 0x00])
        .await
        .map_err(|_| 0x01u8)?;

    // 2. Request: [VER=0x05, CMD, RSV, ATYP, DST.ADDR, DST.PORT]
    let mut req = [0u8; 4];
    stream.read_exact(&mut req).await.map_err(|_| 0x01u8)?;
    if req[0] != 0x05 {
        return Err(0x01);
    }
    if req[1] != 0x01 {
        // Only CONNECT (0x01) is supported over SSH direct-tcpip
        return Err(0x07);
    }

    let raw_host = match req[3] {
        0x01 => {
            let mut ip = [0u8; 4];
            stream.read_exact(&mut ip).await.map_err(|_| 0x01u8)?;
            Ipv4Addr::from(ip).to_string()
        }
        0x03 => {
            let mut len = [0u8; 1];
            stream.read_exact(&mut len).await.map_err(|_| 0x01u8)?;
            let mut domain = vec![0u8; usize::from(len[0])];
            stream.read_exact(&mut domain).await.map_err(|_| 0x01u8)?;
            String::from_utf8(domain).map_err(|_| 0x04u8)?
        }
        0x04 => {
            let mut ip = [0u8; 16];
            stream.read_exact(&mut ip).await.map_err(|_| 0x01u8)?;
            Ipv6Addr::from(ip).to_string()
        }
        _ => return Err(0x08),
    };

    let mut port_buf = [0u8; 2];
    stream
        .read_exact(&mut port_buf)
        .await
        .map_err(|_| 0x01u8)?;
    let port = u16::from_be_bytes(port_buf);

    Ok(Socks5Target {
        host: resolve_virtual_host(&raw_host),
        port,
    })
}

async fn write_socks5_reply(stream: &mut TcpStream, rep: u8) -> std::io::Result<()> {
    let reply = [0x05, rep, 0x00, 0x01, 127, 0, 0, 1, 0, 0];
    stream.write_all(&reply).await
}

async fn handle_socks5_client(
    mut tcp_stream: TcpStream,
    runtime: DeviceRuntimeManager,
    device_id: String,
) {
    let target = match tokio::time::timeout(HANDSHAKE_TIMEOUT, read_socks5_target(&mut tcp_stream))
        .await
    {
        Ok(Ok(t)) => t,
        Ok(Err(rep)) => {
            let _ = write_socks5_reply(&mut tcp_stream, rep).await;
            return;
        }
        Err(_) => return,
    };

    let Ok((DeviceTransport::Ssh(conn), epoch)) =
        runtime.get_transport(&device_id, Duration::from_secs(6)).await
    else {
        let _ = write_socks5_reply(&mut tcp_stream, 0x04).await;
        return;
    };

    match conn.open_direct_tcpip(&target.host, target.port).await {
        Ok(channel) => {
            if write_socks5_reply(&mut tcp_stream, 0x00).await.is_err() {
                return;
            }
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
            let _ = write_socks5_reply(&mut tcp_stream, 0x05).await;
            if conn.is_closed() {
                runtime.report_transport_drop(&device_id, epoch, err.to_string());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxied_target_url_maps_loopback_and_preserves_lan_ip() {
        assert_eq!(
            build_proxied_target_url("http", "127.0.0.1", 8080, "/", false),
            "http://device.edge-local:8080/"
        );
        assert_eq!(
            build_proxied_target_url("http", "localhost", 80, "/dash", false),
            "http://device.edge-local/dash"
        );
        assert_eq!(
            build_proxied_target_url("http", "192.168.10.200", 80, "/", false),
            "http://192.168.10.200/"
        );
        assert_eq!(
            build_proxied_target_url("https", "192.168.10.200", 443, "/live", false),
            "https://192.168.10.200/live"
        );
        assert_eq!(
            build_proxied_target_url("http", "127.0.0.1", 8080, "/", true),
            "http://127.0.0.1:8080/"
        );
    }

    #[test]
    fn resolve_virtual_host_maps_edge_local_to_loopback() {
        assert_eq!(resolve_virtual_host("device.edge-local"), "127.0.0.1");
        assert_eq!(resolve_virtual_host("DEVICE.EDGE-LOCAL"), "127.0.0.1");
        assert_eq!(resolve_virtual_host("192.168.10.200"), "192.168.10.200");
    }

    #[tokio::test]
    async fn socks5_handshake_parses_ipv4_and_virtual_domain() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();

        // 1. Virtual domain `device.edge-local:8889` -> `127.0.0.1:8889`
        let server_task = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let target = read_socks5_target(&mut s).await.unwrap();
            write_socks5_reply(&mut s, 0x00).await.unwrap();
            target
        });

        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        let mut resp = [0u8; 2];
        client.read_exact(&mut resp).await.unwrap();
        assert_eq!(resp, [0x05, 0x00]);

        let domain = b"device.edge-local";
        let mut req = vec![0x05, 0x01, 0x00, 0x03, domain.len() as u8];
        req.extend_from_slice(domain);
        req.extend_from_slice(&8889u16.to_be_bytes());
        client.write_all(&req).await.unwrap();

        let mut rep = [0u8; 10];
        client.read_exact(&mut rep).await.unwrap();
        assert_eq!(rep[1], 0x00);

        let parsed = server_task.await.unwrap();
        assert_eq!(
            parsed,
            Socks5Target {
                host: "127.0.0.1".into(),
                port: 8889
            }
        );
    }

    #[tokio::test]
    async fn socks5_handshake_parses_ipv4_address() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            read_socks5_target(&mut s).await.unwrap()
        });

        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        let mut resp = [0u8; 2];
        client.read_exact(&mut resp).await.unwrap();
        client
            .write_all(&[0x05, 0x01, 0x00, 0x01, 192, 168, 10, 200, 0x00, 0x50])
            .await
            .unwrap();

        let parsed = server_task.await.unwrap();
        assert_eq!(
            parsed,
            Socks5Target {
                host: "192.168.10.200".into(),
                port: 80
            }
        );
    }
}
