use super::cache::PreviewCache;
use crate::error::AppError;
use crate::files::service::FileEndpoint;
use crate::runtime::{DeviceRuntimeManager, DeviceTransport};
use crate::ssh::{shell_quote, SshConnection};
use russh::ChannelMsg;
use russh_sftp::protocol::OpenFlags;
use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

/// Maximum full-file size eligible for automatic write-through into the local LRU cache.
const MAX_CACHEABLE_BYTES: u64 = 32 * 1024 * 1024;
/// Remote byte ranges larger than this threshold stream over a dedicated SSH exec channel
/// (full SSH window pipelining, zero SFTP contention) instead of single-handle SFTP reads.
const REMOTE_EXEC_STREAM_THRESHOLD: u64 = 256 * 1024;
const STREAM_BUF_SIZE: usize = 64 * 1024;
const MAX_CONCURRENT_STREAMS: usize = 8;
const MAX_ACTIVE_SESSIONS: usize = 24;
const SOCKET_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const CHANNEL_CLOSE_TIMEOUT: Duration = Duration::from_millis(800);
const REMOTE_FIRST_CHUNK_TIMEOUT: Duration = Duration::from_secs(15);
const REMOTE_IDLE_CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
const SYNC_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub struct PreviewSessionEntry {
    pub endpoint: FileEndpoint,
    pub endpoint_key: String,
    pub resolved_path: String,
    pub file_name: String,
    pub size: u64,
    pub mtime: i64,
    pub mime: String,
    pub cache_key: String,
    #[allow(dead_code)]
    pub metered_hint: bool,
    pub created_at: Instant,
    pub cancel: CancellationToken,
    pub bytes_sent: Arc<AtomicU64>,
    pub from_cache: Arc<AtomicBool>,
}

pub struct PreviewServer {
    port: u16,
    auth_token: String,
    sessions: Arc<Mutex<HashMap<String, PreviewSessionEntry>>>,
    shutdown: CancellationToken,
}

impl PreviewServer {
    pub fn start(
        runtime: DeviceRuntimeManager,
        cache: Arc<PreviewCache>,
        shutdown: CancellationToken,
    ) -> Result<Self, std::io::Error> {
        let std_listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        std_listener.set_nonblocking(true)?;
        let port = std_listener.local_addr()?.port();
        let auth_token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        let sessions: Arc<Mutex<HashMap<String, PreviewSessionEntry>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_STREAMS));

        let srv_sessions = sessions.clone();
        let srv_token = auth_token.clone();
        let srv_shutdown = shutdown.clone();

        let accept_loop = async move {
            let Ok(listener) = TcpListener::from_std(std_listener) else {
                return;
            };
            loop {
                tokio::select! {
                    _ = srv_shutdown.cancelled() => break,
                    accept_res = listener.accept() => {
                        let Ok((stream, _peer)) = accept_res else {
                            continue;
                        };
                        let sessions = srv_sessions.clone();
                        let token = srv_token.clone();
                        let runtime = runtime.clone();
                        let cache = cache.clone();
                        let sem = semaphore.clone();
                        let sd = srv_shutdown.clone();
                        tokio::spawn(async move {
                            let _ = handle_http_conn(stream, &token, sessions, runtime, cache, sem, sd).await;
                        });
                    }
                }
            }
        };
        #[cfg(test)]
        tokio::spawn(accept_loop);
        #[cfg(not(test))]
        tauri::async_runtime::spawn(accept_loop);

        Ok(Self {
            port,
            auth_token,
            sessions,
            shutdown,
        })
    }

    pub fn register_session(&self, session_id: String, entry: PreviewSessionEntry) -> String {
        let encoded_name = encode_uri_segment(&entry.file_name);
        let url = format!(
            "http://127.0.0.1:{}/p/{}/{}/{}",
            self.port, self.auth_token, session_id, encoded_name
        );
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        while map.len() >= MAX_ACTIVE_SESSIONS {
            let oldest = map
                .iter()
                .min_by_key(|(_, v)| v.created_at)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                if let Some(evicted) = map.remove(&k) {
                    evicted.cancel.cancel();
                }
            } else {
                break;
            }
        }
        map.insert(session_id, entry);
        url
    }

    pub fn cancel_session(&self, session_id: &str) {
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = map.remove(session_id) {
            entry.cancel.cancel();
        }
    }

    pub fn session_stats(&self, session_id: &str) -> Option<(u64, bool)> {
        let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.get(session_id).map(|s| {
            (
                s.bytes_sent.load(Ordering::Relaxed),
                s.from_cache.load(Ordering::Relaxed),
            )
        })
    }

    pub fn cancel_all(&self) {
        self.shutdown.cancel();
        let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        for (_, entry) in map.drain() {
            entry.cancel.cancel();
        }
    }
}

async fn handle_http_conn(
    mut stream: TcpStream,
    expected_token: &str,
    sessions: Arc<Mutex<HashMap<String, PreviewSessionEntry>>>,
    runtime: DeviceRuntimeManager,
    cache: Arc<PreviewCache>,
    semaphore: Arc<Semaphore>,
    shutdown: CancellationToken,
) -> std::io::Result<()> {
    let mut req_buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 2048];
    let mut header_complete = false;
    loop {
        let n = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut tmp))
            .await
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "header timeout"))??;
        if n == 0 {
            return Ok(());
        }
        req_buf.extend_from_slice(&tmp[..n]);
        if find_header_end(&req_buf).is_some() {
            header_complete = true;
            break;
        }
        if req_buf.len() >= 16384 {
            break;
        }
    }
    if !header_complete {
        return write_simple_error(&mut stream, 431, "Request headers too large", None).await;
    }

    let req_str = String::from_utf8_lossy(&req_buf);
    let mut lines = req_str.lines();
    let Some(req_line) = lines.next() else {
        return write_simple_error(&mut stream, 400, "Bad Request", None).await;
    };
    let mut req_parts = req_line.split_whitespace();
    let method = req_parts.next().unwrap_or("");
    let raw_target = req_parts.next().unwrap_or("");
    let path_only = raw_target.split('?').next().unwrap_or("");

    let mut range_header: Option<String> = None;
    let mut origin_header: Option<String> = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range_header = Some(v.trim().to_string());
            } else if k.trim().eq_ignore_ascii_case("origin") {
                origin_header = Some(v.trim().to_string());
            }
        }
    }
    let cors_origin = allowed_cors_origin(origin_header.as_deref());

    if method == "OPTIONS" {
        let mut resp = String::from(
            "HTTP/1.1 204 No Content\r\n\
            Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n\
            Access-Control-Allow-Headers: Range\r\n\
            Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n\
            Access-Control-Max-Age: 600\r\n\
            X-Content-Type-Options: nosniff\r\n\
            Referrer-Policy: no-referrer\r\n\
            Connection: close\r\n",
        );
        if let Some(origin) = cors_origin {
            resp.push_str(&format!("Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n"));
        }
        resp.push_str("\r\n");
        stream.write_all(resp.as_bytes()).await?;
        return Ok(());
    }

    if method != "GET" && method != "HEAD" {
        return write_simple_error(&mut stream, 405, "Method Not Allowed", cors_origin).await;
    }

    // Expected route: /p/<token>/<session_id>/<filename>
    let segments: Vec<&str> = path_only.trim_start_matches('/').split('/').collect();
    if segments.len() < 3 || segments[0] != "p" || !constant_time_eq(segments[1], expected_token) {
        return write_simple_error(&mut stream, 403, "Forbidden", cors_origin).await;
    }
    let session_id = segments[2];
    let session = {
        let map = sessions.lock().unwrap_or_else(|e| e.into_inner());
        map.get(session_id).cloned()
    };
    let Some(session) = session else {
        return write_simple_error(&mut stream, 404, "Preview session not found", cors_origin).await;
    };
    if session.cancel.is_cancelled() || shutdown.is_cancelled() {
        return write_simple_error(&mut stream, 410, "Preview cancelled", cors_origin).await;
    }

    // Resolve local source if endpoint is local OR already cached on disk (0 WAN cost!)
    let local_source: Option<(PathBuf, bool)> = match &session.endpoint {
        FileEndpoint::Local => Some((PathBuf::from(&session.resolved_path), true)),
        FileEndpoint::Device { .. } => cache.get(&session.cache_key).map(|p| (p, true)),
    };

    if let Some((local_path, is_cached)) = local_source {
        if is_cached && !matches!(session.endpoint, FileEndpoint::Local) {
            session.from_cache.store(true, Ordering::Relaxed);
        }
        return serve_local_file(
            &mut stream,
            method,
            &session,
            &local_path,
            range_header.as_deref(),
            cors_origin,
            &shutdown,
        )
        .await;
    }

    // Remote streaming over reused DeviceRuntimeManager SSH/SFTP transport (supports multi-hop!)
    let permit = tokio::select! {
        _ = session.cancel.cancelled() => return write_simple_error(&mut stream, 410, "Cancelled", cors_origin).await,
        _ = shutdown.cancelled() => return write_simple_error(&mut stream, 503, "Shutting down", cors_origin).await,
        p = semaphore.acquire() => match p {
            Ok(permit) => permit,
            Err(_) => return write_simple_error(&mut stream, 503, "Unavailable", cors_origin).await,
        }
    };
    let _permit = permit;

    serve_remote_file(
        &mut stream,
        method,
        &session,
        &runtime,
        &cache,
        range_header.as_deref(),
        cors_origin,
        &shutdown,
    )
    .await
}

async fn serve_local_file(
    stream: &mut TcpStream,
    method: &str,
    session: &PreviewSessionEntry,
    local_path: &PathBuf,
    range_header: Option<&str>,
    cors_origin: Option<&str>,
    shutdown: &CancellationToken,
) -> std::io::Result<()> {
    let mut file = match tokio::fs::File::open(local_path).await {
        Ok(f) => f,
        Err(_) => return write_simple_error(stream, 404, "File not found", cors_origin).await,
    };
    let total = file.metadata().await.map(|m| m.len()).unwrap_or(session.size);
    let etag = format!("\"{}-{}\"", session.mtime, total);
    let parsed_range = match range_header {
        Some(hdr) => match parse_byte_range(hdr, total) {
            RangeOutcome::Valid(start, end) => Some((start, end)),
            RangeOutcome::Unsatisfiable => {
                return write_range_unsatisfiable(stream, total, cors_origin).await;
            }
            RangeOutcome::Ignore => None,
        },
        None => None,
    };

    if let Some((start, end)) = parsed_range {
        let len = end - start + 1;
        write_response_headers(
            stream,
            206,
            "Partial Content",
            &session.mime,
            len,
            Some((start, end, total)),
            &etag,
            cors_origin,
        )
        .await?;
        if method == "HEAD" {
            return Ok(());
        }
        file.seek(SeekFrom::Start(start)).await?;
        stream_local_chunks(stream, &mut file, len, &session.cancel, shutdown).await
    } else {
        write_response_headers(
            stream,
            200,
            "OK",
            &session.mime,
            total,
            None,
            &etag,
            cors_origin,
        )
        .await?;
        if method == "HEAD" {
            return Ok(());
        }
        stream_local_chunks(stream, &mut file, total, &session.cancel, shutdown).await
    }
}

#[allow(clippy::too_many_arguments)]
async fn serve_remote_file(
    stream: &mut TcpStream,
    method: &str,
    session: &PreviewSessionEntry,
    runtime: &DeviceRuntimeManager,
    cache: &Arc<PreviewCache>,
    range_header: Option<&str>,
    cors_origin: Option<&str>,
    shutdown: &CancellationToken,
) -> std::io::Result<()> {
    let FileEndpoint::Device { device_id } = &session.endpoint else {
        return write_simple_error(stream, 400, "Invalid endpoint", cors_origin).await;
    };

    let (transport, epoch) = match runtime
        .get_transport_cancellable(device_id, Duration::from_secs(20), &session.cancel)
        .await
    {
        Ok(t) => t,
        Err(e) => {
            return write_simple_error(stream, 502, &format!("SSH unavailable: {e}"), cors_origin)
                .await;
        }
    };

    let conn = match transport {
        DeviceTransport::Local => {
            return serve_local_file(
                stream,
                method,
                session,
                &PathBuf::from(&session.resolved_path),
                range_header,
                cors_origin,
                shutdown,
            )
            .await;
        }
        DeviceTransport::Ssh(c) => c,
        #[cfg(test)]
        DeviceTransport::Mock { .. } => {
            return write_simple_error(stream, 404, "Mock endpoint", cors_origin).await;
        }
    };

    let total = session.size;
    let etag = format!("\"{}-{}\"", session.mtime, total);
    let parsed_range = match range_header {
        Some(hdr) => match parse_byte_range(hdr, total) {
            RangeOutcome::Valid(start, end) => Some((start, end)),
            RangeOutcome::Unsatisfiable => {
                return write_range_unsatisfiable(stream, total, cors_origin).await;
            }
            RangeOutcome::Ignore => None,
        },
        None => None,
    };

    if method == "HEAD" {
        return if let Some((start, end)) = parsed_range {
            let len = end - start + 1;
            write_response_headers(
                stream,
                206,
                "Partial Content",
                &session.mime,
                len,
                Some((start, end, total)),
                &etag,
                cors_origin,
            )
            .await
        } else {
            write_response_headers(
                stream,
                200,
                "OK",
                &session.mime,
                total,
                None,
                &etag,
                cors_origin,
            )
            .await
        };
    }

    if let Some((start, end)) = parsed_range {
        let len = end - start + 1;
        let use_exec = len > REMOTE_EXEC_STREAM_THRESHOLD;
        info!(
            device = %device_id,
            file = %session.file_name,
            start,
            end,
            len,
            total,
            via_exec = use_exec,
            "preview remote range request"
        );
        // Large ranges stream over a dedicated SSH exec channel (pipelined SSH flow control,
        // zero shared SFTP contention); transparently falls back to SFTP before headers if exec fails.
        if use_exec {
            match try_stream_remote_range_via_exec(
                stream,
                &conn,
                runtime,
                device_id,
                epoch,
                session,
                start,
                end,
                total,
                &etag,
                cors_origin,
                shutdown,
            )
            .await
            {
                ExecRangeResult::Handled(res) => return res,
                ExecRangeResult::FallbackToSftp => {
                    debug!(
                        device = %device_id,
                        file = %session.file_name,
                        "remote exec range unavailable; falling back to SFTP"
                    );
                }
            }
        }
        return serve_remote_range_via_sftp(
            stream,
            &conn,
            runtime,
            device_id,
            epoch,
            session,
            start,
            end,
            total,
            &etag,
            cors_origin,
            shutdown,
        )
        .await;
    }

    // Full-file GET: prefer fast SSH exec stream when > 256 KiB; write-through to LRU cache
    // ONLY when completed cleanly with exact byte count.
    if total > REMOTE_EXEC_STREAM_THRESHOLD {
        match try_stream_remote_full_via_exec(
            stream,
            &conn,
            runtime,
            device_id,
            epoch,
            session,
            cache,
            total,
            &etag,
            cors_origin,
            shutdown,
        )
        .await
        {
            ExecRangeResult::Handled(res) => return res,
            ExecRangeResult::FallbackToSftp => {
                debug!(
                    device = %device_id,
                    file = %session.file_name,
                    "remote exec full stream unavailable; falling back to SFTP"
                );
            }
        }
    }

    serve_remote_full_via_sftp(
        stream,
        &conn,
        runtime,
        device_id,
        epoch,
        session,
        cache,
        total,
        &etag,
        cors_origin,
        shutdown,
    )
    .await
}

enum ExecRangeResult {
    Handled(std::io::Result<()>),
    FallbackToSftp,
}

fn build_remote_range_cmd(path: &str, start: u64, len: u64, total: u64) -> String {
    let qp = shell_quote(path);
    if start == 0 && len >= total {
        return format!("cat -- {qp}");
    }
    let tail_start = start.saturating_add(1);
    format!(
        "if command -v python3 >/dev/null 2>&1; then \
         python3 -c 'import sys\nf=open(sys.argv[1],\"rb\")\nf.seek(int(sys.argv[2]))\nrem=int(sys.argv[3])\nout=sys.stdout.buffer\nwhile rem>0:\n b=f.read(min(131072,rem))\n if not b: break\n out.write(b)\n rem-=len(b)\n' {qp} {start} {len}; \
         elif dd if=/dev/null of=/dev/null iflag=skip_bytes,count_bytes count=0 2>/dev/null; then \
         dd if={qp} bs=131072 iflag=skip_bytes,count_bytes skip={start} count={len} status=none; \
         else tail -c +{tail_start} -- {qp} | head -c {len}; fi"
    )
}

#[allow(clippy::too_many_arguments)]
async fn try_stream_remote_range_via_exec(
    stream: &mut TcpStream,
    conn: &Arc<SshConnection>,
    runtime: &DeviceRuntimeManager,
    device_id: &str,
    epoch: u64,
    session: &PreviewSessionEntry,
    start: u64,
    end: u64,
    total: u64,
    etag: &str,
    cors_origin: Option<&str>,
    shutdown: &CancellationToken,
) -> ExecRangeResult {
    let len = end - start + 1;
    let cmd = build_remote_range_cmd(&session.resolved_path, start, len, total);
    let mut channel = match conn.open_exec_channel(&cmd).await {
        Ok(ch) => ch,
        Err(_) => return ExecRangeResult::FallbackToSftp,
    };

    // Wait for first payload chunk BEFORE emitting HTTP 206 so any remote error cleanly falls back.
    let first_chunk = loop {
        let msg = tokio::select! {
            _ = session.cancel.cancelled() => {
                let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
                return ExecRangeResult::Handled(Ok(()));
            }
            _ = shutdown.cancelled() => {
                let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
                return ExecRangeResult::Handled(Ok(()));
            }
            _ = conn.wait_closed() => {
                runtime.report_transport_drop(device_id, epoch, "SSH 连接已断开".into());
                return ExecRangeResult::Handled(
                    write_simple_error(stream, 502, "SSH disconnected", cors_origin).await,
                );
            }
            m = tokio::time::timeout(REMOTE_FIRST_CHUNK_TIMEOUT, channel.wait()) => {
                match m {
                    Ok(msg) => msg,
                    Err(_) => {
                        let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
                        return ExecRangeResult::FallbackToSftp;
                    }
                }
            }
        };
        let Some(msg) = msg else {
            return ExecRangeResult::FallbackToSftp;
        };
        match msg {
            ChannelMsg::Data { data } if !data.is_empty() => break data,
            ChannelMsg::Eof | ChannelMsg::Close => return ExecRangeResult::FallbackToSftp,
            ChannelMsg::ExitStatus { exit_status } if exit_status != 0 => {
                return ExecRangeResult::FallbackToSftp;
            }
            _ => {}
        }
    };

    if let Err(e) = write_response_headers(
        stream,
        206,
        "Partial Content",
        &session.mime,
        len,
        Some((start, end, total)),
        etag,
        cors_origin,
    )
    .await
    {
        let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
        return ExecRangeResult::Handled(Err(e));
    }

    let mut remaining = len;
    let first_take = (first_chunk.len() as u64).min(remaining) as usize;
    if !write_chunk_cancellable(stream, &first_chunk[..first_take], &session.cancel, shutdown).await {
        let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
        return ExecRangeResult::Handled(Ok(()));
    }
    session.bytes_sent.fetch_add(first_take as u64, Ordering::Relaxed);
    remaining -= first_take as u64;
    let mut last_sync = Instant::now();

    while remaining > 0 {
        let msg = tokio::select! {
            _ = session.cancel.cancelled() => {
                let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
                return ExecRangeResult::Handled(Ok(()));
            }
            _ = shutdown.cancelled() => {
                let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
                return ExecRangeResult::Handled(Ok(()));
            }
            _ = conn.wait_closed() => {
                runtime.report_transport_drop(device_id, epoch, "SSH 连接已断开".into());
                return ExecRangeResult::Handled(Ok(()));
            }
            m = tokio::time::timeout(REMOTE_IDLE_CHUNK_TIMEOUT, channel.wait()) => {
                match m {
                    Ok(msg) => msg,
                    Err(_) => {
                        warn!(device = %device_id, file = %session.file_name, "preview exec range idle timeout");
                        let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
                        return ExecRangeResult::Handled(Ok(()));
                    }
                }
            }
        };
        let Some(msg) = msg else { break };
        match msg {
            ChannelMsg::Data { data } if !data.is_empty() => {
                let take = (data.len() as u64).min(remaining) as usize;
                if !write_chunk_cancellable(stream, &data[..take], &session.cancel, shutdown).await {
                    let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
                    return ExecRangeResult::Handled(Ok(()));
                }
                session.bytes_sent.fetch_add(take as u64, Ordering::Relaxed);
                remaining -= take as u64;
                if last_sync.elapsed() >= SYNC_HEARTBEAT_INTERVAL {
                    runtime.mark_synced(device_id, epoch);
                    last_sync = Instant::now();
                }
            }
            ChannelMsg::Eof | ChannelMsg::Close => break,
            _ => {}
        }
    }
    let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
    let _ = stream.flush().await;
    runtime.mark_synced(device_id, epoch);
    ExecRangeResult::Handled(Ok(()))
}

#[allow(clippy::too_many_arguments)]
async fn try_stream_remote_full_via_exec(
    stream: &mut TcpStream,
    conn: &Arc<SshConnection>,
    runtime: &DeviceRuntimeManager,
    device_id: &str,
    epoch: u64,
    session: &PreviewSessionEntry,
    cache: &Arc<PreviewCache>,
    total: u64,
    etag: &str,
    cors_origin: Option<&str>,
    shutdown: &CancellationToken,
) -> ExecRangeResult {
    let cmd = format!("cat -- {}", shell_quote(&session.resolved_path));
    let mut channel = match conn.open_exec_channel(&cmd).await {
        Ok(ch) => ch,
        Err(_) => return ExecRangeResult::FallbackToSftp,
    };

    let first_chunk = loop {
        let msg = tokio::select! {
            _ = session.cancel.cancelled() => {
                let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
                return ExecRangeResult::Handled(Ok(()));
            }
            _ = shutdown.cancelled() => {
                let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
                return ExecRangeResult::Handled(Ok(()));
            }
            _ = conn.wait_closed() => {
                runtime.report_transport_drop(device_id, epoch, "SSH 连接已断开".into());
                return ExecRangeResult::Handled(
                    write_simple_error(stream, 502, "SSH disconnected", cors_origin).await,
                );
            }
            m = tokio::time::timeout(REMOTE_FIRST_CHUNK_TIMEOUT, channel.wait()) => {
                match m {
                    Ok(msg) => msg,
                    Err(_) => {
                        let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
                        return ExecRangeResult::FallbackToSftp;
                    }
                }
            }
        };
        let Some(msg) = msg else {
            return ExecRangeResult::FallbackToSftp;
        };
        match msg {
            ChannelMsg::Data { data } if !data.is_empty() => break data,
            ChannelMsg::Eof | ChannelMsg::Close => return ExecRangeResult::FallbackToSftp,
            ChannelMsg::ExitStatus { exit_status } if exit_status != 0 => {
                return ExecRangeResult::FallbackToSftp;
            }
            _ => {}
        }
    };

    if let Err(e) = write_response_headers(
        stream,
        200,
        "OK",
        &session.mime,
        total,
        None,
        etag,
        cors_origin,
    )
    .await
    {
        let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
        return ExecRangeResult::Handled(Err(e));
    }

    let mut tmp_cache = if total > 0 && total <= MAX_CACHEABLE_BYTES {
        let p = cache.temp_path("stream");
        tokio::fs::File::create(&p).await.ok().map(|f| (p, f))
    } else {
        None
    };

    let mut remaining = total;
    let mut tee_ok = true;
    let first_take = (first_chunk.len() as u64).min(remaining) as usize;
    if !write_chunk_cancellable(stream, &first_chunk[..first_take], &session.cancel, shutdown).await {
        let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
        if let Some((p, f)) = tmp_cache {
            drop(f);
            let _ = tokio::fs::remove_file(p).await;
        }
        return ExecRangeResult::Handled(Ok(()));
    }
    if let Some((_, f)) = tmp_cache.as_mut() {
        if f.write_all(&first_chunk[..first_take]).await.is_err() {
            tee_ok = false;
        }
    }
    session.bytes_sent.fetch_add(first_take as u64, Ordering::Relaxed);
    remaining -= first_take as u64;
    let mut last_sync = Instant::now();
    let mut aborted = false;

    while remaining > 0 {
        let msg = tokio::select! {
            _ = session.cancel.cancelled() => {
                aborted = true;
                break;
            }
            _ = shutdown.cancelled() => {
                aborted = true;
                break;
            }
            _ = conn.wait_closed() => {
                runtime.report_transport_drop(device_id, epoch, "SSH 连接已断开".into());
                aborted = true;
                break;
            }
            m = tokio::time::timeout(REMOTE_IDLE_CHUNK_TIMEOUT, channel.wait()) => {
                match m {
                    Ok(msg) => msg,
                    Err(_) => {
                        warn!(device = %device_id, file = %session.file_name, "preview exec full stream idle timeout");
                        aborted = true;
                        break;
                    }
                }
            }
        };
        let Some(msg) = msg else { break };
        match msg {
            ChannelMsg::Data { data } if !data.is_empty() => {
                let take = (data.len() as u64).min(remaining) as usize;
                if !write_chunk_cancellable(stream, &data[..take], &session.cancel, shutdown).await {
                    aborted = true;
                    break;
                }
                if tee_ok {
                    if let Some((_, f)) = tmp_cache.as_mut() {
                        if f.write_all(&data[..take]).await.is_err() {
                            tee_ok = false;
                        }
                    }
                }
                session.bytes_sent.fetch_add(take as u64, Ordering::Relaxed);
                remaining -= take as u64;
                if last_sync.elapsed() >= SYNC_HEARTBEAT_INTERVAL {
                    runtime.mark_synced(device_id, epoch);
                    last_sync = Instant::now();
                }
            }
            ChannelMsg::Eof | ChannelMsg::Close => break,
            _ => {}
        }
    }
    let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
    let _ = stream.flush().await;

    if !aborted && remaining == 0 && tee_ok {
        if let Some((tmp_path, mut tmp_file)) = tmp_cache {
            if tmp_file.flush().await.is_ok() {
                drop(tmp_file);
                let _ = cache.commit(
                    session.cache_key.clone(),
                    &tmp_path,
                    &session.file_name,
                    total,
                    false,
                );
            } else {
                drop(tmp_file);
                let _ = tokio::fs::remove_file(tmp_path).await;
            }
        }
        runtime.mark_synced(device_id, epoch);
    } else if let Some((tmp_path, tmp_file)) = tmp_cache {
        drop(tmp_file);
        let _ = tokio::fs::remove_file(tmp_path).await;
    }

    ExecRangeResult::Handled(Ok(()))
}

#[allow(clippy::too_many_arguments)]
async fn serve_remote_range_via_sftp(
    stream: &mut TcpStream,
    conn: &Arc<SshConnection>,
    runtime: &DeviceRuntimeManager,
    device_id: &str,
    epoch: u64,
    session: &PreviewSessionEntry,
    start: u64,
    end: u64,
    total: u64,
    etag: &str,
    cors_origin: Option<&str>,
    shutdown: &CancellationToken,
) -> std::io::Result<()> {
    let sftp = match conn.sftp().await {
        Ok(s) => s,
        Err(e) => {
            warn!(device = %device_id, error = %e, "preview SFTP open failed");
            conn.maybe_reset_sftp_on_error(&e).await;
            if conn.is_closed() {
                runtime.report_transport_drop(device_id, epoch, e.to_string());
            }
            return write_simple_error(stream, 502, "SFTP open failed", cors_origin).await;
        }
    };
    let mut rf = match sftp.open_with_flags(&session.resolved_path, OpenFlags::READ).await {
        Ok(f) => f,
        Err(e) => {
            let msg = e.to_string();
            warn!(device = %device_id, file = %session.file_name, error = %msg, "preview SFTP file open failed");
            let app_err = AppError::Io(msg.clone());
            conn.maybe_reset_sftp_on_error(&app_err).await;
            if conn.is_closed() {
                runtime.report_transport_drop(device_id, epoch, msg.clone());
            }
            let status = if msg.to_ascii_lowercase().contains("permission") {
                403
            } else {
                404
            };
            return write_simple_error(stream, status, "Remote file open failed", cors_origin)
                .await;
        }
    };

    let len = end - start + 1;
    if start > 0 {
        if let Err(e) = rf.seek(SeekFrom::Start(start)).await {
            let app_err = AppError::Io(e.to_string());
            conn.maybe_reset_sftp_on_error(&app_err).await;
            if conn.is_closed() {
                runtime.report_transport_drop(device_id, epoch, app_err.to_string());
            }
            return write_simple_error(stream, 502, "SFTP seek failed", cors_origin).await;
        }
    }
    write_response_headers(
        stream,
        206,
        "Partial Content",
        &session.mime,
        len,
        Some((start, end, total)),
        etag,
        cors_origin,
    )
    .await?;
    let outcome = stream_remote_chunks(
        stream,
        &mut rf,
        len,
        &session.cancel,
        shutdown,
        &session.bytes_sent,
        None,
    )
    .await;
    match outcome {
        StreamOutcome::Complete { .. } => {
            runtime.mark_synced(device_id, epoch);
            Ok(())
        }
        StreamOutcome::RemoteReadError(msg) => {
            warn!(device = %device_id, file = %session.file_name, error = %msg, "preview SFTP range read failed");
            let app_err = AppError::Io(msg.clone());
            conn.maybe_reset_sftp_on_error(&app_err).await;
            if conn.is_closed() {
                runtime.report_transport_drop(device_id, epoch, msg);
            }
            Ok(())
        }
        StreamOutcome::ClientOrCancelled => Ok(()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn serve_remote_full_via_sftp(
    stream: &mut TcpStream,
    conn: &Arc<SshConnection>,
    runtime: &DeviceRuntimeManager,
    device_id: &str,
    epoch: u64,
    session: &PreviewSessionEntry,
    cache: &Arc<PreviewCache>,
    total: u64,
    etag: &str,
    cors_origin: Option<&str>,
    shutdown: &CancellationToken,
) -> std::io::Result<()> {
    let sftp = match conn.sftp().await {
        Ok(s) => s,
        Err(e) => {
            warn!(device = %device_id, error = %e, "preview SFTP open failed");
            conn.maybe_reset_sftp_on_error(&e).await;
            if conn.is_closed() {
                runtime.report_transport_drop(device_id, epoch, e.to_string());
            }
            return write_simple_error(stream, 502, "SFTP open failed", cors_origin).await;
        }
    };
    let mut rf = match sftp.open_with_flags(&session.resolved_path, OpenFlags::READ).await {
        Ok(f) => f,
        Err(e) => {
            let msg = e.to_string();
            let app_err = AppError::Io(msg.clone());
            conn.maybe_reset_sftp_on_error(&app_err).await;
            if conn.is_closed() {
                runtime.report_transport_drop(device_id, epoch, msg.clone());
            }
            let status = if msg.to_ascii_lowercase().contains("permission") {
                403
            } else {
                404
            };
            return write_simple_error(stream, status, "Remote file open failed", cors_origin)
                .await;
        }
    };

    write_response_headers(
        stream,
        200,
        "OK",
        &session.mime,
        total,
        None,
        etag,
        cors_origin,
    )
    .await?;
    let mut tmp_cache = if total > 0 && total <= MAX_CACHEABLE_BYTES {
        let p = cache.temp_path("stream");
        tokio::fs::File::create(&p).await.ok().map(|f| (p, f))
    } else {
        None
    };

    let outcome = stream_remote_chunks(
        stream,
        &mut rf,
        total,
        &session.cancel,
        shutdown,
        &session.bytes_sent,
        tmp_cache.as_mut().map(|(_, f)| f),
    )
    .await;

    match (outcome, tmp_cache) {
        (
            StreamOutcome::Complete {
                exact_bytes_read: true,
                tee_ok: true,
            },
            Some((tmp_path, mut tmp_file)),
        ) => {
            if tmp_file.flush().await.is_ok() {
                drop(tmp_file);
                let _ = cache.commit(
                    session.cache_key.clone(),
                    &tmp_path,
                    &session.file_name,
                    total,
                    false,
                );
            } else {
                drop(tmp_file);
                let _ = tokio::fs::remove_file(tmp_path).await;
            }
            runtime.mark_synced(device_id, epoch);
            Ok(())
        }
        (StreamOutcome::Complete { .. }, Some((tmp_path, tmp_file))) => {
            drop(tmp_file);
            let _ = tokio::fs::remove_file(tmp_path).await;
            runtime.mark_synced(device_id, epoch);
            Ok(())
        }
        (StreamOutcome::Complete { .. }, None) => {
            runtime.mark_synced(device_id, epoch);
            Ok(())
        }
        (StreamOutcome::RemoteReadError(msg), tmp) => {
            warn!(device = %device_id, file = %session.file_name, error = %msg, "preview SFTP full read failed");
            if let Some((tmp_path, tmp_file)) = tmp {
                drop(tmp_file);
                let _ = tokio::fs::remove_file(tmp_path).await;
            }
            let app_err = AppError::Io(msg.clone());
            conn.maybe_reset_sftp_on_error(&app_err).await;
            if conn.is_closed() {
                runtime.report_transport_drop(device_id, epoch, msg);
            }
            Ok(())
        }
        (StreamOutcome::ClientOrCancelled, tmp) => {
            if let Some((tmp_path, tmp_file)) = tmp {
                drop(tmp_file);
                let _ = tokio::fs::remove_file(tmp_path).await;
            }
            Ok(())
        }
    }
}

enum StreamOutcome {
    Complete { exact_bytes_read: bool, tee_ok: bool },
    RemoteReadError(String),
    ClientOrCancelled,
}

async fn write_chunk_cancellable(
    stream: &mut TcpStream,
    data: &[u8],
    cancel: &CancellationToken,
    shutdown: &CancellationToken,
) -> bool {
    let res = tokio::select! {
        _ = cancel.cancelled() => return false,
        _ = shutdown.cancelled() => return false,
        w = tokio::time::timeout(SOCKET_WRITE_TIMEOUT, stream.write_all(data)) => w,
    };
    matches!(res, Ok(Ok(())))
}

async fn stream_local_chunks<R: tokio::io::AsyncRead + Unpin>(
    stream: &mut TcpStream,
    reader: &mut R,
    mut remaining: u64,
    cancel: &CancellationToken,
    shutdown: &CancellationToken,
) -> std::io::Result<()> {
    let mut buf = vec![0u8; STREAM_BUF_SIZE];
    while remaining > 0 {
        let want = (remaining as usize).min(buf.len());
        let read_res = tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            _ = shutdown.cancelled() => return Ok(()),
            r = reader.read(&mut buf[..want]) => r,
        };
        let n = read_res?;
        if n == 0 {
            break;
        }
        if !write_chunk_cancellable(stream, &buf[..n], cancel, shutdown).await {
            return Ok(());
        }
        remaining -= n as u64;
    }
    let _ = stream.flush().await;
    Ok(())
}

async fn stream_remote_chunks<R: tokio::io::AsyncRead + Unpin>(
    stream: &mut TcpStream,
    reader: &mut R,
    mut remaining: u64,
    cancel: &CancellationToken,
    shutdown: &CancellationToken,
    bytes_sent: &AtomicU64,
    mut tee_file: Option<&mut tokio::fs::File>,
) -> StreamOutcome {
    let mut buf = vec![0u8; STREAM_BUF_SIZE];
    let mut tee_ok = true;
    while remaining > 0 {
        let want = (remaining as usize).min(buf.len());
        let read_res = tokio::select! {
            _ = cancel.cancelled() => return StreamOutcome::ClientOrCancelled,
            _ = shutdown.cancelled() => return StreamOutcome::ClientOrCancelled,
            r = reader.read(&mut buf[..want]) => r,
        };
        let n = match read_res {
            Ok(n) => n,
            Err(e) => return StreamOutcome::RemoteReadError(e.to_string()),
        };
        if n == 0 {
            break;
        }
        if !write_chunk_cancellable(stream, &buf[..n], cancel, shutdown).await {
            return StreamOutcome::ClientOrCancelled;
        }
        if tee_ok {
            if let Some(f) = tee_file.as_deref_mut() {
                if f.write_all(&buf[..n]).await.is_err() {
                    tee_ok = false;
                }
            }
        }
        bytes_sent.fetch_add(n as u64, Ordering::Relaxed);
        remaining -= n as u64;
    }
    let _ = stream.flush().await;
    StreamOutcome::Complete {
        exact_bytes_read: remaining == 0,
        tee_ok,
    }
}

fn allowed_cors_origin(origin: Option<&str>) -> Option<&str> {
    let raw = origin?.trim();
    if raw.is_empty() || raw.contains('\r') || raw.contains('\n') {
        return None;
    }
    if raw == "tauri://localhost"
        || raw == "http://tauri.localhost"
        || raw == "https://tauri.localhost"
        || raw == "http://127.0.0.1"
        || raw == "http://localhost"
    {
        return Some(raw);
    }
    if let Some(port) = raw
        .strip_prefix("http://127.0.0.1:")
        .or_else(|| raw.strip_prefix("http://localhost:"))
    {
        if !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit()) {
            return Some(raw);
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
async fn write_response_headers(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    mime: &str,
    content_length: u64,
    content_range: Option<(u64, u64, u64)>,
    etag: &str,
    cors_origin: Option<&str>,
) -> std::io::Result<()> {
    let mut headers = format!(
        "HTTP/1.1 {status} {reason}\r\n\
        Content-Type: {mime}\r\n\
        Content-Length: {content_length}\r\n\
        Accept-Ranges: bytes\r\n\
        ETag: {etag}\r\n\
        Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n\
        X-Content-Type-Options: nosniff\r\n\
        Referrer-Policy: no-referrer\r\n\
        Cache-Control: private, no-cache\r\n\
        Connection: close\r\n"
    );
    if let Some(origin) = cors_origin {
        headers.push_str(&format!(
            "Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n"
        ));
    }
    if let Some((start, end, total)) = content_range {
        headers.push_str(&format!("Content-Range: bytes {start}-{end}/{total}\r\n"));
    }
    headers.push_str("\r\n");
    stream.write_all(headers.as_bytes()).await
}

async fn write_range_unsatisfiable(
    stream: &mut TcpStream,
    total: u64,
    cors_origin: Option<&str>,
) -> std::io::Result<()> {
    let mut resp = format!(
        "HTTP/1.1 416 Range Not Satisfiable\r\n\
        Content-Range: bytes */{total}\r\n\
        Content-Length: 0\r\n\
        X-Content-Type-Options: nosniff\r\n\
        Referrer-Policy: no-referrer\r\n\
        Connection: close\r\n"
    );
    if let Some(origin) = cors_origin {
        resp.push_str(&format!(
            "Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n"
        ));
    }
    resp.push_str("\r\n");
    stream.write_all(resp.as_bytes()).await
}

fn static_reason_phrase(status: u16) -> &'static str {
    match status {
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        410 => "Gone",
        416 => "Range Not Satisfiable",
        431 => "Request Header Fields Too Large",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

async fn write_simple_error(
    stream: &mut TcpStream,
    status: u16,
    msg: &str,
    cors_origin: Option<&str>,
) -> std::io::Result<()> {
    let reason = static_reason_phrase(status);
    let body = msg.as_bytes();
    let mut resp = format!(
        "HTTP/1.1 {status} {reason}\r\n\
        Content-Type: text/plain; charset=utf-8\r\n\
        Content-Length: {}\r\n\
        X-Content-Type-Options: nosniff\r\n\
        Referrer-Policy: no-referrer\r\n\
        Connection: close\r\n",
        body.len()
    );
    if let Some(origin) = cors_origin {
        resp.push_str(&format!(
            "Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n"
        ));
    }
    resp.push_str("\r\n");
    stream.write_all(resp.as_bytes()).await?;
    stream.write_all(body).await
}

#[derive(Debug, PartialEq, Eq)]
pub enum RangeOutcome {
    Valid(u64, u64),
    Unsatisfiable,
    Ignore,
}

/// Parses HTTP `Range: bytes=...` strictly per RFC 9110 §14.1.2 without truncating
/// explicit or open-ended ranges (macOS CoreMedia / AVFoundation stalls if a `206`
/// response returns a shorter range than requested; WAN bandwidth is bounded instead by
/// TCP write backpressure, client disconnect, and session cancellation).
pub fn parse_byte_range(header: &str, total: u64) -> RangeOutcome {
    if total == 0 {
        return RangeOutcome::Unsatisfiable;
    }
    let trimmed = header.trim();
    if trimmed.len() < 6 || !trimmed[..6].eq_ignore_ascii_case("bytes=") {
        return RangeOutcome::Ignore;
    }
    let spec = &trimmed[6..];
    let first = spec.split(',').next().unwrap_or("").trim();
    let Some((start_s, end_s)) = first.split_once('-') else {
        return RangeOutcome::Ignore;
    };

    if start_s.is_empty() {
        let Ok(suffix) = end_s.parse::<u64>() else {
            return RangeOutcome::Ignore;
        };
        if suffix == 0 {
            return RangeOutcome::Unsatisfiable;
        }
        let start = total.saturating_sub(suffix);
        return RangeOutcome::Valid(start, total - 1);
    }

    let Ok(start) = start_s.parse::<u64>() else {
        return RangeOutcome::Ignore;
    };
    if start >= total {
        return RangeOutcome::Unsatisfiable;
    }

    let end = if end_s.is_empty() {
        total - 1
    } else {
        let Ok(parsed_end) = end_s.parse::<u64>() else {
            return RangeOutcome::Ignore;
        };
        if parsed_end < start {
            return RangeOutcome::Unsatisfiable;
        }
        parsed_end.min(total - 1)
    };

    RangeOutcome::Valid(start, end)
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn encode_uri_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(*b, b'.' | b'-' | b'_' | b'~') {
            out.push(*b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    if out.is_empty() {
        "file".into()
    } else {
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn honors_rfc9110_explicit_and_open_ranges_without_truncation() {
        let total = 200 * 1024 * 1024;
        // Open-ended `bytes=0-` spans full remainder per RFC 9110 §14.1.2
        assert_eq!(parse_byte_range("bytes=0-", total), RangeOutcome::Valid(0, total - 1));
        // Explicit CoreMedia `BYTES=261120-<total-1>` MUST NOT be truncated
        assert_eq!(
            parse_byte_range(&format!("BYTES=261120-{}", total - 1), total),
            RangeOutcome::Valid(261120, total - 1)
        );
        // Normal small explicit range preserved exactly
        assert_eq!(parse_byte_range("bytes=1024-2047", total), RangeOutcome::Valid(1024, 2047));
        // Suffix range
        assert_eq!(
            parse_byte_range("bytes=-1024", total),
            RangeOutcome::Valid(total - 1024, total - 1)
        );
        // Out of bounds
        assert_eq!(parse_byte_range("bytes=999999999-", total), RangeOutcome::Unsatisfiable);
    }

    #[test]
    fn cors_origin_whitelist_rejects_external_sites_and_crafted_ports() {
        assert_eq!(allowed_cors_origin(Some("tauri://localhost")), Some("tauri://localhost"));
        assert_eq!(allowed_cors_origin(Some("http://127.0.0.1:5173")), Some("http://127.0.0.1:5173"));
        assert_eq!(allowed_cors_origin(Some("http://localhost:80.evil.com")), None);
        assert_eq!(allowed_cors_origin(Some("http://127.0.0.1:")), None);
        assert_eq!(allowed_cors_origin(Some("https://evil.example")), None);
        assert_eq!(allowed_cors_origin(Some("http://127.0.0.1:5173\r\nX: y")), None);
    }

    #[tokio::test]
    async fn serves_local_range_enforces_token_nosniff_and_cancels_cleanly() {
        let tmp_dir = tempfile::tempdir().unwrap();
        let sample = tmp_dir.path().join("hello.bin");
        std::fs::write(&sample, b"0123456789abcdef").unwrap();

        struct DummySink;
        impl crate::runtime::RuntimeEventSink for DummySink {
            fn emit_snapshot(&self, _snapshot: crate::runtime::DeviceRuntimeSnapshot) {}
        }

        let storage = crate::storage::Storage::open(tmp_dir.path()).unwrap();
        let runtime = DeviceRuntimeManager::new(storage, Arc::new(DummySink));
        let cache = Arc::new(PreviewCache::new(tmp_dir.path().to_path_buf()));
        let shutdown = CancellationToken::new();
        let server = PreviewServer::start(runtime, cache, shutdown.clone()).unwrap();

        let url = server.register_session(
            "s1".into(),
            PreviewSessionEntry {
                endpoint: FileEndpoint::Local,
                endpoint_key: "local".into(),
                resolved_path: sample.to_string_lossy().into_owned(),
                file_name: "hello.bin".into(),
                size: 16,
                mtime: 1,
                mime: "application/octet-stream".into(),
                cache_key: "k1".into(),
                metered_hint: false,
                created_at: Instant::now(),
                cancel: CancellationToken::new(),
                bytes_sent: Arc::new(AtomicU64::new(0)),
                from_cache: Arc::new(AtomicBool::new(false)),
            },
        );

        let path_part = url
            .strip_prefix(&format!("http://127.0.0.1:{}", server.port))
            .unwrap()
            .to_string();

        async fn send_raw(port: u16, req: &str) -> String {
            let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.write_all(req.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            s.read_to_end(&mut buf).await.unwrap();
            String::from_utf8_lossy(&buf).into_owned()
        }

        // 1. Range 206 partial content + security headers + Tauri origin CORS
        let r206 = send_raw(
            server.port,
            &format!(
                "GET {path_part} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: tauri://localhost\r\nRange: bytes=4-9\r\n\r\n"
            ),
        )
        .await;
        assert!(r206.starts_with("HTTP/1.1 206 Partial Content\r\n"), "got: {r206}");
        assert!(r206.contains("Content-Range: bytes 4-9/16\r\n"));
        assert!(r206.contains("X-Content-Type-Options: nosniff\r\n"));
        assert!(r206.contains("Access-Control-Allow-Origin: tauri://localhost\r\n"));
        assert!(r206.ends_with("\r\n\r\n456789"));

        // 2. Wrong token rejected with 403
        let r403 = send_raw(
            server.port,
            "GET /p/wrongtoken/s1/hello.bin HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .await;
        assert!(r403.starts_with("HTTP/1.1 403 Forbidden\r\n"), "got: {r403}");

        // 3. Cancelled session returns 404
        server.cancel_session("s1");
        let r404 = send_raw(
            server.port,
            &format!("GET {path_part} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        )
        .await;
        assert!(r404.starts_with("HTTP/1.1 404 Not Found\r\n"), "got: {r404}");

        server.cancel_all();
    }
}
