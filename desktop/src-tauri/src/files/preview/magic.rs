use super::model::PreviewCategory;

#[derive(Debug, Clone, Default)]
pub struct HeaderProbe {
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
    pub image_bit_depth: Option<u8>,
    pub image_color_type: Option<String>,
    pub magic_summary: Option<String>,
    pub format_badge_override: Option<String>,
}

pub struct FileClassification {
    pub category: PreviewCategory,
    pub mime: String,
    pub format_badge: String,
    pub is_raw_pcm: bool,
    pub is_pnm_image: bool,
    pub unsupported_reason: Option<String>,
}

pub fn classify_by_name(name: &str) -> FileClassification {
    let lower = name.trim().to_ascii_lowercase();

    // Multi-segment archive suffixes first (never treat .tar.gz as text!)
    if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        return FileClassification {
            category: PreviewCategory::Archive,
            mime: "application/gzip".into(),
            format_badge: "TAR.GZ".into(),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: None,
        };
    }
    if lower.ends_with(".tar.bz2") || lower.ends_with(".tbz2") {
        return FileClassification {
            category: PreviewCategory::Archive,
            mime: "application/x-bzip2".into(),
            format_badge: "TAR.BZ2".into(),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: None,
        };
    }
    if lower.ends_with(".tar.xz") || lower.ends_with(".txz") {
        return FileClassification {
            category: PreviewCategory::Archive,
            mime: "application/x-xz".into(),
            format_badge: "TAR.XZ".into(),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: None,
        };
    }
    if lower.ends_with(".tar.zst") || lower.ends_with(".tzst") {
        return FileClassification {
            category: PreviewCategory::Archive,
            mime: "application/zstd".into(),
            format_badge: "TAR.ZST".into(),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: None,
        };
    }

    let ext = lower
        .rfind('.')
        .filter(|&i| i > 0)
        .map(|i| &lower[i..])
        .unwrap_or("");

    match ext {
        // Standard raster + SVG images
        ".png" => img_class("image/png", "PNG", false),
        ".jpg" | ".jpeg" => img_class("image/jpeg", "JPEG", false),
        ".webp" => img_class("image/webp", "WEBP", false),
        ".gif" => img_class("image/gif", "GIF", false),
        ".bmp" => img_class("image/bmp", "BMP", false),
        ".ico" => img_class("image/x-icon", "ICO", false),
        ".svg" => img_class("image/svg+xml", "SVG", false),
        ".avif" => img_class("image/avif", "AVIF", false),
        // Robotics SLAM / Netpbm images (decoded on frontend canvas)
        ".pgm" => img_class("image/x-portable-graymap", "PGM · 栅格图", true),
        ".ppm" => img_class("image/x-portable-pixmap", "PPM · 像素图", true),
        ".pbm" => img_class("image/x-portable-bitmap", "PBM · 位图", true),

        // Audio
        ".wav" => audio_class("audio/wav", "WAV", false),
        ".mp3" => audio_class("audio/mpeg", "MP3", false),
        ".flac" => audio_class("audio/flac", "FLAC", false),
        ".ogg" | ".opus" => audio_class("audio/ogg", ext[1..].to_ascii_uppercase().as_str(), false),
        ".m4a" | ".aac" => audio_class("audio/mp4", ext[1..].to_ascii_uppercase().as_str(), false),
        ".pcm" => audio_class("application/octet-stream", "PCM · 原始音频", true),

        // Video
        ".mp4" | ".m4v" => video_class("video/mp4", "MP4"),
        ".webm" => video_class("video/webm", "WEBM"),
        ".mov" => video_class("video/quicktime", "MOV"),
        ".mkv" => FileClassification {
            category: PreviewCategory::Unsupported,
            mime: "video/x-matroska".into(),
            format_badge: "MKV".into(),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: Some(
                "WebView 内核暂不直接支持 MKV 容器解码，可点击下方「用本机应用打开」调用系统播放器查看。"
                    .into(),
            ),
        },
        ".avi" => FileClassification {
            category: PreviewCategory::Unsupported,
            mime: "video/x-msvideo".into(),
            format_badge: "AVI".into(),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: Some(
                "WebView 内核暂不直接支持 AVI 容器解码，可点击下方「用本机应用打开」调用系统播放器查看。"
                    .into(),
            ),
        },

        // Documents
        ".pdf" => FileClassification {
            category: PreviewCategory::Pdf,
            mime: "application/pdf".into(),
            format_badge: "PDF".into(),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: None,
        },
        ".md" | ".markdown" => FileClassification {
            category: PreviewCategory::Markdown,
            mime: "text/markdown; charset=utf-8".into(),
            format_badge: "MARKDOWN".into(),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: None,
        },

        // Archives (preview file list only; never extract on double click)
        ".zip" | ".whl" | ".jar" => archive_class("application/zip", ext[1..].to_ascii_uppercase().as_str()),
        ".tar" => archive_class("application/x-tar", "TAR"),
        ".7z" => archive_class("application/x-7z-compressed", "7Z"),
        ".rar" => archive_class("application/vnd.rar", "RAR"),
        ".deb" => archive_class("application/vnd.debian.binary-package", "DEB"),
        ".gz" => archive_class("application/gzip", "GZIP"),
        ".bz2" => archive_class("application/x-bzip2", "BZ2"),
        ".xz" => archive_class("application/x-xz", "XZ"),
        ".zst" => archive_class("application/zstd", "ZST"),

        // Point clouds supported natively by the built-in Rust parser + WebGL2 viewer
        ".pcd" | ".ply" | ".xyz" | ".xyzi" | ".pts" => FileClassification {
            category: PreviewCategory::PointCloud,
            mime: "application/octet-stream".into(),
            format_badge: format!("{} · 3D 点云", ext[1..].to_ascii_uppercase()),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: None,
        },
        ".las" | ".laz" => FileClassification {
            category: PreviewCategory::Unsupported,
            mime: "application/octet-stream".into(),
            format_badge: format!("{} · 3D 点云", ext[1..].to_ascii_uppercase()),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: Some(
                "当前内置 3D 点云预览支持 .pcd / .ply / .xyz / .pts，LAS/LAZ 测绘点云可先用本机专业软件打开或转存。"
                    .into(),
            ),
        },
        ".stl" | ".obj" | ".glb" | ".gltf" => FileClassification {
            category: PreviewCategory::Unsupported,
            mime: "application/octet-stream".into(),
            format_badge: format!("{} · 3D 模型", ext[1..].to_ascii_uppercase()),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: Some(
                "三角网格 3D 模型暂不支持内置渲染，当前可使用本机 3D 查看器临时打开或转存。"
                    .into(),
            ),
        },

        // Robotics / AI / DB / Compiled binary formats -> Unsupported card with clear explanation
        ".bag" | ".mcap" => FileClassification {
            category: PreviewCategory::Unsupported,
            mime: "application/octet-stream".into(),
            format_badge: format!("{} · 数据包", ext[1..].to_ascii_uppercase()),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: Some(
                "机器人数据包 Topic 透视体检卡将在后续阶段上线；当前支持零解压查看基础信息、转存或调用本机 Foxglove/播放器打开。"
                    .into(),
            ),
        },
        ".db" | ".sqlite" | ".sqlite3" => FileClassification {
            category: PreviewCategory::Unsupported,
            mime: "application/vnd.sqlite3".into(),
            format_badge: "SQLITE".into(),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: Some(
                "SQLite 数据库二进制文件暂不支持内置表透视，可转存或用本机数据库工具临时打开。"
                    .into(),
            ),
        },
        ".onnx" | ".rknn" | ".pt" | ".pth" | ".trt" | ".engine" | ".tflite" => FileClassification {
            category: PreviewCategory::Unsupported,
            mime: "application/octet-stream".into(),
            format_badge: format!("{} · 模型", ext[1..].to_ascii_uppercase()),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: Some(
                "神经网络权重/推理引擎文件为二进制格式，暂不支持内置结构图预览，可使用本机 Netron 打开或转存。"
                    .into(),
            ),
        },
        ".so" | ".a" | ".o" | ".bin" | ".exe" | ".dll" | ".dylib" | ".rpm" | ".pyc" | ".class"
        | ".wasm" | ".tif" | ".tiff" | ".ttf" | ".otf" | ".woff" | ".woff2" => FileClassification {
            category: PreviewCategory::Unsupported,
            mime: "application/octet-stream".into(),
            format_badge: ext[1..].to_ascii_uppercase(),
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: Some(
                "此文件为二进制格式，暂不支持内置可视化预览。下方已识别其文件头特征，可按需使用本机应用打开或转存。"
                    .into(),
            ),
        },

        // Everything else defaults to text/code/log preview
        _ => FileClassification {
            category: PreviewCategory::Text,
            mime: "text/plain; charset=utf-8".into(),
            format_badge: if ext.is_empty() {
                "TEXT".into()
            } else {
                ext[1..].to_ascii_uppercase()
            },
            is_raw_pcm: false,
            is_pnm_image: false,
            unsupported_reason: None,
        },
    }
}

fn img_class(mime: &str, badge: &str, is_pnm: bool) -> FileClassification {
    FileClassification {
        category: PreviewCategory::Image,
        mime: mime.into(),
        format_badge: badge.into(),
        is_raw_pcm: false,
        is_pnm_image: is_pnm,
        unsupported_reason: None,
    }
}

fn audio_class(mime: &str, badge: &str, is_pcm: bool) -> FileClassification {
    FileClassification {
        category: PreviewCategory::Audio,
        mime: mime.into(),
        format_badge: badge.into(),
        is_raw_pcm: is_pcm,
        is_pnm_image: false,
        unsupported_reason: None,
    }
}

fn video_class(mime: &str, badge: &str) -> FileClassification {
    FileClassification {
        category: PreviewCategory::Video,
        mime: mime.into(),
        format_badge: badge.into(),
        is_raw_pcm: false,
        is_pnm_image: false,
        unsupported_reason: None,
    }
}

fn archive_class(mime: &str, badge: &str) -> FileClassification {
    FileClassification {
        category: PreviewCategory::Archive,
        mime: mime.into(),
        format_badge: badge.into(),
        is_raw_pcm: false,
        is_pnm_image: false,
        unsupported_reason: None,
    }
}

/// Pure-Rust magic-bytes & image header probe using only the first <= 4 KiB of the file.
pub fn probe_header(bytes: &[u8]) -> HeaderProbe {
    let mut out = HeaderProbe::default();
    if bytes.is_empty() {
        return out;
    }

    // PNG IHDR (8-byte sig + 4 len + 4 "IHDR" + 13 IHDR payload = 29 bytes)
    if bytes.len() >= 26 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" && &bytes[12..16] == b"IHDR" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        let bit_depth = bytes[24];
        let color_type = bytes[25];
        let color_desc = match color_type {
            0 => "灰度",
            2 => "RGB",
            3 => "索引色",
            4 => "灰度+Alpha",
            6 => "RGBA",
            _ => "未知",
        };
        out.image_width = Some(w);
        out.image_height = Some(h);
        out.image_bit_depth = Some(bit_depth);
        out.image_color_type = Some(color_desc.into());
        if bit_depth == 16 {
            out.format_badge_override = Some("PNG · 16-BIT".into());
            out.magic_summary = Some(format!(
                "PNG 16-bit {color_desc} 图像 ({w} × {h}) · 支持一键深度伪彩"
            ));
        } else {
            out.magic_summary = Some(format!("PNG {bit_depth}-bit {color_desc} ({w} × {h})"));
        }
        return out;
    }

    // GIF87a / GIF89a
    if bytes.len() >= 10 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        out.image_width = Some(w);
        out.image_height = Some(h);
        out.magic_summary = Some(format!("GIF 动图/位图 ({w} × {h})"));
        return out;
    }

    // BMP
    if bytes.len() >= 26 && &bytes[0..2] == b"BM" {
        let w = i32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]).unsigned_abs();
        let h = i32::from_le_bytes([bytes[22], bytes[23], bytes[24], bytes[25]]).unsigned_abs();
        if w > 0 && h > 0 && w < 65536 && h < 65536 {
            out.image_width = Some(w);
            out.image_height = Some(h);
        }
        out.magic_summary = Some(format!("BMP 未压缩位图 ({w} × {h})"));
        return out;
    }

    // WebP (RIFF....WEBP)
    if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        if let Some((w, h)) = parse_webp_dimensions(bytes) {
            out.image_width = Some(w);
            out.image_height = Some(h);
            out.magic_summary = Some(format!("WebP 图像 ({w} × {h})"));
        } else {
            out.magic_summary = Some("WebP 图像".into());
        }
        return out;
    }

    // JPEG SOF0/SOF2
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        if let Some((w, h)) = parse_jpeg_dimensions(bytes) {
            out.image_width = Some(w);
            out.image_height = Some(h);
            out.magic_summary = Some(format!("JPEG 图像 ({w} × {h})"));
        } else {
            out.magic_summary = Some("JPEG 图像".into());
        }
        return out;
    }

    // Netpbm PGM / PPM / PBM (P1..P6)
    if bytes.len() >= 7 && bytes[0] == b'P' && matches!(bytes[1], b'1'..=b'6') && bytes[2].is_ascii_whitespace() {
        if let Some((w, h, maxval)) = parse_pnm_header(bytes) {
            out.image_width = Some(w);
            out.image_height = Some(h);
            out.image_bit_depth = Some(if maxval > 255 { 16 } else { 8 });
            let kind = match bytes[1] {
                b'2' | b'5' => "PGM 灰度栅格图",
                b'3' | b'6' => "PPM 彩色图",
                _ => "PBM 位图",
            };
            out.magic_summary = Some(format!("{kind} ({w} × {h}, max={maxval})"));
            return out;
        }
    }

    // ELF binary (executable / .so / .o)
    if bytes.len() >= 20 && &bytes[0..4] == b"\x7fELF" {
        let bits = match bytes[4] {
            1 => "32-bit",
            2 => "64-bit",
            _ => "ELF",
        };
        let le = bytes[5] != 2;
        let e_type = if le {
            u16::from_le_bytes([bytes[16], bytes[17]])
        } else {
            u16::from_be_bytes([bytes[16], bytes[17]])
        };
        let e_machine = if le {
            u16::from_le_bytes([bytes[18], bytes[19]])
        } else {
            u16::from_be_bytes([bytes[18], bytes[19]])
        };
        let kind = match e_type {
            1 => "目标文件 (.o)",
            2 => "可执行程序",
            3 => "共享库 / PIE 可执行文件",
            4 => "Core Dump",
            _ => "ELF 二进制",
        };
        let arch = match e_machine {
            0x03 => "x86",
            0x08 => "MIPS",
            0x28 => "ARM 32-bit",
            0x3E => "x86_64",
            0xB7 => "ARM aarch64",
            0xF3 => "RISC-V",
            other => {
                out.format_badge_override = Some(format!("ELF · 0x{other:X}"));
                out.magic_summary = Some(format!("ELF {bits} {kind} (machine=0x{other:X})"));
                return out;
            }
        };
        out.format_badge_override = Some(format!("ELF · {arch}"));
        out.magic_summary = Some(format!("ELF {bits} · {arch} · {kind}"));
        return out;
    }

    // Mach-O (macOS binaries)
    if bytes.len() >= 4
        && matches!(
            &bytes[0..4],
            b"\xfe\xed\xfa\xce"
                | b"\xfe\xed\xfa\xcf"
                | b"\xce\xfa\xed\xfe"
                | b"\xcf\xfa\xed\xfe"
                | b"\xca\xfe\xba\xbe"
        )
    {
        out.format_badge_override = Some("MACH-O".into());
        out.magic_summary = Some("macOS Mach-O 二进制文件".into());
        return out;
    }

    // Windows PE/MZ
    if bytes.len() >= 2 && &bytes[0..2] == b"MZ" {
        out.magic_summary = Some("Windows PE 可执行文件 / DLL".into());
        return out;
    }

    // SQLite 3
    if bytes.len() >= 16 && &bytes[0..16] == b"SQLite format 3\0" {
        out.magic_summary = Some("SQLite 3 数据库文件".into());
        return out;
    }

    // MCAP / ROSBAG
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89MCAP0\r\n" {
        out.magic_summary = Some("Foxglove / ROS2 MCAP 数据包".into());
        return out;
    }
    if bytes.len() >= 13 && &bytes[0..13] == b"#ROSBAG V2.0\n" {
        out.magic_summary = Some("ROS1 Bag v2.0 数据包".into());
        return out;
    }

    // Point cloud PCD / PLY
    if bytes.starts_with(b"# .PCD") || bytes.starts_with(b"VERSION .7") || bytes.starts_with(b"VERSION 0.7") {
        out.magic_summary = Some("PCL 点云文件 (.pcd)".into());
        return out;
    }
    if bytes.starts_with(b"ply\n") || bytes.starts_with(b"ply\r\n") {
        out.magic_summary = Some("Stanford PLY 3D 点云/网格文件".into());
        return out;
    }

    // Audio / Video / PDF / Archives
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        out.magic_summary = Some("RIFF WAVE 音频".into());
    } else if bytes.len() >= 4 && &bytes[0..4] == b"fLaC" {
        out.magic_summary = Some("FLAC 无损音频".into());
    } else if bytes.len() >= 4 && &bytes[0..4] == b"OggS" {
        out.magic_summary = Some("Ogg 容器音频".into());
    } else if bytes.len() >= 3 && &bytes[0..3] == b"ID3" {
        out.magic_summary = Some("MP3 音频 (ID3)".into());
    } else if bytes.len() >= 8 && &bytes[4..8] == b"ftyp" {
        out.magic_summary = Some("ISO BMFF 媒体容器 (MP4 / MOV)".into());
    } else if bytes.len() >= 5 && &bytes[0..5] == b"%PDF-" {
        let ver = std::str::from_utf8(&bytes[5..bytes.len().min(8)]).unwrap_or("");
        out.magic_summary = Some(format!("PDF 文档 (v{})", ver.trim()));
    } else if bytes.len() >= 4 && (&bytes[0..4] == b"PK\x03\x04" || &bytes[0..4] == b"PK\x05\x06") {
        out.magic_summary = Some("ZIP 归档容器".into());
    } else if bytes.len() >= 2 && bytes[0] == 0x1F && bytes[1] == 0x8B {
        out.magic_summary = Some("GZIP 压缩流".into());
    } else if bytes.len() >= 6 && &bytes[0..6] == b"7z\xBC\xAF\x27\x1C" {
        out.magic_summary = Some("7-Zip 归档".into());
    } else if bytes.len() >= 4 && &bytes[0..4] == b"\x28\xB5\x2F\xFD" {
        out.magic_summary = Some("Zstandard 压缩流".into());
    } else if bytes.len() >= 6 && &bytes[0..6] == b"\xFD7zXZ\0" {
        out.magic_summary = Some("XZ 压缩流".into());
    } else if bytes.len() >= 8 && &bytes[0..8] == b"!<arch>\n" {
        out.magic_summary = Some("Unix ar 归档 / Debian 安装包".into());
    }

    out
}

/// Checks if a small head buffer looks binary (contains NUL byte).
pub fn looks_binary_bytes(bytes: &[u8]) -> bool {
    bytes.iter().take(1024).any(|&b| b == 0)
}

fn parse_jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2usize;
    while i + 9 < bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        // Standalone markers without length
        if marker == 0xD8 || marker == 0xD9 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 {
            break;
        }
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        if matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        ) && i + 7 <= bytes.len()
        {
            let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
            let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            return Some((w, h));
        }
        i = i.saturating_add(seg_len);
    }
    None
}

fn parse_webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 30 {
        return None;
    }
    match &bytes[12..16] {
        b"VP8X" if bytes.len() >= 30 => {
            let w = 1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
            let h = 1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
            Some((w, h))
        }
        b"VP8L" if bytes.len() >= 25 && bytes[20] == 0x2F => {
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let w = (bits & 0x3FFF) + 1;
            let h = ((bits >> 14) & 0x3FFF) + 1;
            Some((w, h))
        }
        b"VP8 " if bytes.len() >= 30 && &bytes[23..26] == b"\x9d\x01\x2a" => {
            let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF) as u32;
            let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF) as u32;
            Some((w, h))
        }
        _ => None,
    }
}

fn parse_pnm_header(bytes: &[u8]) -> Option<(u32, u32, u32)> {
    let mut tokens: Vec<u32> = Vec::with_capacity(3);
    let need = if bytes[1] == b'1' || bytes[1] == b'4' { 2 } else { 3 };
    let mut i = 2usize;
    while i < bytes.len() && tokens.len() < need {
        // Skip whitespace and `# ...` comments
        while i < bytes.len() {
            if bytes[i].is_ascii_whitespace() {
                i += 1;
            } else if bytes[i] == b'#' {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            } else {
                break;
            }
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return None;
        }
        let s = std::str::from_utf8(&bytes[start..i]).ok()?;
        tokens.push(s.parse().ok()?);
    }
    if tokens.len() < 2 {
        return None;
    }
    let maxval = tokens.get(2).copied().unwrap_or(1);
    Some((tokens[0], tokens[1], maxval))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probes_png_16bit_depth_header() {
        let mut buf = vec![0u8; 32];
        buf[0..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        buf[12..16].copy_from_slice(b"IHDR");
        buf[16..20].copy_from_slice(&1280u32.to_be_bytes());
        buf[20..24].copy_from_slice(&720u32.to_be_bytes());
        buf[24] = 16; // 16-bit depth
        buf[25] = 0; // grayscale
        let p = probe_header(&buf);
        assert_eq!(p.image_width, Some(1280));
        assert_eq!(p.image_height, Some(720));
        assert_eq!(p.image_bit_depth, Some(16));
        assert_eq!(p.format_badge_override.as_deref(), Some("PNG · 16-BIT"));
    }

    #[test]
    fn probes_elf_aarch64_header() {
        let mut buf = vec![0u8; 24];
        buf[0..4].copy_from_slice(b"\x7fELF");
        buf[4] = 2; // 64-bit
        buf[5] = 1; // little endian
        buf[16..18].copy_from_slice(&3u16.to_le_bytes()); // ET_DYN
        buf[18..20].copy_from_slice(&0xB7u16.to_le_bytes()); // EM_AARCH64
        let p = probe_header(&buf);
        assert_eq!(p.format_badge_override.as_deref(), Some("ELF · ARM aarch64"));
        assert!(p.magic_summary.unwrap().contains("ARM aarch64"));
    }

    #[test]
    fn probes_pgm_with_comments() {
        let raw = b"P5\n# SLAM occupancy grid\n2048 1024\n255\n\x00\xff";
        let p = probe_header(raw);
        assert_eq!(p.image_width, Some(2048));
        assert_eq!(p.image_height, Some(1024));
        assert_eq!(p.image_bit_depth, Some(8));
    }

    #[test]
    fn classifies_archives_and_pointclouds() {
        assert_eq!(classify_by_name("logs.tar.gz").category, PreviewCategory::Archive);
        assert_eq!(classify_by_name("release.zip").category, PreviewCategory::Archive);
        assert_eq!(classify_by_name("scan.pcd").category, PreviewCategory::PointCloud);
        assert_eq!(classify_by_name("office_map.pgm").category, PreviewCategory::Image);
        assert!(classify_by_name("mic.pcm").is_raw_pcm);
    }
}
