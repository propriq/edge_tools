import { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckSquare,
  Database,
  Download,
  FileText,
  Search,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { ModalDialog } from "../../core/ModalDialog";
import { formatBytes } from "../../core/runtimeHelpers";
import type {
  DeviceRecord,
  MqttDeviceSummary,
  MqttDirection,
  MqttSubtopicTarget,
  MqttSubscriptionRecord,
} from "../../core/types";
import { formatMqttTime, getLaneShortCode, makeSubtopicKey } from "./mqttHelpers";

const CAP_PRESETS = [500, 1000, 2000, 5000] as const;
const MEM_PRESETS_MB = [32, 64, 128] as const;

interface HistoryRow {
  key: string;
  groupId: string;
  groupLabel: string;
  direction: MqttDirection;
  subtopic: string;
  fullTopicSample: string;
  bufferedCount: number;
  totalCount: number;
  retainedBytes: number;
  firstTsMs: number;
  lastTsMs: number;
}

interface MqttHistoryModalProps {
  open: boolean;
  device: DeviceRecord | null;
  subscriptions: MqttSubscriptionRecord[];
  summary?: MqttDeviceSummary;
  perSubtopicCap: number;
  maxBufferMb: number;
  clearOnReconnect: boolean;
  onClose: () => void;
  onUpdatePolicy: (patch: {
    perSubtopicCap?: number;
    maxBufferMb?: number;
    clearOnReconnect?: boolean;
  }) => void;
  onClearSelected: (targets: MqttSubtopicTarget[]) => void;
  onClearAll: () => void;
  onExport: (options: {
    format: "jsonl" | "log";
    targets?: MqttSubtopicTarget[];
  }) => void;
}

export function MqttHistoryModal({
  open,
  device,
  subscriptions,
  summary,
  perSubtopicCap,
  maxBufferMb,
  clearOnReconnect,
  onClose,
  onUpdatePolicy,
  onClearSelected,
  onClearAll,
  onExport,
}: MqttHistoryModalProps) {
  const [query, setQuery] = useState("");
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [sortMode, setSortMode] = useState<"memory" | "name">("memory");
  // Freeze row order while modal is open so incoming 150ms messages NEVER jump rows under the cursor
  const frozenOrderRef = useRef<Map<string, number>>(new Map());
  const prevOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      prevOpenRef.current = false;
      frozenOrderRef.current.clear();
    }
  }, [open, device?.id]);

  const subById = useMemo(
    () => new Map(subscriptions.map((s) => [s.id, s])),
    [subscriptions],
  );

  const rows = useMemo<HistoryRow[]>(() => {
    if (!summary) return [];
    const list: HistoryRow[] = [];
    for (const g of summary.groups) {
      const sub = subById.get(g.groupId);
      const direction: MqttDirection = sub?.direction === "down" ? "down" : "up";
      const groupLabel = sub?.alias || sub?.topicFilter || g.groupId;
      for (const st of g.subtopics) {
        list.push({
          key: makeSubtopicKey(g.groupId, st.subtopic),
          groupId: g.groupId,
          groupLabel,
          direction,
          subtopic: st.subtopic,
          fullTopicSample: st.fullTopicSample,
          bufferedCount: st.bufferedCount,
          totalCount: st.totalCount,
          retainedBytes: st.retainedBytes ?? 0,
          firstTsMs: st.firstTsMs ?? 0,
          lastTsMs: st.lastTsMs,
        });
      }
    }
    if (sortMode === "name") {
      return list.sort(
        (a, b) =>
          a.direction.localeCompare(b.direction) ||
          a.subtopic.localeCompare(b.subtopic) ||
          a.key.localeCompare(b.key),
      );
    }

    // Snapshot initial order by memory footprint once when opened; keep order 100% frozen thereafter
    if (open && (!prevOpenRef.current || frozenOrderRef.current.size === 0)) {
      prevOpenRef.current = true;
      const initial = [...list].sort(
        (a, b) =>
          b.retainedBytes - a.retainedBytes ||
          b.bufferedCount - a.bufferedCount ||
          a.subtopic.localeCompare(b.subtopic),
      );
      const orderMap = new Map<string, number>();
      initial.forEach((item, idx) => orderMap.set(item.key, idx));
      frozenOrderRef.current = orderMap;
      return initial;
    }

    const orderMap = frozenOrderRef.current;
    let nextIdx = orderMap.size;
    for (const item of list) {
      if (!orderMap.has(item.key)) {
        orderMap.set(item.key, nextIdx++);
      }
    }
    return list.sort((a, b) => (orderMap.get(a.key) ?? 0) - (orderMap.get(b.key) ?? 0));
  }, [summary, subById, open, sortMode]);

  const qLower = query.trim().toLowerCase();
  const filteredRows = useMemo(() => {
    if (!qLower) return rows;
    return rows.filter(
      (r) =>
        r.subtopic.toLowerCase().includes(qLower) ||
        r.fullTopicSample.toLowerCase().includes(qLower) ||
        r.groupLabel.toLowerCase().includes(qLower),
    );
  }, [rows, qLower]);

  const validSelected = useMemo(() => {
    const present = new Set(rows.map((r) => r.key));
    const out: HistoryRow[] = [];
    for (const r of rows) {
      if (selectedKeys.has(r.key) && present.has(r.key)) out.push(r);
    }
    return out;
  }, [rows, selectedKeys]);

  const retainedMsgs =
    summary?.retainedMsgs ?? rows.reduce((acc, r) => acc + r.bufferedCount, 0);
  const retainedBytes =
    summary?.retainedBytes ?? rows.reduce((acc, r) => acc + r.retainedBytes, 0);
  const totalReceived = summary?.totalReceived ?? 0;
  const evictedMsgs = Math.max(0, totalReceived - retainedMsgs);
  const maxBytes = maxBufferMb * 1024 * 1024;
  const memPct = Math.min(100, maxBytes > 0 ? Math.round((retainedBytes / maxBytes) * 100) : 0);

  const allFilteredSelected =
    filteredRows.length > 0 && filteredRows.every((r) => selectedKeys.has(r.key));

  const toggleSelectAllFiltered = () => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        for (const r of filteredRows) next.delete(r.key);
      } else {
        for (const r of filteredRows) next.add(r.key);
      }
      return next;
    });
  };

  const toggleRow = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectedTargets: MqttSubtopicTarget[] = validSelected.map((r) => ({
    groupId: r.groupId,
    subtopic: r.subtopic,
  }));

  return (
    <ModalDialog open={open} onClose={onClose} className="mq-hist-modal">
      <div className="modal-h">
        <div className="mq-hist-title">
          <Database className="ic sm" />
          <h3>历史消息与缓冲管理</h3>
          {device && <span className="mq-hist-dev">{device.name}</span>}
        </div>
        <button type="button" className="mini" onClick={onClose} title="关闭 (Esc)">
          <X className="ic sm" />
        </button>
      </div>

      <div className="modal-b mq-hist-body">
        <div className="mq-hist-stats">
          <div className="mq-hist-stat">
            <span className="mq-hist-k">当前缓冲</span>
            <b className="mono">{retainedMsgs.toLocaleString()} 条</b>
          </div>
          <div className="mq-hist-stat">
            <span className="mq-hist-k">会话累计</span>
            <b className="mono">{totalReceived.toLocaleString()} 条</b>
          </div>
          <div className="mq-hist-stat">
            <span className="mq-hist-k">滚动淘汰</span>
            <b className={`mono ${evictedMsgs > 0 ? "is-warn" : ""}`}>
              {evictedMsgs.toLocaleString()} 条
            </b>
          </div>
          <div className="mq-hist-stat is-mem">
            <div className="mq-hist-mem-row">
              <span className="mq-hist-k">内存占用</span>
              <span className="mono small">
                {formatBytes(retainedBytes)} / {maxBufferMb} MB ({memPct}%)
              </span>
            </div>
            <div className="mq-hist-bar">
              <span
                className={`mq-hist-bar-fill ${memPct >= 80 ? "is-high" : ""}`}
                style={{ width: `${Math.max(memPct, retainedBytes > 0 ? 2 : 0)}%` }}
              />
            </div>
          </div>
        </div>

        <div className="mq-hist-policy">
          <div className="mq-hist-prow">
            <div className="mq-hist-plabel">
              <span>单子话题保留上限</span>
              <small>按子话题独立环形缓冲，高频心跳不会冲掉低频关键消息</small>
            </div>
            <div className="mq-hist-seg" role="group" aria-label="单子话题保留上限">
              {CAP_PRESETS.map((cap) => (
                <button
                  key={cap}
                  type="button"
                  className={perSubtopicCap === cap ? "is-on" : ""}
                  onClick={() => onUpdatePolicy({ perSubtopicCap: cap })}
                >
                  {cap >= 1000 ? `${cap / 1000}k` : cap} 条
                </button>
              ))}
            </div>
          </div>

          <div className="mq-hist-prow">
            <div className="mq-hist-plabel">
              <span>单设备内存上限</span>
              <small>超限时自动优先裁剪高频大体积子话题，防止长时间监控占满内存</small>
            </div>
            <div className="mq-hist-seg" role="group" aria-label="单设备内存上限">
              {MEM_PRESETS_MB.map((mb) => (
                <button
                  key={mb}
                  type="button"
                  className={maxBufferMb === mb ? "is-on" : ""}
                  onClick={() => onUpdatePolicy({ maxBufferMb: mb })}
                >
                  {mb} MB
                </button>
              ))}
            </div>
          </div>

          <div className="mq-hist-prow is-check">
            <label className="route-check">
              <input
                type="checkbox"
                checked={clearOnReconnect}
                onChange={(e) => onUpdatePolicy({ clearOnReconnect: e.target.checked })}
              />
              <span>重新连接 Broker 时自动清空旧会话缓冲（避免新旧测试记录混在一起）</span>
            </label>
          </div>
        </div>

        <div className="mq-hist-list-wrap">
          <div className="mq-hist-list-bar">
            <button
              type="button"
              className="mq-hist-selall"
              disabled={filteredRows.length === 0}
              onClick={toggleSelectAllFiltered}
            >
              {allFilteredSelected ? (
                <CheckSquare className="ic xs" />
              ) : (
                <Square className="ic xs" />
              )}
              <span>
                {validSelected.length > 0
                  ? `已选 ${validSelected.length} / ${rows.length} 个子话题`
                  : `共 ${rows.length} 个子话题`}
              </span>
            </button>

            <div className="mq-hist-sort" role="group" aria-label="排序方式">
              <button
                type="button"
                className={sortMode === "memory" ? "is-on" : ""}
                title="按内存占用快照排序（打开期间顺序锁定，不跳动）"
                onClick={() => {
                  frozenOrderRef.current.clear();
                  setSortMode("memory");
                }}
              >
                按占用
              </button>
              <button
                type="button"
                className={sortMode === "name" ? "is-on" : ""}
                title="按名称固定排序"
                onClick={() => setSortMode("name")}
              >
                按名称
              </button>
            </div>

            <div className="mq-hist-search">
              <Search className="ic xs" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选子话题 / Topic…"
              />
              {query && (
                <button type="button" className="mini" onClick={() => setQuery("")}>
                  <X className="ic xs" />
                </button>
              )}
            </div>
          </div>

          {filteredRows.length === 0 ? (
            <div className="mq-hist-empty">
              {rows.length === 0
                ? "当前设备暂无已缓冲的历史消息"
                : "没有匹配该关键字的子话题"}
            </div>
          ) : (
            <div className="mq-hist-table">
              {filteredRows.map((r) => {
                const checked = selectedKeys.has(r.key);
                const timeRange =
                  r.firstTsMs && r.lastTsMs && r.firstTsMs !== r.lastTsMs
                    ? `${formatMqttTime(r.firstTsMs).slice(0, 8)} ~ ${formatMqttTime(r.lastTsMs).slice(0, 8)}`
                    : r.lastTsMs
                      ? formatMqttTime(r.lastTsMs)
                      : "—";
                return (
                  <div
                    key={r.key}
                    className={`mq-hist-row ${checked ? "is-sel" : ""}`}
                    onClick={() => toggleRow(r.key)}
                    title={r.fullTopicSample}
                  >
                    <span className="mq-hist-chk">
                      {checked ? (
                        <CheckSquare className="ic xs" />
                      ) : (
                        <Square className="ic xs" />
                      )}
                    </span>
                    <span className={`mq-lane-pill is-${r.direction}`}>
                      {getLaneShortCode(r.direction)}
                    </span>
                    <span className="mq-hist-sub mono">{r.subtopic}</span>
                    <span className="mq-hist-span mono" title="缓冲起止时间">
                      {timeRange}
                    </span>
                    <span
                      className="mq-hist-cnt mono"
                      title={`缓冲 ${r.bufferedCount} 条 / 累计 ${r.totalCount} 条`}
                    >
                      {r.bufferedCount}
                      {r.totalCount > r.bufferedCount ? ` / ${r.totalCount}` : ""} 条
                    </span>
                    <span className="mq-hist-bytes mono">{formatBytes(r.retainedBytes)}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="modal-f mq-hist-foot">
        <div className="mq-hist-foot-left">
          {confirmClearAll ? (
            <>
              <button
                type="button"
                className="btn xs danger"
                disabled={rows.length === 0}
                onClick={() => {
                  setConfirmClearAll(false);
                  setSelectedKeys(new Set());
                  onClearAll();
                }}
              >
                <Trash2 className="ic xs" />
                <span>确认清空全部</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => setConfirmClearAll(false)}
              >
                取消
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn xs ghost"
              disabled={rows.length === 0}
              onClick={() => setConfirmClearAll(true)}
            >
              <Trash2 className="ic xs" />
              <span>清空全部缓冲</span>
            </button>
          )}
        </div>

        <div className="mq-hist-foot-right">
          {selectedTargets.length > 0 && (
            <button
              type="button"
              className="btn xs soft"
              onClick={() => {
                onClearSelected(selectedTargets);
                setSelectedKeys(new Set());
              }}
            >
              <Trash2 className="ic xs" />
              <span>清理选中 ({selectedTargets.length})</span>
            </button>
          )}

          <button
            type="button"
            className="btn xs soft"
            disabled={retainedMsgs === 0}
            title={
              selectedTargets.length > 0
                ? "导出选中子话题为可读日志文件 (.log)"
                : "导出当前设备全部缓冲为可读排障日志 (.log)"
            }
            onClick={() =>
              onExport({
                format: "log",
                targets: selectedTargets.length > 0 ? selectedTargets : undefined,
              })
            }
          >
            <FileText className="ic xs" />
            <span>{selectedTargets.length > 0 ? "导出选中 .log" : "导出 .log"}</span>
          </button>

          <button
            type="button"
            className="btn xs primary"
            disabled={retainedMsgs === 0}
            title={
              selectedTargets.length > 0
                ? "导出选中子话题为 JSONL 文件"
                : "导出当前设备全部缓冲为 JSONL 文件"
            }
            onClick={() =>
              onExport({
                format: "jsonl",
                targets: selectedTargets.length > 0 ? selectedTargets : undefined,
              })
            }
          >
            <Download className="ic xs" />
            <span>{selectedTargets.length > 0 ? "导出选中 .jsonl" : "导出 .jsonl"}</span>
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
