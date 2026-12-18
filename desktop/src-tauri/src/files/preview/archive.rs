use super::model::{ArchiveEntryItem, ArchiveListResult};
use crate::error::{AppError, AppResult};
use crate::files::service::{resolve_local, resolve_remote, FileEndpoint};
use crate::runtime::{DeviceRuntimeManager, DeviceTransport};
use crate::ssh::{shell_quote, SshConnection};
use russh_sftp::protocol::OpenFlags;
use std::io::{BufRead, BufReader, Read, SeekFrom};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const MAX_ARCHIVE_ENTRIES: usize = 2000;
const ZIP_TAIL_PROBE_BYTES: u64 = 64 * 1024;
/// Compressed TAR archives have no central directory; scanning >128 MiB on an embedded board
/// would decompress the whole archive and peg remote CPU.
const REMOTE_COMPRESSED_TAR_MAX_BYTES: u64 = 128 * 1024 * 1024;

pub fn detect_archive_type(name: &str) -> &'static str {
    let lower = name.trim().to_ascii_lowercase();
    if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        "tar.gz"
    } else if lower.ends_with(".tar.bz2") || lower.ends_with(".tbz2") {
        "tar.bz2"
    } else if lower.ends_with(".tar.xz") || lower.ends_with(".txz") {
        "tar.xz"
    } else if lower.ends_with(".tar.zst") || lower.ends_with(".tzst") {
        "tar.zst"
    } else if lower.ends_with(".zip") || lower.ends_with(".whl") || lower.ends_with(".jar") {
        "zip"
    } else if lower.ends_with(".tar") {
        "tar"
    } else if lower.ends_with(".7z") {
        "7z"
    } else if lower.ends_with(".rar") {
        "rar"
    } else if lower.ends_with(".deb") {
        "deb"
    } else if lower.ends_with(".gz") {
        "gz"
    } else if lower.ends_with(".bz2") {
        "bz2"
    } else if lower.ends_with(".xz") {
        "xz"
    } else if lower.ends_with(".zst") {
        "zst"
    } else {
        "archive"
    }
}

pub async fn list_archive_entries(
    runtime: &DeviceRuntimeManager,
    endpoint: &FileEndpoint,
    path: &str,
) -> AppResult<ArchiveListResult> {
    match endpoint {
        FileEndpoint::Local => {
            let resolved = resolve_local(path);
            tokio::task::spawn_blocking(move || list_local_archive(&resolved))
                .await
                .map_err(|e| AppError::Io(format!("读取压缩包目录任务失败: {e}")))?
        }
        FileEndpoint::Device { device_id } => {
            let (transport, epoch) = runtime
                .get_transport(device_id, Duration::from_secs(20))
                .await?;
            match transport {
                DeviceTransport::Local => {
                    let resolved = resolve_local(path);
                    tokio::task::spawn_blocking(move || list_local_archive(&resolved))
                        .await
                        .map_err(|e| AppError::Io(format!("读取压缩包目录任务失败: {e}")))?
                }
                DeviceTransport::Ssh(conn) => {
                    let res = list_remote_archive(&conn, path).await;
                    match res {
                        Ok(ok) => {
                            runtime.mark_synced(device_id, epoch);
                            Ok(ok)
                        }
                        Err(err) => {
                            conn.maybe_reset_sftp_on_error(&err).await;
                            if conn.is_closed() {
                                runtime.report_transport_drop(device_id, epoch, err.to_string());
                            }
                            Err(err)
                        }
                    }
                }
                #[cfg(test)]
                DeviceTransport::Mock { .. } => Ok(ArchiveListResult {
                    archive_type: "zip".into(),
                    entries: Vec::new(),
                    total_count: 0,
                    truncated: false,
                    total_uncompressed_bytes: 0,
                    note: None,
                }),
            }
        }
    }
}

fn list_local_archive(path: &Path) -> AppResult<ArchiveListResult> {
    if !path.is_file() {
        return Err(AppError::NotFound(format!("压缩包不存在: {}", path.display())));
    }
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let kind = detect_archive_type(name);

    match kind {
        "zip" => list_local_zip(path, kind),
        "tar" => list_local_tar(path, kind, false),
        "tar.gz" => list_local_tar(path, kind, true),
        "gz" => {
            let meta = std::fs::metadata(path)?;
            let inner = name.strip_suffix(".gz").unwrap_or(name).to_string();
            Ok(ArchiveListResult {
                archive_type: kind.into(),
                entries: vec![ArchiveEntryItem {
                    path: inner,
                    is_dir: false,
                    size: meta.len(),
                    compressed_size: Some(meta.len()),
                    mtime: None,
                }],
                total_count: 1,
                truncated: false,
                total_uncompressed_bytes: meta.len(),
                note: Some("单文件 GZIP 压缩包（日志文件可在主日志画布直接打开查看）".into()),
            })
        }
        "tar.bz2" | "tar.xz" | "tar.zst" => list_local_cli_tar(path, kind),
        "deb" | "7z" | "rar" => list_local_cli_other(path, kind),
        _ => Ok(ArchiveListResult {
            archive_type: kind.into(),
            entries: Vec::new(),
            total_count: 0,
            truncated: false,
            total_uncompressed_bytes: 0,
            note: Some("此压缩格式暂不支持内置目录列举，可直接就地解压或用本机应用打开。".into()),
        }),
    }
}

fn list_local_zip(path: &Path, kind: &str) -> AppResult<ArchiveListResult> {
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| AppError::Io(format!("读取 ZIP 索引失败（可能已损坏或格式不支持）: {e}")))?;
    let total_count = archive.len();
    let mut entries = Vec::with_capacity(total_count.min(MAX_ARCHIVE_ENTRIES));
    let mut total_uncompressed = 0u64;

    for i in 0..total_count {
        if let Ok(entry) = archive.by_index_raw(i) {
            total_uncompressed = total_uncompressed.saturating_add(entry.size());
            if entries.len() < MAX_ARCHIVE_ENTRIES {
                let mtime = entry.last_modified().map(|dt| {
                    format!(
                        "{:04}-{:02}-{:02} {:02}:{:02}",
                        dt.year(),
                        dt.month(),
                        dt.day(),
                        dt.hour(),
                        dt.minute()
                    )
                });
                entries.push(ArchiveEntryItem {
                    path: entry.name().to_string(),
                    is_dir: entry.is_dir(),
                    size: entry.size(),
                    compressed_size: Some(entry.compressed_size()),
                    mtime,
                });
            }
        }
    }

    Ok(ArchiveListResult {
        archive_type: kind.into(),
        entries,
        total_count,
        truncated: total_count > MAX_ARCHIVE_ENTRIES,
        total_uncompressed_bytes: total_uncompressed,
        note: None,
    })
}

fn list_local_tar(path: &Path, kind: &str, gzipped: bool) -> AppResult<ArchiveListResult> {
    let file = std::fs::File::open(path)?;
    let reader: Box<dyn Read> = if gzipped {
        Box::new(flate2::read::GzDecoder::new(file))
    } else {
        Box::new(file)
    };
    let mut archive = tar::Archive::new(reader);
    let mut entries = Vec::new();
    let mut total_count = 0usize;
    let mut total_uncompressed = 0u64;
    let mut truncated = false;

    let iter = archive
        .entries()
        .map_err(|e| AppError::Io(format!("读取 TAR 目录失败: {e}")))?;
    for item in iter {
        let entry = match item {
            Ok(e) => e,
            Err(_) => break,
        };
        if entries.len() >= MAX_ARCHIVE_ENTRIES {
            // Stop immediately instead of streaming gigabytes of remaining tar body!
            truncated = true;
            break;
        }
        total_count += 1;
        let size = entry.header().size().unwrap_or(0);
        total_uncompressed = total_uncompressed.saturating_add(size);
        let p = entry
            .path()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let is_dir = entry.header().entry_type().is_dir();
        let mtime = entry
            .header()
            .mtime()
            .ok()
            .and_then(|ts| chrono::DateTime::from_timestamp(ts as i64, 0))
            .map(|dt| dt.format("%Y-%m-%d %H:%M").to_string());
        entries.push(ArchiveEntryItem {
            path: p,
            is_dir,
            size,
            compressed_size: None,
            mtime,
        });
    }

    Ok(ArchiveListResult {
        archive_type: kind.into(),
        entries,
        total_count,
        truncated,
        total_uncompressed_bytes: total_uncompressed,
        note: None,
    })
}

/// Runs a local CLI archiver with bounded output lines so huge archives never hang or OOM.
fn run_local_cli_bounded(program: &str, args: &[&std::ffi::OsStr], max_lines: usize) -> Option<(String, bool)> {
    let mut child = std::process::Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let mut reader = BufReader::new(stdout);
    let mut out = String::new();
    let mut lines = 0usize;
    let mut hit_limit = false;
    let mut line = String::new();
    while lines < max_lines {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                out.push_str(&line);
                lines += 1;
            }
            Err(_) => break,
        }
    }
    if lines >= max_lines {
        hit_limit = true;
        let _ = child.kill();
    }
    let status = child.wait().ok()?;
    if hit_limit || status.success() {
        Some((out, hit_limit))
    } else {
        None
    }
}

fn list_local_cli_tar(path: &Path, kind: &str) -> AppResult<ArchiveListResult> {
    let p_os = path.as_os_str();
    let flag = std::ffi::OsStr::new("-tvf");
    if let Some((text, hit_limit)) = run_local_cli_bounded("tar", &[flag, p_os], MAX_ARCHIVE_ENTRIES + 2) {
        let mut res = parse_tar_tv_output(kind, &text);
        if hit_limit {
            res.truncated = true;
        }
        return Ok(res);
    }
    Ok(ArchiveListResult {
        archive_type: kind.into(),
        entries: Vec::new(),
        total_count: 0,
        truncated: false,
        total_uncompressed_bytes: 0,
        note: Some(format!(
            "本机未检测到支持 {kind} 的 tar 解码器，可直接就地解压或用本机应用打开。"
        )),
    })
}

fn list_local_cli_other(path: &Path, kind: &str) -> AppResult<ArchiveListResult> {
    let p_os = path.as_os_str();
    let res = match kind {
        "deb" => run_local_cli_bounded("dpkg-deb", &[std::ffi::OsStr::new("-c"), p_os], MAX_ARCHIVE_ENTRIES + 2)
            .map(|(t, tr)| {
                let mut r = parse_tar_tv_output(kind, &t);
                r.truncated = r.truncated || tr;
                r
            })
            .or_else(|| {
                run_local_cli_bounded("ar", &[std::ffi::OsStr::new("t"), p_os], MAX_ARCHIVE_ENTRIES + 2)
                    .map(|(t, tr)| {
                        let mut r = parse_plain_paths(kind, &t);
                        r.truncated = r.truncated || tr;
                        r
                    })
            }),
        "7z" => run_local_cli_bounded(
            "7z",
            &[std::ffi::OsStr::new("l"), std::ffi::OsStr::new("-slt"), p_os],
            (MAX_ARCHIVE_ENTRIES + 10) * 18,
        )
        .map(|(t, tr)| {
            let mut r = parse_7z_slt_output(&t);
            r.truncated = r.truncated || tr;
            r
        }),
        "rar" => run_local_cli_bounded(
            "unrar",
            &[std::ffi::OsStr::new("lb"), std::ffi::OsStr::new("--"), p_os],
            MAX_ARCHIVE_ENTRIES + 2,
        )
        .map(|(t, tr)| {
            let mut r = parse_plain_paths(kind, &t);
            r.truncated = r.truncated || tr;
            r
        }),
        _ => None,
    };

    Ok(res.unwrap_or_else(|| ArchiveListResult {
        archive_type: kind.into(),
        entries: Vec::new(),
        total_count: 0,
        truncated: false,
        total_uncompressed_bytes: 0,
        note: Some(format!("本机未安装 {kind} 目录读取工具，可直接使用本机解压软件打开。")),
    }))
}

fn safe_cli_path(resolved: &str) -> String {
    if resolved.starts_with('/') {
        resolved.to_string()
    } else {
        format!("./{resolved}")
    }
}

async fn list_remote_archive(conn: &SshConnection, raw_path: &str) -> AppResult<ArchiveListResult> {
    let sftp = conn.sftp().await?;
    let resolved = resolve_remote(&sftp, raw_path).await?;
    let name = Path::new(&resolved)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let kind = detect_archive_type(name);
    let file_size = sftp
        .metadata(&resolved)
        .await
        .ok()
        .and_then(|m| m.size)
        .unwrap_or(0);

    // 1. For ZIP files: try zero-command SFTP tail-seek Central Directory probe first!
    // Consumes at most 64 KiB even for multi-gigabyte ZIP archives over WAN jump hosts.
    if kind == "zip" && file_size >= 22 {
        let probe_len = file_size.min(ZIP_TAIL_PROBE_BYTES);
        let tail_offset = file_size - probe_len;
        if let Ok(mut rf) = sftp.open_with_flags(&resolved, OpenFlags::READ).await {
            if rf.seek(SeekFrom::Start(tail_offset)).await.is_ok() {
                let mut tail = vec![0u8; probe_len as usize];
                let mut read_total = 0usize;
                while read_total < tail.len() {
                    match rf.read(&mut tail[read_total..]).await {
                        Ok(0) => break,
                        Ok(n) => read_total += n,
                        Err(_) => break,
                    }
                }
                tail.truncate(read_total);
                if let Some(parsed) = parse_zip_tail_central_dir(&tail, tail_offset) {
                    return Ok(parsed);
                }
            }
        }
    }

    // Single-file gzip (.log.gz etc.)
    if kind == "gz" {
        let inner = name.strip_suffix(".gz").unwrap_or(name).to_string();
        return Ok(ArchiveListResult {
            archive_type: kind.into(),
            entries: vec![ArchiveEntryItem {
                path: inner,
                is_dir: false,
                size: file_size,
                compressed_size: Some(file_size),
                mtime: None,
            }],
            total_count: 1,
            truncated: false,
            total_uncompressed_bytes: file_size,
            note: Some("单文件 GZIP 压缩包（远端日志类 .gz 可直接在主日志区预览）".into()),
        });
    }

    // Guard against pegging embedded robot CPU when scanning huge compressed TARs (no central index)
    if matches!(kind, "tar.gz" | "tar.bz2" | "tar.xz" | "tar.zst")
        && file_size > REMOTE_COMPRESSED_TAR_MAX_BYTES
    {
        return Ok(ArchiveListResult {
            archive_type: kind.into(),
            entries: Vec::new(),
            total_count: 0,
            truncated: false,
            total_uncompressed_bytes: 0,
            note: Some(format!(
                "该 {kind} 压缩包体积较大（>{} MB），TAR 格式没有尾部索引，全量扫描会占用设备较多 CPU；建议按需直接「就地解压」或在终端使用 tar -tvf 过滤查看。",
                REMOTE_COMPRESSED_TAR_MAX_BYTES / (1024 * 1024)
            )),
        });
    }

    // 2. Remote lightweight command listing wrapped in `timeout 15` (if installed) to prevent
    // runaway processes on embedded boards, and emitting explicit error markers instead of letting
    // `| head` mask non-zero exit codes.
    let safe_path = safe_cli_path(&resolved);
    let qp = shell_quote(&safe_path);
    let max_lines = MAX_ARCHIVE_ENTRIES + 2;
    let to = "TMO=''; if command -v timeout >/dev/null 2>&1; then TMO='timeout 15'; fi;";

    let cmd = match kind {
        "zip" => format!(
            "{to} if command -v python3 >/dev/null 2>&1; then \
             $TMO python3 -c 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); infos=z.infolist(); print(f\"__TOTAL__\\t{{len(infos)}}\"); [print(f\"{{i.file_size}}\\t{{i.compress_size}}\\t{{1 if i.is_dir() else 0}}\\t{{i.filename}}\") for i in infos[:{max_lines}]]' {qp} || echo '__LIST_ERR__'; \
             elif command -v unzip >/dev/null 2>&1; then \
             ($TMO unzip -Z1 -- {qp} || echo '__LIST_ERR__') | head -n {max_lines}; \
             else echo '__NO_TOOL__'; fi"
        ),
        "tar" | "tar.gz" | "tar.bz2" | "tar.xz" | "tar.zst" => {
            let zstd_flag = if kind == "tar.zst" { "--zstd " } else { "" };
            format!(
                "{to} if command -v tar >/dev/null 2>&1; then \
                 (LC_ALL=C $TMO tar --force-local {zstd_flag}-tvf {qp} 2>/dev/null || LC_ALL=C $TMO tar {zstd_flag}-tvf {qp} 2>/dev/null || echo '__LIST_ERR__') | head -n {max_lines}; \
                 else echo '__NO_TOOL__'; fi"
            )
        }
        "deb" => format!(
            "{to} if command -v dpkg-deb >/dev/null 2>&1; then ($TMO dpkg-deb -c {qp} || echo '__LIST_ERR__') | head -n {max_lines}; \
             elif command -v ar >/dev/null 2>&1; then ($TMO ar t {qp} || echo '__LIST_ERR__') | head -n {max_lines}; \
             else echo '__NO_TOOL__'; fi"
        ),
        "7z" => {
            let max_7z = (MAX_ARCHIVE_ENTRIES + 10) * 18;
            format!(
                "{to} if command -v 7z >/dev/null 2>&1; then ($TMO 7z l -slt -- {qp} || echo '__LIST_ERR__') | head -n {max_7z}; \
                 else echo '__NO_TOOL__'; fi"
            )
        }
        "rar" => format!(
            "{to} if command -v unrar >/dev/null 2>&1; then ($TMO unrar lb -- {qp} || echo '__LIST_ERR__') | head -n {max_lines}; \
             else echo '__NO_TOOL__'; fi"
        ),
        _ => {
            return Ok(ArchiveListResult {
                archive_type: kind.into(),
                entries: Vec::new(),
                total_count: 0,
                truncated: false,
                total_uncompressed_bytes: 0,
                note: Some("此压缩格式暂不支持远端免下载列目录，可就地解压或转存后查看。".into()),
            });
        }
    };

    let out = conn.exec(&cmd, Duration::from_secs(18)).await?;
    let stdout = out.stdout.trim();
    if stdout.contains("__NO_TOOL__") {
        return Ok(ArchiveListResult {
            archive_type: kind.into(),
            entries: Vec::new(),
            total_count: 0,
            truncated: false,
            total_uncompressed_bytes: 0,
            note: Some(format!(
                "远端设备未安装支持 {kind} 的目录读取工具，可选择「就地解压」或转存后在本机打开。"
            )),
        });
    }

    let had_list_err = stdout.lines().any(|l| l.trim() == "__LIST_ERR__");
    let clean_stdout: String = stdout
        .lines()
        .filter(|l| l.trim() != "__LIST_ERR__")
        .collect::<Vec<_>>()
        .join("\n");

    if clean_stdout.trim().is_empty() && (had_list_err || out.exit_code != 0) {
        return Ok(ArchiveListResult {
            archive_type: kind.into(),
            entries: Vec::new(),
            total_count: 0,
            truncated: false,
            total_uncompressed_bytes: 0,
            note: Some(format!(
                "读取 {kind} 压缩包目录失败（可能缺少对应解压插件、压缩包已加密/损坏或读取超时）。"
            )),
        });
    }

    if kind == "zip" && clean_stdout.lines().next().is_some_and(|l| l.contains('\t')) {
        return Ok(parse_py_zip_tsv(&clean_stdout));
    }
    if kind == "7z" {
        return Ok(parse_7z_slt_output(&clean_stdout));
    }
    if matches!(kind, "tar" | "tar.gz" | "tar.bz2" | "tar.xz" | "tar.zst" | "deb") {
        let parsed = parse_tar_tv_output(kind, &clean_stdout);
        if !parsed.entries.is_empty() {
            return Ok(parsed);
        }
    }
    Ok(parse_plain_paths(kind, &clean_stdout))
}

/// Pure-Rust ZIP Central Directory parser directly from the trailing bytes of a ZIP file.
/// Returns `Some` only when the full Central Directory is contained inside `tail`,
/// consuming <= 64 KiB over SFTP without invoking any remote shell command.
pub fn parse_zip_tail_central_dir(tail: &[u8], tail_offset: u64) -> Option<ArchiveListResult> {
    if tail.len() < 22 {
        return None;
    }
    let mut eocd_pos = None;
    let search_start = tail.len().saturating_sub(22 + 65535);
    for i in (search_start..=tail.len() - 22).rev() {
        if &tail[i..i + 4] == b"PK\x05\x06" {
            let comment_len = u16::from_le_bytes([tail[i + 20], tail[i + 21]]) as usize;
            if i + 22 + comment_len == tail.len() {
                eocd_pos = Some(i);
                break;
            }
        }
    }
    let eocd = eocd_pos?;
    let total_entries = u16::from_le_bytes([tail[eocd + 10], tail[eocd + 11]]) as usize;
    let cd_size = u32::from_le_bytes([
        tail[eocd + 12],
        tail[eocd + 13],
        tail[eocd + 14],
        tail[eocd + 15],
    ]) as u64;
    let cd_offset = u32::from_le_bytes([
        tail[eocd + 16],
        tail[eocd + 17],
        tail[eocd + 18],
        tail[eocd + 19],
    ]) as u64;

    if total_entries == 0xFFFF || cd_size == 0xFFFF_FFFF || cd_offset == 0xFFFF_FFFF {
        return None;
    }
    if cd_offset < tail_offset {
        return None;
    }
    let mut pos = (cd_offset - tail_offset) as usize;
    let cd_end = pos.checked_add(cd_size as usize)?;
    if cd_end > tail.len() {
        return None;
    }

    let mut entries = Vec::with_capacity(total_entries.min(MAX_ARCHIVE_ENTRIES));
    let mut total_uncompressed = 0u64;
    let mut parsed_count = 0usize;

    while pos + 46 <= cd_end {
        if &tail[pos..pos + 4] != b"PK\x01\x02" {
            break;
        }
        let mod_time = u16::from_le_bytes([tail[pos + 12], tail[pos + 13]]);
        let mod_date = u16::from_le_bytes([tail[pos + 14], tail[pos + 15]]);
        let comp_size = u32::from_le_bytes([
            tail[pos + 20],
            tail[pos + 21],
            tail[pos + 22],
            tail[pos + 23],
        ]) as u64;
        let uncomp_size = u32::from_le_bytes([
            tail[pos + 24],
            tail[pos + 25],
            tail[pos + 26],
            tail[pos + 27],
        ]) as u64;
        let name_len = u16::from_le_bytes([tail[pos + 28], tail[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([tail[pos + 30], tail[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([tail[pos + 32], tail[pos + 33]]) as usize;

        let name_start = pos + 46;
        let name_end = name_start + name_len;
        let next_pos = name_end + extra_len + comment_len;
        if next_pos > cd_end {
            break;
        }

        let path = String::from_utf8_lossy(&tail[name_start..name_end]).into_owned();
        let is_dir = path.ends_with('/');
        total_uncompressed = total_uncompressed.saturating_add(uncomp_size);
        parsed_count += 1;

        if entries.len() < MAX_ARCHIVE_ENTRIES {
            let mtime = format_dos_datetime(mod_date, mod_time);
            entries.push(ArchiveEntryItem {
                path,
                is_dir,
                size: uncomp_size,
                compressed_size: Some(comp_size),
                mtime,
            });
        }
        pos = next_pos;
    }

    if parsed_count == 0 && total_entries > 0 {
        return None;
    }

    Some(ArchiveListResult {
        archive_type: "zip".into(),
        entries,
        total_count: total_entries.max(parsed_count),
        truncated: total_entries > MAX_ARCHIVE_ENTRIES,
        total_uncompressed_bytes: total_uncompressed,
        note: Some("已通过尾部索引直读 ZIP 目录（零解压 · 极低流量）".into()),
    })
}

fn format_dos_datetime(date: u16, time: u16) -> Option<String> {
    if date == 0 {
        return None;
    }
    let year = 1980 + ((date >> 9) & 0x7F) as u32;
    let month = ((date >> 5) & 0x0F) as u32;
    let day = (date & 0x1F) as u32;
    let hour = ((time >> 11) & 0x1F) as u32;
    let min = ((time >> 5) & 0x3F) as u32;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(format!("{year:04}-{month:02}-{day:02} {hour:02}:{min:02}"))
}

fn parse_py_zip_tsv(stdout: &str) -> ArchiveListResult {
    let mut entries = Vec::new();
    let mut total_uncompressed = 0u64;
    let mut declared_total: Option<usize> = None;
    let mut seen_count = 0usize;

    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix("__TOTAL__\t") {
            declared_total = rest.trim().parse::<usize>().ok();
            continue;
        }
        let mut parts = line.splitn(4, '\t');
        let Some(sz_s) = parts.next() else { continue };
        let Some(csz_s) = parts.next() else { continue };
        let Some(dir_s) = parts.next() else { continue };
        let Some(path) = parts.next() else { continue };
        let size = sz_s.parse::<u64>().unwrap_or(0);
        let csize = csz_s.parse::<u64>().ok();
        let is_dir = dir_s == "1" || path.ends_with('/');
        seen_count += 1;
        total_uncompressed = total_uncompressed.saturating_add(size);
        if entries.len() < MAX_ARCHIVE_ENTRIES {
            entries.push(ArchiveEntryItem {
                path: path.to_string(),
                is_dir,
                size,
                compressed_size: csize,
                mtime: None,
            });
        }
    }
    let total_count = declared_total.unwrap_or(seen_count).max(seen_count);
    ArchiveListResult {
        archive_type: "zip".into(),
        entries,
        total_count,
        truncated: total_count > MAX_ARCHIVE_ENTRIES,
        total_uncompressed_bytes: total_uncompressed,
        note: None,
    }
}

/// Parses `7z l -slt` structured output cleanly without mixing banner/footer lines into paths.
pub fn parse_7z_slt_output(stdout: &str) -> ArchiveListResult {
    let mut entries = Vec::new();
    let mut total_count = 0usize;
    let mut total_uncompressed = 0u64;
    let mut in_entries = false;
    let mut cur_path: Option<String> = None;
    let mut cur_size: u64 = 0;
    let mut cur_dir = false;
    let mut cur_mtime: Option<String> = None;

    let flush = |entries: &mut Vec<ArchiveEntryItem>,
                 total_count: &mut usize,
                 total_uncompressed: &mut u64,
                 path: &mut Option<String>,
                 size: &mut u64,
                 is_dir: &mut bool,
                 mtime: &mut Option<String>| {
        if let Some(p) = path.take() {
            *total_count += 1;
            *total_uncompressed = total_uncompressed.saturating_add(*size);
            if entries.len() < MAX_ARCHIVE_ENTRIES {
                entries.push(ArchiveEntryItem {
                    path: p,
                    is_dir: *is_dir,
                    size: *size,
                    compressed_size: None,
                    mtime: mtime.take(),
                });
            }
        }
        *size = 0;
        *is_dir = false;
        *mtime = None;
    };

    for raw in stdout.lines() {
        let line = raw.trim();
        if line == "----------" {
            in_entries = true;
            continue;
        }
        if !in_entries {
            continue;
        }
        if line.is_empty() {
            flush(
                &mut entries,
                &mut total_count,
                &mut total_uncompressed,
                &mut cur_path,
                &mut cur_size,
                &mut cur_dir,
                &mut cur_mtime,
            );
            continue;
        }
        if let Some(v) = line.strip_prefix("Path = ") {
            cur_path = Some(v.to_string());
        } else if let Some(v) = line.strip_prefix("Size = ") {
            cur_size = v.parse::<u64>().unwrap_or(0);
        } else if let Some(v) = line.strip_prefix("Folder = ") {
            cur_dir = v == "+";
        } else if let Some(v) = line.strip_prefix("Modified = ") {
            cur_mtime = Some(v.chars().take(16).collect());
        }
    }
    flush(
        &mut entries,
        &mut total_count,
        &mut total_uncompressed,
        &mut cur_path,
        &mut cur_size,
        &mut cur_dir,
        &mut cur_mtime,
    );

    ArchiveListResult {
        archive_type: "7z".into(),
        entries,
        total_count,
        truncated: total_count > MAX_ARCHIVE_ENTRIES,
        total_uncompressed_bytes: total_uncompressed,
        note: None,
    }
}

/// Parses GNU/BSD `tar -tvf` and `dpkg-deb -c` lines.
pub fn parse_tar_tv_output(kind: &str, stdout: &str) -> ArchiveListResult {
    let mut entries = Vec::new();
    let mut total_uncompressed = 0u64;
    let mut total_count = 0usize;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let tokens: Vec<&str> = line.split_whitespace().collect();
        if tokens.len() < 6 {
            continue;
        }
        let perms = tokens[0];
        let is_dir = perms.starts_with('d');

        let (size, mtime, path) =
            if tokens.len() >= 6 && tokens[3].contains('-') && tokens[3].len() == 10 {
                let sz = tokens[2].parse::<u64>().unwrap_or(0);
                let mt = format!("{} {}", tokens[3], tokens[4]);
                let p = extract_tail_after_nth_token(line, 5);
                (sz, Some(mt), p)
            } else if tokens.len() >= 9 {
                let sz = tokens[4].parse::<u64>().unwrap_or(0);
                let mt = format!("{} {} {}", tokens[5], tokens[6], tokens[7]);
                let p = extract_tail_after_nth_token(line, 8);
                (sz, Some(mt), p)
            } else {
                continue;
            };

        if path.is_empty() {
            continue;
        }
        total_count += 1;
        total_uncompressed = total_uncompressed.saturating_add(size);
        if entries.len() < MAX_ARCHIVE_ENTRIES {
            entries.push(ArchiveEntryItem {
                path: path.to_string(),
                is_dir: is_dir || path.ends_with('/'),
                size,
                compressed_size: None,
                mtime,
            });
        }
    }

    ArchiveListResult {
        archive_type: kind.into(),
        entries,
        total_count,
        truncated: total_count > MAX_ARCHIVE_ENTRIES,
        total_uncompressed_bytes: total_uncompressed,
        note: None,
    }
}

fn extract_tail_after_nth_token(line: &str, skip: usize) -> &str {
    let mut count = 0usize;
    let mut in_ws = true;
    for (idx, ch) in line.char_indices() {
        if ch.is_whitespace() {
            in_ws = true;
        } else if in_ws {
            if count == skip {
                return &line[idx..];
            }
            count += 1;
            in_ws = false;
        }
    }
    ""
}

fn parse_plain_paths(kind: &str, stdout: &str) -> ArchiveListResult {
    let mut entries = Vec::new();
    let mut total_count = 0usize;
    for raw in stdout.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        total_count += 1;
        if entries.len() < MAX_ARCHIVE_ENTRIES {
            entries.push(ArchiveEntryItem {
                path: line.to_string(),
                is_dir: line.ends_with('/'),
                size: 0,
                compressed_size: None,
                mtime: None,
            });
        }
    }
    ArchiveListResult {
        archive_type: kind.into(),
        entries,
        total_count,
        truncated: total_count > MAX_ARCHIVE_ENTRIES,
        total_uncompressed_bytes: 0,
        note: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn parses_zip_central_dir_from_tail_bytes() {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            zw.add_directory("maps/", opts).unwrap();
            zw.start_file("maps/office.yaml", opts).unwrap();
            zw.write_all(b"resolution: 0.05\n").unwrap();
            zw.start_file("logs/robot.log", opts).unwrap();
            zw.write_all(b"hello world").unwrap();
            zw.finish().unwrap();
        }
        let bytes = cursor.into_inner();
        let parsed = parse_zip_tail_central_dir(&bytes, 0).expect("tail parse should succeed");
        assert_eq!(parsed.archive_type, "zip");
        assert_eq!(parsed.total_count, 3);
        assert_eq!(parsed.entries[0].path, "maps/");
        assert!(parsed.entries[0].is_dir);
        assert_eq!(parsed.entries[1].path, "maps/office.yaml");
        assert_eq!(parsed.entries[1].size, 17);
    }

    #[test]
    fn parses_gnu_and_bsd_tar_tv_lines() {
        let gnu = "\
drwxr-xr-x root/root         0 2026-12-18 10:20 data/
-rw-r--r-- root/root      4096 2026-12-18 10:21 data/cam front.png
";
        let res = parse_tar_tv_output("tar.gz", gnu);
        assert_eq!(res.total_count, 2);
        assert!(res.entries[0].is_dir);
        assert_eq!(res.entries[1].path, "data/cam front.png");
        assert_eq!(res.entries[1].size, 4096);
    }

    #[test]
    fn parses_7z_slt_entries_cleanly() {
        let slt = "\
7-Zip [64] 16.02 : Copyright ...
Path = demo.7z
Type = 7z

----------
Path = maps
Folder = +
Size = 0
Modified = 2026-12-18 10:20:00

Path = maps/office.pgm
Folder = -
Size = 921600
Modified = 2026-12-18 10:21:00
";
        let res = parse_7z_slt_output(slt);
        assert_eq!(res.total_count, 2);
        assert!(res.entries[0].is_dir);
        assert_eq!(res.entries[1].path, "maps/office.pgm");
        assert_eq!(res.entries[1].size, 921600);
    }
}
