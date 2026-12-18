import { clientStorage } from "../../core/clientStorage";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { applyLogFontWeight, applyMonoFont, applyWindowAppearance } from "../../core/themes";
import {
  shouldAutoOpenUpdatePrompt,
  shouldRunAutoUpdateCheck,
} from "../../core/updateHelpers";
import { applyDockDensityToRoot } from "../../features/chrome/dockTelemetry";
import {
  DEFAULT_LAYOUT,
  DEFAULT_PREFS,
  DEFAULT_UPDATE_STATE,
  uid,
  type UiSlice,
  type WorkbenchSliceCreator,
} from "../types";

let boardPresetReorderSeq = 0;

export const createUiSlice: WorkbenchSliceCreator<UiSlice> = (set, get) => ({
  booted: false,
  tauriMode: isTauriRuntime(),
  appVersion: "0.2.1",
  gitCommit: "dev",
  platform: "macos",
  arch: "",
  packageFormat: "",
  updaterConfigured: false,
  dataDir: "",
  logDir: "",
  renderMode: "",
  updateState: {
    ...DEFAULT_UPDATE_STATE,
    dismissedVersion: clientStorage.getDismissedUpdateVersion(),
  },

  bookmarks: [],
  webShortcuts: [],
  snippets: [],
  highlightRules: [],
  boardPresets: [],
  prefs: DEFAULT_PREFS,

  dockDensity: clientStorage.getDockDensity(),
  showLineNumbers: clientStorage.getShowLineNumbers(),
  monoFont: clientStorage.getMonoFont(),
  logFontWeight: clientStorage.getLogFontWeight(),
  explorerOpen: true,
  fleetHubOpen: false,
  layout: DEFAULT_LAYOUT,

  settingsOpen: false,
  settingsTab: "appearance",
  deviceModal: { open: false },
  browserPopoverOpen: false,
  browserTunnelCount: 0,
  mqttActiveDeviceIds: [],
  dragPayload: null,
  toasts: [],

  toast: (title, detail, tone = "info") => {
    const id = uid("toast");
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, title, detail, tone }] }));
    window.setTimeout(() => {
      get().dismissToast(id);
    }, 3600);
  },

  dismissToast: (id) => {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  setDockDensity: (density) => {
    clientStorage.setDockDensity(density);
    applyDockDensityToRoot(density);
    set({ dockDensity: density });
  },

  setShowLineNumbers: (show) => {
    clientStorage.setShowLineNumbers(show);
    set({ showLineNumbers: show });
  },

  setMonoFont: (font) => {
    const clean = font.trim() || "default";
    clientStorage.setMonoFont(clean);
    applyMonoFont(clean);
    set({ monoFont: clean });
  },

  setLogFontWeight: (weight) => {
    clientStorage.setLogFontWeight(weight);
    applyLogFontWeight(weight);
    set({ logFontWeight: weight });
  },

  updatePrefs: async (patch) => {
    const prevAutoCheck = get().prefs.updateAutoCheck !== false;
    const merged = { ...get().prefs, ...patch };
    applyWindowAppearance(merged);
    set({ prefs: merged });
    if (isTauriRuntime()) {
      try {
        const saved = await api.savePreferences(merged);
        set({ prefs: saved });
        if (!prevAutoCheck && saved.updateAutoCheck !== false) {
          void get().maybeAutoCheckForUpdates("wake");
        }
      } catch (err) {
        get().toast("保存设置失败", extractErrorMessage(err), "warn");
      }
    }
  },

  upsertBookmark: async (scope, label, path, isLogs = false, id) => {
    try {
      const saved = await api.upsertBookmark(scope, label, path, isLogs, id);
      set((s) => {
        const exists = s.bookmarks.some((b) => b.id === saved.id);
        return {
          bookmarks: exists
            ? s.bookmarks.map((b) => (b.id === saved.id ? saved : b))
            : [...s.bookmarks, saved],
        };
      });
      return true;
    } catch (err) {
      get().toast("保存书签失败", extractErrorMessage(err), "warn");
      return false;
    }
  },

  deleteBookmark: async (id) => {
    try {
      await api.deleteBookmark(id);
      set((s) => ({ bookmarks: s.bookmarks.filter((b) => b.id !== id) }));
    } catch (err) {
      get().toast("删除书签失败", extractErrorMessage(err), "warn");
    }
  },

  upsertWebShortcut: async (input) => {
    try {
      const saved = await api.upsertWebShortcut(input);
      set((s) => {
        const exists = s.webShortcuts.some((w) => w.id === saved.id);
        return {
          webShortcuts: exists
            ? s.webShortcuts.map((w) => (w.id === saved.id ? saved : w))
            : [...s.webShortcuts, saved],
        };
      });
      return saved;
    } catch (err) {
      get().toast("保存网页收藏失败", extractErrorMessage(err), "warn");
      return null;
    }
  },

  deleteWebShortcut: async (id) => {
    try {
      await api.deleteWebShortcut(id);
      set((s) => ({ webShortcuts: s.webShortcuts.filter((w) => w.id !== id) }));
    } catch (err) {
      get().toast("删除网页收藏失败", extractErrorMessage(err), "warn");
    }
  },

  upsertSnippet: async (label, command, description = "", id) => {
    try {
      const saved = await api.upsertSnippet(label, command, description, id);
      set((s) => {
        const exists = s.snippets.some((x) => x.id === saved.id);
        return {
          snippets: exists
            ? s.snippets.map((x) => (x.id === saved.id ? saved : x))
            : [...s.snippets, saved],
        };
      });
    } catch (err) {
      get().toast("保存常用命令失败", extractErrorMessage(err), "warn");
    }
  },

  deleteSnippet: async (id) => {
    try {
      await api.deleteSnippet(id);
      set((s) => ({ snippets: s.snippets.filter((x) => x.id !== id) }));
    } catch (err) {
      get().toast("删除常用命令失败", extractErrorMessage(err), "warn");
    }
  },

  upsertHighlightRule: async (keyword, tone, enabled = true, isRegex = false, id, options) => {
    try {
      const saved = await api.upsertHighlightRule(keyword, tone, enabled, isRegex, id, options);
      set((s) => {
        const exists = s.highlightRules.some((x) => x.id === saved.id);
        return {
          highlightRules: exists
            ? s.highlightRules.map((x) => (x.id === saved.id ? saved : x))
            : [...s.highlightRules, saved],
        };
      });
    } catch (err) {
      get().toast("保存高亮规则失败", extractErrorMessage(err), "warn");
    }
  },

  deleteHighlightRule: async (id) => {
    try {
      await api.deleteHighlightRule(id);
      set((s) => ({ highlightRules: s.highlightRules.filter((x) => x.id !== id) }));
    } catch (err) {
      get().toast("删除高亮规则失败", extractErrorMessage(err), "warn");
    }
  },

  resetDefaultHighlightRules: async () => {
    try {
      const rules = await api.resetDefaultHighlightRules();
      set({ highlightRules: rules });
      get().toast("已恢复默认高亮规则", "ERROR / WARN / INFO / DEBUG", "ok");
    } catch (err) {
      get().toast("恢复默认规则失败", extractErrorMessage(err), "warn");
    }
  },

  upsertBoardPreset: async (input) => {
    try {
      const saved = await api.upsertBoardPreset(input);
      set((s) => {
        const exists = s.boardPresets.some((p) => p.id === saved.id);
        const next = exists
          ? s.boardPresets.map((p) => (p.id === saved.id ? saved : p))
          : [...s.boardPresets, saved];
        next.sort(
          (a, b) =>
            a.sortOrder - b.sortOrder ||
            a.createdAt.localeCompare(b.createdAt) ||
            a.role.localeCompare(b.role),
        );
        return { boardPresets: next };
      });
      return saved;
    } catch (err) {
      get().toast("保存板卡预置失败", extractErrorMessage(err), "warn");
      return null;
    }
  },

  deleteBoardPreset: async (id) => {
    try {
      await api.deleteBoardPreset(id);
      set((s) => ({ boardPresets: s.boardPresets.filter((p) => p.id !== id) }));
    } catch (err) {
      get().toast("删除板卡预置失败", extractErrorMessage(err), "warn");
    }
  },

  reorderBoardPresets: async (ids) => {
    const reqSeq = ++boardPresetReorderSeq;
    const prev = get().boardPresets;
    const byId = new Map(prev.map((p) => [p.id, p]));
    const optimistic = ids
      .map((id, idx) => {
        const found = byId.get(id);
        return found ? { ...found, sortOrder: idx } : null;
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    if (optimistic.length === prev.length) {
      set({ boardPresets: optimistic });
    }
    try {
      const saved = await api.reorderBoardPresets(ids);
      if (reqSeq === boardPresetReorderSeq) {
        set({ boardPresets: saved });
      }
    } catch (err) {
      if (reqSeq === boardPresetReorderSeq) {
        set({ boardPresets: prev });
      }
      get().toast("调整预置顺序失败", extractErrorMessage(err), "warn");
    }
  },

  resetDefaultBoardPresets: async () => {
    const beforeCount = get().boardPresets.length;
    try {
      const list = await api.resetDefaultBoardPresets();
      set({ boardPresets: list });
      const added = Math.max(0, list.length - beforeCount);
      if (added > 0) {
        get().toast("已补回默认板卡预置", `新增 ${added} 项（Unitree / Orin / ERC）`, "ok");
      } else {
        get().toast("默认板卡预置均已存在", "未改动现有配置", "info");
      }
    } catch (err) {
      get().toast("恢复默认预置失败", extractErrorMessage(err), "warn");
    }
  },

  toggleExplorer: () =>
    set((s) =>
      s.fleetHubOpen
        ? { fleetHubOpen: false, explorerOpen: true }
        : { explorerOpen: !s.explorerOpen },
    ),
  setExplorerOpen: (open) => set({ explorerOpen: open }),
  setFleetHubOpen: (open) =>
    set((s) => ({
      fleetHubOpen: open,
      fileStudioOpen: open ? false : s.fileStudioOpen,
      fileStudioTarget: open ? null : s.fileStudioTarget,
    })),
  toggleFleetHub: () =>
    set((s) => {
      const next = !s.fleetHubOpen;
      return {
        fleetHubOpen: next,
        fileStudioOpen: next ? false : s.fileStudioOpen,
        fileStudioTarget: next ? null : s.fileStudioTarget,
      };
    }),
  setLayout: (patch) => set((s) => ({ layout: { ...s.layout, ...patch } })),
  setSettingsOpen: (open, tab) =>
    set((s) => {
      const nextTab = tab ?? s.settingsTab;
      const openingAbout = open && nextTab === "about";
      return {
        settingsOpen: open,
        settingsTab: nextTab,
        updateState: openingAbout
          ? { ...s.updateState, promptOpen: false }
          : s.updateState,
      };
    }),
  setDeviceModal: (modal) => set({ deviceModal: modal }),
  setBrowserPopoverOpen: (open) => set({ browserPopoverOpen: open }),
  setBrowserTunnelCount: (count) => set({ browserTunnelCount: count }),
  setDragPayload: (payload) => set({ dragPayload: payload }),

  checkForUpdates: async (opts) => {
    if (!isTauriRuntime()) return null;
    if (get().updateState.checking || get().updateState.downloading) {
      return get().updateState.result;
    }
    const attemptedAt = Date.now();
    set((s) => ({
      updateState: {
        ...s.updateState,
        checking: true,
        lastAttemptAt: attemptedAt,
        error: opts?.silent ? s.updateState.error : null,
      },
    }));
    try {
      const res = await api.checkForUpdates(opts?.source, opts?.customUrl);
      const finishedAt = Date.now();
      set((s) => {
        const isNewDiscovery =
          !s.updateState.result?.hasUpdate ||
          s.updateState.result.latestVersion !== res.latestVersion;
        const shouldOpenPrompt =
          res.hasUpdate &&
          isNewDiscovery &&
          shouldAutoOpenUpdatePrompt({
            hasUpdate: res.hasUpdate,
            latestVersion: res.latestVersion,
            dismissedVersion: s.updateState.dismissedVersion,
            settingsAboutOpen: s.settingsOpen && s.settingsTab === "about",
          });
        return {
          updateState: {
            ...s.updateState,
            checking: false,
            lastSuccessAt: finishedAt,
            result: res,
            error: null,
            readyToRestart: res.hasUpdate ? s.updateState.readyToRestart : false,
            promptOpen: res.hasUpdate
              ? s.updateState.promptOpen || shouldOpenPrompt
              : false,
          },
        };
      });
      return res;
    } catch (err) {
      const msg = extractErrorMessage(err);
      const failedAt = Date.now();
      set((s) => ({
        updateState: {
          ...s.updateState,
          checking: false,
          lastFailedAt: failedAt,
          error: opts?.silent ? s.updateState.error : msg,
        },
      }));
      return null;
    }
  },

  maybeAutoCheckForUpdates: async (reason) => {
    if (!isTauriRuntime()) return null;
    const state = get();
    const u = state.updateState;
    if (
      !shouldRunAutoUpdateCheck({
        enabled: state.prefs.updateAutoCheck !== false,
        checking: u.checking,
        downloading: u.downloading,
        readyToRestart: u.readyToRestart,
        reason,
        nowMs: Date.now(),
        lastAttemptAt: u.lastAttemptAt,
        lastSuccessAt: u.lastSuccessAt,
        lastFailedAt: u.lastFailedAt,
      })
    ) {
      return null;
    }
    return state.checkForUpdates({ silent: true });
  },

  startUpdateDownload: async () => {
    if (!isTauriRuntime() || get().updateState.downloading) return;
    set((s) => ({
      updateState: {
        ...s.updateState,
        downloading: true,
        error: null,
        downloadedPath: null,
        sha256Verified: false,
        progress: {
          phase: "downloading",
          downloadedBytes: 0,
          totalBytes: s.updateState.result?.assetSize ?? null,
          percent: 0,
          message: "正在准备下载更新…",
          filePath: null,
          sha256Verified: false,
        },
      },
    }));
    try {
      const done = await api.downloadAndInstallUpdate();
      set((s) => {
        const ready = done.phase === "readyToRestart" || s.updateState.readyToRestart;
        const settingsAboutOpen = s.settingsOpen && s.settingsTab === "about";
        return {
          updateState: {
            ...s.updateState,
            downloading: false,
            progress: done,
            readyToRestart: ready,
            downloadedPath: done.filePath ?? s.updateState.downloadedPath,
            sha256Verified: done.sha256Verified,
            promptOpen:
              (ready || done.phase === "downloaded") && !settingsAboutOpen
                ? true
                : s.updateState.promptOpen,
            error: null,
          },
        };
      });
      if (done.phase === "readyToRestart") {
        get().toast("更新已就绪", "点击重启应用即可切换到新版本", "ok");
      } else if (done.phase === "downloaded") {
        get().toast("安装包已下载", done.message, "ok");
      }
    } catch (err) {
      const msg = extractErrorMessage(err);
      const isCancelled = msg.includes("已取消");
      set((s) => ({
        updateState: {
          ...s.updateState,
          downloading: false,
          error: isCancelled ? null : msg,
          progress: isCancelled ? null : s.updateState.progress,
        },
      }));
      if (!isCancelled) {
        get().toast("更新失败", msg, "warn");
      }
    }
  },

  cancelUpdateDownload: async () => {
    if (!isTauriRuntime()) return;
    try {
      await api.cancelUpdateDownload();
    } catch {
      // ignore cancel errors
    }
  },

  openDownloadedUpdate: async (revealFolder = false) => {
    if (!isTauriRuntime()) return;
    try {
      await api.openDownloadedUpdate(revealFolder);
    } catch (err) {
      get().toast("打开安装包失败", extractErrorMessage(err), "warn");
    }
  },

  restartToApplyUpdate: async () => {
    if (!isTauriRuntime()) return;
    try {
      await api.restartToApplyUpdate();
    } catch (err) {
      get().toast("重启失败", extractErrorMessage(err), "warn");
    }
  },

  handleUpdateProgress: (ev) => {
    set((s) => {
      const ready = ev.phase === "readyToRestart" ? true : s.updateState.readyToRestart;
      const settingsAboutOpen = s.settingsOpen && s.settingsTab === "about";
      return {
        updateState: {
          ...s.updateState,
          downloading:
            ev.phase === "downloading" || ev.phase === "verifying" || ev.phase === "installing",
          readyToRestart: ready,
          downloadedPath: ev.filePath ?? s.updateState.downloadedPath,
          sha256Verified: ev.sha256Verified || s.updateState.sha256Verified,
          promptOpen:
            (ev.phase === "readyToRestart" || ev.phase === "downloaded") && !settingsAboutOpen
              ? true
              : s.updateState.promptOpen,
          progress: ev,
          error:
            ev.phase === "error"
              ? ev.message
              : ev.phase === "cancelled"
                ? null
                : s.updateState.error,
        },
      };
    });
  },

  openUpdatePrompt: () =>
    set((s) => ({
      updateState: { ...s.updateState, promptOpen: true },
    })),

  closeUpdatePrompt: () =>
    set((s) => ({
      updateState: { ...s.updateState, promptOpen: false },
    })),

  skipUpdateVersion: (version) => {
    const cleaned = version.trim();
    if (cleaned) {
      clientStorage.setDismissedUpdateVersion(cleaned);
    }
    set((s) => ({
      updateState: {
        ...s.updateState,
        dismissedVersion: cleaned || s.updateState.dismissedVersion,
        promptOpen: false,
      },
    }));
  },
});
