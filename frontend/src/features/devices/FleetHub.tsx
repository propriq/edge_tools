import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Folder, FolderInput, Plus, Search, Trash2, X } from "lucide-react";
import { clientStorage } from "../../core/clientStorage";
import { computeDockDeviceIds, type JumpHopNode } from "../../core/deviceAccent";
import { Popover } from "../../core/Popover";
import type { DeviceRecord } from "../../core/types";
import { usePresence } from "../../core/usePresence";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { isCompanionBoard, resolveDockHostId } from "../chrome/boardTopology";
import { FleetGroupRail, type FleetFilterKey } from "./FleetGroupRail";
import {
  buildJumpHopsByDeviceId,
  buildOnlineDeviceKey,
  parseOnlineDeviceKey,
} from "./fleetHelpers";
import { FleetRobotCard } from "./FleetRobotCard";

const EMPTY_COMPANIONS: readonly DeviceRecord[] = [];
const EMPTY_HOPS: readonly JumpHopNode[] = [];

interface CardDragState {
  ids: string[];
  label: string;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
  targetGroupId: string | null;
}

/**
 * Full-canvas Device Fleet & Group Management workspace opened via Topbar `+`.
 * Keeps the Topbar anchored above while giving 40+ robots spacious Scheme B
 * unified robot cards, a dedicated left group rail, drag-to-group, and batch ops.
 */
export function FleetHub() {
  const open = useWorkbenchStore((s) => s.fleetHubOpen);
  const setOpen = useWorkbenchStore((s) => s.setFleetHubOpen);
  const devices = useWorkbenchStore((s) => s.devices);
  const groups = useWorkbenchStore((s) => s.groups);
  const onlineDeviceKey = useWorkbenchStore((s) =>
    buildOnlineDeviceKey(s.devices, s.runtimes),
  );
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const dockTabOrder = useWorkbenchStore((s) => s.dockTabOrder);
  const recentDeviceIds = useWorkbenchStore((s) => s.recentDeviceIds);
  const deviceModalOpen = useWorkbenchStore((s) => s.deviceModal.open);

  const selectDevice = useWorkbenchStore((s) => s.selectDevice);
  const setDeviceModal = useWorkbenchStore((s) => s.setDeviceModal);
  const createGroup = useWorkbenchStore((s) => s.createGroup);
  const renameGroup = useWorkbenchStore((s) => s.renameGroup);
  const deleteGroup = useWorkbenchStore((s) => s.deleteGroup);
  const batchUpdateDevices = useWorkbenchStore((s) => s.batchUpdateDevices);
  const deleteDevice = useWorkbenchStore((s) => s.deleteDevice);
  const toast = useWorkbenchStore((s) => s.toast);

  const [filter, setFilter] = useState<FleetFilterKey>({ kind: "all" });
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastAnchorId, setLastAnchorId] = useState<string | null>(null);
  const [batchMoveOpen, setBatchMoveOpen] = useState(false);
  const [confirmBatchDel, setConfirmBatchDel] = useState(false);
  const [dragUi, setDragUi] = useState<CardDragState | null>(null);

  const searchRef = useRef<HTMLInputElement>(null);
  const batchMoveBtnRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<CardDragState | null>(null);
  const suppressClickRef = useRef(false);

  const presence = usePresence(open, 180);

  // Auto-focus search on open (type immediately without clicking!) and reset transient state on close
  useEffect(() => {
    if (open) {
      const raf = window.requestAnimationFrame(() => {
        const input = searchRef.current;
        if (input) {
          input.focus();
          input.select();
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }
    setSelectedIds(new Set());
    setConfirmBatchDel(false);
    setBatchMoveOpen(false);
    return undefined;
  }, [open]);

  // Keyboard shortcuts while FleetHub is open (`/` focuses search, `Esc` clears search/selection or closes Hub)
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (deviceModalOpen || batchMoveOpen) return;
      const target = e.target as HTMLElement | null;
      const isSearchInput = target === searchRef.current;
      const inOtherInput =
        !isSearchInput &&
        (target?.tagName === "INPUT" ||
          target?.tagName === "TEXTAREA" ||
          target?.tagName === "SELECT");

      if (e.key === "/" && !isSearchInput && !inOtherInput) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "Escape") {
        if (dragRef.current?.active) return;
        if (inOtherInput) {
          target?.blur();
          return;
        }
        if (isSearchInput && query.trim()) {
          e.preventDefault();
          setQuery("");
          return;
        }
        if (selectedIds.size > 0) {
          setSelectedIds(new Set());
          setConfirmBatchDel(false);
        } else if (activeDeviceId) {
          setOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    open,
    deviceModalOpen,
    batchMoveOpen,
    query,
    selectedIds.size,
    activeDeviceId,
    setOpen,
  ]);

  // Pointer drag cards onto left rail groups (reliable across WKWebView)
  useEffect(() => {
    if (!open) return undefined;
    const onMove = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      if (!cur.active) {
        if (Math.hypot(e.clientX - cur.startX, e.clientY - cur.startY) < 6) {
          return;
        }
        cur.active = true;
        suppressClickRef.current = true;
        document.body.classList.add("is-dragging-dv");
      }
      cur.x = e.clientX;
      cur.y = e.clientY;
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
      const grpEl = el?.closest("[data-fleet-drop-group]") as HTMLElement | null;
      cur.targetGroupId = grpEl?.getAttribute("data-fleet-drop-group") || null;
      setDragUi({ ...cur });
    };

    const finish = (commit: boolean) => {
      const cur = dragRef.current;
      if (!cur) return;
      dragRef.current = null;
      document.body.classList.remove("is-dragging-dv");
      setDragUi(null);

      if (commit && cur.active && cur.targetGroupId) {
        const targetGrp = groups.find((g) => g.id === cur.targetGroupId);
        void batchUpdateDevices(cur.ids, { groupId: cur.targetGroupId }).then(() => {
          toast(
            `已移入「${targetGrp?.name || "分组"}」`,
            cur.ids.length > 1 ? `共 ${cur.ids.length} 台设备` : cur.label,
            "ok",
          );
        });
        setSelectedIds(new Set());
      }

      if (cur.active) {
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 40);
      } else {
        suppressClickRef.current = false;
      }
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
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, groups, batchUpdateDevices, toast]);

  const onlineDeviceIdSet = useMemo(
    () => parseOnlineDeviceKey(onlineDeviceKey),
    [onlineDeviceKey],
  );

  // Build host robot units `[host, companions[]]` + pre-resolved jump chains strictly
  // from `devices` so switching `activeDeviceId` or reordering dock tabs never creates
  // new `companions`/`jumpHops` array references that would break `FleetRobotCard` memoization.
  const {
    hostUnits,
    companionsByHostId,
    jumpHopsByHostId,
    countByGroupId,
    jumpCount,
  } = useMemo(() => {
    const hosts: DeviceRecord[] = [];
    const compMap = new Map<string, DeviceRecord[]>();

    for (const d of devices) {
      if (isCompanionBoard(d, devices) && d.hostDeviceId) {
        const arr = compMap.get(d.hostDeviceId) ?? [];
        arr.push(d);
        compMap.set(d.hostDeviceId, arr);
      } else {
        hosts.push(d);
      }
    }
    for (const arr of compMap.values()) {
      arr.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
    }

    const byGrp = new Map<string, number>();
    let jumps = 0;
    for (const h of hosts) {
      byGrp.set(h.groupId, (byGrp.get(h.groupId) ?? 0) + 1);
      if (h.kind === "jump") jumps += 1;
    }

    return {
      hostUnits: hosts,
      companionsByHostId: compMap,
      jumpHopsByHostId: buildJumpHopsByDeviceId(devices),
      countByGroupId: byGrp,
      jumpCount: jumps,
    };
  }, [devices]);

  const { openDockIds, activeCapsuleId } = useMemo(() => {
    const actCap = resolveDockHostId(activeDeviceId, devices);
    const dockIds = new Set(
      computeDockDeviceIds(hostUnits, actCap, {
        tabOrder: dockTabOrder,
        legacyPinnedOrder:
          dockTabOrder.length === 0 ? clientStorage.getDockPinnedOrder() : undefined,
        legacyRecentSlots:
          dockTabOrder.length === 0 ? clientStorage.getDockRecentOrder() : undefined,
        recentMru: recentDeviceIds,
      }),
    );
    return {
      openDockIds: dockIds,
      activeCapsuleId: actCap,
    };
  }, [hostUnits, devices, activeDeviceId, dockTabOrder, recentDeviceIds]);

  const onlineCount = useMemo(() => {
    let online = 0;
    for (const h of hostUnits) {
      if (onlineDeviceIdSet.has(h.id)) {
        online += 1;
        continue;
      }
      const comps = companionsByHostId.get(h.id);
      if (comps && comps.some((c) => onlineDeviceIdSet.has(c.id))) {
        online += 1;
      }
    }
    return online;
  }, [hostUnits, companionsByHostId, onlineDeviceIdSet]);

  const groupNameById = useMemo(
    () => new Map(groups.map((g) => [g.id, g.name])),
    [groups],
  );

  const visibleUnits = useMemo(() => {
    const q = query.trim().toLowerCase();
    return hostUnits.filter((h) => {
      const comps = companionsByHostId.get(h.id) ?? EMPTY_COMPANIONS;
      if (filter.kind === "group" && h.groupId !== filter.groupId) return false;
      if (filter.kind === "jump" && h.kind !== "jump") return false;
      if (filter.kind === "online") {
        const anyOnline =
          onlineDeviceIdSet.has(h.id) ||
          comps.some((b) => onlineDeviceIdSet.has(b.id));
        if (!anyOnline) return false;
      }
      if (!q) return true;
      const gName = groupNameById.get(h.groupId) || "";
      const hay = [
        h.name,
        h.host,
        h.notes,
        gName,
        ...comps.map((c) => `${c.name} ${c.boardRole} ${c.host}`),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [hostUnits, companionsByHostId, filter, query, onlineDeviceIdSet, groupNameById]);

  const visibleUnitsRef = useRef(visibleUnits);
  visibleUnitsRef.current = visibleUnits;
  const lastAnchorIdRef = useRef(lastAnchorId);
  lastAnchorIdRef.current = lastAnchorId;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;

  const handleCardClick = useCallback(
    (e: React.MouseEvent, hostId: string) => {
      if (suppressClickRef.current) return;
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        setSelectedIds((prev) => {
          const next = new Set(prev);
          if (next.has(hostId)) next.delete(hostId);
          else next.add(hostId);
          return next;
        });
        setLastAnchorId(hostId);
        setConfirmBatchDel(false);
        return;
      }
      const anchor = lastAnchorIdRef.current;
      if (e.shiftKey && anchor) {
        e.preventDefault();
        const ids = visibleUnitsRef.current.map((u) => u.id);
        const a = ids.indexOf(anchor);
        const b = ids.indexOf(hostId);
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a < b ? [a, b] : [b, a];
          setSelectedIds(new Set(ids.slice(lo, hi + 1)));
          setConfirmBatchDel(false);
          return;
        }
      }
      setSelectedIds(new Set());
      void selectDevice(hostId);
      setOpen(false);
    },
    [selectDevice, setOpen],
  );

  const handlePointerDownDrag = useCallback(
    (host: DeviceRecord, e: React.PointerEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const curSelected = selectedIdsRef.current;
      const ids = curSelected.has(host.id) ? Array.from(curSelected) : [host.id];
      dragRef.current = {
        ids,
        label: ids.length > 1 ? `${ids.length} 台设备` : host.name,
        startX: e.clientX,
        startY: e.clientY,
        x: e.clientX,
        y: e.clientY,
        active: false,
        targetGroupId: null,
      };
    },
    [],
  );

  const handleSelectBoard = useCallback(
    (boardId: string) => {
      void selectDevice(boardId);
      setOpen(false);
    },
    [selectDevice, setOpen],
  );

  const handleEditDevice = useCallback(
    (devId: string) => {
      setDeviceModal({ open: true, editId: devId });
    },
    [setDeviceModal],
  );

  const handleCloneDevice = useCallback(
    (devId: string) => {
      setDeviceModal({ open: true, cloneFromId: devId });
    },
    [setDeviceModal],
  );

  if (!presence.mounted) return null;

  const currentViewTitle =
    filter.kind === "all"
      ? "全部设备"
      : filter.kind === "online"
        ? "在线 / 保温"
        : filter.kind === "jump"
          ? "跳板机"
          : groupNameById.get(filter.groupId) || "设备分组";

  const handleBatchDelete = async () => {
    if (!confirmBatchDel) {
      setConfirmBatchDel(true);
      return;
    }
    const ids = Array.from(selectedIds);
    setSelectedIds(new Set());
    setConfirmBatchDel(false);
    for (const id of ids) {
      await deleteDevice(id);
    }
  };

  const handleBatchMove = async (targetGroupId: string) => {
    if (!targetGroupId || selectedIds.size === 0) return;
    const ids = Array.from(selectedIds);
    setBatchMoveOpen(false);
    setSelectedIds(new Set());
    await batchUpdateDevices(ids, { groupId: targetGroupId });
    toast(
      `已移入「${groupNameById.get(targetGroupId) || "分组"}」`,
      `共 ${ids.length} 台设备`,
      "ok",
    );
  };

  const defaultAddGroupId =
    filter.kind === "group" ? filter.groupId : groups[0]?.id || "ungrouped";

  return (
    <div className={`fleet-hub ${presence.className}`} role="region" aria-label="设备库与分组管理">
      <FleetGroupRail
        groups={groups}
        filter={filter}
        onSelectFilter={(next) => {
          setFilter(next);
          setSelectedIds(new Set());
          setConfirmBatchDel(false);
        }}
        totalCount={hostUnits.length}
        onlineCount={onlineCount}
        jumpCount={jumpCount}
        countByGroupId={countByGroupId}
        draggingGroupTargetId={dragUi?.active ? dragUi.targetGroupId : null}
        isDraggingCards={Boolean(dragUi?.active)}
        onCreateGroup={createGroup}
        onRenameGroup={renameGroup}
        onDeleteGroup={deleteGroup}
      />

      <section className="fh-main">
        <div className="fh-head">
          <div className="fh-title-wrap">
            <h2 className="fh-title">{currentViewTitle}</h2>
            <span className="fh-sub">
              {visibleUnits.length} 台整机
              {visibleUnits.length > 0 ? " · 点击打开到顶栏 · 拖到左侧分组归类" : ""}
            </span>
          </div>

          <div className="fh-head-r">
            <div className="fh-search">
              <Search className="ic xs" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && visibleUnits.length > 0) {
                    e.preventDefault();
                    setSelectedIds(new Set());
                    void selectDevice(visibleUnits[0].id);
                    setOpen(false);
                  }
                }}
                placeholder="搜设备名、板卡或 IP…"
              />
              {query ? (
                <button
                  type="button"
                  className="mini"
                  title="清空"
                  onClick={() => setQuery("")}
                >
                  <X className="ic xs" />
                </button>
              ) : (
                <kbd className="fh-kbd">/</kbd>
              )}
            </div>

            <button
              type="button"
              className="fh-add-dev"
              onClick={() =>
                setDeviceModal({ open: true, defaultGroupId: defaultAddGroupId })
              }
            >
              <Plus className="ic xs" />
              <span>添加设备</span>
            </button>

            {activeDeviceId && (
              <button
                type="button"
                className="icon-btn sm"
                title="返回日志工作台 (Esc)"
                onClick={() => setOpen(false)}
              >
                <X className="ic sm" />
              </button>
            )}
          </div>
        </div>

        {/* Multi-select batch toolbar */}
        {selectedIds.size > 0 && (
          <div className="fh-batch">
            <span className="fh-batch-cnt">已选 {selectedIds.size} 台整机</span>
            <button
              ref={batchMoveBtnRef}
              type="button"
              className="fh-batch-move-btn"
              onClick={() => setBatchMoveOpen((v) => !v)}
            >
              <FolderInput className="ic xs" />
              <span>移动到分组</span>
              <ChevronDown className="ic xs muted" />
            </button>
            <Popover
              open={batchMoveOpen}
              anchorRef={batchMoveBtnRef}
              onClose={() => setBatchMoveOpen(false)}
              width={216}
              align="left"
              zIndex={460}
            >
              <div className="pop-h">
                <span className="small muted">移入目标分组</span>
              </div>
              {groups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  className="pop-item"
                  onClick={() => void handleBatchMove(g.id)}
                >
                  <Folder className="ic xs" />
                  <span>{g.name}</span>
                  <code>{countByGroupId.get(g.id) ?? 0}</code>
                </button>
              ))}
            </Popover>
            <button
              type="button"
              className={`btn xs ${confirmBatchDel ? "primary" : "ghost"}`}
              style={
                confirmBatchDel
                  ? { background: "var(--err)", borderColor: "var(--err)" }
                  : { color: "var(--err)" }
              }
              onClick={() => void handleBatchDelete()}
            >
              <Trash2 className="ic xs" />
              <span>{confirmBatchDel ? "确认批量删除？" : "批量删除"}</span>
            </button>
            <span className="grow" />
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => {
                setSelectedIds(new Set());
                setConfirmBatchDel(false);
              }}
            >
              取消选择
            </button>
          </div>
        )}

        <div className="fh-scroll">
          {visibleUnits.length === 0 ? (
            <div className="fh-empty">
              <p>
                {query.trim()
                  ? `未找到匹配「${query.trim()}」的设备`
                  : filter.kind === "online"
                    ? "当前暂无在线或保温中的设备"
                    : "当前分组还没有设备"}
              </p>
              <div className="fh-empty-ops">
                {query.trim() ? (
                  <button type="button" className="btn xs" onClick={() => setQuery("")}>
                    清空搜索
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn xs primary"
                    onClick={() =>
                      setDeviceModal({ open: true, defaultGroupId: defaultAddGroupId })
                    }
                  >
                    <Plus className="ic xs" /> 添加设备
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="fh-grid">
              {visibleUnits.map((host) => {
                const comps = companionsByHostId.get(host.id) ?? EMPTY_COMPANIONS;
                const jumpHops = jumpHopsByHostId.get(host.id) ?? EMPTY_HOPS;
                const showGroupTag = filter.kind !== "group";
                const isActCap = activeCapsuleId === host.id;
                return (
                  <FleetRobotCard
                    key={host.id}
                    host={host}
                    companions={comps}
                    jumpHops={jumpHops}
                    groupName={
                      showGroupTag ? groupNameById.get(host.groupId) : undefined
                    }
                    isOpenInDock={openDockIds.has(host.id)}
                    isActiveCapsule={isActCap}
                    activeBoardId={isActCap ? activeDeviceId : null}
                    selected={selectedIds.has(host.id)}
                    isDragging={Boolean(
                      dragUi?.active && dragUi.ids.includes(host.id),
                    )}
                    onCardClick={handleCardClick}
                    onSelectBoard={handleSelectBoard}
                    onEditDevice={handleEditDevice}
                    onCloneDevice={handleCloneDevice}
                    onPointerDownDrag={handlePointerDownDrag}
                  />
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Floating drag pill while dragging card(s) to left group rail */}
      {dragUi?.active && (
        <div
          className="fh-drag-ghost"
          style={{ left: dragUi.x + 12, top: dragUi.y + 12 }}
        >
          <span>移动 {dragUi.label}</span>
          {dragUi.targetGroupId && (
            <em>→ {groupNameById.get(dragUi.targetGroupId)}</em>
          )}
        </div>
      )}
    </div>
  );
}
