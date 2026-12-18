//! Pure-Rust remote ZIP / ZIP64 reader & single-member extractor over SFTP/SSH.
//!
//! Reads ONLY the ZIP Central Directory tail (<= 64 KiB for most archives) for listing,
//! and ONLY the target member's compressed byte range for drill-down preview — then
//! inflates and verifies CRC32 locally in pure Rust (`flate2::read::DeflateDecoder` +
//! `flate2::Crc`). Zero remote tools (`python3` / `unzip`) required, zero full-ZIP download.

use super::model::{ArchiveEntryItem, ArchiveListResult};
use crate::error::{AppError, AppResult};
use crate::ssh::{shell_quote, SshConnection};
use flate2::read::DeflateDecoder;
use flate2::Crc;
use russh::ChannelMsg;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use std::collections::HashMap;
use std::io::{Read, SeekFrom, Write};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use tracing::debug;

const MAX_ARCHIVE_ENTRIES: usize = 5000;
const TAIL_READ_BYTES: u64 = 65_557; // 22B EOCD + 65535B max comment
const MAX_CD_BYTES: u64 = 16 * 1024 * 1024;
const SINGLE_RTT_MAX_COMP_BYTES: u64 = 256 * 1024;
const EXEC_RANGE_THRESHOLD: u64 = 256 * 1024;
const INDEX_CACHE_MAX_ENTRIES: usize = 16;
const REMOTE_CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Clone, Debug)]
pub struct RemoteZipEntryMeta {
    pub path: String,
    pub raw_name_len: usize,
    pub is_dir: bool,
    pub flags: u16,
    pub method: u16,
    pub crc32: u32,
    pub comp_size: u64,
    pub uncomp_size: u64,
    pub local_header_offset: u64,
    pub mtime: Option<String>,
}

#[derive(Clone)]
struct CachedZipIndex {
    entries: Vec<RemoteZipEntryMeta>,
    total_count: usize,
    truncated: bool,
    total_uncompressed_bytes: u64,
    last_used: Instant,
}

fn index_cache() -> &'static Mutex<HashMap<String, CachedZipIndex>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedZipIndex>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn make_index_key(device_id: &str, resolved_path: &str, size: u64, mtime: i64) -> String {
    format!("{device_id}\0{resolved_path}\0{size}\0{mtime}")
}

fn get_cached_index(key: &str) -> Option<CachedZipIndex> {
    let mut map = index_cache().lock().unwrap_or_else(|e| e.into_inner());
    let rec = map.get_mut(key)?;
    rec.last_used = Instant::now();
    Some(rec.clone())
}

fn put_cached_index(key: String, idx: CachedZipIndex) {
    let mut map = index_cache().lock().unwrap_or_else(|e| e.into_inner());
    while map.len() >= INDEX_CACHE_MAX_ENTRIES {
        let oldest = map
            .iter()
            .min_by_key(|(_, v)| v.last_used)
            .map(|(k, _)| k.clone());
        if let Some(k) = oldest {
            map.remove(&k);
        } else {
            break;
        }
    }
    map.insert(key, idx);
}

fn normalize_member_match(p: &str) -> String {
    let mut s = p.replace('\\', "/");
    while let Some(rest) = s.strip_prefix('/') {
        s = rest.to_string();
    }
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    s
}

/// Reads an exact remote byte range `[offset .. offset + len)` via SFTP.
async fn sftp_read_range(
    sftp: &SftpSession,
    resolved_path: &str,
    offset: u64,
    len: usize,
) -> AppResult<Vec<u8>> {
    if len == 0 {
        return Ok(Vec::new());
    }
    let mut rf = sftp
        .open_with_flags(resolved_path, OpenFlags::READ)
        .await
        .map_err(|e| AppError::Io(format!("打开远端 ZIP 失败: {e}")))?;
    if offset > 0 {
        rf.seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| AppError::Io(format!("定位远端 ZIP 偏移失败: {e}")))?;
    }
    let mut out = Vec::with_capacity(len.min(512 * 1024));
    let mut buf = [0u8; 64 * 1024];
    while out.len() < len {
        let want = (len - out.len()).min(buf.len());
        let n = rf
            .read(&mut buf[..want])
            .await
            .map_err(|e| AppError::Io(format!("读取远端 ZIP 数据失败: {e}")))?;
        if n == 0 {
            break;
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

/// Streams a remote byte range `[offset .. offset + len)` directly into a local file,
/// preferring a fast SSH exec byte-range channel for payloads > 256 KiB and transparently
/// falling back to SFTP on SFTP-only servers.
async fn fetch_remote_range_to_file(
    conn: &Arc<SshConnection>,
    sftp: &SftpSession,
    resolved_path: &str,
    offset: u64,
    len: u64,
    dst: &Path,
    shutdown: &CancellationToken,
) -> AppResult<u64> {
    if len == 0 {
        let _ = tokio::fs::File::create(dst).await?;
        return Ok(0);
    }

    if len > EXEC_RANGE_THRESHOLD {
        match fetch_remote_range_via_exec(conn, resolved_path, offset, len, dst, shutdown).await {
            Ok(written) if written == len => return Ok(written),
            Err(AppError::Cancelled(msg)) => return Err(AppError::Cancelled(msg)),
            Err(AppError::Offline(msg)) => return Err(AppError::Offline(msg)),
            Ok(_) | Err(_) => {
                let _ = tokio::fs::remove_file(dst).await;
                debug!(path = %resolved_path, offset, len, "ZIP exec range fallback to SFTP");
            }
        }
    }

    let mut rf = sftp
        .open_with_flags(resolved_path, OpenFlags::READ)
        .await
        .map_err(|e| AppError::Io(format!("打开远端 ZIP 失败: {e}")))?;
    if offset > 0 {
        rf.seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| AppError::Io(format!("定位远端 ZIP 条目失败: {e}")))?;
    }
    let mut wf = tokio::fs::File::create(dst).await?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut remaining = len;
    let mut total = 0u64;
    while remaining > 0 {
        let want = (remaining as usize).min(buf.len());
        let n = tokio::select! {
            _ = shutdown.cancelled() => {
                return Err(AppError::Cancelled("应用正在退出，已取消读取".into()));
            }
            r = rf.read(&mut buf[..want]) => {
                r.map_err(|e| AppError::Io(format!("读取远端 ZIP 压缩数据失败: {e}")))?
            }
        };
        if n == 0 {
            break;
        }
        wf.write_all(&buf[..n]).await?;
        total += n as u64;
        remaining -= n as u64;
    }
    wf.flush().await?;
    if total != len {
        return Err(AppError::Io(format!(
            "远端 ZIP 数据读取不完整（期望 {len} 字节，实际 {total} 字节）"
        )));
    }
    Ok(total)
}

async fn fetch_remote_range_via_exec(
    conn: &Arc<SshConnection>,
    resolved_path: &str,
    offset: u64,
    len: u64,
    dst: &Path,
    shutdown: &CancellationToken,
) -> AppResult<u64> {
    let qp = shell_quote(resolved_path);
    let tail_start = offset.saturating_add(1);
    let cmd = format!(
        "if command -v python3 >/dev/null 2>&1; then \
         python3 -c 'import sys\nf=open(sys.argv[1],\"rb\")\nf.seek(int(sys.argv[2]))\nrem=int(sys.argv[3])\nout=sys.stdout.buffer\nwhile rem>0:\n b=f.read(min(131072,rem))\n if not b: break\n out.write(b)\n rem-=len(b)\n' {qp} {offset} {len}; \
         elif dd if=/dev/null of=/dev/null iflag=skip_bytes,count_bytes count=0 2>/dev/null; then \
         dd if={qp} bs=131072 iflag=skip_bytes,count_bytes skip={offset} count={len} status=none; \
         else tail -c +{tail_start} -- {qp} | head -c {len}; fi"
    );
    let mut channel = conn.open_exec_channel(&cmd).await?;
    let mut wf = tokio::fs::File::create(dst).await?;
    let mut total = 0u64;
    let mut saw_exit = false;
    let mut exit_code: Option<u32> = None;

    loop {
        let wait_timeout = if saw_exit {
            Duration::from_millis(500)
        } else {
            REMOTE_CHUNK_IDLE_TIMEOUT
        };
        let msg = tokio::select! {
            _ = shutdown.cancelled() => {
                let _ = channel.close().await;
                return Err(AppError::Cancelled("应用正在退出，已取消读取".into()));
            }
            _ = conn.wait_closed() => {
                return Err(AppError::Offline("SSH 连接已断开".into()));
            }
            m = tokio::time::timeout(wait_timeout, channel.wait()) => {
                match m {
                    Ok(msg) => msg,
                    Err(_) if saw_exit => break,
                    Err(_) => {
                        let _ = channel.close().await;
                        return Err(AppError::Timeout("读取远端 ZIP 压缩分片超时".into()));
                    }
                }
            }
        };
        let Some(msg) = msg else { break };
        match msg {
            ChannelMsg::Data { data } if !data.is_empty() => {
                let remain = len.saturating_sub(total);
                let take = (data.len() as u64).min(remain) as usize;
                if take > 0 {
                    wf.write_all(&data[..take]).await?;
                    total += take as u64;
                }
            }
            ChannelMsg::ExitStatus { exit_status } => {
                exit_code = Some(exit_status);
                saw_exit = true;
            }
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    wf.flush().await?;
    if let Some(code) = exit_code {
        if code != 0 {
            return Err(AppError::Io(format!("远端分片读取失败（退出码 {code}）")));
        }
    }
    Ok(total)
}

#[derive(Debug, Clone, Copy)]
struct ZipDirectoryLoc {
    total_entries: u64,
    cd_size: u64,
    cd_offset: u64,
}

fn find_eocd(tail: &[u8]) -> Option<usize> {
    if tail.len() < 22 {
        return None;
    }
    let search_start = tail.len().saturating_sub(22 + 65535);
    for i in (search_start..=tail.len() - 22).rev() {
        if &tail[i..i + 4] == b"PK\x05\x06" {
            let comment_len = u16::from_le_bytes([tail[i + 20], tail[i + 21]]) as usize;
            if i + 22 + comment_len == tail.len() {
                return Some(i);
            }
        }
    }
    None
}

fn parse_zip64_eocd(buf: &[u8]) -> Option<ZipDirectoryLoc> {
    if buf.len() < 56 || &buf[0..4] != b"PK\x06\x06" {
        return None;
    }
    let total_entries = u64::from_le_bytes(buf[32..40].try_into().ok()?);
    let cd_size = u64::from_le_bytes(buf[40..48].try_into().ok()?);
    let cd_offset = u64::from_le_bytes(buf[48..56].try_into().ok()?);
    Some(ZipDirectoryLoc {
        total_entries,
        cd_size,
        cd_offset,
    })
}

/// Parses a Central Directory buffer (`PK\x01\x02` records), supporting ZIP64 extra
/// field (`0x0001`) and Info-ZIP Unicode Path extra field (`0x7075`).
pub fn parse_central_directory_entries(
    cd: &[u8],
    reported_total: usize,
) -> Option<(Vec<RemoteZipEntryMeta>, usize, bool, u64)> {
    let mut pos = 0usize;
    let mut entries = Vec::with_capacity(reported_total.min(MAX_ARCHIVE_ENTRIES));
    let mut total_uncompressed = 0u64;
    let mut parsed_count = 0usize;

    while pos + 46 <= cd.len() {
        if &cd[pos..pos + 4] != b"PK\x01\x02" {
            break;
        }
        let flags = u16::from_le_bytes([cd[pos + 8], cd[pos + 9]]);
        let method = u16::from_le_bytes([cd[pos + 10], cd[pos + 11]]);
        let mod_time = u16::from_le_bytes([cd[pos + 12], cd[pos + 13]]);
        let mod_date = u16::from_le_bytes([cd[pos + 14], cd[pos + 15]]);
        let crc32 = u32::from_le_bytes([cd[pos + 16], cd[pos + 17], cd[pos + 18], cd[pos + 19]]);
        let mut comp_size =
            u32::from_le_bytes([cd[pos + 20], cd[pos + 21], cd[pos + 22], cd[pos + 23]]) as u64;
        let mut uncomp_size =
            u32::from_le_bytes([cd[pos + 24], cd[pos + 25], cd[pos + 26], cd[pos + 27]]) as u64;
        let name_len = u16::from_le_bytes([cd[pos + 28], cd[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([cd[pos + 30], cd[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([cd[pos + 32], cd[pos + 33]]) as usize;
        let mut local_header_offset =
            u32::from_le_bytes([cd[pos + 42], cd[pos + 43], cd[pos + 44], cd[pos + 45]]) as u64;

        let name_start = pos + 46;
        let name_end = name_start.checked_add(name_len)?;
        let extra_end = name_end.checked_add(extra_len)?;
        let next_pos = extra_end.checked_add(comment_len)?;
        if next_pos > cd.len() {
            break;
        }

        let raw_name = &cd[name_start..name_end];
        let extra = &cd[name_end..extra_end];
        let mut unicode_path: Option<String> = None;

        // Parse Extra Fields (ZIP64 0x0001 + Info-ZIP Unicode Path 0x7075)
        let mut epos = 0usize;
        while epos + 4 <= extra.len() {
            let header_id = u16::from_le_bytes([extra[epos], extra[epos + 1]]);
            let data_size = u16::from_le_bytes([extra[epos + 2], extra[epos + 3]]) as usize;
            let dstart = epos + 4;
            let dend = dstart + data_size;
            if dend > extra.len() {
                break;
            }
            let edata = &extra[dstart..dend];
            if header_id == 0x0001 {
                // APPNOTE.TXT 4.5.3 order: uncompressed_size, compressed_size, local_header_offset
                let mut zpos = 0usize;
                if uncomp_size == 0xFFFF_FFFF && zpos + 8 <= edata.len() {
                    uncomp_size = u64::from_le_bytes(edata[zpos..zpos + 8].try_into().ok()?);
                    zpos += 8;
                }
                if comp_size == 0xFFFF_FFFF && zpos + 8 <= edata.len() {
                    comp_size = u64::from_le_bytes(edata[zpos..zpos + 8].try_into().ok()?);
                    zpos += 8;
                }
                if local_header_offset == 0xFFFF_FFFF && zpos + 8 <= edata.len() {
                    local_header_offset =
                        u64::from_le_bytes(edata[zpos..zpos + 8].try_into().ok()?);
                }
            } else if header_id == 0x7075 && edata.len() >= 5 && edata[0] == 1 {
                let expected_crc = u32::from_le_bytes([edata[1], edata[2], edata[3], edata[4]]);
                let mut name_crc = Crc::new();
                name_crc.update(raw_name);
                if name_crc.sum() == expected_crc {
                    if let Ok(s) = std::str::from_utf8(&edata[5..]) {
                        unicode_path = Some(s.to_string());
                    }
                }
            }
            epos = dend;
        }

        let path = unicode_path.unwrap_or_else(|| String::from_utf8_lossy(raw_name).into_owned());
        let is_dir = path.ends_with('/');
        total_uncompressed = total_uncompressed.saturating_add(uncomp_size);
        parsed_count += 1;

        if entries.len() < MAX_ARCHIVE_ENTRIES {
            entries.push(RemoteZipEntryMeta {
                path,
                raw_name_len: raw_name.len(),
                is_dir,
                flags,
                method,
                crc32,
                comp_size,
                uncomp_size,
                local_header_offset,
                mtime: format_dos_datetime(mod_date, mod_time),
            });
        }
        pos = next_pos;
    }

    if parsed_count == 0 && reported_total > 0 {
        return None;
    }
    let total_count = reported_total.max(parsed_count);
    let truncated = total_count > entries.len();
    Some((entries, total_count, truncated, total_uncompressed))
}

async fn load_remote_zip_index(
    sftp: &SftpSession,
    device_id: &str,
    resolved_path: &str,
    file_size: u64,
    mtime: i64,
) -> AppResult<CachedZipIndex> {
    let key = make_index_key(device_id, resolved_path, file_size, mtime);
    if let Some(hit) = get_cached_index(&key) {
        return Ok(hit);
    }
    if file_size < 22 {
        return Err(AppError::InvalidInput("无效或损坏的 ZIP 文件（体积不足 22 字节）".into()));
    }

    let tail_len = file_size.min(TAIL_READ_BYTES);
    let tail_offset = file_size - tail_len;
    let tail = sftp_read_range(sftp, resolved_path, tail_offset, tail_len as usize).await?;
    let eocd_pos = find_eocd(&tail)
        .ok_or_else(|| AppError::InvalidInput("未找到 ZIP 中央目录结束标记（文件可能损坏或非标准 ZIP）".into()))?;

    let mut loc = ZipDirectoryLoc {
        total_entries: u16::from_le_bytes([tail[eocd_pos + 10], tail[eocd_pos + 11]]) as u64,
        cd_size: u32::from_le_bytes([
            tail[eocd_pos + 12],
            tail[eocd_pos + 13],
            tail[eocd_pos + 14],
            tail[eocd_pos + 15],
        ]) as u64,
        cd_offset: u32::from_le_bytes([
            tail[eocd_pos + 16],
            tail[eocd_pos + 17],
            tail[eocd_pos + 18],
            tail[eocd_pos + 19],
        ]) as u64,
    };

    // ZIP64 EOCD Locator sits 20 bytes before standard EOCD
    let needs_zip64 = loc.total_entries == 0xFFFF
        || loc.cd_size == 0xFFFF_FFFF
        || loc.cd_offset == 0xFFFF_FFFF;
    if needs_zip64 && eocd_pos >= 20 && &tail[eocd_pos - 20..eocd_pos - 16] == b"PK\x06\x07" {
        let z64_off = u64::from_le_bytes(
            tail[eocd_pos - 12..eocd_pos - 4]
                .try_into()
                .map_err(|_| AppError::InvalidInput("解析 ZIP64 定位器失败".into()))?,
        );
        let z64_loc = if z64_off >= tail_offset && (z64_off - tail_offset) as usize + 56 <= tail.len()
        {
            let rel = (z64_off - tail_offset) as usize;
            parse_zip64_eocd(&tail[rel..])
        } else {
            let z64_buf = sftp_read_range(sftp, resolved_path, z64_off, 56).await?;
            parse_zip64_eocd(&z64_buf)
        };
        if let Some(parsed) = z64_loc {
            loc = parsed;
        } else {
            return Err(AppError::InvalidInput("解析 ZIP64 中央目录失败".into()));
        }
    }

    if loc.cd_size > MAX_CD_BYTES {
        return Err(AppError::InvalidInput(format!(
            "ZIP 中央目录过大（{} MB），请就地解压后浏览。",
            loc.cd_size / (1024 * 1024)
        )));
    }
    if loc.cd_offset.saturating_add(loc.cd_size) > file_size {
        return Err(AppError::InvalidInput("ZIP 中央目录偏移越界，压缩包可能未写完或已损坏".into()));
    }

    let cd_slice: Vec<u8>;
    let cd_bytes: &[u8] = if loc.cd_offset >= tail_offset
        && (loc.cd_offset - tail_offset) + loc.cd_size <= tail.len() as u64
    {
        let rel = (loc.cd_offset - tail_offset) as usize;
        &tail[rel..rel + loc.cd_size as usize]
    } else {
        cd_slice = sftp_read_range(sftp, resolved_path, loc.cd_offset, loc.cd_size as usize).await?;
        &cd_slice
    };

    let (entries, total_count, truncated, total_uncompressed_bytes) =
        parse_central_directory_entries(cd_bytes, loc.total_entries as usize)
            .ok_or_else(|| AppError::InvalidInput("解析 ZIP 中央目录条目失败".into()))?;

    let cached = CachedZipIndex {
        entries,
        total_count,
        truncated,
        total_uncompressed_bytes,
        last_used: Instant::now(),
    };
    put_cached_index(key, cached.clone());
    Ok(cached)
}

/// Lists remote ZIP entries purely in Rust over SFTP (zero remote tools, zero full-ZIP download).
pub async fn list_remote_zip_pure(
    sftp: &SftpSession,
    device_id: &str,
    resolved_path: &str,
    file_size: u64,
    mtime: i64,
) -> AppResult<ArchiveListResult> {
    let idx = load_remote_zip_index(sftp, device_id, resolved_path, file_size, mtime).await?;
    let entries = idx
        .entries
        .iter()
        .map(|e| ArchiveEntryItem {
            path: e.path.clone(),
            is_dir: e.is_dir,
            size: e.uncomp_size,
            compressed_size: Some(e.comp_size),
            mtime: e.mtime.clone(),
        })
        .collect();
    Ok(ArchiveListResult {
        archive_type: "zip".into(),
        entries,
        total_count: idx.total_count,
        truncated: idx.truncated,
        total_uncompressed_bytes: idx.total_uncompressed_bytes,
        note: Some("已通过纯 Rust 远端直读 ZIP 索引（零解压 · 不依赖远端工具）".into()),
    })
}

/// Extracts a SINGLE member from a remote ZIP purely in Rust by fetching ONLY its
/// compressed byte range over SFTP/SSH and inflating + verifying CRC32 locally.
/// Returns `(uncompressed_bytes_written, compressed_bytes_transferred)`.
#[allow(clippy::too_many_arguments)]
pub async fn extract_remote_zip_member_pure(
    conn: &Arc<SshConnection>,
    sftp: &SftpSession,
    device_id: &str,
    resolved_path: &str,
    file_size: u64,
    mtime: i64,
    member_path: &str,
    dst: &Path,
    tmp_comp_path: &Path,
    max_uncomp_bytes: u64,
    shutdown: &CancellationToken,
) -> AppResult<(u64, u64)> {
    let idx = load_remote_zip_index(sftp, device_id, resolved_path, file_size, mtime).await?;
    let norm_target = normalize_member_match(member_path);
    let entry = idx
        .entries
        .iter()
        .find(|e| e.path == member_path)
        .or_else(|| {
            idx.entries
                .iter()
                .find(|e| normalize_member_match(&e.path) == norm_target)
        })
        .cloned()
        .ok_or_else(|| AppError::NotFound(format!("ZIP 中未找到条目: {member_path}")))?;

    if entry.is_dir {
        return Err(AppError::InvalidInput("暂不支持直接预览压缩包内目录".into()));
    }
    if (entry.flags & 0x0001) != 0 {
        return Err(AppError::InvalidInput(
            "该 ZIP 条目已加密，暂不支持免解压直览，请先就地解压后查看。".into(),
        ));
    }
    if entry.method != 0 && entry.method != 8 {
        return Err(AppError::InvalidInput(format!(
            "暂不支持此 ZIP 压缩算法（method={}），建议先就地解压后查看。",
            entry.method
        )));
    }
    if entry.uncomp_size > max_uncomp_bytes {
        return Err(AppError::InvalidInput(format!(
            "该压缩包内文件超过单文件预览上限（{} MB），建议先就地解压再查看。",
            max_uncomp_bytes / (1024 * 1024)
        )));
    }
    let max_comp_bytes = max_uncomp_bytes.saturating_add(4 * 1024 * 1024);
    if entry.comp_size > max_comp_bytes {
        return Err(AppError::InvalidInput(format!(
            "该压缩包内文件压缩流超过预览上限（{} MB），建议先就地解压再查看。",
            max_uncomp_bytes / (1024 * 1024)
        )));
    }

    let lfh_off = entry.local_header_offset;
    if lfh_off.saturating_add(30) > file_size {
        return Err(AppError::InvalidInput("ZIP 本地文件头偏移越界".into()));
    }

    // 1-RTT optimization for small members (<= 256 KiB): fetch LFH + payload together!
    if entry.comp_size <= SINGLE_RTT_MAX_COMP_BYTES {
        let probe_len = (30u64 + entry.raw_name_len as u64 + 1024 + entry.comp_size)
            .min(file_size - lfh_off);
        let chunk = sftp_read_range(sftp, resolved_path, lfh_off, probe_len as usize).await?;
        let data_rel = parse_lfh_data_offset(&chunk)?;
        let need_end = data_rel.saturating_add(entry.comp_size as usize);
        if need_end <= chunk.len() {
            let payload = chunk[data_rel..need_end].to_vec();
            let dst_pb = dst.to_path_buf();
            let comp_len = entry.comp_size;
            let written = tokio::task::spawn_blocking(move || {
                inflate_and_verify_bytes(
                    &payload,
                    entry.method,
                    entry.uncomp_size,
                    entry.crc32,
                    max_uncomp_bytes,
                    &dst_pb,
                )
            })
            .await
            .map_err(|e| AppError::Io(format!("本机解压任务失败: {e}")))??;
            return Ok((written, comp_len));
        }
        // LFH extra field was unusually large (> 1024 B): read exact payload from data_start
        let data_start = lfh_off.saturating_add(data_rel as u64);
        let payload =
            sftp_read_range(sftp, resolved_path, data_start, entry.comp_size as usize).await?;
        if payload.len() as u64 != entry.comp_size {
            return Err(AppError::Io("读取远端 ZIP 压缩数据不完整".into()));
        }
        let dst_pb = dst.to_path_buf();
        let comp_len = entry.comp_size;
        let written = tokio::task::spawn_blocking(move || {
            inflate_and_verify_bytes(
                &payload,
                entry.method,
                entry.uncomp_size,
                entry.crc32,
                max_uncomp_bytes,
                &dst_pb,
            )
        })
        .await
        .map_err(|e| AppError::Io(format!("本机解压任务失败: {e}")))??;
        return Ok((written, comp_len));
    }

    // Larger member (> 256 KiB): read 30B LFH, stream compressed range to temp file, inflate locally.
    let lfh = sftp_read_range(sftp, resolved_path, lfh_off, 30).await?;
    let data_rel = parse_lfh_data_offset(&lfh)?;
    let data_start = lfh_off.saturating_add(data_rel as u64);
    if data_start.saturating_add(entry.comp_size) > file_size {
        return Err(AppError::InvalidInput("ZIP 条目数据范围越界".into()));
    }

    let comp_len = fetch_remote_range_to_file(
        conn,
        sftp,
        resolved_path,
        data_start,
        entry.comp_size,
        tmp_comp_path,
        shutdown,
    )
    .await?;

    let comp_pb = tmp_comp_path.to_path_buf();
    let dst_pb = dst.to_path_buf();
    let written = tokio::task::spawn_blocking(move || {
        let f = std::fs::File::open(&comp_pb)?;
        inflate_and_verify_reader(
            f,
            entry.method,
            entry.comp_size,
            entry.uncomp_size,
            entry.crc32,
            max_uncomp_bytes,
            &dst_pb,
        )
    })
    .await
    .map_err(|e| AppError::Io(format!("本机解压任务失败: {e}")))??;

    Ok((written, comp_len))
}

/// Parses a 30-byte Local File Header (`PK\x03\x04`) and returns relative byte offset to payload.
pub fn parse_lfh_data_offset(lfh: &[u8]) -> AppResult<usize> {
    if lfh.len() < 30 || &lfh[0..4] != b"PK\x03\x04" {
        return Err(AppError::InvalidInput("无效的 ZIP 本地文件头签名".into()));
    }
    let name_len = u16::from_le_bytes([lfh[26], lfh[27]]) as usize;
    let extra_len = u16::from_le_bytes([lfh[28], lfh[29]]) as usize;
    Ok(30 + name_len + extra_len)
}

pub fn inflate_and_verify_bytes(
    compressed: &[u8],
    method: u16,
    expected_uncomp_size: u64,
    expected_crc32: u32,
    max_uncomp_bytes: u64,
    dst: &Path,
) -> AppResult<u64> {
    inflate_and_verify_reader(
        std::io::Cursor::new(compressed),
        method,
        compressed.len() as u64,
        expected_uncomp_size,
        expected_crc32,
        max_uncomp_bytes,
        dst,
    )
}

pub fn inflate_and_verify_reader<R: Read>(
    reader: R,
    method: u16,
    comp_size: u64,
    expected_uncomp_size: u64,
    expected_crc32: u32,
    max_uncomp_bytes: u64,
    dst: &Path,
) -> AppResult<u64> {
    if method == 0 && comp_size != expected_uncomp_size {
        return Err(AppError::Io(format!(
            "ZIP Stored 条目长度异常（压缩长度 {comp_size} != 原长度 {expected_uncomp_size}）"
        )));
    }
    let mut decoder: Box<dyn Read> = match method {
        0 => Box::new(reader.take(max_uncomp_bytes.saturating_add(1))),
        8 => Box::new(DeflateDecoder::new(reader).take(max_uncomp_bytes.saturating_add(1))),
        _ => {
            return Err(AppError::InvalidInput(format!(
                "不支持的 ZIP 压缩算法: {method}"
            )))
        }
    };

    let mut out = std::fs::File::create(dst)?;
    let mut buf = [0u8; 64 * 1024];
    let mut crc = Crc::new();
    let mut written = 0u64;
    loop {
        let n = decoder
            .read(&mut buf)
            .map_err(|e| AppError::Io(format!("本机解压 ZIP 数据流失败: {e}")))?;
        if n == 0 {
            break;
        }
        written += n as u64;
        if written > max_uncomp_bytes {
            return Err(AppError::InvalidInput(format!(
                "解压后体积超过单文件预览上限（{} MB），已中止解压。",
                max_uncomp_bytes / (1024 * 1024)
            )));
        }
        crc.update(&buf[..n]);
        out.write_all(&buf[..n])?;
    }
    out.flush()?;

    if written != expected_uncomp_size {
        return Err(AppError::Io(format!(
            "ZIP 解压长度不匹配（期望 {expected_uncomp_size} 字节，实际 {written} 字节）"
        )));
    }
    if crc.sum() != expected_crc32 {
        return Err(AppError::Io("ZIP 条目 CRC32 校验失败，数据可能已损坏".into()));
    }
    Ok(written)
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

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    fn make_sample_zip(method: CompressionMethod, extra_lfh_diff: bool) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut zw = ZipWriter::new(&mut buf);
            let opts = SimpleFileOptions::default().compression_method(method);
            zw.start_file("nested/hello.txt", opts).unwrap();
            zw.write_all(b"hello pure rust remote zip payload! ").unwrap();
            zw.write_all(&vec![b'A'; 4096]).unwrap();
            if extra_lfh_diff {
                zw.start_file("cloud/map.pcd", opts).unwrap();
                zw.write_all(b"VERSION .7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH 1\nHEIGHT 1\nPOINTS 1\nDATA ascii\n1 2 3\n")
                    .unwrap();
            }
            zw.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn parses_cd_and_inflates_stored_and_deflated_with_crc_verification() {
        for method in [CompressionMethod::Stored, CompressionMethod::Deflated] {
            let zip_bytes = make_sample_zip(method, true);
            let eocd = find_eocd(&zip_bytes).unwrap();
            let total = u16::from_le_bytes([zip_bytes[eocd + 10], zip_bytes[eocd + 11]]) as usize;
            let cd_size = u32::from_le_bytes([
                zip_bytes[eocd + 12],
                zip_bytes[eocd + 13],
                zip_bytes[eocd + 14],
                zip_bytes[eocd + 15],
            ]) as usize;
            let cd_off = u32::from_le_bytes([
                zip_bytes[eocd + 16],
                zip_bytes[eocd + 17],
                zip_bytes[eocd + 18],
                zip_bytes[eocd + 19],
            ]) as usize;

            let (entries, count, truncated, _) =
                parse_central_directory_entries(&zip_bytes[cd_off..cd_off + cd_size], total)
                    .unwrap();
            assert_eq!(count, 2);
            assert!(!truncated);

            let e = entries.iter().find(|x| x.path == "cloud/map.pcd").unwrap();
            let lfh_off = e.local_header_offset as usize;
            let data_rel = parse_lfh_data_offset(&zip_bytes[lfh_off..]).unwrap();
            let comp = &zip_bytes[lfh_off + data_rel..lfh_off + data_rel + e.comp_size as usize];

            let tmp = tempfile::NamedTempFile::new().unwrap();
            let written = inflate_and_verify_bytes(
                comp,
                e.method,
                e.uncomp_size,
                e.crc32,
                32 * 1024 * 1024,
                tmp.path(),
            )
            .unwrap();
            assert_eq!(written, e.uncomp_size);
            let text = std::fs::read_to_string(tmp.path()).unwrap();
            assert!(text.contains("DATA ascii"));

            // Corrupt CRC must be rejected!
            let bad = inflate_and_verify_bytes(
                comp,
                e.method,
                e.uncomp_size,
                e.crc32 ^ 0xDEAD_BEEF,
                32 * 1024 * 1024,
                tmp.path(),
            );
            assert!(bad.is_err());
        }
    }

    #[test]
    fn parses_zip64_and_unicode_extra_fields() {
        let mut cd = Vec::new();
        let raw_name = b"legacy.pcd";
        let utf8_name = "中文目录/点云.pcd".as_bytes();
        let mut name_crc = Crc::new();
        name_crc.update(raw_name);

        let mut extra = Vec::new();
        // 0x0001 ZIP64 extra (uncomp, comp, offset)
        extra.extend_from_slice(&0x0001u16.to_le_bytes());
        extra.extend_from_slice(&24u16.to_le_bytes());
        extra.extend_from_slice(&5_000_000_000u64.to_le_bytes());
        extra.extend_from_slice(&4_500_000_000u64.to_le_bytes());
        extra.extend_from_slice(&6_000_000_000u64.to_le_bytes());
        // 0x7075 Info-ZIP Unicode Path
        extra.extend_from_slice(&0x7075u16.to_le_bytes());
        extra.extend_from_slice(&((5 + utf8_name.len()) as u16).to_le_bytes());
        extra.push(1u8);
        extra.extend_from_slice(&name_crc.sum().to_le_bytes());
        extra.extend_from_slice(utf8_name);

        cd.extend_from_slice(b"PK\x01\x02");
        cd.extend_from_slice(&[20, 0, 45, 0]); // versions
        cd.extend_from_slice(&0u16.to_le_bytes()); // flags
        cd.extend_from_slice(&8u16.to_le_bytes()); // deflate
        cd.extend_from_slice(&0u16.to_le_bytes()); // time
        cd.extend_from_slice(&0u16.to_le_bytes()); // date
        cd.extend_from_slice(&0x12345678u32.to_le_bytes()); // crc
        cd.extend_from_slice(&0xFFFF_FFFFu32.to_le_bytes()); // comp (zip64)
        cd.extend_from_slice(&0xFFFF_FFFFu32.to_le_bytes()); // uncomp (zip64)
        cd.extend_from_slice(&(raw_name.len() as u16).to_le_bytes());
        cd.extend_from_slice(&(extra.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes()); // comment len
        cd.extend_from_slice(&0u16.to_le_bytes()); // disk
        cd.extend_from_slice(&0u16.to_le_bytes()); // internal attr
        cd.extend_from_slice(&0u32.to_le_bytes()); // external attr
        cd.extend_from_slice(&0xFFFF_FFFFu32.to_le_bytes()); // lfh offset (zip64)
        cd.extend_from_slice(raw_name);
        cd.extend_from_slice(&extra);

        let (entries, count, _, _) = parse_central_directory_entries(&cd, 1).unwrap();
        assert_eq!(count, 1);
        assert_eq!(entries[0].path, "中文目录/点云.pcd");
        assert_eq!(entries[0].uncomp_size, 5_000_000_000);
        assert_eq!(entries[0].comp_size, 4_500_000_000);
        assert_eq!(entries[0].local_header_offset, 6_000_000_000);
    }

    #[test]
    fn rejects_zip_bomb_exceeding_max_uncomp_bytes() {
        let zip_bytes = make_sample_zip(CompressionMethod::Deflated, false);
        let eocd = find_eocd(&zip_bytes).unwrap();
        let cd_size = u32::from_le_bytes([
            zip_bytes[eocd + 12],
            zip_bytes[eocd + 13],
            zip_bytes[eocd + 14],
            zip_bytes[eocd + 15],
        ]) as usize;
        let cd_off = u32::from_le_bytes([
            zip_bytes[eocd + 16],
            zip_bytes[eocd + 17],
            zip_bytes[eocd + 18],
            zip_bytes[eocd + 19],
        ]) as usize;
        let (entries, _, _, _) =
            parse_central_directory_entries(&zip_bytes[cd_off..cd_off + cd_size], 1).unwrap();
        let e = &entries[0];
        let lfh_off = e.local_header_offset as usize;
        let data_rel = parse_lfh_data_offset(&zip_bytes[lfh_off..]).unwrap();
        let comp = &zip_bytes[lfh_off + data_rel..lfh_off + data_rel + e.comp_size as usize];

        let tmp = tempfile::NamedTempFile::new().unwrap();
        let res = inflate_and_verify_bytes(comp, e.method, e.uncomp_size, e.crc32, 128, tmp.path());
        assert!(res.is_err());
    }
}
