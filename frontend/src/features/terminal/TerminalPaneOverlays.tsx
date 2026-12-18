import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  BookmarkPlus,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Columns2,
  Copy,
  Eraser,
  RefreshCw,
  Rows2,
  Search,
  TextSelect,
  X,
} from "lucide-react";
import { formatShortcutHint } from "../../core/terminalHelpers";

export interface TermContextMenuState {
  x: number;
  y: number;
  hasSelection: boolean;
}

interface TermSearchBarProps {
  open: boolean;
  query: string;
  matchCount: number;
  activeIndex: number;
  onQueryChange: (q: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

export function TermSearchBar({
  open,
  query,
  matchCount,
  activeIndex,
  onQueryChange,
  onPrev,
  onNext,
  onClose,
}: TermSearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [open]);

  if (!open) return null;

  const badge =
    !query
      ? ""
      : matchCount === 0
        ? "无匹配"
        : `${activeIndex + 1}/${matchCount}`;

  return (
    <div
      className="term-search-bar"
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        } else if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          if (e.shiftKey) {
            onPrev();
          } else {
            onNext();
          }
        }
      }}
    >
      <Search className="ic xs term-search-ic" />
      <input
        ref={inputRef}
        className="term-search-in"
        type="text"
        value={query}
        placeholder="在终端缓冲中查找…"
        onChange={(e) => onQueryChange(e.target.value)}
      />
      {badge && (
        <span className={`term-search-cnt ${matchCount === 0 ? "is-empty" : ""}`}>
          {badge}
        </span>
      )}
      <button
        type="button"
        className="term-search-btn"
        title="上一个 (Shift+Enter)"
        disabled={matchCount === 0}
        onClick={onPrev}
      >
        <ChevronUp className="ic xs" />
      </button>
      <button
        type="button"
        className="term-search-btn"
        title="下一个 (Enter)"
        disabled={matchCount === 0}
        onClick={onNext}
      >
        <ChevronDown className="ic xs" />
      </button>
      <button
        type="button"
        className="term-search-btn"
        title="关闭 (Esc)"
        onClick={onClose}
      >
        <X className="ic xs" />
      </button>
    </div>
  );
}

interface TermContextMenuProps {
  menu: TermContextMenuState | null;
  isDisconnected: boolean;
  onClose: () => void;
  onCopy: () => void;
  onSaveSnippet?: () => void;
  onPaste: () => void;
  onSelectAll: () => void;
  onSearch: () => void;
  onClear: () => void;
  onSplitRight: () => void;
  onSplitBottom: () => void;
  onReconnect: () => void;
}

export function TermContextMenu({
  menu,
  isDisconnected,
  onClose,
  onCopy,
  onSaveSnippet,
  onPaste,
  onSelectAll,
  onSearch,
  onClear,
  onSplitRight,
  onSplitBottom,
  onReconnect,
}: TermContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const isOpen = Boolean(menu);

  useEffect(() => {
    if (!isOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    const onDismiss = () => onCloseRef.current();
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onDismiss);
    window.addEventListener("resize", onDismiss);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("resize", onDismiss);
    };
  }, [isOpen]);

  if (!menu) return null;

  const menuW = 204;
  const menuH = (isDisconnected ? 286 : 252) + (menu.hasSelection && onSaveSnippet ? 30 : 0);
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - menuW - 8));
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - menuH - 8));

  const copyHint = formatShortcutHint("⌘C", "Ctrl+Shift+C");
  const pasteHint = formatShortcutHint("⌘V", "Ctrl+Shift+V");
  const searchHint = formatShortcutHint("⌘F", "Ctrl+Shift+F");
  const clearHint = formatShortcutHint("⌘⇧K", "Ctrl+Shift+K");

  return createPortal(
    <div
      ref={menuRef}
      className="term-ctx-menu"
      role="menu"
      style={{ left, top, width: menuW }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button
        type="button"
        className="term-ctx-item"
        disabled={!menu.hasSelection}
        onClick={() => {
          onClose();
          onCopy();
        }}
      >
        <Copy className="ic xs" />
        <span>复制</span>
        <kbd>{copyHint}</kbd>
      </button>
      {menu.hasSelection && onSaveSnippet && (
        <button
          type="button"
          className="term-ctx-item"
          onClick={() => {
            onClose();
            onSaveSnippet();
          }}
        >
          <BookmarkPlus className="ic xs" />
          <span>存为快捷指令</span>
        </button>
      )}
      <button
        type="button"
        className="term-ctx-item"
        onClick={() => {
          onClose();
          onPaste();
        }}
      >
        <ClipboardPaste className="ic xs" />
        <span>粘贴</span>
        <kbd>{pasteHint}</kbd>
      </button>
      <button
        type="button"
        className="term-ctx-item"
        onClick={() => {
          onClose();
          onSelectAll();
        }}
      >
        <TextSelect className="ic xs" />
        <span>全选</span>
      </button>

      <div className="term-ctx-sep" />

      <button
        type="button"
        className="term-ctx-item"
        onClick={() => {
          onClose();
          onSearch();
        }}
      >
        <Search className="ic xs" />
        <span>查找…</span>
        <kbd>{searchHint}</kbd>
      </button>
      <button
        type="button"
        className="term-ctx-item"
        onClick={() => {
          onClose();
          onClear();
        }}
      >
        <Eraser className="ic xs" />
        <span>清屏</span>
        <kbd>{clearHint}</kbd>
      </button>

      <div className="term-ctx-sep" />

      <button
        type="button"
        className="term-ctx-item"
        onClick={() => {
          onClose();
          onSplitRight();
        }}
      >
        <Columns2 className="ic xs" />
        <span>向右分屏</span>
      </button>
      <button
        type="button"
        className="term-ctx-item"
        onClick={() => {
          onClose();
          onSplitBottom();
        }}
      >
        <Rows2 className="ic xs" />
        <span>向下分屏</span>
      </button>

      {isDisconnected && (
        <>
          <div className="term-ctx-sep" />
          <button
            type="button"
            className="term-ctx-item is-accent"
            onClick={() => {
              onClose();
              onReconnect();
            }}
          >
            <RefreshCw className="ic xs" />
            <span>重新打开会话</span>
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
