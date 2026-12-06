import { memo, useMemo } from "react";
import { ChevronDown, ChevronUp, Copy, Eye, Send } from "lucide-react";
import { tokenizePrettyJson } from "../../core/logJson";
import { formatBytes } from "../../core/runtimeHelpers";
import type { MqttMessageRecord } from "../../core/types";
import {
  computeChangedLineIndices,
  formatMqttDateTime,
  getFormattedPayloadCached,
  getLaneShortCode,
  getMqttLineFoldLimit,
  normalizeMqttJsonFoldMode,
  shouldSkipMqttDiff,
  type MqttJsonFoldMode,
} from "./mqttHelpers";

export interface MqttLogEntryRowProps {
  index: number;
  msg: MqttMessageRecord;
  prevPayload: string | null;
  prevSeq: number | null;
  showLaneBadge: boolean;
  prettyJson: boolean;
  jsonFoldMode: MqttJsonFoldMode;
  diffEnabled: boolean;
  searchQuery: string;
  isSearchCurrent: boolean;
  isLinked: boolean;
  isAnchor: boolean;
  isExpanded: boolean;
  measureElement?: (el: HTMLElement | null) => void;
  onToggleExpand?: (seq: number) => void;
  onChangeJsonFoldMode?: (mode: MqttJsonFoldMode) => void;
  onInspectFull?: (msg: MqttMessageRecord) => void;
  onSelectAnchor?: (msg: MqttMessageRecord) => void;
  onCopy: (text: string, label: string) => void;
  onCopyMessage?: (msg: MqttMessageRecord, formattedFallback: string) => void;
  onResend: (msg: MqttMessageRecord) => void;
}

export const MqttLogEntryRow = memo(function MqttLogEntryRow({
  index,
  msg,
  prevPayload,
  prevSeq,
  showLaneBadge,
  prettyJson,
  jsonFoldMode,
  diffEnabled,
  searchQuery,
  isSearchCurrent,
  isLinked,
  isAnchor,
  isExpanded,
  measureElement,
  onToggleExpand,
  onChangeJsonFoldMode,
  onInspectFull,
  onSelectAnchor,
  onCopy,
  onCopyMessage,
  onResend,
}: MqttLogEntryRowProps) {
  const effectiveFoldMode = normalizeMqttJsonFoldMode(jsonFoldMode);
  const smartFoldFields = prettyJson && effectiveFoldMode === "smart" && !isExpanded;
  const lineLimit = getMqttLineFoldLimit(effectiveFoldMode);

  // Exact same cache key as MqttLogPane.estimateRowSize (`${seq}:${payload.length}`)
  const { formatted, lines, isJsonFmt, foldedFields } = useMemo(
    () =>
      getFormattedPayloadCached(
        `${msg.seq}:${msg.payload.length}`,
        msg.payload,
        msg.isBinary,
        prettyJson,
        smartFoldFields,
      ),
    [msg.seq, msg.payload, msg.isBinary, prettyJson, smartFoldFields],
  );

  const changedLines = useMemo(() => {
    if (!diffEnabled || shouldSkipMqttDiff(msg, prevPayload) || !prevPayload) return null;
    const prevEntry = getFormattedPayloadCached(
      prevSeq !== null
        ? `${prevSeq}:${prevPayload.length}`
        : `raw:${prevPayload.length}:${prevPayload.slice(0, 32)}`,
      prevPayload,
      false,
      prettyJson,
      smartFoldFields,
    );
    const set = computeChangedLineIndices(formatted, prevEntry.formatted);
    return set.size > 0 ? set : null;
  }, [diffEnabled, msg, prevPayload, prevSeq, prettyJson, smartFoldFields, formatted]);

  const isTruncatedByBackend = Boolean(msg.payloadTruncated);
  const isFieldFolded = !isExpanded && foldedFields.length > 0;
  const isLineFolded = !isExpanded && lines.length > lineLimit;
  const canInlineFold = !isTruncatedByBackend && (isExpanded || isFieldFolded || isLineFolded);
  const visibleLines = isLineFolded ? lines.slice(0, lineLimit) : lines;
  const hiddenLineCount = Math.max(0, lines.length - visibleLines.length);

  const handleCopyFull = () => {
    const copyText =
      foldedFields.length > 0
        ? getFormattedPayloadCached(
            `${msg.seq}:${msg.payload.length}`,
            msg.payload,
            msg.isBinary,
            prettyJson,
            false,
          ).formatted
        : formatted;
    if (onCopyMessage) onCopyMessage(msg, copyText);
    else onCopy(copyText, "Payload");
  };

  const qLower = searchQuery.trim().toLowerCase();
  const isLaneA = msg.direction === "down";
  const fullDateTime = formatMqttDateTime(msg.timestampMs);
  const splitIdx = fullDateTime.indexOf(" ");
  const datePart = splitIdx > 0 ? fullDateTime.slice(0, splitIdx) : "";
  const clockPart = splitIdx > 0 ? fullDateTime.slice(splitIdx + 1) : fullDateTime;

  return (
    <div
      ref={measureElement}
      data-index={index}
      className={`mq-entry ${isLinked ? "is-linked" : ""} ${isAnchor ? "is-anchor" : ""} ${
        isSearchCurrent ? "is-search-cur" : ""
      }`}
      onClick={
        onSelectAnchor
          ? () => {
              if (window.getSelection()?.toString()) return;
              onSelectAnchor(msg);
            }
          : undefined
      }
    >
      <div className="mq-entry-meta">
        {showLaneBadge && (
          <span className={`mq-lane-pill is-${msg.direction}`}>
            {getLaneShortCode(msg.direction)}
          </span>
        )}
        <button
          type="button"
          className={`mq-e-sub mono ${isLaneA ? "is-down" : "is-up"}`}
          title={`点击复制完整 Topic：${msg.topic}`}
          onClick={(e) => {
            e.stopPropagation();
            onCopy(msg.topic, "Topic");
          }}
        >
          {msg.subtopic}
        </button>
        {changedLines && (
          <span className="mq-e-diff mono" title="与上一条同子话题消息相比发生变化的字段数">
            Δ{changedLines.size}
          </span>
        )}
        {isTruncatedByBackend && (
          <span className="mq-e-flag is-folded" title="大体积报文已自动折叠预览，避免卡顿">
            已折叠
          </span>
        )}
        {msg.retain && <span className="mq-e-flag">Retain</span>}
        {msg.isBinary && <span className="mq-e-flag">HEX</span>}
        <span className="mq-e-size mono">{formatBytes(msg.sizeBytes)}</span>

        <span className="mq-e-ops" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="mq-e-op"
            title={isTruncatedByBackend ? "复制完整原始 Payload" : "复制 Payload"}
            onClick={handleCopyFull}
          >
            <Copy className="ic xs" />
            <span>{isTruncatedByBackend ? "复制完整" : "复制"}</span>
          </button>
          <button
            type="button"
            className="mq-e-op is-acc"
            title="带入此消息到发送面板修改重发"
            onClick={() => onResend(msg)}
          >
            <Send className="ic xs" />
            <span>改发</span>
          </button>
        </span>
      </div>

      <pre className="mq-e-pre mono">
        {visibleLines.map((line, idx) => {
          const isChanged = changedLines?.has(idx) ?? false;
          const isHit = qLower.length > 0 && line.toLowerCase().includes(qLower);
          const tokens = isJsonFmt ? tokenizePrettyJson(line) : null;
          return (
            <div
              key={idx}
              className={`mq-e-line ${isChanged ? "is-diff" : ""} ${isHit ? "is-hit" : ""}`}
            >
              {tokens
                ? tokens.map((tk, ti) => (
                    <span key={ti} className={`jt-${tk.kind}`}>
                      {tk.text}
                    </span>
                  ))
                : line || "\u00a0"}
            </div>
          );
        })}
      </pre>

      {(isTruncatedByBackend || canInlineFold) && (
        <div className="mq-fold-bar" onClick={(e) => e.stopPropagation()}>
          {isTruncatedByBackend ? (
            <>
              <span className="mq-fold-note">
                大数据已智能摘要 · 原始 {formatBytes(msg.sizeBytes)}
                {hiddenLineCount > 0 ? `（当前仅显前 ${visibleLines.length} 行）` : ""}
              </span>
              {hiddenLineCount > 0 && onToggleExpand && (
                <button
                  type="button"
                  className="mq-fold-btn"
                  onClick={() => onToggleExpand(msg.seq)}
                >
                  <ChevronDown className="ic xs" />
                  <span>展开摘要</span>
                </button>
              )}
              {isExpanded && lines.length > lineLimit && onToggleExpand && (
                <button
                  type="button"
                  className="mq-fold-btn"
                  onClick={() => onToggleExpand(msg.seq)}
                >
                  <ChevronUp className="ic xs" />
                  <span>收起</span>
                </button>
              )}
              {onInspectFull && (
                <button
                  type="button"
                  className="mq-fold-btn is-acc"
                  onClick={() => onInspectFull(msg)}
                >
                  <Eye className="ic xs" />
                  <span>查看完整原文</span>
                </button>
              )}
              <button
                type="button"
                className="mq-fold-btn"
                onClick={handleCopyFull}
              >
                <Copy className="ic xs" />
                <span>复制完整</span>
              </button>
            </>
          ) : (
            <>
              <span className="mq-fold-note">
                {isExpanded
                  ? `已展开全部 ${lines.length} 行`
                  : isFieldFolded && hiddenLineCount === 0
                    ? `已智能折起超长字段（${foldedFields[0]}${
                        foldedFields.length > 1 ? ` 等 ${foldedFields.length} 项` : ""
                      }）`
                    : `已折叠 ${hiddenLineCount} 行（共 ${lines.length} 行）`}
              </span>
              {onToggleExpand && (
                <button
                  type="button"
                  className="mq-fold-btn is-acc"
                  onClick={() => onToggleExpand(msg.seq)}
                >
                  {isExpanded ? <ChevronUp className="ic xs" /> : <ChevronDown className="ic xs" />}
                  <span>
                    {isExpanded ? "收起" : isFieldFolded ? "展开完整字段" : "展开全部"}
                  </span>
                </button>
              )}
              {!isExpanded && onChangeJsonFoldMode && effectiveFoldMode !== "all" && (
                <button
                  type="button"
                  className="mq-fold-btn"
                  title="全局切换为全部展开（不再自动折叠字段或行数）"
                  onClick={() => onChangeJsonFoldMode("all")}
                >
                  <span>始终全展</span>
                </button>
              )}
            </>
          )}
        </div>
      )}

      <div className="mq-entry-foot">
        <span
          className={`mq-e-time mono ${isLaneA ? "is-down" : "is-up"}`}
          title={`接收时间：${fullDateTime}`}
        >
          {datePart && <span className="mq-e-time-date">{datePart}</span>}
          {datePart && " "}
          <span className="mq-e-time-clock">{clockPart}</span>
        </span>
      </div>
    </div>
  );
});
