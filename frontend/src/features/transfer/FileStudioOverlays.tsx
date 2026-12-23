import type React from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Archive,
  PackageOpen,
  ArrowLeft,
  ArrowRight,
  CheckSquare,
  ClipboardPaste,
  Copy,
  CopyPlus,
  Eye,
  EyeOff,
  FilePlus,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Pencil,
  RefreshCw,
  Scissors,
  Send,
  Shield,
  Terminal,
  TextCursorInput,
  Trash2,
  X,
} from "lucide-react";
import { writeClipboardText } from "../../core/clipboard";
import { api, extractErrorMessage } from "../../core/ipc";
import { ModalDialog } from "../../core/ModalDialog";
import type { FileEndpoint, FileEntry } from "../../core/types";
import { formatTransferSize } from "./transferFormat";
import {
  formatShortDirPath,
  formatShortMtime,
  getRevealInOsLabel,
  isArchiveName,
  joinDir,
  makeEndpoint,
  type ConflictModalState,
  type DeleteModalState,
  type FileClipboardState,
  type FileContextMenuState,
  type FileDragState,
  type PaneSide,
  type PaneState,
  type RenameModalState,
} from "./fileStudioHelpers";

export interface FileStudioOverlaysProps {
  left: PaneState;
  right: PaneState;
  setLeft: React.Dispatch<React.SetStateAction<PaneState>>;
  setRight: React.Dispatch<React.SetStateAction<PaneState>>;
  showHidden: boolean;
  ctxMenu: FileContextMenuState | null;
  setCtxMenu: React.Dispatch<React.SetStateAction<FileContextMenuState | null>>;
  deleteModal: DeleteModalState | null;
  setDeleteModal: React.Dispatch<React.SetStateAction<DeleteModalState | null>>;
  renameModal: RenameModalState | null;
  setRenameModal: React.Dispatch<React.SetStateAction<RenameModalState | null>>;
  conflictModal: ConflictModalState | null;
  setConflictModal: React.Dispatch<React.SetStateAction<ConflictModalState | null>>;
  onConfirmConflict: (
    modal: ConflictModalState,
    paths: string[],
    overwrite: boolean,
  ) => Promise<void>;
  dragUi: FileDragState | null;
  clipboard: FileClipboardState | null;
  endpointLabel: (key: string) => string;
  onLoadPane: (
    side: PaneSide,
    endpointKey: string,
    path: string,
    opts?: { historyMode?: "push" | "none"; selectPath?: string },
  ) => Promise<void>;
  onSelectAll: (side: PaneSide) => void;
  onDuplicatePath: (side: PaneSide, endpointKey: string, dirPath: string, path: string) => Promise<void>;
  onRevealLocal: (path: string) => Promise<void>;
  onCopyPaths: (side: PaneSide, paths: string[]) => void;
  onCutPaths: (side: PaneSide, paths: string[]) => void;
  onPasteToDir: (side: PaneSide, dstDirOverride?: string) => void;
  onOpenCompress: (side: PaneSide, paths: string[]) => void;
  onOpenProperties: (side: PaneSide, entry: FileEntry) => void;
  onTriggerTransfer: (
    from: PaneState,
    to: PaneState,
    paths: string[],
    dstDirOverride?: string,
  ) => Promise<void>;
  onOpenBroadcast: (side: PaneSide, paths: string[]) => void;
  onToggleShowHidden: () => void;
  onOpenEditor: (endpoint: FileEndpoint, deviceName: string, path: string) => void;
  onOpenPreview: (side: PaneSide, entry: FileEntry) => void;
  onExtractArchive: (endpointKey: string, archivePath: string) => Promise<void>;
  onOpenTerminalAtDir: (deviceId: string, cwd?: string) => void;
  onToast: (title: string, detail?: string, tone?: "info" | "ok" | "warn") => void;
}

export function FileStudioOverlays({
  left,
  right,
  setLeft,
  setRight,
  showHidden,
  ctxMenu,
  setCtxMenu,
  deleteModal,
  setDeleteModal,
  renameModal,
  setRenameModal,
  conflictModal,
  setConflictModal,
  onConfirmConflict,
  dragUi,
  clipboard,
  endpointLabel,
  onLoadPane,
  onSelectAll,
  onDuplicatePath,
  onRevealLocal,
  onCopyPaths,
  onCutPaths,
  onPasteToDir,
  onOpenCompress,
  onOpenProperties,
  onTriggerTransfer,
  onOpenBroadcast,
  onToggleShowHidden,
  onOpenEditor,
  onOpenPreview,
  onExtractArchive,
  onOpenTerminalAtDir,
  onToast,
}: FileStudioOverlaysProps) {
  const submitRename = async (closeIfUnchanged: boolean) => {
    if (!renameModal || renameModal.busy) return;
    const nextName = renameModal.draft.trim();
    if (!nextName || nextName === renameModal.entry.name) {
      if (closeIfUnchanged) setRenameModal(null);
      return;
    }
    if (nextName.includes("/") || nextName.includes("\\")) {
      onToast("名称无效", "文件名不能包含路径分隔符", "warn");
      return;
    }
    const modal = renameModal;
    const newPath = joinDir(modal.dirPath, nextName);
    setRenameModal({ ...modal, busy: true });
    try {
      await api.renameFile(makeEndpoint(modal.endpointKey), modal.entry.path, newPath);
      setRenameModal(null);
      await onLoadPane(modal.side, modal.endpointKey, modal.dirPath, {
        historyMode: "none",
        selectPath: newPath,
      });
      onToast("重命名成功", `${modal.entry.name} → ${nextName}`, "ok");
    } catch (err) {
      setRenameModal(null);
      onToast("重命名失败", extractErrorMessage(err), "warn");
    }
  };

  return (
    <>
      {/* Right-click Context Menu (row actions + empty-area actions; destructive Delete opens centered modal) */}
      {ctxMenu &&
        createPortal(
          (() => {
            const pane = ctxMenu.side === "left" ? left : right;
            const other = ctxMenu.side === "left" ? right : left;
            const setter = ctxMenu.side === "left" ? setLeft : setRight;
            const singleEntry = ctxMenu.paths.length === 1 ? ctxMenu.entry : null;
            const dirLabel = ctxMenu.side === "left" ? "传输到右侧" : "传输到左侧";
            const isMac =
              typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
            const modKey = isMac ? "⌘" : "Ctrl+";
            const canPasteHere = Boolean(
              clipboard &&
                (clipboard.mode === "copy" || clipboard.endpointKey === pane.endpointKey),
            );
            const isSingleArchive = Boolean(
              singleEntry && !singleEntry.isDir && isArchiveName(singleEntry.name),
            );

            return (
              <div
                data-fs-ctx="true"
                className="fs-ctx"
                role="menu"
                style={{ left: ctxMenu.x, top: ctxMenu.y }}
                onContextMenu={(e) => e.preventDefault()}
              >
                {ctxMenu.entry ? (
                  <>
                    {/* Group 1: Open & Transfer */}
                    {singleEntry?.isDir && (
                      <button
                        className="fs-ctx-item"
                        onClick={() => {
                          setCtxMenu(null);
                          void onLoadPane(ctxMenu.side, pane.endpointKey, singleEntry.path);
                        }}
                      >
                        <FolderOpen className="ic xs" />
                        <span>打开目录</span>
                      </button>
                    )}

                    {singleEntry && !singleEntry.isDir && (
                      <button
                        className="fs-ctx-item"
                        onClick={() => {
                          const s = ctxMenu.side;
                          const ent = singleEntry;
                          setCtxMenu(null);
                          onOpenPreview(s, ent);
                        }}
                      >
                        <Eye className="ic xs" />
                        <span>快速预览</span>
                        <kbd className="fs-ctx-kbd">Space</kbd>
                      </button>
                    )}

                    {singleEntry && !singleEntry.isDir && singleEntry.editable && (
                      <button
                        className="fs-ctx-item"
                        onClick={() => {
                          setCtxMenu(null);
                          onOpenEditor(
                            makeEndpoint(pane.endpointKey),
                            endpointLabel(pane.endpointKey),
                            singleEntry.path,
                          );
                        }}
                      >
                        <Pencil className="ic xs" />
                        <span>在线编辑</span>
                      </button>
                    )}

                    <button
                      className="fs-ctx-item"
                      onClick={() => {
                        const paths = ctxMenu.paths;
                        setCtxMenu(null);
                        void onTriggerTransfer(pane, other, paths);
                      }}
                    >
                      {ctxMenu.side === "left" ? (
                        <ArrowRight className="ic xs" />
                      ) : (
                        <ArrowLeft className="ic xs" />
                      )}
                      <span>
                        {ctxMenu.paths.length > 1
                          ? `${dirLabel}（${ctxMenu.paths.length} 项）`
                          : dirLabel}
                      </span>
                    </button>

                    <button
                      className="fs-ctx-item"
                      onClick={() => {
                        const paths = ctxMenu.paths;
                        const side = ctxMenu.side;
                        setCtxMenu(null);
                        onOpenBroadcast(side, paths);
                      }}
                    >
                      <Send className="ic xs" />
                      <span>批量分发到多台设备…</span>
                    </button>

                    {/* Group 2: Clipboard, Archive & Organize */}
                    <div className="fs-ctx-sep" />
                    <button
                      className="fs-ctx-item"
                      onClick={() => {
                        const s = ctxMenu.side;
                        const paths = ctxMenu.paths;
                        setCtxMenu(null);
                        onCopyPaths(s, paths);
                      }}
                    >
                      <Copy className="ic xs" />
                      <span>复制</span>
                      <kbd className="fs-ctx-kbd">{modKey}C</kbd>
                    </button>

                    <button
                      className="fs-ctx-item"
                      onClick={() => {
                        const s = ctxMenu.side;
                        const paths = ctxMenu.paths;
                        setCtxMenu(null);
                        onCutPaths(s, paths);
                      }}
                    >
                      <Scissors className="ic xs" />
                      <span>剪切</span>
                      <kbd className="fs-ctx-kbd">{modKey}X</kbd>
                    </button>

                    {singleEntry?.isDir && canPasteHere && clipboard && (
                      <button
                        className="fs-ctx-item"
                        onClick={() => {
                          const s = ctxMenu.side;
                          const dir = singleEntry.path;
                          setCtxMenu(null);
                          onPasteToDir(s, dir);
                        }}
                      >
                        <ClipboardPaste className="ic xs" />
                        <span>
                          {clipboard.mode === "cut" ? "移动到此目录" : "粘贴到此目录"}（
                          {clipboard.paths.length} 项）
                        </span>
                      </button>
                    )}

                    {isSingleArchive && singleEntry ? (
                      <button
                        className="fs-ctx-item"
                        onClick={() => {
                          const target = singleEntry.path;
                          const epKey = pane.endpointKey;
                          setCtxMenu(null);
                          void onExtractArchive(epKey, target);
                        }}
                      >
                        <PackageOpen className="ic xs" />
                        <span>就地解压</span>
                      </button>
                    ) : (
                      <button
                        className="fs-ctx-item"
                        onClick={() => {
                          const s = ctxMenu.side;
                          const paths = ctxMenu.paths;
                          setCtxMenu(null);
                          onOpenCompress(s, paths);
                        }}
                      >
                        <Archive className="ic xs" />
                        <span>
                          {ctxMenu.paths.length > 1
                            ? `打包压缩所选 ${ctxMenu.paths.length} 项…`
                            : "打包压缩…"}
                        </span>
                      </button>
                    )}

                    {singleEntry && (
                      <>
                        <button
                          className="fs-ctx-item"
                          onClick={() => {
                            const s = ctxMenu.side;
                            const epKey = pane.endpointKey;
                            const dirPath = pane.path;
                            const targetPath = singleEntry.path;
                            setCtxMenu(null);
                            void onDuplicatePath(s, epKey, dirPath, targetPath);
                          }}
                        >
                          <CopyPlus className="ic xs" />
                          <span>创建副本</span>
                        </button>
                        <button
                          className="fs-ctx-item"
                          onClick={() => {
                            const s = ctxMenu.side;
                            setCtxMenu(null);
                            setRenameModal({
                              side: s,
                              endpointKey: pane.endpointKey,
                              dirPath: pane.path,
                              entry: singleEntry,
                              draft: singleEntry.name,
                              busy: false,
                            });
                          }}
                        >
                          <TextCursorInput className="ic xs" />
                          <span>重命名…</span>
                          <kbd className="fs-ctx-kbd">F2</kbd>
                        </button>

                        {/* Group 3: Path, OS Reveal & Properties Inspector */}
                        <div className="fs-ctx-sep" />
                        <button
                          className="fs-ctx-item"
                          onClick={() => {
                            const p = singleEntry.path;
                            setCtxMenu(null);
                            void writeClipboardText(p)
                              .then(() => onToast("已复制路径", p, "ok"))
                              .catch(() => onToast("复制失败", "剪贴板权限受限", "warn"));
                          }}
                        >
                          <Copy className="ic xs" />
                          <span>复制路径</span>
                        </button>
                        {pane.endpointKey === "local" && (
                          <button
                            className="fs-ctx-item"
                            onClick={() => {
                              const p = singleEntry.path;
                              setCtxMenu(null);
                              void onRevealLocal(p);
                            }}
                          >
                            <FolderSearch className="ic xs" />
                            <span>{getRevealInOsLabel()}</span>
                          </button>
                        )}
                        <button
                          className="fs-ctx-item"
                          onClick={() => {
                            const s = ctxMenu.side;
                            setCtxMenu(null);
                            onOpenProperties(s, singleEntry);
                          }}
                        >
                          <Shield className="ic xs" />
                          <span>属性与权限…</span>
                          <kbd className="fs-ctx-kbd">{modKey}I</kbd>
                        </button>
                      </>
                    )}

                    {/* Group 4: Destructive */}
                    <div className="fs-ctx-sep" />
                    <button
                      className="fs-ctx-item danger"
                      onClick={() => {
                        const paths = ctxMenu.paths;
                        const s = ctxMenu.side;
                        const entriesMap = new Map(pane.entries.map((it) => [it.path, it]));
                        const names = paths.map((p) => entriesMap.get(p)?.name || p);
                        const hasDir = paths.some((p) => entriesMap.get(p)?.isDir);
                        setCtxMenu(null);
                        setDeleteModal({
                          side: s,
                          endpointKey: pane.endpointKey,
                          endpointLabel: endpointLabel(pane.endpointKey),
                          dirPath: pane.path,
                          paths,
                          names,
                          hasDir,
                          busy: false,
                        });
                      }}
                    >
                      <Trash2 className="ic xs" />
                      <span>
                        {ctxMenu.paths.length > 1
                          ? `删除所选 ${ctxMenu.paths.length} 项…`
                          : "删除…"}
                      </span>
                    </button>
                  </>
                ) : (
                  <>
                    {canPasteHere && clipboard && (
                      <>
                        <button
                          className="fs-ctx-item"
                          onClick={() => {
                            const s = ctxMenu.side;
                            setCtxMenu(null);
                            onPasteToDir(s);
                          }}
                        >
                          <ClipboardPaste className="ic xs" />
                          <span>
                            {clipboard.mode === "cut" ? "移动到此目录" : "粘贴到此目录"}（
                            {clipboard.paths.length} 项）
                          </span>
                          <kbd className="fs-ctx-kbd">{modKey}V</kbd>
                        </button>
                        <div className="fs-ctx-sep" />
                      </>
                    )}
                    <button
                      className="fs-ctx-item"
                      onClick={() => {
                        setCtxMenu(null);
                        setter((p) => ({
                          ...p,
                          inlineCreateKind: "file",
                          inlineCreateName: "",
                        }));
                      }}
                    >
                      <FilePlus className="ic xs" />
                      <span>新建文件</span>
                    </button>
                    <button
                      className="fs-ctx-item"
                      onClick={() => {
                        setCtxMenu(null);
                        setter((p) => ({
                          ...p,
                          inlineCreateKind: "folder",
                          inlineCreateName: "",
                        }));
                      }}
                    >
                      <FolderPlus className="ic xs" />
                      <span>新建文件夹</span>
                    </button>
                    {pane.entries.length > 0 && (
                      <button
                        className="fs-ctx-item"
                        onClick={() => {
                          const s = ctxMenu.side;
                          setCtxMenu(null);
                          onSelectAll(s);
                        }}
                      >
                        <CheckSquare className="ic xs" />
                        <span>全选当前目录</span>
                        <kbd className="fs-ctx-kbd">{modKey}A</kbd>
                      </button>
                    )}
                    <button
                      className="fs-ctx-item"
                      onClick={() => {
                        const s = ctxMenu.side;
                        setCtxMenu(null);
                        void onLoadPane(s, pane.endpointKey, pane.path, { historyMode: "none" });
                      }}
                    >
                      <RefreshCw className="ic xs" />
                      <span>刷新目录</span>
                      <kbd className="fs-ctx-kbd">{modKey}R</kbd>
                    </button>
                    {pane.endpointKey === "local" ? (
                      <button
                        className="fs-ctx-item"
                        onClick={() => {
                          const dir = pane.path;
                          setCtxMenu(null);
                          void onRevealLocal(dir);
                        }}
                      >
                        <FolderSearch className="ic xs" />
                        <span>{getRevealInOsLabel()}</span>
                      </button>
                    ) : (
                      <button
                        className="fs-ctx-item"
                        onClick={() => {
                          setCtxMenu(null);
                          onOpenTerminalAtDir(pane.endpointKey, pane.path);
                        }}
                      >
                        <Terminal className="ic xs" />
                        <span>在此目录打开终端</span>
                      </button>
                    )}
                    <div className="fs-ctx-sep" />
                    <button
                      className="fs-ctx-item"
                      onClick={() => {
                        setCtxMenu(null);
                        onToggleShowHidden();
                      }}
                    >
                      {showHidden ? <EyeOff className="ic xs" /> : <Eye className="ic xs" />}
                      <span>{showHidden ? "隐藏 . 开头文件" : "显示隐藏文件"}</span>
                    </button>
                  </>
                )}
              </div>
            );
          })(),
          document.body,
        )}

      {/* Independent Centered Delete Confirmation Modal */}
      {deleteModal && (
        <ModalDialog
          open
          portal
          canDismiss={!deleteModal.busy}
          onClose={() => setDeleteModal(null)}
          style={{ maxWidth: 440 }}
          ariaLabel="确认永久删除"
        >
              <div className="modal-h">
                <h3 style={{ color: "var(--err)" }}>
                  <AlertTriangle className="ic sm" /> 确认永久删除
                </h3>
                <button
                  className="icon-btn sm"
                  disabled={deleteModal.busy}
                  onClick={() => setDeleteModal(null)}
                >
                  <X className="ic sm" />
                </button>
              </div>
              <div className="modal-b">
                <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6 }}>
                  即将从 <b>{deleteModal.endpointLabel}</b> 永久删除{" "}
                  <b>{deleteModal.paths.length}</b> 项内容：
                </p>
                <div className="fs-del-list">
                  {deleteModal.paths.slice(0, 6).map((p) => (
                    <code key={p}>{p}</code>
                  ))}
                  {deleteModal.paths.length > 6 && (
                    <span className="muted">… 等共 {deleteModal.paths.length} 项</span>
                  )}
                </div>
                <p
                  style={{
                    margin: "10px 0 0",
                    fontSize: 12,
                    color: "var(--err)",
                  }}
                >
                  {deleteModal.hasDir
                    ? "此操作不可恢复，包含的文件夹及其内部全部文件将被递归删除。"
                    : "此操作将直接删除文件且不可恢复，请仔细确认。"}
                </p>
              </div>
              <div className="modal-f">
                <span className="grow" />
                <button
                  className="btn"
                  autoFocus
                  disabled={deleteModal.busy}
                  onClick={() => setDeleteModal(null)}
                >
                  取消
                </button>
                <button
                  className="btn primary"
                  style={{ background: "var(--err)", borderColor: "var(--err)" }}
                  disabled={deleteModal.busy}
                  onClick={async () => {
                    const modal = deleteModal;
                    setDeleteModal({ ...modal, busy: true });
                    try {
                      await api.deleteFiles(makeEndpoint(modal.endpointKey), modal.paths);
                      setDeleteModal(null);
                      await onLoadPane(modal.side, modal.endpointKey, modal.dirPath);
                      onToast(
                        "已删除",
                        modal.paths.length > 1
                          ? `共删除 ${modal.paths.length} 项`
                          : modal.names[0],
                        "info",
                      );
                    } catch (err) {
                      setDeleteModal(null);
                      onToast("删除失败", extractErrorMessage(err), "warn");
                    }
                  }}
                >
                  <Trash2 className="ic xs" />{" "}
                  {deleteModal.busy ? "删除中…" : "确认永久删除"}
                </button>
              </div>
        </ModalDialog>
      )}

      {/* Centered Rename Modal */}
      {renameModal && (
        <ModalDialog
          open
          portal
          canDismiss={!renameModal.busy}
          onClose={() => setRenameModal(null)}
          style={{ maxWidth: 420 }}
          ariaLabel="重命名"
        >
              <div className="modal-h">
                <h3>
                  <TextCursorInput className="ic sm" /> 重命名
                </h3>
                <button
                  className="icon-btn sm"
                  disabled={renameModal.busy}
                  onClick={() => setRenameModal(null)}
                >
                  <X className="ic sm" />
                </button>
              </div>
              <div className="modal-b">
                <label className="field">
                  <span>新名称</span>
                  <input
                    autoFocus
                    value={renameModal.draft}
                    onChange={(e) =>
                      setRenameModal({ ...renameModal, draft: e.target.value })
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Escape" && !renameModal.busy) {
                        setRenameModal(null);
                      } else if (e.key === "Enter" && !renameModal.busy) {
                        void submitRename(true);
                      }
                    }}
                  />
                </label>
              </div>
              <div className="modal-f">
                <span className="grow" />
                <button
                  className="btn"
                  disabled={renameModal.busy}
                  onClick={() => setRenameModal(null)}
                >
                  取消
                </button>
                <button
                  className="btn primary"
                  disabled={
                    renameModal.busy ||
                    !renameModal.draft.trim() ||
                    renameModal.draft.trim() === renameModal.entry.name
                  }
                  onClick={() => void submitRename(false)}
                >
                  {renameModal.busy ? "保存中…" : "确认重命名"}
                </button>
              </div>
        </ModalDialog>
      )}

      {/* Centered Transfer / Move / Copy Conflict Confirmation Modal */}
      {conflictModal && (() => {
        const isSameEndpoint = conflictModal.operation.kind === "same-endpoint";
        const isMoveOp =
          conflictModal.operation.kind === "same-endpoint" && conflictModal.operation.isMove;
        const actionVerb = isSameEndpoint ? (isMoveOp ? "移动" : "复制") : "传";
        const isSameContent = (c: (typeof conflictModal.conflicts)[number]) =>
          c.contentCheck === "same-full" || c.contentCheck === "same-sampled";
        const identicalCount = conflictModal.conflicts.filter(isSameContent).length;
        const pendingCheckCount = conflictModal.conflicts.filter(
          (c) => c.contentCheck === "pending",
        ).length;
        const allIdenticalOnly =
          pendingCheckCount === 0 &&
          conflictModal.nonConflictPaths.length === 0 &&
          identicalCount === conflictModal.conflicts.length &&
          identicalCount > 0;
        const diffConflictPaths = conflictModal.conflicts
          .filter((c) => !isSameContent(c))
          .map((c) => c.path);
        const onlyChangedPaths = [...conflictModal.nonConflictPaths, ...diffConflictPaths];
        const canSkipIdentical =
          identicalCount > 0 &&
          onlyChangedPaths.length > 0 &&
          onlyChangedPaths.length < conflictModal.allPaths.length;
        const singleIsDir =
          conflictModal.allPaths.length === 1 && conflictModal.conflicts[0]?.dstIsDir;

        return (
          <ModalDialog
            open
            portal
            canDismiss={!conflictModal.busy}
            onClose={() => setConflictModal(null)}
            style={{ maxWidth: 520 }}
            ariaLabel="目标位置已存在同名项"
          >
            <div className="modal-h">
              <h3 style={{ color: "var(--warn)" }}>
                <AlertTriangle className="ic sm" /> 目标位置已存在同名项
              </h3>
              <button
                className="icon-btn sm"
                disabled={conflictModal.busy}
                onClick={() => setConflictModal(null)}
              >
                <X className="ic sm" />
              </button>
            </div>
            <div className="modal-b">
              <p style={{ margin: "0 0 10px", fontSize: 12.5, lineHeight: 1.55 }}>
                目标 <b>{conflictModal.toLabel}</b> 的目录{" "}
                <code className="fs-conflict-dir">{conflictModal.targetDir}</code> 中已存在{" "}
                <b>{conflictModal.conflicts.length}</b> 个同名项，是否覆盖？
              </p>

              {conflictModal.skippedActiveNames.length > 0 && (
                <p className="fs-conflict-note">
                  已自动跳过 {conflictModal.skippedActiveNames.length} 个正在传输中的重复项
                </p>
              )}

              {allIdenticalOnly && (
                <p className="fs-conflict-same-banner">
                  快速指纹校验一致：源与目标文件内容相同，无需重复覆盖。
                </p>
              )}

              <div className="fs-conflict-list">
                {conflictModal.conflicts.slice(0, 8).map((item) => {
                  const typeMismatch = item.srcIsDir !== item.dstIsDir;
                  const srcNewer =
                    !typeMismatch &&
                    !item.dstIsDir &&
                    item.srcMtime !== null &&
                    item.dstMtime !== null &&
                    item.srcMtime > item.dstMtime + 1;
                  const dstNewer =
                    !typeMismatch &&
                    !item.dstIsDir &&
                    item.srcMtime !== null &&
                    item.dstMtime !== null &&
                    item.dstMtime > item.srcMtime + 1;
                  const sizeDiff =
                    !typeMismatch &&
                    !item.dstIsDir &&
                    item.srcSize !== null &&
                    item.dstSize !== null &&
                    item.srcSize !== item.dstSize;
                  const srcTime = formatShortMtime(item.srcMtime);
                  const dstTime = formatShortMtime(item.dstMtime);

                  const badge = (() => {
                    if (typeMismatch) return null;
                    if (item.contentCheck === "pending") {
                      return <span className="fs-conflict-badge">校验内容…</span>;
                    }
                    if (item.contentCheck === "same-full") {
                      return (
                        <span
                          className="fs-conflict-badge is-ok"
                          title="两端完整 SHA-256 校验一致"
                        >
                          内容一致
                        </span>
                      );
                    }
                    if (item.contentCheck === "same-sampled") {
                      return (
                        <span
                          className="fs-conflict-badge is-ok"
                          title="两端大小及头+中+尾三段 64KB 采样 SHA-256 一致"
                        >
                          内容一致 · 快速校验
                        </span>
                      );
                    }
                    if (item.contentCheck === "diff") {
                      const detail = sizeDiff
                        ? "内容不同"
                        : dstNewer
                          ? "内容不同 · 目标较新"
                          : srcNewer
                            ? "内容不同 · 源较新"
                            : "内容不同";
                      return <span className="fs-conflict-badge is-warn">{detail}</span>;
                    }
                    if (dstNewer) {
                      return <span className="fs-conflict-badge is-warn">目标较新</span>;
                    }
                    if (srcNewer) {
                      return <span className="fs-conflict-badge">源较新</span>;
                    }
                    return null;
                  })();

                  return (
                    <div key={item.path} className="fs-conflict-row">
                      <div className="fs-conflict-main">
                        <span className="tag">{item.dstIsDir ? "目录" : "文件"}</span>
                        <code className="fs-conflict-name" title={item.name}>
                          {item.name}
                        </code>
                        {badge}
                      </div>
                      <div className="fs-conflict-meta">
                        {typeMismatch ? (
                          <span className="fs-conflict-warn">
                            类型冲突：源为{item.srcIsDir ? "目录" : "文件"}，目标为
                            {item.dstIsDir ? "目录" : "文件"}
                          </span>
                        ) : item.dstIsDir ? (
                          <span>目标同名目录将被整体替换</span>
                        ) : (
                          <span>
                            源 {item.srcSize !== null ? formatTransferSize(item.srcSize) : "-"}
                            {srcTime ? ` (${srcTime})` : ""} → 目标{" "}
                            {item.dstSize !== null ? formatTransferSize(item.dstSize) : "-"}
                            {dstTime ? ` (${dstTime})` : ""}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
                {conflictModal.conflicts.length > 8 && (
                  <span className="muted" style={{ fontSize: 11.5 }}>
                    … 等共 {conflictModal.conflicts.length} 个同名项
                  </span>
                )}
              </div>
            </div>
            <div className="modal-f">
              <button
                className={allIdenticalOnly ? "btn primary" : "btn"}
                autoFocus
                disabled={conflictModal.busy}
                onClick={() => setConflictModal(null)}
              >
                {allIdenticalOnly ? "无需覆盖" : "取消"}
              </button>
              <span className="grow" />
              {canSkipIdentical ? (
                <button
                  className="btn primary"
                  disabled={conflictModal.busy}
                  onClick={async () => {
                    const m = conflictModal;
                    setConflictModal({ ...m, busy: true });
                    await onConfirmConflict(m, onlyChangedPaths, true);
                    setConflictModal(null);
                  }}
                >
                  仅{actionVerb}差异项 ({onlyChangedPaths.length} 项)
                </button>
              ) : (
                conflictModal.nonConflictPaths.length > 0 && (
                  <button
                    className="btn"
                    disabled={conflictModal.busy}
                    onClick={async () => {
                      const m = conflictModal;
                      setConflictModal({ ...m, busy: true });
                      await onConfirmConflict(m, m.nonConflictPaths, false);
                      setConflictModal(null);
                    }}
                  >
                    跳过同名（{actionVerb}其余 {conflictModal.nonConflictPaths.length} 项）
                  </button>
                )
              )}
              <button
                className={allIdenticalOnly || canSkipIdentical ? "btn" : "btn primary"}
                disabled={conflictModal.busy}
                onClick={async () => {
                  const m = conflictModal;
                  setConflictModal({ ...m, busy: true });
                  await onConfirmConflict(m, m.allPaths, true);
                  setConflictModal(null);
                }}
              >
                {conflictModal.busy
                  ? isSameEndpoint
                    ? isMoveOp
                      ? "移动中…"
                      : "复制中…"
                    : "提交中…"
                  : allIdenticalOnly
                    ? isMoveOp
                      ? "仍要移动覆盖"
                      : "仍要覆盖"
                    : conflictModal.allPaths.length > 1
                      ? `全部覆盖 (${conflictModal.allPaths.length} 项)`
                      : singleIsDir
                        ? "覆盖目标目录"
                        : "覆盖目标文件"}
              </button>
            </div>
          </ModalDialog>
        );
      })()}

      {/* Pointer Drag Ghost */}
      {dragUi?.active &&
        createPortal(
          <div
            className="fs-drag-ghost"
            style={{ left: dragUi.x + 14, top: dragUi.y + 12 }}
          >
            <span>{dragUi.label}</span>
            {dragUi.targetSide && (
              <em>
                →{" "}
                {dragUi.targetSide === dragUi.fromSide && dragUi.targetDirName
                  ? `移动到 ${dragUi.targetDirName}/`
                  : dragUi.targetDirName
                    ? `放入 ${dragUi.targetDirName}/`
                    : `放到当前目录 ${formatShortDirPath(
                        dragUi.targetSide === "right" ? right.path : left.path,
                      )}`}
              </em>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
