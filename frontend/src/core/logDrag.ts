import type { LogTabMeta } from "../store/types";

export interface LogDragDropResult {
  kind: "split-zone" | "pane" | "tab-reorder" | "none";
  splitDir?: "horizontal" | "vertical";
  paneIdx?: number;
  targetTabKey?: string;
}

export interface StartLogPointerDragOptions {
  event: React.PointerEvent;
  tab: LogTabMeta;
  /** When dragging an existing tab inside a pane, enables same-pane tab reordering */
  sourcePaneIdx?: number;
  canReorderInPane?: boolean;
  onDragActivate: () => void;
  onDragEnd: () => void;
  onHoverTabChange?: (overKey: string | null) => void;
  onDrop: (result: LogDragDropResult) => void;
  onClickSuppressed?: () => void;
}

const DRAG_THRESHOLD_PX = 6;

function createGhostElement(name: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "log-drag-ghost";
  el.innerHTML = `<span class="log-drag-ghost-name"></span><span class="log-drag-ghost-badge">分屏对比</span>`;
  const nameEl = el.querySelector(".log-drag-ghost-name");
  if (nameEl) nameEl.textContent = name;
  document.body.appendChild(el);
  return el;
}

function pointInRect(x: number, y: number, rect: DOMRect): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/**
 * WKWebView-proof pointer drag controller for log files & log tabs.
 * Replaces HTML5 Drag & Drop (which Tauri v2 macOS WKWebView can swallow or strip custom MIME data from)
 * with reliable pointer tracking, rect-based hit-testing, and a crisp floating ghost pill.
 */
export function startLogPointerDrag(opts: StartLogPointerDragOptions): void {
  const { event, tab, sourcePaneIdx, canReorderInPane } = opts;
  if (event.button !== 0) return;

  const startX = event.clientX;
  const startY = event.clientY;
  let active = false;
  let ghost: HTMLDivElement | null = null;
  let highlightedEl: HTMLElement | null = null;
  let lastOverTabKey: string | null = null;
  let lastResult: LogDragDropResult = { kind: "none" };

  const setHighlighted = (el: HTMLElement | null) => {
    if (highlightedEl === el) return;
    if (highlightedEl) highlightedEl.classList.remove("is-over");
    highlightedEl = el;
    if (highlightedEl) highlightedEl.classList.add("is-over");
  };

  const setOverTab = (key: string | null) => {
    if (lastOverTabKey === key) return;
    lastOverTabKey = key;
    opts.onHoverTabChange?.(key);
  };

  const evaluateHit = (x: number, y: number): LogDragDropResult => {
    // 1. Same-pane horizontal tab reorder takes priority when pointer stays inside source tab strip
    if (canReorderInPane && sourcePaneIdx !== undefined) {
      const tabBar = document.querySelector<HTMLElement>(
        `[data-log-pane-tabs="${sourcePaneIdx}"]`,
      );
      if (tabBar) {
        const barRect = tabBar.getBoundingClientRect();
        // Give small vertical slack so slight hand wobble still reorders cleanly
        const inBar =
          x >= barRect.left - 8 &&
          x <= barRect.right + 8 &&
          y >= barRect.top - 10 &&
          y <= barRect.bottom + 10;
        if (inBar) {
          const tabEls = tabBar.querySelectorAll<HTMLElement>("[data-log-tab-key]");
          for (const tel of tabEls) {
            const k = tel.dataset.logTabKey;
            if (!k || k === tab.key) continue;
            if (pointInRect(x, y, tel.getBoundingClientRect())) {
              setHighlighted(null);
              setOverTab(k);
              return { kind: "tab-reorder", paneIdx: sourcePaneIdx, targetTabKey: k };
            }
          }
          setHighlighted(null);
          setOverTab(null);
          return { kind: "none" };
        }
      }
    }
    setOverTab(null);

    // 2. Right / Bottom split drop zones (when canvas is currently single-pane)
    const splitZones = document.querySelectorAll<HTMLElement>("[data-drop-log-split]");
    for (const zone of splitZones) {
      const rect = zone.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && pointInRect(x, y, rect)) {
        const dirAttr = zone.dataset.dropLogSplit;
        const splitDir = dirAttr === "bottom" ? "vertical" : "horizontal";
        setHighlighted(zone);
        return { kind: "split-zone", splitDir };
      }
    }

    // 3. Existing split panes (allow dropping onto right pane, or moving a tab to the other pane)
    const paneEls = document.querySelectorAll<HTMLElement>("[data-drop-log-pane]");
    if (paneEls.length > 1) {
      for (const pel of paneEls) {
        const idx = Number(pel.dataset.dropLogPane);
        if (Number.isNaN(idx)) continue;
        // Don't highlight dropping a tab back onto its own pane body
        if (sourcePaneIdx !== undefined && idx === sourcePaneIdx) continue;
        // When dragging from sidebar onto already-split canvas, allow dropping into either pane
        if (pointInRect(x, y, pel.getBoundingClientRect())) {
          setHighlighted(pel);
          return { kind: "pane", paneIdx: idx };
        }
      }
    }

    setHighlighted(null);
    return { kind: "none" };
  };

  const cleanup = () => {
    window.removeEventListener("pointermove", onMove, true);
    window.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("pointercancel", onCancel, true);
    window.removeEventListener("keydown", onKeyDown, true);
    document.body.classList.remove("is-log-pointer-dragging");
    setHighlighted(null);
    setOverTab(null);
    if (ghost) {
      ghost.remove();
      ghost = null;
    }
  };

  const onMove = (ev: PointerEvent) => {
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    if (!active) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      active = true;
      document.body.classList.add("is-log-pointer-dragging");
      opts.onClickSuppressed?.();
      opts.onDragActivate();
      ghost = createGhostElement(tab.name);
    }

    ev.preventDefault();
    if (ghost) {
      ghost.style.transform = `translate3d(${ev.clientX + 14}px, ${ev.clientY + 14}px, 0)`;
    }

    const res = evaluateHit(ev.clientX, ev.clientY);
    lastResult = res;
    if (ghost) {
      const ready = res.kind === "split-zone" || res.kind === "pane";
      ghost.classList.toggle("is-split-ready", ready);
      const badge = ghost.querySelector(".log-drag-ghost-badge");
      if (badge) {
        badge.textContent =
          res.kind === "split-zone"
            ? res.splitDir === "vertical"
              ? "上下分屏"
              : "左右分屏"
            : "放入此窗格";
      }
    }
  };

  const onUp = (ev: PointerEvent) => {
    if (!active) {
      cleanup();
      return;
    }
    ev.preventDefault();
    const finalRes = evaluateHit(ev.clientX, ev.clientY);
    const resultToCommit = finalRes.kind !== "none" ? finalRes : lastResult;
    cleanup();
    opts.onDragEnd();
    if (resultToCommit.kind !== "none") {
      opts.onDrop(resultToCommit);
    }
  };

  const onCancel = () => {
    const wasActive = active;
    cleanup();
    if (wasActive) opts.onDragEnd();
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      onCancel();
    }
  };

  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("pointerup", onUp, true);
  window.addEventListener("pointercancel", onCancel, true);
  window.addEventListener("keydown", onKeyDown, true);
}
