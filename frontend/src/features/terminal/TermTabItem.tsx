import { memo, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { collectLeaves } from "../../core/splitTree";
import { resolveTermTabDotClass } from "../../core/terminalHelpers";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import type { TermTab } from "../../store/types";

export interface TermTabItemProps {
  deviceId: string;
  tab: TermTab;
  index: number;
  active: boolean;
  editing: boolean;
  dragOverSide: "left" | "right" | null;
  onSelect: (deviceId: string, tabId: string) => void;
  onClose: (deviceId: string, tabId: string) => void;
  onStartRename: (tabId: string) => void;
  onCommitRename: (tabId: string, nextTitle: string) => void;
  onCancelRename: () => void;
  onContextMenu: (e: React.MouseEvent, tab: TermTab) => void;
  onDragStartTab: (index: number) => void;
  onDragOverTab: (index: number) => void;
  onDragLeaveTab: (index: number) => void;
  onDropTab: (targetIndex: number) => void;
  onDragEndTab: () => void;
}

export const TermTabItem = memo(function TermTabItem({
  deviceId,
  tab,
  index,
  active,
  editing,
  dragOverSide,
  onSelect,
  onClose,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onContextMenu,
  onDragStartTab,
  onDragOverTab,
  onDragLeaveTab,
  onDropTab,
  onDragEndTab,
}: TermTabItemProps) {
  const leaves = useMemo(() => collectLeaves(tab.root), [tab.root]);
  const dotClass = useWorkbenchStore((s) => resolveTermTabDotClass(leaves, s.runtimes));
  const showAlertDot = dotClass === "reconn" || dotClass === "err";
  const showActivityDot = !active && !showAlertDot && Boolean(tab.hasActivity);

  const [draft, setDraft] = useState(tab.title);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) return;
    setDraft(tab.title);
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [editing, tab.title]);

  const dragClass =
    dragOverSide === "left"
      ? "is-drag-over-left"
      : dragOverSide === "right"
        ? "is-drag-over-right"
        : "";

  return (
    <div
      className={`dtab ${active ? "is-active" : ""} ${dragClass}`}
      draggable={!editing}
      onDragStart={(e) => {
        e.dataTransfer.setData("application/x-edge-term-tab", String(index));
        e.dataTransfer.effectAllowed = "move";
        onDragStartTab(index);
      }}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer.types).includes("application/x-edge-term-tab")) return;
        e.preventDefault();
        onDragOverTab(index);
      }}
      onDragLeave={() => onDragLeaveTab(index)}
      onDrop={(e) => {
        if (!Array.from(e.dataTransfer.types).includes("application/x-edge-term-tab")) return;
        e.preventDefault();
        onDropTab(index);
      }}
      onDragEnd={onDragEndTab}
      onClick={() => onSelect(deviceId, tab.id)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onStartRename(tab.id);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e, tab);
      }}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          onClose(deviceId, tab.id);
        }
      }}
      title={
        leaves.length > 1
          ? `${tab.title} (${leaves.length} 屏 · 双击重命名 · 拖动排序 · 中键关闭)`
          : `${tab.title} (双击重命名 · 拖动排序 · 中键关闭)`
      }
    >
      {showAlertDot && <span className={`dot ${dotClass}`} />}
      {showActivityDot && <span className="dtab-act-dot" title="后台有新输出" />}
      {editing ? (
        <input
          ref={inputRef}
          className="dtab-rename-in"
          value={draft}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => onCommitRename(tab.id, draft)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              onCommitRename(tab.id, draft);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onCancelRename();
            }
          }}
        />
      ) : (
        <span className="dtab-label">{tab.title}</span>
      )}
      {leaves.length > 1 && <em className="dtab-cnt">{leaves.length}屏</em>}
      <span
        className="dtab-x"
        onClick={(e) => {
          e.stopPropagation();
          onClose(deviceId, tab.id);
        }}
      >
        <X className="ic xs" />
      </span>
    </div>
  );
});
