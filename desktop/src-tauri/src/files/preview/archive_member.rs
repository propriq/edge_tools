use super::archive::detect_archive_type;
use super::cache::PreviewCache;
use super::magic::{classify_by_name, looks_binary_bytes, probe_header};
use super::model::{PreviewCategory, PreviewInspectResult, PreviewLinkInfo};
use super::server::{PreviewServer, PreviewSessionEntry};
use super::TempFileGuard;
use crate::error::{AppError, AppResult};
use crate::files::service::{resolve_local, resolve_remote, FileEndpoint};
use crate::runtime::{DeviceRuntimeManager, DeviceTransport};
use crate::ssh::{shell_quote, SshConnection};
use russh::ChannelMsg;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

/// Hard upper bound for single-member extraction into local preview cache (guards against zip/tar bombs).
const MAX_MEMBER_PREVIEW_BYTES: u64 = 32 * 1024 * 1024;
/// Point cloud files inside archives (e.g. SLAM `map.pcd`) may be up to 128 MiB uncompressed.
const MAX_MEMBER_POINTCLOUD_BYTES: u64 = 128 * 1024 * 1024;
/// Small solid TAR/TAR.GZ archives can fall back to pure-Rust local unpack if remote `tar` is absent.
const SMALL_LOCAL_FALLBACK_ARCHIVE_BYTES: u64 = 16 * 1024 * 1024;
const HEADER_PROBE_BYTES: usize = 4096;
const MAX_TEXT_FALLBACK_BYTES: u64 = 4 * 1024 * 1024;
const REMOTE_MEMBER_IDLE_TIMEOUT: Duration = Duration::from_secs(45);

pub fn validate_member_path(raw: &str) -> AppResult<&str> {
    if raw.is_empty() || raw.contains('\0') || raw.contains('\n') || raw.contains('\r') {
        return Err(AppError::InvalidInput("无效的压缩包内文件路径".into()));
    }
    if raw.ends_with('/') {
        return Err(AppError::InvalidInput("暂不支持直接预览压缩包内目录".into()));
    }
    for seg in raw.split(['/', '\\']) {
        if seg == ".." {
            return Err(AppError::InvalidInput("拒绝包含父目录穿越的压缩包条目".into()));
        }
    }
    Ok(raw)
}

fn normalize_member_match(p: &str) -> &str {
    let mut s = p.trim_start_matches('/');
    while let Some(rest) = s.strip_prefix("./") {
        s = rest;
    }
    s
}

/// Extracts a SINGLE archive member directly into the managed local LRU preview cache
/// without extracting the full archive or leaving any temp files on the remote device.
pub async fn inspect_archive_member(
    runtime: &DeviceRuntimeManager,
    cache: &Arc<PreviewCache>,
    server: &Arc<PreviewServer>,
    shutdown: &CancellationToken,
    endpoint: &FileEndpoint,
    archive_path: &str,
    member_path: &str,
) -> AppResult<PreviewInspectResult> {
    let member_path = validate_member_path(member_path)?.to_string();

    let (endpoint_key, resolved_archive, archive_size, archive_mtime, link_info) = match endpoint {
        FileEndpoint::Local => {
            let resolved = resolve_local(archive_path);
            let meta = tokio::fs::metadata(&resolved)
                .await
                .map_err(|e| AppError::NotFound(format!("压缩包不存在: {e}")))?;
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            (
                "local".to_string(),
                resolved.to_string_lossy().into_owned(),
                meta.len(),
                mtime,
                PreviewLinkInfo {
                    is_local: true,
                    hop_count: 0,
                    is_multihop: false,
                    latency_ms: 0,
                    metered_hint: false,
                },
            )
        }
        FileEndpoint::Device { device_id } => {
            let (transport, epoch) = runtime
                .get_transport(device_id, Duration::from_secs(20))
                .await?;
            match transport {
                DeviceTransport::Local => {
                    let resolved = resolve_local(archive_path);
                    let meta = tokio::fs::metadata(&resolved)
                        .await
                        .map_err(|e| AppError::NotFound(format!("压缩包不存在: {e}")))?;
                    let mtime = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0);
                    (
                        "local".to_string(),
                        resolved.to_string_lossy().into_owned(),
                        meta.len(),
                        mtime,
                        PreviewLinkInfo {
                            is_local: true,
                            hop_count: 0,
                            is_multihop: false,
                            latency_ms: 0,
                            metered_hint: false,
                        },
                    )
                }
                DeviceTransport::Ssh(conn) => {
                    let sftp = match conn.sftp().await {
                        Ok(s) => s,
                        Err(err) => {
                            conn.maybe_reset_sftp_on_error(&err).await;
                            if conn.is_closed() {
                                runtime.report_transport_drop(device_id, epoch, err.to_string());
                            }
                            return Err(err);
                        }
                    };
                    let resolved = match resolve_remote(&sftp, archive_path).await {
                        Ok(r) => r,
                        Err(err) => {
                            conn.maybe_reset_sftp_on_error(&err).await;
                            if conn.is_closed() {
                                runtime.report_transport_drop(device_id, epoch, err.to_string());
                            }
                            return Err(err);
                        }
                    };
                    let meta = match sftp.metadata(&resolved).await {
                        Ok(m) => m,
                        Err(e) => {
                            let app_err = AppError::Io(format!("读取压缩包属性失败: {e}"));
                            conn.maybe_reset_sftp_on_error(&app_err).await;
                            if conn.is_closed() {
                                runtime.report_transport_drop(device_id, epoch, app_err.to_string());
                            }
                            return Err(app_err);
                        }
                    };
                    let size = meta.size.unwrap_or(0);
                    let mtime = meta.mtime.unwrap_or(0) as i64;
                    let hop_count = conn.hop_count();
                    let is_multihop = conn.is_multihop();
                    let latency_ms = conn.latency_ms();
                    runtime.mark_synced(device_id, epoch);
                    (
                        device_id.clone(),
                        resolved,
                        size,
                        mtime,
                        PreviewLinkInfo {
                            is_local: false,
                            hop_count,
                            is_multihop,
                            latency_ms,
                            metered_hint: is_multihop || latency_ms >= 60,
                        },
                    )
                }
                #[cfg(test)]
                DeviceTransport::Mock { .. } => {
                    return Err(AppError::Io("Mock device".into()));
                }
            }
        }
    };

    let member_name = Path::new(&member_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&member_path)
        .to_string();
    let max_member_bytes = if classify_by_name(&member_name).category == PreviewCategory::PointCloud
    {
        MAX_MEMBER_POINTCLOUD_BYTES
    } else {
        MAX_MEMBER_PREVIEW_BYTES
    };

    let cache_key = PreviewCache::make_key(
        &endpoint_key,
        &format!("{resolved_archive}::member::{member_path}"),
        archive_size,
        archive_mtime,
    );

    let (cached_file, was_cached) = if let Some(hit) = cache.get(&cache_key) {
        (hit, true)
    } else {
        let tmp_path = cache.temp_path("member");
        let guard = TempFileGuard::new(tmp_path.clone());
        let extracted_bytes = if link_info.is_local {
            let arc_pb = PathBuf::from(&resolved_archive);
            let mem_clone = member_path.clone();
            let dst_pb = tmp_path.clone();
            tokio::task::spawn_blocking(move || {
                extract_local_member(&arc_pb, &mem_clone, &dst_pb, max_member_bytes)
            })
            .await
            .map_err(|e| AppError::Io(format!("读取压缩包内文件任务失败: {e}")))??
        } else {
            let FileEndpoint::Device { device_id } = endpoint else {
                return Err(AppError::InvalidInput("无效设备端点".into()));
            };
            let (transport, epoch) = runtime
                .get_transport(device_id, Duration::from_secs(20))
                .await?;
            let DeviceTransport::Ssh(conn) = transport else {
                return Err(AppError::Io("远端连接不可用".into()));
            };
            match extract_remote_member(
                &conn,
                cache,
                device_id,
                &resolved_archive,
                archive_size,
                archive_mtime,
                &member_path,
                &tmp_path,
                max_member_bytes,
                shutdown,
            )
            .await
            {
                Ok(n) => {
                    runtime.mark_synced(device_id, epoch);
                    n
                }
                Err(err) => {
                    conn.maybe_reset_sftp_on_error(&err).await;
                    if conn.is_closed() {
                        runtime.report_transport_drop(device_id, epoch, err.to_string());
                    }
                    return Err(err);
                }
            }
        };

        let finished_tmp = guard.disarm();
        let committed = cache
            .commit(cache_key.clone(), &finished_tmp, &member_name, extracted_bytes, false)
            .ok_or_else(|| AppError::Io("写入包内文件预览缓存失败".into()))?;
        (committed, false)
    };

    // Inspect the locally extracted single member cleanly
    let meta = tokio::fs::metadata(&cached_file).await?;
    let size = meta.len();
    let mut head = Vec::new();
    if size > 0 {
        if let Ok(mut f) = tokio::fs::File::open(&cached_file).await {
            let want = (size as usize).min(HEADER_PROBE_BYTES);
            head.resize(want, 0);
            let n = f.read(&mut head).await.unwrap_or(0);
            head.truncate(n);
        }
    }

    let mut class = classify_by_name(&member_name);
    let probe = probe_header(&head);

    if class.category == PreviewCategory::Text && looks_binary_bytes(&head) {
        class.category = PreviewCategory::Unsupported;
        class.mime = "application/octet-stream".into();
        class.unsupported_reason = Some(
            "检测到此包内文件包含二进制内容，暂不支持内置可视化预览；可点下方用本机应用打开或先就地解压。"
                .into(),
        );
    }

    let format_badge = probe
        .format_badge_override
        .clone()
        .unwrap_or_else(|| class.format_badge.clone());

    let session_id = uuid::Uuid::new_v4().simple().to_string();
    let needs_stream = matches!(
        class.category,
        PreviewCategory::Image
            | PreviewCategory::Audio
            | PreviewCategory::Video
            | PreviewCategory::Pdf
            | PreviewCategory::Markdown
            | PreviewCategory::Text
    );

    let stream_url = if needs_stream {
        let entry = PreviewSessionEntry {
            endpoint: FileEndpoint::Local,
            endpoint_key: "local".into(),
            resolved_path: cached_file.to_string_lossy().into_owned(),
            file_name: member_name.clone(),
            size,
            mtime: archive_mtime,
            mime: class.mime.clone(),
            cache_key,
            metered_hint: false,
            created_at: Instant::now(),
            cancel: CancellationToken::new(),
            bytes_sent: Arc::new(AtomicU64::new(if was_cached { 0 } else { size })),
            from_cache: Arc::new(AtomicBool::new(was_cached)),
        };
        Some(server.register_session(session_id.clone(), entry))
    } else {
        None
    };

    let can_open_as_text = size <= MAX_TEXT_FALLBACK_BYTES
        && !looks_binary_bytes(&head)
        && !matches!(
            class.category,
            PreviewCategory::Image
                | PreviewCategory::Audio
                | PreviewCategory::Video
                | PreviewCategory::Pdf
        );

    Ok(PreviewInspectResult {
        session_id,
        path: cached_file.to_string_lossy().into_owned(),
        name: member_name,
        size,
        mtime: archive_mtime,
        mode: 0o644,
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
        cached: was_cached,
        guard_bytes: 0,
        requires_confirm: false,
        stream_url,
        companion_yaml_path: None,
        can_open_as_text,
    })
}

fn copy_bounded_sync<R: Read>(mut reader: R, dst: &Path, max_bytes: u64) -> AppResult<u64> {
    let mut out = std::fs::File::create(dst)?;
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| AppError::Io(format!("读取压缩包内文件流失败: {e}")))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > max_bytes {
            return Err(AppError::InvalidInput(format!(
                "该压缩包内文件超过单文件预览上限（{} MB），建议先就地解压再查看。",
                max_bytes / (1024 * 1024)
            )));
        }
        std::io::Write::write_all(&mut out, &buf[..n])?;
    }
    std::io::Write::flush(&mut out)?;
    Ok(total)
}

fn extract_local_member(
    archive_path: &Path,
    member_path: &str,
    dst: &Path,
    max_bytes: u64,
) -> AppResult<u64> {
    let name = archive_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let kind = detect_archive_type(name);
    let target_norm = normalize_member_match(member_path);

    match kind {
        "zip" => {
            let file = std::fs::File::open(archive_path)?;
            let mut za = zip::ZipArchive::new(file)
                .map_err(|e| AppError::Io(format!("打开 ZIP 失败: {e}")))?;
            if let Ok(entry) = za.by_name(member_path) {
                return copy_bounded_sync(entry, dst, max_bytes);
            }
            for i in 0..za.len() {
                if let Ok(entry) = za.by_index(i) {
                    if normalize_member_match(entry.name()) == target_norm {
                        return copy_bounded_sync(entry, dst, max_bytes);
                    }
                }
            }
            Err(AppError::NotFound(format!("压缩包内未找到条目: {member_path}")))
        }
        "tar" | "tar.gz" => {
            let file = std::fs::File::open(archive_path)?;
            let reader: Box<dyn Read> = if kind == "tar.gz" {
                Box::new(flate2::read::GzDecoder::new(file))
            } else {
                Box::new(file)
            };
            let mut ta = tar::Archive::new(reader);
            for item in ta
                .entries()
                .map_err(|e| AppError::Io(format!("读取 TAR 失败: {e}")))?
            {
                let entry = item.map_err(|e| AppError::Io(format!("读取 TAR 条目失败: {e}")))?;
                let p = entry
                    .path()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default();
                if p == member_path || normalize_member_match(&p) == target_norm {
                    return copy_bounded_sync(entry, dst, max_bytes);
                }
            }
            Err(AppError::NotFound(format!("压缩包内未找到条目: {member_path}")))
        }
        "gz" => {
            let file = std::fs::File::open(archive_path)?;
            let gz = flate2::read::GzDecoder::new(file);
            copy_bounded_sync(gz, dst, max_bytes)
        }
        "tar.bz2" | "tar.xz" | "tar.zst" => {
            let mut cmd = std::process::Command::new("tar");
            if kind == "tar.zst" {
                cmd.arg("--zstd");
            }
            let mut child = cmd
                .arg("-xOf")
                .arg(archive_path)
                .arg("--")
                .arg(member_path)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| AppError::Io(format!("调用本机 tar 抽取单文件失败: {e}")))?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| AppError::Io("读取 tar 输出流失败".into()))?;
            let res = copy_bounded_sync(stdout, dst, max_bytes);
            if res.is_err() {
                let _ = child.kill();
            }
            let status = child.wait()?;
            let bytes = res?;
            if !status.success() {
                return Err(AppError::Io(format!(
                    "本机 tar 抽取该包内文件失败（退出码 {:?}）",
                    status.code()
                )));
            }
            Ok(bytes)
        }
        _ => Err(AppError::InvalidInput(format!(
            "当前 {kind} 格式暂不支持包内单文件免解压直览，可先「就地解压」后查看。"
        ))),
    }
}

#[allow(clippy::too_many_arguments)]
async fn extract_remote_member(
    conn: &Arc<SshConnection>,
    cache: &Arc<PreviewCache>,
    device_id: &str,
    resolved_archive: &str,
    archive_size: u64,
    archive_mtime: i64,
    member_path: &str,
    dst: &Path,
    max_bytes: u64,
    shutdown: &CancellationToken,
) -> AppResult<u64> {
    let name = Path::new(resolved_archive)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let kind = detect_archive_type(name);

    // 1. ZIP / WHL / JAR: 100% pure-Rust compressed-range fetch + local inflate + CRC32 verify!
    // Zero remote tools (`python3`/`unzip`) required; zero full-ZIP download.
    if kind == "zip" {
        let sftp = conn.sftp().await?;
        let tmp_comp = cache.temp_path("zcomp");
        let _comp_guard = TempFileGuard::new(tmp_comp.clone());
        let (written, _wire) = super::remote_zip::extract_remote_zip_member_pure(
            conn,
            &sftp,
            device_id,
            resolved_archive,
            archive_size,
            archive_mtime,
            member_path,
            dst,
            &tmp_comp,
            max_bytes,
            shutdown,
        )
        .await?;
        return Ok(written);
    }

    // 2. Single-file `.gz`: pure-Rust local gunzip (zero remote `gzip` tool required!)
    if kind == "gz" {
        if archive_size > max_bytes.saturating_add(4 * 1024 * 1024) {
            return Err(AppError::InvalidInput(format!(
                "该 GZIP 文件超过预览上限（{} MB），请先转存到本地查看。",
                max_bytes / (1024 * 1024)
            )));
        }
        let tmp_gz = cache.temp_path("gzraw");
        let _gz_guard = TempFileGuard::new(tmp_gz.clone());
        super::stream_remote_file_to_local(
            conn,
            resolved_archive,
            archive_size,
            &tmp_gz,
            false,
            shutdown,
        )
        .await?;
        let gz_pb = tmp_gz.clone();
        let dst_pb = dst.to_path_buf();
        let written = tokio::task::spawn_blocking(move || {
            let f = std::fs::File::open(&gz_pb)?;
            let gz = flate2::read::GzDecoder::new(f);
            copy_bounded_sync(gz, &dst_pb, max_bytes)
        })
        .await
        .map_err(|e| AppError::Io(format!("本机解压 GZIP 任务失败: {e}")))??;
        return Ok(written);
    }

    // 3. Solid TAR formats: prefer remote `tar -xOf` for large archives to save WAN bandwidth,
    // properly waiting for `ExitStatus` + capturing stderr (never breaking early on `Eof`!).
    if !matches!(kind, "tar" | "tar.gz" | "tar.bz2" | "tar.xz" | "tar.zst") {
        return Err(AppError::InvalidInput(format!(
            "远端 {kind} 暂不支持免解压单文件预览，可先点击底部「就地解压」后查看。"
        )));
    }

    let safe_arc = if resolved_archive.starts_with('/') {
        resolved_archive.to_string()
    } else {
        format!("./{resolved_archive}")
    };
    let qp_arc = shell_quote(&safe_arc);
    let qp_mem = shell_quote(member_path);
    let to = "TMO=''; if timeout 1 true 2>/dev/null; then TMO='timeout 90'; elif timeout -t 1 true 2>/dev/null; then TMO='timeout -t 90'; fi;";
    let zstd_flag = if kind == "tar.zst" { "--zstd " } else { "" };
    let cmd = format!(
        "{to} if ! command -v tar >/dev/null 2>&1; then exit 127; fi; \
         if tar --help 2>/dev/null | grep -q -- '--force-local'; then \
         $TMO tar --force-local {zstd_flag}-xOf {qp_arc} -- {qp_mem}; \
         else $TMO tar {zstd_flag}-xOf {qp_arc} -- {qp_mem}; fi"
    );

    let mut channel = conn.open_exec_channel(&cmd).await?;
    let mut out = tokio::fs::File::create(dst).await?;
    let mut total = 0u64;
    let mut exit_code: Option<u32> = None;
    let mut saw_exit = false;
    let mut stderr_buf = Vec::new();

    loop {
        let wait_timeout = if saw_exit {
            Duration::from_millis(500)
        } else {
            REMOTE_MEMBER_IDLE_TIMEOUT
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
                        return Err(AppError::Timeout("抽取包内单文件超时（压缩包可能较大）".into()));
                    }
                }
            }
        };
        let Some(msg) = msg else { break };
        match msg {
            ChannelMsg::Data { data } => {
                total += data.len() as u64;
                if total > max_bytes {
                    let _ = channel.close().await;
                    return Err(AppError::InvalidInput(format!(
                        "该包内单文件超过预览上限（{} MB），请先就地解压再查看。",
                        max_bytes / (1024 * 1024)
                    )));
                }
                out.write_all(&data).await?;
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
                // NEVER break on Eof! OpenSSH sends Eof BEFORE ExitStatus.
            }
            _ => {}
        }
    }
    out.flush().await?;
    drop(out);

    let code = exit_code.unwrap_or(0);
    if code != 0 {
        // Hybrid pure-Rust fallback for small `.tar` / `.tar.gz` when remote lacks `tar`
        if code == 127
            && matches!(kind, "tar" | "tar.gz")
            && archive_size > 0
            && archive_size <= SMALL_LOCAL_FALLBACK_ARCHIVE_BYTES
        {
            let tmp_arc = cache.temp_path("tarfallback");
            let _arc_guard = TempFileGuard::new(tmp_arc.clone());
            super::stream_remote_file_to_local(
                conn,
                resolved_archive,
                archive_size,
                &tmp_arc,
                false,
                shutdown,
            )
            .await?;
            let arc_pb = tmp_arc.clone();
            let mem = member_path.to_string();
            let dst_pb = dst.to_path_buf();
            return tokio::task::spawn_blocking(move || {
                extract_local_member(&arc_pb, &mem, &dst_pb, max_bytes)
            })
            .await
            .map_err(|e| AppError::Io(format!("本机解析 TAR 失败: {e}")))?;
        }

        let stderr_str = String::from_utf8_lossy(&stderr_buf).trim().to_string();
        return Err(AppError::Io(if code == 127 {
            "远端设备未安装 tar，无法免解压读取该大压缩包，可先转存到本地再查看".into()
        } else if code == 124 {
            "远端抽取该包内文件超时（流式压缩包可能较大），建议先就地解压后查看".into()
        } else if !stderr_str.is_empty() {
            format!("远端抽取该包内文件失败（退出码 {code}）: {stderr_str}")
        } else {
            format!("远端抽取该包内文件失败（退出码 {code}）")
        }));
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn rejects_traversal_member_paths() {
        assert!(validate_member_path("../etc/passwd").is_err());
        assert!(validate_member_path("a/../../b").is_err());
        assert!(validate_member_path("dir/").is_err());
        assert!(validate_member_path("maps/office.pgm").is_ok());
    }

    #[test]
    fn extracts_single_zip_member_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let zip_path = tmp.path().join("sample.zip");
        {
            let f = std::fs::File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("images/test.pgm", opts).unwrap();
            zw.write_all(b"P5\n1 1\n255\n\x80").unwrap();
            zw.finish().unwrap();
        }
        let dst = tmp.path().join("out.pgm");
        let n = extract_local_member(&zip_path, "images/test.pgm", &dst, MAX_MEMBER_PREVIEW_BYTES).unwrap();
        assert_eq!(n, 12);
        assert_eq!(std::fs::read(&dst).unwrap(), b"P5\n1 1\n255\n\x80");
    }
}
