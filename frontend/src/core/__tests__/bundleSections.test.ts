import { describe, expect, it } from "vitest";
import {
  formatImportReportSummary,
  inspectBundleJson,
} from "../../features/settings/TeamBundleSection";

describe("TeamBundleSection selective bundle helpers", () => {
  it("inspects partial bundles and detects available module counts", () => {
    const raw = JSON.stringify({
      version: 2,
      exportedAt: "2026-11-29T13:00:00Z",
      includedSections: ["devices", "highlightRules"],
      groups: [{ id: "g1", name: "Robot", sortOrder: 0 }],
      devices: [{ id: "d1", name: "robot-01" }],
      bookmarks: [],
      snippets: [],
      highlightRules: [{ id: "r1", keyword: "ERR" }, { id: "r2", keyword: "WARN" }],
    });

    const parsed = inspectBundleJson(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.preview.counts).toEqual({
        devices: 1,
        boardPresets: 0,
        bookmarks: 0,
        webShortcuts: 0,
        snippets: 0,
        highlightRules: 2,
        mqtt: 0,
      });
      expect(parsed.preview.available.devices).toBe(true);
      expect(parsed.preview.available.highlightRules).toBe(true);
      expect(parsed.preview.available.snippets).toBe(false);
    }
  });

  it("reports invalid JSON cleanly", () => {
    const bad = inspectBundleJson("{not-json");
    expect(bad.ok).toBe(false);
  });

  it("formats concise import summary across merge and overwrite modes", () => {
    const summary = formatImportReportSummary(
      {
        devicesAdded: 1,
        devicesUpdated: 2,
        bookmarksImported: 0,
        snippetsImported: 3,
        highlightRulesImported: 0,
        mqttBrokersImported: 1,
        mqttSubscriptionsImported: 2,
        webShortcutsImported: 2,
        boardPresetsImported: 3,
      },
      "overwrite",
    );
    expect(summary).toContain("新增设备 1 台");
    expect(summary).toContain("更新设备 2 台");
    expect(summary).toContain("网页收藏 2 项");
    expect(summary).toContain("板卡预置 3 项");
    expect(summary).toContain("终端命令 3 条");
    expect(summary).toContain("MQTT 3 项");
  });

  it("detects boardPresets section presence accurately", () => {
    const raw = JSON.stringify({
      version: 2,
      exportedAt: "2026-12-18T00:00:00Z",
      includedSections: ["boardPresets"],
      boardPresets: [
        { id: "bp-1", role: "RK3588", host: "192.168.10.20", port: 22, username: "firefly" },
      ],
    });
    const parsed = inspectBundleJson(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.preview.counts.boardPresets).toBe(1);
      expect(parsed.preview.available.boardPresets).toBe(true);
      expect(parsed.preview.available.devices).toBe(false);
    }
  });
});
