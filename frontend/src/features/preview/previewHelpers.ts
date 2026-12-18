import type { PreviewLinkInfo } from "../../core/types";

const TURBO_STOPS: ReadonlyArray<[number, number, number]> = [
  [48, 18, 59],   // 0.00 deep indigo (far)
  [65, 69, 171],  // 0.17 royal blue
  [40, 148, 224], // 0.33 cyan-blue
  [47, 211, 134], // 0.50 emerald
  [184, 228, 58], // 0.67 lime-yellow
  [251, 154, 42], // 0.83 warm orange
  [217, 56, 36],  // 1.00 vivid red (near)
];

/**
 * Perceptually uniform Turbo colormap for 16-bit depth / thermal / elevation visualization.
 * Maps normalized `t` in [0, 1] to `[r, g, b]` in 0..255.
 */
export function turboColor(t: number): [number, number, number] {
  const x = Math.max(0, Math.min(1, t));
  const scaled = x * (TURBO_STOPS.length - 1);
  const idx = Math.min(TURBO_STOPS.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = TURBO_STOPS[idx];
  const b = TURBO_STOPS[idx + 1];
  return [
    Math.round(a[0] + (b[0] - a[0]) * frac),
    Math.round(a[1] + (b[1] - a[1]) * frac),
    Math.round(a[2] + (b[2] - a[2]) * frac),
  ];
}

export interface DecodedRasterImage {
  width: number;
  height: number;
  /** Normalized 8-bit RGBA pixels for direct ImageData rendering */
  rgba: Uint8ClampedArray;
  /** Optional raw 16-bit depth/gray samples (length = width * height) for hover inspection & colormaps */
  raw16?: Uint16Array;
  bitDepth: 8 | 16;
  channels: 1 | 3 | 4;
}

/**
 * Pure TypeScript Netpbm decoder supporting P2 (ASCII PGM), P5 (Binary PGM, 8/16-bit),
 * P3 (ASCII PPM), P6 (Binary PPM), P1/P4 (PBM). Ideal for ROS SLAM `map.pgm` & robot sensors.
 */
export function decodePnmImage(buffer: ArrayBuffer): DecodedRasterImage {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4 || bytes[0] !== 0x50) {
    throw new Error("无效的 PNM/PGM/PPM 文件头");
  }
  const magic = String.fromCharCode(bytes[0], bytes[1]);
  if (!["P1", "P2", "P3", "P4", "P5", "P6"].includes(magic)) {
    throw new Error(`不支持的 PNM 变体: ${magic}`);
  }

  let pos = 2;
  const readToken = (): string => {
    while (pos < bytes.length) {
      const c = bytes[pos];
      if (c === 0x23) {
        // '#' comment until newline
        while (pos < bytes.length && bytes[pos] !== 0x0a) pos++;
      } else if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a) {
        pos++;
      } else {
        break;
      }
    }
    const start = pos;
    while (pos < bytes.length) {
      const c = bytes[pos];
      if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a || c === 0x23) break;
      pos++;
    }
    return new TextDecoder().decode(bytes.subarray(start, pos));
  };

  const width = Number.parseInt(readToken(), 10);
  const height = Number.parseInt(readToken(), 10);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > 16384 || height > 16384) {
    throw new Error("PGM/PPM 图像尺寸异常");
  }

  const isBitmap = magic === "P1" || magic === "P4";
  const maxval = isBitmap ? 1 : Number.parseInt(readToken(), 10);
  if (!Number.isFinite(maxval) || maxval <= 0 || maxval > 65535) {
    throw new Error("PGM/PPM 最大像素值异常");
  }

  // Advance past the single mandatory whitespace after header for binary formats
  if (magic === "P4" || magic === "P5" || magic === "P6") {
    if (pos < bytes.length && (bytes[pos] === 0x0d && bytes[pos + 1] === 0x0a)) {
      pos += 2;
    } else if (pos < bytes.length) {
      pos += 1;
    }
  }

  const count = width * height;
  const rgba = new Uint8ClampedArray(count * 4);
  const is16 = maxval > 255;

  if (magic === "P5") {
    const raw16 = is16 ? new Uint16Array(count) : undefined;
    for (let i = 0; i < count; i++) {
      let v: number;
      if (is16) {
        const hi = bytes[pos] ?? 0;
        const lo = bytes[pos + 1] ?? 0;
        pos += 2;
        v = (hi << 8) | lo;
        if (raw16) raw16[i] = v;
      } else {
        v = bytes[pos++] ?? 0;
      }
      const g = Math.round((v / maxval) * 255);
      const o = i * 4;
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = 255;
    }
    return { width, height, rgba, raw16, bitDepth: is16 ? 16 : 8, channels: 1 };
  }

  if (magic === "P6") {
    for (let i = 0; i < count; i++) {
      let r: number, g: number, b: number;
      if (is16) {
        r = (((bytes[pos] ?? 0) << 8) | (bytes[pos + 1] ?? 0));
        g = (((bytes[pos + 2] ?? 0) << 8) | (bytes[pos + 3] ?? 0));
        b = (((bytes[pos + 4] ?? 0) << 8) | (bytes[pos + 5] ?? 0));
        pos += 6;
      } else {
        r = bytes[pos++] ?? 0;
        g = bytes[pos++] ?? 0;
        b = bytes[pos++] ?? 0;
      }
      const o = i * 4;
      rgba[o] = Math.round((r / maxval) * 255);
      rgba[o + 1] = Math.round((g / maxval) * 255);
      rgba[o + 2] = Math.round((b / maxval) * 255);
      rgba[o + 3] = 255;
    }
    return { width, height, rgba, bitDepth: is16 ? 16 : 8, channels: 3 };
  }

  if (magic === "P2") {
    const raw16 = is16 ? new Uint16Array(count) : undefined;
    for (let i = 0; i < count; i++) {
      const v = Number.parseInt(readToken(), 10) || 0;
      if (raw16) raw16[i] = v;
      const g = Math.round((v / maxval) * 255);
      const o = i * 4;
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = 255;
    }
    return { width, height, rgba, raw16, bitDepth: is16 ? 16 : 8, channels: 1 };
  }

  if (magic === "P3") {
    for (let i = 0; i < count; i++) {
      const r = Number.parseInt(readToken(), 10) || 0;
      const g = Number.parseInt(readToken(), 10) || 0;
      const b = Number.parseInt(readToken(), 10) || 0;
      const o = i * 4;
      rgba[o] = Math.round((r / maxval) * 255);
      rgba[o + 1] = Math.round((g / maxval) * 255);
      rgba[o + 2] = Math.round((b / maxval) * 255);
      rgba[o + 3] = 255;
    }
    return { width, height, rgba, bitDepth: is16 ? 16 : 8, channels: 3 };
  }

  // P1 / P4 bitmaps (1 = black, 0 = white in PBM spec)
  if (magic === "P4") {
    const rowBytes = Math.ceil(width / 8);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byteVal = bytes[pos + y * rowBytes + (x >> 3)] ?? 0;
        const bit = (byteVal >> (7 - (x & 7))) & 1;
        const c = bit ? 0 : 255;
        const o = (y * width + x) * 4;
        rgba[o] = c;
        rgba[o + 1] = c;
        rgba[o + 2] = c;
        rgba[o + 3] = 255;
      }
    }
    return { width, height, rgba, bitDepth: 8, channels: 1 };
  }

  for (let i = 0; i < count; i++) {
    const bit = readToken() === "1";
    const c = bit ? 0 : 255;
    const o = i * 4;
    rgba[o] = c;
    rgba[o + 1] = c;
    rgba[o + 2] = c;
    rgba[o + 3] = 255;
  }
  return { width, height, rgba, bitDepth: 8, channels: 1 };
}

/**
 * Pure Web-API 16-bit grayscale PNG decoder (zero external packages!) using
 * `DecompressionStream("deflate")` so 16-bit depth maps keep exact millimeter values
 * instead of being crushed to near-black 8-bit by standard `<img>` decoding.
 */
export async function decodePng16Gray(buffer: ArrayBuffer): Promise<DecodedRasterImage | null> {
  if (typeof DecompressionStream === "undefined") return null;
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes.length < 33) return null;
  // Verify PNG signature
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    return null;
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Uint8Array[] = [];

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > bytes.length) break;

    if (type === "IHDR" && len >= 13) {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4; // skip CRC
  }

  // Only handle non-interlaced 16-bit grayscale (type 0) or gray+alpha (type 4)
  if (width <= 0 || height <= 0 || bitDepth !== 16 || (colorType !== 0 && colorType !== 4) || interlace !== 0) {
    return null;
  }

  const totalIdat = idatChunks.reduce((acc, c) => acc + c.byteLength, 0);
  const merged = new Uint8Array(totalIdat);
  let p = 0;
  for (const c of idatChunks) {
    merged.set(c, p);
    p += c.byteLength;
  }

  const ds = new DecompressionStream("deflate");
  const writer = ds.writable.getWriter();
  const writePromise = writer
    .write(merged)
    .then(() => writer.close())
    .catch(() => {});
  let inflatedBuf: ArrayBuffer;
  try {
    const [buf] = await Promise.all([new Response(ds.readable).arrayBuffer(), writePromise]);
    inflatedBuf = buf;
  } catch {
    return null;
  }
  const raw = new Uint8Array(inflatedBuf);

  const bpp = colorType === 0 ? 2 : 4; // bytes per pixel
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const cur = raw[srcOff + x];
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0;
      const b = y > 0 ? recon[dstOff - stride + x] : 0;
      const c = y > 0 && x >= bpp ? recon[dstOff - stride + x - bpp] : 0;
      let val = cur;
      if (filter === 1) val = (cur + a) & 0xff;
      else if (filter === 2) val = (cur + b) & 0xff;
      else if (filter === 3) val = (cur + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (cur + pr) & 0xff;
      }
      recon[dstOff + x] = val;
    }
  }

  const count = width * height;
  const raw16 = new Uint16Array(count);
  const rgba = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i++) {
    const off = i * bpp;
    const v = (recon[off] << 8) | recon[off + 1];
    raw16[i] = v;
    const g = v >> 8;
    const o = i * 4;
    rgba[o] = g;
    rgba[o + 1] = g;
    rgba[o + 2] = g;
    rgba[o + 3] = 255;
  }

  return { width, height, rgba, raw16, bitDepth: 16, channels: 1 };
}

/**
 * Renders 16-bit depth samples into a Turbo pseudo-color RGBA buffer, automatically
 * stretching contrast over the valid non-zero depth range (0 = invalid/missing depth -> dark neutral).
 */
export function renderDepth16Turbo(raw16: Uint16Array): {
  rgba: Uint8ClampedArray;
  minVal: number;
  maxVal: number;
} {
  let minVal = 65535;
  let maxVal = 0;
  for (let i = 0; i < raw16.length; i++) {
    const v = raw16[i];
    if (v === 0) continue;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  if (maxVal <= minVal) {
    minVal = 0;
    maxVal = 65535;
  }
  const span = Math.max(1, maxVal - minVal);
  const rgba = new Uint8ClampedArray(raw16.length * 4);
  for (let i = 0; i < raw16.length; i++) {
    const v = raw16[i];
    const o = i * 4;
    if (v === 0) {
      rgba[o] = 18;
      rgba[o + 1] = 21;
      rgba[o + 2] = 28;
      rgba[o + 3] = 255;
    } else {
      // Closer objects warm/bright (orange-red), farther cool/indigo (avoid dark maroon at t=1.0)
      const t = 0.06 + (1 - (v - minVal) / span) * 0.86;
      const [r, g, b] = turboColor(t);
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = 255;
    }
  }
  return { rgba, minVal, maxVal };
}

export interface SlamMapYaml {
  resolution: number;
  originX: number;
  originY: number;
  originYaw: number;
}

/**
 * Parses standard ROS `map.yaml` fields (`resolution` and `origin: [x, y, yaw]`).
 */
export function parseSlamMapYaml(content: string): SlamMapYaml | null {
  const resMatch = content.match(/^\s*resolution\s*:\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/m);
  const originMatch = content.match(
    /^\s*origin\s*:\s*\[\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s*,\s*([+-]?\d+(?:\.\d+)?))?\s*\]/m,
  );
  if (!resMatch || !originMatch) return null;
  const resolution = Number.parseFloat(resMatch[1]);
  const originX = Number.parseFloat(originMatch[1]);
  const originY = Number.parseFloat(originMatch[2]);
  const originYaw = originMatch[3] ? Number.parseFloat(originMatch[3]) : 0;
  if (!Number.isFinite(resolution) || resolution <= 0 || !Number.isFinite(originX) || !Number.isFinite(originY)) {
    return null;
  }
  return { resolution, originX, originY, originYaw };
}

/**
 * Converts a pixel coordinate `(px, py)` on a ROS occupancy grid image (`height` rows)
 * into real-world coordinates in meters `(x, y)`.
 */
export function pixelToSlamWorld(
  px: number,
  py: number,
  imageHeight: number,
  yaml: SlamMapYaml,
): { x: number; y: number } {
  const x = yaml.originX + px * yaml.resolution;
  const y = yaml.originY + (imageHeight - 1 - py) * yaml.resolution;
  return { x, y };
}

/**
 * Builds a complete RIFF WAVE byte buffer around raw signed 16-bit little-endian PCM bytes.
 */
export function buildWavBytes(
  pcmBytes: Uint8Array,
  sampleRate: number,
  channels: number,
  bitsPerSample = 16,
): Uint8Array {
  const out = new Uint8Array(44 + pcmBytes.byteLength);
  const view = new DataView(out.buffer);
  const blockAlign = (channels * bitsPerSample) >> 3;
  const byteRate = sampleRate * blockAlign;
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcmBytes.byteLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, pcmBytes.byteLength, true);
  out.set(pcmBytes, 44);
  return out;
}

/**
 * Wraps raw signed 16-bit little-endian PCM bytes in a standard RIFF WAVE Blob
 * so raw `.pcm` robot microphone captures play directly in `<audio>` + Web Audio API.
 */
export function wrapPcmAsWav(
  pcmBytes: Uint8Array,
  sampleRate: number,
  channels: number,
  bitsPerSample = 16,
): Blob {
  const wav = buildWavBytes(pcmBytes, sampleRate, channels, bitsPerSample);
  return new Blob([wav.buffer as ArrayBuffer], { type: "audio/wav" });
}

export function formatLinkBadge(link: PreviewLinkInfo, cached: boolean): string {
  if (link.isLocal) return "本机";
  const hop = link.isMultihop ? `${link.hopCount} 跳链路` : "直连";
  const rtt = link.latencyMs > 0 ? ` ${link.latencyMs}ms` : "";
  if (cached) return `${hop}${rtt} · 缓存 0 流量`;
  return link.meteredHint ? `${hop}${rtt} · 省流模式` : `${hop}${rtt}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const s = Math.floor(seconds);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export interface ArchiveFolderRow {
  kind: "dir" | "file";
  name: string;
  /** Normalized folder path (without trailing slash) for dirs, or raw archive member path for files */
  path: string;
  /** Raw entry item for files */
  entry?: import("../../core/types").ArchiveEntryItem;
  size: number;
  itemCount?: number;
  mtime?: string | null;
}

export function normalizeArchiveMemberPath(raw: string): string {
  let s = raw.replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  s = s.replace(/^\/+/, "").replace(/\/+$/, "");
  return s;
}

/**
 * Builds a clean single-level folder view inside an archive at `cwd` ("" = archive root),
 * synthesizing implicit parent directories and aggregating item counts & uncompressed sizes.
 */
export function buildArchiveFolderView(
  entries: import("../../core/types").ArchiveEntryItem[],
  cwd: string,
): {
  dirs: ArchiveFolderRow[];
  files: ArchiveFolderRow[];
  crumbs: Array<{ label: string; path: string }>;
} {
  const normCwd = normalizeArchiveMemberPath(cwd);
  const prefix = normCwd ? `${normCwd}/` : "";
  const dirAgg = new Map<string, { itemCount: number; size: number; mtime: string | null }>();
  const files: ArchiveFolderRow[] = [];
  const seenFiles = new Set<string>();

  for (const item of entries) {
    const norm = normalizeArchiveMemberPath(item.path);
    if (!norm) continue;
    if (prefix && !norm.startsWith(prefix)) continue;
    const rel = prefix ? norm.slice(prefix.length) : norm;
    if (!rel) continue;

    const slashIdx = rel.indexOf("/");
    if (slashIdx >= 0) {
      const childDir = rel.slice(0, slashIdx);
      const agg = dirAgg.get(childDir) ?? { itemCount: 0, size: 0, mtime: item.mtime };
      if (!item.isDir) {
        agg.itemCount += 1;
        agg.size += item.size;
      }
      if (!agg.mtime && item.mtime) agg.mtime = item.mtime;
      dirAgg.set(childDir, agg);
    } else if (item.isDir) {
      if (!dirAgg.has(rel)) {
        dirAgg.set(rel, { itemCount: 0, size: 0, mtime: item.mtime });
      }
    } else if (!seenFiles.has(rel)) {
      seenFiles.add(rel);
      files.push({
        kind: "file",
        name: rel,
        path: item.path,
        entry: item,
        size: item.size,
        mtime: item.mtime,
      });
    }
  }

  const naturalCmp = (a: string, b: string) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

  const dirs: ArchiveFolderRow[] = Array.from(dirAgg.entries())
    .map(([name, agg]) => ({
      kind: "dir" as const,
      name,
      path: prefix ? `${prefix}${name}` : name,
      size: agg.size,
      itemCount: agg.itemCount,
      mtime: agg.mtime,
    }))
    .sort((a, b) => naturalCmp(a.name, b.name));

  files.sort((a, b) => naturalCmp(a.name, b.name));

  const crumbs: Array<{ label: string; path: string }> = [{ label: "根目录", path: "" }];
  if (normCwd) {
    let acc = "";
    for (const seg of normCwd.split("/")) {
      acc = acc ? `${acc}/${seg}` : seg;
      crumbs.push({ label: seg, path: acc });
    }
  }

  return { dirs, files, crumbs };
}

export type ImageRotation = 0 | 90 | 180 | 270;

/**
 * Inverse-maps normalized screen coordinates `(nx, ny)` in `[0, 1]` over a transformed
 * image's bounding box (`rotate(rotation) scaleX(flipH ? -1 : 1)`) back to exact source pixel `(px, py)`.
 */
export function mapTransformedScreenToPixel(
  nx: number,
  ny: number,
  naturalW: number,
  naturalH: number,
  rotation: ImageRotation,
  flipH: boolean,
): { px: number; py: number } {
  const cnx = Math.max(0, Math.min(1, nx));
  const cny = Math.max(0, Math.min(1, ny));
  let ux: number;
  let uy: number;
  if (rotation === 90) {
    ux = cny;
    uy = 1 - cnx;
  } else if (rotation === 180) {
    ux = 1 - cnx;
    uy = 1 - cny;
  } else if (rotation === 270) {
    ux = 1 - cny;
    uy = cnx;
  } else {
    ux = cnx;
    uy = cny;
  }
  if (flipH) {
    ux = 1 - ux;
  }
  const px = Math.min(naturalW - 1, Math.max(0, Math.floor(ux * naturalW)));
  const py = Math.min(naturalH - 1, Math.max(0, Math.floor(uy * naturalH)));
  return { px, py };
}
