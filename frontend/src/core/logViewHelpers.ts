import { formatTimeShort } from "./runtimeHelpers";
import type { DataFreshness, LogStreamMode, LogStreamState } from "./types";

export interface LogLiveStatus {
  tone: "ok" | "syncing" | "err" | "muted";
  label: string;
  pulse: boolean;
  quiet?: boolean;
  clickable: boolean;
  action: "none" | "jumpBottom" | "reconnect" | "restartStream";
  title: string;
}

/**
 * Resolve honest data-source freshness for the log toolbar status pill.
 *
 * Crucially, scrolling up (`follow === false`) NEVER rewrites a live stream to "paused":
 * the pill strictly reports whether the underlying stream is actively fetching the latest log,
 * while viewport scroll position is expressed separately by the floating jump-to-bottom pill.
 */
export function resolveLogLiveStatus(params: {
  isGz: boolean;
  freshness: DataFreshness;
  syncedAt: string | null;
  follow: boolean;
  unseen: number;
  staleBanner?: string | null;
  loading?: boolean;
  hasActiveStream?: boolean;
  streamState?: LogStreamState | null;
  streamMode?: LogStreamMode | null;
  streamError?: string | null;
  bufferError?: string | null;
  isHistoricalDate?: boolean;
  recentlyActive?: boolean;
}): LogLiveStatus {
  const {
    isGz,
    freshness,
    syncedAt,
    follow,
    unseen,
    staleBanner,
    loading = false,
    hasActiveStream,
    streamState,
    streamMode,
    streamError,
    bufferError,
    isHistoricalDate = false,
    recentlyActive = false,
  } = params;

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

  if (loading) {
    return {
      tone: "syncing",
      label: "加载中…",
      pulse: true,
      clickable: false,
      action: "none",
      title: "正在拉取日志尾部数据…",
    };
  }

  const ts = formatTimeShort(syncedAt);
  const modeHint =
    streamMode === "push"
      ? "SSH 实时推流"
      : streamMode === "poll"
        ? "增量轮询"
        : "实时接收";

  switch (freshness) {
    case "live": {
      const effectiveErr = streamError || bufferError;
      if (streamState === "error" || effectiveErr) {
        return {
          tone: "err",
          label: "流异常",
          pulse: false,
          clickable: true,
          action: "restartStream",
          title: effectiveErr
            ? `日志流异常：${effectiveErr}（点击重试）`
            : "日志流读取异常（点击重试）",
        };
      }

      if (hasActiveStream === false) {
        return {
          tone: "syncing",
          label: "同步中…",
          pulse: true,
          clickable: true,
          action: "restartStream",
          title: "日志流尚未建立，点击立即恢复实时拉取",
        };
      }

      if (streamState === "syncing") {
        return {
          tone: "syncing",
          label: "同步中…",
          pulse: true,
          clickable: !follow,
          action: !follow ? "jumpBottom" : "none",
          title: staleBanner || "正在接管并同步最新增量日志…",
        };
      }

      const quiet = isHistoricalDate && !recentlyActive;
      const syncSuffix = syncedAt ? ` · 最后更新 ${ts}` : "";
      const histHint = isHistoricalDate ? " · 历史日期文件（持续监听追加）" : "";
      const scrollHint = follow
        ? ""
        : unseen > 0
          ? `（下方新增 ${unseen} 行，点击跳至最新）`
          : "（当前正在查看历史位置，点击跳至最新）";

      return {
        tone: "ok",
        label: "实时",
        pulse: true,
        quiet,
        clickable: !follow,
        action: !follow ? "jumpBottom" : "none",
        title: `${modeHint}中${syncSuffix}${histHint}${scrollHint}`,
      };
    }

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
