import type { UpdateInstallMode } from "./types";

export const REPO_GITEE_RELEASES_URL = "https://gitee.com/propriq/edge_tools/releases";
export const REPO_GITHUB_RELEASES_URL = "https://github.com/propriq/edge_tools/releases";

export function formatPackageFormatLabel(pkgFormat: string, platform: string): string {
  switch (pkgFormat) {
    case "macos-app":
      return "macOS App";
    case "windows-nsis":
      return "Windows NSIS";
    case "linux-appimage":
      return "Linux AppImage";
    case "linux-deb":
      return "Linux DEB";
    default:
      if (platform === "macos") return "macOS";
      if (platform === "windows") return "Windows";
      if (platform === "linux") return "Linux";
      return platform || "Desktop";
  }
}

export function formatUpdateSourceLabel(source: string): string {
  switch (source) {
    case "gitee":
      return "Gitee 镜像";
    case "github":
      return "GitHub Release";
    case "custom":
      return "自定义更新源";
    default:
      return source || "自动";
  }
}

export function formatInstallActionLabel(mode: UpdateInstallMode): string {
  switch (mode) {
    case "inApp":
      return "下载并应用内更新";
    case "debInstaller":
      return "下载 .deb 安装包";
    case "installer":
      return "下载新版安装包";
    case "manual":
      return "前往发布页下载";
  }
}

export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(val)} B` : `${val.toFixed(1)} ${units[idx]}`;
}

export function buildDebInstallCommand(filePath: string): string {
  const escaped = filePath.replace(/'/g, "'\\''");
  return `sudo apt install -y '${escaped}'`;
}

export function buildDiagnosticsSummary(info: {
  appVersion: string;
  gitCommit: string;
  platform: string;
  arch: string;
  packageFormat: string;
  renderMode: string;
}): string {
  return [
    `Edge Tools v${info.appVersion} (${info.gitCommit || "dev"})`,
    `Platform: ${info.platform}${info.arch ? `/${info.arch}` : ""} (${formatPackageFormatLabel(info.packageFormat, info.platform)})`,
    `Renderer: ${info.renderMode || "Native WebView"}`,
  ].join("\n");
}

/**
 * Extract up to `maxLines` concise, human-readable changelog lines from Release notes
 * for the floating update prompt card.
 */
export function extractReleaseSummaryLines(notes: string, maxLines = 4): string[] {
  if (!notes || maxLines <= 0) return [];
  const out: string[] = [];
  for (const rawLine of notes.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s/.test(trimmed)) continue;
    if (/^\*\*Full Changelog\*\*/i.test(trimmed)) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;

    const cleaned = trimmed
      .replace(/^[-*•]\s+/, "")
      .replace(/\s*\(`?[0-9a-f]{7,40}`?\)\s*$/i, "")
      .trim();
    if (!cleaned) continue;
    out.push(cleaned);
    if (out.length >= maxLines) break;
  }
  return out;
}

export type AutoUpdateCheckReason = "poll" | "wake" | "online";

/** Background periodic check cadence based on wall-clock time (1 hour). */
export const AUTO_UPDATE_POLL_INTERVAL_MS = 60 * 60 * 1000;
/** Minimum gap before re-checking on window focus/wake or network reconnect after a successful check (30 min). */
export const AUTO_UPDATE_WAKE_MIN_GAP_MS = 30 * 60 * 1000;
/** Retry gap after a failed silent check on poll/wake (10 min). */
export const AUTO_UPDATE_RETRY_GAP_MS = 10 * 60 * 1000;
/** Fast retry gap when OS reports network connectivity restored after a failed check (1 min). */
export const AUTO_UPDATE_ONLINE_RETRY_GAP_MS = 60 * 1000;
/** Lightweight wall-clock heartbeat tick so sleep/App Nap never causes multi-hour drift (5 min). */
export const AUTO_UPDATE_HEARTBEAT_TICK_MS = 5 * 60 * 1000;

export function shouldAutoOpenUpdatePrompt(params: {
  hasUpdate: boolean;
  latestVersion: string;
  dismissedVersion: string | null;
  settingsAboutOpen: boolean;
}): boolean {
  if (!params.hasUpdate || params.settingsAboutOpen) return false;
  const latest = params.latestVersion.trim();
  if (!latest) return false;
  return params.dismissedVersion !== latest;
}

export function shouldRunAutoUpdateCheck(params: {
  enabled: boolean;
  checking: boolean;
  downloading: boolean;
  readyToRestart: boolean;
  reason: AutoUpdateCheckReason;
  nowMs: number;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastFailedAt: number | null;
}): boolean {
  if (!params.enabled || params.checking || params.downloading || params.readyToRestart) {
    return false;
  }
  if (params.lastAttemptAt === null) {
    return true;
  }
  const lastAttemptFailed =
    params.lastFailedAt !== null &&
    (params.lastSuccessAt === null || params.lastFailedAt >= params.lastSuccessAt);
  if (lastAttemptFailed) {
    const elapsed = params.nowMs - params.lastAttemptAt;
    if (elapsed < 0) return true;
    const minGap =
      params.reason === "online" ? AUTO_UPDATE_ONLINE_RETRY_GAP_MS : AUTO_UPDATE_RETRY_GAP_MS;
    return elapsed >= minGap;
  }
  const refTs = params.lastSuccessAt ?? params.lastAttemptAt;
  const elapsed = params.nowMs - refTs;
  if (elapsed < 0) return true;
  const minGap =
    params.reason === "poll" ? AUTO_UPDATE_POLL_INTERVAL_MS : AUTO_UPDATE_WAKE_MIN_GAP_MS;
  return elapsed >= minGap;
}
