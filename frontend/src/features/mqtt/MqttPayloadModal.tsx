import { useEffect, useMemo, useState } from "react";
import { Braces, Copy, Loader2, X } from "lucide-react";
import { ModalDialog } from "../../core/ModalDialog";
import { api } from "../../core/ipc";
import { formatBytes } from "../../core/runtimeHelpers";
import type { MqttMessageRecord } from "../../core/types";
import { formatMqttDateTime, tryPrettyJson } from "./mqttHelpers";

interface MqttPayloadModalProps {
  deviceId: string;
  msg: MqttMessageRecord | null;
  onClose: () => void;
  onCopy: (text: string, label: string) => void;
}

const MAX_MODAL_PRETTY_BYTES = 256 * 1024;

export function MqttPayloadModal({ deviceId, msg, onClose, onCopy }: MqttPayloadModalProps) {
  const [loading, setLoading] = useState(false);
  const [rawPayload, setRawPayload] = useState<string | null>(null);
  const [missingNotice, setMissingNotice] = useState<string | null>(null);
  const [pretty, setPretty] = useState(false);

  useEffect(() => {
    if (!msg || !deviceId) {
      setRawPayload(null);
      setMissingNotice(null);
      setLoading(false);
      setPretty(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setRawPayload(null);
    setMissingNotice(null);
    setPretty(false);

    void api
      .mqttGetMessagePayload(deviceId, msg.seq)
      .then((full) => {
        if (cancelled) return;
        if (full !== null && full !== undefined) {
          setRawPayload(full);
        } else {
          setRawPayload(msg.payload);
          setMissingNotice("该消息已超出 Rust 环形缓冲被自动淘汰，当前显示列表摘要。");
        }
      })
      .catch(() => {
        if (cancelled) return;
        setRawPayload(msg.payload);
        setMissingNotice("读取完整原文失败，当前显示列表摘要。");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [deviceId, msg]);

  const canPretty = Boolean(
    rawPayload && !msg?.isBinary && rawPayload.length <= MAX_MODAL_PRETTY_BYTES,
  );

  const displayText = useMemo(() => {
    if (!rawPayload) return "";
    if (pretty && canPretty) {
      return tryPrettyJson(rawPayload).formatted;
    }
    return rawPayload;
  }, [rawPayload, pretty, canPretty]);

  return (
    <ModalDialog open={Boolean(msg)} onClose={onClose} className="mq-payload-modal">
      <div className="modal-h">
        <div className="mq-pm-head">
          <b className="mono">{msg?.subtopic || "完整报文"}</b>
          {msg && (
            <span className="mq-pm-meta mono">
              {formatBytes(msg.sizeBytes)} · {formatMqttDateTime(msg.timestampMs)}
            </span>
          )}
        </div>
        <button type="button" className="mini" onClick={onClose} title="关闭 (Esc)">
          <X className="ic sm" />
        </button>
      </div>

      <div className="modal-b mq-pm-body">
        {msg && <div className="mq-pm-topic mono">{msg.topic}</div>}
        {missingNotice && <div className="mq-pm-warn">{missingNotice}</div>}

        <div className="mq-pm-toolbar">
          <button
            type="button"
            className={`mq-hbtn ${pretty ? "is-on" : ""}`}
            disabled={!canPretty || loading}
            title={
              canPretty
                ? "切换格式化 JSON（超过 256KB 默认保持紧凑原文以防卡顿）"
                : "原文超过 256KB 或非文本，保持紧凑展示以保证流畅"
            }
            onClick={() => setPretty((v) => !v)}
          >
            <Braces className="ic xs" />
            <span>{pretty ? "已格式化" : "格式化 JSON"}</span>
          </button>

          <button
            type="button"
            className="mq-hbtn"
            disabled={loading || !rawPayload}
            onClick={() => rawPayload && onCopy(displayText, "完整 Payload")}
          >
            <Copy className="ic xs" />
            <span>复制完整原文</span>
          </button>
        </div>

        {loading ? (
          <div className="mq-pm-loading">
            <Loader2 className="ic sm spin" />
            <span>正在从 Rust 缓冲读取完整原文…</span>
          </div>
        ) : (
          <textarea
            className="mq-pm-text mono"
            readOnly
            spellCheck={false}
            value={displayText}
          />
        )}
      </div>
    </ModalDialog>
  );
}
