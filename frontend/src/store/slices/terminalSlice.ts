import * as clientStorage from "../../core/clientStorage";
import { api, isTauriRuntime } from "../../core/ipc";
import {
  collectLeaves,
  findLeaf,
  removeLeaf,
  setSplitRatio,
  splitLeaf,
  updateLeaf,
  type TermPaneLeaf,
} from "../../core/splitTree";
import { parseTerminalCommandSteps } from "../../core/terminalTemplates";
import {
  clearBootAutoDeviceId,
  emptyTermWorkspace,
  uid,
  type TerminalSlice,
  type TermTab,
  type WorkbenchSliceCreator,
} from "../types";

function isWindowsPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || "";
  return /win/i.test(raw);
}

export async function dispatchTerminalSteps(
  sids: string[],
  command: string,
  appendEnter: boolean,
  eol: "\n" | "\r" = "\n",
): Promise<void> {
  if (sids.length === 0 || !isTauriRuntime()) return;
  const steps = parseTerminalCommandSteps(command, appendEnter, eol);
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (step.kind === "wait") {
      await new Promise<void>((resolve) => window.setTimeout(resolve, step.ms));
      continue;
    }
    if (sids.length === 1) {
      await api.writeTerminal(sids[0], step.data).catch(() => {});
    } else {
      await api.broadcastTerminal(sids, step.data).catch(() => {});
    }
    if (i + 1 < steps.length && steps[i + 1]?.kind === "write") {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 35));
    }
  }
}

function clearTabActivity(tabs: TermTab[], tabId: string | null): TermTab[] {
  if (!tabId) return tabs;
  let changed = false;
  const next = tabs.map((t) => {
    if (t.id === tabId && t.hasActivity) {
      changed = true;
      return { ...t, hasActivity: false };
    }
    return t;
  });
  return changed ? next : tabs;
}

export const createTerminalSlice: WorkbenchSliceCreator<TerminalSlice> = (set, get) => ({
  termWorkspaces: {},
  termPinned: clientStorage.getTermPinned(),
  termPalette: { open: false },

  openTerminalPalette: (opts) => {
    const devId = get().activeDeviceId;
    if (!devId) return;
    const tw = get().termWorkspaces[devId];
    if (!tw || !tw.open) {
      get().openTerminalDrawer(devId);
    }
    set({
      termPalette: {
        open: true,
        draftCommand: opts?.draftCommand,
        draftMode: opts?.draftMode ?? "search",
        focusSnippetId: opts?.focusSnippetId,
        autoConfirm: opts?.autoConfirm,
        targetDeviceId: opts?.targetDeviceId,
      },
    });
  },

  closeTerminalPalette: () => {
    set({ termPalette: { open: false } });
  },

  toggleTerminal: (devId) => {
    const id = devId || get().activeDeviceId;
    if (!id) return;
    const tw = get().termWorkspaces[id] || emptyTermWorkspace();
    if (!tw.open && tw.tabs.length === 0) {
      get().createTerminalTab(id);
      return;
    }
    const nextOpen = !tw.open;
    set((s) => ({
      termPalette: nextOpen ? s.termPalette : { open: false },
      termWorkspaces: {
        ...s.termWorkspaces,
        [id]: {
          ...tw,
          open: nextOpen,
          max: nextOpen ? tw.max : false,
          tabs: nextOpen ? clearTabActivity(tw.tabs, tw.activeTabId) : tw.tabs,
        },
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
        [id]: {
          ...tw,
          open: true,
          tabs: clearTabActivity(tw.tabs, tw.activeTabId),
        },
      },
    }));
  },

  closeTerminalDrawer: (devId) => {
    const id = devId || get().activeDeviceId;
    if (!id) return;
    const tw = get().termWorkspaces[id];
    if (!tw || !tw.open) {
      if (get().termPalette.open) set({ termPalette: { open: false } });
      return;
    }
    set((s) => ({
      termPalette: { open: false },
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
        termPalette: { open: false },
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

  createTerminalTab: (ownerDeviceId, cwd, options) => {
    clearBootAutoDeviceId();
    const paneDeviceId = options?.paneDeviceId || ownerDeviceId;
    get().recordRecentDevice(ownerDeviceId);
    set((s) => {
      const tw = s.termWorkspaces[ownerDeviceId] || emptyTermWorkspace();
      const seq = tw.seq + 1;
      const paneId = uid("tpane");
      const tabId = uid("ttab");
      const defaultTitle = seq === 1 ? "shell" : `shell ${seq}`;
      const title = options?.title?.trim() || defaultTitle;
      const leaf: TermPaneLeaf = {
        type: "leaf",
        id: paneId,
        deviceId: paneDeviceId,
        sessionId: null,
        title,
        cwd,
        initCmd: options?.initCmd?.trim() || undefined,
        skipDeviceInit: options?.skipDeviceInit,
        hasOpenedOnce: false,
        initCmdConsumed: false,
        pendingCommand: options?.pendingCommand,
      };
      const tab: TermTab = {
        id: tabId,
        title,
        root: leaf,
        focusPaneId: paneId,
        zoomedPaneId: null,
        hasActivity: false,
      };
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [ownerDeviceId]: {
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
        termWorkspaces: {
          ...s.termWorkspaces,
          [deviceId]: {
            ...tw,
            activeTabId: tabId,
            tabs: clearTabActivity(tw.tabs, tabId),
          },
        },
      };
    });
  },

  renameTerminalTab: (deviceId, tabId, title) => {
    const cleaned = title.trim();
    if (!cleaned) return;
    set((s) => {
      const tw = s.termWorkspaces[deviceId];
      if (!tw) return s;
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [deviceId]: {
            ...tw,
            tabs: tw.tabs.map((t) => (t.id === tabId ? { ...t, title: cleaned } : t)),
          },
        },
      };
    });
  },

  reorderTerminalTab: (deviceId, fromIdx, toIdx) => {
    if (fromIdx === toIdx) return;
    set((s) => {
      const tw = s.termWorkspaces[deviceId];
      if (!tw) return s;
      if (fromIdx < 0 || fromIdx >= tw.tabs.length || toIdx < 0 || toIdx >= tw.tabs.length) {
        return s;
      }
      const nextTabs = [...tw.tabs];
      const [moved] = nextTabs.splice(fromIdx, 1);
      nextTabs.splice(toIdx, 0, moved);
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [deviceId]: { ...tw, tabs: nextTabs },
        },
      };
    });
  },

  duplicateTerminalTab: (ownerDeviceId, tabId) => {
    const tw = get().termWorkspaces[ownerDeviceId];
    const source = tw?.tabs.find((t) => t.id === tabId);
    if (!source) {
      get().createTerminalTab(ownerDeviceId);
      return;
    }
    const focusLeaf = findLeaf(source.root, source.focusPaneId) || collectLeaves(source.root)[0];
    get().createTerminalTab(ownerDeviceId, focusLeaf?.cwd, {
      paneDeviceId: focusLeaf?.deviceId || ownerDeviceId,
      title: source.title,
      initCmd: focusLeaf?.initCmd,
      skipDeviceInit: focusLeaf?.skipDeviceInit,
    });
  },

  closeOtherTerminalTabs: (deviceId, keepTabId) => {
    const tw = get().termWorkspaces[deviceId];
    if (!tw) return;
    for (const tab of tw.tabs) {
      if (tab.id === keepTabId) continue;
      for (const leaf of collectLeaves(tab.root)) {
        if (isTauriRuntime()) {
          void api.closeTerminal(leaf.sessionId, leaf.id, true).catch(() => {});
        }
      }
    }
    const kept = clearTabActivity(
      tw.tabs.filter((t) => t.id === keepTabId),
      keepTabId,
    );
    set((s) => ({
      termWorkspaces: {
        ...s.termWorkspaces,
        [deviceId]: {
          ...tw,
          tabs: kept,
          activeTabId: kept[0]?.id ?? null,
          open: kept.length > 0 ? tw.open : false,
          max: kept.length > 0 ? tw.max : false,
        },
      },
    }));
  },

  markTerminalTabActivity: (deviceId, tabId) => {
    set((s) => {
      const tw = s.termWorkspaces[deviceId];
      if (!tw) return s;
      // Only mark tabs that are genuinely not currently visible to the user
      if (s.activeDeviceId === deviceId && tw.open && tw.activeTabId === tabId) return s;
      const target = tw.tabs.find((t) => t.id === tabId);
      if (!target || target.hasActivity) return s;
      return {
        termWorkspaces: {
          ...s.termWorkspaces,
          [deviceId]: {
            ...tw,
            tabs: tw.tabs.map((t) => (t.id === tabId ? { ...t, hasActivity: true } : t)),
          },
        },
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
    const rawNextTabs = tw.tabs.filter((t) => t.id !== tabId);
    const nextActiveId =
      tw.activeTabId === tabId ? rawNextTabs[rawNextTabs.length - 1]?.id ?? null : tw.activeTabId;
    const nextTabs = clearTabActivity(rawNextTabs, nextActiveId);
    const nextActiveTab = nextTabs.find((t) => t.id === nextActiveId);
    const nextBroadcast =
      tw.broadcast && nextActiveTab ? collectLeaves(nextActiveTab.root).length > 1 : false;

    set((s) => ({
      termPalette: nextTabs.length > 0 ? s.termPalette : { open: false },
      termWorkspaces: {
        ...s.termWorkspaces,
        [deviceId]: {
          ...tw,
          tabs: nextTabs,
          activeTabId: nextActiveId,
          open: nextTabs.length > 0 ? tw.open : false,
          max: nextTabs.length > 0 ? tw.max : false,
          broadcast: nextBroadcast,
        },
      },
    }));
  },

  splitTerminalPane: (ownerDeviceId, tabId, targetPaneId, quadrant, paneDeviceId, cwd, options) => {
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
        title: options?.title?.trim() || `shell ${seq}`,
        cwd,
        initCmd: options?.initCmd?.trim() || undefined,
        skipDeviceInit: options?.skipDeviceInit,
        hasOpenedOnce: false,
        initCmdConsumed: false,
        pendingCommand: options?.pendingCommand,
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
          broadcast: remaining.length > 1 ? tw.broadcast : false,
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

  markPaneOpened: (ownerDeviceId, tabId, paneId) => {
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
                    root: updateLeaf(t.root, paneId, (leaf) => ({
                      ...leaf,
                      hasOpenedOnce: true,
                      initCmdConsumed: true,
                    })),
                  }
                : t,
            ),
          },
        },
      };
    });
  },

  consumePanePendingCommand: (ownerDeviceId, tabId, paneId) => {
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
                    root: updateLeaf(t.root, paneId, (leaf) =>
                      leaf.pendingCommand ? { ...leaf, pendingCommand: undefined } : leaf,
                    ),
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

  sendSnippetToTerminal: (ownerDeviceId, command, options) => {
    const cleaned = command.replace(/\r\n/g, "\n").trim();
    if (!cleaned) return;
    const mode = options?.mode ?? "run";

    let tw = get().termWorkspaces[ownerDeviceId];
    const currentTab = tw?.tabs.find((t) => t.id === tw?.activeTabId) || tw?.tabs[0];
    const currentFocusLeaf = currentTab
      ? findLeaf(currentTab.root, currentTab.focusPaneId) || collectLeaves(currentTab.root)[0]
      : null;
    const targetDeviceId =
      options?.targetDeviceId || currentFocusLeaf?.deviceId || ownerDeviceId;

    clientStorage.recordTermRecentCommand(
      targetDeviceId,
      cleaned,
      options?.recordLabel || options?.title,
    );

    if (mode === "new_tab") {
      get().createTerminalTab(ownerDeviceId, options?.cwd, {
        paneDeviceId: targetDeviceId,
        title: options?.title,
        initCmd: cleaned,
        skipDeviceInit: options?.skipDeviceInit,
      });
      return;
    }

    if (mode === "split_right") {
      if (!tw || !currentTab || !currentFocusLeaf) {
        get().createTerminalTab(ownerDeviceId, options?.cwd, {
          paneDeviceId: targetDeviceId,
          title: options?.title,
          initCmd: cleaned,
          skipDeviceInit: options?.skipDeviceInit,
        });
        return;
      }
      get().splitTerminalPane(
        ownerDeviceId,
        currentTab.id,
        currentFocusLeaf.id,
        "right",
        targetDeviceId,
        options?.cwd,
        {
          title: options?.title,
          initCmd: cleaned,
          skipDeviceInit: options?.skipDeviceInit,
        },
      );
      return;
    }

    const appendEnter = mode !== "insert";
    if (!tw || !tw.activeTabId || !currentTab) {
      get().createTerminalTab(ownerDeviceId, options?.cwd, {
        paneDeviceId: targetDeviceId,
        title: options?.title,
        skipDeviceInit: options?.skipDeviceInit,
        pendingCommand: { command: cleaned, appendEnter },
      });
      return;
    }
    if (!tw.open) {
      get().openTerminalDrawer(ownerDeviceId);
      tw = get().termWorkspaces[ownerDeviceId];
    }
    const tab = tw?.tabs.find((t) => t.id === tw.activeTabId) || tw?.tabs[0];
    if (!tw || !tab) return;

    const leaves = collectLeaves(tab.root);
    const winHost = isWindowsPlatform();
    const devices = get().devices;
    const resolveEol = (devId: string): "\n" | "\r" => {
      if (!winHost) return "\n";
      const dev = devices.find((d) => d.id === devId);
      return dev?.kind === "local" ? "\r" : "\n";
    };

    if (tw.broadcast && leaves.length > 1) {
      const liveSids = leaves.map((l) => l.sessionId).filter((x): x is string => Boolean(x));
      if (liveSids.length > 0) {
        void dispatchTerminalSteps(liveSids, cleaned, appendEnter, resolveEol(targetDeviceId));
        return;
      }
    } else {
      const active = leaves.find((l) => l.id === tab.focusPaneId) || leaves[0];
      if (active?.sessionId) {
        void dispatchTerminalSteps(
          [active.sessionId],
          cleaned,
          appendEnter,
          resolveEol(active.deviceId),
        );
        return;
      }
      if (active) {
        const phase = get().runtimes[active.deviceId]?.phase.phase;
        if (phase === "offline") {
          get().toast("终端未连接", "请等待设备重连或点击重新打开会话后再发送", "warn");
          return;
        }
        // Session is still opening/handshaking (e.g. drawer just opened via ⌘J):
        // queue on leaf so XtermPane dispatches immediately once hydrated.
        set((s) => {
          const latestTw = s.termWorkspaces[ownerDeviceId];
          if (!latestTw) return s;
          return {
            termWorkspaces: {
              ...s.termWorkspaces,
              [ownerDeviceId]: {
                ...latestTw,
                tabs: latestTw.tabs.map((t) =>
                  t.id === tab.id
                    ? {
                        ...t,
                        root: updateLeaf(t.root, active.id, (leaf) => ({
                          ...leaf,
                          pendingCommand: { command: cleaned, appendEnter },
                        })),
                      }
                    : t,
                ),
              },
            },
          };
        });
        return;
      }
    }

    get().toast("终端会话尚未就绪", "请稍候重试或重新打开会话", "info");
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
      termPalette: { open: false },
      termWorkspaces: {
        ...s.termWorkspaces,
        [ownerDeviceId]: emptyTermWorkspace(),
      },
    }));
  },
});
