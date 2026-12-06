import type { HighlightRule, HighlightTone } from "./types";

export interface HighlightSpan {
  start: number;
  end: number;
  cls: string;
}

export interface CompiledHighlightRule {
  id: string;
  tone: HighlightTone;
  wholeWord: boolean;
  regex: RegExp;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAsciiLetter(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Turn a plain user pattern (optionally containing `*` wildcards) into a regex fragment.
 * - Leading/trailing `*` expands across identifier chars (`[A-Za-z0-9_.-]*`) so `err*` highlights
 *   `error_code` cleanly instead of swallowing the rest of the line.
 * - Inner `*` (e.g. `connect*fail`) expands lazily across the line (`[^\n]*?`).
 */
function wildcardTokenToPattern(token: string): string {
  if (!token.includes("*")) {
    return escapeRegExp(token);
  }
  const parts = token.split("*");
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    out += escapeRegExp(parts[i]);
    if (i < parts.length - 1) {
      const isEdge =
        (i === 0 && parts[0] === "") ||
        (i === parts.length - 2 && parts[parts.length - 1] === "");
      out += isEdge ? "[A-Za-z0-9_.-]*" : "[^\\n]*?";
    }
  }
  return out;
}

/**
 * Compile enabled highlight rules once so virtualized log scrolling stays 60fps.
 *
 * Matching rules:
 * - Default (`isRegex = false`): case-insensitive + partial substring match.
 * - Supports multiple aliases separated by `|`, `,`, or `，` (sorted longest-first so
 *   `ERROR | ERR` highlights all 5 letters of `ERROR` instead of only `ERR`).
 * - Supports lightweight `*` wildcards (`slam_*`, `connect*timeout`).
 * - Optional `caseSensitive` (`Aa`), `wholeWord` (`整词`), and `isRegex` (`.*`).
 */
export function compileHighlightRules(rules: HighlightRule[]): CompiledHighlightRule[] {
  const compiled: CompiledHighlightRule[] = [];

  for (const rule of rules) {
    if (!rule.enabled) continue;
    const raw = rule.keyword.trim();
    if (!raw) continue;

    const flags = rule.caseSensitive ? "g" : "gi";

    if (rule.isRegex) {
      try {
        compiled.push({
          id: rule.id,
          tone: rule.tone,
          wholeWord: Boolean(rule.wholeWord),
          regex: new RegExp(raw, flags),
        });
      } catch {
        // Ignore malformed user regex gracefully
      }
      continue;
    }

    const aliases = raw
      .split(/[|,，]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);

    if (aliases.length === 0) continue;

    const pattern = aliases.map(wildcardTokenToPattern).join("|");
    try {
      compiled.push({
        id: rule.id,
        tone: rule.tone,
        wholeWord: Boolean(rule.wholeWord),
        regex: new RegExp(pattern, flags),
      });
    } catch {
      // Defensive fallback
    }
  }

  return compiled;
}

let compiledRulesCounter = 0;
const compiledRulesIds = new WeakMap<CompiledHighlightRule[], number>();
const HIGHLIGHT_CACHE_LIMIT = 4096;
const highlightSpanCache = new Map<string, HighlightSpan[]>();

function getCompiledRulesVersion(compiledRules: CompiledHighlightRule[]): number {
  let ver = compiledRulesIds.get(compiledRules);
  if (ver === undefined) {
    ver = ++compiledRulesCounter;
    compiledRulesIds.set(compiledRules, ver);
  }
  return ver;
}

function rememberHighlightSpans(key: string, value: HighlightSpan[]): HighlightSpan[] {
  if (highlightSpanCache.size >= HIGHLIGHT_CACHE_LIMIT) {
    const toDrop = HIGHLIGHT_CACHE_LIMIT >>> 2;
    let dropped = 0;
    for (const k of highlightSpanCache.keys()) {
      highlightSpanCache.delete(k);
      dropped += 1;
      if (dropped >= toDrop) break;
    }
  }
  highlightSpanCache.set(key, value);
  return value;
}

const EMPTY_SPANS: HighlightSpan[] = [];

/**
 * Compute non-overlapping highlight spans on a log message body (cached across virtual scroll).
 * Search hits (`cls: "q"`) always take priority over rule highlights when starting at the same offset.
 */
export function findHighlightSpans(
  body: string,
  query: string,
  compiledRules: CompiledHighlightRule[],
): HighlightSpan[] {
  const qLower = query.trim().toLowerCase();
  if (!qLower && compiledRules.length === 0) return EMPTY_SPANS;

  const cacheKey = `${getCompiledRulesVersion(compiledRules)}|${qLower}|${body}`;
  const cached = highlightSpanCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const spans: HighlightSpan[] = [];

  if (qLower) {
    const lower = body.toLowerCase();
    let idx = lower.indexOf(qLower);
    while (idx !== -1) {
      spans.push({ start: idx, end: idx + qLower.length, cls: "q" });
      idx = lower.indexOf(qLower, idx + qLower.length);
    }
  }

  for (const rule of compiledRules) {
    rule.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.regex.exec(body)) !== null) {
      const len = m[0].length;
      if (len === 0) {
        rule.regex.lastIndex += 1;
        continue;
      }
      const start = m.index;
      const end = start + len;

      // Whole-word boundary treats ASCII letters as word-glue while allowing `_`, `-`, `[`, `]`, `:`, CJK
      // so `ERR` matches `[ERR]`, `ERR:`, `err_code`, `on_err`, while skipping `interrupt` / `override`.
      if (rule.wholeWord) {
        if (isAsciiLetter(body[start - 1]) || isAsciiLetter(body[end])) {
          continue;
        }
      }

      spans.push({ start, end, cls: `hl hl-${rule.tone}` });
    }
  }

  if (spans.length === 0) return rememberHighlightSpans(cacheKey, EMPTY_SPANS);

  spans.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.cls === "q" && b.cls !== "q") return -1;
    if (b.cls === "q" && a.cls !== "q") return 1;
    return b.end - a.end;
  });

  const merged: HighlightSpan[] = [];
  let cursor = 0;
  for (const sp of spans) {
    if (sp.start >= cursor) {
      merged.push(sp);
      cursor = sp.end;
    }
  }
  return rememberHighlightSpans(cacheKey, merged);
}
