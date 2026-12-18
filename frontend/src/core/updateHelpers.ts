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

export interface ReleaseNoteItem {
  label?: string;
  text: string;
}

export interface ReleaseNoteSection {
  title?: string;
  items: ReleaseNoteItem[];
}

const LEGACY_SCOPE_LABELS: Record<string, string> = {
  devices: "设备管理",
  device: "设备管理",
  fleet: "设备库",
  files: "文件管理",
  file: "文件管理",
  explorer: "文件侧栏",
  transfer: "文件传输",
  terminal: "终端",
  logs: "日志",
  log: "日志",
  mqtt: "MQTT 调试",
  ssh: "SSH 连接",
  runtime: "连接管理",
  tunnel: "端口转发",
  devweb: "设备网页",
  web: "设备网页",
  updater: "软件更新",
  update: "软件更新",
  settings: "设置",
  linux: "Linux 适配",
  windows: "Windows 适配",
  macos: "macOS 适配",
  window: "窗口管理",
  lifecycle: "应用生命周期",
};

function mapLegacyScope(scope: string | undefined): string | undefined {
  if (!scope) return undefined;
  const labels: string[] = [];
  for (const part of scope.split(/[,/]/)) {
    const key = part.trim().toLowerCase();
    const mapped = LEGACY_SCOPE_LABELS[key];
    if (mapped && !labels.includes(mapped)) {
      labels.push(mapped);
    }
  }
  return labels.length > 0 ? labels.slice(0, 2).join("与") : undefined;
}

function parseReleaseNoteLine(rawText: string): ReleaseNoteItem | null {
  const cleaned = rawText
    .replace(/^[-*•]\s+/, "")
    .replace(/\s*\(`?[0-9a-f]{7,40}`?\)\s*$/i, "")
    .trim();
  if (!cleaned) return null;

  // Format: **模块名**：描述 or **模块名**: 描述
  const boldPrefix = cleaned.match(/^\*\*([^*]+)\*\*\s*[:：]\s*(.+)$/);
  if (boldPrefix) {
    const label = boldPrefix[1].trim();
    const text = boldPrefix[2].trim();
    if (text) return label ? { label, text } : { text };
  }

  // Legacy Conventional Commit format: feat(updater): 描述
  const conventional = cleaned.match(
    /^(?:feat|fix|perf|refactor|docs|chore|ci|test|style|build)(?:\(([^)]+)\))?!?:\s*(.+)$/i,
  );
  if (conventional) {
    const label = mapLegacyScope(conventional[1]);
    const text = conventional[2].trim();
    if (text) return label ? { label, text } : { text };
  }

  return { text: cleaned };
}

function isRedundantTopHeading(headingText: string): boolean {
  const t = headingText.trim();
  if (!t) return true;
  if (/^更新内容(?:\s*[（(].*[)）])?$/.test(t)) return true;
  if (/^\[?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\]?(?:\s*[-–—]\s*\d{4}-\d{2}-\d{2})?$/.test(t)) {
    return true;
  }
  return false;
}

/**
 * Parse Markdown release notes into structured sections and labeled items
 * for clean in-app rendering (handles both curated CHANGELOG format and legacy commit logs).
 */
export function parseReleaseNotes(notes: string): ReleaseNoteSection[] {
  if (!notes) return [];
  const sections: ReleaseNoteSection[] = [];
  let current: ReleaseNoteSection | null = null;
  let inDetails = false;

  const ensureSection = (): ReleaseNoteSection => {
    if (!current) {
      current = { items: [] };
      sections.push(current);
    }
    return current;
  };

  for (const rawLine of notes.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (/^<details\b/i.test(trimmed)) {
      inDetails = true;
      continue;
    }
    if (inDetails) {
      if (/<\/details>/i.test(trimmed)) {
        inDetails = false;
      }
      continue;
    }

    if (/^\*\*(?:Full Changelog|完整对比)\*\*\s*[:：]?/i.test(trimmed)) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;

    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      const headingText = headingMatch[1].trim();
      if (isRedundantTopHeading(headingText)) {
        continue;
      }
      current = { title: headingText, items: [] };
      sections.push(current);
      continue;
    }

    const item = parseReleaseNoteLine(trimmed);
    if (!item) continue;
    ensureSection().items.push(item);
  }

  return sections.filter((s) => s.items.length > 0);
}

/**
 * Extract up to `maxLines` concise, human-readable items from Release notes
 * for the floating update prompt card (prioritizing new features first).
 */
export function extractReleaseSummaryItems(notes: string, maxLines = 4): ReleaseNoteItem[] {
  if (!notes || maxLines <= 0) return [];
  const sections = parseReleaseNotes(notes);
  if (sections.length === 0) return [];

  const isFeatureSection = (title?: string) =>
    Boolean(title && /(新功能|新增|亮点|features?)/i.test(title));

  const ordered = [
    ...sections.filter((s) => isFeatureSection(s.title)),
    ...sections.filter((s) => !isFeatureSection(s.title)),
  ];

  const out: ReleaseNoteItem[] = [];
  for (const section of ordered) {
    for (const item of section.items) {
      out.push(item);
      if (out.length >= maxLines) return out;
    }
  }
  return out;
}

/**
 * Extract up to `maxLines` concise, human-readable changelog lines from Release notes
 * for the floating update prompt card.
 */
export function extractReleaseSummaryLines(notes: string, maxLines = 4): string[] {
  return extractReleaseSummaryItems(notes, maxLines).map((item) =>
    item.label ? `${item.label}：${item.text}` : item.text,
  );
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
