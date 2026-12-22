import { useEffect, useMemo, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Check, Copy, Download, Eye, EyeOff, Lock, ShieldCheck, Upload } from "lucide-react";
import { writeClipboardText } from "../../core/clipboard";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import type {
  BundleImportMode,
  BundleImportReport,
  BundleSecretCounts,
  BundleSections,
  EncryptedSecretsEnvelope,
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

export const MIN_BUNDLE_PASSPHRASE_LENGTH = 4;

export interface ParsedBundlePreview {
  bundle: TeamInventoryBundle;
  counts: Record<BundleSectionKey, number>;
  available: BundleSections;
  hasEncryptedSecrets: boolean;
  secretCounts: BundleSecretCounts | null;
}

function parseEncryptedSecretsEnvelope(raw: unknown): EncryptedSecretsEnvelope | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Partial<EncryptedSecretsEnvelope>;
  if (
    typeof obj.version !== "number" ||
    typeof obj.kdf !== "string" ||
    typeof obj.iterations !== "number" ||
    typeof obj.salt !== "string" ||
    typeof obj.cipher !== "string" ||
    typeof obj.ciphertext !== "string" ||
    obj.ciphertext.trim().length === 0
  ) {
    return undefined;
  }
  const c = obj.counts;
  const counts: BundleSecretCounts | undefined =
    c && typeof c === "object"
      ? {
          devices: typeof c.devices === "number" ? c.devices : 0,
          routes: typeof c.routes === "number" ? c.routes : 0,
          mqttBrokers: typeof c.mqttBrokers === "number" ? c.mqttBrokers : 0,
          boardPresets: typeof c.boardPresets === "number" ? c.boardPresets : 0,
        }
      : undefined;
  return {
    version: obj.version,
    kdf: obj.kdf,
    iterations: obj.iterations,
    salt: obj.salt,
    cipher: obj.cipher,
    ciphertext: obj.ciphertext,
    counts,
  };
}

export function formatSecretCountsSummary(counts: BundleSecretCounts | null | undefined): string {
  if (!counts) return "加密凭据";
  const parts: string[] = [];
  if (counts.devices > 0) parts.push(`设备 ${counts.devices}`);
  if (counts.routes > 0) parts.push(`线路 ${counts.routes}`);
  if (counts.mqttBrokers > 0) parts.push(`MQTT ${counts.mqttBrokers}`);
  if (counts.boardPresets > 0) parts.push(`板卡预置 ${counts.boardPresets}`);
  return parts.length > 0 ? parts.join(" · ") : "加密凭据";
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
    const encryptedSecrets = parseEncryptedSecretsEnvelope(parsed.encryptedSecrets);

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
      encryptedSecrets,
    };

    return {
      ok: true,
      preview: {
        bundle,
        counts,
        available,
        hasEncryptedSecrets: Boolean(encryptedSecrets),
        secretCounts: encryptedSecrets?.counts ?? null,
      },
    };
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
  if ((report.secretsImported ?? 0) > 0) {
    parts.push(`已还原凭据 ${report.secretsImported} 项`);
  } else if (report.secretsSkipped) {
    parts.push("已跳过加密凭据");
  }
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
  const [includeExportSecrets, setIncludeExportSecrets] = useState(false);
  const [exportPassphrase, setExportPassphrase] = useState("");
  const [exportPassphraseConfirm, setExportPassphraseConfirm] = useState("");
  const [showExportPass, setShowExportPass] = useState(false);

  const [bundleJson, setBundleJson] = useState("");
  const [importSections, setImportSections] = useState<BundleSections>({ ...ALL_SECTIONS_ON });
  const [importMode, setImportMode] = useState<BundleImportMode>("merge");
  const [importPassphrase, setImportPassphrase] = useState("");
  const [skipImportSecrets, setSkipImportSecrets] = useState(false);
  const [showImportPass, setShowImportPass] = useState(false);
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
    setSkipImportSecrets(false);
    setImportPassphrase("");
  }, [bundleJson]);

  const anyExportSelected = Object.values(exportSections).some(Boolean);
  const anyImportSelected = Object.values(importSections).some(Boolean);

  const exportPassTrimmed = exportPassphrase.trim();
  const exportPassError = useMemo(() => {
    if (!includeExportSecrets) return null;
    if (exportPassTrimmed.length === 0) return "请设置一个用于保护凭据的备份口令";
    if (exportPassTrimmed.length < MIN_BUNDLE_PASSPHRASE_LENGTH) {
      return `备份口令至少需要 ${MIN_BUNDLE_PASSPHRASE_LENGTH} 个字符`;
    }
    if (exportPassphraseConfirm.trim() !== exportPassTrimmed) {
      return "两次输入的备份口令不一致";
    }
    return null;
  }, [includeExportSecrets, exportPassTrimmed, exportPassphraseConfirm]);

  const canExport = anyExportSelected && (!includeExportSecrets || exportPassError === null);
  const needsImportPassphrase = Boolean(preview?.hasEncryptedSecrets && !skipImportSecrets);
  const canImport =
    Boolean(preview) &&
    anyImportSelected &&
    !importing &&
    (!needsImportPassphrase || importPassphrase.trim().length > 0);

  const toggleExport = (key: BundleSectionKey) =>
    setExportSections((prev) => ({ ...prev, [key]: !prev[key] }));

  const toggleImport = (key: BundleSectionKey) =>
    setImportSections((prev) => ({ ...prev, [key]: !prev[key] }));

  const buildExportSummaryDetail = (bundle: TeamInventoryBundle): string => {
    if (bundle.encryptedSecrets) {
      return `已口令加密打包凭据（${formatSecretCountsSummary(bundle.encryptedSecrets.counts)}），文件中无明文密码`;
    }
    if (includeExportSecrets) {
      return "所选模块当前暂无已保存密码，已导出常规脱敏清单";
    }
    return "不含任何密码，可直接分享或选择性导入";
  };

  const handleExportCopy = async () => {
    if (!isTauriRuntime() || !canExport) return;
    try {
      const bundle = await api.exportTeamBundle(
        exportSections,
        includeExportSecrets ? exportPassTrimmed : undefined,
      );
      const text = JSON.stringify(bundle, null, 2);
      setBundleJson(text);
      await writeClipboardText(text);
      toast("已导出所选模块并复制", buildExportSummaryDetail(bundle), "ok");
    } catch (err) {
      toast("导出失败", extractErrorMessage(err), "warn");
    }
  };

  const handleExportFile = async () => {
    if (!isTauriRuntime() || !canExport) return;
    try {
      const bundle = await api.exportTeamBundle(
        exportSections,
        includeExportSecrets ? exportPassTrimmed : undefined,
      );
      const text = JSON.stringify(bundle, null, 2);
      setBundleJson(text);
      const suffix = bundle.encryptedSecrets ? "-encrypted" : "";
      const dest = await saveDialog({
        title: "导出配置文件",
        defaultPath: `edge-tools-config-${new Date().toISOString().slice(0, 10)}${suffix}.json`,
        filters: [{ name: "JSON 配置", extensions: ["json"] }],
      });
      if (!dest) return;
      await api.saveText({ kind: "local" }, dest, text);
      toast("已导出配置文件", `${buildExportSummaryDetail(bundle)} · ${dest}`, "ok");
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
        toast(
          "已载入配置预览",
          check.preview.hasEncryptedSecrets
            ? "检测到加密凭据，请输入备份口令以同步密码，或勾选跳过凭据"
            : "请勾选要导入的模块及合并/覆盖方式后点击确认导入",
          "info",
        );
      } else {
        toast("配置文件格式异常", check.error, "warn");
      }
    } catch (err) {
      toast("读取配置文件失败", extractErrorMessage(err), "warn");
    }
  };

  const handleConfirmImport = async () => {
    if (!isTauriRuntime() || !preview || !canImport) return;
    setImporting(true);
    try {
      const report = await api.importTeamBundle(preview.bundle, {
        sections: importSections,
        mode: importMode,
        passphrase:
          preview.hasEncryptedSecrets && !skipImportSecrets
            ? importPassphrase.trim()
            : undefined,
      });
      await reloadInventory();
      if (preview.hasEncryptedSecrets && !skipImportSecrets) {
        setImportPassphrase("");
      }
      toast("导入完成", formatImportReportSummary(report, importMode), "ok");
    } catch (err) {
      toast("导入失败", extractErrorMessage(err), "warn");
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="set-sec">
      <div className="set-sec-h">按模块导出与选择性导入（支持可选口令加密备份凭据）</div>

      {/* Card 1: Selective Export */}
      <div className="tb-card">
        <div className="tb-card-head">
          <div className="tb-card-title">
            <b>导出配置</b>
            <small>默认脱敏不导出密码；个人跨设备同步可勾选下方口令加密打包凭据</small>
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

        {/* Optional passphrase-encrypted credentials toggle */}
        <div className={`tb-secret-box ${includeExportSecrets ? "is-on" : ""}`}>
          <div className="tb-secret-head">
            <button
              type="button"
              className={`tb-secret-toggle ${includeExportSecrets ? "is-on" : ""}`}
              onClick={() => {
                setIncludeExportSecrets((prev) => {
                  const next = !prev;
                  if (!next) {
                    setExportPassphrase("");
                    setExportPassphraseConfirm("");
                  }
                  return next;
                });
              }}
            >
              <span className={`tb-secret-check ${includeExportSecrets ? "is-on" : ""}`}>
                {includeExportSecrets && <Check className="ic xs" strokeWidth={2.6} />}
              </span>
              <Lock className="ic xs" />
              <span>包含加密凭据（SSH / MQTT / 板卡密码）</span>
            </button>
            <span className="tb-secret-hint">
              {includeExportSecrets
                ? "PBKDF2-SHA256 + 认证加密，导出文件不含明文"
                : "团队分享请保持关闭（自动脱敏）"}
            </span>
          </div>

          {includeExportSecrets && (
            <div className="tb-pass-grid">
              <div className="tb-pass-field">
                <input
                  type={showExportPass ? "text" : "password"}
                  placeholder={`设置备份口令（至少 ${MIN_BUNDLE_PASSPHRASE_LENGTH} 位）`}
                  autoComplete="new-password"
                  value={exportPassphrase}
                  onChange={(e) => setExportPassphrase(e.target.value)}
                />
                <button
                  type="button"
                  className="tb-pass-eye"
                  title={showExportPass ? "隐藏口令" : "显示口令"}
                  onClick={() => setShowExportPass((v) => !v)}
                >
                  {showExportPass ? <EyeOff className="ic xs" /> : <Eye className="ic xs" />}
                </button>
              </div>
              <div className="tb-pass-field">
                <input
                  type={showExportPass ? "text" : "password"}
                  placeholder="再次确认备份口令"
                  autoComplete="new-password"
                  value={exportPassphraseConfirm}
                  onChange={(e) => setExportPassphraseConfirm(e.target.value)}
                />
              </div>
              {exportPassError && (
                <div className="tb-pass-note is-warn">{exportPassError}</div>
              )}
            </div>
          )}
        </div>

        <div className="tb-actions">
          <button
            type="button"
            className="btn sm"
            disabled={!canExport}
            onClick={() => void handleExportFile()}
          >
            <Download className="ic xs" />{" "}
            {includeExportSecrets ? "导出加密配置文件" : "导出为文件"}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={!canExport}
            onClick={() => void handleExportCopy()}
          >
            <Copy className="ic xs" />{" "}
            {includeExportSecrets ? "导出加密 JSON 并复制" : "导出并复制 JSON"}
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
                const hasData =
                  count > 0 || (sec.key === "devices" && preview.bundle.groups.length > 0);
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

            {preview.hasEncryptedSecrets && (
              <div className={`tb-secret-box ${!skipImportSecrets ? "is-on" : ""}`}>
                <div className="tb-secret-head">
                  <div className="tb-secret-badge">
                    <ShieldCheck className="ic xs" />
                    <span>检测到加密凭据</span>
                    <span className="tb-chip-cnt">
                      {formatSecretCountsSummary(preview.secretCounts)}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setSkipImportSecrets((v) => !v)}
                  >
                    {skipImportSecrets ? "改为输入口令还原凭据" : "跳过凭据，仅导入清单"}
                  </button>
                </div>

                {!skipImportSecrets ? (
                  <div className="tb-pass-single">
                    <div className="tb-pass-field">
                      <input
                        type={showImportPass ? "text" : "password"}
                        placeholder="输入导出时设置的备份口令以自动还原全部密码…"
                        autoComplete="current-password"
                        value={importPassphrase}
                        onChange={(e) => setImportPassphrase(e.target.value)}
                      />
                      <button
                        type="button"
                        className="tb-pass-eye"
                        title={showImportPass ? "隐藏口令" : "显示口令"}
                        onClick={() => setShowImportPass((v) => !v)}
                      >
                        {showImportPass ? (
                          <EyeOff className="ic xs" />
                        ) : (
                          <Eye className="ic xs" />
                        )}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="tb-pass-note">
                    已选择跳过加密凭据，本次仅导入设备与配置清单（密码可在之后重新导入补齐）
                  </div>
                )}
              </div>
            )}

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
                  ? needsImportPassphrase
                    ? "新增缺失项并补齐尚未保存的密码（保留本机已有配置与密码）"
                    : "仅新增缺失项，保留本机已有配置不覆盖"
                  : needsImportPassphrase
                    ? "更新已选模块并用备份凭据覆盖对应密码（未勾选模块不变）"
                    : "仅更新/替换上方已勾选模块（未勾选模块保持不变，本机已存密码不受影响）"}
              </span>
            </div>

            <div className="tb-actions">
              <button
                type="button"
                className="btn sm primary"
                disabled={!canImport}
                onClick={() => void handleConfirmImport()}
              >
                <Upload className="ic xs" />{" "}
                {importing
                  ? "导入中…"
                  : importMode === "overwrite"
                    ? needsImportPassphrase
                      ? "确认覆盖导入（含凭据）"
                      : "确认覆盖导入已选模块"
                    : needsImportPassphrase
                      ? "确认合并导入（含凭据）"
                      : "确认合并导入已选模块"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
