export interface DeviceGroup {
  id: string;
  name: string;
  sortOrder: number;
  createdAt: string;
}

export interface DeviceRoute {
  id: string;
  deviceId: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: "none" | "password" | "key" | string;
  keyPath: string;
  jumpDeviceId: string | null;
  isActive: boolean;
  sortOrder: number;
  hasSecret: boolean;
}

export interface DeviceRecord {
  id: string;
  name: string;
  shortCode: string;
  kind: "edge" | "server" | "jump" | "local" | string;
  groupId: string;
  favorite: boolean;
  host: string;
  port: number;
  username: string;
  authType: "none" | "password" | "key" | string;
  keyPath: string;
  jumpDeviceId: string | null;
  isJumpHost: boolean;
  hostDeviceId: string | null;
  boardRole: string;
  logRoot: string;
  defaultDir: string;
  termInitCmd: string;
  termAutoCdDefault: boolean;
  termReinitOnReconnect: boolean;
  webPort: number | null;
  notes: string;
  sortOrder: number;
  hasSecret: boolean;
  routes: DeviceRoute[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateDeviceInput {
  name: string;
  shortCode?: string;
  kind?: string;
  groupId?: string;
  favorite?: boolean;
  host: string;
  port?: number;
  username?: string;
  authType?: string;
  keyPath?: string;
  password?: string;
  passphrase?: string;
  copySecretFromDeviceId?: string;
  jumpDeviceId?: string | null;
  isJumpHost?: boolean;
  hostDeviceId?: string | null;
  boardRole?: string;
  logRoot?: string;
  defaultDir?: string;
  termInitCmd?: string;
  termAutoCdDefault?: boolean;
  termReinitOnReconnect?: boolean;
  webPort?: number | null;
  notes?: string;
}

export interface UpdateDeviceInput {
  name?: string;
  shortCode?: string;
  kind?: string;
  groupId?: string;
  favorite?: boolean;
  host?: string;
  port?: number;
  username?: string;
  authType?: string;
  keyPath?: string;
  password?: string;
  passphrase?: string;
  clearSecret?: boolean;
  jumpDeviceId?: string | null;
  isJumpHost?: boolean;
  hostDeviceId?: string | null;
  boardRole?: string;
  logRoot?: string;
  defaultDir?: string;
  termInitCmd?: string;
  termAutoCdDefault?: boolean;
  termReinitOnReconnect?: boolean;
  webPort?: number | null;
  notes?: string;
  sortOrder?: number;
}

export type DeviceLifecyclePhase =
  | { phase: "cold" }
  | { phase: "connecting"; attempt: number }
  | { phase: "active"; latencyMs: number; connectedAt: string }
  | { phase: "warmIdle"; since: string; latencyMs: number }
  | { phase: "cool"; cooledAt: string }
  | { phase: "reconnecting"; attempt: number; nextRetryMs: number; reason: string }
  | { phase: "offline"; reason: string };

export type DataFreshness = "live" | "syncing" | "warmPaused" | "cachedStale" | "empty";

export type LeaseKind =
  | { kind: "foreground" }
  | { kind: "comparePane"; id: string }
  | { kind: "activeTransfer"; id: string }
  | { kind: "activeTerminal"; id: string }
  | { kind: "portForward"; id: string }
  | { kind: "deviceBrowser"; id: string };

export interface DeviceRuntimeSnapshot {
  deviceId: string;
  connEpoch: number;
  phase: DeviceLifecyclePhase;
  freshness: DataFreshness;
  catchingUp: boolean;
  lastSyncedAt: string | null;
  activeRouteLabel: string;
  leases: LeaseKind[];
  hasTransport: boolean;
  updatedAt: string;
}

export interface RuntimePoolStats {
  activeCount: number;
  warmCount: number;
  maxWarmDevices: number;
  coolCount: number;
  reconnectingCount: number;
  offlineCount: number;
}

export interface Bookmark {
  id: string;
  scope: "remote" | "local" | string;
  label: string;
  path: string;
  isLogs: boolean;
  sortOrder: number;
}

export interface WebShortcutRecord {
  id: string;
  deviceId: string | null;
  label: string;
  scheme: "http" | "https" | string;
  host: string;
  port: number;
  path: string;
  sortOrder: number;
  createdAt: string;
}

export interface UpsertWebShortcutInput {
  id?: string | null;
  deviceId?: string | null;
  label: string;
  scheme?: "http" | "https" | string;
  host?: string;
  port: number;
  path?: string;
  sortOrder?: number;
}

export type SnippetScopeType = "global" | "group" | "device";
export type SnippetExecMode = "run" | "insert" | "new_tab" | "split_right";

export interface TerminalSnippet {
  id: string;
  label: string;
  command: string;
  description: string;
  scopeType: SnippetScopeType | string;
  scopeId: string | null;
  category: string;
  execMode: SnippetExecMode | string;
  cwd: string;
  skipDeviceInit: boolean;
  confirmBeforeRun: boolean;
  sortOrder: number;
}

export interface UpsertSnippetInput {
  id?: string | null;
  label: string;
  command: string;
  description?: string;
  scopeType?: SnippetScopeType;
  scopeId?: string | null;
  category?: string;
  execMode?: SnippetExecMode;
  cwd?: string;
  skipDeviceInit?: boolean;
  confirmBeforeRun?: boolean;
}

export type HighlightTone =
  | "err"
  | "warn"
  | "amber"
  | "ok"
  | "teal"
  | "cyan"
  | "info"
  | "indigo"
  | "purple"
  | "pink";

export interface DeviceOrderItem {
  id: string;
  groupId: string;
  sortOrder: number;
}

export interface UpsertRouteInput {
  id?: string;
  deviceId: string;
  name: string;
  host: string;
  port?: number;
  username?: string;
  authType?: string;
  keyPath?: string;
  password?: string;
  jumpDeviceId?: string | null;
  isActive?: boolean;
}

export interface HighlightRule {
  id: string;
  keyword: string;
  tone: HighlightTone;
  enabled: boolean;
  isRegex: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  sortOrder: number;
}

export interface AppPreferences {
  uiTheme: string;
  termTheme: string;
  fontSize: number;
  defaultWrap: boolean;
  groupByDay: boolean;
  showSnippets: boolean;
  termDefaultDock: "bottom" | "right" | string;
  maxLogLines: number;
  autoReconnect: boolean;
  safeIpEdit: boolean;
  maxWarmDevices: number;
  warmIdleTimeoutSecs: number;
  terminalIdleTimeoutSecs: number;
  keepaliveIntervalSecs: number;
  updateSource: "auto" | "gitee" | "github" | "custom" | string;
  updateCustomUrl: string;
  updateAutoCheck: boolean;
}

export type UpdateInstallMode = "inApp" | "debInstaller" | "installer" | "manual";

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  sourceUsed: string;
  installMode: UpdateInstallMode;
  packageFormat: string;
  target: string;
  releaseNotes: string;
  releaseUrl: string;
  publishedAt: string | null;
  assetName: string | null;
  assetSize: number | null;
  signed: boolean;
  pubkeyConfigured: boolean;
  checkedAt: string;
  warning: string | null;
}

export interface UpdateProgressEvent {
  phase:
    | "checking"
    | "downloading"
    | "verifying"
    | "installing"
    | "readyToRestart"
    | "downloaded"
    | "cancelled"
    | "error";
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  message: string;
  filePath: string | null;
  sha256Verified: boolean;
}

export interface LegacyImportReport {
  importedDevices: number;
  importedRoutes: number;
  importedSecrets: number;
  importedBookmarks: number;
  skipped: boolean;
  message: string;
}

export interface LogFileItem {
  name: string;
  path: string;
  size: number;
  mtime: number;
  isGz: boolean;
  active: boolean;
}

export interface LogDateGroup {
  date: string;
  label: string;
  isToday: boolean;
  files: LogFileItem[];
}

export interface LogSubdirItem {
  name: string;
  path: string;
}

export interface LogTreeResponse {
  deviceId: string;
  resolvedRoot: string;
  connEpoch: number;
  dates: LogDateGroup[];
  subdirs?: LogSubdirItem[];
}

export interface LogSnapshot {
  deviceId: string;
  path: string;
  connEpoch: number;
  freshness: DataFreshness;
  lines: string[];
  startOffset: number;
  byteOffset: number;
  totalBytes: number;
  truncatedBefore: boolean;
  isGz: boolean;
}

export interface LogEarlierChunk {
  deviceId: string;
  path: string;
  lines: string[];
  startOffset: number;
  truncatedBefore: boolean;
}

export interface LogChunkEvent {
  streamId: string;
  deviceId: string;
  path: string;
  connEpoch: number;
  lines: string[];
  byteOffset: number;
  totalBytes: number;
  reset: boolean;
  backfilled: boolean;
}

export type LogStreamState = "syncing" | "live" | "paused" | "error";
export type LogStreamMode = "push" | "poll";

export interface LogStreamStatusEvent {
  streamId: string;
  deviceId: string;
  path: string;
  connEpoch: number;
  state: LogStreamState;
  mode: LogStreamMode | null;
  error: string | null;
  updatedAt: string;
}

export interface TerminalSessionInfo {
  sessionId: string;
  deviceId: string;
  cols: number;
  rows: number;
  connEpoch: number;
  inheritedHistory?: boolean;
}

export interface TerminalDataEvent {
  sessionId: string;
  deviceId: string;
  dataB64: string;
  seq: number;
}

export interface TerminalScrollback {
  dataB64: string;
  seq: number;
  inAltScreen?: boolean;
  altTruncated?: boolean;
}

export interface TerminalExitEvent {
  sessionId: string;
  deviceId: string;
  reason: string;
  recoverable?: boolean;
}

export type FileEndpoint =
  | { kind: "local" }
  | { kind: "device"; deviceId: string };

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  mtime: number;
  mode: number;
  editable: boolean;
}

export interface DirListing {
  resolvedPath: string;
  entries: FileEntry[];
}

export interface FileStatInfo {
  path: string;
  name: string;
  isDir: boolean;
  isSymlink: boolean;
  symlinkTarget: string | null;
  size: number;
  mtime: number;
  mode: number;
  owner: string | null;
  group: string | null;
}

export interface DirSizeInfo {
  bytes: number;
  items: number | null;
}

export interface FileSha256Info {
  path: string;
  sha256: string;
  size: number;
}

export interface TextFileContent {
  path: string;
  content: string;
  size: number;
  mtime: number;
}

export type PreviewCategory =
  | "image"
  | "audio"
  | "video"
  | "pdf"
  | "markdown"
  | "archive"
  | "text"
  | "pointCloud"
  | "unsupported";

export interface PreviewLinkInfo {
  isLocal: boolean;
  hopCount: number;
  isMultihop: boolean;
  latencyMs: number;
  meteredHint: boolean;
}

export interface PreviewInspectResult {
  sessionId: string;
  path: string;
  name: string;
  size: number;
  mtime: number;
  mode: number;
  mime: string;
  category: PreviewCategory;
  formatBadge: string;
  imageWidth: number | null;
  imageHeight: number | null;
  imageBitDepth: number | null;
  imageColorType: string | null;
  isRawPcm: boolean;
  isPnmImage: boolean;
  magicSummary: string | null;
  unsupportedReason: string | null;
  linkInfo: PreviewLinkInfo;
  cached: boolean;
  guardBytes: number;
  requiresConfirm: boolean;
  streamUrl: string | null;
  companionYamlPath: string | null;
  canOpenAsText: boolean;
}

export interface ArchiveEntryItem {
  path: string;
  isDir: boolean;
  size: number;
  compressedSize: number | null;
  mtime: string | null;
}

export interface ArchiveListResult {
  archiveType: string;
  entries: ArchiveEntryItem[];
  totalCount: number;
  truncated: boolean;
  totalUncompressedBytes: number;
  note: string | null;
}

export interface PreviewOpenExternalResult {
  localPath: string;
  bytesDownloaded: number;
  fromCache: boolean;
}

export interface PreviewStreamStats {
  sessionId: string;
  bytesTransferred: number;
  fromCache: boolean;
}

export interface PointCloudBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface PointCloudPrepareResult {
  sessionId: string;
  streamUrl: string;
  totalPoints: number;
  renderedPoints: number;
  hasIntensity: boolean;
  hasRgb: boolean;
  bounds: PointCloudBounds;
  intensityMin: number;
  intensityMax: number;
  fromCache: boolean;
  bytesDownloaded: number;
}

export interface FileFingerprint {
  path: string;
  size: number;
  digest: string;
  full: boolean;
}

export type TransferState = "queued" | "running" | "done" | "failed" | "cancelled";
export type TransferJobKind = "transfer" | "extract";

export interface TransferJob {
  id: string;
  jobKind?: TransferJobKind;
  label: string;
  srcLabel: string;
  dstLabel: string;
  dstEndpointKey?: string;
  dstDir?: string;
  itemNames?: string[];
  transportMode?: "direct" | "relay" | string | null;
  state: TransferState;
  bytesDone: number;
  bytesTotal: number;
  speedBps: number;
  error: string | null;
  createdAt: string;
}

export interface BrowserTunnelInfo {
  tunnelId: string;
  deviceId: string;
  remoteHost: string;
  remotePort: number;
  localPort: number;
  scheme: string;
  localUrl: string;
  mode?: "proxy" | "forward";
  hasWindow?: boolean;
}

export interface DevWebWindowState {
  tunnelId: string;
  winLabel: string;
  barLabel: string;
  pageLabel: string;
  deviceId: string;
  deviceName: string;
  mode: "proxy" | "forward" | string;
  isDirectLocal: boolean;
  currentUrl: string;
  displayUrl: string;
  remoteHost: string;
  remotePort: number;
  scheme: "http" | "https" | string;
  path: string;
  loading: boolean;
  zoom: number;
}

export interface DevWebBarBootstrap {
  state: DevWebWindowState;
  preferences: AppPreferences;
  platform: string;
}

export interface BoardPresetRecord {
  id: string;
  role: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  logRoot: string;
  defaultDir: string;
  note: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertBoardPresetInput {
  id?: string | null;
  role: string;
  host: string;
  port?: number;
  username: string;
  /** Omit (undefined) to preserve existing password on edit; pass "" to clear */
  password?: string;
  logRoot?: string;
  defaultDir?: string;
  note?: string;
  sortOrder?: number;
}

export interface BundleSections {
  devices: boolean;
  bookmarks: boolean;
  snippets: boolean;
  highlightRules: boolean;
  mqtt: boolean;
  webShortcuts: boolean;
  boardPresets: boolean;
}

export type BundleImportMode = "merge" | "overwrite";

export interface BundleSecretCounts {
  devices: number;
  routes: number;
  mqttBrokers: number;
  boardPresets: number;
}

export interface EncryptedSecretsEnvelope {
  version: number;
  kdf: string;
  iterations: number;
  salt: string;
  cipher: string;
  ciphertext: string;
  counts?: BundleSecretCounts;
}

export interface BundleImportOptions {
  sections: BundleSections;
  mode: BundleImportMode;
  passphrase?: string;
}

export interface BundleImportReport {
  devicesAdded: number;
  devicesUpdated: number;
  bookmarksImported: number;
  snippetsImported: number;
  highlightRulesImported: number;
  mqttBrokersImported: number;
  mqttSubscriptionsImported: number;
  webShortcutsImported?: number;
  boardPresetsImported?: number;
  secretsImported?: number;
  secretsSkipped?: boolean;
}

export interface TeamInventoryBundle {
  version: number;
  exportedAt: string;
  includedSections?: string[];
  groups: DeviceGroup[];
  devices: DeviceRecord[];
  bookmarks: Bookmark[];
  snippets: TerminalSnippet[];
  highlightRules: HighlightRule[];
  mqttBrokers?: MqttBrokerRecord[];
  mqttSubscriptions?: MqttSubscriptionRecord[];
  webShortcuts?: WebShortcutRecord[];
  boardPresets?: BoardPresetRecord[];
  encryptedSecrets?: EncryptedSecretsEnvelope;
}

export interface BootstrapPayload {
  groups: DeviceGroup[];
  devices: DeviceRecord[];
  bookmarks: Bookmark[];
  webShortcuts?: WebShortcutRecord[];
  snippets: TerminalSnippet[];
  highlightRules: HighlightRule[];
  boardPresets?: BoardPresetRecord[];
  preferences: AppPreferences;
  runtimes: DeviceRuntimeSnapshot[];
  poolStats: RuntimePoolStats;
  transfers: TransferJob[];
  legacyImport: LegacyImportReport | null;
  appVersion: string;
  gitCommit?: string;
  platform: string;
  arch?: string;
  packageFormat?: string;
  updaterConfigured?: boolean;
  dataDir: string;
  logDir?: string;
  renderMode?: string;
  softwareRenderer?: boolean;
}

export type MqttProtocolVersion = "3.1.1" | "5.0";
export type MqttTransport = "tcp" | "tls" | "ws" | "wss";

export interface MqttBrokerRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  clientId: string;
  protocolVersion: MqttProtocolVersion;
  transport: MqttTransport;
  wsPath: string;
  username: string;
  hasPassword: boolean;
  useTls: boolean;
  tlsInsecure: boolean;
  caCertPath: string;
  clientCertPath: string;
  clientKeyPath: string;
  viaDeviceSsh: boolean;
  keepAliveSecs: number;
  cleanSession: boolean;
  isDefault?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertMqttBrokerInput {
  id?: string | null;
  name: string;
  host: string;
  port?: number;
  clientId?: string;
  protocolVersion?: MqttProtocolVersion;
  transport?: MqttTransport;
  wsPath?: string;
  username?: string;
  password?: string;
  clearPassword?: boolean;
  useTls?: boolean;
  tlsInsecure?: boolean;
  caCertPath?: string;
  clientCertPath?: string;
  clientKeyPath?: string;
  viaDeviceSsh?: boolean;
  keepAliveSecs?: number;
  cleanSession?: boolean;
  isDefault?: boolean;
}

export interface MqttBrokerTestInput {
  brokerId?: string | null;
  deviceId?: string | null;
  host: string;
  port: number;
  clientId?: string;
  protocolVersion?: MqttProtocolVersion;
  transport?: MqttTransport;
  wsPath?: string;
  username?: string;
  password?: string;
  clearPassword?: boolean;
  useTls?: boolean;
  tlsInsecure?: boolean;
  caCertPath?: string;
  clientCertPath?: string;
  clientKeyPath?: string;
  viaDeviceSsh?: boolean;
  keepAliveSecs?: number;
  cleanSession?: boolean;
  isDefault?: boolean;
}

export interface MqttBrokerTestResult {
  ok: boolean;
  latencyMs: number;
  protocolVersion: string;
  transport: string;
  resolvedClientId: string;
  message: string;
}

export interface DeviceMqttProfile {
  deviceId: string;
  brokerId: string | null;
  clientId: string;
  updatedAt: string;
}

export type MqttDirection = "down" | "up";

export interface MqttSubscriptionRecord {
  id: string;
  deviceId: string;
  alias: string;
  topicFilter: string;
  direction: MqttDirection;
  qos: number;
  color: string;
  enabled: boolean;
  sortOrder: number;
  createdAt: string;
}

export interface UpsertMqttSubscriptionInput {
  id?: string | null;
  deviceId: string;
  alias?: string;
  topicFilter: string;
  direction?: MqttDirection;
  qos?: number;
  color?: string;
  enabled?: boolean;
}

export interface MqttSubtopicSummary {
  subtopic: string;
  fullTopicSample: string;
  totalCount: number;
  bufferedCount: number;
  retainedBytes?: number;
  firstTsMs?: number;
  lastSeq: number;
  lastTsMs: number;
  lastSizeBytes: number;
  msgPerSec: number;
  lastPayloadPreview: string;
}

export interface MqttGroupSummary {
  groupId: string;
  totalCount: number;
  bufferedCount: number;
  lastSeq: number;
  subtopics: MqttSubtopicSummary[];
}

export type MqttConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export interface MqttDeviceSummary {
  deviceId: string;
  brokerId: string | null;
  brokerLabel: string;
  activeClientId: string | null;
  state: MqttConnectionState;
  error: string | null;
  connectedSinceMs: number | null;
  totalReceived: number;
  retainedMsgs?: number;
  retainedBytes?: number;
  perSubtopicCap?: number;
  maxBufferBytes?: number;
  groups: MqttGroupSummary[];
}

export interface MqttBufferPolicy {
  perSubtopicCap: number;
  maxBufferBytes: number;
  clearOnReconnect: boolean;
}

export interface MqttSubtopicTarget {
  groupId: string;
  subtopic: string;
}

export interface MqttExportResult {
  path: string;
  count: number;
  bytes: number;
}

export interface MqttMessageRecord {
  seq: number;
  groupId: string;
  direction: MqttDirection;
  subtopic: string;
  topic: string;
  payload: string;
  isBinary: boolean;
  isJson: boolean;
  qos: number;
  retain: boolean;
  sizeBytes: number;
  timestampMs: number;
  payloadTruncated?: boolean;
}

export interface MqttMessagesPage {
  messages: MqttMessageRecord[];
  latestSeq: number;
  totalCount: number;
  bufferedCount: number;
  truncated: boolean;
}

export interface MqttBootstrapPayload {
  devices: DeviceRecord[];
  groups: DeviceGroup[];
  preferences: AppPreferences;
  brokers: MqttBrokerRecord[];
  activeDeviceIds: string[];
  summaries?: MqttDeviceSummary[];
  mainDeviceId: string | null;
  softwareRenderer?: boolean;
}

export interface MqttPeriodicStartInput {
  deviceId: string;
  name?: string | null;
  topic: string;
  payload: string;
  qos?: number;
  retain?: boolean;
  intervalMs: number;
  maxCount?: number | null;
}

export interface MqttPeriodicTaskSnapshot {
  id: string;
  deviceId: string;
  name: string;
  topic: string;
  payload: string;
  qos: number;
  retain: boolean;
  intervalMs: number;
  maxCount: number | null;
  sentCount: number;
  running: boolean;
  lastSentMs: number | null;
  lastError: string | null;
  createdAtMs: number;
}

export interface MqttPeriodicDeviceState {
  deviceId: string;
  revision: number;
  tasks: MqttPeriodicTaskSnapshot[];
}

export interface MqttPeriodicTaskStats {
  id: string;
  sentCount: number;
  running: boolean;
  lastSentMs: number | null;
  lastError: string | null;
}

export type MqttPeriodicDeviceEvent =
  | {
      kind: "full";
      deviceId: string;
      revision: number;
      tasks: MqttPeriodicTaskSnapshot[];
    }
  | {
      kind: "stats";
      deviceId: string;
      revision: number;
      stats: MqttPeriodicTaskStats[];
    };

export interface MqttDeviceStatePayload {
  profile: DeviceMqttProfile;
  subscriptions: MqttSubscriptionRecord[];
  summary: MqttDeviceSummary;
  periodicState?: MqttPeriodicDeviceState;
}

export interface MqttFocusEvent {
  deviceId: string | null;
  prefillTopic: string | null;
}

export interface MqttSubUpsertResult {
  subscription: MqttSubscriptionRecord;
  summary: MqttDeviceSummary;
}
