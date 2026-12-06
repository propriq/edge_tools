import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  History,
  PackageOpen,
  Trash2,
  X,
} from "lucide-react";
import type { TransferJob } from "../../core/types";
import { formatShortDirPath } from "./fileStudioHelpers";
import {
  classifyTransferKind,
  computeJobProgressPct,
  formatTransferEta,
  formatTransferPair,
  formatTransferSize,
  formatTransferSpeed,
  summarizeTransferQueue,
} from "./transferFormat";

export interface TransferDockProps {
  transfers: TransferJob[];
  onCancelTransfer: (jobId: string) => void;
  onDismissTransfer: (jobId: string) => void;
  onClearFinished: () => void;
}

function JobKindIcon({ job }: { job: TransferJob }) {
  if (job.state === "done") return <CheckCircle2 className="ic xs xfer-ic-ok" />;
  if (job.state === "failed") return <AlertCircle className="ic xs xfer-ic-err" />;
  if (job.state === "queued") return <Clock className="ic xs xfer-ic-muted" />;

  const kind = classifyTransferKind(job);
  switch (kind) {
    case "extract":
      return <PackageOpen className="ic xs xfer-ic-accent" />;
    case "upload":
      return <ArrowUp className="ic xs xfer-ic-accent" />;
    case "download":
      return <ArrowDown className="ic xs xfer-ic-accent" />;
    default:
      return <ArrowLeftRight className="ic xs xfer-ic-accent" />;
  }
}

function buildJobTooltip(job: TransferJob): string {
  const fullTarget = job.dstDir ? `${job.dstLabel}:${job.dstDir}` : job.dstLabel;
  const pair = formatTransferPair(job.bytesDone, job.bytesTotal);
  const sizeNote = pair ? ` (${pair})` : "";
  const isExtract = job.jobKind === "extract";
  const routeLine = isExtract ? `解压至 ${fullTarget}` : `${job.srcLabel} → ${fullTarget}`;
  const modeDesc =
    job.transportMode === "direct"
      ? "\n传输方式: 设备直连 (不经本机)"
      : job.transportMode === "relay"
        ? "\n传输方式: 本机流式中转 (直连不可达自动回退)"
        : "";
  return job.error
    ? `${job.label}${sizeNote}\n${routeLine}${modeDesc}\n失败原因: ${job.error}`
    : `${job.label}${sizeNote}\n${routeLine}${modeDesc}`;
}

function ActiveJobCard({
  job,
  onCancel,
  compact = false,
}: {
  job: TransferJob;
  onCancel: (jobId: string) => void;
  compact?: boolean;
}) {
  const isExtract = job.jobKind === "extract";
  const pct = computeJobProgressPct(job);
  const shortDir = formatShortDirPath(job.dstDir);
  const pairText = formatTransferPair(job.bytesDone, job.bytesTotal);
  const speedText = job.state === "running" ? formatTransferSpeed(job.speedBps) : "";
  const etaText =
    job.state === "running"
      ? formatTransferEta(job.bytesDone, job.bytesTotal, job.speedBps)
      : null;

  const modeLabel =
    job.transportMode === "direct"
      ? "直连"
      : job.transportMode === "relay"
        ? "中转"
        : null;

  const rightMetric =
    job.state === "queued"
      ? "排队中"
      : pairText || (isExtract ? "解压中…" : "准备中…");

  const routeText = isExtract
    ? `解压至 ${job.dstLabel}${shortDir ? `:${shortDir}` : ""}`
    : `${job.srcLabel} → ${job.dstLabel}${shortDir ? `:${shortDir}` : ""}`;

  const tone =
    job.state === "queued" ? "is-queued" : isExtract ? "is-extract" : "is-running";

  return (
    <div
      className={`xfer-item ${compact ? "is-compact" : ""} ${tone}`}
      title={buildJobTooltip(job)}
    >
      <div className="xfer-item-top">
        <span className={`xfer-ic-badge ${tone}`} aria-hidden="true">
          <JobKindIcon job={job} />
        </span>
        <span className="xfer-item-name">{job.label}</span>
        {speedText && <span className="xfer-item-speed">{speedText}</span>}
        <button
          type="button"
          className="xfer-icon-btn"
          onClick={(e) => {
            e.stopPropagation();
            onCancel(job.id);
          }}
          title={isExtract ? "取消解压" : "取消传输"}
          aria-label={isExtract ? "取消解压" : "取消传输"}
        >
          <X className="ic xs" />
        </button>
      </div>

      <div className="xfer-prog-row">
        <div
          className={`xfer-track ${pct === null ? "is-indeterminate" : ""}`}
          role="progressbar"
          aria-valuenow={pct === null ? undefined : Math.round(pct)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`xfer-fill ${tone}`}
            style={pct === null ? undefined : { width: `${pct.toFixed(1)}%` }}
          />
        </div>
        <span className={`xfer-metric ${tone}`}>{rightMetric}</span>
      </div>

      <div className="xfer-item-meta">
        <span className="xfer-route">{routeText}</span>
        <div className="xfer-meta-r">
          {isExtract && (
            <span className="xfer-chip is-extract">
              {job.state === "queued" ? "等待解压" : "解压中"}
            </span>
          )}
          {!isExtract && modeLabel && (
            <span
              className={`xfer-chip ${
                job.transportMode === "direct" ? "is-direct" : "is-relay"
              }`}
            >
              {modeLabel}
            </span>
          )}
          {etaText && <span className="xfer-eta">剩余 {etaText}</span>}
        </div>
      </div>
    </div>
  );
}

function FinishedJobRow({
  job,
  onDismiss,
}: {
  job: TransferJob;
  onDismiss: (jobId: string) => void;
}) {
  const isExtract = job.jobKind === "extract";
  const shortDir = formatShortDirPath(job.dstDir);
  const sizeText =
    job.bytesTotal > 0
      ? formatTransferSize(job.bytesTotal)
      : job.bytesDone > 0
        ? formatTransferSize(job.bytesDone)
        : "";
  const statusText =
    job.state === "done"
      ? sizeText || "完成"
      : job.state === "failed"
        ? "失败"
        : "已取消";
  const tone =
    job.state === "done"
      ? "is-done"
      : job.state === "failed"
        ? "is-err"
        : "is-cancelled";

  return (
    <div className={`xfer-hist-row ${tone}`} title={buildJobTooltip(job)}>
      <span className={`xfer-ic-badge ${tone}`} aria-hidden="true">
        <JobKindIcon job={job} />
      </span>
      <div className="xfer-hist-main">
        <span className="xfer-item-name">{job.label}</span>
        <span className="xfer-hist-sub">
          {job.state === "failed" && job.error
            ? job.error
            : isExtract
              ? `解压至 ${job.dstLabel}${shortDir ? `:${shortDir}` : ""}`
              : `${job.srcLabel} → ${job.dstLabel}${shortDir ? `:${shortDir}` : ""}`}
        </span>
      </div>
      <span className={`xfer-hist-metric ${tone}`}>{statusText}</span>
      <button
        type="button"
        className="xfer-icon-btn"
        onClick={(e) => {
          e.stopPropagation();
          onDismiss(job.id);
        }}
        title="移除该记录"
        aria-label="移除该记录"
      >
        <X className="ic xs" />
      </button>
    </div>
  );
}

export function TransferDock({
  transfers,
  onCancelTransfer,
  onDismissTransfer,
  onClearFinished,
}: TransferDockProps) {
  const [activeExpanded, setActiveExpanded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  const summary = useMemo(() => summarizeTransferQueue(transfers), [transfers]);
  const { running, queued, finished, active, aggSpeedBps } = summary;

  // Auto-collapse drawers cleanly when counts drop
  useEffect(() => {
    if (active.length <= 1 && activeExpanded) setActiveExpanded(false);
  }, [active.length, activeExpanded]);

  useEffect(() => {
    if (finished.length === 0 && historyOpen) setHistoryOpen(false);
  }, [finished.length, historyOpen]);

  // Zero tasks -> completely invisible, leaving full workspace area for the two file panes
  if (transfers.length === 0) {
    return null;
  }

  const hasActive = active.length > 0;
  const latestActive = active[0] ?? null;
  const latestFinished = finished[0] ?? null;
  const aggSpeedText = formatTransferSpeed(aggSpeedBps);

  const handleCancelAllActive = () => {
    for (const job of active) {
      onCancelTransfer(job.id);
    }
  };

  return (
    <aside className="xfer-float" aria-label="传输与解压进度">
      {/* Separate history drawer (only shown when user explicitly opens history) */}
      {historyOpen && finished.length > 0 && (
        <div className="xfer-card xfer-hist-panel">
          <div className="xfer-panel-head">
            <div className="xfer-panel-title">
              <History className="ic xs" />
              <b>历史记录</b>
              <span className="xfer-count">{finished.length}</span>
            </div>
            <div className="xfer-panel-acts">
              <button
                type="button"
                className="xfer-text-btn"
                onClick={onClearFinished}
                title="清空所有已结束记录"
              >
                <Trash2 className="ic xs" />
                <span>清理</span>
              </button>
              <button
                type="button"
                className="xfer-icon-btn"
                onClick={() => setHistoryOpen(false)}
                title="收起历史记录"
              >
                <ChevronDown className="ic xs" />
              </button>
            </div>
          </div>
          <div className="xfer-scroll-list xfer-hist-list">
            {finished.map((job) => (
              <FinishedJobRow
                key={job.id}
                job={job}
                onDismiss={onDismissTransfer}
              />
            ))}
          </div>
        </div>
      )}

      {/* Primary floating card: active transfer(s) OR latest finished summary */}
      <div className="xfer-card xfer-main-card">
        {hasActive ? (
          <>
            {activeExpanded && active.length > 1 ? (
              <>
                <div className="xfer-panel-head">
                  <div className="xfer-panel-title">
                    <b>
                      正在进行 {running.length} 项
                      {queued.length > 0 ? ` · ${queued.length} 排队` : ""}
                    </b>
                    {aggSpeedText && (
                      <span className="xfer-agg-speed">{aggSpeedText}</span>
                    )}
                  </div>
                  <div className="xfer-panel-acts">
                    <button
                      type="button"
                      className="xfer-text-btn is-danger"
                      onClick={handleCancelAllActive}
                    >
                      全部取消
                    </button>
                    <button
                      type="button"
                      className="xfer-pill-btn is-open"
                      onClick={() => setActiveExpanded(false)}
                      title="仅显示最新一条"
                    >
                      <span>收起</span>
                      <ChevronDown className="ic xs" />
                    </button>
                  </div>
                </div>
                <div className="xfer-scroll-list xfer-active-list">
                  {active.map((job) => (
                    <ActiveJobCard
                      key={job.id}
                      job={job}
                      onCancel={onCancelTransfer}
                      compact
                    />
                  ))}
                </div>
              </>
            ) : (
              latestActive && (
                <div className="xfer-single-body">
                  <ActiveJobCard job={latestActive} onCancel={onCancelTransfer} />
                </div>
              )
            )}

            {/* Compact footer controls when there are multiple active items or separate history */}
            {(active.length > 1 || finished.length > 0) && (
              <div className="xfer-card-foot">
                {active.length > 1 && !activeExpanded ? (
                  <button
                    type="button"
                    className="xfer-pill-btn"
                    onClick={() => setActiveExpanded(true)}
                    title="展开查看全部正在传输与排队的任务"
                  >
                    <span>
                      全部进行中 ({active.length})
                      {aggSpeedText ? ` · ${aggSpeedText}` : ""}
                    </span>
                    <ChevronUp className="ic xs" />
                  </button>
                ) : (
                  <span />
                )}

                {finished.length > 0 && (
                  <button
                    type="button"
                    className={`xfer-foot-hist-btn ${historyOpen ? "is-open" : ""}`}
                    onClick={() => setHistoryOpen((v) => !v)}
                    title={historyOpen ? "收起历史记录" : "展开查看已完成/失败记录"}
                  >
                    <History className="ic xs" />
                    <span>历史记录 ({finished.length})</span>
                    {historyOpen ? (
                      <ChevronDown className="ic xs" />
                    ) : (
                      <ChevronRight className="ic xs" />
                    )}
                  </button>
                )}
              </div>
            )}
          </>
        ) : (
          latestFinished && (
            <div className="xfer-finished-bar">
              <FinishedJobRow job={latestFinished} onDismiss={onDismissTransfer} />
              {(finished.length > 1 || historyOpen) && (
                <div className="xfer-card-foot">
                  <button
                    type="button"
                    className={`xfer-foot-hist-btn ${historyOpen ? "is-open" : ""}`}
                    onClick={() => setHistoryOpen((v) => !v)}
                  >
                    <History className="ic xs" />
                    <span>
                      {historyOpen ? "收起历史" : `查看全部记录 (${finished.length})`}
                    </span>
                    {historyOpen ? (
                      <ChevronDown className="ic xs" />
                    ) : (
                      <ChevronUp className="ic xs" />
                    )}
                  </button>
                  <button
                    type="button"
                    className="xfer-text-btn"
                    onClick={onClearFinished}
                    title="清空所有已结束记录"
                  >
                    清理 ({finished.length})
                  </button>
                </div>
              )}
            </div>
          )
        )}
      </div>
    </aside>
  );
}
