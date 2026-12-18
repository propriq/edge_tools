import { memo, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  Columns2,
  Copy,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PanelBottom,
  PanelRight,
  Pencil,
  Pin,
  Plus,
  Radio,
  Rows2,
  Settings,
  Terminal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { Popover } from "../../core/Popover";
import { api, isTauriRuntime } from "../../core/ipc";
import { collectLeaves, findLeaf } from "../../core/splitTree";
import { subscribeTerminalActivity } from "../../core/terminalBus";
import { formatShortcutHint } from "../../core/terminalHelpers";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import type { TermTab } from "../../store/types";
import { SplitNodeView } from "./SplitNodeView";
import { TerminalCommandPalette } from "./TerminalCommandPalette";
import { TerminalNewTabMenu } from "./TerminalNewTabMenu";
import { TermTabItem } from "./TermTabItem";

interface TabCtxMenuState {
  x: number;
  y: number;
  tab: TermTab;
}

export const TerminalDrawer = memo(function TerminalDrawer() {
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const tw = useWorkbenchStore((s) =>
    s.activeDeviceId ? s.termWorkspaces[s.activeDeviceId] : undefined,
  );
  const termPinned = useWorkbenchStore((s) => s.termPinned);
  const dockPos = useWorkbenchStore((s) => s.layout.dockPos);
  const showSnippets = useWorkbenchStore((s) => s.prefs.showSnippets);
  const paletteOpen = useWorkbenchStore((s) => s.termPalette.open);

  const toggleTerminal = useWorkbenchStore((s) => s.toggleTerminal);
  const setTerminalPinned = useWorkbenchStore((s) => s.setTerminalPinned);
  const setTerminalMax = useWorkbenchStore((s) => s.setTerminalMax);
  const setTerminalDockPos = useWorkbenchStore((s) => s.setTerminalDockPos);
  const createTerminalTab = useWorkbenchStore((s) => s.createTerminalTab);
  const selectTerminalTab = useWorkbenchStore((s) => s.selectTerminalTab);
  const renameTerminalTab = useWorkbenchStore((s) => s.renameTerminalTab);
  const reorderTerminalTab = useWorkbenchStore((s) => s.reorderTerminalTab);
  const duplicateTerminalTab = useWorkbenchStore((s) => s.duplicateTerminalTab);
  const closeOtherTerminalTabs = useWorkbenchStore((s) => s.closeOtherTerminalTabs);
  const markTerminalTabActivity = useWorkbenchStore((s) => s.markTerminalTabActivity);
  const closeTerminalTab = useWorkbenchStore((s) => s.closeTerminalTab);
  const splitTerminalPane = useWorkbenchStore((s) => s.splitTerminalPane);
  const toggleTerminalBroadcast = useWorkbenchStore((s) => s.toggleTerminalBroadcast);
  const openTerminalPalette = useWorkbenchStore((s) => s.openTerminalPalette);
  const closeTerminalPalette = useWorkbenchStore((s) => s.closeTerminalPalette);
  const closeAllTerminals = useWorkbenchStore((s) => s.closeAllTerminals);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);
  const setDeviceModal = useWorkbenchStore((s) => s.setDeviceModal);

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [tabCtx, setTabCtx] = useState<TabCtxMenuState | null>(null);
  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  const addCaretRef = useRef<HTMLButtonElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const tabsStripRef = useRef<HTMLDivElement>(null);
  const tabCtxRef = useRef<HTMLDivElement>(null);

  const isOpen = Boolean(activeDeviceId && tw && tw.open);
  const isMax = Boolean(isOpen && tw?.max);
  const isPeek = Boolean(!termPinned && !isMax);
  const hasContent = Boolean(activeDeviceId && tw && tw.tabs.length > 0);

  const activeTab =
    hasContent && tw
      ? tw.tabs.find((t) => t.id === tw.activeTabId) || tw.tabs[0] || null
      : null;
  const leaves = activeTab ? collectLeaves(activeTab.root) : [];
  const isSplit = leaves.length > 1;

  // Background activity observer (cmux-inspired quiet blue dot across ALL devices' hidden/inactive tabs)
  useEffect(() => {
    return subscribeTerminalActivity((sessionId) => {
      const state = useWorkbenchStore.getState();
      for (const [devId, curTw] of Object.entries(state.termWorkspaces)) {
        if (!curTw || curTw.tabs.length === 0) continue;
        for (const tab of curTw.tabs) {
          if (devId === state.activeDeviceId && curTw.open && tab.id === curTw.activeTabId) {
            continue;
          }
          if (tab.hasActivity) continue;
          const tabLeaves = collectLeaves(tab.root);
          if (tabLeaves.some((l) => l.sessionId === sessionId)) {
            markTerminalTabActivity(devId, tab.id);
            return;
          }
        }
      }
    });
  }, [markTerminalTabActivity]);

  // Dismiss tab context menu on outside click / Esc
  useEffect(() => {
    if (!tabCtx) return;
    const onDown = (e: MouseEvent) => {
      if (tabCtxRef.current?.contains(e.target as Node)) return;
      setTabCtx(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTabCtx(null);
    };
    const onDismiss = () => setTabCtx(null);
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
  }, [tabCtx]);

  // Keep newly created / active terminal tab scrolled into view horizontally without touching outer ancestors
  useEffect(() => {
    const strip = tabsStripRef.current;
    if (!strip || !activeTab?.id) return;
    const activeEl = strip.querySelector<HTMLElement>(".dtab.is-active");
    if (!activeEl) return;
    const left = activeEl.offsetLeft;
    const right = left + activeEl.offsetWidth;
    const viewLeft = strip.scrollLeft;
    const viewRight = viewLeft + strip.clientWidth;
    if (left < viewLeft) {
      strip.scrollTo({ left: Math.max(0, left - 6), behavior: "smooth" });
    } else if (right > viewRight) {
      strip.scrollTo({ left: Math.max(0, right - strip.clientWidth + 6), behavior: "smooth" });
    }
  }, [activeTab?.id, tw?.tabs.length]);

  const handleSplit = (quad: "right" | "bottom") => {
    if (!activeDeviceId || !activeTab) return;
    const focusLeaf = findLeaf(activeTab.root, activeTab.focusPaneId) || leaves[0];
    if (!focusLeaf) return;
    splitTerminalPane(
      activeDeviceId,
      activeTab.id,
      focusLeaf.id,
      quad,
      focusLeaf.deviceId,
    );
  };

  const handleBroadcastInterrupt = () => {
    if (!activeTab || !isTauriRuntime()) return;
    const sids = collectLeaves(activeTab.root)
      .map((l) => l.sessionId)
      .filter((x): x is string => Boolean(x));
    if (sids.length > 0) {
      void api.broadcastTerminal(sids, "\x03").catch(() => {});
    }
  };

  const splitRightHint = formatShortcutHint("⌘D", "Ctrl+Shift+D");
  const splitBottomHint = formatShortcutHint("⌘⇧D", "Ctrl+Alt+D");
  const paletteHint = formatShortcutHint("⌘J", "Ctrl+Shift+J");
  const collapseHint = formatShortcutHint("⌘`", "Ctrl+`");
  const pureShellHint = formatShortcutHint("⌥+点击跳过初始化", "Alt+点击跳过初始化");
  const menuPlacement: "top" | "bottom" = tw?.max || dockPos === "right" ? "bottom" : "top";

  return (
    <section
      className={`dock ${isOpen ? "is-open" : "is-closed"} ${isMax ? "is-max" : ""} ${
        isPeek ? "is-peek" : "is-pinned"
      }`}
      aria-hidden={!isOpen}
    >
      <div className="dock-inner">
        {hasContent && activeDeviceId && tw && (
          <>
            <div
              className="dock-bar"
              onDoubleClick={(e) => {
                if ((e.target as HTMLElement).closest("button, .dtab, input")) return;
                setTerminalMax(activeDeviceId, !tw.max);
              }}
            >
              <div
                ref={tabsStripRef}
                className="dtabs"
                onWheel={(e) => {
                  const el = tabsStripRef.current;
                  if (!el || el.scrollWidth <= el.clientWidth) return;
                  if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                    el.scrollLeft += e.deltaY;
                  }
                }}
              >
                {tw.tabs.map((tab, idx) => (
                  <TermTabItem
                    key={tab.id}
                    deviceId={activeDeviceId}
                    tab={tab}
                    index={idx}
                    active={tab.id === activeTab?.id}
                    editing={renamingTabId === tab.id}
                    dragOverSide={
                      dragFromIdx !== null && dragOverIdx === idx && dragFromIdx !== idx
                        ? dragFromIdx < idx
                          ? "right"
                          : "left"
                        : null
                    }
                    onSelect={selectTerminalTab}
                    onClose={closeTerminalTab}
                    onStartRename={setRenamingTabId}
                    onCommitRename={(tabId, nextTitle) => {
                      renameTerminalTab(activeDeviceId, tabId, nextTitle);
                      setRenamingTabId(null);
                    }}
                    onCancelRename={() => setRenamingTabId(null)}
                    onContextMenu={(e, targetTab) =>
                      setTabCtx({ x: e.clientX, y: e.clientY, tab: targetTab })
                    }
                    onDragStartTab={(i) => {
                      setDragFromIdx(i);
                      setDragOverIdx(i);
                    }}
                    onDragOverTab={setDragOverIdx}
                    onDragLeaveTab={(i) => {
                      setDragOverIdx((cur) => (cur === i ? null : cur));
                    }}
                    onDropTab={(targetIdx) => {
                      if (dragFromIdx !== null && dragFromIdx !== targetIdx) {
                        reorderTerminalTab(activeDeviceId, dragFromIdx, targetIdx);
                      }
                      setDragFromIdx(null);
                      setDragOverIdx(null);
                    }}
                    onDragEndTab={() => {
                      setDragFromIdx(null);
                      setDragOverIdx(null);
                    }}
                  />
                ))}

                <div className={`dtab-add-wrap ${addMenuOpen ? "is-open" : ""}`}>
                  <button
                    type="button"
                    className="dbtn dtab-add-main"
                    title={`新建终端标签页 (${pureShellHint})`}
                    onClick={(e) =>
                      createTerminalTab(activeDeviceId, undefined, {
                        skipDeviceInit: e.altKey,
                      })
                    }
                  >
                    <Plus className="ic xs" />
                  </button>
                  <button
                    ref={addCaretRef}
                    type="button"
                    className="dtab-add-caret"
                    title="预设注入启动 / 同机子板并排 / 纯净 Shell"
                    onClick={() => setAddMenuOpen((v) => !v)}
                  >
                    <ChevronDown className="ic xs" />
                  </button>
                </div>

                <TerminalNewTabMenu
                  open={addMenuOpen}
                  anchorRef={addCaretRef}
                  placement={menuPlacement}
                  onClose={() => setAddMenuOpen(false)}
                />
              </div>

              {tw.broadcast && isSplit && (
                <div className="dock-bcast-wrap">
                  <button
                    type="button"
                    className="dock-bcast"
                    onClick={() => toggleTerminalBroadcast(activeDeviceId)}
                    title="正在向当前标签所有分屏同步输入，点击关闭"
                  >
                    <Radio className="ic xs" />
                    <span>同步输入 {leaves.length} 屏</span>
                  </button>
                  <button
                    type="button"
                    className="dock-bcast-stop"
                    onClick={handleBroadcastInterrupt}
                    title="向当前标签全部分屏发送 Ctrl+C 急停"
                  >
                    ^C
                  </button>
                </div>
              )}

              <div className="dock-tail">
                {!tw.max && (
                  <button
                    type="button"
                    className={`dock-pin-btn ${termPinned ? "is-on" : ""}`}
                    onClick={() => setTerminalPinned(!termPinned)}
                    title={
                      termPinned
                        ? "已固定展开（点日志区保持展开；点击切回自动收起）"
                        : "自动收起模式：点日志区自动收起（点击固定为常驻展开）"
                    }
                  >
                    <Pin className="ic xs" />
                    <span>{termPinned ? "已固定" : "固定"}</span>
                  </button>
                )}

                {showSnippets && (
                  <button
                    type="button"
                    className={`dbtn ${paletteOpen ? "is-active-tool" : ""}`}
                    title={`快捷指令面板 (${paletteHint})`}
                    onClick={() => {
                      if (paletteOpen) {
                        closeTerminalPalette();
                      } else {
                        openTerminalPalette({ draftMode: "search" });
                      }
                    }}
                  >
                    <Zap className="ic xs" />
                  </button>
                )}

                <button
                  type="button"
                  className="dbtn is-split-btn"
                  title={`左右分屏 (${splitRightHint})`}
                  onClick={() => handleSplit("right")}
                >
                  <Columns2 className="ic xs" />
                </button>
                <button
                  type="button"
                  className="dbtn is-split-btn"
                  title={`上下分屏 (${splitBottomHint})`}
                  onClick={() => handleSplit("bottom")}
                >
                  <Rows2 className="ic xs" />
                </button>

                <button
                  ref={moreBtnRef}
                  type="button"
                  className={`dbtn ${moreOpen ? "is-active-tool" : ""}`}
                  title="更多终端选项"
                  onClick={() => setMoreOpen((v) => !v)}
                >
                  <MoreHorizontal className="ic xs" />
                </button>
                <Popover
                  open={moreOpen}
                  anchorRef={moreBtnRef}
                  onClose={() => setMoreOpen(false)}
                  width={232}
                  align="right"
                  placement={menuPlacement}
                >
                  <button
                    className={`pop-item ${dockPos === "bottom" ? "is-on" : ""}`}
                    onClick={() => {
                      setTerminalDockPos("bottom");
                      setMoreOpen(false);
                    }}
                  >
                    <PanelBottom className="ic xs" />
                    <span>底部停靠</span>
                  </button>
                  <button
                    className={`pop-item ${dockPos === "right" ? "is-on" : ""}`}
                    onClick={() => {
                      setTerminalDockPos("right");
                      setMoreOpen(false);
                    }}
                  >
                    <PanelRight className="ic xs" />
                    <span>右侧停靠</span>
                  </button>
                  {isSplit && (
                    <>
                      <div className="pop-sep" />
                      <button
                        className={`pop-item ${tw.broadcast ? "is-on" : ""}`}
                        onClick={() => {
                          toggleTerminalBroadcast(activeDeviceId);
                          setMoreOpen(false);
                        }}
                      >
                        <Radio className="ic xs" />
                        <span>分屏同步输入</span>
                      </button>
                    </>
                  )}
                  <div className="pop-sep" />
                  <button
                    className="pop-item"
                    onClick={() => {
                      setMoreOpen(false);
                      setDeviceModal({
                        open: true,
                        editId: activeDeviceId,
                        openTerminalInit: true,
                      });
                    }}
                  >
                    <Terminal className="ic xs" />
                    <span>配置此设备启动注入命令…</span>
                  </button>
                  <button
                    className="pop-item"
                    onClick={() => {
                      setMoreOpen(false);
                      setSettingsOpen(true, "snippets");
                    }}
                  >
                    <Zap className="ic xs" />
                    <span>快捷指令设置…</span>
                  </button>
                  <button
                    className="pop-item"
                    onClick={() => {
                      setMoreOpen(false);
                      setSettingsOpen(true, "appearance");
                    }}
                  >
                    <Settings className="ic xs" />
                    <span>终端配色与字体设置…</span>
                  </button>
                  <button
                    className="pop-item"
                    style={{ color: "var(--err)" }}
                    onClick={() => {
                      setMoreOpen(false);
                      closeAllTerminals(activeDeviceId);
                    }}
                  >
                    <Trash2 className="ic xs" />
                    <span>关闭当前设备全部终端</span>
                  </button>
                </Popover>

                <button
                  type="button"
                  className="dbtn"
                  title={tw.max ? "还原终端高度" : "全屏终端"}
                  onClick={() => setTerminalMax(activeDeviceId, !tw.max)}
                >
                  {tw.max ? <Minimize2 className="ic xs" /> : <Maximize2 className="ic xs" />}
                </button>

                <button
                  type="button"
                  className="dbtn"
                  title={`收起终端 (${collapseHint}，后台会话保持运行)`}
                  onClick={() => toggleTerminal(activeDeviceId)}
                >
                  <ChevronDown className="ic xs" />
                </button>
              </div>
            </div>

            <div className="dock-stage">
              {activeTab && (
                <SplitNodeView
                  key={activeTab.id}
                  ownerDeviceId={activeDeviceId}
                  tabId={activeTab.id}
                  node={activeTab.root}
                  focusPaneId={activeTab.focusPaneId}
                  zoomedPaneId={activeTab.zoomedPaneId}
                  isSplitRoot={isSplit}
                  isBroadcast={Boolean(tw.broadcast && isSplit)}
                />
              )}
              <TerminalCommandPalette />
            </div>
          </>
        )}
      </div>

      {tabCtx &&
        activeDeviceId &&
        tw &&
        createPortal(
          <div
            ref={tabCtxRef}
            className="term-ctx-menu"
            role="menu"
            style={{
              left: Math.max(8, Math.min(tabCtx.x, window.innerWidth - 188)),
              top: Math.max(8, Math.min(tabCtx.y, window.innerHeight - 156)),
              width: 180,
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <button
              type="button"
              className="term-ctx-item"
              onClick={() => {
                const targetId = tabCtx.tab.id;
                setTabCtx(null);
                setRenamingTabId(targetId);
              }}
            >
              <Pencil className="ic xs" />
              <span>重命名</span>
            </button>
            <button
              type="button"
              className="term-ctx-item"
              onClick={() => {
                const targetId = tabCtx.tab.id;
                setTabCtx(null);
                duplicateTerminalTab(activeDeviceId, targetId);
              }}
            >
              <Copy className="ic xs" />
              <span>克隆此标签</span>
            </button>
            {tw.tabs.length > 1 && (
              <>
                <div className="term-ctx-sep" />
                <button
                  type="button"
                  className="term-ctx-item"
                  onClick={() => {
                    const targetId = tabCtx.tab.id;
                    setTabCtx(null);
                    closeOtherTerminalTabs(activeDeviceId, targetId);
                  }}
                >
                  <X className="ic xs" />
                  <span>关闭其他标签</span>
                </button>
              </>
            )}
            <button
              type="button"
              className="term-ctx-item"
              style={{ color: "var(--err)" }}
              onClick={() => {
                const targetId = tabCtx.tab.id;
                setTabCtx(null);
                closeTerminalTab(activeDeviceId, targetId);
              }}
            >
              <Trash2 className="ic xs" />
              <span>关闭此标签</span>
            </button>
          </div>,
          document.body,
        )}
    </section>
  );
});
