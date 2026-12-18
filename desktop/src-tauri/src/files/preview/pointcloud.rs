use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;

/// Maximum rendered points sent to the WebGL2 GPU buffer (keeps 60fps silky on all GPUs).
pub const MAX_RENDER_POINTS: usize = 350_000;
/// Hard safety limit when decompressing PCL LZF payloads (prevents decompression bombs).
const MAX_LZF_DECOMPRESSED_BYTES: usize = 256 * 1024 * 1024;
/// Maximum raw point cloud file size accepted for in-app parsing.
pub const MAX_POINTCLOUD_FILE_BYTES: u64 = 256 * 1024 * 1024;
/// Maximum allowed binary point row stride in bytes (guards against malformed-header OOM).
const MAX_ROW_STRIDE: usize = 65_536;

fn read_lossy_line<R: BufRead>(reader: &mut R, raw_buf: &mut Vec<u8>) -> std::io::Result<Option<String>> {
    raw_buf.clear();
    let n = reader.read_until(b'\n', raw_buf)?;
    if n == 0 {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(raw_buf).into_owned()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointCloudBounds {
    pub min_x: f32,
    pub max_x: f32,
    pub min_y: f32,
    pub max_y: f32,
    pub min_z: f32,
    pub max_z: f32,
}

#[derive(Debug, Clone)]
pub struct PointCloudSummary {
    pub total_points: u32,
    pub rendered_points: u32,
    pub has_intensity: bool,
    pub has_rgb: bool,
    pub bounds: PointCloudBounds,
    pub intensity_min: f32,
    pub intensity_max: f32,
}

#[derive(Clone, Copy)]
struct PackedPoint {
    x: f32,
    y: f32,
    z: f32,
    intensity: f32,
    rgb: u32,
}

struct PointAccumulator {
    points: Vec<PackedPoint>,
    total_valid: u64,
    has_intensity: bool,
    has_rgb: bool,
    stride: usize,
    seen: usize,
}

impl PointAccumulator {
    fn new(expected_total: usize, has_intensity: bool, has_rgb: bool) -> Self {
        let stride = if expected_total > MAX_RENDER_POINTS {
            (expected_total + MAX_RENDER_POINTS - 1) / MAX_RENDER_POINTS
        } else {
            1
        };
        let cap = if expected_total > 0 {
            (expected_total / stride).min(MAX_RENDER_POINTS)
        } else {
            16_384
        };
        Self {
            points: Vec::with_capacity(cap),
            total_valid: 0,
            has_intensity,
            has_rgb,
            stride,
            seen: 0,
        }
    }

    #[inline]
    fn push(&mut self, x: f32, y: f32, z: f32, intensity: f32, rgb: u32) {
        if !x.is_finite() || !y.is_finite() || !z.is_finite() {
            return;
        }
        self.total_valid += 1;
        let idx = self.seen;
        self.seen += 1;
        if self.stride > 1 && idx % self.stride != 0 {
            return;
        }
        if self.points.len() >= MAX_RENDER_POINTS {
            // Dynamic decimation for streams with unknown initial count (e.g. XYZ ASCII):
            // compact existing points by 2x and double stride so distribution stays uniform.
            let mut write = 0usize;
            for read in (0..self.points.len()).step_by(2) {
                self.points[write] = self.points[read];
                write += 1;
            }
            self.points.truncate(write);
            self.stride = self.stride.saturating_mul(2);
            if idx % self.stride != 0 {
                return;
            }
        }
        let clean_inten = if intensity.is_finite() { intensity } else { 0.0 };
        self.points.push(PackedPoint {
            x,
            y,
            z,
            intensity: clean_inten,
            rgb,
        });
    }

    fn write_epc1(self, dst_path: &Path) -> AppResult<PointCloudSummary> {
        if self.points.is_empty() {
            return Err(AppError::InvalidInput("点云文件中没有有效的三维点数据".into()));
        }
        let mut min_x = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        let mut min_z = f32::INFINITY;
        let mut max_z = f32::NEG_INFINITY;
        let mut inten_min = f32::INFINITY;
        let mut inten_max = f32::NEG_INFINITY;

        for p in &self.points {
            if p.x < min_x { min_x = p.x; }
            if p.x > max_x { max_x = p.x; }
            if p.y < min_y { min_y = p.y; }
            if p.y > max_y { max_y = p.y; }
            if p.z < min_z { min_z = p.z; }
            if p.z > max_z { max_z = p.z; }
            if self.has_intensity {
                if p.intensity < inten_min { inten_min = p.intensity; }
                if p.intensity > inten_max { inten_max = p.intensity; }
            }
        }

        // Use robust P98 upper bound for intensity so a single retro-reflector spike never crushes contrast.
        if self.has_intensity && inten_max > inten_min {
            let mut sample: Vec<f32> = self
                .points
                .iter()
                .step_by((self.points.len() / 8192).max(1))
                .map(|p| p.intensity)
                .collect();
            sample.sort_by(|a, b| a.total_cmp(b));
            if sample.len() >= 20 {
                let p02 = sample[sample.len() / 50];
                let p98 = sample[(sample.len() * 98) / 100];
                if p98 > p02 {
                    inten_min = p02;
                    inten_max = p98;
                }
            }
        } else if !self.has_intensity {
            inten_min = 0.0;
            inten_max = 1.0;
        }

        let rendered_points = self.points.len() as u32;
        let total_points = (self.total_valid.min(u32::MAX as u64)) as u32;
        let flags: u32 = (if self.has_intensity { 1 } else { 0 }) | (if self.has_rgb { 2 } else { 0 });

        let file = std::fs::File::create(dst_path)?;
        let mut out = std::io::BufWriter::with_capacity(64 * 1024, file);
        // 64-byte fixed little-endian EPC1 header
        out.write_all(b"EPC1")?;
        out.write_all(&total_points.to_le_bytes())?;
        out.write_all(&rendered_points.to_le_bytes())?;
        out.write_all(&flags.to_le_bytes())?;
        out.write_all(&min_x.to_le_bytes())?;
        out.write_all(&max_x.to_le_bytes())?;
        out.write_all(&min_y.to_le_bytes())?;
        out.write_all(&max_y.to_le_bytes())?;
        out.write_all(&min_z.to_le_bytes())?;
        out.write_all(&max_z.to_le_bytes())?;
        out.write_all(&inten_min.to_le_bytes())?;
        out.write_all(&inten_max.to_le_bytes())?;
        out.write_all(&[0u8; 16])?; // reserved padding -> 64 bytes

        // Compact 20-byte per-point records
        for p in &self.points {
            out.write_all(&p.x.to_le_bytes())?;
            out.write_all(&p.y.to_le_bytes())?;
            out.write_all(&p.z.to_le_bytes())?;
            out.write_all(&p.intensity.to_le_bytes())?;
            out.write_all(&p.rgb.to_le_bytes())?;
        }
        out.flush()?;

        Ok(PointCloudSummary {
            total_points,
            rendered_points,
            has_intensity: self.has_intensity,
            has_rgb: self.has_rgb,
            bounds: PointCloudBounds {
                min_x,
                max_x,
                min_y,
                max_y,
                min_z,
                max_z,
            },
            intensity_min: inten_min,
            intensity_max: inten_max,
        })
    }
}

/// Parses `.pcd` (ascii / binary / binary_compressed), `.ply` (ascii / binary LE/BE),
/// or `.xyz` / `.xyzi` / `.pts` into a compact GPU-ready `EPC1` binary file.
pub fn parse_pointcloud_file_to_epc1(
    src_path: &Path,
    original_name: &str,
    dst_epc1_path: &Path,
) -> AppResult<PointCloudSummary> {
    let meta = std::fs::metadata(src_path)?;
    if meta.len() == 0 {
        return Err(AppError::InvalidInput("点云文件为空（0 字节）".into()));
    }
    if meta.len() > MAX_POINTCLOUD_FILE_BYTES {
        return Err(AppError::InvalidInput(format!(
            "点云文件超过内置解析上限（{} MB），建议转存后使用本机专业工具打开。",
            MAX_POINTCLOUD_FILE_BYTES / (1024 * 1024)
        )));
    }
    let lower = original_name.trim().to_ascii_lowercase();
    let acc = if lower.ends_with(".pcd") {
        parse_pcd(src_path)?
    } else if lower.ends_with(".ply") {
        parse_ply(src_path)?
    } else if lower.ends_with(".xyz") || lower.ends_with(".xyzi") || lower.ends_with(".pts") {
        parse_xyz(src_path, lower.ends_with(".pts"))?
    } else {
        // Fallback magic detection
        let mut head = [0u8; 32];
        let mut f = std::fs::File::open(src_path)?;
        let n = f.read(&mut head)?;
        if head[..n].starts_with(b"ply") {
            parse_ply(src_path)?
        } else if head[..n].starts_with(b"# .PCD") || head[..n].starts_with(b"VERSION") {
            parse_pcd(src_path)?
        } else {
            return Err(AppError::InvalidInput("暂不支持此点云文件格式".into()));
        }
    };
    acc.write_epc1(dst_epc1_path)
}

/* =========================== PCD Parser =========================== */

#[derive(Clone, Copy)]
struct PcdField {
    size: usize,
    ty: u8, // b'F', b'U', b'I'
    count: usize,
    offset: usize,
    is_pad: bool,
}

#[derive(Clone, Copy)]
enum RgbChannelKind {
    Float,
    U16,
    U8OrInt,
}

fn rgb_kind_from_pcd(ty: u8, size: usize) -> RgbChannelKind {
    if ty == b'F' {
        RgbChannelKind::Float
    } else if size == 2 && ty == b'U' {
        RgbChannelKind::U16
    } else {
        RgbChannelKind::U8OrInt
    }
}

fn parse_pcd(path: &Path) -> AppResult<PointAccumulator> {
    let mut file = std::fs::File::open(path)?;
    let mut reader = BufReader::new(&mut file);

    let mut fields: Vec<String> = Vec::new();
    let mut sizes: Vec<usize> = Vec::new();
    let mut types: Vec<u8> = Vec::new();
    let mut counts: Vec<usize> = Vec::new();
    let mut width: usize = 0;
    let mut height: usize = 1;
    let mut points_declared: usize = 0;
    let data_mode;

    let mut raw_line = Vec::with_capacity(256);
    loop {
        let Some(line) = read_lossy_line(&mut reader, &mut raw_line)? else {
            return Err(AppError::InvalidInput("PCD 文件头不完整（缺少 DATA 行）".into()));
        };
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(key) = parts.next() else { continue };
        match key.to_ascii_uppercase().as_str() {
            "FIELDS" => fields = parts.map(|s| s.to_ascii_lowercase()).collect(),
            "SIZE" => sizes = parts.filter_map(|s| s.parse::<usize>().ok()).collect(),
            "TYPE" => types = parts.filter_map(|s| s.as_bytes().first().copied().map(|b| b.to_ascii_uppercase())).collect(),
            "COUNT" => counts = parts.filter_map(|s| s.parse::<usize>().ok()).collect(),
            "WIDTH" => width = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0),
            "HEIGHT" => height = parts.next().and_then(|s| s.parse().ok()).unwrap_or(1),
            "POINTS" => points_declared = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0),
            "DATA" => {
                data_mode = parts.next().unwrap_or("").to_ascii_lowercase();
                break;
            }
            _ => {}
        }
    }

    if fields.is_empty() || fields.len() != sizes.len() || fields.len() != types.len() {
        return Err(AppError::InvalidInput("PCD 文件头字段定义无效".into()));
    }
    if counts.len() != fields.len() {
        counts = vec![1; fields.len()];
    }

    let expected_points = if points_declared > 0 {
        points_declared
    } else {
        width.saturating_mul(height)
    };

    let mut pcd_fields = Vec::with_capacity(fields.len());
    let mut row_stride = 0usize;
    let mut idx_x = None;
    let mut idx_y = None;
    let mut idx_z = None;
    let mut idx_i = None;
    let mut idx_rgb = None;
    let mut idx_r = None;
    let mut idx_g = None;
    let mut idx_b = None;

    for (i, name) in fields.iter().enumerate() {
        let f = PcdField {
            size: sizes[i],
            ty: types[i],
            count: counts[i],
            offset: row_stride,
            is_pad: name == "_",
        };
        row_stride = row_stride.saturating_add(f.size.saturating_mul(f.count));
        match name.as_str() {
            "x" => idx_x = Some(i),
            "y" => idx_y = Some(i),
            "z" => idx_z = Some(i),
            "intensity" | "reflectivity" | "i" => idx_i = Some(i),
            "rgb" | "rgba" => idx_rgb = Some(i),
            "r" | "red" => idx_r = Some(i),
            "g" | "green" => idx_g = Some(i),
            "b" | "blue" => idx_b = Some(i),
            _ => {}
        }
        pcd_fields.push(f);
    }

    let (ix, iy, iz) = match (idx_x, idx_y, idx_z) {
        (Some(x), Some(y), Some(z)) => (x, y, z),
        _ => return Err(AppError::InvalidInput("PCD 文件缺少 x / y / z 坐标字段".into())),
    };
    let has_split_rgb = idx_r.is_some() && idx_g.is_some() && idx_b.is_some();
    let has_rgb = idx_rgb.is_some() || has_split_rgb;
    let has_intensity = idx_i.is_some();

    let mut acc = PointAccumulator::new(expected_points, has_intensity, has_rgb);

    match data_mode.as_str() {
        "ascii" => {
            // Precompute column indices taking `count` (including `COUNT 0`) into account
            let mut col_starts = Vec::with_capacity(pcd_fields.len());
            let mut col = 0usize;
            for f in &pcd_fields {
                col_starts.push(col);
                col += f.count;
            }
            let cx = col_starts[ix];
            let cy = col_starts[iy];
            let cz = col_starts[iz];
            let ci = idx_i.map(|i| col_starts[i]);
            let crgb = idx_rgb.map(|i| (col_starts[i], pcd_fields[i].ty));
            let cr = idx_r.map(|i| (col_starts[i], rgb_kind_from_pcd(pcd_fields[i].ty, pcd_fields[i].size)));
            let cg = idx_g.map(|i| col_starts[i]);
            let cb = idx_b.map(|i| col_starts[i]);

            while let Some(row_line) = read_lossy_line(&mut reader, &mut raw_line)? {
                let s = row_line.trim();
                if !s.is_empty() && !s.starts_with('#') {
                    let cols: Vec<&str> = s.split_whitespace().collect();
                    if cols.len() > cx.max(cy).max(cz) {
                        let x = cols[cx].parse::<f32>().unwrap_or(f32::NAN);
                        let y = cols[cy].parse::<f32>().unwrap_or(f32::NAN);
                        let z = cols[cz].parse::<f32>().unwrap_or(f32::NAN);
                        let inten = ci
                            .and_then(|c| cols.get(c))
                            .and_then(|v| v.parse::<f32>().ok())
                            .unwrap_or(0.0);
                        let rgb = if let Some((c, ty)) = crgb {
                            cols.get(c)
                                .map(|v| parse_ascii_packed_rgb(v, ty))
                                .unwrap_or(0)
                        } else if let (Some((rc, rk)), Some(gc), Some(bc)) = (cr, cg, cb) {
                            let rv = cols.get(rc).and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
                            let gv = cols.get(gc).and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
                            let bv = cols.get(bc).and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
                            pack_rgb_typed(rv, gv, bv, rk)
                        } else {
                            0
                        };
                        acc.push(x, y, z, inten, rgb);
                    }
                }
            }
        }
        "binary" => {
            if row_stride == 0 || row_stride > MAX_ROW_STRIDE {
                return Err(AppError::InvalidInput(format!(
                    "PCD 二进制行宽异常（{row_stride} 字节）"
                )));
            }
            let fx = pcd_fields[ix];
            let fy = pcd_fields[iy];
            let fz = pcd_fields[iz];
            let fi = idx_i.map(|i| pcd_fields[i]);
            let frgb = idx_rgb.map(|i| pcd_fields[i]);
            let fr = idx_r.map(|i| pcd_fields[i]);
            let fg = idx_g.map(|i| pcd_fields[i]);
            let fb = idx_b.map(|i| pcd_fields[i]);

            let batch_pts = (256 * 1024 / row_stride).clamp(1, 4096);
            let mut buf = vec![0u8; row_stride * batch_pts];
            let mut leftover = 0usize;
            let mut processed = 0usize;

            loop {
                let n = reader.read(&mut buf[leftover..])?;
                let avail = leftover + n;
                let full_pts = avail / row_stride;
                for p in 0..full_pts {
                    if expected_points > 0 && processed >= expected_points {
                        break;
                    }
                    let slice = &buf[p * row_stride..(p + 1) * row_stride];
                    let x = read_le_field_f32(slice, fx);
                    let y = read_le_field_f32(slice, fy);
                    let z = read_le_field_f32(slice, fz);
                    let inten = fi.map(|f| read_le_field_f32(slice, f)).unwrap_or(0.0);
                    let rgb = read_pcd_rgb(slice, frgb, fr, fg, fb);
                    acc.push(x, y, z, inten, rgb);
                    processed += 1;
                }
                let consumed = full_pts * row_stride;
                leftover = avail - consumed;
                if leftover > 0 {
                    buf.copy_within(consumed..avail, 0);
                }
                if n == 0 || (expected_points > 0 && processed >= expected_points) {
                    break;
                }
            }
        }
        "binary_compressed" => {
            let mut hdr = [0u8; 8];
            reader
                .read_exact(&mut hdr)
                .map_err(|e| AppError::InvalidInput(format!("读取 PCD 压缩头失败: {e}")))?;
            let compressed_size = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as usize;
            let uncompressed_size = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as usize;
            if uncompressed_size == 0 || uncompressed_size > MAX_LZF_DECOMPRESSED_BYTES {
                return Err(AppError::InvalidInput(
                    "PCD binary_compressed 解压体积超限或异常".into(),
                ));
            }
            if compressed_size > MAX_POINTCLOUD_FILE_BYTES as usize {
                return Err(AppError::InvalidInput("PCD 压缩段体积异常".into()));
            }
            let mut comp = vec![0u8; compressed_size];
            reader
                .read_exact(&mut comp)
                .map_err(|e| AppError::InvalidInput(format!("读取 PCD 压缩体失败: {e}")))?;
            let raw = lzf_decompress(&comp, uncompressed_size)?;

            // PCL `PCDWriter::writeBinaryCompressed` stores fields in COLUMN-MAJOR order
            // and omits `_` padding fields in the compressed payload!
            let non_pad_stride: usize = pcd_fields
                .iter()
                .filter(|f| !f.is_pad)
                .map(|f| f.size.saturating_mul(f.count))
                .sum();
            let npts = if expected_points > 0 {
                expected_points
            } else if non_pad_stride > 0 && raw.len() % non_pad_stride == 0 {
                raw.len() / non_pad_stride
            } else if row_stride > 0 {
                raw.len() / row_stride
            } else {
                0
            };

            let build_col_offsets = |skip_pad: bool| -> (Vec<usize>, usize) {
                let mut offsets = Vec::with_capacity(pcd_fields.len());
                let mut off = 0usize;
                for f in &pcd_fields {
                    offsets.push(off);
                    if !(skip_pad && f.is_pad) {
                        off = off.saturating_add(npts.saturating_mul(f.size.saturating_mul(f.count)));
                    }
                }
                (offsets, off)
            };

            // PCL standard omits `_` padding fields; if full layout fits exact raw len and skip_pad doesn't, use full.
            let (col_offsets, _) = {
                let (off_no_pad, end_no_pad) = build_col_offsets(true);
                let (off_all, end_all) = build_col_offsets(false);
                let has_pad = pcd_fields.iter().any(|f| f.is_pad);
                if has_pad && end_no_pad <= raw.len() && (end_all > raw.len() || end_no_pad == raw.len()) {
                    (off_no_pad, end_no_pad)
                } else if end_all <= raw.len() {
                    (off_all, end_all)
                } else if end_no_pad <= raw.len() {
                    (off_no_pad, end_no_pad)
                } else {
                    return Err(AppError::InvalidInput(
                        "PCD binary_compressed 数据长度与点数不匹配".into(),
                    ));
                }
            };

            let read_col = |field_idx: usize, pt_idx: usize| -> &[u8] {
                let f = pcd_fields[field_idx];
                if f.size == 0 || f.count == 0 {
                    return &[];
                }
                let step = f.size * f.count;
                let base = col_offsets[field_idx] + pt_idx * step;
                if base + f.size <= raw.len() {
                    &raw[base..base + f.size]
                } else {
                    &[]
                }
            };

            for p in 0..npts {
                let x = decode_le_f32(read_col(ix, p), pcd_fields[ix].ty);
                let y = decode_le_f32(read_col(iy, p), pcd_fields[iy].ty);
                let z = decode_le_f32(read_col(iz, p), pcd_fields[iz].ty);
                let inten = idx_i
                    .map(|i| decode_le_f32(read_col(i, p), pcd_fields[i].ty))
                    .unwrap_or(0.0);
                let rgb = if let Some(i) = idx_rgb {
                    decode_le_packed_rgb(read_col(i, p))
                } else if let (Some(ri), Some(gi), Some(bi)) = (idx_r, idx_g, idx_b) {
                    let rv = decode_le_f32(read_col(ri, p), pcd_fields[ri].ty);
                    let gv = decode_le_f32(read_col(gi, p), pcd_fields[gi].ty);
                    let bv = decode_le_f32(read_col(bi, p), pcd_fields[bi].ty);
                    pack_rgb_typed(rv, gv, bv, rgb_kind_from_pcd(pcd_fields[ri].ty, pcd_fields[ri].size))
                } else {
                    0
                };
                acc.push(x, y, z, inten, rgb);
            }
        }
        other => {
            return Err(AppError::InvalidInput(format!("不支持的 PCD DATA 模式: {other}")));
        }
    }

    Ok(acc)
}

/// Pure-Rust LZF decompressor matching PCL's `pcl::lzfDecompress`.
pub fn lzf_decompress(input: &[u8], expected_len: usize) -> AppResult<Vec<u8>> {
    let mut out = Vec::with_capacity(expected_len);
    let mut ip = 0usize;
    while ip < input.len() {
        let ctrl = input[ip] as usize;
        ip += 1;
        if ctrl < 32 {
            let lit_len = ctrl + 1;
            if ip + lit_len > input.len() || out.len() + lit_len > expected_len + 64 {
                return Err(AppError::InvalidInput("PCD LZF 字面量段越界".into()));
            }
            out.extend_from_slice(&input[ip..ip + lit_len]);
            ip += lit_len;
        } else {
            let mut len = ctrl >> 5;
            if len == 7 {
                if ip >= input.len() {
                    return Err(AppError::InvalidInput("PCD LZF 扩展长度越界".into()));
                }
                len += input[ip] as usize;
                ip += 1;
            }
            len += 2;
            if ip >= input.len() {
                return Err(AppError::InvalidInput("PCD LZF 回溯偏移越界".into()));
            }
            let offset = ((ctrl & 0x1f) << 8) + (input[ip] as usize) + 1;
            ip += 1;
            if offset > out.len() || out.len() + len > expected_len + 64 {
                return Err(AppError::InvalidInput("PCD LZF 字典引用越界".into()));
            }
            let start = out.len() - offset;
            for k in 0..len {
                let b = out[start + k];
                out.push(b);
            }
        }
    }
    Ok(out)
}

fn read_le_field_f32(row: &[u8], f: PcdField) -> f32 {
    if f.offset + f.size > row.len() {
        return 0.0;
    }
    decode_le_f32(&row[f.offset..f.offset + f.size], f.ty)
}

fn decode_le_f32(b: &[u8], ty: u8) -> f32 {
    match (ty, b.len()) {
        (b'F', 4) => f32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        (b'F', 8) => f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) as f32,
        (b'U', 1) => b[0] as f32,
        (b'U', 2) => u16::from_le_bytes([b[0], b[1]]) as f32,
        (b'U', 4) => u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32,
        (b'U', 8) => u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) as f32,
        (b'I', 1) => (b[0] as i8) as f32,
        (b'I', 2) => i16::from_le_bytes([b[0], b[1]]) as f32,
        (b'I', 4) => i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32,
        (b'I', 8) => i64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) as f32,
        _ => 0.0,
    }
}

fn decode_le_packed_rgb(b: &[u8]) -> u32 {
    if b.len() >= 4 {
        u32::from_le_bytes([b[0], b[1], b[2], b[3]]) & 0x00FF_FFFF
    } else if b.len() == 3 {
        ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | (b[2] as u32)
    } else {
        0
    }
}

fn read_pcd_rgb(
    row: &[u8],
    frgb: Option<PcdField>,
    fr: Option<PcdField>,
    fg: Option<PcdField>,
    fb: Option<PcdField>,
) -> u32 {
    if let Some(f) = frgb {
        if f.offset + f.size <= row.len() {
            return decode_le_packed_rgb(&row[f.offset..f.offset + f.size]);
        }
    }
    if let (Some(rf), Some(gf), Some(bf)) = (fr, fg, fb) {
        return pack_rgb_typed(
            read_le_field_f32(row, rf),
            read_le_field_f32(row, gf),
            read_le_field_f32(row, bf),
            rgb_kind_from_pcd(rf.ty, rf.size),
        );
    }
    0
}

fn parse_ascii_packed_rgb(tok: &str, ty: u8) -> u32 {
    if ty == b'F' {
        tok.parse::<f32>()
            .map(|f| f.to_bits() & 0x00FF_FFFF)
            .unwrap_or(0)
    } else {
        tok.parse::<u32>().map(|v| v & 0x00FF_FFFF).unwrap_or(0)
    }
}

/// Packs split R/G/B channels using the declared field type so integer `uchar` `(1, 1, 1)`
/// is NEVER mis-scaled to `(255, 255, 255)`.
fn pack_rgb_typed(r: f32, g: f32, b: f32, kind: RgbChannelKind) -> u32 {
    let (rb, gb, bb) = match kind {
        RgbChannelKind::Float => {
            let scale = if r >= 0.0 && g >= 0.0 && b >= 0.0 && r <= 1.0 && g <= 1.0 && b <= 1.0 {
                255.0
            } else {
                1.0
            };
            (
                (r * scale).round().clamp(0.0, 255.0) as u32,
                (g * scale).round().clamp(0.0, 255.0) as u32,
                (b * scale).round().clamp(0.0, 255.0) as u32,
            )
        }
        RgbChannelKind::U16 => (
            (r / 257.0).round().clamp(0.0, 255.0) as u32,
            (g / 257.0).round().clamp(0.0, 255.0) as u32,
            (b / 257.0).round().clamp(0.0, 255.0) as u32,
        ),
        RgbChannelKind::U8OrInt => (
            r.round().clamp(0.0, 255.0) as u32,
            g.round().clamp(0.0, 255.0) as u32,
            b.round().clamp(0.0, 255.0) as u32,
        ),
    };
    (rb << 16) | (gb << 8) | bb
}

/* =========================== PLY Parser =========================== */

#[derive(Clone, Copy)]
enum PlyType {
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    I64,
    U64,
    F32,
    F64,
}

impl PlyType {
    fn from_str(s: &str) -> Option<Self> {
        match s {
            "char" | "int8" => Some(Self::I8),
            "uchar" | "uint8" => Some(Self::U8),
            "short" | "int16" => Some(Self::I16),
            "ushort" | "uint16" => Some(Self::U16),
            "int" | "int32" => Some(Self::I32),
            "uint" | "uint32" => Some(Self::U32),
            "long" | "int64" => Some(Self::I64),
            "ulong" | "uint64" => Some(Self::U64),
            "float" | "float32" => Some(Self::F32),
            "double" | "float64" => Some(Self::F64),
            _ => None,
        }
    }
    fn size(self) -> usize {
        match self {
            Self::I8 | Self::U8 => 1,
            Self::I16 | Self::U16 => 2,
            Self::I32 | Self::U32 | Self::F32 => 4,
            Self::I64 | Self::U64 | Self::F64 => 8,
        }
    }
    fn rgb_kind(self) -> RgbChannelKind {
        match self {
            Self::F32 | Self::F64 => RgbChannelKind::Float,
            Self::U16 => RgbChannelKind::U16,
            _ => RgbChannelKind::U8OrInt,
        }
    }
    fn read(self, b: &[u8], little: bool) -> f32 {
        match self {
            Self::I8 => (b[0] as i8) as f32,
            Self::U8 => b[0] as f32,
            Self::I16 => (if little { i16::from_le_bytes([b[0], b[1]]) } else { i16::from_be_bytes([b[0], b[1]]) }) as f32,
            Self::U16 => (if little { u16::from_le_bytes([b[0], b[1]]) } else { u16::from_be_bytes([b[0], b[1]]) }) as f32,
            Self::I32 => (if little { i32::from_le_bytes([b[0], b[1], b[2], b[3]]) } else { i32::from_be_bytes([b[0], b[1], b[2], b[3]]) }) as f32,
            Self::U32 => (if little { u32::from_le_bytes([b[0], b[1], b[2], b[3]]) } else { u32::from_be_bytes([b[0], b[1], b[2], b[3]]) }) as f32,
            Self::I64 => (if little { i64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) } else { i64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) }) as f32,
            Self::U64 => (if little { u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) } else { u64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) }) as f32,
            Self::F32 => if little { f32::from_le_bytes([b[0], b[1], b[2], b[3]]) } else { f32::from_be_bytes([b[0], b[1], b[2], b[3]]) },
            Self::F64 => (if little { f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) } else { f64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]) }) as f32,
        }
    }
}

fn parse_ply(path: &Path) -> AppResult<PointAccumulator> {
    let mut file = std::fs::File::open(path)?;
    let mut reader = BufReader::new(&mut file);

    let mut format = String::new();
    let mut vertex_count = 0usize;
    let mut in_vertex = false;
    let mut props: Vec<(String, PlyType, usize)> = Vec::new();
    let mut row_stride = 0usize;
    let mut saw_other_element_before_vertex = false;

    let mut raw_line = Vec::with_capacity(256);
    loop {
        let Some(line) = read_lossy_line(&mut reader, &mut raw_line)? else {
            return Err(AppError::InvalidInput("PLY 文件头缺少 end_header".into()));
        };
        let trimmed = line.trim();
        if trimmed == "end_header" {
            break;
        }
        let tokens: Vec<&str> = trimmed.split_whitespace().collect();
        if tokens.is_empty() || tokens[0] == "comment" || tokens[0] == "ply" {
            continue;
        }
        match tokens[0] {
            "format" if tokens.len() >= 2 => {
                format = tokens[1].to_ascii_lowercase();
            }
            "element" if tokens.len() >= 3 => {
                let elem_count = tokens[2].parse::<usize>().unwrap_or(0);
                if tokens[1] == "vertex" {
                    in_vertex = true;
                    vertex_count = elem_count;
                } else {
                    // Only reject non-empty elements declared before `vertex`
                    if !in_vertex && vertex_count == 0 && elem_count > 0 {
                        saw_other_element_before_vertex = true;
                    }
                    in_vertex = false;
                }
            }
            "property" if in_vertex && tokens.len() >= 3 => {
                if tokens[1] == "list" {
                    return Err(AppError::InvalidInput("暂不支持含变长 list 属性的 PLY vertex 元素".into()));
                }
                let Some(ty) = PlyType::from_str(tokens[1]) else {
                    return Err(AppError::InvalidInput(format!(
                        "PLY 包含暂不支持的顶点属性类型: {}",
                        tokens[1]
                    )));
                };
                props.push((tokens[2].to_ascii_lowercase(), ty, row_stride));
                row_stride = row_stride.saturating_add(ty.size());
            }
            _ => {}
        }
    }

    if saw_other_element_before_vertex || vertex_count == 0 || props.is_empty() {
        return Err(AppError::InvalidInput("PLY 文件缺少标准 vertex 点云数据".into()));
    }

    let find = |names: &[&str]| props.iter().position(|(n, _, _)| names.contains(&n.as_str()));
    let (ix, iy, iz) = match (find(&["x"]), find(&["y"]), find(&["z"])) {
        (Some(x), Some(y), Some(z)) => (x, y, z),
        _ => return Err(AppError::InvalidInput("PLY vertex 缺少 x/y/z 字段".into())),
    };
    let ii = find(&["intensity", "scalar_intensity", "reflectivity", "i"]);
    let ir = find(&["red", "r", "diffuse_red"]);
    let ig = find(&["green", "g", "diffuse_green"]);
    let ib = find(&["blue", "b", "diffuse_blue"]);
    let has_rgb = ir.is_some() && ig.is_some() && ib.is_some();

    let mut acc = PointAccumulator::new(vertex_count, ii.is_some(), has_rgb);

    if format == "ascii" {
        let rgb_kind = ir.map(|i| props[i].1.rgb_kind()).unwrap_or(RgbChannelKind::U8OrInt);
        for _ in 0..vertex_count {
            let Some(row) = read_lossy_line(&mut reader, &mut raw_line)? else {
                break;
            };
            let cols: Vec<&str> = row.split_whitespace().collect();
            if cols.len() <= ix.max(iy).max(iz) {
                continue;
            }
            let x = cols[ix].parse::<f32>().unwrap_or(f32::NAN);
            let y = cols[iy].parse::<f32>().unwrap_or(f32::NAN);
            let z = cols[iz].parse::<f32>().unwrap_or(f32::NAN);
            let inten = ii
                .and_then(|c| cols.get(c))
                .and_then(|v| v.parse::<f32>().ok())
                .unwrap_or(0.0);
            let rgb = if let (Some(rc), Some(gc), Some(bc)) = (ir, ig, ib) {
                pack_rgb_typed(
                    cols.get(rc).and_then(|v| v.parse().ok()).unwrap_or(0.0),
                    cols.get(gc).and_then(|v| v.parse().ok()).unwrap_or(0.0),
                    cols.get(bc).and_then(|v| v.parse().ok()).unwrap_or(0.0),
                    rgb_kind,
                )
            } else {
                0
            };
            acc.push(x, y, z, inten, rgb);
        }
    } else if format == "binary_little_endian" || format == "binary_big_endian" {
        if row_stride == 0 || row_stride > MAX_ROW_STRIDE {
            return Err(AppError::InvalidInput(format!(
                "PLY 二进制行宽异常（{row_stride} 字节）"
            )));
        }
        let little = format == "binary_little_endian";
        let pick = |i: usize| (props[i].1, props[i].2);
        let px = pick(ix);
        let py = pick(iy);
        let pz = pick(iz);
        let pi = ii.map(pick);
        let pr = ir.map(pick);
        let pg = ig.map(pick);
        let pb = ib.map(pick);

        let batch = (256 * 1024 / row_stride).clamp(1, 4096);
        let mut buf = vec![0u8; row_stride * batch];
        let mut leftover = 0usize;
        let mut done = 0usize;
        while done < vertex_count {
            let n = reader.read(&mut buf[leftover..])?;
            let avail = leftover + n;
            let full = (avail / row_stride).min(vertex_count - done);
            for k in 0..full {
                let sl = &buf[k * row_stride..(k + 1) * row_stride];
                let x = px.0.read(&sl[px.1..px.1 + px.0.size()], little);
                let y = py.0.read(&sl[py.1..py.1 + py.0.size()], little);
                let z = pz.0.read(&sl[pz.1..pz.1 + pz.0.size()], little);
                let inten = pi
                    .map(|p| p.0.read(&sl[p.1..p.1 + p.0.size()], little))
                    .unwrap_or(0.0);
                let rgb = if let (Some(rf), Some(gf), Some(bf)) = (pr, pg, pb) {
                    pack_rgb_typed(
                        rf.0.read(&sl[rf.1..rf.1 + rf.0.size()], little),
                        gf.0.read(&sl[gf.1..gf.1 + gf.0.size()], little),
                        bf.0.read(&sl[bf.1..bf.1 + bf.0.size()], little),
                        rf.0.rgb_kind(),
                    )
                } else {
                    0
                };
                acc.push(x, y, z, inten, rgb);
            }
            done += full;
            let consumed = full * row_stride;
            leftover = avail - consumed;
            if leftover > 0 {
                buf.copy_within(consumed..avail, 0);
            }
            if n == 0 {
                break;
            }
        }
    } else {
        return Err(AppError::InvalidInput(format!("不支持的 PLY 格式: {format}")));
    }

    Ok(acc)
}

/* =========================== XYZ / PTS Parser =========================== */

fn parse_xyz(path: &Path, is_pts: bool) -> AppResult<PointAccumulator> {
    let file = std::fs::File::open(path)?;
    let mut reader = BufReader::new(file);
    let mut acc = PointAccumulator::new(0, false, false);
    let mut detected_cols = 0usize;
    let mut six_col_is_normals = false;
    let mut rgb_float_normalized = false;
    let mut sample_rows: Vec<Vec<f32>> = Vec::new();
    let mut raw_line = Vec::with_capacity(256);

    let push_row = |acc: &mut PointAccumulator,
                    nums: &[f32],
                    is_pts: bool,
                    six_col_is_normals: bool,
                    rgb_float_normalized: bool| {
        let x = nums[0];
        let y = nums[1];
        let z = nums[2];
        let rgb_kind = if rgb_float_normalized {
            RgbChannelKind::Float
        } else {
            RgbChannelKind::U8OrInt
        };
        let (inten, rgb) = if nums.len() == 4 {
            (nums[3], 0)
        } else if nums.len() == 6 {
            if six_col_is_normals {
                (0.0, 0)
            } else {
                (0.0, pack_rgb_typed(nums[3], nums[4], nums[5], rgb_kind))
            }
        } else if nums.len() >= 7 {
            if is_pts {
                // Standard Leica / CloudCompare `.pts`: X Y Z Intensity R G B
                (nums[3], pack_rgb_typed(nums[4], nums[5], nums[6], rgb_kind))
            } else {
                // `.xyz` 7-col: X Y Z R G B Intensity (unless col3 is negative or >255)
                if nums[3] < 0.0 || nums[3] > 255.0 {
                    (nums[3], pack_rgb_typed(nums[4], nums[5], nums[6], rgb_kind))
                } else {
                    (nums[6], pack_rgb_typed(nums[3], nums[4], nums[5], rgb_kind))
                }
            }
        } else {
            (0.0, 0)
        };
        acc.push(x, y, z, inten, rgb);
    };

    while let Some(line) = read_lossy_line(&mut reader, &mut raw_line)? {
        let s = line.trim();
        if s.is_empty() || s.starts_with('#') || s.starts_with("//") {
            continue;
        }
        let nums: Vec<f32> = s
            .split(|c: char| c.is_whitespace() || c == ',')
            .filter(|t| !t.is_empty())
            .filter_map(|t| t.parse::<f32>().ok())
            .collect();
        if nums.len() < 3 {
            continue; // skip `.pts` point-count header line
        }

        // Probe first 32 valid rows to reliably distinguish `X Y Z Nx Ny Nz` normals from RGB,
        // and `[0, 1]` float RGB from `[0, 255]` integer RGB.
        if detected_cols == 0 && sample_rows.len() < 32 {
            sample_rows.push(nums);
            continue;
        }
        if detected_cols == 0 {
            finalize_xyz_schema(
                &sample_rows,
                is_pts,
                &mut detected_cols,
                &mut six_col_is_normals,
                &mut rgb_float_normalized,
                &mut acc,
            );
            for row in sample_rows.drain(..) {
                push_row(&mut acc, &row, is_pts, six_col_is_normals, rgb_float_normalized);
            }
        }
        push_row(&mut acc, &nums, is_pts, six_col_is_normals, rgb_float_normalized);
    }

    if detected_cols == 0 && !sample_rows.is_empty() {
        finalize_xyz_schema(
            &sample_rows,
            is_pts,
            &mut detected_cols,
            &mut six_col_is_normals,
            &mut rgb_float_normalized,
            &mut acc,
        );
        for row in sample_rows.drain(..) {
            push_row(&mut acc, &row, is_pts, six_col_is_normals, rgb_float_normalized);
        }
    }

    Ok(acc)
}

fn finalize_xyz_schema(
    samples: &[Vec<f32>],
    is_pts: bool,
    detected_cols: &mut usize,
    six_col_is_normals: &mut bool,
    rgb_float_normalized: &mut bool,
    acc: &mut PointAccumulator,
) {
    let cols = samples.first().map(|r| r.len()).unwrap_or(3);
    *detected_cols = cols;
    if cols == 6 {
        // Any negative value in columns 3..6 means normals (`Nx Ny Nz`), not RGB!
        let has_neg = samples
            .iter()
            .any(|r| r.len() >= 6 && (r[3] < 0.0 || r[4] < 0.0 || r[5] < 0.0));
        *six_col_is_normals = has_neg;
        if !has_neg {
            let max_c = samples
                .iter()
                .filter(|r| r.len() >= 6)
                .flat_map(|r| [r[3], r[4], r[5]])
                .fold(0.0f32, f32::max);
            let has_frac = samples.iter().any(|r| {
                r.len() >= 6 && [r[3], r[4], r[5]].iter().any(|v| v.fract().abs() > 1e-4)
            });
            *rgb_float_normalized = max_c <= 1.0 && has_frac;
            acc.has_rgb = true;
        }
    } else if cols == 4 {
        acc.has_intensity = true;
    } else if cols >= 7 {
        acc.has_intensity = true;
        acc.has_rgb = true;
        let (r0, r1, r2) = if is_pts { (4, 5, 6) } else { (3, 4, 5) };
        let max_c = samples
            .iter()
            .filter(|r| r.len() >= 7)
            .flat_map(|r| [r[r0], r[r1], r[r2]])
            .fold(0.0f32, f32::max);
        let has_frac = samples.iter().any(|r| {
            r.len() >= 7 && [r[r0], r[r1], r[r2]].iter().any(|v| v.fract().abs() > 1e-4)
        });
        *rgb_float_normalized = max_c <= 1.0 && has_frac;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pcd_ascii_with_intensity_and_filters_nan() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("scan.pcd");
        let dst = tmp.path().join("scan.epc1");
        std::fs::write(
            &src,
            "\
# .PCD v0.7
VERSION 0.7
FIELDS x y z intensity
SIZE 4 4 4 4
TYPE F F F F
COUNT 1 1 1 1
WIDTH 4
HEIGHT 1
POINTS 4
DATA ascii
0.0 0.0 0.0 10.0
1.0 2.0 3.0 80.0
nan nan nan 0.0
-1.5 0.5 2.0 50.0
",
        )
        .unwrap();

        let sum = parse_pointcloud_file_to_epc1(&src, "scan.pcd", &dst).unwrap();
        assert_eq!(sum.total_points, 3);
        assert_eq!(sum.rendered_points, 3);
        assert!(sum.has_intensity);
        assert!(!sum.has_rgb);
        assert!((sum.bounds.min_x - (-1.5)).abs() < 1e-5);
        assert!((sum.bounds.max_z - 3.0).abs() < 1e-5);

        let raw = std::fs::read(&dst).unwrap();
        assert_eq!(&raw[0..4], b"EPC1");
        assert_eq!(raw.len(), 64 + 3 * 20);
    }

    #[test]
    fn parses_pcd_binary_compressed_with_lzf() {
        // Compress a 2-point column-major PCD payload using literal LZF chunks
        let mut raw_cols = Vec::new();
        for v in [1.0f32, 2.0f32] { raw_cols.extend_from_slice(&v.to_le_bytes()); } // x
        for v in [3.0f32, 4.0f32] { raw_cols.extend_from_slice(&v.to_le_bytes()); } // y
        for v in [5.0f32, 6.0f32] { raw_cols.extend_from_slice(&v.to_le_bytes()); } // z
        // LZF literal run: ctrl = len - 1 (24 bytes < 32)
        let mut comp = vec![(raw_cols.len() - 1) as u8];
        comp.extend_from_slice(&raw_cols);

        let mut file_bytes = b"VERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA binary_compressed\n".to_vec();
        file_bytes.extend_from_slice(&(comp.len() as u32).to_le_bytes());
        file_bytes.extend_from_slice(&(raw_cols.len() as u32).to_le_bytes());
        file_bytes.extend_from_slice(&comp);

        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("comp.pcd");
        let dst = tmp.path().join("comp.epc1");
        std::fs::write(&src, file_bytes).unwrap();

        let sum = parse_pointcloud_file_to_epc1(&src, "comp.pcd", &dst).unwrap();
        assert_eq!(sum.rendered_points, 2);
        assert!((sum.bounds.min_x - 1.0).abs() < 1e-5);
        assert!((sum.bounds.max_z - 6.0).abs() < 1e-5);
    }

    #[test]
    fn parses_ply_binary_little_endian_with_rgb() {
        let mut bytes = b"ply\nformat binary_little_endian 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n".to_vec();
        for (x, y, z, r, g, b) in [(0.0f32, 1.0f32, 2.0f32, 255u8, 128u8, 0u8), (3.0, 4.0, 5.0, 10, 20, 30)] {
            bytes.extend_from_slice(&x.to_le_bytes());
            bytes.extend_from_slice(&y.to_le_bytes());
            bytes.extend_from_slice(&z.to_le_bytes());
            bytes.push(r);
            bytes.push(g);
            bytes.push(b);
        }
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("cloud.ply");
        let dst = tmp.path().join("cloud.epc1");
        std::fs::write(&src, bytes).unwrap();

        let sum = parse_pointcloud_file_to_epc1(&src, "cloud.ply", &dst).unwrap();
        assert_eq!(sum.rendered_points, 2);
        assert!(sum.has_rgb);
        assert!((sum.bounds.max_x - 3.0).abs() < 1e-5);
    }

    #[test]
    fn parses_xyz_with_comments_and_rgb() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("pts.xyz");
        let dst = tmp.path().join("pts.epc1");
        std::fs::write(&src, "# sample xyz\n1.0 2.0 3.0 200 100 50\n4.0, 5.0, 6.0, 10, 20, 30\n").unwrap();
        let sum = parse_pointcloud_file_to_epc1(&src, "pts.xyz", &dst).unwrap();
        assert_eq!(sum.rendered_points, 2);
        assert!(sum.has_rgb);
    }

    #[test]
    fn preserves_dark_uchar_rgb_without_scaling_to_white() {
        let mut bytes = b"ply\nformat binary_little_endian 1.0\nelement camera 0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n".to_vec();
        bytes.extend_from_slice(&1.0f32.to_le_bytes());
        bytes.extend_from_slice(&2.0f32.to_le_bytes());
        bytes.extend_from_slice(&3.0f32.to_le_bytes());
        bytes.extend_from_slice(&[1u8, 1u8, 1u8]); // near-black must stay (1,1,1), NOT (255,255,255)

        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("dark.ply");
        let dst = tmp.path().join("dark.epc1");
        std::fs::write(&src, bytes).unwrap();
        let sum = parse_pointcloud_file_to_epc1(&src, "dark.ply", &dst).unwrap();
        assert_eq!(sum.rendered_points, 1);
        let epc = std::fs::read(&dst).unwrap();
        let rgb = u32::from_le_bytes([epc[80], epc[81], epc[82], epc[83]]);
        assert_eq!(rgb, 0x0001_0101);
    }

    #[test]
    fn parses_pcl_binary_compressed_omitting_underscore_padding_and_non_utf8_comment() {
        let mut raw_cols = Vec::new();
        for v in [1.0f32, 2.0f32] { raw_cols.extend_from_slice(&v.to_le_bytes()); } // x
        for v in [3.0f32, 4.0f32] { raw_cols.extend_from_slice(&v.to_le_bytes()); } // y
        for v in [5.0f32, 6.0f32] { raw_cols.extend_from_slice(&v.to_le_bytes()); } // z
        for v in [12.0f32, 88.0f32] { raw_cols.extend_from_slice(&v.to_le_bytes()); } // intensity (no `_` pad bytes!)
        let mut comp = vec![(raw_cols.len() - 1) as u8];
        comp.extend_from_slice(&raw_cols);

        // Include raw GBK bytes inside `#` comment to verify lossy header decoding never fails
        let mut file_bytes = Vec::new();
        file_bytes.extend_from_slice(b"# \xd6\xd0\xce\xc4 comment\n");
        file_bytes.extend_from_slice(
            b"VERSION 0.7\nFIELDS x y z _ intensity\nSIZE 4 4 4 4 4\nTYPE F F F U F\nCOUNT 1 1 1 1 1\nWIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA binary_compressed\n",
        );
        file_bytes.extend_from_slice(&(comp.len() as u32).to_le_bytes());
        file_bytes.extend_from_slice(&(raw_cols.len() as u32).to_le_bytes());
        file_bytes.extend_from_slice(&comp);

        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("pcl_pad.pcd");
        let dst = tmp.path().join("pcl_pad.epc1");
        std::fs::write(&src, file_bytes).unwrap();

        let sum = parse_pointcloud_file_to_epc1(&src, "pcl_pad.pcd", &dst).unwrap();
        assert_eq!(sum.rendered_points, 2);
        assert!(sum.has_intensity);
        assert!((sum.bounds.max_z - 6.0).abs() < 1e-5);
    }

    #[test]
    fn parses_leica_pts_7_column_and_rejects_normals_as_rgb_and_huge_stride() {
        let tmp = tempfile::tempdir().unwrap();
        // 1. Leica `.pts`: X Y Z Intensity R G B
        let pts_src = tmp.path().join("leica.pts");
        let pts_dst = tmp.path().join("leica.epc1");
        std::fs::write(&pts_src, "1\n1.0 2.0 3.0 99 10 20 30\n").unwrap();
        let sum = parse_pointcloud_file_to_epc1(&pts_src, "leica.pts", &pts_dst).unwrap();
        assert!(sum.has_intensity && sum.has_rgb);
        let epc = std::fs::read(&pts_dst).unwrap();
        let inten = f32::from_le_bytes([epc[76], epc[77], epc[78], epc[79]]);
        let rgb = u32::from_le_bytes([epc[80], epc[81], epc[82], epc[83]]);
        assert!((inten - 99.0).abs() < 1e-5);
        assert_eq!(rgb, (10 << 16) | (20 << 8) | 30);

        // 2. 6-column XYZ + negative normals must NOT be treated as RGB
        let nrm_src = tmp.path().join("normals.xyz");
        let nrm_dst = tmp.path().join("normals.epc1");
        std::fs::write(&nrm_src, "1.0 2.0 3.0 -0.5 0.0 0.866\n").unwrap();
        let nrm_sum = parse_pointcloud_file_to_epc1(&nrm_src, "normals.xyz", &nrm_dst).unwrap();
        assert!(!nrm_sum.has_rgb);

        // 3. Huge row_stride rejected cleanly without OOM
        let bad_src = tmp.path().join("huge.pcd");
        let bad_dst = tmp.path().join("huge.epc1");
        std::fs::write(
            &bad_src,
            "VERSION 0.7\nFIELDS x y z junk\nSIZE 4 4 4 4\nTYPE F F F U\nCOUNT 1 1 1 999999\nWIDTH 1\nHEIGHT 1\nPOINTS 1\nDATA binary\n1234",
        )
        .unwrap();
        assert!(parse_pointcloud_file_to_epc1(&bad_src, "huge.pcd", &bad_dst).is_err());

        // 4. Empty 0-byte point cloud returns clear error
        let empty_src = tmp.path().join("empty.pcd");
        let empty_dst = tmp.path().join("empty.epc1");
        std::fs::write(&empty_src, b"").unwrap();
        let err = parse_pointcloud_file_to_epc1(&empty_src, "empty.pcd", &empty_dst).unwrap_err();
        assert!(err.to_string().contains("0 字节"));
    }
}
