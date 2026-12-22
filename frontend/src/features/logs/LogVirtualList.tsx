import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { ArrowUp, Braces, Code2 } from "lucide-react";
import { type CompiledHighlightRule, findHighlightSpans } from "../../core/highlight";
import { extractJsonFragments, hasJsonFragments } from "../../core/logJson";
import {
  type ExtractedXmlBlock,
  type LogLineAccessor,
  detectXmlBadgeAtRow,
  extractXmlBlockAtRow,
  findHttpUrlSpans,
  hasInlineXmlSyntax,
  tokenizeXmlInlineSpans,
} from "../../core/logXml";
import { PrettyJsonBlock, PrettyXmlBlock } from "./LogStructuredPreview";
import {
  estimateLogRowHeight,
  estimateLogRowWidthPx,
  measureMonospaceCharWidth,
} from "../../core/logMetrics";
import {
  AT_BOTTOM_PX,
  createScrollFollowTracker,
  decideScrollEventAction,
  decideWheelFollowAction,
  resetScrollFollowTracker,
} from "../../core/logScrollFollow";
import { formatBytes } from "../../core/runtimeHelpers";

const LEADING_TS_RE =
  /^(\[?\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?\]?|\[\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?\]|\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s*/;

const LOG_PADDING_TOP = 8;
const LOG_PADDING_BOTTOM = 28;

function renderDecoratedLine(
  raw: string,
  query: string,
  compiledRules: CompiledHighlightRule[],
): JSX.Element {
  // Preserve blank lines at full 1-line height even when line-number gutter is hidden
  if (raw.length === 0) {
    return (
      <span className="ll-body">
        <span className="ll-msg">{"\u00a0"}</span>
      </span>
    );
  }

  const tsMatch = LEADING_TS_RE.exec(raw);
  const tsPart = tsMatch ? tsMatch[0] : "";
  const body = tsMatch ? raw.slice(tsPart.length) : raw;

  const merged = findHighlightSpans(body, query, compiledRules);
  const xmlSpans = hasInlineXmlSyntax(body) ? tokenizeXmlInlineSpans(body) : null;
  const urlSpans = findHttpUrlSpans(body);

  if (merged.length === 0 && (!xmlSpans || xmlSpans.length === 0) && urlSpans.length === 0) {
    return (
      <span className="ll-body">
        {tsPart && <span className="ll-ts">{tsPart}</span>}
        <span className="ll-msg">{body || "\u00a0"}</span>
      </span>
    );
  }

  // Fast path: highlight spans only (no XML syntax or URLs on this line)
  if ((!xmlSpans || xmlSpans.length === 0) && urlSpans.length === 0) {
    const nodes: Array<string | JSX.Element> = [];
    let pos = 0;
    merged.forEach((sp, i) => {
      if (sp.start > pos) nodes.push(body.slice(pos, sp.start));
      nodes.push(
        <mark key={i} className={sp.cls}>
          {body.slice(sp.start, sp.end)}
        </mark>,
      );
      pos = sp.end;
    });
    if (pos < body.length) nodes.push(body.slice(pos));

    return (
      <span className="ll-body">
        {tsPart && <span className="ll-ts">{tsPart}</span>}
        <span className="ll-msg">{nodes}</span>
      </span>
    );
  }

  // Layered composition: merge highlight marks, XML syntax tokens, and HTTP(S) URLs cleanly
  const cuts = new Set<number>([0, body.length]);
  for (const sp of merged) {
    cuts.add(sp.start);
    cuts.add(sp.end);
  }
  if (xmlSpans) {
    for (const sp of xmlSpans) {
      cuts.add(sp.start);
      cuts.add(sp.end);
    }
  }
  for (const sp of urlSpans) {
    cuts.add(sp.start);
    cuts.add(sp.end);
  }
  const points = Array.from(cuts).sort((a, b) => a - b);

  const nodes: Array<string | JSX.Element> = [];
  let hlIdx = 0;
  let xmlIdx = 0;
  let urlIdx = 0;

  for (let i = 0; i < points.length - 1; i++) {
    const segStart = points[i];
    const segEnd = points[i + 1];
    if (segEnd <= segStart) continue;

    while (hlIdx < merged.length && merged[hlIdx].end <= segStart) hlIdx += 1;
    const hl =
      hlIdx < merged.length && merged[hlIdx].start <= segStart && merged[hlIdx].end >= segEnd
        ? merged[hlIdx]
        : null;

    let xml: { kind: string } | null = null;
    if (xmlSpans) {
      while (xmlIdx < xmlSpans.length && xmlSpans[xmlIdx].end <= segStart) xmlIdx += 1;
      if (
        xmlIdx < xmlSpans.length &&
        xmlSpans[xmlIdx].start <= segStart &&
        xmlSpans[xmlIdx].end >= segEnd
      ) {
        xml = xmlSpans[xmlIdx];
      }
    }

    while (urlIdx < urlSpans.length && urlSpans[urlIdx].end <= segStart) urlIdx += 1;
    const url =
      urlIdx < urlSpans.length && urlSpans[urlIdx].start <= segStart && urlSpans[urlIdx].end >= segEnd
        ? urlSpans[urlIdx]
        : null;

    const chunk = body.slice(segStart, segEnd);
    if (hl) {
      nodes.push(
        <mark
          key={i}
          className={url ? `${hl.cls} ll-url` : hl.cls}
          data-url={url?.url}
          title={url ? `${url.url}\n按住 ⌘/Ctrl 点击打开，或右键复制/打开` : undefined}
        >
          {chunk}
        </mark>,
      );
    } else if (url) {
      nodes.push(
        <span
          key={i}
          className={xml ? `xt-${xml.kind} ll-url` : "ll-url"}
          data-url={url.url}
          title={`${url.url}\n按住 ⌘/Ctrl 点击打开，或右键复制/打开`}
        >
          {chunk}
        </span>,
      );
    } else if (xml) {
      nodes.push(
        <span key={i} className={`xt-${xml.kind}`}>
          {chunk}
        </span>,
      );
    } else {
      nodes.push(chunk);
    }
  }

  return (
    <span className="ll-body">
      {tsPart && <span className="ll-ts">{tsPart}</span>}
      <span className="ll-msg">{nodes}</span>
    </span>
  );
}

interface LogRowProps {
  index: number;
  lineNo: number;
  text: string;
  query: string;
  compiledRules: CompiledHighlightRule[];
  showLineNumbers: boolean;
  isCurMatch: boolean;
  isSelected: boolean;
  isSynced: boolean;
  isJsonOpen: boolean;
  xmlBadge: string | null;
  isXmlOpen: boolean;
  xmlRaw: string | null;
  xmlSummary: string | null;
  xmlRootTag: string | null;
  xmlLineCount: number;
  xmlMultiLine: boolean;
  xmlClosed: boolean;
  xmlTruncated: boolean;
  needsMeasure: boolean;
  measureElement: (node: HTMLDivElement | null) => void;
  onRowMouseDown: (index: number, e: React.MouseEvent<HTMLDivElement>) => void;
  onRowClick: (index: number, e: React.MouseEvent<HTMLDivElement>) => void;
  onRowContextMenu: (index: number, e: React.MouseEvent<HTMLDivElement>) => void;
  onToggleJson: (lineNo: number) => void;
  onToggleXml: (lineNo: number) => void;
  onCopyStructured: (text: string, label?: string) => void;
  onOpenExternalUrl: (url: string) => void;
}

const LogRow = memo(function LogRow({
  index,
  lineNo,
  text,
  query,
  compiledRules,
  showLineNumbers,
  isCurMatch,
  isSelected,
  isSynced,
  isJsonOpen,
  xmlBadge,
  isXmlOpen,
  xmlRaw,
  xmlSummary,
  xmlRootTag,
  xmlLineCount,
  xmlMultiLine,
  xmlClosed,
  xmlTruncated,
  needsMeasure,
  measureElement,
  onRowMouseDown,
  onRowClick,
  onRowContextMenu,
  onToggleJson,
  onToggleXml,
  onCopyStructured,
  onOpenExternalUrl,
}: LogRowProps) {
  const decorated = useMemo(
    () => renderDecoratedLine(text, query, compiledRules),
    [text, query, compiledRules],
  );
  const hasJson = useMemo(() => hasJsonFragments(text), [text]);
  const jsonFrags = useMemo(
    () => (isJsonOpen && hasJson ? extractJsonFragments(text) : null),
    [isJsonOpen, hasJson, text],
  );
  const xmlBlock = useMemo<ExtractedXmlBlock | null>(() => {
    if (!isXmlOpen || !xmlRaw || !xmlSummary) return null;
    return {
      raw: xmlRaw,
      summary: xmlSummary,
      rootTag: xmlRootTag,
      lineCount: xmlLineCount,
      multiLine: xmlMultiLine,
      closed: xmlClosed,
      truncated: xmlTruncated,
    };
  }, [isXmlOpen, xmlRaw, xmlSummary, xmlRootTag, xmlLineCount, xmlMultiLine, xmlClosed, xmlTruncated]);

  const hasXml = xmlBadge !== null;
  const hasStructured = hasJson || hasXml;
  const anyOpen = isJsonOpen || isXmlOpen;

  return (
    <div
      data-index={index}
      ref={needsMeasure ? measureElement : undefined}
      className={`ll-item ${hasJson ? "has-json" : ""} ${hasXml ? "has-xml" : ""} ${
        isCurMatch ? "is-cur-match" : ""
      } ${isSelected ? "is-sel" : ""} ${isSynced ? "is-sync is-flash" : ""}`}
    >
      <div
        className={`ll ${showLineNumbers ? "" : "no-gutter"}`}
        onMouseDown={(e) => onRowMouseDown(index, e)}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey) {
            const urlEl = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-url]");
            const url = urlEl?.dataset.url;
            if (url) {
              e.preventDefault();
              e.stopPropagation();
              onOpenExternalUrl(url);
              return;
            }
          }
          onRowClick(index, e);
        }}
        onContextMenu={(e) => onRowContextMenu(index, e)}
      >
        {showLineNumbers && (
          <span className="ll-g" title="按住行号上下拖动可多选整行">
            {lineNo}
          </span>
        )}
        {decorated}

        {hasStructured && (
          <span
            className={`ll-inline-ops ${anyOpen ? "is-open" : ""}`}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            {hasJson && (
              <button
                type="button"
                className={`ll-json-btn ${isJsonOpen ? "is-on" : ""}`}
                title={isJsonOpen ? "收起格式化 JSON" : "展开格式化 JSON 预览"}
                onClick={() => onToggleJson(lineNo)}
              >
                <Braces className="ic xs" />
                <span>{isJsonOpen ? "收起" : "JSON"}</span>
              </button>
            )}
            {hasXml && (
              <button
                type="button"
                className={`ll-json-btn ll-xml-btn ${isXmlOpen ? "is-on" : ""}`}
                title={isXmlOpen ? "收起格式化 XML" : "展开格式化 XML 预览"}
                onClick={() => onToggleXml(lineNo)}
              >
                <Code2 className="ic xs" />
                <span>{isXmlOpen ? "收起" : xmlBadge}</span>
              </button>
            )}
          </span>
        )}
      </div>

      {isJsonOpen && jsonFrags && jsonFrags.length > 0 && (
        <PrettyJsonBlock
          fragments={jsonFrags}
          onCopy={onCopyStructured}
          onOpenUrl={onOpenExternalUrl}
        />
      )}
      {xmlBlock && (
        <PrettyXmlBlock
          block={xmlBlock}
          onCopy={onCopyStructured}
          onOpenUrl={onOpenExternalUrl}
        />
      )}
    </div>
  );
});

export interface LogVirtualListHandle {
  scrollToIndex: (index: number, align?: "start" | "center" | "end") => void;
  jumpToBottom: () => void;
  pauseProgrammatically: () => void;
  getScrollElement: () => HTMLDivElement | null;
}

export interface LogVirtualListProps {
  tabKey: string;
  isGz: boolean;
  loading: boolean;
  loadingEarlier: boolean;
  error: string | null;
  truncatedBefore: boolean;
  startOffset: number;
  lastUpdatedAt: string | null;
  headTrimSeq: number;
  headTrimCount: number;
  baseLineSeq: number;
  rawLines: string[];
  filteredRows: Array<{ lineNo: number; text: string }> | null;
  displayedCount: number;
  follow: boolean;
  wrap: boolean;
  query: string;
  compiledRules: CompiledHighlightRule[];
  fontSize: number;
  monoFont: string;
  logFontWeight: number;
  lineHeightPx: number;
  rowHeightPx: number;
  showLineNumbers: boolean;
  activeMatchRow: number;
  selRange: { startIdx: number; endIdx: number } | null;
  syncedRowIdx: number | null;
  expandedJsonLines: Set<number>;
  expandedXmlLines: Set<number>;
  onPauseFollow: () => void;
  onResumeFollow: () => void;
  onRemainingBelowChange: (remaining: number) => void;
  onLoadEarlier: (chunkBytes: number, jumpToTop: boolean) => void;
  onRowMouseDown: (index: number, e: React.MouseEvent<HTMLDivElement>) => void;
  onRowClick: (index: number, e: React.MouseEvent<HTMLDivElement>) => void;
  onRowContextMenu: (index: number, e: React.MouseEvent<HTMLDivElement>) => void;
  onToggleJson: (lineNo: number) => void;
  onToggleXml: (lineNo: number) => void;
  onCopyStructured: (text: string, label?: string) => void;
  onOpenExternalUrl: (url: string) => void;
}

/**
 * Isolated virtualized log viewport (VS Code `ViewLines` pattern):
 * scrolling only re-renders this focused component — never the toolbar, popovers,
 * minimap, or runtime status subscriptions in `LogPane`.
 */
export const LogVirtualList = memo(
  forwardRef<LogVirtualListHandle, LogVirtualListProps>(function LogVirtualList(
    {
      tabKey,
      isGz,
      loading,
      loadingEarlier,
      error,
      truncatedBefore,
      startOffset,
      lastUpdatedAt,
      headTrimSeq,
      headTrimCount,
      baseLineSeq,
      rawLines,
      filteredRows,
      displayedCount,
      follow,
      wrap,
      query,
      compiledRules,
      fontSize,
      monoFont,
      logFontWeight,
      lineHeightPx,
      rowHeightPx,
      showLineNumbers,
      activeMatchRow,
      selRange,
      syncedRowIdx,
      expandedJsonLines,
      expandedXmlLines,
      onPauseFollow,
      onResumeFollow,
      onRemainingBelowChange,
      onLoadEarlier,
      onRowMouseDown,
      onRowClick,
      onRowContextMenu,
      onToggleJson,
      onToggleXml,
      onCopyStructured,
      onOpenExternalUrl,
    },
    ref,
  ) {
    const scrollRef = useRef<HTMLDivElement>(null);
    const autoScrollingRef = useRef(false);
    const pinRafRef = useRef<number | null>(null);
    const pinSeqRef = useRef(0);
    const pendingJumpIndexRef = useRef(false);
    const lastScrollTopRef = useRef(0);
    const expectedScrollTopRef = useRef(0);
    const cachedClientHeightRef = useRef(0);
    const followRef = useRef(follow);
    const wrapRef = useRef(wrap);
    const displayedCountRef = useRef(displayedCount);
    const linesSourceRef = useRef({ rawLines, filteredRows });
    const scrollTrackerRef = useRef(createScrollFollowTracker());
    const lastHeadTrimSeqRef = useRef(0);
    const highWaterSeenIdxRef = useRef(-1);
    const lastReportedRemainingRef = useRef(-1);
    const minContentWidthRef = useRef(0);
    const [viewportWidth, setViewportWidth] = useState(0);

    followRef.current = follow;
    wrapRef.current = wrap;
    displayedCountRef.current = displayedCount;
    linesSourceRef.current = { rawLines, filteredRows };

    const charWidthPx = useMemo(
      () => measureMonospaceCharWidth(fontSize, logFontWeight),
      // Re-measure whenever font family preference, size, or weight changes
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [fontSize, logFontWeight, monoFont],
    );

    const colsPerLine = useMemo(() => {
      if (!wrap || viewportWidth <= 0) return 0;
      const gutterPx = showLineNumbers ? 58 : 14;
      const contentWidth = Math.max(80, viewportWidth - gutterPx - 24);
      return Math.max(12, Math.floor(contentWidth / charWidthPx));
    }, [wrap, viewportWidth, showLineNumbers, charWidthPx]);

    // Reset monotonic horizontal width cushion when tab or typography changes
    useEffect(() => {
      minContentWidthRef.current = 0;
    }, [tabKey, fontSize, monoFont, logFontWeight, showLineNumbers, wrap]);

    // Deterministic monospace height estimation (near-exact BEFORE mount -> eliminates wrap teleports!)
    const estimateSize = useCallback(
      (index: number) => {
        if (!wrap || colsPerLine <= 0) return rowHeightPx;
        const src = linesSourceRef.current;
        const text = src.filteredRows
          ? (src.filteredRows[index]?.text ?? "")
          : (src.rawLines[index] ?? "");
        return estimateLogRowHeight({
          text,
          wrap: true,
          lineHeightPx,
          rowHeightPx,
          colsPerLine,
        });
      },
      [wrap, colsPerLine, rowHeightPx, lineHeightPx],
    );

    // Tail-aware rangeExtractor: when following live output, pre-render the bottom window
    // on the very same React commit that appends/resets lines so useLayoutEffect's scrollTop
    // snap lands on already-mounted rows (zero blank flashes on burst updates).
    const rangeExtractor = useCallback(
      (range: Range) => {
        if (range.count <= 0) return [];
        if (follow) {
          const viewportH = cachedClientHeightRef.current || 640;
          const visibleRows = Math.max(24, Math.ceil(viewportH / rowHeightPx));
          const desiredEnd = range.count - 1;
          const desiredStart = Math.max(0, desiredEnd - visibleRows - range.overscan);
          if (range.endIndex < desiredEnd || range.startIndex > desiredEnd - visibleRows) {
            const out = new Array<number>(desiredEnd - desiredStart + 1);
            for (let i = desiredStart; i <= desiredEnd; i++) {
              out[i - desiredStart] = i;
            }
            return out;
          }
        }
        return defaultRangeExtractor(range);
      },
      [follow, rowHeightPx],
    );

    const getItemKey = useCallback(
      (index: number) =>
        filteredRows ? `f:${filteredRows[index]?.lineNo ?? index}` : baseLineSeq + index,
      [filteredRows, baseLineSeq],
    );

    const rowVirtualizer = useVirtualizer({
      count: displayedCount,
      getScrollElement: () => scrollRef.current,
      getItemKey,
      estimateSize,
      overscan: wrap ? 10 : 12,
      paddingStart: LOG_PADDING_TOP,
      paddingEnd: LOG_PADDING_BOTTOM,
      scrollPaddingEnd: LOG_PADDING_BOTTOM,
      rangeExtractor,
      // Apply ResizeObserver deltas synchronously in the same frame (never 1-frame delayed!)
      useAnimationFrameWithResizeObserver: false,
      useFlushSync: false,
    });

    // Prevent virtualizer size-delta adjustments from fighting bottom-follow pinning
    rowVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
      if (followRef.current) return false;
      return item.start < (instance.scrollOffset ?? 0);
    };

    // Re-measure only when layout-changing settings actually toggle (wrap, fontSize, gutter, tab)
    useEffect(() => {
      rowVirtualizer.measure();
    }, [wrap, rowHeightPx, showLineNumbers, tabKey, rowVirtualizer]);

    const cancelPinToBottom = useCallback(() => {
      pinSeqRef.current += 1;
      if (pinRafRef.current !== null) {
        cancelAnimationFrame(pinRafRef.current);
        pinRafRef.current = null;
      }
      autoScrollingRef.current = false;
    }, []);

    const pinToBottom = useCallback(
      (jumpIndex = false) => {
        const el = scrollRef.current;
        const count = displayedCountRef.current;
        if (!el || count === 0) return;

        cancelPinToBottom();
        const seq = ++pinSeqRef.current;
        autoScrollingRef.current = true;

        if (jumpIndex && wrapRef.current) {
          rowVirtualizer.scrollToIndex(count - 1, { align: "end" });
        }

        const snapTarget = Math.max(0, el.scrollHeight - el.clientHeight);
        el.scrollTop = snapTarget;
        lastScrollTopRef.current = el.scrollTop;
        expectedScrollTopRef.current = el.scrollTop;

        let stableFrames = 0;
        let framesLeft = jumpIndex ? 8 : wrapRef.current ? 4 : 2;

        const settle = () => {
          if (pinSeqRef.current !== seq) return;
          const cur = scrollRef.current;
          if (!cur || !followRef.current) {
            pinRafRef.current = null;
            autoScrollingRef.current = false;
            return;
          }

          const target = Math.max(0, cur.scrollHeight - cur.clientHeight);
          const gap = Math.abs(target - cur.scrollTop);
          if (gap > 1) {
            cur.scrollTop = target;
            lastScrollTopRef.current = cur.scrollTop;
            expectedScrollTopRef.current = cur.scrollTop;
            stableFrames = 0;
          } else {
            stableFrames += 1;
          }

          framesLeft -= 1;
          if (stableFrames >= (wrapRef.current || jumpIndex ? 2 : 1) || framesLeft <= 0) {
            pinRafRef.current = null;
            autoScrollingRef.current = false;
            return;
          }
          pinRafRef.current = requestAnimationFrame(settle);
        };

        pinRafRef.current = requestAnimationFrame(settle);
      },
      [cancelPinToBottom, rowVirtualizer],
    );

    useImperativeHandle(
      ref,
      () => ({
        scrollToIndex: (index, align = "center") => {
          rowVirtualizer.scrollToIndex(index, { align });
          if (wrapRef.current) {
            requestAnimationFrame(() => {
              rowVirtualizer.scrollToIndex(index, { align });
            });
          }
        },
        jumpToBottom: () => {
          const wasFollowing = followRef.current;
          followRef.current = true;
          resetScrollFollowTracker(scrollTrackerRef.current);
          highWaterSeenIdxRef.current = Math.max(0, displayedCountRef.current - 1);
          lastReportedRemainingRef.current = 0;
          onRemainingBelowChange(0);
          if (wasFollowing) {
            pinToBottom(true);
          } else {
            pendingJumpIndexRef.current = true;
          }
        },
        pauseProgrammatically: () => {
          cancelPinToBottom();
          followRef.current = false;
          resetScrollFollowTracker(scrollTrackerRef.current);
        },
        getScrollElement: () => scrollRef.current,
      }),
      [rowVirtualizer, onRemainingBelowChange, pinToBottom, cancelPinToBottom],
    );

    // ResizeObserver: track viewport width (for monospace wrap columns) & vertical bottom anchoring
    useEffect(() => {
      const el = scrollRef.current;
      if (!el || typeof ResizeObserver === "undefined") return;
      let lastW = el.clientWidth;
      let lastOffsetH = el.offsetHeight;
      cachedClientHeightRef.current = el.clientHeight;
      setViewportWidth(el.clientWidth);
      let releaseRaf = 0;
      let wrapPinRaf = 0;

      const pinBottom = () => {
        autoScrollingRef.current = true;
        const target = Math.max(0, el.scrollHeight - el.clientHeight);
        el.scrollTop = target;
        lastScrollTopRef.current = el.scrollTop;
        expectedScrollTopRef.current = el.scrollTop;
        if (releaseRaf) cancelAnimationFrame(releaseRaf);
        releaseRaf = requestAnimationFrame(() => {
          const nextTarget = Math.max(0, el.scrollHeight - el.clientHeight);
          el.scrollTop = nextTarget;
          lastScrollTopRef.current = el.scrollTop;
          expectedScrollTopRef.current = el.scrollTop;
          releaseRaf = requestAnimationFrame(() => {
            autoScrollingRef.current = false;
            releaseRaf = 0;
          });
        });
      };

      let wrapWidthTimer: number | null = null;
      const ro = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        const nextW = rect?.width ?? el.clientWidth;
        const nextOffsetH = el.offsetHeight;
        cachedClientHeightRef.current = el.clientHeight;
        const widthChanged = Math.abs(nextW - lastW) > 1;
        const verticalResize = Math.abs(nextOffsetH - lastOffsetH) >= 1;
        if (!widthChanged && !verticalResize) return;

        lastW = nextW;
        lastOffsetH = nextOffsetH;
        // viewportWidth is ONLY consumed when wrap=true; skip React re-renders during sidebar slides in unwrapped mode
        if (widthChanged && wrapRef.current) {
          const rounded = Math.round(nextW);
          if (document.body.classList.contains("layout-animating")) {
            if (wrapWidthTimer !== null) window.clearTimeout(wrapWidthTimer);
            wrapWidthTimer = window.setTimeout(() => {
              wrapWidthTimer = null;
              setViewportWidth(rounded);
            }, 140);
          } else {
            setViewportWidth(rounded);
          }
        }

        if (verticalResize && followRef.current) {
          pinBottom();
          return;
        }

        if (widthChanged && wrapRef.current && followRef.current) {
          if (wrapPinRaf) cancelAnimationFrame(wrapPinRaf);
          wrapPinRaf = requestAnimationFrame(() => {
            wrapPinRaf = 0;
            pinBottom();
          });
        }
      });
      ro.observe(el);
      return () => {
        ro.disconnect();
        if (wrapWidthTimer !== null) window.clearTimeout(wrapWidthTimer);
        if (releaseRaf) cancelAnimationFrame(releaseRaf);
        if (wrapPinRaf) cancelAnimationFrame(wrapPinRaf);
      };
    }, [tabKey]);

    // Sync viewportWidth immediately whenever user toggles wrap ON so widths changed while
    // unwrapped (sidebar slide / window resize) never leave stale wrapped line-height estimates.
    useEffect(() => {
      if (!wrap) return;
      const el = scrollRef.current;
      if (!el) return;
      const nextW = Math.round(el.clientWidth);
      if (nextW > 0) {
        setViewportWidth((prev) => (Math.abs(prev - nextW) > 1 ? nextW : prev));
      }
    }, [wrap, tabKey]);

    // Reset per-tab trackers on tab switch or unmount
    useEffect(() => {
      resetScrollFollowTracker(scrollTrackerRef.current);
      lastHeadTrimSeqRef.current = headTrimSeq;
      highWaterSeenIdxRef.current = Math.max(0, displayedCount - 1);
      lastReportedRemainingRef.current = -1;
      return () => cancelPinToBottom();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cancelPinToBottom, tabKey]);

    // Extreme hours-long paused headroom ceiling: shift scrollTop synchronously so reading stays still
    useLayoutEffect(() => {
      if (!tabKey || headTrimSeq <= lastHeadTrimSeqRef.current) return;
      lastHeadTrimSeqRef.current = headTrimSeq;
      if (followRef.current) return;
      const el = scrollRef.current;
      if (el && headTrimCount > 0) {
        const nextTop = Math.max(0, el.scrollTop - headTrimCount * rowHeightPx);
        el.scrollTop = nextTop;
        lastScrollTopRef.current = nextTop;
        highWaterSeenIdxRef.current = Math.max(0, highWaterSeenIdxRef.current - headTrimCount);
      }
    }, [headTrimSeq, headTrimCount, rowHeightPx, tabKey]);

    const totalVirtualSize = rowVirtualizer.getTotalSize();

    // Synchronously snap to the true bottom BEFORE browser paint when following live output
    useLayoutEffect(() => {
      if (!tabKey || !follow || displayedCount === 0) return;
      const shouldJump = pendingJumpIndexRef.current;
      pendingJumpIndexRef.current = false;
      pinToBottom(shouldJump);
    }, [displayedCount, lastUpdatedAt, totalVirtualSize, follow, tabKey, pinToBottom]);

    // Passive wheel / touch listener covering BOTH directions
    useEffect(() => {
      if (!tabKey) return;
      const el = scrollRef.current;
      if (!el) return;
      let touchStartY: number | null = null;

      const pauseNow = () => {
        if (!followRef.current) return;
        cancelPinToBottom();
        followRef.current = false;
        highWaterSeenIdxRef.current = Math.max(
          0,
          rowVirtualizer.range?.endIndex ?? displayedCountRef.current - 1,
        );
        onPauseFollow();
      };

      const resumeNow = () => {
        if (followRef.current) return;
        followRef.current = true;
        pendingJumpIndexRef.current = true;
        highWaterSeenIdxRef.current = Math.max(0, displayedCountRef.current - 1);
        lastReportedRemainingRef.current = 0;
        onRemainingBelowChange(0);
        onResumeFollow();
      };

      const onWheel = (e: WheelEvent) => {
        // Avoid forced layout reads when already paused and scrolling UP
        if (!followRef.current && e.deltaY < 0) return;
        const canScroll = el.scrollHeight > el.clientHeight + 4;
        const distFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
        const action = decideWheelFollowAction(scrollTrackerRef.current, {
          following: followRef.current,
          deltaX: e.deltaX,
          deltaY: e.deltaY,
          distFromBottom,
          canScroll,
          now: e.timeStamp || performance.now(),
        });
        if (action === "pause") {
          pauseNow();
        } else if (action === "resume") {
          resumeNow();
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

        if (followRef.current && curY - touchStartY > 6) {
          touchStartY = null;
          resetScrollFollowTracker(scrollTrackerRef.current);
          pauseNow();
        } else if (!followRef.current && touchStartY - curY > 12) {
          const distFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
          if (distFromBottom <= AT_BOTTOM_PX) {
            touchStartY = null;
            resetScrollFollowTracker(scrollTrackerRef.current);
            resumeNow();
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
    }, [
      tabKey,
      cancelPinToBottom,
      onPauseFollow,
      onResumeFollow,
      onRemainingBelowChange,
      rowVirtualizer,
    ]);

    // Compute virtual items and live unseen-below count cleanly on every viewport range update
    const vItems = displayedCount > 0 ? rowVirtualizer.getVirtualItems() : [];
    const visibleEndIdx = rowVirtualizer.range?.endIndex ?? -1;

    useEffect(() => {
      if (displayedCount === 0) {
        highWaterSeenIdxRef.current = -1;
        if (lastReportedRemainingRef.current !== 0) {
          lastReportedRemainingRef.current = 0;
          onRemainingBelowChange(0);
        }
        return;
      }
      if (follow) {
        highWaterSeenIdxRef.current = displayedCount - 1;
        if (lastReportedRemainingRef.current !== 0) {
          lastReportedRemainingRef.current = 0;
          onRemainingBelowChange(0);
        }
        return;
      }

      if (highWaterSeenIdxRef.current < 0) {
        highWaterSeenIdxRef.current = visibleEndIdx >= 0 ? visibleEndIdx : displayedCount - 1;
      } else if (visibleEndIdx > highWaterSeenIdxRef.current) {
        highWaterSeenIdxRef.current = Math.min(displayedCount - 1, visibleEndIdx);
      }

      const remaining = Math.max(0, displayedCount - 1 - highWaterSeenIdxRef.current);
      if (remaining !== lastReportedRemainingRef.current) {
        lastReportedRemainingRef.current = remaining;
        onRemainingBelowChange(remaining);
      }
    }, [follow, displayedCount, visibleEndIdx, onRemainingBelowChange]);

    // Update monotonic horizontal width cushion across currently mounted rows (non-wrap mode)
    if (!wrap && vItems.length > 0) {
      let peak = minContentWidthRef.current;
      for (let i = 0; i < vItems.length; i++) {
        const idx = vItems[i].index;
        const text = filteredRows ? filteredRows[idx].text : rawLines[idx];
        if (!text) continue;
        const est = estimateLogRowWidthPx({
          text,
          charWidthPx,
          showLineNumbers,
        });
        if (est > peak) peak = est;
      }
      minContentWidthRef.current = peak;
    }

    const lineAccessor = useMemo<LogLineAccessor>(
      () => ({
        length: displayedCount,
        getLine: (idx: number) =>
          filteredRows ? (filteredRows[idx]?.text ?? "") : (rawLines[idx] ?? ""),
      }),
      [displayedCount, filteredRows, rawLines],
    );

    const offsetY = vItems[0]?.start ?? LOG_PADDING_TOP;
    const isTailRendered =
      vItems.length > 0 && vItems[vItems.length - 1].index === displayedCount - 1;
    const selLo = selRange ? Math.min(selRange.startIdx, selRange.endIdx) : -1;
    const selHi = selRange ? Math.max(selRange.startIdx, selRange.endIdx) : -1;

    return (
      <div
        ref={scrollRef}
        className={`pscroll ${wrap ? "wrap" : ""}`}
        style={{
          ["--log-line-h" as string]: `${lineHeightPx}px`,
          ["--log-row-h" as string]: `${rowHeightPx}px`,
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const prevTop = lastScrollTopRef.current;
          const curTop = el.scrollTop;
          lastScrollTopRef.current = curTop;

          // Zero DOM layout reads when already paused and scrolling upward!
          if (!autoScrollingRef.current && !followRef.current && curTop <= prevTop) {
            return;
          }

          const canScroll = el.scrollHeight > el.clientHeight + 4;
          const distFromBottom = Math.max(0, el.scrollHeight - curTop - el.clientHeight);
          const action = decideScrollEventAction(scrollTrackerRef.current, {
            following: followRef.current,
            autoScrolling: autoScrollingRef.current,
            curTop,
            prevTop,
            expectedScrollTop: expectedScrollTopRef.current,
            distFromBottom,
            canScroll,
          });

          if (action === "pause") {
            cancelPinToBottom();
            followRef.current = false;
            highWaterSeenIdxRef.current = Math.max(
              0,
              rowVirtualizer.range?.endIndex ?? displayedCount - 1,
            );
            onPauseFollow();
          } else if (action === "resume") {
            followRef.current = true;
            pendingJumpIndexRef.current = true;
            highWaterSeenIdxRef.current = Math.max(0, displayedCount - 1);
            lastReportedRemainingRef.current = 0;
            onRemainingBelowChange(0);
            onResumeFollow();
          }
        }}
      >
        {loading && displayedCount === 0 ? (
          <div className="pane-note">正在读取日志末尾…</div>
        ) : error && displayedCount === 0 ? (
          <div className="pane-note">读取失败：{error}</div>
        ) : displayedCount === 0 ? (
          <div className="pane-note">
            {query ? "没有匹配当前关键词的日志行" : "日志文件暂无内容"}
          </div>
        ) : (
          <>
            {!isGz && truncatedBefore && startOffset > 0 && (
              <div className="log-earlier-bar">
                <span>
                  前方还有约 <b>{formatBytes(startOffset)}</b> 更早日志
                </span>
                <button
                  type="button"
                  className="btn xs soft"
                  disabled={loadingEarlier}
                  onClick={() => onLoadEarlier(1024 * 1024, false)}
                >
                  <ArrowUp className="ic xs" />
                  {loadingEarlier ? "正在加载…" : "加载更早 1 MB"}
                </button>
                {startOffset <= 16 * 1024 * 1024 && (
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={loadingEarlier}
                    onClick={() => onLoadEarlier(startOffset, true)}
                  >
                    加载至文件开头
                  </button>
                )}
              </div>
            )}
            <div
              className="lines"
              style={{
                height: `${totalVirtualSize}px`,
                position: "relative",
              }}
            >
              <div
                className="lines-flow"
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: wrap ? "100%" : "max-content",
                  minWidth: wrap
                    ? "100%"
                    : minContentWidthRef.current > 0
                      ? `max(100%, ${minContentWidthRef.current}px)`
                      : "100%",
                  paddingBottom: isTailRendered ? `${LOG_PADDING_BOTTOM}px` : undefined,
                  transform: `translate3d(0, ${offsetY}px, 0)`,
                }}
              >
                {vItems.map((vRow) => {
                  const rowLineNo = filteredRows
                    ? filteredRows[vRow.index].lineNo
                    : vRow.index + 1;
                  const rowText = filteredRows
                    ? filteredRows[vRow.index].text
                    : rawLines[vRow.index];
                  const isJsonOpen = expandedJsonLines.has(rowLineNo);
                  const xmlBadgeInfo = detectXmlBadgeAtRow(lineAccessor, vRow.index);
                  const xmlBadge = xmlBadgeInfo?.label ?? null;
                  const isXmlOpen = xmlBadge !== null && expandedXmlLines.has(rowLineNo);
                  const xmlBlock = isXmlOpen
                    ? extractXmlBlockAtRow(lineAccessor, vRow.index)
                    : null;
                  return (
                    <LogRow
                      key={vRow.key}
                      index={vRow.index}
                      lineNo={rowLineNo}
                      text={rowText}
                      query={query}
                      compiledRules={compiledRules}
                      showLineNumbers={showLineNumbers}
                      isCurMatch={vRow.index === activeMatchRow}
                      isSelected={
                        selRange !== null && vRow.index >= selLo && vRow.index <= selHi
                      }
                      isSynced={syncedRowIdx === vRow.index}
                      isJsonOpen={isJsonOpen}
                      xmlBadge={xmlBadge}
                      isXmlOpen={isXmlOpen}
                      xmlRaw={xmlBlock?.raw ?? null}
                      xmlSummary={xmlBlock?.summary ?? null}
                      xmlRootTag={xmlBlock?.rootTag ?? null}
                      xmlLineCount={xmlBlock?.lineCount ?? 0}
                      xmlMultiLine={xmlBlock?.multiLine ?? false}
                      xmlClosed={xmlBlock?.closed ?? true}
                      xmlTruncated={xmlBlock?.truncated ?? false}
                      needsMeasure={wrap || isJsonOpen || isXmlOpen}
                      measureElement={rowVirtualizer.measureElement}
                      onRowMouseDown={onRowMouseDown}
                      onRowClick={onRowClick}
                      onRowContextMenu={onRowContextMenu}
                      onToggleJson={onToggleJson}
                      onToggleXml={onToggleXml}
                      onCopyStructured={onCopyStructured}
                      onOpenExternalUrl={onOpenExternalUrl}
                    />
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>
    );
  }),
);
