pub mod archive;
pub mod archive_member;
pub mod cache;
pub mod magic;
pub mod model;
pub mod pointcloud;
pub mod remote_zip;
pub mod server;

pub use model::{
    ArchiveEntryItem, ArchiveListResult, PointCloudPrepareResult, PreviewCategory,
    PreviewInspectResult, PreviewLinkInfo, PreviewOpenExternalResult, PreviewStreamStats,
};
pub use pointcloud::PointCloudBounds;

use self::archive::list_archive_entries;
use self::cache::PreviewCache;
use self::magic::{classify_by_name, looks_binary_bytes, probe_header};
use self::server::{PreviewServer, PreviewSessionEntry};
use crate::error::{AppError, AppResult};
use crate::files::service::{resolve_local, resolve_remote, FileEndpoint};
use crate::runtime::{DeviceRuntimeManager, DeviceTransport};
use crate::ssh::{shell_quote, SshConnection};
use flate2::write::GzDecoder;
use russh::ChannelMsg;
use russh_sftp::protocol::OpenFlags;
use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

/// Tiny header read during `inspect()` — at most 4 KiB to detect magic/dimensions without burning WAN traffic.
const HEADER_PROBE_BYTES: usize = 4096;
/// Full-download bandwidth confirmation guards (Range-streamable audio/video bypass this and only pull metadata).
/// Direct LAN links open large point clouds / images up to 80 MiB immediately without nagging;
/// multi-hop / high-latency WAN links keep a 12 MiB confirmation guard against accidental clicks.
const GUARD_BYTES_WAN: u64 = 12 * 1024 * 1024; // 12 MiB over jump hosts / WAN
const GUARD_BYTES_LAN: u64 = 80 * 1024 * 1024; // 80 MiB over direct LAN
const MAX_TEXT_FALLBACK_BYTES: u64 = 4 * 1024 * 1024;
const MAX_EXTERNAL_OPEN_BYTES: u64 = 256 * 1024 * 1024;
/// External files larger than this use an isolated ephemeral temp file instead of evicting the regular cache.
const EXTERNAL_CACHE_BUDGET_LIMIT: u64 = 96 * 1024 * 1024;

/// Extensions that OS launchers execute directly when opened via ShellExecute/open.
/// Block direct remote external open so users explicitly download & verify first.
const BLOCKED_REMOTE_EXEC_EXTS: &[&str] = &[
    ".exe", ".msi", ".bat", ".cmd", ".ps1", ".vbs", ".vbe", ".jse", ".wsf", ".scr", ".lnk",
    ".com", ".pif", ".command", ".app",
];

pub(crate) struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }
    pub(crate) fn disarm(mut self) -> PathBuf {
        self.path.take().expect("TempFileGuard disarmed twice")
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// Per-chunk idle timeout for high-throughput SSH exec preview downloads (resets on every chunk).
const REMOTE_DOWNLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
/// Minimum file size to enable on-the-fly `gzip -1` wire compression for uncompressed point clouds.
const POINTCLOUD_GZIP_THRESHOLD: u64 = 256 * 1024;

#[derive(Clone)]
pub struct PreviewService {
    runtime: DeviceRuntimeManager,
    cache: Arc<PreviewCache>,
    server: Arc<PreviewServer>,
    active_tasks: Arc<Mutex<HashMap<String, CancellationToken>>>,
    shutdown: CancellationToken,
}

impl PreviewService {
    pub fn new(
        runtime: DeviceRuntimeManager,
        data_dir: PathBuf,
        shutdown: CancellationToken,
    ) -> AppResult<Self> {
        let cache = Arc::new(PreviewCache::new(data_dir));
        let server = PreviewServer::start(runtime.clone(), cache.clone(), shutdown.clone())
            .map_err(|e| AppError::Io(format!("启动本地预览流服务失败: {e}")))?;
        Ok(Self {
            runtime,
            cache,
            server: Arc::new(server),
            active_tasks: Arc::new(Mutex::new(HashMap::new())),
            shutdown,
        })
    }

    fn register_task_cancel(&self, session_id: Option<&str>) -> (CancellationToken, Option<String>) {
        let token = self.shutdown.child_token();
        if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
            let mut map = self.active_tasks.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(prev) = map.insert(sid.to_string(), token.clone()) {
                prev.cancel();
            }
            (token, Some(sid.to_string()))
        } else {
            (token, None)
        }
    }

    fn finish_task_cancel(&self, key: Option<&str>) {
        if let Some(sid) = key {
            let mut map = self.active_tasks.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(sid);
        }
    }

    /// Lightweight file inspection (stat + <= 4 KiB header probe). Never downloads the whole file.
    pub async fn inspect(
        &self,
        endpoint: &FileEndpoint,
        raw_path: &str,
    ) -> AppResult<PreviewInspectResult> {
        let (
            endpoint_key,
            resolved_path,
            size,
            mtime,
            mode,
            head_bytes,
            head_probe_ok,
            link_info,
            companion_yaml,
        ) = match endpoint {
            FileEndpoint::Local => inspect_local(raw_path).await?,
            FileEndpoint::Device { device_id } => self.inspect_remote(device_id, raw_path).await?,
        };

        let name = Path::new(&resolved_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(raw_path)
            .to_string();

        let mut class = classify_by_name(&name);
        let probe = probe_header(&head_bytes);

        // If extension is unknown/missing (classified as Text) but magic bytes reveal binary
        // (or we couldn't read header due to permissions on a non-empty file), avoid dumping garbage.
        if class.category == PreviewCategory::Text
            && (looks_binary_bytes(&head_bytes) || (!head_probe_ok && size > 0))
        {
            class.category = PreviewCategory::Unsupported;
            class.mime = "application/octet-stream".into();
            class.unsupported_reason = Some(if !head_probe_ok {
                "无法读取该文件头部（可能权限不足），请检查权限或下载后查看。".into()
            } else {
                "检测到此文件包含二进制字节内容，暂不支持内置可视化预览；可按需调用本机应用打开或转存。"
                    .into()
            });
        }

        let format_badge = probe
            .format_badge_override
            .clone()
            .unwrap_or_else(|| class.format_badge.clone());

        let cache_key = PreviewCache::make_key(&endpoint_key, &resolved_path, size, mtime);
        let cached = link_info.is_local || self.cache.contains(&cache_key);

        let guard_bytes = if link_info.is_local {
            u64::MAX
        } else if link_info.metered_hint {
            GUARD_BYTES_WAN
        } else {
            GUARD_BYTES_LAN
        };

        // Video and non-raw-PCM Audio stream lazily via HTTP Range + `preload="metadata"`,
        // so they never require full-file download confirmation upfront.
        // Point clouds must download to parse + decimate, so they respect the WAN guard!
        let needs_full_download = matches!(
            class.category,
            PreviewCategory::Image
                | PreviewCategory::Pdf
                | PreviewCategory::Markdown
                | PreviewCategory::PointCloud
        ) || (class.category == PreviewCategory::Audio && class.is_raw_pcm);

        let requires_confirm = needs_full_download && !cached && size > guard_bytes;

        let session_id = uuid::Uuid::new_v4().simple().to_string();
        let needs_stream = matches!(
            class.category,
            PreviewCategory::Image
                | PreviewCategory::Audio
                | PreviewCategory::Video
                | PreviewCategory::Pdf
                | PreviewCategory::Markdown
        );

        let stream_url = if needs_stream {
            let entry = PreviewSessionEntry {
                endpoint: endpoint.clone(),
                endpoint_key: endpoint_key.clone(),
                resolved_path: resolved_path.clone(),
                file_name: name.clone(),
                size,
                mtime,
                mime: class.mime.clone(),
                cache_key,
                metered_hint: link_info.metered_hint,
                created_at: Instant::now(),
                cancel: CancellationToken::new(),
                bytes_sent: Arc::new(AtomicU64::new(0)),
                from_cache: Arc::new(AtomicBool::new(cached && !link_info.is_local)),
            };
            Some(self.server.register_session(session_id.clone(), entry))
        } else {
            None
        };

        let can_open_as_text = head_probe_ok
            && size <= MAX_TEXT_FALLBACK_BYTES
            && !looks_binary_bytes(&head_bytes)
            && !matches!(
                class.category,
                PreviewCategory::Image
                    | PreviewCategory::Audio
                    | PreviewCategory::Video
                    | PreviewCategory::Pdf
            );

        Ok(PreviewInspectResult {
            session_id,
            path: resolved_path,
            name,
            size,
            mtime,
            mode,
            mime: class.mime,
            category: class.category,
            format_badge,
            image_width: probe.image_width,
            image_height: probe.image_height,
            image_bit_depth: probe.image_bit_depth,
            image_color_type: probe.image_color_type,
            is_raw_pcm: class.is_raw_pcm,
            is_pnm_image: class.is_pnm_image,
            magic_summary: probe.magic_summary,
            unsupported_reason: class.unsupported_reason,
            link_info,
            cached,
            guard_bytes: if guard_bytes == u64::MAX { 0 } else { guard_bytes },
            requires_confirm,
            stream_url,
            companion_yaml_path: companion_yaml,
            can_open_as_text,
        })
    }

    pub async fn list_archive(
        &self,
        endpoint: &FileEndpoint,
        path: &str,
    ) -> AppResult<ArchiveListResult> {
        list_archive_entries(&self.runtime, endpoint, path).await
    }

    pub async fn inspect_archive_member(
        &self,
        endpoint: &FileEndpoint,
        archive_path: &str,
        member_path: &str,
    ) -> AppResult<PreviewInspectResult> {
        archive_member::inspect_archive_member(
            &self.runtime,
            &self.cache,
            &self.server,
            &self.shutdown,
            endpoint,
            archive_path,
            member_path,
        )
        .await
    }

    /// Downloads (if remote and uncached), parses, decimates (<=350k pts), and caches a
    /// compact GPU-ready `EPC1` point cloud binary served over the loopback preview server.
    pub async fn prepare_pointcloud(
        &self,
        endpoint: &FileEndpoint,
        raw_path: &str,
        session_id_hint: Option<&str>,
    ) -> AppResult<PointCloudPrepareResult> {
        let started = Instant::now();
        let (cancel, task_key) = self.register_task_cancel(session_id_hint);
        let res = self
            .prepare_pointcloud_inner(endpoint, raw_path, &cancel, started)
            .await;
        self.finish_task_cancel(task_key.as_deref());
        res
    }

    async fn prepare_pointcloud_inner(
        &self,
        endpoint: &FileEndpoint,
        raw_path: &str,
        cancel: &CancellationToken,
        started: Instant,
    ) -> AppResult<PointCloudPrepareResult> {
        let (endpoint_key, resolved_path, size, mtime, local_raw_path, bytes_downloaded, raw_from_cache) =
            match endpoint {
                FileEndpoint::Local => {
                    let resolved = resolve_local(raw_path);
                    let meta = tokio::fs::metadata(&resolved)
                        .await
                        .map_err(|e| AppError::NotFound(format!("点云文件不存在: {e}")))?;
                    let mtime = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0);
                    let p_str = resolved.to_string_lossy().into_owned();
                    ("local".to_string(), p_str, meta.len(), mtime, resolved, 0u64, true)
                }
                FileEndpoint::Device { device_id } => {
                    let (transport, epoch) = self
                        .runtime
                        .get_transport_cancellable(device_id, Duration::from_secs(20), cancel)
                        .await?;
                    match transport {
                        DeviceTransport::Local => {
                            let resolved = resolve_local(raw_path);
                            let meta = tokio::fs::metadata(&resolved)
                                .await
                                .map_err(|e| AppError::NotFound(format!("点云文件不存在: {e}")))?;
                            let mtime = meta
                                .modified()
                                .ok()
                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                .map(|d| d.as_secs() as i64)
                                .unwrap_or(0);
                            let p_str = resolved.to_string_lossy().into_owned();
                            ("local".to_string(), p_str, meta.len(), mtime, resolved, 0u64, true)
                        }
                        DeviceTransport::Ssh(conn) => {
                            let res = self
                                .fetch_remote_pointcloud_raw(&conn, device_id, raw_path, cancel)
                                .await;
                            match res {
                                Ok(ok) => {
                                    self.runtime.mark_synced(device_id, epoch);
                                    ok
                                }
                                Err(err) => {
                                    warn!(device = %device_id, path = %raw_path, error = %err, "remote pointcloud fetch failed");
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
                        DeviceTransport::Mock { .. } => return Err(AppError::Io("Mock device".into())),
                    }
                }
            };

        if cancel.is_cancelled() {
            return Err(AppError::Cancelled("已取消加载点云".into()));
        }

        let name = Path::new(&resolved_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("cloud.pcd")
            .to_string();

        let epc_key = PreviewCache::make_key(
            &endpoint_key,
            &format!("{resolved_path}::epc1"),
            size,
            mtime,
        );

        let (epc_path, summary, epc_from_cache) = if let Some(hit) = self.cache.get(&epc_key) {
            if let Ok(sum) = read_epc1_header_summary(&hit) {
                (hit, sum, true)
            } else {
                let tmp = self.cache.temp_path("epc1");
                let guard = TempFileGuard::new(tmp.clone());
                let src = local_raw_path.clone();
                let nm = name.clone();
                let dst = tmp.clone();
                let sum = tokio::task::spawn_blocking(move || {
                    pointcloud::parse_pointcloud_file_to_epc1(&src, &nm, &dst)
                })
                .await
                .map_err(|e| AppError::Io(format!("点云解析任务失败: {e}")))??;
                let epc_size = tokio::fs::metadata(&tmp).await.map(|m| m.len()).unwrap_or(0);
                let finished = guard.disarm();
                let committed = self
                    .cache
                    .commit(epc_key.clone(), &finished, &format!("{name}.epc1"), epc_size, false)
                    .ok_or_else(|| AppError::Io("写入点云缓存失败".into()))?;
                (committed, sum, false)
            }
        } else {
            let tmp = self.cache.temp_path("epc1");
            let guard = TempFileGuard::new(tmp.clone());
            let src = local_raw_path.clone();
            let nm = name.clone();
            let dst = tmp.clone();
            let sum = tokio::task::spawn_blocking(move || {
                pointcloud::parse_pointcloud_file_to_epc1(&src, &nm, &dst)
            })
            .await
            .map_err(|e| AppError::Io(format!("点云解析任务失败: {e}")))??;
            let epc_size = tokio::fs::metadata(&tmp).await.map(|m| m.len()).unwrap_or(0);
            let finished = guard.disarm();
            let committed = self
                .cache
                .commit(epc_key.clone(), &finished, &format!("{name}.epc1"), epc_size, false)
                .ok_or_else(|| AppError::Io("写入点云缓存失败".into()))?;
            (committed, sum, false)
        };

        info!(
            file = %name,
            size,
            bytes_downloaded,
            total_points = summary.total_points,
            rendered_points = summary.rendered_points,
            elapsed_ms = started.elapsed().as_millis() as u64,
            from_cache = raw_from_cache,
            "pointcloud preview ready"
        );

        let epc_size = tokio::fs::metadata(&epc_path).await.map(|m| m.len()).unwrap_or(0);
        let session_id = uuid::Uuid::new_v4().simple().to_string();
        let stream_url = self.server.register_session(
            session_id.clone(),
            PreviewSessionEntry {
                endpoint: FileEndpoint::Local,
                endpoint_key: "local".into(),
                resolved_path: epc_path.to_string_lossy().into_owned(),
                file_name: format!("{name}.epc1"),
                size: epc_size,
                mtime,
                mime: "application/octet-stream".into(),
                cache_key: epc_key,
                metered_hint: false,
                created_at: Instant::now(),
                cancel: CancellationToken::new(),
                bytes_sent: Arc::new(AtomicU64::new(bytes_downloaded)),
                from_cache: Arc::new(AtomicBool::new(raw_from_cache && epc_from_cache)),
            },
        );

        Ok(PointCloudPrepareResult {
            session_id,
            stream_url,
            total_points: summary.total_points,
            rendered_points: summary.rendered_points,
            has_intensity: summary.has_intensity,
            has_rgb: summary.has_rgb,
            bounds: summary.bounds,
            intensity_min: summary.intensity_min,
            intensity_max: summary.intensity_max,
            from_cache: raw_from_cache,
            bytes_downloaded,
        })
    }

    async fn fetch_remote_pointcloud_raw(
        &self,
        conn: &Arc<SshConnection>,
        device_id: &str,
        raw_path: &str,
        cancel: &CancellationToken,
    ) -> AppResult<(String, String, u64, i64, PathBuf, u64, bool)> {
        let sftp = conn.sftp().await?;
        let resolved = resolve_remote(&sftp, raw_path).await?;
        let meta = sftp
            .metadata(&resolved)
            .await
            .map_err(|e| AppError::Io(format!("读取远端点云属性失败: {e}")))?;
        if meta.is_dir() {
            return Err(AppError::InvalidInput("暂不支持直接预览目录".into()));
        }
        let size = meta.size.unwrap_or(0);
        if size == 0 {
            return Err(AppError::InvalidInput("点云文件为空（0 字节）".into()));
        }
        if size > pointcloud::MAX_POINTCLOUD_FILE_BYTES {
            return Err(AppError::InvalidInput(format!(
                "点云文件超过内置解析上限（{} MB），建议转存后使用本机专业工具打开。",
                pointcloud::MAX_POINTCLOUD_FILE_BYTES / (1024 * 1024)
            )));
        }
        let mtime = meta.mtime.unwrap_or(0) as i64;
        let name = Path::new(&resolved)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("cloud.pcd");

        let raw_key = PreviewCache::make_key(device_id, &resolved, size, mtime);
        if let Some(hit) = self.cache.get(&raw_key) {
            return Ok((device_id.to_string(), resolved, size, mtime, hit, 0, true));
        }

        let tmp = self.cache.temp_path("pcdraw");
        let guard = TempFileGuard::new(tmp.clone());
        // On direct low-latency LAN (<30ms), raw `cat` runs at full Gigabit wire speed without
        // bottlenecking embedded ARM CPUs on single-core `gzip -1`; on multi-hop/WAN links,
        // `gzip -1` cuts transfer size and speeds up loading.
        let is_wan_or_multihop = conn.is_multihop() || conn.latency_ms() >= 30;
        let try_gzip = is_wan_or_multihop && size >= POINTCLOUD_GZIP_THRESHOLD;
        let (written, wire_bytes) =
            stream_remote_file_to_local(conn, &resolved, size, &tmp, try_gzip, cancel).await?;
        if written != size {
            return Err(AppError::Io(format!(
                "远端点云下载不完整（期望 {size} 字节，实际 {written} 字节），请重试"
            )));
        }

        let finished = guard.disarm();
        let committed = self
            .cache
            .commit(raw_key, &finished, name, written, false)
            .ok_or_else(|| AppError::Io("写入点云缓存失败".into()))?;
        Ok((device_id.to_string(), resolved, size, mtime, committed, wire_bytes, false))
    }

    pub fn cancel_session(&self, session_id: &str) {
        self.server.cancel_session(session_id);
        let mut map = self.active_tasks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tok) = map.remove(session_id) {
            tok.cancel();
        }
    }

    pub fn session_stats(&self, session_id: &str) -> PreviewStreamStats {
        let (bytes_transferred, from_cache) = self
            .server
            .session_stats(session_id)
            .unwrap_or((0, false));
        PreviewStreamStats {
            session_id: session_id.to_string(),
            bytes_transferred,
            from_cache,
        }
    }

    /// Downloads a remote file (if not already cached) into the managed LRU preview cache
    /// so the OS default application can open it without polluting the user's folders.
    pub async fn prepare_external_open(
        &self,
        endpoint: &FileEndpoint,
        raw_path: &str,
    ) -> AppResult<PreviewOpenExternalResult> {
        match endpoint {
            FileEndpoint::Local => {
                let resolved = resolve_local(raw_path);
                if !resolved.is_file() {
                    return Err(AppError::NotFound(format!("文件不存在: {}", resolved.display())));
                }
                Ok(PreviewOpenExternalResult {
                    local_path: resolved.to_string_lossy().into_owned(),
                    bytes_downloaded: 0,
                    from_cache: true,
                })
            }
            FileEndpoint::Device { device_id } => {
                let (transport, epoch) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(20))
                    .await?;
                match transport {
                    DeviceTransport::Local => {
                        let resolved = resolve_local(raw_path);
                        if !resolved.is_file() {
                            return Err(AppError::NotFound(format!(
                                "文件不存在: {}",
                                resolved.display()
                            )));
                        }
                        Ok(PreviewOpenExternalResult {
                            local_path: resolved.to_string_lossy().into_owned(),
                            bytes_downloaded: 0,
                            from_cache: true,
                        })
                    }
                    DeviceTransport::Ssh(conn) => {
                        let res = self.download_remote_for_external(&conn, device_id, raw_path).await;
                        match res {
                            Ok(ok) => {
                                self.runtime.mark_synced(device_id, epoch);
                                Ok(ok)
                            }
                            Err(err) => {
                                conn.maybe_reset_sftp_on_error(&err).await;
                                if conn.is_closed() {
                                    self.runtime.report_transport_drop(
                                        device_id,
                                        epoch,
                                        err.to_string(),
                                    );
                                }
                                Err(err)
                            }
                        }
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Err(AppError::Io("Mock device".into())),
                }
            }
        }
    }

    async fn download_remote_for_external(
        &self,
        conn: &Arc<SshConnection>,
        device_id: &str,
        raw_path: &str,
    ) -> AppResult<PreviewOpenExternalResult> {
        let sftp = conn.sftp().await?;
        let resolved = resolve_remote(&sftp, raw_path).await?;
        let meta = sftp
            .metadata(&resolved)
            .await
            .map_err(|e| AppError::Io(format!("读取远端文件属性失败: {e}")))?;
        if meta.is_dir() {
            return Err(AppError::InvalidInput("不能使用本机应用打开目录".into()));
        }
        let name = Path::new(&resolved)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("preview.bin");
        let lower = name.to_ascii_lowercase();
        if BLOCKED_REMOTE_EXEC_EXTS.iter().any(|ext| lower.ends_with(ext)) {
            return Err(AppError::InvalidInput(
                "为防止误执行远端可执行脚本/程序，请先将该文件转存到本地目录核验后再打开。".into(),
            ));
        }

        let size = meta.size.unwrap_or(0);
        if size > MAX_EXTERNAL_OPEN_BYTES {
            return Err(AppError::InvalidInput(
                "文件超过临时打开上限（256 MB），请直接转存到本地再打开。".into(),
            ));
        }
        let mtime = meta.mtime.unwrap_or(0) as i64;
        let key = PreviewCache::make_key(device_id, &resolved, size, mtime);
        if let Some(hit) = self.cache.get_for_external(&key) {
            return Ok(PreviewOpenExternalResult {
                local_path: hit.to_string_lossy().into_owned(),
                bytes_downloaded: 0,
                from_cache: true,
            });
        }

        let tmp_path = self.cache.temp_path("ext");
        let guard = TempFileGuard::new(tmp_path.clone());
        let (written, wire_bytes) = stream_remote_file_to_local(
            conn,
            &resolved,
            size,
            &tmp_path,
            false,
            &self.shutdown,
        )
        .await?;
        if size > 0 && written != size {
            return Err(AppError::Io(format!(
                "远端文件下载不完整（期望 {size} 字节，实际 {written} 字节），请重试"
            )));
        }

        let finished_tmp = guard.disarm();
        let committed = if written > EXTERNAL_CACHE_BUDGET_LIMIT {
            self.cache.commit_ephemeral_external(&finished_tmp, name)
        } else {
            self.cache.commit(key, &finished_tmp, name, written, true)
        }
        .ok_or_else(|| AppError::Io("写入预览缓存失败".into()))?;

        Ok(PreviewOpenExternalResult {
            local_path: committed.to_string_lossy().into_owned(),
            bytes_downloaded: wire_bytes,
            from_cache: false,
        })
    }

    pub fn shutdown(&self) {
        let mut map = self.active_tasks.lock().unwrap_or_else(|e| e.into_inner());
        for (_, tok) in map.drain() {
            tok.cancel();
        }
        self.server.cancel_all();
        self.cache.clear_all();
    }

    async fn inspect_remote(
        &self,
        device_id: &str,
        raw_path: &str,
    ) -> AppResult<(
        String,
        String,
        u64,
        i64,
        u32,
        Vec<u8>,
        bool,
        PreviewLinkInfo,
        Option<String>,
    )> {
        let (transport, epoch) = self
            .runtime
            .get_transport(device_id, Duration::from_secs(20))
            .await?;
        match transport {
            DeviceTransport::Local => inspect_local(raw_path).await,
            DeviceTransport::Ssh(conn) => {
                let res = inspect_remote_inner(&conn, device_id, raw_path).await;
                match res {
                    Ok(ok) => {
                        self.runtime.mark_synced(device_id, epoch);
                        Ok(ok)
                    }
                    Err(err) => {
                        conn.maybe_reset_sftp_on_error(&err).await;
                        if conn.is_closed() {
                            self.runtime
                                .report_transport_drop(device_id, epoch, err.to_string());
                        }
                        Err(err)
                    }
                }
            }
            #[cfg(test)]
            DeviceTransport::Mock { .. } => Err(AppError::Io("Mock device".into())),
        }
    }
}

async fn inspect_remote_inner(
    conn: &crate::ssh::SshConnection,
    device_id: &str,
    raw_path: &str,
) -> AppResult<(
    String,
    String,
    u64,
    i64,
    u32,
    Vec<u8>,
    bool,
    PreviewLinkInfo,
    Option<String>,
)> {
    let sftp = conn.sftp().await?;
    let resolved = resolve_remote(&sftp, raw_path).await?;
    let meta = sftp
        .metadata(&resolved)
        .await
        .map_err(|e| AppError::Io(format!("无法读取文件信息: {e}")))?;
    if meta.is_dir() {
        return Err(AppError::InvalidInput("暂不支持直接预览目录".into()));
    }
    let size = meta.size.unwrap_or(0);
    let mtime = meta.mtime.unwrap_or(0) as i64;
    let mode = meta.permissions.unwrap_or(0o644) & 0o7777;

    let mut head = Vec::new();
    let mut head_probe_ok = true;
    if size > 0 {
        match sftp.open_with_flags(&resolved, OpenFlags::READ).await {
            Ok(mut rf) => {
                let want = (size as usize).min(HEADER_PROBE_BYTES);
                head.resize(want, 0);
                let mut got = 0usize;
                while got < want {
                    match rf.read(&mut head[got..]).await {
                        Ok(0) => break,
                        Ok(n) => got += n,
                        Err(e) => {
                            if conn.is_closed() {
                                return Err(AppError::Io(format!("读取文件头失败: {e}")));
                            }
                            head_probe_ok = false;
                            break;
                        }
                    }
                }
                head.truncate(got);
            }
            Err(e) => {
                if conn.is_closed() {
                    return Err(AppError::Io(format!("打开远端文件失败: {e}")));
                }
                head_probe_ok = false;
            }
        }
    }

    let companion_yaml = if resolved.to_ascii_lowercase().ends_with(".pgm") {
        find_remote_companion_yaml(&sftp, &resolved).await
    } else {
        None
    };

    let hop_count = conn.hop_count();
    let is_multihop = conn.is_multihop();
    let latency_ms = conn.latency_ms();
    let link_info = PreviewLinkInfo {
        is_local: false,
        hop_count,
        is_multihop,
        latency_ms,
        metered_hint: is_multihop || latency_ms >= 60,
    };
    Ok((
        device_id.to_string(),
        resolved,
        size,
        mtime,
        mode,
        head,
        head_probe_ok,
        link_info,
        companion_yaml,
    ))
}

async fn inspect_local(
    raw_path: &str,
) -> AppResult<(
    String,
    String,
    u64,
    i64,
    u32,
    Vec<u8>,
    bool,
    PreviewLinkInfo,
    Option<String>,
)> {
    let resolved = resolve_local(raw_path);
    let meta = tokio::fs::metadata(&resolved)
        .await
        .map_err(|e| AppError::NotFound(format!("无法读取文件: {e}")))?;
    if meta.is_dir() {
        return Err(AppError::InvalidInput("暂不支持直接预览目录".into()));
    }
    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o7777
    };
    #[cfg(not(unix))]
    let mode = 0o644;

    let mut head = Vec::new();
    let mut head_probe_ok = true;
    if size > 0 {
        match tokio::fs::File::open(&resolved).await {
            Ok(mut f) => {
                let want = (size as usize).min(HEADER_PROBE_BYTES);
                head.resize(want, 0);
                match f.read(&mut head).await {
                    Ok(n) => head.truncate(n),
                    Err(_) => {
                        head.clear();
                        head_probe_ok = false;
                    }
                }
            }
            Err(_) => {
                head_probe_ok = false;
            }
        }
    }

    let companion_yaml = if resolved
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("pgm"))
    {
        let same_stem = resolved.with_extension("yaml");
        if same_stem.is_file() {
            Some(same_stem.to_string_lossy().into_owned())
        } else {
            resolved
                .parent()
                .map(|p| p.join("map.yaml"))
                .filter(|p| p.is_file())
                .map(|p| p.to_string_lossy().into_owned())
        }
    } else {
        None
    };

    Ok((
        "local".to_string(),
        resolved.to_string_lossy().into_owned(),
        size,
        mtime,
        mode,
        head,
        head_probe_ok,
        PreviewLinkInfo {
            is_local: true,
            hop_count: 0,
            is_multihop: false,
            latency_ms: 0,
            metered_hint: false,
        },
        companion_yaml,
    ))
}

fn read_epc1_header_summary(path: &Path) -> AppResult<pointcloud::PointCloudSummary> {
    use std::io::Read as _;
    let mut f = std::fs::File::open(path)?;
    let mut h = [0u8; 64];
    f.read_exact(&mut h)?;
    if &h[0..4] != b"EPC1" {
        return Err(AppError::InvalidInput("无效 EPC1 缓存头".into()));
    }
    let u32_at = |o: usize| u32::from_le_bytes([h[o], h[o + 1], h[o + 2], h[o + 3]]);
    let f32_at = |o: usize| f32::from_le_bytes([h[o], h[o + 1], h[o + 2], h[o + 3]]);
    let flags = u32_at(12);
    Ok(pointcloud::PointCloudSummary {
        total_points: u32_at(4),
        rendered_points: u32_at(8),
        has_intensity: (flags & 1) != 0,
        has_rgb: (flags & 2) != 0,
        bounds: pointcloud::PointCloudBounds {
            min_x: f32_at(16),
            max_x: f32_at(20),
            min_y: f32_at(24),
            max_y: f32_at(28),
            min_z: f32_at(32),
            max_z: f32_at(36),
        },
        intensity_min: f32_at(40),
        intensity_max: f32_at(44),
    })
}

async fn find_remote_companion_yaml(
    sftp: &russh_sftp::client::SftpSession,
    pgm_path: &str,
) -> Option<String> {
    let stem_yaml = format!("{}.yaml", &pgm_path[..pgm_path.len() - 4]);
    if sftp.metadata(&stem_yaml).await.is_ok() {
        return Some(stem_yaml);
    }
    if let Some(idx) = pgm_path.rfind('/') {
        let dir = &pgm_path[..idx];
        let map_yaml = format!("{dir}/map.yaml");
        if map_yaml != stem_yaml && sftp.metadata(&map_yaml).await.is_ok() {
            return Some(map_yaml);
        }
    }
    None
}

/// High-throughput remote file download to a local temp path via SSH exec streaming
/// (full SSH pipelined flow control, optional on-the-fly `gzip -1` wire compression for
/// point clouds, 45s per-chunk idle timeout, immediate `cancel` abort, and transparent
/// SFTP fallback for SFTP-only servers).
/// Returns `(bytes_written_to_disk, wire_bytes_transferred)`.
pub(crate) async fn stream_remote_file_to_local(
    conn: &Arc<SshConnection>,
    resolved_remote_path: &str,
    expected_size: u64,
    dst: &Path,
    try_gzip: bool,
    cancel: &CancellationToken,
) -> AppResult<(u64, u64)> {
    match stream_remote_file_via_exec(conn, resolved_remote_path, dst, try_gzip, cancel).await {
        Ok((written, wire)) if expected_size == 0 || written == expected_size => {
            return Ok((written, wire));
        }
        Err(AppError::Cancelled(msg)) => return Err(AppError::Cancelled(msg)),
        Err(AppError::Offline(msg)) => return Err(AppError::Offline(msg)),
        Ok((written, _)) => {
            debug!(
                path = %resolved_remote_path,
                expected_size,
                written,
                "exec download size mismatch; falling back to SFTP"
            );
            let _ = tokio::fs::remove_file(dst).await;
        }
        Err(err) => {
            debug!(
                path = %resolved_remote_path,
                error = %err,
                "exec download failed; falling back to SFTP"
            );
            let _ = tokio::fs::remove_file(dst).await;
        }
    }

    stream_remote_file_via_sftp(conn, resolved_remote_path, dst, cancel).await
}

async fn stream_remote_file_via_exec(
    conn: &Arc<SshConnection>,
    resolved_remote_path: &str,
    dst: &Path,
    try_gzip: bool,
    cancel: &CancellationToken,
) -> AppResult<(u64, u64)> {
    let qp = shell_quote(resolved_remote_path);
    let cmd = if try_gzip {
        format!(
            "if command -v gzip >/dev/null 2>&1; then \
             printf 'EGZ1' && gzip -1 -c -- {qp}; \
             else printf 'ERAW' && cat -- {qp}; fi"
        )
    } else {
        format!("cat -- {qp}")
    };

    let mut channel = conn.open_exec_channel(&cmd).await?;
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(32);
    let dst_pb = dst.to_path_buf();
    let cancel_writer = cancel.clone();

    let writer_handle = tokio::task::spawn_blocking(move || -> AppResult<u64> {
        struct CountingWriter<W: std::io::Write> {
            inner: W,
            written: u64,
        }
        impl<W: std::io::Write> std::io::Write for CountingWriter<W> {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                let n = self.inner.write(buf)?;
                self.written += n as u64;
                Ok(n)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                self.inner.flush()
            }
        }

        let file = std::fs::File::create(&dst_pb)?;
        let buf_writer = std::io::BufWriter::with_capacity(256 * 1024, file);

        if !try_gzip {
            let mut cw = CountingWriter {
                inner: buf_writer,
                written: 0,
            };
            while let Some(chunk) = rx.blocking_recv() {
                if cancel_writer.is_cancelled() {
                    return Err(AppError::Cancelled("已取消下载".into()));
                }
                cw.write_all(&chunk)?;
            }
            cw.flush()?;
            return Ok(cw.written);
        }

        // Framed stream: wait for 4-byte magic (`EGZ1` or `ERAW`) across arbitrarily split chunks
        let mut magic = Vec::with_capacity(4);
        let mut leftover = Vec::new();
        while magic.len() < 4 {
            let Some(chunk) = rx.blocking_recv() else {
                break;
            };
            if cancel_writer.is_cancelled() {
                return Err(AppError::Cancelled("已取消下载".into()));
            }
            let need = 4 - magic.len();
            if chunk.len() <= need {
                magic.extend_from_slice(&chunk);
            } else {
                magic.extend_from_slice(&chunk[..need]);
                leftover.extend_from_slice(&chunk[need..]);
            }
        }
        if magic.len() < 4 {
            return Err(AppError::Io("远端流未返回帧头".into()));
        }

        if magic.as_slice() == b"EGZ1" {
            let cw = CountingWriter {
                inner: buf_writer,
                written: 0,
            };
            let mut dec = GzDecoder::new(cw);
            if !leftover.is_empty() {
                dec.write_all(&leftover)
                    .map_err(|e| AppError::Io(format!("解压远端 gzip 流失败: {e}")))?;
            }
            while let Some(chunk) = rx.blocking_recv() {
                if cancel_writer.is_cancelled() {
                    return Err(AppError::Cancelled("已取消下载".into()));
                }
                dec.write_all(&chunk)
                    .map_err(|e| AppError::Io(format!("解压远端 gzip 流失败: {e}")))?;
            }
            let mut cw = dec
                .finish()
                .map_err(|e| AppError::Io(format!("完成远端 gzip 解压失败: {e}")))?;
            cw.flush()?;
            Ok(cw.written)
        } else if magic.as_slice() == b"ERAW" {
            let mut cw = CountingWriter {
                inner: buf_writer,
                written: 0,
            };
            if !leftover.is_empty() {
                cw.write_all(&leftover)?;
            }
            while let Some(chunk) = rx.blocking_recv() {
                if cancel_writer.is_cancelled() {
                    return Err(AppError::Cancelled("已取消下载".into()));
                }
                cw.write_all(&chunk)?;
            }
            cw.flush()?;
            Ok(cw.written)
        } else {
            Err(AppError::Io("远端流帧头异常".into()))
        }
    });

    let mut wire_bytes = 0u64;
    let mut exit_code: Option<u32> = None;
    let mut saw_exit = false;
    let mut stderr_buf = Vec::new();

    let pump_res: AppResult<()> = async {
        loop {
            let wait_timeout = if saw_exit {
                Duration::from_millis(500)
            } else {
                REMOTE_DOWNLOAD_IDLE_TIMEOUT
            };
            let msg = tokio::select! {
                _ = cancel.cancelled() => {
                    let _ = channel.close().await;
                    return Err(AppError::Cancelled("已取消下载".into()));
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
                            return Err(AppError::Timeout("远端流式下载空闲超时".into()));
                        }
                    }
                }
            };
            let Some(msg) = msg else { break };
            match msg {
                ChannelMsg::Data { data } if !data.is_empty() => {
                    wire_bytes += data.len() as u64;
                    let vec = data.to_vec();
                    tokio::select! {
                        _ = cancel.cancelled() => {
                            let _ = channel.close().await;
                            return Err(AppError::Cancelled("已取消下载".into()));
                        }
                        _ = conn.wait_closed() => {
                            return Err(AppError::Offline("SSH 连接已断开".into()));
                        }
                        send_res = tx.send(vec) => {
                            if send_res.is_err() {
                                break;
                            }
                        }
                    }
                }
                ChannelMsg::ExtendedData { data, .. } => {
                    if stderr_buf.len() < 1024 {
                        let room = 1024 - stderr_buf.len();
                        stderr_buf.extend_from_slice(&data[..data.len().min(room)]);
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    exit_code = Some(exit_status);
                    saw_exit = true;
                }
                ChannelMsg::Close => break,
                ChannelMsg::Eof => {
                    // Never break on Eof; OpenSSH delivers ExitStatus right after Eof.
                }
                _ => {}
            }
        }
        Ok(())
    }
    .await;

    drop(tx);
    let writer_res = writer_handle
        .await
        .map_err(|e| AppError::Io(format!("落盘写入线程异常: {e}")))?;

    pump_res?;
    if let Some(code) = exit_code {
        if code != 0 {
            let err_text = String::from_utf8_lossy(&stderr_buf).trim().to_string();
            return Err(AppError::Io(if err_text.is_empty() {
                format!("远端读取文件失败（退出码 {code}）")
            } else {
                format!("远端读取文件失败（退出码 {code}）: {err_text}")
            }));
        }
    }
    let written = writer_res?;
    let effective_wire = if try_gzip {
        wire_bytes.saturating_sub(4)
    } else {
        wire_bytes
    };
    Ok((written, effective_wire))
}

async fn stream_remote_file_via_sftp(
    conn: &Arc<SshConnection>,
    resolved_remote_path: &str,
    dst: &Path,
    cancel: &CancellationToken,
) -> AppResult<(u64, u64)> {
    let sftp = conn.sftp().await?;
    let mut rf = sftp
        .open_with_flags(resolved_remote_path, OpenFlags::READ)
        .await
        .map_err(|e| AppError::Io(format!("打开远端文件失败: {e}")))?;
    let mut wf = tokio::fs::File::create(dst).await?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut downloaded = 0u64;
    loop {
        let n = tokio::select! {
            _ = cancel.cancelled() => {
                return Err(AppError::Cancelled("已取消下载".into()));
            }
            r = tokio::time::timeout(REMOTE_DOWNLOAD_IDLE_TIMEOUT, rf.read(&mut buf)) => {
                match r {
                    Ok(Ok(n)) => n,
                    Ok(Err(e)) => return Err(AppError::Io(format!("读取远端文件失败: {e}"))),
                    Err(_) => return Err(AppError::Timeout("读取远端文件超时".into())),
                }
            }
        };
        if n == 0 {
            break;
        }
        wf.write_all(&buf[..n]).await?;
        downloaded += n as u64;
    }
    wf.flush().await?;
    Ok((downloaded, downloaded))
}
