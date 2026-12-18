use crate::error::{AppError, AppResult};
use crate::storage::{DeviceRecord, Storage};
use russh::client::{self, Config, DisconnectReason, Handle};
use russh::keys::{load_secret_key, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{cipher, compression, kex, mac, Channel, ChannelMsg, ChannelOpenFailure, Disconnect, Preferred, Pty};
use russh_sftp::client::SftpSession;
use std::borrow::Cow;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

const TCP_CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const SSH_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(12);
const SSH_AUTH_TIMEOUT: Duration = Duration::from_secs(12);
const PTY_DEDICATED_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(6);
const PTY_DEDICATED_AUTH_TIMEOUT: Duration = Duration::from_secs(8);
const CHANNEL_OPEN_TIMEOUT: Duration = Duration::from_secs(10);
pub const RTT_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// Compatible + hardware-accelerated algorithm suite:
/// - Prioritizes AES-128-GCM / AES-256-GCM (hardware AES-NI / ARMv8 Crypto on desktops, Orin, RK3588)
///   ahead of ChaCha20-Poly1305 while retaining full modern fallbacks.
/// - Extends KEX and MAC lists with `ecdh-sha2-nistp*`, `diffie-hellman-group14-sha1`,
///   `diffie-hellman-group-exchange-sha1`, and `hmac-sha1*` so older embedded Linux / Unitree /
///   Dropbear / OpenSSH 7.x boards never fail KEX negotiation.
const COMPAT_KEX_ORDER: &[kex::Name] = &[
    kex::MLKEM768X25519_SHA256,
    kex::CURVE25519,
    kex::CURVE25519_PRE_RFC_8731,
    kex::ECDH_SHA2_NISTP256,
    kex::ECDH_SHA2_NISTP384,
    kex::ECDH_SHA2_NISTP521,
    kex::DH_GEX_SHA256,
    kex::DH_G18_SHA512,
    kex::DH_G17_SHA512,
    kex::DH_G16_SHA512,
    kex::DH_G15_SHA512,
    kex::DH_G14_SHA256,
    kex::DH_G14_SHA1,
    kex::DH_GEX_SHA1,
    kex::EXTENSION_SUPPORT_AS_CLIENT,
    kex::EXTENSION_OPENSSH_STRICT_KEX_AS_CLIENT,
];

const COMPAT_CIPHER_ORDER: &[cipher::Name] = &[
    cipher::AES_128_GCM,
    cipher::AES_256_GCM,
    cipher::CHACHA20_POLY1305,
    cipher::AES_256_CTR,
    cipher::AES_192_CTR,
    cipher::AES_128_CTR,
];

const COMPAT_MAC_ORDER: &[mac::Name] = &[
    mac::HMAC_SHA512_ETM,
    mac::HMAC_SHA256_ETM,
    mac::HMAC_SHA512,
    mac::HMAC_SHA256,
    mac::HMAC_SHA1_ETM,
    mac::HMAC_SHA1,
];

const COMPAT_COMPRESSION_ORDER: &[compression::Name] = &[
    compression::NONE,
    compression::ZLIB,
    compression::ZLIB_LEGACY,
];

fn compatible_preferred() -> Preferred {
    Preferred {
        kex: Cow::Borrowed(COMPAT_KEX_ORDER),
        host_key_certificates: Cow::Borrowed(&[]),
        key: Preferred::DEFAULT.key,
        cipher: Cow::Borrowed(COMPAT_CIPHER_ORDER),
        mac: Cow::Borrowed(COMPAT_MAC_ORDER),
        compression: Cow::Borrowed(COMPAT_COMPRESSION_ORDER),
    }
}

/// OpenSSH RFC 4594 IPQoS defaults:
/// - AF21 (`0x48`) prioritizes interactive terminal keystrokes & control frames in Wi-Fi WMM / routers.
/// - CS1 (`0x20`) yields immediately to interactive traffic while still saturating idle 1 Gbps links.
const IP_QOS_INTERACTIVE: u32 = 0x48;
const IP_QOS_BULK: u32 = 0x20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SshTransportProfile {
    /// Interactive terminal, logs, file browsing, and low-latency port forwarding.
    Interactive,
    /// Dedicated high-throughput bulk file transfer transport (isolated from terminals).
    BulkTransfer { rtt_ms: u64, is_multihop: bool },
}

impl SshTransportProfile {
    pub fn bulk_for_link(rtt_ms: u64, is_multihop: bool) -> Self {
        Self::BulkTransfer {
            rtt_ms,
            is_multihop,
        }
    }

    fn dscp_tos(self) -> u32 {
        match self {
            Self::Interactive => IP_QOS_INTERACTIVE,
            Self::BulkTransfer { .. } => IP_QOS_BULK,
        }
    }

    fn bulk_window_size(rtt_ms: u64, is_multihop: bool) -> u32 {
        if is_multihop || rtt_ms > 20 {
            // Wi-Fi / VPN / multi-hop: 1.5 MB saturates >200 Mbps without multi-hundred-ms bufferbloat.
            1_536 * 1024
        } else if rtt_ms > 5 {
            // Fast Wi-Fi / routed LAN: 2 MB keeps throughput high while preventing router queue bloat.
            2 * 1024 * 1024
        } else {
            // Direct wired 1 Gbps LAN (BDP <= 625 KB at 5ms): 4 MB saturates gigabit with half the bloat of 8 MB.
            4 * 1024 * 1024
        }
    }
}

async fn connect_tcp_with_qos(
    host: &str,
    port: u16,
    profile: SshTransportProfile,
) -> std::io::Result<tokio::net::TcpStream> {
    let stream = tokio::net::TcpStream::connect((host, port)).await?;
    let _ = stream.set_nodelay(true);
    let sock = socket2::SockRef::from(&stream);
    let keepalive = socket2::TcpKeepalive::new()
        .with_time(Duration::from_secs(15))
        .with_interval(Duration::from_secs(5));
    let _ = sock.set_tcp_keepalive(&keepalive);

    let tos = profile.dscp_tos();
    match stream.peer_addr() {
        Ok(std::net::SocketAddr::V4(_)) => {
            let _ = sock.set_tos_v4(tos);
        }
        #[cfg(not(target_os = "windows"))]
        Ok(std::net::SocketAddr::V6(_)) => {
            let _ = sock.set_tclass_v6(tos);
        }
        _ => {}
    }
    Ok(stream)
}

fn build_client_config(keepalive_secs: u64, profile: SshTransportProfile) -> Arc<Config> {
    // Critical: disable Nagle's algorithm so interactive keystrokes, SFTP requests, and
    // nested multi-hop SSH packets never stall 40–200ms waiting for TCP Delayed ACK.
    let mut config = Config {
        nodelay: true,
        preferred: compatible_preferred(),
        inactivity_timeout: None,
        maximum_packet_size: 32_768,
        ..Config::default()
    };

    match profile {
        SshTransportProfile::Interactive => {
            config.window_size = 4 * 1024 * 1024;
            config.channel_buffer_size = 128;
            // Honor user keepalive preference down to 2s and fail fast after 2 missed probes
            // (russh disconnects on strict `>` so keepalive_max=1 -> 2 * interval, e.g. 10s at default 5s
            // instead of 25s, while still tolerating a single 5s Wi-Fi blip).
            config.keepalive_interval = Some(Duration::from_secs(keepalive_secs.max(2)));
            config.keepalive_max = 1;
        }
        SshTransportProfile::BulkTransfer {
            rtt_ms,
            is_multihop,
        } => {
            config.window_size = SshTransportProfile::bulk_window_size(rtt_ms, is_multihop);
            config.channel_buffer_size = 256;
            // Long 100 GB transfers on busy embedded boards need generous keepalive tolerance
            // (up to ~50s) so transient disk flush / CPU spikes never drop an hour-long transfer.
            config.keepalive_interval = Some(Duration::from_secs(keepalive_secs.max(10)));
            config.keepalive_max = 4;
        }
    }

    Arc::new(config)
}

#[derive(Debug, Clone)]
pub struct SshHopSpec {
    pub device_id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    pub password: Option<String>,
    pub key_path: String,
    pub passphrase: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ExecOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone)]
pub struct ExecRawOutput {
    pub exit_code: i32,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

type OnDisconnectSlot = Arc<Mutex<Option<Box<dyn FnOnce(String) + Send>>>>;

struct ClientHandler {
    hop_name: String,
    closed: Arc<AtomicBool>,
    on_disconnect: OnDisconnectSlot,
    auth_banner: Option<Arc<std::sync::Mutex<String>>>,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn auth_banner(
        &mut self,
        banner: &str,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if let Some(slot) = &self.auth_banner {
            if !banner.is_empty() {
                if let Ok(mut buf) = slot.lock() {
                    buf.push_str(banner);
                }
            }
        }
        Ok(())
    }

    async fn check_server_key(
        &mut self,
        _server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // Edge devices frequently re-image/change host keys on lab LANs; accept automatically.
        Ok(true)
    }

    async fn disconnected(
        &mut self,
        reason: DisconnectReason<Self::Error>,
    ) -> Result<(), Self::Error> {
        self.closed.store(true, Ordering::SeqCst);
        let msg = match &reason {
            DisconnectReason::ReceivedDisconnect(info) => {
                if info.message.is_empty() {
                    format!("远端主机「{}」关闭了连接", self.hop_name)
                } else {
                    format!("远端「{}」断开: {}", self.hop_name, info.message)
                }
            }
            DisconnectReason::Error(err) => format!("连接中断 ({}): {err}", self.hop_name),
        };
        if let Some(cb) = self.on_disconnect.lock().await.take() {
            cb(msg);
        }
        match reason {
            DisconnectReason::ReceivedDisconnect(_) => Ok(()),
            DisconnectReason::Error(e) => Err(e),
        }
    }
}

struct OverflowChain {
    target_handle: Handle<ClientHandler>,
    jump_handles: Vec<Handle<ClientHandler>>,
    full_until: Option<Instant>,
}

impl OverflowChain {
    fn is_closed(&self) -> bool {
        self.target_handle.is_closed() || self.jump_handles.iter().any(Handle::is_closed)
    }

    async fn disconnect(&self) {
        let _ = self
            .target_handle
            .disconnect(Disconnect::ByApplication, "closed by edge-tools", "en")
            .await;
        for jh in self.jump_handles.iter().rev() {
            let _ = jh
                .disconnect(Disconnect::ByApplication, "closed by edge-tools", "en")
                .await;
        }
    }
}

/// An opened interactive remote PTY shell session.
///
/// Holds an optional dedicated target SSH handle opened specifically for this terminal
/// so OpenSSH `sshd` executes a fresh PAM login session (`pam_motd`, `/etc/update-motd.d/*`,
/// `PrintLastLog`, `Banner`) instead of having its `loginmsg` buffer already cleared by prior
/// SFTP or `exec` channels on the shared multiplexed transport.
pub struct SshPtySession {
    pub channel: Channel<client::Msg>,
    dedicated_handle: Option<Handle<ClientHandler>>,
    dedicated_closed: Option<Arc<AtomicBool>>,
    pub auth_banner: Option<String>,
}

impl SshPtySession {
    pub fn is_transport_closed(&self, primary: &SshConnection) -> bool {
        primary.is_closed()
            || self
                .dedicated_closed
                .as_ref()
                .is_some_and(|c| c.load(Ordering::SeqCst))
            || self
                .dedicated_handle
                .as_ref()
                .is_some_and(Handle::is_closed)
    }

    pub async fn disconnect_dedicated(&self) {
        if let Some(handle) = &self.dedicated_handle {
            let _ = tokio::time::timeout(
                Duration::from_millis(500),
                handle.disconnect(Disconnect::ByApplication, "terminal closed", "en"),
            )
            .await;
        }
    }
}

/// Live multiplexed SSH transport for one device connection epoch.
/// - Holds intermediate jump-host handles alive and tears them down cleanly on disconnect.
/// - Automatically allocates overflow SSH transports if the server's `MaxSessions` limit
///   (default 10 on OpenSSH) is reached when opening many terminal tabs.
pub struct SshConnection {
    target_handle: Handle<ClientHandler>,
    jump_handles: Vec<Handle<ClientHandler>>,
    overflow_chains: Mutex<Vec<OverflowChain>>,
    primary_full_until: Mutex<Option<Instant>>,
    hops: Vec<SshHopSpec>,
    keepalive_secs: u64,
    profile: SshTransportProfile,
    sftp: Mutex<Option<Arc<SftpSession>>>,
    closed: Arc<AtomicBool>,
    close_notify: Arc<Notify>,
    latency_ms: AtomicU64,
    pub route_label: String,
}

impl SshConnection {
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
            || self.target_handle.is_closed()
            || self.jump_handles.iter().any(Handle::is_closed)
    }

    /// Resolves as soon as this primary SSH connection is marked closed/disconnected.
    pub async fn wait_closed(&self) {
        loop {
            let notified = self.close_notify.notified();
            if self.is_closed() {
                return;
            }
            notified.await;
            if self.is_closed() {
                return;
            }
        }
    }

    pub fn latency_ms(&self) -> u64 {
        self.latency_ms.load(Ordering::Relaxed)
    }

    pub fn set_latency_ms(&self, rtt_ms: u64) {
        self.latency_ms.store(rtt_ms, Ordering::Relaxed);
    }

    pub fn hop_count(&self) -> usize {
        self.hops.len()
    }

    pub fn is_multihop(&self) -> bool {
        self.hops.len() > 1
    }

    /// Measure true end-to-end SSH round-trip latency over the established transport
    /// using an SSH global keepalive request (`keepalive@openssh.com`, want_reply=true).
    /// Excludes one-off TCP/KEX/PAM auth handshake costs and works identically across jump chains.
    pub async fn probe_rtt(&self, timeout: Duration) -> Option<u64> {
        if self.is_closed() {
            return None;
        }
        let started = Instant::now();
        let res = tokio::time::timeout(timeout, self.target_handle.send_ping()).await;
        // Guard against russh returning Ok(()) when the underlying session disconnects mid-ping.
        if !matches!(res, Ok(Ok(()))) || self.is_closed() {
            return None;
        }
        let rtt_ms = (started.elapsed().as_millis() as u64).max(1);
        self.latency_ms.store(rtt_ms, Ordering::Relaxed);
        Some(rtt_ms)
    }

    /// Open a session channel, transparently overflowing to a secondary SSH connection
    /// if the primary transport hits OpenSSH `MaxSessions` (`ConnectFailed` / `AdministrativelyProhibited` / `ResourceShortage`).
    async fn open_session_channel(&self, purpose: &str) -> AppResult<Channel<client::Msg>> {
        if self.is_closed() {
            return Err(AppError::Offline("SSH 连接已断开".into()));
        }

        const FULL_COOLDOWN: Duration = Duration::from_secs(5);
        let primary_recently_full = {
            let guard = self.primary_full_until.lock().await;
            guard.is_some_and(|until| Instant::now() < until)
        };
        if primary_recently_full {
            return self.open_session_on_overflow(purpose).await;
        }

        let primary_res = tokio::time::timeout(
            CHANNEL_OPEN_TIMEOUT,
            self.target_handle.channel_open_session(),
        )
        .await
        .map_err(|_| AppError::Timeout(format!("打开{purpose}通道超时")))?;

        match primary_res {
            Ok(ch) => Ok(ch),
            Err(err) if is_session_limit_error(&err) => {
                *self.primary_full_until.lock().await = Some(Instant::now() + FULL_COOLDOWN);
                self.open_session_on_overflow(purpose).await
            }
            Err(err) => Err(AppError::Connection(format!("打开{purpose}通道失败: {err}"))),
        }
    }

    async fn open_session_on_overflow(&self, purpose: &str) -> AppResult<Channel<client::Msg>> {
        const FULL_COOLDOWN: Duration = Duration::from_secs(5);
        let mut guard = self.overflow_chains.lock().await;
        // Prune dead overflow chains first
        guard.retain(|c| !c.is_closed());

        let now = Instant::now();
        for chain in guard.iter_mut() {
            if chain.full_until.is_some_and(|until| now < until) {
                continue;
            }
            match tokio::time::timeout(
                CHANNEL_OPEN_TIMEOUT,
                chain.target_handle.channel_open_session(),
            )
            .await
            {
                Ok(Ok(ch)) => {
                    chain.full_until = None;
                    return Ok(ch);
                }
                Ok(Err(err)) if is_session_limit_error(&err) => {
                    chain.full_until = Some(Instant::now() + FULL_COOLDOWN);
                }
                _ => {}
            }
        }

        if self.is_closed() {
            return Err(AppError::Offline("SSH 连接已断开".into()));
        }
        if guard.len() >= 6 {
            return Err(AppError::Connection(format!(
                "打开{purpose}通道失败: 单台设备扩展 SSH 连接已达上限，请先关闭部分闲置终端"
            )));
        }

        // Open a fresh overflow chain using the exact same hop specs
        let cancel = CancellationToken::new();
        let (target_handle, jump_handles) = connect_raw_chain(
            &self.hops,
            self.keepalive_secs,
            self.profile,
            cancel,
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(None)),
        )
        .await?;

        let ch = tokio::time::timeout(CHANNEL_OPEN_TIMEOUT, target_handle.channel_open_session())
            .await
            .map_err(|_| AppError::Timeout(format!("扩展连接打开{purpose}通道超时")))?
            .map_err(|e| AppError::Connection(format!("扩展连接打开{purpose}通道失败: {e}")))?;

        guard.push(OverflowChain {
            target_handle,
            jump_handles,
            full_until: None,
        });
        Ok(ch)
    }

    /// Lazily open and reuse a single multiplexed SFTP subsystem on this SSH transport.
    pub async fn sftp(&self) -> AppResult<Arc<SftpSession>> {
        if self.is_closed() {
            return Err(AppError::Offline("SSH 连接已断开".into()));
        }
        let mut guard = self.sftp.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(Arc::clone(existing));
        }

        let channel = self.open_session_channel("SFTP").await?;

        tokio::time::timeout(CHANNEL_OPEN_TIMEOUT, channel.request_subsystem(true, "sftp"))
            .await
            .map_err(|_| AppError::Timeout("启动 SFTP 子系统超时".into()))?
            .map_err(|e| AppError::Connection(format!("启动 SFTP 子系统失败: {e}")))?;

        // Bound SFTP pipelining so `russh-sftp` 4.0.0 does not fire 16 × 255 KiB (4.08 MiB)
        // read-ahead packets simultaneously under its default 10s packet timeout on WAN/multi-hop links.
        let sftp_cfg = russh_sftp::client::Config {
            max_packet_len: 64 * 1024,
            max_concurrent_reads: 4,
            max_concurrent_writes: 8,
            max_write_packet_len: 32 * 1024,
            request_timeout_secs: 30,
        };
        let session = tokio::time::timeout(
            Duration::from_secs(15),
            SftpSession::new_with_config(channel.into_stream(), sftp_cfg),
        )
        .await
        .map_err(|_| AppError::Timeout("初始化 SFTP 会话超时".into()))?
        .map_err(|e| AppError::Connection(format!("初始化 SFTP 失败: {e}")))?;

        let arc = Arc::new(session);
        *guard = Some(Arc::clone(&arc));
        Ok(arc)
    }

    pub async fn reset_sftp(&self) {
        let mut guard = self.sftp.lock().await;
        *guard = None;
    }

    /// Reset the cached SFTP session if the given error looks like a broken/closed SFTP channel
    /// while the underlying SSH transport is still open, allowing the next call to self-heal cleanly.
    pub async fn maybe_reset_sftp_on_error(&self, err: &AppError) {
        if self.is_closed() {
            self.reset_sftp().await;
            return;
        }
        let lower = err.to_string().to_ascii_lowercase();
        if lower.contains("closed")
            || lower.contains("eof")
            || lower.contains("timeout")
            || lower.contains("broken pipe")
            || lower.contains("channel")
            || lower.contains("sftp")
            || lower.contains("disconnected")
        {
            self.reset_sftp().await;
        }
    }

    /// Run a short command on a new multiplexed SSH exec channel.
    pub async fn exec(&self, command: &str, timeout: Duration) -> AppResult<ExecOutput> {
        let raw = self
            .exec_with_stdin(command, None, usize::MAX, usize::MAX, timeout)
            .await?;
        Ok(ExecOutput {
            exit_code: raw.exit_code,
            stdout: String::from_utf8_lossy(&raw.stdout).into_owned(),
            stderr: raw.stderr,
        })
    }

    /// Run a command on a multiplexed SSH exec channel with optional stdin payload (e.g. `sudo -S`),
    /// returning raw stdout bytes, bounded stderr text, and the accurate exit status.
    ///
    /// Per RFC 4254 / OpenSSH `sshd`, `ChannelMsg::Eof` is normally emitted *before*
    /// `ChannelMsg::ExitStatus` and `ChannelMsg::Close`. We must NOT break on `Eof`,
    /// otherwise failed commands would silently report `exit_code == 0`.
    pub async fn exec_with_stdin(
        &self,
        command: &str,
        stdin_bytes: Option<&[u8]>,
        max_stdout: usize,
        max_stderr: usize,
        timeout: Duration,
    ) -> AppResult<ExecRawOutput> {
        if self.is_closed() {
            return Err(AppError::Offline("SSH 连接已断开".into()));
        }
        let fut = async {
            let mut channel = self.open_session_channel("命令").await?;
            channel
                .exec(true, command.as_bytes())
                .await
                .map_err(|e| AppError::Connection(format!("执行命令失败: {e}")))?;

            if let Some(bytes) = stdin_bytes {
                if !bytes.is_empty() {
                    let _ = channel.data(bytes).await;
                }
            }
            let _ = channel.eof().await;

            let mut stdout = Vec::new();
            let mut stderr = Vec::new();
            let mut exit_code: i32 = 0;
            let mut saw_exit_status = false;

            loop {
                let msg = if saw_exit_status {
                    // Once exit-status arrives, OpenSSH sends ChannelMsg::Close immediately after.
                    // Bound the wait so non-standard servers waiting on client Close never hang.
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(500)) => break,
                        m = channel.wait() => m,
                    }
                } else {
                    channel.wait().await
                };
                let Some(msg) = msg else {
                    break;
                };
                match msg {
                    ChannelMsg::Data { data } => {
                        if stdout.len() < max_stdout {
                            let take = (max_stdout - stdout.len()).min(data.len());
                            stdout.extend_from_slice(&data[..take]);
                        }
                    }
                    ChannelMsg::ExtendedData { data, ext: 1 } => {
                        if stderr.len() < max_stderr {
                            let take = (max_stderr - stderr.len()).min(data.len());
                            stderr.extend_from_slice(&data[..take]);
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
            let _ = channel.close().await;

            Ok::<ExecRawOutput, AppError>(ExecRawOutput {
                exit_code,
                stdout,
                stderr: String::from_utf8_lossy(&stderr).into_owned(),
            })
        };

        tokio::time::timeout(timeout, fut)
            .await
            .map_err(|_| AppError::Timeout(format!("远端命令执行超时 ({}s)", timeout.as_secs())))?
    }

    /// Open a streaming command channel (used for tar streams or stdin-fed sudo writes).
    pub async fn open_exec_channel(&self, command: &str) -> AppResult<Channel<client::Msg>> {
        let channel = self.open_session_channel("流").await?;
        tokio::time::timeout(CHANNEL_OPEN_TIMEOUT, channel.exec(true, command.as_bytes()))
            .await
            .map_err(|_| AppError::Timeout("启动远端进程超时".into()))?
            .map_err(|e| AppError::Connection(format!("启动远端进程失败: {e}")))?;
        Ok(channel)
    }

    /// Open a dedicated fresh SSH session to the target hop (reusing established jump handles
    /// when multi-hop) so OpenSSH `sshd` executes a fresh PAM login session and delivers MOTD
    /// (`/etc/update-motd.d/*`, `/etc/motd`), `Last login`, and `SSH_MSG_USERAUTH_BANNER`.
    async fn open_dedicated_pty_channel(
        &self,
    ) -> AppResult<(
        Channel<client::Msg>,
        Handle<ClientHandler>,
        Arc<AtomicBool>,
        Option<String>,
    )> {
        if self.is_closed() {
            return Err(AppError::Offline("SSH 连接已断开".into()));
        }
        let target = self
            .hops
            .last()
            .ok_or_else(|| AppError::Internal("连接链路为空".into()))?;
        let is_multihop = self.hops.len() > 1;

        let config = build_client_config(self.keepalive_secs, SshTransportProfile::Interactive);
        let dedicated_closed = Arc::new(AtomicBool::new(false));
        let banner_slot = Arc::new(std::sync::Mutex::new(String::new()));
        let handler = ClientHandler {
            hop_name: target.name.clone(),
            closed: Arc::clone(&dedicated_closed),
            on_disconnect: Arc::new(Mutex::new(None)),
            auth_banner: Some(Arc::clone(&banner_slot)),
        };

        let mut handle = if !is_multihop {
            let connect_fut = async {
                let tcp = connect_tcp_with_qos(
                    target.host.as_str(),
                    target.port,
                    SshTransportProfile::Interactive,
                )
                .await
                .map_err(russh::Error::from)?;
                client::connect_stream(config, tcp, handler).await
            };
            let res = tokio::select! {
                _ = self.wait_closed() => {
                    return Err(AppError::Offline("SSH 连接已断开".into()));
                }
                r = tokio::time::timeout(PTY_DEDICATED_HANDSHAKE_TIMEOUT, connect_fut) => r,
            };
            match res {
                Ok(Ok(h)) => h,
                Ok(Err(e)) => return Err(AppError::Connection(format_connect_error(target, &e))),
                Err(_) => {
                    return Err(AppError::Timeout(format!(
                        "建立终端连接「{}」({}:{}) 超时",
                        target.name, target.host, target.port
                    )));
                }
            }
        } else {
            let prev = self
                .jump_handles
                .last()
                .ok_or_else(|| AppError::Internal("跳板机会话丢失".into()))?;
            let prev_name = self
                .hops
                .get(self.hops.len() - 2)
                .map(|h| h.name.as_str())
                .unwrap_or("跳板机");
            let tunnel_fut = prev.channel_open_direct_tcpip(
                target.host.as_str(),
                u32::from(target.port),
                "127.0.0.1",
                0,
            );
            let tunnel_ch = match tokio::select! {
                _ = self.wait_closed() => {
                    return Err(AppError::Offline("SSH 连接已断开".into()));
                }
                r = tokio::time::timeout(PTY_DEDICATED_HANDSHAKE_TIMEOUT, tunnel_fut) => r,
            } {
                Ok(Ok(ch)) => ch,
                Ok(Err(e)) => {
                    return Err(AppError::Connection(format_direct_tcpip_error(
                        prev_name, target, &e,
                    )));
                }
                Err(_) => {
                    return Err(AppError::Timeout(format!(
                        "经「{}」建立终端转发至「{}」超时",
                        prev_name, target.name
                    )));
                }
            };

            let stream_fut = client::connect_stream(config, tunnel_ch.into_stream(), handler);
            match tokio::select! {
                _ = self.wait_closed() => {
                    return Err(AppError::Offline("SSH 连接已断开".into()));
                }
                r = tokio::time::timeout(PTY_DEDICATED_HANDSHAKE_TIMEOUT, stream_fut) => r,
            } {
                Ok(Ok(h)) => h,
                Ok(Err(e)) => {
                    return Err(AppError::Connection(format!(
                        "经「{}」与「{}」终端 SSH 握手失败: {e}",
                        prev_name, target.name
                    )));
                }
                Err(_) => {
                    return Err(AppError::Timeout(format!(
                        "经「{}」与「{}」终端 SSH 握手超时",
                        prev_name, target.name
                    )));
                }
            }
        };

        let auth_res = tokio::select! {
            _ = self.wait_closed() => {
                let _ = tokio::time::timeout(
                    Duration::from_millis(300),
                    handle.disconnect(Disconnect::ByApplication, "primary closed", "en"),
                ).await;
                return Err(AppError::Offline("SSH 连接已断开".into()));
            }
            r = tokio::time::timeout(
                PTY_DEDICATED_AUTH_TIMEOUT,
                authenticate_hop(&mut handle, target, is_multihop),
            ) => r,
        };
        match auth_res {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                let _ = tokio::time::timeout(
                    Duration::from_millis(300),
                    handle.disconnect(Disconnect::ByApplication, "auth failed", "en"),
                )
                .await;
                return Err(err);
            }
            Err(_) => {
                let _ = tokio::time::timeout(
                    Duration::from_millis(300),
                    handle.disconnect(Disconnect::ByApplication, "auth timeout", "en"),
                )
                .await;
                return Err(AppError::Timeout(format!("「{}」终端认证超时", target.name)));
            }
        }

        let ch_res = tokio::time::timeout(CHANNEL_OPEN_TIMEOUT, handle.channel_open_session())
            .await
            .map_err(|_| AppError::Timeout("打开终端通道超时".into()))
            .and_then(|r| r.map_err(|e| AppError::Connection(format!("打开终端通道失败: {e}"))));

        let channel = match ch_res {
            Ok(ch) => ch,
            Err(err) => {
                let _ = tokio::time::timeout(
                    Duration::from_millis(300),
                    handle.disconnect(Disconnect::ByApplication, "channel open failed", "en"),
                )
                .await;
                return Err(err);
            }
        };

        let auth_banner = banner_slot
            .lock()
            .ok()
            .map(|s| s.clone())
            .filter(|s| !s.is_empty());

        Ok((channel, handle, dedicated_closed, auth_banner))
    }

    /// Open an interactive PTY shell session.
    ///
    /// Prefers a dedicated target SSH connection (reusing jump handles when multi-hop) so
    /// OpenSSH `sshd` executes a fresh PAM login session and delivers MOTD / `Last login` /
    /// `SSH_MSG_USERAUTH_BANNER` instead of being suppressed by prior SFTP/exec channels.
    /// Transparently falls back to the multiplexed transport if a dedicated connection cannot
    /// be established while the primary transport is still healthy.
    pub async fn open_pty(&self, cols: u32, rows: u32) -> AppResult<SshPtySession> {
        self.open_pty_with_hint(cols, rows, false).await
    }

    /// Open an interactive PTY shell session.
    ///
    /// When `prefer_multiplex` is true (e.g. a heavy bulk transfer is currently active on the
    /// device), skips the fresh SSH+PAM handshake and opens immediately on the already-connected
    /// interactive transport so new terminals never stall behind remote transfer CPU load.
    pub async fn open_pty_with_hint(
        &self,
        cols: u32,
        rows: u32,
        prefer_multiplex: bool,
    ) -> AppResult<SshPtySession> {
        let (channel, dedicated_handle, dedicated_closed, auth_banner) = if prefer_multiplex {
            let ch = self.open_session_channel("终端").await?;
            (ch, None, None, None)
        } else {
            match self.open_dedicated_pty_channel().await {
                Ok((ch, handle, closed, banner)) => (ch, Some(handle), Some(closed), banner),
                Err(err) => {
                    if self.is_closed() {
                        return Err(AppError::Offline("SSH 连接已断开".into()));
                    }
                    tracing::debug!(
                        "dedicated PTY connection fell back to multiplexed transport: {err}"
                    );
                    let ch = self.open_session_channel("终端").await?;
                    (ch, None, None, None)
                }
            }
        };

        let modes: [(Pty, u32); 0] = [];
        let pty_res = tokio::time::timeout(
            CHANNEL_OPEN_TIMEOUT,
            channel.request_pty(true, "xterm-256color", cols.max(20), rows.max(5), 0, 0, &modes),
        )
        .await
        .map_err(|_| AppError::Timeout("请求 PTY 超时".into()))
        .and_then(|r| r.map_err(|e| AppError::Connection(format!("请求 PTY 失败: {e}"))));

        if let Err(err) = pty_res {
            if let Some(handle) = &dedicated_handle {
                let _ = tokio::time::timeout(
                    Duration::from_millis(300),
                    handle.disconnect(Disconnect::ByApplication, "pty request failed", "en"),
                )
                .await;
            }
            return Err(err);
        }

        let shell_res = tokio::time::timeout(CHANNEL_OPEN_TIMEOUT, channel.request_shell(true))
            .await
            .map_err(|_| AppError::Timeout("启动远端 Shell 超时".into()))
            .and_then(|r| r.map_err(|e| AppError::Connection(format!("启动远端 Shell 失败: {e}"))));

        if let Err(err) = shell_res {
            if let Some(handle) = &dedicated_handle {
                let _ = tokio::time::timeout(
                    Duration::from_millis(300),
                    handle.disconnect(Disconnect::ByApplication, "shell request failed", "en"),
                )
                .await;
            }
            return Err(err);
        }

        Ok(SshPtySession {
            channel,
            dedicated_handle,
            dedicated_closed,
            auth_banner,
        })
    }

    /// Open a direct-tcpip forwarding channel (used for Device Browser / MQTT local reverse tunnel).
    pub async fn open_direct_tcpip(
        &self,
        remote_host: &str,
        remote_port: u16,
    ) -> AppResult<Channel<client::Msg>> {
        if self.is_closed() {
            return Err(AppError::Offline("SSH 连接已断开".into()));
        }
        tokio::time::timeout(
            TCP_CONNECT_TIMEOUT,
            self.target_handle.channel_open_direct_tcpip(
                remote_host,
                u32::from(remote_port),
                "127.0.0.1",
                0,
            ),
        )
        .await
        .map_err(|_| AppError::Timeout("建立端口转发超时".into()))?
        .map_err(|e| AppError::Connection(format!("端口转发失败: {e}")))
    }

    pub async fn disconnect(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.close_notify.notify_waiters();

        // Tear down underlying SSH handles FIRST with a tight timeout so any in-flight blackholed
        // SFTP / overflow channel operations abort immediately instead of self-blocking `disconnect()`.
        let _ = tokio::time::timeout(
            Duration::from_millis(500),
            self.target_handle
                .disconnect(Disconnect::ByApplication, "closed by edge-tools", "en"),
        )
        .await;
        for jh in self.jump_handles.iter().rev() {
            let _ = tokio::time::timeout(
                Duration::from_millis(500),
                jh.disconnect(Disconnect::ByApplication, "closed by edge-tools", "en"),
            )
            .await;
        }

        let _ = tokio::time::timeout(Duration::from_millis(500), self.reset_sftp()).await;

        if let Ok(mut guard) =
            tokio::time::timeout(Duration::from_millis(500), self.overflow_chains.lock()).await
        {
            let overflow = std::mem::take(&mut *guard);
            drop(guard);
            for chain in overflow {
                let _ = tokio::time::timeout(Duration::from_millis(500), chain.disconnect()).await;
            }
        }
    }
}

/// OpenSSH `sshd` returns `SSH_OPEN_CONNECT_FAILED` (`ConnectFailed`, "no more sessions")
/// when a single TCP connection reaches `MaxSessions` (default 10), while other SSH servers
/// (Dropbear / custom proxies) return `AdministrativelyProhibited` or `ResourceShortage`.
fn is_session_limit_error(err: &russh::Error) -> bool {
    matches!(
        err,
        russh::Error::ChannelOpenFailure(
            ChannelOpenFailure::AdministrativelyProhibited
                | ChannelOpenFailure::ConnectFailed
                | ChannelOpenFailure::ResourceShortage
        )
    )
}

/// Resolve the full hop chain `[jump1, jump2, ..., target]` from storage.
/// Companion boards always resolve through `host_device_id` (falling back to `jump_device_id`).
pub fn resolve_hop_chain(storage: &Storage, device_id: &str) -> AppResult<(Vec<SshHopSpec>, String)> {
    let mut visited = HashSet::new();
    let mut reversed = Vec::new();
    let mut current_id = Some(device_id.to_string());

    while let Some(id) = current_id {
        if !visited.insert(id.clone()) {
            return Err(AppError::InvalidInput("跳板机链路存在循环引用".into()));
        }
        let dev = storage.get_device(&id)?;
        let password = storage.get_device_secret(&dev.id, "password")?;
        let passphrase = storage.get_device_secret(&dev.id, "passphrase")?;
        let next_jump = dev
            .host_device_id
            .clone()
            .or_else(|| dev.jump_device_id.clone());

        reversed.push(SshHopSpec {
            device_id: dev.id,
            name: dev.name,
            host: dev.host,
            port: dev.port,
            username: dev.username,
            auth_type: dev.auth_type,
            password,
            key_path: dev.key_path,
            passphrase,
        });
        current_id = next_jump;
    }

    reversed.reverse();
    let route_label = if reversed.len() > 1 {
        let hops: Vec<&str> = reversed[..reversed.len() - 1]
            .iter()
            .map(|h| h.name.as_str())
            .collect();
        format!("经 {}", hops.join(" → "))
    } else {
        "直连".to_string()
    };

    Ok((reversed, route_label))
}

/// Connect through a 1-hop or multi-hop SSH chain using the interactive profile.
pub async fn connect_ssh_chain(
    hops: &[SshHopSpec],
    route_label: String,
    keepalive_secs: u64,
    cancel: CancellationToken,
    on_disconnect: impl FnOnce(String) + Send + 'static,
) -> AppResult<Arc<SshConnection>> {
    connect_ssh_chain_with_profile(
        hops,
        route_label,
        keepalive_secs,
        SshTransportProfile::Interactive,
        cancel,
        on_disconnect,
    )
    .await
}

/// Connect through a 1-hop or multi-hop SSH chain with explicit transport profile, strict timeouts,
/// and non-blocking post-auth return (RTT is probed asynchronously by `DeviceRuntimeManager`).
pub async fn connect_ssh_chain_with_profile(
    hops: &[SshHopSpec],
    route_label: String,
    keepalive_secs: u64,
    profile: SshTransportProfile,
    cancel: CancellationToken,
    on_disconnect: impl FnOnce(String) + Send + 'static,
) -> AppResult<Arc<SshConnection>> {
    if hops.is_empty() {
        return Err(AppError::InvalidInput("连接链路为空".into()));
    }

    let target_closed = Arc::new(AtomicBool::new(false));
    let on_disc_slot: OnDisconnectSlot =
        Arc::new(Mutex::new(Some(Box::new(on_disconnect))));

    let (target_handle, jump_handles) = connect_raw_chain(
        hops,
        keepalive_secs,
        profile,
        cancel,
        Arc::clone(&target_closed),
        Arc::clone(&on_disc_slot),
    )
    .await?;

    Ok(Arc::new(SshConnection {
        target_handle,
        jump_handles,
        overflow_chains: Mutex::new(Vec::new()),
        primary_full_until: Mutex::new(None),
        hops: hops.to_vec(),
        keepalive_secs,
        profile,
        sftp: Mutex::new(None),
        closed: target_closed,
        close_notify: Arc::new(Notify::new()),
        latency_ms: AtomicU64::new(0),
        route_label,
    }))
}

async fn connect_raw_chain(
    hops: &[SshHopSpec],
    keepalive_secs: u64,
    profile: SshTransportProfile,
    cancel: CancellationToken,
    chain_closed: Arc<AtomicBool>,
    on_disc_slot: OnDisconnectSlot,
) -> AppResult<(Handle<ClientHandler>, Vec<Handle<ClientHandler>>)> {
    let mut jump_handles: Vec<Handle<ClientHandler>> = Vec::with_capacity(hops.len().saturating_sub(1));
    let last_idx = hops.len() - 1;
    let is_multihop = hops.len() > 1;

    for (idx, hop) in hops.iter().enumerate() {
        if cancel.is_cancelled() {
            disconnect_handles(&jump_handles).await;
            return Err(AppError::Cancelled("连接已取消".into()));
        }

        let is_target = idx == last_idx;
        let config = build_client_config(keepalive_secs, profile);

        // Attach shared closed flag & one-shot disconnect callback to EVERY hop in the chain
        // so an intermediate jump drop is detected immediately instead of hanging half-open.
        let handler = ClientHandler {
            hop_name: hop.name.clone(),
            closed: Arc::clone(&chain_closed),
            on_disconnect: Arc::clone(&on_disc_slot),
            auth_banner: None,
        };

        let mut handle = if idx == 0 {
            let connect_fut = async {
                let tcp = connect_tcp_with_qos(hop.host.as_str(), hop.port, profile)
                    .await
                    .map_err(russh::Error::from)?;
                client::connect_stream(config, tcp, handler).await
            };
            let res = tokio::select! {
                _ = cancel.cancelled() => {
                    disconnect_handles(&jump_handles).await;
                    return Err(AppError::Cancelled("连接已取消".into()));
                }
                r = tokio::time::timeout(SSH_HANDSHAKE_TIMEOUT, connect_fut) => r,
            };
            match res {
                Ok(Ok(h)) => h,
                Ok(Err(e)) => {
                    disconnect_handles(&jump_handles).await;
                    return Err(AppError::Connection(format_connect_error(hop, &e)));
                }
                Err(_) => {
                    disconnect_handles(&jump_handles).await;
                    return Err(AppError::Timeout(format!(
                        "连接「{}」({}:{}) 超时",
                        hop.name, hop.host, hop.port
                    )));
                }
            }
        } else {
            let prev = jump_handles
                .last()
                .ok_or_else(|| AppError::Internal("跳板机会话丢失".into()))?;
            let prev_name = hops[idx - 1].name.as_str();
            let tunnel_fut = prev.channel_open_direct_tcpip(
                hop.host.as_str(),
                u32::from(hop.port),
                "127.0.0.1",
                0,
            );
            let channel = match tokio::select! {
                _ = cancel.cancelled() => {
                    disconnect_handles(&jump_handles).await;
                    return Err(AppError::Cancelled("连接已取消".into()));
                }
                r = tokio::time::timeout(TCP_CONNECT_TIMEOUT, tunnel_fut) => r,
            } {
                Ok(Ok(ch)) => ch,
                Ok(Err(e)) => {
                    disconnect_handles(&jump_handles).await;
                    return Err(AppError::Connection(format_direct_tcpip_error(
                        prev_name, hop, &e,
                    )));
                }
                Err(_) => {
                    disconnect_handles(&jump_handles).await;
                    return Err(AppError::Timeout(format!(
                        "经「{}」连接「{}」({}:{}) 超时（请确认目标板卡在线且内网可达）",
                        prev_name, hop.name, hop.host, hop.port
                    )));
                }
            };

            let stream_fut = client::connect_stream(config, channel.into_stream(), handler);
            match tokio::select! {
                _ = cancel.cancelled() => {
                    disconnect_handles(&jump_handles).await;
                    return Err(AppError::Cancelled("连接已取消".into()));
                }
                r = tokio::time::timeout(SSH_HANDSHAKE_TIMEOUT, stream_fut) => r,
            } {
                Ok(Ok(h)) => h,
                Ok(Err(e)) => {
                    disconnect_handles(&jump_handles).await;
                    return Err(AppError::Connection(format!(
                        "经「{}」与「{}」({}:{}) SSH 握手失败: {e}",
                        prev_name, hop.name, hop.host, hop.port
                    )));
                }
                Err(_) => {
                    disconnect_handles(&jump_handles).await;
                    return Err(AppError::Timeout(format!(
                        "经「{}」与「{}」({}:{}) SSH 握手超时",
                        prev_name, hop.name, hop.host, hop.port
                    )));
                }
            }
        };

        // Authenticate this hop
        let auth_fut = authenticate_hop(&mut handle, hop, is_multihop && is_target);
        let auth_res = tokio::select! {
            _ = cancel.cancelled() => {
                let _ = handle.disconnect(Disconnect::ByApplication, "cancelled", "en").await;
                disconnect_handles(&jump_handles).await;
                return Err(AppError::Cancelled("认证已取消".into()));
            }
            r = tokio::time::timeout(SSH_AUTH_TIMEOUT, auth_fut) => r,
        };
        match auth_res {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                let _ = handle.disconnect(Disconnect::ByApplication, "auth failed", "en").await;
                disconnect_handles(&jump_handles).await;
                return Err(err);
            }
            Err(_) => {
                let _ = handle.disconnect(Disconnect::ByApplication, "auth timeout", "en").await;
                disconnect_handles(&jump_handles).await;
                return Err(AppError::Timeout(format!(
                    "「{}」({}:{}) 认证超时",
                    hop.name, hop.host, hop.port
                )));
            }
        }

        if is_target {
            return Ok((handle, jump_handles));
        } else {
            jump_handles.push(handle);
        }
    }

    disconnect_handles(&jump_handles).await;
    Err(AppError::Internal("未能建立目标 SSH 会话".into()))
}

async fn disconnect_handles(handles: &[Handle<ClientHandler>]) {
    for h in handles.iter().rev() {
        let _ = h
            .disconnect(Disconnect::ByApplication, "closed by edge-tools", "en")
            .await;
    }
}

fn format_connect_error(hop: &SshHopSpec, err: &russh::Error) -> String {
    match err {
        russh::Error::NoCommonAlgo { kind, .. } => format!(
            "与「{}」({}:{}) 协商 SSH 算法失败 ({kind:?})：{err}",
            hop.name, hop.host, hop.port
        ),
        _ => format!("无法连接「{}」({}:{}): {err}", hop.name, hop.host, hop.port),
    }
}

fn format_direct_tcpip_error(prev_name: &str, hop: &SshHopSpec, err: &russh::Error) -> String {
    match err {
        russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited) => format!(
            "跳板/宿主「{}」拒绝转发至 {}:{}（请检查其 /etc/ssh/sshd_config 是否开启 AllowTcpForwarding yes）",
            prev_name, hop.host, hop.port
        ),
        russh::Error::ChannelOpenFailure(ChannelOpenFailure::ConnectFailed) => format!(
            "经「{}」无法连接「{}」({}:{})（请检查目标板卡是否开机、网线/内网路由是否通畅、SSH 端口是否正确）",
            prev_name, hop.name, hop.host, hop.port
        ),
        _ => format!(
            "经「{}」转发至「{}」({}:{}) 失败: {err}",
            prev_name, hop.name, hop.host, hop.port
        ),
    }
}

async fn authenticate_hop(
    handle: &mut Handle<ClientHandler>,
    hop: &SshHopSpec,
    is_forwarded_target: bool,
) -> AppResult<()> {
    let user = if hop.username.trim().is_empty() {
        "root"
    } else {
        hop.username.trim()
    };

    match hop.auth_type.as_str() {
        "none" => {
            let res = handle
                .authenticate_none(user)
                .await
                .map_err(|e| AppError::Auth(format!("「{}」无密码认证失败: {e}", hop.name)))?;
            if res.success() {
                return Ok(());
            }
            // Fallback to default local SSH keys if server declines none
            if try_default_ssh_keys(handle, user).await? {
                return Ok(());
            }
            Err(AppError::Auth(format!("「{}」拒绝无密码登录", hop.name)))
        }
        "key" => {
            let key_path = resolve_key_path(&hop.key_path)?;
            let key = load_secret_key(&key_path, hop.passphrase.as_deref())
                .map_err(|e| AppError::Auth(format!("加载私钥 {} 失败: {e}", key_path.display())))?;
            if authenticate_with_key(handle, user, Arc::new(key)).await? {
                Ok(())
            } else {
                Err(AppError::Auth(format!(
                    "「{}」(用户 {user}) 拒绝提供的私钥 {}",
                    hop.name,
                    key_path.display()
                )))
            }
        }
        _ => {
            // Password auth (with multi-round keyboard-interactive fallback for PAM servers)
            let password = hop.password.as_deref().unwrap_or("");
            if !password.is_empty() {
                let res = handle
                    .authenticate_password(user, password)
                    .await
                    .map_err(|e| AppError::Auth(format!("「{}」密码认证错误: {e}", hop.name)))?;
                if res.success() {
                    return Ok(());
                }
                if try_keyboard_interactive(handle, user, password).await {
                    return Ok(());
                }
            } else if let Ok(res) = handle.authenticate_none(user).await {
                if res.success() {
                    return Ok(());
                }
            }

            // Fallback to default local keys (~/.ssh/id_ed25519, id_ecdsa, id_rsa)
            if try_default_ssh_keys(handle, user).await? {
                return Ok(());
            }

            if password.is_empty() && is_forwarded_target {
                Err(AppError::Auth(format!(
                    "「{}」(用户 {user}) 认证失败：未填写密码且本机 ~/.ssh 密钥未被接受（经宿主转发直连子板需填写子板 SSH 密码或将本机公钥部署到子板）",
                    hop.name
                )))
            } else {
                Err(AppError::Auth(format!(
                    "「{}」(用户 {user}) 认证失败，请检查用户名、密码或密钥",
                    hop.name
                )))
            }
        }
    }
}

/// Handle multi-round PAM `keyboard-interactive` authentication (including empty banner prompts).
async fn try_keyboard_interactive(
    handle: &mut Handle<ClientHandler>,
    user: &str,
    password: &str,
) -> bool {
    let Ok(mut resp) = handle.authenticate_keyboard_interactive_start(user, None).await else {
        return false;
    };

    for _ in 0..4 {
        match resp {
            client::KeyboardInteractiveAuthResponse::Success => return true,
            client::KeyboardInteractiveAuthResponse::Failure { .. } => return false,
            client::KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                let answers: Vec<String> = prompts
                    .iter()
                    .map(|_| password.to_string())
                    .collect();
                match handle.authenticate_keyboard_interactive_respond(answers).await {
                    Ok(next) => resp = next,
                    Err(_) => return false,
                }
            }
        }
    }
    false
}

/// Authenticate with a loaded private key:
/// - Skips `best_supported_rsa_hash()` completely for Ed25519 / ECDSA keys (saves up to 1s per hop
///   on embedded servers without RFC 8308 `EXT_INFO`).
/// - For RSA keys, tries server-advertised hash first, then falls back across SHA-256 / SHA-512 / SHA-1.
async fn authenticate_with_key(
    handle: &mut Handle<ClientHandler>,
    user: &str,
    key: Arc<PrivateKey>,
) -> AppResult<bool> {
    if !key.algorithm().is_rsa() {
        let res = handle
            .authenticate_publickey(user, PrivateKeyWithHashAlg::new(key, None))
            .await
            .map_err(|e| AppError::Auth(format!("密钥认证失败: {e}")))?;
        return Ok(res.success());
    }

    let preferred_hash = handle
        .best_supported_rsa_hash()
        .await
        .ok()
        .flatten()
        .flatten();

    let mut candidates: Vec<Option<HashAlg>> = Vec::with_capacity(3);
    candidates.push(preferred_hash);
    for fallback in [Some(HashAlg::Sha512), Some(HashAlg::Sha256), None] {
        if !candidates.contains(&fallback) {
            candidates.push(fallback);
        }
    }

    for hash_alg in candidates {
        match handle
            .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::clone(&key), hash_alg))
            .await
        {
            Ok(res) if res.success() => return Ok(true),
            Ok(_) => continue,
            Err(_) => return Ok(false),
        }
    }
    Ok(false)
}

async fn try_default_ssh_keys(handle: &mut Handle<ClientHandler>, user: &str) -> AppResult<bool> {
    let Some(home) = dirs::home_dir() else {
        return Ok(false);
    };
    let mut cached_rsa_hash: Option<Option<HashAlg>> = None;
    for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
        let path = home.join(".ssh").join(name);
        if !path.exists() {
            continue;
        }
        let Ok(key) = load_secret_key(&path, None) else {
            continue;
        };
        let key = Arc::new(key);
        if !key.algorithm().is_rsa() {
            if let Ok(res) = handle
                .authenticate_publickey(user, PrivateKeyWithHashAlg::new(key, None))
                .await
            {
                if res.success() {
                    return Ok(true);
                }
            }
            continue;
        }
        let hash_alg = match cached_rsa_hash {
            Some(h) => h,
            None => {
                let h = handle
                    .best_supported_rsa_hash()
                    .await
                    .ok()
                    .flatten()
                    .flatten();
                cached_rsa_hash = Some(h);
                h
            }
        };
        for alg in [hash_alg, Some(HashAlg::Sha256), None] {
            if let Ok(res) = handle
                .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::clone(&key), alg))
                .await
            {
                if res.success() {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

fn resolve_key_path(raw: &str) -> AppResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        if let Some(home) = dirs::home_dir() {
            for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
                let p = home.join(".ssh").join(name);
                if p.exists() {
                    return Ok(p);
                }
            }
        }
        return Err(AppError::Auth("未指定私钥路径且未找到默认 ~/.ssh 密钥".into()));
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return Ok(home.join(rest));
        }
    }
    Ok(PathBuf::from(trimmed))
}

pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

pub fn expand_remote_tilde(path: &str) -> String {
    if path == "~" {
        "$HOME".into()
    } else if let Some(rest) = path.strip_prefix("~/") {
        format!("$HOME/{}", rest)
    } else {
        path.to_string()
    }
}

pub fn is_local_device(dev: &DeviceRecord) -> bool {
    dev.kind == "local"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_config_enables_nodelay_and_compatible_algorithms() {
        let interactive = build_client_config(5, SshTransportProfile::Interactive);
        assert!(interactive.nodelay);
        assert_eq!(interactive.window_size, 4 * 1024 * 1024);
        assert_eq!(interactive.keepalive_max, 1);
        assert_eq!(interactive.keepalive_interval, Some(Duration::from_secs(5)));
        let fast = build_client_config(3, SshTransportProfile::Interactive);
        assert_eq!(fast.keepalive_interval, Some(Duration::from_secs(3)));
        assert!(interactive.preferred.kex.contains(&kex::ECDH_SHA2_NISTP256));
        assert!(interactive.preferred.kex.contains(&kex::DH_G14_SHA1));
        assert!(interactive.preferred.mac.contains(&mac::HMAC_SHA1));
        assert_eq!(interactive.preferred.cipher[0], cipher::AES_128_GCM);

        let bulk_lan = build_client_config(5, SshTransportProfile::bulk_for_link(2, false));
        assert!(bulk_lan.nodelay);
        assert_eq!(bulk_lan.window_size, 4 * 1024 * 1024);
        assert_eq!(bulk_lan.channel_buffer_size, 256);
        assert_eq!(bulk_lan.keepalive_interval, Some(Duration::from_secs(10)));
        assert_eq!(bulk_lan.keepalive_max, 4);

        let bulk_wifi = build_client_config(5, SshTransportProfile::bulk_for_link(12, false));
        assert_eq!(bulk_wifi.window_size, 2 * 1024 * 1024);

        let bulk_multihop = build_client_config(5, SshTransportProfile::bulk_for_link(3, true));
        assert_eq!(bulk_multihop.window_size, 1_536 * 1024);
    }

    #[test]
    fn session_limit_detection_matches_openssh_max_sessions_errors() {
        assert!(is_session_limit_error(&russh::Error::ChannelOpenFailure(
            ChannelOpenFailure::AdministrativelyProhibited
        )));
        assert!(is_session_limit_error(&russh::Error::ChannelOpenFailure(
            ChannelOpenFailure::ConnectFailed
        )));
        assert!(is_session_limit_error(&russh::Error::ChannelOpenFailure(
            ChannelOpenFailure::ResourceShortage
        )));
        assert!(!is_session_limit_error(&russh::Error::ChannelOpenFailure(
            ChannelOpenFailure::UnknownChannelType
        )));
    }

    #[test]
    fn direct_tcpip_error_gives_actionable_chinese_diagnostics() {
        let hop = SshHopSpec {
            device_id: "u1".into(),
            name: "B2 · Unitree".into(),
            host: "192.168.123.18".into(),
            port: 22,
            username: "unitree".into(),
            auth_type: "password".into(),
            password: None,
            key_path: String::new(),
            passphrase: None,
        };
        let msg_prohibited = format_direct_tcpip_error(
            "ERC",
            &hop,
            &russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited),
        );
        assert!(msg_prohibited.contains("AllowTcpForwarding"));

        let msg_refused = format_direct_tcpip_error(
            "ERC",
            &hop,
            &russh::Error::ChannelOpenFailure(ChannelOpenFailure::ConnectFailed),
        );
        assert!(msg_refused.contains("192.168.123.18:22"));
    }
}
