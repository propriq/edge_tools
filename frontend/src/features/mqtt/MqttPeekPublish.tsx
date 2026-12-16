import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Braces,
  ChevronDown,
  Clock,
  Code2,
  Minimize2,
  Play,
  RotateCw,
  Send,
  X,
} from "lucide-react";
import { Popover } from "../../core/Popover";
import { formatBytes } from "../../core/runtimeHelpers";
import type {
  MqttPeriodicStartInput,
  MqttPeriodicTaskSnapshot,
  MqttSubscriptionRecord,
} from "../../core/types";
import { MqttPeriodicTasksPanel } from "./MqttPeriodicTasksPanel";
import {
  MQTT_PERIODIC_PRESETS_MS,
  MQTT_TEMPLATE_VARS,
  analyzePublishPayload,
  formatMqttTime,
  formatPeriodicInterval,
  formatPublishJson,
  getLaneShortCode,
  prefixFromSubscriptionFilter,
  type MqttPublishHistoryItem,
} from "./mqttHelpers";

const DEFAULT_EDITOR_HEIGHT = 168;
const MIN_EDITOR_HEIGHT = 84;
const LOOPS_HEIGHT_OFFSET = 76;
const MIN_LOOP_INTERVAL_MS = 50;
const MAX_LOOP_INTERVAL_MS = 3_600_000;

export type MqttPublishTab = "compose" | "loops";

interface MqttPeekPublishProps {
  open: boolean;
  modalOpen?: boolean;
  activeTab: MqttPublishTab;
  connected: boolean;
  publishing: boolean;
  deviceId: string;
  topic: string;
  payload: string;
  qos: number;
  retain: boolean;
  editorHeight: number;
  subscriptions: MqttSubscriptionRecord[];
  history: MqttPublishHistoryItem[];
  periodicTasks: MqttPeriodicTaskSnapshot[];
  busyPeriodicIds?: Set<string>;
  onChangeTab: (tab: MqttPublishTab) => void;
  onChangeTopic: (v: string) => void;
  onChangePayload: (v: string) => void;
  onChangeQos: (v: number) => void;
  onChangeRetain: (v: boolean) => void;
  onChangeEditorHeight: (h: number) => void;
  onPublish: () => void;
  onStartPeriodic: (input: Omit<MqttPeriodicStartInput, "deviceId">) => Promise<boolean>;
  onTogglePeriodic: (taskId: string, running: boolean) => void;
  onDeletePeriodic: (taskId: string) => void;
  onStopAllPeriodic: () => void;
  onClose: () => void;
  onToast: (title: string, desc?: string, tone?: "info" | "ok" | "warn") => void;
}

export function MqttPeekPublish({
  open,
  modalOpen = false,
  activeTab,
  connected,
  publishing,
  deviceId,
  topic,
  payload,
  qos,
  retain,
  editorHeight,
  subscriptions,
  history,
  periodicTasks,
  busyPeriodicIds,
  onChangeTab,
  onChangeTopic,
  onChangePayload,
  onChangeQos,
  onChangeRetain,
  onChangeEditorHeight,
  onPublish,
  onStartPeriodic,
  onTogglePeriodic,
  onDeletePeriodic,
  onStopAllPeriodic,
  onClose,
  onToast,
}: MqttPeekPublishProps) {
  const [showHistory, setShowHistory] = useState(false);
  const [prefixMenuOpen, setPrefixMenuOpen] = useState(false);
  const [showVars, setShowVars] = useState(false);
  const [showLoopCreator, setShowLoopCreator] = useState(false);
  const [loopIntervalDraft, setLoopIntervalDraft] = useState("1000");
  const [loopMaxDraft, setLoopMaxDraft] = useState("");
  const [startingLoop, setStartingLoop] = useState(false);
  const [resizing, setResizing] = useState(false);

  const peekRef = useRef<HTMLElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const loopsBodyRef = useRef<HTMLDivElement>(null);
  const prefixBtnRef = useRef<HTMLButtonElement>(null);
  const deviceIdRef = useRef(deviceId);
  deviceIdRef.current = deviceId;
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
    };
  }, []);

  useEffect(() => {
    setPrefixMenuOpen(false);
    setShowHistory(false);
    if (!open) {
      cleanupDragRef.current?.();
    }
  }, [open]);

  useEffect(() => {
    cleanupDragRef.current?.();
  }, [activeTab, deviceId]);

  // Isolate transient loop-creator / helper strip drafts per device
  useEffect(() => {
    setPrefixMenuOpen(false);
    setShowHistory(false);
    setShowLoopCreator(false);
    setShowVars(false);
    setLoopIntervalDraft("1000");
    setLoopMaxDraft("");
  }, [deviceId]);

  const getMaxEditorHeight = useCallback(() => {
    const peek = peekRef.current;
    const host = peek?.parentElement;
    if (!peek || !host) return 640;
    if (activeTab === "compose") {
      const ta = taRef.current;
      if (!ta) return 640;
      const chromeHeight = Math.max(0, peek.offsetHeight - ta.offsetHeight);
      return Math.max(200, host.clientHeight - chromeHeight - 28);
    }
    const loopsBody = loopsBodyRef.current;
    if (!loopsBody) return 640;
    const chromeHeight = Math.max(0, peek.offsetHeight - loopsBody.offsetHeight);
    const maxBodyH = Math.max(
      MIN_EDITOR_HEIGHT + LOOPS_HEIGHT_OFFSET,
      host.clientHeight - chromeHeight - 28,
    );
    return Math.max(200, maxBodyH - LOOPS_HEIGHT_OFFSET);
  }, [activeTab]);

  const startResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      cleanupDragRef.current?.();
      const startY = e.clientY;
      const startH =
        activeTab === "compose"
          ? taRef.current?.offsetHeight || Math.max(MIN_EDITOR_HEIGHT, editorHeight)
          : loopsBodyRef.current
            ? Math.max(MIN_EDITOR_HEIGHT, loopsBodyRef.current.offsetHeight - LOOPS_HEIGHT_OFFSET)
            : Math.max(MIN_EDITOR_HEIGHT, editorHeight);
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
        window.removeEventListener("blur", cleanup);
        cleanupDragRef.current = null;
      };
      cleanupDragRef.current = cleanup;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", cleanup);
      window.addEventListener("blur", cleanup);
    },
    [activeTab, editorHeight, getMaxEditorHeight, onChangeEditorHeight],
  );

  const handleToggleExpand = useCallback(() => {
    const cur =
      activeTab === "compose"
        ? taRef.current?.offsetHeight || editorHeight
        : loopsBodyRef.current
          ? Math.max(MIN_EDITOR_HEIGHT, loopsBodyRef.current.offsetHeight - LOOPS_HEIGHT_OFFSET)
          : editorHeight;
    if (cur >= 260) {
      onChangeEditorHeight(DEFAULT_EDITOR_HEIGHT);
      return;
    }
    const maxH = getMaxEditorHeight();
    const expanded = Math.round(Math.max(300, Math.min(maxH, maxH * 0.72)));
    onChangeEditorHeight(expanded);
  }, [activeTab, editorHeight, getMaxEditorHeight, onChangeEditorHeight]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Yield to any higher overlay (modals, context menus, popovers) so Escape closes only one layer
      if (
        e.defaultPrevented ||
        modalOpen ||
        prefixMenuOpen ||
        document.querySelector('[role="dialog"], [role="menu"], .popover')
      ) {
        return;
      }
      e.stopPropagation();
      if (showHistory) {
        setShowHistory(false);
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, modalOpen, prefixMenuOpen, showHistory, onClose]);

  const payloadInfo = useMemo(() => analyzePublishPayload(payload), [payload]);
  const runningLoopCount = useMemo(
    () => periodicTasks.filter((t) => t.running).length,
    [periodicTasks],
  );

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

  const insertTemplateVar = (token: string) => {
    const ta = taRef.current;
    if (!ta) {
      onChangePayload(`${payload}${token}`);
      return;
    }
    const start = ta.selectionStart ?? payload.length;
    const end = ta.selectionEnd ?? start;
    const next = payload.slice(0, start) + token + payload.slice(end);
    onChangePayload(next);
    window.requestAnimationFrame(() => {
      ta.focus();
      const cursor = start + token.length;
      ta.setSelectionRange(cursor, cursor);
    });
  };

  const handleConfirmStartLoop = async () => {
    const cleanTopic = topic.trim();
    if (!cleanTopic) {
      onToast("请填写发布 Topic", undefined, "warn");
      return;
    }
    const parsedMs = Number(loopIntervalDraft.trim());
    if (
      !Number.isFinite(parsedMs) ||
      parsedMs < MIN_LOOP_INTERVAL_MS ||
      parsedMs > MAX_LOOP_INTERVAL_MS
    ) {
      onToast(
        "发送间隔无效",
        `请输入 ${MIN_LOOP_INTERVAL_MS}ms ~ ${MAX_LOOP_INTERVAL_MS}ms 之间的整数`,
        "warn",
      );
      return;
    }
    const maxRaw = loopMaxDraft.trim();
    let maxCount: number | null = null;
    if (maxRaw) {
      const n = Number(maxRaw);
      if (!Number.isInteger(n) || n <= 0) {
        onToast("次数上限无效", "留空表示无限循环，或输入正整数", "warn");
        return;
      }
      maxCount = n;
    }

    const targetDevId = deviceId;
    setStartingLoop(true);
    try {
      const ok = await onStartPeriodic({
        topic: cleanTopic,
        payload,
        qos,
        retain,
        intervalMs: Math.round(parsedMs),
        maxCount,
      });
      if (ok && deviceIdRef.current === targetDevId) {
        setShowLoopCreator(false);
        onChangeTab("loops");
      }
    } finally {
      setStartingLoop(false);
    }
  };

  if (!open) return null;

  const safeHeight = Math.max(MIN_EDITOR_HEIGHT, Math.round(editorHeight || DEFAULT_EDITOR_HEIGHT));
  const activePresetMs = Number(loopIntervalDraft.trim());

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
        aria-label="上下拖拽调整发布面板高度"
        title="上下拖拽调整高度，双击展开/还原"
        onMouseDown={startResize}
        onDoubleClick={handleToggleExpand}
      >
        <span className="mq-peek-grip" />
      </div>

      {/* Row 1: Calm 2-tab drawer header */}
      <div className="mq-peek-head">
        <div className="mq-peek-tabs" role="tablist" aria-label="发送模式">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "compose"}
            className={`mq-peek-tab ${activeTab === "compose" ? "is-on" : ""}`}
            onClick={() => onChangeTab("compose")}
          >
            <span>单次发送</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "loops"}
            className={`mq-peek-tab ${activeTab === "loops" ? "is-on" : ""}`}
            onClick={() => {
              setShowHistory(false);
              onChangeTab("loops");
            }}
          >
            <span>循环任务</span>
            {runningLoopCount > 0 ? (
              <span className="mq-peek-run-badge">
                <i className="mq-loop-dot is-run" aria-hidden="true" />
                {runningLoopCount}
              </span>
            ) : periodicTasks.length > 0 ? (
              <span className="mq-peek-cnt-badge">{periodicTasks.length}</span>
            ) : null}
          </button>
        </div>

        <div className="mq-peek-head-ops">
          {activeTab === "compose" && history.length > 0 && (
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
          <button type="button" className="mini" onClick={onClose} title="收起 (Esc)">
            <X className="ic xs" />
          </button>
        </div>
      </div>

      {activeTab === "compose" && showHistory && history.length > 0 && (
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
              <span className="mono mq-peek-hbody">
                {h.payload.replace(/\s+/g, " ").slice(0, 80)}
              </span>
            </button>
          ))}
        </div>
      )}

      {activeTab === "compose" ? (
        <div className="mq-peek-body">
          {/* Row 2: Prefix dropdown + Topic + QoS + Retain */}
          <div className="mq-peek-topic-row">
            {prefixes.length > 0 && (
              <>
                <button
                  ref={prefixBtnRef}
                  type="button"
                  className={`mq-peek-prefix-btn ${prefixMenuOpen ? "is-on" : ""}`}
                  onClick={() => setPrefixMenuOpen((v) => !v)}
                  title="从当前设备订阅快速填入 Topic 前缀"
                >
                  <span>前缀</span>
                  <ChevronDown className="ic xs" />
                </button>
                <Popover
                  open={prefixMenuOpen}
                  anchorRef={prefixBtnRef}
                  onClose={() => setPrefixMenuOpen(false)}
                  align="left"
                  width={296}
                >
                  <div className="mq-prefix-pop">
                    {prefixes.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className="pop-item mq-prefix-item"
                        onClick={() => {
                          onChangeTopic(p.prefix);
                          setPrefixMenuOpen(false);
                        }}
                      >
                        <span className="mq-prefix-lbl">
                          [{getLaneShortCode(p.direction)}] {p.label}
                        </span>
                        <span className="mono mq-prefix-path" title={p.prefix}>
                          {p.prefix}
                        </span>
                      </button>
                    ))}
                  </div>
                </Popover>
              </>
            )}

            <input
              className="mq-peek-topic mono"
              value={topic}
              onChange={(e) => onChangeTopic(e.target.value)}
              placeholder="发布目标 Topic，例如 /robot/model/sn/cmd"
            />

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
          </div>

          <textarea
            ref={taRef}
            className="mq-peek-ta mono"
            style={{ height: `${safeHeight}px` }}
            value={payload}
            onChange={(e) => onChangePayload(e.target.value)}
            placeholder='{"reqId": "{{uuid}}", "seq": {{seq}}, "ts": {{ts_ms}}}'
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                if (connected && !publishing) onPublish();
              }
            }}
          />

          {/* On-demand inline template variables bar */}
          {showVars && (
            <div className="mq-var-strip">
              <span className="mq-var-label">插入变量：</span>
              {MQTT_TEMPLATE_VARS.map((v) => (
                <button
                  key={v.token}
                  type="button"
                  className="mq-var-chip mono"
                  title={`${v.token} — ${v.desc}`}
                  onClick={() => insertTemplateVar(v.token)}
                >
                  <span>{v.token}</span>
                  <em>{v.label}</em>
                </button>
              ))}
            </div>
          )}

          {/* On-demand inline loop creator */}
          {showLoopCreator && (
            <div className="mq-loop-creator">
              <div className="mq-lc-group">
                <span className="mq-lc-lbl">间隔</span>
                {MQTT_PERIODIC_PRESETS_MS.map((ms) => (
                  <button
                    key={ms}
                    type="button"
                    className={`mq-lc-preset mono ${activePresetMs === ms ? "is-on" : ""}`}
                    onClick={() => setLoopIntervalDraft(String(ms))}
                  >
                    {formatPeriodicInterval(ms)}
                  </button>
                ))}
                <input
                  className="mq-lc-num mono"
                  type="number"
                  min={MIN_LOOP_INTERVAL_MS}
                  max={MAX_LOOP_INTERVAL_MS}
                  step={50}
                  value={loopIntervalDraft}
                  onChange={(e) => setLoopIntervalDraft(e.target.value)}
                  aria-label="自定义发送间隔（毫秒）"
                />
                <span className="mq-lc-lbl">ms</span>
              </div>

              <div className="mq-lc-group">
                <span className="mq-lc-lbl">次数</span>
                <input
                  className="mq-lc-num mq-lc-max mono"
                  type="number"
                  min={1}
                  placeholder="无限"
                  value={loopMaxDraft}
                  onChange={(e) => setLoopMaxDraft(e.target.value)}
                  aria-label="发送次数上限（留空为无限循环）"
                />
                <button
                  type="button"
                  className="btn xs primary"
                  disabled={!connected || startingLoop}
                  onClick={() => void handleConfirmStartLoop()}
                  title={connected ? "启动一条独立的后台循环发送任务" : "请先连接 Broker"}
                >
                  <Play className="ic xs" />
                  <span>{startingLoop ? "启动中…" : "启动循环"}</span>
                </button>
              </div>
            </div>
          )}

          {/* Row 3: Calm footer status + formatting + publish actions */}
          <div className="mq-peek-foot">
            <div className="mq-peek-foot-l">
              <span className="mq-payload-meta">
                {payloadInfo.label && (
                  <span className={`mq-json-badge is-${payloadInfo.kind}`}>
                    {payloadInfo.label}
                  </span>
                )}
                <span className="mono">{formatBytes(payloadInfo.bytes)}</span>
                {payloadInfo.varCount > 0 && (
                  <span className="mq-var-cnt">含 {payloadInfo.varCount} 个变量</span>
                )}
              </span>

              <button
                type="button"
                className={`mq-hbtn ${showVars ? "is-on" : ""}`}
                onClick={() => setShowVars((v) => !v)}
                title="插入动态占位符（{{ts_ms}} / {{seq}} / {{uuid}} 等）"
              >
                <Code2 className="ic xs" />
                <span>变量</span>
              </button>
              <button
                type="button"
                className="mq-hbtn"
                onClick={() => {
                  const res = formatPublishJson(payload, false);
                  if (res.valid) onChangePayload(res.formatted);
                  else onToast("不是合法 JSON", undefined, "warn");
                }}
                title="格式化 JSON（兼容动态变量）"
              >
                <Braces className="ic xs" />
                <span>格式化</span>
              </button>
              <button
                type="button"
                className="mq-hbtn"
                onClick={() => {
                  const res = formatPublishJson(payload, true);
                  if (res.valid) onChangePayload(res.formatted);
                  else onToast("不是合法 JSON", undefined, "warn");
                }}
                title="压缩为单行紧凑 JSON"
              >
                <Minimize2 className="ic xs" />
                <span>压缩</span>
              </button>
            </div>

            <div className="mq-peek-foot-r">
              <button
                type="button"
                className={`mq-hbtn ${showLoopCreator ? "is-on" : ""}`}
                onClick={() => setShowLoopCreator((v) => !v)}
                title="按设定频率将当前消息加入后台多路循环发送"
              >
                <RotateCw className="ic xs" />
                <span>加入循环</span>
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
            </div>
          </div>
        </div>
      ) : (
        <MqttPeriodicTasksPanel
          bodyRef={loopsBodyRef}
          bodyHeight={safeHeight + LOOPS_HEIGHT_OFFSET}
          connected={connected}
          tasks={periodicTasks}
          busyTaskIds={busyPeriodicIds}
          onToggleTask={onTogglePeriodic}
          onDeleteTask={onDeletePeriodic}
          onStopAll={onStopAllPeriodic}
          onLoadIntoEditor={(task) => {
            onChangeTopic(task.topic);
            onChangePayload(task.payload);
            onChangeQos(task.qos);
            onChangeRetain(task.retain);
            onChangeTab("compose");
          }}
          onCreateNew={() => {
            onChangeTab("compose");
            setShowLoopCreator(true);
          }}
        />
      )}
    </section>
  );
}
