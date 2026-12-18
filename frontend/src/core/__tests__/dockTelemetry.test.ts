import { describe, expect, it } from "vitest";
import {
  computeDockDragSlotLeft,
  computeDockDragTargetIndex,
  computeDockPillWidth,
  computeTransferPctByDeviceId,
  describeDockCapsule,
  formatDockFullHost,
  formatMiddleElideName,
  getDockDensityPreset,
} from "../../features/chrome/dockTelemetry";
import type {
  DeviceRecord,
  DeviceRuntimeSnapshot,
  TransferJob,
} from "../types";

function makeDevice(overrides: Partial<DeviceRecord> & { id: string; name: string }): DeviceRecord {
  return {
    shortCode: "",
    kind: "edge",
    groupId: "g1",
    favorite: false,
    host: "192.168.10.12",
    port: 22,
    username: "unitree",
    authType: "password",
    keyPath: "",
    jumpDeviceId: null,
    isJumpHost: false,
    hostDeviceId: null,
    boardRole: "",
    logRoot: "/var/log",
    defaultDir: "/home",
    termInitCmd: "",
    termAutoCdDefault: false,
    termReinitOnReconnect: true,
    webPort: null,
    notes: "",
    sortOrder: 0,
    hasSecret: true,
    routes: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeSnap(
  deviceId: string,
  phase: DeviceRuntimeSnapshot["phase"],
  extra: Partial<DeviceRuntimeSnapshot> = {},
): DeviceRuntimeSnapshot {
  return {
    deviceId,
    connEpoch: 1,
    phase,
    freshness: "live",
    catchingUp: false,
    lastSyncedAt: null,
    activeRouteLabel: "直连",
    leases: [],
    hasTransport: true,
    updatedAt: "2026-01-01T00:00:00Z",
    ...extra,
  };
}

describe("dockTelemetry", () => {
  it("formats full host including non-default port and active route override", () => {
    const d1 = makeDevice({ id: "d1", name: "B2", host: "192.168.20.160", port: 22 });
    expect(formatDockFullHost(d1)).toBe("192.168.20.160");

    const d2 = makeDevice({ id: "d2", name: "B2-Custom", host: "192.168.20.160", port: 2222 });
    expect(formatDockFullHost(d2)).toBe("192.168.20.160:2222");

    const dLocal = makeDevice({ id: "loc", name: "本机", kind: "local", host: "" });
    expect(formatDockFullHost(dLocal)).toBe("localhost");
  });

  it("describes live direct jump host, 1-hop child, and 2-hop chain secondary-flip previews", () => {
    const bastion = makeDevice({ id: "b", name: "Robot-SiteB-GW", host: "192.168.10.45" });
    const relay = makeDevice({
      id: "r",
      name: "中继节点-01",
      host: "192.168.20.10",
      jumpDeviceId: "b",
    });
    const leaf = makeDevice({
      id: "l",
      name: "Robot-SiteA-01",
      host: "198.51.100.109",
      jumpDeviceId: "r",
    });
    const all = [bastion, relay, leaf];

    const bastionVm = describeDockCapsule(
      bastion,
      makeSnap("b", { phase: "active", latencyMs: 14, connectedAt: "" }),
      all,
      null,
    );
    expect(bastionVm.statusKind).toBe("live");
    expect(bastionVm.inactiveMain).toEqual({ text: "14ms", tone: "ok", suffix: undefined });
    expect(bastionVm.activeMain).toEqual({
      host: "192.168.10.45",
      trailing: { text: "14ms", tone: "ok" },
    });
    expect(bastionVm.activeTopoPreview).toEqual({
      routeKind: "directJump",
      downstreamCount: 1,
      hintText: "链路与板卡 · 点击展开",
    });

    const leafVm = describeDockCapsule(
      leaf,
      makeSnap("l", { phase: "active", latencyMs: 38, connectedAt: "" }),
      all,
      null,
    );
    expect(leafVm.inactiveMain).toEqual({
      prefix: "↳ 中继节点-01",
      text: "38ms",
      tone: "ok",
    });
    expect(leafVm.activeTopoPreview).toEqual({
      routeKind: "hop",
      parentName: "中继节点-01",
      hopCount: 2,
      hintText: "链路与板卡 · 点击展开",
    });
  });

  it("prioritizes urgent states (reconnecting, offline, high latency, transfer, warmIdle + terminal)", () => {
    const dev = makeDevice({ id: "d1", name: "Robot-SiteA-unitree", host: "192.168.10.12" });

    const reconn = describeDockCapsule(
      dev,
      makeSnap("d1", { phase: "reconnecting", attempt: 2, nextRetryMs: 1000, reason: "timeout" }),
      [dev],
      null,
    );
    expect(reconn.statusKind).toBe("reconn");
    expect(reconn.inactiveMain).toEqual({ text: "重连 #2…", tone: "warn" });
    expect(reconn.activeMain.leading).toEqual({ text: "重连 #2…", tone: "warn" });

    const offline = describeDockCapsule(
      dev,
      makeSnap("d1", { phase: "offline", reason: "refused" }),
      [dev],
      null,
    );
    expect(offline.statusKind).toBe("err");
    expect(offline.inactiveMain).toEqual({ text: "已断线", tone: "err" });

    const jitter = describeDockCapsule(
      dev,
      makeSnap("d1", { phase: "active", latencyMs: 210, connectedAt: "" }),
      [dev],
      null,
    );
    expect(jitter.statusKind).toBe("warn");
    expect(jitter.inactiveMain).toEqual({ text: "210ms 抖动", tone: "warn" });

    const warmTerm = describeDockCapsule(
      dev,
      makeSnap("d1", {
        phase: "warmIdle",
        since: "",
        latencyMs: 20,
      }, { leases: [{ kind: "activeTerminal", id: "t1" }] }),
      [dev],
      null,
    );
    expect(warmTerm.statusKind).toBe("warm");
    expect(warmTerm.hasActiveTerminal).toBe(true);
    expect(warmTerm.inactiveMain).toEqual({ text: "保温", tone: "muted", suffix: ">_" });

    const xfer = describeDockCapsule(
      dev,
      makeSnap("d1", { phase: "active", latencyMs: 18, connectedAt: "" }),
      [dev],
      64,
    );
    expect(xfer.transferPct).toBe(64);
    expect(xfer.inactiveMain).toEqual({ text: "传输中", tone: "xfer" });
    expect(xfer.activeMain.trailing).toEqual({ text: "传输中", tone: "xfer" });
  });

  it("maps active transfer progress per device without leaking finished jobs", () => {
    const a = makeDevice({ id: "a", name: "Robot-A2" });
    const b = makeDevice({ id: "b", name: "Robot-B2" });
    const jobs: TransferJob[] = [
      {
        id: "j1",
        label: "bag.tar",
        srcLabel: "本机",
        dstLabel: "Robot-A2",
        state: "running",
        bytesDone: 640,
        bytesTotal: 1000,
        speedBps: 100,
        error: null,
        createdAt: "",
      },
      {
        id: "j2",
        label: "done.log",
        srcLabel: "Robot-B2",
        dstLabel: "本机",
        state: "done",
        bytesDone: 500,
        bytesTotal: 500,
        speedBps: 0,
        error: null,
        createdAt: "",
      },
    ];
    const pctMap = computeTransferPctByDeviceId([a, b], jobs);
    expect(pctMap.get("a")).toBe(64);
    expect(pctMap.has("b")).toBe(false);
  });

  it("middle-elides long twin robot names while preserving distinguishing suffixes", () => {
    const a = formatMiddleElideName("Robot-SiteA-巡检01", 92, 12.5);
    const b = formatMiddleElideName("Robot-SiteA-巡检02", 92, 12.5);
    expect(a).toContain("…");
    expect(a.endsWith("巡检01")).toBe(true);
    expect(b.endsWith("巡检02")).toBe(true);
    expect(a).not.toBe(b);
    expect(a).not.toContain("-…");

    // Short names remain untouched
    expect(formatMiddleElideName("巡检A2", 92, 12.5)).toBe("巡检A2");
  });

  it("computes uniform inactive widths and bounded active bloom widths per density preset", () => {
    const preset = getDockDensityPreset("default");
    const shortDev = makeDevice({ id: "s", name: "巡检A2", host: "192.168.10.12" });
    const longDev = makeDevice({
      id: "l",
      name: "Robot-SiteA-二期巡检测试主机-02",
      host: "198.51.100.109",
    });
    const shortVm = describeDockCapsule(shortDev, undefined, [shortDev, longDev], null);
    const longVm = describeDockCapsule(longDev, undefined, [shortDev, longDev], null);

    // Inactive widths are strictly uniform regardless of name length
    expect(computeDockPillWidth(shortDev, shortVm, false, preset)).toBe(preset.restWidth);
    expect(computeDockPillWidth(longDev, longVm, false, preset)).toBe(preset.restWidth);

    // Active widths bloom smoothly within preset bounds
    const actShort = computeDockPillWidth(shortDev, shortVm, true, preset);
    const actLong = computeDockPillWidth(longDev, longVm, true, preset);
    expect(actShort).toBeGreaterThanOrEqual(preset.activeMinWidth);
    expect(actLong).toBeGreaterThan(actShort);
    expect(actLong).toBeLessThanOrEqual(preset.activeMaxWidth);
  });

  it("computes exact mixed-width drag slot positions and hysteresis target index without oscillation", () => {
    // Tab 0 (148), Tab 1 active wide (220), Tab 2 (148), gap = 6
    const widths = [148, 220, 148];
    const gap = 6;
    expect(computeDockDragSlotLeft(widths, 1, 0, gap)).toBe(0);
    expect(computeDockDragSlotLeft(widths, 1, 1, gap)).toBe(154);
    expect(computeDockDragSlotLeft(widths, 1, 2, gap)).toBe(308);

    // Dragging wide Tab 1 right past midpoint between slot 1 (center 264) & slot 2 (center 418) -> midpoint 341
    expect(computeDockDragTargetIndex(widths, 1, 1, 344, gap, 6)).toBe(1); // within hysteresis
    expect(computeDockDragTargetIndex(widths, 1, 1, 355, gap, 6)).toBe(2); // smoothly moves to slot 2
    // Dragging left to slot 0 (center 110)
    expect(computeDockDragTargetIndex(widths, 1, 1, 150, gap, 6)).toBe(0);
  });
});
