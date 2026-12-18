import { describe, expect, it } from "vitest";
import {
  computeDockDeviceIds,
  DEVICE_ACCENT_HUES,
  formatLeaseSummary,
  getDeviceHue,
  getDownstreamDevices,
  orderGroupDevicesWithHierarchy,
  parseQuickHostInput,
  pickInitialBootDeviceId,
  placeInStableDockTabs,
  resolveChainFromJumpId,
  resolveJumpChain,
} from "../deviceAccent";
import type { DeviceRecord } from "../types";

function makeDev(overrides: Partial<DeviceRecord> & { id: string; name: string }): DeviceRecord {
  return {
    shortCode: overrides.name.slice(0, 2),
    kind: "edge",
    groupId: "g1",
    favorite: false,
    host: "10.0.0.1",
    port: 22,
    username: "root",
    authType: "key",
    keyPath: "",
    jumpDeviceId: null,
    isJumpHost: false,
    hostDeviceId: null,
    boardRole: "",
    logRoot: "/var/log",
    defaultDir: "~",
    termInitCmd: "",
    termAutoCdDefault: false,
    termReinitOnReconnect: true,
    webPort: null,
    notes: "",
    sortOrder: 0,
    hasSecret: false,
    routes: [],
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

describe("deviceAccent helpers", () => {
  it("returns deterministic non-semantic hues (strictly excluding red, amber, and green status bands)", () => {
    const h1 = getDeviceHue("dev-jump-gw");
    const h2 = getDeviceHue("dev-jump-gw");
    expect(h1).toBe(h2);
    expect(DEVICE_ACCENT_HUES).toContain(h1);
    expect(getDeviceHue(null)).toBe(DEVICE_ACCENT_HUES[0]);

    for (const hue of DEVICE_ACCENT_HUES) {
      // Never green (online), amber/yellow (reconnecting), red (offline), or neon magenta (300+)
      expect(hue).toBeGreaterThanOrEqual(190);
      expect(hue).toBeLessThanOrEqual(290);
    }
  });

  it("parses quick IP / host:port edits cleanly", () => {
    expect(parseQuickHostInput("192.168.123.182")).toEqual({ host: "192.168.123.182" });
    expect(parseQuickHostInput(" 10.20.4.160:2222 ")).toEqual({
      host: "10.20.4.160",
      port: 2222,
    });
    expect(parseQuickHostInput("robot.local:22")).toEqual({ host: "robot.local", port: 22 });
    expect(parseQuickHostInput("   ")).toBeNull();
  });

  it("seeds unified dock order cleanly from legacy pinned + favorite + recent and appends active device", () => {
    const d1 = makeDev({ id: "a", name: "G02 UNI", favorite: true, sortOrder: 10 });
    const d2 = makeDev({ id: "b", name: "jump-gw", favorite: true, sortOrder: 20 });
    const d3 = makeDev({ id: "c", name: "Robot-01", favorite: true, sortOrder: 30 });
    const d4 = makeDev({ id: "d", name: "QHT", sortOrder: 40 });
    const d5 = makeDev({ id: "e", name: "FIRE QHT", sortOrder: 50 });

    const tabs = computeDockDeviceIds([d1, d2, d3, d4, d5], "e", {
      legacyPinnedOrder: ["b", "a"],
      legacyRecentSlots: ["d"],
      recentMru: ["d"],
    });
    expect(tabs).toEqual(["b", "a", "c", "d", "e"]);

    // Once unified tabOrder is saved, respects exact user drag order
    const customOrder = computeDockDeviceIds([d1, d2, d3, d4, d5], "a", {
      tabOrder: ["d", "a", "b"],
    });
    expect(customOrder).toEqual(["d", "a", "b"]);
  });

  it("never reshuffles unified dock order when clicking any already-visible device", () => {
    const devices = [
      makeDev({ id: "r1", name: "Tab-1", sortOrder: 1 }),
      makeDev({ id: "r2", name: "Tab-2", sortOrder: 2 }),
      makeDev({ id: "r3", name: "Tab-3", sortOrder: 3 }),
    ];
    const validSet = new Set(devices.map((d) => d.id));

    // Clicking r2 while [r1, r2] are shown keeps exact slot order [r1, r2]
    const afterClickR2 = placeInStableDockTabs(["r1", "r2"], "r2", validSet, ["r1", "r2"], 2);
    expect(afterClickR2).toEqual(["r1", "r2"]);

    // Clicking r1 again keeps exact slot order [r1, r2]
    const afterClickR1 = placeInStableDockTabs(afterClickR2, "r1", validSet, ["r2", "r1"], 2);
    expect(afterClickR1).toEqual(["r1", "r2"]);

    // Opening off-dock r3 while r2 was most recent replaces LRU slot r1 in-place, leaving r2 untouched!
    const afterOpenR3 = placeInStableDockTabs(["r1", "r2"], "r3", validSet, ["r2", "r1"], 2);
    expect(afterOpenR3).toEqual(["r3", "r2"]);
  });

  it("falls back to first devices when nothing is open or recent", () => {
    const list = [
      makeDev({ id: "1", name: "A", sortOrder: 2 }),
      makeDev({ id: "2", name: "B", sortOrder: 1 }),
    ];
    const tabs = computeDockDeviceIds(list, null);
    expect(tabs).toEqual(["2", "1"]);
  });

  it("never resurrects a favorite device that the user closed from dockTabOrder on boot", () => {
    const favClosed = makeDev({ id: "b2-gw", name: "B2-管网", favorite: true, sortOrder: 1 });
    const tab1 = makeDev({ id: "hs", name: "B2-华数", sortOrder: 2 });
    const tab2 = makeDev({ id: "qht", name: "qht", sortOrder: 3 });
    const all = [favClosed, tab1, tab2];

    expect(
      pickInitialBootDeviceId(all, {
        dockEligible: all,
        lastActiveDeviceId: "qht",
        dockTabOrder: ["hs", "qht"],
      }),
    ).toBe("qht");

    expect(
      pickInitialBootDeviceId(all, {
        dockEligible: all,
        lastActiveDeviceId: "b2-gw",
        dockTabOrder: ["hs", "qht"],
      }),
    ).toBe("hs");

    expect(
      pickInitialBootDeviceId(all, {
        dockEligible: all,
        dockTabOrder: ["hs", "qht"],
      }),
    ).toBe("hs");
  });

  it("resolves single-hop, multi-hop, and cycle-safe jump chains", () => {
    const gw1 = makeDev({ id: "gw1", name: "Outer-GW", host: "1.1.1.1", isJumpHost: true });
    const gw2 = makeDev({
      id: "gw2",
      name: "UNI-GW",
      host: "172.16.0.2",
      isJumpHost: true,
      jumpDeviceId: "gw1",
    });
    const dog = makeDev({ id: "dog", name: "G02 UNI", host: "10.20.4.12", jumpDeviceId: "gw2" });

    expect(resolveJumpChain(dog, [gw1, gw2, dog])).toEqual([
      { id: "gw1", name: "Outer-GW", host: "1.1.1.1" },
      { id: "gw2", name: "UNI-GW", host: "172.16.0.2" },
    ]);

    // Cycle safety
    const loopA = makeDev({ id: "la", name: "A", jumpDeviceId: "lb" });
    const loopB = makeDev({ id: "lb", name: "B", jumpDeviceId: "la" });
    expect(resolveJumpChain(loopA, [loopA, loopB])).toEqual([
      { id: "lb", name: "B", host: "10.0.0.1" },
    ]);
  });

  it("summarizes repeated runtime leases into a concise single-line Chinese label", () => {
    expect(formatLeaseSummary([], 0)).toBe("空闲");
    expect(formatLeaseSummary([{ kind: "foreground" }], 2)).toBe("前台活跃");
    expect(
      formatLeaseSummary([
        { kind: "foreground" },
        { kind: "activeTerminal", id: "t1" },
        { kind: "activeTerminal", id: "t2" },
        { kind: "activeTerminal", id: "t3" },
        { kind: "activeTerminal", id: "t4" },
        { kind: "portForward", id: "pf1" },
      ]),
    ).toBe("终端 ×4 · 端口转发");
  });

  it("resolves multi-hop upstream chains from a parent jumpDeviceId and finds downstream children", () => {
    const gw = makeDev({ id: "gw", name: "jump-gw", host: "198.51.100.10" });
    const edge20 = makeDev({ id: "edge20", name: "20-外网主机", host: "203.0.113.20", jumpDeviceId: "gw" });
    const mcu = makeDev({ id: "mcu", name: "Unitree-MCU", host: "192.168.123.18", jumpDeviceId: "edge20" });
    const jetson = makeDev({ id: "jetson", name: "Unitree-Jetson", host: "192.168.123.161", jumpDeviceId: "edge20" });
    const all = [gw, edge20, mcu, jetson];

    // Creating a new 3rd-hop device behind mcu shows full 3-hop chain
    expect(resolveChainFromJumpId("mcu", all)).toEqual([
      { id: "gw", name: "jump-gw", host: "198.51.100.10" },
      { id: "edge20", name: "20-外网主机", host: "203.0.113.20" },
      { id: "mcu", name: "Unitree-MCU", host: "192.168.123.18" },
    ]);

    // Downstream children of edge20
    expect(getDownstreamDevices("edge20", all).map((d) => d.id)).toEqual(["jetson", "mcu"]);
    expect(getDownstreamDevices("mcu", all)).toEqual([]);
  });

  it("orders same-group jump children underneath their parent and tags cross-group jumps cleanly", () => {
    const extGw = makeDev({ id: "jump-gw", name: "jump-gw", groupId: "g-jump", sortOrder: 0 });
    const edge20 = makeDev({
      id: "edge20",
      name: "20-主机",
      groupId: "g-site",
      jumpDeviceId: "jump-gw",
      sortOrder: 10,
    });
    const mcu = makeDev({
      id: "mcu",
      name: "Unitree-MCU",
      groupId: "g-site",
      jumpDeviceId: "edge20",
      sortOrder: 30,
    });
    const sub = makeDev({
      id: "sub",
      name: "Inner-Board",
      groupId: "g-site",
      jumpDeviceId: "mcu",
      sortOrder: 5,
    });
    const standalone = makeDev({
      id: "solo",
      name: "直连机",
      groupId: "g-site",
      sortOrder: 20,
    });

    const rows = orderGroupDevicesWithHierarchy(
      [edge20, mcu, sub, standalone],
      [extGw, edge20, mcu, sub, standalone],
    );
    expect(
      rows.map((r) => ({
        id: r.device.id,
        depth: r.depth,
        ext: r.externalJumpName,
      })),
    ).toEqual([
      { id: "edge20", depth: 0, ext: "jump-gw" },
      { id: "mcu", depth: 1, ext: null },
      { id: "sub", depth: 2, ext: null },
      { id: "solo", depth: 0, ext: null },
    ]);
  });

  it("validates ports, whitespace, and IPv6 addresses strictly in parseQuickHostInput", () => {
    expect(parseQuickHostInput("192.168.123.18")).toEqual({ host: "192.168.123.18" });
    expect(parseQuickHostInput("192.168.123.18:2222")).toEqual({
      host: "192.168.123.18",
      port: 2222,
    });
    expect(parseQuickHostInput("[2001:db8::1]:2222")).toEqual({
      host: "2001:db8::1",
      port: 2222,
    });
    expect(parseQuickHostInput("[::1]")).toEqual({ host: "::1" });
    expect(parseQuickHostInput("fe80::1")).toEqual({ host: "fe80::1" });

    // Invalid ports, missing hosts, or whitespace must return null instead of falling through
    expect(parseQuickHostInput("192.168.123.18:99999")).toBeNull();
    expect(parseQuickHostInput("192.168.123.18:0")).toBeNull();
    expect(parseQuickHostInput("192.168.123.18:abc")).toBeNull();
    expect(parseQuickHostInput("192.168.123.18:")).toBeNull();
    expect(parseQuickHostInput(":22")).toBeNull();
    expect(parseQuickHostInput("[2001:db8::1]:99999")).toBeNull();
    expect(parseQuickHostInput("192.168.123.18 22")).toBeNull();
    expect(parseQuickHostInput("   ")).toBeNull();
  });
});
