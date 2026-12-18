use serde::{Deserialize, Serialize};

/// High-level viewer category for Quick Look rendering.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PreviewCategory {
    Image,
    Audio,
    Video,
    Pdf,
    Markdown,
    Archive,
    Text,
    PointCloud,
    Unsupported,
}

/// Network / route telemetry for transparent bandwidth awareness.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewLinkInfo {
    pub is_local: bool,
    pub hop_count: usize,
    pub is_multihop: bool,
    pub latency_ms: u64,
    /// True when connection traverses jump host(s) or high-latency WAN link.
    pub metered_hint: bool,
}

/// Lightweight inspection result returned before any heavy content download.
/// Only performs `stat` + reading up to a tiny header probe (<= 4 KiB).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewInspectResult {
    pub session_id: String,
    pub path: String,
    pub name: String,
    pub size: u64,
    pub mtime: i64,
    pub mode: u32,
    pub mime: String,
    pub category: PreviewCategory,
    pub format_badge: String,
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
    pub image_bit_depth: Option<u8>,
    pub image_color_type: Option<String>,
    pub is_raw_pcm: bool,
    pub is_pnm_image: bool,
    pub magic_summary: Option<String>,
    pub unsupported_reason: Option<String>,
    pub link_info: PreviewLinkInfo,
    /// True if full file is already present in local LRU preview cache (0 network cost).
    pub cached: bool,
    /// Byte threshold above which full-file download viewers ask user confirmation first.
    pub guard_bytes: u64,
    /// True if viewer needs full-file fetch and `size > guard_bytes && !cached && !is_local`.
    pub requires_confirm: bool,
    /// Local loopback HTTP streaming URL supporting HEAD + Range (206).
    pub stream_url: Option<String>,
    /// Optional sibling YAML file for SLAM `.pgm` maps (e.g., `office_map.yaml` or `map.yaml`).
    pub companion_yaml_path: Option<String>,
    /// Text-previewable fallback flag (for small unknown/config files).
    pub can_open_as_text: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveEntryItem {
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub compressed_size: Option<u64>,
    pub mtime: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveListResult {
    pub archive_type: String,
    pub entries: Vec<ArchiveEntryItem>,
    pub total_count: usize,
    pub truncated: bool,
    pub total_uncompressed_bytes: u64,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewOpenExternalResult {
    pub local_path: String,
    pub bytes_downloaded: u64,
    pub from_cache: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewStreamStats {
    pub session_id: String,
    pub bytes_transferred: u64,
    pub from_cache: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointCloudPrepareResult {
    pub session_id: String,
    pub stream_url: String,
    pub total_points: u32,
    pub rendered_points: u32,
    pub has_intensity: bool,
    pub has_rgb: bool,
    pub bounds: super::pointcloud::PointCloudBounds,
    pub intensity_min: f32,
    pub intensity_max: f32,
    pub from_cache: bool,
    pub bytes_downloaded: u64,
}
