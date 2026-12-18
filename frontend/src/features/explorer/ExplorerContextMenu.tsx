import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Columns2,
  Copy,
  Download,
  Eye,
  FileText,
  FolderOpen,
  Pencil,
  RefreshCw,
  Star,
  Terminal,
} from "lucide-react";
import type { FileEntry } from "../../core/types";
import { parentDirPath } from "../transfer/fileStudioHelpers";

export type ExplorerContextMenuState =
  | {
      kind: "file";
      x: number;
      y: number;
      entry: FileEntry;
      previewable: boolean;
      editable: boolean;
      isGz: boolean;
    }
  | {
      kind: "dir";
      x: number;
      y: number;
      entry: FileEntry;
      isBookmarked: boolean;
      dirDate: string | null;
      dayZipPaths?: string[];
    }
  | {
      kind: "blank";
      x: number;
      y: number;
      dirPath: string;
      isBookmarked: boolean;
    };

interface ExplorerContextMenuProps {
  menu: ExplorerContextMenuState;
  isLocalDevice?: boolean;
  onClose: () => void;
  onQuickLook: (entry: FileEntry) => void;
  onOpenSplitCompare: (entry: FileEntry) => void;
  onEditFile: (path: string) => void;
  onOpenInFileStudio: (dirPath: string, selectPath?: string) => void;
  onOpenInTerminal: (dirPath: string) => void;
  onCopyText: (text: string, label: string) => void;
  onDownloadFile: (remotePath: string, fileName: string) => void;
  onDownloadDay: (date: string, paths: string[]) => void;
  onBookmarkDir: (dirPath: string) => void;
  onRefresh: () => void;
}

export function ExplorerContextMenu({
  menu,
  isLocalDevice = false,
  onClose,
  onQuickLook,
  onOpenSplitCompare,
  onEditFile,
  onOpenInFileStudio,
  onOpenInTerminal,
  onCopyText,
  onDownloadFile,
  onDownloadDay,
  onBookmarkDir,
  onRefresh,
}: ExplorerContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(menu.x, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(menu.y, window.innerHeight - rect.height - pad));
    setPos({ left, top });
  }, [menu]);

  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
    const onDown = (e: PointerEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = Array.from(
          ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
        );
        if (items.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
          const nextIdx =
            e.key === "ArrowDown"
              ? curIdx < 0
                ? 0
                : (curIdx + 1) % items.length
              : curIdx <= 0
                ? items.length - 1
                : curIdx - 1;
          items[nextIdx]?.focus();
          return;
        }
      }
      if (
        (e.key === "Enter" || e.key === " ") &&
        ref.current?.contains(e.target as Node) &&
        (e.target as HTMLElement | null)?.getAttribute("role") === "menuitem"
      ) {
        e.stopPropagation();
        return;
      }
      // Block background shortcuts (e.g. FileStudio Enter/Delete/Paste) while menu is open
      e.preventDefault();
      e.stopPropagation();
    };
    const onDismiss = () => onCloseRef.current();
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onDismiss);
    window.addEventListener("blur", onDismiss);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onDismiss);
      window.removeEventListener("blur", onDismiss);
    };
  }, []);

  const headText = menu.kind === "blank" ? menu.dirPath : menu.entry.name;
  const headTitle = menu.kind === "blank" ? menu.dirPath : menu.entry.path;

  return createPortal(
    <div
      ref={ref}
      className="ctx ex-ctx is-enter"
      style={{ left: pos.left, top: pos.top }}
      role="menu"
      data-explorer-ctx="true"
      tabIndex={-1}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="ctx-head" title={headTitle}>
        {headText}
      </div>

      {menu.kind === "file" && (
        <>
          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const entry = menu.entry;
              onClose();
              onQuickLook(entry);
            }}
          >
            <Eye className="ic xs" />
            <span>快速预览</span>
          </button>
          {(menu.previewable || (menu.editable && !menu.isGz)) && (
            <>
              {menu.previewable && (
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-item"
                  onClick={() => {
                    const entry = menu.entry;
                    onClose();
                    onOpenSplitCompare(entry);
                  }}
                >
                  <Columns2 className="ic xs" />
                  <span>分屏对比打开</span>
                </button>
              )}
              {menu.editable && !menu.isGz && (
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-item"
                  onClick={() => {
                    const path = menu.entry.path;
                    onClose();
                    onEditFile(path);
                  }}
                >
                  <Pencil className="ic xs" />
                  <span>在编辑器中修改</span>
                </button>
              )}
            </>
          )}
          <div className="ctx-sep" />

          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const targetDir = parentDirPath(menu.entry.path);
              const filePath = menu.entry.path;
              onClose();
              onOpenInFileStudio(targetDir, filePath);
            }}
          >
            <FolderOpen className="ic xs" />
            <span>在文件工作台中显示</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const targetDir = parentDirPath(menu.entry.path);
              onClose();
              onOpenInTerminal(targetDir);
            }}
          >
            <Terminal className="ic xs" />
            <span>在所在目录打开终端</span>
          </button>

          <div className="ctx-sep" />

          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const path = menu.entry.path;
              onClose();
              onCopyText(path, "完整路径");
            }}
          >
            <Copy className="ic xs" />
            <span>复制完整路径</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const name = menu.entry.name;
              onClose();
              onCopyText(name, "文件名");
            }}
          >
            <FileText className="ic xs" />
            <span>复制文件名</span>
          </button>
          {!isLocalDevice && (
            <button
              type="button"
              role="menuitem"
              className="ctx-item"
              onClick={() => {
                const { path, name } = menu.entry;
                onClose();
                onDownloadFile(path, name);
              }}
            >
              <Download className="ic xs" />
              <span>下载到本地</span>
            </button>
          )}
        </>
      )}

      {menu.kind === "dir" && (
        <>
          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const dirPath = menu.entry.path;
              onClose();
              onOpenInFileStudio(dirPath);
            }}
          >
            <FolderOpen className="ic xs" />
            <span>在文件工作台中打开</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const dirPath = menu.entry.path;
              onClose();
              onOpenInTerminal(dirPath);
            }}
          >
            <Terminal className="ic xs" />
            <span>在此目录打开终端</span>
          </button>

          <div className="ctx-sep" />

          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const dirPath = menu.entry.path;
              onClose();
              onCopyText(dirPath, "目录路径");
            }}
          >
            <Copy className="ic xs" />
            <span>复制完整路径</span>
          </button>
          {!menu.isBookmarked && (
            <button
              type="button"
              role="menuitem"
              className="ctx-item"
              onClick={() => {
                const dirPath = menu.entry.path;
                onClose();
                onBookmarkDir(dirPath);
              }}
            >
              <Star className="ic xs" />
              <span>收藏为常用目录</span>
            </button>
          )}
          {menu.dirDate && menu.dayZipPaths && menu.dayZipPaths.length > 0 && (
            <button
              type="button"
              role="menuitem"
              className="ctx-item"
              onClick={() => {
                const date = menu.dirDate!;
                const paths = menu.dayZipPaths!;
                onClose();
                onDownloadDay(date, paths);
              }}
            >
              <Download className="ic xs" />
              <span>打包下载当日日志</span>
            </button>
          )}
        </>
      )}

      {menu.kind === "blank" && (
        <>
          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const dirPath = menu.dirPath;
              onClose();
              onOpenInFileStudio(dirPath);
            }}
          >
            <FolderOpen className="ic xs" />
            <span>在文件工作台中打开当前目录</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const dirPath = menu.dirPath;
              onClose();
              onOpenInTerminal(dirPath);
            }}
          >
            <Terminal className="ic xs" />
            <span>在当前目录打开终端</span>
          </button>

          <div className="ctx-sep" />

          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              const dirPath = menu.dirPath;
              onClose();
              onCopyText(dirPath, "当前目录路径");
            }}
          >
            <Copy className="ic xs" />
            <span>复制当前目录路径</span>
          </button>
          {!menu.isBookmarked && (
            <button
              type="button"
              role="menuitem"
              className="ctx-item"
              onClick={() => {
                const dirPath = menu.dirPath;
                onClose();
                onBookmarkDir(dirPath);
              }}
            >
              <Star className="ic xs" />
              <span>收藏当前目录</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            onClick={() => {
              onClose();
              onRefresh();
            }}
          >
            <RefreshCw className="ic xs" />
            <span>刷新目录</span>
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
