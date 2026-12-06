import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Braces, Clock, Send, X } from "lucide-react";
import type { MqttSubscriptionRecord } from "../../core/types";
import {
  formatMqttTime,
  getLaneShortCode,
  prefixFromSubscriptionFilter,
  tryPrettyJson,
  type MqttPublishHistoryItem,
} from "./mqttHelpers";

const DEFAULT_EDITOR_HEIGHT = 168;
const MIN_EDITOR_HEIGHT = 84;

interface MqttPeekPublishProps {
  open: boolean;
  connected: boolean;
  publishing: boolean;
  topic: string;
  payload: string;
  qos: number;
  retain: boolean;
  editorHeight: number;
  subscriptions: MqttSubscriptionRecord[];
  history: MqttPublishHistoryItem[];
  onChangeTopic: (v: string) => void;
  onChangePayload: (v: string) => void;
  onChangeQos: (v: number) => void;
  onChangeRetain: (v: boolean) => void;
  onChangeEditorHeight: (h: number) => void;
  onPublish: () => void;
  onClose: () => void;
  onToast: (title: string, desc?: string, tone?: "info" | "ok" | "warn") => void;
}

export function MqttPeekPublish({
  open,
  connected,
  publishing,
  topic,
  payload,
  qos,
  retain,
  editorHeight,
  subscriptions,
  history,
  onChangeTopic,
  onChangePayload,
  onChangeQos,
  onChangeRetain,
  onChangeEditorHeight,
  onPublish,
  onClose,
  onToast,
}: MqttPeekPublishProps) {
  const [showHistory, setShowHistory] = useState(false);
  const [resizing, setResizing] = useState(false);
  const peekRef = useRef<HTMLElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
    };
  }, []);

  const getMaxEditorHeight = useCallback(() => {
    const peek = peekRef.current;
    const host = peek?.parentElement;
    const ta = taRef.current;
    if (!peek || !host || !ta) return 640;
    const chromeHeight = Math.max(0, peek.offsetHeight - ta.offsetHeight);
    return Math.max(200, host.clientHeight - chromeHeight - 28);
  }, []);

  const startResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      cleanupDragRef.current?.();
      const startY = e.clientY;
      const startH = taRef.current?.offsetHeight || Math.max(MIN_EDITOR_HEIGHT, editorHeight);
      const maxH = getMaxEditorHeight();
      setResizing(true);
      document.body.classList.add("resizing", "row");

      const onMove = (ev: MouseEvent) => {
        const delta = startY - ev.clientY;
        const next = Math.round(Math.max(MIN_EDITOR_HEIGHT, Math.min(maxH, startH + delta)));
        onChangeEditorHeight(next);
      };
      const cleanup = () => {
        setResizing(false);
        document.body.classList.remove("resizing", "row");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", cleanup);
        cleanupDragRef.current = null;
      };
      cleanupDragRef.current = cleanup;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", cleanup);
    },
    [editorHeight, getMaxEditorHeight, onChangeEditorHeight],
  );

  const handleToggleExpand = useCallback(() => {
    const cur = taRef.current?.offsetHeight || editorHeight;
    if (cur >= 260) {
      onChangeEditorHeight(DEFAULT_EDITOR_HEIGHT);
      return;
    }
    const maxH = getMaxEditorHeight();
    const expanded = Math.round(Math.max(300, Math.min(maxH, maxH * 0.72)));
    onChangeEditorHeight(expanded);
  }, [editorHeight, getMaxEditorHeight, onChangeEditorHeight]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const jsonStatus = useMemo(() => {
    const trimmed = payload.trim();
    if (!trimmed) return { kind: "empty" as const, label: "" };
    if (trimmed[0] !== "{" && trimmed[0] !== "[") {
      return { kind: "text" as const, label: "纯文本" };
    }
    try {
      JSON.parse(trimmed);
      return { kind: "ok" as const, label: "JSON 有效" };
    } catch {
      return { kind: "err" as const, label: "JSON 语法错误" };
    }
  }, [payload]);

  const prefixes = useMemo(
    () =>
      subscriptions
        .map((s) => ({
          id: s.id,
          label: s.alias || prefixFromSubscriptionFilter(s.topicFilter),
          prefix: prefixFromSubscriptionFilter(s.topicFilter),
          direction: s.direction,
        }))
        .filter((x) => x.prefix.length > 0),
    [subscriptions],
  );

  if (!open) return null;

  const safeHeight = Math.max(MIN_EDITOR_HEIGHT, Math.round(editorHeight || DEFAULT_EDITOR_HEIGHT));

  return (
    <section
      ref={peekRef}
      className={`mq-peek ${resizing ? "is-resizing" : ""}`}
      onClick={(e) => e.stopPropagation()}
      aria-label="发布 MQTT 消息"
    >
      <div
        className="mq-peek-resize"
        role="separator"
        aria-orientation="horizontal"
        aria-label="上下拖拽调整发布输入框高度"
        title="上下拖拽调整高度，双击展开/还原"
        onMouseDown={startResize}
        onDoubleClick={handleToggleExpand}
      >
        <span className="mq-peek-grip" />
      </div>

      <div className="mq-peek-head">
        <span className="mq-peek-title">发布消息</span>

        {prefixes.length > 0 && (
          <div className="mq-peek-prefixes">
            {prefixes.slice(0, 3).map((p) => (
              <button
                key={p.id}
                type="button"
                className="mq-peek-chip"
                title={`填入前缀：${p.prefix}`}
                onClick={() => onChangeTopic(p.prefix)}
              >
                [{getLaneShortCode(p.direction)}] {p.label}
              </button>
            ))}
          </div>
        )}

        <div className="mq-peek-head-ops">
          {history.length > 0 && (
            <button
              type="button"
              className={`mq-hbtn ${showHistory ? "is-on" : ""}`}
              onClick={() => setShowHistory((v) => !v)}
              title="最近发布记录"
            >
              <Clock className="ic xs" />
              <span>最近 ({history.length})</span>
            </button>
          )}

          <div className="mq-qos-seg" role="group" aria-label="QoS">
            {[0, 1, 2].map((q) => (
              <button
                key={q}
                type="button"
                className={qos === q ? "is-on" : ""}
                onClick={() => onChangeQos(q)}
              >
                Q{q}
              </button>
            ))}
          </div>

          <label className="mq-peek-retain">
            <input
              type="checkbox"
              checked={retain}
              onChange={(e) => onChangeRetain(e.target.checked)}
            />
            <span>Retain</span>
          </label>

          <button
            type="button"
            className="mq-hbtn"
            onClick={() => {
              const res = tryPrettyJson(payload);
              if (res.valid) onChangePayload(res.formatted);
              else onToast("不是合法 JSON", undefined, "warn");
            }}
            title="格式化 JSON"
          >
            <Braces className="ic xs" />
            <span>格式化</span>
          </button>

          <button
            type="button"
            className="btn xs primary"
            disabled={publishing || !connected}
            onClick={onPublish}
            title={connected ? "发布消息 (⌘Enter)" : "请先连接 Broker"}
          >
            <Send className="ic xs" />
            <span>{publishing ? "发布中…" : "发布 ⌘↵"}</span>
          </button>

          <button
            type="button"
            className="mini"
            onClick={onClose}
            title="收起 (Esc)"
          >
            <X className="ic xs" />
          </button>
        </div>
      </div>

      {showHistory && history.length > 0 && (
        <div className="mq-peek-hist">
          {history.map((h, i) => (
            <button
              key={`${h.sentAtMs}-${i}`}
              type="button"
              className="mq-peek-hrow"
              onClick={() => {
                onChangeTopic(h.topic);
                onChangePayload(h.payload);
                onChangeQos(h.qos);
                onChangeRetain(h.retain);
                setShowHistory(false);
              }}
            >
              <span className="mono mq-peek-htime">{formatMqttTime(h.sentAtMs)}</span>
              <span className="mono mq-peek-htopic">{h.topic}</span>
              <span className="mono mq-peek-hbody">{h.payload.replace(/\s+/g, " ").slice(0, 80)}</span>
            </button>
          ))}
        </div>
      )}

      <div className="mq-peek-body">
        <div className="mq-peek-topic-row">
          <input
            className="mq-peek-topic mono"
            value={topic}
            onChange={(e) => onChangeTopic(e.target.value)}
            placeholder="发布目标 Topic，例如 /robot/model/sn/cmd"
          />
          {jsonStatus.label && (
            <span className={`mq-json-badge is-${jsonStatus.kind}`}>{jsonStatus.label}</span>
          )}
        </div>

        <textarea
          ref={taRef}
          className="mq-peek-ta mono"
          style={{ height: `${safeHeight}px` }}
          value={payload}
          onChange={(e) => onChangePayload(e.target.value)}
          placeholder='{"reqId": "r-1001", "cmd": "ping"}'
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              if (connected && !publishing) onPublish();
            }
          }}
        />
      </div>
    </section>
  );
}
