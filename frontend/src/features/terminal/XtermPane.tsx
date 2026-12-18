import "@xterm/xterm/css/xterm.css";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { RefreshCw } from "lucide-react";
import { readClipboardText, writeClipboardText } from "../../core/clipboard";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { collectLeaves, type TermPaneLeaf } from "../../core/splitTree";
import {
  decodeBase64ToBytes,
  pauseTerminalSession,
  resumeTerminalSession,
  subscribeTerminalData,
  subscribeTerminalExit,
} from "../../core/terminalBus";
import {
  cancelPendingRedrawNudge,
  classifyTerminalShortcut,
  isDeviceRuntimeReady,
  isDeviceRuntimeReconnecting,
  isMacPlatform,
  readXtermViewportMetrics,
  SAFE_EXIT_MODE_RESET,
  searchTerminalBuffer,
  shouldAutoReopenTerminal,
  shouldBroadcastTerminalInput,
  syncXtermViewport,
  triggerAltRedrawNudge,
  type TerminalDisconnectKind,
  type TerminalSearchMatch,
} from "../../core/terminalHelpers";
import { resolveMonoFontFamily, resolveTermTheme } from "../../core/themes";
import { resolveDeviceTerminalStartup } from "../../core/terminalTemplates";
import { dispatchTerminalSteps } from "../../store/slices/terminalSlice";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import {
  TermContextMenu,
  TermSearchBar,
  type TermContextMenuState,
} from "./TerminalPaneOverlays";

interface XtermPaneProps {
  ownerDeviceId: string;
  tabId: string;
  leaf: TermPaneLeaf;
  isFocused: boolean;
  isHidden?: boolean;
}

const RESIZE_DEBOUNCE_MS = 80;
const DRAWER_TRANSITION_SETTLE_MS = 240;
const ALT_REDRAW_NUDGE_MS = 45;

interface FitSyncOptions {
  forceFit?: boolean;
  forceResize?: boolean;
  remeasureFont?: boolean;
}

function remeasureXtermCharSize(term: Terminal): void {
  const core = (
    term as unknown as {
      _core?: { _charSizeService?: { measure?: () => void } };
    }
  )._core;
  core?._charSizeService?.measure?.();
}

export const XtermPane = memo(function XtermPane({
  ownerDeviceId,
  tabId,
  leaf,
  isFocused,
  isHidden = false,
}: XtermPaneProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(leaf.sessionId);
  // Tracks which backend session is already attached & hydrated on this xterm instance,
  // preventing duplicate scrollback replay when `bindPaneSession` updates `leaf.sessionId`.
  const attachedSessionRef = useRef<string | null>(null);
  // Tracks which backend session has completed initial scrollback hydration so early
  // ResizeObserver/effect timers never race a SIGWINCH ahead of `finishHydration`.
  const hydratedSessionRef = useRef<string | null>(null);
  // Monotonic generation token so a cancelled/older mount's async scrollback IPC
  // can NEVER clobber a newer mount's live listener or attachedSessionRef (e.g. StrictMode / fast tab switch).
  const attachGenRef = useRef<number>(0);
  // Suppresses xterm synthesized query responses (DA1/DA2/OSC10/OSC11/CPR) while replaying
  // scrollback so Vim/shell NEVER receives a flood of escape reply garbage.
  const isHydratingRef = useRef<boolean>(false);
  const hasRenderedHistoryRef = useRef<boolean>(false);
  const unsubRef = useRef<() => void>(() => {});
  const lastSentSizeRef = useRef<{ sid: string | null; cols: number; rows: number }>({
    sid: null,
    cols: 0,
    rows: 0,
  });
  const resizeTimerRef = useRef<number | null>(null);
  const altResizedLocallyRef = useRef<boolean>(false);
  const fitAndSyncRef = useRef<(opts?: FitSyncOptions) => void>(() => {});
  const syncViewportRef = useRef<(force?: boolean) => void>(() => {});

  const uiTheme = useWorkbenchStore((s) => s.prefs.uiTheme);
  const termTheme = useWorkbenchStore((s) => s.prefs.termTheme);
  const fontSize = useWorkbenchStore((s) => s.prefs.fontSize);
  const monoFont = useWorkbenchStore((s) => s.monoFont);
  const logFontWeight = useWorkbenchStore((s) => s.logFontWeight);
  const isDrawerOpen = useWorkbenchStore(
    (s) => Boolean(s.termWorkspaces[ownerDeviceId]?.open),
  );
  const isDrawerMax = useWorkbenchStore(
    (s) => Boolean(s.termWorkspaces[ownerDeviceId]?.max),
  );
  const dockPos = useWorkbenchStore((s) => s.layout.dockPos);
  const isLocalDevice = useWorkbenchStore(
    (s) => s.devices.find((d) => d.id === leaf.deviceId)?.kind === "local",
  );
  const devicePhase = useWorkbenchStore(
    (s) => s.runtimes[leaf.deviceId]?.phase.phase,
  );
  const deviceEpoch = useWorkbenchStore(
    (s) => s.runtimes[leaf.deviceId]?.connEpoch ?? 0,
  );
  const deviceHasTransport = useWorkbenchStore(
    (s) => Boolean(s.runtimes[leaf.deviceId]?.hasTransport),
  );
  const bindPaneSession = useWorkbenchStore((s) => s.bindPaneSession);
  const markPaneOpened = useWorkbenchStore((s) => s.markPaneOpened);
  const consumePanePendingCommand = useWorkbenchStore((s) => s.consumePanePendingCommand);
  const splitTerminalPane = useWorkbenchStore((s) => s.splitTerminalPane);
  const openTerminalPalette = useWorkbenchStore((s) => s.openTerminalPalette);
  const paletteOpen = useWorkbenchStore((s) => s.termPalette.open);

  type DisconnectState =
    | { kind: "none" }
    | { kind: "recoverable"; reason: string; failedReadyEpoch: number | null }
    | { kind: "exited"; reason: string };

  const [disconnectState, setDisconnectState] = useState<DisconnectState>({ kind: "none" });
  const [connectAttempt, setConnectAttempt] = useState(0);
  const [ctxMenu, setCtxMenu] = useState<TermContextMenuState | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatches, setSearchMatches] = useState<TerminalSearchMatch[]>([]);
  const [searchIdx, setSearchIdx] = useState(0);

  const isDrawerOpenRef = useRef(isDrawerOpen);
  isDrawerOpenRef.current = isDrawerOpen;
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const isHiddenRef = useRef(isHidden);
  isHiddenRef.current = isHidden;
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const isLocalDeviceRef = useRef(isLocalDevice);
  isLocalDeviceRef.current = isLocalDevice;
  const devicePhaseRef = useRef(devicePhase);
  devicePhaseRef.current = devicePhase;
  const deviceEpochRef = useRef(deviceEpoch);
  deviceEpochRef.current = deviceEpoch;
  const deviceHasTransportRef = useRef(deviceHasTransport);
  deviceHasTransportRef.current = deviceHasTransport;
  const disconnectKindRef = useRef<TerminalDisconnectKind>("none");
  disconnectKindRef.current = disconnectState.kind;
  const sessionEpochRef = useRef<number>(deviceEpoch);
  sessionIdRef.current = leaf.sessionId;

  const manualReconnect = useCallback(() => {
    disconnectKindRef.current = "none";
    setDisconnectState({ kind: "none" });
    setConnectAttempt((c) => c + 1);
  }, []);

  const focusTerminalIfAllowed = useCallback(() => {
    const term = termRef.current;
    if (
      !term ||
      !isDrawerOpenRef.current ||
      !isFocusedRef.current ||
      isHiddenRef.current ||
      searchOpenRef.current
    ) {
      return;
    }
    const state = useWorkbenchStore.getState();
    if (
      state.settingsOpen ||
      state.fleetHubOpen ||
      state.deviceModal.open ||
      state.browserPopoverOpen ||
      state.editorTarget ||
      state.termPalette.open
    ) {
      return;
    }
    if (term.textarea && document.activeElement !== term.textarea) {
      term.focus();
    }
  }, []);

  const openSearchWithSelection = useCallback(() => {
    const term = termRef.current;
    if (term?.hasSelection()) {
      const sel = term.getSelection().trim();
      if (sel.length > 0 && sel.length <= 80 && !sel.includes("\n")) {
        setSearchQuery(sel);
      }
    }
    setSearchOpen(true);
  }, []);

  const openSearchRef = useRef(openSearchWithSelection);
  openSearchRef.current = openSearchWithSelection;

  const copySelection = useCallback(() => {
    const term = termRef.current;
    if (!term || !term.hasSelection()) return;
    const text = term.getSelection();
    if (!text) return;
    void writeClipboardText(text).catch((err) => {
      console.warn("[terminal] copy clipboard failed:", err);
    });
  }, []);

  const pasteClipboard = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    void readClipboardText()
      .then((text) => {
        if (text) {
          term.paste(text);
        }
        term.focus();
      })
      .catch((err) => {
        console.warn("[terminal] paste clipboard failed:", err);
        term.focus();
      });
  }, []);

  const copySelectionRef = useRef(copySelection);
  copySelectionRef.current = copySelection;
  const pasteClipboardRef = useRef(pasteClipboard);
  pasteClipboardRef.current = pasteClipboard;

  // Initialize xterm instance once per pane mount
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const mac = isMacPlatform();
    const resolvedTheme = resolveTermTheme(termTheme, uiTheme);
    const term = new Terminal({
      cursorBlink: isFocusedRef.current && isDrawerOpenRef.current,
      fontSize,
      fontFamily: resolveMonoFontFamily(monoFont),
      fontWeight: logFontWeight,
      fontWeightBold: Math.min(700, logFontWeight + 200),
      scrollback: 3000,
      theme: resolvedTheme.xterm,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try {
      fit.fit();
    } catch {
      // ignore initial 0-size layout frame
    }

    termRef.current = term;
    fitRef.current = fit;

    let disposed = false;
    let pendingViewportMicrotask = false;
    let forceNextRenderSync = true;
    let lastViewportSync = { canvasH: 0, rows: 0, bufType: "" };
    const syncViewportIfNeeded = (force = false) => {
      if (disposed || termRef.current !== term) return;
      const snap = readXtermViewportMetrics(term);
      if (!snap) return;
      if (
        !force &&
        snap.canvasH === lastViewportSync.canvasH &&
        snap.rows === lastViewportSync.rows &&
        snap.bufType === lastViewportSync.bufType
      ) {
        return;
      }
      if (syncXtermViewport(term)) {
        lastViewportSync = snap;
      }
      if (!pendingViewportMicrotask) {
        pendingViewportMicrotask = true;
        queueMicrotask(() => {
          pendingViewportMicrotask = false;
          if (disposed || termRef.current !== term) return;
          const post = readXtermViewportMetrics(term);
          if (post && syncXtermViewport(term)) {
            lastViewportSync = post;
          }
        });
      }
    };
    const armViewportResync = () => {
      forceNextRenderSync = true;
      syncViewportIfNeeded(true);
    };
    syncViewportRef.current = armViewportResync;
    armViewportResync();

    const sendBackendResize = (sid: string, cols: number, rows: number) => {
      void api.resizeTerminal(sid, cols, rows);
    };

    const scheduleBackendResize = (force = false) => {
      const sid = sessionIdRef.current;
      const t = termRef.current;
      if (!sid || !t || !isTauriRuntime()) return;
      if (hydratedSessionRef.current !== sid) return;
      const cols = t.cols;
      const rows = t.rows;
      const last = lastSentSizeRef.current;
      const altDirty = altResizedLocallyRef.current && t.buffer.active.type === "alternate";
      if (!force && !altDirty && last.sid === sid && last.cols === cols && last.rows === rows) {
        return;
      }
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
      }
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        const curSid = sessionIdRef.current;
        const curTerm = termRef.current;
        if (!curSid || !curTerm || !isTauriRuntime()) return;
        if (hydratedSessionRef.current !== curSid) return;
        const curLast = lastSentSizeRef.current;
        const needsAltNudge =
          altResizedLocallyRef.current && curTerm.buffer.active.type === "alternate";
        altResizedLocallyRef.current = false;
        const sameAsLast =
          curLast.sid === curSid &&
          curLast.cols === curTerm.cols &&
          curLast.rows === curTerm.rows;
        if (sameAsLast) {
          if (needsAltNudge && curTerm.cols > 20) {
            // Local alternate buffer was resized and returned to the same cols/rows within the
            // 80ms debounce window (e.g. rapid split-then-close), wiping Vim's cropped lines
            // locally without notifying the remote PTY; force a SIGWINCH repaint.
            triggerAltRedrawNudge(
              curSid,
              curTerm.cols,
              curTerm.rows,
              sendBackendResize,
              ALT_REDRAW_NUDGE_MS,
            );
            return;
          }
          if (!force) return;
        }
        cancelPendingRedrawNudge(curSid);
        lastSentSizeRef.current = {
          sid: curSid,
          cols: curTerm.cols,
          rows: curTerm.rows,
        };
        sendBackendResize(curSid, curTerm.cols, curTerm.rows);
      }, RESIZE_DEBOUNCE_MS);
    };

    let fitRaf: number | null = null;
    let dragFitTimer: number | null = null;
    let settleFitTimer: number | null = null;
    let lastFitBox = { w: 0, h: 0 };
    const runFitNow = (opts?: FitSyncOptions) => {
      if (
        !fitRef.current ||
        !termRef.current ||
        !isDrawerOpenRef.current ||
        isHiddenRef.current ||
        isHydratingRef.current
      ) {
        return;
      }
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (h < 24 || w < 40) return;
      const forceFit = Boolean(opts?.forceFit);
      const forceResize = Boolean(opts?.forceResize);
      if (
        !forceFit &&
        !forceResize &&
        Math.abs(w - lastFitBox.w) < 2 &&
        Math.abs(h - lastFitBox.h) < 2
      ) {
        return;
      }
      lastFitBox = { w, h };
      try {
        const prevCols = termRef.current.cols;
        const prevRows = termRef.current.rows;
        if (opts?.remeasureFont) {
          remeasureXtermCharSize(termRef.current);
        }
        fitRef.current.fit();
        if (
          termRef.current.buffer.active.type === "alternate" &&
          (termRef.current.cols !== prevCols || termRef.current.rows !== prevRows)
        ) {
          altResizedLocallyRef.current = true;
        }
        armViewportResync();
        scheduleBackendResize(forceResize);
      } catch {
        // ignore hidden container fit errors
      }
    };
    const fitAndSync = (opts?: FitSyncOptions) => {
      const bypassFreeze = Boolean(opts?.forceFit || opts?.forceResize);
      // Freeze expensive xterm fit() + scrollback reflow during 260ms sidebar/layout CSS transitions;
      // run a single clean fit once the transition settles (eliminates ~64 synchronous reflows across 4 panes).
      if (document.body.classList.contains("layout-animating") && !bypassFreeze) {
        if (settleFitTimer !== null) window.clearTimeout(settleFitTimer);
        settleFitTimer = window.setTimeout(() => {
          settleFitTimer = null;
          runFitNow({ forceFit: true });
        }, 300);
        return;
      }
      if (document.body.classList.contains("resizing") && !bypassFreeze) {
        if (dragFitTimer === null) {
          dragFitTimer = window.setTimeout(() => {
            dragFitTimer = null;
            runFitNow();
          }, 55);
        }
        return;
      }
      if (fitRaf !== null) cancelAnimationFrame(fitRaf);
      fitRaf = requestAnimationFrame(() => {
        fitRaf = null;
        runFitNow(opts);
      });
    };
    fitAndSyncRef.current = fitAndSync;
    const onLayoutSettled = () => {
      if (settleFitTimer !== null) {
        window.clearTimeout(settleFitTimer);
        settleFitTimer = null;
      }
      fitAndSync({ forceFit: true });
    };
    window.addEventListener("et:layout-settled", onLayoutSettled);

    // Platform-aware terminal shortcuts:
    // - macOS: Cmd+C/V/A/F/Shift+K work as standard terminal actions; ALL Ctrl+* pass to PTY (Vim/bash/tmux!)
    // - Win/Linux: Ctrl+Shift+C/V/F/K, Shift+Insert, Ctrl+Insert work as terminal actions; ALL single Ctrl+* pass to PTY!
    term.attachCustomKeyEventHandler((ev) => {
      const action = classifyTerminalShortcut(ev, mac);
      const isDown = ev.type === "keydown";

      switch (action) {
        case "copy":
          if (isDown) {
            if (!mac) ev.preventDefault();
            copySelectionRef.current();
          }
          return false;
        case "paste-native":
          // Let native WebKit paste event flow into xterm (preserves bracketed paste for Vim).
          // The textarea capture `paste` fallback below still catches empty clipboardData if needed.
          return true;
        case "paste-async":
          if (isDown) {
            ev.preventDefault();
            pasteClipboardRef.current();
          }
          return false;
        case "select-all":
          if (isDown) term.selectAll();
          return false;
        case "search":
          if (isDown) {
            ev.preventDefault();
            openSearchRef.current();
          }
          return false;
        case "clear":
          if (isDown) {
            ev.preventDefault();
            term.clear();
            if (isTauriRuntime()) {
              void api.clearTerminalScrollback(leaf.id).catch(() => {});
            }
          }
          return false;
        case "bubble-app":
          return false;
        case "pty":
          return true;
      }
    });

    // Guard against macOS WKWebView Chinese/CJK IME double-commit bug:
    // On WebKit, confirming IME composition (e.g. Pinyin Enter -> "ls" or Hanzi) can fire
    // BOTH `compositionend` and a duplicate textarea `input` within ~10-40ms, causing xterm
    // to emit the exact same committed string twice in `onData`.
    let imeCommit: { text: string; at: number; sentOnce: boolean } | null = null;
    const textarea = term.textarea;
    const onCompStart = () => {
      imeCommit = null;
    };
    const onCompEnd = (ev: CompositionEvent) => {
      const committed = ev.data || "";
      if (committed.length > 0) {
        imeCommit = { text: committed, at: performance.now(), sentOnce: false };
      }
    };
    // Guard against Linux WebKitGTK / WKWebView native paste events where clipboardData is stripped empty
    const onNativePasteCapture = (ev: ClipboardEvent) => {
      if (!isTauriRuntime()) return;
      const nativeText = ev.clipboardData?.getData("text/plain") ?? "";
      if (nativeText.length > 0) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      pasteClipboardRef.current();
    };
    textarea?.addEventListener("compositionstart", onCompStart);
    textarea?.addEventListener("compositionend", onCompEnd);
    textarea?.addEventListener("paste", onNativePasteCapture, true);

    // Input handler: supports single-pane AND broadcast across all panes in current tab!
    const dataDisposable = term.onData((data) => {
      // CRITICAL: Never send xterm's auto-responses to historical DA1/DA2/OSC11/CPR queries
      // during scrollback replay back into a live Vim/shell session!
      if (isHydratingRef.current) {
        return;
      }

      if (imeCommit) {
        const elapsed = performance.now() - imeCommit.at;
        if (elapsed < 90 && data === imeCommit.text) {
          if (imeCommit.sentOnce) {
            imeCommit = null;
            return; // Drop duplicate WKWebView IME commit
          }
          imeCommit.sentOnce = true;
        } else if (elapsed >= 90) {
          imeCommit = null;
        }
      }

      if (!isTauriRuntime()) {
        term.write(data === "\r" ? "\r\n" : data);
        return;
      }
      const state = useWorkbenchStore.getState();
      const tw = state.termWorkspaces[ownerDeviceId];
      const curTab = tw?.tabs.find((t) => t.id === tabId);
      if (
        tw?.broadcast &&
        curTab &&
        shouldBroadcastTerminalInput(data, {
          isFocused: isFocusedRef.current,
          isHidden: isHiddenRef.current,
          isDrawerOpen: isDrawerOpenRef.current,
        })
      ) {
        const sids = collectLeaves(curTab.root)
          .map((l) => l.sessionId)
          .filter((x): x is string => Boolean(x));
        if (sids.length > 0) {
          void api.broadcastTerminal(sids, data);
          return;
        }
      }
      if (sessionIdRef.current) {
        void api.writeTerminal(sessionIdRef.current, data);
      }
    });

    const renderDisposable = term.onRender(() => {
      if (forceNextRenderSync) {
        forceNextRenderSync = false;
        syncViewportIfNeeded(true);
        return;
      }
      syncViewportIfNeeded(false);
    });
    const resizeDisposable = term.onResize(() => armViewportResync());
    const bufferChangeDisposable = term.buffer.onBufferChange(() => {
      if (term.buffer.active.type !== "alternate") {
        altResizedLocallyRef.current = false;
      }
      armViewportResync();
    });

    const resizeObserver = new ResizeObserver(() => fitAndSync());
    resizeObserver.observe(el);

    if (document.fonts?.ready) {
      void document.fonts.ready.then(() =>
        fitAndSync({ forceFit: true, remeasureFont: true }),
      );
    }

    return () => {
      disposed = true;
      window.removeEventListener("et:layout-settled", onLayoutSettled);
      if (fitRaf !== null) cancelAnimationFrame(fitRaf);
      if (dragFitTimer !== null) {
        window.clearTimeout(dragFitTimer);
        dragFitTimer = null;
      }
      if (settleFitTimer !== null) {
        window.clearTimeout(settleFitTimer);
        settleFitTimer = null;
      }
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      altResizedLocallyRef.current = false;
      isHydratingRef.current = false;
      attachGenRef.current += 1;
      unsubRef.current();
      unsubRef.current = () => {};
      attachedSessionRef.current = null;
      hydratedSessionRef.current = null;
      fitAndSyncRef.current = () => {};
      syncViewportRef.current = () => {};
      textarea?.removeEventListener("compositionstart", onCompStart);
      textarea?.removeEventListener("compositionend", onCompEnd);
      textarea?.removeEventListener("paste", onNativePasteCapture, true);
      resizeObserver.disconnect();
      renderDisposable.dispose();
      resizeDisposable.dispose();
      bufferChangeDisposable.dispose();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // Intentionally mount once per pane ID; theme/font updates are applied reactively below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaf.id]);

  // Reactively update xterm theme, fontSize, unified monoFont & fontWeight + sync backend PTY size
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const resolvedTheme = resolveTermTheme(termTheme, uiTheme);
    term.options.theme = resolvedTheme.xterm;
    term.options.fontSize = fontSize;
    term.options.fontFamily = resolveMonoFontFamily(monoFont);
    term.options.fontWeight = logFontWeight;
    term.options.fontWeightBold = Math.min(700, logFontWeight + 200);
    // Container pixel box does not change when font metrics change, so force a real refit
    // and let `scheduleBackendResize` sync TIOCSWINSZ whenever cols/rows actually changed.
    fitAndSyncRef.current({ forceFit: true, remeasureFont: true });
  }, [uiTheme, termTheme, fontSize, monoFont, logFontWeight]);

  // Fit xterm when drawer opens, maximizes/restores, switches dock position, or unzooms sibling pane
  useEffect(() => {
    if (!isDrawerOpen || isHidden) return;
    fitAndSyncRef.current({ forceFit: true });
    const settleFitTimer = window.setTimeout(() => {
      fitAndSyncRef.current({ forceFit: true });
    }, DRAWER_TRANSITION_SETTLE_MS);
    return () => {
      window.clearTimeout(settleFitTimer);
    };
  }, [isDrawerOpen, isDrawerMax, dockPos, isHidden]);

  // Focus/blur xterm and blink cursor ONLY on the single active pane (kills N-1 idle repaint timers!)
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.cursorBlink = isFocused && isDrawerOpen && !isHidden;
    if (!isDrawerOpen || isHidden) {
      term.blur();
      return;
    }
    if (!isFocused) {
      return;
    }
    const raf = requestAnimationFrame(() => {
      focusTerminalIfAllowed();
    });
    // WebKit may ignore `.focus()` on frame 1 while `.dock` transitions from visibility:hidden/height:0;
    // reaffirm focus once layout is visible and again after the slide transition settles.
    const earlyFocusTimer = window.setTimeout(() => {
      focusTerminalIfAllowed();
    }, 65);
    const settleTimer = window.setTimeout(() => {
      focusTerminalIfAllowed();
    }, DRAWER_TRANSITION_SETTLE_MS);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(earlyFocusTimer);
      window.clearTimeout(settleTimer);
    };
  }, [isFocused, isDrawerOpen, isHidden, searchOpen, focusTerminalIfAllowed]);

  // Run buffer search whenever search query changes while open
  useEffect(() => {
    if (!searchOpen) return;
    const term = termRef.current;
    if (!term || !searchQuery) {
      setSearchMatches([]);
      setSearchIdx(0);
      term?.clearSelection();
      return;
    }
    const hits = searchTerminalBuffer(term.buffer.active, searchQuery);
    setSearchMatches(hits);
    if (hits.length > 0) {
      const latestIdx = hits.length - 1;
      setSearchIdx(latestIdx);
      const hit = hits[latestIdx];
      term.select(hit.col, hit.row, hit.length);
      term.scrollToLine(Math.max(0, hit.row - Math.floor(term.rows / 3)));
    } else {
      setSearchIdx(0);
      term.clearSelection();
    }
  }, [searchOpen, searchQuery]);

  const jumpToSearchMatch = useCallback(
    (nextIndex: number) => {
      const term = termRef.current;
      if (!term || searchMatches.length === 0) return;
      const wrapped =
        ((nextIndex % searchMatches.length) + searchMatches.length) % searchMatches.length;
      setSearchIdx(wrapped);
      const hit = searchMatches[wrapped];
      term.select(hit.col, hit.row, hit.length);
      term.scrollToLine(Math.max(0, hit.row - Math.floor(term.rows / 3)));
    },
    [searchMatches],
  );

  // Open or re-attach backend Rust PTY session with lossless seq-ordered, query-safe replay
  useEffect(() => {
    if (leaf.sessionId && attachedSessionRef.current === leaf.sessionId) {
      return;
    }
    // Wait for either automatic device recovery or explicit user reconnect once exited/dropped
    if (!leaf.sessionId && disconnectKindRef.current !== "none") {
      return;
    }

    let cancelled = false;

    const attachAndHydrate = async (
      sid: string,
      resetBeforeReplay: boolean,
    ): Promise<boolean> => {
      const myGen = ++attachGenRef.current;
      unsubRef.current();
      hydratedSessionRef.current = null;
      altResizedLocallyRef.current = false;
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      let hydratedSeq: number | null = null;

      const unsubData = subscribeTerminalData(sid, (bytes, seq) => {
        if (attachGenRef.current !== myGen) return;
        if (hydratedSeq === null) return;
        if (seq === 0 || seq > hydratedSeq) {
          termRef.current?.write(bytes);
        }
      });
      // Preserve per-chunk `seq` boundaries in terminalBus while fetching & replaying scrollback
      // so rAF coalescing can never merge an already-hydrated chunk with a newer live chunk.
      pauseTerminalSession(sid);

      const unsubExit = subscribeTerminalExit(sid, (reason, recoverable) => {
        if (attachGenRef.current !== myGen) return;
        // Invalidate any in-flight `terminalScrollback` / `term.write` hydration for this dead session
        // so a late snapshot can never re-enter alt screen, send resize, or re-bind the exited SID.
        attachGenRef.current += 1;
        isHydratingRef.current = false;
        altResizedLocallyRef.current = false;
        cancelPendingRedrawNudge(sid);
        if (resizeTimerRef.current !== null) {
          window.clearTimeout(resizeTimerRef.current);
          resizeTimerRef.current = null;
        }
        const term = termRef.current;
        if (term) {
          // If a remote full-screen TUI (htop/vim/less) died without sending rmcup, exit
          // alternate screen and restore cursor/mouse/scroll state before printing exit banner.
          if (term.buffer.active.type === "alternate") {
            term.write("\x1b[?1049l");
          }
          term.write(SAFE_EXIT_MODE_RESET);
          term.writeln(`\r\n\x1b[90m[${reason}]\x1b[0m`);
        }
        attachedSessionRef.current = null;
        hydratedSessionRef.current = null;
        if (sessionIdRef.current === sid) {
          sessionIdRef.current = null;
        }
        if (recoverable && !isLocalDeviceRef.current) {
          disconnectKindRef.current = "recoverable";
          setDisconnectState({
            kind: "recoverable",
            reason,
            failedReadyEpoch: sessionEpochRef.current,
          });
        } else {
          disconnectKindRef.current = "exited";
          setDisconnectState({ kind: "exited", reason });
        }
        bindPaneSession(ownerDeviceId, tabId, leaf.id, null);
      });

      unsubRef.current = () => {
        unsubData();
        unsubExit();
      };
      attachedSessionRef.current = sid;
      sessionIdRef.current = sid;

      const snap = await api.terminalScrollback(sid);
      // If a newer mount/attachment started, session exited, or pane unmounted, bail out cleanly!
      if (attachGenRef.current !== myGen || !termRef.current) {
        return false;
      }

      const term = termRef.current;
      const replayBytes = decodeBase64ToBytes(snap.dataB64);
      let completed = false;

      const finishHydration = () => {
        // Only abort if the pane unmounted, session exited, or a newer attachment superseded `myGen`.
        // Do NOT abort merely because `bindPaneSession` updated `leaf.sessionId` to this exact `sid`!
        if (attachGenRef.current !== myGen || !termRef.current) return;
        completed = true;
        isHydratingRef.current = false;
        altResizedLocallyRef.current = false;
        hasRenderedHistoryRef.current = true;
        hydratedSessionRef.current = sid;
        hydratedSeq = snap.seq;
        // Atomically drop chunks already included in `snap` and deliver strictly newer live chunks
        resumeTerminalSession(sid, snap.seq);
        if (termRef.current) {
          const el = hostRef.current;
          if (
            fitRef.current &&
            isDrawerOpenRef.current &&
            !isHiddenRef.current &&
            el &&
            el.clientWidth >= 40 &&
            el.clientHeight >= 24
          ) {
            try {
              fitRef.current.fit();
              syncViewportRef.current(true);
            } catch {
              // ignore hidden container fit errors
            }
          }
          const cols = termRef.current.cols;
          const rows = termRef.current.rows;
          lastSentSizeRef.current = { sid, cols, rows };
          const needsAltRedrawNudge =
            snap.inAltScreen && cols > 20 && (snap.altTruncated || resetBeforeReplay);
          if (needsAltRedrawNudge) {
            // Re-attached or truncated live TUI (vim/htop/tmux): the remote kernel drops
            // duplicate TIOCSWINSZ when cols/rows match, so nudge cols-1 -> cols at session level
            // (survives fast tab switches so a live PTY is never stranded at cols-1).
            triggerAltRedrawNudge(
              sid,
              cols,
              rows,
              (targetSid, c, r) => {
                void api.resizeTerminal(targetSid, c, r);
              },
              ALT_REDRAW_NUDGE_MS,
            );
          } else {
            cancelPendingRedrawNudge(sid);
            void api.resizeTerminal(sid, cols, rows);
          }
        }
        focusTerminalIfAllowed();

        // Flush any command queued while the PTY session was opening (e.g. ⌘J on closed drawer)
        const latestTw = useWorkbenchStore.getState().termWorkspaces[ownerDeviceId];
        const latestTab = latestTw?.tabs.find((t) => t.id === tabId);
        const latestLeaf = latestTab
          ? collectLeaves(latestTab.root).find((l) => l.id === leaf.id)
          : undefined;
        if (latestLeaf?.pendingCommand) {
          const queued = latestLeaf.pendingCommand;
          consumePanePendingCommand(ownerDeviceId, tabId, leaf.id);
          const isWinLocal =
            isLocalDeviceRef.current &&
            typeof navigator !== "undefined" &&
            /win/i.test(navigator.platform || navigator.userAgent || "");
          window.setTimeout(() => {
            if (sessionIdRef.current === sid) {
              void dispatchTerminalSteps(
                [sid],
                queued.command,
                queued.appendEnter,
                isWinLocal ? "\r" : "\n",
              );
            }
          }, 180);
        }
      };

      let wrotePreExit = false;
      if (resetBeforeReplay) {
        isHydratingRef.current = true;
        term.reset();
      } else if (term.buffer.active.type === "alternate") {
        isHydratingRef.current = true;
        wrotePreExit = true;
        if (replayBytes.length > 0) {
          term.write(`\x1b[?1049l${SAFE_EXIT_MODE_RESET}`);
        }
      }
      if (replayBytes.length > 0) {
        isHydratingRef.current = true;
        await new Promise<void>((resolve) => {
          term.write(replayBytes, () => {
            finishHydration();
            resolve();
          });
        });
      } else if (wrotePreExit) {
        await new Promise<void>((resolve) => {
          term.write(`\x1b[?1049l${SAFE_EXIT_MODE_RESET}`, () => {
            finishHydration();
            resolve();
          });
        });
      } else {
        finishHydration();
      }
      return completed;
    };

    const boot = async () => {
      disconnectKindRef.current = "none";
      setDisconnectState({ kind: "none" });
      if (!isTauriRuntime()) {
        termRef.current?.writeln(
          "\x1b[90m[浏览器预览模式 · 请在 Tauri 桌面端连接真实 SSH 终端]\x1b[0m",
        );
        return;
      }

      // Case 1: Re-attaching an existing session after drawer collapse / split / tab switch
      if (leaf.sessionId) {
        const sid = leaf.sessionId;
        sessionEpochRef.current = deviceEpochRef.current;
        try {
          await attachAndHydrate(sid, true);
          return;
        } catch {
          if (cancelled) return;
          isHydratingRef.current = false;
          unsubRef.current();
          unsubRef.current = () => {};
          attachedSessionRef.current = null;
        hydratedSessionRef.current = null;
          // Fall straight through to Case 2 without clearing `leaf.sessionId` first so we don't
          // trigger a racing second `openTerminal` effect call on the same pane.
        }
      }

      // Case 2: Open a brand-new PTY session (continuing preserved per-pane scrollback history)
      try {
        const cols = termRef.current?.cols || 96;
        const rows = termRef.current?.rows || 24;
        const targetDevice = useWorkbenchStore
          .getState()
          .devices.find((d) => d.id === leaf.deviceId);
        const isReconnect = Boolean(leaf.hasOpenedOnce);
        const startup = resolveDeviceTerminalStartup({
          device: targetDevice,
          explicitCwd: leaf.cwd,
          explicitInitCmd: leaf.initCmdConsumed ? undefined : leaf.initCmd,
          skipDeviceInit: leaf.skipDeviceInit,
          isReconnect,
        });
        const info = await api.openTerminal(
          leaf.deviceId,
          cols,
          rows,
          startup.cwd,
          leaf.id,
          startup.initCmd,
        );
        if (cancelled) {
          void api.closeTerminal(info.sessionId, leaf.id, false);
          return;
        }
        markPaneOpened(ownerDeviceId, tabId, leaf.id);
        sessionEpochRef.current = info.connEpoch;
        // Attach & drain preserved history (if reconnecting) + early MOTD/prompt bytes BEFORE
        // binding into store so the subsequent `leaf.sessionId` render hits the early-return guard cleanly.
        const hydrated = await attachAndHydrate(info.sessionId, Boolean(info.inheritedHistory));
        if (!cancelled && hydrated && attachedSessionRef.current === info.sessionId) {
          bindPaneSession(ownerDeviceId, tabId, leaf.id, info.sessionId);
        }
      } catch (err) {
        if (!cancelled) {
          isHydratingRef.current = false;
          if (leaf.sessionId) {
            bindPaneSession(ownerDeviceId, tabId, leaf.id, null);
          }
          if (!hasRenderedHistoryRef.current) {
            try {
              const archived = await api.terminalScrollback(null, leaf.id);
              if (!cancelled && termRef.current && archived.dataB64) {
                const replayBytes = decodeBase64ToBytes(archived.dataB64);
                if (replayBytes.length > 0) {
                  hasRenderedHistoryRef.current = true;
                  termRef.current.reset();
                  termRef.current.write(replayBytes);
                }
              }
            } catch {
              // ignore archive fetch failure
            }
          }
          const reason = extractErrorMessage(err);
          if (!isLocalDeviceRef.current) {
            const wasReady =
              isDeviceRuntimeReady(devicePhaseRef.current) &&
              deviceHasTransportRef.current;
            disconnectKindRef.current = "recoverable";
            setDisconnectState({
              kind: "recoverable",
              reason,
              failedReadyEpoch: wasReady ? deviceEpochRef.current : null,
            });
          } else {
            disconnectKindRef.current = "exited";
            setDisconnectState({ kind: "exited", reason });
          }
        }
      }
    };

    void boot();

    return () => {
      cancelled = true;
      isHydratingRef.current = false;
    };
  }, [
    leaf.id,
    leaf.deviceId,
    leaf.sessionId,
    leaf.cwd,
    leaf.initCmd,
    leaf.skipDeviceInit,
    ownerDeviceId,
    tabId,
    bindPaneSession,
    markPaneOpened,
    consumePanePendingCommand,
    connectAttempt,
    focusTerminalIfAllowed,
  ]);

  // Return keyboard focus smoothly to the active pane after closing the command palette
  const prevPaletteOpenRef = useRef(paletteOpen);
  useEffect(() => {
    const wasOpen = prevPaletteOpenRef.current;
    prevPaletteOpenRef.current = paletteOpen;
    if (wasOpen && !paletteOpen) {
      const id = requestAnimationFrame(() => focusTerminalIfAllowed());
      return () => cancelAnimationFrame(id);
    }
    return undefined;
  }, [paletteOpen, focusTerminalIfAllowed]);

  // Automatically reopen sessions dropped by network/SSH disconnects once the device reconnects
  useEffect(() => {
    if (disconnectState.kind !== "recoverable") return;
    if (
      !shouldAutoReopenTerminal({
        sessionId: leaf.sessionId,
        disconnectKind: disconnectState.kind,
        devicePhase,
        deviceHasTransport,
        deviceEpoch,
        failedReadyEpoch: disconnectState.failedReadyEpoch,
        isLocalDevice,
      })
    ) {
      return;
    }
    termRef.current?.writeln("\r\n\x1b[90m[设备已恢复连接，正在自动重开会话…]\x1b[0m");
    disconnectKindRef.current = "none";
    setDisconnectState({ kind: "none" });
    setConnectAttempt((c) => c + 1);
  }, [
    leaf.sessionId,
    disconnectState,
    devicePhase,
    deviceHasTransport,
    deviceEpoch,
    isLocalDevice,
  ]);

  const handleCloseCtxMenu = useCallback(() => setCtxMenu(null), []);

  const isDisconnected = disconnectState.kind !== "none" && !leaf.sessionId;
  const isWaitingReconnect =
    disconnectState.kind === "recoverable" && isDeviceRuntimeReconnecting(devicePhase);

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        position: "relative",
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        setCtxMenu({
          x: e.clientX,
          y: e.clientY,
          hasSelection: Boolean(termRef.current?.hasSelection()),
        });
      }}
    >
      <div className="xterm-shell">
        <div ref={hostRef} className="xterm-host" />
      </div>

      <TermSearchBar
        open={searchOpen}
        query={searchQuery}
        matchCount={searchMatches.length}
        activeIndex={searchIdx}
        onQueryChange={setSearchQuery}
        onPrev={() => jumpToSearchMatch(searchIdx - 1)}
        onNext={() => jumpToSearchMatch(searchIdx + 1)}
        onClose={() => {
          setSearchOpen(false);
          termRef.current?.clearSelection();
          termRef.current?.focus();
        }}
      />

      <TermContextMenu
        menu={ctxMenu}
        isDisconnected={isDisconnected}
        onClose={handleCloseCtxMenu}
        onCopy={copySelection}
        onSaveSnippet={() => {
          const sel = termRef.current?.getSelection().trim() || "";
          if (!sel) return;
          openTerminalPalette({
            draftCommand: sel,
            draftMode: "create",
            targetDeviceId: leaf.deviceId,
          });
        }}
        onPaste={pasteClipboard}
        onSelectAll={() => termRef.current?.selectAll()}
        onSearch={openSearchWithSelection}
        onClear={() => {
          termRef.current?.clear();
          if (isTauriRuntime()) {
            void api.clearTerminalScrollback(leaf.id).catch(() => {});
          }
          termRef.current?.focus();
        }}
        onSplitRight={() =>
          splitTerminalPane(ownerDeviceId, tabId, leaf.id, "right", leaf.deviceId)
        }
        onSplitBottom={() =>
          splitTerminalPane(ownerDeviceId, tabId, leaf.id, "bottom", leaf.deviceId)
        }
        onReconnect={manualReconnect}
      />

      {isDisconnected && (
        <div
          className="dock-offline"
          style={{
            position: "absolute",
            inset: 0,
            background: "color-mix(in srgb, var(--term-bg) 90%, transparent)",
          }}
        >
          {isWaitingReconnect ? (
            <>
              <b>设备重连中…</b>
              <span className="small">连接恢复后将自动重开会话</span>
              <button className="btn sm" style={{ marginTop: 6 }} disabled>
                <RefreshCw className="ic xs spin" /> 等待设备重连…
              </button>
            </>
          ) : (
            <>
              <b>{disconnectState.kind === "exited" ? "终端会话已结束" : "终端未连接"}</b>
              <span className="small">
                {disconnectState.reason}
                {disconnectState.kind === "recoverable" && " · 设备恢复连接后将自动重开"}
              </span>
              <button
                className="btn sm"
                style={{ marginTop: 6 }}
                onClick={manualReconnect}
              >
                <RefreshCw className="ic xs" /> 重新打开会话
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
});
