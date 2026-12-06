import { useState } from "react";
import { Folder, Layers, Pencil, Plus, Share2, Trash2 } from "lucide-react";
import type { DeviceGroup } from "../../core/types";

export type FleetFilterKey =
  | { kind: "all" }
  | { kind: "online" }
  | { kind: "jump" }
  | { kind: "group"; groupId: string };

interface FleetGroupRailProps {
  groups: DeviceGroup[];
  filter: FleetFilterKey;
  onSelectFilter: (next: FleetFilterKey) => void;
  totalCount: number;
  onlineCount: number;
  jumpCount: number;
  countByGroupId: Map<string, number>;
  draggingGroupTargetId: string | null;
  isDraggingCards: boolean;
  onCreateGroup: (name: string) => Promise<void>;
  onRenameGroup: (id: string, name: string) => Promise<void>;
  onDeleteGroup: (id: string) => Promise<void>;
}

/**
 * Left group & quick-view rail inside FleetHub.
 * Supports inline group creation/renaming, safe group deletion, and
 * drag-to-group card drop targets (`data-fleet-drop-group`).
 */
export function FleetGroupRail({
  groups,
  filter,
  onSelectFilter,
  totalCount,
  onlineCount,
  jumpCount,
  countByGroupId,
  draggingGroupTargetId,
  isDraggingCards,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
}: FleetGroupRailProps) {
  const [addingGroup, setAddingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editGroupName, setEditGroupName] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const commitNewGroup = async () => {
    const trimmed = newGroupName.trim();
    setAddingGroup(false);
    setNewGroupName("");
    if (trimmed) {
      await onCreateGroup(trimmed);
    }
  };

  return (
    <aside className="fh-rail">
      <div className="fh-rail-sec">
        <div className="fh-rail-lbl">快捷视图</div>
        <button
          type="button"
          className={`fh-rail-item ${filter.kind === "all" ? "is-on" : ""}`}
          onClick={() => onSelectFilter({ kind: "all" })}
        >
          <Layers className="ic xs" />
          <span className="fh-rail-name">全部设备</span>
          <span className="fh-rail-cnt">{totalCount}</span>
        </button>

        <button
          type="button"
          className={`fh-rail-item ${filter.kind === "online" ? "is-on" : ""}`}
          onClick={() => onSelectFilter({ kind: "online" })}
        >
          <span className="st-dot live" />
          <span className="fh-rail-name">在线 / 保温</span>
          <span className="fh-rail-cnt">{onlineCount}</span>
        </button>

        {jumpCount > 0 && (
          <button
            type="button"
            className={`fh-rail-item ${filter.kind === "jump" ? "is-on" : ""}`}
            onClick={() => onSelectFilter({ kind: "jump" })}
          >
            <Share2 className="ic xs" />
            <span className="fh-rail-name">跳板机</span>
            <span className="fh-rail-cnt">{jumpCount}</span>
          </button>
        )}
      </div>

      <div className="fh-rail-sec is-groups">
        <div className="fh-rail-lbl">
          <span>设备分组</span>
          {isDraggingCards && <em className="fh-drop-cue">拖到此处归类</em>}
        </div>

        <div className="fh-rail-list">
          {groups.map((grp) => {
            const cnt = countByGroupId.get(grp.id) ?? 0;
            if (grp.id === "ungrouped" && cnt === 0 && !isDraggingCards) {
              return null;
            }
            const isOn = filter.kind === "group" && filter.groupId === grp.id;
            const isDropOver = draggingGroupTargetId === grp.id;
            const isEditing = editingGroupId === grp.id;
            const isConfirmingDel = confirmDeleteId === grp.id;

            return (
              <div
                key={grp.id}
                data-fleet-drop-group={grp.id}
                className={`fh-rail-item ${isOn ? "is-on" : ""} ${
                  isDropOver ? "is-drop-over" : ""
                }`}
                onClick={() => {
                  if (isEditing) return;
                  setConfirmDeleteId(null);
                  onSelectFilter({ kind: "group", groupId: grp.id });
                }}
              >
                <Folder className="ic xs" />

                {isEditing ? (
                  <input
                    className="fh-grp-in"
                    autoFocus
                    value={editGroupName}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setEditGroupName(e.target.value)}
                    onBlur={() => setEditingGroupId(null)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setEditingGroupId(null);
                      } else if (e.key === "Enter") {
                        e.stopPropagation();
                        const next = editGroupName.trim();
                        setEditingGroupId(null);
                        if (next && next !== grp.name) {
                          void onRenameGroup(grp.id, next);
                        }
                      }
                    }}
                  />
                ) : (
                  <span className="fh-rail-name">{grp.name}</span>
                )}

                {!isEditing && (
                  <>
                    <span className="fh-rail-cnt">
                      {isDropOver ? "松手移入" : cnt}
                    </span>

                    {grp.id !== "ungrouped" && !isDraggingCards && (
                      <span
                        className="fh-rail-ops"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          className="mini"
                          title="重命名分组"
                          onClick={() => {
                            setConfirmDeleteId(null);
                            setEditingGroupId(grp.id);
                            setEditGroupName(grp.name);
                          }}
                        >
                          <Pencil className="ic xs" />
                        </button>
                        <button
                          type="button"
                          className={`mini ${isConfirmingDel ? "is-danger" : ""}`}
                          title={
                            isConfirmingDel
                              ? "再次点击确认删除（设备将移入未分组）"
                              : "删除分组"
                          }
                          onClick={() => {
                            if (!isConfirmingDel) {
                              setConfirmDeleteId(grp.id);
                              return;
                            }
                            setConfirmDeleteId(null);
                            if (isOn) onSelectFilter({ kind: "all" });
                            void onDeleteGroup(grp.id);
                          }}
                        >
                          <Trash2 className="ic xs" />
                        </button>
                      </span>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="fh-rail-foot">
        {addingGroup ? (
          <input
            className="fh-grp-in is-new"
            autoFocus
            placeholder="输入分组名，回车创建…"
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            onBlur={() => void commitNewGroup()}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setAddingGroup(false);
                setNewGroupName("");
              } else if (e.key === "Enter") {
                e.preventDefault();
                void commitNewGroup();
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="fh-add-grp"
            onClick={() => setAddingGroup(true)}
          >
            <Plus className="ic xs" />
            <span>新建分组</span>
          </button>
        )}
      </div>
    </aside>
  );
}
