use crate::error::{AppError, AppResult};
use crate::files::service::{resolve_local, resolve_remote, FileEndpoint, FileService};
use crate::runtime::DeviceTransport;
use crate::ssh::shell_quote;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

pub const SAMPLE_CHUNK: u64 = 64 * 1024;
pub const FULL_HASH_THRESHOLD: u64 = 256 * 1024;
const MAX_BATCH_PATHS: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileFingerprint {
    /// Echoes the exact caller-supplied path key for easy map lookup.
    pub path: String,
    pub size: u64,
    pub digest: String,
    /// `true` when the entire file (`<= 256 KB`) was hashed; `false` when sampled (head+mid+tail).
    pub full: bool,
}

fn hex_lower(bytes: &[u8]) -> String {
    const LUT: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(LUT[(b >> 4) as usize] as char);
        out.push(LUT[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn fingerprint_local_file(raw_path: &str, resolved: &Path) -> AppResult<FileFingerprint> {
    let mut file = std::fs::File::open(resolved)
        .map_err(|e| AppError::Io(format!("读取文件指纹失败 ({}): {e}", resolved.display())))?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(AppError::InvalidInput("仅支持对普通文件计算指纹".into()));
    }
    let size = meta.len();
    let mut hasher = Sha256::new();
    hasher.update(size.to_le_bytes());

    let full = if size <= FULL_HASH_THRESHOLD {
        let mut buf = vec![0u8; size as usize];
        file.read_exact(&mut buf)?;
        hasher.update(&buf);
        true
    } else {
        let mut buf = vec![0u8; SAMPLE_CHUNK as usize];
        // Head 64 KB
        file.read_exact(&mut buf)?;
        hasher.update(&buf);
        // Middle 64 KB
        let mid_off = (size / 2).saturating_sub(SAMPLE_CHUNK / 2);
        file.seek(SeekFrom::Start(mid_off))?;
        file.read_exact(&mut buf)?;
        hasher.update(&buf);
        // Tail 64 KB
        let tail_off = size.saturating_sub(SAMPLE_CHUNK);
        file.seek(SeekFrom::Start(tail_off))?;
        file.read_exact(&mut buf)?;
        hasher.update(&buf);
        false
    };

    Ok(FileFingerprint {
        path: raw_path.to_string(),
        size,
        digest: hex_lower(&hasher.finalize()),
        full,
    })
}

/// Remote Python3 batch fast-fingerprint script producing BIT-FOR-BIT identical digests
/// to `fingerprint_local_file` in a single SSH RTT with 0 KB payload over the network.
pub(crate) const REMOTE_FINGERPRINT_PY: &str = r#"
import hashlib, json, os, struct, sys

CHUNK = 65536
FULL_MAX = 262144
out = []

for raw in sys.argv[1:]:
    p = os.path.expanduser(raw)
    try:
        st = os.stat(p)
        if not os.path.isfile(p):
            continue
        size = st.st_size
        h = hashlib.sha256()
        h.update(struct.pack("<Q", size))
        with open(p, "rb") as f:
            if size <= FULL_MAX:
                h.update(f.read(size))
                full = True
            else:
                h.update(f.read(CHUNK))
                f.seek((size // 2) - (CHUNK // 2))
                h.update(f.read(CHUNK))
                f.seek(size - CHUNK)
                h.update(f.read(CHUNK))
                full = False
        out.append({"path": raw, "size": size, "digest": h.hexdigest(), "full": full})
    except OSError:
        pass

print(json.dumps(out))
"#;

impl FileService {
    /// Compute fast head+middle+tail (or full for <=256KB) SHA-256 fingerprints for a batch of files.
    /// Silently skips unreadable/directory entries so partial batches still return useful results.
    pub async fn fingerprint_files(
        &self,
        endpoint: &FileEndpoint,
        paths: &[String],
    ) -> AppResult<Vec<FileFingerprint>> {
        let limited: Vec<String> = paths.iter().take(MAX_BATCH_PATHS).cloned().collect();
        if limited.is_empty() {
            return Ok(Vec::new());
        }

        match endpoint {
            FileEndpoint::Local => tokio::task::spawn_blocking(move || {
                let mut out = Vec::with_capacity(limited.len());
                for raw in &limited {
                    let resolved = resolve_local(raw);
                    if let Ok(fp) = fingerprint_local_file(raw, &resolved) {
                        out.push(fp);
                    }
                }
                Ok(out)
            })
            .await
            .map_err(|e| AppError::Internal(format!("本地指纹任务异常: {e}")))?,

            FileEndpoint::Device { device_id } => {
                let (transport, _) = self
                    .runtime
                    .get_transport(device_id, Duration::from_secs(10))
                    .await?;
                match transport {
                    DeviceTransport::Local => tokio::task::spawn_blocking(move || {
                        let mut out = Vec::with_capacity(limited.len());
                        for raw in &limited {
                            let resolved = resolve_local(raw);
                            if let Ok(fp) = fingerprint_local_file(raw, &resolved) {
                                out.push(fp);
                            }
                        }
                        Ok(out)
                    })
                    .await
                    .map_err(|e| AppError::Internal(format!("本地指纹任务异常: {e}")))?,
                    DeviceTransport::Ssh(conn) => {
                        // Fast path: 1 single SSH exec RTT with python3 (0 KB wire transfer!)
                        let quoted_paths: Vec<String> =
                            limited.iter().map(|p| shell_quote(p)).collect();
                        let py_cmd = format!(
                            "python3 -c {} {}",
                            shell_quote(REMOTE_FINGERPRINT_PY),
                            quoted_paths.join(" ")
                        );
                        if let Ok(out) = conn.exec(&py_cmd, Duration::from_secs(8)).await {
                            if out.exit_code == 0 {
                                if let Ok(parsed) =
                                    serde_json::from_str::<Vec<FileFingerprint>>(out.stdout.trim())
                                {
                                    return Ok(parsed);
                                }
                            }
                        }

                        // Fallback for minimal boards without python3: SFTP 3-point seek read (<=192KB/file)
                        let sftp = conn.sftp().await?;
                        let mut results = Vec::with_capacity(limited.len());
                        for raw in &limited {
                            let Ok(resolved) = resolve_remote(&sftp, raw).await else {
                                continue;
                            };
                            let Ok(meta) = sftp.metadata(&resolved).await else {
                                continue;
                            };
                            if meta.is_dir() {
                                continue;
                            }
                            let Some(size) = meta.size else {
                                continue;
                            };
                            let Ok(mut rf) = sftp.open(&resolved).await else {
                                continue;
                            };
                            let mut hasher = Sha256::new();
                            hasher.update(size.to_le_bytes());

                            let ok = if size <= FULL_HASH_THRESHOLD {
                                let mut buf = vec![0u8; size as usize];
                                if rf.read_exact(&mut buf).await.is_ok() {
                                    hasher.update(&buf);
                                    Some(true)
                                } else {
                                    None
                                }
                            } else {
                                let mut buf = vec![0u8; SAMPLE_CHUNK as usize];
                                let head_ok = rf.read_exact(&mut buf).await.is_ok();
                                if head_ok {
                                    hasher.update(&buf);
                                }
                                let mid_off = (size / 2).saturating_sub(SAMPLE_CHUNK / 2);
                                let mid_ok = head_ok
                                    && rf.seek(SeekFrom::Start(mid_off)).await.is_ok()
                                    && rf.read_exact(&mut buf).await.is_ok();
                                if mid_ok {
                                    hasher.update(&buf);
                                }
                                let tail_off = size.saturating_sub(SAMPLE_CHUNK);
                                let tail_ok = mid_ok
                                    && rf.seek(SeekFrom::Start(tail_off)).await.is_ok()
                                    && rf.read_exact(&mut buf).await.is_ok();
                                if tail_ok {
                                    hasher.update(&buf);
                                    Some(false)
                                } else {
                                    None
                                }
                            };

                            if let Some(full) = ok {
                                results.push(FileFingerprint {
                                    path: raw.clone(),
                                    size,
                                    digest: hex_lower(&hasher.finalize()),
                                    full,
                                });
                            }
                        }
                        Ok(results)
                    }
                    #[cfg(test)]
                    DeviceTransport::Mock { .. } => Ok(Vec::new()),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::process::Command;

    #[test]
    fn rust_and_python_fingerprints_match_bit_for_bit_for_small_and_large_files() {
        let tmp = tempfile::tempdir().unwrap();

        // 1. Small file (<= 256 KB -> full hash)
        let small = tmp.path().join("small.bin");
        std::fs::write(&small, b"edge-tools-small-payload-1234567890").unwrap();
        let rust_small = fingerprint_local_file(small.to_str().unwrap(), &small).unwrap();
        assert!(rust_small.full);
        assert_eq!(rust_small.size, 35);

        // 2. Large file (> 256 KB -> head + mid + tail sampled hash)
        let large = tmp.path().join("large.bin");
        {
            let mut f = std::fs::File::create(&large).unwrap();
            let block: Vec<u8> = (0..65536).map(|i| ((i * 31 + 7) & 0xff) as u8).collect();
            for _ in 0..8 {
                f.write_all(&block).unwrap(); // 512 KB
            }
        }
        let rust_large = fingerprint_local_file(large.to_str().unwrap(), &large).unwrap();
        assert!(!rust_large.full);
        assert_eq!(rust_large.size, 512 * 1024);

        // Changing 1 byte in the middle must change the sampled digest
        let large_mod = tmp.path().join("large_mod.bin");
        let mut modified = std::fs::read(&large).unwrap();
        modified[256 * 1024] ^= 0xff;
        std::fs::write(&large_mod, &modified).unwrap();
        let rust_large_mod =
            fingerprint_local_file(large_mod.to_str().unwrap(), &large_mod).unwrap();
        assert_ne!(rust_large.digest, rust_large_mod.digest);

        // Verify remote python3 script produces the EXACT same SHA-256 digests
        if let Ok(out) = Command::new("python3")
            .args([
                "-c",
                REMOTE_FINGERPRINT_PY,
                small.to_str().unwrap(),
                large.to_str().unwrap(),
            ])
            .output()
        {
            if out.status.success() {
                let parsed: Vec<FileFingerprint> =
                    serde_json::from_slice(&out.stdout).expect("valid json from python3");
                assert_eq!(parsed.len(), 2);
                assert_eq!(parsed[0], rust_small);
                assert_eq!(parsed[1], rust_large);
            }
        }
    }
}
