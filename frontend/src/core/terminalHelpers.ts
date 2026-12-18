import type { TermPaneLeaf } from "./splitTree";
import type { DeviceLifecyclePhase, DeviceRuntimeSnapshot } from "./types";

export type TerminalDisconnectKind = "none" | "recoverable" | "exited";

/**
 * Safe terminal mode sanitizer emitted at session disconnect/reconnect boundaries.
 *
 * CRITICAL: `DECOM` (`\x1b[?6l`) and `DECSTBM` (`\x1b[r`) BOTH unconditionally home the cursor
 * to `(1, 1)` in xterm.js without clearing the screen. Wrapping them inside `DECSC` (`\x1b7`) /
 * `DECRC` (`\x1b8`) resets any stuck scroll margins or origin mode while preserving the exact
 * cursor position so disconnect banners, reconnect dividers, and the new login MOTD never
 * overwrite earlier terminal output from row 1. SGR reset (`\x1b[0m`) runs after `\x1b8`
 * because `DECRC` restores saved attributes.
 */
export const SAFE_EXIT_MODE_RESET =
  "\x1b[?25h\x1b[?7h\x1b[?1l\x1b>\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?2004l\x1b[?2026l\x1b7\x1b[?6l\x1b[r\x1b8\x1b[0m";

export interface TerminalSearchMatch {
  row: number;
  col: number;
  length: number;
}

export interface TerminalBufferLike {
  readonly length: number;
  getLine(y: number): { translateToString(trimRight?: boolean): string } | undefined;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || "";
  return /mac|darwin|iphone|ipad/i.test(raw);
}

/**
 * Checks whether the event uses the primary app-level shortcut modifier:
 * - macOS: Cmd (`metaKey`) ONLY — never steals `Ctrl+*` from Vim/bash/tmux!
 * - Windows/Linux: Ctrl (`ctrlKey`)
 */
export function isAppPrimaryModifier(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey">,
  mac = isMacPlatform(),
): boolean {
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/**
 * Returns true when focus/event target is inside an xterm terminal pane.
 */
export function isTerminalEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false;
  const el = target as Element;
  return Boolean(
    el.classList?.contains("xterm-helper-textarea") ||
      el.closest(".xterm-host, .xterm, .tpane"),
  );
}

/**
 * Case-insensitive scan over xterm's active buffer lines (scrollback + viewport).
 * Caps matches to keep huge scrollbacks snappy.
 */
export function searchTerminalBuffer(
  buffer: TerminalBufferLike,
  rawQuery: string,
  maxMatches = 2000,
): TerminalSearchMatch[] {
  const query = rawQuery.toLowerCase();
  if (!query) return [];
  const qLen = query.length;
  const matches: TerminalSearchMatch[] = [];
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const text = line.translateToString(true);
    if (!text) continue;
    const lower = text.toLowerCase();
    let idx = 0;
    while (idx <= lower.length - qLen) {
      const found = lower.indexOf(query, idx);
      if (found === -1) break;
      matches.push({ row, col: found, length: qLen });
      if (matches.length >= maxMatches) return matches;
      idx = found + Math.max(1, qLen);
    }
  }
  return matches;
}

/**
 * Honest terminal tab status dot:
 * - `ok`: at least one live attached PTY session (and not reconnecting)
 * - `reconn`: connecting / reconnecting
 * - `err`: no live session and device is offline/degraded
 * - `idle`: otherwise (e.g. cold/exited)
 */
export function resolveTermTabDotClass(
  leaves: TermPaneLeaf[],
  runtimes: Record<string, DeviceRuntimeSnapshot>,
): "ok" | "reconn" | "err" | "idle" {
  if (leaves.length === 0) return "idle";
  let hasLiveSession = false;
  let anyReconnecting = false;
  let anyOffline = false;
  for (const leaf of leaves) {
    const phase = runtimes[leaf.deviceId]?.phase.phase;
    if (leaf.sessionId) {
      hasLiveSession = true;
    }
    if (phase === "connecting" || phase === "reconnecting") {
      anyReconnecting = true;
    } else if (phase === "offline") {
      anyOffline = true;
    }
  }
  if (anyReconnecting) return "reconn";
  if (hasLiveSession) return "ok";
  if (anyOffline) return "err";
  return "idle";
}

export function isDeviceRuntimeReady(
  phase: DeviceLifecyclePhase["phase"] | undefined,
): boolean {
  return phase === "active" || phase === "warmIdle";
}

export function isDeviceRuntimeReconnecting(
  phase: DeviceLifecyclePhase["phase"] | undefined,
): boolean {
  return phase === "connecting" || phase === "reconnecting";
}

/**
 * Decides whether a disconnected terminal pane should automatically reopen
 * once its target device runtime becomes ready again.
 *
 * - Never auto-reopens local PTYs or intentional shell exits (`exited`).
 * - Never auto-reopens while a live session is still attached.
 * - If the pane failed/dropped while the device was NOT ready (`failedReadyEpoch === null`),
 *   any ready state with a healthy transport recovers it (even on the same connEpoch).
 * - If the pane dropped from or failed on a ready epoch `E`, waits until the runtime
 *   moves to a different epoch (`deviceEpoch !== E`) to prevent tight retry loops.
 */
export function shouldAutoReopenTerminal(params: {
  sessionId: string | null;
  disconnectKind: TerminalDisconnectKind;
  devicePhase: DeviceLifecyclePhase["phase"] | undefined;
  deviceHasTransport: boolean;
  deviceEpoch: number;
  failedReadyEpoch: number | null;
  isLocalDevice: boolean;
}): boolean {
  if (params.isLocalDevice) return false;
  if (params.sessionId !== null) return false;
  if (params.disconnectKind !== "recoverable") return false;
  if (!isDeviceRuntimeReady(params.devicePhase) || !params.deviceHasTransport) {
    return false;
  }
  return (
    params.failedReadyEpoch === null ||
    params.deviceEpoch !== params.failedReadyEpoch
  );
}

/**
 * Formats platform-aware shortcut label for tooltips (macOS ⌘ vs Win/Linux Ctrl).
 */
export function formatShortcutHint(macCombo: string, otherCombo: string, mac = isMacPlatform()): string {
  return mac ? macCombo : otherCombo;
}

export type TerminalShortcutAction =
  | "copy"
  | "paste-native"
  | "paste-async"
  | "select-all"
  | "search"
  | "clear"
  | "bubble-app"
  | "pty";

export interface TerminalKeyEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/**
 * Classifies a keyboard event inside an xterm pane into an explicit action.
 *
 * Matches both `ev.key` and physical `ev.code` so Linux IME (IBus/Fcitx5) or
 * non-Latin keyboard layouts reporting `key === "Process"` never break
 * Ctrl+Shift+V / Ctrl+Shift+C / Shift+Insert.
 *
 * Hard invariant: ALL single-Ctrl combinations (Ctrl+C, Ctrl+V, Ctrl+F, Ctrl+D, ...)
 * pass straight to the remote PTY so Vim/bash/tmux shortcuts stay intact.
 */
export function classifyTerminalShortcut(
  ev: TerminalKeyEventLike,
  mac = isMacPlatform(),
): TerminalShortcutAction {
  const key = ev.key.toLowerCase();
  const code = ev.code || "";
  const isKey = (letter: string, keyCode: string) => key === letter || code === keyCode;
  const isInsert = key === "insert" || code === "Insert";

  if (mac) {
    if (ev.metaKey && !ev.ctrlKey && !ev.altKey) {
      if (!ev.shiftKey && isKey("c", "KeyC")) return "copy";
      if (!ev.shiftKey && isKey("v", "KeyV")) return "paste-native";
      if (!ev.shiftKey && isKey("a", "KeyA")) return "select-all";
      if (!ev.shiftKey && isKey("f", "KeyF")) return "search";
      if (ev.shiftKey && isKey("k", "KeyK")) return "clear";
      if (
        isKey("k", "KeyK") ||
        isKey("j", "KeyJ") ||
        isKey("b", "KeyB") ||
        key === "\\" ||
        code === "Backslash" ||
        key === "`" ||
        code === "Backquote" ||
        key === "," ||
        code === "Comma" ||
        isKey("t", "KeyT") ||
        isKey("d", "KeyD") ||
        (ev.shiftKey && (key === "enter" || code === "Enter"))
      ) {
        return "bubble-app";
      }
    }
    return "pty";
  }

  // Windows / Linux
  if (ev.ctrlKey && ev.shiftKey && !ev.metaKey && !ev.altKey) {
    if (isKey("c", "KeyC")) return "copy";
    if (isKey("v", "KeyV")) return "paste-async";
    if (isKey("f", "KeyF")) return "search";
    if (isKey("k", "KeyK")) return "clear";
    if (isKey("d", "KeyD")) return "bubble-app";
    if (isKey("j", "KeyJ")) return "bubble-app";
    if (key === "enter" || code === "Enter") return "bubble-app";
  }
  if (!ev.ctrlKey && ev.shiftKey && !ev.metaKey && !ev.altKey && isInsert) {
    return "paste-async";
  }
  if (ev.ctrlKey && !ev.shiftKey && !ev.metaKey && !ev.altKey && isInsert) {
    return "copy";
  }
  if (ev.ctrlKey && !ev.metaKey && !ev.shiftKey) {
    if (!ev.altKey && (key === "`" || code === "Backquote" || key === "," || code === "Comma")) {
      return "bubble-app";
    }
    if (ev.altKey && isKey("d", "KeyD")) {
      return "bubble-app";
    }
  }
  return "pty";
}

export interface XtermViewportMetrics {
  canvasH: number;
  rows: number;
  bufType: "normal" | "alternate";
}

interface XtermViewportInternal {
  _latestYDisp?: number;
  _sync?: () => void;
  queueSync?: () => void;
  _scrollableElement?: {
    setScrollDimensions?: (dims: { height: number; scrollHeight: number }) => void;
    setScrollPosition?: (pos: { scrollTop: number }) => void;
  };
}

export interface XtermViewportTarget {
  readonly rows: number;
  readonly buffer?: {
    readonly active?: {
      readonly type?: "normal" | "alternate";
    };
  };
  readonly _core?: {
    readonly _renderService?: {
      readonly dimensions?: {
        readonly css?: {
          readonly canvas?: {
            readonly height?: number;
          };
        };
      };
    };
    readonly _viewport?: XtermViewportInternal;
  };
}

/**
 * Reads the live rendered canvas height, terminal rows, and active buffer kind from xterm.js 6.
 * Returns `null` when the renderer has not measured a positive height yet (e.g. collapsed drawer).
 */
export function readXtermViewportMetrics(
  term: XtermViewportTarget,
): XtermViewportMetrics | null {
  const canvasH = term._core?._renderService?.dimensions?.css?.canvas?.height ?? 0;
  if (!(canvasH > 0)) return null;
  const bufType = term.buffer?.active?.type === "alternate" ? "alternate" : "normal";
  return { canvasH, rows: term.rows, bufType };
}

/**
 * Re-synchronizes xterm.js 6's `Viewport` (`SmoothScrollableElement`) with the renderer's live
 * `canvas.height` and active buffer.
 *
 * Works around two xterm.js 6.0.0 regressions:
 * 1. Resizing while hidden/offscreen (`RenderService._isPaused`) defers `DomRenderer.handleResize`
 *    into `_pausedResizeTask` while `Viewport._sync` runs against the stale smaller `canvas.height`,
 *    creating a phantom scrollbar on the right even in Vim's alternate screen; `_pausedResizeTask.flush()`
 *    then updates `canvas.height` without ever notifying `Viewport`, and subsequent no-op `fit()` calls
 *    do not fire `onResize`.
 * 2. In alternate screen, floating-point `(canvasH / rows) * rows` can exceed `canvasH` by ~1e-14,
 *    letting `ScrollState` (`forceIntegerValues: false`) intercept wheel events on `scrollTop`.
 */
export function syncXtermViewport(term: XtermViewportTarget): boolean {
  const metrics = readXtermViewportMetrics(term);
  const viewport = term._core?._viewport;
  if (!metrics || !viewport) return false;

  viewport._latestYDisp = undefined;
  if (typeof viewport._sync === "function") {
    viewport._sync();
  } else {
    viewport.queueSync?.();
  }

  if (metrics.bufType === "alternate") {
    const scrollable = viewport._scrollableElement;
    scrollable?.setScrollDimensions?.({
      height: metrics.canvasH,
      scrollHeight: metrics.canvasH,
    });
    scrollable?.setScrollPosition?.({ scrollTop: 0 });
  }
  return true;
}

const TERMINAL_QUERY_RESPONSE_RE =
  /^(?:\x1b\[\d+;\d+R|\x1b\[[?>]?\d*(?:;\d+)*c|\x1b\[\??\d+;\d+\$y|\x1b\[0n|\x1b\](?:10|11|12);rgb:[^\x07\x1b]+(?:\x07|\x1b\\)|\x1bP(?:!\||>\|)[^\x1b]*\x1b\\)+$/;

/**
 * Returns true when `data` emitted by xterm's `onData` should be fanned out in broadcast mode.
 * Blocks hidden/unfocused panes and xterm-synthesized protocol query replies (CPR/DA/DECRPM/OSC10-12/XTVERSION)
 * so background sessions never inject escape garbage into an active Vim/shell pane.
 */
export function shouldBroadcastTerminalInput(
  data: string,
  ctx: { isFocused: boolean; isHidden: boolean; isDrawerOpen: boolean },
): boolean {
  if (!ctx.isFocused || ctx.isHidden || !ctx.isDrawerOpen) {
    return false;
  }
  if (TERMINAL_QUERY_RESPONSE_RE.test(data)) {
    return false;
  }
  return true;
}

interface PendingRedrawNudge {
  timer: ReturnType<typeof setTimeout>;
  cols: number;
  rows: number;
}

const pendingRedrawNudges = new Map<string, PendingRedrawNudge>();

/**
 * Cancels any pending session-level alternate-screen redraw restore timer for `sessionId`.
 * Call when the session exits or when a newer explicit resize supersedes the in-flight nudge.
 */
export function cancelPendingRedrawNudge(sessionId: string): void {
  const existing = pendingRedrawNudges.get(sessionId);
  if (!existing) return;
  clearTimeout(existing.timer);
  pendingRedrawNudges.delete(sessionId);
}

/**
 * Performs a session-level `cols-1 -> cols` TIOCSWINSZ redraw nudge so full-screen TUIs
 * (Vim/htop/tmux) always receive a SIGWINCH even when the final size equals the kernel PTY's
 * current dimensions. Tracked per `sessionId` (independent of pane mount lifetime) so unmounting
 * a pane mid-nudge (e.g. fast tab switch within 45ms) never leaves a live PTY stranded at `cols-1`.
 */
export function triggerAltRedrawNudge(
  sessionId: string,
  cols: number,
  rows: number,
  sendResize: (sid: string, c: number, r: number) => void,
  delayMs = 45,
): void {
  cancelPendingRedrawNudge(sessionId);
  if (cols <= 20) {
    sendResize(sessionId, cols, rows);
    return;
  }
  sendResize(sessionId, cols - 1, rows);
  const timer = setTimeout(() => {
    pendingRedrawNudges.delete(sessionId);
    sendResize(sessionId, cols, rows);
  }, delayMs);
  pendingRedrawNudges.set(sessionId, { timer, cols, rows });
}
