export const CLIENT_STORAGE_KEYS = {
  recentDevices: "et-recent-devices",
  lastActiveDevice: "et-last-active-device-v1",
  dockTabOrder: "et-dock-tab-order",
  dockPinnedOrder: "et-dock-pinned-order",
  dockRecentOrder: "et-dock-recent-order",
  dockDensity: "et-dock-density",
  compactDevices: "et-compact-devices",
  showLineNumbers: "et-show-line-numbers",
  monoFont: "et-mono-font",
  logFontWeight: "et-log-font-weight",
  termPinned: "et-term-pinned",
  termRecentCommands: "et-term-recent-cmds-v1",
  termTemplateVars: "et-term-template-vars-v1",
  webShortcuts: "et-web-shortcuts-v1",
  webLastByDevice: "et-web-last-by-device-v1",
  webRecentsByDevice: "et-web-recents-by-device-v1",
  fsLastPaths: "et-fs-last-paths",
  fsLastEndpoints: "et-fs-endpoints",
  fsShowHidden: "et-fs-show-hidden",
  fsSort: "et-fs-sort-v1",
  explorerSort: "et-explorer-sort-v1",
  explorerShortcutOrder: "et-explorer-shortcut-order-v1",
  mqttDeviceUi: "et-mqtt-device-ui-v1",
  mqttGlobalUi: "et-mqtt-global-ui-v1",
  dismissedUpdateVersion: "et-dismissed-update-version-v1",
} as const;

export type DockDensity = "compact" | "default" | "spacious";
export type LogFontWeight = 400 | 500 | 600;

export interface WebShortcut {
  id: string;
  label: string;
  scheme: "http" | "https";
  host: string;
  port: number;
  path: string;
  custom?: boolean;
}

export type WebTargetDraft = Omit<WebShortcut, "id" | "label">;

export interface FsLastEndpoints {
  left?: string;
  right?: string;
}

export type FileSortField = "name" | "size" | "mtime";
export type FileSortDir = "asc" | "desc";
export interface FileSortPref {
  field: FileSortField;
  dir: FileSortDir;
  dirsFirst: boolean;
}
export type ExplorerSortMode = "smart" | "name-asc" | "mtime-desc" | "size-desc";

export const DEFAULT_FS_SORT: FileSortPref = {
  field: "name",
  dir: "asc",
  dirsFirst: true,
};

export type MqttLayoutMode = "split" | "merged" | "down" | "up";
export type MqttJsonFoldMode = "smart" | "all" | "compact";

export interface MqttDirectionSelection {
  groupId: string | null;
  subtopic: string | null;
}

export interface MqttPublishHistoryItem {
  topic: string;
  payload: string;
  qos: number;
  retain: boolean;
  sentAtMs: number;
}

export interface MqttDeviceUiState {
  selectedGroupId: string | null;
  selectedSubtopic: string | null;
  layoutMode: MqttLayoutMode;
  downSelection: MqttDirectionSelection;
  upSelection: MqttDirectionSelection;
  collapsedGroupIds: string[];
  mutedByGroup: Record<string, string[]>;
  pinnedKeys: string[];
  searchQuery: string;
  downSearchQuery: string;
  upSearchQuery: string;
  paused: boolean;
  viewMode: "stream" | "latest";
  publishOpen: boolean;
  publishTopic: string;
  publishPayload: string;
  publishQos: number;
  publishRetain: boolean;
  publishHistory: MqttPublishHistoryItem[];
}

export interface MqttGlobalUiState {
  sidebarWidth: number;
  railOpen: boolean;
  splitRatio: number;
  followMainDevice: boolean;
  autoConnectOnSwitch: boolean;
  sortByActivity: boolean;
  prettyJson: boolean;
  jsonFoldMode: MqttJsonFoldMode;
  diffEnabled: boolean;
  lastDeviceId: string | null;
  msgFontSize: number;
  railFontSize: number;
  fontWeight: number;
  perSubtopicCap: number;
  maxBufferMb: number;
  clearOnReconnect: boolean;
  publishHeight: number;
}

export const DEFAULT_MQTT_DEVICE_UI: MqttDeviceUiState = {
  selectedGroupId: null,
  selectedSubtopic: null,
  layoutMode: "split",
  downSelection: { groupId: null, subtopic: null },
  upSelection: { groupId: null, subtopic: null },
  collapsedGroupIds: [],
  mutedByGroup: {},
  pinnedKeys: [],
  searchQuery: "",
  downSearchQuery: "",
  upSearchQuery: "",
  paused: false,
  viewMode: "stream",
  publishOpen: false,
  publishTopic: "",
  publishPayload: '{\n  \n}',
  publishQos: 0,
  publishRetain: false,
  publishHistory: [],
};

export const DEFAULT_MQTT_GLOBAL_UI: MqttGlobalUiState = {
  sidebarWidth: 218,
  railOpen: true,
  splitRatio: 0.48,
  followMainDevice: false,
  autoConnectOnSwitch: true,
  sortByActivity: false,
  prettyJson: true,
  jsonFoldMode: "smart",
  diffEnabled: true,
  lastDeviceId: null,
  msgFontSize: 12,
  railFontSize: 12,
  fontWeight: 400,
  perSubtopicCap: 500,
  maxBufferMb: 32,
  clearOnReconnect: false,
  publishHeight: 168,
};

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // ignore restricted storage access
  }
  return null;
}

function readRaw(key: string): string | null {
  try {
    return getStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: string): void {
  try {
    getStorage()?.setItem(key, value);
  } catch {
    // ignore storage quota or privacy-mode errors
  }
}

function removeRaw(key: string): void {
  try {
    getStorage()?.removeItem(key);
  } catch {
    // ignore storage access errors
  }
}

function readJson<T>(key: string): T | null {
  const raw = readRaw(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    writeRaw(key, JSON.stringify(value));
  } catch {
    // ignore serialization/storage errors
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

// ---------------------------------------------------------------------------
// Main Workbench UI Preferences
// ---------------------------------------------------------------------------

export function getRecentDevices(): string[] {
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.recentDevices);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((id): id is string => typeof id === "string");
}

export function setRecentDevices(ids: string[]): void {
  writeJson(CLIENT_STORAGE_KEYS.recentDevices, ids);
}

export function getDockTabOrder(): string[] {
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.dockTabOrder);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((id): id is string => typeof id === "string");
}

export function getLastActiveDeviceId(): string | null {
  const raw = readRaw(CLIENT_STORAGE_KEYS.lastActiveDevice);
  return raw && raw.trim() ? raw.trim() : null;
}

export function setLastActiveDeviceId(deviceId: string | null): void {
  if (!deviceId) {
    try {
      getStorage()?.removeItem(CLIENT_STORAGE_KEYS.lastActiveDevice);
    } catch {
      // ignore
    }
    return;
  }
  writeRaw(CLIENT_STORAGE_KEYS.lastActiveDevice, deviceId);
}

export function setDockTabOrder(ids: string[]): void {
  writeJson(CLIENT_STORAGE_KEYS.dockTabOrder, ids);
}

export function getDockPinnedOrder(): string[] {
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.dockPinnedOrder);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((id): id is string => typeof id === "string");
}

export function setDockPinnedOrder(ids: string[]): void {
  writeJson(CLIENT_STORAGE_KEYS.dockPinnedOrder, ids);
}

export function getDockRecentOrder(): string[] {
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.dockRecentOrder);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((id): id is string => typeof id === "string");
}

export function setDockRecentOrder(ids: string[]): void {
  writeJson(CLIENT_STORAGE_KEYS.dockRecentOrder, ids);
}

export function getDockDensity(): DockDensity {
  const raw = readRaw(CLIENT_STORAGE_KEYS.dockDensity);
  if (raw === "compact" || raw === "default" || raw === "spacious") {
    return raw;
  }
  return "default";
}

export function setDockDensity(density: DockDensity): void {
  writeRaw(CLIENT_STORAGE_KEYS.dockDensity, density);
}

export function getCompactDevices(): boolean {
  return readRaw(CLIENT_STORAGE_KEYS.compactDevices) === "1";
}

export function setCompactDevices(compact: boolean): void {
  writeRaw(CLIENT_STORAGE_KEYS.compactDevices, compact ? "1" : "0");
}

export function getShowLineNumbers(): boolean {
  return readRaw(CLIENT_STORAGE_KEYS.showLineNumbers) !== "0";
}

export function setShowLineNumbers(show: boolean): void {
  writeRaw(CLIENT_STORAGE_KEYS.showLineNumbers, show ? "1" : "0");
}

export function getMonoFont(): string {
  return readRaw(CLIENT_STORAGE_KEYS.monoFont) || "default";
}

export function setMonoFont(font: string): void {
  const clean = font.trim() || "default";
  writeRaw(CLIENT_STORAGE_KEYS.monoFont, clean);
}

export function getLogFontWeight(): LogFontWeight {
  const raw = Number(readRaw(CLIENT_STORAGE_KEYS.logFontWeight));
  if (raw === 400 || raw === 500 || raw === 600) {
    return raw;
  }
  if (raw === 450) {
    return 500;
  }
  return 400;
}

export function setLogFontWeight(weight: LogFontWeight): void {
  writeRaw(CLIENT_STORAGE_KEYS.logFontWeight, String(weight));
}

export function getTermPinned(): boolean {
  return readRaw(CLIENT_STORAGE_KEYS.termPinned) === "1";
}

export function setTermPinned(pinned: boolean): void {
  writeRaw(CLIENT_STORAGE_KEYS.termPinned, pinned ? "1" : "0");
}

export interface TermRecentCommand {
  command: string;
  label?: string;
  usedAt: number;
}

const MAX_RECENT_TERM_COMMANDS = 16;

function sanitizeRecentCommands(raw: unknown): TermRecentCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: TermRecentCommand[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.command !== "string") continue;
    const command = item.command.trim();
    if (!command) continue;
    out.push({
      command,
      label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : undefined,
      usedAt: typeof item.usedAt === "number" ? item.usedAt : 0,
    });
    if (out.length >= MAX_RECENT_TERM_COMMANDS) break;
  }
  return out;
}

export function getTermRecentCommands(deviceId?: string | null): TermRecentCommand[] {
  const raw = readJson<unknown>(CLIENT_STORAGE_KEYS.termRecentCommands);
  if (!isPlainRecord(raw)) return [];
  const devList = deviceId ? sanitizeRecentCommands(raw[deviceId]) : [];
  const globalList = sanitizeRecentCommands(raw.__global__);
  const seen = new Set<string>();
  const merged: TermRecentCommand[] = [];
  for (const entry of [...devList, ...globalList]) {
    if (seen.has(entry.command)) continue;
    seen.add(entry.command);
    merged.push(entry);
    if (merged.length >= MAX_RECENT_TERM_COMMANDS) break;
  }
  return merged;
}

export function recordTermRecentCommand(
  deviceId: string | null | undefined,
  command: string,
  label?: string,
): void {
  const cleaned = command.trim();
  if (!cleaned) return;
  const raw = readJson<unknown>(CLIENT_STORAGE_KEYS.termRecentCommands);
  const map: Record<string, TermRecentCommand[]> = {};
  if (isPlainRecord(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      map[k] = sanitizeRecentCommands(v);
    }
  }
  const entry: TermRecentCommand = {
    command: cleaned,
    label: label?.trim() || undefined,
    usedAt: Date.now(),
  };
  const keys = deviceId ? [deviceId, "__global__"] : ["__global__"];
  for (const key of keys) {
    const prev = map[key] ?? [];
    map[key] = [entry, ...prev.filter((x) => x.command !== cleaned)].slice(
      0,
      MAX_RECENT_TERM_COMMANDS,
    );
  }
  writeJson(CLIENT_STORAGE_KEYS.termRecentCommands, map);
}

export function getTermTemplateVarValues(): Record<string, string> {
  const raw = readJson<unknown>(CLIENT_STORAGE_KEYS.termTemplateVars);
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function saveTermTemplateVarValues(values: Record<string, string>): void {
  const prev = getTermTemplateVarValues();
  const next = { ...prev };
  for (const [k, v] of Object.entries(values)) {
    const key = k.trim();
    if (!key) continue;
    next[key] = v;
  }
  writeJson(CLIENT_STORAGE_KEYS.termTemplateVars, next);
}

// ---------------------------------------------------------------------------
// Device Web Browser Popover
// ---------------------------------------------------------------------------

export function getWebShortcuts(): WebShortcut[] {
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.webShortcuts);
  return Array.isArray(parsed) ? (parsed as WebShortcut[]) : [];
}

export function setWebShortcuts(list: WebShortcut[]): void {
  writeJson(CLIENT_STORAGE_KEYS.webShortcuts, list);
}

export function getWebLastTarget(deviceId: string): Partial<WebShortcut> | null {
  const map = readJson<unknown>(CLIENT_STORAGE_KEYS.webLastByDevice);
  if (!isPlainRecord(map)) return null;
  const target = map[deviceId];
  return isPlainRecord(target) ? (target as Partial<WebShortcut>) : null;
}

export function setWebLastTarget(deviceId: string, item: WebTargetDraft): void {
  if (!deviceId) return;
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.webLastByDevice);
  const map: Record<string, Partial<WebShortcut>> = isPlainRecord(parsed)
    ? { ...(parsed as Record<string, Partial<WebShortcut>>) }
    : {};
  map[deviceId] = item;
  writeJson(CLIENT_STORAGE_KEYS.webLastByDevice, map);
}

const MAX_WEB_RECENTS_PER_DEVICE = 4;

export function getWebRecents(deviceId: string): WebTargetDraft[] {
  if (!deviceId) return [];
  const map = readJson<unknown>(CLIENT_STORAGE_KEYS.webRecentsByDevice);
  if (!isPlainRecord(map)) return [];
  const raw = map[deviceId];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (x): x is WebTargetDraft =>
      isPlainRecord(x) &&
      typeof x.host === "string" &&
      typeof x.port === "number" &&
      x.port >= 1 &&
      x.port <= 65535,
  );
}

export function recordWebRecent(deviceId: string, item: WebTargetDraft): WebTargetDraft[] {
  if (!deviceId) return [];
  const existing = getWebRecents(deviceId);
  const cleanScheme: "http" | "https" = item.scheme === "https" ? "https" : "http";
  const cleanHost = (item.host || "127.0.0.1").trim() || "127.0.0.1";
  const cleanPath = (item.path || "/").trim() || "/";
  const normalized: WebTargetDraft = {
    scheme: cleanScheme,
    host: cleanHost,
    port: item.port,
    path: cleanPath.startsWith("/") ? cleanPath : `/${cleanPath}`,
  };
  const nextList = [
    normalized,
    ...existing.filter(
      (x) =>
        !(
          x.scheme === normalized.scheme &&
          x.host === normalized.host &&
          x.port === normalized.port &&
          x.path === normalized.path
        ),
    ),
  ].slice(0, MAX_WEB_RECENTS_PER_DEVICE);

  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.webRecentsByDevice);
  const map: Record<string, WebTargetDraft[]> = isPlainRecord(parsed)
    ? { ...(parsed as Record<string, WebTargetDraft[]>) }
    : {};
  map[deviceId] = nextList;
  writeJson(CLIENT_STORAGE_KEYS.webRecentsByDevice, map);
  return nextList;
}

export function removeWebRecent(deviceId: string, index: number): WebTargetDraft[] {
  if (!deviceId) return [];
  const existing = getWebRecents(deviceId);
  const nextList = existing.filter((_, i) => i !== index);
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.webRecentsByDevice);
  const map: Record<string, WebTargetDraft[]> = isPlainRecord(parsed)
    ? { ...(parsed as Record<string, WebTargetDraft[]>) }
    : {};
  map[deviceId] = nextList;
  writeJson(CLIENT_STORAGE_KEYS.webRecentsByDevice, map);
  return nextList;
}

// ---------------------------------------------------------------------------
// File Studio (Dual-Pane Transfer Workbench)
// ---------------------------------------------------------------------------

export function getFsLastPaths(): Record<string, string> {
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.fsLastPaths);
  if (!isPlainRecord(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function setFsLastPath(endpointKey: string, path: string): void {
  if (!endpointKey || !path) return;
  const map = getFsLastPaths();
  map[endpointKey] = path;
  writeJson(CLIENT_STORAGE_KEYS.fsLastPaths, map);
}

export function getFsLastEndpoints(): FsLastEndpoints {
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.fsLastEndpoints);
  if (!isPlainRecord(parsed)) return {};
  const out: FsLastEndpoints = {};
  if (typeof parsed.left === "string") out.left = parsed.left;
  if (typeof parsed.right === "string") out.right = parsed.right;
  return out;
}

export function setFsLastEndpoint(side: "left" | "right", endpointKey: string): void {
  const cur = getFsLastEndpoints();
  cur[side] = endpointKey;
  writeJson(CLIENT_STORAGE_KEYS.fsLastEndpoints, cur);
}

export function getFsShowHidden(): boolean {
  return readRaw(CLIENT_STORAGE_KEYS.fsShowHidden) === "1";
}

export function setFsShowHidden(show: boolean): void {
  writeRaw(CLIENT_STORAGE_KEYS.fsShowHidden, show ? "1" : "0");
}

export function getFsSort(): FileSortPref {
  const raw = readJson<unknown>(CLIENT_STORAGE_KEYS.fsSort);
  if (!isPlainRecord(raw)) return { ...DEFAULT_FS_SORT };
  const field: FileSortField =
    raw.field === "size" || raw.field === "mtime" || raw.field === "name"
      ? raw.field
      : DEFAULT_FS_SORT.field;
  const dir: FileSortDir =
    raw.dir === "desc" || raw.dir === "asc" ? raw.dir : DEFAULT_FS_SORT.dir;
  const dirsFirst =
    typeof raw.dirsFirst === "boolean" ? raw.dirsFirst : DEFAULT_FS_SORT.dirsFirst;
  return { field, dir, dirsFirst };
}

export function setFsSort(pref: FileSortPref): void {
  writeJson(CLIENT_STORAGE_KEYS.fsSort, pref);
}

export function getExplorerSort(): ExplorerSortMode {
  const raw = readRaw(CLIENT_STORAGE_KEYS.explorerSort);
  if (raw === "name-asc" || raw === "mtime-desc" || raw === "size-desc" || raw === "smart") {
    return raw;
  }
  return "smart";
}

export function setExplorerSort(mode: ExplorerSortMode): void {
  writeRaw(CLIENT_STORAGE_KEYS.explorerSort, mode);
}

export function getExplorerShortcutOrder(deviceId: string): string[] {
  const map = readJson<unknown>(CLIENT_STORAGE_KEYS.explorerShortcutOrder);
  if (!isPlainRecord(map)) return [];
  const raw = map[deviceId];
  if (!Array.isArray(raw)) return [];
  return raw.filter((k): k is string => typeof k === "string");
}

export function setExplorerShortcutOrder(deviceId: string, keys: string[]): void {
  const prev = readJson<unknown>(CLIENT_STORAGE_KEYS.explorerShortcutOrder);
  const next = isPlainRecord(prev) ? { ...prev } : {};
  next[deviceId] = keys;
  writeJson(CLIENT_STORAGE_KEYS.explorerShortcutOrder, next);
}

// ---------------------------------------------------------------------------
// MQTT Workbench UI State
// ---------------------------------------------------------------------------

export function getMqttDeviceUiMap(): Record<string, MqttDeviceUiState> {
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.mqttDeviceUi);
  if (!isPlainRecord(parsed)) return {};
  const out: Record<string, MqttDeviceUiState> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (isPlainRecord(v)) {
      const partial = v as Partial<MqttDeviceUiState>;
      out[k] = {
        ...DEFAULT_MQTT_DEVICE_UI,
        ...partial,
        downSelection: isPlainRecord(partial.downSelection)
          ? {
              groupId: typeof partial.downSelection.groupId === "string" ? partial.downSelection.groupId : null,
              subtopic: typeof partial.downSelection.subtopic === "string" ? partial.downSelection.subtopic : null,
            }
          : { ...DEFAULT_MQTT_DEVICE_UI.downSelection },
        upSelection: isPlainRecord(partial.upSelection)
          ? {
              groupId: typeof partial.upSelection.groupId === "string" ? partial.upSelection.groupId : null,
              subtopic: typeof partial.upSelection.subtopic === "string" ? partial.upSelection.subtopic : null,
            }
          : { ...DEFAULT_MQTT_DEVICE_UI.upSelection },
        pinnedKeys: Array.isArray(partial.pinnedKeys)
          ? partial.pinnedKeys.filter((x): x is string => typeof x === "string")
          : [],
        publishHistory: Array.isArray(partial.publishHistory)
          ? partial.publishHistory.slice(0, 8)
          : [],
      };
    }
  }
  return out;
}

export function setMqttDeviceUiMap(map: Record<string, MqttDeviceUiState>): void {
  writeJson(CLIENT_STORAGE_KEYS.mqttDeviceUi, map);
}

export function getMqttGlobalUi(): MqttGlobalUiState {
  const parsed = readJson<unknown>(CLIENT_STORAGE_KEYS.mqttGlobalUi);
  if (!isPlainRecord(parsed)) return { ...DEFAULT_MQTT_GLOBAL_UI };
  return { ...DEFAULT_MQTT_GLOBAL_UI, ...(parsed as Partial<MqttGlobalUiState>) };
}

export function setMqttGlobalUi(state: MqttGlobalUiState): void {
  writeJson(CLIENT_STORAGE_KEYS.mqttGlobalUi, state);
}

// ---------------------------------------------------------------------------
// Cascading Cleanup When a Device Is Deleted
// ---------------------------------------------------------------------------

export function purgeDeviceClientStorage(deviceId: string): void {
  if (!deviceId) return;

  // 1. Recent devices & dock order lists
  for (const key of [
    CLIENT_STORAGE_KEYS.recentDevices,
    CLIENT_STORAGE_KEYS.dockTabOrder,
    CLIENT_STORAGE_KEYS.dockPinnedOrder,
    CLIENT_STORAGE_KEYS.dockRecentOrder,
  ]) {
    const listRaw = readJson<unknown>(key);
    if (Array.isArray(listRaw) && listRaw.includes(deviceId)) {
      const next = listRaw.filter((id): id is string => typeof id === "string" && id !== deviceId);
      writeJson(key, next);
    }
  }

  // 1b. Last active device
  if (getLastActiveDeviceId() === deviceId) {
    setLastActiveDeviceId(null);
  }

  // 2. Last opened web target per device
  const webMap = readJson<unknown>(CLIENT_STORAGE_KEYS.webLastByDevice);
  if (isPlainRecord(webMap) && Object.prototype.hasOwnProperty.call(webMap, deviceId)) {
    const next = { ...webMap };
    delete next[deviceId];
    writeJson(CLIENT_STORAGE_KEYS.webLastByDevice, next);
  }

  // 3. FileStudio last visited paths per endpoint
  const fsPaths = readJson<unknown>(CLIENT_STORAGE_KEYS.fsLastPaths);
  if (isPlainRecord(fsPaths) && Object.prototype.hasOwnProperty.call(fsPaths, deviceId)) {
    const next = { ...fsPaths };
    delete next[deviceId];
    writeJson(CLIENT_STORAGE_KEYS.fsLastPaths, next);
  }

  // 4. FileStudio last selected left/right endpoints
  const fsEndpoints = readJson<unknown>(CLIENT_STORAGE_KEYS.fsLastEndpoints);
  if (isPlainRecord(fsEndpoints)) {
    const next = { ...fsEndpoints };
    let changed = false;
    if (next.left === deviceId) {
      delete next.left;
      changed = true;
    }
    if (next.right === deviceId) {
      delete next.right;
      changed = true;
    }
    if (changed) {
      writeJson(CLIENT_STORAGE_KEYS.fsLastEndpoints, next);
    }
  }

  // 4b. Explorer per-device shortcut order
  const exShortcuts = readJson<unknown>(CLIENT_STORAGE_KEYS.explorerShortcutOrder);
  if (isPlainRecord(exShortcuts) && Object.prototype.hasOwnProperty.call(exShortcuts, deviceId)) {
    const next = { ...exShortcuts };
    delete next[deviceId];
    writeJson(CLIENT_STORAGE_KEYS.explorerShortcutOrder, next);
  }

  // 4c. Device web per-device recents
  const webRecents = readJson<unknown>(CLIENT_STORAGE_KEYS.webRecentsByDevice);
  if (isPlainRecord(webRecents) && Object.prototype.hasOwnProperty.call(webRecents, deviceId)) {
    const next = { ...webRecents };
    delete next[deviceId];
    writeJson(CLIENT_STORAGE_KEYS.webRecentsByDevice, next);
  }

  // 5. MQTT per-device UI state
  const mqttDevUi = readJson<unknown>(CLIENT_STORAGE_KEYS.mqttDeviceUi);
  if (isPlainRecord(mqttDevUi) && Object.prototype.hasOwnProperty.call(mqttDevUi, deviceId)) {
    const next = { ...mqttDevUi };
    delete next[deviceId];
    writeJson(CLIENT_STORAGE_KEYS.mqttDeviceUi, next);
  }

  // 6. MQTT global last selected device
  const mqttGlobal = readJson<unknown>(CLIENT_STORAGE_KEYS.mqttGlobalUi);
  if (isPlainRecord(mqttGlobal) && mqttGlobal.lastDeviceId === deviceId) {
    writeJson(CLIENT_STORAGE_KEYS.mqttGlobalUi, { ...mqttGlobal, lastDeviceId: null });
  }

  // 7. Terminal per-device recent commands
  const termRecents = readJson<unknown>(CLIENT_STORAGE_KEYS.termRecentCommands);
  if (isPlainRecord(termRecents) && Object.prototype.hasOwnProperty.call(termRecents, deviceId)) {
    const next = { ...termRecents };
    delete next[deviceId];
    writeJson(CLIENT_STORAGE_KEYS.termRecentCommands, next);
  }
}

export function getDismissedUpdateVersion(): string | null {
  const raw = readRaw(CLIENT_STORAGE_KEYS.dismissedUpdateVersion)?.trim();
  return raw ? raw : null;
}

export function setDismissedUpdateVersion(version: string | null): void {
  const cleaned = version?.trim();
  if (!cleaned) {
    removeRaw(CLIENT_STORAGE_KEYS.dismissedUpdateVersion);
    return;
  }
  writeRaw(CLIENT_STORAGE_KEYS.dismissedUpdateVersion, cleaned);
}

export const clientStorage = {
  keys: CLIENT_STORAGE_KEYS,
  getRecentDevices,
  setRecentDevices,
  getLastActiveDeviceId,
  setLastActiveDeviceId,
  getDockTabOrder,
  setDockTabOrder,
  getDockPinnedOrder,
  setDockPinnedOrder,
  getDockRecentOrder,
  setDockRecentOrder,
  getDockDensity,
  setDockDensity,
  getCompactDevices,
  setCompactDevices,
  getShowLineNumbers,
  setShowLineNumbers,
  getMonoFont,
  setMonoFont,
  getLogFontWeight,
  setLogFontWeight,
  getTermPinned,
  setTermPinned,
  getTermRecentCommands,
  recordTermRecentCommand,
  getTermTemplateVarValues,
  saveTermTemplateVarValues,
  getWebShortcuts,
  setWebShortcuts,
  getWebLastTarget,
  setWebLastTarget,
  getWebRecents,
  recordWebRecent,
  removeWebRecent,
  getFsLastPaths,
  setFsLastPath,
  getFsLastEndpoints,
  setFsLastEndpoint,
  getFsShowHidden,
  setFsShowHidden,
  getFsSort,
  setFsSort,
  getExplorerSort,
  setExplorerSort,
  getExplorerShortcutOrder,
  setExplorerShortcutOrder,
  getMqttDeviceUiMap,
  setMqttDeviceUiMap,
  getMqttGlobalUi,
  setMqttGlobalUi,
  getDismissedUpdateVersion,
  setDismissedUpdateVersion,
  purgeDeviceClientStorage,
};
