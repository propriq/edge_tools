import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AppPreferences,
  Bookmark,
  BootstrapPayload,
  BrowserTunnelInfo,
  BundleImportOptions,
  BundleImportReport,
  BundleSections,
  CreateDeviceInput,
  DeviceGroup,
  DeviceMqttProfile,
  DeviceOrderItem,
  DeviceRecord,
  DeviceRuntimeSnapshot,
  DirListing,
  FileEndpoint,
  HighlightRule,
  LogChunkEvent,
  LogEarlierChunk,
  LogSnapshot,
  LogStreamStatusEvent,
  LogTreeResponse,
  MqttBootstrapPayload,
  MqttBrokerRecord,
  MqttBrokerTestInput,
  MqttBrokerTestResult,
  MqttBufferPolicy,
  MqttDeviceStatePayload,
  MqttDeviceSummary,
  MqttExportResult,
  MqttFocusEvent,
  MqttMessagesPage,
  MqttPeriodicDeviceEvent,
  MqttPeriodicDeviceState,
  MqttPeriodicStartInput,
  MqttSubtopicTarget,
  MqttSubUpsertResult,
  RuntimePoolStats,
  TeamInventoryBundle,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalScrollback,
  TerminalSessionInfo,
  TerminalSnippet,
  TextFileContent,
  TransferJob,
  UpdateDeviceInput,
  UpsertMqttBrokerInput,
  UpsertMqttSubscriptionInput,
  UpsertRouteInput,
} from "./types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (typeof obj.message === "string") return obj.message;
  }
  return "操作失败";
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    throw new Error(`桌面核心未就绪（请通过 Tauri 桌面端启动以调用 ${cmd}）`);
  }
  return invoke<T>(cmd, args);
}

export const api = {
  // App
  bootstrap: () => call<BootstrapPayload>("app_bootstrap"),
  readClipboardText: () => call<string>("clipboard_read_text"),
  writeClipboardText: (text: string) => call<void>("clipboard_write_text", { text }),
  openDataDirectory: () => call<void>("open_data_directory"),
  openLogDirectory: () => call<void>("open_log_directory"),

  // Groups
  listGroups: () => call<DeviceGroup[]>("group_list"),
  createGroup: (name: string) => call<DeviceGroup>("group_create", { name }),
  renameGroup: (id: string, name: string) => call<DeviceGroup>("group_rename", { id, name }),
  deleteGroup: (id: string) => call<number>("group_delete", { id }),

  // Devices & Routes
  listDevices: () => call<DeviceRecord[]>("device_list"),
  createDevice: (input: CreateDeviceInput) => call<DeviceRecord>("device_create", { input }),
  updateDevice: (id: string, input: UpdateDeviceInput, reconnectIfChanged = true) =>
    call<DeviceRecord>("device_update", { id, input, reconnectIfChanged }),
  deleteDevice: (id: string) => call<void>("device_delete", { id }),
  reorderDevices: (items: DeviceOrderItem[]) =>
    call<DeviceRecord[]>("device_reorder", { items }),
  upsertRoute: (input: UpsertRouteInput) =>
    call<DeviceRecord>("device_upsert_route", { input }),
  activateRoute: (deviceId: string, routeId: string) =>
    call<DeviceRecord>("device_activate_route", { deviceId, routeId }),
  deleteRoute: (deviceId: string, routeId: string) =>
    call<DeviceRecord>("device_delete_route", { deviceId, routeId }),

  // Unified DeviceRuntime Lifecycle
  focusDevice: (deviceId: string) =>
    call<DeviceRuntimeSnapshot>("runtime_focus_device", { deviceId }),
  retryDevice: (deviceId: string) =>
    call<DeviceRuntimeSnapshot>("runtime_retry_device", { deviceId }),
  disconnectDevice: (deviceId: string) =>
    call<DeviceRuntimeSnapshot>("runtime_disconnect_device", { deviceId }),
  acquireCompareLease: (deviceId: string, paneId: string) =>
    call<DeviceRuntimeSnapshot>("runtime_acquire_compare_lease", { deviceId, paneId }),
  releaseCompareLease: (deviceId: string, paneId: string) =>
    call<void>("runtime_release_compare_lease", { deviceId, paneId }),
  poolStats: () => call<RuntimePoolStats>("runtime_pool_stats"),

  // Logs
  listLogDates: (deviceId: string, overrideRoot?: string) =>
    call<LogTreeResponse>("logs_list_dates", { deviceId, overrideRoot: overrideRoot ?? null }),
  readLogTail: (deviceId: string, path: string, tailBytes?: number) =>
    call<LogSnapshot>("logs_read_tail", { deviceId, path, tailBytes: tailBytes ?? null }),
  readLogBefore: (deviceId: string, path: string, beforeOffset: number, chunkBytes?: number) =>
    call<LogEarlierChunk>("logs_read_before", {
      deviceId,
      path,
      beforeOffset,
      chunkBytes: chunkBytes ?? null,
    }),
  startLogStream: (streamId: string, deviceId: string, path: string, initialOffset: number) =>
    call<void>("logs_start_stream", { streamId, deviceId, path, initialOffset }),
  stopLogStream: (streamId: string) => call<void>("logs_stop_stream", { streamId }),
  downloadLogFile: (deviceId: string, remotePath: string, localDest: string) =>
    call<number>("logs_download_file", { deviceId, remotePath, localDest }),
  downloadDayZip: (deviceId: string, remotePaths: string[], localZipDest: string) =>
    call<number>("logs_download_day_zip", { deviceId, remotePaths, localZipDest }),

  // Terminal
  openTerminal: (
    deviceId: string,
    cols: number,
    rows: number,
    cwd?: string,
    paneId?: string,
    initCmd?: string,
  ) =>
    call<TerminalSessionInfo>("terminal_open", {
      deviceId,
      cols,
      rows,
      cwd: cwd ?? null,
      paneId: paneId ?? null,
      initCmd: initCmd ?? null,
    }),
  writeTerminal: (sessionId: string, data: string) =>
    call<void>("terminal_write", { sessionId, data }),
  broadcastTerminal: (sessionIds: string[], data: string) =>
    call<number>("terminal_broadcast", { sessionIds, data }),
  resizeTerminal: (sessionId: string, cols: number, rows: number) =>
    call<void>("terminal_resize", { sessionId, cols, rows }),
  terminalScrollback: (sessionId: string | null, paneId?: string) =>
    call<TerminalScrollback>("terminal_scrollback", {
      sessionId,
      paneId: paneId ?? null,
    }),
  clearTerminalScrollback: (paneId: string) =>
    call<void>("terminal_clear_scrollback", { paneId }),
  closeTerminal: (
    sessionId: string | null,
    paneId?: string,
    discardScrollback = false,
  ) =>
    call<void>("terminal_close", {
      sessionId,
      paneId: paneId ?? null,
      discardScrollback,
    }),

  // Files & Editor & Transfer
  listDir: (endpoint: FileEndpoint, path: string) =>
    call<DirListing>("files_list_dir", { endpoint, path }),
  readText: (endpoint: FileEndpoint, path: string) =>
    call<TextFileContent>("files_read_text", { endpoint, path }),
  saveText: (
    endpoint: FileEndpoint,
    path: string,
    content: string,
    useSudo = false,
    sudoPassword?: string,
  ) =>
    call<TextFileContent>("files_save_text", {
      endpoint,
      path,
      content,
      useSudo,
      sudoPassword: sudoPassword ?? null,
    }),
  createFile: (endpoint: FileEndpoint, path: string) =>
    call<void>("files_create_file", { endpoint, path }),
  duplicatePath: (endpoint: FileEndpoint, path: string) =>
    call<string>("files_duplicate", { endpoint, path }),
  revealLocal: (path: string) =>
    call<void>("files_reveal_local", { path }),
  statPath: (endpoint: FileEndpoint, path: string) =>
    call<import("./types").FileStatInfo>("files_stat", { endpoint, path }),
  chmodPath: (endpoint: FileEndpoint, path: string, mode: number, recursive = false) =>
    call<number>("files_chmod", { endpoint, path, mode, recursive }),
  dirSize: (endpoint: FileEndpoint, path: string) =>
    call<import("./types").DirSizeInfo>("files_dir_size", { endpoint, path }),
  sha256File: (endpoint: FileEndpoint, path: string) =>
    call<import("./types").FileSha256Info>("files_sha256", { endpoint, path }),
  copyOrMoveSameEndpoint: (
    endpoint: FileEndpoint,
    srcPaths: string[],
    dstDir: string,
    isMove: boolean,
    overwrite = false,
  ) =>
    call<string[]>("files_copy_or_move", { endpoint, srcPaths, dstDir, isMove, overwrite }),
  compressPaths: (
    endpoint: FileEndpoint,
    paths: string[],
    archiveName: string,
    format: "tar.gz" | "zip",
  ) =>
    call<string>("files_compress", { endpoint, paths, archiveName, format }),
  mkdir: (endpoint: FileEndpoint, path: string) =>
    call<void>("files_mkdir", { endpoint, path }),
  renameFile: (endpoint: FileEndpoint, oldPath: string, newPath: string) =>
    call<void>("files_rename", { endpoint, oldPath, newPath }),
  deleteFiles: (endpoint: FileEndpoint, paths: string[]) =>
    call<number>("files_delete", { endpoint, paths }),
  fingerprintFiles: (endpoint: FileEndpoint, paths: string[]) =>
    call<import("./types").FileFingerprint[]>("files_fingerprint", { endpoint, paths }),
  extractArchive: (
    endpoint: FileEndpoint,
    archivePath: string,
    targetDir?: string,
    endpointLabel?: string,
  ) =>
    call<TransferJob>("files_extract", {
      endpoint,
      archivePath,
      targetDir: targetDir ?? null,
      endpointLabel: endpointLabel ?? null,
    }),
  previewInspect: (endpoint: FileEndpoint, path: string) =>
    call<import("./types").PreviewInspectResult>("preview_inspect", { endpoint, path }),
  previewListArchive: (endpoint: FileEndpoint, path: string) =>
    call<import("./types").ArchiveListResult>("preview_list_archive", { endpoint, path }),
  previewInspectArchiveMember: (
    endpoint: FileEndpoint,
    archivePath: string,
    memberPath: string,
  ) =>
    call<import("./types").PreviewInspectResult>("preview_inspect_archive_member", {
      endpoint,
      archivePath,
      memberPath,
    }),
  previewPreparePointCloud: (endpoint: FileEndpoint, path: string, sessionId?: string) =>
    call<import("./types").PointCloudPrepareResult>("preview_prepare_pointcloud", {
      endpoint,
      path,
      sessionId: sessionId ?? null,
    }),
  previewCancel: (sessionId: string) => call<void>("preview_cancel", { sessionId }),
  previewStats: (sessionId: string) =>
    call<import("./types").PreviewStreamStats>("preview_stats", { sessionId }),
  previewOpenExternal: (endpoint: FileEndpoint, path: string) =>
    call<import("./types").PreviewOpenExternalResult>("preview_open_external", { endpoint, path }),
  startTransfer: (req: {
    src: FileEndpoint;
    srcPaths: string[];
    dst: FileEndpoint;
    dstDir: string;
    srcLabel: string;
    dstLabel: string;
  }) => call<TransferJob[]>("transfer_start", { req }),
  broadcastFiles: (
    src: FileEndpoint,
    srcPaths: string[],
    targets: Array<{ deviceId: string; deviceName: string; dstDir: string }>,
    srcLabel: string,
  ) => call<TransferJob[]>("transfer_broadcast", { src, srcPaths, targets, srcLabel }),
  cancelTransfer: (jobId: string) => call<boolean>("transfer_cancel", { jobId }),
  dismissTransfer: (jobId: string) => call<boolean>("transfer_dismiss", { jobId }),
  clearFinishedTransfers: () => call<void>("transfer_clear_finished"),

  // Browser
  openDeviceWeb: (
    deviceId: string,
    remotePort: number,
    options?: {
      remoteHost?: string;
      path?: string;
      scheme?: string;
      openExternal?: boolean;
      proxyMode?: boolean;
    },
  ) =>
    call<BrowserTunnelInfo>("browser_open_device_web", {
      deviceId,
      remoteHost: options?.remoteHost ?? null,
      remotePort,
      path: options?.path ?? null,
      scheme: options?.scheme ?? null,
      openExternal: options?.openExternal ?? false,
      proxyMode: options?.proxyMode ?? true,
    }),
  listBrowserTunnels: () => call<BrowserTunnelInfo[]>("browser_list_tunnels"),
  focusBrowserTunnel: (tunnelId: string) =>
    call<boolean>("browser_focus_tunnel", { tunnelId }),
  closeBrowserTunnel: (tunnelId: string) =>
    call<void>("browser_close_tunnel", { tunnelId }),
  devwebBarBootstrap: () =>
    call<import("./types").DevWebBarBootstrap>("devweb_bar_bootstrap"),
  devwebBarAction: (
    action: "back" | "forward" | "reload" | "navigate" | "zoom" | "open_external" | "focus_page",
    options?: { url?: string; zoom?: number },
  ) =>
    call<import("./types").DevWebWindowState>("devweb_bar_action", {
      action,
      url: options?.url ?? null,
      zoom: options?.zoom ?? null,
    }),

  // MQTT Independent Window & Engine
  openMqttWindow: (deviceId?: string | null, prefillTopic?: string | null) =>
    call<void>("mqtt_open_window", {
      deviceId: deviceId ?? null,
      prefillTopic: prefillTopic ?? null,
    }),
  mqttBootstrap: () => call<MqttBootstrapPayload>("mqtt_bootstrap"),
  mqttDeviceState: (deviceId: string) =>
    call<MqttDeviceStatePayload>("mqtt_device_state", { deviceId }),
  mqttUpsertBroker: (input: UpsertMqttBrokerInput) =>
    call<MqttBrokerRecord>("mqtt_broker_upsert", { input }),
  mqttSetDefaultBroker: (id: string) =>
    call<MqttBrokerRecord[]>("mqtt_broker_set_default", { id }),
  mqttDeleteBroker: (id: string) => call<void>("mqtt_broker_delete", { id }),
  mqttTestBroker: (input: MqttBrokerTestInput) =>
    call<MqttBrokerTestResult>("mqtt_test_broker", { input }),
  mqttSaveProfile: (deviceId: string, brokerId?: string | null, clientId?: string | null) =>
    call<DeviceMqttProfile>("mqtt_profile_save", {
      deviceId,
      brokerId: brokerId ?? null,
      clientId: clientId ?? null,
    }),
  mqttUpsertSubscription: (input: UpsertMqttSubscriptionInput) =>
    call<MqttSubUpsertResult>("mqtt_sub_upsert", { input }),
  mqttDeleteSubscription: (deviceId: string, subId: string) =>
    call<MqttDeviceSummary>("mqtt_sub_delete", { deviceId, subId }),
  mqttConnect: (deviceId: string, brokerId?: string | null) =>
    call<MqttDeviceSummary>("mqtt_connect", { deviceId, brokerId: brokerId ?? null }),
  mqttDisconnect: (deviceId: string) =>
    call<MqttDeviceSummary>("mqtt_disconnect", { deviceId }),
  mqttDisconnectAll: () => call<void>("mqtt_disconnect_all"),
  mqttGetMessagePayload: (deviceId: string, seq: number) =>
    call<string | null>("mqtt_get_message_payload", { deviceId, seq }),
  mqttGetMessages: (
    deviceId: string,
    groupId: string,
    options?: {
      subtopic?: string | null;
      mutedSubtopics?: string[];
      afterSeq?: number;
      limit?: number;
    },
  ) =>
    call<MqttMessagesPage>("mqtt_get_messages", {
      deviceId,
      groupId,
      subtopic: options?.subtopic ?? null,
      mutedSubtopics: options?.mutedSubtopics ?? [],
      afterSeq: options?.afterSeq ?? 0,
      limit: options?.limit ?? 300,
    }),
  mqttGetStreamMessages: (
    deviceId: string,
    groupIds: string[],
    options?: {
      subtopic?: string | null;
      mutedKeys?: string[];
      afterSeq?: number;
      limit?: number;
    },
  ) =>
    call<MqttMessagesPage>("mqtt_get_stream_messages", {
      deviceId,
      groupIds,
      subtopic: options?.subtopic ?? null,
      mutedKeys: options?.mutedKeys ?? [],
      afterSeq: options?.afterSeq ?? 0,
      limit: options?.limit ?? 400,
    }),
  mqttClearMessages: (deviceId: string, groupId?: string | null, subtopic?: string | null) =>
    call<MqttDeviceSummary>("mqtt_clear_messages", {
      deviceId,
      groupId: groupId ?? null,
      subtopic: subtopic ?? null,
    }),
  mqttClearSubtopics: (deviceId: string, targets: MqttSubtopicTarget[]) =>
    call<MqttDeviceSummary>("mqtt_clear_subtopics", {
      deviceId,
      targets,
    }),
  mqttUpdateBufferPolicy: (policy: MqttBufferPolicy) =>
    call<MqttBufferPolicy>("mqtt_update_buffer_policy", { policy }),
  mqttExportMessages: (params: {
    deviceId: string;
    deviceName?: string | null;
    groupIds?: string[];
    subtopic?: string | null;
    targets?: MqttSubtopicTarget[];
    format?: "jsonl" | "log";
    destPath: string;
  }) =>
    call<MqttExportResult>("mqtt_export_messages", {
      deviceId: params.deviceId,
      deviceName: params.deviceName ?? null,
      groupIds: params.groupIds ?? [],
      subtopic: params.subtopic ?? null,
      targets: params.targets ?? [],
      format: params.format ?? "jsonl",
      destPath: params.destPath,
    }),
  mqttPublish: (
    deviceId: string,
    topic: string,
    payload: string,
    qos = 0,
    retain = false,
  ) => call<void>("mqtt_publish", { deviceId, topic, payload, qos, retain }),
  mqttPeriodicList: (deviceId: string) =>
    call<MqttPeriodicDeviceState>("mqtt_periodic_list", { deviceId }),
  mqttPeriodicStart: (input: MqttPeriodicStartInput) =>
    call<MqttPeriodicDeviceState>("mqtt_periodic_start", { input }),
  mqttPeriodicToggle: (deviceId: string, taskId: string, running: boolean) =>
    call<MqttPeriodicDeviceState>("mqtt_periodic_toggle", { deviceId, taskId, running }),
  mqttPeriodicDelete: (deviceId: string, taskId: string) =>
    call<MqttPeriodicDeviceState>("mqtt_periodic_delete", { deviceId, taskId }),
  mqttPeriodicStopAll: (deviceId: string) =>
    call<MqttPeriodicDeviceState>("mqtt_periodic_stop_all", { deviceId }),

  // Settings
  savePreferences: (prefs: AppPreferences) =>
    call<AppPreferences>("prefs_save", { prefs }),
  upsertBookmark: (
    scope: string,
    label: string,
    path: string,
    isLogs: boolean,
    id?: string,
  ) => call<Bookmark>("bookmark_upsert", { id: id ?? null, scope, label, path, isLogs }),
  deleteBookmark: (id: string) => call<void>("bookmark_delete", { id }),
  upsertWebShortcut: (input: import("./types").UpsertWebShortcutInput) =>
    call<import("./types").WebShortcutRecord>("web_shortcut_upsert", { input }),
  deleteWebShortcut: (id: string) => call<void>("web_shortcut_delete", { id }),
  upsertSnippet: (input: import("./types").UpsertSnippetInput) =>
    call<TerminalSnippet>("snippet_upsert", { input }),
  deleteSnippet: (id: string) => call<void>("snippet_delete", { id }),
  upsertHighlightRule: (
    keyword: string,
    tone: string,
    enabled: boolean,
    isRegex = false,
    id?: string,
    options?: { caseSensitive?: boolean; wholeWord?: boolean },
  ) =>
    call<HighlightRule>("highlight_rule_upsert", {
      id: id ?? null,
      keyword,
      tone,
      enabled,
      isRegex,
      caseSensitive: options?.caseSensitive ?? false,
      wholeWord: options?.wholeWord ?? false,
    }),
  deleteHighlightRule: (id: string) => call<void>("highlight_rule_delete", { id }),
  resetDefaultHighlightRules: () =>
    call<HighlightRule[]>("highlight_rules_reset_defaults"),
  upsertBoardPreset: (input: import("./types").UpsertBoardPresetInput) =>
    call<import("./types").BoardPresetRecord>("board_preset_upsert", { input }),
  deleteBoardPreset: (id: string) => call<void>("board_preset_delete", { id }),
  reorderBoardPresets: (ids: string[]) =>
    call<import("./types").BoardPresetRecord[]>("board_presets_reorder", { ids }),
  resetDefaultBoardPresets: () =>
    call<import("./types").BoardPresetRecord[]>("board_presets_reset_defaults"),
  exportTeamBundle: (sections?: BundleSections, passphrase?: string) =>
    call<TeamInventoryBundle>("team_bundle_export", {
      sections,
      passphrase: passphrase?.trim() ? passphrase : undefined,
    }),
  importTeamBundle: (bundle: TeamInventoryBundle, options?: BundleImportOptions) =>
    call<BundleImportReport>("team_bundle_import", { bundle, options }),
  importLegacyDbFile: (dbPath: string) =>
    call<import("./types").LegacyImportReport>("legacy_import_from_file", { dbPath }),

  // Updater
  checkForUpdates: (source?: string, customUrl?: string) =>
    call<import("./types").UpdateCheckResult>("update_check", {
      source: source ?? null,
      customUrl: customUrl ?? null,
    }),
  downloadAndInstallUpdate: () =>
    call<import("./types").UpdateProgressEvent>("update_download_and_install"),
  cancelUpdateDownload: () => call<void>("update_cancel"),
  openDownloadedUpdate: (revealFolder = false) =>
    call<void>("update_open_downloaded", { revealFolder }),
  restartToApplyUpdate: () => call<void>("update_restart_app"),
  openExternalUrl: (url: string) => call<void>("open_external_url", { url }),
};

export async function subscribeCoreEvents(handlers: {
  onRuntime: (snap: DeviceRuntimeSnapshot) => void;
  onLogChunk: (chunk: LogChunkEvent) => void;
  onLogStreamStatus?: (status: LogStreamStatusEvent) => void;
  onTerminalData: (ev: TerminalDataEvent) => void;
  onTerminalExit: (ev: TerminalExitEvent) => void;
  onTransfer: (job: TransferJob) => void;
  onMqttActiveDevices?: (deviceIds: string[]) => void;
  onBrowserTunnelsChanged?: (count: number) => void;
  onUpdateProgress?: (ev: import("./types").UpdateProgressEvent) => void;
}): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisteners: UnlistenFn[] = await Promise.all([
    listen<DeviceRuntimeSnapshot>("runtime:state", (e) => handlers.onRuntime(e.payload)),
    listen<LogChunkEvent>("log:chunk", (e) => handlers.onLogChunk(e.payload)),
    listen<LogStreamStatusEvent>("log:stream-status", (e) =>
      handlers.onLogStreamStatus?.(e.payload),
    ),
    listen<TerminalDataEvent>("terminal:data", (e) => handlers.onTerminalData(e.payload)),
    listen<TerminalExitEvent>("terminal:exit", (e) => handlers.onTerminalExit(e.payload)),
    listen<TransferJob>("transfer:update", (e) => handlers.onTransfer(e.payload)),
    listen<string[]>("mqtt:active-devices", (e) => handlers.onMqttActiveDevices?.(e.payload)),
    listen<number>("browser:tunnels-changed", (e) => handlers.onBrowserTunnelsChanged?.(e.payload)),
    listen<import("./types").UpdateProgressEvent>("update:progress", (e) =>
      handlers.onUpdateProgress?.(e.payload),
    ),
  ]);
  return () => {
    for (const fn of unlisteners) fn();
  };
}

export async function subscribeDevWebBarEvents(handlers: {
  onState: (st: import("./types").DevWebWindowState) => void;
  onPrefsUpdated: (prefs: AppPreferences) => void;
}): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisteners: UnlistenFn[] = await Promise.all([
    listen<import("./types").DevWebWindowState>("devweb:state", (e) => handlers.onState(e.payload)),
    listen<AppPreferences>("prefs:updated", (e) => handlers.onPrefsUpdated(e.payload)),
  ]);
  return () => {
    for (const fn of unlisteners) fn();
  };
}

export async function subscribeMqttEvents(handlers: {
  onSummary: (summary: MqttDeviceSummary) => void;
  onPeriodicTasks?: (ev: MqttPeriodicDeviceEvent) => void;
  onFocusDevice: (ev: MqttFocusEvent) => void;
  onMainDeviceChanged?: (deviceId: string) => void;
  onDevicesUpdated?: () => void;
  onPrefsUpdated: (prefs: AppPreferences) => void;
}): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisteners: UnlistenFn[] = await Promise.all([
    listen<MqttDeviceSummary>("mqtt:summary", (e) => handlers.onSummary(e.payload)),
    listen<MqttPeriodicDeviceEvent>("mqtt:periodic-tasks", (e) =>
      handlers.onPeriodicTasks?.(e.payload),
    ),
    listen<MqttFocusEvent>("mqtt:focus-device", (e) => handlers.onFocusDevice(e.payload)),
    listen<string>("mqtt:main-device-changed", (e) => handlers.onMainDeviceChanged?.(e.payload)),
    listen<void>("mqtt:devices-updated", () => handlers.onDevicesUpdated?.()),
    listen<AppPreferences>("prefs:updated", (e) => handlers.onPrefsUpdated(e.payload)),
  ]);
  return () => {
    for (const fn of unlisteners) fn();
  };
}
