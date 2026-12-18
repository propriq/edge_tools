import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_STORAGE_KEYS,
  clientStorage,
  DEFAULT_MQTT_DEVICE_UI,
  DEFAULT_MQTT_GLOBAL_UI,
  purgeDeviceClientStorage,
} from "../clientStorage";
import { api } from "../ipc";
import type { DeviceRecord } from "../types";
import { emptyDeviceWorkspace, emptyTermWorkspace } from "../../store/types";
import { makeLogKey, useWorkbenchStore } from "../../store/useWorkbenchStore";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function mkDevice(id: string, name: string): DeviceRecord {
  return {
    id,
    name,
    shortCode: id,
    kind: "edge",
    groupId: "ungrouped",
    favorite: false,
    host: "10.0.1.10",
    port: 22,
    username: "robot",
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
    createdAt: "2026-11-26T00:00:00Z",
    updatedAt: "2026-11-26T00:00:00Z",
  };
}

describe("Unified Client Storage & Backward-Compatible Keys", () => {
  let originalDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    if (originalDescriptor) {
      Object.defineProperty(window, "localStorage", originalDescriptor);
    }
  });

  it("preserves exact legacy localStorage key names, formats, and safe fallbacks", () => {
    // Defaults when empty
    expect(clientStorage.getRecentDevices()).toEqual([]);
    expect(clientStorage.getCompactDevices()).toBe(false);
    expect(clientStorage.getShowLineNumbers()).toBe(true);
    expect(clientStorage.getMonoFont()).toBe("default");
    expect(clientStorage.getWebShortcuts()).toEqual([]);
    expect(clientStorage.getWebLastTarget("dev-1")).toBeNull();
    expect(clientStorage.getFsLastPaths()).toEqual({});
    expect(clientStorage.getFsLastEndpoints()).toEqual({});
    expect(clientStorage.getFsShowHidden()).toBe(false);
    expect(clientStorage.getMqttDeviceUiMap()).toEqual({});
    expect(clientStorage.getMqttGlobalUi()).toEqual(DEFAULT_MQTT_GLOBAL_UI);

    // Roundtrip + verify raw wire format in localStorage matches legacy keys verbatim
    clientStorage.setRecentDevices(["dev-1", "dev-2"]);
    expect(window.localStorage.getItem("et-recent-devices")).toBe('["dev-1","dev-2"]');

    clientStorage.setCompactDevices(true);
    expect(window.localStorage.getItem("et-compact-devices")).toBe("1");
    expect(clientStorage.getCompactDevices()).toBe(true);

    clientStorage.setShowLineNumbers(false);
    expect(window.localStorage.getItem("et-show-line-numbers")).toBe("0");
    expect(clientStorage.getShowLineNumbers()).toBe(false);

    clientStorage.setMonoFont("jetbrains");
    expect(window.localStorage.getItem("et-mono-font")).toBe("jetbrains");
    expect(clientStorage.getMonoFont()).toBe("jetbrains");

    clientStorage.setWebShortcuts([
      { id: "c-1", label: "Dashboard", scheme: "http", host: "127.0.0.1", port: 8080, path: "/", custom: true },
    ]);
    expect(window.localStorage.getItem("et-web-shortcuts-v1")).toContain("Dashboard");

    clientStorage.setWebLastTarget("dev-1", { scheme: "https", host: "127.0.0.1", port: 8443, path: "/ui" });
    expect(clientStorage.getWebLastTarget("dev-1")).toEqual({
      scheme: "https",
      host: "127.0.0.1",
      port: 8443,
      path: "/ui",
    });

    clientStorage.setFsLastPath("dev-1", "/opt/robot");
    expect(window.localStorage.getItem("et-fs-last-paths")).toBe('{"dev-1":"/opt/robot"}');

    clientStorage.setFsLastEndpoint("right", "dev-1");
    expect(window.localStorage.getItem("et-fs-endpoints")).toBe('{"right":"dev-1"}');

    clientStorage.setFsShowHidden(true);
    expect(window.localStorage.getItem("et-fs-show-hidden")).toBe("1");
    expect(clientStorage.getFsShowHidden()).toBe(true);

    clientStorage.setMqttDeviceUiMap({
      "dev-1": { ...DEFAULT_MQTT_DEVICE_UI, selectedGroupId: "grp-1" },
    });
    expect(clientStorage.getMqttDeviceUiMap()["dev-1"]?.selectedGroupId).toBe("grp-1");

    clientStorage.setMqttGlobalUi({ ...DEFAULT_MQTT_GLOBAL_UI, lastDeviceId: "dev-1", sidebarWidth: 360 });
    expect(clientStorage.getMqttGlobalUi().lastDeviceId).toBe("dev-1");

    // Corrupt JSON never throws
    window.localStorage.setItem(CLIENT_STORAGE_KEYS.recentDevices, "{not-json");
    window.localStorage.setItem(CLIENT_STORAGE_KEYS.fsLastPaths, "[]");
    expect(clientStorage.getRecentDevices()).toEqual([]);
    expect(clientStorage.getFsLastPaths()).toEqual({});
  });

  it("purges all per-device localStorage entries without touching other devices or global prefs", () => {
    clientStorage.setRecentDevices(["dev-del", "dev-keep"]);
    clientStorage.setDockTabOrder(["dev-del", "dev-keep"]);
    clientStorage.setDockPinnedOrder(["dev-del", "dev-keep"]);
    clientStorage.setDockRecentOrder(["dev-keep", "dev-del"]);
    clientStorage.setCompactDevices(true);
    clientStorage.setMonoFont("fira");
    clientStorage.setWebShortcuts([
      { id: "c-1", label: "Custom", scheme: "http", host: "127.0.0.1", port: 9000, path: "/", custom: true },
    ]);
    clientStorage.setWebLastTarget("dev-del", { scheme: "http", host: "127.0.0.1", port: 8080, path: "/" });
    clientStorage.setWebLastTarget("dev-keep", { scheme: "http", host: "127.0.0.1", port: 3000, path: "/dash" });
    clientStorage.recordWebRecent("dev-del", { scheme: "http", host: "192.168.123.18", port: 80, path: "/cam" });
    clientStorage.recordWebRecent("dev-keep", { scheme: "https", host: "127.0.0.1", port: 8443, path: "/status" });
    clientStorage.setFsLastPath("dev-del", "/var/log");
    clientStorage.setFsLastPath("dev-keep", "/home/keep");
    clientStorage.setFsLastPath("local", "/Users/tester");
    clientStorage.setFsLastEndpoint("left", "dev-keep");
    clientStorage.setFsLastEndpoint("right", "dev-del");
    clientStorage.setExplorerShortcutOrder("dev-del", ["defaultDir", "logRoot"]);
    clientStorage.setExplorerShortcutOrder("dev-keep", ["logRoot", "defaultDir"]);
    clientStorage.setMqttDeviceUiMap({
      "dev-del": { ...DEFAULT_MQTT_DEVICE_UI, selectedGroupId: "sub-del" },
      "dev-keep": { ...DEFAULT_MQTT_DEVICE_UI, selectedGroupId: "sub-keep" },
    });
    clientStorage.setMqttGlobalUi({ ...DEFAULT_MQTT_GLOBAL_UI, lastDeviceId: "dev-del", prettyJson: false });

    purgeDeviceClientStorage("dev-del");

    expect(clientStorage.getRecentDevices()).toEqual(["dev-keep"]);
    expect(clientStorage.getDockTabOrder()).toEqual(["dev-keep"]);
    expect(clientStorage.getDockPinnedOrder()).toEqual(["dev-keep"]);
    expect(clientStorage.getDockRecentOrder()).toEqual(["dev-keep"]);
    expect(clientStorage.getWebLastTarget("dev-del")).toBeNull();
    expect(clientStorage.getWebLastTarget("dev-keep")?.port).toBe(3000);
    expect(clientStorage.getWebRecents("dev-del")).toEqual([]);
    expect(clientStorage.getWebRecents("dev-keep")).toHaveLength(1);
    expect(clientStorage.getFsLastPaths()).toEqual({
      "dev-keep": "/home/keep",
      local: "/Users/tester",
    });
    expect(clientStorage.getFsLastEndpoints()).toEqual({ left: "dev-keep" });
    expect(clientStorage.getExplorerShortcutOrder("dev-del")).toEqual([]);
    expect(clientStorage.getExplorerShortcutOrder("dev-keep")).toEqual(["logRoot", "defaultDir"]);
    expect(Object.keys(clientStorage.getMqttDeviceUiMap())).toEqual(["dev-keep"]);
    expect(clientStorage.getMqttGlobalUi()).toMatchObject({
      lastDeviceId: null,
      prettyJson: false,
    });
    // Global settings remain untouched
    expect(clientStorage.getCompactDevices()).toBe(true);
    expect(clientStorage.getMonoFont()).toBe("fira");
    expect(clientStorage.getWebShortcuts()).toHaveLength(1);
  });

  it("cascades deleteDevice cleanup across store workspaces, termWorkspaces, buffers, and clientStorage", async () => {
    const deleteSpy = vi.spyOn(api, "deleteDevice").mockResolvedValueOnce(undefined);
    try {
      const delDev = mkDevice("dev-del", "robot-del");
      const keepDev = mkDevice("dev-keep", "robot-keep");
      const delLogKey = makeLogKey("dev-del", "2026-11-26", "/logs/del.log");
      const keepLogKey = makeLogKey("dev-keep", "2026-11-26", "/logs/keep.log");

      clientStorage.setRecentDevices(["dev-del", "dev-keep"]);
      clientStorage.setFsLastPath("dev-del", "/tmp/del");
      clientStorage.setFsLastPath("dev-keep", "/tmp/keep");
      clientStorage.setWebLastTarget("dev-del", { scheme: "http", host: "127.0.0.1", port: 8080, path: "/" });
      clientStorage.setMqttDeviceUiMap({
        "dev-del": { ...DEFAULT_MQTT_DEVICE_UI, selectedGroupId: "g-del" },
      });

      useWorkbenchStore.setState({
        devices: [delDev, keepDev],
        activeDeviceId: "dev-del",
        recentDeviceIds: ["dev-del", "dev-keep"],
        workspaces: {
          "dev-del": emptyDeviceWorkspace(),
          "dev-keep": emptyDeviceWorkspace(),
        },
        termWorkspaces: {
          "dev-del": { ...emptyTermWorkspace(), open: true },
          "dev-keep": emptyTermWorkspace(),
        },
        logBuffers: {
          [delLogKey]: {
            lines: ["del-line"],
            startOffset: 0,
            byteOffset: 8,
            totalBytes: 8,
            connEpoch: 1,
            isGz: false,
            loading: false,
            error: null,
            truncatedBefore: false,
            lastUpdatedAt: null,
            lastAccessedAt: Date.now(),
          },
          [keepLogKey]: {
            lines: ["keep-line"],
            startOffset: 0,
            byteOffset: 9,
            totalBytes: 9,
            connEpoch: 1,
            isGz: false,
            loading: false,
            error: null,
            truncatedBefore: false,
            lastUpdatedAt: null,
            lastAccessedAt: Date.now(),
          },
        },
        logViews: {
          [delLogKey]: { follow: true, unseen: 0, query: "", matchIdx: 0, filterOnly: false, wrap: false },
          [keepLogKey]: { follow: true, unseen: 0, query: "", matchIdx: 0, filterOnly: false, wrap: false },
        },
        activeLogStreams: {
          [delLogKey]: { deviceId: "dev-del", path: "/logs/del.log" },
          [keepLogKey]: { deviceId: "dev-keep", path: "/logs/keep.log" },
        },
        editorTarget: {
          endpoint: { kind: "device", deviceId: "dev-del" },
          deviceName: "robot-del",
          path: "/etc/robot.yaml",
        },
      });

      await useWorkbenchStore.getState().deleteDevice("dev-del");

      expect(deleteSpy).toHaveBeenCalledWith("dev-del");
      const after = useWorkbenchStore.getState();
      expect(after.devices.map((d) => d.id)).toEqual(["dev-keep"]);
      expect(after.activeDeviceId).toBe("dev-keep");
      expect(after.recentDeviceIds).toEqual(["dev-keep"]);
      expect(after.workspaces["dev-del"]).toBeUndefined();
      expect(after.workspaces["dev-keep"]).toBeDefined();
      expect(after.termWorkspaces["dev-del"]).toBeUndefined();
      expect(after.termWorkspaces["dev-keep"]).toBeDefined();
      expect(after.logBuffers[delLogKey]).toBeUndefined();
      expect(after.logBuffers[keepLogKey]).toBeDefined();
      expect(after.logViews[delLogKey]).toBeUndefined();
      expect(after.logViews[keepLogKey]).toBeDefined();
      expect(after.activeLogStreams[delLogKey]).toBeUndefined();
      expect(after.activeLogStreams[keepLogKey]).toBeDefined();
      expect(after.editorTarget).toBeNull();

      expect(clientStorage.getRecentDevices()).toEqual(["dev-keep"]);
      expect(clientStorage.getFsLastPaths()).toEqual({ "dev-keep": "/tmp/keep" });
      expect(clientStorage.getWebLastTarget("dev-del")).toBeNull();
      expect(clientStorage.getMqttDeviceUiMap()["dev-del"]).toBeUndefined();
    } finally {
      deleteSpy.mockRestore();
    }
  });

  it("defaults terminal to Peek mode (unpinned) and persists pinned toggle", () => {
    expect(clientStorage.getTermPinned()).toBe(false);
    clientStorage.setTermPinned(true);
    expect(clientStorage.getTermPinned()).toBe(true);
    clientStorage.setTermPinned(false);
    expect(clientStorage.getTermPinned()).toBe(false);
  });

  it("records per-device recent terminal commands and cleans them up on device purge", () => {
    clientStorage.recordTermRecentCommand("dev-a", "ros2 topic list", "ROS 话题");
    clientStorage.recordTermRecentCommand("dev-b", "df -h", "看磁盘");
    expect(clientStorage.getTermRecentCommands("dev-a")[0]?.command).toBe("ros2 topic list");

    clientStorage.saveTermTemplateVarValues({ service: "robot-core" });
    expect(clientStorage.getTermTemplateVarValues().service).toBe("robot-core");

    clientStorage.purgeDeviceClientStorage("dev-a");
    const raw = JSON.parse(
      window.localStorage.getItem(clientStorage.keys.termRecentCommands) || "{}",
    ) as Record<string, unknown>;
    expect(raw["dev-a"]).toBeUndefined();
    expect(raw["dev-b"]).toBeDefined();
  });
});
