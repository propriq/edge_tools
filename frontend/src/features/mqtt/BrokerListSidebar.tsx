import { Copy, Plus, Star, Trash2 } from "lucide-react";
import type { MqttBrokerRecord } from "../../core/types";
import { resolveDefaultBroker } from "./mqttHelpers";

interface BrokerListSidebarProps {
  brokers: MqttBrokerRecord[];
  selectedId: string | null;
  confirmDeleteId: string | null;
  onSelect: (b: MqttBrokerRecord) => void;
  onCreateNew: () => void;
  onSetDefault: (b: MqttBrokerRecord) => void;
  onClone: (b: MqttBrokerRecord) => void;
  onAskDelete: (id: string) => void;
  onConfirmDelete: (b: MqttBrokerRecord) => void;
}

export function BrokerListSidebar({
  brokers,
  selectedId,
  confirmDeleteId,
  onSelect,
  onCreateNew,
  onSetDefault,
  onClone,
  onAskDelete,
  onConfirmDelete,
}: BrokerListSidebarProps) {
  const defaultBrokerId = resolveDefaultBroker(brokers)?.id || "";

  return (
    <aside className="mq-bm-list">
      <div className="mq-bm-list-h">
        <span>已保存 ({brokers.length})</span>
        <button type="button" className="btn xs soft" onClick={onCreateNew}>
          <Plus className="ic xs" /> 新建
        </button>
      </div>
      <div className="mq-bm-items">
        {brokers.map((b) => {
          const tr = (b.transport || (b.useTls ? "tls" : "tcp")).toUpperCase();
          const isDef = b.id === defaultBrokerId;
          return (
            <div
              key={b.id}
              className={`mq-bm-item ${selectedId === b.id ? "is-on" : ""}`}
              onClick={() => onSelect(b)}
            >
              <div className="mq-bm-item-main">
                <div className="mq-bm-item-top">
                  <b>{b.name}</b>
                  {isDef && <span className="mq-bm-badge is-default">默认</span>}
                  <span className="mq-bm-badge">{tr}</span>
                  {b.protocolVersion === "5.0" && (
                    <span className="mq-bm-badge is-v5">v5</span>
                  )}
                  {b.viaDeviceSsh && <span className="mq-ssh-tag">SSH</span>}
                </div>
                <code className="mono">
                  {b.host}:{b.port}
                </code>
              </div>
              <div className="mq-bm-item-ops" onClick={(e) => e.stopPropagation()}>
                {confirmDeleteId === b.id ? (
                  <button
                    type="button"
                    className="mq-del-confirm"
                    onClick={() => onConfirmDelete(b)}
                  >
                    确认删
                  </button>
                ) : (
                  <>
                    {!isDef && (
                      <button
                        type="button"
                        className="mini"
                        title="设为默认 Broker（新设备优先使用）"
                        onClick={() => onSetDefault(b)}
                      >
                        <Star className="ic xs" />
                      </button>
                    )}
                    <button
                      type="button"
                      className="mini"
                      title="复制此 Broker"
                      onClick={() => onClone(b)}
                    >
                      <Copy className="ic xs" />
                    </button>
                    <button
                      type="button"
                      className="mini"
                      title="删除此 Broker"
                      onClick={() => onAskDelete(b.id)}
                    >
                      <Trash2 className="ic xs" />
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
