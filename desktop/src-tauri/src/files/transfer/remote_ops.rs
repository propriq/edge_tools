use super::model::is_permission_error;
use crate::error::{AppError, AppResult};
use crate::ssh::{shell_quote, SshConnection};
use russh::ChannelMsg;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// ==================================================================
// Remote Atomic Commit, Auto-Sudo, and Helper Primitives
// ==================================================================

pub(super) async fn remote_has_cmd(conn: &SshConnection, cmd: &str) -> bool {
    conn.exec(
        &format!("command -v {} >/dev/null 2>&1", shell_quote(cmd)),
        Duration::from_secs(5),
    )
    .await
    .is_ok_and(|o| o.exit_code == 0)
}

pub(super) async fn probe_remote_dir_writable(conn: &SshConnection, remote_dir: &str) -> bool {
    let cmd = format!(
        "mkdir -p -- {d} 2>/dev/null && test -w {d}",
        d = shell_quote(remote_dir)
    );
    conn.exec(&cmd, Duration::from_secs(6))
        .await
        .is_ok_and(|o| o.exit_code == 0)
}

pub(super) async fn estimate_remote_bytes(conn: &SshConnection, paths: &[String]) -> u64 {
    let quoted: Vec<String> = paths.iter().map(|p| shell_quote(p)).collect();
    let cmd = format!(
        "du -sb -- {} 2>/dev/null | awk '{{s+=$1}} END {{print s+0}}'",
        quoted.join(" ")
    );
    conn.exec(&cmd, Duration::from_secs(6))
        .await
        .ok()
        .filter(|o| o.exit_code == 0)
        .and_then(|o| o.stdout.trim().parse::<u64>().ok())
        .unwrap_or(0)
}

/// Wrap a remote shell command with `nice -n 10` when available so bulk streaming/extracting
/// yields CPU cleanly to interactive SSH terminals and real-time robot workloads.
pub(super) fn wrap_low_priority_cmd(cmd: &str) -> String {
    format!(
        "if command -v nice >/dev/null 2>&1; then exec nice -n 10 sh -c {c}; else exec sh -c {c}; fi",
        c = shell_quote(cmd)
    )
}

/// Best-effort remote disk free-space check (`df -Pk`).
/// Only rejects when `required_bytes >= 10 MB` and `df` unambiguously reports insufficient space.
pub(super) async fn check_remote_free_space(
    conn: &SshConnection,
    remote_dir: &str,
    required_bytes: u64,
) -> AppResult<()> {
    const MIN_CHECK_BYTES: u64 = 10 * 1024 * 1024;
    if required_bytes < MIN_CHECK_BYTES {
        return Ok(());
    }
    let cmd = format!(
        "d={d}; while [ ! -e \"$d\" ] && [ \"$d\" != \"/\" ] && [ -n \"$d\" ]; do d=$(dirname -- \"$d\"); done; df -Pk -- \"${{d:-/}}\" 2>/dev/null | awk 'NR==2 {{print $4}}'",
        d = shell_quote(remote_dir)
    );
    let Ok(out) = conn.exec(&cmd, Duration::from_secs(5)).await else {
        return Ok(());
    };
    if out.exit_code != 0 {
        return Ok(());
    }
    let Some(avail_kb) = out.stdout.trim().parse::<u64>().ok() else {
        return Ok(());
    };
    let avail_bytes = avail_kb.saturating_mul(1024);
    if avail_bytes > 0 && required_bytes > avail_bytes {
        let req_mb = (required_bytes as f64) / (1024.0 * 1024.0);
        let avail_mb = (avail_bytes as f64) / (1024.0 * 1024.0);
        return Err(AppError::Io(format!(
            "目标目录可用空间不足：需要 {:.0} MB，当前仅剩 {:.0} MB（{}）",
            req_mb.ceil(),
            avail_mb.floor(),
            remote_dir
        )));
    }
    Ok(())
}

/// Pre-create a hidden same-filesystem staging file or directory inside `dst_dir` owned by the
/// SSH login user via `sudo`, so 100 GB sudo uploads stream directly onto the target partition
/// without ever touching `/tmp` (often tiny tmpfs) or doing a 100 GB cross-partition copy.
pub(super) async fn prepare_sudo_staged_path(
    conn: &SshConnection,
    device_pw: Option<&str>,
    dst_dir: &str,
    staged_path: &str,
    is_dir: bool,
) -> AppResult<()> {
    let uid_out = conn.exec("id -u && id -g", Duration::from_secs(5)).await?;
    let mut lines = uid_out.stdout.lines();
    let uid = lines.next().unwrap_or("").trim();
    let gid = lines.next().unwrap_or("").trim();
    if uid.is_empty() || gid.is_empty() || !uid.chars().all(|c| c.is_ascii_digit()) {
        return Err(AppError::Io("无法获取远端当前用户 UID/GID".into()));
    }
    let owner = format!("{uid}:{gid}");
    let script = if is_dir {
        r#"mkdir -p -- "$1" "$2" && chown "$3" -- "$2" && chmod 700 -- "$2""#
    } else {
        r#"mkdir -p -- "$1" && : > "$2" && chown "$3" -- "$2" && chmod 600 -- "$2""#
    };
    exec_remote_sudo_script(
        conn,
        device_pw,
        script,
        &[dst_dir, staged_path, &owner],
        Duration::from_secs(15),
    )
    .await
}

#[allow(dead_code)]
pub(super) async fn cleanup_remote_path(conn: &SshConnection, path: &str) {
    cleanup_remote_path_maybe_sudo(conn, path, None, false).await;
}

/// Bounded timeout for closing/joining SSH channels on cancel or error paths so a hung or
/// half-open remote session can never stall transfer cleanup or hold semaphore permits.
pub(super) const CANCEL_CLEANUP_TIMEOUT: Duration = Duration::from_millis(500);

pub(super) async fn cleanup_remote_path_maybe_sudo(
    conn: &SshConnection,
    path: &str,
    device_pw: Option<&str>,
    use_sudo: bool,
) {
    if !path.contains(".edge-tools-") && !path.starts_with("/tmp/edge-tools-") {
        return;
    }
    // Detach deletion in background so cancelling a 100k-file transfer never stalls or leaves
    // partial directories behind due to a short exec timeout.
    let script = r#"(rm -rf -- "$1" >/dev/null 2>&1 </dev/null &)"#;
    if use_sudo {
        let _ = exec_remote_sudo_script(conn, device_pw, script, &[path], Duration::from_secs(10)).await;
    } else {
        let cmd = format!("sh -c {} _ {}", shell_quote(script), shell_quote(path));
        let _ = conn.exec(&cmd, Duration::from_secs(10)).await;
    }
}

/// Fire-and-forget remote staging cleanup used on cancellation paths so releasing endpoint
/// concurrency slots never blocks waiting on an SSH round-trip to a busy/stalled device.
pub(super) fn spawn_cleanup_remote_path_maybe_sudo(
    conn: &std::sync::Arc<SshConnection>,
    path: &str,
    device_pw: Option<&str>,
    use_sudo: bool,
) {
    if !path.contains(".edge-tools-") && !path.starts_with("/tmp/edge-tools-") {
        return;
    }
    let conn = std::sync::Arc::clone(conn);
    let path = path.to_string();
    let pw = device_pw.map(ToString::to_string);
    tokio::spawn(async move {
        cleanup_remote_path_maybe_sudo(&conn, &path, pw.as_deref(), use_sudo).await;
    });
}

pub(super) struct ChannelDrainOutcome {
    pub(super) exit_code: i32,
    pub(super) stdout: String,
    pub(super) stderr: String,
}

pub(super) struct ChannelDrain {
    pub(super) remote_closed: CancellationToken,
    pub(super) handle: tokio::task::JoinHandle<AppResult<ChannelDrainOutcome>>,
}

/// Keep the trailing `cap` bytes so a burst of benign warnings (e.g. `tar` timestamp
/// warnings on clock-skewed edge devices) never truncates a fatal error printed at the end.
pub(super) fn append_bounded_tail(buf: &mut Vec<u8>, data: &[u8], cap: usize) {
    if cap == 0 || data.is_empty() {
        return;
    }
    if data.len() >= cap {
        buf.clear();
        buf.extend_from_slice(&data[data.len() - cap..]);
        return;
    }
    let overflow = (buf.len() + data.len()).saturating_sub(cap);
    if overflow > 0 {
        buf.drain(..overflow);
    }
    buf.extend_from_slice(data);
}

/// Continuously drain an SSH channel's incoming messages (`stdout`, `stderr`, `ExitStatus`,
/// `Close`). Must be polled concurrently whenever streaming large writes into an exec channel:
/// `russh`'s session event loop awaits `chan.send(ExtendedData).await` on a 100-slot bounded
/// channel, so unread stderr/stdout will stall the session loop, stop TCP reads and
/// `WindowAdjust` handling, and deadlock `data_bytes()`.
pub(super) async fn drain_channel_read_half(
    mut read_half: russh::ChannelReadHalf,
    cancel: &CancellationToken,
) -> AppResult<ChannelDrainOutcome> {
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code = 0i32;
    let mut saw_exit_status = false;

    loop {
        let msg = if saw_exit_status {
            // Once exit-status arrives, OpenSSH sends ChannelMsg::Close immediately after.
            // Bound the wait so non-standard servers that wait for client Close never hang.
            tokio::select! {
                _ = cancel.cancelled() => {
                    return Err(AppError::Cancelled("传输已取消".into()));
                }
                _ = tokio::time::sleep(Duration::from_millis(500)) => break,
                m = read_half.wait() => m,
            }
        } else {
            tokio::select! {
                _ = cancel.cancelled() => {
                    return Err(AppError::Cancelled("传输已取消".into()));
                }
                m = read_half.wait() => m,
            }
        };
        let Some(msg) = msg else {
            break;
        };
        match msg {
            ChannelMsg::Data { data } => {
                append_bounded_tail(&mut stdout, &data, 8192);
            }
            ChannelMsg::ExtendedData { data, ext: 1 } => {
                append_bounded_tail(&mut stderr, &data, 8192);
            }
            ChannelMsg::ExitStatus { exit_status } => {
                exit_code = exit_status as i32;
                saw_exit_status = true;
            }
            ChannelMsg::Close => break,
            _ => {}
        }
    }

    Ok(ChannelDrainOutcome {
        exit_code,
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    })
}

pub(super) fn spawn_channel_drain(
    read_half: russh::ChannelReadHalf,
    cancel: CancellationToken,
) -> ChannelDrain {
    let remote_closed = CancellationToken::new();
    let remote_closed_signal = remote_closed.clone();
    let handle = tokio::spawn(async move {
        let res = drain_channel_read_half(read_half, &cancel).await;
        remote_closed_signal.cancel();
        res
    });
    ChannelDrain {
        remote_closed,
        handle,
    }
}

pub(super) async fn drain_channel(
    channel: russh::Channel<russh::client::Msg>,
    cancel: &CancellationToken,
) -> AppResult<(i32, String, String)> {
    let (read_half, write_half) = channel.split();
    let res = drain_channel_read_half(read_half, cancel).await;
    let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, write_half.close()).await;
    let out = res?;
    Ok((out.exit_code, out.stdout, out.stderr))
}

async fn exec_remote_sudo_script(
    conn: &SshConnection,
    device_pw: Option<&str>,
    script: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<()> {
    let quoted_args: Vec<String> = args.iter().map(|a| shell_quote(a)).collect();
    let sudo_prefix = if device_pw.is_some() {
        "sudo -S -p '' --"
    } else {
        "sudo -n --"
    };
    let cmd = format!(
        "{sudo_prefix} sh -c {} _ {}",
        shell_quote(script),
        quoted_args.join(" ")
    );

    let fut = async {
        let mut channel = conn.open_exec_channel(&cmd).await?;
        if let Some(pw) = device_pw {
            let line = format!("{pw}\n");
            let _ = channel.data(line.as_bytes()).await;
        }
        let _ = channel.eof().await;

        let mut stderr = Vec::new();
        let mut exit_code = 0i32;
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::ExtendedData { data, ext: 1 } => {
                    if stderr.len() < 8192 {
                        stderr.extend_from_slice(&data);
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => exit_code = exit_status as i32,
                ChannelMsg::Eof | ChannelMsg::Close => break,
                _ => {}
            }
        }
        let _ = channel.close().await;

        if exit_code != 0 {
            let err_text = String::from_utf8_lossy(&stderr).trim().to_string();
            if device_pw.is_none()
                && (err_text.to_ascii_lowercase().contains("password")
                    || err_text.to_ascii_lowercase().contains("sudo"))
            {
                return Err(AppError::PermissionDenied(
                    "目标目录需要 sudo 权限，当前设备未保存密码（请填写设备密码或配置免密 sudo）"
                        .into(),
                ));
            }
            return Err(AppError::PermissionDenied(format!(
                "sudo 提权落盘失败: {}",
                if err_text.is_empty() {
                    format!("exit {exit_code}")
                } else {
                    err_text
                }
            )));
        }
        Ok(())
    };

    tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| AppError::Timeout("sudo 落盘超时".into()))?
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn remote_commit_staged_file(
    conn: &SshConnection,
    device_pw: Option<&str>,
    staged: &str,
    dst_dir: &str,
    target: &str,
    mode: u32,
    mtime_secs: Option<i64>,
    prefer_sudo: bool,
) -> AppResult<()> {
    let mode_str = format!("{:04o}", mode & 0o7777);
    let mtime_str = mtime_secs
        .filter(|&t| t > 0)
        .map(|t| format!("@{t}"))
        .unwrap_or_default();
    let script = r#"mkdir -p -- "$1" && chmod "$4" -- "$2" && { [ -z "$5" ] || touch -d "$5" -- "$2" 2>/dev/null || true; } && mv -f -- "$2" "$3""#;

    if !prefer_sudo {
        let cmd = format!(
            "sh -c {} _ {} {} {} {} {}",
            shell_quote(script),
            shell_quote(dst_dir),
            shell_quote(staged),
            shell_quote(target),
            shell_quote(&mode_str),
            shell_quote(&mtime_str)
        );
        let out = conn.exec(&cmd, Duration::from_secs(20)).await?;
        if out.exit_code == 0 {
            return Ok(());
        }
        if !is_permission_error(&out.stderr) {
            return Err(AppError::Io(format!(
                "原子提交目标文件失败: {}",
                out.stderr.trim()
            )));
        }
    }

    exec_remote_sudo_script(
        conn,
        device_pw,
        script,
        &[dst_dir, staged, target, &mode_str, &mtime_str],
        Duration::from_secs(30),
    )
    .await
}

pub(super) async fn remote_commit_staged_entries(
    conn: &SshConnection,
    device_pw: Option<&str>,
    stage_dir: &str,
    dst_dir: &str,
    top_names: &[String],
    prefer_sudo: bool,
) -> AppResult<()> {
    let tok = Uuid::new_v4().simple().to_string();
    // Positional args: $1 = stage_dir, $2 = dst_dir, $3 = tok, $4.. = entry names
    let script = r#"
set -e
stage="$1"
dst="$2"
tok="$3"
shift 3
mkdir -p -- "$dst"
for name in "$@"; do
  s="$stage/$name"
  t="$dst/$name"
  [ -e "$s" ] || [ -L "$s" ] || continue
  if [ ! -e "$t" ] && [ ! -L "$t" ]; then
    mv -- "$s" "$t"
  elif [ ! -d "$s" ] && [ ! -d "$t" ]; then
    mv -f -- "$s" "$t"
  else
    bak="${t}.edge-tools-old-${tok}"
    mv -- "$t" "$bak"
    if mv -- "$s" "$t"; then
      (rm -rf -- "$bak" >/dev/null 2>&1 </dev/null &)
    else
      mv -- "$bak" "$t" || true
      exit 1
    fi
  fi
done
(rm -rf -- "$stage" >/dev/null 2>&1 </dev/null &)
"#;

    let mut args_owned: Vec<String> = Vec::with_capacity(3 + top_names.len());
    args_owned.push(stage_dir.to_string());
    args_owned.push(dst_dir.to_string());
    args_owned.push(tok);
    args_owned.extend(top_names.iter().cloned());
    let arg_refs: Vec<&str> = args_owned.iter().map(String::as_str).collect();

    if !prefer_sudo {
        let quoted_args: Vec<String> = arg_refs.iter().map(|a| shell_quote(a)).collect();
        let cmd = format!(
            "sh -c {} _ {}",
            shell_quote(script),
            quoted_args.join(" ")
        );
        let out = conn.exec(&cmd, Duration::from_secs(60)).await?;
        if out.exit_code == 0 {
            return Ok(());
        }
        if !is_permission_error(&out.stderr) {
            return Err(AppError::Io(format!(
                "目录原子落盘失败: {}",
                out.stderr.trim()
            )));
        }
    }

    exec_remote_sudo_script(conn, device_pw, script, &arg_refs, Duration::from_secs(60)).await
}
