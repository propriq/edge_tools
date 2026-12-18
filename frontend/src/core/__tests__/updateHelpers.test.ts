import { describe, expect, it } from "vitest";
import {
  AUTO_UPDATE_ONLINE_RETRY_GAP_MS,
  AUTO_UPDATE_POLL_INTERVAL_MS,
  AUTO_UPDATE_RETRY_GAP_MS,
  AUTO_UPDATE_WAKE_MIN_GAP_MS,
  buildDebInstallCommand,
  buildDiagnosticsSummary,
  extractReleaseSummaryItems,
  extractReleaseSummaryLines,
  formatInstallActionLabel,
  formatPackageFormatLabel,
  formatUpdateBytes,
  formatUpdateSourceLabel,
  parseReleaseNotes,
  shouldAutoOpenUpdatePrompt,
  shouldRunAutoUpdateCheck,
} from "../updateHelpers";

describe("Update Helpers", () => {
  it("formats package format, update source, and install action labels accurately", () => {
    expect(formatPackageFormatLabel("macos-app", "macos")).toBe("macOS App");
    expect(formatPackageFormatLabel("windows-nsis", "windows")).toBe("Windows NSIS");
    expect(formatPackageFormatLabel("linux-appimage", "linux")).toBe("Linux AppImage");
    expect(formatPackageFormatLabel("linux-deb", "linux")).toBe("Linux DEB");

    expect(formatUpdateSourceLabel("gitee")).toBe("Gitee 镜像");
    expect(formatUpdateSourceLabel("github")).toBe("GitHub Release");
    expect(formatUpdateSourceLabel("custom")).toBe("自定义更新源");

    expect(formatInstallActionLabel("inApp")).toBe("下载并应用内更新");
    expect(formatInstallActionLabel("debInstaller")).toBe("下载 .deb 安装包");
    expect(formatInstallActionLabel("installer")).toBe("下载新版安装包");
    expect(formatInstallActionLabel("manual")).toBe("前往发布页下载");
  });

  it("formats byte sizes and safely shell-quotes Linux .deb install commands", () => {
    expect(formatUpdateBytes(0)).toBe("0 B");
    expect(formatUpdateBytes(512)).toBe("512 B");
    expect(formatUpdateBytes(1536)).toBe("1.5 KB");
    expect(formatUpdateBytes(14.5 * 1024 * 1024)).toBe("14.5 MB");

    expect(buildDebInstallCommand("/home/user/Downloads/Edge-Tools_0.2.2_amd64.deb")).toBe(
      "sudo apt install -y '/home/user/Downloads/Edge-Tools_0.2.2_amd64.deb'",
    );
    expect(buildDebInstallCommand("/tmp/o'reilly/pkg.deb")).toBe(
      "sudo apt install -y '/tmp/o'\\''reilly/pkg.deb'",
    );
  });

  it("builds a concise diagnostics summary for bug reports", () => {
    const out = buildDiagnosticsSummary({
      appVersion: "0.2.1",
      gitCommit: "21ca674",
      platform: "linux",
      arch: "x86_64",
      packageFormat: "linux-deb",
      renderMode: "GPU 原生 DMA-BUF 加速",
    });
    expect(out).toContain("Edge Tools v0.2.1 (21ca674)");
    expect(out).toContain("Platform: linux/x86_64 (Linux DEB)");
    expect(out).toContain("Renderer: GPU 原生 DMA-BUF 加速");
  });

  it("parses curated CHANGELOG notes cleanly, hides compare links/details, and prioritizes features", () => {
    const notes = [
      "## [v0.2.4] - 2026-12-16",
      "",
      "### 优化与修复",
      "- **分屏终端**：修复分屏环境下 Vim 滚轮跳动问题",
      "- **文件传输**：改为暂存目录原子解压",
      "",
      "### 新功能",
      "- **MQTT 调试**：新增后台多路循环发送任务面板",
      "- **文件侧栏**：新增右键快捷菜单",
      "",
      "<details>",
      "<summary>详细提交记录</summary>",
      "- ci(release): 精简发布附件",
      "</details>",
      "",
      "**完整对比**：https://github.com/propriq/edge_tools/compare/v0.2.3...v0.2.4",
    ].join("\n");

    expect(parseReleaseNotes(notes)).toEqual([
      {
        title: "优化与修复",
        items: [
          { label: "分屏终端", text: "修复分屏环境下 Vim 滚轮跳动问题" },
          { label: "文件传输", text: "改为暂存目录原子解压" },
        ],
      },
      {
        title: "新功能",
        items: [
          { label: "MQTT 调试", text: "新增后台多路循环发送任务面板" },
          { label: "文件侧栏", text: "新增右键快捷菜单" },
        ],
      },
    ]);

    // Summary prioritizes 新功能 before 优化与修复
    expect(extractReleaseSummaryItems(notes, 3)).toEqual([
      { label: "MQTT 调试", text: "新增后台多路循环发送任务面板" },
      { label: "文件侧栏", text: "新增右键快捷菜单" },
      { label: "分屏终端", text: "修复分屏环境下 Vim 滚轮跳动问题" },
    ]);
    expect(extractReleaseSummaryLines(notes, 2)).toEqual([
      "MQTT 调试：新增后台多路循环发送任务面板",
      "文件侧栏：新增右键快捷菜单",
    ]);
  });

  it("extracts concise release summary lines from legacy commit-style notes gracefully", () => {
    const notes = [
      "## 更新内容",
      "",
      "- feat(updater): 顶栏新增更新胶囊与右下角浮卡 (`a1b2c3d`)",
      "- fix(updater): 修复 macOS 应用内更新后重启界面异常 (`deadbeef`)",
      "- fix(logs): 修复虚拟列表向上滚动偶发白屏 (`1234567`)",
      "- refactor(files): 优化文件排序性能 (`89abcde`)",
      "- docs: 补充中文提交规范 (`fedcba9`)",
      "",
      "**Full Changelog**: https://github.com/propriq/edge_tools/compare/v0.2.2...v0.2.3",
    ].join("\n");

    expect(extractReleaseSummaryLines(notes, 3)).toEqual([
      "软件更新：顶栏新增更新胶囊与右下角浮卡",
      "软件更新：修复 macOS 应用内更新后重启界面异常",
      "日志：修复虚拟列表向上滚动偶发白屏",
    ]);
    expect(extractReleaseSummaryLines("", 4)).toEqual([]);
  });

  it("decides accurately when to auto-open the floating update prompt", () => {
    expect(
      shouldAutoOpenUpdatePrompt({
        hasUpdate: true,
        latestVersion: "0.2.3",
        dismissedVersion: null,
        settingsAboutOpen: false,
      }),
    ).toBe(true);
    expect(
      shouldAutoOpenUpdatePrompt({
        hasUpdate: true,
        latestVersion: "0.2.3",
        dismissedVersion: "0.2.3",
        settingsAboutOpen: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoOpenUpdatePrompt({
        hasUpdate: true,
        latestVersion: "0.2.4",
        dismissedVersion: "0.2.3",
        settingsAboutOpen: false,
      }),
    ).toBe(true);
    expect(
      shouldAutoOpenUpdatePrompt({
        hasUpdate: true,
        latestVersion: "0.2.3",
        dismissedVersion: null,
        settingsAboutOpen: true,
      }),
    ).toBe(false);
    expect(
      shouldAutoOpenUpdatePrompt({
        hasUpdate: false,
        latestVersion: "0.2.2",
        dismissedVersion: null,
        settingsAboutOpen: false,
      }),
    ).toBe(false);
  });

  it("throttles automatic update checks by wall-clock interval, wake cooldown, and failure retry", () => {
    const t0 = 1_700_000_000_000;
    const base = {
      enabled: true,
      checking: false,
      downloading: false,
      readyToRestart: false,
      lastAttemptAt: null as number | null,
      lastSuccessAt: null as number | null,
      lastFailedAt: null as number | null,
    };

    // Never checked -> runs immediately unless disabled or busy
    expect(shouldRunAutoUpdateCheck({ ...base, reason: "poll", nowMs: t0 })).toBe(true);
    expect(shouldRunAutoUpdateCheck({ ...base, enabled: false, reason: "poll", nowMs: t0 })).toBe(
      false,
    );
    expect(shouldRunAutoUpdateCheck({ ...base, checking: true, reason: "wake", nowMs: t0 })).toBe(
      false,
    );
    expect(
      shouldRunAutoUpdateCheck({ ...base, downloading: true, reason: "online", nowMs: t0 }),
    ).toBe(false);
    expect(
      shouldRunAutoUpdateCheck({ ...base, readyToRestart: true, reason: "poll", nowMs: t0 }),
    ).toBe(false);

    // After a successful check: poll waits 1h, wake/online wait 30m
    const afterOk = { ...base, lastAttemptAt: t0, lastSuccessAt: t0 + 500 };
    expect(
      shouldRunAutoUpdateCheck({
        ...afterOk,
        reason: "wake",
        nowMs: t0 + 500 + AUTO_UPDATE_WAKE_MIN_GAP_MS - 1,
      }),
    ).toBe(false);
    expect(
      shouldRunAutoUpdateCheck({
        ...afterOk,
        reason: "wake",
        nowMs: t0 + 500 + AUTO_UPDATE_WAKE_MIN_GAP_MS,
      }),
    ).toBe(true);
    expect(
      shouldRunAutoUpdateCheck({
        ...afterOk,
        reason: "poll",
        nowMs: t0 + 500 + AUTO_UPDATE_WAKE_MIN_GAP_MS,
      }),
    ).toBe(false);
    expect(
      shouldRunAutoUpdateCheck({
        ...afterOk,
        reason: "poll",
        nowMs: t0 + 500 + AUTO_UPDATE_POLL_INTERVAL_MS,
      }),
    ).toBe(true);

    // After a failed check: wake/poll retry after 10m, online retries after 1m
    const afterFail = { ...base, lastAttemptAt: t0, lastFailedAt: t0 + 200 };
    expect(
      shouldRunAutoUpdateCheck({
        ...afterFail,
        reason: "online",
        nowMs: t0 + AUTO_UPDATE_ONLINE_RETRY_GAP_MS - 1,
      }),
    ).toBe(false);
    expect(
      shouldRunAutoUpdateCheck({
        ...afterFail,
        reason: "online",
        nowMs: t0 + AUTO_UPDATE_ONLINE_RETRY_GAP_MS,
      }),
    ).toBe(true);
    expect(
      shouldRunAutoUpdateCheck({
        ...afterFail,
        reason: "wake",
        nowMs: t0 + AUTO_UPDATE_RETRY_GAP_MS - 1,
      }),
    ).toBe(false);
    expect(
      shouldRunAutoUpdateCheck({
        ...afterFail,
        reason: "wake",
        nowMs: t0 + AUTO_UPDATE_RETRY_GAP_MS,
      }),
    ).toBe(true);

    // Backward system clock jump should not deadlock future checks
    expect(shouldRunAutoUpdateCheck({ ...afterOk, reason: "poll", nowMs: t0 - 60_000 })).toBe(true);
  });
});
