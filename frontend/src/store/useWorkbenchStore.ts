import { create } from "zustand";
import { clientStorage } from "../core/clientStorage";
import { pickInitialBootDeviceId } from "../core/deviceAccent";
import { api, extractErrorMessage, isTauriRuntime, subscribeCoreEvents } from "../core/ipc";
import { applyRenderMode } from "../core/renderMode";
import { dispatchTerminalData, dispatchTerminalExit } from "../core/terminalBus";
import { applyWindowAppearance } from "../core/themes";
import { AUTO_UPDATE_HEARTBEAT_TICK_MS } from "../core/updateHelpers";
import type { DeviceRuntimeSnapshot, LogChunkEvent } from "../core/types";
import { isCompanionBoard, resolveDockHostId } from "../features/chrome/boardTopology";
import { createDeviceSlice } from "./slices/deviceSlice";
import { createLogSlice } from "./slices/logSlice";
import { createTerminalSlice } from "./slices/terminalSlice";
import { createTransferSlice } from "./slices/transferSlice";
import { createUiSlice } from "./slices/uiSlice";
import {
  DEFAULT_PREFS,
  getBootAutoDeviceId,
  setBootAutoDeviceId,
  type WorkbenchState,
} from "./types";

export {
  makeLogKey,
  type DayWorkspace,
  type DeviceModalState,
  type DeviceTermWorkspace,
  type DeviceWorkspace,
  type DragPayload,
  type EditorTarget,
  type LogBuffer,
  type LogPaneState,
  type LogTabMeta,
  type LogTabViewState,
  type TermTab,
  type ToastItem,
  type WorkbenchLayout,
  type WorkbenchState,
} from "./types";

export const useWorkbenchStore = create<WorkbenchState>()((...a) => {
  const [set, get] = a;
  return {
    ...createDeviceSlice(...a),
    ...createLogSlice(...a),
    ...createTerminalSlice(...a),
    ...createTransferSlice(...a),
    ...createUiSlice(...a),

    init: async () => {
      const tauri = isTauriRuntime();
      if (!tauri) {
        applyWindowAppearance(DEFAULT_PREFS, get().monoFont, get().logFontWeight);
        set({ booted: true, tauriMode: false });
        return () => {};
      }

      // Coalesce high-frequency LogChunkEvent bursts per streamId within ~50ms
      // so roaring ROS/edge logs never thrash React or repeatedly clone large line arrays.
      const pendingChunks = new Map<string, LogChunkEvent>();
      const CHUNK_COALESCE_MS = 50;
      let chunkFlushTimer: number | null = null;
      let bootUpdateTimer: number | null = null;
      let lastChunkFlushAt = 0;
      const flushPendingChunks = () => {
        chunkFlushTimer = null;
        if (pendingChunks.size === 0) return;
        const batch = Array.from(pendingChunks.values());
        pendingChunks.clear();
        lastChunkFlushAt = performance.now();
        get().handleLogChunkBatch(batch);
      };

      const unlisten = await subscribeCoreEvents({
        onRuntime: (snap) => {
          const prev = get().runtimes[snap.deviceId];
          set((s) => ({
            runtimes: { ...s.runtimes, [snap.deviceId]: snap },
          }));
          if (snap.phase.phase === "active" && prev?.phase.phase !== "active") {
            // Record into "最近" once a real connection succeeds (skip silent initial boot focus)
            if (snap.deviceId !== getBootAutoDeviceId()) {
              get().recordRecentDevice(snap.deviceId);
            }
            // When active device connects/reconnects, sync its log tree & flat explorer cleanly
            if (get().activeDeviceId === snap.deviceId) {
              const ws = get().workspaces[snap.deviceId];
              const dev = get().devices.find((d) => d.id === snap.deviceId);
              const hasStream = Object.values(get().activeLogStreams).some(
                (st) => st.deviceId === snap.deviceId,
              );
              if (!ws?.logTreeLoading) {
                void get().refreshLogTree(snap.deviceId);
              }
              if (
                ws &&
                !ws.explorerDirLoading &&
                (ws.explorerEntries.length === 0 || (snap.catchingUp && !hasStream))
              ) {
                const dirTarget =
                  ws.explorerDirPath || ws.logRootPath || dev?.logRoot || dev?.defaultDir || "~";
                void get().browseExplorerDir(snap.deviceId, dirTarget);
              }
            }
            // Restore/resume visible log streams for BOTH primary active device and secondary split-compare devices
            get().syncVisibleLogStreams();
          }
          // Refresh warm pool stats only when a device changes lifecycle phase (skip RTT-only ticks)
          if (prev?.phase.phase !== snap.phase.phase) {
            void api
              .poolStats()
              .then((poolStats) => set({ poolStats }))
              .catch(() => {});
          }
        },
        onLogChunk: (chunk) => {
          const existing = pendingChunks.get(chunk.streamId);
          if (!existing || chunk.reset || chunk.connEpoch > existing.connEpoch) {
            pendingChunks.set(chunk.streamId, { ...chunk, lines: [...chunk.lines] });
          } else if (chunk.connEpoch === existing.connEpoch) {
            existing.lines.push(...chunk.lines);
            existing.byteOffset = chunk.byteOffset;
            existing.totalBytes = chunk.totalBytes;
            existing.backfilled = existing.backfilled || chunk.backfilled;
          }
          if (chunkFlushTimer === null) {
            const elapsed = performance.now() - lastChunkFlushAt;
            if (elapsed >= CHUNK_COALESCE_MS) {
              // Leading-edge immediate flush after idle gap -> 0ms extra UI latency
              flushPendingChunks();
            } else {
              chunkFlushTimer = window.setTimeout(
                flushPendingChunks,
                Math.max(8, Math.ceil(CHUNK_COALESCE_MS - elapsed)),
              );
            }
          }
        },
        onLogStreamStatus: (status) => {
          get().handleLogStreamStatus(status);
        },
        onTerminalData: (ev) => {
          dispatchTerminalData(ev.sessionId, ev.dataB64, ev.seq);
        },
        onTerminalExit: (ev) => {
          dispatchTerminalExit(ev.sessionId, ev.reason, Boolean(ev.recoverable));
        },
        onTransfer: (job) => {
          get().upsertTransferJob(job);
        },
        onMqttActiveDevices: (deviceIds) => {
          set({ mqttActiveDeviceIds: deviceIds });
        },
        onBrowserTunnelsChanged: (count) => {
          set({ browserTunnelCount: count });
        },
        onUpdateProgress: (ev) => {
          get().handleUpdateProgress(ev);
        },
      });

      try {
        const boot = await api.bootstrap();
        const rtMap: Record<string, DeviceRuntimeSnapshot> = {};
        for (const r of boot.runtimes) rtMap[r.deviceId] = r;

        applyRenderMode(boot.softwareRenderer);
        applyWindowAppearance(boot.preferences, get().monoFont, get().logFontWeight);

        const dockEligible = boot.devices.filter((d) => !isCompanionBoard(d, boot.devices));
        const lastActiveId = clientStorage.getLastActiveDeviceId();
        const firstDevId = pickInitialBootDeviceId(boot.devices, {
          dockEligible,
          lastActiveDeviceId: lastActiveId,
          lastActiveHostId: resolveDockHostId(lastActiveId, boot.devices),
          dockTabOrder: get().dockTabOrder,
          legacyPinnedOrder: clientStorage.getDockPinnedOrder(),
          legacyRecentSlots: clientStorage.getDockRecentOrder(),
          recentMru: get().recentDeviceIds,
        });
        const firstDev = firstDevId
          ? boot.devices.find((d) => d.id === firstDevId) || null
          : null;
        set({
          booted: true,
          tauriMode: true,
          appVersion: boot.appVersion,
          gitCommit: boot.gitCommit || "dev",
          platform: boot.platform,
          arch: boot.arch || "",
          packageFormat: boot.packageFormat || "",
          updaterConfigured: Boolean(boot.updaterConfigured),
          dataDir: boot.dataDir || "",
          logDir: boot.logDir || "",
          renderMode: boot.renderMode || "",
          groups: boot.groups,
          devices: boot.devices,
          bookmarks: boot.bookmarks,
          webShortcuts: boot.webShortcuts ?? [],
          snippets: boot.snippets,
          highlightRules: boot.highlightRules,
          boardPresets: boot.boardPresets ?? [],
          prefs: boot.preferences,
          transfers: boot.transfers,
          runtimes: rtMap,
          poolStats: boot.poolStats,
          layout: {
            ...get().layout,
            dockPos: boot.preferences.termDefaultDock === "right" ? "right" : "bottom",
          },
        });

        if (boot.legacyImport && !boot.legacyImport.skipped && boot.legacyImport.importedDevices > 0) {
          get().toast("已自动迁移旧版设备", boot.legacyImport.message, "ok");
        }

        // One-time silent migration of legacy localStorage web shortcuts into SQLite
        const legacyWebShortcuts = clientStorage.getWebShortcuts();
        if (legacyWebShortcuts.length > 0) {
          void (async () => {
            try {
              const existing = get().webShortcuts;
              for (const sc of legacyWebShortcuts) {
                const dup = existing.some(
                  (e) =>
                    e.deviceId === null &&
                    e.scheme === sc.scheme &&
                    e.host === sc.host &&
                    e.port === sc.port &&
                    e.path === sc.path,
                );
                if (!dup && sc.port >= 1 && sc.port <= 65535) {
                  await get().upsertWebShortcut({
                    deviceId: null,
                    label: sc.label || `${sc.host}:${sc.port}`,
                    scheme: sc.scheme,
                    host: sc.host,
                    port: sc.port,
                    path: sc.path,
                  });
                }
              }
              clientStorage.setWebShortcuts([]);
            } catch {
              // Keep legacy entries if migration fails so nothing is lost
            }
          })();
        }

        // Non-intrusive startup update check (scheduled before device focus so a slow/failing
        // initial SSH focus can never starve the startup update check)
        if (boot.preferences.updateAutoCheck !== false) {
          bootUpdateTimer = window.setTimeout(() => {
            bootUpdateTimer = null;
            void get().maybeAutoCheckForUpdates("poll");
          }, 4000);
        }

        if (firstDev) {
          setBootAutoDeviceId(firstDev.id);
          await get().selectDevice(firstDev.id, { fromBoot: true });
        }
      } catch (err) {
        applyWindowAppearance(DEFAULT_PREFS, get().monoFont, get().logFontWeight);
        set({ booted: true });
        get().toast("初始化失败", extractErrorMessage(err), "warn");
      }

      // Periodic lightweight sweeper: frees stale/offline/yesterday background log buffers & streams
      const sweepTimer = window.setInterval(() => {
        get().evictInactiveLogBuffers();
      }, 120_000);

      // Lightweight wall-clock heartbeat: checks elapsed real time so sleep/App Nap cannot drift checks
      const periodicUpdateTimer = window.setInterval(() => {
        void get().maybeAutoCheckForUpdates("poll");
      }, AUTO_UPDATE_HEARTBEAT_TICK_MS);

      return () => {
        window.clearInterval(sweepTimer);
        window.clearInterval(periodicUpdateTimer);
        if (bootUpdateTimer !== null) {
          window.clearTimeout(bootUpdateTimer);
          bootUpdateTimer = null;
        }
        if (chunkFlushTimer !== null) {
          window.clearTimeout(chunkFlushTimer);
          chunkFlushTimer = null;
        }
        pendingChunks.clear();
        unlisten();
      };
    },
  };
});
