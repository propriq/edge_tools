import type { TransferJob } from "../../core/types";

const KB = 1024;
const MB = 1024 * 1024;

function formatCompactNumber(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return "0";
  if (val >= 10) return String(Math.round(val));
  const rounded = Math.round(val * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Format a single byte size with strict KB / MB unity:
 * - `< 1 MB` => `KB` (minimum `0.1 KB` for non-zero bytes)
 * - `>= 1 MB` => `MB` (never rolls over to GB so large files stay comparable in MB)
 */
export function formatTransferSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < MB) {
    const kb = Math.max(0.1, bytes / KB);
    return `${formatCompactNumber(kb)} KB`;
  }
  return `${formatCompactNumber(bytes / MB)} MB`;
}

/**
 * Format paired progress text shown to the right of the progress bar, e.g.:
 * - `14 / 109 MB`
 * - `0.5 / 109 MB`
 * - `1280 / 2048 MB`
 * - `320 / 860 KB`
 *
 * Both sides share the unit dictated by `totalBytes` (`KB` when `< 1 MB`, `MB` otherwise)
 * so the label never flickers between KB and MB mid-transfer.
 */
export function formatTransferPair(doneBytes: number, totalBytes: number): string {
  const safeDone = Number.isFinite(doneBytes) && doneBytes > 0 ? doneBytes : 0;
  const safeTotal = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;

  if (safeTotal <= 0) {
    return safeDone > 0 ? formatTransferSize(safeDone) : "";
  }

  const effectiveTotal = Math.max(safeTotal, safeDone);
  const shownDone = Math.min(safeDone, effectiveTotal);

  if (effectiveTotal < MB) {
    const doneKb = shownDone > 0 ? Math.max(0.1, shownDone / KB) : 0;
    const totalKb = Math.max(0.1, effectiveTotal / KB);
    return `${formatCompactNumber(doneKb)} / ${formatCompactNumber(totalKb)} KB`;
  }

  const doneMb = shownDone / MB;
  const totalMb = effectiveTotal / MB;
  const doneStr =
    shownDone > 0 && doneMb < 0.05 ? "0.1" : formatCompactNumber(doneMb);
  return `${doneStr} / ${formatCompactNumber(totalMb)} MB`;
}

/**
 * Format transfer / extract throughput with unified KB/s and MB/s units:
 * - `< 1 MB/s` => `KB/s`
 * - `>= 1 MB/s` => `MB/s`
 */
export function formatTransferSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "";
  if (bps < MB) {
    const kb = Math.max(0.1, bps / KB);
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB/s`;
  }
  const mb = bps / MB;
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB/s`;
}

/** Format remaining time estimate (ETA) when speed & total are known. */
export function formatTransferEta(
  doneBytes: number,
  totalBytes: number,
  speedBps: number,
): string | null {
  if (
    !Number.isFinite(totalBytes) ||
    !Number.isFinite(doneBytes) ||
    !Number.isFinite(speedBps) ||
    totalBytes <= doneBytes ||
    speedBps <= 0
  ) {
    return null;
  }
  const secs = Math.ceil((totalBytes - doneBytes) / speedBps);
  if (secs <= 0 || !Number.isFinite(secs)) return null;
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export type TransferVisualKind = "extract" | "upload" | "download" | "relay";

export function classifyTransferKind(job: TransferJob): TransferVisualKind {
  if (job.jobKind === "extract") return "extract";
  const srcLocal = job.srcLabel === "本机";
  const dstLocal = job.dstLabel === "本机";
  if (srcLocal && !dstLocal) return "upload";
  if (!srcLocal && dstLocal) return "download";
  return "relay";
}

export function computeJobProgressPct(job: TransferJob): number | null {
  if (job.state === "done") return 100;
  if (job.bytesTotal > 0) {
    const effectiveTotal = Math.max(job.bytesTotal, job.bytesDone);
    return Math.max(0, Math.min(100, (job.bytesDone / effectiveTotal) * 100));
  }
  if (job.state === "running") return null; // indeterminate
  return 0;
}

export interface TransferQueueSummary {
  running: TransferJob[];
  queued: TransferJob[];
  finished: TransferJob[];
  active: TransferJob[];
  ordered: TransferJob[];
  aggBytesDone: number;
  aggBytesTotal: number;
  aggSpeedBps: number;
  aggPct: number | null;
  indeterminateCount: number;
  activeExtractCount: number;
}

export function summarizeTransferQueue(
  transfers: readonly TransferJob[],
): TransferQueueSummary {
  const running: TransferJob[] = [];
  const queued: TransferJob[] = [];
  const finished: TransferJob[] = [];

  for (const job of transfers) {
    if (job.state === "running") running.push(job);
    else if (job.state === "queued") queued.push(job);
    else finished.push(job);
  }

  const active = [...running, ...queued];
  const ordered = [...running, ...queued, ...finished];

  let aggBytesDone = 0;
  let aggBytesTotal = 0;
  let aggSpeedBps = 0;
  let indeterminateCount = 0;
  let activeExtractCount = 0;

  for (const job of active) {
    if (job.jobKind === "extract") activeExtractCount += 1;
    if (job.state === "running" && job.speedBps > 0) {
      aggSpeedBps += job.speedBps;
    }
    if (job.bytesTotal > 0) {
      const effTotal = Math.max(job.bytesTotal, job.bytesDone);
      aggBytesTotal += effTotal;
      aggBytesDone += Math.min(job.bytesDone, effTotal);
    } else if (job.state === "running") {
      indeterminateCount += 1;
    }
  }

  const aggPct =
    aggBytesTotal > 0
      ? Math.max(0, Math.min(100, (aggBytesDone / aggBytesTotal) * 100))
      : running.length > 0
        ? null
        : 0;

  return {
    running,
    queued,
    finished,
    active,
    ordered,
    aggBytesDone,
    aggBytesTotal,
    aggSpeedBps,
    aggPct,
    indeterminateCount,
    activeExtractCount,
  };
}
