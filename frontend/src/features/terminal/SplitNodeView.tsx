import { memo, useRef, useState } from "react";
import { X } from "lucide-react";
import { describeRuntime } from "../../core/runtimeHelpers";
import {
  detectDropQuadrant,
  type DropQuadrant,
  type TermNode,
  type TermPaneLeaf,
  type TermSplitNode,
} from "../../core/splitTree";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { XtermPane } from "./XtermPane";

interface SplitNodeViewProps {
  ownerDeviceId: string;
  tabId: string;
  node: TermNode;
  focusPaneId: string;
  zoomedPaneId: string | null;
  isSplitRoot: boolean;
}

const QUADRANT_LABELS: Record<DropQuadrant, string> = {
  left: "左侧分屏",
  right: "右侧分屏",
  top: "上方分屏",
  bottom: "下方分屏",
};

interface SplitBranchProps {
  ownerDeviceId: string;
  tabId: string;
  node: TermSplitNode;
  focusPaneId: string;
  zoomedPaneId: string | null;
}

const SplitBranch = memo(function SplitBranch({
  ownerDeviceId,
  tabId,
  node,
  focusPaneId,
  zoomedPaneId,
}: SplitBranchProps) {
  const setTerminalSplitRatio = useWorkbenchStore((s) => s.setTerminalSplitRatio);
  const splitContainerRef = useRef<HTMLDivElement>(null);

  const handleSplitterMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const box = splitContainerRef.current;
    if (!box) return;
    document.body.classList.add("resizing", node.dir === "row" ? "col" : "row");
    let latestRatio = node.ratio;
    let rafId: number | null = null;
    const rect = box.getBoundingClientRect();
    const onMove = (ev: MouseEvent) => {
      const raw =
        node.dir === "row"
          ? (ev.clientX - rect.left) / Math.max(1, rect.width)
          : (ev.clientY - rect.top) / Math.max(1, rect.height);
      latestRatio = Math.max(0.15, Math.min(0.85, raw));
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          box.style.setProperty("--tratio", `${(latestRatio * 100).toFixed(2)}%`);
        });
      }
    };
    const onUp = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      document.body.classList.remove("resizing", "col", "row");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      setTerminalSplitRatio(ownerDeviceId, tabId, node.id, latestRatio);
      window.dispatchEvent(new CustomEvent("et:layout-settled"));
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      ref={splitContainerRef}
      className={`tsplit tsplit-${node.dir}`}
      style={{ ["--tratio" as string]: `${Math.round(node.ratio * 100)}%` }}
    >
      <div className="tsplit-a">
        <SplitNodeView
          ownerDeviceId={ownerDeviceId}
          tabId={tabId}
          node={node.a}
          focusPaneId={focusPaneId}
          zoomedPaneId={zoomedPaneId}
          isSplitRoot={true}
        />
      </div>
      <div
        className={`tsplitter ${node.dir}`}
        title="拖动调节分屏比例，双击平分"
        onMouseDown={handleSplitterMouseDown}
        onDoubleClick={() => setTerminalSplitRatio(ownerDeviceId, tabId, node.id, 0.5)}
      />
      <div className="tsplit-b">
        <SplitNodeView
          ownerDeviceId={ownerDeviceId}
          tabId={tabId}
          node={node.b}
          focusPaneId={focusPaneId}
          zoomedPaneId={zoomedPaneId}
          isSplitRoot={true}
        />
      </div>
    </div>
  );
});

interface LeafPaneHeaderProps {
  ownerDeviceId: string;
  tabId: string;
  leaf: TermPaneLeaf;
  isOther: boolean;
  isZoomed: boolean;
}

const LeafPaneHeader = memo(function LeafPaneHeader({
  ownerDeviceId,
  tabId,
  leaf,
  isOther,
  isZoomed,
}: LeafPaneHeaderProps) {
  const paneDevName = useWorkbenchStore(
    (s) => s.devices.find((d) => d.id === leaf.deviceId)?.name || leaf.deviceId,
  );
  const dot = useWorkbenchStore((s) => {
    const rt = s.runtimes[leaf.deviceId];
    if (leaf.sessionId) {
      return rt?.phase.phase === "reconnecting" ? "reconn" : "ok";
    }
    const dev = s.devices.find((d) => d.id === leaf.deviceId);
    return describeRuntime(dev, rt).dotClass;
  });
  const closeTerminalPane = useWorkbenchStore((s) => s.closeTerminalPane);
  const toggleZoomTerminalPane = useWorkbenchStore((s) => s.toggleZoomTerminalPane);

  return (
    <div
      className="tpane-bar"
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(
          "application/x-edge-term-pane",
          JSON.stringify({ paneId: leaf.id, deviceId: leaf.deviceId }),
        );
      }}
      onDoubleClick={() => toggleZoomTerminalPane(ownerDeviceId, tabId, leaf.id)}
      title="双击放大/还原此分屏 · 拖动到其他窗格边缘可拆分"
    >
      {(dot === "reconn" || dot === "err") && <span className={`dot ${dot}`} />}
      <span className={`tpane-dev ${isOther ? "is-other" : ""}`}>{paneDevName}</span>
      <span className="tpane-title">{leaf.title}</span>
      <span className="grow" />
      {isZoomed && (
        <button
          className="tp-pill"
          onClick={(e) => {
            e.stopPropagation();
            toggleZoomTerminalPane(ownerDeviceId, tabId, leaf.id);
          }}
        >
          已放大 · 还原
        </button>
      )}
      <button
        className="tp-btn"
        title="关闭此分屏"
        onClick={(e) => {
          e.stopPropagation();
          closeTerminalPane(ownerDeviceId, tabId, leaf.id);
        }}
      >
        <X className="ic xs" />
      </button>
    </div>
  );
});

interface LeafPaneViewProps {
  ownerDeviceId: string;
  tabId: string;
  leaf: TermPaneLeaf;
  focusPaneId: string;
  zoomedPaneId: string | null;
  isSplitRoot: boolean;
}

const LeafPaneView = memo(function LeafPaneView({
  ownerDeviceId,
  tabId,
  leaf,
  focusPaneId,
  zoomedPaneId,
  isSplitRoot,
}: LeafPaneViewProps) {
  const focusTerminalPane = useWorkbenchStore((s) => s.focusTerminalPane);
  const splitTerminalPane = useWorkbenchStore((s) => s.splitTerminalPane);
  const [dropQuad, setDropQuad] = useState<DropQuadrant | null>(null);

  const isFocus = focusPaneId === leaf.id;
  const isOther = leaf.deviceId !== ownerDeviceId;
  const isZoomed = zoomedPaneId === leaf.id;

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    const types = Array.from(e.dataTransfer.types);
    if (
      !types.includes("application/x-edge-device") &&
      !types.includes("application/x-edge-term-pane")
    ) {
      return;
    }
    e.preventDefault();
    const quad = detectDropQuadrant(
      e.currentTarget.getBoundingClientRect(),
      e.clientX,
      e.clientY,
    );
    setDropQuad(quad);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const quad =
      dropQuad ||
      detectDropQuadrant(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
    setDropQuad(null);

    const draggedDevId = e.dataTransfer.getData("application/x-edge-device");
    if (draggedDevId) {
      splitTerminalPane(ownerDeviceId, tabId, leaf.id, quad, draggedDevId);
      return;
    }

    const draggedPaneRaw = e.dataTransfer.getData("application/x-edge-term-pane");
    if (draggedPaneRaw) {
      try {
        const parsed = JSON.parse(draggedPaneRaw) as { paneId: string; deviceId: string };
        if (parsed.paneId !== leaf.id) {
          splitTerminalPane(ownerDeviceId, tabId, leaf.id, quad, parsed.deviceId);
        }
      } catch {
        // ignore
      }
    }
  };

  return (
    <div
      data-drop-term-pane={leaf.id}
      data-drop-term-tab={tabId}
      data-drop-term-owner={ownerDeviceId}
      className={`tpane ${isSplitRoot ? "is-split" : ""} ${isFocus ? "is-focus" : ""} ${
        dropQuad ? `is-over q-${dropQuad}` : ""
      }`}
      onMouseDown={() => focusTerminalPane(ownerDeviceId, tabId, leaf.id)}
      onDragOver={handleDragOver}
      onDragLeave={() => setDropQuad(null)}
      onDrop={handleDrop}
    >
      {(isSplitRoot || isOther || isZoomed) && (
        <LeafPaneHeader
          ownerDeviceId={ownerDeviceId}
          tabId={tabId}
          leaf={leaf}
          isOther={isOther}
          isZoomed={isZoomed}
        />
      )}

      <XtermPane
        key={leaf.id}
        ownerDeviceId={ownerDeviceId}
        tabId={tabId}
        leaf={leaf}
        isFocused={isFocus}
      />

      {dropQuad && <div className="tpane-drop">{QUADRANT_LABELS[dropQuad]}</div>}
    </div>
  );
});

export const SplitNodeView = memo(function SplitNodeView(props: SplitNodeViewProps) {
  if (props.node.type === "split") {
    return (
      <SplitBranch
        ownerDeviceId={props.ownerDeviceId}
        tabId={props.tabId}
        node={props.node}
        focusPaneId={props.focusPaneId}
        zoomedPaneId={props.zoomedPaneId}
      />
    );
  }
  return (
    <LeafPaneView
      ownerDeviceId={props.ownerDeviceId}
      tabId={props.tabId}
      leaf={props.node}
      focusPaneId={props.focusPaneId}
      zoomedPaneId={props.zoomedPaneId}
      isSplitRoot={props.isSplitRoot}
    />
  );
});
