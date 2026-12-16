import * as clientStorage from "../../core/clientStorage";
import { api, isTauriRuntime } from "../../core/ipc";
import {
  collectLeaves,
  removeLeaf,
  setSplitRatio,
  splitLeaf,
  updateLeaf,
  type TermPaneLeaf,
} from "../../core/splitTree";
import {
  clearBootAutoDeviceId,
  emptyTermWorkspace,
  uid,
  type TerminalSlice,
  type TermTab,
  type WorkbenchSliceCreator,
} from "../types";

export const createTerminalSlice: WorkbenchSliceCreator<TerminalSlice> = (set, get) => ({
  termWorkspaces: {},
  termPinned: clientStorage.getTermPinned(),

  toggleTerminal: (devId) => {
    const id = devId || get().activeDeviceId;
    if (!id) return;
    const tw = get().termWorkspaces[id] || emptyTermWorkspace();
    if (!tw.open && tw.tabs.length === 0) {
      get().createTerminalTab(id);
      return;
    }
    set((s) => ({
      termWorkspaces: {
        ...s.termWorkspaces,
        [id]: { ...tw, open: !tw.open, max: !tw.open ? tw.max : false },
      },
    }));
  },

  openTerminalDrawer: (devId) => {
    const id = devId || get().activeDeviceId;
    if (!id) return;
    const tw = get().termWorkspaces[id] || emptyTermWorkspace();
    if (tw.open) return;
    if (tw.tabs.length === 0) {
      get().createTerminalTab(id);
      return;
    }
    set((s) => ({
      termWorkspaces: {
        ...s.termWorkspaces,
        [id]: { ...tw, open: true },
      },
    }));
  },

  closeTerminalDrawer: (devId) => {
    const id = devId || get().activeDeviceId;
    if (!id) return;
    const tw = get().termWorkspaces[id];
    if (!tw || !tw.open) return;
    set((s) => ({
      termWorkspaces: {
        ...s.termWorkspaces,
        [id]: { ...tw, open: false, max: false },
      },
    }));
  },

  setTerminalPinned: (pinned) => {
    clientStorage.setTermPinned(pinned);
    set({ termPinned: pinned });
  },

  openTerminalAtDir: (deviceId, cwd) => {
    if (get().activeDeviceId !== deviceId) {
      set((s) => ({
        activeDeviceId: deviceId,
        fileStudioTarget:
          s.fileStudioTarget && s.fileStudioTarget.deviceId !== deviceId
            ? null
            : s.fileStudioTarget,
      }));
    }
    get().createTerminalTab(deviceId, cwd);
  },

  setTerminalMax: (deviceId, max) => {
    set((s) => {
      const tw = s.termWorkspaces[deviceId] || emptyTermWorkspace();
      return {
        termWorkspaces: { ...s.termWorkspaces, [deviceId]: { ...tw, open: true, max } },
      };
    });
  },

  setTerminalDockPos: (pos) => {
    set((s) => ({ layout: { ...s.layout, dockPos: pos } }));
  },

  createTerminalTab: (deviceId, cwd) => {
    clearBootAutoDeviceId();
    get().recordRecentDevice(deviceId);
    set((s) => {
      const tw = s.termWorkspaces[deviceId] || emptyTermWorkspace();
      const seq = tw.seq + 1;
      const paneId = uid("tpane");
      const tabId = uid("ttab");
      const title = seq === 1 ? "shell" : `shell ${seq}`;
      const leaf: TermPaneLeaf = {
        type: "leaf",
        id: paneId,
        deviceId,
        sessionId: null,
        title,
        cwd,
      };
      const tab: TermTab = {
        id: tabId,
        title,
        root: leaf,
        focusPaneId: paneId,
        zoomedPaneId: null,
      };
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [deviceId]: {
            ...tw,
            open: true,
            seq,
            tabs: [...tw.tabs, tab],
            activeTabId: tabId,
          },
        },
      };
    });
  },

  selectTerminalTab: (deviceId, tabId) => {
    set((s) => {
      const tw = s.termWorkspaces[deviceId];
      if (!tw) return s;
      return {
        termWorkspaces: { ...s.termWorkspaces, [deviceId]: { ...tw, activeTabId: tabId } },
      };
    });
  },

  closeTerminalTab: (deviceId, tabId) => {
    const tw = get().termWorkspaces[deviceId];
    if (!tw) return;
    const target = tw.tabs.find((t) => t.id === tabId);
    if (target) {
      for (const leaf of collectLeaves(target.root)) {
        if (isTauriRuntime()) {
          void api.closeTerminal(leaf.sessionId, leaf.id, true).catch(() => {});
        }
      }
    }
    const nextTabs = tw.tabs.filter((t) => t.id !== tabId);
    set((s) => ({
      termWorkspaces: {
        ...s.termWorkspaces,
        [deviceId]: {
          ...tw,
          tabs: nextTabs,
          activeTabId:
            tw.activeTabId === tabId ? nextTabs[nextTabs.length - 1]?.id ?? null : tw.activeTabId,
          open: nextTabs.length > 0 ? tw.open : false,
          max: nextTabs.length > 0 ? tw.max : false,
        },
      },
    }));
  },

  splitTerminalPane: (ownerDeviceId, tabId, targetPaneId, quadrant, paneDeviceId, cwd) => {
    set((s) => {
      const tw = s.termWorkspaces[ownerDeviceId];
      if (!tw) return s;
      const seq = tw.seq + 1;
      const newPaneId = uid("tpane");
      const newLeaf: TermPaneLeaf = {
        type: "leaf",
        id: newPaneId,
        deviceId: paneDeviceId,
        sessionId: null,
        title: `shell ${seq}`,
        cwd,
      };
      const tabs = tw.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        return {
          ...tab,
          root: splitLeaf(tab.root, targetPaneId, quadrant, newLeaf, uid("tsplit")),
          focusPaneId: newPaneId,
          zoomedPaneId: null,
        };
      });
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [ownerDeviceId]: { ...tw, seq, tabs, open: true },
        },
      };
    });
  },

  closeTerminalPane: (ownerDeviceId, tabId, paneId) => {
    const tw = get().termWorkspaces[ownerDeviceId];
    if (!tw) return;
    const tab = tw.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const leaf = collectLeaves(tab.root).find((l) => l.id === paneId);
    if (leaf && isTauriRuntime()) {
      void api.closeTerminal(leaf.sessionId, leaf.id, true).catch(() => {});
    }
    const nextRoot = removeLeaf(tab.root, paneId);
    if (!nextRoot) {
      get().closeTerminalTab(ownerDeviceId, tabId);
      return;
    }
    const remaining = collectLeaves(nextRoot);
    set((s) => ({
      termWorkspaces: {
        ...s.termWorkspaces,
        [ownerDeviceId]: {
          ...tw,
          tabs: tw.tabs.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  root: nextRoot,
                  focusPaneId:
                    t.focusPaneId === paneId ? remaining[0]?.id ?? "" : t.focusPaneId,
                  zoomedPaneId: t.zoomedPaneId === paneId ? null : t.zoomedPaneId,
                }
              : t,
          ),
        },
      },
    }));
  },

  focusTerminalPane: (ownerDeviceId, tabId, paneId) => {
    set((s) => {
      const tw = s.termWorkspaces[ownerDeviceId];
      if (!tw) return s;
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [ownerDeviceId]: {
            ...tw,
            tabs: tw.tabs.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    focusPaneId: paneId,
                    zoomedPaneId:
                      t.zoomedPaneId && t.zoomedPaneId !== paneId ? null : t.zoomedPaneId,
                  }
                : t,
            ),
          },
        },
      };
    });
  },

  toggleZoomTerminalPane: (ownerDeviceId, tabId, paneId) => {
    set((s) => {
      const tw = s.termWorkspaces[ownerDeviceId];
      if (!tw) return s;
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [ownerDeviceId]: {
            ...tw,
            tabs: tw.tabs.map((t) =>
              t.id === tabId
                ? { ...t, zoomedPaneId: t.zoomedPaneId === paneId ? null : paneId }
                : t,
            ),
          },
        },
      };
    });
  },

  setTerminalSplitRatio: (ownerDeviceId, tabId, splitId, ratio) => {
    set((s) => {
      const tw = s.termWorkspaces[ownerDeviceId];
      if (!tw) return s;
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [ownerDeviceId]: {
            ...tw,
            tabs: tw.tabs.map((t) =>
              t.id === tabId ? { ...t, root: setSplitRatio(t.root, splitId, ratio) } : t,
            ),
          },
        },
      };
    });
  },

  bindPaneSession: (ownerDeviceId, tabId, paneId, sessionId) => {
    set((s) => {
      const tw = s.termWorkspaces[ownerDeviceId];
      if (!tw) return s;
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [ownerDeviceId]: {
            ...tw,
            tabs: tw.tabs.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    root: updateLeaf(t.root, paneId, (leaf) => ({ ...leaf, sessionId })),
                  }
                : t,
            ),
          },
        },
      };
    });
  },

  toggleTerminalBroadcast: (ownerDeviceId) => {
    set((s) => {
      const tw = s.termWorkspaces[ownerDeviceId];
      if (!tw) return s;
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [ownerDeviceId]: { ...tw, broadcast: !tw.broadcast },
        },
      };
    });
  },

  sendSnippetToTerminal: (ownerDeviceId, command) => {
    const tw = get().termWorkspaces[ownerDeviceId];
    if (!tw || !tw.activeTabId) return;
    const tab = tw.tabs.find((t) => t.id === tw.activeTabId);
    if (!tab) return;
    const payload = command.endsWith("\n") ? command : `${command}\n`;
    const leaves = collectLeaves(tab.root);
    if (tw.broadcast) {
      const sids = leaves.map((l) => l.sessionId).filter((x): x is string => Boolean(x));
      if (sids.length && isTauriRuntime()) void api.broadcastTerminal(sids, payload);
    } else {
      const active = leaves.find((l) => l.id === tab.focusPaneId) || leaves[0];
      if (active?.sessionId && isTauriRuntime()) void api.writeTerminal(active.sessionId, payload);
    }
  },

  closeAllTerminals: (ownerDeviceId) => {
    const tw = get().termWorkspaces[ownerDeviceId];
    if (!tw) return;
    for (const tab of tw.tabs) {
      for (const leaf of collectLeaves(tab.root)) {
        if (isTauriRuntime()) {
          void api.closeTerminal(leaf.sessionId, leaf.id, true).catch(() => {});
        }
      }
    }
    set((s) => ({
      termWorkspaces: {
        ...s.termWorkspaces,
        [ownerDeviceId]: emptyTermWorkspace(),
      },
    }));
  },
});
