import { describe, expect, it } from "vitest";
import type { TransferJob } from "../types";
import {
  classifyTransferKind,
  computeJobProgressPct,
  formatTransferEta,
  formatTransferPair,
  formatTransferSize,
  formatTransferSpeed,
  summarizeTransferQueue,
} from "../../features/transfer/transferFormat";

const KB = 1024;
const MB = 1024 * 1024;

function makeJob(overrides: Partial<TransferJob>): TransferJob {
  return {
    id: "tx-1",
    jobKind: "transfer",
    label: "file.bin",
    srcLabel: "本机",
    dstLabel: "Robot-01",
    dstEndpointKey: "dev-1",
    dstDir: "/opt/data",
    state: "running",
    bytesDone: 0,
    bytesTotal: 0,
    speedBps: 0,
    error: null,
    createdAt: "2026-12-04T00:00:00Z",
    ...overrides,
  };
}

describe("transferFormat", () => {
  it("formats paired sizes using unified MB (>=1MB) and KB (<1MB) without rolling to GB", () => {
    expect(formatTransferPair(14 * MB, 109 * MB)).toBe("14 / 109 MB");
    expect(formatTransferPair(512 * KB, 109 * MB)).toBe("0.5 / 109 MB");
    expect(formatTransferPair(0, 109 * MB)).toBe("0 / 109 MB");
    expect(formatTransferPair(1.4 * MB, 8.5 * MB)).toBe("1.4 / 8.5 MB");
    expect(formatTransferPair(1280 * MB, 2048 * MB)).toBe("1280 / 2048 MB");
    expect(formatTransferPair(320 * KB, 860 * KB)).toBe("320 / 860 KB");
    expect(formatTransferPair(100 * MB, 0)).toBe("100 MB");
    expect(formatTransferPair(0, 0)).toBe("");
  });

  it("formats single sizes and speeds strictly in KB or MB", () => {
    expect(formatTransferSize(512 * KB)).toBe("512 KB");
    expect(formatTransferSize(2500 * MB)).toBe("2500 MB");
    expect(formatTransferSpeed(640 * KB)).toBe("640 KB/s");
    expect(formatTransferSpeed(24.6 * MB)).toBe("24.6 MB/s");
    expect(formatTransferSpeed(128.4 * MB)).toBe("128 MB/s");
    expect(formatTransferSpeed(0)).toBe("");
  });

  it("formats ETA cleanly across seconds, minutes, and hours", () => {
    expect(formatTransferEta(14 * MB, 109 * MB, 24 * MB)).toBe("4s");
    expect(formatTransferEta(0, 180 * MB, 2 * MB)).toBe("1m 30s");
    expect(formatTransferEta(0, 7200 * MB, 1 * MB)).toBe("2h");
    expect(formatTransferEta(100, 100, 1000)).toBeNull();
    expect(formatTransferEta(0, 100, 0)).toBeNull();
  });

  it("classifies transfer kinds and summarizes multi-job queues in priority order", () => {
    const done = makeJob({ id: "j-done", state: "done", bytesDone: 50 * MB, bytesTotal: 50 * MB });
    const queued = makeJob({ id: "j-q", state: "queued", bytesDone: 0, bytesTotal: 200 * MB });
    const run1 = makeJob({
      id: "j-r1",
      state: "running",
      bytesDone: 20 * MB,
      bytesTotal: 100 * MB,
      speedBps: 15 * MB,
    });
    const ext = makeJob({
      id: "j-ext",
      jobKind: "extract",
      state: "running",
      srcLabel: "Robot-01",
      dstLabel: "Robot-01",
      bytesDone: 10 * MB,
      bytesTotal: 50 * MB,
      speedBps: 25 * MB,
    });

    expect(classifyTransferKind(run1)).toBe("upload");
    expect(classifyTransferKind(ext)).toBe("extract");
    expect(classifyTransferKind(makeJob({ srcLabel: "Robot-01", dstLabel: "本机" }))).toBe(
      "download",
    );
    expect(classifyTransferKind(makeJob({ srcLabel: "A", dstLabel: "B" }))).toBe("relay");

    const summary = summarizeTransferQueue([done, queued, run1, ext]);
    expect(summary.running.map((j) => j.id)).toEqual(["j-r1", "j-ext"]);
    expect(summary.queued.map((j) => j.id)).toEqual(["j-q"]);
    expect(summary.finished.map((j) => j.id)).toEqual(["j-done"]);
    expect(summary.ordered.map((j) => j.id)).toEqual(["j-r1", "j-ext", "j-q", "j-done"]);
    expect(summary.aggBytesDone).toBe(30 * MB);
    expect(summary.aggBytesTotal).toBe(350 * MB);
    expect(summary.aggSpeedBps).toBe(40 * MB);
    expect(summary.activeExtractCount).toBe(1);
    expect(computeJobProgressPct(makeJob({ state: "running", bytesTotal: 0 }))).toBeNull();
    expect(computeJobProgressPct(done)).toBe(100);
  });
});
