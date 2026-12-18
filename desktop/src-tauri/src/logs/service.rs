use crate::error::{AppError, AppResult};
use crate::files::service::is_permission_error;
use crate::files::sudo_read::{
    clean_permission_msg, list_remote_dir_sudo, read_remote_range_sudo, read_remote_tail_sudo,
    stat_remote_file_sudo,
};
use crate::runtime::{DataFreshness, DeviceRuntimeManager, DeviceTransport};
use crate::ssh::SshConnection;
use crate::storage::Storage;
use chrono::{DateTime, Local, TimeZone, Utc};
use flate2::read::GzDecoder;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::sync::CancellationToken;
use zip::write::SimpleFileOptions;

pub(super) const DEFAULT_TAIL_BYTES: u64 = 256 * 1024;
/// Cap each live IPC chunk to 64 KB so burst log storms never blast huge JSON frames into WKWebView.
pub(super) const STREAM_CHUNK_MAX: usize = 64 * 1024;
/// If a paused/offline log grew by more than this while backgrounded, jump to the newest tail
/// immediately instead of crawling megabytes of backlog in slow chunks.
pub(super) const MAX_BACKFILL_BYTES: u64 = 512 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFileItem {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub mtime: i64,
    pub is_gz: bool,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogDateGroup {
    pub date: String,
    pub label: String,
    pub is_today: bool,
    pub files: Vec<LogFileItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSubdirItem {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogTreeResponse {
    pub device_id: String,
    pub resolved_root: String,
    pub conn_epoch: u64,
    pub dates: Vec<LogDateGroup>,
    #[serde(default)]
    pub subdirs: Vec<LogSubdirItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSnapshot {
    pub device_id: String,
    pub path: String,
    pub conn_epoch: u64,
    pub freshness: DataFreshness,
    pub lines: Vec<String>,
    /// Byte offset where `lines[0]` begins in the file (0 when at start of file).
    pub start_offset: u64,
    pub byte_offset: u64,
    pub total_bytes: u64,
    pub truncated_before: bool,
    pub is_gz: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEarlierChunk {
    pub device_id: String,
    pub path: String,
    pub lines: Vec<String>,
    pub start_offset: u64,
    pub truncated_before: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogChunkEvent {
    pub stream_id: String,
    pub device_id: String,
    pub path: String,
    pub conn_epoch: u64,
    pub lines: Vec<String>,
    pub byte_offset: u64,
    pub total_bytes: u64,
    /// True if file was rotated/truncated and frontend should replace buffer
    pub reset: bool,
    /// True if lines were backfilled after WarmIdle resume or Reconnect
    pub backfilled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LogStreamState {
    Syncing,
    Live,
    Paused,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LogStreamMode {
    Push,
    Poll,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogStreamStatusEvent {
    pub stream_id: String,
    pub device_id: String,
    pub path: String,
    pub conn_epoch: u64,
    pub state: LogStreamState,
    pub mode: Option<LogStreamMode>,
    pub error: Option<String>,
    pub updated_at: String,
}

pub trait LogEventSink: Send + Sync + 'static {
    fn emit_chunk(&self, chunk: LogChunkEvent);
    fn emit_stream_status(&self, _status: LogStreamStatusEvent) {}
}

#[derive(Default)]
pub struct NoopLogSink;

impl LogEventSink for NoopLogSink {
    fn emit_chunk(&self, _chunk: LogChunkEvent) {}
}

pub(super) struct ActiveStreamHandle {
    pub(super) device_id: String,
    pub(super) cancel: CancellationToken,
}

#[derive(Clone)]
pub struct LogService {
    storage: Storage,
    pub(super) runtime: DeviceRuntimeManager,
    pub(super) sink: Arc<dyn LogEventSink>,
    pub(super) streams: Arc<Mutex<HashMap<String, ActiveStreamHandle>>>,
}

impl LogService {
    pub fn new(
        storage: Storage,
        runtime: DeviceRuntimeManager,
        sink: Arc<dyn LogEventSink>,
    ) -> Self {
        Self {
            storage,
            runtime,
            sink,
            streams: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn list_log_dates(
        &self,
        device_id: &str,
        override_root: Option<&str>,
    ) -> AppResult<LogTreeResponse> {
        let dev = self.storage.get_device(device_id)?;
        let custom_override = override_root.filter(|s| !s.trim().is_empty());
        let root_raw = custom_override.unwrap_or(&dev.log_root);
        let fallback_username = if custom_override.is_none() {
            Some(dev.username.as_str())
        } else {
            None
        };

        let (transport, epoch) = self
            .runtime
            .get_transport(device_id, Duration::from_secs(20))
            .await?;

        let (resolved_root, dates, subdirs) = match transport {
            DeviceTransport::Local => list_local_log_dates(root_raw)?,
            DeviceTransport::Ssh(conn) => {
                let device_pw = self.runtime.device_password(device_id);
                match list_remote_log_dates(&conn, root_raw, fallback_username, device_pw).await {
                    Ok(res) => res,
                    Err(err) => {
                        conn.maybe_reset_sftp_on_error(&err).await;
                        if conn.is_closed() {
                            self.runtime.report_transport_drop(
                                device_id,
                                epoch,
                                err.to_string(),
                            );
                        }
                        return Err(err);
                    }
                }
            }
            #[cfg(test)]
            DeviceTransport::Mock { .. } => (root_raw.to_string(), Vec::new(), Vec::new()),
        };

        self.runtime.mark_synced(device_id, epoch);
        Ok(LogTreeResponse {
            device_id: device_id.to_string(),
            resolved_root,
            conn_epoch: epoch,
            dates,
            subdirs,
        })
    }

    pub async fn read_log_tail(
        &self,
        device_id: &str,
        path: &str,
        tail_bytes: Option<u64>,
    ) -> AppResult<LogSnapshot> {
        let max_bytes = tail_bytes
            .unwrap_or(DEFAULT_TAIL_BYTES)
            .clamp(4096, 16 * 1024 * 1024);
        let (transport, epoch) = self
            .runtime
            .get_transport(device_id, Duration::from_secs(20))
            .await?;

        let is_gz = path.to_ascii_lowercase().ends_with(".gz");
        let (raw, total_bytes, raw_start) = match transport {
            DeviceTransport::Local => read_local_tail(Path::new(path), max_bytes, is_gz)?,
            DeviceTransport::Ssh(conn) => {
                let device_pw = self.runtime.device_password(device_id);
                match read_remote_tail(&conn, path, max_bytes, is_gz, device_pw.as_deref()).await {
                    Ok(res) => res,
                    Err(err) => {
                        conn.maybe_reset_sftp_on_error(&err).await;
                        if conn.is_closed() {
                            self.runtime.report_transport_drop(
                                device_id,
                                epoch,
                                err.to_string(),
                            );
                        }
                        return Err(err);
                    }
                }
            }
            #[cfg(test)]
            DeviceTransport::Mock { .. } => (Vec::new(), 0, 0),
        };

        let (slice, start_offset, truncated_before) = if is_gz {
            (&raw[..], 0u64, false)
        } else {
            if is_likely_binary(&raw) {
                return Err(AppError::InvalidInput(
                    "检测到二进制文件，暂不支持文本预览（可点击右侧按钮直接下载）".into(),
                ));
            }
            if raw_start > 0 {
                // Align cleanly to the byte immediately after the first '\n' so we never split a line
                // AND subsequent `read_log_before(..., start_offset)` joins with zero duplicate/missing lines.
                if let Some(pos) = raw.iter().position(|&b| b == b'\n') {
                    let aligned = raw_start + (pos as u64) + 1;
                    (&raw[pos + 1..], aligned, aligned > 0)
                } else {
                    (&raw[..], raw_start, true)
                }
            } else {
                (&raw[..], 0u64, false)
            }
        };

        let text = if is_gz {
            decompress_gzip_lossy(slice)?
        } else {
            String::from_utf8_lossy(slice).into_owned()
        };

        let lines: Vec<String> = text
            .lines()
            .map(|l| l.trim_end_matches('\r').to_string())
            .collect();

        self.runtime.mark_synced(device_id, epoch);
        let snap = self.runtime.snapshot(device_id);

        Ok(LogSnapshot {
            device_id: device_id.to_string(),
            path: path.to_string(),
            conn_epoch: epoch,
            freshness: snap.freshness,
            lines,
            start_offset,
            byte_offset: total_bytes,
            total_bytes,
            truncated_before,
            is_gz,
        })
    }

    /// Read an earlier chunk of a log file strictly ending at `before_offset`,
    /// aligned cleanly to a line boundary so prepending in the UI never splits or duplicates lines.
    pub async fn read_log_before(
        &self,
        device_id: &str,
        path: &str,
        before_offset: u64,
        chunk_bytes: Option<u64>,
    ) -> AppResult<LogEarlierChunk> {
        if before_offset == 0 {
            return Ok(LogEarlierChunk {
                device_id: device_id.to_string(),
                path: path.to_string(),
                lines: Vec::new(),
                start_offset: 0,
                truncated_before: false,
            });
        }
        let max_bytes = chunk_bytes
            .unwrap_or(1024 * 1024)
            .clamp(64 * 1024, 16 * 1024 * 1024);
        let (transport, epoch) = self
            .runtime
            .get_transport(device_id, Duration::from_secs(20))
            .await?;

        let raw_start = before_offset.saturating_sub(max_bytes);
        let read_len = before_offset - raw_start;

        let raw = match transport {
            DeviceTransport::Local => read_local_range(Path::new(path), raw_start, read_len)?,
            DeviceTransport::Ssh(conn) => {
                let device_pw = self.runtime.device_password(device_id);
                match read_remote_range(&conn, path, raw_start, read_len, device_pw.as_deref()).await {
                    Ok(res) => res,
                    Err(err) => {
                        conn.maybe_reset_sftp_on_error(&err).await;
                        if conn.is_closed() {
                            self.runtime.report_transport_drop(
                                device_id,
                                epoch,
                                err.to_string(),
                            );
                        }
                        return Err(err);
                    }
                }
            }
            #[cfg(test)]
            DeviceTransport::Mock { .. } => Vec::new(),
        };

        let (slice, actual_start) = if raw_start > 0 {
            if let Some(pos) = raw.iter().position(|&b| b == b'\n') {
                (&raw[pos + 1..], raw_start + (pos as u64) + 1)
            } else {
                (&raw[..], raw_start)
            }
        } else {
            (&raw[..], 0u64)
        };

        let text = String::from_utf8_lossy(slice);
        let lines: Vec<String> = text
            .lines()
            .map(|l| l.trim_end_matches('\r').to_string())
            .collect();

        Ok(LogEarlierChunk {
            device_id: device_id.to_string(),
            path: path.to_string(),
            lines,
            start_offset: actual_start,
            truncated_before: actual_start > 0,
        })
    }

    pub fn stop_stream(&self, stream_id: &str) {
        if let Some(handle) = self.streams.lock().unwrap().remove(stream_id) {
            handle.cancel.cancel();
        }
    }

    pub fn stop_streams_for_device(&self, device_id: &str) {
        let mut guard = self.streams.lock().unwrap();
        let keys: Vec<String> = guard
            .iter()
            .filter(|(_, h)| h.device_id == device_id)
            .map(|(k, _)| k.clone())
            .collect();
        for k in keys {
            if let Some(h) = guard.remove(&k) {
                h.cancel.cancel();
            }
        }
    }

    pub fn stop_all(&self) {
        let mut guard = self.streams.lock().unwrap();
        for (_, h) in guard.drain() {
            h.cancel.cancel();
        }
    }

    pub async fn download_log_file(
        &self,
        device_id: &str,
        remote_path: &str,
        local_dest: &Path,
    ) -> AppResult<u64> {
        let cancel = CancellationToken::new();
        let (transport, _) = self
            .runtime
            .get_transfer_transport(device_id, Duration::from_secs(20), &cancel)
            .await?;

        if let Some(parent) = local_dest.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let res = match transport {
            DeviceTransport::Local => {
                let src = Path::new(remote_path);
                if is_same_local_path(src, local_dest) {
                    return Err(AppError::InvalidInput(
                        "目标路径与源文件相同，已取消操作以防止覆盖源文件".into(),
                    ));
                }
                let bytes = std::fs::copy(src, local_dest)?;
                Ok(bytes)
            }
            DeviceTransport::Ssh(conn) => {
                let sftp = conn.sftp().await?;
                let mut remote = sftp
                    .open(remote_path)
                    .await
                    .map_err(|e| AppError::Io(format!("打开远端日志失败: {e}")))?;
                let mut local = tokio::fs::File::create(local_dest).await?;
                let copied = tokio::io::copy(&mut remote, &mut local).await?;
                Ok(copied)
            }
            #[cfg(test)]
            DeviceTransport::Mock { .. } => Ok(0),
        };
        self.runtime.touch_transfer_transport(device_id);
        res
    }

    pub async fn download_day_zip(
        &self,
        device_id: &str,
        remote_paths: &[String],
        local_zip_dest: &Path,
    ) -> AppResult<u64> {
        let cancel = CancellationToken::new();
        let (transport, _) = self
            .runtime
            .get_transfer_transport(device_id, Duration::from_secs(20), &cancel)
            .await?;
        if let Some(parent) = local_zip_dest.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let file = std::fs::File::create(local_zip_dest)?;
        let mut zip = zip::ZipWriter::new(file);
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        let mut total = 0u64;
        let mut chunk = vec![0u8; 128 * 1024];

        for rp in remote_paths {
            let name = Path::new(rp)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "log.txt".into());

            zip.start_file(name, options)
                .map_err(|e| AppError::Io(format!("写入压缩包失败: {e}")))?;

            match &transport {
                DeviceTransport::Local => {
                    let mut f = std::fs::File::open(rp)?;
                    let copied = std::io::copy(&mut f, &mut zip)?;
                    total += copied;
                }
                DeviceTransport::Ssh(conn) => {
                    let sftp = conn.sftp().await?;
                    let mut rf = sftp
                        .open(rp)
                        .await
                        .map_err(|e| AppError::Io(format!("读取 {rp} 失败: {e}")))?;
                    loop {
                        let n = rf.read(&mut chunk).await?;
                        if n == 0 {
                            break;
                        }
                        zip.write_all(&chunk[..n])?;
                        total += n as u64;
                    }
                }
                #[cfg(test)]
                DeviceTransport::Mock { .. } => {}
            }
        }
        zip.finish()
            .map_err(|e| AppError::Io(format!("完成压缩包失败: {e}")))?;
        self.runtime.touch_transfer_transport(device_id);
        Ok(total)
    }
}

// ------------------------------------------------------------------
// Helpers: Date-grouped listing, tail reading, delta reading
// ------------------------------------------------------------------

fn today_and_yesterday() -> (String, String) {
    let now = Local::now().date_naive();
    let today = now.format("%Y-%m-%d").to_string();
    let yesterday = (now - chrono::Duration::days(1))
        .format("%Y-%m-%d")
        .to_string();
    (today, yesterday)
}

fn format_date_label(date: &str, today: &str, yesterday: &str) -> (String, bool) {
    if date == today {
        (format!("今天 · {}", &date[5..]), true)
    } else if date == yesterday {
        (format!("昨天 · {}", &date[5..]), false)
    } else {
        (date.to_string(), false)
    }
}

fn parse_date_dirname(name: &str) -> Option<String> {
    let trimmed = name.trim();
    if trimmed.len() == 10
        && trimmed.as_bytes()[4] == b'-'
        && trimmed.as_bytes()[7] == b'-'
        && trimmed.replace('-', "").chars().all(|c| c.is_ascii_digit())
    {
        return Some(trimmed.to_string());
    }
    if trimmed.len() == 8 && trimmed.chars().all(|c| c.is_ascii_digit()) {
        return Some(format!(
            "{}-{}-{}",
            &trimmed[0..4],
            &trimmed[4..6],
            &trimmed[6..8]
        ));
    }
    if trimmed.len() == 10
        && trimmed.as_bytes()[4] == b'_'
        && trimmed.as_bytes()[7] == b'_'
        && trimmed.replace('_', "").chars().all(|c| c.is_ascii_digit())
    {
        return Some(trimmed.replace('_', "-"));
    }
    None
}

fn date_from_unix(secs: i64) -> String {
    Utc.timestamp_opt(secs, 0)
        .single()
        .map(|dt: DateTime<Utc>| dt.with_timezone(&Local).format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| Local::now().format("%Y-%m-%d").to_string())
}

fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let (mut i, mut j) = (0usize, 0usize);

    while i < ab.len() && j < bb.len() {
        if ab[i].is_ascii_digit() && bb[j].is_ascii_digit() {
            let i0 = i;
            while i < ab.len() && ab[i].is_ascii_digit() {
                i += 1;
            }
            let j0 = j;
            while j < bb.len() && bb[j].is_ascii_digit() {
                j += 1;
            }
            let a_num = &ab[i0..i];
            let b_num = &bb[j0..j];
            let a_trim = a_num
                .iter()
                .position(|&c| c != b'0')
                .map_or(&a_num[a_num.len() - 1..], |p| &a_num[p..]);
            let b_trim = b_num
                .iter()
                .position(|&c| c != b'0')
                .map_or(&b_num[b_num.len() - 1..], |p| &b_num[p..]);
            let ord = a_trim
                .len()
                .cmp(&b_trim.len())
                .then_with(|| a_trim.cmp(b_trim))
                .then_with(|| a_num.len().cmp(&b_num.len()));
            if ord != Ordering::Equal {
                return ord;
            }
        } else {
            let ca = ab[i].to_ascii_lowercase();
            let cb = bb[j].to_ascii_lowercase();
            let ord = ca.cmp(&cb);
            if ord != Ordering::Equal {
                return ord;
            }
            i += 1;
            j += 1;
        }
    }
    ab.len().cmp(&bb.len()).then_with(|| a.cmp(b))
}

fn build_date_groups(mut map: BTreeMap<String, Vec<LogFileItem>>) -> Vec<LogDateGroup> {
    let (today, yesterday) = today_and_yesterday();
    let now_secs = Utc::now().timestamp();
    let mut groups: Vec<LogDateGroup> = map
        .iter_mut()
        .rev() // newest date first
        .map(|(date, files)| {
            // Stable, predictable order: live/plain logs first, then .gz archives, naturally sorted by name
            files.sort_by(|a, b| {
                a.is_gz
                    .cmp(&b.is_gz)
                    .then_with(|| natural_cmp(&a.name, &b.name))
            });
            for f in files.iter_mut() {
                f.active = !f.is_gz && (now_secs - f.mtime).abs() < 3600;
            }
            let (label, is_today) = format_date_label(date, &today, &yesterday);
            LogDateGroup {
                date: date.clone(),
                label,
                is_today,
                files: std::mem::take(files),
            }
        })
        .collect();
    groups.sort_by(|a, b| b.date.cmp(&a.date));
    groups
}

fn resolve_local_path(raw: &str) -> PathBuf {
    if raw == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(raw)
}

fn is_likely_binary(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(4096)];
    if sample.is_empty() {
        return false;
    }
    if sample.contains(&0) {
        return true;
    }
    let non_text = sample
        .iter()
        .filter(|&&b| b < 0x09 || (b > 0x0d && b < 0x20))
        .count();
    non_text * 10 > sample.len() * 3
}

fn list_local_log_dates(root_raw: &str) -> AppResult<(String, Vec<LogDateGroup>, Vec<LogSubdirItem>)> {
    let root = resolve_local_path(root_raw);
    let resolved = root.to_string_lossy().into_owned();
    if !root.exists() {
        return Ok((resolved, Vec::new(), Vec::new()));
    }

    let mut grouped: BTreeMap<String, Vec<LogFileItem>> = BTreeMap::new();
    let mut subdirs: Vec<LogSubdirItem> = Vec::new();
    for entry in std::fs::read_dir(&root)?.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if meta.is_dir() {
            if let Some(date_key) = parse_date_dirname(&name) {
                let mut items = Vec::new();
                if let Ok(sub_rd) = std::fs::read_dir(entry.path()) {
                    for sub in sub_rd.flatten() {
                        if let Ok(sm) = sub.metadata() {
                            if sm.is_file() {
                                let fname = sub.file_name().to_string_lossy().into_owned();
                                let mtime = sm
                                    .modified()
                                    .ok()
                                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                    .map(|d| d.as_secs() as i64)
                                    .unwrap_or(0);
                                items.push(LogFileItem {
                                    is_gz: fname.to_ascii_lowercase().ends_with(".gz"),
                                    name: fname,
                                    path: sub.path().to_string_lossy().into_owned(),
                                    size: sm.len(),
                                    mtime,
                                    active: false,
                                });
                            }
                        }
                    }
                }
                grouped.entry(date_key).or_default().extend(items);
            } else {
                subdirs.push(LogSubdirItem {
                    name,
                    path: entry.path().to_string_lossy().into_owned(),
                });
            }
        } else if meta.is_file() {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let date_key = date_from_unix(mtime);
            grouped.entry(date_key).or_default().push(LogFileItem {
                is_gz: name.to_ascii_lowercase().ends_with(".gz"),
                name,
                path: entry.path().to_string_lossy().into_owned(),
                size: meta.len(),
                mtime,
                active: false,
            });
        }
    }

    subdirs.sort_by_key(|a| a.name.to_lowercase());
    Ok((resolved, build_date_groups(grouped), subdirs))
}

async fn resolve_remote_path(sftp: &SftpSession, raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed == "~" || trimmed.starts_with("~/") {
        let home = sftp
            .canonicalize(".")
            .await
            .map_err(|e| AppError::Io(format!("解析远端主目录失败: {e}")))?;
        if trimmed == "~" {
            return Ok(home);
        }
        return Ok(format!(
            "{}/{}",
            home.trim_end_matches('/'),
            &trimmed[2..]
        ));
    }
    Ok(trimmed.to_string())
}

async fn list_remote_log_dates(
    conn: &Arc<SshConnection>,
    root_raw: &str,
    fallback_username: Option<&str>,
    device_pw: Option<String>,
) -> AppResult<(String, Vec<LogDateGroup>, Vec<LogSubdirItem>)> {
    let sftp = conn.sftp().await?;
    let mut root = resolve_remote_path(&sftp, root_raw).await?;
    let mut grouped: BTreeMap<String, Vec<LogFileItem>> = BTreeMap::new();
    let mut date_dirs: Vec<(String, String)> = Vec::new();
    let mut subdirs: Vec<LogSubdirItem> = Vec::new();

    match sftp.read_dir(&root).await {
        Ok(entries) => {
            for entry in entries {
                let name = entry.file_name();
                if name.starts_with('.') {
                    continue;
                }
                let meta = entry.metadata();
                let full_path = if root == "/" {
                    format!("/{name}")
                } else {
                    format!("{}/{}", root.trim_end_matches('/'), name)
                };
                if meta.is_dir() {
                    if let Some(date_key) = parse_date_dirname(&name) {
                        date_dirs.push((date_key, full_path));
                    } else {
                        subdirs.push(LogSubdirItem {
                            name,
                            path: full_path,
                        });
                    }
                } else if meta.is_regular() {
                    let mtime = meta.mtime.map(i64::from).unwrap_or(0);
                    let date_key = date_from_unix(mtime);
                    grouped.entry(date_key).or_default().push(LogFileItem {
                        is_gz: name.to_ascii_lowercase().ends_with(".gz"),
                        name,
                        path: full_path,
                        size: meta.size.unwrap_or(0),
                        mtime,
                        active: false,
                    });
                }
            }
        }
        Err(err) => {
            let msg = err.to_string();
            if is_permission_error(&msg) {
                if let Ok(listing) = list_remote_dir_sudo(conn, device_pw.as_deref(), &root).await {
                    root = listing.resolved_path;
                    for entry in listing.entries {
                        if entry.name.starts_with('.') {
                            continue;
                        }
                        if entry.is_dir {
                            if let Some(date_key) = parse_date_dirname(&entry.name) {
                                date_dirs.push((date_key, entry.path));
                            } else {
                                subdirs.push(LogSubdirItem {
                                    name: entry.name,
                                    path: entry.path,
                                });
                            }
                        } else {
                            let date_key = date_from_unix(entry.mtime);
                            grouped.entry(date_key).or_default().push(LogFileItem {
                                is_gz: entry.name.to_ascii_lowercase().ends_with(".gz"),
                                name: entry.name,
                                path: entry.path,
                                size: entry.size,
                                mtime: entry.mtime,
                                active: false,
                            });
                        }
                    }
                } else {
                    return Ok((root, Vec::new(), Vec::new()));
                }
            } else {
                // Backwards-compatible fallback when a companion board (e.g. Unitree) previously
                // inherited its host's `/home/<other_user>/...` log root.
                let adapted = fallback_username
                    .and_then(|u| crate::storage::devices_repo::adapt_home_path_for_username(&root, u));
                if let Some(alt_root) = adapted {
                    if let Ok(entries) = sftp.read_dir(&alt_root).await {
                        root = alt_root;
                        for entry in entries {
                            let name = entry.file_name();
                            if name.starts_with('.') {
                                continue;
                            }
                            let meta = entry.metadata();
                            let full_path = if root == "/" {
                                format!("/{name}")
                            } else {
                                format!("{}/{}", root.trim_end_matches('/'), name)
                            };
                            if meta.is_dir() {
                                if let Some(date_key) = parse_date_dirname(&name) {
                                    date_dirs.push((date_key, full_path));
                                } else {
                                    subdirs.push(LogSubdirItem {
                                        name,
                                        path: full_path,
                                    });
                                }
                            } else if meta.is_regular() {
                                let mtime = meta.mtime.map(i64::from).unwrap_or(0);
                                let date_key = date_from_unix(mtime);
                                grouped.entry(date_key).or_default().push(LogFileItem {
                                    is_gz: name.to_ascii_lowercase().ends_with(".gz"),
                                    name,
                                    path: full_path,
                                    size: meta.size.unwrap_or(0),
                                    mtime,
                                    active: false,
                                });
                            }
                        }
                    } else {
                        return Ok((root, Vec::new(), Vec::new()));
                    }
                } else {
                    return Ok((root, Vec::new(), Vec::new()));
                }
            }
        }
    }

    // Read newest 14 date subdirectories concurrently (bounded parallelism over multiplexed SFTP)
    date_dirs.sort_by(|a, b| b.0.cmp(&a.0));
    let mut join_set = tokio::task::JoinSet::new();
    let mut pending = date_dirs.into_iter().take(14);
    let max_conc = 6usize;

    let spawn_one = |set: &mut tokio::task::JoinSet<(String, Vec<LogFileItem>)>,
                     sftp_arc: Arc<SftpSession>,
                     conn_arc: Arc<SshConnection>,
                     pw_opt: Option<String>,
                     date_key: String,
                     dir_path: String| {
        set.spawn(async move {
            let mut items = Vec::new();
            match sftp_arc.read_dir(&dir_path).await {
                Ok(sub_entries) => {
                    for sub in sub_entries {
                        let fname = sub.file_name();
                        if fname.starts_with('.') {
                            continue;
                        }
                        let sm = sub.metadata();
                        if sm.is_regular() {
                            items.push(LogFileItem {
                                is_gz: fname.to_ascii_lowercase().ends_with(".gz"),
                                path: format!("{}/{}", dir_path.trim_end_matches('/'), fname),
                                name: fname,
                                size: sm.size.unwrap_or(0),
                                mtime: sm.mtime.map(i64::from).unwrap_or(0),
                                active: false,
                            });
                        }
                    }
                }
                Err(e) if is_permission_error(&e.to_string()) => {
                    if let Ok(listing) =
                        list_remote_dir_sudo(&conn_arc, pw_opt.as_deref(), &dir_path).await
                    {
                        for entry in listing.entries {
                            if entry.name.starts_with('.') || entry.is_dir {
                                continue;
                            }
                            items.push(LogFileItem {
                                is_gz: entry.name.to_ascii_lowercase().ends_with(".gz"),
                                path: entry.path,
                                name: entry.name,
                                size: entry.size,
                                mtime: entry.mtime,
                                active: false,
                            });
                        }
                    }
                }
                Err(_) => {}
            }
            (date_key, items)
        });
    };

    for _ in 0..max_conc {
        if let Some((date_key, dir_path)) = pending.next() {
            spawn_one(
                &mut join_set,
                Arc::clone(&sftp),
                Arc::clone(conn),
                device_pw.clone(),
                date_key,
                dir_path,
            );
        }
    }
    while let Some(res) = join_set.join_next().await {
        if let Ok((date_key, items)) = res {
            grouped.entry(date_key).or_default().extend(items);
        }
        if let Some((date_key, dir_path)) = pending.next() {
            spawn_one(
                &mut join_set,
                Arc::clone(&sftp),
                Arc::clone(conn),
                device_pw.clone(),
                date_key,
                dir_path,
            );
        }
    }

    subdirs.sort_by_key(|a| a.name.to_lowercase());
    Ok((root, build_date_groups(grouped), subdirs))
}

fn read_local_tail(path: &Path, max_bytes: u64, is_gz: bool) -> AppResult<(Vec<u8>, u64, u64)> {
    let mut file = std::fs::File::open(path)?;
    let total = file.metadata()?.len();
    if is_gz {
        // Cap compressed archive read to 16 MB for safety
        let mut buf = Vec::new();
        file.take(16 * 1024 * 1024).read_to_end(&mut buf)?;
        return Ok((buf, total, 0));
    }
    let start = total.saturating_sub(max_bytes);
    if start > 0 {
        file.seek(SeekFrom::Start(start))?;
    }
    let mut buf = Vec::with_capacity((total - start) as usize);
    file.read_to_end(&mut buf)?;
    Ok((buf, total, start))
}

fn read_local_range(path: &Path, start: u64, len: u64) -> AppResult<Vec<u8>> {
    let mut file = std::fs::File::open(path)?;
    if start > 0 {
        file.seek(SeekFrom::Start(start))?;
    }
    let to_read = len as usize;
    let mut buf = vec![0u8; to_read];
    let mut read_total = 0usize;
    while read_total < to_read {
        let n = file.read(&mut buf[read_total..])?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);
    Ok(buf)
}

pub(super) fn read_local_delta(
    path: &Path,
    last_offset: u64,
) -> AppResult<(Vec<u8>, u64, bool, u64, bool)> {
    let mut file = std::fs::File::open(path)?;
    let size = file.metadata()?.len();
    let (start, reset, skipped) = if size < last_offset {
        let s = size.saturating_sub(DEFAULT_TAIL_BYTES);
        (s, true, 0) // file truncated or rotated!
    } else if size == last_offset {
        return Ok((Vec::new(), size, false, 0, false));
    } else if size - last_offset > MAX_BACKFILL_BYTES {
        let s = size.saturating_sub(DEFAULT_TAIL_BYTES);
        (s, false, s.saturating_sub(last_offset))
    } else {
        (last_offset, false, 0)
    };
    file.seek(SeekFrom::Start(start))?;
    let to_read = (size - start).min(STREAM_CHUNK_MAX as u64) as usize;
    let mut buf = vec![0u8; to_read];
    let mut read_total = 0usize;
    while read_total < to_read {
        let n = file.read(&mut buf[read_total..])?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);
    let new_offset = start + read_total as u64;
    Ok((buf, new_offset, reset, skipped, new_offset < size))
}

async fn read_remote_tail(
    conn: &SshConnection,
    path: &str,
    max_bytes: u64,
    is_gz: bool,
    device_pw: Option<&str>,
) -> AppResult<(Vec<u8>, u64, u64)> {
    let sftp = conn.sftp().await?;
    let resolved = resolve_remote_path(&sftp, path).await?;
    let meta = match sftp.metadata(&resolved).await {
        Ok(m) => m,
        Err(e) => {
            let msg = e.to_string();
            if is_permission_error(&msg) {
                return read_remote_tail_sudo(conn, device_pw, &resolved, max_bytes, is_gz).await;
            }
            return Err(AppError::Io(format!(
                "读取日志属性失败: {}",
                clean_permission_msg(&msg)
            )));
        }
    };
    let total = meta.size.unwrap_or(0);

    let mut file = match sftp.open_with_flags(&resolved, OpenFlags::READ).await {
        Ok(f) => f,
        Err(e) => {
            let msg = e.to_string();
            if is_permission_error(&msg) {
                return read_remote_tail_sudo(conn, device_pw, &resolved, max_bytes, is_gz).await;
            }
            return Err(AppError::Io(format!(
                "打开日志文件失败: {}",
                clean_permission_msg(&msg)
            )));
        }
    };

    if is_gz {
        let mut buf = Vec::new();
        let mut limited = file.take(16 * 1024 * 1024);
        limited.read_to_end(&mut buf).await?;
        return Ok((buf, total, 0));
    }

    let start = total.saturating_sub(max_bytes);
    if start > 0 {
        file.seek(SeekFrom::Start(start)).await?;
    }
    let mut buf = Vec::with_capacity((total - start).min(max_bytes) as usize);
    file.read_to_end(&mut buf).await?;
    Ok((buf, total, start))
}

async fn read_remote_range(
    conn: &SshConnection,
    path: &str,
    start: u64,
    len: u64,
    device_pw: Option<&str>,
) -> AppResult<Vec<u8>> {
    let sftp = conn.sftp().await?;
    let resolved = resolve_remote_path(&sftp, path).await?;
    let mut file = match sftp.open_with_flags(&resolved, OpenFlags::READ).await {
        Ok(f) => f,
        Err(e) => {
            let msg = e.to_string();
            if is_permission_error(&msg) {
                return read_remote_range_sudo(conn, device_pw, &resolved, start, len).await;
            }
            return Err(AppError::Io(format!(
                "打开日志文件失败: {}",
                clean_permission_msg(&msg)
            )));
        }
    };
    if start > 0 {
        file.seek(SeekFrom::Start(start)).await?;
    }
    let to_read = len as usize;
    let mut buf = vec![0u8; to_read];
    let mut read_total = 0usize;
    while read_total < to_read {
        let n = file.read(&mut buf[read_total..]).await?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);
    Ok(buf)
}

pub(super) async fn read_remote_delta(
    conn: &SshConnection,
    path: &str,
    cached_resolved: Option<&str>,
    last_offset: u64,
    device_pw: Option<&str>,
) -> AppResult<(Vec<u8>, u64, bool, u64, bool, String)> {
    let sftp = conn.sftp().await?;
    let resolved = match cached_resolved {
        Some(p) => p.to_string(),
        None => resolve_remote_path(&sftp, path).await?,
    };
    let (size, use_sudo) = match sftp.metadata(&resolved).await {
        Ok(meta) => (meta.size.unwrap_or(0), false),
        Err(e) if is_permission_error(&e.to_string()) => {
            let (sz, _) = stat_remote_file_sudo(conn, device_pw, &resolved).await?;
            (sz, true)
        }
        Err(e) => {
            return Err(AppError::Io(format!(
                "读取日志状态失败: {}",
                clean_permission_msg(&e.to_string())
            )));
        }
    };
    let (start, reset, skipped) = if size < last_offset {
        let s = size.saturating_sub(DEFAULT_TAIL_BYTES);
        (s, true, 0)
    } else if size == last_offset {
        return Ok((Vec::new(), size, false, 0, false, resolved));
    } else if size - last_offset > MAX_BACKFILL_BYTES {
        let s = size.saturating_sub(DEFAULT_TAIL_BYTES);
        (s, false, s.saturating_sub(last_offset))
    } else {
        (last_offset, false, 0)
    };

    let to_read_u64 = (size - start).min(STREAM_CHUNK_MAX as u64);
    if use_sudo {
        let buf = read_remote_range_sudo(conn, device_pw, &resolved, start, to_read_u64).await?;
        let new_offset = start + buf.len() as u64;
        return Ok((buf, new_offset, reset, skipped, new_offset < size, resolved));
    }

    let mut file = match sftp.open_with_flags(&resolved, OpenFlags::READ).await {
        Ok(f) => f,
        Err(e) if is_permission_error(&e.to_string()) => {
            let buf =
                read_remote_range_sudo(conn, device_pw, &resolved, start, to_read_u64).await?;
            let new_offset = start + buf.len() as u64;
            return Ok((buf, new_offset, reset, skipped, new_offset < size, resolved));
        }
        Err(e) => {
            return Err(AppError::Io(format!(
                "打开日志失败: {}",
                clean_permission_msg(&e.to_string())
            )));
        }
    };
    file.seek(SeekFrom::Start(start)).await?;
    let to_read = to_read_u64 as usize;
    let mut buf = vec![0u8; to_read];
    let mut read_total = 0usize;
    while read_total < to_read {
        let n = file.read(&mut buf[read_total..]).await?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);
    let new_offset = start + read_total as u64;
    Ok((buf, new_offset, reset, skipped, new_offset < size, resolved))
}

fn decompress_gzip_lossy(raw: &[u8]) -> AppResult<String> {
    let mut decoder = GzDecoder::new(raw);
    let mut out = Vec::new();
    decoder
        .read_to_end(&mut out)
        .map_err(|e| AppError::Io(format!("解压 .gz 日志失败: {e}")))?;
    Ok(String::from_utf8_lossy(&out).into_owned())
}

fn is_same_local_path(src: &Path, dst: &Path) -> bool {
    if src == dst {
        return true;
    }
    if let (Ok(c_src), Ok(c_dst)) = (std::fs::canonicalize(src), std::fs::canonicalize(dst)) {
        if c_src == c_dst {
            return true;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(m_src), Ok(m_dst)) = (std::fs::metadata(src), std::fs::metadata(dst)) {
            if m_src.dev() == m_dst.dev() && m_src.ino() == m_dst.ino() {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::NoopEventSink;
    use crate::storage::CreateDeviceInput;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use tempfile::tempdir;

    #[tokio::test]
    async fn local_date_grouped_and_gz_log_reading_works() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let logs_dir = dir.path().join("logs");
        let day_dir = logs_dir.join("2026-11-25");
        std::fs::create_dir_all(&day_dir).unwrap();
        std::fs::write(day_dir.join("motion.log"), "line1\nline2\nline3\n").unwrap();

        // Also write a .gz log
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(b"old-gz-1\nold-gz-2\n").unwrap();
        let gz_bytes = gz.finish().unwrap();
        std::fs::write(day_dir.join("nav.log.gz"), gz_bytes).unwrap();

        let local_dev = storage
            .create_device(CreateDeviceInput {
                name: "local-dev".into(),
                short_code: None,
                kind: Some("local".into()),
                group_id: None,
                favorite: None,
                host: "".into(),
                port: None,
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
                log_root: Some(logs_dir.to_string_lossy().into_owned()),
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        let runtime = DeviceRuntimeManager::new(storage.clone(), Arc::new(NoopEventSink));
        runtime.focus_device(&local_dev.id).await.unwrap();
        let log_svc = LogService::new(storage, runtime, Arc::new(NoopLogSink));

        let tree = log_svc.list_log_dates(&local_dev.id, None).await.unwrap();
        assert_eq!(tree.dates.len(), 1);
        assert_eq!(tree.dates[0].date, "2026-11-25");
        assert_eq!(tree.dates[0].files.len(), 2);

        let snap = log_svc
            .read_log_tail(&local_dev.id, &day_dir.join("motion.log").to_string_lossy(), None)
            .await
            .unwrap();
        assert_eq!(snap.lines, vec!["line1", "line2", "line3"]);

        let gz_snap = log_svc
            .read_log_tail(&local_dev.id, &day_dir.join("nav.log.gz").to_string_lossy(), None)
            .await
            .unwrap();
        assert_eq!(gz_snap.lines, vec!["old-gz-1", "old-gz-2"]);
        assert!(gz_snap.is_gz);
    }

    #[test]
    fn sorts_log_files_naturally_with_live_before_gz() {
        let mut map = BTreeMap::new();
        map.insert(
            "2026-11-26".to_string(),
            vec![
                LogFileItem {
                    name: "node_10.log".into(),
                    path: "/logs/node_10.log".into(),
                    size: 100,
                    mtime: 999,
                    is_gz: false,
                    active: false,
                },
                LogFileItem {
                    name: "App.log.gz".into(),
                    path: "/logs/App.log.gz".into(),
                    size: 50,
                    mtime: 1000,
                    is_gz: true,
                    active: false,
                },
                LogFileItem {
                    name: "node_2.log".into(),
                    path: "/logs/node_2.log".into(),
                    size: 100,
                    mtime: 100,
                    is_gz: false,
                    active: false,
                },
                LogFileItem {
                    name: "control.log".into(),
                    path: "/logs/control.log".into(),
                    size: 100,
                    mtime: 200,
                    is_gz: false,
                    active: false,
                },
                LogFileItem {
                    name: "node_2.log.gz".into(),
                    path: "/logs/node_2.log.gz".into(),
                    size: 50,
                    mtime: 50,
                    is_gz: true,
                    active: false,
                },
            ],
        );

        let groups = build_date_groups(map);
        let names: Vec<&str> = groups[0].files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "control.log",
                "node_2.log",
                "node_10.log",
                "App.log.gz",
                "node_2.log.gz",
            ]
        );
    }

    #[tokio::test]
    async fn read_log_tail_and_read_log_before_join_losslessly() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let big_log = dir.path().join("big.log");
        let expected: Vec<String> = (1..=3500)
            .map(|i| format!("2026-11-26 08:00:{:02}.000 [INFO] line-number-{i:04} payload-abcdefghij", i % 60))
            .collect();
        std::fs::write(&big_log, expected.join("\n") + "\n").unwrap();

        let local_dev = storage
            .create_device(CreateDeviceInput {
                name: "local-dev".into(),
                short_code: None,
                kind: Some("local".into()),
                group_id: None,
                favorite: None,
                host: "".into(),
                port: None,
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
                log_root: Some(dir.path().to_string_lossy().into_owned()),
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        let runtime = DeviceRuntimeManager::new(storage.clone(), Arc::new(NoopEventSink));
        runtime.focus_device(&local_dev.id).await.unwrap();
        let log_svc = LogService::new(storage, runtime, Arc::new(NoopLogSink));

        // Read last 64KB tail, then page backwards in 64KB chunks until start of file
        let snap = log_svc
            .read_log_tail(&local_dev.id, &big_log.to_string_lossy(), Some(64 * 1024))
            .await
            .unwrap();
        assert!(snap.truncated_before);
        assert!(snap.start_offset > 0);

        let mut combined = snap.lines;
        let mut cursor = snap.start_offset;
        while cursor > 0 {
            let earlier = log_svc
                .read_log_before(&local_dev.id, &big_log.to_string_lossy(), cursor, Some(64 * 1024))
                .await
                .unwrap();
            let mut next = earlier.lines;
            next.extend(combined);
            combined = next;
            cursor = earlier.start_offset;
        }

        assert_eq!(combined.len(), expected.len());
        assert_eq!(combined, expected);
    }

    #[tokio::test]
    async fn download_log_file_refuses_same_local_source_and_dest() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(dir.path()).unwrap();
        let src_file = dir.path().join("robot.log");
        let original = "critical robot telemetry\nline 2\n";
        std::fs::write(&src_file, original).unwrap();

        let local_dev = storage
            .create_device(CreateDeviceInput {
                name: "local-guard".into(),
                short_code: None,
                kind: Some("local".into()),
                group_id: None,
                favorite: None,
                host: "".into(),
                port: None,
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
                log_root: Some(dir.path().to_string_lossy().into_owned()),
                default_dir: None,
                web_port: None,
                notes: None,

                ..Default::default()
            })
            .unwrap();

        let runtime = DeviceRuntimeManager::new(storage.clone(), Arc::new(NoopEventSink));
        runtime.focus_device(&local_dev.id).await.unwrap();
        let log_svc = LogService::new(storage, runtime, Arc::new(NoopLogSink));

        let err = log_svc
            .download_log_file(&local_dev.id, &src_file.to_string_lossy(), &src_file)
            .await
            .expect_err("copying a local file onto itself must be rejected");
        assert!(matches!(err, AppError::InvalidInput(_)));
        assert_eq!(std::fs::read_to_string(&src_file).unwrap(), original);
    }
}
