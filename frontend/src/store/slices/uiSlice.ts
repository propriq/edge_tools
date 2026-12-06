import { clientStorage } from "../../core/clientStorage";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { applyLogFontWeight, applyMonoFont, applyWindowAppearance } from "../../core/themes";
import { applyDockDensityToRoot } from "../../features/chrome/dockTelemetry";
import {
  DEFAULT_LAYOUT,
  DEFAULT_PREFS,
  uid,
  type UiSlice,
  type WorkbenchSliceCreator,
} from "../types";

export const createUiSlice: WorkbenchSliceCreator<UiSlice> = (set, get) => ({
  booted: false,
  tauriMode: isTauriRuntime(),
  appVersion: "0.2.0",
  platform: "macos",
  dataDir: "",
  logDir: "",
  renderMode: "",

  bookmarks: [],
  webShortcuts: [],
  snippets: [],
  highlightRules: [],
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
    const merged = { ...get().prefs, ...patch };
    applyWindowAppearance(merged);
    set({ prefs: merged });
    if (isTauriRuntime()) {
      try {
        const saved = await api.savePreferences(merged);
        set({ prefs: saved });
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
    } catch (err) {
      get().toast("保存书签失败", extractErrorMessage(err), "warn");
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
    })),
  toggleFleetHub: () =>
    set((s) => {
      const next = !s.fleetHubOpen;
      return {
        fleetHubOpen: next,
        fileStudioOpen: next ? false : s.fileStudioOpen,
      };
    }),
  setLayout: (patch) => set((s) => ({ layout: { ...s.layout, ...patch } })),
  setSettingsOpen: (open, tab) =>
    set((s) => ({ settingsOpen: open, settingsTab: tab ?? s.settingsTab })),
  setDeviceModal: (modal) => set({ deviceModal: modal }),
  setBrowserPopoverOpen: (open) => set({ browserPopoverOpen: open }),
  setBrowserTunnelCount: (count) => set({ browserTunnelCount: count }),
  setDragPayload: (payload) => set({ dragPayload: payload }),
});
