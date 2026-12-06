import type { DockDensity } from "../../core/clientStorage";
import {
  getDownstreamDevices,
  resolveJumpChain,
} from "../../core/deviceAccent";
import { HIGH_LATENCY_MS } from "../../core/runtimeHelpers";
import type {
  DeviceRecord,
  DeviceRuntimeSnapshot,
  TransferJob,
} from "../../core/types";

export interface DockDensityPreset {
  id: DockDensity;
  label: string;
  desc: string;
  /** Uniform resting width of inactive capsules (px) */
  restWidth: number;
  /** Minimum expanded width for the active capsule (px) */
  activeMinWidth: number;
  /** Maximum expanded width for the active capsule (px) */
  activeMaxWidth: number;
  /** Device name font size (px) */
  nameSize: number;
  /** IP & live telemetry font size (px) */
  subSize: number;
  /** Capsule height (px) */
  pillHeight: number;
  /** Coupled titlebar height (px) */
  titlebarHeight: number;
  /** Coupled vertical flip-slot height matching subSize line height (px) */
  flipHeight: number;
}

export const DOCK_DENSITY_PRESETS: readonly DockDensityPreset[] = [
  {
    id: "compact",
    label: "紧凑",
    desc: "126px · IP 10px",
    restWidth: 126,
    activeMinWidth: 164,
    activeMaxWidth: 220,
    nameSize: 11.5,
    subSize: 10,
    pillHeight: 36,
    titlebarHeight: 48,
    flipHeight: 13,
  },
  {
    id: "default",
    label: "标准",
    desc: "148px · IP 11px",
    restWidth: 148,
    activeMinWidth: 188,
    activeMaxWidth: 256,
    nameSize: 12.5,
    subSize: 11,
    pillHeight: 39,
    titlebarHeight: 52,
    flipHeight: 14,
  },
  {
    id: "spacious",
    label: "宽裕",
    desc: "174px · IP 11.5px",
    restWidth: 174,
    activeMinWidth: 214,
    activeMaxWidth: 296,
    nameSize: 13,
    subSize: 11.5,
    pillHeight: 42,
    titlebarHeight: 56,
    flipHeight: 15,
  },
];

export function getDockDensityPreset(density: DockDensity): DockDensityPreset {
  return (
    DOCK_DENSITY_PRESETS.find((p) => p.id === density) || DOCK_DENSITY_PRESETS[1]
  );
}

/**
 * Applies all mathematically coupled CSS variables for the chosen topbar density
 * atomically to `:root`, guaranteeing zero vertical/flip-slot clipping across presets.
 */
export function applyDockDensityToRoot(density: DockDensity): void {
  if (typeof document === "undefined") return;
  const p = getDockDensityPreset(density);
  const el = document.documentElement;
  el.style.setProperty("--h-titlebar", `${p.titlebarHeight}px`);
  el.style.setProperty("--dock-pill-h", `${p.pillHeight}px`);
  el.style.setProperty("--dock-name-fs", `${p.nameSize}px`);
  el.style.setProperty("--dock-sub-fs", `${p.subSize}px`);
  el.style.setProperty("--dock-flip-h", `${p.flipHeight}px`);
}

let cachedMeasureCtx: CanvasRenderingContext2D | null | undefined;

function estimateTextPx(text: string, fontSizePx: number, isMono: boolean): number {
  if (!text) return 0;
  if (
    typeof document !== "undefined" &&
    typeof navigator !== "undefined" &&
    !/jsdom/i.test(navigator.userAgent || "") &&
    cachedMeasureCtx !== null
  ) {
    if (cachedMeasureCtx === undefined) {
      try {
        cachedMeasureCtx = document.createElement("canvas").getContext("2d");
      } catch {
        cachedMeasureCtx = null;
      }
    }
    if (cachedMeasureCtx) {
      cachedMeasureCtx.font = isMono
        ? `450 ${fontSizePx}px "SF Mono", Menlo, Consolas, monospace`
        : `600 ${fontSizePx}px -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif`;
      return cachedMeasureCtx.measureText(text).width;
    }
  }
  // Deterministic fallback for non-DOM unit tests (CJK ~1em, ASCII ~0.58em)
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide = code > 0x2e7f;
    width += fontSizePx * (isWide ? 1.0 : isMono ? 0.61 : 0.56);
  }
  return width;
}

/**
 * macOS Finder-style smart middle truncation for inactive capsules:
 * preserves BOTH the leading site/model prefix AND the trailing robot ID / role suffix
 * (e.g. `Robot-SiteA-巡检01` -> `Robot-Site…巡检01`) so twin robots remain instantly distinguishable.
 */
export function formatMiddleElideName(
  name: string,
  maxPx: number,
  fontSizePx: number,
): string {
  const trimmed = name.trim();
  if (!trimmed || estimateTextPx(trimmed, fontSizePx, false) <= maxPx) {
    return trimmed;
  }

  const chars = Array.from(trimmed);
  if (chars.length <= 6) return trimmed;

  // Prefer the last hyphen/underscore segment when reasonable (e.g. `巡检01`, `unitree`, `gw`)
  let tailLen = 4;
  const sepIdx = Math.max(trimmed.lastIndexOf("-"), trimmed.lastIndexOf("_"));
  if (sepIdx > 1) {
    const segChars = Array.from(trimmed.slice(sepIdx + 1));
    if (segChars.length >= 2 && segChars.length <= 7) {
      tailLen = segChars.length;
    }
  }

  // Ensure tail itself never consumes almost the whole budget
  while (
    tailLen > 2 &&
    estimateTextPx(`…${chars.slice(-tailLen).join("")}`, fontSizePx, false) > maxPx * 0.58
  ) {
    tailLen -= 1;
  }

  const tail = chars.slice(-tailLen).join("");
  const headChars = chars.slice(0, Math.max(1, chars.length - tailLen));

  while (
    headChars.length > 2 &&
    estimateTextPx(`${headChars.join("")}…${tail}`, fontSizePx, false) > maxPx
  ) {
    headChars.pop();
  }

  const cleanHead = headChars.join("").replace(/[-_\s]+$/, "") || headChars.join("");
  return `${cleanHead}…${tail}`;
}

export interface ComputeDockPillWidthOptions {
  /** Override rendered name when host capsule displays a folded companion board */
  displayName?: string;
  /** Compact inline board badge (e.g. `Unitree`, `ERC`) shown next to robot name */
  boardBadge?: string;
}

/**
 * Computes exact pixel width for a device capsule under Scheme C:
 * - Inactive capsules share the uniform `preset.restWidth` (clean architectural rhythm).
 * - The active capsule continuously blooms to fit the full device name (+ optional
 *   companion board badge) & full IP + telemetry within `[activeMinWidth, activeMaxWidth]`.
 */
export function computeDockPillWidth(
  device: DeviceRecord,
  vm: DockCapsuleViewModel,
  isActive: boolean,
  preset: DockDensityPreset,
  extra?: ComputeDockPillWidthOptions,
): number {
  if (!isActive) return preset.restWidth;

  const termExtra = vm.hasActiveTerminal ? 15 : 0;
  const badgeExtra = extra?.boardBadge
    ? Math.ceil(estimateTextPx(extra.boardBadge, 9.5, false)) + 16
    : 0;
  const namePx =
    estimateTextPx(extra?.displayName ?? device.name, preset.nameSize, false) +
    termExtra +
    badgeExtra;

  const subParts = [
    vm.activeMain.leading?.text,
    vm.activeMain.host,
    vm.activeMain.trailing?.text,
  ].filter(Boolean);
  const subPx = estimateTextPx(subParts.join(" · "), preset.subSize, true);

  // Horizontal chrome: padding(20) + status dot(6.5) + gap(6.5) + breathing(8) = 41px
  const natural = Math.ceil(Math.max(namePx, subPx) + 41);
  // Allow modest extra bloom ceiling (+38px) when displaying an inline companion board badge
  const maxWidth = preset.activeMaxWidth + (extra?.boardBadge ? 38 : 0);
  return Math.max(preset.activeMinWidth, Math.min(maxWidth, natural));
}

export type DockTone = "muted" | "ok" | "warn" | "err" | "xfer";
export type DockStatusKind = "live" | "warm" | "warn" | "reconn" | "err" | "cool";

export interface DockInactiveSubLine {
  /** Optional jump-host prefix (e.g. `↳ jump-gw`), ellipsizable on narrow capsules */
  prefix?: string;
  text: string;
  tone: DockTone;
  /** Optional concise lease suffix (e.g. `>_`) */
  suffix?: string;
}

export interface DockActiveSubLine {
  /** Urgent state placed ahead of host (e.g. `重连 #2`, `已断线`) */
  leading?: { text: string; tone: DockTone };
  host: string;
  /** Calm telemetry placed after host (e.g. `14ms`, `传输中`, `保温`, `待机`) */
  trailing?: { text: string; tone: DockTone };
}

export interface DockActiveTopoPreview {
  routeKind: "local" | "direct" | "directJump" | "hop";
  /** Immediate upstream jump-host name when `routeKind === "hop"` */
  parentName?: string;
  /** Total upstream hops (>= 1) when `routeKind === "hop"` */
  hopCount?: number;
  /** Downstream count (> 0) when `routeKind === "directJump"` */
  downstreamCount?: number;
  /** Calm whisper micro-hint for ② 拓扑微标 hover flip (no boxed CTA badges) */
  hintText: string;
}

export interface DockCapsuleViewModel {
  statusKind: DockStatusKind;
  /** Full untruncated endpoint shown on inactive hover-flip & active rest line */
  hostText: string;
  hasActiveTerminal: boolean;
  transferPct: number | null;
  inactiveMain: DockInactiveSubLine;
  activeMain: DockActiveSubLine;
  activeTopoPreview: DockActiveTopoPreview;
}

export function formatDockFullHost(device: DeviceRecord): string {
  if (device.kind === "local") return "localhost";
  const activeRoute = device.routes.find((r) => r.isActive);
  const host = (activeRoute?.host || device.host || "").trim() || "未设地址";
  const port = activeRoute?.port ?? device.port;
  if (port && port !== 22) return `${host}:${port}`;
  return host;
}

export function computeTransferPctByDeviceId(
  devices: readonly DeviceRecord[],
  transfers: readonly TransferJob[],
): Map<string, number> {
  const out = new Map<string, number>();
  if (transfers.length === 0 || devices.length === 0) return out;

  const activeJobs = transfers.filter(
    (j) => j.state === "running" || j.state === "queued",
  );
  if (activeJobs.length === 0) return out;

  for (const d of devices) {
    const job = activeJobs.find(
      (j) => j.dstLabel === d.name || j.srcLabel === d.name,
    );
    if (!job) continue;
    const pct =
      job.bytesTotal > 0
        ? Math.max(8, Math.min(100, Math.round((job.bytesDone / job.bytesTotal) * 100)))
        : 45;
    out.set(d.id, pct);
  }
  return out;
}

export function describeDockCapsule(
  device: DeviceRecord,
  snap: DeviceRuntimeSnapshot | undefined,
  allDevices: readonly DeviceRecord[],
  transferPct: number | null,
): DockCapsuleViewModel {
  const hostText = formatDockFullHost(device);
  const hasActiveTerminal = Boolean(
    snap?.leases.some((l) => l.kind === "activeTerminal"),
  );
  const hopChain = resolveJumpChain(device, allDevices);
  const immediateJump = hopChain.length > 0 ? hopChain[hopChain.length - 1] : null;
  const downstreamCount =
    device.kind === "local" ? 0 : getDownstreamDevices(device.id, allDevices).length;

  let activeTopoPreview: DockActiveTopoPreview;
  if (device.kind === "local") {
    activeTopoPreview = { routeKind: "local", hintText: "本机详情 · 点击展开" };
  } else if (immediateJump) {
    activeTopoPreview = {
      routeKind: "hop",
      parentName: immediateJump.name,
      hopCount: hopChain.length,
      hintText: "链路与板卡 · 点击展开",
    };
  } else if (downstreamCount > 0) {
    activeTopoPreview = {
      routeKind: "directJump",
      downstreamCount,
      hintText: "链路与板卡 · 点击展开",
    };
  } else {
    activeTopoPreview = {
      routeKind: "direct",
      hintText: "连接控制 · 点击展开",
    };
  }

  const phase = snap?.phase;

  if (!phase || phase.phase === "cold" || phase.phase === "cool") {
    const idleLabel = device.kind === "local" ? "本机" : "待机";
    return {
      statusKind: "cool",
      hostText,
      hasActiveTerminal,
      transferPct,
      inactiveMain:
        transferPct !== null
          ? { text: "传输中", tone: "xfer" }
          : immediateJump
            ? { prefix: `↳ ${immediateJump.name}`, text: idleLabel, tone: "muted" }
            : { text: idleLabel, tone: "muted" },
      activeMain:
        transferPct !== null
          ? { host: hostText, trailing: { text: "传输中", tone: "xfer" } }
          : { host: hostText, trailing: { text: idleLabel, tone: "muted" } },
      activeTopoPreview,
    };
  }

  if (phase.phase === "connecting") {
    const label = phase.attempt > 1 ? `连接 #${phase.attempt}…` : "连接中…";
    return {
      statusKind: "reconn",
      hostText,
      hasActiveTerminal,
      transferPct,
      inactiveMain: { text: label, tone: "warn" },
      activeMain: { leading: { text: label, tone: "warn" }, host: hostText },
      activeTopoPreview,
    };
  }

  if (phase.phase === "reconnecting") {
    const label = phase.attempt > 0 ? `重连 #${phase.attempt}…` : "重连中…";
    return {
      statusKind: "reconn",
      hostText,
      hasActiveTerminal,
      transferPct,
      inactiveMain: { text: label, tone: "warn" },
      activeMain: { leading: { text: label, tone: "warn" }, host: hostText },
      activeTopoPreview,
    };
  }

  if (phase.phase === "offline") {
    return {
      statusKind: "err",
      hostText,
      hasActiveTerminal,
      transferPct,
      inactiveMain: { text: "已断线", tone: "err" },
      activeMain: { leading: { text: "已断线", tone: "err" }, host: hostText },
      activeTopoPreview,
    };
  }

  if (phase.phase === "warmIdle") {
    const suffix = hasActiveTerminal ? ">_" : undefined;
    return {
      statusKind: "warm",
      hostText,
      hasActiveTerminal,
      transferPct,
      inactiveMain:
        transferPct !== null
          ? { text: "传输中", tone: "xfer" }
          : { text: "保温", tone: "muted", suffix },
      activeMain:
        transferPct !== null
          ? { host: hostText, trailing: { text: "传输中", tone: "xfer" } }
          : { host: hostText, trailing: { text: "保温", tone: "muted" } },
      activeTopoPreview,
    };
  }

  // phase.phase === "active"
  const ms = phase.latencyMs;
  const highLat = ms > HIGH_LATENCY_MS;

  if (snap?.catchingUp) {
    return {
      statusKind: "reconn",
      hostText,
      hasActiveTerminal,
      transferPct,
      inactiveMain: { text: "补齐中…", tone: "warn" },
      activeMain: { host: hostText, trailing: { text: "补齐中", tone: "warn" } },
      activeTopoPreview,
    };
  }

  const statusKind: DockStatusKind = highLat ? "warn" : "live";
  const latTone: DockTone = highLat ? "warn" : "ok";
  const latLabel = ms > 0 ? `${ms}ms` : "在线";

  let inactiveMain: DockInactiveSubLine;
  if (transferPct !== null) {
    inactiveMain = { text: "传输中", tone: "xfer" };
  } else if (highLat) {
    inactiveMain = { text: `${ms}ms 抖动`, tone: "warn" };
  } else if (immediateJump) {
    inactiveMain = {
      prefix: `↳ ${immediateJump.name}`,
      text: latLabel,
      tone: latTone,
    };
  } else {
    inactiveMain = {
      text: latLabel,
      tone: latTone,
      suffix: hasActiveTerminal ? ">_" : undefined,
    };
  }

  const activeMain: DockActiveSubLine =
    transferPct !== null
      ? { host: hostText, trailing: { text: "传输中", tone: "xfer" } }
      : { host: hostText, trailing: { text: latLabel, tone: latTone } };

  return {
    statusKind,
    hostText,
    hasActiveTerminal,
    transferPct,
    inactiveMain,
    activeMain,
    activeTopoPreview,
  };
}

/**
 * Pure slot geometry math for magnetic spring-reordering on the horizontal top-bar dock.
 * Works accurately across mixed pill widths (wide active pill vs uniform resting pills)
 * with zero oscillation or DOM-transform feedback loops.
 */
export function computeDockDragSlotLeft(
  widths: readonly number[],
  fromIdx: number,
  targetIdx: number,
  gap: number,
): number {
  let x = 0;
  let passed = 0;
  for (let i = 0; i < widths.length; i += 1) {
    if (i === fromIdx) continue;
    if (passed === targetIdx) break;
    x += widths[i] + gap;
    passed += 1;
  }
  return x;
}

export function computeDockDragTargetIndex(
  widths: readonly number[],
  fromIdx: number,
  currentToIdx: number,
  dragCenterX: number,
  gap: number,
  hysteresisPx = 6,
): number {
  const n = widths.length;
  if (n <= 1) return 0;
  const dragW = widths[fromIdx] ?? 0;

  let bestIdx = currentToIdx;
  const curCenter =
    computeDockDragSlotLeft(widths, fromIdx, currentToIdx, gap) + dragW / 2;
  let bestDist = Math.abs(dragCenterX - curCenter) - hysteresisPx;

  for (let k = 0; k < n; k += 1) {
    if (k === currentToIdx) continue;
    const slotCenter = computeDockDragSlotLeft(widths, fromIdx, k, gap) + dragW / 2;
    const dist = Math.abs(dragCenterX - slotCenter);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = k;
    }
  }
  return bestIdx;
}
