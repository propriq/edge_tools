import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import {
  BookmarkPlus,
  FileText,
  Folder,
  FolderOpen,
  GripVertical,
  Navigation,
  X,
} from "lucide-react";
import type { ExplorerShortcutItem } from "../../core/fileKind";
import { Popover } from "../../core/Popover";

interface ExplorerShortcutMenuProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement>;
  onClose: () => void;
  items: readonly ExplorerShortcutItem[];
  currentPath: string;
  isAtLogRoot: boolean;
  isAtDefaultDir: boolean;
  hasSavedShortcut: boolean;
  onSelect: (item: ExplorerShortcutItem) => void;
  onReorder: (orderedKeys: string[]) => void;
  onDeleteBookmark: (bookmarkId: string) => void;
  onPinCurrentDir: () => void;
  onOpenPathEditor: () => void;
}

interface ShortcutDragSession {
  fromIdx: number;
  toIdx: number;
  startY: number;
  rowSpan: number;
  minDy: number;
  maxDy: number;
  active: boolean;
  settling: boolean;
  settleTimer?: number;
  orderSnapshot: string[];
}

interface ShortcutDragUi {
  phase: "dragging" | "settling";
  fromIdx: number;
  toIdx: number;
  dy: number;
  rowSpan: number;
}

const SETTLE_MS = 155;

/**
 * Drag-to-reorder `常用目录` Popover for FileExplorer.
 * Uses smooth WKWebView-native pointer-drag physics (live Y follow + magnetic neighbor slide
 * + zero text selection). The top-most item (#1) is marked `默认` and opens by default.
 */
export function ExplorerShortcutMenu({
  open,
  anchorRef,
  onClose,
  items,
  currentPath,
  isAtLogRoot,
  isAtDefaultDir,
  hasSavedShortcut,
  onSelect,
  onReorder,
  onDeleteBookmark,
  onPinCurrentDir,
  onOpenPathEditor,
}: ExplorerShortcutMenuProps) {
  const [dragUi, setDragUi] = useState<ShortcutDragUi | null>(null);

  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const dragRef = useRef<ShortcutDragSession | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    if (!open) {
      if (dragRef.current?.settleTimer !== undefined) {
        window.clearTimeout(dragRef.current.settleTimer);
      }
      dragRef.current = null;
      setDragUi(null);
      return undefined;
    }

    const onMove = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur || cur.settling) return;
      const rawDy = e.clientY - cur.startY;
      if (!cur.active) {
        if (Math.abs(rawDy) < 4) return;
        cur.active = true;
        suppressClickRef.current = true;
      }

      const clampedDy = Math.max(cur.minDy, Math.min(cur.maxDy, rawDy));
      const offsetSteps = Math.round(clampedDy / Math.max(1, cur.rowSpan));
      const nextTo = Math.max(
        0,
        Math.min(cur.orderSnapshot.length - 1, cur.fromIdx + offsetSteps),
      );
      cur.toIdx = nextTo;

      setDragUi({
        phase: "dragging",
        fromIdx: cur.fromIdx,
        toIdx: nextTo,
        dy: clampedDy,
        rowSpan: cur.rowSpan,
      });
    };

    const finish = (commit: boolean) => {
      const cur = dragRef.current;
      if (!cur || cur.settling) return;

      if (!cur.active) {
        dragRef.current = null;
        setDragUi(null);
        suppressClickRef.current = false;
        return;
      }

      const targetIdx = commit ? cur.toIdx : cur.fromIdx;
      const targetDy = (targetIdx - cur.fromIdx) * cur.rowSpan;
      cur.settling = true;

      setDragUi({
        phase: "settling",
        fromIdx: cur.fromIdx,
        toIdx: targetIdx,
        dy: targetDy,
        rowSpan: cur.rowSpan,
      });

      cur.settleTimer = window.setTimeout(() => {
        const snapshot = cur.orderSnapshot;
        const fromIdx = cur.fromIdx;
        dragRef.current = null;

        if (commit && targetIdx !== fromIdx) {
          const nextKeys = [...snapshot];
          const [moved] = nextKeys.splice(fromIdx, 1);
          if (moved) {
            nextKeys.splice(targetIdx, 0, moved);
            onReorder(nextKeys);
          }
        }
        setDragUi(null);
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 30);
      }, SETTLE_MS);
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      if (dragRef.current?.settleTimer !== undefined) {
        window.clearTimeout(dragRef.current.settleTimer);
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, [open, onReorder]);

  return (
    <Popover
      open={open}
      anchorRef={anchorRef}
      onClose={onClose}
      width={278}
      align="left"
    >
      <div className="pop-h ex-sc-head">
        <span className="ex-sc-title">常用目录</span>
        {items.length > 1 && (
          <span className="ex-sc-hint">拖拽排序 · 首项默认</span>
        )}
      </div>

      <div
        className={`ex-sc-list ${dragUi ? "is-reordering" : ""}`}
        onMouseDown={(e) => {
          if (!(e.target as HTMLElement).closest(".ex-sc-del")) {
            e.preventDefault();
          }
        }}
      >
        {items.map((item, idx) => {
          const isCurrent =
            (item.kind === "logRoot" && isAtLogRoot) ||
            (item.kind === "defaultDir" && isAtDefaultDir) ||
            (item.kind === "bookmark" && currentPath === item.path);

          const isDragged = dragUi !== null && dragUi.fromIdx === idx;
          const isSettling = isDragged && dragUi?.phase === "settling";

          let shiftY = 0;
          if (dragUi && !isDragged) {
            if (dragUi.fromIdx < dragUi.toIdx && idx > dragUi.fromIdx && idx <= dragUi.toIdx) {
              shiftY = -dragUi.rowSpan;
            } else if (
              dragUi.fromIdx > dragUi.toIdx &&
              idx >= dragUi.toIdx &&
              idx < dragUi.fromIdx
            ) {
              shiftY = dragUi.rowSpan;
            }
          }

          const rowStyle: CSSProperties | undefined = isDragged
            ? ({ ["--sc-dy" as string]: `${dragUi.dy}px` } as CSSProperties)
            : shiftY !== 0
              ? ({ ["--sc-shift" as string]: `${shiftY}px` } as CSSProperties)
              : undefined;

          return (
            <div
              key={item.key}
              ref={(el) => {
                if (el) rowRefs.current.set(idx, el);
                else rowRefs.current.delete(idx);
              }}
              style={rowStyle}
              className={`pop-item ex-sc-row ${isCurrent ? "is-on" : ""} ${
                isDragged && !isSettling ? "is-dragging" : ""
              } ${isSettling ? "is-settling" : ""} ${
                shiftY !== 0 ? "is-shifted" : ""
              }`}
              onPointerDown={(e) => {
                if (e.button !== 0 || items.length < 2 || dragRef.current) return;
                if ((e.target as HTMLElement).closest(".ex-sc-del")) return;
                e.preventDefault();

                const r0 = rowRefs.current.get(0)?.getBoundingClientRect();
                const r1 = rowRefs.current.get(1)?.getBoundingClientRect();
                const curRect = rowRefs.current.get(idx)?.getBoundingClientRect();
                const measuredSpan =
                  r0 && r1 ? Math.max(24, r1.top - r0.top) : (curRect?.height ?? 32) + 2;

                dragRef.current = {
                  fromIdx: idx,
                  toIdx: idx,
                  startY: e.clientY,
                  rowSpan: measuredSpan,
                  minDy: -idx * measuredSpan - 3,
                  maxDy: (items.length - 1 - idx) * measuredSpan + 3,
                  active: false,
                  settling: false,
                  orderSnapshot: items.map((it) => it.key),
                };
              }}
              onClick={() => {
                if (suppressClickRef.current) return;
                onClose();
                onSelect(item);
              }}
              title={`${item.path}\n点击跳转${items.length > 1 ? " · 按住上下拖动排序（最顶部为默认打开目录）" : ""}`}
            >
              {items.length > 1 && (
                <GripVertical className="ex-sc-grip" aria-hidden="true" />
              )}
              {item.kind === "logRoot" ? (
                <FileText className="ic xs" />
              ) : item.kind === "defaultDir" ? (
                <FolderOpen className="ic xs" />
              ) : (
                <Folder className="ic xs" />
              )}
              <span className="ex-sc-lbl">{item.label}</span>
              {idx === 0 && <em className="ex-sc-def">默认</em>}
              <code className="ex-sc-path">{item.path}</code>
              {item.kind === "bookmark" && item.bookmarkId && (
                <button
                  type="button"
                  className="ex-sc-del"
                  title="移除此收藏目录"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteBookmark(item.bookmarkId!);
                  }}
                >
                  <X className="ic xs" />
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="pop-sep" />
      {!hasSavedShortcut && currentPath && (
        <button
          type="button"
          className="pop-item"
          onClick={() => {
            onClose();
            onPinCurrentDir();
          }}
        >
          <BookmarkPlus className="ic xs" />
          <span>收藏当前目录</span>
        </button>
      )}
      <button
        type="button"
        className="pop-item"
        onClick={() => {
          onClose();
          onOpenPathEditor();
        }}
      >
        <Navigation className="ic xs" />
        <span>输入路径跳转…</span>
      </button>
    </Popover>
  );
}
