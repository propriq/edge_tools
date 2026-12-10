import { defaultLogRootForUser } from "../../core/devicePaths";
import {
  basenameOfPath,
  filterPreviewableLogDates,
  parentOfPath,
  parseDateDirName,
  planLatestDateTransition,
  type AutoLatestDecision,
} from "../../core/fileKind";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import {
  appendLogChunkToBuffer,
  compactLogBufferForBackground,
  flushPendingLogBuffer,
  isStreamPausedForViews,
} from "../../core/logBuffer";
import {
  baseStreamKeyFromViewKey,
  emptyDeviceWorkspace,
  getBootAutoDeviceId,
  makeLogKey,
  makeLogViewKey,
  todayIso,
  uid,
  type LogPaneState,
  type LogSlice,
  type LogTabMeta,
  type WorkbenchSliceCreator,
} from "../types";

const explorerDirReqSeq: Record<string, number> = {};

function syncVisibleStreams(
  get: () => import("../types").WorkbenchState,
  set: (
    partial:
      | Partial<import("../types").WorkbenchState>
      | ((state: import("../types").WorkbenchState) => Partial<import("../types").WorkbenchState>),
  ) => void,
) {
  if (!isTauriRuntime()) return;
  const state = get();
  const activeDevId = state.activeDeviceId;
  const visibleKeys = new Set<string>();
  const visibleTabs: Array<{ tab: LogTabMeta; paneIdx: number }> = [];

  if (activeDevId) {
    const ws = state.workspaces[activeDevId];
    const day = ws?.days[ws.activeDate];
    if (day) {
      day.panes.forEach((p, paneIdx) => {
        if (!p.activeKey) return;
        visibleKeys.add(p.activeKey);
        const tab = p.tabs.find((t) => t.key === p.activeKey);
        if (tab) visibleTabs.push({ tab, paneIdx });
      });
    }
  }

  // 1. Stop streams for tabs that are no longer visible on screen
  const toStop: string[] = [];
  for (const key of Object.keys(state.activeLogStreams)) {
    if (!visibleKeys.has(key)) {
      toStop.push(key);
    }
  }

  // 2. Resume or rehydrate streams for every visible non-.gz tab whose device is Active
  const toStartDirect: Array<{ tab: LogTabMeta; offset: number }> = [];
  const toReopen: Array<{ tab: LogTabMeta; paneIdx: number }> = [];
  const queuedKeys = new Set<string>();

  for (const { tab, paneIdx } of visibleTabs) {
    if (tab.isGz || queuedKeys.has(tab.key)) continue;
    const targetPhase = state.runtimes[tab.deviceId]?.phase.phase;
    const isTargetActive = targetPhase === "active";
    const buf = state.logBuffers[tab.key];

    if (!buf) {
      if (isTargetActive) {
        queuedKeys.add(tab.key);
        toReopen.push({ tab, paneIdx });
      }
      continue;
    }
    if (buf.loading) continue;
    if (buf.compacted) {
      if (isTargetActive) {
        queuedKeys.add(tab.key);
        toReopen.push({ tab, paneIdx });
      }
      continue;
    }
    if (isTargetActive && !state.activeLogStreams[tab.key]) {
      queuedKeys.add(tab.key);
      toStartDirect.push({ tab, offset: buf.byteOffset });
    }
  }

  if (toStop.length > 0 || toStartDirect.length > 0) {
    set((s) => {
      const nextStreams = { ...s.activeLogStreams };
      const nextStreamStates = { ...s.logStreamStates };
      for (const key of toStop) {
        delete nextStreams[key];
        delete nextStreamStates[key];
      }
      for (const { tab } of toStartDirect) {
        nextStreams[tab.key] = { deviceId: tab.deviceId, path: tab.path };
        delete nextStreamStates[tab.key];
      }
      return {
        activeLogStreams: nextStreams,
        logStreamStates: nextStreamStates,
      };
    });
  }

  for (const key of toStop) {
    void api.stopLogStream(key).catch(() => {});
  }
  for (const { tab, offset } of toStartDirect) {
    void api.startLogStream(tab.key, tab.deviceId, tab.path, offset).catch(() => {});
  }
  if (activeDevId) {
    for (const { tab, paneIdx } of toReopen) {
      void get().openLogTab(tab, { ownerDeviceId: activeDevId, targetPaneIdx: paneIdx });
    }
  }
}

export const createLogSlice: WorkbenchSliceCreator<LogSlice> = (set, get) => ({
  workspaces: {},
  logBuffers: {},
  logViews: {},
  activeLogStreams: {},
  logStreamStates: {},

  refreshLogTree: async (deviceId, overrideRoot) => {
    if (!isTauriRuntime()) return;
    const dev = get().devices.find((d) => d.id === deviceId);
    const curWsBefore = get().workspaces[deviceId];
    const targetRoot = overrideRoot ?? curWsBefore?.logRootPath ?? undefined;
    set((s) => {
      const ws = s.workspaces[deviceId] || emptyDeviceWorkspace(dev?.defaultDir);
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            logTreeLoading: true,
            logTreeError: null,
            logRootPath: targetRoot ?? ws.logRootPath,
          },
        },
      };
    });
    try {
      const tree = await api.listLogDates(deviceId, targetRoot);
      const previewableDates = filterPreviewableLogDates(tree.dates);
      const firstDate = previewableDates[0]?.date || tree.dates[0]?.date || todayIso();

      let decision: AutoLatestDecision | null = null;
      set((s) => {
        const ws = s.workspaces[deviceId] || emptyDeviceWorkspace(dev?.defaultDir);
        const prevDay = ws.days[ws.activeDate];
        const currentDayHasTabs = Boolean(prevDay?.panes.some((p) => p.tabs.length > 0));
        const focusedPane = prevDay?.panes[prevDay.focusPaneIdx] ?? prevDay?.panes[0];
        const prevActiveTab =
          focusedPane?.tabs.find((t) => t.key === focusedPane.activeKey) ??
          focusedPane?.tabs[0] ??
          null;

        const nextDecision = planLatestDateTransition({
          currentActiveDate: ws.activeDate,
          currentDayHasTabs,
          previousActiveFileName: prevActiveTab?.name,
          followLatestDate: ws.followLatestDate ?? true,
          datePinnedOn: ws.datePinnedOn,
          todayCalendarDate: todayIso(),
          previewableDates,
        });
        decision = nextDecision;

        const targetDate = nextDecision.nextActiveDate || firstDate;
        const expanded =
          targetDate in ws.expandedDates
            ? ws.expandedDates
            : { ...ws.expandedDates, [targetDate]: true };
        const days = { ...ws.days };
        if (!days[targetDate]) {
          days[targetDate] = {
            panes: [{ id: uid("lpane"), tabs: [], activeKey: null }],
            focusPaneIdx: 0,
          };
        }
        return {
          workspaces: {
            ...s.workspaces,
            [deviceId]: {
              ...ws,
              activeDate: targetDate,
              followLatestDate: nextDecision.nextFollowLatestDate,
              datePinnedOn: nextDecision.nextDatePinnedOn,
              days,
              logTree: tree,
              logRootPath: tree.resolvedRoot,
              logTreeLoading: false,
              logTreeError: null,
              expandedDates: expanded,
            },
          },
        };
      });

      const resolvedDecision = decision as AutoLatestDecision | null;
      // Auto-open the matching (or newest) previewable log file if the resolved day has no tabs yet
      const curWs = get().workspaces[deviceId];
      const curDay = curWs?.days[curWs.activeDate];
      const pick = resolvedDecision?.preferredAutoOpenFile ?? null;
      if (curDay && curDay.panes[0]?.tabs.length === 0 && pick) {
        await get().openLogTab(
          {
            key: makeLogKey(deviceId, pick.date, pick.file.path),
            deviceId,
            date: pick.date,
            name: pick.file.name,
            path: pick.file.path,
            isGz: pick.file.isGz,
          },
          { ownerDeviceId: deviceId },
        );
      }
    } catch (err) {
      set((s) => {
        const ws = s.workspaces[deviceId] || emptyDeviceWorkspace(dev?.defaultDir);
        return {
          workspaces: {
            ...s.workspaces,
            [deviceId]: {
              ...ws,
              logTreeLoading: false,
              logTreeError: extractErrorMessage(err),
            },
          },
        };
      });
    }
  },

  browseExplorerDir: async (deviceId, path) => {
    if (!isTauriRuntime()) return;
    const reqSeq = (explorerDirReqSeq[deviceId] || 0) + 1;
    explorerDirReqSeq[deviceId] = reqSeq;
    set((s) => {
      const ws = s.workspaces[deviceId] || emptyDeviceWorkspace();
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            explorerMode: "dir",
            explorerDirPath: path,
            explorerDirLoading: true,
            explorerDirError: null,
          },
        },
      };
    });
    try {
      const listing = await api.listDir({ kind: "device", deviceId }, path);
      if (explorerDirReqSeq[deviceId] !== reqSeq) return;

      set((s) => {
        const ws = s.workspaces[deviceId] || emptyDeviceWorkspace();
        return {
          workspaces: {
            ...s.workspaces,
            [deviceId]: {
              ...ws,
              explorerMode: "dir",
              explorerDirPath: listing.resolvedPath,
              explorerEntries: listing.entries,
              explorerDirLoading: false,
              explorerDirError: null,
            },
          },
        };
      });
    } catch (err) {
      if (explorerDirReqSeq[deviceId] !== reqSeq) return;
      const msg = extractErrorMessage(err);
      set((s) => {
        const ws = s.workspaces[deviceId] || emptyDeviceWorkspace();
        return {
          workspaces: {
            ...s.workspaces,
            [deviceId]: {
              ...ws,
              explorerDirLoading: false,
              explorerDirError: msg,
            },
          },
        };
      });
      if (get().activeDeviceId === deviceId) {
        get().toast("读取目录失败", msg, "warn");
      }
    }
  },

  setExplorerMode: async (deviceId, mode, path) => {
    const dev = get().devices.find((d) => d.id === deviceId);
    const curWs = get().workspaces[deviceId];
    if (mode === "logs") {
      const target =
        path ||
        curWs?.logRootPath ||
        dev?.logRoot ||
        defaultLogRootForUser(dev?.username, dev?.kind);
      await Promise.all([
        get().browseExplorerDir(deviceId, target),
        get().refreshLogTree(deviceId, target),
      ]);
    } else {
      const target =
        path ||
        curWs?.explorerDirPath ||
        dev?.defaultDir ||
        dev?.logRoot ||
        "~";
      await get().browseExplorerDir(deviceId, target);
    }
  },

  toggleDateExpand: (deviceId, date) => {
    set((s) => {
      const ws = s.workspaces[deviceId] || emptyDeviceWorkspace();
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            expandedDates: { ...ws.expandedDates, [date]: !ws.expandedDates[date] },
          },
        },
      };
    });
  },

  selectDayWorkspace: (deviceId, date, options) => {
    set((s) => {
      const ws = s.workspaces[deviceId] || emptyDeviceWorkspace();
      const latestDate =
        filterPreviewableLogDates(ws.logTree?.dates ?? [])[0]?.date || "";
      const followLatest =
        options?.followLatest ?? (!latestDate || date >= latestDate);
      const days = { ...ws.days };
      if (!days[date]) {
        days[date] = { panes: [{ id: uid("lpane"), tabs: [], activeKey: null }], focusPaneIdx: 0 };
      }
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            activeDate: date,
            followLatestDate: followLatest,
            datePinnedOn: followLatest ? undefined : todayIso(),
            days,
            expandedDates: { ...ws.expandedDates, [date]: true },
          },
        },
      };
    });
    // Reload any missing/compacted buffer and resume streams for the newly focused day's active tabs
    const ws = get().workspaces[deviceId];
    const day = ws?.days[date];
    const devActive = get().runtimes[deviceId]?.phase.phase === "active";
    if (day) {
      for (const p of day.panes) {
        const activeTab = p.tabs.find((t) => t.key === p.activeKey);
        if (!activeTab) continue;
        const buf = get().logBuffers[activeTab.key];
        const tabActive =
          activeTab.deviceId === deviceId
            ? devActive
            : get().runtimes[activeTab.deviceId]?.phase.phase === "active";
        if (!buf || (buf.compacted && tabActive)) {
          void get().openLogTab(activeTab, { ownerDeviceId: deviceId });
        }
      }
    }
    get().evictInactiveLogBuffers();
    syncVisibleStreams(get, set);
  },

  jumpToLatestLogDate: async (deviceId) => {
    const dev = get().devices.find((d) => d.id === deviceId);
    // Capture currently viewed filename so we can smoothly match the same log in the newest date
    const wsBefore = get().workspaces[deviceId];
    const prevDay = wsBefore?.days[wsBefore.activeDate];
    const prevPane = prevDay?.panes[prevDay.focusPaneIdx] ?? prevDay?.panes[0];
    const prevActiveName =
      prevPane?.tabs.find((t) => t.key === prevPane.activeKey)?.name ??
      prevPane?.tabs[0]?.name ??
      null;

    // Re-arm followLatestDate immediately
    set((s) => {
      const ws = s.workspaces[deviceId] || emptyDeviceWorkspace(dev?.defaultDir);
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            followLatestDate: true,
            datePinnedOn: undefined,
          },
        },
      };
    });

    if (isTauriRuntime()) {
      await get().refreshLogTree(deviceId);
    }

    const ws = get().workspaces[deviceId];
    const previewable = filterPreviewableLogDates(ws?.logTree?.dates ?? []);
    const latestGroup = previewable[0];
    if (!latestGroup) return;

    get().selectDayWorkspace(deviceId, latestGroup.date, { followLatest: true });

    const latestDay = get().workspaces[deviceId]?.days[latestGroup.date];
    if (latestDay && latestDay.panes[0]?.tabs.length === 0 && latestGroup.files.length > 0) {
      const match =
        (prevActiveName
          ? latestGroup.files.find((f) => f.name === prevActiveName)
          : undefined) ?? latestGroup.files[0];
      await get().openLogTab(
        {
          key: makeLogKey(deviceId, latestGroup.date, match.path),
          deviceId,
          date: latestGroup.date,
          name: match.name,
          path: match.path,
          isGz: match.isGz,
        },
        { ownerDeviceId: deviceId },
      );
    }
  },

  openLogTab: async (tab, options) => {
    const ownerId = options?.ownerDeviceId || get().activeDeviceId || tab.deviceId;
    const splitCompare = options?.splitCompare ?? false;
    const prefs = get().prefs;
    if (tab.deviceId !== getBootAutoDeviceId()) {
      get().recordRecentDevice(tab.deviceId);
    }

    // 1. Place tab into the proper per-day pane (or right split compare pane without leaving today!)
    let comparePaneId: string | null = null;
    set((s) => {
      const ws = s.workspaces[ownerId] || emptyDeviceWorkspace();
      const dayKey = splitCompare
        ? ws.activeDate
        : prefs.groupByDay
          ? tab.date
          : ws.activeDate;
      const day = ws.days[dayKey] || {
        panes: [{ id: uid("lpane"), tabs: [], activeKey: null }],
        focusPaneIdx: 0,
      };
      const panes = day.panes.map((p) => ({ ...p, tabs: [...p.tabs] }));

      let paneIdx = options?.targetPaneIdx ?? (splitCompare ? 1 : day.focusPaneIdx);
      if (splitCompare && panes.length < 2) {
        const newPane: LogPaneState = { id: uid("lpane"), tabs: [], activeKey: null };
        panes.push(newPane);
        paneIdx = 1;
        comparePaneId = newPane.id;
      }
      paneIdx = Math.max(0, Math.min(paneIdx, panes.length - 1));
      const pane = panes[paneIdx];
      if (!pane.tabs.some((t) => t.key === tab.key)) {
        pane.tabs.push(tab);
      }
      pane.activeKey = tab.key;

      // When moving an existing tab across panes (e.g. dragging one of multiple tabs into split),
      // remove it from the source pane so it doesn't duplicate unless it was the sole tab in pane 0.
      const srcIdx = options?.moveFromPaneIdx;
      if (srcIdx !== undefined && srcIdx !== paneIdx && panes[srcIdx]) {
        const srcPane = panes[srcIdx];
        const canRemove = srcIdx === 1 || srcPane.tabs.length > 1;
        if (canRemove) {
          srcPane.tabs = srcPane.tabs.filter((t) => t.key !== tab.key);
          if (srcPane.activeKey === tab.key) {
            srcPane.activeKey = srcPane.tabs[srcPane.tabs.length - 1]?.key ?? null;
          }
          if (srcIdx === 1 && srcPane.tabs.length === 0 && panes.length > 1) {
            panes.splice(1, 1);
            paneIdx = 0;
          }
        }
      }

      const viewKey = makeLogViewKey(tab.key, paneIdx);
      const nextLogViews = { ...s.logViews };
      if (!nextLogViews[viewKey]) {
        nextLogViews[viewKey] = {
          follow: true,
          unseen: 0,
          query: "",
          matchIdx: 0,
          filterOnly: false,
          wrap: prefs.defaultWrap,
        };
      }

      const latestDate =
        filterPreviewableLogDates(ws.logTree?.dates ?? [])[0]?.date || "";
      let nextFollowLatest = ws.followLatestDate ?? true;
      let nextDatePinnedOn = ws.datePinnedOn;
      if (!splitCompare && prefs.groupByDay && latestDate) {
        if (dayKey < latestDate) {
          nextFollowLatest = false;
          nextDatePinnedOn = todayIso();
        } else if (dayKey >= latestDate) {
          nextFollowLatest = true;
          nextDatePinnedOn = undefined;
        }
      }

      return {
        workspaces: {
          ...s.workspaces,
          [ownerId]: {
            ...ws,
            activeDate: splitCompare ? ws.activeDate : dayKey,
            followLatestDate: nextFollowLatest,
            datePinnedOn: nextDatePinnedOn,
            days: { ...ws.days, [dayKey]: { panes, focusPaneIdx: paneIdx } },
          },
        },
        logViews: nextLogViews,
      };
    });

    // If comparing a secondary device in split view, acquire ComparePane lease so Warm Pool keeps it live!
    if (splitCompare && tab.deviceId !== ownerId && comparePaneId && isTauriRuntime()) {
      void api.acquireCompareLease(tab.deviceId, comparePaneId).catch(() => {});
    }

    if (!isTauriRuntime()) return;

    // If this device's log tree currently has no discovered date groups (e.g., default logRoot didn't exist
    // and the user manually opened a log from FileExplorer), scan the opened log's directory (or its parent
    // when inside a YYYY-MM-DD subfolder) so the top-left date picker immediately populates.
    if (!splitCompare && tab.deviceId === ownerId) {
      const curWs = get().workspaces[tab.deviceId];
      const hasPreviewableDates =
        filterPreviewableLogDates(curWs?.logTree?.dates ?? []).length > 0;
      if (curWs && !curWs.logTreeLoading && !hasPreviewableDates) {
        const parentDir = parentOfPath(tab.path);
        const grandParent = parentOfPath(parentDir);
        const inferredRoot =
          parseDateDirName(basenameOfPath(parentDir)) && grandParent && grandParent !== parentDir
            ? grandParent
            : parentDir;
        if (inferredRoot && inferredRoot !== tab.path) {
          void get().refreshLogTree(tab.deviceId, inferredRoot);
        }
      }
    }

    // 2. If buffer already cached, display instantaneously (0ms) and ensure live stream is attached!
    const existingBuf = get().logBuffers[tab.key];
    const tabDevPhase = get().runtimes[tab.deviceId]?.phase.phase;
    const isTabDevOffline = tabDevPhase === "offline";
    const nowMs = Date.now();
    if (existingBuf && !existingBuf.error) {
      set((s) => {
        const cur = s.logBuffers[tab.key];
        if (!cur) return s;
        return {
          logBuffers: {
            ...s.logBuffers,
            [tab.key]: { ...cur, lastAccessedAt: nowMs },
          },
        };
      });
    }
    // Never clobber a preserved pre-disconnect tail snapshot while the device is offline!
    const shouldFetch =
      !existingBuf ||
      Boolean(existingBuf.error) ||
      (Boolean(existingBuf.compacted) && !isTabDevOffline);

    if (shouldFetch) {
      set((s) => ({
        logBuffers: {
          ...s.logBuffers,
          [tab.key]: {
            lines: existingBuf?.lines ?? [],
            startOffset: existingBuf?.startOffset ?? 0,
            byteOffset: existingBuf?.byteOffset ?? 0,
            totalBytes: existingBuf?.totalBytes ?? 0,
            connEpoch: existingBuf?.connEpoch ?? 0,
            isGz: tab.isGz,
            loading: true,
            error: null,
            truncatedBefore: existingBuf?.truncatedBefore ?? false,
            lastUpdatedAt: existingBuf?.lastUpdatedAt ?? null,
            lastAccessedAt: nowMs,
            compacted: existingBuf?.compacted,
          },
        },
      }));

      try {
        const cap = get().prefs.maxLogLines;
        // Scale initial tail read proportionally to configured line cap (fast 256 KB .. 4 MB)
        const initialTailBytes = Math.min(
          4 * 1024 * 1024,
          Math.max(256 * 1024, cap * 80),
        );
        const snap = await api.readLogTail(tab.deviceId, tab.path, initialTailBytes);
        const trimmedToCap = snap.lines.length > cap;
        const lines = trimmedToCap ? snap.lines.slice(-cap) : snap.lines;
        set((s) => ({
          logBuffers: {
            ...s.logBuffers,
            [tab.key]: {
              lines,
              startOffset: snap.startOffset,
              byteOffset: snap.byteOffset,
              totalBytes: snap.totalBytes,
              connEpoch: snap.connEpoch,
              isGz: snap.isGz,
              loading: false,
              error: null,
              truncatedBefore: snap.truncatedBefore || trimmedToCap,
              lastUpdatedAt: new Date().toISOString(),
              lastAccessedAt: Date.now(),
              compacted: false,
            },
          },
        }));

        if (!snap.isGz && !get().activeLogStreams[tab.key]) {
          set((s) => ({
            activeLogStreams: {
              ...s.activeLogStreams,
              [tab.key]: { deviceId: tab.deviceId, path: tab.path },
            },
          }));
          await api.startLogStream(tab.key, tab.deviceId, tab.path, snap.byteOffset);
        }
      } catch (err) {
        set((s) => {
          const cur = s.logBuffers[tab.key];
          const hasCachedLines = (cur?.lines.length ?? 0) > 0;
          return {
            logBuffers: {
              ...s.logBuffers,
              [tab.key]: {
                ...(cur || {
                  lines: [],
                  startOffset: 0,
                  byteOffset: 0,
                  totalBytes: 0,
                  connEpoch: 0,
                  isGz: tab.isGz,
                  truncatedBefore: false,
                  lastUpdatedAt: null,
                  lastAccessedAt: Date.now(),
                }),
                loading: false,
                // Keep cached pre-disconnect snapshot cleanly readable if refresh failed while offline
                error: hasCachedLines ? null : extractErrorMessage(err),
              },
            },
          };
        });
      }
    } else if (!tab.isGz && !isTabDevOffline && !get().activeLogStreams[tab.key]) {
      set((s) => ({
        activeLogStreams: {
          ...s.activeLogStreams,
          [tab.key]: { deviceId: tab.deviceId, path: tab.path },
        },
      }));
      await api.startLogStream(tab.key, tab.deviceId, tab.path, existingBuf.byteOffset);
    }
    get().evictInactiveLogBuffers();
    syncVisibleStreams(get, set);
  },

  loadEarlierLog: async (tab, chunkBytes = 1024 * 1024) => {
    if (!isTauriRuntime() || tab.isGz) return 0;
    const cur = get().logBuffers[tab.key];
    if (!cur || cur.loadingEarlier || cur.startOffset <= 0) return 0;

    set((s) => {
      const b = s.logBuffers[tab.key];
      if (!b) return s;
      return {
        logBuffers: {
          ...s.logBuffers,
          [tab.key]: { ...b, loadingEarlier: true, lastAccessedAt: Date.now() },
        },
      };
    });

    try {
      const res = await api.readLogBefore(
        tab.deviceId,
        tab.path,
        cur.startOffset,
        chunkBytes,
      );
      const added = res.lines.length;
      set((s) => {
        const latest = s.logBuffers[tab.key];
        if (!latest) return s;
        const merged = res.lines.concat(latest.lines);
        const hardMax = Math.max(s.prefs.maxLogLines, 200_000);
        const droppedHead = merged.length > hardMax ? merged.length - hardMax : 0;
        const finalLines = droppedHead > 0 ? merged.slice(droppedHead) : merged;
        const prependedKept = added - droppedHead;
        return {
          logBuffers: {
            ...s.logBuffers,
            [tab.key]: {
              ...latest,
              lines: finalLines,
              startOffset: res.startOffset,
              truncatedBefore: res.truncatedBefore && res.startOffset > 0,
              loadingEarlier: false,
              expandedCap: Math.min(hardMax, Math.max(latest.expandedCap ?? 0, finalLines.length + 2000)),
              baseLineSeq: (latest.baseLineSeq ?? 0) - prependedKept,
              lastAccessedAt: Date.now(),
            },
          },
        };
      });
      return added;
    } catch (err) {
      set((s) => {
        const latest = s.logBuffers[tab.key];
        if (!latest) return s;
        return {
          logBuffers: {
            ...s.logBuffers,
            [tab.key]: { ...latest, loadingEarlier: false },
          },
        };
      });
      get().toast("加载更早日志失败", extractErrorMessage(err), "warn");
      return 0;
    }
  },

  evictInactiveLogBuffers: () => {
    const state = get();
    const activeDevId = state.activeDeviceId;
    const protectedKeys = new Set<string>();
    if (activeDevId) {
      const ws = state.workspaces[activeDevId];
      const day = ws?.days[ws.activeDate];
      if (day) {
        // Protect ONLY currently visible active tabs; hidden tabs on the same day are allowed
        // to compact once total full buffers exceed MAX_FULL_BG_BUFFERS (bounded RAM even with 30+ tabs!)
        for (const p of day.panes) {
          const activeKey = p.activeKey || p.tabs[0]?.key;
          if (activeKey) {
            protectedKeys.add(activeKey);
          }
        }
      }
    }

    const now = Date.now();
    const IDLE_TTL_MS = 20 * 60 * 1000; // 20 min for background / yesterday logs
    const OFFLINE_TTL_MS = 5 * 60 * 1000; // 5 min for offline/cool/cold devices
    const COMPACT_TAIL_LINES = 2000; // Keep last ~2000 lines (~150KB) so offline crash logs stay readable hours later!
    const MAX_FULL_BG_BUFFERS = 6; // Keep 6 most-recent hidden tabs full for instant switching; compact older ones
    const MAX_TOTAL_BG_BUFFERS = 40; // Hard cap across week-long sessions (~6MB worst case)

    type BgCand = {
      key: string;
      lastAccessedAt: number;
      expired: boolean;
      isOffline: boolean;
      needsCompact: boolean;
      hasStream: boolean;
    };

    const candidates: BgCand[] = [];
    for (const [key, buf] of Object.entries(state.logBuffers)) {
      if (protectedKeys.has(key) || buf.loading || buf.loadingEarlier) continue;
      const age = now - (buf.lastAccessedAt || 0);
      const devId = key.split("::")[0] || "";
      const phase = state.runtimes[devId]?.phase.phase;
      const isOffline = phase === "offline";
      const isColdOrOffline = !phase || phase === "offline" || phase === "cool" || phase === "cold";
      const expired = age >= IDLE_TTL_MS || (isColdOrOffline && age >= OFFLINE_TTL_MS);
      const needsCompact = !buf.compacted || buf.lines.length > COMPACT_TAIL_LINES;
      candidates.push({
        key,
        lastAccessedAt: buf.lastAccessedAt || 0,
        expired,
        isOffline,
        needsCompact,
        hasStream: Boolean(state.activeLogStreams[key]),
      });
    }

    if (candidates.length === 0) return;

    const toCompact = new Set<string>();
    const fullKept: BgCand[] = [];

    for (const c of candidates) {
      if (c.expired) {
        if (c.needsCompact || c.hasStream) toCompact.add(c.key);
      } else if (!c.needsCompact) {
        // already compacted
      } else {
        fullKept.push(c);
      }
    }

    // Enforce MAX_FULL_BG_BUFFERS by compacting oldest full-size background buffers
    if (fullKept.length > MAX_FULL_BG_BUFFERS) {
      fullKept.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
      for (const c of fullKept.slice(0, fullKept.length - MAX_FULL_BG_BUFFERS)) {
        toCompact.add(c.key);
      }
    }

    // Hard safety cap: only hard-evict if total background snapshots exceed MAX_TOTAL_BG_BUFFERS,
    // dropping non-offline buffers first so offline crash snapshots survive longest!
    const toHardEvict = new Set<string>();
    if (candidates.length > MAX_TOTAL_BG_BUFFERS) {
      const sorted = [...candidates].sort((a, b) => {
        if (a.isOffline !== b.isOffline) return a.isOffline ? 1 : -1;
        return a.lastAccessedAt - b.lastAccessedAt;
      });
      for (const c of sorted.slice(0, candidates.length - MAX_TOTAL_BG_BUFFERS)) {
        toHardEvict.add(c.key);
        toCompact.delete(c.key);
      }
    }

    if (toCompact.size === 0 && toHardEvict.size === 0) return;

    const streamsToStop: string[] = [];
    set((s) => {
      const nextBuffers = { ...s.logBuffers };
      const nextStreams = { ...s.activeLogStreams };
      const nextStreamStates = { ...s.logStreamStates };

      for (const key of toCompact) {
        const cur = nextBuffers[key];
        if (cur) {
          nextBuffers[key] = compactLogBufferForBackground(cur, COMPACT_TAIL_LINES);
        }
        if (nextStreams[key]) {
          delete nextStreams[key];
          delete nextStreamStates[key];
          streamsToStop.push(key);
        }
      }

      for (const key of toHardEvict) {
        delete nextBuffers[key];
        if (nextStreams[key]) {
          delete nextStreams[key];
          delete nextStreamStates[key];
          streamsToStop.push(key);
        }
      }

      return {
        logBuffers: nextBuffers,
        activeLogStreams: nextStreams,
        logStreamStates: nextStreamStates,
      };
    });

    if (isTauriRuntime()) {
      for (const key of streamsToStop) {
        void api.stopLogStream(key).catch(() => {});
      }
    }
  },

  syncVisibleLogStreams: () => {
    syncVisibleStreams(get, set);
  },

  restartLogStream: async (tab) => {
    if (!isTauriRuntime() || tab.isGz) return;
    const rt = get().runtimes[tab.deviceId];
    if (rt?.phase.phase !== "active") {
      await get().retryDevice(tab.deviceId);
      return;
    }
    const buf = get().logBuffers[tab.key];
    if (!buf || buf.compacted || buf.error) {
      await get().openLogTab(tab, { ownerDeviceId: get().activeDeviceId ?? tab.deviceId });
      return;
    }
    set((s) => {
      const nextStreamStates = { ...s.logStreamStates };
      delete nextStreamStates[tab.key];
      return {
        activeLogStreams: {
          ...s.activeLogStreams,
          [tab.key]: { deviceId: tab.deviceId, path: tab.path },
        },
        logStreamStates: nextStreamStates,
      };
    });
    try {
      await api.startLogStream(tab.key, tab.deviceId, tab.path, buf.byteOffset);
    } catch (err) {
      get().toast("重启日志流失败", extractErrorMessage(err), "warn");
    }
  },

  closeLogTab: (deviceId, paneIdx, tabKey) => {
    set((s) => {
      const ws = s.workspaces[deviceId];
      if (!ws) return s;
      const day = ws.days[ws.activeDate];
      if (!day) return s;
      const panes = day.panes.map((p) => ({ ...p, tabs: [...p.tabs] }));
      const pane = panes[paneIdx];
      if (!pane) return s;
      pane.tabs = pane.tabs.filter((t) => t.key !== tabKey);
      if (pane.activeKey === tabKey) {
        pane.activeKey = pane.tabs[pane.tabs.length - 1]?.key ?? null;
      }
      // If right split pane becomes empty, collapse back to single pane cleanly
      let focusPaneIdx = day.focusPaneIdx;
      if (panes.length > 1 && paneIdx === 1 && pane.tabs.length === 0) {
        panes.splice(1, 1);
        focusPaneIdx = 0;
      }
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            days: { ...ws.days, [ws.activeDate]: { panes, focusPaneIdx } },
          },
        },
      };
    });

    // Free buffer & stop backend stream immediately if no other pane still references this tabKey
    const stillOpen = Object.values(get().workspaces).some((ws) =>
      Object.values(ws.days).some((day) =>
        day.panes.some((p) => p.tabs.some((t) => t.key === tabKey)),
      ),
    );
    if (!stillOpen) {
      const hadStream = Boolean(get().activeLogStreams[tabKey]);
      set((s) => {
        const nextStreams = { ...s.activeLogStreams };
        const nextBuffers = { ...s.logBuffers };
        const nextStreamStates = { ...s.logStreamStates };
        delete nextStreams[tabKey];
        delete nextBuffers[tabKey];
        delete nextStreamStates[tabKey];
        return {
          activeLogStreams: nextStreams,
          logBuffers: nextBuffers,
          logStreamStates: nextStreamStates,
        };
      });
      if (hadStream && isTauriRuntime()) void api.stopLogStream(tabKey).catch(() => {});
    }
    // Closing the active tab exposes the previous tab — make sure its stream resumes immediately!
    syncVisibleStreams(get, set);
  },

  closeOtherLogTabs: (deviceId, paneIdx, keepKey) => {
    const removedKeys: string[] = [];
    set((s) => {
      const ws = s.workspaces[deviceId];
      if (!ws) return s;
      const day = ws.days[ws.activeDate];
      if (!day) return s;
      const panes = day.panes.map((p) => ({ ...p, tabs: [...p.tabs] }));
      const pane = panes[paneIdx];
      if (!pane) return s;
      for (const t of pane.tabs) {
        if (t.key !== keepKey) removedKeys.push(t.key);
      }
      if (removedKeys.length === 0) return s;
      pane.tabs = pane.tabs.filter((t) => t.key === keepKey);
      pane.activeKey = pane.tabs[0]?.key ?? null;
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            days: { ...ws.days, [ws.activeDate]: { ...day, panes } },
          },
        },
      };
    });

    if (removedKeys.length === 0) return;
    const state = get();
    const stillOpenKeys = new Set<string>();
    for (const ws of Object.values(state.workspaces)) {
      for (const day of Object.values(ws.days)) {
        for (const p of day.panes) {
          for (const t of p.tabs) stillOpenKeys.add(t.key);
        }
      }
    }
    const toStop: string[] = [];
    set((s) => {
      const nextStreams = { ...s.activeLogStreams };
      const nextBuffers = { ...s.logBuffers };
      const nextStreamStates = { ...s.logStreamStates };
      for (const key of removedKeys) {
        if (stillOpenKeys.has(key)) continue;
        if (nextStreams[key]) toStop.push(key);
        delete nextStreams[key];
        delete nextBuffers[key];
        delete nextStreamStates[key];
      }
      return {
        activeLogStreams: nextStreams,
        logBuffers: nextBuffers,
        logStreamStates: nextStreamStates,
      };
    });
    if (isTauriRuntime()) {
      for (const key of toStop) {
        void api.stopLogStream(key).catch(() => {});
      }
    }
    syncVisibleStreams(get, set);
  },

  reorderLogTabs: (deviceId, paneIdx, orderedKeys) => {
    set((s) => {
      const ws = s.workspaces[deviceId];
      if (!ws) return s;
      const day = ws.days[ws.activeDate];
      if (!day) return s;
      const pane = day.panes[paneIdx];
      if (!pane || pane.tabs.length < 2) return s;
      const byKey = new Map(pane.tabs.map((t) => [t.key, t]));
      const nextTabs: LogTabMeta[] = [];
      for (const key of orderedKeys) {
        const hit = byKey.get(key);
        if (hit) {
          nextTabs.push(hit);
          byKey.delete(key);
        }
      }
      for (const rest of byKey.values()) {
        nextTabs.push(rest);
      }
      const panes = day.panes.map((p, idx) =>
        idx === paneIdx ? { ...p, tabs: nextTabs } : p,
      );
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            days: { ...ws.days, [ws.activeDate]: { ...day, panes } },
          },
        },
      };
    });
  },

  activateLogTab: (deviceId, paneIdx, tabKey) => {
    let targetTab: LogTabMeta | null = null;
    set((s) => {
      const ws = s.workspaces[deviceId];
      if (!ws) return s;
      const day = ws.days[ws.activeDate];
      if (!day) return s;
      const panes = day.panes.map((p, idx) => {
        if (idx !== paneIdx) return p;
        targetTab = p.tabs.find((t) => t.key === tabKey) || null;
        return { ...p, activeKey: tabKey };
      });
      const existingBuf = s.logBuffers[tabKey];
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            days: { ...ws.days, [ws.activeDate]: { panes, focusPaneIdx: paneIdx } },
          },
        },
        logBuffers: existingBuf
          ? {
              ...s.logBuffers,
              [tabKey]: { ...existingBuf, lastAccessedAt: Date.now() },
            }
          : s.logBuffers,
      };
    });
    // Seamlessly rehydrate if missing or compacted while the device is online (keep offline snapshots intact!)
    if (targetTab) {
      const tab = targetTab as LogTabMeta;
      const buf = get().logBuffers[tabKey];
      const targetPhase = get().runtimes[tab.deviceId]?.phase.phase;
      const needsResumeStream =
        !tab.isGz && targetPhase === "active" && !get().activeLogStreams[tabKey];
      if (!buf || (buf.compacted && targetPhase === "active") || needsResumeStream) {
        void get().openLogTab(tab, { ownerDeviceId: deviceId, targetPaneIdx: paneIdx });
      }
    }
    syncVisibleStreams(get, set);
  },

  closeSplitPane: (deviceId) => {
    const ws = get().workspaces[deviceId];
    if (!ws) return;
    const day = ws.days[ws.activeDate];
    if (!day || day.panes.length < 2) return;
    const removedPane = day.panes[1];
    // Release any compare lease held on secondary devices
    const otherDevs = new Set(
      removedPane.tabs.map((t) => t.deviceId).filter((id) => id !== deviceId),
    );
    for (const otherId of otherDevs) {
      if (isTauriRuntime()) void api.releaseCompareLease(otherId, removedPane.id).catch(() => {});
    }
    set((s) => {
      const nextViews = { ...s.logViews };
      for (const t of removedPane.tabs) {
        delete nextViews[makeLogViewKey(t.key, 1)];
      }
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            days: {
              ...ws.days,
              [ws.activeDate]: { panes: [day.panes[0]], focusPaneIdx: 0 },
            },
          },
        },
        logViews: nextViews,
      };
    });
    syncVisibleStreams(get, set);
  },

  setFocusLogPane: (deviceId, paneIdx) => {
    set((s) => {
      const ws = s.workspaces[deviceId];
      if (!ws) return s;
      const day = ws.days[ws.activeDate];
      if (!day || day.focusPaneIdx === paneIdx) return s;
      return {
        workspaces: {
          ...s.workspaces,
          [deviceId]: {
            ...ws,
            days: { ...ws.days, [ws.activeDate]: { ...day, focusPaneIdx: paneIdx } },
          },
        },
      };
    });
  },

  updateLogView: (tabKey, patch) => {
    set((s) => {
      const cur = s.logViews[tabKey] || {
        follow: true,
        unseen: 0,
        query: "",
        matchIdx: 0,
        filterOnly: false,
        wrap: s.prefs.defaultWrap,
      };
      const nextView = { ...cur, ...patch };
      const nextViews = { ...s.logViews, [tabKey]: nextView };

      // When resuming bottom-follow, atomically flush any live lines buffered while paused
      if (patch.follow === true) {
        const streamKey = baseStreamKeyFromViewKey(tabKey);
        const buf = s.logBuffers[streamKey];
        const flushed = flushPendingLogBuffer(buf, s.prefs.maxLogLines);
        if (flushed && flushed !== buf) {
          return {
            logViews: nextViews,
            logBuffers: { ...s.logBuffers, [streamKey]: flushed },
          };
        }
      }

      return { logViews: nextViews };
    });
  },

  handleLogChunk: (chunk) => {
    get().handleLogChunkBatch([chunk]);
  },

  handleLogChunkBatch: (chunks) => {
    if (chunks.length === 0) return;
    set((s) => {
      let nextBuffers = s.logBuffers;
      let nextViews = s.logViews;
      let changed = false;

      for (const chunk of chunks) {
        const cur = nextBuffers[chunk.streamId];
        // Strict epoch fencing: reject stale chunks from older connections
        if (cur && chunk.connEpoch < cur.connEpoch) continue;

        const paused = isStreamPausedForViews(chunk.streamId, nextViews);
        const nextBuf = appendLogChunkToBuffer(cur, chunk, s.prefs.maxLogLines, paused);
        if (nextBuffers === s.logBuffers) nextBuffers = { ...s.logBuffers };
        nextBuffers[chunk.streamId] = nextBuf;
        changed = true;

        if (chunk.lines.length > 0) {
          const prefix = `${chunk.streamId}@@p`;
          for (const [vKey, view] of Object.entries(nextViews)) {
            if ((vKey === chunk.streamId || vKey.startsWith(prefix)) && !view.follow) {
              if (nextViews === s.logViews) nextViews = { ...s.logViews };
              nextViews[vKey] = { ...view, unseen: view.unseen + chunk.lines.length };
            }
          }
        }
      }

      return changed ? { logBuffers: nextBuffers, logViews: nextViews } : s;
    });
  },

  handleLogStreamStatus: (status) => {
    set((s) => {
      if (!s.activeLogStreams[status.streamId]) return s;
      const prev = s.logStreamStates[status.streamId];
      // Strict epoch fencing: reject stale status events from older connections
      if (prev && status.connEpoch < prev.connEpoch) return s;
      if (
        prev &&
        prev.connEpoch === status.connEpoch &&
        prev.state === status.state &&
        prev.mode === status.mode &&
        prev.error === status.error
      ) {
        return s;
      }
      return {
        logStreamStates: {
          ...s.logStreamStates,
          [status.streamId]: status,
        },
      };
    });
  },
});
