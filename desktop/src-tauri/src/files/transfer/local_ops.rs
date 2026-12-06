use super::model::{SpeedTracker, SMALL_FILE_BYTES, STREAM_BUF_SIZE};
use super::TransferManager;
use crate::error::{AppError, AppResult};
use crate::files::service::resolve_local;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// ==================================================================
// 1. Local -> Local (atomic .part / staging dir, recursive, mode preserve)
// ==================================================================

impl TransferManager {
    pub(super) async fn transfer_local_to_local(
        &self,
        job_id: &str,
        src_paths: &[String],
        dst_dir: &str,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let resolved_srcs: Vec<PathBuf> = src_paths.iter().map(|p| resolve_local(p)).collect();
        let target_dir = resolve_local(dst_dir);
        tokio::fs::create_dir_all(&target_dir).await?;

        let probe = probe_local_sources_fast(&resolved_srcs).await?;
        let mut speed = SpeedTracker::new();
        let mut done = 0u64;
        let mut last_emit = Instant::now();

        if resolved_srcs.len() == 1 && !probe.has_dir {
            self.update_job(job_id, |j| j.bytes_total = probe.total_bytes);
            let src_file = &resolved_srcs[0];
            let name = src_file
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "file".into());
            let mode = read_local_mode(src_file);
            let mtime = read_local_mtime(src_file);
            let target = target_dir.join(&name);
            let tok = Uuid::new_v4().simple().to_string();
            let staged = target_dir.join(format!(".{name}.edge-tools-part-{tok}"));

            let copy_res = copy_local_file_with_progress(
                src_file,
                &staged,
                true,
                cancel,
                &mut done,
                &mut last_emit,
                &mut speed,
                |d, sp| self.emit_progress(job_id, d, sp),
            )
            .await;

            if let Err(err) = copy_res {
                let _ = tokio::fs::remove_file(&staged).await;
                return Err(err);
            }
            apply_local_mode(&staged, mode);
            if let Some(ts) = mtime {
                apply_local_mtime(&staged, ts);
            }
            local_commit_file(&staged, &target)?;
            return Ok(done);
        }

        // For directories / multi-file local copies, estimate total size asynchronously so
        // 100k+ small-file trees begin copying immediately instead of stalling during pre-scan.
        if probe.complete {
            self.update_job(job_id, |j| j.bytes_total = probe.total_bytes);
        } else {
            let mgr_est = self.clone();
            let job_est = job_id.to_string();
            let srcs_est = resolved_srcs.clone();
            let cancel_est = cancel.clone();
            tokio::spawn(async move {
                if let Ok(full) = scan_local_sources(srcs_est, cancel_est).await {
                    if full.total_bytes > 0 {
                        mgr_est.update_job(&job_est, |j| {
                            if j.bytes_total == 0 {
                                j.bytes_total = full.total_bytes;
                            }
                        });
                    }
                }
            });
        }

        // Recursive directory / multi-item copy into local sibling staging dir -> atomic commit
        let tok = Uuid::new_v4().simple().to_string();
        let stage_dir = target_dir.join(format!(".edge-tools-stage-{tok}"));
        tokio::fs::create_dir_all(&stage_dir).await?;

        let mut top_names = Vec::new();
        let copy_res: AppResult<()> = async {
            for src_path in &resolved_srcs {
                let name = src_path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .ok_or_else(|| AppError::InvalidInput("源路径无效".into()))?;
                top_names.push(name.clone());
                let dst_entry = stage_dir.join(&name);
                copy_local_tree_recursive(
                    src_path,
                    &dst_entry,
                    cancel,
                    &mut done,
                    &mut last_emit,
                    &mut speed,
                    |d, sp| self.emit_progress(job_id, d, sp),
                )
                .await?;
            }
            Ok(())
        }
        .await;

        if let Err(err) = copy_res {
            let _ = tokio::fs::remove_dir_all(&stage_dir).await;
            return Err(err);
        }

        if let Err(err) = local_commit_entries(&stage_dir, &target_dir, &top_names) {
            let _ = tokio::fs::remove_dir_all(&stage_dir).await;
            return Err(err);
        }
        let _ = tokio::fs::remove_dir_all(&stage_dir).await;
        Ok(done)
    }
}

// ==================================================================
// Local FS Scanning, Mode Preservation & Safe Atomic Commit
// ==================================================================

pub(super) struct LocalScanSummary {
    pub(super) total_bytes: u64,
    pub(super) file_count: usize,
    pub(super) small_file_count: usize,
    pub(super) has_dir: bool,
    pub(super) complete: bool,
}

/// Bounded quick probe (at most 500 entries, <2ms) to classify single-file vs directory and
/// small-file density without blocking 100k+ file transfers before streaming starts.
pub(super) async fn probe_local_sources_fast(paths: &[PathBuf]) -> AppResult<LocalScanSummary> {
    let owned = paths.to_vec();
    tokio::task::spawn_blocking(move || -> AppResult<LocalScanSummary> {
        const MAX_PROBE_ENTRIES: usize = 500;
        let mut total_bytes = 0u64;
        let mut file_count = 0usize;
        let mut small_file_count = 0usize;
        let mut has_dir = false;
        let mut visited = 0usize;

        let mut stack = owned;
        while let Some(p) = stack.pop() {
            visited += 1;
            if visited > MAX_PROBE_ENTRIES {
                return Ok(LocalScanSummary {
                    total_bytes,
                    file_count,
                    small_file_count,
                    has_dir,
                    complete: false,
                });
            }
            let meta = std::fs::symlink_metadata(&p)
                .map_err(|e| AppError::Io(format!("读取源路径失败 ({}): {e}", p.display())))?;
            if meta.is_dir() {
                has_dir = true;
                for entry in std::fs::read_dir(&p)?.flatten() {
                    stack.push(entry.path());
                }
            } else if meta.is_file() {
                let sz = meta.len();
                total_bytes += sz;
                file_count += 1;
                if sz <= SMALL_FILE_BYTES {
                    small_file_count += 1;
                }
            }
        }
        Ok(LocalScanSummary {
            total_bytes,
            file_count,
            small_file_count,
            has_dir,
            complete: true,
        })
    })
    .await
    .map_err(|e| AppError::Internal(format!("探测本地源失败: {e}")))?
}

pub(super) async fn scan_local_sources(
    paths: Vec<PathBuf>,
    cancel: CancellationToken,
) -> AppResult<LocalScanSummary> {
    tokio::task::spawn_blocking(move || -> AppResult<LocalScanSummary> {
        let mut total_bytes = 0u64;
        let mut file_count = 0usize;
        let mut small_file_count = 0usize;
        let mut has_dir = false;
        let mut iter_count = 0usize;

        let mut stack = paths;
        while let Some(p) = stack.pop() {
            iter_count += 1;
            if iter_count.is_multiple_of(256) && cancel.is_cancelled() {
                return Err(AppError::Cancelled("传输已取消".into()));
            }
            let meta = std::fs::symlink_metadata(&p)
                .map_err(|e| AppError::Io(format!("读取源路径失败 ({}): {e}", p.display())))?;
            if meta.is_dir() {
                has_dir = true;
                for entry in std::fs::read_dir(&p)?.flatten() {
                    stack.push(entry.path());
                }
            } else if meta.is_file() {
                let sz = meta.len();
                total_bytes += sz;
                file_count += 1;
                if sz <= SMALL_FILE_BYTES {
                    small_file_count += 1;
                }
            }
        }
        Ok(LocalScanSummary {
            total_bytes,
            file_count,
            small_file_count,
            has_dir,
            complete: true,
        })
    })
    .await
    .map_err(|e| AppError::Internal(format!("扫描本地源失败: {e}")))?
}

pub(super) fn read_local_mode(path: &Path) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o7777)
            .unwrap_or(0o644)
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        0o644
    }
}

pub(super) fn read_local_mtime(path: &Path) -> Option<i64> {
    let mtime = std::fs::metadata(path).ok()?.modified().ok()?;
    let dur = mtime.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(dur.as_secs() as i64)
}

pub(super) fn apply_local_mtime(path: &Path, mtime_secs: i64) {
    if mtime_secs <= 0 {
        return;
    }
    let ts = std::time::UNIX_EPOCH + Duration::from_secs(mtime_secs as u64);
    if let Ok(file) = std::fs::File::options().write(true).open(path) {
        let _ = file.set_modified(ts);
    }
}

pub(super) fn apply_local_mode(path: &Path, mode: u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(mode & 0o7777);
        let _ = std::fs::set_permissions(path, perms);
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
    }
}

pub(super) fn local_commit_file(staged: &Path, target: &Path) -> AppResult<()> {
    #[cfg(windows)]
    {
        if target.exists() {
            let tok = Uuid::new_v4().simple().to_string();
            let backup = target.with_file_name(format!(
                ".{}.edge-tools-old-{tok}",
                target
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "file".into())
            ));
            std::fs::rename(target, &backup)?;
            if let Err(err) = std::fs::rename(staged, target) {
                let _ = std::fs::rename(&backup, target);
                return Err(err.into());
            }
            let _ = std::fs::remove_file(&backup);
            return Ok(());
        }
    }
    std::fs::rename(staged, target)?;
    Ok(())
}

pub(super) fn local_commit_entries(
    stage_dir: &Path,
    dst_dir: &Path,
    top_names: &[String],
) -> AppResult<()> {
    std::fs::create_dir_all(dst_dir)?;
    let tok = Uuid::new_v4().simple().to_string();

    for name in top_names {
        let s = stage_dir.join(name);
        if std::fs::symlink_metadata(&s).is_err() {
            continue;
        }
        let t = dst_dir.join(name);
        if std::fs::symlink_metadata(&t).is_err() {
            std::fs::rename(&s, &t)?;
            continue;
        }
        let backup = dst_dir.join(format!(".{name}.edge-tools-old-{tok}"));
        std::fs::rename(&t, &backup)?;
        if let Err(err) = std::fs::rename(&s, &t) {
            let _ = std::fs::rename(&backup, &t);
            return Err(err.into());
        }
        if backup.is_dir() {
            let _ = std::fs::remove_dir_all(&backup);
        } else {
            let _ = std::fs::remove_file(&backup);
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn copy_local_file_with_progress(
    src: &Path,
    staged: &Path,
    sync_file: bool,
    cancel: &CancellationToken,
    done: &mut u64,
    last_emit: &mut Instant,
    speed: &mut SpeedTracker,
    mut on_progress: impl FnMut(u64, u64),
) -> AppResult<()> {
    let mut reader = tokio::fs::File::open(src).await?;
    let file = tokio::fs::File::create(staged).await?;
    let mut writer = BufWriter::with_capacity(STREAM_BUF_SIZE, file);
    let mut buf = vec![0u8; STREAM_BUF_SIZE];

    loop {
        if cancel.is_cancelled() {
            return Err(AppError::Cancelled("传输已取消".into()));
        }
        let n = tokio::select! {
            _ = cancel.cancelled() => return Err(AppError::Cancelled("传输已取消".into())),
            r = reader.read(&mut buf) => r?,
        };
        if n == 0 {
            break;
        }
        writer.write_all(&buf[..n]).await?;
        *done += n as u64;
        if last_emit.elapsed() >= Duration::from_millis(120) {
            on_progress(*done, speed.sample(*done));
            *last_emit = Instant::now();
        }
    }
    writer.flush().await?;
    if sync_file {
        let inner = writer.into_inner();
        let _ = inner.sync_all().await;
    }
    Ok(())
}

async fn copy_local_tree_recursive(
    src_root: &Path,
    dst_root: &Path,
    cancel: &CancellationToken,
    done: &mut u64,
    last_emit: &mut Instant,
    speed: &mut SpeedTracker,
    mut on_progress: impl FnMut(u64, u64),
) -> AppResult<()> {
    let mut stack = vec![(src_root.to_path_buf(), dst_root.to_path_buf())];
    while let Some((src, dst)) = stack.pop() {
        if cancel.is_cancelled() {
            return Err(AppError::Cancelled("传输已取消".into()));
        }
        let meta = tokio::fs::symlink_metadata(&src).await?;
        if meta.is_dir() {
            tokio::fs::create_dir_all(&dst).await?;
            let mut rd = tokio::fs::read_dir(&src).await?;
            while let Some(entry) = rd.next_entry().await? {
                stack.push((entry.path(), dst.join(entry.file_name())));
            }
        } else if meta.is_file() {
            if let Some(parent) = dst.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            // Do NOT fsync every individual file inside a directory tree (100k fsyncs = minutes!)
            copy_local_file_with_progress(
                &src,
                &dst,
                false,
                cancel,
                done,
                last_emit,
                speed,
                &mut on_progress,
            )
            .await?;
            apply_local_mode(&dst, read_local_mode(&src));
            if let Some(ts) = read_local_mtime(&src) {
                apply_local_mtime(&dst, ts);
            }
        }
    }
    Ok(())
}
