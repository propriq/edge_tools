import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  ArrowDown,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Filter,
  Hash,
  Link2,
  Pin,
  Radio,
  Search,
  WrapText,
  X,
} from "lucide-react";
import {
  extractMqttTopicAtOffset,
  normalizeSelectedMqttTopic,
} from "../mqtt/mqttHelpers";
import { LogContextMenu, type LogContextMenuState } from "./LogContextMenu";
import { writeClipboardText } from "../../core/clipboard";
import { compileHighlightRules } from "../../core/highlight";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import {
  extractFirstHttpUrl,
  extractHttpUrlAtOffset,
  normalizeSelectedHttpUrl,
} from "../../core/logXml";
import {
  findClosestTimestampRow,
  formatSyncDelta,
  resolveTimestampNearRow,
  type ParsedLogTimestamp,
} from "../../core/logTimestamp";
import { resolveLogLiveStatus, sampleMinimapHits } from "../../core/logViewHelpers";
import { describeRuntime, formatBytes } from "../../core/runtimeHelpers";
import {
  isAppPrimaryModifier,
  isTerminalEventTarget,
} from "../../core/terminalHelpers";
import { makeLogViewKey, todayIso } from "../../store/types";
import { type LogTabMeta, useWorkbenchStore } from "../../store/useWorkbenchStore";
import { LogHighlightPopover } from "./LogHighlightPopover";
import { LogTypographyPopover } from "./LogTypographyPopover";
import { LogVirtualList, type LogVirtualListHandle } from "./LogVirtualList";

export interface LogTimestampSyncSignal {
  id: number;
  fromPaneIdx: number;
  ts: ParsedLogTimestamp;
}

interface LogPaneProps {
  ownerDeviceId: string;
  paneIdx: number;
  isFocused: boolean;
  tab: LogTabMeta | null;
  isSplit?: boolean;
  timeSyncEnabled?: boolean;
  incomingSync?: LogTimestampSyncSignal | null;
  onEmitTimeSync?: (fromPaneIdx: number, ts: ParsedLogTimestamp) => void;
}

const EMPTY_LINES: string[] = [];

export const LogPane = memo(function LogPane({
  ownerDeviceId,
  paneIdx,
  isFocused,
  tab,
  isSplit = false,
  timeSyncEnabled = true,
  incomingSync = null,
  onEmitTimeSync,
}: LogPaneProps) {
  const tabKey = tab?.key ?? "";
  const viewKey = tabKey ? makeLogViewKey(tabKey, paneIdx) : "";
  const tabDeviceId = tab?.deviceId ?? "";

  // Scoped selectors: prevent unrelated device heartbeats or background log streams from re-rendering this pane
  const tabDevice = useWorkbenchStore((s) =>
    tabDeviceId ? s.devices.find((d) => d.id === tabDeviceId) : undefined,
  );
  const rt = useWorkbenchStore((s) => (tabDeviceId ? s.runtimes[tabDeviceId] : undefined));
  const buffer = useWorkbenchStore((s) => (tabKey ? s.logBuffers[tabKey] : undefined));
  const hasActiveStream = useWorkbenchStore((s) =>
    tabKey ? Boolean(s.activeLogStreams[tabKey]) : false,
  );
  const streamStatus = useWorkbenchStore((s) =>
    tabKey ? s.logStreamStates[tabKey] : undefined,
  );
  const storedView = useWorkbenchStore((s) => (viewKey ? s.logViews[viewKey] : undefined));
  const highlightRules = useWorkbenchStore((s) => s.highlightRules);
  const fontSize = useWorkbenchStore((s) => s.prefs.fontSize);
  const monoFont = useWorkbenchStore((s) => s.monoFont);
  const logFontWeight = useWorkbenchStore((s) => s.logFontWeight);
  const defaultWrap = useWorkbenchStore((s) => s.prefs.defaultWrap);
  const showLineNumbers = useWorkbenchStore((s) => s.showLineNumbers);
  const setShowLineNumbers = useWorkbenchStore((s) => s.setShowLineNumbers);
  const explorerOpen = useWorkbenchStore((s) => s.explorerOpen);
  const platform = useWorkbenchStore((s) => s.platform);
  const toggleExplorer = useWorkbenchStore((s) => s.toggleExplorer);
  const updateLogView = useWorkbenchStore((s) => s.updateLogView);
  const loadEarlierLog = useWorkbenchStore((s) => s.loadEarlierLog);
  const upsertHighlightRule = useWorkbenchStore((s) => s.upsertHighlightRule);
  const retryDevice = useWorkbenchStore((s) => s.retryDevice);
  const restartLogStream = useWorkbenchStore((s) => s.restartLogStream);
  const toast = useWorkbenchStore((s) => s.toast);

  const [selRange, setSelRange] = useState<{ startIdx: number; endIdx: number } | null>(null);
  const [selectedMqttTopic, setSelectedMqttTopic] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<LogContextMenuState | null>(null);
  const [expandedJsonLines, setExpandedJsonLines] = useState<Set<number>>(new Set());
  const [expandedXmlLines, setExpandedXmlLines] = useState<Set<number>>(new Set());
  const [syncedRowIdx, setSyncedRowIdx] = useState<number | null>(null);
  const [syncBadge, setSyncBadge] = useState<{ text: string; tone: "ok" | "muted" } | null>(null);
  const [remainingBelow, setRemainingBelow] = useState(0);
  const [dataBeat, setDataBeat] = useState(false);
  const [recentlyActive, setRecentlyActive] = useState(false);

  const prevOffsetRef = useRef<{ tabKey: string | null; offset: number }>({
    tabKey: null,
    offset: 0,
  });
  const beatTimerRef = useRef<number | null>(null);
  const activeTimerRef = useRef<number | null>(null);

  const listRef = useRef<LogVirtualListHandle>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const lastHandledSyncIdRef = useRef(0);
  const syncTimerRef = useRef<number | null>(null);
  const selRangeRef = useRef<{ startIdx: number; endIdx: number } | null>(null);
  const dragSelRef = useRef<{
    anchorIdx: number;
    active: boolean;
    lastClientY: number;
    rafId: number | null;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const viewSourceRef = useRef<{
    rawLines: string[];
    filteredRows: Array<{ lineNo: number; text: string }> | null;
    count: number;
  }>({ rawLines: [], filteredRows: null, count: 0 });

  const view = storedView || {
    follow: true,
    unseen: 0,
    query: "",
    matchIdx: 0,
    filterOnly: false,
    wrap: defaultWrap,
  };
  selRangeRef.current = selRange;

  const rtDisplay = useMemo(() => describeRuntime(tabDevice, rt), [tabDevice, rt]);

  // Pixel-exact integer row geometry matching CSS `--log-line-h` & `--log-row-h` (zero 2px mismatch!)
  const lineHeightPx = Math.ceil(fontSize * 1.68);
  const rowHeightPx = lineHeightPx + 2; // 1px top + 1px bottom padding on .ll

  const rawLines = buffer?.lines ?? EMPTY_LINES;
  const deferredQuery = useDeferredValue(view.query);
  const qLower = deferredQuery.trim().toLowerCase();
  const compiledRules = useMemo(
    () => compileHighlightRules(highlightRules),
    [highlightRules],
  );

  // Compute matching indices and optional filtered subset with ZERO object allocations in normal mode
  const { filteredRows, matchRowIndices } = useMemo(() => {
    if (!qLower) {
      return {
        filteredRows: null as Array<{ lineNo: number; text: string }> | null,
        matchRowIndices: [] as number[],
      };
    }
    const hits: number[] = [];
    if (!view.filterOnly) {
      for (let i = 0; i < rawLines.length; i++) {
        if (rawLines[i].toLowerCase().includes(qLower)) {
          hits.push(i);
        }
      }
      return {
        filteredRows: null as Array<{ lineNo: number; text: string }> | null,
        matchRowIndices: hits,
      };
    }
    const rows: Array<{ lineNo: number; text: string }> = [];
    for (let i = 0; i < rawLines.length; i++) {
      const text = rawLines[i];
      if (text.toLowerCase().includes(qLower)) {
        hits.push(rows.length);
        rows.push({ lineNo: i + 1, text });
      }
    }
    return { filteredRows: rows, matchRowIndices: hits };
  }, [rawLines, qLower, view.filterOnly]);

  const displayedCount = filteredRows ? filteredRows.length : rawLines.length;
  viewSourceRef.current = { rawLines, filteredRows, count: displayedCount };

  const sliceDisplayedRows = useCallback((lo: number, hi: number) => {
    const src = viewSourceRef.current;
    if (src.filteredRows) {
      return src.filteredRows.slice(lo, hi + 1);
    }
    const out: Array<{ lineNo: number; text: string }> = [];
    const end = Math.min(hi, src.rawLines.length - 1);
    for (let i = Math.max(0, lo); i <= end; i++) {
      out.push({ lineNo: i + 1, text: src.rawLines[i] });
    }
    return out;
  }, []);

  const safeMatchIdx =
    matchRowIndices.length > 0
      ? ((view.matchIdx % matchRowIndices.length) + matchRowIndices.length) %
        matchRowIndices.length
      : 0;
  const activeMatchRow =
    matchRowIndices.length > 0 ? matchRowIndices[safeMatchIdx] : -1;

  useEffect(() => {
    setSelRange(null);
    setSelectedMqttTopic(null);
    setExpandedJsonLines(new Set());
    setExpandedXmlLines(new Set());
    setSyncedRowIdx(null);
    setSyncBadge(null);
    setRemainingBelow(0);
  }, [tabKey, view.filterOnly, qLower]);

  useEffect(() => {
    return () => {
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
      }
    };
  }, []);

  // Receive approximate timestamp sync signal from the opposite split pane
  useEffect(() => {
    if (!incomingSync || !isSplit || !timeSyncEnabled || !tabKey) return;
    if (incomingSync.fromPaneIdx === paneIdx) return;
    if (incomingSync.id === lastHandledSyncIdRef.current) return;
    lastHandledSyncIdRef.current = incomingSync.id;

    const src = viewSourceRef.current;
    const rows = src.filteredRows ?? src.rawLines;
    if (rows.length === 0) return;

    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }

    const match = findClosestTimestampRow(rows, incomingSync.ts);
    if (!match) {
      setSyncedRowIdx(null);
      setSyncBadge({ text: "该日志未识别到时间戳", tone: "muted" });
      syncTimerRef.current = window.setTimeout(() => {
        setSyncBadge(null);
        syncTimerRef.current = null;
      }, 2400);
      return;
    }

    listRef.current?.pauseProgrammatically();
    updateLogView(viewKey, { follow: false });
    setSyncedRowIdx(match.rowIndex);
    setSyncBadge({
      text: `${match.matchedTs.label} · ${formatSyncDelta(match.deltaMs)}`,
      tone: "ok",
    });

    listRef.current?.scrollToIndex(match.rowIndex, "center");

    syncTimerRef.current = window.setTimeout(() => {
      setSyncBadge(null);
      syncTimerRef.current = null;
    }, 3400);
  }, [incomingSync, isSplit, timeSyncEnabled, paneIdx, tabKey, viewKey, updateLogView]);

  // Detect user-selected topic string inside this log pane (zero auto-scanning; only responds to explicit text selection)
  useEffect(() => {
    const syncSelection = () => {
      const scroller = listRef.current?.getScrollElement();
      const sel = window.getSelection();
      if (!scroller || !sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectedMqttTopic(null);
        return;
      }
      const anchor = sel.anchorNode;
      if (!anchor || !scroller.contains(anchor)) {
        setSelectedMqttTopic(null);
        return;
      }
      const topic = normalizeSelectedMqttTopic(sel.toString());
      setSelectedMqttTopic(topic);
    };
    document.addEventListener("selectionchange", syncSelection);
    return () => document.removeEventListener("selectionchange", syncSelection);
  }, [tabKey]);

  // Cross-viewport multi-line drag selection with smooth edge auto-scroll
  useEffect(() => {
    const findRowIdxAtY = (clientY: number): number | null => {
      const scroller = listRef.current?.getScrollElement();
      const total = viewSourceRef.current.count;
      if (!scroller || total === 0) return null;

      const items = scroller.querySelectorAll<HTMLElement>(".ll-item[data-index]");
      if (items.length === 0) return null;

      let firstIdx = total - 1;
      let lastIdx = 0;
      let firstTop = Infinity;
      let lastBottom = -Infinity;

      for (const el of items) {
        const rect = el.getBoundingClientRect();
        const idx = Number(el.dataset.index);
        if (!Number.isFinite(idx)) continue;
        if (rect.top < firstTop) {
          firstTop = rect.top;
          firstIdx = idx;
        }
        if (rect.bottom > lastBottom) {
          lastBottom = rect.bottom;
          lastIdx = idx;
        }
        if (clientY >= rect.top && clientY <= rect.bottom) {
          return idx;
        }
      }
      if (clientY < firstTop) return firstIdx;
      return lastIdx;
    };

    const tickAutoScroll = () => {
      const ds = dragSelRef.current;
      const scroller = listRef.current?.getScrollElement();
      if (!ds || !ds.active || !scroller) {
        if (ds) ds.rafId = null;
        return;
      }
      const rect = scroller.getBoundingClientRect();
      const edge = 44;
      let speed = 0;
      if (ds.lastClientY < rect.top + edge) {
        const ratio = Math.min(1, (rect.top + edge - ds.lastClientY) / edge);
        speed = -(6 + ratio * 22);
      } else if (ds.lastClientY > rect.bottom - edge) {
        const ratio = Math.min(1, (ds.lastClientY - (rect.bottom - edge)) / edge);
        speed = 6 + ratio * 22;
      }
      if (speed !== 0) {
        scroller.scrollTop += speed;
        const hitIdx = findRowIdxAtY(ds.lastClientY);
        if (hitIdx !== null) {
          setSelRange({ startIdx: ds.anchorIdx, endIdx: hitIdx });
        }
      }
      ds.rafId = requestAnimationFrame(tickAutoScroll);
    };

    const onMouseMove = (e: MouseEvent) => {
      const ds = dragSelRef.current;
      if (!ds) return;
      ds.lastClientY = e.clientY;
      const hitIdx = findRowIdxAtY(e.clientY);
      if (hitIdx === null) return;

      if (!ds.active && hitIdx !== ds.anchorIdx) {
        ds.active = true;
        document.body.classList.add("is-selecting-logs");
        if (ds.rafId === null) {
          ds.rafId = requestAnimationFrame(tickAutoScroll);
        }
      }
      if (ds.active) {
        setSelRange({ startIdx: ds.anchorIdx, endIdx: hitIdx });
      }
    };

    const onMouseUp = () => {
      const ds = dragSelRef.current;
      if (!ds) return;
      if (ds.rafId !== null) cancelAnimationFrame(ds.rafId);
      if (ds.active) {
        suppressClickRef.current = true;
      }
      document.body.classList.remove("is-selecting-logs");
      dragSelRef.current = null;
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      document.body.classList.remove("is-selecting-logs");
    };
  }, []);

  // Intercept Cmd/Ctrl+C when a virtual multi-line range is selected (and no native inline selection exists)
  useEffect(() => {
    if (!selRange) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
      if (activeTag === "INPUT" || activeTag === "TEXTAREA") return;
      if (e.key === "Escape") {
        setSelRange(null);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
        const nativeSel = window.getSelection()?.toString() ?? "";
        if (nativeSel.length > 0) return;
        const lo = Math.min(selRange.startIdx, selRange.endIdx);
        const hi = Math.max(selRange.startIdx, selRange.endIdx);
        const rows = sliceDisplayedRows(lo, hi);
        if (rows.length === 0) return;
        e.preventDefault();
        const text = rows.map((r) => r.text).join("\n");
        void writeClipboardText(text)
          .then(() => toast("已复制选中日志", `共 ${rows.length} 行`, "ok"))
          .catch(() => toast("复制失败", "剪贴板权限受限", "warn"));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selRange, sliceDisplayedRows, toast]);

  // Cmd/Ctrl+F focuses search input in the focused log pane (prefilling short single-line selection)
  useEffect(() => {
    if (!isFocused || !tabKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isAppPrimaryModifier(e) || e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== "f") return;
      if (isTerminalEventTarget(e.target)) return;
      const state = useWorkbenchStore.getState();
      if (
        state.settingsOpen ||
        state.fleetHubOpen ||
        state.fileStudioOpen ||
        state.deviceModal.open ||
        state.editorTarget
      ) {
        return;
      }
      const input = searchRef.current;
      if (!input) return;
      e.preventDefault();
      const scroller = listRef.current?.getScrollElement();
      const sel = window.getSelection();
      if (scroller && sel && !sel.isCollapsed && sel.anchorNode && scroller.contains(sel.anchorNode)) {
        const picked = sel.toString().trim();
        if (picked.length > 0 && picked.length <= 80 && !picked.includes("\n")) {
          updateLogView(viewKey, { query: picked, matchIdx: 0 });
        }
      }
      input.focus();
      input.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFocused, tabKey, viewKey, updateLogView]);

  const toggleJsonExpand = useCallback((lineNo: number) => {
    setExpandedJsonLines((prev) => {
      const next = new Set(prev);
      if (next.has(lineNo)) next.delete(lineNo);
      else next.add(lineNo);
      return next;
    });
  }, []);

  const toggleXmlExpand = useCallback((lineNo: number) => {
    setExpandedXmlLines((prev) => {
      const next = new Set(prev);
      if (next.has(lineNo)) next.delete(lineNo);
      else next.add(lineNo);
      return next;
    });
  }, []);

  const handleCopyText = useCallback(
    async (text: string, label: string) => {
      try {
        await writeClipboardText(text);
        toast("已复制", label, "ok");
      } catch {
        toast("复制失败", "剪贴板权限受限", "warn");
      }
    },
    [toast],
  );

  const handleCopyStructured = useCallback(
    (txt: string, label = "格式化内容") => {
      void handleCopyText(txt, label);
    },
    [handleCopyText],
  );

  const handleOpenExternalUrl = useCallback(
    (url: string) => {
      if (isTauriRuntime()) {
        void api.openExternalUrl(url).catch((err) => {
          toast("打开链接失败", extractErrorMessage(err), "warn");
        });
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },
    [toast],
  );

  const openMqttWithTopic = useCallback(
    (topic: string) => {
      setSelectedMqttTopic(null);
      if (!tab?.deviceId) return;
      if (!isTauriRuntime()) {
        toast("桌面端功能", "请在 Tauri 桌面应用中添加到 MQTT 调试台", "info");
        return;
      }
      void api.openMqttWindow(tab.deviceId, topic).catch((err) => {
        toast("打开 MQTT 失败", extractErrorMessage(err), "warn");
      });
    },
    [tab?.deviceId, toast],
  );

  const handleRowMouseDown = useCallback(
    (index: number, e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      setCtxMenu(null);
      const curSel = selRangeRef.current;
      if (e.shiftKey && curSel !== null) {
        e.preventDefault();
        window.getSelection()?.removeAllRanges();
        setSelRange({ startIdx: curSel.startIdx, endIdx: index });
        return;
      }
      // Scheme 1: ONLY gutter (line-number) drag enters cross-viewport whole-row selection.
      // Dragging inside the log text body stays 100% pure native text selection so horizontal
      // topic drags never get wiped when the cursor drifts across adjacent rows.
      const inGutter = Boolean((e.target as HTMLElement | null)?.closest(".ll-g"));
      if (!inGutter) {
        dragSelRef.current = null;
        return;
      }
      e.preventDefault();
      window.getSelection()?.removeAllRanges();
      dragSelRef.current = {
        anchorIdx: index,
        active: false,
        lastClientY: e.clientY,
        rafId: null,
      };
    },
    [],
  );

  const handleRowContextMenu = useCallback(
    (index: number, e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const scroller = listRef.current?.getScrollElement();
      const sel = window.getSelection();
      const hasInlineSel =
        Boolean(scroller && sel && !sel.isCollapsed && sel.anchorNode && scroller.contains(sel.anchorNode));
      const selectedText = hasInlineSel ? (sel?.toString() ?? "") : "";

      // Priority 1: explicit selected text; Priority 2: token directly under right-click pointer
      let mqttTopic = selectedText ? normalizeSelectedMqttTopic(selectedText) : null;
      let httpUrl = selectedText ? normalizeSelectedHttpUrl(selectedText) : null;
      if (!mqttTopic || !httpUrl) {
        const bodyEl = e.currentTarget.querySelector<HTMLElement>(".ll-body");
        if (bodyEl) {
          let caretNode: Node | null = null;
          let caretOffset = 0;
          const docAny = document as Document & {
            caretRangeFromPoint?: (x: number, y: number) => globalThis.Range | null;
            caretPositionFromPoint?: (
              x: number,
              y: number,
            ) => { offsetNode: Node; offset: number } | null;
          };
          if (typeof docAny.caretRangeFromPoint === "function") {
            const range = docAny.caretRangeFromPoint(e.clientX, e.clientY);
            if (range) {
              caretNode = range.startContainer;
              caretOffset = range.startOffset;
            }
          } else if (typeof docAny.caretPositionFromPoint === "function") {
            const pos = docAny.caretPositionFromPoint(e.clientX, e.clientY);
            if (pos) {
              caretNode = pos.offsetNode;
              caretOffset = pos.offset;
            }
          }

          if (caretNode && bodyEl.contains(caretNode)) {
            // Map caret offset to the full `.ll-body` text so highlight <span> splits never break tokens
            const fullText = bodyEl.textContent ?? "";
            let totalOffset = 0;
            let matched = false;
            const walker = document.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT);
            let cur = walker.nextNode();
            while (cur) {
              if (cur === caretNode) {
                totalOffset += caretOffset;
                matched = true;
                break;
              }
              totalOffset += cur.textContent?.length ?? 0;
              cur = walker.nextNode();
            }
            if (!matched && caretNode.nodeType === Node.ELEMENT_NODE) {
              const targetChild = caretNode.childNodes[caretOffset] ?? null;
              const w2 = document.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT);
              totalOffset = 0;
              let c2 = w2.nextNode();
              while (c2) {
                if (targetChild && (c2 === targetChild || targetChild.contains(c2))) {
                  matched = true;
                  break;
                }
                totalOffset += c2.textContent?.length ?? 0;
                c2 = w2.nextNode();
              }
            }
            if (matched) {
              if (!mqttTopic) mqttTopic = extractMqttTopicAtOffset(fullText, totalOffset);
              if (!httpUrl) httpUrl = extractHttpUrlAtOffset(fullText, totalOffset);
            }
          }
        }
      }

      const src = viewSourceRef.current;
      const lineText = src.filteredRows
        ? (src.filteredRows[index]?.text ?? "")
        : (src.rawLines[index] ?? "");
      if (!httpUrl) {
        httpUrl = extractFirstHttpUrl(lineText);
      }
      const curSel = selRangeRef.current;
      const selectedLinesCount =
        curSel !== null ? Math.abs(curSel.endIdx - curSel.startIdx) + 1 : 0;

      setCtxMenu({
        x: e.clientX,
        y: e.clientY,
        mqttTopic,
        httpUrl,
        selectedText,
        selectedLinesCount,
        lineText,
      });
    },
    [],
  );

  const handleCloseCtxMenu = useCallback(() => setCtxMenu(null), []);

  const handleRowClick = useCallback(
    (index: number, e: React.MouseEvent<HTMLDivElement>) => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false;
        return;
      }
      if (e.shiftKey) return;
      const sel = window.getSelection();
      if (sel && sel.toString().length > 0) return;
      setSyncedRowIdx(null);
      setSelRange((cur) => {
        if (cur && cur.startIdx === index && cur.endIdx === index) {
          return null;
        }
        return { startIdx: index, endIdx: index };
      });
      if (isSplit && timeSyncEnabled && onEmitTimeSync) {
        const src = viewSourceRef.current;
        const ts = resolveTimestampNearRow(src.filteredRows ?? src.rawLines, index);
        if (ts) {
          onEmitTimeSync(paneIdx, ts);
        }
      }
    },
    [isSplit, timeSyncEnabled, onEmitTimeSync, paneIdx],
  );

  const handleExportLines = async (
    rows: Array<{ lineNo: number; text: string }>,
    suggestedName: string,
    okTitle: string,
  ) => {
    if (rows.length === 0) return;
    const text = rows.map((r) => r.text).join("\n") + "\n";
    if (isTauriRuntime()) {
      try {
        const dest = await save({ defaultPath: suggestedName, title: okTitle });
        if (!dest) return;
        await api.saveText({ kind: "local" }, dest, text);
        toast(okTitle, `${rows.length} 行 (${formatBytes(new Blob([text]).size)})`, "ok");
      } catch (err) {
        toast("导出失败", extractErrorMessage(err), "warn");
      }
    } else {
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = suggestedName;
      a.click();
      URL.revokeObjectURL(url);
      toast(okTitle, `共 ${rows.length} 行`, "ok");
    }
  };

  const handlePauseFollow = useCallback(() => {
    if (!viewKey) return;
    updateLogView(viewKey, { follow: false });
  }, [viewKey, updateLogView]);

  const handleResumeFollow = useCallback(() => {
    if (!viewKey) return;
    setRemainingBelow(0);
    updateLogView(viewKey, { follow: true, unseen: 0 });
  }, [viewKey, updateLogView]);

  const handleJumpToBottom = useCallback(() => {
    if (!tabKey) return;
    listRef.current?.jumpToBottom();
    setRemainingBelow(0);
    updateLogView(viewKey, { follow: true, unseen: 0 });
  }, [tabKey, viewKey, updateLogView]);

  const handleLoadEarlier = useCallback(
    async (chunkBytes: number, jumpToTop = false) => {
      if (!tab) return;
      const curBuf = useWorkbenchStore.getState().logBuffers[tab.key];
      if (!curBuf || curBuf.loadingEarlier || curBuf.startOffset <= 0) return;
      if (view.follow) {
        listRef.current?.pauseProgrammatically();
        updateLogView(viewKey, { follow: false });
      }
      const added = await loadEarlierLog(tab, chunkBytes);
      if (added > 0) {
        requestAnimationFrame(() => {
          if (jumpToTop) {
            listRef.current?.scrollToIndex(0, "start");
          } else if (!view.filterOnly && !qLower) {
            listRef.current?.scrollToIndex(added, "start");
          }
        });
      }
    },
    [tab, view.follow, view.filterOnly, qLower, viewKey, updateLogView, loadEarlierLog],
  );

  const minimapHits = useMemo(
    () => sampleMinimapHits(matchRowIndices, displayedCount, 96),
    [matchRowIndices, displayedCount],
  );

  const jumpToMatch = (nextIdx: number) => {
    if (!tabKey || matchRowIndices.length === 0) return;
    const wrapped =
      ((nextIdx % matchRowIndices.length) + matchRowIndices.length) %
      matchRowIndices.length;
    listRef.current?.pauseProgrammatically();
    updateLogView(viewKey, { matchIdx: wrapped, follow: false });
    listRef.current?.scrollToIndex(matchRowIndices[wrapped], "center");
  };

  const modKey = platform === "macos" ? "⌘" : "Ctrl+";

  // Trigger a brief, one-shot activity pulse whenever new live bytes arrive (zero idle repaint cost!)
  useEffect(() => {
    const offset = buffer?.byteOffset ?? 0;
    const prev = prevOffsetRef.current;
    if (prev.tabKey !== tabKey) {
      prevOffsetRef.current = { tabKey, offset };
      setDataBeat(false);
      setRecentlyActive(false);
      if (beatTimerRef.current !== null) {
        window.clearTimeout(beatTimerRef.current);
        beatTimerRef.current = null;
      }
      if (activeTimerRef.current !== null) {
        window.clearTimeout(activeTimerRef.current);
        activeTimerRef.current = null;
      }
      return;
    }
    if (offset !== prev.offset && !buffer?.loading) {
      prevOffsetRef.current = { tabKey, offset };
      setDataBeat(true);
      setRecentlyActive(true);
      if (beatTimerRef.current !== null) window.clearTimeout(beatTimerRef.current);
      beatTimerRef.current = window.setTimeout(() => {
        beatTimerRef.current = null;
        setDataBeat(false);
      }, 550);
      if (activeTimerRef.current !== null) window.clearTimeout(activeTimerRef.current);
      activeTimerRef.current = window.setTimeout(() => {
        activeTimerRef.current = null;
        setRecentlyActive(false);
      }, 8000);
    }
  }, [tabKey, buffer?.byteOffset, buffer?.loading]);

  useEffect(() => {
    return () => {
      if (beatTimerRef.current !== null) window.clearTimeout(beatTimerRef.current);
      if (activeTimerRef.current !== null) window.clearTimeout(activeTimerRef.current);
    };
  }, []);

  const isHistoricalDate = Boolean(
    tab?.date && /^\d{4}-\d{2}-\d{2}$/.test(tab.date) && tab.date < todayIso(),
  );

  // Live unseen count that decrements smoothly as the user scrolls down into newly appended lines
  const displayUnseen = view.follow
    ? 0
    : buffer?.pendingReset
      ? (buffer.pendingLines?.length ?? view.unseen)
      : remainingBelow;

  const liveStatus = useMemo(
    () =>
      resolveLogLiveStatus({
        isGz: Boolean(tab?.isGz),
        freshness: rt?.freshness ?? (buffer?.lines.length ? "cachedStale" : "empty"),
        syncedAt: buffer?.lastUpdatedAt ?? rt?.lastSyncedAt ?? null,
        follow: view.follow,
        unseen: displayUnseen,
        staleBanner: rtDisplay.staleBanner,
        loading: Boolean(buffer?.loading),
        hasActiveStream: isTauriRuntime() ? hasActiveStream : true,
        streamState: streamStatus?.state ?? null,
        streamMode: streamStatus?.mode ?? null,
        streamError: streamStatus?.error ?? null,
        bufferError: buffer?.error ?? null,
        isHistoricalDate,
        recentlyActive,
      }),
    [
      tab?.isGz,
      rt?.freshness,
      rt?.lastSyncedAt,
      buffer?.lines.length,
      buffer?.lastUpdatedAt,
      buffer?.loading,
      buffer?.error,
      view.follow,
      displayUnseen,
      rtDisplay.staleBanner,
      hasActiveStream,
      streamStatus?.state,
      streamStatus?.mode,
      streamStatus?.error,
      isHistoricalDate,
      recentlyActive,
    ],
  );

  if (!tab) {
    return (
      <div className="empty-stage">
        <h3>{explorerOpen ? "选择左侧日志开始查看" : "暂无打开的日志"}</h3>
        <p>
          {explorerOpen
            ? "单击左侧任意日志文件直接打开，或把文件/其他设备拖到此区域右侧并排对比。"
            : `点击左上角侧栏按钮或按 ${modKey}\\ 展开侧栏，选择日志文件后即可查看。`}
        </p>
        {!explorerOpen && (
          <button className="btn sm" onClick={toggleExplorer}>
            展开侧栏
          </button>
        )}
      </div>
    );
  }

  const isOtherDevice = tab.deviceId !== ownerDeviceId;

  return (
    <>
      <div className="ptools">
        <button
          type="button"
          className={`state-pill ${liveStatus.tone} ${liveStatus.quiet ? "is-quiet" : ""} ${
            dataBeat && liveStatus.tone === "ok" ? "is-beat" : ""
          } ${liveStatus.clickable ? "is-clickable" : ""}`}
          onClick={() => {
            if (liveStatus.action === "jumpBottom") {
              handleJumpToBottom();
            } else if (liveStatus.action === "restartStream") {
              void restartLogStream(tab);
            } else if (liveStatus.action === "reconnect") {
              void retryDevice(tab.deviceId);
            }
          }}
          title={liveStatus.title}
        >
          {liveStatus.pulse && (
            <span className="lwave" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          )}
          <span>{liveStatus.label}</span>
        </button>

        <div className={`psearch ${view.query ? "has-q" : ""}`}>
          <Search className="ic xs" />
          <input
            ref={searchRef}
            value={view.query}
            placeholder={`搜索日志… (${modKey}F)`}
            onChange={(e) =>
              updateLogView(viewKey, { query: e.target.value, matchIdx: 0 })
            }
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                jumpToMatch(e.shiftKey ? safeMatchIdx - 1 : safeMatchIdx + 1);
              } else if (e.key === "Escape") {
                updateLogView(viewKey, { query: "", filterOnly: false, matchIdx: 0 });
                e.currentTarget.blur();
              }
            }}
          />
          {view.query && (
            <>
              <span className="q-n">
                {matchRowIndices.length > 0
                  ? `${safeMatchIdx + 1}/${matchRowIndices.length}`
                  : "0/0"}
              </span>
              <button
                type="button"
                className="mini-tog"
                disabled={matchRowIndices.length === 0}
                title="上一处 (Shift+Enter)"
                onClick={() => jumpToMatch(safeMatchIdx - 1)}
              >
                <ChevronUp className="ic xs" />
              </button>
              <button
                type="button"
                className="mini-tog"
                disabled={matchRowIndices.length === 0}
                title="下一处 (Enter)"
                onClick={() => jumpToMatch(safeMatchIdx + 1)}
              >
                <ChevronDown className="ic xs" />
              </button>
              <button
                type="button"
                className={`mini-tog ${view.filterOnly ? "is-on" : ""}`}
                title="仅显示匹配行"
                onClick={() => updateLogView(viewKey, { filterOnly: !view.filterOnly })}
              >
                <Filter className="ic xs" />
              </button>
              {view.filterOnly && displayedCount > 0 && (
                <button
                  type="button"
                  className="mini-tog"
                  title={`导出当前筛选结果 (${displayedCount} 行)`}
                  onClick={() => {
                    const base = tab.name.replace(/\.gz$/i, "");
                    void handleExportLines(
                      sliceDisplayedRows(0, displayedCount - 1),
                      `${base}-filtered.log`,
                      "已导出筛选日志",
                    );
                  }}
                >
                  <Download className="ic xs" />
                </button>
              )}
              <button
                type="button"
                className="mini-tog"
                title="钉为自定义高亮规则"
                onClick={() => {
                  const kw = view.query.trim();
                  if (kw) {
                    void upsertHighlightRule(kw, "info", true);
                    toast("已添加高亮关键字", kw, "ok");
                  }
                }}
              >
                <Pin className="ic xs" />
              </button>
              <button
                type="button"
                className="mini-tog"
                title="清空搜索"
                onClick={() =>
                  updateLogView(viewKey, { query: "", filterOnly: false, matchIdx: 0 })
                }
              >
                <X className="ic xs" />
              </button>
            </>
          )}
        </div>

        <span className="pt-spacer" />

        <div className="pt-togs" role="group" aria-label="视图选项">
          <button
            type="button"
            className={`pt-tog ${view.wrap ? "is-on" : ""}`}
            title={view.wrap ? "关闭自动换行" : "开启自动换行"}
            aria-pressed={view.wrap}
            onClick={() => updateLogView(viewKey, { wrap: !view.wrap })}
          >
            <WrapText className="ic xs" />
            <span>换行</span>
          </button>
          <button
            type="button"
            className={`pt-tog ${showLineNumbers ? "is-on" : ""}`}
            title={showLineNumbers ? "隐藏行号" : "显示行号"}
            aria-pressed={showLineNumbers}
            onClick={() => setShowLineNumbers(!showLineNumbers)}
          >
            <Hash className="ic xs" />
            <span>行号</span>
          </button>
          <LogHighlightPopover />
          <LogTypographyPopover />
        </div>
      </div>

      {/* Cross-device compare indicator (static height, zero reconnect jitter) */}
      {isOtherDevice && (
        <div className="pane-banner other">
          <span>
            正在并排对比另一台设备：<b>{tabDevice?.name || tab.deviceId}</b> ({tab.date})
          </span>
        </div>
      )}

      <div className="pbody">
        <LogVirtualList
          ref={listRef}
          tabKey={tabKey}
          isGz={Boolean(tab.isGz)}
          loading={Boolean(buffer?.loading)}
          loadingEarlier={Boolean(buffer?.loadingEarlier)}
          error={buffer?.error ?? null}
          truncatedBefore={Boolean(buffer?.truncatedBefore)}
          startOffset={buffer?.startOffset ?? 0}
          lastUpdatedAt={buffer?.lastUpdatedAt ?? null}
          headTrimSeq={buffer?.headTrimSeq ?? 0}
          headTrimCount={buffer?.headTrimCount ?? 0}
          baseLineSeq={buffer?.baseLineSeq ?? 0}
          rawLines={rawLines}
          filteredRows={filteredRows}
          displayedCount={displayedCount}
          follow={view.follow}
          wrap={view.wrap}
          query={deferredQuery}
          compiledRules={compiledRules}
          fontSize={fontSize}
          monoFont={monoFont}
          logFontWeight={logFontWeight}
          lineHeightPx={lineHeightPx}
          rowHeightPx={rowHeightPx}
          showLineNumbers={showLineNumbers}
          activeMatchRow={activeMatchRow}
          selRange={selRange}
          syncedRowIdx={syncedRowIdx}
          expandedJsonLines={expandedJsonLines}
          expandedXmlLines={expandedXmlLines}
          onPauseFollow={handlePauseFollow}
          onResumeFollow={handleResumeFollow}
          onRemainingBelowChange={setRemainingBelow}
          onLoadEarlier={handleLoadEarlier}
          onRowMouseDown={handleRowMouseDown}
          onRowClick={handleRowClick}
          onRowContextMenu={handleRowContextMenu}
          onToggleJson={toggleJsonExpand}
          onToggleXml={toggleXmlExpand}
          onCopyStructured={handleCopyStructured}
          onOpenExternalUrl={handleOpenExternalUrl}
        />

        {/* Slim search-hit minimap (uniformly bucketed across the full file, auto-hidden when empty) */}
        <div className={`minimap ${minimapHits.length === 0 ? "is-empty" : ""}`}>
          {minimapHits.map((bucket, idx) => (
            <div
              key={`${bucket.matchIdx}-${idx}`}
              className={`mm hit ${bucket.count >= 4 ? "is-dense" : ""}`}
              style={{ top: `${bucket.pct}%` }}
              onClick={() => jumpToMatch(bucket.matchIdx)}
            />
          ))}
          {activeMatchRow >= 0 && displayedCount > 0 && (
            <div
              className="mm cur"
              style={{
                top: `${
                  displayedCount > 1 ? (activeMatchRow / (displayedCount - 1)) * 100 : 0
                }%`,
              }}
            />
          )}
        </div>

        {/* Contextual floating selection bar for cross-viewport multi-line copy & export */}
        {(() => {
          const lo = selRange ? Math.min(selRange.startIdx, selRange.endIdx) : -1;
          const hi = selRange ? Math.max(selRange.startIdx, selRange.endIdx) : -1;
          const selCount = selRange ? hi - lo + 1 : 0;
          const showSelBar = selCount >= 2;
          const firstNo = showSelBar
            ? (filteredRows ? filteredRows[lo]?.lineNo : lo + 1) ?? lo + 1
            : 0;
          const lastNo = showSelBar
            ? (filteredRows ? filteredRows[hi]?.lineNo : hi + 1) ?? hi + 1
            : 0;
          return (
            <>
              <div className={`ll-selbar ${showSelBar ? "show" : ""}`}>
                <span className="ll-selbar-n">
                  已选 <b>{selCount}</b> 行
                  <em>
                    L{firstNo}–L{lastNo}
                  </em>
                </span>
                <button
                  type="button"
                  className="btn xs primary"
                  onClick={() => {
                    const rows = sliceDisplayedRows(lo, hi);
                    void handleCopyText(
                      rows.map((r) => r.text).join("\n"),
                      `已选中 ${rows.length} 行日志`,
                    );
                  }}
                >
                  <Copy className="ic xs" /> 复制 ({modKey}C)
                </button>
                <button
                  type="button"
                  className="btn xs"
                  onClick={() => {
                    const rows = sliceDisplayedRows(lo, hi);
                    const base = tab.name.replace(/\.gz$/i, "");
                    void handleExportLines(
                      rows,
                      `${base}-L${firstNo}-L${lastNo}.log`,
                      "已导出选中日志",
                    );
                  }}
                >
                  <Download className="ic xs" /> 导出选中
                </button>
                <button
                  type="button"
                  className="mini"
                  title="取消选中 (Esc)"
                  onClick={() => setSelRange(null)}
                >
                  <X className="ic xs" />
                </button>
              </div>

              {selectedMqttTopic && !showSelBar && (
                <div
                  className="ll-mqtt-pill"
                  onMouseDown={(e) => e.preventDefault()}
                >
                  <Radio className="ic xs" style={{ color: "var(--accent)" }} />
                  <code title={selectedMqttTopic}>{selectedMqttTopic}</code>
                  <button
                    type="button"
                    className="btn xs primary"
                    onClick={() => openMqttWithTopic(selectedMqttTopic)}
                  >
                    添加到 MQTT 订阅
                  </button>
                  <button
                    type="button"
                    className="mini"
                    title="关闭提示"
                    onClick={() => setSelectedMqttTopic(null)}
                  >
                    <X className="ic xs" />
                  </button>
                </div>
              )}

              {syncBadge && (
                <div className={`ll-sync-pill ${syncBadge.tone === "muted" ? "is-muted" : ""}`}>
                  <Link2 className="ic xs" />
                  <span>{syncBadge.text}</span>
                </div>
              )}

              {ctxMenu && (
                <LogContextMenu
                  menu={ctxMenu}
                  onClose={handleCloseCtxMenu}
                  onAddMqttTopic={openMqttWithTopic}
                  onOpenExternalUrl={handleOpenExternalUrl}
                  onCopyText={(text, label) => void handleCopyText(text, label)}
                  onCopySelectedLines={() => {
                    if (!showSelBar) return;
                    const rows = sliceDisplayedRows(lo, hi);
                    void handleCopyText(
                      rows.map((r) => r.text).join("\n"),
                      `已选中 ${rows.length} 行日志`,
                    );
                  }}
                />
              )}

              <button
                type="button"
                className={`newpill ${
                  !view.follow && displayedCount > 0 && !showSelBar && !selectedMqttTopic
                    ? "show"
                    : ""
                } ${liveStatus.tone === "ok" && displayUnseen > 0 ? "is-live-new" : ""}`}
                onClick={handleJumpToBottom}
                title="一步跳至最新日志底部"
              >
                {liveStatus.tone === "ok" && displayUnseen > 0 ? (
                  <span className="newpill-dot" aria-hidden="true" />
                ) : (
                  <ArrowDown className="ic xs" />
                )}
                {displayUnseen > 0 ? (
                  <>
                    <span data-newcnt="">+{displayUnseen}</span>
                    <span>行新日志 · 跳至最新</span>
                  </>
                ) : (
                  <span>回到底部</span>
                )}
              </button>
            </>
          );
        })()}
      </div>
    </>
  );
});
