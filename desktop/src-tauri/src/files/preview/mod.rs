pub mod archive;
pub mod archive_member;
pub mod cache;
pub mod magic;
pub mod model;
pub mod server;

pub use model::{
    ArchiveEntryItem, ArchiveListResult, PreviewCategory, PreviewInspectResult, PreviewLinkInfo,
    PreviewOpenExternalResult, PreviewStreamStats,
};

use self::archive::list_archive_entries;
use self::cache::PreviewCache;
use self::magic::{classify_by_name, looks_binary_bytes, probe_header};
use self::server::{PreviewServer, PreviewSessionEntry};
use crate::error::{AppError, AppResult};
use crate::files::service::{resolve_local, resolve_remote, FileEndpoint};
use crate::runtime::{DeviceRuntimeManager, DeviceTransport};
use russh_sftp::protocol::OpenFlags;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

/// Tiny header read during `inspect()` — at most 4 KiB to detect magic/dimensions without burning WAN traffic.
const HEADER_PROBE_BYTES: usize = 4096;
/// Full-download bandwidth confirmation guards (Range-streamable audio/video bypass this and only pull metadata).
const GUARD_BYTES_WAN: u64 = 8 * 1024 * 1024; // 8 MiB over jump hosts / WAN
const GUARD_BYTES_LAN: u64 = 20 * 1024 * 1024; // 20 MiB over direct LAN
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

#[derive(Clone)]
pub struct PreviewService {
    runtime: DeviceRuntimeManager,
    cache: Arc<PreviewCache>,
    server: Arc<PreviewServer>,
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
            shutdown,
        })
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
        let needs_full_download = matches!(
            class.category,
            PreviewCategory::Image | PreviewCategory::Pdf | PreviewCategory::Markdown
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

    pub fn cancel_session(&self, session_id: &str) {
        self.server.cancel_session(session_id);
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
        conn: &crate::ssh::SshConnection,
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
        let mut rf = sftp
            .open_with_flags(&resolved, OpenFlags::READ)
            .await
            .map_err(|e| AppError::Io(format!("打开远端文件失败: {e}")))?;
        let mut wf = tokio::fs::File::create(&tmp_path).await?;
        let mut buf = vec![0u8; 64 * 1024];
        let mut downloaded = 0u64;
        loop {
            let n = tokio::select! {
                _ = self.shutdown.cancelled() => {
                    return Err(AppError::Io("应用正在退出，已取消下载".into()));
                }
                r = rf.read(&mut buf) => {
                    r.map_err(|e| AppError::Io(format!("读取远端文件失败: {e}")))?
                }
            };
            if n == 0 {
                break;
            }
            wf.write_all(&buf[..n]).await?;
            downloaded += n as u64;
        }
        wf.flush().await?;
        drop(wf);

        let finished_tmp = guard.disarm();
        let committed = if downloaded > EXTERNAL_CACHE_BUDGET_LIMIT {
            self.cache.commit_ephemeral_external(&finished_tmp, name)
        } else {
            self.cache.commit(key, &finished_tmp, name, downloaded, true)
        }
        .ok_or_else(|| AppError::Io("写入预览缓存失败".into()))?;

        Ok(PreviewOpenExternalResult {
            local_path: committed.to_string_lossy().into_owned(),
            bytes_downloaded: downloaded,
            from_cache: false,
        })
    }

    pub fn shutdown(&self) {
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
