import { describe, expect, it } from "vitest";
import {
  detectOverwriteAncestorIssue,
  detectSelfTransferIssue,
  partitionExistingConflicts,
  partitionInFlightConflicts,
} from "../../features/transfer/fileStudioHelpers";
import type { FileEntry, TransferJob } from "../types";

const makeEntry = (name: string, path: string, overrides: Partial<FileEntry> = {}): FileEntry => ({
  name,
  path,
  isDir: false,
  isSymlink: false,
  size: 1024,
  mtime: 1776932100,
  mode: 0o644,
  editable: false,
  ...overrides,
});

const makeJob = (overrides: Partial<TransferJob> = {}): TransferJob => ({
  id: "tx-1",
  label: "install.zip",
  srcLabel: "本机",
  dstLabel: "qht",
  dstEndpointKey: "dev-qht",
  dstDir: "/home/qht",
  itemNames: ["install.zip"],
  state: "running",
  bytesDone: 100,
  bytesTotal: 1000,
  speedBps: 500,
  error: null,
  createdAt: "2026-04-23T16:15:00Z",
  ...overrides,
});

describe("FileStudio transfer conflict & duplicate guards", () => {
  it("blocks same-directory and parent-into-child self transfers", () => {
    expect(
      detectSelfTransferIssue("dev-1", "/home/qht/", "dev-1", "/home/qht", ["/home/qht/a.txt"]),
    ).toEqual({ kind: "same-dir", names: ["a.txt"] });

    expect(
      detectSelfTransferIssue("dev-1", "/home/qht", "dev-1", "/home/qht/pkg/sub", [
        "/home/qht/pkg",
      ]),
    ).toEqual({ kind: "into-self", names: ["pkg"] });

    expect(
      detectSelfTransferIssue("local", "/home/qht", "dev-1", "/home/qht", ["/home/qht/a.txt"]),
    ).toBeNull();
  });

  it("partitions in-flight duplicate targets cleanly", () => {
    const jobs = [
      makeJob({ state: "running", itemNames: ["install.zip"] }),
      makeJob({ id: "tx-2", state: "failed", itemNames: ["old.zip"] }),
    ];

    const res = partitionInFlightConflicts(
      jobs,
      "dev-qht",
      "qht",
      "/home/qht/",
      ["/Users/me/install.zip", "/Users/me/old.zip", "/Users/me/new.zip"],
    );
    expect(res.activeNames).toEqual(["install.zip"]);
    expect(res.remainingPaths).toEqual(["/Users/me/old.zip", "/Users/me/new.zip"]);
  });

  it("partitions existing destination conflicts with size, mtime, and dir metadata", () => {
    const srcEntries = [
      makeEntry("app.zip", "/local/app.zip", { size: 4096, mtime: 1776938400 }),
      makeEntry("fresh.txt", "/local/fresh.txt", { size: 64 }),
      makeEntry("cfg", "/local/cfg", { isDir: true, size: 0 }),
    ];
    const dstEntries = [
      makeEntry("app.zip", "/remote/app.zip", { size: 2048, mtime: 1776823200 }),
      makeEntry("cfg", "/remote/cfg", { isDir: false, size: 12 }),
    ];

    const res = partitionExistingConflicts(srcEntries, dstEntries, [
      "/local/app.zip",
      "/local/fresh.txt",
      "/local/cfg",
    ]);

    expect(res.nonConflictPaths).toEqual(["/local/fresh.txt"]);
    expect(res.conflicts).toHaveLength(2);
    expect(res.conflicts[0]).toMatchObject({
      name: "app.zip",
      srcIsDir: false,
      dstIsDir: false,
      srcSize: 4096,
      dstSize: 2048,
    });
    expect(res.conflicts[1]).toMatchObject({
      name: "cfg",
      srcIsDir: true,
      dstIsDir: false,
    });
  });

  it("blocks overwriting an ancestor directory that contains the source path", () => {
    expect(detectOverwriteAncestorIssue("/tmp", ["/tmp/bin/bin"])).toBe("bin");
    expect(detectOverwriteAncestorIssue("/tmp/", ["/tmp/bin/sub/bin"])).toBe("bin");
    expect(detectOverwriteAncestorIssue("/tmp", ["/tmp/other/bin"])).toBeNull();
    expect(detectOverwriteAncestorIssue("/tmp", ["/tmp/bin2/bin"])).toBeNull();
  });
});
