import { describe, expect, it } from "vitest";
import type { DeviceRecord, DeviceRuntimeSnapshot } from "../types";
import {
  buildJumpHopsByDeviceId,
  buildOnlineDeviceKey,
  parseOnlineDeviceKey,
} from "../../features/devices/fleetHelpers";

function makeDevice(overrides: Partial<DeviceRecord> & { id: string }): DeviceRecord {
  return {
    name: overrides.id,
    shortCode: "",
    kind: "edge",
    groupId: "g1",
    host: "10.0.0.1",
    port: 22,
    username: "root",
    authType: "key",
    keyPath: "",
    hasSecret: false,
    jumpDeviceId: null,
    isJumpHost: false,
    hostDeviceId: null,
    boardRole: "",
    logRoot: "/var/log",
    defaultDir: "/home/root",
    termInitCmd: "",
    termAutoCdDefault: false,
    termReinitOnReconnect: true,
    webPort: null,
    notes: "",
    favorite: false,
    sortOrder: 0,
    routes: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeRuntime(
  deviceId: string,
  phase: DeviceRuntimeSnapshot["phase"],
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
  };
}

describe("fleetHelpers", () => {
  it("keeps onlineDeviceKey identical across latency-only heartbeat updates", () => {
    const devices = [
      makeDevice({ id: "local", kind: "local" }),
      makeDevice({ id: "dev-a" }),
      makeDevice({ id: "dev-b" }),
      makeDevice({ id: "dev-c" }),
    ];

    const rt1: Record<string, DeviceRuntimeSnapshot> = {
      "dev-a": makeRuntime("dev-a", {
        phase: "active",
        latencyMs: 12,
        connectedAt: "2026-01-01T00:00:00Z",
      }),
      "dev-b": makeRuntime("dev-b", {
        phase: "warmIdle",
        since: "2026-01-01T00:00:00Z",
        latencyMs: 15,
      }),
      "dev-c": makeRuntime("dev-c", {
        phase: "reconnecting",
        attempt: 1,
        nextRetryMs: 2000,
        reason: "eof",
      }),
    };
    const rt2: Record<string, DeviceRuntimeSnapshot> = {
      "dev-a": makeRuntime("dev-a", {
        phase: "active",
        latencyMs: 48,
        connectedAt: "2026-01-01T00:00:00Z",
      }),
      "dev-b": makeRuntime("dev-b", {
        phase: "warmIdle",
        since: "2026-01-01T00:00:00Z",
        latencyMs: 22,
      }),
      "dev-c": makeRuntime("dev-c", {
        phase: "reconnecting",
        attempt: 4,
        nextRetryMs: 5000,
        reason: "timeout",
      }),
    };

    const k1 = buildOnlineDeviceKey(devices, rt1);
    const k2 = buildOnlineDeviceKey(devices, rt2);
    expect(k1).toBe(k2);
    expect(parseOnlineDeviceKey(k1)).toEqual(new Set(["local", "dev-a", "dev-b"]));
  });

  it("changes onlineDeviceKey when a device enters or leaves online/warmIdle", () => {
    const devices = [makeDevice({ id: "dev-a" }), makeDevice({ id: "dev-b" })];
    const kOffline = buildOnlineDeviceKey(devices, {
      "dev-a": makeRuntime("dev-a", { phase: "offline", reason: "timeout" }),
    });
    const kOnline = buildOnlineDeviceKey(devices, {
      "dev-a": makeRuntime("dev-a", {
        phase: "active",
        latencyMs: 8,
        connectedAt: "2026-01-01T00:00:00Z",
      }),
    });

    expect(kOffline).toBe("");
    expect(parseOnlineDeviceKey(kOffline).size).toBe(0);
    expect(kOnline).not.toBe(kOffline);
    expect(parseOnlineDeviceKey(kOnline)).toEqual(new Set(["dev-a"]));
  });

  it("pre-resolves multi-hop jump chains and guards against cycles", () => {
    const jumpOuter = makeDevice({ id: "j1", name: "Bastion", kind: "jump", host: "1.1.1.1" });
    const jumpInner = makeDevice({
      id: "j2",
      name: "Relay",
      kind: "jump",
      host: "10.0.0.2",
      jumpDeviceId: "j1",
    });
    const robot = makeDevice({
      id: "r1",
      name: "Robot-1",
      host: "192.168.123.18",
      jumpDeviceId: "j2",
    });
    const cycA = makeDevice({ id: "ca", jumpDeviceId: "cb" });
    const cycB = makeDevice({ id: "cb", jumpDeviceId: "ca" });

    const map = buildJumpHopsByDeviceId([jumpOuter, jumpInner, robot, cycA, cycB]);
    expect(map.get("r1")?.map((h) => h.id)).toEqual(["j1", "j2"]);
    expect(map.has("j1")).toBe(false);
    expect(map.get("ca")?.map((h) => h.id)).toEqual(["cb"]);
  });
});
