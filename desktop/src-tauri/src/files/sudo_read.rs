use crate::error::{AppError, AppResult};
use crate::files::ops::FileStatInfo;
use crate::files::service::{is_probably_editable, DirListing, FileEntry, TextFileContent};
use crate::ssh::{shell_quote, SshConnection};
use std::time::Duration;

const SUDO_LIST_PY: &str = r#"import os, stat, sys
root = os.path.realpath(sys.argv[1])
sys.stdout.write("R\t" + root + "\0")
with os.scandir(root) as it:
    for e in it:
        try:
            lst = e.stat(follow_symlinks=False)
            is_sym = stat.S_ISLNK(lst.st_mode)
            if is_sym:
                try:
                    st = e.stat(follow_symlinks=True)
                except OSError:
                    st = lst
            else:
                st = lst
            is_dir = 1 if stat.S_ISDIR(st.st_mode) else 0
            mode = stat.S_IMODE(st.st_mode)
            size = 0 if is_dir else int(st.st_size)
            mtime = int(st.st_mtime)
            sys.stdout.write(f"E\t{is_dir}\t{1 if is_sym else 0}\t{mode:o}\t{size}\t{mtime}\t{e.name}\0")
        except OSError:
            pass
"#;

const SUDO_LIST_SH: &str = r#"p="$1"
if command -v python3 >/dev/null 2>&1; then
  exec python3 -c "$2" "$p"
fi
d=$(cd -P -- "$p" 2>/dev/null && pwd) || exit 1
printf 'R\t%s\0' "$d"
find "$d" -maxdepth 1 -mindepth 1 -printf 'F\t%y\t%Y\t%m\t%s\t%T@\t%f\0'
"#;

const SUDO_STAT_SH: &str = r#"p="$1"
stat -L -c '%s %Y' -- "$p" 2>/dev/null || stat -L -f '%z %m' -- "$p" 2>/dev/null
"#;

const SUDO_STAT_ENTRY_PY: &str = r#"import grp, os, pwd, stat, sys
p = sys.argv[1]
lst = os.lstat(p)
is_sym = stat.S_ISLNK(lst.st_mode)
target = ""
if is_sym:
    try:
        target = os.readlink(p)
    except OSError:
        target = ""
    try:
        st = os.stat(p)
    except OSError:
        st = lst
else:
    st = lst
is_dir = 1 if stat.S_ISDIR(st.st_mode) else 0
mode = stat.S_IMODE(lst.st_mode)
size = int(lst.st_size)
mtime = int(lst.st_mtime)
try:
    owner = pwd.getpwuid(lst.st_uid).pw_name
except KeyError:
    owner = str(lst.st_uid)
try:
    group = grp.getgrgid(lst.st_gid).gr_name
except KeyError:
    group = str(lst.st_gid)
sys.stdout.write(f"{is_dir}\t{1 if is_sym else 0}\t{mode:o}\t{size}\t{mtime}\t{owner}\t{group}\t{target}\n")
"#;

const SUDO_STAT_ENTRY_SH: &str = r#"p="$1"; py="$2"
if command -v python3 >/dev/null 2>&1; then
  exec python3 -c "$py" "$p"
fi
is_sym=0; target=""
if [ -L "$p" ]; then is_sym=1; target=$(readlink -- "$p" 2>/dev/null || true); fi
is_dir=0
if [ -d "$p" ]; then is_dir=1; fi
meta=$(stat -c '%a %s %Y %U %G' -- "$p" 2>/dev/null) || exit 1
set -- $meta
printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$is_dir" "$is_sym" "$1" "$2" "$3" "$4" "$5" "$target"
"#;

const SUDO_RANGE_PY: &str = r#"import sys
p, start, length = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
with open(p, "rb") as f:
    if start > 0:
        f.seek(start)
    data = f.read(length)
sys.stdout.buffer.write(data)
"#;

const SUDO_RANGE_SH: &str = r#"p="$1"; start="$2"; len="$3"; py="$4"
if command -v python3 >/dev/null 2>&1; then
  exec python3 -c "$py" "$p" "$start" "$len"
fi
start1=$((start + 1))
tail -c "+$start1" -- "$p" | head -c "$len"
"#;

/// Clean up duplicated error strings such as `Permission denied: Permission denied` from russh-sftp.
pub(crate) fn clean_permission_msg(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some((left, right)) = trimmed.split_once(": ") {
        if left.trim().eq_ignore_ascii_case(right.trim()) {
            return left.trim().to_string();
        }
    }
    trimmed.to_string()
}

fn sudo_prefix(has_password: bool) -> &'static str {
    if has_password {
        "sudo -S -p '' --"
    } else {
        "sudo -n --"
    }
}

fn format_sudo_read_err(action: &str, err_text: &str, exit_code: i32, has_pw: bool) -> AppError {
    let cleaned = err_text.trim();
    let lower = cleaned.to_ascii_lowercase();
    if !has_pw && (lower.contains("password") || lower.contains("sudo")) {
        return AppError::PermissionDenied(format!(
            "无权{action}，当前设备未保存密码（请填写设备密码或配置免密 sudo）"
        ));
    }
    AppError::PermissionDenied(format!(
        "sudo 提权{action}失败: {}",
        if cleaned.is_empty() {
            format!("exit {exit_code}")
        } else {
            cleaned.to_string()
        }
    ))
}

async fn run_sudo_raw(
    conn: &SshConnection,
    device_pw: Option<&str>,
    args: &[&str],
    action_label: &str,
    max_stdout: usize,
    timeout: Duration,
) -> AppResult<Vec<u8>> {
    let pw = device_pw.filter(|p| !p.is_empty());
    let quoted: Vec<String> = args.iter().map(|a| shell_quote(a)).collect();
    let cmd = format!("{} {}", sudo_prefix(pw.is_some()), quoted.join(" "));
    let stdin_line = pw.map(|p| format!("{p}\n"));

    let out = conn
        .exec_with_stdin(
            &cmd,
            stdin_line.as_deref().map(str::as_bytes),
            max_stdout,
            8192,
            timeout,
        )
        .await
        .map_err(|e| match e {
            AppError::Timeout(_) => AppError::Timeout(format!("sudo 提权{action_label}超时")),
            other => other,
        })?;

    if out.exit_code != 0 {
        return Err(format_sudo_read_err(
            action_label,
            &out.stderr,
            out.exit_code,
            pw.is_some(),
        ));
    }
    Ok(out.stdout)
}

/// Parse NUL-delimited output produced by `SUDO_LIST_PY` (`E\t...`) or GNU `find` (`F\t...`).
pub(crate) fn parse_sudo_dir_listing(fallback_path: &str, raw: &[u8]) -> AppResult<DirListing> {
    let mut resolved = fallback_path.to_string();
    let mut parsed_entries: Vec<(bool, bool, u32, u64, i64, String)> = Vec::new();

    for rec in raw.split(|&b| b == 0) {
        if rec.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(rec);
        let mut parts = line.splitn(7, '\t');
        match parts.next() {
            Some("R") => {
                if let Some(root) = parts.next() {
                    let trimmed = root.trim();
                    if !trimmed.is_empty() {
                        resolved = trimmed.to_string();
                    }
                }
            }
            Some("E") => {
                let is_dir = parts.next().map(|s| s == "1").unwrap_or(false);
                let is_symlink = parts.next().map(|s| s == "1").unwrap_or(false);
                let mode = parts
                    .next()
                    .and_then(|s| u32::from_str_radix(s.trim(), 8).ok())
                    .unwrap_or(0o644)
                    & 0o7777;
                let size = parts
                    .next()
                    .and_then(|s| s.trim().parse::<u64>().ok())
                    .unwrap_or(0);
                let mtime = parts
                    .next()
                    .and_then(|s| s.trim().parse::<i64>().ok())
                    .unwrap_or(0);
                let name = match parts.next() {
                    Some(n) if !n.is_empty() && n != "." && n != ".." => n.to_string(),
                    _ => continue,
                };
                parsed_entries.push((is_dir, is_symlink, mode, size, mtime, name));
            }
            Some("F") => {
                let raw_type = parts.next().unwrap_or("");
                let deref_type = parts.next().unwrap_or("");
                let is_symlink = raw_type == "l";
                let is_dir = deref_type == "d" || (!is_symlink && raw_type == "d");
                let mode = parts
                    .next()
                    .and_then(|s| u32::from_str_radix(s.trim(), 8).ok())
                    .unwrap_or(0o644)
                    & 0o7777;
                let raw_size = parts
                    .next()
                    .and_then(|s| s.trim().parse::<u64>().ok())
                    .unwrap_or(0);
                let size = if is_dir { 0 } else { raw_size };
                let mtime = parts
                    .next()
                    .and_then(|s| s.trim().split('.').next())
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(0);
                let name = match parts.next() {
                    Some(n) if !n.is_empty() && n != "." && n != ".." => n.to_string(),
                    _ => continue,
                };
                parsed_entries.push((is_dir, is_symlink, mode, size, mtime, name));
            }
            _ => {}
        }
    }

    let mut entries: Vec<FileEntry> = parsed_entries
        .into_iter()
        .map(|(is_dir, is_symlink, mode, size, mtime, name)| {
            let full = if resolved == "/" {
                format!("/{name}")
            } else {
                format!("{}/{}", resolved.trim_end_matches('/'), name)
            };
            FileEntry {
                editable: !is_dir && is_probably_editable(&name, size),
                name,
                path: full,
                is_dir,
                is_symlink,
                size: if is_dir { 0 } else { size },
                mtime,
                mode,
            }
        })
        .collect();

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(DirListing {
        resolved_path: resolved,
        entries,
    })
}

/// List a remote directory with `sudo` when regular SFTP `read_dir` hits `Permission denied`.
pub(crate) async fn list_remote_dir_sudo(
    conn: &SshConnection,
    device_pw: Option<&str>,
    resolved_path: &str,
) -> AppResult<DirListing> {
    let stdout = run_sudo_raw(
        conn,
        device_pw,
        &["sh", "-c", SUDO_LIST_SH, "_", resolved_path, SUDO_LIST_PY],
        "读取目录",
        16 * 1024 * 1024,
        Duration::from_secs(20),
    )
    .await?;
    parse_sudo_dir_listing(resolved_path, &stdout)
}

/// Stat `(size, mtime)` of a remote file via `sudo` (follows symlinks).
pub(crate) async fn stat_remote_file_sudo(
    conn: &SshConnection,
    device_pw: Option<&str>,
    resolved_path: &str,
) -> AppResult<(u64, i64)> {
    let stdout = run_sudo_raw(
        conn,
        device_pw,
        &["sh", "-c", SUDO_STAT_SH, "_", resolved_path],
        "读取文件属性",
        256,
        Duration::from_secs(12),
    )
    .await?;
    let text = String::from_utf8_lossy(&stdout);
    let mut parts = text.split_whitespace();
    let size = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or_else(|| AppError::Io("sudo 读取远端文件大小失败".into()))?;
    let mtime = parts
        .next()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    Ok((size, mtime))
}

/// Read full stat metadata (for File Properties modal) via `sudo`.
pub(crate) async fn stat_remote_entry_sudo(
    conn: &SshConnection,
    device_pw: Option<&str>,
    resolved_path: &str,
) -> AppResult<FileStatInfo> {
    let stdout = run_sudo_raw(
        conn,
        device_pw,
        &[
            "sh",
            "-c",
            SUDO_STAT_ENTRY_SH,
            "_",
            resolved_path,
            SUDO_STAT_ENTRY_PY,
        ],
        "读取文件属性",
        4096,
        Duration::from_secs(12),
    )
    .await?;
    let line = String::from_utf8_lossy(&stdout);
    let line = line.trim_end_matches(['\r', '\n']);
    let mut parts = line.splitn(8, '\t');
    let is_dir = parts.next().map(|s| s == "1").unwrap_or(false);
    let is_symlink = parts.next().map(|s| s == "1").unwrap_or(false);
    let mode = parts
        .next()
        .and_then(|s| u32::from_str_radix(s.trim(), 8).ok())
        .unwrap_or(0)
        & 0o7777;
    let size = parts
        .next()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let mtime = parts
        .next()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(0);
    let owner = parts
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let group = parts
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let symlink_target = parts
        .next()
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let name = resolved_path
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("/")
        .to_string();

    Ok(FileStatInfo {
        path: resolved_path.to_string(),
        name,
        is_dir,
        is_symlink,
        symlink_target,
        size,
        mtime,
        mode,
        owner,
        group,
    })
}

/// Read a remote UTF-8 text file via `sudo` (bounded by `max_bytes`).
pub(crate) async fn read_remote_text_sudo(
    conn: &SshConnection,
    device_pw: Option<&str>,
    resolved_path: &str,
    max_bytes: u64,
) -> AppResult<TextFileContent> {
    let (size, mtime) = stat_remote_file_sudo(conn, device_pw, resolved_path).await?;
    if size > max_bytes {
        return Err(AppError::InvalidInput(
            "文件超过 4 MB，暂不支持直接在线编辑".into(),
        ));
    }
    let bytes = run_sudo_raw(
        conn,
        device_pw,
        &["cat", "--", resolved_path],
        "读取文件",
        (max_bytes as usize).saturating_add(1),
        Duration::from_secs(20),
    )
    .await?;
    if bytes.len() as u64 > max_bytes {
        return Err(AppError::InvalidInput(
            "文件超过 4 MB，暂不支持直接在线编辑".into(),
        ));
    }
    if bytes.iter().take(4096).any(|&b| b == 0) {
        return Err(AppError::InvalidInput(
            "检测到二进制文件，无法以文本编辑".into(),
        ));
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| AppError::InvalidInput("文件不是有效的 UTF-8 文本".into()))?;
    Ok(TextFileContent {
        path: resolved_path.to_string(),
        size: content.len() as u64,
        content,
        mtime,
    })
}

/// Read the tail of a remote log file (or full gzip archive up to 16 MB) via `sudo`.
pub(crate) async fn read_remote_tail_sudo(
    conn: &SshConnection,
    device_pw: Option<&str>,
    resolved_path: &str,
    max_bytes: u64,
    is_gz: bool,
) -> AppResult<(Vec<u8>, u64, u64)> {
    let (total, _mtime) = stat_remote_file_sudo(conn, device_pw, resolved_path).await?;
    if is_gz {
        const MAX_GZ_BYTES: usize = 16 * 1024 * 1024;
        let bytes = run_sudo_raw(
            conn,
            device_pw,
            &["head", "-c", "16777216", "--", resolved_path],
            "读取压缩日志",
            MAX_GZ_BYTES,
            Duration::from_secs(25),
        )
        .await?;
        return Ok((bytes, total, 0));
    }

    let start = total.saturating_sub(max_bytes);
    let len = total.saturating_sub(start).min(max_bytes);
    if len == 0 {
        return Ok((Vec::new(), total, start));
    }
    let bytes = read_remote_range_sudo(conn, device_pw, resolved_path, start, len).await?;
    Ok((bytes, total, start))
}

/// Read an exact byte slice `[start, start + len)` from a remote file via `sudo`.
pub(crate) async fn read_remote_range_sudo(
    conn: &SshConnection,
    device_pw: Option<&str>,
    resolved_path: &str,
    start: u64,
    len: u64,
) -> AppResult<Vec<u8>> {
    if len == 0 {
        return Ok(Vec::new());
    }
    let start_s = start.to_string();
    let len_s = len.to_string();
    run_sudo_raw(
        conn,
        device_pw,
        &[
            "sh",
            "-c",
            SUDO_RANGE_SH,
            "_",
            resolved_path,
            &start_s,
            &len_s,
            SUDO_RANGE_PY,
        ],
        "读取日志片段",
        (len as usize).min(32 * 1024 * 1024),
        Duration::from_secs(25),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_duplicated_permission_denied_message() {
        assert_eq!(
            clean_permission_msg("Permission denied: Permission denied"),
            "Permission denied"
        );
        assert_eq!(clean_permission_msg("Permission denied"), "Permission denied");
        assert_eq!(
            clean_permission_msg("SFTP error: Permission denied"),
            "SFTP error: Permission denied"
        );
    }

    #[test]
    fn parses_python_sudo_dir_listing_with_spaces_and_symlinks() {
        let raw = concat!(
            "R\t/home/robot/workspace/camera_node/stream/logs/2026-12-16\0",
            "E\t0\t0\t640\t12345\t1765843200\tstream server.log\0",
            "E\t1\t1\t755\t0\t1765843210\tlatest_link\0",
            "E\t0\t0\t600\t99\t1765843100\tapp.bin\0",
        )
        .as_bytes();

        let listing = parse_sudo_dir_listing("/fallback", raw).unwrap();
        assert_eq!(
            listing.resolved_path,
            "/home/robot/workspace/camera_node/stream/logs/2026-12-16"
        );
        assert_eq!(listing.entries.len(), 3);
        // Directories sort first
        assert_eq!(listing.entries[0].name, "latest_link");
        assert!(listing.entries[0].is_dir);
        assert!(listing.entries[0].is_symlink);
        assert_eq!(listing.entries[0].mode, 0o755);
        assert_eq!(listing.entries[0].size, 0);

        assert_eq!(listing.entries[1].name, "app.bin");
        assert!(!listing.entries[1].editable);
        assert_eq!(listing.entries[1].mode, 0o600);

        assert_eq!(listing.entries[2].name, "stream server.log");
        assert!(listing.entries[2].editable);
        assert_eq!(listing.entries[2].size, 12345);
        assert_eq!(
            listing.entries[2].path,
            "/home/robot/workspace/camera_node/stream/logs/2026-12-16/stream server.log"
        );
    }

    #[test]
    fn parses_gnu_find_sudo_dir_listing_fallback() {
        let raw = concat!(
            "R\t/var/log/protected\0",
            "F\td\td\t700\t4096\t1765843200.1234\tsubdir\0",
            "F\tf\tf\t640\t512\t1765843205.987\tkernel.log\0",
            "F\tl\td\t755\t12\t1765843210.0\tlinkdir\0",
        )
        .as_bytes();

        let listing = parse_sudo_dir_listing("/fallback", raw).unwrap();
        assert_eq!(listing.resolved_path, "/var/log/protected");
        assert_eq!(listing.entries.len(), 3);
        assert_eq!(listing.entries[0].name, "linkdir");
        assert!(listing.entries[0].is_dir && listing.entries[0].is_symlink);
        assert_eq!(listing.entries[1].name, "subdir");
        assert!(listing.entries[1].is_dir && !listing.entries[1].is_symlink);
        assert_eq!(listing.entries[1].mode, 0o700);
        assert_eq!(listing.entries[2].name, "kernel.log");
        assert_eq!(listing.entries[2].size, 512);
        assert_eq!(listing.entries[2].mtime, 1765843205);
    }
}
