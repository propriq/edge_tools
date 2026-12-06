import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Check,
  ChevronDown,
  Plus,
  Share2,
  Terminal,
} from "lucide-react";
import { clientStorage } from "../../core/clientStorage";
import {
  computeDockDeviceIds,
  getDeviceHue,
} from "../../core/deviceAccent";
import { describeRuntime } from "../../core/runtimeHelpers";
import type { DeviceRecord } from "../../core/types";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import {
  getBoardShortLabel,
  isCompanionBoard,
  resolveDockHostId,
} from "./boardTopology";
import {
  DockContextMenu,
  type DockContextMenuState,
} from "./DockContextMenu";
import {
  applyDockDensityToRoot,
  computeDockDragSlotLeft,
  computeDockDragTargetIndex,
  computeDockPillWidth,
  computeTransferPctByDeviceId,
  describeDockCapsule,
  formatMiddleElideName,
  getDockDensityPreset,
  type DockCapsuleViewModel,
  type DockStatusKind,
} from "./dockTelemetry";
import { RouteTopologyPopover } from "./RouteTopologyPopover";

const DOCK_GAP_PX = 5.5;
const DOCK_SETTLE_MS = 175;

interface DockDragUiState {
  id: string;
  fromIdx: number;
  toIdx: number;
  dragSpan: number;
  phase: "dragging" | "settling";
  settleDx: number;
}

interface DockDragSession {
  id: string;
  fromIdx: number;
  toIdx: number;
  startClientX: number;
  startScrollLeft: number;
  active: boolean;
  widths: number[];
  origLeft: number;
  dragSpan: number;
  minDx: number;
  maxDx: number;
  orderSnapshot: string[];
  settleTimer?: number;
}

/** Secondary hover flip on active capsule — locked ② 拓扑微标 (zero boxed CTA buttons). */
function renderActiveTopoFlip(vm: DockCapsuleViewModel) {
  return (
    <span className="dpill-topo-flip">
      <Share2 className="dpill-topo-ic" aria-hidden="true" />
      <span className="dpill-topo-hint">{vm.activeTopoPreview.hintText}</span>
      <ChevronDown className="dpill-topo-chev" aria-hidden="true" />
    </span>
  );
}

export function DeviceDock() {
  const devices = useWorkbenchStore((s) => s.devices);
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const recentDeviceIds = useWorkbenchStore((s) => s.recentDeviceIds);
  const dockTabOrder = useWorkbenchStore((s) => s.dockTabOrder);
  const dockDensity = useWorkbenchStore((s) => s.dockDensity);
  const runtimes = useWorkbenchStore((s) => s.runtimes);
  const transfers = useWorkbenchStore((s) => s.transfers);

  const selectDevice = useWorkbenchStore((s) => s.selectDevice);
  const fleetHubOpen = useWorkbenchStore((s) => s.fleetHubOpen);
  const setFleetHubOpen = useWorkbenchStore((s) => s.setFleetHubOpen);
  const toggleFleetHub = useWorkbenchStore((s) => s.toggleFleetHub);
  const setDockTabOrder = useWorkbenchStore((s) => s.setDockTabOrder);
  const dismissDockTab = useWorkbenchStore((s) => s.dismissDockTab);
  const dismissOtherDockTabs = useWorkbenchStore((s) => s.dismissOtherDockTabs);

  const [topoOpen, setTopoOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<DockContextMenuState | null>(null);
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false });
  const [dragUi, setDragUi] = useState<DockDragUiState | null>(null);
  const [justLockedIds, setJustLockedIds] = useState<Record<string, number>>({});

  const dockRef = useRef<HTMLDivElement>(null);
  const pillRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const activeAnchorRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<DockDragSession | null>(null);
  const suppressClickRef = useRef(false);
  const prevStatusByDevRef = useRef<Map<string, DockStatusKind>>(new Map());
  const lockTimersRef = useRef<Map<string, number>>(new Map());

  const densityPreset = useMemo(
    () => getDockDensityPreset(dockDensity),
    [dockDensity],
  );

  useLayoutEffect(() => {
    applyDockDensityToRoot(dockDensity);
  }, [dockDensity]);

  // Scheme A: fold unpinned internal companion boards into their root robot capsule
  const activeCapsuleId = useMemo(
    () => resolveDockHostId(activeDeviceId, devices),
    [activeDeviceId, devices],
  );

  const dockDevices = useMemo(
    () => devices.filter((d) => !isCompanionBoard(d, devices)),
    [devices],
  );

  const tabIds = useMemo(
    () =>
      computeDockDeviceIds(dockDevices, activeCapsuleId, {
        tabOrder: dockTabOrder,
        legacyPinnedOrder: dockTabOrder.length === 0 ? clientStorage.getDockPinnedOrder() : undefined,
        legacyRecentSlots: dockTabOrder.length === 0 ? clientStorage.getDockRecentOrder() : undefined,
        recentMru: recentDeviceIds,
      }),
    [dockDevices, activeCapsuleId, dockTabOrder, recentDeviceIds],
  );

  const deviceById = useMemo(
    () => new Map(devices.map((d) => [d.id, d])),
    [devices],
  );

  const visibleDevices = useMemo(
    () =>
      tabIds
        .map((id) => deviceById.get(id))
        .filter((d): d is DeviceRecord => Boolean(d)),
    [tabIds, deviceById],
  );

  const activeDevice = activeDeviceId ? deviceById.get(activeDeviceId) : undefined;

  const transferPctByDeviceId = useMemo(
    () => computeTransferPctByDeviceId(devices, transfers),
    [devices, transfers],
  );

  const viewModels = useMemo(() => {
    const map = new Map<string, DockCapsuleViewModel>();
    for (const hostDev of visibleDevices) {
      const showingCompanion =
        hostDev.id === activeCapsuleId &&
        activeDevice !== undefined &&
        activeDevice.id !== hostDev.id;
      const targetDev = showingCompanion ? activeDevice : hostDev;
      const pct =
        transferPctByDeviceId.get(targetDev.id) ??
        transferPctByDeviceId.get(hostDev.id) ??
        null;
      map.set(
        hostDev.id,
        describeDockCapsule(targetDev, runtimes[targetDev.id], devices, pct),
      );
    }
    return map;
  }, [visibleDevices, activeCapsuleId, activeDevice, transferPctByDeviceId, runtimes, devices]);

  const pillWidths = useMemo(() => {
    const map = new Map<string, number>();
    for (const hostDev of visibleDevices) {
      const vm = viewModels.get(hostDev.id);
      if (!vm) continue;
      const isAct = hostDev.id === activeCapsuleId;
      const showingCompanion =
        isAct && activeDevice !== undefined && activeDevice.id !== hostDev.id;
      const shownDev = showingCompanion ? activeDevice : hostDev;
      const badge = showingCompanion
        ? getBoardShortLabel(activeDevice, hostDev)
        : undefined;
      map.set(
        hostDev.id,
        computeDockPillWidth(shownDev, vm, isAct, densityPreset, {
          displayName: hostDev.name,
          boardBadge: badge,
        }),
      );
    }
    return map;
  }, [visibleDevices, viewModels, activeCapsuleId, activeDevice, densityPreset]);

  useEffect(() => {
    if (!activeDevice) setTopoOpen(false);
  }, [activeDevice]);

  // Detect fresh connect lock-in transitions (`reconn | cool | err` -> `live`)
  // to play the A+D hybrid lock-in animation (orbit ring closure + lingering emerald checkmark).
  useEffect(() => {
    const prevMap = prevStatusByDevRef.current;
    const newlyLocked: string[] = [];

    for (const hostDev of visibleDevices) {
      const vm = viewModels.get(hostDev.id);
      if (!vm) continue;
      const showingCompanion =
        hostDev.id === activeCapsuleId &&
        activeDevice !== undefined &&
        activeDevice.id !== hostDev.id;
      const targetId = showingCompanion ? activeDevice.id : hostDev.id;
      const prevStatus = prevMap.get(targetId);

      if (
        vm.statusKind === "live" &&
        (prevStatus === "reconn" || prevStatus === "cool" || prevStatus === "err")
      ) {
        newlyLocked.push(targetId);
      }
      prevMap.set(targetId, vm.statusKind);
    }

    if (newlyLocked.length === 0) return;

    const stamp = Date.now();
    setJustLockedIds((prev) => {
      const next = { ...prev };
      for (const id of newlyLocked) next[id] = stamp;
      return next;
    });

    for (const id of newlyLocked) {
      const oldTimer = lockTimersRef.current.get(id);
      if (oldTimer !== undefined) window.clearTimeout(oldTimer);
      const timer = window.setTimeout(() => {
        lockTimersRef.current.delete(id);
        setJustLockedIds((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }, 1450);
      lockTimersRef.current.set(id, timer);
    }
  }, [visibleDevices, viewModels, activeCapsuleId, activeDevice]);

  useEffect(() => {
    const timers = lockTimersRef.current;
    return () => {
      for (const t of timers.values()) window.clearTimeout(t);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-dock-ctx]")) return;
      setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxMenu(null);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [ctxMenu]);

  const updateScrollEdges = useCallback(() => {
    const el = dockRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    const left = el.scrollLeft > 4;
    const right = maxScroll > 4 && el.scrollLeft < maxScroll - 4;
    setScrollEdges((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  const pillWidthsRef = useRef(pillWidths);
  pillWidthsRef.current = pillWidths;
  const tabIdsKey = tabIds.join(",");

  // Compute target geometry analytically so clicking a pill scrolls cleanly in ONE shot (zero twitch).
  // Depend on tabIdsKey & activeCapsuleId (NOT pillWidths Map identity) so RTT heartbeats never snap/thrash scroll!
  useEffect(() => {
    const dockEl = dockRef.current;
    if (!dockEl || !activeCapsuleId) {
      updateScrollEdges();
      return;
    }

    const widths = pillWidthsRef.current;
    let cursor = 6; // matches .tdock horizontal padding
    let targetLeft: number | null = null;
    let targetRight: number | null = null;

    for (const id of tabIds) {
      const w = widths.get(id) ?? densityPreset.restWidth;
      if (id === activeCapsuleId) {
        targetLeft = cursor;
        targetRight = cursor + w;
      }
      cursor += w + 5.5;
    }

    if (targetLeft !== null && targetRight !== null) {
      const viewLeft = dockEl.scrollLeft;
      const viewRight = viewLeft + dockEl.clientWidth;
      if (targetLeft < viewLeft + 10) {
        dockEl.scrollTo({ left: Math.max(0, targetLeft - 12), behavior: "smooth" });
      } else if (targetRight > viewRight - 10) {
        dockEl.scrollTo({
          left: Math.max(0, targetRight - dockEl.clientWidth + 12),
          behavior: "smooth",
        });
      }
    }

    const timer = window.setTimeout(updateScrollEdges, 240);
    updateScrollEdges();
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCapsuleId, activeDeviceId, tabIdsKey, densityPreset.restWidth, updateScrollEdges]);

  // Keep subtle edge fade masks synced on scroll & window resize
  useEffect(() => {
    const dockEl = dockRef.current;
    if (!dockEl) return;
    const onScroll = () => updateScrollEdges();
    dockEl.addEventListener("scroll", onScroll, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(updateScrollEdges);
      ro.observe(dockEl);
      if (dockEl.parentElement) ro.observe(dockEl.parentElement);
    }
    return () => {
      dockEl.removeEventListener("scroll", onScroll);
      ro?.disconnect();
    };
  }, [updateScrollEdges]);

  // Apple-grade live physical spring-reordering across ALL unified topbar tabs:
  // - Dragged capsule lifts & tracks cursor 1:1 via GPU `--drag-x` (zero React re-renders per pixel)
  // - Sibling capsules smoothly part by exact `dragSpan` with spring transform
  // - Release glides the capsule cleanly into its landing slot (175ms), then commits order with 0px jump
  useEffect(() => {
    const clearDragCss = (id: string) => {
      const el = pillRefs.current.get(id);
      if (el) el.style.removeProperty("--drag-x");
    };

    const onMove = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur || cur.settleTimer !== undefined) return;
      if (!cur.active) {
        if (Math.abs(e.clientX - cur.startClientX) < 5) return;
        cur.active = true;
        suppressClickRef.current = true;
        document.body.classList.add("is-dragging-dv");
        setTopoOpen(false);
        setCtxMenu(null);
        setDragUi({
          id: cur.id,
          fromIdx: cur.fromIdx,
          toIdx: cur.toIdx,
          dragSpan: cur.dragSpan,
          phase: "dragging",
          settleDx: 0,
        });
      }

      const dockEl = dockRef.current;
      if (dockEl && dockEl.scrollWidth > dockEl.clientWidth) {
        const rect = dockEl.getBoundingClientRect();
        const edgeZone = 34;
        if (e.clientX < rect.left + edgeZone) {
          dockEl.scrollLeft = Math.max(0, dockEl.scrollLeft - 8);
        } else if (e.clientX > rect.right - edgeZone) {
          dockEl.scrollLeft = Math.min(
            dockEl.scrollWidth - dockEl.clientWidth,
            dockEl.scrollLeft + 8,
          );
        }
      }

      const scrollDelta = (dockEl?.scrollLeft ?? 0) - cur.startScrollLeft;
      const rawDx = e.clientX - cur.startClientX + scrollDelta;
      const dx = Math.max(cur.minDx, Math.min(cur.maxDx, rawDx));

      const draggedEl = pillRefs.current.get(cur.id);
      if (draggedEl) {
        draggedEl.style.setProperty("--drag-x", `${dx.toFixed(1)}px`);
      }

      const dragW = cur.widths[cur.fromIdx] ?? 0;
      const dragCenterX = cur.origLeft + dx + dragW / 2;
      const nextToIdx = computeDockDragTargetIndex(
        cur.widths,
        cur.fromIdx,
        cur.toIdx,
        dragCenterX,
        DOCK_GAP_PX,
        6,
      );

      if (nextToIdx !== cur.toIdx) {
        cur.toIdx = nextToIdx;
        setDragUi({
          id: cur.id,
          fromIdx: cur.fromIdx,
          toIdx: nextToIdx,
          dragSpan: cur.dragSpan,
          phase: "dragging",
          settleDx: 0,
        });
      }
    };

    const finish = (commit: boolean) => {
      const cur = dragRef.current;
      if (!cur || cur.settleTimer !== undefined) return;
      document.body.classList.remove("is-dragging-dv");

      if (!cur.active) {
        dragRef.current = null;
        suppressClickRef.current = false;
        return;
      }

      const finalIdx = commit ? cur.toIdx : cur.fromIdx;
      const landingDx =
        computeDockDragSlotLeft(cur.widths, cur.fromIdx, finalIdx, DOCK_GAP_PX) -
        cur.origLeft;

      // First enter `settling` class (enables transform transition), then update `--drag-x` on next frame
      // so the capsule smoothly glides from the release coordinate into its exact open slot.
      setDragUi({
        id: cur.id,
        fromIdx: cur.fromIdx,
        toIdx: finalIdx,
        dragSpan: cur.dragSpan,
        phase: "settling",
        settleDx: landingDx,
      });
      requestAnimationFrame(() => {
        const draggedEl = pillRefs.current.get(cur.id);
        if (draggedEl) {
          draggedEl.style.setProperty("--drag-x", `${landingDx.toFixed(1)}px`);
        }
      });

      cur.settleTimer = window.setTimeout(() => {
        clearDragCss(cur.id);
        dragRef.current = null;
        setDragUi(null);
        if (commit && finalIdx !== cur.fromIdx) {
          const nextOrder = cur.orderSnapshot.filter((tid) => tid !== cur.id);
          nextOrder.splice(finalIdx, 0, cur.id);
          setDockTabOrder(nextOrder);
        }
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 40);
      }, DOCK_SETTLE_MS + 18);
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && dragRef.current) finish(false);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    return () => {
      if (dragRef.current?.settleTimer !== undefined) {
        window.clearTimeout(dragRef.current.settleTimer);
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
    };
  }, [setDockTabOrder]);

  if (devices.length === 0) {
    return (
      <button
        type="button"
        className="tdock-empty"
        onClick={() => setFleetHubOpen(true)}
        title="打开设备库与分组管理"
      >
        <Plus className="ic xs" />
        <span>添加第一台设备</span>
      </button>
    );
  }

  const ctxDevice = ctxMenu ? deviceById.get(ctxMenu.deviceId) : undefined;
  const ctxRt = ctxDevice ? runtimes[ctxDevice.id] : undefined;
  const ctxDisplay = ctxDevice ? describeRuntime(ctxDevice, ctxRt) : null;
  const otherClosableCount = ctxDevice
    ? tabIds.filter((id) => id !== ctxDevice.id && id !== activeCapsuleId).length
    : 0;

  // Available text width inside an inactive capsule for Finder middle-elision
  // restWidth - padding(20) - dot(6.5) - gap(6.5) - safety(3) = restWidth - 36
  const inactiveNameMaxPx = Math.max(70, densityPreset.restWidth - 36);

  return (
    <>
      <div className="tdock-shell">
        <div className="tdock-rail-wrap">
          <div
            ref={dockRef}
            className={`tdock ${scrollEdges.left ? "is-fade-l" : ""} ${
              scrollEdges.right ? "is-fade-r" : ""
            } ${dragUi ? "is-reordering" : ""}`}
            role="tablist"
            aria-label="工作区设备标签"
            onWheel={(e) => {
              const el = dockRef.current;
              if (!el || el.scrollWidth <= el.clientWidth) return;
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                el.scrollLeft += e.deltaY;
              }
            }}
          >
            {tabIds.map((id, idx) => {
              const d = deviceById.get(id);
              const vm = viewModels.get(id);
              if (!d || !vm) return null;
              const isAct = id === activeCapsuleId;
              const hue = getDeviceHue(id);
              const showingCompanion =
                isAct && activeDevice !== undefined && activeDevice.id !== d.id;
              const shownDev = showingCompanion ? activeDevice : d;
              const companionBadge = showingCompanion
                ? getBoardShortLabel(activeDevice, d)
                : undefined;
              const display = describeRuntime(shownDev, runtimes[shownDev.id]);
              const pillWidth = pillWidths.get(id) ?? densityPreset.restWidth;
              const displayName = isAct
                ? d.name
                : formatMiddleElideName(d.name, inactiveNameMaxPx, densityPreset.nameSize);

              const isBeingDragged =
                dragUi?.id === id && dragUi.phase === "dragging";
              const isSettling =
                dragUi?.id === id && dragUi.phase === "settling";

              // Compute smooth magnetic parting offset for sibling capsules during drag & settle
              let siblingShiftPx = 0;
              if (dragUi && dragUi.id !== id) {
                if (dragUi.fromIdx < dragUi.toIdx) {
                  if (idx > dragUi.fromIdx && idx <= dragUi.toIdx) {
                    siblingShiftPx = -dragUi.dragSpan;
                  }
                } else if (dragUi.fromIdx > dragUi.toIdx) {
                  if (idx >= dragUi.toIdx && idx < dragUi.fromIdx) {
                    siblingShiftPx = dragUi.dragSpan;
                  }
                }
              }

              const isJustLocked =
                vm.statusKind === "live" && Boolean(justLockedIds[shownDev.id]);

              return (
                <button
                  key={id}
                  ref={(node) => {
                    if (node) {
                      pillRefs.current.set(id, node);
                      if (isAct) {
                        (activeAnchorRef as { current: HTMLButtonElement | null }).current = node;
                      }
                    } else {
                      pillRefs.current.delete(id);
                    }
                  }}
                  type="button"
                  role="tab"
                  aria-selected={isAct}
                  className={`dpill ${isAct ? "is-act" : ""} st-${vm.statusKind} ${
                    isJustLocked ? "is-just-locked" : ""
                  } ${isBeingDragged ? "is-dragging" : ""} ${
                    isSettling ? "is-settling" : ""
                  }`}
                  style={{
                    ["--dh" as string]: hue,
                    width: `${pillWidth}px`,
                    ...(siblingShiftPx !== 0
                      ? { transform: `translate3d(${siblingShiftPx.toFixed(1)}px, 0, 0)` }
                      : undefined),
                  }}
                  title={
                    isAct
                      ? `${
                          showingCompanion ? `${d.name} (${companionBadge})` : d.name
                        } · ${vm.hostText} (${display.shortText})\n点击打开连接与板卡控制卡 · 横向拖动排序 · 右键关闭`
                      : `${d.name} · ${vm.hostText} (${display.shortText})\n点击切换 · 横向拖动排序 · 中键关闭标签`
                  }
                  onPointerEnter={(e) => {
                    const el = e.currentTarget;
                    const r = el.getBoundingClientRect();
                    el.dataset.rectLeft = String(r.left);
                    el.dataset.rectTop = String(r.top);
                  }}
                  onPointerLeave={(e) => {
                    delete e.currentTarget.dataset.rectLeft;
                    delete e.currentTarget.dataset.rectTop;
                  }}
                  onPointerMove={(e) => {
                    const el = e.currentTarget;
                    let left = Number(el.dataset.rectLeft);
                    let top = Number(el.dataset.rectTop);
                    if (!Number.isFinite(left) || !Number.isFinite(top)) {
                      const r = el.getBoundingClientRect();
                      left = r.left;
                      top = r.top;
                      el.dataset.rectLeft = String(left);
                      el.dataset.rectTop = String(top);
                    }
                    el.style.setProperty("--px", `${(e.clientX - left).toFixed(1)}px`);
                    el.style.setProperty("--py", `${(e.clientY - top).toFixed(1)}px`);
                  }}
                  onPointerDown={(e) => {
                    delete e.currentTarget.dataset.rectLeft;
                    delete e.currentTarget.dataset.rectTop;
                    if (tabIds.length < 2 || e.button !== 0 || dragRef.current) return;
                    const widths = tabIds.map(
                      (tid) => pillWidths.get(tid) ?? densityPreset.restWidth,
                    );
                    const fromIdx = idx;
                    const origLeft = computeDockDragSlotLeft(
                      widths,
                      fromIdx,
                      fromIdx,
                      DOCK_GAP_PX,
                    );
                    const dragW = widths[fromIdx] ?? densityPreset.restWidth;
                    const dragSpan = dragW + DOCK_GAP_PX;
                    const lastLeft = computeDockDragSlotLeft(
                      widths,
                      fromIdx,
                      widths.length - 1,
                      DOCK_GAP_PX,
                    );
                    dragRef.current = {
                      id,
                      fromIdx,
                      toIdx: fromIdx,
                      startClientX: e.clientX,
                      startScrollLeft: dockRef.current?.scrollLeft ?? 0,
                      active: false,
                      widths,
                      origLeft,
                      dragSpan,
                      minDx: -origLeft - 6,
                      maxDx: lastLeft - origLeft + 6,
                      orderSnapshot: [...tabIds],
                    };
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1 && tabIds.length > 1) {
                      e.preventDefault();
                      dismissDockTab(id);
                    }
                  }}
                  onClick={(e) => {
                    if (suppressClickRef.current) return;
                    setCtxMenu(null);
                    if (fleetHubOpen) {
                      setFleetHubOpen(false);
                      setTopoOpen(false);
                      if (!isAct) {
                        void selectDevice(id);
                      }
                      return;
                    }
                    if (isAct) {
                      if (e.detail >= 2) {
                        setTopoOpen(true);
                      } else {
                        setTopoOpen((v) => !v);
                      }
                    } else {
                      setTopoOpen(false);
                      void selectDevice(id);
                    }
                  }}
                  onDoubleClick={() => {
                    if (suppressClickRef.current) return;
                    setCtxMenu(null);
                    if (fleetHubOpen) {
                      setFleetHubOpen(false);
                    }
                    if (!isAct) {
                      void selectDevice(id);
                    }
                    setTopoOpen(true);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTopoOpen(false);
                    const menuW = 190;
                    const menuH = 112;
                    const x = Math.min(e.clientX, window.innerWidth - menuW - 8);
                    const y = Math.min(e.clientY, window.innerHeight - menuH - 8);
                    setCtxMenu({ deviceId: id, x: Math.max(8, x), y: Math.max(8, y) });
                  }}
                >
                  <span className="dpill-dot-slot" aria-hidden="true">
                    <span className={`st-dot ${vm.statusKind}`} />
                    {isJustLocked && (
                      <span className="dpill-lock-chk">
                        <Check className="dpill-lock-chk-ic" strokeWidth={3} />
                      </span>
                    )}
                  </span>
                  <span className="dpill-col">
                    <span className="dpill-top">
                      <span className="dpill-name">{displayName}</span>
                      {companionBadge && (
                        <span className="dpill-board-badge" title={`当前机内板卡：${shownDev.name}`}>
                          {companionBadge}
                        </span>
                      )}
                      {isAct && vm.hasActiveTerminal && (
                        <Terminal className="dpill-term-ic" aria-hidden="true" />
                      )}
                    </span>
                    <span className="dpill-sub">
                      <span className="dpill-flip-slot">
                        <span className="dpill-flip-face dpill-flip-main">
                          {isAct ? (
                            <>
                              {vm.activeMain.leading && (
                                <>
                                  <span
                                    className={`dpill-sub-fixed is-${vm.activeMain.leading.tone}`}
                                  >
                                    {vm.activeMain.leading.text}
                                  </span>
                                  <span className="dpill-sub-sep">·</span>
                                </>
                              )}
                              <span className="dpill-sub-trunc">{vm.activeMain.host}</span>
                              {vm.activeMain.trailing && (
                                <>
                                  <span className="dpill-sub-sep">·</span>
                                  <span
                                    className={`dpill-sub-fixed is-${vm.activeMain.trailing.tone}`}
                                  >
                                    {vm.activeMain.trailing.text}
                                  </span>
                                </>
                              )}
                            </>
                          ) : (
                            <>
                              {vm.inactiveMain.prefix && (
                                <>
                                  <span className="dpill-sub-trunc">
                                    {vm.inactiveMain.prefix}
                                  </span>
                                  <span className="dpill-sub-sep">·</span>
                                </>
                              )}
                              <span
                                className={`${
                                  vm.inactiveMain.prefix
                                    ? "dpill-sub-fixed"
                                    : "dpill-sub-trunc"
                                } is-${vm.inactiveMain.tone}`}
                              >
                                {vm.inactiveMain.text}
                              </span>
                              {vm.inactiveMain.suffix && (
                                <>
                                  <span className="dpill-sub-sep">·</span>
                                  <span className="dpill-sub-fixed">
                                    {vm.inactiveMain.suffix}
                                  </span>
                                </>
                              )}
                            </>
                          )}
                        </span>

                        <span className="dpill-flip-face dpill-flip-alt" aria-hidden="true">
                          {isAct ? (
                            renderActiveTopoFlip(vm)
                          ) : (
                            <span className="dpill-sub-trunc">{vm.hostText}</span>
                          )}
                        </span>
                      </span>
                    </span>
                  </span>

                  {vm.transferPct !== null && (
                    <span className="dpill-xbar" aria-hidden="true">
                      <i style={{ width: `${vm.transferPct}%` }} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <button
          type="button"
          className={`tdock-all-btn ${fleetHubOpen ? "is-on" : ""}`}
          onClick={() => {
            setTopoOpen(false);
            setCtxMenu(null);
            toggleFleetHub();
          }}
          title={fleetHubOpen ? "返回工作区 (Esc / ⌘K)" : "设备库与分组管理 (⌘K)"}
          aria-label="设备库与分组管理"
          aria-pressed={fleetHubOpen}
        >
          <Plus className="ic xs" />
        </button>
      </div>

      {activeDevice && (
        <RouteTopologyPopover
          open={topoOpen}
          anchorRef={activeAnchorRef}
          onClose={() => setTopoOpen(false)}
          device={activeDevice}
        />
      )}

      {ctxMenu && ctxDevice && ctxDisplay && (
        <DockContextMenu
          menu={ctxMenu}
          device={ctxDevice}
          display={ctxDisplay}
          totalVisibleCount={tabIds.length}
          otherClosableCount={otherClosableCount}
          onClose={() => setCtxMenu(null)}
          onDismissTab={() => dismissDockTab(ctxDevice.id)}
          onDismissOthers={() => dismissOtherDockTabs(ctxDevice.id)}
        />
      )}
    </>
  );
}
