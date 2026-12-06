import { describe, expect, it } from "vitest";
import {
  buildExplorerShortcuts,
  buildPathCrumbs,
  extractDateFromPath,
  filterPreviewableLogDates,
  isTextPreviewable,
  parseDateDirName,
  planLatestDateTransition,
  resolveDefaultExplorerTarget,
  sortExplorerEntries,
} from "../fileKind";
import type { Bookmark, FileEntry, LogDateGroup } from "../types";

describe("fileKind log filtering and path breadcrumbs", () => {
  it("filters out binary archives like .zip and .bag from log date groups", () => {
    const groups: LogDateGroup[] = [
      {
        date: "2026-11-28",
        label: "今天 · 11-28",
        isToday: true,
        files: [
          {
            name: "archive-20261123-172206.zip",
            path: "/logs/archive-20261123-172206.zip",
            size: 11_500_000_000,
            mtime: 100,
            isGz: false,
            active: false,
          },
          {
            name: "nav_planner.log",
            path: "/logs/nav_planner.log",
            size: 2048,
            mtime: 200,
            isGz: false,
            active: true,
          },
          {
            name: "sensor.log.gz",
            path: "/logs/sensor.log.gz",
            size: 1024,
            mtime: 180,
            isGz: true,
            active: false,
          },
        ],
      },
      {
        date: "2026-11-26",
        label: "2026-11-26",
        isToday: false,
        files: [
          {
            name: "capture.bag",
            path: "/logs/capture.bag",
            size: 500_000,
            mtime: 50,
            isGz: false,
            active: false,
          },
          {
            name: "bundle.tar.gz",
            path: "/logs/bundle.tar.gz",
            size: 100_000,
            mtime: 40,
            isGz: true,
            active: false,
          },
        ],
      },
    ];

    const filtered = filterPreviewableLogDates(groups);
    expect(filtered).toHaveLength(1);
    expect(filtered[0].date).toBe("2026-11-28");
    expect(filtered[0].files.map((f) => f.name)).toEqual([
      "nav_planner.log",
      "sensor.log.gz",
    ]);
    expect(isTextPreviewable("Mac-SSH公钥.pub")).toBe(true);
    expect(isTextPreviewable("archive.zip")).toBe(false);
  });

  it("builds compact clickable breadcrumbs with ellipsis parent jump", () => {
    expect(buildPathCrumbs("~/workspace/logs")).toEqual([
      { label: "~", fullPath: "~" },
      { label: "workspace", fullPath: "~/workspace" },
      { label: "logs", fullPath: "~/workspace/logs" },
    ]);

    expect(buildPathCrumbs("/home/unitree/ws/robot/logs")).toEqual([
      { label: "…", fullPath: "/home/unitree", isEllipsis: true },
      { label: "ws", fullPath: "/home/unitree/ws" },
      { label: "robot", fullPath: "/home/unitree/ws/robot" },
      { label: "logs", fullPath: "/home/unitree/ws/robot/logs" },
    ]);

    expect(buildPathCrumbs("/")).toEqual([{ label: "/", fullPath: "/" }]);
  });

  it("orders explorer shortcuts by persisted drag order and treats #1 as default opening dir", () => {
    const dev = { logRoot: "~/workspace/logs", defaultDir: "~/workspace" };
    const bookmarks: Bookmark[] = [
      {
        id: "bm-ros",
        scope: "remote",
        label: "ROS 日志",
        path: "/var/log/ros",
        isLogs: true,
        sortOrder: 0,
      },
      {
        id: "bm-dup",
        scope: "remote",
        label: "重复日志",
        path: "~/workspace/logs",
        isLogs: true,
        sortOrder: 1,
      },
    ];

    const defaultList = buildExplorerShortcuts(dev, bookmarks);
    expect(defaultList.map((i) => i.key)).toEqual(["logRoot", "defaultDir", "bm:bm-ros"]);
    expect(resolveDefaultExplorerTarget(dev, bookmarks)).toEqual({
      mode: "logs",
      path: "~/workspace/logs",
    });

    const reordered = buildExplorerShortcuts(dev, bookmarks, ["defaultDir", "bm:bm-ros", "logRoot"]);
    expect(reordered.map((i) => i.key)).toEqual(["defaultDir", "bm:bm-ros", "logRoot"]);
    expect(resolveDefaultExplorerTarget(dev, bookmarks, ["defaultDir", "bm:bm-ros", "logRoot"])).toEqual({
      mode: "dir",
      path: "~/workspace",
    });
  });

  it("parses date folder names, sorts date dirs newest-first, and finds the latest date subdir", () => {
    expect(parseDateDirName("2026-11-29")).toBe("2026-11-29");
    expect(parseDateDirName("20261128")).toBe("2026-11-28");
    expect(parseDateDirName("2026_11_27")).toBe("2026-11-27");
    expect(parseDateDirName("99999999")).toBeNull();
    expect(parseDateDirName("archive")).toBeNull();

    const mkEntry = (name: string, isDir: boolean): FileEntry => ({
      name,
      path: `/logs/${name}`,
      isDir,
      isSymlink: false,
      size: isDir ? 0 : 128,
      mtime: 1000,
      mode: isDir ? 0o755 : 0o644,
      editable: !isDir,
    });

    const entries: FileEntry[] = [
      mkEntry("ctrl.log.10.gz", false),
      mkEntry("2026-11-27", true),
      mkEntry("archive", true),
      mkEntry("ctrl.log", false),
      mkEntry("20261129", true),
      mkEntry("ctrl.log.2.gz", false),
      mkEntry("2026-11-28", true),
    ];

    const sorted = sortExplorerEntries(entries);
    expect(sorted.map((e) => e.name)).toEqual([
      "20261129",
      "2026-11-28",
      "2026-11-27",
      "archive",
      "ctrl.log",
      "ctrl.log.2.gz",
      "ctrl.log.10.gz",
    ]);

    expect(extractDateFromPath("/logs/2026-11-28/ctrl.log")).toBe("2026-11-28");
    expect(extractDateFromPath("/logs/20261129")).toBe("2026-11-29");
    expect(extractDateFromPath("/etc/robot/config.yaml")).toBeNull();
  });

  it("auto-follows newer log dates across days, matches previous filename, and respects same-day manual pin", () => {
    const dates: LogDateGroup[] = [
      {
        date: "2026-11-29",
        label: "今天 · 11-29",
        isToday: true,
        files: [
          { name: "alpha.log", path: "/logs/2026-11-29/alpha.log", size: 10, mtime: 200, isGz: false, active: true },
          { name: "ctrl.log", path: "/logs/2026-11-29/ctrl.log", size: 20, mtime: 210, isGz: false, active: true },
        ],
      },
      {
        date: "2026-11-28",
        label: "昨天 · 11-28",
        isToday: false,
        files: [
          { name: "ctrl.log", path: "/logs/2026-11-28/ctrl.log", size: 20, mtime: 100, isGz: false, active: false },
        ],
      },
    ];

    // 1. Returned the next day while followLatestDate=true -> advance to 11-29 and match ctrl.log!
    const nextDay = planLatestDateTransition({
      currentActiveDate: "2026-11-28",
      currentDayHasTabs: true,
      previousActiveFileName: "ctrl.log",
      followLatestDate: true,
      todayCalendarDate: "2026-11-29",
      previewableDates: dates,
    });
    expect(nextDay.nextActiveDate).toBe("2026-11-29");
    expect(nextDay.advancedToNewerDate).toBe(true);
    expect(nextDay.nextFollowLatestDate).toBe(true);
    expect(nextDay.preferredAutoOpenFile?.file.path).toBe("/logs/2026-11-29/ctrl.log");

    // 2. Manually pinned 11-28 earlier TODAY -> stay on 11-28 without yanking user away
    const sameDayPinned = planLatestDateTransition({
      currentActiveDate: "2026-11-28",
      currentDayHasTabs: true,
      previousActiveFileName: "ctrl.log",
      followLatestDate: false,
      datePinnedOn: "2026-11-29",
      todayCalendarDate: "2026-11-29",
      previewableDates: dates,
    });
    expect(sameDayPinned.nextActiveDate).toBe("2026-11-28");
    expect(sameDayPinned.advancedToNewerDate).toBe(false);
    expect(sameDayPinned.nextFollowLatestDate).toBe(false);

    // 3. Pinned 11-27 YESTERDAY, returned TODAY -> pin expires & auto-advances to 11-29
    const expiredPin = planLatestDateTransition({
      currentActiveDate: "2026-11-27",
      currentDayHasTabs: true,
      previousActiveFileName: "missing.log",
      followLatestDate: false,
      datePinnedOn: "2026-11-28",
      todayCalendarDate: "2026-11-29",
      previewableDates: dates,
    });
    expect(expiredPin.nextActiveDate).toBe("2026-11-29");
    expect(expiredPin.advancedToNewerDate).toBe(true);
    expect(expiredPin.nextFollowLatestDate).toBe(true);
    expect(expiredPin.nextDatePinnedOn).toBeUndefined();
    expect(expiredPin.preferredAutoOpenFile?.file.name).toBe("alpha.log");
  });
});
