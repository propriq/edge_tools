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
