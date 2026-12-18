import { memo, useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  ArrowUpDown,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Pencil,
  RefreshCw,
  Search,
  WifiOff,
  X,
} from "lucide-react";
import { FileTypeIcon } from "../../core/FileTypeIcon";
import { writeClipboardText } from "../../core/clipboard";
import { clientStorage } from "../../core/clientStorage";
import {
  basenameOfPath,
  buildExplorerShortcuts,
  buildPathCrumbs,
  extractDateFromPath,
  filterPreviewableLogDates,
  isFileRecentlyActive,
  isLogLikeTextFile,
  isPreviewableGzFile,
  isTextPreviewable,
  normalizePath,
  parentOfPath,
  parseDateDirName,
  sortExplorerEntries,
  type ExplorerSortMode,
} from "../../core/fileKind";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { startLogPointerDrag } from "../../core/logDrag";
import { Popover } from "../../core/Popover";
import { describeRuntime, formatBytes } from "../../core/runtimeHelpers";
import type { FileEntry } from "../../core/types";
import { todayIso } from "../../store/types";
import { makeLogKey, useWorkbenchStore } from "../../store/useWorkbenchStore";
import { usePreviewStore } from "../preview/usePreviewStore";
import { ExplorerContextMenu, type ExplorerContextMenuState } from "./ExplorerContextMenu";
import { ExplorerShortcutMenu } from "./ExplorerShortcutMenu";

export const FileExplorer = memo(function FileExplorer() {
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const device = useWorkbenchStore((s) =>
    s.activeDeviceId ? s.devices.find((d) => d.id === s.activeDeviceId) : undefined,
  );
  const rt = useWorkbenchStore((s) =>
    s.activeDeviceId ? s.runtimes[s.activeDeviceId] : undefined,
  );
  const ws = useWorkbenchStore((s) =>
    s.activeDeviceId ? s.workspaces[s.activeDeviceId] : undefined,
  );
  const bookmarks = useWorkbenchStore((s) => s.bookmarks);

  const setFleetHubOpen = useWorkbenchStore((s) => s.setFleetHubOpen);
  const refreshLogTree = useWorkbenchStore((s) => s.refreshLogTree);
  const setExplorerMode = useWorkbenchStore((s) => s.setExplorerMode);
  const browseExplorerDir = useWorkbenchStore((s) => s.browseExplorerDir);
  const openLogTab = useWorkbenchStore((s) => s.openLogTab);
  const setEditorTarget = useWorkbenchStore((s) => s.setEditorTarget);
  const openFileStudioAt = useWorkbenchStore((s) => s.openFileStudioAt);
  const setFileStudioOpen = useWorkbenchStore((s) => s.setFileStudioOpen);
  const openTerminalAtDir = useWorkbenchStore((s) => s.openTerminalAtDir);
  const setTerminalMax = useWorkbenchStore((s) => s.setTerminalMax);
  const setLayout = useWorkbenchStore((s) => s.setLayout);
  const setDragPayload = useWorkbenchStore((s) => s.setDragPayload);
  const retryDevice = useWorkbenchStore((s) => s.retryDevice);
  const setDeviceModal = useWorkbenchStore((s) => s.setDeviceModal);
  const upsertBookmark = useWorkbenchStore((s) => s.upsertBookmark);
  const deleteBookmark = useWorkbenchStore((s) => s.deleteBookmark);
  const toast = useWorkbenchStore((s) => s.toast);

  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [sortMode, setSortMode] = useState<ExplorerSortMode>(() =>
    clientStorage.getExplorerSort(),
  );
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [fileFilter, setFileFilter] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<ExplorerContextMenuState | null>(null);
  const [shortcutOrder, setShortcutOrder] = useState<string[]>(() =>
    activeDeviceId ? clientStorage.getExplorerShortcutOrder(activeDeviceId) : [],
  );
  const rootBtnRef = useRef<HTMLButtonElement>(null);
  const sortBtnRef = useRef<HTMLButtonElement>(null);
  const suppressClickRef = useRef(false);

  const currentPath = device
    ? ws?.explorerDirPath || ws?.logRootPath || device.logRoot || device.defaultDir || "~"
    : "";

  // Reset transient inputs & load per-device shortcut order when switching device
  useEffect(() => {
    setEditingPath(false);
    setFilterOpen(false);
    setFileFilter("");
    setCtxMenu(null);
    setShortcutOrder(
      activeDeviceId ? clientStorage.getExplorerShortcutOrder(activeDeviceId) : [],
    );
  }, [activeDeviceId]);

  useEffect(() => {
    setCtxMenu(null);
  }, [currentPath]);

  const shortcutItems = useMemo(
    () => (device ? buildExplorerShortcuts(device, bookmarks, shortcutOrder) : []),
    [device, bookmarks, shortcutOrder],
  );

  const sortedEntries = useMemo(
    () => sortExplorerEntries(ws?.explorerEntries ?? [], sortMode),
    [ws?.explorerEntries, sortMode],
  );

  const filteredEntries = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    return sortedEntries.filter((entry) => {
      if (!showHidden && entry.name.startsWith(".")) return false;
      if (q && !entry.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [sortedEntries, showHidden, fileFilter]);

  const logDateLookup = useMemo(() => {
    const byDate = new Map<string, string[]>();
    const pathToDate = new Map<string, string>();
    const groups = filterPreviewableLogDates(ws?.logTree?.dates ?? []);
    for (const g of groups) {
      byDate.set(
        g.date,
        g.files.map((f) => f.path),
      );
      for (const f of g.files) {
        pathToDate.set(f.path, g.date);
      }
    }
    return { byDate, pathToDate };
  }, [ws?.logTree?.dates]);

  const pathCrumbs = useMemo(() => buildPathCrumbs(currentPath, 3), [currentPath]);

  if (!device) {
    return (
      <section className="explorer">
        <div className="ex-inner">
          <div className="ex-empty ex-state">
            <span className="ex-state-title">未选择设备</span>
            <button
              type="button"
              className="btn xs"
              onClick={() => setFleetHubOpen(true)}
            >
              打开设备库
            </button>
          </div>
        </div>
      </section>
    );
  }

  const display = describeRuntime(device, rt);
  const todayStr = todayIso();
  const nowSecs = Math.floor(Date.now() / 1000);

  const remoteBookmarks = bookmarks.filter((b) => b.scope === "remote");
  const curDay = ws?.days[ws.activeDate];
  const openPaths = new Set(curDay?.panes.flatMap((p) => p.tabs.map((t) => t.path)) ?? []);
  const focusedPane = curDay?.panes[curDay.focusPaneIdx];
  const activePath =
    focusedPane?.tabs.find((t) => t.key === focusedPane.activeKey)?.path ?? null;

  const normalizedCur = normalizePath(currentPath);
  const isAtLogRoot =
    normalizedCur === normalizePath(device.logRoot) ||
    (Boolean(ws?.logTree?.resolvedRoot) &&
      normalizedCur === normalizePath(ws!.logTree!.resolvedRoot) &&
      normalizePath(ws?.logRootPath || device.logRoot) === normalizePath(device.logRoot));
  const isAtDefaultDir =
    Boolean(device.defaultDir?.trim()) &&
    normalizePath(currentPath) === normalizePath(device.defaultDir);
  const matchedBookmark = remoteBookmarks.find(
    (b) => normalizePath(b.path) === normalizePath(currentPath),
  );
  const locationTitle = matchedBookmark
    ? matchedBookmark.label
    : isAtLogRoot
      ? "日志目录"
      : isAtDefaultDir
        ? "工作目录"
        : basenameOfPath(currentPath) || "目录";

  const isLocalDevice = device.kind === "local";
  const isResolvedConfigLogRoot =
    Boolean(ws?.logTree?.resolvedRoot) &&
    normalizePath(ws?.logRootPath || device.logRoot) === normalizePath(device.logRoot);

  const isDirSavedShortcut = (dirPath: string): boolean => {
    const norm = normalizePath(dirPath);
    if (!norm) return true;
    if (device.logRoot?.trim() && norm === normalizePath(device.logRoot)) return true;
    if (
      isResolvedConfigLogRoot &&
      ws?.logTree?.resolvedRoot &&
      norm === normalizePath(ws.logTree.resolvedRoot)
    ) {
      return true;
    }
    if (device.defaultDir?.trim() && norm === normalizePath(device.defaultDir)) return true;
    return remoteBookmarks.some((b) => normalizePath(b.path) === norm);
  };

  const hasSavedShortcut = isDirSavedShortcut(currentPath);

  const navigateToPath = (nextPath: string) => {
    const clean = nextPath.trim();
    if (!clean) return;
    setFileFilter("");
    void browseExplorerDir(device.id, clean);
  };

  const handleGoUp = () => {
    setFileFilter("");
    void browseExplorerDir(device.id, parentOfPath(currentPath));
  };

  const handleRefresh = () => {
    void browseExplorerDir(device.id, currentPath);
    void refreshLogTree(device.id);
  };

  const handleDownloadFile = async (remotePath: string, fileName: string) => {
    if (!isTauriRuntime()) return;
    try {
      const dest = await save({ defaultPath: fileName, title: "保存文件到本地" });
      if (!dest) return;
      const bytes = await api.downloadLogFile(device.id, remotePath, dest);
      toast("下载完成", `${fileName} (${formatBytes(bytes)})`, "ok");
    } catch (err) {
      toast("下载失败", extractErrorMessage(err), "warn");
    }
  };

  const handleDownloadDay = async (date: string, paths: string[]) => {
    if (!isTauriRuntime() || paths.length === 0) return;
    try {
      const zipName = `${device.name}-${date}-logs.zip`;
      const dest = await save({ defaultPath: zipName, title: "打包下载当日日志" });
      if (!dest) return;
      const bytes = await api.downloadDayZip(device.id, paths, dest);
      toast("打包下载完成", `${zipName} (${formatBytes(bytes)})`, "ok");
    } catch (err) {
      toast("打包下载失败", extractErrorMessage(err), "warn");
    }
  };

  const resolveFileDate = (filePath: string): string => {
    return (
      extractDateFromPath(filePath) ||
      logDateLookup.pathToDate.get(filePath) ||
      ws?.activeDate ||
      todayStr
    );
  };

  const handleQuickLookEntry = (entry: FileEntry) => {
    if (entry.isDir) return;
    usePreviewStore.getState().openPreview({
      endpoint: { kind: "device", deviceId: device.id },
      endpointLabel: device.name,
      entry,
      siblings: filteredEntries,
      callbacks: {
        transferLabel: isLocalDevice ? undefined : "下载到本地",
        onTransferToOther: isLocalDevice
          ? undefined
          : (filePath) => {
              const name = basenameOfPath(filePath);
              void handleDownloadFile(filePath, name);
            },
        onOpenEditor: (ep, label, filePath) => {
          setEditorTarget({ endpoint: ep, deviceName: label, path: filePath });
        },
      },
    });
  };

  const handleOpenTextFile = (entry: FileEntry) => {
    if (!isTextPreviewable(entry.name) || entry.name.toLowerCase().endsWith(".svg")) {
      handleQuickLookEntry(entry);
      return;
    }
    const tabDate = resolveFileDate(entry.path);
    void openLogTab({
      key: makeLogKey(device.id, tabDate, entry.path),
      deviceId: device.id,
      date: tabDate,
      name: entry.name,
      path: entry.path,
      isGz: isPreviewableGzFile(entry.name),
    });
  };

  const handleEditFile = (path: string) => {
    setEditorTarget({
      endpoint: { kind: "device", deviceId: device.id },
      deviceName: device.name,
      path,
    });
  };

  const handleOpenSplitCompare = (entry: FileEntry) => {
    if (!isTextPreviewable(entry.name)) return;
    setFileStudioOpen(false);
    if (useWorkbenchStore.getState().termWorkspaces[device.id]?.max) {
      setTerminalMax(device.id, false);
    }
    const tabDate = resolveFileDate(entry.path);
    void openLogTab(
      {
        key: makeLogKey(device.id, tabDate, entry.path),
        deviceId: device.id,
        date: tabDate,
        name: entry.name,
        path: entry.path,
        isGz: isPreviewableGzFile(entry.name),
      },
      { splitCompare: true, ownerDeviceId: device.id },
    );
  };

  const handleOpenInFileStudio = (dirPath: string, selectPath?: string) => {
    openFileStudioAt({ deviceId: device.id, dirPath, selectPath });
  };

  const handleOpenInTerminal = (dirPath: string) => {
    openTerminalAtDir(device.id, dirPath);
  };

  const handleCopyText = async (text: string, label: string) => {
    try {
      await writeClipboardText(text);
      toast(`已复制${label}`, text, "ok");
    } catch (err) {
      toast("复制失败", extractErrorMessage(err), "warn");
    }
  };

  const handleBookmarkDir = async (dirPath: string) => {
    if (!dirPath) return;
    const label = basenameOfPath(dirPath);
    const ok = await upsertBookmark("remote", label, dirPath, false);
    if (ok) {
      toast("已收藏常用目录", `${label} (${dirPath})`, "ok");
    }
  };

  const handlePinCurrentDir = async () => {
    await handleBookmarkDir(currentPath);
  };

  const hasEntries = sortedEntries.length > 0;

  return (
    <section className="explorer">
      <div className="ex-inner">
        {/* Scheme A Row 1: Frameless Location Dropdown Title + Subtle Search/Refresh Icons */}
        <div className="ex-nav-row">
          <button
            ref={rootBtnRef}
            type="button"
            className={`ex-loc-btn ${rootMenuOpen ? "is-open" : ""}`}
            onClick={() => {
              setCtxMenu(null);
              setRootMenuOpen((v) => !v);
            }}
            title={`${currentPath}\n点击切换常用目录`}
          >
            <span className="ex-loc-title">{locationTitle}</span>
            <ChevronDown className="ex-loc-chev" />
          </button>

          <div className="ex-nav-ops">
            <button
              ref={sortBtnRef}
              type="button"
              className={`ex-op-btn ${sortMenuOpen || sortMode !== "smart" ? "is-on" : ""}`}
              title={
                sortMode === "smart"
                  ? "排序方式：智能默认"
                  : sortMode === "name-asc"
                    ? "排序方式：按名称 A→Z"
                    : sortMode === "mtime-desc"
                      ? "排序方式：按最新修改"
                      : "排序方式：按文件大小"
              }
              onClick={() => {
                setCtxMenu(null);
                setSortMenuOpen((v) => !v);
              }}
            >
              <ArrowUpDown className="ic xs" />
            </button>
            <button
              type="button"
              className={`ex-op-btn ${filterOpen || fileFilter ? "is-on" : ""}`}
              title="筛选当前目录文件"
              onClick={() => {
                if (filterOpen && !fileFilter) {
                  setFilterOpen(false);
                } else {
                  setFilterOpen(true);
                }
              }}
            >
              <Search className="ic xs" />
            </button>
            <button
              type="button"
              className="ex-op-btn"
              title="刷新当前目录并同步最新日志"
              onClick={handleRefresh}
            >
              <RefreshCw className="ic xs" />
            </button>
          </div>

          <Popover
            open={sortMenuOpen}
            anchorRef={sortBtnRef}
            onClose={() => setSortMenuOpen(false)}
            align="right"
            width={164}
          >
            {(
              [
                { id: "smart", label: "智能默认（日志优先）" },
                { id: "name-asc", label: "按名称 A → Z" },
                { id: "mtime-desc", label: "按最新修改" },
                { id: "size-desc", label: "按文件大小" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`pop-item ${sortMode === opt.id ? "is-on" : ""}`}
                onClick={() => {
                  setSortMode(opt.id);
                  clientStorage.setExplorerSort(opt.id);
                  setSortMenuOpen(false);
                }}
              >
                <span style={{ flex: 1 }}>{opt.label}</span>
                {sortMode === opt.id && <Check className="ic xs" />}
              </button>
            ))}
          </Popover>

          <ExplorerShortcutMenu
            open={rootMenuOpen}
            anchorRef={rootBtnRef}
            onClose={() => setRootMenuOpen(false)}
            items={shortcutItems}
            currentPath={currentPath}
            isAtLogRoot={isAtLogRoot}
            isAtDefaultDir={isAtDefaultDir}
            hasSavedShortcut={hasSavedShortcut}
            onSelect={(item) => {
              setFileFilter("");
              void setExplorerMode(device.id, item.mode, item.path);
            }}
            onReorder={(orderedKeys) => {
              setShortcutOrder(orderedKeys);
              clientStorage.setExplorerShortcutOrder(device.id, orderedKeys);
            }}
            onDeleteBookmark={(bmId) => void deleteBookmark(bmId)}
            onPinCurrentDir={() => void handlePinCurrentDir()}
            onOpenPathEditor={() => {
              setPathDraft(currentPath);
              setEditingPath(true);
            }}
          />
        </div>

        {/* Scheme A Row 2: Frameless Clickable Breadcrumb */}
        <div className={`ex-crumb-row ${editingPath ? "is-editing" : ""}`}>
          {editingPath ? (
            <input
              className="ex-crumb-in"
              autoFocus
              value={pathDraft}
              placeholder="输入任意路径后回车，如 /var/log 或 ~"
              onChange={(e) => setPathDraft(e.target.value)}
              onBlur={() => setEditingPath(false)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setEditingPath(false);
                } else if (e.key === "Enter") {
                  const target = pathDraft.trim();
                  setEditingPath(false);
                  if (target) navigateToPath(target);
                }
              }}
            />
          ) : (
            <div
              className="ex-crumbs"
              title={`${currentPath}\n点击上级目录名跳转 · 双击输入任意路径`}
              onDoubleClick={() => {
                setPathDraft(currentPath);
                setEditingPath(true);
              }}
            >
              {pathCrumbs.map((c, i) => {
                const isLast = i === pathCrumbs.length - 1;
                return (
                  <span key={`${c.fullPath}-${i}`} className="ex-crumb-item">
                    {i > 0 && <ChevronRight className="ex-crumb-sep" aria-hidden="true" />}
                    <button
                      type="button"
                      className={`ex-crumb-seg ${isLast ? "is-cur" : ""}`}
                      onClick={() => {
                        if (isLast) {
                          setPathDraft(currentPath);
                          setEditingPath(true);
                        } else {
                          setFileFilter("");
                          void browseExplorerDir(device.id, c.fullPath);
                        }
                      }}
                      title={
                        isLast
                          ? `${currentPath}（点击编辑路径）`
                          : `跳转到 ${c.fullPath}`
                      }
                    >
                      {c.label}
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </div>

        {/* On-demand inline filter */}
        {(filterOpen || fileFilter) && (
          <div className="ex-filter">
            <Search className="ic xs muted" />
            <input
              autoFocus
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setFileFilter("");
                  setFilterOpen(false);
                }
              }}
              placeholder="筛选当前目录…"
            />
            {fileFilter && (
              <button
                type="button"
                className="mini"
                title="清空筛选"
                onClick={() => setFileFilter("")}
              >
                <X className="ic xs" />
              </button>
            )}
            <button
              type="button"
              className={`mini ${showHidden ? "is-on" : ""}`}
              title={showHidden ? "隐藏 . 开头文件" : "显示隐藏文件 (.env 等)"}
              onClick={() => setShowHidden((v) => !v)}
            >
              {showHidden ? <Eye className="ic xs" /> : <EyeOff className="ic xs" />}
            </button>
          </div>
        )}

        <div
          className={`ex-body ${display.isDisconnected ? "is-dim" : ""}`}
          onScroll={() => {
            if (ctxMenu) setCtxMenu(null);
          }}
          onContextMenu={(e) => {
            if (!currentPath) return;
            if ((e.target as HTMLElement).closest("button, input, textarea")) return;
            e.preventDefault();
            setRootMenuOpen(false);
            setSortMenuOpen(false);
            setCtxMenu({
              kind: "blank",
              x: e.clientX,
              y: e.clientY,
              dirPath: currentPath,
              isBookmarked: isDirSavedShortcut(currentPath),
            });
          }}
        >
          {!hasEntries &&
          (rt?.phase.phase === "connecting" ||
            rt?.phase.phase === "reconnecting" ||
            ws?.explorerDirLoading) ? (
            <div className="ex-empty ex-state">
              <span className="spinner" />
              <span className="ex-state-title">
                {rt?.phase.phase === "reconnecting"
                  ? `正在重连 (#${rt.phase.attempt})…`
                  : rt?.phase.phase === "connecting"
                    ? "正在连接设备…"
                    : "正在读取目录…"}
              </span>
              <button
                className="btn xs ghost"
                onClick={() => setDeviceModal({ open: true, editId: device.id })}
              >
                检查链路
              </button>
            </div>
          ) : !hasEntries && rt?.phase.phase === "offline" ? (
            <div className="ex-empty ex-state">
              <WifiOff className="ic sm muted" />
              <span className="ex-state-title">未连接到设备</span>
              <span className="ex-state-reason" title={rt.phase.reason}>
                {rt.phase.reason}
              </span>
              <div className="ex-state-ops">
                <button className="btn xs" onClick={() => void retryDevice(device.id)}>
                  重试
                </button>
                <button
                  className="btn xs ghost"
                  onClick={() => setDeviceModal({ open: true, editId: device.id })}
                >
                  链路配置
                </button>
              </div>
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="ex-empty ex-state">
              <span>
                {fileFilter.trim()
                  ? `未找到包含「${fileFilter.trim()}」的文件`
                  : ws?.explorerDirError
                    ? ws.explorerDirError
                    : "空目录"}
              </span>
              <div className="ex-state-ops">
                {fileFilter.trim() ? (
                  <button className="btn xs" onClick={() => setFileFilter("")}>
                    清空筛选
                  </button>
                ) : (
                  <>
                    <button className="btn xs" onClick={handleGoUp}>
                      返回上级
                    </button>
                    <button className="btn xs ghost" onClick={handleRefresh}>
                      重新读取
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : (
            filteredEntries.map((entry) => {
              const dirDate = entry.isDir ? parseDateDirName(entry.name) : null;
              const dayZipPaths = dirDate ? logDateLookup.byDate.get(dirDate) : undefined;
              const isTodayDir = dirDate === todayStr;

              const previewable =
                !entry.isDir &&
                isTextPreviewable(entry.name) &&
                !entry.name.toLowerCase().endsWith(".svg");
              const isGz = !entry.isDir && isPreviewableGzFile(entry.name);
              const isLogLike = !entry.isDir && isLogLikeTextFile(entry.name);
              const recentlyActive = isFileRecentlyActive(entry, nowSecs);
              const isOpen = !entry.isDir && openPaths.has(entry.path);
              const isActive = !entry.isDir && activePath === entry.path;
              const isCtxTarget =
                (ctxMenu?.kind === "file" || ctxMenu?.kind === "dir") &&
                ctxMenu.entry.path === entry.path;

              const tabDate = entry.isDir ? todayStr : resolveFileDate(entry.path);
              const key = makeLogKey(device.id, tabDate, entry.path);
              const tabMeta = {
                key,
                deviceId: device.id,
                date: tabDate,
                name: entry.name,
                path: entry.path,
                isGz,
              };

              return (
                <div
                  key={entry.path}
                  className={`ex-entry ${isOpen ? "is-open" : ""} ${
                    isActive ? "is-active" : ""
                  } ${isCtxTarget ? "is-ctx" : ""} ${isGz ? "is-gz" : ""} ${
                    !entry.isDir && !previewable ? "is-bin" : ""
                  }`}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setRootMenuOpen(false);
                    setSortMenuOpen(false);
                    if (entry.isDir) {
                      setCtxMenu({
                        kind: "dir",
                        x: e.clientX,
                        y: e.clientY,
                        entry,
                        isBookmarked: isDirSavedShortcut(entry.path),
                        dirDate,
                        dayZipPaths,
                      });
                    } else {
                      setCtxMenu({
                        kind: "file",
                        x: e.clientX,
                        y: e.clientY,
                        entry,
                        previewable,
                        editable: entry.editable,
                        isGz,
                      });
                    }
                  }}
                  onPointerDown={(e) => {
                    if (!previewable) return;
                    if ((e.target as HTMLElement).closest(".ex-row-ops")) return;
                    startLogPointerDrag({
                      event: e,
                      tab: tabMeta,
                      onClickSuppressed: () => {
                        suppressClickRef.current = true;
                      },
                      onDragActivate: () => {
                        setDragPayload({ kind: "log", tab: tabMeta });
                      },
                      onDragEnd: () => {
                        setDragPayload(null);
                        window.setTimeout(() => {
                          suppressClickRef.current = false;
                        }, 40);
                      },
                      onDrop: (res) => {
                        if (res.kind === "split-zone") {
                          if (res.splitDir) setLayout({ splitDir: res.splitDir });
                          void openLogTab(tabMeta, {
                            splitCompare: true,
                            ownerDeviceId: device.id,
                          });
                        } else if (res.kind === "pane" && res.paneIdx !== undefined) {
                          void openLogTab(tabMeta, {
                            targetPaneIdx: res.paneIdx,
                            ownerDeviceId: device.id,
                          });
                        }
                      },
                    });
                  }}
                  onClick={() => {
                    if (suppressClickRef.current) return;
                    if (entry.isDir) {
                      setFileFilter("");
                      void browseExplorerDir(device.id, entry.path);
                    } else {
                      handleOpenTextFile(entry);
                    }
                  }}
                  title={
                    entry.isDir
                      ? entry.path
                      : previewable
                        ? `${entry.path} (${formatBytes(entry.size)})\n单击打开查看 · 拖到右侧并排对比`
                        : `${entry.path} (${formatBytes(entry.size)})\n单击快速预览（图片 / 音视频 / 压缩包 / 信息）`
                  }
                >
                  {entry.isDir ? (
                    <FileTypeIcon name={entry.name} isDir isToday={isTodayDir} size="sm" />
                  ) : isGz ? (
                    <span className="ex-fdot-slot" aria-hidden="true">
                      <FileTypeIcon name={entry.name} size="sm" />
                    </span>
                  ) : !previewable ? (
                    <FileTypeIcon name={entry.name} size="sm" />
                  ) : recentlyActive ? (
                    <span className="ex-fdot-slot" aria-hidden="true">
                      <i className="ex-fdot is-live" />
                    </span>
                  ) : isLogLike ? (
                    <span className="ex-fdot-slot" aria-hidden="true">
                      {isOpen ? <i className="ex-fdot is-open" /> : null}
                    </span>
                  ) : (
                    <FileTypeIcon name={entry.name} size="sm" />
                  )}

                  <span className="ex-name">{entry.name}</span>

                  {entry.isDir ? (
                    <>
                      {isTodayDir && <span className="ex-today-tag">今天</span>}
                      {dayZipPaths && dayZipPaths.length > 0 && dirDate && (
                        <span className="ex-row-ops" onClick={(e) => e.stopPropagation()}>
                          <button
                            className="ex-dl"
                            title={`打包下载 ${dirDate} 全部日志`}
                            onClick={() => void handleDownloadDay(dirDate, dayZipPaths)}
                          >
                            <Download className="ic xs" />
                          </button>
                        </span>
                      )}
                    </>
                  ) : (
                    <>
                      <span className="ex-size">{formatBytes(entry.size)}</span>
                      {((entry.editable && !isGz) || !isLocalDevice) && (
                        <span className="ex-row-ops" onClick={(e) => e.stopPropagation()}>
                          {entry.editable && !isGz && (
                            <button
                              className="ex-dl"
                              title="在编辑器中修改并保存"
                              onClick={() => handleEditFile(entry.path)}
                            >
                              <Pencil className="ic xs" />
                            </button>
                          )}
                          {!isLocalDevice && (
                            <button
                              className="ex-dl"
                              title="直接下载到本地"
                              onClick={() => void handleDownloadFile(entry.path, entry.name)}
                            >
                              <Download className="ic xs" />
                            </button>
                          )}
                        </span>
                      )}
                    </>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {ctxMenu && (
        <ExplorerContextMenu
          menu={ctxMenu}
          isLocalDevice={isLocalDevice}
          onClose={() => setCtxMenu(null)}
          onQuickLook={handleQuickLookEntry}
          onOpenSplitCompare={handleOpenSplitCompare}
          onEditFile={handleEditFile}
          onOpenInFileStudio={handleOpenInFileStudio}
          onOpenInTerminal={handleOpenInTerminal}
          onCopyText={(text, label) => void handleCopyText(text, label)}
          onDownloadFile={(path, name) => void handleDownloadFile(path, name)}
          onDownloadDay={(date, paths) => void handleDownloadDay(date, paths)}
          onBookmarkDir={(dirPath) => void handleBookmarkDir(dirPath)}
          onRefresh={handleRefresh}
        />
      )}
    </section>
  );
});
