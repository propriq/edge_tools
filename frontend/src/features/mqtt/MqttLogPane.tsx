import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileJson,
  FileText,
  Filter,
  Maximize2,
  Minimize2,
  Pause,
  PinOff,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Popover } from "../../core/Popover";
import {
  AT_BOTTOM_PX,
  createScrollFollowTracker,
  decideScrollEventAction,
  decideWheelFollowAction,
  resetScrollFollowTracker,
} from "../../core/logScrollFollow";
import type { MqttDirection, MqttMessageRecord } from "../../core/types";
import { MqttLogEntryRow } from "./MqttLogEntryRow";
import { MqttPaneEmptyState } from "./MqttPaneEmptyState";
import {
  MQTT_COLLAPSED_BAR_HEIGHT,
  exportMessagesToText,
  formatMqttDateTime,
  getFormattedPayloadCached,
  getLaneShortCode,
  getMqttLineFoldLimit,
  normalizeMqttJsonFoldMode,
  type MqttJsonFoldMode,
} from "./mqttHelpers";

export interface PinnedSubtopicItem {
  key: string;
  groupId: string;
  subtopic: string;
  preview: string;
  lastTsMs: number;
  msgPerSec: number;
}

interface MqttLogPaneProps {
  paneKind: "down" | "up" | "merged";
  viewKey: string;
  title: string;
  topicHint: string;
  messages: MqttMessageRecord[];
  totalCount: number;
  bufferedCount: number;
  mutedCount: number;
  pinnedItems: PinnedSubtopicItem[];
  lineHeight: number;
  entryChromeHeight: number;
  prettyJson: boolean;
  jsonFoldMode: MqttJsonFoldMode;
  diffEnabled: boolean;
  paused: boolean;
  autoFollow?: boolean;
  unseenCount?: number;
  connected: boolean;
  hasBroker: boolean;
  hasSubscriptions: boolean;
  canCloneFromOtherDevice?: boolean;
  searchQuery: string;
  canSolo: boolean;
  isSolo: boolean;
  anchorSeq: number | null;
  correlatedSeqs: Set<number>;
  focusSearchToken?: number;
  onPaneInteract?: () => void;
  onAutoFollowChange?: (follow: boolean) => void;
  onSearchChange: (q: string) => void;
  onClearMuted: () => void;
  onUnpinItem: (groupId: string, subtopic: string) => void;
  onSelectPinnedItem: (groupId: string, subtopic: string) => void;
  onToggleSolo?: () => void;
  onClearMessages: () => void;
  onExportFile?: (format: "jsonl" | "log", displayed: MqttMessageRecord[]) => void;
  onOpenBrokerModal?: () => void;
  onOpenCloneModal?: () => void;
  onQuickAddTopic?: (direction: MqttDirection, topicFilter: string) => void;
  onSelectAnchor?: (msg: MqttMessageRecord) => void;
  onCopy: (text: string, label: string) => void;
  onCopyMessage?: (msg: MqttMessageRecord, formattedFallback: string) => void;
  onInspectFull?: (msg: MqttMessageRecord) => void;
  onChangeJsonFoldMode?: (mode: MqttJsonFoldMode) => void;
  onResend: (msg: MqttMessageRecord) => void;
}

export function MqttLogPane({
  paneKind,
  viewKey,
  title,
  topicHint,
  messages,
  totalCount,
  bufferedCount,
  mutedCount,
  pinnedItems,
  lineHeight,
  entryChromeHeight,
  prettyJson,
  jsonFoldMode,
  diffEnabled,
  paused,
  autoFollow: autoFollowProp,
  unseenCount: unseenCountProp,
  connected,
  hasBroker,
  hasSubscriptions,
  canCloneFromOtherDevice,
  searchQuery,
  canSolo,
  isSolo,
  anchorSeq,
  correlatedSeqs,
  focusSearchToken,
  onPaneInteract,
  onAutoFollowChange,
  onSearchChange,
  onClearMuted,
  onUnpinItem,
  onSelectPinnedItem,
  onToggleSolo,
  onClearMessages,
  onExportFile,
  onOpenBrokerModal,
  onOpenCloneModal,
  onQuickAddTopic,
  onSelectAnchor,
  onCopy,
  onCopyMessage,
  onInspectFull,
  onChangeJsonFoldMode,
  onResend,
}: MqttLogPaneProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const exportBtnRef = useRef<HTMLButtonElement>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [localAutoFollow, setLocalAutoFollow] = useState(true);
  const [searchOpen, setSearchOpen] = useState(Boolean(searchQuery));
  const [filterOnly, setFilterOnly] = useState(false);
  const [matchCursor, setMatchCursor] = useState(0);
  const [expandedSeqs, setExpandedSeqs] = useState<Set<number>>(() => new Set());

  const isFollowControlled = typeof autoFollowProp === "boolean" && Boolean(onAutoFollowChange);
  const autoFollow = isFollowControlled ? autoFollowProp : localAutoFollow;
  const unseenCount = unseenCountProp ?? 0;

  const autoFollowRef = useRef(autoFollow);
  autoFollowRef.current = autoFollow;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  const autoScrollingRef = useRef(false);
  const pinRafRef = useRef<number | null>(null);
  const pinSeqRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const expectedScrollTopRef = useRef(0);
  const scrollTrackerRef = useRef(createScrollFollowTracker());
  const pointerPosRef = useRef<{ x: number; y: number }>({ x: -1, y: -1 });
  const lastPointerMoveMsRef = useRef(0);
  const pointerInsideRef = useRef(false);
  const pointerInOpsRef = useRef(false);

  const setAutoFollowState = useCallback(
    (next: boolean) => {
      autoFollowRef.current = next;
      if (isFollowControlled) {
        onAutoFollowChange?.(next);
      } else {
        setLocalAutoFollow(next);
      }
    },
    [isFollowControlled, onAutoFollowChange],
  );

  const cancelPinToBottom = useCallback(() => {
    pinSeqRef.current += 1;
    if (pinRafRef.current !== null) {
      cancelAnimationFrame(pinRafRef.current);
      pinRafRef.current = null;
    }
    autoScrollingRef.current = false;
  }, []);

  const pauseFollow = useCallback(() => {
    if (!autoFollowRef.current) return;
    cancelPinToBottom();
    resetScrollFollowTracker(scrollTrackerRef.current);
    setAutoFollowState(false);
  }, [cancelPinToBottom, setAutoFollowState]);

  const resumeFollow = useCallback(() => {
    if (autoFollowRef.current) return;
    resetScrollFollowTracker(scrollTrackerRef.current);
    setAutoFollowState(true);
  }, [setAutoFollowState]);

  const pinToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;

    cancelPinToBottom();
    const seq = ++pinSeqRef.current;
    autoScrollingRef.current = true;

    const snapTarget = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = snapTarget;
    lastScrollTopRef.current = el.scrollTop;
    expectedScrollTopRef.current = el.scrollTop;

    let framesLeft = 2;
    const settle = () => {
      if (pinSeqRef.current !== seq) return;
      const cur = scrollRef.current;
      if (!cur || !autoFollowRef.current) {
        pinRafRef.current = null;
        autoScrollingRef.current = false;
        return;
      }
      const target = Math.max(0, cur.scrollHeight - cur.clientHeight);
      if (Math.abs(cur.scrollTop - target) > 0.5) {
        cur.scrollTop = target;
      }
      lastScrollTopRef.current = cur.scrollTop;
      expectedScrollTopRef.current = cur.scrollTop;
      framesLeft -= 1;
      if (framesLeft > 0) {
        pinRafRef.current = requestAnimationFrame(settle);
      } else {
        pinRafRef.current = null;
        autoScrollingRef.current = false;
      }
    };
    pinRafRef.current = requestAnimationFrame(settle);
  }, [cancelPinToBottom]);

  useEffect(() => {
    if (searchQuery) setSearchOpen(true);
  }, [searchQuery]);

  useEffect(() => {
    if (!focusSearchToken) return;
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, [focusSearchToken]);

  useEffect(() => {
    resetScrollFollowTracker(scrollTrackerRef.current);
    if (!isFollowControlled) {
      setLocalAutoFollow(true);
    }
    setMatchCursor(0);
    setExpandedSeqs(new Set());
    return () => cancelPinToBottom();
  }, [viewKey, isFollowControlled, cancelPinToBottom]);

  // Never stay stuck in paused-follow when the pane has no buffered messages to hold on screen;
  // otherwise empty-state unmounts the scroll host & jump-to-bottom pill, deadlocking live updates.
  useEffect(() => {
    if (messages.length === 0) {
      if (!autoFollow) {
        resumeFollow();
      }
      setExpandedSeqs((prev) => (prev.size > 0 ? new Set() : prev));
    }
  }, [messages.length, autoFollow, resumeFollow]);

  const handleToggleExpand = useCallback(
    (seq: number) => {
      setExpandedSeqs((prev) => {
        const next = new Set(prev);
        if (next.has(seq)) {
          next.delete(seq);
        } else {
          next.add(seq);
          // Freeze live stream when user explicitly expands a long message so it never jumps away
          pauseFollow();
        }
        return next;
      });
    },
    [pauseFollow],
  );

  const qLower = searchQuery.trim().toLowerCase();

  const displayed = useMemo(() => {
    if (!qLower || !filterOnly) return messages;
    return messages.filter(
      (m) =>
        m.payload.toLowerCase().includes(qLower) ||
        m.subtopic.toLowerCase().includes(qLower) ||
        m.topic.toLowerCase().includes(qLower),
    );
  }, [messages, qLower, filterOnly]);

  const matchIndices = useMemo(() => {
    if (!qLower) return [];
    const out: number[] = [];
    for (let i = 0; i < displayed.length; i += 1) {
      const m = displayed[i];
      if (
        m.payload.toLowerCase().includes(qLower) ||
        m.subtopic.toLowerCase().includes(qLower) ||
        m.topic.toLowerCase().includes(qLower)
      ) {
        out.push(i);
      }
    }
    return out;
  }, [displayed, qLower]);

  useEffect(() => {
    if (matchIndices.length === 0) {
      setMatchCursor(0);
    } else if (matchCursor >= matchIndices.length) {
      setMatchCursor(matchIndices.length - 1);
    }
  }, [matchIndices.length, matchCursor]);

  const activeMatchSeq =
    qLower && matchIndices.length > 0
      ? displayed[matchIndices[Math.min(matchCursor, matchIndices.length - 1)]]?.seq ?? null
      : null;

  const prevByIndex = useMemo(() => {
    if (!diffEnabled) return null;
    const out: Array<{ payload: string; seq: number } | null> = new Array(displayed.length).fill(null);
    const lastByKey = new Map<string, { payload: string; seq: number }>();
    for (let i = 0; i < displayed.length; i += 1) {
      const m = displayed[i];
      const k = `${m.groupId}\0${m.subtopic}`;
      out[i] = lastByKey.get(k) ?? null;
      lastByKey.set(k, { payload: m.payload, seq: m.seq });
    }
    return out;
  }, [displayed, diffEnabled]);

  const effectiveFoldMode = normalizeMqttJsonFoldMode(jsonFoldMode);

  const estimateRowSize = useCallback(
    (index: number) => {
      const m = displayed[index];
      if (!m) return entryChromeHeight + lineHeight;
      const isExpanded = expandedSeqs.has(m.seq);
      const smartFoldFields = prettyJson && effectiveFoldMode === "smart" && !isExpanded;
      const lineLimit = getMqttLineFoldLimit(effectiveFoldMode);
      const entry = getFormattedPayloadCached(
        `${m.seq}:${m.payload.length}`,
        m.payload,
        m.isBinary,
        prettyJson,
        smartFoldFields,
      );
      const isTruncated = Boolean(m.payloadTruncated);
      const isFieldFolded = !isExpanded && entry.foldedFields.length > 0;
      const isLineFolded = !isExpanded && entry.lines.length > lineLimit;
      const hasFoldBar = isTruncated || isExpanded || isFieldFolded || isLineFolded;
      const visibleCount = isLineFolded ? lineLimit : entry.lines.length;
      return (
        entryChromeHeight +
        visibleCount * lineHeight +
        (hasFoldBar ? MQTT_COLLAPSED_BAR_HEIGHT : 0)
      );
    },
    [displayed, prettyJson, effectiveFoldMode, lineHeight, entryChromeHeight, expandedSeqs],
  );

  const virtualizer = useVirtualizer({
    count: displayed.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => displayed[index]?.seq ?? index,
    estimateSize: estimateRowSize,
    overscan: 4,
    paddingStart: 4,
    paddingEnd: 32,
    scrollPaddingEnd: 32,
    useAnimationFrameWithResizeObserver: false,
    useFlushSync: false,
  });

  // Pixel-lock viewport when paused/reading above: ONLY adjust scrollOffset for measured size
  // deltas strictly above the current viewport; never fight bottom-follow pinning.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (autoFollowRef.current) return false;
    return item.start < (instance.scrollOffset ?? 0);
  };

  useEffect(() => {
    virtualizer.measure();
  }, [prettyJson, effectiveFoldMode, lineHeight, entryChromeHeight, virtualizer]);

  const stepMatch = (delta: number) => {
    if (matchIndices.length === 0) return;
    const next = (matchCursor + delta + matchIndices.length) % matchIndices.length;
    setMatchCursor(next);
    pauseFollow();
    virtualizer.scrollToIndex(matchIndices[next], { align: "center" });
  };

  const hasFeed = hasBroker && hasSubscriptions && displayed.length > 0;
  const lastSeq = displayed.length > 0 ? displayed[displayed.length - 1].seq : 0;
  const totalVirtualSize = virtualizer.getTotalSize();

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!autoFollow || paused) {
      if (pointerInsideRef.current) {
        el.classList.add("is-pointer-active");
      }
    }
  }, [autoFollow, paused]);

  // Passive wheel / touch listener matching LogVirtualList: immediately freeze when scrolling up,
  // and resume when nudging downward at the true bottom.
  useEffect(() => {
    if (!hasFeed) return;
    const el = scrollRef.current;
    if (!el) return;
    let touchStartY: number | null = null;

    const onWheel = (e: WheelEvent) => {
      if (!autoFollowRef.current && e.deltaY < 0) return;
      const canScroll = el.scrollHeight > el.clientHeight + 4;
      const distFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
      const action = decideWheelFollowAction(scrollTrackerRef.current, {
        following: autoFollowRef.current,
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        distFromBottom,
        canScroll,
        now: e.timeStamp || performance.now(),
      });
      if (action === "pause") {
        pauseFollow();
      } else if (action === "resume") {
        resumeFollow();
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? null;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (touchStartY === null) return;
      const curY = e.touches[0]?.clientY;
      if (typeof curY !== "number") return;
      const canScroll = el.scrollHeight > el.clientHeight + 4;
      if (!canScroll) return;

      if (autoFollowRef.current && curY - touchStartY > 6) {
        touchStartY = null;
        pauseFollow();
      } else if (!autoFollowRef.current && touchStartY - curY > 12) {
        const distFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
        if (distFromBottom <= AT_BOTTOM_PX) {
          touchStartY = null;
          resumeFollow();
        }
      }
    };

    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
    };
  }, [viewKey, hasFeed, pauseFollow, resumeFollow]);

  // Freeze stream immediately if user starts selecting text inside this pane (even at bottom or <1 screen)
  useEffect(() => {
    if (!hasFeed) return;
    const onSelectionChange = () => {
      if (!autoFollowRef.current || pausedRef.current) return;
      const el = scrollRef.current;
      if (!el) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || sel.toString().length === 0) return;
      const anchor = sel.anchorNode;
      const focus = sel.focusNode;
      if ((anchor && el.contains(anchor)) || (focus && el.contains(focus))) {
        pauseFollow();
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [viewKey, hasFeed, pauseFollow]);

  // Synchronously snap to the true bottom BEFORE browser paint when following live output
  useLayoutEffect(() => {
    if (!hasFeed || !autoFollow || paused || displayed.length === 0) return;
    const el = scrollRef.current;
    if (!el) return;
    // Silence hover highlight only when overflowed rows actually scroll under a stationary cursor
    const isOverflowing = el.scrollHeight > el.clientHeight + 2;
    const pointerIdleMs = performance.now() - lastPointerMoveMsRef.current;
    if (isOverflowing && pointerIdleMs > 180 && !pointerInOpsRef.current) {
      el.classList.remove("is-pointer-active");
    }
    pinToBottom();
  }, [hasFeed, lastSeq, displayed.length, totalVirtualSize, autoFollow, paused, viewKey, pinToBottom]);

  const jumpToBottom = () => {
    resumeFollow();
    pinToBottom();
  };

  const handleCopyExport = () => {
    if (displayed.length === 0) return;
    const content = exportMessagesToText(displayed, "jsonl");
    onCopy(content, `${displayed.length} 条消息 (JSONL)`);
  };

  const vItems = virtualizer.getVirtualItems();
  const offsetY = vItems[0]?.start ?? 4;
  const isTailRendered =
    vItems.length > 0 && vItems[vItems.length - 1].index === displayed.length - 1;

  return (
    <section
      className={`mq-pane is-${paneKind}`}
      onMouseDown={onPaneInteract}
    >
      <div className="mq-pane-head">
        <span className={`mq-pane-title is-${paneKind}`}>
          {paneKind !== "merged" && (
            <span className={`mq-lane-pill is-${paneKind}`}>
              {getLaneShortCode(paneKind)}
            </span>
          )}
          <b>{title}</b>
        </span>

        {topicHint && (
          <button
            type="button"
            className="mq-pane-topic mono"
            title={`点击复制：${topicHint}`}
            onClick={() => onCopy(topicHint, "Topic")}
          >
            {topicHint}
          </button>
        )}

        {mutedCount > 0 && (
          <button
            type="button"
            className="mq-muted-pill"
            onClick={onClearMuted}
            title="点击恢复当前栏全部被静音的子话题"
          >
            静音 {mutedCount} · 恢复
          </button>
        )}

        <div className="mq-pane-ops">
          {searchOpen ? (
            <div className="mq-pane-search">
              <Search className="ic xs" />
              <input
                ref={searchInputRef}
                autoFocus
                value={searchQuery}
                onChange={(e) => onSearchChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    onSearchChange("");
                    setSearchOpen(false);
                  } else if (e.key === "Enter" && matchIndices.length > 0) {
                    e.preventDefault();
                    stepMatch(e.shiftKey ? -1 : 1);
                  }
                }}
                placeholder="搜索内容 / 子话题…"
              />
              {qLower && (
                <>
                  <span className="mq-search-cnt mono">
                    {matchIndices.length > 0 ? `${matchCursor + 1}/${matchIndices.length}` : "0"}
                  </span>
                  <button
                    type="button"
                    className="mini"
                    disabled={matchIndices.length === 0}
                    title="上一条匹配 (Shift+Enter)"
                    onClick={() => stepMatch(-1)}
                  >
                    <ChevronUp className="ic xs" />
                  </button>
                  <button
                    type="button"
                    className="mini"
                    disabled={matchIndices.length === 0}
                    title="下一条匹配 (Enter)"
                    onClick={() => stepMatch(1)}
                  >
                    <ChevronDown className="ic xs" />
                  </button>
                </>
              )}
              <button
                type="button"
                className={`mini ${filterOnly ? "is-on" : ""}`}
                title={filterOnly ? "当前仅显示匹配消息（点击切回上下文高亮）" : "仅过滤显示匹配消息"}
                onClick={() => setFilterOnly((v) => !v)}
              >
                <Filter className="ic xs" />
              </button>
              <button
                type="button"
                className="mini"
                onClick={() => {
                  onSearchChange("");
                  setSearchOpen(false);
                }}
              >
                <X className="ic xs" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="mq-pbtn"
              title="搜索当前栏 (⌘F)"
              onClick={() => setSearchOpen(true)}
            >
              <Search className="ic xs" />
            </button>
          )}

          {totalCount > 0 && (
            <span className="mq-pane-stat mono" title={`已缓冲 ${bufferedCount} / 累计 ${totalCount}`}>
              {totalCount}
            </span>
          )}

          <button
            ref={exportBtnRef}
            type="button"
            className={`mq-pbtn ${exportMenuOpen ? "is-on" : ""}`}
            disabled={displayed.length === 0}
            title="导出当前栏历史消息（保存文件或复制）"
            onClick={() => setExportMenuOpen((v) => !v)}
          >
            <Download className="ic xs" />
          </button>

          <Popover
            open={exportMenuOpen}
            anchorRef={exportBtnRef}
            onClose={() => setExportMenuOpen(false)}
            width={196}
            align="right"
          >
            <div className="mq-sub-menu">
              {onExportFile && (
                <>
                  <button
                    type="button"
                    className="pop-item"
                    onClick={() => {
                      setExportMenuOpen(false);
                      onExportFile("log", displayed);
                    }}
                  >
                    <FileText className="ic xs" />
                    <span>保存为可读日志 (.log)</span>
                  </button>
                  <button
                    type="button"
                    className="pop-item"
                    onClick={() => {
                      setExportMenuOpen(false);
                      onExportFile("jsonl", displayed);
                    }}
                  >
                    <FileJson className="ic xs" />
                    <span>保存为 JSONL (.jsonl)</span>
                  </button>
                  <div className="mq-menu-sep" />
                </>
              )}
              <button
                type="button"
                className="pop-item"
                onClick={() => {
                  setExportMenuOpen(false);
                  handleCopyExport();
                }}
              >
                <Copy className="ic xs" />
                <span>复制可见消息 (JSONL)</span>
              </button>
            </div>
          </Popover>

          {canSolo && onToggleSolo && (
            <button
              type="button"
              className="mq-pbtn"
              title={isSolo ? "恢复双栏对照" : "全宽单看此栏"}
              onClick={onToggleSolo}
            >
              {isSolo ? <Minimize2 className="ic xs" /> : <Maximize2 className="ic xs" />}
            </button>
          )}

          <button
            type="button"
            className="mq-pbtn"
            disabled={bufferedCount === 0}
            title="清空此栏缓冲"
            onClick={onClearMessages}
          >
            <Trash2 className="ic xs" />
          </button>
        </div>
      </div>

      {pinnedItems.length > 0 && (
        <div className="mq-pin-stack">
          {pinnedItems.map((item) => (
            <div
              key={item.key}
              className="mq-pin-row"
              onClick={() => onSelectPinnedItem(item.groupId, item.subtopic)}
              title="点击查看此子话题历史记录"
            >
              <span className="mq-pin-bar" aria-hidden="true" />
              <span className="mq-pin-name mono">{item.subtopic}</span>
              <span className="mq-pin-time mono">
                {item.lastTsMs ? formatMqttDateTime(item.lastTsMs) : "等待中"}
              </span>
              <span className="mq-pin-prev mono">{item.preview || "—"}</span>
              <button
                type="button"
                className="mq-pin-off"
                title="取消置顶（放回消息流）"
                onClick={(e) => {
                  e.stopPropagation();
                  onUnpinItem(item.groupId, item.subtopic);
                }}
              >
                <PinOff className="ic xs" />
                <span>放回</span>
              </button>
            </div>
          ))}
        </div>
      )}

      {!hasFeed ? (
        <MqttPaneEmptyState
          paneKind={paneKind}
          title={title}
          hasBroker={hasBroker}
          hasSubscriptions={hasSubscriptions}
          connected={connected}
          searchQuery={searchQuery}
          canCloneFromOtherDevice={canCloneFromOtherDevice}
          onOpenBrokerModal={onOpenBrokerModal}
          onOpenCloneModal={onOpenCloneModal}
          onQuickAddTopic={onQuickAddTopic}
        />
      ) : (
        <div className="mq-feed-host">
          <div
            ref={scrollRef}
            className="mq-feed-scroll"
            onPointerEnter={(e) => {
              pointerInsideRef.current = true;
              pointerPosRef.current = { x: e.clientX, y: e.clientY };
              if (!autoFollow || paused) {
                e.currentTarget.classList.add("is-pointer-active");
              }
            }}
            onPointerMove={(e) => {
              pointerInsideRef.current = true;
              const targetEl = e.target as HTMLElement | null;
              pointerInOpsRef.current = Boolean(targetEl?.closest(".mq-e-ops"));
              const dx = Math.abs(e.clientX - pointerPosRef.current.x);
              const dy = Math.abs(e.clientY - pointerPosRef.current.y);
              if (dx + dy >= 2) {
                pointerPosRef.current = { x: e.clientX, y: e.clientY };
                lastPointerMoveMsRef.current = performance.now();
                e.currentTarget.classList.add("is-pointer-active");
              }
            }}
            onPointerLeave={(e) => {
              pointerInsideRef.current = false;
              pointerInOpsRef.current = false;
              pointerPosRef.current = { x: -1, y: -1 };
              e.currentTarget.classList.remove("is-pointer-active");
            }}
            onScroll={(e) => {
              const el = e.currentTarget;
              const prevTop = lastScrollTopRef.current;
              const curTop = el.scrollTop;
              lastScrollTopRef.current = curTop;

              // Zero DOM layout reads when already paused and scrolling upward
              if (!autoScrollingRef.current && !autoFollowRef.current && curTop <= prevTop) {
                return;
              }

              const canScroll = el.scrollHeight > el.clientHeight + 4;
              const distFromBottom = Math.max(0, el.scrollHeight - curTop - el.clientHeight);
              const action = decideScrollEventAction(scrollTrackerRef.current, {
                following: autoFollowRef.current,
                autoScrolling: autoScrollingRef.current,
                curTop,
                prevTop,
                expectedScrollTop: expectedScrollTopRef.current,
                distFromBottom,
                canScroll,
              });

              if (action === "pause") {
                pauseFollow();
              } else if (action === "resume") {
                resumeFollow();
              }
            }}
          >
            <div
              style={{
                height: `${totalVirtualSize}px`,
                position: "relative",
                width: "100%",
              }}
            >
              <div
                className="mq-feed-flow"
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  paddingBottom: isTailRendered ? "32px" : undefined,
                  transform: `translate3d(0, ${offsetY}px, 0)`,
                }}
              >
                {vItems.map((vRow) => {
                  const msg = displayed[vRow.index];
                  const prev = prevByIndex ? prevByIndex[vRow.index] : null;
                  return (
                    <MqttLogEntryRow
                      key={vRow.key}
                      index={vRow.index}
                      msg={msg}
                      prevPayload={prev?.payload ?? null}
                      prevSeq={prev?.seq ?? null}
                      showLaneBadge={paneKind === "merged"}
                      prettyJson={prettyJson}
                      jsonFoldMode={effectiveFoldMode}
                      diffEnabled={diffEnabled}
                      searchQuery={searchQuery}
                      isSearchCurrent={activeMatchSeq === msg.seq}
                      isAnchor={anchorSeq === msg.seq}
                      isLinked={correlatedSeqs.has(msg.seq)}
                      isExpanded={expandedSeqs.has(msg.seq)}
                      measureElement={virtualizer.measureElement}
                      onToggleExpand={handleToggleExpand}
                      onChangeJsonFoldMode={onChangeJsonFoldMode}
                      onInspectFull={onInspectFull}
                      onSelectAnchor={onSelectAnchor}
                      onCopy={onCopy}
                      onCopyMessage={onCopyMessage}
                      onResend={onResend}
                    />
                  );
                })}
              </div>
            </div>
          </div>

          {(!autoFollow || paused) && (
            <button type="button" className="newpill show" onClick={jumpToBottom}>
              {paused ? <Pause className="ic xs" /> : <ArrowDown className="ic xs" />}
              <span>
                {paused
                  ? "已暂停刷新 · 滚到底部"
                  : unseenCount > 0
                    ? `+${unseenCount} 条新消息 · 跳至最新`
                    : "回到底部跟随最新"}
              </span>
            </button>
          )}
        </div>
      )}
    </section>
  );
}
