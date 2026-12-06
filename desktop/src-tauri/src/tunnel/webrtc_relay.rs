use crate::error::{AppError, AppResult};
use crate::runtime::{DeviceRuntimeManager, DeviceTransport};
use crate::tunnel::socks5::resolve_virtual_host;
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio_util::sync::CancellationToken;

const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_RELAYS_PER_SESSION: usize = 32;
const RELAY_IDLE_TIMEOUT: Duration = Duration::from_secs(180);
const UDP_BRIDGE_READY_TIMEOUT: Duration = Duration::from_secs(5);

/// Minimal, zero-file Python3/Python2 UDP <-> framed-stdio relay executed on the SSH host.
/// Wire framing on both stdin and stdout: `[u16 big-endian length][payload bytes]`.
/// Immediately emits a 2-byte `0x0000` ready marker after `socket.connect((host, port))` succeeds.
/// Uses raw `os.read(0, ...)` / `os.write(1, ...)` to stay 100% immune to stdio buffering deadlocks.
const REMOTE_UDP_BRIDGE_PY: &str = r#"import os,select,socket,struct,sys
h,p=sys.argv[1],int(sys.argv[2])
af=socket.AF_INET6 if ':' in h else socket.AF_INET
s=socket.socket(af,socket.SOCK_DGRAM)
s.connect((h,p))
s.setblocking(False)
os.write(1,b'\x00\x00')
buf=bytearray()
while True:
 r,_,_=select.select([0,s],[],[],30)
 if 0 in r:
  d=os.read(0,65536)
  if not d:break
  buf.extend(d)
  while len(buf)>=2:
   n=struct.unpack_from('!H',buf,0)[0]
   if len(buf)<2+n:break
   pkt=bytes(buf[2:2+n]);del buf[:2+n]
   try:s.send(pkt)
   except OSError:pass
 if s in r:
  while True:
   try:pkt=s.recv(65535)
   except OSError:break
   if not pkt:break
   out=struct.pack('!H',len(pkt))+pkt
   mv=memoryview(out)
   while mv:
    w=os.write(1,mv)
    mv=mv[w:]
"#;

#[derive(Debug, Clone)]
pub struct WebRtcSessionHandle {
    pub token: String,
    pub control_port: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RewriteRequest {
    #[serde(default)]
    pc_id: String,
    #[serde(default)]
    candidates: Vec<CandidateReq>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CandidateReq {
    proto: String,
    host: String,
    port: u16,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RewriteResponse {
    mappings: Vec<CandidateMapping>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CandidateMapping {
    proto: String,
    host: String,
    port: u16,
    local_host: String,
    local_port: u16,
}

struct ActiveRelay {
    pc_id: String,
    cancel: CancellationToken,
    created_at: Instant,
}

struct RelaySession {
    device_id: String,
    cancel: CancellationToken,
    relays: Vec<ActiveRelay>,
    tcp_cache: HashMap<(String, u16), u16>,
}

struct ControlServer {
    port: u16,
    cancel: CancellationToken,
}

/// Transparent WebRTC media relay for proxied `devweb-*` windows.
///
/// - ICE-TCP candidates: local TCP listener -> SSH `direct-tcpip` (zero remote deps).
/// - ICE-UDP candidates: local UDP socket <-> framed SSH exec bridge -> remote UDP endpoint.
/// - Authenticated via per-window 128-bit random session token on loopback-only HTTP endpoint.
#[derive(Clone)]
pub struct WebRtcRelayService {
    runtime: DeviceRuntimeManager,
    sessions: Arc<Mutex<HashMap<String, RelaySession>>>,
    server: Arc<tokio::sync::Mutex<Option<ControlServer>>>,
}

impl WebRtcRelayService {
    pub fn new(runtime: DeviceRuntimeManager) -> Self {
        Self {
            runtime,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            server: Arc::new(tokio::sync::Mutex::new(None)),
        }
    }

    /// Create an authenticated relay session for a `devweb-*` window and lazily start
    /// the local loopback control server if not already running.
    pub async fn create_session(&self, device_id: &str) -> AppResult<WebRtcSessionHandle> {
        let control_port = self.ensure_control_server().await?;
        let token = generate_token();
        let cancel = CancellationToken::new();

        self.sessions.lock().unwrap().insert(
            token.clone(),
            RelaySession {
                device_id: device_id.to_string(),
                cancel,
                relays: Vec::new(),
                tcp_cache: HashMap::new(),
            },
        );

        Ok(WebRtcSessionHandle {
            token,
            control_port,
        })
    }

    pub fn close_session(&self, token: &str) {
        if let Some(session) = self.sessions.lock().unwrap().remove(token) {
            session.cancel.cancel();
            for relay in session.relays {
                relay.cancel.cancel();
            }
        }
    }

    pub fn close_device_sessions(&self, device_id: &str) {
        let removed: Vec<RelaySession> = {
            let mut guard = self.sessions.lock().unwrap();
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, s)| s.device_id == device_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter()
                .filter_map(|k| guard.remove(&k))
                .collect()
        };
        for session in removed {
            session.cancel.cancel();
            for relay in session.relays {
                relay.cancel.cancel();
            }
        }
    }

    pub async fn close_all(&self) {
        let drained: Vec<RelaySession> = {
            let mut guard = self.sessions.lock().unwrap();
            guard.drain().map(|(_, s)| s).collect()
        };
        for session in drained {
            session.cancel.cancel();
            for relay in session.relays {
                relay.cancel.cancel();
            }
        }
        if let Some(srv) = self.server.lock().await.take() {
            srv.cancel.cancel();
        }
    }

    async fn ensure_control_server(&self) -> AppResult<u16> {
        let mut guard = self.server.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.port);
        }

        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| AppError::Io(format!("绑定 WebRTC 中继控制端口失败: {e}")))?;
        let port = listener
            .local_addr()
            .map_err(|e| AppError::Io(format!("获取 WebRTC 中继控制端口失败: {e}")))?
            .port();
        let cancel = CancellationToken::new();

        let svc = self.clone();
        let loop_cancel = cancel.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = loop_cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else {
                            break;
                        };
                        let _ = stream.set_nodelay(true);
                        let svc_clone = svc.clone();
                        tokio::spawn(async move {
                            svc_clone.handle_http_request(stream).await;
                        });
                    }
                }
            }
        });

        *guard = Some(ControlServer { port, cancel });
        Ok(port)
    }

    async fn handle_http_request(&self, mut stream: TcpStream) {
        let Ok(Ok((method, path, body))) =
            tokio::time::timeout(Duration::from_secs(5), read_http_request(&mut stream)).await
        else {
            return;
        };

        if method.eq_ignore_ascii_case("OPTIONS") {
            let _ = write_http_response(&mut stream, 204, "text/plain", b"").await;
            return;
        }

        // Routes:
        //   POST /v1/webrtc/<token>/rewrite
        //   POST /v1/webrtc/<token>/close
        let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        if !method.eq_ignore_ascii_case("POST")
            || parts.len() != 4
            || parts[0] != "v1"
            || parts[1] != "webrtc"
        {
            let _ = write_http_response(&mut stream, 404, "text/plain", b"not found").await;
            return;
        }

        let token = parts[2];
        let action = parts[3];

        let session_meta = {
            let guard = self.sessions.lock().unwrap();
            guard
                .get(token)
                .map(|s| (s.device_id.clone(), s.cancel.clone()))
        };
        let Some((device_id, session_cancel)) = session_meta else {
            let _ = write_http_response(&mut stream, 403, "text/plain", b"invalid token").await;
            return;
        };

        if action == "close" {
            let pc_id = String::from_utf8_lossy(&body).trim().to_string();
            if !pc_id.is_empty() {
                self.close_pc_relays(token, &pc_id);
            }
            let _ = write_http_response(&mut stream, 204, "text/plain", b"").await;
            return;
        }

        if action == "diag" {
            let msg = String::from_utf8_lossy(&body);
            let trimmed = msg.trim();
            if !trimmed.is_empty() {
                tracing::info!(device_id = %device_id, stats = %trimmed, "webrtc-diag");
            }
            let _ = write_http_response(&mut stream, 204, "text/plain", b"").await;
            return;
        }

        if action != "rewrite" {
            let _ = write_http_response(&mut stream, 404, "text/plain", b"not found").await;
            return;
        }

        let Ok(req) = serde_json::from_slice::<RewriteRequest>(&body) else {
            let _ = write_http_response(&mut stream, 400, "text/plain", b"bad json").await;
            return;
        };

        let mappings = self
            .allocate_mappings(token, &device_id, &session_cancel, &req.pc_id, req.candidates)
            .await;
        tracing::info!(
            device_id = %device_id,
            pc_id = %req.pc_id,
            mapped_count = mappings.len(),
            mappings = ?mappings.iter().map(|m| format!("{} {}:{}->127.0.0.1:{}", m.proto, m.host, m.port, m.local_port)).collect::<Vec<_>>(),
            "webrtc candidate relay mapped"
        );

        let resp_body =
            serde_json::to_vec(&RewriteResponse { mappings }).unwrap_or_else(|_| b"{}".to_vec());
        let _ = write_http_response(&mut stream, 200, "application/json", &resp_body).await;
    }

    fn close_pc_relays(&self, token: &str, pc_id: &str) {
        let mut guard = self.sessions.lock().unwrap();
        if let Some(session) = guard.get_mut(token) {
            let mut keep = Vec::with_capacity(session.relays.len());
            for relay in session.relays.drain(..) {
                if relay.pc_id == pc_id {
                    relay.cancel.cancel();
                } else {
                    keep.push(relay);
                }
            }
            session.relays = keep;
        }
    }

    async fn allocate_mappings(
        &self,
        token: &str,
        device_id: &str,
        session_cancel: &CancellationToken,
        pc_id: &str,
        candidates: Vec<CandidateReq>,
    ) -> Vec<CandidateMapping> {
        // Deduplicate candidates inside a single SDP rewrite call
        let mut unique: Vec<(String, String, String, u16)> = Vec::new();
        for cand in candidates.into_iter().take(16) {
            let proto = cand.proto.trim().to_ascii_lowercase();
            if proto != "udp" && proto != "tcp" {
                continue;
            }
            if cand.port == 0 || !is_safe_relay_host(&cand.host) {
                continue;
            }
            let resolved = resolve_virtual_host(&cand.host);
            let key = (proto.clone(), cand.host.clone(), resolved.clone(), cand.port);
            if !unique.iter().any(|x| x.0 == key.0 && x.1 == key.1 && x.3 == key.3) {
                unique.push(key);
            }
        }

        // Launch candidate relays concurrently so dead candidates never block healthy ones
        let mut handles = Vec::with_capacity(unique.len());
        for (proto, orig_host, resolved_host, port) in unique {
            let svc = self.clone();
            let tok = token.to_string();
            let dev_id = device_id.to_string();
            let sess_cancel = session_cancel.clone();
            let pid = pc_id.to_string();
            handles.push(tokio::spawn(async move {
                let local_port = if proto == "tcp" {
                    svc.ensure_tcp_candidate_relay(&tok, &dev_id, &sess_cancel, &resolved_host, port)
                        .await
                } else {
                    svc.spawn_udp_candidate_relay(
                        &tok,
                        &dev_id,
                        &sess_cancel,
                        &pid,
                        &resolved_host,
                        port,
                    )
                    .await
                };
                local_port.ok().map(|lp| CandidateMapping {
                    proto,
                    host: orig_host,
                    port,
                    local_host: "127.0.0.1".to_string(),
                    local_port: lp,
                })
            }));
        }

        let mut mappings = Vec::new();
        for h in handles {
            if let Ok(Some(m)) = h.await {
                mappings.push(m);
            }
        }
        mappings
    }

    async fn ensure_tcp_candidate_relay(
        &self,
        token: &str,
        device_id: &str,
        session_cancel: &CancellationToken,
        remote_host: &str,
        remote_port: u16,
    ) -> AppResult<u16> {
        {
            let guard = self.sessions.lock().unwrap();
            if let Some(session) = guard.get(token) {
                if let Some(&cached_port) = session
                    .tcp_cache
                    .get(&(remote_host.to_string(), remote_port))
                {
                    return Ok(cached_port);
                }
            }
        }

        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| AppError::Io(format!("绑定 WebRTC TCP 中继端口失败: {e}")))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| AppError::Io(format!("获取 WebRTC TCP 中继端口失败: {e}")))?
            .port();

        let relay_cancel = session_cancel.child_token();
        let registered = {
            let mut guard = self.sessions.lock().unwrap();
            if let Some(session) = guard.get_mut(token) {
                session
                    .tcp_cache
                    .insert((remote_host.to_string(), remote_port), local_port);
                prune_relays_if_full(session);
                session.relays.push(ActiveRelay {
                    pc_id: String::new(), // TCP listeners are shared across PCs in the same window
                    cancel: relay_cancel.clone(),
                    created_at: Instant::now(),
                });
                true
            } else {
                false
            }
        };
        if !registered {
            return Err(AppError::InvalidInput("会话已关闭".into()));
        }

        let runtime = self.runtime.clone();
        let dev_id = device_id.to_string();
        let r_host = remote_host.to_string();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = relay_cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut tcp_stream, _)) = accepted else {
                            break;
                        };
                        let _ = tcp_stream.set_nodelay(true);
                        let rt = runtime.clone();
                        let d_id = dev_id.clone();
                        let host = r_host.clone();
                        tokio::spawn(async move {
                            let Ok((DeviceTransport::Ssh(conn), epoch)) =
                                rt.get_transport(&d_id, Duration::from_secs(6)).await
                            else {
                                return;
                            };
                            match conn.open_direct_tcpip(&host, remote_port).await {
                                Ok(ch) => {
                                    let mut ssh_stream = ch.into_stream();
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
        });

        Ok(local_port)
    }

    async fn spawn_udp_candidate_relay(
        &self,
        token: &str,
        device_id: &str,
        session_cancel: &CancellationToken,
        pc_id: &str,
        remote_host: &str,
        remote_port: u16,
    ) -> AppResult<u16> {
        let (transport, _) = self
            .runtime
            .get_transport(device_id, Duration::from_secs(6))
            .await?;

        let DeviceTransport::Ssh(conn) = transport else {
            return Err(AppError::InvalidInput("本机设备无需 UDP 中继".into()));
        };

        let udp_sock = UdpSocket::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| AppError::Io(format!("绑定本地 UDP 中继端口失败: {e}")))?;
        let local_port = udp_sock
            .local_addr()
            .map_err(|e| AppError::Io(format!("获取本地 UDP 中继端口失败: {e}")))?
            .port();

        let cmd = build_remote_udp_bridge_command(remote_host, remote_port)?;
        let channel = conn.open_exec_channel(&cmd).await?;
        let (mut ssh_rd, mut ssh_wr) = tokio::io::split(channel.into_stream());

        // Wait for the remote Python bridge's `0x0000` ready marker so the browser's very first
        // STUN connectivity check is never dropped while the remote process starts up.
        let mut ready = [0u8; 2];
        match tokio::time::timeout(UDP_BRIDGE_READY_TIMEOUT, ssh_rd.read_exact(&mut ready)).await {
            Ok(Ok(_)) if ready == [0x00, 0x00] => {}
            Ok(Ok(_)) => {
                tracing::warn!(
                    device_id,
                    remote_host,
                    remote_port,
                    "remote UDP relay returned unexpected handshake bytes"
                );
                return Err(AppError::Connection("远端 UDP 中继握手异常".into()));
            }
            Ok(Err(e)) => {
                tracing::warn!(
                    device_id,
                    remote_host,
                    remote_port,
                    error = %e,
                    "remote UDP relay failed to start (python3/python may be unavailable)"
                );
                return Err(AppError::Connection("远端缺少 Python，无法建立 UDP 中继".into()));
            }
            Err(_) => {
                tracing::warn!(
                    device_id,
                    remote_host,
                    remote_port,
                    "remote UDP relay startup timed out"
                );
                return Err(AppError::Timeout("远端 UDP 中继启动超时".into()));
            }
        }

        let relay_cancel = session_cancel.child_token();
        let registered = {
            let mut guard = self.sessions.lock().unwrap();
            if let Some(session) = guard.get_mut(token) {
                prune_relays_if_full(session);
                session.relays.push(ActiveRelay {
                    pc_id: pc_id.to_string(),
                    cancel: relay_cancel.clone(),
                    created_at: Instant::now(),
                });
                true
            } else {
                false
            }
        };
        if !registered {
            return Err(AppError::InvalidInput("会话已关闭".into()));
        }

        tokio::spawn(async move {
            let mut udp_buf = vec![0u8; 65_535];
            let mut ssh_chunk = vec![0u8; 65_536];
            let mut ssh_in_buf: Vec<u8> = Vec::with_capacity(65_536);
            let mut last_peer: Option<SocketAddr> = None;
            let mut last_activity = Instant::now();
            let mut idle_tick = tokio::time::interval(Duration::from_secs(15));
            idle_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

            loop {
                tokio::select! {
                    _ = relay_cancel.cancelled() => break,
                    _ = idle_tick.tick() => {
                        if last_activity.elapsed() >= RELAY_IDLE_TIMEOUT {
                            break;
                        }
                    }
                    // Browser -> Local UDP -> Framed SSH stdin -> Remote UDP
                    udp_res = udp_sock.recv_from(&mut udp_buf) => {
                        let Ok((n, peer)) = udp_res else {
                            break;
                        };
                        if n == 0 || n > u16::MAX as usize {
                            continue;
                        }
                        last_peer = Some(peer);
                        last_activity = Instant::now();
                        let len_bytes = (n as u16).to_be_bytes();
                        if ssh_wr.write_all(&len_bytes).await.is_err()
                            || ssh_wr.write_all(&udp_buf[..n]).await.is_err()
                            || ssh_wr.flush().await.is_err()
                        {
                            break;
                        }
                    }
                    // Remote UDP -> Framed SSH stdout -> Local UDP -> Browser
                    // Uses cancel-safe `read` into an explicit buffer so `select!` never corrupts framing.
                    ssh_res = ssh_rd.read(&mut ssh_chunk) => {
                        let Ok(n) = ssh_res else {
                            break;
                        };
                        if n == 0 {
                            break;
                        }
                        last_activity = Instant::now();
                        ssh_in_buf.extend_from_slice(&ssh_chunk[..n]);
                        let mut offset = 0usize;
                        while ssh_in_buf.len() - offset >= 2 {
                            let pkt_len = u16::from_be_bytes([
                                ssh_in_buf[offset],
                                ssh_in_buf[offset + 1],
                            ]) as usize;
                            if ssh_in_buf.len() - offset < 2 + pkt_len {
                                break;
                            }
                            let pkt = &ssh_in_buf[offset + 2..offset + 2 + pkt_len];
                            if !pkt.is_empty() {
                                if let Some(peer) = last_peer {
                                    let _ = udp_sock.send_to(pkt, peer).await;
                                }
                            }
                            offset += 2 + pkt_len;
                        }
                        if offset > 0 {
                            ssh_in_buf.drain(..offset);
                        }
                    }
                }
            }
            let _ = ssh_wr.shutdown().await;
        });

        Ok(local_port)
    }
}

fn prune_relays_if_full(session: &mut RelaySession) {
    session.relays.retain(|r| !r.cancel.is_cancelled());
    while session.relays.len() >= MAX_RELAYS_PER_SESSION {
        if let Some((idx, _)) = session
            .relays
            .iter()
            .enumerate()
            .min_by_key(|(_, r)| r.created_at)
        {
            let evicted = session.relays.remove(idx);
            evicted.cancel.cancel();
        } else {
            break;
        }
    }
}

pub fn is_safe_relay_host(host: &str) -> bool {
    let trimmed = host.trim();
    if trimmed.is_empty() || trimmed.len() > 253 {
        return false;
    }
    // Reject mDNS `.local` candidates and unspecified addresses
    if trimmed.to_ascii_lowercase().ends_with(".local")
        || trimmed == "0.0.0.0"
        || trimmed == "::"
    {
        return false;
    }
    if trimmed.parse::<IpAddr>().is_ok() {
        return true;
    }
    trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
}

fn build_remote_udp_bridge_command(remote_host: &str, remote_port: u16) -> AppResult<String> {
    if !is_safe_relay_host(remote_host) {
        return Err(AppError::InvalidInput("无效的中继目标主机".into()));
    }
    let escaped_py = REMOTE_UDP_BRIDGE_PY.replace('\'', "'\"'\"'");
    Ok(format!(
        "PY=$(command -v python3 || command -v python); [ -n \"$PY\" ] || exit 127; exec \"$PY\" -u -c '{escaped_py}' '{remote_host}' '{remote_port}'"
    ))
}

fn generate_token() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill(&mut bytes);
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

async fn read_http_request(stream: &mut TcpStream) -> AppResult<(String, String, Vec<u8>)> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 1024];
    let header_end;

    loop {
        let n = stream
            .read(&mut tmp)
            .await
            .map_err(|e| AppError::Io(e.to_string()))?;
        if n == 0 {
            return Err(AppError::Io("unexpected EOF".into()));
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_header_end(&buf) {
            header_end = pos;
            break;
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err(AppError::InvalidInput("HTTP header too large".into()));
        }
    }

    let header_str = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| AppError::InvalidInput("invalid utf8 header".into()))?;
    let mut lines = header_str.split("\r\n");
    let req_line = lines
        .next()
        .ok_or_else(|| AppError::InvalidInput("empty request".into()))?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .to_string();

    let mut content_length: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().unwrap_or(0);
            }
        }
    }
    if content_length > MAX_BODY_BYTES {
        return Err(AppError::InvalidInput("HTTP body too large".into()));
    }

    let body_start = header_end + 4;
    let mut body = buf[body_start..].to_vec();
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let mut chunk = vec![0u8; remaining.min(4096)];
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|e| AppError::Io(e.to_string()))?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    Ok((method, path, body))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Methods: POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await
}

/// Pure-JS WebRTC ICE candidate rewrite shim injected into `devweb-*` windows.
///
/// Security: uses zero Tauri IPC APIs (keeps `devweb-*` completely sandboxed).
/// Uses CORS-simple `POST` (`Content-Type: text/plain`) with an ephemeral per-window
/// token in the URL path to avoid preflight overhead and cross-window abuse.
pub fn build_webrtc_init_script(handle: &WebRtcSessionHandle) -> String {
    let base_url = format!(
        "http://127.0.0.1:{}/v1/webrtc/{}",
        handle.control_port, handle.token
    );
    let enable_diag = if cfg!(debug_assertions) { "true" } else { "false" };
    format!(
        r#"(function() {{
  if (window.__edgeWebRtcRelayInstalled) return;
  window.__edgeWebRtcRelayInstalled = true;
  var RTCPC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
  if (!RTCPC || !RTCPC.prototype) return;

  var BASE = "{base_url}";
  var ENABLE_DIAG = {enable_diag};
  var pcIds = new WeakMap();
  var seq = 1;
  function getPcId(pc) {{
    var id = pcIds.get(pc);
    if (!id) {{
      id = "pc-" + (seq++) + "-" + Math.random().toString(36).slice(2, 8);
      pcIds.set(pc, id);
    }}
    return id;
  }}

  function parseCandidateLine(line) {{
    var trimmed = line.replace(/\r$/, "");
    var prefix = trimmed.indexOf("a=candidate:") === 0 ? "a=candidate:" :
                 (trimmed.indexOf("candidate:") === 0 ? "candidate:" : null);
    if (!prefix) return null;
    var rest = trimmed.slice(prefix.length);
    var parts = rest.split(" ");
    if (parts.length < 8) return null;
    var proto = (parts[2] || "").toLowerCase();
    var host = parts[4] || "";
    var port = parseInt(parts[5], 10);
    if ((proto !== "udp" && proto !== "tcp") || !host || !port || port <= 0 || port > 65535) {{
      return null;
    }}
    if (host.toLowerCase().endsWith(".local") || host === "0.0.0.0" || host === "::") {{
      return null;
    }}
    if (proto === "tcp") {{
      var tcpIdx = parts.indexOf("tcptype");
      if (tcpIdx !== -1 && parts[tcpIdx + 1] && parts[tcpIdx + 1].toLowerCase() === "active") {{
        return null;
      }}
    }}
    return {{ prefix: prefix, parts: parts, proto: proto, host: host, port: port }};
  }}

  async function requestMappings(pcId, candidates) {{
    if (!candidates.length) return {{}};
    try {{
      var resp = await fetch(BASE + "/rewrite", {{
        method: "POST",
        headers: {{ "Content-Type": "text/plain" }},
        body: JSON.stringify({{ pcId: pcId, candidates: candidates }})
      }});
      if (!resp.ok) return {{}};
      var data = await resp.json();
      var map = {{}};
      if (data && Array.isArray(data.mappings)) {{
        for (var i = 0; i < data.mappings.length; i++) {{
          var m = data.mappings[i];
          map[m.proto + "|" + m.host + "|" + m.port] = m;
        }}
      }}
      return map;
    }} catch (_) {{
      return {{}};
    }}
  }}

  async function rewriteSdp(pcId, sdp) {{
    if (typeof sdp !== "string" || sdp.indexOf("candidate:") === -1) return sdp;
    var lines = sdp.split("\n");
    var parsed = [];
    var reqs = [];
    for (var i = 0; i < lines.length; i++) {{
      var p = parseCandidateLine(lines[i]);
      parsed.push(p);
      if (p) {{
        reqs.push({{ proto: p.proto, host: p.host, port: p.port }});
      }}
    }}
    if (!reqs.length) return sdp;
    var map = await requestMappings(pcId, reqs);
    for (var j = 0; j < lines.length; j++) {{
      var info = parsed[j];
      if (!info) continue;
      var hit = map[info.proto + "|" + info.host + "|" + info.port];
      if (!hit) continue;
      var hasCr = lines[j].endsWith("\r");
      var nextParts = info.parts.slice();
      nextParts[4] = hit.localHost;
      nextParts[5] = String(hit.localPort);
      lines[j] = info.prefix + nextParts.join(" ") + (hasCr ? "\r" : "");
    }}
    return lines.join("\n");
  }}

  var pcTimers = new WeakMap();
  function startDiag(pc, pcId) {{
    if (!ENABLE_DIAG || pcTimers.has(pc)) return;
    var timer = setInterval(function() {{
      if (pc.connectionState === "closed" || pc.signalingState === "closed") {{
        clearInterval(timer);
        pcTimers.delete(pc);
        return;
      }}
      if (typeof pc.getStats !== "function") return;
      pc.getStats().then(function(report) {{
        var codecs = {{}};
        var vid = null;
        var pair = null;
        var remoteCand = {{}};
        report.forEach(function(st) {{
          if (st.type === "codec") codecs[st.id] = st.mimeType + (st.sdpFmtpLine ? " " + st.sdpFmtpLine : "");
          if (st.type === "remote-candidate") remoteCand[st.id] = st.protocol + ":" + st.port;
          if (st.type === "inbound-rtp" && st.kind === "video") vid = st;
          if (st.type === "candidate-pair" && (st.selected || st.state === "succeeded")) pair = st;
        }});
        if (!vid) return;
        var summary = JSON.stringify({{
          pcId: pcId,
          codec: codecs[vid.codecId] || "unknown",
          proto: pair && remoteCand[pair.remoteCandidateId] || "unknown",
          w: vid.frameWidth,
          h: vid.frameHeight,
          fps: vid.framesPerSecond,
          rxFrames: vid.framesReceived,
          decFrames: vid.framesDecoded,
          dropFrames: vid.framesDropped,
          keyFrames: vid.keyFramesDecoded,
          freezes: vid.freezeCount,
          freezeSec: vid.totalFreezesDuration,
          jitterMs: vid.jitter ? Math.round(vid.jitter * 1000) : 0,
          jbDelayMs: vid.jitterBufferEmittedCount ? Math.round((vid.jitterBufferDelay / vid.jitterBufferEmittedCount) * 1000) : 0,
          nack: vid.nackCount,
          pli: vid.pliCount,
          lost: vid.packetsLost
        }});
        fetch(BASE + "/diag", {{ method: "POST", headers: {{ "Content-Type": "text/plain" }}, body: summary }}).catch(function() {{}});
      }}).catch(function() {{}});
    }}, 4000);
    pcTimers.set(pc, timer);
  }}

  var origSetRemote = RTCPC.prototype.setRemoteDescription;
  if (typeof origSetRemote === "function") {{
    RTCPC.prototype.setRemoteDescription = function(desc) {{
      var self = this;
      var rest = Array.prototype.slice.call(arguments, 1);
      if (!desc || typeof desc.sdp !== "string") {{
        return origSetRemote.apply(self, arguments);
      }}
      var pcId = getPcId(self);
      startDiag(self, pcId);
      var p = rewriteSdp(pcId, desc.sdp).then(function(newSdp) {{
        var patched = {{ type: desc.type, sdp: newSdp }};
        return origSetRemote.apply(self, [patched].concat(rest));
      }});
      if (rest.length > 0 && typeof rest[0] === "function") {{
        p.catch(function(err) {{
          if (typeof rest[1] === "function") rest[1](err);
        }});
        return;
      }}
      return p;
    }};
  }}

  var origAddIce = RTCPC.prototype.addIceCandidate;
  if (typeof origAddIce === "function") {{
    RTCPC.prototype.addIceCandidate = function(cand) {{
      var self = this;
      var rest = Array.prototype.slice.call(arguments, 1);
      if (!cand || typeof cand.candidate !== "string" || !cand.candidate) {{
        return origAddIce.apply(self, arguments);
      }}
      var info = parseCandidateLine(cand.candidate);
      if (!info) {{
        return origAddIce.apply(self, arguments);
      }}
      var pcId = getPcId(self);
      var p = requestMappings(pcId, [{{ proto: info.proto, host: info.host, port: info.port }}]).then(function(map) {{
        var hit = map[info.proto + "|" + info.host + "|" + info.port];
        if (!hit) return origAddIce.apply(self, [cand].concat(rest));
        var nextParts = info.parts.slice();
        nextParts[4] = hit.localHost;
        nextParts[5] = String(hit.localPort);
        var patched = {{
          candidate: info.prefix + nextParts.join(" "),
          sdpMid: cand.sdpMid,
          sdpMLineIndex: cand.sdpMLineIndex,
          usernameFragment: cand.usernameFragment
        }};
        return origAddIce.apply(self, [patched].concat(rest));
      }});
      if (rest.length > 0 && typeof rest[0] === "function") {{
        p.catch(function(err) {{
          if (typeof rest[1] === "function") rest[1](err);
        }});
        return;
      }}
      return p;
    }};
  }}

  var origClose = RTCPC.prototype.close;
  if (typeof origClose === "function") {{
    RTCPC.prototype.close = function() {{
      var t = pcTimers.get(this);
      if (t) {{
        clearInterval(t);
        pcTimers.delete(this);
      }}
      var id = pcIds.get(this);
      if (id) {{
        pcIds.delete(this);
        try {{
          if (navigator.sendBeacon) {{
            navigator.sendBeacon(BASE + "/close", id);
          }} else {{
            fetch(BASE + "/close", {{ method: "POST", body: id, keepalive: true }}).catch(function() {{}});
          }}
        }} catch (_) {{}}
      }}
      return origClose.apply(this, arguments);
    }};
  }}
}})();"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_relay_host_validation_blocks_injection_and_mdns() {
        assert!(is_safe_relay_host("192.168.10.200"));
        assert!(is_safe_relay_host("127.0.0.1"));
        assert!(is_safe_relay_host("::1"));
        assert!(is_safe_relay_host("cam-01.lan"));
        assert!(!is_safe_relay_host("abc.local"));
        assert!(!is_safe_relay_host("0.0.0.0"));
        assert!(!is_safe_relay_host("127.0.0.1; rm -rf /"));
        assert!(!is_safe_relay_host("127.0.0.1' && id"));
        assert!(!is_safe_relay_host(""));
    }

    #[test]
    fn remote_udp_bridge_command_quotes_args_safely() {
        let cmd = build_remote_udp_bridge_command("192.168.10.200", 8189).unwrap();
        assert!(cmd.contains("python3"));
        assert!(cmd.contains("'192.168.10.200' '8189'"));
        assert!(build_remote_udp_bridge_command("bad;host", 8189).is_err());
    }

    #[test]
    fn init_script_embeds_token_and_port_without_tauri_ipc() {
        let handle = WebRtcSessionHandle {
            token: "abcdef1234567890".into(),
            control_port: 54321,
        };
        let js = build_webrtc_init_script(&handle);
        assert!(js.contains("http://127.0.0.1:54321/v1/webrtc/abcdef1234567890"));
        assert!(js.contains("setRemoteDescription"));
        assert!(js.contains("addIceCandidate"));
        assert!(!js.contains("__TAURI__"));
    }

    #[tokio::test]
    async fn control_server_rejects_bad_token_and_handles_cors() {
        let dir = tempfile::TempDir::new().unwrap();
        let storage = crate::storage::Storage::open(dir.path()).unwrap();
        let runtime = DeviceRuntimeManager::new(storage, Arc::new(crate::runtime::NoopEventSink));
        let svc = WebRtcRelayService::new(runtime);

        let handle = svc.create_session("dev1").await.unwrap();
        let addr = format!("127.0.0.1:{}", handle.control_port);

        // 1. Wrong token -> 403
        let mut s = TcpStream::connect(&addr).await.unwrap();
        let req = "POST /v1/webrtc/wrongtoken/rewrite HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\n{}";
        s.write_all(req.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        assert!(out.starts_with("HTTP/1.1 403"));

        // 2. Valid token with empty candidates -> 200 + empty mappings
        let mut s2 = TcpStream::connect(&addr).await.unwrap();
        let body = r#"{"pcId":"pc-1","candidates":[]}"#;
        let req2 = format!(
            "POST /v1/webrtc/{}/rewrite HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\n\r\n{}",
            handle.token,
            body.len(),
            body
        );
        s2.write_all(req2.as_bytes()).await.unwrap();
        let mut out2 = String::new();
        s2.read_to_string(&mut out2).await.unwrap();
        assert!(out2.starts_with("HTTP/1.1 200"));
        assert!(out2.contains("Access-Control-Allow-Origin: *"));
        assert!(out2.contains(r#"{"mappings":[]}"#));

        svc.close_all().await;
    }
}
