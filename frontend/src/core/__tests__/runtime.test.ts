import { describe, expect, it } from "vitest";
import { describeRuntime, freshnessPill, HIGH_LATENCY_MS } from "../runtimeHelpers";
import type { DeviceRecord, DeviceRuntimeSnapshot } from "../types";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";

const sampleDevice: DeviceRecord = {
  id: "dev-1",
  name: "robot-b2-181",
  shortCode: "181",
  kind: "edge",
  groupId: "ungrouped",
  favorite: false,
  host: "10.0.1.181",
  port: 22,
  username: "erc2500",
  authType: "password",
  keyPath: "",
  jumpDeviceId: null,
  isJumpHost: false,
  hostDeviceId: null,
  boardRole: "",
  logRoot: "~/workspace/logs",
  defaultDir: "~/workspace",
  termInitCmd: "",
  termAutoCdDefault: false,
  termReinitOnReconnect: true,
  webPort: 8080,
  notes: "",
  sortOrder: 0,
  hasSecret: true,
  routes: [],
  createdAt: "2026-11-25T00:00:00Z",
  updatedAt: "2026-11-25T00:00:00Z",
};

describe("Truthful Runtime Freshness", () => {
  it("never presents Reconnecting or Offline cached data as live", () => {
    const reconnecting: DeviceRuntimeSnapshot = {
      deviceId: "dev-1",
      connEpoch: 3,
      phase: {
        phase: "reconnecting",
        attempt: 2,
        nextRetryMs: 4000,
        reason: "Wi-Fi 断开",
      },
      freshness: "cachedStale",
      catchingUp: false,
      lastSyncedAt: "2026-11-25T10:12:30Z",
      activeRouteLabel: "直连",
      leases: [{ kind: "foreground" }],
      hasTransport: false,
      updatedAt: "2026-11-25T10:12:35Z",
    };

    const desc = describeRuntime(sampleDevice, reconnecting);
    expect(desc.isLive).toBe(false);
    expect(desc.isDisconnected).toBe(true);
    expect(desc.staleBanner).toContain("离线缓存");
    expect(desc.staleBanner).toContain("第 2 次重连");

    const pill = freshnessPill(reconnecting.freshness, true, reconnecting.lastSyncedAt);
    expect(pill.tone).toBe("err");
    expect(pill.text).toContain("离线缓存");
  });

  it("distinguishes Active live vs Active catchingUp vs WarmIdle", () => {
    const catching: DeviceRuntimeSnapshot = {
      deviceId: "dev-1",
      connEpoch: 4,
      phase: { phase: "active", latencyMs: 18, connectedAt: "2026-11-25T10:13:00Z" },
      freshness: "syncing",
      catchingUp: true,
      lastSyncedAt: "2026-11-25T10:12:30Z",
      activeRouteLabel: "直连",
      leases: [{ kind: "foreground" }],
      hasTransport: true,
      updatedAt: "2026-11-25T10:13:00Z",
    };
    const dCatch = describeRuntime(sampleDevice, catching);
    expect(dCatch.isLive).toBe(false);
    expect(dCatch.staleBanner).toContain("补齐");

    const warm: DeviceRuntimeSnapshot = {
      ...catching,
      phase: { phase: "warmIdle", since: "2026-11-25T10:14:00Z", latencyMs: 18 },
      freshness: "warmPaused",
      catchingUp: false,
    };
    const dWarm = describeRuntime(sampleDevice, warm);
    expect(dWarm.isOnlineOrWarm).toBe(true);
    expect(dWarm.dotClass).toBe("warm");
    expect(dWarm.badgeLabel).toBeNull();
  });

  it("classifies active RTT dot tone using HIGH_LATENCY_MS threshold", () => {
    const base: DeviceRuntimeSnapshot = {
      deviceId: "dev-1",
      connEpoch: 5,
      phase: { phase: "active", latencyMs: 12, connectedAt: "2026-11-25T10:15:00Z" },
      freshness: "live",
      catchingUp: false,
      lastSyncedAt: "2026-11-25T10:15:00Z",
      activeRouteLabel: "直连",
      leases: [{ kind: "foreground" }],
      hasTransport: true,
      updatedAt: "2026-11-25T10:15:00Z",
    };

    const low = describeRuntime(sampleDevice, base);
    expect(low.dotClass).toBe("ok");
    expect(low.shortText).toBe("直连 · 12ms");

    const boundary = describeRuntime(sampleDevice, {
      ...base,
      phase: { phase: "active", latencyMs: HIGH_LATENCY_MS, connectedAt: "2026-11-25T10:15:00Z" },
    });
    expect(boundary.dotClass).toBe("ok");

    const high = describeRuntime(sampleDevice, {
      ...base,
      phase: { phase: "active", latencyMs: HIGH_LATENCY_MS + 1, connectedAt: "2026-11-25T10:15:00Z" },
    });
    expect(high.dotClass).toBe("warn");
    expect(high.shortText).toBe(`直连 · ${HIGH_LATENCY_MS + 1}ms`);

    const unmeasured = describeRuntime(sampleDevice, {
      ...base,
      phase: { phase: "active", latencyMs: 0, connectedAt: "2026-11-25T10:15:00Z" },
    });
    expect(unmeasured.dotClass).toBe("ok");
    expect(unmeasured.shortText).toBe("直连 · 实时");
  });
});

describe("Smart Recent Devices Recording", () => {
  it("does not pollute recentDeviceIds on boot auto-focus or passive selection", async () => {
    useWorkbenchStore.setState({
      devices: [sampleDevice],
      recentDeviceIds: [],
      activeDeviceId: null,
    });
    await useWorkbenchStore.getState().selectDevice(sampleDevice.id, { fromBoot: true });
    expect(useWorkbenchStore.getState().recentDeviceIds).toEqual([]);

    useWorkbenchStore.getState().recordRecentDevice(sampleDevice.id);
    expect(useWorkbenchStore.getState().recentDeviceIds).toEqual([sampleDevice.id]);
  });
});
