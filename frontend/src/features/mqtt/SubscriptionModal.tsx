import { useEffect, useState } from "react";
import { AlertCircle, Radio, X } from "lucide-react";
import { api, extractErrorMessage } from "../../core/ipc";
import { ModalDialog } from "../../core/ModalDialog";
import type {
  MqttDirection,
  MqttSubscriptionRecord,
  MqttSubUpsertResult,
} from "../../core/types";
import {
  buildTopicPrefixSuggestions,
  SUB_COLOR_PALETTE,
  validateMqttTopicFilter,
} from "./mqttHelpers";

interface SubscriptionModalProps {
  open: boolean;
  deviceId: string;
  deviceName: string;
  editing: MqttSubscriptionRecord | null;
  defaultDirection?: MqttDirection;
  prefillTopic?: string | null;
  existingCount: number;
  onClose: () => void;
  onSaved: (res: MqttSubUpsertResult) => void;
  onToast: (title: string, desc?: string, tone?: "info" | "ok" | "warn") => void;
}

export function SubscriptionModal({
  open,
  deviceId,
  deviceName,
  editing,
  defaultDirection = "up",
  prefillTopic,
  existingCount,
  onClose,
  onSaved,
  onToast,
}: SubscriptionModalProps) {
  const [topicFilter, setTopicFilter] = useState("");
  const [alias, setAlias] = useState("");
  const [direction, setDirection] = useState<MqttDirection>(defaultDirection);
  const [qos, setQos] = useState(0);
  const [color, setColor] = useState<string>(SUB_COLOR_PALETTE[0]);
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    if (editing) {
      setTopicFilter(editing.topicFilter);
      setAlias(editing.alias);
      setDirection(editing.direction === "down" ? "down" : "up");
      setQos(editing.qos);
      setColor(editing.color || SUB_COLOR_PALETTE[0]);
      setEnabled(editing.enabled);
    } else {
      const raw = (prefillTopic || "").trim();
      const suggestions = raw ? buildTopicPrefixSuggestions(raw) : [];
      const best = suggestions.find((s) => s.recommended)?.filter || raw;
      setTopicFilter(best);
      setAlias("");
      setDirection(defaultDirection);
      setQos(0);
      setColor(
        defaultDirection === "down"
          ? SUB_COLOR_PALETTE[0]
          : SUB_COLOR_PALETTE[1 + (existingCount % (SUB_COLOR_PALETTE.length - 1))],
      );
      setEnabled(true);
    }
  }, [open, editing, defaultDirection, prefillTopic, existingCount]);

  const suggestions = buildTopicPrefixSuggestions(prefillTopic || topicFilter);
  const liveValidation = topicFilter.trim() ? validateMqttTopicFilter(topicFilter) : null;

  const handleSubmit = async () => {
    const cleanTopic = topicFilter.trim();
    const validationErr = validateMqttTopicFilter(cleanTopic);
    if (validationErr) {
      setErrorMsg(validationErr);
      return;
    }
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await api.mqttUpsertSubscription({
        id: editing?.id ?? null,
        deviceId,
        alias: alias.trim(),
        topicFilter: cleanTopic,
        direction,
        qos,
        color,
        enabled,
      });
      onSaved(res);
      onClose();
      onToast(
        editing ? "订阅话题已更新" : "已添加订阅话题",
        `${res.subscription.alias || res.subscription.topicFilter}`,
        "ok",
      );
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      canDismiss={!saving}
      style={{ width: 520, maxWidth: "92vw" }}
      ariaLabel={editing ? "编辑订阅话题" : "添加订阅话题"}
    >
      <div className="modal-h">
        <h3>
          <Radio className="ic sm" />
          <span>{editing ? "编辑订阅话题" : `为「${deviceName}」添加订阅`}</span>
        </h3>
        <button type="button" className="icon-btn sm" onClick={onClose}>
          <X className="ic sm" />
        </button>
      </div>

      <div className="modal-b">
        <div className="field">
          <span>归属分栏</span>
          <div className="seg mq-bm-seg">
            <button
              type="button"
              className={direction === "down" ? "is-on" : ""}
              onClick={() => setDirection("down")}
            >
              通道 A（左栏）
            </button>
            <button
              type="button"
              className={direction === "up" ? "is-on" : ""}
              onClick={() => setDirection("up")}
            >
              通道 B（右栏）
            </button>
          </div>
        </div>

        <label className="field">
          <span>
            Topic 过滤器 <em>（支持 + 单级 / # 多级通配符）</em>
          </span>
          <input
            autoFocus
            className="mono"
            value={topicFilter}
            onChange={(e) => {
              setTopicFilter(e.target.value);
              setErrorMsg(null);
            }}
            placeholder={
              direction === "down"
                ? "/robot/model/sn/cmd/#"
                : "/robot/model/sn/state/#"
            }
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleSubmit();
            }}
          />
        </label>

        {suggestions.length > 0 && (
          <div className="mq-prefix-bar">
            <span className="muted small">快捷通配</span>
            <div className="mq-prefix-chips">
              {suggestions.map((sg) => (
                <button
                  key={sg.filter}
                  type="button"
                  className={`mq-prefix-chip ${topicFilter.trim() === sg.filter ? "is-on" : ""}`}
                  onClick={() => {
                    setTopicFilter(sg.filter);
                    setErrorMsg(null);
                  }}
                  title={sg.filter}
                >
                  {sg.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="form-grid mq-sub-row">
          <label className="field">
            <span>
              别名 <em>（可选）</em>
            </span>
            <input
              value={alias}
              onChange={(e) => setAlias(e.target.value)}
              placeholder={direction === "down" ? "如：指令" : "如：状态"}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleSubmit();
              }}
            />
          </label>

          <div className="field">
            <span>QoS</span>
            <div className="seg mq-bm-seg">
              {[0, 1, 2].map((q) => (
                <button
                  key={q}
                  type="button"
                  className={qos === q ? "is-on" : ""}
                  onClick={() => setQos(q)}
                >
                  QoS {q}
                </button>
              ))}
            </div>
          </div>
        </div>

        <label className="route-check">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          <span>启用此订阅</span>
        </label>

        {(errorMsg || liveValidation) && (
          <div className="mq-bm-feedback is-err">
            <AlertCircle className="ic xs" />
            <span>{errorMsg || liveValidation}</span>
          </div>
        )}
      </div>

      <div className="modal-f">
        <span className="muted small">按设备独立保存</span>
        <span className="grow" />
        <button type="button" className="btn ghost" onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={saving || !topicFilter.trim() || Boolean(liveValidation)}
          onClick={() => void handleSubmit()}
        >
          {saving ? "保存中…" : editing ? "保存修改" : "添加订阅"}
        </button>
      </div>
    </ModalDialog>
  );
}
