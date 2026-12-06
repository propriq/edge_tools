import { describe, expect, it } from "vitest";
import { diffLines, validateSyntax } from "../diff";
import {
  buildBreadcrumbs,
  filterPaneEntries,
  isArchiveName,
  joinDir,
} from "../../features/transfer/fileStudioHelpers";

describe("Editor Diff & Syntax Checks", () => {
  it("computes line diffs and validates JSON/YAML", () => {
    const diffs = diffLines("a\nb\nc", "a\nb2\nc\nd");
    expect(diffs.some((d) => d.kind === "del" && d.text === "b")).toBe(true);
    expect(diffs.some((d) => d.kind === "add" && d.text === "b2")).toBe(true);
    expect(diffs.some((d) => d.kind === "add" && d.text === "d")).toBe(true);

    expect(validateSyntax("config.json", '{"ok":true}').ok).toBe(true);
    expect(validateSyntax("config.json", "{bad").ok).toBe(false);
    expect(validateSyntax("robot.yaml", "key:\n\tbad: 1").ok).toBe(false);
  });
});

describe("FileStudio Pure Helpers", () => {
  it("builds POSIX, tilde, and Windows breadcrumbs and joins directory paths cleanly", () => {
    expect(buildBreadcrumbs("~/workspace/config")).toEqual([
      { label: "~", path: "~" },
      { label: "workspace", path: "~/workspace" },
      { label: "config", path: "~/workspace/config" },
    ]);
    expect(buildBreadcrumbs("/var/log")).toEqual([
      { label: "/", path: "/" },
      { label: "var", path: "/var" },
      { label: "log", path: "/var/log" },
    ]);
    expect(buildBreadcrumbs("C:\\Users\\robot")).toEqual([
      { label: "C:\\", path: "C:\\" },
      { label: "Users", path: "C:\\Users" },
      { label: "robot", path: "C:\\Users\\robot" },
    ]);

    expect(joinDir("/home/robot/", "logs")).toBe("/home/robot/logs");
    expect(joinDir("C:\\Users\\robot\\", "logs")).toBe("C:\\Users\\robot\\logs");
    expect(isArchiveName("release.tar.gz")).toBe(true);
    expect(isArchiveName("notes.txt")).toBe(false);

    const entries = [
      { name: ".env", path: "/.env", isDir: false, isSymlink: false, size: 12, mtime: 0, mode: 0o644, editable: true },
      { name: "app.log", path: "/app.log", isDir: false, isSymlink: false, size: 120, mtime: 0, mode: 0o644, editable: true },
      { name: "config.yaml", path: "/config.yaml", isDir: false, isSymlink: false, size: 80, mtime: 0, mode: 0o644, editable: true },
    ];
    expect(filterPaneEntries(entries, false, "").map((e) => e.name)).toEqual(["app.log", "config.yaml"]);
    expect(filterPaneEntries(entries, true, "ENV").map((e) => e.name)).toEqual([".env"]);
  });
});
