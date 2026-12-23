import type { FileSortDir, FileSortField, FileSortPref } from "../../core/clientStorage";
import { defaultWorkDirForUser } from "../../core/devicePaths";
import type { DeviceRecord, FileEndpoint, FileEntry, TransferJob } from "../../core/types";

export type { FileSortDir, FileSortField, FileSortPref };
export type PaneSide = "left" | "right";
export type InlineCreateKind = "folder" | "file" | null;

export interface PaneState {
  endpointKey: string; // "local" | deviceId
  path: string;
  entries: FileEntry[];
  loading: boolean;
  error: string | null;
  filter: string;
  selected: Set<string>;
  lastClickedPath: string | null;
  editingPath: boolean;
  pathDraft: string;
  inlineCreateKind: InlineCreateKind;
  inlineCreateName: string;
  history: string[];
  historyIndex: number;
}

export interface FileDragState {
  fromSide: PaneSide;
  paths: string[];
  label: string;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
  targetSide: PaneSide | null;
  targetDir: string | null;
  targetDirName: string | null;
}

export interface CrumbSeg {
  label: string;
  path: string;
}

export interface FileContextMenuState {
  side: PaneSide;
  x: number;
  y: number;
  entry: FileEntry | null; // null when right-clicking empty list area
  paths: string[];
}

export interface DeleteModalState {
  side: PaneSide;
  endpointKey: string;
  endpointLabel: string;
  dirPath: string;
  paths: string[];
  names: string[];
  hasDir: boolean;
  busy: boolean;
}

export interface RenameModalState {
  side: PaneSide;
  endpointKey: string;
  dirPath: string;
  entry: FileEntry;
  draft: string;
  busy: boolean;
}

export interface FileClipboardState {
  endpointKey: string;
  endpointLabel: string;
  mode: "copy" | "cut";
  paths: string[];
  entries: FileEntry[];
}

export interface PropertiesModalState {
  side: PaneSide;
  endpointKey: string;
  endpointLabel: string;
  dirPath: string;
  entry: FileEntry;
}

export interface CompressModalState {
  side: PaneSide;
  endpointKey: string;
  endpointLabel: string;
  dirPath: string;
  paths: string[];
  names: string[];
  format: "tar.gz" | "zip";
  archiveName: string;
  busy: boolean;
}

export type ConflictContentCheck =
  | "pending"
  | "same-full"
  | "same-sampled"
  | "diff"
  | "unknown";

export interface TransferConflictItem {
  path: string;
  dstPath: string;
  name: string;
  srcIsDir: boolean;
  dstIsDir: boolean;
  srcSize: number | null;
  dstSize: number | null;
  srcMtime: number | null;
  dstMtime: number | null;
  contentCheck?: ConflictContentCheck;
}

export function formatShortDirPath(dir: string | null | undefined): string {
  if (!dir) return "";
  const trimmed = dir.replace(/\/+$/, "") || "/";
  if (trimmed === "/" || trimmed === "~") return trimmed;
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length <= 2) {
    return trimmed.startsWith("/") ? `/${parts.join("/")}` : parts.join("/");
  }
  return `…/${parts.slice(-2).join("/")}`;
}

export function formatShortMtime(sec: number | null): string {
  if (!sec || sec <= 0) return "";
  const d = new Date(sec * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

export function formatFullMtime(sec: number | null): string {
  if (!sec || sec <= 0) return "";
  const d = new Date(sec * 1000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

export type ConflictOperation =
  | { kind: "transfer" }
  | {
      kind: "same-endpoint";
      targetSide: PaneSide;
      isMove: boolean;
      clearCutClipboard?: boolean;
    };

export interface ConflictModalState {
  operation: ConflictOperation;
  fromEndpointKey: string;
  fromLabel: string;
  toEndpointKey: string;
  toLabel: string;
  targetDir: string;
  allPaths: string[];
  nonConflictPaths: string[];
  conflicts: TransferConflictItem[];
  skippedActiveNames: string[];
  busy: boolean;
}

export interface BroadcastModalState {
  side: PaneSide;
  paths: string[];
  dstDir: string;
  targetIds: Set<string>;
}

export function createInitialPaneState(endpointKey: string, path: string, pathDraft = path): PaneState {
  return {
    endpointKey,
    path,
    entries: [],
    loading: false,
    error: null,
    filter: "",
    selected: new Set(),
    lastClickedPath: null,
    editingPath: false,
    pathDraft,
    inlineCreateKind: null,
    inlineCreateName: "",
    history: [],
    historyIndex: -1,
  };
}

const naturalNameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function sortPaneEntries(entries: readonly FileEntry[], sort: FileSortPref): FileEntry[] {
  const dirMul = sort.dir === "desc" ? -1 : 1;
  return [...entries].sort((a, b) => {
    if (sort.dirsFirst && a.isDir !== b.isDir) {
      return a.isDir ? -1 : 1;
    }
    let diff = 0;
    if (sort.field === "name") {
      diff = naturalNameCollator.compare(a.name, b.name);
    } else if (sort.field === "size") {
      if (a.isDir && b.isDir) {
        return naturalNameCollator.compare(a.name, b.name);
      }
      diff = (a.size || 0) - (b.size || 0);
    } else if (sort.field === "mtime") {
      diff = (a.mtime || 0) - (b.mtime || 0);
    }
    if (diff !== 0) return diff * dirMul;
    return naturalNameCollator.compare(a.name, b.name);
  });
}

export function toggleSortField(current: FileSortPref, field: FileSortField): FileSortPref {
  if (current.field === field) {
    return { ...current, dir: current.dir === "asc" ? "desc" : "asc" };
  }
  return {
    ...current,
    field,
    dir: field === "name" ? "asc" : "desc",
  };
}

export function parentDirPath(rawPath: string): string {
  const p = (rawPath || "").trim();
  if (!p) return "/";
  // Windows path (e.g. C:\Users\foo)
  if (/^[A-Za-z]:/.test(p) || p.includes("\\")) {
    const norm = p.replace(/\//g, "\\").replace(/\\+$/, "");
    if (/^[A-Za-z]:$/.test(norm)) return `${norm}\\`;
    const idx = norm.lastIndexOf("\\");
    if (idx < 0) return norm;
    const parent = norm.slice(0, idx);
    return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent || "\\";
  }
  if (p === "/" || p === "~") return "/";
  const trimmed = p.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx < 0) return "~";
  return idx === 0 ? "/" : trimmed.slice(0, idx);
}

export function canGoParentDir(rawPath: string): boolean {
  const p = (rawPath || "").trim();
  if (!p || p === "/") return false;
  if (/^[A-Za-z]:[\\/]*$/.test(p)) return false;
  return parentDirPath(p) !== p;
}

const MAX_PANE_HISTORY = 50;

export function pushPaneHistory(
  history: readonly string[],
  index: number,
  resolvedPath: string,
): { history: string[]; historyIndex: number } {
  const clean = resolvedPath.trim();
  if (!clean) return { history: [...history], historyIndex: index };
  const clampedIdx = Math.max(-1, Math.min(index, history.length - 1));
  if (clampedIdx >= 0 && history[clampedIdx] === clean) {
    return { history: [...history], historyIndex: clampedIdx };
  }
  const base = clampedIdx >= 0 ? history.slice(0, clampedIdx + 1) : [];
  base.push(clean);
  if (base.length > MAX_PANE_HISTORY) {
    const trimmed = base.slice(base.length - MAX_PANE_HISTORY);
    return { history: trimmed, historyIndex: trimmed.length - 1 };
  }
  return { history: base, historyIndex: base.length - 1 };
}

export function getRevealInOsLabel(): string {
  if (typeof navigator === "undefined") return "在系统文件管理器中显示";
  const ua = `${navigator.platform || ""} ${navigator.userAgent || ""}`.toLowerCase();
  if (ua.includes("mac")) return "在 Finder 中显示";
  if (ua.includes("win")) return "在资源管理器中显示";
  return "在文件管理器中显示";
}

export function formatModeSymbolic(mode: number): string {
  const m = mode & 0o777;
  const triad = (shift: number) => {
    const bits = (m >> shift) & 7;
    return `${bits & 4 ? "r" : "-"}${bits & 2 ? "w" : "-"}${bits & 1 ? "x" : "-"}`;
  };
  return `${triad(6)}${triad(3)}${triad(0)}`;
}

export function formatModeOctal(mode: number): string {
  const clean = mode & 0o7777;
  return clean > 0o777 ? clean.toString(8).padStart(4, "0") : clean.toString(8).padStart(3, "0");
}

export function parseOctalMode(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[0-7]{3,4}$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 8);
  return Number.isNaN(parsed) || parsed < 0 || parsed > 0o7777 ? null : parsed;
}

export function suggestArchiveName(names: readonly string[], format: "tar.gz" | "zip"): string {
  const ext = format === "zip" ? ".zip" : ".tar.gz";
  if (names.length === 1) {
    const base = names[0]
      .replace(/\.(tar\.gz|tgz|zip)$/i, "")
      .replace(/\.+$/, "") || "archive";
    return `${base}${ext}`;
  }
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
  ].join("");
  return `archive-${stamp}${ext}`;
}

export function swapArchiveExtension(name: string, nextFormat: "tar.gz" | "zip"): string {
  const stem = name.trim().replace(/\.(tar\.gz|tgz|zip)$/i, "") || "archive";
  return `${stem}${nextFormat === "zip" ? ".zip" : ".tar.gz"}`;
}

export function makeEndpoint(key: string): FileEndpoint {
  return key === "local" ? { kind: "local" } : { kind: "device", deviceId: key };
}

export function resolveEndpointLabel(key: string, devices: DeviceRecord[]): string {
  return key === "local" ? "本机" : devices.find((d) => d.id === key)?.name || key;
}

export function defaultRemoteDir(dev?: DeviceRecord): string {
  const raw = (dev?.defaultDir || "").trim();
  if (!raw || raw.replace(/\/+$/, "").endsWith("/logs")) {
    return defaultWorkDirForUser(dev?.username, dev?.kind);
  }
  return raw;
}

export function isArchiveName(name: string): boolean {
  const l = name.toLowerCase();
  return (
    l.endsWith(".zip") ||
    l.endsWith(".tar") ||
    l.endsWith(".tar.gz") ||
    l.endsWith(".tgz") ||
    l.endsWith(".tar.xz") ||
    l.endsWith(".txz") ||
    l.endsWith(".tar.bz2") ||
    l.endsWith(".tbz2")
  );
}

export function joinDir(dir: string, name: string): string {
  if (dir.includes("\\") || /^[A-Za-z]:/.test(dir)) {
    return `${dir.replace(/[\\/]+$/, "")}\\${name}`;
  }
  const clean = dir.replace(/\/+$/, "");
  return clean ? `${clean}/${name}` : `/${name}`;
}

export function buildBreadcrumbs(rawPath: string): CrumbSeg[] {
  const p = (rawPath || "").trim();
  if (!p) return [{ label: "~", path: "~" }];

  // Windows path (e.g. C:\Users\qht\Downloads)
  if (/^[A-Za-z]:/.test(p) || p.includes("\\")) {
    const norm = p.replace(/\//g, "\\");
    const driveMatch = norm.match(/^([A-Za-z]:)(?:\\(.*))?$/);
    if (driveMatch) {
      const drive = `${driveMatch[1]}\\`;
      const rest = (driveMatch[2] || "").split("\\").filter(Boolean);
      const segs: CrumbSeg[] = [{ label: drive, path: drive }];
      let acc = driveMatch[1];
      for (const part of rest) {
        acc = `${acc}\\${part}`;
        segs.push({ label: part, path: acc });
      }
      return segs;
    }
    const parts = norm.split("\\").filter(Boolean);
    const segs: CrumbSeg[] = [];
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}\\${part}` : part;
      segs.push({ label: part, path: acc });
    }
    return segs.length > 0 ? segs : [{ label: p, path: p }];
  }

  // Tilde-prefixed path (e.g. ~/workspace/config)
  if (p === "~" || p.startsWith("~/")) {
    const parts = p.slice(1).split("/").filter(Boolean);
    const segs: CrumbSeg[] = [{ label: "~", path: "~" }];
    let acc = "~";
    for (const part of parts) {
      acc = `${acc}/${part}`;
      segs.push({ label: part, path: acc });
    }
    return segs;
  }

  // POSIX absolute path (e.g. /home/erc2500/workspace)
  const parts = p.split("/").filter(Boolean);
  const segs: CrumbSeg[] = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of parts) {
    acc = `${acc}/${part}`;
    segs.push({ label: part, path: acc });
  }
  return segs;
}

export interface CollapsedCrumbsPlan {
  head: CrumbSeg[];
  hidden: CrumbSeg[];
  tail: CrumbSeg[];
}

/**
 * Dynamically collapses intermediate breadcrumb segments into an ellipsis menu
 * when the full path exceeds the available toolbar width, always keeping the
 * root anchor and prioritizing the trailing (current) directory segments.
 */
export function computeCollapsedCrumbs(
  crumbs: CrumbSeg[],
  segWidths: number[],
  containerWidth: number,
  sepWidth = 14,
  ellipsisWidth = 26,
): CollapsedCrumbsPlan {
  const n = crumbs.length;
  if (n <= 2 || containerWidth <= 0 || segWidths.length !== n) {
    return { head: crumbs, hidden: [], tail: [] };
  }

  const fullWidth =
    segWidths.reduce((sum, w) => sum + w, 0) + Math.max(0, n - 1) * sepWidth;
  if (fullWidth <= containerWidth) {
    return { head: crumbs, hidden: [], tail: [] };
  }

  const headWidth = segWidths[0];
  let tailStart = n - 1;
  let used = headWidth + sepWidth + ellipsisWidth + sepWidth + segWidths[n - 1];

  for (let i = n - 2; i >= 1; i--) {
    const nextUsed = used + sepWidth + segWidths[i];
    if (nextUsed <= containerWidth) {
      used = nextUsed;
      tailStart = i;
    } else {
      break;
    }
  }

  if (tailStart <= 1) {
    return { head: crumbs, hidden: [], tail: [] };
  }

  return {
    head: [crumbs[0]],
    hidden: crumbs.slice(1, tailStart),
    tail: crumbs.slice(tailStart),
  };
}

export function filterPaneEntries(
  entries: FileEntry[],
  showHidden: boolean,
  filter: string,
): FileEntry[] {
  const q = filter.trim().toLowerCase();
  return entries.filter((e) => {
    if (!showHidden && e.name.startsWith(".")) return false;
    if (q && !e.name.toLowerCase().includes(q)) return false;
    return true;
  });
}

export function clampContextMenuPosition(
  clientX: number,
  clientY: number,
  hasEntry: boolean,
  viewportW: number,
  viewportH: number,
): { x: number; y: number } {
  const menuW = 236;
  const menuH = hasEntry ? 396 : 244;
  return {
    x: Math.max(8, Math.min(clientX, viewportW - menuW - 8)),
    y: Math.max(8, Math.min(clientY, viewportH - menuH - 8)),
  };
}

export function normalizeDirPath(path: string): string {
  const unified = path.trim().replace(/\\/g, "/");
  if (unified === "/") return "/";
  return unified.replace(/\/+$/, "");
}

export function extractPathBasename(path: string): string {
  const norm = normalizeDirPath(path);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function detectSelfTransferIssue(
  fromEndpointKey: string,
  fromDir: string,
  toEndpointKey: string,
  targetDir: string,
  srcPaths: string[],
): { kind: "same-dir" | "into-self"; names: string[] } | null {
  if (fromEndpointKey !== toEndpointKey) return null;
  const normFrom = normalizeDirPath(fromDir);
  const normTarget = normalizeDirPath(targetDir);
  if (normFrom && normFrom === normTarget) {
    return {
      kind: "same-dir",
      names: srcPaths.map(extractPathBasename),
    };
  }
  const intoSelf: string[] = [];
  for (const p of srcPaths) {
    const normSrc = normalizeDirPath(p);
    if (!normSrc) continue;
    if (normTarget === normSrc || normTarget.startsWith(`${normSrc}/`)) {
      intoSelf.push(extractPathBasename(p));
    }
  }
  if (intoSelf.length > 0) {
    return { kind: "into-self", names: intoSelf };
  }
  return null;
}

export function detectOverwriteAncestorIssue(
  dstDir: string,
  srcPaths: string[],
): string | null {
  const normDst = normalizeDirPath(dstDir);
  if (!normDst) return null;
  for (const p of srcPaths) {
    const normSrc = normalizeDirPath(p);
    if (!normSrc) continue;
    const name = extractPathBasename(normSrc);
    if (!name) continue;
    const target = normDst === "/" ? `/${name}` : `${normDst}/${name}`;
    if (normSrc !== target && normSrc.startsWith(`${target}/`)) {
      return name;
    }
  }
  return null;
}

export function partitionInFlightConflicts(
  transfers: TransferJob[],
  toEndpointKey: string,
  toLabel: string,
  targetDir: string,
  srcPaths: string[],
): { activeNames: string[]; remainingPaths: string[] } {
  const normTarget = normalizeDirPath(targetDir);
  const activeSet = new Set<string>();
  for (const job of transfers) {
    if (job.state !== "queued" && job.state !== "running") continue;
    const sameEndpoint = job.dstEndpointKey
      ? job.dstEndpointKey === toEndpointKey
      : job.dstLabel === toLabel;
    if (!sameEndpoint) continue;
    if (job.dstDir && normalizeDirPath(job.dstDir) !== normTarget) continue;
    if (job.itemNames && job.itemNames.length > 0) {
      for (const n of job.itemNames) activeSet.add(n);
    } else if (job.label) {
      activeSet.add(job.label);
    }
  }

  const activeNames: string[] = [];
  const remainingPaths: string[] = [];
  for (const p of srcPaths) {
    const name = extractPathBasename(p);
    if (activeSet.has(name)) {
      activeNames.push(name);
    } else {
      remainingPaths.push(p);
    }
  }
  return { activeNames, remainingPaths };
}

export function resolveFileStudioTargetSide(
  leftEp: string,
  rightEp: string,
  targetDeviceId: string,
): PaneSide {
  if (rightEp === targetDeviceId) return "right";
  if (leftEp === targetDeviceId) return "left";
  if (rightEp === "local" && leftEp !== "local") return "left";
  return "right";
}

export function partitionExistingConflicts(
  srcEntries: FileEntry[],
  dstEntries: FileEntry[],
  srcPaths: string[],
): { conflicts: TransferConflictItem[]; nonConflictPaths: string[] } {
  const srcByPath = new Map(srcEntries.map((e) => [e.path, e]));
  const dstByName = new Map(dstEntries.map((e) => [e.name, e]));
  const conflicts: TransferConflictItem[] = [];
  const nonConflictPaths: string[] = [];

  for (const p of srcPaths) {
    const name = extractPathBasename(p);
    const dst = dstByName.get(name);
    if (!dst) {
      nonConflictPaths.push(p);
      continue;
    }
    const src = srcByPath.get(p);
    const srcIsDir = Boolean(src?.isDir);
    const dstIsDir = dst.isDir;
    const srcSize = src && !src.isDir ? src.size : null;
    const dstSize = !dst.isDir ? dst.size : null;
    const contentCheck: ConflictContentCheck | undefined =
      !srcIsDir && !dstIsDir && srcSize !== null && dstSize !== null
        ? srcSize === dstSize
          ? "pending"
          : "diff"
        : undefined;
    conflicts.push({
      path: p,
      dstPath: dst.path,
      name,
      srcIsDir,
      dstIsDir,
      srcSize,
      dstSize,
      srcMtime: src?.mtime ?? null,
      dstMtime: dst.mtime ?? null,
      contentCheck,
    });
  }
  return { conflicts, nonConflictPaths };
}
