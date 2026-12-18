import { useEffect, useRef } from "react";
import type { FileEntry } from "../../core/types";
import { canGoParentDir, type PaneSide, type PaneState } from "./fileStudioHelpers";

export interface UseFileStudioShortcutsOptions {
  open: boolean;
  blocked: boolean;
  activeSide: PaneSide;
  getPane: (side: PaneSide) => PaneState;
  getVisibleEntries: (side: PaneSide) => FileEntry[];
  onSelectAll: (side: PaneSide) => void;
  onClearSelection: (side: PaneSide) => void;
  onClearFilter: (side: PaneSide) => void;
  onCloseInlineCreate: (side: PaneSide) => void;
  onFocusFilter: (side: PaneSide) => void;
  onRefresh: (side: PaneSide) => void;
  onGoBack: (side: PaneSide) => void;
  onGoForward: (side: PaneSide) => void;
  onGoParent: (side: PaneSide) => void;
  onOpenEntry: (side: PaneSide, entry: FileEntry) => void;
  onQuickLookEntry: (side: PaneSide, entry: FileEntry) => void;
  onRenameEntry: (side: PaneSide, entry: FileEntry) => void;
  onDeletePaths: (side: PaneSide, paths: string[]) => void;
  onCopyPaths: (side: PaneSide, paths: string[]) => void;
  onCutPaths: (side: PaneSide, paths: string[]) => void;
  onPasteToPane: (side: PaneSide) => void;
  onOpenProperties: (side: PaneSide, entry: FileEntry) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return Boolean(el.isContentEditable);
}

/**
 * Keyboard shortcuts & mouse back/forward navigation scoped strictly to FileStudio.
 */
export function useFileStudioShortcuts(opts: UseFileStudioShortcutsOptions) {
  const ref = useRef(opts);
  ref.current = opts;

  useEffect(() => {
    if (!opts.open) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const cur = ref.current;
      if (!cur.open || cur.blocked || e.defaultPrevented) return;
      if (document.querySelector('[role="menu"]')) return;

      const mod = e.metaKey || e.ctrlKey;
      const lower = e.key.toLowerCase();
      const side = cur.activeSide;
      const pane = cur.getPane(side);

      // Cmd/Ctrl+F always focuses the active pane's filter box
      if (mod && !e.shiftKey && !e.altKey && lower === "f") {
        e.preventDefault();
        cur.onFocusFilter(side);
        return;
      }

      if (isEditableTarget(e.target)) return;

      // Cmd/Ctrl+A: select all visible entries
      if (mod && !e.shiftKey && !e.altKey && lower === "a") {
        e.preventDefault();
        cur.onSelectAll(side);
        return;
      }

      // Cmd/Ctrl+R: refresh active pane
      if (mod && !e.shiftKey && !e.altKey && lower === "r") {
        e.preventDefault();
        cur.onRefresh(side);
        return;
      }

      // Cmd/Ctrl+C: copy selected paths to FileStudio clipboard
      if (mod && !e.shiftKey && !e.altKey && lower === "c") {
        if (pane.selected.size > 0) {
          e.preventDefault();
          cur.onCopyPaths(side, Array.from(pane.selected));
        }
        return;
      }

      // Cmd/Ctrl+X: cut selected paths
      if (mod && !e.shiftKey && !e.altKey && lower === "x") {
        if (pane.selected.size > 0) {
          e.preventDefault();
          cur.onCutPaths(side, Array.from(pane.selected));
        }
        return;
      }

      // Cmd/Ctrl+V: paste into active pane
      if (mod && !e.shiftKey && !e.altKey && lower === "v") {
        e.preventDefault();
        cur.onPasteToPane(side);
        return;
      }

      // Cmd/Ctrl+I: open properties & permissions for single selected item (macOS Finder ⌘I)
      if (mod && !e.shiftKey && !e.altKey && lower === "i") {
        if (pane.selected.size === 1) {
          const [onlyPath] = Array.from(pane.selected);
          const entry = pane.entries.find((x) => x.path === onlyPath);
          if (entry) {
            e.preventDefault();
            cur.onOpenProperties(side, entry);
          }
        }
        return;
      }

      // Back / Forward: Alt+Left/Right or Cmd+[/]
      if (
        (e.altKey && !mod && e.key === "ArrowLeft") ||
        (e.metaKey && !e.ctrlKey && !e.altKey && e.key === "[")
      ) {
        if (pane.historyIndex > 0) {
          e.preventDefault();
          cur.onGoBack(side);
        }
        return;
      }
      if (
        (e.altKey && !mod && e.key === "ArrowRight") ||
        (e.metaKey && !e.ctrlKey && !e.altKey && e.key === "]")
      ) {
        if (pane.historyIndex >= 0 && pane.historyIndex < pane.history.length - 1) {
          e.preventDefault();
          cur.onGoForward(side);
        }
        return;
      }

      // Up to parent directory: Alt+ArrowUp or plain Backspace
      if (
        (e.altKey && !mod && e.key === "ArrowUp") ||
        (!mod && !e.altKey && !e.shiftKey && e.key === "Backspace")
      ) {
        if (canGoParentDir(pane.path)) {
          e.preventDefault();
          cur.onGoParent(side);
        }
        return;
      }

      // Delete confirmation: Delete key or Cmd/Ctrl+Backspace
      if (
        (!mod && !e.altKey && e.key === "Delete") ||
        (mod && !e.altKey && e.key === "Backspace")
      ) {
        if (pane.selected.size > 0) {
          e.preventDefault();
          cur.onDeletePaths(side, Array.from(pane.selected));
        }
        return;
      }

      // F2: rename single selected entry
      if (!mod && !e.altKey && !e.shiftKey && e.key === "F2") {
        if (pane.selected.size === 1) {
          const [onlyPath] = Array.from(pane.selected);
          const entry = pane.entries.find((x) => x.path === onlyPath);
          if (entry) {
            e.preventDefault();
            cur.onRenameEntry(side, entry);
          }
        }
        return;
      }

      // Space: Quick Look preview single selected file (macOS / Windows / Linux unified)
      if (!mod && !e.altKey && !e.shiftKey && !e.repeat && e.key === " ") {
        if (pane.selected.size === 1) {
          const [onlyPath] = Array.from(pane.selected);
          const entry =
            cur.getVisibleEntries(side).find((x) => x.path === onlyPath) ??
            pane.entries.find((x) => x.path === onlyPath);
          if (entry && !entry.isDir) {
            e.preventDefault();
            cur.onQuickLookEntry(side, entry);
          }
        }
        return;
      }

      // Enter: open single selected folder, editable file, or Quick Look previewable item
      if (!mod && !e.altKey && !e.shiftKey && e.key === "Enter") {
        if (pane.selected.size === 1) {
          const [onlyPath] = Array.from(pane.selected);
          const entry =
            cur.getVisibleEntries(side).find((x) => x.path === onlyPath) ??
            pane.entries.find((x) => x.path === onlyPath);
          if (entry) {
            e.preventDefault();
            cur.onOpenEntry(side, entry);
          }
        }
        return;
      }

      // Escape: unwind inline-create -> selection -> filter cleanly
      if (e.key === "Escape") {
        if (pane.inlineCreateKind) {
          e.preventDefault();
          cur.onCloseInlineCreate(side);
        } else if (pane.selected.size > 0) {
          e.preventDefault();
          cur.onClearSelection(side);
        } else if (pane.filter) {
          e.preventDefault();
          cur.onClearFilter(side);
        }
      }
    };

    const onMouseUp = (e: MouseEvent) => {
      const cur = ref.current;
      if (!cur.open || cur.blocked) return;
      if (e.button !== 3 && e.button !== 4) return;
      const paneEl = (e.target as HTMLElement | null)?.closest("[data-fs-pane]") as
        | HTMLElement
        | null;
      const sideAttr = paneEl?.getAttribute("data-fs-pane");
      const side: PaneSide =
        sideAttr === "left" || sideAttr === "right" ? sideAttr : cur.activeSide;
      e.preventDefault();
      if (e.button === 3) {
        cur.onGoBack(side);
      } else {
        cur.onGoForward(side);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [opts.open]);
}
