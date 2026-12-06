import { formatTimeShort } from "./runtimeHelpers";
import type { DataFreshness } from "./types";

export interface LogLiveStatus {
  tone: "ok" | "syncing" | "err" | "muted";
  label: string;
  pulse: boolean;
  clickable: boolean;
  action: "none" | "jumpBottom" | "reconnect";
  title: string;
}

/**
 * Resolve honest data-source freshness for the log toolbar status pill.
 *
 * Crucially, scrolling up (`follow === false`) NEVER rewrites a live stream to "paused":
 * the underlying stream is still receiving new lines in real time; viewport scroll position
 * is expressed separately by the floating jump-to-bottom pill.
 */
export function resolveLogLiveStatus(params: {
  isGz: boolean;
  freshness: DataFreshness;
  syncedAt: string | null;
  follow: boolean;
  unseen: number;
  staleBanner?: string | null;
}): LogLiveStatus {
  const { isGz, freshness, syncedAt, follow, unseen, staleBanner } = params;

  if (isGz) {
    return {
      tone: "muted",
      label: "归档只读",
      pulse: false,
      clickable: false,
      action: "none",
      title: "归档压缩文件（只读）",
    };
  }

  const ts = formatTimeShort(syncedAt);

  switch (freshness) {
    case "live":
      return {
        tone: "ok",
        label: "实时",
        pulse: true,
        clickable: !follow,
        action: !follow ? "jumpBottom" : "none",
        title: follow
          ? "实时接收中，当前已是最新日志"
          : unseen > 0
            ? `实时接收中（下方新增 ${unseen} 行，点击跳至最新）`
            : "实时接收中（当前正在查看历史位置，点击跳至最新）",
      };

    case "syncing":
      return {
        tone: "syncing",
        label: "同步中…",
        pulse: true,
        clickable: !follow,
        action: !follow ? "jumpBottom" : "none",
        title: staleBanner || "正在补齐最新增量日志…",
      };

    case "warmPaused":
      return {
        tone: "muted",
        label: `温保活 · ${ts}`,
        pulse: false,
        clickable: true,
        action: "reconnect",
        title: staleBanner ? `${staleBanner}（点击恢复实时）` : "后台温保活缓存（点击恢复实时）",
      };

    case "cachedStale":
      return {
        tone: "err",
        label: `离线缓存 · ${ts}`,
        pulse: false,
        clickable: true,
        action: "reconnect",
        title: staleBanner ? `${staleBanner}（点击重连）` : "当前显示为离线缓存（点击重新连接）",
      };

    case "empty":
    default:
      return {
        tone: "muted",
        label: "等待数据",
        pulse: false,
        clickable: true,
        action: "reconnect",
        title: "等待设备连接与日志数据",
      };
  }
}

export interface MinimapBucket {
  pct: number;
  matchIdx: number;
  count: number;
}

/**
 * Sample search hits uniformly across the entire log range so large hit counts
 * never truncate the lower half of the minimap while staying bounded to <= maxBuckets DOM nodes.
 */
export function sampleMinimapHits(
  matchRowIndices: readonly number[],
  totalRows: number,
  maxBuckets = 96,
): MinimapBucket[] {
  if (matchRowIndices.length === 0 || totalRows <= 0) return [];

  const denom = Math.max(1, totalRows - 1);
  if (matchRowIndices.length <= maxBuckets) {
    return matchRowIndices.map((rowIdx, idx) => ({
      pct: totalRows > 1 ? (rowIdx / denom) * 100 : 0,
      matchIdx: idx,
      count: 1,
    }));
  }

  const buckets = new Map<number, { firstMatchIdx: number; count: number }>();
  for (let i = 0; i < matchRowIndices.length; i++) {
    const rowIdx = matchRowIndices[i];
    const ratio = totalRows > 1 ? rowIdx / denom : 0;
    const b = Math.min(maxBuckets - 1, Math.max(0, Math.floor(ratio * maxBuckets)));
    const cur = buckets.get(b);
    if (cur) {
      cur.count += 1;
    } else {
      buckets.set(b, { firstMatchIdx: i, count: 1 });
    }
  }

  const out: MinimapBucket[] = [];
  for (const [b, info] of buckets) {
    out.push({
      pct: ((b + 0.5) / maxBuckets) * 100,
      matchIdx: info.firstMatchIdx,
      count: info.count,
    });
  }
  out.sort((a, b) => a.pct - b.pct);
  return out;
}
