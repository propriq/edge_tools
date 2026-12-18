import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  BookmarkPlus,
  CornerDownLeft,
  Pencil,
  Plus,
  ShieldAlert,
  Trash2,
  Zap,
} from "lucide-react";
import * as clientStorage from "../../core/clientStorage";
import { collectLeaves, findLeaf } from "../../core/splitTree";
import { formatShortcutHint } from "../../core/terminalHelpers";
import {
  extractTemplateVariables,
  formatSnippetCommandPreview,
  isLikelyDangerousCommand,
  normalizeSnippetExecMode,
  rankSnippetsForDevice,
  renderTerminalTemplate,
  resolveTemplateVarValue,
} from "../../core/terminalTemplates";
import type { SnippetExecMode, SnippetScopeType, TerminalSnippet } from "../../core/types";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { TerminalCommandEditor, type SnippetEditorDraft } from "./TerminalCommandEditor";

type PaletteRow =
  | {
      kind: "snippet";
      key: string;
      tier: 0 | 1 | 2;
      snippet: TerminalSnippet;
    }
  | {
      kind: "recent";
      key: string;
      command: string;
      label?: string;
    };

interface PendingConfirm {
  command: string;
  mode: SnippetExecMode;
  title?: string;
  cwd?: string;
  skipDeviceInit?: boolean;
  recordLabel?: string;
  broadcastCount: number;
}

export function TerminalCommandPalette() {
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const devices = useWorkbenchStore((s) => s.devices);
  const groups = useWorkbenchStore((s) => s.groups);
  const snippets = useWorkbenchStore((s) => s.snippets);
  const palette = useWorkbenchStore((s) => s.termPalette);
  const tw = useWorkbenchStore((s) =>
    s.activeDeviceId ? s.termWorkspaces[s.activeDeviceId] : undefined,
  );

  const closeTerminalPalette = useWorkbenchStore((s) => s.closeTerminalPalette);
  const sendSnippetToTerminal = useWorkbenchStore((s) => s.sendSnippetToTerminal);
  const upsertSnippet = useWorkbenchStore((s) => s.upsertSnippet);
  const deleteSnippet = useWorkbenchStore((s) => s.deleteSnippet);
  const toast = useWorkbenchStore((s) => s.toast);

  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [varValues, setVarValues] = useState<Record<string, string>>({});
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [armedDeleteId, setArmedDeleteId] = useState<string | null>(null);
  const [editor, setEditor] = useState<SnippetEditorDraft | null>(null);
  const [saving, setSaving] = useState(false);

  const searchRef = useRef<HTMLInputElement>(null);
  const firstVarRef = useRef<HTMLInputElement>(null);
  const rowElMapRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const savingLockRef = useRef(false);

  // Resolve focused pane's device so cross-device split panes (e.g. Unitree inside ERC workspace)
  // get their own scoped snippets, built-in variables, recent history, and save scope!
  const focusedPaneDeviceId = useMemo(() => {
    if (!tw || !tw.activeTabId) return activeDeviceId;
    const tab = tw.tabs.find((t) => t.id === tw.activeTabId) || tw.tabs[0];
    if (!tab) return activeDeviceId;
    const leaf = findLeaf(tab.root, tab.focusPaneId) || collectLeaves(tab.root)[0];
    return leaf?.deviceId || activeDeviceId;
  }, [tw, activeDeviceId]);

  const targetDeviceId = palette.targetDeviceId || focusedPaneDeviceId || activeDeviceId;
  const device = useMemo(
    () => (targetDeviceId ? devices.find((d) => d.id === targetDeviceId) ?? null : null),
    [devices, targetDeviceId],
  );
  const group = useMemo(
    () => (device ? groups.find((g) => g.id === device.groupId) ?? null : null),
    [groups, device],
  );
  const isCrossDevicePane = Boolean(
    activeDeviceId && targetDeviceId && targetDeviceId !== activeDeviceId,
  );

  const recentCommands = useMemo(() => {
    if (!palette.open) return [];
    return clientStorage.getTermRecentCommands(targetDeviceId);
  }, [palette.open, targetDeviceId]);

  const rows = useMemo<PaletteRow[]>(() => {
    const ranked = rankSnippetsForDevice(snippets, device, query);
    const savedCommands = new Set(ranked.map((r) => r.snippet.command.trim()));
    const out: PaletteRow[] = ranked.map((r) => ({
      kind: "snippet",
      key: r.snippet.id,
      tier: r.tier,
      snippet: r.snippet,
    }));

    const q = query.trim().toLowerCase();
    for (const rec of recentCommands) {
      if (savedCommands.has(rec.command.trim())) continue;
      if (q) {
        const hay = `${rec.label || ""} ${rec.command}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push({
        kind: "recent",
        key: `rec:${rec.command}`,
        command: rec.command,
        label: rec.label,
      });
    }
    return out;
  }, [snippets, device, query, recentCommands]);

  const activeRow = rows[selectedIdx] ?? rows[0] ?? null;
  const activeCommand =
    activeRow?.kind === "snippet"
      ? activeRow.snippet.command
      : activeRow?.kind === "recent"
        ? activeRow.command
        : "";

  const activeVars = useMemo(
    () => (activeCommand ? extractTemplateVariables(activeCommand) : []),
    [activeCommand],
  );

  const activeBroadcastCount = useMemo(() => {
    if (!tw?.broadcast || !tw.activeTabId) return 0;
    const tab = tw.tabs.find((t) => t.id === tw.activeTabId);
    if (!tab) return 0;
    const count = collectLeaves(tab.root).length;
    return count > 1 ? count : 0;
  }, [tw]);

  const dispatchConfirmed = useCallback(
    (pc: PendingConfirm) => {
      if (!activeDeviceId) return;
      closeTerminalPalette();
      sendSnippetToTerminal(activeDeviceId, pc.command, {
        mode: pc.mode,
        title: pc.title,
        cwd: pc.cwd,
        skipDeviceInit: pc.skipDeviceInit,
        recordLabel: pc.recordLabel,
        targetDeviceId: targetDeviceId || activeDeviceId,
      });
    },
    [activeDeviceId, targetDeviceId, closeTerminalPalette, sendSnippetToTerminal],
  );

  const executeRow = useCallback(
    (row: PaletteRow, overrideMode?: SnippetExecMode, bypassConfirm = false) => {
      if (!activeDeviceId) return;
      const rawCmd = row.kind === "snippet" ? row.snippet.command : row.command;
      const vars = extractTemplateVariables(rawCmd);
      const mergedVars: Record<string, string> = {};
      for (const v of vars) {
        mergedVars[v.name] = resolveTemplateVarValue(v, varValues);
      }
      if (vars.length > 0) {
        clientStorage.saveTermTemplateVarValues(mergedVars);
      }

      const rendered = renderTerminalTemplate(rawCmd, device, mergedVars).trim();
      if (!rendered) return;

      const mode: SnippetExecMode =
        overrideMode ??
        (row.kind === "snippet" ? normalizeSnippetExecMode(row.snippet.execMode) : "run");
      const title = row.kind === "snippet" ? row.snippet.label : row.label;
      const cwd = row.kind === "snippet" && row.snippet.cwd ? row.snippet.cwd : undefined;
      const skipDeviceInit = row.kind === "snippet" ? Boolean(row.snippet.skipDeviceInit) : false;

      const needsConfirm =
        !bypassConfirm &&
        mode !== "insert" &&
        ((row.kind === "snippet" && row.snippet.confirmBeforeRun) ||
          (activeBroadcastCount > 1 && mode === "run" && isLikelyDangerousCommand(rendered)));

      if (needsConfirm) {
        setPendingConfirm({
          command: rendered,
          mode,
          title,
          cwd,
          skipDeviceInit,
          recordLabel: title,
          broadcastCount: mode === "run" ? activeBroadcastCount : 0,
        });
        return;
      }

      closeTerminalPalette();
      sendSnippetToTerminal(activeDeviceId, rendered, {
        mode,
        title,
        cwd,
        skipDeviceInit,
        recordLabel: title,
        targetDeviceId: targetDeviceId || activeDeviceId,
      });
    },
    [
      activeDeviceId,
      targetDeviceId,
      device,
      varValues,
      activeBroadcastCount,
      closeTerminalPalette,
      sendSnippetToTerminal,
    ],
  );

  // Initialize state whenever palette opens
  useEffect(() => {
    if (!palette.open) return;
    setQuery("");
    setPendingConfirm(null);
    setArmedDeleteId(null);
    const cached = clientStorage.getTermTemplateVarValues();
    setVarValues(cached);

    if (palette.draftMode === "create") {
      const cmd = (palette.draftCommand || "").trim();
      setSelectedIdx(0);
      setEditor({
        id: null,
        label: "",
        command: cmd,
        description: "",
        category: "",
        scopeType: device ? "device" : "global",
        scopeId: device?.id ?? null,
        execMode: "run",
        cwd: "",
        skipDeviceInit: false,
        confirmBeforeRun: isLikelyDangerousCommand(cmd),
      });
      return;
    }

    setEditor(null);
    if (palette.focusSnippetId) {
      const initialRanked = rankSnippetsForDevice(snippets, device, "");
      const idx = initialRanked.findIndex((r) => r.snippet.id === palette.focusSnippetId);
      setSelectedIdx(idx >= 0 ? idx : 0);
      if (idx >= 0 && palette.autoConfirm) {
        const sn = initialRanked[idx].snippet;
        const rendered = renderTerminalTemplate(sn.command, device, cached).trim();
        if (rendered) {
          setPendingConfirm({
            command: rendered,
            mode: normalizeSnippetExecMode(sn.execMode),
            title: sn.label,
            cwd: sn.cwd || undefined,
            skipDeviceInit: Boolean(sn.skipDeviceInit),
            recordLabel: sn.label,
            broadcastCount: 0,
          });
        }
      }
    } else {
      setSelectedIdx(0);
    }
  }, [
    palette.open,
    palette.draftMode,
    palette.draftCommand,
    palette.focusSnippetId,
    palette.autoConfirm,
    targetDeviceId,
  ]);

  // Focus search input (or first variable input when opened via focusSnippetId with vars)
  useEffect(() => {
    if (!palette.open || editor) return;
    const id = requestAnimationFrame(() => {
      if (palette.focusSnippetId && activeVars.length > 0 && firstVarRef.current) {
        firstVarRef.current.focus();
        firstVarRef.current.select();
      } else {
        searchRef.current?.focus();
      }
    });
    return () => cancelAnimationFrame(id);
  }, [palette.open, Boolean(editor), palette.focusSnippetId]);

  useEffect(() => {
    if (selectedIdx >= rows.length && rows.length > 0) {
      setSelectedIdx(0);
    }
  }, [rows.length, selectedIdx]);

  // Keep keyboard-selected row smoothly visible inside scrollable list
  useEffect(() => {
    if (!palette.open || editor || !activeRow) return;
    const el = rowElMapRef.current.get(activeRow.key);
    el?.scrollIntoView({ block: "nearest" });
  }, [palette.open, editor, activeRow?.key]);

  // Auto-disarm 2-click delete confirmation after 3.5s
  useEffect(() => {
    if (!armedDeleteId) return;
    const timer = window.setTimeout(() => setArmedDeleteId(null), 3500);
    return () => window.clearTimeout(timer);
  }, [armedDeleteId]);

  // Window-level keyboard handler so Esc / Enter work reliably even when focus is on non-focusable rows or after cancel/delete
  useEffect(() => {
    if (!palette.open || editor) return;
    const onWinKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;

      const targetEl = e.target as HTMLElement | null;
      const inVarInput = Boolean(targetEl?.classList?.contains("tpal-var-in"));

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (pendingConfirm) {
          setPendingConfirm(null);
          searchRef.current?.focus();
        } else if (armedDeleteId) {
          setArmedDeleteId(null);
          searchRef.current?.focus();
        } else if (inVarInput) {
          searchRef.current?.focus();
        } else {
          closeTerminalPalette();
        }
        return;
      }

      if (pendingConfirm) {
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          dispatchConfirmed(pendingConfirm);
        }
        return;
      }

      if (inVarInput) {
        // Inside variable inputs: let Tab / ArrowUp / ArrowDown behave naturally; only Enter dispatches.
        if (e.key === "Enter" && activeRow) {
          e.preventDefault();
          e.stopPropagation();
          if (e.metaKey || e.ctrlKey) {
            executeRow(activeRow, "new_tab");
          } else if (e.altKey) {
            executeRow(activeRow, "split_right");
          } else {
            executeRow(activeRow);
          }
        }
        return;
      }

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setArmedDeleteId(null);
        if (rows.length > 0) setSelectedIdx((i) => (i + 1) % rows.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setArmedDeleteId(null);
        if (rows.length > 0) setSelectedIdx((i) => (i - 1 + rows.length) % rows.length);
        return;
      }
      if (!activeRow) return;
      if (e.key === "Tab") {
        e.preventDefault();
        executeRow(activeRow, "insert", true);
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        if (e.metaKey || e.ctrlKey) {
          executeRow(activeRow, "new_tab");
        } else if (e.altKey) {
          executeRow(activeRow, "split_right");
        } else {
          executeRow(activeRow);
        }
      }
    };
    window.addEventListener("keydown", onWinKeyDown, true);
    return () => window.removeEventListener("keydown", onWinKeyDown, true);
  }, [
    palette.open,
    editor,
    pendingConfirm,
    armedDeleteId,
    rows.length,
    activeRow,
    closeTerminalPalette,
    dispatchConfirmed,
    executeRow,
  ]);

  if (!palette.open || !activeDeviceId) return null;

  const openCreateEditor = (initialCommand = "", initialLabel = "") => {
    setPendingConfirm(null);
    setArmedDeleteId(null);
    setEditor({
      id: null,
      label: initialLabel,
      command: initialCommand,
      description: "",
      category: "",
      scopeType: device ? "device" : "global",
      scopeId: device?.id ?? null,
      execMode: "run",
      cwd: "",
      skipDeviceInit: false,
      confirmBeforeRun: isLikelyDangerousCommand(initialCommand),
    });
  };

  const openEditEditor = (sn: TerminalSnippet) => {
    setPendingConfirm(null);
    setArmedDeleteId(null);
    const scopeType: SnippetScopeType =
      sn.scopeType === "device" || sn.scopeType === "group" ? sn.scopeType : "global";
    setEditor({
      id: sn.id,
      label: sn.label,
      command: sn.command,
      description: sn.description,
      category: sn.category,
      scopeType,
      scopeId: sn.scopeId,
      execMode: normalizeSnippetExecMode(sn.execMode),
      cwd: sn.cwd || "",
      skipDeviceInit: Boolean(sn.skipDeviceInit),
      confirmBeforeRun: Boolean(sn.confirmBeforeRun),
    });
  };

  const handleSaveEditor = async () => {
    if (!editor || savingLockRef.current) return;
    const label = editor.label.trim();
    const command = editor.command.trim();
    if (!label || !command) {
      toast("请填写指令名称与内容", undefined, "warn");
      return;
    }
    const scopeId =
      editor.scopeType === "device"
        ? editor.scopeId || device?.id || null
        : editor.scopeType === "group"
          ? editor.scopeId || (group && group.id !== "ungrouped" ? group.id : null)
          : null;
    const effectiveScopeType: SnippetScopeType =
      editor.scopeType !== "global" && !scopeId ? "global" : editor.scopeType;

    savingLockRef.current = true;
    setSaving(true);
    try {
      const saved = await upsertSnippet({
        id: editor.id,
        label,
        command,
        description: editor.description,
        category: editor.category,
        scopeType: effectiveScopeType,
        scopeId,
        execMode: editor.execMode,
        cwd: editor.cwd.trim(),
        skipDeviceInit: editor.skipDeviceInit,
        confirmBeforeRun: editor.confirmBeforeRun,
      });
      if (saved) {
        setEditor(null);
      }
    } finally {
      savingLockRef.current = false;
      setSaving(false);
    }
  };

  const sectionLabelFor = (row: PaletteRow): string => {
    if (row.kind === "recent") return "最近使用";
    if (row.tier === 0) return `${device?.name || "当前设备"} 专属`;
    if (row.tier === 1) {
      return group && group.id !== "ungrouped" ? `${group.name} 分组` : "当前分组";
    }
    return "全局常用";
  };

  const newTabHint = formatShortcutHint("⌘↵", "Ctrl+↵");
  const splitHint = formatShortcutHint("⌥↵", "Alt+↵");

  return createPortal(
    <div
      className="tpal-backdrop"
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) closeTerminalPalette();
      }}
    >
      <div className="tpal-card" onMouseDown={(e) => e.stopPropagation()}>
        {editor ? (
          <TerminalCommandEditor
            draft={editor}
            device={device}
            group={group}
            saving={saving}
            onChange={setEditor}
            onSave={() => void handleSaveEditor()}
            onCancel={() => setEditor(null)}
          />
        ) : (
          <div className="tpal-search-wrap">
            <div className="tpal-top">
              <Zap className="ic xs tpal-top-ic" />
              <input
                ref={searchRef}
                className="tpal-search-in"
                type="text"
                value={query}
                placeholder="搜索快捷指令或最近命令…"
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSelectedIdx(0);
                  setPendingConfirm(null);
                  setArmedDeleteId(null);
                }}
              />
              {isCrossDevicePane && device && (
                <span className="tpal-dev-tag" title={`目标窗格设备：${device.name}`}>
                  {device.name}
                </span>
              )}
              <kbd className="tpal-kbd">Esc</kbd>
            </div>

            <div className="tpal-list">
              {rows.length === 0 ? (
                <div className="tpal-empty">
                  <span>{query ? "没有匹配的指令" : "暂无快捷指令"}</span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => openCreateEditor(query)}
                  >
                    + 新建指令
                  </button>
                </div>
              ) : (
                rows.map((row, idx) => {
                  const prevSec = idx > 0 ? sectionLabelFor(rows[idx - 1]) : null;
                  const curSec = sectionLabelFor(row);
                  const showSec = curSec !== prevSec;
                  const isSel = idx === selectedIdx;
                  const cmdText = row.kind === "snippet" ? row.snippet.command : row.command;
                  const rowVars = extractTemplateVariables(cmdText);
                  const labelText =
                    row.kind === "snippet"
                      ? row.snippet.label
                      : row.label || formatSnippetCommandPreview(row.command);
                  const modeTag =
                    row.kind === "snippet" && row.snippet.execMode === "new_tab"
                      ? "新标签"
                      : row.kind === "snippet" && row.snippet.execMode === "split_right"
                        ? "分屏"
                        : row.kind === "snippet" && row.snippet.execMode === "insert"
                          ? "仅填入"
                          : null;
                  const isArmedDel =
                    row.kind === "snippet" && armedDeleteId === row.snippet.id;

                  return (
                    <div
                      key={row.key}
                      ref={(node) => {
                        if (node) rowElMapRef.current.set(row.key, node);
                        else rowElMapRef.current.delete(row.key);
                      }}
                    >
                      {showSec && <div className="tpal-sec">{curSec}</div>}
                      <div
                        className={`tpal-row ${isSel ? "is-sel" : ""}`}
                        onClick={(e) => {
                          setArmedDeleteId(null);
                          setSelectedIdx(idx);
                          // For rows with template variables, first click selects & focuses variable inputs instead of firing defaults
                          if (rowVars.length > 0 && !isSel && !e.shiftKey) {
                            setPendingConfirm(null);
                            requestAnimationFrame(() => {
                              firstVarRef.current?.focus();
                              firstVarRef.current?.select();
                            });
                            return;
                          }
                          if (e.shiftKey) {
                            executeRow(row, "insert", true);
                          } else if (e.metaKey || e.ctrlKey) {
                            executeRow(row, "new_tab");
                          } else if (e.altKey) {
                            executeRow(row, "split_right");
                          } else {
                            executeRow(row);
                          }
                        }}
                      >
                        <span className="tpal-row-lbl">
                          {row.kind === "snippet" && row.snippet.confirmBeforeRun && (
                            <ShieldAlert className="ic xs tpal-warn-ic" />
                          )}
                          <span>{labelText}</span>
                          {modeTag && <em className="tpal-mode-hint">{modeTag}</em>}
                        </span>
                        <code className="tpal-row-cmd">
                          {formatSnippetCommandPreview(cmdText)}
                        </code>
                        <span
                          className="tpal-row-ops"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="tpal-row-btn"
                            title="仅填入命令行不回车 (Tab)"
                            onClick={() => executeRow(row, "insert", true)}
                          >
                            <CornerDownLeft className="ic xs" />
                          </button>
                          <button
                            type="button"
                            className="tpal-row-btn"
                            title={`新标签并注入执行 (${newTabHint})`}
                            onClick={() => executeRow(row, "new_tab")}
                          >
                            <ArrowUpRight className="ic xs" />
                          </button>
                          {row.kind === "snippet" ? (
                            <>
                              <button
                                type="button"
                                className="tpal-row-btn"
                                title="编辑"
                                onClick={() => openEditEditor(row.snippet)}
                              >
                                <Pencil className="ic xs" />
                              </button>
                              <button
                                type="button"
                                className={`tpal-row-btn ${isArmedDel ? "is-del-arm" : "is-del"}`}
                                title={isArmedDel ? "再次点击确认删除" : "删除"}
                                onClick={() => {
                                  if (isArmedDel) {
                                    setArmedDeleteId(null);
                                    void deleteSnippet(row.snippet.id);
                                    searchRef.current?.focus();
                                  } else {
                                    setArmedDeleteId(row.snippet.id);
                                  }
                                }}
                              >
                                {isArmedDel ? "确认删" : <Trash2 className="ic xs" />}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="tpal-row-btn"
                              title="保存为预设指令"
                              onClick={() => openCreateEditor(row.command, row.label || "")}
                            >
                              <BookmarkPlus className="ic xs" />
                            </button>
                          )}
                        </span>
                      </div>

                      {isSel && activeVars.length > 0 && (
                        <div
                          className="tpal-vars"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {activeVars.map((v, vIdx) => {
                            const val = resolveTemplateVarValue(v, varValues);
                            return (
                              <div key={v.name} className="tpal-var-row">
                                <span className="tpal-var-name">{v.name}</span>
                                {v.options.length > 0 ? (
                                  <div className="tpal-var-opts">
                                    {v.options.map((opt) => (
                                      <button
                                        key={opt}
                                        type="button"
                                        className={`tpal-var-chip ${val === opt ? "is-on" : ""}`}
                                        onClick={() =>
                                          setVarValues((prev) => ({ ...prev, [v.name]: opt }))
                                        }
                                      >
                                        {opt}
                                      </button>
                                    ))}
                                  </div>
                                ) : (
                                  <input
                                    ref={vIdx === 0 ? firstVarRef : undefined}
                                    className="tpal-var-in"
                                    value={val}
                                    placeholder={v.defaultValue || `输入 ${v.name}`}
                                    onChange={(e) =>
                                      setVarValues((prev) => ({
                                        ...prev,
                                        [v.name]: e.target.value,
                                      }))
                                    }
                                  />
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {pendingConfirm && (
              <div className="tpal-confirm">
                <ShieldAlert className="ic xs tpal-warn-ic" />
                <span className="tpal-confirm-txt">
                  {pendingConfirm.broadcastCount > 1
                    ? `广播模式将同步发往 ${pendingConfirm.broadcastCount} 个分屏：`
                    : "确认执行："}
                  <code>{formatSnippetCommandPreview(pendingConfirm.command)}</code>
                </span>
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => {
                    setPendingConfirm(null);
                    searchRef.current?.focus();
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn xs danger"
                  onClick={() => dispatchConfirmed(pendingConfirm)}
                >
                  确认执行
                </button>
              </div>
            )}

            <div className="tpal-foot">
              <span>
                <kbd className="tpal-kbd">↵</kbd> 执行
              </span>
              <span>
                <kbd className="tpal-kbd">Tab</kbd> 填入
              </span>
              <span>
                <kbd className="tpal-kbd">{newTabHint}</kbd> 新标签
              </span>
              <span>
                <kbd className="tpal-kbd">{splitHint}</kbd> 分屏
              </span>
              <button
                type="button"
                className="tpal-foot-add"
                onClick={() => openCreateEditor(query)}
              >
                <Plus className="ic xs" />
                <span>新建</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
