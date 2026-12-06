import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  Columns2,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PanelBottom,
  PanelRight,
  Pin,
  Plus,
  Radio,
  Rows2,
  Settings,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { Popover } from "../../core/Popover";
import { collectLeaves, findLeaf } from "../../core/splitTree";
import { formatShortcutHint, resolveTermTabDotClass } from "../../core/terminalHelpers";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import type { TermTab } from "../../store/types";
import { SplitNodeView } from "./SplitNodeView";

interface TermTabItemProps {
  deviceId: string;
  tab: TermTab;
  active: boolean;
  onSelect: (deviceId: string, tabId: string) => void;
  onClose: (deviceId: string, tabId: string) => void;
}

const TermTabItem = memo(function TermTabItem({
  deviceId,
  tab,
  active,
  onSelect,
  onClose,
}: TermTabItemProps) {
  const leaves = useMemo(() => collectLeaves(tab.root), [tab.root]);
  // Subscribe only to derived status string; render dot ONLY for abnormal states (reconn / err)
  // to avoid full-screen green-dot visual fatigue.
  const dotClass = useWorkbenchStore((s) => resolveTermTabDotClass(leaves, s.runtimes));
  const showAlertDot = dotClass === "reconn" || dotClass === "err";

  return (
    <div
      className={`dtab ${active ? "is-active" : ""}`}
      onClick={() => onSelect(deviceId, tab.id)}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          onClose(deviceId, tab.id);
        }
      }}
      title={
        leaves.length > 1
          ? `${tab.title} (${leaves.length} 屏 · 中键关闭)`
          : `${tab.title} (中键关闭)`
      }
    >
      {showAlertDot && <span className={`dot ${dotClass}`} />}
      <span className="dtab-label">{tab.title}</span>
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

export const TerminalDrawer = memo(function TerminalDrawer() {
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const tw = useWorkbenchStore((s) =>
    s.activeDeviceId ? s.termWorkspaces[s.activeDeviceId] : undefined,
  );
  const termPinned = useWorkbenchStore((s) => s.termPinned);
  const dockPos = useWorkbenchStore((s) => s.layout.dockPos);
  const showSnippets = useWorkbenchStore((s) => s.prefs.showSnippets);
  const snippets = useWorkbenchStore((s) => s.snippets);

  const toggleTerminal = useWorkbenchStore((s) => s.toggleTerminal);
  const setTerminalPinned = useWorkbenchStore((s) => s.setTerminalPinned);
  const setTerminalMax = useWorkbenchStore((s) => s.setTerminalMax);
  const setTerminalDockPos = useWorkbenchStore((s) => s.setTerminalDockPos);
  const createTerminalTab = useWorkbenchStore((s) => s.createTerminalTab);
  const selectTerminalTab = useWorkbenchStore((s) => s.selectTerminalTab);
  const closeTerminalTab = useWorkbenchStore((s) => s.closeTerminalTab);
  const splitTerminalPane = useWorkbenchStore((s) => s.splitTerminalPane);
  const toggleTerminalBroadcast = useWorkbenchStore((s) => s.toggleTerminalBroadcast);
  const sendSnippetToTerminal = useWorkbenchStore((s) => s.sendSnippetToTerminal);
  const closeAllTerminals = useWorkbenchStore((s) => s.closeAllTerminals);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);

  const [snipOpen, setSnipOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const snipBtnRef = useRef<HTMLButtonElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const tabsStripRef = useRef<HTMLDivElement>(null);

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
  const zoomedLeaf =
    activeTab && activeTab.zoomedPaneId
      ? findLeaf(activeTab.root, activeTab.zoomedPaneId)
      : null;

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

  const splitRightHint = formatShortcutHint("⌘D", "Ctrl+Shift+D");
  const splitBottomHint = formatShortcutHint("⌘⇧D", "Ctrl+Alt+D");
  const collapseHint = formatShortcutHint("⌘`", "Ctrl+`");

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
                if ((e.target as HTMLElement).closest("button, .dtab")) return;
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
                {tw.tabs.map((tab) => (
                  <TermTabItem
                    key={tab.id}
                    deviceId={activeDeviceId}
                    tab={tab}
                    active={tab.id === activeTab?.id}
                    onSelect={selectTerminalTab}
                    onClose={closeTerminalTab}
                  />
                ))}
                <button
                  type="button"
                  className="dbtn dtab-add"
                  title="新建终端标签页"
                  onClick={() => createTerminalTab(activeDeviceId)}
                >
                  <Plus className="ic xs" />
                </button>
              </div>

              {tw.broadcast && isSplit && (
                <button
                  type="button"
                  className="dock-bcast"
                  onClick={() => toggleTerminalBroadcast(activeDeviceId)}
                  title="正在向当前标签所有分屏同步输入，点击关闭"
                >
                  <Radio className="ic xs" />
                  <span>同步输入中</span>
                </button>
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
                  <>
                    <button
                      ref={snipBtnRef}
                      type="button"
                      className={`dbtn ${snipOpen ? "is-active-tool" : ""}`}
                      title="常用命令"
                      onClick={() => setSnipOpen((v) => !v)}
                    >
                      <Zap className="ic xs" />
                    </button>
                    <Popover
                      open={snipOpen}
                      anchorRef={snipBtnRef}
                      onClose={() => setSnipOpen(false)}
                      width={280}
                      align="right"
                      placement={tw.max ? "bottom" : "top"}
                    >
                      <div className="pop-h">
                        <b>常用命令</b>
                        <button
                          className="link-btn"
                          onClick={() => {
                            setSnipOpen(false);
                            setSettingsOpen(true, "snippets");
                          }}
                        >
                          管理…
                        </button>
                      </div>
                      {snippets.length === 0 ? (
                        <div className="pop-empty">暂无常用命令，可在设置中添加</div>
                      ) : (
                        snippets.map((sn) => (
                          <button
                            key={sn.id}
                            className="pop-item"
                            onClick={() => {
                              setSnipOpen(false);
                              sendSnippetToTerminal(activeDeviceId, sn.command);
                            }}
                            title={sn.description || sn.command}
                          >
                            <span>{sn.label}</span>
                            <code>{sn.command}</code>
                          </button>
                        ))
                      )}
                    </Popover>
                  </>
                )}

                <button
                  type="button"
                  className="dbtn"
                  title={`左右分屏 (${splitRightHint})`}
                  onClick={() => handleSplit("right")}
                >
                  <Columns2 className="ic xs" />
                </button>
                <button
                  type="button"
                  className="dbtn"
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
                  width={224}
                  align="right"
                  placement={tw.max ? "bottom" : "top"}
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
                      setSettingsOpen(true, "appearance");
                    }}
                  >
                    <Settings className="ic xs" />
                    <span>终端配色与常用命令设置…</span>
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
                  ownerDeviceId={activeDeviceId}
                  tabId={activeTab.id}
                  node={zoomedLeaf || activeTab.root}
                  focusPaneId={activeTab.focusPaneId}
                  zoomedPaneId={activeTab.zoomedPaneId}
                  isSplitRoot={isSplit}
                />
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
});
