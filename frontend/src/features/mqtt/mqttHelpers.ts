import {
  DEFAULT_MQTT_DEVICE_UI,
  DEFAULT_MQTT_GLOBAL_UI,
  getMqttDeviceUiMap,
  getMqttGlobalUi,
  setMqttDeviceUiMap,
  setMqttGlobalUi,
  type MqttDeviceUiState,
  type MqttDirectionSelection,
  type MqttGlobalUiState,
  type MqttJsonFoldMode,
  type MqttLayoutMode,
  type MqttPublishHistoryItem,
} from "../../core/clientStorage";
import type {
  MqttBrokerRecord,
  MqttDirection,
  MqttMessageRecord,
  MqttTransport,
} from "../../core/types";

export type {
  MqttDeviceUiState,
  MqttDirectionSelection,
  MqttGlobalUiState,
  MqttJsonFoldMode,
  MqttLayoutMode,
  MqttPublishHistoryItem,
};

/**
 * Calm mineral/indigo palette strictly orthogonal to connection status semantics
 * (never uses red/amber/green status colors or high-saturation neon magenta).
 */
export const SUB_COLOR_PALETTE = [
  "#3b6ff0",
  "#11847b",
  "#5b50d6",
  "#0b7ea8",
  "#4f46cc",
  "#64748b",
] as const;

export const DEFAULT_DEVICE_UI: MqttDeviceUiState = DEFAULT_MQTT_DEVICE_UI;

export const DEFAULT_GLOBAL_UI: MqttGlobalUiState = DEFAULT_MQTT_GLOBAL_UI;

export function loadAllDeviceUiState(): Record<string, MqttDeviceUiState> {
  return getMqttDeviceUiMap();
}

export function saveAllDeviceUiState(map: Record<string, MqttDeviceUiState>): void {
  setMqttDeviceUiMap(map);
}

export function loadGlobalUiState(): MqttGlobalUiState {
  return getMqttGlobalUi();
}

export function saveGlobalUiState(state: MqttGlobalUiState): void {
  setMqttGlobalUi(state);
}

export function makeSubtopicKey(groupId: string, subtopic: string): string {
  return `${groupId}\0${subtopic}`;
}

export function parseSubtopicKey(key: string): { groupId: string; subtopic: string } | null {
  const idx = key.indexOf("\0");
  if (idx <= 0) return null;
  return { groupId: key.slice(0, idx), subtopic: key.slice(idx + 1) };
}

/**
 * Collect composite `<groupId>\0<subtopic>` keys for a set of muted/pinned maps.
 */
export function buildCompositeMutedKeys(
  mutedByGroup: Record<string, string[]>,
  pinnedKeys: readonly string[],
  targetGroupIds: readonly string[],
): string[] {
  const out = new Set<string>();
  const groupSet = new Set(targetGroupIds);
  for (const gid of targetGroupIds) {
    const list = mutedByGroup[gid];
    if (list) {
      for (const st of list) {
        out.add(makeSubtopicKey(gid, st));
      }
    }
  }
  for (const pk of pinnedKeys) {
    const parsed = parseSubtopicKey(pk);
    if (parsed && groupSet.has(parsed.groupId)) {
      out.add(pk);
    }
  }
  return Array.from(out);
}

/**
 * Clean user-selected text from logs and check if it looks like an MQTT topic path.
 * Returns normalized topic string or null if selection is ordinary prose/multiline text.
 */
export function normalizeSelectedMqttTopic(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/^['"`(\[{<]+/, "")
    .replace(/['"`)\]}>,;:]+$/, "")
    .trim();
  if (trimmed.length < 3 || trimmed.length > 260) return null;
  if (/[\r\n\t\s]/.test(trimmed)) return null;
  if (!trimmed.includes("/")) return null;
  // Ignore URLs with schemes like http:// or mqtt://
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return null;
  return trimmed;
}

const TOPIC_BOUNDARY_RE = /[\s'"`()\[\]{}<>,;=，。；（）【】]/;

/**
 * Extract the contiguous MQTT topic token surrounding `offset` in a single log line
 * (called ONLY on explicit user right-click — zero background scanning).
 */
export function extractMqttTopicAtOffset(text: string, offset: number): string | null {
  if (!text) return null;
  const clamped = Math.max(0, Math.min(text.length, offset));
  let start = clamped;
  let end = clamped;

  // If pointer landed right after the last char of a token, step left by 1
  if (start > 0 && (start === text.length || TOPIC_BOUNDARY_RE.test(text[start]))) {
    start -= 1;
    end = start;
  }
  if (start >= text.length || TOPIC_BOUNDARY_RE.test(text[start])) {
    return null;
  }

  while (start > 0 && !TOPIC_BOUNDARY_RE.test(text[start - 1])) {
    start -= 1;
  }
  while (end < text.length && !TOPIC_BOUNDARY_RE.test(text[end])) {
    end += 1;
  }

  let token = text.slice(start, end);
  // Strip key prefix like `topic:/robot/sn/state` (but keep `http://...` intact so normalize rejects it)
  if (!token.includes("://")) {
    const colonIdx = token.indexOf(":");
    const slashIdx = token.indexOf("/");
    if (colonIdx > 0 && slashIdx > colonIdx) {
      token = token.slice(colonIdx + 1);
    }
  }
  return normalizeSelectedMqttTopic(token);
}

export interface TopicPrefixSuggestion {
  label: string;
  filter: string;
  recommended?: boolean;
}

/**
 * Generate clickable prefix `/#` subscription candidates from a raw MQTT topic.
 */
export function buildTopicPrefixSuggestions(raw: string): TopicPrefixSuggestion[] {
  const clean = raw.trim();
  if (!clean || !clean.includes("/")) return [];

  const withoutWildcard = clean.endsWith("/#")
    ? clean.slice(0, -2)
    : clean.replace(/\/+$/, "");
  const leadingSlash = withoutWildcard.startsWith("/");
  const segments = withoutWildcard.split("/").filter(Boolean);
  if (segments.length === 0) return [];

  const suggestions: TopicPrefixSuggestion[] = [];
  const seen = new Set<string>();
  const push = (label: string, filter: string, recommended = false) => {
    if (!seen.has(filter)) {
      seen.add(filter);
      suggestions.push({ label, filter, recommended });
    }
  };

  const fullPrefix = `${leadingSlash ? "/" : ""}${segments.join("/")}`;

  if (!clean.endsWith("/#")) {
    if (segments.length >= 2) {
      const parent = `${leadingSlash ? "/" : ""}${segments.slice(0, -1).join("/")}/#`;
      push(`同前缀通配 (${segments[segments.length - 2]}/#)`, parent, true);
    }
    push(`当前层级下全部 (${segments[segments.length - 1]}/#)`, `${fullPrefix}/#`, segments.length < 2);
    push("精确订阅此话题", fullPrefix, false);
  } else {
    push(`当前通配 (${segments[segments.length - 1]}/#)`, `${fullPrefix}/#`, true);
    if (segments.length >= 2) {
      const shallower = `${leadingSlash ? "/" : ""}${segments.slice(0, -1).join("/")}/#`;
      push(`上一级通配 (${segments[segments.length - 2]}/#)`, shallower, false);
    }
  }

  return suggestions;
}

/**
 * Derive a clean default publish topic prefix from a subscription filter.
 */
export function prefixFromSubscriptionFilter(filter: string): string {
  const t = filter.trim();
  if (t === "#") return "";
  if (t.endsWith("/#")) return `${t.slice(0, -1)}`;
  if (t.endsWith("#")) return t.slice(0, -1);
  return t.endsWith("/") ? t : `${t}/`;
}

export function formatMqttTime(tsMs: number): string {
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function formatMqttDateTime(tsMs: number): string {
  const d = new Date(tsMs);
  const yyyy = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mo}-${dd} ${formatMqttTime(tsMs)}`;
}

export interface MqttTypographyMetrics {
  msgFontSize: number;
  lineHeight: number;
  metaFontSize: number;
  metaHeight: number;
  footFontSize: number;
  footHeight: number;
  /** Exact deterministic pixel chrome of a `.mq-entry` excluding payload lines. */
  entryChromeHeight: number;
  railFontSize: number;
  railSubFontSize: number;
  railCountFontSize: number;
  railRowHeight: number;
  railSubRowHeight: number;
}

/**
 * Compute deterministic integer CSS pixel metrics for both the MQTT message feed
 * (synced 1:1 with TanStack Virtual `estimateSize`) and the left subscription rail.
 *
 * `.mq-entry` vertical box math:
 *   paddingTop (6) + metaHeight + metaMarginBottom (3)
 *   + prePaddingBottom (3)
 *   + footHeight + paddingBottom (6) + borderBottom (1)
 *   = metaHeight + footHeight + 19
 */
export function computeMqttTypographyMetrics(
  rawMsgFontSize?: number,
  rawRailFontSize?: number,
): MqttTypographyMetrics {
  const msgFontSize = Math.round(
    Math.max(10, Math.min(20, typeof rawMsgFontSize === "number" && Number.isFinite(rawMsgFontSize) ? rawMsgFontSize : 12)),
  );
  const railFontSize = Math.round(
    Math.max(10, Math.min(18, typeof rawRailFontSize === "number" && Number.isFinite(rawRailFontSize) ? rawRailFontSize : 12)),
  );
  const lineHeight = Math.max(18, Math.round(msgFontSize * 1.56));
  const metaFontSize = Math.max(10, Math.min(16, msgFontSize - 1));
  const metaHeight = Math.max(20, Math.round(metaFontSize * 1.75));
  const footFontSize = Math.max(10, Math.min(14, msgFontSize - 1.5));
  const footHeight = Math.max(16, Math.round(footFontSize * 1.55));
  const entryChromeHeight = metaHeight + footHeight + 19;

  const railSubFontSize = Math.max(10, Math.min(17, railFontSize - 0.5));
  const railCountFontSize = Math.max(9.5, Math.min(14, railFontSize - 1.5));
  const railRowHeight = Math.max(24, Math.round(railFontSize * 2.15));
  const railSubRowHeight = Math.max(22, Math.round(railFontSize * 2.0));

  return {
    msgFontSize,
    lineHeight,
    metaFontSize,
    metaHeight,
    footFontSize,
    footHeight,
    entryChromeHeight,
    railFontSize,
    railSubFontSize,
    railCountFontSize,
    railRowHeight,
    railSubRowHeight,
  };
}

/**
 * Strict target filter ensuring a selected subtopic NEVER mixes messages from other topics/groups.
 */
export function filterMessagesByStreamTarget(
  messages: readonly MqttMessageRecord[],
  groupIds: readonly string[],
  subtopic: string | null,
  mutedKeys: readonly string[],
): MqttMessageRecord[] {
  if (messages.length === 0 || groupIds.length === 0) return [];
  const groupSet = new Set(groupIds);
  if (subtopic !== null) {
    return messages.filter((m) => groupSet.has(m.groupId) && m.subtopic === subtopic);
  }
  if (mutedKeys.length === 0) {
    return messages.filter((m) => groupSet.has(m.groupId));
  }
  const mutedSet = new Set(mutedKeys);
  return messages.filter(
    (m) =>
      groupSet.has(m.groupId) &&
      !mutedSet.has(m.subtopic) &&
      !mutedSet.has(`${m.groupId}\0${m.subtopic}`),
  );
}

export function formatSubtopicRate(msgPerSec: number, totalCount: number): string {
  if (msgPerSec >= 1) {
    return `${msgPerSec >= 10 ? Math.round(msgPerSec) : msgPerSec.toFixed(1)}/s`;
  }
  if (msgPerSec > 0) {
    return `${msgPerSec.toFixed(1)}/s`;
  }
  return String(totalCount);
}

export const MQTT_COLLAPSED_LINE_LIMIT = 20;
export const MQTT_SMART_MAX_LINES = 160;
export const MQTT_SMART_ARRAY_FOLD_LEN = 12;
export const MQTT_SMART_STRING_FOLD_LEN = 240;
export const MQTT_COLLAPSED_BAR_HEIGHT = 24;
export const MQTT_DIFF_MAX_BYTES = 8 * 1024;
export const MQTT_PRETTY_MAX_BYTES = 64 * 1024;

export const MQTT_FOLD_MODE_PRESETS: ReadonlyArray<{
  id: MqttJsonFoldMode;
  label: string;
  desc: string;
}> = [
  { id: "smart", label: "智能", desc: "常规 JSON 完整展开，仅自动折起超长数组/字符串" },
  { id: "all", label: "全展", desc: "完整展示每一行，不做自动折叠" },
  { id: "compact", label: "紧凑", desc: "每帧最多显示 20 行预览，适合高频刷屏扫读" },
];

export function normalizeMqttJsonFoldMode(mode: unknown): MqttJsonFoldMode {
  if (mode === "all" || mode === "compact" || mode === "smart") return mode;
  return "smart";
}

export function getMqttLineFoldLimit(mode: MqttJsonFoldMode): number {
  if (mode === "all") return Number.POSITIVE_INFINITY;
  if (mode === "compact") return MQTT_COLLAPSED_LINE_LIMIT;
  return MQTT_SMART_MAX_LINES;
}

function isShortPrimitive(val: unknown): boolean {
  if (val === null || typeof val === "number" || typeof val === "boolean") return true;
  if (typeof val === "string") return val.length <= 24;
  return false;
}

function stringifySmartJson(
  value: unknown,
  indentLevel: number,
  ownerKey: string | null,
  foldedFields: string[],
): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") {
    if (value.length > MQTT_SMART_STRING_FOLD_LEN) {
      foldedFields.push(ownerKey || "长文本");
      const preview = value.slice(0, 88);
      return JSON.stringify(`${preview}…（共 ${value.length} 字符）`);
    }
    return JSON.stringify(value);
  }

  const pad = "  ".repeat(indentLevel);
  const childPad = "  ".repeat(indentLevel + 1);

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.length > MQTT_SMART_ARRAY_FOLD_LEN) {
      foldedFields.push(ownerKey || "数组");
      const head = value.slice(0, 2);
      if (head.every(isShortPrimitive)) {
        const headText = head.map((v) => JSON.stringify(v)).join(", ");
        return `[${headText}, … 共 ${value.length} 项]`;
      }
      return `[ … 共 ${value.length} 项 ]`;
    }
    const items = value.map(
      (item) => `${childPad}${stringifySmartJson(item, indentLevel + 1, null, foldedFields)}`,
    );
    return `[\n${items.join(",\n")}\n${pad}]`;
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    const lines = entries.map(
      ([k, v]) =>
        `${childPad}${JSON.stringify(k)}: ${stringifySmartJson(v, indentLevel + 1, k, foldedFields)}`,
    );
    return `{\n${lines.join(",\n")}\n${pad}}`;
  }

  return JSON.stringify(value);
}

/**
 * Safely pretty-print JSON text if valid; returns original text otherwise.
 * When `smartFoldFields` is enabled, keeps ordinary business JSON fully expanded while
 * inline-folding individual oversized arrays (e.g. LiDAR `cloud`) and long strings (e.g. base64).
 */
export function tryPrettyJson(
  raw: string,
  smartFoldFields = false,
): { formatted: string; valid: boolean; foldedFields: string[] } {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) {
    return { formatted: raw, valid: false, foldedFields: [] };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!smartFoldFields) {
      return { formatted: JSON.stringify(parsed, null, 2), valid: true, foldedFields: [] };
    }
    const foldedFields: string[] = [];
    const formatted = stringifySmartJson(parsed, 0, null, foldedFields);
    return { formatted, valid: true, foldedFields };
  } catch {
    return { formatted: raw, valid: false, foldedFields: [] };
  }
}

export function shouldSkipMqttDiff(
  msg: Pick<MqttMessageRecord, "isBinary" | "payloadTruncated" | "payload" | "sizeBytes">,
  prevPayload: string | null,
): boolean {
  if (!prevPayload || msg.isBinary || msg.payloadTruncated) return true;
  if (msg.sizeBytes > MQTT_DIFF_MAX_BYTES) return true;
  if (msg.payload.length > MQTT_DIFF_MAX_BYTES || prevPayload.length > MQTT_DIFF_MAX_BYTES) {
    return true;
  }
  return false;
}

export interface FormattedPayloadEntry {
  formatted: string;
  lines: string[];
  isJsonFmt: boolean;
  foldedFields: string[];
  approxBytes: number;
}

const FORMAT_CACHE_MAX_ENTRIES = 1200;
const FORMAT_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const formatCache = new Map<string, FormattedPayloadEntry>();
let formatCacheBytes = 0;

/**
 * Byte-bounded O(1) LRU JSON pretty-printer & line splitter keyed by `(cacheKey, prettyJson, smartFoldFields)`.
 * Prevents unbounded heap growth and avoids full-cache flush spikes under high-frequency streams.
 */
export function getFormattedPayloadCached(
  cacheKey: string,
  payload: string,
  isBinary: boolean,
  prettyJson: boolean,
  smartFoldFields = false,
): FormattedPayloadEntry {
  const fullKey = `${prettyJson ? "1" : "0"}|${smartFoldFields ? "s" : "r"}|${cacheKey}`;
  const hit = formatCache.get(fullKey);
  if (hit) {
    // Refresh recency for true LRU behavior
    formatCache.delete(fullKey);
    formatCache.set(fullKey, hit);
    return hit;
  }

  let formatted = payload;
  let isJsonFmt = false;
  let foldedFields: string[] = [];
  if (prettyJson && !isBinary && payload.length <= MQTT_PRETTY_MAX_BYTES) {
    const res = tryPrettyJson(payload, smartFoldFields);
    formatted = res.formatted;
    isJsonFmt = res.valid;
    foldedFields = res.foldedFields;
  }
  const lines = formatted.split("\n");
  const approxBytes = formatted.length * 2 + lines.length * 16 + 64;
  const entry: FormattedPayloadEntry = {
    formatted,
    lines,
    isJsonFmt,
    foldedFields,
    approxBytes,
  };

  formatCache.set(fullKey, entry);
  formatCacheBytes += approxBytes;

  while (
    formatCache.size > FORMAT_CACHE_MAX_ENTRIES ||
    (formatCacheBytes > FORMAT_CACHE_MAX_BYTES && formatCache.size > 1)
  ) {
    const oldestKey = formatCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = formatCache.get(oldestKey);
    formatCache.delete(oldestKey);
    if (oldest) {
      formatCacheBytes = Math.max(0, formatCacheBytes - oldest.approxBytes);
    }
  }
  return entry;
}

export function getMqttFormatCacheStats(): { entries: number; bytes: number } {
  return { entries: formatCache.size, bytes: formatCacheBytes };
}

function isPureStructuralLine(trimmed: string): boolean {
  return (
    trimmed === "{" ||
    trimmed === "}" ||
    trimmed === "}," ||
    trimmed === "[" ||
    trimmed === "]" ||
    trimmed === "],"
  );
}

function extractJsonKeyPrefix(line: string): string | null {
  const m = /^(\s*"[^"]+"\s*):/.exec(line);
  return m ? m[1] : null;
}

/**
 * Compute 0-based line indices in `currFormatted` that differ from `prevFormatted`.
 * Matches indented JSON keys first so duplicate scalar values elsewhere in the object
 * never mask real value changes.
 */
export function computeChangedLineIndices(
  currFormatted: string,
  prevFormatted: string,
): Set<number> {
  const changed = new Set<number>();
  if (!prevFormatted || currFormatted === prevFormatted) return changed;

  const currLines = currFormatted.split("\n");
  const prevLines = prevFormatted.split("\n");

  // Map `<indent+key>` -> array of line occurrences in previous payload for accurate key comparison
  const prevByKey = new Map<string, string[]>();
  const prevKeyCursor = new Map<string, number>();
  for (const pl of prevLines) {
    const kp = extractJsonKeyPrefix(pl);
    if (kp) {
      const arr = prevByKey.get(kp);
      if (arr) arr.push(pl);
      else prevByKey.set(kp, [pl]);
    }
  }
  const prevLineSet = new Set(prevLines);

  for (let i = 0; i < currLines.length; i++) {
    const line = currLines[i];
    const trimmed = line.trim();
    if (isPureStructuralLine(trimmed)) continue;

    if (prevLines[i] === line) continue;

    const kp = extractJsonKeyPrefix(line);
    if (kp) {
      const prevVals = prevByKey.get(kp);
      if (prevVals && prevVals.length > 0) {
        const idx = prevKeyCursor.get(kp) ?? 0;
        prevKeyCursor.set(kp, idx + 1);
        const matchLine = prevVals[Math.min(idx, prevVals.length - 1)];
        if (matchLine.replace(/,\s*$/, "") !== line.replace(/,\s*$/, "")) {
          changed.add(i);
        }
        continue;
      }
      // Brand new JSON key
      changed.add(i);
      continue;
    }

    if (!prevLineSet.has(line)) {
      changed.add(i);
    }
  }
  return changed;
}

const REQ_ID_RE = /"(?:reqId|requestId|request_id|traceId|trace_id|msgId|msg_id|taskId|task_id|cmdId|cmd_id|tid|bid)"\s*:\s*(?:"([^"]{1,80})"|(\d{1,20}))/i;

/**
 * Fast lightweight extraction of common correlation IDs (`reqId`, `taskId`, `tid`, etc.)
 * without parsing full JSON.
 */
export function extractCorrelationId(payload: string): string | null {
  const m = REQ_ID_RE.exec(payload);
  if (!m) return null;
  return m[1] || m[2] || null;
}

/**
 * Find correlated message `seq` values on the opposite pane for an anchor message.
 * Priority 1: Exact correlation ID match (`reqId`/`taskId`/`tid` etc.) if present.
 * Priority 2: Timestamp proximity window (`[-200ms, +windowMs]` after a platform request).
 */
export function findCorrelatedMessageSeqs(
  anchor: MqttMessageRecord | null,
  candidates: readonly MqttMessageRecord[],
  windowMs = 3000,
): Set<number> {
  const out = new Set<number>();
  if (!anchor || candidates.length === 0) return out;

  const anchorId = extractCorrelationId(anchor.payload);
  if (anchorId) {
    for (const m of candidates) {
      if (extractCorrelationId(m.payload) === anchorId) {
        out.add(m.seq);
      }
    }
    if (out.size > 0) return out;
  }

  const lo = anchor.timestampMs - 200;
  const hi = anchor.timestampMs + windowMs;
  for (const m of candidates) {
    if (m.timestampMs >= lo && m.timestampMs <= hi) {
      out.add(m.seq);
    }
  }
  return out;
}

export function pushPublishHistory(
  history: readonly MqttPublishHistoryItem[],
  item: MqttPublishHistoryItem,
  maxItems = 6,
): MqttPublishHistoryItem[] {
  const filtered = history.filter(
    (h) => !(h.topic === item.topic && h.payload === item.payload && h.qos === item.qos && h.retain === item.retain),
  );
  return [item, ...filtered].slice(0, maxItems);
}

/**
 * Neutral, MQTT-accurate channel labels (avoiding domain-hardcoded "platform down / device up").
 * DB/IPC still stores `"down"` (left / Channel A) and `"up"` (right / Channel B) for zero-migration compatibility.
 */
export function getLaneLabel(dir: MqttDirection): string {
  return dir === "down" ? "通道 A" : "通道 B";
}

export function getLaneShortCode(dir: MqttDirection): "A" | "B" {
  return dir === "down" ? "A" : "B";
}

export function defaultPortForTransport(transport: MqttTransport): number {
  switch (transport) {
    case "tls":
      return 8883;
    case "ws":
      return 8083;
    case "wss":
      return 8084;
    default:
      return 1883;
  }
}

export function formatBrokerEndpoint(
  broker: Pick<MqttBrokerRecord, "transport" | "useTls" | "host" | "port" | "wsPath">,
): string {
  const tr: MqttTransport =
    broker.transport || (broker.useTls ? "tls" : "tcp");
  const scheme =
    tr === "tls" ? "mqtts" : tr === "ws" ? "ws" : tr === "wss" ? "wss" : "mqtt";
  const host = broker.host || "host";
  const base = `${scheme}://${host}:${broker.port}`;
  if (tr === "ws" || tr === "wss") {
    const rawPath = (broker.wsPath || "/mqtt").trim();
    const path = rawPath ? (rawPath.startsWith("/") ? rawPath : `/${rawPath}`) : "/mqtt";
    return `${base}${path}`;
  }
  return base;
}

export function generateRandomClientId(prefix = "edgetools"): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let suffix = "";
  const buf = new Uint8Array(6);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < buf.length; i += 1) {
      buf[i] = Math.floor(Math.random() * 256);
    }
  }
  for (const byte of buf) {
    suffix += alphabet[byte % alphabet.length];
  }
  const cleanPrefix = prefix.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 14) || "edgetools";
  return `${cleanPrefix}-${suffix}`;
}

export function buildBrokerCloneName(baseName: string, existingNames: Set<string>): string {
  const clean = baseName.trim().replace(/\s*副本(?:\s*\d+)?$/, "") || "Broker";
  const first = `${clean} 副本`;
  if (!existingNames.has(first)) return first;
  for (let i = 2; i < 100; i += 1) {
    const cand = `${clean} 副本 ${i}`;
    if (!existingNames.has(cand)) return cand;
  }
  return `${clean} 副本 ${Date.now().toString().slice(-3)}`;
}

export function resolveDefaultBroker(
  brokers: readonly MqttBrokerRecord[],
): MqttBrokerRecord | null {
  if (brokers.length === 0) return null;
  return brokers.find((b) => b.isDefault) || brokers[0];
}

export function resolveEffectiveBrokerId(
  profileBrokerId: string | null | undefined,
  brokers: readonly MqttBrokerRecord[],
): string {
  if (profileBrokerId && brokers.some((b) => b.id === profileBrokerId)) {
    return profileBrokerId;
  }
  return resolveDefaultBroker(brokers)?.id || "";
}

export function mergeSavedBroker(
  brokers: readonly MqttBrokerRecord[],
  saved: MqttBrokerRecord,
): MqttBrokerRecord[] {
  const exists = brokers.some((b) => b.id === saved.id);
  const next = exists
    ? brokers.map((b) => (b.id === saved.id ? saved : b))
    : [...brokers, saved];
  if (saved.isDefault) {
    return next.map((b) => (b.id === saved.id ? { ...b, isDefault: true } : { ...b, isDefault: false }));
  }
  if (next.length > 0 && !next.some((b) => b.isDefault)) {
    return next.map((b, idx) => ({ ...b, isDefault: idx === 0 }));
  }
  return next;
}

export function removeBrokerFromList(
  brokers: readonly MqttBrokerRecord[],
  deletedId: string,
): MqttBrokerRecord[] {
  const remaining = brokers.filter((b) => b.id !== deletedId);
  if (remaining.length > 0 && !remaining.some((b) => b.isDefault)) {
    return remaining.map((b, idx) => ({ ...b, isDefault: idx === 0 }));
  }
  return remaining;
}

/**
 * Validate MQTT 3.1.1 / 5.0 Topic Filter syntax (§4.7).
 * Returns an actionable error string, or null when valid.
 */
export function validateMqttTopicFilter(raw: string): string | null {
  const filter = raw.trim();
  if (!filter) return "请输入订阅 Topic";
  if (filter.includes("\0")) return "Topic 不能包含空字符";
  const segments = filter.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.includes("#")) {
      if (seg !== "#") {
        return "多级通配符 # 必须独占一个层级（如 /a/b/#）";
      }
      if (i !== segments.length - 1) {
        return "多级通配符 # 只能出现在 Topic 末尾";
      }
    }
    if (seg.includes("+") && seg !== "+") {
      return "单级通配符 + 必须独占一个层级（如 /a/+/state）";
    }
  }
  return null;
}

export interface MqttTemplateVarDef {
  token: string;
  label: string;
  desc: string;
}

export const MQTT_TEMPLATE_VARS: readonly MqttTemplateVarDef[] = [
  { token: "{{ts_ms}}", label: "毫秒", desc: "当前 Unix 毫秒时间戳" },
  { token: "{{ts}}", label: "秒", desc: "当前 Unix 秒级时间戳" },
  { token: "{{seq}}", label: "序号", desc: "自动递增的发送序号 (1, 2, 3…)" },
  { token: "{{uuid}}", label: "随机ID", desc: "随机 UUID v4（JSON 内请加双引号）" },
  { token: "{{iso}}", label: "ISO时间", desc: "UTC ISO-8601 时间字符串（JSON 内请加双引号）" },
];

export const MQTT_PERIODIC_PRESETS_MS = [100, 500, 1000, 5000] as const;

const KNOWN_TEMPLATE_KEYS = new Set(["ts_ms", "ts", "seq", "uuid", "iso"]);
const NUMERIC_TEMPLATE_KEYS = new Set(["ts_ms", "ts", "seq"]);

export function formatPeriodicInterval(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe >= 60_000 && safe % 60_000 === 0) return `${safe / 60_000}m`;
  if (safe >= 1000 && safe % 1000 === 0) return `${safe / 1000}s`;
  if (safe >= 1000 && safe % 100 === 0) return `${(safe / 1000).toFixed(1)}s`;
  return `${safe}ms`;
}

export function utf8ByteLength(text: string): number {
  if (!text) return 0;
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

/**
 * Count known `{{...}}` placeholders in a publish template, matching Rust's scanner
 * (stray literal `{{` before a real token does not swallow the real token).
 */
export function countTemplateVars(template: string): number {
  if (!template.includes("{{")) return 0;
  let count = 0;
  let idx = 0;
  while (idx < template.length) {
    const start = template.indexOf("{{", idx);
    if (start < 0) break;
    const end = template.indexOf("}}", start + 2);
    if (end < 0) break;
    const inner = template.slice(start + 2, end);
    const innerOpen = inner.indexOf("{{");
    if (innerOpen >= 0) {
      idx = start + 2 + innerOpen;
      continue;
    }
    if (KNOWN_TEMPLATE_KEYS.has(inner.trim())) {
      count += 1;
    }
    idx = end + 2;
  }
  return count;
}

type TemplateJsonNode =
  | { kind: "object"; entries: Array<{ keyRaw: string; value: TemplateJsonNode }> }
  | { kind: "array"; items: TemplateJsonNode[] }
  | { kind: "raw"; raw: string };

const MAX_TEMPLATE_JSON_DEPTH = 128;

/**
 * Exact O(N) recursive-descent RFC 8259 JSON parser that natively accepts standalone numeric
 * placeholders (`{{ts_ms}}`, `{{ts}}`, `{{seq}}`) in value position without sentinel tricks,
 * float precision loss, or collision bugs. Rejects unquoted string placeholders (`{{uuid}}`),
 * numeric tokens inside numbers (`0.{{seq}}`), or numeric tokens in object key position.
 */
function parseTemplateJson(input: string): TemplateJsonNode | null {
  const len = input.length;
  let pos = 0;

  const skipWs = () => {
    while (pos < len) {
      const c = input.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos += 1;
      else break;
    }
  };

  const readStringRaw = (): string | null => {
    if (input.charCodeAt(pos) !== 0x22) return null; // '"'
    const start = pos;
    pos += 1;
    while (pos < len) {
      const c = input.charCodeAt(pos);
      if (c === 0x22) {
        pos += 1;
        return input.slice(start, pos);
      }
      if (c < 0x20) return null; // unescaped control char
      if (c === 0x5c) {
        // '\'
        pos += 1;
        if (pos >= len) return null;
        const esc = input[pos];
        if (
          esc === '"' ||
          esc === "\\" ||
          esc === "/" ||
          esc === "b" ||
          esc === "f" ||
          esc === "n" ||
          esc === "r" ||
          esc === "t"
        ) {
          pos += 1;
        } else if (esc === "u") {
          if (pos + 4 >= len) return null;
          for (let k = 1; k <= 4; k += 1) {
            const h = input.charCodeAt(pos + k);
            const isHex =
              (h >= 0x30 && h <= 0x39) ||
              (h >= 0x41 && h <= 0x46) ||
              (h >= 0x61 && h <= 0x66);
            if (!isHex) return null;
          }
          pos += 5;
        } else {
          return null;
        }
      } else {
        pos += 1;
      }
    }
    return null;
  };

  const readNumberRaw = (): string | null => {
    const start = pos;
    if (input[pos] === "-") pos += 1;
    if (pos >= len) return null;
    if (input[pos] === "0") {
      pos += 1;
    } else if (input[pos] >= "1" && input[pos] <= "9") {
      pos += 1;
      while (pos < len && input[pos] >= "0" && input[pos] <= "9") pos += 1;
    } else {
      return null;
    }
    if (pos < len && input[pos] === ".") {
      pos += 1;
      if (pos >= len || input[pos] < "0" || input[pos] > "9") return null;
      while (pos < len && input[pos] >= "0" && input[pos] <= "9") pos += 1;
    }
    if (pos < len && (input[pos] === "e" || input[pos] === "E")) {
      pos += 1;
      if (pos < len && (input[pos] === "+" || input[pos] === "-")) pos += 1;
      if (pos >= len || input[pos] < "0" || input[pos] > "9") return null;
      while (pos < len && input[pos] >= "0" && input[pos] <= "9") pos += 1;
    }
    return input.slice(start, pos);
  };

  const readNumericTemplateRaw = (): string | null => {
    if (input[pos] !== "{" || input[pos + 1] !== "{") return null;
    const end = input.indexOf("}}", pos + 2);
    if (end < 0) return null;
    const inner = input.slice(pos + 2, end);
    if (inner.includes("{{") || !NUMERIC_TEMPLATE_KEYS.has(inner.trim())) return null;
    const raw = input.slice(pos, end + 2);
    pos = end + 2;
    return raw;
  };

  const parseValue = (depth: number): TemplateJsonNode | null => {
    if (depth > MAX_TEMPLATE_JSON_DEPTH) return null;
    skipWs();
    if (pos >= len) return null;
    const ch = input[pos];

    if (ch === "{") {
      const tpl = readNumericTemplateRaw();
      if (tpl !== null) return { kind: "raw", raw: tpl };

      pos += 1;
      skipWs();
      const entries: Array<{ keyRaw: string; value: TemplateJsonNode }> = [];
      if (pos < len && input[pos] === "}") {
        pos += 1;
        return { kind: "object", entries };
      }
      while (pos < len) {
        skipWs();
        const keyRaw = readStringRaw();
        if (keyRaw === null) return null;
        skipWs();
        if (input[pos] !== ":") return null;
        pos += 1;
        const value = parseValue(depth + 1);
        if (!value) return null;
        entries.push({ keyRaw, value });
        skipWs();
        if (input[pos] === ",") {
          pos += 1;
          continue;
        }
        if (input[pos] === "}") {
          pos += 1;
          return { kind: "object", entries };
        }
        return null;
      }
      return null;
    }

    if (ch === "[") {
      pos += 1;
      skipWs();
      const items: TemplateJsonNode[] = [];
      if (pos < len && input[pos] === "]") {
        pos += 1;
        return { kind: "array", items };
      }
      while (pos < len) {
        const item = parseValue(depth + 1);
        if (!item) return null;
        items.push(item);
        skipWs();
        if (input[pos] === ",") {
          pos += 1;
          continue;
        }
        if (input[pos] === "]") {
          pos += 1;
          return { kind: "array", items };
        }
        return null;
      }
      return null;
    }

    if (ch === '"') {
      const raw = readStringRaw();
      return raw === null ? null : { kind: "raw", raw };
    }

    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const raw = readNumberRaw();
      return raw === null ? null : { kind: "raw", raw };
    }

    if (input.startsWith("true", pos)) {
      pos += 4;
      return { kind: "raw", raw: "true" };
    }
    if (input.startsWith("false", pos)) {
      pos += 5;
      return { kind: "raw", raw: "false" };
    }
    if (input.startsWith("null", pos)) {
      pos += 4;
      return { kind: "raw", raw: "null" };
    }

    return null;
  };

  const root = parseValue(0);
  if (!root) return null;
  skipWs();
  return pos === len ? root : null;
}

function stringifyTemplateJson(node: TemplateJsonNode, minify: boolean, indent = 0): string {
  if (node.kind === "raw") return node.raw;
  if (node.kind === "array") {
    if (node.items.length === 0) return "[]";
    if (minify) {
      return `[${node.items.map((it) => stringifyTemplateJson(it, true)).join(",")}]`;
    }
    const childPad = " ".repeat(indent + 2);
    const closePad = " ".repeat(indent);
    const lines = node.items.map(
      (it) => `${childPad}${stringifyTemplateJson(it, false, indent + 2)}`,
    );
    return `[\n${lines.join(",\n")}\n${closePad}]`;
  }
  if (node.entries.length === 0) return "{}";
  if (minify) {
    return `{${node.entries
      .map((e) => `${e.keyRaw}:${stringifyTemplateJson(e.value, true)}`)
      .join(",")}}`;
  }
  const childPad = " ".repeat(indent + 2);
  const closePad = " ".repeat(indent);
  const lines = node.entries.map(
    (e) => `${childPad}${e.keyRaw}: ${stringifyTemplateJson(e.value, false, indent + 2)}`,
  );
  return `{\n${lines.join(",\n")}\n${closePad}}`;
}

export interface PublishPayloadAnalysis {
  kind: "empty" | "ok" | "err" | "text";
  label: string;
  bytes: number;
  varCount: number;
}

export function analyzePublishPayload(payload: string): PublishPayloadAnalysis {
  const bytes = utf8ByteLength(payload);
  const varCount = countTemplateVars(payload);
  const trimmed = payload.trim();
  if (!trimmed) {
    return { kind: "empty", label: "", bytes, varCount };
  }
  if (trimmed[0] !== "{" && trimmed[0] !== "[") {
    return { kind: "text", label: "纯文本", bytes, varCount };
  }
  return parseTemplateJson(trimmed)
    ? { kind: "ok", label: "JSON 有效", bytes, varCount }
    : { kind: "err", label: "JSON 语法错误", bytes, varCount };
}

export function formatPublishJson(
  payload: string,
  minify = false,
): { formatted: string; valid: boolean } {
  const trimmed = payload.trim();
  if (!trimmed) return { formatted: payload, valid: false };
  const ast = parseTemplateJson(trimmed);
  if (!ast) return { formatted: payload, valid: false };
  return { formatted: stringifyTemplateJson(ast, minify, 0), valid: true };
}

export function exportMessagesToText(
  messages: readonly MqttMessageRecord[],
  format: "jsonl" | "log",
): string {
  if (format === "jsonl") {
    return messages
      .map((m) =>
        JSON.stringify({
          timestamp: new Date(m.timestampMs).toISOString(),
          channel: getLaneShortCode(m.direction),
          topic: m.topic,
          subtopic: m.subtopic,
          qos: m.qos,
          retain: m.retain,
          payload: m.isJson && !m.isBinary ? (() => {
            try {
              return JSON.parse(m.payload);
            } catch {
              return m.payload;
            }
          })() : m.payload,
        }),
      )
      .join("\n");
  }
  return messages
    .map((m) => {
      const time = formatMqttDateTime(m.timestampMs);
      const lane = getLaneShortCode(m.direction);
      const body = !m.isBinary ? tryPrettyJson(m.payload).formatted : m.payload;
      return `[${time}] [${lane}] ${m.topic} (QoS ${m.qos}${m.retain ? ", retain" : ""})\n${body}`;
    })
    .join("\n\n");
}
