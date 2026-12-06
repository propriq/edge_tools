import { useState } from "react";
import { Copy, Plus, Radio, Server } from "lucide-react";
import type { MqttDirection } from "../../core/types";
import { getLaneLabel } from "./mqttHelpers";

interface MqttPaneEmptyStateProps {
  paneKind: "down" | "up" | "merged";
  title: string;
  hasBroker: boolean;
  hasSubscriptions: boolean;
  connected: boolean;
  searchQuery: string;
  canCloneFromOtherDevice?: boolean;
  onOpenBrokerModal?: () => void;
  onOpenCloneModal?: () => void;
  onQuickAddTopic?: (direction: MqttDirection, topicFilter: string) => void;
}

export function MqttPaneEmptyState({
  paneKind,
  title,
  hasBroker,
  hasSubscriptions,
  connected,
  searchQuery,
  canCloneFromOtherDevice,
  onOpenBrokerModal,
  onOpenCloneModal,
  onQuickAddTopic,
}: MqttPaneEmptyStateProps) {
  const [quickTopic, setQuickTopic] = useState("");

  if (!hasBroker) {
    return (
      <div className="mq-empty">
        <Server className="mq-empty-ic" />
        <h4>尚未配置 MQTT Broker</h4>
        <p>先添加一个 Broker 连接（支持 TCP / TLS / WS / WSS 与 MQTT 3.1.1 / 5.0），即可开始订阅监听。</p>
        {onOpenBrokerModal && (
          <button type="button" className="btn sm primary" onClick={onOpenBrokerModal}>
            <Plus className="ic xs" /> 新建 MQTT Broker
          </button>
        )}
      </div>
    );
  }

  if (!hasSubscriptions) {
    return (
      <div className="mq-empty">
        <Radio className="mq-empty-ic" />
        <h4>
          {paneKind === "merged"
            ? "尚未添加订阅 Topic"
            : `${getLaneLabel(paneKind)}尚未添加订阅`}
        </h4>
        <p>
          {paneKind === "merged"
            ? "在左侧「通道 A / 通道 B」点击 + 添加需要监听的 Topic，或在主窗口日志划选一键导入。"
            : "直接粘贴需要在此栏监听的 Topic 过滤器（支持 + / # 通配符），回车即可生效。"}
        </p>
        {onQuickAddTopic && paneKind !== "merged" && (
          <form
            className="mq-quick-add"
            onSubmit={(e) => {
              e.preventDefault();
              const clean = quickTopic.trim();
              if (!clean) return;
              onQuickAddTopic(paneKind, clean);
              setQuickTopic("");
            }}
          >
            <input
              className="mono"
              value={quickTopic}
              onChange={(e) => setQuickTopic(e.target.value)}
              placeholder={
                paneKind === "down"
                  ? "/robot/model/sn/cmd/#"
                  : "/robot/model/sn/state/#"
              }
            />
            <button type="submit" className="btn xs primary" disabled={!quickTopic.trim()}>
              <Plus className="ic xs" /> 添加
            </button>
          </form>
        )}
        {canCloneFromOtherDevice && onOpenCloneModal && (
          <button type="button" className="btn xs ghost" onClick={onOpenCloneModal}>
            <Copy className="ic xs" /> 从其他设备复制订阅模板
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="mq-empty">
      <Radio className="mq-empty-ic" />
      <h4>
        {searchQuery.trim()
          ? "没有匹配当前关键词的消息"
          : connected
            ? `等待 ${title} 新消息…`
            : "尚未连接到 Broker"}
      </h4>
      <p>
        {searchQuery.trim()
          ? "清空搜索词或切换为「上下文高亮」可查看全部消息。"
          : connected
            ? "订阅已就绪，收到 Broker 推送后将实时滚入。"
            : "点击顶部「连接」开始监听。"}
      </p>
    </div>
  );
}
