import type { StateCreator } from "zustand";
import type { DockDensity, LogFontWeight } from "../core/clientStorage";
import type { DropQuadrant, TermNode } from "../core/splitTree";
import type {
  AppPreferences,
  Bookmark,
  CreateDeviceInput,
  DeviceGroup,
  DeviceOrderItem,
  DeviceRecord,
  DeviceRuntimeSnapshot,
  FileEndpoint,
  FileEntry,
  HighlightRule,
  HighlightTone,
  LogChunkEvent,
  LogStreamStatusEvent,
  LogTreeResponse,
  RuntimePoolStats,
  TerminalSnippet,
  TransferJob,
  UpdateDeviceInput,
  UpsertRouteInput,
} from "../core/types";

// ---------------------------------------------------------------------------
// Shared Store Data Types
// ---------------------------------------------------------------------------

export interface LogTabMeta {
  key: string; // `${deviceId}|${date}|${path}`
  deviceId: string;
  date: string;
  name: string;
  path: string;
  isGz: boolean;
}

export interface LogPaneState {
  id: string;
  tabs: LogTabMeta[];
  activeKey: string | null;
}

export interface DayWorkspace {
  panes: LogPaneState[];
  focusPaneIdx: number;
}

export interface DeviceWorkspace {
  activeDate: string;
  /**
   * When true (default), log tree refreshes automatically advance `activeDate`
   * whenever a newer log date appears (e.g. returning the next day).
   */
  followLatestDate: boolean;
  /** Local calendar date (`YYYY-MM-DD`) when the user manually pinned a historical date */
  datePinnedOn?: string;
  days: Record<string, DayWorkspace>;
  logTree: LogTreeResponse | null;
  logTreeLoading: boolean;
  logTreeError: string | null;
  logRootPath?: string;
  expandedDates: Record<string, boolean>;
  explorerMode: "logs" | "dir";
  explorerDirPath: string;
  explorerEntries: FileEntry[];
  explorerDirLoading: boolean;
  explorerDirError?: string | null;
}

export interface LogBuffer {
  lines: string[];
  startOffset: number;
  byteOffset: number;
  totalBytes: number;
  connEpoch: number;
  isGz: boolean;
  loading: boolean;
  loadingEarlier?: boolean;
  error: string | null;
  truncatedBefore: boolean;
  lastUpdatedAt: string | null;
  lastAccessedAt: number;
  /** Expanded per-tab line cap when the user explicitly loads earlier history */
  expandedCap?: number;
  /** True when background idle sweeper compacted this buffer to a lightweight tail snapshot */
  compacted?: boolean;
  /** Live lines buffered ONLY when a file rotation/truncate happens while viewport is paused */
  pendingLines?: string[];
  /** True if the underlying file rotated/truncated while viewport was paused */
  pendingReset?: boolean;
  /** True if `pendingLines` exceeded the line cap while paused */
  pendingTruncatedBefore?: boolean;
  /** Monotonic sequence incremented if extreme paused hard-cap trimmed old lines off the head */
  headTrimSeq?: number;
  /** Number of head lines trimmed in the latest `headTrimSeq` event (for scrollTop compensation) */
  headTrimCount?: number;
  /** Monotonic base sequence of `lines[0]` so virtualizer item keys survive head trimming */
  baseLineSeq?: number;
}

export interface LogTabViewState {
  follow: boolean;
  unseen: number;
  query: string;
  matchIdx: number;
  filterOnly: boolean;
  wrap: boolean;
}

export interface TermTab {
  id: string;
  title: string;
  root: TermNode;
  focusPaneId: string;
  zoomedPaneId: string | null;
  hasActivity?: boolean;
}

export interface TerminalPaletteState {
  open: boolean;
  draftCommand?: string;
  draftMode?: "search" | "create";
  focusSnippetId?: string;
  autoConfirm?: boolean;
  targetDeviceId?: string;
}

export interface CreateTerminalOptions {
  title?: string;
  paneDeviceId?: string;
  initCmd?: string;
  skipDeviceInit?: boolean;
  pendingCommand?: import("../core/splitTree").PendingTerminalCommand;
}

export interface SendSnippetOptions {
  mode?: import("../core/types").SnippetExecMode;
  title?: string;
  cwd?: string;
  skipDeviceInit?: boolean;
  recordLabel?: string;
  targetDeviceId?: string;
}

export interface DeviceTermWorkspace {
  open: boolean;
  max: boolean;
  tabs: TermTab[];
  activeTabId: string | null;
  seq: number;
  broadcast: boolean;
}

export interface EditorTarget {
  endpoint: FileEndpoint;
  deviceName: string;
  path: string;
}

export interface ToastItem {
  id: string;
  title: string;
  detail?: string;
  tone?: "info" | "ok" | "warn";
}

export interface WorkbenchLayout {
  devicesW: number;
  explorerW: number;
  splitRatio: number;
  splitDir: "horizontal" | "vertical";
  dockPos: "bottom" | "right";
  dockSize: number;
}

export interface DeviceModalState {
  open: boolean;
  editId?: string;
  cloneFromId?: string;
  defaultGroupId?: string;
  defaultJumpDeviceId?: string;
  defaultHostDeviceId?: string;
  defaultBoardRole?: string;
  defaultName?: string;
  defaultHost?: string;
  defaultPort?: number;
  defaultUsername?: string;
  defaultPassword?: string;
  defaultLogRoot?: string;
  defaultDefaultDir?: string;
  openRoutes?: boolean;
  openAdvanced?: boolean;
  openTerminalInit?: boolean;
}

export type DragPayload =
  | { kind: "device"; deviceId: string }
  | { kind: "log"; tab: LogTabMeta }
  | { kind: "term-tab"; tabId: string; fromDeviceId: string }
  | { kind: "term-pane"; paneId: string; tabId: string; fromDeviceId: string };

// ---------------------------------------------------------------------------
// Defaults & Shared Helpers
// ---------------------------------------------------------------------------

export const DEFAULT_PREFS: AppPreferences = {
  uiTheme: "warm-light",
  termTheme: "follow",
  fontSize: 12,
  defaultWrap: false,
  groupByDay: true,
  showSnippets: true,
  termDefaultDock: "bottom",
  maxLogLines: 10000,
  autoReconnect: true,
  safeIpEdit: true,
  maxWarmDevices: 3,
  warmIdleTimeoutSecs: 300,
  terminalIdleTimeoutSecs: 3600,
  keepaliveIntervalSecs: 5,
  updateSource: "auto",
  updateCustomUrl: "",
  updateAutoCheck: true,
};

export interface AppUpdateState {
  checking: boolean;
  downloading: boolean;
  readyToRestart: boolean;
  downloadedPath: string | null;
  sha256Verified: boolean;
  promptOpen: boolean;
  dismissedVersion: string | null;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastFailedAt: number | null;
  result: import("../core/types").UpdateCheckResult | null;
  progress: import("../core/types").UpdateProgressEvent | null;
  error: string | null;
}

export const DEFAULT_UPDATE_STATE: AppUpdateState = {
  checking: false,
  downloading: false,
  readyToRestart: false,
  downloadedPath: null,
  sha256Verified: false,
  promptOpen: false,
  dismissedVersion: null,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastFailedAt: null,
  result: null,
  progress: null,
  error: null,
};

export const DEFAULT_POOL_STATS: RuntimePoolStats = {
  activeCount: 0,
  warmCount: 0,
  maxWarmDevices: 3,
  coolCount: 0,
  reconnectingCount: 0,
  offlineCount: 0,
};

export const DEFAULT_LAYOUT: WorkbenchLayout = {
  devicesW: 248,
  explorerW: 248,
  splitRatio: 0.5,
  splitDir: "horizontal",
  dockPos: "bottom",
  dockSize: 260,
};

export function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

let uidSeq = 1;
export function uid(prefix: string): string {
  uidSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${uidSeq}`;
}

export function makeLogKey(deviceId: string, date: string, path: string): string {
  return `${deviceId}|${date}|${path}`;
}

export function makeLogViewKey(tabKey: string, paneIdx: number): string {
  return paneIdx === 0 ? tabKey : `${tabKey}@@p${paneIdx}`;
}

export function baseStreamKeyFromViewKey(viewKey: string): string {
  const idx = viewKey.lastIndexOf("@@p");
  if (idx > 0 && /^\d+$/.test(viewKey.slice(idx + 3))) {
    return viewKey.slice(0, idx);
  }
  return viewKey;
}

export function emptyDeviceWorkspace(defaultDir = "~/workspace"): DeviceWorkspace {
  const today = todayIso();
  return {
    activeDate: today,
    followLatestDate: true,
    days: {
      [today]: {
        panes: [{ id: uid("lpane"), tabs: [], activeKey: null }],
        focusPaneIdx: 0,
      },
    },
    logTree: null,
    logTreeLoading: false,
    logTreeError: null,
    expandedDates: { [today]: true },
    explorerMode: "logs",
    explorerDirPath: defaultDir,
    explorerEntries: [],
    explorerDirLoading: false,
    explorerDirError: null,
  };
}

export function emptyTermWorkspace(): DeviceTermWorkspace {
  return {
    open: false,
    max: false,
    tabs: [],
    activeTabId: null,
    seq: 0,
    broadcast: false,
  };
}

/**
 * Tracks the device auto-focused during initial app boot so passive boot
 * connection/log opens do not pollute the user's "最近" device list.
 */
let bootAutoDeviceId: string | null = null;

export function getBootAutoDeviceId(): string | null {
  return bootAutoDeviceId;
}

export function setBootAutoDeviceId(deviceId: string | null): void {
  bootAutoDeviceId = deviceId;
}

export function clearBootAutoDeviceId(): void {
  bootAutoDeviceId = null;
}

// ---------------------------------------------------------------------------
// Domain Slice Interfaces
// ---------------------------------------------------------------------------

export interface DeviceSlice {
  groups: DeviceGroup[];
  devices: DeviceRecord[];
  runtimes: Record<string, DeviceRuntimeSnapshot>;
  poolStats: RuntimePoolStats;
  activeDeviceId: string | null;
  recentDeviceIds: string[];
  dockTabOrder: string[];

  reloadInventory: () => Promise<void>;
  selectDevice: (deviceId: string, options?: { fromBoot?: boolean }) => Promise<void>;
  recordRecentDevice: (deviceId: string) => void;
  setDockTabOrder: (ids: string[]) => void;
  dismissDockTab: (deviceId: string) => void;
  dismissOtherDockTabs: (keepDeviceId?: string | null) => void;
  retryDevice: (deviceId: string) => Promise<void>;
  disconnectDevice: (deviceId: string) => Promise<void>;
  createGroup: (name: string) => Promise<void>;
  renameGroup: (id: string, name: string) => Promise<void>;
  deleteGroup: (id: string) => Promise<void>;
  createDevice: (input: CreateDeviceInput) => Promise<DeviceRecord | null>;
  updateDevice: (id: string, input: UpdateDeviceInput, reconnect?: boolean) => Promise<void>;
  deleteDevice: (id: string) => Promise<void>;
  batchUpdateDevices: (ids: string[], input: UpdateDeviceInput) => Promise<void>;
  reorderDevices: (items: DeviceOrderItem[]) => Promise<void>;
  upsertRoute: (input: UpsertRouteInput) => Promise<DeviceRecord | null>;
  activateRoute: (deviceId: string, routeId: string) => Promise<void>;
  deleteRoute: (deviceId: string, routeId: string) => Promise<void>;
}

export interface LogSlice {
  workspaces: Record<string, DeviceWorkspace>;
  logBuffers: Record<string, LogBuffer>;
  logViews: Record<string, LogTabViewState>;
  activeLogStreams: Record<string, { deviceId: string; path: string }>;
  logStreamStates: Record<string, LogStreamStatusEvent>;

  refreshLogTree: (deviceId: string, overrideRoot?: string) => Promise<void>;
  browseExplorerDir: (deviceId: string, path: string) => Promise<void>;
  setExplorerMode: (deviceId: string, mode: "logs" | "dir", path?: string) => Promise<void>;
  toggleDateExpand: (deviceId: string, date: string) => void;
  selectDayWorkspace: (
    deviceId: string,
    date: string,
    options?: { followLatest?: boolean },
  ) => void;
  jumpToLatestLogDate: (deviceId: string) => Promise<void>;
  openLogTab: (
    tab: LogTabMeta,
    options?: {
      targetPaneIdx?: number;
      splitCompare?: boolean;
      ownerDeviceId?: string;
      moveFromPaneIdx?: number;
    },
  ) => Promise<void>;
  loadEarlierLog: (tab: LogTabMeta, chunkBytes?: number) => Promise<number>;
  evictInactiveLogBuffers: () => void;
  syncVisibleLogStreams: () => void;
  restartLogStream: (tab: LogTabMeta) => Promise<void>;
  closeLogTab: (deviceId: string, paneIdx: number, tabKey: string) => void;
  closeOtherLogTabs: (deviceId: string, paneIdx: number, keepKey: string) => void;
  reorderLogTabs: (deviceId: string, paneIdx: number, orderedKeys: string[]) => void;
  activateLogTab: (deviceId: string, paneIdx: number, tabKey: string) => void;
  closeSplitPane: (deviceId: string) => void;
  setFocusLogPane: (deviceId: string, paneIdx: number) => void;
  updateLogView: (tabKey: string, patch: Partial<LogTabViewState>) => void;
  handleLogChunk: (chunk: LogChunkEvent) => void;
  handleLogChunkBatch: (chunks: LogChunkEvent[]) => void;
  handleLogStreamStatus: (status: LogStreamStatusEvent) => void;
}

export interface TerminalSlice {
  termWorkspaces: Record<string, DeviceTermWorkspace>;
  termPinned: boolean;
  termPalette: TerminalPaletteState;

  openTerminalPalette: (opts?: {
    draftCommand?: string;
    draftMode?: "search" | "create";
    focusSnippetId?: string;
    autoConfirm?: boolean;
    targetDeviceId?: string;
  }) => void;
  closeTerminalPalette: () => void;
  toggleTerminal: (deviceId?: string) => void;
  openTerminalDrawer: (deviceId?: string) => void;
  closeTerminalDrawer: (deviceId?: string) => void;
  setTerminalPinned: (pinned: boolean) => void;
  openTerminalAtDir: (deviceId: string, cwd?: string) => void;
  setTerminalMax: (deviceId: string, max: boolean) => void;
  setTerminalDockPos: (pos: "bottom" | "right") => void;
  createTerminalTab: (deviceId: string, cwd?: string, options?: CreateTerminalOptions) => void;
  selectTerminalTab: (deviceId: string, tabId: string) => void;
  renameTerminalTab: (deviceId: string, tabId: string, title: string) => void;
  reorderTerminalTab: (deviceId: string, fromIdx: number, toIdx: number) => void;
  duplicateTerminalTab: (deviceId: string, tabId: string) => void;
  closeOtherTerminalTabs: (deviceId: string, keepTabId: string) => void;
  markTerminalTabActivity: (deviceId: string, tabId: string) => void;
  closeTerminalTab: (deviceId: string, tabId: string) => void;
  splitTerminalPane: (
    ownerDeviceId: string,
    tabId: string,
    targetPaneId: string,
    quadrant: DropQuadrant,
    paneDeviceId: string,
    cwd?: string,
    options?: CreateTerminalOptions,
  ) => void;
  closeTerminalPane: (ownerDeviceId: string, tabId: string, paneId: string) => void;
  focusTerminalPane: (ownerDeviceId: string, tabId: string, paneId: string) => void;
  toggleZoomTerminalPane: (ownerDeviceId: string, tabId: string, paneId: string) => void;
  setTerminalSplitRatio: (ownerDeviceId: string, tabId: string, splitId: string, ratio: number) => void;
  bindPaneSession: (ownerDeviceId: string, tabId: string, paneId: string, sessionId: string | null) => void;
  markPaneOpened: (ownerDeviceId: string, tabId: string, paneId: string) => void;
  consumePanePendingCommand: (ownerDeviceId: string, tabId: string, paneId: string) => void;
  toggleTerminalBroadcast: (ownerDeviceId: string) => void;
  sendSnippetToTerminal: (
    ownerDeviceId: string,
    command: string,
    options?: SendSnippetOptions,
  ) => void;
  closeAllTerminals: (ownerDeviceId: string) => void;
}

export interface FileStudioTarget {
  requestId: number;
  deviceId: string;
  dirPath: string;
  selectPath?: string;
}

export interface TransferSlice {
  transfers: TransferJob[];
  fileStudioOpen: boolean;
  fileStudioTarget: FileStudioTarget | null;
  editorTarget: EditorTarget | null;

  upsertTransferJob: (job: TransferJob) => void;
  dismissTransferJob: (jobId: string) => void;
  clearFinishedTransfers: () => void;
  setFileStudioOpen: (open: boolean) => void;
  openFileStudioAt: (target: {
    deviceId: string;
    dirPath: string;
    selectPath?: string;
  }) => void;
  clearFileStudioTarget: (requestId?: number) => void;
  setEditorTarget: (target: EditorTarget | null) => void;
}

export interface UiSlice {
  booted: boolean;
  tauriMode: boolean;
  appVersion: string;
  gitCommit: string;
  platform: string;
  arch: string;
  packageFormat: string;
  updaterConfigured: boolean;
  dataDir: string;
  logDir: string;
  renderMode: string;
  updateState: AppUpdateState;

  bookmarks: Bookmark[];
  webShortcuts: import("../core/types").WebShortcutRecord[];
  snippets: TerminalSnippet[];
  highlightRules: HighlightRule[];
  boardPresets: import("../core/types").BoardPresetRecord[];
  prefs: AppPreferences;

  dockDensity: DockDensity;
  showLineNumbers: boolean;
  monoFont: string;
  logFontWeight: LogFontWeight;
  explorerOpen: boolean;
  fleetHubOpen: boolean;
  layout: WorkbenchLayout;

  settingsOpen: boolean;
  settingsTab: string;
  deviceModal: DeviceModalState;
  browserPopoverOpen: boolean;
  browserTunnelCount: number;
  mqttActiveDeviceIds: string[];
  dragPayload: DragPayload | null;
  toasts: ToastItem[];

  toast: (title: string, detail?: string, tone?: "info" | "ok" | "warn") => void;
  dismissToast: (id: string) => void;
  setDockDensity: (density: DockDensity) => void;
  setShowLineNumbers: (show: boolean) => void;
  setMonoFont: (font: string) => void;
  setLogFontWeight: (weight: LogFontWeight) => void;
  updatePrefs: (patch: Partial<AppPreferences>) => Promise<void>;
  upsertBookmark: (
    scope: "remote" | "local",
    label: string,
    path: string,
    isLogs?: boolean,
    id?: string,
  ) => Promise<boolean>;
  deleteBookmark: (id: string) => Promise<void>;
  upsertWebShortcut: (
    input: import("../core/types").UpsertWebShortcutInput,
  ) => Promise<import("../core/types").WebShortcutRecord | null>;
  deleteWebShortcut: (id: string) => Promise<void>;
  upsertSnippet: (
    input: import("../core/types").UpsertSnippetInput,
  ) => Promise<TerminalSnippet | null>;
  deleteSnippet: (id: string) => Promise<void>;
  upsertHighlightRule: (
    keyword: string,
    tone: HighlightTone,
    enabled?: boolean,
    isRegex?: boolean,
    id?: string,
    options?: { caseSensitive?: boolean; wholeWord?: boolean },
  ) => Promise<void>;
  deleteHighlightRule: (id: string) => Promise<void>;
  resetDefaultHighlightRules: () => Promise<void>;
  upsertBoardPreset: (
    input: import("../core/types").UpsertBoardPresetInput,
  ) => Promise<import("../core/types").BoardPresetRecord | null>;
  deleteBoardPreset: (id: string) => Promise<void>;
  reorderBoardPresets: (ids: string[]) => Promise<void>;
  resetDefaultBoardPresets: () => Promise<void>;
  toggleExplorer: () => void;
  setExplorerOpen: (open: boolean) => void;
  setFleetHubOpen: (open: boolean) => void;
  toggleFleetHub: () => void;
  setLayout: (patch: Partial<WorkbenchLayout>) => void;
  setSettingsOpen: (open: boolean, tab?: string) => void;
  setDeviceModal: (modal: DeviceModalState) => void;
  setBrowserPopoverOpen: (open: boolean) => void;
  setBrowserTunnelCount: (count: number) => void;
  setDragPayload: (payload: DragPayload | null) => void;
  checkForUpdates: (opts?: {
    silent?: boolean;
    source?: string;
    customUrl?: string;
  }) => Promise<import("../core/types").UpdateCheckResult | null>;
  maybeAutoCheckForUpdates: (
    reason: import("../core/updateHelpers").AutoUpdateCheckReason,
  ) => Promise<import("../core/types").UpdateCheckResult | null>;
  startUpdateDownload: () => Promise<void>;
  cancelUpdateDownload: () => Promise<void>;
  openDownloadedUpdate: (revealFolder?: boolean) => Promise<void>;
  restartToApplyUpdate: () => Promise<void>;
  handleUpdateProgress: (ev: import("../core/types").UpdateProgressEvent) => void;
  openUpdatePrompt: () => void;
  closeUpdatePrompt: () => void;
  skipUpdateVersion: (version: string) => void;
}

export interface WorkbenchState
  extends DeviceSlice,
    LogSlice,
    TerminalSlice,
    TransferSlice,
    UiSlice {
  init: () => Promise<() => void>;
}

export type WorkbenchSliceCreator<T> = StateCreator<WorkbenchState, [], [], T>;
