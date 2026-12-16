import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectLeaves,
  computeSplitLayout,
  orderPanesStably,
  removeLeaf,
  setSplitRatio,
  splitLeaf,
  type TermPaneLeaf,
} from "../splitTree";
import {
  dispatchTerminalData,
  dropPendingTerminalDataUpTo,
  pauseTerminalSession,
  resumeTerminalSession,
  subscribeTerminalData,
} from "../terminalBus";
import {
  cancelPendingRedrawNudge,
  classifyTerminalShortcut,
  formatShortcutHint,
  isAppPrimaryModifier,
  isDeviceRuntimeReady,
  isDeviceRuntimeReconnecting,
  readXtermViewportMetrics,
  resolveTermTabDotClass,
  SAFE_EXIT_MODE_RESET,
  searchTerminalBuffer,
  shouldAutoReopenTerminal,
  shouldBroadcastTerminalInput,
  syncXtermViewport,
  triggerAltRedrawNudge,
} from "../terminalHelpers";
import type { DeviceRuntimeSnapshot } from "../types";

describe("Recursive Terminal Split Tree", () => {
  it("splits left/right/top/bottom and collapses cleanly on close", () => {
    const root: TermPaneLeaf = {
      type: "leaf",
      id: "p1",
      deviceId: "dev-1",
      sessionId: "s1",
      title: "shell",
    };
    const p2: TermPaneLeaf = {
      type: "leaf",
      id: "p2",
      deviceId: "dev-2",
      sessionId: "s2",
      title: "shell 2",
    };
    const p3: TermPaneLeaf = {
      type: "leaf",
      id: "p3",
      deviceId: "dev-1",
      sessionId: "s3",
      title: "shell 3",
    };

    const s1 = splitLeaf(root, "p1", "right", p2, "sp-1");
    expect(collectLeaves(s1).map((l) => l.id)).toEqual(["p1", "p2"]);

    const s2 = splitLeaf(s1, "p2", "bottom", p3, "sp-2");
    expect(collectLeaves(s2).map((l) => l.id)).toEqual(["p1", "p2", "p3"]);

    const resized = setSplitRatio(s2, "sp-1", 0.99);
    expect(resized.type === "split" && resized.ratio).toBe(0.82);

    const afterRemove = removeLeaf(s2, "p2");
    expect(afterRemove).not.toBeNull();
    expect(collectLeaves(afterRemove!).map((l) => l.id)).toEqual(["p1", "p3"]);
  });

  it("computes flat split rects and preserves stable DOM pane order across left-split and right-close", () => {
    const p1: TermPaneLeaf = {
      type: "leaf",
      id: "p1",
      deviceId: "dev-1",
      sessionId: "s1",
      title: "shell",
    };
    const p2: TermPaneLeaf = {
      type: "leaf",
      id: "p2",
      deviceId: "dev-1",
      sessionId: "s2",
      title: "shell 2",
    };
    const p3: TermPaneLeaf = {
      type: "leaf",
      id: "p3",
      deviceId: "dev-1",
      sessionId: "s3",
      title: "shell 3",
    };

    // Single leaf occupies full [0..1] stage
    const single = computeSplitLayout(p1);
    expect(single.splitters).toEqual([]);
    expect(single.panes).toEqual([
      { leaf: p1, rect: { left: 0, top: 0, width: 1, height: 1 } },
    ]);
    let order = orderPanesStably(single.panes, []).nextOrder;
    expect(order).toEqual(["p1"]);

    // Splitting p2 to the LEFT of p1 places p2 visually at left=0, but keeps p1 first in DOM order!
    const leftSplit = splitLeaf(p1, "p1", "left", p2, "sp-1");
    const leftLayout = computeSplitLayout(leftSplit, { "sp-1": 0.4 });
    expect(leftLayout.splitters).toHaveLength(1);
    expect(leftLayout.splitters[0]).toMatchObject({
      splitId: "sp-1",
      dir: "row",
      ratio: 0.4,
      left: 0.4,
      top: 0,
      height: 1,
    });
    const orderedAfterLeftSplit = orderPanesStably(leftLayout.panes, order);
    order = orderedAfterLeftSplit.nextOrder;
    expect(order).toEqual(["p1", "p2"]);
    expect(orderedAfterLeftSplit.ordered[0].rect).toEqual({
      left: 0.4,
      top: 0,
      width: 0.6,
      height: 1,
    });
    expect(orderedAfterLeftSplit.ordered[1].rect).toEqual({
      left: 0,
      top: 0,
      width: 0.4,
      height: 1,
    });

    // Nested bottom split on p1 + closing p2 collapses cleanly back to p1/p3 without reordering p1
    const nested = splitLeaf(leftSplit, "p1", "bottom", p3, "sp-2");
    const nestedOrdered = orderPanesStably(computeSplitLayout(nested).panes, order);
    order = nestedOrdered.nextOrder;
    expect(order).toEqual(["p1", "p2", "p3"]);

    const afterCloseRight = removeLeaf(nested, "p2")!;
    const collapsed = computeSplitLayout(afterCloseRight);
    const collapsedOrdered = orderPanesStably(collapsed.panes, order);
    expect(collapsedOrdered.nextOrder).toEqual(["p1", "p3"]);
    expect(collapsedOrdered.ordered[0].rect).toEqual({
      left: 0,
      top: 0,
      width: 1,
      height: 0.5,
    });
    expect(collapsedOrdered.ordered[1].rect).toEqual({
      left: 0,
      top: 0.5,
      width: 1,
      height: 0.5,
    });

    // Closing p3 leaves p1 alone at full stage width while keeping index 0
    const backToSingle = removeLeaf(afterCloseRight, "p3")!;
    const finalLayout = computeSplitLayout(backToSingle);
    const finalOrdered = orderPanesStably(finalLayout.panes, collapsedOrdered.nextOrder);
    expect(finalOrdered.nextOrder).toEqual(["p1"]);
    expect(finalOrdered.ordered[0].rect).toEqual({
      left: 0,
      top: 0,
      width: 1,
      height: 1,
    });
  });
});

describe("Terminal Helpers", () => {
  it("isolates macOS Cmd from Ctrl so Vim/bash Ctrl shortcuts are never stolen", () => {
    expect(isAppPrimaryModifier({ metaKey: true, ctrlKey: false }, true)).toBe(true);
    expect(isAppPrimaryModifier({ metaKey: false, ctrlKey: true }, true)).toBe(false);
    expect(isAppPrimaryModifier({ metaKey: false, ctrlKey: true }, false)).toBe(true);
    expect(isAppPrimaryModifier({ metaKey: true, ctrlKey: false }, false)).toBe(false);
    expect(formatShortcutHint("⌘D", "Ctrl+Shift+D", true)).toBe("⌘D");
    expect(formatShortcutHint("⌘D", "Ctrl+Shift+D", false)).toBe("Ctrl+Shift+D");
  });

  it("finds all case-insensitive matches across terminal buffer lines", () => {
    const lines = ["[INFO] robot boot ok", "Error: motor timeout, error=2", "done"];
    const buffer = {
      length: lines.length,
      getLine: (y: number) => ({ translateToString: () => lines[y] ?? "" }),
    };

    expect(searchTerminalBuffer(buffer, "")).toEqual([]);
    expect(searchTerminalBuffer(buffer, "ERROR")).toEqual([
      { row: 1, col: 0, length: 5 },
      { row: 1, col: 22, length: 5 },
    ]);
  });

  it("computes honest terminal tab status dot from leaf sessions & runtime state", () => {
    const mkRuntime = (
      deviceId: string,
      phase: DeviceRuntimeSnapshot["phase"],
    ): DeviceRuntimeSnapshot => ({
      deviceId,
      connEpoch: 1,
      phase,
      freshness: "live",
      catchingUp: false,
      lastSyncedAt: null,
      activeRouteLabel: "直连",
      leases: [],
      hasTransport: true,
      updatedAt: "2026-11-29T00:00:00Z",
    });

    const liveLeaf: TermPaneLeaf = {
      type: "leaf",
      id: "p1",
      deviceId: "d1",
      sessionId: "s1",
      title: "shell",
    };
    const deadLeaf: TermPaneLeaf = {
      type: "leaf",
      id: "p2",
      deviceId: "d1",
      sessionId: null,
      title: "shell",
    };

    expect(
      resolveTermTabDotClass([liveLeaf], {
        d1: mkRuntime("d1", { phase: "active", latencyMs: 12, connectedAt: "" }),
      }),
    ).toBe("ok");
    expect(
      resolveTermTabDotClass([liveLeaf], {
        d1: mkRuntime("d1", {
          phase: "reconnecting",
          attempt: 1,
          nextRetryMs: 1000,
          reason: "drop",
        }),
      }),
    ).toBe("reconn");
    expect(
      resolveTermTabDotClass([deadLeaf], {
        d1: mkRuntime("d1", { phase: "offline", reason: "timeout" }),
      }),
    ).toBe("err");
    expect(
      resolveTermTabDotClass([deadLeaf], {
        d1: mkRuntime("d1", { phase: "cool", cooledAt: "" }),
      }),
    ).toBe("idle");
  });

  it("auto-reopens dropped SSH panes on device recovery without looping or reviving intentional exits", () => {
    expect(isDeviceRuntimeReady("active")).toBe(true);
    expect(isDeviceRuntimeReady("warmIdle")).toBe(true);
    expect(isDeviceRuntimeReady("reconnecting")).toBe(false);
    expect(isDeviceRuntimeReconnecting("reconnecting")).toBe(true);
    expect(isDeviceRuntimeReconnecting("connecting")).toBe(true);
    expect(isDeviceRuntimeReconnecting("offline")).toBe(false);

    // Dropped from epoch 3: must NOT fire while runtime still reports stale epoch 3
    expect(
      shouldAutoReopenTerminal({
        sessionId: null,
        disconnectKind: "recoverable",
        devicePhase: "active",
        deviceHasTransport: true,
        deviceEpoch: 3,
        failedReadyEpoch: 3,
        isLocalDevice: false,
      }),
    ).toBe(false);

    // Must NOT fire while device is still reconnecting or lacks transport
    expect(
      shouldAutoReopenTerminal({
        sessionId: null,
        disconnectKind: "recoverable",
        devicePhase: "reconnecting",
        deviceHasTransport: false,
        deviceEpoch: 4,
        failedReadyEpoch: 3,
        isLocalDevice: false,
      }),
    ).toBe(false);

    // Device recovered on new epoch 4 -> auto-reopen!
    expect(
      shouldAutoReopenTerminal({
        sessionId: null,
        disconnectKind: "recoverable",
        devicePhase: "active",
        deviceHasTransport: true,
        deviceEpoch: 4,
        failedReadyEpoch: 3,
        isLocalDevice: false,
      }),
    ).toBe(true);

    // Failed while device was offline/reconnecting (failedReadyEpoch = null):
    // recovering on the same epoch once transport becomes active should auto-reopen
    expect(
      shouldAutoReopenTerminal({
        sessionId: null,
        disconnectKind: "recoverable",
        devicePhase: "active",
        deviceHasTransport: true,
        deviceEpoch: 6,
        failedReadyEpoch: null,
        isLocalDevice: false,
      }),
    ).toBe(true);

    // Intentional shell exit (`exit` / Ctrl+D) must NEVER auto-reopen
    expect(
      shouldAutoReopenTerminal({
        sessionId: null,
        disconnectKind: "exited",
        devicePhase: "active",
        deviceHasTransport: true,
        deviceEpoch: 5,
        failedReadyEpoch: null,
        isLocalDevice: false,
      }),
    ).toBe(false);

    // Local PTY must NEVER auto-reopen
    expect(
      shouldAutoReopenTerminal({
        sessionId: null,
        disconnectKind: "recoverable",
        devicePhase: "active",
        deviceHasTransport: true,
        deviceEpoch: 2,
        failedReadyEpoch: null,
        isLocalDevice: true,
      }),
    ).toBe(false);
  });

  it("keeps vite.config esbuild syntax minification disabled so xterm 6 DECRQM never freezes Vim", () => {
    const viteConfigPath = resolve(__dirname, "../../../vite.config.ts");
    const viteConfig = readFileSync(viteConfigPath, "utf8");
    expect(viteConfig).toMatch(/minifySyntax:\s*false/);
    expect(viteConfig).toMatch(/minifyIdentifiers:\s*false/);

    const distAssetsDir = resolve(__dirname, "../../../dist/assets");
    if (existsSync(distAssetsDir)) {
      const xtermChunk = readdirSync(distAssetsDir).find(
        (f) => f.startsWith("terminal-xterm-") && f.endsWith(".js"),
      );
      if (xtermChunk) {
        const code = readFileSync(resolve(distAssetsDir, xtermChunk), "utf8");
        expect(code).not.toMatch(/void\s+0\s*\|\|\s*\([A-Za-z0-9_$]+\s*=\s*\{\}\)/);
      }
    }
  });

  it("drops already-hydrated terminalBus chunks without losing newer chunks in the same frame", async () => {
    const sid = "term-bus-hydration-test";
    const received: Array<{ text: string; seq: number }> = [];
    const decoder = new TextDecoder();
    const unsub = subscribeTerminalData(sid, (bytes, seq) => {
      received.push({ text: decoder.decode(bytes), seq });
    });

    dispatchTerminalData(sid, btoa("MOTD-part-1\r\n"), 1);
    dispatchTerminalData(sid, btoa("prompt$ "), 2);
    dropPendingTerminalDataUpTo(sid, 1);

    await new Promise((r) => setTimeout(r, 25));
    unsub();

    expect(received).toEqual([{ text: "prompt$ ", seq: 2 }]);
  });

  it("flushes terminalBus via fallback timer even when requestAnimationFrame is paused in background", async () => {
    const sid = "term-bus-bg-fallback-test";
    const received: string[] = [];
    const decoder = new TextDecoder();
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    // Simulate occluded macOS WKWebView where rAF callbacks never fire
    globalThis.requestAnimationFrame = () => 9999;
    globalThis.cancelAnimationFrame = () => {};
    const unsub = subscribeTerminalData(sid, (bytes) => {
      received.push(decoder.decode(bytes));
    });

    try {
      dispatchTerminalData(sid, btoa("bg-frame-1"), 1);
      await new Promise((r) => setTimeout(r, 160));
      expect(received).toEqual(["bg-frame-1"]);
    } finally {
      unsub();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it("classifies Linux/Windows & macOS terminal paste/copy shortcuts including IME Process keys and Insert", () => {
    const base = {
      key: "",
      code: "",
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
    };

    // Linux / Windows paste & copy
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, shiftKey: true, key: "V", code: "KeyV" }, false),
    ).toBe("paste-async");
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, shiftKey: true, key: "Process", code: "KeyV" }, false),
    ).toBe("paste-async");
    expect(
      classifyTerminalShortcut({ ...base, shiftKey: true, key: "Insert", code: "Insert" }, false),
    ).toBe("paste-async");
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, shiftKey: true, key: "C", code: "KeyC" }, false),
    ).toBe("copy");
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, key: "Insert", code: "Insert" }, false),
    ).toBe("copy");
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, shiftKey: true, key: "Process", code: "KeyF" }, false),
    ).toBe("search");

    // Single-Ctrl shortcuts must ALWAYS pass through to PTY on Linux/Windows (Vim/bash/tmux!)
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, key: "v", code: "KeyV" }, false),
    ).toBe("pty");
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, key: "c", code: "KeyC" }, false),
    ).toBe("pty");
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, key: "f", code: "KeyF" }, false),
    ).toBe("pty");
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, key: "d", code: "KeyD" }, false),
    ).toBe("pty");

    // App-level drawer / split shortcuts bubble cleanly
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, key: "`", code: "Backquote" }, false),
    ).toBe("bubble-app");
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, shiftKey: true, key: "D", code: "KeyD" }, false),
    ).toBe("bubble-app");

    // macOS Cmd+V uses native WebKit paste while Cmd+C copies
    expect(
      classifyTerminalShortcut({ ...base, metaKey: true, key: "v", code: "KeyV" }, true),
    ).toBe("paste-native");
    expect(
      classifyTerminalShortcut({ ...base, metaKey: true, key: "c", code: "KeyC" }, true),
    ).toBe("copy");
    expect(
      classifyTerminalShortcut({ ...base, ctrlKey: true, key: "v", code: "KeyV" }, true),
    ).toBe("pty");
  });

  it("wraps DECSTBM/DECOM inside DECSC/DECRC in SAFE_EXIT_MODE_RESET and stays aligned with Rust", () => {
    const decsc = SAFE_EXIT_MODE_RESET.indexOf("\x1b7");
    const decrc = SAFE_EXIT_MODE_RESET.indexOf("\x1b8");
    const decom = SAFE_EXIT_MODE_RESET.indexOf("\x1b[?6l");
    const decstbm = SAFE_EXIT_MODE_RESET.indexOf("\x1b[r");
    const sgrReset = SAFE_EXIT_MODE_RESET.lastIndexOf("\x1b[0m");

    expect(decsc).toBeGreaterThanOrEqual(0);
    expect(decrc).toBeGreaterThan(decsc);
    expect(decom).toBeGreaterThan(decsc);
    expect(decom).toBeLessThan(decrc);
    expect(decstbm).toBeGreaterThan(decsc);
    expect(decstbm).toBeLessThan(decrc);
    expect(sgrReset).toBeGreaterThan(decrc);
    expect(SAFE_EXIT_MODE_RESET).not.toContain("?1049l");

    // Verify exact parity with Rust `SAFE_MODE_RESET_SEQ`
    const rustScrollback = readFileSync(
      resolve(__dirname, "../../../../desktop/src-tauri/src/terminal/scrollback.rs"),
      "utf8",
    );
    const escaped = SAFE_EXIT_MODE_RESET.replace(/\x1b/g, "\\x1b");
    expect(rustScrollback).toContain(`b"${escaped}"`);
  });

  it("pauses terminalBus during hydration so rAF never merges pre- and post-snapshot chunks", async () => {
    const sid = "term-bus-pause-hydration-test";
    const received: Array<{ text: string; seq: number }> = [];
    const decoder = new TextDecoder();
    const unsub = subscribeTerminalData(sid, (bytes, seq) => {
      received.push({ text: decoder.decode(bytes), seq });
    });

    try {
      pauseTerminalSession(sid);
      dispatchTerminalData(sid, btoa("already-in-snapshot\r\n"), 5);
      dispatchTerminalData(sid, btoa("fresh-after-snapshot\r\n"), 6);

      // Even after an animation frame / timer elapses, paused chunks must NOT flush or merge early
      await new Promise((r) => setTimeout(r, 40));
      expect(received).toEqual([]);

      // Resume with hydratedSeq = 5 -> drops seq 5 cleanly and delivers ONLY seq 6
      resumeTerminalSession(sid, 5);
      expect(received).toEqual([{ text: "fresh-after-snapshot\r\n", seq: 6 }]);
    } finally {
      unsub();
    }
  });

  it("resyncs xterm 6 Viewport and clamps alternate-screen scroll dimensions to kill phantom scrollbars", () => {
    const calls: string[] = [];
    let latestYDisp: number | undefined = 12;
    let dims: { height: number; scrollHeight: number } | null = null;
    let pos: { scrollTop: number } | null = null;

    const altTerm = {
      rows: 36,
      buffer: { active: { type: "alternate" as const } },
      _core: {
        _renderService: { dimensions: { css: { canvas: { height: 648 } } } },
        _viewport: {
          get _latestYDisp() {
            return latestYDisp;
          },
          set _latestYDisp(v: number | undefined) {
            latestYDisp = v;
          },
          _sync: () => calls.push("sync"),
          _scrollableElement: {
            setScrollDimensions: (d: { height: number; scrollHeight: number }) => {
              dims = d;
              calls.push("dims");
            },
            setScrollPosition: (p: { scrollTop: number }) => {
              pos = p;
              calls.push("pos");
            },
          },
        },
      },
    };

    expect(readXtermViewportMetrics(altTerm)).toEqual({
      canvasH: 648,
      rows: 36,
      bufType: "alternate",
    });
    expect(syncXtermViewport(altTerm)).toBe(true);
    expect(latestYDisp).toBeUndefined();
    expect(calls).toEqual(["sync", "dims", "pos"]);
    expect(dims).toEqual({ height: 648, scrollHeight: 648 });
    expect(pos).toEqual({ scrollTop: 0 });

    // Normal buffer must sync via `_sync()` WITHOUT clobbering scrollback height or scrollTop
    const normalCalls: string[] = [];
    const normalTerm = {
      rows: 36,
      buffer: { active: { type: "normal" as const } },
      _core: {
        _renderService: { dimensions: { css: { canvas: { height: 648 } } } },
        _viewport: {
          _latestYDisp: 5,
          _sync: () => normalCalls.push("sync"),
          _scrollableElement: {
            setScrollDimensions: () => normalCalls.push("dims"),
            setScrollPosition: () => normalCalls.push("pos"),
          },
        },
      },
    };
    expect(syncXtermViewport(normalTerm)).toBe(true);
    expect(normalCalls).toEqual(["sync"]);

    // Collapsed 0-height drawer must skip sync cleanly
    const collapsedTerm = {
      rows: 24,
      buffer: { active: { type: "alternate" as const } },
      _core: {
        _renderService: { dimensions: { css: { canvas: { height: 0 } } } },
        _viewport: { _sync: () => normalCalls.push("collapsed") },
      },
    };
    expect(readXtermViewportMetrics(collapsedTerm)).toBeNull();
    expect(syncXtermViewport(collapsedTerm)).toBe(false);
    expect(normalCalls).toEqual(["sync"]);
  });

  it("blocks hidden/unfocused panes and terminal protocol auto-replies from broadcast fan-out", () => {
    const visibleFocused = { isFocused: true, isHidden: false, isDrawerOpen: true };
    expect(shouldBroadcastTerminalInput("ls -la\r", visibleFocused)).toBe(true);
    expect(shouldBroadcastTerminalInput("\x1b[A", visibleFocused)).toBe(true);

    // Hidden or unfocused panes must NEVER broadcast
    expect(
      shouldBroadcastTerminalInput("ls\r", { isFocused: true, isHidden: true, isDrawerOpen: true }),
    ).toBe(false);
    expect(
      shouldBroadcastTerminalInput("ls\r", { isFocused: false, isHidden: false, isDrawerOpen: true }),
    ).toBe(false);
    expect(
      shouldBroadcastTerminalInput("ls\r", { isFocused: true, isHidden: false, isDrawerOpen: false }),
    ).toBe(false);

    // Synthesized terminal query replies (CPR / DA1 / DA2 / DECRPM / OSC 11) must stay on source session
    expect(shouldBroadcastTerminalInput("\x1b[1;6R", visibleFocused)).toBe(false);
    expect(shouldBroadcastTerminalInput("\x1b[?1;2c", visibleFocused)).toBe(false);
    expect(shouldBroadcastTerminalInput("\x1b[>0;276;0c", visibleFocused)).toBe(false);
    expect(shouldBroadcastTerminalInput("\x1b[?2026;2$y", visibleFocused)).toBe(false);
    expect(
      shouldBroadcastTerminalInput("\x1b]11;rgb:1e1e/1e1e/1e1e\x07", visibleFocused),
    ).toBe(false);
  });

  it("completes paired session-level redraw nudge and cancels cleanly on explicit resize or exit", async () => {
    const sent: Array<[string, number, number]> = [];
    const send = (sid: string, cols: number, rows: number) => {
      sent.push([sid, cols, rows]);
    };

    triggerAltRedrawNudge("sid-nudge-1", 80, 24, send, 15);
    expect(sent).toEqual([["sid-nudge-1", 79, 24]]);

    await new Promise((r) => setTimeout(r, 35));
    expect(sent).toEqual([
      ["sid-nudge-1", 79, 24],
      ["sid-nudge-1", 80, 24],
    ]);

    // Cancelling before timer fires prevents stale restore on dead/resized session
    const sent2: Array<[string, number, number]> = [];
    triggerAltRedrawNudge("sid-nudge-2", 90, 30, (s, c, r) => sent2.push([s, c, r]), 20);
    cancelPendingRedrawNudge("sid-nudge-2");
    await new Promise((r) => setTimeout(r, 35));
    expect(sent2).toEqual([["sid-nudge-2", 89, 30]]);
  });
});
