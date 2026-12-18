use crate::error::{AppError, AppResult};
use crate::files::sudo_read::{
    clean_permission_msg, list_remote_dir_sudo, read_remote_text_sudo,
};
use crate::runtime::{DeviceRuntimeManager, DeviceTransport};
use crate::ssh::{shell_quote, SshConnection};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_EDITOR_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FileEndpoint {
    Local,
    Device { device_id: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub mtime: i64,
    pub mode: u32,
    pub editable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
    pub resolved_path: String,
    pub entries: Vec<FileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFileContent {
    pub path: String,
    pub content: String,
    pub size: u64,
    pub mtime: i64,
}

#[derive(Clone)]
pub struct FileService {
    pub(super) runtime: DeviceRuntimeManager,
}

impl FileService {
    pub fn new(runtime: DeviceRuntimeManager) -> Self {
        Self { runtime }
    }

    pub async fn list_dir(&self, endpoint: &FileEndpoint, path: &str) -> AppResult<DirListing> {
        match endpoint {
            FileEndpoint::Local => list_local_dir(path),
            FileEndpoint::Device { device_id } => {
                let (transport, epoch) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(20))
                    .await?;
                match transport {
                    DeviceTransport::Local => list_local_dir(path),
                    DeviceTransport::Ssh(conn) => {
                        let device_pw = self.runtime.device_password(device_id);
                        match list_remote_dir(&conn, path, device_pw.as_deref()).await {
                            Ok(res) => {
                                self.runtime.mark_synced(device_id, epoch);
                                Ok(res)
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
                    DeviceTransport::Mock { .. } => Ok(DirListing {
                        resolved_path: path.to_string(),
                        entries: Vec::new(),
                    }),
                }
            }
        }
    }

    pub async fn read_text(&self, endpoint: &FileEndpoint, path: &str) -> AppResult<TextFileContent> {
        match endpoint {
            FileEndpoint::Local => read_local_text(path),
            FileEndpoint::Device { device_id } => {
                let (transport, epoch) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(20))
                    .await?;
                match transport {
                    DeviceTransport::Local => read_local_text(path),
                    DeviceTransport::Ssh(conn) => {
                        let device_pw = self.runtime.device_password(device_id);
                        match read_remote_text(&conn, path, device_pw.as_deref()).await {
                            Ok(res) => {
                                self.runtime.mark_synced(device_id, epoch);
                                Ok(res)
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
                    DeviceTransport::Mock { .. } => Ok(TextFileContent {
                        path: path.to_string(),
                        content: String::new(),
                        size: 0,
                        mtime: 0,
                    }),
                }
            }
        }
    }

    /// Atomic file save: writes temporary sibling file + rename, or elevates via stdin `sudo -S tee`
    /// without ever placing password into argv or shell history.
    pub async fn save_text(
        &self,
        endpoint: &FileEndpoint,
        path: &str,
        content: &str,
        use_sudo: bool,
        sudo_password: Option<&str>,
    ) -> AppResult<TextFileContent> {
        match endpoint {
            FileEndpoint::Local => save_local_text(path, content),
            FileEndpoint::Device { device_id } => {
                let (transport, epoch) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(20))
                    .await?;
                match transport {
                    DeviceTransport::Local => save_local_text(path, content),
                    DeviceTransport::Ssh(conn) => {
                        let res = if use_sudo {
                            let fallback_pw = if sudo_password.is_none() {
                                self.runtime.device_password(device_id)
                            } else {
                                None
                            };
                            let effective_pw = sudo_password.or(fallback_pw.as_deref());
                            save_remote_text_sudo(&conn, path, content, effective_pw).await
                        } else {
                            save_remote_text_atomic(&conn, path, content).await
                        };
                        match res {
                            Ok(saved) => {
                                self.runtime.mark_synced(device_id, epoch);
                                Ok(saved)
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
                    DeviceTransport::Mock { .. } => Ok(TextFileContent {
                        path: path.to_string(),
                        content: content.to_string(),
                        size: content.len() as u64,
                        mtime: 0,
                    }),
                }
            }
        }
    }

    pub async fn create_file(&self, endpoint: &FileEndpoint, path: &str) -> AppResult<()> {
        let trimmed = path.trim();
        if trimmed.is_empty() || trimmed.ends_with('/') || trimmed.ends_with('\\') {
            return Err(AppError::InvalidInput("请输入有效的文件名".into()));
        }
        match endpoint {
            FileEndpoint::Local => create_local_file(&resolve_local(trimmed)),
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => create_local_file(&resolve_local(trimmed)),
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let resolved = resolve_remote(&sftp, trimmed).await?;
                        if sftp.symlink_metadata(&resolved).await.is_ok() {
                            return Err(AppError::InvalidInput("目标文件已存在".into()));
                        }
                        match sftp.create(&resolved).await {
                            Ok(_file) => Ok(()),
                            Err(e) => {
                                let msg = e.to_string();
                                if is_permission_error(&msg) {
                                    let pw = self.runtime.device_password(device_id);
                                    exec_remote_sudo_cmd(
                                        &conn,
                                        pw.as_deref(),
                                        &["touch", "--", &resolved],
                                        "创建远端文件",
                                        Duration::from_secs(15),
                                    )
                                    .await
                                } else {
                                    Err(AppError::Io(format!("创建远端文件失败: {msg}")))
                                }
                            }
                        }
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(()),
                }
            }
        }
    }

    pub async fn duplicate_path(&self, endpoint: &FileEndpoint, path: &str) -> AppResult<String> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput("路径不能为空".into()));
        }
        match endpoint {
            FileEndpoint::Local => duplicate_local_path(&resolve_local(trimmed)),
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => duplicate_local_path(&resolve_local(trimmed)),
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let resolved = resolve_remote(&sftp, trimmed).await?;
                        let norm = resolved.trim_end_matches('/');
                        if norm.is_empty() {
                            return Err(AppError::InvalidInput("无法复制根目录".into()));
                        }
                        let meta = sftp
                            .symlink_metadata(norm)
                            .await
                            .map_err(|e| AppError::Io(format!("无法访问源文件: {e}")))?;
                        let (parent, name) = match norm.rsplit_once('/') {
                            Some(("", n)) => ("/", n),
                            Some((p, n)) => (p, n),
                            None => (".", norm),
                        };
                        let mut dst = None;
                        for attempt in 1..=99 {
                            let cand_name = build_duplicate_name(name, meta.is_dir(), attempt);
                            let cand_path = if parent == "/" {
                                format!("/{cand_name}")
                            } else {
                                format!("{parent}/{cand_name}")
                            };
                            if sftp.symlink_metadata(&cand_path).await.is_err() {
                                dst = Some(cand_path);
                                break;
                            }
                        }
                        let dst_path = dst
                            .ok_or_else(|| AppError::Io("同类副本数量过多，请先手动整理".into()))?;
                        let cmd = format!(
                            "cp -a -- {} {}",
                            shell_quote(norm),
                            shell_quote(&dst_path)
                        );
                        let out = conn.exec(&cmd, Duration::from_secs(60)).await?;
                        if out.exit_code != 0 {
                            let err_msg = out.stderr.trim();
                            if is_permission_error(err_msg) {
                                let pw = self.runtime.device_password(device_id);
                                exec_remote_sudo_cmd(
                                    &conn,
                                    pw.as_deref(),
                                    &["cp", "-a", "--", norm, &dst_path],
                                    "创建副本",
                                    Duration::from_secs(60),
                                )
                                .await?;
                            } else {
                                return Err(AppError::Io(format!("创建副本失败: {err_msg}")));
                            }
                        }
                        Ok(dst_path)
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(format!("{trimmed}.copy")),
                }
            }
        }
    }

    pub async fn mkdir(&self, endpoint: &FileEndpoint, path: &str) -> AppResult<()> {
        match endpoint {
            FileEndpoint::Local => {
                std::fs::create_dir_all(resolve_local(path))?;
                Ok(())
            }
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => {
                        std::fs::create_dir_all(resolve_local(path))?;
                        Ok(())
                    }
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let resolved = resolve_remote(&sftp, path).await?;
                        match sftp.create_dir(&resolved).await {
                            Ok(()) => Ok(()),
                            Err(e) => {
                                let msg = e.to_string();
                                if is_permission_error(&msg) {
                                    let pw = self.runtime.device_password(device_id);
                                    exec_remote_sudo_cmd(
                                        &conn,
                                        pw.as_deref(),
                                        &["mkdir", "-p", "--", &resolved],
                                        "创建远端目录",
                                        Duration::from_secs(15),
                                    )
                                    .await
                                } else {
                                    Err(AppError::Io(format!("创建远端目录失败: {msg}")))
                                }
                            }
                        }
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(()),
                }
            }
        }
    }

    pub async fn rename(&self, endpoint: &FileEndpoint, old_path: &str, new_path: &str) -> AppResult<()> {
        match endpoint {
            FileEndpoint::Local => {
                std::fs::rename(resolve_local(old_path), resolve_local(new_path))?;
                Ok(())
            }
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => {
                        std::fs::rename(resolve_local(old_path), resolve_local(new_path))?;
                        Ok(())
                    }
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let src = resolve_remote(&sftp, old_path).await?;
                        let dst = resolve_remote(&sftp, new_path).await?;
                        match sftp.rename(&src, &dst).await {
                            Ok(()) => Ok(()),
                            Err(e) => {
                                let msg = e.to_string();
                                if is_permission_error(&msg) {
                                    let pw = self.runtime.device_password(device_id);
                                    exec_remote_sudo_cmd(
                                        &conn,
                                        pw.as_deref(),
                                        &["mv", "--", &src, &dst],
                                        "重命名",
                                        Duration::from_secs(15),
                                    )
                                    .await
                                } else {
                                    Err(AppError::Io(format!("重命名失败: {msg}")))
                                }
                            }
                        }
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(()),
                }
            }
        }
    }

    pub async fn delete_paths(&self, endpoint: &FileEndpoint, paths: &[String]) -> AppResult<usize> {
        let mut deleted = 0usize;
        match endpoint {
            FileEndpoint::Local => {
                for raw in paths {
                    let p = resolve_local(raw);
                    if p.is_dir() {
                        std::fs::remove_dir_all(&p)?;
                    } else if p.exists() {
                        std::fs::remove_file(&p)?;
                    }
                    deleted += 1;
                }
            }
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => {
                        for raw in paths {
                            let p = resolve_local(raw);
                            if p.is_dir() {
                                std::fs::remove_dir_all(&p)?;
                            } else if p.exists() {
                                std::fs::remove_file(&p)?;
                            }
                            deleted += 1;
                        }
                    }
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let device_pw = self.runtime.device_password(device_id);
                        for raw in paths {
                            let resolved = resolve_remote(&sftp, raw).await?;
                            // Guard against catastrophic root / relative-dot deletion
                            if is_dangerous_delete_path(&resolved) {
                                return Err(AppError::InvalidInput("拒绝删除根目录或危险路径".into()));
                            }
                            match sftp.symlink_metadata(&resolved).await {
                                Ok(m) => {
                                    if m.is_dir() {
                                        let cmd = format!("rm -rf -- {}", shell_quote(&resolved));
                                        let out = conn.exec(&cmd, Duration::from_secs(30)).await?;
                                        if out.exit_code != 0 {
                                            let err_msg = out.stderr.trim();
                                            if is_permission_error(err_msg) {
                                                exec_remote_sudo_cmd(
                                                    &conn,
                                                    device_pw.as_deref(),
                                                    &["rm", "-rf", "--", &resolved],
                                                    "删除目录",
                                                    Duration::from_secs(30),
                                                )
                                                .await?;
                                            } else {
                                                return Err(AppError::Io(format!(
                                                    "删除目录失败: {err_msg}"
                                                )));
                                            }
                                        }
                                    } else if let Err(e) = sftp.remove_file(&resolved).await {
                                        let msg = e.to_string();
                                        if is_permission_error(&msg) {
                                            exec_remote_sudo_cmd(
                                                &conn,
                                                device_pw.as_deref(),
                                                &["rm", "-f", "--", &resolved],
                                                "删除文件",
                                                Duration::from_secs(30),
                                            )
                                            .await?;
                                        } else {
                                            return Err(AppError::Io(format!("删除文件失败: {msg}")));
                                        }
                                    }
                                    deleted += 1;
                                }
                                Err(e) => {
                                    let msg = e.to_string();
                                    if is_not_found_error(&msg) {
                                        continue;
                                    }
                                    if is_permission_error(&msg) {
                                        exec_remote_sudo_cmd(
                                            &conn,
                                            device_pw.as_deref(),
                                            &["rm", "-rf", "--", &resolved],
                                            "删除路径",
                                            Duration::from_secs(30),
                                        )
                                        .await?;
                                        deleted += 1;
                                    } else {
                                        return Err(AppError::Io(format!(
                                            "无法访问待删除路径 {resolved}: {msg}"
                                        )));
                                    }
                                }
                            }
                        }
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => {}
                }
            }
        }
        Ok(deleted)
    }

    #[allow(dead_code)]
    pub async fn extract_archive(
        &self,
        endpoint: &FileEndpoint,
        archive_path: &str,
        target_dir: Option<&str>,
    ) -> AppResult<String> {
        let lower = archive_path.to_ascii_lowercase();
        let is_zip = lower.ends_with(".zip");
        let is_tar = lower.ends_with(".tar.gz")
            || lower.ends_with(".tgz")
            || lower.ends_with(".tar")
            || lower.ends_with(".tar.xz")
            || lower.ends_with(".tar.bz2");
        if !is_zip && !is_tar {
            return Err(AppError::InvalidInput(
                "仅支持解压 .zip / .tar / .tar.gz / .tgz / .tar.xz / .tar.bz2".into(),
            ));
        }

        match endpoint {
            FileEndpoint::Local => {
                let src = resolve_local(archive_path);
                let dst = target_dir
                    .map(resolve_local)
                    .unwrap_or_else(|| src.parent().unwrap_or(Path::new(".")).to_path_buf());
                std::fs::create_dir_all(&dst)?;
                let status = if is_zip {
                    std::process::Command::new("unzip")
                        .args(["-o", &src.to_string_lossy(), "-d", &dst.to_string_lossy()])
                        .status()?
                } else {
                    std::process::Command::new("tar")
                        .args(["-xf", &src.to_string_lossy(), "-C", &dst.to_string_lossy()])
                        .status()?
                };
                if !status.success() {
                    return Err(AppError::Io("本机解压命令返回失败状态".into()));
                }
                Ok(dst.to_string_lossy().into_owned())
            }
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                let DeviceTransport::Ssh(conn) = transport else {
                    return Err(AppError::InvalidInput("仅支持在远端 SSH 设备上解压".into()));
                };
                let sftp = conn.sftp().await?;
                let resolved_src = resolve_remote(&sftp, archive_path).await?;
                let resolved_dst = match target_dir {
                    Some(d) => resolve_remote(&sftp, d).await?,
                    None => Path::new(&resolved_src)
                        .parent()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "/tmp".into()),
                };

                let cmd = if is_zip {
                    format!(
                        "mkdir -p {} && unzip -o {} -d {}",
                        shell_quote(&resolved_dst),
                        shell_quote(&resolved_src),
                        shell_quote(&resolved_dst)
                    )
                } else {
                    format!(
                        "mkdir -p {} && tar -xf {} -C {}",
                        shell_quote(&resolved_dst),
                        shell_quote(&resolved_src),
                        shell_quote(&resolved_dst)
                    )
                };
                let out = conn.exec(&cmd, Duration::from_secs(120)).await?;
                if out.exit_code != 0 {
                    return Err(AppError::Io(format!("远端解压失败: {}", out.stderr.trim())));
                }
                Ok(resolved_dst)
            }
        }
    }
}

pub fn resolve_local(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

pub async fn resolve_remote(sftp: &SftpSession, raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "~" || trimmed.starts_with("~/") {
        let home = sftp
            .canonicalize(".")
            .await
            .map_err(|e| AppError::Io(format!("无法解析远端主目录: {e}")))?;
        if trimmed.is_empty() || trimmed == "~" {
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

pub fn is_probably_editable(name: &str, size: u64) -> bool {
    if size > MAX_EDITOR_BYTES {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    let binary_exts = [
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif", ".tif", ".tiff", ".pgm",
        ".ppm", ".pbm", ".pdf", ".zip", ".gz", ".tar", ".tgz", ".tbz2", ".txz", ".tzst", ".xz",
        ".bz2", ".zst", ".7z", ".rar", ".jar", ".so", ".a", ".o", ".bin", ".exe", ".dll", ".dylib",
        ".deb", ".rpm", ".mp4", ".m4v", ".avi", ".mov", ".mkv", ".webm", ".mp3", ".wav", ".flac",
        ".ogg", ".opus", ".m4a", ".aac", ".pcm", ".db", ".sqlite", ".sqlite3", ".bag", ".mcap",
        ".pcd", ".ply", ".xyz", ".xyzi", ".pts", ".las", ".laz", ".stl", ".obj", ".glb", ".gltf", ".onnx", ".rknn", ".pt",
        ".pth", ".trt", ".engine", ".tflite", ".whl", ".pyc", ".class", ".wasm", ".ttf", ".otf",
        ".woff", ".woff2",
    ];
    !binary_exts.iter().any(|ext| lower.ends_with(ext))
}

fn list_local_dir(path: &str) -> AppResult<DirListing> {
    let resolved = resolve_local(path);
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(&resolved)?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_symlink = entry
            .file_type()
            .map(|ft| ft.is_symlink())
            .unwrap_or(false);
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let size = if meta.is_dir() { 0 } else { meta.len() };
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            meta.permissions().mode() & 0o7777
        };
        #[cfg(not(unix))]
        let mode = 0o644;

        entries.push(FileEntry {
            editable: !meta.is_dir() && is_probably_editable(&name, size),
            name,
            path: entry.path().to_string_lossy().into_owned(),
            is_dir: meta.is_dir(),
            is_symlink,
            size,
            mtime,
            mode,
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(DirListing {
        resolved_path: resolved.to_string_lossy().into_owned(),
        entries,
    })
}

async fn list_remote_dir(
    conn: &SshConnection,
    path: &str,
    device_pw: Option<&str>,
) -> AppResult<DirListing> {
    let sftp = conn.sftp().await?;
    let resolved = resolve_remote(&sftp, path).await?;
    let raw_entries = match sftp.read_dir(&resolved).await {
        Ok(entries) => entries,
        Err(e) => {
            let msg = e.to_string();
            if is_permission_error(&msg) {
                return list_remote_dir_sudo(conn, device_pw, &resolved).await;
            }
            return Err(AppError::Io(format!(
                "读取远端目录 {resolved} 失败: {}",
                clean_permission_msg(&msg)
            )));
        }
    };

    let mut entries = Vec::new();
    for entry in raw_entries {
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let meta = entry.metadata();
        let is_dir = meta.is_dir();
        let is_symlink = meta.is_symlink();
        let size = if is_dir { 0 } else { meta.size.unwrap_or(0) };
        let mtime = meta.mtime.map(i64::from).unwrap_or(0);
        let mode = meta.permissions.unwrap_or(0o644) & 0o7777;
        let full = if resolved == "/" {
            format!("/{name}")
        } else {
            format!("{}/{}", resolved.trim_end_matches('/'), name)
        };
        entries.push(FileEntry {
            editable: !is_dir && is_probably_editable(&name, size),
            name,
            path: full,
            is_dir,
            is_symlink,
            size,
            mtime,
            mode,
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(DirListing {
        resolved_path: resolved,
        entries,
    })
}

fn read_local_text(path: &str) -> AppResult<TextFileContent> {
    let resolved = resolve_local(path);
    let meta = std::fs::metadata(&resolved)?;
    if meta.len() > MAX_EDITOR_BYTES {
        return Err(AppError::InvalidInput("文件超过 4 MB，暂不支持直接在线编辑".into()));
    }
    let bytes = std::fs::read(&resolved)?;
    if bytes.iter().take(4096).any(|&b| b == 0) {
        return Err(AppError::InvalidInput("检测到二进制文件，无法以文本编辑".into()));
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| AppError::InvalidInput("文件不是有效的 UTF-8 文本".into()))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    Ok(TextFileContent {
        path: resolved.to_string_lossy().into_owned(),
        size: content.len() as u64,
        content,
        mtime,
    })
}

fn save_local_text(path: &str, content: &str) -> AppResult<TextFileContent> {
    let resolved = resolve_local(path);
    if let Some(parent) = resolved.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = resolved.with_extension(format!("tmp.{}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, content.as_bytes())?;
    std::fs::rename(&tmp, &resolved)?;
    let mtime = std::fs::metadata(&resolved)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    Ok(TextFileContent {
        path: resolved.to_string_lossy().into_owned(),
        size: content.len() as u64,
        content: content.to_string(),
        mtime,
    })
}

async fn read_remote_text(
    conn: &SshConnection,
    path: &str,
    device_pw: Option<&str>,
) -> AppResult<TextFileContent> {
    let sftp = conn.sftp().await?;
    let resolved = resolve_remote(&sftp, path).await?;
    let meta = match sftp.metadata(&resolved).await {
        Ok(m) => m,
        Err(e) => {
            let msg = e.to_string();
            if is_permission_error(&msg) {
                return read_remote_text_sudo(conn, device_pw, &resolved, MAX_EDITOR_BYTES).await;
            }
            return Err(AppError::Io(format!(
                "获取远端文件信息失败: {}",
                clean_permission_msg(&msg)
            )));
        }
    };
    let size = meta.size.unwrap_or(0);
    if size > MAX_EDITOR_BYTES {
        return Err(AppError::InvalidInput("文件超过 4 MB，暂不支持直接在线编辑".into()));
    }
    let mut file = match sftp.open_with_flags(&resolved, OpenFlags::READ).await {
        Ok(f) => f,
        Err(e) => {
            let msg = e.to_string();
            if is_permission_error(&msg) {
                return read_remote_text_sudo(conn, device_pw, &resolved, MAX_EDITOR_BYTES).await;
            }
            return Err(AppError::Io(format!(
                "打开远端文件失败: {}",
                clean_permission_msg(&msg)
            )));
        }
    };
    let mut bytes = Vec::with_capacity(size as usize);
    file.read_to_end(&mut bytes).await?;
    if bytes.iter().take(4096).any(|&b| b == 0) {
        return Err(AppError::InvalidInput("检测到二进制文件，无法以文本编辑".into()));
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| AppError::InvalidInput("文件不是有效的 UTF-8 文本".into()))?;
    Ok(TextFileContent {
        path: resolved,
        size: content.len() as u64,
        content,
        mtime: meta.mtime.map(i64::from).unwrap_or(0),
    })
}

async fn save_remote_text_atomic(
    conn: &SshConnection,
    path: &str,
    content: &str,
) -> AppResult<TextFileContent> {
    let sftp = conn.sftp().await?;
    let resolved = resolve_remote(&sftp, path).await?;
    let tmp = format!("{}.edge_tmp_{}", resolved, uuid::Uuid::new_v4().simple());

    let open_res = sftp
        .open_with_flags(
            &tmp,
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
        )
        .await;
    let mut file = match open_res {
        Ok(f) => f,
        Err(e) => {
            let msg = e.to_string();
            if msg.to_lowercase().contains("permission") {
                return Err(AppError::PermissionDenied(
                    "无权写入该路径，可勾选 sudo 提权保存".into(),
                ));
            }
            return Err(AppError::Io(format!("创建临时文件失败: {msg}")));
        }
    };

    file.write_all(content.as_bytes()).await?;
    file.flush().await?;
    file.shutdown().await?;

    // Atomic replace (if target exists on strict SFTP v3 servers, fallback via mv -f)
    if sftp.rename(&tmp, &resolved).await.is_err() {
        let cmd = format!("mv -f -- {} {}", shell_quote(&tmp), shell_quote(&resolved));
        let out = conn.exec(&cmd, Duration::from_secs(15)).await?;
        if out.exit_code != 0 {
            let _ = sftp.remove_file(&tmp).await;
            return Err(AppError::Io(format!(
                "原子替换文件失败: {}",
                out.stderr.trim()
            )));
        }
    }

    let meta = sftp.metadata(&resolved).await.ok();
    Ok(TextFileContent {
        path: resolved,
        size: content.len() as u64,
        content: content.to_string(),
        mtime: meta.and_then(|m| m.mtime).map(i64::from).unwrap_or(0),
    })
}

async fn save_remote_text_sudo(
    conn: &SshConnection,
    path: &str,
    content: &str,
    sudo_password: Option<&str>,
) -> AppResult<TextFileContent> {
    let sftp = conn.sftp().await?;
    let resolved = resolve_remote(&sftp, path).await?;
    let tmp = format!("/tmp/edge_sudo_{}", uuid::Uuid::new_v4().simple());

    // 1. Write content to /tmp via SFTP (safe, no shell escaping issues)
    {
        let mut f = sftp
            .open_with_flags(
                &tmp,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await
            .map_err(|e| AppError::Io(format!("写入临时缓冲失败: {e}")))?;
        f.write_all(content.as_bytes()).await?;
        f.flush().await?;
        f.shutdown().await?;
    }

    // 2. Move into destination with `sudo` reading password only on stdin
    let pw = sudo_password.filter(|p| !p.is_empty());
    let prefix = if pw.is_some() {
        "sudo -S -p ''"
    } else {
        "sudo -n"
    };
    let cmd = format!(
        "{prefix} sh -c 'cat \"$1\" > \"$2\" && rm -f \"$1\"' _ {} {}",
        shell_quote(&tmp),
        shell_quote(&resolved)
    );
    let stdin_line = pw.map(|p| format!("{p}\n"));
    let out = conn
        .exec_with_stdin(
            &cmd,
            stdin_line.as_deref().map(str::as_bytes),
            0,
            8192,
            Duration::from_secs(30),
        )
        .await;
    let out = match out {
        Ok(o) => o,
        Err(e) => {
            let _ = sftp.remove_file(&tmp).await;
            return Err(e);
        }
    };

    if out.exit_code != 0 {
        let _ = sftp.remove_file(&tmp).await;
        let err_text = out.stderr.trim();
        return Err(AppError::PermissionDenied(format!(
            "sudo 保存失败: {}",
            if err_text.is_empty() {
                format!("exit {}", out.exit_code)
            } else {
                err_text.to_string()
            }
        )));
    }

    Ok(TextFileContent {
        path: resolved,
        size: content.len() as u64,
        content: content.to_string(),
        mtime: chrono::Utc::now().timestamp(),
    })
}

pub(crate) fn is_permission_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("permission")
        || lower.contains("operation not permitted")
        || lower.contains("access denied")
        || lower.contains("access is denied")
        || lower.contains("eacces")
        || lower.contains("eperm")
}

fn create_local_file(path: &Path) -> AppResult<()> {
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
    {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            Err(AppError::InvalidInput("目标文件已存在".into()))
        }
        Err(e) => Err(AppError::Io(format!("创建本机文件失败: {e}"))),
    }
}

pub(crate) fn build_duplicate_name(name: &str, is_dir: bool, attempt: usize) -> String {
    let suffix = if attempt <= 1 {
        "copy".to_string()
    } else {
        format!("copy{attempt}")
    };
    if is_dir {
        return format!("{name}-{suffix}");
    }
    let lower = name.to_ascii_lowercase();
    for compound in [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"] {
        if lower.ends_with(compound) && name.len() > compound.len() {
            let split_at = name.len() - compound.len();
            let (stem, ext) = name.split_at(split_at);
            return format!("{stem}.{suffix}{ext}");
        }
    }
    if let Some((stem, ext)) = name.rsplit_once('.') {
        if !stem.is_empty() && !ext.is_empty() {
            return format!("{stem}.{suffix}.{ext}");
        }
    }
    format!("{name}.{suffix}")
}

pub(super) fn copy_local_entry(src: &Path, dst: &Path) -> AppResult<()> {
    let meta = std::fs::symlink_metadata(src)?;
    if meta.file_type().is_symlink() {
        let target = std::fs::read_link(src)?;
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target, dst)?;
            return Ok(());
        }
        #[cfg(windows)]
        {
            if target.is_dir() {
                std::os::windows::fs::symlink_dir(&target, dst)?;
            } else {
                std::os::windows::fs::symlink_file(&target, dst)?;
            }
            return Ok(());
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = target;
            std::fs::copy(src, dst)?;
            return Ok(());
        }
    }
    if meta.is_dir() {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_local_entry(&entry.path(), &dst.join(entry.file_name()))?;
        }
        return Ok(());
    }
    std::fs::copy(src, dst)?;
    Ok(())
}

fn duplicate_local_path(src: &Path) -> AppResult<String> {
    let meta = std::fs::symlink_metadata(src)
        .map_err(|e| AppError::Io(format!("无法访问本机源文件: {e}")))?;
    let parent = src
        .parent()
        .ok_or_else(|| AppError::InvalidInput("无法复制根目录".into()))?;
    let name = src
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| AppError::InvalidInput("无法解析源文件名".into()))?;
    let mut dst = None;
    for attempt in 1..=99 {
        let cand = parent.join(build_duplicate_name(name, meta.is_dir(), attempt));
        if std::fs::symlink_metadata(&cand).is_err() {
            dst = Some(cand);
            break;
        }
    }
    let dst_path = dst.ok_or_else(|| AppError::Io("同类副本数量过多，请先手动整理".into()))?;
    copy_local_entry(src, &dst_path)?;
    Ok(dst_path.to_string_lossy().into_owned())
}

fn is_not_found_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("no such file") || lower.contains("nosuchfile") || lower.contains("enoent")
}

fn is_dangerous_delete_path(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return true;
    }
    let normalized = trimmed.trim_end_matches('/');
    if normalized.is_empty() {
        return true;
    }
    normalized.ends_with("/.") || normalized.ends_with("/..")
}

fn build_sudo_shell_cmd(args: &[&str], has_password: bool) -> String {
    let prefix = if has_password {
        "sudo -S -p '' --"
    } else {
        "sudo -n --"
    };
    let quoted: Vec<String> = args.iter().map(|a| shell_quote(a)).collect();
    format!("{prefix} {}", quoted.join(" "))
}

pub(super) async fn exec_remote_sudo_cmd(
    conn: &SshConnection,
    device_pw: Option<&str>,
    args: &[&str],
    action_label: &str,
    timeout: Duration,
) -> AppResult<()> {
    let pw = device_pw.filter(|p| !p.is_empty());
    let cmd = build_sudo_shell_cmd(args, pw.is_some());
    let stdin_line = pw.map(|password| format!("{password}\n"));

    let out = conn
        .exec_with_stdin(
            &cmd,
            stdin_line.as_deref().map(str::as_bytes),
            0,
            8192,
            timeout,
        )
        .await
        .map_err(|e| match e {
            AppError::Timeout(_) => AppError::Timeout(format!("sudo 提权{action_label}超时")),
            other => other,
        })?;

    if out.exit_code != 0 {
        let err_text = out.stderr.trim().to_string();
        let err_lower = err_text.to_ascii_lowercase();
        if pw.is_none() && (err_lower.contains("password") || err_lower.contains("sudo")) {
            return Err(AppError::PermissionDenied(format!(
                "无权{action_label}，当前设备未保存密码（请填写设备密码或配置免密 sudo）"
            )));
        }
        return Err(AppError::PermissionDenied(format!(
            "sudo 提权{action_label}失败: {}",
            if err_text.is_empty() {
                format!("exit {}", out.exit_code)
            } else {
                err_text
            }
        )));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_endpoint_uses_camel_case_struct_variant_fields() {
        let ep: FileEndpoint =
            serde_json::from_str(r#"{"kind":"device","deviceId":"dev-1"}"#).unwrap();
        match ep {
            FileEndpoint::Device { device_id } => assert_eq!(device_id, "dev-1"),
            FileEndpoint::Local => panic!("expected device endpoint"),
        }
        let json = serde_json::to_string(&FileEndpoint::Device {
            device_id: "dev-2".into(),
        })
        .unwrap();
        assert!(json.contains("\"deviceId\":\"dev-2\""));
    }

    #[test]
    fn detects_permission_and_not_found_errors_across_sftp_and_shell() {
        assert!(is_permission_error("StatusError { status_code: PermissionDenied }"));
        assert!(is_permission_error("rm: cannot remove '/var/log/x': Permission denied"));
        assert!(is_permission_error("rm: cannot remove '/tmp/rootfile': Operation not permitted"));
        assert!(!is_permission_error("StatusError { status_code: NoSuchFile }"));
        assert!(!is_permission_error("connection closed"));

        assert!(is_not_found_error("StatusError { status_code: NoSuchFile }"));
        assert!(is_not_found_error("No such file or directory"));
        assert!(!is_not_found_error("PermissionDenied"));
    }

    #[test]
    fn guards_dangerous_delete_paths() {
        assert!(is_dangerous_delete_path(""));
        assert!(is_dangerous_delete_path("   "));
        assert!(is_dangerous_delete_path("/"));
        assert!(is_dangerous_delete_path("///"));
        assert!(is_dangerous_delete_path("."));
        assert!(is_dangerous_delete_path(".."));
        assert!(is_dangerous_delete_path("/var/log/."));
        assert!(is_dangerous_delete_path("/var/log/.."));
        assert!(is_dangerous_delete_path("/var/log/../"));

        assert!(!is_dangerous_delete_path("/var/log/app.log"));
        assert!(!is_dangerous_delete_path("/tmp/.hidden"));
        assert!(!is_dangerous_delete_path("/tmp/..hidden"));
    }

    #[test]
    fn builds_safe_sudo_commands_with_and_without_password() {
        assert_eq!(
            build_sudo_shell_cmd(&["rm", "-rf", "--", "/opt/my dir/a'b"], true),
            "sudo -S -p '' -- 'rm' '-rf' '--' '/opt/my dir/a'\"'\"'b'"
        );
        assert_eq!(
            build_sudo_shell_cmd(&["mkdir", "-p", "--", "/etc/my_app"], false),
            "sudo -n -- 'mkdir' '-p' '--' '/etc/my_app'"
        );
    }

    #[test]
    fn builds_clean_duplicate_names_for_files_dotfiles_archives_and_dirs() {
        assert_eq!(build_duplicate_name("config.yaml", false, 1), "config.copy.yaml");
        assert_eq!(build_duplicate_name("config.yaml", false, 2), "config.copy2.yaml");
        assert_eq!(build_duplicate_name("logs.tar.gz", false, 1), "logs.copy.tar.gz");
        assert_eq!(build_duplicate_name(".env", false, 1), ".env.copy");
        assert_eq!(build_duplicate_name("Makefile", false, 1), "Makefile.copy");
        assert_eq!(build_duplicate_name("workspace", true, 1), "workspace-copy");
        assert_eq!(build_duplicate_name("workspace", true, 3), "workspace-copy3");
    }

    #[test]
    fn creates_and_duplicates_local_files_and_dirs_without_clobbering() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("params.yaml");
        create_local_file(&file).unwrap();
        assert!(file.exists());
        // Creating again must refuse to overwrite
        assert!(create_local_file(&file).is_err());

        std::fs::write(&file, "speed: 1.2\n").unwrap();
        let copy1 = PathBuf::from(duplicate_local_path(&file).unwrap());
        assert_eq!(copy1.file_name().unwrap(), "params.copy.yaml");
        assert_eq!(std::fs::read_to_string(&copy1).unwrap(), "speed: 1.2\n");

        let copy2 = PathBuf::from(duplicate_local_path(&file).unwrap());
        assert_eq!(copy2.file_name().unwrap(), "params.copy2.yaml");

        let dir = tmp.path().join("calib");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/cam.json"), "{}").unwrap();
        let dir_copy = PathBuf::from(duplicate_local_path(&dir).unwrap());
        assert_eq!(dir_copy.file_name().unwrap(), "calib-copy");
        assert_eq!(
            std::fs::read_to_string(dir_copy.join("sub/cam.json")).unwrap(),
            "{}"
        );
    }
}
