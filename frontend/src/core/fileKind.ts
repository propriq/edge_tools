const BINARY_ARCHIVE_MULTI_EXTS = [
  ".tar.gz",
  ".tar.bz2",
  ".tar.xz",
  ".tar.zst",
  ".tbz2",
  ".txz",
  ".tzst",
];

const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".avif",
  ".tif",
  ".tiff",
  ".pgm",
  ".ppm",
  ".pbm",
  ".pdf",
  ".zip",
  ".tar",
  ".tgz",
  ".xz",
  ".bz2",
  ".7z",
  ".rar",
  ".zst",
  ".jar",
  ".so",
  ".a",
  ".o",
  ".bin",
  ".exe",
  ".dll",
  ".dylib",
  ".deb",
  ".rpm",
  ".mp4",
  ".m4v",
  ".avi",
  ".mov",
  ".mkv",
  ".webm",
  ".mp3",
  ".wav",
  ".flac",
  ".ogg",
  ".opus",
  ".m4a",
  ".aac",
  ".pcm",
  ".db",
  ".sqlite",
  ".sqlite3",
  ".bag",
  ".mcap",
  ".pcd",
  ".ply",
  ".xyz",
  ".xyzi",
  ".pts",
  ".las",
  ".laz",
  ".stl",
  ".obj",
  ".glb",
  ".gltf",
  ".onnx",
  ".rknn",
  ".pt",
  ".pth",
  ".trt",
  ".engine",
  ".tflite",
  ".whl",
  ".pyc",
  ".class",
  ".wasm",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
]);

export type FileVisualKind =
  | "folder"
  | "image"
  | "audio"
  | "video"
  | "pointcloud"
  | "archive"
  | "pdf"
  | "markdown"
  | "config"
  | "code"
  | "script"
  | "data"
  | "log"
  | "database"
  | "bag"
  | "model"
  | "binary"
  | "text";

const IMAGE_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg", ".avif",
  ".tif", ".tiff", ".pgm", ".ppm", ".pbm",
]);
const AUDIO_EXTS = new Set([".wav", ".mp3", ".flac", ".ogg", ".opus", ".m4a", ".aac", ".pcm"]);
const VIDEO_EXTS = new Set([".mp4", ".m4v", ".webm", ".mov", ".mkv", ".avi"]);
const POINTCLOUD_EXTS = new Set([".pcd", ".ply", ".xyz", ".xyzi", ".pts", ".las", ".laz", ".stl", ".obj", ".glb", ".gltf"]);
const ARCHIVE_EXTS = new Set([".zip", ".tar", ".tgz", ".gz", ".bz2", ".xz", ".zst", ".7z", ".rar", ".deb", ".rpm", ".whl", ".jar"]);
const CONFIG_EXTS = new Set([".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env", ".xml", ".urdf", ".xacro", ".launch"]);
const CODE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".py", ".c", ".cc", ".cpp", ".cxx",
  ".h", ".hpp", ".go", ".java", ".kt", ".swift", ".css", ".scss", ".html", ".htm", ".sql",
  ".proto", ".cmake", ".cu", ".cuh", ".lua",
]);
const SCRIPT_EXTS = new Set([".sh", ".bash", ".zsh", ".fish", ".bat", ".ps1", ".cmd"]);
const DATA_EXTS = new Set([".csv", ".tsv"]);
const DB_EXTS = new Set([".db", ".sqlite", ".sqlite3"]);
const BAG_EXTS = new Set([".bag", ".mcap"]);
const MODEL_EXTS = new Set([".onnx", ".rknn", ".pt", ".pth", ".trt", ".engine", ".tflite"]);
const BINARY_EXEC_EXTS = new Set([".so", ".a", ".o", ".bin", ".exe", ".dll", ".dylib", ".pyc", ".class", ".wasm"]);

/**
 * Classifies a file or directory into a refined visual & interaction category.
 */
export function classifyFileVisualKind(name: string, isDir = false): FileVisualKind {
  if (isDir) return "folder";
  const lower = name.trim().toLowerCase();
  if (!lower) return "text";

  if (BINARY_ARCHIVE_MULTI_EXTS.some((ext) => lower.endsWith(ext))) {
    return "archive";
  }

  // Exact well-known filenames
  if (
    lower === "dockerfile" ||
    lower === "makefile" ||
    lower === "cmakelists.txt" ||
    lower.startsWith(".env") ||
    lower.endsWith("rc") && lower.startsWith(".")
  ) {
    return "config";
  }

  const dot = lower.lastIndexOf(".");
  const ext = dot > 0 ? lower.slice(dot) : "";

  if (IMAGE_EXTS.has(ext)) return "image";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (POINTCLOUD_EXTS.has(ext)) return "pointcloud";
  if (ext === ".pdf") return "pdf";
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (ARCHIVE_EXTS.has(ext)) return "archive";
  if (DB_EXTS.has(ext)) return "database";
  if (BAG_EXTS.has(ext)) return "bag";
  if (MODEL_EXTS.has(ext)) return "model";
  if (BINARY_EXEC_EXTS.has(ext)) return "binary";
  if (SCRIPT_EXTS.has(ext)) return "script";
  if (CONFIG_EXTS.has(ext)) return "config";
  if (CODE_EXTS.has(ext)) return "code";
  if (DATA_EXTS.has(ext)) return "data";
  if (
    ext === ".log" ||
    ext === ".out" ||
    ext === ".err" ||
    ext === ".info" ||
    ext === ".warning" ||
    ext === ".error" ||
    ext === ".fatal" ||
    /\.log\.\d+$/.test(lower)
  ) {
    return "log";
  }
  return "text";
}

/**
 * Returns whether double-clicking a file in FileStudio should open Quick Look preview
 * instead of the plain text code editor.
 * - Directories navigate (handled separately).
 * - Archives ALWAYS open Quick Look (never auto-extract!).
 * - Media (images incl. SVG/PGM, audio, video), PDF, point clouds, and unknown binaries open Quick Look.
 * - Editable source/config/log text files keep opening RemoteEditorDrawer on double-click
 *   (and can also be Quick Looked via Space or context menu).
 */
export function shouldDoubleClickQuickLook(name: string, editable: boolean): boolean {
  const kind = classifyFileVisualKind(name, false);
  if (
    kind === "image" ||
    kind === "audio" ||
    kind === "video" ||
    kind === "pdf" ||
    kind === "archive" ||
    kind === "pointcloud" ||
    kind === "database" ||
    kind === "bag" ||
    kind === "model" ||
    kind === "binary"
  ) {
    return true;
  }
  return !editable;
}

/**
 * Determine whether a filename represents a known binary file that should not be opened as plain text.
 * Notice:
 * - `.log`, `.txt`, `.out`, `.err`, `.INFO`, `.WARNING`, `.1`, `.csv`, `.json`, `.yaml`, `.conf`,
 *   `.sh`, `.py`, `.md`, extensionless files (`syslog`, `dmesg`, `Makefile`), and `.log.gz` / `.gz`
 *   text archives are ALL previewable in the main text/log viewer!
 * - `.tar.gz` and image/audio/video/model/compiled formats are excluded as binary.
 */
export function isKnownBinaryFile(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  if (BINARY_ARCHIVE_MULTI_EXTS.some((ext) => lower.endsWith(ext))) {
    return true;
  }
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return false; // extensionless files or dotfiles like `.bashrc` are text-previewable
  const ext = lower.slice(dot);
  return BINARY_EXTS.has(ext);
}

/**
 * Whether a file is a single-file gzip text archive (e.g. `app.log.gz`, `syslog.1.gz`, `out.txt.gz`),
 * excluding multi-file `.tar.gz` tarballs.
 */
export function isPreviewableGzFile(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower.endsWith(".gz") && !lower.endsWith(".tar.gz");
}

/**
 * Whether a file can be opened in the main text/log viewer (supports search, highlight, live tail, split compare).
 */
export function isTextPreviewable(name: string): boolean {
  if (isPreviewableGzFile(name)) return true;
  return !isKnownBinaryFile(name);
}

import type { Bookmark, DeviceRecord, FileEntry, LogDateGroup, LogFileItem } from "./types";

const LOG_LIKE_EXTS = new Set([".log", ".txt", ".out", ".err", ".info", ".warning", ".error", ".fatal"]);

/**
 * Natural string comparison (e.g. `app.log.2` before `app.log.10`), case-insensitive.
 */
export function naturalNameCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/**
 * Parse a directory name representing a calendar date (`YYYY-MM-DD`, `YYYYMMDD`, or `YYYY_MM_DD`)
 * into normalized `YYYY-MM-DD`, matching Rust's `parse_date_dirname`.
 */
export function parseDateDirName(name: string): string | null {
  const trimmed = name.trim();
  let y: string;
  let m: string;
  let d: string;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    y = trimmed.slice(0, 4);
    m = trimmed.slice(5, 7);
    d = trimmed.slice(8, 10);
  } else if (/^\d{8}$/.test(trimmed)) {
    y = trimmed.slice(0, 4);
    m = trimmed.slice(4, 6);
    d = trimmed.slice(6, 8);
  } else if (/^\d{4}_\d{2}_\d{2}$/.test(trimmed)) {
    y = trimmed.slice(0, 4);
    m = trimmed.slice(5, 7);
    d = trimmed.slice(8, 10);
  } else {
    return null;
  }

  const yn = Number(y);
  const mn = Number(m);
  const dn = Number(d);
  if (yn < 1970 || yn > 2199 || mn < 1 || mn > 12 || dn < 1 || dn > 31) {
    return null;
  }
  return `${y}-${m}-${d}`;
}

/**
 * Parent directory of a Unix/tilde path.
 */
export function parentOfPath(p: string): string {
  if (!p || p === "/" || p === "~") return "/";
  const trimmed = p.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx < 0) return "~";
  return idx === 0 ? "/" : trimmed.slice(0, idx);
}

/**
 * Normalize trailing slashes for clean path comparisons (keeping `/` intact).
 */
export function normalizePath(p: string): string {
  const trimmed = p.trim();
  if (trimmed === "/" || trimmed === "~") return trimmed;
  return trimmed.replace(/\/+$/, "");
}

/**
 * Extract a `YYYY-MM-DD` date if the path itself or its immediate parent directory is a date folder.
 */
export function extractDateFromPath(path: string): string | null {
  const clean = normalizePath(path);
  if (!clean || clean === "/" || clean === "~") return null;
  const baseDate = parseDateDirName(basenameOfPath(clean));
  if (baseDate) return baseDate;
  const parent = parentOfPath(clean);
  if (parent && parent !== "/" && parent !== "~") {
    return parseDateDirName(basenameOfPath(parent));
  }
  return null;
}

export type ExplorerSortMode = "smart" | "name-asc" | "mtime-desc" | "size-desc";

/**
 * Sort flat FileExplorer entries predictably:
 * - `"smart"` (default): date-named folders newest-first, other folders naturally, non-gz files before `.gz`.
 * - `"name-asc"`: directories first, natural name ascending.
 * - `"mtime-desc"`: directories first, newest modified first.
 * - `"size-desc"`: directories first (by name), files largest first.
 */
export function sortExplorerEntries(
  entries: readonly FileEntry[],
  mode: ExplorerSortMode = "smart",
): FileEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;

    if (mode === "name-asc") {
      return naturalNameCompare(a.name, b.name);
    }

    if (mode === "mtime-desc") {
      const diff = (b.mtime || 0) - (a.mtime || 0);
      if (diff !== 0) return diff;
      return naturalNameCompare(a.name, b.name);
    }

    if (mode === "size-desc") {
      if (a.isDir && b.isDir) {
        return naturalNameCompare(a.name, b.name);
      }
      const diff = (b.size || 0) - (a.size || 0);
      if (diff !== 0) return diff;
      return naturalNameCompare(a.name, b.name);
    }

    if (a.isDir && b.isDir) {
      const da = parseDateDirName(a.name);
      const db = parseDateDirName(b.name);
      if (da && db) {
        if (da !== db) return db.localeCompare(da); // newest date first
        return naturalNameCompare(a.name, b.name);
      }
      if (da) return -1;
      if (db) return 1;
      return naturalNameCompare(a.name, b.name);
    }
    const gzA = isPreviewableGzFile(a.name);
    const gzB = isPreviewableGzFile(b.name);
    if (gzA !== gzB) return gzA ? 1 : -1;
    return naturalNameCompare(a.name, b.name);
  });
}

/**
 * Whether a file looks like a recently written active log/text file (mtime within last hour).
 */
export function isFileRecentlyActive(
  entry: Pick<FileEntry, "isDir" | "name" | "mtime">,
  nowSecs = Math.floor(Date.now() / 1000),
): boolean {
  if (entry.isDir || !entry.mtime || entry.mtime <= 0) return false;
  if (!isTextPreviewable(entry.name) || isPreviewableGzFile(entry.name)) return false;
  return Math.abs(nowSecs - entry.mtime) < 3600;
}

/**
 * Whether a filename is a log/plain-output file that uses the quiet dot-slot style
 * instead of a repetitive code/document icon.
 */
export function isLogLikeTextFile(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower || isKnownBinaryFile(lower) || isPreviewableGzFile(lower)) return false;
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return true; // extensionless like syslog / dmesg
  const ext = lower.slice(dot);
  if (LOG_LIKE_EXTS.has(ext)) return true;
  if (/^\.\d+$/.test(ext)) return true; // rotated logs like app.log.1
  return false;
}

export interface AutoLatestDecisionInput {
  currentActiveDate: string;
  currentDayHasTabs: boolean;
  previousActiveFileName?: string | null;
  followLatestDate: boolean;
  datePinnedOn?: string;
  todayCalendarDate: string;
  previewableDates: readonly LogDateGroup[];
}

export interface AutoLatestDecision {
  nextActiveDate: string;
  advancedToNewerDate: boolean;
  nextFollowLatestDate: boolean;
  nextDatePinnedOn?: string;
  preferredAutoOpenFile: { date: string; file: LogFileItem } | null;
}

/**
 * Pure state machine deciding whether a log tree refresh should automatically advance
 * the device workspace to the newest available log date (e.g. returning the next day),
 * while respecting an intentional same-day historical inspection.
 */
export function planLatestDateTransition(
  input: AutoLatestDecisionInput,
): AutoLatestDecision {
  const latestGroup = input.previewableDates[0] ?? null;
  const latestDate = latestGroup?.date ?? "";

  if (!latestGroup || !latestDate) {
    return {
      nextActiveDate: input.currentActiveDate || input.todayCalendarDate,
      advancedToNewerDate: false,
      nextFollowLatestDate: input.followLatestDate,
      nextDatePinnedOn: input.datePinnedOn,
      preferredAutoOpenFile: null,
    };
  }

  // Re-arm auto-follow automatically once the local calendar day moves on from when
  // the user manually inspected a historical date.
  const pinExpired =
    !input.followLatestDate &&
    Boolean(input.datePinnedOn) &&
    input.datePinnedOn !== input.todayCalendarDate;
  const effectiveFollow = input.followLatestDate || pinExpired;

  const isNewerAvailable =
    Boolean(input.currentActiveDate) && latestDate > input.currentActiveDate;
  const shouldAdvance =
    !input.currentDayHasTabs || (effectiveFollow && isNewerAvailable);

  const nextActiveDate = shouldAdvance ? latestDate : input.currentActiveDate || latestDate;
  const advancedToNewerDate =
    Boolean(input.currentActiveDate) && nextActiveDate > input.currentActiveDate;
  const nextFollowLatestDate =
    nextActiveDate === latestDate ? true : effectiveFollow;
  const nextDatePinnedOn = nextFollowLatestDate ? undefined : input.datePinnedOn;

  let preferredAutoOpenFile: { date: string; file: LogFileItem } | null = null;
  if (nextActiveDate === latestDate && latestGroup.files.length > 0) {
    const prevName = input.previousActiveFileName?.trim();
    const matched = prevName
      ? latestGroup.files.find((f) => f.name === prevName)
      : undefined;
    preferredAutoOpenFile = {
      date: latestDate,
      file: matched ?? latestGroup.files[0],
    };
  }

  return {
    nextActiveDate,
    advancedToNewerDate,
    nextFollowLatestDate,
    nextDatePinnedOn,
    preferredAutoOpenFile,
  };
}

/**
 * Short display name for a path (last path segment, or `/` / `~`).
 */
export function basenameOfPath(path: string): string {
  const trimmed = path.trim().replace(/\/+$/, "");
  if (!trimmed) return "/";
  const idx = trimmed.lastIndexOf("/");
  return idx < 0 ? trimmed : trimmed.slice(idx + 1) || "/";
}

/**
 * Keep only text/log/single-gz previewable files in date-grouped log views,
 * filtering out binary blobs & archives (e.g. `.zip`, `.tar.gz`, `.bag`, `.so`)
 * and dropping date groups that have no previewable files left.
 */
export function filterPreviewableLogDates(
  dates: readonly LogDateGroup[],
): LogDateGroup[] {
  const out: LogDateGroup[] = [];
  for (const group of dates) {
    const files = group.files.filter((f) => isTextPreviewable(f.name));
    if (files.length > 0) {
      out.push({ ...group, files });
    }
  }
  return out;
}

export interface PathCrumb {
  label: string;
  fullPath: string;
  isEllipsis?: boolean;
}

/**
 * Build compact clickable breadcrumb segments for a Unix/tilde path.
 * Keeps at most 3 trailing segments (plus a clickable `…` parent jump when deeper)
 * so breadcrumbs fit cleanly inside a 220–260px sidebar without wrapping.
 */
export function buildPathCrumbs(rawPath: string, maxVisible = 3): PathCrumb[] {
  const clean = rawPath.trim();
  if (!clean) return [];
  if (clean === "/" || clean === "~") {
    return [{ label: clean, fullPath: clean }];
  }

  const trimmed = clean.replace(/\/+$/, "");
  const isAbs = trimmed.startsWith("/");
  const isTilde = trimmed.startsWith("~/");

  const parts = isAbs
    ? trimmed.slice(1).split("/").filter(Boolean)
    : isTilde
      ? trimmed.slice(2).split("/").filter(Boolean)
      : trimmed.split("/").filter(Boolean);

  const all: PathCrumb[] = [];
  if (isAbs) {
    all.push({ label: "/", fullPath: "/" });
  } else if (isTilde) {
    all.push({ label: "~", fullPath: "~" });
  }

  let acc = isAbs ? "" : isTilde ? "~" : "";
  for (const seg of parts) {
    acc = isAbs
      ? `${acc}/${seg}`
      : acc
        ? `${acc}/${seg}`
        : seg;
    all.push({ label: seg, fullPath: acc });
  }

  if (all.length <= maxVisible) return all;
  const tail = all.slice(all.length - maxVisible);
  const parentOfTail = all[all.length - maxVisible - 1];
  return [
    {
      label: "…",
      fullPath: parentOfTail.fullPath,
      isEllipsis: true,
    },
    ...tail,
  ];
}

export interface ExplorerShortcutItem {
  key: string;
  kind: "logRoot" | "defaultDir" | "bookmark";
  label: string;
  path: string;
  mode: "logs" | "dir";
  bookmarkId?: string;
}

/**
 * Build the ordered list of quick-access directories for a device's FileExplorer.
 * Deduplicates by path and applies the user's persisted drag-reorder sequence so
 * index 0 is always the device's default opening directory.
 */
export function buildExplorerShortcuts(
  device: Pick<DeviceRecord, "logRoot" | "defaultDir">,
  bookmarks: readonly Bookmark[],
  savedOrder: readonly string[] = [],
): ExplorerShortcutItem[] {
  const items: ExplorerShortcutItem[] = [];
  const seenPaths = new Set<string>();

  const logRoot = (device.logRoot || "").trim();
  if (logRoot) {
    items.push({
      key: "logRoot",
      kind: "logRoot",
      label: "日志目录",
      path: logRoot,
      mode: "logs",
    });
    seenPaths.add(logRoot);
  }

  const defaultDir = (device.defaultDir || "").trim();
  if (defaultDir && !seenPaths.has(defaultDir)) {
    items.push({
      key: "defaultDir",
      kind: "defaultDir",
      label: "默认文件目录",
      path: defaultDir,
      mode: "dir",
    });
    seenPaths.add(defaultDir);
  }

  for (const bm of bookmarks) {
    if (bm.scope !== "remote") continue;
    const p = bm.path.trim();
    if (!p || seenPaths.has(p)) continue;
    items.push({
      key: `bm:${bm.id}`,
      kind: "bookmark",
      label: bm.label,
      path: p,
      mode: bm.isLogs ? "logs" : "dir",
      bookmarkId: bm.id,
    });
    seenPaths.add(p);
  }

  if (savedOrder.length === 0) return items;

  const byKey = new Map(items.map((it) => [it.key, it]));
  const ordered: ExplorerShortcutItem[] = [];
  for (const k of savedOrder) {
    const hit = byKey.get(k);
    if (hit) {
      ordered.push(hit);
      byKey.delete(k);
    }
  }
  for (const rest of byKey.values()) {
    ordered.push(rest);
  }
  return ordered;
}

/**
 * Resolve the default opening directory & view mode for a device (the top item in `常用目录`).
 */
export function resolveDefaultExplorerTarget(
  device: Pick<DeviceRecord, "logRoot" | "defaultDir">,
  bookmarks: readonly Bookmark[],
  savedOrder: readonly string[] = [],
): { mode: "logs" | "dir"; path: string } {
  const list = buildExplorerShortcuts(device, bookmarks, savedOrder);
  if (list.length > 0) {
    return { mode: list[0].mode, path: list[0].path };
  }
  return { mode: "logs", path: device.logRoot || "~/workspace/logs" };
}
