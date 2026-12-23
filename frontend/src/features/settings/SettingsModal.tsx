import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeftRight,
  Bookmark,
  Copy,
  Cpu,
  Database,
  FolderOpen,
  Highlighter,
  Info,
  Palette,
  Pencil,
  Plus,
  RotateCcw,
  ShieldAlert,
  Sliders,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { ModalDialog } from "../../core/ModalDialog";
import { writeClipboardText } from "../../core/clipboard";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import {
  getAvailableMonoFontPresets,
  getTermThemes,
  getUiThemes,
  LOG_FONT_WEIGHT_PRESETS,
  normalizeMonoFontId,
} from "../../core/themes";
import type { HighlightTone } from "../../core/types";
import { DOCK_DENSITY_PRESETS } from "../chrome/dockTelemetry";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { AboutUpdateSection } from "./AboutUpdateSection";
import { BoardPresetsSection } from "./BoardPresetsSection";
import { TeamBundleSection } from "./TeamBundleSection";
import {
  TerminalCommandEditor,
  type SnippetEditorDraft,
} from "../terminal/TerminalCommandEditor";

const TONES: Array<{ id: HighlightTone; label: string }> = [
  { id: "err", label: "珊瑚红" },
  { id: "warn", label: "琥珀橙" },
  { id: "amber", label: "暖黄" },
  { id: "ok", label: "翠绿" },
  { id: "teal", label: "青绿" },
  { id: "cyan", label: "天青" },
  { id: "info", label: "钴蓝" },
  { id: "indigo", label: "靛青" },
  { id: "purple", label: "紫罗兰" },
  { id: "pink", label: "玫红" },
];

const TERMINAL_IDLE_PRESETS: Array<{ secs: number; label: string }> = [
  { secs: 1800, label: "30 分钟" },
  { secs: 3600, label: "1 小时" },
  { secs: 7200, label: "2 小时" },
  { secs: 14400, label: "4 小时" },
  { secs: 0, label: "不断开" },
];

export function SettingsModal() {
  const open = useWorkbenchStore((s) => s.settingsOpen);
  const tab = useWorkbenchStore((s) => s.settingsTab);
  const setOpen = useWorkbenchStore((s) => s.setSettingsOpen);

  const prefs = useWorkbenchStore((s) => s.prefs);
  const appVersion = useWorkbenchStore((s) => s.appVersion);
  const gitCommit = useWorkbenchStore((s) => s.gitCommit);
  const updateHasNew = useWorkbenchStore(
    (s) => Boolean(s.updateState.result?.hasUpdate) || s.updateState.readyToRestart,
  );
  const platform = useWorkbenchStore((s) => s.platform);
  const dataDir = useWorkbenchStore((s) => s.dataDir);
  const logDir = useWorkbenchStore((s) => s.logDir);
  const renderMode = useWorkbenchStore((s) => s.renderMode);
  const showLineNumbers = useWorkbenchStore((s) => s.showLineNumbers);
  const setShowLineNumbers = useWorkbenchStore((s) => s.setShowLineNumbers);
  const monoFont = useWorkbenchStore((s) => s.monoFont);
  const setMonoFont = useWorkbenchStore((s) => s.setMonoFont);
  const logFontWeight = useWorkbenchStore((s) => s.logFontWeight);
  const setLogFontWeight = useWorkbenchStore((s) => s.setLogFontWeight);
  const dockDensity = useWorkbenchStore((s) => s.dockDensity);
  const setDockDensity = useWorkbenchStore((s) => s.setDockDensity);
  const poolStats = useWorkbenchStore((s) => s.poolStats);
  const devices = useWorkbenchStore((s) => s.devices);
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const groups = useWorkbenchStore((s) => s.groups);
  const bookmarks = useWorkbenchStore((s) => s.bookmarks);
  const webShortcuts = useWorkbenchStore((s) => s.webShortcuts);
  const snippets = useWorkbenchStore((s) => s.snippets);
  const highlightRules = useWorkbenchStore((s) => s.highlightRules);
  const boardPresetsCount = useWorkbenchStore((s) => s.boardPresets.length);

  const updatePrefs = useWorkbenchStore((s) => s.updatePrefs);
  const upsertBookmark = useWorkbenchStore((s) => s.upsertBookmark);
  const deleteBookmark = useWorkbenchStore((s) => s.deleteBookmark);
  const upsertSnippet = useWorkbenchStore((s) => s.upsertSnippet);
  const deleteSnippet = useWorkbenchStore((s) => s.deleteSnippet);
  const upsertHighlightRule = useWorkbenchStore((s) => s.upsertHighlightRule);
  const deleteHighlightRule = useWorkbenchStore((s) => s.deleteHighlightRule);
  const resetDefaultHighlightRules = useWorkbenchStore((s) => s.resetDefaultHighlightRules);
  const reloadInventory = useWorkbenchStore((s) => s.reloadInventory);
  const toast = useWorkbenchStore((s) => s.toast);

  // Local form states
  const [bmScope, setBmScope] = useState<"remote" | "local">("remote");
  const [bmLabel, setBmLabel] = useState("");
  const [bmPath, setBmPath] = useState("");

  const [snLabel, setSnLabel] = useState("");
  const [snCmd, setSnCmd] = useState("");
  const [editingSnippet, setEditingSnippet] = useState<SnippetEditorDraft | null>(null);
  const [savingSnippet, setSavingSnippet] = useState(false);

  useEffect(() => {
    if (!open || tab !== "snippets") {
      setEditingSnippet(null);
    }
  }, [open, tab]);

  const activeDevice = devices.find((d) => d.id === activeDeviceId) ?? null;
  const editingTargetDevice =
    editingSnippet?.scopeType === "device" && editingSnippet.scopeId
      ? devices.find((d) => d.id === editingSnippet.scopeId) ?? activeDevice
      : activeDevice;
  const editingTargetGroup =
    editingSnippet?.scopeType === "group" && editingSnippet.scopeId
      ? groups.find((g) => g.id === editingSnippet.scopeId) ?? null
      : editingTargetDevice
        ? groups.find((g) => g.id === editingTargetDevice.groupId) ?? null
        : null;

  const handleSaveEditingSnippet = async () => {
    if (!editingSnippet || savingSnippet) return;
    if (!editingSnippet.label.trim() || !editingSnippet.command.trim()) return;
    setSavingSnippet(true);
    try {
      const scopeId =
        editingSnippet.scopeType === "device"
          ? editingSnippet.scopeId || editingTargetDevice?.id || null
          : editingSnippet.scopeType === "group"
            ? editingSnippet.scopeId || editingTargetGroup?.id || null
            : null;
      await upsertSnippet({
        id: editingSnippet.id ?? undefined,
        label: editingSnippet.label.trim(),
        command: editingSnippet.command.trim(),
        description: editingSnippet.description,
        category: editingSnippet.category,
        scopeType: scopeId ? editingSnippet.scopeType : "global",
        scopeId,
        execMode: editingSnippet.execMode,
        cwd: editingSnippet.cwd.trim(),
        skipDeviceInit: editingSnippet.skipDeviceInit,
        confirmBeforeRun: editingSnippet.confirmBeforeRun,
      });
      setEditingSnippet(null);
    } finally {
      setSavingSnippet(false);
    }
  };

  const [hlKeyword, setHlKeyword] = useState("");
  const [hlTone, setHlTone] = useState<HighlightTone>("info");
  const [hlCaseSensitive, setHlCaseSensitive] = useState(false);
  const [hlWholeWord, setHlWholeWord] = useState(false);
  const [hlIsRegex, setHlIsRegex] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [editingRuleKw, setEditingRuleKw] = useState("");
  const [hoveredRuleTip, setHoveredRuleTip] = useState<{
    id: string;
    keyword: string;
    tone: HighlightTone;
    left: number;
    maxWidth: number;
    top?: number;
    bottom?: number;
  } | null>(null);

  useEffect(() => {
    if (!open || tab !== "highlights") {
      setHoveredRuleTip(null);
    }
  }, [open, tab]);

  useEffect(() => {
    if (!hoveredRuleTip) return;
    const clear = () => setHoveredRuleTip(null);
    window.addEventListener("scroll", clear, true);
    window.addEventListener("resize", clear);
    return () => {
      window.removeEventListener("scroll", clear, true);
      window.removeEventListener("resize", clear);
    };
  }, [hoveredRuleTip]);

  const uiThemes = getUiThemes();
  const termThemes = getTermThemes();

  const navItems: Array<{
    id: string;
    label: string;
    icon: JSX.Element;
    count?: number;
    badgeDot?: boolean;
  }> = [
    { id: "appearance", label: "外观与主题", icon: <Palette className="ic xs" /> },
    { id: "bookmarks", label: "目录书签", icon: <Bookmark className="ic xs" />, count: bookmarks.length },
    { id: "snippets", label: "常用命令", icon: <Terminal className="ic xs" />, count: snippets.length },
    { id: "highlights", label: "关键字高亮", icon: <Highlighter className="ic xs" />, count: highlightRules.length },
    { id: "boardPresets", label: "板卡预置", icon: <Cpu className="ic xs" />, count: boardPresetsCount },
    { id: "connection", label: "日志与连接", icon: <Sliders className="ic xs" /> },
    { id: "team", label: "导入与导出", icon: <ArrowLeftRight className="ic xs" /> },
    { id: "about", label: "关于与更新", icon: <Info className="ic xs" />, badgeDot: updateHasNew },
  ];

  const handleImportLegacyDb = async () => {
    if (!isTauriRuntime()) return;
    try {
      const picked = await openDialog({
        title: "选择旧版 edge_tools.db 数据库文件",
        defaultPath: dataDir || undefined,
        multiple: false,
        filters: [{ name: "SQLite 数据库", extensions: ["db", "sqlite"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const report = await api.importLegacyDbFile(picked);
      await reloadInventory();
      toast("旧版数据迁移完成", report.message, "ok");
    } catch (err) {
      toast("旧版迁移失败", extractErrorMessage(err), "warn");
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={() => setOpen(false)}
      className="settings"
      ariaLabel="设置"
    >
        <div className="modal-h">
          <h3>设置</h3>
          <button className="icon-btn sm" onClick={() => setOpen(false)}>
            <X className="ic sm" />
          </button>
        </div>

        <div className="set-shell">
          <nav className="set-nav">
            {navItems.map((item) => (
              <button
                key={item.id}
                className={`set-tab ${tab === item.id ? "is-on" : ""}`}
                onClick={() => setOpen(true, item.id)}
              >
                {item.icon}
                <span>{item.label}</span>
                {item.badgeDot && <i className="set-tab-dot" aria-hidden="true" />}
                {item.count !== undefined && item.count > 0 && <em>{item.count}</em>}
              </button>
            ))}
            <button
              type="button"
              className="set-nav-ver"
              onClick={() => setOpen(true, "about")}
              title="查看版本与检查更新"
            >
              <span>v{appVersion}</span>
              {gitCommit && gitCommit !== "dev" && <code>{gitCommit}</code>}
            </button>
          </nav>

          <div key={tab} className="set-pane is-tab-enter">
            {tab === "appearance" && (
              <>
                <div className="set-sec">
                  <div className="set-sec-h">界面主题（可扩展注册表）</div>
                  <div className="theme-grid">
                    {uiThemes.map((t) => (
                      <button
                        key={t.id}
                        className={`theme-card ${prefs.uiTheme === t.id ? "is-on" : ""}`}
                        onClick={() => void updatePrefs({ uiTheme: t.id })}
                      >
                        <div className="theme-swatches">
                          {t.swatch.map((hex, i) => (
                            <i key={i} style={{ background: hex }} />
                          ))}
                        </div>
                        <b>{t.name}</b>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="set-sec">
                  <div className="set-sec-h">终端独立配色</div>
                  <div className="theme-grid">
                    {termThemes.map((t) => (
                      <button
                        key={t.id}
                        className={`theme-card ${prefs.termTheme === t.id ? "is-on" : ""}`}
                        onClick={() => void updatePrefs({ termTheme: t.id })}
                      >
                        <div className="theme-swatches">
                          {t.swatch.map((hex, i) => (
                            <i key={i} style={{ background: hex }} />
                          ))}
                        </div>
                        <b>{t.name}</b>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="set-sec">
                  <div className="set-sec-h">等宽字体（日志 / 编辑器 / 终端全局统一）</div>
                  <div className="font-grid">
                    {getAvailableMonoFontPresets().map((fp) => (
                      <button
                        key={fp.id}
                        type="button"
                        className={`theme-card ${normalizeMonoFontId(monoFont) === fp.id ? "is-on" : ""}`}
                        onClick={() => setMonoFont(fp.id)}
                      >
                        <div className="font-card-head">
                          <b style={{ fontFamily: fp.family }}>{fp.name}</b>
                          <span className="font-card-sample" style={{ fontFamily: fp.family }}>
                            01:23
                          </span>
                        </div>
                        <small className="font-card-desc">{fp.desc}</small>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="set-sec">
                  <div className="set-sec-h">排版与默认布局</div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>顶部设备胶囊尺度</b>
                      <small>联动调整胶囊基宽、设备名 / IP 字号与顶栏高度，兼顾长命名可读与防错位</small>
                    </div>
                    <div className="seg">
                      {DOCK_DENSITY_PRESETS.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          className={dockDensity === preset.id ? "is-on" : ""}
                          onClick={() => setDockDensity(preset.id)}
                          title={preset.desc}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>日志与终端字号</b>
                      <small>影响日志阅读区和终端字体大小</small>
                    </div>
                    <div className="stepper">
                      <button
                        className="mini"
                        onClick={() =>
                          void updatePrefs({ fontSize: Math.max(10, prefs.fontSize - 1) })
                        }
                      >
                        -
                      </button>
                      <b>{prefs.fontSize}px</b>
                      <button
                        className="mini"
                        onClick={() =>
                          void updatePrefs({ fontSize: Math.min(20, prefs.fontSize + 1) })
                        }
                      >
                        +
                      </button>
                    </div>
                  </div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>日志字重</b>
                      <small>调整日志区等宽文字粗细，也可在日志工具栏 Aa 菜单即时切换</small>
                    </div>
                    <div className="seg">
                      {LOG_FONT_WEIGHT_PRESETS.map((preset) => (
                        <button
                          key={preset.value}
                          type="button"
                          className={logFontWeight === preset.value ? "is-on" : ""}
                          onClick={() => setLogFontWeight(preset.value)}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>显示日志行号</b>
                      <small>关闭后隐藏左侧行号列，分屏对比时视野更宽敞</small>
                    </div>
                    <button
                      className={`switch ${showLineNumbers ? "is-on" : ""}`}
                      onClick={() => setShowLineNumbers(!showLineNumbers)}
                    >
                      <i />
                    </button>
                  </div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>默认自动换行</b>
                      <small>长日志按词边界自然折行，也可在日志工具栏随时切换</small>
                    </div>
                    <button
                      className={`switch ${prefs.defaultWrap ? "is-on" : ""}`}
                      onClick={() => void updatePrefs({ defaultWrap: !prefs.defaultWrap })}
                    >
                      <i />
                    </button>
                  </div>
                </div>
              </>
            )}

            {tab === "bookmarks" && (
              <div className="set-sec">
                <div className="set-sec-h">全局目录书签（所有设备与双窗格文件工作台共用）</div>
                <div className="seg" style={{ alignSelf: "flex-start" }}>
                  <button
                    className={bmScope === "remote" ? "is-on" : ""}
                    onClick={() => setBmScope("remote")}
                  >
                    设备远端书签
                  </button>
                  <button
                    className={bmScope === "local" ? "is-on" : ""}
                    onClick={() => setBmScope("local")}
                  >
                    本机书签
                  </button>
                </div>

                <div className="bm-list">
                  {bookmarks.filter((b) => b.scope === bmScope).length === 0 ? (
                    <div className="pop-empty">
                      {bmScope === "local"
                        ? "暂无本机书签 · 可在下方添加，或在文件工作台点击路径栏星标收藏"
                        : "暂无远端书签 · 可在下方添加常用路径"}
                    </div>
                  ) : (
                    bookmarks
                      .filter((b) => b.scope === bmScope)
                      .map((bm) => (
                        <div key={bm.id} className="bm-row">
                          <b>{bm.label}</b>
                          <code>{bm.path}</code>
                          <span className="grow" />
                          <button
                            className="mini"
                            onClick={() => void deleteBookmark(bm.id)}
                            title="删除书签"
                          >
                            <Trash2 className="ic xs" />
                          </button>
                        </div>
                      ))
                  )}
                </div>

                <div className="bm-add">
                  <input
                    placeholder="书签名称（如 部署目录）"
                    value={bmLabel}
                    onChange={(e) => setBmLabel(e.target.value)}
                  />
                  <input
                    placeholder="路径（如 /opt/robot）"
                    value={bmPath}
                    onChange={(e) => setBmPath(e.target.value)}
                  />
                  <button
                    className="btn sm primary"
                    onClick={() => {
                      if (!bmLabel.trim() || !bmPath.trim()) return;
                      void upsertBookmark(bmScope, bmLabel, bmPath, bmPath.includes("log"));
                      setBmLabel("");
                      setBmPath("");
                    }}
                  >
                    <Plus className="ic xs" /> 添加
                  </button>
                </div>
              </div>
            )}

            {tab === "snippets" && (
              <div className="set-sec">
                <div className="set-row">
                  <div className="set-row-info">
                    <b>在终端顶栏显示「常用命令」入口</b>
                    <small>关闭后终端工具栏更简洁，仍可随时用 ⌘J 或在此重新开启</small>
                  </div>
                  <button
                    className={`switch ${prefs.showSnippets ? "is-on" : ""}`}
                    onClick={() => void updatePrefs({ showSnippets: !prefs.showSnippets })}
                  >
                    <i />
                  </button>
                </div>

                {editingSnippet ? (
                  <div className="set-snip-editor">
                    <TerminalCommandEditor
                      draft={editingSnippet}
                      device={editingTargetDevice}
                      group={editingTargetGroup}
                      saving={savingSnippet}
                      onChange={setEditingSnippet}
                      onSave={() => void handleSaveEditingSnippet()}
                      onCancel={() => setEditingSnippet(null)}
                    />
                  </div>
                ) : (
                  <>
                    <div className="bm-list">
                      {snippets.map((sn) => {
                        const scopeLabel =
                          sn.scopeType === "device"
                            ? devices.find((d) => d.id === sn.scopeId)?.name || "设备专属"
                            : sn.scopeType === "group"
                              ? groups.find((g) => g.id === sn.scopeId)?.name || "分组"
                              : "全局";
                        const modeLabel =
                          sn.execMode === "new_tab"
                            ? "新标签"
                            : sn.execMode === "split_right"
                              ? "分屏"
                              : sn.execMode === "insert"
                                ? "仅填入"
                                : null;
                        return (
                          <div key={sn.id} className="bm-row">
                            <b>{sn.label}</b>
                            <span className="tag">{scopeLabel}</span>
                            {modeLabel && <span className="tag info">{modeLabel}</span>}
                            {sn.confirmBeforeRun && (
                              <span
                                className="set-snip-warn"
                                title="高危指令：执行前需要二次确认"
                              >
                                <ShieldAlert className="ic xs" />
                              </span>
                            )}
                            <code>{sn.command.split("\n")[0]}</code>
                            <span className="grow" />
                            <button
                              className="mini"
                              onClick={() =>
                                setEditingSnippet({
                                  id: sn.id,
                                  label: sn.label,
                                  command: sn.command,
                                  description: sn.description,
                                  category: sn.category,
                                  scopeType:
                                    sn.scopeType === "device" || sn.scopeType === "group"
                                      ? sn.scopeType
                                      : "global",
                                  scopeId: sn.scopeId ?? null,
                                  execMode:
                                    sn.execMode === "insert" ||
                                    sn.execMode === "new_tab" ||
                                    sn.execMode === "split_right"
                                      ? sn.execMode
                                      : "run",
                                  cwd: sn.cwd || "",
                                  skipDeviceInit: Boolean(sn.skipDeviceInit),
                                  confirmBeforeRun: Boolean(sn.confirmBeforeRun),
                                })
                              }
                              title="编辑指令详情（多行 / 作用域 / 执行方式）"
                            >
                              <Pencil className="ic xs" />
                            </button>
                            <button
                              className="mini"
                              onClick={() => void deleteSnippet(sn.id)}
                              title="删除命令"
                            >
                              <Trash2 className="ic xs" />
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    <div className="bm-add">
                      <input
                        placeholder="显示名称（如 看磁盘）"
                        value={snLabel}
                        onChange={(e) => setSnLabel(e.target.value)}
                      />
                      <input
                        placeholder="执行命令（支持 {{变量:默认值}}）"
                        value={snCmd}
                        onChange={(e) => setSnCmd(e.target.value)}
                      />
                      <button
                        className="btn sm primary"
                        onClick={() => {
                          if (!snLabel.trim() || !snCmd.trim()) return;
                          void upsertSnippet({
                            label: snLabel,
                            command: snCmd,
                            scopeType: "global",
                            execMode: "run",
                          });
                          setSnLabel("");
                          setSnCmd("");
                        }}
                      >
                        <Plus className="ic xs" /> 添加
                      </button>
                      <button
                        className="btn sm ghost"
                        onClick={() =>
                          setEditingSnippet({
                            id: null,
                            label: snLabel.trim(),
                            command: snCmd.trim(),
                            scopeType: "global",
                            scopeId: null,
                            execMode: "run",
                            cwd: "",
                            skipDeviceInit: false,
                            confirmBeforeRun: false,
                          })
                        }
                        title="打开完整编辑器（多行、#wait、作用域、执行方式）"
                      >
                        高级
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {tab === "highlights" && (
              <div className="set-sec">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div className="set-sec-h">
                    自定义日志关键字高亮（预置常用级别，均可自由开关、编辑、换色、删除）
                  </div>
                  <span className="grow" />
                  <button
                    className="btn xs ghost"
                    onClick={() => void resetDefaultHighlightRules()}
                    title="补回默认 ERROR / WARN / INFO / DEBUG 规则"
                  >
                    <RotateCcw className="ic xs" /> 恢复默认
                  </button>
                </div>
                <div className="small muted" style={{ lineHeight: 1.5, marginTop: -4 }}>
                  默认<strong>忽略大小写</strong>且支持<strong>部分字符匹配</strong>；可用{" "}
                  <code>|</code> 分隔同义词（如 <code>ERROR | ERR | FATAL</code>），支持{" "}
                  <code>*</code> 通配符（如 <code>slam_*</code>）。点击关键词可直接编辑。
                </div>

                <div className="rules">
                  {highlightRules.length === 0 ? (
                    <div className="pop-empty">
                      当前没有高亮规则，可点击右上角「恢复默认」或在下方添加自定义关键字
                    </div>
                  ) : (
                    highlightRules.map((rule) => {
                      const isEditing = editingRuleId === rule.id;
                      const opts = {
                        caseSensitive: Boolean(rule.caseSensitive),
                        wholeWord: Boolean(rule.wholeWord),
                      };
                      const commitEdit = () => {
                        const next = editingRuleKw.trim();
                        setEditingRuleId(null);
                        if (next && next !== rule.keyword) {
                          void upsertHighlightRule(
                            next,
                            rule.tone,
                            rule.enabled,
                            rule.isRegex,
                            rule.id,
                            opts,
                          );
                        }
                      };
                      return (
                        <div key={rule.id} className={`rule-row ${rule.enabled ? "" : "is-off"}`}>
                          <button
                            className={`switch sm ${rule.enabled ? "is-on" : ""}`}
                            onClick={() =>
                              void upsertHighlightRule(
                                rule.keyword,
                                rule.tone,
                                !rule.enabled,
                                rule.isRegex,
                                rule.id,
                                opts,
                              )
                            }
                          >
                            <i />
                          </button>

                          <div className="rule-kw-cell">
                            {isEditing ? (
                              <input
                                className="rule-edit-in"
                                autoFocus
                                value={editingRuleKw}
                                onChange={(e) => setEditingRuleKw(e.target.value)}
                                onBlur={commitEdit}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") commitEdit();
                                  if (e.key === "Escape") setEditingRuleId(null);
                                }}
                              />
                            ) : (
                              <mark
                                className={`hl hl-${rule.tone} rule-kw-btn`}
                                title={
                                  hoveredRuleTip?.id === rule.id
                                    ? undefined
                                    : "点击编辑关键字（支持 | 分隔多词与 * 通配符）"
                                }
                                onMouseEnter={(e) => {
                                  const el = e.currentTarget;
                                  if (el.scrollWidth <= el.clientWidth + 1) return;
                                  const rect = el.getBoundingClientRect();
                                  const maxWidth = Math.min(420, window.innerWidth - 32);
                                  const left = Math.max(
                                    16,
                                    Math.min(rect.left, window.innerWidth - maxWidth - 16),
                                  );
                                  const openAbove = rect.top > 120;
                                  setHoveredRuleTip({
                                    id: rule.id,
                                    keyword: rule.keyword,
                                    tone: rule.tone,
                                    left,
                                    maxWidth,
                                    ...(openAbove
                                      ? { bottom: window.innerHeight - rect.top + 6 }
                                      : { top: rect.bottom + 6 }),
                                  });
                                }}
                                onMouseLeave={() =>
                                  setHoveredRuleTip((cur) => (cur?.id === rule.id ? null : cur))
                                }
                                onClick={() => {
                                  setHoveredRuleTip(null);
                                  setEditingRuleId(rule.id);
                                  setEditingRuleKw(rule.keyword);
                                }}
                              >
                                {rule.keyword}
                              </mark>
                            )}
                          </div>

                          <div className="rule-flags">
                            <button
                              type="button"
                              className={`flag-pill ${opts.caseSensitive ? "is-on" : ""}`}
                              title={opts.caseSensitive ? "当前：区分大小写（点击改为忽略大小写）" : "当前：忽略大小写（点击开启区分大小写）"}
                              onClick={() =>
                                void upsertHighlightRule(
                                  rule.keyword,
                                  rule.tone,
                                  rule.enabled,
                                  rule.isRegex,
                                  rule.id,
                                  { ...opts, caseSensitive: !opts.caseSensitive },
                                )
                              }
                            >
                              Aa
                            </button>
                            <button
                              type="button"
                              className={`flag-pill ${opts.wholeWord ? "is-on" : ""}`}
                              title={opts.wholeWord ? "当前：整词匹配（点击改为支持部分字符匹配）" : "当前：部分字符匹配（点击开启整词边界）"}
                              onClick={() =>
                                void upsertHighlightRule(
                                  rule.keyword,
                                  rule.tone,
                                  rule.enabled,
                                  rule.isRegex,
                                  rule.id,
                                  { ...opts, wholeWord: !opts.wholeWord },
                                )
                              }
                            >
                              整词
                            </button>
                            <button
                              type="button"
                              className={`flag-pill ${rule.isRegex ? "is-on" : ""}`}
                              title={rule.isRegex ? "当前：正则表达式模式" : "当前：智能词/通配符模式（点击切换正则）"}
                              onClick={() =>
                                void upsertHighlightRule(
                                  rule.keyword,
                                  rule.tone,
                                  rule.enabled,
                                  !rule.isRegex,
                                  rule.id,
                                  opts,
                                )
                              }
                            >
                              .*
                            </button>
                          </div>

                          <div className="tone-dots compact">
                            {TONES.map((t) => (
                              <button
                                key={t.id}
                                className={`tone-dot sm t-${t.id} ${rule.tone === t.id ? "is-on" : ""}`}
                                title={`改为${t.label}`}
                                onClick={() =>
                                  void upsertHighlightRule(
                                    rule.keyword,
                                    t.id,
                                    rule.enabled,
                                    rule.isRegex,
                                    rule.id,
                                    opts,
                                  )
                                }
                              />
                            ))}
                          </div>
                          <button
                            className="mini"
                            onClick={() => void deleteHighlightRule(rule.id)}
                            title="删除规则"
                          >
                            <Trash2 className="ic xs" />
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>

                <div className="rule-add">
                  <div className="rule-add-row">
                    <input
                      placeholder="输入高亮词（如 timeout | retry_fail 或 slam_*）"
                      value={hlKeyword}
                      onChange={(e) => setHlKeyword(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && hlKeyword.trim()) {
                          void upsertHighlightRule(hlKeyword, hlTone, true, hlIsRegex, undefined, {
                            caseSensitive: hlCaseSensitive,
                            wholeWord: hlWholeWord,
                          });
                          setHlKeyword("");
                        }
                      }}
                    />
                    <div className="rule-flags">
                      <button
                        type="button"
                        className={`flag-pill ${hlCaseSensitive ? "is-on" : ""}`}
                        title="区分大小写（默认关闭）"
                        onClick={() => setHlCaseSensitive((v) => !v)}
                      >
                        Aa
                      </button>
                      <button
                        type="button"
                        className={`flag-pill ${hlWholeWord ? "is-on" : ""}`}
                        title="整词边界匹配（默认关闭，支持部分字符）"
                        onClick={() => setHlWholeWord((v) => !v)}
                      >
                        整词
                      </button>
                      <button
                        type="button"
                        className={`flag-pill ${hlIsRegex ? "is-on" : ""}`}
                        title="正则表达式模式"
                        onClick={() => setHlIsRegex((v) => !v)}
                      >
                        .*
                      </button>
                    </div>
                    <button
                      className="btn sm primary"
                      onClick={() => {
                        if (!hlKeyword.trim()) return;
                        void upsertHighlightRule(hlKeyword, hlTone, true, hlIsRegex, undefined, {
                          caseSensitive: hlCaseSensitive,
                          wholeWord: hlWholeWord,
                        });
                        setHlKeyword("");
                      }}
                    >
                      添加
                    </button>
                  </div>
                  <div className="tone-dots" style={{ paddingLeft: 2 }}>
                    <span className="small muted" style={{ marginRight: 4 }}>
                      选色：
                    </span>
                    {TONES.map((t) => (
                      <button
                        key={t.id}
                        className={`tone-dot t-${t.id} ${hlTone === t.id ? "is-on" : ""}`}
                        title={t.label}
                        onClick={() => setHlTone(t.id)}
                      />
                    ))}
                  </div>
                </div>
              </div>
            )}

            {tab === "boardPresets" && <BoardPresetsSection />}

            {tab === "connection" && (
              <>
                <div className="set-sec">
                  <div className="set-sec-h">统一设备生命周期与连接池（当前状态）</div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>实时连接池状态</b>
                      <small>
                        活跃 {poolStats.activeCount} 台 · 后台温保活 {poolStats.warmCount}/
                        {poolStats.maxWarmDevices} 台 · 已空闲休眠 {poolStats.coolCount} 台
                      </small>
                    </div>
                  </div>

                  <div className="set-row">
                    <div className="set-row-info">
                      <b>后台温保活上限（LRU 温池）</b>
                      <small>切走设备会立刻暂停后台日志拉取，仅保留最近 N 台无活跃终端设备的复用 SSH 通道以便秒切回；带终端设备不受此数量上限淘汰</small>
                    </div>
                    <div className="stepper">
                      <button
                        className="mini"
                        onClick={() =>
                          void updatePrefs({
                            maxWarmDevices: Math.max(1, prefs.maxWarmDevices - 1),
                          })
                        }
                      >
                        -
                      </button>
                      <b>{prefs.maxWarmDevices} 台</b>
                      <button
                        className="mini"
                        onClick={() =>
                          void updatePrefs({
                            maxWarmDevices: Math.min(10, prefs.maxWarmDevices + 1),
                          })
                        }
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="set-row">
                    <div className="set-row-info">
                      <b>后台空闲自动休眠释放</b>
                      <small>后台无活跃终端、传输或对比任务时，超过该时长自动关闭 SSH 连接释放内存与句柄</small>
                    </div>
                    <div className="stepper">
                      <button
                        className="mini"
                        onClick={() =>
                          void updatePrefs({
                            warmIdleTimeoutSecs: Math.max(60, prefs.warmIdleTimeoutSecs - 60),
                          })
                        }
                      >
                        -
                      </button>
                      <b>{Math.round(prefs.warmIdleTimeoutSecs / 60)} 分钟</b>
                      <button
                        className="mini"
                        onClick={() =>
                          void updatePrefs({
                            warmIdleTimeoutSecs: Math.min(1800, prefs.warmIdleTimeoutSecs + 60),
                          })
                        }
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="set-row">
                    <div className="set-row-info">
                      <b>后台终端保活时长</b>
                      <small>切走设备后，保留已打开远程终端 SSH 会话的最长空闲时间；即使断线或超时重连，也会自动保留之前记录并在后面续接</small>
                    </div>
                    <div className="seg">
                      {TERMINAL_IDLE_PRESETS.map((preset) => (
                        <button
                          key={preset.secs}
                          type="button"
                          className={prefs.terminalIdleTimeoutSecs === preset.secs ? "is-on" : ""}
                          onClick={() =>
                            void updatePrefs({ terminalIdleTimeoutSecs: preset.secs })
                          }
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="set-row">
                    <div className="set-row-info">
                      <b>断网自动重连与增量续传</b>
                      <small>检测到断线后立即标注离线缓存时间并按指数退避重连，连回后从断点字节续传</small>
                    </div>
                    <button
                      className={`switch ${prefs.autoReconnect ? "is-on" : ""}`}
                      onClick={() =>
                        void updatePrefs({ autoReconnect: !prefs.autoReconnect })
                      }
                    >
                      <i />
                    </button>
                  </div>
                </div>

                <div className="set-sec">
                  <div className="set-sec-h">日志阅读行为与内存控制</div>
                  <div className="set-row" style={{ alignItems: "flex-start", flexDirection: "column", gap: 8 }}>
                    <div className="set-row-info">
                      <b>单份日志保留行数上限（当前：{prefs.maxLogLines.toLocaleString()} 行）</b>
                      <small>
                        实时跟踪时单份日志在内存中保留的最大行数；翻看更早内容时也可直接点日志顶部「↑ 加载更早」按需读取，后台闲置/离线日志会自动回收内存
                      </small>
                    </div>
                    <div className="seg" style={{ flexWrap: "wrap" }}>
                      {[
                        { val: 5000, label: "5 千" },
                        { val: 10000, label: "1 万" },
                        { val: 30000, label: "3 万" },
                        { val: 50000, label: "5 万" },
                        { val: 100000, label: "10 万" },
                        { val: 200000, label: "20 万" },
                      ].map((opt) => (
                        <button
                          key={opt.val}
                          className={prefs.maxLogLines === opt.val ? "is-on" : ""}
                          onClick={() => void updatePrefs({ maxLogLines: opt.val })}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>按天隔离日志标签页</b>
                      <small>昨天打开的日志不会污染今天的主工作区，历史日期可随时切换或拖到右侧对比</small>
                    </div>
                    <button
                      className={`switch ${prefs.groupByDay ? "is-on" : ""}`}
                      onClick={() => void updatePrefs({ groupByDay: !prefs.groupByDay })}
                    >
                      <i />
                    </button>
                  </div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>默认自动换行</b>
                      <small>新打开的日志标签页默认启用自动折行</small>
                    </div>
                    <button
                      className={`switch ${prefs.defaultWrap ? "is-on" : ""}`}
                      onClick={() => void updatePrefs({ defaultWrap: !prefs.defaultWrap })}
                    >
                      <i />
                    </button>
                  </div>
                </div>

                <div className="set-sec">
                  <div className="set-sec-h">渲染引擎与运行诊断日志</div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>当前渲染管线</b>
                      <small>{renderMode || "原生 WebView 渲染"}</small>
                    </div>
                  </div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>本地运行诊断日志（自动轮转 ≤ 4MB）</b>
                      <small>
                        记录启动渲染模式、SSH/MQTT/传输异常与诊断事件
                        {logDir ? ` · ${logDir}` : ""}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => void api.openLogDirectory()}
                    >
                      <FolderOpen className="ic xs" /> 打开日志目录
                    </button>
                  </div>
                </div>
              </>
            )}

            {tab === "team" && (
              <>
                <TeamBundleSection
                  localCounts={{
                    devices: devices.length,
                    bookmarks: bookmarks.length,
                    webShortcuts: webShortcuts.length,
                    snippets: snippets.length,
                    highlightRules: highlightRules.length,
                    boardPresets: boardPresetsCount,
                  }}
                  reloadInventory={reloadInventory}
                  toast={toast}
                />

                <div className="set-sec">
                  <div className="set-sec-h">旧版数据迁移与本地存储</div>
                  <div className="set-row">
                    <div className="set-row-info">
                      <b>从旧版 edge_tools.db 导入（含密码与跳板机）</b>
                      <small>同机覆盖升级时会在首次启动自动无痛迁移；若是换机迁移，可手动选择旧版数据库文件一键导入（只读不改原库）</small>
                    </div>
                    <button className="btn sm" onClick={() => void handleImportLegacyDb()}>
                      <Database className="ic xs" /> 选择旧版数据库…
                    </button>
                  </div>

                  <div className="db-path-card">
                    <div className="db-path-head">
                      <span>旧版数据库（edge_tools.db）默认存放位置</span>
                      {dataDir && (
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => {
                            const sep = platform === "windows" ? "\\" : "/";
                            const full = `${dataDir.replace(/[\\/]+$/, "")}${sep}edge_tools.db`;
                            void writeClipboardText(full)
                              .then(() => toast("已复制数据库路径", full, "ok"))
                              .catch(() => toast("复制失败", "剪贴板权限受限", "warn"));
                          }}
                        >
                          <Copy className="ic xs" /> 复制本机路径
                        </button>
                      )}
                    </div>
                    {dataDir && (
                      <div className="db-path-cur">
                        <span className="tag info">当前本机目录</span>
                        <code title={dataDir}>{dataDir}</code>
                      </div>
                    )}
                    <div className="db-path-grid">
                      <div className={`db-path-row ${platform === "macos" ? "is-cur" : ""}`}>
                        <b>macOS</b>
                        <code>~/Library/Application Support/com.qht.edge-tools/edge_tools.db</code>
                      </div>
                      <div className={`db-path-row ${platform === "windows" ? "is-cur" : ""}`}>
                        <b>Windows</b>
                        <code>%APPDATA%\com.qht.edge-tools\edge_tools.db</code>
                      </div>
                      <div className={`db-path-row ${platform === "linux" ? "is-cur" : ""}`}>
                        <b>Linux</b>
                        <code>~/.local/share/com.qht.edge-tools/edge_tools.db</code>
                      </div>
                    </div>
                  </div>

                  <div className="set-row">
                    <div className="set-row-info">
                      <b>打开本地数据目录</b>
                      <small>查看或手动备份新版数据库（edge_tools_v2.db）、旧版数据库（edge_tools.db）与密钥文件</small>
                    </div>
                    <button
                      className="btn sm"
                      onClick={() => void api.openDataDirectory()}
                    >
                      <FolderOpen className="ic xs" /> 打开目录
                    </button>
                  </div>
                </div>
              </>
            )}

            {tab === "about" && <AboutUpdateSection />}
          </div>
        </div>
        {hoveredRuleTip &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              className="rule-kw-tip"
              role="tooltip"
              style={{
                left: hoveredRuleTip.left,
                maxWidth: hoveredRuleTip.maxWidth,
                top: hoveredRuleTip.top,
                bottom: hoveredRuleTip.bottom,
              }}
            >
              <mark className={`hl hl-${hoveredRuleTip.tone} rule-kw-tip-mark`}>
                {hoveredRuleTip.keyword}
              </mark>
              <div className="rule-kw-tip-hint">点击关键词可直接编辑</div>
            </div>,
            document.body,
          )}
    </ModalDialog>
  );
}
