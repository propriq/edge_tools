use super::local_ops::apply_local_mode;
use super::model::{
    extract_basename, JobEntry, ResolvedEndpoint, SpeedTracker, TransferJob, TransferJobKind,
    TransferState,
};
use super::queue::{run_cancellable_with_grace, CANCEL_GRACE_TIMEOUT};
use super::remote_ops::{remote_has_cmd, wrap_low_priority_cmd, CANCEL_CLEANUP_TIMEOUT};
use super::tar_codec::{sanitize_tar_rel_path, unpack_tar_safely};
use super::{endpoint_key, TransferManager};
use crate::error::{AppError, AppResult};
use crate::files::service::{resolve_local, resolve_remote, FileEndpoint};
use crate::runtime::LeaseKind;
use crate::ssh::{shell_quote, SshConnection};
use flate2::read::GzDecoder;
use russh::ChannelMsg;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const STAGING_DIR_PREFIX: &str = ".edge-extract-tmp-";
const LOCAL_CLEANUP_WAIT: Duration = Duration::from_millis(450);
const REMOTE_CLEANUP_WAIT: Duration = Duration::from_millis(450);
const REMOTE_CLEANUP_EXEC_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ArchiveFormat {
    Zip,
    Tar,
    TarGz,
    TarXz,
    TarBz2,
}

impl ArchiveFormat {
    pub(super) fn detect(path: &str) -> Option<Self> {
        let lower = path.to_ascii_lowercase();
        if lower.ends_with(".zip") {
            Some(Self::Zip)
        } else if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
            Some(Self::TarGz)
        } else if lower.ends_with(".tar.xz") || lower.ends_with(".txz") {
            Some(Self::TarXz)
        } else if lower.ends_with(".tar.bz2") || lower.ends_with(".tbz2") {
            Some(Self::TarBz2)
        } else if lower.ends_with(".tar") {
            Some(Self::Tar)
        } else {
            None
        }
    }

    fn tar_extract_flag(self) -> &'static str {
        match self {
            Self::Tar => "-xf",
            Self::TarGz => "-xzf",
            Self::TarXz => "-xJf",
            Self::TarBz2 => "-xjf",
            Self::Zip => "-xf",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ExtractProgressMsg {
    Pid(u32),
    Total(u64),
    Progress(u64),
    Done(u64),
}

pub(super) fn parse_extract_progress_line(line: &str) -> Option<ExtractProgressMsg> {
    let trimmed = line.trim();
    if let Some(rest) = trimmed.strip_prefix("PID ") {
        return rest
            .trim()
            .parse::<u32>()
            .ok()
            .filter(|&p| p > 0)
            .map(ExtractProgressMsg::Pid);
    }
    if let Some(rest) = trimmed.strip_prefix("TOTAL ") {
        return rest.trim().parse::<u64>().ok().map(ExtractProgressMsg::Total);
    }
    if let Some(rest) = trimmed.strip_prefix("PROG ") {
        return rest
            .trim()
            .parse::<u64>()
            .ok()
            .map(ExtractProgressMsg::Progress);
    }
    if let Some(rest) = trimmed.strip_prefix("DONE ") {
        return rest.trim().parse::<u64>().ok().map(ExtractProgressMsg::Done);
    }
    None
}

pub(super) fn staging_dir_name(job_id: &str) -> String {
    let safe: String = job_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let suffix = if safe.is_empty() {
        Uuid::new_v4().simple().to_string()
    } else {
        safe
    };
    format!("{STAGING_DIR_PREFIX}{suffix}")
}

fn remote_stage_dir(resolved_dst: &str, job_id: &str) -> String {
    let name = staging_dir_name(job_id);
    let trimmed = resolved_dst.trim_end_matches('/');
    if trimmed.is_empty() {
        format!("/{name}")
    } else {
        format!("{trimmed}/{name}")
    }
}

/// Inline Python3 helper for remote `.tar*` extraction with real byte-level progress (`PROG <read_bytes>`).
/// Extracts into a hidden same-filesystem staging directory and merges into `dst_dir` only on success;
/// cancellation or any error terminates `tar` and wipes the staging directory with zero leftovers.
const REMOTE_EXTRACT_TAR_PY: &str = r#"
import os, shutil, signal, subprocess, sys, time

archive_path = sys.argv[1]
dst_dir = sys.argv[2]
stage_dir = sys.argv[3]
tar_flag = sys.argv[4]

def on_signal(signum, frame):
    raise SystemExit(128 + signum)

for sig_name in ("SIGTERM", "SIGINT", "SIGHUP"):
    sig = getattr(signal, sig_name, None)
    if sig is not None:
        try:
            signal.signal(sig, on_signal)
        except Exception:
            pass

def merge_dir(src_root, dst_root):
    os.makedirs(dst_root, exist_ok=True)
    for name in os.listdir(src_root):
        s = os.path.join(src_root, name)
        d = os.path.join(dst_root, name)
        if not os.path.lexists(d):
            os.rename(s, d)
        elif os.path.isdir(s) and not os.path.islink(s) and os.path.isdir(d) and not os.path.islink(d):
            merge_dir(s, d)
            try:
                os.rmdir(s)
            except OSError:
                pass
        else:
            if os.path.isdir(d) and not os.path.islink(d):
                shutil.rmtree(d)
            else:
                os.unlink(d)
            os.rename(s, d)

print(f"PID {os.getpid()}", flush=True)
os.makedirs(dst_dir, exist_ok=True)
os.makedirs(stage_dir, exist_ok=True)
total = os.path.getsize(archive_path)
print(f"TOTAL {total}", flush=True)

proc = subprocess.Popen(
    ["tar", tar_flag, "-", "-C", stage_dir],
    stdin=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
done = 0
last_emit = time.monotonic()
succeeded = False
try:
    with open(archive_path, "rb") as f:
        while True:
            chunk = f.read(256 * 1024)
            if not chunk:
                break
            proc.stdin.write(chunk)
            done += len(chunk)
            now = time.monotonic()
            if now - last_emit >= 0.12:
                print(f"PROG {done}", flush=True)
                last_emit = now
    proc.stdin.close()
    err = proc.stderr.read() if proc.stderr else b""
    rc = proc.wait()
    if rc != 0:
        msg = err.decode("utf-8", "replace").strip()
        sys.stderr.write(msg or f"tar exited with {rc}\n")
        sys.exit(rc)
    merge_dir(stage_dir, dst_dir)
    succeeded = True
    print(f"DONE {done}", flush=True)
except BrokenPipeError:
    sys.exit(141)
finally:
    if proc.poll() is None:
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=1)
            except Exception:
                pass
    shutil.rmtree(stage_dir, ignore_errors=True)
    if not succeeded:
        pass
"#;

/// Inline Python3 helper for remote `.zip` extraction with exact uncompressed byte progress,
/// ZipSlip guard, and atomic staging-dir merge (zero leftovers on cancel or error).
const REMOTE_EXTRACT_ZIP_PY: &str = r#"
import os, shutil, signal, sys, time, zipfile

archive_path = sys.argv[1]
dst_dir = sys.argv[2]
stage_dir = sys.argv[3]

def on_signal(signum, frame):
    raise SystemExit(128 + signum)

for sig_name in ("SIGTERM", "SIGINT", "SIGHUP"):
    sig = getattr(signal, sig_name, None)
    if sig is not None:
        try:
            signal.signal(sig, on_signal)
        except Exception:
            pass

def merge_dir(src_root, dst_root):
    os.makedirs(dst_root, exist_ok=True)
    for name in os.listdir(src_root):
        s = os.path.join(src_root, name)
        d = os.path.join(dst_root, name)
        if not os.path.lexists(d):
            os.rename(s, d)
        elif os.path.isdir(s) and not os.path.islink(s) and os.path.isdir(d) and not os.path.islink(d):
            merge_dir(s, d)
            try:
                os.rmdir(s)
            except OSError:
                pass
        else:
            if os.path.isdir(d) and not os.path.islink(d):
                shutil.rmtree(d)
            else:
                os.unlink(d)
            os.rename(s, d)

print(f"PID {os.getpid()}", flush=True)
os.makedirs(dst_dir, exist_ok=True)
os.makedirs(stage_dir, exist_ok=True)
stage_real = os.path.realpath(stage_dir)

try:
    with zipfile.ZipFile(archive_path, "r") as zf:
        infos = zf.infolist()
        total = sum(max(0, info.file_size) for info in infos if not info.is_dir())
        if total <= 0:
            total = os.path.getsize(archive_path)
        print(f"TOTAL {total}", flush=True)

        done = 0
        last_emit = time.monotonic()
        for info in infos:
            rel = info.filename.replace("\\", "/")
            if not rel or rel.startswith("/") or ".." in rel.split("/"):
                continue
            target = os.path.realpath(os.path.join(stage_real, rel))
            if target != stage_real and not target.startswith(stage_real + os.sep):
                continue
            if info.is_dir():
                os.makedirs(target, exist_ok=True)
                continue
            parent = os.path.dirname(target)
            if parent:
                os.makedirs(parent, exist_ok=True)
            with zf.open(info, "r") as src, open(target, "wb") as out:
                while True:
                    buf = src.read(256 * 1024)
                    if not buf:
                        break
                    out.write(buf)
                    done += len(buf)
                    now = time.monotonic()
                    if now - last_emit >= 0.12:
                        print(f"PROG {done}", flush=True)
                        last_emit = now
            perm = (info.external_attr >> 16) & 0o777
            if perm:
                try:
                    os.chmod(target, perm)
                except OSError:
                    pass
    merge_dir(stage_dir, dst_dir)
    print(f"DONE {done}", flush=True)
except BrokenPipeError:
    sys.exit(141)
finally:
    shutil.rmtree(stage_dir, ignore_errors=True)
"#;

fn build_remote_shell_extract_cmd(
    format: ArchiveFormat,
    resolved_src: &str,
    resolved_dst: &str,
    stage_dir: &str,
) -> String {
    let s = shell_quote(resolved_src);
    let d = shell_quote(resolved_dst);
    let st = shell_quote(stage_dir);
    let unpack = match format {
        ArchiveFormat::Zip => format!("unzip -o -q -- {s} -d {st}"),
        _ => format!("tar {} {s} -C {st}", format.tar_extract_flag()),
    };
    format!(
        "merge_dir() {{ \
            for _s in \"$1\"/* \"$1\"/.[!.]* \"$1\"/..?*; do \
                [ -e \"$_s\" ] || [ -L \"$_s\" ] || continue; \
                _n=$(basename -- \"$_s\"); \
                _d=\"$2/$_n\"; \
                if [ ! -e \"$_d\" ] && [ ! -L \"$_d\" ]; then \
                    mv -- \"$_s\" \"$_d\" || return 1; \
                elif [ -d \"$_s\" ] && [ ! -L \"$_s\" ] && [ -d \"$_d\" ] && [ ! -L \"$_d\" ]; then \
                    merge_dir \"$_s\" \"$_d\" || return 1; \
                    rmdir -- \"$_s\" 2>/dev/null || true; \
                else \
                    rm -rf -- \"$_d\" || return 1; \
                    mv -- \"$_s\" \"$_d\" || return 1; \
                fi; \
            done; \
        }}; \
        mkdir -p -- {d} {st} || exit 1; \
        ( {unpack} ) & \
        _pid=$!; \
        printf 'PID %s\\n' \"$_pid\"; \
        if wait \"$_pid\"; then \
            merge_dir {st} {d} && rm -rf -- {st}; \
        else \
            _rc=$?; \
            rm -rf -- {st}; \
            exit \"$_rc\"; \
        fi"
    )
}

fn spawn_local_stage_cleanup(stage_dir: PathBuf) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let _ = tokio::task::spawn_blocking(move || {
            for attempt in 0..3 {
                match std::fs::remove_dir_all(&stage_dir) {
                    Ok(()) => break,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => break,
                    Err(_) if attempt < 2 => {
                        std::thread::sleep(Duration::from_millis(80));
                    }
                    Err(_) => break,
                }
            }
        })
        .await;
    })
}

fn spawn_remote_extract_cleanup(
    conn: Arc<SshConnection>,
    remote_pid: Option<u32>,
    stage_dir: String,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if conn.is_closed() {
            return;
        }
        let st = shell_quote(&stage_dir);
        let cmd = match remote_pid {
            Some(pid) => format!(
                "kill -TERM {pid} 2>/dev/null || true; \
                 sleep 0.15; \
                 kill -KILL {pid} 2>/dev/null || true; \
                 rm -rf -- {st}"
            ),
            None => format!("rm -rf -- {st}"),
        };
        let _ = conn.exec(&cmd, REMOTE_CLEANUP_EXEC_TIMEOUT).await;
    })
}

/// Recursively merges all entries from `src_dir` into `dst_dir` using same-filesystem `rename`
/// when possible and preserving unrelated sibling files in pre-existing subdirectories.
pub(super) fn merge_staged_dir_local(src_dir: &Path, dst_dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dst_dir)?;
    for entry in std::fs::read_dir(src_dir)? {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst_dir.join(entry.file_name());
        let src_meta = std::fs::symlink_metadata(&src_path)?;

        match std::fs::symlink_metadata(&dst_path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                std::fs::rename(&src_path, &dst_path)?;
            }
            Ok(dst_meta) => {
                let src_is_real_dir = src_meta.is_dir() && !src_meta.file_type().is_symlink();
                let dst_is_real_dir = dst_meta.is_dir() && !dst_meta.file_type().is_symlink();
                if src_is_real_dir && dst_is_real_dir {
                    merge_staged_dir_local(&src_path, &dst_path)?;
                    let _ = std::fs::remove_dir(&src_path);
                } else {
                    if dst_is_real_dir {
                        std::fs::remove_dir_all(&dst_path)?;
                    } else {
                        std::fs::remove_file(&dst_path)?;
                    }
                    std::fs::rename(&src_path, &dst_path)?;
                }
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

struct ProgressReader<R: Read, F: FnMut(u64)> {
    inner: R,
    done: u64,
    last_emit: Instant,
    cancel: CancellationToken,
    on_progress: F,
}

impl<R: Read, F: FnMut(u64)> ProgressReader<R, F> {
    fn new(inner: R, cancel: CancellationToken, on_progress: F) -> Self {
        Self {
            inner,
            done: 0,
            last_emit: Instant::now(),
            cancel,
            on_progress,
        }
    }
}

impl<R: Read, F: FnMut(u64)> Read for ProgressReader<R, F> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.cancel.is_cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "解压已取消"));
        }
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.done += n as u64;
            if self.last_emit.elapsed() >= Duration::from_millis(120) {
                (self.on_progress)(self.done);
                self.last_emit = Instant::now();
            }
        }
        Ok(n)
    }
}

impl TransferManager {
    pub fn start_extract(
        &self,
        endpoint: FileEndpoint,
        archive_path: String,
        target_dir: Option<String>,
        endpoint_label: String,
    ) -> AppResult<TransferJob> {
        let format = ArchiveFormat::detect(&archive_path).ok_or_else(|| {
            AppError::InvalidInput(
                "仅支持解压 .zip / .tar / .tar.gz / .tgz / .tar.xz / .tar.bz2".into(),
            )
        })?;

        let archive_name = extract_basename(&archive_path);
        let fallback_dir = Path::new(&archive_path)
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ".".into());
        let display_dst = target_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or(fallback_dir);

        let job_id = format!("ext-{}", Uuid::new_v4().simple());
        let cancel = CancellationToken::new();
        let job = TransferJob {
            id: job_id.clone(),
            job_kind: TransferJobKind::Extract,
            label: archive_name.clone(),
            src_label: endpoint_label.clone(),
            dst_label: endpoint_label,
            dst_endpoint_key: endpoint_key(&endpoint),
            dst_dir: display_dst,
            item_names: vec![archive_name],
            transport_mode: None,
            state: TransferState::Queued,
            bytes_done: 0,
            bytes_total: 0,
            speed_bps: 0,
            error: None,
            created_at: chrono::Utc::now().to_rfc3339(),
        };

        self.jobs.lock().unwrap().insert(
            job_id.clone(),
            JobEntry {
                job: job.clone(),
                cancel: cancel.clone(),
            },
        );
        self.sink.emit_job(job.clone());

        let mgr = self.clone();
        tokio::spawn(async move {
            mgr.run_extract_job(job_id, endpoint, archive_path, target_dir, format, cancel)
                .await;
        });

        Ok(job)
    }

    async fn run_extract_job(
        &self,
        job_id: String,
        endpoint: FileEndpoint,
        archive_path: String,
        target_dir: Option<String>,
        format: ArchiveFormat,
        cancel: CancellationToken,
    ) {
        let permits = match self.acquire_endpoint_permits(&[&endpoint], &cancel).await {
            Ok(p) => p,
            Err(_) => {
                self.update_job(&job_id, |j| {
                    j.state = TransferState::Cancelled;
                    j.speed_bps = 0;
                });
                return;
            }
        };

        if !self.try_mark_running(&job_id, &cancel) {
            drop(permits);
            return;
        }

        let lease = LeaseKind::ActiveTransfer(job_id.clone());
        let leased_device = if cancel.is_cancelled() {
            None
        } else if let FileEndpoint::Device { ref device_id } = endpoint {
            if self
                .runtime
                .acquire_lease(device_id, lease.clone())
                .await
                .is_ok()
            {
                Some(device_id.clone())
            } else {
                None
            }
        } else {
            None
        };

        let res = if cancel.is_cancelled() {
            Err(AppError::Cancelled("解压已取消".into()))
        } else {
            run_cancellable_with_grace(
                self.execute_extract_job(
                    &job_id,
                    &endpoint,
                    &archive_path,
                    target_dir.as_deref(),
                    format,
                    &cancel,
                ),
                &cancel,
                CANCEL_GRACE_TIMEOUT,
            )
            .await
        };

        drop(permits);

        match res {
            Ok(total) => {
                self.update_job(&job_id, |j| {
                    j.state = TransferState::Done;
                    j.bytes_done = total;
                    if j.bytes_total < total || j.bytes_total == 0 {
                        j.bytes_total = total;
                    }
                    j.speed_bps = 0;
                });
            }
            Err(AppError::Cancelled(_)) => {
                self.update_job(&job_id, |j| {
                    j.state = TransferState::Cancelled;
                    j.speed_bps = 0;
                });
            }
            Err(err) => {
                self.update_job(&job_id, |j| {
                    j.state = TransferState::Failed;
                    j.error = Some(err.to_string());
                    j.speed_bps = 0;
                });
            }
        }

        if let Some(dev_id) = leased_device {
            self.runtime.touch_transfer_transport(&dev_id);
            self.runtime.release_lease(&dev_id, &lease).await;
        }
    }

    async fn execute_extract_job(
        &self,
        job_id: &str,
        endpoint: &FileEndpoint,
        archive_path: &str,
        target_dir: Option<&str>,
        format: ArchiveFormat,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let resolved = self.resolve_endpoint(endpoint, cancel).await?;
        match resolved {
            ResolvedEndpoint::Local => {
                self.extract_local(job_id, archive_path, target_dir, format, cancel)
                    .await
            }
            ResolvedEndpoint::Ssh { conn, .. } => {
                self.extract_remote(job_id, &conn, archive_path, target_dir, format, cancel)
                    .await
            }
        }
    }

    async fn extract_local(
        &self,
        job_id: &str,
        archive_path: &str,
        target_dir: Option<&str>,
        format: ArchiveFormat,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let src = resolve_local(archive_path);
        let dst = target_dir
            .map(resolve_local)
            .unwrap_or_else(|| src.parent().unwrap_or(Path::new(".")).to_path_buf());
        tokio::fs::create_dir_all(&dst).await?;
        let archive_size = tokio::fs::metadata(&src)
            .await
            .map_err(|e| AppError::Io(format!("无法读取压缩包 ({}): {e}", src.display())))?
            .len();

        self.update_job(job_id, |j| {
            j.dst_dir = dst.to_string_lossy().into_owned();
            j.bytes_total = archive_size;
        });

        let stage_dir = dst.join(staging_dir_name(job_id));
        tokio::fs::create_dir_all(&stage_dir).await?;

        let unpack_res: AppResult<u64> = match format {
            ArchiveFormat::Zip => {
                let mgr = self.clone();
                let jid = job_id.to_string();
                let cancel_tok = cancel.clone();
                let stage = stage_dir.clone();
                let src_path = src.clone();
                tokio::task::spawn_blocking(move || -> AppResult<u64> {
                    extract_local_zip(&src_path, &stage, &cancel_tok, &mgr, &jid)
                })
                .await
                .map_err(|e| AppError::Internal(format!("解压线程异常: {e}")))?
            }
            ArchiveFormat::Tar | ArchiveFormat::TarGz => {
                let mgr = self.clone();
                let jid = job_id.to_string();
                let cancel_tok = cancel.clone();
                let is_gz = format == ArchiveFormat::TarGz;
                let stage = stage_dir.clone();
                let src_path = src.clone();
                tokio::task::spawn_blocking(move || -> AppResult<u64> {
                    let file = std::fs::File::open(&src_path)?;
                    let mut speed = SpeedTracker::new();
                    let progress_reader = ProgressReader::new(file, cancel_tok.clone(), |done| {
                        let bps = speed.sample(done);
                        mgr.emit_progress(&jid, done, bps);
                    });
                    if is_gz {
                        let gz = GzDecoder::new(progress_reader);
                        unpack_tar_safely(gz, &stage, &cancel_tok)?;
                    } else {
                        unpack_tar_safely(progress_reader, &stage, &cancel_tok)?;
                    }
                    Ok(archive_size)
                })
                .await
                .map_err(|e| AppError::Internal(format!("解压线程异常: {e}")))?
            }
            ArchiveFormat::TarXz | ArchiveFormat::TarBz2 => {
                let mut child = tokio::process::Command::new("tar")
                    .args([
                        format.tar_extract_flag(),
                        &src.to_string_lossy(),
                        "-C",
                        &stage_dir.to_string_lossy(),
                    ])
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| AppError::Io(format!("启动本机 tar 失败: {e}")))?;

                let status_res = tokio::select! {
                    _ = cancel.cancelled() => {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        Err(AppError::Cancelled("解压已取消".into()))
                    }
                    res = child.wait() => res.map_err(AppError::from),
                };
                match status_res {
                    Ok(status) if status.success() => Ok(archive_size),
                    Ok(_) => Err(AppError::Io("本机解压命令返回失败状态".into())),
                    Err(e) => Err(e),
                }
            }
        };

        if cancel.is_cancelled() {
            let cleanup = spawn_local_stage_cleanup(stage_dir);
            let _ = tokio::time::timeout(LOCAL_CLEANUP_WAIT, cleanup).await;
            return Err(AppError::Cancelled("解压已取消".into()));
        }

        let done = match unpack_res {
            Ok(bytes) => bytes,
            Err(err) => {
                let cleanup = spawn_local_stage_cleanup(stage_dir);
                let _ = tokio::time::timeout(LOCAL_CLEANUP_WAIT, cleanup).await;
                return Err(err);
            }
        };

        let stage_for_merge = stage_dir.clone();
        let dst_for_merge = dst.clone();
        let merge_res = tokio::task::spawn_blocking(move || -> io::Result<()> {
            let res = merge_staged_dir_local(&stage_for_merge, &dst_for_merge);
            let _ = std::fs::remove_dir_all(&stage_for_merge);
            res
        })
        .await
        .map_err(|e| AppError::Internal(format!("合并解压目录异常: {e}")))?;

        if let Err(err) = merge_res {
            let cleanup = spawn_local_stage_cleanup(stage_dir);
            let _ = tokio::time::timeout(LOCAL_CLEANUP_WAIT, cleanup).await;
            return Err(AppError::Io(format!("移入解压结果失败: {err}")));
        }

        Ok(done)
    }

    async fn extract_remote(
        &self,
        job_id: &str,
        conn: &Arc<SshConnection>,
        archive_path: &str,
        target_dir: Option<&str>,
        format: ArchiveFormat,
        cancel: &CancellationToken,
    ) -> AppResult<u64> {
        let sftp = conn.sftp().await?;
        let resolved_src = resolve_remote(&sftp, archive_path).await?;
        let resolved_dst = match target_dir {
            Some(d) => resolve_remote(&sftp, d).await?,
            None => Path::new(&resolved_src)
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| "/tmp".into()),
        };
        let stage_dir = remote_stage_dir(&resolved_dst, job_id);

        let archive_size = sftp
            .metadata(&resolved_src)
            .await
            .ok()
            .and_then(|m| m.size)
            .unwrap_or(0);

        self.update_job(job_id, |j| {
            j.dst_dir = resolved_dst.clone();
            j.bytes_total = archive_size;
        });

        let has_python3 = remote_has_cmd(conn, "python3").await;
        let inner_cmd = if has_python3 {
            match format {
                ArchiveFormat::Zip => format!(
                    "python3 -u -c {} {} {} {}",
                    shell_quote(REMOTE_EXTRACT_ZIP_PY),
                    shell_quote(&resolved_src),
                    shell_quote(&resolved_dst),
                    shell_quote(&stage_dir),
                ),
                ArchiveFormat::Tar
                | ArchiveFormat::TarGz
                | ArchiveFormat::TarXz
                | ArchiveFormat::TarBz2 => format!(
                    "python3 -u -c {} {} {} {} {}",
                    shell_quote(REMOTE_EXTRACT_TAR_PY),
                    shell_quote(&resolved_src),
                    shell_quote(&resolved_dst),
                    shell_quote(&stage_dir),
                    shell_quote(format.tar_extract_flag()),
                ),
            }
        } else {
            build_remote_shell_extract_cmd(format, &resolved_src, &resolved_dst, &stage_dir)
        };

        let cmd = wrap_low_priority_cmd(&inner_cmd);
        let mut channel = conn.open_exec_channel(&cmd).await?;
        let mut stdout_buf = String::new();
        let mut stderr = Vec::new();
        let mut exit_code = 0i32;
        let mut last_done = 0u64;
        let mut remote_pid: Option<u32> = None;
        let mut saw_exit_status = false;
        let mut speed = SpeedTracker::new();

        loop {
            let msg = if saw_exit_status {
                tokio::select! {
                    _ = cancel.cancelled() => {
                        let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, channel.close()).await;
                        let cleanup = spawn_remote_extract_cleanup(
                            Arc::clone(conn),
                            remote_pid,
                            stage_dir.clone(),
                        );
                        let _ = tokio::time::timeout(REMOTE_CLEANUP_WAIT, cleanup).await;
                        return Err(AppError::Cancelled("解压已取消".into()));
                    }
                    _ = conn.wait_closed() => {
                        return Err(AppError::Offline("SSH 连接已断开".into()));
                    }
                    _ = tokio::time::sleep(Duration::from_millis(500)) => break,
                    m = channel.wait() => m,
                }
            } else {
                tokio::select! {
                    _ = cancel.cancelled() => {
                        let _ = tokio::time::timeout(CANCEL_CLEANUP_TIMEOUT, channel.close()).await;
                        let cleanup = spawn_remote_extract_cleanup(
                            Arc::clone(conn),
                            remote_pid,
                            stage_dir.clone(),
                        );
                        let _ = tokio::time::timeout(REMOTE_CLEANUP_WAIT, cleanup).await;
                        return Err(AppError::Cancelled("解压已取消".into()));
                    }
                    _ = conn.wait_closed() => {
                        return Err(AppError::Offline("SSH 连接已断开".into()));
                    }
                    m = channel.wait() => m,
                }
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
                        match parse_extract_progress_line(&line) {
                            Some(ExtractProgressMsg::Pid(pid)) => {
                                remote_pid = Some(pid);
                            }
                            Some(ExtractProgressMsg::Total(total)) if has_python3 => {
                                if total > 0 {
                                    self.update_job(job_id, |j| j.bytes_total = total);
                                }
                            }
                            Some(ExtractProgressMsg::Progress(bytes)) if has_python3 => {
                                last_done = bytes;
                                self.emit_progress(job_id, bytes, speed.sample(bytes));
                            }
                            Some(ExtractProgressMsg::Done(bytes)) if has_python3 => {
                                last_done = bytes;
                                self.emit_progress(job_id, bytes, speed.sample(bytes));
                            }
                            _ => {}
                        }
                    }
                }
                ChannelMsg::ExtendedData { data, ext: 1 } => {
                    if stderr.len() < 8192 {
                        stderr.extend_from_slice(&data);
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    exit_code = exit_status as i32;
                    saw_exit_status = true;
                }
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        let _ = channel.close().await;

        if cancel.is_cancelled() {
            let cleanup =
                spawn_remote_extract_cleanup(Arc::clone(conn), remote_pid, stage_dir.clone());
            let _ = tokio::time::timeout(REMOTE_CLEANUP_WAIT, cleanup).await;
            return Err(AppError::Cancelled("解压已取消".into()));
        }

        if exit_code != 0 {
            let cleanup = spawn_remote_extract_cleanup(Arc::clone(conn), None, stage_dir);
            let _ = tokio::time::timeout(REMOTE_CLEANUP_WAIT, cleanup).await;
            let msg = String::from_utf8_lossy(&stderr).trim().to_string();
            return Err(AppError::Io(if msg.is_empty() {
                format!("远端解压失败 (exit {exit_code})")
            } else {
                format!("远端解压失败: {msg}")
            }));
        }

        Ok(if last_done > 0 { last_done } else { archive_size })
    }
}

fn extract_local_zip(
    src: &Path,
    dst: &Path,
    cancel: &CancellationToken,
    mgr: &TransferManager,
    job_id: &str,
) -> AppResult<u64> {
    let file = std::fs::File::open(src)?;
    let archive_size = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| AppError::Io(format!("打开 zip 压缩包失败: {e}")))?;

    let mut total_uncompressed = 0u64;
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            if !entry.is_dir() {
                total_uncompressed = total_uncompressed.saturating_add(entry.size());
            }
        }
    }
    let total_target = if total_uncompressed > 0 {
        total_uncompressed
    } else {
        archive_size
    };
    mgr.update_job(job_id, |j| j.bytes_total = total_target);

    let mut copy_buf = vec![0u8; 128 * 1024];
    let mut last_parent: Option<PathBuf> = None;
    let mut done = 0u64;
    let mut speed = SpeedTracker::new();
    let mut last_emit = Instant::now();

    for i in 0..archive.len() {
        if cancel.is_cancelled() {
            return Err(AppError::Cancelled("解压已取消".into()));
        }
        let mut entry = archive
            .by_index(i)
            .map_err(|e| AppError::Io(format!("读取 zip 条目失败: {e}")))?;
        let raw_name = entry.name().replace('\\', "/");
        let Some(clean_rel) = sanitize_tar_rel_path(Path::new(&raw_name)) else {
            continue;
        };
        let out_path = dst.join(&clean_rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path)?;
            last_parent = Some(out_path);
            continue;
        }
        if let Some(parent) = out_path.parent() {
            if last_parent.as_deref() != Some(parent) {
                std::fs::create_dir_all(parent)?;
                last_parent = Some(parent.to_path_buf());
            }
        }
        let mut out_file = std::fs::File::create(&out_path)?;
        loop {
            if cancel.is_cancelled() {
                return Err(AppError::Cancelled("解压已取消".into()));
            }
            let n = entry.read(&mut copy_buf)?;
            if n == 0 {
                break;
            }
            out_file.write_all(&copy_buf[..n])?;
            done += n as u64;
            if last_emit.elapsed() >= Duration::from_millis(120) {
                mgr.emit_progress(job_id, done, speed.sample(done));
                last_emit = Instant::now();
            }
        }
        if let Some(mode) = entry.unix_mode() {
            apply_local_mode(&out_path, mode);
        }
    }
    Ok(done)
}
