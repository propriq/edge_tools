import type { LogChunkEvent } from "./types";
import type { LogBuffer, LogTabViewState } from "../store/types";

/**
 * Extra lines kept in memory while the user is scrolled up reading history so new live lines
 * smoothly append below the viewport WITHOUT trimming the head or shifting what the user reads.
 * Once the user returns to the bottom (`follow = true`), the buffer trims cleanly back to `maxLogLines`.
 */
export const PAUSED_HEADROOM_LINES = 50_000;
export const PAUSED_HARD_CAP_LINES = 200_000;

/**
 * Return true when at least one view is tracking `streamId` and EVERY such view has
 * paused bottom-following (`follow === false`).
 */
export function isStreamPausedForViews(
  streamId: string,
  logViews: Record<string, LogTabViewState>,
): boolean {
  const prefix = `${streamId}@@p`;
  let foundAny = false;
  for (const [vKey, view] of Object.entries(logViews)) {
    if (vKey === streamId || vKey.startsWith(prefix)) {
      foundAny = true;
      if (view.follow) return false;
    }
  }
  return foundAny;
}

/**
 * Append a live `LogChunkEvent` to an existing (or new) `LogBuffer`.
 *
 * - Normal appends while paused (`!chunk.reset`): smoothly append directly onto `cur.lines`
 *   using generous headroom (`maxLines + PAUSED_HEADROOM_LINES`, up to `PAUSED_HARD_CAP_LINES`)
 *   so the user can scroll freely down into newly arrived lines at their own pace without
 *   any head-trim shift or forced jump to the bottom! If even the extreme hard cap is hit,
 *   we record `headTrimSeq`/`headTrimCount` so `LogPane` compensates `scrollTop` seamlessly.
 * - File rotation/truncation while paused (`chunk.reset`): hold rotated lines in `pendingLines`
 *   so the log the user is currently reading is not wiped out mid-sentence; flushed on resume.
 * - Live following (`!paused`): merge and trim cleanly to `maxLines`.
 */
export function appendLogChunkToBuffer(
  cur: LogBuffer | undefined,
  chunk: LogChunkEvent,
  maxLines: number,
  paused: boolean,
  nowIso: string = new Date().toISOString(),
  nowMs: number = Date.now(),
): LogBuffer {
  const effectiveMax = Math.max(maxLines, cur?.expandedCap ?? 0);

  if (paused && cur && cur.lines.length > 0) {
    // Only hold in pendingLines if the file rotated/truncated while user is reading old content
    if (chunk.reset || cur.pendingReset) {
      const prevPending = chunk.reset ? [] : cur.pendingLines ?? [];
      let nextPending = prevPending.concat(chunk.lines);
      const pendingTrimmed = nextPending.length > effectiveMax;
      if (pendingTrimmed) {
        nextPending = nextPending.slice(-effectiveMax);
      }
      return {
        ...cur,
        byteOffset: chunk.byteOffset,
        totalBytes: chunk.totalBytes,
        connEpoch: chunk.connEpoch,
        isGz: false,
        loading: false,
        error: null,
        pendingLines: nextPending,
        pendingReset: true,
        pendingTruncatedBefore: Boolean(
          chunk.reset ? pendingTrimmed : (cur.pendingTruncatedBefore ?? false) || pendingTrimmed,
        ),
      };
    }

    // Normal live append while scrolled up: smoothly grow at the bottom without shifting the top!
    const pausedCap = Math.min(
      PAUSED_HARD_CAP_LINES,
      Math.max(effectiveMax + PAUSED_HEADROOM_LINES, effectiveMax),
    );
    let combined = cur.lines.concat(chunk.lines);
    let dropped = 0;
    if (combined.length > pausedCap) {
      dropped = combined.length - pausedCap;
      combined = combined.slice(dropped);
    }

    return {
      ...cur,
      lines: combined,
      byteOffset: chunk.byteOffset,
      totalBytes: chunk.totalBytes,
      connEpoch: chunk.connEpoch,
      isGz: false,
      loading: false,
      error: null,
      truncatedBefore: cur.truncatedBefore || dropped > 0,
      lastUpdatedAt: nowIso,
      headTrimSeq: dropped > 0 ? (cur.headTrimSeq ?? 0) + 1 : cur.headTrimSeq,
      headTrimCount: dropped > 0 ? dropped : cur.headTrimCount,
      baseLineSeq: (cur.baseLineSeq ?? 0) + dropped,
    };
  }

  let base: string[];
  let resetApplied = false;
  if (chunk.reset) {
    base = [];
    resetApplied = true;
  } else if (cur?.pendingReset) {
    base = cur.pendingLines ?? [];
    resetApplied = true;
  } else {
    const visible = cur?.lines ?? [];
    base = cur?.pendingLines?.length ? visible.concat(cur.pendingLines) : visible;
  }

  let combined = base.concat(chunk.lines);
  let droppedLive = 0;
  const trimmed = combined.length > effectiveMax;
  if (trimmed) {
    droppedLive = combined.length - effectiveMax;
    combined = combined.slice(droppedLive);
  }

  return {
    lines: combined,
    startOffset: resetApplied ? 0 : (cur?.startOffset ?? 0),
    byteOffset: chunk.byteOffset,
    totalBytes: chunk.totalBytes,
    connEpoch: chunk.connEpoch,
    isGz: false,
    loading: false,
    loadingEarlier: cur?.loadingEarlier ?? false,
    error: null,
    truncatedBefore: resetApplied
      ? Boolean(cur?.pendingTruncatedBefore && !chunk.reset) || trimmed
      : (cur?.truncatedBefore ?? false) || Boolean(cur?.pendingTruncatedBefore) || trimmed,
    lastUpdatedAt: nowIso,
    lastAccessedAt: cur?.lastAccessedAt ?? nowMs,
    expandedCap: cur?.expandedCap,
    baseLineSeq: resetApplied ? 0 : (cur?.baseLineSeq ?? 0) + droppedLive,
    pendingLines: undefined,
    pendingReset: undefined,
    pendingTruncatedBefore: undefined,
  };
}

/**
 * Called atomically when the user returns to the bottom (`follow: true`):
 * - Flushes any rotated `pendingLines` buffered while paused, AND
 * - Trims any paused headroom back down to `maxLines` cleanly while already at the bottom.
 */
export function flushPendingLogBuffer(
  cur: LogBuffer | undefined,
  maxLines: number,
  nowIso: string = new Date().toISOString(),
): LogBuffer | undefined {
  if (!cur) return cur;
  const effectiveMax = Math.max(maxLines, cur.expandedCap ?? 0);
  const hasPending = Boolean((cur.pendingLines && cur.pendingLines.length > 0) || cur.pendingReset);
  const needsTrim = cur.lines.length > effectiveMax;
  if (!hasPending && !needsTrim) return cur;

  const base = cur.pendingReset ? [] : cur.lines;
  let combined = cur.pendingLines?.length ? base.concat(cur.pendingLines) : base;
  let dropped = 0;
  const trimmed = combined.length > effectiveMax;
  if (trimmed) {
    dropped = combined.length - effectiveMax;
    combined = combined.slice(dropped);
  }

  return {
    ...cur,
    lines: combined,
    startOffset: cur.pendingReset ? 0 : cur.startOffset,
    truncatedBefore: cur.pendingReset
      ? Boolean(cur.pendingTruncatedBefore) || trimmed
      : cur.truncatedBefore || Boolean(cur.pendingTruncatedBefore) || trimmed,
    lastUpdatedAt: nowIso,
    baseLineSeq: cur.pendingReset ? 0 : (cur.baseLineSeq ?? 0) + dropped,
    pendingLines: undefined,
    pendingReset: undefined,
    pendingTruncatedBefore: undefined,
  };
}

/**
 * Fold any queued `pendingLines` into the tail and compact a background buffer to at most
 * `keepTailLines` lines so even a paused background tab keeps its freshest crash context.
 */
export function compactLogBufferForBackground(
  cur: LogBuffer,
  keepTailLines: number,
): LogBuffer {
  const base = cur.pendingReset ? [] : cur.lines;
  const merged = cur.pendingLines?.length ? base.concat(cur.pendingLines) : base;
  const dropped = merged.length > keepTailLines ? merged.length - keepTailLines : 0;
  const trimmed = dropped > 0;
  return {
    ...cur,
    lines: trimmed ? merged.slice(dropped) : merged,
    startOffset: cur.pendingReset ? 0 : cur.startOffset,
    truncatedBefore: cur.pendingReset
      ? Boolean(cur.pendingTruncatedBefore) || trimmed
      : cur.truncatedBefore || Boolean(cur.pendingTruncatedBefore) || trimmed,
    expandedCap: undefined,
    compacted: true,
    baseLineSeq: cur.pendingReset ? 0 : (cur.baseLineSeq ?? 0) + dropped,
    pendingLines: undefined,
    pendingReset: undefined,
    pendingTruncatedBefore: undefined,
  };
}
