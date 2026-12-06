import { useMemo, useRef, useState } from "react";
import {
  ArrowDownUp,
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  MoreHorizontal,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Popover } from "../../core/Popover";
import type {
  MqttDeviceSummary,
  MqttDirection,
  MqttSubscriptionRecord,
} from "../../core/types";
import {
  getLaneLabel,
  getLaneShortCode,
  makeSubtopicKey,
  type MqttDirectionSelection,
} from "./mqttHelpers";

interface MqttDirectionRailProps {
  width: number;
  deviceId: string;
  canCloneFromOtherDevice: boolean;
  subscriptions: MqttSubscriptionRecord[];
  summary?: MqttDeviceSummary;
  downSelection: MqttDirectionSelection;
  upSelection: MqttDirectionSelection;
  collapsedGroupIds: string[];
  mutedByGroup: Record<string, string[]>;
  pinnedKeys: string[];
  sortByActivity: boolean;
  onToggleSort: () => void;
  onOpenCloneModal: () => void;
  onAddSubscription: (direction: MqttDirection) => void;
  onEditSubscription: (sub: MqttSubscriptionRecord) => void;
  onToggleSubEnabled: (sub: MqttSubscriptionRecord) => void;
  onFlipDirection: (sub: MqttSubscriptionRecord) => void;
  onDeleteSub: (sub: MqttSubscriptionRecord) => void;
  onToggleCollapseGroup: (groupId: string) => void;
  onSelectDirectionTarget: (direction: MqttDirection, sel: MqttDirectionSelection) => void;
  onToggleMuteSubtopic: (groupId: string, subtopic: string) => void;
  onTogglePinSubtopic: (groupId: string, subtopic: string) => void;
  onClearSubtopic: (groupId: string, subtopic: string) => void;
}

export function MqttDirectionRail({
  width,
  deviceId,
  canCloneFromOtherDevice,
  subscriptions,
  summary,
  downSelection,
  upSelection,
  collapsedGroupIds,
  mutedByGroup,
  pinnedKeys,
  sortByActivity,
  onToggleSort,
  onOpenCloneModal,
  onAddSubscription,
  onEditSubscription,
  onToggleSubEnabled,
  onFlipDirection,
  onDeleteSub,
  onToggleCollapseGroup,
  onSelectDirectionTarget,
  onToggleMuteSubtopic,
  onTogglePinSubtopic,
  onClearSubtopic,
}: MqttDirectionRailProps) {
  const [filterText, setFilterText] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [menuSub, setMenuSub] = useState<MqttSubscriptionRecord | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const menuAnchorRef = useRef<HTMLButtonElement | null>(null);

  const groupSummaryMap = useMemo(() => {
    const map = new Map<string, MqttDeviceSummary["groups"][number]>();
    for (const g of summary?.groups ?? []) {
      map.set(g.groupId, g);
    }
    return map;
  }, [summary]);

  const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);
  const collapsedSet = useMemo(() => new Set(collapsedGroupIds), [collapsedGroupIds]);
  const qLower = filterText.trim().toLowerCase();

  const laneASubs = useMemo(
    () => subscriptions.filter((s) => s.direction === "down"),
    [subscriptions],
  );
  const laneBSubs = useMemo(
    () => subscriptions.filter((s) => s.direction !== "down"),
    [subscriptions],
  );

  const openSubMenu = (sub: MqttSubscriptionRecord, anchorEl: HTMLButtonElement) => {
    menuAnchorRef.current = anchorEl;
    setConfirmDelete(false);
    setMenuSub((cur) => (cur?.id === sub.id ? null : sub));
  };

  const closeMenu = () => {
    setMenuSub(null);
    setConfirmDelete(false);
  };

  const renderLaneSection = (
    direction: MqttDirection,
    subs: MqttSubscriptionRecord[],
    curSel: MqttDirectionSelection,
  ) => {
    const laneTitle = getLaneLabel(direction);
    const laneCode = getLaneShortCode(direction);
    const isAllSelected = curSel.groupId === null && curSel.subtopic === null;
    const sectionTotal = subs.reduce(
      (acc, s) => acc + (groupSummaryMap.get(s.id)?.totalCount ?? 0),
      0,
    );

    return (
      <section className="mq-rail-sec">
        <div
          className={`mq-rail-sec-head ${isAllSelected && subs.length > 0 ? "is-on" : ""}`}
          onClick={() => onSelectDirectionTarget(direction, { groupId: null, subtopic: null })}
          title={`查看全部${laneTitle}订阅`}
        >
          <span className={`mq-lane-pill is-${direction}`}>{laneCode}</span>
          <span className="mq-rail-sec-title">{laneTitle}</span>
          {sectionTotal > 0 && <span className="mq-rail-cnt mono">{sectionTotal}</span>}
          <button
            type="button"
            className="mq-rail-add"
            disabled={!deviceId}
            title={`添加${laneTitle} Topic`}
            onClick={(e) => {
              e.stopPropagation();
              onAddSubscription(direction);
            }}
          >
            <Plus className="ic xs" />
          </button>
        </div>

        {subs.length === 0 ? (
          <button
            type="button"
            className="mq-rail-empty-btn"
            disabled={!deviceId}
            onClick={() => onAddSubscription(direction)}
          >
            <Plus className="ic xs" />
            <span>添加 Topic…</span>
          </button>
        ) : (
          <div className="mq-rail-groups">
            {subs.map((sub) => {
              const gSum = groupSummaryMap.get(sub.id);
              const rawSubtopics = gSum?.subtopics ?? [];
              const subtopics = sortByActivity
                ? [...rawSubtopics].sort((a, b) => b.lastTsMs - a.lastTsMs)
                : rawSubtopics;
              const visibleSubtopics = qLower
                ? subtopics.filter(
                    (st) =>
                      st.subtopic.toLowerCase().includes(qLower) ||
                      st.fullTopicSample.toLowerCase().includes(qLower),
                  )
                : subtopics;

              const matchesGroup =
                !qLower ||
                sub.alias.toLowerCase().includes(qLower) ||
                sub.topicFilter.toLowerCase().includes(qLower) ||
                visibleSubtopics.length > 0;
              if (!matchesGroup) return null;

              const collapsed = collapsedSet.has(sub.id);
              const isGroupSel = curSel.groupId === sub.id && curSel.subtopic === null;
              const mutedSet = new Set(mutedByGroup[sub.id] ?? []);
              const isMenuOpen = menuSub?.id === sub.id;

              return (
                <div
                  key={sub.id}
                  className={`mq-rgrp ${!sub.enabled ? "is-disabled" : ""}`}
                >
                  <div
                    className={`mq-rgrp-row ${isGroupSel ? "is-on" : ""} ${isMenuOpen ? "is-menu-open" : ""}`}
                    onClick={() =>
                      onSelectDirectionTarget(direction, { groupId: sub.id, subtopic: null })
                    }
                    onContextMenu={(e) => {
                      e.preventDefault();
                      const btn = e.currentTarget.querySelector<HTMLButtonElement>(".mq-rgrp-more");
                      if (btn) openSubMenu(sub, btn);
                    }}
                    title={sub.topicFilter}
                  >
                    <button
                      type="button"
                      className="mq-rgrp-chev"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleCollapseGroup(sub.id);
                      }}
                      title={collapsed ? "展开子话题" : "折叠子话题"}
                    >
                      {collapsed ? (
                        <ChevronRight className="ic xs" />
                      ) : (
                        <ChevronDown className="ic xs" />
                      )}
                    </button>

                    <span
                      className="mq-rgrp-bar"
                      style={{
                        background: direction === "down" ? "var(--accent)" : "var(--teal)",
                      }}
                    />

                    <span className="mq-rgrp-name">{sub.alias || sub.topicFilter}</span>
                    <span className="mq-rail-cnt mono">{gSum?.totalCount ?? 0}</span>

                    <button
                      type="button"
                      className="mq-rgrp-more"
                      title="更多操作（右键亦可打开）"
                      onClick={(e) => {
                        e.stopPropagation();
                        openSubMenu(sub, e.currentTarget);
                      }}
                    >
                      <MoreHorizontal className="ic xs" />
                    </button>
                  </div>

                  {!collapsed && visibleSubtopics.length > 0 && (
                    <div className="mq-rst-list">
                      {visibleSubtopics.map((st) => {
                        const isStSel =
                          curSel.groupId === sub.id && curSel.subtopic === st.subtopic;
                        const isMuted = mutedSet.has(st.subtopic);
                        const isPinned = pinnedSet.has(makeSubtopicKey(sub.id, st.subtopic));
                        return (
                          <div
                            key={st.subtopic}
                            className={`mq-rst-row ${isStSel ? "is-on" : ""} ${
                              isMuted ? "is-muted" : ""
                            } ${isPinned ? "is-pinned" : ""}`}
                            onClick={() =>
                              onSelectDirectionTarget(direction, {
                                groupId: sub.id,
                                subtopic: st.subtopic,
                              })
                            }
                            title={`${st.fullTopicSample} · 累计 ${st.totalCount} 条（当前缓冲 ${st.bufferedCount} 条）`}
                          >
                            <span className="mq-rst-name mono">{st.subtopic}</span>
                            <span className="mq-rst-cnt mono">{st.totalCount}</span>
                            <span
                              className="mq-rst-ops"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                className={`mq-rst-btn ${isPinned ? "is-pin-on" : ""}`}
                                title={
                                  isPinned
                                    ? "取消顶部实时条"
                                    : "钉在栏顶单行实时刷新"
                                }
                                onClick={() => onTogglePinSubtopic(sub.id, st.subtopic)}
                              >
                                {isPinned ? (
                                  <PinOff className="ic xs" />
                                ) : (
                                  <Pin className="ic xs" />
                                )}
                              </button>
                              <button
                                type="button"
                                className={`mq-rst-btn ${isMuted ? "is-mute-on" : ""}`}
                                title={isMuted ? "恢复显示" : "在总览中静音此子话题"}
                                onClick={() => onToggleMuteSubtopic(sub.id, st.subtopic)}
                              >
                                {isMuted ? (
                                  <EyeOff className="ic xs" />
                                ) : (
                                  <Eye className="ic xs" />
                                )}
                              </button>
                              <button
                                type="button"
                                className="mq-rst-btn"
                                title="清空此子话题的历史消息"
                                onClick={() => onClearSubtopic(sub.id, st.subtopic)}
                              >
                                <Trash2 className="ic xs" />
                              </button>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    );
  };

  return (
    <aside className="mq-rail" style={{ width }}>
      <div className="mq-rail-top">
        <span className="mq-rail-label">订阅通道</span>
        <div className="mq-rail-top-ops">
          {canCloneFromOtherDevice && (
            <button
              type="button"
              className="mq-rtop-btn"
              disabled={!deviceId}
              onClick={onOpenCloneModal}
              title="从其他设备复制订阅模板（支持批量替换 SN）"
            >
              <Copy className="ic xs" />
            </button>
          )}
          <button
            type="button"
            className={`mq-rtop-btn ${filterOpen || filterText ? "is-on" : ""}`}
            onClick={() => {
              if (filterOpen) {
                setFilterOpen(false);
                setFilterText("");
              } else {
                setFilterOpen(true);
              }
            }}
            title="筛选子话题"
          >
            <Search className="ic xs" />
          </button>
          <button
            type="button"
            className={`mq-rtop-btn ${sortByActivity ? "is-on" : ""}`}
            onClick={onToggleSort}
            title={sortByActivity ? "按最新活跃排序（点击恢复默认）" : "按最新活跃排序"}
          >
            <ArrowDownUp className="ic xs" />
          </button>
        </div>
      </div>

      {filterOpen && (
        <div className="mq-rail-search">
          <Search className="ic xs" />
          <input
            autoFocus
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="筛选子话题…"
          />
          {filterText && (
            <button type="button" className="mini" onClick={() => setFilterText("")}>
              <X className="ic xs" />
            </button>
          )}
        </div>
      )}

      <div className="mq-rail-scroll">
        {renderLaneSection("down", laneASubs, downSelection)}
        {renderLaneSection("up", laneBSubs, upSelection)}
      </div>

      <Popover
        open={Boolean(menuSub)}
        anchorRef={menuAnchorRef}
        onClose={closeMenu}
        width={176}
        align="right"
      >
        {menuSub && (
          <div className="mq-sub-menu">
            <button
              type="button"
              className="pop-item"
              onClick={() => {
                const target = menuSub;
                closeMenu();
                onEditSubscription(target);
              }}
            >
              <Pencil className="ic xs" />
              <span>编辑订阅</span>
            </button>
            <button
              type="button"
              className="pop-item"
              onClick={() => {
                const target = menuSub;
                closeMenu();
                onFlipDirection(target);
              }}
            >
              <ArrowLeftRight className="ic xs" />
              <span>移至 {menuSub.direction === "down" ? "通道 B" : "通道 A"}</span>
            </button>
            <button
              type="button"
              className="pop-item"
              onClick={() => {
                const target = menuSub;
                closeMenu();
                onToggleSubEnabled(target);
              }}
            >
              {menuSub.enabled ? <Pause className="ic xs" /> : <Play className="ic xs" />}
              <span>{menuSub.enabled ? "暂停订阅" : "恢复订阅"}</span>
            </button>
            <div className="mq-menu-sep" />
            {confirmDelete ? (
              <button
                type="button"
                className="pop-item is-danger"
                onClick={() => {
                  const target = menuSub;
                  closeMenu();
                  onDeleteSub(target);
                }}
              >
                <Trash2 className="ic xs" />
                <span>确认删除此订阅</span>
              </button>
            ) : (
              <button
                type="button"
                className="pop-item is-danger"
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 className="ic xs" />
                <span>删除订阅</span>
              </button>
            )}
          </div>
        )}
      </Popover>
    </aside>
  );
}
