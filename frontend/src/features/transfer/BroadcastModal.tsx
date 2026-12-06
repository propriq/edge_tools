import { Check, Send, X } from "lucide-react";
import { ModalDialog } from "../../core/ModalDialog";
import type { DeviceGroup, DeviceRecord } from "../../core/types";
import type { BroadcastModalState } from "./fileStudioHelpers";

export interface BroadcastModalProps {
  modal: BroadcastModalState;
  groups: DeviceGroup[];
  devices: DeviceRecord[];
  onChange: (next: BroadcastModalState) => void;
  onClose: () => void;
  onSubmit: () => Promise<void>;
}

/**
 * Parallel Fleet File Broadcast Modal (files only — never runs remote commands).
 */
export function BroadcastModal({
  modal,
  groups,
  devices,
  onChange,
  onClose,
  onSubmit,
}: BroadcastModalProps) {
  return (
    <ModalDialog open onClose={onClose} ariaLabel="批量并行分发文件">
        <div className="modal-h">
          <h3>
            <Send className="ic sm" /> 批量并行分发文件（{modal.paths.length} 项）
          </h3>
          <button className="icon-btn sm" onClick={onClose}>
            <X className="ic sm" />
          </button>
        </div>
        <div className="modal-b">
          <label className="field">
            <span>目标设备保存目录（纯文件传输，不自动执行任何脚本）</span>
            <input
              value={modal.dstDir}
              onChange={(e) => onChange({ ...modal, dstDir: e.target.value })}
            />
          </label>

          <div className="bc-groups">
            {groups.map((grp) => {
              const members = devices.filter(
                (d) => d.groupId === grp.id && d.kind !== "local",
              );
              if (members.length === 0) return null;
              return (
                <div key={grp.id} className="bc-grp">
                  <div className="bc-grp-h">
                    <b>{grp.name}</b>
                    <span className="muted small">({members.length} 台)</span>
                  </div>
                  <div className="bc-devs">
                    {members.map((dev) => {
                      const on = modal.targetIds.has(dev.id);
                      return (
                        <button
                          key={dev.id}
                          type="button"
                          className={`bc-dev ${on ? "on" : ""}`}
                          onClick={() => {
                            const next = new Set(modal.targetIds);
                            if (next.has(dev.id)) next.delete(dev.id);
                            else next.add(dev.id);
                            onChange({ ...modal, targetIds: next });
                          }}
                        >
                          <span className={`cb ${on ? "on" : ""}`}>
                            {on && <Check className="ic xs" />}
                          </span>
                          <span>{dev.name}</span>
                          <em>{dev.host}</em>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        <div className="modal-f">
          <span className="small muted">已选 {modal.targetIds.size} 台目标设备</span>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button
            className="btn primary"
            disabled={modal.targetIds.size === 0}
            onClick={() => void onSubmit()}
          >
            开始并行分发
          </button>
        </div>
    </ModalDialog>
  );
}
