import { describe, expect, it } from "vitest";
import { basenameOfPath, isPreviewableGzFile, isTextPreviewable } from "../fileKind";
import { compileHighlightRules, findHighlightSpans } from "../highlight";
import { extractJsonFragments, hasJsonFragments, tokenizePrettyJson } from "../logJson";
import { resolveLogLiveStatus, sampleMinimapHits } from "../logViewHelpers";
import {
  findClosestTimestampRow,
  formatSyncDelta,
  parseLogLineTimestamp,
  resolveTimestampNearRow,
} from "../logTimestamp";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { baseStreamKeyFromViewKey, makeLogViewKey } from "../../store/types";
import { compactLogBufferForBackground, flushPendingLogBuffer } from "../logBuffer";
import {
  countMonospaceColumns,
  estimateLogRowHeight,
  estimateLogRowWidthPx,
} from "../logMetrics";
import {
  createScrollFollowTracker,
  decideScrollEventAction,
  decideWheelFollowAction,
} from "../logScrollFollow";

describe("Store Epoch Fencing for Logs", () => {
  it("drops stale chunks from older connEpoch and accepts newer ones", () => {
    const store = useWorkbenchStore.getState();
    store.handleLogChunk({
      streamId: "stream-a",
      deviceId: "dev-1",
      path: "/tmp/a.log",
      connEpoch: 5,
      lines: ["new-line-1"],
      byteOffset: 100,
      totalBytes: 100,
      reset: true,
      backfilled: false,
    });

    // Stale chunk from epoch 4 MUST be ignored
    store.handleLogChunk({
      streamId: "stream-a",
      deviceId: "dev-1",
      path: "/tmp/a.log",
      connEpoch: 4,
      lines: ["stale-line-should-drop"],
      byteOffset: 50,
      totalBytes: 50,
      reset: false,
      backfilled: false,
    });

    const buf = useWorkbenchStore.getState().logBuffers["stream-a"];
    expect(buf.lines).toEqual(["new-line-1"]);
    expect(buf.connEpoch).toBe(5);
  });
});

describe("Flexible Log Keyword Highlighting", () => {
  it("supports case-insensitive partial match, multi-alias longest-first, wildcards, wholeWord, and caseSensitive", () => {
    const compiled = compileHighlightRules([
      {
        id: "r1",
        keyword: "ERROR | ERR | FATAL",
        tone: "err",
        enabled: true,
        isRegex: false,
        caseSensitive: false,
        wholeWord: false,
        sortOrder: 0,
      },
      {
        id: "r2",
        keyword: "slam_*",
        tone: "purple",
        enabled: true,
        isRegex: false,
        caseSensitive: false,
        wholeWord: false,
        sortOrder: 1,
      },
      {
        id: "r3",
        keyword: "WARN",
        tone: "warn",
        enabled: true,
        isRegex: false,
        caseSensitive: true,
        wholeWord: true,
        sortOrder: 2,
      },
    ]);

    // Multi-alias longest-first: full "Error" matched (5 chars), not just "Err"
    const s1 = findHighlightSpans("Error: slam_reset_v2 triggered", "", compiled);
    expect(s1.map((x) => ({ cls: x.cls, len: x.end - x.start }))).toEqual([
      { cls: "hl hl-err", len: 5 },
      { cls: "hl hl-purple", len: 13 },
    ]);

    // Partial + case-insensitive match for ERR inside err_code
    const s2 = findHighlightSpans("status=err_code_42", "", compiled);
    expect(s2.length).toBe(1);
    expect(s2[0].cls).toBe("hl hl-err");

    // Case-sensitive + whole-word rule: matches "[WARN]" and "WARN_FLAG", skips "warn" & "WARNING"
    const s3 = findHighlightSpans("[WARN] warn WARNING WARN_FLAG", "", compiled);
    expect(s3.map((x) => [x.start, x.end])).toEqual([
      [1, 5],
      [20, 24],
    ]);

    // Whole-word ERR skips "interrupt" but matches "[ERR]" and "err_code"
    const wholeErr = compileHighlightRules([
      {
        id: "r4",
        keyword: "ERR",
        tone: "err",
        enabled: true,
        isRegex: false,
        caseSensitive: false,
        wholeWord: true,
        sortOrder: 0,
      },
    ]);
    const s4 = findHighlightSpans("interrupt [ERR] err_code override", "", wholeErr);
    expect(s4.map((x) => "interrupt [ERR] err_code override".slice(x.start, x.end))).toEqual([
      "ERR",
      "err",
    ]);
  });
});

describe("Universal Text File Preview Classification", () => {
  it("accepts logs, txt, out, configs, extensionless files, and .gz text while rejecting binaries", () => {
    for (const f of [
      "slam.log",
      "slam.log.gz",
      "syslog.1.gz",
      "nohup.out",
      "rosout.txt",
      "app.log.1",
      "node.INFO",
      "robot.yaml",
      "config.json",
      "dmesg",
      "syslog",
      ".bashrc",
    ]) {
      expect(isTextPreviewable(f)).toBe(true);
    }

    expect(isPreviewableGzFile("slam.log.gz")).toBe(true);
    expect(isPreviewableGzFile("backup.tar.gz")).toBe(false);

    for (const bin of ["backup.tar.gz", "model.rknn", "bag.mcap", "shot.png", "libfoo.so", "data.db"]) {
      expect(isTextPreviewable(bin)).toBe(false);
    }

    expect(basenameOfPath("/var/log/ros/")).toBe("ros");
    expect(basenameOfPath("/")).toBe("/");
    expect(basenameOfPath("~")).toBe("~");
  });
});

describe("Inline Log JSON Extraction & Pretty Highlighting", () => {
  it("extracts valid JSON objects embedded in log lines and ignores non-JSON brackets", () => {
    const line =
      '2026-04-21 17:27:34.754 [A7FFF700] INFO| recv payload={"id":42,"ok":true,"meta":{"tag":"rtcm"}} [73]';
    const frags = extractJsonFragments(line);
    expect(frags.length).toBe(1);
    expect(frags[0].summary).toBe("JSON {3}");
    expect(frags[0].formatted).toContain('"tag": "rtcm"');

    const tokens = tokenizePrettyJson(frags[0].formatted);
    expect(tokens.some((t) => t.kind === "key" && t.text === '"id"')).toBe(true);
    expect(tokens.some((t) => t.kind === "num" && t.text === "42")).toBe(true);
    expect(tokens.some((t) => t.kind === "bool" && t.text === "true")).toBe(true);

    expect(hasJsonFragments(line)).toBe(true);
    expect(hasJsonFragments("2026-04-21 INFO| First Data (211): [73]")).toBe(false);
    expect(extractJsonFragments("2026-04-21 INFO| First Data (211): [73]")).toEqual([]);
  });
});

describe("Background Log Buffer Two-Tier Compaction & Offline Crash Preservation", () => {
  it("keeps active tabs full, compacts stale offline/yesterday logs to 2000-line tail snapshots, and stops background streams", () => {
    const now = Date.now();
    const mkLines = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => `${prefix}-${i + 1}`);
    const mkBuf = (lastAccessedAt: number, lineCount: number, prefix: string) => ({
      lines: mkLines(lineCount, prefix),
      startOffset: 0,
      byteOffset: lineCount * 10,
      totalBytes: lineCount * 10,
      connEpoch: 1,
      isGz: false,
      loading: false,
      error: null,
      truncatedBefore: false,
      lastUpdatedAt: new Date(lastAccessedAt).toISOString(),
      lastAccessedAt,
    });

    const activeKey = "dev-a::2026-11-26::/logs/today.log";
    const offlineStaleKey = "dev-off::2026-11-26::/logs/crash.log";
    const yesterdayStaleKey = "dev-a::2026-11-25::/logs/yest.log";
    const recentBgKey = "dev-warm::2026-11-26::/logs/warm.log";

    useWorkbenchStore.setState({
      activeDeviceId: "dev-a",
      workspaces: {
        "dev-a": {
          activeDate: "2026-11-26",
          followLatestDate: true,
          days: {
            "2026-11-26": {
              panes: [
                {
                  id: "p1",
                  tabs: [
                    {
                      key: activeKey,
                      deviceId: "dev-a",
                      date: "2026-11-26",
                      name: "today.log",
                      path: "/logs/today.log",
                      isGz: false,
                    },
                  ],
                  activeKey,
                },
              ],
              focusPaneIdx: 0,
            },
          },
          logTree: null,
          logTreeLoading: false,
          logTreeError: null,
          expandedDates: {},
          explorerMode: "logs",
          explorerDirPath: "~",
          explorerEntries: [],
          explorerDirLoading: false,
        },
      },
      runtimes: {
        "dev-warm": {
          deviceId: "dev-warm",
          connEpoch: 1,
          phase: { phase: "warmIdle", since: new Date().toISOString(), latencyMs: 5 },
          freshness: "warmPaused",
          catchingUp: false,
          lastSyncedAt: null,
          activeRouteLabel: "直连",
          leases: [],
          hasTransport: true,
          updatedAt: new Date().toISOString(),
        },
        "dev-off": {
          deviceId: "dev-off",
          connEpoch: 1,
          phase: { phase: "offline", reason: "timeout" },
          freshness: "cachedStale",
          catchingUp: false,
          lastSyncedAt: null,
          activeRouteLabel: "直连",
          leases: [],
          hasTransport: false,
          updatedAt: new Date().toISOString(),
        },
      },
      logBuffers: {
        [activeKey]: mkBuf(now - 60 * 60 * 1000, 3000, "act"), // active -> MUST stay 3000 lines!
        [offlineStaleKey]: mkBuf(now - 3 * 60 * 60 * 1000, 5000, "crash"), // 3h offline -> compact to last 2000 lines!
        [yesterdayStaleKey]: mkBuf(now - 25 * 60 * 1000, 4000, "yest"), // >20m bg -> compact to last 2000 lines!
        [recentBgKey]: mkBuf(now - 60 * 1000, 3000, "warm"), // recent warm -> stay full 3000!
      },
      activeLogStreams: {
        [activeKey]: { deviceId: "dev-a", path: "/logs/today.log" },
        [offlineStaleKey]: { deviceId: "dev-off", path: "/logs/crash.log" },
        [yesterdayStaleKey]: { deviceId: "dev-a", path: "/logs/yest.log" },
        [recentBgKey]: { deviceId: "dev-warm", path: "/logs/warm.log" },
      },
    });

    useWorkbenchStore.getState().evictInactiveLogBuffers();
    const after = useWorkbenchStore.getState();

    // Active & recent warm stay completely intact
    expect(after.logBuffers[activeKey]?.lines.length).toBe(3000);
    expect(after.logBuffers[recentBgKey]?.lines.length).toBe(3000);

    // Offline 3h later STILL preserves the final 2000 pre-disconnect lines (crash-5000 at the end!)
    expect(after.logBuffers[offlineStaleKey]?.lines.length).toBe(2000);
    expect(after.logBuffers[offlineStaleKey]?.lines[1999]).toBe("crash-5000");
    expect(after.logBuffers[offlineStaleKey]?.compacted).toBe(true);
    expect(Boolean(after.activeLogStreams[offlineStaleKey])).toBe(false);

    // Yesterday log compacted to last 2000 lines & stream stopped
    expect(after.logBuffers[yesterdayStaleKey]?.lines.length).toBe(2000);
    expect(after.logBuffers[yesterdayStaleKey]?.compacted).toBe(true);
    expect(Boolean(after.activeLogStreams[yesterdayStaleKey])).toBe(false);
  });

  it("tracks followLatestDate on historical date selection and restores it on jumpToLatestLogDate", async () => {
    const devId = "dev-latest";
    useWorkbenchStore.setState({
      activeDeviceId: devId,
      workspaces: {
        [devId]: {
          activeDate: "2026-11-29",
          followLatestDate: true,
          days: {
            "2026-11-29": {
              panes: [{ id: "p-today", tabs: [], activeKey: null }],
              focusPaneIdx: 0,
            },
          },
          logTree: {
            deviceId: devId,
            resolvedRoot: "/logs",
            connEpoch: 1,
            dates: [
              {
                date: "2026-11-29",
                label: "今天 · 11-29",
                isToday: true,
                files: [
                  {
                    name: "nav.log",
                    path: "/logs/2026-11-29/nav.log",
                    size: 100,
                    mtime: 200,
                    isGz: false,
                    active: true,
                  },
                ],
              },
              {
                date: "2026-11-28",
                label: "昨天 · 11-28",
                isToday: false,
                files: [
                  {
                    name: "nav.log",
                    path: "/logs/2026-11-28/nav.log",
                    size: 90,
                    mtime: 100,
                    isGz: false,
                    active: false,
                  },
                ],
              },
            ],
          },
          logTreeLoading: false,
          logTreeError: null,
          expandedDates: {},
          explorerMode: "dir",
          explorerDirPath: "/logs/2026-11-29",
          explorerEntries: [],
          explorerDirLoading: false,
        },
      },
    });

    // Opening a historical file pins that historical day
    await useWorkbenchStore.getState().openLogTab({
      key: `${devId}|2026-11-28|/logs/2026-11-28/nav.log`,
      deviceId: devId,
      date: "2026-11-28",
      name: "nav.log",
      path: "/logs/2026-11-28/nav.log",
      isGz: false,
    });
    expect(useWorkbenchStore.getState().workspaces[devId].activeDate).toBe("2026-11-28");
    expect(useWorkbenchStore.getState().workspaces[devId].followLatestDate).toBe(false);
    expect(useWorkbenchStore.getState().workspaces[devId].datePinnedOn).toBeTruthy();

    // Jumping back to latest switches to 2026-11-29, re-arms followLatestDate, and auto-opens matching nav.log
    await useWorkbenchStore.getState().jumpToLatestLogDate(devId);
    const wsAfter = useWorkbenchStore.getState().workspaces[devId];
    expect(wsAfter.activeDate).toBe("2026-11-29");
    expect(wsAfter.followLatestDate).toBe(true);
    expect(wsAfter.datePinnedOn).toBeUndefined();
    expect(wsAfter.days["2026-11-29"].panes[0].tabs[0]?.path).toBe("/logs/2026-11-29/nav.log");
  });
});

describe("Split Log Timestamp Parsing & Approximate Matching", () => {
  it("parses ISO, glog, syslog, ROS epoch, and time-only log headers and matches closest row", () => {
    const iso = parseLogLineTimestamp("2026-11-29 10:25:14.321 [INFO] ctrl loop ok");
    expect(iso?.label).toBe("10:25:14.321");
    expect(iso?.epochMs).not.toBeNull();

    const glog = parseLogLineTimestamp("I1129 10:25:14.500123 412 node.cpp:42] ready");
    expect(glog?.label).toBe("10:25:14.500");

    const rosEpoch = parseLogLineTimestamp("[INFO] [1764383114.250]: lidar scan");
    expect(rosEpoch?.epochMs).toBe(1764383114250);

    const timeOnly = parseLogLineTimestamp("[10:25:14.400] WARN battery low");
    expect(timeOnly?.epochMs).toBeNull();
    expect(timeOnly?.label).toBe("10:25:14.400");

    // Continuation lines walk back to parent timestamp
    const srcRows = [
      { text: "2026-11-29 10:25:14.320 ERROR exception:" },
      { text: "    at planner.cpp:128" },
      { text: "    at main.cpp:42" },
    ];
    const resolved = resolveTimestampNearRow(srcRows, 2);
    expect(resolved?.label).toBe("10:25:14.320");

    // Approximate matching works even across full-date vs time-only logs
    const targetRows = [
      { text: "[10:25:10.000] boot" },
      { text: "[10:25:14.100] sensor tick" },
      { text: "[10:25:14.400] motor fault" },
      { text: "[10:25:20.000] recovery" },
    ];
    const match = findClosestTimestampRow(targetRows, resolved!);
    expect(match?.rowIndex).toBe(2);
    expect(match?.deltaMs).toBe(80);
    expect(formatSyncDelta(match!.deltaMs)).toBe("Δ +80ms");
    expect(formatSyncDelta(0)).toBe("精确匹配");
    expect(formatSyncDelta(-1250)).toBe("Δ -1.25s");
  });

  it("isolates per-pane logViews for the same file and moves tabs when dragging out of multi-tab panes", async () => {
    const devId = "dev-split";
    const tabA = {
      key: `${devId}|2026-11-29|/logs/a.log`,
      deviceId: devId,
      date: "2026-11-29",
      name: "a.log",
      path: "/logs/a.log",
      isGz: false,
    };
    const tabB = {
      key: `${devId}|2026-11-29|/logs/b.log`,
      deviceId: devId,
      date: "2026-11-29",
      name: "b.log",
      path: "/logs/b.log",
      isGz: false,
    };

    useWorkbenchStore.setState({
      activeDeviceId: devId,
      workspaces: {
        [devId]: {
          activeDate: "2026-11-29",
          followLatestDate: true,
          days: {
            "2026-11-29": {
              panes: [{ id: "p0", tabs: [tabA], activeKey: tabA.key }],
              focusPaneIdx: 0,
            },
          },
          logTree: null,
          logTreeLoading: false,
          logTreeError: null,
          expandedDates: {},
          explorerMode: "dir",
          explorerDirPath: "/logs",
          explorerEntries: [],
          explorerDirLoading: false,
        },
      },
      logViews: {
        [makeLogViewKey(tabA.key, 0)]: {
          follow: true,
          unseen: 0,
          query: "",
          matchIdx: 0,
          filterOnly: false,
          wrap: false,
        },
      },
    });

    // 1. Opening same file into split pane creates independent per-pane view state
    await useWorkbenchStore.getState().openLogTab(tabA, {
      splitCompare: true,
      ownerDeviceId: devId,
    });
    const v0 = makeLogViewKey(tabA.key, 0);
    const v1 = makeLogViewKey(tabA.key, 1);
    expect(v0).not.toBe(v1);

    // Pause ONLY pane 1 -> pane 0 MUST stay follow=true and unseen=0
    useWorkbenchStore.getState().updateLogView(v1, { follow: false });
    useWorkbenchStore.getState().handleLogChunk({
      streamId: tabA.key,
      deviceId: devId,
      path: tabA.path,
      connEpoch: 1,
      lines: ["line-1", "line-2"],
      byteOffset: 20,
      totalBytes: 20,
      reset: false,
      backfilled: false,
    });

    const viewsAfter = useWorkbenchStore.getState().logViews;
    expect(viewsAfter[v0].follow).toBe(true);
    expect(viewsAfter[v0].unseen).toBe(0);
    expect(viewsAfter[v1].follow).toBe(false);
    expect(viewsAfter[v1].unseen).toBe(2);

    // 2. Dragging one tab out of a 2-tab pane MOVES it instead of duplicating
    useWorkbenchStore.getState().closeSplitPane(devId);
    await useWorkbenchStore.getState().openLogTab(tabB, { ownerDeviceId: devId });
    await useWorkbenchStore.getState().openLogTab(tabA, {
      splitCompare: true,
      ownerDeviceId: devId,
      moveFromPaneIdx: 0,
    });
    const panes = useWorkbenchStore.getState().workspaces[devId].days["2026-11-29"].panes;
    expect(panes).toHaveLength(2);
    expect(panes[0].tabs.map((t) => t.key)).toEqual([tabB.key]);
    expect(panes[1].tabs.map((t) => t.key)).toEqual([tabA.key]);
  });
});

describe("Log Live Status & Full-Range Minimap Sampling", () => {
  it("keeps live stream labeled as 实时 even when scrolled up (follow=false)", () => {
    const scrolledUpLive = resolveLogLiveStatus({
      isGz: false,
      freshness: "live",
      syncedAt: "2026-11-29T10:00:00Z",
      follow: false,
      unseen: 42,
    });
    expect(scrolledUpLive.tone).toBe("ok");
    expect(scrolledUpLive.label).toBe("实时");
    expect(scrolledUpLive.pulse).toBe(true);
    expect(scrolledUpLive.clickable).toBe(true);
    expect(scrolledUpLive.action).toBe("jumpBottom");
    expect(scrolledUpLive.title).toContain("42");

    const atBottomLive = resolveLogLiveStatus({
      isGz: false,
      freshness: "live",
      syncedAt: "2026-11-29T10:00:00Z",
      follow: true,
      unseen: 0,
    });
    expect(atBottomLive.tone).toBe("ok");
    expect(atBottomLive.label).toBe("实时");
    expect(atBottomLive.clickable).toBe(false);

    const offline = resolveLogLiveStatus({
      isGz: false,
      freshness: "cachedStale",
      syncedAt: "2026-11-29T10:00:00Z",
      follow: false,
      unseen: 0,
    });
    expect(offline.tone).toBe("err");
    expect(offline.label).toContain("离线缓存");
    expect(offline.action).toBe("reconnect");

    const gz = resolveLogLiveStatus({
      isGz: true,
      freshness: "live",
      syncedAt: null,
      follow: false,
      unseen: 0,
    });
    expect(gz.tone).toBe("muted");
    expect(gz.label).toBe("归档只读");
    expect(gz.clickable).toBe(false);
  });

  it("samples large search hit lists across the entire file without truncating the tail", () => {
    const hits = Array.from({ length: 500 }, (_, i) => i * 2); // rows 0..998 out of 1000
    const sampled = sampleMinimapHits(hits, 1000, 96);
    expect(sampled.length).toBeLessThanOrEqual(96);
    expect(sampled[0].pct).toBeLessThan(2);
    expect(sampled[sampled.length - 1].pct).toBeGreaterThan(98);
    expect(sampled.reduce((sum, b) => sum + b.count, 0)).toBe(500);
  });
});

describe("Paused Live Append & Seamless Resume", () => {
  it("smoothly appends new lines below without trimming head while paused, then trims cleanly on resume", () => {
    const streamId = "dev-freeze|2026-11-29|/var/log/perception.err.log";
    const initialLines = ["L1", "L2", "L3", "L4", "L5"];
    const prevMax = useWorkbenchStore.getState().prefs.maxLogLines;

    useWorkbenchStore.setState((s) => ({
      prefs: { ...s.prefs, maxLogLines: 5 },
      logBuffers: {
        ...s.logBuffers,
        [streamId]: {
          lines: initialLines,
          startOffset: 0,
          byteOffset: 50,
          totalBytes: 50,
          connEpoch: 3,
          isGz: false,
          loading: false,
          error: null,
          truncatedBefore: false,
          lastUpdatedAt: "2026-11-29T10:00:00Z",
          lastAccessedAt: Date.now(),
        },
      },
      logViews: {
        ...s.logViews,
        [streamId]: {
          follow: false,
          unseen: 0,
          query: "",
          matchIdx: 0,
          filterOnly: false,
          wrap: false,
        },
      },
    }));

    try {
      const store = useWorkbenchStore.getState();
      // Even though buffer is already at maxLogLines (5), paused view smoothly appends below
      // WITHOUT slicing the head so existing line indices [0..4] never shift!
      store.handleLogChunk({
        streamId,
        deviceId: "dev-freeze",
        path: "/var/log/perception.err.log",
        connEpoch: 3,
        lines: ["L6", "L7", "L8"],
        byteOffset: 80,
        totalBytes: 80,
        reset: false,
        backfilled: false,
      });

      let state = useWorkbenchStore.getState();
      expect(state.logBuffers[streamId].lines).toEqual([
        "L1",
        "L2",
        "L3",
        "L4",
        "L5",
        "L6",
        "L7",
        "L8",
      ]);
      expect(state.logBuffers[streamId].headTrimSeq).toBeUndefined();
      expect(state.logViews[streamId].unseen).toBe(3);

      // More lines keep appending below smoothly so user can scroll freely into L6..L11
      store.handleLogChunk({
        streamId,
        deviceId: "dev-freeze",
        path: "/var/log/perception.err.log",
        connEpoch: 3,
        lines: ["L9", "L10", "L11"],
        byteOffset: 110,
        totalBytes: 110,
        reset: false,
        backfilled: false,
      });

      state = useWorkbenchStore.getState();
      expect(state.logBuffers[streamId].lines).toEqual([
        "L1",
        "L2",
        "L3",
        "L4",
        "L5",
        "L6",
        "L7",
        "L8",
        "L9",
        "L10",
        "L11",
      ]);
      expect(state.logViews[streamId].unseen).toBe(6);

      // Returning to bottom (follow=true) trims paused headroom back down to maxLogLines cleanly
      store.updateLogView(streamId, { follow: true, unseen: 0 });
      state = useWorkbenchStore.getState();
      expect(state.logViews[streamId].follow).toBe(true);
      expect(state.logViews[streamId].unseen).toBe(0);
      expect(state.logBuffers[streamId].lines).toEqual(["L7", "L8", "L9", "L10", "L11"]);
      expect(state.logBuffers[streamId].truncatedBefore).toBe(true);
    } finally {
      useWorkbenchStore.setState((s) => ({
        prefs: { ...s.prefs, maxLogLines: prevMax },
      }));
    }
  });

  it("handles file rotation while paused, split-pane resume keys, and background compaction", () => {
    const streamId = "dev-rot|2026-11-29|/var/log/perception.err.log";
    const pane1Key = makeLogViewKey(streamId, 1);
    expect(baseStreamKeyFromViewKey(pane1Key)).toBe(streamId);
    expect(baseStreamKeyFromViewKey(streamId)).toBe(streamId);

    const prevMax = useWorkbenchStore.getState().prefs.maxLogLines;
    useWorkbenchStore.setState((s) => ({
      prefs: { ...s.prefs, maxLogLines: 10 },
      logBuffers: {
        ...s.logBuffers,
        [streamId]: {
          lines: ["old-1", "old-2"],
          startOffset: 1024,
          byteOffset: 2048,
          totalBytes: 2048,
          connEpoch: 1,
          isGz: false,
          loading: false,
          error: null,
          truncatedBefore: true,
          lastUpdatedAt: "2026-11-29T10:00:00Z",
          lastAccessedAt: Date.now(),
        },
      },
      logViews: {
        ...s.logViews,
        [pane1Key]: {
          follow: false,
          unseen: 0,
          query: "",
          matchIdx: 0,
          filterOnly: false,
          wrap: false,
        },
      },
    }));

    try {
      const store = useWorkbenchStore.getState();
      // File rotated while paused -> keeps old log visible so reading isn't wiped mid-sentence
      store.handleLogChunk({
        streamId,
        deviceId: "dev-rot",
        path: "/var/log/perception.err.log",
        connEpoch: 1,
        lines: ["fresh-1", "fresh-2"],
        byteOffset: 30,
        totalBytes: 30,
        reset: true,
        backfilled: false,
      });

      let buf = useWorkbenchStore.getState().logBuffers[streamId];
      expect(buf.lines).toEqual(["old-1", "old-2"]);
      expect(buf.pendingReset).toBe(true);

      // Background compaction folds pending rotated lines cleanly
      const compacted = compactLogBufferForBackground(buf, 5);
      expect(compacted.lines).toEqual(["fresh-1", "fresh-2"]);
      expect(compacted.pendingLines).toBeUndefined();
      expect(compacted.startOffset).toBe(0);

      // Resuming from split pane 1 key resolves base streamId and replaces with rotated lines
      store.updateLogView(pane1Key, { follow: true, unseen: 0 });
      buf = useWorkbenchStore.getState().logBuffers[streamId];
      expect(buf.lines).toEqual(["fresh-1", "fresh-2"]);
      expect(buf.startOffset).toBe(0);
      expect(buf.pendingReset).toBeUndefined();
    } finally {
      useWorkbenchStore.setState((s) => ({
        prefs: { ...s.prefs, maxLogLines: prevMax },
      }));
    }
  });
});

describe("Log Scroll Follow Heuristics", () => {
  it("rejects horizontal/tiny wheel jitter while following, pauses on real upward scroll", () => {
    const t = createScrollFollowTracker();
    // Horizontal pan with slight -1px vertical drift -> ignore
    expect(
      decideWheelFollowAction(t, {
        following: true,
        deltaX: 20,
        deltaY: -1,
        distFromBottom: 0,
        canScroll: true,
        now: 100,
      }),
    ).toBe("none");
    // Tiny -1px brush -> not yet enough
    expect(
      decideWheelFollowAction(t, {
        following: true,
        deltaX: 0,
        deltaY: -1,
        distFromBottom: 0,
        canScroll: true,
        now: 120,
      }),
    ).toBe("none");
    // Genuine upward swipe -> pause immediately
    expect(
      decideWheelFollowAction(t, {
        following: true,
        deltaX: 0,
        deltaY: -8,
        distFromBottom: 0,
        canScroll: true,
        now: 140,
      }),
    ).toBe("pause");
  });

  it("stays wherever the user scrolls while reading newly appended lines, resuming ONLY at the real bottom", () => {
    const t = createScrollFollowTracker();
    // User scrolled down partway into newly appended lines (still 600px above real bottom) -> stay put!
    expect(
      decideScrollEventAction(t, {
        following: false,
        autoScrolling: false,
        curTop: 1400,
        prevTop: 1000,
        expectedScrollTop: 2000,
        distFromBottom: 600,
        canScroll: true,
      }),
    ).toBe("none");
    // Still 10px above real bottom -> stay put!
    expect(
      decideScrollEventAction(t, {
        following: false,
        autoScrolling: false,
        curTop: 1990,
        prevTop: 1950,
        expectedScrollTop: 2000,
        distFromBottom: 10,
        canScroll: true,
      }),
    ).toBe("none");
    // Final Retina 0.5px deceleration lands at real bottom (0.5px <= 2px) -> seamlessly resumes!
    expect(
      decideScrollEventAction(t, {
        following: false,
        autoScrolling: false,
        curTop: 1999.5,
        prevTop: 1999,
        expectedScrollTop: 2000,
        distFromBottom: 0.5,
        canScroll: true,
      }),
    ).toBe("resume");
  });

  it("resumes immediately when already resting at the real bottom and nudging downward", () => {
    const t = createScrollFollowTracker();
    expect(
      decideWheelFollowAction(t, {
        following: false,
        deltaX: 0,
        deltaY: 4,
        distFromBottom: 1,
        canScroll: true,
        now: 1000,
      }),
    ).toBe("resume");
    // Above the real bottom -> wheel down does NOT jump to bottom
    expect(
      decideWheelFollowAction(t, {
        following: false,
        deltaX: 0,
        deltaY: 80,
        distFromBottom: 200,
        canScroll: true,
        now: 1050,
      }),
    ).toBe("none");
  });
});

describe("Monospace Wrap Height & Width Estimation", () => {
  it("counts ASCII, tab, and CJK fullwidth visual columns accurately", () => {
    expect(countMonospaceColumns("hello")).toBe(5);
    expect(countMonospaceColumns("错误ABC")).toBe(7); // 2*2 + 3
    expect(countMonospaceColumns("a\tb")).toBe(6); // 1 + 4 + 1
  });

  it("predicts multi-line wrapped height before DOM mount and returns fixed height when unwrap", () => {
    const lineHeightPx = 21;
    const rowHeightPx = 23;
    const longErr = "E".repeat(250);
    // Unwrapped -> exact single row height
    expect(
      estimateLogRowHeight({
        text: longErr,
        wrap: false,
        lineHeightPx,
        rowHeightPx,
        colsPerLine: 80,
      }),
    ).toBe(23);
    // Wrapped at 80 cols (effective ~76 cols -> ceil(250/76) = 4 lines -> 4*21+2 = 86px)
    expect(
      estimateLogRowHeight({
        text: longErr,
        wrap: true,
        lineHeightPx,
        rowHeightPx,
        colsPerLine: 80,
      }),
    ).toBe(86);
    // Short wrapped line -> fast path single row height
    expect(
      estimateLogRowHeight({
        text: "short info",
        wrap: true,
        lineHeightPx,
        rowHeightPx,
        colsPerLine: 80,
      }),
    ).toBe(23);
  });

  it("computes monotonic horizontal width estimate including gutter", () => {
    const wWithGutter = estimateLogRowWidthPx({
      text: "x".repeat(100),
      charWidthPx: 7.2,
      showLineNumbers: true,
    });
    const wNoGutter = estimateLogRowWidthPx({
      text: "x".repeat(100),
      charWidthPx: 7.2,
      showLineNumbers: false,
    });
    expect(wWithGutter).toBeGreaterThan(wNoGutter);
    expect(wWithGutter).toBeGreaterThan(750);
  });

  it("keeps baseLineSeq aligned across flushPendingLogBuffer and compactLogBufferForBackground trims", () => {
    const baseBuf = {
      lines: ["l0", "l1", "l2", "l3", "l4"],
      startOffset: 0,
      byteOffset: 50,
      totalBytes: 50,
      connEpoch: 1,
      isGz: false,
      loading: false,
      loadingEarlier: false,
      error: null,
      truncatedBefore: false,
      lastUpdatedAt: null,
      lastAccessedAt: 1,
      baseLineSeq: 10,
    };
    const flushed = flushPendingLogBuffer(baseBuf, 3);
    expect(flushed?.lines).toEqual(["l2", "l3", "l4"]);
    expect(flushed?.baseLineSeq).toBe(12);

    const compacted = compactLogBufferForBackground(flushed!, 2);
    expect(compacted.lines).toEqual(["l3", "l4"]);
    expect(compacted.baseLineSeq).toBe(13);

    // Spaced-colon JSON (`"key" : val`) must still be detected by fast path
    expect(hasJsonFragments('INFO payload = {"robot" : "go2", "ok" : true}')).toBe(true);
    expect(hasJsonFragments("INFO plain log line without json")).toBe(false);
  });
});

describe("Honest Log Stream Status & Epoch Fencing", () => {
  it("never shows false green Live when stream is inactive or errored, while keeping 实时 on scroll-up", () => {
    // Missing active stream -> syncing (not false green)
    const inactive = resolveLogLiveStatus({
      isGz: false,
      freshness: "live",
      syncedAt: "2026-12-10T10:00:00Z",
      follow: true,
      unseen: 0,
      hasActiveStream: false,
    });
    expect(inactive.tone).toBe("syncing");
    expect(inactive.label).toBe("同步中…");
    expect(inactive.action).toBe("restartStream");

    // Stream error -> honest red error with click-to-retry
    const errored = resolveLogLiveStatus({
      isGz: false,
      freshness: "live",
      syncedAt: "2026-12-10T10:00:00Z",
      follow: true,
      unseen: 0,
      hasActiveStream: true,
      streamState: "error",
      streamError: "日志文件不存在或已被移除",
    });
    expect(errored.tone).toBe("err");
    expect(errored.label).toBe("流异常");
    expect(errored.action).toBe("restartStream");
    expect(errored.title).toContain("日志文件不存在或已被移除");

    // Active SSH push stream while scrolled up -> still 实时 (never rewritten to 暂停)
    const pushScrolled = resolveLogLiveStatus({
      isGz: false,
      freshness: "live",
      syncedAt: "2026-12-10T10:00:00Z",
      follow: false,
      unseen: 5,
      hasActiveStream: true,
      streamState: "live",
      streamMode: "push",
    });
    expect(pushScrolled.tone).toBe("ok");
    expect(pushScrolled.label).toBe("实时");
    expect(pushScrolled.title).toContain("SSH 实时推流");
    expect(pushScrolled.action).toBe("jumpBottom");

    // Historical date log without recent writes stays 实时 with quiet tone
    const quietHist = resolveLogLiveStatus({
      isGz: false,
      freshness: "live",
      syncedAt: "2026-12-09T10:00:00Z",
      follow: true,
      unseen: 0,
      hasActiveStream: true,
      streamState: "live",
      isHistoricalDate: true,
      recentlyActive: false,
    });
    expect(quietHist.label).toBe("实时");
    expect(quietHist.quiet).toBe(true);
  });

  it("enforces connEpoch fencing and active-stream membership in handleLogStreamStatus", () => {
    const streamId = "dev-st|2026-12-10|/var/log/app.log";
    useWorkbenchStore.setState({
      activeLogStreams: { [streamId]: { deviceId: "dev-st", path: "/var/log/app.log" } },
      logStreamStates: {},
    });

    useWorkbenchStore.getState().handleLogStreamStatus({
      streamId,
      deviceId: "dev-st",
      path: "/var/log/app.log",
      connEpoch: 3,
      state: "live",
      mode: "push",
      error: null,
      updatedAt: "2026-12-10T10:00:00Z",
    });
    expect(useWorkbenchStore.getState().logStreamStates[streamId]?.mode).toBe("push");

    // Stale epoch 2 event must be ignored
    useWorkbenchStore.getState().handleLogStreamStatus({
      streamId,
      deviceId: "dev-st",
      path: "/var/log/app.log",
      connEpoch: 2,
      state: "error",
      mode: "poll",
      error: "old drop",
      updatedAt: "2026-12-10T10:00:01Z",
    });
    expect(useWorkbenchStore.getState().logStreamStates[streamId]?.state).toBe("live");
    expect(useWorkbenchStore.getState().logStreamStates[streamId]?.connEpoch).toBe(3);

    // Event for an inactive stream must be ignored
    useWorkbenchStore.getState().handleLogStreamStatus({
      streamId: "dev-other|2026-12-10|/var/log/other.log",
      deviceId: "dev-other",
      path: "/var/log/other.log",
      connEpoch: 1,
      state: "error",
      mode: "push",
      error: "ignored",
      updatedAt: "2026-12-10T10:00:02Z",
    });
    expect(
      useWorkbenchStore.getState().logStreamStates["dev-other|2026-12-10|/var/log/other.log"],
    ).toBeUndefined();
  });
});
