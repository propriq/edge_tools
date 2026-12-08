use super::model::SpeedTracker;
use super::remote_ops::{drain_channel, remote_has_cmd, CANCEL_CLEANUP_TIMEOUT};
use super::TransferManager;
use crate::error::AppError;
use crate::ssh::{shell_quote, SshConnection};
use russh::ChannelMsg;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Exit code used by sender/receiver scripts when direct TCP connectivity fails
/// (connection refused, unreachable, timeout) so we seamlessly fall back to local RAM relay.
const EXIT_CONNECT_FALLBACK: i32 = 42;
/// Exit code used by sender when source file requires sudo to read (handled by relay path).
const EXIT_PERM_FALLBACK: i32 = 43;

const RECEIVER_READY_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) enum DirectTransferOutcome {
    /// Direct device-to-device transfer completed with exact verified byte count.
    Done(u64),
    /// Direct path unavailable or blocked (e.g. firewall/NAT/missing python3/needs sudo);
    /// caller should clean staging path and seamlessly fall back to local RAM relay.
    Fallback(String),
    /// Non-recoverable failure (e.g. user cancelled or destination I/O error after transfer started).
    Fatal(AppError),
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum DirectControlMsg {
    Ready(u16),
    Connected,
    Progress(u64),
    Done(u64),
}

pub(super) fn parse_direct_control_line(line: &str) -> Option<DirectControlMsg> {
    let trimmed = line.trim();
    if let Some(rest) = trimmed.strip_prefix("READY ") {
        return rest.trim().parse::<u16>().ok().map(DirectControlMsg::Ready);
    }
    if trimmed == "CONNECTED" {
        return Some(DirectControlMsg::Connected);
    }
    if let Some(rest) = trimmed.strip_prefix("PROG ") {
        return rest
            .trim()
            .parse::<u64>()
            .ok()
            .map(DirectControlMsg::Progress);
    }
    if let Some(rest) = trimmed.strip_prefix("DONE ") {
        return rest.trim().parse::<u64>().ok().map(DirectControlMsg::Done);
    }
    None
}

/// Returns true if `host` is a plausible non-loopback address that another device can dial directly.
pub(super) fn is_direct_candidate_host(host: &str) -> bool {
    let h = host.trim().trim_start_matches('[').trim_end_matches(']');
    if h.is_empty() {
        return false;
    }
    let lower = h.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") {
        return false;
    }
    if let Ok(ip) = h.parse::<IpAddr>() {
        return !ip.is_loopback() && !ip.is_unspecified();
    }
    true
}

/// Ephemeral authenticated TCP receiver on destination device B.
/// - Reads one-time 256-bit token from stdin (never appears in `ps` argv).
/// - Listens on an ephemeral OS-chosen port (`bind(0)`), accepts at most ONE connection within 4s,
///   and closes the listening socket immediately after `accept()`.
/// - Verifies `HELLO <token>` with constant-time comparison before accepting any payload.
/// - Receives length-prefixed chunks (`!I` len + bytes) terminated by `(!IQ, 0, total_bytes)`,
///   guaranteeing truncated TCP drops can NEVER be mistaken for clean EOF.
/// - Writes either directly to a staged file (`file`) or streams into `tar -xpf - -C <stage>` (`tar`).
pub(super) const DIRECT_RECEIVER_PY: &str = r#"
import hmac, os, socket, struct, subprocess, sys, time

mode = sys.argv[1]
target = sys.argv[2]
bind_host = sys.argv[3]
token = sys.stdin.readline().strip()
if not token:
    sys.stderr.write("missing token\n")
    sys.exit(2)

family = socket.AF_INET6 if ":" in bind_host else socket.AF_INET
srv = socket.socket(family, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    srv.bind((bind_host, 0))
    srv.listen(1)
except OSError as e:
    sys.stderr.write(f"bind failed: {e}\n")
    sys.exit(42)

port = srv.getsockname()[1]
print(f"READY {port}", flush=True)
srv.settimeout(4.0)

try:
    conn, _ = srv.accept()
except socket.timeout:
    srv.close()
    sys.exit(42)
except OSError as e:
    srv.close()
    sys.stderr.write(f"accept failed: {e}\n")
    sys.exit(42)
finally:
    try:
        srv.close()
    except OSError:
        pass

def recv_exact(s, n):
    buf = bytearray(n)
    mv = memoryview(buf)
    got = 0
    while got < n:
        r = s.recv_into(mv[got:], n - got)
        if r == 0:
            raise EOFError("unexpected eof")
        got += r
    return bytes(buf)

def recv_line(s, limit=512):
    out = bytearray()
    while len(out) < limit:
        b = s.recv(1)
        if not b:
            raise EOFError("eof during handshake")
        if b == b"\n":
            return out.decode("utf-8", "replace").strip()
        out.extend(b)
    raise ValueError("handshake line too long")

conn.settimeout(4.0)
try:
    hello = recv_line(conn)
    if not hello.startswith("HELLO ") or not hmac.compare_digest(hello[6:], token):
        conn.close()
        sys.stderr.write("auth failed\n")
        sys.exit(2)
    conn.sendall(b"OK\n")
    print("CONNECTED", flush=True)
except Exception as e:
    conn.close()
    sys.stderr.write(f"handshake failed: {e}\n")
    sys.exit(42)

conn.settimeout(30.0)
try:
    conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
except OSError:
    pass

tar_proc = None
out_file = None
received = 0
last_prog = time.monotonic()

try:
    if mode == "file":
        parent = os.path.dirname(target)
        if parent:
            os.makedirs(parent, exist_ok=True)
        out_file = open(target, "wb")
        sink = out_file
    elif mode == "tar":
        os.makedirs(target, exist_ok=True)
        tar_proc = subprocess.Popen(
            ["tar", "-xpf", "-", "-C", target],
            stdin=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env={**os.environ, "LC_ALL": "C"},
        )
        sink = tar_proc.stdin
    else:
        raise ValueError(f"unknown mode: {mode}")

    while True:
        hdr = recv_exact(conn, 4)
        (chunk_len,) = struct.unpack("!I", hdr)
        if chunk_len == 0:
            (expected_total,) = struct.unpack("!Q", recv_exact(conn, 8))
            if received != expected_total:
                raise IOError(f"byte count mismatch: got {received}, expected {expected_total}")
            break
        if chunk_len > 16 * 1024 * 1024:
            raise IOError(f"invalid chunk length: {chunk_len}")
        data = recv_exact(conn, chunk_len)
        sink.write(data)
        received += chunk_len
        now = time.monotonic()
        if now - last_prog >= 0.15:
            print(f"PROG {received}", flush=True)
            last_prog = now

    if out_file is not None:
        out_file.flush()
        out_file.close()
        out_file = None
    if tar_proc is not None:
        tar_proc.stdin.close()
        err_bytes = tar_proc.stderr.read() if tar_proc.stderr else b""
        rc = tar_proc.wait()
        tar_proc = None
        if rc != 0:
            raise IOError(f"tar extract failed ({rc}): {err_bytes.decode('utf-8', 'replace').strip()}")

    conn.sendall(b"DONE\n")
    print(f"DONE {received}", flush=True)
except Exception as e:
    sys.stderr.write(f"recv error: {e}\n")
    sys.exit(1)
finally:
    if out_file is not None:
        try:
            out_file.close()
        except Exception:
            pass
    if tar_proc is not None:
        try:
            if tar_proc.stdin:
                tar_proc.stdin.close()
            tar_proc.terminate()
            tar_proc.wait(timeout=2)
        except Exception:
            pass
    try:
        conn.close()
    except Exception:
        pass
"#;

/// Authenticated direct TCP sender on source device A.
/// - Reads one-time 256-bit token from stdin.
/// - Connects to `(dst_host, dst_port)` with a strict 2.0s timeout (exit 42 on unreachable/refused).
/// - Sends `HELLO <token>\n`, waits for `OK\n`, streams length-prefixed 256KB chunks,
///   sends `(!IQ, 0, total_bytes)`, and waits for `DONE\n`.
pub(super) const DIRECT_SENDER_PY: &str = r#"
import os, socket, struct, subprocess, sys

mode = sys.argv[1]
dst_host = sys.argv[2]
dst_port = int(sys.argv[3])
token = sys.stdin.readline().strip()
if not token:
    sys.stderr.write("missing token\n")
    sys.exit(2)

# Pre-open local source BEFORE dialing so PermissionError cleanly triggers sudo fallback (43)
src_file = None
tar_proc = None
if mode == "file":
    src_path = sys.argv[4]
    try:
        src_file = open(src_path, "rb")
    except PermissionError as e:
        sys.stderr.write(f"permission denied: {e}\n")
        sys.exit(43)
    except OSError as e:
        sys.stderr.write(f"open failed: {e}\n")
        sys.exit(1)

try:
    sock = socket.create_connection((dst_host, dst_port), timeout=2.0)
except OSError as e:
    if src_file is not None:
        src_file.close()
    sys.stderr.write(f"connect failed: {e}\n")
    sys.exit(42)

def recv_line(s, limit=128):
    out = bytearray()
    while len(out) < limit:
        b = s.recv(1)
        if not b:
            raise EOFError("eof waiting reply")
        if b == b"\n":
            return out.decode("utf-8", "replace").strip()
        out.extend(b)
    raise ValueError("reply line too long")

try:
    sock.settimeout(3.0)
    try:
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    except OSError:
        pass
    sock.sendall(f"HELLO {token}\n".encode("utf-8"))
    if recv_line(sock) != "OK":
        raise IOError("handshake rejected")
except Exception as e:
    if src_file is not None:
        src_file.close()
    sock.close()
    sys.stderr.write(f"handshake failed: {e}\n")
    sys.exit(42)

sock.settimeout(120.0)
CHUNK = 256 * 1024
total = 0

try:
    if mode == "file":
        while True:
            buf = src_file.read(CHUNK)
            if not buf:
                break
            sock.sendall(struct.pack("!I", len(buf)))
            sock.sendall(buf)
            total += len(buf)
    elif mode == "tar":
        parent = sys.argv[4]
        names = sys.argv[5:]
        tar_proc = subprocess.Popen(
            ["tar", "-cf", "-", "-C", parent, "--", *names],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env={**os.environ, "LC_ALL": "C"},
        )
        while True:
            buf = tar_proc.stdout.read(CHUNK)
            if not buf:
                break
            sock.sendall(struct.pack("!I", len(buf)))
            sock.sendall(buf)
            total += len(buf)
        err_bytes = tar_proc.stderr.read() if tar_proc.stderr else b""
        rc = tar_proc.wait()
        tar_proc = None
        if rc != 0:
            raise IOError(f"tar create failed ({rc}): {err_bytes.decode('utf-8', 'replace').strip()}")
    else:
        raise ValueError(f"unknown mode: {mode}")

    sock.sendall(struct.pack("!IQ", 0, total))
    if recv_line(sock) != "DONE":
        raise IOError("missing DONE ack from destination")
except Exception as e:
    sys.stderr.write(f"send error: {e}\n")
    sys.exit(1)
finally:
    if src_file is not None:
        try:
            src_file.close()
        except Exception:
            pass
    if tar_proc is not None:
        try:
            tar_proc.terminate()
            tar_proc.wait(timeout=2)
        except Exception:
            pass
    try:
        sock.close()
    except Exception:
        pass
"#;

pub(super) enum DirectTransferPayload<'a> {
    File {
        src_path: &'a str,
        staged_dst_file: &'a str,
    },
    Tar {
        src_parent: &'a str,
        names: &'a [String],
        stage_dst_dir: &'a str,
    },
}

impl TransferManager {
    /// Attempt a high-speed direct TCP transfer from `src_conn` -> `dst_conn` using an ephemeral
    /// token-authenticated channel. Never persists credentials and never commits the destination
    /// path itself (caller performs atomic commit upon `DirectTransferOutcome::Done`).
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn try_direct_remote_to_remote(
        &self,
        job_id: &str,
        src_dev_id: &str,
        src_conn: &Arc<SshConnection>,
        dst_dev_id: &str,
        dst_conn: &Arc<SshConnection>,
        payload: DirectTransferPayload<'_>,
        cancel: &CancellationToken,
    ) -> DirectTransferOutcome {
        let target_host = if src_dev_id == dst_dev_id {
            "127.0.0.1".to_string()
        } else {
            let Some(host) = self.runtime.device_host(dst_dev_id) else {
                return DirectTransferOutcome::Fallback("缺少目标设备地址".into());
            };
            if !is_direct_candidate_host(&host) {
                return DirectTransferOutcome::Fallback("目标地址不支持跨机直连".into());
            }
            host
        };

        // Check both ends have python3 in parallel (1 RTT total)
        let (src_py, dst_py) = tokio::join!(
            remote_has_cmd(src_conn, "python3"),
            remote_has_cmd(dst_conn, "python3"),
        );
        if !src_py || !dst_py {
            return DirectTransferOutcome::Fallback("设备未安装 python3".into());
        }

        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let bind_host = if src_dev_id == dst_dev_id {
            "127.0.0.1"
        } else if target_host.contains(':') {
            "::"
        } else {
            "0.0.0.0"
        };

        let (mode_arg, dst_target_arg) = match &payload {
            DirectTransferPayload::File { staged_dst_file, .. } => ("file", *staged_dst_file),
            DirectTransferPayload::Tar { stage_dst_dir, .. } => ("tar", *stage_dst_dir),
        };

        let dst_cmd = format!(
            "python3 -u -c {} {} {} {}",
            shell_quote(DIRECT_RECEIVER_PY),
            shell_quote(mode_arg),
            shell_quote(dst_target_arg),
            shell_quote(bind_host),
        );

        let mut dst_ch = match dst_conn.open_exec_channel(&dst_cmd).await {
            Ok(ch) => ch,
            Err(err) => return DirectTransferOutcome::Fallback(format!("启动直连监听失败: {err}")),
        };
        let token_line = format!("{token}\n");
        if dst_ch.data(token_line.as_bytes()).await.is_err() {
            let _ = dst_ch.close().await;
            return DirectTransferOutcome::Fallback("发送直连令牌失败".into());
        }
        let _ = dst_ch.eof().await;

        // Wait for `READY <port>` from destination receiver
        let mut stdout_buf = String::new();
        let mut dst_stderr = Vec::new();
        let mut dst_exit: Option<i32> = None;
        let ready_deadline = tokio::time::Instant::now() + RECEIVER_READY_TIMEOUT;
        let mut listen_port: Option<u16> = None;

        while listen_port.is_none() {
            let msg = tokio::select! {
                _ = cancel.cancelled() => {
                    let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, dst_ch.close()).await;
                    return DirectTransferOutcome::Fatal(AppError::Cancelled("传输已取消".into()));
                }
                _ = dst_conn.wait_closed() => {
                    return DirectTransferOutcome::Fatal(AppError::Offline("目标设备 SSH 连接已断开".into()));
                }
                _ = tokio::time::sleep_until(ready_deadline) => {
                    let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, dst_ch.close()).await;
                    return DirectTransferOutcome::Fallback("目标设备启动直连监听超时".into());
                }
                m = dst_ch.wait() => m,
            };
            let Some(msg) = msg else {
                break;
            };
            match msg {
                ChannelMsg::Data { data } => {
                    stdout_buf.push_str(&String::from_utf8_lossy(&data));
                    while let Some(nl) = stdout_buf.find('\n') {
                        let line = stdout_buf[..nl].to_string();
                        stdout_buf.drain(..=nl);
                        if let Some(DirectControlMsg::Ready(p)) = parse_direct_control_line(&line) {
                            listen_port = Some(p);
                            break;
                        }
                    }
                }
                ChannelMsg::ExtendedData { data, ext: 1 } => {
                    if dst_stderr.len() < 4096 {
                        dst_stderr.extend_from_slice(&data);
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => dst_exit = Some(exit_status as i32),
                ChannelMsg::Eof | ChannelMsg::Close => break,
                _ => {}
            }
        }

        let Some(port) = listen_port else {
            let _ = dst_ch.close().await;
            let err_msg = String::from_utf8_lossy(&dst_stderr).trim().to_string();
            return DirectTransferOutcome::Fallback(if err_msg.is_empty() {
                "目标设备直连端口未就绪".into()
            } else {
                format!("目标设备直连端口未就绪: {err_msg}")
            });
        };

        // Launch sender on source device A
        let src_cmd = match &payload {
            DirectTransferPayload::File { src_path, .. } => format!(
                "python3 -u -c {} file {} {} {}",
                shell_quote(DIRECT_SENDER_PY),
                shell_quote(&target_host),
                port,
                shell_quote(src_path),
            ),
            DirectTransferPayload::Tar {
                src_parent, names, ..
            } => {
                let q_names: Vec<String> = names.iter().map(|n| shell_quote(n)).collect();
                format!(
                    "python3 -u -c {} tar {} {} {} {}",
                    shell_quote(DIRECT_SENDER_PY),
                    shell_quote(&target_host),
                    port,
                    shell_quote(src_parent),
                    q_names.join(" "),
                )
            }
        };

        let src_ch = match src_conn.open_exec_channel(&src_cmd).await {
            Ok(ch) => ch,
            Err(err) => {
                let _ = dst_ch.close().await;
                return DirectTransferOutcome::Fallback(format!("启动源设备直连发送失败: {err}"));
            }
        };
        if src_ch.data(token_line.as_bytes()).await.is_err() {
            let _ = src_ch.close().await;
            let _ = dst_ch.close().await;
            return DirectTransferOutcome::Fallback("发送源端直连令牌失败".into());
        }
        let _ = src_ch.eof().await;

        // Drain sender in parallel while reading progress/DONE from receiver
        let cancel_src = cancel.clone();
        let sender_task = tokio::spawn(async move { drain_channel(src_ch, &cancel_src).await });

        let mut speed = SpeedTracker::new();
        let mut connected = false;
        let mut done_bytes: Option<u64> = None;

        loop {
            let msg = tokio::select! {
                _ = cancel.cancelled() => {
                    let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, dst_ch.close()).await;
                    let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, sender_task).await;
                    return DirectTransferOutcome::Fatal(AppError::Cancelled("传输已取消".into()));
                }
                _ = dst_conn.wait_closed() => {
                    let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, sender_task).await;
                    return DirectTransferOutcome::Fatal(AppError::Offline("目标设备 SSH 连接已断开".into()));
                }
                m = dst_ch.wait() => m,
            };
            let Some(msg) = msg else {
                break;
            };
            match msg {
                ChannelMsg::Data { data } => {
                    stdout_buf.push_str(&String::from_utf8_lossy(&data));
                    while let Some(nl) = stdout_buf.find('\n') {
                        let line = stdout_buf[..nl].to_string();
                        stdout_buf.drain(..=nl);
                        match parse_direct_control_line(&line) {
                            Some(DirectControlMsg::Connected) => {
                                connected = true;
                                self.update_job(job_id, |j| {
                                    j.transport_mode = Some("direct".to_string());
                                });
                            }
                            Some(DirectControlMsg::Progress(bytes)) => {
                                if !connected {
                                    connected = true;
                                    self.update_job(job_id, |j| {
                                        j.transport_mode = Some("direct".to_string());
                                    });
                                }
                                self.emit_progress(job_id, bytes, speed.sample(bytes));
                            }
                            Some(DirectControlMsg::Done(bytes)) => {
                                done_bytes = Some(bytes);
                                self.emit_progress(job_id, bytes, speed.sample(bytes));
                            }
                            _ => {}
                        }
                    }
                }
                ChannelMsg::ExtendedData { data, ext: 1 } => {
                    if dst_stderr.len() < 4096 {
                        dst_stderr.extend_from_slice(&data);
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => dst_exit = Some(exit_status as i32),
                ChannelMsg::Eof | ChannelMsg::Close => break,
                _ => {}
            }
        }
        let _ = dst_ch.close().await;

        let sender_res = match sender_task.await {
            Ok(Ok(r)) => r,
            Ok(Err(AppError::Cancelled(msg))) => {
                return DirectTransferOutcome::Fatal(AppError::Cancelled(msg));
            }
            Ok(Err(err)) => {
                return DirectTransferOutcome::Fallback(format!("源设备直连发送中断: {err}"));
            }
            Err(err) => {
                return DirectTransferOutcome::Fallback(format!("直连发送任务异常: {err}"));
            }
        };

        let (src_exit, _src_out, src_err) = sender_res;
        let dst_code = dst_exit.unwrap_or(0);

        if src_exit == 0 && dst_code == 0 {
            if let Some(bytes) = done_bytes {
                return DirectTransferOutcome::Done(bytes);
            }
        }

        if cancel.is_cancelled() {
            return DirectTransferOutcome::Fatal(AppError::Cancelled("传输已取消".into()));
        }

        if src_exit == EXIT_PERM_FALLBACK {
            return DirectTransferOutcome::Fallback("源文件需要提权读取，切换中转路径".into());
        }
        if !connected || src_exit == EXIT_CONNECT_FALLBACK || dst_code == EXIT_CONNECT_FALLBACK {
            return DirectTransferOutcome::Fallback("设备间直连不可达，已自动切换本机中转".into());
        }

        // Even if direct stream dropped mid-transfer (nothing has been committed yet),
        // falling back cleanly to local RAM relay salvages the user's transfer automatically.
        let detail = if !src_err.trim().is_empty() {
            src_err.trim().to_string()
        } else {
            String::from_utf8_lossy(&dst_stderr).trim().to_string()
        };
        DirectTransferOutcome::Fallback(if detail.is_empty() {
            format!("直连传输中断 (src={src_exit}, dst={dst_code})，已自动切换本机中转")
        } else {
            format!("直连传输中断 ({detail})，已自动切换本机中转")
        })
    }
}
