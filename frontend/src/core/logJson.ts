export interface ExtractedJson {
  start: number;
  end: number;
  raw: string;
  formatted: string;
  summary: string;
}

const HAS_JSON_CACHE_LIMIT = 4096;
const hasJsonCache = new Map<string, boolean>();

function rememberHasJson(line: string, value: boolean): boolean {
  if (hasJsonCache.size >= HAS_JSON_CACHE_LIMIT) {
    // Evict oldest quarter instead of nuking the entire cache during back-and-forth scrolling
    const toDrop = HAS_JSON_CACHE_LIMIT >>> 2;
    let dropped = 0;
    for (const k of hasJsonCache.keys()) {
      hasJsonCache.delete(k);
      dropped += 1;
      if (dropped >= toDrop) break;
    }
  }
  hasJsonCache.set(line, value);
  return value;
}

/**
 * Ultra-fast presence check for embedded JSON objects/arrays in a log line.
 * Avoids `JSON.stringify(..., null, 2)` allocations and caches results across virtual scroll re-mounts.
 */
export function hasJsonFragments(line: string): boolean {
  // Fast reject: valid JSON objects must contain `{`, `}`, `"` and `:` (allow optional space before `:`)
  if (
    !line.includes("{") ||
    !line.includes("}") ||
    !line.includes(":") ||
    !line.includes('"')
  ) {
    return false;
  }

  const cached = hasJsonCache.get(line);
  if (cached !== undefined) {
    return cached;
  }

  let i = 0;
  let attempts = 0;
  const MAX_SCAN_ATTEMPTS = 12;
  const n = line.length;
  while (i < n && attempts < MAX_SCAN_ATTEMPTS) {
    const ch = line[i];
    if (ch !== "{" && ch !== "[") {
      i += 1;
      continue;
    }

    attempts += 1;
    const end = findBalancedEnd(line, i);
    if (end === -1) {
      i += 1;
      continue;
    }

    const len = end - i + 1;
    if (len >= 6) {
      const candidate = line.slice(i, end + 1);
      if (candidate.includes(":") && candidate.includes('"')) {
        try {
          const parsed: unknown = JSON.parse(candidate);
          if (isMeaningfulJson(parsed)) {
            return rememberHasJson(line, true);
          }
        } catch {
          // Not valid JSON, keep scanning
        }
      }
    }
    i += 1;
  }

  return rememberHasJson(line, false);
}

/**
 * Scan a log line for balanced, valid JSON objects or arrays of objects.
 * Fast-paths out immediately if the line does not contain `{` and `}`,
 * so 99% of plain log lines pay practically zero CPU cost.
 */
export function extractJsonFragments(line: string): ExtractedJson[] {
  if (!line.includes("{") || !line.includes("}")) {
    return [];
  }

  const results: ExtractedJson[] = [];
  let i = 0;
  const n = line.length;

  while (i < n) {
    const ch = line[i];
    if (ch !== "{" && ch !== "[") {
      i += 1;
      continue;
    }

    const end = findBalancedEnd(line, i);
    if (end === -1) {
      i += 1;
      continue;
    }

    const candidate = line.slice(i, end + 1);
    // Skip tiny trivial snippets like `{}` or `[73]`
    if (candidate.length >= 6 && candidate.includes(":")) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (isMeaningfulJson(parsed)) {
          const formatted = JSON.stringify(parsed, null, 2);
          results.push({
            start: i,
            end: end + 1,
            raw: candidate,
            formatted,
            summary: summarizeJson(parsed),
          });
          i = end + 1;
          continue;
        }
      } catch {
        // Not valid JSON (e.g. C++ brace block or loguru [thread] tag), keep scanning
      }
    }
    i += 1;
  }

  return results;
}

function findBalancedEnd(str: string, start: number): number {
  const open = str[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < str.length; i++) {
    const c = str[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }

    if (c === '"') {
      inString = true;
    } else if (c === open) {
      depth += 1;
    } else if (c === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isMeaningfulJson(val: unknown): boolean {
  if (val === null || typeof val !== "object") return false;
  if (Array.isArray(val)) {
    return val.length > 0 && val.some((item) => item !== null && typeof item === "object");
  }
  const keys = Object.keys(val as Record<string, unknown>);
  return keys.length >= 1;
}

function summarizeJson(val: unknown): string {
  if (Array.isArray(val)) {
    return `JSON [${val.length}]`;
  }
  if (val && typeof val === "object") {
    const count = Object.keys(val as Record<string, unknown>).length;
    return `JSON {${count}}`;
  }
  return "JSON";
}

export interface JsonToken {
  kind: "key" | "str" | "num" | "bool" | "null" | "punct";
  text: string;
}

const JSON_TOKEN_RE =
  /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

/**
 * Lightweight syntax tokenizer for pretty-printed JSON preview cards.
 */
export function tokenizePrettyJson(formatted: string): JsonToken[] {
  const tokens: JsonToken[] = [];
  let last = 0;
  JSON_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = JSON_TOKEN_RE.exec(formatted)) !== null) {
    if (m.index > last) {
      tokens.push({ kind: "punct", text: formatted.slice(last, m.index) });
    }
    if (m[1] !== undefined) {
      if (m[2] !== undefined) {
        tokens.push({ kind: "key", text: m[1] });
        tokens.push({ kind: "punct", text: m[2] });
      } else {
        tokens.push({ kind: "str", text: m[1] });
      }
    } else if (m[3] !== undefined) {
      tokens.push({ kind: "bool", text: m[3] });
    } else if (m[4] !== undefined) {
      tokens.push({ kind: "null", text: m[4] });
    } else if (m[5] !== undefined) {
      tokens.push({ kind: "num", text: m[5] });
    }
    last = m.index + m[0].length;
  }

  if (last < formatted.length) {
    tokens.push({ kind: "punct", text: formatted.slice(last) });
  }
  return tokens;
}
