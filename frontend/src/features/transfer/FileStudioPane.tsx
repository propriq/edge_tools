import { useEffect, useRef } from "react";
import type React from "react";
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  FileCode,
  FilePlus,
  FileText,
  Folder,
  FolderPlus,
  Link2,
  Minus,
  Pencil,
  RefreshCw,
  Send,
  Star,
  Terminal,
  Upload,
  X,
} from "lucide-react";
import { api, extractErrorMessage } from "../../core/ipc";
import { formatBytes } from "../../core/runtimeHelpers";
import type { Bookmark, DeviceRecord, FileEndpoint, FileEntry } from "../../core/types";
import { DeviceSelect } from "../devices/DeviceSelect";
import {
  buildBreadcrumbs,
  canGoParentDir,
  filterPaneEntries,
  formatFullMtime,
  formatShortMtime,
  isArchiveName,
  joinDir,
  makeEndpoint,
  sortPaneEntries,
  type FileClipboardState,
  type FileDragState,
  type FileSortField,
  type FileSortPref,
  type PaneSide,
  type PaneState,
} from "./fileStudioHelpers";
import type { OsDropUiState } from "./useOsFileDrop";

export interface FileStudioPaneProps {
  side: PaneSide;
  pane: PaneState;
  other: PaneState;
  isActive: boolean;
  setPane: React.Dispatch<React.SetStateAction<PaneState>>;
  devices: DeviceRecord[];
  bookmarks: Bookmark[];
  showHidden: boolean;
  sort: FileSortPref;
  onToggleSort: (field: FileSortField) => void;
  clipboard: FileClipboardState | null;
  onPasteClipboard: (side: PaneSide) => void;
  onClearClipboard: () => void;
  filterInputRef: React.RefObject<HTMLInputElement>;
  dragUi: FileDragState | null;
  osDropUi: OsDropUiState | null;
  suppressClickRef: React.MutableRefObject<boolean>;
  resolveInitialPathFor: (endpointKey: string) => string;
  endpointLabel: (key: string) => string;
  onActivate: () => void;
  onLoadPane: (
    side: PaneSide,
    endpointKey: string,
    path: string,
    opts?: { historyMode?: "push" | "none"; selectPath?: string },
  ) => Promise<void>;
  onGoBack: () => void;
  onGoForward: () => void;
  onGoParent: () => void;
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
  ) => Promise<boolean>;
  onDeleteBookmark: (id: string) => Promise<void>;
  onOpenEditor: (endpoint: FileEndpoint, deviceName: string, path: string) => void;
  onExtractArchive: (endpointKey: string, archivePath: string) => Promise<void>;
  onOpenTerminalAtDir: (deviceId: string, cwd?: string) => void;
  revealRequest?: { path: string; seq: number } | null;
  onRevealConsumed?: (seq: number) => void;
  onToast: (title: string, detail?: string, tone?: "info" | "ok" | "warn") => void;
}

export function FileStudioPane({
  side,
  pane,
  other,
  isActive,
  setPane,
  devices,
  bookmarks,
  showHidden,
  sort,
  onToggleSort,
  clipboard,
  onPasteClipboard,
  onClearClipboard,
  filterInputRef,
  dragUi,
  osDropUi,
  suppressClickRef,
  resolveInitialPathFor,
  endpointLabel,
  onActivate,
  onLoadPane,
  onGoBack,
  onGoForward,
  onGoParent,
  onStartRowDrag,
  onTriggerTransfer,
  onOpenContextMenu,
  onOpenBroadcast,
  onUpsertBookmark,
  onDeleteBookmark,
  onOpenEditor,
  onExtractArchive,
  onOpenTerminalAtDir,
  revealRequest,
  onRevealConsumed,
  onToast,
}: FileStudioPaneProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const lastRevealedSeqRef = useRef(0);
  const onRevealConsumedRef = useRef(onRevealConsumed);
  onRevealConsumedRef.current = onRevealConsumed;

  useEffect(() => {
    if (!revealRequest || pane.loading) return;
    if (revealRequest.seq === lastRevealedSeqRef.current) return;
    const container = listRef.current;
    if (!container) return;
    const rows = container.querySelectorAll<HTMLElement>("[data-fs-path]");
    for (const row of rows) {
      if (row.dataset.fsPath === revealRequest.path) {
        lastRevealedSeqRef.current = revealRequest.seq;
        row.scrollIntoView({ block: "center", behavior: "smooth" });
        onRevealConsumedRef.current?.(revealRequest.seq);
        return;
      }
    }
  }, [revealRequest, pane.loading, showHidden]);
  const scope = pane.endpointKey === "local" ? "local" : "remote";
  const scopedBms = bookmarks.filter((b) => b.scope === scope);
  const matchedBm = scopedBms.find((b) => b.path === pane.path);
  const crumbs = buildBreadcrumbs(pane.path);
  const visibleEntries = sortPaneEntries(
    filterPaneEntries(pane.entries, showHidden, pane.filter),
    sort,
  );

  const selectedPaths = Array.from(pane.selected);
  const visibleSelectedCount = visibleEntries.reduce(
    (acc, item) => (pane.selected.has(item.path) ? acc + 1 : acc),
    0,
  );
  const allVisibleSelected =
    visibleEntries.length > 0 && visibleSelectedCount === visibleEntries.length;
  const someVisibleSelected =
    visibleSelectedCount > 0 && visibleSelectedCount < visibleEntries.length;

  const canBack = pane.historyIndex > 0;
  const canForward =
    pane.historyIndex >= 0 && pane.historyIndex < pane.history.length - 1;
  const canParent = canGoParentDir(pane.path);

  const arrowDir = side === "left" ? "发送到右侧" : "发送到左侧";
  const isInternalDropPane = Boolean(
    dragUi?.active && dragUi.targetSide === side && !dragUi.targetDir,
  );
  const isOsDropPane = Boolean(osDropUi && osDropUi.targetSide === side && !osDropUi.targetDir);
  const isDropPane = isInternalDropPane || isOsDropPane;
  const isOsDropTargetSide = Boolean(osDropUi && osDropUi.targetSide === side);

  const toggleSelectAll = () => {
    if (visibleEntries.length === 0) return;
    setPane((p) => {
      if (allVisibleSelected) {
        return { ...p, selected: new Set(), lastClickedPath: null };
      }
      return {
        ...p,
        selected: new Set(visibleEntries.map((item) => item.path)),
        lastClickedPath: visibleEntries[visibleEntries.length - 1]?.path ?? null,
      };
    });
  };

  const submitInlineCreate = async () => {
    const kind = pane.inlineCreateKind;
    const rawName = pane.inlineCreateName.trim();
    if (!kind || !rawName) return;
    if (rawName.includes("/") || rawName.includes("\\")) {
      onToast("名称无效", "名称不能包含路径分隔符", "warn");
      return;
    }
    const full = joinDir(pane.path, rawName);
    setPane((p) => ({ ...p, inlineCreateKind: null, inlineCreateName: "" }));
    try {
      if (kind === "folder") {
        await api.mkdir(makeEndpoint(pane.endpointKey), full);
        await onLoadPane(side, pane.endpointKey, pane.path, {
          historyMode: "none",
          selectPath: full,
        });
        onToast("已新建文件夹", rawName, "ok");
      } else {
        await api.createFile(makeEndpoint(pane.endpointKey), full);
        await onLoadPane(side, pane.endpointKey, pane.path, {
          historyMode: "none",
          selectPath: full,
        });
        onToast("已新建文件", `${rawName} · 双击或按 Enter 编辑`, "ok");
      }
    } catch (err) {
      onToast(
        kind === "folder" ? "新建目录失败" : "新建文件失败",
        extractErrorMessage(err),
        "warn",
      );
    }
  };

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
    <div
      data-fs-pane={side}
      className={`fcol ${isActive ? "is-active" : ""} ${isDropPane ? "is-over" : ""}`}
      onPointerDownCapture={onActivate}
    >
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
        <div className="fcol-nav-hist">
          <button
            type="button"
            className="mini"
            disabled={!canBack}
            title="后退 (Alt+← / ⌘[)"
            onClick={onGoBack}
          >
            <ChevronLeft className="ic xs" />
          </button>
          <button
            type="button"
            className="mini"
            disabled={!canForward}
            title="前进 (Alt+→ / ⌘])"
            onClick={onGoForward}
          >
            <ChevronRight className="ic xs" />
          </button>
          <button
            type="button"
            className="mini"
            disabled={!canParent}
            title="返回上级目录 (Backspace / Alt+↑)"
            onClick={onGoParent}
          >
            <ArrowUp className="ic xs" />
          </button>
        </div>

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
              void onUpsertBookmark(scope, seg, pane.path, false).then((ok) => {
                if (ok) onToast("已收藏目录书签", `${seg} → ${pane.path}`, "ok");
              });
            }
          }}
        >
          <Star className={`ic xs ${matchedBm ? "fill" : ""}`} />
        </button>

        <div className="fs-filter">
          <input
            ref={filterInputRef}
            placeholder="筛选…"
            value={pane.filter}
            onChange={(e) => setPane((p) => ({ ...p, filter: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                if (pane.filter) {
                  setPane((p) => ({ ...p, filter: "" }));
                } else {
                  e.currentTarget.blur();
                }
              }
            }}
          />
          {pane.filter && (
            <button
              type="button"
              className="fs-filter-clr"
              title="清空筛选"
              onClick={() => setPane((p) => ({ ...p, filter: "" }))}
            >
              <X className="ic xs" />
            </button>
          )}
        </div>

        <button
          type="button"
          className={`mini ${pane.inlineCreateKind === "file" ? "is-on" : ""}`}
          title="新建文件"
          onClick={() =>
            setPane((p) => ({
              ...p,
              inlineCreateKind: p.inlineCreateKind === "file" ? null : "file",
              inlineCreateName: "",
            }))
          }
        >
          <FilePlus className="ic xs" />
        </button>

        <button
          type="button"
          className={`mini ${pane.inlineCreateKind === "folder" ? "is-on" : ""}`}
          title="新建文件夹"
          onClick={() =>
            setPane((p) => ({
              ...p,
              inlineCreateKind: p.inlineCreateKind === "folder" ? null : "folder",
              inlineCreateName: "",
            }))
          }
        >
          <FolderPlus className="ic xs" />
        </button>

        {pane.endpointKey !== "local" && (
          <button
            type="button"
            className="mini"
            title="在下方终端打开此目录（不关闭文件工作台）"
            onClick={() => onOpenTerminalAtDir(pane.endpointKey, pane.path)}
          >
            <Terminal className="ic xs" />
          </button>
        )}

        <button
          type="button"
          className="mini"
          title="刷新目录 (⌘/Ctrl+R)"
          onClick={() => void onLoadPane(side, pane.endpointKey, pane.path, { historyMode: "none" })}
        >
          <RefreshCw className="ic xs" />
        </button>
      </div>

      {pane.inlineCreateKind && (
        <div className="fs-inline-add">
          {pane.inlineCreateKind === "file" ? (
            <FilePlus className="ic xs muted" />
          ) : (
            <FolderPlus className="ic xs muted" />
          )}
          <input
            autoFocus
            placeholder={
              pane.inlineCreateKind === "file"
                ? "输入新文件名，回车创建（如 run.sh / params.yaml）…"
                : "输入新目录名，回车创建…"
            }
            value={pane.inlineCreateName}
            onChange={(e) => setPane((p) => ({ ...p, inlineCreateName: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setPane((p) => ({ ...p, inlineCreateKind: null, inlineCreateName: "" }));
              }
              if (e.key === "Enter" && pane.inlineCreateName.trim()) {
                e.preventDefault();
                void submitInlineCreate();
              }
            }}
          />
          <button
            type="button"
            className="btn xs primary"
            disabled={!pane.inlineCreateName.trim()}
            onClick={() => void submitInlineCreate()}
          >
            创建
          </button>
          <button
            type="button"
            className="mini"
            title="取消 (Esc)"
            onClick={() =>
              setPane((p) => ({ ...p, inlineCreateKind: null, inlineCreateName: "" }))
            }
          >
            <X className="ic xs" />
          </button>
        </div>
      )}

      {/* Calm 26px sortable column header with tri-state Select All */}
      <div className="fs-thead" role="row">
        <button
          type="button"
          className="fs-thead-cb"
          disabled={visibleEntries.length === 0}
          title={allVisibleSelected ? "取消全选" : "全选当前目录 (⌘/Ctrl+A)"}
          onClick={toggleSelectAll}
        >
          <span
            className={`cb ${allVisibleSelected || someVisibleSelected ? "on" : ""}`}
          >
            {allVisibleSelected ? (
              <Check className="ic xs" />
            ) : someVisibleSelected ? (
              <Minus className="ic xs" />
            ) : null}
          </span>
        </button>

        <button
          type="button"
          className={`fs-sort-btn ${sort.field === "name" ? "is-on" : ""}`}
          onClick={() => onToggleSort("name")}
        >
          <span>名称</span>
          {sort.field === "name" &&
            (sort.dir === "asc" ? (
              <ArrowUp className="ic xs fs-sort-ic" />
            ) : (
              <ArrowDown className="ic xs fs-sort-ic" />
            ))}
        </button>

        <button
          type="button"
          className={`fs-sort-btn is-right ${sort.field === "size" ? "is-on" : ""}`}
          onClick={() => onToggleSort("size")}
        >
          {sort.field === "size" &&
            (sort.dir === "asc" ? (
              <ArrowUp className="ic xs fs-sort-ic" />
            ) : (
              <ArrowDown className="ic xs fs-sort-ic" />
            ))}
          <span>大小</span>
        </button>

        <button
          type="button"
          className={`fs-sort-btn is-right ${sort.field === "mtime" ? "is-on" : ""}`}
          onClick={() => onToggleSort("mtime")}
        >
          {sort.field === "mtime" &&
            (sort.dir === "asc" ? (
              <ArrowUp className="ic xs fs-sort-ic" />
            ) : (
              <ArrowDown className="ic xs fs-sort-ic" />
            ))}
          <span>修改时间</span>
        </button>
      </div>

      <div
        ref={listRef}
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
            const isCutThis = Boolean(
              clipboard?.mode === "cut" &&
                clipboard.endpointKey === pane.endpointKey &&
                clipboard.paths.includes(entry.path),
            );
            const isDraggingThis = Boolean(
              dragUi?.active &&
                dragUi.fromSide === side &&
                dragUi.paths.includes(entry.path),
            );
            const isDropFolder = Boolean(
              entry.isDir &&
                ((dragUi?.active &&
                  dragUi.targetSide === side &&
                  dragUi.targetDir === entry.path) ||
                  (osDropUi &&
                    osDropUi.targetSide === side &&
                    osDropUi.targetDir === entry.path)),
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
                data-fs-path={entry.path}
                data-fs-drop-dir={entry.isDir ? entry.path : undefined}
                data-fs-drop-name={entry.isDir ? entry.name : undefined}
                onPointerDown={(e) => handleRowPointerDown(entry, e)}
                onClick={(e) => handleRowClick(entry, e)}
                onDoubleClick={(e) => handleRowDoubleClick(entry, e)}
                onContextMenu={(e) => onOpenContextMenu(side, e, entry)}
                className={`fs-row ${checked ? "is-sel" : ""} ${
                  isCutThis ? "is-cut" : ""
                } ${isDraggingThis ? "is-dragging" : ""} ${
                  isDropFolder ? "is-drop-dir" : ""
                }`}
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
                  {entry.isSymlink && (
                    <span className="fs-symlink-tag" title="符号链接（软链）· 右键查看属性与指向目标">
                      <Link2 className="ic xs" />
                    </span>
                  )}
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

      {isOsDropTargetSide && osDropUi && (
        <div className="fs-os-drop-banner" aria-live="polite">
          <Upload className="ic xs" />
          <span>
            松开{pane.endpointKey === "local" ? "复制到" : "上传到"}
            <b>
              {endpointLabel(pane.endpointKey)}
              {osDropUi.targetDirName ? ` / ${osDropUi.targetDirName}` : ` · ${pane.path}`}
            </b>
            {osDropUi.fileCount > 0 ? `（${osDropUi.fileCount} 项）` : ""}
          </span>
        </div>
      )}

      {/* Calm fixed-height status bar (zero layout jump on single select; inline batch actions only on multi-select) */}
      <div className="fs-status">
        {selectedPaths.length === 0 ? (
          <>
            <span>共 {visibleEntries.length} 项</span>
            {clipboard && (clipboard.mode === "copy" || clipboard.endpointKey === pane.endpointKey) ? (
              <span className="fs-status-acts">
                <button
                  type="button"
                  className="btn xs soft"
                  title="粘贴到当前目录 (⌘/Ctrl+V)"
                  onClick={() => onPasteClipboard(side)}
                >
                  {clipboard.mode === "cut" ? "移动" : "粘贴"} {clipboard.paths.length} 项到此
                </button>
                <button
                  type="button"
                  className="mini"
                  title="清空剪贴板"
                  onClick={onClearClipboard}
                >
                  <X className="ic xs" />
                </button>
              </span>
            ) : (
              <span className="fs-status-hint">右键操作 · 拖动互传或移入子目录</span>
            )}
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
