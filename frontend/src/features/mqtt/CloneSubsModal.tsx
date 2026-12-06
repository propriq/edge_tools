import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Copy, Loader2, X } from "lucide-react";
import { api, extractErrorMessage } from "../../core/ipc";
import { ModalDialog } from "../../core/ModalDialog";
import type {
  DeviceRecord,
  MqttSubscriptionRecord,
  MqttSubUpsertResult,
} from "../../core/types";
import { getLaneShortCode } from "./mqttHelpers";

interface CloneSubsModalProps {
  open: boolean;
  targetDevice: DeviceRecord | null;
  devices: DeviceRecord[];
  onClose: () => void;
  onImported: (results: MqttSubUpsertResult[]) => void;
  onToast: (title: string, desc?: string, tone?: "info" | "ok" | "warn") => void;
}

export function CloneSubsModal({
  open,
  targetDevice,
  devices,
  onClose,
  onImported,
  onToast,
}: CloneSubsModalProps) {
  const candidates = useMemo(
    () => devices.filter((d) => d.id !== targetDevice?.id),
    [devices, targetDevice?.id],
  );
  const [sourceDeviceId, setSourceDeviceId] = useState("");
  const [sourceSubs, setSourceSubs] = useState<MqttSubscriptionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [findText, setFindText] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setFindText("");
    setReplaceText("");
    const first = candidates[0]?.id || "";
    setSourceDeviceId(first);
  }, [open, candidates]);

  useEffect(() => {
    if (!open || !sourceDeviceId) {
      setSourceSubs([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void api
      .mqttDeviceState(sourceDeviceId)
      .then((st) => {
        if (!cancelled) setSourceSubs(st.subscriptions);
      })
      .catch(() => {
        if (!cancelled) setSourceSubs([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, sourceDeviceId]);

  const previewRows = useMemo(() => {
    const f = findText.trim();
    const r = replaceText.trim();
    return sourceSubs.map((sub) => ({
      sub,
      nextTopic: f ? sub.topicFilter.split(f).join(r) : sub.topicFilter,
    }));
  }, [sourceSubs, findText, replaceText]);

  const handleImport = async () => {
    if (!targetDevice || previewRows.length === 0) return;
    setImporting(true);
    try {
      const results: MqttSubUpsertResult[] = [];
      for (const row of previewRows) {
        const res = await api.mqttUpsertSubscription({
          deviceId: targetDevice.id,
          alias: row.sub.alias,
          topicFilter: row.nextTopic,
          direction: row.sub.direction,
          qos: row.sub.qos,
          color: row.sub.color,
          enabled: row.sub.enabled,
        });
        results.push(res);
      }
      onImported(results);
      onClose();
      onToast("已复制订阅模板", `共导入 ${results.length} 条话题到「${targetDevice.name}」`, "ok");
    } catch (e) {
      onToast("导入订阅失败", extractErrorMessage(e), "warn");
    } finally {
      setImporting(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      canDismiss={!importing}
      style={{ width: 540, maxWidth: "92vw" }}
      ariaLabel="从其他设备复制订阅"
    >
      <div className="modal-h">
        <h3>
          <Copy className="ic sm" />
          <span>从其他设备复制订阅到「{targetDevice?.name || ""}」</span>
        </h3>
        <button type="button" className="icon-btn sm" onClick={onClose}>
          <X className="ic sm" />
        </button>
      </div>

      <div className="modal-b">
        <div className="field">
          <span>选择来源设备</span>
          <div className="mq-clone-devs">
            {candidates.length === 0 ? (
              <div className="muted small">暂无其他设备</div>
            ) : (
              candidates.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  className={`mq-prefix-chip ${sourceDeviceId === d.id ? "is-on" : ""}`}
                  onClick={() => setSourceDeviceId(d.id)}
                >
                  {d.name}
                </button>
              ))
            )}
          </div>
        </div>

        <div className="form-grid">
          <label className="field">
            <span>
              查找片段 <em>（如旧设备 SN）</em>
            </span>
            <input
              className="mono"
              value={findText}
              onChange={(e) => setFindText(e.target.value)}
              placeholder="例如：SN0001"
            />
          </label>
          <label className="field">
            <span>
              替换为 <em>（如当前设备 SN）</em>
            </span>
            <input
              className="mono"
              value={replaceText}
              onChange={(e) => setReplaceText(e.target.value)}
              placeholder="例如：SN0002"
            />
          </label>
        </div>

        <div className="field">
          <span>预览将导入的 Topic ({previewRows.length})</span>
          <div className="mq-clone-preview">
            {loading ? (
              <div className="mq-clone-empty">
                <Loader2 className="ic xs spin" /> 读取中…
              </div>
            ) : previewRows.length === 0 ? (
              <div className="mq-clone-empty">该设备暂未配置任何订阅话题</div>
            ) : (
              previewRows.map((row) => (
                <div key={row.sub.id} className="mq-clone-row">
                  <span className={`mq-lane-pill is-${row.sub.direction}`}>
                    {getLaneShortCode(row.sub.direction)}
                  </span>
                  <div className="mq-clone-topics mono">
                    <span className="mq-clone-next">{row.nextTopic}</span>
                    {row.nextTopic !== row.sub.topicFilter && (
                      <span className="mq-clone-diff">
                        <span>{row.sub.topicFilter}</span>
                        <ArrowRight className="ic xs" />
                        <span>{row.nextTopic}</span>
                      </span>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      <div className="modal-f">
        <span className="grow" />
        <button type="button" className="btn ghost" onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={importing || previewRows.length === 0}
          onClick={() => void handleImport()}
        >
          {importing ? "导入中…" : `导入 ${previewRows.length} 条订阅`}
        </button>
      </div>
    </ModalDialog>
  );
}
