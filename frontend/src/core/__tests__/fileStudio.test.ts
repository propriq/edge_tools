import { describe, expect, it } from "vitest";
import { sortExplorerEntries } from "../fileKind";
import type { FileEntry } from "../types";
import {
  buildBreadcrumbs,
  canGoParentDir,
  computeCollapsedCrumbs,
  formatModeOctal,
  formatModeSymbolic,
  parentDirPath,
  parseOctalMode,
  pushPaneHistory,
  resolveFileStudioTargetSide,
  sortPaneEntries,
  suggestArchiveName,
  swapArchiveExtension,
  toggleSortField,
} from "../../features/transfer/fileStudioHelpers";

function entry(partial: Partial<FileEntry> & Pick<FileEntry, "name">): FileEntry {
  return {
    path: `/ws/${partial.name}`,
    isDir: false,
    isSymlink: false,
    size: 0,
    mtime: 0,
    mode: 0o644,
    editable: true,
    ...partial,
  };
}

describe("FileStudio sorting, navigation history and parent paths", () => {
  const sample: FileEntry[] = [
    entry({ name: "log10.txt", size: 200, mtime: 300 }),
    entry({ name: "log2.txt", size: 4096, mtime: 100 }),
    entry({ name: "zeta", isDir: true, size: 4096, mtime: 50 }),
    entry({ name: "alpha", isDir: true, size: 4096, mtime: 500 }),
    entry({ name: "app.log.gz", size: 512, mtime: 900, editable: false }),
  ];

  it("sorts naturally by name with directories pinned first", () => {
    const asc = sortPaneEntries(sample, { field: "name", dir: "asc", dirsFirst: true });
    expect(asc.map((e) => e.name)).toEqual([
      "alpha",
      "zeta",
      "app.log.gz",
      "log2.txt",
      "log10.txt",
    ]);

    const desc = sortPaneEntries(sample, { field: "name", dir: "desc", dirsFirst: true });
    expect(desc.map((e) => e.name)).toEqual([
      "zeta",
      "alpha",
      "log10.txt",
      "log2.txt",
      "app.log.gz",
    ]);
  });

  it("sorts by size and mtime cleanly while keeping directories grouped at top", () => {
    const bySizeDesc = sortPaneEntries(sample, { field: "size", dir: "desc", dirsFirst: true });
    expect(bySizeDesc.map((e) => e.name)).toEqual([
      "alpha",
      "zeta",
      "log2.txt",
      "app.log.gz",
      "log10.txt",
    ]);

    const byMtimeDesc = sortPaneEntries(sample, { field: "mtime", dir: "desc", dirsFirst: true });
    expect(byMtimeDesc.map((e) => e.name)).toEqual([
      "alpha",
      "zeta",
      "app.log.gz",
      "log10.txt",
      "log2.txt",
    ]);
  });

  it("picks intuitive default direction when switching sort columns", () => {
    const init = { field: "name" as const, dir: "asc" as const, dirsFirst: true };
    expect(toggleSortField(init, "name")).toEqual({
      field: "name",
      dir: "desc",
      dirsFirst: true,
    });
    expect(toggleSortField(init, "mtime")).toEqual({
      field: "mtime",
      dir: "desc",
      dirsFirst: true,
    });
    expect(toggleSortField(init, "size")).toEqual({
      field: "size",
      dir: "desc",
      dirsFirst: true,
    });
    expect(
      toggleSortField({ field: "mtime", dir: "desc", dirsFirst: true }, "name"),
    ).toEqual({
      field: "name",
      dir: "asc",
      dirsFirst: true,
    });
  });

  it("computes parent directory safely across POSIX, tilde and Windows paths", () => {
    expect(parentDirPath("/home/erc2500/workspace")).toBe("/home/erc2500");
    expect(parentDirPath("/home")).toBe("/");
    expect(parentDirPath("/")).toBe("/");
    expect(canGoParentDir("/")).toBe(false);
    expect(canGoParentDir("/home")).toBe(true);

    expect(parentDirPath("~/workspace/logs")).toBe("~/workspace");
    expect(parentDirPath("~/workspace")).toBe("~");
    expect(canGoParentDir("~/workspace")).toBe(true);

    expect(parentDirPath("C:\\Users\\qht\\Downloads")).toBe("C:\\Users\\qht");
    expect(parentDirPath("C:\\Users")).toBe("C:\\");
    expect(canGoParentDir("C:\\")).toBe(false);
    expect(canGoParentDir("C:\\Users")).toBe(true);
  });

  it("maintains browser-style directory history stack without consecutive duplicates", () => {
    let state = pushPaneHistory([], -1, "/home/erc");
    expect(state).toEqual({ history: ["/home/erc"], historyIndex: 0 });

    // Refreshing the same path must not duplicate entries
    state = pushPaneHistory(state.history, state.historyIndex, "/home/erc");
    expect(state).toEqual({ history: ["/home/erc"], historyIndex: 0 });

    state = pushPaneHistory(state.history, state.historyIndex, "/home/erc/ws");
    state = pushPaneHistory(state.history, state.historyIndex, "/home/erc/ws/logs");
    expect(state).toEqual({
      history: ["/home/erc", "/home/erc/ws", "/home/erc/ws/logs"],
      historyIndex: 2,
    });

    // Go back to index 1, then navigate to a new branch -> forward stack truncated
    state = pushPaneHistory(state.history, 1, "/var/log");
    expect(state).toEqual({
      history: ["/home/erc", "/home/erc/ws", "/var/log"],
      historyIndex: 2,
    });
  });

  it("supports Explorer sort modes (smart, name-asc, mtime-desc, size-desc)", () => {
    const entries: FileEntry[] = [
      entry({ name: "2026-11-20", isDir: true, mtime: 100 }),
      entry({ name: "2026-11-28", isDir: true, mtime: 50 }),
      entry({ name: "config", isDir: true, mtime: 999 }),
      entry({ name: "a.log.gz", size: 9000, mtime: 999 }),
      entry({ name: "z.log", size: 100, mtime: 200 }),
      entry({ name: "b.log", size: 500, mtime: 800 }),
    ];

    expect(sortExplorerEntries(entries, "smart").map((e) => e.name)).toEqual([
      "2026-11-28",
      "2026-11-20",
      "config",
      "b.log",
      "z.log",
      "a.log.gz",
    ]);
    expect(sortExplorerEntries(entries, "mtime-desc").map((e) => e.name)).toEqual([
      "config",
      "2026-11-20",
      "2026-11-28",
      "a.log.gz",
      "b.log",
      "z.log",
    ]);
    expect(sortExplorerEntries(entries, "size-desc").map((e) => e.name)).toEqual([
      "2026-11-20",
      "2026-11-28",
      "config",
      "a.log.gz",
      "b.log",
      "z.log",
    ]);
  });

  it("formats and parses Unix permission modes and suggests archive names cleanly", () => {
    expect(formatModeSymbolic(0o755)).toBe("rwxr-xr-x");
    expect(formatModeSymbolic(0o644)).toBe("rw-r--r--");
    expect(formatModeSymbolic(0o600)).toBe("rw-------");

    expect(formatModeOctal(0o755)).toBe("755");
    expect(formatModeOctal(0o4755)).toBe("4755");
    expect(parseOctalMode("755")).toBe(0o755);
    expect(parseOctalMode("0644")).toBe(0o644);
    expect(parseOctalMode("888")).toBeNull();
    expect(parseOctalMode("75")).toBeNull();

    expect(suggestArchiveName(["config.yaml"], "tar.gz")).toBe("config.yaml.tar.gz");
    expect(suggestArchiveName(["old.tar.gz"], "zip")).toBe("old.zip");
    expect(suggestArchiveName(["a.txt", "b.txt"], "tar.gz")).toMatch(/^archive-\d{8}-\d{4}\.tar\.gz$/);
    expect(swapArchiveExtension("bundle.tar.gz", "zip")).toBe("bundle.zip");
    expect(swapArchiveExtension("bundle.zip", "tar.gz")).toBe("bundle.tar.gz");
  });

  it("picks the right FileStudio pane side when jumping from FileExplorer", () => {
    // Standard local (left) + remote (right)
    expect(resolveFileStudioTargetSide("local", "dev-1", "dev-1")).toBe("right");
    expect(resolveFileStudioTargetSide("local", "dev-1", "dev-2")).toBe("right");
    // Swapped panes: remote on left, local on right
    expect(resolveFileStudioTargetSide("dev-1", "local", "dev-1")).toBe("left");
    expect(resolveFileStudioTargetSide("dev-1", "local", "dev-2")).toBe("left");
    // Two remote panes: preserve the other device pane when target already lives on left
    expect(resolveFileStudioTargetSide("dev-1", "dev-2", "dev-1")).toBe("left");
    expect(resolveFileStudioTargetSide("dev-1", "dev-2", "dev-2")).toBe("right");
    // Both local fallback
    expect(resolveFileStudioTargetSide("local", "local", "dev-1")).toBe("right");
  });

  it("collapses intermediate breadcrumbs while keeping root and trailing dirs visible", () => {
    const crumbs = buildBreadcrumbs("/home/robot/workspace/camera_node/stream/logs");
    const widths = [18, 38, 60, 74, 82, 38, 38];

    // Plenty of space -> no collapsing
    const full = computeCollapsedCrumbs(crumbs, widths, 600, 14, 26);
    expect(full.hidden).toEqual([]);
    expect(full.head.map((c) => c.label)).toEqual([
      "/",
      "home",
      "robot",
      "workspace",
      "camera_node",
      "stream",
      "logs",
    ]);

    // Medium space -> keeps `/` + `···` + `camera_node > stream > logs`
    const medium = computeCollapsedCrumbs(crumbs, widths, 270, 14, 26);
    expect(medium.head.map((c) => c.label)).toEqual(["/"]);
    expect(medium.hidden.map((c) => c.label)).toEqual(["home", "robot", "workspace"]);
    expect(medium.tail.map((c) => c.label)).toEqual(["camera_node", "stream", "logs"]);

    // Tight space -> keeps `/` + `···` + `logs`
    const tight = computeCollapsedCrumbs(crumbs, widths, 120, 14, 26);
    expect(tight.head.map((c) => c.label)).toEqual(["/"]);
    expect(tight.hidden.map((c) => c.label)).toEqual([
      "home",
      "robot",
      "workspace",
      "camera_node",
      "stream",
    ]);
    expect(tight.tail.map((c) => c.label)).toEqual(["logs"]);
  });
});
