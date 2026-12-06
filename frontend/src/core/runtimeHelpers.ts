import type { DataFreshness, DeviceRecord, DeviceRuntimeSnapshot } from "./types";

/** Active SSH round-trip latency threshold (ms) above which the status indicator warns. */
export const HIGH_LATENCY_MS = 150;

export interface RuntimeDisplay {
  dotClass: "ok" | "warm" | "warn" | "err" | "connecting" | "idle";
  shortText: string;
  longText: string;
  isLive: boolean;
  isOnlineOrWarm: boolean;
  isDisconnected: boolean;
  badgeLabel: string | null;
  badgeTone: "ok" | "warn" | "err" | "info" | "muted";
  staleBanner: string | null;
}

const TIME_FORMATTER =
  typeof Intl !== "undefined"
    ? new Intl.DateTimeFormat("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      })
    : null;

export function formatTimeShort(iso: string | null | undefined): string {
  if (!iso) return "--:--:--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 19) || "--:--:--";
  return TIME_FORMATTER ? TIME_FORMATTER.format(d) : d.toLocaleTimeString("zh-CN", { hour12: false });
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let v = n;
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(v)} B` : `${v.toFixed(v >= 10 ? 1 : 2)} ${units[idx]}`;
}

export function describeRuntime(
  device: DeviceRecord | undefined,
  snap: DeviceRuntimeSnapshot | undefined,
): RuntimeDisplay {
  const host = device?.host || (device?.kind === "local" ? "本机" : "");
  if (!snap) {
    return {
      dotClass: "idle",
      shortText: "待机 · 点击连接",
      longText: `${host} · 未建立连接（按需连接）`,
      isLive: false,
      isOnlineOrWarm: false,
      isDisconnected: false,
      badgeLabel: null,
      badgeTone: "muted",
      staleBanner: null,
    };
  }

  const route = snap.activeRouteLabel || (device?.jumpDeviceId ? "经跳板机" : "直连");
  const syncedTime = formatTimeShort(snap.lastSyncedAt);

  switch (snap.phase.phase) {
    case "active": {
      const ms = snap.phase.latencyMs;
      const highLat = ms > HIGH_LATENCY_MS;
      if (snap.catchingUp) {
        return {
          dotClass: "connecting",
          shortText: `${route} · 补齐中…`,
          longText: `已重连 ${host}（${route}），正在从 ${syncedTime} 续传缺失日志…`,
          isLive: false,
          isOnlineOrWarm: true,
          isDisconnected: false,
          badgeLabel: "补齐中",
          badgeTone: "warn",
          staleBanner: `已恢复连接，正在补齐 ${syncedTime} 之后的增量数据…`,
        };
      }
      return {
        dotClass: highLat ? "warn" : "ok",
        shortText: ms > 0 ? `${route} · ${ms}ms` : `${route} · 实时`,
        longText: `实时已连接 · ${host}（${route}${ms > 0 ? ` · ${ms}ms` : ""}）`,
        isLive: true,
        isOnlineOrWarm: true,
        isDisconnected: false,
        badgeLabel: null,
        badgeTone: "ok",
        staleBanner: null,
      };
    }

    case "warmIdle": {
      const ms = snap.phase.latencyMs;
      return {
        dotClass: "warm",
        shortText: `后台温保活${ms > 0 ? ` · ${ms}ms` : ""}`,
        longText: `后台低耗保活（已暂停日志拉取，切回秒恢复 · 最后同步 ${syncedTime}）`,
        isLive: false,
        isOnlineOrWarm: true,
        isDisconnected: false,
        badgeLabel: null,
        badgeTone: "info",
        staleBanner: `后台温保活中 · 最后同步 ${syncedTime}，切换聚焦后立即续传`,
      };
    }

    case "connecting": {
      return {
        dotClass: "connecting",
        shortText: snap.phase.attempt > 1 ? `连接中 (#${snap.phase.attempt})…` : "连接中…",
        longText: `正在连接 ${host}…${snap.lastSyncedAt ? `（当前展示 ${syncedTime} 缓存）` : ""}`,
        isLive: false,
        isOnlineOrWarm: false,
        isDisconnected: false,
        badgeLabel: "连接中",
        badgeTone: "warn",
        staleBanner: snap.lastSyncedAt
          ? `正在连接设备… 当前显示为 ${syncedTime} 的本地缓存`
          : null,
      };
    }

    case "reconnecting": {
      const sec = Math.max(1, Math.round(snap.phase.nextRetryMs / 1000));
      return {
        dotClass: "connecting",
        shortText: `重连中 #${snap.phase.attempt} (${sec}s)`,
        longText: `连接中断（${snap.phase.reason}）· 正在第 ${snap.phase.attempt} 次重连 · 最后同步 ${syncedTime}`,
        isLive: false,
        isOnlineOrWarm: false,
        isDisconnected: true,
        badgeLabel: "重连中",
        badgeTone: "warn",
        staleBanner: `网络中断（${snap.phase.reason}）· 当前显示为 ${syncedTime} 的离线缓存 · 将在 ${sec}s 后第 ${snap.phase.attempt} 次重连`,
      };
    }

    case "cool": {
      return {
        dotClass: "idle",
        shortText: `已休眠 · 同步于 ${syncedTime}`,
        longText: `后台空闲已释放连接（节省资源）· 最后同步 ${syncedTime} · 切回自动恢复`,
        isLive: false,
        isOnlineOrWarm: false,
        isDisconnected: false,
        badgeLabel: null,
        badgeTone: "muted",
        staleBanner: `连接已空闲休眠释放 · 当前显示为 ${syncedTime} 缓存`,
      };
    }

    case "offline": {
      return {
        dotClass: "err",
        shortText: `离线 · ${snap.lastSyncedAt ? `同步于 ${syncedTime}` : "未连接"}`,
        longText: `离线（${snap.phase.reason}）${snap.lastSyncedAt ? ` · 最后同步 ${syncedTime}` : ""}`,
        isLive: false,
        isOnlineOrWarm: false,
        isDisconnected: true,
        badgeLabel: "离线",
        badgeTone: "err",
        staleBanner: `设备离线（${snap.phase.reason}）· ${
          snap.lastSyncedAt ? `当前显示为 ${syncedTime} 的离线缓存（仍可搜索复制）` : "可随时切换其他设备或修改 IP 重连"
        }`,
      };
    }

    case "cold":
    default: {
      return {
        dotClass: "idle",
        shortText: "待机 · 按需连接",
        longText: `${host} · 待机状态（不占用后台连接）`,
        isLive: false,
        isOnlineOrWarm: false,
        isDisconnected: false,
        badgeLabel: null,
        badgeTone: "muted",
        staleBanner: null,
      };
    }
  }
}

export function freshnessPill(freshness: DataFreshness, _follow: boolean, syncedAt: string | null): {
  tone: "ok" | "paused" | "err" | "muted";
  text: string;
} {
  const ts = formatTimeShort(syncedAt);
  switch (freshness) {
    case "live":
      return { tone: "ok", text: "实时" };
    case "syncing":
      return { tone: "paused", text: "同步中…" };
    case "warmPaused":
      return { tone: "muted", text: `温保活缓存 · ${ts}` };
    case "cachedStale":
      return { tone: "err", text: `离线缓存 · ${ts}` };
    case "empty":
    default:
      return { tone: "muted", text: "等待数据" };
  }
}
