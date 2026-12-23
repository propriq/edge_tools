use crate::error::{AppError, AppResult};
use crate::files::service::{
    build_duplicate_name, copy_local_entry, exec_remote_sudo_cmd, is_permission_error,
    resolve_local, resolve_remote, FileEndpoint, FileService,
};
use crate::files::sudo_read::{clean_permission_msg, stat_remote_entry_sudo};
use crate::runtime::DeviceTransport;
use crate::ssh::shell_quote;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};
use uuid::Uuid;
use zip::write::SimpleFileOptions;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatInfo {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub symlink_target: Option<String>,
    pub size: u64,
    pub mtime: i64,
    pub mode: u32,
    pub owner: Option<String>,
    pub group: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirSizeInfo {
    pub bytes: u64,
    pub items: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSha256Info {
    pub path: String,
    pub sha256: String,
    pub size: u64,
}

impl FileService {
    pub async fn stat_path(&self, endpoint: &FileEndpoint, path: &str) -> AppResult<FileStatInfo> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput("路径不能为空".into()));
        }
        match endpoint {
            FileEndpoint::Local => stat_local_path(&resolve_local(trimmed)),
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => stat_local_path(&resolve_local(trimmed)),
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let resolved = resolve_remote(&sftp, trimmed).await?;
                        let lmeta = match sftp.symlink_metadata(&resolved).await {
                            Ok(m) => m,
                            Err(e) => {
                                let msg = e.to_string();
                                if is_permission_error(&msg) {
                                    let pw = self.runtime.device_password(device_id);
                                    return stat_remote_entry_sudo(&conn, pw.as_deref(), &resolved)
                                        .await;
                                }
                                return Err(AppError::Io(format!(
                                    "读取远端属性失败: {}",
                                    clean_permission_msg(&msg)
                                )));
                            }
                        };
                        let is_symlink = lmeta.is_symlink();
                        let symlink_target = if is_symlink {
                            sftp.read_link(&resolved).await.ok()
                        } else {
                            None
                        };
                        let is_dir = if is_symlink {
                            sftp.metadata(&resolved)
                                .await
                                .map(|m| m.is_dir())
                                .unwrap_or(false)
                        } else {
                            lmeta.is_dir()
                        };
                        let mode = lmeta.permissions.map(|p| p & 0o7777).unwrap_or(0);
                        let size = lmeta.size.unwrap_or(0);
                        let mtime = lmeta.mtime.map(|m| m as i64).unwrap_or(0);
                        let name = posix_basename(&resolved).to_string();

                        // Best-effort owner/group lookup (never fails stat if busybox lacks flags)
                        let q = shell_quote(&resolved);
                        let owner_cmd = format!(
                            "stat -c '%U|%G' -- {q} 2>/dev/null || ls -ld -- {q} 2>/dev/null | awk '{{print $3\"|\"$4}}'"
                        );
                        let (owner, group) = match conn.exec(&owner_cmd, Duration::from_secs(4)).await
                        {
                            Ok(out) if out.exit_code == 0 => parse_owner_group(&out.stdout),
                            _ => (None, None),
                        };

                        Ok(FileStatInfo {
                            path: resolved,
                            name,
                            is_dir,
                            is_symlink,
                            symlink_target,
                            size,
                            mtime,
                            mode,
                            owner,
                            group,
                        })
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(FileStatInfo {
                        path: trimmed.to_string(),
                        name: posix_basename(trimmed).to_string(),
                        is_dir: false,
                        is_symlink: false,
                        symlink_target: None,
                        size: 0,
                        mtime: 0,
                        mode: 0o644,
                        owner: None,
                        group: None,
                    }),
                }
            }
        }
    }

    pub async fn chmod_path(
        &self,
        endpoint: &FileEndpoint,
        path: &str,
        mode: u32,
        recursive: bool,
    ) -> AppResult<u32> {
        let clean_mode = mode & 0o7777;
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput("路径不能为空".into()));
        }
        match endpoint {
            FileEndpoint::Local => chmod_local_path(&resolve_local(trimmed), clean_mode, recursive),
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => {
                        chmod_local_path(&resolve_local(trimmed), clean_mode, recursive)
                    }
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let resolved = resolve_remote(&sftp, trimmed).await?;
                        let octal = format_octal_mode(clean_mode);
                        let cmd = if recursive {
                            format!("chmod -R {octal} -- {}", shell_quote(&resolved))
                        } else {
                            format!("chmod {octal} -- {}", shell_quote(&resolved))
                        };
                        let out = conn.exec(&cmd, Duration::from_secs(30)).await?;
                        if out.exit_code != 0 {
                            let err_msg = out.stderr.trim();
                            if is_permission_error(err_msg) {
                                let pw = self.runtime.device_password(device_id);
                                if recursive {
                                    exec_remote_sudo_cmd(
                                        &conn,
                                        pw.as_deref(),
                                        &["chmod", "-R", &octal, "--", &resolved],
                                        "修改权限",
                                        Duration::from_secs(30),
                                    )
                                    .await?;
                                } else {
                                    exec_remote_sudo_cmd(
                                        &conn,
                                        pw.as_deref(),
                                        &["chmod", &octal, "--", &resolved],
                                        "修改权限",
                                        Duration::from_secs(30),
                                    )
                                    .await?;
                                }
                            } else {
                                return Err(AppError::Io(format!("修改权限失败: {err_msg}")));
                            }
                        }
                        Ok(clean_mode)
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(clean_mode),
                }
            }
        }
    }

    pub async fn dir_size(&self, endpoint: &FileEndpoint, path: &str) -> AppResult<DirSizeInfo> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput("路径不能为空".into()));
        }
        match endpoint {
            FileEndpoint::Local => {
                let p = resolve_local(trimmed);
                tokio::task::spawn_blocking(move || compute_local_dir_size(&p))
                    .await
                    .map_err(|e| AppError::Io(format!("统计目录大小失败: {e}")))?
            }
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => {
                        let p = resolve_local(trimmed);
                        tokio::task::spawn_blocking(move || compute_local_dir_size(&p))
                            .await
                            .map_err(|e| AppError::Io(format!("统计目录大小失败: {e}")))?
                    }
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let resolved = resolve_remote(&sftp, trimmed).await?;
                        let q = shell_quote(&resolved);
                        let cmd = format!(
                            "if out=$(du -sb -- {q} 2>/dev/null); then printf 'B:%s\\n' \"$out\"; else out=$(du -sk -- {q}) && printf 'K:%s\\n' \"$out\"; fi"
                        );
                        let out = conn.exec(&cmd, Duration::from_secs(45)).await?;
                        if out.exit_code != 0 {
                            return Err(AppError::Io(format!(
                                "统计远端目录大小失败: {}",
                                out.stderr.trim()
                            )));
                        }
                        let bytes = parse_du_output(&out.stdout).ok_or_else(|| {
                            AppError::Io(format!(
                                "无法解析 du 输出: {}",
                                out.stdout.trim()
                            ))
                        })?;
                        Ok(DirSizeInfo { bytes, items: None })
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(DirSizeInfo {
                        bytes: 0,
                        items: Some(0),
                    }),
                }
            }
        }
    }

    pub async fn sha256_file(
        &self,
        endpoint: &FileEndpoint,
        path: &str,
    ) -> AppResult<FileSha256Info> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput("路径不能为空".into()));
        }
        match endpoint {
            FileEndpoint::Local => {
                let p = resolve_local(trimmed);
                tokio::task::spawn_blocking(move || compute_local_sha256(&p))
                    .await
                    .map_err(|e| AppError::Io(format!("计算本机 SHA-256 失败: {e}")))?
            }
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => {
                        let p = resolve_local(trimmed);
                        tokio::task::spawn_blocking(move || compute_local_sha256(&p))
                            .await
                            .map_err(|e| AppError::Io(format!("计算本机 SHA-256 失败: {e}")))?
                    }
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let resolved = resolve_remote(&sftp, trimmed).await?;
                        let meta = sftp
                            .metadata(&resolved)
                            .await
                            .map_err(|e| AppError::Io(format!("无法访问远端文件: {e}")))?;
                        if meta.is_dir() {
                            return Err(AppError::InvalidInput("仅支持对单个文件计算 SHA-256".into()));
                        }
                        let q = shell_quote(&resolved);
                        let cmd = format!(
                            "sha256sum -- {q} 2>/dev/null || shasum -a 256 -- {q} 2>/dev/null || openssl dgst -sha256 -r -- {q}"
                        );
                        let out = conn.exec(&cmd, Duration::from_secs(90)).await?;
                        if out.exit_code != 0 {
                            return Err(AppError::Io(format!(
                                "远端计算 SHA-256 失败: {}",
                                out.stderr.trim()
                            )));
                        }
                        let digest = parse_sha256_output(&out.stdout).ok_or_else(|| {
                            AppError::Io(format!("无法解析 SHA-256 输出: {}", out.stdout.trim()))
                        })?;
                        Ok(FileSha256Info {
                            path: resolved,
                            sha256: digest,
                            size: meta.size.unwrap_or(0),
                        })
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(FileSha256Info {
                        path: trimmed.to_string(),
                        sha256: "0".repeat(64),
                        size: 0,
                    }),
                }
            }
        }
    }

    pub async fn copy_or_move_same_endpoint(
        &self,
        endpoint: &FileEndpoint,
        src_paths: &[String],
        dst_dir: &str,
        is_move: bool,
        overwrite: bool,
    ) -> AppResult<Vec<String>> {
        if src_paths.is_empty() {
            return Ok(Vec::new());
        }
        let dst_trimmed = dst_dir.trim();
        if dst_trimmed.is_empty() {
            return Err(AppError::InvalidInput("目标目录不能为空".into()));
        }
        match endpoint {
            FileEndpoint::Local => {
                let srcs: Vec<PathBuf> = src_paths.iter().map(|s| resolve_local(s)).collect();
                let dst = resolve_local(dst_trimmed);
                tokio::task::spawn_blocking(move || {
                    copy_or_move_local(&srcs, &dst, is_move, overwrite)
                })
                .await
                .map_err(|e| AppError::Io(format!("本机文件操作失败: {e}")))?
            }
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => {
                        let srcs: Vec<PathBuf> =
                            src_paths.iter().map(|s| resolve_local(s)).collect();
                        let dst = resolve_local(dst_trimmed);
                        tokio::task::spawn_blocking(move || {
                            copy_or_move_local(&srcs, &dst, is_move, overwrite)
                        })
                        .await
                        .map_err(|e| AppError::Io(format!("本机文件操作失败: {e}")))?
                    }
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let resolved_dst_raw = resolve_remote(&sftp, dst_trimmed).await?;
                        let resolved_dst = normalize_posix(&resolved_dst_raw);
                        let dst_meta = sftp
                            .metadata(&resolved_dst)
                            .await
                            .map_err(|e| AppError::Io(format!("目标目录不可访问: {e}")))?;
                        if !dst_meta.is_dir() {
                            return Err(AppError::InvalidInput("目标路径不是目录".into()));
                        }

                        let pw = self.runtime.device_password(device_id);
                        let action = if is_move { "移动文件" } else { "复制文件" };
                        let mut results = Vec::with_capacity(src_paths.len());

                        for raw in src_paths {
                            let resolved_src_raw = resolve_remote(&sftp, raw).await?;
                            let src = normalize_posix(&resolved_src_raw);
                            if src == "/" {
                                return Err(AppError::InvalidInput("无法操作根目录".into()));
                            }
                            if is_posix_same_or_descendant(&src, &resolved_dst) {
                                return Err(AppError::InvalidInput(format!(
                                    "无法将「{}」放入其自身目录内",
                                    posix_basename(&src)
                                )));
                            }

                            let src_meta = sftp
                                .symlink_metadata(&src)
                                .await
                                .map_err(|e| AppError::Io(format!("无法访问源文件 {src}: {e}")))?;
                            let (src_parent, name) = posix_split_parent(&src);

                            let (final_dst, needs_overwrite) = if src_parent == resolved_dst {
                                if is_move {
                                    // Moving into the exact same directory is a harmless no-op
                                    continue;
                                }
                                // Copying into the same directory auto-deduplicates like Finder
                                let mut cand = None;
                                for attempt in 1..=99 {
                                    let cname =
                                        build_duplicate_name(name, src_meta.is_dir(), attempt);
                                    let cpath = posix_join(&resolved_dst, &cname);
                                    if sftp.symlink_metadata(&cpath).await.is_err() {
                                        cand = Some(cpath);
                                        break;
                                    }
                                }
                                let dedup = cand.ok_or_else(|| {
                                    AppError::Io("同类副本数量过多，请先手动整理".into())
                                })?;
                                (dedup, false)
                            } else {
                                let target = posix_join(&resolved_dst, name);
                                let exists = sftp.symlink_metadata(&target).await.is_ok();
                                if exists {
                                    if is_posix_same_or_descendant(&target, &src) {
                                        return Err(AppError::InvalidInput(format!(
                                            "无法用「{name}」覆盖包含其自身的上级目录"
                                        )));
                                    }
                                    if !overwrite {
                                        return Err(AppError::InvalidInput(format!(
                                            "目标目录已存在同名项「{name}」，已中止以防覆盖"
                                        )));
                                    }
                                }
                                (target, exists && overwrite)
                            };

                            if needs_overwrite {
                                let tok = Uuid::new_v4().simple().to_string();
                                let bak = posix_join(
                                    &resolved_dst,
                                    &format!(".{name}.edge-tools-old-{tok}"),
                                );
                                let script = remote_overwrite_script(is_move);
                                let cmd = format!(
                                    "sh -c {} _ {} {} {}",
                                    shell_quote(script),
                                    shell_quote(&src),
                                    shell_quote(&final_dst),
                                    shell_quote(&bak)
                                );
                                let out = conn.exec(&cmd, Duration::from_secs(60)).await?;
                                if out.exit_code == 42 {
                                    // Move/copy already succeeded; best-effort sudo cleanup of old backup
                                    let _ = exec_remote_sudo_cmd(
                                        &conn,
                                        pw.as_deref(),
                                        &["rm", "-rf", "--", &bak],
                                        "清理旧覆盖副本",
                                        Duration::from_secs(60),
                                    )
                                    .await;
                                } else if out.exit_code != 0 {
                                    let err_msg = out.stderr.trim();
                                    if is_permission_error(err_msg) {
                                        exec_remote_sudo_cmd(
                                            &conn,
                                            pw.as_deref(),
                                            &["sh", "-c", script, "_", &src, &final_dst, &bak],
                                            action,
                                            Duration::from_secs(60),
                                        )
                                        .await?;
                                    } else {
                                        return Err(AppError::Io(format!("{action}失败: {err_msg}")));
                                    }
                                }
                            } else {
                                let cmd = if is_move {
                                    format!(
                                        "mv -- {} {}",
                                        shell_quote(&src),
                                        shell_quote(&final_dst)
                                    )
                                } else {
                                    format!(
                                        "cp -a -- {} {}",
                                        shell_quote(&src),
                                        shell_quote(&final_dst)
                                    )
                                };
                                let out = conn.exec(&cmd, Duration::from_secs(60)).await?;
                                if out.exit_code != 0 {
                                    let err_msg = out.stderr.trim();
                                    if is_permission_error(err_msg) {
                                        if is_move {
                                            exec_remote_sudo_cmd(
                                                &conn,
                                                pw.as_deref(),
                                                &["mv", "--", &src, &final_dst],
                                                action,
                                                Duration::from_secs(60),
                                            )
                                            .await?;
                                        } else {
                                            exec_remote_sudo_cmd(
                                                &conn,
                                                pw.as_deref(),
                                                &["cp", "-a", "--", &src, &final_dst],
                                                action,
                                                Duration::from_secs(60),
                                            )
                                            .await?;
                                        }
                                    } else {
                                        return Err(AppError::Io(format!("{action}失败: {err_msg}")));
                                    }
                                }
                            }
                            results.push(final_dst);
                        }
                        Ok(results)
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(src_paths.to_vec()),
                }
            }
        }
    }

    pub async fn compress_paths(
        &self,
        endpoint: &FileEndpoint,
        paths: &[String],
        archive_name: &str,
        format: &str,
    ) -> AppResult<String> {
        if paths.is_empty() {
            return Err(AppError::InvalidInput("请至少选择一项要打包的内容".into()));
        }
        let clean_name = sanitize_archive_name(archive_name, format)?;
        match endpoint {
            FileEndpoint::Local => {
                let srcs: Vec<PathBuf> = paths.iter().map(|p| resolve_local(p)).collect();
                let fmt = format.to_string();
                tokio::task::spawn_blocking(move || compress_local_paths(&srcs, &clean_name, &fmt))
                    .await
                    .map_err(|e| AppError::Io(format!("本机压缩失败: {e}")))?
            }
            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(12))
                    .await?;
                match transport {
                    DeviceTransport::Local => {
                        let srcs: Vec<PathBuf> = paths.iter().map(|p| resolve_local(p)).collect();
                        let fmt = format.to_string();
                        tokio::task::spawn_blocking(move || {
                            compress_local_paths(&srcs, &clean_name, &fmt)
                        })
                        .await
                        .map_err(|e| AppError::Io(format!("本机压缩失败: {e}")))?
                    }
                    DeviceTransport::Ssh(conn) => {
                        let sftp = conn.sftp().await?;
                        let mut parent_dir: Option<String> = None;
                        let mut rel_names = Vec::with_capacity(paths.len());
                        for raw in paths {
                            let resolved = normalize_posix(&resolve_remote(&sftp, raw).await?);
                            let (p, name) = posix_split_parent(&resolved);
                            if name.is_empty() {
                                return Err(AppError::InvalidInput("无法压缩根目录".into()));
                            }
                            match &parent_dir {
                                Some(existing) if existing != p => {
                                    return Err(AppError::InvalidInput(
                                        "仅支持将同一目录下的文件打包".into(),
                                    ));
                                }
                                None => parent_dir = Some(p.to_string()),
                                _ => {}
                            }
                            rel_names.push(name.to_string());
                        }
                        let parent = parent_dir
                            .ok_or_else(|| AppError::InvalidInput("无法确定压缩包目录".into()))?;
                        let archive_path = posix_join(&parent, &clean_name);
                        if sftp.symlink_metadata(&archive_path).await.is_ok() {
                            return Err(AppError::InvalidInput(format!(
                                "目标压缩包「{clean_name}」已存在，请换个名称"
                            )));
                        }

                        let quoted_names: Vec<String> =
                            rel_names.iter().map(|n| shell_quote(n)).collect();
                        let cmd = if format == "zip" {
                            format!(
                                "cd {} && zip -rq {} -- {}",
                                shell_quote(&parent),
                                shell_quote(&archive_path),
                                quoted_names.join(" ")
                            )
                        } else {
                            format!(
                                "tar -czf {} -C {} -- {}",
                                shell_quote(&archive_path),
                                shell_quote(&parent),
                                quoted_names.join(" ")
                            )
                        };
                        let out = conn.exec(&cmd, Duration::from_secs(180)).await?;
                        if out.exit_code != 0 {
                            let err_msg = out.stderr.trim();
                            let lower = err_msg.to_ascii_lowercase();
                            if format == "zip"
                                && (lower.contains("not found") || out.exit_code == 127)
                            {
                                return Err(AppError::Io(
                                    "远端设备未安装 zip 命令，请改用 .tar.gz 格式".into(),
                                ));
                            }
                            if is_permission_error(err_msg) && format != "zip" {
                                let pw = self.runtime.device_password(device_id);
                                let mut args: Vec<&str> =
                                    vec!["tar", "-czf", &archive_path, "-C", &parent, "--"];
                                for n in &rel_names {
                                    args.push(n.as_str());
                                }
                                exec_remote_sudo_cmd(
                                    &conn,
                                    pw.as_deref(),
                                    &args,
                                    "打包压缩",
                                    Duration::from_secs(180),
                                )
                                .await?;
                            } else {
                                return Err(AppError::Io(format!("远端打包失败: {err_msg}")));
                            }
                        }
                        Ok(archive_path)
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(format!("/tmp/{clean_name}")),
                }
            }
        }
    }
}

fn stat_local_path(path: &Path) -> AppResult<FileStatInfo> {
    let lmeta = std::fs::symlink_metadata(path)
        .map_err(|e| AppError::Io(format!("读取本机属性失败: {e}")))?;
    let is_symlink = lmeta.file_type().is_symlink();
    let symlink_target = if is_symlink {
        std::fs::read_link(path)
            .ok()
            .map(|t| t.to_string_lossy().into_owned())
    } else {
        None
    };
    let is_dir = if is_symlink {
        std::fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false)
    } else {
        lmeta.is_dir()
    };
    let mtime = lmeta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        lmeta.permissions().mode() & 0o7777
    };
    #[cfg(not(unix))]
    let mode = 0u32;

    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());

    Ok(FileStatInfo {
        path: path.to_string_lossy().into_owned(),
        name,
        is_dir,
        is_symlink,
        symlink_target,
        size: lmeta.len(),
        mtime,
        mode,
        owner: None,
        group: None,
    })
}

fn chmod_local_path(path: &Path, mode: u32, recursive: bool) -> AppResult<u32> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fn apply_unix(p: &Path, mode: u32, recursive: bool) -> AppResult<()> {
            let meta = std::fs::symlink_metadata(p)?;
            if meta.file_type().is_symlink() {
                return Ok(());
            }
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode))?;
            if recursive && meta.is_dir() {
                for entry in std::fs::read_dir(p)? {
                    let entry = entry?;
                    apply_unix(&entry.path(), mode, true)?;
                }
            }
            Ok(())
        }
        apply_unix(path, mode, recursive)?;
        Ok(mode)
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode, recursive);
        Err(AppError::InvalidInput(
            "Windows 本机不支持 Unix chmod 权限位，请对远端 Linux 设备使用".into(),
        ))
    }
}

fn compute_local_dir_size(path: &Path) -> AppResult<DirSizeInfo> {
    let meta = std::fs::symlink_metadata(path)?;
    if !meta.is_dir() {
        return Ok(DirSizeInfo {
            bytes: meta.len(),
            items: Some(1),
        });
    }
    let mut bytes = 0u64;
    let mut items = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            items += 1;
            let p = entry.path();
            if let Ok(m) = std::fs::symlink_metadata(&p) {
                if m.is_dir() && !m.file_type().is_symlink() {
                    stack.push(p);
                } else {
                    bytes = bytes.saturating_add(m.len());
                }
            }
        }
    }
    Ok(DirSizeInfo {
        bytes,
        items: Some(items),
    })
}

fn compute_local_sha256(path: &Path) -> AppResult<FileSha256Info> {
    let meta = std::fs::metadata(path)?;
    if meta.is_dir() {
        return Err(AppError::InvalidInput("仅支持对单个文件计算 SHA-256".into()));
    }
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    Ok(FileSha256Info {
        path: path.to_string_lossy().into_owned(),
        sha256: digest,
        size: meta.len(),
    })
}

fn remote_overwrite_script(is_move: bool) -> &'static str {
    if is_move {
        r#"
set -e
s="$1"
t="$2"
bak="$3"
if [ -e "$t" ] || [ -L "$t" ]; then
  if [ ! -d "$s" ] && [ ! -L "$s" ] && [ ! -d "$t" ] && [ ! -L "$t" ]; then
    mv -f -- "$s" "$t"
  else
    mv -- "$t" "$bak"
    if mv -- "$s" "$t"; then
      if ! rm -rf -- "$bak"; then
        exit 42
      fi
    else
      rc=$?
      rm -rf -- "$t" 2>/dev/null || true
      mv -- "$bak" "$t" 2>/dev/null || true
      exit $rc
    fi
  fi
else
  mv -- "$s" "$t"
fi
"#
    } else {
        r#"
set -e
s="$1"
t="$2"
bak="$3"
if [ -e "$t" ] || [ -L "$t" ]; then
  mv -- "$t" "$bak"
  if cp -a -- "$s" "$t"; then
    if ! rm -rf -- "$bak"; then
      exit 42
    fi
  else
    rc=$?
    rm -rf -- "$t" 2>/dev/null || true
    mv -- "$bak" "$t" 2>/dev/null || true
    exit $rc
  fi
else
  cp -a -- "$s" "$t"
fi
"#
    }
}

fn remove_local_entry_safely(path: &Path) {
    if let Ok(m) = std::fs::symlink_metadata(path) {
        if m.is_dir() && !m.file_type().is_symlink() {
            let _ = std::fs::remove_dir_all(path);
        } else {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn copy_or_move_local(
    srcs: &[PathBuf],
    dst_dir: &Path,
    is_move: bool,
    overwrite: bool,
) -> AppResult<Vec<String>> {
    if !dst_dir.is_dir() {
        return Err(AppError::InvalidInput("目标路径不是有效目录".into()));
    }
    let dst_canon = std::fs::canonicalize(dst_dir).unwrap_or_else(|_| dst_dir.to_path_buf());
    let mut out = Vec::with_capacity(srcs.len());

    for src in srcs {
        let meta = std::fs::symlink_metadata(src)
            .map_err(|e| AppError::Io(format!("无法访问源文件: {e}")))?;
        let name = src
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| AppError::InvalidInput("无法解析源文件名".into()))?;
        let src_canon = std::fs::canonicalize(src).unwrap_or_else(|_| src.clone());
        if dst_canon == src_canon || dst_canon.starts_with(&src_canon) {
            return Err(AppError::InvalidInput(format!(
                "无法将「{name}」放入其自身目录内"
            )));
        }

        let same_parent = src
            .parent()
            .map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()) == dst_canon)
            .unwrap_or(false);

        let (target, backup) = if same_parent {
            if is_move {
                continue;
            }
            let mut cand = None;
            for attempt in 1..=99 {
                let c = dst_dir.join(build_duplicate_name(name, meta.is_dir(), attempt));
                if std::fs::symlink_metadata(&c).is_err() {
                    cand = Some(c);
                    break;
                }
            }
            let dedup =
                cand.ok_or_else(|| AppError::Io("同类副本数量过多，请先手动整理".into()))?;
            (dedup, None)
        } else {
            let t = dst_dir.join(name);
            let exists = std::fs::symlink_metadata(&t).is_ok();
            let bak = if exists {
                if let Ok(target_canon) = std::fs::canonicalize(&t) {
                    if target_canon != src_canon && src_canon.starts_with(&target_canon) {
                        return Err(AppError::InvalidInput(format!(
                            "无法用「{name}」覆盖包含其自身的上级目录"
                        )));
                    }
                }
                if !overwrite {
                    return Err(AppError::InvalidInput(format!(
                        "目标目录已存在同名项「{name}」，已中止以防覆盖"
                    )));
                }
                let tok = Uuid::new_v4().simple().to_string();
                let b = dst_dir.join(format!(".{name}.edge-tools-old-{tok}"));
                std::fs::rename(&t, &b)?;
                Some(b)
            } else {
                None
            };
            (t, bak)
        };

        let op_res: AppResult<()> = if is_move {
            if std::fs::rename(src, &target).is_err() {
                copy_local_entry(src, &target)?;
                if meta.is_dir() && !meta.file_type().is_symlink() {
                    std::fs::remove_dir_all(src)?;
                } else {
                    std::fs::remove_file(src)?;
                }
            }
            Ok(())
        } else {
            copy_local_entry(src, &target)
        };

        match op_res {
            Ok(()) => {
                if let Some(bak) = backup {
                    remove_local_entry_safely(&bak);
                }
            }
            Err(err) => {
                if let Some(bak) = backup {
                    remove_local_entry_safely(&target);
                    let _ = std::fs::rename(&bak, &target);
                }
                return Err(err);
            }
        }
        out.push(target.to_string_lossy().into_owned());
    }
    Ok(out)
}

fn sanitize_archive_name(raw: &str, format: &str) -> AppResult<String> {
    if format != "tar.gz" && format != "zip" {
        return Err(AppError::InvalidInput("仅支持 .tar.gz 或 .zip 打包格式".into()));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed == "."
        || trimmed == ".."
    {
        return Err(AppError::InvalidInput("请输入合法的压缩包文件名".into()));
    }
    let lower = trimmed.to_ascii_lowercase();
    if format == "zip" {
        if lower.ends_with(".zip") {
            Ok(trimmed.to_string())
        } else {
            Ok(format!("{trimmed}.zip"))
        }
    } else if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        Ok(trimmed.to_string())
    } else {
        Ok(format!("{trimmed}.tar.gz"))
    }
}

fn compress_local_paths(srcs: &[PathBuf], archive_name: &str, format: &str) -> AppResult<String> {
    let mut parent: Option<PathBuf> = None;
    for src in srcs {
        if !src.exists() && std::fs::symlink_metadata(src).is_err() {
            return Err(AppError::NotFound(format!(
                "源文件不存在: {}",
                src.to_string_lossy()
            )));
        }
        let p = src
            .parent()
            .ok_or_else(|| AppError::InvalidInput("无法打包根目录".into()))?
            .to_path_buf();
        match &parent {
            Some(existing) if existing != &p => {
                return Err(AppError::InvalidInput("仅支持打包同一目录下的文件".into()));
            }
            None => parent = Some(p),
            _ => {}
        }
    }
    let parent_dir = parent.ok_or_else(|| AppError::InvalidInput("未找到目标目录".into()))?;
    let archive_path = parent_dir.join(archive_name);
    if std::fs::symlink_metadata(&archive_path).is_ok() {
        return Err(AppError::InvalidInput(format!(
            "目标压缩包「{archive_name}」已存在，请换个名称"
        )));
    }

    if format == "zip" {
        let file = std::fs::File::create(&archive_path)?;
        let mut zip = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for src in srcs {
            let base_name = src
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| AppError::InvalidInput("无效文件名".into()))?;
            append_zip_entry(&mut zip, src, base_name, opts)?;
        }
        zip.finish()
            .map_err(|e| AppError::Io(format!("完成 ZIP 归档失败: {e}")))?;
    } else {
        let file = std::fs::File::create(&archive_path)?;
        let enc = GzEncoder::new(file, Compression::default());
        let mut tar = tar::Builder::new(enc);
        tar.follow_symlinks(false);
        for src in srcs {
            let base_name = src
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| AppError::InvalidInput("无效文件名".into()))?;
            let meta = std::fs::symlink_metadata(src)?;
            if meta.is_dir() && !meta.file_type().is_symlink() {
                tar.append_dir_all(base_name, src)?;
            } else {
                tar.append_path_with_name(src, base_name)?;
            }
        }
        let enc = tar.into_inner()?;
        enc.finish()?;
    }

    Ok(archive_path.to_string_lossy().into_owned())
}

fn append_zip_entry<W: std::io::Write + std::io::Seek>(
    zip: &mut zip::ZipWriter<W>,
    src: &Path,
    rel: &str,
    opts: SimpleFileOptions,
) -> AppResult<()> {
    let meta = std::fs::symlink_metadata(src)?;
    if meta.file_type().is_symlink() {
        return Ok(());
    }
    if meta.is_dir() {
        let dir_rel = if rel.ends_with('/') {
            rel.to_string()
        } else {
            format!("{rel}/")
        };
        zip.add_directory(&dir_rel, opts)
            .map_err(|e| AppError::Io(format!("写入 ZIP 目录失败: {e}")))?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            let child_name = entry.file_name().to_string_lossy().into_owned();
            append_zip_entry(zip, &entry.path(), &format!("{rel}/{child_name}"), opts)?;
        }
    } else {
        zip.start_file(rel, opts)
            .map_err(|e| AppError::Io(format!("写入 ZIP 文件失败: {e}")))?;
        let mut f = std::fs::File::open(src)?;
        std::io::copy(&mut f, zip)?;
    }
    Ok(())
}

pub(crate) fn format_octal_mode(mode: u32) -> String {
    let clean = mode & 0o7777;
    if clean > 0o777 {
        format!("{clean:04o}")
    } else {
        format!("{clean:03o}")
    }
}

fn normalize_posix(p: &str) -> String {
    let trimmed = p.trim();
    if trimmed == "/" {
        return "/".to_string();
    }
    let no_trail = trimmed.trim_end_matches('/');
    if no_trail.is_empty() {
        "/".to_string()
    } else {
        no_trail.to_string()
    }
}

fn posix_split_parent(norm: &str) -> (&str, &str) {
    match norm.rsplit_once('/') {
        Some(("", name)) => ("/", name),
        Some((parent, name)) => (parent, name),
        None => (".", norm),
    }
}

fn posix_basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return "/";
    }
    trimmed.rsplit('/').next().unwrap_or(trimmed)
}

fn posix_join(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{name}")
    } else {
        format!("{}/{name}", dir.trim_end_matches('/'))
    }
}

fn is_posix_same_or_descendant(src: &str, dst_dir: &str) -> bool {
    if src == dst_dir {
        return true;
    }
    if src == "/" {
        return true;
    }
    dst_dir.starts_with(&format!("{src}/"))
}

pub(crate) fn parse_owner_group(stdout: &str) -> (Option<String>, Option<String>) {
    let line = stdout.lines().next().unwrap_or("").trim();
    if let Some((u, g)) = line.split_once('|') {
        let owner = (!u.trim().is_empty()).then(|| u.trim().to_string());
        let group = (!g.trim().is_empty()).then(|| g.trim().to_string());
        return (owner, group);
    }
    (None, None)
}

pub(crate) fn parse_du_output(stdout: &str) -> Option<u64> {
    let line = stdout.lines().find(|l| !l.trim().is_empty())?.trim();
    if let Some(rest) = line.strip_prefix("B:") {
        let num = rest.split_whitespace().next()?.parse::<u64>().ok()?;
        return Some(num);
    }
    if let Some(rest) = line.strip_prefix("K:") {
        let kib = rest.split_whitespace().next()?.parse::<u64>().ok()?;
        return Some(kib.saturating_mul(1024));
    }
    line.split_whitespace().next()?.parse::<u64>().ok()
}

pub(crate) fn parse_sha256_output(stdout: &str) -> Option<String> {
    let token = stdout
        .lines()
        .find(|l| !l.trim().is_empty())?
        .split_whitespace()
        .next()?
        .trim();
    if token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(token.to_ascii_lowercase())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_du_sha256_and_owner_group_outputs() {
        assert_eq!(parse_du_output("B:4096\t/var/log\n"), Some(4096));
        assert_eq!(parse_du_output("K:12\t/var/log\n"), Some(12 * 1024));
        assert_eq!(parse_du_output("invalid"), None);

        let hex = "a".repeat(64);
        assert_eq!(
            parse_sha256_output(&format!("{}  /tmp/fw.bin\n", hex.to_uppercase())),
            Some(hex)
        );
        assert_eq!(parse_sha256_output("not-a-hash /tmp/x"), None);

        assert_eq!(
            parse_owner_group("erc2500|erc2500\n"),
            (Some("erc2500".into()), Some("erc2500".into()))
        );
        assert_eq!(format_octal_mode(0o755), "755");
        assert_eq!(format_octal_mode(0o4755), "4755");
    }

    #[test]
    fn validates_archive_names_and_compresses_local_tar_gz_and_zip() {
        assert_eq!(sanitize_archive_name("logs", "tar.gz").unwrap(), "logs.tar.gz");
        assert_eq!(sanitize_archive_name("logs.tgz", "tar.gz").unwrap(), "logs.tgz");
        assert_eq!(sanitize_archive_name("bundle", "zip").unwrap(), "bundle.zip");
        assert!(sanitize_archive_name("../escape", "zip").is_err());

        let tmp = tempfile::tempdir().unwrap();
        let f1 = tmp.path().join("a.txt");
        let dir = tmp.path().join("sub");
        std::fs::write(&f1, "hello edge").unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("b.yaml"), "k: 1\n").unwrap();

        let tgz = compress_local_paths(&[f1.clone(), dir.clone()], "pack.tar.gz", "tar.gz").unwrap();
        assert!(Path::new(&tgz).exists());
        assert!(std::fs::metadata(&tgz).unwrap().len() > 0);

        let zp = compress_local_paths(&[f1.clone(), dir.clone()], "pack.zip", "zip").unwrap();
        assert!(Path::new(&zp).exists());
        assert!(std::fs::metadata(&zp).unwrap().len() > 0);

        let sha = compute_local_sha256(&f1).unwrap();
        assert_eq!(sha.sha256.len(), 64);
        assert_eq!(sha.size, 10);

        let dsize = compute_local_dir_size(&dir).unwrap();
        assert_eq!(dsize.bytes, 5);
        assert_eq!(dsize.items, Some(1));
    }

    #[test]
    fn copies_and_moves_local_entries_safely_with_same_dir_dedup() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("cfg.yaml");
        let dst_dir = tmp.path().join("target");
        std::fs::write(&src, "v: 1").unwrap();
        std::fs::create_dir_all(&dst_dir).unwrap();

        // Copy into same directory auto-deduplicates
        let dup = copy_or_move_local(&[src.clone()], tmp.path(), false, false).unwrap();
        assert_eq!(dup.len(), 1);
        assert!(dup[0].ends_with("cfg.copy.yaml"));

        // Move into target directory
        let moved = copy_or_move_local(&[src.clone()], &dst_dir, true, false).unwrap();
        assert_eq!(moved.len(), 1);
        assert!(!src.exists());
        assert!(dst_dir.join("cfg.yaml").exists());

        // Refuses moving folder into itself
        assert!(copy_or_move_local(&[dst_dir.clone()], &dst_dir, true, false).is_err());
    }

    #[test]
    fn overwrites_existing_files_and_dirs_atomically_when_confirmed() {
        let tmp = tempfile::tempdir().unwrap();
        let src_dir = tmp.path().join("src");
        let dst_dir = tmp.path().join("dst");
        std::fs::create_dir_all(src_dir.join("bin")).unwrap();
        std::fs::create_dir_all(dst_dir.join("bin")).unwrap();
        std::fs::write(src_dir.join("bin/new.sh"), "new").unwrap();
        std::fs::write(dst_dir.join("bin/old.sh"), "old").unwrap();

        // Guard blocks overwrite when overwrite=false
        let err = copy_or_move_local(&[src_dir.join("bin")], &dst_dir, true, false).unwrap_err();
        assert!(err.to_string().contains("已中止以防覆盖"));
        assert!(dst_dir.join("bin/old.sh").exists());

        // Overwrite replaces directory cleanly (must NOT nest dst/bin/bin)
        let moved = copy_or_move_local(&[src_dir.join("bin")], &dst_dir, true, true).unwrap();
        assert_eq!(moved.len(), 1);
        assert!(!src_dir.join("bin").exists());
        assert!(dst_dir.join("bin/new.sh").exists());
        assert!(!dst_dir.join("bin/old.sh").exists());
        assert!(!dst_dir.join("bin/bin").exists());

        // Overwrite copy replaces regular file with directory and vice-versa
        let file_a = src_dir.join("item");
        let dir_b = dst_dir.join("item");
        std::fs::write(&file_a, "hello").unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        std::fs::write(dir_b.join("inside.txt"), "x").unwrap();

        let copied = copy_or_move_local(&[file_a.clone()], &dst_dir, false, true).unwrap();
        assert_eq!(copied.len(), 1);
        assert!(file_a.exists());
        assert!(dst_dir.join("item").is_file());
        assert_eq!(std::fs::read_to_string(dst_dir.join("item")).unwrap(), "hello");

        // Refuses overwriting an ancestor directory containing src (/root/bin/bin -> /root)
        let nested = tmp.path().join("parent/bin/bin");
        std::fs::create_dir_all(&nested).unwrap();
        let anc_err =
            copy_or_move_local(&[nested], &tmp.path().join("parent"), true, true).unwrap_err();
        assert!(anc_err.to_string().contains("上级目录"));
    }

    #[cfg(unix)]
    #[test]
    fn overwriting_symlink_to_dir_never_deletes_symlink_target() {
        let tmp = tempfile::tempdir().unwrap();
        let real_dir = tmp.path().join("real_keep");
        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::write(real_dir.join("precious.txt"), "keep me").unwrap();

        let dst_dir = tmp.path().join("dst");
        let src_dir = tmp.path().join("src");
        std::fs::create_dir_all(&dst_dir).unwrap();
        std::fs::create_dir_all(&src_dir).unwrap();

        std::os::unix::fs::symlink(&real_dir, dst_dir.join("link_bin")).unwrap();
        std::fs::write(src_dir.join("link_bin"), "replacement file").unwrap();

        copy_or_move_local(&[src_dir.join("link_bin")], &dst_dir, true, true).unwrap();
        assert!(dst_dir.join("link_bin").is_file());
        assert_eq!(
            std::fs::read_to_string(real_dir.join("precious.txt")).unwrap(),
            "keep me"
        );
    }
}
