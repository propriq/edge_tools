import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { describeRuntime } from "../../core/runtimeHelpers";
import {
  clampSplitRatio,
  computeSplitLayout,
  detectDropQuadrant,
  orderPanesStably,
  type DropQuadrant,
  type SplitterLayoutEntry,
  type TermNode,
  type TermPaneLeaf,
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
  isBroadcast?: boolean;
}

const QUADRANT_LABELS: Record<DropQuadrant, string> = {
  left: "左侧分屏",
  right: "右侧分屏",
  top: "上方分屏",
  bottom: "下方分屏",
};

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
  isZoomed: boolean;
  isHidden: boolean;
  isSplitRoot: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
}

const LeafPaneView = memo(function LeafPaneView({
  ownerDeviceId,
  tabId,
  leaf,
  focusPaneId,
  isZoomed,
  isHidden,
  isSplitRoot,
  left,
  top,
  width,
  height,
}: LeafPaneViewProps) {
  const focusTerminalPane = useWorkbenchStore((s) => s.focusTerminalPane);
  const splitTerminalPane = useWorkbenchStore((s) => s.splitTerminalPane);
  const [dropQuad, setDropQuad] = useState<DropQuadrant | null>(null);

  const isFocus = focusPaneId === leaf.id;
  const isOther = leaf.deviceId !== ownerDeviceId;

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
        isZoomed ? "is-zoomed" : ""
      } ${isHidden ? "is-hidden" : ""} ${dropQuad ? `is-over q-${dropQuad}` : ""}`}
      style={{
        left: `${left * 100}%`,
        top: `${top * 100}%`,
        width: `${width * 100}%`,
        height: `${height * 100}%`,
      }}
      aria-hidden={isHidden || undefined}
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
        isFocused={isFocus && !isHidden}
        isHidden={isHidden}
      />

      {dropQuad && <div className="tpane-drop">{QUADRANT_LABELS[dropQuad]}</div>}
    </div>
  );
});

export const SplitNodeView = memo(function SplitNodeView({
  ownerDeviceId,
  tabId,
  node,
  focusPaneId,
  zoomedPaneId,
  isSplitRoot,
  isBroadcast = false,
}: SplitNodeViewProps) {
  const setTerminalSplitRatio = useWorkbenchStore((s) => s.setTerminalSplitRatio);
  const stageRef = useRef<HTMLDivElement>(null);
  const paneOrderRef = useRef<string[]>([]);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [dragRatio, setDragRatio] = useState<{ splitId: string; ratio: number } | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const layout = useMemo(
    () =>
      computeSplitLayout(
        node,
        dragRatio ? { [dragRatio.splitId]: dragRatio.ratio } : undefined,
      ),
    [node, dragRatio],
  );

  const { ordered: orderedPanes, nextOrder } = orderPanesStably(
    layout.panes,
    paneOrderRef.current,
  );
  paneOrderRef.current = nextOrder;

  const hasValidZoom = Boolean(
    zoomedPaneId && orderedPanes.some((entry) => entry.leaf.id === zoomedPaneId),
  );

  const handleSplitterMouseDown = useCallback(
    (e: React.MouseEvent, sp: SplitterLayoutEntry) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const stage = stageRef.current;
      if (!stage) return;

      dragCleanupRef.current?.();

      const stageRect = stage.getBoundingClientRect();
      const parentLeft = stageRect.left + sp.parentRect.left * stageRect.width;
      const parentWidth = Math.max(1, sp.parentRect.width * stageRect.width);
      const parentTop = stageRect.top + sp.parentRect.top * stageRect.height;
      const parentHeight = Math.max(1, sp.parentRect.height * stageRect.height);

      document.body.classList.add("resizing", sp.dir === "row" ? "col" : "row");
      let latestRatio = sp.ratio;
      let rafId: number | null = null;

      const onMove = (ev: MouseEvent) => {
        const raw =
          sp.dir === "row"
            ? (ev.clientX - parentLeft) / parentWidth
            : (ev.clientY - parentTop) / parentHeight;
        latestRatio = clampSplitRatio(raw);
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            setDragRatio({ splitId: sp.splitId, ratio: latestRatio });
          });
        }
      };

      const cleanup = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        document.body.classList.remove("resizing", "col", "row");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onUp);
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
      };

      const onUp = () => {
        cleanup();
        setDragRatio(null);
        setTerminalSplitRatio(ownerDeviceId, tabId, sp.splitId, latestRatio);
        window.dispatchEvent(new CustomEvent("et:layout-settled"));
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onUp);
    },
    [ownerDeviceId, tabId, setTerminalSplitRatio],
  );

  return (
    <div ref={stageRef} className={`tsplit-stage ${isBroadcast ? "is-broadcast" : ""}`}>
      {orderedPanes.map(({ leaf, rect }) => {
        const isZoomed = hasValidZoom && leaf.id === zoomedPaneId;
        const isHidden = hasValidZoom && !isZoomed;
        return (
          <LeafPaneView
            key={leaf.id}
            ownerDeviceId={ownerDeviceId}
            tabId={tabId}
            leaf={leaf}
            focusPaneId={focusPaneId}
            isZoomed={isZoomed}
            isHidden={isHidden}
            isSplitRoot={isSplitRoot}
            left={isZoomed ? 0 : rect.left}
            top={isZoomed ? 0 : rect.top}
            width={isZoomed ? 1 : rect.width}
            height={isZoomed ? 1 : rect.height}
          />
        );
      })}

      {!hasValidZoom &&
        layout.splitters.map((sp) => (
          <div
            key={sp.splitId}
            className={`tsplitter ${sp.dir}`}
            style={
              sp.dir === "row"
                ? {
                    left: `${sp.left * 100}%`,
                    top: `${sp.top * 100}%`,
                    height: `${sp.height * 100}%`,
                  }
                : {
                    left: `${sp.left * 100}%`,
                    top: `${sp.top * 100}%`,
                    width: `${sp.width * 100}%`,
                  }
            }
            title="拖动调节分屏比例，双击平分"
            onMouseDown={(e) => handleSplitterMouseDown(e, sp)}
            onDoubleClick={() => setTerminalSplitRatio(ownerDeviceId, tabId, sp.splitId, 0.5)}
          />
        ))}
    </div>
  );
});
