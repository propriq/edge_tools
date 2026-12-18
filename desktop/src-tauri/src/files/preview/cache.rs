use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_CACHE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES: usize = 64;
const MAX_EPHEMERAL_FILES: usize = 4;
const MAX_EPHEMERAL_BYTES: u64 = 512 * 1024 * 1024;
/// Grace period during which files opened in an external OS application cannot be
/// evicted by subsequent small Quick Look previews.
const EXTERNAL_PROTECT_WINDOW: Duration = Duration::from_secs(5 * 60);

struct CacheRecord {
    path: PathBuf,
    size: u64,
    last_used: Instant,
    protected_until: Option<Instant>,
}

struct EphemeralRecord {
    path: PathBuf,
    size: u64,
    created_at: Instant,
}

/// Bounded on-disk LRU cache for remote previewed files so re-opening the same
/// unchanged file (`endpoint + path + size + mtime`) consumes zero WAN traffic.
pub struct PreviewCache {
    dir: PathBuf,
    entries: Mutex<HashMap<String, CacheRecord>>,
    ephemeral: Mutex<Vec<EphemeralRecord>>,
}

impl PreviewCache {
    pub fn new(base_dir: PathBuf) -> Self {
        let dir = base_dir.join("preview-cache");
        let _ = std::fs::create_dir_all(&dir);
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for ent in rd.flatten() {
                let _ = std::fs::remove_file(ent.path());
            }
        }
        Self {
            dir,
            entries: Mutex::new(HashMap::new()),
            ephemeral: Mutex::new(Vec::new()),
        }
    }

    pub fn make_key(endpoint_key: &str, remote_path: &str, size: u64, mtime: i64) -> String {
        let mut hasher = Sha256::new();
        hasher.update(endpoint_key.as_bytes());
        hasher.update(b"\0");
        hasher.update(remote_path.as_bytes());
        hasher.update(b"\0");
        hasher.update(size.to_le_bytes());
        hasher.update(mtime.to_le_bytes());
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(32);
        for b in &digest[..16] {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{b:02x}");
        }
        hex
    }

    pub fn get(&self, key: &str) -> Option<PathBuf> {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let path = {
            let rec = map.get_mut(key)?;
            rec.last_used = Instant::now();
            rec.path.clone()
        };
        if path.is_file() {
            Some(path)
        } else {
            map.remove(key);
            None
        }
    }

    /// Marks an existing cached file as protected for external-app viewing.
    pub fn get_for_external(&self, key: &str) -> Option<PathBuf> {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let path = {
            let rec = map.get_mut(key)?;
            let now = Instant::now();
            rec.last_used = now;
            rec.protected_until = Some(now + EXTERNAL_PROTECT_WINDOW);
            rec.path.clone()
        };
        if path.is_file() {
            Some(path)
        } else {
            map.remove(key);
            None
        }
    }

    pub fn contains(&self, key: &str) -> bool {
        let map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        map.get(key).is_some_and(|r| r.path.is_file())
    }

    /// Generates a unique temporary file path inside the cache directory.
    pub fn temp_path(&self, suffix: &str) -> PathBuf {
        let id = uuid::Uuid::new_v4().simple();
        self.dir.join(format!("tmp-{id}-{suffix}"))
    }

    /// Atomically commits a finished temporary file into the LRU cache with a safe filename
    /// that strictly preserves the original extension (even for long robotics filenames).
    ///
    /// Never overwrites an already-cached target with `std::fs::copy` so concurrent readers
    /// or external OS apps are never corrupted.
    pub fn commit(
        &self,
        key: String,
        tmp_file: &Path,
        original_name: &str,
        size: u64,
        protect_for_external: bool,
    ) -> Option<PathBuf> {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get_mut(&key) {
            if existing.path.is_file() {
                let now = Instant::now();
                existing.last_used = now;
                if protect_for_external {
                    existing.protected_until = Some(now + EXTERNAL_PROTECT_WINDOW);
                }
                let _ = std::fs::remove_file(tmp_file);
                return Some(existing.path.clone());
            }
        }

        let safe_name = sanitize_filename(original_name);
        let final_path = self.dir.join(format!("{key}_{safe_name}"));
        let now = Instant::now();
        if std::fs::rename(tmp_file, &final_path).is_err() {
            // On Windows, `rename` fails when target already exists; keep existing file if intact
            // AND register it in `map` so LRU eviction always tracks it cleanly.
            if final_path.is_file() {
                let _ = std::fs::remove_file(tmp_file);
                let disk_size = std::fs::metadata(&final_path).map(|m| m.len()).unwrap_or(size);
                map.insert(
                    key,
                    CacheRecord {
                        path: final_path.clone(),
                        size: disk_size,
                        last_used: now,
                        protected_until: protect_for_external
                            .then_some(now + EXTERNAL_PROTECT_WINDOW),
                    },
                );
                evict_if_needed(&mut map);
                return Some(final_path);
            }
            let _ = std::fs::remove_file(tmp_file);
            return None;
        }

        map.insert(
            key,
            CacheRecord {
                path: final_path.clone(),
                size,
                last_used: now,
                protected_until: protect_for_external.then_some(now + EXTERNAL_PROTECT_WINDOW),
            },
        );
        evict_if_needed(&mut map);
        Some(final_path)
    }

    /// Commits an oversized external-open temp file (> cache budget) under its own
    /// extension-preserving path with bounded retention so repeated external opens never
    /// leak gigabytes of temp disk.
    pub fn commit_ephemeral_external(&self, tmp_file: &Path, original_name: &str) -> Option<PathBuf> {
        let id = uuid::Uuid::new_v4().simple();
        let safe_name = sanitize_filename(original_name);
        let final_path = self.dir.join(format!("ext-{id}_{safe_name}"));
        if std::fs::rename(tmp_file, &final_path).is_err() {
            let _ = std::fs::remove_file(tmp_file);
            return None;
        }
        let size = std::fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
        let mut list = self.ephemeral.lock().unwrap_or_else(|e| e.into_inner());
        list.push(EphemeralRecord {
            path: final_path.clone(),
            size,
            created_at: Instant::now(),
        });
        let mut total: u64 = list.iter().map(|r| r.size).sum();
        while (list.len() > MAX_EPHEMERAL_FILES || total > MAX_EPHEMERAL_BYTES) && list.len() > 1 {
            // Prefer evicting records older than the external protection window first
            let now = Instant::now();
            let idx = list
                .iter()
                .position(|r| now.duration_since(r.created_at) >= EXTERNAL_PROTECT_WINDOW)
                .unwrap_or(0);
            let removed = list.remove(idx);
            total = total.saturating_sub(removed.size);
            let _ = std::fs::remove_file(removed.path);
        }
        Some(final_path)
    }

    pub fn clear_all(&self) {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        map.clear();
        let mut eph = self.ephemeral.lock().unwrap_or_else(|e| e.into_inner());
        eph.clear();
        if let Ok(rd) = std::fs::read_dir(&self.dir) {
            for ent in rd.flatten() {
                let _ = std::fs::remove_file(ent.path());
            }
        }
    }
}

fn evict_if_needed(map: &mut HashMap<String, CacheRecord>) {
    let now = Instant::now();
    let mut total: u64 = map.values().map(|r| r.size).sum();
    while (total > MAX_CACHE_BYTES || map.len() > MAX_CACHE_ENTRIES) && map.len() > 1 {
        let oldest_key = map
            .iter()
            .filter(|(_, rec)| rec.protected_until.is_none_or(|until| now >= until))
            .min_by_key(|(_, rec)| rec.last_used)
            .map(|(k, _)| k.clone());
        let Some(k) = oldest_key else {
            break;
        };
        if let Some(removed) = map.remove(&k) {
            total = total.saturating_sub(removed.size);
            let _ = std::fs::remove_file(removed.path);
        }
    }
}

/// Sanitizes filename into ASCII while strictly preserving extension(s) (including `.tar.gz`,
/// `.tar.bz2`, `.tar.xz`, `.tar.zst`) so long robotics filenames never lose OS file association.
pub fn sanitize_filename(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("preview.bin");

    let lower = base.to_ascii_lowercase();
    let multi_exts = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"];
    let (raw_stem, raw_ext) = if let Some(ext) = multi_exts.iter().find(|e| lower.ends_with(*e)) {
        let cut = base.len() - ext.len();
        (&base[..cut], &base[cut..])
    } else if let Some(dot) = base.rfind('.').filter(|&i| i > 0 && base.len() - i <= 16) {
        (&base[..dot], &base[dot..])
    } else {
        (base, "")
    };

    let clean_ext: String = raw_ext
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '.')
        .collect();
    let max_stem = 64usize.saturating_sub(clean_ext.len()).max(8);
    let mut clean_stem = String::with_capacity(raw_stem.len().min(max_stem));
    for ch in raw_stem.chars().take(max_stem) {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
            clean_stem.push(ch);
        } else {
            clean_stem.push('_');
        }
    }
    let clean_stem = clean_stem.trim_matches('.');
    let stem = if clean_stem.is_empty() { "preview" } else { clean_stem };
    format!("{stem}{clean_ext}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_key_changes_with_mtime_or_size() {
        let a = PreviewCache::make_key("dev1", "/a/b.png", 100, 1000);
        let b = PreviewCache::make_key("dev1", "/a/b.png", 100, 1001);
        let c = PreviewCache::make_key("dev1", "/a/b.png", 101, 1000);
        assert_ne!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn commits_and_retrieves_cached_file_without_overwriting_existing() {
        let tmp_dir = tempfile::tempdir().unwrap();
        let cache = PreviewCache::new(tmp_dir.path().to_path_buf());
        let key = PreviewCache::make_key("dev1", "/data/img.png", 5, 123);
        let tmp1 = cache.temp_path("img.png");
        std::fs::write(&tmp1, b"hello").unwrap();
        let committed = cache.commit(key.clone(), &tmp1, "img.png", 5, false).unwrap();
        assert!(committed.is_file());

        // Second concurrent commit for same key must not overwrite original bytes
        let tmp2 = cache.temp_path("img2.png");
        std::fs::write(&tmp2, b"XXXXX").unwrap();
        let second = cache.commit(key.clone(), &tmp2, "img.png", 5, false).unwrap();
        assert_eq!(second, committed);
        assert_eq!(std::fs::read(&committed).unwrap(), b"hello");
        assert!(!tmp2.exists());

        cache.clear_all();
        assert!(!committed.exists());
    }

    #[test]
    fn preserves_extension_on_long_filenames() {
        let long_mp4 = "2026-12-18_10-20-30_unitree_g1_front_camera_calibration_recording_very_long_name.mp4";
        let s = sanitize_filename(long_mp4);
        assert!(s.ends_with(".mp4"), "got {s}");
        assert!(s.len() <= 64);

        let long_targz = "2026-12-18_10-20-30_unitree_g1_full_diagnostics_bundle_archive_snapshot.tar.gz";
        let s2 = sanitize_filename(long_targz);
        assert!(s2.ends_with(".tar.gz"), "got {s2}");
        assert!(s2.len() <= 64);
    }
}
