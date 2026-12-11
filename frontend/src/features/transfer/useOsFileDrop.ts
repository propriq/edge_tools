import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isTauriRuntime } from "../../core/ipc";
import type { PaneSide } from "./fileStudioHelpers";

export interface OsDropUiState {
  targetSide: PaneSide | null;
  targetDir: string | null;
  targetDirName: string | null;
  fileCount: number;
}

interface HitTarget {
  targetSide: PaneSide | null;
  targetDir: string | null;
  targetDirName: string | null;
}

function hitTestPoint(x: number, y: number): HitTarget {
  if (typeof document === "undefined") {
    return { targetSide: null, targetDir: null, targetDirName: null };
  }
  const els = document.elementsFromPoint(x, y);
  const paneEl = els.find((el) => el.hasAttribute("data-fs-pane")) as HTMLElement | undefined;
  const sideAttr = paneEl?.getAttribute("data-fs-pane");
  if (sideAttr !== "left" && sideAttr !== "right") {
    return { targetSide: null, targetDir: null, targetDirName: null };
  }
  const dirEl = els.find(
    (el) =>
      el.hasAttribute("data-fs-drop-dir") &&
      el.getAttribute("data-fs-side") === sideAttr,
  ) as HTMLElement | undefined;
  return {
    targetSide: sideAttr,
    targetDir: dirEl?.getAttribute("data-fs-drop-dir") || null,
    targetDirName: dirEl?.getAttribute("data-fs-drop-name") || null,
  };
}

function hitTestPhysicalPosition(physX: number, physY: number): HitTarget {
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const logical = hitTestPoint(physX / dpr, physY / dpr);
  if (logical.targetSide || dpr === 1) return logical;
  // Fallback in case a platform webview reports logical CSS pixels directly
  if (
    typeof window !== "undefined" &&
    physX >= 0 &&
    physY >= 0 &&
    physX <= window.innerWidth &&
    physY <= window.innerHeight
  ) {
    return hitTestPoint(physX, physY);
  }
  return logical;
}

export interface UseOsFileDropOptions {
  open: boolean;
  disabled?: boolean;
  onDropFiles: (targetSide: PaneSide, localPaths: string[], targetDir?: string) => void;
}

/**
 * Listens for native OS file drag-and-drop events (Finder / Explorer / Linux file managers)
 * while FileStudio is open and routes dropped paths into the targeted pane or hovered folder.
 */
export function useOsFileDrop({ open, disabled = false, onDropFiles }: UseOsFileDropOptions) {
  const [osDropUi, setOsDropUi] = useState<OsDropUiState | null>(null);
  const fileCountRef = useRef(0);
  const lastUiRef = useRef<OsDropUiState | null>(null);
  const onDropRef = useRef(onDropFiles);
  onDropRef.current = onDropFiles;

  useEffect(() => {
    if (!open || disabled || !isTauriRuntime()) {
      lastUiRef.current = null;
      setOsDropUi(null);
      return;
    }

    let cancelled = false;
    let unlisten: (() => void) | null = null;

    const updateUi = (next: OsDropUiState | null) => {
      const prev = lastUiRef.current;
      if (
        prev?.targetSide === next?.targetSide &&
        prev?.targetDir === next?.targetDir &&
        prev?.targetDirName === next?.targetDirName &&
        prev?.fileCount === next?.fileCount
      ) {
        return;
      }
      lastUiRef.current = next;
      setOsDropUi(next);
    };

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (cancelled) return;
        const payload = event.payload;
        if (payload.type === "enter") {
          fileCountRef.current = payload.paths.length;
          const hit = hitTestPhysicalPosition(payload.position.x, payload.position.y);
          updateUi({
            ...hit,
            fileCount: payload.paths.length,
          });
        } else if (payload.type === "over") {
          const hit = hitTestPhysicalPosition(payload.position.x, payload.position.y);
          updateUi({
            ...hit,
            fileCount: fileCountRef.current,
          });
        } else if (payload.type === "leave") {
          fileCountRef.current = 0;
          updateUi(null);
        } else if (payload.type === "drop") {
          const paths = payload.paths;
          const hit = hitTestPhysicalPosition(payload.position.x, payload.position.y);
          fileCountRef.current = 0;
          updateUi(null);
          if (hit.targetSide && paths.length > 0) {
            onDropRef.current(hit.targetSide, paths, hit.targetDir || undefined);
          }
        }
      })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Ignore in non-Tauri preview environments
      });

    return () => {
      cancelled = true;
      unlisten?.();
      lastUiRef.current = null;
      setOsDropUi(null);
    };
  }, [open, disabled]);

  return osDropUi;
}
