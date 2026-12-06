import type React from "react";
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  FileCode,
  FileText,
  Folder,
  FolderPlus,
  Pencil,
  RefreshCw,
  Send,
  Star,
  Terminal,
  X,
} from "lucide-react";
import { api, extractErrorMessage } from "../../core/ipc";
import { formatBytes } from "../../core/runtimeHelpers";
import type { Bookmark, DeviceRecord, FileEndpoint, FileEntry } from "../../core/types";
import { DeviceSelect } from "../devices/DeviceSelect";
import {
  buildBreadcrumbs,
  filterPaneEntries,
  formatFullMtime,
  formatShortMtime,
  isArchiveName,
  joinDir,
  makeEndpoint,
  type FileDragState,
  type PaneSide,
  type PaneState,
} from "./fileStudioHelpers";

export interface FileStudioPaneProps {
  side: PaneSide;
  pane: PaneState;
  other: PaneState;
  setPane: React.Dispatch<React.SetStateAction<PaneState>>;
  devices: DeviceRecord[];
  bookmarks: Bookmark[];
  showHidden: boolean;
  dragUi: FileDragState | null;
  suppressClickRef: React.MutableRefObject<boolean>;
  resolveInitialPathFor: (endpointKey: string) => string;
  endpointLabel: (key: string) => string;
  onLoadPane: (side: PaneSide, endpointKey: string, path: string) => Promise<void>;
  onStartRowDrag: (side: PaneSide, entry: FileEntry, paths: string[], e: React.PointerEvent) => void;
  onTriggerTransfer: (
    from: PaneState,
    to: PaneState,
    paths: string[],
    dstDirOverride?: string,
  ) => Promise<void>;
  onOpenContextMenu: (side: PaneSide, e: React.MouseEvent, entry: FileEntry | null) => void;
  onOpenBroadcast: (side: PaneSide, paths: string[]) => void;
  onUpsertBookmark: (
    scope: "remote" | "local",
    label: string,
    path: string,
    isLogs?: boolean,
  ) => Promise<void>;
  onDeleteBookmark: (id: string) => Promise<void>;
  onOpenEditor: (endpoint: FileEndpoint, deviceName: string, path: string) => void;
  onExtractArchive: (endpointKey: string, archivePath: string) => Promise<void>;
  onOpenTerminalAtDir: (deviceId: string, cwd?: string) => void;
  onToast: (title: string, detail?: string, tone?: "info" | "ok" | "warn") => void;
}

export function FileStudioPane({
  side,
  pane,
  other,
  setPane,
  devices,
  bookmarks,
  showHidden,
  dragUi,
  suppressClickRef,
  resolveInitialPathFor,
  endpointLabel,
  onLoadPane,
  onStartRowDrag,
  onTriggerTransfer,
  onOpenContextMenu,
  onOpenBroadcast,
  onUpsertBookmark,
  onDeleteBookmark,
  onOpenEditor,
  onExtractArchive,
  onOpenTerminalAtDir,
  onToast,
}: FileStudioPaneProps) {
  const scope = pane.endpointKey === "local" ? "local" : "remote";
  const scopedBms = bookmarks.filter((b) => b.scope === scope);
  const matchedBm = scopedBms.find((b) => b.path === pane.path);
  const crumbs = buildBreadcrumbs(pane.path);
  const visibleEntries = filterPaneEntries(pane.entries, showHidden, pane.filter);

  const selectedPaths = Array.from(pane.selected);
  const arrowDir = side === "left" ? "发送到右侧" : "发送到左侧";
  const isDropPane = Boolean(dragUi?.active && dragUi.targetSide === side && !dragUi.targetDir);

  const handleRowPointerDown = (entry: FileEntry, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    if (t.closest("button, input")) return;
    const paths =
      pane.selected.has(entry.path) && pane.selected.size > 1
        ? Array.from(pane.selected)
        : [entry.path];
    onStartRowDrag(side, entry, paths, e);
  };

  const handleRowClick = (entry: FileEntry, e: React.MouseEvent) => {
    if (suppressClickRef.current) return;
    e.stopPropagation();

    if (e.metaKey || e.ctrlKey) {
      setPane((p) => {
        const next = new Set(p.selected);
        if (next.has(entry.path)) next.delete(entry.path);
        else next.add(entry.path);
        return { ...p, selected: next, lastClickedPath: entry.path };
      });
      return;
    }

    if (e.shiftKey && pane.lastClickedPath) {
      const paths = visibleEntries.map((x) => x.path);
      const a = paths.indexOf(pane.lastClickedPath);
      const b = paths.indexOf(entry.path);
      if (a >= 0 && b >= 0) {
        const [start, end] = a < b ? [a, b] : [b, a];
        setPane((p) => ({
          ...p,
          selected: new Set(paths.slice(start, end + 1)),
        }));
        return;
      }
    }

    // Single click selects this item cleanly (double click opens!)
    setPane((p) => ({
      ...p,
      selected: new Set([entry.path]),
      lastClickedPath: entry.path,
    }));
  };

  const handleRowDoubleClick = (entry: FileEntry, e: React.MouseEvent) => {
    e.stopPropagation();
    if (entry.isDir) {
      void onLoadPane(side, pane.endpointKey, entry.path);
    } else if (entry.editable) {
      onOpenEditor(makeEndpoint(pane.endpointKey), endpointLabel(pane.endpointKey), entry.path);
    }
  };

  const selectedEntry =
    selectedPaths.length === 1
      ? visibleEntries.find((x) => x.path === selectedPaths[0]) ??
        pane.entries.find((x) => x.path === selectedPaths[0]) ??
        null
      : null;

  return (
    <div data-fs-pane={side} className={`fcol ${isDropPane ? "is-over" : ""}`}>
      <div className="fcol-top">
        <div className="fcol-ep">
          <DeviceSelect
            value={pane.endpointKey}
            onChange={(nextKey) => {
              void onLoadPane(side, nextKey, resolveInitialPathFor(nextKey));
            }}
            devices={devices}
            includeLocal
            compact
            zIndex={95}
            width={276}
          />
        </div>

        <div className="fcol-bms-wrap">
          <div className="fcol-bms">
            {scopedBms.map((bm) => (
              <button
                key={bm.id}
                className={`bm-pill ${pane.path === bm.path ? "is-on" : ""}`}
                onClick={() => void onLoadPane(side, pane.endpointKey, bm.path)}
                title={bm.path}
              >
                {bm.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="fcol-nav">
        {pane.editingPath ? (
          <input
            className="fs-path-in"
            autoFocus
            value={pane.pathDraft}
            onChange={(e) => setPane((p) => ({ ...p, pathDraft: e.target.value }))}
            onBlur={() => setPane((p) => ({ ...p, editingPath: false }))}
            onKeyDown={(e) => {
              if (e.key === "Escape") setPane((p) => ({ ...p, editingPath: false }));
              if (e.key === "Enter") {
                setPane((p) => ({ ...p, editingPath: false }));
                void onLoadPane(side, pane.endpointKey, pane.pathDraft);
              }
            }}
          />
        ) : (
          <div
            className="crumbs"
            onClick={() => setPane((p) => ({ ...p, editingPath: true, pathDraft: p.path }))}
            title="点击路径层级直接跳转 · 点击空白处可手动输入路径"
          >
            {crumbs.map((c, idx) => (
              <span
                key={c.path}
                style={{ display: "inline-flex", alignItems: "center", flexShrink: 0 }}
              >
                {idx > 0 && <ChevronRight className="ic xs crumb-sep" />}
                <button
                  type="button"
                  className="crumb"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (c.path !== pane.path) {
                      void onLoadPane(side, pane.endpointKey, c.path);
                    } else {
                      setPane((p) => ({ ...p, editingPath: true, pathDraft: p.path }));
                    }
                  }}
                >
                  {c.label}
                </button>
              </span>
            ))}
          </div>
        )}

        <button
          className={`mini bm-star ${matchedBm ? "is-on" : ""}`}
          title={matchedBm ? "移除当前目录书签" : "收藏当前目录为常用书签"}
          onClick={() => {
            if (matchedBm) {
              void onDeleteBookmark(matchedBm.id);
            } else {
              const seg = pane.path.split(/[\\/]/).filter(Boolean).pop() || "目录";
              void onUpsertBookmark(scope, seg, pane.path, false);
              onToast("已收藏目录书签", `${seg} → ${pane.path}`, "ok");
            }
          }}
        >
          <Star className={`ic xs ${matchedBm ? "fill" : ""}`} />
        </button>

        <div className="fs-filter">
          <input
            placeholder="筛选…"
            value={pane.filter}
            onChange={(e) => setPane((p) => ({ ...p, filter: e.target.value }))}
          />
        </div>

        <button
          className="mini"
          title="新建文件夹"
          onClick={() =>
            setPane((p) => ({ ...p, addingFolder: !p.addingFolder, newFolderName: "" }))
          }
        >
          <FolderPlus className="ic xs" />
        </button>

        {pane.endpointKey !== "local" && (
          <button
            className="mini"
            title="在下方终端打开此目录（不关闭文件工作台）"
            onClick={() => onOpenTerminalAtDir(pane.endpointKey, pane.path)}
          >
            <Terminal className="ic xs" />
          </button>
        )}

        <button
          className="mini"
          title="刷新目录"
          onClick={() => void onLoadPane(side, pane.endpointKey, pane.path)}
        >
          <RefreshCw className="ic xs" />
        </button>
      </div>

      {pane.addingFolder && (
        <div className="fs-inline-add">
          <input
            autoFocus
            placeholder="输入新目录名，回车创建…"
            value={pane.newFolderName}
            onChange={(e) => setPane((p) => ({ ...p, newFolderName: e.target.value }))}
            onKeyDown={async (e) => {
              if (e.key === "Escape") setPane((p) => ({ ...p, addingFolder: false }));
              if (e.key === "Enter" && pane.newFolderName.trim()) {
                const full = joinDir(pane.path, pane.newFolderName.trim());
                setPane((p) => ({ ...p, addingFolder: false, newFolderName: "" }));
                try {
                  await api.mkdir(makeEndpoint(pane.endpointKey), full);
                  await onLoadPane(side, pane.endpointKey, pane.path);
                } catch (err) {
                  onToast("新建目录失败", extractErrorMessage(err), "warn");
                }
              }
            }}
          />
        </div>
      )}

      <div
        className="flist"
        onContextMenu={(e) => onOpenContextMenu(side, e, null)}
        onClick={() => {
          if (pane.selected.size > 0) {
            setPane((p) => ({ ...p, selected: new Set(), lastClickedPath: null }));
          }
        }}
      >
        {pane.loading ? (
          <div className="ex-empty">
            <span className="spinner" />
            <span>正在读取目录…</span>
          </div>
        ) : pane.error ? (
          <div className="ex-empty">
            <span>{pane.error}</span>
            <button
              className="btn xs"
              onClick={() => void onLoadPane(side, pane.endpointKey, pane.path)}
            >
              重试
            </button>
          </div>
        ) : visibleEntries.length === 0 ? (
          <div className="ex-empty">
            {pane.entries.length > 0 && !showHidden && !pane.filter.trim()
              ? "此目录仅含隐藏文件，可点击右上角「显示隐藏文件」查看"
              : "空目录"}
          </div>
        ) : (
          visibleEntries.map((entry) => {
            const checked = pane.selected.has(entry.path);
            const isDraggingThis = Boolean(
              dragUi?.active &&
                dragUi.fromSide === side &&
                dragUi.paths.includes(entry.path),
            );
            const isDropFolder = Boolean(
              entry.isDir &&
                dragUi?.active &&
                dragUi.targetSide === side &&
                dragUi.targetDir === entry.path,
            );
            const rowIcon = entry.isDir ? (
              <Folder className="ic xs muted" />
            ) : entry.editable ? (
              <FileCode className="ic xs muted" />
            ) : isArchiveName(entry.name) ? (
              <Archive className="ic xs muted" />
            ) : (
              <FileText className="ic xs muted" />
            );

            return (
              <div
                key={entry.path}
                data-fs-side={side}
                data-fs-drop-dir={entry.isDir ? entry.path : undefined}
                data-fs-drop-name={entry.isDir ? entry.name : undefined}
                onPointerDown={(e) => handleRowPointerDown(entry, e)}
                onClick={(e) => handleRowClick(entry, e)}
                onDoubleClick={(e) => handleRowDoubleClick(entry, e)}
                onContextMenu={(e) => onOpenContextMenu(side, e, entry)}
                className={`fs-row ${checked ? "is-sel" : ""} ${
                  isDraggingThis ? "is-dragging" : ""
                } ${isDropFolder ? "is-drop-dir" : ""}`}
              >
                {/* Clean icon-morph leading slot: shows icon at rest, morphs to checkbox on hover/selection */}
                <button
                  type="button"
                  className="fs-lead"
                  title={checked ? "取消勾选" : "勾选多选"}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPane((p) => {
                      const next = new Set(p.selected);
                      if (next.has(entry.path)) next.delete(entry.path);
                      else next.add(entry.path);
                      return { ...p, selected: next, lastClickedPath: entry.path };
                    });
                  }}
                >
                  <span className="fs-lead-ic">{rowIcon}</span>
                  <span className={`cb fs-lead-cb ${checked ? "on" : ""}`}>
                    {checked && <Check className="ic xs" />}
                  </span>
                </button>

                <div className="fs-main">
                  <span className="fname">{entry.name}</span>
                </div>

                <span className="fmeta">{entry.isDir ? "目录" : formatBytes(entry.size)}</span>
                <span className="ftime" title={formatFullMtime(entry.mtime) || undefined}>
                  {formatShortMtime(entry.mtime) || "--"}
                </span>

                <div className="fs-acts" onClick={(e) => e.stopPropagation()}>
                  {!entry.isDir && entry.editable && (
                    <button
                      className="mini"
                      title="在线编辑文件"
                      onClick={() =>
                        onOpenEditor(
                          makeEndpoint(pane.endpointKey),
                          endpointLabel(pane.endpointKey),
                          entry.path,
                        )
                      }
                    >
                      <Pencil className="ic xs" />
                    </button>
                  )}
                  {!entry.isDir && isArchiveName(entry.name) && (
                    <button
                      className="mini"
                      title="就地解压"
                      onClick={() => void onExtractArchive(pane.endpointKey, entry.path)}
                    >
                      <Archive className="ic xs" />
                    </button>
                  )}
                  <button
                    className="mini"
                    title={
                      entry.isDir
                        ? `传输整个文件夹到${side === "left" ? "右侧" : "左侧"}`
                        : arrowDir
                    }
                    onClick={() => void onTriggerTransfer(pane, other, [entry.path])}
                  >
                    {side === "left" ? (
                      <ArrowRight className="ic xs" />
                    ) : (
                      <ArrowLeft className="ic xs" />
                    )}
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Calm fixed-height status bar (zero layout jump on single select; inline batch actions only on multi-select) */}
      <div className="fs-status">
        {selectedPaths.length === 0 ? (
          <>
            <span>共 {visibleEntries.length} 项</span>
            <span className="fs-status-hint">右键菜单操作 · 拖动互传</span>
          </>
        ) : selectedPaths.length === 1 ? (
          <>
            <span>
              已选 <b>1</b> 项
              {selectedEntry
                ? ` · ${selectedEntry.isDir ? "文件夹" : formatBytes(selectedEntry.size)}`
                : ""}
            </span>
            <span className="fs-status-hint">双击打开 · 右键更多操作</span>
          </>
        ) : (
          <>
            <span>
              已选 <b>{selectedPaths.length}</b> 项
            </span>
            <span className="fs-status-acts">
              <button
                className="btn xs primary"
                onClick={() => void onTriggerTransfer(pane, other, selectedPaths)}
              >
                {side === "left" ? (
                  <>
                    传到右侧 <ArrowRight className="ic xs" />
                  </>
                ) : (
                  <>
                    <ArrowLeft className="ic xs" /> 传到左侧
                  </>
                )}
              </button>
              <button
                className="btn xs soft"
                onClick={() => onOpenBroadcast(side, selectedPaths)}
              >
                <Send className="ic xs" /> 分发
              </button>
              <button
                className="mini"
                title="取消选中"
                onClick={() =>
                  setPane((p) => ({ ...p, selected: new Set(), lastClickedPath: null }))
                }
              >
                <X className="ic xs" />
              </button>
            </span>
          </>
        )}
      </div>
    </div>
  );
}
