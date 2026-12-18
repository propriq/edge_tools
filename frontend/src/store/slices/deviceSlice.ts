import { clientStorage, purgeDeviceClientStorage } from "../../core/clientStorage";
import { resolveDefaultExplorerTarget } from "../../core/fileKind";
import {
  computeDockDeviceIds,
  DEFAULT_MAX_OPEN_TABS,
  placeInStableDockTabs,
} from "../../core/deviceAccent";
import {
  isCompanionBoard,
  resolveDockHostId,
} from "../../features/chrome/boardTopology";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { collectLeaves } from "../../core/splitTree";
import type { DeviceRuntimeSnapshot } from "../../core/types";
import {
  clearBootAutoDeviceId,
  DEFAULT_POOL_STATS,
  emptyDeviceWorkspace,
  emptyTermWorkspace,
  type DeviceSlice,
  type WorkbenchSliceCreator,
} from "../types";

export const createDeviceSlice: WorkbenchSliceCreator<DeviceSlice> = (set, get) => ({
  groups: [{ id: "ungrouped", name: "未分组", sortOrder: 9999, createdAt: "" }],
  devices: [],
  runtimes: {},
  poolStats: DEFAULT_POOL_STATS,

  activeDeviceId: null,
  recentDeviceIds: clientStorage.getRecentDevices(),
  dockTabOrder: clientStorage.getDockTabOrder(),

  reloadInventory: async () => {
    if (!isTauriRuntime()) return;
    try {
      const boot = await api.bootstrap();
      const rtMap: Record<string, DeviceRuntimeSnapshot> = {};
      for (const snap of boot.runtimes) rtMap[snap.deviceId] = snap;
      set((s) => {
        const keepActive =
          s.activeDeviceId && boot.devices.some((d) => d.id === s.activeDeviceId)
            ? s.activeDeviceId
            : boot.devices[0]?.id || null;
        return {
          groups: boot.groups,
          devices: boot.devices,
          bookmarks: boot.bookmarks,
          webShortcuts: boot.webShortcuts ?? [],
          snippets: boot.snippets,
          highlightRules: boot.highlightRules,
          boardPresets: boot.boardPresets ?? [],
          runtimes: { ...s.runtimes, ...rtMap },
          poolStats: boot.poolStats,
          activeDeviceId: keepActive,
        };
      });
    } catch (err) {
      get().toast("刷新配置失败", extractErrorMessage(err), "warn");
    }
  },

  recordRecentDevice: (deviceId) => {
    set((s) => {
      if (s.recentDeviceIds[0] === deviceId) return s;
      const nextRecent = [deviceId, ...s.recentDeviceIds.filter((id) => id !== deviceId)].slice(
        0,
        12,
      );
      clientStorage.setRecentDevices(nextRecent);
      return { recentDeviceIds: nextRecent };
    });
  },

  setDockTabOrder: (ids) => {
    const dedup = Array.from(new Set(ids));
    clientStorage.setDockTabOrder(dedup);
    set({ dockTabOrder: dedup });
  },

  dismissDockTab: (deviceId) => {
    const state = get();
    const dockEligible = state.devices.filter((d) => !isCompanionBoard(d, state.devices));
    const activeHostId = resolveDockHostId(state.activeDeviceId, state.devices);
    const currentTabs = computeDockDeviceIds(dockEligible, activeHostId, {
      tabOrder: state.dockTabOrder,
      legacyPinnedOrder: clientStorage.getDockPinnedOrder(),
      legacyRecentSlots: clientStorage.getDockRecentOrder(),
      recentMru: state.recentDeviceIds,
    });
    if (currentTabs.length <= 1) return;

    const closedIdx = currentTabs.indexOf(deviceId);
    const next = currentTabs.filter((id) => id !== deviceId);
    clientStorage.setDockTabOrder(next);
    set({ dockTabOrder: next });

    // If the user closed the active tab (or its host robot), switch smoothly to a neighbor tab.
    if (state.activeDeviceId === deviceId || activeHostId === deviceId) {
      const fallback = next[Math.min(Math.max(0, closedIdx), next.length - 1)] || next[0];
      if (fallback && fallback !== deviceId) {
        void get().selectDevice(fallback);
      }
    }
  },

  dismissOtherDockTabs: (keepDeviceId) => {
    set((s) => {
      const dockEligible = s.devices.filter((d) => !isCompanionBoard(d, s.devices));
      const activeHostId = resolveDockHostId(s.activeDeviceId, s.devices);
      const currentTabs = computeDockDeviceIds(dockEligible, activeHostId, {
        tabOrder: s.dockTabOrder,
        legacyPinnedOrder: clientStorage.getDockPinnedOrder(),
        legacyRecentSlots: clientStorage.getDockRecentOrder(),
        recentMru: s.recentDeviceIds,
      });
      const keep = new Set<string>();
      if (keepDeviceId) keep.add(keepDeviceId);
      if (activeHostId) keep.add(activeHostId);
      const next = currentTabs.filter((id) => keep.has(id));
      if (next.length === 0 && currentTabs[0]) next.push(currentTabs[0]);
      clientStorage.setDockTabOrder(next);
      return { dockTabOrder: next };
    });
  },

  selectDevice: async (deviceId, options) => {
    const dev = get().devices.find((d) => d.id === deviceId);
    if (!dev) return;

    const fromBoot = Boolean(options?.fromBoot);
    if (!fromBoot) {
      clearBootAutoDeviceId();
      clientStorage.setLastActiveDeviceId(deviceId);
    }

    // Ensure workspace exists immediately (0ms UI switch — never waits on network!)
    // Also place host capsule in unified dockTabOrder without reshuffling existing tabs.
    set((s) => {
      let existingWs = s.workspaces[deviceId];
      if (!existingWs) {
        const defTarget = resolveDefaultExplorerTarget(
          dev,
          s.bookmarks,
          clientStorage.getExplorerShortcutOrder(deviceId),
        );
        existingWs = {
          ...emptyDeviceWorkspace(defTarget.path),
          explorerMode: defTarget.mode,
          explorerDirPath: defTarget.path,
          logRootPath: defTarget.mode === "logs" ? defTarget.path : dev.logRoot,
        };
      }
      const existingTermRaw = s.termWorkspaces[deviceId] || emptyTermWorkspace();
      const existingTerm =
        existingTermRaw.open && existingTermRaw.activeTabId
          ? {
              ...existingTermRaw,
              tabs: existingTermRaw.tabs.map((t) =>
                t.id === existingTermRaw.activeTabId && t.hasActivity
                  ? { ...t, hasActivity: false }
                  : t,
              ),
            }
          : existingTermRaw;
      let nextDockTabs = s.dockTabOrder;
      if (!fromBoot) {
        const dockEligible = s.devices.filter((d) => !isCompanionBoard(d, s.devices));
        const validSet = new Set(dockEligible.map((d) => d.id));
        const dockOwnerId = resolveDockHostId(deviceId, s.devices) ?? deviceId;
        const seed =
          s.dockTabOrder.length > 0
            ? s.dockTabOrder
            : computeDockDeviceIds(dockEligible, null, {
                legacyPinnedOrder: clientStorage.getDockPinnedOrder(),
                legacyRecentSlots: clientStorage.getDockRecentOrder(),
                recentMru: s.recentDeviceIds,
              });
        const computed = placeInStableDockTabs(
          seed,
          dockOwnerId,
          validSet,
          s.recentDeviceIds,
          DEFAULT_MAX_OPEN_TABS,
        );
        if (
          computed.length !== s.dockTabOrder.length ||
          computed.some((v, idx) => v !== s.dockTabOrder[idx])
        ) {
          clientStorage.setDockTabOrder(computed);
          nextDockTabs = computed;
        }
      }
      return {
        activeDeviceId: deviceId,
        dockTabOrder: nextDockTabs,
        fleetHubOpen: fromBoot ? s.fleetHubOpen : false,
        termPalette: { open: false },
        fileStudioTarget:
          s.fileStudioTarget && s.fileStudioTarget.deviceId !== deviceId
            ? null
            : s.fileStudioTarget,
        workspaces: { ...s.workspaces, [deviceId]: existingWs },
        termWorkspaces: { ...s.termWorkspaces, [deviceId]: existingTerm },
      };
    });

    if (dev.kind === "local" && !fromBoot) {
      get().recordRecentDevice(deviceId);
    }

    if (!isTauriRuntime()) return;

    try {
      const snap = await api.focusDevice(deviceId);
      set((s) => ({ runtimes: { ...s.runtimes, [deviceId]: snap } }));
      // If warm wake-up immediately became Active, record recent & sync current view in background
      if (snap.phase.phase === "active") {
        if (!fromBoot) {
          get().recordRecentDevice(deviceId);
        }
        const ws = get().workspaces[deviceId];
        void get().refreshLogTree(deviceId);
        if (ws) {
          const dirTarget =
            ws.explorerDirPath || ws.logRootPath || dev.logRoot || dev.defaultDir || "~";
          void get().browseExplorerDir(deviceId, dirTarget);
        }
      }
      // Rehydrate & resume streams for all visible active tabs on the newly focused device
      // (fixes silent dead streams after switching away and back, while keeping offline snapshots intact!)
      get().syncVisibleLogStreams();
      get().evictInactiveLogBuffers();
    } catch (err) {
      get().toast("切换设备提示", extractErrorMessage(err), "warn");
    }
  },

  retryDevice: async (deviceId) => {
    clearBootAutoDeviceId();
    if (!isTauriRuntime()) return;
    try {
      const snap = await api.retryDevice(deviceId);
      set((s) => ({ runtimes: { ...s.runtimes, [deviceId]: snap } }));
    } catch (err) {
      get().toast("重连失败", extractErrorMessage(err), "warn");
    }
  },

  disconnectDevice: async (deviceId) => {
    if (!isTauriRuntime()) return;
    const snap = await api.disconnectDevice(deviceId);
    set((s) => ({ runtimes: { ...s.runtimes, [deviceId]: snap } }));
    get().toast("已断开连接", "连接资源已释放，历史缓存仍可离线查看", "info");
  },

  createGroup: async (name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const created = await api.createGroup(trimmed);
      set((s) => ({
        groups: [
          ...s.groups.filter((g) => g.id !== "ungrouped"),
          created,
          ...s.groups.filter((g) => g.id === "ungrouped"),
        ],
      }));
      get().toast("已新建分组", trimmed, "ok");
    } catch (err) {
      get().toast("新建分组失败", extractErrorMessage(err), "warn");
    }
  },

  renameGroup: async (id, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const updated = await api.renameGroup(id, trimmed);
      set((s) => ({
        groups: s.groups.map((g) => (g.id === id ? updated : g)),
      }));
    } catch (err) {
      get().toast("重命名失败", extractErrorMessage(err), "warn");
    }
  },

  deleteGroup: async (id) => {
    try {
      const moved = await api.deleteGroup(id);
      const devices = await api.listDevices();
      set((s) => ({
        groups: s.groups.filter((g) => g.id !== id),
        devices,
        snippets: s.snippets.map((sn) =>
          sn.scopeType === "group" && sn.scopeId === id
            ? { ...sn, scopeType: "global", scopeId: null }
            : sn,
        ),
      }));
      get().toast("已删除分组", moved > 0 ? `${moved} 台设备已移至「未分组」` : undefined, "ok");
    } catch (err) {
      get().toast("删除分组失败", extractErrorMessage(err), "warn");
    }
  },

  createDevice: async (input) => {
    try {
      const created = await api.createDevice(input);
      set((s) => ({ devices: [...s.devices, created] }));
      get().toast("已添加设备", created.name, "ok");
      await get().selectDevice(created.id);
      return created;
    } catch (err) {
      get().toast("新建设备失败", extractErrorMessage(err), "warn");
      return null;
    }
  },

  updateDevice: async (id, input, reconnect = true) => {
    const prevDev = get().devices.find((d) => d.id === id);
    try {
      const updated = await api.updateDevice(id, input, reconnect);
      // Group moves and host detach/attach can cascade to companion boards in SQLite;
      // refresh the authoritative device list in those structural edits.
      const needsListRefresh =
        input.groupId !== undefined || input.hostDeviceId !== undefined;
      const freshDevices =
        needsListRefresh && isTauriRuntime() ? await api.listDevices() : null;

      const logRootChanged = Boolean(prevDev && prevDev.logRoot !== updated.logRoot);
      const defaultDirChanged = Boolean(prevDev && prevDev.defaultDir !== updated.defaultDir);
      let nextExplorerTarget: string | null = null;

      set((s) => {
        const nextDevices =
          freshDevices ?? s.devices.map((d) => (d.id === id ? updated : d));
        let nextTabs = s.dockTabOrder;
        // If detaching a companion board to standalone (`hostDeviceId: null`), ensure it enters the unified bar
        if (input.hostDeviceId === null && !nextTabs.includes(id)) {
          const validSet = new Set(
            nextDevices
              .filter((d) => !isCompanionBoard(d, nextDevices))
              .map((d) => d.id),
          );
          if (validSet.has(id)) {
            nextTabs = placeInStableDockTabs(
              nextTabs,
              id,
              validSet,
              s.recentDeviceIds,
              DEFAULT_MAX_OPEN_TABS,
            );
            clientStorage.setDockTabOrder(nextTabs);
          }
        }
        let nextWorkspaces = s.workspaces;
        const curWs = s.workspaces[id];
        if (curWs && (logRootChanged || defaultDirChanged)) {
          let nextExplorerDir = curWs.explorerDirPath;
          if (
            logRootChanged &&
            (curWs.explorerDirPath === prevDev?.logRoot || Boolean(curWs.explorerDirError))
          ) {
            nextExplorerDir = updated.logRoot;
          } else if (defaultDirChanged && curWs.explorerDirPath === prevDev?.defaultDir) {
            nextExplorerDir = updated.defaultDir;
          }
          if (nextExplorerDir !== curWs.explorerDirPath) {
            nextExplorerTarget = nextExplorerDir;
          }
          nextWorkspaces = {
            ...s.workspaces,
            [id]: {
              ...curWs,
              logRootPath: logRootChanged ? updated.logRoot : curWs.logRootPath,
              explorerDirPath: nextExplorerDir,
            },
          };
        }
        return {
          devices: nextDevices,
          dockTabOrder: nextTabs,
          workspaces: nextWorkspaces,
        };
      });

      if (isTauriRuntime() && get().runtimes[id]?.phase.phase === "active") {
        if (logRootChanged) {
          void get().refreshLogTree(id, updated.logRoot);
        }
        if (nextExplorerTarget) {
          void get().browseExplorerDir(id, nextExplorerTarget);
        }
      }
    } catch (err) {
      get().toast("更新设备失败", extractErrorMessage(err), "warn");
    }
  },

  deleteDevice: async (id) => {
    try {
      await api.deleteDevice(id);
      purgeDeviceClientStorage(id);
      const hadDependents = get().devices.some(
        (d) => d.hostDeviceId === id || d.jumpDeviceId === id,
      );
      const remaining =
        hadDependents && isTauriRuntime()
          ? await api.listDevices()
          : get()
              .devices.filter((d) => d.id !== id)
              .map((d) =>
                d.hostDeviceId === id || d.jumpDeviceId === id
                  ? {
                      ...d,
                      hostDeviceId: d.hostDeviceId === id ? null : d.hostDeviceId,
                      jumpDeviceId: d.jumpDeviceId === id ? null : d.jumpDeviceId,
                    }
                  : d,
              );
      const streamsToStop: string[] = [];
      const panesToClose: Array<{ sessionId: string | null; paneId: string }> = [];
      set((s) => {
        const nextRt = { ...s.runtimes };
        delete nextRt[id];

        const nextWorkspaces = { ...s.workspaces };
        delete nextWorkspaces[id];

        const nextTermWorkspaces = { ...s.termWorkspaces };
        const removedTermWs = nextTermWorkspaces[id];
        if (removedTermWs) {
          for (const tab of removedTermWs.tabs) {
            for (const leaf of collectLeaves(tab.root)) {
              panesToClose.push({ sessionId: leaf.sessionId, paneId: leaf.id });
            }
          }
          delete nextTermWorkspaces[id];
        }

        const nextStreams = { ...s.activeLogStreams };
        const nextStreamStates = { ...s.logStreamStates };
        for (const [key, stream] of Object.entries(nextStreams)) {
          if (stream.deviceId === id) {
            delete nextStreams[key];
            delete nextStreamStates[key];
            streamsToStop.push(key);
          }
        }

        const nextBuffers = { ...s.logBuffers };
        for (const key of Object.keys(nextBuffers)) {
          if (key.startsWith(`${id}|`) || key.startsWith(`${id}::`)) {
            delete nextBuffers[key];
          }
        }

        const nextViews = { ...s.logViews };
        for (const key of Object.keys(nextViews)) {
          if (key.startsWith(`${id}|`) || key.startsWith(`${id}::`)) {
            delete nextViews[key];
          }
        }

        const nextEditorTarget =
          s.editorTarget?.endpoint.kind === "device" && s.editorTarget.endpoint.deviceId === id
            ? null
            : s.editorTarget;

        return {
          devices: remaining,
          snippets: s.snippets.filter(
            (sn) => !(sn.scopeType === "device" && sn.scopeId === id),
          ),
          runtimes: nextRt,
          workspaces: nextWorkspaces,
          termWorkspaces: nextTermWorkspaces,
          activeLogStreams: nextStreams,
          logStreamStates: nextStreamStates,
          logBuffers: nextBuffers,
          logViews: nextViews,
          editorTarget: nextEditorTarget,
          fileStudioTarget:
            s.fileStudioTarget && s.fileStudioTarget.deviceId === id
              ? null
              : s.fileStudioTarget,
          recentDeviceIds: s.recentDeviceIds.filter((rid) => rid !== id),
          dockTabOrder: s.dockTabOrder.filter((tid) => tid !== id),
          activeDeviceId: s.activeDeviceId === id ? remaining[0]?.id ?? null : s.activeDeviceId,
        };
      });
      if (isTauriRuntime()) {
        for (const key of streamsToStop) {
          void api.stopLogStream(key).catch(() => {});
        }
        for (const item of panesToClose) {
          void api.closeTerminal(item.sessionId, item.paneId, true).catch(() => {});
        }
      }
      get().toast("已删除设备", undefined, "info");
    } catch (err) {
      get().toast("删除设备失败", extractErrorMessage(err), "warn");
    }
  },

  batchUpdateDevices: async (ids, input) => {
    if (ids.length === 0) return;
    try {
      const updatedList = await Promise.all(
        ids.map((id) => api.updateDevice(id, input, false)),
      );
      const byId = new Map(updatedList.map((d) => [d.id, d]));
      const movedHostIds = input.groupId !== undefined ? new Set(ids) : null;
      set((s) => ({
        devices: s.devices.map((d) => {
          const direct = byId.get(d.id);
          if (direct) return direct;
          if (movedHostIds && input.groupId && d.hostDeviceId && movedHostIds.has(d.hostDeviceId)) {
            return { ...d, groupId: input.groupId };
          }
          return d;
        }),
      }));
    } catch (err) {
      get().toast("批量更新失败", extractErrorMessage(err), "warn");
    }
  },

  reorderDevices: async (items) => {
    if (items.length === 0) return;
    // Optimistically update UI immediately for 0ms drag-and-drop responsiveness
    const map = new Map(items.map((x) => [x.id, x]));
    set((s) => ({
      devices: [...s.devices]
        .map((d) => {
          const patch = map.get(d.id);
          return patch ? { ...d, groupId: patch.groupId, sortOrder: patch.sortOrder } : d;
        })
        .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
    }));
    if (!isTauriRuntime()) return;
    try {
      const saved = await api.reorderDevices(items);
      set({ devices: saved });
    } catch (err) {
      get().toast("保存排序失败", extractErrorMessage(err), "warn");
    }
  },

  upsertRoute: async (input) => {
    try {
      const updated = await api.upsertRoute(input);
      set((s) => ({
        devices: s.devices.map((d) => (d.id === updated.id ? updated : d)),
      }));
      get().toast("已保存连接方式", `${input.name} (${input.host})`, "ok");
      return updated;
    } catch (err) {
      get().toast("保存连接方式失败", extractErrorMessage(err), "warn");
      return null;
    }
  },

  activateRoute: async (deviceId, routeId) => {
    clearBootAutoDeviceId();
    try {
      const updated = await api.activateRoute(deviceId, routeId);
      set((s) => ({
        devices: s.devices.map((d) => (d.id === deviceId ? updated : d)),
      }));
      get().toast("已切换连接方式", `${updated.name} -> ${updated.host}`, "ok");
    } catch (err) {
      get().toast("切换连接方式失败", extractErrorMessage(err), "warn");
    }
  },

  deleteRoute: async (deviceId, routeId) => {
    try {
      const updated = await api.deleteRoute(deviceId, routeId);
      set((s) => ({
        devices: s.devices.map((d) => (d.id === deviceId ? updated : d)),
      }));
      get().toast("已删除备用链路", undefined, "info");
    } catch (err) {
      get().toast("删除链路失败", extractErrorMessage(err), "warn");
    }
  },
});
