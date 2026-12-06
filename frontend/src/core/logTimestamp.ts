export interface ParsedLogTimestamp {
  /** Unix epoch milliseconds when full date or epoch seconds are present; null for time-of-day only */
  epochMs: number | null;
  /** Milliseconds since local midnight (0 .. 86_399_999) */
  timeOfDayMs: number;
  /** Clean short time string for display, e.g. "10:25:14.321" */
  label: string;
}

export interface TimestampMatchResult {
  rowIndex: number;
  /** Signed difference in milliseconds: target - source */
  deltaMs: number;
  /** Absolute difference in milliseconds */
  absDeltaMs: number;
  matchedTs: ParsedLogTimestamp;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_DAY_MS = 12 * 60 * 60 * 1000;

const MONTH_MAP: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

// 1. Full date + time: 2026-11-29 10:25:14.321 / 2026/11/29T10:25:14,321000
const FULL_DATE_RE =
  /(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?/;

// 2. glog / ROS compact header: I1129 10:25:14.321456 or E20261129 10:25:14.321
const GLOG_RE =
  /(?:^|\s)[IWEFD](?:(\d{4}))?(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?/;

// 3. Syslog: Nov 29 10:25:14(.123)
const SYSLOG_RE =
  /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?\b/i;

// 4. ROS / Unix epoch seconds: [1764383114.321456] or 1764383114.321
const EPOCH_SEC_RE = /(?:^|[\s\[(=])(1[5-9]\d{8}|2\d{9})(?:\.(\d{1,6}))?(?:[\s\])|,;:]|$)/;

// 5. Time of day only: 10:25:14.321 or [10:25:14]
const TIME_ONLY_RE = /\b(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?\b/;

function parseFracMs(frac?: string): number {
  if (!frac) return 0;
  const padded = (frac + "000").slice(0, 3);
  const ms = Number(padded);
  return Number.isFinite(ms) ? ms : 0;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

function buildLabel(h: number, m: number, s: number, ms: number, hasFrac: boolean): string {
  const base = `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  return hasFrac ? `${base}.${pad3(ms)}` : base;
}

function isValidClock(h: number, m: number, s: number): boolean {
  return h >= 0 && h <= 23 && m >= 0 && m <= 59 && s >= 0 && s <= 59;
}

/**
 * Extract the primary timestamp from a single log line.
 * Supports ISO/standard datetime, glog/ROS headers, syslog, Unix epoch seconds, and HH:MM:SS(.mmm).
 */
export function parseLogLineTimestamp(line: string): ParsedLogTimestamp | null {
  if (!line) return null;
  // Inspect only the leading 120 chars where log timestamps live (fast & avoids JSON body timestamps)
  const head = line.length > 120 ? line.slice(0, 120) : line;

  const full = FULL_DATE_RE.exec(head);
  if (full) {
    const y = Number(full[1]);
    const mo = Number(full[2]);
    const d = Number(full[3]);
    const h = Number(full[4]);
    const mi = Number(full[5]);
    const s = Number(full[6]);
    const ms = parseFracMs(full[7]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && isValidClock(h, mi, s)) {
      const epochMs = new Date(y, mo - 1, d, h, mi, s, ms).getTime();
      const timeOfDayMs = ((h * 60 + mi) * 60 + s) * 1000 + ms;
      return {
        epochMs: Number.isFinite(epochMs) ? epochMs : null,
        timeOfDayMs,
        label: buildLabel(h, mi, s, ms, Boolean(full[7])),
      };
    }
  }

  const glog = GLOG_RE.exec(head);
  if (glog) {
    const year = glog[1] ? Number(glog[1]) : new Date().getFullYear();
    const mo = Number(glog[2]);
    const d = Number(glog[3]);
    const h = Number(glog[4]);
    const mi = Number(glog[5]);
    const s = Number(glog[6]);
    const ms = parseFracMs(glog[7]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && isValidClock(h, mi, s)) {
      const epochMs = new Date(year, mo - 1, d, h, mi, s, ms).getTime();
      const timeOfDayMs = ((h * 60 + mi) * 60 + s) * 1000 + ms;
      return {
        epochMs: Number.isFinite(epochMs) ? epochMs : null,
        timeOfDayMs,
        label: buildLabel(h, mi, s, ms, Boolean(glog[7])),
      };
    }
  }

  const sys = SYSLOG_RE.exec(head);
  if (sys) {
    const mo = MONTH_MAP[sys[1].toLowerCase()];
    const d = Number(sys[2]);
    const h = Number(sys[3]);
    const mi = Number(sys[4]);
    const s = Number(sys[5]);
    const ms = parseFracMs(sys[6]);
    if (mo !== undefined && d >= 1 && d <= 31 && isValidClock(h, mi, s)) {
      const year = new Date().getFullYear();
      const epochMs = new Date(year, mo, d, h, mi, s, ms).getTime();
      const timeOfDayMs = ((h * 60 + mi) * 60 + s) * 1000 + ms;
      return {
        epochMs: Number.isFinite(epochMs) ? epochMs : null,
        timeOfDayMs,
        label: buildLabel(h, mi, s, ms, Boolean(sys[6])),
      };
    }
  }

  const timeOnly = TIME_ONLY_RE.exec(head);
  if (timeOnly) {
    const h = Number(timeOnly[1]);
    const mi = Number(timeOnly[2]);
    const s = Number(timeOnly[3]);
    const ms = parseFracMs(timeOnly[4]);
    if (isValidClock(h, mi, s)) {
      const timeOfDayMs = ((h * 60 + mi) * 60 + s) * 1000 + ms;
      return {
        epochMs: null,
        timeOfDayMs,
        label: buildLabel(h, mi, s, ms, Boolean(timeOnly[4])),
      };
    }
  }

  const epoch = EPOCH_SEC_RE.exec(head);
  if (epoch) {
    const secs = Number(epoch[1]);
    const ms = parseFracMs(epoch[2]);
    const epochMs = secs * 1000 + ms;
    const dt = new Date(epochMs);
    const h = dt.getHours();
    const mi = dt.getMinutes();
    const s = dt.getSeconds();
    const timeOfDayMs = ((h * 60 + mi) * 60 + s) * 1000 + ms;
    return {
      epochMs,
      timeOfDayMs,
      label: buildLabel(h, mi, s, ms, Boolean(epoch[2])),
    };
  }

  return null;
}

type LineLike = string | { text: string };

function lineText(row: LineLike): string {
  return typeof row === "string" ? row : row.text;
}

/**
 * Resolve the timestamp at `rowIndex`, walking up a few lines if the clicked row
 * is a continuation/stacktrace line without its own timestamp.
 */
export function resolveTimestampNearRow(
  rows: readonly LineLike[],
  rowIndex: number,
  maxLookback = 8,
): ParsedLogTimestamp | null {
  const start = Math.max(0, Math.min(rowIndex, rows.length - 1));
  const stop = Math.max(0, start - maxLookback);
  for (let i = start; i >= stop; i--) {
    const ts = parseLogLineTimestamp(lineText(rows[i]));
    if (ts) return ts;
  }
  return null;
}

function signedTimeOfDayDiff(targetMs: number, sourceMs: number): number {
  let diff = targetMs - sourceMs;
  if (diff > HALF_DAY_MS) diff -= DAY_MS;
  else if (diff < -HALF_DAY_MS) diff += DAY_MS;
  return diff;
}

function computeSignedDelta(
  target: ParsedLogTimestamp,
  source: ParsedLogTimestamp,
  useEpoch: boolean,
): number {
  if (useEpoch && target.epochMs !== null && source.epochMs !== null) {
    return target.epochMs - source.epochMs;
  }
  return signedTimeOfDayDiff(target.timeOfDayMs, source.timeOfDayMs);
}

/**
 * Find the row in `rows` whose timestamp is closest to `sourceTs`.
 * - Uses full epoch difference when both logs have epoch timestamps within 12 hours
 *   (handles midnight wraparound cleanly).
 * - Falls back to time-of-day matching when one log omits the date or when comparing
 *   logs from different calendar days.
 */
export function findClosestTimestampRow(
  rows: readonly LineLike[],
  sourceTs: ParsedLogTimestamp,
): TimestampMatchResult | null {
  const n = rows.length;
  if (n === 0) return null;

  // Probe a small sample to determine if target log carries full epoch timestamps near sourceTs
  let useEpoch = false;
  if (sourceTs.epochMs !== null) {
    const sampleStep = Math.max(1, Math.floor(n / 12));
    for (let i = 0; i < n; i += sampleStep) {
      const sample = parseLogLineTimestamp(lineText(rows[i]));
      if (sample && sample.epochMs !== null) {
        if (Math.abs(sample.epochMs - sourceTs.epochMs) <= HALF_DAY_MS) {
          useEpoch = true;
        }
        break;
      }
    }
  }

  let best: TimestampMatchResult | null = null;
  const consider = (idx: number, ts: ParsedLogTimestamp) => {
    const deltaMs = computeSignedDelta(ts, sourceTs, useEpoch);
    const absDeltaMs = Math.abs(deltaMs);
    if (!best || absDeltaMs < best.absDeltaMs) {
      best = { rowIndex: idx, deltaMs, absDeltaMs, matchedTs: ts };
    }
  };

  // For typical buffers (<= 12,000 rows), a direct linear scan takes < 2ms and is immune to
  // non-monotonic or multi-day interleaved logs.
  if (n <= 12_000) {
    for (let i = 0; i < n; i++) {
      const ts = parseLogLineTimestamp(lineText(rows[i]));
      if (!ts) continue;
      consider(i, ts);
      if (best && (best as TimestampMatchResult).absDeltaMs === 0) break;
    }
    return best;
  }

  // For very large buffers (> 12,000 rows), use monotonic binary search on timestamped anchors
  // plus a dense local window scan around the convergence point.
  const findNearestTimestamp = (mid: number): { idx: number; ts: ParsedLogTimestamp } | null => {
    for (let offset = 0; offset <= 32; offset++) {
      if (mid + offset < n) {
        const ts = parseLogLineTimestamp(lineText(rows[mid + offset]));
        if (ts) return { idx: mid + offset, ts };
      }
      if (offset > 0 && mid - offset >= 0) {
        const ts = parseLogLineTimestamp(lineText(rows[mid - offset]));
        if (ts) return { idx: mid - offset, ts };
      }
    }
    return null;
  };

  let lo = 0;
  let hi = n - 1;
  let pivot = Math.floor(n / 2);

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const hit = findNearestTimestamp(mid);
    if (!hit) break;
    consider(hit.idx, hit.ts);
    pivot = hit.idx;
    const delta = computeSignedDelta(hit.ts, sourceTs, useEpoch);
    if (delta === 0) break;
    if (delta < 0) {
      lo = Math.max(mid + 1, hit.idx + 1);
    } else {
      hi = Math.min(mid - 1, hit.idx - 1);
    }
  }

  const winStart = Math.max(0, pivot - 120);
  const winEnd = Math.min(n - 1, pivot + 120);
  for (let i = winStart; i <= winEnd; i++) {
    const ts = parseLogLineTimestamp(lineText(rows[i]));
    if (ts) consider(i, ts);
  }

  return best;
}

/**
 * Format a timestamp delta concisely for UI display (e.g. "精确匹配", "Δ +0.12s", "Δ -1m 05s").
 */
export function formatSyncDelta(deltaMs: number): string {
  const abs = Math.abs(deltaMs);
  if (abs < 5) return "精确匹配";
  const sign = deltaMs > 0 ? "+" : "-";
  if (abs < 1000) return `Δ ${sign}${Math.round(abs)}ms`;
  if (abs < 60_000) return `Δ ${sign}${(abs / 1000).toFixed(2).replace(/\.?0+$/, "")}s`;
  const mins = Math.floor(abs / 60_000);
  const secs = Math.round((abs % 60_000) / 1000);
  if (mins < 60) return `Δ ${sign}${mins}m${secs > 0 ? ` ${secs}s` : ""}`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return `Δ ${sign}${hrs}h${remM > 0 ? ` ${remM}m` : ""}`;
}
