import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { TitleBar } from "./features/chrome/TitleBar";
import { ToastStack } from "./features/chrome/ToastStack";
import { UpdateBanner } from "./features/chrome/UpdateBanner";
import { FileExplorer } from "./features/explorer/FileExplorer";
import { LogCanvas } from "./features/logs/LogCanvas";
import { TerminalDrawer } from "./features/terminal/TerminalDrawer";
import { collectLeaves, findLeaf } from "./core/splitTree";

const BrowserPopover = lazy(() =>
  import("./features/browser/BrowserPopover").then((m) => ({ default: m.BrowserPopover })),
);
const DeviceModal = lazy(() =>
  import("./features/devices/DeviceModal").then((m) => ({ default: m.DeviceModal })),
);
const FleetHub = lazy(() =>
  import("./features/devices/FleetHub").then((m) => ({ default: m.FleetHub })),
);
const RemoteEditorDrawer = lazy(() =>
  import("./features/editor/RemoteEditorDrawer").then((m) => ({
    default: m.RemoteEditorDrawer,
  })),
);
const SettingsModal = lazy(() =>
  import("./features/settings/SettingsModal").then((m) => ({ default: m.SettingsModal })),
);
const FileStudio = lazy(() =>
  import("./features/transfer/FileStudio").then((m) => ({ default: m.FileStudio })),
);
const QuickLookModal = lazy(() =>
  import("./features/preview/QuickLookModal").then((m) => ({ default: m.QuickLookModal })),
);
import { usePreviewStore } from "./features/preview/usePreviewStore";
import {
  formatShortcutHint,
  isAppPrimaryModifier,
  isMacPlatform,
  isTerminalEventTarget,
} from "./core/terminalHelpers";
import { todayIso } from "./store/types";
import { useWorkbenchStore } from "./store/useWorkbenchStore";

export function App() {
  const init = useWorkbenchStore((s) => s.init);
  const explorerOpen = useWorkbenchStore((s) => s.explorerOpen);
  const fleetHubOpen = useWorkbenchStore((s) => s.fleetHubOpen);
  const fileStudioOpen = useWorkbenchStore((s) => s.fileStudioOpen);
  const layout = useWorkbenchStore((s) => s.layout);
  const setLayout = useWorkbenchStore((s) => s.setLayout);
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const termPinned = useWorkbenchStore((s) => s.termPinned);
  const openTerminalDrawer = useWorkbenchStore((s) => s.openTerminalDrawer);
  const closeTerminalDrawer = useWorkbenchStore((s) => s.closeTerminalDrawer);
  const termOpen = useWorkbenchStore((s) =>
    Boolean(s.activeDeviceId && s.termWorkspaces[s.activeDeviceId]?.open),
  );
  const termMax = useWorkbenchStore((s) =>
    Boolean(
      s.activeDeviceId &&
        s.termWorkspaces[s.activeDeviceId]?.open &&
        s.termWorkspaces[s.activeDeviceId]?.max,
    ),
  );
  const termPaneCount = useWorkbenchStore((s) => {
    const tw = s.activeDeviceId ? s.termWorkspaces[s.activeDeviceId] : undefined;
    if (!tw) return 0;
    return tw.tabs.reduce((acc, tab) => acc + collectLeaves(tab.root).length, 0);
  });
  const dragPayload = useWorkbenchStore((s) => s.dragPayload);
  const editorActive = useWorkbenchStore((s) => Boolean(s.editorTarget));
  const previewOpen = usePreviewStore((s) => s.open);
  const settingsOpen = useWorkbenchStore((s) => s.settingsOpen);
  const deviceModalOpen = useWorkbenchStore((s) => s.deviceModal.open);
  const browserPopoverOpen = useWorkbenchStore((s) => s.browserPopoverOpen);

  // Mount heavy overlays lazily on first open, then keep mounted so exit transitions work smoothly.
  const [everMounted, setEverMounted] = useState({
    fleet: false,
    studio: false,
    editor: false,
    preview: false,
    settings: false,
    deviceModal: false,
    browser: false,
  });
  useEffect(() => {
    if (
      (fleetHubOpen && !everMounted.fleet) ||
      (fileStudioOpen && !everMounted.studio) ||
      (editorActive && !everMounted.editor) ||
      (previewOpen && !everMounted.preview) ||
      (settingsOpen && !everMounted.settings) ||
      (deviceModalOpen && !everMounted.deviceModal) ||
      (browserPopoverOpen && !everMounted.browser)
    ) {
      setEverMounted((prev) => ({
        fleet: prev.fleet || fleetHubOpen,
        studio: prev.studio || fileStudioOpen,
        editor: prev.editor || editorActive,
        preview: prev.preview || previewOpen,
        settings: prev.settings || settingsOpen,
        deviceModal: prev.deviceModal || deviceModalOpen,
        browser: prev.browser || browserPopoverOpen,
      }));
    }
  }, [
    fleetHubOpen,
    fileStudioOpen,
    editorActive,
    previewOpen,
    settingsOpen,
    deviceModalOpen,
    browserPopoverOpen,
    everMounted,
  ]);

  const sidebarRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const prevExplorerOpenRef = useRef(explorerOpen);

  // Mark body during 260ms sidebar width animation so 4-pane XtermPane & LogVirtualList
  // defer expensive fit()/reflow until transition settles (prevents ~64 sync reflows in 260ms).
  useEffect(() => {
    if (prevExplorerOpenRef.current === explorerOpen) return;
    prevExplorerOpenRef.current = explorerOpen;
    document.body.classList.add("layout-animating");
    const timer = window.setTimeout(() => {
      document.body.classList.remove("layout-animating");
      window.dispatchEvent(new CustomEvent("et:layout-settled"));
    }, 280);
    return () => {
      window.clearTimeout(timer);
      document.body.classList.remove("layout-animating");
    };
  }, [explorerOpen]);

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    void init().then((fn) => {
      if (disposed) {
        fn();
      } else {
        cleanup = fn;
      }
    });
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [init]);

  // Auto-check for newer log dates & throttled update refresh when returning to the window (e.g. next day or after sleep)
  useEffect(() => {
    let lastCheckedDate = todayIso();
    let lastCheckedAt = Date.now();
    const onWake = () => {
      if (document.visibilityState === "hidden") return;
      const state = useWorkbenchStore.getState();
      if (state.booted) {
        void state.maybeAutoCheckForUpdates("wake");
      }
      const now = Date.now();
      const today = todayIso();
      const dayChanged = today !== lastCheckedDate;
      if (!dayChanged && now - lastCheckedAt < 60_000) return;
      lastCheckedDate = today;
      lastCheckedAt = now;

      const devId = state.activeDeviceId;
      if (!devId) return;
      if (state.runtimes[devId]?.phase.phase !== "active") return;
      void state.refreshLogTree(devId);
    };
    const onOnline = () => {
      const state = useWorkbenchStore.getState();
      if (state.booted) {
        void state.maybeAutoCheckForUpdates("online");
      }
    };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  // Global keyboard shortcuts matching finalized workbench UX
  useEffect(() => {
    const mac = isMacPlatform();
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isAppPrimaryModifier(e, mac)) return;
      if (usePreviewStore.getState().open) return;
      const key = e.key.toLowerCase();
      const inTerminal = isTerminalEventTarget(e.target);
      const state = useWorkbenchStore.getState();

      // Always allow toggling terminal drawer & settings
      if (key === "`" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        state.toggleTerminal();
        return;
      }
      if (key === "," && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        state.setSettingsOpen(!state.settingsOpen);
        return;
      }

      // Terminal command palette: Cmd+J (macOS) / Ctrl+Shift+J (Win/Linux)
      const isKeyJ = key === "j" || e.code === "KeyJ";
      if (
        isKeyJ &&
        state.activeDeviceId &&
        (mac ? !e.shiftKey && !e.altKey : e.shiftKey && !e.altKey) &&
        !state.settingsOpen &&
        !state.deviceModal.open &&
        !state.fleetHubOpen &&
        !state.editorTarget
      ) {
        e.preventDefault();
        if (state.termPalette.open) {
          state.closeTerminalPalette();
        } else {
          state.openTerminalPalette({ draftMode: "search" });
        }
        return;
      }

      // Zoom/unzoom focused terminal split pane: Cmd+Shift+Enter (macOS) / Ctrl+Shift+Enter (Win/Linux)
      const isKeyEnter = key === "enter" || e.code === "Enter";
      if (
        isKeyEnter &&
        e.shiftKey &&
        !e.altKey &&
        inTerminal &&
        state.activeDeviceId &&
        !state.termPalette.open &&
        !state.editorTarget &&
        !state.settingsOpen &&
        !state.deviceModal.open
      ) {
        const tw = state.termWorkspaces[state.activeDeviceId];
        if (tw?.open && tw.activeTabId) {
          const tab = tw.tabs.find((t) => t.id === tw.activeTabId);
          if (tab && collectLeaves(tab.root).length > 1) {
            e.preventDefault();
            state.toggleZoomTerminalPane(state.activeDeviceId, tab.id, tab.focusPaneId);
            return;
          }
        }
      }

      // Split terminal shortcuts:
      // - macOS: Cmd+D (right) / Cmd+Shift+D (bottom) — never steals Ctrl+D from Vim/shell!
      // - Win/Linux: Ctrl+Shift+D (right) / Ctrl+Alt+D (bottom) — never steals Ctrl+D!
      if (key === "d" && state.activeDeviceId) {
        const wantsSplit = mac ? !e.altKey : e.shiftKey || e.altKey;
        if (wantsSplit) {
          const tw = state.termWorkspaces[state.activeDeviceId];
          if (tw?.open && tw.activeTabId) {
            e.preventDefault();
            const tab = tw.tabs.find((t) => t.id === tw.activeTabId);
            const leaf = tab ? findLeaf(tab.root, tab.focusPaneId) : null;
            if (tab && leaf) {
              const quad = mac
                ? e.shiftKey
                  ? "bottom"
                  : "right"
                : e.altKey
                  ? "bottom"
                  : "right";
              state.splitTerminalPane(
                state.activeDeviceId,
                tab.id,
                leaf.id,
                quad,
                leaf.deviceId,
              );
            }
          }
          return;
        }
      }

      // On Windows/Linux, never hijack single-Ctrl shell/Vim control keys while focused in terminal
      if (!mac && inTerminal && !e.shiftKey && !e.altKey) {
        return;
      }

      if (key === "k" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        state.toggleFleetHub();
      } else if ((key === "b" || key === "\\") && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        state.toggleExplorer();
      } else if (key === "t" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        state.setFileStudioOpen(!state.fileStudioOpen);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const startSidebarResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const el = sidebarRef.current;
    let latestW = layout.explorerW;
    let rafId: number | null = null;
    document.body.classList.add("resizing", "col");
    const onMove = (ev: MouseEvent) => {
      latestW = Math.max(216, Math.min(380, ev.clientX));
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (el) el.style.width = `${latestW}px`;
        });
      }
    };
    const up = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      document.body.classList.remove("resizing", "col");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", up);
      setLayout({ explorerW: latestW });
      window.dispatchEvent(new CustomEvent("et:layout-settled"));
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", up);
  };

  const startDockResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const isRight = layout.dockPos === "right";
    const axis = isRight ? "col" : "row";
    const initialSize = layout.dockSize;
    const dismissThreshold = isRight ? 160 : 112;
    const minClamp = isRight ? 260 : 150;
    let latestRaw = initialSize;
    let latestClamped = initialSize;
    let rafId: number | null = null;

    document.body.classList.add("resizing", axis);
    const onMove = (ev: MouseEvent) => {
      const box = canvasRef.current?.getBoundingClientRect();
      if (!box) return;
      latestRaw = isRight ? box.right - ev.clientX : box.bottom - ev.clientY;
      const maxSize = isRight ? box.width - 240 : box.height - 140;
      latestClamped = Math.max(76, Math.min(maxSize, latestRaw));
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          canvasRef.current?.style.setProperty("--dock-size", `${latestClamped}px`);
        });
      }
    };
    const onUp = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      document.body.classList.remove("resizing", axis);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (latestRaw < dismissThreshold) {
        closeTerminalDrawer();
        setLayout({
          dockSize: Math.max(initialSize, isRight ? 360 : 250),
        });
      } else if (latestRaw < minClamp) {
        setLayout({ dockSize: minClamp });
      } else {
        setLayout({ dockSize: latestClamped });
      }
      window.dispatchEvent(new CustomEvent("et:layout-settled"));
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const resetDockSize = () =>
    setLayout({ dockSize: layout.dockPos === "right" ? 420 : 260 });

  const dismissPeekOnOutsidePress = () => {
    if (termOpen && !termPinned && !termMax) {
      closeTerminalDrawer();
    }
  };

  const showEdgeTrigger = Boolean(
    !termOpen && activeDeviceId && !fleetHubOpen && !fileStudioOpen,
  );
  const toggleHint = formatShortcutHint("⌘`", "Ctrl+`");

  const appDragClass =
    dragPayload?.kind === "log"
      ? "is-dragging-log"
      : dragPayload?.kind === "device"
        ? "is-dragging-device"
        : "";

  return (
    <div className={`app ${appDragClass}`}>
      <TitleBar />

      <div className={`main ${fleetHubOpen ? "is-fleet-open" : ""}`}>
        <aside
          ref={sidebarRef}
          className={`ex-sidebar ${explorerOpen ? "" : "is-collapsed"}`}
          style={{ width: explorerOpen ? `${layout.explorerW}px` : "0px" }}
          aria-hidden={!explorerOpen}
          onMouseDownCapture={dismissPeekOnOutsidePress}
        >
          <FileExplorer />
        </aside>

        {explorerOpen && (
          <div
            className="v-resize"
            title="拖动调节侧栏宽度，双击重置"
            onMouseDown={startSidebarResize}
            onDoubleClick={() => setLayout({ explorerW: 248 })}
          />
        )}

        <div
          ref={canvasRef}
          className={`work-shell ${layout.dockPos === "right" ? "dock-right" : ""} ${
            termPinned ? "dock-pinned" : "dock-peek"
          }`}
          style={{ ["--dock-size" as string]: `${layout.dockSize}px` }}
        >
          {!termMax && (
            <div className="work" onMouseDownCapture={dismissPeekOnOutsidePress}>
              <div className="canvas">
                <LogCanvas />
              </div>

              {/* FileStudio overlays LogCanvas while Terminal remains live below/beside! */}
              {(everMounted.studio || fileStudioOpen) && (
                <Suspense fallback={null}>
                  <FileStudio />
                </Suspense>
              )}
            </div>
          )}

          {!termMax && (
            <div
              className={`splitter ${termOpen ? "is-open" : "is-closed"}`}
              title="拖动调节终端尺寸（拖至边缘自动收起），双击重置"
              onMouseDown={startDockResize}
              onDoubleClick={resetDockSize}
            />
          )}

          {showEdgeTrigger && (
            <div
              className={`dock-edge-trigger ${layout.dockPos === "right" ? "is-right" : "is-bottom"} ${
                termPaneCount > 0 ? "has-sessions" : ""
              }`}
              role="button"
              tabIndex={-1}
              title={`点击唤出终端 (${toggleHint})`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => openTerminalDrawer()}
            >
              <span className="dock-edge-tip">
                {termPaneCount > 0 ? `终端 (${termPaneCount}) · ${toggleHint}` : `唤出终端 · ${toggleHint}`}
              </span>
              <span className="dock-edge-bar" aria-hidden="true" />
            </div>
          )}

          <TerminalDrawer />
        </div>

        {/* Full-canvas Device Fleet & Group Management overlay (keeps Topbar live above) */}
        {(everMounted.fleet || fleetHubOpen) && (
          <Suspense fallback={null}>
            <FleetHub />
          </Suspense>
        )}
      </div>

      {/* Global Floating Overlays (lazy-loaded on first open to keep startup bundle lean) */}
      <Suspense fallback={null}>
        {(everMounted.editor || editorActive) && <RemoteEditorDrawer />}
        {(everMounted.preview || previewOpen) && <QuickLookModal />}
        {(everMounted.settings || settingsOpen) && <SettingsModal />}
        {(everMounted.deviceModal || deviceModalOpen) && <DeviceModal />}
        {(everMounted.browser || browserPopoverOpen) && <BrowserPopover />}
      </Suspense>
      <div className="corner-stack">
        <ToastStack />
        <UpdateBanner />
      </div>
    </div>
  );
}
