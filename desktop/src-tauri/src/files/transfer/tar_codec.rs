use super::local_ops::apply_local_mode;
use super::model::TAR_CHUNK_SIZE;
use crate::error::{AppError, AppResult};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::mpsc as tokio_mpsc;
use tokio_util::sync::CancellationToken;

pub(super) struct TarStreamChunk {
    pub(super) data: Vec<u8>,
    pub(super) raw_bytes_so_far: u64,
}

pub(super) struct AsyncBridgeWriter {
    tx: tokio_mpsc::Sender<TarStreamChunk>,
    buf: Vec<u8>,
    raw_bytes: Arc<AtomicU64>,
    cancel: CancellationToken,
}

impl AsyncBridgeWriter {
    pub(super) fn new(
        tx: tokio_mpsc::Sender<TarStreamChunk>,
        raw_bytes: Arc<AtomicU64>,
        cancel: CancellationToken,
    ) -> Self {
        Self {
            tx,
            buf: Vec::with_capacity(TAR_CHUNK_SIZE),
            raw_bytes,
            cancel,
        }
    }

    fn flush_buf(&mut self) -> io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        if self.cancel.is_cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "传输已取消"));
        }
        let data = std::mem::replace(&mut self.buf, Vec::with_capacity(TAR_CHUNK_SIZE));
        let raw_bytes_so_far = self.raw_bytes.load(Ordering::Relaxed);
        self.tx
            .blocking_send(TarStreamChunk {
                data,
                raw_bytes_so_far,
            })
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "远端流已关闭"))
    }
}

impl Write for AsyncBridgeWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.cancel.is_cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "传输已取消"));
        }
        self.buf.extend_from_slice(data);
        if self.buf.len() >= TAR_CHUNK_SIZE {
            self.flush_buf()?;
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.flush_buf()
    }
}

pub(super) struct SyncChannelReader {
    rx: tokio_mpsc::Receiver<Vec<u8>>,
    cur: Vec<u8>,
    pos: usize,
    cancel: CancellationToken,
}

impl SyncChannelReader {
    pub(super) fn new(rx: tokio_mpsc::Receiver<Vec<u8>>, cancel: CancellationToken) -> Self {
        Self {
            rx,
            cur: Vec::new(),
            pos: 0,
            cancel,
        }
    }
}

impl Read for SyncChannelReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.cancel.is_cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "传输已取消"));
        }
        while self.pos >= self.cur.len() {
            match self.rx.blocking_recv() {
                Some(chunk) => {
                    self.cur = chunk;
                    self.pos = 0;
                }
                None => return Ok(0),
            }
        }
        let avail = self.cur.len() - self.pos;
        let take = avail.min(out.len());
        out[..take].copy_from_slice(&self.cur[self.pos..self.pos + take]);
        self.pos += take;
        Ok(take)
    }
}

struct CountingReader<R: Read> {
    inner: R,
    counter: Arc<AtomicU64>,
    cancel: CancellationToken,
}

impl<R: Read> Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.cancel.is_cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "传输已取消"));
        }
        let n = self.inner.read(buf)?;
        self.counter.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

pub(super) fn append_local_to_tar<W: Write>(
    builder: &mut tar::Builder<W>,
    src_root: &Path,
    raw_bytes: &Arc<AtomicU64>,
    cancel: &CancellationToken,
) -> AppResult<()> {
    let root_name = src_root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| AppError::InvalidInput("无效的本地源路径".into()))?;

    let mut stack = vec![(src_root.to_path_buf(), root_name)];
    while let Some((cur, rel_posix)) = stack.pop() {
        if cancel.is_cancelled() {
            return Err(AppError::Cancelled("传输已取消".into()));
        }
        let meta = std::fs::symlink_metadata(&cur)?;
        if meta.is_dir() {
            builder
                .append_dir(&rel_posix, &cur)
                .map_err(|e| AppError::Io(format!("打包目录失败 ({rel_posix}): {e}")))?;
            let mut entries: Vec<_> = std::fs::read_dir(&cur)?.flatten().collect();
            entries.sort_by_key(|e| e.file_name());
            for entry in entries.into_iter().rev() {
                let child_name = entry.file_name().to_string_lossy().into_owned();
                stack.push((entry.path(), format!("{rel_posix}/{child_name}")));
            }
        } else if meta.is_file() {
            let file = std::fs::File::open(&cur)?;
            let mut header = tar::Header::new_gnu();
            header.set_metadata(&meta);
            header.set_size(meta.len());
            #[cfg(not(unix))]
            header.set_mode(0o644);
            header.set_cksum();
            let mut counting = CountingReader {
                inner: file,
                counter: Arc::clone(raw_bytes),
                cancel: cancel.clone(),
            };
            builder
                .append_data(&mut header, &rel_posix, &mut counting)
                .map_err(|e| AppError::Io(format!("打包文件失败 ({rel_posix}): {e}")))?;
        } else if meta.file_type().is_symlink() {
            if let Ok(link_target) = std::fs::read_link(&cur) {
                let mut header = tar::Header::new_gnu();
                header.set_entry_type(tar::EntryType::Symlink);
                header.set_size(0);
                header.set_mode(0o777);
                let _ = builder.append_link(&mut header, &rel_posix, link_target);
            }
        }
    }
    Ok(())
}

pub(super) fn sanitize_tar_rel_path(path: &Path) -> Option<PathBuf> {
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if clean.as_os_str().is_empty() {
        None
    } else {
        Some(clean)
    }
}

pub(super) fn unpack_tar_safely<R: Read>(
    reader: R,
    stage_dir: &Path,
    cancel: &CancellationToken,
) -> AppResult<()> {
    let mut archive = tar::Archive::new(reader);
    let entries = archive
        .entries()
        .map_err(|e| AppError::Io(format!("解析 tar 流失败: {e}")))?;

    // Reuse one 128 KB copy buffer and cache the last created parent directory so unpacking
    // 100k+ small files avoids 100k heap allocations and redundant `create_dir_all` syscalls.
    let mut copy_buf = vec![0u8; 128 * 1024];
    let mut last_parent: Option<PathBuf> = None;

    for entry_res in entries {
        if cancel.is_cancelled() {
            return Err(AppError::Cancelled("传输已取消".into()));
        }
        let mut entry = entry_res.map_err(|e| AppError::Io(format!("读取 tar 条目失败: {e}")))?;
        let raw_path = entry
            .path()
            .map_err(|e| AppError::Io(format!("解析 tar 路径失败: {e}")))?;
        let Some(clean_rel) = sanitize_tar_rel_path(&raw_path) else {
            continue;
        };
        let dst = stage_dir.join(&clean_rel);
        let etype = entry.header().entry_type();
        let mode = entry.header().mode().unwrap_or(0o644);

        if etype.is_dir() {
            std::fs::create_dir_all(&dst)?;
            apply_local_mode(&dst, mode);
            last_parent = Some(dst);
        } else if etype.is_file() {
            if let Some(parent) = dst.parent() {
                if last_parent.as_deref() != Some(parent) {
                    std::fs::create_dir_all(parent)?;
                    last_parent = Some(parent.to_path_buf());
                }
            }
            let mut file = std::fs::File::create(&dst)?;
            loop {
                let n = entry.read(&mut copy_buf)?;
                if n == 0 {
                    break;
                }
                file.write_all(&copy_buf[..n])?;
            }
            apply_local_mode(&dst, mode);
        } else if etype.is_symlink() {
            #[cfg(unix)]
            if let Ok(Some(link)) = entry.link_name() {
                if let Some(parent) = dst.parent() {
                    if last_parent.as_deref() != Some(parent) {
                        let _ = std::fs::create_dir_all(parent);
                        last_parent = Some(parent.to_path_buf());
                    }
                }
                let _ = std::fs::remove_file(&dst);
                let _ = std::os::unix::fs::symlink(link, &dst);
            }
        }
    }
    Ok(())
}
