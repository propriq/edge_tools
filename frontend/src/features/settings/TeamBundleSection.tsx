import { useEffect, useMemo, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Check, Copy, Download, Upload } from "lucide-react";
import { writeClipboardText } from "../../core/clipboard";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import type {
  BundleImportMode,
  BundleImportReport,
  BundleSections,
  TeamInventoryBundle,
} from "../../core/types";

export type BundleSectionKey = keyof BundleSections;

export interface BundleSectionMeta {
  key: BundleSectionKey;
  label: string;
}

export const BUNDLE_SECTION_META: readonly BundleSectionMeta[] = [
  { key: "devices", label: "设备与分组" },
  { key: "boardPresets", label: "板卡预置" },
  { key: "bookmarks", label: "目录书签" },
  { key: "webShortcuts", label: "网页收藏" },
  { key: "snippets", label: "终端常用命令" },
  { key: "highlightRules", label: "日志高亮规则" },
  { key: "mqtt", label: "MQTT 配置" },
];

export const ALL_SECTIONS_ON: BundleSections = {
  devices: true,
  boardPresets: true,
  bookmarks: true,
  webShortcuts: true,
  snippets: true,
  highlightRules: true,
  mqtt: true,
};

export interface ParsedBundlePreview {
  bundle: TeamInventoryBundle;
  counts: Record<BundleSectionKey, number>;
  available: BundleSections;
}

export function inspectBundleJson(
  rawText: string,
): { ok: true; preview: ParsedBundlePreview } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: "" };
  }
  try {
    const parsed = JSON.parse(trimmed) as Partial<TeamInventoryBundle>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "JSON 格式不正确：根节点必须为对象" };
    }
    const groups = Array.isArray(parsed.groups) ? parsed.groups : [];
    const devices = Array.isArray(parsed.devices) ? parsed.devices : [];
    const bookmarks = Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [];
    const snippets = Array.isArray(parsed.snippets) ? parsed.snippets : [];
    const highlightRules = Array.isArray(parsed.highlightRules) ? parsed.highlightRules : [];
    const mqttBrokers = Array.isArray(parsed.mqttBrokers) ? parsed.mqttBrokers : [];
    const mqttSubscriptions = Array.isArray(parsed.mqttSubscriptions)
      ? parsed.mqttSubscriptions
      : [];
    const webShortcuts = Array.isArray(parsed.webShortcuts) ? parsed.webShortcuts : [];
    const boardPresets = Array.isArray(parsed.boardPresets) ? parsed.boardPresets : [];

    const counts: Record<BundleSectionKey, number> = {
      devices: devices.length,
      boardPresets: boardPresets.length,
      bookmarks: bookmarks.length,
      webShortcuts: webShortcuts.length,
      snippets: snippets.length,
      highlightRules: highlightRules.length,
      mqtt: mqttBrokers.length + mqttSubscriptions.length,
    };
    const includedSet = Array.isArray(parsed.includedSections)
      ? new Set(parsed.includedSections)
      : null;

    const available: BundleSections = {
      devices: counts.devices > 0 || groups.length > 0 || Boolean(includedSet?.has("devices")),
      boardPresets: counts.boardPresets > 0 || Boolean(includedSet?.has("boardPresets")),
      bookmarks: counts.bookmarks > 0 || Boolean(includedSet?.has("bookmarks")),
      webShortcuts: counts.webShortcuts > 0 || Boolean(includedSet?.has("webShortcuts")),
      snippets: counts.snippets > 0 || Boolean(includedSet?.has("snippets")),
      highlightRules: counts.highlightRules > 0 || Boolean(includedSet?.has("highlightRules")),
      mqtt: counts.mqtt > 0 || Boolean(includedSet?.has("mqtt")),
    };

    const bundle: TeamInventoryBundle = {
      version: typeof parsed.version === "number" ? parsed.version : 2,
      exportedAt: typeof parsed.exportedAt === "string" ? parsed.exportedAt : "",
      includedSections: Array.isArray(parsed.includedSections)
        ? parsed.includedSections
        : undefined,
      groups,
      devices,
      bookmarks,
      snippets,
      highlightRules,
      mqttBrokers,
      mqttSubscriptions,
      webShortcuts,
      boardPresets,
    };

    return { ok: true, preview: { bundle, counts, available } };
  } catch (err) {
    return { ok: false, error: `JSON 解析失败：${extractErrorMessage(err)}` };
  }
}

export function formatImportReportSummary(
  report: BundleImportReport,
  mode: BundleImportMode,
): string {
  const parts: string[] = [];
  if (report.devicesAdded > 0) parts.push(`新增设备 ${report.devicesAdded} 台`);
  if (report.devicesUpdated > 0) parts.push(`更新设备 ${report.devicesUpdated} 台`);
  if (report.bookmarksImported > 0) parts.push(`书签 ${report.bookmarksImported} 项`);
  if ((report.webShortcutsImported ?? 0) > 0) {
    parts.push(`网页收藏 ${report.webShortcutsImported} 项`);
  }
  if ((report.boardPresetsImported ?? 0) > 0) {
    parts.push(`板卡预置 ${report.boardPresetsImported} 项`);
  }
  if (report.snippetsImported > 0) parts.push(`终端命令 ${report.snippetsImported} 条`);
  if (report.highlightRulesImported > 0) parts.push(`高亮规则 ${report.highlightRulesImported} 条`);
  const mqttTotal = report.mqttBrokersImported + report.mqttSubscriptionsImported;
  if (mqttTotal > 0) parts.push(`MQTT ${mqttTotal} 项`);
  if (parts.length === 0) {
    return mode === "merge"
      ? "所选模块均已存在，未新增重复配置"
      : "已完成导入，所选模块已同步";
  }
  return parts.join(" · ");
}

interface TeamBundleSectionProps {
  localCounts: Partial<Record<BundleSectionKey, number>>;
  reloadInventory: () => Promise<void>;
  toast: (title: string, detail?: string, tone?: "info" | "ok" | "warn") => void;
}

export function TeamBundleSection({
  localCounts,
  reloadInventory,
  toast,
}: TeamBundleSectionProps) {
  const [exportSections, setExportSections] = useState<BundleSections>({ ...ALL_SECTIONS_ON });
  const [bundleJson, setBundleJson] = useState("");
  const [importSections, setImportSections] = useState<BundleSections>({ ...ALL_SECTIONS_ON });
  const [importMode, setImportMode] = useState<BundleImportMode>("merge");
  const [importing, setImporting] = useState(false);

  const parsedResult = useMemo(() => inspectBundleJson(bundleJson), [bundleJson]);
  const preview = parsedResult.ok ? parsedResult.preview : null;

  // Whenever valid JSON is loaded/pasted, default-select ONLY modules actually present in it
  useEffect(() => {
    if (!preview) return;
    setImportSections({
      devices: preview.available.devices && preview.counts.devices > 0,
      boardPresets: preview.available.boardPresets && preview.counts.boardPresets > 0,
      bookmarks: preview.available.bookmarks && preview.counts.bookmarks > 0,
      webShortcuts: preview.available.webShortcuts && preview.counts.webShortcuts > 0,
      snippets: preview.available.snippets && preview.counts.snippets > 0,
      highlightRules: preview.available.highlightRules && preview.counts.highlightRules > 0,
      mqtt: preview.available.mqtt && preview.counts.mqtt > 0,
    });
  }, [bundleJson]);

  const anyExportSelected = Object.values(exportSections).some(Boolean);
  const anyImportSelected = Object.values(importSections).some(Boolean);

  const toggleExport = (key: BundleSectionKey) =>
    setExportSections((prev) => ({ ...prev, [key]: !prev[key] }));

  const toggleImport = (key: BundleSectionKey) =>
    setImportSections((prev) => ({ ...prev, [key]: !prev[key] }));

  const handleExportCopy = async () => {
    if (!isTauriRuntime() || !anyExportSelected) return;
    try {
      const bundle = await api.exportTeamBundle(exportSections);
      const text = JSON.stringify(bundle, null, 2);
      setBundleJson(text);
      await writeClipboardText(text);
      toast("已导出所选模块并复制", "不含任何密码，可直接分享或选择性导入", "ok");
    } catch (err) {
      toast("导出失败", extractErrorMessage(err), "warn");
    }
  };

  const handleExportFile = async () => {
    if (!isTauriRuntime() || !anyExportSelected) return;
    try {
      const bundle = await api.exportTeamBundle(exportSections);
      const text = JSON.stringify(bundle, null, 2);
      setBundleJson(text);
      const dest = await saveDialog({
        title: "导出配置文件",
        defaultPath: `edge-tools-config-${new Date().toISOString().slice(0, 10)}.json`,
        filters: [{ name: "JSON 配置", extensions: ["json"] }],
      });
      if (!dest) return;
      await api.saveText({ kind: "local" }, dest, text);
      toast("已导出配置文件", dest, "ok");
    } catch (err) {
      toast("导出文件失败", extractErrorMessage(err), "warn");
    }
  };

  const handleLoadImportFile = async () => {
    if (!isTauriRuntime()) return;
    try {
      const picked = await openDialog({
        title: "选择要导入的配置文件",
        multiple: false,
        filters: [{ name: "JSON 配置", extensions: ["json"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const file = await api.readText({ kind: "local" }, picked);
      setBundleJson(file.content);
      const check = inspectBundleJson(file.content);
      if (check.ok) {
        toast("已载入配置预览", "请勾选要导入的模块及合并/覆盖方式后点击确认导入", "info");
      } else {
        toast("配置文件格式异常", check.error, "warn");
      }
    } catch (err) {
      toast("读取配置文件失败", extractErrorMessage(err), "warn");
    }
  };

  const handleConfirmImport = async () => {
    if (!isTauriRuntime() || !preview || !anyImportSelected || importing) return;
    setImporting(true);
    try {
      const report = await api.importTeamBundle(preview.bundle, {
        sections: importSections,
        mode: importMode,
      });
      await reloadInventory();
      toast("导入完成", formatImportReportSummary(report, importMode), "ok");
    } catch (err) {
      toast("导入失败", extractErrorMessage(err), "warn");
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="set-sec">
      <div className="set-sec-h">按模块导出与选择性导入（自动脱敏，绝不导出密码）</div>

      {/* Card 1: Selective Export */}
      <div className="tb-card">
        <div className="tb-card-head">
          <div className="tb-card-title">
            <b>导出配置</b>
            <small>勾选要包含的模块，未勾选模块不会被写入导出文件</small>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="link-btn"
              onClick={() => setExportSections({ ...ALL_SECTIONS_ON })}
            >
              全选
            </button>
            <button
              type="button"
              className="link-btn"
              onClick={() =>
                setExportSections({
                  devices: true,
                  boardPresets: false,
                  bookmarks: false,
                  webShortcuts: false,
                  snippets: false,
                  highlightRules: false,
                  mqtt: false,
                })
              }
            >
              仅设备
            </button>
          </div>
        </div>

        <div className="tb-chips">
          {BUNDLE_SECTION_META.map((sec) => {
            const on = exportSections[sec.key];
            return (
              <button
                key={sec.key}
                type="button"
                className={`tb-chip ${on ? "is-on" : ""}`}
                onClick={() => toggleExport(sec.key)}
              >
                {on && <Check className="ic xs" strokeWidth={2.6} />}
                <span>{sec.label}</span>
                {typeof localCounts[sec.key] === "number" && (
                  <span className="tb-chip-cnt">{localCounts[sec.key]}</span>
                )}
              </button>
            );
          })}
        </div>

        <div className="tb-actions">
          <button
            type="button"
            className="btn sm"
            disabled={!anyExportSelected}
            onClick={() => void handleExportFile()}
          >
            <Download className="ic xs" /> 导出为文件
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={!anyExportSelected}
            onClick={() => void handleExportCopy()}
          >
            <Copy className="ic xs" /> 导出并复制 JSON
          </button>
        </div>
      </div>

      {/* Card 2: Selective Import with Merge vs Overwrite */}
      <div className="tb-card">
        <div className="tb-card-head">
          <div className="tb-card-title">
            <b>导入配置</b>
            <small>先载入文件或粘贴 JSON，再自由勾选要导入/覆盖的模块</small>
          </div>
          <button
            type="button"
            className="btn sm"
            onClick={() => void handleLoadImportFile()}
          >
            <Upload className="ic xs" /> 选择 JSON 文件…
          </button>
        </div>

        <textarea
          className="json"
          rows={7}
          style={{
            width: "100%",
            border: "1px solid var(--line-strong)",
            fontFamily: "var(--font-mono)",
          }}
          placeholder="点击右上角「选择 JSON 文件…」载入配置，或直接在此粘贴配置 JSON 文本…"
          value={bundleJson}
          onChange={(e) => setBundleJson(e.target.value)}
        />

        {!parsedResult.ok && parsedResult.error && (
          <div className="tb-parse-err">{parsedResult.error}</div>
        )}

        {preview && (
          <>
            <div className="tb-chips">
              {BUNDLE_SECTION_META.map((sec) => {
                const count = preview.counts[sec.key];
                const hasData = count > 0 || (sec.key === "devices" && preview.bundle.groups.length > 0);
                const on = hasData && importSections[sec.key];
                return (
                  <button
                    key={sec.key}
                    type="button"
                    className={`tb-chip ${on ? "is-on" : ""}`}
                    disabled={!hasData}
                    title={hasData ? `导入「${sec.label}」模块` : "该配置中不含此模块数据"}
                    onClick={() => toggleImport(sec.key)}
                  >
                    {on && <Check className="ic xs" strokeWidth={2.6} />}
                    <span>{sec.label}</span>
                    <span className="tb-chip-cnt">{count}</span>
                  </button>
                );
              })}
            </div>

            <div className="tb-mode-row">
              <div className="tb-mode-seg" role="radiogroup" aria-label="导入冲突处理方式">
                <button
                  type="button"
                  className={`tb-mode-btn ${importMode === "merge" ? "is-on" : ""}`}
                  onClick={() => setImportMode("merge")}
                >
                  增量合并
                </button>
                <button
                  type="button"
                  className={`tb-mode-btn is-warn ${importMode === "overwrite" ? "is-on" : ""}`}
                  onClick={() => setImportMode("overwrite")}
                >
                  覆盖已选模块
                </button>
              </div>
              <span className={`tb-mode-hint ${importMode === "overwrite" ? "is-warn" : ""}`}>
                {importMode === "merge"
                  ? "仅新增缺失项，保留本机已有配置不覆盖"
                  : "仅更新/替换上方已勾选模块（未勾选模块保持不变，本机已存密码不受影响）"}
              </span>
            </div>

            <div className="tb-actions">
              <button
                type="button"
                className="btn sm primary"
                disabled={!anyImportSelected || importing}
                onClick={() => void handleConfirmImport()}
              >
                <Upload className="ic xs" />{" "}
                {importing
                  ? "导入中…"
                  : importMode === "overwrite"
                    ? "确认覆盖导入已选模块"
                    : "确认合并导入已选模块"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
