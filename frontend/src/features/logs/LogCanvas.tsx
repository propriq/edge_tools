import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  Columns2,
  Database,
  Link2,
  Plus,
  Rows2,
  X,
} from "lucide-react";
import { filterPreviewableLogDates } from "../../core/fileKind";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { startLogPointerDrag } from "../../core/logDrag";
import type { ParsedLogTimestamp } from "../../core/logTimestamp";
import { describeRuntime } from "../../core/runtimeHelpers";
import {
  type LogTabMeta,
  makeLogKey,
  useWorkbenchStore,
} from "../../store/useWorkbenchStore";
import { DeviceSelect } from "../devices/DeviceSelect";
import { CollapsedLogPicker } from "./CollapsedLogPicker";
import { LogPane, type LogTimestampSyncSignal } from "./LogPane";

interface TabContextMenuState {
  paneIdx: number;
  tab: LogTabMeta;
  x: number;
  y: number;
}

function defaultLegacyDbHint(platform: string): string {
  if (platform === "windows") {
    return "%APPDATA%\\com.qht.edge-tools\\edge_tools.db";
  }
  if (platform === "linux") {
    return "~/.local/share/com.qht.edge-tools/edge_tools.db";
  }
  return "~/Library/Application Support/com.qht.edge-tools/edge_tools.db";
}

const LogTabStatusDot = memo(function LogTabStatusDot({
  deviceId,
  isOtherDev,
}: {
  deviceId: string;
  isOtherDev: boolean;
}) {
  const dot = useWorkbenchStore((s) =>
    describeRuntime(
      s.devices.find((d) => d.id === deviceId),
      s.runtimes[deviceId],
    ).dotClass,
  );
  const isAbnormal = dot === "err" || dot === "connecting" || dot === "warn";
  if (!isOtherDev && !isAbnormal) return null;
  return <span className={`dot ${dot}`} style={{ width: 5.5, height: 5.5 }} />;
});

export function LogCanvas() {
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const devices = useWorkbenchStore((s) => s.devices);
  const ws = useWorkbenchStore((s) =>
    s.activeDeviceId ? s.workspaces[s.activeDeviceId] : undefined,
  );
  // Subscribe only to a primitive offline bitmask for visible panes (never whole `s.runtimes`!)
  // so terminal open/close leases and RTT ticks never re-render LogCanvas or LogPane.
  const paneOfflineKey = useWorkbenchStore((s) => {
    const devId = s.activeDeviceId;
    if (!devId) return "";
    const curWs = s.workspaces[devId];
    const curDay = curWs?.days[curWs.activeDate];
    if (!curDay) return "";
    return curDay.panes
      .map((p) => {
        const activeTab = p.tabs.find((t) => t.key === p.activeKey) || p.tabs[0];
        const targetId = activeTab?.deviceId || devId;
        const dev = s.devices.find((d) => d.id === targetId);
        return describeRuntime(dev, s.runtimes[targetId]).isDisconnected ? "1" : "0";
      })
      .join(":");
  });
  const explorerOpen = useWorkbenchStore((s) => s.explorerOpen);
  const platform = useWorkbenchStore((s) => s.platform);
  const dataDir = useWorkbenchStore((s) => s.dataDir);
  const splitRatio = useWorkbenchStore((s) => s.layout.splitRatio);
  const splitDir = useWorkbenchStore((s) => s.layout.splitDir || "horizontal");
  const dragPayload = useWorkbenchStore((s) => s.dragPayload);

  const activateLogTab = useWorkbenchStore((s) => s.activateLogTab);
  const closeLogTab = useWorkbenchStore((s) => s.closeLogTab);
  const closeOtherLogTabs = useWorkbenchStore((s) => s.closeOtherLogTabs);
  const reorderLogTabs = useWorkbenchStore((s) => s.reorderLogTabs);
  const closeSplitPane = useWorkbenchStore((s) => s.closeSplitPane);
  const setFocusLogPane = useWorkbenchStore((s) => s.setFocusLogPane);
  const openLogTab = useWorkbenchStore((s) => s.openLogTab);
  const refreshLogTree = useWorkbenchStore((s) => s.refreshLogTree);
  const jumpToLatestLogDate = useWorkbenchStore((s) => s.jumpToLatestLogDate);
  const setLayout = useWorkbenchStore((s) => s.setLayout);
  const setDragPayload = useWorkbenchStore((s) => s.setDragPayload);
  const setDeviceModal = useWorkbenchStore((s) => s.setDeviceModal);
  const reloadInventory = useWorkbenchStore((s) => s.reloadInventory);
  const toast = useWorkbenchStore((s) => s.toast);

  const [compareLoading, setCompareLoading] = useState(false);
  const [timeSyncEnabled, setTimeSyncEnabled] = useState(true);
  const [syncSignal, setSyncSignal] = useState<LogTimestampSyncSignal | null>(null);
  const [tabCtxMenu, setTabCtxMenu] = useState<TabContextMenuState | null>(null);
  const [dragTabState, setDragTabState] = useState<{
    paneIdx: number;
    fromKey: string;
    overKey: string | null;
  } | null>(null);

  const panesRef = useRef<HTMLDivElement>(null);
  const suppressTabClickRef = useRef(false);
  const syncSeqRef = useRef(0);

  const handleEmitTimeSync = useCallback((fromPaneIdx: number, ts: ParsedLogTimestamp) => {
    syncSeqRef.current += 1;
    setSyncSignal({ id: syncSeqRef.current, fromPaneIdx, ts });
  }, []);

  useEffect(() => {
    setSyncSignal(null);
  }, [activeDeviceId]);

  // Dismiss tab right-click menu on outside click or Escape
  useEffect(() => {
    if (!tabCtxMenu) return undefined;
    const onDown = () => setTabCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTabCtxMenu(null);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [tabCtxMenu]);

  const handleImportLegacyDb = async () => {
    if (!isTauriRuntime()) return;
    try {
      const picked = await openDialog({
        title: "选择旧版 edge_tools.db 数据库文件",
        defaultPath: dataDir || undefined,
        multiple: false,
        filters: [{ name: "SQLite 数据库", extensions: ["db", "sqlite"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const report = await api.importLegacyDbFile(picked);
      await reloadInventory();
      toast("旧版数据迁移完成", report.message, "ok");
    } catch (err) {
      toast("旧版迁移失败", extractErrorMessage(err), "warn");
    }
  };

  const device = devices.find((d) => d.id === activeDeviceId);

  // Strictly filter out binary blobs (.zip / .bag / etc.) from date groups
  const previewableDates = useMemo(
    () => filterPreviewableLogDates(ws?.logTree?.dates ?? []),
    [ws?.logTree?.dates],
  );

  if (!device) {
    return (
      <div className="panes">
        <div className="empty-stage">
          <h3>欢迎使用 Edge Tools</h3>
          <p>纯 Rust 原生多路复用核心，支持多跳跳板机、按天隔离日志、分屏终端、双窗格文件工作台与内置 MQTT 调试台。</p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
            <button
              className="btn primary"
              onClick={() => setDeviceModal({ open: true })}
            >
              <Plus className="ic sm" /> 添加第一台设备
            </button>
            <button
              className="btn"
              onClick={() => void handleImportLegacyDb()}
              title="从旧版 edge_tools.db 一键导入设备、密码与跳板机配置"
            >
              <Database className="ic sm" /> 导入旧版数据库…
            </button>
          </div>
          <div className="empty-db-hint">
            <span>旧版数据库默认位于：</span>
            <code>{defaultLegacyDbHint(platform)}</code>
          </div>
        </div>
      </div>
    );
  }

  const todayDate = previewableDates[0]?.date || "";
  const activeDate = ws?.activeDate || todayDate;

  const day = ws?.days[activeDate] || {
    panes: [{ id: "empty", tabs: [], activeKey: null }],
    focusPaneIdx: 0,
  };
  const isSplit = day.panes.length > 1;

  // Show compact log picker ONLY when left FileExplorer sidebar is collapsed
  const showCollapsedPicker =
    !explorerOpen && (previewableDates.length > 0 || (day.panes[0]?.tabs.length ?? 0) > 0);

  const handleSplitDividerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const container = panesRef.current;
    if (!container) return;
    const isVert = splitDir === "vertical";
    document.body.classList.add("resizing", isVert ? "row" : "col");
    const onMove = (ev: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      const span = Math.max(1, isVert ? rect.height : rect.width);
      const minPx = isVert ? 140 : 220;
      const minRatio = Math.min(0.42, Math.max(0.18, minPx / span));
      const maxRatio = 1 - minRatio;
      const pos = isVert ? ev.clientY - rect.top : ev.clientX - rect.left;
      const ratio = pos / span;
      setLayout({ splitRatio: Math.max(minRatio, Math.min(maxRatio, ratio)) });
    };
    const onUp = () => {
      document.body.classList.remove("resizing", "row", "col");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const handlePickCompareDevice = async (targetDevId: string) => {
    if (!targetDevId || compareLoading) return;
    setCompareLoading(true);
    try {
      let targetDates = filterPreviewableLogDates(
        useWorkbenchStore.getState().workspaces[targetDevId]?.logTree?.dates ?? [],
      );
      if (targetDates.length === 0) {
        await refreshLogTree(targetDevId);
        targetDates = filterPreviewableLogDates(
          useWorkbenchStore.getState().workspaces[targetDevId]?.logTree?.dates ?? [],
        );
      }
      const firstGroup = targetDates[0];
      const firstFile = firstGroup?.files[0];
      const targetDev = devices.find((d) => d.id === targetDevId);
      if (!firstGroup || !firstFile) {
        toast(
          "暂无可对比的日志",
          `${targetDev?.name || "目标设备"} 默认日志目录下未发现可预览文本日志`,
          "info",
        );
        return;
      }
      await openLogTab(
        {
          key: makeLogKey(targetDevId, firstGroup.date, firstFile.path),
          deviceId: targetDevId,
          date: firstGroup.date,
          name: firstFile.name,
          path: firstFile.path,
          isGz: firstFile.isGz,
        },
        { splitCompare: true, ownerDeviceId: device.id },
      );
    } finally {
      setCompareLoading(false);
    }
  };

  const showSplitZone = !isSplit && dragPayload?.kind === "log";

  const ctxPaneTabs =
    tabCtxMenu ? day.panes[tabCtxMenu.paneIdx]?.tabs ?? [] : [];

  return (
    <div
      ref={panesRef}
      className={`panes ${isSplit ? `is-split ${splitDir === "vertical" ? "is-col" : "is-row"}` : ""}`}
      style={{ ["--split" as string]: `${(splitRatio * 100).toFixed(2)}%` }}
    >
      {day.panes.map((pane, paneIdx) => {
        const activeTab =
          pane.tabs.find((t) => t.key === pane.activeKey) || pane.tabs[0] || null;
        const paneOffline = paneOfflineKey.split(":")[paneIdx] === "1";

        const showTabBar =
          pane.tabs.length > 0 ||
          (paneIdx === 0 && showCollapsedPicker) ||
          isSplit;

        return (
          <Fragment key={pane.id}>
            {paneIdx === 1 && (
              <div
                className={splitDir === "vertical" ? "h-resize strong" : "v-resize strong"}
                title={
                  splitDir === "vertical"
                    ? "拖动调节上下分屏高度，双击重置 50/50"
                    : "拖动调节左右分屏宽度，双击重置 50/50"
                }
                onPointerDown={handleSplitDividerDown}
                onDoubleClick={() => setLayout({ splitRatio: 0.5 })}
              />
            )}
            <div
              data-drop-log-pane={paneIdx}
              className={`pane ${paneIdx === 0 ? "is-pane-left" : "is-pane-right"} ${
                paneIdx === 1 ? "is-split-enter" : ""
              } ${
                isSplit && day.focusPaneIdx === paneIdx ? "is-focus" : ""
              } ${paneOffline ? "is-offline" : ""}`}
              onMouseDown={() => setFocusLogPane(device.id, paneIdx)}
            >
              {showTabBar && (
                <div
                  data-log-pane-tabs={paneIdx}
                  className="tabs"
                  onWheel={(e) => {
                    const el = e.currentTarget;
                    if (el.scrollWidth <= el.clientWidth) return;
                    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                      el.scrollLeft += e.deltaY;
                    }
                  }}
                >
                  {/* Collapsed-sidebar quick log picker (auto-follows latest date; hidden when FileExplorer is open) */}
                  {paneIdx === 0 && showCollapsedPicker && (
                    <>
                      <CollapsedLogPicker
                        deviceId={device.id}
                        activeDate={activeDate}
                        previewableDates={previewableDates}
                        activeTabKey={activeTab?.key ?? null}
                        openTabKeys={new Set(pane.tabs.map((t) => t.key))}
                        loading={Boolean(ws?.logTreeLoading)}
                        logRootPath={ws?.logRootPath || device.logRoot}
                        onOpenLog={(meta, splitCompare) =>
                          void openLogTab(
                            meta,
                            splitCompare
                              ? { splitCompare: true, ownerDeviceId: device.id }
                              : { ownerDeviceId: device.id },
                          )
                        }
                        onJumpLatest={() => void jumpToLatestLogDate(device.id)}
                        onRefresh={() => void refreshLogTree(device.id)}
                        onEditLogRoot={() => setDeviceModal({ open: true, editId: device.id })}
                      />

                      {pane.tabs.length > 0 && <span className="tab-sep" aria-hidden="true" />}
                    </>
                  )}

                  {pane.tabs.map((tab) => {
                    const isActive = tab.key === activeTab?.key;
                    const tabDev = devices.find((d) => d.id === tab.deviceId);
                    const isOtherDev = tab.deviceId !== device.id;
                    const isDraggingThis =
                      dragTabState?.paneIdx === paneIdx && dragTabState.fromKey === tab.key;
                    const isDragOver =
                      dragTabState?.paneIdx === paneIdx &&
                      dragTabState.overKey === tab.key &&
                      dragTabState.fromKey !== tab.key;

                    return (
                      <div
                        key={tab.key}
                        data-log-tab-key={tab.key}
                        className={`tab ${isActive ? "is-active" : ""} ${
                          tab.isGz ? "is-gz" : ""
                        } ${isDraggingThis ? "is-dragging" : ""} ${
                          isDragOver ? "is-drag-over" : ""
                        }`}
                        title={`${tab.name}${isOtherDev && tabDev ? ` · ${tabDev.name}` : ""}${
                          tab.date !== activeDate ? ` · ${tab.date}` : ""
                        }\n点击切换 · 拖动排序或拖到右侧分屏对比 · 中键或右键关闭`}
                        onPointerDown={(e) => {
                          if ((e.target as HTMLElement).closest(".tab-x")) return;
                          startLogPointerDrag({
                            event: e,
                            tab,
                            sourcePaneIdx: paneIdx,
                            canReorderInPane: pane.tabs.length > 1,
                            onClickSuppressed: () => {
                              suppressTabClickRef.current = true;
                            },
                            onDragActivate: () => {
                              setDragTabState({ paneIdx, fromKey: tab.key, overKey: null });
                              setDragPayload({ kind: "log", tab });
                            },
                            onHoverTabChange: (overKey) => {
                              setDragTabState((prev) =>
                                prev && prev.fromKey === tab.key
                                  ? { ...prev, overKey }
                                  : prev,
                              );
                            },
                            onDragEnd: () => {
                              setDragTabState(null);
                              setDragPayload(null);
                              window.setTimeout(() => {
                                suppressTabClickRef.current = false;
                              }, 40);
                            },
                            onDrop: (res) => {
                              if (res.kind === "tab-reorder" && res.targetTabKey) {
                                const keys = pane.tabs.map((t) => t.key);
                                const fromIdx = keys.indexOf(tab.key);
                                const toIdx = keys.indexOf(res.targetTabKey);
                                if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
                                  keys.splice(fromIdx, 1);
                                  keys.splice(toIdx, 0, tab.key);
                                  reorderLogTabs(device.id, paneIdx, keys);
                                }
                              } else if (res.kind === "split-zone") {
                                if (res.splitDir) setLayout({ splitDir: res.splitDir });
                                void openLogTab(tab, {
                                  splitCompare: true,
                                  ownerDeviceId: device.id,
                                  moveFromPaneIdx: paneIdx,
                                });
                              } else if (res.kind === "pane" && res.paneIdx !== undefined) {
                                void openLogTab(tab, {
                                  targetPaneIdx: res.paneIdx,
                                  ownerDeviceId: device.id,
                                  moveFromPaneIdx: paneIdx,
                                });
                              }
                            },
                          });
                        }}
                        onClick={() => {
                          if (suppressTabClickRef.current) return;
                          activateLogTab(device.id, paneIdx, tab.key);
                        }}
                        onAuxClick={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            closeLogTab(device.id, paneIdx, tab.key);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          const menuW = 176;
                          const menuH = 112;
                          const x = Math.min(e.clientX, window.innerWidth - menuW - 8);
                          const y = Math.min(e.clientY, window.innerHeight - menuH - 8);
                          setTabCtxMenu({
                            paneIdx,
                            tab,
                            x: Math.max(8, x),
                            y: Math.max(8, y),
                          });
                        }}
                      >
                        <LogTabStatusDot deviceId={tab.deviceId} isOtherDev={isOtherDev} />
                        {isOtherDev && (
                          <span className="tab-dev">{tabDev?.name || tab.deviceId}</span>
                        )}
                        <span className="tab-name">{tab.name}</span>
                        {tab.date !== activeDate && (
                          <span className="tab-date">{tab.date.slice(5)}</span>
                        )}
                        <button
                          type="button"
                          className="tab-x"
                          title="关闭日志标签"
                          onClick={(e) => {
                            e.stopPropagation();
                            closeLogTab(device.id, paneIdx, tab.key);
                          }}
                        >
                          <X className="ic xs" />
                        </button>
                      </div>
                    );
                  })}

                  <div className="tabs-tail">
                    {paneIdx === 0 && !isSplit && activeTab && (
                      <>
                        <button
                          type="button"
                          className="icon-btn sm"
                          title="左右分屏对比（支持对比本机其他日志或切换其他设备）"
                          onClick={() => {
                            setLayout({ splitDir: "horizontal" });
                            void openLogTab(activeTab, {
                              splitCompare: true,
                              ownerDeviceId: device.id,
                            });
                          }}
                        >
                          <Columns2 className="ic xs" />
                        </button>
                        <button
                          type="button"
                          className="icon-btn sm"
                          title="上下分屏对比"
                          onClick={() => {
                            setLayout({ splitDir: "vertical" });
                            void openLogTab(activeTab, {
                              splitCompare: true,
                              ownerDeviceId: device.id,
                            });
                          }}
                        >
                          <Rows2 className="ic xs" />
                        </button>
                      </>
                    )}
                    {paneIdx === 1 && (
                      <>
                        <button
                          type="button"
                          className={`icon-btn sm ${timeSyncEnabled ? "is-on" : ""}`}
                          title={
                            timeSyncEnabled
                              ? "时间戳联动对齐已开启（点击任意日志行，另一侧自动定位到最接近的时间戳）· 点击关闭"
                              : "时间戳联动对齐已关闭 · 点击开启"
                          }
                          aria-pressed={timeSyncEnabled}
                          onClick={() => setTimeSyncEnabled((v) => !v)}
                        >
                          <Link2 className="ic xs" />
                        </button>
                        <button
                          type="button"
                          className="icon-btn sm"
                          title={
                            splitDir === "vertical"
                              ? "切换为左右分屏"
                              : "切换为上下分屏"
                          }
                          onClick={() =>
                            setLayout({
                              splitDir: splitDir === "vertical" ? "horizontal" : "vertical",
                            })
                          }
                        >
                          {splitDir === "vertical" ? (
                            <Columns2 className="ic xs" />
                          ) : (
                            <Rows2 className="ic xs" />
                          )}
                        </button>
                        {devices.length > 1 && (
                          <div className="tab-cmp-dev" title="切换对比窗格的设备来源">
                            <DeviceSelect
                              value={activeTab?.deviceId || device.id}
                              devices={devices}
                              compact
                              align="right"
                              disabled={compareLoading}
                              placeholder="选择对比设备…"
                              onChange={(devId) => void handlePickCompareDevice(devId)}
                            />
                          </div>
                        )}
                        <button
                          type="button"
                          className="icon-btn sm"
                          title="关闭对比窗格"
                          onClick={() => closeSplitPane(device.id)}
                        >
                          <X className="ic xs" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}

              <LogPane
                ownerDeviceId={device.id}
                paneIdx={paneIdx}
                isFocused={!isSplit || day.focusPaneIdx === paneIdx}
                tab={activeTab}
                isSplit={isSplit}
                timeSyncEnabled={timeSyncEnabled}
                incomingSync={syncSignal}
                onEmitTimeSync={handleEmitTimeSync}
              />
            </div>
          </Fragment>
        );
      })}

      {showSplitZone && (
        <>
          <div
            data-drop-log-split="right"
            className="split-zone is-right"
            style={{ display: "flex" }}
          >
            <div>
              <Columns2 className="ic lg" />
              <b>左右分屏对比</b>
              <span>放到右侧并排查看</span>
            </div>
          </div>
          <div
            data-drop-log-split="bottom"
            className="split-zone is-bottom"
            style={{ display: "flex" }}
          >
            <div>
              <Rows2 className="ic lg" />
              <b>上下分屏对比</b>
              <span>放到下方上下查看</span>
            </div>
          </div>
        </>
      )}

      {tabCtxMenu && (
        <div
          className="tab-ctx-menu"
          style={{ left: tabCtxMenu.x, top: tabCtxMenu.y }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {!isSplit && (
            <>
              <button
                type="button"
                className="pop-item"
                onClick={() => {
                  const t = tabCtxMenu.tab;
                  setTabCtxMenu(null);
                  setLayout({ splitDir: "horizontal" });
                  void openLogTab(t, { splitCompare: true, ownerDeviceId: device.id });
                }}
              >
                <Columns2 className="ic xs" />
                <span>向右分屏对比</span>
              </button>
              <button
                type="button"
                className="pop-item"
                onClick={() => {
                  const t = tabCtxMenu.tab;
                  setTabCtxMenu(null);
                  setLayout({ splitDir: "vertical" });
                  void openLogTab(t, { splitCompare: true, ownerDeviceId: device.id });
                }}
              >
                <Rows2 className="ic xs" />
                <span>向下分屏对比</span>
              </button>
            </>
          )}
          <button
            type="button"
            className="pop-item"
            onClick={() => {
              const { paneIdx, tab } = tabCtxMenu;
              setTabCtxMenu(null);
              closeLogTab(device.id, paneIdx, tab.key);
            }}
          >
            <X className="ic xs" />
            <span>关闭此标签</span>
          </button>
          {ctxPaneTabs.length > 1 && (
            <button
              type="button"
              className="pop-item"
              onClick={() => {
                const { paneIdx, tab } = tabCtxMenu;
                setTabCtxMenu(null);
                closeOtherLogTabs(device.id, paneIdx, tab.key);
              }}
            >
              <X className="ic xs" />
              <span>关闭其他标签</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
