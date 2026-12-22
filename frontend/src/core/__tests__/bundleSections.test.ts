import { describe, expect, it } from "vitest";
import {
  formatImportReportSummary,
  formatSecretCountsSummary,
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
      expect(parsed.preview.hasEncryptedSecrets).toBe(false);
      expect(parsed.preview.secretCounts).toBeNull();
    }
  });

  it("reports invalid JSON cleanly", () => {
    const bad = inspectBundleJson("{not-json");
    expect(bad.ok).toBe(false);
  });

  it("formats concise import summary across merge and overwrite modes including secrets", () => {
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
        secretsImported: 5,
        secretsSkipped: false,
      },
      "overwrite",
    );
    expect(summary).toContain("新增设备 1 台");
    expect(summary).toContain("更新设备 2 台");
    expect(summary).toContain("网页收藏 2 项");
    expect(summary).toContain("板卡预置 3 项");
    expect(summary).toContain("终端命令 3 条");
    expect(summary).toContain("MQTT 3 项");
    expect(summary).toContain("已还原凭据 5 项");

    const skippedSummary = formatImportReportSummary(
      {
        devicesAdded: 1,
        devicesUpdated: 0,
        bookmarksImported: 0,
        snippetsImported: 0,
        highlightRulesImported: 0,
        mqttBrokersImported: 0,
        mqttSubscriptionsImported: 0,
        secretsImported: 0,
        secretsSkipped: true,
      },
      "merge",
    );
    expect(skippedSummary).toContain("已跳过加密凭据");
  });

  it("detects encryptedSecrets envelope and formats secret counts", () => {
    const raw = JSON.stringify({
      version: 2,
      exportedAt: "2026-12-22T06:00:00Z",
      includedSections: ["devices", "mqtt", "boardPresets"],
      devices: [{ id: "d1", name: "quad-01" }],
      encryptedSecrets: {
        version: 1,
        kdf: "pbkdf2-hmac-sha256",
        iterations: 120000,
        salt: "c2FsdC1iYXNlNjQ=",
        cipher: "fernet-aes128cbc-hmacsha256",
        ciphertext: "gAAAAABencryptedtoken",
        counts: {
          devices: 2,
          routes: 1,
          mqttBrokers: 1,
          boardPresets: 3,
        },
      },
    });
    const parsed = inspectBundleJson(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.preview.hasEncryptedSecrets).toBe(true);
      expect(parsed.preview.bundle.encryptedSecrets?.ciphertext).toBe("gAAAAABencryptedtoken");
      expect(formatSecretCountsSummary(parsed.preview.secretCounts)).toBe(
        "设备 2 · 线路 1 · MQTT 1 · 板卡预置 3",
      );
    }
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
